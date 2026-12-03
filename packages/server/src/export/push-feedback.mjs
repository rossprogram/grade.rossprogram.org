#!/usr/bin/env node
// Push edited feedback.tex files back to grade.rossprogram.org.
//
//   GRADE_TOKEN=<your personal token> node push-feedback.mjs            # save as drafts
//   GRADE_TOKEN=<your personal token> node push-feedback.mjs --return   # and return them
//
// Only files you changed are sent (unless --return). Each is sent with the
// version you downloaded; if someone changed that student's feedback since,
// it is skipped and listed as a conflict, and nothing of theirs is lost.
// Create a token in the web app under Account. Needs Node 18 or later.

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const manifestPath = join(here, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const token = process.env.GRADE_TOKEN;
const returnThem = process.argv.includes('--return');
if (!token) {
  console.error('Set GRADE_TOKEN to a personal token (create one under Account in the web app).');
  process.exit(2);
}

const etagOf = (text) => `"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`;
const pushed = [];
const conflicts = [];
const failed = [];

for (const [dir, entry] of Object.entries(manifest.submissions)) {
  let text;
  try {
    text = await readFile(join(here, dir, 'feedback.tex'), 'utf8');
  } catch {
    continue; // no file for this student
  }
  if (etagOf(text) === entry.etag && !returnThem) continue; // unchanged
  const url = `${manifest.baseUrl}/api/submissions/${entry.submissionId}/feedback.tex${returnThem ? '?return=true' : ''}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'if-match': entry.etag, 'content-type': 'text/x-tex; charset=utf-8' },
      body: text,
    });
  } catch (err) {
    failed.push(`${dir}: ${err.message}`);
    continue;
  }
  if (res.status === 412) {
    conflicts.push(dir);
  } else if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    failed.push(`${dir}: ${body.error ?? res.statusText}`);
  } else {
    entry.etag = res.headers.get('etag') ?? (await res.json()).etag;
    pushed.push(dir);
  }
}

// Remember what was pushed, so running again only sends new edits.
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`${returnThem ? 'Returned' : 'Saved'} ${pushed.length} file${pushed.length === 1 ? '' : 's'}.`);
for (const d of pushed) console.log(`  ✓ ${d}`);
if (conflicts.length) {
  console.log(`\n${conflicts.length} changed online since you downloaded them; not sent:`);
  for (const d of conflicts) console.log(`  ! ${d}`);
}
if (failed.length) {
  console.log('\nFailed:');
  for (const f of failed) console.log(`  × ${f}`);
}
process.exit(conflicts.length || failed.length ? 1 : 0);

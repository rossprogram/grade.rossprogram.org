// Production smoke test, run on the host with the app's environment and
// role (packages/infra/smoke.ts runs it after each deploy):
//   node --env-file=/etc/grade/env packages/worker/src/smoke.ts
// Checks the things unit tests replace with stand-ins: the database and its
// migrations, real presigned uploads and the bucket's CORS, the TeX Lambda,
// and SES (to its mailbox simulator, which delivers to no one).

import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from '@grade/server/config.ts';
import { createPool, many } from '@grade/server/db.ts';
import { signInCodeEmail } from '@grade/server/emails.ts';
import { createMailer } from '@grade/server/mail.ts';
import { S3Storage } from '@grade/server/storage.ts';
import { countPages } from './processSubmission.ts';
import { LambdaTexCompiler } from './texCompiler.ts';

const config = loadConfig();
const results: { check: string; ok: boolean; detail: string }[] = [];
async function check(name: string, fn: () => Promise<string>) {
  try {
    results.push({ check: name, ok: true, detail: await fn() });
  } catch (err) {
    results.push({ check: name, ok: false, detail: (err as Error).message.slice(0, 300) });
  }
}
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

const db = createPool(config.databaseUrl);
await check('database: every migration applied', async () => {
  const files = (await readdir(new URL('../../server/migrations/', import.meta.url))).filter((f) => f.endsWith('.sql')).sort();
  const applied = (await many<{ name: string }>(db, 'select name from schema_migration')).map((r) => r.name);
  const missing = files.filter((f) => !applied.includes(f));
  assert(missing.length === 0, `not applied: ${missing.join(', ')}`);
  return `${files.length} applied`;
});

const storage = new S3Storage(config.s3);
const origin = config.publicUrl;
await check('storage: presigned upload, size limit, CORS, download', async () => {
  const dir = `smoke/${randomUUID()}/`;
  const key = `${dir}file.txt`;
  const body = new TextEncoder().encode(`smoke ${new Date().toISOString()}`);
  const url = await storage.presignPut(key, { contentType: 'text/plain', contentLength: body.length });
  try {
    const wrong = await fetch(url, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: new Uint8Array(body.length + 5) });
    assert(wrong.status === 403, `a different size was accepted (${wrong.status})`);
    const put = await fetch(url, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body });
    assert(put.ok, `upload failed (${put.status})`);
    assert((await storage.head(key))?.size === body.length, 'stored size differs');
    const pre = (o: string) =>
      fetch(url, { method: 'OPTIONS', headers: { origin: o, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' } });
    assert((await pre(origin)).headers.get('access-control-allow-origin') === origin, `CORS refuses ${origin}`);
    assert(!(await pre('https://evil.example')).headers.get('access-control-allow-origin'), 'CORS allows another origin');
    const got = await fetch(await storage.presignGet(key));
    assert((await got.text()) === new TextDecoder().decode(body), 'download differs');
    // As the retention job deletes a course's files.
    assert((await storage.deletePrefix(dir)) === 1, 'delete by prefix missed the file');
    assert((await storage.head(key)) === null, 'file still there after deleting');
    return 'ok, deleted';
  } finally {
    await new S3Client({ region: config.s3.region }).send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key })).catch(() => {});
  }
});

await check('TeX: compile through Lambda', async () => {
  const src = String.raw`\documentclass{article}\usepackage{amsmath}\begin{document}$e^{i\pi}+1=0$\end{document}`;
  const r = await new LambdaTexCompiler(config.tex).compile(new TextEncoder().encode(src));
  assert(r.ok && r.pdf, `did not compile: ${r.log.slice(-200)}`);
  const pages = await countPages(r.pdf!);
  assert(pages === 1, `expected 1 page, got ${pages}`);
  return `${r.engine}, ${r.durationMs} ms`;
});

await check('email: SES accepts mail from the configured sender', async () => {
  // A real template (text and HTML parts), to SES's simulator, which delivers to no one.
  const e = signInCodeEmail({ publicUrl: config.publicUrl, help: config.mail.help }, 'success@simulator.amazonses.com', '000000');
  await createMailer(config.mail).send({ ...e, subject: `Smoke test: ${e.subject}` });
  return `from ${config.mail.from}, text and HTML`;
});

await db.end();
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.check}: ${r.detail}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);

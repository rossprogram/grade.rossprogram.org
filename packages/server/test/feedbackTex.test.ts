import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addNote, notesOf, readNotes, strokesOf } from '@grade/shared';
import { many, one } from '../src/db.ts';
import { connectLayer, tick } from './layerClient.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

const run = promisify(execFile);

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let inst: Client, grader: Client, ada: Client;
let sub: string;
let problems: string[];
let token: string; // the instructor's

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [inst, grader, ada] = await Promise.all(['inst@x.test', 'grader@x.test', 'ada@x.test'].map((e) => login(ctx, e)));
  for (const label of ['1', '2', '3a']) {
    await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, (select count(*) + 1 from problem where assignment_id = $1), $2)', [
      ids.assignmentId,
      label,
    ]);
  }
  problems = (await many<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1 order by position', [ids.assignmentId])).map((r) => r.id);
  const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'a.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  sub = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'a.pdf' })).json().id;
  await ctx.db.query(`update submission set processing_state = 'ready', page_count = 1 where id = $1`, [sub]);
  token = (await inst.post('/api/tokens', { label: 'emacs' })).json().token;
});
afterAll(() => ctx.close());

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const getTex = async (t = token) => {
  const r = await ctx.app.inject({ method: 'GET', url: `/api/submissions/${sub}/feedback.tex`, headers: bearer(t) });
  return { status: r.statusCode, text: r.body, etag: r.headers.etag as string };
};
const putTex = (text: string, etag: string | undefined, query = '') =>
  ctx.app.inject({
    method: 'PUT',
    url: `/api/submissions/${sub}/feedback.tex${query}`,
    headers: { ...bearer(token), 'content-type': 'text/x-tex; charset=utf-8', ...(etag ? { 'if-match': etag } : {}) },
    payload: text,
  });
const serverNotes = async () => {
  const layer = await one<{ id: string }>(ctx.db, 'select id from feedback_layer where submission_id = $1', [sub]);
  return ctx.layers.read(layer!.id, (d) => readNotes(d));
};

describe('personal tokens', () => {
  it('are listed without the secret, and reach only feedback.tex and export', async () => {
    const list = (await inst.get('/api/tokens')).json();
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe('emacs');
    expect(JSON.stringify(list)).not.toContain(token);
    expect((await getTex()).status).toBe(200);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: bearer(token) });
    expect(me.statusCode).toBe(401);
    const roster = await ctx.app.inject({ method: 'GET', url: `/api/courses/${ids.courseId}/roster`, headers: bearer(token) });
    expect(roster.statusCode).toBe(401);
    const zip = await ctx.app.inject({ method: 'GET', url: `/api/assignments/${ids.assignmentId}/export.zip`, headers: bearer(token) });
    expect(zip.statusCode).toBe(200);
  });

  it('carry their owner’s access: a student’s token gets nothing', async () => {
    const t = (await ada.post('/api/tokens', { label: 'x' })).json().token;
    expect((await getTex(t)).status).toBe(403);
  });

  it('stop working when deleted, and a wrong token is refused', async () => {
    const created = (await grader.post('/api/tokens', {})).json();
    expect((await getTex(created.token)).status).toBe(200);
    expect((await grader.req('DELETE', `/api/tokens/${created.id}`)).statusCode).toBe(200);
    expect((await getTex(created.token)).status).toBe(401);
    expect((await getTex('grade_nope')).status).toBe(401);
    // Someone else's token id can't be deleted.
    expect((await ada.req('DELETE', `/api/tokens/${created.id}`)).statusCode).toBe(404);
  });
});

describe('feedback.tex', () => {
  it('starts empty, then shows unpinned notes: general first, problems in order, no pins', async () => {
    expect((await getTex()).text).toBe('');
    const g = await connectLayer(ctx, grader, sub);
    addNote(g.doc, 'p2', { author: ids.grader, anchor: { kind: 'problem', problemId: problems[1]! }, body: 'Close.' });
    addNote(g.doc, 'gen', { author: ids.grader, anchor: { kind: 'submission' }, body: 'Careful work overall.' });
    addNote(g.doc, 'pin', { author: ids.grader, anchor: { kind: 'point', page: 0, x: 5, y: 5 }, body: 'Pinned, never in the file.' });
    addNote(g.doc, 'empty', { author: ids.grader, anchor: { kind: 'problem', problemId: problems[0]! } });
    await tick();
    g.close();
    expect((await getTex()).text).toBe('Careful work overall.\n\n%% problem 2\nClose.\n');
  });

  it('requires a matching If-Match', async () => {
    expect((await putTex('x', undefined)).statusCode).toBe(412);
    expect((await putTex('x', '"stale"')).statusCode).toBe(412);
  });

  it('names the line of an unknown problem', async () => {
    const { etag } = await getTex();
    const r = await putTex('ok\n%% problem 9\nhmm', etag);
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toMatch(/line 2.*9/);
  });

  it('applies edits live: unchanged notes keep their author, new text is the token owner’s, pins and ink untouched', async () => {
    const watcher = await connectLayer(ctx, grader, sub);
    strokesOf(watcher.doc).set('ink', { page: 0, tool: 'pen', color: 'purple', width: 2, points: [1, 1, 0.5], author: ids.grader, at: 1 });
    await tick();
    const { etag } = await getTex(); // a stroke doesn't change the file, so the ETag still matches below
    const r = await putTex('Careful work overall.\n\n%% problem 2\nClose, but check $n = 0$.\n\n%% problem 3a\nNice.\n', etag);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ kept: 1, written: 2, removed: 0 });
    expect(r.headers.etag).toBe((await getTex()).etag);
    await tick();
    // The open browser sees it at once.
    const live = readNotes(watcher.doc);
    const byText = (t: string) => live.find((n) => n.body.startsWith(t))!;
    expect(byText('Careful').author).toBe(ids.grader);
    expect(byText('Close, but').author).toBe(ids.instructor);
    expect(byText('Nice').anchor).toEqual({ kind: 'problem', problemId: problems[2] });
    expect(live.find((n) => n.body === 'Close.')).toBeUndefined();
    expect(byText('Pinned').anchor.kind).toBe('point');
    expect(strokesOf(watcher.doc).has('ink')).toBe(true);
    watcher.close();
    // Writing claimed and stamped the layer.
    const layer = await one<{ last_edit_at: Date | null }>(ctx.db, 'select last_edit_at from feedback_layer where submission_id = $1', [sub]);
    expect(layer!.last_edit_at).not.toBeNull();
  });

  it('refuses a stale file after a browser edit, and deletes notes removed from the file', async () => {
    const { etag, text } = await getTex();
    const g = await connectLayer(ctx, grader, sub);
    const gen = readNotes(g.doc).find((n) => n.body.startsWith('Careful'))!;
    (notesOf(g.doc).get(gen.id)!.get('body') as Y.Text).insert(0, 'Very ');
    await tick();
    g.close();
    expect((await putTex(text, etag)).statusCode).toBe(412);
    const fresh = await getTex();
    const r = await putTex(fresh.text.replace(/%% problem 3a\nNice\.\n/, ''), fresh.etag);
    expect(r.json()).toMatchObject({ removed: 1, written: 0 });
    expect((await serverNotes()).some((n) => n.body === 'Nice.')).toBe(false);
  });

  it('stays a draft unless asked to return', async () => {
    const { etag, text } = await getTex();
    const r = await putTex(text, etag);
    expect(r.json().returned).toBe(false);
    const layer = await one<{ returned_at: Date | null }>(ctx.db, 'select returned_at from feedback_layer where submission_id = $1', [sub]);
    expect(layer!.returned_at).toBeNull();
  });
});

describe('export and push-feedback', () => {
  it('puts feedback.tex, its ETag and the push script in the zip', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `/api/assignments/${ids.assignmentId}/export.zip`, headers: bearer(token) });
    const body = r.rawPayload.toString('latin1');
    expect(body).toContain('Set 1/push-feedback.mjs');
    expect(body).toContain('Set 1/Ada/feedback.tex');
  });

  it('pushes only edited files, reports conflicts, and can return', async () => {
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const dir = await mkdtemp(join(tmpdir(), 'push-feedback-'));
    try {
      const { text, etag } = await getTex();
      await mkdir(join(dir, 'Ada'));
      await writeFile(join(dir, 'Ada', 'feedback.tex'), text.replace('Very Careful', 'Very Careful, clear'));
      await writeFile(
        join(dir, 'manifest.json'),
        JSON.stringify({ baseUrl: address, submissions: { Ada: { submissionId: sub, version: 1, etag } } }),
      );
      await copyFile(new URL('../src/export/push-feedback.mjs', import.meta.url), join(dir, 'push-feedback.mjs'));
      const env = { ...process.env, GRADE_TOKEN: token };

      const first = await run('node', [join(dir, 'push-feedback.mjs')], { env });
      expect(first.stdout).toContain('Saved 1 file');
      expect((await serverNotes()).some((n) => n.body.startsWith('Very Careful, clear'))).toBe(true);

      // Running again sends nothing: the manifest now has the new ETag.
      const second = await run('node', [join(dir, 'push-feedback.mjs')], { env });
      expect(second.stdout).toContain('Saved 0 files');

      // Someone edits online; a local edit on the old version is a conflict, not an overwrite.
      const online = await getTex();
      await putTex(online.text.replace('Close, but', 'Close; but'), online.etag);
      await writeFile(join(dir, 'Ada', 'feedback.tex'), online.text.replace('Very Careful, clear', 'Local edit'));
      const third = await run('node', [join(dir, 'push-feedback.mjs')], { env }).catch((e) => e);
      expect(third.code).toBe(1);
      expect(third.stdout).toContain('! Ada');
      expect((await serverNotes()).some((n) => n.body.startsWith('Close; but'))).toBe(true);

      // With --return, after taking the online version.
      const latest = await getTex();
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      manifest.submissions.Ada.etag = latest.etag;
      await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
      await writeFile(join(dir, 'Ada', 'feedback.tex'), latest.text);
      const fourth = await run('node', [join(dir, 'push-feedback.mjs'), '--return'], { env });
      expect(fourth.stdout).toContain('Returned 1 file');
      const layer = await one<{ returned_at: Date | null }>(ctx.db, 'select returned_at from feedback_layer where submission_id = $1', [sub]);
      expect(layer!.returned_at).not.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import { addNote, notesOf, readNotes, strokesOf, type Stroke } from '@grade/shared';
import { buildApp } from '../src/app.ts';
import { one } from '../src/db.ts';
import { LayerHost } from '../src/layers/host.ts';
import { login, PDF, seed, setup, type Ctx } from './helpers.ts';
import type { FastifyInstance } from 'fastify';

// A deploy restarts the web process while graders have submissions open.
// With the real y-websocket client (as browsers run it), both graders must
// reconnect on their own and keep everything they did while it was down.

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let sub: string;
let port = 0;
let app2: FastifyInstance | null = null;
let layers2: LayerHost | null = null;

/** A WebSocket that sends what a browser would: the session cookie and our Origin. */
const socketFor = (cookie: string) =>
  class extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie, origin: `http://127.0.0.1:${port}` } });
    }
  };

const stroke = (author: string, x: number): Stroke => ({ page: 0, tool: 'pen', color: 'purple', width: 2, points: [x, x, 0.5, x + 5, x + 5, 0.5], author, at: Date.now() });

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function peer(cookie: string) {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/api/submissions`, `${sub}/layer`, doc, {
    WebSocketPolyfill: socketFor(cookie) as unknown as typeof globalThis.WebSocket,
    disableBc: true,
    maxBackoffTime: 300,
  });
  return { doc, provider };
}

const strokeIds = (d: Y.Doc) => [...strokesOf(d).keys()].sort();

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  const ada = await login(ctx, 'ada@x.test');
  const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'a.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  sub = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'a.pdf' })).json().id;
  await ctx.db.query(`update submission set processing_state = 'ready', page_count = 2 where id = $1`, [sub]);
  const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  port = Number(new URL(address).port);
});
afterAll(async () => {
  await app2?.close();
  await layers2?.closeAll();
  await ctx.close();
});

describe('a server restart mid-grading', () => {
  it('loses nothing: both graders reconnect and keep what they did offline', { timeout: 60_000 }, async () => {
    const [g, i] = await Promise.all(['grader@x.test', 'inst@x.test'].map((e) => login(ctx, e)));
    const a = peer(g.cookie);
    const b = peer(i.cookie);
    await until('both synced', () => a.provider.synced && b.provider.synced);

    // Before the restart.
    strokesOf(a.doc).set('before-a', stroke(ids.grader, 10));
    addNote(b.doc, 'note', { author: ids.instructor, anchor: { kind: 'submission' }, body: 'Nice' });
    await until('both see both', () => strokesOf(b.doc).has('before-a') && notesOf(a.doc).has('note'));

    // The web process stops (a deploy); the host persists and unloads documents.
    await ctx.app.close();
    await ctx.layers.closeAll();
    await until('both disconnected', () => !a.provider.wsconnected && !b.provider.wsconnected);

    // Both keep working while it's down.
    strokesOf(a.doc).set('offline-a', stroke(ids.grader, 50));
    strokesOf(b.doc).set('offline-b', stroke(ids.instructor, 90));
    (notesOf(b.doc).get('note')!.get('body') as Y.Text).insert(4, ' work');

    // A new web process on the same port and database.
    layers2 = new LayerHost(ctx.db);
    app2 = await buildApp({ config: (await import('../src/config.ts')).loadConfig({ DATABASE_URL: ctx.url, NODE_ENV: 'test' }), db: ctx.db, storage: ctx.storage, mailer: ctx.mailer, jobs: ctx.jobs, layers: layers2 });
    await app2.listen({ port, host: '127.0.0.1' });

    const all = ['before-a', 'offline-a', 'offline-b'];
    await until('both graders converge', () => strokeIds(a.doc).join() === all.join() && strokeIds(b.doc).join() === all.join());
    await until('the note edit reaches the other grader', () => readNotes(a.doc)[0]?.body === 'Nice work');

    // And the server has it all, persisted.
    const layer = (await one<{ id: string }>(ctx.db, 'select id from feedback_layer where submission_id = $1', [sub]))!.id;
    await until('the server has everything', () => layers2!.read(layer, (d) => strokeIds(d).join() === all.join() && readNotes(d)[0]?.body === 'Nice work'));
    await layers2.closeAll();
    const fresh = new LayerHost(ctx.db);
    expect(await fresh.read(layer, (d) => [strokeIds(d), readNotes(d).map((n) => n.body)])).toEqual([all, ['Nice work']]);
    await fresh.closeAll();

    a.provider.destroy();
    b.provider.destroy();
  });
});

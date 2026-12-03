import { beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addNote, MAX_NOTE_BODY, notesOf, reviewsOf, strokesOf, type Stroke } from '@grade/shared';
import { checkUpdate, isEmptyUpdate, type WriteContext } from '../src/layers/validate.ts';

// Direct tests of the update check (ARCHITECTURE.md §4.2), without sockets.
// `server` is the live document; each case edits a synced client copy and
// checks the resulting update against the server's state.

const ME = 'grader-1';
const OTHER = 'grader-2';
const P1 = 'problem-1';
const P2 = 'problem-2';
const ctx: WriteContext = { person: ME, problemIds: new Set([P1, P2]), pageCount: 3 };

const stroke = (author: string, over: Partial<Stroke> = {}): Stroke => ({
  page: 0,
  tool: 'pen',
  color: 'purple',
  width: 2,
  points: [1, 1, 0.5, 2, 2, 0.5],
  author,
  at: 1,
  ...over,
});

let server: Y.Doc;

beforeEach(() => {
  // A colleague's stroke, note and review mark are already there.
  server = new Y.Doc();
  strokesOf(server).set('theirs', stroke(OTHER));
  addNote(server, 'their-note', { author: OTHER, anchor: { kind: 'point', page: 0, x: 10, y: 10, problemId: P1 }, body: 'Hi' });
  reviewsOf(server).set(P1, { by: OTHER, at: 1 });
});

/** Make a change on a client synced with the server; return the error (null = accepted). */
function attempt(change: (client: Y.Doc) => void, opts: { ctx?: WriteContext } = {}): string | null {
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
  const before = Y.encodeStateVector(client);
  change(client);
  return checkUpdate(server, Y.encodeStateAsUpdate(client, before), opts.ctx ?? ctx);
}

const note = (d: Y.Doc, id: string) => notesOf(d).get(id)!;
const body = (d: Y.Doc, id: string) => note(d, id).get('body') as Y.Text;

describe('accepted', () => {
  it.each<[string, (d: Y.Doc) => void]>([
    ['my own stroke', (d) => strokesOf(d).set('mine', stroke(ME))],
    ['a highlighter stroke on the last page', (d) => strokesOf(d).set('hl', stroke(ME, { tool: 'highlighter', page: 2, width: 12 }))],
    ['erasing a colleague’s stroke', (d) => strokesOf(d).delete('theirs')],
    ['a note on the whole submission', (d) => addNote(d, 'n1', { author: ME, anchor: { kind: 'submission' } })],
    ['a note on a problem', (d) => addNote(d, 'n2', { author: ME, anchor: { kind: 'problem', problemId: P2 } })],
    ['a pin without a problem', (d) => addNote(d, 'n3', { author: ME, anchor: { kind: 'point', page: 1, x: 5, y: 5 } })],
    ['editing a colleague’s note text', (d) => body(d, 'their-note').insert(2, ', and welcome')],
    ['moving a colleague’s pin', (d) => note(d, 'their-note').set('anchor', { kind: 'point', page: 2, x: 50, y: 60, problemId: P2 })],
    // One shared layer: any staff member may delete any note (PLAN.md, Principles).
    ['deleting a colleague’s note', (d) => notesOf(d).delete('their-note')],
    ['my own review mark', (d) => reviewsOf(d).set(P2, { by: ME, at: 2 })],
    ['removing a colleague’s review mark', (d) => reviewsOf(d).delete(P1)],
    ['a note exactly at the length limit', (d) => addNote(d, 'max', { author: ME, anchor: { kind: 'submission' }, body: 'x'.repeat(MAX_NOTE_BODY) })],
  ])('%s', (_name, change) => {
    expect(attempt(change)).toBeNull();
  });
});

describe('refused', () => {
  it.each<[string, (d: Y.Doc) => void, RegExp]>([
    ['a stroke in someone else’s name', (d) => strokesOf(d).set('x', stroke(OTHER)), /invalid stroke/],
    ['a stroke past the last page', (d) => strokesOf(d).set('x', stroke(ME, { page: 3 })), /invalid stroke/],
    ['changing an existing stroke', (d) => strokesOf(d).set('theirs', stroke(ME)), /immutable/],
    ['a note in someone else’s name', (d) => addNote(d, 'x', { author: OTHER, anchor: { kind: 'submission' } }), /author/],
    ['a note on an unknown problem', (d) => addNote(d, 'x', { author: ME, anchor: { kind: 'problem', problemId: 'nope' } }), /anchor/],
    ['a pin with a negative position', (d) => addNote(d, 'x', { author: ME, anchor: { kind: 'point', page: 0, x: -1, y: 5 } }), /anchor/],
    ['moving a pin past the last page', (d) => note(d, 'their-note').set('anchor', { kind: 'point', page: 3, x: 1, y: 1 }), /anchor/],
    ['an anchor with extra fields', (d) => note(d, 'their-note').set('anchor', { kind: 'submission', page: 1 }), /anchor/],
    ['changing a note’s author', (d) => note(d, 'their-note').set('author', ME), /author cannot change/],
    ['changing a note’s creation time', (d) => note(d, 'their-note').set('createdAt', 5), /createdAt cannot change/],
    ['swapping a note’s body for new text', (d) => note(d, 'their-note').set('body', new Y.Text('new')), /body cannot change/],
    [
      'replacing an existing note outright',
      (d) => addNote(d, 'their-note', { author: ME, anchor: { kind: 'submission' } }),
      /cannot be replaced/,
    ],
    [
      'a new note with an extra field',
      (d) => {
        const m = new Y.Map<unknown>();
        m.set('author', ME);
        m.set('anchor', { kind: 'submission' });
        m.set('createdAt', 1);
        m.set('body', new Y.Text(''));
        m.set('score', 10);
        notesOf(d).set('x', m);
      },
      /wrong fields/,
    ],
    ['a new note one character too long', (d) => addNote(d, 'x', { author: ME, anchor: { kind: 'submission' }, body: 'x'.repeat(MAX_NOTE_BODY + 1) }), /too long/],
    ['growing a note past the limit', (d) => body(d, 'their-note').insert(0, 'x'.repeat(MAX_NOTE_BODY)), /too long/],
    ['a review mark in someone else’s name', (d) => reviewsOf(d).set(P2, { by: OTHER, at: 1 }), /review/],
    ['a review mark with extra fields', (d) => reviewsOf(d).set(P2, { by: ME, at: 1, ok: true } as never), /review/],
    ['a review mark on an unknown problem', (d) => reviewsOf(d).set('nope', { by: ME, at: 1 }), /unknown problem/],
    ['an unknown top-level map', (d) => d.getMap('grades').set('ada', 'A'), /unexpected/],
    ['an unknown top-level text', (d) => d.getText('notes2').insert(0, 'x'), /unexpected/],
  ])('%s', (_name, change, message) => {
    expect(attempt(change)).toMatch(message);
  });

  it('a pin on a page when the page count is unknown is accepted, but not a negative page', () => {
    const noPages = { ...ctx, pageCount: null };
    expect(attempt((d) => addNote(d, 'x', { author: ME, anchor: { kind: 'point', page: 40, x: 1, y: 1 } }), { ctx: noPages })).toBeNull();
    expect(attempt((d) => addNote(d, 'x', { author: ME, anchor: { kind: 'point', page: -1, x: 1, y: 1 } }), { ctx: noPages })).toMatch(/anchor/);
  });

  it('malformed bytes', () => {
    expect(checkUpdate(server, new Uint8Array([1, 2, 3, 250, 251]), ctx)).toMatch(/malformed/);
  });

  it('an update that builds on state the server hasn’t seen', () => {
    // Another client adds a note the server never received; this client edits it.
    const elsewhere = new Y.Doc();
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(server));
    addNote(elsewhere, 'unseen', { author: ME, anchor: { kind: 'submission' }, body: 'a' });
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(elsewhere));
    const before = Y.encodeStateVector(client);
    body(client, 'unseen').insert(1, 'b');
    expect(checkUpdate(server, Y.encodeStateAsUpdate(client, before), ctx)).toMatch(/unknown state/);
  });

  it('never changes the live document while checking', () => {
    const before = Y.encodeStateAsUpdate(server);
    attempt((d) => strokesOf(d).set('x', stroke(OTHER)));
    attempt((d) => strokesOf(d).set('ok', stroke(ME)));
    expect(Y.encodeStateAsUpdate(server)).toEqual(before);
  });
});

describe('isEmptyUpdate', () => {
  it('recognises a sync reply that carries nothing', () => {
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
    expect(isEmptyUpdate(Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)))).toBe(true);
    strokesOf(client).set('x', stroke(ME));
    expect(isEmptyUpdate(Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)))).toBe(false);
  });
});

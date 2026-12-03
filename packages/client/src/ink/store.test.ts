import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { strokesOf, type Stroke } from '@grade/shared';
import { InkStore } from './store.ts';

// ARCHITECTURE.md §4.1: undo is scoped to the local client's origin, so a
// grader never undoes a colleague's stroke.

const stroke = (author: string, x = 1): Stroke => ({
  page: 0,
  tool: 'pen',
  color: 'purple',
  width: 2,
  points: [x, x, 0.5, x + 1, x + 1, 0.5],
  author,
  at: Date.now(),
});

/** Two graders on one layer, their documents synced as the server would. */
function twoGraders() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on('update', (u: Uint8Array, origin: unknown) => origin !== 'relay' && Y.applyUpdate(b, u, 'relay'));
  b.on('update', (u: Uint8Array, origin: unknown) => origin !== 'relay' && Y.applyUpdate(a, u, 'relay'));
  return { a, b, alice: new InkStore(a, 'alice'), bob: new InkStore(b, 'bob') };
}

const authors = (doc: Y.Doc) => [...strokesOf(doc).values()].map((s) => s.author).sort();

/** One pen-down: InkInput calls stopCapturing before each stroke or eraser drag. */
function draw(store: InkStore, s: Stroke) {
  store.undo.stopCapturing();
  store.add(s);
}

describe('undo', () => {
  it('removes only your own strokes, everywhere', () => {
    const { a, b, alice, bob } = twoGraders();
    draw(alice, stroke('alice'));
    draw(bob, stroke('bob'));
    expect(authors(a)).toEqual(['alice', 'bob']);

    alice.undo.undo();
    expect(authors(a)).toEqual(['bob']);
    expect(authors(b)).toEqual(['bob']);
    expect(alice.undo.canUndo()).toBe(false); // Bob's stroke is not on Alice's stack

    alice.undo.redo();
    expect(authors(b)).toEqual(['alice', 'bob']);
    bob.undo.undo();
    expect(authors(a)).toEqual(['alice']);
  });

  it('takes back one stroke per step', () => {
    const { a, alice } = twoGraders();
    draw(alice, stroke('alice', 1));
    draw(alice, stroke('alice', 5));
    draw(alice, stroke('alice', 9));
    alice.undo.undo();
    expect(strokesOf(a).size).toBe(2);
    alice.undo.undo();
    expect(strokesOf(a).size).toBe(1);
  });

  it('undoes your own erasing, which brings back a colleague’s stroke you erased', () => {
    const { a, b, alice, bob } = twoGraders();
    draw(bob, stroke('bob', 10));
    const [id] = [...strokesOf(a).keys()];
    alice.undo.stopCapturing();
    alice.erase([id!]);
    expect(strokesOf(b).size).toBe(0);
    alice.undo.undo();
    expect(authors(b)).toEqual(['bob']);
    // Bob's own undo still refers to his stroke.
    expect(bob.undo.canUndo()).toBe(true);
  });

  it('never touches strokes that arrive from elsewhere', () => {
    const { alice } = twoGraders();
    const remote = new Y.Doc();
    strokesOf(remote).set('r', stroke('carol'));
    Y.applyUpdate(alice.doc, Y.encodeStateAsUpdate(remote), 'remote');
    expect(alice.undo.canUndo()).toBe(false);
    expect(alice.size).toBe(1);
  });
});

describe('hitTest', () => {
  it('finds strokes near a point on the right page only', () => {
    const { alice } = twoGraders();
    draw(alice, stroke('alice', 100));
    expect(alice.hitTest(0, 100.5, 100.5, 2)).toHaveLength(1);
    expect(alice.hitTest(0, 150, 150, 2)).toHaveLength(0);
    expect(alice.hitTest(1, 100.5, 100.5, 2)).toHaveLength(0);
  });
});

describe('lasso edits', () => {
  it('moving another grader’s strokes makes copies that are mine, and one undo puts them back', () => {
    const { b, alice, bob } = twoGraders();
    draw(bob, stroke('bob', 10));
    draw(alice, stroke('alice', 50));
    const ids = alice.lassoed(0, [0, 0, 100, 0, 100, 100, 0, 100]);
    expect(ids).toHaveLength(2);
    const moved = alice.replace(ids, (s) => ({ points: s.points.map((v, i) => (i % 3 === 0 ? v + 5 : v)) }));
    expect(moved.map((id) => alice.get(id)!.author)).toEqual(['alice', 'alice']);
    expect(authors(b)).toEqual(['alice', 'alice']); // synced
    alice.undo.undo();
    expect([...alice.strokes.values()].map((s) => s.points[0]).sort((x, y) => x! - y!)).toEqual([10, 50]);
    expect(authors(b)).toEqual(['alice', 'bob']);
  });

  it('a recolour is one undo step and leaves strokes outside the lasso alone', () => {
    const { alice } = twoGraders();
    draw(alice, stroke('alice', 10));
    draw(alice, stroke('alice', 300));
    const [id] = alice.lassoed(0, [0, 0, 100, 0, 100, 100, 0, 100]);
    alice.replace([id!], () => ({ color: 'orange' }));
    expect([...alice.strokes.values()].map((s) => s.color).sort()).toEqual(['orange', 'purple']);
    alice.undo.undo();
    expect([...alice.strokes.values()].map((s) => s.color)).toEqual(['purple', 'purple']);
    expect(alice.size).toBe(2);
  });
});

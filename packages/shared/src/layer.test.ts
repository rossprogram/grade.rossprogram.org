import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_STROKE_POINTS, problemAt, problemsWithInk, strokesOf, validateStroke, type Stroke } from './layer.ts';

const stroke = (over: Partial<Stroke> = {}): Stroke => ({
  page: 0,
  tool: 'pen',
  color: 'purple',
  width: 2,
  points: [10, 20, 0.5, 11, 21, 0.6],
  author: 'alice',
  at: 1,
  ...over,
});

describe('validateStroke', () => {
  it('accepts a well-formed stroke', () => {
    expect(validateStroke(stroke())).toBe(true);
  });

  it('rejects forged authorship', () => {
    expect(validateStroke(stroke({ author: 'mallory' }), { author: 'alice' })).toBe(false);
    expect(validateStroke(stroke(), { author: 'alice' })).toBe(true);
  });

  it('rejects extra fields, bad enums and bad points', () => {
    expect(validateStroke({ ...stroke(), extra: 1 })).toBe(false);
    expect(validateStroke(stroke({ color: 'red' as never }))).toBe(false);
    expect(validateStroke(stroke({ tool: 'laser' as never }))).toBe(false);
    expect(validateStroke(stroke({ points: [1, 2] }))).toBe(false);
    expect(validateStroke(stroke({ points: [1, 2, 1.5] }))).toBe(false);
    expect(validateStroke(stroke({ points: [1, Number.NaN, 0.5] }))).toBe(false);
    expect(validateStroke(stroke({ page: -1 }))).toBe(false);
    expect(validateStroke(stroke({ page: 3 }), { pageCount: 3 })).toBe(false);
  });

  it('caps point count', () => {
    const pts = new Array((MAX_STROKE_POINTS + 1) * 3).fill(0.5);
    expect(validateStroke(stroke({ points: pts }))).toBe(false);
  });

  it('round-trips through a Yjs update unchanged', () => {
    const a = new Y.Doc();
    strokesOf(a).set('s1', stroke());
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const got = strokesOf(b).get('s1');
    expect(got).toEqual(stroke());
    expect(validateStroke(got)).toBe(true);
  });
});

describe('ink and problems', () => {
  const regions = [
    { problemId: 'p1', page: 0, y: 100 },
    { problemId: 'p2', page: 0, y: 400 },
    { problemId: 'p3', page: 1, y: 50 },
  ];
  const at = (page: number, y: number) => ({ page, points: [10, y - 5, 0.5, 20, y + 5, 0.5] });

  it('a stroke belongs to the problem whose region holds its middle', () => {
    expect([...problemsWithInk([at(0, 200)], regions)]).toEqual(['p1']);
    expect([...problemsWithInk([at(0, 500)], regions)]).toEqual(['p2']);
    expect([...problemsWithInk([at(1, 10)], regions)]).toEqual(['p2']); // p2 runs onto page 1
    expect([...problemsWithInk([at(2, 10)], regions)]).toEqual(['p3']);
    expect([...problemsWithInk([at(0, 50)], regions)]).toEqual([]); // above every start
    expect([...problemsWithInk([at(0, 200)], [])]).toEqual([]);
  });

  it('regions in any order', () => {
    expect(problemAt([...regions].reverse(), 0, 450)).toBe('p2');
  });
});

import { describe, expect, it } from 'vitest';
import { boundsOf, isLassoed, isRoughlyStraight, pointInPolygon, straightLine, translated } from './shapes.ts';

const pts = (xy: [number, number][]) => xy.flatMap(([x, y]) => [x, y, 0.5]);

describe('straightening', () => {
  it('snaps a wobbly line but not a curve, a hook or a dot', () => {
    expect(isRoughlyStraight(pts([[0, 0], [25, 3], [50, -2], [75, 2], [100, 0]]))).toBe(true);
    expect(isRoughlyStraight(pts([[0, 0], [50, 40], [100, 0]]))).toBe(false); // an arch
    expect(isRoughlyStraight(pts([[0, 0], [100, 0], [90, 30]]))).toBe(false); // a tick with a hook
    expect(isRoughlyStraight(pts([[0, 0], [3, 1]]))).toBe(false); // too short
  });

  it('makes evenly spaced samples ending exactly at both ends', () => {
    const line = straightLine(10, 10, 20, 10, 0.4);
    expect(line.slice(0, 3)).toEqual([10, 10, 0.4]);
    expect(line.slice(-3)).toEqual([20, 10, 0.4]);
    expect(line.length / 3).toBe(6);
  });
});

describe('lasso', () => {
  const square = [0, 0, 100, 0, 100, 100, 0, 100];
  it('tests points against the loop', () => {
    expect(pointInPolygon(50, 50, square)).toBe(true);
    expect(pointInPolygon(150, 50, square)).toBe(false);
  });
  it('takes a stroke when at least half of it is inside', () => {
    expect(isLassoed({ points: pts([[10, 10], [50, 50], [90, 90]]) }, square)).toBe(true);
    expect(isLassoed({ points: pts([[90, 50], [110, 50], [130, 50]]) }, square)).toBe(false);
    expect(isLassoed({ points: pts([[90, 50], [95, 50], [130, 50]]) }, square)).toBe(true);
  });
  it('bounds and moves strokes', () => {
    expect(boundsOf([{ points: pts([[10, 20], [30, 5]]), width: 2 }])).toEqual({ x0: 9, y0: 4, x1: 31, y1: 21 });
    expect(translated(pts([[1, 2]]), 10, -1)).toEqual([11, 1, 0.5]);
  });
});

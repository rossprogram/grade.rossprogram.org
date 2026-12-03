import { describe, expect, it } from 'vitest';
import { parseFeedbackTex, serializeFeedbackTex, TexParseError, type TexBlock } from './feedbackTex.ts';

describe('feedback.tex', () => {
  it('reads the example from ARCHITECTURE.md', () => {
    const text = 'Overall this is careful work.\n\n%% problem 3\nThe induction step assumes $n \\ge 2$.\n\n%% problem 5\nSee the hint for 4.\n';
    expect(parseFeedbackTex(text)).toEqual([
      { problem: null, text: 'Overall this is careful work.' },
      { problem: '3', text: 'The induction step assumes $n \\ge 2$.' },
      { problem: '5', text: 'See the hint for 4.' },
    ]);
  });

  it('treats a file with no markers as one general note', () => {
    expect(parseFeedbackTex('Nice work.\n\nSecond paragraph.')).toEqual([{ problem: null, text: 'Nice work.\n\nSecond paragraph.' }]);
  });

  it('allows repeated markers and further general notes', () => {
    const blocks = parseFeedbackTex('%% problem 1\na\n%% problem 1\nb\n%% general\nc');
    expect(blocks).toEqual([
      { problem: '1', text: 'a' },
      { problem: '1', text: 'b' },
      { problem: null, text: 'c' },
    ]);
  });

  it('names the line of an unknown problem label', () => {
    try {
      parseFeedbackTex('fine\n%% problem 1\nok\n%% problem 9\nhmm', new Set(['1', '2']));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(TexParseError);
      expect((e as TexParseError).line).toBe(4);
    }
  });

  it('skips empty sections and accepts CRLF', () => {
    expect(parseFeedbackTex('%% problem 1\r\n\r\n%% problem 2\r\nx\r\n')).toEqual([{ problem: '2', text: 'x' }]);
    expect(parseFeedbackTex('')).toEqual([]);
  });

  it('keeps TeX comments that are not markers', () => {
    expect(parseFeedbackTex('% a comment\n%% not a marker\n$x$')).toEqual([{ problem: null, text: '% a comment\n%% not a marker\n$x$' }]);
  });
});

// Round-trip property: for any notes, parse(serialize(notes)) gives the same
// notes (trimmed, empties dropped, general first), and serialize is stable.

function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

const PIECES = [
  'Check $n = 0$.',
  '%% problem 3',
  '%%% general',
  '%%problem x',
  '% just a comment',
  '',
  '  indented',
  '$$\\sum_{k=1}^n k$$',
  'Ünïcødé — “quotes”',
  '\\[ a \\equiv b \\pmod m \\]',
  '%% general',
  'line with trailing spaces   ',
];

function randomBlocks(r: () => number): TexBlock[] {
  const n = Math.floor(r() * 6);
  return Array.from({ length: n }, () => {
    const lines = Array.from({ length: 1 + Math.floor(r() * 4) }, () => PIECES[Math.floor(r() * PIECES.length)]!);
    return { problem: r() < 0.4 ? null : ['1', '2', '3a', '10'][Math.floor(r() * 4)]!, text: lines.join('\n') };
  });
}

const normalize = (blocks: TexBlock[]) => {
  const kept = blocks.map((b) => ({ ...b, text: b.text.trim() })).filter((b) => b.text);
  return [...kept.filter((b) => b.problem === null), ...kept.filter((b) => b.problem !== null)];
};

describe('round trip', () => {
  it('holds for 2000 random note sets, including note lines that look like markers', () => {
    const r = rng(42);
    for (let i = 0; i < 2000; i++) {
      const blocks = randomBlocks(r);
      const text = serializeFeedbackTex(blocks);
      const parsed = parseFeedbackTex(text);
      expect(parsed, text).toEqual(normalize(blocks));
      expect(serializeFeedbackTex(parsed)).toBe(text);
    }
  });
});

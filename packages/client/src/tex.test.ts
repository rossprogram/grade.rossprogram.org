import { describe, expect, it } from 'vitest';
import { macrosFromPreamble, renderTeX, splitMath } from './tex.ts';

describe('splitMath', () => {
  it('finds all four delimiters', () => {
    const segs = splitMath('a $x$ b $$y$$ c \\(z\\) d \\[w\\]');
    expect(segs.filter((s) => s.math).map((s) => [s.text, s.display])).toEqual([
      ['x', false],
      ['y', true],
      ['z', false],
      ['w', true],
    ]);
  });
  it('leaves escaped and unclosed dollars as text', () => {
    expect(splitMath('costs \\$5 and $3').every((s) => !s.math)).toBe(true);
  });
});

describe('renderTeX', () => {
  it('escapes everything outside math', () => {
    const html = renderTeX('<img src=x onerror=alert(1)> $x<y$');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('katex');
  });
  it('does not let math run \\href or html', () => {
    const html = renderTeX('$\\href{javascript:alert(1)}{x}$ $\\htmlId{a}{b}$');
    // Untrusted commands render as error text; the source survives only as escaped annotation text.
    expect(html).not.toMatch(/href=/);
    expect(html).not.toMatch(/<a\b/);
    expect(html).not.toContain('id="a"');
  });
  it('splits paragraphs on blank lines', () => {
    expect(renderTeX('one\n\ntwo').match(/<p>/g)).toHaveLength(2);
  });
  it('uses course macros', () => {
    const m = macrosFromPreamble('\\newcommand{\\Z}{\\mathbb{Z}}');
    expect(renderTeX('$\\Z$', m)).toContain('mathbb');
  });
});

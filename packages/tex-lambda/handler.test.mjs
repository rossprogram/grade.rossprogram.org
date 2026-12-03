import { describe, expect, it } from 'vitest';
import { chooseEngine } from './handler.mjs';

describe('chooseEngine', () => {
  it('defaults to pdfLaTeX', () => {
    expect(chooseEngine('\\documentclass{article}')).toBe('pdflatex');
  });
  it('follows a magic comment', () => {
    expect(chooseEngine('% !TEX program = lualatex\n\\documentclass{article}')).toBe('lualatex');
    expect(chooseEngine('%!TEX TS-program = XeLaTeX\n')).toBe('xelatex');
  });
  it('uses XeLaTeX for fontspec and unicode-math', () => {
    expect(chooseEngine('\\usepackage[no-math]{fontspec}')).toBe('xelatex');
    expect(chooseEngine('\\usepackage{amsmath,unicode-math}')).toBe('xelatex');
  });
  it('ignores an unknown engine name', () => {
    expect(chooseEngine('% !TEX program = bash\n', 'rm')).toBe('pdflatex');
  });
});

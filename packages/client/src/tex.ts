import katex from 'katex';
import 'katex/dist/katex.min.css';

// Notes and messages are TeX text with $, $$, \( and \[ math (PLAN.md,
// Feedback). Rendering is client-side only; the stored text is what was
// written. KaTeX runs with trust off, and everything outside math is escaped,
// because staff text is shown to students.

export type Macros = Record<string, string>;

/** Collect \newcommand / \def definitions from the course preamble. */
export function macrosFromPreamble(preamble: string): Macros {
  const macros: Macros = {};
  if (!preamble.trim()) return macros;
  try {
    katex.renderToString(preamble, { globalGroup: true, macros, throwOnError: false, trust: false });
  } catch {
    /* a broken preamble just yields fewer macros */
  }
  return macros;
}

type Segment = { math: boolean; display: boolean; text: string };

const OPENERS: [open: string, close: string, display: boolean][] = [
  ['$$', '$$', true],
  ['\\[', '\\]', true],
  ['\\(', '\\)', false],
  ['$', '$', false],
];

/** Split text into prose and math. An unclosed delimiter is left as prose. */
export function splitMath(src: string): Segment[] {
  const out: Segment[] = [];
  let text = '';
  let i = 0;
  outer: while (i < src.length) {
    if (src[i] === '\\' && src[i + 1] === '$') {
      text += '$';
      i += 2;
      continue;
    }
    for (const [open, close, display] of OPENERS) {
      if (!src.startsWith(open, i)) continue;
      let j = i + open.length;
      while (j < src.length) {
        if (src[j] === '\\' && close === '$') {
          j += 2;
          continue;
        }
        if (src.startsWith(close, j)) break;
        j++;
      }
      if (j >= src.length || j === i + open.length) break; // unclosed or empty: literal
      if (text) out.push({ math: false, display: false, text });
      text = '';
      out.push({ math: true, display, text: src.slice(i + open.length, j) });
      i = j + close.length;
      continue outer;
    }
    text += src[i];
    i++;
  }
  if (text) out.push({ math: false, display: false, text });
  return out;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Render note text to HTML. Paragraphs split on blank lines. */
export function renderTeX(src: string, macros: Macros = {}): string {
  const paragraphs: string[] = [];
  let current = '';
  const flush = () => {
    if (current.trim()) paragraphs.push(`<p>${current.trim()}</p>`);
    current = '';
  };
  for (const seg of splitMath(src)) {
    if (seg.math) {
      const html = katex.renderToString(seg.text, {
        displayMode: seg.display,
        macros: { ...macros },
        throwOnError: false,
        trust: false,
        strict: 'ignore',
        maxSize: 20,
        maxExpand: 500,
      });
      current += html;
    } else {
      const parts = escapeHtml(seg.text).split(/\n\s*\n/);
      parts.forEach((p, k) => {
        if (k > 0) flush();
        current += p.replace(/\n/g, ' ');
      });
    }
  }
  flush();
  return paragraphs.join('');
}

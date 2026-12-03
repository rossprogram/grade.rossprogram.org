// The feedback.tex file format for external editors (ARCHITECTURE.md §6).
//
//   Overall this is careful work.        ← text before any marker: a general note
//
//   %% problem 3
//   The induction step assumes $n \ge 2$.
//
//   %% general                           ← a further general note
//   ...
//
// A repeated `%% problem <label>` starts a second note on that problem. Only
// unpinned notes appear here; ink and pinned notes are never in the file.

/** Where an unpinned note goes: the whole submission, or a problem by label. */
export type TexBlock = { problem: string | null; text: string };

const MARKER = /^%%[ \t]*(?:problem[ \t]+(\S+)|general)[ \t]*$/;
// A note line that would read as a marker is written with one more %, and read back with one less.
const NEEDS_ESCAPE = /^%{2,}[ \t]*(?:problem|general)\b/;
const ESCAPED = /^%{3,}[ \t]*(?:problem|general)\b/;

export class TexParseError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`);
    this.line = line;
  }
}

/** Notes as file text. Empty notes are left out; text is trimmed. */
export function serializeFeedbackTex(blocks: TexBlock[]): string {
  const general = blocks.filter((b) => b.problem === null && b.text.trim());
  const problems = blocks.filter((b) => b.problem !== null && b.text.trim());
  const out: string[] = [];
  general.forEach((b, i) => out.push(i === 0 ? escape(b.text) : `%% general\n${escape(b.text)}`));
  for (const b of problems) out.push(`%% problem ${b.problem}\n${escape(b.text)}`);
  return out.length ? `${out.join('\n\n')}\n` : '';
}

/**
 * File text as notes, in file order. `labels`, when given, are the problem
 * labels that exist; an unknown one is an error naming its line.
 */
export function parseFeedbackTex(text: string, labels?: ReadonlySet<string>): TexBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: TexBlock[] = [];
  let current: { problem: string | null; lines: string[] } = { problem: null, lines: [] };
  const flush = () => {
    const t = current.lines.join('\n').trim();
    if (t) blocks.push({ problem: current.problem, text: t });
  };
  lines.forEach((line, i) => {
    const m = MARKER.exec(line);
    if (m) {
      flush();
      const label = m[1] ?? null;
      if (label !== null && labels && !labels.has(label)) throw new TexParseError(i + 1, `there is no problem “${label}”`);
      current = { problem: label, lines: [] };
      return;
    }
    current.lines.push(ESCAPED.test(line) ? line.slice(1) : line);
  });
  flush();
  return blocks;
}

function escape(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((l) => (NEEDS_ESCAPE.test(l) ? `%${l}` : l))
    .join('\n');
}

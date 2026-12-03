// Tests against the built image under Lambda's runtime emulator. Skipped
// unless it is running:
//   npm run build:image
//   docker run --rm -p 127.0.0.1:9001:8080 -e COMPILE_TIMEOUT_MS=8000 -e AWS_SECRET_ACCESS_KEY=canary-not-a-secret grade-tex:latest
import { describe, expect, it } from 'vitest';

const URL_ = process.env.TEX_LOCAL_URL ?? 'http://127.0.0.1:9001/2015-03-31/functions/function/invocations';
const up = await fetch(URL_, { method: 'POST', body: '{}' }).then(() => true, () => false);

const compile = async (src) => {
  const r = await (await fetch(URL_, { method: 'POST', body: JSON.stringify({ source: Buffer.from(src).toString('base64') }) })).json();
  return { ...r, text: r.pdf ? Buffer.from(r.pdf, 'base64').toString('latin1') : '' };
};
const doc = (body, pre = '') => `\\documentclass{article}\\usepackage{amsmath,amssymb}${pre}\\begin{document}${body}\\end{document}`;

describe.skipIf(!up)('TeX image', () => {
  it('compiles ordinary work, with TikZ', async () => {
    const r = await compile(doc('$\\sum_{k=1}^n k$ \\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}', '\\usepackage{tikz}'));
    expect(r.ok).toBe(true);
    expect(r.text.startsWith('%PDF-')).toBe(true);
  });

  it('switches to XeLaTeX for fontspec', async () => {
    const r = await compile(doc('Ünïcødé', '\\usepackage{fontspec}'));
    expect(r).toMatchObject({ ok: true, engine: 'xelatex' });
  });

  it('returns the log when TeX fails', async () => {
    const r = await compile(doc('\\nosuchmacro'));
    expect(r.ok).toBe(false);
    expect(r.log).toContain('Undefined control sequence');
  });

  it('refuses shell escape', async () => {
    const r = await compile(doc('\\immediate\\write18{echo PWNED}ok'));
    expect(r.log).toMatch(/runsystem\(echo PWNED\)\.\.\.disabled/);
  });

  it('stops a runaway compile at the time limit', async () => {
    const r = await compile(doc('\\def\\x{\\x}\\x'));
    expect(r.ok).toBe(false);
    expect(r.log).toMatch(/Stopped: compiling took longer/);
  }, 30_000);

  it('gives TeX none of the runtime’s environment', async () => {
    // \input of its own environment: the canary credential given to the container must not appear.
    const r = await compile(doc('\\catcode0=9 \\input{/proc/self/environ}'));
    expect(`${r.log}${r.text}`).not.toContain('canary-not-a-secret');
    expect(`${r.log}${r.text}`).not.toContain('AWS_');
  });
});

// Compile one TeX source (ARCHITECTURE.md §5.3). The only interface:
//   in:  { source: base64 of the .tex file, engine?: 'pdflatex' | 'xelatex' | 'lualatex' }
//   out: { ok, pdf?: base64, log, engine, durationMs }
// No network, no shell escape, nothing outside a fresh /tmp directory.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';

export const ENGINES = ['pdflatex', 'xelatex', 'lualatex'];
/** Lambda's response limit is about 6 MB; base64 adds a third. */
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const MAX_LOG_CHARS = 200_000;
/** Below the function timeout, so a runaway compile still returns its log. */
const COMPILE_MS = Number(process.env.COMPILE_TIMEOUT_MS ?? 60_000);

/** pdfLaTeX unless the source names an engine or loads fontspec/unicode-math. */
export function chooseEngine(source, requested) {
  if (ENGINES.includes(requested)) return requested;
  const magic = /^%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(\w+)/im.exec(source.slice(0, 2000));
  if (magic && ENGINES.includes(magic[1].toLowerCase())) return magic[1].toLowerCase();
  if (/\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(?:fontspec|unicode-math)\b/.test(source)) return 'xelatex';
  return 'pdflatex';
}

/**
 * TeX can read any file this process can (paranoid openin_any does not stop
 * absolute paths in current TeX Live), so it runs with only the variables it
 * needs: none of Lambda's credentials or runtime endpoints reach it.
 */
const TEX_ENV_KEYS = ['PATH', 'TEXMFVAR', 'TEXMFCONFIG', 'TEXMFHOME', 'HOME', 'shell_escape', 'openin_any', 'openout_any', 'LANG'];
const texEnv = () => Object.fromEntries(TEX_ENV_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));

const run = (cmd, args, cwd) =>
  new Promise((resolve) => {
    execFile(cmd, args, { cwd, env: texEnv(), timeout: COMPILE_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ timedOut: err?.killed === true, code: err ? (err.code ?? 1) : 0, out: `${stdout}${stderr}` }),
    );
  });

export async function handler(event) {
  const started = Date.now();
  const source = Buffer.from(event?.source ?? '', 'base64').toString('utf8');
  const engine = chooseEngine(source, event?.engine);
  if (!source.trim()) return { ok: false, log: 'The file is empty.', engine, durationMs: 0 };
  const dir = `/tmp/job-${randomUUID()}`;
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(`${dir}/main.tex`, source);
    const flag = { pdflatex: '-pdf', xelatex: '-xelatex', lualatex: '-lualatex' }[engine];
    const r = await run('latexmk', [flag, '-interaction=nonstopmode', '-halt-on-error', '-file-line-error', '-no-shell-escape', 'main.tex'], dir);
    let log = await readFile(`${dir}/main.log`, 'utf8').catch(() => r.out);
    if (r.timedOut) log += `\n\n[Stopped: compiling took longer than ${COMPILE_MS / 1000} seconds.]`;
    if (log.length > MAX_LOG_CHARS) log = `${log.slice(0, MAX_LOG_CHARS / 2)}\n[…]\n${log.slice(-MAX_LOG_CHARS / 2)}`;
    const pdf = await readFile(`${dir}/main.pdf`).catch(() => null);
    const durationMs = Date.now() - started;
    if (r.code !== 0 || !pdf) return { ok: false, log, engine, durationMs };
    if (pdf.length > MAX_PDF_BYTES) {
      return { ok: false, log: `${log}\n\n[The PDF compiled but is ${Math.round(pdf.length / 1e6)} MB, too large to return. Please upload a PDF instead.]`, engine, durationMs };
    }
    return { ok: true, pdf: pdf.toString('base64'), log, engine, durationMs };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

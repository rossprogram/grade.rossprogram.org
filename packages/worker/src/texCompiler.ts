import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { Config } from '@grade/server/config.ts';

// The one interface the rest of the system knows (ARCHITECTURE.md §5.3):
// source in, PDF and log out. Lambda in production; the same image under
// Docker (Lambda's runtime emulator) in development.

export type CompileResult = { ok: boolean; pdf?: Uint8Array; log: string; engine: string; durationMs?: number };

export interface TexCompiler {
  compile(source: Uint8Array): Promise<CompileResult>;
}

type Wire = { ok: boolean; pdf?: string; log: string; engine: string; durationMs?: number; errorMessage?: string };

const decode = (w: Wire): CompileResult => {
  if (w.errorMessage) throw new Error(`compiler failed: ${w.errorMessage}`);
  // A plain Uint8Array, not a Buffer: Buffer#slice shares memory, which pdf.js may detach.
  const pdf = w.pdf ? Uint8Array.from(Buffer.from(w.pdf, 'base64')) : undefined;
  return { ok: w.ok, pdf, log: w.log ?? '', engine: w.engine, durationMs: w.durationMs };
};

/** No network path at all: the worker invokes the function with its own IAM role. */
export class LambdaTexCompiler implements TexCompiler {
  private readonly client: LambdaClient;
  private readonly fn: string;
  constructor(cfg: Config['tex']) {
    this.client = new LambdaClient({ region: cfg.lambdaRegion });
    this.fn = cfg.lambdaFunction;
  }
  async compile(source: Uint8Array): Promise<CompileResult> {
    const r = await this.client.send(
      new InvokeCommand({ FunctionName: this.fn, Payload: Buffer.from(JSON.stringify({ source: Buffer.from(source).toString('base64') })) }),
    );
    if (r.FunctionError) throw new Error(`compiler failed: ${r.FunctionError}`);
    return decode(JSON.parse(Buffer.from(r.Payload!).toString('utf8')) as Wire);
  }
}

/**
 * The image run locally (docker compose --profile tex up -d). Lambda's
 * runtime emulator handles one invocation at a time and exits if a second
 * arrives mid-compile, so requests are queued here.
 */
export class LocalTexCompiler implements TexCompiler {
  private readonly url: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(url: string) {
    this.url = url;
  }
  compile(source: Uint8Array): Promise<CompileResult> {
    const next = this.queue.then(() => this.send(source));
    this.queue = next.catch(() => {});
    return next;
  }
  private async send(source: Uint8Array): Promise<CompileResult> {
    const r = await fetch(this.url, { method: 'POST', body: JSON.stringify({ source: Buffer.from(source).toString('base64') }) });
    if (!r.ok) throw new Error(`compiler failed: HTTP ${r.status}`);
    return decode((await r.json()) as Wire);
  }
}

export function createTexCompiler(cfg: Config['tex']): TexCompiler | null {
  if (cfg.compiler === 'lambda') return new LambdaTexCompiler(cfg);
  if (cfg.compiler === 'local') return new LocalTexCompiler(cfg.localUrl);
  return null;
}

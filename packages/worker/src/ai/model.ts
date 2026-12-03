import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

// The two model calls behind problem splitting (ARCHITECTURE.md §5.4). The
// model proposes; everything it returns is validated before use, and
// coordinates for typeset PDFs come from the PDF's text layer, never the model.

/** What the jobs need from a model; tests substitute recorded outputs. */
export interface ProblemModel {
  /** The problem labels in a problem-set PDF, in order. */
  extractProblems(pdf: Uint8Array): Promise<string[]>;
  /** For each label, the number of the line where that problem's answer starts, or null. */
  startsInLines(lines: string[], labels: string[]): Promise<Record<string, number | null>>;
  /** For a scan: for each label, the page (1-based) and fraction down it where the answer starts, or null. */
  startsInScan(pdf: Uint8Array, labels: string[]): Promise<Record<string, { page: number; fraction: number } | null>>;
}

/** The model declined; not retried (Haiku has no server-side fallback). */
export class ModelDeclined extends Error {}

/** Requests are capped at 32 MB; base64 adds a third. */
export const MAX_PDF_BYTES_FOR_MODEL = 22 * 1024 * 1024;
export const MAX_SCAN_PAGES = 100;

const Problems = z.object({ problems: z.array(z.object({ label: z.string() })) });
const LineStarts = z.object({ starts: z.array(z.object({ label: z.string(), line: z.number().int().nullable() })) });
const ScanStarts = z.object({
  starts: z.array(z.object({ label: z.string(), page: z.number().int().nullable(), fraction: z.number().nullable() })),
});

const pdfBlock = (pdf: Uint8Array): Anthropic.DocumentBlockParam => ({
  type: 'document',
  source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from(pdf).toString('base64') },
});

export class AnthropicProblemModel implements ProblemModel {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(model: string, client = new Anthropic()) {
    this.model = model;
    this.client = client;
  }

  async extractProblems(pdf: Uint8Array): Promise<string[]> {
    const out = await this.ask(
      [
        pdfBlock(pdf),
        {
          type: 'text',
          text:
            'This PDF is a problem set given to students. List the problems they are asked to solve, in order, ' +
            'using each label exactly as printed without the word "Problem" (for example "1", "2", "3a"). ' +
            'If a problem has parts that are printed as separate numbered items (like "3a" and "3b"), list each part; ' +
            'otherwise list only the top-level problems. Leave out examples, hints and anything that is not a problem to hand in.',
        },
      ],
      Problems,
    );
    return out.problems.map((p) => p.label.trim()).filter(Boolean);
  }

  async startsInLines(lines: string[], labels: string[]): Promise<Record<string, number | null>> {
    const numbered = lines.map((l, i) => `${i + 1}: ${l}`).join('\n');
    const out = await this.ask(
      [
        {
          type: 'text',
          text:
            `Below are the numbered text lines of a student's submitted problem set. The problems are: ${labels.join(', ')}.\n` +
            "For each problem, give the number of the line where the student's answer to it begins: usually a heading such as " +
            '"Problem 3", "3.", "Exercise 3" or "(3)". Give null for a problem whose answer you cannot find. ' +
            'Starts must be in the order of the problems.\n\n' +
            numbered,
        },
      ],
      LineStarts,
    );
    return Object.fromEntries(out.starts.map((s) => [s.label.trim(), s.line]));
  }

  async startsInScan(pdf: Uint8Array, labels: string[]): Promise<Record<string, { page: number; fraction: number } | null>> {
    const out = await this.ask(
      [
        pdfBlock(pdf),
        {
          type: 'text',
          text:
            `This PDF is a student's handwritten problem set. The problems are: ${labels.join(', ')}.\n` +
            "For each problem, give the page (1 for the first page) where the student's answer to it begins, and how far down " +
            'that page it begins as a fraction from 0 (top) to 1 (bottom). Give null for both when you cannot find it.',
        },
      ],
      ScanStarts,
    );
    return Object.fromEntries(
      out.starts.map((s) => [s.label.trim(), s.page === null || s.fraction === null ? null : { page: s.page, fraction: s.fraction }]),
    );
  }

  private async ask<S extends z.ZodType>(content: Anthropic.ContentBlockParam[], schema: S): Promise<z.infer<S>> {
    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 8000,
      output_config: { effort: 'low', format: zodOutputFormat(schema) },
      messages: [{ role: 'user', content }],
    });
    if (response.stop_reason === 'refusal') throw new ModelDeclined(`declined (${response.stop_details?.category ?? 'no category'})`);
    if (response.parsed_output == null) throw new Error(`no parsable output (stop reason ${response.stop_reason})`);
    return response.parsed_output;
  }
}

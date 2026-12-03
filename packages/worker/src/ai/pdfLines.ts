import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** A line of the PDF's text layer: its page, top (PDF points, top-left origin, after rotation) and text. */
export type PdfLine = { page: number; top: number; text: string };

export type PdfText = { pageCount: number; pageHeights: number[]; lines: PdfLine[] };

const SAME_LINE_PT = 2.5;

/** Text items grouped into lines by baseline, in reading order. */
export async function extractLines(bytes: Uint8Array): Promise<PdfText> {
  // pdf.js may detach the buffer it is given, so it gets a copy (Uint8Array.from, not Buffer#slice's view).
  const task = getDocument({ data: Uint8Array.from(bytes), disableFontFace: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    const lines: PdfLine[] = [];
    const pageHeights: number[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      pageHeights.push(viewport.height);
      const content = await page.getTextContent();
      const items: { x: number; baseline: number; size: number; str: string }[] = [];
      for (const it of content.items) {
        if (!('str' in it) || !it.str.trim()) continue;
        const [x, baseline] = viewport.convertToViewportPoint(it.transform[4], it.transform[5]) as [number, number];
        const size = Math.hypot(it.transform[2], it.transform[3]) || it.height || 10;
        items.push({ x, baseline, size, str: it.str });
      }
      items.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
      let current: typeof items = [];
      const flush = () => {
        if (!current.length) return;
        current.sort((a, b) => a.x - b.x);
        const size = Math.max(...current.map((i) => i.size));
        lines.push({ page: p - 1, top: Math.max(0, current[0]!.baseline - size), text: current.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim() });
        current = [];
      };
      for (const it of items) {
        if (current.length && Math.abs(it.baseline - current[0]!.baseline) > SAME_LINE_PT) flush();
        current.push(it);
      }
      flush();
      page.cleanup();
    }
    return { pageCount: doc.numPages, pageHeights, lines };
  } finally {
    await task.destroy();
  }
}

/** Too little text for its pages: a scan, so the model reads the pages themselves. */
export function looksScanned(t: PdfText): boolean {
  const chars = t.lines.reduce((n, l) => n + l.text.length, 0);
  return chars < 80 * t.pageCount;
}

// The legacy build includes polyfills: the modern one uses the Iterator global
// at load time, which older Safari (including many iPads) does not have.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy } from 'pdfjs-dist';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString();

export type { PDFDocumentProxy };

/** Page size in PDF points after the page's own rotation. */
export type PageSize = { width: number; height: number };

export type LoadedPdf = {
  doc: PDFDocumentProxy;
  sizes: PageSize[];
  /** Stable id for the file, used to key the local ink store. */
  fingerprint: string;
  name: string;
};

export async function loadPdf(data: Uint8Array, name: string): Promise<LoadedPdf> {
  const doc = await pdfjs.getDocument({ data }).promise;
  const sizes: PageSize[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    sizes.push({ width: vp.width, height: vp.height });
  }
  return { doc, sizes, fingerprint: doc.fingerprints[0] ?? name, name };
}

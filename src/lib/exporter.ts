// Builds PDFs and JPGs from the finished pages. Nothing is added to the pages:
// no watermark, logo, footer or "scanned by" text, and no app name in the PDF's
// hidden metadata either.
import { PDFDocument, rgb, type PDFRef } from 'pdf-lib';
import { pageAt, type Level } from './compress';
import { edgeColor } from './image';
import { addTextFont, drawText } from './pdfText';
import type { Page } from './types';

export type PageSize = 'a4' | 'fit';

const A4 = { w: 595.28, h: 841.89 }; // points (1/72 inch)
// Treat page images as 200 dpi when the PDF page should match the image size.
const FIT_DPI = 200;

export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return cleaned || 'Scan';
}

export async function buildPdf(
  pages: Page[],
  opts: { size: PageSize; level: Level; title: string; searchable?: boolean },
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle(opts.title);
  pdf.setProducer('');
  pdf.setCreator('');
  let font: PDFRef | null = null;
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const jpg = await pageAt(p, opts.level);
    const img = await pdf.embedJpg(await jpg.arrayBuffer());
    if (opts.size === 'fit') {
      // Page size comes from the full-size scan, so compressing doesn't shrink the page.
      const w = (p.outputWidth * 72) / FIT_DPI;
      const h = (p.outputHeight * 72) / FIT_DPI;
      const page = pdf.addPage([w, h]);
      page.drawImage(img, { x: 0, y: 0, width: w, height: h });
      if (opts.searchable && p.words) drawText(pdf, page, (font ??= addTextFont(pdf)), p.words, 0, 0, w, h);
    } else {
      // A4, turned sideways for wide pages, with the scan centred and scaled to fit.
      // Nearly square pages stay upright.
      const landscape = img.width > img.height * 1.08;
      const pw = landscape ? A4.h : A4.w;
      const ph = landscape ? A4.w : A4.h;
      const s = Math.min(pw / img.width, ph / img.height);
      const w = img.width * s;
      const h = img.height * s;
      const page = pdf.addPage([pw, ph]);
      // Fill the empty space with the scan's own paper colour, taken from the
      // edges that face it, so there's no visible rectangle around the scan.
      const gapIsTopBottom = ph - h > pw - w;
      if (Math.max(ph - h, pw - w) > 0.5) {
        const c = await edgeColor(p.output, gapIsTopBottom ? 'tb' : 'lr');
        page.drawRectangle({ x: 0, y: 0, width: pw, height: ph, color: rgb(c.r, c.g, c.b) });
      }
      const x = (pw - w) / 2;
      const y = (ph - h) / 2;
      page.drawImage(img, { x, y, width: w, height: h });
      if (opts.searchable && p.words) drawText(pdf, page, (font ??= addTextFont(pdf)), p.words, x, y, w, h);
    }
    onProgress?.(i + 1, pages.length);
  }
  const bytes = await pdf.save();
  return new Blob([bytes as BlobPart], { type: 'application/pdf' });
}

export async function buildJpgs(
  pages: Page[],
  level: Level,
  onProgress?: (done: number, total: number) => void,
): Promise<Blob[]> {
  const out: Blob[] = [];
  for (let i = 0; i < pages.length; i++) {
    out.push(await pageAt(pages[i], level));
    onProgress?.(i + 1, pages.length);
  }
  return out;
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Saves several files one after another. Browsers block bursts, so they're spaced out. */
export async function downloadAll(files: { blob: Blob; name: string }[]) {
  for (let i = 0; i < files.length; i++) {
    downloadBlob(files[i].blob, files[i].name);
    if (i < files.length - 1) await wait(700);
  }
}

export function canShareFiles(files: File[]): boolean {
  return typeof navigator.canShare === 'function' && navigator.canShare({ files });
}

/** Opens the phone's share sheet (save to Files, send by chat or email…). Returns false if cancelled. */
export async function shareFiles(files: File[], title: string): Promise<boolean> {
  try {
    await navigator.share({ files, title });
    return true;
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return false;
    throw e;
  }
}

export function pageFileNames(base: string, count: number, ext: string): string[] {
  if (count === 1) return [`${base}.${ext}`];
  const digits = String(count).length;
  return Array.from({ length: count }, (_, i) => `${base}-${String(i + 1).padStart(digits, '0')}.${ext}`);
}

// Text recognition with Tesseract.js. The engine and language files are served
// by this app (see scripts/copy-assets.mjs), and recognition runs in a worker
// on the device. Images are never uploaded.
import { createWorker, OEM, type Block, type Worker } from 'tesseract.js';
import type { PageText } from './types';

export type OcrLang = 'eng' | 'msa' | 'chi_sim';

export const OCR_LANGS: { id: OcrLang; label: string }[] = [
  { id: 'eng', label: 'English' },
  { id: 'msa', label: 'Malay' },
  { id: 'chi_sim', label: 'Chinese (Simplified)' },
];

export interface OcrProgress {
  page: number;
  pages: number;
  /** 0..1 for the whole job */
  overall: number;
  label: string;
}

let worker: Worker | null = null;
let workerLangs = '';
// The engine's progress messages go to whichever job is running now.
let onStatus: ((status: string, p: number) => void) | null = null;

async function getWorker(langs: OcrLang[]): Promise<Worker> {
  const key = [...langs].sort().join('+');
  if (worker && workerLangs === key) return worker;
  if (worker) {
    await worker.terminate();
    worker = null;
  }
  const w = await createWorker(langs, OEM.LSTM_ONLY, {
    workerPath: '/vendor/tesseract/worker.min.js',
    corePath: '/vendor/tesseract',
    langPath: '/vendor/tessdata',
    gzip: true,
    workerBlobURL: false,
    logger: (m: { status: string; progress: number }) => onStatus?.(m.status, m.progress),
  });
  worker = w;
  workerLangs = key;
  return w;
}

// Tesseract puts spaces between Chinese characters. Remove them, but keep
// spaces between words in English and Malay.
const CJK = '\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uff00-\\uffef';
const cjkGap = new RegExp(`([${CJK}])[ \\t]+(?=[${CJK}])`, 'g');

export function tidy(text: string): string {
  return text
    .replace(cjkGap, '$1')
    // Stray bars that Tesseract reads from page edges and dotted rules
    .replace(/^[ \t]*[|¦][ \t]*/gm, '')
    .replace(/[ \t]*[|¦][ \t]*$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    // Tesseract leaves a blank line between most lines; keep text compact
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Keeps each word with its position, for the text layer of searchable PDFs.
function placeWords(blocks: Block[] | null, w: number, h: number): PageText['lines'] {
  const r = (v: number) => Math.round(v * 1e5) / 1e5;
  return (blocks ?? [])
    .flatMap((b) => b.paragraphs)
    .flatMap((p) => p.lines)
    .map((l) =>
      l.words
        .filter((x) => x.text.trim() && !/^[|¦]+$/.test(x.text) && x.confidence > 20)
        .map((x) => ({ t: x.text, x0: r(x.bbox.x0 / w), y0: r(x.bbox.y0 / h), x1: r(x.bbox.x1 / w), y1: r(x.bbox.y1 / h) })),
    )
    .filter((l) => l.length);
}

/** Languages the person picked last time. */
export function savedLangs(): OcrLang[] {
  try {
    const v = JSON.parse(localStorage.getItem('ocr-langs') || '[]');
    const ok = Array.isArray(v) ? v.filter((x) => OCR_LANGS.some((l) => l.id === x)) : [];
    return ok.length ? ok : ['eng'];
  } catch {
    return ['eng'];
  }
}

function friendly(status: string): string {
  if (status.includes('loading tesseract core')) return 'Loading the text reader…';
  if (status.includes('language') || status.includes('traineddata')) return 'Loading language data…';
  if (status.includes('initializ')) return 'Getting ready…';
  if (status.includes('recognizing')) return 'Reading text…';
  return 'Working…';
}

export async function recognizePages(
  images: Blob[],
  langs: OcrLang[],
  onProgress: (p: OcrProgress) => void,
): Promise<{ text: string; words: PageText[] }> {
  if (!langs.length) throw new Error('Pick at least one language');
  let page = 0;
  const pages = images.length;
  // Setup counts as the first 10% of the bar, each page shares the rest.
  const report = (status: string, p: number) => {
    const recognizing = status.includes('recognizing');
    const overall = recognizing ? 0.1 + ((page + p) / pages) * 0.9 : Math.min(0.1, p * 0.1);
    onProgress({ page: page + 1, pages, overall, label: friendly(status) });
  };
  onProgress({ page: 1, pages, overall: 0, label: 'Loading the text reader…' });
  onStatus = report;
  const parts: string[] = [];
  const words: PageText[] = [];
  try {
    const w = await getWorker(langs);
    for (page = 0; page < pages; page++) {
      const size = await createImageBitmap(images[page]);
      const { width, height } = size;
      size.close();
      const { data } = await w.recognize(images[page], {}, { text: true, blocks: true });
      parts.push(tidy(data.text));
      words.push({ langs: langs.join('+'), lines: placeWords(data.blocks, width, height) });
    }
  } catch (e) {
    // A failed load can leave the engine half started; begin fresh next time.
    await stopOcr().catch(() => undefined);
    throw e instanceof Error ? e : new Error(String(e));
  } finally {
    onStatus = null;
  }
  onProgress({ page: pages, pages, overall: 1, label: 'Done' });
  const text = pages === 1 ? parts[0] : parts.map((t, i) => `— Page ${i + 1} —\n${t}`).join('\n\n');
  return { text, words };
}

/** Frees the OCR engine's memory. */
export async function stopOcr() {
  if (worker) {
    await worker.terminate();
    worker = null;
    workerLangs = '';
  }
}

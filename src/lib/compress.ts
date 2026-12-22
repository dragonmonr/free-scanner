// File sizes and compression for exports. Sizes shown in the app come from
// really compressing the pages, not from guesswork.
import { reencode } from './image';
import type { Page } from './types';

export interface Level {
  /** Longest side in pixels. */
  max: number;
  /** JPEG quality, 0..1. 1 means "use the saved page untouched". */
  quality: number;
}

export type LevelName = 'best' | 'balanced' | 'small';

export const LEVELS: Record<LevelName, Level> = {
  best: { max: Infinity, quality: 1 },
  balanced: { max: 2480, quality: 0.8 },
  small: { max: 1754, quality: 0.6 },
};

// Steps tried, biggest first, when a file has to fit under a size limit.
export const LADDER: Level[] = [
  LEVELS.best,
  { max: 3000, quality: 0.86 },
  LEVELS.balanced,
  { max: 2100, quality: 0.7 },
  LEVELS.small,
  { max: 1500, quality: 0.5 },
  { max: 1240, quality: 0.42 },
  { max: 1000, quality: 0.35 },
];

const done = new WeakMap<Blob, Map<string, Promise<Blob>>>();

/** The page's picture at a compression level. Remembers its work, so exporting after seeing the size is instant. */
export function pageAt(page: Page, level: Level): Promise<Blob> {
  if (level.quality >= 1) return Promise.resolve(page.output);
  const key = `${level.max}:${level.quality}`;
  let byLevel = done.get(page.output);
  if (!byLevel) done.set(page.output, (byLevel = new Map()));
  let p = byLevel.get(key);
  if (!p) {
    // Never hand back something bigger than what we started with.
    p = reencode(page.output, level.quality, level.max).then((b) => (b.size < page.output.size ? b : page.output));
    byLevel.set(key, p);
    p.catch(() => byLevel!.delete(key));
  }
  return p;
}

/** Rough size of everything around the pictures in a PDF. */
export const PDF_EXTRA = (pages: number) => 900 + pages * 420;

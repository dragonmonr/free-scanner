// Small helpers for moving pictures between files, blobs, canvases and ImageData.
import { MAX_SOURCE_SIZE } from '../config';
import { readLens } from './lens';
import type { Corners, Pt } from './types';

function makeCanvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function ctx2d(c: HTMLCanvasElement) {
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Your browser could not create an image canvas');
  return ctx;
}

async function decode(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if ('createImageBitmap' in window) {
    try {
      // Respects the photo's EXIF rotation, so portrait shots stay upright.
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
      /* fall back to <img> below (older Safari, odd formats) */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw new Error("That file couldn't be opened as an image. Try a JPG or PNG.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

function sizeOf(img: ImageBitmap | HTMLImageElement) {
  return img instanceof HTMLImageElement
    ? { w: img.naturalWidth, h: img.naturalHeight }
    : { w: img.width, h: img.height };
}

export function fitWithin(w: number, h: number, max: number) {
  const s = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)), scale: s };
}

export function canvasToBlob(c: HTMLCanvasElement, type = 'image/jpeg', quality = 0.92): Promise<Blob> {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), type, quality),
  );
}

/** Opens a photo as a canvas, shrunk if it's very large and turned the right way up. */
export async function openPhoto(file: Blob) {
  const lens = await readLens(file);
  const img = await decode(file);
  const { w: ow, h: oh } = sizeOf(img);
  if (!ow || !oh) throw new Error('That image looks empty.');
  const { w, h } = fitWithin(ow, oh, MAX_SOURCE_SIZE);
  const canvas = makeCanvas(w, h);
  const ctx = ctx2d(canvas);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  if ('close' in img) img.close();
  return { canvas, width: w, height: h, lens };
}

/** The copy of a photo that gets saved. Location and phone details are left out. */
export const encodePhoto = (c: HTMLCanvasElement) => canvasToBlob(c, 'image/jpeg', 0.92);

type Picture = Blob | HTMLCanvasElement;

/** A picture's pixels, optionally shrunk so its longest side is at most maxSize. */
export async function blobToImageData(src: Picture, maxSize = Infinity): Promise<ImageData> {
  if (src instanceof HTMLCanvasElement && Math.max(src.width, src.height) <= maxSize) {
    return ctx2d(src).getImageData(0, 0, src.width, src.height);
  }
  const c = await shrunk(src, maxSize);
  return ctx2d(c).getImageData(0, 0, c.width, c.height);
}

async function shrunk(src: Picture, maxSize: number): Promise<HTMLCanvasElement> {
  const img = src instanceof HTMLCanvasElement ? src : await decode(src);
  const { w: ow, h: oh } = img instanceof HTMLCanvasElement ? { w: img.width, h: img.height } : sizeOf(img);
  const { w, h } = fitWithin(ow, oh, maxSize);
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  if ('close' in img) img.close();
  return c;
}

export function imageDataToCanvas(data: ImageData): HTMLCanvasElement {
  const c = makeCanvas(data.width, data.height);
  ctx2d(c).putImageData(data, 0, 0);
  return c;
}

/** Re-encodes an image at a different JPEG quality (and optionally a smaller size). */
export async function reencode(src: Picture, quality: number, maxSize = Infinity): Promise<Blob> {
  return canvasToBlob(await shrunk(src, maxSize), 'image/jpeg', quality);
}

// Big enough to look sharp in the page grid on high-density phone screens.
export const THUMB_SIZE = 720;

export async function makeThumb(src: Picture, size = THUMB_SIZE): Promise<Blob> {
  return reencode(src, 0.86, size);
}

/** Longest side of an image, in pixels (0 if it can't be read). */
export async function longestSide(blob: Blob): Promise<number> {
  try {
    const b = await createImageBitmap(blob);
    const n = Math.max(b.width, b.height);
    b.close();
    return n;
  } catch {
    return 0;
  }
}

export function fullCorners(w: number, h: number): Corners {
  return [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: h },
    { x: 0, y: h },
  ];
}

export function scaleCorners(c: Corners, s: number): Corners {
  return c.map((p: Pt) => ({ x: p.x * s, y: p.y * s })) as Corners;
}

export function uid(): string {
  if ('randomUUID' in crypto) return crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/**
 * The colour of the paper along a page's edges (0..1 RGB). Used to fill the
 * space around a scan on an A4 page so it blends in with no visible border.
 * Pass which edges touch the empty space: 'tb' (top and bottom) or 'lr'.
 */
export async function edgeColor(blob: Blob, edges: 'tb' | 'lr'): Promise<{ r: number; g: number; b: number }> {
  const data = await blobToImageData(blob, 400);
  const { width: w, height: h, data: d } = data;
  const band = Math.max(1, Math.round((edges === 'tb' ? h : w) * 0.015));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const take = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    rs.push(d[i]);
    gs.push(d[i + 1]);
    bs.push(d[i + 2]);
  };
  if (edges === 'tb') {
    for (let y = 0; y < band; y++) for (let x = 0; x < w; x++) (take(x, y), take(x, h - 1 - y));
  } else {
    for (let x = 0; x < band; x++) for (let y = 0; y < h; y++) (take(x, y), take(w - 1 - x, y));
  }
  // Median ignores the odd dark mark (a line of text running to the edge).
  const med = (a: number[]) => a.sort((p, q) => p - q)[Math.floor(a.length / 2)] / 255;
  return { r: med(rs), g: med(gs), b: med(bs) };
}

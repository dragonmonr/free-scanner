// Small helpers for moving pictures between files, blobs, canvases and ImageData.
import { MAX_SOURCE_SIZE } from '../config';
import { readLens } from './lens';
import type { Corners, Pt } from './types';

export interface LoadedImage {
  blob: Blob;
  width: number;
  height: number;
  lens?: number;
}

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

/** Opens a photo, shrinks it if it's very large, and re-encodes it as JPEG. */
export async function loadPhoto(file: Blob): Promise<LoadedImage> {
  const lens = await readLens(file);
  const img = await decode(file);
  const { w: ow, h: oh } = sizeOf(img);
  if (!ow || !oh) throw new Error('That image looks empty.');
  const { w, h } = fitWithin(ow, oh, MAX_SOURCE_SIZE);
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  if ('close' in img) img.close();
  const blob = await canvasToBlob(c, 'image/jpeg', 0.92);
  return { blob, width: w, height: h, lens };
}

/** Reads a blob into pixels, optionally shrunk so its longest side is at most maxSize. */
export async function blobToImageData(blob: Blob, maxSize = Infinity): Promise<ImageData> {
  const img = await decode(blob);
  const { w: ow, h: oh } = sizeOf(img);
  const { w, h } = fitWithin(ow, oh, maxSize);
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  if ('close' in img) img.close();
  return ctx.getImageData(0, 0, w, h);
}

export function imageDataToCanvas(data: ImageData): HTMLCanvasElement {
  const c = makeCanvas(data.width, data.height);
  ctx2d(c).putImageData(data, 0, 0);
  return c;
}

export function imageDataToBlob(data: ImageData, quality = 0.92): Promise<Blob> {
  return canvasToBlob(imageDataToCanvas(data), 'image/jpeg', quality);
}

/** Re-encodes an image at a different JPEG quality (and optionally a smaller size). */
export async function reencode(blob: Blob, quality: number, maxSize = Infinity): Promise<Blob> {
  const data = await blobToImageData(blob, maxSize);
  return imageDataToBlob(data, quality);
}

// Big enough to look sharp in the page grid on high-density phone screens.
export const THUMB_SIZE = 720;

export async function makeThumb(blob: Blob, size = THUMB_SIZE): Promise<Blob> {
  return reencode(blob, 0.86, size);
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

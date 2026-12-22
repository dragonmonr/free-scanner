// Turns a photo plus edit settings into a finished page.
import { DETECT_SIZE, MAX_PAGE_SIZE, REFINE_SIZE } from '../config';
import { detectCorners, processPage, refineCorners, warmUp } from './cvClient';
import {
  blobToImageData,
  canvasToBlob,
  encodePhoto,
  fullCorners,
  imageDataToCanvas,
  makeThumb,
  openPhoto,
  reencode,
  scaleCorners,
  uid,
} from './image';
import type { Corners, Page, PageEdit } from './types';

export interface Draft {
  /** Set when re-editing an existing page. */
  pageId?: string;
  source: Blob;
  width: number;
  height: number;
  lens?: number;
  edit: PageEdit;
  /** True if the corners came from automatic detection. */
  detected: boolean;
}

export const defaultEdit = (corners: Corners): PageEdit => ({
  corners,
  filter: 'enhance',
  brightness: 0,
  contrast: 0,
  rotation: 0,
});

/** Finds the page in a photo. Returns full-image corners if nothing is found. */
export async function findPage(source: Blob | HTMLCanvasElement, width: number, height: number) {
  // Without the engine nothing can be cropped. Say so instead of quietly
  // keeping the whole photo, table and all.
  await warmUp();
  try {
    const small = await blobToImageData(source, DETECT_SIZE);
    const found = await detectCorners(small);
    if (found) {
      // Fine-tune on a bigger copy so the edges line up with the paper exactly.
      const big = await blobToImageData(source, REFINE_SIZE);
      const rough = scaleCorners(found, big.width / small.width);
      const exact = await refineCorners(big, rough).catch(() => rough);
      return { corners: scaleCorners(exact, width / big.width), detected: true };
    }
  } catch (e) {
    console.warn('Page detection failed', e);
  }
  return { corners: fullCorners(width, height), detected: false };
}

export async function draftFromFile(file: Blob): Promise<Draft> {
  const photo = await openPhoto(file);
  const [source, { corners, detected }] = await Promise.all([
    encodePhoto(photo.canvas),
    findPage(photo.canvas, photo.width, photo.height),
  ]);
  return { source, width: photo.width, height: photo.height, lens: photo.lens, edit: defaultEdit(corners), detected };
}

/** Photo to finished page in one go (batches and imports). Opens the photo only once, so it's quicker. */
export async function pageFromFile(file: Blob): Promise<Page> {
  const photo = await openPhoto(file);
  const saving = encodePhoto(photo.canvas);
  saving.catch(() => undefined); // reported below
  const { corners, detected } = await findPage(photo.canvas, photo.width, photo.height);
  const pixels = await blobToImageData(photo.canvas);
  const rest = { width: photo.width, height: photo.height, lens: photo.lens, edit: defaultEdit(corners), detected };
  const [out, source] = await Promise.all([processDraft(rest, pixels), saving]);
  photo.canvas.width = 0; // give the memory back right away
  return finishPage({ ...rest, source }, out);
}

export function draftFromPage(p: Page): Draft {
  return {
    pageId: p.id,
    source: p.source,
    width: p.sourceWidth,
    height: p.sourceHeight,
    lens: p.lens,
    edit: structuredClone(p.edit),
    detected: true,
  };
}

/** Runs the full-resolution crop, straighten and filter, and returns a page. */
export async function renderDraft(d: Draft): Promise<Page> {
  return finishPage(d, await processDraft(d, await blobToImageData(d.source)));
}

function processDraft(d: Omit<Draft, 'source'>, pixels: ImageData): Promise<ImageData> {
  // The source may have been decoded at a slightly different size; keep corners in step.
  const s = pixels.width / d.width;
  const { filter, brightness, contrast, rotation, curve, fingers } = d.edit;
  return processPage(
    pixels,
    scaleCorners(d.edit.corners, s),
    MAX_PAGE_SIZE,
    { filter, brightness, contrast, rotation },
    d.lens,
    { curve, fingers },
  );
}

async function finishPage(d: Draft, out: ImageData): Promise<Page> {
  const canvas = imageDataToCanvas(out);
  const [output, thumb] = await Promise.all([canvasToBlob(canvas, 'image/jpeg', 0.95), makeThumb(canvas)]);
  canvas.width = 0;
  return {
    id: d.pageId ?? uid(),
    source: d.source,
    sourceWidth: d.width,
    sourceHeight: d.height,
    lens: d.lens,
    edit: structuredClone(d.edit),
    output,
    outputWidth: out.width,
    outputHeight: out.height,
    thumb,
  };
}

/**
 * Makes a saved page take less space: the original photo is kept smaller (it's
 * only used if the page is edited again) and the page is compressed a little.
 */
export async function compactPage(p: Page): Promise<Page> {
  const long = Math.max(p.sourceWidth, p.sourceHeight);
  const next = { ...p };
  const s = Math.min(1, 2600 / long);
  const source = await reencode(p.source, 0.78, 2600);
  if (source.size < p.source.size * 0.9) {
    next.source = source;
    next.sourceWidth = Math.max(1, Math.round(p.sourceWidth * s));
    next.sourceHeight = Math.max(1, Math.round(p.sourceHeight * s));
    next.edit = { ...p.edit, corners: scaleCorners(p.edit.corners, s) };
  }
  const output = await reencode(p.output, 0.82);
  if (output.size < p.output.size * 0.9) next.output = output;
  return next;
}

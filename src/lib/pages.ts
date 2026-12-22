// Turns a photo plus edit settings into a finished page.
import { DETECT_SIZE, MAX_PAGE_SIZE, REFINE_SIZE } from '../config';
import { detectCorners, processPage, refineCorners } from './cvClient';
import { blobToImageData, fullCorners, imageDataToBlob, loadPhoto, makeThumb, scaleCorners, uid } from './image';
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
export async function findPage(source: Blob, width: number, height: number) {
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
  const photo = await loadPhoto(file);
  const { corners, detected } = await findPage(photo.blob, photo.width, photo.height);
  return { source: photo.blob, width: photo.width, height: photo.height, lens: photo.lens, edit: defaultEdit(corners), detected };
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
  const pixels = await blobToImageData(d.source);
  // The source may have been decoded at a slightly different size; keep corners in step.
  const s = pixels.width / d.width;
  const out = await processPage(pixels, scaleCorners(d.edit.corners, s), MAX_PAGE_SIZE, {
    filter: d.edit.filter,
    brightness: d.edit.brightness,
    contrast: d.edit.contrast,
    rotation: d.edit.rotation,
  }, d.lens, { curve: d.edit.curve, fingers: d.edit.fingers });
  const output = await imageDataToBlob(out, 0.95);
  const thumb = await makeThumb(output);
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

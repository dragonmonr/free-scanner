// Talks to the image worker. Each call returns a promise.
import type { Corners, Extras, FilterMode, Rotation, WorkerRequest } from './types';

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let readyPromise: Promise<void> | null = null;
let started = false; // the engine has loaded in the current worker

function getWorker(): Worker {
  if (!worker) {
    // Classic worker so it can load OpenCV with importScripts.
    worker = new Worker(new URL('./cv.worker.ts', import.meta.url));
    worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; result?: unknown; error?: string }>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.ok) p.resolve(e.data.result);
      else p.reject(new Error(e.data.error || 'Image processing failed'));
    };
    worker.onerror = (e) => {
      const err = new Error(e.message || 'The image engine stopped unexpectedly');
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      worker?.terminate();
      worker = null;
      if (started) readyPromise = null;
      started = false;
    };
  }
  return worker;
}

function call<T>(req: WorkerRequest, transfer: Transferable[] = []): Promise<T> {
  const w = getWorker();
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    w.postMessage({ id, req }, transfer);
  });
}

// The worker's own file can fail to download too, so start over a few times.
async function start(): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await call<boolean>({ type: 'init' });
      started = true;
      return;
    } catch (e) {
      if (tries >= 4) throw e;
      await new Promise((r) => setTimeout(r, 800 * tries));
    }
  }
}

/** Starts loading OpenCV in the background. Safe to call many times. */
export function warmUp(): Promise<void> {
  if (!readyPromise) {
    const attempt = start();
    readyPromise = attempt;
    attempt.catch(() => {
      if (readyPromise === attempt) readyPromise = null;
    });
  }
  return readyPromise;
}

export function detectCorners(image: ImageData): Promise<Corners | null> {
  return call({ type: 'detect', image });
}

/** Snaps rough corners onto the paper's real edges. */
export function refineCorners(image: ImageData, corners: Corners): Promise<Corners> {
  return call({ type: 'refine', image, corners });
}

export function warpPage(image: ImageData, corners: Corners, maxSize: number, lens?: number, extras?: Extras): Promise<ImageData> {
  return call({ type: 'warp', image, corners, maxSize, lens, extras });
}

export interface FilterOptions {
  filter: FilterMode;
  brightness: number;
  contrast: number;
  rotation: Rotation;
}

export function filterPage(image: ImageData, o: FilterOptions, key?: string): Promise<ImageData> {
  return call({ type: 'filter', image, key, ...o });
}

export function processPage(
  image: ImageData,
  corners: Corners,
  maxSize: number,
  o: FilterOptions,
  lens?: number,
  extras?: Extras,
): Promise<ImageData> {
  // Hands the pixels over instead of copying them, so `image` can't be used afterwards.
  return call({ type: 'process', image, corners, maxSize, lens, extras, ...o }, [image.data.buffer]);
}

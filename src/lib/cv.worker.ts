/// <reference lib="webworker" />
// Image processing worker. All the heavy OpenCV work runs here so the
// screen never freezes. Pixels come in as ImageData and go back as ImageData;
// nothing is ever sent over the network.

// This file must stay a plain script (no import/export statements) so it runs as
// a classic worker, which is what lets it load OpenCV with importScripts().
type Pt = import('./types').Pt;
type Corners = import('./types').Corners;
type FilterMode = import('./types').FilterMode;
type WorkerRequest = import('./types').WorkerRequest;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const scope = self as unknown as DedicatedWorkerGlobalScope & { cv: any };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CV = any;

let cvPromise: Promise<CV> | null = null;

function loadCv(): Promise<CV> {
  if (!cvPromise) {
    cvPromise = (async () => {
      scope.importScripts('/vendor/opencv/opencv.js');
      let cv = scope.cv;
      if (cv && typeof cv.then === 'function') {
        cv = await cv;
      } else if (cv && !cv.Mat) {
        await new Promise<void>((resolve) => {
          cv.onRuntimeInitialized = () => resolve();
        });
      }
      if (!cv || !cv.Mat) throw new Error('OpenCV failed to start');
      // Some Emscripten builds leave a `then` on the module, which would make
      // any later `await` on it loop forever.
      if (typeof cv.then === 'function') delete cv.then;
      scope.cv = cv;
      return cv;
    })();
    cvPromise.catch(() => {
      cvPromise = null;
    });
  }
  return cvPromise;
}

// Keeps track of every Mat we create so they can all be freed at the end.
// OpenCV.js memory is not garbage collected.
class Pool {
  private items: { delete(): void }[] = [];
  add<T extends { delete(): void }>(m: T): T {
    this.items.push(m);
    return m;
  }
  free() {
    for (const m of this.items) {
      try {
        m.delete();
      } catch {
        /* already freed */
      }
    }
    this.items = [];
  }
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

function orderCorners(pts: Pt[]): Corners {
  // top-left has the smallest x+y, bottom-right the largest;
  // top-right has the smallest y-x, bottom-left the largest.
  const bySum = [...pts].sort((a, b) => a.x + a.y - (b.x + b.y));
  const byDiff = [...pts].sort((a, b) => a.y - a.x - (b.y - b.x));
  return [bySum[0], byDiff[0], bySum[3], byDiff[3]];
}

function polygonArea(p: Pt[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i];
    const b = p[(i + 1) % p.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

function isConvexQuad(q: Corners): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function matToPoints(m: { data32S: Int32Array; rows: number }): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < m.rows; i++) out.push({ x: m.data32S[i * 2], y: m.data32S[i * 2 + 1] });
  return out;
}

interface Candidate {
  quad: Corners;
  area: number;
}

// Finds 4-sided shapes in a binary image.
// Moves each corner a little toward the middle. Used for edge-based shapes, whose
// outline sits just outside the paper because the edge lines were thickened.
function inset(q: Corners, px: number): Corners {
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
  const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
  return q.map((p) => {
    const d = Math.hypot(cx - p.x, cy - p.y) || 1;
    return { x: p.x + ((cx - p.x) / d) * px, y: p.y + ((cy - p.y) / d) * px };
  }) as Corners;
}

// True if one side of the shape runs along the photo's own edge. That usually
// means we found a patch of light or shadow, not a sheet of paper.
function hugsBorder(q: Corners, w: number, h: number): boolean {
  const m = Math.max(w, h) * 0.015;
  const onLeft = (p: Pt) => p.x <= m;
  const onRight = (p: Pt) => p.x >= w - m;
  const onTop = (p: Pt) => p.y <= m;
  const onBottom = (p: Pt) => p.y >= h - m;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    for (const side of [onLeft, onRight, onTop, onBottom]) if (side(a) && side(b)) return true;
  }
  return false;
}

function collectQuads(cv: CV, bin: any, imgArea: number, mode: number, found: Candidate[], shrink = 0) {
  const w = bin.cols;
  const h = bin.rows;
  const pool = new Pool();
  try {
    const contours = pool.add(new cv.MatVector());
    const hierarchy = pool.add(new cv.Mat());
    cv.findContours(bin, contours, hierarchy, mode, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      try {
        if (cv.contourArea(c) < imgArea * 0.04) continue;
        const hull = new cv.Mat();
        cv.convexHull(c, hull, false, true);
        const hullArea = cv.contourArea(hull);
        if (hullArea < imgArea * 0.1 || hullArea > imgArea * 0.985) {
          hull.delete();
          continue;
        }
        const peri = cv.arcLength(hull, true);
        let quad: Corners | null = null;
        for (let eps = 0.015; eps <= 0.12 && !quad; eps += 0.01) {
          const approx = new cv.Mat();
          cv.approxPolyDP(hull, approx, eps * peri, true);
          if (approx.rows === 4) quad = orderCorners(matToPoints(approx));
          approx.delete();
        }
        hull.delete();
        if (!quad || !isConvexQuad(quad)) continue;
        if (hugsBorder(quad, w, h)) continue;
        const area = polygonArea(quad);
        // The quad has to describe the shape well, not just be any 4 points on it.
        if (area / hullArea < 0.85 || area / hullArea > 1.2) continue;
        found.push({ quad: shrink ? inset(quad, shrink) : quad, area });
      } finally {
        c.delete();
      }
    }
  } finally {
    pool.free();
  }
}

function detect(cv: CV, img: ImageData): Corners | null {
  const pool = new Pool();
  try {
    const src = pool.add(cv.matFromImageData(img));
    const area = img.width * img.height;
    const gray = pool.add(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const blur = pool.add(new cv.Mat());
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);

    const found: Candidate[] = [];

    // 1. Edges: works when the page has a visible outline against any background.
    const edges = pool.add(new cv.Mat());
    cv.Canny(blur, edges, 30, 100);
    const k3 = pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
    cv.dilate(edges, edges, k3, new cv.Point(-1, -1), 2);
    collectQuads(cv, edges, area, cv.RETR_LIST, found, 2.5);

    // 2. Brightness: paper is usually lighter than the table it's on.
    const bright = pool.add(new cv.Mat());
    cv.threshold(blur, bright, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    const k9 = pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9)));
    cv.morphologyEx(bright, bright, cv.MORPH_CLOSE, k9);
    cv.morphologyEx(bright, bright, cv.MORPH_OPEN, k9);
    collectQuads(cv, bright, area, cv.RETR_EXTERNAL, found);

    // 3. Colour: catches white paper on light but coloured surfaces.
    const hsv = pool.add(new cv.Mat());
    const rgb = pool.add(new cv.Mat());
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const chans = pool.add(new cv.MatVector());
    cv.split(hsv, chans);
    const sat = chans.get(1);
    const lowSat = pool.add(new cv.Mat());
    cv.GaussianBlur(sat, lowSat, new cv.Size(7, 7), 0);
    sat.delete();
    cv.threshold(lowSat, lowSat, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
    cv.morphologyEx(lowSat, lowSat, cv.MORPH_CLOSE, k9);
    cv.morphologyEx(lowSat, lowSat, cv.MORPH_OPEN, k9);
    collectQuads(cv, lowSat, area, cv.RETR_EXTERNAL, found);

    if (!found.length) return null;
    found.sort((a, b) => b.area - a.area);
    return found[0].quad;
  } finally {
    pool.free();
  }
}

function outputSize(c: Corners, maxSize: number) {
  const [tl, tr, br, bl] = c;
  let w = Math.max(dist(tl, tr), dist(bl, br));
  let h = Math.max(dist(tl, bl), dist(tr, br));
  const scale = Math.min(1, maxSize / Math.max(w, h));
  w = Math.max(16, Math.round(w * scale));
  h = Math.max(16, Math.round(h * scale));
  return { w, h };
}

function warp(cv: CV, pool: Pool, src: any, c: Corners, maxSize: number) {
  const { w, h } = outputSize(c, maxSize);
  const from = pool.add(
    cv.matFromArray(4, 1, cv.CV_32FC2, [c[0].x, c[0].y, c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y]),
  );
  // Trim a hair off each side so a sliver of table never shows at the edges.
  const m = Math.max(w, h) * 0.004;
  const to = pool.add(cv.matFromArray(4, 1, cv.CV_32FC2, [-m, -m, w + m, -m, w + m, h + m, -m, h + m]));
  const M = pool.add(cv.getPerspectiveTransform(from, to));
  const out = pool.add(new cv.Mat());
  cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
  return out;
}

// Estimates the paper colour under the text (including shadows) and divides
// it out, so the paper becomes evenly white while the ink stays dark.
function flattenChannel(cv: CV, pool: Pool, ch: any) {
  const scale = Math.min(1, 512 / Math.max(ch.cols, ch.rows));
  const small = pool.add(new cv.Mat());
  cv.resize(ch, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
  const k = pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));
  cv.dilate(small, small, k, new cv.Point(-1, -1), 2);
  cv.medianBlur(small, small, 15);
  const bg = pool.add(new cv.Mat());
  cv.resize(small, bg, new cv.Size(ch.cols, ch.rows), 0, 0, cv.INTER_LINEAR);
  const out = pool.add(new cv.Mat());
  cv.divide(ch, bg, out, 255, -1);
  return out;
}

function levels(m: any, strength: number) {
  // Pushes everything that isn't paper-white darker: out = 255 - (255 - in) * strength
  m.convertTo(m, -1, strength, 255 * (1 - strength));
}

function sharpen(cv: CV, pool: Pool, m: any, amount: number) {
  const blur = pool.add(new cv.Mat());
  cv.GaussianBlur(m, blur, new cv.Size(0, 0), 1.1);
  cv.addWeighted(m, 1 + amount, blur, -amount, 0, m);
}

function applyFilter(
  cv: CV,
  pool: Pool,
  rgba: any,
  filter: FilterMode,
  brightness: number,
  contrast: number,
) {
  // Work in RGB / grey so brightness and contrast never touch the alpha channel.
  let work: any;
  if (filter === 'original') {
    work = pool.add(new cv.Mat());
    cv.cvtColor(rgba, work, cv.COLOR_RGBA2RGB);
  } else if (filter === 'grey') {
    work = pool.add(new cv.Mat());
    cv.cvtColor(rgba, work, cv.COLOR_RGBA2GRAY);
  } else if (filter === 'enhance') {
    const rgb = pool.add(new cv.Mat());
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    const chans = pool.add(new cv.MatVector());
    cv.split(rgb, chans);
    const flat = pool.add(new cv.MatVector());
    for (let i = 0; i < 3; i++) {
      const ch = chans.get(i);
      pool.add(ch);
      flat.push_back(flattenChannel(cv, pool, ch));
    }
    work = pool.add(new cv.Mat());
    cv.merge(flat, work);
    levels(work, 1.45);
    sharpen(cv, pool, work, 0.7);
  } else {
    // Black & white
    const gray = pool.add(new cv.Mat());
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    const flat = flattenChannel(cv, pool, gray);
    // Here brightness and contrast move the ink/paper cut-off instead of
    // greying the result, which is what you want from a B&W scan.
    if (brightness !== 0 || contrast !== 0) {
      const a = 1 + contrast / 100;
      flat.convertTo(flat, -1, a, brightness * 1.28 + 128 * (1 - a));
    }
    // 1. Global cut-off: fills thick strokes and bold text solidly.
    const global = pool.add(new cv.Mat());
    cv.threshold(flat, global, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    // 2. Local cut-off: keeps faint and thin text that the global one misses...
    let block = Math.round(Math.max(flat.cols, flat.rows) / 60);
    block = Math.max(11, block | 1);
    const local = pool.add(new cv.Mat());
    cv.adaptiveThreshold(flat, local, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, 9);
    // ...but only where the pixel is clearly darker than paper, so blank areas stay clean.
    const paper = pool.add(new cv.Mat());
    cv.threshold(flat, paper, 228, 255, cv.THRESH_BINARY);
    cv.bitwise_or(local, paper, local);
    work = pool.add(new cv.Mat());
    cv.bitwise_and(global, local, work);
    if (Math.max(work.cols, work.rows) > 1600) cv.medianBlur(work, work, 3);
    return toRgba(cv, pool, work);
  }

  if (brightness !== 0 || contrast !== 0) {
    const alpha = 1 + contrast / 100;
    const beta = brightness * 1.28 + 128 * (1 - alpha);
    work.convertTo(work, -1, alpha, beta);
  }

  return toRgba(cv, pool, work);
}

function toRgba(cv: CV, pool: Pool, work: any) {
  const out = pool.add(new cv.Mat());
  cv.cvtColor(work, out, work.channels() === 1 ? cv.COLOR_GRAY2RGBA : cv.COLOR_RGB2RGBA);
  return out;
}

function rotate(cv: CV, pool: Pool, m: any, rotation: number) {
  const r = ((rotation % 360) + 360) % 360;
  if (r === 0) return m;
  const code = r === 90 ? cv.ROTATE_90_CLOCKWISE : r === 180 ? cv.ROTATE_180 : cv.ROTATE_90_COUNTERCLOCKWISE;
  const out = pool.add(new cv.Mat());
  cv.rotate(m, out, code);
  return out;
}

function toImageData(m: any): ImageData {
  return new ImageData(new Uint8ClampedArray(m.data), m.cols, m.rows);
}

async function handle(req: WorkerRequest): Promise<{ result: unknown; transfer: Transferable[] }> {
  const cv = await loadCv();
  if (req.type === 'init') return { result: true, transfer: [] };

  if (req.type === 'detect') {
    return { result: detect(cv, req.image), transfer: [] };
  }

  const pool = new Pool();
  try {
    if (req.type === 'warp') {
      const src = pool.add(cv.matFromImageData(req.image));
      const out = toImageData(warp(cv, pool, src, req.corners, req.maxSize));
      return { result: out, transfer: [out.data.buffer] };
    }
    if (req.type === 'filter') {
      const src = pool.add(cv.matFromImageData(req.image));
      const filtered = applyFilter(cv, pool, src, req.filter, req.brightness, req.contrast);
      const out = toImageData(rotate(cv, pool, filtered, req.rotation));
      return { result: out, transfer: [out.data.buffer] };
    }
    if (req.type === 'process') {
      const src = pool.add(cv.matFromImageData(req.image));
      const flat = warp(cv, pool, src, req.corners, req.maxSize);
      const filtered = applyFilter(cv, pool, flat, req.filter, req.brightness, req.contrast);
      const out = toImageData(rotate(cv, pool, filtered, req.rotation));
      return { result: out, transfer: [out.data.buffer] };
    }
    throw new Error('Unknown request');
  } finally {
    pool.free();
  }
}

scope.onmessage = async (e: MessageEvent<{ id: number; req: WorkerRequest }>) => {
  const { id, req } = e.data;
  try {
    const { result, transfer } = await handle(req);
    scope.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    const message =
      typeof err === 'number'
        ? `OpenCV error ${err}`
        : err instanceof Error
          ? err.message
          : String(err);
    scope.postMessage({ id, ok: false, error: message });
  }
};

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

// How convincing a shape's outline is: samples points along each side and
// compares the brightness just inside with just outside. Paper edges show a
// clear step nearly everywhere; random shapes in the background don't.
function outlineScore(gray: any, q: Corners): number {
  const w = gray.cols;
  const h = gray.rows;
  const data: Uint8Array = gray.data;
  const at = (x: number, y: number) => {
    const xi = Math.min(w - 1, Math.max(0, Math.round(x)));
    const yi = Math.min(h - 1, Math.max(0, Math.round(y)));
    return data[yi * w + xi];
  };
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
  const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
  const d = Math.max(3, Math.max(w, h) * 0.012);
  let strong = 0;
  let total = 0;
  const steps: number[] = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    let nx = -(b.y - a.y) / len;
    let ny = (b.x - a.x) / len;
    // Make the normal point inward.
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    if ((cx - mx) * nx + (cy - my) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    for (let k = 1; k < 24; k++) {
      const t = k / 24;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      const ox = x - nx * d;
      const oy = y - ny * d;
      if (ox < 0 || oy < 0 || ox >= w || oy >= h) continue;
      const step = at(x + nx * d, y + ny * d) - at(ox, oy);
      steps.push(step);
      total++;
      if (Math.abs(step) > 14) strong++;
    }
  }
  if (total < 20) return 0;
  steps.sort((x, y) => x - y);
  const median = steps[steps.length >> 1];
  const support = strong / total;
  // Paper is normally lighter than what it lies on; a darker inside still
  // counts, a little less.
  const contrast = Math.min(1, Math.abs(median) / 35) * (median >= 0 ? 1 : 0.7);
  return support * support * (0.3 + 0.7 * contrast);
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
    // Biggest isn't always right (a desk mat or a shadow can make a big
    // 4-sided shape too). Score each shape by how clearly its outline shows a
    // change from inside to outside all the way round, then by its size.
    let best: Candidate | null = null;
    let bestScore = 0;
    for (const f of found) {
      const s = outlineScore(blur, f.quad) * Math.sqrt(f.area / area);
      if (s > bestScore) {
        bestScore = s;
        best = f;
      }
    }
    return best && bestScore > 0.08 ? best.quad : null;
  } finally {
    pool.free();
  }
}

// ---------- Corner refinement ----------
// Detection runs on a small copy of the photo, so its corners can be a few
// pixels off. Here each side is fitted to the paper's real edge on a larger
// copy: we look across the rough side for the strongest brightness change,
// fit a straight line through those points (ignoring outliers), and take
// where neighbouring lines cross as the new corners.

interface Line {
  px: number;
  py: number;
  dx: number;
  dy: number;
}

function fitLine(pts: Pt[]): Line | null {
  if (pts.length < 6) return null;
  let use = pts;
  let line: Line | null = null;
  for (let round = 0; round < 3; round++) {
    const n = use.length;
    const mx = use.reduce((s, p) => s + p.x, 0) / n;
    const my = use.reduce((s, p) => s + p.y, 0) / n;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const p of use) {
      sxx += (p.x - mx) ** 2;
      syy += (p.y - my) ** 2;
      sxy += (p.x - mx) * (p.y - my);
    }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    line = { px: mx, py: my, dx: Math.cos(ang), dy: Math.sin(ang) };
    // Drop the 25% of points furthest from the line and fit again.
    const l = line;
    const dist = (p: Pt) => Math.abs((p.x - l.px) * l.dy - (p.y - l.py) * l.dx);
    const sorted = [...use].sort((a, b) => dist(a) - dist(b));
    const keep = sorted.slice(0, Math.max(6, Math.floor(sorted.length * 0.75)));
    if (keep.length === use.length) break;
    use = keep;
  }
  return line;
}

function intersect(a: Line, b: Line): Pt | null {
  const den = a.dx * b.dy - a.dy * b.dx;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / den;
  return { x: a.px + t * a.dx, y: a.py + t * a.dy };
}

function refine(cv: CV, img: ImageData, q: Corners): Corners {
  const pool = new Pool();
  try {
    const src = pool.add(cv.matFromImageData(img));
    const gray = pool.add(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
    const g: Uint8Array = gray.data;
    const W = gray.cols;
    const H = gray.rows;
    const at = (x: number, y: number) => {
      // bilinear sample, clamped to the image
      x = Math.min(Math.max(x, 0), W - 1.001);
      y = Math.min(Math.max(y, 0), H - 1.001);
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      const i = y0 * W + x0;
      return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + W] * (1 - fx) + g[i + W + 1] * fx) * fy;
    };
    const R = Math.max(6, Math.round(Math.max(W, H) * 0.02));
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
    const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    const lines: (Line | null)[] = [];
    for (let i = 0; i < 4; i++) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      let nx = -(b.y - a.y) / len;
      let ny = (b.x - a.x) / len;
      // normal points away from the middle of the page
      if (((a.x + b.x) / 2 - cx) * nx + ((a.y + b.y) / 2 - cy) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      const strongest: Pt[] = [];
      const outermost: Pt[] = [];
      const samples = 48;
      for (let k = 0; k <= samples; k++) {
        const t = 0.08 + (0.84 * k) / samples; // stay away from the corners
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        const mags: number[] = [];
        let best = 0;
        let bestS = 0;
        for (let s2 = -R; s2 <= R; s2++) {
          const diff = at(x + (s2 - 1.5) * nx, y + (s2 - 1.5) * ny) - at(x + (s2 + 1.5) * nx, y + (s2 + 1.5) * ny);
          const mag = Math.abs(diff);
          mags.push(mag);
          if (mag > best) {
            best = mag;
            bestS = s2;
          }
        }
        if (best < 14) continue;
        strongest.push({ x: x + bestS * nx, y: y + bestS * ny });
        // Bold print near the edge can stand out more than the edge itself, so
        // also note the first clear change met when coming in from outside.
        for (let j = mags.length - 1; j >= 0; j--) {
          if (mags[j] >= Math.max(14, best * 0.4) && mags[j] >= (mags[j - 1] ?? 0) && mags[j] >= (mags[j + 1] ?? 0)) {
            outermost.push({ x: x + (j - R) * nx, y: y + (j - R) * ny });
            break;
          }
        }
      }
      // The paper's edge runs the whole length of the side; a line of print
      // doesn't. Keep whichever fit follows a real edge for longest.
      const follows = (l: Line | null) => {
        if (!l) return 0;
        let light = 0;
        let dark = 0;
        for (let k = 0; k <= 60; k++) {
          const t = 0.02 + (0.96 * k) / 60;
          const x = a.x + (b.x - a.x) * t;
          const y = a.y + (b.y - a.y) * t;
          const hit = intersect(l, { px: x, py: y, dx: nx, dy: ny });
          if (!hit || Math.hypot(hit.x - x, hit.y - y) > R * 1.5) continue;
          let step = 0;
          for (let o = -1.5; o <= 1.5; o += 0.75) {
            const d = at(hit.x + (o - 1.5) * nx, hit.y + (o - 1.5) * ny) - at(hit.x + (o + 1.5) * nx, hit.y + (o + 1.5) * ny);
            if (Math.abs(d) > Math.abs(step)) step = d;
          }
          if (step >= 12) light++;
          else if (step <= -12) dark++;
        }
        return Math.max(light, dark);
      };
      const l1 = fitLine(strongest);
      const l2 = fitLine(outermost);
      const f1 = follows(l1);
      const f2 = follows(l2);
      const line = f2 >= f1 ? l2 : l1;
      lines.push(Math.max(f1, f2) >= 61 * 0.4 ? line : null);
    }
    const out = q.map((p) => ({ ...p })) as Corners;
    for (let i = 0; i < 4; i++) {
      // corner i sits between side i-1 and side i
      const l1 = lines[(i + 3) % 4];
      const l2 = lines[i];
      if (!l1 || !l2) continue;
      const p = intersect(l1, l2);
      if (p && Math.hypot(p.x - q[i].x, p.y - q[i].y) <= R * 1.5) out[i] = p;
    }
    return isConvexQuad(out) ? out : q;
  } finally {
    pool.free();
  }
}

// The page's true shape (height / width). A sheet shot at an angle looks
// shorter than it is, so its side lengths in the photo can't be trusted: an
// angled A4 page can measure as a square. The four corners plus the lens tell
// us how the sheet was tilted, and from that its real proportions.
const A4_RATIO = Math.SQRT2;
const TYPICAL_LENS = 0.6; // main camera of most phones (about 26 mm)

function pageRatio(c: Corners, imgW: number, imgH: number, measured: number, lens?: number): number {
  const diag = Math.hypot(imgW, imgH);
  const [p0, p1, p2, p3] = c.map((p) => ({ x: (p.x - imgW / 2) / diag, y: (p.y - imgH / 2) / diag }));
  // Perspective map from a unit square to the four corners.
  const dx1 = p1.x - p2.x;
  const dx2 = p3.x - p2.x;
  const dy1 = p1.y - p2.y;
  const dy2 = p3.y - p2.y;
  const sx = p0.x - p1.x + p2.x - p3.x;
  const sy = p0.y - p1.y + p2.y - p3.y;
  const den = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(den) < 1e-9) return measured;
  const g = (sx * dy2 - dx2 * sy) / den;
  const h = (dx1 * sy - sx * dy1) / den;
  const a = { x: p1.x - p0.x + g * p1.x, y: p1.y - p0.y + g * p1.y, z: g };
  const b = { x: p3.x - p0.x + h * p3.x, y: p3.y - p0.y + h * p3.y, z: h };
  const ratioFor = (f: number) => Math.hypot(b.x / f, b.y / f, b.z) / Math.hypot(a.x / f, a.y / f, a.z);
  // With no lens info, the corners themselves reveal it when the page is
  // tilted both ways; otherwise assume a normal phone camera.
  let f = lens ?? TYPICAL_LENS;
  if (!lens && Math.abs(g * h) > 0.02) {
    const est = Math.sqrt(-(a.x * b.x + a.y * b.y) / (g * h));
    if (est > 0.45 && est < 1.5) f = est;
  }
  const r = ratioFor(f);
  if (!Number.isFinite(r) || r > measured * 2.2 || r < measured / 2.2) return measured;
  // Paper this close to A4 is A4; small errors come from the corners.
  const near = lens ? 0.04 : 0.055;
  if (Math.abs(r / A4_RATIO - 1) < near) return A4_RATIO;
  if (Math.abs(r * A4_RATIO - 1) < near) return 1 / A4_RATIO;
  return r;
}

function outputSize(c: Corners, maxSize: number, minSize: number, imgW: number, imgH: number, lens?: number) {
  const [tl, tr, br, bl] = c;
  let w = Math.max(dist(tl, tr), dist(bl, br));
  let h = Math.max(dist(tl, bl), dist(tr, br));
  // Stretch the shortened side back to its real length (never lose detail).
  const ratio = pageRatio(c, imgW, imgH, h / w, lens);
  if (h / w < ratio) h = w * ratio;
  else w = h / ratio;
  const long = Math.max(w, h);
  // A page that filled only part of the photo comes out small. Give it more
  // pixels (up to double) so text edges stay smooth after cleanup, instead of
  // turning into visible steps.
  const grow = minSize > long ? Math.min(2, minSize / long) : 1;
  const scale = Math.min(grow, maxSize / long);
  w = Math.max(16, Math.round(w * scale));
  h = Math.max(16, Math.round(h * scale));
  return { w, h };
}

function warp(cv: CV, pool: Pool, src: any, c: Corners, maxSize: number, minSize: number, lens?: number) {
  const { w, h } = outputSize(c, maxSize, minSize, src.cols, src.rows, lens);
  const from = pool.add(
    cv.matFromArray(4, 1, cv.CV_32FC2, [c[0].x, c[0].y, c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y]),
  );
  // Trim a hair off each side so a sliver of table never shows at the edges.
  const m = Math.max(w, h) * 0.002;
  const to = pool.add(cv.matFromArray(4, 1, cv.CV_32FC2, [-m, -m, w + m, -m, w + m, h + m, -m, h + m]));
  const M = pool.add(cv.getPerspectiveTransform(from, to));
  const out = pool.add(new cv.Mat());
  cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
  return out;
}

// Estimates the paper colour under the text (including shadows) and divides
// it out, so the paper becomes evenly white while the ink stays dark.
function flattenChannel(cv: CV, pool: Pool, ch: any) {
  const scale = Math.min(1, 600 / Math.max(ch.cols, ch.rows));
  const small = pool.add(new cv.Mat());
  cv.resize(ch, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
  // Remove the ink (grow the paper over it), then smooth so shadows fade out
  // gradually instead of leaving blotches.
  const k = pool.add(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7)));
  cv.dilate(small, small, k, new cv.Point(-1, -1), 2);
  cv.medianBlur(small, small, 21);
  cv.GaussianBlur(small, small, new cv.Size(0, 0), 6);
  const bg = pool.add(new cv.Mat());
  cv.resize(small, bg, new cv.Size(ch.cols, ch.rows), 0, 0, cv.INTER_LINEAR);
  const out = pool.add(new cv.Mat());
  cv.divide(ch, bg, out, 255, -1);
  cleanPaper(cv, pool, out);
  return out;
}

// Removes camera grain from blank paper. Single dark specks look like ink on
// their own, but not next to their neighbours: wherever the surroundings
// average out to paper, the pixel is set to pure white. Ink is left alone.
function cleanPaper(cv: CV, pool: Pool, m: any) {
  const d: Uint8Array = m.data;
  const hist = new Float64Array(256);
  let n = 0;
  for (let i = 0; i < d.length; i += 13) {
    hist[d[i]]++;
    n++;
  }
  // The most common light tone is the paper.
  let paper = 0;
  let most = 0;
  for (let v = 185; v < 254; v++) {
    const near = hist[v - 1] + hist[v] + hist[v + 1];
    if (near > most) {
      most = near;
      paper = v;
    }
  }
  let share = 0;
  let spread = 0;
  let below = 0;
  for (let v = Math.max(0, paper - 24); v <= 255; v++) {
    share += hist[v];
    if (v <= paper) {
      spread += hist[v] * (paper - v) ** 2;
      below += hist[v];
    }
  }
  if (share < n * 0.3) return; // a picture, not a page of text
  const grain = Math.sqrt(spread / Math.max(1, below));
  const hi = paper - Math.max(3, grain * 0.8);
  const lo = hi - Math.max(8, grain * 1.4);
  const around = pool.add(new cv.Mat());
  cv.GaussianBlur(m, around, new cv.Size(0, 0), Math.max(1.4, Math.max(m.cols, m.rows) / 1400));
  // keep = 1 on ink, 0 on paper, fading in between.
  around.convertTo(around, -1, -255 / (hi - lo), (255 * hi) / (hi - lo));
  cv.bitwise_not(m, m);
  cv.multiply(m, around, m, 1 / 255);
  cv.bitwise_not(m, m);
}

// Tone curve for scans: anything at or above `white` becomes pure paper white
// (which also hides grain on the paper), and darker tones are deepened gently
// so text gets crisper without looking burnt or blotchy.
const lutCache = new Map<string, any>();
function paperCurve(cv: CV, m: any, white: number, gamma: number) {
  const id = `${white}:${gamma}`;
  let lut = lutCache.get(id);
  if (!lut) {
    const v: number[] = [];
    for (let i = 0; i < 256; i++) v.push(i >= white ? 255 : Math.round(255 * Math.pow(i / white, gamma)));
    lut = cv.matFromArray(1, 256, cv.CV_8UC1, v);
    lutCache.set(id, lut);
  }
  cv.LUT(m, lut, m);
}

// Paints over thin dark strips along the page edges (bits of table that
// slipped inside the corners) using the nearest clean row or column.
function cleanEdges(m: any) {
  const w = m.cols;
  const h = m.rows;
  const c = m.channels();
  const d: Uint8Array = m.data;
  const lum = (i: number) => (c === 1 ? d[i] : (d[i] + d[i + 1] + d[i + 2]) / 3);
  const rowMean = (y: number) => {
    let s = 0;
    for (let x = 0; x < w; x += 2) s += lum((y * w + x) * c);
    return s / Math.ceil(w / 2);
  };
  const colMean = (x: number) => {
    let s = 0;
    for (let y = 0; y < h; y += 2) s += lum((y * w + x) * c);
    return s / Math.ceil(h / 2);
  };
  // Typical paper brightness, from the middle of the page.
  const mids: number[] = [];
  for (let y = Math.floor(h * 0.2); y < h * 0.8; y += Math.max(1, Math.floor(h / 40))) mids.push(rowMean(y));
  mids.sort((a, b) => a - b);
  const paper = mids[Math.floor(mids.length * 0.75)] ?? 255;
  const dark = (v: number) => v < paper - 35;
  const bandY = Math.max(2, Math.round(h * 0.025));
  const bandX = Math.max(2, Math.round(w * 0.025));
  // top / bottom
  for (const [start, step] of [
    [0, 1],
    [h - 1, -1],
  ]) {
    let k = 0;
    while (k < bandY && dark(rowMean(start + step * k))) k++;
    if (k > 0 && k < bandY) {
      const src = (start + step * k) * w * c;
      for (let j = 0; j < k; j++) d.copyWithin((start + step * j) * w * c, src, src + w * c);
    }
  }
  // left / right
  for (const [start, step] of [
    [0, 1],
    [w - 1, -1],
  ]) {
    let k = 0;
    while (k < bandX && dark(colMean(start + step * k))) k++;
    if (k > 0 && k < bandX) {
      const sx = start + step * k;
      for (let y = 0; y < h; y++) {
        const row = y * w * c;
        for (let j = 0; j < k; j++) {
          const dx = start + step * j;
          for (let ch = 0; ch < c; ch++) d[row + dx * c + ch] = d[row + sx * c + ch];
        }
      }
    }
  }
}

function sharpen(cv: CV, pool: Pool, m: any, amount: number, sigma = 1.0) {
  const blur = pool.add(new cv.Mat());
  cv.GaussianBlur(m, blur, new cv.Size(0, 0), sigma);
  cv.addWeighted(m, 1 + amount, blur, -amount, 0, m);
}

// Replaces the outermost few pixels with the paper just inside them. Warping
// can leave a thin dark rim there from the table.
function fixRim(cv: CV, m: any) {
  const n = Math.max(2, Math.round(Math.max(m.cols, m.rows) * 0.002));
  if (m.cols <= n * 4 || m.rows <= n * 4) return;
  const copy = (sx: number, sy: number, w: number, h: number, dx: number, dy: number) => {
    const src = m.roi(new cv.Rect(sx, sy, w, h));
    const dst = m.roi(new cv.Rect(dx, dy, w, h));
    src.copyTo(dst);
    src.delete();
    dst.delete();
  };
  for (let i = 0; i < n; i++) {
    copy(0, n, m.cols, 1, 0, i);
    copy(0, m.rows - n - 1, m.cols, 1, 0, m.rows - 1 - i);
  }
  for (let i = 0; i < n; i++) {
    copy(n, 0, 1, m.rows, i, 0);
    copy(m.cols - n - 1, 0, 1, m.rows, m.cols - 1 - i, 0);
  }
}

function applyFilter(
  cv: CV,
  pool: Pool,
  rgba: any,
  filter: FilterMode,
  brightness: number,
  contrast: number,
  flatGrey?: any,
) {
  // Work in RGB / grey so brightness and contrast never touch the alpha channel.
  let work: any;
  if (filter === 'original') {
    work = pool.add(new cv.Mat());
    cv.cvtColor(rgba, work, cv.COLOR_RGBA2RGB);
  } else if (filter === 'grey') {
    // A clean greyscale scan: shadows evened out, paper white, ink kept natural.
    const gray = pool.add(new cv.Mat());
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    work = flattenChannel(cv, pool, gray);
    paperCurve(cv, work, 238, 1.25);
    sharpen(cv, pool, work, 0.5, Math.max(1, Math.max(work.cols, work.rows) / 1800));
    cleanEdges(work);
    fixRim(cv, work);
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
    paperCurve(cv, work, 236, 1.45);
    sharpen(cv, pool, work, 0.55, Math.max(1, Math.max(work.cols, work.rows) / 1800));
    cleanEdges(work);
    fixRim(cv, work);
  } else {
    // Black & white
    const flat = flatGrey ? pool.add(flatGrey.clone()) : bwBase(cv, pool, rgba);
    // In B&W, Brightness moves the ink/paper cut-off (higher = more white,
    // lighter strokes) and Contrast sets how crisp letter edges are. Shifting
    // the picture's brightness wouldn't work: the cut-offs follow it.
    const shift = brightness * 0.6;
    // 1. Global cut-off: fills thick strokes and bold text solidly.
    const global = pool.add(new cv.Mat());
    const otsu = cv.threshold(flat, global, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    if (shift !== 0) cv.threshold(flat, global, Math.max(1, Math.min(254, otsu - shift)), 255, cv.THRESH_BINARY);
    // 2. Local cut-off: keeps faint and thin text that the global one misses...
    let block = Math.round(Math.max(flat.cols, flat.rows) / 60);
    block = Math.max(11, block | 1);
    const local = pool.add(new cv.Mat());
    cv.adaptiveThreshold(flat, local, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, Math.max(1, 9 + brightness * 0.15));
    // ...but only where the pixel is clearly darker than paper, so blank areas stay clean.
    const paper = pool.add(new cv.Mat());
    cv.threshold(flat, paper, Math.max(120, Math.min(250, 228 - shift)), 255, cv.THRESH_BINARY);
    cv.bitwise_or(local, paper, local);
    work = pool.add(new cv.Mat());
    cv.bitwise_and(global, local, work);
    if (Math.max(work.cols, work.rows) > 1600) cv.medianBlur(work, work, 3);
    cleanEdges(work);
    // Soften the hard 0/255 step by a hair and then tighten it again, which
    // gives letters smooth, crisp edges instead of jagged pixel stairs.
    cv.GaussianBlur(work, work, new cv.Size(0, 0), 0.8);
    const edge = Math.max(1.2, 2 + contrast / 30);
    work.convertTo(work, -1, edge, 128 * (1 - edge));
    // Clear specks hugging the very edge (left over from the table's edge).
    const e = Math.max(2, Math.round(Math.max(work.cols, work.rows) * 0.006));
    const white = new cv.Scalar(255);
    cv.rectangle(work, new cv.Point(0, 0), new cv.Point(work.cols - 1, e - 1), white, -1);
    cv.rectangle(work, new cv.Point(0, work.rows - e), new cv.Point(work.cols - 1, work.rows - 1), white, -1);
    cv.rectangle(work, new cv.Point(0, 0), new cv.Point(e - 1, work.rows - 1), white, -1);
    cv.rectangle(work, new cv.Point(work.cols - e, 0), new cv.Point(work.cols - 1, work.rows - 1), white, -1);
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

// Greyscale page with shadows removed: the starting point for B&W.
function bwBase(cv: CV, pool: Pool, rgba: any) {
  const gray = pool.add(new cv.Mat());
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  return flattenChannel(cv, pool, gray);
}

// The last cleaned-up preview page, reused while sliders move.
let cached: { id: string; mat: any } | null = null;

function adjustLight(cv: CV, pool: Pool, rgba: any, brightness: number, contrast: number) {
  if (brightness === 0 && contrast === 0) return rgba;
  const rgb = pool.add(new cv.Mat());
  cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
  const alpha = 1 + contrast / 100;
  rgb.convertTo(rgb, -1, alpha, brightness * 1.28 + 128 * (1 - alpha));
  return toRgba(cv, pool, rgb);
}

async function handle(req: WorkerRequest): Promise<{ result: unknown; transfer: Transferable[] }> {
  const cv = await loadCv();
  if (req.type === 'init') return { result: true, transfer: [] };

  if (req.type === 'detect') {
    return { result: detect(cv, req.image), transfer: [] };
  }
  if (req.type === 'refine') {
    return { result: refine(cv, req.image, req.corners), transfer: [] };
  }

  const pool = new Pool();
  try {
    if (req.type === 'warp') {
      const src = pool.add(cv.matFromImageData(req.image));
      const out = toImageData(warp(cv, pool, src, req.corners, req.maxSize, req.maxSize, req.lens));
      return { result: out, transfer: [out.data.buffer] };
    }
    if (req.type === 'filter') {
      let filtered: any;
      if (req.key && req.filter !== 'bw') {
        // Moving a slider only changes brightness/contrast, which is applied
        // last. Keep the cleaned-up page and redo just that cheap step.
        const id = `${req.key}|${req.filter}`;
        if (!cached || cached.id !== id) {
          cached?.mat.delete();
          cached = null;
          const src = pool.add(cv.matFromImageData(req.image));
          const base = applyFilter(cv, pool, src, req.filter, 0, 0);
          cached = { id, mat: base.clone() };
        }
        filtered = adjustLight(cv, pool, cached.mat, req.brightness, req.contrast);
      } else if (req.key) {
        // B&W: brightness moves the ink cut-off, so keep the step before it.
        const id = `${req.key}|bw`;
        if (!cached || cached.id !== id) {
          cached?.mat.delete();
          cached = null;
          const src = pool.add(cv.matFromImageData(req.image));
          cached = { id, mat: bwBase(cv, pool, src).clone() };
        }
        filtered = applyFilter(cv, pool, cached.mat, 'bw', req.brightness, req.contrast, cached.mat);
      } else {
        const src = pool.add(cv.matFromImageData(req.image));
        filtered = applyFilter(cv, pool, src, req.filter, req.brightness, req.contrast);
      }
      const out = toImageData(rotate(cv, pool, filtered, req.rotation));
      return { result: out, transfer: [out.data.buffer] };
    }
    if (req.type === 'process') {
      const src = pool.add(cv.matFromImageData(req.image));
      const flat = warp(cv, pool, src, req.corners, req.maxSize, Math.min(req.maxSize, 2400), req.lens);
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

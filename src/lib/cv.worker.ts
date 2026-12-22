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
type Extras = import('./types').Extras;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const scope = self as unknown as DedicatedWorkerGlobalScope & { cv: any };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CV = any;

let cvPromise: Promise<CV> | null = null;

function loadCv(): Promise<CV> {
  if (!cvPromise) {
    cvPromise = (async () => {
      // A dropped connection shouldn't cost anyone a scan, so try a few times.
      for (let tries = 1; ; tries++) {
        try {
          scope.importScripts('/vendor/opencv/opencv.js');
          break;
        } catch (e) {
          if (tries >= 4) throw new Error("The scanner engine didn't load. Check your connection and try again.", { cause: e });
          await new Promise((r) => setTimeout(r, 700 * tries));
        }
      }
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

// A real copy. (OpenCV.js's own clone() can hand back the same pixels.)
function copyOf(cv: CV, m: any) {
  const out = new cv.Mat();
  m.copyTo(out);
  return out;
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

    // The same per colour: a dark green letterhead on brown wood has a clear
    // outline in colour but hardly any in greyscale.
    const planes = pool.add(new cv.MatVector());
    cv.split(src, planes);
    const all = pool.add(new cv.Mat(gray.rows, gray.cols, cv.CV_8UC1, new cv.Scalar(0)));
    for (let i = 0; i < 3; i++) {
      const pl = pool.add(planes.get(i));
      cv.GaussianBlur(pl, pl, new cv.Size(5, 5), 0);
      const e = pool.add(new cv.Mat());
      cv.Canny(pl, e, 24, 70);
      cv.bitwise_or(all, e, all);
    }
    cv.dilate(all, all, k3, new cv.Point(-1, -1), 2);
    collectQuads(cv, all, area, cv.RETR_LIST, found, 2.5);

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
    if (!best || bestScore <= 0.08) return null;
    return includeHeader(rgb, best.quad);
  } finally {
    pool.free();
  }
}

// A page with a dark band across the top (or bottom) can look as if it starts
// below the band. So follow the two neighbouring sides past where the page
// seems to end. If both clearly carry on (a different colour inside than
// outside), the page does too, up to where they stop.
function includeHeader(rgb: any, q: Corners): Corners {
  const w: number = rgb.cols;
  const h: number = rgb.rows;
  const d: Uint8Array = rgb.data;
  const long = Math.max(w, h);
  const patch = (x: number, y: number) => {
    const s = [0, 0, 0];
    let k = 0;
    for (let yy = Math.round(y) - 1; yy <= y + 1.5; yy++) {
      for (let xx = Math.round(x) - 1; xx <= x + 1.5; xx++) {
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        for (let c = 0; c < 3; c++) s[c] += d[(yy * w + xx) * 3 + c];
        k++;
      }
    }
    return k ? s.map((v) => v / k) : null;
  };
  const differ = (a: Pt, b: Pt) => {
    const c1 = patch(a.x, a.y);
    const c2 = patch(b.x, b.y);
    if (!c1 || !c2) return false;
    const l1 = c1[0] + c1[1] + c1[2] + 30;
    const l2 = c2[0] + c2[1] + c2[2] + 30;
    return Math.max(...c1.map((v, i) => Math.abs(v / l1 - c2[i] / l2))) > 0.07 || Math.abs(l1 - l2) > 75;
  };
  const out = q.map((p) => ({ ...p })) as Corners;
  for (let i = 0; i < 4; i++) {
    // Side from corner a to corner b; its neighbours run on from d->a and c->b.
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const e = q[(i + 3) % 4];
    const la = dist(e, a) || 1;
    const lb = dist(c, b) || 1;
    const ab = dist(a, b) || 1;
    const across = { x: (b.x - a.x) / ab, y: (b.y - a.y) / ab };
    const gap = long * 0.014;
    const at = (t: number) => [
      { x: a.x + ((a.x - e.x) / la) * t * la, y: a.y + ((a.y - e.y) / la) * t * la },
      { x: b.x + ((b.x - c.x) / lb) * t * lb, y: b.y + ((b.y - c.y) / lb) * t * lb },
    ];
    let reach = 0;
    let misses = 0;
    const step = 2 / Math.max(la, lb);
    for (let t = step * 2; t < 0.3 && misses < 3; t += step) {
      const [l, r] = at(t);
      const go = (p: Pt, k: number) => ({ x: p.x + across.x * k, y: p.y + across.y * k });
      if (differ(go(l, gap), go(l, -gap)) && differ(go(r, -gap), go(r, gap))) {
        reach = t;
        misses = 0;
      } else misses++;
    }
    if (reach < 0.025) continue;
    // And there has to be an actual end: page colour before it, table after.
    let ends = 0;
    const [l1, r1] = at(reach - (gap * 0.8) / la);
    const [l2, r2] = at(reach + (gap * 1.2) / la);
    for (let k = 1; k < 12; k++) {
      const f = k / 12;
      const mix = (u: Pt, v: Pt) => ({ x: u.x + (v.x - u.x) * f, y: u.y + (v.y - u.y) * f });
      if (differ(mix(l1, r1), mix(l2, r2))) ends++;
    }
    if (ends < 8) continue;
    const [na, nb] = at(reach);
    out[i] = na;
    out[(i + 1) % 4] = nb;
  }
  return isConvexQuad(out) ? out : q;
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

function warp(
  cv: CV,
  pool: Pool,
  src: any,
  c: Corners,
  maxSize: number,
  minSize: number,
  lens?: number,
  extras: Extras = {},
) {
  const { w, h } = outputSize(c, maxSize, minSize, src.cols, src.rows, lens);
  const from = pool.add(
    cv.matFromArray(4, 1, cv.CV_32FC2, [c[0].x, c[0].y, c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y]),
  );
  // Trim a hair off each side so a sliver of table never shows at the edges.
  const m = Math.max(w, h) * 0.002;
  const square = (k: number) =>
    pool.add(cv.matFromArray(4, 1, cv.CV_32FC2, [-m, -m, w + m, -m, w + m, h + m, -m, h + m].map((v) => v * k)));
  const flatten = (k: number, how: number) => {
    const M = pool.add(cv.getPerspectiveTransform(from, square(k)));
    const out = pool.add(new cv.Mat());
    const size = new cv.Size(Math.round(w * k), Math.round(h * k));
    cv.warpPerspective(src, out, M, size, how, cv.BORDER_REPLICATE, new cv.Scalar());
    return out;
  };

  let out: any = null;
  if (extras.curve !== false) {
    const bend = findBend(cv, pool, flatten(Math.min(1, 1200 / Math.max(w, h)), cv.INTER_AREA));
    if (bend) {
      // Look every output pixel up along the bent text lines, directly in the photo.
      const inv = pool.add(cv.getPerspectiveTransform(square(1), from));
      const t: Float64Array = inv.data64F;
      const mx = pool.add(new cv.Mat(h, w, cv.CV_32FC1));
      const my = pool.add(new cv.Mat(h, w, cv.CV_32FC1));
      const dx: Float32Array = mx.data32F;
      const dy: Float32Array = my.data32F;
      const top = new Float32Array(w);
      const slope = new Float32Array(w);
      for (let x = 0; x < w; x++) {
        top[x] = bend(x / w, 0) * h;
        slope[x] = bend(x / w, 1) * h - top[x];
      }
      for (let y = 0, i = 0; y < h; y++) {
        for (let x = 0; x < w; x++, i++) {
          const yy = y + top[x] + (slope[x] * y) / h;
          const z = t[6] * x + t[7] * yy + t[8];
          dx[i] = (t[0] * x + t[1] * yy + t[2]) / z;
          dy[i] = (t[3] * x + t[4] * yy + t[5]) / z;
        }
      }
      out = pool.add(new cv.Mat());
      cv.remap(src, out, mx, my, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    }
  }
  if (!out) out = flatten(1, cv.INTER_CUBIC);
  if (extras.fingers !== false) {
    const inv = pool.add(cv.getPerspectiveTransform(square(1), from));
    const t: Float64Array = inv.data64F.slice();
    const px: Uint8Array = src.data;
    // Colour of the photo at a spot given as fractions of the page; past 0..1 is off the page.
    removeStrays(cv, pool, out, (fx, fy) => {
      const z = t[6] * fx * w + t[7] * fy * h + t[8];
      const x = Math.round((t[0] * fx * w + t[1] * fy * h + t[2]) / z);
      const y = Math.round((t[3] * fx * w + t[4] * fy * h + t[5]) / z);
      const r = Math.max(2, Math.round(src.cols / 500));
      if (x < r || y < r || x >= src.cols - r || y >= src.rows - r) return null;
      const sum = [0, 0, 0];
      let k = 0;
      for (let yy = y - r; yy <= y + r; yy++) {
        for (let xx = x - r; xx <= x + r; xx++, k++) {
          for (let c = 0; c < 3; c++) sum[c] += px[(yy * src.cols + xx) * 4 + c];
        }
      }
      return sum.map((v) => v / k);
    });
  }
  return out;
}

// ---------- Curved pages ----------
// Lines of print are straight on paper, so if they all bend the same way in
// the picture, it's the page that is bent (an open book, a curled receipt).
// This traces the lines, fits one smooth bend to all of them and returns how
// far to look up or down to undo it. Returns null when the page is flat, or
// when the lines don't agree well enough to be sure.
type Bend = (x: number, y: number) => number;
const SHAPES = 6;

function findBend(cv: CV, pool: Pool, rgba: any): Bend | null {
  const w: number = rgba.cols;
  const h: number = rgba.rows;
  if (w < 200 || h < 200) return null;
  const gray = pool.add(new cv.Mat());
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  cv.GaussianBlur(gray, gray, new cv.Size(0, 0), 1);
  const ink = pool.add(new cv.Mat());
  const block = Math.max(15, Math.round(Math.max(w, h) / 40) | 1);
  cv.adaptiveThreshold(gray, ink, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, block, 14);
  // Join letters into lines.
  const joined = pool.add(new cv.Mat());
  const k = pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(Math.round(w * 0.028) | 1, 1)));
  cv.morphologyEx(ink, joined, cv.MORPH_CLOSE, k);
  const { count, label, boxes } = components(joined.data, w, h);
  const step = Math.max(6, Math.round(w / 90));
  const lines: { xs: number[]; ys: number[]; c: number }[] = [];
  const inkD: Uint8Array = ink.data;
  for (let n = 1; n <= count; n++) {
    const b = boxes[n];
    if (b.x1 - b.x0 < w * 0.22 || b.y1 - b.y0 > h * 0.12) continue;
    if (b.x0 <= 1 && b.x1 >= w - 2) continue; // page edge, not print
    const xs: number[] = [];
    const ys: number[] = [];
    let tall = 0;
    for (let x = b.x0; x + step <= b.x1 + 1; x += step) {
      let sum = 0;
      let num = 0;
      let lo = h;
      let hi = 0;
      for (let y = b.y0; y <= b.y1; y++) {
        for (let q = x; q < x + step; q++) {
          const i = y * w + q;
          if (label[i] !== n || !inkD[i]) continue;
          sum += y;
          num++;
          if (y < lo) lo = y;
          if (y > hi) hi = y;
        }
      }
      if (num < 3) continue;
      if (hi - lo > h * 0.035) tall++;
      xs.push((x + step / 2) / w);
      ys.push(sum / num / h);
    }
    if (xs.length < 10 || tall > xs.length * 0.2) continue;
    lines.push({ xs, ys, c: ys.reduce((s, v) => s + v, 0) / ys.length });
  }
  if (lines.length < 5) return null;
  const cs = lines.map((l) => l.c);
  if (Math.max(...cs) - Math.min(...cs) < 0.25) return null;

  // y = c + sum of (p + q * c) * shape(x), the same p and q for every line.
  const basis = (x: number) => {
    const u = 2 * x - 1;
    const f = [1, u]; // Legendre polynomials
    for (let k = 1; k < SHAPES; k++) f.push(((2 * k + 1) * u * f[k] - k * f[k - 1]) / (k + 1));
    return f.slice(1);
  };
  let use = lines;
  let coef: number[] | null = null;
  const features = (x: number, c: number) => {
    const f = basis(x);
    return [...f, ...f.map((v) => v * (c - 0.5))];
  };
  const leftover = (l: (typeof lines)[0], a: number[]) => {
    const r = l.xs.map((x, i) => l.ys[i] - features(x, l.c).reduce((s, v, j) => s + v * a[j], 0));
    const m = r.reduce((s, v) => s + v, 0) / r.length;
    return Math.sqrt(r.reduce((s, v) => s + (v - m) ** 2, 0) / r.length);
  };
  for (let round = 0; round < 4; round++) {
    const N = SHAPES * 2;
    const A = Array.from({ length: N }, () => new Array<number>(N + 1).fill(0));
    let total = 0;
    for (const l of use) {
      const F = l.xs.map((x) => features(x, l.c));
      const mean = F[0].map((_, j) => F.reduce((s, f) => s + f[j], 0) / F.length);
      const my = l.ys.reduce((s, v) => s + v, 0) / l.ys.length;
      F.forEach((f, i) => {
        const g = f.map((v, j) => v - mean[j]);
        for (let r = 0; r < N; r++) {
          for (let c = 0; c < N; c++) A[r][c] += g[r] * g[c];
          A[r][N] += g[r] * (l.ys[i] - my);
        }
        total++;
      });
    }
    for (let r = 0; r < N; r++) A[r][r] += total * 2e-6 * 4 ** (r % SHAPES);
    coef = solve(A);
    if (!coef) return null;
    const errs = use.map((l) => leftover(l, coef!));
    const mid = [...errs].sort((a, b) => a - b)[errs.length >> 1];
    const next = use.filter((_, i) => errs[i] <= Math.max(mid * 2.2, 0.0006));
    if (next.length === use.length || next.length < 5) break;
    use = next;
  }
  if (!coef || use.length < lines.length * 0.55) return null;
  const a = coef;

  // Beyond the printed area carry on in a straight line rather than let the curve run away.
  const ends = use.map((l) => l.xs[0]).sort((p, q) => p - q);
  const tails = use.map((l) => l.xs[l.xs.length - 1]).sort((p, q) => q - p);
  const x0 = ends[Math.floor(ends.length * 0.2)];
  const x1 = tails[Math.floor(tails.length * 0.2)];
  if (x1 - x0 < 0.4) return null;
  const raw = (x: number, y: number) => features(x, y).reduce((s, v, j) => s + v * a[j], 0);
  const safe = (x: number, y: number) => {
    const e = 0.02;
    if (x < x0) return raw(x0, y) + ((raw(x0 + e, y) - raw(x0, y)) / e) * (x - x0);
    if (x > x1) return raw(x1, y) + ((raw(x1, y) - raw(x1 - e, y)) / e) * (x - x1);
    return raw(x, y);
  };
  // The corners are already in the right place, so measure from the line between them.
  const bend: Bend = (x, y) => safe(x, y) - (safe(0, y) * (1 - x) + safe(1, y) * x);

  let most = 0;
  for (let i = 0; i <= 20; i++) for (const y of [0.1, 0.5, 0.9]) most = Math.max(most, Math.abs(bend(i / 20, y)));
  if (most < 0.0045 || most > 0.12) return null;
  // Only act if it clearly makes the lines straighter.
  let before = 0;
  let after = 0;
  for (const l of use) {
    before += offLine(l.xs, l.ys);
    after += offLine(l.xs, l.ys.map((y, i) => y - bend(l.xs[i], l.c)));
  }
  if (after > before * 0.5) return null;

  // The corners of a bent page are only roughly right, but its top and bottom
  // edges run parallel to the print. The outline we cropped to encloses the
  // whole sheet, so slide each edge in until it just touches.
  const level = (x: number, y: number) => safe(x, y) - safe(0.5, y);
  let top = Infinity;
  let bottom = -Infinity;
  for (let i = 0; i <= 40; i++) {
    top = Math.min(top, level(i / 40, 0));
    bottom = Math.max(bottom, level(i / 40, 1));
  }
  return (x, y) => level(x, y) - top * (1 - y) - bottom * y;
}

// How far points stray from the best straight line through them.
function offLine(xs: number[], ys: number[]): number {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
  }
  const b = sxy / (sxx || 1);
  return Math.sqrt(ys.reduce((s, y, i) => s + (y - my - b * (xs[i] - mx)) ** 2, 0) / n);
}

// Gaussian elimination on an N x (N+1) table.
function solve(A: number[][]): number[] | null {
  const n = A.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-12) return null;
    [A[i], A[p]] = [A[p], A[i]];
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let c = i; c <= n; c++) A[r][c] -= f * A[i][c];
    }
  }
  return A.map((row, i) => row[n] / row[i]);
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  area: number;
}

// Labels touching groups of non-zero pixels 1, 2, 3...
function components(d: Uint8Array, w: number, h: number) {
  const label = new Int32Array(w * h);
  const boxes: Box[] = [{ x0: 0, y0: 0, x1: 0, y1: 0, area: 0 }];
  const stack = new Int32Array(w * h);
  let count = 0;
  for (let s = 0; s < d.length; s++) {
    if (!d[s] || label[s]) continue;
    count++;
    const b: Box = { x0: w, y0: h, x1: 0, y1: 0, area: 0 };
    let top = 0;
    stack[top++] = s;
    label[s] = count;
    while (top) {
      const i = stack[--top];
      const x = i % w;
      const y = (i / w) | 0;
      b.area++;
      if (x < b.x0) b.x0 = x;
      if (x > b.x1) b.x1 = x;
      if (y < b.y0) b.y0 = y;
      if (y > b.y1) b.y1 = y;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const q = yy * w + xx;
          if (d[q] && !label[q]) {
            label[q] = count;
            stack[top++] = q;
          }
        }
      }
    }
    boxes.push(b);
  }
  return { count, label, boxes };
}

// ---------- What's on the page: paper, pictures, highlighter, strays ----------
// Evening out the paper means dividing by its colour at every spot. A printed
// photo or a solid block of colour would look like "dark paper" there and get
// bleached. So first tell the two apart: shadows fade in and out softly, while
// printed areas and fingers have a clear outline.
interface PageMap {
  w: number;
  h: number;
  /** Paper colour everywhere (as if pictures and fingers weren't there), 3 small channels. */
  paper: any[];
  /** 255 where there's a printed picture or colour block, else 0. Null if none. */
  pictures: any | null;
  /** 255 on highlighter marks and pale boxes. */
  tints: any | null;
  /** Pictures and tints together: keep their colours as they are. */
  natural: any | null;
  /** 255 on things lying over the page's edge: fingertips, bits of table. */
  strays: any | null;
}

type Outside = (x: number, y: number) => number[] | null;

function studyPage(cv: CV, pool: Pool, rgba: any, outside?: Outside): PageMap {
  const scale = Math.min(1, 600 / Math.max(rgba.cols, rgba.rows));
  const small = pool.add(new cv.Mat());
  cv.resize(rgba, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
  const w: number = small.cols;
  const h: number = small.rows;
  const n = w * h;
  const chans = pool.add(new cv.MatVector());
  cv.split(small, chans);
  const k7 = pool.add(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7)));
  const plain: any[] = [];
  const base: any[] = [];
  for (let i = 0; i < 3; i++) {
    const ch = pool.add(chans.get(i));
    plain.push(ch);
    // Remove the ink by growing the paper over it.
    const b = pool.add(new cv.Mat());
    cv.dilate(ch, b, k7, new cv.Point(-1, -1), 2);
    cv.medianBlur(b, b, 21);
    base.push(b);
  }
  const B: Uint8Array[] = base.map((m) => m.data);

  // Mark sharp steps in the paper-only picture. Areas joined without crossing
  // one belong together, however much the light changes across them.
  const calm = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const up = Math.max(0, y - 2) * w;
    const dn = Math.min(h - 1, y + 2) * w;
    for (let x = 0; x < w; x++) {
      const l = Math.max(0, x - 2);
      const r = Math.min(w - 1, x + 2);
      let step = 0;
      for (let c = 0; c < 3; c++) {
        const d = B[c];
        const here = Math.max(40, d[y * w + x]);
        step = Math.max(step, Math.abs(d[y * w + r] - d[y * w + l]) / here, Math.abs(d[dn + x] - d[up + x]) / here);
      }
      if (step < 0.075) {
        calm[y * w + x] = 1;
      }
    }
  }
  const { count, label, boxes } = components(calm, w, h);
  let main = 0;
  for (let q = 1; q <= count; q++) if (!main || boxes[q].area > boxes[main].area) main = q;

  let pictures: any = null;
  let tints: any = null;
  let strays: any = null;
  if (count > 1 && boxes[main].area > n * 0.25) {
    // The biggest area is the paper. Guess the paper's colour everywhere else
    // from it, then see how each other area compares with that.
    const away = pool.add(new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0)));
    const ad: Uint8Array = away.data;
    for (let i = 0; i < n; i++) if (label[i] !== main) ad[i] = 255;
    const guess: Uint8Array[] = base.map((m) => {
      const g = pool.add(copyOf(cv, m));
      spreadOver(cv, pool, g, away, median(m.data));
      return g.data;
    });
    const sums = Array.from({ length: count + 1 }, () => new Float64Array(7));
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const t = sums[label[i]];
        for (let c = 0; c < 3; c++) {
          t[c] += B[c][i];
          t[c + 3] += guess[c][i];
        }
        if (x < 3 || y < 3 || x >= w - 3 || y >= h - 3) t[6]++;
      }
    }
    // Everything that isn't paper, in connected groups: a photo is one group
    // however many shapes are in it.
    const groups = components(ad, w, h);
    const PICTURE = 1;
    const TINT = 2; // light and even, like highlighter or a pale box
    const STRAY = 3;
    const kind = new Uint8Array(groups.count + 1);
    const firstPixel = new Int32Array(count + 1).fill(-1);
    for (let i = 0; i < n; i++) if (label[i] && firstPixel[label[i]] < 0) firstPixel[label[i]] = i;
    for (let q = 1; q <= count; q++) {
      const b = boxes[q];
      if (q === main || b.area < n * 0.0008) continue;
      const t = sums[q];
      const [r, g, bl] = [t[0] / t[3], t[1] / t[4], t[2] / t[5]];
      const hi = Math.max(r, g, bl);
      const colour = hi - Math.min(r, g, bl);
      const light = r * 0.3 + g * 0.59 + bl * 0.11;
      if (light > 0.88 && colour < 0.07) continue; // paper too, just boxed in
      const touches = t[6] > 0;
      let what = hi > 0.86 && light > 0.72 ? TINT : PICTURE;
      if (touches) {
        if (outside && isStray(label, q, b, w, h, [r, g, bl], B, outside)) what = STRAY;
        // Any other thin strip along the side of the page is a bit of table.
        else if (Math.min(b.x1 - b.x0, b.y1 - b.y0) + 6 < Math.max(w, h) * 0.022) continue;
        // A grey area with a hard edge coming in from the side is the shadow of
        // a hand or phone. Anything coloured, or well inside the page, is print.
        else if (colour < 0.1 && light > 0.4) continue;
      }
      const grp = groups.label[firstPixel[q]];
      if (what === STRAY || !kind[grp] || (what === PICTURE && kind[grp] === TINT)) kind[grp] = what;
    }
    const mask = (which: number, grow: number) => {
      const m = pool.add(new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0)));
      const d: Uint8Array = m.data;
      let any = false;
      for (let i = 0; i < n; i++) {
        if (kind[groups.label[i]] === which) {
          d[i] = 255;
          any = true;
        }
      }
      if (!any) return null;
      cv.morphologyEx(m, m, cv.MORPH_CLOSE, pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(15, 15))));
      fillHoles(d, w, h);
      // Growing the paper over the ink also ate into these areas. Undo that.
      cv.dilate(m, m, pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(grow * 2 + 1, grow * 2 + 1))));
      return m;
    };
    pictures = mask(PICTURE, 8);
    tints = mask(TINT, 5);
    strays = mask(STRAY, 5);
  }

  // Paper colour under those areas, carried in from around them.
  const either = (a: any, b: any) => {
    if (!a || !b) return a ?? b;
    const m = pool.add(new cv.Mat());
    cv.bitwise_or(a, b, m);
    return m;
  };
  const paperWithout = (hole: any) =>
    base.map((b) => {
      const m = pool.add(copyOf(cv, b));
      if (hole) spreadOver(cv, pool, m, hole, median(b.data));
      cv.GaussianBlur(m, m, new cv.Size(0, 0), 6);
      return m;
    });
  let hole = either(either(pictures, tints), strays);
  let paper = paperWithout(hole);
  if (pictures) {
    // White lettering inside a dark area can break bits off it. Take in
    // everything dark or coloured that touches a picture, then close the gaps.
    const d: Uint8Array = pictures.data;
    const [P0, P1, P2] = plain.map((m) => m.data as Uint8Array);
    const [Q0, Q1, Q2] = paper.map((m) => m.data as Uint8Array);
    const ink = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const r = P0[i] / Q0[i];
      const g = P1[i] / Q1[i];
      const b = P2[i] / Q2[i];
      if (r * 0.3 + g * 0.59 + b * 0.11 < 0.72 || Math.max(r, g, b) - Math.min(r, g, b) > 0.2) ink[i] = 1;
    }
    const parts = components(ink, w, h);
    const inside = new Uint32Array(parts.count + 1);
    for (let i = 0; i < n; i++) if (d[i]) inside[parts.label[i]]++;
    let grew = false;
    for (let i = 0; i < n; i++) {
      const q = parts.label[i];
      if (q && !d[i] && inside[q] > parts.boxes[q].area * 0.3) {
        d[i] = 255;
        grew = true;
      }
    }
    if (grew) {
      fillHoles(d, w, h);
      hole = either(either(pictures, tints), strays);
      paper = paperWithout(hole);
    }
  }

  // Highlighter: light, clearly coloured, thicker than writing.
  const mark = pool.add(new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0)));
  const md: Uint8Array = mark.data;
  const pd = plain.map((m) => m.data as Uint8Array);
  const qd = paper.map((m) => m.data as Uint8Array);
  const pic: Uint8Array | null = pictures ? pictures.data : null;
  let marked = 0;
  for (let i = 0; i < n; i++) {
    if (pic?.[i]) continue;
    const r = pd[0][i] / qd[0][i];
    const g = pd[1][i] / qd[1][i];
    const b = pd[2][i] / qd[2][i];
    const hi = Math.max(r, g, b);
    if (hi > 0.8 && hi - Math.min(r, g, b) > 0.09) {
      md[i] = 255;
      marked++;
    }
  }
  if (marked > n * 0.0008) {
    const k5 = pool.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));
    cv.morphologyEx(mark, mark, cv.MORPH_CLOSE, k7);
    cv.morphologyEx(mark, mark, cv.MORPH_OPEN, k5);
    cv.dilate(mark, mark, k5);
    if (cv.countNonZero(mark)) {
      tints = either(tints, mark);
      hole = either(hole, mark);
      paper = paperWithout(hole);
    }
  }
  return { w, h, paper, pictures, tints, natural: either(pictures, tints), strays };
}

// Something lying over the edge of the page rather than printed on it. The
// giveaway is that the same colour carries on past the page's edge. On top of
// that it must be shaped like a fingertip or be a shallow sliver of table.
function isStray(
  label: Int32Array,
  q: number,
  b: Box,
  w: number,
  h: number,
  tint: number[],
  B: Uint8Array[],
  outside: Outside,
): boolean {
  if (b.area > w * h * 0.08) return false;
  const gaps = [b.x0, w - 1 - b.x1, b.y0, h - 1 - b.y1];
  // Side it comes in from; at a corner, the one it runs along furthest.
  const along = [0, 0, 0, 0];
  for (let y = b.y0; y <= b.y1; y++) {
    if (label[y * w + 2] === q) along[0]++;
    if (label[y * w + w - 3] === q) along[1]++;
  }
  for (let x = b.x0; x <= b.x1; x++) {
    if (label[2 * w + x] === q) along[2]++;
    if (label[(h - 3) * w + x] === q) along[3]++;
  }
  const side = along.indexOf(Math.max(...along)); // 0 left, 1 right, 2 top, 3 bottom
  if (!along[side] || gaps[side] > 3) return false;
  const sideways = side < 2;
  const depth = sideways ? b.x1 - b.x0 + 1 : b.y1 - b.y0 + 1;

  // Compare the colour just inside with the photo just outside.
  let same = 0;
  let seen = 0;
  const from = sideways ? b.y0 : b.x0;
  const to = sideways ? b.y1 : b.x1;
  for (let k = 1; k <= 5; k++) {
    const at = Math.round(from + ((to - from) * k) / 6);
    const x = side === 0 ? 2 : side === 1 ? w - 3 : at;
    const y = side === 2 ? 2 : side === 3 ? h - 3 : at;
    if (label[y * w + x] !== q) continue;
    const inside = B.map((c) => c[y * w + x]);
    for (const off of [0.02, 0.035]) {
      const o = outside(
        side === 0 ? -off : side === 1 ? 1 + off : x / w,
        side === 2 ? -off : side === 3 ? 1 + off : y / h,
      );
      if (!o) continue;
      seen++;
      const li = inside[0] + inside[1] + inside[2] + 3;
      const lo = o[0] + o[1] + o[2] + 3;
      const far = Math.max(...inside.map((v, c) => Math.abs(v / li - o[c] / lo)));
      if (far < 0.045 && lo / li > 0.5 && lo / li < 1.7) same++;
    }
  }
  if (seen < 2 || same < seen * 0.6) return false;
  const long = Math.max(w, h);
  if (depth < long * 0.05) return true; // a sliver of table

  // Fingertip: skin tones, not too wide, rounded off at the end.
  const [r, g, bl] = tint;
  if (!(r > g && g > bl * 0.97)) return false;
  const tone = (r - bl) / r;
  if (tone < 0.12 || tone > 0.85 || (g - bl) / (r - bl) > 0.8) return false;
  const widthAt = (t: number) => {
    const off = Math.min(depth - 1, Math.round(depth * t));
    let c = 0;
    if (sideways) {
      const x = side === 0 ? b.x0 + off : b.x1 - off;
      for (let y = b.y0; y <= b.y1; y++) if (label[y * w + x] === q) c++;
    } else {
      const y = side === 2 ? b.y0 + off : b.y1 - off;
      for (let x = b.x0; x <= b.x1; x++) if (label[y * w + x] === q) c++;
    }
    return c;
  };
  const wide = Math.max(widthAt(0.15), widthAt(0.35), widthAt(0.5));
  return wide < long * 0.17 && wide > long * 0.02 && widthAt(0.95) < wide * 0.8;
}

// Fills enclosed gaps in a mask.
function fillHoles(d: Uint8Array, w: number, h: number) {
  const inv = new Uint8Array(d.length);
  for (let i = 0; i < d.length; i++) inv[i] = d[i] ? 0 : 1;
  const { label, boxes } = components(inv, w, h);
  for (let i = 0; i < d.length; i++) {
    const b = boxes[label[i]];
    if (label[i] && b.x0 > 0 && b.y0 > 0 && b.x1 < w - 1 && b.y1 < h - 1) d[i] = 255;
  }
}

// Replaces the masked part of a channel with a smooth blend of what surrounds it.
function spreadOver(cv: CV, pool: Pool, m: any, mask: any, fallback: number) {
  const w: number = m.cols;
  const h: number = m.rows;
  const k = 5;
  const sw = Math.max(4, Math.round(w / k));
  const sh = Math.max(4, Math.round(h / k));
  const sum = pool.add(new cv.Mat(sh, sw, cv.CV_32FC1, new cv.Scalar(0)));
  const wt = pool.add(new cv.Mat(sh, sw, cv.CV_32FC1, new cv.Scalar(0)));
  const S: Float32Array = sum.data32F;
  const W: Float32Array = wt.data32F;
  const d: Uint8Array = m.data;
  const md: Uint8Array = mask.data;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / h));
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (md[i]) continue;
      const j = sy * sw + Math.min(sw - 1, Math.floor((x * sw) / w));
      S[j] += d[i];
      W[j] += 1;
    }
  }
  // Near and far surroundings: near ones win wherever there are any.
  const near = [pool.add(new cv.Mat()), pool.add(new cv.Mat())];
  const far = [pool.add(new cv.Mat()), pool.add(new cv.Mat())];
  cv.GaussianBlur(sum, near[0], new cv.Size(0, 0), 4);
  cv.GaussianBlur(wt, near[1], new cv.Size(0, 0), 4);
  cv.GaussianBlur(sum, far[0], new cv.Size(0, 0), 16);
  cv.GaussianBlur(wt, far[1], new cv.Size(0, 0), 16);
  const N0: Float32Array = near[0].data32F;
  const N1: Float32Array = near[1].data32F;
  const F0: Float32Array = far[0].data32F;
  const F1: Float32Array = far[1].data32F;
  const low = pool.add(new cv.Mat(sh, sw, cv.CV_32FC1));
  const L: Float32Array = low.data32F;
  for (let i = 0; i < L.length; i++) {
    const f = (F0[i] + fallback * 0.02) / (F1[i] + 0.02);
    L[i] = (N0[i] + f * 0.5) / (N1[i] + 0.5);
  }
  const full = pool.add(new cv.Mat());
  cv.resize(low, full, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
  const fd: Float32Array = full.data32F;
  for (let i = 0; i < d.length; i++) if (md[i]) d[i] = fd[i];
}

// Paints paper over fingertips and slivers of table at the edge of the page.
function removeStrays(cv: CV, pool: Pool, rgba: any, outside: Outside) {
  const map = studyPage(cv, pool, rgba, outside);
  if (!map.strays) return;
  const size = new cv.Size(rgba.cols, rgba.rows);
  const soft = pool.add(new cv.Mat());
  cv.GaussianBlur(map.strays, soft, new cv.Size(0, 0), 1.5);
  cv.resize(soft, soft, size, 0, 0, cv.INTER_LINEAR);
  const a: Uint8Array = soft.data;
  const d: Uint8Array = rgba.data;
  for (let c = 0; c < 3; c++) {
    const big = pool.add(new cv.Mat());
    cv.resize(map.paper[c], big, size, 0, 0, cv.INTER_LINEAR);
    const p: Uint8Array = big.data;
    for (let i = 0; i < a.length; i++) if (a[i]) d[i * 4 + c] += ((p[i] * 0.97 - d[i * 4 + c]) * a[i]) / 255;
  }
}

// Divides out the paper colour (including shadows), so the paper becomes
// evenly white while the ink stays dark.
function flattenChannel(cv: CV, pool: Pool, ch: any, paper: any, pictures: any | null, clean = true) {
  const size = new cv.Size(ch.cols, ch.rows);
  const bg = pool.add(new cv.Mat());
  cv.resize(paper, bg, size, 0, 0, cv.INTER_LINEAR);
  const out = pool.add(new cv.Mat());
  cv.divide(ch, bg, out, 255, -1);
  if (!clean) return out;
  // Second pass. The first estimate leans bright in grainy photos and leaves
  // faint patches. With the paper nearly even now, a plain average finds its
  // exact tone, which is what lets very faint writing stand out from grain.
  const small = pool.add(new cv.Mat());
  cv.resize(out, small, new cv.Size(paper.cols, paper.rows), 0, 0, cv.INTER_AREA);
  cv.medianBlur(small, small, 31);
  const d: Uint8Array = small.data;
  const tone = median(d);
  const pic: Uint8Array | null = pictures ? pictures.data : null;
  for (let i = 0; i < d.length; i++) d[i] = pic?.[i] ? tone : Math.min(255, Math.max(d[i], tone * 0.9));
  cv.GaussianBlur(small, small, new cv.Size(0, 0), 5);
  cv.resize(small, bg, size, 0, 0, cv.INTER_LINEAR);
  cv.divide(out, bg, out, 248, -1);
  cleanPaper(cv, pool, out, paper);
  return out;
}

function median(d: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i++) hist[d[i]]++;
  let v = 0;
  for (let acc = 0; v < 255; v++) {
    acc += hist[v];
    if (acc >= d.length / 2) break;
  }
  return v;
}

// Removes camera grain from blank paper. Single dark specks look like ink on
// their own, but not next to their neighbours: wherever the surroundings
// average out to paper, the pixel is set to pure white. Ink is left alone.
function cleanPaper(cv: CV, pool: Pool, m: any, light: any) {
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
  const hi = paper - Math.max(2.5, grain * 0.5);
  const lo = hi - Math.max(5, grain * 0.75);
  // Worked out at half size, which looks the same and takes a quarter of the time.
  const half = new cv.Size(Math.ceil(m.cols / 2), Math.ceil(m.rows / 2));
  const around = pool.add(new cv.Mat());
  cv.resize(m, around, half, 0, 0, cv.INTER_AREA);
  cv.GaussianBlur(around, around, new cv.Size(0, 0), Math.max(0.65, Math.max(m.cols, m.rows) / 2900));
  // Evening out a dark corner also made its grain stronger. Allow for that.
  const strongest = cv.minMaxLoc(light).maxVal || 255;
  const power = pool.add(new cv.Mat());
  cv.resize(light, power, half, 0, 0, cv.INTER_LINEAR);
  cv.bitwise_not(around, around);
  cv.multiply(around, power, around, 1 / strongest);
  cv.bitwise_not(around, around);
  // keep = 1 on ink, 0 on paper, fading in between.
  around.convertTo(around, -1, -255 / (hi - lo), (255 * hi) / (hi - lo));
  cv.resize(around, around, new cv.Size(m.cols, m.rows), 0, 0, cv.INTER_LINEAR);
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
  const k = Math.ceil(sigma * 1.7) * 2 + 1; // the default is wider, slower and looks the same
  cv.GaussianBlur(m, blur, new cv.Size(k, k), sigma);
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
) {
  if (filter === 'bw') return bwRender(cv, pool, bwBase(cv, pool, rgba), brightness, contrast);
  // Work in RGB / grey so brightness and contrast never touch the alpha channel.
  let work: any;
  if (filter === 'original') {
    work = pool.add(new cv.Mat());
    cv.cvtColor(rgba, work, cv.COLOR_RGBA2RGB);
  } else {
    const map = studyPage(cv, pool, rgba);
    const grey = filter === 'grey';
    const natural: any[] = []; // even light only, for pictures
    const cleaned: any[] = [];
    const add = (ch: any, paper: any) => {
      cleaned.push(flattenChannel(cv, pool, ch, paper, map.natural));
      if (map.natural) natural.push(flattenChannel(cv, pool, ch, paper, null, false));
    };
    if (grey) {
      // A clean greyscale scan: shadows evened out, paper white, ink kept natural.
      const gray = pool.add(new cv.Mat());
      cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
      add(gray, greyOf(cv, pool, map.paper));
    } else {
      const chans = pool.add(new cv.MatVector());
      cv.split(rgba, chans);
      for (let i = 0; i < 3; i++) add(pool.add(chans.get(i)), map.paper[i]);
    }
    const join = (m: any[]) => {
      if (m.length === 1) return m[0];
      const v = pool.add(new cv.MatVector());
      m.forEach((x) => v.push_back(x));
      const out = pool.add(new cv.Mat());
      cv.merge(v, out);
      return out;
    };
    work = join(cleaned);
    paperCurve(cv, work, 245, grey ? 1.4 : 1.7);
    sharpen(cv, pool, work, grey ? 0.5 : 0.55, Math.max(1, Math.max(work.cols, work.rows) / 1800));
    if (map.natural) {
      const top = join(natural);
      paperCurve(cv, top, 243, 1.08);
      blendIn(cv, pool, work, top, map.natural);
    }
    cleanEdges(work);
    fixRim(cv, work);
  }

  if (brightness !== 0 || contrast !== 0) {
    const alpha = 1 + contrast / 100;
    const beta = brightness * 1.28 + 128 * (1 - alpha);
    work.convertTo(work, -1, alpha, beta);
  }

  return toRgba(cv, pool, work);
}

function greyOf(cv: CV, pool: Pool, rgb: any[]) {
  const v = pool.add(new cv.MatVector());
  rgb.forEach((x) => v.push_back(x));
  const m = pool.add(new cv.Mat());
  cv.merge(v, m);
  const out = pool.add(new cv.Mat());
  cv.cvtColor(m, out, cv.COLOR_RGB2GRAY);
  return out;
}

// Lays `top` over `m` where the (small) mask is set, with a soft edge.
function blendIn(cv: CV, pool: Pool, m: any, top: any, mask: any) {
  const soft = pool.add(new cv.Mat());
  cv.GaussianBlur(mask, soft, new cv.Size(0, 0), 1.2);
  cv.resize(soft, soft, new cv.Size(m.cols, m.rows), 0, 0, cv.INTER_LINEAR);
  const a: Uint8Array = soft.data;
  const d: Uint8Array = m.data;
  const t: Uint8Array = top.data;
  const c = m.channels();
  for (let i = 0; i < a.length; i++) {
    if (!a[i]) continue;
    for (let q = i * c; q < i * c + c; q++) d[q] += ((t[q] - d[q]) * a[i]) / 255;
  }
}

// ---------- Black & white ----------
interface BwBase {
  flat: any;
  pictures: any | null;
  natural: any | null;
}

// Greyscale page with shadows and highlighter removed: the starting point for B&W.
function bwBase(cv: CV, pool: Pool, rgba: any): BwBase {
  const map = studyPage(cv, pool, rgba);
  const gray = pool.add(new cv.Mat());
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  const paper = greyOf(cv, pool, map.paper);
  const pictures = map.pictures;
  if (map.tints) {
    // Highlighter ink is bright in at least one colour while print is dark in
    // all of them, so the brightest colour shows the page without the marker.
    const chans = pool.add(new cv.MatVector());
    cv.split(rgba, chans);
    let most: any = null;
    for (let i = 0; i < 3; i++) {
      const f = flattenChannel(cv, pool, pool.add(chans.get(i)), map.paper[i], null, false);
      if (most) cv.max(most, f, most);
      else most = f;
    }
    const bg = pool.add(new cv.Mat());
    cv.resize(paper, bg, new cv.Size(gray.cols, gray.rows), 0, 0, cv.INTER_LINEAR);
    cv.multiply(most, bg, most, 1 / 255);
    blendIn(cv, pool, gray, most, map.tints);
  }
  const flat = flattenChannel(cv, pool, gray, paper, pictures);
  // Smooth away grain along letter edges before deciding what's ink. Enlarged
  // pages need a little more.
  cv.GaussianBlur(flat, flat, new cv.Size(0, 0), Math.max(1, Math.max(flat.cols, flat.rows) / 2100));
  const natural = pictures ? flattenChannel(cv, pool, gray, paper, null, false) : null;
  if (natural) paperCurve(cv, natural, 243, 1.08);
  return { flat, pictures, natural };
}

// Grain on a dim photo can leave small pale dots on the paper. A dot goes only
// if it's tiny, pale, and nowhere near real writing, so full stops, the dots on
// i's and dotted lines stay.
function dropSpecks(cv: CV, pool: Pool, work: any, flat: any) {
  const w: number = work.cols;
  const h: number = work.rows;
  const scale = Math.max(w, h) / 2400;
  const ink = pool.add(new cv.Mat());
  cv.threshold(work, ink, 250, 255, cv.THRESH_BINARY_INV);
  const labels = pool.add(new cv.Mat());
  const stats = pool.add(new cv.Mat());
  const centres = pool.add(new cv.Mat());
  const count: number = cv.connectedComponentsWithStats(ink, labels, stats, centres, 8, cv.CV_32S);
  const small = 320 * scale * scale;
  const tiny = 10 * scale * scale;
  const st: Int32Array = stats.data32S;
  const lb: Int32Array = labels.data32S;
  const fd: Uint8Array = flat.data;
  const darkest = new Uint8Array(count).fill(255);
  for (let i = 0; i < lb.length; i++) if (lb[i] && fd[i] < darkest[lb[i]]) darkest[lb[i]] = fd[i];
  // A coarse map of where the real writing is.
  const cell = Math.max(8, Math.round(24 * scale));
  const cw = Math.ceil(w / cell);
  const ch = Math.ceil(h / cell);
  const near = new Uint8Array(cw * ch);
  const isSmall = (q: number) => st[q * 5 + 4] < small && darkest[q] > 130;
  for (let i = 0; i < lb.length; i++) {
    if (lb[i] && !isSmall(lb[i])) near[Math.floor(Math.floor(i / w) / cell) * cw + Math.floor((i % w) / cell)] = 1;
  }
  // Broken-up faint letters are small and pale too. Any piece next to writing
  // counts as writing, and so does the piece next to that, along the line.
  const spread = 45 * scale * scale;
  let left: number[] = [];
  for (let q = 1; q < count; q++) if (isSmall(q)) left.push(q);
  for (let more = true; more; ) {
    more = false;
    const still: number[] = [];
    for (const q of left) {
      const cx = Math.floor((st[q * 5] + st[q * 5 + 2] / 2) / cell);
      const cy = Math.floor((st[q * 5 + 1] + st[q * 5 + 3] / 2) / cell);
      let writing = false;
      if (st[q * 5 + 4] >= tiny) {
        for (let y = Math.max(0, cy - 1); y <= Math.min(ch - 1, cy + 1); y++) {
          for (let x = Math.max(0, cx - 1); x <= Math.min(cw - 1, cx + 1); x++) if (near[y * cw + x]) writing = true;
        }
      }
      if (!writing) still.push(q);
      else if (st[q * 5 + 4] >= spread && !near[cy * cw + cx]) {
        near[cy * cw + cx] = 1;
        more = true;
      }
    }
    left = still;
  }
  if (!left.length) return;
  const gone = new Uint8Array(count);
  for (const q of left) gone[q] = 1;
  const wd: Uint8Array = work.data;
  for (let i = 0; i < wd.length; i++) if (gone[lb[i]]) wd[i] = 255;
}

function bwRender(cv: CV, pool: Pool, base: BwBase, brightness: number, contrast: number) {
  const { flat } = base;
  const long = Math.max(flat.cols, flat.rows);
  // Brightness moves the ink/paper cut-off (higher = more white, lighter
  // strokes) and Contrast sets how crisp letter edges are. Shifting the
  // picture's brightness wouldn't work: the cut-offs follow it.
  const shift = brightness * 0.6;
  // The cut-off at each spot sits partway between the paper and the darkest ink
  // nearby. Bold print gets a middling one, so letters keep their true weight;
  // faint pencil gets a high one, so it still counts as ink.
  const local = pool.add(new cv.Mat());
  cv.resize(flat, local, new cv.Size(0, 0), 0.25, 0.25, cv.INTER_AREA);
  const r = Math.max(5, Math.round(long / 500) | 1);
  cv.erode(local, local, pool.add(cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(r, r))));
  cv.GaussianBlur(local, local, new cv.Size(0, 0), r / 2);
  cv.resize(local, local, new cv.Size(flat.cols, flat.rows), 0, 0, cv.INTER_LINEAR);
  const lut: number[] = [];
  for (let i = 0; i < 256; i++) {
    lut.push(Math.round(Math.max(60, Math.min(243, Math.max(178, Math.min(237, 248 - (248 - i) * 0.42)) - shift))));
  }
  const L = pool.add(cv.matFromArray(1, 256, cv.CV_8UC1, lut));
  cv.LUT(local, L, local);
  // Instead of a hard yes/no, fade over a few tones around the cut-off. That
  // draws letters with smooth edges rather than pixel stairs. Paper itself
  // always ends up pure white.
  const work = pool.add(new cv.Mat(flat.rows, flat.cols, cv.CV_8UC1));
  const crisp = Math.pow(2, contrast / 50);
  const table = new Uint8Array(65536);
  for (let t = 0; t < 256; t++) {
    const up = Math.max(3, Math.min(26, 245 - t) / crisp);
    const down = Math.max(5, Math.min(26, t * 0.12) / crisp);
    for (let v = 0; v < 256; v++) {
      const k = v >= t ? (v - t) / up : (v - t) / down;
      table[t * 256 + v] = Math.round(255 * Math.min(1, Math.max(0, 0.5 + k / 2)));
    }
  }
  const fd: Uint8Array = flat.data;
  const td: Uint8Array = local.data;
  const wd: Uint8Array = work.data;
  for (let i = 0; i < wd.length; i++) wd[i] = table[td[i] * 256 + fd[i]];
  dropSpecks(cv, pool, work, flat);
  cleanEdges(work);
  if (base.pictures) blendIn(cv, pool, work, base.natural, base.pictures);
  // Clear specks hugging the very edge (left over from the table's edge).
  if (!base.pictures) {
    const e = Math.max(2, Math.round(long * 0.006));
    const white = new cv.Scalar(255);
    cv.rectangle(work, new cv.Point(0, 0), new cv.Point(work.cols - 1, e - 1), white, -1);
    cv.rectangle(work, new cv.Point(0, work.rows - e), new cv.Point(work.cols - 1, work.rows - 1), white, -1);
    cv.rectangle(work, new cv.Point(0, 0), new cv.Point(e - 1, work.rows - 1), white, -1);
    cv.rectangle(work, new cv.Point(work.cols - e, 0), new cv.Point(work.cols - 1, work.rows - 1), white, -1);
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

// The last cleaned-up preview page, reused while sliders move.
let cached: { id: string; mat?: any; bw?: BwBase } | null = null;

function dropCached() {
  cached?.mat?.delete();
  cached?.bw?.flat.delete();
  cached?.bw?.pictures?.delete();
  cached?.bw?.natural?.delete();
  cached = null;
}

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
      const out = toImageData(warp(cv, pool, src, req.corners, req.maxSize, req.maxSize, req.lens, req.extras));
      return { result: out, transfer: [out.data.buffer] };
    }
    if (req.type === 'filter') {
      let filtered: any;
      if (req.key && req.filter !== 'bw') {
        // Moving a slider only changes brightness/contrast, which is applied
        // last. Keep the cleaned-up page and redo just that cheap step.
        const id = `${req.key}|${req.filter}`;
        if (!cached || cached.id !== id) {
          dropCached();
          const src = pool.add(cv.matFromImageData(req.image));
          const base = applyFilter(cv, pool, src, req.filter, 0, 0);
          cached = { id, mat: copyOf(cv, base) };
        }
        filtered = adjustLight(cv, pool, cached!.mat, req.brightness, req.contrast);
      } else if (req.key) {
        // B&W: brightness moves the ink cut-off, so keep the step before it.
        const id = `${req.key}|bw`;
        if (!cached || cached.id !== id) {
          dropCached();
          const src = pool.add(cv.matFromImageData(req.image));
          const b = bwBase(cv, pool, src);
          cached = {
            id,
            bw: { flat: copyOf(cv, b.flat), pictures: b.pictures && copyOf(cv, b.pictures), natural: b.natural && copyOf(cv, b.natural) },
          };
        }
        filtered = bwRender(cv, pool, cached!.bw!, req.brightness, req.contrast);
      } else {
        const src = pool.add(cv.matFromImageData(req.image));
        filtered = applyFilter(cv, pool, src, req.filter, req.brightness, req.contrast);
      }
      const out = toImageData(rotate(cv, pool, filtered, req.rotation));
      return { result: out, transfer: [out.data.buffer] };
    }
    if (req.type === 'process') {
      const src = pool.add(cv.matFromImageData(req.image));
      const flat = warp(cv, pool, src, req.corners, req.maxSize, Math.min(req.maxSize, 2400), req.lens, req.extras);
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

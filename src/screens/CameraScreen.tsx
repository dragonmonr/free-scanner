import { useEffect, useRef, useState } from 'react';
import { IconCheck, IconClose, IconImage, IconTorch } from '../components/Icons';
import { Thumb } from '../components/Thumb';
import { detectCorners } from '../lib/cvClient';
import { canvasToBlob } from '../lib/image';
import { rememberStillPhotoFailed } from '../lib/systemCamera';
import type { Corners } from '../lib/types';

interface Props {
  onPhoto: (photo: Blob) => void;
  onFiles: (files: File[]) => void;
  onClose: () => void;
  pageCount: number;
  /** Batch mode: the camera stays open and every photo becomes a page. */
  batch?: boolean;
  onBatchChange?: (on: boolean) => void;
  onBatchPhoto?: (photo: Blob) => void;
  batchAdded?: number;
  batchPending?: number;
  lastThumb?: Blob | null;
  onBatchDone?: () => void;
}

type CamState =
  | { kind: 'starting' }
  | { kind: 'live' }
  | { kind: 'failed'; title: string; detail: string };

// What the shutter is doing right now.
type Shot = 'idle' | 'steady' | 'focus' | 'taking';

// Chrome on Android (and desktop) can take a real full-resolution still from
// the camera. Safari on iPhone can't, so there the shutter opens the phone's
// own camera instead. Either way the picture is a proper photo, never a frame
// grabbed from the video preview.
type CaptureCtor = new (track: MediaStreamTrack) => {
  takePhoto(settings?: Record<string, unknown>): Promise<Blob>;
  getPhotoCapabilities(): Promise<{
    imageWidth?: { max: number };
    imageHeight?: { max: number };
    fillLightMode?: string[];
  }>;
};
const ImageCaptureApi = (window as unknown as { ImageCapture?: CaptureCtor }).ImageCapture;
const canTakeStill = typeof ImageCaptureApi === 'function';

interface TrackCaps {
  focusMode?: string[];
  torch?: boolean;
  pointsOfInterest?: unknown;
}

function explain(err: unknown): { title: string; detail: string } {
  const name = err instanceof DOMException ? err.name : '';
  if (!window.isSecureContext) {
    return {
      title: 'Camera needs a secure link',
      detail: 'Browsers only allow the camera on https:// addresses. You can still pick photos from your gallery.',
    };
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return {
      title: 'Camera permission is off',
      detail:
        'Allow camera access for this site in your browser settings, then try again. Or pick photos from your gallery.',
    };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return { title: 'No camera found', detail: 'Pick photos from your gallery instead.' };
  }
  if (name === 'NotReadableError') {
    return {
      title: 'Camera is busy',
      detail: 'Another app may be using the camera. Close it and try again, or pick photos from your gallery.',
    };
  }
  return { title: "Couldn't start the camera", detail: 'Pick photos from your gallery instead.' };
}

const AUTO_KEY = 'auto-capture';

// How much of the frame an outline covers, 0..1.
function outlineArea(q: Corners): number {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const p = q[i];
    const n = q[(i + 1) % 4];
    a += p.x * n.y - n.x * p.y;
  }
  return Math.abs(a) / 2;
}

const outlineShift = (a: Corners, b: Corners) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

// Tiny greyscale copy of the current preview, used to tell when the phone
// has stopped moving and to check which way up a still photo came out.
function tinyGrey(src: CanvasImageSource, sw: number, sh: number, w: number, h: number): Float32Array {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(src, 0, 0, sw, sh, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
  return out;
}

function similarity(a: Float32Array, b: Float32Array): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return num / (Math.sqrt(da * db) || 1);
}

// Waits until the picture stops moving (or gives up after `max` ms).
async function waitUntilSteady(v: HTMLVideoElement, max: number, cancelled: () => boolean) {
  const start = Date.now();
  let prev: Float32Array | null = null;
  let calm = 0;
  while (Date.now() - start < max && !cancelled()) {
    const cur = tinyGrey(v, v.videoWidth, v.videoHeight, 48, 48);
    if (prev) {
      let diff = 0;
      for (let i = 0; i < cur.length; i++) diff += Math.abs(cur[i] - prev[i]);
      diff /= cur.length;
      calm = diff < 3.5 ? calm + 1 : 0;
      if (calm >= 3) return;
    }
    prev = cur;
    await sleep(90);
  }
}

// Some phones hand back the still in the sensor's own orientation. Compare it
// with what the preview showed and turn it to match.
async function matchPreview(photo: Blob, v: HTMLVideoElement): Promise<Blob> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(photo, { imageOrientation: 'from-image' });
  } catch {
    return photo;
  }
  try {
    const previewPortrait = v.videoHeight > v.videoWidth;
    const photoPortrait = bmp.height > bmp.width;
    if (previewPortrait === photoPortrait) return photo;
    // Try both quarter turns and keep the one that looks like the preview.
    const ref = tinyGrey(v, v.videoWidth, v.videoHeight, 32, 32);
    const turned = (dir: 1 | -1) => {
      const c = document.createElement('canvas');
      c.width = bmp.height;
      c.height = bmp.width;
      const ctx = c.getContext('2d')!;
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate((dir * Math.PI) / 2);
      ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
      return c;
    };
    const cw = turned(1);
    const ccw = turned(-1);
    const sCw = similarity(ref, tinyGrey(cw, cw.width, cw.height, 32, 32));
    const sCcw = similarity(ref, tinyGrey(ccw, ccw.width, ccw.height, 32, 32));
    return await canvasToBlob(sCw >= sCcw ? cw : ccw, 'image/jpeg', 0.95);
  } finally {
    bmp.close();
  }
}

export default function CameraScreen({
  onPhoto,
  onFiles,
  onClose,
  pageCount,
  batch = false,
  onBatchChange,
  onBatchPhoto,
  batchAdded = 0,
  batchPending = 0,
  lastThumb = null,
  onBatchDone,
}: Props) {
  const batchTotal = batchAdded + batchPending;
  const deliver = (photo: Blob) => (batch && onBatchPhoto ? onBatchPhoto(photo) : onPhoto(photo));
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const capsRef = useRef<TrackCaps>({});
  const fileRef = useRef<HTMLInputElement>(null);
  const systemCamRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<CamState>({ kind: 'starting' });
  const [flash, setFlash] = useState(0);
  const [shot, setShot] = useState<Shot>('idle');
  const [attempt, setAttempt] = useState(0);
  const [torchOk, setTorchOk] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [focusAt, setFocusAt] = useState<{ x: number; y: number; n: number } | null>(null);
  const [notice, setNotice] = useState('');
  // When a still photo fails once, the next tap uses the phone's own camera.
  const [useSystemCam, setUseSystemCam] = useState(!canTakeStill);
  // Live page outline: corners as fractions (0..1) of the video frame.
  const [live, setLive] = useState<Corners | null>(null);
  const [box, setBox] = useState({ x: 0, y: 0, w: 0, h: 0 });
  const viewRef = useRef<HTMLDivElement>(null);
  // Takes the photo by itself once a page has been still for a moment.
  const [auto, setAuto] = useState(() => localStorage.getItem(AUTO_KEY) !== 'off');
  const autoOn = auto && canTakeStill && !useSystemCam;
  const [autoCount, setAutoCount] = useState(0); // steady looks in a row
  // After a photo, wait for the page to change before taking another by itself.
  const takenFrame = useRef<Float32Array | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  function stopStream() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  useEffect(() => {
    let cancelled = false;
    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        // explain() reports a missing https:// first, which is the usual cause.
        setState({ kind: 'failed', ...explain(new DOMException('', 'NotFoundError')) });
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        const caps = ((track.getCapabilities?.() ?? {}) as TrackCaps) || {};
        capsRef.current = caps;
        setTorchOk(!!caps.torch);
        setTorchOn(false);
        // Keep the lens focusing by itself while the person lines up the page.
        if (caps.focusMode?.includes('continuous')) {
          track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] }).catch(() => undefined);
        }
        const v = videoRef.current;
        if (v) {
          v.srcObject = stream;
          await v.play().catch(() => undefined);
        }
        setState({ kind: 'live' });
      } catch (err) {
        if (!cancelled) setState({ kind: 'failed', ...explain(err) });
      }
    }
    setState({ kind: 'starting' });
    start();
    return () => {
      cancelled = true;
      stopStream();
    };
  }, [attempt]);

  // Where the video actually sits on screen (it's letterboxed to keep its shape).
  useEffect(() => {
    const el = viewRef.current;
    const v = videoRef.current;
    if (!el || !v || state.kind !== 'live') return;
    const fit = () => {
      const vw = v.videoWidth || 1;
      const vh = v.videoHeight || 1;
      const s = Math.min(el.clientWidth / vw, el.clientHeight / vh);
      const w = vw * s;
      const h = vh * s;
      setBox({ x: (el.clientWidth - w) / 2, y: (el.clientHeight - h) / 2, w, h });
    };
    fit();
    v.addEventListener('loadedmetadata', fit);
    v.addEventListener('resize', fit);
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => {
      v.removeEventListener('loadedmetadata', fit);
      v.removeEventListener('resize', fit);
      ro.disconnect();
    };
  }, [state.kind]);

  // Look for the page a few times a second on a small copy of the frame.
  useEffect(() => {
    if (state.kind !== 'live') return;
    let stop = false;
    let timer = 0;
    const openedAt = Date.now();
    let last: Corners | null = null;
    let calm = 0;
    let changed = 0;
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    const tick = async () => {
      const v = videoRef.current;
      if (stop || !v) return;
      if (v.videoWidth && !document.hidden) {
        const s = 360 / Math.max(v.videoWidth, v.videoHeight);
        c.width = Math.round(v.videoWidth * s);
        c.height = Math.round(v.videoHeight * s);
        ctx.drawImage(v, 0, 0, c.width, c.height);
        try {
          const found = await detectCorners(ctx.getImageData(0, 0, c.width, c.height));
          if (stop) return;
          const now = found ? (found.map((p) => ({ x: p.x / c.width, y: p.y / c.height })) as Corners) : null;
          setLive(now);
          if (takenFrame.current) {
            const frame = tinyGrey(v, v.videoWidth, v.videoHeight, 32, 32);
            changed = similarity(frame, takenFrame.current) < 0.8 ? changed + 1 : 0;
            if (changed >= 2) takenFrame.current = null;
          }
          const good =
            autoRef.current.on &&
            now &&
            last &&
            !takenFrame.current &&
            Date.now() - openedAt > 1200 &&
            outlineArea(now) > 0.16 &&
            outlineShift(now, last) < 0.025;
          last = now;
          calm = good ? calm + 1 : 0;
          setAutoCount(calm);
          if (calm >= 3) {
            calm = 0;
            autoRef.current.take();
          }
        } catch {
          /* the engine may still be loading */
        }
      }
      if (!stop) timer = window.setTimeout(tick, 300);
    };
    timer = window.setTimeout(tick, 300);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [state.kind]);

  // Coming back from the phone's camera without a photo: start the preview again.
  useEffect(() => {
    const back = () => {
      if (!document.hidden && !streamRef.current && aliveRef.current) setAttempt((n) => n + 1);
    };
    const input = systemCamRef.current;
    input?.addEventListener('cancel', back);
    return () => input?.removeEventListener('cancel', back);
  }, []);

  function openSystemCamera() {
    // Free the camera first, or iPhones may show a black viewfinder.
    stopStream();
    setState({ kind: 'starting' });
    systemCamRef.current?.click();
  }

  async function takeStill(byItself = false) {
    const v = videoRef.current;
    const track = streamRef.current?.getVideoTracks()[0];
    if (!v || !track || !ImageCaptureApi) {
      if (!byItself) openSystemCamera();
      return;
    }
    const caps = capsRef.current;
    const gone = () => !aliveRef.current;
    const tappedAt = Date.now();
    try {
      setNotice('');
      // 1. Wait for the hands to settle.
      setShot('steady');
      await waitUntilSteady(v, 1600, gone);
      if (gone()) return;
      // 2. Focus once on the page, then hold that focus for the shot.
      setShot('focus');
      if (caps.focusMode?.includes('single-shot')) {
        await track
          .applyConstraints({ advanced: [{ focusMode: 'single-shot' } as MediaTrackConstraintSet] })
          .catch(() => undefined);
        await sleep(700);
      } else {
        await sleep(350);
      }
      if (gone()) return;
      // 3. Take the full-resolution photo.
      setShot('taking');
      const ic = new ImageCaptureApi(track);
      const pc = await withTimeout(ic.getPhotoCapabilities(), 3000).catch(() => null);
      const settings: Record<string, unknown> = {};
      if (pc?.imageWidth?.max && pc?.imageHeight?.max) {
        settings.imageWidth = pc.imageWidth.max;
        settings.imageHeight = pc.imageHeight.max;
      }
      if (pc?.fillLightMode?.length) {
        const want = torchOn ? 'flash' : 'off';
        if (pc.fillLightMode.includes(want)) settings.fillLightMode = want;
      }
      let blob: Blob;
      try {
        blob = await withTimeout(ic.takePhoto(settings), 12000);
      } catch {
        // Some phones reject the size or light settings; try plain once.
        blob = await withTimeout(ic.takePhoto(), 12000);
      }
      if (gone()) return;
      setFlash((n) => n + 1);
      if (!blob.size) throw new Error('empty');
      const upright = await matchPreview(blob, v);
      if (gone()) return;
      takenFrame.current = tinyGrey(v, v.videoWidth, v.videoHeight, 32, 32);
      deliver(upright);
    } catch {
      if (gone()) return;
      setUseSystemCam(true);
      if (navigator.maxTouchPoints > 0) rememberStillPhotoFailed();
      // Browsers only let a page open the camera app shortly after a tap. If
      // we're still inside that window, go straight there so the person
      // doesn't have to tap again.
      if (!byItself && Date.now() - tappedAt < 4000) {
        openSystemCamera();
        return;
      }
      setNotice("This phone wouldn't take a full photo here. Tap the button to use your camera app instead.");
    } finally {
      if (aliveRef.current) setShot('idle');
      // Go back to focusing by itself for the next page.
      if (caps.focusMode?.includes('continuous')) {
        track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] }).catch(() => undefined);
      }
    }
  }

  function shoot() {
    if (shot !== 'idle') return;
    if (useSystemCam) openSystemCamera();
    else takeStill();
  }

  // The page finder above runs on its own timer; give it the latest state.
  const autoRef = useRef({ on: false, take: () => {} });
  autoRef.current = { on: autoOn && shot === 'idle', take: () => void takeStill(true) };

  function toggleAuto() {
    const next = !auto;
    localStorage.setItem(AUTO_KEY, next ? 'on' : 'off');
    takenFrame.current = null;
    setAuto(next);
  }

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorchOn(next);
    } catch {
      setTorchOk(false);
    }
  }

  // Tap the preview to focus on that spot (where the phone supports it).
  function tapToFocus(e: React.PointerEvent<HTMLDivElement>) {
    const track = streamRef.current?.getVideoTracks()[0];
    const caps = capsRef.current;
    if (!track || state.kind !== 'live' || !box.w) return;
    const rect = viewRef.current!.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const x = (px - box.x) / box.w;
    const y = (py - box.y) / box.h;
    if (x < 0 || y < 0 || x > 1 || y > 1) return;
    setFocusAt({ x: px, y: py, n: Date.now() });
    if (!caps.pointsOfInterest) return;
    const set: Record<string, unknown> = { pointsOfInterest: [{ x, y }] };
    if (caps.focusMode?.includes('single-shot')) set.focusMode = 'single-shot';
    track.applyConstraints({ advanced: [set as MediaTrackConstraintSet] }).catch(() => undefined);
  }

  function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []).filter((f) => f.type.startsWith('image/') || f.type === '');
    e.target.value = '';
    if (files.length) onFiles(files);
    else setAttempt((n) => n + 1);
  }

  function pickFromSystemCamera(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) deliver(f);
    // In batch mode, or if nothing was taken, bring the preview back.
    if (!f || batch) setAttempt((n) => n + 1);
  }

  const statusText =
    shot === 'steady'
      ? 'Hold still…'
      : shot === 'focus'
        ? 'Focusing…'
        : shot === 'taking'
          ? 'Taking photo. Keep still…'
          : notice
            ? notice
            : autoOn && autoCount > 0
              ? 'Hold still, taking it now…'
            : batch
              ? batchTotal
                ? `Page ${batchTotal} taken. Line up the next one.`
                : autoOn
                  ? 'Batch: hold still over each page.'
                  : 'Batch: tap the button for each page.'
            : live
              ? useSystemCam
                ? 'Page found. Tap the button to take the photo.'
                : autoOn
                  ? 'Page found. Hold still…'
                  : 'Page found. Tap the button, then hold still.'
              : 'Point the camera at a page';

  return (
    <div className="camera" role="dialog" aria-label="Camera">
      <div className="camera-top">
        <button className="icon-btn light" onClick={onClose} aria-label="Close camera">
          <IconClose />
        </button>
        {pageCount > 0 && !batch && <span className="cam-count">{pageCount} page{pageCount === 1 ? '' : 's'}</span>}
        {canTakeStill && !useSystemCam && state.kind === 'live' && (
          <button className={`auto-pill${auto ? ' on' : ''}`} onClick={toggleAuto} aria-pressed={auto}>
            Auto {auto ? 'on' : 'off'}
          </button>
        )}
        {torchOk && state.kind === 'live' ? (
          <button
            className={`icon-btn light${torchOn ? ' on' : ''}`}
            onClick={toggleTorch}
            aria-label={torchOn ? 'Turn light off' : 'Turn light on'}
            aria-pressed={torchOn}
          >
            <IconTorch />
          </button>
        ) : (
          <span style={{ width: 52 }} />
        )}
      </div>

      <div className="camera-view" ref={viewRef} onPointerUp={tapToFocus}>
        {state.kind !== 'failed' && (
          <>
            <video ref={videoRef} playsInline muted autoPlay />
            {state.kind === 'live' && live && box.w > 0 && (
              <svg
                className="live-outline"
                style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <polygon points={live.map((p) => `${p.x},${p.y}`).join(' ')} />
              </svg>
            )}
            {focusAt && <div key={focusAt.n} className="focus-ring" style={{ left: focusAt.x, top: focusAt.y }} />}
            {shot !== 'idle' && <div className="cam-hold" aria-hidden="true" />}
            {state.kind === 'live' && (
              <div
                className={`cam-status${live || shot !== 'idle' ? ' found' : ''}${notice && shot === 'idle' ? ' wrap' : ''}`}
                role="status"
              >
                {statusText}
              </div>
            )}
            {state.kind === 'starting' && (
              <div style={{ position: 'absolute', display: 'flex', gap: 12, alignItems: 'center' }}>
                <div className="spinner light" /> Starting camera…
              </div>
            )}
          </>
        )}
        {state.kind === 'failed' && (
          <div className="camera-message" role="alert">
            <h2>{state.title}</h2>
            <p>{state.detail}</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button className="btn primary block" onClick={() => fileRef.current?.click()}>
                <IconImage /> Choose photos
              </button>
              {window.isSecureContext && (
                <button className="btn block" onClick={() => setAttempt((n) => n + 1)}>
                  Try the camera again
                </button>
              )}
            </div>
          </div>
        )}
        {flash > 0 && <div key={flash} className="flash" />}
      </div>

      <div className="camera-bottom">
        <div className="cam-side">
          <button onClick={() => fileRef.current?.click()} aria-label="Choose photos from gallery">
            <IconImage />
            <span className="cam-label">Gallery</span>
          </button>
        </div>
        <button
          className={`shutter${shot !== 'idle' ? ' busy' : ''}${batch ? ' batch' : ''}`}
          onClick={shoot}
          disabled={(state.kind !== 'live' && !useSystemCam) || shot !== 'idle'}
          aria-label="Take photo"
        />
        <div className="cam-side">
          {batch && batchTotal > 0 && (
            <button onClick={onBatchDone} aria-label={`Done, ${batchTotal} pages`} className="batch-done">
              <span className="batch-thumb">
                {lastThumb ? <Thumb blob={lastThumb} /> : <span className="spinner light" />}
                <span className="batch-badge">{batchTotal}</span>
              </span>
              <span className="cam-label">
                <IconCheck style={{ width: 14, height: 14, verticalAlign: -2 }} /> Done
              </span>
            </button>
          )}
        </div>
      </div>
      {onBatchChange && (
        <div className="cam-modes" role="radiogroup" aria-label="Capture mode">
          <button role="radio" aria-checked={!batch} className={!batch ? 'on' : ''} onClick={() => batch && !batchTotal && onBatchChange(false)} disabled={batch && batchTotal > 0}>
            Single
          </button>
          <button role="radio" aria-checked={batch} className={batch ? 'on' : ''} onClick={() => !batch && onBatchChange(true)}>
            Batch
          </button>
        </div>
      )}

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="visually-hidden"
        onChange={pick}
        aria-label="Choose photos"
      />
      <input
        ref={systemCamRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="visually-hidden"
        onChange={pickFromSystemCamera}
        aria-label="Take a photo with the camera app"
        tabIndex={-1}
      />
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { IconClose, IconImage } from '../components/Icons';
import { detectCorners } from '../lib/cvClient';
import { canvasToBlob } from '../lib/image';
import type { Corners } from '../lib/types';

interface Props {
  onPhoto: (photo: Blob) => void;
  onFiles: (files: File[]) => void;
  onClose: () => void;
  pageCount: number;
}

type CamState =
  | { kind: 'starting' }
  | { kind: 'live' }
  | { kind: 'failed'; title: string; detail: string };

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

export default function CameraScreen({ onPhoto, onFiles, onClose, pageCount }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<CamState>({ kind: 'starting' });
  const [flash, setFlash] = useState(0);
  const [taking, setTaking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Live page outline: corners as fractions (0..1) of the video frame.
  const [live, setLive] = useState<Corners | null>(null);
  const [box, setBox] = useState({ x: 0, y: 0, w: 0, h: 0 });
  const viewRef = useRef<HTMLDivElement>(null);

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
            width: { ideal: 3840 },
            height: { ideal: 2160 },
          },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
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
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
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
          if (!stop) setLive(found ? (found.map((p) => ({ x: p.x / c.width, y: p.y / c.height })) as Corners) : null);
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

  async function shoot() {
    const v = videoRef.current;
    if (!v || !v.videoWidth || taking) return;
    setTaking(true);
    setFlash((n) => n + 1);
    try {
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d')!.drawImage(v, 0, 0);
      const blob = await canvasToBlob(c, 'image/jpeg', 0.95);
      onPhoto(blob);
    } finally {
      setTaking(false);
    }
  }

  function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []).filter((f) => f.type.startsWith('image/') || f.type === '');
    e.target.value = '';
    if (files.length) onFiles(files);
  }

  return (
    <div className="camera" role="dialog" aria-label="Camera">
      <div className="camera-top">
        <button className="icon-btn light" onClick={onClose} aria-label="Close camera">
          <IconClose />
        </button>
        {pageCount > 0 && <span className="cam-count">{pageCount} page{pageCount === 1 ? '' : 's'}</span>}
        <span style={{ width: 52 }} />
      </div>

      <div className="camera-view" ref={viewRef}>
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
            {state.kind === 'live' && (
              <div className={`cam-status${live ? ' found' : ''}`} role="status">
                {live ? 'Page found. Hold steady and tap the button.' : 'Point the camera at a page'}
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
          className="shutter"
          onClick={shoot}
          disabled={state.kind !== 'live' || taking}
          aria-label="Take photo"
        />
        <div className="cam-side" />
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="visually-hidden"
        onChange={pick}
        aria-label="Choose photos"
      />
    </div>
  );
}

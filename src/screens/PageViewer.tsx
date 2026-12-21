import { useEffect, useRef, useState } from 'react';
import { IconBack, IconEdit, IconLeft, IconRight, IconTrash } from '../components/Icons';
import { ConfirmSheet } from '../components/Sheet';
import type { ScanDoc } from '../lib/types';
import { useObjectUrl } from '../lib/useObjectUrl';

interface Props {
  doc: ScanDoc;
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onEdit: (i: number) => void;
  onDelete: (i: number) => void;
}

interface Zoom {
  s: number;
  x: number;
  y: number;
}

const MAX_ZOOM = 5;
const NO_ZOOM: Zoom = { s: 1, x: 0, y: 0 };

// Full-screen view of one finished page at full resolution. Pinch or
// double-tap to zoom, drag to look around, swipe to change page.
export default function PageViewer({ doc, index, onIndex, onClose, onEdit, onDelete }: Props) {
  const n = doc.pages.length;
  const page = doc.pages[Math.min(index, n - 1)];
  const url = useObjectUrl(page?.output ?? null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<Zoom>(NO_ZOOM);
  const [deleting, setDeleting] = useState(false);
  const [swipe, setSwipe] = useState(0);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  useEffect(() => setZoom(NO_ZOOM), [index]);

  // Keyboard: arrows change page, Escape closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (deleting) return;
      if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
      if (e.key === 'ArrowRight' && index < n - 1) onIndex(index + 1);
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, n, onIndex, onClose, deleting]);

  // ---------- gestures ----------
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    startZoom: Zoom;
    startDist: number;
    startMid: { x: number; y: number };
    start: { x: number; y: number };
    moved: boolean;
  } | null>(null);
  const lastTap = useRef({ t: 0, x: 0, y: 0 });

  function clamp(z: Zoom): Zoom {
    const el = stageRef.current;
    if (!el) return z;
    const s = Math.min(MAX_ZOOM, Math.max(1, z.s));
    const mx = ((s - 1) * el.clientWidth) / 2;
    const my = ((s - 1) * el.clientHeight) / 2;
    return { s, x: Math.min(mx, Math.max(-mx, z.x)), y: Math.min(my, Math.max(-my, z.y)) };
  }

  // Point relative to the middle of the stage.
  function local(e: { clientX: number; clientY: number }) {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  }

  // Zoom to `s` keeping the point `p` (stage-centred) still on screen.
  function zoomAround(from: Zoom, s: number, p: { x: number; y: number }, pan = { x: 0, y: 0 }): Zoom {
    const k = s / from.s;
    return clamp({ s, x: p.x - (p.x - from.x) * k + pan.x, y: p.y - (p.y - from.y) * k + pan.y });
  }

  function begin() {
    const pts = [...pointers.current.values()];
    const z = zoomRef.current;
    if (pts.length >= 2) {
      const [a, b] = pts;
      gesture.current = {
        startZoom: z,
        startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        startMid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        start: a,
        moved: true,
      };
    } else if (pts.length === 1) {
      gesture.current = { startZoom: z, startDist: 1, startMid: pts[0], start: pts[0], moved: false };
    }
  }

  function onDown(e: React.PointerEvent) {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, local(e));
    begin();
  }

  function onMove(e: React.PointerEvent) {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, local(e));
    const g = gesture.current;
    if (!g) return;
    const pts = [...pointers.current.values()];
    if (pts.length >= 2) {
      const [a, b] = pts;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const s = Math.min(MAX_ZOOM, Math.max(1, g.startZoom.s * (d / g.startDist)));
      setZoom(zoomAround(g.startZoom, s, g.startMid, { x: mid.x - g.startMid.x, y: mid.y - g.startMid.y }));
      return;
    }
    const p = pts[0];
    const dx = p.x - g.start.x;
    const dy = p.y - g.start.y;
    if (Math.hypot(dx, dy) > 8) g.moved = true;
    if (g.startZoom.s > 1.01) setZoom(clamp({ ...g.startZoom, x: g.startZoom.x + dx, y: g.startZoom.y + dy }));
    else setSwipe(dx);
  }

  function onUp(e: React.PointerEvent) {
    if (!pointers.current.has(e.pointerId)) return;
    const p = local(e);
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (pointers.current.size > 0) {
      begin();
      return;
    }
    gesture.current = null;
    setSwipe(0);
    if (!g) return;
    if (!g.moved && e.type === 'pointerup') {
      // Double tap: zoom in on that spot, or back out.
      const now = Date.now();
      const lt = lastTap.current;
      if (now - lt.t < 320 && Math.hypot(p.x - lt.x, p.y - lt.y) < 30) {
        const z = zoomRef.current;
        setZoom(z.s > 1.01 ? NO_ZOOM : zoomAround(z, 2.5, p));
        lastTap.current = { t: 0, x: 0, y: 0 };
      } else {
        lastTap.current = { t: now, x: p.x, y: p.y };
      }
      return;
    }
    // Swipe between pages when not zoomed in.
    if (g.startZoom.s <= 1.01 && e.type === 'pointerup') {
      const dx = p.x - g.start.x;
      if (dx < -60 && index < n - 1) onIndex(index + 1);
      else if (dx > 60 && index > 0) onIndex(index - 1);
    }
  }

  function onWheel(e: React.WheelEvent) {
    const z = zoomRef.current;
    const s = Math.min(MAX_ZOOM, Math.max(1, z.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    setZoom(s <= 1.01 ? NO_ZOOM : zoomAround(z, s, local(e)));
  }

  if (!page) return null;

  return (
    <div className="viewer" role="dialog" aria-label={`Page ${index + 1} of ${n}`}>
      <div className="viewer-top">
        <button className="icon-btn light" onClick={onClose} aria-label="Back to pages">
          <IconBack />
        </button>
        <div className="viewer-pager">
          <button
            className="icon-btn light"
            disabled={index === 0}
            onClick={() => onIndex(index - 1)}
            aria-label="Previous page"
          >
            <IconLeft />
          </button>
          <span className="viewer-count">
            Page {index + 1} of {n}
          </span>
          <button
            className="icon-btn light"
            disabled={index >= n - 1}
            onClick={() => onIndex(index + 1)}
            aria-label="Next page"
          >
            <IconRight />
          </button>
        </div>
        <span style={{ width: 52 }} />
      </div>

      <div
        className="viewer-stage"
        ref={stageRef}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onWheel={onWheel}
      >
        {url ? (
          <img
            src={url}
            alt={`Page ${index + 1}`}
            draggable={false}
            style={{
              transform: `translate(${zoom.x + swipe}px, ${zoom.y}px) scale(${zoom.s})`,
              transition: gesture.current ? 'none' : 'transform 0.2s ease',
            }}
          />
        ) : (
          <div className="spinner light" />
        )}
      </div>

      <p className="viewer-hint">{zoom.s > 1.01 ? 'Double-tap to zoom out' : 'Pinch or double-tap to zoom'}</p>

      <div className="viewer-bottom">
        <button className="btn" onClick={() => setDeleting(true)}>
          <IconTrash /> Delete
        </button>
        <button className="btn primary" onClick={() => onEdit(index)}>
          <IconEdit /> Crop &amp; filter
        </button>
      </div>

      {deleting && (
        <ConfirmSheet
          title={`Delete page ${index + 1}?`}
          message={n === 1 ? 'This is the only page, so the whole document will be deleted.' : "This can't be undone."}
          confirmLabel="Delete page"
          onClose={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            onDelete(index);
          }}
        />
      )}
    </div>
  );
}

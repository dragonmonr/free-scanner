import { useEffect, useRef, useState } from 'react';
import { useObjectUrl } from '../lib/useObjectUrl';
import { IconBack, IconExpand, IconMagic } from '../components/Icons';
import { fullCorners } from '../lib/image';
import { findPage, type Draft } from '../lib/pages';
import type { Corners, Pt } from '../lib/types';

interface Props {
  draft: Draft;
  onBack: () => void;
  onNext: (corners: Corners) => void;
  nextLabel?: string;
  backLabel?: string;
  /** What the Retake button does, if not the same as Back. */
  onRetake?: () => void;
}

function isConvex(q: Corners): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    const s = Math.sign(cross);
    if (s === 0) return false;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

const LOUPE = 110;
const ZOOM = 2.2;

export default function CropScreen({ draft, onBack, onRetake, onNext, nextLabel = 'Next', backLabel = 'Retake' }: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [corners, setCorners] = useState<Corners>(draft.edit.corners);
  const [detected, setDetected] = useState(draft.detected);
  const [display, setDisplay] = useState({ w: 0, h: 0 });
  const [active, setActive] = useState<number | null>(null);
  const [detecting, setDetecting] = useState(false);
  const url = useObjectUrl(draft.source);

  // Fit the photo inside the available space.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const fit = () => {
      const pad = 36;
      const aw = Math.max(50, el.clientWidth - pad);
      const ah = Math.max(50, el.clientHeight - pad);
      const s = Math.min(aw / draft.width, ah / draft.height);
      setDisplay({ w: Math.round(draft.width * s), h: Math.round(draft.height * s) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [draft.width, draft.height]);

  const scale = display.w ? display.w / draft.width : 1;

  function pointFromEvent(e: React.PointerEvent): Pt {
    const rect = wrapRef.current!.getBoundingClientRect();
    const x = Math.min(Math.max(0, (e.clientX - rect.left) / scale), draft.width);
    const y = Math.min(Math.max(0, (e.clientY - rect.top) / scale), draft.height);
    return { x, y };
  }

  function onDown(i: number, e: React.PointerEvent) {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setActive(i);
  }

  function onMove(i: number, e: React.PointerEvent) {
    if (active !== i) return;
    const p = pointFromEvent(e);
    setCorners((c) => {
      const next = [...c] as Corners;
      next[i] = p;
      return next;
    });
  }

  function onUp(e: React.PointerEvent) {
    (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
    setActive(null);
  }

  // Arrow keys nudge the focused corner, for keyboard users.
  function onKey(i: number, e: React.KeyboardEvent) {
    const step = (e.shiftKey ? 20 : 4) / scale;
    const d: Record<string, Pt> = {
      ArrowLeft: { x: -step, y: 0 },
      ArrowRight: { x: step, y: 0 },
      ArrowUp: { x: 0, y: -step },
      ArrowDown: { x: 0, y: step },
    };
    const m = d[e.key];
    if (!m) return;
    e.preventDefault();
    setCorners((c) => {
      const next = [...c] as Corners;
      next[i] = {
        x: Math.min(Math.max(0, c[i].x + m.x), draft.width),
        y: Math.min(Math.max(0, c[i].y + m.y), draft.height),
      };
      return next;
    });
  }

  async function autoDetect() {
    setDetecting(true);
    try {
      const r = await findPage(draft.source, draft.width, draft.height);
      setCorners(r.corners);
      setDetected(r.detected);
    } catch {
      setDetected(false); // the engine isn't loaded; corners can still be dragged
    } finally {
      setDetecting(false);
    }
  }

  const valid = isConvex(corners);
  const poly = corners.map((p) => `${p.x},${p.y}`).join(' ');
  const W = draft.width;
  const H = draft.height;

  let hint = 'Drag the corners to the edges of the page.';
  if (!detected) hint = "Couldn't find the page edges. Drag the corners to fit the page.";
  if (!valid) hint = 'The corners are crossed over. Move them back into a four-sided shape.';

  const activePt = active !== null ? corners[active] : null;
  const loupeAbove = activePt ? activePt.y * scale > LOUPE + 30 : true;

  return (
    <div className="editor">
      <div className="topbar">
        <button className="icon-btn light" onClick={onBack} aria-label="Back">
          <IconBack />
        </button>
        <h1>Crop</h1>
      </div>

      <div className="editor-stage" ref={stageRef}>
        {display.w > 0 && url && (
          <div className="crop-wrap" ref={wrapRef} style={{ width: display.w, height: display.h }}>
            <img src={url} alt="Your photo" style={{ width: display.w, height: display.h }} draggable={false} />
            <svg className="crop-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
              <path
                d={`M0 0H${W}V${H}H0Z M${poly.replace(/ /g, ' L')}Z`}
                fill="rgba(0,0,0,0.5)"
                fillRule="evenodd"
              />
              <polygon
                points={poly}
                fill="rgba(240,168,58,0.08)"
                stroke={valid ? '#f0a83a' : '#ff6b5e'}
                strokeWidth={2.5}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {corners.map((p, i) => (
              <div
                key={i}
                className={`handle${active === i ? ' active' : ''}`}
                style={{ left: p.x * scale, top: p.y * scale }}
                onPointerDown={(e) => onDown(i, e)}
                onPointerMove={(e) => onMove(i, e)}
                onPointerUp={onUp}
                onPointerCancel={onUp}
                onKeyDown={(e) => onKey(i, e)}
                tabIndex={0}
                role="slider"
                aria-label={['Top left corner', 'Top right corner', 'Bottom right corner', 'Bottom left corner'][i]}
                aria-valuetext={`${Math.round(p.x)}, ${Math.round(p.y)}`}
              />
            ))}
            {activePt && (
              <div
                className="loupe"
                style={{
                  left: activePt.x * scale - LOUPE / 2,
                  top: activePt.y * scale + (loupeAbove ? -LOUPE - 40 : 40),
                  backgroundImage: `url(${url})`,
                  backgroundSize: `${display.w * ZOOM}px ${display.h * ZOOM}px`,
                  backgroundPosition: `${LOUPE / 2 - activePt.x * scale * ZOOM}px ${LOUPE / 2 - activePt.y * scale * ZOOM}px`,
                }}
              />
            )}
          </div>
        )}
      </div>

      <p className="editor-hint" role="status">
        {hint}
      </p>

      <div className="editor-tools">
        <button className="tool" onClick={autoDetect} disabled={detecting}>
          {detecting ? <div className="spinner light" style={{ width: 24, height: 24, borderWidth: 3 }} /> : <IconMagic />}
          Auto detect
        </button>
        <button className="tool" onClick={() => setCorners(fullCorners(W, H))}>
          <IconExpand />
          Whole photo
        </button>
      </div>

      <div className="editor-bottom">
        <button className="btn" onClick={onRetake ?? onBack}>
          {backLabel}
        </button>
        <button className="btn primary" disabled={!valid} onClick={() => onNext(corners)}>
          {nextLabel}
        </button>
      </div>
    </div>
  );
}

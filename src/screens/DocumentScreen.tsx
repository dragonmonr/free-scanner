import { useEffect, useRef, useState } from 'react';
import {
  IconBack,
  IconDownload,
  IconEdit,
  IconImage,
  IconLeft,
  IconPlus,
  IconRight,
  IconText,
  IconTrash,
} from '../components/Icons';
import { ConfirmSheet, RenameSheet, Sheet } from '../components/Sheet';
import { Thumb } from '../components/Thumb';
import { docBytes } from '../lib/db';
import { formatBytes } from '../lib/format';
import type { ScanDoc } from '../lib/types';

interface Props {
  doc: ScanDoc;
  onBack: () => void;
  onRename: (name: string) => void;
  onAddScan: () => void;
  onAddBatch: () => void;
  onAddFiles: (files: File[]) => void;
  onViewPage: (index: number) => void;
  onMovePage: (from: number, to: number) => void;
  onDeletePage: (index: number) => void;
  onOcr: () => void;
  onExport: () => void;
  onCompact: () => void;
}

export default function DocumentScreen(p: Props) {
  const { doc } = p;
  const [compacting, setCompacting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const n = doc.pages.length;

  // ---------- press and hold a page, then drag it to a new place ----------
  const [drag, setDrag] = useState<{ from: number; over: number; x: number; y: number; w: number; h: number } | null>(
    null,
  );
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const press = useRef<{ id: number; x: number; y: number; i: number; timer: number; el: HTMLElement } | null>(null);
  const suppressClick = useRef(false);

  // While dragging, stop the page list from scrolling under the finger.
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const block = (e: TouchEvent) => {
      if (dragRef.current) e.preventDefault();
    };
    grid.addEventListener('touchmove', block, { passive: false });
    return () => grid.removeEventListener('touchmove', block);
  }, []);

  // Which slot in the grid is nearest to the finger.
  function slotAt(x: number, y: number): number {
    const cards = gridRef.current?.querySelectorAll<HTMLElement>('.page-card');
    if (!cards) return 0;
    let best = 0;
    let bestD = Infinity;
    cards.forEach((c, i) => {
      const r = c.getBoundingClientRect();
      const d = Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  function onCardDown(e: React.PointerEvent<HTMLElement>, i: number) {
    if (e.button !== 0 || n < 2) return;
    const el = e.currentTarget;
    const { clientX: x, clientY: y, pointerId: id } = e;
    const timer = window.setTimeout(() => {
      const card = el.closest('.page-card') as HTMLElement | null;
      const r = (card ?? el).getBoundingClientRect();
      try {
        el.setPointerCapture(id);
      } catch {
        /* pointer already gone */
      }
      navigator.vibrate?.(12);
      suppressClick.current = true;
      setDrag({ from: i, over: i, x, y, w: r.width, h: r.height });
    }, 380);
    press.current = { id, x, y, i, timer, el };
  }

  function onCardMove(e: React.PointerEvent<HTMLElement>) {
    const pr = press.current;
    if (!pr || pr.id !== e.pointerId) return;
    const d = dragRef.current;
    if (!d) {
      // Moved before the hold finished: it's a scroll, not a drag.
      if (Math.hypot(e.clientX - pr.x, e.clientY - pr.y) > 10) {
        clearTimeout(pr.timer);
        press.current = null;
      }
      return;
    }
    // Scroll the list when dragging near its top or bottom.
    const g = gridRef.current;
    if (g) {
      const r = g.getBoundingClientRect();
      if (e.clientY < r.top + 50) g.scrollTop -= 14;
      else if (e.clientY > r.bottom - 50) g.scrollTop += 14;
    }
    setDrag({ ...d, x: e.clientX, y: e.clientY, over: slotAt(e.clientX, e.clientY) });
  }

  function onCardUp(e: React.PointerEvent<HTMLElement>) {
    const pr = press.current;
    if (!pr || pr.id !== e.pointerId) return;
    clearTimeout(pr.timer);
    press.current = null;
    const d = dragRef.current;
    if (!d) return;
    setDrag(null);
    if (e.type === 'pointerup' && d.over !== d.from) p.onMovePage(d.from, d.over);
    // The click that follows a drag shouldn't open the page.
    setTimeout(() => (suppressClick.current = false), 50);
  }

  // The order shown while dragging: the dragged page sits in the slot under the finger.
  const order = doc.pages.map((_, i) => i);
  if (drag && drag.over !== drag.from) {
    const [moved] = order.splice(drag.from, 1);
    order.splice(drag.over, 0, moved);
  }

  return (
    <div className="doc-screen">
      <div className="topbar">
        <button className="icon-btn" onClick={p.onBack} aria-label="Back to library">
          <IconBack />
        </button>
        <h1>
          <button
            onClick={() => setRenaming(true)}
            style={{ all: 'unset', cursor: 'pointer', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' }}
            aria-label={`Rename ${doc.name}`}
          >
            {doc.name}
          </button>
        </h1>
        <button className="icon-btn" onClick={() => setRenaming(true)} aria-label="Rename document">
          <IconEdit />
        </button>
      </div>

      <div className="doc-space">
        <span>
          {n} page{n === 1 ? '' : 's'} · {formatBytes(docBytes(doc))} on this device
        </span>
        <button className="link-btn" onClick={() => setCompacting(true)}>
          Free up space
        </button>
      </div>

      <div className={`page-grid${drag ? ' dragging' : ''}`} ref={gridRef}>
        {order.map((pi, i) => {
          const page = doc.pages[pi];
          const lifted = drag?.from === pi;
          return (
            <div className={`page-card${lifted ? ' placeholder' : ''}`} key={page.id}>
              <button
                className="page-open"
                onPointerDown={(e) => onCardDown(e, i)}
                onPointerMove={onCardMove}
                onPointerUp={onCardUp}
                onPointerCancel={onCardUp}
                onContextMenu={(e) => e.preventDefault()}
                onClick={() => {
                  if (!suppressClick.current) p.onViewPage(i);
                }}
                aria-label={`Open page ${i + 1}`}
              >
                <Thumb blob={page.thumb} alt={`Page ${i + 1}`} />
                <span className="page-num">{i + 1}</span>
              </button>
              <div className="page-actions">
                <button
                  className="icon-btn"
                  disabled={i === 0}
                  style={{ opacity: i === 0 ? 0.3 : 1 }}
                  onClick={() => p.onMovePage(i, i - 1)}
                  aria-label={`Move page ${i + 1} earlier`}
                >
                  <IconLeft />
                </button>
                <button className="icon-btn" onClick={() => setDeleting(i)} aria-label={`Delete page ${i + 1}`}>
                  <IconTrash />
                </button>
                <button
                  className="icon-btn"
                  disabled={i === n - 1}
                  style={{ opacity: i === n - 1 ? 0.3 : 1 }}
                  onClick={() => p.onMovePage(i, i + 1)}
                  aria-label={`Move page ${i + 1} later`}
                >
                  <IconRight />
                </button>
              </div>
            </div>
          );
        })}
        <button className="add-card" onClick={() => setAdding(true)}>
          <IconPlus />
          Add page
        </button>
      </div>

      {drag && (
        <div
          className="drag-ghost"
          style={{ left: drag.x - drag.w / 2, top: drag.y - drag.h / 2, width: drag.w, height: drag.h }}
          aria-hidden="true"
        >
          <Thumb blob={doc.pages[drag.from].thumb} />
          <span className="page-num">{drag.over + 1}</span>
        </div>
      )}
      {n > 1 && !drag && <p className="grid-hint">Tip: press and hold a page, then drag it to change the order.</p>}

      <div className="action-bar">
        <button className="btn" onClick={p.onOcr} disabled={!n}>
          <IconText /> Get text
        </button>
        <button className="btn primary" onClick={p.onExport} disabled={!n}>
          <IconDownload /> Export
        </button>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="visually-hidden"
        aria-label="Add photos"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) p.onAddFiles(files);
        }}
      />

      {adding && (
        <Sheet title="Add a page" onClose={() => setAdding(false)}>
          <button
            className="btn primary block"
            onClick={() => {
              setAdding(false);
              p.onAddScan();
            }}
          >
            Scan with camera
          </button>
          <button
            className="btn block"
            onClick={() => {
              setAdding(false);
              p.onAddBatch();
            }}
          >
            Scan several pages in a row
          </button>
          <button
            className="btn block"
            onClick={() => {
              setAdding(false);
              fileRef.current?.click();
            }}
          >
            <IconImage /> Choose photos
          </button>
        </Sheet>
      )}

      {compacting && (
        <ConfirmSheet
          title="Free up space?"
          message="This compresses the pages and the original photos kept with them. Pages still look good and can still be edited, but the full-size originals are replaced and can't be brought back."
          confirmLabel="Compress"
          onClose={() => setCompacting(false)}
          onConfirm={() => {
            setCompacting(false);
            p.onCompact();
          }}
        />
      )}

      {renaming && (
        <RenameSheet
          initial={doc.name}
          onClose={() => setRenaming(false)}
          onSave={(name) => {
            p.onRename(name);
            setRenaming(false);
          }}
        />
      )}

      {deleting !== null && (
        <ConfirmSheet
          title={`Delete page ${deleting + 1}?`}
          message={n === 1 ? 'This is the only page, so the whole document will be deleted.' : "This can't be undone."}
          confirmLabel="Delete page"
          onClose={() => setDeleting(null)}
          onConfirm={() => {
            p.onDeletePage(deleting);
            setDeleting(null);
          }}
        />
      )}
    </div>
  );
}

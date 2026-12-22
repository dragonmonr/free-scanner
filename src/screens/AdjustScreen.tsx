import { useEffect, useRef, useState } from 'react';
import { IconBack, IconCheck, IconRotate } from '../components/Icons';
import { PREVIEW_SIZE } from '../config';
import { filterPage, warpPage, type FilterOptions } from '../lib/cvClient';
import { blobToImageData, scaleCorners } from '../lib/image';
import type { Draft } from '../lib/pages';
import type { FilterMode, PageEdit, Rotation } from '../lib/types';

interface Props {
  draft: Draft;
  onBack: () => void;
  onDone: (edit: PageEdit) => void;
  doneLabel: string;
  onEditChange?: (edit: PageEdit) => void;
}

const FILTERS: { id: FilterMode; label: string }[] = [
  { id: 'original', label: 'Original' },
  { id: 'enhance', label: 'Auto Enhance' },
  { id: 'grey', label: 'Greyscale' },
  { id: 'bw', label: 'Black & White' },
];

export default function AdjustScreen({ draft, onBack, onDone, doneLabel, onEditChange }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const flatRef = useRef<ImageData | null>(null);
  const keyRef = useRef<string>('');
  const [edit, setEdit] = useState<PageEdit>(draft.edit);
  const [ready, setReady] = useState(false);
  // Goes up each time the page is flattened again.
  const [version, setVersion] = useState(0);
  const [flattening, setFlattening] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Latest-wins rendering: while one preview is being made, only the newest
  // slider position is kept, so dragging a slider never builds up a queue.
  const busyRef = useRef(false);
  const queuedRef = useRef<FilterOptions | null>(null);

  // Flatten the page (again if one of the page fixes is switched), straight from the full photo so the preview is as
  // sharp as the saved page, at a size that keeps the sliders quick. Filters
  // then run on that copy.
  useEffect(() => {
    let cancelled = false;
    setFlattening(true);
    (async () => {
      try {
        const full = await blobToImageData(draft.source);
        const s = full.width / draft.width;
        const flat = await warpPage(full, scaleCorners(draft.edit.corners, s), PREVIEW_SIZE, draft.lens, {
          curve: edit.curve,
          fingers: edit.fingers,
        });
        if (cancelled) return;
        flatRef.current = flat;
        keyRef.current = `${Date.now()}-${Math.random()}`;
        setReady(true);
        setVersion((v) => v + 1);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not prepare the preview');
      } finally {
        if (!cancelled) setFlattening(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [draft, edit.curve, edit.fingers]);

  async function render(o: FilterOptions) {
    const flat = flatRef.current;
    if (!flat) return;
    if (busyRef.current) {
      queuedRef.current = o;
      return;
    }
    busyRef.current = true;
    setWorking(true);
    try {
      let next: FilterOptions | null = o;
      while (next) {
        queuedRef.current = null;
        const out = await filterPage(flat, next, keyRef.current);
        const c = canvasRef.current;
        if (c) {
          c.width = out.width;
          c.height = out.height;
          c.getContext('2d')!.putImageData(out, 0, 0);
        }
        next = queuedRef.current;
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Preview failed');
    } finally {
      busyRef.current = false;
      setWorking(false);
    }
  }

  useEffect(() => {
    if (!ready) return;
    render({ filter: edit.filter, brightness: edit.brightness, contrast: edit.contrast, rotation: edit.rotation });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, version, edit.filter, edit.brightness, edit.contrast, edit.rotation]);

  useEffect(() => onEditChange?.(edit), [edit, onEditChange]);

  const set = (patch: Partial<PageEdit>) => setEdit((e) => ({ ...e, ...patch }));
  const rotate = (by: 90 | -90) => set({ rotation: (((edit.rotation + by) % 360) + 360) % 360 as Rotation });

  return (
    <div className="editor">
      <div className="topbar">
        <button className="icon-btn light" onClick={onBack} aria-label="Back to crop">
          <IconBack />
        </button>
        <h1>Adjust</h1>
        {(working || (ready && flattening)) && <div className="spinner light" style={{ width: 22, height: 22, borderWidth: 3 }} aria-label="Updating preview" />}
      </div>

      <div className="editor-stage">
        {!ready && !error && (
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <div className="spinner light" /> Flattening the page…
          </div>
        )}
        {error && (
          <p role="alert" style={{ textAlign: 'center', maxWidth: 320 }}>
            {error}
          </p>
        )}
        <canvas
          ref={canvasRef}
          className="preview-img"
          style={{ display: ready ? 'block' : 'none' }}
          aria-label="Preview of the scanned page"
          role="img"
        />
      </div>

      <div className="filters" role="radiogroup" aria-label="Filter">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            role="radio"
            aria-checked={edit.filter === f.id}
            className={`filter-chip${edit.filter === f.id ? ' on' : ''}`}
            onClick={() => set({ filter: f.id })}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="sliders">
        <label className="slider-row">
          <span>Brightness</span>
          <input
            type="range"
            min={-100}
            max={100}
            value={edit.brightness}
            onChange={(e) => set({ brightness: Number(e.target.value) })}
          />
          <output>{edit.brightness}</output>
        </label>
        <label className="slider-row">
          <span>Contrast</span>
          <input
            type="range"
            min={-100}
            max={100}
            value={edit.contrast}
            onChange={(e) => set({ contrast: Number(e.target.value) })}
          />
          <output>{edit.contrast}</output>
        </label>
      </div>

      <div className="editor-tools">
        <button className="tool" onClick={() => rotate(-90)}>
          <IconRotate style={{ transform: 'scaleX(-1)' }} />
          Rotate left
        </button>
        <button className="tool" onClick={() => rotate(90)}>
          <IconRotate />
          Rotate right
        </button>
        <button className="tool" onClick={() => set({ brightness: 0, contrast: 0 })}>
          <span style={{ fontSize: 20, lineHeight: '24px' }}>↺</span>
          Reset sliders
        </button>
      </div>

      <div className="fixes">
        <button
          className={`fix-pill${edit.curve !== false ? ' on' : ''}`}
          aria-pressed={edit.curve !== false}
          onClick={() => set({ curve: edit.curve === false })}
        >
          <IconCheck /> Flatten curved page
        </button>
        <button
          className={`fix-pill${edit.fingers !== false ? ' on' : ''}`}
          aria-pressed={edit.fingers !== false}
          onClick={() => set({ fingers: edit.fingers === false })}
        >
          <IconCheck /> Remove fingers
        </button>
      </div>

      <div className="editor-bottom">
        <button className="btn" onClick={onBack}>
          Crop
        </button>
        <button className="btn primary" disabled={!ready} onClick={() => onDone(edit)}>
          {doneLabel}
        </button>
      </div>
    </div>
  );
}

import { useState } from 'react';
import { IconDownload, IconShare } from '../components/Icons';
import { Sheet } from '../components/Sheet';
import {
  buildJpgs,
  buildPdf,
  canShareFiles,
  downloadAll,
  downloadBlob,
  pageFileNames,
  safeFileName,
  shareFiles,
  type PageSize,
} from '../lib/exporter';
import type { ScanDoc } from '../lib/types';

interface Props {
  doc: ScanDoc;
  onClose: () => void;
  say: (text: string, error?: boolean) => void;
}

type Format = 'pdf' | 'jpg';

const PREFS_KEY = 'export-prefs';

function loadPrefs(): { format: Format; size: PageSize; quality: number } {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      format: p.format === 'jpg' ? 'jpg' : 'pdf',
      size: p.size === 'fit' ? 'fit' : 'a4',
      // 85 was the old default; move people who never changed it up to the new one.
      quality:
        typeof p.quality === 'number' && p.quality >= 40 && p.quality <= 100 && !(p.quality === 85 && !p.v)
          ? p.quality
          : 92,
    };
  } catch {
    return { format: 'pdf', size: 'a4', quality: 92 };
  }
}

export default function ExportSheet({ doc, onClose, say }: Props) {
  const initial = loadPrefs();
  const [name, setName] = useState(doc.name);
  const [format, setFormat] = useState<Format>(initial.format);
  const [size, setSize] = useState<PageSize>(initial.size);
  const [quality, setQuality] = useState(initial.quality);
  const [status, setStatus] = useState<string | null>(null);

  const n = doc.pages.length;
  const qualityLabel = quality >= 92 ? 'Best' : quality >= 75 ? 'Good' : quality >= 60 ? 'Smaller file' : 'Smallest file';

  async function build(): Promise<File[]> {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ format, size, quality, v: 2 }));
    const base = safeFileName(name);
    const q = quality / 100;
    if (format === 'pdf') {
      const blob = await buildPdf(doc.pages, { size, quality: q, title: base }, (d, t) =>
        setStatus(`Making PDF… page ${d} of ${t}`),
      );
      return [new File([blob], `${base}.pdf`, { type: 'application/pdf' })];
    }
    const blobs = await buildJpgs(doc.pages, q, (d, t) => setStatus(`Making JPGs… ${d} of ${t}`));
    const names = pageFileNames(base, blobs.length, 'jpg');
    return blobs.map((b, i) => new File([b], names[i], { type: 'image/jpeg' }));
  }

  async function save() {
    setStatus('Preparing…');
    try {
      const files = await build();
      if (files.length === 1) downloadBlob(files[0], files[0].name);
      else await downloadAll(files.map((f) => ({ blob: f, name: f.name })));
      say(files.length === 1 ? `Saved ${files[0].name}` : `Saved ${files.length} images`);
      onClose();
    } catch (e) {
      say(e instanceof Error ? `Export failed: ${e.message}` : 'Export failed', true);
    } finally {
      setStatus(null);
    }
  }

  async function share() {
    setStatus('Preparing…');
    try {
      const files = await build();
      if (!canShareFiles(files)) {
        say("Your browser can't share these files. Use Download instead.", true);
        return;
      }
      if (await shareFiles(files, safeFileName(name))) onClose();
    } catch (e) {
      say(e instanceof Error ? `Sharing failed: ${e.message}` : 'Sharing failed', true);
    } finally {
      setStatus(null);
    }
  }

  const shareSupported = typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
  const busy = status !== null;

  return (
    <Sheet
      title="Export"
      onClose={busy ? () => undefined : onClose}
      actions={
        busy ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 52 }} aria-live="polite">
            <div className="spinner" /> {status}
          </div>
        ) : (
          <>
            {shareSupported && (
              <button className="btn" onClick={share}>
                <IconShare /> Share
              </button>
            )}
            <button className="btn primary" onClick={save} disabled={!name.trim()}>
              <IconDownload /> Download
            </button>
          </>
        )
      }
    >
      <div>
        <label className="label" htmlFor="export-name">
          File name
        </label>
        <input
          id="export-name"
          className="field"
          value={name}
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
          autoComplete="off"
          disabled={busy}
        />
      </div>

      <div>
        <span className="label">Format</span>
        <div className="segmented" role="radiogroup" aria-label="Format">
          <button role="radio" aria-checked={format === 'pdf'} className={format === 'pdf' ? 'on' : ''} onClick={() => setFormat('pdf')} disabled={busy}>
            PDF
          </button>
          <button role="radio" aria-checked={format === 'jpg'} className={format === 'jpg' ? 'on' : ''} onClick={() => setFormat('jpg')} disabled={busy}>
            JPG{n > 1 ? ` (${n} files)` : ''}
          </button>
        </div>
      </div>

      {format === 'pdf' && (
        <div>
          <span className="label">Page size</span>
          <div className="segmented" role="radiogroup" aria-label="Page size">
            <button role="radio" aria-checked={size === 'a4'} className={size === 'a4' ? 'on' : ''} onClick={() => setSize('a4')} disabled={busy}>
              A4
            </button>
            <button role="radio" aria-checked={size === 'fit'} className={size === 'fit' ? 'on' : ''} onClick={() => setSize('fit')} disabled={busy}>
              Fit to image
            </button>
          </div>
        </div>
      )}

      <div>
        <label className="label" htmlFor="export-quality">
          Quality: {qualityLabel} ({quality}%)
        </label>
        <input
          id="export-quality"
          type="range"
          min={40}
          max={100}
          step={5}
          value={quality}
          onChange={(e) => setQuality(Number(e.target.value))}
          disabled={busy}
          style={{ accentColor: 'var(--brand)' }}
        />
        <p className="hint">Lower quality makes a smaller file, which is easier to email.</p>
      </div>
    </Sheet>
  );
}

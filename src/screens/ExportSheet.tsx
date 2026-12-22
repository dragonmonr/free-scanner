import { useEffect, useState } from 'react';
import { IconDownload, IconShare } from '../components/Icons';
import { Sheet } from '../components/Sheet';
import { LADDER, LEVELS, PDF_EXTRA, pageAt, type Level, type LevelName } from '../lib/compress';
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
import { formatBytes } from '../lib/format';
import { OCR_LANGS, recognizePages, savedLangs } from '../lib/ocr';
import type { Page, PageText, ScanDoc } from '../lib/types';

interface Props {
  doc: ScanDoc;
  onClose: () => void;
  onWords: (words: Map<string, PageText>) => void;
  say: (text: string, error?: boolean) => void;
}

type Format = 'pdf' | 'jpg';
type Choice = LevelName | 'limit';

const PREFS_KEY = 'export-prefs';
const LIMITS = [1, 2, 5, 10, 20];
const CHOICES: { id: LevelName; label: string; hint: string }[] = [
  { id: 'best', label: 'Best', hint: 'Full quality, good for printing' },
  { id: 'balanced', label: 'Smaller', hint: 'Still sharp, easier to send' },
  { id: 'small', label: 'Smallest', hint: 'Fine for reading on a screen' },
];

interface Prefs {
  format: Format;
  size: PageSize;
  choice: Choice;
  limit: number;
  searchable: boolean | null;
}

function loadPrefs(): Prefs {
  let p: Partial<Prefs> = {};
  try {
    p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') ?? {};
  } catch {
    /* start fresh */
  }
  return {
    format: p.format === 'jpg' ? 'jpg' : 'pdf',
    size: p.size === 'fit' ? 'fit' : 'a4',
    choice: p.choice && ['best', 'balanced', 'small', 'limit'].includes(p.choice) ? p.choice : 'best',
    limit: LIMITS.includes(p.limit as number) ? (p.limit as number) : 5,
    searchable: typeof p.searchable === 'boolean' ? p.searchable : null,
  };
}

interface Size {
  bytes: number;
  exact: boolean;
}

// Compresses the pages for real to find the size. For long documents a few
// pages, spread evenly, stand in for the rest.
async function measure(pages: Page[], level: Level): Promise<Size> {
  const some = 4;
  const exact = level.quality >= 1 || pages.length <= some;
  const picks = exact ? pages : Array.from({ length: some }, (_, i) => pages[Math.floor(((i + 0.5) * pages.length) / some)]);
  let after = 0;
  let before = 0;
  for (const p of picks) {
    after += (await pageAt(p, level)).size;
    before += p.output.size;
  }
  const all = pages.reduce((s, p) => s + p.output.size, 0);
  return { bytes: exact ? after : Math.round((after / before) * all), exact };
}

export default function ExportSheet({ doc, onClose, onWords, say }: Props) {
  const [initial] = useState(loadPrefs);
  const [name, setName] = useState(doc.name);
  const [format, setFormat] = useState<Format>(initial.format);
  const [size, setSize] = useState<PageSize>(initial.size);
  const [choice, setChoice] = useState<Choice>(initial.choice);
  const [limit, setLimit] = useState(initial.limit);
  const [searchable, setSearchable] = useState(initial.searchable ?? doc.pages.some((p) => p.words));
  const [sizes, setSizes] = useState<Partial<Record<LevelName, Size>>>({});
  const [status, setStatus] = useState<string | null>(null);

  const n = doc.pages.length;
  const unread = doc.pages.filter((p) => !p.words).length;

  useEffect(() => {
    let stop = false;
    (async () => {
      for (const c of CHOICES) {
        try {
          const m = await measure(doc.pages, LEVELS[c.id]);
          if (stop) return;
          setSizes((s) => ({ ...s, [c.id]: m }));
        } catch {
          /* shown without a size */
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [doc.pages]);

  const sizeText = (id: LevelName) => {
    const s = sizes[id];
    if (!s) return '…';
    return `${s.exact ? '' : 'about '}${formatBytes(s.bytes + (format === 'pdf' ? PDF_EXTRA(n) : 0))}`;
  };

  async function makeFiles(pages: Page[], level: Level): Promise<File[]> {
    const base = safeFileName(name);
    if (format === 'pdf') {
      const blob = await buildPdf(pages, { size, level, title: base, searchable }, (d, t) =>
        setStatus(`Making PDF… page ${d} of ${t}`),
      );
      return [new File([blob], `${base}.pdf`, { type: 'application/pdf' })];
    }
    const blobs = await buildJpgs(pages, level, (d, t) => setStatus(`Making JPGs… ${d} of ${t}`));
    const names = pageFileNames(base, blobs.length, 'jpg');
    return blobs.map((b, i) => new File([b], names[i], { type: 'image/jpeg' }));
  }

  // Reads the text of pages that haven't been read yet, for a searchable PDF.
  async function withText(): Promise<Page[]> {
    const todo = doc.pages.filter((p) => !p.words);
    if (format !== 'pdf' || !searchable || !todo.length) return doc.pages;
    let result;
    try {
      result = await recognizePages(
        todo.map((p) => p.output),
        savedLangs(),
        (p) => setStatus(`Reading the text… ${Math.round(p.overall * 100)}%`),
      );
    } catch {
      throw new Error("the text couldn't be read. Turn off “Searchable text” to save without it.");
    }
    const words = new Map(todo.map((p, i) => [p.id, result.words[i]]));
    onWords(words);
    return doc.pages.map((p) => (words.has(p.id) ? { ...p, words: words.get(p.id) } : p));
  }

  const total = (files: File[]) => files.reduce((s, f) => s + f.size, 0);

  async function build(): Promise<{ files: File[]; note: string }> {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ format, size, choice, limit, searchable }));
    const pages = await withText();
    if (choice !== 'limit') return { files: await makeFiles(pages, LEVELS[choice]), note: '' };
    // Step down until the finished file really is under the limit.
    const max = limit * 1e6;
    let files: File[] = [];
    for (const [i, level] of LADDER.entries()) {
      const last = i === LADDER.length - 1;
      setStatus('Finding the right size…');
      if (!last && (await measure(pages, level)).bytes > max) continue;
      files = await makeFiles(pages, level);
      if (total(files) <= max) return { files, note: '' };
    }
    return { files, note: ` This is as small as it goes, so it's over ${limit} MB.` };
  }

  async function save() {
    setStatus('Preparing…');
    try {
      const { files, note } = await build();
      if (files.length === 1) downloadBlob(files[0], files[0].name);
      else await downloadAll(files.map((f) => ({ blob: f, name: f.name })));
      say(`Saved ${files.length === 1 ? files[0].name : `${files.length} images`} (${formatBytes(total(files))}).${note}`, !!note);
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
      const { files, note } = await build();
      if (!canShareFiles(files)) {
        say("Your browser can't share these files. Use Download instead.", true);
        return;
      }
      if (note) say(`${formatBytes(total(files))}.${note}`, true);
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
        <span className="label">File size</span>
        <div className="size-list" role="radiogroup" aria-label="File size">
          {CHOICES.map((c) => (
            <button
              key={c.id}
              role="radio"
              aria-checked={choice === c.id}
              className={choice === c.id ? 'on' : ''}
              onClick={() => setChoice(c.id)}
              disabled={busy}
            >
              <span>
                <b>{c.label}</b>
                <small>{c.hint}</small>
              </span>
              <span className="size-mb">{sizeText(c.id)}</span>
            </button>
          ))}
          <button
            role="radio"
            aria-checked={choice === 'limit'}
            className={choice === 'limit' ? 'on' : ''}
            onClick={() => setChoice('limit')}
            disabled={busy}
          >
            <span>
              <b>Fit under a limit</b>
              <small>For forms and emails with a maximum size</small>
            </span>
            <span className="size-mb">{limit} MB</span>
          </button>
        </div>
        {choice === 'limit' && (
          <div className="segmented" role="radiogroup" aria-label="Maximum size" style={{ marginTop: 8 }}>
            {LIMITS.map((m) => (
              <button key={m} role="radio" aria-checked={limit === m} className={limit === m ? 'on' : ''} onClick={() => setLimit(m)} disabled={busy}>
                {m} MB
              </button>
            ))}
          </div>
        )}
      </div>

      {format === 'pdf' && (
        <div className="checks">
          <label className="check">
            <input type="checkbox" checked={searchable} onChange={(e) => setSearchable(e.target.checked)} disabled={busy} />
            <span>
              Searchable text
              <small>
                {searchable && unread
                  ? `Reads the words first, which takes a few seconds per page. Languages: ${savedLangs()
                      .map((id) => OCR_LANGS.find((l) => l.id === id)?.label ?? id)
                      .join(', ')} (change them in Get text).`
                  : 'Lets you search, select and copy the words in the PDF.'}
              </small>
            </span>
          </label>
        </div>
      )}
    </Sheet>
  );
}

import { useEffect, useRef, useState } from 'react';
import { IconBack, IconCopy, IconDownload } from '../components/Icons';
import { downloadBlob, safeFileName } from '../lib/exporter';
import { OCR_LANGS, recognizePages, type OcrLang, type OcrProgress } from '../lib/ocr';
import type { ScanDoc } from '../lib/types';

interface Props {
  doc: ScanDoc;
  onBack: () => void;
  onTextChange: (text: string) => void;
  say: (text: string, error?: boolean) => void;
}

const LANG_KEY = 'ocr-langs';

function savedLangs(): OcrLang[] {
  try {
    const v = JSON.parse(localStorage.getItem(LANG_KEY) || '[]');
    const ok = Array.isArray(v) ? v.filter((x) => OCR_LANGS.some((l) => l.id === x)) : [];
    return ok.length ? ok : ['eng'];
  } catch {
    return ['eng'];
  }
}

export default function OcrScreen({ doc, onBack, onTextChange, say }: Props) {
  const [langs, setLangs] = useState<OcrLang[]>(savedLangs);
  const [text, setText] = useState(doc.text);
  const [progress, setProgress] = useState<OcrProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runId = useRef(0);

  // Save edits to the document as you type (debounced).
  useEffect(() => {
    if (text === doc.text) return;
    const t = setTimeout(() => onTextChange(text), 500);
    return () => clearTimeout(t);
  }, [text, doc.text, onTextChange]);

  function toggle(id: OcrLang) {
    setLangs((cur) => {
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      localStorage.setItem(LANG_KEY, JSON.stringify(next));
      return next;
    });
  }

  async function run() {
    const id = ++runId.current;
    setError(null);
    setProgress({ page: 1, pages: doc.pages.length, overall: 0, label: 'Starting…' });
    try {
      const result = await recognizePages(
        doc.pages.map((p) => p.output),
        langs,
        (p) => id === runId.current && setProgress(p),
      );
      if (id !== runId.current) return;
      setText(result);
      onTextChange(result);
      if (!result.trim()) say('No text was found. Try the Black & White filter or a sharper photo.', true);
    } catch (e) {
      if (id !== runId.current) return;
      setError(
        e instanceof Error && e.message
          ? `Couldn't read the text: ${e.message}`
          : "Couldn't read the text. Check your connection the first time you use this, then try again.",
      );
    } finally {
      if (id === runId.current) setProgress(null);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      say('Text copied');
    } catch {
      // Older browsers: select the text so the user can copy it by hand.
      const ta = document.querySelector<HTMLTextAreaElement>('.ocr-text');
      ta?.focus();
      ta?.select();
      say('Text selected. Use your phone’s Copy option.');
    }
  }

  function download() {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    downloadBlob(blob, `${safeFileName(doc.name)}.txt`);
  }

  const running = progress !== null;
  const pct = Math.round((progress?.overall ?? 0) * 100);

  return (
    <div className="doc-screen">
      <div className="topbar">
        <button className="icon-btn" onClick={onBack} aria-label="Back to document">
          <IconBack />
        </button>
        <h1>Text</h1>
      </div>

      <div className="ocr-screen">
        <fieldset style={{ border: 'none', padding: 0, margin: 0 }} disabled={running}>
          <legend className="label">Languages on the page</legend>
          <div className="checks">
            {OCR_LANGS.map((l) => (
              <label key={l.id} className="check">
                <input type="checkbox" checked={langs.includes(l.id)} onChange={() => toggle(l.id)} />
                {l.label}
              </label>
            ))}
          </div>
        </fieldset>

        {running ? (
          <div aria-live="polite">
            <div className="progress-label">
              <span>
                {progress.label}
                {progress.pages > 1 && progress.label === 'Reading text…' && ` (page ${progress.page} of ${progress.pages})`}
              </span>
              <span>{pct}%</span>
            </div>
            <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div style={{ width: `${pct}%` }} />
            </div>
          </div>
        ) : (
          <button className="btn primary block" onClick={run} disabled={!langs.length}>
            {text ? 'Read text again' : `Read text from ${doc.pages.length} page${doc.pages.length === 1 ? '' : 's'}`}
          </button>
        )}

        {!langs.length && <p className="hint">Pick at least one language.</p>}
        {error && (
          <div className="banner" role="alert" style={{ margin: 0 }}>
            {error}
          </div>
        )}

        <textarea
          className="ocr-text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={running ? 'Reading…' : 'The text from your pages will appear here. You can edit it.'}
          aria-label="Recognised text"
          spellCheck={false}
        />

        <div className="ocr-row">
          <button className="btn" onClick={copy} disabled={!text}>
            <IconCopy /> Copy
          </button>
          <button className="btn" onClick={download} disabled={!text}>
            <IconDownload /> .txt
          </button>
        </div>
      </div>
    </div>
  );
}

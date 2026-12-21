import { useRef, useState } from 'react';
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
import type { ScanDoc } from '../lib/types';

interface Props {
  doc: ScanDoc;
  onBack: () => void;
  onRename: (name: string) => void;
  onAddScan: () => void;
  onAddFiles: (files: File[]) => void;
  onEditPage: (index: number) => void;
  onMovePage: (from: number, to: number) => void;
  onDeletePage: (index: number) => void;
  onOcr: () => void;
  onExport: () => void;
}

export default function DocumentScreen(p: Props) {
  const { doc } = p;
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const n = doc.pages.length;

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

      <div className="page-grid">
        {doc.pages.map((page, i) => (
          <div className="page-card" key={page.id}>
            <button className="page-open" onClick={() => p.onEditPage(i)} aria-label={`Edit page ${i + 1}`}>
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
        ))}
        <button className="add-card" onClick={() => setAdding(true)}>
          <IconPlus />
          Add page
        </button>
      </div>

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
              fileRef.current?.click();
            }}
          >
            <IconImage /> Choose photos
          </button>
        </Sheet>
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

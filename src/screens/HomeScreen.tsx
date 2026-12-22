import { useMemo, useRef, useState } from 'react';
import { EmptyArt, IconEdit, IconImage, IconLock, IconMore, IconScan, IconShield, IconStack, IconTrash } from '../components/Icons';
import { ConfirmSheet, RenameSheet, Sheet } from '../components/Sheet';
import { Thumb } from '../components/Thumb';
import { APP_NAME } from '../config';
import { formatBytes } from '../lib/format';
import type { DocSummary } from '../lib/types';

interface Props {
  docs: DocSummary[] | null;
  error: string | null;
  onScan: () => void;
  onBatchScan: () => void;
  onImport: (files: File[]) => void;
  onOpen: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onSecurity: () => void;
  lockOn: boolean;
  onLockNow: () => void;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function when(ts: number) {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `Today, ${timeFmt.format(d)}`;
  return dateFmt.format(d);
}

export default function HomeScreen({ docs, error, onScan, onBatchScan, onImport, onOpen, onRename, onDelete, onSecurity, lockOn, onLockNow }: Props) {
  const [q, setQ] = useState('');
  const [menu, setMenu] = useState<DocSummary | null>(null);
  const [renaming, setRenaming] = useState<DocSummary | null>(null);
  const [deleting, setDeleting] = useState<DocSummary | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const shown = useMemo(() => {
    if (!docs) return [];
    const term = q.trim().toLowerCase();
    return term ? docs.filter((d) => d.name.toLowerCase().includes(term)) : docs;
  }, [docs, q]);

  return (
    <div className="home">
      <div className="topbar">
        <div className="brand">
          <img src="/icons/icon.svg" alt="" />
          <h1>{APP_NAME}</h1>
        </div>
        {lockOn && (
          <button className="icon-btn" onClick={onLockNow} aria-label="Lock now">
            <IconLock />
          </button>
        )}
        <button className="icon-btn" onClick={onSecurity} aria-label="Privacy and security">
          <IconShield />
        </button>
      </div>

      <div className="home-scroll">
        {error && (
          <div className="banner" role="alert" style={{ margin: '0 0 12px' }}>
            {error}
          </div>
        )}

        {docs === null && !error && (
          <div className="empty" aria-busy="true">
            <div className="spinner" style={{ margin: '0 auto' }} />
          </div>
        )}

        {docs && docs.length > 0 && (
          <>
            <input
              className="search"
              type="search"
              placeholder="Search documents"
              aria-label="Search documents"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {shown.length === 0 && (
              <div className="empty">
                <h2>No matches</h2>
                <p>Nothing is called “{q.trim()}”.</p>
              </div>
            )}
            <ul className="doc-list">
              {shown.map((d) => (
                <li key={d.id} className="doc-item">
                  <button className="doc-open" onClick={() => onOpen(d.id)}>
                    <Thumb blob={d.thumb} className="doc-thumb" />
                    <span className="doc-meta">
                      <div className="doc-name">{d.name}</div>
                      <div className="doc-sub">
                        {when(d.updatedAt)} · {d.pageCount} page{d.pageCount === 1 ? '' : 's'}
                        {d.bytes !== undefined && ` · ${formatBytes(d.bytes)}`}
                      </div>
                    </span>
                  </button>
                  <button className="icon-btn" aria-label={`Options for ${d.name}`} onClick={() => setMenu(d)}>
                    <IconMore />
                  </button>
                </li>
              ))}
            </ul>
            {docs.every((d) => d.bytes !== undefined) && (
              <p className="space-used">Your scans use {formatBytes(docs.reduce((s, d) => s + (d.bytes ?? 0), 0))} on this device.</p>
            )}
          </>
        )}

        {docs && docs.length === 0 && (
          <div className="empty">
            <EmptyArt />
            <h2>No scans yet</h2>
            <p>
              Tap <b>Scan</b> to photograph a document.
              <br />
              Your scans are saved here, on this device.
            </p>
          </div>
        )}
      </div>

      <div className="scan-dock">
        <button className="scan-big" onClick={onScan}>
          <IconScan /> Scan
        </button>
        <div className="dock-row">
          <button className="btn ghost" onClick={onBatchScan}>
            <IconStack /> Batch scan
          </button>
          <button className="btn ghost" onClick={() => fileRef.current?.click()}>
            <IconImage /> Import photos
          </button>
        </div>
        <div className="privacy-note">Your scans never leave this device.</div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="visually-hidden"
        aria-label="Import photos"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) onImport(files);
        }}
      />

      {menu && (
        <Sheet title={menu.name} onClose={() => setMenu(null)}>
          <button
            className="btn block"
            onClick={() => {
              setRenaming(menu);
              setMenu(null);
            }}
          >
            <IconEdit /> Rename
          </button>
          <button
            className="btn danger block"
            onClick={() => {
              setDeleting(menu);
              setMenu(null);
            }}
          >
            <IconTrash /> Delete
          </button>
        </Sheet>
      )}

      {renaming && (
        <RenameSheet
          initial={renaming.name}
          onClose={() => setRenaming(null)}
          onSave={(name) => {
            onRename(renaming.id, name);
            setRenaming(null);
          }}
        />
      )}

      {deleting && (
        <ConfirmSheet
          title="Delete this document?"
          message={`“${deleting.name}” and its ${deleting.pageCount} page${deleting.pageCount === 1 ? '' : 's'} will be removed from this device. This can't be undone.`}
          confirmLabel="Delete"
          onClose={() => setDeleting(null)}
          onConfirm={() => {
            onDelete(deleting.id);
            setDeleting(null);
          }}
        />
      )}
    </div>
  );
}

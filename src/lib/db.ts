// Saved documents live in IndexedDB, in this browser on this device only.
import type { DocSummary, ScanDoc } from './types';

const DB_NAME = 'free-scanner';
const DB_VERSION = 1;
const DOCS = 'docs';
const SUMMARIES = 'summaries';

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error("This browser can't save documents (storage is turned off)."));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DOCS)) db.createObjectStore(DOCS, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(SUMMARIES)) db.createObjectStore(SUMMARIES, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Could not open storage'));
      req.onblocked = () => reject(new Error('Storage is busy. Close other tabs of this app and try again.'));
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Storage error'));
    tx.onabort = () => {
      const err = tx.error;
      reject(
        err && err.name === 'QuotaExceededError'
          ? new Error('Your phone is out of space for saved scans. Delete some documents and try again.')
          : (err ?? new Error('Saving was cancelled')),
      );
    };
  });
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function summarize(doc: ScanDoc): DocSummary {
  return {
    id: doc.id,
    name: doc.name,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    pageCount: doc.pages.length,
    thumb: doc.pages[0]?.thumb ?? null,
  };
}

export async function saveDoc(doc: ScanDoc): Promise<void> {
  const db = await open();
  const tx = db.transaction([DOCS, SUMMARIES], 'readwrite');
  tx.objectStore(DOCS).put(doc);
  tx.objectStore(SUMMARIES).put(summarize(doc));
  await done(tx);
}

export async function loadDoc(id: string): Promise<ScanDoc | undefined> {
  const db = await open();
  return request<ScanDoc | undefined>(db.transaction(DOCS).objectStore(DOCS).get(id));
}

export async function listDocs(): Promise<DocSummary[]> {
  const db = await open();
  const all = await request<DocSummary[]>(db.transaction(SUMMARIES).objectStore(SUMMARIES).getAll());
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteDoc(id: string): Promise<void> {
  const db = await open();
  const tx = db.transaction([DOCS, SUMMARIES], 'readwrite');
  tx.objectStore(DOCS).delete(id);
  tx.objectStore(SUMMARIES).delete(id);
  await done(tx);
}

export async function renameDoc(id: string, name: string): Promise<void> {
  const doc = await loadDoc(id);
  if (!doc) throw new Error('That document no longer exists');
  doc.name = name;
  doc.updatedAt = Date.now();
  await saveDoc(doc);
}

/** Asks the browser not to clear saved scans when the phone runs low on space. */
export async function askForPersistentStorage() {
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted())) {
      await navigator.storage.persist?.();
    }
  } catch {
    /* not supported; nothing to do */
  }
}

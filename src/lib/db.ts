// Saved documents live in IndexedDB: the browser's private storage for this
// site, on this device only. Nothing here is ever sent anywhere.
//
// When App lock is on, every document (pages, text, name, thumbnail, dates) is
// stored encrypted. See crypto.ts.
import { createKey, open as openSealed, pack, rewrapKey, seal, unlockKey, unpack, type Sealed, type WrappedKey } from './crypto';
import type { DocSummary, ScanDoc } from './types';

const DB_NAME = 'free-scanner';
const DB_VERSION = 2;
const DOCS = 'docs';
const SUMMARIES = 'summaries';
const SETTINGS = 'settings';
const LOCK_KEY = 'lock';

// An encrypted record. Plain records are the ScanDoc / DocSummary objects themselves.
interface EncryptedRecord {
  id: string;
  sealed: Sealed;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let dataKey: CryptoKey | null = null;

function openDb(): Promise<IDBDatabase> {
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
        if (!db.objectStoreNames.contains(SETTINGS)) db.createObjectStore(SETTINGS);
      };
      req.onsuccess = () => {
        const db = req.result;
        // If another tab upgrades or deletes the database, let it.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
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

const isEncrypted = (r: unknown): r is EncryptedRecord => !!r && typeof r === 'object' && 'sealed' in r;

// ---------- App lock ----------

export async function getLockConfig(): Promise<WrappedKey | undefined> {
  const db = await openDb();
  return request<WrappedKey | undefined>(db.transaction(SETTINGS).objectStore(SETTINGS).get(LOCK_KEY));
}

export async function isLockEnabled(): Promise<boolean> {
  return !!(await getLockConfig());
}

export function isUnlocked(): boolean {
  return dataKey !== null;
}

/** Forgets the key. Saved documents can't be read again until the passcode is entered. */
export function lock() {
  dataKey = null;
}

/** Returns false if the passcode is wrong. */
export async function unlock(passcode: string): Promise<boolean> {
  const cfg = await getLockConfig();
  if (!cfg) return true;
  const key = await unlockKey(cfg, passcode);
  if (!key) return false;
  dataKey = key;
  return true;
}

async function requireKey(): Promise<CryptoKey | null> {
  const cfg = await getLockConfig();
  if (!cfg) return null;
  if (!dataKey) throw new Error('The app is locked. Unlock it to continue.');
  return dataKey;
}

async function encodeRecord<T extends { id: string }>(value: T, key: CryptoKey | null): Promise<T | EncryptedRecord> {
  if (!key) return value;
  return { id: value.id, sealed: await seal(key, await pack(value)) };
}

async function decodeRecord<T>(rec: T | EncryptedRecord | undefined): Promise<T | undefined> {
  if (!rec) return undefined;
  if (!isEncrypted(rec)) return rec as T;
  if (!dataKey) throw new Error('The app is locked. Unlock it to continue.');
  return unpack<T>(await openSealed(dataKey, rec.sealed));
}

/** Turns on App lock and encrypts every saved document. */
export async function enableLock(passcode: string): Promise<void> {
  if (await isLockEnabled()) throw new Error('App lock is already on');
  await Promise.allSettled(saving.values());
  const { key, wrapped } = await createKey(passcode);
  const db = await openDb();
  // Save the lock first, so documents encrypted below can always be read back.
  const tx = db.transaction(SETTINGS, 'readwrite');
  tx.objectStore(SETTINGS).put(wrapped, LOCK_KEY);
  await done(tx);
  dataKey = key;
  await rewriteAll(key);
}

/** Turns off App lock and stores documents unencrypted again. */
export async function disableLock(passcode: string): Promise<boolean> {
  if (!(await unlock(passcode))) return false;
  await Promise.allSettled(saving.values());
  await rewriteAll(null);
  const db = await openDb();
  const tx = db.transaction(SETTINGS, 'readwrite');
  tx.objectStore(SETTINGS).delete(LOCK_KEY);
  await done(tx);
  dataKey = null;
  return true;
}

export async function changePasscode(oldPass: string, newPass: string): Promise<boolean> {
  const cfg = await getLockConfig();
  if (!cfg) return false;
  const next = await rewrapKey(cfg, oldPass, newPass);
  if (!next) return false;
  const db = await openDb();
  const tx = db.transaction(SETTINGS, 'readwrite');
  tx.objectStore(SETTINGS).put(next, LOCK_KEY);
  await done(tx);
  return true;
}

// Re-saves every document one at a time, encrypted with `key` (or plain if null).
// One at a time keeps memory low; each record says whether it's encrypted, so
// stopping halfway (battery died) never loses anything.
async function rewriteAll(key: CryptoKey | null) {
  const db = await openDb();
  const ids = (await request(db.transaction(DOCS).objectStore(DOCS).getAllKeys())) as string[];
  for (const id of ids) {
    const doc = await decodeRecord<ScanDoc>(await request(db.transaction(DOCS).objectStore(DOCS).get(id)));
    if (!doc) continue;
    const [d, s] = await Promise.all([encodeRecord(doc, key), encodeRecord(summarize(doc), key)]);
    const tx = db.transaction([DOCS, SUMMARIES], 'readwrite');
    tx.objectStore(DOCS).put(d);
    tx.objectStore(SUMMARIES).put(s);
    await done(tx);
  }
}

// ---------- Documents ----------

export const docBytes = (doc: ScanDoc) =>
  doc.pages.reduce((s, p) => s + p.source.size + p.output.size + p.thumb.size, 0);

export function summarize(doc: ScanDoc): DocSummary {
  return {
    id: doc.id,
    name: doc.name,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    pageCount: doc.pages.length,
    thumb: doc.pages[0]?.thumb ?? null,
    bytes: docBytes(doc),
  };
}

// Saves run one at a time. If newer versions of a document arrive while one is
// being written, only the latest is written next: during a long batch scan that
// saves rewriting (and encrypting) every page again for each new photo.
const waiting = new Map<string, { doc: ScanDoc; key: Promise<CryptoKey | null> }>();
const saving = new Map<string, Promise<void>>();

export function saveDoc(doc: ScanDoc): Promise<void> {
  // Take the key now, so a save asked for before the app locks still finishes.
  const key = requireKey();
  key.catch(() => {}); // reported by writeDoc
  waiting.set(doc.id, { doc, key });
  const running = saving.get(doc.id);
  if (running) return running;
  const run = (async () => {
    try {
      for (let d = waiting.get(doc.id); d; d = waiting.get(doc.id)) {
        waiting.delete(doc.id);
        await writeDoc(d.doc, await d.key);
      }
    } finally {
      waiting.delete(doc.id);
      saving.delete(doc.id);
    }
  })();
  saving.set(doc.id, run);
  return run;
}

async function writeDoc(doc: ScanDoc, key: CryptoKey | null): Promise<void> {
  const [d, s] = await Promise.all([encodeRecord(doc, key), encodeRecord(summarize(doc), key)]);
  const db = await openDb();
  const tx = db.transaction([DOCS, SUMMARIES], 'readwrite');
  tx.objectStore(DOCS).put(d);
  tx.objectStore(SUMMARIES).put(s);
  await done(tx);
}

export async function loadDoc(id: string): Promise<ScanDoc | undefined> {
  const db = await openDb();
  return decodeRecord<ScanDoc>(await request(db.transaction(DOCS).objectStore(DOCS).get(id)));
}

export async function listDocs(): Promise<DocSummary[]> {
  const db = await openDb();
  const all = await request<unknown[]>(db.transaction(SUMMARIES).objectStore(SUMMARIES).getAll());
  const out = (await Promise.all(all.map((r) => decodeRecord<DocSummary>(r as DocSummary)))) as DocSummary[];
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Works out the size of documents saved before sizes were kept. Returns true if any were filled in. */
export async function fillMissingSizes(docs: DocSummary[]): Promise<boolean> {
  let changed = false;
  for (const s of docs) {
    if (s.bytes !== undefined) continue;
    const key = await requireKey();
    const doc = await loadDoc(s.id);
    if (!doc || doc.updatedAt !== s.updatedAt || saving.has(s.id)) continue;
    const rec = await encodeRecord(summarize(doc), key);
    // Saved again, locked or deleted in the meantime? Leave it alone.
    if (saving.has(s.id) || (key && !dataKey)) continue;
    const tx = (await openDb()).transaction(SUMMARIES, 'readwrite');
    const store = tx.objectStore(SUMMARIES);
    const there = store.getKey(s.id);
    there.onsuccess = () => {
      if (there.result !== undefined) store.put(rec);
    };
    await done(tx);
    changed = true;
  }
  return changed;
}

export async function deleteDoc(id: string): Promise<void> {
  waiting.delete(id);
  await saving.get(id)?.catch(() => {});
  const db = await openDb();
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

/** Deletes every saved document, the lock and all settings from this device. */
export async function deleteEverything(): Promise<void> {
  waiting.clear();
  await Promise.allSettled(saving.values());
  dataKey = null;
  const db = await openDb().catch(() => null);
  db?.close();
  dbPromise = null;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('Could not delete saved data'));
    req.onblocked = () => resolve(); // finishes once other tabs close
  });
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    /* storage disabled */
  }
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

/** How much space saved scans use, if the browser can tell. */
export async function storageUsed(): Promise<number | null> {
  try {
    const e = await navigator.storage?.estimate?.();
    return e?.usage ?? null;
  } catch {
    return null;
  }
}

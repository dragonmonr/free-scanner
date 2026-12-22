import { useCallback, useEffect, useRef, useState } from 'react';
import { Busy, Toast, type ToastMsg } from './components/Status';
import { warmUp } from './lib/cvClient';
import {
  askForPersistentStorage,
  deleteDoc,
  deleteEverything,
  docBytes,
  fillMissingSizes,
  isLockEnabled,
  isUnlocked,
  listDocs,
  loadDoc,
  lock,
  renameDoc,
  saveDoc,
} from './lib/db';
import { longestSide, makeThumb, THUMB_SIZE, uid } from './lib/image';
import { formatBytes } from './lib/format';
import { openSystemCamera, scanWithSystemCamera } from './lib/systemCamera';
import { hiddenByPicker, PICKER_GRACE_SECONDS } from './lib/pickerGrace';
import { setSafeToUpdate } from './lib/updates';
import { compactPage, draftFromFile, draftFromPage, pageFromFile, renderDraft, type Draft } from './lib/pages';
import type { DocSummary, Page, PageText, ScanDoc } from './lib/types';
import AdjustScreen from './screens/AdjustScreen';
import CameraScreen from './screens/CameraScreen';
import BatchScreen from './screens/BatchScreen';
import CropScreen from './screens/CropScreen';
import DocumentScreen from './screens/DocumentScreen';
import ExportSheet from './screens/ExportSheet';
import HomeScreen from './screens/HomeScreen';
import LockScreen from './screens/LockScreen';
import OcrScreen from './screens/OcrScreen';
import PageViewer from './screens/PageViewer';
import SecurityScreen, { autoLockSeconds } from './screens/SecurityScreen';

type View =
  | { name: 'home' }
  | { name: 'camera'; batch?: boolean }
  | { name: 'batch' }
  | { name: 'crop'; draft: Draft }
  | { name: 'adjust'; draft: Draft }
  | { name: 'document' }
  | { name: 'page'; index: number }
  | { name: 'ocr' }
  | { name: 'security' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// e.g. "Scan 21 Dec 2026 18.44" – works as a file name on every phone.
function defaultName(ts: number) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `Scan ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${hh}.${mm}`;
}

function newDoc(): ScanDoc {
  const now = Date.now();
  return { id: uid(), name: defaultName(now), createdAt: now, updatedAt: now, pages: [], text: '' };
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

export default function App() {
  const [view, setView] = useState<View>({ name: 'home' });
  const [doc, setDoc] = useState<ScanDoc | null>(null);
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [libError, setLibError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMsg | null>(null);

  const say = useCallback((text: string, error = false) => setToast({ id: Date.now(), text, error }), []);
  // null while we check whether App lock is on
  const [lockOn, setLockOn] = useState<boolean | null>(null);
  const [locked, setLocked] = useState(false);

  const sizing = useRef(false);
  const refreshLibrary = useCallback(async () => {
    try {
      const found = await listDocs();
      setDocs(found);
      setLibError(null);
      // Documents from older versions have no size yet. Work it out quietly.
      if (found.some((d) => d.bytes === undefined) && !sizing.current) {
        sizing.current = true;
        fillMissingSizes(found)
          .then(async (any) => any && !lockedRef.current && setDocs(await listDocs()))
          .catch(() => undefined)
          .finally(() => (sizing.current = false));
      }
    } catch (e) {
      setDocs([]);
      setLibError(errorText(e, "Couldn't open your saved documents."));
    }
  }, []);

  useEffect(() => {
    isLockEnabled()
      .then((on) => {
        setLockOn(on);
        if (on && !isUnlocked()) setLocked(true);
        else refreshLibrary();
      })
      .catch((e) => {
        setLockOn(false);
        setLibError(errorText(e, "Couldn't open your saved documents."));
        setDocs([]);
      });
    // Load the scanner engine in the background so the first scan is quick.
    warmUp().catch(() =>
      say("The scanner engine didn't load. Check your internet connection and reload the page.", true),
    );
  }, [refreshLibrary, say]);

  // ---------- Saving ----------
  const docRef = useRef<ScanDoc | null>(null);
  docRef.current = doc;

  const commit = useCallback(
    async (next: ScanDoc) => {
      next = { ...next, updatedAt: Date.now() };
      docRef.current = next;
      setDoc(next);
      try {
        await saveDoc(next);
        askForPersistentStorage();
        refreshLibrary();
      } catch (e) {
        say(errorText(e, "Couldn't save the document on this device."), true);
      }
    },
    [refreshLibrary, say],
  );

  // ---------- Navigation (also handles the phone's Back button) ----------
  const viewRef = useRef(view);
  viewRef.current = view;
  const pushedRef = useRef(false);
  const ignorePopRef = useRef(false);

  const parentOf = useCallback((v: View): View => {
    switch (v.name) {
      case 'camera':
        return docRef.current?.pages.length ? { name: 'document' } : { name: 'home' };
      case 'crop':
        if (v.draft.pageId || scanWithSystemCamera()) {
          return docRef.current?.pages.length ? { name: 'document' } : { name: 'home' };
        }
        return { name: 'camera' };
      case 'adjust':
        return { name: 'crop', draft: v.draft };
      case 'security':
        return { name: 'home' };
      case 'ocr':
      case 'page':
        return { name: 'document' };
      case 'batch':
        return docRef.current?.pages.length ? { name: 'document' } : { name: 'home' };
      default:
        return { name: 'home' };
    }
  }, []);

  const go = useCallback((v: View) => {
    if (v.name !== 'home' && !pushedRef.current) {
      history.pushState({ app: true }, '');
      pushedRef.current = true;
    }
    if (v.name === 'home' && pushedRef.current) {
      pushedRef.current = false;
      ignorePopRef.current = true;
      history.back();
    }
    if (v.name === 'home') setDoc(null);
    setView(v);
  }, []);

  const back = useCallback(() => go(parentOf(viewRef.current)), [go, parentOf]);

  useEffect(() => {
    const onPop = () => {
      if (ignorePopRef.current) {
        ignorePopRef.current = false;
        return;
      }
      pushedRef.current = false;
      if (exportingRef.current) {
        setExporting(false);
        history.pushState({ app: true }, '');
        pushedRef.current = true;
        return;
      }
      const target = parentOf(viewRef.current);
      if (target.name !== 'home') {
        history.pushState({ app: true }, '');
        pushedRef.current = true;
      } else {
        setDoc(null);
      }
      setView(target);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [parentOf]);

  const exportingRef = useRef(exporting);
  exportingRef.current = exporting;

  // ---------- App lock ----------
  const batchChain = useRef<Promise<void>>(Promise.resolve());
  const batchSave = useRef<Promise<void>>(Promise.resolve());
  const batchPending = useRef(0);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const lockNow = useCallback(() => {
    lockedRef.current = true;
    // Batch photos still being worked on are saved (encrypted) first. The lock
    // screen is already up by then; the key goes as soon as they're done.
    if (batchPending.current > 0) {
      batchChain.current
        .then(() => batchSave.current)
        .finally(() => {
          if (!lockedRef.current) return;
          lock();
          setDoc(null);
          setDocs(null);
        });
    } else {
      lock();
    }
    setExporting(false);
    setDoc(null);
    setDocs(null);
    setBusy(null);
    go({ name: 'home' });
    setLocked(true);
  }, [go]);

  const lockOnRef = useRef(lockOn);
  lockOnRef.current = lockOn;
  useEffect(() => {
    let hiddenAt = 0;
    let limit = 0;
    const onVis = () => {
      if (!lockOnRef.current) {
        document.body.classList.remove('concealed');
        return;
      }
      if (document.hidden) {
        document.body.classList.add('concealed');
        hiddenAt = Date.now();
        const picking = hiddenByPicker();
        limit = picking ? Math.max(autoLockSeconds(), PICKER_GRACE_SECONDS) : autoLockSeconds();
        if (limit === 0) lockNow();
      } else {
        document.body.classList.remove('concealed');
        if (hiddenAt && Date.now() - hiddenAt >= limit * 1000) lockNow();
        hiddenAt = 0;
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [lockNow]);

  async function eraseEverything() {
    setBusy('Deleting your data…');
    try {
      await deleteEverything();
      setDoc(null);
      setLockOn(false);
      setLocked(false);
      go({ name: 'home' });
      await refreshLibrary();
      say('All your data was deleted from this device');
    } catch (e) {
      say(errorText(e, "Couldn't delete everything. Try clearing this site's data in your browser settings."), true);
    } finally {
      setBusy(null);
    }
  }

  // ---------- Adding pages ----------
  // Scan: the in-app camera, or on iPhone/iPad the device's own camera,
  // which takes a proper full-size photo in one step.
  function startScan() {
    if (scanWithSystemCamera()) openSystemCamera((f) => openPhoto(f));
    else go({ name: 'camera' });
  }

  // ---------- Batch scanning: many pages in a row ----------
  // Photos are cropped and cleaned up automatically, one after another in the
  // background, while the person keeps taking pictures.
  const [batch, setBatch] = useState({ pending: 0, added: 0, failed: 0 });
  const batchDocRef = useRef<ScanDoc | null>(null);
  const batchFailed = useRef(0);

  function startBatch() {
    batchDocRef.current = docRef.current ?? newDoc();
    batchFailed.current = 0;
    setBatch({ pending: 0, added: 0, failed: 0 });
    if (scanWithSystemCamera()) {
      go({ name: 'batch' });
      openSystemCamera(addBatchPhoto);
    } else {
      go({ name: 'camera', batch: true });
    }
  }

  function addBatchPhoto(file: Blob) {
    batchPending.current++;
    setBatch((b) => ({ ...b, pending: b.pending + 1 }));
    batchChain.current = batchChain.current.then(async () => {
      try {
        const page = await pageFromFile(file);
        const mine = batchDocRef.current!;
        const cur = docRef.current && docRef.current.id === mine.id ? docRef.current : mine;
        const next = { ...cur, pages: [...cur.pages, page] };
        batchDocRef.current = next;
        // Saved in the background so the next photo can start straight away.
        batchSave.current = commit(next);
        // Left the batch already (e.g. back to the library): don't keep it open.
        if (viewRef.current.name === 'home') setDoc(null);
        setBatch((b) => ({ ...b, pending: b.pending - 1, added: b.added + 1 }));
      } catch {
        batchFailed.current++;
        setBatch((b) => ({ ...b, pending: b.pending - 1, failed: b.failed + 1 }));
      } finally {
        batchPending.current--;
      }
    });
  }

  async function finishBatch() {
    setBusy('Finishing your pages…');
    await batchChain.current;
    await batchSave.current;
    setBusy(null);
    const d = batchDocRef.current;
    const failed = batchFailed.current;
    if (d && d.pages.length) {
      setDoc(d);
      go({ name: 'document' });
    } else {
      go({ name: 'home' });
    }
    if (failed) say(`${failed} photo${failed === 1 ? '' : 's'} couldn't be added.`, true);
  }

  async function openPhoto(file: Blob) {
    setBusy('Finding the page…');
    try {
      const draft = await draftFromFile(file);
      go({ name: 'crop', draft });
    } catch (e) {
      say(errorText(e, "Couldn't open that photo."), true);
    } finally {
      setBusy(null);
    }
  }

  async function importFiles(files: File[]) {
    if (files.length === 1) return openPhoto(files[0]);
    const base = docRef.current ?? newDoc();
    const pages: Page[] = [];
    let failed = 0;
    for (let i = 0; i < files.length; i++) {
      setBusy(`Scanning photo ${i + 1} of ${files.length}…`);
      try {
        pages.push(await pageFromFile(files[i]));
      } catch {
        failed++;
      }
    }
    setBusy(null);
    if (pages.length) {
      await commit({ ...base, pages: [...base.pages, ...pages] });
      go({ name: 'document' });
    }
    if (failed) say(`${failed} photo${failed === 1 ? '' : 's'} couldn't be opened.`, true);
    else say(`Added ${pages.length} pages. Tap a page to see it up close.`);
  }

  async function finishPage(draft: Draft, edit: Draft['edit']) {
    setBusy('Saving page…');
    try {
      const page = await renderDraft({ ...draft, edit });
      const base = docRef.current ?? newDoc();
      const pages = draft.pageId
        ? base.pages.map((p) => (p.id === page.id ? page : p))
        : [...base.pages, page];
      await commit({ ...base, pages });
      go({ name: 'document' });
    } catch (e) {
      say(errorText(e, "Couldn't finish that page."), true);
    } finally {
      setBusy(null);
    }
  }

  // ---------- Library ----------
  async function openDoc(id: string) {
    try {
      const d = await loadDoc(id);
      if (!d) {
        say('That document no longer exists.', true);
        refreshLibrary();
        return;
      }
      setDoc(d);
      go({ name: 'document' });
      upgradeThumbs(d);
    } catch (e) {
      say(errorText(e, "Couldn't open that document."), true);
    }
  }

  // Pages saved by older versions have small thumbnails that look soft on
  // phone screens. Remake them from the full page, quietly, once.
  async function upgradeThumbs(d: ScanDoc) {
    const fresh = new Map<string, Blob>();
    for (const page of d.pages) {
      if ((await longestSide(page.thumb)) >= THUMB_SIZE * 0.9) continue;
      try {
        fresh.set(page.id, await makeThumb(page.output));
      } catch {
        /* keep the old one */
      }
    }
    const cur = docRef.current;
    if (!fresh.size || !cur || cur.id !== d.id) return;
    commit({ ...cur, pages: cur.pages.map((pg) => (fresh.has(pg.id) ? { ...pg, thumb: fresh.get(pg.id)! } : pg)) });
  }

  async function removeDoc(id: string) {
    try {
      await deleteDoc(id);
      say('Document deleted');
    } catch (e) {
      say(errorText(e, "Couldn't delete that document."), true);
    }
    refreshLibrary();
  }

  async function rename(id: string, name: string) {
    try {
      await renameDoc(id, name);
    } catch (e) {
      say(errorText(e, "Couldn't rename that document."), true);
    }
    refreshLibrary();
  }

  // ---------- Page actions ----------
  function movePage(from: number, to: number) {
    const d = docRef.current;
    if (!d || to < 0 || to >= d.pages.length) return;
    const pages = [...d.pages];
    const [p] = pages.splice(from, 1);
    pages.splice(to, 0, p);
    commit({ ...d, pages });
  }

  async function deletePage(i: number) {
    const d = docRef.current;
    if (!d) return;
    if (d.pages.length === 1) {
      await removeDoc(d.id);
      go({ name: 'home' });
      return;
    }
    commit({ ...d, pages: d.pages.filter((_, j) => j !== i) });
    say(`Page ${i + 1} deleted`);
  }

  const onTextChange = useCallback(
    (text: string, words?: PageText[]) => {
      const d = docRef.current;
      if (!d) return;
      const pages = words?.length === d.pages.length ? d.pages.map((p, i) => ({ ...p, words: words[i] })) : d.pages;
      if (words || d.text !== text) commit({ ...d, text, pages });
    },
    [commit],
  );

  // Words read while exporting, kept so the next export is quick.
  const onWords = useCallback(
    (words: Map<string, PageText>) => {
      const d = docRef.current;
      if (d) commit({ ...d, pages: d.pages.map((p) => (words.has(p.id) ? { ...p, words: words.get(p.id) } : p)) });
    },
    [commit],
  );

  async function compactDoc() {
    const d = docRef.current;
    if (!d) return;
    const before = docBytes(d);
    try {
      const pages: Page[] = [];
      for (let i = 0; i < d.pages.length; i++) {
        setBusy(`Compressing page ${i + 1} of ${d.pages.length}…`);
        pages.push(await compactPage(d.pages[i]));
      }
      if (docRef.current?.id !== d.id) return; // locked meanwhile
      const saved = before - docBytes({ ...d, pages });
      if (saved <= 0) return say('This document is already as small as it gets.');
      await commit({ ...d, pages });
      say(`Freed ${formatBytes(saved)}. The document now uses ${formatBytes(before - saved)}.`);
    } catch (e) {
      say(errorText(e, "Couldn't compress that document."), true);
    } finally {
      setBusy(null);
    }
  }

  // A new version is switched in only on the home screen, with nothing in progress.
  useEffect(() => {
    setSafeToUpdate(view.name === 'home' && !busy && !exporting);
  }, [view.name, busy, exporting]);

  const pageCount = doc?.pages.length ?? 0;
  const editing = (view.name === 'crop' || view.name === 'adjust') && !!view.draft.pageId;

  return (
    <div className="app">
      {view.name === 'home' && (
        <HomeScreen
          docs={docs}
          error={libError}
          onScan={startScan}
          onBatchScan={startBatch}
          onImport={importFiles}
          onOpen={openDoc}
          onRename={rename}
          onDelete={removeDoc}
          onSecurity={() => go({ name: 'security' })}
          lockOn={!!lockOn}
          onLockNow={lockNow}
        />
      )}

      {view.name === 'camera' && (
        <CameraScreen
          key={view.batch ? 'batch' : 'single'}
          pageCount={pageCount}
          onClose={view.batch ? finishBatch : back}
          onPhoto={openPhoto}
          onFiles={importFiles}
          batch={!!view.batch}
          onBatchChange={(on) => {
            if (on) {
              batchDocRef.current = docRef.current ?? newDoc();
              batchFailed.current = 0;
              setBatch({ pending: 0, added: 0, failed: 0 });
            }
            setView({ name: 'camera', batch: on });
          }}
          onBatchPhoto={addBatchPhoto}
          batchAdded={batch.added}
          batchPending={batch.pending}
          lastThumb={batch.added ? (doc?.pages[doc.pages.length - 1]?.thumb ?? null) : null}
          onBatchDone={finishBatch}
        />
      )}

      {view.name === 'batch' && (
        <BatchScreen
          pages={doc?.pages ?? []}
          added={batch.added}
          pending={batch.pending}
          failed={batch.failed}
          onNext={() => openSystemCamera(addBatchPhoto)}
          onDone={finishBatch}
        />
      )}

      {view.name === 'crop' && (
        <CropScreen
          key={view.draft.source.size + ':' + (view.draft.pageId ?? 'new')}
          draft={view.draft}
          onBack={back}
          onRetake={editing || !scanWithSystemCamera() ? undefined : startScan}
          backLabel={editing ? 'Cancel' : 'Retake'}
          onNext={(corners) => {
            const draft = { ...view.draft, edit: { ...view.draft.edit, corners } };
            go({ name: 'adjust', draft });
          }}
        />
      )}

      {view.name === 'adjust' && (
        <AdjustScreen
          draft={view.draft}
          onBack={back}
          doneLabel={editing ? 'Save page' : pageCount ? `Add as page ${pageCount + 1}` : 'Done'}
          onDone={(edit) => finishPage(view.draft, edit)}
          onEditChange={(edit) => {
            // Remember filter choices if the user goes back to cropping.
            view.draft.edit = { ...edit, corners: view.draft.edit.corners };
          }}
        />
      )}

      {view.name === 'document' && doc && (
        <DocumentScreen
          doc={doc}
          onBack={() => go({ name: 'home' })}
          onRename={(name) => commit({ ...doc, name })}
          onAddScan={startScan}
          onAddBatch={startBatch}
          onAddFiles={importFiles}
          onViewPage={(i) => go({ name: 'page', index: i })}
          onMovePage={movePage}
          onDeletePage={deletePage}
          onOcr={() => go({ name: 'ocr' })}
          onExport={() => setExporting(true)}
          onCompact={compactDoc}
        />
      )}

      {view.name === 'page' && doc && (
        <PageViewer
          doc={doc}
          index={view.index}
          onIndex={(i) => setView({ name: 'page', index: i })}
          onClose={back}
          onEdit={(i) => go({ name: 'crop', draft: draftFromPage(doc.pages[i]) })}
          onDelete={async (i) => {
            const left = doc.pages.length - 1;
            await deletePage(i);
            if (left > 0) setView({ name: 'page', index: Math.min(i, left - 1) });
          }}
        />
      )}

      {view.name === 'ocr' && doc && <OcrScreen doc={doc} onBack={back} onTextChange={onTextChange} say={say} />}

      {exporting && doc && <ExportSheet doc={doc} onClose={() => setExporting(false)} onWords={onWords} say={say} />}

      {view.name === 'security' && (
        <SecurityScreen
          lockOn={!!lockOn}
          onBack={back}
          onLockChanged={(on) => {
            setLockOn(on);
            refreshLibrary();
          }}
          onEraseAll={eraseEverything}
          say={say}
        />
      )}

      {locked && (
        <LockScreen
          onUnlocked={() => {
            setLocked(false);
            refreshLibrary();
          }}
          onErase={eraseEverything}
        />
      )}

      {busy && <Busy label={busy} />}
      {toast && <Toast key={toast.id} msg={toast} onDone={() => setToast(null)} />}
    </div>
  );
}

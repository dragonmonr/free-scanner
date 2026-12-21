import { useCallback, useEffect, useState } from 'react';
import { useObjectUrl } from './lib/useObjectUrl';
import { APP_NAME } from './config';
import { Busy, Toast, type ToastMsg } from './components/Status';
import { IconBack, IconScan } from './components/Icons';
import CameraScreen from './screens/CameraScreen';
import CropScreen from './screens/CropScreen';
import { warmUp } from './lib/cvClient';
import { draftFromFile, renderDraft, type Draft } from './lib/pages';
import type { Page } from './lib/types';

type View = { name: 'home' } | { name: 'camera' } | { name: 'crop'; draft: Draft } | { name: 'result'; page: Page };

export default function App() {
  const [view, setView] = useState<View>({ name: 'home' });
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMsg | null>(null);

  const say = useCallback((text: string, error = false) => setToast({ id: Date.now(), text, error }), []);

  useEffect(() => {
    warmUp().catch(() => say("The scanner engine didn't load. Check your connection and reload.", true));
  }, [say]);

  async function openPhoto(file: Blob) {
    setBusy('Finding the page…');
    try {
      const draft = await draftFromFile(file);
      setView({ name: 'crop', draft });
    } catch (e) {
      say(e instanceof Error ? e.message : 'Could not open that photo', true);
    } finally {
      setBusy(null);
    }
  }

  async function finishCrop(draft: Draft, corners: Draft['edit']['corners']) {
    setBusy('Straightening the page…');
    try {
      const page = await renderDraft({ ...draft, edit: { ...draft.edit, corners, filter: 'original' } });
      setView({ name: 'result', page });
    } catch (e) {
      say(e instanceof Error ? e.message : 'Something went wrong', true);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="app">
      {view.name === 'home' && (
        <div className="home">
          <div className="topbar">
            <div className="brand">
              <img src="/icons/icon.svg" alt="" />
              <h1>{APP_NAME}</h1>
            </div>
          </div>
          <div className="home-scroll" />
          <div className="scan-dock">
            <button className="scan-big" onClick={() => setView({ name: 'camera' })}>
              <IconScan /> Scan
            </button>
          </div>
        </div>
      )}

      {view.name === 'camera' && (
        <CameraScreen
          pageCount={0}
          onClose={() => setView({ name: 'home' })}
          onPhoto={openPhoto}
          onFiles={(files) => openPhoto(files[0])}
        />
      )}

      {view.name === 'crop' && (
        <CropScreen
          draft={view.draft}
          onBack={() => setView({ name: 'camera' })}
          onNext={(c) => finishCrop(view.draft, c)}
        />
      )}

      {view.name === 'result' && <Result page={view.page} onBack={() => setView({ name: 'home' })} />}

      {busy && <Busy label={busy} />}
      {toast && <Toast msg={toast} onDone={() => setToast(null)} />}
    </div>
  );
}

function Result({ page, onBack }: { page: Page; onBack: () => void }) {
  const url = useObjectUrl(page.output);
  return (
    <div className="editor">
      <div className="topbar">
        <button className="icon-btn light" onClick={onBack} aria-label="Back">
          <IconBack />
        </button>
        <h1>Result</h1>
      </div>
      <div className="editor-stage">
        <img className="preview-img" src={url} alt="Flattened page" />
      </div>
    </div>
  );
}

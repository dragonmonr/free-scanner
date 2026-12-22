import { useEffect, useState } from 'react';
import { IconBack, IconTrash } from '../components/Icons';
import { ConfirmSheet, Sheet } from '../components/Sheet';
import { cryptoAvailable } from '../lib/crypto';
import { changePasscode, disableLock, enableLock, storageUsed } from '../lib/db';

export const AUTO_LOCK_KEY = 'auto-lock-seconds';

export function autoLockSeconds(): number {
  const v = Number(localStorage.getItem(AUTO_LOCK_KEY));
  return [0, 60, 300].includes(v) ? v : 0;
}

interface Props {
  lockOn: boolean;
  onBack: () => void;
  onLockChanged: (on: boolean) => void;
  onEraseAll: () => void;
  say: (text: string, error?: boolean) => void;
}

type PassMode = 'enable' | 'change' | 'disable';

function formatBytes(n: number) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export default function SecurityScreen({ lockOn, onBack, onLockChanged, onEraseAll, say }: Props) {
  const [mode, setMode] = useState<PassMode | null>(null);
  const [erasing, setErasing] = useState(false);
  const [autoLock, setAutoLock] = useState(autoLockSeconds);
  const [used, setUsed] = useState<number | null>(null);
  const canEncrypt = cryptoAvailable();

  useEffect(() => {
    storageUsed().then(setUsed);
  }, []);

  function pickAutoLock(s: number) {
    localStorage.setItem(AUTO_LOCK_KEY, String(s));
    setAutoLock(s);
  }

  return (
    <div className="doc-screen">
      <div className="topbar">
        <button className="icon-btn" onClick={onBack} aria-label="Back">
          <IconBack />
        </button>
        <h1>Privacy &amp; security</h1>
      </div>

      <div className="settings">
        <section className="card">
          <h2>Where your scans are kept</h2>
          <ul className="facts">
            <li>Photos, pages and text are processed on this phone. They are never uploaded.</li>
            <li>
              Saved documents stay in this browser’s private storage for this site, on this device only. Other websites
              and apps can’t read it.
            </li>
            <li>
              The site blocks itself from sending data anywhere else, and has no ads, analytics or trackers.
            </li>
            <li>Location and camera details are removed from photos when they’re added.</li>
            {used !== null && <li>Space used on this device: {formatBytes(used)}.</li>}
          </ul>
        </section>

        <section className="card">
          <h2>App lock</h2>
          {!canEncrypt ? (
            <p className="hint">App lock needs a secure (https://) connection. Open the app from its https address.</p>
          ) : lockOn ? (
            <>
              <p className="hint">
                On. Your saved scans are encrypted, and the app asks for your passcode when you open it.
              </p>
              <span className="label" style={{ marginTop: 12 }}>
                Lock when I leave the app
              </span>
              <div className="segmented" role="radiogroup" aria-label="Auto-lock">
                {[
                  [0, 'Right away'],
                  [60, 'After 1 min'],
                  [300, 'After 5 min'],
                ].map(([s, label]) => (
                  <button
                    key={s}
                    role="radio"
                    aria-checked={autoLock === s}
                    className={autoLock === s ? 'on' : ''}
                    onClick={() => pickAutoLock(s as number)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="row-buttons">
                <button className="btn" onClick={() => setMode('change')}>
                  Change passcode
                </button>
                <button className="btn" onClick={() => setMode('disable')}>
                  Turn off
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="hint">
                Off. Anyone who can unlock your phone can open this app and see your scans. Turn this on to encrypt
                them with a passcode.
              </p>
              <button className="btn primary block" style={{ marginTop: 12 }} onClick={() => setMode('enable')}>
                Turn on app lock
              </button>
            </>
          )}
        </section>

        <section className="card">
          <h2>Good to know</h2>
          <ul className="facts">
            <li>
              Files you <b>download</b> or <b>share</b> leave this app: they go to your Downloads folder or the app you
              shared to. Delete them there when you’re done.
            </li>
            <li>Text you <b>copy</b> stays on your clipboard until you copy something else.</li>
            <li>Uninstalling the app or clearing this site’s data in your browser deletes your scans.</li>
          </ul>
        </section>

        <section className="card danger-zone">
          <h2>Delete everything</h2>
          <p className="hint">Removes every saved document, your app lock and your settings from this device.</p>
          <button className="btn danger block" style={{ marginTop: 12 }} onClick={() => setErasing(true)}>
            <IconTrash /> Delete all my data
          </button>
        </section>

        <p className="app-version">Version {__APP_VERSION__}</p>
      </div>

      {mode && (
        <PasscodeSheet
          mode={mode}
          onClose={() => setMode(null)}
          onDone={async (current, next) => {
            if (mode === 'enable') {
              await enableLock(next);
              onLockChanged(true);
              say('App lock is on. Your scans are encrypted.');
              return true;
            }
            if (mode === 'change') {
              const ok = await changePasscode(current, next);
              if (ok) say('Passcode changed');
              return ok;
            }
            const ok = await disableLock(current);
            if (ok) {
              onLockChanged(false);
              say('App lock is off');
            }
            return ok;
          }}
        />
      )}

      {erasing && (
        <ConfirmSheet
          title="Delete all your data?"
          message="Every saved document, your app lock and your settings will be removed from this device. This can't be undone."
          confirmLabel="Delete everything"
          onClose={() => setErasing(false)}
          onConfirm={() => {
            setErasing(false);
            onEraseAll();
          }}
        />
      )}
    </div>
  );
}

const MIN_DIGITS = 6;

function PasscodeSheet({
  mode,
  onClose,
  onDone,
}: {
  mode: PassMode;
  onClose: () => void;
  onDone: (current: string, next: string) => Promise<boolean>;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsCurrent = mode !== 'enable';
  const needsNew = mode !== 'disable';
  const digits = (v: string) => v.replace(/\D/g, '').slice(0, 12);

  const title = mode === 'enable' ? 'Set a passcode' : mode === 'change' ? 'Change passcode' : 'Turn off app lock';

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    setError(null);
    if (needsNew && next.length < MIN_DIGITS) return setError(`Use at least ${MIN_DIGITS} digits.`);
    if (needsNew && next !== again) return setError("The two passcodes don't match.");
    if (needsNew && /^(\d)\1+$/.test(next)) return setError('Pick something harder to guess than one repeated digit.');
    if (needsNew && '01234567890123456789'.includes(next)) return setError('Pick something harder to guess than a run like 123456.');
    setBusy(true);
    try {
      if (await onDone(current, next)) onClose();
      else setError('That passcode is wrong.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      title={title}
      onClose={busy ? () => undefined : onClose}
      actions={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => submit()} disabled={busy}>
            {busy ? (mode === 'change' ? 'Saving…' : 'Working…') : mode === 'disable' ? 'Turn off' : 'Save'}
          </button>
        </>
      }
    >
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {needsCurrent && (
          <div>
            <label className="label" htmlFor="pc-current">
              Current passcode
            </label>
            <input id="pc-current" className="field" type="password" inputMode="numeric" autoComplete="off" value={current} onChange={(e) => setCurrent(digits(e.target.value))} disabled={busy} />
          </div>
        )}
        {needsNew && (
          <>
            <div>
              <label className="label" htmlFor="pc-new">
                New passcode ({MIN_DIGITS}–12 digits)
              </label>
              <input id="pc-new" className="field" type="password" inputMode="numeric" autoComplete="new-password" value={next} onChange={(e) => setNext(digits(e.target.value))} disabled={busy} />
            </div>
            <div>
              <label className="label" htmlFor="pc-again">
                Type it again
              </label>
              <input id="pc-again" className="field" type="password" inputMode="numeric" autoComplete="new-password" value={again} onChange={(e) => setAgain(digits(e.target.value))} disabled={busy} />
            </div>
          </>
        )}
        {mode === 'enable' && (
          <p className="hint">
            <b>Don’t lose it.</b> Your scans are encrypted with this passcode. If you forget it, nobody can recover them.
          </p>
        )}
        {mode === 'disable' && <p className="hint">Your scans will be stored unencrypted on this device again.</p>}
        {error && (
          <p className="lock-error" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}
        <button type="submit" hidden />
      </form>
    </Sheet>
  );
}

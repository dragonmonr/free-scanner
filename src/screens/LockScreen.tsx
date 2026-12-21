import { useEffect, useRef, useState } from 'react';
import { ConfirmSheet } from '../components/Sheet';
import { APP_NAME } from '../config';
import { unlock } from '../lib/db';

interface Props {
  onUnlocked: () => void;
  onErase: () => void;
}

// After 5 wrong tries, wait 30 s, then 1 min, 2 min… (doubling, max 15 min).
const ATTEMPTS_KEY = 'lock-attempts';
const FREE_TRIES = 5;

function readAttempts(): { count: number; until: number } {
  try {
    const v = JSON.parse(localStorage.getItem(ATTEMPTS_KEY) || '{}');
    return { count: Number(v.count) || 0, until: Number(v.until) || 0 };
  } catch {
    return { count: 0, until: 0 };
  }
}

function writeAttempts(v: { count: number; until: number }) {
  localStorage.setItem(ATTEMPTS_KEY, JSON.stringify(v));
}

export default function LockScreen({ onUnlocked, onErase }: Props) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [forgot, setForgot] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const attempts = readAttempts();
  const waitMs = Math.max(0, attempts.until - now);

  useEffect(() => {
    if (!waitMs) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [waitMs]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!code || checking || waitMs) return;
    setChecking(true);
    setError(null);
    try {
      if (await unlock(code)) {
        writeAttempts({ count: 0, until: 0 });
        setCode('');
        onUnlocked();
        return;
      }
      const count = attempts.count + 1;
      const over = count - FREE_TRIES;
      const until = over >= 0 ? Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** over) : 0;
      writeAttempts({ count, until });
      setNow(Date.now());
      setCode('');
      setError(
        over >= 0 ? 'Wrong passcode. Too many tries, so please wait before trying again.' : 'Wrong passcode. Try again.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't unlock");
    } finally {
      setChecking(false);
      inputRef.current?.focus();
    }
  }

  const secs = Math.ceil(waitMs / 1000);

  return (
    <div className="lock">
      <form className="lock-card" onSubmit={submit}>
        <img src="/icons/icon.svg" alt="" width={64} height={64} style={{ borderRadius: 16 }} />
        <h1>{APP_NAME} is locked</h1>
        <p className="hint">Enter your passcode to open your scans.</p>
        <input
          ref={inputRef}
          className="field lock-input"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          aria-label="Passcode"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 12))}
          disabled={checking || waitMs > 0}
        />
        {error && (
          <p className="lock-error" role="alert">
            {error}
          </p>
        )}
        {waitMs > 0 && <p className="hint">Try again in {secs >= 60 ? `${Math.ceil(secs / 60)} min` : `${secs} s`}.</p>}
        <button className="btn primary block" disabled={!code || checking || waitMs > 0}>
          {checking ? 'Checking…' : 'Unlock'}
        </button>
        <button type="button" className="btn ghost block" onClick={() => setForgot(true)}>
          Forgot passcode?
        </button>
      </form>

      {forgot && (
        <ConfirmSheet
          title="Forgot your passcode?"
          message="Your scans are encrypted with your passcode, so nobody can open them without it, including us. The only way back in is to erase everything saved in this app on this device and start fresh."
          confirmLabel="Erase everything"
          onClose={() => setForgot(false)}
          onConfirm={() => {
            setForgot(false);
            onErase();
          }}
        />
      )}
    </div>
  );
}

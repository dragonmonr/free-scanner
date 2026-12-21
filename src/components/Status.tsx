import { useEffect } from 'react';

export function Busy({ label }: { label: string }) {
  return (
    <div className="busy" role="alertdialog" aria-live="assertive" aria-busy="true">
      <div className="busy-card">
        <div className="spinner" />
        <div>{label}</div>
      </div>
    </div>
  );
}

export interface ToastMsg {
  id: number;
  text: string;
  error?: boolean;
}

export function Toast({ msg, onDone }: { msg: ToastMsg; onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, msg.error ? 5000 : 2600);
    return () => clearTimeout(t);
  }, [msg, onDone]);
  return (
    <div className={`toast${msg.error ? ' error' : ''}`} role={msg.error ? 'alert' : 'status'}>
      {msg.text}
    </div>
  );
}

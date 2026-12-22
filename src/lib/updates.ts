// Keeps the installed app up to date. A Home Screen app on iPhone can stay
// open for days, so we look for a new version whenever it comes back to the
// front. A new version takes over in the background straight away, and the
// screen reloads into it only on the home screen (never in the middle of a
// scan).

let ready = false;
let safe = false;

function maybeReload() {
  if (ready && safe) {
    ready = false;
    window.location.reload();
  }
}

export function startUpdates() {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  // A page that already had a worker is being switched to a new version;
  // a first visit just gets its first worker and needs no reload.
  const hadWorker = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadWorker) return;
    ready = true;
    maybeReload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((reg) => {
        const check = () => {
          if (!document.hidden && navigator.onLine) reg.update().catch(() => undefined);
        };
        document.addEventListener('visibilitychange', check);
        setInterval(check, 20 * 60 * 1000);
      })
      .catch(() => undefined);
  });
}

/** The app tells us when it's on a screen where reloading loses nothing. */
export function setSafeToUpdate(value: boolean) {
  safe = value;
  maybeReload();
}

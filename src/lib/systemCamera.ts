// On phones and tablets whose browser can't take a full-resolution photo from
// inside the page (Safari on iPhone and iPad), the in-app camera would only be
// an extra step. There, Scan opens the device's own camera straight away.

const hasStillCapture = typeof (window as unknown as { ImageCapture?: unknown }).ImageCapture === 'function';
const isTouchDevice = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;

// Some Android phones have the feature but refuse to use it. Once that has
// happened on this device, Scan goes straight to the camera app from then on.
const FAILED_KEY = 'still-photo-failed';

function stillFailedBefore() {
  try {
    return localStorage.getItem(FAILED_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberStillPhotoFailed() {
  try {
    localStorage.setItem(FAILED_KEY, '1');
  } catch {
    /* private mode: just ask again next time */
  }
}

/** True when Scan should go straight to the device's own camera app. */
export function scanWithSystemCamera(): boolean {
  return isTouchDevice && (!hasStillCapture || stillFailedBefore());
}

let input: HTMLInputElement | null = null;
let handler: ((file: File) => void) | null = null;

/**
 * Opens the device's camera. Must be called straight from a tap (not after an
 * await), or the browser will block it. `onPhoto` runs once a photo is taken;
 * if the person cancels, nothing happens.
 */
export function openSystemCamera(onPhoto: (file: File) => void) {
  if (!input) {
    input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.setAttribute('capture', 'environment');
    input.className = 'visually-hidden';
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    input.addEventListener('change', () => {
      const f = input!.files?.[0];
      input!.value = '';
      if (f && handler) handler(f);
    });
    document.body.appendChild(input);
  }
  handler = onPhoto;
  input.click();
}

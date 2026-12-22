// Opening the camera app or the photo picker can hide this page, which looks
// the same as leaving the app. The app lock uses this to tell them apart, so
// it doesn't lock in the middle of a scan and lose the photo.

/** How long the person may stay in the camera or picker before the app locks. */
export const PICKER_GRACE_SECONDS = 120;

let openedAt = 0;

// Every camera/gallery button in the app ends in a click on a file input.
document.addEventListener(
  'click',
  (e) => {
    if (e.target instanceof HTMLInputElement && e.target.type === 'file') openedAt = Date.now();
  },
  true,
);

/** True if the page is being hidden because we just opened the camera or picker. */
export function hiddenByPicker(): boolean {
  const yes = Date.now() - openedAt < 3000;
  openedAt = 0;
  return yes;
}

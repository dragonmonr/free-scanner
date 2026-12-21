// Change the app's name here. It's used in the header, page title and the
// installed-app name (vite.config.ts reads this file too).
export const APP_NAME = 'Free Scanner';
export const APP_SHORT_NAME = 'Scanner';
export const APP_DESCRIPTION =
  'Scan documents with your phone. Everything stays on your device.';

// Photos bigger than this (longest side, in pixels) are shrunk before processing.
export const MAX_SOURCE_SIZE = 3000;
// Size used for the live filter preview, so sliders stay smooth.
export const PREVIEW_SIZE = 1100;
// Size used for corner detection. Small is fast and still accurate enough.
export const DETECT_SIZE = 640;
// Size used to fine-tune the corners so they sit exactly on the paper's edges.
export const REFINE_SIZE = 1600;

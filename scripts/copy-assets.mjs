// Copies the heavy browser assets (OpenCV, Tesseract, OCR language data)
// out of node_modules into public/vendor so the app serves them itself.
// Nothing is loaded from a third-party CDN at runtime.
import { cpSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');
const out = join(root, 'public', 'vendor');

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to);
}

// OpenCV.js (single file with the wasm embedded)
copy(join(nm, '@techstark/opencv-js/dist/opencv.js'), join(out, 'opencv/opencv.js'));

// Tesseract.js worker script + LSTM core builds (the worker picks the best one for the device)
copy(join(nm, 'tesseract.js/dist/worker.min.js'), join(out, 'tesseract/worker.min.js'));
const coreDir = join(nm, 'tesseract.js-core');
for (const f of readdirSync(coreDir)) {
  if (/^tesseract-core.*lstm\.(wasm\.js|wasm|js)$/.test(f)) {
    copy(join(coreDir, f), join(out, 'tesseract', f));
  }
}

// OCR language data: English, Malay, Simplified Chinese (compact "best_int" models)
for (const lang of ['eng', 'msa', 'chi_sim']) {
  const src = join(nm, `@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`);
  if (!existsSync(src)) throw new Error(`Missing OCR data for ${lang}: ${src}`);
  copy(src, join(out, 'tessdata', `${lang}.traineddata.gz`));
}

console.log('Vendor assets copied to public/vendor');

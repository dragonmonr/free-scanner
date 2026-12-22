# Free Scanner

**Live:** https://free-scanner.chansj4.workers.dev

A document scanner that runs entirely in your phone's browser. Take a photo of a page and it finds the edges, flattens it, and cleans it up so it looks like it came out of a flatbed scanner. Then you can read the text off it or save it as a PDF.

There's no account, no server and no paid API. Photos are processed on your phone and saved in your browser's storage. The site's security policy also stops the browser from sending data anywhere except back to this site.

No ads, no tracking, no watermarks and no limits.

## What it does

1. **Capture**: use the rear camera or pick photos from your gallery. If the camera can't start, the app says why and offers the gallery instead. While the camera is open, an orange outline shows when it has found the page. The shutter always takes a real full-resolution photo, never a frame from the preview. On Android (Chrome), the app waits until you hold still, focuses, then takes the photo. With **Auto** on, it does this by itself once the page has been still for about a second; tap **Auto** to turn that off. Safari on iPhone and iPad doesn't let web pages do that, so there **Scan** opens the device's own camera straight away (one tap, no extra in-app camera step). Either way you get the same full-size, focused photo. Tap the preview to focus on a spot, and use the lightning button to turn on the light where the phone supports it.
   **Batch scan** takes many pages in a row. On Android the camera stays open until you tap **Done**. On iPhone and iPad, tap **Next page** between photos. Pages are cropped and cleaned up automatically, and you can fix any of them afterwards.
2. **Find the edges**: the four corners are detected automatically. You can drag them, and a magnifier appears under your finger. If no page is found, the corners start at the edges of the whole photo.
3. **Flatten**: the page is straightened with a perspective correction. Curved book pages are flattened by following the lines of text, and fingertips at the edge of the page are painted out. You can switch either one off on the Adjust screen.
4. **Filters**: Original, Auto Enhance (evens out shadows, whitens the paper, sharpens text, and leaves photos, logos and highlighter in their own colours), Greyscale and Black & White, plus brightness, contrast and rotate, all with a live preview.
5. **Pages**: put several scans in one document. Press and hold a page and drag it to change the order (the arrows under each page work too). Tap a page to see it full screen, where you can pinch or double-tap to zoom, swipe between pages, and open **Crop & filter** to re-edit it.
6. **Text (OCR)**: English, Malay and Simplified Chinese. A progress bar shows while it reads. The text box is editable, and you can copy it or download it as a .txt file.
7. **Export**: a multi-page PDF (A4 or fit to image) or JPGs. You choose the file name and see the size in MB before you save: Best, Smaller, Smallest, or **Fit under a limit** (1 to 20 MB). Turn on **Searchable text** and the words in the PDF can be searched, selected and copied. Nothing is ever added to your pages.
8. **Library**: documents are saved on the device with a thumbnail, name, date and size. **Free up space** inside a document compresses it. You can search, rename and delete them.

It installs on the home screen like an app and works offline once you've opened it.

## Change the name

The name is set in one place: `src/config.ts` (`APP_NAME` and `APP_SHORT_NAME`). Also update the `<title>` in `index.html`. The installed-app name comes from `src/config.ts` automatically.

## Run it on your computer

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
```

```bash
npm run dev
```

Open the address it prints (usually http://localhost:5173). On a computer, the camera only works on `localhost`; use **Import photos** if you don't have a webcam.

`npm run dev` copies the scanner engines (OpenCV, Tesseract and the language files) from `node_modules` into `public/vendor`, so the app serves them itself and never loads code from another site.

## Try it on your phone

Phone browsers only allow the camera on `https://` addresses, so the simplest route is the live Cloudflare site (below). For testing your own changes on the phone before you deploy:

1. Run `npm run dev`. It prints a **Network** address like `http://192.168.1.20:5173`.
2. Open that on your phone (same Wi-Fi). Everything works except the in-app camera, because the address isn't https. **Import photos** still works, and on most phones it lets you take a photo with the normal camera app.
3. To test the in-app camera, put the site online (next section) or use a tunnel such as `npx cloudflared tunnel --url http://localhost:5173`, which gives you a temporary `https://….trycloudflare.com` address.

## Put it online for free (Cloudflare)

The repo includes `wrangler.jsonc`, which tells Cloudflare to build the app and serve the `dist` folder from a Worker named `free-scanner`. Cloudflare serves everything over HTTPS, so the camera works.

**Option A: automatic deploys from GitHub (recommended).** In the Cloudflare dashboard, open **Workers & Pages → free-scanner → Settings → Build**, and connect it to this repository if it isn't already. Set:

- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`
- Production branch: the branch you want live (for example `main`)

Every push to that branch then rebuilds and redeploys the site.

**Option B: deploy from your computer.**

```bash
npx wrangler login
```

```bash
npm run deploy
```

The site is then at `https://free-scanner.<your-subdomain>.workers.dev`. The free plan is more than enough for this.

## Install it like an app

- **Android (Chrome):** open the site, tap the ⋮ menu, then **Install app** (or **Add to Home screen**).
- **iPhone (Safari):** open the site, tap **Share**, then **Add to Home Screen**.

It then opens full screen with its own icon, and keeps working offline after the first visit.

## How to test each step

Use a real receipt on a dark table, photographed at an angle.

1. **Capture**: tap **Scan**. Allow the camera. Point it at the receipt and wait for the orange outline and the "Page found" message, then hold still. With **Auto** on it takes the photo by itself; otherwise tap the round button. On iPhone and iPad, **Scan** opens the camera app directly; take the photo and tap **Use Photo**. **Retake** opens it again. Also try **Gallery**. To test the fallback, deny camera permission: you should get a clear message and a **Choose photos** button.
2. **Edge detection**: on the Crop screen the corners should sit on the receipt's corners. Drag one; a magnifier shows under your finger. Try **Whole photo** and **Auto detect**. A photo with no page in it should show "Couldn't find the page edges".
3. **Flatten**: tap **Next**. The receipt should look straight, as if scanned.
4. **Filters**: switch between the four filters. **Auto Enhance** should remove the shadow and make the paper white. Move the sliders and rotate. The preview updates as you go.
5. **Pages**: tap **Done**, then **Add page** to scan another. Press and hold a page, then drag it to a new spot; the arrows also move it one place. Tap a page to open it full screen: pinch or double-tap to zoom, swipe to the next page, and use **Crop & filter** or **Delete**. The phone's Back button closes it.
6. **Text**: tap **Get text**, tick the languages on the page, then **Read text**. The first run downloads the language data (a few MB) and later runs are faster. Edit the text, tap **Copy**, and paste it somewhere. Try **.txt**.
7. **Export**: tap **Export**. Choose PDF, A4 or Fit to image, and a file size, then **Download** (or **Share** to send it straight to WhatsApp, email or Files). Open the PDF: it should have one page per scan and nothing added.
8. **Library**: go back. The document is listed with its thumbnail, name and date. Search for it, rename it from the ⋮ menu, close the browser and reopen it (it's still there), then delete it.

## How it's built

- React + TypeScript + Vite
- [OpenCV.js](https://docs.opencv.org/) for edge detection, perspective correction and filters. It runs in a web worker (`src/lib/cv.worker.ts`), so the screen never freezes.
- [Tesseract.js](https://tesseract.projectnaptha.com/) for OCR, also in a worker
- [pdf-lib](https://pdf-lib.js.org/) for PDFs
- IndexedDB for saved documents (`src/lib/db.ts`)
- vite-plugin-pwa for install and offline support
- Large photos are shrunk to at most 4000 px on the long side before processing (`MAX_SOURCE_SIZE` in `src/config.ts`).

```
src/
  App.tsx              screens and navigation (including the phone's Back button)
  config.ts            app name and image size limits
  lib/cv.worker.ts     page detection, flattening and filters (OpenCV)
  lib/pages.ts         photo → finished page
  lib/ocr.ts           text recognition
  lib/exporter.ts      PDF / JPG export
  lib/compress.ts      file sizes and compression
  lib/pdfText.ts       invisible text layer for searchable PDFs
  lib/db.ts            saved documents
  screens/             Home, Camera, Crop, Adjust, Document, Text, Export
public/_headers        security headers (blocks sending data to other sites)
wrangler.jsonc         Cloudflare config
```

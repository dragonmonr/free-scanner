// Reads one number from a photo's EXIF data: the lens focal length. Knowing it
// lets the scanner work out a page's true shape when it was shot at an angle.
// Nothing else is read, and the EXIF data itself (location, phone model...) is
// still thrown away when the photo is loaded.

const FULL_FRAME_DIAGONAL_MM = 43.27;

/** Focal length as a fraction of the picture's diagonal, or undefined if unknown. */
export async function readLens(file: Blob): Promise<number | undefined> {
  try {
    const v = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (v.getUint16(0) !== 0xffd8) return undefined; // not a JPEG
    let at = 2;
    while (at + 10 < v.byteLength) {
      const marker = v.getUint16(at);
      const size = v.getUint16(at + 2);
      if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) return undefined;
      if (marker === 0xffe1 && v.getUint32(at + 4) === 0x45786966) return fromTiff(v, at + 10);
      at += 2 + size;
    }
  } catch {
    /* damaged or unusual EXIF: carry on without it */
  }
  return undefined;
}

function fromTiff(v: DataView, base: number): number | undefined {
  const le = v.getUint16(base) === 0x4949;
  const find = (ifd: number, tag: number): number | undefined => {
    const n = v.getUint16(base + ifd, le);
    for (let i = 0; i < n; i++) {
      const e = base + ifd + 2 + i * 12;
      if (v.getUint16(e, le) === tag) return v.getUint16(e + 2, le) === 3 ? v.getUint16(e + 8, le) : v.getUint32(e + 8, le);
    }
    return undefined;
  };
  const exif = find(v.getUint32(base + 4, le), 0x8769);
  const mm = exif ? find(exif, 0xa405) : undefined; // FocalLengthIn35mmFilm
  return mm && mm >= 10 && mm <= 300 ? mm / FULL_FRAME_DIAGONAL_MM : undefined;
}

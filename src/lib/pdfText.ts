// The invisible text layer that makes a scanned PDF searchable: each word is
// placed over its picture with no visible ink, so it can be selected, copied
// and found. The "font" is an empty glyph made here from scratch (a few hundred
// bytes), which is all a PDF reader needs for text that isn't drawn.
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFString, type PDFPage, type PDFRef } from 'pdf-lib';
import type { PageText } from './types';

const FONT = 'ScanText';

function emptyFont(): Uint8Array {
  const u16 = (...v: number[]) => v.flatMap((n) => [(n >> 8) & 255, n & 255]);
  const u32 = (...v: number[]) => v.flatMap((n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const tables: [string, number[]][] = [
    ['glyf', u32(0)],
    // version, revision, checksum fix, magic, flags, units per em, dates, box, style, sizes, formats
    ['head', [...u32(0x10000, 0x10000, 0, 0x5f0f3cf5), ...u16(3, 1000), ...u32(0, 0, 0, 0), ...u16(0, 0, 500, 800, 0, 8, 2, 0, 0)]],
    ['hhea', [...u32(0x10000), ...u16(800, -200, 0, 500, 0, 0, 500, 1, 0, 0, 0, 0, 0, 0, 0, 2)]],
    ['hmtx', u16(500, 0, 500, 0)],
    ['loca', u16(0, 0, 0)],
    ['maxp', [...u32(0x10000), ...u16(2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)]],
  ];
  const head = [...u32(0x10000), ...u16(tables.length, 64, 2, 32)];
  let at = 12 + tables.length * 16;
  const body: number[] = [];
  for (const [tag, data] of tables) {
    const padded = [...data];
    while (padded.length % 4) padded.push(0);
    let sum = 0;
    for (let i = 0; i < padded.length; i += 4) {
      sum = (sum + ((padded[i] << 24) | (padded[i + 1] << 16) | (padded[i + 2] << 8) | padded[i + 3])) >>> 0;
    }
    head.push(...[...tag].map((c) => c.charCodeAt(0)), ...u32(sum, at, data.length));
    body.push(...padded);
    at += padded.length;
  }
  return new Uint8Array([...head, ...body]);
}

export function addTextFont(pdf: PDFDocument): PDFRef {
  const ctx = pdf.context;
  const file = emptyFont();
  const fontFile = ctx.register(ctx.flateStream(file, { Length1: file.length }));
  const descriptor = ctx.register(
    ctx.obj({
      Type: 'FontDescriptor',
      FontName: FONT,
      Flags: 4,
      FontBBox: [0, -200, 500, 800],
      ItalicAngle: 0,
      Ascent: 800,
      Descent: -200,
      CapHeight: 800,
      StemV: 80,
      FontFile2: fontFile,
    }),
  );
  // Every character uses the same empty glyph.
  const map = new Uint8Array(131072);
  for (let i = 1; i < map.length; i += 2) map[i] = 1;
  const info = ctx.obj({ Supplement: 0 });
  info.set(PDFName.of('Registry'), PDFString.of('Adobe'));
  info.set(PDFName.of('Ordering'), PDFString.of('Identity'));
  const cid = ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: FONT, DW: 500 });
  cid.set(PDFName.of('CIDSystemInfo'), info);
  cid.set(PDFName.of('FontDescriptor'), descriptor);
  cid.set(PDFName.of('CIDToGIDMap'), ctx.register(ctx.flateStream(map)));
  // Character codes are plain Unicode; tell the reader so.
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  let cmap =
    '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n';
  for (let s = 0; s < 256; s += 64) {
    cmap += '64 beginbfrange\n';
    for (let i = s; i < s + 64; i++) cmap += `<${hex(i)}00> <${hex(i)}FF> <${hex(i)}00>\n`;
    cmap += 'endbfrange\n';
  }
  cmap += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';
  const font = ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: FONT, Encoding: 'Identity-H' });
  const kids = PDFArray.withContext(ctx);
  kids.push(ctx.register(cid));
  font.set(PDFName.of('DescendantFonts'), kids);
  font.set(PDFName.of('ToUnicode'), ctx.register(ctx.flateStream(cmap)));
  return ctx.register(font);
}

const isCjk = (s: string) => /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(s);

/** Lays the words over the picture placed at x, y, w, h (points, from the bottom left). */
export function drawText(pdf: PDFDocument, page: PDFPage, font: PDFRef, text: PageText, x: number, y: number, w: number, h: number) {
  const n = (v: number) => PDFNumber.of(Math.round(v * 100) / 100).toString();
  let out = 'q BT 3 Tr\n';
  for (const line of text.lines) {
    if (!line.length) continue;
    const top = Math.min(...line.map((t) => t.y0));
    const bottom = Math.max(...line.map((t) => t.y1));
    const size = Math.max(2, Math.min(200, (bottom - top) * h));
    out += `/${FONT} ${n(size)} Tf\n`;
    line.forEach((t, i) => {
      const next = line[i + 1];
      const gap = next && !(isCjk(t.t.slice(-1)) && isCjk(next.t[0]));
      const chars = [...(t.t + (gap ? ' ' : ''))].map((c) => c.charCodeAt(0)).filter((c) => c < 0xd800 || c >= 0xe000);
      if (!chars.length) return;
      // Stretch the word to exactly cover its picture (up to the next word if a space follows).
      const right = gap && next.x0 > t.x0 ? next.x0 : t.x1;
      const want = Math.max(1, (right - t.x0) * w);
      const stretch = (want / (chars.length * size * 0.5)) * 100;
      const code = chars.map((c) => c.toString(16).padStart(4, '0')).join('');
      out += `${n(stretch)} Tz 1 0 0 1 ${n(x + t.x0 * w)} ${n(y + h * (1 - bottom) + size * 0.2)} Tm <${code}> Tj\n`;
    });
  }
  out += 'ET Q';
  page.node.setFontDictionary(PDFName.of(FONT), font);
  page.node.addContentStream(pdf.context.register(pdf.context.flateStream(out)));
}

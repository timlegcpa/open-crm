// One page of a stored PDF, for an assistant that cannot open a browser: its printed words
// and where they sit, and a picture of it with its signature boxes drawn on.
//
// The libraries are INJECTED and loaded only when a page is asked for (index.ts passes
// dynamic imports), so every other connector call starts without them: pdf-lib to lift the
// page out and draw the boxes, unpdf for the words, pdfium (WebAssembly, its binary inside
// the package) for the pixels. All three run in the Supabase edge runtime.
//
// The PDF is a client's own bytes. What bounds it: one page is lifted into its own file
// before anything reads or draws it, a page over MAX_PIXELS is never drawn (by either
// library's reading of its size), a finished picture over MAX_PICTURE_BYTES is not
// returned, and the text is read only as far as MAX_TEXT_ITEMS. What is left, such as
// millions of drawing instructions with no text among them, is bounded by the platform's
// CPU limit, which ends that one call. The picture is a convenience: when it cannot be made, the words and boxes still come back and the
// caller is told there is no picture.

import type * as PdfLib from 'pdf-lib';
import { uprightBox } from '../esign-finalize-envelope/lib/pdf.ts';
import { boxInPicture, PICTURE_SCALE, wordInPicture, type BoxType, type PageFrame, type PageWord, type Rect, type Transform } from './esign-layout.ts';

/** 16 MB of pixels: a tabloid page is about 2.2 million. */
export const MAX_PIXELS = 4_000_000;
export const MAX_PICTURE_BYTES = 3_000_000;
export const MAX_WORDS = 1500;
const MAX_WORD_LENGTH = 200;
/** Runs of text read from a page before giving up on the rest. A dense page set letter by letter has about 6,000. */
export const MAX_TEXT_ITEMS = 10_000;
/** How far the drawn size may be from the frame: the renderer rounds down to whole points, then to whole pixels. */
const SIZE_SLACK = PICTURE_SCALE + 1.5;

/** What this module uses of unpdf's document proxy. */
interface TextDocument {
  getPage(n: number): Promise<{
    getViewport(o: { scale: number }): { width: number; height: number; transform: number[] };
    /** Read in small pieces: the page is parsed only as far as someone keeps reading. */
    streamTextContent(): ReadableStream<{ items: unknown[] }>;
  }>;
  loadingTask: { destroy(): Promise<void> };
}

export interface PageLibraries {
  pdfLib(): Promise<Pick<typeof PdfLib, 'PDFDocument' | 'PDFName' | 'StandardFonts' | 'rgb' | 'degrees'>>;
  openText(bytes: Uint8Array): Promise<TextDocument>;
  /** A one-page PDF's pixels at PICTURE_SCALE, four bytes each (red, green, blue, alpha). Throws, before it allocates any, when
   * its own reading of the page's size is over MAX_PIXELS or not a size at all. */
  draw(bytes: Uint8Array, scale: number): Promise<{ width: number; height: number; data: Uint8Array }>;
}

export interface DrawnBox extends Rect {
  /** Fixed wording from this server, drawn inside the box. */
  caption: string;
  type: BoxType;
}

export interface ReadPage {
  frame: PageFrame;
  words: PageWord[];
  wordsTruncated: boolean;
  /** The page with `boxes` (stored points) drawn on, as a PNG; null when none can be made. */
  picture(boxes: readonly DrawnBox[]): Promise<Uint8Array | null>;
}

export interface PageReader {
  /** Opens a source file once, however many of its pages are read. Throws when it cannot be read. */
  open(bytes: Uint8Array): Promise<{ page(index: number): Promise<ReadPage> }>;
}

export function createPageReader(libs: PageLibraries, onError: (event: string, err: unknown) => void): PageReader {
  return {
    async open(bytes) {
      const lib = await libs.pdfLib();
      const source = await lib.PDFDocument.load(bytes, { updateMetadata: false });
      return {
        async page(index) {
          const one = await lib.PDFDocument.create();
          const [copied] = await one.copyPages(source, [index]);
          // The word reader multiplies the page by /UserUnit and the renderer ignores it. Stored
          // boxes and the stamper count plain points, so the copy is read without it.
          copied.node.delete(lib.PDFName.of('UserUnit'));
          one.addPage(copied);
          const text = await libs.openText(await one.save());
          let frame: PageFrame;
          const items: unknown[] = [];
          let endless = false;
          try {
            const page = await text.getPage(1);
            const view = page.getViewport({ scale: PICTURE_SCALE });
            frame = { width: view.width, height: view.height, transform: view.transform as unknown as Transform };
            const reader = page.streamTextContent().getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              for (const item of value.items) items.push(item);
              if (items.length >= MAX_TEXT_ITEMS) {
                endless = true;
                await reader.cancel(new Error('enough text read'));
                break;
              }
            }
          } finally {
            await text.loadingTask.destroy();
          }

          const words: PageWord[] = [];
          let wordsTruncated = endless;
          for (const raw of items) {
            const it = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown };
            if (typeof it.str !== 'string' || !Array.isArray(it.transform)) continue;
            const clean = it.str.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
            if (!clean) continue;
            if (words.length >= MAX_WORDS) {
              wordsTruncated = true;
              break;
            }
            if (clean.length > MAX_WORD_LENGTH) wordsTruncated = true;
            const word = wordInPicture(
              { text: clean.slice(0, MAX_WORD_LENGTH), matrix: it.transform as number[], width: Number(it.width) || 0, height: Number(it.height) || 0 }, frame);
            if ([word.x, word.y, word.width, word.height].every(Number.isFinite)) words.push(word);
          }

          return {
            frame, words, wordsTruncated,
            async picture(boxes) {
              // A page with that much text costs seconds to draw.
              if (endless || !(frame.width * frame.height <= MAX_PIXELS)) return null;
              try {
                const font = await one.embedFont(lib.StandardFonts.Helvetica);
                const angle = copied.getRotation().angle;
                for (const b of boxes) {
                  const color = b.type === 'signature' ? lib.rgb(0.1, 0.3, 0.8) : lib.rgb(0.75, 0.3, 0);
                  // In stored points, as the stamper draws, so the picture shows where the
                  // signature really lands rather than a second conversion of it.
                  copied.drawRectangle({ x: b.x, y: b.y, width: b.width, height: b.height, borderColor: color, borderWidth: 1, color, opacity: 0.08 });
                  const up = uprightBox(b, angle);
                  copied.drawText(b.caption, { ...up.at(2, up.height - 7), rotate: lib.degrees(up.rotation), size: 6, font, color });
                }
                const drawn = await libs.draw(await one.save(), PICTURE_SCALE);
                // Drawn at another size, the boxes would be shown where they are not.
                if (!(Math.abs(drawn.width - frame.width) <= SIZE_SLACK && Math.abs(drawn.height - frame.height) <= SIZE_SLACK)) {
                  throw new Error('the page was drawn at a different size than it was read at');
                }
                const png = await encodePng(drawn.data, drawn.width, drawn.height);
                return png.byteLength <= MAX_PICTURE_BYTES ? png : null;
              } catch (err) {
                onError('page picture not made', err);
                return null;
              }
            },
          };
        },
      };
    },
  };
}

/** A box's place in the picture, rounded for reading. */
export function shownAt(box: Rect, frame: PageFrame): Rect {
  const r = boxInPicture(box, frame);
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) crc = CRC[(crc ^ out[i]) & 0xff] ^ (crc >>> 8);
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
}

/** An RGB PNG from four-byte pixels. */
export async function encodePng(pixels: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  if (pixels.length !== width * height * 4) throw new Error('pixel buffer does not match its size');
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0, s = 0, d = 0; y < height; y++) {
    d++; // filter byte: none
    for (let x = 0; x < width; x++, s += 4) {
      raw[d++] = pixels[s];
      raw[d++] = pixels[s + 1];
      raw[d++] = pixels[s + 2];
    }
  }
  const packed = new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate')));
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 2], 8);
  const parts = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(await packed.arrayBuffer())), chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

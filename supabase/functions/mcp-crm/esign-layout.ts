// Where a signature or date box goes on a page an assistant has looked at.
//
// Every document is laid out differently, so the connector never guesses a spot: the
// assistant sees a page as a picture and as the words printed on it, and puts a box
// either beside a printed label or at a spot in the picture.
//
// One frame for everything an assistant reads or gives: PICTURE PIXELS from the top-left
// of the page as a reader sees it, PICTURE_SCALE pixels to a point. Boxes are stored in
// the page's own unrotated points from the bottom-left (esign_envelope_fields, what the
// owner's editor saves and the stamper draws). The page's transform, which carries its
// rotation and crop offset, converts between the two here and nowhere else.
//
// Pure: no Deno, no PDF library.

/** Picture pixels per point: a letter page is 918 by 1188. */
export const PICTURE_SCALE = 1.5;

const px = (points: number) => points * PICTURE_SCALE;
const BOX_HEIGHT = px(20);
const WIDTHS = { signature: px(200), date: px(90) } as const;
/** From the end of a label to its box, and from a box to the next word on the line. */
const GAP = px(8);
/** How far a box's bottom edge sits below the label's baseline, onto the printed line. */
const DROP = px(2);
/** Words whose baselines are this close are on one printed line. */
const SAME_LINE = px(3);
const MIN_WIDTH = px(40);
const MAX_WIDTH = px(400);
const MIN_HEIGHT = px(10);
const MAX_HEIGHT = px(60);

export type BoxType = 'signature' | 'date';

/** A rectangle: picture pixels from the top-left, or stored points from the bottom-left. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A printed run of words, in picture pixels. */
export interface PageWord extends Rect {
  text: string;
  /** The line it sits on, or null when it does not read left to right in the picture. */
  baseline: number | null;
}

/** x' = a*x + c*y + e, y' = b*x + d*y + f: page points to picture pixels. */
export type Transform = readonly [number, number, number, number, number, number];

export interface PageFrame {
  /** The picture's size in pixels. */
  width: number;
  height: number;
  transform: Transform;
}

export const round1 = (n: number) => Math.round(n * 10) / 10;

const apply = (t: Transform, x: number, y: number): [number, number] => [t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]];

function invert(t: Transform): Transform {
  const det = t[0] * t[3] - t[1] * t[2];
  if (!det) throw new Error('page transform has no inverse');
  return [
    t[3] / det, -t[1] / det, -t[2] / det, t[0] / det,
    (t[2] * t[5] - t[3] * t[4]) / det, (t[1] * t[4] - t[0] * t[5]) / det,
  ];
}

function mapRect(t: Transform, r: Rect): Rect {
  const p = apply(t, r.x, r.y);
  const q = apply(t, r.x + r.width, r.y + r.height);
  const x = Math.min(p[0], q[0]);
  const y = Math.min(p[1], q[1]);
  return { x, y, width: Math.abs(p[0] - q[0]), height: Math.abs(p[1] - q[1]) };
}

/** A stored box as it appears in the picture. */
export const boxInPicture = (box: Rect, frame: PageFrame): Rect => mapRect(frame.transform, box);

/** A box in the picture, as stored. */
export const boxOnPage = (rect: Rect, frame: PageFrame): Rect => mapRect(invert(frame.transform), rect);

/** A run of text as the PDF reader reports it: its matrix in page points, and its size there. */
export interface TextRun {
  text: string;
  /** The text matrix: direction (a, b), then the baseline's start (e, f). */
  matrix: readonly number[];
  width: number;
  height: number;
}

/** A run of text placed in the picture. */
export function wordInPicture(run: TextRun, frame: PageFrame): PageWord {
  const [a, b, , , e, f] = run.matrix;
  const len = Math.hypot(a, b) || 1;
  const [ux, uy] = [a / len, b / len];
  const at = (along: number, up: number) => apply(frame.transform, e + ux * along - uy * up, f + uy * along + ux * up);
  const corners = [at(0, 0), at(run.width, 0), at(0, run.height), at(run.width, run.height)];
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const [start, end] = corners;
  const reads = Math.abs(start[1] - end[1]) < 1 && end[0] >= start[0];
  return {
    text: run.text,
    x: Math.min(...xs), y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys),
    baseline: reads ? start[1] : null,
  };
}

/** Labels compare without case, curly quotes or doubled spaces. */
export function normalizeLabel(s: string): string {
  return s.normalize('NFKC').replace(/[\u2018\u2019\u02BC`]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
}

export type Placed = { ok: true; rect: Rect } | { ok: false; problem: string };

/**
 * The box on the line after a printed label: from just past the label, on its baseline, and
 * never over the next word on that line. A label printed more than once needs `occurrence`
 * (1 is the highest on the page): picking one silently would put a signature in the wrong
 * place. The problems name positions, never the page's own words, so what a client printed
 * does not come back inside this server's instructions.
 */
export function besideLabel(words: readonly PageWord[], label: string, type: BoxType, frame: PageFrame, occurrence?: number): Placed {
  const wanted = normalizeLabel(label);
  if (!wanted) return { ok: false, problem: 'the label is empty' };
  const matches = words
    .filter((w) => w.baseline !== null && normalizeLabel(w.text).includes(wanted))
    .sort((p, q) => (p.baseline as number) - (q.baseline as number) || p.x - q.x);
  if (matches.length === 0) return { ok: false, problem: 'that label is not printed on this page; use one from words, or give x and y' };
  if (occurrence === undefined && matches.length > 1) {
    const where = matches.slice(0, 10).map((m, i) => `${i + 1} at x ${round1(m.x)}, y ${round1(m.y)}`).join('; ');
    return { ok: false, problem: `that label is printed ${matches.length} times on this page (${where}); give occurrence, a longer label, or x and y` };
  }
  const found = matches[(occurrence ?? 1) - 1];
  if (!found) return { ok: false, problem: `occurrence must be from 1 to ${matches.length} for that label` };
  const x = found.x + found.width + GAP;
  const next = words
    .filter((w) => w !== found && w.baseline !== null && w.text.trim() !== ''
      && Math.abs(w.baseline - (found.baseline as number)) <= SAME_LINE && w.x >= found.x + found.width)
    .reduce((min, w) => Math.min(min, w.x), frame.width);
  const width = Math.min(WIDTHS[type], next - GAP - x);
  if (width < MIN_WIDTH) return { ok: false, problem: 'there is no room for a box after that label on its line; give x and y' };
  return { ok: true, rect: { x, y: (found.baseline as number) + DROP - BOX_HEIGHT, width, height: BOX_HEIGHT } };
}

/** A box at a spot in the picture: x and y are its top-left corner. */
export function atSpot(x: number, y: number, type: BoxType, width?: number, height?: number): Rect {
  return { x, y, width: width ?? WIDTHS[type], height: height ?? BOX_HEIGHT };
}

/** Why a box cannot go there, or null. */
export function boxProblem(rect: Rect, frame: PageFrame): string | null {
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return 'its position or size is not a number';
  if (rect.width < MIN_WIDTH || rect.width > MAX_WIDTH) return `a box is ${MIN_WIDTH} to ${MAX_WIDTH} pixels wide`;
  if (rect.height < MIN_HEIGHT || rect.height > MAX_HEIGHT) return `a box is ${MIN_HEIGHT} to ${MAX_HEIGHT} pixels tall`;
  if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > frame.width || rect.y + rect.height > frame.height) return 'it runs off the page';
  return null;
}

/** Whether two boxes cover each other: one signature drawn over another reads as neither. */
export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** The words a box belongs to: the nearest to its left on its line, else the nearest above it. */
export function wordsBeside(words: readonly PageWord[], box: Rect): string | null {
  const printed = words.filter((w) => w.baseline !== null && w.text.trim() !== '');
  const left = printed
    .filter((w) => w.x + w.width <= box.x + px(4) && (w.baseline as number) >= box.y && (w.baseline as number) <= box.y + box.height + px(4))
    .sort((p, q) => q.x + q.width - (p.x + p.width))[0];
  if (left) return left.text.trim();
  const above = printed
    .filter((w) => (w.baseline as number) <= box.y && w.x < box.x + box.width && w.x + w.width > box.x)
    .sort((p, q) => (q.baseline as number) - (p.baseline as number))[0];
  return above ? above.text.trim() : null;
}

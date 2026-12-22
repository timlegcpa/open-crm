// Where the connector puts a signature box: the picture frame an assistant works in, and
// the stored points the owner's editor and the stamper use.
import { describe, expect, it } from 'vitest';
import { canvasToPdf, pdfToCanvas, viewportTransform } from '../../esign/lib/coords';
import {
  atSpot, besideLabel, boxInPicture, boxOnPage, boxProblem, overlaps, PICTURE_SCALE, wordInPicture, wordsBeside,
  type PageFrame, type PageWord, type Transform,
} from '../../../../supabase/functions/mcp-crm/esign-layout';

const letter = (rotation = 0, viewBox: [number, number, number, number] = [0, 0, 612, 792]): PageFrame => {
  const [w, h] = [viewBox[2] - viewBox[0], viewBox[3] - viewBox[1]].map((n) => n * PICTURE_SCALE);
  const sideways = rotation % 180 !== 0;
  return {
    width: sideways ? h : w, height: sideways ? w : h,
    transform: viewportTransform({ viewBox, rotation, scale: PICTURE_SCALE }) as Transform,
  };
};
const word = (text: string, x: number, baseline: number, width = 60): PageWord => ({ text, x, y: baseline - 15, width, height: 15, baseline });

describe('the picture frame', () => {
  it.each([0, 90, 180, 270])('agrees with the owner\'s editor on a cropped page turned %i degrees', (rotation) => {
    const viewBox: [number, number, number, number] = [10, 20, 570, 720];
    const frame = letter(rotation, viewBox);
    const geometry = { viewBox, rotation, scale: PICTURE_SCALE };
    const at = boxOnPage({ x: 100, y: 200, width: 300, height: 30 }, frame);
    const editor = canvasToPdf({ x: 100, y: 200, w: 300, h: 30 }, geometry);
    for (const k of ['x', 'y', 'width', 'height'] as const) expect(at[k]).toBeCloseTo(editor[k], 6);
    const back = boxInPicture(at, frame);
    const shown = pdfToCanvas(at, geometry);
    expect([back.x, back.y, back.width, back.height].map((n) => Math.round(n))).toEqual([100, 200, 300, 30]);
    expect([shown.x, shown.y].map((n) => Math.round(n))).toEqual([100, 200]);
  });

  it('knows which words read left to right in the picture', () => {
    const run = { text: 'Signature', matrix: [10, 0, 0, 10, 72, 100], width: 45, height: 10 };
    const upright = wordInPicture(run, letter());
    expect(upright).toMatchObject({ x: 108, width: 67.5, height: 15, baseline: (792 - 100) * 1.5 });
    expect(wordInPicture(run, letter(90)).baseline).toBeNull();
    // Text written up a page that is itself shown turned reads normally to a person.
    expect(wordInPicture({ ...run, matrix: [0, 10, -10, 0, 72, 100] }, letter(90)).baseline).not.toBeNull();
  });
});

describe('a box beside a printed label', () => {
  const frame = letter();

  it('starts after the label, on its line, and stops before the next word there', () => {
    const words = [word('Client signature', 100, 900, 120), word('Date', 450, 901)];
    const sig = besideLabel(words, 'client  SIGNATURE', 'signature', frame);
    expect(sig).toEqual({ ok: true, rect: { x: 232, y: 873, width: 206, height: 30 } });
    expect(besideLabel(words, 'Date', 'date', frame)).toMatchObject({ ok: true, rect: { x: 522, width: 135 } });
  });

  it('never picks between two of the same label, and never repeats the page\'s words in a refusal', () => {
    const words = [word('Sign here', 100, 900), word('Sign here', 100, 500)];
    const twice = besideLabel(words, 'sign here', 'signature', frame);
    expect(twice.ok).toBe(false);
    if (!twice.ok) expect(twice.problem).toMatch(/printed 2 times/);
    if (!twice.ok) expect(twice.problem).not.toMatch(/sign here/i);
    expect(besideLabel(words, 'sign here', 'signature', frame, 1)).toMatchObject({ ok: true, rect: { y: 473 } });
    expect(besideLabel(words, 'sign here', 'signature', frame, 3).ok).toBe(false);
    expect(besideLabel(words, 'nowhere', 'signature', frame).ok).toBe(false);
    expect(besideLabel([word('Sign', 100, 900), word('now', 200, 900)], 'Sign', 'signature', frame).ok).toBe(false);
  });

  it('says which words a box belongs to', () => {
    const words = [word('Print name', 100, 900), word('Heading', 240, 700)];
    expect(wordsBeside(words, atSpot(180, 873, 'signature'))).toBe('Print name');
    expect(wordsBeside(words, atSpot(200, 720, 'signature'))).toBe('Heading');
    expect(wordsBeside([], atSpot(200, 720, 'signature'))).toBeNull();
  });
});

describe('what a box may be', () => {
  it('stays on the page and within its size limits', () => {
    const frame = letter();
    expect(boxProblem(atSpot(100, 100, 'signature'), frame)).toBeNull();
    for (const bad of [atSpot(700, 100, 'signature'), atSpot(-1, 100, 'date'), atSpot(100, 1180, 'date'), atSpot(100, 100, 'date', 10), atSpot(100, 100, 'date', 100, 300), atSpot(NaN, 1, 'date')]) {
      expect(boxProblem(bad, frame)).not.toBeNull();
    }
  });

  it('two boxes that touch do not overlap; two that share ground do', () => {
    expect(overlaps(atSpot(0, 0, 'date'), atSpot(135, 0, 'date'))).toBe(false);
    expect(overlaps(atSpot(0, 0, 'date'), atSpot(134, 29, 'date'))).toBe(true);
  });
});

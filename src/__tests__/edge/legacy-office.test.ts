// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { officeFileRefused } from '../../../supabase/functions/_shared/office-file';
import { verifyMagicBytes } from '../../../supabase/functions/_shared/magic-bytes';
import { compoundFile, patched, plainWordStream, workbookStream } from './fixtures/office/compoundFile';

// The old .doc and .xls: what may be stored and what is refused. `plain.xls`
// and `password.xls` were written by LibreOffice 24.2. The files with macros
// are LibreOffice's own workbook stream packed again beside a macro storage by
// `compoundFile`, whose output LibreOffice opens and reads back.

const DOC = 'application/msword';
const XLS = 'application/vnd.ms-excel';
const fixture = (name: string) => new Uint8Array(readFileSync(resolve(__dirname, 'fixtures/office', name)));
const plain = fixture('plain.xls');
const workbook = workbookStream(plain);
const word = plainWordStream();
const vba = { VBA: { dir: new Uint8Array(40).fill(1), Module1: new Uint8Array(5000).fill(2) }, PROJECT: new Uint8Array(30) };

describe('old Excel files', () => {
  it('takes a plain workbook, as LibreOffice writes it and packed again', async () => {
    expect(verifyMagicBytes(XLS, plain)).toBe(true);
    expect(await officeFileRefused(XLS, plain)).toBe(false);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: workbook }))).toBe(false);
  });

  it('refuses one with a password', async () => {
    expect(await officeFileRefused(XLS, fixture('password.xls'))).toBe(true);
    // The record that says so is enough by itself, with every sheet after it still readable.
    const second = 4 + new DataView(workbook.buffer, workbook.byteOffset).getUint16(2, true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: patched(workbook, second, [0x2F, 0x00]) }))).toBe(true);
  });

  it('refuses a VBA project, wherever it hangs and however its name is cased', async () => {
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: workbook, _VBA_PROJECT_CUR: vba }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: workbook, _vba_project_cur: vba }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: workbook, MBD0001: { Inner: vba } }))).toBe(true);
  });

  it('refuses an Excel 4.0 macro sheet, whether the sheet list or the sheet itself says so', async () => {
    // Record 0x0085 lists a sheet: where it starts (4 bytes), whether it is hidden, what kind it is.
    const view = new DataView(workbook.buffer, workbook.byteOffset, workbook.byteLength);
    let at = 0;
    while (view.getUint16(at, true) !== 0x0085) at += 4 + view.getUint16(at + 2, true);
    const listed = patched(workbook, at + 9, [1]);
    const itself = patched(workbook, view.getUint32(at + 4, true) + 6, [0x40, 0x00]);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: listed }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: itself }))).toBe(true);
    // One hidden inside another file's embedded workbook counts the same.
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: workbook, MBD0001: { Workbook: listed } }))).toBe(true);
    // Excel 95 wrote "Book"; a file may carry both, and either may be the one opened.
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: workbook, Book: listed }))).toBe(true);
  });
});

describe('what a plain part cannot vouch for', () => {
  const locked = { EncryptedPackage: new Uint8Array(6000).fill(7), EncryptionInfo: new Uint8Array(200).fill(7) };

  it('refuses a locked file that carries a plain document as a decoy, inside or beside', async () => {
    expect(await officeFileRefused(XLS, compoundFile({ ...locked, MBD0001: { Workbook: workbook } }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ ...locked, Workbook: workbook }))).toBe(true);
    expect(await officeFileRefused(DOC, compoundFile({ ...locked, WordDocument: word }))).toBe(true);
    expect(await officeFileRefused(DOC, compoundFile({ '\x09DRMContent': new Uint8Array(6000), WordDocument: word }))).toBe(true);
  });

  it('refuses a file whose own document is not at the top, where the program looks', async () => {
    expect(await officeFileRefused(XLS, compoundFile({ MBD0001: { Workbook: workbook } }))).toBe(true);
    expect(await officeFileRefused(DOC, compoundFile({ Other: { WordDocument: word } }))).toBe(true);
  });

  it('refuses a directory entry of a kind the format does not have', async () => {
    const file = compoundFile({ Workbook: workbook, MBD0001: { Workbook: workbook } });
    const first = (new DataView(file.buffer).getUint32(48, true) + 1) * 512 + 128;
    for (const kind of [0, 3, 4, 5, 0x42]) expect(await officeFileRefused(XLS, patched(file, first + 66, [kind]))).toBe(true);
  });
});

describe('a workbook is read to its end', () => {
  const record = (id: number, data: number[]) => [id & 0xFF, id >> 8, data.length & 0xFF, data.length >> 8, ...data];
  const bof = (kind: number) => record(0x0809, [0, 6, kind, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const EOF = record(0x000A, []);
  /** A workbook of one listed worksheet, with `filler` bytes in it and `after` following. */
  const small = (filler: number, after: number[] = [], before: number[] = []) => {
    const at = 20 + before.length + 13 + 4;
    return new Uint8Array([...bof(5), ...before, ...record(0x0085, [at, 0, 0, 0, 0, 0, 1, 0, 65]), ...EOF, ...bof(0x10), ...record(0x0200, new Array(filler).fill(1)), ...EOF, ...after]);
  };

  it('takes small workbooks of every size, which are stored in pieces, and zeros after the end', async () => {
    for (const filler of [10, 500, 1500, 2000, 3000, 3900, 4100]) {
      expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(filler) }))).toBe(false);
      expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(filler, [0, 0, 0, 0, 0]) }))).toBe(false);
    }
  });

  it('refuses a macro sheet the sheet list leaves out, a second beginning, and anything unread after the end', async () => {
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(10, [...bof(0x40), ...EOF]) }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(10, [], [...bof(0x10), ...EOF]) }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(10, [0, 0, 0, 0, 9]) }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(10, record(0x0085, [20, 0, 0, 0, 0, 1])) }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(9000) }))).toBe(true);
    // A sheet begun before the list is over; a sheet listed after it; a listed place where no sheet begins.
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(10, [], bof(0x10)) }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: small(10, record(0x0085, [37, 0, 0, 0, 0, 0])) }))).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ Workbook: patched(small(10), 24, [38]) }))).toBe(true);
  });
});

describe('old Word files', () => {
  it('takes a plain document and refuses a macro storage', async () => {
    expect(await officeFileRefused(DOC, compoundFile({ WordDocument: word, '1Table': new Uint8Array(5000) }))).toBe(false);
    expect(await officeFileRefused(DOC, compoundFile({ WordDocument: word, Macros: vba }))).toBe(true);
  });

  it('refuses one with a password, and Word 95 or older, whose macros sit inside the text stream', async () => {
    expect(await officeFileRefused(DOC, compoundFile({ WordDocument: patched(word, 11, [0x01]) }))).toBe(true);
    expect(await officeFileRefused(DOC, compoundFile({ WordDocument: patched(word, 0, [0xDC, 0xA5, 0x68, 0x00]) }))).toBe(true);
    expect(await officeFileRefused(DOC, compoundFile({ WordDocument: patched(word, 2, [0x68, 0x00]) }))).toBe(true);
  });

  it('refuses a linked object, an equation and an unknown program, however deep', async () => {
    const linked = new Uint8Array(20).fill(1, 4, 5);
    for (const [mime, main] of [[DOC, { WordDocument: word }], [XLS, { Workbook: workbook }]] as const) {
      const withObject = (o: Record<string, Uint8Array>) => compoundFile({ ...main, ObjectPool: { _1: o } });
      expect(await officeFileRefused(mime, withObject({ '\x01Ole': new Uint8Array(20) }))).toBe(false);
      expect(await officeFileRefused(mime, withObject({ '\x01Ole': linked }))).toBe(true);
      expect(await officeFileRefused(mime, withObject({ 'Equation Native': new Uint8Array(50) }))).toBe(true);
      const file = compoundFile({ ...main });
      const root = (new DataView(file.buffer).getUint32(48, true) + 1) * 512;
      expect(await officeFileRefused(mime, patched(file, root + 80, [0x02, 0xCE, 0x02, 0x00]))).toBe(true);
    }
  });

  it('refuses a template on another machine, and takes a local one', async () => {
    const withTemplate = (template: string, table = '0Table') => {
      const chars = (t: string) => [t.length & 0xFF, t.length >> 8, ...[...t].flatMap((c) => [c.charCodeAt(0), 0])];
      const strings = [0xFF, 0xFF, 2, 0, 0, 0, ...chars('A title'), ...chars(template)];
      const doc = new Uint8Array(Math.max(word.length, 5000));
      doc.set(word);
      doc.set([0, table === '1Table' ? 0x02 : 0], 10);
      new DataView(doc.buffer).setUint32(410, 7, true);
      new DataView(doc.buffer).setUint32(414, strings.length, true);
      return compoundFile({ WordDocument: doc, [table]: new Uint8Array([...new Array(7).fill(0), ...strings]) });
    };
    for (const remote of ['https://example.com/t.dotm', '\\\\server\\t.dot', '//server/t.dot', 'file://server/t.dot', 'http:\\\\example.com\\t.dot']) {
      for (const table of ['0Table', '1Table']) expect(await officeFileRefused(DOC, withTemplate(remote, table))).toBe(true);
    }
    for (const local of ['', 'Normal.dot', 'C:\\Templates\\Letter.dot']) expect(await officeFileRefused(DOC, withTemplate(local))).toBe(false);
    // The table that says where the template is must be there to be read.
    const doc = new Uint8Array(5000);
    doc.set(word);
    new DataView(doc.buffer).setUint32(414, 20, true);
    expect(await officeFileRefused(DOC, compoundFile({ WordDocument: doc }))).toBe(true);
  });

  it('refuses a file of the other kind, and a container that holds neither', async () => {
    expect(await officeFileRefused(DOC, plain)).toBe(true);
    expect(await officeFileRefused(XLS, compoundFile({ WordDocument: word }))).toBe(true);
    // A .docx with a password is this: the old container round an encrypted package.
    expect(await officeFileRefused(DOC, compoundFile({ EncryptedPackage: new Uint8Array(6000), EncryptionInfo: new Uint8Array(200) }))).toBe(true);
  });
});

describe('a file that cannot be read with certainty is refused', () => {
  const good = compoundFile({ Workbook: workbook });
  const header = new DataView(good.buffer);
  const directory = (header.getUint32(48, true) + 1) * 512;

  it('cut short, empty, or only the first bytes of one', async () => {
    expect(await officeFileRefused(XLS, new Uint8Array([0xD0, 0xCF, 0x11, 0xE0]))).toBe(true);
    expect(await officeFileRefused(XLS, plain.subarray(0, 3000))).toBe(true);
    expect(await officeFileRefused(XLS, new Uint8Array(0))).toBe(true);
  });

  it('a name whose stored length says something else, a stream longer than its sectors', async () => {
    expect(await officeFileRefused(XLS, patched(good, directory + 128 + 64, [6]))).toBe(true);
    expect(await officeFileRefused(XLS, patched(good, directory + 128 + 120, [0xFF, 0xFF, 0xFF, 0x00]))).toBe(true);
  });

  it('a cut-short sector anywhere but at the end of a stream, where two readers would line up the rest differently', async () => {
    // The workbook with 100 bytes taken out of the middle, put back as a short last sector linked in there.
    const without = new Uint8Array([...workbook.subarray(0, 512), ...workbook.subarray(612)]);
    const base = compoundFile({ Workbook: without });
    const at = new DataView(base.buffer);
    const entry = (at.getUint32(48, true) + 1) * 512 + 128;
    const table = (at.getUint32(76, true) + 1) * 512;
    const start = at.getUint32(entry + 116, true);
    const short = base.length / 512 - 1;
    const file = new Uint8Array([...base, ...workbook.subarray(512, 612)]);
    const view = new DataView(file.buffer);
    view.setUint32(entry + 120, workbook.length, true);
    view.setUint32(table + start * 4, short, true);
    view.setUint32(table + short * 4, start + 1, true);
    expect(await officeFileRefused(XLS, file)).toBe(true);
  });

  it('answers quickly on sectors that go in a circle, and on many names for the same bytes', async () => {
    const table = (header.getUint32(76, true) + 1) * 512;
    const start = header.getUint32(directory + 128 + 116, true);
    const circle = patched(good, table + start * 4, [start, 0, 0, 0]);
    const started = performance.now();
    expect(await officeFileRefused(XLS, circle)).toBe(true);

    // 500 workbooks of their own are read; 500 names for one 4 MB workbook would be 2 GB of reading.
    const many = { Workbook: workbook, ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`S${i}`, { Workbook: workbook }])) };
    expect(await officeFileRefused(XLS, compoundFile(many))).toBe(false);
    const long = new Uint8Array(4_000_000);
    long.set(workbook);
    const shared = compoundFile({ ...many, AA: { Workbook: long } });
    const view = new DataView(shared.buffer);
    const first = (view.getUint32(48, true) + 1) * 512;
    const sizes = Array.from({ length: 1005 }, (_, i) => first + i * 128).filter((e) => view.getUint8(e + 66) === 2);
    const target = sizes.find((e) => view.getUint32(e + 120, true) === long.length)!;
    expect(await officeFileRefused(XLS, shared)).toBe(false);
    for (const e of sizes) for (const field of [116, 120]) view.setUint32(e + field, view.getUint32(target + field, true), true);
    expect(await officeFileRefused(XLS, shared)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

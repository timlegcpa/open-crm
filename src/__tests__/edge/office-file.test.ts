// @vitest-environment node
// What a Word or Excel upload must be before it is stored. Whoever holds a client's
// login chooses every byte, so each trick a zip or its type list allows is tried here.
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { compoundFile, patched, plainWordStream, type Tree } from './fixtures/office/compoundFile';
import { officeFileRefused } from '../../../supabase/functions/_shared/office-file';
import { verifyMagicBytes } from '../../../supabase/functions/_shared/magic-bytes';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const xml = strToU8('<?xml version="1.0"?><x/>');
const TYPES = strToU8(
  '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
  + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
);
const rels = (inner: string) => strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${inner}</Relationships>`);
const pkg = (names: string[]) => zipSync(Object.fromEntries(names.map((n) => [n, n === '[Content_Types].xml' ? TYPES : n.endsWith('.rels') ? rels('') : xml])));
const DOCX_PARTS = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml'];
const XLSX_PARTS = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'];

describe('a .docx or .xlsx must be an Office package, not any zip', () => {
  it('takes a real package of its own kind', async () => {
    expect(await officeFileRefused(DOCX, pkg(DOCX_PARTS))).toBe(false);
    expect(await officeFileRefused(XLSX, pkg(XLSX_PARTS))).toBe(false);
  });

  it('refuses a package of the other kind, a plain zip, a broken zip, and an entry that climbs out', async () => {
    expect(await officeFileRefused(XLSX, pkg(DOCX_PARTS))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg(XLSX_PARTS))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg(['invoice.exe']))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg(['word/document.xml']))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg([...DOCX_PARTS, '../../evil.bat']))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg([...DOCX_PARTS, '/etc/evil']))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg([...DOCX_PARTS, 'word\\..\\evil']))).toBe(true);
    const real = pkg(DOCX_PARTS);
    expect(await officeFileRefused(DOCX, real.subarray(0, real.byteLength - 30))).toBe(true);
    expect(await officeFileRefused(DOCX, new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0, 0, 0, 0]))).toBe(true);
  });

  it('refuses a package that names a part twice, even in another case', async () => {
    expect(await officeFileRefused(DOCX, pkg([...DOCX_PARTS, 'word/Document.xml']))).toBe(true);
  });

  it('refuses a zip whose index and file headers disagree, or whose index is not the size it says', async () => {
    const real = pkg(DOCX_PARTS);
    // The first file's own header names it from byte 30: change one letter there only.
    const renamed = real.slice();
    renamed[30] ^= 0x20;
    expect(await officeFileRefused(DOCX, renamed)).toBe(true);
    // The end record's directory size, one byte too many.
    const end = real.byteLength - 22;
    const longer = real.slice();
    new DataView(longer.buffer).setUint32(end + 12, new DataView(real.buffer).getUint32(end + 12, true) + 1, true);
    expect(await officeFileRefused(DOCX, longer)).toBe(true);
  });

  it('refuses a comment, a second end record inside one, and anything between the index and the end', async () => {
    const real = pkg(DOCX_PARTS);
    const end = real.byteLength - 22;
    const join = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
    const says = (n: number) => { const b = real.slice(end); new DataView(b.buffer).setUint16(20, n, true); return b; };
    expect(await officeFileRefused(DOCX, join(real.subarray(0, end), says(5), strToU8('hello')))).toBe(true);
    // A whole second package in the comment: one reader takes the first index, another the last.
    expect(await officeFileRefused(DOCX, join(real.subarray(0, end), says(real.byteLength), real))).toBe(true);
    expect(await officeFileRefused(DOCX, join(real.subarray(0, end), says(5)))).toBe(true);
    expect(await officeFileRefused(DOCX, join(real, new Uint8Array(4)))).toBe(true);
    expect(await officeFileRefused(DOCX, join(real.subarray(0, end), new Uint8Array(8), real.subarray(end)))).toBe(true);
  });

  it('refuses a package with a file in front that its index does not list', async () => {
    const real = pkg(DOCX_PARTS);
    const view = new DataView(real.buffer, real.byteOffset, real.byteLength);
    const end = real.byteLength - 22;
    const index = view.getUint32(end + 16, true);
    // The real files again, in front; the index still lists only the second set, moved along.
    const out = new Uint8Array([...real.subarray(0, index), ...real]);
    const moved = new DataView(out.buffer);
    for (let at = index * 2; moved.getUint32(at, true) === 0x02014B50; at += 46 + moved.getUint16(at + 28, true) + moved.getUint16(at + 30, true)) {
      moved.setUint32(at + 42, moved.getUint32(at + 42, true) + index, true);
    }
    moved.setUint32(index + end + 16, index * 2, true);
    expect(await officeFileRefused(DOCX, out)).toBe(true);
  });

  it('follows the zip64 form, and refuses one with room left between its records', async () => {
    const real = pkg(DOCX_PARTS);
    const end = real.byteLength - 22;
    const old = new DataView(real.buffer, real.byteOffset, real.byteLength);
    // `marked`: the end record says "see the zip64 one"; some writers leave the true numbers there instead.
    const zip64 = (gap: number, marked = true, off = 0) => {
      const out = new Uint8Array(end + 56 + gap + 20 + 22);
      out.set(real.subarray(0, end));
      const view = new DataView(out.buffer);
      view.setUint32(end, 0x06064B50, true);
      view.setBigUint64(end + 4, 44n, true);
      view.setBigUint64(end + 24, BigInt(old.getUint16(end + 10, true)), true);
      view.setBigUint64(end + 32, BigInt(old.getUint16(end + 10, true)), true);
      view.setBigUint64(end + 40, BigInt(old.getUint32(end + 12, true)), true);
      view.setBigUint64(end + 48, BigInt(old.getUint32(end + 16, true)), true);
      const locator = end + 56 + gap;
      view.setUint32(locator, 0x07064B50, true);
      view.setBigUint64(locator + 8, BigInt(end), true);
      view.setUint32(locator + 16, 1, true);
      view.setUint32(locator + 20, 0x06054B50, true);
      const count = old.getUint16(end + 10, true) + off;
      view.setUint16(locator + 28, marked ? 0xFFFF : count, true);
      view.setUint16(locator + 30, marked ? 0xFFFF : count, true);
      view.setUint32(locator + 32, marked ? 0xFFFFFFFF : old.getUint32(end + 12, true), true);
      view.setUint32(locator + 36, marked ? 0xFFFFFFFF : old.getUint32(end + 16, true), true);
      return out;
    };
    expect(await officeFileRefused(DOCX, zip64(0))).toBe(false);
    expect(await officeFileRefused(DOCX, zip64(8))).toBe(true);
    expect(await officeFileRefused(DOCX, zip64(0, false))).toBe(false);
    expect(await officeFileRefused(DOCX, zip64(0, false, 1))).toBe(true);
  });

  it('takes a comment on a file in the index, as real exports write, but not a second index hidden in one', async () => {
    const parts = Object.fromEntries(DOCX_PARTS.map((n) => [n, n === '[Content_Types].xml' ? TYPES : n.endsWith('.rels') ? rels('') : xml]));
    const noted = zipSync({ ...parts, 'word/z.xml': [xml, { comment: 'x'.repeat(76) }] });
    expect(await officeFileRefused(DOCX, noted)).toBe(false);
    // The last comment runs right up to the end record: a zip64 record and its locator fit there,
    // pointing a reader that always follows them at another list of files.
    const end = noted.byteLength - 22;
    const view = new DataView(noted.buffer, noted.byteOffset, noted.byteLength);
    view.setUint32(end - 76, 0x06064B50, true);
    view.setBigUint64(end - 72, 44n, true);
    view.setBigUint64(end - 44, 1n, true);
    view.setBigUint64(end - 36, 60n, true);
    view.setBigUint64(end - 28, BigInt(end - 136), true);
    view.setUint32(end - 20, 0x07064B50, true);
    view.setBigUint64(end - 12, BigInt(end - 76), true);
    expect(await officeFileRefused(DOCX, noted)).toBe(true);
  });
});

describe('macros: only the .docm and .xlsm types may carry them, and an upload may be neither', () => {
  const types = (extra: string) => strToU8(
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/>'
    + `${extra}</Types>`,
  );
  const office = (extra: string, parts: Record<string, Uint8Array> = {}, level: 0 | 6 = 6) => zipSync({
    '[Content_Types].xml': [types(extra), { level }],
    '_rels/.rels': rels(''),
    'xl/workbook.xml': xml,
    'xl/printerSettings/printerSettings1.bin': new Uint8Array([1, 2, 3]),
    ...parts,
  });
  const MAIN = '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>';

  it('takes a plain workbook, its type list deflated or stored, printer settings and all', async () => {
    expect(verifyMagicBytes(XLSX, office(MAIN))).toBe(true);
    expect(await officeFileRefused(XLSX, office(MAIN))).toBe(false);
    expect(await officeFileRefused(XLSX, office(MAIN, {}, 0))).toBe(false);
  });

  it('refuses a VBA project or macro sheet by its usual name', async () => {
    expect(await officeFileRefused(XLSX, office(MAIN, { 'xl/vbaProject.bin': xml }))).toBe(true);
    expect(await officeFileRefused(DOCX, pkg([...DOCX_PARTS, 'word/vbaProject.bin']))).toBe(true);
    expect(await officeFileRefused(XLSX, office(MAIN, { 'xl/macrosheets/sheet1.xml': xml }))).toBe(true);
  });

  it('refuses one declared in the type list under any name, deflated or stored', async () => {
    const renamed = '<Override PartName="/xl/notes.dat" ContentType="application/vnd.ms-office.vbaProject"/>';
    expect(await officeFileRefused(XLSX, office(MAIN + renamed, { 'xl/notes.dat': xml }))).toBe(true);
    expect(await officeFileRefused(XLSX, office(MAIN + renamed, { 'xl/notes.dat': xml }, 0))).toBe(true);
    const enabled = '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>';
    expect(await officeFileRefused(XLSX, office(enabled))).toBe(true);
    const xlm = '<Override PartName="/xl/a.xml" ContentType="application/vnd.ms-excel.macrosheet+xml"/>';
    expect(await officeFileRefused(XLSX, office(MAIN + xlm))).toBe(true);
  });

  it('leaves alone a macro type no part uses, and refuses one a part does use', async () => {
    // Some writers ship a fixed table of Defaults, macro types among them, for extensions their file never holds.
    const unused = '<Default Extension="vba" ContentType="application/vnd.ms-office.vbaProject"/>';
    expect(await officeFileRefused(XLSX, office(MAIN + unused))).toBe(false);
    expect(await officeFileRefused(XLSX, office(MAIN + unused, { 'xl/notes.vba': xml }))).toBe(true);
    // An Override naming a macro type is refused whether or not its part name matches an entry.
    expect(await officeFileRefused(XLSX, office(MAIN + '<Override PartName="/xl/%6E.dat" ContentType="application/vnd.ms-office.vbaProject"/>'))).toBe(true);
  });

  it('reads only a type list in the shape Office writes, so no XML trick reads differently', async () => {
    const vba = 'ContentType="application/vnd.ms-office.vbaProject"';
    const bin = { 'xl/a.dat': xml };
    // A ">" inside another value would end a tag early for a careless reader, hiding the type after it.
    expect(await officeFileRefused(XLSX, office(`${MAIN}<Override PartName="/xl/a.dat" Note=">" ${vba}/>`, bin))).toBe(true);
    // An attribute whose name ends in "contenttype", ahead of the real one.
    expect(await officeFileRefused(XLSX, office(`${MAIN}<Override x-contenttype="application/xml" PartName="/xl/a.dat" ${vba}/>`, bin))).toBe(true);
    // The same attribute twice, a comment, a CDATA section, an instruction: none is how Office writes it.
    expect(await officeFileRefused(XLSX, office(`${MAIN}<Override PartName="/xl/a.dat" ContentType="application/xml" ${vba}/>`, bin))).toBe(true);
    expect(await officeFileRefused(XLSX, office(`${MAIN}<!-- note -->`))).toBe(true);
    expect(await officeFileRefused(XLSX, office(`${MAIN}<![CDATA[x]]>`))).toBe(true);
    expect(await officeFileRefused(XLSX, office(`${MAIN}<?pi x?>`))).toBe(true);
    // What writers do vary in stays readable: an entry closed by its own end tag, single quotes.
    const longhand = `<Override PartName='/xl/workbook.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'></Override>`;
    expect(await officeFileRefused(XLSX, office(longhand))).toBe(false);
  });

  it('decides quickly on a type list made to be slow to read', async () => {
    const slow = [
      `<?xml version="1.0"?><Types${' '.repeat(900_000)}x`,
      `<?xml version="1.0"?><Types>${'<Default Extension="a" ContentType="b"'.repeat(20_000)}`,
      `<?xml version="1.0"?><Types${' a="b"'.repeat(100_000)} /`,
      `<?xml version="1.0"?><Types>${Array.from({ length: 18_000 }, (_, i) => `<Default Extension="e${i}" ContentType="b"/>`).join('')}</Types>`,
    ];
    for (const body of slow) {
      const started = performance.now();
      expect(await officeFileRefused(XLSX, zipSync({ '[Content_Types].xml': strToU8(body), 'xl/workbook.xml': xml }))).toBe(true);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it('refuses a type list that names a part or an extension twice', async () => {
    const twice = '<Override PartName="/xl/workbook.xml" ContentType="application/xml"/>';
    expect(await officeFileRefused(XLSX, office(MAIN + twice))).toBe(true);
    expect(await officeFileRefused(XLSX, office(MAIN + '<Default Extension="xml" ContentType="text/xml"/>'))).toBe(true);
  });

  it('refuses a package with no main part of its own kind, declared and present', async () => {
    // Office-looking names over a type list that declares nothing.
    expect(await officeFileRefused(DOCX, zipSync(Object.fromEntries(DOCX_PARTS.map((n) => [n, xml]))))).toBe(true);
    expect(await officeFileRefused(XLSX, office(''))).toBe(true);
    const docMain = '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>';
    expect(await officeFileRefused(XLSX, office(docMain))).toBe(true);
    const absent = '<Override PartName="/xl/book.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>';
    expect(await officeFileRefused(XLSX, office(absent))).toBe(true);
  });

  it('refuses a type list that could spell a macro type a plain search would miss', async () => {
    const list = (body: Uint8Array) => zipSync({ '[Content_Types].xml': body, 'xl/workbook.xml': xml });
    // A character reference Office decodes: "&#118;baProject" is vbaProject.
    expect(await officeFileRefused(XLSX, office(MAIN + '<Override PartName="/xl/a.dat" ContentType="application/vnd.ms-office.&#118;baProject"/>'))).toBe(true);
    expect(await officeFileRefused(XLSX, office('<!DOCTYPE Types [<!ENTITY v "vba">]>' + MAIN))).toBe(true);
    const utf16 = new Uint8Array([0xFF, 0xFE, ...Array.from(strToU8('<Types/>')).flatMap((b) => [b, 0])]);
    expect(await officeFileRefused(XLSX, list(utf16))).toBe(true);
    expect(await officeFileRefused(XLSX, list(strToU8('<?xml version="1.0" encoding="UTF-7"?><Types/>')))).toBe(true);
    expect(await officeFileRefused(XLSX, list(new Uint8Array([0x3C, 0xFF, 0xFE, 0x3E])))).toBe(true);
    // What Office itself writes passes: a UTF-8 declaration, with or without the byte-order mark.
    const office8 = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types>${MAIN}</Types>`);
    expect(await officeFileRefused(XLSX, list(office8))).toBe(false);
    expect(await officeFileRefused(XLSX, list(new Uint8Array([0xEF, 0xBB, 0xBF, ...office8])))).toBe(false);
  });

  it('refuses a package whose type list cannot be read, and answers false for any other type', async () => {
    const good = office(MAIN, {}, 0);
    const broken = good.slice();
    // The stored type list's local header, overwritten: the directory still points at it.
    broken.set([0, 0, 0, 0], 0);
    expect(await officeFileRefused(XLSX, broken)).toBe(true);
    expect(await officeFileRefused(XLSX, new Uint8Array([0x50, 0x4B, 0x03, 0x04]))).toBe(true);
    expect(await officeFileRefused('application/pdf', office(MAIN, { 'xl/vbaProject.bin': xml }))).toBe(false);
  });
});

describe('what a plain outer file can bring with it', () => {
  const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const docx = (parts: Record<string, Uint8Array> = {}) => zipSync({
    '[Content_Types].xml': TYPES, '_rels/.rels': rels(''), 'word/document.xml': xml, ...parts,
  });
  const xlsx = (parts: Record<string, Uint8Array> = {}) => zipSync({
    '[Content_Types].xml': TYPES, '_rels/.rels': rels(''), 'xl/workbook.xml': xml, ...parts,
  });
  const link = (type: string, target: string, mode = 'External') =>
    ({ 'word/_rels/settings.xml.rels': rels(`<Relationship Id="rId1" Type="${type}" Target="${target}" TargetMode="${mode}"/>`) });
  const no = async (file: Uint8Array) => expect(await officeFileRefused(DOCX, file)).toBe(true);
  const yes = async (file: Uint8Array) => expect(await officeFileRefused(DOCX, file)).toBe(false);

  /** A compound file that asks for the program with this class id (its first bytes, as stored). */
  const object = (tree: Tree, id: number[] = [0x06, 0x09, 0x02, 0x00]) => {
    const file = compoundFile(tree);
    const root = (new DataView(file.buffer).getUint32(48, true) + 1) * 512;
    return patched(file, root + 80, [...id, 0, 0, 0, 0, 0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
  };
  const word = { WordDocument: plainWordStream() };

  it('takes a chart\'s plain workbook and an old Word object, whatever they are called', async () => {
    await yes(docx({ 'word/embeddings/sheet.xlsx': xlsx(), 'word/embeddings/o.bin': object(word) }));
  });

  it('refuses an embedded file that would be refused by itself, under any name and at any depth', async () => {
    const macro = xlsx({ 'xl/vbaProject.bin': xml });
    await no(docx({ 'word/embeddings/sheet.xlsx': macro }));
    await no(docx({ 'word/media/image1.png': macro }));
    await no(docx({ 'word/embeddings/a.docx': docx({ 'word/embeddings/b.xlsx': macro }) }));
    await no(docx({ 'word/embeddings/other.zip': zipSync({ 'run.exe': xml }) }));
    await no(docx({ 'word/embeddings/o.bin': compoundFile({ '\x01Ole10Native': new Uint8Array(50) }) }));
    await no(docx({ 'word/embeddings/o.bin': compoundFile({ VBA: { dir: new Uint8Array(40) } }) }));
    let deep = docx();
    for (let i = 0; i < 5; i++) deep = docx({ 'word/embeddings/a.docx': deep });
    await no(deep);
  });

  it('refuses a template or object loaded from elsewhere, however it is spelled', async () => {
    await no(docx(link(`${RELS}/attachedTemplate`, 'https://example.com/t.dotm')));
    await no(docx(link(`${RELS}/attachedTemplate`, 'file://server/share/t.dotm')));
    await no(docx(link(`${RELS}/attachedTemplate`, '\\\\server\\share\\t.dotm')));
    await no(docx(link(`${RELS}/oleObject`, 'https://example.com/a')));
    await no(docx(link(`${RELS}/&#97;ttachedTemplate`, 'https://example.com/t.dotm')));
    await no(docx(link(`${RELS}/attachedTemplate`, 'https://example.com/t.dotm', '&#69;xternal')));
  });

  it('refuses a document poured in, and an object that is not wholly recognised', async () => {
    await no(docx(link(`${RELS}/aFChunk`, 'chunk.rtf', 'Internal')));
    await no(docx(link(`${RELS}/subDocument`, 'https://example.com/a.docx')));
    const embed = (o: Uint8Array) => docx({ 'word/embeddings/o.bin': o });
    await no(embed(object({ 'PowerPoint Document': new Uint8Array(50) })));
    await no(embed(object({ ...word, 'PowerPoint Document': new Uint8Array(50) })));
    await no(embed(object({ '\x01Ole': new Uint8Array(20) })));
    await yes(embed(object({ ...word, '\x01Ole': new Uint8Array(20) })));
    await no(embed(object({ ...word, '\x01Ole': new Uint8Array(20).fill(1, 4, 5) })));
  });

  it('refuses an object whose class id names another program than its streams do', async () => {
    const embed = (o: Uint8Array) => docx({ 'word/embeddings/o.bin': o });
    await no(embed(object(word, [0x02, 0xCE, 0x02, 0x00]))); // the old equation editor
    await no(embed(object(word, [0x20, 0x08, 0x02, 0x00]))); // Excel
    await no(embed(compoundFile(word))); // none given
    await no(embed(object({ 'Equation Native': new Uint8Array(50) }, [0x02, 0xCE, 0x02, 0x00])));
  });

  it('refuses a picture or workbook on another machine by its network name', async () => {
    for (const type of ['image', 'externalLinkPath']) {
      for (const target of ['file://server/a', 'file:////server/a', '\\\\server\\a', '//server/a', '\\/server/a', '&#92;&#92;server/a', '%5c%5cserver/a', ' //server/a', '/ /server/a', '/\t/server/a', 'a.xlsx ', '\u00a0//server/a']) {
        await no(docx(link(`${RELS}/${type}`, target)));
      }
      for (const target of ['https://example.com/a?b=1&amp;c=2', 'file:///C:\\a.xlsx', 'Book 2.xlsx', '/Users/a/b.xlsx']) {
        await yes(docx(link(`${RELS}/${type}`, target)));
      }
    }
  });

  it('counts everything it unpacks against one limit, across nested files', async () => {
    const big = rels(`<Relationship Id="a" Type="t" Target="${'x'.repeat(1_000_000)}"/>`);
    const many = (n: number) => docx(Object.fromEntries(Array.from({ length: n }, (_, i) => [`word/_rels/${i}.rels`, big])));
    await yes(many(20));
    await no(many(60));
    await no(docx({ 'word/embeddings/a.docx': many(30), 'word/embeddings/b.docx': many(30) }));
  });

  it('takes web links, linked pictures and the author\'s own template path', async () => {
    await yes(docx(link(`${RELS}/hyperlink`, 'https://example.com/?a=1&amp;b=2')));
    await yes(docx(link(`${RELS}/image`, 'https://example.com/a.png')));
    await yes(docx(link(`${RELS}/attachedTemplate`, 'file:///C:\\Templates\\Letter.dotx')));
  });

  it('answers quickly on a list made of blanks', async () => {
    const blanks = ' '.repeat(1_000_000);
    const started = performance.now();
    for (const list of [blanks, `<Types${blanks}`, `<Types><Default Extension="a"${blanks}/></Types>`]) {
      await no(docx({ '[Content_Types].xml': strToU8(list) }));
    }
    await no(docx({ 'word/_rels/a.rels': strToU8(blanks) }));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// Whether an old .doc or .xls may be stored. Both are "compound files": a small
// file system (sectors, a table that chains them, a directory of named streams
// and storages; [MS-CFB]) with the document in one stream and any macros in
// storages beside it. Pure TypeScript, no Deno or remote import: the browser and the
// tests load it too. Called by `officeFileRefused` in office-file.ts, never on its own.

const DOC = 'application/msword';
const XLS = 'application/vnd.ms-excel';

/** The storages and streams a VBA project is kept in, by either program (uppercased). */
const VBA_NAMES = ['MACROS', 'VBA', '_VBA_PROJECT', '_VBA_PROJECT_CUR', 'PROJECTWM'];
/** Where a locked file keeps its real, unreadable content ([MS-OFFCRYPTO]): behind a password, or a rights licence. */
const LOCKED_NAMES = ['ENCRYPTEDPACKAGE', 'ENCRYPTIONINFO', '\x09DRMCONTENT'];
/** Where a file of any kind is tucked inside: a packaged file (a program, say), or a newer Office file whole. */
const PACKAGED_NAMES = ['\x01OLE10NATIVE', 'PACKAGE'];
/** The old equation editor, whose reader could be made to run code; Microsoft removed it. */
const EQUATION_NAMES = ['EQUATION NATIVE'];
const REFUSED_NAMES = new Set([...VBA_NAMES, ...LOCKED_NAMES, ...PACKAGED_NAMES, ...EQUATION_NAMES]);

/**
 * The programs a file or an object in it may ask for, by class id: whatever its streams
 * are called, this is what opens it. Word and Excel documents and charts, old and newer.
 */
const NO_CLASS = '0'.repeat(32);
const officeClass = (id: string) => `${id}0000000000c000000000000046`;
const WORD_CLASSES = ['060902', '000902'].map(officeClass);
const EXCEL_CLASSES = ['200802', '210802', '100802', '110802'].map(officeClass);
const KNOWN_CLASSES = new Set([NO_CLASS, ...WORD_CLASSES, ...EXCEL_CLASSES, officeClass('030802')]);

/** What no file may hold, at any depth: a refused name, an unknown program, or a link to a file elsewhere. */
function holdsRefused(file: Compound): boolean {
  return file.entries.some((e) => REFUSED_NAMES.has(e.name)
    || (e.type !== 2 && !KNOWN_CLASSES.has(e.classId))
    // [MS-OLEDS] OLEStream: the first flag says the object is a link, not a copy.
    || (e.type === 2 && e.name === '\x01OLE' && (reader(file.read(e)).u32(4) & 1) !== 0));
}

/**
 * True when a .doc or .xls carries macros, is locked with a password (so nobody
 * can tell), is not a plain file of its own kind, or cannot be read with
 * certainty. False only for a file read to the end and found plain.
 *
 * The file's own document must sit at the top of the tree, where the program
 * looks for it, so a plain one tucked inside cannot vouch for the rest. Every
 * other entry is judged too, wherever it hangs: a document embedded in another
 * is held to the same rule. Excel 4.0 macros need no VBA
 * storage: they are a kind of SHEET, so the workbook's own sheet list is read
 * too. Word 95 and older are refused whole: their macros sit inside the
 * document stream in a form nothing here reads.
 */
export function legacyOfficeRefused(mime: string, view: Uint8Array): boolean {
  try {
    const file = readCompound(view);
    if (holdsRefused(file)) return true;
    const streams = file.entries.filter((e) => e.type === 2);
    const word = streams.filter((e) => e.name === 'WORDDOCUMENT');
    const excel = streams.filter((e) => e.name === 'WORKBOOK' || e.name === 'BOOK');
    if (!(mime === DOC ? word : mime === XLS ? excel : []).some((e) => file.top.has(e))) return true;
    return !word.every((e) => plainWord(file, e)) || !excel.every((e) => plainWorkbook(file.read(e)));
  } catch {
    return true;
  }
}

/** What an embedded object may hold: its document, and the streams that draw or describe it. */
// deno-lint-ignore no-control-regex -- the format names its own streams with control characters
const EMBEDDED_KNOWN = /^(worddocument|[01]table|data|workbook|book|\x01ole|\x01compobj|\x02olepres\d{3}|\x03(objinfo|eprint|meta|print|pic)|\x05(document)?summaryinformation)$/i;

/**
 * The same question of an object embedded in a newer Office file. It passes only when it
 * is recognised whole: a plain Word or Excel document at its top, which
 * its class id names too, and nothing in it of a kind not listed above.
 */
export function embeddedObjectRefused(view: Uint8Array): boolean {
  try {
    const file = readCompound(view);
    if (holdsRefused(file)) return true;
    const parts = file.entries.filter((e) => e.type !== 5);
    if (!parts.every((e) => e.type === 2 && file.top.has(e) && EMBEDDED_KNOWN.test(e.name))) return true;
    const named = (...names: string[]) => parts.filter((e) => names.includes(e.name));
    const [word, excel] = [named('WORDDOCUMENT'), named('WORKBOOK', 'BOOK')];
    if (word.length > 0 === excel.length > 0) return true;
    if (!(word.length > 0 ? WORD_CLASSES : EXCEL_CLASSES).includes(file.classId)) return true;
    return !word.every((e) => plainWord(file, e)) || !excel.every((e) => plainWorkbook(file.read(e)));
  } catch {
    return true;
  }
}

/**
 * A Word 97 or later document with no password ([MS-DOC] FibBase) whose template, which
 * Word opens with it and which can bring macros, is not on another machine.
 */
function plainWord(file: Compound, entry: Entry): boolean {
  const stream = file.read(entry);
  const { u16, u32 } = reader(stream);
  const [ENCRYPTED, TABLE_1] = [0x0100, 0x0200];
  if (u16(0) !== 0xA5EC || u16(2) < 0x00C0 || (u16(10) & ENCRYPTED) !== 0) return false;
  // Where the associated strings are (FibRgFcLcb97 fcSttbfAssoc): a place and a length in the table stream.
  const [at, length] = [u32(410), u32(414)];
  if (length === 0) return true;
  const name = (u16(10) & TABLE_1) !== 0 ? '1TABLE' : '0TABLE';
  const tables = file.beside(entry).filter((e) => e.type === 2 && e.name === name);
  if (tables.length !== 1) return false;
  const table = file.read(tables[0]);
  if (at + length > table.byteLength) return false;
  const strings = reader(table.subarray(at, at + length));
  if (strings.u16(0) !== 0xFFFF || strings.u16(4) !== 0) return false;
  if (strings.u16(2) < 2) return true;
  // The second string is the template.
  const second = 6 + 2 + strings.u16(6) * 2;
  let template = '';
  for (let i = 0; i < strings.u16(second); i++) template += String.fromCharCode(strings.u16(second + 2 + i * 2));
  return !/^\s*\/\/|[a-z]{2,}:\//i.test(template.replaceAll('\\', '/'));
}

/**
 * A workbook with no password whose every sheet is a worksheet or a chart
 * ([MS-XLS] BoundSheet8, BOF). It is read record by record to its end, so a
 * macro sheet the sheet list leaves out is found as well, and each sheet must
 * open, where the list says it starts, as the kind the list says it is.
 */
function plainWorkbook(stream: Uint8Array): boolean {
  const { u8, u16, u32 } = reader(stream);
  const [BOF, EOF, BOUND_SHEET, FILE_PASS] = [0x0809, 0x000A, 0x0085, 0x002F];
  const [WORKBOOK, WORKSHEET, CHART] = [0x0005, 0x0010, 0x0020];
  const starts = new Map<number, number>();
  const listed: Array<[at: number, kind: number]> = [];
  let inWorkbookPart = true;
  for (let at = 0; at < stream.byteLength; at += 4 + u16(at + 2)) {
    // Zeros after the last record are padding, all the way to the end or not at all.
    if (!inWorkbookPart && !stream[at] && !stream[at + 1]) {
      if (stream.subarray(at).some((b) => b !== 0)) return false;
      break;
    }
    const record = u16(at);
    const length = u16(at + 2);
    if (length > 8224 || at + 4 + length > stream.byteLength) return false;
    if (at === 0 || record === BOF) {
      if (record !== BOF || length < 4) return false;
      const kind = u16(at + 6);
      if (at === 0 ? kind !== WORKBOOK : inWorkbookPart || (kind !== WORKSHEET && kind !== CHART)) return false;
      starts.set(at, kind);
    } else if (record === FILE_PASS) {
      return false; // everything after it is encrypted
    } else if (record === EOF) {
      inWorkbookPart = false;
    } else if (record === BOUND_SHEET) {
      if (!inWorkbookPart) return false;
      listed.push([u32(at + 4), u8(at + 9)]);
    }
  }
  return !inWorkbookPart && listed.length > 0
    && listed.every(([at, kind]) => (kind === 0 && starts.get(at) === WORKSHEET) || (kind === 2 && starts.get(at) === CHART));
}

/** Little-endian reads; one out of range throws, which refuses the file. */
function reader(view: Uint8Array) {
  const data = new DataView(view.buffer, view.byteOffset, view.byteLength);
  return {
    u8: (at: number) => data.getUint8(at),
    u16: (at: number) => data.getUint16(at, true),
    u32: (at: number) => data.getUint32(at, true),
  };
}

interface Entry { name: string; type: number; classId: string; start: number; size: number; left: number; right: number; child: number }

interface Compound {
  entries: Entry[];
  /** The program the whole file asks for. */
  classId: string;
  /** What sits at its top level. */
  top: Set<Entry>;
  /** Everything in the same storage as an entry, itself included. */
  beside: (e: Entry) => Entry[];
  read: (e: Entry) => Uint8Array;
}

/** The directory of a compound file and a way to read its streams. THROWS on anything malformed. */
function readCompound(view: Uint8Array): Compound {
  const { u16, u32 } = reader(view);
  const bad = (): never => { throw new Error('not a plain compound file'); };
  const END = 0xFFFFFFFE;
  const NONE = 0xFFFFFFFF;
  const MINI_CUTOFF = 4096;

  const version = u16(26);
  const shift = u16(30);
  if (u32(0) !== 0xE011CFD0 || u32(4) !== 0xE11AB1A1 || u16(28) !== 0xFFFE) bad();
  if (!(version === 3 && shift === 9) && !(version === 4 && shift === 12)) bad();
  if (u16(32) !== 6 || u32(56) !== MINI_CUTOFF) bad();
  const sectorSize = 1 << shift;
  const perSector = sectorSize / 4;
  const sectors = Math.ceil(view.byteLength / sectorSize) - 1;
  const offsetOf = (sector: number) => (sector < sectors ? (sector + 1) * sectorSize : bad());

  // Streams never share a sector, so an honest file never makes this read more
  // than it holds. One that points many names at the same bytes stops here.
  let budget = view.byteLength + sectorSize;
  const spend = (bytes: number) => { if ((budget -= bytes) < 0) bad(); };

  // Where the sector table itself is: 109 places in the header, the rest chained.
  const tableCount = u32(44);
  if (tableCount > sectors) bad();
  const table: number[] = [];
  for (let i = 0; i < 109 && table.length < tableCount; i++) table.push(u32(76 + i * 4));
  for (let next = u32(68); table.length < tableCount; ) {
    const at = offsetOf(next);
    spend(sectorSize);
    for (let i = 0; i < perSector - 1 && table.length < tableCount; i++) table.push(u32(at + i * 4));
    next = u32(at + sectorSize - 4);
  }
  const after = (sector: number) => u32(offsetOf(table[Math.floor(sector / perSector)] ?? bad()) + (sector % perSector) * 4);

  /** A chain's bytes, joined. The file's last sector may be cut short, as some writers leave it, but only to end a chain. */
  const chain = (start: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    for (let s = start; s !== END; s = after(s)) {
      const at = offsetOf(s);
      spend(sectorSize);
      if (at + sectorSize > view.byteLength && after(s) !== END) bad();
      parts.push(view.subarray(at, at + sectorSize));
    }
    return join(parts);
  };

  const directory = chain(u32(48));
  const dir = reader(directory);
  const slots: Array<Entry | null> = [];
  for (let at = 0; at + 128 <= directory.byteLength; at += 128) {
    const type = dir.u8(at + 66);
    const length = dir.u16(at + 64);
    if (type === 0 && length === 0) { slots.push(null); continue; }
    // A storage, a stream, or the root, which is the first and the only one.
    if (type !== (slots.length === 0 ? 5 : 1) && !(slots.length > 0 && type === 2)) bad();
    let name = '';
    for (let i = 0; i < 32 && dir.u16(at + i * 2) !== 0; i++) name += String.fromCharCode(dir.u16(at + i * 2));
    // The name is stored with its length: two readings of one name is a file made to have two.
    if (length !== (name.length + 1) * 2) bad();
    if (version === 4 && dir.u32(at + 124) !== 0) bad();
    slots.push({
      name: name.toUpperCase(), type, classId: Array.from(directory.subarray(at + 80, at + 96), (b) => b.toString(16).padStart(2, '0')).join(''),
      start: dir.u32(at + 116), size: dir.u32(at + 120),
      left: dir.u32(at + 68), right: dir.u32(at + 72), child: dir.u32(at + 76),
    });
  }
  const root = slots[0] ?? bad();

  // What each storage holds: its child, and everything beside that one. An entry two
  // places claim is a file made to be read two ways, and would make this walk long.
  const home = new Map<Entry, Set<Entry>>();
  const contents = (storage: Entry): Set<Entry> => {
    const held = new Set<Entry>();
    for (const waiting = [storage.child]; waiting.length > 0; ) {
      const at = waiting.pop()!;
      if (at === NONE) continue;
      const entry = slots[at] ?? bad();
      if (home.has(entry)) bad();
      home.set(entry, held);
      held.add(entry);
      waiting.push(entry.left, entry.right);
    }
    return held;
  };
  const top = contents(root);
  for (const slot of slots) if (slot?.type === 1) contents(slot);

  // Streams under 4 KB are packed into 64-byte pieces of the root entry's own stream.
  // They lie inside bytes already paid for, so they are held to a budget of their own.
  let mini: { bytes: Uint8Array; next: Uint8Array; left: number } | null = null;
  const miniChain = (start: number): Uint8Array => {
    if (!mini) {
      const bytes = chain(root.start);
      mini = { bytes, next: chain(u32(60)), left: bytes.byteLength };
    }
    const { bytes, next } = mini;
    const links = reader(next);
    const parts: Uint8Array[] = [];
    for (let s = start; s !== END; s = links.u32(s * 4)) {
      if ((s + 1) * 64 > bytes.byteLength || (mini.left -= 64) < 0) bad();
      parts.push(bytes.subarray(s * 64, (s + 1) * 64));
    }
    return join(parts);
  };

  return {
    entries: slots.filter((e) => e !== null),
    classId: root.classId,
    top,
    beside: (e) => [...(home.get(e) ?? bad())],
    read: (e) => {
      const bytes = e.size < MINI_CUTOFF ? miniChain(e.start) : chain(e.start);
      return bytes.byteLength >= e.size ? bytes.subarray(0, e.size) : bad();
    },
  };
}

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

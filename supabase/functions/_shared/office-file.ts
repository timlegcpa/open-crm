// Whether a Word or Excel upload may be stored, read from the file itself. The first bytes
// (magic-bytes.ts) only say "a zip" or "an old Office file"; this reads far enough in to
// tell a plain document from one that carries macros, is locked with a password, or is
// some other zip under an Office name.
//
// Pure TypeScript with no Deno or remote import: the upload function and the browser's own
// check both load it, so the two answer alike.

import { embeddedObjectRefused, legacyOfficeRefused } from './legacy-office.ts';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * True when a Word or Excel file must not be stored: it carries macros, is not a plain
 * file of its own kind, or cannot be read well enough to tell. Always false for any other
 * type. Call it on the WHOLE file, after `verifyMagicBytes` has passed it.
 */
export async function officeFileRefused(mime: string, bytes: ArrayBuffer | Uint8Array): Promise<boolean> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return await refused(mime, view, { bytes: MAX_INFLATED_BYTES, entries: MAX_ENTRIES }, 0);
}

/** What one upload may cost, embedded files included: entries looked at, bytes unpacked, files within files. */
interface Budget { bytes: number; entries: number }
const MAX_ENTRIES = 10_000;
const MAX_INFLATED_BYTES = 50 * 1024 * 1024;
const MAX_DEPTH = 3;
const MAX_XML_BYTES = 1024 * 1024;

async function refused(mime: string, view: Uint8Array, budget: Budget, depth: number): Promise<boolean> {
  if ((mime === DOCX || mime === XLSX) && !isOfficePackage(mime, view)) return true;
  if (await containsMacros(mime, view, budget)) return true;
  if (mime !== DOCX && mime !== XLSX) return false;
  const entries = zipEntries(view);
  if (!entries || (budget.entries -= entries.length) < 0) return true;
  for (const entry of entries) {
    if (/\.rels$/i.test(entry.name) && (await loadsOtherContent(view, entry, budget))) return true;
    if (await embeddedRefused(view, entry, budget, depth)) return true;
  }
  return false;
}

/**
 * Whether a part is itself an Office file that would be refused as an upload. Told by its
 * first bytes, never its name: opening the outer file offers the inner one just the same.
 * A chart's own plain workbook passes; any other kind of package does not.
 */
async function embeddedRefused(view: Uint8Array, entry: ZipEntry, budget: Budget, depth: number): Promise<boolean> {
  const head = await zipEntryHead(view, entry);
  if (!head) return true;
  const starts = (sig: number[]) => sig.every((b, i) => head[i] === b);
  const zip = starts([0x50, 0x4b, 0x03, 0x04]);
  if (!zip && !starts([0xd0, 0xcf, 0x11, 0xe0])) return false;
  if (depth >= MAX_DEPTH) return true;
  const inner = await spend(view, entry, budget.bytes, budget);
  if (!inner) return true;
  if (!zip) return embeddedObjectRefused(inner);
  return (await refused(isOfficePackage(DOCX, inner) ? DOCX : XLSX, inner, budget, depth + 1));
}

/** Followed only when a person clicks it. */
const HYPERLINK = /\/hyperlink$/;
/** Loaded with the file but holding no code: a linked picture, another workbook's values. */
const LINKED_DATA = /\/(image|externallinkpath|xlpathmissing|xlstartup|xlalternatestartup|xllibrary)$/;
/** Another whole document poured into this one as it opens, in whatever format it likes. */
const POURED_IN = /\/(afchunk|subdocument)$/;
/** A path on the reader's own drive: Word records the author's template this way in ordinary files. */
const LOCAL_TARGET = /^file:\/\/\/[a-z]:/;
/**
 * Where linked data may be: the web, the reader's own drive, or beside the file. Never
 * another machine by its network name, which would hand it the reader's sign-in.
 */
const DATA_TARGET = /^(https?:\/\/|file:\/\/\/[a-z]:|[a-z]:[\\/]|\/?[^\s\\/:&%][^\\:&]*$)/;
// deno-lint-ignore no-control-regex -- blanks and control characters some readers trim or drop
const HIDDEN_IN_TARGET = /^\s|\s$|[\u0000-\u001f\u007f]/;

/**
 * Whether a relationships part has Office load something this check never sees: a
 * template or object elsewhere, or a document in another format poured in. Read only in the shape
 * Office writes; an unreadable part answers true.
 */
async function loadsOtherContent(view: Uint8Array, entry: ZipEntry, budget: Budget): Promise<boolean> {
  const xml = await spend(view, entry, MAX_XML_BYTES, budget);
  const text = xml ? utf8Xml(xml)?.toLowerCase() : null;
  if (!text || LONG_GAP.test(text) || !RELATIONSHIP_LIST.test(text)) return true;
  for (const [tag] of text.matchAll(RELATIONSHIP_TAG)) {
    const attrs = attributes(tag);
    if (!attrs) return true;
    const mode = attrs.get('targetmode') ?? 'internal';
    const type = attrs.get('type') ?? '';
    // A character reference could spell a word this reads otherwise.
    if (mode.includes('&') || type.includes('&')) return true;
    if (POURED_IN.test(type)) return true;
    if (mode === 'internal' || HYPERLINK.test(type)) continue;
    const target = attrs.get('target') ?? '';
    if (HIDDEN_IN_TARGET.test(target) || !(LINKED_DATA.test(type) ? DATA_TARGET : LOCAL_TARGET).test(target)) return true;
  }
  return false;
}

/**
 * Whether a zip is an Office package of its own kind: its index lists
 * `[Content_Types].xml` and a `word/` or `xl/` part, no name twice, and no entry names a
 * path outside the package.
 */
function isOfficePackage(mime: string, view: Uint8Array): boolean {
  const entries = zipEntries(view);
  if (!entries) return false;
  // Office reads part names without regard to case, so two that differ only in case are
  // one name twice, and which of them it reads is not ours to know.
  const names = entries.map((e) => e.name.toLowerCase());
  const part = mime === DOCX ? 'word/' : 'xl/';
  return new Set(names).size === names.length
    && names.includes(CONTENT_TYPES)
    && names.some((n) => n.startsWith(part))
    && !names.some((n) => n.startsWith('/') || n.includes('\\') || n.split('/').includes('..'));
}

const CONTENT_TYPES = '[content_types].xml';

/** The type a package's main part carries, by the package's own type. */
const MAIN_PART_TYPE: Record<string, string> = {
  [DOCX]: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  [XLSX]: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
};

/**
 * Whether a Word or Excel file carries macros, or is not a plain file of its
 * own kind, or cannot be read well enough to tell. An old .doc or .xls is
 * judged by `legacyOfficeRefused`; the rest of this is about .docx and .xlsx. Only the .docm and .xlsm
 * types may hold macros, and an upload may be neither, so one inside a .docx
 * or .xlsx is a file made to look like something it is not.
 *
 * Office gives each part the type `[Content_Types].xml` names for it: its own
 * Override, else the Default for its extension. A part is refused when that
 * type is a macro one (a VBA project, a macro-enabled document, an Excel 4.0
 * macro sheet), whatever the part is called, and so is any Override naming a
 * macro type, so no spelling of a part name slips one past. A Default no part
 * uses is left alone: some writers ship a fixed table that lists macro types
 * for extensions their file never holds. The usual macro part names are
 * refused too, and a type list that names one part or extension twice, since
 * which entry Office reads is not ours to know. So is a type list in any shape
 * but the one Office writes (a comment, a CDATA section, an instruction, a
 * `<` or `>` inside a value, an attribute twice), since an XML reader could
 * read it otherwise than this does. The main part of the file's
 * own kind (a Word document's, a workbook's) must be present, as in every real
 * .docx and .xlsx. Any other type answers false.
 */
async function containsMacros(mime: string, bytes: ArrayBuffer | Uint8Array, budget: Budget): Promise<boolean> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (mime === 'application/msword' || mime === 'application/vnd.ms-excel') return legacyOfficeRefused(mime, view);
  if (mime !== DOCX && mime !== XLSX) return false;
  const entries = zipEntries(view);
  if (!entries) return true;
  if (entries.some((e) => /(^|\/)vbaProject\.bin$/i.test(e.name) || /(^|\/)macrosheets\//i.test(e.name))) return true;
  const types = entries.find((e) => e.name.toLowerCase() === CONTENT_TYPES);
  const xml = types ? await spend(view, types, MAX_XML_BYTES, budget) : null;
  const text = xml ? plainUtf8Xml(xml)?.toLowerCase() : null;
  if (!text) return true;

  // Only the shape Office writes is read at all: so no comment, section,
  // instruction or odd attribute can make this reading differ from Office's.
  if (LONG_GAP.test(text) || !TYPE_LIST.test(text)) return true;
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const defaultTags = new Map<string, string>();
  for (const [tag, kind] of text.matchAll(TYPE_TAG)) {
    const attrs = attributes(tag);
    if (!attrs) return true;
    const type = attrs.get('contenttype') ?? '';
    const [map, key] = kind === 'default'
      ? [defaults, attrs.get('extension')]
      : [overrides, attrs.get('partname')?.replace(/^\//, '')];
    if (key === undefined || map.has(key)) return true;
    if (kind === 'override' && MACRO_TYPE.test(type)) return true;
    map.set(key, type);
    if (kind === 'default') defaultTags.set(tag, key);
  }
  const typeOf = (name: string) => {
    const file = name.slice(name.lastIndexOf('/') + 1);
    return overrides.get(name) ?? (file.includes('.') ? defaults.get(file.slice(file.lastIndexOf('.') + 1)) : undefined);
  };
  const parts = entries.map((e) => e.name.toLowerCase()).filter((n) => !n.endsWith('/'));
  if (parts.some((n) => MACRO_TYPE.test(typeOf(n) ?? ''))) return true;
  // The backstop: a macro type anywhere but in a Default no part uses is refused,
  // whatever the reading above made of it.
  const extensions = new Set(parts.map((n) => n.slice(n.lastIndexOf('/') + 1)).filter((f) => f.includes('.')).map((f) => f.slice(f.lastIndexOf('.') + 1)));
  const rest = text.replace(TYPE_TAG, (tag) => { const ext = defaultTags.get(tag); return ext !== undefined && !extensions.has(ext) ? '' : tag; });
  if (MACRO_TYPE.test(rest)) return true;
  return !parts.some((n) => typeOf(n) === MAIN_PART_TYPE[mime]);
}

/** A tag's attributes, or null when one is given twice. */
function attributes(tag: string): Map<string, string> | null {
  const attrs = new Map<string, string>();
  for (const [, name, , dq, sq] of tag.matchAll(ATTRIBUTE)) {
    if (attrs.has(name)) return null;
    attrs.set(name, dq ?? sq);
  }
  return attrs;
}

/**
 * A run of blanks no writer leaves. Refused before the patterns below are tried: they
 * look for blanks from every place a run could start, so one long run would cost its
 * length squared.
 */
const LONG_GAP = /\s{100}/;

/** One Default or Override entry of a type list (lowercased text). */
const TYPE_TAG = /<(?:[a-z_][a-z0-9_.-]*:)?(default|override)\b[^>]*>/g;
const MACRO_TYPE = /vbaproject|macroenabled|macrosheet/;
/** One attribute: a name, then a quoted value with no quote, `<` or `>` in it (lowercased text). */
const ATTRIBUTE = /\s+([a-z_][a-z0-9_.:-]*)\s*=\s*("([^"<>]*)"|'([^'<>]*)')/g;
const ATTRS = String.raw`(?:\s+[a-z_][a-z0-9_.:-]*\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*`;
const PREFIX = String.raw`(?:[a-z_][a-z0-9_.-]*:)?`;
/** A whole part as Office writes one, lowercased: declaration, the list, its entries, nothing else. */
const listOf = (list: string, entry: string) => new RegExp(String.raw`^\ufeff?\s*(?:<\?xml${ATTRS}\s*\?>\s*)?<${PREFIX}${list}${ATTRS}\s*`
  + String.raw`(?:/>|>(?:\s*<${PREFIX}(?:${entry})${ATTRS}\s*(?:/>|>\s*</${PREFIX}(?:${entry})\s*>))*`
  + String.raw`\s*</${PREFIX}${list}\s*>)\s*$`);
const TYPE_LIST = listOf('types', 'default|override');
const RELATIONSHIP_LIST = listOf('relationships', 'relationship');
const RELATIONSHIP_TAG = /<(?:[a-z_][a-z0-9_.-]*:)?relationship\b[^>]*>/g;

/**
 * An XML part as text, only when the words in it can be read as they stand:
 * UTF-8, no other encoding declared, no NUL, no DOCTYPE or entity, and no `&`
 * at all, because a character reference ("&#118;baProject") would spell a
 * word Office reads and a plain search does not. Office writes the type list
 * as plain UTF-8 with none of these, so null is a file that is not Office's.
 */
function plainUtf8Xml(bytes: Uint8Array): string | null {
  const text = utf8Xml(bytes);
  return text === null || text.includes('&') ? null : text;
}

/** The same, but `&` may stand: a web address holds it. The caller judges what it could spell. */
function utf8Xml(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 2 && ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF))) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const declared = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']*)["']/i.exec(text)?.[1].toLowerCase();
  if (declared !== undefined && declared !== 'utf-8' && declared !== 'utf8') return null;
  if (text.includes('\0') || /<!(doctype|entity)/i.test(text)) return null;
  return text;
}

interface ZipEntry { name: string; method: number; compressed: number; local: number }

/** Little-endian reads over the bytes; one out of range throws. */
function littleEndian(view: Uint8Array) {
  const data = new DataView(view.buffer, view.byteOffset, view.byteLength);
  return {
    u16: (at: number) => data.getUint16(at, true),
    u32: (at: number) => data.getUint32(at, true),
    u64: (at: number) => Number(data.getBigUint64(at, true)),
  };
}

/**
 * The entries in a zip's central directory, or null when it cannot be read.
 * The directory is found from its end record, as every zip reader finds it,
 * and the zip64 forms are followed. The end record must be the file's last
 * bytes, with no comment: a comment can hold a second end record, and which
 * one Office follows is not ours to know. The directory must run right up to
 * its end record and fill exactly the size it gives, the first file must start
 * the package, and each entry's own header must carry the same name. (An
 * entry's own comment is fine: real exports write them.) The zip64 record, when
 * there is one, is read whether or not the end record points to it, because
 * some writers add one to every file and some readers always follow it; the two
 * must agree.
 */
function zipEntries(view: Uint8Array): ZipEntry[] | null {
  try {
    const { u16, u32, u64 } = littleEndian(view);
    const end = view.byteLength - 22;
    if (u32(end) !== 0x06054B50 || u16(end + 20) !== 0) return null;
    let directoryEnd = end;
    let count = u16(end + 10);
    let size = u32(end + 12);
    let offset = u32(end + 16);
    const locator = end - 20;
    if (locator >= 0 && u32(locator) === 0x07064B50) {
      const record = u64(locator + 8);
      if (u32(record) !== 0x06064B50 || record + 12 + u64(record + 4) !== locator) return null;
      directoryEnd = record;
      const [count64, size64, offset64] = [u64(record + 32), u64(record + 40), u64(record + 48)];
      if (count !== 0xFFFF && count !== count64) return null;
      if (size !== 0xFFFFFFFF && size !== size64) return null;
      if (offset !== 0xFFFFFFFF && offset !== offset64) return null;
      [count, size, offset] = [count64, size64, offset64];
    }
    if (offset + size !== directoryEnd) return null;
    const entries: ZipEntry[] = [];
    let at = offset;
    for (let k = 0; k < count; k++) {
      if (u32(at) !== 0x02014B50) return null;
      const nameEnd = at + 46 + u16(at + 28);
      const extraEnd = nameEnd + u16(at + 30);
      if (extraEnd > view.byteLength) return null;
      const uncompressed = u32(at + 24);
      let compressed = u32(at + 20);
      let local = u32(at + 42);
      // zip64: the true values sit in extra field 1, only those that overflowed, in this order.
      for (let e = nameEnd; e + 4 <= extraEnd; e += 4 + u16(e + 2)) {
        if (u16(e) !== 0x0001) continue;
        let f = e + 4;
        if (uncompressed === 0xFFFFFFFF) f += 8;
        if (compressed === 0xFFFFFFFF) { compressed = u64(f); f += 8; }
        if (local === 0xFFFFFFFF) local = u64(f);
        break;
      }
      const name = view.subarray(at + 46, nameEnd);
      const localName = view.subarray(local + 30, local + 30 + u16(local + 26));
      if (u32(local) !== 0x04034B50 || localName.byteLength !== name.byteLength || !localName.every((b, i) => b === name[i])) return null;
      entries.push({ name: String.fromCharCode(...name), method: u16(at + 10), compressed, local });
      at = extraEnd + u16(at + 32);
    }
    return at === directoryEnd && entries.some((e) => e.local === 0) ? entries : null;
  } catch {
    return null;
  }
}

/** `zipEntryBytes`, paid for out of the upload's budget. */
async function spend(view: Uint8Array, entry: ZipEntry, max: number, budget: Budget): Promise<Uint8Array | null> {
  const bytes = await zipEntryBytes(view, entry, Math.min(max, budget.bytes));
  if (bytes) budget.bytes -= bytes.byteLength;
  return bytes;
}

/** One entry's first bytes (8, or all of a shorter one), or null when it cannot be read. */
async function zipEntryHead(view: Uint8Array, entry: ZipEntry): Promise<Uint8Array | null> {
  try {
    const { u16 } = littleEndian(view);
    const start = entry.local + 30 + u16(entry.local + 26) + u16(entry.local + 28);
    const raw = view.subarray(start, start + entry.compressed);
    if (raw.byteLength !== entry.compressed) return null;
    if (entry.method === 0) return raw.subarray(0, 8);
    if (entry.method !== 8) return null;
    const reader = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const head: number[] = [];
    while (head.length < 8) {
      const { done, value } = await reader.read();
      if (done) return new Uint8Array(head);
      head.push(...value.subarray(0, 8 - head.length));
    }
    await reader.cancel();
    return new Uint8Array(head);
  } catch {
    return null;
  }
}

/** One entry's contents, at most `max` bytes once inflated, or null when it cannot be read. */
async function zipEntryBytes(view: Uint8Array, entry: ZipEntry, max: number): Promise<Uint8Array | null> {
  try {
    const { u16, u32 } = littleEndian(view);
    if (u32(entry.local) !== 0x04034B50) return null;
    const start = entry.local + 30 + u16(entry.local + 26) + u16(entry.local + 28);
    const raw = view.subarray(start, start + entry.compressed);
    if (raw.byteLength !== entry.compressed) return null;
    if (entry.method === 0) return raw.byteLength <= max ? raw : null;
    if (entry.method !== 8) return null;
    const reader = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

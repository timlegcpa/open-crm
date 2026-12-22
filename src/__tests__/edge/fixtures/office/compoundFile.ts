// Test files only: packs named streams and storages into an old Office container
// ([MS-CFB] version 3), written apart from the reader it tests. LibreOffice opens
// what it makes, which is what says the layout is right.

export type Tree = { [name: string]: Uint8Array | Tree };

const FREE = 0xFFFFFFFF;
const END = 0xFFFFFFFE;
const TABLE = 0xFFFFFFFD;
const SECTOR = 512;

interface Node { name: string; type: 1 | 2 | 5; data: Uint8Array; child: number; right: number; start: number }

export function compoundFile(tree: Tree): Uint8Array {
  const nodes: Node[] = [{ name: 'Root Entry', type: 5, data: new Uint8Array(0), child: FREE, right: FREE, start: END }];
  const add = (branch: Tree, parent: number) => {
    // Siblings are ordered by length, then by capital letters; a chain to the right is a valid tree.
    const names = Object.keys(branch).sort((a, b) => a.length - b.length || (a.toUpperCase() < b.toUpperCase() ? -1 : 1));
    let previous = -1;
    for (const name of names) {
      const value = branch[name];
      const leaf = value instanceof Uint8Array;
      const index = nodes.push({ name, type: leaf ? 2 : 1, data: leaf ? value : new Uint8Array(0), child: FREE, right: FREE, start: leaf ? END : 0 }) - 1;
      if (previous < 0) nodes[parent].child = index; else nodes[previous].right = index;
      previous = index;
      if (!leaf) add(value, index);
    }
  };
  add(tree, 0);

  // Streams under 4096 bytes share one stream of 64-byte pieces, which the root entry owns.
  const small = nodes.filter((n) => n.type === 2 && n.data.length > 0 && n.data.length < 4096);
  const miniTable: number[] = [];
  const miniBytes: number[] = [];
  for (const node of small) {
    node.start = miniTable.length;
    const pieces = Math.ceil(node.data.length / 64);
    for (let i = 0; i < pieces; i++) miniTable.push(i === pieces - 1 ? END : miniTable.length + 1);
    miniBytes.push(...node.data, ...new Array(pieces * 64 - node.data.length).fill(0));
  }
  nodes[0].data = Uint8Array.from(miniBytes);

  const table: number[] = [];
  const body: Uint8Array[] = [];
  const place = (data: Uint8Array): number => {
    if (data.length === 0) return END;
    const start = table.length;
    const count = Math.ceil(data.length / SECTOR);
    const padded = new Uint8Array(count * SECTOR);
    padded.set(data);
    body.push(padded);
    for (let i = 0; i < count; i++) table.push(i === count - 1 ? END : table.length + 1);
    return start;
  };
  for (const node of nodes) if (node.type === 5 || (node.type === 2 && node.data.length >= 4096)) node.start = place(node.data);
  const miniStart = place(words(miniTable, 128));

  const directory = new Uint8Array(Math.ceil(nodes.length / 4) * SECTOR);
  const dir = new DataView(directory.buffer);
  for (let i = 0; i < directory.length / 128; i++) {
    const node = nodes[i];
    for (const at of [68, 72, 76]) dir.setUint32(i * 128 + at, FREE, true);
    if (!node) continue;
    for (let c = 0; c < node.name.length; c++) dir.setUint16(i * 128 + c * 2, node.name.charCodeAt(c), true);
    dir.setUint16(i * 128 + 64, (node.name.length + 1) * 2, true);
    dir.setUint8(i * 128 + 66, node.type);
    dir.setUint8(i * 128 + 67, 1);
    dir.setUint32(i * 128 + 72, node.right, true);
    dir.setUint32(i * 128 + 76, node.child, true);
    dir.setUint32(i * 128 + 116, node.start, true);
    dir.setUint32(i * 128 + 120, node.data.length, true);
  }
  const directoryStart = place(directory);

  let tableSectors = 1;
  while (tableSectors * 128 < table.length + tableSectors) tableSectors++;
  if (tableSectors > 109) throw new Error('too big for this test helper');
  const tableStart = table.length;
  for (let i = 0; i < tableSectors; i++) table.push(TABLE);
  body.push(words(table, 128));

  const header = new Uint8Array(SECTOR);
  const head = new DataView(header.buffer);
  header.set([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]);
  head.setUint16(24, 0x3E, true);
  head.setUint16(26, 3, true);
  head.setUint16(28, 0xFFFE, true);
  head.setUint16(30, 9, true);
  head.setUint16(32, 6, true);
  head.setUint32(44, tableSectors, true);
  head.setUint32(48, directoryStart, true);
  head.setUint32(56, 4096, true);
  head.setUint32(60, miniStart, true);
  head.setUint32(64, miniStart === END ? 0 : Math.ceil(miniTable.length / 128), true);
  head.setUint32(68, END, true);
  for (let i = 0; i < 109; i++) head.setUint32(76 + i * 4, i < tableSectors ? tableStart + i : FREE, true);

  const out = new Uint8Array(SECTOR + body.reduce((n, b) => n + b.length, 0));
  out.set(header);
  let at = SECTOR;
  for (const part of body) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Numbers as 32-bit words, filled out to whole sectors of `per` words with "free". */
function words(values: number[], per: number): Uint8Array {
  const all = new Uint32Array(Math.ceil(values.length / per) * per).fill(FREE);
  all.set(values);
  return new Uint8Array(all.buffer);
}

/** The Workbook stream of a file LibreOffice wrote: it lays the sectors out in order. */
export function workbookStream(file: Uint8Array): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const entry = (view.getUint32(48, true) + 1) * SECTOR + 128;
  const start = (view.getUint32(entry + 116, true) + 1) * SECTOR;
  return file.slice(start, start + view.getUint32(entry + 120, true));
}

/** The start of a Word 97 text stream ([MS-DOC] FibBase): its mark, its version, no flags. */
export function plainWordStream(): Uint8Array {
  const stream = new Uint8Array(4608);
  stream.set([0xEC, 0xA5, 0xC1, 0x00]);
  return stream;
}

export function patched(bytes: Uint8Array, at: number, values: number[]): Uint8Array {
  const out = bytes.slice();
  out.set(values, at);
  return out;
}

// @vitest-environment node
// Every read of a stored document goes through _shared/document-door.ts, which refuses one
// a virus was found in. This finds the readers in the source rather than trusting a list: any
// use of Supabase Storage that is not plainly a write, a listing or a removal is a read, and a
// read anywhere but the door fails.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDocumentDoor, isDocumentLocked, type DoorClient } from '../../supabase/functions/_shared/document-door';

const DOOR = 'supabase/functions/_shared/document-door.ts';
/** The owner's browser signs draft page links itself; Storage's own policy asks the lock (0026, tested in db/documentScan.test.ts). */
const POLICY_COVERED: Record<string, string> = { 'src/features/esign/api.ts': "storage.from('esign-working').createSignedUrls(" };

/** `storage.from(x)` followed by anything but upload, remove or list; or Storage's REST address written out (a public address opens only a public bucket, which neither of these is). */
const READS = [/\bstorage\s*\??\.\s*from\([^)]*\)(?!\s*\??\.\s*(?:upload|remove|list)\()[^\n]*/g, /storage\/v1\/(?!object\/public\/)[^\n]*/g, /\{[^}\n]*\bstorage\b[^}\n]*\}\s*=\s*(?:service|server|client|getSupabase)[^\n]*/g];

const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
const reads = (text: string): string[] => READS.flatMap((re) => [...code(text).matchAll(re)].map((m) => m[0]));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === '__tests__' || entry === 'node_modules' ? [] : files(path);
    return /\.(ts|tsx|mjs|js)$/.test(entry) ? [path] : [];
  });
}

describe('one door', () => {
  it('nothing else reads a stored object', () => {
    const readers = new Map(['supabase/functions', 'src', 'scripts'].flatMap(files).map((f) => [f, reads(readFileSync(f, 'utf8'))] as const).filter(([, r]) => r.length > 0));
    expect(readers.get(DOOR)).toHaveLength(2);
    readers.delete(DOOR);
    for (const [file, call] of Object.entries(POLICY_COVERED)) {
      expect(readers.get(file), file).toHaveLength(1);
      expect(readers.get(file)![0]).toContain(call);
      readers.delete(file);
    }
    expect(Object.fromEntries(readers)).toEqual({});
  });

  it('finds a read however it is written', () => {
    for (const text of [
      "await service.storage.from('client-documents').download(path)",
      'server.storage\n  .from(BUCKET)\n  .createSignedUrl(path, 60)',
      "const bucket = service.storage.from('client-documents');",
      "client.storage.from('client-documents').copy(a, b)",
      'const { storage } = service;',
      'fetch(`${url}/storage/v1/object/client-documents/${path}`)',
    ]) expect(reads(text), text).not.toEqual([]);
    for (const text of ["storage.from('client-documents').upload(p, b)", 'storage\n .from(B)\n .remove(p)', "db.from('client_documents').select('id')", "// storage.from('x').download(p)"]) {
      expect(reads(text), text).toEqual([]);
    }
  });
});

describe('the door', () => {
  function client(answer: { data: unknown; error: unknown }) {
    const calls: unknown[] = [];
    const c: DoorClient = {
      rpc: async (fn, args) => { calls.push([fn, args]); return answer; },
      storage: { from: (bucket) => ({
        download: async (path) => { calls.push(['download', bucket, path]); return { data: new Blob(['bytes']), error: null }; },
        createSignedUrl: async (path, seconds) => { calls.push(['sign', bucket, path, seconds]); return { data: { signedUrl: 'https://storage.example.test/x' }, error: null }; },
      }) },
    };
    return { door: createDocumentDoor(c), calls };
  }

  it('asks about the very object, then opens it', async () => {
    const { door, calls } = client({ data: false, error: null });
    expect(new TextDecoder().decode(await door.read('a/b'))).toBe('bytes');
    await door.read('e/source.pdf', 'esign-working');
    expect(await door.sign('a/b', 300)).toContain('https://');
    const asked = (bucket: string, path: string) => ['document_object_locked', { p_bucket: bucket, p_path: path }];
    expect(calls).toEqual([
      asked('client-documents', 'a/b'), ['download', 'client-documents', 'a/b'],
      asked('esign-working', 'e/source.pdf'), ['download', 'esign-working', 'e/source.pdf'],
      asked('client-documents', 'a/b'), ['sign', 'client-documents', 'a/b', 300],
    ]);
  });

  it('a locked object, a failed question and an odd answer all touch no storage', async () => {
    for (const answer of [{ data: true, error: null }, { data: null, error: { message: 'down' } }, { data: null, error: null }]) {
      const { door, calls } = client(answer);
      for (const act of [door.read('a/b'), door.read('a/b', 'esign-working'), door.sign('a/b', 60)]) {
        const err = await act.then(() => null, (e: unknown) => e);
        expect(err).not.toBeNull();
        expect(isDocumentLocked(err)).toBe(answer.error === null);
      }
      expect(calls.every((c) => (c as unknown[])[0] === 'document_object_locked')).toBe(true);
    }
  });
});

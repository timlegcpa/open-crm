// @vitest-environment node
// Every read of a stored document goes through _shared/document-door.ts, which refuses one
// a virus was found in. This finds the readers in the source rather than trusting a list: any
// use of Supabase Storage that is not plainly a write, a listing or a removal is a read, and a
// read anywhere but the door fails.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createDocumentDoor, isDocumentLocked, type DoorClient } from '../../supabase/functions/_shared/document-door';

const DOOR = 'supabase/functions/_shared/document-door.ts';
/** The owner's browser signs draft page links itself; Storage's own policy asks the lock (0026, tested in db/documentScan.test.ts). */
const POLICY_COVERED: Record<string, string> = { 'src/features/esign/api.ts': "storage.from('esign-working').createSignedUrls(" };

/** Objects whose `storage` is the e-sign store (lib/storage.ts), which reads through the door, not Supabase's. */
const ESIGN_STORE = new Set(['deps', 'rt', 'esign']);
const WRITES = new Set(['upload', 'remove', 'list']);

/** Every use of a client's `storage` that is not `.from(x).upload|remove|list(`, and every Storage address written out (a public one opens only a public bucket, which neither of these is). */
function reads(text: string): string[] {
  const out: string[] = [];
  const file = ts.createSourceFile('x.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const bare = (n: ts.Node): ts.Node => (ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n) ? bare(n.expression) : n);
  const plainWrite = (n: ts.Node): boolean => {
    const from = n.parent;
    const called = from.parent;
    return ts.isPropertyAccessExpression(from) && from.name.text === 'from' && ts.isCallExpression(called) && called.expression === from
      && ts.isPropertyAccessExpression(called.parent) && WRITES.has(called.parent.name.text);
  };
  const visit = (n: ts.Node): void => {
    const named = ts.isPropertyAccessExpression(n) ? n.name.text === 'storage'
      : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'storage';
    if (named) {
      const owner = bare((n as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression).getText();
      if (!ESIGN_STORE.has(owner) && !plainWrite(n)) out.push(text.slice(n.getStart(), n.getStart() + 160));
    } else if (ts.isBindingElement(n) && ((n.propertyName ?? n.name) as ts.Identifier).text === 'storage') {
      const from = n.parent.parent;
      if (!(ts.isVariableDeclaration(from) && from.initializer && ESIGN_STORE.has(from.initializer.getText()))) out.push(from.getText());
    } else if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && /storage\/v1\/(?!object\/public\/)/.test(n.text)) {
      out.push(n.getText());
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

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
      'const { storage: s } = db;',
      "const s = service.storage; s.from('client-documents').download(p);",
      "service['storage'].from('client-documents').download(p)",
      "service?.storage.from('client-documents').createSignedUrls(p, 60)",
      "const a = 'sign/*'; service.storage.from('client-documents').download(p); /* x */",
      "function f({ storage }) {}",
      'fetch(`${url}/storage/v1/object/client-documents/${path}`)',
    ]) expect(reads(text), text).not.toEqual([]);
    for (const text of ["service.storage.from('client-documents').upload(p, b)", 'service.storage\n .from(B)\n .remove(p)', "db.from('client_documents').select('id')", "// service.storage.from('x').download(p)", 'deps.storage.getWorking(p)', 'const { db, storage } = deps;']) {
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

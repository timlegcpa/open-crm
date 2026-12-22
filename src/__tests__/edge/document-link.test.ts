// @vitest-environment node
// document-link: the public door for a one-time document link. The whole path from the
// email to the file is in mcp-direct.test.ts; the database's half is in db/clientEmail.test.ts.
import { describe, expect, it } from 'vitest';
import { createDocumentLinkHandler, type DocumentLinkDeps } from '../../../supabase/functions/document-link/handler';
import { ALLOWED_ORIGIN, describeEdgeContract, edgeRequest, throwInternal } from './contract';

const TOKEN = 'k'.repeat(43);
const READY = { state: 'ready', filename: 'Agreement.pdf', mime_type: 'application/pdf', file_size: 3, storage_path: 'x/secret-path', encryption_status: 'encrypted', encryption_iv: 'iv' };

function deps(over: Partial<DocumentLinkDeps> = {}, used = true, found: Record<string, unknown> = READY) {
  const calls: string[] = [];
  return {
    calls,
    d: {
      allowedOrigins: [ALLOWED_ORIGIN],
      limit: async () => 'allowed' as const,
      db: { rpc: async (fn: string) => { calls.push(fn); return { data: fn === 'document_link_lookup' ? found : used, error: null }; } },
      readDocument: async () => { calls.push('read'); return new Uint8Array([1, 2, 3]); },
      logSink: () => {},
      ...over,
    } satisfies DocumentLinkDeps,
  };
}
const ask = (d: DocumentLinkDeps, body: unknown) => createDocumentLinkHandler(d)(edgeRequest({ body }));

describeEdgeContract({
  name: 'document-link',
  handler: createDocumentLinkHandler(deps().d),
  failingHandler: createDocumentLinkHandler(deps({ db: { rpc: throwInternal } }).d),
  limitedHandler: createDocumentLinkHandler(deps({ limit: async () => 'limited' }).d),
  credentials: null,
  body: { kind: 'json', valid: { action: 'peek', token: TOKEN }, maxBytes: 1024 },
});

describe('document-link', () => {
  it('peek names the file, uses nothing up and leaks no storage detail', async () => {
    const { d, calls } = deps();
    const res = await ask(d, { action: 'peek', token: TOKEN });
    expect(await res.json()).toEqual({ state: 'ready', filename: 'Agreement.pdf', file_size: 3 });
    expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(calls).toEqual(['document_link_lookup']);
  });

  it('download opens the file first, then uses the link up, then answers', async () => {
    const { d, calls } = deps();
    const res = await ask(d, { action: 'download', token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toEqual(['document_link_lookup', 'read', 'document_link_use']);
  });

  it('the request that did not win the link gets no bytes', async () => {
    const res = await ask(deps({}, false).d, { action: 'download', token: TOKEN });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ state: 'used' });
  });

  it('a file that cannot be read leaves the link unused', async () => {
    const { d, calls } = deps({ readDocument: throwInternal });
    expect((await ask(d, { action: 'download', token: TOKEN })).status).toBe(500);
    expect(calls).not.toContain('document_link_use');
  });

  it('a malformed token reads like an unknown one, with no lookup; both actions are rate limited', async () => {
    const { d, calls } = deps({}, true, { state: 'invalid' });
    const unknown = await ask(d, { action: 'download', token: TOKEN });
    const before = calls.length;
    for (const token of ['x', `${TOKEN}k`, 7, undefined]) {
      const res = await ask(d, { action: 'download', token });
      expect([res.status, await res.json()]).toEqual([unknown.status, { state: 'invalid' }]);
    }
    expect(calls).toHaveLength(before);
    for (const action of ['peek', 'download']) {
      const limited = deps({ limit: async () => 'limited' });
      expect((await ask(limited.d, { action, token: TOKEN })).status).toBe(429);
      expect(limited.calls).toEqual([]);
    }
  });
});

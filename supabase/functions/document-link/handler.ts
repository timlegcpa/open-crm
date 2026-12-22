// document-link: the public door for a one-time document link sent by email (0022). The
// person holds an email, not a session: the capability is the token, which opens one
// document, once, within 7 days.
//
//   peek      what the link opens and whether it still does. Writes nothing, so a mail
//             scanner that opens the page, or runs it, uses nothing up.
//   download  the file, after the person pressed the button. The link is used up only when
//             its file is already open here, and the bytes leave only for the one request
//             that used it up (document_link_use, a compare-and-swap with its audit row).
//
// A malformed token and one nobody was sent read the same. The token arrives in the body:
// the page keeps it after '#', so no server log or Referer holds it. Every request is rate
// limited first; a limiter that cannot answer is 503, never a pass.

import { sha256Hex } from '../_shared/crypto.ts';
import { createHandler } from '../_shared/handler.ts';
import type { LogSink } from '../_shared/log.ts';
import type { RateLimitOutcome } from '../_shared/rate-limit.ts';

export type LinkState = 'ready' | 'used' | 'expired' | 'invalid';

interface Lookup {
  state: LinkState;
  filename: string;
  file_size: number;
  storage_path: string;
  encryption_status: string;
  encryption_iv: string | null;
}

export interface DocumentLinkDeps {
  allowedOrigins: string[];
  limit(ip: string | null, userAgent: string | null): Promise<RateLimitOutcome>;
  db: { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };
  /** The document's bytes, opened. Throws on any failure. */
  readDocument(doc: { storage_path: string; encryption_status: string; encryption_iv: string | null }): Promise<Uint8Array>;
  logSink?: LogSink;
}

/** Per address, then everyone together: a person needs two or three requests per link. */
export const DOCUMENT_LINK_LIMITS = {
  action: 'document_link',
  perIp: { max: 20, windowMinutes: 10 },
  global: { max: 400, windowMinutes: 10 },
} as const;

/** randomTokenBase64Url's shape. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function createDocumentLinkHandler(deps: DocumentLinkDeps): (req: Request) => Promise<Response> {
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await deps.db.rpc(fn, args);
    if (error) throw error;
    return data as T;
  };

  const handler = createHandler({
    name: 'document-link',
    allowedOrigins: deps.allowedOrigins,
    auth: { public: true },
    body: 'json',
    maxBodyBytes: 1024,
    logSink: deps.logSink,
    rateLimit: ({ ip, userAgent }) => deps.limit(ip, userAgent),
    async handle({ body, json, ip, userAgent }) {
      const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const gone = (state: LinkState) => json(410, { state });
      if (input.action !== 'peek' && input.action !== 'download') return json(400, { error: 'Unknown action.', code: 'bad_request' });
      if (typeof input.token !== 'string' || !TOKEN.test(input.token)) return gone('invalid');

      const hash = await sha256Hex(input.token);
      const found = await rpc<Lookup>('document_link_lookup', { p_token_hash: hash });
      if (found.state !== 'ready') return gone(found.state);
      if (input.action === 'peek') return json(200, { state: 'ready', filename: found.filename, file_size: found.file_size });

      // Opened before the link is used up: a file that cannot be read costs nobody the link.
      const bytes = await deps.readDocument(found);
      if (!(await rpc<boolean>('document_link_use', { p_token_hash: hash, p_ip: ip, p_user_agent: userAgent }))) return gone('used');
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength), 'Content-Disposition': 'attachment' },
      });
    },
  });

  return async (req) => {
    const res = await handler(req);
    const headers = new Headers(res.headers);
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

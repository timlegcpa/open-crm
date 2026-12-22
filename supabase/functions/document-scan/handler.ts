// document-scan: the door for the optional virus scanner, a program the owner runs on a
// machine of their own (scripts/scan-worker.mjs, or any worker that speaks this). It calls in;
// nothing calls it, so it needs no open port. One POST, the step named in `action`:
//
//   next    { limit }  which documents wait for a scan: { ids }, 25 at most, oldest first
//   file    { id }     one waiting document's bytes, decrypted. Any other document is 409.
//   result  { id, status: clean | infected, virus_name, injection_risk: none | suspect,
//             injection_flags, active_content_flags, sha256 }: what was found. 'infected'
//             locks the stored file everywhere (0026); nothing here ever unlocks one.
//
// The caller proves itself with DOCUMENT_SCAN_SECRET in x-document-scan-secret, and an unset
// or short secret refuses everyone, which is how the scan is off by default. That secret can
// read documents, so its holder learns no more than a scan needs: ids, and one waiting file at
// a time, each with its audit row written before the bytes leave, up to a limit each hour.

import { sha256Hex } from '../_shared/crypto.ts';
import { cleanScanFlags, SCAN_SECRET_HEADER } from '../_shared/document-scan.ts';
import { createHandler, HttpError, REFUSALS } from '../_shared/handler.ts';
import { isUuid } from '../_shared/http.ts';
import type { LogSink } from '../_shared/log.ts';
import type { RateLimitOutcome } from '../_shared/rate-limit.ts';

/** Files handed out in an hour, all together: a new scanner gets through 36,000 stored files in a day. */
export const SCAN_FILES_PER_HOUR = 1500;
/** A finding quotes the text it matched, so a real result can be long. The quotes are dropped. */
export const SCAN_BODY_BYTES = 512 * 1024;

interface Source {
  storage_path: string;
  encryption_status: string;
  encryption_iv: string | null;
  mime_type: string;
  original_filename: string;
}

export interface DocumentScanDeps {
  allowedOrigins: string[];
  secret: string | null | undefined;
  db: { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };
  /** One spend of the hourly allowance of files. */
  limitFiles(): Promise<RateLimitOutcome>;
  /** The document's bytes, opened. Throws on any failure. */
  readDocument(doc: { storage_path: string; encryption_status: string; encryption_iv: string | null }): Promise<Uint8Array>;
  /** Emails the owner about locked files they have not been told of. */
  alertInfected(): Promise<void>;
  logSink?: LogSink;
}

const bad = (message: string) => new HttpError(400, message, REFUSALS.badRequest.code);
const NOT_WAITING = () => new HttpError(409, 'That file is not waiting for a scan.', 'not_waiting');

/** The characters signature names use: the name goes into an email and onto the screen. */
const VIRUS_NAME = /^[A-Za-z0-9._:/+-]{1,120}$/;

export function createDocumentScanHandler(deps: DocumentScanDeps): (req: Request) => Promise<Response> {
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await deps.db.rpc(fn, args);
    if (error) throw error;
    return data as T;
  };

  return createHandler({
    name: 'document-scan',
    allowedOrigins: deps.allowedOrigins,
    auth: { internal: { header: SCAN_SECRET_HEADER, secret: deps.secret } },
    body: 'json',
    maxBodyBytes: SCAN_BODY_BYTES,
    logSink: deps.logSink,
    async handle({ body, json, ip, userAgent, log }) {
      const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const from = { p_ip: ip, p_user_agent: userAgent };

      if (input.action === 'next') {
        const limit = input.limit ?? 25;
        if (!Number.isInteger(limit) || (limit as number) < 1) throw bad('limit must be a whole number, 1 or more.');
        return json(200, { ids: await rpc<string[]>('document_scan_next', { p_limit: Math.min(limit as number, 25) }) });
      }

      if (input.action !== 'file' && input.action !== 'result') throw bad('Unknown action.');
      if (!isUuid(input.id)) throw bad('id must be a document id.');

      if (input.action === 'file') {
        const outcome = await deps.limitFiles();
        if (outcome !== 'allowed') {
          const refusal = outcome === 'limited' ? REFUSALS.rateLimited : REFUSALS.unavailable;
          throw new HttpError(refusal.status, refusal.error, refusal.code);
        }
        const doc = await rpc<Source | null>('document_scan_source', { p_document_id: input.id });
        if (!doc) throw NOT_WAITING();
        const bytes = await deps.readDocument(doc);
        // The lease a result is checked against, and the audit row, in one transaction.
        const handedOut = await rpc<boolean>('document_scan_hand_out', {
          p_document_id: input.id, p_storage_path: doc.storage_path, p_sha256: await sha256Hex(bytes), ...from,
        });
        if (!handedOut) throw NOT_WAITING();
        return new Response(bytes as Uint8Array<ArrayBuffer>, {
          status: 200,
          headers: {
            // A worker reads a JSON answer as a message, not as a file.
            'Content-Type': /^[\w.+-]+\/[\w.+-]+$/.test(doc.mime_type) && !doc.mime_type.includes('json') ? doc.mime_type : 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
            'X-Original-Filename': encodeURIComponent(doc.original_filename),
          },
        });
      }

      if (input.status !== 'clean' && input.status !== 'infected') throw bad("status must be 'clean' or 'infected'.");
      if (input.injection_risk !== 'none' && input.injection_risk !== 'suspect') throw bad("injection_risk must be 'none' or 'suspect'.");
      const injectionFlags = cleanScanFlags(input.injection_flags);
      const activeFlags = cleanScanFlags(input.active_content_flags);
      if (!injectionFlags || !activeFlags) throw bad('injection_flags and active_content_flags must be lists.');
      const infected = input.status === 'infected';
      // A verdict is never refused over the name's spelling: the lock matters more.
      const name = typeof input.virus_name === 'string' && VIRUS_NAME.test(input.virus_name) ? input.virus_name : 'Unnamed';
      const outcome = await rpc<string>('document_scan_result', {
        p_document_id: input.id,
        p_sha256: typeof input.sha256 === 'string' ? input.sha256.toLowerCase() : null,
        p_virus_name: infected ? name : null,
        p_injection_risk: input.injection_risk,
        p_injection_flags: injectionFlags,
        p_active_content_flags: activeFlags,
        ...from,
      });
      if (outcome === 'not_handed_out') throw new HttpError(409, 'That file was not handed to the scanner in the last hour.', 'not_leased');
      if (outcome === 'locked') throw new HttpError(409, 'That file is locked, and a scan does not unlock it.', 'locked');
      if (infected) {
        try {
          await deps.alertInfected();
        } catch (err) {
          // The file is locked whatever happens here; the daily job sends what is still owed.
          log.error('the infected file email could not be sent', err);
        }
      }
      return json(200, { ok: true });
    },
  });
}

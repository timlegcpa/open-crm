// Sending one of a contact's documents as a fax: the one path, whoever asks (crm-fax for
// the owner, mcp-crm for an assistant).
//
// The order is the safety, each step only after the one before:
//   1. The document, read for this contact only, and its bytes checked to be a PDF.
//   2. The sign-in at the provider. A refusal here has sent and recorded nothing.
//   3. The claim (fax_claim_send): the row and its audit row, in one transaction. Only
//      'claimed' goes on; the same id asked again answers what is stored.
//   4. The provider, ONCE. An unclear answer is 'unknown' and is never asked again here or
//      by fax-sync, which only looks the fax up.
//   5. The outcome is recorded. If that write fails, the row stays 'attempting' and
//      fax-sync finds the truth; the caller is told 'unknown', never "not sent".

import { isDocumentLocked } from './document-door.ts';
import { verifyMagicBytes } from './magic-bytes.ts';
import type { Logger } from './log.ts';
import type { FaxFailure, SinchSession } from './sinch-fax.ts';

/** Kept under the document limit: a fax this long is already hundreds of pages. */
export const FAX_SEND_MAX_BYTES = 20 * 1024 * 1024;

/** The slice of a Supabase service client this module calls. */
export interface FaxDb {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/** fax_source's answer for a document that can be faxed. */
export interface FaxSource {
  outcome: 'ok';
  contact_id: string;
  first_name: string | null;
  last_name: string | null;
  document_id: string;
  filename: string;
  file_size: number;
  storage_path: string;
  encryption_status: string;
  encryption_iv: string | null;
  last_fax: { id: string; status: string; created_at: string } | null;
}

export interface FaxSendRequest {
  id: string;
  contactId: string;
  documentId: string;
  /** Normalized (normalizeFaxNumber). */
  number: string;
  via: 'crm' | 'mcp';
  actor: string;
  ip: string | null;
  userAgent: string | null;
}

/** What is known about a fax this id names. */
export interface FaxState {
  status: string;
  failureCode: string | null;
}

export type FaxSendResult =
  /** The provider was asked once, now. */
  | ({ outcome: 'asked' } & FaxState & { status: 'sending' | 'failed' | 'unknown' })
  /** This id was used before; nothing was sent now. */
  | ({ outcome: 'existing' } & FaxState)
  /** Nothing was sent, and nothing was recorded as sent. */
  | { outcome: 'not_set_up' | 'not_found' | 'not_pdf' | 'too_large' | 'locked' | 'unreadable' | 'unreachable' | 'changed' | 'id_taken' | 'in_progress' | 'unconfirmed' | 'number_not_allowed' };

export interface FaxSender {
  configured: boolean;
  send(request: FaxSendRequest, log: Logger): Promise<FaxSendResult>;
}

export function createFaxSender(deps: {
  db: FaxDb;
  /** Null when the provider's settings are missing. */
  open: (() => Promise<SinchSession>) | null;
  readDocument(doc: { storage_path: string; encryption_status: string; encryption_iv: string | null }): Promise<Uint8Array>;
  /** The page header: the organization's name. */
  header(): Promise<string>;
}): FaxSender {
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await deps.db.rpc(fn, args);
    if (error) throw error;
    return data as T;
  };

  return {
    configured: deps.open !== null,

    async send(r, log) {
      if (!deps.open) return { outcome: 'not_set_up' };

      const source = await rpc<FaxSource | { outcome: 'not_found' | 'not_pdf' }>('fax_source', {
        p_contact_id: r.contactId, p_document_id: r.documentId, p_number: r.number,
      });
      if (source.outcome !== 'ok') return { outcome: source.outcome };
      if (source.file_size > FAX_SEND_MAX_BYTES) return { outcome: 'too_large' };
      let pdf: Uint8Array;
      try {
        pdf = await deps.readDocument(source);
      } catch (err) {
        if (isDocumentLocked(err)) return { outcome: 'locked' };
        log.error('the document could not be read', err);
        return { outcome: 'unreadable' };
      }
      if (pdf.byteLength > FAX_SEND_MAX_BYTES) return { outcome: 'too_large' };
      if (!verifyMagicBytes('application/pdf', pdf)) return { outcome: 'not_pdf' };

      const header = await deps.header();
      let session: SinchSession;
      try {
        session = await deps.open();
      } catch (err) {
        log.error('the fax provider sign-in failed', err);
        return { outcome: 'unreachable' };
      }

      const claim = await rpc<{ outcome: string; status?: string; failure_code?: string | null }>('fax_claim_send', {
        p_id: r.id, p_contact_id: r.contactId, p_document_id: r.documentId, p_number: r.number,
        p_storage_path: source.storage_path, p_via: r.via, p_actor: r.actor, p_ip: r.ip, p_user_agent: r.userAgent,
      });
      if (claim.outcome === 'existing') {
        return { outcome: 'existing', status: claim.status ?? 'unknown', failureCode: claim.failure_code ?? null };
      }
      if (claim.outcome !== 'claimed') return { outcome: claim.outcome as 'changed' };

      let status: 'sending' | 'failed' | 'unknown' = 'unknown';
      let providerId: string | null = null;
      let failureCode: FaxFailure | null = null;
      try {
        const sent = await session.send({ rowId: r.id, to: r.number, header, pdf });
        if (sent.status === 'accepted') [status, providerId] = ['sending', sent.providerId];
        else if (sent.status === 'refused') [status, failureCode] = ['failed', sent.code];
      } catch (err) {
        log.error('the fax provider call threw', err);
      }

      try {
        await rpc('fax_settle', {
          p_id: r.id, p_status: status, p_provider_fax_id: providerId, p_failure_code: failureCode, p_pages: null, p_completed_at: null,
        });
      } catch (err) {
        log.error('the fax outcome could not be recorded; fax-sync will look it up', err, { fax_id: r.id });
      }
      return { outcome: 'asked', status, failureCode };
    },
  };
}

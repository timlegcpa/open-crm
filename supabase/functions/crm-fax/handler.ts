// crm-fax: the owner's faxes. One POST door, the act named in `action`:
//
//   status        whether faxing is set up, and the number faxes come from
//   send          fax one of a contact's PDFs, once (_shared/fax-send.ts). `request_id` is the
//                 fax's own id, made by the browser, so a second press or a retry after a
//                 lost answer is the same fax and sends nothing.
//   view          a received fax's pages, as bytes; recorded in the audit log first
//   file          file a received fax to a contact's documents
//   dismiss       take a received fax off the waiting list (its pages stay stored)
//   confirmation  a one-page PDF of what the provider reported about a delivered fax
//
// Owner only. `send` says 'unknown' when the provider's answer was unclear: the browser
// shows that as its own state and never offers a plain retry for it.

import type { AuthOutcome, OwnerPrincipal } from '../_shared/auth.ts';
import { normalizeFaxNumber } from '../_shared/fax-number.ts';
import type { FaxDb, FaxSender } from '../_shared/fax-send.ts';
import { createHandler, HttpError, REFUSALS } from '../_shared/handler.ts';
import { isUuid } from '../_shared/http.ts';
import type { LogSink } from '../_shared/log.ts';
import { buildConfirmation, type ConfirmationFacts } from './confirmation.ts';

export interface CrmFaxDeps {
  allowedOrigins: string[];
  authorizeOwner(token: string): Promise<AuthOutcome<OwnerPrincipal>>;
  db: FaxDb;
  sender: FaxSender;
  /** The number faxes come from; null when faxing is not set up. */
  faxNumber: string | null;
  /** A stored fax's pages, opened. Throws on any failure. */
  readPages(path: string, iv: string): Promise<Uint8Array>;
  orgName(): Promise<string>;
  logSink?: LogSink;
}

const bad = (message: string) => new HttpError(400, message, REFUSALS.badRequest.code);
const NOT_FOUND = () => new HttpError(404, 'That fax was not found.', 'not_found');

/** Why nothing was sent, in words for the owner. */
const SEND_REFUSED: Record<string, [number, string]> = {
  not_set_up: [409, 'Faxing is not set up.'],
  not_found: [404, 'That document was not found for this contact.'],
  not_pdf: [422, 'Only a PDF can be faxed.'],
  too_large: [413, 'That file is too large to fax. The limit is 20 MB.'],
  unreadable: [500, 'That document could not be opened. Nothing was sent.'],
  locked: [423, 'That document is locked: the virus scan found something in it. Nothing was sent.'],
  unreachable: [502, 'The fax service did not accept the sign-in. Nothing was sent.'],
  changed: [409, 'That document changed while it was being read. Nothing was sent. Try again.'],
  id_taken: [409, 'That request was already used for another fax. Nothing was sent.'],
  in_progress: [409, 'This document is already on its way to that number.'],
  unconfirmed: [409, 'A fax of this document to that number has not been confirmed yet. Wait half an hour, or check with the other side.'],
};

const FILE_REFUSED: Record<string, [number, string]> = {
  not_found: [404, 'That fax was not found.'],
  already_handled: [409, 'That fax was already filed or dismissed.'],
  no_file: [409, 'That fax has no pages to file.'],
  contact_unavailable: [409, 'That contact cannot take a document. It may be archived or deleted.'],
  invalid_name: [400, 'Give the file a name without slashes, up to 250 characters.'],
  invalid_folder: [400, 'That folder does not exist any more. Pick another.'],
};

function refuse(table: Record<string, [number, string]>, outcome: string): HttpError {
  const known = table[outcome];
  if (!known) throw new Error(`unknown fax outcome: ${outcome}`);
  return new HttpError(known[0], known[1], outcome);
}

const pdfBytes = (bytes: Uint8Array): Response =>
  new Response(bytes as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength) },
  });

export function createCrmFaxHandler(deps: CrmFaxDeps): (req: Request) => Promise<Response> {
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await deps.db.rpc(fn, args);
    if (error) throw error;
    return data as T;
  };

  return createHandler({
    name: 'crm-fax',
    allowedOrigins: deps.allowedOrigins,
    auth: { owner: deps.authorizeOwner },
    body: 'json',
    maxBodyBytes: 4096,
    logSink: deps.logSink,
    async handle({ principal, body, json, ip, userAgent, log }) {
      const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const who = { p_actor: principal.userId, p_ip: ip, p_user_agent: userAgent };

      if (input.action === 'status') return json(200, { configured: deps.sender.configured, fax_number: deps.faxNumber });

      if (input.action === 'send') {
        if (!isUuid(input.request_id) || !isUuid(input.contact_id) || !isUuid(input.document_id)) throw bad('The fax request is incomplete.');
        const number = normalizeFaxNumber(input.to);
        if (!number) throw bad('Enter a US or Canadian fax number, with its area code.');
        const sent = await deps.sender.send({
          id: input.request_id, contactId: input.contact_id, documentId: input.document_id, number,
          via: 'crm', actor: principal.userId, ip, userAgent,
        }, log);
        if (sent.outcome !== 'asked' && sent.outcome !== 'existing') throw refuse(SEND_REFUSED, sent.outcome);
        return json(200, { id: input.request_id, status: sent.status, failure_code: sent.failureCode });
      }

      if (!isUuid(input.fax_id)) throw bad('The fax is missing.');
      const faxId = input.fax_id;

      if (input.action === 'view') {
        const pages = await rpc<{ storage_path: string; encryption_iv: string } | null>('fax_open', { p_id: faxId, ...who });
        if (!pages) throw NOT_FOUND();
        return pdfBytes(await deps.readPages(pages.storage_path, pages.encryption_iv));
      }

      if (input.action === 'confirmation') {
        const facts = await rpc<ConfirmationFacts | null>('fax_confirmation', { p_id: faxId });
        if (!facts || !deps.faxNumber) throw new HttpError(404, 'There is no confirmation for that fax.', 'not_found');
        return pdfBytes(await buildConfirmation(facts, deps.faxNumber, await deps.orgName()));
      }

      if (input.action === 'file') {
        if (!isUuid(input.contact_id)) throw bad('Pick the contact to file this fax to.');
        if (typeof input.filename !== 'string' || typeof input.folder_path !== 'string') throw bad('Give the file a name and a folder.');
        const filed = await rpc<{ outcome: string; document_id?: string }>('fax_file', {
          p_id: faxId, p_contact_id: input.contact_id, p_name: input.filename.slice(0, 250), p_folder_path: input.folder_path, ...who,
        });
        if (filed.outcome !== 'filed') throw refuse(FILE_REFUSED, filed.outcome);
        return json(200, { document_id: filed.document_id });
      }

      if (input.action === 'dismiss') {
        const done = await rpc<{ outcome: string }>('fax_dismiss', { p_id: faxId, ...who });
        if (done.outcome !== 'dismissed') throw refuse(FILE_REFUSED, done.outcome);
        return json(200, { dismissed: true });
      }

      throw bad('Unknown action.');
    },
  });
}

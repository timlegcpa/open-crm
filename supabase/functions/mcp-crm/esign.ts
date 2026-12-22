// The connector's e-signature arm: what its e-sign tools do beyond the database.
//
// In process, like outward.ts and for the same reasons: creating, sending, resending and
// voiding run the esign-* functions' own code (createEnvelope, addDocument, insertSigner,
// applyTemplate, sendEnvelope, resendInvite, voidEnvelope) over the same store. One code
// path whoever asks, and no second credential any of those endpoints would accept.
//
// Two answers matter to the caller. `refused` means nothing happened: every HttpError the
// shared code raises comes before its claim, and carries fixed wording. A THROW means it is
// not known, and the caller must say so and never retry.

import { HttpError } from '../_shared/handler.ts';
import type { EmailContent } from '../_shared/email-layout.ts';
import type { Logger } from '../_shared/log.ts';
import type { SendResult } from '../_shared/outbound.ts';
import { createEnvelope } from '../esign-create-envelope/handler.ts';
import { run, type EsignDb } from '../esign-finalize-envelope/lib/db.ts';
import { createMailer, type MailDeps } from '../esign-finalize-envelope/lib/mail.ts';
import { planMerge, type PdfTools } from '../esign-finalize-envelope/lib/pdf.ts';
import { walkWorking, type EsignStorage } from '../esign-finalize-envelope/lib/storage.ts';
import { stripControl } from '../esign-finalize-envelope/lib/text.ts';
import { insertSigner } from '../esign-manage-signers/handler.ts';
import { applyTemplate } from '../esign-manage-templates/handler.ts';
import { resendInvite } from '../esign-resend-invite/handler.ts';
import { sendEnvelope } from '../esign-send-envelope/handler.ts';
import { addDocument, MAX_FILE_NAME } from '../esign-upload-document/handler.ts';
import { voidEnvelope } from '../esign-void-envelope/handler.ts';
import type { PageReader, ReadPage } from './esign-page.ts';
import type { OwnerCopy } from './outward.ts';

export type SignerRole = 'primary' | 'co_signer' | 'other';

/** mcp_esign_snapshot's answer. */
export interface EnvelopeSnapshot {
  contact: { id: string; name: string | null; archived: boolean };
  envelope: {
    id: string; title: string; status: string; verification_level: 'standard' | 'high'; draft_revision: number;
    created_via: 'owner' | 'connector'; created_at: string; sent_at: string | null; expires_at: string | null;
    completed_at: string | null; voided_at: string | null; void_reason: string | null;
  };
  documents: Array<{ id: string; file_name: string; page_count: number; storage_path: string; on_file: boolean }>;
  /** The live pages in order: page 1 is the first. */
  pages: Array<{ document_id: string; source_page_index: number }>;
  signers: Array<{
    id: string; role: SignerRole; order: number; email: string; name: string | null; status: string;
    phone_last_four: string | null; invited_at: string | null; first_viewed_at: string | null; signed_at: string | null;
    on_record: boolean; phone_current: boolean;
    /** The connector set this address and the owner has not confirmed it. */
    address_unconfirmed: boolean;
  }>;
  boxes: Array<{
    signer_id: string; page_index: number; field_type: 'signature' | 'date';
    x: number; y: number; width: number; height: number; required: boolean;
  }>;
}

/** The two people the connector may ask to sign, as its tools name them. */
export const SIGNER_NAMES: Record<SignerRole, string> = { primary: 'contact', co_signer: 'spouse', other: 'other' };

/**
 * Everything someone reviewing an envelope is shown and everyone it goes to, as one string
 * for the review token. It starts with its own tag, so a request's token never fits an
 * envelope. draft_revision covers the pages and every box. A signer opening the link is
 * left out: it changes nothing about what a resend or a void would do, and a token that
 * went stale each time a signer looked would only teach the assistant to skip the reading.
 */
export function canonicalEnvelope(s: EnvelopeSnapshot): string {
  return JSON.stringify([
    'esign-envelope', s.contact.id, s.contact.name, s.contact.archived,
    s.envelope.title, s.envelope.status, s.envelope.verification_level, s.envelope.draft_revision, s.envelope.created_via,
    s.documents.map((d) => [d.id, d.file_name, d.page_count, d.on_file]),
    s.pages.map((p) => [p.document_id, p.source_page_index]),
    s.signers.map((p) => [p.id, p.role, p.email, p.name, p.status === 'viewed' ? 'invited' : p.status, p.phone_last_four, p.on_record, p.phone_current, p.address_unconfirmed]),
    s.boxes.map((b) => [b.signer_id, b.page_index, b.field_type, Number(b.x), Number(b.y), Number(b.width), Number(b.height), b.required]),
  ]);
}

/**
 * What on the record rules out emailing these signers a link, now or ever: checked before
 * a send and again before a resend, and shown by get_esign_envelope for both. The connector
 * sends a contact's own document to that contact and the spouse on the record, at the
 * addresses and numbers the record holds now, and nobody else.
 */
function recordProblems(s: EnvelopeSnapshot, signers: EnvelopeSnapshot['signers']): string[] {
  const again = s.envelope.status === 'draft' ? 'Make a new draft.' : 'Void this envelope and make a new one.';
  const out: string[] = [];
  if (s.contact.archived) out.push(`The contact is archived; the owner restores it in the CRM first.${s.envelope.status === 'draft' ? '' : ` ${again}`}`);
  // Moved to another contact, it was never this one's to sign; deleted, it cannot be told apart.
  if (s.documents.some((d) => !d.on_file)) {
    out.push(`A document in it is not, or is no longer, on this contact's file, so it is not sent from here. ${again}`);
  }
  for (const p of signers) {
    const who = SIGNER_NAMES[p.role];
    if (!p.on_record) {
      out.push(p.role === 'other'
        ? 'It has a signer who is neither the contact nor the spouse, so the owner sends to them from the CRM.'
        : `The ${who}'s address on the record changed since this envelope was made. ${again}`);
    } else if (p.address_unconfirmed) {
      out.push(`The ${who}'s email address was set by an AI assistant or a lead form and the owner has not confirmed it. Ask your user to check it and press Confirm address on the contact's record in the CRM. You cannot confirm it for them.`);
    } else if (s.envelope.verification_level === 'high' && !p.phone_current) {
      out.push(`The ${who}'s phone number on the record changed since this envelope was made. ${again}`);
    }
  }
  return out;
}

/**
 * Why the connector will not send this draft, in fixed words. The shared send checks what
 * any draft needs; these are the connector's own rules.
 */
export function sendProblems(s: EnvelopeSnapshot): string[] {
  const out = recordProblems(s, s.signers);
  // The database freezes pages, signers and boxes once an envelope is sent, so what
  // follows can only be wrong with a draft.
  if (s.pages.length === 0) out.push('It has no pages.');
  if (s.signers.length === 0) out.push('It has no signers.');
  for (const p of s.signers) {
    if (!s.boxes.some((b) => b.signer_id === p.id && b.field_type === 'signature' && b.required)) {
      out.push(`The ${SIGNER_NAMES[p.role]} has no signature box. Use place_esign_boxes.`);
    }
  }
  return [...new Set(out)];
}

/**
 * Why no new link goes out for an envelope already sent: to one signer, or to anyone who
 * has not signed. A signer who has signed is sent nothing more, so a changed address of
 * theirs is no problem.
 */
export function resendProblems(s: EnvelopeSnapshot, signerId?: string): string[] {
  return [...new Set(recordProblems(s, s.signers.filter((p) => (signerId ? p.id === signerId : p.status !== 'signed'))))];
}

/** The envelope someone reviewed: what a send or resend is compared with once more, just before it acts. */
export interface Reviewed {
  envelopeId: string;
  contactId: string;
  /** canonicalEnvelope of the snapshot every check was made on. */
  canonical: string;
}

export type Refused = { status: 'refused'; code: string; message: string };

export interface DraftSigner {
  role: 'primary' | 'co_signer';
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
}

export interface EnvelopeReceipt {
  action: 'sent' | 'resent' | 'voided';
  contactName: string;
  title: string;
  /** What the email says, a line each. */
  details: string[];
  /** Each signer the act emailed, and what the mail provider said. */
  recipients: ReadonlyArray<{ email: string; status: SendResult['status'] }>;
  key: string;
}

export interface EsignArm {
  /** A draft from a stored PDF, whole or not at all: any failure takes the draft back out. */
  create(
    input: {
      contactId: string; actor: string; title: string; level: 'standard' | 'high'; signers: DraftSigner[];
      document: { id: string; filename: string; bytes(): Promise<Uint8Array> };
      /** 1-based pages to keep, in order; null for all. */
      pages: number[] | null;
      templateId: string | null;
    },
    log: Logger,
  ): Promise<Refused | { status: 'created'; envelopeId: string; pageCount: number; templateBoxes: number; templateSkipped: number }>;
  /** Pages of an envelope, read from its stored files. Throws when a file cannot be read. */
  readPages(snapshot: EnvelopeSnapshot, indexes: readonly number[]): Promise<Map<number, ReadPage>>;
  send(input: Reviewed & { revision: number }, log: Logger): Promise<Refused | { status: 'sent'; deliveries: Array<{ email: string; status: SendResult['status'] }> }>;
  resend(input: Reviewed & { signerId: string; actor: string }, log: Logger): Promise<Refused | { status: SendResult['status'] }>;
  void(input: { envelopeId: string; reason: string; actor: string }, log: Logger): Promise<Refused | { status: 'voided'; notices: Array<{ email: string; status: SendResult['status'] }> }>;
  /** The working copies of a draft whose row is already gone. Throws when any may be left. */
  clearFiles(envelopeId: string): Promise<void>;
  /** The owner's copy of what went out. */
  receipt(receipt: EnvelopeReceipt, log: Logger): Promise<OwnerCopy>;
}

export interface EsignArmDeps extends MailDeps {
  db: EsignDb;
  storage: EsignStorage;
  pdf: Pick<PdfTools, 'pageCount' | 'assemblePdf'>;
  pages: PageReader;
  ownerEmail(): Promise<string | null>;
  siteUrl: string | null;
  smsEnv: { production: boolean; twilioConfigured: boolean };
  /** PII_ENCRYPTION_KEY: a signer's phone is stored encrypted. */
  piiKey: string | null;
}

const refusal = (err: HttpError): Refused => ({ status: 'refused', code: err.code ?? 'refused', message: err.publicMessage });

const ACTS = {
  sent: { heading: 'Your AI assistant sent an envelope for signature', subject: 'Sent for signature by your AI assistant' },
  resent: { heading: 'Your AI assistant sent a new signing link', subject: 'Signing link resent by your AI assistant' },
  voided: { heading: 'Your AI assistant voided an envelope', subject: 'Envelope voided by your AI assistant' },
} as const;

const DELIVERY: Record<SendResult['status'], string> = {
  sent: 'the email was accepted for delivery',
  failed: 'the email DID NOT go out',
  unknown: 'whether the email went out is unknown (the provider did not answer)',
};

export function createEsignArm(deps: EsignArmDeps): EsignArm {
  const { db, storage } = deps;

  async function clearFiles(envelopeId: string): Promise<void> {
    await storage.removeWorking(await walkWorking(storage, envelopeId));
  }

  /** Runs one of the shared acts, turning its refusals into answers. Anything else is thrown on. */
  async function act<T>(work: () => Promise<T>): Promise<T | Refused> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof HttpError) return refusal(err);
      throw err;
    }
  }

  /**
   * The record can change between a tool's checks and its act (draft_revision covers only the
   * envelope itself), so the shared code calls this last, before it changes anything.
   */
  const recheck = (r: Reviewed) => async () => {
    const { data, error } = await db.rpc('mcp_esign_snapshot', { p_envelope_id: r.envelopeId, p_contact_id: r.contactId });
    if (error) throw new HttpError(503, 'The envelope could not be checked again.', 'recheck_failed');
    if (!data || canonicalEnvelope(data as EnvelopeSnapshot) !== r.canonical) {
      throw new HttpError(409, 'The envelope or the contact changed since it was read. Read it again with get_esign_envelope.', 'changed');
    }
  };

  return {
    clearFiles,

    async create(input, log) {
      let envelopeId: string | null = null;
      try {
        let bytes = await input.document.bytes();
        if (input.pages) {
          let count: number;
          try {
            count = await deps.pdf.pageCount(bytes);
          } catch {
            throw new HttpError(400, 'That PDF could not be read. It may be damaged or password-protected.', 'unreadable_pdf');
          }
          if (input.pages.some((p) => p > count)) {
            throw new HttpError(400, `That document has ${count} page${count === 1 ? '' : 's'}; pages must be within it.`, 'invalid_pages');
          }
          // Only the chosen pages are stored, so nothing else in the document travels.
          bytes = await deps.pdf.assemblePdf(
            planMerge(input.pages.map((p, order) => ({ order, source_document_id: 'source', source_page_index: p - 1, deleted: false }))),
            [{ id: 'source', bytes }],
          );
        }
        const envelope = await createEnvelope(
          { db, smsEnv: deps.smsEnv },
          // No address or browser: the request came from the assistant's provider, not a person.
          { title: input.title, level: input.level, primaryContactId: input.contactId, actor: input.actor, via: 'connector', ip: null, userAgent: null },
          log,
        );
        envelopeId = envelope.id;
        const fileName = stripControl(input.document.filename).slice(0, MAX_FILE_NAME) || 'document.pdf';
        const added = await addDocument({ db, storage, pdf: deps.pdf }, { envelopeId, fileName, bytes: () => Promise.resolve(bytes) }, log);
        await run('document source write', db.from('esign_envelope_documents')
          .update({ source_client_document_id: input.document.id }).eq('id', added.document.id));
        for (const [order, s] of input.signers.entries()) {
          const linked = await insertSigner({ db, piiKey: deps.piiKey }, {
            envelopeId, email: s.email, firstName: s.firstName, lastName: s.lastName, role: s.role, order, contactId: input.contactId, phone: s.phone,
          });
          // The address left the record since it was read, so it matched someone else.
          if (linked.contactId !== input.contactId) {
            throw new HttpError(409, 'The contact changed while the draft was being made. Read the contact again and retry.', 'contact_changed');
          }
        }
        let template = { inserted_count: 0, skipped_count: 0 };
        if (input.templateId) {
          template = await applyTemplate(db, {
            envelope_id: envelopeId, template_id: input.templateId,
            scope: input.signers.some((s) => s.role === 'co_signer') ? 'with_co_signer' : 'primary_only',
          });
        }
        return {
          status: 'created', envelopeId, pageCount: added.document.page_count,
          templateBoxes: template.inserted_count, templateSkipped: template.skipped_count,
        };
      } catch (err) {
        if (envelopeId) {
          try {
            await run('draft rollback', db.from('esign_envelopes').delete().eq('id', envelopeId).eq('status', 'draft'));
            await clearFiles(envelopeId);
          } catch (cleanupErr) {
            log.error('an unfinished draft was not fully removed', cleanupErr, { envelope_id: envelopeId });
          }
        }
        if (err instanceof HttpError) return refusal(err);
        throw err;
      }
    },

    async readPages(snapshot, indexes) {
      const opened = new Map<string, Awaited<ReturnType<PageReader['open']>>>();
      const out = new Map<number, ReadPage>();
      for (const index of indexes) {
        const page = snapshot.pages[index];
        const doc = snapshot.documents.find((d) => d.id === page?.document_id);
        if (!page || !doc) throw new Error('that page is not in the envelope');
        let file = opened.get(doc.id);
        if (!file) {
          file = await deps.pages.open(await storage.getWorking(doc.storage_path));
          opened.set(doc.id, file);
        }
        out.set(index, await file.page(page.source_page_index));
      }
      return out;
    },

    send: ({ revision, ...reviewed }, log) =>
      act(async () => {
        const result = await sendEnvelope(deps, {
          envelopeId: reviewed.envelopeId, via: 'connector', reviewedRevision: revision, recheck: recheck(reviewed), ip: null, userAgent: null,
        }, log);
        if ('validation' in result) return { status: 'refused' as const, code: result.code, message: result.validation.join(' ') };
        return { status: 'sent' as const, deliveries: result.deliveries };
      }),

    resend: ({ signerId, actor, ...reviewed }, log) =>
      act(async () => ({
        status: await resendInvite(deps, { envelopeId: reviewed.envelopeId, signerId, actor, via: 'connector', recheck: recheck(reviewed) }, log),
      })),

    void: ({ envelopeId, reason, actor }, log) =>
      act(async () => {
        const { notices } = await voidEnvelope(deps, { envelopeId, reason, actor, via: 'connector', ip: null, userAgent: null }, log);
        return { status: 'voided' as const, notices };
      }),

    async receipt(r, log) {
      const to = await deps.ownerEmail();
      if (!to) return 'failed';
      const mailer = await createMailer(deps, log);
      const text = ACTS[r.action];
      const blocks: EmailContent['blocks'][number][] = [
        { kind: 'heading', text: text.heading },
        { kind: 'paragraph', text: `Contact: ${stripControl(r.contactName) || 'unnamed'}\nEnvelope: ${stripControl(r.title)}` },
        ...r.details.map((line) => ({ kind: 'paragraph' as const, text: stripControl(line) })),
        { kind: 'list', items: r.recipients.map((x) => `${x.email}: ${DELIVERY[x.status]}`) },
        { kind: 'button', label: 'Open e-signature', url: `${(deps.siteUrl ?? '').replace(/\/+$/, '')}/esign` },
        { kind: 'note', text: 'You get this copy for everything an AI assistant connected to your CRM emails a client.' },
      ];
      return await mailer.send(to, { subject: `${text.subject}: ${stripControl(r.title)}`, content: { preheader: 'A copy of what went out.', blocks } }, { idempotencyKey: r.key });
    },
  };
}

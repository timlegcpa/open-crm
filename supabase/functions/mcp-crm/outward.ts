// The connector's outward arm: sending and reminding a request, and the owner's copy.
//
// In process, on purpose. send_request and remind_request run send-needs-list's own
// sendList and remindList here, over the same store, instead of calling that function over
// HTTP with a shared secret. One code path sends a request whoever asks; there is no
// second credential the send-needs-list endpoint accepts, so nothing a browser could
// present reaches the connector's path; and no gateway setting or secret header has to
// be kept right. What the connector reviewed travels with the call (Reviewed): the content
// version its token was verified over, which the publish and the reminder compare, and
// the address it read back, which both re-check against the contact they load.
//
// Every message leaves through the store's sendEmail (the outbound adapter). The owner's
// copy is how the owner sees what an assistant mailed a client with no person in the loop;
// whether it went is reported to the caller, never assumed.

import type { EmailContent } from '../_shared/email-layout.ts';
import type { Logger } from '../_shared/log.ts';
import { oneLine, ownerRequestsUrl } from '../send-needs-list/needs-email.ts';
import { addItemsToList, remindList, sendList, type AddItemsResult, type AddOutcome, type NeedsSendStore } from '../send-needs-list/handler.ts';

export type OutwardSend =
  | { status: 'sent'; email: boolean | null }
  | { status: 'already_sent' | 'changed' | 'gone' | 'no_items' | 'no_email' | 'address_unconfirmed' | 'not_draft' };

export type OutwardRemind =
  | { status: 'reminded'; email: 'sent' | 'unknown'; remaining: number }
  | { status: 'not_sent' | 'nothing_open' | 'no_email' | 'address_unconfirmed' | 'email_failed' | 'changed' | 'in_progress' | 'gone' };

/** What only the connector's own database function answers, beside needs_add_items's. */
export type AddRefusal = 'inactive_key' | 'too_soon' | 'unaudited';
export type OutwardAdd = AddItemsResult<AddRefusal>;

/** Whether the owner's copy went: 'failed' covers no owner address too. */
export type OwnerCopy = 'sent' | 'failed' | 'unknown';

/** The publish refusals this arm knows. Any other is reported as 'changed': nothing was sent. */
const SEND_REFUSED = ['already_sent', 'changed', 'gone', 'no_items', 'no_email', 'address_unconfirmed', 'not_draft'] as const;

/** What the owner's copy says went out. */
export interface Receipt {
  action: 'sent' | 'reminded' | 'added';
  listId: string;
  contactId: string;
  recipientName: string;
  recipientEmail: string;
  title: string;
  intro: string | null;
  items: ReadonlyArray<{ label: string; kind: string; required: boolean }>;
  /** Whether the client's email was accepted: true, false, or null when its answer was lost. */
  clientEmail: boolean | null;
  /** A per-act key, so a retried copy is not delivered twice. */
  key: string;
}

/** What the owner is told when the connector deletes a contact. Counts under fixed labels, never a title or a file name. */
export interface ContactDeletedNotice {
  /** The name the delete was confirmed with. The contact may have typed it: it goes in as text. */
  name: string;
  /** What went with the contact, as "12 documents". */
  removed: readonly string[];
  /** What stays, in sentences. */
  kept: readonly string[];
  key: string;
}

export interface RequestOutward {
  send(input: { listId: string; actor: string; version: number; email: string }, log: Logger): Promise<OutwardSend>;
  remind(
    input: { listId: string; actor: string; version: number; email: string; recheck: () => Promise<boolean> },
    log: Logger,
  ): Promise<OutwardRemind & { reminderCount?: number }>;
  /**
   * Put items on a request that is out, through `add` (the connector's audited database
   * call), and email whoever it goes to.
   */
  add(
    input: {
      listId: string; actor: string; version: number; email: string;
      add: (to: { contactId: string; email: string; version: number }) => Promise<AddOutcome | { status: AddRefusal }>;
    },
    log: Logger,
  ): Promise<OutwardAdd>;
  /** The owner's copy of what went out, as the provider answered: 'unknown' when its answer was lost. */
  receipt(receipt: Receipt): Promise<OwnerCopy>;
  /** The owner's notice that the connector deleted a contact. */
  contactDeleted(notice: ContactDeletedNotice): Promise<OwnerCopy>;
  /** An out-of-band note to the owner (an outward act whose audit row could not be written). */
  alert(subject: string, lines: readonly string[], key: string): Promise<boolean>;
}

export function createRequestOutward(deps: {
  store: NeedsSendStore;
  siteUrl: string | null;
  /** The owner's current sign-in address (loadOwnerEmail), or null. */
  ownerEmail(): Promise<string | null>;
}): RequestOutward {
  const { store } = deps;
  const site = (): string => {
    // mcp-crm refuses to serve without SITE_URL before any tool runs; this is the backstop.
    if (!deps.siteUrl) throw new Error('SITE_URL is not set');
    return deps.siteUrl;
  };

  async function toOwner(subject: string, content: EmailContent, key: string): Promise<OwnerCopy> {
    const to = await deps.ownerEmail();
    if (!to) return 'failed';
    const org = await store.loadOrg();
    const result = await store.sendEmail({ to, subject, content, fromName: org.senderName, idempotencyKey: key });
    return result.status;
  }

  return {
    async send({ listId, actor, version, email }, log) {
      const list = await store.loadList(listId);
      if (!list) return { status: 'gone' };
      const result = await sendList(store, site(), list, actor, log, { version, email });
      if (result.status === 'sent') return { status: 'sent', email: result.email };
      // A refusal this arm does not know (a newer publish check, say) still published nothing.
      return { status: (SEND_REFUSED as readonly string[]).includes(result.status) ? result.status : 'changed' };
    },

    async remind({ listId, actor, version, email, recheck }, log) {
      const list = await store.loadList(listId);
      if (!list) return { status: 'gone' };
      const result = await remindList(store, site(), list, actor, log, { version, email, recheck });
      if (result.status !== 'reminded') return { status: result.status };
      return { status: 'reminded', email: result.email, remaining: result.remaining, reminderCount: list.reminder_count };
    },

    async add({ listId, actor, version, email, add }, log) {
      const list = await store.loadList(listId);
      if (!list) return { status: 'gone' };
      return addItemsToList<AddRefusal>(store, site(), list, add, actor, log, { version, email });
    },

    receipt(r) {
      const verb = { sent: 'sent', reminded: 'sent a reminder about', added: 'added items to' }[r.action];
      const delivery = r.clientEmail === true
        ? 'The email to the client was accepted for delivery.'
        : r.clientEmail === false
          ? 'The email to the client DID NOT go out. The request is visible in their portal; send a reminder from the CRM.'
          : 'Whether the email to the client was delivered is unknown (the provider did not answer).';
      const blocks: EmailContent['blocks'][number][] = [
        { kind: 'heading', text: `Your AI assistant ${verb} a request` },
        { kind: 'paragraph', text: `To: ${oneLine(r.recipientName) || 'this contact'} <${r.recipientEmail}>\nTitle: ${oneLine(r.title)}` },
      ];
      if (r.intro) blocks.push({ kind: 'paragraph', text: r.intro });
      blocks.push({ kind: 'list', items: r.items.map((it) => `${it.label} (${it.kind}${it.required ? '' : ', optional'})`) });
      blocks.push({ kind: 'paragraph', text: delivery });
      blocks.push({ kind: 'button', label: 'Open the requests', url: ownerRequestsUrl(site(), r.contactId) });
      blocks.push({ kind: 'note', text: 'You get this copy for everything an AI assistant connected to your CRM emails a client.' });
      const subject = `${{ sent: 'Sent by your AI assistant', reminded: 'Reminder sent by your AI assistant', added: 'Items added by your AI assistant' }[r.action]}: ${oneLine(r.title)}`;
      return toOwner(subject, { preheader: 'A copy of what went out.', blocks }, r.key);
    },

    contactDeleted(n) {
      const blocks: EmailContent['blocks'][number][] = [
        { kind: 'heading', text: 'Your AI assistant deleted a contact' },
        { kind: 'paragraph', text: `Contact: ${oneLine(n.name)}` },
        { kind: 'paragraph', text: n.removed.length > 0 ? 'Deleted with the contact:' : 'Nothing else was on the record.' },
      ];
      if (n.removed.length > 0) blocks.push({ kind: 'list', items: [...n.removed] });
      for (const text of n.kept) blocks.push({ kind: 'paragraph', text });
      blocks.push({ kind: 'note', text: 'A deleted contact cannot be brought back from the CRM. If you did not ask for this, disconnect the assistant under Settings, AI connector, and restore from a backup.' });
      return toOwner('Your AI assistant deleted a contact', { preheader: 'A contact was deleted.', blocks }, n.key);
    },

    async alert(subject, lines, key) {
      // Only an accepted alert is reported as one.
      return (await toOwner(subject, { blocks: lines.map((text) => ({ kind: 'paragraph' as const, text })) }, key)) === 'sent';
    },
  };
}

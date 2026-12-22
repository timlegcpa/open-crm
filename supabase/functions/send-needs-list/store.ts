// The send and remind paths' database and mail, over supabase-js as the server. Shared by
// send-needs-list and needs-reminder-dispatcher, so both read and count the same way.

import type { SupabaseClient } from '@supabase/supabase-js';
import { renderEmail } from '../_shared/email-layout.ts';
import type { OrgIdentity } from '../_shared/organization.ts';
import type { EmailMessage, SendResult } from '../_shared/outbound.ts';
import type { AddOutcome, ListProgress, NeedsContactRow, NeedsListRow, NeedsSendStore, RecipientCheck, ReminderClaim, SendOutcome } from './handler.ts';

export const LIST_COLUMNS = 'id, contact_id, title, intro_message, status, content_version, reminder_count, recipient';

export function createNeedsSendStore(deps: {
  server: SupabaseClient;
  org: { load(): Promise<OrgIdentity> };
  outbound: { sendEmail(message: EmailMessage): Promise<SendResult> };
}): NeedsSendStore {
  const { server } = deps;
  return {
    async loadList(listId) {
      const { data, error } = await server.from('needs_lists').select(LIST_COLUMNS).eq('id', listId).maybeSingle();
      if (error) throw error;
      return (data as NeedsListRow | null) ?? null;
    },

    async loadRecipient(listId) {
      const { data, error } = await server.rpc('needs_recipient', { p_list_id: listId });
      if (error) throw error;
      return ((data as NeedsContactRow[] | null) ?? [])[0] ?? null;
    },

    async recipientUnconfirmed(listId) {
      const { data, error } = await server.rpc('needs_recipient_unconfirmed', { p_list_id: listId });
      if (error) throw error;
      // Anything but a plain no is a yes: never send on an answer that could not be read.
      return data !== false;
    },

    async countItems(listId) {
      const { count, error } = await server.from('needs_items').select('id', { count: 'exact', head: true }).eq('list_id', listId);
      if (error) throw error;
      return count ?? 0;
    },

    async progress(listId) {
      const { data, error } = await server.rpc('needs_list_progress', { p_list_ids: [listId] });
      if (error) throw error;
      const row = ((data as ListProgress[] | null) ?? [])[0];
      return row ?? { actionable: 0, fulfilled: 0, required_open: 0 };
    },

    async recipientHasLogin(contactId, recipient) {
      const { data, error } = await server.rpc('needs_recipient_has_login', { p_contact_id: contactId, p_recipient: recipient });
      if (error) throw error;
      return data === true;
    },

    async issueStartLink({ listId, contactId, email, tokenHash, expiresAt, actorId }) {
      const { data, error } = await server.rpc('needs_issue_start_link', {
        p_list_id: listId,
        p_contact_id: contactId,
        p_email: email,
        p_token_hash: tokenHash,
        p_expires_at: expiresAt.toISOString(),
        p_actor: actorId,
      });
      if (error) {
        if (error.message === 'contact_changed' || error.message === 'address_changed' || error.message === 'address_unconfirmed') {
          return { refused: error.message };
        }
        throw error;
      }
      return { id: data as string };
    },

    async expireStartLink(linkId) {
      const { error } = await server.rpc('expire_start_link', { p_id: linkId });
      if (error) throw error;
    },

    async supersedeStartLinks(listId, keepLinkId) {
      const { error } = await server.rpc('needs_supersede_start_links', { p_list_id: listId, p_keep: keepLinkId });
      if (error) throw error;
    },

    async sendList(listId, expectedVersion, { contactId, email }) {
      const { data, error } = await server.rpc('needs_send_list', {
        p_list_id: listId,
        p_expected_version: expectedVersion,
        p_contact_id: contactId,
        p_email: email,
      });
      if (error) throw error;
      return data as SendOutcome;
    },

    async addItems(listId, { contactId, email, version, items }) {
      const { data, error } = await server.rpc('needs_add_items', {
        p_list_id: listId, p_contact_id: contactId, p_email: email, p_expected_version: version, p_items: items,
      });
      if (error) {
        // The tables' own rules on an item (its kind, a length, a category in use): nothing
        // was added. Any other failure is not known to have added nothing, so it is thrown.
        if (/^(22|23)/.test(error.code ?? '')) return { status: 'invalid' };
        throw error;
      }
      return data as AddOutcome;
    },

    async recipientCurrent(listId, { contactId, email }) {
      const { data, error } = await server.rpc('needs_recipient_current', { p_list_id: listId, p_contact_id: contactId, p_email: email });
      if (error) throw error;
      return data as RecipientCheck;
    },

    async claimReminder(listId, expectedCount) {
      const { data, error } = await server.rpc('needs_claim_reminder', { p_list_id: listId, p_expected_count: expectedCount });
      if (error) throw error;
      return data as ReminderClaim;
    },

    async releaseReminder(listId, claimedCount, previous) {
      const { error } = await server.rpc('needs_release_reminder', { p_list_id: listId, p_claimed_count: claimedCount, p_previous: previous });
      if (error) throw error;
    },

    loadOrg: () => deps.org.load(),

    async sendEmail({ to, subject, content, fromName, idempotencyKey }) {
      const identity = await deps.org.load();
      const message = renderEmail(identity, content);
      return deps.outbound.sendEmail({ to, subject, html: message.html, text: message.text, fromName, idempotencyKey });
    },
  };
}

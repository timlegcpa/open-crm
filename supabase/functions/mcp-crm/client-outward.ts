// The connector's other outward arm: a fax of a contact's document, an email to one contact,
// and the owner's copy of either.
//
// A download link lives only in here and in the email. compose() mints the token and hands
// the tool its hash to store; the address itself is in the closure that sends the email, so
// no tool result, stored row, owner's copy or log line can carry it.

import { randomTokenBase64Url, sha256Hex } from '../_shared/crypto.ts';
import { renderEmail, type EmailBlock } from '../_shared/email-layout.ts';
import type { FaxSender, FaxSendRequest, FaxSendResult } from '../_shared/fax-send.ts';
import type { Logger } from '../_shared/log.ts';
import type { OrgIdentity } from '../_shared/organization.ts';
import { OutboundConfigError, type EmailMessage, type SendResult } from '../_shared/outbound.ts';
import { clientEmailBlocks, type ClientEmail } from './client-email.ts';
import type { OwnerCopy } from './outward.ts';

/** The public page a link opens. The token follows '#', so it never reaches a server log or a Referer. */
export const downloadUrl = (siteUrl: string, token: string): string => `${siteUrl.replace(/\/+$/, '')}/download#t=${token}`;

export interface ComposedEmail {
  /** SHA-256 of the download link's token; null when the email names no document. */
  linkHash: string | null;
  /** Asks the mail provider once. 'failed' means it did not go out. */
  send(): Promise<'sent' | 'failed' | 'unknown'>;
}

export interface ClientOutward {
  faxConfigured: boolean;
  sendFax(request: FaxSendRequest, log: Logger): Promise<FaxSendResult>;
  compose(email: ClientEmail): Promise<ComposedEmail>;
  /** The owner's copy, to their sign-in address. */
  copy(subject: string, lines: readonly string[], key: string): Promise<OwnerCopy>;
}

export function createClientOutward(deps: {
  siteUrl: string | null;
  sender: FaxSender;
  loadOrg(): Promise<OrgIdentity>;
  sendEmail(message: EmailMessage): Promise<SendResult>;
  ownerEmail(): Promise<string | null>;
}): ClientOutward {
  return {
    faxConfigured: deps.sender.configured,
    sendFax: (request, log) => deps.sender.send(request, log),

    async compose(email) {
      const blocks: EmailBlock[] = clientEmailBlocks(email.body);
      let linkHash: string | null = null;
      if (email.document_name !== null) {
        if (!deps.siteUrl) throw new Error('SITE_URL is not set');
        const token = randomTokenBase64Url();
        linkHash = await sha256Hex(token);
        blocks.push(
          { kind: 'button', label: `Download ${email.document_name}`, url: downloadUrl(deps.siteUrl, token) },
          { kind: 'note', text: 'This link works once and expires in 7 days.' },
        );
      }
      const org = await deps.loadOrg();
      const { html, text } = renderEmail(org, { blocks });
      return {
        linkHash,
        async send() {
          try {
            const result = await deps.sendEmail({
              to: email.recipient, subject: email.subject, html, text, fromName: org.senderName, idempotencyKey: `client-email:${email.id}`,
            });
            return result.status;
          } catch (err) {
            // No mail provider is set up, so nothing can have gone out. Any other throw is unclear.
            return err instanceof OutboundConfigError ? 'failed' : 'unknown';
          }
        },
      };
    },

    async copy(subject, lines, key) {
      const to = await deps.ownerEmail();
      if (!to) return 'failed';
      const org = await deps.loadOrg();
      const { html, text } = renderEmail(org, { blocks: lines.map((line) => ({ kind: 'paragraph' as const, text: line })) });
      try {
        return (await deps.sendEmail({ to, subject, html, text, fromName: org.senderName, idempotencyKey: key })).status;
      } catch (err) {
        if (err instanceof OutboundConfigError) return 'failed';
        throw err;
      }
    },
  };
}

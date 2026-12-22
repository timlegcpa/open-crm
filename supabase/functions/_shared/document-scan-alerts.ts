// The virus scan's two emails to the owner.
//
//   infected  once for each locked file. document-scan sends it as it locks; one that did not
//             go is still owed, and the daily portal digest job sends it.
//   stalled   files have waited more than a day, so the scanner has probably stopped. Sent by
//             the daily job, once a day at most, and only while scanning is set up.

import { renderEmail, type EmailBlock } from './email-layout.ts';
import type { OrgIdentity } from './organization.ts';
import type { EmailMessage, SendResult } from './outbound.ts';
import { MIN_SECRET_LENGTH } from './secrets.ts';

export interface ScanAlertDeps {
  db: { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };
  loadOrg(): Promise<OrgIdentity>;
  ownerEmail(): Promise<string | null>;
  sendEmail(message: EmailMessage): Promise<SendResult>;
  siteUrl: string | null;
}

export interface ScanAlerts {
  infected(): Promise<void>;
  stalled(configured: boolean): Promise<void>;
}

/** Scanning is set up when document-scan would accept the secret. */
export const scanConfigured = (secret: string | null | undefined): boolean => (secret ?? '').length >= MIN_SECRET_LENGTH;

export function createScanAlerts(deps: ScanAlertDeps): ScanAlerts {
  const rpc = async (fn: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const { data, error } = await deps.db.rpc(fn, args);
    if (error) throw error;
    return data;
  };
  async function mail(subject: string, blocks: EmailBlock[], idempotencyKey: string): Promise<SendResult['status']> {
    const to = await deps.ownerEmail();
    if (!to) throw new Error('the owner has no address');
    const org = await deps.loadOrg();
    const { html, text } = renderEmail(org, { blocks });
    return (await deps.sendEmail({ to, subject, html, text, fromName: org.senderName, idempotencyKey })).status;
  }

  return {
    async infected() {
      const due = (await rpc('document_scan_alerts_due')) as Array<{ id: string; virus_name: string; filename: string | null; contact_id: string | null }>;
      for (const lock of due) {
        const link = deps.siteUrl && lock.contact_id ? `${deps.siteUrl.replace(/\/+$/, '')}/contacts/${lock.contact_id}` : null;
        const status = await mail('A stored file is infected and locked', [
          { kind: 'heading', text: 'The virus scan found an infected file' },
          { kind: 'paragraph', text: 'It is locked: nobody can open, download or send it from the CRM. Anyone who opened it before now may still have a copy.' },
          { kind: 'list', items: [`File: ${lock.filename ?? 'its record was deleted'}`, `Found: ${lock.virus_name}`] },
          ...(link ? [{ kind: 'button' as const, label: 'Open the contact', url: link }] : []),
        ], `document-locked:${lock.id}`);
        if (status !== 'failed') await rpc('document_scan_alert_done', { p_lock_id: lock.id });
      }
    },

    async stalled(configured) {
      const found = (await rpc('document_scan_claim_stalled', { p_configured: configured })) as { waiting: number; oldest: string; day: string } | null;
      if (!found) return;
      const files = found.waiting === 1 ? '1 file has' : `${found.waiting} files have`;
      await mail('The virus scan has fallen behind', [
        { kind: 'heading', text: 'Files are waiting for a virus scan' },
        { kind: 'paragraph', text: `${files} waited more than a day, the oldest since ${found.oldest.slice(0, 10)}. The scanner may have stopped, or cannot read them.` },
        { kind: 'paragraph', text: 'Files that wait still open as usual. This email comes once a day until they are scanned.' },
      ], `document-scan-stalled:${found.day}`);
    },
  };
}

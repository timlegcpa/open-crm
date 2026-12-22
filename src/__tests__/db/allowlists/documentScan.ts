import type { DomainAllowlist } from './types';

/**
 * 0026_document_scan. The owner's session asks the lock question through the two storage
 * policies, and the documents screens ask for the labels, which are refused to a client.
 */
export const allowlist: DomainAllowlist = {
  authenticatedCallable: ['document_object_locked(text,text)', 'signed_pdf_envelope(text)', 'contact_document_scans(uuid)'],
  serverRpcs: [
    'document_locked(uuid)',
    'document_scan_next(integer)',
    'document_scan_source(uuid)',
    'document_scan_hand_out(uuid,text,text,text,text)',
    'document_scan_result(uuid,text,text,text,jsonb,jsonb,text,text)',
    'document_scan_alerts_due()',
    'document_scan_alert_done(uuid)',
    'document_scan_claim_stalled(boolean)',
  ],
};

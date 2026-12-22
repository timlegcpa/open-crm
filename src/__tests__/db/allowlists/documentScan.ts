import type { DomainAllowlist } from './types';

/** 0026_document_scan. The owner's session asks the lock question through the two storage policies. */
export const allowlist: DomainAllowlist = {
  authenticatedCallable: ['document_object_locked(text,text)'],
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

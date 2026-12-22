import type { CallContext, FnRequest } from './supabase';
import type { Row } from './postgrest';

const fax = (row: Row): Row => ({
  provider_fax_id: null, contact_id: null, document_id: null, document_name: null, pages: 2, failure_code: null, file_size: 1200,
  filed_at: null, dismissed_at: null, completed_at: '2026-10-06T15:02:00Z', created_at: '2026-10-06T15:00:00Z', ...row,
});

/** Faxes (0021): faxing is set up, with one received fax waiting to be filed. */
export const faxTables = {
  fax_numbers: [] as Row[],
  faxes: [fax({ id: '00000000-0000-4000-8000-000000000a01', direction: 'inbound', status: 'received', remote_number: '+15555550142' })],
};

/** crm-fax, as its handler answers. */
export const faxFunctions = (pdf: Buffer) => ({
  'crm-fax': (req: FnRequest, ctx: CallContext) => {
    const input = req.json as { action: string; request_id: string; fax_id: string; contact_id: string; document_id: string; to: string };
    if (input.action === 'status') return { json: { configured: true, fax_number: '+15555550100' } };
    if (input.action === 'view') return { body: pdf, contentType: 'application/octet-stream' };
    if (input.action === 'send') {
      const row = fax({
        id: input.request_id, direction: 'outbound', status: 'sending', remote_number: input.to, contact_id: input.contact_id,
        document_id: input.document_id, document_name: 'Service agreement.pdf', completed_at: null,
      });
      ctx.table('faxes').push(row);
      return { json: row };
    }
    if (input.action === 'file') ctx.table('faxes').find((f) => f.id === input.fax_id)!.filed_at = '2026-10-06T16:00:00Z';
    return { json: { ok: true } };
  },
});

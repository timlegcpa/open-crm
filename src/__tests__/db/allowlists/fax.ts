import type { DomainAllowlist } from './types';

/** 0021_faxes. The owner's browser reads, and may only change the numbers an assistant may fax. */
export const allowlist: DomainAllowlist = {
  authenticatedCallable: ['fax_number_set(text,boolean)'],
  definerWriteExempt: {
    'fax_number_set(text,boolean)': 'owner only: a View-as-client session is a client session, which never passes is_owner()',
  },
  serverRpcs: [
    'fax_audit(text,uuid,text,jsonb,text,text)',
    'fax_source(uuid,uuid,text)',
    'fax_claim_send(uuid,uuid,uuid,text,text,text,uuid,text,text)',
    'fax_settle(uuid,text,text,text,integer,timestamp with time zone)',
    'fax_open_sends()',
    'fax_received_done(text[])',
    'fax_receive(text,text,integer,timestamp with time zone,text,text,text,bigint)',
    'fax_copies_to_clear()',
    'fax_copy_cleared(uuid)',
    'fax_open(uuid,uuid,text,text)',
    'fax_confirmation(uuid)',
    'fax_file(uuid,uuid,text,text,uuid,text,text)',
    'fax_dismiss(uuid,uuid,text,text)',
    'mcp_list_faxes(integer,uuid,text,text)',
    'mcp_preview_fax(uuid,uuid,text,uuid,text,text)',
  ],
};

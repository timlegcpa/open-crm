import type { DomainAllowlist } from './types';

/** 0022_client_emails. The owner's browser reads, and may only confirm an address. */
export const allowlist: DomainAllowlist = {
  authenticatedCallable: ['confirm_contact_email(uuid,text)'],
  definerWriteExempt: {
    'confirm_contact_email(uuid,text)': 'owner only: a View-as-client session is a client session, which never passes is_owner()',
  },
  serverRpcs: [
    'client_email_refusal(uuid)',
    'mcp_preview_client_email(uuid,text,text,uuid,uuid,text,text)',
    'mcp_client_email(uuid,uuid)',
    'mcp_claim_client_email(uuid,uuid,text,uuid,text,text)',
    'mcp_settle_client_email(uuid,text)',
    'document_link_lookup(text)',
    'document_link_use(text,text,text)',
  ],
};

import type { DomainAllowlist } from './types';

/** 0022_client_emails. Every function is the server's: the owner's browser reads, never writes. */
export const allowlist: DomainAllowlist = {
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

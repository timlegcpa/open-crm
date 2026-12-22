import { getSupabase } from '@/lib/supabase';

export type EmailKind = 'primary' | 'spouse';
export type EmailLabel = 'business' | 'personal' | 'other';

export const EMAIL_LABELS: EmailLabel[] = ['business', 'personal', 'other'];

export interface ContactEmail {
  id: string;
  contact_id: string;
  kind: EmailKind;
  email: string;
  label: EmailLabel;
  is_default: boolean;
  created_at: string;
  /** When an AI assistant or a lead form put it here; null once the owner vouched for it. */
  unconfirmed_since?: string | null;
}

export async function listContactEmails(contactId: string): Promise<ContactEmail[]> {
  const { data, error } = await getSupabase()
    .from('contact_emails')
    .select('id, contact_id, kind, email, label, is_default, created_at, unconfirmed_since')
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as ContactEmail[];
}

export interface NewContactEmail {
  contactId: string;
  kind: EmailKind;
  email: string;
  label: EmailLabel;
}

/**
 * Adds an address as a non-default row. Making it the default is a separate call to
 * `setDefaultContactEmail`, which demotes the old default in the same transaction; an
 * insert with `is_default: true` would collide with the one-default-per-kind index.
 */
export async function addContactEmail(input: NewContactEmail): Promise<string> {
  const row = {
    contact_id: input.contactId,
    kind: input.kind,
    email: input.email,
    label: input.label,
    is_default: false,
  };
  const { data, error } = await getSupabase().from('contact_emails').insert(row).select('id').single();
  if (error) throw error;
  return (data as { id: string }).id;
}

/** Changes an address or its label. The default flag moves only through the RPC. */
export async function updateContactEmail(id: string, fields: { email: string; label: EmailLabel }): Promise<void> {
  const payload = { email: fields.email, label: fields.label };
  const { error } = await getSupabase().from('contact_emails').update(payload).eq('id', id);
  if (error) throw error;
}

export async function deleteContactEmail(id: string): Promise<void> {
  const { error } = await getSupabase().from('contact_emails').delete().eq('id', id);
  if (error) throw error;
}

/**
 * The spouse address, when an AI assistant set it and the owner has not confirmed it yet;
 * null otherwise. While it stands, no request goes there (0019_requests.sql).
 */
export async function getUnconfirmedSpouseEmail(contactId: string): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('contacts')
    .select('spouse_email, spouse_email_unconfirmed_since')
    .eq('id', contactId)
    .maybeSingle();
  if (error) throw error;
  const row = data as { spouse_email?: string | null; spouse_email_unconfirmed_since?: string | null } | null;
  return row?.spouse_email_unconfirmed_since ? (row.spouse_email ?? null) : null;
}

/** Confirms the spouse address the screen showed. False when it is no longer that one. */
export async function confirmContactSpouseEmail(contactId: string, email: string): Promise<boolean> {
  const { data, error } = await getSupabase().rpc('confirm_contact_spouse_email', { p_contact_id: contactId, p_email: email });
  if (error) throw error;
  return data === true;
}

/**
 * The contact's address, when an AI assistant set it and the owner has not confirmed it yet;
 * null otherwise. While it stands, an assistant and the schedules email nothing there (0022_client_emails.sql).
 */
export async function getUnconfirmedEmail(contactId: string): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('contacts')
    .select('email, email_unconfirmed_since')
    .eq('id', contactId)
    .maybeSingle();
  if (error) throw error;
  const row = data as { email?: string | null; email_unconfirmed_since?: string | null } | null;
  return row?.email_unconfirmed_since ? (row.email ?? null) : null;
}

/** Confirms the address the screen showed. False when it is no longer that one. */
export async function confirmContactEmail(contactId: string, email: string): Promise<boolean> {
  const { data, error } = await getSupabase().rpc('confirm_contact_email', { p_contact_id: contactId, p_email: email });
  if (error) throw error;
  return data === true;
}

export async function setDefaultContactEmail(id: string, contactId: string, kind: EmailKind): Promise<void> {
  const { error } = await getSupabase().rpc('contact_emails_set_default', {
    p_id: id,
    p_contact_id: contactId,
    p_kind: kind,
  });
  if (error) throw error;
}

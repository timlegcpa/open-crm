import { z } from 'zod';
import { getSupabase } from '@/lib/supabase';
import { invokeEdge } from '@/lib/edge';

/**
 * Faxes: the log the owner reads, and the calls to crm-fax and fax-sync. The browser
 * only READS faxes (0021_faxes.sql); every act on one is an edge function's. The list of
 * numbers an assistant may fax is the owner's to change, through fax_number_set.
 */

export const faxKeys = {
  all: ['faxes'] as const,
  status: () => ['faxes', 'status'] as const,
  waiting: () => ['faxes', 'waiting'] as const,
  waitingCount: () => ['faxes', 'waiting', 'count'] as const,
  sent: () => ['faxes', 'sent'] as const,
  allowed: () => ['faxes', 'allowed'] as const,
  forDocument: (documentId: string) => ['faxes', 'document', documentId] as const,
};

/** The newest rows each list shows. */
export const FAX_LIST_LIMIT = 100;

const faxSchema = z.object({
  id: z.string(),
  status: z.enum(['attempting', 'sending', 'delivered', 'failed', 'unknown', 'received']),
  remote_number: z.string().nullable(),
  contact_id: z.string().nullable(),
  document_id: z.string().nullable(),
  document_name: z.string().nullable(),
  pages: z.number().nullable(),
  failure_code: z.string().nullable(),
  /** Null when the pages could not be brought in. */
  file_size: z.number().nullable(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
});
export type FaxRow = z.infer<typeof faxSchema>;

const COLUMNS = 'id, status, remote_number, contact_id, document_id, document_name, pages, failure_code, file_size, created_at, completed_at';

async function readFaxes(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<FaxRow[]> {
  const { data, error } = await query;
  if (error) throw error;
  return z.array(faxSchema).parse(data ?? []);
}

const faxes = () => getSupabase().from('faxes');

/** Received, neither filed nor dismissed. */
export const listWaiting = () =>
  readFaxes(faxes().select(COLUMNS).eq('direction', 'inbound').is('filed_at', null).is('dismissed_at', null)
    .order('created_at', { ascending: false }).limit(FAX_LIST_LIMIT));

export const listSent = () =>
  readFaxes(faxes().select(COLUMNS).eq('direction', 'outbound').order('created_at', { ascending: false }).limit(FAX_LIST_LIMIT));

export const listForDocument = (documentId: string) =>
  readFaxes(faxes().select(COLUMNS).eq('document_id', documentId).eq('direction', 'outbound')
    .order('created_at', { ascending: false }).limit(5));

export async function countWaiting(): Promise<number> {
  const { count, error } = await faxes().select('id', { count: 'exact', head: true })
    .eq('direction', 'inbound').is('filed_at', null).is('dismissed_at', null);
  if (error) throw error;
  return count ?? 0;
}

/** The numbers an AI assistant may fax (fax_numbers). */
export async function listAllowedNumbers(): Promise<string[]> {
  const { data, error } = await getSupabase().from('fax_numbers').select('number').order('created_at', { ascending: false });
  if (error) throw error;
  return z.array(z.object({ number: z.string() })).parse(data ?? []).map((r) => r.number);
}
export async function setAllowedNumber(v: { number: string; allowed: boolean }): Promise<void> {
  const { error } = await getSupabase().rpc('fax_number_set', { p_number: v.number, p_allowed: v.allowed });
  if (error) throw error;
}

const statusSchema = z.object({ configured: z.boolean(), fax_number: z.string().nullable() });
export type FaxSetup = z.infer<typeof statusSchema>;
export const getFaxSetup = () => invokeEdge('crm-fax', { action: 'status' }, { parse: (d) => statusSchema.parse(d) });
/** The settings change only with a deploy, so one answer serves the session. */
export const FAX_SETUP_QUERY = { queryKey: faxKeys.status(), queryFn: getFaxSetup, staleTime: Infinity } as const;

const sendSchema = z.object({ id: z.string(), status: faxSchema.shape.status, failure_code: z.string().nullable() });
export type SendFaxAnswer = z.infer<typeof sendSchema>;

/** `requestId` is the fax's own id: asked again with the same one, nothing is sent twice. */
export const sendFax = (v: { requestId: string; contactId: string; documentId: string; to: string }) =>
  invokeEdge('crm-fax', { action: 'send', request_id: v.requestId, contact_id: v.contactId, document_id: v.documentId, to: v.to },
    { parse: (d) => sendSchema.parse(d) });

const asPdf = (data: unknown): Blob => {
  if (!(data instanceof Blob)) throw new Error('not a file');
  return new Blob([data], { type: 'application/pdf' });
};
export const viewFax = (faxId: string) => invokeEdge('crm-fax', { action: 'view', fax_id: faxId }, { parse: asPdf });
export const faxConfirmation = (faxId: string) => invokeEdge('crm-fax', { action: 'confirmation', fax_id: faxId }, { parse: asPdf });

export const fileFax = (v: { faxId: string; contactId: string; filename: string; folderPath: string }) =>
  invokeEdge('crm-fax', { action: 'file', fax_id: v.faxId, contact_id: v.contactId, filename: v.filename, folder_path: v.folderPath });
export const dismissFax = (faxId: string) => invokeEdge('crm-fax', { action: 'dismiss', fax_id: faxId });

/** The five-minute check, now. */
export const checkForFaxes = () => invokeEdge('fax-sync', {});

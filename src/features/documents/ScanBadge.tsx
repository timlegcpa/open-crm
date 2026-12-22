import { useQuery } from '@tanstack/react-query';
import { ToneBadge } from '@/components/ui/tone-badge';
import { isSuspicious } from '../../../supabase/functions/_shared/document-scan';
import { documentKeys, listDocumentScans } from './api';

/**
 * What the optional virus scan says about a document, for the owner. A clean file shows
 * nothing, and neither does an unscanned one on a CRM with no scanner. One request answers
 * for every badge of a contact.
 */
export function ScanBadge({ contactId, docId }: { contactId: string; docId: string }) {
  const { data } = useQuery({ queryKey: documentKeys.scans(contactId), queryFn: () => listDocumentScans(contactId), staleTime: 60_000 });
  const scan = data?.[docId];
  if (!scan) return null;
  if (scan.locked) {
    const why = scan.virus_name ? `The virus scan found ${scan.virus_name}.` : 'This file was made from one the virus scan locked.';
    return <ToneBadge variant="error" className="shrink-0" title={`${why} Nobody can open, download or send it.`}>Infected, locked</ToneBadge>;
  }
  if (isSuspicious(scan)) {
    return <ToneBadge variant="warning" className="shrink-0" title="The virus scan found active content, or text written to steer an AI assistant. Open it with care.">Suspicious content</ToneBadge>;
  }
  if (!scan.waiting) return null;
  return <ToneBadge variant="neutral" className="shrink-0" title="Waiting for the virus scan. It opens as usual.">Not scanned yet</ToneBadge>;
}

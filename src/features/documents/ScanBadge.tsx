import { useQuery } from '@tanstack/react-query';
import { ToneBadge } from '@/components/ui/tone-badge';
import { getSupabase } from '@/lib/supabase';
import { isSuspicious, type ScanFacts } from '../../../supabase/functions/_shared/document-scan';

/** Its own component, so the setting is asked for only where a file waits. */
function NotScannedYet() {
  const { data: setUp } = useQuery({
    queryKey: ['client-documents', 'scan-set-up'],
    queryFn: async () => {
      const { data, error } = await getSupabase().from('app_settings').select('key').eq('key', 'document_scan').maybeSingle();
      if (error) throw error;
      return data !== null;
    },
    staleTime: 5 * 60_000,
  });
  if (!setUp) return null;
  return <ToneBadge variant="neutral" className="shrink-0" title="Waiting for the virus scan. It opens as usual.">Not scanned yet</ToneBadge>;
}

/**
 * What the optional virus scan says about a document, for the owner. A scanned, unremarkable
 * file shows nothing, and neither does an unscanned one on a CRM with no scanner: the
 * `document_scan` setting exists only from the scanner's first call on (0026).
 */
export function ScanBadge({ doc }: { doc: ScanFacts }) {
  if (doc.virus_name) {
    return <ToneBadge variant="error" className="shrink-0" title={`The virus scan found ${doc.virus_name}. Nobody can open, download or send this file.`}>Infected, locked</ToneBadge>;
  }
  if (isSuspicious(doc)) {
    return <ToneBadge variant="warning" className="shrink-0" title="The virus scan found active content, or text written to steer an AI assistant. Open it with care.">Suspicious content</ToneBadge>;
  }
  // undefined: a reader that did not ask. That is not "not scanned".
  return doc.virus_scanned_at === null ? <NotScannedYet /> : null;
}

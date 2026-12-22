import { useQuery } from '@tanstack/react-query';
import { CountBadge } from '@/components/ui/count-badge';
import type { ShellCountProps } from '@/features/types';
import { countWaiting, faxKeys } from './api';

// Received faxes nobody has filed or dismissed. The schedule brings them in every five minutes.
function useWaiting(): number | undefined {
  return useQuery({
    queryKey: faxKeys.waitingCount(), queryFn: countWaiting, staleTime: 60_000, refetchInterval: 60_000, refetchIntervalInBackground: false,
  }).data;
}

/** On the rail's Faxes item. */
export function WaitingFaxBadge() {
  return <CountBadge value={useWaiting()} title="Received faxes to file" />;
}

/** The same figure in the shell's bottom bar. */
export function WaitingFaxCount({ children }: ShellCountProps) {
  return <>{children(useWaiting())}</>;
}

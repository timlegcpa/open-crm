import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Panel } from '@/components/layout/page';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getErrorMessage } from '@/lib/errors';
import { formatFaxNumber, normalizeFaxNumber } from '../../../supabase/functions/_shared/fax-number';
import { faxKeys, listAllowedNumbers, setAllowedNumber } from './api';

const LINE = 'text-[13px] text-muted-foreground';

/** The numbers an AI assistant may fax. The database refuses it any other. */
export function AllowedNumbers() {
  const queryClient = useQueryClient();
  const numbers = useQuery({ queryKey: faxKeys.allowed(), queryFn: listAllowedNumbers });
  const [typed, setTyped] = useState('');
  const number = normalizeFaxNumber(typed);
  const change = useMutation({
    mutationFn: setAllowedNumber,
    onSuccess: (_answer, v) => { if (v.allowed) setTyped(''); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: faxKeys.allowed() }),
  });
  return (
    <Panel title="Numbers your assistant may fax">
      <div className="flex flex-col gap-3 px-3.5 py-3">
        <p className={LINE}>
          An AI assistant connected to this CRM can fax only these numbers, and only after you say yes. A number you fax yourself is added here.
        </p>
        {numbers.isError ? (
          <p role="alert" className="text-[13px] text-destructive">Could not load the numbers.</p>
        ) : !numbers.data ? (
          <p className={LINE}>Loading...</p>
        ) : numbers.data.length === 0 ? (
          <p className={LINE}>No numbers yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {numbers.data.map((n) => (
              <li key={n} className="flex items-center justify-between gap-3 py-1.5 text-[13px]">
                <span className="tabular-nums">{formatFaxNumber(n)}</span>
                <Button
                  size="xs" variant="ghost" disabled={change.isPending} aria-label={`Remove ${formatFaxNumber(n)}`}
                  onClick={() => change.mutate({ number: n, allowed: false })}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex max-w-sm gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (number && !change.isPending) change.mutate({ number, allowed: true });
          }}
        >
          <Input type="tel" autoComplete="off" maxLength={40} aria-label="Fax number to allow" placeholder="(555) 555-0100" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <Button type="submit" size="sm" variant="outline" disabled={!number || change.isPending}>Allow</Button>
        </form>
        {change.isError && <p role="alert" className="text-[13px] text-destructive">{getErrorMessage(change.error, 'That did not work. Try again.')}</p>}
      </div>
    </Panel>
  );
}

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { contactDisplayName, getContact } from '@/api/contacts';
import { queryKeys } from '@/api/queryKeys';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { StatusPill } from '@/components/ui/status-pill';
import { isEdgeError } from '@/lib/edge';
import { getErrorMessage } from '@/lib/errors';
import { formatDateTime } from '@/lib/format';
import { formatFaxNumber, normalizeFaxNumber } from '../../../supabase/functions/_shared/fax-number';
import { faxKeys, listForDocument, sendFax } from './api';
import { faxNumberText, faxProblem, faxStatus } from './words';

/** Server errors that say for certain nothing went out; any other 5xx, or no answer, is unclear. */
const NOTHING_SENT: Record<string, string> = {
  unreadable: 'That document could not be opened. Nothing was sent.',
  unreachable: 'The fax service did not accept the sign-in. Nothing was sent.',
};

/**
 * Fax one PDF: the number, then a last look at the file, the contact and the number before
 * anything goes out.
 *
 * `requestId` is made when the last look opens and is the fax's own id, so pressing Send
 * twice, or again after a lost answer, is one fax. After a lost answer there is no Back,
 * which would make a new id and so a second fax.
 */
export function FaxDialog({ contactId, documentId, name, onClose }: { contactId: string; documentId: string; name: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [number, setNumber] = useState('');
  const [requestId, setRequestId] = useState<string | null>(null);
  const to = normalizeFaxNumber(number);
  const contact = useQuery({ queryKey: queryKeys.contacts.detail(contactId), queryFn: () => getContact(contactId) });
  const earlier = useQuery({ queryKey: faxKeys.forDocument(documentId), queryFn: () => listForDocument(documentId) });

  const send = useMutation({
    mutationFn: (v: { requestId: string; to: string }) => sendFax({ ...v, contactId, documentId }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: faxKeys.all }),
  });
  const backToNumber = () => {
    setRequestId(null);
    send.reset();
  };
  const close = () => {
    if (!send.isPending) onClose();
  };

  const answer = send.data;
  const err = send.error;
  const certain = isEdgeError(err) && ((err.status ?? 500) < 500 || (err.code !== null && err.code in NOTHING_SENT));
  const lost = send.isError && !certain;
  const problem = answer ? faxProblem(answer) : null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{answer ? 'Fax' : requestId ? 'Check before sending' : 'Send as fax'}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{name}</DialogDescription>
        </DialogHeader>

        {answer ? (
          <div role="status" className="flex flex-col gap-2 text-[13px]">
            <div className="flex items-center gap-2">
              <StatusPill dotClassName={faxStatus(answer.status).dot}>{faxStatus(answer.status).label}</StatusPill>
              <span className="tabular-nums">{to && formatFaxNumber(to)}</span>
            </div>
            <p className="text-muted-foreground">{problem ?? 'The Faxes page shows the result within a few minutes.'}</p>
          </div>
        ) : requestId && to ? (
          <div className="flex flex-col gap-3 text-[13px]">
            <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-y-1.5">
              <dt className="text-muted-foreground">File</dt>
              <dd className="[overflow-wrap:anywhere]">{name}</dd>
              <dt className="text-muted-foreground">Contact</dt>
              <dd className="[overflow-wrap:anywhere]">
                {contact.data ? contactDisplayName(contact.data) : contact.isPending ? 'Loading...' : 'Could not load the name'}
              </dd>
              <dt className="text-muted-foreground">Fax to</dt>
              <dd className="text-[15px] font-semibold tabular-nums">{formatFaxNumber(to)}</dd>
            </dl>
            {send.isError && (
              <p role="alert" className="text-destructive">
                {lost
                  ? 'The CRM did not answer, so this fax may already be going out. Press Check again: it will not send twice.'
                  : (isEdgeError(err) && err.code && NOTHING_SENT[err.code]) || getErrorMessage(err, 'The fax could not be sent.')}
              </p>
            )}
          </div>
        ) : (
          <form
            id="fax-number-form"
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (to) setRequestId(crypto.randomUUID());
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="fax-number">Fax number</Label>
              <Input id="fax-number" type="tel" autoComplete="off" maxLength={40} value={number} onChange={(e) => setNumber(e.target.value)} />
              <p className="text-xs text-muted-foreground">A US or Canadian number, with its area code.</p>
            </div>
            {earlier.data && earlier.data.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <p className="text-xs text-muted-foreground">This file was faxed before</p>
                <ul className="flex flex-col gap-1">
                  {earlier.data.map((f) => (
                    <li key={f.id} className="flex flex-wrap items-center gap-2 text-[13px]" title={faxProblem(f) ?? undefined}>
                      <StatusPill dotClassName={faxStatus(f.status).dot}>{faxStatus(f.status).label}</StatusPill>
                      <span className="tabular-nums">{faxNumberText(f.remote_number)}</span>
                      <span className="text-muted-foreground">{formatDateTime(f.created_at)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </form>
        )}

        <DialogFooter>
          {answer ? (
            <>
              {answer.status === 'failed' && <Button variant="outline" onClick={backToNumber}>Try again</Button>}
              <Button onClick={close}>Close</Button>
            </>
          ) : requestId ? (
            <>
              {lost ? (
                <Button variant="outline" onClick={close}>Close</Button>
              ) : (
                <Button variant="outline" disabled={send.isPending} onClick={backToNumber}>Back</Button>
              )}
              <Button disabled={send.isPending || !to} onClick={() => to && send.mutate({ requestId, to })}>
                {send.isPending ? 'Sending...' : lost ? 'Check again' : 'Send fax'}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={close}>Cancel</Button>
              <Button type="submit" form="fax-number-form" disabled={!to}>Next</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

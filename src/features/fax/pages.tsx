import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { links } from '@/features/links';
import { EmptyState, PAGE, PageHeader, Panel, TABLE_TH, TABLE_TR } from '@/components/layout/page';
import { Button } from '@/components/ui/button';
import { StatusPill } from '@/components/ui/status-pill';
import { Table, TableBody, TableCell, TableHeader, TableRow } from '@/components/ui/table';
import { downloadBlob } from '@/lib/download';
import { getErrorMessage } from '@/lib/errors';
import { formatDateTime, NO_VALUE_TEXT, toISODate } from '@/lib/format';
import { AllowedNumbers } from './AllowedNumbers';
import { checkForFaxes, FAX_LIST_LIMIT, FAX_SETUP_QUERY, faxConfirmation, faxKeys, listSent, listWaiting, type FaxRow } from './api';
import { ReceivedFaxDialog } from './ReceivedFaxDialog';
import { faxNumberText, faxProblem, faxStatus, pagesText } from './words';

const LINE = 'px-3.5 py-3 text-[13px] text-muted-foreground';
const POLL = { refetchInterval: 60_000, refetchIntervalInBackground: false } as const;

/** Received faxes waiting to be filed, and the faxes sent. */
export function FaxesPage() {
  const queryClient = useQueryClient();
  const setup = useQuery(FAX_SETUP_QUERY);
  const waiting = useQuery({ queryKey: faxKeys.waiting(), queryFn: listWaiting, ...POLL });
  const sent = useQuery({ queryKey: faxKeys.sent(), queryFn: listSent, ...POLL });
  const [open, setOpen] = useState<FaxRow | null>(null);
  const check = useMutation({
    mutationFn: checkForFaxes,
    onError: (err) => toast.error(getErrorMessage(err, 'The check did not finish.')),
    onSettled: () => queryClient.invalidateQueries({ queryKey: faxKeys.all }),
  });
  const confirmation = useMutation({
    mutationFn: (fax: FaxRow) => faxConfirmation(fax.id),
    onSuccess: (pdf, fax) => downloadBlob(pdf, `Fax confirmation ${toISODate(new Date(fax.completed_at ?? fax.created_at))}.pdf`),
    onError: (err) => toast.error(getErrorMessage(err, 'The confirmation could not be made.')),
  });

  const configured = setup.data?.configured === true;
  const number = configured ? setup.data?.fax_number : null;
  const none = waiting.data?.length === 0 && sent.data?.length === 0;
  return (
    <>
      <PageHeader
        title="Faxes"
        subtitle={number ? `Your number is ${faxNumberText(number)}` : undefined}
        actions={configured ? <Button size="sm" variant="outline" disabled={check.isPending} onClick={() => check.mutate()}>{check.isPending ? 'Checking...' : 'Check now'}</Button> : undefined}
      />
      <div className={`${PAGE} flex flex-col gap-4`}>
        {setup.isError && <p role="alert" className="text-[13px] text-destructive">Could not check whether faxing is set up. {getErrorMessage(setup.error)}</p>}
        {setup.data && !configured && (
          <EmptyState
            title="Faxing is not set up"
            description="Sending and receiving faxes needs a Sinch account and a fax number. Whoever runs this CRM's server adds its settings; docs/configuration.md lists them."
          />
        )}
        {(configured || none === false) && (
          <>
            <Panel title="To file">
              {waiting.isError ? (
                <p role="alert" className={LINE}>Could not load received faxes.</p>
              ) : !waiting.data ? (
                <p className={LINE}>Loading...</p>
              ) : waiting.data.length === 0 ? (
                <p className={LINE}>No faxes are waiting. New ones arrive here within five minutes.</p>
              ) : (
                <ul className="divide-y divide-border">
                  {waiting.data.map((f) => (
                    <li key={f.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2 text-[13px]">
                      <span className="font-medium tabular-nums">{faxNumberText(f.remote_number)}</span>
                      <span className="text-muted-foreground">{pagesText(f.pages)}</span>
                      <span className="min-w-0 flex-1 text-muted-foreground">{faxProblem(f)}</span>
                      <span className="text-muted-foreground">{formatDateTime(f.completed_at ?? f.created_at)}</span>
                      <Button size="xs" variant="outline" onClick={() => setOpen(f)} aria-label={`Open the fax from ${faxNumberText(f.remote_number)}`}>Open</Button>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <Panel title="Sent">
              {sent.isError ? (
                <p role="alert" className={LINE}>Could not load sent faxes.</p>
              ) : !sent.data ? (
                <p className={LINE}>Loading...</p>
              ) : sent.data.length === 0 ? (
                <p className={LINE}>Nothing sent yet. Open a PDF in Documents and choose Send as fax.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <th className={TABLE_TH}>To</th>
                      <th className={TABLE_TH}>Document</th>
                      <th className={`${TABLE_TH} hidden sm:table-cell`}>Sent</th>
                      <th className={TABLE_TH}>Status</th>
                      <th className={TABLE_TH}><span className="sr-only">Confirmation</span></th>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sent.data.map((f) => (
                      <TableRow key={f.id} className={TABLE_TR}>
                        <TableCell className="whitespace-nowrap tabular-nums">{faxNumberText(f.remote_number)}</TableCell>
                        <TableCell className="[overflow-wrap:anywhere]">
                          {f.document_id ? <Link className="hover:underline" to={links.document(f.document_id)}>{f.document_name}</Link> : (f.document_name ?? NO_VALUE_TEXT)}
                          {faxProblem(f) && <p className="text-xs text-muted-foreground">{faxProblem(f)}</p>}
                        </TableCell>
                        <TableCell className="hidden whitespace-nowrap sm:table-cell">{formatDateTime(f.created_at)}</TableCell>
                        <TableCell><StatusPill dotClassName={faxStatus(f.status).dot}>{faxStatus(f.status).label}</StatusPill></TableCell>
                        <TableCell className="text-right">
                          {f.status === 'delivered' && configured && (
                            <Button size="xs" variant="ghost" disabled={confirmation.isPending} onClick={() => confirmation.mutate(f)}>Confirmation</Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {sent.data?.length === FAX_LIST_LIMIT && <p className={LINE}>Showing the newest {FAX_LIST_LIMIT}.</p>}
            </Panel>
            <AllowedNumbers />
          </>
        )}
      </div>
      {open && <ReceivedFaxDialog fax={open} onClose={() => setOpen(null)} />}
    </>
  );
}

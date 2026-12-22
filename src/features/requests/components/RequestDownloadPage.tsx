import { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Download, Inbox } from 'lucide-react';
import { contactDisplayName, getContact, isUuid } from '@/api/contacts';
import { EmptyState, PAGE, PageHeader, Panel } from '@/components/layout/page';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { documentBlob } from '@/features/documents/api';
import { links } from '@/features/links';
import { downloadBlob } from '@/lib/download';
import { getErrorMessage } from '@/lib/errors';
import { getRequest } from '../api';
import { isSensitive } from '../lib/requests';
import { buildRequestPackage } from '../lib/requestPackage';

/**
 * /requests/:id/download: one request as a zip, made here, in the owner's browser. It
 * starts when the page opens (the AI connector hands out this address, never the files)
 * and again on the button.
 */
export function RequestDownloadPage() {
  const { id } = useParams();
  const requestId = isUuid(id) ? id : null;
  const make = useMutation({
    mutationFn: async (listId: string) => {
      // Read fresh each time: the client may have answered since.
      const request = await getRequest(listId);
      if (!request || request.status === 'draft') return null;
      const contact = await getContact(request.contact_id);
      const made = await buildRequestPackage(request, contact ? contactDisplayName(contact) : 'Unknown contact', documentBlob);
      downloadBlob(made.blob, made.filename);
      return made;
    },
  });
  const request = useQuery({ queryKey: ['requests', 'download', requestId ?? ''], queryFn: () => getRequest(requestId!), enabled: requestId !== null });
  const ready = request.data && request.data.status !== 'draft' ? request.data.id : null;
  const { mutate } = make;
  useEffect(() => {
    if (ready) mutate(ready);
  }, [ready, mutate]);

  const leftOut = (request.data?.items ?? []).filter((i) => isSensitive(i.kind, i.sensitive) && i.has_secret_answer).length;
  const unavailable = requestId === null || (request.isSuccess && !ready);

  return (
    <>
      <PageHeader
        title={request.data?.title ?? 'Download a request'}
        actions={
          requestId && !unavailable ? (
            <Button asChild size="sm" variant="ghost">
              <Link to={links.request(requestId)}>Back to the request</Link>
            </Button>
          ) : undefined
        }
      />
      <div className={PAGE}>
        {requestId && request.isPending && <Skeleton className="h-32 w-full" />}
        {request.error && (
          <p role="alert" className="text-[13px] text-destructive">
            Could not load the request: {getErrorMessage(request.error)}
          </p>
        )}
        {unavailable && (
          <EmptyState
            icon={<Inbox />}
            title={request.data ? 'A draft has nothing to download' : 'This request no longer exists'}
            action={
              <Button asChild size="sm" variant="outline">
                <Link to={request.data ? links.request(request.data.id) : links.requests()}>{request.data ? 'Open the draft' : 'All requests'}</Link>
              </Button>
            }
          />
        )}
        {ready && (
          <Panel title="Download" bodyClassName="flex flex-col gap-3 p-4 text-[13px]">
            <p>A zip with every file the client uploaded to this request, and README.md with their answers.</p>
            {leftOut > 0 && (
              <p className="text-muted-foreground">
                {leftOut === 1 ? '1 sensitive answer is' : `${leftOut} sensitive answers are`} left out. Reveal {leftOut === 1 ? 'it' : 'them'} on the request.
              </p>
            )}
            <p role="status">
              {make.isPending && 'Preparing the zip...'}
              {make.data && `Downloaded with ${make.data.files} ${make.data.files === 1 ? 'file' : 'files'}.`}
              {make.isSuccess && !make.data && 'This request no longer exists.'}
            </p>
            {make.data && make.data.missing.length > 0 && (
              <p role="alert" className="break-words text-destructive">
                Not in the zip, because {make.data.missing.length === 1 ? 'it' : 'they'} could not be read: {make.data.missing.join(', ')}
              </p>
            )}
            {make.error && (
              <p role="alert" className="text-destructive">
                {getErrorMessage(make.error, 'The zip was not made. Try again.')}
              </p>
            )}
            <div>
              <Button size="sm" variant="outline" disabled={make.isPending} onClick={() => mutate(ready)}>
                <Download aria-hidden /> Download again
              </Button>
            </div>
          </Panel>
        )}
      </div>
    </>
  );
}

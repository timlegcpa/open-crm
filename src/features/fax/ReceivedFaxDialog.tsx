import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ContactPicker } from '@/components/contacts/ContactPicker';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { documentKeys, folderKeys, listAllFolders } from '@/features/documents/api';
import { fullPathOf } from '@/features/documents/explorer/types';
import PreviewSurface from '@/features/documents/viewer/PreviewSurface';
import { downloadBlob } from '@/lib/download';
import { getErrorMessage } from '@/lib/errors';
import { formatDateTime, toISODate } from '@/lib/format';
import { dismissFax, faxKeys, fileFax, viewFax, type FaxRow } from './api';
import { faxNumberText, faxProblem, pagesText } from './words';

/** Where a fax goes when no other folder is picked; made on the contact when it is missing. */
const FAX_FOLDER = '/Faxes/';

/** One received fax: its pages, and the contact and folder to file it under. */
export function ReceivedFaxDialog({ fax, onClose }: { fax: FaxRow; onClose: () => void }) {
  const queryClient = useQueryClient();
  const receivedAt = fax.completed_at ?? fax.created_at;
  const defaultName = `Fax ${toISODate(new Date(receivedAt))}`;
  const [contact, setContact] = useState<{ id: string; name: string } | null>(null);
  const [folder, setFolder] = useState(FAX_FOLDER);
  const [name, setName] = useState(defaultName);
  const readable = fax.file_size !== null;
  const problem = faxProblem(fax);

  const folders = useQuery({
    queryKey: folderKeys.listAll(contact?.id ?? '', 'owner'),
    queryFn: () => listAllFolders(contact!.id, 'owner'),
    enabled: contact !== null,
  });
  const paths = [FAX_FOLDER, ...[...new Set((folders.data ?? []).map(fullPathOf))].filter((p) => p !== FAX_FOLDER).sort((a, b) => a.localeCompare(b))];

  const done = (message: string) => {
    for (const queryKey of [faxKeys.all, documentKeys.all, folderKeys.all]) void queryClient.invalidateQueries({ queryKey });
    toast.success(message);
    onClose();
  };
  const file = useMutation({
    mutationFn: () => fileFax({ faxId: fax.id, contactId: contact!.id, filename: name.trim(), folderPath: folder }),
    onSuccess: () => done(`Fax filed to ${contact!.name}.`),
  });
  const dismiss = useMutation({ mutationFn: () => dismissFax(fax.id), onSuccess: () => done('Fax dismissed.') });
  const busy = file.isPending || dismiss.isPending;
  const failure = file.error ?? dismiss.error;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="flex h-[90vh] flex-col gap-3 sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>Fax from {faxNumberText(fax.remote_number)}</DialogTitle>
          <DialogDescription>{[formatDateTime(receivedAt), pagesText(fax.pages)].filter(Boolean).join(', ')}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto md:flex-row md:overflow-hidden">
          <div className="h-[50vh] shrink-0 overflow-hidden rounded-md border border-border md:h-auto md:min-h-0 md:flex-1">
            {readable ? (
              <PreviewSurface
                docId={fax.id}
                name="Fax pages"
                zoom={1}
                onLoadPreview={async (id) => {
                  const blob = await viewFax(id);
                  return { url: URL.createObjectURL(blob), mimeType: 'application/pdf', filename: `${defaultName}.pdf`, blob };
                }}
                onDownload={(id) => {
                  viewFax(id).then((blob) => downloadBlob(blob, `${defaultName}.pdf`), (err) => toast.error(getErrorMessage(err, 'The fax could not be opened.')));
                }}
              />
            ) : (
              <p className="p-6 text-center text-[13px] text-muted-foreground">{problem}</p>
            )}
          </div>
          <form
            className="flex w-full shrink-0 flex-col gap-3 md:w-72"
            onSubmit={(e) => {
              e.preventDefault();
              if (contact && name.trim() && !busy) file.mutate();
            }}
          >
            {readable && (
              <>
                {problem && <p className="text-[13px] text-destructive">{problem}</p>}
                <div className="flex flex-col items-start gap-1.5">
                  <p className="text-sm font-medium">Contact</p>
                  <ContactPicker selectedId={contact?.id ?? null} onSelect={(c) => { setContact({ id: c.id, name: c.name }); setFolder(FAX_FOLDER); }}>
                    <Button type="button" variant="outline" size="sm">{contact?.name ?? 'Choose a contact'}</Button>
                  </ContactPicker>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="fax-folder">Folder</Label>
                  <Select value={folder} onValueChange={setFolder} disabled={!contact}>
                    <SelectTrigger id="fax-folder"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {paths.map((p) => <SelectItem key={p} value={p}>{p.split('/').filter(Boolean).join(' / ')}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="fax-name">File name</Label>
                  <Input id="fax-name" value={name} maxLength={180} onChange={(e) => setName(e.target.value)} />
                </div>
                <p className="text-xs text-muted-foreground">The contact will see this file in their portal.</p>
              </>
            )}
            {failure && <p role="alert" className="text-[13px] text-destructive">{getErrorMessage(failure, 'That did not work. Try again.')}</p>}
            <div className="flex gap-2">
              {readable && <Button type="submit" size="sm" disabled={!contact || !name.trim() || busy}>File</Button>}
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => dismiss.mutate()} title="Take a fax you do not need off this list">
                Dismiss
              </Button>
            </div>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}

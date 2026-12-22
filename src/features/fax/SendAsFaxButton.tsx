import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FAX_SETUP_QUERY } from './api';
import { FaxDialog } from './FaxDialog';

/** Fax the open document. Only for a PDF, and only once faxing is set up. */
export function SendAsFaxButton({ contactId, documentId, name, mimeType }: { contactId: string; documentId: string; name: string; mimeType: string }) {
  const isPdf = mimeType === 'application/pdf';
  const setup = useQuery({ ...FAX_SETUP_QUERY, enabled: isPdf });
  const [open, setOpen] = useState(false);
  if (!isPdf || !setup.data?.configured) return null;
  return (
    <>
      <Button variant="ghost" size="xs" onClick={() => setOpen(true)} title="Send this document as a fax">
        <Printer />
        Send as fax
      </Button>
      {open && <FaxDialog contactId={contactId} documentId={documentId} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

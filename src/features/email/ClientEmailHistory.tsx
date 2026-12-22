import { useQuery } from '@tanstack/react-query';
import type { ContactTabProps } from '@/features/types';
import { Panel } from '@/components/layout/page';
import { StatusPill } from '@/components/ui/status-pill';
import { formatDateTime } from '@/lib/format';
import { emailKeys, listClientEmails, type ClientEmail } from './api';
import { TONE_DOT } from './status';

/** `attempting` that never settled may have gone out, so it reads as unconfirmed too. */
const STATE: Record<ClientEmail['status'], { label: string; dot: string }> = {
  sent: { label: 'Sent', dot: TONE_DOT.success },
  failed: { label: 'Not sent', dot: TONE_DOT.error },
  unknown: { label: 'Unconfirmed', dot: TONE_DOT.warning },
  attempting: { label: 'Unconfirmed', dot: TONE_DOT.warning },
};

function documentLine(e: ClientEmail): string {
  if (e.status === 'failed' || !e.link) return `Document: ${e.document_name}.`;
  if (e.link.used_at) return `Document: ${e.document_name}. Downloaded ${formatDateTime(e.link.used_at)}.`;
  return Date.parse(e.link.expires_at) <= Date.now()
    ? `Document: ${e.document_name}. The link expired unused.`
    : `Document: ${e.document_name}. Not downloaded yet; the link works until ${formatDateTime(e.link.expires_at)}.`;
}

/** What an AI assistant emailed this contact, in full: each opens to its text. Nothing sent: nothing rendered. */
export function ClientEmailHistory({ contactId }: ContactTabProps) {
  const rows = useQuery({ queryKey: emailKeys.toContact(contactId), queryFn: () => listClientEmails(contactId) });
  if (rows.isError) {
    return (
      <Panel title="Email from your assistant">
        <p role="alert" className="px-3.5 py-3 text-[13px] text-destructive">Could not load these emails.</p>
      </Panel>
    );
  }
  if (!rows.data || rows.data.length === 0) return null;
  return (
    <Panel title="Email from your assistant">
      <ul className="divide-y divide-border">
        {rows.data.map((e) => (
          <li key={e.id} className="px-3.5 py-2 text-[13px]">
            <details>
              <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1">
                <StatusPill dotClassName={STATE[e.status].dot}>{STATE[e.status].label}</StatusPill>
                <span className="min-w-0 flex-1 truncate">{e.subject}</span>
                <span className="hidden truncate text-muted-foreground md:inline">{e.recipient}</span>
                <span className="shrink-0 text-muted-foreground">{formatDateTime(e.attempted_at ?? e.created_at)}</span>
              </summary>
              <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{e.body}</p>
              {e.document_name && <p className="mt-2 text-muted-foreground">{documentLine(e)}</p>}
            </details>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

import { formatFaxNumber } from '../../../supabase/functions/_shared/fax-number';
import type { FaxRow } from './api';

/** A fax's state in the owner's words. `unknown` may have gone out, so it never reads as a failure. */
const STATUS: Record<FaxRow['status'], { label: string; dot: string }> = {
  attempting: { label: 'Sending', dot: 'bg-muted-foreground' },
  sending: { label: 'Sending', dot: 'bg-muted-foreground' },
  delivered: { label: 'Delivered', dot: 'bg-success' },
  failed: { label: 'Failed', dot: 'bg-destructive' },
  unknown: { label: 'Unconfirmed', dot: 'bg-warning' },
  received: { label: 'Received', dot: 'bg-link' },
};
export const faxStatus = (status: FaxRow['status']) => STATUS[status];

const PROBLEMS: Record<string, string> = {
  // Sent.
  no_credit: 'The fax account is out of credit. Nothing was sent.',
  file_refused: 'The fax service refused the file as too large. Nothing was sent.',
  number_refused: 'The fax service refused the number. Nothing was sent.',
  busy_service: 'The fax service was busy and took nothing. Try again in a few minutes.',
  not_accepted: 'The fax service did not accept the fax. Nothing was sent.',
  conversion: 'The fax service could not turn the file into fax pages.',
  no_connection: 'No fax machine answered at that number.',
  transmission: 'The call dropped before every page went through.',
  not_delivered: 'The fax was not delivered.',
  // Received.
  no_pages: 'The fax service has no pages for this fax.',
  too_large: 'This fax is too large to bring in. It is still at the fax service.',
  not_a_pdf: 'The pages could not be read. They are still at the fax service.',
  incomplete: 'The call dropped, so some pages may be missing.',
};

/** What went wrong, or what "Unconfirmed" means; null when there is nothing to say. */
export function faxProblem(fax: Pick<FaxRow, 'status' | 'failure_code'>): string | null {
  if (fax.status === 'unknown') {
    return 'The fax service did not say whether this went out. It may have. The CRM keeps checking; ask the other side before you send it again.';
  }
  return fax.failure_code ? (PROBLEMS[fax.failure_code] ?? PROBLEMS.not_delivered) : null;
}

export const faxNumberText = (number: string | null) => (number ? formatFaxNumber(number) : 'Number withheld');
export const pagesText = (pages: number | null) => (pages === null ? '' : pages === 1 ? '1 page' : `${pages} pages`);

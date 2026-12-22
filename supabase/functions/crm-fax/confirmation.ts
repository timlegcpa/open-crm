// The confirmation page of a delivered fax: one page of what the provider reported, made
// when the owner asks for it. It is not filed anywhere by itself, because every document
// section of a contact is one the client can open in the portal.

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { formatFaxNumber } from '../_shared/fax-number.ts';

export interface ConfirmationFacts {
  document_name: string;
  remote_number: string;
  pages: number | null;
  completed_at: string | null;
  created_at: string;
  provider_fax_id: string | null;
}

/** The standard PDF fonts hold Latin text only: anything else prints as '?', never throws. */
export const printable = (s: string): string => s.replace(/[^\x20-\x7e\xa1-\xff]/g, '?');

const when = (iso: string | null): string => (iso ? `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'Not reported');

/** The lines the page states, label and value. A fact the provider did not report says so. */
export function confirmationLines(f: ConfirmationFacts, from: string, orgName: string): [string, string][] {
  return [
    ['From', `${orgName}, ${formatFaxNumber(from)}`],
    ['To', formatFaxNumber(f.remote_number)],
    ['Document', f.document_name],
    ['Result', 'Delivered'],
    ['Pages', f.pages === null ? 'Not reported' : String(f.pages)],
    ['Sent', when(f.created_at)],
    ['Delivered', when(f.completed_at)],
    ['Reference', f.provider_fax_id ?? 'Not reported'],
  ];
}

export async function buildConfirmation(f: ConfirmationFacts, from: string, orgName: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Fax confirmation');
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);
  page.drawText('Fax confirmation', { x: 72, y: 700, size: 20, font: bold, color: ink });
  let y = 660;
  for (const [label, value] of confirmationLines(f, from, orgName)) {
    page.drawText(label, { x: 72, y, size: 11, font: bold, color: ink });
    // Wrapped by characters: a file name can be 255 of them with no space.
    for (const line of printable(value).match(/.{1,60}/g) ?? ['']) {
      page.drawText(line, { x: 170, y, size: 11, font: regular, color: ink });
      y -= 16;
    }
    y -= 8;
  }
  return await pdf.save();
}

// An address the owner has not vouched for: an AI assistant or a lead form set it, or it is
// no longer on the contact (0027). An envelope carries a document, so none goes there.
import { call, type EsignDb } from './db.ts';

export const addressVouched = (db: EsignDb, contactId: string, email: string): Promise<boolean> =>
  call<boolean>(db, 'contact_address_vouched', { p_contact_id: contactId, p_email: email });

export const addressNotVouchedText = (email: string): string =>
  `The address ${email} is not confirmed on the contact: an AI assistant or a lead form set it, or it was removed since. Open the contact and press Confirm address, or use the address that is there now.`;

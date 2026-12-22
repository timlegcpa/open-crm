// An address an AI assistant or a lead form set, which the owner has not vouched for (0027):
// an envelope carries a document, so none goes there.
import { call, type EsignDb } from './db.ts';

export const addressUnconfirmed = (db: EsignDb, contactId: string, email: string): Promise<boolean> =>
  call<boolean>(db, 'contact_address_unconfirmed', { p_contact_id: contactId, p_email: email });

export const addressUnconfirmedText = (email: string): string =>
  `An AI assistant or a lead form set the address ${email}. Open the contact, check it and press Confirm address, then send again.`;

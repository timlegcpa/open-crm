// delete-contact: the owner's delete of a contact. Owner only.
//
// The delete itself is the claim protocol in _shared/contact-delete.ts, which the AI
// connector's delete_contact tool runs too, so there is one way to delete a contact.
//
// The door (origin, method, owner check, body cap, headers, generic errors) is
// createHandler's. Everything outside this file is injected, so the tests run this exact
// code against the real migrations in PGlite with only the Auth boundary faked.

import type { AuthOutcome, OwnerPrincipal } from '../_shared/auth.ts';
import { deleteContact, type ContactDeleteOps } from '../_shared/contact-delete.ts';
import { createHandler, HttpError, REFUSALS } from '../_shared/handler.ts';
import { isUuid } from '../_shared/http.ts';
import type { LogSink } from '../_shared/log.ts';

export type { BeginResult } from '../_shared/contact-delete.ts';

export interface DeleteContactDeps extends ContactDeleteOps {
  allowedOrigins: string[];
  /** _shared/auth.ts authorizeOwner, bound to the function's clients. */
  authorizeOwner(token: string): Promise<AuthOutcome<OwnerPrincipal>>;
  /** `orphanedUserIds`: sign-ins that outlived their deleted rows, for the owner to remove. */
  audit(ownerId: string, contactId: string, portalUsersRemoved: number, orphanedUserIds: string[]): Promise<void>;
  /** Where log lines go; the console when omitted. Tests collect them. */
  logSink?: LogSink;
}

const GENERIC_FAILURE = { error: 'The contact could not be deleted. Try again.' };

export function createDeleteContactHandler(deps: DeleteContactDeps): (req: Request) => Promise<Response> {
  return createHandler({
    name: 'delete-contact',
    allowedOrigins: deps.allowedOrigins,
    auth: { owner: deps.authorizeOwner },
    maxBodyBytes: 1024,
    logSink: deps.logSink,
    async handle({ principal, body, json, log }) {
      const id = (body as { contact_id?: unknown } | null)?.contact_id;
      if (!isUuid(id)) throw new HttpError(REFUSALS.badRequest.status, REFUSALS.badRequest.error, REFUSALS.badRequest.code);

      const result = await deleteContact(deps, id, log);
      if (result.status === 'already_gone') return json(200, { deleted: true, already_gone: true });
      if (result.status === 'in_progress') return json(409, { error: 'delete_in_progress' });
      if (result.status !== 'deleted') return json(500, GENERIC_FAILURE);

      try {
        await deps.audit(principal.userId, id, result.signInsRemoved, result.orphanedUserIds);
      } catch (err) {
        log.error('audit failed', err);
      }
      return json(200, { deleted: true });
    },
  });
}

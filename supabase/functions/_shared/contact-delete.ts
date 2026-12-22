// The one way a contact is deleted, whoever asks: the owner's delete-contact function and
// the AI connector's delete_contact tool both run deleteContact() here.
//
// A contact's portal accounts hold Auth sign-in users, which Postgres cannot delete in
// the same transaction as the rows. So the delete runs as a claim (0002_contacts.sql):
//   begin   locks the contact, suspends its accounts, returns their sign-in users
//   approve the caller's last word under the claim, before anything is destroyed
//   destroy deletes those Auth users (an already-missing user counts as destroyed)
//   finish  deletes the accounts and the contact under the claim
//   release on any failure or refusal after begin, restores what is left and clears the
//           claim (after expiring the contact's pending start links, once any sign-in was
//           destroyed)
//
// Stored files are never deleted here: their rows go with the contact, the objects stay.

import type { Logger } from './log.ts';

export interface BeginResult {
  exists_now: boolean;
  blocking_code: string | null;
  user_ids: string[];
  prior: Record<string, string>;
  claim: string | null;
}

export interface ContactDeleteOps {
  begin(contactId: string): Promise<BeginResult>;
  /** 'missing' when the user was already gone. Throws on any other failure. */
  deleteAuthUser(userId: string): Promise<'deleted' | 'missing'>;
  finish(contactId: string, claim: string): Promise<string[]>;
  /** Marks every pending start link of the contact expired. */
  expireStartLinks(contactId: string): Promise<void>;
  release(contactId: string, prior: Record<string, string>, claim: string, destroyed: string[]): Promise<void>;
}

export type ContactDeleteResult =
  | { status: 'deleted'; signInsRemoved: number; orphanedUserIds: string[] }
  | { status: 'already_gone' }
  | { status: 'in_progress' }
  /** approve said no. Nothing was destroyed, and the claim is released. */
  | { status: 'refused' }
  /**
   * It stopped partway. `signInsRemoved` sign-ins are gone for good. `at` says where: at
   * 'finish' the final delete was attempted and its answer was an error, so a lost answer
   * may hide a delete that did commit.
   */
  | { status: 'failed'; at: 'begin' | 'approve' | 'destroy' | 'finish'; signInsRemoved: number };

export async function deleteContact(
  ops: ContactDeleteOps,
  contactId: string,
  log: Logger,
  /** Run under the claim, before the first sign-in is destroyed. false refuses the delete. */
  approve?: (claim: string) => Promise<boolean>,
): Promise<ContactDeleteResult> {
  let begun: BeginResult;
  try {
    begun = await ops.begin(contactId);
  } catch (err) {
    log.error('begin failed', err);
    return { status: 'failed', at: 'begin', signInsRemoved: 0 };
  }
  if (!begun.exists_now) return { status: 'already_gone' };
  if (begun.blocking_code) return { status: 'in_progress' };
  const claim = begun.claim!;

  const destroyed: string[] = [];
  const letGo = async (): Promise<void> => {
    // Once a sign-in is destroyed its address is free, and lifting the claim lets an
    // account attach to this contact again, so a start link sent earlier to that address
    // could recreate the sign-in while another account keeps the contact alive. Expire
    // the contact's pending start links BEFORE the claim lifts: until then the claim
    // refuses any account write, and afterwards a redemption finds its link expired.
    // Only once something was destroyed, so a refusal before that changes nothing.
    // Logged, not fatal: the release must still run, and after it the redemption check
    // (start_link_access_revoked) refuses every link of the contact on its own, because
    // the release deactivates each account it left without a sign-in, so any account
    // still active holds one. This makes the links read as expired. revoke-portal-access
    // has no such cover, so it expires them inside its own transaction (0016).
    if (destroyed.length > 0) {
      try {
        await ops.expireStartLinks(contactId);
      } catch (linksErr) {
        log.error('start link expiry failed', linksErr);
      }
    }
    try {
      await ops.release(contactId, begun.prior, claim, destroyed);
    } catch (releaseErr) {
      // The claim expires on its own after five minutes; a retry then starts clean.
      log.error('release failed', releaseErr);
    }
  };
  const undo = async (at: 'approve' | 'destroy' | 'finish', err: unknown): Promise<ContactDeleteResult> => {
    log.error(`${at} failed`, err);
    await letGo();
    return { status: 'failed', at, signInsRemoved: destroyed.length };
  };

  if (approve) {
    try {
      if (!(await approve(claim))) {
        await letGo();
        return { status: 'refused' };
      }
    } catch (err) {
      return undo('approve', err);
    }
  }

  try {
    for (const userId of begun.user_ids) {
      await ops.deleteAuthUser(userId);
      destroyed.push(userId);
    }
  } catch (err) {
    return undo('destroy', err);
  }

  let heldAtDelete: string[];
  try {
    heldAtDelete = await ops.finish(contactId, claim);
  } catch (err) {
    return undo('finish', err);
  }

  // The claim refuses any new sign-in attaching to these accounts, so this is empty.
  // If it is not, the rows are gone and the sign-ins must not outlive them.
  const orphanedUserIds: string[] = [];
  for (const userId of heldAtDelete.filter((held) => !destroyed.includes(held))) {
    try {
      await ops.deleteAuthUser(userId);
      destroyed.push(userId);
    } catch (err) {
      orphanedUserIds.push(userId);
      // The user id goes to the caller's audit row, not to the function log.
      log.error('late sign-in delete failed', err);
    }
  }
  return { status: 'deleted', signInsRemoved: destroyed.length, orphanedUserIds };
}

/** The slice of a service-role supabase-js client the operations use. */
export interface ContactDeleteClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
  auth: { admin: { deleteUser(userId: string): PromiseLike<{ error: { status?: number } | null }> } };
  // deno-lint-ignore no-explicit-any -- supabase-js's query builder; only the chain below is used
  from(table: string): any;
}

/** The real operations, over the server's own client. Each runs as the service role. */
export function createContactDeleteOps(server: ContactDeleteClient): ContactDeleteOps {
  const call = async (fn: string, args: Record<string, unknown>): Promise<unknown> => {
    const { data, error } = await server.rpc(fn, args);
    if (error) throw error;
    return data;
  };
  return {
    async begin(contactId) {
      // RETURNS TABLE: always one row, with user_ids and prior initialised before any branch.
      const [row] = (await call('admin_contact_delete_begin', { p_contact_id: contactId })) as BeginResult[];
      return row;
    },
    async deleteAuthUser(userId) {
      const { error } = await server.auth.admin.deleteUser(userId);
      if (!error) return 'deleted';
      if (error.status === 404) return 'missing';
      throw error;
    },
    async finish(contactId, claim) {
      return ((await call('admin_delete_contact', { p_contact_id: contactId, p_claim: claim })) as string[] | null) ?? [];
    },
    async expireStartLinks(contactId) {
      const { error } = await server
        .from('pending_signup_requests')
        .update({ status: 'expired' })
        .eq('contact_id', contactId)
        .eq('status', 'pending');
      if (error) throw error;
    },
    async release(contactId, prior, claim, destroyed) {
      await call('admin_contact_delete_release', { p_contact_id: contactId, p_prior: prior, p_claim: claim, p_destroyed: destroyed });
    },
  };
}

// What fax-sync does with the provider, every five minutes: settle the faxes sent, take in
// the faxes received, and delete the provider's copy of pages it no longer needs to keep.
//
// Three rules hold it together:
//   * It never sends. Nothing here calls the session's send, and a send with no answer is
//     only ever looked up.
//   * Our copy first. The provider's file is deleted only for a row fax_copies_to_clear
//     names: one settled, or one whose pages this database holds. A crash costs a second
//     look, never a fax.
//   * Not found proves nothing. An unanswered send settles only when it is found at the
//     provider under our own label; until then it stays 'unknown'.
// One part failing does not stop the others.

import type { FaxDb } from '../_shared/fax-send.ts';
import type { Logger } from '../_shared/log.ts';
import { verifyMagicBytes } from '../_shared/magic-bytes.ts';
import { failureOf, type SinchFax, type SinchSession } from '../_shared/sinch-fax.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** How far back received faxes are read: a stopped schedule this long loses none. */
export const INBOUND_WINDOW_DAYS = 90;
/** How long a delivered fax waits for its time and page count to be reported. */
export const FACTS_WAIT_MINUTES = 60;
/** Received faxes brought in per run: each is held in memory while it is encrypted. */
export const MAX_RECEIVE_PER_RUN = 20;

export interface SyncDeps {
  db: FaxDb;
  session: SinchSession;
  /** Encrypts under the documents key and answers the IV. */
  encrypt(bytes: Uint8Array): Promise<{ ciphertext: Uint8Array; iv: string }>;
  putObject(path: string, bytes: Uint8Array): Promise<void>;
  newId(): string;
  now(): Date;
  log: Logger;
}

export interface SyncCounts {
  settled: number;
  received: number;
  unreadable: number;
  cleared: number;
  problems: number;
}

/**
 * A PDF from its first bytes to its end marker. The provider's copy goes once this passes,
 * so a file cut short must not. It is not parsed: a stranger wrote it.
 */
export function wholePdf(bytes: Uint8Array): boolean {
  if (!verifyMagicBytes('application/pdf', bytes)) return false;
  return new TextDecoder('latin1').decode(bytes.subarray(-2048)).includes('%%EOF');
}

interface OpenSend {
  id: string;
  provider_fax_id: string | null;
  status: string;
  created_at: string;
}

export async function syncFaxes(deps: SyncDeps): Promise<SyncCounts> {
  const { session, log } = deps;
  const counts: SyncCounts = { settled: 0, received: 0, unreadable: 0, cleared: 0, problems: 0 };
  const rpc = async <T>(fn: string, args: Record<string, unknown> = {}): Promise<T> => {
    const { data, error } = await deps.db.rpc(fn, args);
    if (error) throw error;
    return data as T;
  };
  const problem = (step: string, err: unknown) => {
    counts.problems++;
    log.error(step, err);
  };

  /** Writes what the provider's record means for a sent fax. */
  async function settle(row: OpenSend, fax: SinchFax): Promise<void> {
    let status = 'sending';
    let code: string | null = null;
    if (fax.status === 'COMPLETED') {
      const whole = fax.completedAt !== null && fax.pages !== null;
      // The confirmation states both, so they get an hour to arrive.
      if (whole || deps.now().getTime() - Date.parse(row.created_at) > FACTS_WAIT_MINUTES * MINUTE) status = 'delivered';
    } else if (fax.status === 'FAILURE') {
      status = 'failed';
      code = failureOf(fax.errorType);
    }
    const moved = await rpc<boolean>('fax_settle', {
      p_id: row.id, p_status: status, p_provider_fax_id: fax.id, p_failure_code: code, p_pages: fax.pages, p_completed_at: fax.completedAt,
    });
    if (moved && status !== 'sending') counts.settled++;
  }

  async function settleSent(): Promise<void> {
    const open = await rpc<OpenSend[]>('fax_open_sends');
    for (const row of open) {
      if (!row.provider_fax_id) continue;
      try {
        await settle(row, await session.get(row.provider_fax_id));
      } catch (err) {
        problem('a sent fax could not be checked', err);
      }
    }
    const unanswered = open.filter((row) => !row.provider_fax_id);
    if (unanswered.length === 0) return;
    const oldest = Math.min(...unanswered.map((row) => Date.parse(row.created_at)));
    const listed = await session.list('OUTBOUND', new Date(oldest - 10 * MINUTE));
    counts.problems += listed.unreadable;
    const byLabel = new Map(listed.faxes.filter((f) => f.rowId).map((f) => [f.rowId, f]));
    for (const row of unanswered) {
      const fax = byLabel.get(row.id);
      if (fax) await settle(row, fax);
    }
  }

  async function takeIn(fax: SinchFax): Promise<void> {
    const receive = (code: string | null, held: { path: string; iv: string; size: number } | null) =>
      rpc<string>('fax_receive', {
        p_provider_fax_id: fax.id, p_remote_number: fax.from, p_pages: fax.pages,
        p_received_at: fax.completedAt ?? fax.createdAt ?? deps.now().toISOString(),
        p_failure_code: code, p_storage_path: held?.path ?? null, p_encryption_iv: held?.iv ?? null, p_file_size: held?.size ?? null,
      });

    const pdf = fax.hasFile ? await session.file(fax.id) : null;
    if (pdf === null || pdf === 'too_large' || !wholePdf(pdf)) {
      // Somebody sent it, so it shows, says why it cannot be opened, and the provider keeps its copy.
      const stored = await receive(pdf === null ? 'no_pages' : pdf === 'too_large' ? 'too_large' : 'not_a_pdf', null);
      if (stored === 'received') counts.unreadable++;
      return;
    }
    const { ciphertext, iv } = await deps.encrypt(pdf);
    const path = `faxes/${deps.now().getUTCFullYear()}/${deps.newId()}.pdf.enc`;
    await deps.putObject(path, ciphertext);
    // 'held': another run took it in first. Its copy stands and this object stays unused.
    const stored = await receive(fax.status === 'FAILURE' ? 'incomplete' : null, { path, iv, size: pdf.byteLength });
    if (stored !== 'held') counts.received++;
  }

  async function takeInReceived(): Promise<void> {
    const listed = await session.list('INBOUND', new Date(deps.now().getTime() - INBOUND_WINDOW_DAYS * DAY));
    counts.problems += listed.unreadable;
    // A call that failed with no pages has nothing to show: the sender's machine calls again.
    const arrived = listed.faxes.filter((f) => f.status === 'COMPLETED' || (f.status === 'FAILURE' && f.hasFile));
    if (arrived.length === 0) return;
    const done = new Set(await rpc<string[]>('fax_received_done', { p_provider_fax_ids: arrived.map((f) => f.id) }));
    for (const fax of arrived.filter((f) => !done.has(f.id)).slice(0, MAX_RECEIVE_PER_RUN)) {
      try {
        await takeIn(fax);
      } catch (err) {
        problem('a received fax was not taken in', err);
      }
    }
  }

  async function clearCopies(): Promise<void> {
    for (const row of await rpc<{ id: string; provider_fax_id: string }[]>('fax_copies_to_clear')) {
      try {
        await session.deleteFile(row.provider_fax_id);
        await rpc('fax_copy_cleared', { p_id: row.id });
        counts.cleared++;
      } catch (err) {
        problem("the provider's copy was not deleted", err);
      }
    }
  }

  for (const step of [settleSent, takeInReceived, clearCopies]) {
    try {
      await step();
    } catch (err) {
      problem('a fax sync step failed', err);
    }
  }
  return counts;
}

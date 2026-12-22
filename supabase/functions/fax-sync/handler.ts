// fax-sync: asks the fax provider what happened since the last run (sync.ts). The job
// runner calls it every five minutes with the cron secret (`fax:sync`); the owner's Faxes
// page may run it by hand ("Check now"). It polls because the provider does not sign its
// callbacks. Safe to run twice at once: every write is one guarded database function.
// Not set up is success with nothing done, so an install without a fax provider sees no
// failing job.

import type { AuthOutcome, OwnerPrincipal } from '../_shared/auth.ts';
import { createHandler } from '../_shared/handler.ts';
import type { LogSink } from '../_shared/log.ts';
import type { SinchSession } from '../_shared/sinch-fax.ts';
import { syncFaxes, type SyncDeps } from './sync.ts';

export interface FaxSyncDeps extends Omit<SyncDeps, 'session' | 'log'> {
  allowedOrigins: string[];
  cronSecret: string | null | undefined;
  authorizeOwner(token: string): Promise<AuthOutcome<OwnerPrincipal>>;
  /** Null when the provider's settings are missing. */
  open: (() => Promise<SinchSession>) | null;
  logSink?: LogSink;
}

export function createFaxSyncHandler(deps: FaxSyncDeps): (req: Request) => Promise<Response> {
  return createHandler({
    name: 'fax-sync',
    allowedOrigins: deps.allowedOrigins,
    auth: { cron: { secret: deps.cronSecret }, owner: deps.authorizeOwner },
    body: 'optional_json',
    logSink: deps.logSink,
    async handle({ json, log }) {
      if (!deps.open) return json(200, { ok: true, configured: false });
      const counts = await syncFaxes({ ...deps, session: await deps.open(), log });
      return json(200, { ok: true, configured: true, ...counts });
    },
  });
}

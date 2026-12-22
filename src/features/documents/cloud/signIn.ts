import { getSupabase } from '@/lib/supabase';

/**
 * A signal for work that belongs to one sign-in: aborted when that account signs out, here
 * or in another tab, or when another account takes its place. A token refresh is the same
 * account, so it aborts nothing.
 *
 * It listens to Auth itself, not to React: the work can outlive the page that started it.
 */
let held: { userId: string; controller: AbortController } | null = null;
/** The account Auth last told of; undefined before it has said anything. */
let known: string | null | undefined;
let watching = false;

// Registered once, on first use, and kept: files handed over go on being uploaded, or
// retried, under the same signal. Nothing here may call supabase.auth.* (it can deadlock).
function watch(): void {
  if (watching) return;
  watching = true;
  getSupabase().auth.onAuthStateChange((event, session) => {
    known = event === 'SIGNED_OUT' ? null : (session?.user?.id ?? null);
    if (held && held.userId !== known) {
      held.controller.abort();
      held = null;
    }
  });
}

export function signInSignal(userId: string): AbortSignal {
  watch();
  // A click on a page drawn just before the account changed.
  if (known !== undefined && known !== userId) return AbortSignal.abort();
  if (held?.userId !== userId) {
    held?.controller.abort();
    held = { userId, controller: new AbortController() };
  }
  return held.controller.signal;
}

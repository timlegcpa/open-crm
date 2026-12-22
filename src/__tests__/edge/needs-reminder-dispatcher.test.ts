// @vitest-environment node
// needs-reminder-dispatcher against the real migrations in PGlite: which sent requests a
// scheduled run reminds, and what it reports (counts only).
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, seedContact, seedCore, seedPortalAccount } from '../db/harness';
import {
  createDispatcherHandler,
  DEFAULT_REMINDER_SETTINGS,
  isReminderDue,
  normalizeReminderSettings,
  type DispatcherDeps,
  type DispatchListRow,
} from '../../../supabase/functions/needs-reminder-dispatcher/handler';
import type { NeedsSendStore } from '../../../supabase/functions/send-needs-list/handler';
import type { SendResult } from '../../../supabase/functions/_shared/outbound';
import { CREDENTIALS, CRON_SECRET, describeEdgeContract, edgeRequest, fakeOwnerAuth, throwInternal } from './contract';

const SITE = 'https://crm.example.com';
const ORG = { displayName: 'Example Co', legalName: null, senderName: 'Example Co', postalAddress: null, logoUrl: null, brandColor: null };

let db: PGlite;
let active: string;
let inactive: string;

async function q<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  let rows: T[] = [];
  await db.transaction(async (tx) => {
    await tx.exec('SET LOCAL ROLE service_role');
    rows = (await tx.query<T>(sql, params)).rows;
  });
  return rows;
}

function store(sent: string[], status: () => SendResult): NeedsSendStore {
  return {
    loadList: async (id) => (await q<never>(`SELECT id, contact_id, title, intro_message, status, content_version, reminder_count, recipient FROM public.needs_lists WHERE id = $1`, [id]))[0] ?? null,
    loadRecipient: async (id) => (await q<never>(`SELECT first_name, email FROM public.needs_recipient($1)`, [id]))[0] ?? null,
    recipientUnconfirmed: async (id) => (await q<{ r: boolean }>(`SELECT public.needs_recipient_unconfirmed($1) AS r`, [id]))[0].r,
    countItems: async (id) => (await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.needs_items WHERE list_id = $1`, [id]))[0].n,
    progress: async (id) => (await q<never>(`SELECT actionable, fulfilled, required_open FROM public.needs_list_progress(ARRAY[$1]::uuid[])`, [id]))[0],
    recipientHasLogin: async (c, r) => (await q<{ r: boolean }>(`SELECT public.needs_recipient_has_login($1, $2) AS r`, [c, r]))[0].r,
    addItems: async () => ({ status: 'not_open' }),
    issueStartLink: async () => {
      throw new Error('a scheduled reminder never mints a start link');
    },
    expireStartLink: async () => {},
    supersedeStartLinks: async () => {
      throw new Error('a scheduled reminder never mints a start link');
    },
    sendList: async () => 'not_draft',
    recipientCurrent: async (id, { contactId, email }) =>
      (await q<{ r: never }>(`SELECT public.needs_recipient_current($1, $2, $3) AS r`, [id, contactId, email]))[0].r,
    claimReminder: async (id, n) => (await q<{ r: never }>(`SELECT public.needs_claim_reminder($1, $2) AS r`, [id, n]))[0].r,
    releaseReminder: async (id, n, previous) => {
      await q(`SELECT public.needs_release_reminder($1, $2, $3)`, [id, n, previous]);
    },
    loadOrg: async () => ORG,
    async sendEmail({ to }) {
      sent.push(to);
      return status();
    },
  };
}

function deps(sent: string[], over: Partial<DispatcherDeps> = {}, status: () => SendResult = () => ({ status: 'sent', channel: 'local', id: null })): DispatcherDeps {
  return {
    allowedOrigins: ['http://localhost:5173'],
    siteUrl: SITE,
    cronSecret: CRON_SECRET,
    authorizeOwner: fakeOwnerAuth(),
    loadSettings: async () => (await q<{ value: unknown }>(`SELECT value FROM public.app_settings WHERE key = 'needs_reminders'`))[0]?.value ?? null,
    sentLists: () => q<DispatchListRow>(
      `SELECT id, contact_id, title, intro_message, status, content_version, reminder_count, recipient, reminders_paused,
              sent_at::text, last_reminded_at::text, items_added_at::text
         FROM public.needs_lists WHERE status = 'sent' ORDER BY id`),
    async archivedContacts(ids) {
      const rows = await q<{ id: string }>(
        `SELECT id FROM public.contacts WHERE id = ANY($1::uuid[]) AND archived_at IS NOT NULL`, [ids]);
      return new Set(rows.map((r) => r.id));
    },
    store: store(sent, status),
    logSink: () => {},
    ...over,
  };
}

const run = async (d: DispatcherDeps) => {
  const res = await createDispatcherHandler(d)(edgeRequest({ origin: null, headers: CREDENTIALS.cron }));
  return { status: res.status, body: await res.json() };
};

async function sentList(contactId: string, opts: { daysAgo: number; paused?: boolean; count?: number; answered?: boolean }): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO public.needs_lists (contact_id, title, status, sent_at, reminders_paused, reminder_count)
     VALUES ($1, 'Docs', 'sent', now() - ($2 || ' days')::interval, $3, $4) RETURNING id`,
    [contactId, String(opts.daysAgo), opts.paused ?? false, opts.count ?? 0]);
  await q(`INSERT INTO public.needs_items (list_id, kind, label, status) VALUES ($1, 'todo', 'Sign', $2)`,
    [row.id, opts.answered ? 'fulfilled' : 'pending']);
  return row.id;
}

const setSettings = (value: Record<string, unknown>) =>
  q(`INSERT INTO public.app_settings (key, value) VALUES ('needs_reminders', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)]);

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  active = await seedContact(db, { first_name: 'Ada', email: 'ada@example.com' });
  await seedPortalAccount(db, active, { email: 'ada@example.com' });
  inactive = await seedContact(db, { first_name: 'Grace', email: 'grace@example.com' });
}, 60_000);

beforeEach(async () => {
  await q(`DELETE FROM public.needs_lists`);
  await q(`DELETE FROM public.app_settings WHERE key = 'needs_reminders'`);
});

describeEdgeContract({
  name: 'needs-reminder-dispatcher',
  handler: async (req) => createDispatcherHandler(deps([]))(req),
  failingHandler: async (req) => createDispatcherHandler(deps([], { loadSettings: throwInternal }))(req),
  credentials: CREDENTIALS.cron,
  wrongPrincipal: CREDENTIALS.client,
  body: { kind: 'optional_json' },
});

describe('needs-reminder-dispatcher', () => {
  it('is off until the owner turns it on', async () => {
    await sentList(active, { daysAgo: 30 });
    const sent: string[] = [];
    expect(await run(deps(sent))).toEqual({
      status: 200, body: { sent: 0, due: 0, failures: 0, skipped_zero_remaining: 0, skipped_in_progress: 0, skipped_address_unconfirmed: 0, enabled: false },
    });
    expect(sent).toEqual([]);
  });

  it('reminds due lists of contacts with a portal account, and skips the rest', async () => {
    await setSettings({ enabled: true, interval_days: 7, max_reminders: 3 });
    const due = await sentList(active, { daysAgo: 8 });
    await sentList(active, { daysAgo: 2 }); // not yet
    await sentList(active, { daysAgo: 30, paused: true });
    await sentList(active, { daysAgo: 30, count: 3 }); // at the cap
    await sentList(active, { daysAgo: 30, answered: true }); // nothing open
    await sentList(inactive, { daysAgo: 30 }); // no account: never on a schedule
    const sent: string[] = [];
    const { status, body } = await run(deps(sent));
    expect(status).toBe(200);
    expect(body).toEqual({ sent: 1, due: 3, failures: 0, skipped_zero_remaining: 1, skipped_in_progress: 0, skipped_address_unconfirmed: 0, enabled: true });
    expect(sent).toEqual(['ada@example.com']);
    expect((await q<{ n: number }>(`SELECT reminder_count AS n FROM public.needs_lists WHERE id = $1`, [due]))[0].n).toBe(1);
    // The next run waits for the interval again.
    expect((await run(deps(sent))).body.sent).toBe(0);
  });

  it('never reminds an archived contact, and does again once restored', async () => {
    await setSettings({ enabled: true, interval_days: 7, max_reminders: 3 });
    const id = await sentList(active, { daysAgo: 8 });
    await q(`UPDATE public.contacts SET archived_at = now() WHERE id = $1`, [active]);
    try {
      const sent: string[] = [];
      expect((await run(deps(sent))).body.sent).toBe(0);
      expect(sent).toEqual([]);
      expect((await q<{ n: number }>(`SELECT reminder_count AS n FROM public.needs_lists WHERE id = $1`, [id]))[0].n).toBe(0);
    } finally {
      await q(`UPDATE public.contacts SET archived_at = NULL WHERE id = $1`, [active]);
    }
    const sent: string[] = [];
    expect((await run(deps(sent))).body.sent).toBe(1);
    expect(sent).toEqual(['ada@example.com']);
  });

  it('skips a contact whose address the assistant set, without touching the reminder, and still sends the others', async () => {
    await setSettings({ enabled: true, interval_days: 7, max_reminders: 3 });
    const marked = await seedContact(db, { first_name: 'Hedy', email: 'hedy@example.com' });
    await seedPortalAccount(db, marked, { email: 'hedy@example.com' });
    await db.query(`UPDATE public.contacts SET email_unconfirmed_since = now() WHERE id = $1`, [marked]);
    const held = await sentList(marked, { daysAgo: 9 });
    await sentList(active, { daysAgo: 8 });
    const sent: string[] = [];
    let claims = 0;
    const d = deps(sent);
    const claim = d.store.claimReminder;
    d.store.claimReminder = async (id, count) => {
      if (id === held) claims++;
      return claim(id, count);
    };
    expect((await run(d)).body).toMatchObject({ sent: 1, due: 2, failures: 0, skipped_address_unconfirmed: 1 });
    expect(sent).toEqual(['ada@example.com']);
    expect(claims).toBe(0);
    expect(await q(`SELECT reminder_count, last_reminded_at FROM public.needs_lists WHERE id = $1`, [held])).toEqual([{ reminder_count: 0, last_reminded_at: null }]);
  });

  it('counts a failed email as a failure and does not advance the count', async () => {
    await setSettings({ enabled: true });
    const id = await sentList(active, { daysAgo: 8 });
    const { body } = await run(deps([], {}, () => ({ status: 'failed', channel: 'resend', reason: 'rejected', httpStatus: 422 })));
    expect(body.failures).toBe(1);
    expect((await q<{ n: number }>(`SELECT reminder_count AS n FROM public.needs_lists WHERE id = $1`, [id]))[0].n).toBe(0);
  });

  it('nothing to do is a success with zero counts', async () => {
    await setSettings({ enabled: true });
    expect(await run(deps([]))).toEqual({
      status: 200, body: { sent: 0, due: 0, failures: 0, skipped_zero_remaining: 0, skipped_in_progress: 0, skipped_address_unconfirmed: 0, enabled: true },
    });
  });

  it('runs for the owner too', async () => {
    const res = await createDispatcherHandler(deps([]))(edgeRequest({ headers: CREDENTIALS.owner }));
    expect(res.status).toBe(200);
  });
});

describe('reminder settings and due math', () => {
  it('defaults off, and clamps what is stored', () => {
    expect(normalizeReminderSettings(null)).toEqual(DEFAULT_REMINDER_SETTINGS);
    expect(DEFAULT_REMINDER_SETTINGS.enabled).toBe(false);
    expect(normalizeReminderSettings({ enabled: 'yes', interval_days: 0, max_reminders: 99 })).toEqual({ enabled: false, interval_days: 1, max_reminders: 20 });
    expect(normalizeReminderSettings({ enabled: true, interval_days: 9999, max_reminders: 2.6 })).toEqual({ enabled: true, interval_days: 365, max_reminders: 3 });
  });

  it('is due from the last reminder, else from the send', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const row = (over: Partial<DispatchListRow>): DispatchListRow => ({
      id: 'x', contact_id: 'c', title: 't', intro_message: null, status: 'sent', content_version: 0, reminder_count: 0,
      reminders_paused: false, sent_at: '2026-06-01T12:00:00Z', last_reminded_at: null, items_added_at: null, recipient: 'contact', ...over,
    });
    const s = { enabled: true, interval_days: 7, max_reminders: 2 };
    expect(isReminderDue(row({}), s, now)).toBe(true);
    expect(isReminderDue(row({ last_reminded_at: '2026-06-10T12:00:00Z' }), s, now)).toBe(false);
    expect(isReminderDue(row({ last_reminded_at: '2026-06-08T12:00:00Z' }), s, now)).toBe(true);
    // Items added since: they were emailed about it then.
    expect(isReminderDue(row({ items_added_at: '2026-06-10T12:00:00Z' }), s, now)).toBe(false);
    expect(isReminderDue(row({ last_reminded_at: '2026-06-08T12:00:00Z', items_added_at: '2026-06-02T12:00:00Z' }), s, now)).toBe(true);
    expect(isReminderDue(row({ items_added_at: 'not a date' }), s, now)).toBe(false);
    expect(isReminderDue(row({ reminder_count: 2 }), s, now)).toBe(false);
    expect(isReminderDue(row({ reminders_paused: true }), s, now)).toBe(false);
    expect(isReminderDue(row({ status: 'submitted' }), s, now)).toBe(false);
    expect(isReminderDue(row({ sent_at: null }), s, now)).toBe(false);
  });
});

describe('a request to the spouse', () => {
  it('is reminded at their address when they can sign in, and never through the contact', async () => {
    await setSettings({ enabled: true, interval_days: 7, max_reminders: 3 });
    const couple = await seedContact(db, { first_name: 'Ada', email: 'both-a@example.test', spouse_first_name: 'Grace', spouse_email: 'both-g@example.test' });
    await seedPortalAccount(db, couple, { email: 'both-a@example.test' });
    const id = await sentList(couple, { daysAgo: 8 });
    await db.query(`UPDATE public.needs_lists SET recipient = 'spouse' WHERE id = $1`, [id]);
    const sent: string[] = [];
    // Only the contact signs in: a schedule mints no link, so nobody is emailed.
    expect((await run(deps(sent))).body).toMatchObject({ due: 1, sent: 0, failures: 0 });
    await seedPortalAccount(db, couple, { email: 'both-g@example.test' });
    expect((await run(deps(sent))).body).toMatchObject({ due: 1, sent: 1 });
    expect(sent).toEqual(['both-g@example.test']);
  });

  it('at an address the AI connector set is skipped, uncounted, until confirmed; the others still go', async () => {
    await setSettings({ enabled: true, interval_days: 7, max_reminders: 3 });
    const couple = await seedContact(db, { first_name: 'Ada', email: 'mark-a@example.test', spouse_first_name: 'Grace', spouse_email: 'mark-g@example.test' });
    await seedPortalAccount(db, couple, { email: 'mark-g@example.test' });
    const other = await seedContact(db, { first_name: 'Lin', email: 'mark-l@example.test' });
    await seedPortalAccount(db, other, { email: 'mark-l@example.test' });
    const held = await sentList(couple, { daysAgo: 8 });
    await sentList(other, { daysAgo: 8 });
    await db.query(`UPDATE public.needs_lists SET recipient = 'spouse' WHERE id = $1`, [held]);
    await db.query(`UPDATE public.contacts SET spouse_email_unconfirmed_since = now() WHERE id = $1`, [couple]);
    const sent: string[] = [];
    expect((await run(deps(sent))).body).toMatchObject({ due: 2, sent: 1, failures: 0, skipped_address_unconfirmed: 1 });
    expect(sent).toEqual(['mark-l@example.test']);
    const row = async () => (await db.query(`SELECT reminder_count, last_reminded_at FROM public.needs_lists WHERE id = $1`, [held])).rows[0];
    expect(await row()).toEqual({ reminder_count: 0, last_reminded_at: null });
    // The next run finds only this one, and says the same; confirmed, it goes.
    expect((await run(deps(sent))).body).toMatchObject({ due: 1, sent: 0, failures: 0, skipped_address_unconfirmed: 1 });
    await db.transaction(async (tx) => {
      await tx.exec('ALTER TABLE public.contacts DISABLE TRIGGER trg_contacts_keep_spouse_email_mark');
      await tx.query(`UPDATE public.contacts SET spouse_email_unconfirmed_since = NULL WHERE id = $1`, [couple]);
      await tx.exec('ALTER TABLE public.contacts ENABLE TRIGGER trg_contacts_keep_spouse_email_mark');
    });
    expect((await run(deps(sent))).body).toMatchObject({ due: 1, sent: 1, skipped_address_unconfirmed: 0 });
    expect(sent).toEqual(['mark-l@example.test', 'mark-g@example.test']);
  });
});

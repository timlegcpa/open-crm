// @vitest-environment node
// send-needs-list against the real migrations in PGlite. Only the mail is faked, and it
// records every message, so each path is checked by what it published, linked and sent.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, seedContact, seedCore, seedPortalAccount } from '../db/harness';
import {
  createSendNeedsListHandler,
  remindList,
  sendList,
  type NeedsSendStore,
  type SendNeedsDeps,
} from '../../../supabase/functions/send-needs-list/handler';
import { createNeedsSendStore } from '../../../supabase/functions/send-needs-list/store';
import type { SendResult } from '../../../supabase/functions/_shared/outbound';
import type { OrgIdentity } from '../../../supabase/functions/_shared/organization';
import { sha256Hex } from '../../../supabase/functions/_shared/crypto';
import { serviceClient } from './pgliteClient';
import { CREDENTIALS, describeEdgeContract, edgeRequest, fakeOwnerAuth, throwInternal } from './contract';

const SITE = 'https://crm.example.com';
const TOKEN = 'S'.repeat(43);
const ORG: OrgIdentity = {
  displayName: 'Example Co', legalName: null, senderName: 'Example Co', postalAddress: null, logoUrl: null, brandColor: null,
};

interface Sent {
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
}

let db: PGlite;
let withAccount: string;
let noAccount: string;
let noEmail: string;
let n = 0;

async function q<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  let rows: T[] = [];
  await db.transaction(async (tx) => {
    await tx.exec('SET LOCAL ROLE service_role');
    rows = (await tx.query<T>(sql, params)).rows;
  });
  return rows;
}

/** The store over PGlite as the server: the same functions index.ts calls through supabase-js. */
function pgliteStore(sent: Sent[], status: () => SendResult = () => ({ status: 'sent', channel: 'local', id: null })): NeedsSendStore {
  return {
    async loadList(id) {
      const [row] = await q<never>(
        `SELECT id, contact_id, title, intro_message, status, content_version, reminder_count, recipient FROM public.needs_lists WHERE id = $1`, [id]);
      return row ?? null;
    },
    async loadRecipient(id) {
      const [row] = await q<never>(`SELECT first_name, email FROM public.needs_recipient($1)`, [id]);
      return row ?? null;
    },
    recipientUnconfirmed: async (id) => (await q<{ r: boolean }>(`SELECT public.needs_recipient_unconfirmed($1) AS r`, [id]))[0].r,
    async countItems(id) {
      return (await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.needs_items WHERE list_id = $1`, [id]))[0].n;
    },
    async progress(id) {
      const [row] = await q<never>(`SELECT actionable, fulfilled, required_open FROM public.needs_list_progress(ARRAY[$1]::uuid[])`, [id]);
      return row ?? { actionable: 0, fulfilled: 0, required_open: 0 };
    },
    async recipientHasLogin(contactId, recipient) {
      return (await q<{ r: boolean }>(`SELECT public.needs_recipient_has_login($1, $2) AS r`, [contactId, recipient]))[0].r;
    },
    async addItems(id, { contactId, email, version, items }) {
      try {
        return (await q<{ r: never }>(`SELECT public.needs_add_items($1, $2, $3, $4, $5::jsonb) AS r`, [id, contactId, email, version, JSON.stringify(items)]))[0].r;
      } catch (err) {
        if (/^(22|23)/.test((err as { code?: string }).code ?? '')) return { status: 'invalid' };
        throw err;
      }
    },
    async issueStartLink({ listId, contactId, email, tokenHash, expiresAt, actorId }) {
      try {
        return (await q<{ id: string }>(`SELECT public.needs_issue_start_link($1, $2, $3, $4, $5, $6) AS id`,
          [listId, contactId, email, tokenHash, expiresAt.toISOString(), actorId]))[0];
      } catch (err) {
        const message = (err as Error).message;
        if (message === 'contact_changed' || message === 'address_changed' || message === 'address_unconfirmed') return { refused: message };
        throw err;
      }
    },
    async supersedeStartLinks(id, keep) {
      await q(`SELECT public.needs_supersede_start_links($1, $2)`, [id, keep]);
    },
    async expireStartLink(id) {
      await q(`SELECT public.expire_start_link($1)`, [id]);
    },
    async sendList(id, v, { contactId, email }) {
      return (await q<{ r: never }>(`SELECT public.needs_send_list($1, $2, $3, $4) AS r`, [id, v, contactId, email]))[0].r;
    },
    async recipientCurrent(id, { contactId, email }) {
      return (await q<{ r: never }>(`SELECT public.needs_recipient_current($1, $2, $3) AS r`, [id, contactId, email]))[0].r;
    },
    async claimReminder(id, n) {
      return (await q<{ r: never }>(`SELECT public.needs_claim_reminder($1, $2) AS r`, [id, n]))[0].r;
    },
    async releaseReminder(id, n, previous) {
      await q(`SELECT public.needs_release_reminder($1, $2, $3)`, [id, n, previous]);
    },
    loadOrg: async () => ORG,
    async sendEmail({ to, subject, content, idempotencyKey }) {
      const text = content.blocks.map((b) => ('text' in b ? b.text : 'url' in b ? `${b.label} ${b.url}` : b.items.join(' '))).join('\n');
      sent.push({ to, subject, text, idempotencyKey });
      return status();
    },
    newToken: () => TOKEN,
  };
}

function deps(sent: Sent[], over: Partial<SendNeedsDeps> = {}, status?: () => SendResult): SendNeedsDeps {
  return {
    ...pgliteStore(sent, status),
    allowedOrigins: ['http://localhost:5173'],
    siteUrl: SITE,
    authorizeOwner: fakeOwnerAuth(),
    async audit(entry) {
      await q(`INSERT INTO public.audit_logs (user_id, action, details) VALUES ($1, $2, $3)`,
        [entry.actorId ?? '00000000-0000-4000-8000-000000000002', entry.action, JSON.stringify(entry.details ?? {})]);
    },
    resolveActor: () => null,
    logSink: () => {},
    ...over,
  };
}

const call = (d: SendNeedsDeps, body: Record<string, unknown>) =>
  createSendNeedsListHandler(d)(edgeRequest({ headers: CREDENTIALS.owner, body }));

async function draft(contactId: string, items = 2): Promise<string> {
  const [row] = await q<{ id: string }>(
    `INSERT INTO public.needs_lists (contact_id, title, intro_message) VALUES ($1, 'Onboarding documents', 'Thanks!') RETURNING id`, [contactId]);
  for (let i = 0; i < items; i++) {
    await q(`INSERT INTO public.needs_items (list_id, kind, label, sort_order) VALUES ($1, $2, $3, $4)`,
      [row.id, i % 2 ? 'todo' : 'document', `Item ${i}`, i]);
  }
  return row.id;
}

const listRow = async (id: string) =>
  (await q<{ status: string; reminder_count: number; sent_at: string | null }>(
    `SELECT status, reminder_count, sent_at FROM public.needs_lists WHERE id = $1`, [id]))[0];
const links = (listId: string) =>
  q<{ token_hash: string; status: string; email: string; created_by: string | null }>(
    `SELECT token_hash, status, email, created_by FROM public.pending_signup_requests WHERE needs_list_id = $1 ORDER BY created_at, id`, [listId]);

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
}, 60_000);

beforeEach(async () => {
  n += 1;
  withAccount = await seedContact(db, { first_name: 'Ada', email: `ada-${n}@example.com` });
  await seedPortalAccount(db, withAccount, { email: `ada-${n}@example.com` });
  noAccount = await seedContact(db, { first_name: 'Grace', email: `Grace-${n}@Example.com` });
  noEmail = await seedContact(db, { first_name: 'Alan' });
  // One token for every test: earlier tests' links let go of it.
  await db.query(`DELETE FROM public.pending_signup_requests WHERE token_hash = $1`, [await sha256Hex(TOKEN)]);
});

describeEdgeContract({
  name: 'send-needs-list',
  handler: async (req) => createSendNeedsListHandler(deps([]))(req),
  failingHandler: async (req) => createSendNeedsListHandler(deps([], { loadList: throwInternal }))(req),
  credentials: CREDENTIALS.owner,
  wrongPrincipal: CREDENTIALS.client,
  body: { kind: 'json', valid: { list_id: '00000000-0000-4000-8000-00000000ffff' }, maxBytes: 262_144 },
});

describe('send-needs-list: send', () => {
  it('publishes a draft to a contact with a portal account and emails the portal link', async () => {
    const sent: Sent[] = [];
    const id = await draft(withAccount);
    const res = await call(deps(sent), { list_id: id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'sent', email_sent: true, start_link: false });
    expect((await listRow(id)).status).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(`ada-${n}@example.com`);
    expect(sent[0].subject).toBe('New request: Onboarding documents');
    expect(sent[0].text).toContain(`${SITE}/portal/requests/${id}`);
    expect(sent[0].text).toContain('2 items');
    expect(sent[0].idempotencyKey).toBe(`needs-send:${id}`);
    expect(await links(id)).toEqual([]);
    const audit = await q<{ details: Record<string, unknown> }>(
      `SELECT details FROM public.audit_logs WHERE action = 'needs_list_sent' AND details ->> 'list_id' = $1`, [id]);
    expect(audit[0].details).toEqual({ list_id: id, contact_id: withAccount, item_count: 2, start_link: false, email_status: 'sent' });
  });

  it('mints a start link for a contact without an account; only its hash is stored', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const res = await call(deps(sent), { list_id: id });
    expect(await res.json()).toEqual({ status: 'sent', email_sent: true, start_link: true });
    expect(sent[0].text).toContain(`${SITE}/start#token=${TOKEN}`);
    const rows = await links(id);
    expect(rows).toEqual([{ token_hash: await sha256Hex(TOKEN), status: 'pending', email: `grace-${n}@example.com`, created_by: null }]);
  });

  it('records the actor the injected resolver names (the seam the AI connector uses)', async () => {
    const id = await draft(noAccount);
    const ownerId = (await q<{ id: string }>(`SELECT owner_user_id AS id FROM public.org_profile`))[0].id;
    await call(deps([], { resolveActor: () => ownerId }), { list_id: id });
    expect((await links(id))[0].created_by).toBe(ownerId);
  });

  it('publishes nothing when the content moved after it was read, and retires the unsent link', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const d = deps(sent);
    const load = d.loadList;
    d.loadList = async (listId) => {
      const row = await load(listId);
      // An edit lands between the read and the publish.
      await q(`INSERT INTO public.needs_items (list_id, kind, label) VALUES ($1, 'todo', 'Late edit')`, [listId]);
      return row;
    };
    const res = await call(d, { list_id: id });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('changed');
    expect((await listRow(id)).status).toBe('draft');
    expect(sent).toEqual([]);
    expect((await links(id)).map((r) => r.status)).toEqual(['expired']);
  });

  it('a list reassigned after it was read gets no link for the old contact, and nothing is sent', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const other = await seedContact(db, { first_name: 'Hedy', email: `hedy-${n}@example.com` });
    const d = deps(sent);
    const load = d.loadList;
    d.loadList = async (listId) => {
      const row = await load(listId);
      // The interleaving: the draft moves to another contact between the read and the link.
      await q(`UPDATE public.needs_lists SET contact_id = $2 WHERE id = $1`, [listId, other]);
      return row;
    };
    const res = await call(d, { list_id: id });
    expect([res.status, (await res.json()).code]).toEqual([409, 'changed']);
    expect(await links(id)).toEqual([]);
    expect((await listRow(id)).status).toBe('draft');
    expect(sent).toEqual([]);
  });

  it('a list reassigned after its link was issued publishes nothing, and the link is retired', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const other = await seedContact(db, { first_name: 'Hedy', email: `hedy-${n}@example.com` });
    const d = deps(sent);
    const issue = d.issueStartLink;
    d.issueStartLink = async (input) => {
      const out = await issue(input);
      await q(`UPDATE public.needs_lists SET contact_id = $2 WHERE id = $1`, [input.listId, other]);
      return out;
    };
    const res = await call(d, { list_id: id });
    expect([res.status, (await res.json()).code]).toEqual([409, 'changed']);
    expect((await links(id)).map((r) => r.status)).toEqual(['expired']);
    expect((await listRow(id)).status).toBe('draft');
    expect(sent).toEqual([]);
  });

  it('an address corrected after it was read gets no link', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const d = deps(sent);
    const load = d.loadRecipient;
    d.loadRecipient = async (listId) => {
      const row = await load(listId);
      await q(`UPDATE public.contacts SET email = $2 WHERE id = $1`, [noAccount, `grace-new-${n}@example.com`]);
      return row;
    };
    const res = await call(d, { list_id: id });
    expect([res.status, (await res.json()).code]).toEqual([409, 'changed']);
    expect(await links(id)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('an address corrected while the destination is worked out publishes and emails nothing', async () => {
    for (const contactId of [withAccount, noAccount]) {
      const sent: Sent[] = [];
      const id = await draft(contactId);
      const d = deps(sent);
      // The interleaving: the owner corrects the address inside the destination step: after
      // the portal-account lookup, or after the start link was issued for the old address.
      const correct = () => q(`UPDATE public.contacts SET email = $2 WHERE id = $1`, [contactId, `corrected-${n}@example.com`]);
      const hasAccount = d.recipientHasLogin;
      d.recipientHasLogin = async (c, r) => {
        const answer = await hasAccount(c, r);
        if (answer) await correct();
        return answer;
      };
      const issue = d.issueStartLink;
      d.issueStartLink = async (input) => {
        const out = await issue(input);
        await correct();
        return out;
      };
      const res = await call(d, { list_id: id });
      expect([res.status, (await res.json()).code], contactId).toEqual([409, 'changed']);
      expect((await listRow(id)).status).toBe('draft');
      expect(sent).toEqual([]);
      const minted = await links(id);
      expect(minted.map((r) => r.status)).toEqual(contactId === noAccount ? ['expired'] : []);
    }
  });

  it('an address the assistant set gets nothing, account or not, and the owner is told to confirm it', async () => {
    for (const contactId of [withAccount, noAccount]) {
      const sent: Sent[] = [];
      const id = await draft(contactId);
      const other = await draft(contactId);
      await call(deps([]), { list_id: other });
      const before = await links(other);
      await db.query(`UPDATE public.contacts SET email_unconfirmed_since = now() WHERE id = $1`, [contactId]);
      for (const body of [{ list_id: id }, { list_id: other, remind: true }]) {
        const res = await call(deps(sent), body);
        const answer = await res.json();
        expect([res.status, answer.code]).toEqual([409, 'address_unconfirmed']);
        expect(answer.error).toContain('Confirm address');
      }
      expect((await listRow(id)).status).toBe('draft');
      expect((await listRow(other)).reminder_count).toBe(0);
      expect(await links(id)).toEqual([]);
      expect(await links(other)).toEqual(before);
      expect(sent).toEqual([]);
    }
  });

  it('the real store names an unconfirmed address as a refusal, never as a failure', async () => {
    const id = await draft(noAccount);
    const store = createNeedsSendStore({ server: serviceClient(db) as never, org: { load: async () => ORG }, outbound: {} as never });
    const issue = () => store.issueStartLink({
      listId: id, contactId: noAccount, email: `grace-${n}@example.com`, tokenHash: 'cd'.repeat(32), expiresAt: new Date(Date.now() + 60_000), actorId: null,
    });
    await db.query(`UPDATE public.contacts SET email_unconfirmed_since = now() WHERE id = $1`, [noAccount]);
    expect(await issue()).toEqual({ refused: 'address_unconfirmed' });
  });

  it('refuses a list already sent, an empty draft, a contact without an address, a missing list', async () => {
    const id = await draft(withAccount);
    await call(deps([]), { list_id: id });
    const again = await call(deps([]), { list_id: id });
    expect([again.status, (await again.json()).code]).toEqual([409, 'already_sent']);

    const empty = await draft(withAccount, 0);
    const res = await call(deps([]), { list_id: empty });
    expect([res.status, (await res.json()).code]).toEqual([400, 'no_items']);

    const silent = await draft(noEmail);
    const r2 = await call(deps([]), { list_id: silent });
    expect([r2.status, (await r2.json()).code]).toEqual([400, 'no_email']);
    expect((await listRow(silent)).status).toBe('draft');

    const r3 = await call(deps([]), { list_id: randomUUID() });
    expect(r3.status).toBe(404);
    const r4 = await call(deps([]), { list_id: 'not-a-uuid' });
    expect(r4.status).toBe(400);
  });

  it('a failed email does not undo the send; a lost answer reads as unknown', async () => {
    const id = await draft(withAccount);
    const failed = await call(deps([], {}, () => ({ status: 'failed', channel: 'resend', reason: 'provider_error', httpStatus: 500 })), { list_id: id });
    expect(await failed.json()).toEqual({ status: 'sent', email_sent: false, start_link: false });
    expect((await listRow(id)).status).toBe('sent');
    const id2 = await draft(withAccount);
    const unknown = await call(deps([], {}, () => ({ status: 'unknown', channel: 'resend' })), { list_id: id2 });
    expect((await unknown.json()).email_sent).toBeNull();
  });

  it('refuses to send without SITE_URL, before anything changes', async () => {
    const id = await draft(withAccount);
    const res = await call(deps([], { siteUrl: null }), { list_id: id });
    expect([res.status, (await res.json()).code]).toEqual([500, 'site_url_missing']);
    expect((await listRow(id)).status).toBe('draft');
  });
});

describe('send-needs-list: remind', () => {
  it('reminds with the open count, counts it, and keys the email by the count', async () => {
    const sent: Sent[] = [];
    const id = await draft(withAccount);
    await call(deps([]), { list_id: id });
    await q(`UPDATE public.needs_items SET status = 'fulfilled' WHERE list_id = $1 AND kind = 'todo'`, [id]);
    const res = await call(deps(sent), { list_id: id, remind: true });
    expect(await res.json()).toEqual({ status: 'reminded', email_sent: true, remaining: 1 });
    expect(sent[0].subject).toBe('Reminder: Onboarding documents');
    expect(sent[0].text).toContain('1 item still open');
    expect(sent[0].idempotencyKey).toBe(`needs-remind:${id}:0`);
    await call(deps(sent), { list_id: id, remind: true });
    expect(sent[1].idempotencyKey).toBe(`needs-remind:${id}:1`);
    expect((await listRow(id)).reminder_count).toBe(2);
  });

  it('a manual reminder ignores the pause and the cap', async () => {
    const id = await draft(withAccount);
    await call(deps([]), { list_id: id });
    await q(`UPDATE public.needs_lists SET reminders_paused = true, reminder_count = 50 WHERE id = $1`, [id]);
    const res = await call(deps([]), { list_id: id, remind: true });
    expect(res.status).toBe(200);
  });

  it('an address corrected while a reminder works out its destination is not reminded', async () => {
    for (const contactId of [withAccount, noAccount]) {
      const sent: Sent[] = [];
      const id = await draft(contactId);
      let token = 0;
      const first = deps([]);
      first.newToken = () => `${String(++token)}`.padStart(43, contactId === withAccount ? 'A' : 'B');
      await call(first, { list_id: id });
      const d = deps(sent);
      d.newToken = first.newToken;
      const before = (await links(id)).map((r) => r.status);
      const correct = () => q(`UPDATE public.contacts SET email = $2 WHERE id = $1`, [contactId, `moved-${n}@example.com`]);
      const hasAccount = d.recipientHasLogin;
      d.recipientHasLogin = async (c, r) => {
        const answer = await hasAccount(c, r);
        if (answer) await correct();
        return answer;
      };
      const issue = d.issueStartLink;
      d.issueStartLink = async (input) => {
        const out = await issue(input);
        await correct();
        return out;
      };
      const res = await call(d, { list_id: id, remind: true });
      expect([res.status, (await res.json()).code], contactId).toEqual([409, 'changed']);
      expect(sent).toEqual([]);
      expect((await listRow(id)).reminder_count).toBe(0);
      // The send's link went to the old address too, so the change expired it; the
      // reminder's own link was expired by the reminder. Nothing to the old address works.
      const after = await links(id);
      expect(after).toHaveLength(before.length + (contactId === noAccount ? 1 : 0));
      expect(after.every((r) => r.status !== 'pending')).toBe(true);
    }
  });

  it('a failed reminder is an error, is not counted, and never delays the next automatic one', async () => {
    const id = await draft(withAccount);
    await call(deps([]), { list_id: id });
    // An earlier reminder's stamp, which the automatic reminders schedule from.
    await q(`UPDATE public.needs_lists SET last_reminded_at = '2026-01-02 03:04:05.123456+00' WHERE id = $1`, [id]);
    const stamp = async () => (await q<{ at: string | null }>(`SELECT last_reminded_at::text AS at FROM public.needs_lists WHERE id = $1`, [id]))[0].at;
    const before = await stamp();
    const res = await call(deps([], {}, () => ({ status: 'failed', channel: 'resend', reason: 'rejected', httpStatus: 422 })), { list_id: id, remind: true });
    expect([res.status, (await res.json()).code]).toEqual([502, 'email_failed']);
    expect((await listRow(id)).reminder_count).toBe(0);
    expect(await stamp()).toBe(before);
  });

  it('a failed reminder leaves the client\u2019s link working and retires the one it never sent', async () => {
    const id = await draft(noAccount);
    let token = 0;
    const d = deps([]);
    d.newToken = () => `${String(++token)}`.padStart(43, 'F');
    await call(d, { list_id: id });
    const failing = deps([], {}, () => ({ status: 'failed', channel: 'resend', reason: 'rejected', httpStatus: 422 }));
    failing.newToken = () => `${String(++token)}`.padStart(43, 'F');
    const res = await call(failing, { list_id: id, remind: true });
    expect(res.status).toBe(502);
    expect((await links(id)).map((r) => r.status)).toEqual(['pending', 'expired']);
    expect((await listRow(id)).reminder_count).toBe(0);
  });

  it('two reminders at once (both read the same count): one goes, the other is refused before it mints or sends', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    let token = 0;
    const mint = () => `${String(++token)}`.padStart(43, 'T');
    const first = deps(sent);
    first.newToken = mint;
    await call(first, { list_id: id });
    let second: Response | null = null;
    const claim = first.claimReminder;
    first.claimReminder = async (listId, count) => {
      // The interleaving: another Remind, which read the same count, gets its claim in first.
      if (!second) {
        const other = deps(sent);
        other.newToken = mint;
        second = await call(other, { list_id: id, remind: true });
      }
      return claim(listId, count);
    };
    const res = await call(first, { list_id: id, remind: true });
    expect([res.status, (await res.json()).code]).toEqual([409, 'reminder_in_progress']);
    expect(second!.status).toBe(200);
    const reminders = sent.filter((m) => m.subject.startsWith('Reminder'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0].idempotencyKey).toBe(`needs-remind:${id}:0`);
    // The send's link, then the winner's: only the one in the reminder still works.
    expect((await links(id)).map((r) => r.status)).toEqual(['superseded', 'pending']);
    expect(reminders[0].text).toContain(`/start#token=${'2'.padStart(43, 'T')}`);
    expect((await listRow(id)).reminder_count).toBe(1);
  });

  it('a reminder finishing after a later one never kills the later email\u2019s link', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    let token = 0;
    const mint = () => `${String(++token)}`.padStart(43, 'L');
    const first = deps(sent);
    first.newToken = mint;
    await call(first, { list_id: id });
    let second: Response | null = null;
    const send = first.sendEmail;
    first.sendEmail = async (message) => {
      // The interleaving: a second Remind starts and finishes while this one's email is out.
      if (message.idempotencyKey.startsWith('needs-remind:') && !second) {
        const other = deps(sent);
        other.newToken = mint;
        second = await call(other, { list_id: id, remind: true });
      }
      return send(message);
    };
    expect((await call(first, { list_id: id, remind: true })).status).toBe(200);
    expect(second!.status).toBe(200);
    const reminders = sent.filter((m) => m.subject.startsWith('Reminder'));
    expect(reminders.map((m) => m.idempotencyKey)).toEqual([`needs-remind:${id}:1`, `needs-remind:${id}:0`]);
    // send, first reminder, second reminder: the newest email's link is the live one.
    expect((await links(id)).map((r) => r.status)).toEqual(['superseded', 'superseded', 'pending']);
    expect(reminders[0].text).toContain(`/start#token=${'3'.padStart(43, 'L')}`);
    expect((await listRow(id)).reminder_count).toBe(2);
  });

  it('a contact still without an account gets a fresh link, and the older one stops working', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    let token = 0;
    const d = deps(sent);
    d.newToken = () => `${String(++token)}`.padStart(43, 'R');
    await call(d, { list_id: id });
    await call(d, { list_id: id, remind: true });
    expect((await links(id)).map((r) => r.status)).toEqual(['superseded', 'pending']);
    expect(sent[1].text).toContain(`/start#token=${'2'.padStart(43, 'R')}`);
  });
});

describe('send-needs-list: the connector arm (sendList and remindList with what was reviewed)', () => {
  const log = { error() {}, warn() {}, info() {} };
  const load = async (id: string) => (await pgliteStore([]).loadList(id))!;

  it('sends at the reviewed version to the reviewed address, the address compared without case', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const list = await load(id);
    const result = await sendList(pgliteStore(sent), SITE, list, null, log, { version: list.content_version, email: ` GRACE-${n}@example.com ` });
    expect(result).toMatchObject({ status: 'sent', email: true, itemCount: 2, startLink: true });
    expect(sent.map((m) => m.to)).toEqual([`grace-${n}@example.com`]);
  });

  it('refuses a version other than the reviewed one before minting a link', async () => {
    const sent: Sent[] = [];
    const id = await draft(noAccount);
    const list = await load(id);
    const result = await sendList(pgliteStore(sent), SITE, list, null, log, { version: list.content_version - 1, email: `grace-${n}@example.com` });
    expect(result).toEqual({ status: 'changed' });
    expect(await links(id)).toEqual([]);
    expect((await listRow(id)).status).toBe('draft');
    expect(sent).toEqual([]);
  });

  it('refuses an address other than the reviewed one, publishing nothing', async () => {
    const sent: Sent[] = [];
    const id = await draft(withAccount);
    const list = await load(id);
    const result = await sendList(pgliteStore(sent), SITE, list, null, log, { version: list.content_version, email: 'someone-else@example.com' });
    expect(result).toEqual({ status: 'changed' });
    expect((await listRow(id)).status).toBe('draft');
    expect(sent).toEqual([]);
  });

  it('a reminder refuses an address other than the reviewed one, sending and counting nothing', async () => {
    const sent: Sent[] = [];
    const id = await draft(withAccount);
    await call(deps([]), { list_id: id });
    const list = await load(id);
    expect(await remindList(pgliteStore(sent), SITE, list, null, log, { email: 'someone-else@example.com' })).toEqual({ status: 'changed' });
    expect(sent).toEqual([]);
    expect((await listRow(id)).reminder_count).toBe(0);
    const ok = await remindList(pgliteStore(sent), SITE, list, null, log, { email: `ADA-${n}@example.com` });
    expect(ok).toMatchObject({ status: 'reminded', email: 'sent' });
  });

  it('a reminder refuses a version other than the reviewed one, sending and counting nothing; none passed is the owner path', async () => {
    const sent: Sent[] = [];
    const id = await draft(withAccount);
    await call(deps([]), { list_id: id });
    const list = await load(id);
    const stale = await remindList(pgliteStore(sent), SITE, list, null, log, { version: list.content_version - 1, email: `ada-${n}@example.com` });
    expect(stale).toEqual({ status: 'changed' });
    expect([sent, (await listRow(id)).reminder_count]).toEqual([[], 0]);
    const reviewed = await remindList(pgliteStore(sent), SITE, list, null, log, { version: list.content_version, email: `ada-${n}@example.com` });
    expect(reviewed).toMatchObject({ status: 'reminded', email: 'sent' });
    // The owner's reminder carries nothing reviewed and is not version-bound.
    const owner = await remindList(pgliteStore(sent), SITE, { ...list, content_version: list.content_version + 7, reminder_count: 1 }, null, log);
    expect(owner).toMatchObject({ status: 'reminded' });
  });
});

describe('send-needs-list: a request to the spouse', () => {
  const couple = async () =>
    seedContact(db, { first_name: 'Ada', email: `main-${n}@example.test`, spouse_first_name: 'Grace', spouse_email: `Spouse-${n}@example.test` });
  const toSpouse = async (contact: string) => {
    const id = await draft(contact);
    await q(`UPDATE public.needs_lists SET recipient = 'spouse' WHERE id = $1`, [id]);
    return id;
  };

  it('is emailed to the spouse by name, with a link in their own address, though the contact signs in', async () => {
    const contact = await couple();
    await seedPortalAccount(db, contact, { email: `main-${n}@example.test` });
    const id = await toSpouse(contact);
    const sent: Sent[] = [];
    expect(await (await call(deps(sent), { list_id: id })).json()).toEqual({ status: 'sent', email_sent: true, start_link: true });
    expect(sent.map((m) => m.to)).toEqual([`spouse-${n}@example.test`]);
    expect(sent[0].text).toContain('Hi Grace,');
    expect((await links(id)).map((l) => l.email)).toEqual([`spouse-${n}@example.test`]);
    expect((await call(deps(sent, { newToken: () => 'R'.repeat(43) }), { list_id: id, remind: true })).status).toBe(200);
    expect(sent[1].to).toBe(`spouse-${n}@example.test`);
    await db.query(`DELETE FROM public.pending_signup_requests WHERE needs_list_id = $1`, [id]);
  });

  it("with no spouse address goes to nobody, never to the contact's", async () => {
    const id = await toSpouse(withAccount);
    const sent: Sent[] = [];
    const res = await call(deps(sent), { list_id: id });
    expect([res.status, (await res.json()).error]).toEqual([400, 'This contact has no email address for a spouse or partner.']);
    expect(sent).toEqual([]);
    expect((await listRow(id)).status).toBe('draft');
  });
});

describe('send-needs-list: adding items', () => {
  const NEW = [{ kind: 'document', label: 'One more thing' }, { kind: 'bank', label: 'Where to pay you' }];
  const out = async (contact: string, status = 'sent') => {
    const id = await draft(contact);
    await db.query(`UPDATE public.needs_lists SET status = 'sent', sent_at = now() WHERE id = $1`, [id]);
    if (status !== 'sent') await db.query(`UPDATE public.needs_lists SET status = $2 WHERE id = $1`, [id, status]);
    return id;
  };
  const version = async (id: string) => (await q<{ v: number }>(`SELECT content_version AS v FROM public.needs_lists WHERE id = $1`, [id]))[0].v;
  const labels = async (id: string) => (await q<{ label: string }>(`SELECT label FROM public.needs_items WHERE list_id = $1 ORDER BY sort_order, id`, [id])).map((i) => i.label);
  const add = async (d: SendNeedsDeps, id: string, over: Record<string, unknown> = {}) =>
    call(d, { list_id: id, add: { items: NEW, content_version: await version(id), ...over } });

  it('adds them on top, opens a submitted request again, emails once and audits', async () => {
    const id = await out(withAccount, 'submitted');
    const sent: Sent[] = [];
    const res = await add(deps(sent), id);
    expect([res.status, await res.json()]).toEqual([200, { status: 'added', added: 2, reopened: true, email_sent: true }]);
    expect(await labels(id)).toEqual(['One more thing', 'Where to pay you', 'Item 0', 'Item 1']);
    expect((await listRow(id)).status).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ subject: 'Added to your request: Onboarding documents', idempotencyKey: `needs-added:${id}:${await version(id)}` });
    expect(sent[0].text).toContain('added 2 items to Onboarding documents. The request is open again.');
    const [row] = await q<{ details: Record<string, unknown> }>(`SELECT details FROM public.audit_logs WHERE action = 'needs_items_added' AND details ->> 'list_id' = $1`, [id]);
    expect(row.details).toMatchObject({ item_count: 2, reopened: true, email_status: 'sent' });
  });

  it('a failed email leaves the items there and says it did not go; its start link dies and the older one lives', async () => {
    const id = await out(noAccount);
    const old = await q<{ id: string }>(`SELECT public.needs_issue_start_link($1, $2, $3, $4, now() + interval '1 day', NULL) AS id`, [id, noAccount, `grace-${n}@example.com`, 'a'.repeat(63) + (n % 10)]);
    const res = await add(deps([], {}, () => ({ status: 'failed', channel: 'resend', reason: 'rejected', httpStatus: 422 })), id);
    expect(await res.json()).toMatchObject({ status: 'added', email_sent: false });
    expect(await labels(id)).toHaveLength(4);
    expect((await q<{ status: string }>(`SELECT status FROM public.pending_signup_requests WHERE id = $1`, [old[0].id]))[0].status).toBe('pending');
    expect((await links(id)).filter((l) => l.status === 'pending')).toHaveLength(1);
    await db.query(`DELETE FROM public.pending_signup_requests WHERE needs_list_id = $1`, [id]);
  });

  it('refuses a stale version, a draft, a closed request, a bad item and a bad body, adding and emailing nothing', async () => {
    const sent: Sent[] = [];
    const code = async (res: Response) => [res.status, (await res.json()).code];
    const id = await out(withAccount);
    expect(await code(await add(deps(sent), id, { content_version: 99 }))).toEqual([409, 'changed']);
    expect(await code(await add(deps(sent), id, { items: [{ kind: 'nope', label: 'x' }] }))).toEqual([400, 'invalid_items']);
    expect(await code(await add(deps(sent), id, { items: [{ kind: 'todo', label: 'x'.repeat(501) }] }))).toEqual([400, 'invalid_items']);
    expect(await code(await add(deps(sent), id, { items: [{ kind: 'todo', label: 'x', category: 'not-one' }] }))).toEqual([400, 'invalid_items']);
    expect(await code(await add(deps(sent), id, { items: [] }))).toEqual([400, 'bad_request']);
    expect(await code(await add(deps(sent), id, { items: ['x'] }))).toEqual([400, 'bad_request']);
    expect(await code(await add(deps(sent), id, { content_version: '1' }))).toEqual([400, 'bad_request']);
    expect(await code(await add(deps(sent), id, { items: Array.from({ length: 41 }, () => NEW[0]) }))).toEqual([400, 'too_many']);
    expect(await labels(id)).toEqual(['Item 0', 'Item 1']);
    for (const other of [await out(withAccount, 'closed'), await draft(withAccount)]) {
      expect(await code(await add(deps(sent), other))).toEqual([409, 'not_open']);
      expect(await labels(other)).toHaveLength(2);
    }
    expect(sent).toEqual([]);
  });

  it('a lost answer from the database is a failure, never "nothing was added"', async () => {
    const id = await out(withAccount);
    const res = await add(deps([], { addItems: throwInternal }), id);
    expect(res.status).toBe(500);
  });
});

describe('send-needs-list: a spouse address the AI connector set', () => {
  const marked = async (status = 'draft') => {
    const contact = await seedContact(db, { first_name: 'Ada', email: `main-${n}@example.test`, spouse_first_name: 'Grace', spouse_email: `spouse-${n}@example.test` });
    await seedPortalAccount(db, contact, { email: `main-${n}@example.test` });
    const id = await draft(contact);
    await db.query(`UPDATE public.needs_lists SET recipient = 'spouse' WHERE id = $1`, [id]);
    if (status !== 'draft') await db.query(`UPDATE public.needs_lists SET status = $2, sent_at = now() WHERE id = $1`, [id, status]);
    await db.query(`UPDATE public.contacts SET spouse_email_unconfirmed_since = now() WHERE id = $1`, [contact]);
    return { id, contact };
  };
  const add = { items: [{ kind: 'todo', label: 'More' }], content_version: 0 };

  it('refuses to send, remind or add until the owner confirms it: no email, no link, no count', async () => {
    const sent: Sent[] = [];
    for (const [status, extra] of [['draft', {}], ['sent', { remind: true }], ['sent', { add }]] as const) {
      const { id } = await marked(status);
      const body = 'add' in extra ? { add: { ...add, content_version: (await q<{ v: number }>(`SELECT content_version AS v FROM public.needs_lists WHERE id = $1`, [id]))[0].v } } : extra;
      const res = await call(deps(sent), { list_id: id, ...body });
      expect([status, res.status, await res.json()]).toEqual([status, 409, expect.objectContaining({ code: 'address_unconfirmed', error: expect.stringContaining('Confirm address') })]);
      expect([(await listRow(id)).status, (await listRow(id)).reminder_count ?? 0, await links(id)]).toEqual([status, 0, []]);
      expect((await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.needs_items WHERE list_id = $1`, [id]))[0].n).toBe(2);
    }
    expect(sent).toEqual([]);
  });

  it('marked between the check and the link or the publish, still sends nothing', async () => {
    const sent: Sent[] = [];
    const { id } = await marked();
    const res = await call(deps(sent, { recipientUnconfirmed: async () => false }), { list_id: id });
    expect([res.status, (await res.json()).code]).toEqual([409, 'address_unconfirmed']);
    // Someone who can already sign in needs no link; the publish itself refuses.
    const again = await call(deps(sent, { recipientUnconfirmed: async () => false, recipientHasLogin: async () => true }), { list_id: id });
    expect([again.status, (await again.json()).code]).toEqual([409, 'address_unconfirmed']);
    expect([(await listRow(id)).status, await links(id), sent]).toEqual(['draft', [], []]);
  });
});

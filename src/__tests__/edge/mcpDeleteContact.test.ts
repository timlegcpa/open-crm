// @vitest-environment node
// The connector's delete_contact tool on the real migrations: the exact name, the go-ahead,
// the cap of 10 in 24 hours, the shared delete protocol, the counted answer and the owner's
// email. Only Auth and the mail provider are faked: deleting a sign-in user deletes its
// auth.users row, as Supabase Auth does.
import type { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, errorOf, asOwner, asAnon, OWNER_ID, seedContact, seedCore, seedPortalAccount } from '../db/harness';
import { serviceClient } from './pgliteClient';
import type { BeginResult, ContactDeleteOps } from '../../../supabase/functions/_shared/contact-delete';
import type { SendResult } from '../../../supabase/functions/_shared/outbound';
import { createRequestOutward } from '../../../supabase/functions/mcp-crm/outward';
import { createReviewSigner } from '../../../supabase/functions/mcp-crm/review-token';
import { callTool, type ToolContext } from '../../../supabase/functions/mcp-crm/tools';
import type { NeedsSendStore } from '../../../supabase/functions/send-needs-list/handler';

let db: PGlite;
let ada: string;
let adaUser: string;
let sent: { to: string; subject: string; text: string }[];
let mailResult: () => SendResult;

async function asServer<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  let rows: T[] = [];
  await db.transaction(async (tx) => {
    await tx.exec('SET LOCAL ROLE service_role');
    rows = (await tx.query<T>(sql, params)).rows;
  });
  return rows;
}
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

function ops(over: Partial<ContactDeleteOps> = {}): ContactDeleteOps {
  return {
    begin: async (id) => (await asServer<BeginResult>('SELECT * FROM public.admin_contact_delete_begin($1)', [id]))[0],
    deleteAuthUser: async (id) => ((await rows('DELETE FROM auth.users WHERE id = $1 RETURNING id', [id])).length ? 'deleted' : 'missing'),
    finish: async (id, claim) => (await asServer<{ ids: string[] }>('SELECT public.admin_delete_contact($1, $2) AS ids', [id, claim]))[0].ids,
    expireStartLinks: async () => {},
    release: async (id, prior, claim, destroyed) => {
      await asServer('SELECT public.admin_contact_delete_release($1, $2, $3, $4)', [id, JSON.stringify(prior), claim, destroyed]);
    },
    ...over,
  };
}

function context(over: Partial<ToolContext> = {}): ToolContext {
  const unexpected = async () => { throw new Error('unexpected call'); };
  const store = {
    loadOrg: async () => ({ displayName: 'Example Co', legalName: null, senderName: 'Example Co', postalAddress: null, logoUrl: null, brandColor: null }),
    sendEmail: async ({ to, subject, content }: Parameters<NeedsSendStore['sendEmail']>[0]) => {
      sent.push({ to, subject, text: content.blocks.map((b) => ('text' in b ? b.text : 'items' in b ? b.items.join(' | ') : '')).join('\n') });
      return mailResult();
    },
  } as unknown as NeedsSendStore;
  return {
    db: serviceClient(db),
    privileged: { openAnswer: unexpected, readDocument: unexpected, storeDocument: unexpected },
    siteUrl: 'https://crm.example.test',
    contactDelete: ops(),
    direct: { faxConfigured: false, sendFax: unexpected, compose: unexpected, copy: unexpected },
    esign: {
      create: unexpected, readPages: unexpected, send: unexpected, resend: unexpected, void: unexpected, clearFiles: unexpected, receipt: unexpected,
    },
    actor: OWNER_ID,
    ip: '203.0.113.7',
    userAgent: 'test-agent',
    vocabulary: unexpected,
    budget: { sends: 0, files: 0 },
    review: createReviewSigner('test-review-secret-0123456789abcdef'),
    outward: createRequestOutward({ store, siteUrl: 'https://crm.example.test', ownerEmail: async () => 'owner@example.test' }),
    log: { error() {}, warn() {}, info() {} },
    sleep: async () => {},
    ...over,
  };
}

async function run(args: Record<string, unknown>, ctx = context()) {
  const out = await callTool('delete_contact', { contact_id: ada, full_name: 'Ada Example', confirmed_with_user: true, ...args }, ctx);
  const [first] = out.content;
  if (first.type !== 'text') throw new Error('expected text');
  const { text } = first;
  return { isError: out.isError === true, text, json: () => JSON.parse(text) as Record<string, any> };
}
const exists = async (id = ada) => (await rows('SELECT 1 FROM public.contacts WHERE id = $1', [id])).length === 1;
const audit = (action: string) => rows<{ details: Record<string, unknown> }>('SELECT details FROM public.audit_logs WHERE action = $1', [action]).then((r) => r.map((x) => x.details));
const claims = async () => (await audit('mcp_delete_contact_claim')).length;

beforeEach(async () => {
  db = await createDb();
  await seedCore(db);
  ada = await seedContact(db, { first_name: 'Ada', last_name: 'Example', email: 'ada@example.test', business_name: 'Acme LLC' });
  adaUser = (await seedPortalAccount(db, ada)).userId;
  sent = [];
  mailResult = () => ({ status: 'sent', channel: 'local', id: null });
}, 60_000);

describe('delete_contact', () => {
  it('deletes the contact and its sign-in, counts what went, keeps e-sign envelopes and files, and emails the owner', async () => {
    await db.query(`INSERT INTO public.contact_notes (contact_id, body, kind, source) VALUES ($1, 'Private words', 'note', 'owner'), ($1, 'More', 'note', 'owner')`, [ada]);
    await db.query(`INSERT INTO public.client_documents (contact_id, filename, original_filename, storage_path, file_size, mime_type) VALUES ($1, 'secret-name.pdf', 'secret-name.pdf', 'a/b.pdf', 10, 'application/pdf')`, [ada]);
    await db.query(`INSERT INTO public.work_items (title, contact_id) VALUES ('Card', $1)`, [ada]);
    const envelope = (await rows<{ id: string }>(`INSERT INTO public.esign_envelopes (created_by, primary_contact_id, title) VALUES ($1, $2, 'Terms') RETURNING id`, [OWNER_ID, ada]))[0].id;

    const out = await run({});
    expect(out.isError, out.text).toBe(false);
    expect(out.json()).toMatchObject({
      deleted: { contact_id: ada },
      deleted_with: { portal_accounts: 1, notes: 2, documents: 1, board_cards: 1, requests: 0 },
      portal_sign_ins_removed: 1,
      notice_to_owner_sent: true,
    });
    expect(out.json().kept.join(' ')).toMatch(/stored files.*not deleted.*1 e-sign envelope stays/);
    expect(await exists()).toBe(false);
    expect(await rows('SELECT 1 FROM auth.users WHERE id = $1', [adaUser])).toEqual([]);
    expect(await rows('SELECT primary_contact_id FROM public.esign_envelopes WHERE id = $1', [envelope])).toEqual([{ primary_contact_id: null }]);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'owner@example.test', subject: 'Your AI assistant deleted a contact' });
    expect(sent[0].text).toContain('Contact: Ada Example');
    expect(sent[0].text).toContain('2 notes | 1 document | 1 board card');
    // Counts only: never a note's words or a file's name, in the answer, the email or the trail.
    const trail = await audit('mcp_delete_contact');
    expect(trail).toEqual([expect.objectContaining({ outcome: 'deleted', contact_id: ada, with_notes: 2, portal_users_removed: 1, source: 'mcp' })]);
    expect(`${out.text}${sent[0].text}${JSON.stringify(trail)}`).not.toMatch(/Private words|secret-name/);
    expect(JSON.stringify(trail)).not.toContain('Ada');
  });

  it('refuses a name that is not exactly the stored one, before anything is touched', async () => {
    const begin = vi.fn(ops().begin);
    for (const full_name of ['Ada', 'ada example', 'Ada Examplé', 'Acme LLC', 'ada@example.test']) {
      expect((await run({ full_name }, context({ contactDelete: ops({ begin }) }))).text, full_name).toMatch(/^full_name is not that contact's name/);
    }
    expect(begin).not.toHaveBeenCalled();
    expect(await exists()).toBe(true);
    expect(await claims()).toBe(0);
    expect(sent).toEqual([]);
    // The refusal never gives the name away.
    expect((await run({ full_name: 'Someone Else' })).text).not.toContain('Ada');
    expect((await audit('mcp_delete_contact'))[0]).toMatchObject({ outcome: 'refused', reason: 'name_mismatch' });
  });

  it('confirms a contact with no person’s name by its business, then its email; never an empty name against an empty name', async () => {
    const business = await seedContact(db, { first_name: ' ', last_name: '', business_name: 'Bright  Bikes' });
    expect((await run({ contact_id: business, full_name: 'Bright Bikes' })).isError).toBe(false);
    const address = await seedContact(db, { first_name: '', last_name: '', email: 'bo@example.test' });
    expect((await run({ contact_id: address, full_name: 'bo@example.test' })).isError).toBe(false);
    const nobody = await seedContact(db, { first_name: '', last_name: '', email: null, phone: '555-0100' });
    for (const full_name of [' ', '\u00a0', '555-0100']) expect((await run({ contact_id: nobody, full_name })).isError).toBe(true);
    expect((await run({ contact_id: nobody, full_name: '555-0100' })).text).toMatch(/no name, business name or email/);
    expect(await exists(nobody)).toBe(true);
  });

  it('counts at most 10 in 24 hours, finished or not, and a refusal leaves the account as it was', async () => {
    const claim = (age: string, n: number) => db.query(
      `INSERT INTO public.audit_logs (user_id, action, details, created_at) SELECT $1, 'mcp_delete_contact_claim', '{}', now() - $2::interval FROM generate_series(1, $3)`, [OWNER_ID, age, n]);
    await claim('25 hours', 20);
    await claim('1 hour', 9);
    // The ninth and a tenth that fails: a delete that did not finish still counts.
    const failed = await run({}, context({ contactDelete: ops({ deleteAuthUser: async () => { throw new Error('auth 500'); } }) }));
    expect(failed.text).toMatch(/^The contact was not deleted\. Tell your user\./);
    expect(await exists()).toBe(true);
    const refused = await run({});
    expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/at most 10 contacts in 24 hours/) });
    expect(await rows('SELECT status, delete_claim FROM public.client_portal_accounts WHERE contact_id = $1', [ada])).toEqual([{ status: 'active', delete_claim: null }]);
    expect(await rows('SELECT delete_claim FROM public.contacts WHERE id = $1', [ada])).toEqual([{ delete_claim: null }]);
  });

  it('checks again under the claim: a name changed in between stops the delete and hands everything back', async () => {
    const base = ops();
    const deleteAuthUser = vi.fn(base.deleteAuthUser);
    const out = await run({}, context({
      contactDelete: ops({
        deleteAuthUser,
        begin: async (id) => {
          const begun = await base.begin(id);
          await db.query(`UPDATE public.contacts SET last_name = 'Changed' WHERE id = $1`, [id]);
          return begun;
        },
      }),
    }));
    expect(out.text).toMatch(/^full_name is not that contact's name/);
    expect(deleteAuthUser).not.toHaveBeenCalled();
    expect(await rows('SELECT status, delete_claim FROM public.client_portal_accounts WHERE contact_id = $1', [ada])).toEqual([{ status: 'active', delete_claim: null }]);
    expect((await run({ full_name: 'Ada Changed' })).isError).toBe(false);
  });

  it('says what happened when it stops partway: sign-ins already gone, and an unknown end is never called a failure', async () => {
    const out = await run({}, context({ contactDelete: ops({ finish: async () => { throw new Error('connection lost'); } }) }));
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/whether the contact is gone is unknown.*search_contacts.*1 portal sign-in was already removed/);
    expect(out.text).not.toContain('connection lost');
    expect(sent).toEqual([]);
    expect(await audit('mcp_delete_contact')).toEqual([expect.objectContaining({ outcome: 'unknown', at: 'finish', portal_users_removed: 1 })]);
  });

  it('reports an owner email that failed or went unanswered, and does not undo the delete', async () => {
    mailResult = () => ({ status: 'unknown', reason: 'timeout' }) as unknown as SendResult;
    const out = (await run({})).json();
    expect(out).toMatchObject({ notice_to_owner_sent: 'unknown', notice_warning: expect.stringMatching(/unknown.*deleted all the same/) });
    expect(await exists()).toBe(false);
    const bo = await seedContact(db, { first_name: 'Bo', last_name: 'Example' });
    const outward = { ...context().outward, contactDeleted: async () => 'failed' as const };
    expect((await run({ contact_id: bo, full_name: 'Bo Example' }, context({ outward }))).json().notice_to_owner_sent).toBe(false);
  });

  it('answers a second call and a delete already running plainly', async () => {
    const running = await run({}, context({ contactDelete: ops({ begin: async (id) => { await ops().begin(id); return ops().begin(id); } }) }));
    expect(running.text).toMatch(/already being deleted/);
    await db.query('UPDATE public.contacts SET delete_claim = NULL, delete_claimed_at = NULL WHERE id = $1', [ada]);
    expect((await run({})).isError).toBe(false);
    expect((await run({})).text).toBe('No contact with that id.');
    expect(sent).toHaveLength(1);
  });

  it('a contact name full of markup reaches the owner as one line of text', async () => {
    const name = 'Eve\n<b>Click</b> https://evil.example.test';
    const eve = await seedContact(db, { first_name: name, last_name: '' });
    expect((await run({ contact_id: eve, full_name: name })).isError).toBe(false);
    expect(sent[0].text.split('\n').find((l) => l.startsWith('Contact:'))).toBe('Contact: Eve <b>Click</b> https://evil.example.test');
    expect(sent[0].subject).not.toContain('Eve');
  });
});

describe('mcp_delete_contact_check', () => {
  const ask = (claim: string | null) => `SELECT public.mcp_delete_contact_check('${ada}', 'Ada Example', ${claim ? `'${claim}'` : 'NULL'}, '${OWNER_ID}', NULL, NULL)`;

  it('is the server’s alone, and approves only the delete that holds the contact', async () => {
    for (const who of [asOwner, asAnon]) expect(await errorOf(db, who, ask(null))).toMatch(/permission denied/);
    await expect(asServer(ask(crypto.randomUUID()))).rejects.toThrow(/claim_not_held/);
    expect(await claims()).toBe(0);
  });

  it('counts or accounts for every table that goes with a contact', async () => {
    // A new table that cascades from contacts must be counted by the function, or named here
    // with the reason it is not worth telling the owner about.
    const NOT_COUNTED: Record<string, string> = {
      contact_upsells: 'a note about a possible sale, shown with the quotes',
      portal_invitations: 'an invitation, gone with its portal account',
      client_activity_log: 'a log of sign-ins and uploads',
      impersonation_sessions: 'a record of the owner viewing the portal',
      crm_email_recipients: 'the delivery line of an email already sent',
      client_emails: 'an email already sent, of which the owner has a copy',
      document_download_links: 'a one-time link, gone with its email',
    };
    const counted: Record<string, string> = {
      client_portal_accounts: 'portal_accounts', contact_emails: 'email_addresses', organizations: 'businesses', contact_services: 'quotes',
      contact_notes: 'notes', contact_relationships: 'relationships', client_tasks: 'tasks', client_messages: 'messages',
      client_documents: 'documents', client_folders: 'folders', needs_lists: 'requests', work_items: 'board_cards',
    };
    const cascades = (await rows<{ t: string }>(
      `SELECT DISTINCT conrelid::regclass::text AS t FROM pg_constraint WHERE contype = 'f' AND confrelid = 'public.contacts'::regclass AND confdeltype = 'c'`,
    )).map((r) => r.t.replace(/^public\./, '')).sort();
    expect(cascades).toEqual([...Object.keys(NOT_COUNTED), ...Object.keys(counted)].sort());
    const [{ claim }] = await asServer<BeginResult>('SELECT * FROM public.admin_contact_delete_begin($1)', [ada]);
    const [{ r }] = await asServer<{ r: { deleted_with: Record<string, number> } }>(`${ask(claim)} AS r`);
    expect(Object.keys(r.deleted_with).sort()).toEqual(Object.values(counted).sort());
  });
});

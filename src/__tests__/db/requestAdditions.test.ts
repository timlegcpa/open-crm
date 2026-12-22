// @vitest-environment node
// 0019_requests on the real migrations: bank details are only ever ciphertext, items are
// only ever added to a request that is out, and a request to a spouse reaches the spouse
// or nobody. Every fixture is fictional.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { as, asOwner, createDb, expectDenied, OWNER_ID, seedContact, seedCore, user } from './harness';

type Json = Record<string, any>;
let db: PGlite;
const AUDIT = [OWNER_ID, null, null];
const MAIN = 'ada@example.test';
const SPOUSE = 'grace@example.test';

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
}, 60_000);

/** One statement as the server, committed. */
const server = async (sql: string, params: unknown[] = []): Promise<any> =>
  db.transaction(async (tx) => {
    await tx.exec('SET LOCAL ROLE service_role');
    return (await tx.query<{ r: unknown }>(sql, params)).rows[0]?.r;
  });
const call = (fn: string, ...args: unknown[]) =>
  server(`SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args.map((a) => (Array.isArray(a) ? JSON.stringify(a) : a)));
const one = async <T = Json>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
const couple = () =>
  seedContact(db, { first_name: 'Ada', last_name: 'Example', email: MAIN, spouse_first_name: 'Grace', spouse_last_name: 'Example', spouse_email: SPOUSE });
const ITEMS = [{ kind: 'document', label: 'First' }, { kind: 'question', label: 'Second' }];
async function request(contact: string, status = 'draft', recipient = 'contact', items: Json[] = ITEMS): Promise<string> {
  const id = (await call('mcp_create_request', contact, 'Onboarding', null, items.map((i, n) => ({ ...i, sort_order: n })), ...AUDIT, recipient)).id as string;
  if (status !== 'draft') await db.query(`UPDATE public.needs_lists SET status = 'sent', sent_at = now() - interval '9 days' WHERE id = $1`, [id]);
  if (status === 'submitted' || status === 'closed') await db.query(`UPDATE public.needs_lists SET status = $2, submitted_at = now() WHERE id = $1`, [id, status]);
  return id;
}
const list = (id: string) => one(`SELECT * FROM public.needs_lists WHERE id = $1`, [id]);
const items = async (id: string) =>
  (await db.query<Json>(`SELECT * FROM public.needs_items WHERE list_id = $1 ORDER BY sort_order, id`, [id])).rows;
const add = (id: string, contact: string, version: number, rows: Json[] = [{ kind: 'todo', label: 'New one' }, { kind: 'bank', label: 'New two' }], email = MAIN) =>
  call('needs_add_items', id, contact, email, version, rows);
const account = async (contact: string, email: string, status = 'active') => {
  const u = randomUUID();
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [u, `${u}@example.test`]);
  await db.query(`INSERT INTO public.client_portal_accounts (contact_id, user_id, status, invited_email) VALUES ($1, $2, $3, $4)`, [contact, u, status, email]);
  return u;
};

describe('a bank details item', () => {
  it('is always encrypted, whatever the draft said, and can hold no plain text', async () => {
    const id = await request(await couple(), 'sent', 'contact', [{ kind: 'bank', label: 'Where to pay you', sensitive: false }]);
    const [bank] = await items(id);
    expect(bank.sensitive).toBe(true);
    await expect(db.query(`UPDATE public.needs_items SET sensitive = false WHERE id = $1`, [bank.id])).rejects.toThrow(/needs_items_bank_encrypted/);
    await expect(db.query(`UPDATE public.needs_items SET answer_text = 'x' WHERE id = $1`, [bank.id])).rejects.toThrow(/needs_items_answer_channel/);
    await expect(db.query(`INSERT INTO public.needs_items (list_id, kind, label) VALUES ($1, 'bank', 'x')`, [id])).rejects.toThrow(/needs_items_bank_encrypted/);
    await expect(db.query(`INSERT INTO public.needs_items (list_id, kind, label, sensitive) VALUES ($1, 'todo', 'x', true)`, [id])).rejects.toThrow(/needs_items_sensitive_kinds/);
  });

  it('is open until an encrypted answer is stored, for the submit and for the connector alike', async () => {
    const contact = await couple();
    const id = await request(contact, 'sent', 'contact', [{ kind: 'bank', label: 'Where to pay you' }]);
    const [bank] = await items(id);
    const open = async () => (await one<{ required_open: number }>(`SELECT * FROM public.needs_list_progress(ARRAY[$1::uuid])`, [id])).required_open;
    const fulfilled = async () => (await call('mcp_request_snapshot', contact, id, 1)).lists[0].items[0].fulfilled;
    // Plain text handed to the function is dropped, never stored.
    expect(await call('needs_client_set_answer', contact, bank.id, 'in the clear', null)).toBe('pending');
    expect([await open(), await fulfilled()]).toEqual([1, false]);
    expect((await items(id))[0].answer_text).toBeNull();
    expect(await call('needs_client_set_answer', contact, bank.id, null, new Uint8Array([1, 2]))).toBe('fulfilled');
    expect([await open(), await fulfilled()]).toEqual([0, true]);
  });
});

describe('adding items to a request that is out', () => {
  it('puts them on top in order, keeps every answer, and moves the version', async () => {
    const contact = await couple();
    const id = await request(contact, 'sent');
    const [first, second] = await items(id);
    await call('needs_client_set_answer', contact, second.id, 'my answer', null);
    const before = await list(id);
    const out = await add(id, contact, before.content_version);
    const after = await list(id);
    expect(out).toEqual({ status: 'added', added: 2, reopened: false, content_version: after.content_version });
    expect(after.content_version).toBeGreaterThan(before.content_version);
    expect(after.sent_at).toEqual(before.sent_at);
    expect(after.items_added_at).not.toBeNull();
    const now = await items(id);
    expect(now.map((i) => i.label)).toEqual(['New one', 'New two', 'First', 'Second']);
    expect(now.map((i) => i.sensitive)).toEqual([false, true, false, false]);
    expect(now[2]).toEqual(first);
    expect(now[3]).toMatchObject({ id: second.id, answer_text: 'my answer', status: 'fulfilled' });
  });

  it('opens a submitted request again', async () => {
    const contact = await couple();
    const id = await request(contact, 'submitted');
    expect(await add(id, contact, (await list(id)).content_version)).toMatchObject({ status: 'added', reopened: true });
    expect(await list(id)).toMatchObject({ status: 'sent', submitted_at: null });
  });

  it('refuses a draft, a closed request, a stale version, another contact, a moved address and too many, adding nothing', async () => {
    const contact = await couple();
    const other = await couple();
    const draft = await request(contact);
    const closed = await request(contact, 'closed');
    const sent = await request(contact, 'sent');
    const v = async (id: string) => (await list(id)).content_version as number;
    expect(await add(draft, contact, await v(draft))).toEqual({ status: 'not_open' });
    expect(await add(closed, contact, await v(closed))).toEqual({ status: 'not_open' });
    expect(await add(sent, contact, (await v(sent)) - 1)).toEqual({ status: 'changed' });
    expect(await add(sent, other, await v(sent))).toEqual({ status: 'gone' });
    expect(await add(sent, contact, await v(sent), undefined, 'old@example.test')).toEqual({ status: 'changed' });
    expect(await add(sent, contact, await v(sent), Array.from({ length: 41 }, () => ({ kind: 'todo', label: 'x' })))).toEqual({ status: 'too_many' });
    await expect(add(sent, contact, await v(sent), [])).rejects.toThrow(/at least one/);
    for (const id of [draft, closed, sent]) expect(await items(id)).toHaveLength(2);
    expect((await list(closed)).status).toBe('closed');
  });

  it("holds a request to 200 items", async () => {
    const contact = await couple();
    const id = await request(contact, 'sent');
    const forty = Array.from({ length: 40 }, () => ({ kind: 'todo', label: 'x' }));
    for (let i = 0; i < 4; i++) expect((await add(id, contact, (await list(id)).content_version, forty)).status).toBe('added');
    expect((await add(id, contact, (await list(id)).content_version, forty.slice(1))).status).toBe('too_many');
    expect((await add(id, contact, (await list(id)).content_version, forty.slice(2))).status).toBe('added');
    expect(await items(id)).toHaveLength(200);
  });

  it('through the connector: audited with it, once in ten minutes, and only with keys in use', async () => {
    const contact = await couple();
    const id = await request(contact, 'sent');
    const mcp = async (rows: Json[] = [{ kind: 'todo', label: 'x' }]) =>
      call('mcp_add_request_items', id, contact, MAIN, (await list(id)).content_version, rows, ...AUDIT);
    expect(await mcp([{ kind: 'todo', label: 'x', category: 'not-a-category' }])).toEqual({ status: 'inactive_key' });
    expect((await mcp()).status).toBe('added');
    expect(await mcp()).toEqual({ status: 'too_soon' });
    await db.query(`UPDATE public.needs_lists SET items_added_at = now() - interval '11 minutes' WHERE id = $1`, [id]);
    expect((await mcp()).status).toBe('added');
    const rows = (await db.query<{ details: Json }>(`SELECT details FROM public.audit_logs WHERE action = 'mcp_add_to_request' AND details ->> 'list_id' = $1`, [id])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0].details).toMatchObject({ contact_id: contact, outcome: 'added', item_count: 1, reopened: false });
  });

  it('a submitted request is opened again by the server alone', async () => {
    const id = await request(await couple(), 'submitted');
    await expectDenied(as(db, asOwner, `UPDATE public.needs_lists SET status = 'sent' WHERE id = $1`, [id]));
    await expectDenied(as(db, asOwner, `SELECT public.needs_add_items($1, $1, 'x', 0, '[]')`, [id]));
  });
});

describe('a request to the spouse', () => {
  const recipient = async (id: string) => one(`SELECT * FROM public.needs_recipient($1)`, [id]);
  const issue = (id: string, contact: string, email: string) =>
    call('needs_issue_start_link', id, contact, email, `${randomUUID()}${randomUUID()}`.replaceAll('-', ''), new Date(Date.now() + 86_400_000).toISOString(), OWNER_ID);

  it("resolves to the spouse's name and address, and to no address when there is none, never the contact's", async () => {
    const contact = await couple();
    const id = await request(contact, 'draft', 'spouse');
    expect(await recipient(id)).toEqual({ contact_id: contact, recipient: 'spouse', first_name: 'Grace', last_name: 'Example', email: SPOUSE });
    expect((await call('mcp_request_snapshot', contact, id, 1)).lists[0].recipient).toEqual({ role: 'spouse', first_name: 'Grace', last_name: 'Example', email: SPOUSE, unconfirmed: false });
    await db.query(`UPDATE public.contacts SET spouse_email = NULL WHERE id = $1`, [contact]);
    expect((await recipient(id)).email).toBeNull();
    expect(await call('needs_recipient_current', id, contact, MAIN)).toBe('address_changed');
  });

  it("is published only to the spouse's address, and the contact's only to theirs", async () => {
    const contact = await couple();
    for (const [to, right, wrong] of [['spouse', SPOUSE, MAIN], ['contact', MAIN, SPOUSE]]) {
      const id = await request(contact, 'draft', to);
      const { content_version } = await list(id);
      expect([to, await call('needs_send_list', id, content_version, contact, wrong)]).toEqual([to, 'address_changed']);
      await expect(issue(id, contact, wrong)).rejects.toThrow(/address_changed/);
      expect([to, await call('needs_send_list', id, content_version, contact, right)]).toEqual([to, 'sent']);
    }
  });

  it('changing who a draft goes to makes a review stale; once sent it is fixed', async () => {
    const contact = await couple();
    const id = await request(contact);
    const { content_version } = await list(id);
    // On its own, without the items being replaced as well.
    const alone = await request(contact);
    const was = (await list(alone)).content_version as number;
    await db.query(`UPDATE public.needs_lists SET recipient = 'spouse' WHERE id = $1`, [alone]);
    expect((await list(alone)).content_version).toBe(was + 1);
    const save = (to: string | null, version: number) =>
      as<{ r: Json }>(db, asOwner, `SELECT public.needs_owner_save_draft($1, $2, $3, 'T', NULL, false, '[]'::jsonb, $4) AS r`, [id, contact, version, to]);
    expect((await save('spouse', content_version))[0].r.content_version).toBeGreaterThan(content_version);
    const rows = ITEMS.map((i, n) => ({ ...i, sort_order: n }));
    await call('mcp_update_request', id, contact, content_version, 'T', null, rows, ...AUDIT, 'spouse');
    const moved = await list(id);
    expect(moved).toMatchObject({ recipient: 'spouse' });
    expect(await call('needs_send_list', id, content_version, contact, SPOUSE)).toBe('changed');
    // Not named, it stays as it is.
    await call('mcp_update_request', id, contact, moved.content_version, 'T2', null, rows, ...AUDIT, null);
    const kept = await list(id);
    expect(kept.recipient).toBe('spouse');
    expect(await call('needs_send_list', id, kept.content_version, contact, SPOUSE)).toBe('sent');
    await expectDenied(as(db, asOwner, `UPDATE public.needs_lists SET recipient = 'contact' WHERE id = $1`, [id]));
  });

  it('is refused through the connector when the contact has no spouse address', async () => {
    const single = await seedContact(db, { first_name: 'Bo', last_name: 'Example', email: 'bo@example.test' });
    await expect(request(single, 'draft', 'spouse')).rejects.toThrow(/no_spouse_email/);
    const id = await request(single);
    await expect(call('mcp_update_request', id, single, (await list(id)).content_version, 'T', null, [], ...AUDIT, 'spouse')).rejects.toThrow(/no_spouse_email/);
    expect((await list(id)).recipient).toBe('contact');
  });

  it("each person's own sign-in decides whether they need a start link", async () => {
    const login = async (contact: string) => [await call('needs_recipient_has_login', contact, 'contact'), await call('needs_recipient_has_login', contact, 'spouse')];
    const contact = await couple();
    expect(await login(contact)).toEqual([false, false]);
    await account(contact, SPOUSE.toUpperCase());
    expect(await login(contact)).toEqual([false, true]);
    await account(contact, 'work@example.test');
    expect(await login(contact)).toEqual([true, true]);
    // One mailbox for both: one account serves both.
    const shared = await seedContact(db, { first_name: 'A', last_name: 'B', email: MAIN, spouse_email: MAIN });
    await account(shared, MAIN);
    expect(await login(shared)).toEqual([true, true]);
    const suspended = await couple();
    await account(suspended, SPOUSE, 'suspended');
    expect(await login(suspended)).toEqual([false, false]);
  });

  it("a start link to one works while only the other signs in, and dies with its own person's address or account", async () => {
    const contact = await couple();
    const id = await request(contact, 'sent', 'spouse');
    const revoked = (email: string) => call('start_link_access_revoked', contact, email, id);
    await account(contact, MAIN);
    expect(await revoked(SPOUSE)).toBe(false);
    expect(await revoked(MAIN)).toBe(true);
    const link = await issue(id, contact, SPOUSE);
    const status = async () => (await one<{ status: string }>(`SELECT status FROM public.pending_signup_requests WHERE id = $1`, [link])).status;
    // The contact's own address is no part of it.
    await db.query(`UPDATE public.contacts SET email = 'ada.new@example.test' WHERE id = $1`, [contact]);
    expect(await status()).toBe('pending');
    await account(contact, SPOUSE);
    expect(await revoked(SPOUSE)).toBe(true);
    await db.query(`UPDATE public.contacts SET spouse_email = 'grace.new@example.test' WHERE id = $1`, [contact]);
    expect(await status()).toBe('expired');
  });

  it('a client sees who it went to but changes nothing', async () => {
    const contact = await couple();
    const id = await request(contact, 'sent', 'spouse');
    const u = await account(contact, SPOUSE);
    expect((await as<Json>(db, user(u), `SELECT recipient FROM public.needs_lists WHERE id = $1`, [id]))).toEqual([{ recipient: 'spouse' }]);
    await expectDenied(as(db, user(u), `UPDATE public.needs_lists SET recipient = 'contact' WHERE id = $1`, [id]));
  });
});

describe('the connector read behind the download page', () => {
  it('counts the files and the encrypted answers, audits the look, and knows no draft or other contact', async () => {
    const contact = await couple();
    const id = await request(contact, 'sent', 'contact', [{ kind: 'document', label: 'D' }, { kind: 'document', label: 'E' }, { kind: 'bank', label: 'B' }]);
    const [d, e, b] = await items(id);
    const doc = (await call('mcp_file_document', contact, '/', 'x.enc', 'a.pdf', `${contact}/${randomUUID()}`, 1, 'application/pdf', 'aXYtMDEyMzQ1Njc4', ...AUDIT)).document_id;
    for (const i of [d, e]) await db.query(`INSERT INTO public.needs_item_documents (item_id, document_id) VALUES ($1, $2)`, [i.id, doc]);
    await call('needs_client_set_answer', contact, b.id, null, new Uint8Array([1]));
    expect(await call('mcp_request_package', id, contact, ...AUDIT)).toEqual({ status: 'sent', title: 'Onboarding', files: 1, encrypted_answers_left_out: 1 });
    expect(await call('mcp_request_package', id, await couple(), ...AUDIT)).toBeNull();
    const draft = await request(contact);
    expect((await call('mcp_request_package', draft, contact, ...AUDIT)).status).toBe('draft');
    expect((await db.query(`SELECT 1 FROM public.audit_logs WHERE action = 'mcp_download_request_package'`)).rows).toHaveLength(1);
  });
});

// The assistant reads text that clients wrote, and could be talked into putting a stranger's
// address on a contact as the spouse's. A request there would carry a link into the whole
// portal, so nothing goes to an address the connector set until the owner confirms it.
describe('a spouse address the connector set', () => {
  const NEW = 'stranger@example.test';
  const put = (contact: string, patch: Json) => call('mcp_update_contact', contact, JSON.stringify(patch), ...AUDIT);
  const marked = async (contact: string) =>
    (await one<{ m: boolean }>(`SELECT spouse_email_unconfirmed_since IS NOT NULL AS m FROM public.contacts WHERE id = $1`, [contact])).m;
  const confirm = (contact: string, email: string) =>
    db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: OWNER_ID, role: 'authenticated' })]);
      await tx.exec('SET LOCAL ROLE authenticated');
      return (await tx.query<{ r: boolean }>(`SELECT public.confirm_contact_spouse_email($1, $2) AS r`, [contact, email])).rows[0].r;
    });
  const asOwnerNow = (sql: string, params: unknown[]) =>
    db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: OWNER_ID, role: 'authenticated' })]);
      await tx.exec('SET LOCAL ROLE authenticated');
      await tx.query(sql, params);
    });
  const issue = (id: string, contact: string, email: string) =>
    call('needs_issue_start_link', id, contact, email, randomUUID().replace(/-/g, '').repeat(2), new Date(Date.now() + 86_400_000).toISOString(), OWNER_ID);
  const links = async (id: string) => (await db.query(`SELECT 1 FROM public.pending_signup_requests WHERE needs_list_id = $1`, [id])).rows.length;

  it('is marked when set or changed, not when the same address is said again, and starts unmarked otherwise', async () => {
    const contact = await couple();
    expect(await marked(contact)).toBe(false);
    await put(contact, { spouse_email: ` ${SPOUSE.toUpperCase()}`, phone: '555-0100' });
    expect(await marked(contact)).toBe(false);
    await put(contact, { spouse_email: NEW });
    expect(await marked(contact)).toBe(true);
    const single = await seedContact(db, { first_name: 'One', email: 'one@example.test' });
    await put(single, { spouse_first_name: 'Two' });
    expect(await marked(single)).toBe(false);
    await put(single, { spouse_email: NEW });
    expect(await marked(single)).toBe(true);
  });

  it('stays marked whatever the connector or the server writes after: the old address back, a blank, a direct clear', async () => {
    const contact = await couple();
    await put(contact, { spouse_email: NEW });
    await put(contact, { spouse_email: SPOUSE });
    expect(await marked(contact)).toBe(true);
    await put(contact, { spouse_email: '' });
    await put(contact, { spouse_email: SPOUSE });
    expect(await marked(contact)).toBe(true);
    await server(`UPDATE public.contacts SET spouse_email_unconfirmed_since = NULL WHERE id = $1 RETURNING 1 AS r`, [contact]);
    await server(`UPDATE public.contacts SET spouse_email = 'other@example.test' WHERE id = $1 RETURNING 1 AS r`, [contact]);
    expect(await marked(contact)).toBe(true);
  });

  it('is cleared by the owner confirming the address on their screen, or changing it, either way they do that', async () => {
    const contact = await couple();
    await put(contact, { spouse_email: NEW });
    expect(await confirm(contact, SPOUSE)).toBe(false);
    expect(await marked(contact)).toBe(true);
    expect(await confirm(contact, NEW)).toBe(true);
    expect(await marked(contact)).toBe(false);
    expect(await confirm(contact, NEW)).toBe(false);
    expect((await db.query(`SELECT 1 FROM public.audit_logs WHERE action = 'contact_spouse_email_confirmed' AND details ->> 'contact_id' = $1`, [contact])).rows).toHaveLength(1);

    await put(contact, { spouse_email: SPOUSE });
    await asOwnerNow(`UPDATE public.contacts SET spouse_phone = '555-0101', spouse_email = spouse_email WHERE id = $1`, [contact]);
    expect(await marked(contact)).toBe(true);
    // The address list is where the owner edits it; its mirror runs in the owner's session.
    await asOwnerNow(`UPDATE public.contact_emails SET email = 'right@example.test' WHERE contact_id = $1 AND kind = 'spouse' AND is_default`, [contact]);
    expect(await marked(contact)).toBe(false);
    expect((await one(`SELECT spouse_email FROM public.contacts WHERE id = $1`, [contact])).spouse_email).toBe('right@example.test');
  });

  it('a portal client can neither see nor clear the mark, and nobody writes it by hand', async () => {
    const contact = await couple();
    const client = user(await account(contact, MAIN));
    await put(contact, { spouse_email: NEW });
    expect(await as(db, client, `SELECT spouse_email_unconfirmed_since FROM public.contacts`)).toEqual([]);
    const [own] = await as<Json>(db, client, `SELECT * FROM public.get_my_contact()`);
    expect(Object.keys(own)).not.toContain('spouse_email_unconfirmed_since');
    await expectDenied(as(db, client, `SELECT public.confirm_contact_spouse_email($1, $2)`, [contact, NEW]));
    await expectDenied(as(db, client, `SELECT public.needs_recipient_unconfirmed($1)`, [randomUUID()]));
    for (const who of [client, asOwner]) {
      await expectDenied(as(db, who, `UPDATE public.contacts SET spouse_email_unconfirmed_since = NULL WHERE id = $1`, [contact]));
    }
    expect(JSON.stringify(await call('mcp_get_contact', contact, ...AUDIT))).not.toContain('unconfirmed');
    expect(await marked(contact)).toBe(true);
  });

  it('every connector function that can write a spouse address sets the mark', async () => {
    const { rows } = await db.query(
      `SELECT p.proname AS fn, p.prosrc ~ 'spouse_email_unconfirmed_since' AS marks FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'mcp\\_%'
          AND (p.prosrc ~* 'INSERT\\s+INTO\\s+public\\.contacts\\s*\\([^)]*spouse_email' OR p.prosrc ~* 'spouse_email\\s*=\\s*CASE'
               OR p.prosrc ~* 'SET\\s+spouse_email' OR p.prosrc ~* '(INTO|UPDATE)\\s+public\\.contact_emails')
        ORDER BY 1`);
    expect(rows).toEqual([{ fn: 'mcp_update_contact', marks: true }]);
  });

  it('gets no request and no start link, also when the contact already signs in; confirmed, it gets both', async () => {
    const contact = await couple();
    await account(contact, MAIN);
    await put(contact, { spouse_email: NEW });
    const id = await request(contact, 'draft', 'spouse');
    const { content_version } = await list(id);
    expect(await call('needs_recipient_unconfirmed', id)).toBe(true);
    await expect(issue(id, contact, NEW)).rejects.toThrow('address_unconfirmed');
    expect(await call('needs_send_list', id, content_version, contact, NEW)).toBe('address_unconfirmed');
    expect([(await list(id)).status, await links(id)]).toEqual(['draft', 0]);
    // The contact's own request is not held up by it.
    const own = await request(contact);
    expect(await call('needs_recipient_unconfirmed', own)).toBe(false);
    expect(await call('needs_send_list', own, (await list(own)).content_version, contact, MAIN)).toBe('sent');

    await confirm(contact, NEW);
    await issue(id, contact, NEW);
    expect(await call('needs_send_list', id, content_version, contact, NEW)).toBe('sent');
    expect(await links(id)).toBe(1);
    // Items are added to it only while the address stands confirmed: that emails them too.
    await db.query(`UPDATE public.contacts SET spouse_email_unconfirmed_since = now() WHERE id = $1`, [contact]);
    expect(await add(id, contact, content_version, undefined, NEW)).toEqual({ status: 'address_unconfirmed' });
    expect(await items(id)).toHaveLength(2);
  });

  it('a link already issued opens nothing once the address is marked, and opens again once confirmed', async () => {
    const contact = await couple();
    await account(contact, MAIN);
    const id = await request(contact, 'sent', 'spouse');
    const link = await issue(id, contact, SPOUSE);
    const claim = randomUUID();
    const visitor = randomUUID();
    await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'visitor@example.test')`, [visitor]);
    expect(await call('claim_start_link', link, claim)).toBe(true);
    await db.query(`UPDATE public.contacts SET spouse_email_unconfirmed_since = now() WHERE id = $1`, [contact]);
    expect(await call('start_link_access_revoked', contact, SPOUSE, id)).toBe(true);
    expect(await call('link_start_link', link, visitor, claim)).toBeNull();
    expect((await db.query(`SELECT 1 FROM public.client_portal_accounts WHERE user_id = $1`, [visitor])).rows).toEqual([]);
    expect(await confirm(contact, SPOUSE)).toBe(true);
    expect(await call('link_start_link', link, visitor, claim)).not.toBeNull();
  });
});

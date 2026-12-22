// @vitest-environment node
// 0020_mcp_esign on the real migrations: who may call the connector's e-sign functions,
// and what each one checks for itself, whatever the edge function did before it.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { asAnon, asClient, asOwner, asServer, createDb, expectDenied, OWNER_ID, seedContact, seedCore, seedPortalAccount, session } from './harness';

type Tx = Parameters<Parameters<typeof session>[2]>[0];

let db: PGlite;
let contact: string;
let other: string;
let clientUser: string;

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  contact = await seedContact(db, {
    first_name: 'Ada', last_name: 'Example', email: 'Ada@example.com', phone: '+1 555 555 0101',
    spouse_first_name: 'Bo', spouse_last_name: 'Sample', spouse_email: 'bo@example.com',
  });
  other = await seedContact(db, { first_name: 'Cy', last_name: 'Example', email: 'cy@example.com' });
  clientUser = (await seedPortalAccount(db, contact)).userId;
}, 60_000);

const audit = { p_actor: OWNER_ID, p_ip: '203.0.113.7', p_user_agent: 'test-agent' };
const server = <T>(fn: (tx: Tx) => Promise<T>) => session(db, asServer, fn);

async function call<T = Record<string, any>>(tx: Tx, fn: string, args: Record<string, unknown>): Promise<T> {
  const keys = Object.keys(args);
  const values = keys.map((k) => (args[k] && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
  return (await tx.query<{ r: T }>(`SELECT public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS r`, values)).rows[0].r;
}
const one = async <T = Record<string, any>>(tx: Tx, sql: string, params: unknown[] = []) => (await tx.query<T>(sql, params)).rows[0];
const audits = async (tx: Tx, action: string) =>
  (await tx.query<{ details: Record<string, unknown> }>(`SELECT details FROM public.audit_logs WHERE action = $1`, [action])).rows.map((r) => r.details);

async function document(tx: Tx, contactId: string, mime = 'application/pdf'): Promise<string> {
  return (await one(tx, `INSERT INTO public.client_documents (contact_id, filename, original_filename, storage_path, file_size, mime_type)
    VALUES ($1, 'a.pdf', 'agreement.pdf', $2, 10, $3) RETURNING id`, [contactId, `${contactId}/${randomUUID()}.pdf`, mime])).id;
}

/** A one-page draft for `contact`, signed by them, with one box. */
async function draft(tx: Tx, via: 'owner' | 'connector' = 'connector') {
  const source = await document(tx, contact);
  const envelope = (await one(tx, `INSERT INTO public.esign_envelopes (created_by, title, primary_contact_id, created_via) VALUES ($1, 'Agreement', $2, $3) RETURNING id`, [OWNER_ID, contact, via])).id as string;
  const doc = randomUUID();
  await tx.query(`SELECT public.esign_insert_document_with_pages($1, $2, 'agreement.pdf', $3, 10, 1)`, [envelope, doc, `${envelope}/sources/${doc}.pdf`]);
  await tx.query(`UPDATE public.esign_envelope_documents SET source_client_document_id = $2 WHERE id = $1`, [doc, source]);
  const signer = (await one(tx, `INSERT INTO public.esign_envelope_signers (envelope_id, contact_id, "order", role, email, phone_last_four)
    VALUES ($1, $2, 0, 'primary', 'ada@example.com', '0101') RETURNING id`, [envelope, contact])).id as string;
  await tx.query(`INSERT INTO public.esign_envelope_fields (envelope_id, signer_id, page_index, field_type, x, y, width, height)
    VALUES ($1, $2, 0, 'signature', 10, 10, 100, 20)`, [envelope, signer]);
  const revision = async () => (await one<{ draft_revision: number }>(tx, `SELECT draft_revision FROM public.esign_envelopes WHERE id = $1`, [envelope])).draft_revision;
  return { envelope, signer, source, revision };
}
const box = (signer: string) => ({ signer_id: signer, page_index: 0, field_type: 'signature', x: 50, y: 60, width: 120, height: 20 });

const FUNCTIONS: Array<[string, string]> = [
  ['mcp_esign_snapshot', 'NULL, NULL'],
  ['mcp_list_esign_envelopes', 'NULL, 1, NULL, NULL, NULL'],
  ['mcp_list_esign_templates', 'NULL, NULL, NULL'],
  ['mcp_get_esign_envelope', 'NULL, NULL, NULL, NULL, NULL'],
  ['mcp_view_esign_page', 'NULL, NULL, 1, NULL, NULL, NULL'],
  ['mcp_prepare_esign_draft', 'NULL, NULL, NULL, NULL, NULL'],
  ['mcp_esign_draft_lock', 'NULL, NULL, 1'],
  ['mcp_place_esign_boxes', "NULL, NULL, 1, '[]', NULL, NULL, NULL"],
  ['mcp_delete_esign_draft', 'NULL, NULL, 1, NULL, NULL, NULL'],
  ['mcp_claim_esign_resend', 'NULL, NULL, NULL'],
  ['mcp_release_esign_resend', 'NULL, NULL, NULL'],
];

describe('who may call them', () => {
  it.each(FUNCTIONS)('%s is the server\'s alone', async (fn, args) => {
    for (const who of [asAnon, asClient(clientUser), asOwner]) {
      await expectDenied(session(db, who, (tx) => tx.query(`SELECT public.${fn}(${args})`)));
    }
  });
});

describe('the snapshot', () => {
  it('is one contact\'s envelope, and nothing under any other contact', () =>
    server(async (tx) => {
      const d = await draft(tx);
      const s = await call(tx, 'mcp_esign_snapshot', { p_envelope_id: d.envelope, p_contact_id: contact });
      expect(s).toMatchObject({
        contact: { id: contact, name: 'Ada Example', archived: false },
        envelope: { status: 'draft', created_via: 'connector' },
        documents: [{ file_name: 'agreement.pdf', on_file: true }], pages: [{ source_page_index: 0 }],
        signers: [{ email: 'ada@example.com', on_record: true, phone_current: true }], boxes: [{ page_index: 0, field_type: 'signature' }],
      });
      expect(await call(tx, 'mcp_esign_snapshot', { p_envelope_id: d.envelope, p_contact_id: other })).toBeNull();
      expect(await call(tx, 'mcp_get_esign_envelope', { p_envelope_id: d.envelope, p_contact_id: other, ...audit })).toBeNull();
      expect(await audits(tx, 'mcp_get_esign_envelope')).toEqual([]);
    }));

  it('says when an address, a phone or the document has left the record', () =>
    server(async (tx) => {
      const d = await draft(tx);
      const read = () => call(tx, 'mcp_esign_snapshot', { p_envelope_id: d.envelope, p_contact_id: contact });
      await tx.query(`UPDATE public.contacts SET phone = '+1 555 555 0177', email = 'new@example.com' WHERE id = $1`, [contact]);
      expect((await read()).signers[0]).toMatchObject({ on_record: false, phone_current: false });
      await tx.query(`UPDATE public.client_documents SET contact_id = $2 WHERE id = $1`, [d.source, other]);
      expect((await read()).documents[0].on_file).toBe(false);
    }));

  it('never counts a third person as on the record, even at the contact\'s address', () =>
    server(async (tx) => {
      const d = await draft(tx);
      await tx.query(`UPDATE public.esign_envelope_signers SET role = 'other' WHERE id = $1`, [d.signer]);
      expect((await call(tx, 'mcp_esign_snapshot', { p_envelope_id: d.envelope, p_contact_id: contact })).signers[0].on_record).toBe(false);
    }));

  it('a box moved bumps the revision a send compares', () =>
    server(async (tx) => {
      const d = await draft(tx);
      const before = await d.revision();
      await tx.query(`UPDATE public.esign_envelope_fields SET x = x + 1 WHERE envelope_id = $1`, [d.envelope]);
      expect(await d.revision()).toBeGreaterThan(before);
    }));
});

describe('preparing a draft', () => {
  const prepare = (tx: Tx, c: string, d: string) => call(tx, 'mcp_prepare_esign_draft', { p_contact_id: c, p_document_id: d, ...audit });

  it('answers another contact\'s document as if there were none, and records the refusal', () =>
    server(async (tx) => {
      const theirs = await document(tx, other);
      expect(await prepare(tx, contact, theirs)).toEqual({ outcome: 'document_not_found' });
      expect(await prepare(tx, contact, randomUUID())).toEqual({ outcome: 'document_not_found' });
      expect((await audits(tx, 'mcp_create_esign_draft')).map((a) => [a.outcome, a.reason])).toEqual([['refused', 'document_not_found'], ['refused', 'document_not_found']]);
    }));

  it('gives the record\'s people for their own PDF, and nothing for an image or an archived contact', () =>
    server(async (tx) => {
      const mine = await document(tx, contact);
      expect(await prepare(tx, contact, mine)).toMatchObject({
        outcome: 'ok', contact: { first_name: 'Ada', email: 'Ada@example.com' }, spouse: { email: 'bo@example.com' }, document: { id: mine, filename: 'agreement.pdf' },
      });
      expect(await prepare(tx, contact, await document(tx, contact, 'image/png'))).toEqual({ outcome: 'not_pdf' });
      await tx.query(`UPDATE public.contacts SET archived_at = now() WHERE id = $1`, [contact]);
      expect(await prepare(tx, contact, mine)).toEqual({ outcome: 'archived' });
      expect(await prepare(tx, randomUUID(), mine)).toEqual({ outcome: 'contact_not_found' });
    }));
});

describe('changing a draft', () => {
  const place = (tx: Tx, envelope: string, c: string, revision: number, fields: unknown[]) =>
    call(tx, 'mcp_place_esign_boxes', { p_envelope_id: envelope, p_contact_id: c, p_expected_revision: revision, p_fields: fields, ...audit });
  const remove = (tx: Tx, envelope: string, c: string, revision: number) =>
    call(tx, 'mcp_delete_esign_draft', { p_envelope_id: envelope, p_contact_id: c, p_expected_revision: revision, ...audit });
  const boxes = async (tx: Tx, envelope: string) =>
    (await tx.query<{ x: string }>(`SELECT x FROM public.esign_envelope_fields WHERE envelope_id = $1`, [envelope])).rows.map((r) => Number(r.x));

  it('replaces every box at the revision that was read, once', () =>
    server(async (tx) => {
      const d = await draft(tx);
      const revision = await d.revision();
      expect(await place(tx, d.envelope, contact, revision, [box(d.signer)])).toEqual({ outcome: 'placed' });
      expect(await boxes(tx, d.envelope)).toEqual([50]);
      expect(await place(tx, d.envelope, contact, revision, [])).toEqual({ outcome: 'changed' });
      expect(await boxes(tx, d.envelope)).toEqual([50]);
      expect(await audits(tx, 'mcp_place_esign_boxes')).toEqual([expect.objectContaining({ envelope_id: d.envelope, boxes: 1 })]);
    }));

  it('takes no box for a signer of another envelope', () =>
    server(async (tx) => {
      const [a, b] = [await draft(tx), await draft(tx)];
      expect(await place(tx, a.envelope, contact, await a.revision(), [box(b.signer)])).toEqual({ outcome: 'changed' });
      expect(await boxes(tx, a.envelope)).toEqual([10]);
    }));

  it.each([
    ['another contact\'s', 'not_found', async () => {}, () => other, 'connector'],
    ['the owner\'s', 'not_connector', async () => {}, () => contact, 'owner'],
    ['one that was sent', 'not_draft', async (tx: Tx, e: string) => { await tx.query(`UPDATE public.esign_envelopes SET status = 'sent', expires_at = now() + interval '1 day' WHERE id = $1`, [e]); }, () => contact, 'connector'],
  ] as const)('leaves %s envelope alone', (_what, outcome, change, who, via) =>
    server(async (tx) => {
      const d = await draft(tx, via);
      await change(tx, d.envelope);
      expect(await place(tx, d.envelope, who(), await d.revision(), [box(d.signer)])).toEqual({ outcome });
      expect(await remove(tx, d.envelope, who(), await d.revision())).toEqual({ outcome });
      expect(await boxes(tx, d.envelope)).toEqual([10]);
      expect(await audits(tx, 'mcp_delete_esign_draft')).toEqual([]);
    }));

  it('deletes a draft at the revision reviewed, and never the document it came from', () =>
    server(async (tx) => {
      const d = await draft(tx);
      expect(await remove(tx, d.envelope, contact, (await d.revision()) - 1)).toEqual({ outcome: 'changed' });
      expect(await remove(tx, d.envelope, contact, await d.revision())).toEqual({ outcome: 'deleted' });
      expect(await one(tx, `SELECT 1 FROM public.esign_envelopes WHERE id = $1`, [d.envelope])).toBeUndefined();
      expect(await one(tx, `SELECT 1 FROM public.client_documents WHERE id = $1`, [d.source])).toBeDefined();
      expect(await audits(tx, 'mcp_delete_esign_draft')).toHaveLength(1);
    }));
});

describe('the hourly resend claim', () => {
  const claim = (tx: Tx, d: { envelope: string; signer: string }, c = contact) =>
    call(tx, 'mcp_claim_esign_resend', { p_envelope_id: d.envelope, p_contact_id: c, p_signer_id: d.signer });

  it('is one an hour, and a release gives back only its own claim', () =>
    server(async (tx) => {
      const d = await draft(tx);
      const first = await claim(tx, d);
      expect(first).toMatchObject({ claimed: true, previous: null });
      expect(await claim(tx, d)).toEqual({ claimed: false });
      expect(await call(tx, 'mcp_release_esign_resend', { p_signer_id: d.signer, p_stamp: '2020-01-01T00:00:00Z', p_previous: null })).toBe(false);
      expect(await claim(tx, d)).toEqual({ claimed: false });
      expect(await call(tx, 'mcp_release_esign_resend', { p_signer_id: d.signer, p_stamp: first.stamp, p_previous: first.previous })).toBe(true);
      expect(await claim(tx, d)).toMatchObject({ claimed: true });
    }));

  it('never claims through another contact, another envelope or the owner\'s envelope', () =>
    server(async (tx) => {
      const [a, b, owners] = [await draft(tx), await draft(tx), await draft(tx, 'owner')];
      expect(await claim(tx, a, other)).toEqual({ claimed: false });
      expect(await claim(tx, { envelope: a.envelope, signer: b.signer })).toEqual({ claimed: false });
      expect(await claim(tx, owners)).toEqual({ claimed: false });
    }));
});

describe('the lists', () => {
  it('are one contact\'s, say when they are cut short, and are audited', () =>
    server(async (tx) => {
      const [a, b] = [await draft(tx), await draft(tx, 'owner')];
      const all = await call(tx, 'mcp_list_esign_envelopes', { p_contact_id: contact, p_limit: 50, ...audit });
      expect(all.envelopes.map((e: { envelope_id: string }) => e.envelope_id).sort()).toEqual([a.envelope, b.envelope].sort());
      expect(all.truncated).toBe(false);
      expect((await call(tx, 'mcp_list_esign_envelopes', { p_contact_id: contact, p_limit: 1, ...audit })).truncated).toBe(true);
      expect((await call(tx, 'mcp_list_esign_envelopes', { p_contact_id: other, p_limit: 50, ...audit })).envelopes).toEqual([]);
      expect(await call(tx, 'mcp_list_esign_envelopes', { p_contact_id: randomUUID(), p_limit: 50, ...audit })).toBeNull();
      expect(await audits(tx, 'mcp_list_esign_envelopes')).toHaveLength(3);
    }));
});

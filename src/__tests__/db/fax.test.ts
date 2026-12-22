// @vitest-environment node
// 0021_faxes: who sees a fax, the one right to send it, how an outcome settles, taking a
// received fax in once, and filing it to a contact.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  as, asAnon, asClient, asOwner, asServer, count, createDb, expectDenied, OWNER_ID, seedContact, seedCore, seedPortalAccount,
  session, tryIn, user, type Principal,
} from './harness';

const NUMBER = '+15555550142';
const PDF = 'application/pdf';

type Tx = Parameters<Parameters<PGlite['transaction']>[0]>[0];

let db: PGlite;
let contactA: string;
let contactB: string;
let clientA: Principal;
let docA: string;
let docB: string;
let textA: string;

async function seedDocument(contactId: string, fields: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  const row = {
    id, contact_id: contactId, filename: 'a.pdf.enc', original_filename: 'Agreement.pdf', storage_path: `${contactId}/2026/${id}.pdf.enc`,
    file_size: 100, mime_type: PDF, held_by: 'owner', encryption_iv: 'aXY=', encryption_status: 'encrypted', ...fields,
  };
  await db.query(
    `INSERT INTO public.client_documents (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
  return id;
}

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  contactA = await seedContact(db, { email: 'ada@example.test' });
  contactB = await seedContact(db, { first_name: 'Grace', email: 'grace@example.test' });
  clientA = asClient((await seedPortalAccount(db, contactA)).userId);
  docA = await seedDocument(contactA);
  docB = await seedDocument(contactB);
  textA = await seedDocument(contactA, { mime_type: 'text/plain', original_filename: 'notes.txt' });
}, 60_000);

const pathOf = (contact: string, doc: string) => `${contact}/2026/${doc}.pdf.enc`;

interface Claim { id?: string; contact?: string; doc?: string; number?: string; path?: string; via?: string }
async function claim(tx: Tx, c: Claim = {}): Promise<Record<string, unknown>> {
  const contact = c.contact ?? contactA;
  const doc = c.doc ?? docA;
  const { rows } = await tx.query<{ r: Record<string, unknown> }>(
    `SELECT public.fax_claim_send($1, $2, $3, $4, $5, $6, $7, '203.0.113.9', 'test') AS r`,
    [c.id ?? randomUUID(), contact, doc, c.number ?? NUMBER, c.path ?? pathOf(contact, doc), c.via ?? 'crm', OWNER_ID],
  );
  return rows[0].r;
}
const settle = async (tx: Tx, id: string, status: string, provider: string | null = null, code: string | null = null) =>
  (await tx.query<{ r: boolean }>(`SELECT public.fax_settle($1, $2, $3, $4, NULL, NULL) AS r`, [id, status, provider, code])).rows[0].r;
const faxRow = async (tx: Tx, id: string) => (await tx.query<Record<string, unknown>>(`SELECT * FROM public.faxes WHERE id = $1`, [id])).rows[0];
const audits = async (tx: Tx, action: string) =>
  (await tx.query<{ user_id: string; details: Record<string, unknown> }>(`SELECT user_id, details FROM public.audit_logs WHERE action = $1`, [action])).rows;
const receive = async (tx: Tx, provider: string, held = true, code: string | null = null) =>
  (await tx.query<{ r: string }>(
    `SELECT public.fax_receive($1, $2, 2, now(), $3, $4, $5, $6) AS r`,
    [provider, NUMBER, code, held ? `faxes/2026/${provider}.pdf.enc` : null, held ? 'aXY=' : null, held ? 500 : null],
  )).rows[0].r;
const inboundId = async (tx: Tx, provider: string) =>
  (await tx.query<{ id: string }>(`SELECT id FROM public.faxes WHERE provider_fax_id = $1`, [provider])).rows[0].id;
const file = async (tx: Tx, id: string, contact: string, name = 'Fax 2026-12-22', folder = '/Faxes/') =>
  (await tx.query<{ r: Record<string, string> }>(`SELECT public.fax_file($1, $2, $3, $4, $5, NULL, NULL) AS r`, [id, contact, name, folder, OWNER_ID])).rows[0].r;

describe('who sees a fax', () => {
  it('the owner reads; a client, a stranger and anon see nothing; nobody signed in writes', async () => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO public.faxes (id, direction, status, remote_number, contact_id, document_id, document_name) VALUES ($1, 'outbound', 'delivered', $2, $3, $4, 'x.pdf')`,
      [id, NUMBER, contactA, docA],
    );
    expect(await count(db, asOwner, 'faxes')).toBe(1);
    expect(await count(db, clientA, 'faxes')).toBe(0);
    expect(await count(db, user(randomUUID()), 'faxes')).toBe(0);
    await expectDenied(as(db, asAnon, `SELECT 1 FROM public.faxes`));
    for (const who of [asOwner, clientA]) {
      await expectDenied(as(db, who, `INSERT INTO public.faxes (direction, status) VALUES ('inbound', 'received')`));
      await expectDenied(as(db, who, `UPDATE public.faxes SET dismissed_at = now()`));
      await expectDenied(as(db, who, `DELETE FROM public.faxes`));
      await expectDenied(as(db, who, `SELECT public.fax_dismiss($1, $2, NULL, NULL)`, [id, OWNER_ID]));
      await expectDenied(as(db, who, `SELECT public.fax_open($1, $2, NULL, NULL)`, [id, OWNER_ID]));
    }
    // The server never deletes a fax row either.
    await expectDenied(as(db, asServer, `DELETE FROM public.faxes`));
    await db.query(`DELETE FROM public.faxes`);
  });
});

describe('the one right to send', () => {
  it('claims once with its audit row; the same id answers what is stored', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      expect(await claim(tx, { id })).toEqual({ outcome: 'claimed' });
      expect(await claim(tx, { id })).toEqual({ outcome: 'existing', status: 'attempting', failure_code: null });
      expect(await faxRow(tx, id)).toMatchObject({ status: 'attempting', document_name: 'Agreement.pdf', created_by: OWNER_ID });
      expect(await audits(tx, 'fax_sent')).toEqual([
        { user_id: OWNER_ID, details: { source: 'crm', fax_id: id, contact_id: contactA, document_id: docA, outcome: 'attempt' } },
      ]);
    });
  });

  it('records the connector as the source when it asked', async () => {
    await session(db, asServer, async (tx) => {
      await claim(tx, { number: '+15555550143' });
      expect(await claim(tx, { via: 'mcp', number: '+15555550143', contact: contactB, doc: docB })).toEqual({ outcome: 'claimed' });
      expect((await audits(tx, 'mcp_send_fax'))[0].details.source).toBe('mcp');
    });
  });

  it('an id used for one fax cannot be used for another', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      await claim(tx, { id });
      expect(await claim(tx, { id, number: '+15555550143' })).toEqual({ outcome: 'id_taken' });
      expect(await claim(tx, { id, contact: contactB, doc: docB })).toEqual({ outcome: 'id_taken' });
    });
  });

  it("another contact's document reads exactly like a missing one, and a file that changed is refused", async () => {
    await session(db, asServer, async (tx) => {
      expect(await claim(tx, { doc: docB })).toEqual({ outcome: 'not_found' });
      expect(await claim(tx, { doc: randomUUID() })).toEqual({ outcome: 'not_found' });
      expect(await claim(tx, { doc: textA })).toEqual({ outcome: 'not_found' });
      expect(await claim(tx, { path: 'somewhere/else' })).toEqual({ outcome: 'changed' });
      const source = async (doc: string) =>
        (await tx.query<{ r: unknown }>(`SELECT public.fax_source($1, $2, $3) AS r`, [contactA, doc, NUMBER])).rows[0].r;
      expect(await source(docB)).toEqual(await source(randomUUID()));
      expect(await source(textA)).toEqual({ outcome: 'not_pdf' });
      expect(await source(docA)).toMatchObject({ outcome: 'ok', filename: 'Agreement.pdf', last_fax: null });
    });
  });

  it('holds off a second fax of the same file to the same number while one is open or unanswered', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      await claim(tx, { id });
      expect(await claim(tx)).toEqual({ outcome: 'in_progress' });
      expect(await claim(tx, { number: '+15555550143' })).toEqual({ outcome: 'claimed' });
      await settle(tx, id, 'unknown');
      expect(await claim(tx)).toEqual({ outcome: 'unconfirmed' });
      await tx.exec('RESET ROLE');
      await tx.query(`UPDATE public.faxes SET created_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
      expect(await claim(tx)).toEqual({ outcome: 'claimed' });
    });
  });
});

describe('the numbers the connector may fax', () => {
  const allowed = async (tx: Tx) => (await tx.query<{ number: string }>(`SELECT number FROM public.fax_numbers ORDER BY number`)).rows.map((r) => r.number);
  const set = (tx: Tx, number: string, on: boolean) => tryIn(tx, `SELECT public.fax_number_set($1, $2)`, [number, on]);
  const preview = async (tx: Tx, doc: string) =>
    (await tx.query<{ r: { outcome: string } }>(`SELECT public.mcp_preview_fax($1, $2, $3, $4, NULL, NULL) AS r`, [contactA, doc, NUMBER, OWNER_ID])).rows[0].r.outcome;

  it('any other number is refused in the claim and in the preview, and nothing is written but the refusal', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      expect(await claim(tx, { id, via: 'mcp' })).toEqual({ outcome: 'number_not_allowed' });
      expect(await claim(tx, { id, via: 'anything' })).toEqual({ outcome: 'number_not_allowed' });
      expect(await faxRow(tx, id)).toBeUndefined();
      expect(await allowed(tx)).toEqual([]);
      expect(await preview(tx, docA)).toBe('number_not_allowed');
      expect(await preview(tx, docB)).toBe('not_found');
      expect((await audits(tx, 'mcp_preview_fax')).map((a) => a.details.reason)).toEqual(['number_not_allowed']);
    });
  });

  it("the owner's own fax allows its number; the connector's never adds one", async () => {
    await session(db, asServer, async (tx) => {
      await claim(tx);
      expect(await allowed(tx)).toEqual([NUMBER]);
      expect(await claim(tx, { via: 'mcp', contact: contactB, doc: docB })).toEqual({ outcome: 'claimed' });
      expect(await claim(tx, { via: 'mcp', number: '+15555550143' })).toEqual({ outcome: 'number_not_allowed' });
      expect(await allowed(tx)).toEqual([NUMBER]);
    });
  });

  it('only the owner adds and removes one, audited by its last four digits', async () => {
    await session(db, asOwner, async (tx) => {
      expect(await set(tx, NUMBER, true)).toBeNull();
      expect(await allowed(tx)).toEqual([NUMBER]);
      expect(await set(tx, '+441632960960', true)).toContain('check constraint');
      await tx.exec('SET LOCAL ROLE service_role');
      expect(await preview(tx, docA)).toBe('ok');
      expect(await tryIn(tx, `DELETE FROM public.fax_numbers`)).toContain('permission denied');
      expect(await tryIn(tx, `SELECT public.fax_number_set($1, true)`, [NUMBER])).toContain('permission denied');
      await tx.exec('SET LOCAL ROLE authenticated');
      expect(await set(tx, NUMBER, false)).toBeNull();
      expect(await allowed(tx)).toEqual([]);
      await tx.exec('RESET ROLE');
      expect((await audits(tx, 'fax_number_allowed')).map((a) => a.details)).toEqual([{ source: 'crm', last_four: '0142' }]);
      expect(await audits(tx, 'fax_number_removed')).toHaveLength(1);
    });
    for (const who of [clientA, user(randomUUID())]) {
      await expect(as(db, who, `SELECT public.fax_number_set($1, true)`, [NUMBER])).rejects.toThrow('owner required');
      expect(await as(db, who, `SELECT * FROM public.fax_numbers`)).toEqual([]);
      await expectDenied(as(db, who, `INSERT INTO public.fax_numbers (number) VALUES ($1)`, [NUMBER]));
    }
    await expectDenied(as(db, asOwner, `INSERT INTO public.fax_numbers (number) VALUES ($1)`, [NUMBER]));
    await expectDenied(as(db, asAnon, `SELECT public.fax_number_set($1, true)`, [NUMBER]));
  });
});

describe('settling', () => {
  it('moves forward only', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      await claim(tx, { id });
      expect(await settle(tx, id, 'sending', 'p-1')).toBe(true);
      expect(await settle(tx, id, 'unknown')).toBe(false);
      expect(await settle(tx, id, 'delivered')).toBe(true);
      expect(await settle(tx, id, 'failed', null, 'transmission')).toBe(false);
      expect(await faxRow(tx, id)).toMatchObject({ status: 'delivered', provider_fax_id: 'p-1', failure_code: null });
    });
  });

  it('an unanswered send settles only with a provider record', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      await claim(tx, { id });
      await settle(tx, id, 'unknown');
      expect(await settle(tx, id, 'failed', null, 'not_delivered')).toBe(false);
      expect(await settle(tx, id, 'delivered', 'p-2')).toBe(true);
    });
  });

  it('a send whose function died becomes unknown, never failed', async () => {
    await session(db, asServer, async (tx) => {
      const fresh = randomUUID();
      const dead = randomUUID();
      await claim(tx, { id: fresh });
      await claim(tx, { id: dead, number: '+15555550143' });
      await tx.exec('RESET ROLE');
      await tx.query(`UPDATE public.faxes SET created_at = now() - interval '6 minutes' WHERE id = $1`, [dead]);
      const open = (await tx.query<{ r: { id: string; status: string }[] }>(`SELECT public.fax_open_sends() AS r`)).rows[0].r;
      expect(open.map((f) => [f.id, f.status])).toEqual([[dead, 'unknown']]);
      expect((await faxRow(tx, fresh)).status).toBe('attempting');
    });
  });
});

describe('receiving', () => {
  it('takes each fax in once, and fills in one it could not read before', async () => {
    await session(db, asServer, async (tx) => {
      expect(await receive(tx, 'in-1')).toBe('received');
      expect(await receive(tx, 'in-1')).toBe('held');
      expect(await receive(tx, 'in-2', false, 'not_a_pdf')).toBe('received');
      expect(await receive(tx, 'in-2', false, 'not_a_pdf')).toBe('held');
      const done = async () => (await tx.query<{ r: string[] }>(`SELECT public.fax_received_done($1) AS r`, [['in-1', 'in-2', 'in-3']])).rows[0].r;
      expect(await done()).toEqual(['in-1']);
      expect(await receive(tx, 'in-2')).toBe('filled');
      expect((await done()).sort()).toEqual(['in-1', 'in-2']);
      expect(await faxRow(tx, await inboundId(tx, 'in-2'))).toMatchObject({ failure_code: null, contact_id: null });
    });
  });

  it("clears the provider's copy only of what is settled or held", async () => {
    await session(db, asServer, async (tx) => {
      await receive(tx, 'held');
      await receive(tx, 'unread', false, 'not_a_pdf');
      const ids = { delivered: randomUUID(), sending: randomUUID(), unknown: randomUUID() };
      await claim(tx, { id: ids.delivered });
      await settle(tx, ids.delivered, 'delivered', 'p-delivered');
      await claim(tx, { id: ids.sending, number: '+15555550143' });
      await settle(tx, ids.sending, 'sending', 'p-sending');
      await claim(tx, { id: ids.unknown, number: '+15555550144' });
      await settle(tx, ids.unknown, 'unknown', 'p-unknown');
      const toClear = async () => (await tx.query<{ r: { id: string; provider_fax_id: string }[] }>(`SELECT public.fax_copies_to_clear() AS r`)).rows[0].r;
      expect((await toClear()).map((c) => c.provider_fax_id).sort()).toEqual(['held', 'p-delivered']);
      for (const c of await toClear()) await tx.query(`SELECT public.fax_copy_cleared($1)`, [c.id]);
      expect(await toClear()).toEqual([]);
    });
  });
});

describe('filing and dismissing', () => {
  it('files once: a document over the same object in /Faxes/, with its audit row', async () => {
    await session(db, asServer, async (tx) => {
      await receive(tx, 'in-1');
      const id = await inboundId(tx, 'in-1');
      const filed = await file(tx, id, contactA);
      expect(filed.outcome).toBe('filed');
      const doc = (await tx.query<Record<string, unknown>>(`SELECT * FROM public.client_documents WHERE id = $1`, [filed.document_id])).rows[0];
      expect(doc).toMatchObject({
        contact_id: contactA, original_filename: 'Fax 2026-12-22.pdf', folder_path: '/Faxes/', held_by: 'owner',
        storage_path: 'faxes/2026/in-1.pdf.enc', encryption_status: 'encrypted', mime_type: PDF,
      });
      expect(await audits(tx, 'fax_filed')).toEqual([
        { user_id: OWNER_ID, details: { source: 'crm', fax_id: id, contact_id: contactA, document_id: filed.document_id } },
      ]);
      expect(await file(tx, id, contactB)).toEqual({ outcome: 'already_handled' });
      expect((await tx.query<{ r: unknown }>(`SELECT public.fax_dismiss($1, $2, NULL, NULL) AS r`, [id, OWNER_ID])).rows[0].r).toEqual({ outcome: 'already_handled' });
    });
  });

  it('refuses what it cannot file, and leaves the fax waiting', async () => {
    const archived = await seedContact(db, { first_name: 'Old', archived_at: new Date().toISOString() });
    await session(db, asServer, async (tx) => {
      await receive(tx, 'in-1');
      await receive(tx, 'in-2', false, 'no_pages');
      const id = await inboundId(tx, 'in-1');
      expect(await file(tx, randomUUID(), contactA)).toEqual({ outcome: 'not_found' });
      expect(await file(tx, await inboundId(tx, 'in-2'), contactA)).toEqual({ outcome: 'no_file' });
      expect(await file(tx, id, archived)).toEqual({ outcome: 'contact_unavailable' });
      expect(await file(tx, id, randomUUID())).toEqual({ outcome: 'contact_unavailable' });
      expect(await file(tx, id, contactA, '  ')).toEqual({ outcome: 'invalid_name' });
      expect(await file(tx, id, contactA, 'a/b')).toEqual({ outcome: 'invalid_name' });
      expect(await file(tx, id, contactA, 'Fax', '/Nowhere/')).toEqual({ outcome: 'invalid_folder' });
      expect((await faxRow(tx, id)).filed_at).toBeNull();
      expect(await file(tx, id, contactA, 'Fax', '/')).toMatchObject({ outcome: 'filed' });
    });
  });

  it('a sent fax is never filed, opened or dismissed', async () => {
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      await claim(tx, { id });
      expect(await file(tx, id, contactA)).toEqual({ outcome: 'not_found' });
      expect((await tx.query<{ r: unknown }>(`SELECT public.fax_open($1, $2, NULL, NULL) AS r`, [id, OWNER_ID])).rows[0].r).toBeNull();
      expect((await tx.query<{ r: unknown }>(`SELECT public.fax_dismiss($1, $2, NULL, NULL) AS r`, [id, OWNER_ID])).rows[0].r).toEqual({ outcome: 'not_found' });
    });
  });

  it('opening a received fax is recorded', async () => {
    await session(db, asServer, async (tx) => {
      await receive(tx, 'in-1');
      const id = await inboundId(tx, 'in-1');
      const { rows } = await tx.query<{ r: unknown }>(`SELECT public.fax_open($1, $2, NULL, NULL) AS r`, [id, OWNER_ID]);
      expect(rows[0].r).toEqual({ storage_path: 'faxes/2026/in-1.pdf.enc', encryption_iv: 'aXY=' });
      expect(await audits(tx, 'fax_viewed')).toHaveLength(1);
    });
  });
});

describe('what the table refuses, and what a deletion leaves', () => {
  it('holds pages encrypted or not at all, and never guesses who sent a received fax', async () => {
    await session(db, asServer, async (tx) => {
      expect(await tryIn(tx, `INSERT INTO public.faxes (direction, status, storage_path, file_size) VALUES ('inbound', 'received', 'faxes/x', 5)`)).toContain('faxes_pages_are_encrypted');
      expect(await tryIn(tx, `INSERT INTO public.faxes (direction, status, contact_id) VALUES ('inbound', 'received', $1)`, [contactA])).toContain('faxes_inbound_has_no_contact');
      expect(await tryIn(tx, `INSERT INTO public.faxes (direction, status) VALUES ('inbound', 'delivered')`)).toContain('faxes_status_matches_direction');
    });
  });

  it('deleting a contact keeps the record and drops the file name', async () => {
    const gone = await seedContact(db, { first_name: 'Gone' });
    const doc = await seedDocument(gone);
    await session(db, asServer, async (tx) => {
      const id = randomUUID();
      await claim(tx, { id, contact: gone, doc });
      await tx.exec('RESET ROLE');
      await tx.query(`DELETE FROM public.contacts WHERE id = $1`, [gone]);
      expect(await faxRow(tx, id)).toMatchObject({ contact_id: null, document_id: null, document_name: 'Deleted contact', remote_number: NUMBER });
    });
  });
});

describe("the connector's reads", () => {
  it('lists what is waiting and what was sent, with no storage path, and records the read', async () => {
    await session(db, asServer, async (tx) => {
      await receive(tx, 'in-1');
      await receive(tx, 'in-2');
      await tx.query(`SELECT public.fax_dismiss($1, $2, NULL, NULL)`, [await inboundId(tx, 'in-2'), OWNER_ID]);
      await claim(tx);
      const r = (await tx.query<{ r: { waiting: number; received: unknown[]; sent: unknown[] } }>(`SELECT public.mcp_list_faxes(10, $1, NULL, NULL) AS r`, [OWNER_ID])).rows[0].r;
      expect(r).toMatchObject({ waiting: 1, received: [{ from: NUMBER, pages: 2 }], sent: [{ to: NUMBER, status: 'attempting', filename: 'Agreement.pdf' }] });
      expect(JSON.stringify(r)).not.toContain('.pdf.enc');
      expect((await audits(tx, 'mcp_list_faxes'))[0].details).toEqual({ source: 'mcp', received: 1, sent: 1 });
    });
  });

  it('a preview is recorded only when it found the file', async () => {
    await session(db, asServer, async (tx) => {
      await tx.query(`INSERT INTO public.fax_numbers (number) VALUES ($1)`, [NUMBER]);
      const preview = async (doc: string) =>
        (await tx.query<{ r: { outcome: string } }>(`SELECT public.mcp_preview_fax($1, $2, $3, $4, NULL, NULL) AS r`, [contactA, doc, NUMBER, OWNER_ID])).rows[0].r.outcome;
      expect(await preview(docB)).toBe('not_found');
      expect(await audits(tx, 'mcp_preview_fax')).toEqual([]);
      expect(await preview(docA)).toBe('ok');
      expect(await audits(tx, 'mcp_preview_fax')).toHaveLength(1);
    });
  });
});

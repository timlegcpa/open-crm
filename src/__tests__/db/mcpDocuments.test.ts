// @vitest-environment node
// 0018_mcp_documents on the real migrations: what the connector's document and folder
// functions change, what they refuse, and that another contact's rows are out of reach.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { as, asOwner, createDb, expectDenied, OWNER_ID, seedContact, seedCore } from './harness';

type Json = Record<string, any>;
let db: PGlite;
let ada: string;
let bo: string;
const AUDIT = [OWNER_ID, null, null];

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  ada = await seedContact(db, { first_name: 'Ada', last_name: 'Example' });
  bo = await seedContact(db, { first_name: 'Bo', last_name: 'Example' });
}, 60_000);

/** One call as the server, committed. */
async function call(fn: string, ...args: unknown[]): Promise<Json> {
  const all = [...args, ...AUDIT];
  return db.transaction(async (tx) => {
    await tx.exec('SET LOCAL ROLE service_role');
    return (await tx.query<{ r: Json }>(`SELECT public.${fn}(${all.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, all)).rows[0].r;
  });
}
const file = (contact: string, folder: string, name = 'a.pdf', path = `${contact}/2026/${randomUUID()}.pdf.enc`) =>
  call('mcp_file_document', contact, folder, 'x.pdf.enc', name, path, 10, 'application/pdf', 'aXYtMDEyMzQ1Njc4');
const row = async (id: string) =>
  (await db.query<Json>(`SELECT original_filename, folder_path, held_by FROM public.client_documents WHERE id = $1`, [id])).rows[0];
const folders = async (contact: string, heldBy = 'owner') =>
  (await db.query<{ p: string }>(`SELECT parent_path || name || '/' AS p FROM public.client_folders WHERE contact_id = $1 AND held_by = $2 ORDER BY 1`, [contact, heldBy])).rows.map((r) => r.p);
const audits = async (action: string, contact: string) =>
  (await db.query<{ details: Json }>(`SELECT details FROM public.audit_logs WHERE action = $1 AND details ->> 'contact_id' = $2 ORDER BY created_at`, [action, contact])).rows.map((r) => r.details);
const fresh = () => seedContact(db, { first_name: 'Fresh', last_name: 'Example' });

describe('filing an upload', () => {
  it('files the row, its folders, the activity row and the audit row; asked again for the same object, it answers the same row', async () => {
    const id = await fresh();
    const path = `${id}/2026/one.pdf.enc`;
    const first = await file(id, '/Contracts/Signed/', 'Deal.pdf', path);
    expect(first).toEqual({ outcome: 'filed', document_id: expect.any(String) });
    expect(await file(id, '/Contracts/Signed/', 'Deal.pdf', path)).toEqual(first);
    expect((await db.query(`SELECT 1 FROM public.client_documents WHERE contact_id = $1`, [id])).rows).toHaveLength(1);
    expect(await folders(id)).toEqual(['/Contracts/', '/Contracts/Signed/']);
    expect(await row(first.document_id)).toEqual({ original_filename: 'Deal.pdf', folder_path: '/Contracts/Signed/', held_by: 'owner' });
    expect(await audits('mcp_upload_document', id)).toHaveLength(1);
    expect((await db.query(`SELECT action FROM public.client_activity_log WHERE contact_id = $1`, [id])).rows).toEqual([{ action: 'document_upload' }]);
  });

  it('refuses a missing contact and a path the tables refuse, keeping nothing', async () => {
    expect(await file(randomUUID(), '/')).toEqual({ outcome: 'not_found' });
    const id = await fresh();
    for (const path of ['no-slashes', '/a//b/', `/${'x'.repeat(101)}/`, '/ok/ padded/', '/ok/../']) {
      expect([path, await file(id, path)]).toEqual([path, { outcome: 'invalid' }]);
    }
    // The first level of "/ok/ padded/" was made, then undone with the refusal.
    expect(await folders(id)).toEqual([]);
    expect(await audits('mcp_upload_document', id)).toEqual([]);
  });
});

describe('the check before an upload is stored', () => {
  const check = (contact: string, name: string) => call('mcp_upload_check', contact, name);

  it('passes the name on the record, whatever its case, spacing or accents encoding', async () => {
    const id = await seedContact(db, { first_name: 'Ren\u00e9e', last_name: 'Example' });
    for (const name of ['Ren\u00e9e Example', '  ren\u00e9e   EXAMPLE ', 'Rene\u0301e\u00a0Example']) {
      expect([name, await check(id, name)]).toEqual([name, { outcome: 'ok' }]);
    }
    const business = await seedContact(db, { first_name: '', last_name: '', business_name: 'Example Works' });
    expect(await check(business, 'example works')).toEqual({ outcome: 'ok' });
  });

  it("refuses any other name, never saying the real one, and records it without the name given", async () => {
    const id = await seedContact(db, { first_name: 'Cy', last_name: 'Example', business_name: 'Cy Works' });
    for (const name of ['Ada Example', 'Cy', 'Example', 'Cy Works', '', ' ', '%', 'Cy Example Jr']) {
      expect([name, await check(id, name)]).toEqual([name, { outcome: 'name_mismatch' }]);
    }
    const nameless = await seedContact(db, { first_name: '', last_name: '' });
    expect(await check(nameless, '')).toEqual({ outcome: 'name_mismatch' });
    expect(await check(randomUUID(), 'Cy Example')).toEqual({ outcome: 'not_found' });
    const refused = await audits('mcp_upload_document_refused', id);
    expect(refused).toHaveLength(8);
    expect(refused[0]).toEqual({ contact_id: id, reason: 'name_mismatch', source: 'mcp' });
  });
});

describe('moving a document', () => {
  it('moves and renames within its own section, making the folder, and audits both ends', async () => {
    const id = await fresh();
    const doc = (await file(id, '/')).document_id;
    expect(await call('mcp_move_document', id, doc, '/New/', 'b.pdf')).toEqual({ outcome: 'moved', document_id: doc, filename: 'b.pdf', folder_path: '/New/', held_by: 'owner' });
    expect((await call('mcp_move_document', id, doc, '/New/', null)).outcome).toBe('unchanged');
    expect(await call('mcp_move_document', id, doc, null, 'bad/name.pdf')).toEqual({ outcome: 'invalid' });
    expect(await row(doc)).toEqual({ original_filename: 'b.pdf', folder_path: '/New/', held_by: 'owner' });
    expect(await audits('mcp_move_document', id)).toEqual([expect.objectContaining({ from_folder: '/', to_folder: '/New/', from_name: 'a.pdf', to_name: 'b.pdf' })]);
  });

  it("never reaches another contact's document", async () => {
    const doc = (await file(ada, '/')).document_id;
    expect(await call('mcp_move_document', bo, doc, '/Stolen/', null)).toEqual({ outcome: 'not_found' });
    expect(await call('mcp_delete_document', bo, doc)).toEqual({ outcome: 'not_found' });
    expect(await row(doc)).toMatchObject({ folder_path: '/' });
    expect(await folders(bo)).toEqual([]);
  });
});

describe('deleting a document', () => {
  it('removes the row and keeps in the audit row what would put it back', async () => {
    const id = await fresh();
    const path = `${id}/2026/gone.pdf.enc`;
    const doc = (await file(id, '/', 'gone.pdf', path)).document_id;
    expect(await call('mcp_delete_document', id, doc)).toEqual({ outcome: 'deleted', document_id: doc, filename: 'gone.pdf', request_items_unlinked: 0 });
    expect(await row(doc)).toBeUndefined();
    expect(await audits('mcp_delete_document', id)).toEqual([expect.objectContaining({ storage_path: path, encryption_iv: 'aXYtMDEyMzQ1Njc4', filename: 'gone.pdf' })]);
  });

  it('refuses an executed signed copy', async () => {
    const id = await fresh();
    const doc = (await file(id, '/')).document_id;
    const envelope = (await db.query<{ id: string }>(
      `INSERT INTO public.esign_envelopes (primary_contact_id, title, created_by) VALUES ($1, 'Agreement', $2) RETURNING id`, [id, OWNER_ID])).rows[0].id;
    await db.query(`UPDATE public.client_documents SET esign_envelope_id = $2 WHERE id = $1`, [doc, envelope]);
    expect(await call('mcp_delete_document', id, doc)).toEqual({ outcome: 'signed_copy' });
    expect(await row(doc)).toBeDefined();
    expect(await audits('mcp_delete_document_refused', id)).toEqual([expect.objectContaining({ reason: 'signed_copy' })]);
  });

  it('stops at 50 in a day', async () => {
    const id = await fresh();
    const doc = (await file(id, '/')).document_id;
    const past = (n: number, age: string) =>
      db.query(`INSERT INTO public.audit_logs (user_id, action, details, created_at) SELECT $1, 'mcp_delete_document', '{}', now() - $3::interval FROM generate_series(1, $2::int)`, [OWNER_ID, n, age]);
    // Older than a day: they do not count.
    await past(60, '25 hours');
    expect((await call('mcp_delete_document', id, (await file(id, '/')).document_id)).outcome).toBe('deleted');
    await past(50, '1 hour');
    expect(await call('mcp_delete_document', id, doc)).toEqual({ outcome: 'daily_limit' });
    expect(await row(doc)).toBeDefined();
  });
});

describe('the daily upload cap', () => {
  it('stops at 50 in a day, in the check and in the filing, but a repeat of a filed upload still answers', async () => {
    // Its own database: every other test here files documents too.
    const own = await createDb();
    await seedCore(own);
    const id = await seedContact(own, { first_name: 'Cap', last_name: 'Example' });
    const run = (fn: string, ...args: unknown[]) =>
      own.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE service_role');
        const all = [...args, ...AUDIT];
        return (await tx.query<{ r: Json }>(`SELECT public.${fn}(${all.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, all)).rows[0].r;
      });
    const upload = (n: number) => run('mcp_file_document', id, '/', 'x.enc', 'a.pdf', `${id}/${n}.enc`, 10, 'application/pdf', 'aXYtMDEyMzQ1Njc4');
    const past = (n: number, age: string) =>
      own.query(`INSERT INTO public.audit_logs (user_id, action, details, created_at) SELECT $1, 'mcp_upload_document', '{}', now() - $3::interval FROM generate_series(1, $2::int)`, [OWNER_ID, n, age]);
    await past(60, '25 hours');
    await past(48, '1 hour');
    const first = await upload(1);
    expect(first.outcome).toBe('filed');
    // Asked again, it is not counted again: one more still fits.
    expect(await upload(1)).toEqual(first);
    expect(await run('mcp_upload_check', id, 'Cap Example')).toEqual({ outcome: 'ok' });
    const last = await upload(2);
    expect(last.outcome).toBe('filed');
    expect(await run('mcp_upload_check', id, 'Cap Example')).toEqual({ outcome: 'daily_limit' });
    expect(await upload(3)).toEqual({ outcome: 'daily_limit' });
    // The retry after a lost answer to the last one that fitted.
    expect(await upload(2)).toEqual(last);
    expect((await own.query(`SELECT 1 FROM public.client_documents`)).rows).toHaveLength(2);
    expect((await own.query(`SELECT 1 FROM public.audit_logs WHERE action = 'mcp_upload_document_refused' AND details ->> 'reason' = 'daily_limit'`)).rows).toHaveLength(2);
  }, 60_000);
});

describe('folders', () => {
  it('makes, renames and moves a folder with everything inside it', async () => {
    const id = await fresh();
    expect(await call('mcp_create_folder', id, '/A/B/', 'client')).toEqual({ outcome: 'created', folder_path: '/A/B/', held_by: 'client', folders_made: 2 });
    expect((await call('mcp_create_folder', id, '/A/B/', 'client')).outcome).toBe('exists');
    expect((await call('mcp_create_folder', randomUUID(), '/A/', 'client')).outcome).toBe('contact_not_found');
    const doc = (await file(id, '/A/B/')).document_id;
    expect(await call('mcp_move_folder', id, '/A/', 'owner', '/Kept/', 'C')).toEqual({ outcome: 'moved', folder_path: '/Kept/C/', held_by: 'owner', documents_inside: 1 });
    expect(await row(doc)).toMatchObject({ folder_path: '/Kept/C/B/' });
    expect(await folders(id)).toEqual(['/Kept/', '/Kept/C/', '/Kept/C/B/']);
    // The other section's folders of the same names stayed.
    expect(await folders(id, 'client')).toEqual(['/A/', '/A/B/']);
  });

  it('refuses a move into itself, onto a name already there, or past the longest path, changing nothing', async () => {
    const id = await fresh();
    const long = `/${'d'.repeat(90)}/`;
    for (const p of ['/A/B/', '/C/', `/${'x'.repeat(80)}${long}`, long]) await call('mcp_create_folder', id, p, 'owner');
    const before = await folders(id);
    expect(await call('mcp_move_folder', id, '/A/', 'owner', '/A/B/', null)).toEqual({ outcome: 'into_itself' });
    expect(await call('mcp_move_folder', id, '/A/', 'owner', null, 'C')).toEqual({ outcome: 'name_taken' });
    expect(await call('mcp_move_folder', id, `/${'x'.repeat(80)}/`, 'owner', long, null)).toEqual({ outcome: 'invalid' });
    expect(await call('mcp_move_folder', id, '/Nope/', 'owner', '/', 'Z')).toEqual({ outcome: 'not_found' });
    expect(await folders(id)).toEqual(before);
  });

  it('deletes a folder and the folders in it; every document inside moves to the top level', async () => {
    const id = await fresh();
    const inside = (await file(id, '/A/B/')).document_id;
    const sibling = (await file(id, '/A b/')).document_id;
    expect(await call('mcp_delete_folder', id, '/A/', 'owner')).toEqual({ outcome: 'deleted', folder_path: '/A/', held_by: 'owner', folders_deleted: 2, documents_moved_to_top_level: 1 });
    expect(await row(inside)).toMatchObject({ folder_path: '/' });
    expect(await row(sibling)).toMatchObject({ folder_path: '/A b/' });
    expect(await audits('mcp_delete_folder', id)).toEqual([expect.objectContaining({ documents_moved: [inside] })]);
  });

  it('are listed with the documents, empty ones included', async () => {
    const id = await fresh();
    await call('mcp_create_folder', id, '/Empty/', 'owner');
    const listed = await call('mcp_list_documents', id, 10);
    expect(listed).toMatchObject({ count: 0, folders: [{ folder_path: '/Empty/', held_by: 'owner' }], folders_truncated: false });
  });
});

it('a signed-in session, the owner included, can call none of them', async () => {
  await expectDenied(as(db, asOwner, `SELECT public.mcp_delete_document($1, $1, $1, NULL, NULL)`, [ada]));
  await expectDenied(as(db, asOwner, `SELECT public.mcp_file_document($1, '/', 'a', 'a', 'a', 1, 'a', 'a', $1, NULL, NULL)`, [ada]));
});

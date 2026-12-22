// @vitest-environment node
// 0026_document_scan: a virus found locks the stored object for good, whoever writes what
// afterwards, and whatever is made from it, however many envelopes away; a client learns
// nothing of a scan; a result counts only for what was handed out; and nothing is refused
// for not having been scanned.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  as, asAnon, asClient, asOwner, asServer, become, becomeSuperuser, createDb, expectDenied, seedContact, seedCore, seedPortalAccount,
  session, SYSTEM_ID, tryIn, type Principal,
} from './harness';

type Tx = Parameters<Parameters<PGlite['transaction']>[0]>[0];
type Row = Record<string, unknown>;

let db: PGlite;
let contact: string;
let other: string;
let client: Principal;
let doc: string;
const SHA = 'a'.repeat(64);

const pathOf = (id: string) => `${contact}/2026/${id}.pdf.enc`;
async function addDoc(run: { query: Tx['query'] }, over: Row = {}): Promise<string> {
  const id = randomUUID();
  const row: Row = {
    id, contact_id: contact, filename: 'a.pdf.enc', original_filename: 'Agreement.pdf', storage_path: pathOf(id), file_size: 100,
    mime_type: 'application/pdf', held_by: 'client', encryption_iv: 'aXY=', encryption_status: 'encrypted', ...over,
  };
  const cols = Object.keys(row);
  await run.query(`INSERT INTO public.client_documents (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  return id;
}

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  contact = await seedContact(db, { email: 'ada@example.test' });
  other = await seedContact(db, { first_name: 'Grace', email: 'grace@example.test' });
  client = asClient((await seedPortalAccount(db, contact)).userId);
  doc = await addDoc(db);
}, 60_000);

const one = async <T>(tx: Tx, sql: string, params: unknown[] = []): Promise<T> => (await tx.query<{ r: T }>(`SELECT ${sql} AS r`, params)).rows[0].r;
const next = (tx: Tx, limit = 25) => one<string[]>(tx, 'public.document_scan_next($1)', [limit]);
const source = (tx: Tx, id: string) => one<Row | null>(tx, 'public.document_scan_source($1)', [id]);
const handOut = (tx: Tx, id: string, path = pathOf(id), sha = SHA) =>
  one<boolean>(tx, `public.document_scan_hand_out($1, $2, $3, '203.0.113.9', 'worker')`, [id, path, sha]);
const result = (tx: Tx, id: string, virus: string | null = null, sha: string | null = SHA) =>
  one<string>(tx, `public.document_scan_result($1, $2, $3, 'none', '[]', '[]', NULL, NULL)`, [id, sha, virus]);
const infect = async (tx: Tx, id = doc, path = pathOf(id)) => {
  expect(await handOut(tx, id, path)).toBe(true);
  expect(await result(tx, id, 'Test.Virus-1')).toBe('ok');
};
/** What is known of a document's object. Undefined: not scanned. */
const facts = async (tx: Tx, id: string) =>
  (await tx.query<Row>(`SELECT s.virus_name, s.injection_risk FROM public.client_documents d JOIN public.document_scans s USING (storage_path) WHERE d.id = $1`, [id])).rows[0];
const labels = (tx: Tx, id = contact) => one<Record<string, Row>>(tx, 'public.contact_document_scans($1)', [id]);
/** An envelope whose one document was copied from `from`, with its signed PDF on file. */
async function envelopeFrom(tx: Tx, from: string): Promise<{ id: string; signed: string; signedDoc: string }> {
  const [id, ed] = [randomUUID(), randomUUID()];
  await tx.query(`INSERT INTO public.esign_envelopes (id, title, created_by) SELECT $1, 'T', owner_user_id FROM public.org_profile`, [id]);
  await tx.query(`INSERT INTO public.esign_envelope_documents (id, envelope_id, "order", file_name, storage_path, byte_size, page_count) VALUES ($1, $2, 0, 'a.pdf', $3, 1, 1)`,
    [ed, id, `${id}/sources/${ed}.pdf`]);
  await tx.query(`UPDATE public.esign_envelope_documents SET source_client_document_id = $1 WHERE id = $2`, [from, ed]);
  const signed = `${contact}/esign/${id}.pdf`;
  return { id, signed, signedDoc: await addDoc(tx, { storage_path: signed, encryption_status: 'none', encryption_iv: null }) };
}
const locked = (tx: Tx, path: string, bucket = 'client-documents') => one<boolean>(tx, 'public.document_object_locked($1, $2)', [bucket, path]);

describe('who may write or see the scan', () => {
  it('the owner reads what a scan found; a client learns nothing of it, and only the server writes', async () => {
    await session(db, asServer, async (tx) => {
      await infect(tx);
      for (const sql of [`DELETE FROM public.document_scans`, `UPDATE public.document_scans SET storage_path = 'x'`, `DELETE FROM public.document_copies`, `UPDATE public.document_copies SET source_storage_path = 'x'`]) {
        expect(await tryIn(tx, sql), sql).toMatch(/permission denied/);
      }
      for (const name of [`NULL`, `'x'`]) {
        expect(await tryIn(tx, `UPDATE public.document_scans SET virus_name = ${name}`)).toMatch(/stays locked/);
      }
      for (const who of [asOwner, client]) {
        await become(tx, who);
        for (const sql of [`DELETE FROM public.document_scans`, `UPDATE public.document_scans SET virus_name = NULL`, `INSERT INTO public.document_scans (storage_path) VALUES ('x')`, `DELETE FROM public.document_copies`]) {
          expect(await tryIn(tx, sql), sql).toMatch(/permission denied/);
        }
        await become(tx, asServer);
      }
      await become(tx, asOwner);
      expect((await tx.query(`SELECT virus_name FROM public.document_scans`)).rows).toEqual([{ virus_name: 'Test.Virus-1' }]);

      // The client whose file it is: their row is there, and says nothing.
      await become(tx, client);
      const [row] = (await tx.query<Row>(`SELECT * FROM public.client_documents WHERE id = $1`, [doc])).rows;
      expect(row.id).toBe(doc);
      expect(Object.keys(row).filter((k) => /virus|scan|inject|active|flag|lock/.test(k))).toEqual([]);
      for (const table of ['document_scans', 'document_copies']) expect((await tx.query(`SELECT 1 FROM public.${table}`)).rows).toEqual([]);
      expect(await locked(tx, pathOf(doc))).toBe(false);
      expect(await tryIn(tx, `SELECT public.contact_document_scans($1)`, [contact])).toMatch(/Not authorized/);
    });
    for (const table of ['document_scans', 'document_copies', 'document_scan_leases']) await expectDenied(as(db, asAnon, `SELECT 1 FROM public.${table}`));
    await expectDenied(as(db, asOwner, `SELECT 1 FROM public.document_scan_leases`));
    for (const who of [asOwner, client]) {
      await expectDenied(as(db, who, `SELECT public.document_scan_next(1)`));
      await expectDenied(as(db, who, `SELECT public.document_scan_result($1, NULL, NULL, 'none', '[]', '[]', NULL, NULL)`, [doc]));
    }
  });

  it('the owner\'s labels name what is locked, flagged or, once a scanner is set up, waiting', async () => {
    await session(db, asServer, async (tx) => {
      const [flagged, clean, waits] = [await addDoc(tx), await addDoc(tx), await addDoc(tx)];
      const asked = async () => {
        await become(tx, asOwner);
        const got = await labels(tx);
        await become(tx, asServer);
        return got;
      };
      expect(await asked()).toEqual({});
      const made = await envelopeFrom(tx, doc);
      await infect(tx);
      for (const [id, risk] of [[flagged, 'suspect'], [clean, 'none']]) {
        await handOut(tx, id);
        await one(tx, `public.document_scan_result($1, $2, NULL, $3, '[]', '[]', NULL, NULL)`, [id, SHA, risk]);
      }
      const quiet = { locked: false, virus_name: null, injection_risk: 'none', active_content_flags: [], waiting: false };
      const found = {
        [doc]: { ...quiet, locked: true, virus_name: 'Test.Virus-1' }, [made.signedDoc]: { ...quiet, locked: true },
        [flagged]: { ...quiet, injection_risk: 'suspect' },
      };
      expect(await asked()).toEqual(found);
      await next(tx);
      expect(await asked()).toEqual({ ...found, [waits]: { ...quiet, waiting: true } });
    });
  });
});

describe('what waits', () => {
  it('oldest first, 25 at most, and a file asked for in the last hour is left out', async () => {
    await session(db, asServer, async (tx) => {
      const old = await addDoc(tx, { created_at: '2020-01-01T00:00:00Z' });
      for (let i = 0; i < 26; i++) await addDoc(tx);
      expect((await next(tx, 500))).toHaveLength(25);
      expect(await next(tx, 1)).toEqual([old]);
      expect(await source(tx, old)).toMatchObject({ storage_path: pathOf(old), encryption_iv: 'aXY=', original_filename: 'Agreement.pdf' });
      expect(await next(tx, 1)).not.toEqual([old]);
      await tx.query(`UPDATE public.document_scan_leases SET attempted_at = now() - interval '61 minutes'`);
      // Back in line, but behind every file nobody has asked for yet.
      expect(await next(tx, 1)).not.toEqual([old]);
      await tx.query(`INSERT INTO public.document_scans (storage_path) SELECT storage_path FROM public.client_documents WHERE id <> $1`, [old]);
      expect(await next(tx)).toEqual([old]);
    });
  });

  it('hands out only a waiting document at the path it was read from, with its audit row', async () => {
    await session(db, asServer, async (tx) => {
      expect(await source(tx, randomUUID())).toBeNull();
      expect(await handOut(tx, doc, 'another/path')).toBe(false);
      expect(await handOut(tx, doc)).toBe(true);
      expect((await tx.query(`SELECT user_id, details FROM public.audit_logs WHERE action = 'document_scan_file'`)).rows).toEqual([
        { user_id: SYSTEM_ID, details: { source: 'scanner', document_id: doc, contact_id: contact } },
      ]);
      expect(await result(tx, doc)).toBe('ok');
      expect(await source(tx, doc)).toBeNull();
      expect(await handOut(tx, doc)).toBe(false);
    });
  });
});

describe('a result', () => {
  it('counts only for bytes handed out in the last hour, and only for those bytes', async () => {
    await session(db, asServer, async (tx) => {
      for (const virus of [null, 'Test.Virus-1']) expect(await result(tx, doc, virus)).toBe('not_handed_out');
      await source(tx, doc);
      expect(await result(tx, doc)).toBe('not_handed_out');
      await handOut(tx, doc);
      expect(await result(tx, doc, null, 'b'.repeat(64))).toBe('not_handed_out');
      await tx.query(`UPDATE public.document_scan_leases SET handed_at = now() - interval '61 minutes'`);
      expect(await result(tx, doc, 'Test.Virus-1')).toBe('not_handed_out');
      expect(await facts(tx, doc)).toBeUndefined();
      await handOut(tx, doc);
      expect(await result(tx, doc)).toBe('ok');
      expect(await facts(tx, doc)).toEqual({ virus_name: null, injection_risk: 'none' });
    });
  });

  it('applies to the object that was scanned, even when the row points elsewhere by now', async () => {
    await session(db, asServer, async (tx) => {
      const copy = await addDoc(tx, { storage_path: pathOf(doc), held_by: 'owner' });
      await handOut(tx, doc);
      await tx.query(`UPDATE public.client_documents SET storage_path = 'elsewhere' WHERE id = $1`, [doc]);
      expect(await result(tx, doc, 'Test.Virus-1')).toBe('ok');
      expect(await facts(tx, doc)).toBeUndefined();
      expect(await facts(tx, copy)).toMatchObject({ virus_name: 'Test.Virus-1' });
    });
  });

  it('a late virus still locks a file already called clean; a clean one never unlocks', async () => {
    await session(db, asServer, async (tx) => {
      await handOut(tx, doc);
      expect(await result(tx, doc)).toBe('ok');
      expect(await result(tx, doc, 'Test.Virus-1')).toBe('ok');
      expect(await result(tx, doc)).toBe('locked');
      expect(await result(tx, doc, 'Another.Name')).toBe('ok');
      expect(await facts(tx, doc)).toMatchObject({ virus_name: 'Test.Virus-1' });
      expect(await one(tx, `(SELECT count(*)::int FROM public.audit_logs WHERE action = 'document_locked')`)).toBe(1);
    });
  });
});

describe('the lock holds', () => {
  it('against a rename, a move, a copy and a delete', async () => {
    await session(db, asServer, async (tx) => {
      const path = pathOf(doc);
      await infect(tx);
      await become(tx, asOwner);
      await tx.query(`UPDATE public.client_documents SET original_filename = 'clean.pdf', contact_id = $2, folder_path = '/' WHERE id = $1`, [doc, other]);
      const copy = await addDoc(tx, { contact_id: other, storage_path: path, held_by: 'owner' });
      for (const id of [doc, copy]) expect(await facts(tx, id)).toMatchObject({ virus_name: 'Test.Virus-1' });

      // The last row goes; the object is still there, and still locked for the next row.
      await tx.query(`DELETE FROM public.client_documents WHERE storage_path = $1`, [path]);
      expect(await locked(tx, path)).toBe(true);
      expect(await facts(tx, await addDoc(tx, { storage_path: path }))).toMatchObject({ virus_name: 'Test.Virus-1' });
    });
  });

  it('until a person lifts it in the SQL editor, as docs/configuration.md says', async () => {
    const steps = readFileSync('docs/configuration.md', 'utf8').match(/```sql\n(update public\.document_scans[\s\S]*?)```/)![1];
    await session(db, asServer, async (tx) => {
      await infect(tx);
      await becomeSuperuser(tx);
      await tx.exec(steps.replaceAll('<id>', doc));
      expect(await locked(tx, pathOf(doc))).toBe(false);
      expect(await facts(tx, doc)).toMatchObject({ virus_name: null });
    });
  });

  it('a new row over a scanned object takes its facts, so nothing is scanned twice', async () => {
    await session(db, asServer, async (tx) => {
      await handOut(tx, doc);
      expect(await one(tx, `public.document_scan_result($1, $2, NULL, 'suspect', '[]', '[]', NULL, NULL)`, [doc, SHA])).toBe('ok');
      await become(tx, asOwner);
      expect(await facts(tx, await addDoc(tx, { storage_path: pathOf(doc) }))).toEqual({ virus_name: null, injection_risk: 'suspect' });
    });
  });

  it('the owner\'s own Storage read stops at a locked object, in both buckets, and an unscanned one stays open', async () => {
    await session(db, asServer, async (tx) => {
      const free = await addDoc(tx);
      await becomeSuperuser(tx);
      const made = await envelopeFrom(tx, doc);
      for (const [bucket, name] of [['client-documents', pathOf(doc)], ['client-documents', pathOf(free)], ['client-documents', made.signed], ['esign-working', `${made.id}/source-1.pdf`]]) {
        await tx.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [bucket, name]);
      }
      const seen = async () => {
        await become(tx, asOwner);
        const { rows } = await tx.query<{ name: string }>(`SELECT name FROM storage.objects ORDER BY name`);
        await become(tx, asServer);
        return rows.map((r) => r.name).sort();
      };
      expect(await seen()).toHaveLength(4);
      await infect(tx);
      expect(await seen()).toEqual([pathOf(free)]);
      // The signed PDF cannot be read, so it is not offered to the scanner either.
      expect(await next(tx)).toEqual([free]);
      expect(await locked(tx, `${made.id.toUpperCase()}/source-1.pdf`, 'esign-working')).toBe(true);
      expect(await locked(tx, `${randomUUID()}/source-1.pdf`, 'esign-working')).toBe(false);
      expect(await locked(tx, 'not/an/envelope', 'esign-working')).toBe(false);
    });
  });

  it('a signed PDF stays locked when its envelope is deleted, before the virus is found or after, and is no second email', async () => {
    for (const first of ['envelope', 'scan']) {
      await session(db, asServer, async (tx) => {
        await becomeSuperuser(tx);
        const made = await envelopeFrom(tx, doc);
        const drop = async () => {
          await becomeSuperuser(tx);
          await tx.query(`DELETE FROM public.esign_envelopes WHERE id = $1`, [made.id]);
          expect((await tx.query(`SELECT 1 FROM public.esign_envelope_documents WHERE envelope_id = $1`, [made.id])).rows).toEqual([]);
          await become(tx, asServer);
        };
        if (first === 'envelope') await drop();
        await become(tx, asServer);
        expect(await locked(tx, made.signed)).toBe(false);
        await infect(tx);
        if (first === 'scan') await drop();
        // The document it came from can go too.
        await tx.query(`DELETE FROM public.client_documents WHERE id = $1`, [doc]);
        expect(await locked(tx, made.signed), first).toBe(true);
        expect(await one(tx, 'public.document_locked($1)', [made.signedDoc])).toBe(true);
        expect(await one<Row[]>(tx, 'public.document_scan_alerts_due()')).toHaveLength(1);
      });
    }
  });

  it('a virus found in the signed PDF itself locks the envelope\'s working files and the other signer\'s copy', async () => {
    await session(db, asServer, async (tx) => {
      const [envelope, other] = [randomUUID(), randomUUID()];
      const signed = (id: string) => `${randomUUID()}/esign/${id}.pdf`;
      // No source on file: the PDF was uploaded straight into the envelope.
      await tx.query(`INSERT INTO public.document_scans (storage_path, virus_name) VALUES ($1, 'Test.Virus')`, [signed(envelope)]);
      expect(await locked(tx, `${envelope}/source-1.pdf`, 'esign-working')).toBe(true);
      expect(await locked(tx, signed(envelope))).toBe(true);
      expect(await locked(tx, `${other}/source-1.pdf`, 'esign-working')).toBe(false);
      expect(await locked(tx, signed(other))).toBe(false);
    });
  });

  it('it follows a signed PDF into the next envelope, and the next, and a loop ends', async () => {
    await session(db, asServer, async (tx) => {
      await becomeSuperuser(tx);
      const first = await envelopeFrom(tx, doc);
      const second = await envelopeFrom(tx, first.signedDoc);
      const third = await envelopeFrom(tx, second.signedDoc);
      await tx.query(`INSERT INTO public.document_copies VALUES ($1, $2)`, [first.id, third.signed]);
      const free = await envelopeFrom(tx, await addDoc(tx));
      await become(tx, asServer);
      expect(await locked(tx, third.signed)).toBe(false);
      await infect(tx);
      for (const e of [first, second, third]) {
        expect(await locked(tx, e.signed)).toBe(true);
        expect(await locked(tx, `${e.id}/source.pdf`, 'esign-working')).toBe(true);
      }
      expect(await locked(tx, free.signed)).toBe(false);
    });
  });
});

describe('the emails', () => {
  const stalled = (tx: Tx, configured = true) => one<Row | null>(tx, 'public.document_scan_claim_stalled($1)', [configured]);

  it('each locked file is owed one until it went', async () => {
    await session(db, asServer, async (tx) => {
      await infect(tx);
      const due = await one<Row[]>(tx, 'public.document_scan_alerts_due()');
      expect(due).toEqual([{ id: expect.any(String), virus_name: 'Test.Virus-1', filename: 'Agreement.pdf', contact_id: contact }]);
      await one(tx, 'public.document_scan_alert_done($1)', [due[0].id]);
      expect(await one(tx, 'public.document_scan_alerts_due()')).toEqual([]);
      await handOut(tx, doc);
      await result(tx, doc, 'Test.Virus-1');
      expect(await one(tx, 'public.document_scan_alerts_due()')).toEqual([]);
    });
  });

  it('files waiting over a day are said once a day, after a new scanner\'s first day, and only while it is set up', async () => {
    await session(db, asServer, async (tx) => {
      await tx.query(`UPDATE public.client_documents SET created_at = now() - interval '25 hours' WHERE id = $1`, [doc]);
      expect(await stalled(tx, false)).toBeNull();
      expect((await tx.query(`SELECT 1 FROM public.app_settings WHERE key = 'document_scan'`)).rows).toEqual([]);
      expect(await stalled(tx)).toBeNull(); // its first day
      await tx.query(`UPDATE public.app_settings SET value = jsonb_build_object('since', now() - interval '2 days') WHERE key = 'document_scan'`);
      expect(await stalled(tx)).toMatchObject({ waiting: 1 });
      expect(await stalled(tx)).toBeNull();
      await tx.query(`UPDATE public.app_settings SET value = value || '{"stalled_on": "2020-01-01"}' WHERE key = 'document_scan'`);
      await tx.query(`INSERT INTO public.document_scans (storage_path) SELECT storage_path FROM public.client_documents`);
      expect(await stalled(tx)).toBeNull();
      // The secret is taken away: the screens stop saying "Not scanned yet".
      expect(await stalled(tx, false)).toBeNull();
      expect((await tx.query(`SELECT 1 FROM public.app_settings WHERE key = 'document_scan'`)).rows).toEqual([]);
    });
  });
});

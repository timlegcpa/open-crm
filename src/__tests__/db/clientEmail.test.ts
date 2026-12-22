// @vitest-environment node
// 0022_client_emails: the preview is the row, the row is sent once, and a download link
// opens one document once.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  as, asAnon, asClient, asOwner, asServer, count, createDb, expectDenied, OWNER_ID, seedContact, seedCore, seedPortalAccount, session,
  SYSTEM_ID, tryIn, type Principal,
} from './harness';

type Tx = Parameters<Parameters<PGlite['transaction']>[0]>[0];
const HASH = 'ab'.repeat(32);

let db: PGlite;
let contact: string;
let other: string;
let client: Principal;
let doc: string;
let theirDoc: string;

async function seedDocument(contactId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.client_documents (contact_id, filename, original_filename, storage_path, file_size, mime_type, held_by)
     VALUES ($1, 'a.pdf', 'Agreement.pdf', 'x/a.pdf', 10, 'application/pdf', 'owner') RETURNING id`, [contactId]);
  return rows[0].id;
}

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  contact = await seedContact(db, { email: 'Ada@example.test' });
  other = await seedContact(db, { first_name: 'Grace', email: 'grace@example.test' });
  client = asClient((await seedPortalAccount(db, contact)).userId);
  doc = await seedDocument(contact);
  theirDoc = await seedDocument(other);
}, 60_000);

type R = { outcome: string; email: { id: string; recipient: string }; status?: string } & Record<string, unknown>;
const preview = async (tx: Tx, to = contact, document: string | null = null): Promise<R> =>
  (await tx.query<{ r: R }>(`SELECT public.mcp_preview_client_email($1, 'Hello', 'A body', $2, $3, NULL, NULL) AS r`, [to, document, OWNER_ID])).rows[0].r;
const claim = async (tx: Tx, id: string, to = contact, hash: string | null = HASH): Promise<R> =>
  (await tx.query<{ r: R }>(`SELECT public.mcp_claim_client_email($1, $2, $3, $4, NULL, NULL) AS r`, [id, to, hash, OWNER_ID])).rows[0].r;
const settle = async (tx: Tx, id: string, status: string) =>
  (await tx.query<{ r: boolean }>(`SELECT public.mcp_settle_client_email($1, $2) AS r`, [id, status])).rows[0].r;
const lookup = async (tx: Tx, hash = HASH) => (await tx.query<{ r: Record<string, unknown> }>(`SELECT public.document_link_lookup($1) AS r`, [hash])).rows[0].r;
const use = async (tx: Tx, hash = HASH) => (await tx.query<{ r: boolean }>(`SELECT public.document_link_use($1, '203.0.113.9', 'test') AS r`, [hash])).rows[0].r;
const audits = async (tx: Tx, action: string) =>
  (await tx.query<{ user_id: string; details: Record<string, unknown> }>(`SELECT user_id, details FROM public.audit_logs WHERE action = $1`, [action])).rows;
const asSuper = (tx: Tx) => tx.exec('RESET ROLE');

describe('who sees what', () => {
  it('the owner reads emails and link use but never a token hash; nobody else reads; nobody signed in writes', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO public.client_emails (contact_id, recipient, subject, body, status, attempted_at) VALUES ($1, 'ada@example.test', 's', 'b', 'sent', now()) RETURNING id`, [contact]);
    await db.query(`INSERT INTO public.document_download_links (email_id, contact_id, document_id, token_hash) VALUES ($1, $2, $3, $4)`, [rows[0].id, contact, doc, HASH]);
    expect(await count(db, asOwner, 'client_emails')).toBe(1);
    expect(await as(db, asOwner, `SELECT used_at FROM public.document_download_links`)).toEqual([{ used_at: null }]);
    await expectDenied(as(db, asOwner, `SELECT token_hash FROM public.document_download_links`));
    expect(await count(db, client, 'client_emails')).toBe(0);
    expect(await as(db, client, `SELECT id FROM public.document_download_links`)).toEqual([]);
    await expectDenied(as(db, asAnon, `SELECT 1 FROM public.client_emails`));
    for (const who of [asOwner, client, asAnon]) {
      await expectDenied(as(db, who, `INSERT INTO public.client_emails (contact_id, recipient, subject, body) VALUES ($1, 'x@example.test', 's', 'b')`, [contact]));
      await expectDenied(as(db, who, `SELECT public.document_link_use($1, NULL, NULL)`, [HASH]));
      await expectDenied(as(db, who, `SELECT public.document_link_lookup($1)`, [HASH]));
    }
    await db.query(`DELETE FROM public.client_emails`);
  });

  it('what was previewed cannot be changed, even by the server', async () => {
    await session(db, asServer, async (tx) => {
      const { email } = await preview(tx);
      for (const col of ['recipient', 'subject', 'body', 'document_name']) {
        expect([col, await tryIn(tx, `UPDATE public.client_emails SET ${col} = 'x@example.test' WHERE id = $1`, [email.id])]).toEqual([col, expect.stringContaining('permission denied')]);
      }
    });
  });
});

describe('the preview', () => {
  it('stores the row and its audit row, and sends nothing', async () => {
    await session(db, asServer, async (tx) => {
      const r = await preview(tx, contact, doc);
      expect(r).toMatchObject({ outcome: 'ok', first_name: 'Ada', group_email_opt_out: false, email: { recipient: 'Ada@example.test', status: 'previewed', document_name: 'Agreement.pdf' } });
      expect((await audits(tx, 'mcp_preview_client_email'))[0].details).toEqual({ source: 'mcp', contact_id: contact, email_id: r.email.id, document_id: doc });
    });
  });

  it('refuses a contact it cannot email, and a document that is not theirs as if it were missing', async () => {
    const archived = await seedContact(db, { email: 'old@example.test', archived_at: new Date().toISOString() });
    const signer = await seedContact(db, { email: 'signer@example.test', status: 'esign_signer' });
    const silent = await seedContact(db, { email: null });
    await session(db, asServer, async (tx) => {
      expect((await preview(tx, randomUUID())).outcome).toBe('not_found');
      expect((await preview(tx, archived)).outcome).toBe('archived');
      expect((await preview(tx, signer)).outcome).toBe('system_status');
      expect((await preview(tx, silent)).outcome).toBe('no_email');
      expect(await preview(tx, contact, theirDoc)).toEqual(await preview(tx, contact, randomUUID()));
      expect((await preview(tx, contact, theirDoc)).outcome).toBe('document_not_found');
      expect(await audits(tx, 'mcp_preview_client_email')).toEqual([]);
    });
  });

  it('says when the address opted out of group email', async () => {
    await session(db, asServer, async (tx) => {
      await asSuper(tx);
      await tx.query(`INSERT INTO public.email_suppressions (address) VALUES ('ada@example.test')`);
      await tx.exec('SET LOCAL ROLE service_role');
      expect(await preview(tx)).toMatchObject({ outcome: 'ok', group_email_opt_out: true });
    });
  });
});

describe('the claim', () => {
  it('is given once, for that contact only', async () => {
    await session(db, asServer, async (tx) => {
      const { email } = await preview(tx);
      expect(await claim(tx, email.id, other)).toEqual({ outcome: 'not_found' });
      expect(await claim(tx, email.id)).toEqual({ outcome: 'claimed' });
      expect(await claim(tx, email.id)).toEqual({ outcome: 'already', status: 'attempting' });
      expect(await settle(tx, email.id, 'unknown')).toBe(true);
      expect(await settle(tx, email.id, 'sent')).toBe(false);
      expect(await claim(tx, email.id)).toEqual({ outcome: 'already', status: 'unknown' });
      expect(await audits(tx, 'mcp_send_client_email')).toHaveLength(1);
    });
  });

  it('refuses an expired preview, a changed address, an archived contact and a document that is gone', async () => {
    const cases: [string, string, string][] = [
      ['expired', `UPDATE public.client_emails SET expires_at = now() WHERE id = $1`, 'id'],
      ['changed', `UPDATE public.contacts SET email = 'new@example.test' WHERE id = $1`, 'contact'],
      ['archived', `UPDATE public.contacts SET archived_at = now() WHERE id = $1`, 'contact'],
      ['document_not_found', `DELETE FROM public.client_documents WHERE id = $1`, 'doc'],
      ['document_not_found', `UPDATE public.client_documents SET contact_id = '${other}' WHERE id = $1`, 'doc'],
    ];
    for (const [outcome, sql, what] of cases) {
      await session(db, asServer, async (tx) => {
        const { email } = await preview(tx, contact, doc);
        await asSuper(tx);
        await tx.query(sql, [what === 'id' ? email.id : what === 'doc' ? doc : contact]);
        await tx.exec('SET LOCAL ROLE service_role');
        expect(await claim(tx, email.id)).toEqual({ outcome });
        expect(await audits(tx, 'mcp_send_client_email')).toEqual([]);
      });
    }
  });

  it('allows three in 24 hours, counting unclear ones and not refused ones', async () => {
    await session(db, asServer, async (tx) => {
      for (const status of ['sent', 'failed', 'unknown', 'sent']) {
        const { email } = await preview(tx);
        expect((await claim(tx, email.id)).outcome).toBe('claimed');
        await settle(tx, email.id, status);
      }
      const { email } = await preview(tx);
      expect(await claim(tx, email.id)).toEqual({ outcome: 'limit' });
      const theirs = await preview(tx, other);
      expect((await claim(tx, theirs.email.id, other)).outcome).toBe('claimed');
      await asSuper(tx);
      await tx.query(`UPDATE public.client_emails SET attempted_at = now() - interval '25 hours' WHERE contact_id = $1 AND status = 'unknown'`, [contact]);
      await tx.exec('SET LOCAL ROLE service_role');
      expect((await claim(tx, email.id)).outcome).toBe('claimed');
    });
  });

  it('an email that names a document is never claimed without a link', async () => {
    await session(db, asServer, async (tx) => {
      const { email } = await preview(tx, contact, doc);
      expect(await tryIn(tx, `SELECT public.mcp_claim_client_email($1, $2, NULL, $3, NULL, NULL)`, [email.id, contact, OWNER_ID])).toContain('token_hash');
    });
  });
});

describe('the download link', () => {
  const linked = async (tx: Tx) => {
    const { email } = await preview(tx, contact, doc);
    await claim(tx, email.id);
    return email.id;
  };

  it('looking never uses it up; using it works once, with its audit row', async () => {
    await session(db, asServer, async (tx) => {
      await linked(tx);
      for (let i = 0; i < 3; i++) expect(await lookup(tx)).toMatchObject({ state: 'ready', filename: 'Agreement.pdf' });
      expect(await use(tx)).toBe(true);
      expect(await use(tx)).toBe(false);
      expect(await lookup(tx)).toEqual({ state: 'used' });
      const rows = await audits(tx, 'document_link_used');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ user_id: SYSTEM_ID, details: { source: 'public', contact_id: contact, document_id: doc } });
      expect(JSON.stringify(rows)).not.toContain(HASH);
    });
  });

  it('an unknown, expired or unsent link opens nothing', async () => {
    await session(db, asServer, async (tx) => {
      expect(await lookup(tx, 'cd'.repeat(32))).toEqual({ state: 'invalid' });
      const id = await linked(tx);
      await settle(tx, id, 'failed');
      expect(await lookup(tx)).toEqual({ state: 'expired' });
      expect(await use(tx)).toBe(false);
    });
  });

  it('a document moved to another contact is not opened', async () => {
    await session(db, asServer, async (tx) => {
      await linked(tx);
      await asSuper(tx);
      await tx.query(`UPDATE public.client_documents SET contact_id = $1 WHERE id = $2`, [other, doc]);
      await tx.exec('SET LOCAL ROLE service_role');
      expect(await lookup(tx)).toEqual({ state: 'invalid' });
    });
  });
});

// @vitest-environment node
// 0022_client_emails: the preview is the row, the row is sent once, and a download link
// opens one document once.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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

// A text the assistant reads may be hostile, and confirmed_with_user is only a flag the
// model sets. So nothing it can send (an email, a request, a start link into the portal) goes
// to an address the assistant itself put on the contact until the owner has confirmed it in
// the CRM. Plain emails too: the model can paste what it read into the body.
describe('an address the assistant set', () => {
  const correct = async (tx: Tx, email: string, expected: string | null, id = contact) =>
    (await tx.query<{ r: R }>(`SELECT public.mcp_correct_contact_email($1, $2, $3, $4, NULL, NULL) AS r`, [id, email, expected, OWNER_ID])).rows[0].r;
  const marked = async (tx: Tx, id = contact) => {
    const { rows } = await tx.query<{ m: boolean }>(`SELECT email_unconfirmed_since IS NOT NULL AS m FROM public.contacts WHERE id = $1`, [id]);
    return rows[0].m;
  };
  /** Runs `fn` as another principal inside the same transaction, then returns to the server. */
  const become = async <T>(tx: Tx, who: Principal, fn: () => Promise<T>): Promise<T> => {
    await asSuper(tx);
    await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(who.claims ?? {})]);
    await tx.exec(`SET LOCAL ROLE ${who.role}`);
    const out = await fn();
    await asSuper(tx);
    await tx.query(`SELECT set_config('request.jwt.claims', '', true)`);
    await tx.exec('SET LOCAL ROLE service_role');
    return out;
  };
  const confirm = async (tx: Tx, email: string, id = contact) =>
    (await tx.query<{ r: boolean }>(`SELECT public.confirm_contact_email($1, $2) AS r`, [id, email])).rows[0].r;
  // The contact here has no portal account: the connector may not correct one that has.
  let mine: string;
  let myDoc: string;
  beforeAll(async () => {
    mine = await seedContact(db, { first_name: 'Mine', email: 'mine@example.test' });
    myDoc = await seedDocument(mine);
  });

  it('existing contacts, the owner\'s own and a lead\'s start unmarked', async () => {
    await session(db, asServer, async (tx) => {
      expect(await marked(tx, mine)).toBe(false);
      await become(tx, asOwner, () => tx.query(`INSERT INTO public.contacts (first_name, email, source) VALUES ('New', 'new-lead@example.test', 'other')`));
      expect((await tx.query(`SELECT 1 FROM public.contacts WHERE email_unconfirmed_since IS NOT NULL`)).rows).toEqual([]);
    });
  });

  const rowMark = async (tx: Tx, email: string, id = mine) =>
    (await tx.query<{ r: boolean }>(`SELECT NOT public.contact_address_vouched($1, $2) AS r`, [id, email])).rows[0].r;

  it('a lead form\'s address is marked, and nothing the connector prepares goes there', async () => {
    await session(db, asServer, async (tx) => {
      const { rows } = await tx.query<{ r: { contact_id: string } }>(
        `SELECT public.lead_intake_record('d-1', 'Lead', 'X', 'form@example.test', NULL, NULL, 'note') AS r`);
      const id = rows[0].r.contact_id;
      expect(await marked(tx, id)).toBe(true);
      expect(await rowMark(tx, 'form@example.test', id)).toBe(true);
      expect(await preview(tx, id, null)).toEqual({ outcome: 'address_unconfirmed' });
      expect(await become(tx, asOwner, () => confirm(tx, 'form@example.test', id))).toBe(true);
      expect(await rowMark(tx, 'form@example.test', id)).toBe(false);
    });
  });

  it('the mark stays on the address when the owner goes back to the old one, and no invitation goes to it', async () => {
    await session(db, asServer, async (tx) => {
      const invite = async (email: string) => {
        await tx.exec('SAVEPOINT i');
        const out = await tx.query(`SELECT public.create_portal_invitation($1, $2, $3, now() + interval '7 days', NULL)`, [mine, email, `h-${email}`])
          .then(() => 'ok', (e: Error) => e.message);
        await tx.exec('ROLLBACK TO SAVEPOINT i');
        return out;
      };
      await correct(tx, 'attacker@example.test', 'mine@example.test', mine);
      expect(await invite('attacker@example.test')).toBe('portal_invite_address_unconfirmed');
      expect(await invite('mine@example.test')).toBe('ok');
      const makeDefault = (email: string) => become(tx, asOwner, () => tx.query(
        `SELECT public.contact_emails_set_default(e.id, e.contact_id, e.kind) FROM public.contact_emails e WHERE contact_id = $1 AND email = $2`, [mine, email]));
      await makeDefault('mine@example.test');
      expect(await marked(tx, mine)).toBe(false);
      expect(await rowMark(tx, 'attacker@example.test')).toBe(true);
      expect(await invite('Attacker@example.test ')).toBe('portal_invite_address_unconfirmed');
      // No server session clears it; the owner choosing it does.
      await tx.query(`UPDATE public.contact_emails SET unconfirmed_since = NULL WHERE contact_id = $1`, [mine]);
      expect(await rowMark(tx, 'attacker@example.test')).toBe(true);
      await makeDefault('attacker@example.test');
      expect(await invite('attacker@example.test')).toBe('ok');
    });
  });

  it('the upgrade marks the leads already here and carries marks set before it to the address list', async () => {
    const sql = readFileSync('supabase/migrations/0027_unconfirmed_addresses.sql', 'utf8');
    const upgrade = sql.slice(sql.indexOf('-- Leads already here.'));
    await session(db, asServer, async (tx) => {
      await asSuper(tx);
      // As an install stands that has the contact's marks and not yet the list's.
      await tx.exec('ALTER TABLE public.contacts DISABLE TRIGGER trg_contacts_sync_to_marks');
      await tx.query(`UPDATE public.contacts SET email_unconfirmed_since = now(), spouse_email = 'Early@example.test', spouse_email_unconfirmed_since = now() WHERE id = $1`, [mine]);
      await tx.exec('ALTER TABLE public.contacts ENABLE TRIGGER trg_contacts_sync_to_marks');
      const lead = (await tx.query<{ id: string }>(
        `INSERT INTO public.contacts (first_name, email, source) VALUES ('Old', 'old-lead@example.test', 'lead_intake') RETURNING id`)).rows[0].id;
      expect([await rowMark(tx, 'mine@example.test'), await rowMark(tx, 'early@example.test'), await rowMark(tx, 'old-lead@example.test', lead)]).toEqual([false, false, false]);
      // From 1.0: one the assistant set and the owner replaced, one it tried and was refused.
      const old = async (name: string, action: string, details: object) => {
        const id = (await tx.query<{ id: string }>(`INSERT INTO public.contacts (first_name, email, spouse_email) VALUES ($1, $1 || '@planted.test', $1 || '@spouse.test') RETURNING id`, [name])).rows[0].id;
        await tx.query(`UPDATE public.contacts SET email = $2 WHERE id = $1`, [id, `${name}@right.test`]);
        await tx.query(`INSERT INTO public.audit_logs (user_id, action, details) VALUES ($1, $2, $3)`, [OWNER_ID, action, JSON.stringify({ source: 'mcp', contact_id: id, ...details })]);
        return async () => [await rowMark(tx, `${name}@planted.test`, id), await rowMark(tx, `${name}@right.test`, id), await rowMark(tx, `${name}@spouse.test`, id)];
      };
      const corrected = await old('corrected', 'mcp_correct_contact_email', { had_previous: true });
      const refused = await old('refused', 'mcp_correct_contact_email', { outcome: 'stale' });
      const created = await old('created', 'mcp_create_contact', { fields: ['email', 'first_name'] });
      const spouse = await old('spouse', 'mcp_update_contact', { fields: ['spouse_email'], outcome: 'updated' });
      const phone = await old('phone', 'mcp_update_contact', { fields: ['phone'], outcome: 'updated' });
      // Open invitations: to a lead the owner invited, to a planted address, and to one the owner set.
      const invited = async (name: string, source: string, planted: boolean) => {
        const id = (await tx.query<{ id: string }>(`INSERT INTO public.contacts (first_name, email, source) VALUES ($1, $1 || '@invited.test', $2) RETURNING id`, [name, source])).rows[0].id;
        if (planted) await tx.query(`INSERT INTO public.audit_logs (user_id, action, details) VALUES ($1, 'mcp_correct_contact_email', $2)`, [OWNER_ID, JSON.stringify({ contact_id: id, had_previous: true })]);
        await tx.query(`SELECT public.create_portal_invitation($1, $2, $3, now() + interval '7 days', NULL)`, [id, `${name}@invited.test`, `h-${name}`]);
        return async () => (await tx.query<{ status: string }>(`SELECT status FROM public.portal_invitations WHERE contact_id = $1`, [id])).rows[0].status;
      };
      const [aLead, aPlanted, anOwn] = [await invited('lead', 'lead_intake', false), await invited('planted', 'other', true), await invited('own', 'other', false)];
      // Inviting the spouse says nothing about the address the form gave.
      const half = (await tx.query<{ id: string }>(
        `INSERT INTO public.contacts (first_name, email, spouse_email, source) VALUES ('Half', 'half@example.test', 'half-spouse@example.test', 'lead_intake') RETURNING id`)).rows[0].id;
      await tx.query(`SELECT public.create_portal_invitation($1, 'half-spouse@example.test', 'h-half', now() + interval '7 days', NULL)`, [half]);
      // Nor does an account no invitation opened: a start link did.
      const linked = (await tx.query<{ id: string }>(`INSERT INTO public.contacts (first_name, email, source) VALUES ('Linked', 'linked@example.test', 'lead_intake') RETURNING id`)).rows[0].id;
      await tx.query(`INSERT INTO public.client_portal_accounts (contact_id, status, role, invited_email) VALUES ($1, 'invited', 'primary', 'linked@example.test')`, [linked]);
      // Nor does an invitation the owner took back.
      const taken = (await tx.query<{ id: string }>(`INSERT INTO public.contacts (first_name, email, source) VALUES ('Taken', 'taken@example.test', 'lead_intake') RETURNING id`)).rows[0].id;
      await tx.query(`SELECT public.create_portal_invitation($1, 'taken@example.test', 'h-taken', now() + interval '7 days', NULL)`, [taken]);
      await tx.query(`UPDATE public.client_portal_accounts SET status = 'deactivated' WHERE contact_id = $1`, [taken]);
      await tx.exec(upgrade);
      expect(await rowMark(tx, 'taken@example.test', taken)).toBe(true);
      expect(await rowMark(tx, 'linked@example.test', linked)).toBe(true);
      expect([await rowMark(tx, 'half@example.test', half), await rowMark(tx, 'half-spouse@example.test', half)]).toEqual([true, false]);
      expect([await aLead(), await aPlanted(), await anOwn()]).toEqual(['pending', 'revoked', 'pending']);
      expect([await corrected(), await refused(), await created(), await spouse(), await phone()]).toEqual([
        [true, true, false], [false, false, false], [true, true, false], [false, false, true], [false, false, false]]);
      expect([await rowMark(tx, 'mine@example.test'), await rowMark(tx, 'early@example.test'), await rowMark(tx, 'old-lead@example.test', lead)]).toEqual([true, true, true]);
    });
  });

  it('a spouse address the assistant set gets no invitation, first or repeated', async () => {
    await session(db, asServer, async (tx) => {
      await tx.query(`SELECT public.mcp_update_contact($1, '{"spouse_email":"sp@example.test"}'::jsonb, $2, NULL, NULL)`, [mine, OWNER_ID]);
      expect(await rowMark(tx, 'sp@example.test')).toBe(true);
      await tx.query(`INSERT INTO public.client_portal_accounts (contact_id, status, role, invited_email, invited_at) VALUES ($1, 'invited', 'primary', 'sp@example.test', now())`, [mine]);
      await expect(tx.query(`SELECT * FROM public.reissue_portal_invitation(
        (SELECT id FROM public.client_portal_accounts WHERE contact_id = $1), 'h', now() + interval '1 day', NULL)`, [mine]))
        .rejects.toThrow('portal_invite_address_unconfirmed');
    });
  });

  it('correct, then preview: refused, with a document or without', async () => {
    await session(db, asServer, async (tx) => {
      expect((await correct(tx, 'attacker@example.test', 'mine@example.test', mine)).outcome).toBe('updated');
      expect(await marked(tx, mine)).toBe(true);
      expect(await preview(tx, mine, myDoc)).toEqual({ outcome: 'address_unconfirmed' });
      expect(await preview(tx, mine)).toEqual({ outcome: 'address_unconfirmed' });
    });
  });

  it('preview, then correct, then claim: refused, also when the old address is put back', async () => {
    await session(db, asServer, async (tx) => {
      const { email } = await preview(tx, mine, myDoc);
      const plain = (await preview(tx, mine)).email;
      await correct(tx, 'attacker@example.test', 'mine@example.test', mine);
      expect(await claim(tx, email.id, mine)).toEqual({ outcome: 'address_unconfirmed' });
      expect(await claim(tx, plain.id, mine, null)).toEqual({ outcome: 'address_unconfirmed' });
      await correct(tx, 'mine@example.test', 'attacker@example.test', mine);
      expect(await marked(tx, mine)).toBe(true);
      expect(await claim(tx, email.id, mine)).toEqual({ outcome: 'address_unconfirmed' });
      expect(await preview(tx, mine, myDoc)).toEqual({ outcome: 'address_unconfirmed' });
    });
  });

  it('a contact the assistant created with an address is marked; one with only a phone is not', async () => {
    await session(db, asServer, async (tx) => {
      const create = async (patch: object) =>
        (await tx.query<{ r: { id: string } }>(`SELECT public.mcp_create_contact($1, $2, NULL, NULL) AS r`, [JSON.stringify(patch), OWNER_ID])).rows[0].r.id;
      const id = await create({ email: 'made@example.test' });
      expect(await marked(tx, id)).toBe(true);
      expect(await marked(tx, await create({ phone: '555-0100' }))).toBe(false);
      await asSuper(tx);
      await tx.query(`UPDATE public.client_documents SET contact_id = $1 WHERE id = $2`, [id, myDoc]);
      await tx.exec('SET LOCAL ROLE service_role');
      expect(await preview(tx, id, myDoc)).toEqual({ outcome: 'address_unconfirmed' });
    });
  });

  it('no server write clears the mark, and the same address again does not set it', async () => {
    await session(db, asServer, async (tx) => {
      await correct(tx, 'MINE@example.test', 'mine@example.test', mine);
      expect(await marked(tx, mine)).toBe(false);
      await correct(tx, 'attacker@example.test', 'mine@example.test', mine);
      await tx.query(`UPDATE public.contacts SET email_unconfirmed_since = NULL WHERE id = $1`, [mine]);
      await tx.query(`UPDATE public.contacts SET email = 'third@example.test' WHERE id = $1`, [mine]);
      await tx.query(`SELECT public.mcp_update_contact($1, '{"spouse_email":"s@example.test","phone":"555-0100"}', $2, NULL, NULL)`, [mine, OWNER_ID]);
      expect(await marked(tx, mine)).toBe(true);
      expect(await tryIn(tx, `SELECT public.confirm_contact_email($1, 'third@example.test')`, [mine])).toContain('permission denied');
    });
  });

  it('the owner confirms the address they see, once, on the record; then a document may go', async () => {
    await session(db, asServer, async (tx) => {
      await correct(tx, 'right@example.test', 'mine@example.test', mine);
      // The screen still showed the old address: that is not a confirmation of the new one.
      expect(await become(tx, asOwner, () => confirm(tx, 'mine@example.test', mine))).toBe(false);
      expect(await marked(tx, mine)).toBe(true);
      expect(await become(tx, asOwner, () => confirm(tx, 'right@example.test', mine))).toBe(true);
      expect(await marked(tx, mine)).toBe(false);
      expect(await become(tx, asOwner, () => confirm(tx, 'right@example.test', mine))).toBe(false);
      const rows = await audits(tx, 'contact_email_confirmed');
      expect(rows).toEqual([{ user_id: OWNER_ID, details: { source: 'crm', contact_id: mine } }]);
      const ok = await preview(tx, mine, myDoc);
      expect(ok).toMatchObject({ outcome: 'ok', email: { recipient: 'right@example.test' } });
      expect((await claim(tx, ok.email.id, mine)).outcome).toBe('claimed');
    });
  });

  it('the owner changing the address clears it, by the record or the address list; saving another field does not', async () => {
    for (const sql of [
      `UPDATE public.contacts SET email = 'owner-typed@example.test' WHERE id = $1`,
      `UPDATE public.contact_emails SET email = 'owner-typed@example.test' WHERE contact_id = $1 AND is_default`,
      `SELECT public.contact_emails_set_default((SELECT id FROM public.contact_emails WHERE contact_id = $1 AND email = 'mine@example.test'), $1, 'primary')`,
    ]) {
      await session(db, asServer, async (tx) => {
        await correct(tx, 'attacker@example.test', 'mine@example.test', mine);
        await become(tx, asOwner, () => tx.query(`UPDATE public.contacts SET phone = '555-0111', email = email WHERE id = $1`, [mine]));
        expect(await marked(tx, mine)).toBe(true);
        await become(tx, asOwner, () => tx.query(sql, [mine]));
        expect([sql, await marked(tx, mine)]).toEqual([sql, false]);
      });
    }
  });

  it('a portal client can neither see nor clear it, and the owner cannot write it by hand', async () => {
    await db.query(`UPDATE public.contacts SET email_unconfirmed_since = now() WHERE id = $1`, [contact]);
    expect(await as(db, client, `SELECT email_unconfirmed_since FROM public.contacts`)).toEqual([]);
    const [own] = await as(db, client, `SELECT * FROM public.get_my_contact()`);
    expect(Object.keys(own as object)).not.toContain('email_unconfirmed_since');
    await expectDenied(as(db, client, `SELECT public.confirm_contact_email($1, 'Ada@example.test')`, [contact]));
    await expectDenied(as(db, asAnon, `SELECT public.confirm_contact_email($1, 'Ada@example.test')`, [contact]));
    for (const who of [client, asOwner]) {
      await expectDenied(as(db, who, `UPDATE public.contacts SET email_unconfirmed_since = NULL WHERE id = $1`, [contact]));
    }
    await as(db, client, `UPDATE public.contacts SET email = 'x@example.test' WHERE id = $1`, [contact]);
    const { rows } = await db.query<{ m: boolean; email: string }>(`SELECT email_unconfirmed_since IS NOT NULL AS m, email FROM public.contacts WHERE id = $1`, [contact]);
    expect(rows).toEqual([{ m: true, email: 'Ada@example.test' }]);
  });

  it('every connector function that can write a contact\'s address sets the mark', async () => {
    const { rows } = await db.query<{ fn: string; marks: boolean }>(
      `SELECT p.proname AS fn, p.prosrc ~ 'email_unconfirmed_since' AS marks FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'mcp\\_%'
          AND (p.prosrc ~* 'INSERT\\s+INTO\\s+public\\.contacts\\M' OR p.prosrc ~* '(SET|,)\\s*email\\s*=' OR p.prosrc ~* '(INTO|UPDATE)\\s+public\\.contact_emails')
        ORDER BY 1`);
    expect(rows).toEqual([{ fn: 'mcp_correct_contact_email', marks: true }, { fn: 'mcp_create_contact', marks: true }]);
  });

  it('the claim locks the contact before it reads the mark, so no correction lands in between', async () => {
    const { rows } = await db.query<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'mcp_claim_client_email'`);
    const lock = rows[0].src.search(/FROM public\.contacts c WHERE c\.id = p_contact_id FOR SHARE/);
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(rows[0].src.indexOf('client_email_refusal'));
  });

  describe('requests and start links', () => {
    const HASH2 = 'ef'.repeat(32);
    const LATER = `now() + interval '14 days'`;
    /** A draft request of a contact, as the server. */
    const draft = async (tx: Tx, id: string) =>
      (await tx.query<{ id: string }>(`INSERT INTO public.needs_lists (contact_id, title) VALUES ($1, 'Files') RETURNING id`, [id])).rows[0].id;
    const issue = (list: string, id: string, email: string): [string, unknown[]] =>
      [`SELECT public.needs_issue_start_link($1, $2, $3, '${HASH2}', ${LATER}, NULL) AS r`, [list, id, email]];
    const word = async (tx: Tx, sql: string, params: unknown[]) => (await tx.query<{ r: unknown }>(sql, params)).rows[0].r;

    it('correct, then send: no link, nothing published, no reminder; after the owner confirms, all of it', async () => {
      await session(db, asServer, async (tx) => {
        const list = await draft(tx, mine);
        await correct(tx, 'new@example.test', 'mine@example.test', mine);
        expect(await tryIn(tx, ...issue(list, mine, 'new@example.test'))).toBe('address_unconfirmed');
        expect((await tx.query(`SELECT 1 FROM public.pending_signup_requests WHERE contact_id = $1`, [mine])).rows).toEqual([]);
        const send = `SELECT public.needs_send_list($1, (SELECT content_version FROM public.needs_lists WHERE id = $1), $2, $3) AS r`;
        expect(await word(tx, send, [list, mine, 'new@example.test'])).toBe('address_unconfirmed');
        expect(await word(tx, `SELECT public.needs_recipient_current($1, $2, $3) AS r`, [list, mine, 'new@example.test'])).toBe('address_unconfirmed');
        await become(tx, asOwner, () => confirm(tx, 'new@example.test', mine));
        expect(await tryIn(tx, ...issue(list, mine, 'new@example.test'))).toBeNull();
        expect(await word(tx, send, [list, mine, 'new@example.test'])).toBe('sent');
      });
    });

    it('a link already issued is refused at every step of its redemption while the address is marked', async () => {
      await session(db, asServer, async (tx) => {
        const list = await draft(tx, mine);
        const id = await word(tx, ...issue(list, mine, 'mine@example.test'));
        const claimId = '30000000-0000-4000-8000-000000000001';
        const revoked = () => word(tx, `SELECT access_revoked AS r FROM public.start_link_lookup('${HASH2}')`, []);
        const take = () => word(tx, `SELECT public.claim_start_link($1, $2) AS r`, [id, claimId]);
        const user = '30000000-0000-4000-8000-000000000002';
        const link = () => word(tx, `SELECT public.link_start_link($1, $2, $3) AS r`, [id, user, claimId]);
        await asSuper(tx);
        await tx.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'mine@example.test')`, [user]);
        await tx.exec('SET LOCAL ROLE service_role');
        const mark = () => tx.query(`UPDATE public.contacts SET email_unconfirmed_since = now() WHERE id = $1`, [mine]);

        expect(await revoked()).toBe(false);
        await mark();
        expect(await revoked()).toBe(true);
        expect(await take()).toBe(false);
        // Marked after the claim was taken: the last step still refuses, and opens no account.
        await become(tx, asOwner, () => confirm(tx, 'mine@example.test', mine));
        expect(await take()).toBe(true);
        await mark();
        expect(await link()).toBeNull();
        expect((await tx.query(`SELECT 1 FROM public.client_portal_accounts WHERE contact_id = $1`, [mine])).rows).toEqual([]);
        // The owner confirms the same address: the same link works.
        await become(tx, asOwner, () => confirm(tx, 'mine@example.test', mine));
        expect(await revoked()).toBe(false);
        expect(await link()).not.toBeNull();
      });
    });

    it('each address answers for its own request: a marked spouse never holds back the contact, nor the reverse', async () => {
      await session(db, asServer, async (tx) => {
        await tx.query(`UPDATE public.contacts SET spouse_email = 'spouse@example.test' WHERE id = $1`, [mine]);
        const own = await draft(tx, mine);
        const theirs = (await tx.query<{ id: string }>(
          `INSERT INTO public.needs_lists (contact_id, title, recipient) VALUES ($1, 'Files', 'spouse') RETURNING id`, [mine])).rows[0].id;
        const mark = (own_: boolean, spouse: boolean) => asSuper(tx).then(() => tx.query(
          `ALTER TABLE public.contacts DISABLE TRIGGER USER`)).then(() => tx.query(
          `UPDATE public.contacts SET email_unconfirmed_since = $2, spouse_email_unconfirmed_since = $3 WHERE id = $1`,
          [mine, own_ ? '2026-10-01' : null, spouse ? '2026-10-01' : null])).then(() => tx.exec(
          `ALTER TABLE public.contacts ENABLE TRIGGER USER; SET LOCAL ROLE service_role`));
        let n = 0;
        const link = (list: string, id: string, email: string): [string, unknown[]] =>
          [`SELECT public.needs_issue_start_link($1, $2, $3, $4, ${LATER}, NULL) AS r`, [list, id, email, String(++n).padStart(64, '0')]];
        const held = (list: string) => word(tx, `SELECT public.needs_recipient_unconfirmed($1) AS r`, [list]);
        const current = (list: string, email: string) => word(tx, `SELECT public.needs_recipient_current($1, $2, $3) AS r`, [list, mine, email]);
        for (const [a, b] of [[false, false], [true, false], [false, true], [true, true]]) {
          await mark(a, b);
          expect([a, b, await held(own), await held(theirs)]).toEqual([a, b, a, b]);
          expect(await current(own, 'mine@example.test')).toBe(a ? 'address_unconfirmed' : 'ok');
          expect(await current(theirs, 'spouse@example.test')).toBe(b ? 'address_unconfirmed' : 'ok');
          expect(await tryIn(tx, ...link(own, mine, 'mine@example.test'))).toBe(a ? 'address_unconfirmed' : null);
          expect(await tryIn(tx, ...link(theirs, mine, 'spouse@example.test'))).toBe(b ? 'address_unconfirmed' : null);
        }
        // A spouse's link already out: held by the spouse's mark at the claim, not by the contact's.
        await mark(false, false);
        const id = await word(tx, ...link(theirs, mine, 'spouse@example.test'));
        const take = () => word(tx, `SELECT public.claim_start_link($1, '30000000-0000-4000-8000-000000000003') AS r`, [id]);
        await mark(false, true);
        expect(await take()).toBe(false);
        await mark(true, false);
        expect(await take()).toBe(true);
      });
    });

    it('claim_start_link is 0005\'s plus the one check, and nothing else from 0019 is redefined here', () => {
      const file = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8');
      const body = (name: string, fn: string) => {
        const sql = file(name);
        const at = sql.search(new RegExp(`CREATE (OR REPLACE )?FUNCTION public\\.${fn}\\(`));
        return sql.slice(at, sql.indexOf('\n$$;', at)).replace('CREATE OR REPLACE', 'CREATE').split('\n');
      };
      const before = body('0005_requests.sql', 'claim_start_link');
      const after = body('0022_client_emails.sql', 'claim_start_link');
      expect(before.filter((l) => !after.includes(l))).toEqual([]);
      expect(after.filter((l) => !before.includes(l)).map((l) => l.trim())).toEqual(['AND NOT public.needs_recipient_unconfirmed(r.needs_list_id)']);
      const defined = (name: string) => [...file(name).matchAll(/^CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(/gm)].map((m) => m[1]);
      const from19 = new Set(defined('0019_requests.sql'));
      expect(defined('0022_client_emails.sql').filter((fn) => from19.has(fn))).toEqual(['needs_recipient_unconfirmed']);
    });
  });

  it('a link already sent stays with the email it went in: a later address cannot get it again', async () => {
    await session(db, asServer, async (tx) => {
      const { email } = await preview(tx, mine, myDoc);
      expect((await claim(tx, email.id, mine)).outcome).toBe('claimed');
      await settle(tx, email.id, 'sent');
      await correct(tx, 'attacker@example.test', 'mine@example.test', mine);
      expect(await claim(tx, email.id, mine, 'cd'.repeat(32))).toEqual({ outcome: 'already', status: 'sent' });
      const { rows } = await tx.query(`SELECT e.recipient, l.token_hash FROM public.client_emails e JOIN public.document_download_links l ON l.email_id = e.id WHERE e.id = $1`, [email.id]);
      expect(rows).toEqual([{ recipient: 'mine@example.test', token_hash: HASH }]);
      for (const col of ['token_hash', 'document_id', 'contact_id', 'email_id']) {
        expect(await tryIn(tx, `UPDATE public.document_download_links SET ${col} = ${col}`)).toContain('permission denied');
      }
      expect(await preview(tx, mine, myDoc)).toEqual({ outcome: 'address_unconfirmed' });
    });
  });
});

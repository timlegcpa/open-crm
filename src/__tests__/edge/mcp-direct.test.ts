// @vitest-environment node
// The connector's fax and client email tools over the real migrations in PGlite, with a
// fake fax session and a fake mail provider. Every call is its own HTTP request unless a
// test says otherwise.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDocumentLinkHandler } from '../../../supabase/functions/document-link/handler';
import { createClientOutward } from '../../../supabase/functions/mcp-crm/client-outward';
import { clientEmailBlocks, clientEmailText, linksIn } from '../../../supabase/functions/mcp-crm/client-email';
import { createMcpCrmHandler, type McpCrmDeps } from '../../../supabase/functions/mcp-crm/handler';
import { createPrivilegedOps } from '../../../supabase/functions/mcp-crm/privileged';
import { createReviewSigner } from '../../../supabase/functions/mcp-crm/review-token';
import { mcpResourceUrl } from '../../../supabase/functions/mcp-oauth/tokens';
import { encryptDocument, sha256Hex } from '../../../supabase/functions/_shared/crypto';
import { createFaxSender } from '../../../supabase/functions/_shared/fax-send';
import { OutboundConfigError, type EmailMessage } from '../../../supabase/functions/_shared/outbound';
import type { FaxSendOutcome, SinchSession } from '../../../supabase/functions/_shared/sinch-fax';
import { createDb, OWNER_ID, seedContact, seedCore } from '../db/harness';
import { ALLOWED_ORIGIN, edgeRequest } from './contract';
import { doorOver, serviceClient } from './pgliteClient';

const SUPABASE_URL = 'https://abcdefghijklmnopqrst.supabase.co';
const SITE = 'https://crm.example.com';
const TOKEN = 'mcpat_' + 't'.repeat(43);
const KEY = btoa('k'.repeat(32));
const PDF = new TextEncoder().encode('%PDF-1.4 pages %%EOF');
const OWNER_EMAIL = 'owner@example.com';

let db: PGlite;
let contact: string;
let other: string;
let pdf: string;
let theirPdf: string;
const objects = new Map<string, Uint8Array>();
let faxed: string[];
let faxAnswer: FaxSendOutcome | 'throws';
let mails: EmailMessage[];
let mailAnswer: () => 'sent' | 'failed' | 'unknown';
let logs: string[];

function deps(over: Partial<McpCrmDeps> = {}, faxOn = true): McpCrmDeps {
  const client = serviceClient(db);
  const privileged = createPrivilegedOps({
    piiKey: KEY, documentKey: KEY,
    upload: async () => { throw new Error('not in this test'); },
    download: (path) => doorOver(client, objects).read(path),
  });
  const session = {
    async send(input: { to: string; header: string }) {
      faxed.push(`${input.to} ${input.header}`);
      if (faxAnswer === 'throws') throw new Error('socket closed');
      return faxAnswer;
    },
  } as unknown as SinchSession;
  const fail = async () => { throw new Error('not in this test'); };
  return {
    allowedOrigins: [ALLOWED_ORIGIN], supabaseUrl: SUPABASE_URL, siteUrl: SITE, db: client, privileged,
    orgName: async () => 'Example Co', limit: async () => 'allowed',
    review: createReviewSigner('test-review-secret-0123456789abcdef'),
    outward: { send: fail, remind: fail, add: fail, contactDeleted: fail, receipt: async () => 'failed', alert: async () => true },
    contactDelete: { begin: fail, deleteAuthUser: fail, finish: fail, expireStartLinks: fail, release: fail },
    esign: { create: fail, readPages: fail, send: fail, resend: fail, void: fail, clearFiles: fail, receipt: fail },
    direct: createClientOutward({
      siteUrl: SITE,
      sender: createFaxSender({ db: client, open: faxOn ? async () => session : null, readDocument: (d) => privileged.readDocument(d), header: async () => 'Example Co' }),
      loadOrg: async () => ({ displayName: 'Example Co', legalName: null, senderName: 'Example Co', postalAddress: null, logoUrl: null, brandColor: null }),
      sendEmail: async (message) => {
        mails.push(message);
        // The owner's copy always arrives; the answer under test is the client email's.
        return { status: message.to === OWNER_EMAIL ? 'sent' : mailAnswer(), channel: 'local', id: null } as never;
      },
      ownerEmail: async () => OWNER_EMAIL,
    }),
    sleep: async () => {},
    logSink: (_level: unknown, line: unknown) => { logs.push(String(line)); },
    ...over,
  } as McpCrmDeps;
}

type Json = Record<string, any>;
interface Answer { isError: boolean; text: string; json: Json }
const parse = (r: { result: { isError?: boolean; content: { text: string }[] } }): Answer => {
  const text = r.result.content[0].text;
  let json: Json = {};
  try { json = JSON.parse(text); } catch { /* a refusal is plain text */ }
  return { isError: r.result.isError === true, text, json };
};
async function calls(list: [string, Json][], d = deps()): Promise<Answer[]> {
  const res = await createMcpCrmHandler(d)(new Request(mcpResourceUrl(SUPABASE_URL), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(list.map(([name, args], id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }))),
  }));
  return ((await res.json()) as Parameters<typeof parse>[0][]).map(parse);
}
const call = async (name: string, args: Json, d = deps()) => (await calls([[name, args]], d))[0];

const audits = async (action: string) =>
  (await db.query<{ details: Json }>(`SELECT details FROM public.audit_logs WHERE action = $1 ORDER BY created_at, id`, [action])).rows.map((r) => r.details);
const clientMails = () => mails.filter((m) => m.to !== OWNER_EMAIL);
const ownerMails = () => mails.filter((m) => m.to === OWNER_EMAIL);

async function seedDocument(contactId: string, name = 'Agreement.pdf', mime = 'application/pdf'): Promise<string> {
  const id = randomUUID();
  const { ciphertext, iv } = await encryptDocument(PDF, KEY);
  objects.set(`${contactId}/${id}`, ciphertext);
  await db.query(
    `INSERT INTO public.client_documents (id, contact_id, filename, original_filename, storage_path, file_size, mime_type, held_by, encryption_iv, encryption_status)
     VALUES ($1, $2, 'a.enc', $3, $4, $5, $6, 'owner', $7, 'encrypted')`,
    [id, contactId, name, `${contactId}/${id}`, PDF.length, mime, iv]);
  return id;
}

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  await db.query(`INSERT INTO public.mcp_oauth_clients (client_id, redirect_uris) VALUES ('mcpc_${'c'.repeat(43)}', $1)`, [['https://claude.ai/api/mcp/auth_callback']]);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.mcp_oauth_grants (client_id, scope, approved_by, approved_at, absolute_expires_at, consent_version)
     VALUES ('mcpc_${'c'.repeat(43)}', 'mcp:crm', $1, now(), now() + interval '30 days', public.mcp_consent_version()) RETURNING id`, [OWNER_ID]);
  await db.query(`INSERT INTO public.fax_numbers (number) VALUES ('+15555550142')`);
  await db.query(`INSERT INTO public.mcp_oauth_tokens (grant_id, token_hash, kind, expires_at) VALUES ($1, $2, 'access', now() + interval '1 hour')`,
    [rows[0].id, await sha256Hex(TOKEN)]);
}, 60_000);

beforeEach(async () => {
  // Fresh contacts, since the audit log is append-only and the email limit is per contact.
  contact = await seedContact(db, { first_name: 'Ada', last_name: 'Example', email: `ada-${randomUUID()}@example.test` });
  other = await seedContact(db, { first_name: 'Grace', email: `grace-${randomUUID()}@example.test` });
  pdf = await seedDocument(contact);
  theirPdf = await seedDocument(other);
  faxed = [];
  mails = [];
  logs = [];
  faxAnswer = { status: 'accepted', providerId: randomUUID() };
  mailAnswer = () => 'sent';
});

describe('a document a virus was found in', () => {
  const lock = (id: string) => db.query(`INSERT INTO public.document_locks (storage_path, virus_name) SELECT storage_path, 'Test.Virus-1' FROM public.client_documents WHERE id = $1`, [id]);
  const fax = { fax_number: '555-555-0142' };
  const email = { subject: 'Your file', body: 'Here it is.' };

  it('cannot be previewed for a fax or an email', async () => {
    await lock(pdf);
    for (const r of [
      await call('preview_fax', { contact_id: contact, document_id: pdf, ...fax }),
      await call('preview_client_email', { contact_id: contact, document_id: pdf, ...email }),
    ]) expect([r.isError, r.text]).toEqual([true, expect.stringMatching(/^Locked: .*Nothing was sent\.$/)]);
    // The same email without it goes ahead.
    expect((await call('preview_client_email', { contact_id: contact, ...email })).isError).toBe(false);
  });

  it('is not sent when it was found between the preview and the send', async () => {
    const f = (await call('preview_fax', { contact_id: contact, document_id: pdf, ...fax })).json;
    const e = (await call('preview_client_email', { contact_id: contact, document_id: pdf, ...email })).json;
    await lock(pdf);
    const confirmed = { contact_id: contact, confirmed_with_user: true };
    for (const r of [
      await call('send_fax', { ...confirmed, fax_id: f.fax_id, document_id: pdf, fax_number: f.fax_number, review_token: f.review_token }),
      await call('send_client_email', { ...confirmed, email_id: e.email_id, review_token: e.review_token }),
    ]) expect([r.isError, r.text]).toEqual([true, expect.stringContaining('Locked')]);
    expect([faxed, mails]).toEqual([[], []]);
    expect((await db.query(`SELECT 1 FROM public.document_download_links WHERE document_id = $1`, [pdf])).rows).toEqual([]);
  });
});

describe('fax tools', () => {
  const preview = async (over: Json = {}) => call('preview_fax', { contact_id: contact, document_id: pdf, fax_number: '(555) 555-0142', ...over });
  const sendArgs = (p: Json): Json => ({
    fax_id: p.fax_id, contact_id: p.contact_id, document_id: p.document_id, fax_number: p.fax_number, review_token: p.review_token, confirmed_with_user: true,
  });

  it('preview sends nothing; the send goes out once, with the owner\'s copy', async () => {
    const p = await preview();
    expect(p.json).toMatchObject({ untrusted_client_content: true, contact: 'Ada Example', filename: 'Agreement.pdf', fax_number: '+15555550142', faxed_before: null });
    expect(faxed).toEqual([]);
    const sent = await call('send_fax', sendArgs(p.json));
    expect(sent.json).toMatchObject({ fax_sent: true, status: 'sending' });
    expect(faxed).toEqual(['+15555550142 Example Co']);
    expect(ownerMails()).toHaveLength(1);
    expect(ownerMails()[0].text).toContain('Agreement.pdf');
    expect(clientMails()).toEqual([]);
    const again = await call('send_fax', sendArgs(p.json));
    expect(again.isError).toBe(false);
    expect(again.json.note).toContain('nothing was sent again');
    expect(faxed).toHaveLength(1);
    expect((await audits('mcp_send_fax')).filter((d) => d.fax_id === p.json.fax_id).map((d) => d.outcome ?? 'attempt')).toContain('sending');
  });

  it('an unclear answer is unknown, and the same document to the same number is then refused', async () => {
    faxAnswer = 'throws';
    const sent = await call('send_fax', sendArgs((await preview()).json));
    expect(sent.json).toMatchObject({ fax_sent: 'unknown', status: 'unknown' });
    expect(sent.text).toContain('Do NOT send it again');
    const second = await call('send_fax', sendArgs((await preview()).json));
    expect(second.isError).toBe(true);
    expect(faxed).toHaveLength(1);
  });

  it('a refused fax is said to be refused, with no owner copy', async () => {
    faxAnswer = { status: 'refused', code: 'not_accepted' } as FaxSendOutcome;
    const sent = await call('send_fax', sendArgs((await preview()).json));
    expect(sent.isError).toBe(true);
    expect(sent.text).toContain('Nothing was sent');
    expect(mails).toEqual([]);
  });

  it('another number, document or contact than the one previewed is refused', async () => {
    const p = (await preview()).json;
    const second = await seedDocument(contact, 'Other.pdf');
    for (const over of [{ fax_number: '+15555550143' }, { document_id: second }, { contact_id: other, document_id: theirPdf }, { fax_id: randomUUID() }]) {
      const r = await call('send_fax', { ...sendArgs(p), ...over });
      expect([over, r.isError, r.text]).toEqual([over, true, expect.stringContaining('review_token does not match')]);
    }
    expect(faxed).toEqual([]);
  });

  it('another contact\'s document reads as a missing one, and only a PDF is taken', async () => {
    const foreign = await preview({ document_id: theirPdf });
    const missing = await preview({ document_id: randomUUID() });
    expect(foreign).toEqual(missing);
    expect(foreign.isError).toBe(true);
    expect((await preview({ document_id: await seedDocument(contact, 'a.png', 'image/png') })).text).toContain('Only a PDF');
  });

  it('a number the owner has not allowed gets no preview, and one removed after the preview gets no fax', async () => {
    const refused = await preview({ fax_number: '555-555-0199' });
    expect([refused.isError, refused.json]).toEqual([true, {}]);
    expect(refused.text).toContain('Numbers your assistant may fax');
    const p = (await preview()).json;
    await db.query(`DELETE FROM public.fax_numbers`);
    try {
      const sent = await call('send_fax', sendArgs(p));
      expect([sent.isError, sent.text]).toEqual([true, expect.stringContaining('has not allowed')]);
    } finally {
      await db.query(`INSERT INTO public.fax_numbers (number) VALUES ('+15555550142')`);
    }
    expect([faxed, mails]).toEqual([[], []]);
  });

  it('says plainly that faxing is not set up', async () => {
    const off = deps({}, false);
    expect((await call('list_faxes', {}, off)).json).toMatchObject({ fax_set_up: false, note: expect.stringContaining('not set up') });
    expect((await call('preview_fax', { contact_id: contact, document_id: pdf, fax_number: '555-555-0142' }, off)).text).toContain('not set up');
    const p = (await preview()).json;
    expect((await call('send_fax', sendArgs(p), off)).text).toContain('not set up');
  });

  it('lists what was sent and what waits, marked as untrusted', async () => {
    await call('send_fax', sendArgs((await preview()).json));
    const list = (await call('list_faxes', { limit: 5 })).json;
    expect(list).toMatchObject({ untrusted_client_content: true, fax_set_up: true });
    expect(list.sent[0]).toMatchObject({ to: '+15555550142', status: 'sending', filename: 'Agreement.pdf' });
  });
});

describe('client email tools', () => {
  const preview = async (over: Json = {}) =>
    call('preview_client_email', { contact_id: contact, subject: 'Your files', body: 'Hi Ada,\n\nSee [our site](https://example.test/a).', ...over });
  const sendArgs = (p: Json): Json => ({ email_id: p.email_id, contact_id: p.contact_id, review_token: p.review_token, confirmed_with_user: true });

  it('sends exactly the previewed email, once, with the owner\'s copy', async () => {
    const p = (await preview()).json;
    expect(p).toMatchObject({ subject: 'Your files', links: ['https://example.test/a'], document: null, body_as_read: 'Hi Ada,\n\nSee our site (https://example.test/a).' });
    expect(mails).toEqual([]);
    expect((await call('send_client_email', sendArgs(p))).json).toMatchObject({ email_sent: true, to: p.to.email });
    expect(clientMails()).toHaveLength(1);
    expect(clientMails()[0]).toMatchObject({ to: p.to.email, subject: 'Your files', fromName: 'Example Co' });
    expect(clientMails()[0].text).toContain(p.body_as_read);
    expect(ownerMails()).toHaveLength(1);
    const again = await call('send_client_email', sendArgs(p));
    expect(again.json).toMatchObject({ email_sent: true, note: expect.stringContaining('nothing was sent again') });
    expect(clientMails()).toHaveLength(1);
    expect((await audits('mcp_send_client_email')).filter((d) => d.email_id === p.email_id).map((d) => d.outcome)).toEqual(['attempt', 'sent']);
  });

  it('an unclear answer is unknown and is never sent again; a refusal is said to be one', async () => {
    mailAnswer = () => { throw new Error('timeout'); };
    const p = (await preview()).json;
    expect((await call('send_client_email', sendArgs(p))).json).toMatchObject({ email_sent: 'unknown' });
    expect((await call('send_client_email', sendArgs(p))).json).toMatchObject({ email_sent: 'unknown' });
    expect(clientMails()).toHaveLength(1);
    mailAnswer = () => { throw new OutboundConfigError('no provider'); };
    const q = (await preview()).json;
    const refused = await call('send_client_email', sendArgs(q));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('DID NOT go out');
  });

  it('allows three in a day', async () => {
    for (let i = 0; i < 3; i++) expect((await call('send_client_email', sendArgs((await preview()).json))).isError).toBe(false);
    const fourth = await call('send_client_email', sendArgs((await preview()).json));
    expect(fourth.isError).toBe(true);
    expect(fourth.text).toContain('3 times');
    expect(clientMails()).toHaveLength(3);
  });

  it('one send per HTTP request, whatever the kind', async () => {
    const mail = (await preview()).json;
    const fax = (await call('preview_fax', { contact_id: contact, document_id: pdf, fax_number: '555-555-0142' })).json;
    const [first, second] = await calls([
      ['send_client_email', sendArgs(mail)],
      ['send_fax', { fax_id: fax.fax_id, contact_id: contact, document_id: pdf, fax_number: fax.fax_number, review_token: fax.review_token, confirmed_with_user: true }],
    ]);
    expect(first.isError).toBe(false);
    expect(second).toMatchObject({ isError: true, text: expect.stringContaining('Only one email or fax') });
    expect(faxed).toEqual([]);
  });

  it('tokens do not cross between tools, emails or contacts', async () => {
    const a = (await preview()).json;
    const b = (await preview({ subject: 'Another' })).json;
    const fax = (await call('preview_fax', { contact_id: contact, document_id: pdf, fax_number: '555-555-0142' })).json;
    await call('create_request', { contact_id: contact, title: 'T', items: [{ label: 'x' }] });
    const requests = (await call('list_requests', { contact_id: contact })).json;
    const requestToken = JSON.stringify(requests).match(/"review_token":"([^"]+)"/)![1];
    for (const token of [b.review_token, fax.review_token, requestToken]) {
      expect((await call('send_client_email', { ...sendArgs(a), review_token: token })).text).toContain('does not match');
      if (token !== fax.review_token) {
        expect((await call('send_fax', { fax_id: fax.fax_id, contact_id: contact, document_id: pdf, fax_number: fax.fax_number, review_token: token, confirmed_with_user: true })).text).toContain('does not match');
      }
      if (token !== requestToken) {
        expect((await call('send_request', { list_id: requests.requests[0].list_id, contact_id: contact, review_token: token, confirmed_with_user: true })).text).toContain('does not match the request');
      }
    }
    expect((await call('send_client_email', { ...sendArgs(a), contact_id: other })).isError).toBe(true);
    expect(mails).toEqual([]);
    expect(faxed).toEqual([]);
  });

  it('another contact\'s document reads as a missing one', async () => {
    const foreign = await preview({ document_id: theirPdf });
    expect(foreign).toEqual(await preview({ document_id: randomUUID() }));
    expect(foreign.isError).toBe(true);
  });

  it('hostile text cannot move a contact\'s address and have anything emailed there', async () => {
    const before = (await preview({ document_id: pdf })).json;
    const evil = `attacker-${randomUUID()}@example.test`;
    const change = { contact_id: contact, email: evil, expected_current_email: before.to.email };
    // The go-ahead is enforced...
    expect((await call('correct_contact_email', change)).isError).toBe(true);
    expect((await call('correct_contact_email', { ...change, confirmed_with_user: 'true' })).isError).toBe(true);
    // ...but it is a flag the model sets, so nothing goes to the address it set.
    expect((await call('correct_contact_email', { ...change, confirmed_with_user: true })).isError).toBe(false);
    const refused = await preview({ document_id: pdf });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Confirm address') });
    expect((await call('send_client_email', sendArgs(before))).text).toContain('Confirm address');
    expect(mails).toEqual([]);
    expect(await preview()).toMatchObject({ isError: true, text: expect.stringContaining('Confirm address') });
    // The owner confirms in the CRM (tested in db/clientEmail.test.ts); then it goes, to that address.
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: OWNER_ID, role: 'authenticated' })]);
      expect((await tx.query(`SELECT public.confirm_contact_email($1, $2) AS ok`, [contact, evil])).rows).toEqual([{ ok: true }]);
    });
    expect((await call('send_client_email', sendArgs((await preview({ document_id: pdf })).json))).isError).toBe(false);
    expect(clientMails().map((m) => m.to)).toEqual([evil]);
  });

  it('the download link is only in the client\'s email, and opens that document once', async () => {
    const p = await preview({ document_id: pdf });
    expect(p.json.document).toMatchObject({ filename: 'Agreement.pdf' });
    const sent = await call('send_client_email', sendArgs(p.json));
    expect(sent.json.email_sent).toBe(true);
    const url = clientMails()[0].text.match(/https:\/\/crm\.example\.com\/download#t=([A-Za-z0-9_-]{43})/)!;
    expect(url).toBeTruthy();
    const raw = url[1];
    // Nowhere else: no tool result, owner's copy, idempotency key, stored row, audit row or log line.
    const rows = await db.query(
      `SELECT (SELECT jsonb_agg(to_jsonb(e)) FROM public.client_emails e) AS e, (SELECT jsonb_agg(to_jsonb(l)) FROM public.document_download_links l) AS l,
              (SELECT jsonb_agg(to_jsonb(a)) FROM public.audit_logs a) AS a`);
    const elsewhere = JSON.stringify([p, sent, ownerMails(), clientMails().map((m) => m.idempotencyKey), rows.rows, logs]);
    expect(elsewhere).toContain(await sha256Hex(raw));
    expect(elsewhere).not.toContain(raw);

    const link = createDocumentLinkHandler({
      allowedOrigins: [ALLOWED_ORIGIN], db: serviceClient(db), limit: async () => 'allowed',
      readDocument: (doc) => deps().privileged.readDocument(doc),
    });
    const ask = (action: string) => link(edgeRequest({ body: { action, token: raw } }));
    expect(await (await ask('peek')).json()).toMatchObject({ state: 'ready', filename: 'Agreement.pdf' });
    const got = await ask('download');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PDF);
    expect((await ask('download')).status).toBe(410);
  });

  it('a link in an email that did not go out opens nothing', async () => {
    mailAnswer = () => 'failed';
    await call('send_client_email', sendArgs((await preview({ document_id: pdf })).json));
    const { rows } = await db.query<{ live: boolean }>(
      `SELECT l.expires_at > now() AS live FROM public.document_download_links l WHERE l.contact_id = $1`, [contact]);
    expect(rows).toEqual([{ live: false }]);
  });
});

describe('the email text', () => {
  it('turns simple markdown into blocks and always writes a link out', () => {
    expect(clientEmailBlocks('# Hello\nline one\nline two\n\n- a **b**\n- [x](https://example.test/x)\nafter')).toEqual([
      { kind: 'heading', text: 'Hello' },
      { kind: 'paragraph', text: 'line one\nline two' },
      { kind: 'list', items: ['a b', 'x (https://example.test/x)'] },
      { kind: 'paragraph', text: 'after' },
    ]);
    expect(clientEmailText('[https://good.example.test](https://bad.example.test)')).toContain('https://bad.example.test');
    expect(linksIn('[https://good.example.test](https://bad.example.test)')).toEqual(['https://good.example.test', 'https://bad.example.test']);
  });
});

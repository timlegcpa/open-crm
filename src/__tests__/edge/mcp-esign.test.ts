// @vitest-environment node
// The connector's e-sign tools end to end: a PDF on a contact's file to a sent envelope,
// against the real migrations, the real esign-* code and the real PDF libraries. Only the
// mail provider and the buckets are fakes. Every person and address is fictional.
import * as pdfLib from 'pdf-lib';
import { PDFiumLibrary } from '@hyzyla/pdfium/inline';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doorOver } from './pgliteClient';
import type { SendResult } from '../../../supabase/functions/_shared/outbound';
import { decryptPiiSplit, encryptDocument, sha256Hex } from '../../../supabase/functions/_shared/crypto';
import type { EsignDb } from '../../../supabase/functions/esign-finalize-envelope/lib/db';
import { createEsignArm, type EsignArmDeps } from '../../../supabase/functions/mcp-crm/esign';
import { createPageReader } from '../../../supabase/functions/mcp-crm/esign-page';
import { lazyPdfTools, pageLibraries } from '../../../supabase/functions/mcp-crm/esign-page-libraries';
import { createMcpCrmHandler, type McpCrmDeps } from '../../../supabase/functions/mcp-crm/handler';
import { createPrivilegedOps } from '../../../supabase/functions/mcp-crm/privileged';
import { createReviewSigner } from '../../../supabase/functions/mcp-crm/review-token';
import { createSendEnvelopeHandler } from '../../../supabase/functions/esign-send-envelope/handler';
import { ALLOWED_ORIGIN, OWNER_ID } from './contract';
import { createWorld, landsBeforeFirst, MemoryStorage, OWNER_EMAIL, pdfTools, PII_KEY, seedContact, seedDraft, SITE_URL, SUPABASE_URL, type World } from './esign-world';

/** No tool here deletes a contact. */
const noDelete = async (): Promise<never> => { throw new Error('unexpected contact delete'); };

const TOKEN = 'mcpat_' + 't'.repeat(43);
const DOCUMENT_KEY = Buffer.from('document-key-for-tests-012345678').toString('base64');

let w: World;
let mail: SendResult;
/** Audit actions whose rows cannot be written. */
const auditDown = new Set<string>();

/** Two letter pages with labels, or whatever `pages` draws. */
async function form(pages = 2, draw?: (page: pdfLib.PDFPage, i: number) => void): Promise<Uint8Array> {
  const doc = await pdfLib.PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([612, 792]);
    if (draw) draw(page, i);
    else {
      page.drawText(`Agreement page ${i + 1}`, { x: 72, y: 720, size: 14 });
      page.drawText('Client signature', { x: 72, y: 200, size: 11 });
      page.drawText('Date', { x: 420, y: 200, size: 11 });
      page.drawText('Second signature', { x: 72, y: 140, size: 11 });
    }
  }
  return await doc.save();
}

const files = new Map<string, Uint8Array>();
let seq = 0;

/** A document on a contact's file. */
async function fileDocument(contactId: string, bytes: Uint8Array, over: Record<string, unknown> = {}): Promise<string> {
  const path = `${contactId}/${++seq}.pdf`;
  files.set(path, bytes);
  const row: Record<string, unknown> = {
    contact_id: contactId, filename: `${seq}.pdf`, original_filename: 'agreement.pdf', storage_path: path,
    file_size: bytes.byteLength, mime_type: 'application/pdf', ...over,
  };
  const cols = Object.keys(row);
  const [r] = await w.q<{ id: string }>(
    `INSERT INTO public.client_documents (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row));
  return r.id;
}

function deps(over: { db?: EsignDb; arm?: Partial<EsignArmDeps>; toolDb?: McpCrmDeps['db'] } = {}): McpCrmDeps {
  const db = over.db ?? w.db;
  const toolDb: McpCrmDeps['db'] = over.toolDb ?? {
    rpc: async (fn, args) => {
      if (fn === 'mcp_audit_row' && auditDown.has(`${String(args?.p_action)}:${String((args?.p_details as { outcome?: string }).outcome)}`)) {
        return { data: null, error: { message: 'down', code: 'XX000' } };
      }
      return await w.db.rpc(fn, args);
    },
  };
  return {
    allowedOrigins: [ALLOWED_ORIGIN], supabaseUrl: SUPABASE_URL, siteUrl: SITE_URL, db: toolDb,
    privileged: createPrivilegedOps({
      piiKey: PII_KEY, documentKey: DOCUMENT_KEY,
      upload: async () => { throw new Error('unexpected upload'); },
      download: (path) => doorOver(w.db, files).read(path),
    }),
    orgName: async () => 'Acme',
    contactDelete: { begin: noDelete, deleteAuthUser: noDelete, finish: noDelete, expireStartLinks: noDelete, release: noDelete },
    limit: async () => 'allowed',
    review: createReviewSigner('test-review-secret-0123456789abcdef'),
    outward: {
      send: async () => { throw new Error('unexpected'); },
      remind: async () => { throw new Error('unexpected'); },
      receipt: async () => 'failed',
      add: async () => { throw new Error('unexpected'); }, contactDeleted: async () => { throw new Error('unexpected contactDeleted'); }, alert: async () => true,
    },
    direct: { faxConfigured: false, sendFax: async () => { throw new Error('unexpected sendFax'); }, compose: async () => { throw new Error('unexpected compose'); }, copy: async () => 'failed' },
    esign: createEsignArm({
      db, storage: w.storage, pdf: lazyPdfTools, pages: createPageReader(pageLibraries, () => {}), loadOrg: w.loadOrg,
      sendEmail: async (m) => {
        w.emails.push(m);
        return m.to === OWNER_EMAIL ? { status: 'sent', channel: 'local', id: null } : mail;
      },
      ownerEmail: async () => OWNER_EMAIL, siteUrl: SITE_URL, smsEnv: { production: false, twilioConfigured: false }, piiKey: PII_KEY,
      ...over.arm,
    }),
    sleep: async () => {},
    logSink: w.logSink,
  };
}

type Result = { isError: boolean; text: string; image: string | null; json: () => Record<string, any> };
const parse = (r: { content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean }): Result => ({
  isError: r.isError === true, text: r.content[0].text ?? '', image: r.content.find((c) => c.type === 'image')?.data ?? null,
  json: () => JSON.parse(r.content[0].text ?? ''),
});
async function batch(calls: Array<[string, Record<string, unknown>]>, d = deps()): Promise<Result[]> {
  const res = await createMcpCrmHandler(d)(new Request(`${SUPABASE_URL}/functions/v1/mcp-crm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(calls.map(([name, args], id) => ({ jsonrpc: '2.0', id: id + 1, method: 'tools/call', params: { name, arguments: args } }))),
  }));
  const out = (await res.json()) as Array<{ result?: Parameters<typeof parse>[0]; error?: unknown }>;
  return out.map((r) => {
    if (!r.result) throw new Error(`rpc error: ${JSON.stringify(r.error)} ${w.logs.slice(-3).join('\n')}`);
    return parse(r.result);
  });
}
const call = async (name: string, args: Record<string, unknown>, d = deps()) => (await batch([[name, args]], d))[0];

const audits = async (action: string) =>
  (await w.q<{ details: Record<string, unknown> }>(`SELECT details FROM public.audit_logs WHERE action = $1 ORDER BY created_at, id`, [action])).map((r) => r.details);
const envelopes = async (contactId: string) => await w.q<Record<string, any>>(`SELECT * FROM public.esign_envelopes WHERE primary_contact_id = $1`, [contactId]);

let people = 0;
/** A contact with a spouse, each at an address of their own. */
async function couple(over: Record<string, unknown> = {}) {
  const n = ++people;
  const email = `ada${n}@example.com`;
  const spouse = `bo${n}@example.com`;
  const contact = await seedContact(w, {
    first_name: 'Ada', last_name: 'Example', email, phone: '+1 (555) 555-0101',
    spouse_first_name: 'Bo', spouse_last_name: 'Sample', spouse_email: spouse, spouse_phone: '+1 555 555 0102', ...over,
  });
  return { contact, email, spouse };
}
type Ready = { contact: string; email: string; spouse: string; document: string; envelope: string };
const BOXES = [
  { page: 1, signer: 'contact', type: 'signature', label: 'Client signature' },
  { page: 1, signer: 'contact', type: 'date', label: 'Date' },
];
/** A draft made and placed through the tools. */
async function ready(over: Record<string, unknown> = {}, boxes: unknown[] = BOXES): Promise<Ready> {
  const c = await couple();
  const document = await fileDocument(c.contact, await form());
  const made = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Service agreement', ...over });
  expect(made.isError, made.text).toBe(false);
  const envelope = made.json().created.envelope_id as string;
  const placed = await call('place_esign_boxes', { envelope_id: envelope, contact_id: c.contact, boxes });
  expect(placed.isError, placed.text).toBe(false);
  return { ...c, document, envelope };
}
const review = async (r: Ready) => (await call('get_esign_envelope', { envelope_id: r.envelope, contact_id: r.contact })).json();
const go = async (r: Ready, extra: Record<string, unknown> = {}) => ({
  envelope_id: r.envelope, contact_id: r.contact, review_token: (await review(r)).review_token, confirmed_with_user: true, ...extra,
});
async function sentOne(over: Record<string, unknown> = {}, boxes?: unknown[]): Promise<Ready> {
  const r = await ready(over, boxes);
  const out = await call('send_esign_envelope', await go(r));
  expect(out.isError, out.text).toBe(false);
  w.emails.length = 0;
  return r;
}

beforeAll(async () => {
  w = await createWorld();
  await w.q(`INSERT INTO public.mcp_oauth_clients (client_id, redirect_uris) VALUES ($1, $2)`, [`mcpc_${'c'.repeat(43)}`, ['https://claude.ai/api/mcp/auth_callback']]);
  const [g] = await w.q<{ id: string }>(
    `INSERT INTO public.mcp_oauth_grants (client_id, scope, approved_by, approved_at, absolute_expires_at, consent_version)
     VALUES ($1, 'mcp:crm', $2, now(), now() + interval '30 days', public.mcp_consent_version()) RETURNING id`, [`mcpc_${'c'.repeat(43)}`, OWNER_ID]);
  await w.q(`INSERT INTO public.mcp_oauth_tokens (grant_id, token_hash, kind, expires_at) VALUES ($1, $2, 'access', now() + interval '1 hour')`, [g.id, await sha256Hex(TOKEN)]);
}, 60_000);

beforeEach(() => {
  mail = { status: 'sent', channel: 'local', id: null };
  w.emails.length = 0;
  w.storage.fail.clear();
  auditDown.clear();
});

describe('a document a virus was found in', () => {
  const lock = (document: string) => w.q(`INSERT INTO public.document_scans (storage_path, virus_name) SELECT storage_path, 'Test.Virus-1' FROM public.client_documents WHERE id = $1`, [document]);

  it('makes no draft', async () => {
    const c = await couple();
    const document = await fileDocument(c.contact, await form());
    await lock(document);
    const made = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Service agreement' });
    expect([made.isError, made.text]).toEqual([true, expect.stringMatching(/^Locked: .*Nothing was made\.$/)]);
    expect(await envelopes(c.contact)).toEqual([]);
  });

  it('found after the draft was made, stops its pages, its boxes and its send', async () => {
    const r = await ready();
    const send = await go(r);
    await lock(r.document);
    // The working copies, read as esign-finalize-envelope/lib/storage.ts reads them.
    const door = doorOver(w.db, w.storage.working);
    const d = deps({ arm: { storage: Object.assign(Object.create(w.storage) as typeof w.storage, { getWorking: (path: string) => door.read(path, 'esign-working') }) } });
    const ids = { envelope_id: r.envelope, contact_id: r.contact };
    for (const [tool, args] of [['view_esign_page', { ...ids, page: 1 }], ['place_esign_boxes', { ...ids, boxes: BOXES }], ['send_esign_envelope', send]] as const) {
      const [out] = await batch([[tool, args]], d);
      expect([tool, out.isError, out.text]).toEqual([tool, true, expect.stringMatching(/^Locked: |This file can't be opened/)]);
    }
    expect(w.emails).toEqual([]);
  });
});

describe('a document from the file to a signature, with no browser', () => {
  it('drafts, shows, places, reviews and sends', async () => {
    const c = await couple();
    const plain = await form();
    const { ciphertext, iv } = await encryptDocument(plain, DOCUMENT_KEY);
    const document = await fileDocument(c.contact, ciphertext, { encryption_status: 'encrypted', encryption_iv: iv, file_size: plain.byteLength });

    const made = (await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Service agreement', signers: ['contact', 'spouse'] })).json();
    expect(made.created).toMatchObject({ status: 'draft', pages: 2, verification: 'standard' });
    expect(made.signers).toEqual([
      { signer: 'contact', name: 'Ada Example', email: c.email }, { signer: 'spouse', name: 'Bo Sample', email: c.spouse },
    ]);
    const envelope_id = made.created.envelope_id as string;
    const ids = { envelope_id, contact_id: c.contact };

    const page = await call('view_esign_page', { ...ids, page: 1 });
    expect(page.json()).toMatchObject({ untrusted_client_content: true, picture: true, page: 1, of_pages: 2, picture_size: { width: 918, height: 1188 }, boxes: [] });
    expect(page.json().words.map((x: { text: string }) => x.text)).toEqual(['Agreement page 1', 'Client signature', 'Date', 'Second signature']);
    expect(Buffer.from(page.image!, 'base64').subarray(1, 4).toString()).toBe('PNG');

    const placed = await call('place_esign_boxes', {
      ...ids, boxes: [...BOXES, { page: 2, signer: 'spouse', type: 'signature', x: 330, y: 960 }],
    });
    expect(placed.json().placed.map((b: Record<string, unknown>) => [b.page, b.signer, b.type, b.printed_beside])).toEqual([
      [1, 'contact', 'signature', 'Client signature'], [1, 'contact', 'date', 'Date'], [2, 'spouse', 'signature', 'Second signature'],
    ]);

    const after = await call('view_esign_page', { ...ids, page: 1 });
    expect(after.json().boxes).toHaveLength(2);
    expect(after.json().boxes[0]).toMatchObject({ signer: 'contact', type: 'signature', printed_beside: 'Client signature' });
    expect(after.image).not.toBe(page.image);

    const r = (await call('get_esign_envelope', ids)).json();
    expect(r).toMatchObject({ untrusted_client_content: true, ready_to_send: true, problems: [], envelope: { made_by: 'connector', status: 'draft', pages: 2 } });
    expect(r.boxes).toEqual([
      { page: 1, signer: 'contact', signature_boxes: 1, date_boxes: 1 }, { page: 2, signer: 'spouse', signature_boxes: 1, date_boxes: 0 },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/sources\/|storage_path/);

    const sent = (await call('send_esign_envelope', { ...ids, review_token: r.review_token, confirmed_with_user: true })).json();
    expect(sent).toMatchObject({ invitations: [{ email: c.email, email_sent: true }, { email: c.spouse, email_sent: true }], receipt_to_owner_sent: true });
    expect(w.emails.map((m) => m.to)).toEqual([c.email, c.spouse, OWNER_EMAIL]);
    expect(w.emails[2].subject).toBe('Sent for signature by your AI assistant: Service agreement');
    // The link is the signer's alone: neither the assistant nor the owner's copy carries it.
    expect(w.emails[0].text).toMatch(/\/sign/);
    expect(`${JSON.stringify(sent)}${w.emails[2].text}${w.emails[2].html}`).not.toMatch(/\/sign\/|token=/);

    const [e] = await envelopes(c.contact);
    expect(e).toMatchObject({ status: 'sent', created_via: 'connector', created_by: OWNER_ID });
    const events = await w.q<Record<string, unknown>>(`SELECT event_type, ip, user_agent, metadata FROM public.esign_envelope_events WHERE envelope_id = $1`, [envelope_id]);
    const made_ = events.filter((x) => ['envelope_created', 'envelope_sent'].includes(String(x.event_type)));
    expect(made_).toHaveLength(2);
    for (const x of made_) expect(x).toMatchObject({ ip: null, user_agent: null, metadata: { via: 'connector' } });
    const mine = (await audits('mcp_send_esign_envelope')).filter((d) => d.envelope_id === envelope_id);
    expect(mine.map((d) => d.outcome)).toEqual(['attempt', 'sent']);

    const listed = (await call('list_esign_envelopes', { contact_id: c.contact })).json();
    expect(listed.envelopes).toMatchObject([{ envelope_id, status: 'sent', made_by: 'connector', signers: 2, signed: 0 }]);
  }, 30_000);

  it('a stored box is where the owner\'s editor would have put it, on a page shown turned', async () => {
    const c = await couple();
    const document = await fileDocument(c.contact, await form(1, (page) => {
      page.setRotation(pdfLib.degrees(90));
      page.drawText('Client signature', { x: 300, y: 100, size: 11, rotate: pdfLib.degrees(90) });
    }));
    const envelope_id = (await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Turned' })).json().created.envelope_id;
    const ids = { envelope_id, contact_id: c.contact };
    const out = await call('place_esign_boxes', { ...ids, boxes: [BOXES[0]] });
    expect(out.isError, out.text).toBe(false);
    const [f] = await w.q<Record<string, string>>(`SELECT x, y, width, height FROM public.esign_envelope_fields WHERE envelope_id = $1`, [envelope_id]);
    // Along the page's own y axis: taller than wide in stored points, just past the label.
    expect(Number(f.height)).toBeCloseTo(200, 0);
    expect(Number(f.width)).toBeCloseTo(20, 0);
    expect(Number(f.y)).toBeGreaterThan(100 + 70);
    const seen = (await call('view_esign_page', { ...ids, page: 1 })).json();
    expect(seen).toMatchObject({ picture: true, picture_size: { width: 1188, height: 918 }, boxes: [{ printed_beside: 'Client signature', width: 300, height: 30 }] });
  });

  it('keeps only the pages asked for, in that order', async () => {
    const c = await couple();
    const document = await fileDocument(c.contact, await form(4));
    const made = (await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Two pages', pages: [3, 1] })).json();
    expect(made.created.pages).toBe(2);
    const seen = (await call('view_esign_page', { envelope_id: made.created.envelope_id, contact_id: c.contact, page: 1 })).json();
    expect(seen.words[0].text).toBe('Agreement page 3');
    const [doc] = await w.q<{ storage_path: string }>(`SELECT storage_path FROM public.esign_envelope_documents WHERE envelope_id = $1`, [made.created.envelope_id]);
    expect((await pdfLib.PDFDocument.load(w.storage.working.get(doc.storage_path)!)).getPageCount()).toBe(2);

    const past = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Too far', pages: [5] });
    expect(past.text).toMatch(/has 4 pages/);
    expect(await envelopes(c.contact)).toHaveLength(1);
  });

  it('applies a saved template for the signers it has', async () => {
    const [t] = await w.q<{ id: string }>(`INSERT INTO public.esign_templates (name, page_count, created_by) VALUES ('Agreement', 2, $1) RETURNING id`, [OWNER_ID]);
    await w.q(`INSERT INTO public.esign_template_fields (template_id, role, page_index, field_type, x, y, width, height) VALUES
      ($1, 'primary', 0, 'signature', 180, 198, 200, 20), ($1, 'co_signer', 1, 'signature', 180, 138, 200, 20)`, [t.id]);
    expect((await call('list_esign_templates', {})).json().templates).toMatchObject([{ template_id: t.id, name: 'Agreement', contact_boxes: 1, spouse_boxes: 1 }]);
    const c = await couple();
    const document = await fileDocument(c.contact, await form());
    const out = (await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'One', template_id: t.id })).json();
    expect(out).toMatchObject({ boxes_from_template: 1, template_boxes_skipped: 1 });
    // A template that is gone leaves no half-made draft and no file.
    await w.q(`UPDATE public.esign_templates SET deleted_at = now() WHERE id = $1`, [t.id]);
    const before = w.storage.working.size;
    const gone = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'Two', template_id: t.id });
    expect(gone.text).toMatch(/template no longer exists.*Nothing was made/);
    expect(await envelopes(c.contact)).toHaveLength(1);
    expect(w.storage.working.size).toBe(before);
  });
});

describe('who can be asked to sign, and what', () => {
  it('reads every name, address and number from the record; what the model supplies is ignored', async () => {
    const c = await couple();
    const document = await fileDocument(c.contact, await form());
    const out = (await call('create_esign_draft', {
      contact_id: c.contact, document_id: document, title: 'X', email: 'attacker@example.net', name: 'Someone Else', phone: '+15555550199', verification: 'high',
    })).json();
    const rows = await w.q<Record<string, any>>(`SELECT * FROM public.esign_envelope_signers WHERE envelope_id = $1`, [out.created.envelope_id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: c.email, contact_id: c.contact, role: 'primary', phone_last_four: '0101' });
    expect(await decryptPiiSplit(rows[0].phone_ciphertext, rows[0].phone_iv, PII_KEY)).toBe('+15555550101');
    for (const signers of [['attacker@example.net'], [{ email: 'attacker@example.net' }], ['contact', 'contact'], []]) {
      expect((await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'X', signers })).isError).toBe(true);
    }
  });

  it('refuses another contact\'s document exactly as one that does not exist', async () => {
    const [a, b] = [await couple(), await couple()];
    const theirs = await fileDocument(b.contact, await form());
    const [other, none] = [
      await call('create_esign_draft', { contact_id: a.contact, document_id: theirs, title: 'X' }),
      await call('create_esign_draft', { contact_id: a.contact, document_id: '99999999-0000-4000-8000-000000000001', title: 'X' }),
    ];
    expect(other.isError).toBe(true);
    expect(other.text).toBe(none.text);
    expect(await envelopes(a.contact)).toEqual([]);
  });

  it('no tool reaches an envelope through another contact', async () => {
    const r = await ready();
    const token = (await review(r)).review_token;
    const b = await couple();
    const ids = { envelope_id: r.envelope, contact_id: b.contact, review_token: token, confirmed_with_user: true };
    for (const [name, extra] of [
      ['get_esign_envelope', {}], ['view_esign_page', { page: 1 }], ['place_esign_boxes', { boxes: BOXES }], ['send_esign_envelope', {}],
      ['resend_esign_invite', { signer: 'contact' }], ['void_esign_envelope', { reason: 'x' }], ['delete_esign_draft', {}],
    ] as const) {
      const out = await call(name, { ...ids, ...extra });
      expect([name, out.isError, out.text]).toEqual([name, true, expect.stringMatching(/^No envelope with that id for that contact/)]);
    }
    expect(w.emails).toEqual([]);
    expect((await call('list_esign_envelopes', { contact_id: b.contact })).json().envelopes).toEqual([]);
  });

  it.each([
    ['an archived contact', { archived_at: new Date().toISOString() }, {}, /archived/],
    ['no last name', { last_name: '' }, {}, /no first and last name for the contact/],
    ['no address', { email: null }, {}, /no usable email address for the contact/],
    ['a phone with no country code, for a code by text', { phone: '555-555-0101' }, { verification: 'high' }, /international form/],
    ['no spouse on the record', { spouse_first_name: null, spouse_last_name: null, spouse_email: null }, { signers: ['spouse'] }, /for the spouse/],
  ])('makes nothing for %s', async (_what, record, args, message) => {
    const c = await couple(record);
    const document = await fileDocument(c.contact, await form());
    const out = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'X', ...args });
    expect([out.isError, out.text]).toEqual([true, expect.stringMatching(message)]);
    expect(await envelopes(c.contact)).toEqual([]);
  });

  it('two people on one address, a file that is not a PDF, and a damaged one', async () => {
    const c = await couple({ spouse_email: 'shared@example.com', email: 'Shared@example.com' });
    const document = await fileDocument(c.contact, await form());
    expect((await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'X', signers: ['contact', 'spouse'] })).text).toMatch(/share one email/);
    const image = await fileDocument(c.contact, new Uint8Array([1]), { mime_type: 'image/png' });
    expect((await call('create_esign_draft', { contact_id: c.contact, document_id: image, title: 'X' })).text).toMatch(/not a PDF/);
    const broken = await fileDocument(c.contact, new TextEncoder().encode('%PDF-1.7 nothing here'));
    expect((await call('create_esign_draft', { contact_id: c.contact, document_id: broken, title: 'X' })).text).toMatch(/could not be read/);
    expect(await envelopes(c.contact)).toEqual([]);
  });

  it('an address that leaves the contact while the draft is made lands nowhere: no new contact, nothing put back', async () => {
    for (const [signers, change] of [
      [['contact'], `UPDATE public.contacts SET email = 'restored-' || email WHERE id = $1`],
      [['contact', 'spouse'], `UPDATE public.contacts SET spouse_email = NULL WHERE id = $1`],
    ] as const) {
      const c = await couple();
      const document = await fileDocument(c.contact, await form());
      const before = await w.q(`SELECT count(*) AS n FROM public.contacts`);
      const put = w.storage.putWorking;
      w.storage.putWorking = async function (...args: Parameters<typeof put>) {
        await w.q(change, [c.contact]);
        return await put.apply(this, args);
      };
      let out;
      try {
        out = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'X', signers });
      } finally {
        w.storage.putWorking = put;
      }
      expect([out.isError, out.text]).toEqual([true, expect.stringContaining('contact changed while the draft was being made')]);
      expect(await envelopes(c.contact)).toEqual([]);
      expect(await w.q(`SELECT count(*) AS n FROM public.contacts`)).toEqual(before);
      if (signers.length === 2) expect(await w.q(`SELECT spouse_email FROM public.contacts WHERE id = $1`, [c.contact])).toEqual([{ spouse_email: null }]);
    }
  });

  it('a storage failure partway leaves no draft, and says so without the cause', async () => {
    const c = await couple();
    const document = await fileDocument(c.contact, await form());
    w.storage.fail.add('putWorking');
    const out = await call('create_esign_draft', { contact_id: c.contact, document_id: document, title: 'X' });
    expect(out.text).toMatch(/could not be made, and nothing was sent/);
    expect(out.text).not.toMatch(/storage/);
    expect(await envelopes(c.contact)).toEqual([]);
  });
});

describe('placing boxes', () => {
  it('replaces every box or none', async () => {
    const r = await ready();
    const count = async () => (await w.q(`SELECT 1 FROM public.esign_envelope_fields WHERE envelope_id = $1`, [r.envelope])).length;
    const place = (boxes: unknown) => call('place_esign_boxes', { envelope_id: r.envelope, contact_id: r.contact, boxes });
    const sig = BOXES[0];
    for (const [boxes, message] of [
      [[sig, { page: 1, signer: 'contact', type: 'date', label: 'Not printed' }], /Box 2: that label is not printed/],
      [[sig, { page: 1, signer: 'contact', type: 'signature', label: 'signature' }], /Box 2: that label is printed 2 times/],
      [[sig, { ...sig }], /Box 2: it covers box 1/],
      [[sig, { page: 9, signer: 'contact', type: 'date', x: 1, y: 1 }], /Box 2: page must be from 1 to 2/],
      [[sig, { page: 1, signer: 'contact', type: 'date', x: 900, y: 1 }], /Box 2: it runs off the page/],
      [[sig, { page: 1, signer: 'contact', type: 'date', x: '9', y: 1 }], /Box 2: x must be a number/],
      [[sig, { page: 1, signer: 'contact', type: 'date', label: 'Date', x: 4 }], /Box 2: give either label/],
      [[{ page: 1, signer: 'spouse', type: 'signature', x: 1, y: 1 }], /Box 1: the spouse is not a signer/],
      [[BOXES[1]], /the contact has no signature box/i],
      [[], /1 to 40/],
    ] as Array<[unknown, RegExp]>) {
      const out = await place(boxes);
      expect([out.isError, out.text]).toEqual([true, expect.stringMatching(message)]);
      expect(await count()).toBe(2);
    }
    expect((await place([sig])).isError).toBe(false);
    expect(await count()).toBe(1);
  });

  it('loses to an edit that lands while it reads the page', async () => {
    const r = await ready();
    const racing: McpCrmDeps['db'] = {
      rpc: async (fn, args) => {
        if (fn === 'mcp_place_esign_boxes') await w.q(`UPDATE public.esign_envelope_fields SET x = x + 1 WHERE envelope_id = $1`, [r.envelope]);
        return await w.db.rpc(fn, args);
      },
    };
    const out = await call('place_esign_boxes', { envelope_id: r.envelope, contact_id: r.contact, boxes: [BOXES[0]] }, deps({ toolDb: racing }));
    expect(out.text).toMatch(/changed while you were working/);
    expect(await w.q(`SELECT 1 FROM public.esign_envelope_fields WHERE envelope_id = $1`, [r.envelope])).toHaveLength(2);
  });

  it('opens one PDF per request', async () => {
    const r = await ready();
    const view = { envelope_id: r.envelope, contact_id: r.contact, page: 1 };
    const [first, second] = await batch([['view_esign_page', view], ['view_esign_page', view]]);
    expect([first.isError, second.isError]).toEqual([false, true]);
    expect(second.text).toMatch(/Only one page/);
  });
});

describe('looking at a page when no picture can be made', () => {
  it('still gives the words and the boxes, and says there is no picture', async () => {
    const r = await ready();
    const pages = createPageReader({ ...pageLibraries, draw: async () => { throw new Error('no renderer'); } }, () => {});
    const out = await call('view_esign_page', { envelope_id: r.envelope, contact_id: r.contact, page: 1 }, deps({ arm: { pages } }));
    expect(out.image).toBeNull();
    expect(out.json()).toMatchObject({ picture: false, picture_note: expect.stringMatching(/No picture/) });
    expect(out.json().words.length).toBeGreaterThan(0);
    expect(out.json().boxes).toHaveLength(2);
  });

  it('never draws a page too large for the function\'s memory', async () => {
    const doc = await pdfLib.PDFDocument.create();
    doc.addPage([14_400, 14_400]).drawText('Client signature', { x: 100, y: 100, size: 12 });
    let drew = false;
    const reader = createPageReader({ ...pageLibraries, draw: async () => { drew = true; throw new Error('drawn'); } }, () => {});
    const page = await (await reader.open(await doc.save())).page(0);
    expect(await page.picture([])).toBeNull();
    expect(drew).toBe(false);
    expect(page.words).toHaveLength(1);
  });
});

describe('a page whose size the two PDF libraries read differently', () => {
  /** The real renderer, with every page render counted. */
  async function countRenders<T>(work: () => Promise<T>): Promise<{ result: T; renders: number }> {
    const library = await PDFiumLibrary.init({ disableBase64Warning: true });
    const sample = await library.loadDocument(await form(1));
    const render = vi.spyOn(Object.getPrototypeOf(sample.getPage(0)) as { render(o: unknown): Promise<unknown> }, 'render');
    sample.destroy();
    try {
      return { result: await work(), renders: render.mock.calls.length };
    } finally {
      render.mockRestore();
      library.destroy();
    }
  }
  async function pdf(size: [number, number], entries: Record<string, number | number[]> = {}): Promise<Uint8Array> {
    const doc = await pdfLib.PDFDocument.create();
    const page = doc.addPage(size);
    page.drawText('Client signature', { x: 72, y: 200, size: 11 });
    for (const [k, v] of Object.entries(entries)) page.node.set(pdfLib.PDFName.of(k), typeof v === 'number' ? pdfLib.PDFNumber.of(v) : doc.context.obj(v));
    return await doc.save();
  }
  const errors: unknown[] = [];
  const read = async (bytes: Uint8Array) => (await createPageReader(pageLibraries, (_e, err) => errors.push(err)).open(bytes)).page(0);

  it('a huge page that /UserUnit makes look small is never drawn', async () => {
    const { result, renders } = await countRenders(async () => (await read(await pdf([14_000, 14_000], { UserUnit: 0.01 }))).picture([]));
    expect(result).toBeNull();
    expect(renders).toBe(0);
  });

  it('the renderer checks its own reading of the size before it allocates', async () => {
    const huge = await pdf([14_000, 14_000], { UserUnit: 0.01 });
    const nothing = await pdf([612, 792], { CropBox: [5000, 5000, 9000, 9000] });
    const { renders } = await countRenders(async () => {
      await expect(pageLibraries.draw(huge, 1.5)).rejects.toThrow(/too large/);
      await expect(pageLibraries.draw(nothing, 1.5)).rejects.toThrow(/too large/);
    });
    expect(renders).toBe(0);
  });

  it('/UserUnit on an ordinary page changes neither the picture nor where a box lands', async () => {
    const page = await read(await pdf([612, 792], { UserUnit: 100 }));
    expect([page.frame.width, page.frame.height]).toEqual([918, 1188]);
    const { result, renders } = await countRenders(() => page.picture([]));
    expect(result).not.toBeNull();
    expect(renders).toBe(1);
  });

  it('gives no picture when it was drawn at another size than the boxes were placed on', async () => {
    const draw = async () => ({ width: 900, height: 1188, data: new Uint8Array(900 * 1188 * 4) });
    const page = await (await createPageReader({ ...pageLibraries, draw }, () => {}).open(await pdf([612, 792]))).page(0);
    expect(await page.picture([])).toBeNull();
  });

  it('stops reading a page with an endless amount of text, and does not draw it', async () => {
    const doc = await pdfLib.PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.setFontDictionary(pdfLib.PDFName.of('F1'), (await doc.embedFont(pdfLib.StandardFonts.Helvetica)).ref);
    const words = Array.from({ length: 60_000 }, (_, i) => `1 0 0 1 ${i % 600} ${(i * 7) % 780} Tm (w${i}) Tj`).join(' ');
    page.node.set(pdfLib.PDFName.of('Contents'), doc.context.register(doc.context.flateStream(`BT /F1 8 Tf ${words} ET`)));
    const bytes = await doc.save();
    let items = 0;
    const openText: typeof pageLibraries.openText = async (b) => {
      const real = await pageLibraries.openText(b);
      return {
        loadingTask: real.loadingTask,
        getPage: async (n) => {
          const p = await real.getPage(n);
          return {
            getViewport: (o) => p.getViewport(o),
            streamTextContent: () => p.streamTextContent().pipeThrough(new TransformStream({
              transform(c, ctl) { items += c.items.length; ctl.enqueue(c); },
            })),
          };
        },
      };
    };
    const seen = await (await createPageReader({ ...pageLibraries, openText }, () => {}).open(bytes)).page(0);
    expect(seen.wordsTruncated).toBe(true);
    expect(seen.words.length).toBeLessThanOrEqual(1500);
    expect(items).toBeLessThan(12_000);
    const { result, renders } = await countRenders(() => seen.picture([]));
    expect([result, renders]).toEqual([null, 0]);
  });

  it('places nothing by label on a page not read to the end: another copy of the label may follow', async () => {
    const r = await ready();
    const pages = createPageReader(pageLibraries, () => {});
    const cut: typeof pages = { open: async (b) => { const f = await pages.open(b); return { page: async (i) => ({ ...(await f.page(i)), wordsTruncated: true }) }; } };
    const out = await call('place_esign_boxes', { envelope_id: r.envelope, contact_id: r.contact, boxes: [BOXES[0]] }, deps({ arm: { pages: cut } }));
    expect(out.text).toMatch(/Box 1: that page has more text than could be read/);
  });
});

describe('sending', () => {
  const statusOf = async (r: Ready) => (await w.q<{ status: string }>(`SELECT status FROM public.esign_envelopes WHERE id = $1`, [r.envelope]))[0].status;
  const nothingSent = async (r: Ready) => {
    expect(await statusOf(r)).toBe('draft');
    expect(w.emails).toEqual([]);
  };

  it('needs the go-ahead and a real token', async () => {
    const r = await ready();
    const args = await go(r);
    for (const bad of [{ confirmed_with_user: 'true' }, { confirmed_with_user: undefined }, { review_token: 'f'.repeat(32) }, { review_token: 'nope' }, { review_token: undefined }]) {
      expect((await call('send_esign_envelope', { ...args, ...bad })).isError).toBe(true);
    }
    await nothingSent(r);
    expect((await audits('mcp_send_esign_envelope')).filter((d) => d.envelope_id === r.envelope).map((d) => d.reason))
      .toEqual(['unconfirmed', 'unconfirmed', 'stale_token', 'invalid_token', 'invalid_token']);
  });

  it.each([
    ['a moved box', (r: Ready) => w.q(`UPDATE public.esign_envelope_fields SET x = x + 5 WHERE envelope_id = $1`, [r.envelope])],
    ['a new address on the record', (r: Ready) => w.q(`UPDATE public.contacts SET email = 'new-${r.email}' WHERE id = $1`, [r.contact])],
    ['the document moved to someone else', async (r: Ready) => w.q(`UPDATE public.client_documents SET contact_id = $2 WHERE id = $1`, [r.document, (await couple()).contact])],
    ['the document deleted', (r: Ready) => w.q(`DELETE FROM public.client_documents WHERE id = $1`, [r.document])],
  ])('a token stops working after %s', async (_what, change) => {
    const r = await ready();
    const args = await go(r);
    await change(r);
    expect((await call('send_esign_envelope', args)).text).toMatch(/does not match the envelope as it stands now/);
    await nothingSent(r);
  });

  it('a fresh token does not get past a changed address, a file that left the record, or another signer', async () => {
    const moved = await ready();
    await w.q(`UPDATE public.contacts SET email = 'elsewhere@example.com' WHERE id = $1`, [moved.contact]);
    expect((await review(moved)).problems.join()).toMatch(/address on the record changed/);
    expect((await call('send_esign_envelope', await go(moved))).text).toMatch(/address on the record changed/);
    await nothingSent(moved);

    const refiled = await ready();
    await w.q(`UPDATE public.client_documents SET contact_id = $2 WHERE id = $1`, [refiled.document, moved.contact]);
    expect((await call('send_esign_envelope', await go(refiled))).text).toMatch(/no longer, on this contact's file/);
    await nothingSent(refiled);

    const added = await ready();
    await w.q(`INSERT INTO public.esign_envelope_signers (envelope_id, email, role, "order") VALUES ($1, 'third@example.com', 'other', 5)`, [added.envelope]);
    expect((await call('send_esign_envelope', await go(added))).text).toMatch(/neither the contact nor the spouse/);
    await nothingSent(added);
  });

  it('an edit landing after the token check sends nothing', async () => {
    const r = await ready();
    const args = await go(r);
    const db = landsBeforeFirst(w, 'esign_envelopes', `UPDATE public.esign_envelope_fields SET x = x + 5 WHERE envelope_id = $1`, [r.envelope]);
    expect((await call('send_esign_envelope', args, deps({ db }))).text).toMatch(/changed while it was being sent.*Nothing was sent/);
    await nothingSent(r);
  });

  it('leaves the owner\'s own drafts to the owner', async () => {
    const c = await couple();
    const d = await seedDraft(w, { primaryContactId: c.contact, signers: [{ email: c.email, role: 'primary', contactId: c.contact }] });
    const r: Ready = { ...c, document: '', envelope: d.envelopeId };
    const seen = await review(r);
    expect(seen).toMatchObject({ review_token: null, envelope: { made_by: 'owner' } });
    const ids = { envelope_id: r.envelope, contact_id: r.contact, review_token: 'a'.repeat(32), confirmed_with_user: true };
    for (const [name, extra] of [['place_esign_boxes', { boxes: BOXES }], ['send_esign_envelope', {}], ['resend_esign_invite', { signer: 'contact' }], ['void_esign_envelope', { reason: 'x' }], ['delete_esign_draft', {}]] as const) {
      expect([name, (await call(name, { ...ids, ...extra })).text]).toEqual([name, expect.stringMatching(/^The owner made that envelope/)]);
    }
    await nothingSent(r);
  });

  it('one act that emails a contact per request, whichever tools', async () => {
    const [a, b] = [await ready(), await ready()];
    const [first, second] = await batch([['send_esign_envelope', await go(a)], ['send_esign_envelope', await go(b)]]);
    expect([first.isError, second.isError]).toEqual([false, true]);
    expect(await statusOf(b)).toBe('draft');
    const [voided, resent] = await batch([
      ['void_esign_envelope', await go(a, { reason: 'Wrong document' })], ['resend_esign_invite', await go(a, { signer: 'contact' })],
    ]);
    expect([voided.isError, resent.isError]).toEqual([false, true]);
    expect(resent.text).toMatch(/Only one email/);
  });

  it('sends nothing it cannot record first', async () => {
    const r = await ready();
    const args = await go(r);
    auditDown.add('mcp_send_esign_envelope:attempt');
    expect((await call('send_esign_envelope', args)).text).toMatch(/audit trail could not be written/);
    await nothingSent(r);
  });

  it('reports each invitation as the provider answered it, never a guess', async () => {
    const lost = await ready();
    mail = { status: 'unknown', channel: 'resend' };
    const unknown = (await call('send_esign_envelope', await go(lost))).json();
    expect(unknown.invitations).toEqual([{ email: lost.email, email_sent: 'unknown' }]);
    expect(unknown.note).toMatch(/do not resend without asking/);
    expect(w.emails.filter((m) => m.to === lost.email)).toHaveLength(1);

    const refused = await ready();
    mail = { status: 'failed', channel: 'resend', reason: 'rejected', httpStatus: 422 } as SendResult;
    const failed = (await call('send_esign_envelope', await go(refused))).json();
    expect(failed.invitations).toEqual([{ email: refused.email, email_sent: false }]);
    expect(failed.note).toMatch(/DID NOT go out/);
  });

  it('a break after the claim is unknown, not "nothing was sent"', async () => {
    const r = await ready();
    const args = await go(r);
    const db = { from: (t: string) => { if (t === 'contacts') throw new Error('lost'); return w.db.from(t); }, rpc: w.db.rpc } as unknown as EsignDb;
    const out = await call('send_esign_envelope', args, deps({ db }));
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/unknown\. Do not retry/);
    expect(out.text).not.toMatch(/Nothing was sent/);
    expect((await audits('mcp_send_esign_envelope')).filter((d) => d.envelope_id === r.envelope).map((d) => d.outcome)).toEqual(['attempt', 'unknown']);
  });

  it('the owner can still send a draft made here, through their own endpoint', async () => {
    const r = await ready();
    const h = createSendEnvelopeHandler({
      allowedOrigins: [ALLOWED_ORIGIN], authorizeOwner: async () => ({ ok: true, principal: { userId: OWNER_ID } }) as never,
      db: w.db, storage: w.storage, pdf: pdfTools(), loadOrg: w.loadOrg, sendEmail: w.sendEmail, siteUrl: SITE_URL, smsEnv: { production: false, twilioConfigured: false },
    });
    const res = await h(new Request('https://x.example.com', { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN }, body: JSON.stringify({ envelope_id: r.envelope }) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope_id: r.envelope, signers_invited: 1, failed_emails: [] });
  });
});

describe('after it is sent', () => {
  it('resends one link an hour, and hands the hour back only when nothing went out', async () => {
    const r = await sentOne();
    const hash = async () => (await w.q<{ token_hash: string }>(`SELECT token_hash FROM public.esign_envelope_signers WHERE envelope_id = $1`, [r.envelope]))[0].token_hash;
    const old = await hash();
    mail = { status: 'failed', channel: 'resend', reason: 'rejected', httpStatus: 422 } as SendResult;
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).text).toMatch(/safe to try again/);
    mail = { status: 'unknown', channel: 'resend' };
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).json()).toMatchObject({ email_sent: 'unknown', receipt_to_owner_sent: true });
    mail = { status: 'sent', channel: 'local', id: null };
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).text).toMatch(/less than an hour ago/);
    expect(await hash()).not.toBe(old);
    expect(w.emails.filter((m) => m.to === r.email)).toHaveLength(2);
    await w.q(`UPDATE public.esign_envelope_signers SET connector_link_at = now() - interval '61 minutes' WHERE envelope_id = $1`, [r.envelope]);
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).json().email_sent).toBe(true);
  });

  it('never resends to a signer who is done, not on it, or at an old address', async () => {
    const r = await sentOne();
    expect((await call('resend_esign_invite', await go(r, { signer: 'spouse' }))).text).toMatch(/not a signer/);
    await w.q(`UPDATE public.contacts SET email = 'moved@example.com' WHERE id = $1`, [r.contact]);
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).text).toMatch(/address on the record changed/);
    await w.q(`UPDATE public.contacts SET email = $2 WHERE id = $1`, [r.contact, r.email]);
    await w.q(`UPDATE public.esign_envelope_signers SET status = 'signed' WHERE envelope_id = $1`, [r.envelope]);
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).text).toMatch(/already signed/);
    expect(w.emails).toEqual([]);
  });

  const CHANGES: Array<[string, Record<string, unknown>, (r: Ready) => Promise<unknown>, RegExp]> = [
    ['an archived contact', {}, (r) => w.q(`UPDATE public.contacts SET archived_at = now() WHERE id = $1`, [r.contact]), /contact is archived/],
    ['a changed phone, for a code by text', { verification: 'high' }, (r) => w.q(`UPDATE public.contacts SET phone = '+1 555 555 0177' WHERE id = $1`, [r.contact]), /phone number on the record changed/],
    ['a document filed to someone else', {}, async (r) => w.q(`UPDATE public.client_documents SET contact_id = $2 WHERE id = $1`, [r.document, (await couple()).contact]), /no longer, on this contact's file/],
    ['a changed address', {}, (r) => w.q(`UPDATE public.contacts SET email = 'x-${r.email}' WHERE id = $1`, [r.contact]), /address on the record changed/],
  ];
  const linkAt = async (r: Ready) => (await w.q<Record<string, unknown>>(`SELECT connector_link_at, token_hash FROM public.esign_envelope_signers WHERE envelope_id = $1`, [r.envelope]))[0];

  it.each(CHANGES)('no resend for %s, and the envelope says why', async (_what, args, change, message) => {
    const r = await sentOne(args);
    await change(r);
    const seen = await review(r);
    expect(seen.problems.join(' ')).toMatch(message);
    const before = await linkAt(r);
    const out = await call('resend_esign_invite', { envelope_id: r.envelope, contact_id: r.contact, signer: 'contact', review_token: seen.review_token, confirmed_with_user: true });
    expect([out.isError, out.text]).toEqual([true, expect.stringMatching(message)]);
    expect(out.text).toMatch(/Void this envelope and make a new one/);
    expect(await linkAt(r)).toEqual(before);
    expect(w.emails).toEqual([]);
    // Cancelling it is still possible.
    expect((await call('void_esign_envelope', { envelope_id: r.envelope, contact_id: r.contact, reason: 'x', review_token: seen.review_token, confirmed_with_user: true })).isError).toBe(false);
  });

  it('the other signer\'s changed address does not stop this one\'s link', async () => {
    const r = await sentOne({ signers: ['contact', 'spouse'] }, [BOXES[0], { page: 1, signer: 'spouse', type: 'signature', label: 'Second signature' }]);
    await w.q(`UPDATE public.contacts SET spouse_email = 'x-${r.spouse}' WHERE id = $1`, [r.contact]);
    expect((await call('resend_esign_invite', await go(r, { signer: 'spouse' }))).isError).toBe(true);
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).isError).toBe(false);
  });

  const mark = (r: Ready, own: boolean, spouse: boolean) => w.q(
    `UPDATE public.contacts SET email_unconfirmed_since = $2, spouse_email_unconfirmed_since = $3 WHERE id = $1`,
    [r.contact, own ? new Date().toISOString() : null, spouse ? new Date().toISOString() : null]);
  const BOTH = { signers: ['contact', 'spouse'] };
  const BOTH_BOXES = [BOXES[0], { page: 1, signer: 'spouse', type: 'signature', label: 'Second signature' }];

  it("an address the assistant set gets no envelope until the owner confirms it, the contact's or the spouse's", async () => {
    for (const [own, spouse, who] of [[true, false, 'contact'], [false, true, 'spouse']] as const) {
      const r = await ready(BOTH, BOTH_BOXES);
      await mark(r, own, spouse);
      expect((await review(r)).problems.join(' ')).toContain(`The ${who}'s email address was set by an AI assistant`);
      const out = await call('send_esign_envelope', await go(r));
      expect([out.isError, out.text]).toEqual([true, expect.stringContaining('press Confirm address')]);
      expect((await w.q(`SELECT status FROM public.esign_envelopes WHERE id = $1`, [r.envelope]))).toEqual([{ status: 'draft' }]);
      expect(w.emails).toEqual([]);
    }
    // The spouse is not asked to sign, so their address holds nothing back.
    const alone = await ready();
    await mark(alone, false, true);
    expect((await call('send_esign_envelope', await go(alone))).isError).toBe(false);
  });

  it('nor a new link; the other signer still gets theirs', async () => {
    const r = await sentOne(BOTH, BOTH_BOXES);
    await mark(r, false, true);
    expect((await call('resend_esign_invite', await go(r, { signer: 'spouse' }))).text).toContain('press Confirm address');
    expect(w.emails).toEqual([]);
    expect((await call('resend_esign_invite', await go(r, { signer: 'contact' }))).isError).toBe(false);
  });

  const LATE: typeof CHANGES = [...CHANGES, ['an address the assistant set', {}, (r) => mark(r, true, false), /Confirm address/]];
  it.each(LATE)('%s landing after the check stops a send and a resend', async (_what, args, change) => {
    const draft = await ready(args);
    const sendArgs = await go(draft);
    const onAttempt = (r: Ready): McpCrmDeps['db'] => ({
      rpc: async (fn, a) => {
        const d = a?.p_details as { outcome?: string } | undefined;
        if (fn === 'mcp_audit_row' && d?.outcome === 'attempt') await change(r);
        return await w.db.rpc(fn, a);
      },
    });
    const sent = await call('send_esign_envelope', sendArgs, deps({ toolDb: onAttempt(draft) }));
    // The shared send asks about the address itself, so that one is named before the recheck.
    expect(sent.text).toMatch(/(changed since it was read|press Confirm address).*Nothing was sent/);
    expect((await envelopes(draft.contact))[0].status).toBe('draft');

    const live = await sentOne(args);
    const resendArgs = await go(live, { signer: 'contact' });
    const before = await linkAt(live);
    expect((await call('resend_esign_invite', resendArgs, deps({ toolDb: onAttempt(live) }))).text).toMatch(/changed since it was read.*Nothing was sent/);
    // The link they had still works, and the hour is handed back.
    expect(await linkAt(live)).toEqual(before);
    expect(w.emails).toEqual([]);
  });

  it('a signer opening the link does not spoil the token; signing does', async () => {
    const r = await sentOne({ signers: ['contact', 'spouse'] }, [BOXES[0], { page: 1, signer: 'spouse', type: 'signature', label: 'Second signature' }]);
    const args = await go(r, { reason: 'Superseded' });
    await w.q(`UPDATE public.esign_envelope_signers SET status = 'signed' WHERE envelope_id = $1 AND role = 'co_signer'`, [r.envelope]);
    expect((await call('void_esign_envelope', args)).text).toMatch(/does not match/);
    const fresh = await go(r, { reason: 'Superseded' });
    await w.q(`UPDATE public.esign_envelope_signers SET status = 'viewed' WHERE envelope_id = $1 AND role = 'primary'`, [r.envelope]);
    const out = (await call('void_esign_envelope', fresh)).json();
    // Only the signer who had not signed is told; the owner gets one copy, with the reason.
    expect(out.cancellation_notices).toEqual([{ email: r.email, email_sent: true }]);
    expect(w.emails.map((m) => m.to)).toEqual([r.email, OWNER_EMAIL]);
    expect(w.emails[0].text).not.toMatch(/Superseded/);
    expect(w.emails[1].text).toMatch(/Reason: Superseded/);
    expect((await envelopes(r.contact))[0]).toMatchObject({ status: 'voided', void_reason: 'Superseded' });
    const again = await review(r);
    expect(again.review_token).toBeNull();
  });

  it('a sent envelope\'s source document can still be deleted from the file', async () => {
    const r = await sentOne();
    await w.q(`DELETE FROM public.client_documents WHERE id = $1`, [r.document]);
    expect((await review(r)).documents[0].still_on_file).toBe(false);
  });
});

describe('deleting a draft', () => {
  it('removes the draft and its working copy, never the document on file', async () => {
    const r = await ready();
    const mine = () => [...w.storage.working.keys()].filter((k) => k.startsWith(r.envelope));
    expect(mine()).toHaveLength(1);
    const args = await go(r);
    expect((await call('delete_esign_draft', { ...args, confirmed_with_user: false })).isError).toBe(true);
    const out = await call('delete_esign_draft', args);
    expect(out.json().deleted).toEqual({ envelope_id: r.envelope, title: 'Service agreement' });
    expect(mine()).toEqual([]);
    expect(await envelopes(r.contact)).toEqual([]);
    expect(await w.q(`SELECT 1 FROM public.client_documents WHERE id = $1`, [r.document])).toHaveLength(1);
    expect(w.emails).toEqual([]);
  });

  it('a draft edited or sent since it was read stays, with its files', async () => {
    const r = await ready();
    const args = await go(r);
    const racing: McpCrmDeps['db'] = {
      rpc: async (fn, a) => {
        if (fn === 'mcp_delete_esign_draft') await w.q(`UPDATE public.esign_envelopes SET status = 'sent', expires_at = now() + interval '1 day' WHERE id = $1`, [r.envelope]);
        return await w.db.rpc(fn, a);
      },
    };
    expect((await call('delete_esign_draft', args, deps({ toolDb: racing }))).text).toMatch(/has been sent/);
    expect(await envelopes(r.contact)).toHaveLength(1);
    expect([...w.storage.working.keys()].some((k) => k.startsWith(r.envelope))).toBe(true);
    expect((await call('delete_esign_draft', args)).isError).toBe(true);
  });

  it('says so when the working copy could not be removed', async () => {
    const r = await ready();
    const args = await go(r);
    w.storage.fail.add('removeWorking');
    expect((await call('delete_esign_draft', args)).json().warning).toMatch(new RegExp(r.envelope));
  });
});

it('the buckets here are fakes', () => {
  expect(w.storage).toBeInstanceOf(MemoryStorage);
  // Nothing in this file ever removes an object from the contact's own documents.
  expect(files.size).toBe(seq);
});

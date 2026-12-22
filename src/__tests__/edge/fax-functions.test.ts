// @vitest-environment node
// crm-fax and fax-sync over the real migrations in PGlite, with a fake provider session.
import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCrmFaxHandler, type CrmFaxDeps } from '../../../supabase/functions/crm-fax/handler';
import { confirmationLines, printable } from '../../../supabase/functions/crm-fax/confirmation';
import { createFaxSyncHandler, type FaxSyncDeps } from '../../../supabase/functions/fax-sync/handler';
import { wholePdf } from '../../../supabase/functions/fax-sync/sync';
import { decryptDocument, encryptDocument } from '../../../supabase/functions/_shared/crypto';
import { createFaxSender } from '../../../supabase/functions/_shared/fax-send';
import type { FaxSendOutcome, SinchFax, SinchSession } from '../../../supabase/functions/_shared/sinch-fax';
import { createDb, OWNER_ID as DB_OWNER, seedContact, seedCore } from '../db/harness';
import { ALLOWED_ORIGIN, CREDENTIALS, CRON_SECRET, describeEdgeContract, edgeRequest, fakeOwnerAuth, INTERNAL_ERROR_MARKER, throwInternal } from './contract';
import { serviceClient } from './pgliteClient';

const KEY = btoa('k'.repeat(32));
const PDF = new TextEncoder().encode('%PDF-1.4 pages %%EOF');
const NOW = new Date();

let db: PGlite;
let contact: string;
let other: string;
let objects: Map<string, Uint8Array>;
let events: string[];
let provider: { send: FaxSendOutcome | 'throws'; records: Map<string, SinchFax>; inbound: SinchFax[]; outbound: SinchFax[]; files: Map<string, Uint8Array | 'too_large'>; listFails: boolean };
let logs: string[];

const record = (id: string, over: Partial<SinchFax> = {}): SinchFax => ({
  id, status: 'COMPLETED', from: '+15555550177', pages: 2, errorType: null, hasFile: true,
  completedAt: NOW.toISOString(), createdAt: NOW.toISOString(), rowId: null, ...over,
});

const fakeSession = (): SinchSession => ({
  async send(input) {
    events.push(`send ${input.to} ${input.header}`);
    if (provider.send === 'throws') throw new Error('socket closed');
    return provider.send;
  },
  async get(id) {
    const fax = provider.records.get(id);
    if (!fax) throw new Error('Sinch status answered 404');
    return fax;
  },
  async list(direction) {
    if (provider.listFails) throw new Error('Sinch list answered 500');
    return { faxes: direction === 'INBOUND' ? provider.inbound : provider.outbound, unreadable: 0 };
  },
  async file(id) {
    events.push(`file ${id}`);
    return provider.files.get(id)!;
  },
  async deleteFile(id) {
    events.push(`delete ${id}`);
  },
});

const readObject = async (path: string) => {
  const bytes = objects.get(path);
  if (!bytes) throw new Error('no such object');
  return bytes;
};

function faxDeps(over: Partial<CrmFaxDeps> = {}, open: (() => Promise<SinchSession>) | null = async () => fakeSession()): CrmFaxDeps {
  const client = serviceClient(db);
  return {
    allowedOrigins: [ALLOWED_ORIGIN],
    // The database's own owner, so the audit rows have a real actor.
    authorizeOwner: async (token) => {
      const r = await fakeOwnerAuth()(token);
      return r.ok ? { ok: true, principal: { kind: 'owner', userId: DB_OWNER } } : r;
    },
    db: client,
    faxNumber: open ? '+15555550100' : null,
    orgName: async () => 'Example Co',
    readPages: async (path, iv) => decryptDocument(await readObject(path), iv, KEY),
    sender: createFaxSender({
      db: client, open, header: async () => 'Example Co',
      readDocument: async (doc) => decryptDocument(await readObject(doc.storage_path), doc.encryption_iv!, KEY),
    }),
    logSink: (_level: unknown, line: unknown) => { logs.push(String(line)); },
    ...over,
  } as CrmFaxDeps;
}

function syncDeps(over: Partial<FaxSyncDeps> = {}): FaxSyncDeps {
  return {
    allowedOrigins: [ALLOWED_ORIGIN], cronSecret: CRON_SECRET, authorizeOwner: fakeOwnerAuth(), db: serviceClient(db),
    open: async () => fakeSession(),
    encrypt: (bytes) => encryptDocument(bytes, KEY),
    putObject: async (path, bytes) => { events.push('store'); objects.set(path, bytes); },
    newId: () => randomUUID(), now: () => NOW, logSink: () => {}, ...over,
  };
}

const post = async (body: unknown, d = faxDeps()) => {
  const res = await createCrmFaxHandler(d)(edgeRequest({ headers: CREDENTIALS.owner, body }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const sync = async (d = syncDeps()) => {
  const res = await createFaxSyncHandler(d)(edgeRequest({ origin: null, headers: CREDENTIALS.cron }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const faxes = async () => (await db.query<Record<string, unknown>>(`SELECT * FROM public.faxes ORDER BY created_at`)).rows;

async function seedDocument(contactId: string, bytes = PDF, mime = 'application/pdf'): Promise<string> {
  const id = randomUUID();
  const { ciphertext, iv } = await encryptDocument(bytes, KEY);
  objects.set(`${contactId}/${id}`, ciphertext);
  await db.query(
    `INSERT INTO public.client_documents (id, contact_id, filename, original_filename, storage_path, file_size, mime_type, held_by, encryption_iv, encryption_status)
     VALUES ($1, $2, 'a.enc', 'Agreement.pdf', $3, $4, $5, 'owner', $6, 'encrypted')`,
    [id, contactId, `${contactId}/${id}`, bytes.length, mime, iv],
  );
  return id;
}
const sendBody = (document: string, over: Record<string, unknown> = {}) =>
  ({ action: 'send', request_id: randomUUID(), contact_id: contact, document_id: document, to: '(555) 555-0142', ...over });

beforeAll(async () => {
  db = await createDb();
  await seedCore(db);
  contact = await seedContact(db);
  other = await seedContact(db, { first_name: 'Grace' });
}, 60_000);

beforeEach(async () => {
  await db.exec(`DELETE FROM public.faxes; DELETE FROM public.client_documents`);
  objects = new Map();
  events = [];
  logs = [];
  provider = { send: { status: 'accepted', providerId: 'p-1' }, records: new Map(), inbound: [], outbound: [], files: new Map(), listFails: false };
});

describeEdgeContract({
  name: 'crm-fax',
  get handler() { return createCrmFaxHandler(faxDeps()); },
  get failingHandler() {
    const failing = createCrmFaxHandler(faxDeps({ db: { rpc: throwInternal } }));
    return (req: Request) => failing(new Request(req.url, { method: 'POST', headers: { ...Object.fromEntries(req.headers), 'content-type': 'application/json' }, body: JSON.stringify({ action: 'dismiss', fax_id: randomUUID() }) }));
  },
  credentials: CREDENTIALS.owner,
  wrongPrincipal: CREDENTIALS.client,
  body: { kind: 'json', valid: { action: 'status' }, maxBytes: 4096 },
});

describeEdgeContract({
  name: 'fax-sync',
  get handler() { return createFaxSyncHandler(syncDeps()); },
  get failingHandler() { return createFaxSyncHandler(syncDeps({ open: async () => { throw new Error(INTERNAL_ERROR_MARKER); } })); },
  credentials: CREDENTIALS.cron,
  wrongPrincipal: CREDENTIALS.client,
  body: { kind: 'optional_json' },
});

describe('crm-fax: sending', () => {
  it('sends once; the same request again answers what is stored', async () => {
    const body = sendBody(await seedDocument(contact));
    expect(await post(body)).toEqual({ status: 200, body: { id: body.request_id, status: 'sending', failure_code: null } });
    expect(await post(body)).toEqual({ status: 200, body: { id: body.request_id, status: 'sending', failure_code: null } });
    expect(events).toEqual(['send +15555550142 Example Co']);
    expect(await faxes()).toMatchObject([{ id: body.request_id, status: 'sending', provider_fax_id: 'p-1', contact_id: contact }]);
  });

  it('two presses at the same moment are one fax', async () => {
    const body = sendBody(await seedDocument(contact));
    await Promise.all([post(body), post(body)]);
    expect(events).toHaveLength(1);
  });

  it('an unclear answer is unknown, and asking again sends nothing', async () => {
    for (const outcome of [{ status: 'unknown' } as const, 'throws' as const]) {
      events = [];
      provider.send = outcome;
      const body = sendBody(await seedDocument(contact));
      expect((await post(body)).body.status).toBe('unknown');
      expect((await post(body)).body.status).toBe('unknown');
      expect((await post({ ...body, request_id: randomUUID() })).body.code).toBe('unconfirmed');
      expect(events).toHaveLength(1);
    }
  });

  it('a refusal is recorded with its reason, and may be tried again', async () => {
    provider.send = { status: 'refused', code: 'no_credit' };
    const body = sendBody(await seedDocument(contact));
    expect((await post(body)).body).toMatchObject({ status: 'failed', failure_code: 'no_credit' });
    provider.send = { status: 'accepted', providerId: 'p-2' };
    expect((await post({ ...body, request_id: randomUUID() })).body.status).toBe('sending');
  });

  it("never sends another contact's document, a file that is not a PDF, or to a number it does not take", async () => {
    const theirs = await seedDocument(other);
    const fake = await seedDocument(contact, new TextEncoder().encode('<html>'));
    const own = await seedDocument(contact);
    expect(await post(sendBody(theirs))).toEqual(await post(sendBody(randomUUID())));
    expect((await post(sendBody(theirs))).status).toBe(404);
    expect((await post(sendBody(fake))).body.code).toBe('not_pdf');
    expect((await post(sendBody(own, { to: '+44 20 7946 0000' }))).status).toBe(400);
    expect(events).toEqual([]);
    expect(await faxes()).toEqual([]);
  });

  it('a fax that cannot be audited is not sent', async () => {
    const client = serviceClient(db);
    const document = await seedDocument(contact);
    await db.exec(`ALTER TABLE public.audit_logs ADD CONSTRAINT test_block CHECK (action <> 'fax_sent') NOT VALID`);
    try {
      expect((await post(sendBody(document), faxDeps({ db: client }))).status).toBe(500);
      expect(events).toEqual([]);
      expect(await faxes()).toEqual([]);
    } finally {
      await db.exec(`ALTER TABLE public.audit_logs DROP CONSTRAINT test_block`);
    }
  });

  it('says plainly when faxing is not set up, and when the sign-in fails', async () => {
    const document = await seedDocument(contact);
    expect(await post({ action: 'status' }, faxDeps({}, null))).toEqual({ status: 200, body: { configured: false, fax_number: null } });
    expect(await post(sendBody(document), faxDeps({}, null))).toMatchObject({ status: 409, body: { code: 'not_set_up' } });
    expect(await post(sendBody(document), faxDeps({}, async () => { throw new Error('401'); }))).toMatchObject({ status: 502, body: { code: 'unreachable' } });
    expect(await faxes()).toEqual([]);
  });
});

describe('fax-sync', () => {
  it('without a provider is a success that does nothing', async () => {
    expect(await sync(syncDeps({ open: null }))).toEqual({ status: 200, body: { ok: true, configured: false } });
  });

  it('settles a sent fax, then deletes the provider copy', async () => {
    await post(sendBody(await seedDocument(contact)));
    provider.records.set('p-1', record('p-1', { status: 'IN_PROGRESS' }));
    expect((await sync()).body).toMatchObject({ settled: 0, cleared: 0 });
    provider.records.set('p-1', record('p-1', { pages: null }));
    expect((await sync()).body).toMatchObject({ settled: 0 }); // the page count may still arrive
    provider.records.set('p-1', record('p-1', { pages: 3 }));
    expect((await sync()).body).toMatchObject({ settled: 1, cleared: 1, problems: 0 });
    expect(await faxes()).toMatchObject([{ status: 'delivered', pages: 3 }]);
    expect(events.filter((e) => e.startsWith('delete'))).toEqual(['delete p-1']);
  });

  it('finds an unanswered send by its label, and never sends', async () => {
    provider.send = { status: 'unknown' };
    const body = sendBody(await seedDocument(contact));
    await post(body);
    events = [];
    await sync();
    expect((await faxes())[0].status).toBe('unknown');
    provider.outbound = [record('p-9', { rowId: body.request_id, status: 'FAILURE', errorType: 'CONNECTION_ERROR' })];
    expect((await sync()).body).toMatchObject({ settled: 1 });
    expect(await faxes()).toMatchObject([{ status: 'failed', failure_code: 'no_connection', provider_fax_id: 'p-9' }]);
    expect(events.filter((e) => e.startsWith('send'))).toEqual([]);
  });

  it('takes a received fax in once, encrypted, and only then deletes the provider copy', async () => {
    provider.inbound = [record('in-1')];
    provider.files.set('in-1', PDF);
    expect((await sync()).body).toMatchObject({ received: 1, cleared: 1 });
    expect((await sync()).body).toMatchObject({ received: 0, cleared: 0 });
    expect(events).toEqual(['file in-1', 'store', 'delete in-1']);
    const [row] = await faxes();
    expect(row).toMatchObject({ direction: 'inbound', status: 'received', remote_number: '+15555550177', contact_id: null });
    const stored = objects.get(row.storage_path as string)!;
    expect(new TextDecoder('latin1').decode(stored)).not.toContain('%PDF');
    expect(await decryptDocument(stored, row.encryption_iv as string, KEY)).toEqual(PDF);
  });

  it('a fax it could not store keeps the provider copy and is taken in next time', async () => {
    provider.inbound = [record('in-1')];
    provider.files.set('in-1', PDF);
    expect((await sync(syncDeps({ putObject: async () => { throw new Error('storage down'); } }))).body).toMatchObject({ received: 0, cleared: 0, problems: 1 });
    expect(events).toEqual(['file in-1']);
    expect((await sync()).body).toMatchObject({ received: 1, cleared: 1 });
  });

  it('shows a fax it cannot read, says why, and leaves the provider copy', async () => {
    provider.inbound = [record('cut'), record('big'), record('none', { hasFile: false }), record('dropped', { hasFile: false, status: 'FAILURE' })];
    provider.files.set('cut', new TextEncoder().encode('%PDF-1.4 pag'));
    provider.files.set('big', 'too_large');
    expect((await sync()).body).toMatchObject({ received: 0, unreadable: 3, cleared: 0 });
    expect((await faxes()).map((f) => [f.provider_fax_id, f.failure_code]).sort()).toEqual([['big', 'too_large'], ['cut', 'not_a_pdf'], ['none', 'no_pages']]);
    provider.files.set('cut', PDF);
    expect((await sync()).body).toMatchObject({ received: 1, unreadable: 0, cleared: 1 });
  });

  it('one part failing does not stop the others', async () => {
    await post(sendBody(await seedDocument(contact)));
    provider.records.set('p-1', record('p-1'));
    provider.listFails = true;
    expect((await sync()).body).toMatchObject({ ok: true, settled: 1, cleared: 1, problems: 1 });
  });

  it('a PDF must have its end', () => {
    expect(wholePdf(PDF)).toBe(true);
    expect(wholePdf(PDF.subarray(0, 12))).toBe(false);
    expect(wholePdf(new TextEncoder().encode('MZ %%EOF'))).toBe(false);
  });
});

describe('crm-fax: a received fax, and the confirmation page', () => {
  async function received(): Promise<string> {
    provider.inbound = [record('in-1')];
    provider.files.set('in-1', PDF);
    await sync();
    return (await faxes())[0].id as string;
  }

  it('opens the pages as plain bytes, recorded first', async () => {
    const id = await received();
    const res = await createCrmFaxHandler(faxDeps())(edgeRequest({ headers: CREDENTIALS.owner, body: { action: 'view', fax_id: id } }));
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
    expect((await db.query(`SELECT 1 FROM public.audit_logs WHERE action = 'fax_viewed'`)).rows).toHaveLength(1);
    expect((await post({ action: 'view', fax_id: randomUUID() })).status).toBe(404);
  });

  it('files or dismisses, once', async () => {
    const id = await received();
    expect((await post({ action: 'file', fax_id: id, contact_id: contact, filename: 'a/b', folder_path: '/Faxes/' })).body.code).toBe('invalid_name');
    const filed = await post({ action: 'file', fax_id: id, contact_id: contact, filename: 'Fax', folder_path: '/Faxes/' });
    expect(filed).toMatchObject({ status: 200, body: { document_id: expect.any(String) } });
    expect(await post({ action: 'dismiss', fax_id: id })).toMatchObject({ status: 409, body: { code: 'already_handled' } });
  });

  it('makes a confirmation page for a delivered fax only', async () => {
    const body = sendBody(await seedDocument(contact));
    await post(body);
    expect((await post({ action: 'confirmation', fax_id: body.request_id })).status).toBe(404);
    provider.records.set('p-1', record('p-1', { pages: 3 }));
    await sync();
    const res = await createCrmFaxHandler(faxDeps())(edgeRequest({ headers: CREDENTIALS.owner, body: { action: 'confirmation', fax_id: body.request_id } }));
    expect((await PDFDocument.load(await res.arrayBuffer())).getPageCount()).toBe(1);
  });

  it('states what was not reported, and prints any name', () => {
    const lines = confirmationLines({ document_name: 'x', remote_number: '+15555550142', pages: null, completed_at: null, created_at: '2026-12-22T10:00:00Z', provider_fax_id: null }, '+15555550100', 'Example Co');
    expect(Object.fromEntries(lines)).toMatchObject({ To: '(555) 555-0142', Pages: 'Not reported', Delivered: 'Not reported', Sent: '2026-12-22 10:00 UTC' });
    expect(printable('Договор é.pdf')).toBe('??????? é.pdf');
  });
});

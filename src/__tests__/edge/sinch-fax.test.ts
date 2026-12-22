// @vitest-environment node
// The fax provider's client, over a fake fetch: what it asks, what it makes of each answer,
// and that a send is asked once.
import { describe, expect, it, vi } from 'vitest';
import { formatFaxNumber, normalizeFaxNumber } from '../../../supabase/functions/_shared/fax-number';
import {
  failureOf, faxSendBody, FAX_RECEIVE_MAX_BYTES, openSinch, readSinchConfig, SINCH_TOKEN_URL, SinchError, type SinchConfig,
} from '../../../supabase/functions/_shared/sinch-fax';

const CONFIG: SinchConfig = { projectId: 'project-1', keyId: 'key-1', keySecret: 'provider-secret-0123456789', faxNumber: '+15555550100' };
const answer = (status: number, body: unknown = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

type Call = { url: string; init: RequestInit };
/** A session whose calls after the sign-in are answered by `respond`. */
async function session(respond: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const s = await openSinch(CONFIG, async (url, init = {}) => {
    if (url === SINCH_TOKEN_URL) return answer(200, { access_token: 'session-1' });
    calls.push({ url, init });
    return respond({ url, init }, calls.length);
  });
  return { s, calls };
}
const PDF = new TextEncoder().encode('%PDF-1.4 pages %%EOF');
const SEND = { rowId: 'row-1', to: '+15555550142', header: 'Example Co', pdf: PDF };

describe('numbers', () => {
  it('takes a US or Canadian number typed any usual way', () => {
    for (const typed of ['(555) 555-0142', '555.555.0142', '1 555 555 0142', '+1 555-555-0142', '5555550142']) {
      expect([typed, normalizeFaxNumber(typed)]).toEqual([typed, '+15555550142']);
    }
    expect(formatFaxNumber('+15555550142')).toBe('(555) 555-0142');
    expect(formatFaxNumber('+442079460000')).toBe('+442079460000');
  });

  it('refuses another country, an overseas area code that shares +1, and anything else', () => {
    for (const typed of ['+44 20 7946 0000', '+5555550142', '876 555 0142', '1 809 555 0142', '155 555 0142', '555 155 0142', '555-0142', '555 555 0142 x5', '', null, 5555550142]) {
      expect([typed, normalizeFaxNumber(typed)]).toEqual([typed, null]);
    }
  });
});

describe('the settings', () => {
  const all: Record<string, string> = { SINCH_PROJECT_ID: 'p', SINCH_KEY_ID: 'k', SINCH_KEY_SECRET: 's', SINCH_FAX_NUMBER: '(555) 555-0100' };
  it('needs all four, and reads the number however it was typed', () => {
    expect(readSinchConfig((n) => all[n])).toEqual({ projectId: 'p', keyId: 'k', keySecret: 's', faxNumber: '+15555550100' });
    for (const missing of Object.keys(all)) expect(readSinchConfig((n) => (n === missing ? ' ' : all[n]))).toBeNull();
    expect(readSinchConfig((n) => (n === 'SINCH_FAX_NUMBER' ? 'our fax' : all[n]))).toBeNull();
  });
});

describe('send', () => {
  it('asks once with the row label, the header and the file, and follows no redirect', async () => {
    const { s, calls } = await session(() => answer(200, { id: 'fax-1' }));
    expect(await s.send({ ...SEND, header: 'H'.repeat(80) })).toEqual({ status: 'accepted', providerId: 'fax-1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('manual');
    const body = JSON.parse(new TextDecoder().decode(calls[0].init.body as Uint8Array));
    expect(body).toMatchObject({ to: '+15555550142', from: '+15555550100', headerText: 'H'.repeat(50), labels: { crm_fax_id: 'row-1' } });
    expect(atob(body.files[0].file)).toBe('%PDF-1.4 pages %%EOF');
  });

  it('encodes a file longer than one chunk whole', () => {
    const pdf = Uint8Array.from({ length: 0x6000 * 2 + 5 }, (_, i) => i % 251);
    const body = JSON.parse(new TextDecoder().decode(faxSendBody({ to: 'x' }, pdf)));
    expect(Uint8Array.from(atob(body.files[0].file), (c) => c.charCodeAt(0))).toEqual(pdf);
  });

  it.each([[400, 'not_accepted'], [401, 'not_accepted'], [402, 'no_credit'], [413, 'file_refused'], [422, 'number_refused'], [429, 'busy_service']])(
    'a %i is a refusal: %s', async (status, code) => {
      const { s, calls } = await session(() => answer(status));
      expect(await s.send(SEND)).toEqual({ status: 'refused', code });
      expect(calls).toHaveLength(1);
    });

  it('anything unclear is unknown, and is never asked again', async () => {
    const unclear: (() => Response | Promise<Response>)[] = [
      () => answer(500), () => answer(503), () => answer(302), () => answer(200, 'not json'), () => answer(200, {}),
      () => Promise.reject(new Error('connection reset')),
    ];
    for (const respond of unclear) {
      const { s, calls } = await session(respond);
      expect(await s.send(SEND)).toEqual({ status: 'unknown' });
      expect(calls).toHaveLength(1);
    }
  });
});

describe('reads', () => {
  const fax = (id: string, over: Record<string, unknown> = {}) => ({ id, direction: 'INBOUND', status: 'COMPLETED', ...over });

  it('a refused sign-in throws and says nothing of the credentials', async () => {
    const err = await openSinch(CONFIG, async () => answer(401)).catch((e: Error) => e);
    expect(err).toBeInstanceOf(SinchError);
    expect((err as Error).message).toBe('Sinch sign-in answered 401');
  });

  it('reads every page, whichever number the first one has', async () => {
    const { s, calls } = await session((_c, n) => answer(200, { faxes: [fax(`f${n}`)], page: 0, totalPages: 2, totalItems: 2 }));
    const { faxes } = await s.list('INBOUND', new Date('2026-12-01T00:00:00Z'));
    expect(faxes.map((f) => f.id)).toEqual(['f1', 'f2']);
    expect(new URL(calls[1].url).searchParams.get('page')).toBe('1');
    expect(new URL(calls[0].url).searchParams.get('createTime>')).toBe('2026-12-01T00:00:00.000Z');
  });

  it('never hands back a short list as a whole one', async () => {
    const repeated = await session(() => answer(200, { faxes: [fax('f1')], page: 1, totalPages: 2, totalItems: 2 }));
    await expect(repeated.s.list('INBOUND', new Date())).rejects.toThrow('Sinch list');
    const short = await session(() => answer(200, { faxes: [fax('f1')], page: 1, totalPages: 1, totalItems: 5 }));
    await expect(short.s.list('INBOUND', new Date())).rejects.toThrow('Sinch list');
    const broken = await session(() => answer(200, { totalPages: 3 }));
    await expect(broken.s.list('INBOUND', new Date())).rejects.toThrow('Sinch list');
  });

  it('counts a record it cannot read, and leaves out the other direction', async () => {
    const { s } = await session(() => answer(200, { faxes: [fax('f1'), fax('f2', { status: 'ODD' }), fax('f3', { direction: 'OUTBOUND' })], totalPages: 1 }));
    expect(await s.list('INBOUND', new Date())).toMatchObject({ faxes: [{ id: 'f1' }], unreadable: 1 });
  });

  it('stops a file at the cap, whatever its length header says', async () => {
    const chunk = new Uint8Array(5 * 1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({ pull: (c) => { sent += chunk.length; c.enqueue(chunk); } });
    const { s } = await session(() => new Response(stream));
    expect(await s.file('f1')).toBe('too_large');
    expect(sent).toBeLessThan(FAX_RECEIVE_MAX_BYTES + 3 * chunk.length);
  });

  it('a copy already gone counts as deleted; any other failure does not', async () => {
    await expect((await session(() => answer(404))).s.deleteFile('f1')).resolves.toBeUndefined();
    await expect((await session(() => answer(500))).s.deleteFile('f1')).rejects.toThrow('Sinch file delete answered 500');
  });

  it('names each kind of failure', () => {
    expect(['DOCUMENT_CONVERSION_ERROR', 'CONNECTION_ERROR', 'FAX_ERROR', 'OTHER', null].map(failureOf)).toEqual([
      'conversion', 'no_connection', 'transmission', 'not_delivered', 'not_delivered',
    ]);
  });
});
vi.setConfig({ testTimeout: 30_000 });

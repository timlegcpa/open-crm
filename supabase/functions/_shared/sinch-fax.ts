// The one client of the Sinch Fax API (v3), the optional fax provider.
//
// A SEND IS ASKED ONCE. Sinch documents no idempotency key, so a repeat can print a
// client's pages on a stranger's machine twice. `send` never retries and never follows a
// redirect, and an answer that does not say what happened is 'unknown', which is its own
// outcome and never "it did not go".
//
// Reads throw SinchError on anything but a clear answer: a list that could not be read to
// its end is never handed back as the whole of it.
//
// There is no webhook. Sinch does not sign its callbacks, so a public endpoint for them
// would believe anyone; fax-sync asks instead.

export const SINCH_FAX_API = 'https://fax.api.sinch.com/v3';
export const SINCH_TOKEN_URL = 'https://auth.sinch.com/oauth2/token';
/** The label that carries our row's id, so a send with no answer can be found again. */
export const FAX_LABEL = 'crm_fax_id';
/** The longest page header Sinch takes. */
export const FAX_HEADER_MAX = 50;
/** What the documents bucket holds, less the 16 bytes encryption adds. */
export const FAX_RECEIVE_MAX_BYTES = 25 * 1024 * 1024;

const PAGE_SIZE = 1000;
const MAX_PAGES = 50;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SinchConfig {
  projectId: string;
  keyId: string;
  keySecret: string;
  /** The number faxes are sent from, as +1 and ten digits. */
  faxNumber: string;
}

export interface SinchFax {
  id: string;
  status: 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILURE';
  from: string | null;
  pages: number | null;
  errorType: string | null;
  hasFile: boolean;
  completedAt: string | null;
  createdAt: string | null;
  /** Our row's id, from the label a send carries. */
  rowId: string | null;
}

/** Why a fax did not go or did not arrive, as our own codes (faxes.failure_code). */
export type FaxFailure =
  | 'no_credit' | 'file_refused' | 'number_refused' | 'busy_service' | 'not_accepted'
  | 'conversion' | 'no_connection' | 'transmission' | 'not_delivered';

export type FaxSendOutcome =
  | { status: 'accepted'; providerId: string }
  | { status: 'refused'; code: FaxFailure }
  | { status: 'unknown' };

export interface SinchSession {
  send(input: { rowId: string; to: string; header: string; pdf: Uint8Array }): Promise<FaxSendOutcome>;
  get(id: string): Promise<SinchFax>;
  list(direction: 'OUTBOUND' | 'INBOUND', since: Date): Promise<{ faxes: SinchFax[]; unreadable: number }>;
  /** A received fax's PDF. 'too_large' is an answer: asking again will not shrink it. */
  file(id: string): Promise<Uint8Array | 'too_large'>;
  /** Deletes Sinch's copy of the pages. A copy already gone counts as deleted. */
  deleteFile(id: string): Promise<void>;
}

/** The message holds the step and the status only, never a number or a name. */
export class SinchError extends Error {
  constructor(step: string, readonly status: number) {
    super(`Sinch ${step} answered ${status === 0 ? 'nothing' : status}`);
    this.name = 'SinchError';
  }
}

/** The four settings, or null when any is missing: faxing is then not set up. */
export function readSinchConfig(get: (name: string) => string | undefined): SinchConfig | null {
  const value = (name: string) => get(name)?.trim() ?? '';
  const [projectId, keyId, keySecret] = [value('SINCH_PROJECT_ID'), value('SINCH_KEY_ID'), value('SINCH_KEY_SECRET')];
  const digits = value('SINCH_FAX_NUMBER').replace(/[\s().-]/g, '');
  const faxNumber = /^\+[1-9]\d{7,14}$/.test(digits) ? digits : /^1?[2-9]\d{9}$/.test(digits) ? `+1${digits.slice(-10)}` : '';
  return projectId && keyId && keySecret && faxNumber ? { projectId, keyId, keySecret, faxNumber } : null;
}

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
const time = (v: unknown): string | null => {
  const at = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};
const validId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 100;

/** Sinch's record of a fax, or null when it is not one we can read. */
export function readSinchFax(raw: unknown): SinchFax | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!validId(r.id)) return null;
  if (r.status !== 'QUEUED' && r.status !== 'IN_PROGRESS' && r.status !== 'COMPLETED' && r.status !== 'FAILURE') return null;
  const labels = typeof r.labels === 'object' && r.labels !== null ? (r.labels as Record<string, unknown>) : {};
  return {
    id: r.id,
    status: r.status,
    from: text(r.from, 40),
    pages: Number.isInteger(r.numberOfPages) && (r.numberOfPages as number) >= 0 ? (r.numberOfPages as number) : null,
    errorType: text(r.errorType, 60),
    hasFile: r.hasFile === true,
    completedAt: time(r.completedTime),
    createdAt: time(r.createTime),
    rowId: text(labels[FAX_LABEL], 60),
  };
}

/** Why a fax Sinch accepted did not arrive. */
export function failureOf(errorType: string | null): FaxFailure {
  if (errorType === 'DOCUMENT_CONVERSION_ERROR') return 'conversion';
  if (errorType === 'CONNECTION_ERROR') return 'no_connection';
  if (errorType === 'FAX_ERROR') return 'transmission';
  return 'not_delivered';
}

/** The answers that say why nothing went out. Every other one but a 2xx is 'unknown'. */
const REFUSED: Readonly<Record<number, FaxFailure>> = {
  400: 'not_accepted', 401: 'not_accepted', 402: 'no_credit', 403: 'not_accepted', 404: 'not_accepted',
  413: 'file_refused', 415: 'not_accepted', 422: 'number_refused', 429: 'busy_service',
};

/**
 * The send request as bytes, the file base64-encoded straight into place: built as strings,
 * a large PDF is held several times over on the way to the wire.
 */
export function faxSendBody(fields: Record<string, unknown>, pdf: Uint8Array): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const head = enc.encode(`${JSON.stringify(fields).slice(0, -1)},"files":[{"fileType":"PDF","file":"`);
  const tail = enc.encode('"}]}');
  const out = new Uint8Array(head.length + 4 * Math.ceil(pdf.length / 3) + tail.length);
  out.set(head);
  let at = head.length;
  const CHUNK = 0x6000; // a multiple of three, so only the last chunk is padded
  for (let i = 0; i < pdf.length; i += CHUNK) {
    const encoded = enc.encode(btoa(String.fromCharCode(...pdf.subarray(i, i + CHUNK))));
    out.set(encoded, at);
    at += encoded.length;
  }
  out.set(tail, at);
  return out;
}

/** Signs in and answers a session. Throws SinchError when the sign-in is refused: nothing has been sent. */
export async function openSinch(config: SinchConfig, fetchImpl: FetchLike = fetch): Promise<SinchSession> {
  async function ask(step: string, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    try {
      return await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new SinchError(step, 0);
    }
  }
  const readJson = (res: Response): Promise<unknown> => res.json().catch(() => null);

  const signIn = await ask('sign-in', SINCH_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${config.keyId}:${config.keySecret}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  }, 15_000);
  const token = signIn.ok ? ((await readJson(signIn)) as { access_token?: unknown } | null)?.access_token : null;
  if (typeof token !== 'string' || !token) throw new SinchError('sign-in', signIn.status);

  const auth = { Authorization: `Bearer ${token}` };
  const base = `${SINCH_FAX_API}/projects/${encodeURIComponent(config.projectId)}/faxes`;
  const one = (id: string, rest = '') => `${base}/${encodeURIComponent(id)}${rest}`;

  return {
    async send({ rowId, to, header, pdf }) {
      const body = faxSendBody({
        to,
        from: config.faxNumber,
        headerText: header.slice(0, FAX_HEADER_MAX),
        headerPageNumbers: true,
        // An adopter may be anywhere, so the printed time names no local zone.
        headerTimeZone: 'UTC',
        labels: { [FAX_LABEL]: rowId },
      }, pdf);
      let res: Response;
      try {
        res = await ask('send', base, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body }, 90_000);
      } catch {
        return { status: 'unknown' };
      }
      if (res.ok) {
        const id = ((await readJson(res)) as { id?: unknown } | null)?.id;
        // Taken, under an id we cannot read: fax-sync finds it by its label.
        return validId(id) ? { status: 'accepted', providerId: id } : { status: 'unknown' };
      }
      const code = REFUSED[res.status];
      return code ? { status: 'refused', code } : { status: 'unknown' };
    },

    async get(id) {
      const res = await ask('status', one(id), { headers: auth }, 20_000);
      const fax = res.ok ? readSinchFax(await readJson(res)) : null;
      if (!fax || fax.id !== id) throw new SinchError('status', res.status);
      return fax;
    },

    async list(direction, since) {
      const faxes = new Map<string, SinchFax>();
      const seen = new Set<string>();
      let unreadable = 0;
      let firstPage: number | null = null;
      for (let n = 0; n < MAX_PAGES; n++) {
        const q = new URLSearchParams({ direction, pageSize: String(PAGE_SIZE) });
        // `createTime>=...` is Sinch's own spelling of the filter.
        q.append('createTime>', since.toISOString());
        if (firstPage !== null) q.set('page', String(firstPage + n));
        const res = await ask('list', `${base}?${q}`, { headers: auth }, 30_000);
        const body = (res.ok ? await readJson(res) : null) as
          { faxes?: unknown; page?: unknown; totalPages?: unknown; totalItems?: unknown } | null;
        if (!body) throw new SinchError('list', res.status);
        // A project with no faxes in the window may leave the list out.
        const rows = body.faxes ?? (Number(body.totalPages ?? 0) === 0 ? [] : null);
        if (!Array.isArray(rows)) throw new SinchError('list', res.status);
        const before = seen.size;
        for (const raw of rows) {
          const r = raw as { id?: unknown; direction?: unknown } | null;
          seen.add(validId(r?.id) ? r.id : `unnamed ${seen.size}`);
          const fax = readSinchFax(raw);
          if (!fax || (r?.direction !== 'INBOUND' && r?.direction !== 'OUTBOUND')) unreadable++;
          else if (r.direction === direction) faxes.set(fax.id, fax);
        }
        // A repeated or empty later page means the list was not read to its end.
        if (n > 0 && seen.size === before) throw new SinchError('list', res.status);
        // Whether the first page is 0 or 1 is not documented; the first answer says.
        if (firstPage === null) firstPage = Number(body.page) === 0 ? 0 : 1;
        if (n + 1 >= Number(body.totalPages ?? 1)) {
          if (seen.size < Number(body.totalItems ?? 0)) throw new SinchError('list', res.status);
          return { faxes: [...faxes.values()], unreadable };
        }
      }
      throw new SinchError('list', 200);
    },

    async file(id) {
      const res = await ask('file', one(id, '/file'), { headers: { ...auth, Accept: 'application/pdf' } }, 60_000);
      if (!res.ok || !res.body) throw new SinchError('file', res.status);
      if (Number(res.headers.get('content-length') ?? 0) > FAX_RECEIVE_MAX_BYTES) return 'too_large';
      // Counted as it arrives: the length header is optional.
      const parts: Uint8Array[] = [];
      let total = 0;
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > FAX_RECEIVE_MAX_BYTES) {
            await reader.cancel();
            return 'too_large';
          }
          parts.push(value);
        }
      } catch {
        throw new SinchError('file', 0);
      }
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const part of parts) {
        bytes.set(part, at);
        at += part.byteLength;
      }
      return bytes;
    },

    async deleteFile(id) {
      const res = await ask('file delete', one(id, '/file'), { method: 'DELETE', headers: auth }, 20_000);
      if (!res.ok && res.status !== 404) throw new SinchError('file delete', res.status);
    },
  };
}

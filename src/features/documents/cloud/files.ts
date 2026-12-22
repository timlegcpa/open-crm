import { ALLOWED_TYPES, MAX_FILE_SIZE, TYPE_EXTENSIONS } from '../lib/documentNames';

/**
 * What a cloud pick may bring in, and the type each file is declared as.
 *
 * Neither picker hands over a browser File: Dropbox gives a name and a link, Google its own
 * type for each file. The upload checks (validateUploadFiles, then the server) hold the
 * declared type against the file's bytes, so it is taken from the same list they use, never
 * from the server that sent the bytes.
 */

/** Google's own files have no bytes of their own; each is exported to a type we accept. */
const GOOGLE_EXPORTS: Record<string, string> = {
  'application/vnd.google-apps.document': 'application/pdf',
  'application/vnd.google-apps.spreadsheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.google-apps.presentation': 'application/pdf',
};

export const googleExportType = (mimeType: string): string | null => (Object.hasOwn(GOOGLE_EXPORTS, mimeType) ? GOOGLE_EXPORTS[mimeType] : null);

/** ".pdf", ".jpg"...: what the Dropbox window may show. */
export const PICKABLE_EXTENSIONS: string[] = ALLOWED_TYPES.flatMap((type) => (TYPE_EXTENSIONS[type] ?? []).map((ext) => `.${ext}`));

/** The types the Google window may show: ours, and Google's own that export to one of ours. */
export const GOOGLE_PICKABLE_TYPES: string[] = [...ALLOWED_TYPES, ...Object.keys(GOOGLE_EXPORTS)];

/** The accepted type a file name declares, or null. */
export function typeFromName(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return ALLOWED_TYPES.find((type) => TYPE_EXTENSIONS[type]?.includes(extension)) ?? null;
}

/** The name with an extension of `type`: "Budget" becomes "Budget.xlsx". */
export function nameWithExtension(name: string, type: string): string {
  return typeFromName(name) === type ? name : `${name}.${TYPE_EXTENSIONS[type]?.[0] ?? 'bin'}`;
}

/** Why a pick failed, in words for the client. Any other error is shown as a plain "try again". */
export class CloudFileError extends Error {}

export const NOT_DOWNLOADED = 'could not be downloaded';
export const UNSUPPORTED = 'unsupported file type';
export const TOO_LARGE = `over the ${Math.round(MAX_FILE_SIZE / (1024 * 1024))} MB limit`;

/** What stops a run. `signIn` ends all of it; `choosing` (which signIn also ends) only the picking. */
export interface PickRun {
  /** The account that clicked signed out, or another took its place. */
  signIn: AbortSignal;
  /** The page was left, or signIn: close the provider's window. */
  choosing: AbortSignal;
  /** The run is over, however it went: nothing of it needs stopping any more. */
  over: AbortSignal;
}

/**
 * A download's body, refused as soon as it passes the upload limit: a declared size can be
 * missing or wrong, and a video picked by mistake must not be read into memory. An abort
 * stops the read and throws.
 */
export async function readCapped(response: Response, signal: AbortSignal, maxBytes = MAX_FILE_SIZE): Promise<Blob> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new CloudFileError(TOO_LARGE);
  }
  if (!response.body) return new Blob([]);
  const reader = response.body.getReader();
  const parts: BlobPart[] = [];
  let total = 0;
  // Cancelling ends a read that is waiting for bytes; the check after it then throws.
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', stop);
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return new Blob(parts);
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new CloudFileError(TOO_LARGE);
      }
      parts.push(value);
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

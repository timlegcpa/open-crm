// What the document and folder tools accept: a file sent as base64, a folder path, a name.
// Pure, and checked again by the tables' own CHECKs; here so a refusal can say what is
// wrong before anything is decoded, encrypted or stored.

import { base64ToBytes } from '../_shared/crypto.ts';
import { verifyMagicBytes } from '../_shared/magic-bytes.ts';
import { officeFileRefused } from '../_shared/office-file.ts';
import { isFolderPath } from '../encrypt-document/handler.ts';

/** The largest file the connector takes. As base64 it fits handler.ts's MAX_BODY_BYTES. */
export const MAX_AGENT_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Where an upload lands when no folder is named. */
export const DEFAULT_UPLOAD_FOLDER = '/Added by assistant/';

/** The type each extension is held to. The bytes must then match it (magic-bytes.ts). */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  doc: 'application/msword',
  csv: 'text/csv',
  txt: 'text/plain',
};
export const UPLOAD_EXTENSIONS = Object.keys(MIME_BY_EXTENSION);

const HIDDEN = /\p{Cf}/u;
// deno-lint-ignore no-control-regex -- refusing control characters is the point
const SEPARATOR_OR_CONTROL = /[/\\\u0000-\u001f\u007f]/;

/** One path segment as the owner's own screens accept it, or null. */
function cleanName(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > max || name === '.' || name === '..') return null;
  return SEPARATOR_OR_CONTROL.test(name) || HIDDEN.test(name) ? null : name;
}
export const cleanFileName = (value: unknown): string | null => cleanName(value, 255);
export const cleanFolderName = (value: unknown): string | null => cleanName(value, 100);

/** '/' or '/a/b/', every level a name a folder may have. A missing outer slash is forgiven. */
export function cleanFolderPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let path = value.trim();
  if (!path.startsWith('/')) path = `/${path}`;
  if (!path.endsWith('/')) path = `${path}/`;
  if (!isFolderPath(path)) return null;
  const levels = path.slice(1, -1).split('/');
  return path === '/' || levels.every((l) => cleanFolderName(l) === l) ? path : null;
}

export interface AgentUpload {
  filename: string;
  extension: string;
  mimeType: string;
  folderPath: string;
  bytes: Uint8Array;
}

/** The file a tool call carries, checked, or the sentence that says what is wrong with it. */
export async function readAgentUpload(args: Record<string, unknown>): Promise<AgentUpload | { error: string }> {
  const filename = cleanFileName(args.filename);
  if (!filename) return { error: 'filename must be a plain file name of 1 to 255 characters, with no folders in it.' };
  const dot = filename.lastIndexOf('.');
  const extension = dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
  if (!Object.hasOwn(MIME_BY_EXTENSION, extension)) return { error: `filename must end in one of: ${UPLOAD_EXTENSIONS.join(', ')}.` };
  const mimeType = MIME_BY_EXTENSION[extension];

  const folderPath = args.folder_path === undefined || args.folder_path === null ? DEFAULT_UPLOAD_FOLDER : cleanFolderPath(args.folder_path);
  if (!folderPath) return { error: PATH_RULE };

  if (typeof args.content_base64 !== 'string' || args.content_base64 === '') return { error: 'content_base64 is required: the whole file, base64-encoded.' };
  const encoded = args.content_base64.replace(/[\r\n]/g, '');
  // The size is known from the length, so an oversized file is refused before it is decoded.
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  if ((encoded.length / 4) * 3 - padding > MAX_AGENT_UPLOAD_BYTES) return { error: 'That file is larger than 10 MB. The owner can upload a larger one in the CRM.' };
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return { error: 'content_base64 is not valid base64.' };
  const bytes = base64ToBytes(encoded);
  if (bytes.byteLength === 0) return { error: 'The file is empty.' };

  if (!verifyMagicBytes(mimeType, bytes)) return { error: `The contents of that file are not a .${extension} file.` };
  if (await officeFileRefused(mimeType, bytes)) {
    return { error: 'That Office file holds macros, is locked with a password, or cannot be read. Save a plain copy, or a PDF, and upload that.' };
  }
  return { filename, extension, mimeType, folderPath, bytes };
}

export const PATH_RULE =
  'A folder path looks like "/Contracts/" or "/Contracts/Signed/": 200 characters at most, each folder name 100 at most, and no backslash or hidden characters. "/" is the top level.';

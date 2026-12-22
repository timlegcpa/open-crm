// The one door to a stored document's bytes. Every function that opens an object in
// client-documents, signs a link to one, or opens an e-sign working copy does it here, and
// the door first asks the database whether a virus was found in it (document_object_locked,
// 0026). src/__tests__/documentDoor.test.ts fails when any other file reads a stored object.
//
// Only a virus found locks a file. One nobody has scanned opens, so a CRM without a scanner
// works as if this were not here. A question the database cannot answer is an error, never a
// yes.

import { HttpError } from './handler.ts';

export type DocumentBucket = 'client-documents' | 'esign-working';

export const DOCUMENT_LOCKED = 'document_locked';
/** What a client is told too, so it says nothing of why. The owner sees why beside the file. */
export const DOCUMENT_LOCKED_MESSAGE = "This file can't be opened.";

/** The slice of a Supabase service client the door calls. */
export interface DoorClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
  storage: {
    from(bucket: string): {
      download(path: string): PromiseLike<{ data: Blob | null; error: unknown }>;
      createSignedUrl(path: string, seconds: number): PromiseLike<{ data: { signedUrl: string } | null; error: unknown }>;
    };
  };
}

export interface DocumentDoor {
  /** The object as stored. Throws HttpError 423 when it is locked, and on any failure. */
  read(path: string, bucket?: DocumentBucket): Promise<Uint8Array>;
  /** A link to a client-documents object. Throws as read does. */
  sign(path: string, seconds: number): Promise<string>;
}

export const isDocumentLocked = (err: unknown): boolean => err instanceof HttpError && err.code === DOCUMENT_LOCKED;

export function createDocumentDoor(client: DoorClient): DocumentDoor {
  async function ask(bucket: DocumentBucket, path: string): Promise<void> {
    const { data, error } = await client.rpc('document_object_locked', { p_bucket: bucket, p_path: path });
    if (error) throw error;
    if (data !== false) throw new HttpError(423, DOCUMENT_LOCKED_MESSAGE, DOCUMENT_LOCKED);
  }
  return {
    async read(path, bucket = 'client-documents') {
      await ask(bucket, path);
      const { data, error } = await client.storage.from(bucket).download(path);
      if (error || !data) throw error ?? new Error('the stored object is empty');
      return new Uint8Array(await data.arrayBuffer());
    },
    async sign(path, seconds) {
      await ask('client-documents', path);
      const { data, error } = await client.storage.from('client-documents').createSignedUrl(path, seconds);
      if (error || !data) throw error ?? new Error('no signed link came back');
      return data.signedUrl;
    },
  };
}

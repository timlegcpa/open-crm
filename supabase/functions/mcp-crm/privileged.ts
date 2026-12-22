// The connector's reach beyond the database: the answer key and Storage. Pure over
// injected dependencies (index.ts passes the server's own clients and keys), so vitest runs
// it as it is. Nothing here audits: the mcp_* function each tool calls first has already
// written the record of the act.

import { decryptDocument, decryptPii, encryptDocument, fromBytea } from '../_shared/crypto.ts';
import type { PrivilegedOps } from './tools.ts';

export interface PrivilegedDeps {
  /** PII_ENCRYPTION_KEY; null when unset (an answer then cannot be opened). */
  piiKey: string | null;
  /** DOCUMENT_ENCRYPTION_KEY; null when unset (an encrypted document then cannot be read). */
  documentKey: string | null;
  /** The bytes of an object in the client-documents bucket, through the document door. Throws on any failure. */
  download(path: string): Promise<Uint8Array>;
  /** Store an object in the client-documents bucket, never overwriting one. Throws on any failure. */
  upload(path: string, bytes: Uint8Array): Promise<void>;
}

export function createPrivilegedOps(deps: PrivilegedDeps): PrivilegedOps {
  return {
    async openAnswer(ciphertext) {
      if (!deps.piiKey) throw new Error('PII_ENCRYPTION_KEY is not set');
      return await decryptPii(fromBytea(ciphertext), deps.piiKey);
    },

    async readDocument(doc) {
      const bytes = await deps.download(doc.storage_path);
      if (doc.encryption_status === 'none') return bytes;
      if (!deps.documentKey) throw new Error('DOCUMENT_ENCRYPTION_KEY is not set');
      if (!doc.encryption_iv) throw new Error('an encrypted document has no IV');
      return await decryptDocument(bytes, doc.encryption_iv, deps.documentKey);
    },

    async storeDocument(path, plaintext) {
      // Fails closed: with no key, nothing is stored.
      if (!deps.documentKey) throw new Error('DOCUMENT_ENCRYPTION_KEY is not set');
      const { ciphertext, iv } = await encryptDocument(plaintext, deps.documentKey);
      await deps.upload(path, ciphertext);
      return iv;
    },
  };
}

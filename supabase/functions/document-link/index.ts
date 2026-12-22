import { createClient } from '@supabase/supabase-js';
import { supabaseClients } from '../_shared/auth.ts';
import { loadConfig } from '../_shared/config.ts';
import { decryptDocument } from '../_shared/crypto.ts';
import { createDocumentDoor } from '../_shared/document-door.ts';
import { checkPublicLimits } from '../_shared/rate-limit.ts';
import { createDocumentLinkHandler, DOCUMENT_LINK_LIMITS } from './handler.ts';

// Deployed with verify_jwt = false: the person opening an emailed link has no session.
const config = loadConfig((name) => Deno.env.get(name));
const { service } = supabaseClients(createClient, config);
const door = createDocumentDoor(service);

Deno.serve(
  createDocumentLinkHandler({
    allowedOrigins: config.allowedOrigins,
    db: service,
    limit: (ip, userAgent) => checkPublicLimits(service, { ...DOCUMENT_LINK_LIMITS, ip, userAgent }),
    async readDocument(doc) {
      const bytes = await door.read(doc.storage_path);
      if (doc.encryption_status === 'none') return bytes;
      const key = Deno.env.get('DOCUMENT_ENCRYPTION_KEY')?.trim();
      if (!key || !doc.encryption_iv) throw new Error('the document cannot be decrypted');
      return await decryptDocument(bytes, doc.encryption_iv, key);
    },
  }),
);

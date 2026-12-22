import { createClient } from '@supabase/supabase-js';
import { authorizeOwner, supabaseClients } from '../_shared/auth.ts';
import { loadConfig } from '../_shared/config.ts';
import { decryptDocument, importAesKey } from '../_shared/crypto.ts';
import { createFaxSender } from '../_shared/fax-send.ts';
import { createOrgLoader } from '../_shared/organization.ts';
import { openSinch, readSinchConfig } from '../_shared/sinch-fax.ts';
import { createCrmFaxHandler } from './handler.ts';

const config = loadConfig((name) => Deno.env.get(name));
const clients = supabaseClients(createClient, config);
const server = clients.service;
const org = createOrgLoader({ db: server, supabaseUrl: config.supabaseUrl });
const sinch = readSinchConfig((name) => Deno.env.get(name));

const DOCUMENT_KEY = Deno.env.get('DOCUMENT_ENCRYPTION_KEY') ?? '';
await importAesKey(DOCUMENT_KEY, 'decrypt');

async function getObject(path: string): Promise<Uint8Array> {
  const { data, error } = await server.storage.from('client-documents').download(path);
  if (error) throw error;
  return new Uint8Array(await data.arrayBuffer());
}
const orgName = async () => (await org.load()).displayName;

Deno.serve(
  createCrmFaxHandler({
    allowedOrigins: config.allowedOrigins,
    authorizeOwner: (token) => authorizeOwner(clients, token),
    db: server,
    faxNumber: sinch?.faxNumber ?? null,
    orgName,
    readPages: async (path, iv) => decryptDocument(await getObject(path), iv, DOCUMENT_KEY),
    sender: createFaxSender({
      db: server,
      open: sinch ? () => openSinch(sinch) : null,
      header: orgName,
      async readDocument(doc) {
        const bytes = await getObject(doc.storage_path);
        if (doc.encryption_status === 'none') return bytes;
        return await decryptDocument(bytes, doc.encryption_iv ?? '', DOCUMENT_KEY);
      },
    }),
  }),
);

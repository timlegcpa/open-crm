import { createClient } from '@supabase/supabase-js';
import { authorizeOwner, supabaseClients } from '../_shared/auth.ts';
import { loadConfig } from '../_shared/config.ts';
import { encryptDocument, importAesKey } from '../_shared/crypto.ts';
import { openSinch, readSinchConfig } from '../_shared/sinch-fax.ts';
import { createFaxSyncHandler } from './handler.ts';

const config = loadConfig((name) => Deno.env.get(name));
const clients = supabaseClients(createClient, config);
const server = clients.service;
const sinch = readSinchConfig((name) => Deno.env.get(name));

const DOCUMENT_KEY = Deno.env.get('DOCUMENT_ENCRYPTION_KEY') ?? '';
await importAesKey(DOCUMENT_KEY, 'encrypt');

Deno.serve(
  createFaxSyncHandler({
    allowedOrigins: config.allowedOrigins,
    cronSecret: Deno.env.get('CRON_SHARED_SECRET'),
    authorizeOwner: (token) => authorizeOwner(clients, token),
    db: server,
    open: sinch ? () => openSinch(sinch) : null,
    encrypt: (bytes) => encryptDocument(bytes, DOCUMENT_KEY),
    async putObject(path, bytes) {
      const { error } = await server.storage
        .from('client-documents')
        .upload(path, bytes, { contentType: 'application/octet-stream', upsert: false });
      if (error) throw error;
    },
    newId: () => crypto.randomUUID(),
    now: () => new Date(),
  }),
);

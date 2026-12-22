import { createClient } from '@supabase/supabase-js';
import { supabaseClients } from '../_shared/auth.ts';
import { loadConfig } from '../_shared/config.ts';
import { decryptDocument } from '../_shared/crypto.ts';
import { createDocumentDoor } from '../_shared/document-door.ts';
import { createScanAlerts } from '../_shared/document-scan-alerts.ts';
import { createOrgLoader } from '../_shared/organization.ts';
import { createOutbound, readOutboundEnv } from '../_shared/outbound.ts';
import { loadOwnerEmail } from '../_shared/owner.ts';
import { checkGlobalLimit } from '../_shared/rate-limit.ts';
import { createDocumentScanHandler, SCAN_FILES_PER_HOUR } from './handler.ts';

// Deployed with verify_jwt = false: the scanner has its own secret and no session.
const config = loadConfig((name) => Deno.env.get(name));
const { service } = supabaseClients(createClient, config);
const door = createDocumentDoor(service);
const org = createOrgLoader({ db: service, supabaseUrl: config.supabaseUrl });
const outbound = createOutbound({ env: readOutboundEnv((name) => Deno.env.get(name)), db: service });
const alerts = createScanAlerts({
  db: service,
  loadOrg: () => org.load(),
  ownerEmail: () => loadOwnerEmail(service),
  sendEmail: (message) => outbound.sendEmail(message),
  siteUrl: config.siteUrl,
});

Deno.serve(
  createDocumentScanHandler({
    allowedOrigins: config.allowedOrigins,
    secret: Deno.env.get('DOCUMENT_SCAN_SECRET'),
    db: service,
    limitFiles: () => checkGlobalLimit(service, { action: 'document_scan.file', max: SCAN_FILES_PER_HOUR, windowMinutes: 60 }),
    async readDocument(doc) {
      const bytes = await door.read(doc.storage_path);
      if (doc.encryption_status === 'none') return bytes;
      const key = Deno.env.get('DOCUMENT_ENCRYPTION_KEY')?.trim();
      if (!key || !doc.encryption_iv) throw new Error('the document cannot be decrypted');
      return await decryptDocument(bytes, doc.encryption_iv, key);
    },
    alertInfected: () => alerts.infected(),
  }),
);

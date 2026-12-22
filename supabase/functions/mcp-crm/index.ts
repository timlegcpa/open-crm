import { createClient } from '@supabase/supabase-js';
import { supabaseClients } from '../_shared/auth.ts';
import { loadConfig } from '../_shared/config.ts';
import { createContactDeleteOps } from '../_shared/contact-delete.ts';
import { createFaxSender } from '../_shared/fax-send.ts';
import { createOrgLoader } from '../_shared/organization.ts';
import { createOutbound, readOutboundEnv } from '../_shared/outbound.ts';
import { loadOwnerEmail } from '../_shared/owner.ts';
import { openSinch, readSinchConfig } from '../_shared/sinch-fax.ts';
import { esignRuntime } from '../esign-finalize-envelope/lib/runtime.ts';
import { createNeedsSendStore } from '../send-needs-list/store.ts';
import { createLogger } from '../_shared/log.ts';
import { createClientOutward } from './client-outward.ts';
import { createEsignArm } from './esign.ts';
import { createPageReader } from './esign-page.ts';
import { lazyPdfTools, pageLibraries } from './esign-page-libraries.ts';
import { createMcpCrmHandler } from './handler.ts';
import { createPrivilegedOps } from './privileged.ts';
import { createRequestOutward } from './outward.ts';
import { createReviewSigner } from './review-token.ts';

const config = loadConfig((name) => Deno.env.get(name));
const { service } = supabaseClients(createClient, config);
const org = createOrgLoader({ db: service, supabaseUrl: config.supabaseUrl });
const outbound = createOutbound({ env: readOutboundEnv((name) => Deno.env.get(name)), db: service });
const sinch = readSinchConfig((name) => Deno.env.get(name));
const privileged = createPrivilegedOps({
  piiKey: Deno.env.get('PII_ENCRYPTION_KEY')?.trim() || null,
  documentKey: Deno.env.get('DOCUMENT_ENCRYPTION_KEY')?.trim() || null,
  async download(path) {
    const { data, error } = await service.storage.from('client-documents').download(path);
    if (error) throw error;
    return new Uint8Array(await data.arrayBuffer());
  },
  async upload(path, bytes) {
    const { error } = await service.storage
      .from('client-documents')
      .upload(path, bytes, { contentType: 'application/octet-stream', upsert: false });
    if (error) throw error;
  },
});

const esign = esignRuntime((name) => Deno.env.get(name), createClient);
const log = createLogger('mcp-crm');

Deno.serve(
  createMcpCrmHandler({
    allowedOrigins: config.allowedOrigins,
    supabaseUrl: config.supabaseUrl,
    siteUrl: config.siteUrl,
    db: service,
    privileged,
    contactDelete: createContactDeleteOps(service),
    orgName: async () => (await org.load()).displayName,
    // The review-token key derives from the service-role key, which a connector never
    // holds, so a bearer cannot mint a token for content it did not read.
    review: createReviewSigner(config.serviceRoleKey),
    outward: createRequestOutward({
      store: createNeedsSendStore({ server: service, org, outbound }),
      siteUrl: config.siteUrl,
      ownerEmail: () => loadOwnerEmail(service),
    }),
    esign: createEsignArm({
      db: esign.db,
      storage: esign.storage,
      pdf: lazyPdfTools,
      pages: createPageReader(pageLibraries, (event, err) => log.error(event, err)),
      loadOrg: esign.loadOrg,
      sendEmail: esign.sendEmail,
      ownerEmail: esign.ownerEmail,
      siteUrl: config.siteUrl,
      smsEnv: esign.smsEnv,
      piiKey: esign.piiKey,
    }),
    direct: createClientOutward({
      siteUrl: config.siteUrl,
      sender: createFaxSender({
        db: service,
        open: sinch ? () => openSinch(sinch) : null,
        readDocument: (doc) => privileged.readDocument(doc),
        header: async () => (await org.load()).displayName,
      }),
      loadOrg: () => org.load(),
      sendEmail: (message) => outbound.sendEmail(message),
      ownerEmail: () => loadOwnerEmail(service),
    }),
  }),
);

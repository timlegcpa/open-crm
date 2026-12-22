import { createClient } from '@supabase/supabase-js';
import { createAudit } from '../_shared/audit.ts';
import { authorizeOwner, supabaseClients } from '../_shared/auth.ts';
import { loadConfig } from '../_shared/config.ts';
import { createContactDeleteOps } from '../_shared/contact-delete.ts';
import { createDeleteContactHandler } from './handler.ts';

const config = loadConfig((name) => Deno.env.get(name));
const clients = supabaseClients(createClient, config);
const server = clients.service;
const auditLog = createAudit({ db: server });

Deno.serve(
  createDeleteContactHandler({
    allowedOrigins: config.allowedOrigins,

    // The database decides, with the caller's own token: is_owner() checks the owner row
    // and the MFA level in the same claims PostgREST sees.
    authorizeOwner: (token) => authorizeOwner(clients, token),

    ...createContactDeleteOps(server),

    async audit(ownerId, contactId, portalUsersRemoved, orphanedUserIds) {
      await auditLog.write({
        actorId: ownerId,
        action: 'contact_deleted',
        details: {
          contact_id: contactId,
          portal_users_removed: portalUsersRemoved,
          ...(orphanedUserIds.length > 0 ? { orphaned_sign_ins: orphanedUserIds } : {}),
        },
      });
    },
  }),
);

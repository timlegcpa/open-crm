-- 0024_mcp_delete_contact: what the AI connector needs before it may delete a contact.
--
-- Belongs here: mcp_delete_contact_check, asked twice by the connector's delete_contact
-- tool. The delete itself is not here and is not new: it is the same claim protocol the
-- owner's own delete runs (0002_contacts.sql, supabase/functions/_shared/contact-delete.ts),
-- so there is still one way to delete a contact.
--
-- Depends on: 0001_core (audit_logs), 0002_contacts (contacts, the claim), 0003 to 0010 (the
-- tables counted below), 0007_mcp (mcp_audit_row).
--
-- Its own rules:
--   * The contact's exact name must be sent back. A name is what a person approves; an id is
--     not, and one wrong id is one wrong contact gone. The name is the one the connector's
--     reads show: first and last name, else the business name, else the email address. A
--     contact with none of the three is deleted by the owner in the CRM, never here: an
--     empty name must not match an empty name.
--   * At most 10 in any 24 hours, over every connection. Each delete that is about to start
--     writes its claim row first and counts whether or not it finishes, under a lock, so
--     no number of parallel calls passes the cap. audit_logs is append-only for everyone but
--     its retention job, so the count cannot be lowered.
--   * What goes with the contact is counted while the delete holds its claim and before any
--     sign-in is removed, so the answer and the owner's email say what was there. Counts
--     only, under fixed names: a file name or a note is text a client may have written.
--   * Stored files are not deleted by any path here. Their rows go; the objects stay, as for
--     the owner's delete (docs/architecture.md).
--
-- The usual rules hold (0002_contacts.sql states them): search_path pinned, privileges
-- revoked and then granted, no cron.

-- Asked first with p_claim NULL: may this delete start? Nothing is written but a refusal's
-- audit row, so a wrong name never suspends anyone's portal account. Asked again under the
-- delete's claim: the same checks on the locked contact, then the claim row that counts
-- against the cap, then the counts. Outcomes:
--   not_found       no such contact
--   no_name         nothing to confirm it by
--   name_mismatch   p_name is not its name
--   daily_limit     10 already in the last 24 hours
--   may_start       (first ask) the delete may take its claim
--   approved        (second ask) counted; deleted_with and kept say what is there
-- The name compares character for character, after composing Unicode and collapsing runs of
-- spaces: a stored double space is invisible to the person reading the name back.
CREATE FUNCTION public.mcp_delete_contact_check(
  p_contact_id uuid, p_name text, p_claim uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_contact record;
  v_name text;
  v_given text := btrim(regexp_replace(normalize(COALESCE(p_name, '')), '\s+', ' ', 'g'));
  v_outcome text;
BEGIN
  SELECT c.full_name, c.business_name, c.email, c.delete_claim INTO v_contact
    FROM public.contacts c WHERE c.id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    v_outcome := 'not_found';
  ELSE
    SELECT n.name INTO v_name
      FROM unnest(ARRAY[v_contact.full_name, v_contact.business_name, v_contact.email]) WITH ORDINALITY AS u(raw, pos),
           LATERAL (SELECT btrim(regexp_replace(normalize(COALESCE(u.raw, '')), '\s+', ' ', 'g')) AS name) n
     WHERE n.name <> ''
     ORDER BY u.pos
     LIMIT 1;
    IF v_name IS NULL THEN
      v_outcome := 'no_name';
    ELSIF v_name <> v_given THEN
      v_outcome := 'name_mismatch';
    ELSE
      -- One lock for every connector delete: the count and the row that raises it are one step.
      PERFORM pg_advisory_xact_lock(hashtext('mcp_delete_contact'));
      IF (SELECT count(*) FROM public.audit_logs a
           WHERE a.action = 'mcp_delete_contact_claim' AND a.created_at > now() - interval '24 hours') >= 10 THEN
        v_outcome := 'daily_limit';
      END IF;
    END IF;
  END IF;

  IF v_outcome IS NOT NULL THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_contact',
      jsonb_build_object('contact_id', p_contact_id, 'outcome', 'refused', 'reason', v_outcome), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', v_outcome);
  END IF;
  IF p_claim IS NULL THEN
    RETURN jsonb_build_object('outcome', 'may_start');
  END IF;

  -- The second ask counts only for the delete that holds the contact.
  IF v_contact.delete_claim IS DISTINCT FROM p_claim OR NOT public.contact_delete_claim_live(p_contact_id) THEN
    RAISE EXCEPTION 'mcp_delete_contact_check: claim_not_held';
  END IF;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_contact_claim',
    jsonb_build_object('contact_id', p_contact_id), p_ip, p_user_agent);

  RETURN jsonb_build_object(
    'outcome', 'approved',
    'deleted_with', jsonb_build_object(
      'portal_accounts', (SELECT count(*) FROM public.client_portal_accounts t WHERE t.contact_id = p_contact_id),
      'email_addresses', (SELECT count(*) FROM public.contact_emails t WHERE t.contact_id = p_contact_id),
      'businesses', (SELECT count(*) FROM public.organizations t WHERE t.contact_id = p_contact_id),
      'quotes', (SELECT count(*) FROM public.contact_services t WHERE t.contact_id = p_contact_id),
      'notes', (SELECT count(*) FROM public.contact_notes t WHERE t.contact_id = p_contact_id),
      'relationships', (SELECT count(*) FROM public.contact_relationships t WHERE p_contact_id IN (t.contact_id, t.related_contact_id)),
      'tasks', (SELECT count(*) FROM public.client_tasks t WHERE t.contact_id = p_contact_id),
      'messages', (SELECT count(*) FROM public.client_messages t WHERE t.contact_id = p_contact_id),
      'documents', (SELECT count(*) FROM public.client_documents t WHERE t.contact_id = p_contact_id),
      'folders', (SELECT count(*) FROM public.client_folders t WHERE t.contact_id = p_contact_id),
      'requests', (SELECT count(*) FROM public.needs_lists t WHERE t.contact_id = p_contact_id),
      'board_cards', (SELECT count(*) FROM public.work_items t WHERE t.contact_id = p_contact_id)),
    'kept', jsonb_build_object(
      'esign_envelopes', (SELECT count(*) FROM public.esign_envelopes e
                           WHERE e.primary_contact_id = p_contact_id
                              OR EXISTS (SELECT 1 FROM public.esign_envelope_signers s
                                          WHERE s.envelope_id = e.id AND s.contact_id = p_contact_id))));
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_delete_contact_check(uuid, text, uuid, uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mcp_delete_contact_check(uuid, text, uuid, uuid, text, text) TO service_role;

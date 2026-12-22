-- 0022_client_emails: an email to one contact written with an AI assistant, and the one-time
-- download link such an email may carry.
--
-- Rules this file keeps:
--   * The preview writes the row, and the send sends that row: recipient, subject, body and
--     document are never taken from the send call. No role may change them afterwards (the
--     server may update only the status columns).
--   * The row is the lock. mcp_claim_client_email moves it from 'previewed' to 'attempting'
--     once, with its audit row in the same transaction, before the mail provider is called.
--     Every other call finds it taken. 'unknown' is an end state: nothing sends it again.
--   * Everything that decides whether the email may go is checked again in the claim, under
--     a lock per contact: the address is the one that was read out, the contact is still
--     active and its address proven, the document is still theirs, and no more than 3 emails
--     went to them in 24 hours (an unclear or half-finished one counts as sent).
--   * Nothing goes to an address the assistant set until the owner has confirmed it: no
--     email, no request, no reminder, no start link.
--   * A download link's token is stored as its SHA-256 only. It opens one document, for the
--     contact that document belongs to, once, within 7 days. Looking never uses it up
--     (mail scanners open links); document_link_use is the one step that does.
--   * The owner reads the emails and whether a link was used, never a token's hash. A
--     client reads neither table.

CREATE TABLE public.client_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The body is about the contact, so it goes with them.
  contact_id uuid NOT NULL REFERENCES public.contacts (id) ON DELETE CASCADE,
  recipient text NOT NULL CHECK (char_length(recipient) BETWEEN 3 AND 254),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200 AND subject !~ '[[:cntrl:]]'),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  document_id uuid REFERENCES public.client_documents (id) ON DELETE SET NULL,
  document_name text CHECK (char_length(document_name) BETWEEN 1 AND 255),
  status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'attempting', 'sent', 'failed', 'unknown')),
  created_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  attempted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_emails_attempt_is_dated CHECK ((status = 'previewed') = (attempted_at IS NULL)),
  CONSTRAINT client_emails_document_is_named CHECK (document_id IS NULL OR document_name IS NOT NULL)
);

COMMENT ON TABLE public.client_emails IS
  'Emails to one contact written with an AI assistant. The preview is the row, and the row is what is sent, once.';

CREATE INDEX idx_client_emails_contact ON public.client_emails (contact_id, created_at DESC);
CREATE INDEX idx_client_emails_document ON public.client_emails (document_id);
CREATE INDEX idx_client_emails_created_by ON public.client_emails (created_by);

CREATE TRIGGER trg_client_emails_updated_at
  BEFORE UPDATE ON public.client_emails
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.document_download_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_id uuid NOT NULL UNIQUE REFERENCES public.client_emails (id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts (id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES public.client_documents (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.document_download_links IS
  'One-time document links sent by email. The token itself is only in the email; its SHA-256 is here.';

CREATE INDEX idx_document_download_links_contact ON public.document_download_links (contact_id);
CREATE INDEX idx_document_download_links_document ON public.document_download_links (document_id);

ALTER TABLE public.client_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_download_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY client_emails_mfa_gate ON public.client_emails AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY document_download_links_mfa_gate ON public.document_download_links AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY client_emails_owner_select ON public.client_emails
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));
CREATE POLICY document_download_links_owner_select ON public.document_download_links
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

-- ---------------------------------------------------------------------------
-- An address the connector set
-- ---------------------------------------------------------------------------

-- The assistant reads text that clients wrote, and its go-ahead is a flag the assistant
-- itself sets. So hostile text could have it put its own address on a contact and then send
-- a document there, paste what it read into a plain email, or send a request whose start
-- link opens the contact's portal. This mark breaks that chain in the database: while it is
-- set none of those go (below), and only the owner, signed in to the CRM, can clear it: by
-- confirming the address, or by changing it.
--
-- The two doors by which the connector writes contacts.email set it: mcp_create_contact and
-- mcp_correct_contact_email, redefined here from 0015 and 0007 with that one change each.
-- No connector function writes the contact_emails list itself, but 0002's sync mirrors what
-- they write into it: a corrected address, and a spouse's from mcp_update_contact, stay on
-- the list. Only the owner's own acts use those rows (a portal invitation). A NEW connector function that writes contacts.email must set it too.
ALTER TABLE public.contacts ADD COLUMN email_unconfirmed_since timestamptz;

COMMENT ON COLUMN public.contacts.email_unconfirmed_since IS
  'When an AI assistant last set this contact''s email address; null once the owner confirmed or changed it. While set, nothing is emailed to the contact by an assistant or a schedule, and no start link works.';

-- The owner changing the address clears the mark, whichever way they do it: the address
-- list's sync runs in the same session. Any other session (the connector and every server
-- function) keeps it, whatever it writes.
CREATE FUNCTION public.contacts_keep_email_mark()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF public.is_owner() THEN
    IF lower(btrim(COALESCE(NEW.email, ''))) IS DISTINCT FROM lower(btrim(COALESCE(OLD.email, ''))) THEN
      NEW.email_unconfirmed_since := NULL;
    END IF;
  ELSIF NEW.email_unconfirmed_since IS NULL THEN
    NEW.email_unconfirmed_since := OLD.email_unconfirmed_since;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contacts_keep_email_mark
  BEFORE UPDATE OF email, email_unconfirmed_since ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_keep_email_mark();

-- The owner's Confirm address. It names the address on their screen, so one the assistant
-- changed meanwhile is not confirmed unseen. True when it cleared the mark.
CREATE FUNCTION public.confirm_contact_email(p_contact_id uuid, p_email text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.is_owner() THEN
    RAISE EXCEPTION 'owner required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.contacts SET email_unconfirmed_since = NULL
   WHERE id = p_contact_id AND email_unconfirmed_since IS NOT NULL AND email = p_email;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM public.mcp_audit_row(auth.uid(), 'contact_email_confirmed',
    jsonb_build_object('source', 'crm', 'contact_id', p_contact_id), NULL, NULL);
  RETURN true;
END;
$$;

-- Whether the contact's address is one the assistant set and the owner has not confirmed.
-- THE check: whatever emails contacts.email, or opens access on the strength of it, for the
-- connector or a schedule calls this.
CREATE FUNCTION public.contact_email_unconfirmed(p_contact_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id AND c.email_unconfirmed_since IS NOT NULL);
$$;

CREATE OR REPLACE FUNCTION public.mcp_create_contact(p_patch jsonb, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_email text := NULLIF(btrim(COALESCE(p_patch ->> 'email', '')), '');
  v_phone text := NULLIF(btrim(COALESCE(p_patch ->> 'phone', '')), '');
  v_status text := COALESCE(NULLIF(p_patch ->> 'status', ''), 'new_lead');
  v_source text := COALESCE(NULLIF(p_patch ->> 'source', ''), 'other');
  v_dup uuid;
  v_row record;
BEGIN
  IF v_email IS NULL AND v_phone IS NULL THEN
    RAISE EXCEPTION 'mcp_create_contact: email_or_phone_required';
  END IF;
  IF v_status = 'esign_signer' OR NOT EXISTS (SELECT 1 FROM public.contact_statuses s WHERE s.key = v_status) THEN
    RAISE EXCEPTION 'mcp_create_contact: invalid_status';
  END IF;
  IF p_patch ? 'source' AND (v_source IN ('lead_intake', 'esign')
     OR NOT EXISTS (SELECT 1 FROM public.lead_sources t WHERE t.key = v_source AND t.is_active)) THEN
    RAISE EXCEPTION 'mcp_create_contact: inactive_source';
  END IF;

  IF v_email IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('mcp_create_contact:' || lower(v_email)));

    SELECT c.id INTO v_dup FROM public.contacts c WHERE lower(c.email) = lower(v_email) LIMIT 1;
    IF v_dup IS NULL THEN
      SELECT e.contact_id INTO v_dup FROM public.contact_emails e
       WHERE e.kind = 'primary' AND lower(e.email) = lower(v_email) LIMIT 1;
    END IF;
    IF v_dup IS NOT NULL THEN
      PERFORM public.mcp_audit_row(p_actor, 'mcp_create_contact', jsonb_build_object('outcome', 'duplicate'), p_ip, p_user_agent);
      RETURN jsonb_build_object('outcome', 'duplicate', 'id', v_dup);
    END IF;
  END IF;

  -- Every column named here loses its DEFAULT, so the names fall back to '' as they do
  -- in the CRM.
  INSERT INTO public.contacts (first_name, last_name, phone, business_name, email, status, source, email_unconfirmed_since)
  VALUES (
    COALESCE(p_patch ->> 'first_name', ''),
    COALESCE(p_patch ->> 'last_name', ''),
    v_phone,
    p_patch ->> 'business_name',
    v_email,
    v_status,
    v_source,
    CASE WHEN v_email IS NOT NULL THEN now() END)
  RETURNING id, first_name, last_name, email, phone, status, source INTO v_row;

  PERFORM public.mcp_audit_row(
    p_actor, 'mcp_create_contact',
    jsonb_build_object('contact_id', v_row.id, 'status', v_row.status, 'lead_source', v_row.source,
      'fields', (SELECT COALESCE(jsonb_agg(k ORDER BY k), '[]'::jsonb) FROM jsonb_object_keys(p_patch) AS k)),
    p_ip, p_user_agent);

  RETURN jsonb_build_object('outcome', 'created', 'id', v_row.id, 'first_name', v_row.first_name,
                            'last_name', v_row.last_name, 'email', v_row.email, 'phone', v_row.phone,
                            'status', v_row.status, 'source', v_row.source);
END;
$$;

CREATE OR REPLACE FUNCTION public.mcp_correct_contact_email(
  p_contact_id uuid, p_email text, p_expected_current_email text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_old text;
  v_row record;
BEGIN
  -- Lock first, then check: without the lock, the portal check below and the UPDATE are a
  -- window an invitation accepted in between could slip through.
  SELECT c.email INTO v_old
    FROM public.contacts c
   WHERE c.id = p_contact_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- A portal account of ANY status. Never narrow this to 'active' (see the comment below).
  IF EXISTS (SELECT 1 FROM public.client_portal_accounts a WHERE a.contact_id = p_contact_id) THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_correct_contact_email',
      jsonb_build_object('contact_id', p_contact_id, 'outcome', 'has_portal_account'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'has_portal_account');
  END IF;

  -- ONE expression for both operands: case-, whitespace- and NULL-tolerant.
  IF lower(regexp_replace(COALESCE(v_old, ''), '\s', '', 'g'))
     IS DISTINCT FROM
     lower(regexp_replace(COALESCE(p_expected_current_email, ''), '\s', '', 'g')) THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_correct_contact_email',
      jsonb_build_object('contact_id', p_contact_id, 'outcome', 'stale'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'stale');
  END IF;

  UPDATE public.contacts
     SET email = p_email,
         email_unconfirmed_since = CASE WHEN lower(btrim(COALESCE(v_old, ''))) IS DISTINCT FROM lower(btrim(p_email))
                                        THEN now() ELSE email_unconfirmed_since END
   WHERE id = p_contact_id
  RETURNING id, first_name, last_name, email, status INTO v_row;

  PERFORM public.mcp_audit_row(
    p_actor, 'mcp_correct_contact_email',
    jsonb_build_object('contact_id', p_contact_id, 'had_previous', v_old IS NOT NULL),
    p_ip, p_user_agent);

  RETURN jsonb_build_object('outcome', 'updated', 'id', v_row.id, 'first_name', v_row.first_name,
                            'last_name', v_row.last_name, 'email', v_row.email, 'status', v_row.status);
END;
$$;

-- ---------------------------------------------------------------------------
-- Requests and start links
-- ---------------------------------------------------------------------------

-- Redeeming a start link opens the contact's portal, with every document in it. So a marked
-- address gets no request, no reminder and no link, and a link it already holds opens
-- nothing until the owner confirms the address. The four functions below are 0005's, each
-- with ONE added call to contact_email_unconfirmed and nothing else changed. In the first
-- two it comes after the address check: whoever sees the new address then sees its mark.

CREATE OR REPLACE FUNCTION public.needs_recipient_current(p_list_id uuid, p_contact_id uuid, p_email text)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_contact uuid;
BEGIN
  SELECT l.contact_id INTO v_contact FROM public.needs_lists l WHERE l.id = p_list_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;
  IF v_contact IS DISTINCT FROM p_contact_id THEN
    RETURN 'contact_changed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.contacts c
                  WHERE c.id = p_contact_id
                    AND lower(pg_catalog.btrim(c.email)) = lower(pg_catalog.btrim(p_email))) THEN
    RETURN 'address_changed';
  END IF;
  IF public.contact_email_unconfirmed(p_contact_id) THEN RETURN 'address_unconfirmed'; END IF;
  RETURN 'ok';
END;
$$;

CREATE OR REPLACE FUNCTION public.needs_issue_start_link(
  p_list_id uuid,
  p_contact_id uuid,
  p_email text,
  p_token_hash text,
  p_expires_at timestamptz,
  p_actor uuid
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_contact uuid;
  v_email text := lower(pg_catalog.btrim(p_email));
  v_id uuid;
BEGIN
  SELECT l.contact_id INTO v_contact FROM public.needs_lists l WHERE l.id = p_list_id FOR UPDATE;
  IF NOT FOUND OR v_contact IS DISTINCT FROM p_contact_id THEN
    RAISE EXCEPTION 'contact_changed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.contacts c
                  WHERE c.id = p_contact_id AND lower(pg_catalog.btrim(c.email)) = v_email) THEN
    RAISE EXCEPTION 'address_changed';
  END IF;
  IF public.contact_email_unconfirmed(p_contact_id) THEN RAISE EXCEPTION 'address_unconfirmed'; END IF;
  INSERT INTO public.pending_signup_requests (email, contact_id, needs_list_id, token_hash, expires_at, created_by)
  VALUES (v_email, p_contact_id, p_list_id, p_token_hash, p_expires_at, p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.start_link_access_revoked(p_contact_id uuid, p_email text, p_list_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT p_contact_id IS NULL
      OR public.contact_email_unconfirmed(p_contact_id)
      OR (EXISTS (SELECT 1 FROM public.client_portal_accounts a
                   WHERE a.contact_id = p_contact_id AND a.status IN ('suspended', 'deactivated'))
          AND NOT EXISTS (SELECT 1 FROM public.client_portal_accounts a
                           WHERE a.contact_id = p_contact_id AND a.status = 'active'))
      OR (EXISTS (SELECT 1 FROM public.client_portal_accounts a
                   WHERE a.contact_id = p_contact_id AND a.status IN ('suspended', 'deactivated')
                     AND lower(a.invited_email) = lower(pg_catalog.btrim(p_email)))
          AND NOT EXISTS (SELECT 1 FROM public.client_portal_accounts a
                           WHERE a.contact_id = p_contact_id AND a.status IN ('invited', 'active')
                             AND lower(a.invited_email) = lower(pg_catalog.btrim(p_email))))
      OR NOT EXISTS (SELECT 1 FROM public.needs_lists l
                      WHERE l.id = p_list_id AND l.contact_id = p_contact_id AND l.status <> 'closed')
      OR NOT (EXISTS (SELECT 1 FROM public.contacts c
                       WHERE c.id = p_contact_id AND lower(pg_catalog.btrim(c.email)) = lower(pg_catalog.btrim(p_email)))
              OR EXISTS (SELECT 1 FROM public.contact_emails e
                          WHERE e.contact_id = p_contact_id AND e.kind = 'primary'
                            AND lower(pg_catalog.btrim(e.email)) = lower(pg_catalog.btrim(p_email))))
      OR EXISTS (SELECT 1 FROM public.client_portal_accounts a
                  WHERE a.contact_id = p_contact_id AND a.status = 'active' AND a.user_id IS NOT NULL);
$$;

CREATE OR REPLACE FUNCTION public.claim_start_link(p_id uuid, p_claim uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.pending_signup_requests r
     SET claim = p_claim, claimed_at = now()
   WHERE r.id = p_id
     AND r.status = 'pending'
     AND r.expires_at > now()
     AND NOT public.contact_email_unconfirmed(r.contact_id)
     AND (r.claim IS NULL OR r.claim = p_claim OR r.claimed_at < now() - interval '5 minutes');
  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- The connector's email
-- ---------------------------------------------------------------------------

-- Why this contact cannot be emailed from here, or null. A contact created only to sign a
-- document gave an address nobody has proven.
CREATE FUNCTION public.client_email_refusal(p_contact_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN c.id IS NULL THEN 'not_found'
    WHEN c.archived_at IS NOT NULL THEN 'archived'
    WHEN c.status = 'esign_signer' THEN 'system_status'
    WHEN COALESCE(btrim(c.email), '') = '' THEN 'no_email'
    WHEN public.contact_email_unconfirmed(c.id) THEN 'address_unconfirmed'
  END
  FROM (SELECT p_contact_id AS wanted) w LEFT JOIN public.contacts c ON c.id = w.wanted;
$$;

-- Write the preview. Nothing is sent. A document that is not this contact's answers as a
-- missing one. The address read here is checked again, with its mark, in the claim.
CREATE FUNCTION public.mcp_preview_client_email(
  p_contact_id uuid, p_subject text, p_body text, p_document_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_refusal text := public.client_email_refusal(p_contact_id);
  v_contact record;
  v_document_name text;
  v_row public.client_emails%ROWTYPE;
BEGIN
  IF v_refusal IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', v_refusal);
  END IF;
  SELECT c.first_name, c.last_name, btrim(c.email) AS email INTO v_contact FROM public.contacts c WHERE c.id = p_contact_id;
  IF p_document_id IS NOT NULL THEN
    SELECT d.original_filename INTO v_document_name
      FROM public.client_documents d WHERE d.id = p_document_id AND d.contact_id = p_contact_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'document_not_found');
    END IF;
  END IF;

  INSERT INTO public.client_emails (contact_id, recipient, subject, body, document_id, document_name, created_by)
  VALUES (p_contact_id, v_contact.email, p_subject, p_body, p_document_id, v_document_name, p_actor)
  RETURNING * INTO v_row;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_preview_client_email',
    jsonb_strip_nulls(jsonb_build_object('contact_id', p_contact_id, 'email_id', v_row.id, 'document_id', p_document_id)),
    p_ip, p_user_agent);
  RETURN jsonb_build_object(
    'outcome', 'ok', 'email', to_jsonb(v_row), 'first_name', v_contact.first_name, 'last_name', v_contact.last_name,
    'group_email_opt_out', EXISTS (SELECT 1 FROM public.email_suppressions s WHERE s.address = lower(v_contact.email)));
END;
$$;

-- The stored preview, for the token check before the claim. Null unless it is this contact's.
CREATE FUNCTION public.mcp_client_email(p_email_id uuid, p_contact_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT to_jsonb(e) FROM public.client_emails e WHERE e.id = p_email_id AND e.contact_id = p_contact_id;
$$;

-- Take the one right to send this email. 'claimed' is the only answer on which the mail
-- provider is called. p_token_hash is the download link's, required when the email names a
-- document.
CREATE FUNCTION public.mcp_claim_client_email(
  p_email_id uuid, p_contact_id uuid, p_token_hash text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row public.client_emails%ROWTYPE;
  v_refusal text;
  v_email text;
  v_sent integer;
BEGIN
  -- One claim at a time per contact, so two sends cannot both be the third.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('client_email:' || p_contact_id::text, 0));
  SELECT * INTO v_row FROM public.client_emails WHERE id = p_email_id AND contact_id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_row.status <> 'previewed' THEN
    RETURN jsonb_build_object('outcome', 'already', 'status', v_row.status);
  END IF;
  IF v_row.expires_at <= now() THEN
    RETURN jsonb_build_object('outcome', 'expired');
  END IF;
  -- The contact is locked first, so an address correction either landed already and is seen
  -- here with its mark, or waits until this claim is done.
  PERFORM 1 FROM public.contacts c WHERE c.id = p_contact_id FOR SHARE;
  v_refusal := public.client_email_refusal(p_contact_id);
  IF v_refusal IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', v_refusal);
  END IF;
  SELECT btrim(c.email) INTO v_email FROM public.contacts c WHERE c.id = p_contact_id;
  IF lower(v_email) IS DISTINCT FROM lower(v_row.recipient) THEN
    RETURN jsonb_build_object('outcome', 'changed');
  END IF;
  SELECT count(*)::integer INTO v_sent FROM public.client_emails e
   WHERE e.contact_id = p_contact_id AND e.status IN ('attempting', 'sent', 'unknown')
     AND e.attempted_at > now() - interval '24 hours';
  IF v_sent >= 3 THEN
    RETURN jsonb_build_object('outcome', 'limit');
  END IF;

  -- A preview whose document is gone is not sent without it (its name outlives it).
  IF v_row.document_name IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.client_documents d WHERE d.id = v_row.document_id AND d.contact_id = p_contact_id) THEN
      RETURN jsonb_build_object('outcome', 'document_not_found');
    END IF;
    INSERT INTO public.document_download_links (email_id, contact_id, document_id, token_hash)
    VALUES (v_row.id, p_contact_id, v_row.document_id, p_token_hash);
  END IF;

  UPDATE public.client_emails SET status = 'attempting', attempted_at = now() WHERE id = p_email_id;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_send_client_email',
    jsonb_strip_nulls(jsonb_build_object('contact_id', p_contact_id, 'email_id', p_email_id, 'document_id', v_row.document_id,
                                         'outcome', 'attempt')), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'claimed');
END;
$$;

-- What the mail provider said, over a claimed email only. A link nobody was sent stops
-- working.
CREATE FUNCTION public.mcp_settle_client_email(p_email_id uuid, p_status text)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('sent', 'failed', 'unknown') THEN
    RAISE EXCEPTION 'mcp_settle_client_email: not an end state' USING ERRCODE = '22023';
  END IF;
  UPDATE public.client_emails SET status = p_status WHERE id = p_email_id AND status = 'attempting';
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_status = 'failed' THEN
    UPDATE public.document_download_links SET expires_at = now() WHERE email_id = p_email_id;
  END IF;
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- The public download
-- ---------------------------------------------------------------------------

-- What a link opens, and whether it still does. Writes nothing. The storage fields go to
-- the server only, and only for a link that is ready.
CREATE FUNCTION public.document_link_lookup(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v record;
BEGIN
  SELECT l.used_at, l.expires_at, d.original_filename, d.mime_type, d.file_size, d.storage_path,
         d.encryption_status, d.encryption_iv
    INTO v
    FROM public.document_download_links l
    JOIN public.client_documents d ON d.id = l.document_id AND d.contact_id = l.contact_id
   WHERE l.token_hash = p_token_hash;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'invalid');
  END IF;
  IF v.used_at IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'used');
  END IF;
  IF v.expires_at <= now() THEN
    RETURN jsonb_build_object('state', 'expired');
  END IF;
  RETURN jsonb_build_object('state', 'ready', 'filename', v.original_filename, 'mime_type', v.mime_type,
    'file_size', v.file_size, 'storage_path', v.storage_path, 'encryption_status', v.encryption_status,
    'encryption_iv', v.encryption_iv);
END;
$$;

-- Use the link up, once, with its audit row. False when another request already did, or it
-- expired meanwhile: the caller then sends no bytes.
CREATE FUNCTION public.document_link_use(p_token_hash text, p_ip text, p_user_agent text)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_link public.document_download_links%ROWTYPE;
BEGIN
  UPDATE public.document_download_links SET used_at = now()
   WHERE token_hash = p_token_hash AND used_at IS NULL AND expires_at > now()
  RETURNING * INTO v_link;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM public.mcp_audit_row((SELECT o.system_user_id FROM public.org_profile o), 'document_link_used',
    jsonb_build_object('source', 'public', 'link_id', v_link.id, 'email_id', v_link.email_id,
                       'contact_id', v_link.contact_id, 'document_id', v_link.document_id), p_ip, p_user_agent);
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON public.client_emails, public.document_download_links FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.client_emails TO authenticated;
-- Never token_hash.
GRANT SELECT (id, email_id, contact_id, document_id, expires_at, used_at, created_at) ON public.document_download_links TO authenticated;
GRANT SELECT, INSERT ON public.client_emails, public.document_download_links TO service_role;
-- What was previewed is what is sent: the server may change these columns and no others.
GRANT UPDATE (status, attempted_at) ON public.client_emails TO service_role;
GRANT UPDATE (used_at, expires_at) ON public.document_download_links TO service_role;

REVOKE ALL ON FUNCTION
  public.contacts_keep_email_mark(),
  public.confirm_contact_email(uuid, text),
  public.contact_email_unconfirmed(uuid),
  public.client_email_refusal(uuid),
  public.mcp_preview_client_email(uuid, text, text, uuid, uuid, text, text),
  public.mcp_client_email(uuid, uuid),
  public.mcp_claim_client_email(uuid, uuid, text, uuid, text, text),
  public.mcp_settle_client_email(uuid, text),
  public.document_link_lookup(text),
  public.document_link_use(text, text, text)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.contact_email_unconfirmed(uuid),
  public.client_email_refusal(uuid),
  public.mcp_preview_client_email(uuid, text, text, uuid, uuid, text, text),
  public.mcp_client_email(uuid, uuid),
  public.mcp_claim_client_email(uuid, uuid, text, uuid, text, text),
  public.mcp_settle_client_email(uuid, text),
  public.document_link_lookup(text),
  public.document_link_use(text, text, text)
TO service_role;

-- The owner's own act (it checks is_owner itself).
GRANT EXECUTE ON FUNCTION public.confirm_contact_email(uuid, text) TO authenticated;

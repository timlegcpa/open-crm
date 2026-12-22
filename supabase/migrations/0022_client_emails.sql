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
  END
  FROM (SELECT p_contact_id AS wanted) w LEFT JOIN public.contacts c ON c.id = w.wanted;
$$;

-- Write the preview. Nothing is sent. A document that is not this contact's answers as a
-- missing one. The address read here is checked again in the claim.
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
  public.client_email_refusal(uuid),
  public.mcp_preview_client_email(uuid, text, text, uuid, uuid, text, text),
  public.mcp_client_email(uuid, uuid),
  public.mcp_claim_client_email(uuid, uuid, text, uuid, text, text),
  public.mcp_settle_client_email(uuid, text),
  public.document_link_lookup(text),
  public.document_link_use(text, text, text)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.client_email_refusal(uuid),
  public.mcp_preview_client_email(uuid, text, text, uuid, uuid, text, text),
  public.mcp_client_email(uuid, uuid),
  public.mcp_claim_client_email(uuid, uuid, text, uuid, text, text),
  public.mcp_settle_client_email(uuid, text),
  public.document_link_lookup(text),
  public.document_link_use(text, text, text)
TO service_role;


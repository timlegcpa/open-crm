-- 0020_mcp_esign: the AI connector takes a document on a contact's file through e-signature.
--
-- Depends on 0006_esign (envelopes), 0007_mcp (mcp_audit_row, mcp_request_audit) and
-- 0003_documents (the file an envelope is made from).
--
-- What it adds:
--   * esign_envelopes.created_via: who made the envelope, the owner in the CRM or the
--     connector. The connector changes, sends, resends, voids and deletes only envelopes
--     it made; it reads the others.
--   * esign_envelope_documents.source_client_document_id: the contact's document a
--     connector draft was copied from. A send from the connector asks again whether that
--     document is still on the contact's file, so a file moved to another contact or
--     deleted since the draft was made is never sent.
--   * esign_envelope_signers.connector_link_at: when the connector last resent this
--     signer's link. One resend per signer per hour.
--   * The mcp_* functions behind the connector's e-sign tools. Each names the contact
--     as well as the envelope, and an envelope of another contact is simply not found.
--
-- The content version a send compares is esign_envelopes.draft_revision (0006): every
-- change to a draft's documents, pages, signers or boxes bumps it under the row lock.

ALTER TABLE public.esign_envelopes
  ADD COLUMN created_via text NOT NULL DEFAULT 'owner' CHECK (created_via IN ('owner', 'connector'));

-- No foreign key, on purpose. ON DELETE SET NULL would be an edit to the envelope's
-- document row, which 0006 refuses once the envelope has been sent, so deleting a
-- contact's document would fail. A dangling id reads as "no longer on file", which is
-- exactly what the send check needs to know.
ALTER TABLE public.esign_envelope_documents ADD COLUMN source_client_document_id uuid;

ALTER TABLE public.esign_envelope_signers ADD COLUMN connector_link_at timestamptz;

-- ---------------------------------------------------------------------------
-- Reads
-- ---------------------------------------------------------------------------

-- One envelope of one contact, whole: what the review token is minted over and what every
-- e-sign tool checks before it acts. NULL when that contact has no such envelope.
--   documents[].on_file    the source is still a document of this contact
--   signers[].on_record    the signer is this contact, or the spouse on its record, at
--                          the address the record holds now
--   signers[].phone_current  the text message number's last four digits still match
-- storage_path is for the server only; no tool returns it.
CREATE FUNCTION public.mcp_esign_snapshot(p_envelope_id uuid, p_contact_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'contact', jsonb_build_object('id', c.id, 'name', c.full_name, 'archived', c.archived_at IS NOT NULL),
    'envelope', jsonb_build_object(
      'id', e.id, 'title', e.title, 'status', e.status, 'verification_level', e.verification_level,
      'draft_revision', e.draft_revision, 'created_via', e.created_via, 'created_at', e.created_at,
      'sent_at', e.sent_at, 'expires_at', e.expires_at, 'completed_at', e.completed_at,
      'voided_at', e.voided_at, 'void_reason', e.void_reason),
    'documents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', d.id, 'file_name', d.file_name, 'page_count', d.page_count, 'storage_path', d.storage_path,
               'on_file', EXISTS (SELECT 1 FROM public.client_documents cd
                                   WHERE cd.id = d.source_client_document_id AND cd.contact_id = c.id))
             ORDER BY d."order", d.id)
        FROM public.esign_envelope_documents d WHERE d.envelope_id = e.id), '[]'::jsonb),
    'pages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('document_id', pg.source_document_id, 'source_page_index', pg.source_page_index)
             ORDER BY pg."order", pg.id)
        FROM public.esign_envelope_pages pg WHERE pg.envelope_id = e.id AND NOT pg.deleted), '[]'::jsonb),
    'signers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', s.id, 'role', s.role, 'order', s."order", 'email', s.email, 'status', s.status,
               'name', CASE WHEN s.role = 'co_signer' AND lower(btrim(sc.spouse_email)) = s.email
                            THEN sc.spouse_name ELSE sc.full_name END,
               'phone_last_four', s.phone_last_four, 'invited_at', s.invited_at,
               'first_viewed_at', s.first_viewed_at, 'signed_at', s.signed_at,
               'on_record', COALESCE(s.contact_id = c.id AND CASE s.role
                              WHEN 'primary' THEN lower(btrim(c.email)) = s.email
                              WHEN 'co_signer' THEN lower(btrim(c.spouse_email)) = s.email
                              ELSE false END, false),
               'phone_current', COALESCE(s.phone_last_four = right(regexp_replace(
                              CASE s.role WHEN 'co_signer' THEN c.spouse_phone ELSE c.phone END, '[^0-9]', '', 'g'), 4), false))
             ORDER BY s."order", s.id)
        FROM public.esign_envelope_signers s
        LEFT JOIN public.contacts sc ON sc.id = s.contact_id
       WHERE s.envelope_id = e.id), '[]'::jsonb),
    'boxes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'signer_id', f.signer_id, 'page_index', f.page_index, 'field_type', f.field_type,
               'x', f.x, 'y', f.y, 'width', f.width, 'height', f.height, 'required', f.required)
             ORDER BY f.page_index, f.y DESC, f.x, f.id)
        FROM public.esign_envelope_fields f WHERE f.envelope_id = e.id), '[]'::jsonb))
    FROM public.esign_envelopes e
    JOIN public.contacts c ON c.id = e.primary_contact_id
   WHERE e.id = p_envelope_id AND e.primary_contact_id = p_contact_id;
$$;

-- list_esign_envelopes: a contact's envelopes, newest first. NULL when there is no contact.
CREATE FUNCTION public.mcp_list_esign_envelopes(p_contact_id uuid, p_limit integer, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_total integer;
  v_rows jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id) THEN
    RETURN NULL;
  END IF;
  SELECT count(*)::integer INTO v_total FROM public.esign_envelopes e WHERE e.primary_contact_id = p_contact_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'envelope_id', e.id, 'title', e.title, 'status', e.status, 'made_by', e.created_via,
           'verification', e.verification_level, 'created_at', e.created_at, 'sent_at', e.sent_at,
           'expires_at', e.expires_at, 'completed_at', e.completed_at,
           'signers', (SELECT count(*) FROM public.esign_envelope_signers s WHERE s.envelope_id = e.id),
           'signed', (SELECT count(*) FROM public.esign_envelope_signers s WHERE s.envelope_id = e.id AND s.status = 'signed'))
         ORDER BY e.created_at DESC, e.id DESC), '[]'::jsonb)
    INTO v_rows
    FROM (SELECT * FROM public.esign_envelopes e0 WHERE e0.primary_contact_id = p_contact_id
           ORDER BY e0.created_at DESC, e0.id DESC LIMIT v_limit) e;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_list_esign_envelopes',
    jsonb_build_object('contact_id', p_contact_id, 'returned', jsonb_array_length(v_rows)), p_ip, p_user_agent);
  RETURN jsonb_build_object('contact_id', p_contact_id, 'envelopes', v_rows,
                            'truncated', v_total > jsonb_array_length(v_rows));
END;
$$;

-- list_esign_templates: the saved box layouts, with how many boxes each signer gets.
CREATE FUNCTION public.mcp_list_esign_templates(p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_rows jsonb;
BEGIN
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'template_id', t.id, 'name', t.name, 'description', t.description, 'page_count', t.page_count,
           'contact_boxes', (SELECT count(*) FROM public.esign_template_fields f WHERE f.template_id = t.id AND f.role = 'primary'),
           'spouse_boxes', (SELECT count(*) FROM public.esign_template_fields f WHERE f.template_id = t.id AND f.role = 'co_signer'))
         ORDER BY lower(t.name), t.id), '[]'::jsonb)
    INTO v_rows
    FROM (SELECT * FROM public.esign_templates t0 WHERE t0.deleted_at IS NULL
           ORDER BY lower(t0.name), t0.id LIMIT 200) t;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_list_esign_templates',
    jsonb_build_object('returned', jsonb_array_length(v_rows)), p_ip, p_user_agent);
  RETURN jsonb_build_object('templates', v_rows);
END;
$$;

-- get_esign_envelope: the snapshot, audited. NULL (and no row) when there is none.
CREATE FUNCTION public.mcp_get_esign_envelope(p_envelope_id uuid, p_contact_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_out jsonb := public.mcp_esign_snapshot(p_envelope_id, p_contact_id);
BEGIN
  IF v_out IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_get_esign_envelope',
    jsonb_build_object('contact_id', p_contact_id, 'envelope_id', p_envelope_id), p_ip, p_user_agent);
  RETURN v_out;
END;
$$;

-- view_esign_page: the snapshot, audited with the page about to be read.
CREATE FUNCTION public.mcp_view_esign_page(p_envelope_id uuid, p_contact_id uuid, p_page integer, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_out jsonb := public.mcp_esign_snapshot(p_envelope_id, p_contact_id);
BEGIN
  IF v_out IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_view_esign_page',
    jsonb_build_object('contact_id', p_contact_id, 'envelope_id', p_envelope_id, 'page', p_page), p_ip, p_user_agent);
  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- Drafts
-- ---------------------------------------------------------------------------

-- create_esign_draft, first step: the document and the people on the record, read and the
-- attempt audited in one transaction. The document must be this contact's own; one that
-- belongs to anyone else is not_found, the same as one that does not exist.
CREATE FUNCTION public.mcp_prepare_esign_draft(p_contact_id uuid, p_document_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_contact record;
  v_doc record;
  v_outcome text;
BEGIN
  SELECT c.id, c.first_name, c.last_name, c.email, c.phone, c.spouse_first_name, c.spouse_last_name,
         c.spouse_email, c.spouse_phone, c.archived_at
    INTO v_contact
    FROM public.contacts c WHERE c.id = p_contact_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'contact_not_found');
  END IF;
  SELECT d.id, d.original_filename, d.mime_type, d.storage_path, d.encryption_status, d.encryption_iv
    INTO v_doc
    FROM public.client_documents d WHERE d.id = p_document_id AND d.contact_id = p_contact_id;
  v_outcome := CASE
    WHEN v_contact.archived_at IS NOT NULL THEN 'archived'
    WHEN v_doc.id IS NULL THEN 'document_not_found'
    WHEN v_doc.mime_type <> 'application/pdf' THEN 'not_pdf'
    ELSE 'ok' END;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_create_esign_draft',
    jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id,
                       'outcome', CASE v_outcome WHEN 'ok' THEN 'attempt' ELSE 'refused' END)
      || CASE v_outcome WHEN 'ok' THEN '{}'::jsonb ELSE jsonb_build_object('reason', v_outcome) END,
    p_ip, p_user_agent);
  IF v_outcome <> 'ok' THEN
    RETURN jsonb_build_object('outcome', v_outcome);
  END IF;
  RETURN jsonb_build_object(
    'outcome', 'ok',
    'contact', jsonb_build_object('first_name', v_contact.first_name, 'last_name', v_contact.last_name,
                                  'email', v_contact.email, 'phone', v_contact.phone),
    'spouse', jsonb_build_object('first_name', v_contact.spouse_first_name, 'last_name', v_contact.spouse_last_name,
                                 'email', v_contact.spouse_email, 'phone', v_contact.spouse_phone),
    'document', jsonb_build_object('id', v_doc.id, 'filename', v_doc.original_filename, 'storage_path', v_doc.storage_path,
                                   'encryption_status', v_doc.encryption_status, 'encryption_iv', v_doc.encryption_iv));
END;
$$;

-- Whether the connector may change this envelope now: 'ok', or why not. Takes the row
-- lock send's claim and the owner's own edits take, so the answer holds to commit.
CREATE FUNCTION public.mcp_esign_draft_lock(p_envelope_id uuid, p_contact_id uuid, p_expected_revision integer)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row record;
BEGIN
  SELECT e.status, e.created_via, e.draft_revision INTO v_row
    FROM public.esign_envelopes e
   WHERE e.id = p_envelope_id AND e.primary_contact_id = p_contact_id
     FOR UPDATE;
  RETURN CASE
    WHEN NOT FOUND THEN 'not_found'
    WHEN v_row.created_via <> 'connector' THEN 'not_connector'
    WHEN v_row.status <> 'draft' THEN 'not_draft'
    WHEN v_row.draft_revision IS DISTINCT FROM p_expected_revision THEN 'changed'
    ELSE 'ok' END;
END;
$$;

-- place_esign_boxes: every box on the draft replaced in one transaction, each signer
-- through the function the owner's editor saves with. A signer given no box ends with none.
CREATE FUNCTION public.mcp_place_esign_boxes(
  p_envelope_id uuid, p_contact_id uuid, p_expected_revision integer, p_fields jsonb,
  p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_outcome text := public.mcp_esign_draft_lock(p_envelope_id, p_contact_id, p_expected_revision);
  v_signer uuid;
BEGIN
  IF v_outcome = 'ok' AND (jsonb_typeof(p_fields) IS DISTINCT FROM 'array' OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(p_fields) WHEN 'array' THEN p_fields ELSE '[]'::jsonb END) f
        WHERE NOT EXISTS (SELECT 1 FROM public.esign_envelope_signers s
                           WHERE s.envelope_id = p_envelope_id AND s.id::text = f ->> 'signer_id'))) THEN
    v_outcome := 'changed';
  END IF;
  IF v_outcome <> 'ok' THEN
    RETURN jsonb_build_object('outcome', v_outcome);
  END IF;
  FOR v_signer IN SELECT s.id FROM public.esign_envelope_signers s WHERE s.envelope_id = p_envelope_id ORDER BY s."order", s.id LOOP
    PERFORM public.esign_set_signer_fields(p_envelope_id, v_signer, COALESCE((
      SELECT jsonb_agg(f) FROM jsonb_array_elements(p_fields) f WHERE f ->> 'signer_id' = v_signer::text), '[]'::jsonb));
  END LOOP;
  PERFORM public.mcp_request_audit(p_actor, 'mcp_place_esign_boxes',
    jsonb_build_object('contact_id', p_contact_id, 'envelope_id', p_envelope_id, 'boxes', jsonb_array_length(p_fields)),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'placed');
END;
$$;

-- delete_esign_draft: a draft the connector made, at the content that was reviewed. The
-- row goes first (its children cascade), so a send racing this either wins and keeps its
-- files or finds no envelope. The caller then removes the draft's working copies; the
-- document on the contact's file is untouched.
CREATE FUNCTION public.mcp_delete_esign_draft(
  p_envelope_id uuid, p_contact_id uuid, p_expected_revision integer, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_outcome text := public.mcp_esign_draft_lock(p_envelope_id, p_contact_id, p_expected_revision);
BEGIN
  IF v_outcome <> 'ok' THEN
    RETURN jsonb_build_object('outcome', v_outcome);
  END IF;
  DELETE FROM public.esign_envelopes e WHERE e.id = p_envelope_id;
  PERFORM public.mcp_request_audit(p_actor, 'mcp_delete_esign_draft',
    jsonb_build_object('contact_id', p_contact_id, 'envelope_id', p_envelope_id, 'outcome', 'deleted'), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'deleted');
END;
$$;

-- ---------------------------------------------------------------------------
-- The resend's hourly claim
-- ---------------------------------------------------------------------------

CREATE FUNCTION public.mcp_claim_esign_resend(p_envelope_id uuid, p_contact_id uuid, p_signer_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_previous timestamptz;
  v_stamp timestamptz := now();
BEGIN
  SELECT s.connector_link_at INTO v_previous
    FROM public.esign_envelope_signers s
    JOIN public.esign_envelopes e ON e.id = s.envelope_id
   WHERE s.id = p_signer_id AND e.id = p_envelope_id
     AND e.primary_contact_id = p_contact_id AND e.created_via = 'connector'
     FOR UPDATE OF s;
  IF NOT FOUND OR v_previous >= v_stamp - interval '1 hour' THEN
    RETURN jsonb_build_object('claimed', false);
  END IF;
  UPDATE public.esign_envelope_signers s SET connector_link_at = v_stamp WHERE s.id = p_signer_id;
  RETURN jsonb_build_object('claimed', true, 'stamp', v_stamp::text, 'previous', v_previous::text);
END;
$$;

-- Hand the hour back when the resend certainly did not go out, only while the claim is
-- still the one being released.
CREATE FUNCTION public.mcp_release_esign_resend(p_signer_id uuid, p_stamp timestamptz, p_previous timestamptz)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.esign_envelope_signers s SET connector_link_at = p_previous
   WHERE s.id = p_signer_id AND s.connector_link_at = p_stamp;
  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: the server's alone
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  public.mcp_esign_snapshot(uuid, uuid),
  public.mcp_list_esign_envelopes(uuid, integer, uuid, text, text),
  public.mcp_list_esign_templates(uuid, text, text),
  public.mcp_get_esign_envelope(uuid, uuid, uuid, text, text),
  public.mcp_view_esign_page(uuid, uuid, integer, uuid, text, text),
  public.mcp_prepare_esign_draft(uuid, uuid, uuid, text, text),
  public.mcp_esign_draft_lock(uuid, uuid, integer),
  public.mcp_place_esign_boxes(uuid, uuid, integer, jsonb, uuid, text, text),
  public.mcp_delete_esign_draft(uuid, uuid, integer, uuid, text, text),
  public.mcp_claim_esign_resend(uuid, uuid, uuid),
  public.mcp_release_esign_resend(uuid, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.mcp_esign_snapshot(uuid, uuid),
  public.mcp_list_esign_envelopes(uuid, integer, uuid, text, text),
  public.mcp_list_esign_templates(uuid, text, text),
  public.mcp_get_esign_envelope(uuid, uuid, uuid, text, text),
  public.mcp_view_esign_page(uuid, uuid, integer, uuid, text, text),
  public.mcp_prepare_esign_draft(uuid, uuid, uuid, text, text),
  public.mcp_esign_draft_lock(uuid, uuid, integer),
  public.mcp_place_esign_boxes(uuid, uuid, integer, jsonb, uuid, text, text),
  public.mcp_delete_esign_draft(uuid, uuid, integer, uuid, text, text),
  public.mcp_claim_esign_resend(uuid, uuid, uuid),
  public.mcp_release_esign_resend(uuid, timestamptz, timestamptz)
  TO service_role;

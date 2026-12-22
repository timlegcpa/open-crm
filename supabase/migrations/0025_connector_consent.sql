-- 0025_connector_consent: what ties the AI connector's new tools together.
--
--   * An envelope the connector sends, or a signing link it sends again, goes nowhere while
--     its signer's address is one the connector set and the owner has not confirmed
--     (contacts.email_unconfirmed_since, 0022; spouse_email_unconfirmed_since, 0019).
--   * The consent screen names every power 0018 to 0024 added, so a connection approved on
--     the older wording must be approved again.

-- 0020's, with address_unconfirmed added to each signer. mcp-crm/esign.ts refuses on it.
CREATE OR REPLACE FUNCTION public.mcp_esign_snapshot(p_envelope_id uuid, p_contact_id uuid)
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
               'address_unconfirmed', COALESCE(CASE s.role
                              WHEN 'primary' THEN c.email_unconfirmed_since IS NOT NULL
                              WHEN 'co_signer' THEN c.spouse_email_unconfirmed_since IS NOT NULL END, false),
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

-- Equals CONSENT_VERSION in src/features/mcp/pages.tsx. Raise both whenever the wording of
-- the consent screen changes.
CREATE OR REPLACE FUNCTION public.mcp_consent_version()
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT 4 $$;

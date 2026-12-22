-- 0021_faxes: faxes sent from a client's documents and faxes received, through an
-- optional fax provider (Sinch). Without the provider's settings nothing here is written.
--
-- Rules this file keeps:
--   * A fax cannot be recalled and the provider offers no idempotency key, so it is asked to
--     send ONCE. fax_claim_send writes the row and the audit row in one transaction BEFORE
--     the provider is called, and the row's id is the caller's own request id: asking again
--     with the same id answers what is stored and sends nothing.
--   * An answer that does not say what happened is 'unknown'. It is never resent; only a
--     record found at the provider under our own label settles it (fax_settle).
--   * The connector faxes only a number in fax_numbers: one the owner has faxed from the CRM
--     or added there. Its go-ahead is a flag the assistant sets, and it reads what clients
--     wrote, so a number taken from a message must not be enough to send a document out.
--   * A status moves forward only. A late answer never overwrites a settled row.
--   * A document is sent only for the contact it belongs to. Another contact's document
--     and a missing one get the same answer.
--   * A received fax arrives with no contact: anyone can dial the number, so who sent it is
--     never inferred. The owner files it (fax_file) or dismisses it (fax_dismiss).
--   * Pages are stored encrypted. A filed fax's document row and the fax row share one
--     object, and nothing here deletes an object.
--   * The provider's copy is deleted only for a row this database has settled or holds
--     (fax_copies_to_clear).
--   * Every function is the server's alone. The owner's browser reads the tables and
--     writes only its list of allowed numbers, through fax_number_set; a client sees none of it.

CREATE TABLE public.faxes (
  -- For a sent fax, the request id the caller made: the lock against sending twice.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  direction text NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  status text NOT NULL CHECK (status IN ('attempting', 'sending', 'delivered', 'failed', 'unknown', 'received')),
  provider_fax_id text UNIQUE CHECK (char_length(provider_fax_id) BETWEEN 1 AND 100),
  -- The other side. Null on a received fax whose sender withheld the number.
  remote_number text CHECK (char_length(remote_number) BETWEEN 1 AND 40),
  contact_id uuid REFERENCES public.contacts (id) ON DELETE SET NULL,
  document_id uuid REFERENCES public.client_documents (id) ON DELETE SET NULL,
  -- The name as sent, kept when the document goes. Cleared when the contact is deleted.
  document_name text CHECK (char_length(document_name) BETWEEN 1 AND 255),
  pages integer CHECK (pages >= 0),
  failure_code text CHECK (failure_code ~ '^[a-z_]{1,40}$'),
  storage_path text CHECK (char_length(storage_path) BETWEEN 1 AND 1024),
  encryption_iv text,
  file_size bigint CHECK (file_size > 0 AND file_size <= 26214416),
  filed_at timestamptz,
  dismissed_at timestamptz,
  provider_copy_deleted_at timestamptz,
  created_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT faxes_status_matches_direction CHECK ((direction = 'inbound') = (status = 'received')),
  CONSTRAINT faxes_inbound_has_no_contact
    CHECK (direction = 'outbound' OR (contact_id IS NULL AND document_id IS NULL AND document_name IS NULL)),
  CONSTRAINT faxes_outbound_is_named
    CHECK (direction = 'inbound' OR (document_name IS NOT NULL AND remote_number IS NOT NULL AND storage_path IS NULL)),
  -- Pages are held whole and encrypted, or not at all.
  CONSTRAINT faxes_pages_are_encrypted
    CHECK ((storage_path IS NULL) = (encryption_iv IS NULL) AND (storage_path IS NULL) = (file_size IS NULL)),
  CONSTRAINT faxes_handled_once CHECK (filed_at IS NULL OR dismissed_at IS NULL),
  CONSTRAINT faxes_only_inbound_is_handled
    CHECK (direction = 'inbound' OR (filed_at IS NULL AND dismissed_at IS NULL))
);

COMMENT ON TABLE public.faxes IS
  'Sent and received faxes. Server-written; the owner reads. A sent row is written before the provider is called.';

-- The same document to the same number is on its way at most once.
CREATE UNIQUE INDEX idx_faxes_one_in_flight ON public.faxes (document_id, remote_number)
  WHERE direction = 'outbound' AND status IN ('attempting', 'sending');
CREATE INDEX idx_faxes_waiting ON public.faxes (created_at DESC)
  WHERE direction = 'inbound' AND filed_at IS NULL AND dismissed_at IS NULL;
CREATE INDEX idx_faxes_direction_created ON public.faxes (direction, created_at DESC);
CREATE INDEX idx_faxes_contact ON public.faxes (contact_id);
CREATE INDEX idx_faxes_document ON public.faxes (document_id);
CREATE INDEX idx_faxes_created_by ON public.faxes (created_by);

CREATE TRIGGER trg_faxes_updated_at
  BEFORE UPDATE ON public.faxes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- A deleted contact leaves the record that a fax went out, without the file name, which
-- often carries theirs.
CREATE FUNCTION public.faxes_forget_contact()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.contact_id IS NOT NULL AND NEW.contact_id IS NULL THEN
    NEW.document_name := 'Deleted contact';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_faxes_forget_contact
  BEFORE UPDATE OF contact_id ON public.faxes
  FOR EACH ROW EXECUTE FUNCTION public.faxes_forget_contact();

-- The numbers the connector may fax. Only the owner's own acts add one: sending there from
-- the CRM (fax_claim_send), or adding it on the Faxes page (fax_number_allow).
CREATE TABLE public.fax_numbers (
  number text PRIMARY KEY CHECK (number ~ '^\+1[2-9][0-9]{9}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.fax_numbers IS
  'Numbers an AI assistant may fax. Added by the owner only: by faxing one from the CRM, or on the Faxes page.';

ALTER TABLE public.fax_numbers ENABLE ROW LEVEL SECURITY;
CREATE POLICY fax_numbers_mfa_gate ON public.fax_numbers AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY fax_numbers_owner_select ON public.fax_numbers
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

ALTER TABLE public.faxes ENABLE ROW LEVEL SECURITY;
CREATE POLICY faxes_mfa_gate ON public.faxes AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY faxes_owner_select ON public.faxes
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

-- ---------------------------------------------------------------------------
-- Sending
-- ---------------------------------------------------------------------------

-- One audit row for either door: the connector's rows carry source 'mcp', the CRM's do not.
CREATE FUNCTION public.fax_audit(p_via text, p_actor uuid, p_action text, p_details jsonb, p_ip text, p_user_agent text)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  PERFORM public.mcp_audit_row(p_actor, p_action,
    p_details || jsonb_build_object('source', CASE WHEN p_via = 'mcp' THEN 'mcp' ELSE 'crm' END), p_ip, p_user_agent);
END;
$$;

-- The owner adds or removes a number the connector may fax. True when something changed.
CREATE FUNCTION public.fax_number_set(p_number text, p_allowed boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.is_owner() THEN
    RAISE EXCEPTION 'owner required' USING ERRCODE = '42501';
  END IF;
  IF p_allowed THEN
    INSERT INTO public.fax_numbers (number) VALUES (p_number) ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM public.fax_numbers WHERE number = p_number;
  END IF;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM public.mcp_audit_row(auth.uid(), CASE WHEN p_allowed THEN 'fax_number_allowed' ELSE 'fax_number_removed' END,
    jsonb_build_object('source', 'crm', 'last_four', right(p_number, 4)), NULL, NULL);
  RETURN true;
END;
$$;

-- What would be sent: the contact's document, and the last fax of it to that number. A
-- document that is not this contact's answers as a missing one. storage_path goes to the
-- server only.
CREATE FUNCTION public.fax_source(p_contact_id uuid, p_document_id uuid, p_number text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_doc record;
  v_last jsonb;
BEGIN
  SELECT d.id, d.contact_id, d.original_filename, d.mime_type, d.storage_path, d.encryption_status,
         d.encryption_iv, d.file_size, c.first_name, c.last_name
    INTO v_doc
    FROM public.client_documents d JOIN public.contacts c ON c.id = d.contact_id
   WHERE d.id = p_document_id AND d.contact_id = p_contact_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_doc.mime_type <> 'application/pdf' THEN
    RETURN jsonb_build_object('outcome', 'not_pdf');
  END IF;

  SELECT jsonb_build_object('id', f.id, 'status', f.status, 'created_at', f.created_at) INTO v_last
    FROM public.faxes f
   WHERE f.document_id = p_document_id AND f.remote_number = p_number AND f.direction = 'outbound'
   ORDER BY f.created_at DESC, f.id DESC LIMIT 1;

  RETURN jsonb_build_object(
    'outcome', 'ok', 'contact_id', v_doc.contact_id, 'first_name', v_doc.first_name, 'last_name', v_doc.last_name,
    'document_id', v_doc.id, 'filename', v_doc.original_filename, 'file_size', v_doc.file_size,
    'storage_path', v_doc.storage_path, 'encryption_status', v_doc.encryption_status,
    'encryption_iv', v_doc.encryption_iv, 'last_fax', v_last);
END;
$$;

-- Take the one right to send this fax, with its audit row. 'claimed' is the only answer
-- on which the provider is called.
--   existing      this id was used before: what is stored, and nothing is sent
--   id_taken      this id belongs to a different fax
--   in_progress   the same document is already on its way to that number
--   unconfirmed   a fax of it to that number has had no answer for less than 30 minutes
--   changed       the stored file is not the one that was read
--   number_not_allowed  the connector asked, and the number is not in fax_numbers
CREATE FUNCTION public.fax_claim_send(
  p_id uuid, p_contact_id uuid, p_document_id uuid, p_number text, p_storage_path text,
  p_via text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row public.faxes%ROWTYPE;
  v_name text;
  v_path text;
BEGIN
  SELECT * INTO v_row FROM public.faxes WHERE id = p_id;
  IF FOUND THEN
    IF v_row.direction = 'outbound' AND v_row.contact_id = p_contact_id
       AND v_row.document_id = p_document_id AND v_row.remote_number = p_number THEN
      RETURN jsonb_build_object('outcome', 'existing', 'status', v_row.status, 'failure_code', v_row.failure_code);
    END IF;
    RETURN jsonb_build_object('outcome', 'id_taken');
  END IF;

  SELECT d.original_filename, d.storage_path INTO v_name, v_path
    FROM public.client_documents d
   WHERE d.id = p_document_id AND d.contact_id = p_contact_id AND d.mime_type = 'application/pdf'
   FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_path IS DISTINCT FROM p_storage_path THEN
    RETURN jsonb_build_object('outcome', 'changed');
  END IF;
  -- Anything but the owner's own send is held to the list.
  IF p_via IS DISTINCT FROM 'crm' AND NOT EXISTS (SELECT 1 FROM public.fax_numbers n WHERE n.number = p_number) THEN
    RETURN jsonb_build_object('outcome', 'number_not_allowed');
  END IF;

  IF EXISTS (SELECT 1 FROM public.faxes f
              WHERE f.document_id = p_document_id AND f.remote_number = p_number
                AND f.status = 'unknown' AND f.created_at > now() - interval '30 minutes') THEN
    RETURN jsonb_build_object('outcome', 'unconfirmed');
  END IF;

  BEGIN
    INSERT INTO public.faxes (id, direction, status, remote_number, contact_id, document_id, document_name, created_by)
    VALUES (p_id, 'outbound', 'attempting', p_number, p_contact_id, p_document_id, v_name, p_actor);
  EXCEPTION WHEN unique_violation THEN
    -- Another call holds this id, or this document is already going to this number.
    RETURN jsonb_build_object('outcome', 'in_progress');
  END;
  IF p_via = 'crm' THEN
    INSERT INTO public.fax_numbers (number) VALUES (p_number) ON CONFLICT DO NOTHING;
  END IF;

  PERFORM public.fax_audit(p_via, p_actor, CASE WHEN p_via = 'mcp' THEN 'mcp_send_fax' ELSE 'fax_sent' END,
    jsonb_build_object('fax_id', p_id, 'contact_id', p_contact_id, 'document_id', p_document_id, 'outcome', 'attempt'),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'claimed');
END;
$$;

-- Record what the provider said about a sent fax. Forward only: attempting to any state,
-- sending to an end, unknown to whatever the provider's own record shows. True when it moved.
CREATE FUNCTION public.fax_settle(
  p_id uuid, p_status text, p_provider_fax_id text, p_failure_code text, p_pages integer, p_completed_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.faxes f
     SET status = p_status,
         provider_fax_id = COALESCE(f.provider_fax_id, p_provider_fax_id),
         failure_code = CASE WHEN p_status = 'failed' THEN COALESCE(p_failure_code, 'not_delivered') END,
         pages = COALESCE(p_pages, f.pages),
         completed_at = COALESCE(p_completed_at, f.completed_at)
   WHERE f.id = p_id AND f.direction = 'outbound'
     AND ((f.status = 'attempting' AND p_status IN ('sending', 'delivered', 'failed', 'unknown'))
          OR (f.status = 'sending' AND p_status IN ('delivered', 'failed'))
          OR (f.status = 'unknown' AND p_status IN ('sending', 'delivered', 'failed')
              AND COALESCE(f.provider_fax_id, p_provider_fax_id) IS NOT NULL));
  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- The five-minute check
-- ---------------------------------------------------------------------------

-- Sends whose outcome is still open. A send with no recorded answer after five minutes
-- lost its function, and one still 'sending' after three days lost its provider record:
-- both are 'unknown'. An unknown one is looked for for 30 days.
CREATE FUNCTION public.fax_open_sends()
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.faxes SET status = 'unknown'
   WHERE direction = 'outbound'
     AND ((status = 'attempting' AND created_at < now() - interval '5 minutes')
          OR (status = 'sending' AND created_at < now() - interval '3 days'));
  RETURN (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'provider_fax_id', f.provider_fax_id,
                                                 'status', f.status, 'created_at', f.created_at)
                              ORDER BY f.created_at), '[]'::jsonb)
      FROM (SELECT * FROM public.faxes s
             WHERE s.direction = 'outbound' AND s.status IN ('sending', 'unknown')
               AND s.created_at > now() - interval '30 days'
             ORDER BY s.created_at DESC LIMIT 200) f);
END;
$$;

-- Which of these provider ids need no more work: held, handled, too large to hold, or
-- still unreadable a day after it was first seen.
CREATE FUNCTION public.fax_received_done(p_provider_fax_ids text[])
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(jsonb_agg(f.provider_fax_id), '[]'::jsonb)
    FROM public.faxes f
   WHERE f.provider_fax_id = ANY (p_provider_fax_ids)
     AND (f.storage_path IS NOT NULL OR f.filed_at IS NOT NULL OR f.dismissed_at IS NOT NULL
          OR f.failure_code = 'too_large' OR f.created_at < now() - interval '1 day');
$$;

-- Take in one received fax. A row whose pages could not be read before is filled in when
-- they can be; a row that already holds pages is left as it is.
CREATE FUNCTION public.fax_receive(
  p_provider_fax_id text, p_remote_number text, p_pages integer, p_received_at timestamptz,
  p_failure_code text, p_storage_path text, p_encryption_iv text, p_file_size bigint)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_new boolean;
BEGIN
  INSERT INTO public.faxes AS f (direction, status, provider_fax_id, remote_number, pages, failure_code,
                                 storage_path, encryption_iv, file_size, completed_at)
  VALUES ('inbound', 'received', p_provider_fax_id, p_remote_number, p_pages, p_failure_code,
          p_storage_path, p_encryption_iv, p_file_size, p_received_at)
  ON CONFLICT (provider_fax_id) DO UPDATE
     SET storage_path = EXCLUDED.storage_path, encryption_iv = EXCLUDED.encryption_iv,
         file_size = EXCLUDED.file_size, pages = EXCLUDED.pages, failure_code = EXCLUDED.failure_code
   WHERE f.direction = 'inbound' AND f.storage_path IS NULL AND EXCLUDED.storage_path IS NOT NULL
  RETURNING (xmax = 0) INTO v_new;
  RETURN CASE WHEN v_new IS NULL THEN 'held' WHEN v_new THEN 'received' ELSE 'filled' END;
END;
$$;

-- The provider's copies this database no longer needs: a sent fax with a final answer, a
-- received one whose pages are held here.
CREATE FUNCTION public.fax_copies_to_clear()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', c.id, 'provider_fax_id', c.provider_fax_id)), '[]'::jsonb)
    FROM (SELECT f.id, f.provider_fax_id FROM public.faxes f
           WHERE f.provider_fax_id IS NOT NULL AND f.provider_copy_deleted_at IS NULL
             AND (f.status IN ('delivered', 'failed') OR (f.status = 'received' AND f.storage_path IS NOT NULL))
           ORDER BY f.updated_at, f.id LIMIT 50) c;
$$;

CREATE FUNCTION public.fax_copy_cleared(p_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  UPDATE public.faxes SET provider_copy_deleted_at = now() WHERE id = p_id AND provider_copy_deleted_at IS NULL;
$$;

-- ---------------------------------------------------------------------------
-- The owner's side of a fax
-- ---------------------------------------------------------------------------

-- Where a received fax's pages are, recorded as a read before anything is opened.
CREATE FUNCTION public.fax_open(p_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row public.faxes%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.faxes WHERE id = p_id AND direction = 'inbound' AND storage_path IS NOT NULL;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM public.fax_audit('crm', p_actor, 'fax_viewed', jsonb_build_object('fax_id', p_id), p_ip, p_user_agent);
  RETURN jsonb_build_object('storage_path', v_row.storage_path, 'encryption_iv', v_row.encryption_iv);
END;
$$;

-- What a confirmation page states about a delivered fax.
CREATE FUNCTION public.fax_confirmation(p_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object('document_name', f.document_name, 'remote_number', f.remote_number, 'pages', f.pages,
                            'completed_at', f.completed_at, 'created_at', f.created_at, 'provider_fax_id', f.provider_fax_id)
    FROM public.faxes f
   WHERE f.id = p_id AND f.direction = 'outbound' AND f.status = 'delivered';
$$;

-- File a received fax to a contact: one document row over the fax's own object, in the
-- section the owner shares with the client. /Faxes/ is made when it is missing; any other
-- folder must exist.
CREATE FUNCTION public.fax_file(
  p_id uuid, p_contact_id uuid, p_name text, p_folder_path text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row public.faxes%ROWTYPE;
  v_name text := btrim(p_name);
  v_document uuid;
BEGIN
  SELECT * INTO v_row FROM public.faxes WHERE id = p_id AND direction = 'inbound' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_row.filed_at IS NOT NULL OR v_row.dismissed_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_handled');
  END IF;
  IF v_row.storage_path IS NULL THEN
    RETURN jsonb_build_object('outcome', 'no_file');
  END IF;
  PERFORM 1 FROM public.contacts c WHERE c.id = p_contact_id AND c.archived_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'contact_unavailable');
  END IF;
  IF v_name IS NULL OR v_name = '' THEN
    RETURN jsonb_build_object('outcome', 'invalid_name');
  END IF;
  IF lower(right(v_name, 4)) <> '.pdf' THEN
    v_name := v_name || '.pdf';
  END IF;

  IF p_folder_path = '/Faxes/' THEN
    INSERT INTO public.client_folders (contact_id, parent_path, name, held_by)
    VALUES (p_contact_id, '/', 'Faxes', 'owner')
    ON CONFLICT (contact_id, parent_path, name, held_by) DO NOTHING;
  END IF;

  BEGIN
    INSERT INTO public.client_documents (contact_id, uploaded_by, filename, original_filename, storage_path, file_size,
                                         mime_type, folder_path, held_by, encryption_iv, encryption_status)
    VALUES (p_contact_id, p_actor, regexp_replace(v_row.storage_path, '^.*/', ''), v_name, v_row.storage_path, v_row.file_size,
            'application/pdf', p_folder_path, 'owner', v_row.encryption_iv, 'encrypted')
    RETURNING id INTO v_document;
  EXCEPTION
    WHEN check_violation THEN
      RETURN jsonb_build_object('outcome', 'invalid_name');
    WHEN no_data_found THEN
      RETURN jsonb_build_object('outcome', 'invalid_folder');
  END;

  UPDATE public.faxes SET filed_at = now() WHERE id = p_id;
  PERFORM public.fax_audit('crm', p_actor, 'fax_filed',
    jsonb_build_object('fax_id', p_id, 'contact_id', p_contact_id, 'document_id', v_document), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'filed', 'document_id', v_document);
END;
$$;

-- Take a received fax off the waiting list. Its pages stay stored.
CREATE FUNCTION public.fax_dismiss(p_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.faxes SET dismissed_at = now()
   WHERE id = p_id AND direction = 'inbound' AND filed_at IS NULL AND dismissed_at IS NULL;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome',
      CASE WHEN EXISTS (SELECT 1 FROM public.faxes f WHERE f.id = p_id AND f.direction = 'inbound')
           THEN 'already_handled' ELSE 'not_found' END);
  END IF;
  PERFORM public.fax_audit('crm', p_actor, 'fax_dismissed', jsonb_build_object('fax_id', p_id), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'dismissed');
END;
$$;

-- ---------------------------------------------------------------------------
-- The AI connector's reads
-- ---------------------------------------------------------------------------

-- The faxes waiting to be filed, and the latest sent. Never a path or a page.
CREATE FUNCTION public.mcp_list_faxes(p_limit integer, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_waiting integer;
  v_received jsonb;
  v_sent jsonb;
BEGIN
  SELECT count(*)::integer INTO v_waiting FROM public.faxes f
   WHERE f.direction = 'inbound' AND f.filed_at IS NULL AND f.dismissed_at IS NULL;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'from', f.remote_number, 'pages', f.pages,
           'problem', f.failure_code, 'received_at', COALESCE(f.completed_at, f.created_at))
           ORDER BY f.created_at DESC, f.id), '[]'::jsonb) INTO v_received
    FROM (SELECT * FROM public.faxes i WHERE i.direction = 'inbound' AND i.filed_at IS NULL AND i.dismissed_at IS NULL
           ORDER BY i.created_at DESC, i.id LIMIT v_limit) f;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'to', f.remote_number, 'status', f.status,
           'problem', f.failure_code, 'pages', f.pages, 'contact_id', f.contact_id, 'document_id', f.document_id,
           'filename', f.document_name, 'created_at', f.created_at, 'completed_at', f.completed_at)
           ORDER BY f.created_at DESC, f.id), '[]'::jsonb) INTO v_sent
    FROM (SELECT * FROM public.faxes o WHERE o.direction = 'outbound'
           ORDER BY o.created_at DESC, o.id LIMIT v_limit) f;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_list_faxes',
    jsonb_build_object('received', jsonb_array_length(v_received), 'sent', jsonb_array_length(v_sent)), p_ip, p_user_agent);
  RETURN jsonb_build_object('waiting', v_waiting, 'received', v_received, 'sent', v_sent);
END;
$$;

-- fax_source, recorded as the connector's read when it found the file. A number the owner has
-- not allowed is refused here already, so nobody is asked to confirm a fax that cannot go.
CREATE FUNCTION public.mcp_preview_fax(
  p_contact_id uuid, p_document_id uuid, p_number text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_source jsonb := public.fax_source(p_contact_id, p_document_id, p_number);
BEGIN
  IF v_source ->> 'outcome' = 'ok' AND NOT EXISTS (SELECT 1 FROM public.fax_numbers n WHERE n.number = p_number) THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_preview_fax',
      jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id, 'outcome', 'refused', 'reason', 'number_not_allowed'),
      p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'number_not_allowed');
  END IF;
  IF v_source ->> 'outcome' = 'ok' THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_preview_fax',
      jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id), p_ip, p_user_agent);
  END IF;
  RETURN v_source;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON public.faxes, public.fax_numbers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.faxes, public.fax_numbers TO authenticated;
GRANT SELECT, INSERT ON public.fax_numbers TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.faxes TO service_role;

REVOKE ALL ON FUNCTION
  public.faxes_forget_contact(),
  public.fax_number_set(text, boolean),
  public.fax_audit(text, uuid, text, jsonb, text, text),
  public.fax_source(uuid, uuid, text),
  public.fax_claim_send(uuid, uuid, uuid, text, text, text, uuid, text, text),
  public.fax_settle(uuid, text, text, text, integer, timestamptz),
  public.fax_open_sends(),
  public.fax_received_done(text[]),
  public.fax_receive(text, text, integer, timestamptz, text, text, text, bigint),
  public.fax_copies_to_clear(),
  public.fax_copy_cleared(uuid),
  public.fax_open(uuid, uuid, text, text),
  public.fax_confirmation(uuid),
  public.fax_file(uuid, uuid, text, text, uuid, text, text),
  public.fax_dismiss(uuid, uuid, text, text),
  public.mcp_list_faxes(integer, uuid, text, text),
  public.mcp_preview_fax(uuid, uuid, text, uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.fax_audit(text, uuid, text, jsonb, text, text),
  public.fax_source(uuid, uuid, text),
  public.fax_claim_send(uuid, uuid, uuid, text, text, text, uuid, text, text),
  public.fax_settle(uuid, text, text, text, integer, timestamptz),
  public.fax_open_sends(),
  public.fax_received_done(text[]),
  public.fax_receive(text, text, integer, timestamptz, text, text, text, bigint),
  public.fax_copies_to_clear(),
  public.fax_copy_cleared(uuid),
  public.fax_open(uuid, uuid, text, text),
  public.fax_confirmation(uuid),
  public.fax_file(uuid, uuid, text, text, uuid, text, text),
  public.fax_dismiss(uuid, uuid, text, text),
  public.mcp_list_faxes(integer, uuid, text, text),
  public.mcp_preview_fax(uuid, uuid, text, uuid, text, text)
TO service_role;

-- The owner's own act (it checks is_owner itself).
GRANT EXECUTE ON FUNCTION public.fax_number_set(text, boolean) TO authenticated;

-- 0026_document_scan: the optional virus scan of stored documents. A scanner the owner runs
-- asks the document-scan function which files wait, reads each one and says what it found.
-- With no scanner nothing here is written and every document opens as before.
--
-- Rules this file keeps:
--   * A file nobody has scanned is never refused. Only a virus found locks one.
--   * What a scan found is kept by STORED OBJECT (document_scans, by storage path), not on the
--     document's row: one object can back several rows (a copy, a filed fax, a signed PDF for
--     each signer), and a row can be deleted while its object stays. An object is never
--     overwritten (every upload to the bucket refuses an existing path), so a path still holds
--     the bytes that were scanned.
--   * It is the owner's to read and the server's to write. A client may read their own
--     documents' rows, and must not learn from them which rule caught a file: they learn that
--     it cannot be opened, when they open it.
--   * Nothing the app runs lifts a lock: no role it uses may delete a scan, a later clean
--     result changes nothing, and the server is refused a write that would clear one. A person
--     lifts one in the SQL editor (docs/configuration.md).
--   * A result counts only for bytes handed out in the last hour.
--   * Flags are rule names from a fixed list (_shared/document-scan.ts), never words from a
--     file. They warn; they do not lock.
--   * What was copied from a locked object is locked with it, through any number of envelopes:
--     an envelope made from one, its working files, its signed PDF, and an envelope made from
--     that. It is asked at the moment of each read, of a record of copies (document_copies)
--     that outlives the envelope, so it holds whichever goes first: the envelope or the scan.
--
-- Depends on: 0001_core (is_owner, mfa_session_ok, org_profile, app_settings), 0003_documents,
-- 0006_esign, 0007_mcp (mcp_audit_row), 0017 and 0018 (the two replaced reads), 0020.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- No row: not scanned yet.
CREATE TABLE public.document_scans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- In the client-documents bucket. No foreign key: rows go, the object and its lock stay.
  storage_path text NOT NULL UNIQUE CHECK (char_length(storage_path) BETWEEN 1 AND 1024),
  virus_scanned_at timestamptz NOT NULL DEFAULT now(),
  -- What was found. Not null means the object is locked.
  virus_name text CHECK (char_length(virus_name) BETWEEN 1 AND 120),
  injection_risk text NOT NULL DEFAULT 'none' CHECK (injection_risk IN ('none', 'suspect')),
  injection_flags jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(injection_flags) = 'array' AND pg_column_size(injection_flags) <= 4096),
  active_content_flags jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(active_content_flags) = 'array' AND pg_column_size(active_content_flags) <= 4096),
  -- When the owner's email about a lock went. NULL on a locked object: owed.
  alerted_at timestamptz
);
CREATE INDEX idx_document_scans_owed ON public.document_scans (virus_scanned_at) WHERE virus_name IS NOT NULL AND alerted_at IS NULL;
-- Locked objects are few, and every read asks for them.
CREATE INDEX idx_document_scans_locked ON public.document_scans (storage_path) WHERE virus_name IS NOT NULL;
CREATE INDEX idx_client_documents_storage_path ON public.client_documents (storage_path);

-- Which stored object an envelope was made from. Never removed, not even with the envelope:
-- the signed PDF may stay on file. An envelope that ever held a locked file stays locked,
-- even if that file is taken off the draft; the owner makes another.
CREATE TABLE public.document_copies (
  envelope_id uuid NOT NULL,
  source_storage_path text NOT NULL,
  PRIMARY KEY (envelope_id, source_storage_path)
);

-- What the scanner was last handed for each document: what a result is checked against.
CREATE TABLE public.document_scan_leases (
  document_id uuid PRIMARY KEY,
  -- When the scanner last asked for it, whether or not it could be read.
  attempted_at timestamptz NOT NULL DEFAULT now(),
  storage_path text,
  sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  handed_at timestamptz
);

ALTER TABLE public.document_scans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_copies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_scan_leases ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_scans_mfa_gate ON public.document_scans AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY document_copies_mfa_gate ON public.document_copies AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY document_scan_leases_mfa_gate ON public.document_scan_leases AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY document_scans_owner_select ON public.document_scans
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));
CREATE POLICY document_copies_owner_select ON public.document_copies
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

-- Runs as the caller, so current_user says who is writing.
CREATE FUNCTION public.document_scan_lock_holds()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'service_role' THEN
    RAISE EXCEPTION 'A locked document stays locked' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_document_scan_lock_holds
  BEFORE UPDATE ON public.document_scans
  FOR EACH ROW WHEN (OLD.virus_name IS NOT NULL AND NEW.virus_name IS DISTINCT FROM OLD.virus_name)
  EXECUTE FUNCTION public.document_scan_lock_holds();

INSERT INTO public.document_copies (envelope_id, source_storage_path)
SELECT DISTINCT ed.envelope_id, d.storage_path
  FROM public.esign_envelope_documents ed JOIN public.client_documents d ON d.id = ed.source_client_document_id;

CREATE FUNCTION public.record_document_copy()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.document_copies (envelope_id, source_storage_path)
  SELECT NEW.envelope_id, d.storage_path FROM public.client_documents d WHERE d.id = NEW.source_client_document_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_esign_document_copy
  AFTER INSERT OR UPDATE OF source_client_document_id ON public.esign_envelope_documents
  FOR EACH ROW WHEN (NEW.source_client_document_id IS NOT NULL)
  EXECUTE FUNCTION public.record_document_copy();

-- As in 0006, with the document on file the PDF was copied from, so no copy is ever stored
-- without its link.
DROP FUNCTION public.esign_insert_document_with_pages(uuid, uuid, text, text, bigint, integer);
CREATE FUNCTION public.esign_insert_document_with_pages(
  p_envelope_id uuid,
  p_document_id uuid,
  p_file_name text,
  p_storage_path text,
  p_byte_size bigint,
  p_page_count integer,
  p_source_client_document_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_status text;
  v_doc_order integer;
  v_page_start integer;
  v_pages jsonb;
BEGIN
  IF p_page_count IS NULL OR p_page_count < 1 THEN
    RAISE EXCEPTION 'page_count must be >= 1' USING ERRCODE = '22023';
  END IF;

  SELECT e.status INTO v_status FROM public.esign_envelopes e WHERE e.id = p_envelope_id FOR UPDATE;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'envelope not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'envelope is not a draft' USING ERRCODE = '55000';
  END IF;

  SELECT COALESCE(MAX(d."order") + 1, 0) INTO v_doc_order
    FROM public.esign_envelope_documents d WHERE d.envelope_id = p_envelope_id;
  SELECT COALESCE(MAX(pg."order") + 1, 0) INTO v_page_start
    FROM public.esign_envelope_pages pg WHERE pg.envelope_id = p_envelope_id;

  INSERT INTO public.esign_envelope_documents (id, envelope_id, "order", file_name, storage_path, byte_size, page_count, source_client_document_id)
  VALUES (p_document_id, p_envelope_id, v_doc_order, p_file_name, p_storage_path, p_byte_size, p_page_count, p_source_client_document_id);

  WITH inserted AS (
    INSERT INTO public.esign_envelope_pages (envelope_id, source_document_id, source_page_index, "order", deleted)
    SELECT p_envelope_id, p_document_id, i, v_page_start + i, false
      FROM pg_catalog.generate_series(0, p_page_count - 1) AS i
    RETURNING id, "order", source_page_index
  )
  SELECT COALESCE(
           jsonb_agg(jsonb_build_object('id', ins.id, 'order', ins."order", 'source_page_index', ins.source_page_index)
                     ORDER BY ins."order"),
           '[]'::jsonb)
    INTO v_pages
    FROM inserted ins;

  RETURN jsonb_build_object('document_order', v_doc_order, 'pages', v_pages);
END;
$$;
REVOKE ALL ON FUNCTION public.esign_insert_document_with_pages(uuid, uuid, text, text, bigint, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.esign_insert_document_with_pages(uuid, uuid, text, text, bigint, integer, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- The one question
-- ---------------------------------------------------------------------------

-- The envelope a signed PDF belongs to, from its path. NULL for any other object.
CREATE FUNCTION public.signed_pdf_envelope(p_path text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT substring(lower(p_path) FROM '/esign/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.pdf$')::uuid;
$$;

-- Whether a stored object may not be opened: locked itself, or copied from a locked one by way
-- of an envelope (esign-working/{envelope}/..., client-documents/{contact}/esign/{envelope}.pdf),
-- which may itself have been made from another envelope's signed PDF. An envelope's working files
-- and every signer's copy of its signed PDF stand or fall together, so those match by
-- envelope. UNION drops what was seen, so a loop ends.
-- SECURITY INVOKER: the server and the owner read both tables, and nobody else is told.
CREATE FUNCTION public.document_object_locked(p_bucket text, p_path text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH RECURSIVE origin(path) AS (
    SELECT CASE p_bucket
             WHEN 'client-documents' THEN p_path
             WHEN 'esign-working' THEN '/esign/' || split_part(p_path, '/', 1) || '.pdf'
           END
    UNION
    SELECT c.source_storage_path
      FROM origin o
      JOIN public.document_copies c
        ON c.envelope_id = public.signed_pdf_envelope(o.path)
  )
  SELECT EXISTS (
    SELECT 1 FROM origin o JOIN public.document_scans s
        ON s.storage_path = o.path OR public.signed_pdf_envelope(s.storage_path) = public.signed_pdf_envelope(o.path)
     WHERE s.virus_name IS NOT NULL);
$$;

-- The same, for a document. NULL when there is no such document.
CREATE FUNCTION public.document_locked(p_document_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT public.document_object_locked('client-documents', d.storage_path)
    FROM public.client_documents d WHERE d.id = p_document_id;
$$;

-- The owner's browser reads both buckets straight from Storage, so Storage asks too.
DROP POLICY client_documents_owner_select ON storage.objects;
CREATE POLICY client_documents_owner_select ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'client-documents' AND (SELECT public.is_owner()) AND NOT public.document_object_locked('client-documents', name));
DROP POLICY esign_working_owner_select ON storage.objects;
CREATE POLICY esign_working_owner_select ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'esign-working' AND (SELECT public.is_owner()) AND NOT public.document_object_locked('esign-working', name));

-- What the owner's screens say about one contact's documents, by document id: the locked, the
-- flagged and, once scanning is set up, those that wait. Nothing about the rest.
CREATE FUNCTION public.contact_document_scans(p_contact_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_set_up boolean;
BEGIN
  IF NOT public.is_owner() THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;
  v_set_up := EXISTS (SELECT 1 FROM public.app_settings a WHERE a.key = 'document_scan');
  RETURN (
    SELECT COALESCE(jsonb_object_agg(f.id, to_jsonb(f) - 'id'), '{}'::jsonb)
      FROM (SELECT d.id, k.locked, s.virus_name, COALESCE(s.injection_risk, 'none') AS injection_risk,
                   COALESCE(s.active_content_flags, '[]'::jsonb) AS active_content_flags,
                   v_set_up AND s.id IS NULL AND NOT k.locked AS waiting
              FROM public.client_documents d
              LEFT JOIN public.document_scans s ON s.storage_path = d.storage_path
             CROSS JOIN LATERAL (SELECT public.document_object_locked('client-documents', d.storage_path) AS locked) k
             WHERE d.contact_id = p_contact_id) f
     WHERE f.locked OR f.waiting OR f.injection_risk <> 'none' OR f.active_content_flags <> '[]'::jsonb);
END;
$$;

-- ---------------------------------------------------------------------------
-- The scanner's three steps (document-scan)
-- ---------------------------------------------------------------------------

-- Ids waiting for a first scan, at most 25. A file asked for in the last hour is left out and
-- one never asked for comes first, so files the scanner cannot read never hold up the rest.
-- A signed PDF made from a locked file is locked with it, so it does not wait.
-- The setting tells the owner's screens that scanning is set up.
CREATE FUNCTION public.document_scan_next(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.app_settings (key, value) VALUES ('document_scan', jsonb_build_object('since', now()))
  ON CONFLICT (key) DO NOTHING;
  DELETE FROM public.document_scan_leases WHERE attempted_at < now() - interval '7 days';
  RETURN (
    SELECT COALESCE(jsonb_agg(w.id ORDER BY w.attempted_at NULLS FIRST, w.created_at, w.id), '[]'::jsonb)
      FROM (SELECT d.id, d.created_at, s.attempted_at
              FROM public.client_documents d
              LEFT JOIN public.document_scan_leases s ON s.document_id = d.id
             WHERE NOT EXISTS (SELECT 1 FROM public.document_scans x WHERE x.storage_path = d.storage_path) AND NOT public.document_object_locked('client-documents', d.storage_path)
               AND (s.attempted_at IS NULL OR s.attempted_at < now() - interval '1 hour')
             ORDER BY s.attempted_at NULLS FIRST, d.created_at, d.id
             LIMIT LEAST(GREATEST(COALESCE(p_limit, 25), 1), 25)) w);
END;
$$;

-- Where a waiting document's bytes are, for the server to read. NULL when it is not waiting
-- (or not there). The attempt is noted first, so a file that cannot be read counts as asked for.
CREATE FUNCTION public.document_scan_source(p_document_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_doc record;
BEGIN
  SELECT d.storage_path, d.encryption_status, d.encryption_iv, d.mime_type, d.original_filename INTO v_doc
    FROM public.client_documents d WHERE d.id = p_document_id AND NOT EXISTS (SELECT 1 FROM public.document_scans x WHERE x.storage_path = d.storage_path);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.document_scan_leases (document_id) VALUES (p_document_id)
  ON CONFLICT (document_id) DO UPDATE SET attempted_at = now();
  RETURN to_jsonb(v_doc);
END;
$$;

-- The last step before the bytes leave: the document still waits and still points at the path
-- they came from, the lease is written, and so is the audit row, or nothing is.
CREATE FUNCTION public.document_scan_hand_out(p_document_id uuid, p_storage_path text, p_sha256 text, p_ip text, p_user_agent text)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_contact uuid;
BEGIN
  SELECT d.contact_id INTO v_contact FROM public.client_documents d
   WHERE d.id = p_document_id AND d.storage_path = p_storage_path AND NOT EXISTS (SELECT 1 FROM public.document_scans x WHERE x.storage_path = d.storage_path);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.document_scan_leases (document_id, storage_path, sha256, handed_at)
  VALUES (p_document_id, p_storage_path, p_sha256, now())
  ON CONFLICT (document_id) DO UPDATE
    SET storage_path = EXCLUDED.storage_path, sha256 = EXCLUDED.sha256, handed_at = EXCLUDED.handed_at;
  PERFORM public.mcp_audit_row((SELECT o.system_user_id FROM public.org_profile o), 'document_scan_file',
    jsonb_build_object('source', 'scanner', 'document_id', p_document_id, 'contact_id', v_contact), p_ip, p_user_agent);
  RETURN true;
END;
$$;

-- What the scan found (p_virus_name NULL: nothing) in the object that was handed out. 'not_handed_out': no bytes of that document left in the last hour, or p_sha256 is not
-- theirs. 'locked': a clean result for a locked file, which changes nothing.
CREATE FUNCTION public.document_scan_result(
  p_document_id uuid, p_sha256 text, p_virus_name text, p_injection_risk text, p_injection_flags jsonb,
  p_active_content_flags jsonb, p_ip text, p_user_agent text)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_path text;
  v_ids uuid[];
BEGIN
  SELECT s.storage_path INTO v_path FROM public.document_scan_leases s
   WHERE s.document_id = p_document_id AND s.handed_at > now() - interval '1 hour'
     AND (p_sha256 IS NULL OR s.sha256 = p_sha256);
  IF NOT FOUND THEN
    RETURN 'not_handed_out';
  END IF;

  INSERT INTO public.document_scans AS s (storage_path, virus_name, injection_risk, injection_flags, active_content_flags)
  VALUES (v_path, p_virus_name, p_injection_risk, p_injection_flags, p_active_content_flags)
  ON CONFLICT (storage_path) DO UPDATE
    SET virus_scanned_at = now(), virus_name = EXCLUDED.virus_name, injection_risk = EXCLUDED.injection_risk,
        injection_flags = EXCLUDED.injection_flags, active_content_flags = EXCLUDED.active_content_flags
    WHERE s.virus_name IS NULL;
  IF NOT FOUND THEN
    -- Locked already. Another virus found in it is no news; a clean result changes nothing.
    RETURN CASE WHEN p_virus_name IS NULL THEN 'locked' ELSE 'ok' END;
  END IF;

  IF p_virus_name IS NOT NULL THEN
    SELECT COALESCE(array_agg(d.id), ARRAY[]::uuid[]) INTO v_ids
      FROM (SELECT d0.id FROM public.client_documents d0 WHERE d0.storage_path = v_path ORDER BY d0.id LIMIT 50) d;
    PERFORM public.mcp_audit_row((SELECT o.system_user_id FROM public.org_profile o), 'document_locked',
      jsonb_build_object('source', 'scanner', 'document_ids', to_jsonb(v_ids), 'virus_name', p_virus_name), p_ip, p_user_agent);
  END IF;
  RETURN 'ok';
END;
$$;

-- ---------------------------------------------------------------------------
-- The owner's two emails
-- ---------------------------------------------------------------------------

-- The locks the owner has not been told about yet, oldest first.
CREATE FUNCTION public.document_scan_alerts_due()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'virus_name', l.virus_name,
                                               'filename', d.original_filename, 'contact_id', d.contact_id)
                            ORDER BY l.virus_scanned_at, l.id), '[]'::jsonb)
    FROM (SELECT l0.* FROM public.document_scans l0 WHERE l0.virus_name IS NOT NULL AND l0.alerted_at IS NULL
           ORDER BY l0.virus_scanned_at, l0.id LIMIT 20) l
    LEFT JOIN LATERAL (SELECT d0.original_filename, d0.contact_id FROM public.client_documents d0
                        WHERE d0.storage_path = l.storage_path ORDER BY d0.created_at, d0.id LIMIT 1) d ON true;
$$;

-- That email went (or may have): it is not sent again.
CREATE FUNCTION public.document_scan_alert_done(p_lock_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  UPDATE public.document_scans SET alerted_at = now() WHERE id = p_lock_id AND alerted_at IS NULL;
$$;

-- How many files have waited more than a day, once a day (UTC) at most; NULL when there is
-- nothing to say. Silent for the first day of a new scanner, while it works through what is
-- stored already. p_configured false: the scanner's secret is gone, so the setting goes too.
CREATE FUNCTION public.document_scan_claim_stalled(p_configured boolean)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_today text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_waiting integer;
  v_oldest timestamptz;
BEGIN
  IF p_configured IS NOT TRUE THEN
    DELETE FROM public.app_settings WHERE key = 'document_scan';
    RETURN NULL;
  END IF;
  INSERT INTO public.app_settings (key, value) VALUES ('document_scan', jsonb_build_object('since', now()))
  ON CONFLICT (key) DO NOTHING;
  SELECT count(*)::integer, min(d.created_at) INTO v_waiting, v_oldest
    FROM public.client_documents d
   WHERE NOT EXISTS (SELECT 1 FROM public.document_scans x WHERE x.storage_path = d.storage_path) AND d.created_at < now() - interval '24 hours'
     AND NOT public.document_object_locked('client-documents', d.storage_path);
  IF v_waiting = 0 THEN
    RETURN NULL;
  END IF;
  UPDATE public.app_settings SET value = value || jsonb_build_object('stalled_on', v_today)
   WHERE key = 'document_scan' AND value ->> 'stalled_on' IS DISTINCT FROM v_today
     AND COALESCE((value ->> 'since')::timestamptz, '-infinity') < now() - interval '24 hours';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('waiting', v_waiting, 'oldest', v_oldest, 'day', v_today);
END;
$$;

-- ---------------------------------------------------------------------------
-- The AI connector's two reads, with the scan's facts (mcp-crm turns them into fixed words)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.mcp_list_documents(p_contact_id uuid, p_limit integer, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_docs jsonb;
  v_total integer;
  v_folders jsonb;
  v_folder_total integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id) THEN
    RETURN NULL;
  END IF;

  SELECT count(*)::integer INTO v_total FROM public.client_documents d WHERE d.contact_id = p_contact_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', d.id, 'filename', d.original_filename, 'folder_path', d.folder_path, 'category', d.category,
           'file_size', d.file_size, 'mime_type', d.mime_type, 'held_by', d.held_by,
           'reviewed', d.reviewed_at IS NOT NULL, 'created_at', d.created_at,
           'locked', public.document_object_locked('client-documents', d.storage_path),
           'injection_risk', COALESCE(s.injection_risk, 'none'), 'injection_flags', COALESCE(s.injection_flags, '[]'::jsonb),
           'active_content_flags', COALESCE(s.active_content_flags, '[]'::jsonb))
         ORDER BY d.created_at DESC, d.id DESC), '[]'::jsonb)
    INTO v_docs
    FROM (SELECT * FROM public.client_documents d0 WHERE d0.contact_id = p_contact_id
           ORDER BY d0.created_at DESC, d0.id DESC LIMIT v_limit) d
    LEFT JOIN public.document_scans s ON s.storage_path = d.storage_path;

  SELECT count(*)::integer INTO v_folder_total FROM public.client_folders f WHERE f.contact_id = p_contact_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('folder_path', f.path, 'held_by', f.held_by) ORDER BY f.held_by, f.path), '[]'::jsonb)
    INTO v_folders
    FROM (SELECT f0.parent_path || f0.name || '/' AS path, f0.held_by FROM public.client_folders f0
           WHERE f0.contact_id = p_contact_id ORDER BY f0.held_by, 1 LIMIT 500) f;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_list_documents',
    jsonb_build_object('contact_id', p_contact_id, 'returned', jsonb_array_length(v_docs)), p_ip, p_user_agent);

  RETURN jsonb_build_object('contact_id', p_contact_id, 'count', jsonb_array_length(v_docs), 'documents', v_docs,
                            'truncated', v_total > jsonb_array_length(v_docs),
                            'folders', v_folders, 'folders_truncated', v_folder_total > jsonb_array_length(v_folders));
END;
$$;

CREATE OR REPLACE FUNCTION public.mcp_read_document(p_document_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_doc record;
BEGIN
  SELECT d.id, d.contact_id, d.original_filename, d.mime_type, d.storage_path, d.encryption_status, d.encryption_iv,
         COALESCE(s.injection_risk, 'none') AS injection_risk, COALESCE(s.injection_flags, '[]'::jsonb) AS injection_flags,
         COALESCE(s.active_content_flags, '[]'::jsonb) AS active_content_flags
    INTO v_doc
    FROM public.client_documents d
    LEFT JOIN public.document_scans s ON s.storage_path = d.storage_path
   WHERE d.id = p_document_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF v_doc.mime_type NOT IN ('text/plain', 'text/csv') THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_read_document_text',
      jsonb_build_object('contact_id', v_doc.contact_id, 'document_id', p_document_id, 'outcome', 'not_text'),
      p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'not_text', 'mime_type', v_doc.mime_type);
  END IF;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_read_document_text',
    jsonb_build_object('contact_id', v_doc.contact_id, 'document_id', p_document_id), p_ip, p_user_agent);

  RETURN jsonb_build_object('outcome', 'ok', 'document_id', v_doc.id, 'contact_id', v_doc.contact_id,
                            'filename', v_doc.original_filename, 'mime_type', v_doc.mime_type,
                            'storage_path', v_doc.storage_path, 'encryption_status', v_doc.encryption_status,
                            'encryption_iv', v_doc.encryption_iv,
                            'injection_risk', v_doc.injection_risk, 'injection_flags', v_doc.injection_flags,
                            'active_content_flags', v_doc.active_content_flags);
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges. The two replaced reads keep what 0017 gave them.
-- ---------------------------------------------------------------------------

REVOKE ALL ON public.document_scans, public.document_copies, public.document_scan_leases FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.document_scans, public.document_copies TO authenticated;
-- No DELETE, and no new path for a row: that is what makes a lock hold.
GRANT SELECT, INSERT ON public.document_scans, public.document_copies TO service_role;
GRANT UPDATE (virus_scanned_at, virus_name, injection_risk, injection_flags, active_content_flags, alerted_at)
  ON public.document_scans TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.document_scan_leases TO service_role;

REVOKE ALL ON FUNCTION
  public.document_scan_lock_holds(),
  public.record_document_copy(),
  public.signed_pdf_envelope(text),
  public.document_object_locked(text, text),
  public.document_locked(uuid),
  public.contact_document_scans(uuid),
  public.document_scan_next(integer),
  public.document_scan_source(uuid),
  public.document_scan_hand_out(uuid, text, text, text, text),
  public.document_scan_result(uuid, text, text, text, jsonb, jsonb, text, text),
  public.document_scan_alerts_due(),
  public.document_scan_alert_done(uuid),
  public.document_scan_claim_stalled(boolean)
FROM PUBLIC, anon, authenticated, service_role;

-- Called by the owner's screens, which it refuses to anybody else.
GRANT EXECUTE ON FUNCTION public.contact_document_scans(uuid) TO authenticated;
-- Called by the two storage policies as the signed-in owner.
GRANT EXECUTE ON FUNCTION public.document_object_locked(text, text), public.signed_pdf_envelope(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.document_locked(uuid),
  public.document_scan_next(integer),
  public.document_scan_source(uuid),
  public.document_scan_hand_out(uuid, text, text, text, text),
  public.document_scan_result(uuid, text, text, text, jsonb, jsonb, text, text),
  public.document_scan_alerts_due(),
  public.document_scan_alert_done(uuid),
  public.document_scan_claim_stalled(boolean)
TO service_role;

-- 0026_document_scan: the optional virus scan of stored documents. A scanner the owner runs
-- asks the document-scan function which files wait, reads each one and says what it found.
-- With no scanner nothing here is written and every document opens as before.
--
-- Rules this file keeps:
--   * A file nobody has scanned is never refused. Only a virus found locks one.
--   * The lock is on the STORED OBJECT (document_locks, by storage path), not on a row: one
--     object can back several rows (a copy, a filed fax, a signed PDF for each signer), and a
--     row can be deleted while its object stays. client_documents.virus_name is each row's
--     copy of it, for the screens.
--   * Nothing the app runs lifts a lock: no role it uses may delete one, a later clean result
--     changes nothing, and a new row over a locked object is locked as it is written. A
--     person lifts one in the SQL editor (docs/configuration.md).
--   * The scan's columns are the server's. The owner's browser, which may write the rest of a
--     row, is refused them like a client.
--   * A result counts only for bytes handed out in the last hour, and applies to the stored
--     path they came from. An object is never overwritten (every upload to the bucket refuses
--     an existing path), so that path still holds what was scanned.
--   * Flags are rule names from a fixed list (_shared/document-scan.ts), never words from a
--     file. They warn; they do not lock.
--   * What was copied from a locked object is locked with it: an envelope made from one, its
--     working files and its signed PDF, asked at the moment of each read.
--
-- Depends on: 0001_core (is_owner, mfa_session_ok, org_profile, app_settings), 0003_documents,
-- 0006_esign, 0007_mcp (mcp_audit_row), 0017 and 0018 (the two replaced reads), 0020.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

ALTER TABLE public.client_documents
  -- NULL: not scanned yet.
  ADD COLUMN virus_scanned_at timestamptz,
  -- What was found. Not null means the file is locked.
  ADD COLUMN virus_name text CHECK (char_length(virus_name) BETWEEN 1 AND 120),
  ADD COLUMN injection_risk text NOT NULL DEFAULT 'none' CHECK (injection_risk IN ('none', 'suspect')),
  ADD COLUMN injection_flags jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(injection_flags) = 'array' AND pg_column_size(injection_flags) <= 4096),
  ADD COLUMN active_content_flags jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(active_content_flags) = 'array' AND pg_column_size(active_content_flags) <= 4096),
  ADD CONSTRAINT client_documents_virus_was_scanned CHECK (virus_name IS NULL OR virus_scanned_at IS NOT NULL);

CREATE INDEX idx_client_documents_storage_path ON public.client_documents (storage_path);
CREATE INDEX idx_client_documents_unscanned ON public.client_documents (created_at) WHERE virus_scanned_at IS NULL;

CREATE TABLE public.document_locks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- In the client-documents bucket. No foreign key: rows go, the object and its lock stay.
  storage_path text NOT NULL UNIQUE CHECK (char_length(storage_path) BETWEEN 1 AND 1024),
  virus_name text NOT NULL CHECK (char_length(virus_name) BETWEEN 1 AND 120),
  locked_at timestamptz NOT NULL DEFAULT now(),
  -- When the owner's email about it went. NULL: owed.
  alerted_at timestamptz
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

ALTER TABLE public.document_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_scan_leases ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_locks_mfa_gate ON public.document_locks AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY document_scan_leases_mfa_gate ON public.document_scan_leases AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));
CREATE POLICY document_locks_owner_select ON public.document_locks
  FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

-- The stored object an envelope's document was copied from. Kept beside the document's id
-- because deleting that document clears the id, and the copy is still a copy.
ALTER TABLE public.esign_envelope_documents ADD COLUMN source_storage_path text;
-- The rows already there. The draft-only guard is off for this one write: it would refuse a
-- sent envelope's row, and count this as an edit of a draft's.
ALTER TABLE public.esign_envelope_documents DISABLE TRIGGER trg_esign_documents_draft_only;
UPDATE public.esign_envelope_documents ed SET source_storage_path = d.storage_path
  FROM public.client_documents d WHERE d.id = ed.source_client_document_id;
ALTER TABLE public.esign_envelope_documents ENABLE TRIGGER trg_esign_documents_draft_only;

CREATE FUNCTION public.esign_document_source_path()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.source_client_document_id IS NOT NULL THEN
    SELECT d.storage_path INTO NEW.source_storage_path
      FROM public.client_documents d WHERE d.id = NEW.source_client_document_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_esign_document_source_path
  BEFORE INSERT OR UPDATE OF source_client_document_id ON public.esign_envelope_documents
  FOR EACH ROW EXECUTE FUNCTION public.esign_document_source_path();

-- ---------------------------------------------------------------------------
-- The one question
-- ---------------------------------------------------------------------------

-- Whether a stored object may not be opened: locked itself, or part of an envelope that
-- copied a locked one (esign-working/{envelope}/..., client-documents/{contact}/esign/{envelope}.pdf).
-- SECURITY INVOKER: the server and the owner read both tables, and nobody else is told.
CREATE FUNCTION public.document_object_locked(p_bucket text, p_path text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT (p_bucket = 'client-documents'
          AND EXISTS (SELECT 1 FROM public.document_locks l WHERE l.storage_path = p_path))
      OR EXISTS (
        SELECT 1
          FROM public.esign_envelope_documents ed
          JOIN public.document_locks l ON l.storage_path = ed.source_storage_path
         WHERE ed.envelope_id = (CASE p_bucket
                 WHEN 'esign-working' THEN substring(lower(p_path) FROM '^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/')
                 WHEN 'client-documents' THEN substring(lower(p_path) FROM '/esign/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.pdf$')
               END)::uuid);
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

-- ---------------------------------------------------------------------------
-- A document's scan facts follow its object
-- ---------------------------------------------------------------------------

DROP TRIGGER trg_client_documents_column_guard ON public.client_documents;
CREATE TRIGGER trg_client_documents_column_guard
  BEFORE UPDATE ON public.client_documents
  FOR EACH ROW EXECUTE FUNCTION public.enforce_client_column_guard(
    'id', 'contact_id', 'uploaded_by', 'filename', 'storage_path', 'file_size', 'mime_type',
    'category', 'description', 'encryption_iv', 'encryption_status', 'held_by',
    'reviewed_at', 'reviewed_by', 'created_at', 'shared_with_contact_id', 'esign_envelope_id',
    'virus_scanned_at', 'virus_name', 'injection_risk', 'injection_flags', 'active_content_flags');

-- A row written over an object takes the object's facts, never the writer's. After that only
-- the server changes them, and not even the server clears a locked one. Runs as the caller,
-- so current_user says who is writing. The advisory lock is the one document_scan_result
-- takes: a copy made at the moment of a lock either is seen by it or sees it.
CREATE FUNCTION public.client_documents_scan_facts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_known record;
  v_lock record;
BEGIN
  IF TG_OP = 'INSERT' OR NEW.storage_path IS DISTINCT FROM OLD.storage_path THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('document_object:' || NEW.storage_path, 0));
    SELECT d.virus_scanned_at, d.injection_risk, d.injection_flags, d.active_content_flags INTO v_known
      FROM public.client_documents d WHERE d.storage_path = NEW.storage_path AND d.id <> NEW.id
     ORDER BY d.virus_scanned_at DESC NULLS LAST LIMIT 1;
    NEW.virus_name := NULL;
    NEW.virus_scanned_at := v_known.virus_scanned_at;
    NEW.injection_risk := COALESCE(v_known.injection_risk, 'none');
    NEW.injection_flags := COALESCE(v_known.injection_flags, '[]'::jsonb);
    NEW.active_content_flags := COALESCE(v_known.active_content_flags, '[]'::jsonb);
  ELSIF (NEW.virus_scanned_at, NEW.virus_name, NEW.injection_risk, NEW.injection_flags, NEW.active_content_flags)
        IS NOT DISTINCT FROM
        (OLD.virus_scanned_at, OLD.virus_name, OLD.injection_risk, OLD.injection_flags, OLD.active_content_flags) THEN
    RETURN NEW;
  ELSIF NOT COALESCE((SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN
    RAISE EXCEPTION 'The virus scan''s columns are the server''s' USING ERRCODE = '42501';
  END IF;

  SELECT l.virus_name, l.locked_at INTO v_lock FROM public.document_locks l WHERE l.storage_path = NEW.storage_path;
  IF FOUND THEN
    NEW.virus_name := v_lock.virus_name;
    NEW.virus_scanned_at := COALESCE(NEW.virus_scanned_at, v_lock.locked_at);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_client_documents_scan_facts
  BEFORE INSERT OR UPDATE ON public.client_documents
  FOR EACH ROW EXECUTE FUNCTION public.client_documents_scan_facts();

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
             WHERE d.virus_scanned_at IS NULL AND NOT public.document_object_locked('client-documents', d.storage_path)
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
    FROM public.client_documents d WHERE d.id = p_document_id AND d.virus_scanned_at IS NULL;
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
   WHERE d.id = p_document_id AND d.storage_path = p_storage_path AND d.virus_scanned_at IS NULL;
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

-- What the scan found (p_virus_name NULL: nothing), on every row of the object that was handed
-- out. 'not_handed_out': no bytes of that document left in the last hour, or p_sha256 is not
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
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('document_object:' || v_path, 0));

  IF p_virus_name IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.document_locks l WHERE l.storage_path = v_path) THEN
      RETURN 'locked';
    END IF;
  ELSE
    INSERT INTO public.document_locks (storage_path, virus_name) VALUES (v_path, p_virus_name)
    ON CONFLICT (storage_path) DO NOTHING;
    IF FOUND THEN
      SELECT COALESCE(array_agg(d.id), ARRAY[]::uuid[]) INTO v_ids
        FROM (SELECT d0.id FROM public.client_documents d0 WHERE d0.storage_path = v_path ORDER BY d0.id LIMIT 50) d;
      PERFORM public.mcp_audit_row((SELECT o.system_user_id FROM public.org_profile o), 'document_locked',
        jsonb_build_object('source', 'scanner', 'document_ids', to_jsonb(v_ids), 'virus_name', p_virus_name), p_ip, p_user_agent);
    END IF;
  END IF;

  -- trg_client_documents_scan_facts writes each row's virus_name from the lock.
  UPDATE public.client_documents
     SET virus_scanned_at = now(), virus_name = p_virus_name, injection_risk = p_injection_risk,
         injection_flags = p_injection_flags, active_content_flags = p_active_content_flags
   WHERE storage_path = v_path;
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
                            ORDER BY l.locked_at, l.id), '[]'::jsonb)
    FROM (SELECT l0.* FROM public.document_locks l0 WHERE l0.alerted_at IS NULL ORDER BY l0.locked_at, l0.id LIMIT 20) l
    LEFT JOIN LATERAL (SELECT d0.original_filename, d0.contact_id FROM public.client_documents d0
                        WHERE d0.storage_path = l.storage_path ORDER BY d0.created_at, d0.id LIMIT 1) d ON true;
$$;

-- That email went (or may have): it is not sent again.
CREATE FUNCTION public.document_scan_alert_done(p_lock_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  UPDATE public.document_locks SET alerted_at = now() WHERE id = p_lock_id AND alerted_at IS NULL;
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
   WHERE d.virus_scanned_at IS NULL AND d.created_at < now() - interval '24 hours'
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
           'injection_risk', d.injection_risk, 'injection_flags', d.injection_flags, 'active_content_flags', d.active_content_flags)
         ORDER BY d.created_at DESC, d.id DESC), '[]'::jsonb)
    INTO v_docs
    FROM (SELECT * FROM public.client_documents d0 WHERE d0.contact_id = p_contact_id
           ORDER BY d0.created_at DESC, d0.id DESC LIMIT v_limit) d;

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
         d.injection_risk, d.injection_flags, d.active_content_flags
    INTO v_doc
    FROM public.client_documents d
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

REVOKE ALL ON public.document_locks, public.document_scan_leases FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.document_locks TO authenticated;
-- No DELETE for anyone: that is what makes a lock hold.
GRANT SELECT, INSERT ON public.document_locks TO service_role;
GRANT UPDATE (alerted_at) ON public.document_locks TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.document_scan_leases TO service_role;

REVOKE ALL ON FUNCTION
  public.esign_document_source_path(),
  public.document_object_locked(text, text),
  public.document_locked(uuid),
  public.client_documents_scan_facts(),
  public.document_scan_next(integer),
  public.document_scan_source(uuid),
  public.document_scan_hand_out(uuid, text, text, text, text),
  public.document_scan_result(uuid, text, text, text, jsonb, jsonb, text, text),
  public.document_scan_alerts_due(),
  public.document_scan_alert_done(uuid),
  public.document_scan_claim_stalled(boolean)
FROM PUBLIC, anon, authenticated, service_role;

-- Called by the two storage policies as the signed-in owner.
GRANT EXECUTE ON FUNCTION public.document_object_locked(text, text) TO authenticated, service_role;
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

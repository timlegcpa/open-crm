-- 0018_mcp_documents: the assistant connector files, moves, renames and deletes documents,
-- and makes, moves and deletes folders. The owner does all of this on the Documents screen
-- already (0003); these are the server's own versions, each writing its audit row in the
-- transaction of the change.
--
-- Depends on: 0001_core (audit_logs), 0002_contacts (contacts, client_activity_log),
-- 0003_documents (client_documents, client_folders and their placement and cascade
-- triggers), 0007_mcp (mcp_audit_row), 0017_crm_full_access (mcp_list_documents, replaced).
--
-- What a later change must keep:
--   * The service role alone runs these, on the connector's calls. It passes RLS, so every
--     statement names the contact as well as the row: a document or folder id belonging to
--     another contact is "not found", never someone else's file.
--   * No function here deletes a stored object, or returns a path so that something else
--     can. A deleted document keeps its encrypted object, and the audit row keeps what is
--     needed to put the row back (the object's path, its IV, its name and type).
--   * Uploads and deletes are bounded: 50 documents a day each through the connector. The go-ahead is a flag
--     a model sets, and a model reads text clients wrote.
--   * A refusal is an outcome with a fixed name, never a raised error with a value in it.

-- The folder levels of a path, made where they are missing. '/' needs none. Returns how
-- many it made. A name the folder rules refuse raises check_violation, which every caller
-- here turns into invalid_path with nothing kept.
CREATE FUNCTION public.mcp_folder_levels_ensure(p_contact_id uuid, p_folder_path text, p_held_by text)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_parent text := '/';
  v_name text;
  v_made integer := 0;
  v_rows integer;
BEGIN
  IF p_folder_path IS NULL OR p_folder_path !~ '^/([^/]+/)*$' THEN
    RAISE EXCEPTION 'invalid folder path' USING ERRCODE = '23514';
  END IF;
  IF p_folder_path = '/' THEN
    RETURN 0;
  END IF;
  FOREACH v_name IN ARRAY string_to_array(btrim(p_folder_path, '/'), '/') LOOP
    INSERT INTO public.client_folders (contact_id, parent_path, name, held_by)
    VALUES (p_contact_id, v_parent, v_name, p_held_by)
    ON CONFLICT (contact_id, parent_path, name, held_by) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_made := v_made + v_rows;
    v_parent := v_parent || v_name || '/';
  END LOOP;
  RETURN v_made;
END;
$$;

-- Whether the connector has filed its 50 documents for the last day. Counted on the audit
-- rows, which nothing can change: a document deleted since still counts.
CREATE FUNCTION public.mcp_upload_cap_reached()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT count(*) >= 50 FROM public.audit_logs a
   WHERE a.action = 'mcp_upload_document' AND a.created_at > now() - interval '24 hours'
$$;

-- Asked before an upload is stored, so a refused one leaves no object behind. The contact
-- can open the file at once, so the id alone is not enough: the name the owner confirmed
-- must be the name on that record (the business name, where the contact has no other).
-- Case, spacing and the way an accent is encoded do not matter; part of a name does not
-- pass. A mismatch is recorded without the name that was given, and the real one is never
-- in the answer.
CREATE FUNCTION public.mcp_upload_check(p_contact_id uuid, p_contact_name text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_name text;
  v_given text := lower(btrim(regexp_replace(normalize(COALESCE(p_contact_name, ''), NFKC), '\s+', ' ', 'g')));
  v_reason text;
BEGIN
  SELECT COALESCE(NULLIF(btrim(c.full_name), ''), c.business_name, '') INTO v_name
    FROM public.contacts c WHERE c.id = p_contact_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  v_name := lower(btrim(regexp_replace(normalize(v_name, NFKC), '\s+', ' ', 'g')));
  IF v_given = '' OR v_given <> v_name THEN
    v_reason := 'name_mismatch';
  ELSIF public.mcp_upload_cap_reached() THEN
    v_reason := 'daily_limit';
  ELSE
    RETURN jsonb_build_object('outcome', 'ok');
  END IF;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_upload_document_refused',
    jsonb_build_object('contact_id', p_contact_id, 'reason', v_reason), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', v_reason);
END;
$$;

-- File a document the server has already encrypted and stored: its folders, its row in the
-- owner's section, the contact's activity row and the audit row, all or nothing.
--
-- Safe to call again with the same object: the second call answers with the row the first
-- one made, before the cap is looked at, so it neither counts twice nor is refused. A lost
-- answer is therefore settled by asking again. The one lock makes a second call wait for a
-- first that is still running, and keeps uploads side by side from passing the cap.
CREATE FUNCTION public.mcp_file_document(
  p_contact_id uuid, p_folder_path text, p_filename text, p_original_filename text, p_storage_path text,
  p_file_size bigint, p_mime_type text, p_encryption_iv text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mcp_file_document', 0));
  SELECT d.id INTO v_id FROM public.client_documents d
   WHERE d.storage_path = p_storage_path AND d.contact_id = p_contact_id
   ORDER BY d.created_at LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'filed', 'document_id', v_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id) THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF public.mcp_upload_cap_reached() THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_upload_document_refused',
      jsonb_build_object('contact_id', p_contact_id, 'reason', 'daily_limit'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'daily_limit');
  END IF;

  BEGIN
    PERFORM public.mcp_folder_levels_ensure(p_contact_id, p_folder_path, 'owner');
    INSERT INTO public.client_documents (
      contact_id, uploaded_by, filename, original_filename, storage_path, file_size, mime_type,
      folder_path, held_by, encryption_iv, encryption_status)
    VALUES (
      p_contact_id, p_actor, p_filename, p_original_filename, p_storage_path, p_file_size, p_mime_type,
      p_folder_path, 'owner', p_encryption_iv, 'encrypted')
    RETURNING id INTO v_id;
  EXCEPTION WHEN check_violation THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END;

  INSERT INTO public.client_activity_log (contact_id, user_id, action, details)
  VALUES (p_contact_id, p_actor, 'document_upload',
          jsonb_build_object('document_id', v_id, 'filename', p_original_filename, 'held_by', 'owner', 'actor_role', 'owner'));
  PERFORM public.mcp_audit_row(p_actor, 'mcp_upload_document',
    jsonb_build_object('contact_id', p_contact_id, 'document_id', v_id, 'filename', p_original_filename,
                       'folder_path', p_folder_path, 'mime_type', p_mime_type, 'file_size', p_file_size),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'filed', 'document_id', v_id);
END;
$$;

-- Move a document to another folder of its own section, rename it, or both. NULL keeps
-- what is there. A destination that does not exist yet is made.
CREATE FUNCTION public.mcp_move_document(
  p_contact_id uuid, p_document_id uuid, p_folder_path text, p_new_name text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_doc record;
  v_folder text;
  v_name text;
BEGIN
  SELECT d.original_filename, d.folder_path, d.held_by INTO v_doc
    FROM public.client_documents d
   WHERE d.id = p_document_id AND d.contact_id = p_contact_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  v_folder := COALESCE(p_folder_path, v_doc.folder_path);
  v_name := COALESCE(p_new_name, v_doc.original_filename);
  IF v_folder = v_doc.folder_path AND v_name = v_doc.original_filename THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'document_id', p_document_id, 'filename', v_name,
                              'folder_path', v_folder, 'held_by', v_doc.held_by);
  END IF;

  BEGIN
    PERFORM public.mcp_folder_levels_ensure(p_contact_id, v_folder, v_doc.held_by);
    UPDATE public.client_documents SET folder_path = v_folder, original_filename = v_name
     WHERE id = p_document_id AND contact_id = p_contact_id;
  EXCEPTION WHEN check_violation THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_move_document',
    jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id,
                       'from_folder', v_doc.folder_path, 'to_folder', v_folder,
                       'from_name', v_doc.original_filename, 'to_name', v_name),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'moved', 'document_id', p_document_id, 'filename', v_name,
                            'folder_path', v_folder, 'held_by', v_doc.held_by);
END;
$$;

-- Delete a document's ROW. Its links to request items and its annotations go with it (a
-- request item that loses its last file opens again); its stored object stays. An executed
-- signed copy is refused: it is the record of an agreement, and the owner deletes one on
-- screen. At most 50 a day, counted under a lock so calls side by side cannot pass it.
CREATE FUNCTION public.mcp_delete_document(
  p_contact_id uuid, p_document_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_doc public.client_documents%ROWTYPE;
  v_links integer;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mcp_delete_document', 0));
  SELECT * INTO v_doc FROM public.client_documents d
   WHERE d.id = p_document_id AND d.contact_id = p_contact_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_doc.esign_envelope_id IS NOT NULL THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_document_refused',
      jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id, 'reason', 'signed_copy'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'signed_copy');
  END IF;
  IF (SELECT count(*) FROM public.audit_logs a
       WHERE a.action = 'mcp_delete_document' AND a.created_at > now() - interval '24 hours') >= 50 THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_document_refused',
      jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id, 'reason', 'daily_limit'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'daily_limit');
  END IF;

  SELECT count(*)::integer INTO v_links FROM public.needs_item_documents n WHERE n.document_id = p_document_id;
  DELETE FROM public.client_documents WHERE id = p_document_id AND contact_id = p_contact_id;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_document',
    jsonb_build_object('contact_id', p_contact_id, 'document_id', p_document_id, 'filename', v_doc.original_filename,
                       'folder_path', v_doc.folder_path, 'held_by', v_doc.held_by, 'mime_type', v_doc.mime_type,
                       'file_size', v_doc.file_size, 'storage_path', v_doc.storage_path,
                       'encryption_status', v_doc.encryption_status, 'encryption_iv', v_doc.encryption_iv,
                       'request_items', v_links),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'deleted', 'document_id', p_document_id, 'filename', v_doc.original_filename,
                            'request_items_unlinked', v_links);
END;
$$;

-- Make a folder, with any missing level above it. One already there is 'exists'.
CREATE FUNCTION public.mcp_create_folder(
  p_contact_id uuid, p_folder_path text, p_held_by text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_made integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id) THEN
    RETURN jsonb_build_object('outcome', 'contact_not_found');
  END IF;
  BEGIN
    v_made := public.mcp_folder_levels_ensure(p_contact_id, p_folder_path, p_held_by);
  EXCEPTION WHEN check_violation THEN
    RETURN jsonb_build_object('outcome', 'invalid');
  END;
  IF v_made = 0 THEN
    RETURN jsonb_build_object('outcome', 'exists', 'folder_path', p_folder_path, 'held_by', p_held_by);
  END IF;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_create_folder',
    jsonb_build_object('contact_id', p_contact_id, 'folder_path', p_folder_path, 'held_by', p_held_by, 'folders_made', v_made),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'created', 'folder_path', p_folder_path, 'held_by', p_held_by, 'folders_made', v_made);
END;
$$;

-- Rename a folder, put it inside another, or both; NULL keeps what is there. Everything
-- inside follows (client_folders_cascade_path). It never merges into a folder already there.
CREATE FUNCTION public.mcp_move_folder(
  p_contact_id uuid, p_folder_path text, p_held_by text, p_new_parent_path text, p_new_name text,
  p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_folder record;
  v_parent text;
  v_name text;
  v_path text;
  v_documents integer;
BEGIN
  SELECT f.id, f.parent_path, f.name INTO v_folder
    FROM public.client_folders f
   WHERE f.contact_id = p_contact_id AND f.held_by = p_held_by AND f.parent_path || f.name || '/' = p_folder_path
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  v_parent := COALESCE(p_new_parent_path, v_folder.parent_path);
  v_name := COALESCE(p_new_name, v_folder.name);
  v_path := v_parent || v_name || '/';
  IF v_path = p_folder_path THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'folder_path', v_path, 'held_by', p_held_by);
  END IF;
  IF left(v_parent, char_length(p_folder_path)) = p_folder_path THEN
    RETURN jsonb_build_object('outcome', 'into_itself');
  END IF;

  BEGIN
    PERFORM public.mcp_folder_levels_ensure(p_contact_id, v_parent, p_held_by);
    UPDATE public.client_folders SET parent_path = v_parent, name = v_name WHERE id = v_folder.id;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object('outcome', 'name_taken');
    -- Also a path under it that would grow past the 200 characters a path may have.
    WHEN check_violation THEN
      RETURN jsonb_build_object('outcome', 'invalid');
  END;

  SELECT count(*)::integer INTO v_documents FROM public.client_documents d
   WHERE d.contact_id = p_contact_id AND d.held_by = p_held_by AND left(d.folder_path, char_length(v_path)) = v_path;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_move_folder',
    jsonb_build_object('contact_id', p_contact_id, 'held_by', p_held_by, 'from_path', p_folder_path, 'to_path', v_path,
                       'documents', v_documents),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'moved', 'folder_path', v_path, 'held_by', p_held_by, 'documents_inside', v_documents);
END;
$$;

-- Delete a folder and every folder in it. No document goes: each one inside moves to the
-- top level of its section, as in admin_client_folder_remove (0003).
CREATE FUNCTION public.mcp_delete_folder(
  p_contact_id uuid, p_folder_path text, p_held_by text, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
  v_moved uuid[];
  v_folders integer;
BEGIN
  SELECT f.id INTO v_id
    FROM public.client_folders f
   WHERE f.contact_id = p_contact_id AND f.held_by = p_held_by AND f.parent_path || f.name || '/' = p_folder_path
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  WITH moved AS (
    UPDATE public.client_documents d SET folder_path = '/'
     WHERE d.contact_id = p_contact_id AND d.held_by = p_held_by
       AND left(d.folder_path, char_length(p_folder_path)) = p_folder_path
    RETURNING d.id
  )
  SELECT COALESCE(array_agg(moved.id), '{}') INTO v_moved FROM moved;

  DELETE FROM public.client_folders f
   WHERE f.contact_id = p_contact_id AND f.held_by = p_held_by
     AND (f.id = v_id OR left(f.parent_path, char_length(p_folder_path)) = p_folder_path);
  GET DIAGNOSTICS v_folders = ROW_COUNT;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_folder',
    jsonb_build_object('contact_id', p_contact_id, 'held_by', p_held_by, 'folder_path', p_folder_path,
                       'folders_deleted', v_folders, 'documents_moved', to_jsonb(v_moved)),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'deleted', 'folder_path', p_folder_path, 'held_by', p_held_by,
                            'folders_deleted', v_folders, 'documents_moved_to_top_level', cardinality(v_moved));
END;
$$;

-- As in 0017, plus the folders of both sections, empty ones included: a folder tool needs
-- a path to name. At most 500 of them, with folders_truncated when there are more.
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
           'reviewed', d.reviewed_at IS NOT NULL, 'created_at', d.created_at)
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

-- ---------------------------------------------------------------------------
-- Privileges: the server only. mcp_list_documents keeps what 0017 gave it.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  public.mcp_folder_levels_ensure(uuid, text, text),
  public.mcp_upload_cap_reached(),
  public.mcp_upload_check(uuid, text, uuid, text, text),
  public.mcp_file_document(uuid, text, text, text, text, bigint, text, text, uuid, text, text),
  public.mcp_move_document(uuid, uuid, text, text, uuid, text, text),
  public.mcp_delete_document(uuid, uuid, uuid, text, text),
  public.mcp_create_folder(uuid, text, text, uuid, text, text),
  public.mcp_move_folder(uuid, text, text, text, text, uuid, text, text),
  public.mcp_delete_folder(uuid, text, text, uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.mcp_folder_levels_ensure(uuid, text, text),
  public.mcp_upload_cap_reached(),
  public.mcp_upload_check(uuid, text, uuid, text, text),
  public.mcp_file_document(uuid, text, text, text, text, bigint, text, text, uuid, text, text),
  public.mcp_move_document(uuid, uuid, text, text, uuid, text, text),
  public.mcp_delete_document(uuid, uuid, uuid, text, text),
  public.mcp_create_folder(uuid, text, text, uuid, text, text),
  public.mcp_move_folder(uuid, text, text, text, text, uuid, text, text),
  public.mcp_delete_folder(uuid, text, text, uuid, text, text)
TO service_role;

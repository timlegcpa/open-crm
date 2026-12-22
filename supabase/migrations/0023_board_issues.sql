-- 0023_board_issues: issues inside a board card, archiving a card from the AI connector,
-- and the owner's own interval for archiving finished cards.
--
-- Belongs here: work_item_issues (a card's checklist: title, status, priority, optional due
-- date, notes), its stamp trigger, the connector's functions over it (mcp_list_card_issues,
-- mcp_create_card_issue, mcp_update_card_issue, mcp_delete_card_issue), the connector's
-- archive and restore of a card (mcp_set_work_item_archived), and
-- board_auto_archive_days, which auto_archive_done_work_items now asks. mcp_list_board is
-- replaced in place to say how far along each card's issues are; its signature and its
-- privileges are unchanged.
--
-- Depends on: 0001_core (is_owner, mfa_session_ok, app_settings), 0008_board (work_items),
-- 0007_mcp (mcp_audit_row), 0015_mcp (mcp_list_board).
--
-- Principals: the issues are the owner's alone, like the rest of the board. A client
-- session (and so the owner's View-as-client session) reads and writes nothing, so the
-- table carries no trg_impersonation_read_only. The functions are the server's alone.
--
-- Rules, as for every migration in this schema (0008_board.sql states them in full, and
-- src/__tests__/db/invariants.test.ts reads the migrated catalog and fails the build when
-- a table or function here breaks one): RLS and a RESTRICTIVE <table>_mfa_gate on every
-- table, privileges revoked and then granted by role and column, SET search_path = '' on
-- every function, no cron.
--
-- This file's own rules:
--   * An issue belongs to one card for good: work_item_id and created_at never change, by
--     column grant for a signed-in session and by trigger for everyone.
--   * completed_at follows the status, written only by the trigger. It is the moment the
--     issue was closed (done or canceled); reopening clears it.
--   * Deleting a card deletes its issues. Archiving one keeps them.
--   * The connector does not edit the issues of an archived card: it is off the board, as
--     for every other board write. It can read them, and restore the card.
--   * An audit row carries ids, field names and outcomes, never an issue's words.
--   * The nightly archive can never raise, whatever the settings row holds: see
--     board_auto_archive_days.

-- ---------------------------------------------------------------------------
-- The issues
-- ---------------------------------------------------------------------------

CREATE TABLE public.work_item_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_item_id uuid NOT NULL REFERENCES public.work_items (id) ON DELETE CASCADE,
  title text NOT NULL CHECK (pg_catalog.btrim(title) <> '' AND char_length(title) <= 200),
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done', 'canceled')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal', 'low')),
  -- A calendar day with no zone; NULL means no date.
  due_date date,
  notes text CHECK (char_length(notes) <= 4000),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_work_item_issues_item ON public.work_item_issues (work_item_id, created_at);

CREATE FUNCTION public.stamp_work_item_issue()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.work_item_id IS DISTINCT FROM OLD.work_item_id THEN
      RAISE EXCEPTION 'work_item_issues: an issue stays on its card' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := OLD.created_at;
  END IF;
  NEW.updated_at := pg_catalog.now();
  IF NEW.status IN ('done', 'canceled') THEN
    IF TG_OP = 'INSERT' OR OLD.status NOT IN ('done', 'canceled') THEN
      NEW.completed_at := pg_catalog.now();
    ELSE
      NEW.completed_at := OLD.completed_at;
    END IF;
  ELSE
    NEW.completed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_work_item_issues_stamp
  BEFORE INSERT OR UPDATE ON public.work_item_issues
  FOR EACH ROW EXECUTE FUNCTION public.stamp_work_item_issue();

ALTER TABLE public.work_item_issues ENABLE ROW LEVEL SECURITY;

CREATE POLICY work_item_issues_owner_all ON public.work_item_issues
  FOR ALL TO authenticated
  USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));

CREATE POLICY work_item_issues_mfa_gate ON public.work_item_issues
  AS RESTRICTIVE FOR ALL TO authenticated
  USING ((SELECT public.mfa_session_ok())) WITH CHECK ((SELECT public.mfa_session_ok()));

REVOKE ALL ON public.work_item_issues FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.work_item_issues TO service_role;
GRANT SELECT, DELETE,
  INSERT (work_item_id, title, status, priority, due_date, notes),
  UPDATE (title, status, priority, due_date, notes)
ON public.work_item_issues TO authenticated;

-- ---------------------------------------------------------------------------
-- When a finished card archives itself
-- ---------------------------------------------------------------------------

-- The owner's interval in days: app_settings 'board', { "auto_archive_days": 14 }. 14 when
-- it was never set or is not a number; held to 1 to 365. The owner writes that row
-- directly, so any JSON object can be in it, and the archive below is one step of the
-- nightly maintenance: a value that made this raise would stop every card from archiving,
-- every night. The type is checked before the cast, and the bound applied before the
-- integer, so no value can raise. src/features/board/lib/settings.ts reads it the same way.
CREATE FUNCTION public.board_auto_archive_days()
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT CASE WHEN pg_catalog.jsonb_typeof(s.value -> 'auto_archive_days') = 'number'
                 THEN LEAST(GREATEST(pg_catalog.floor((s.value ->> 'auto_archive_days')::numeric), 1), 365)::integer
            END
       FROM public.app_settings s
      WHERE s.key = 'board'),
    14);
$$;

-- As before (0008), with the owner's interval in place of a fixed 14 days. Still one
-- UPDATE, so the test is evaluated on each row as it is written.
CREATE OR REPLACE FUNCTION public.auto_archive_done_work_items()
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_days  integer := public.board_auto_archive_days();
  v_count integer;
BEGIN
  UPDATE public.work_items
     SET archived_at = pg_catalog.now()
   WHERE stage = 'done'
     AND archived_at IS NULL
     AND GREATEST(stage_updated_at, restored_at) < pg_catalog.now() - pg_catalog.make_interval(days => v_days);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- The connector: a card's issues
-- ---------------------------------------------------------------------------

-- One card's issues: open ones first (in progress, then to do), then done, then canceled,
-- each oldest first. At most 200, with truncated when there are more. An archived card's
-- issues can be read; the answer says it is archived.
CREATE FUNCTION public.mcp_list_card_issues(p_work_item_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_card record;
  v_found integer;
  v_issues jsonb;
  v_total integer;
  v_done integer;
BEGIN
  SELECT w.id, w.title, w.archived_at INTO v_card FROM public.work_items w WHERE w.id = p_work_item_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  SELECT count(*)::integer, COALESCE(jsonb_agg(m.obj ORDER BY m.n) FILTER (WHERE m.n <= 200), '[]'::jsonb)
    INTO v_found, v_issues
    FROM (
      SELECT row_number() OVER (
               ORDER BY array_position(ARRAY['in_progress', 'todo', 'done', 'canceled'], i.status), i.created_at, i.id) AS n,
             jsonb_build_object(
               'id', i.id, 'title', i.title, 'status', i.status, 'priority', i.priority, 'due_date', i.due_date,
               'notes', i.notes, 'completed_at', i.completed_at, 'created_at', i.created_at) AS obj
        FROM public.work_item_issues i
       WHERE i.work_item_id = p_work_item_id
       ORDER BY n
       LIMIT 201
    ) m;
  SELECT count(*) FILTER (WHERE i.status <> 'canceled')::integer, count(*) FILTER (WHERE i.status = 'done')::integer
    INTO v_total, v_done
    FROM public.work_item_issues i WHERE i.work_item_id = p_work_item_id;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_list_card_issues',
    jsonb_build_object('work_item_id', p_work_item_id, 'returned', jsonb_array_length(v_issues), 'truncated', v_found > 200),
    p_ip, p_user_agent);

  RETURN jsonb_build_object(
    'outcome', 'listed',
    'card', jsonb_build_object('id', v_card.id, 'title', v_card.title, 'archived', v_card.archived_at IS NOT NULL),
    'progress', jsonb_build_object('total', v_total, 'done', v_done),
    'issues', v_issues,
    'truncated', v_found > 200);
END;
$$;

-- The card an issue write acts on: locked, so it cannot be archived or deleted between
-- this check and the write. NULL when it is on the board, else the outcome to answer.
CREATE FUNCTION public.mcp_lock_open_card(p_work_item_id uuid)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_archived timestamptz;
BEGIN
  SELECT w.archived_at INTO v_archived FROM public.work_items w WHERE w.id = p_work_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_archived IS NOT NULL THEN
    RETURN 'not_on_board';
  END IF;
  RETURN NULL;
END;
$$;

-- Adds an issue to a card on the board. NULL status or priority take the column defaults.
-- Outcomes: not_found (nothing audited), not_on_board, created.
CREATE FUNCTION public.mcp_create_card_issue(
  p_work_item_id uuid, p_title text, p_status text, p_priority text, p_due_date date, p_notes text,
  p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_refused text := public.mcp_lock_open_card(p_work_item_id);
  v_row record;
BEGIN
  IF v_refused = 'not_found' THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_refused IS NOT NULL THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_create_card_issue',
      jsonb_build_object('work_item_id', p_work_item_id, 'outcome', v_refused), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', v_refused);
  END IF;

  INSERT INTO public.work_item_issues (work_item_id, title, status, priority, due_date, notes)
  VALUES (p_work_item_id, btrim(p_title), COALESCE(p_status, 'todo'), COALESCE(p_priority, 'normal'), p_due_date,
          NULLIF(btrim(p_notes), ''))
  RETURNING id, work_item_id, title, status, priority, due_date, notes INTO v_row;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_create_card_issue',
    jsonb_build_object('work_item_id', p_work_item_id, 'issue_id', v_row.id, 'outcome', 'created'), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'created', 'issue', to_jsonb(v_row));
END;
$$;

-- Changes an issue. A key is applied only when PRESENT, so an explicit null clears the due
-- date or the notes and an absent key leaves them. Outcomes: not_found (nothing audited),
-- not_on_board (its card is archived), updated.
CREATE FUNCTION public.mcp_update_card_issue(p_issue_id uuid, p_patch jsonb, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_card uuid;
  v_refused text;
  v_row record;
BEGIN
  SELECT i.work_item_id INTO v_card FROM public.work_item_issues i WHERE i.id = p_issue_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  -- The card first, then the issue: the order every issue write takes.
  v_refused := public.mcp_lock_open_card(v_card);
  IF v_refused = 'not_on_board' THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_update_card_issue',
      jsonb_build_object('work_item_id', v_card, 'issue_id', p_issue_id, 'outcome', v_refused), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', v_refused);
  END IF;

  UPDATE public.work_item_issues SET
    title    = CASE WHEN p_patch ? 'title' THEN btrim(p_patch ->> 'title') ELSE title END,
    status   = CASE WHEN p_patch ? 'status' THEN p_patch ->> 'status' ELSE status END,
    priority = CASE WHEN p_patch ? 'priority' THEN p_patch ->> 'priority' ELSE priority END,
    due_date = CASE WHEN p_patch ? 'due_date' THEN (p_patch ->> 'due_date')::date ELSE due_date END,
    notes    = CASE WHEN p_patch ? 'notes' THEN NULLIF(btrim(p_patch ->> 'notes'), '') ELSE notes END
  WHERE id = p_issue_id
  RETURNING id, work_item_id, title, status, priority, due_date, notes INTO v_row;
  -- Deleted (or its card was) between the read and the lock.
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_update_card_issue',
    jsonb_build_object('work_item_id', v_card, 'issue_id', p_issue_id, 'outcome', 'updated',
      'fields', (SELECT COALESCE(jsonb_agg(k ORDER BY k), '[]'::jsonb) FROM jsonb_object_keys(p_patch) AS k)),
    p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', 'updated', 'issue', to_jsonb(v_row));
END;
$$;

-- Deletes one issue. A hard delete; the audit row (ids) is the record that it existed, and
-- commits with the delete or not at all. The card is a content binding: the caller must
-- have read the issue on that card. Outcomes: not_found, not_on_board, deleted.
CREATE FUNCTION public.mcp_delete_card_issue(
  p_issue_id uuid, p_work_item_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_outcome text := public.mcp_lock_open_card(p_work_item_id);
  v_title text;
BEGIN
  IF v_outcome IS NULL THEN
    DELETE FROM public.work_item_issues i
     WHERE i.id = p_issue_id AND i.work_item_id = p_work_item_id
    RETURNING i.title INTO v_title;
    v_outcome := CASE WHEN FOUND THEN 'deleted' ELSE 'not_found' END;
  END IF;
  PERFORM public.mcp_audit_row(p_actor, 'mcp_delete_card_issue',
    jsonb_build_object('work_item_id', p_work_item_id, 'issue_id', p_issue_id, 'outcome', v_outcome), p_ip, p_user_agent);
  RETURN jsonb_strip_nulls(jsonb_build_object('outcome', v_outcome, 'title', v_title));
END;
$$;

-- ---------------------------------------------------------------------------
-- The connector: archive a card, or put it back
-- ---------------------------------------------------------------------------

-- The board's own Archive and Restore. Nothing is deleted: the card keeps its lane, its
-- history and its issues. A restore is stamped by trg_work_items_restore_stamp, so a
-- restored Done card gets its whole interval again. Outcomes: not_found (nothing audited),
-- unchanged (already so; nothing written), archived, restored.
CREATE FUNCTION public.mcp_set_work_item_archived(
  p_id uuid, p_archived boolean, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row record;
  v_outcome text;
BEGIN
  IF p_archived IS NULL THEN
    RAISE EXCEPTION 'mcp_set_work_item_archived: archived_required';
  END IF;
  SELECT w.id, w.title, w.stage, w.contact_id, w.archived_at INTO v_row
    FROM public.work_items w WHERE w.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF (v_row.archived_at IS NOT NULL) = p_archived THEN
    v_outcome := 'unchanged';
  ELSE
    UPDATE public.work_items SET archived_at = CASE WHEN p_archived THEN now() END WHERE id = p_id;
    v_outcome := CASE WHEN p_archived THEN 'archived' ELSE 'restored' END;
  END IF;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_set_work_item_archived',
    jsonb_build_object('work_item_id', p_id, 'outcome', v_outcome), p_ip, p_user_agent);
  RETURN jsonb_build_object('outcome', v_outcome, 'archived', p_archived,
    'card', jsonb_build_object('id', v_row.id, 'title', v_row.title, 'stage', v_row.stage, 'contact_id', v_row.contact_id));
END;
$$;

-- The board as before (0015), each card now with how far along its issues are: null when it
-- has none, else { total, done } with canceled ones left out.
CREATE OR REPLACE FUNCTION public.mcp_list_board(
  p_stage text, p_contact_id uuid, p_limit integer, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(COALESCE(p_limit, 200), 1), 200);
  v_found integer;
  v_cards jsonb;
BEGIN
  IF p_stage IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.board_stages b WHERE b.key = p_stage) THEN
    RAISE EXCEPTION 'mcp_list_board: unknown_stage';
  END IF;

  SELECT count(*)::integer,
         COALESCE(jsonb_agg(m.obj || jsonb_build_object('issues', (
           SELECT CASE WHEN count(*) > 0
                       THEN jsonb_build_object('total', count(*), 'done', count(*) FILTER (WHERE i.status = 'done')) END
             FROM public.work_item_issues i
            WHERE i.work_item_id = m.id AND i.status <> 'canceled')) ORDER BY m.n) FILTER (WHERE m.n <= v_limit), '[]'::jsonb)
    INTO v_found, v_cards
    FROM (
      SELECT row_number() OVER (
               ORDER BY b.sort_order, b.key, w.lane_position ASC NULLS FIRST, w.created_at DESC, w.id) AS n,
             w.id,
             jsonb_build_object(
               'id', w.id, 'title', w.title, 'stage', w.stage, 'lane', b.label,
               'work_item_type', w.work_item_type, 'priority', w.priority, 'due_date', w.due_date,
               'contact_id', w.contact_id, 'contact_name', NULLIF(c.full_name, ''),
               'created_at', w.created_at) AS obj
        FROM public.work_items w
        JOIN public.board_stages b ON b.key = w.stage
        LEFT JOIN public.contacts c ON c.id = w.contact_id
       WHERE w.archived_at IS NULL
         AND (p_stage IS NULL OR w.stage = p_stage)
         AND (p_contact_id IS NULL OR w.contact_id = p_contact_id)
       ORDER BY n
       LIMIT v_limit + 1
    ) m;

  PERFORM public.mcp_audit_row(p_actor, 'mcp_list_board',
    jsonb_build_object('stage', p_stage, 'contact_id', p_contact_id,
                       'returned', jsonb_array_length(v_cards), 'truncated', v_found > v_limit),
    p_ip, p_user_agent);

  RETURN jsonb_build_object(
    'lanes', COALESCE((SELECT jsonb_agg(jsonb_build_object('key', b.key, 'label', b.label) ORDER BY b.sort_order, b.key)
                         FROM public.board_stages b), '[]'::jsonb),
    'cards', v_cards,
    'truncated', v_found > v_limit);
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: every new function is the server's alone. The replaced ones keep theirs.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  public.stamp_work_item_issue(),
  public.board_auto_archive_days(),
  public.mcp_lock_open_card(uuid),
  public.mcp_list_card_issues(uuid, uuid, text, text),
  public.mcp_create_card_issue(uuid, text, text, text, date, text, uuid, text, text),
  public.mcp_update_card_issue(uuid, jsonb, uuid, text, text),
  public.mcp_delete_card_issue(uuid, uuid, uuid, text, text),
  public.mcp_set_work_item_archived(uuid, boolean, uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.board_auto_archive_days(),
  public.mcp_lock_open_card(uuid),
  public.mcp_list_card_issues(uuid, uuid, text, text),
  public.mcp_create_card_issue(uuid, text, text, text, date, text, uuid, text, text),
  public.mcp_update_card_issue(uuid, jsonb, uuid, text, text),
  public.mcp_delete_card_issue(uuid, uuid, uuid, text, text),
  public.mcp_set_work_item_archived(uuid, boolean, uuid, text, text)
TO service_role;

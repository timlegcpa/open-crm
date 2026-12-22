-- 0019_requests: four additions to requests.
--
--   1. Bank details: an item kind asking for a routing number, an account number and the
--      account's type. Its answer is always encrypted, like a sensitive question's.
--   2. Items added to a request that is already out: insert only, at the top, at the
--      version the caller read. A submitted request opens again.
--   3. The connector's audited read behind a request's download page.
--   4. A request can go to the contact's spouse or partner instead of the contact.
--
-- Depends on: 0002_contacts, 0005_requests, 0007_mcp, 0014_requests, 0015_mcp.
-- Replaces, keeping everything not named here: needs_list_progress, needs_replace_draft,
-- needs_client_set_answer, _needs_bump_version_self, needs_lists_guard_status,
-- needs_recipient_current, needs_issue_start_link, start_link_access_revoked,
-- _needs_expire_start_links and needs_owner_save_draft (0005), mcp_create_request and
-- mcp_update_request (0007), mcp_request_snapshot (0015), mcp_update_contact (0017).
--
-- What a later change must keep:
--   * An answer to a bank item exists only as ciphertext: the item cannot be stored
--     without its sensitive flag, and a sensitive item cannot hold plain text.
--   * Items are only ever added to a request that is out. Nothing here changes or removes
--     an item a client may have answered.
--   * A request to a spouse goes to the spouse's address or to nobody. There is no
--     fallback to the contact's: the owner chose who reads it.
--   * Nothing goes to a spouse address the connector set until the owner has confirmed it
--     in the CRM: no request, no reminder, no start link, and no link already out opens.
--   * Portal access is per contact, not per request: whoever a start link signs in sees
--     the contact's whole portal. Choosing a spouse is choosing that, and the screens and
--     the connector say so.

-- ---------------------------------------------------------------------------
-- 1. Bank details
-- ---------------------------------------------------------------------------

ALTER TABLE public.needs_items DROP CONSTRAINT needs_items_kind_check;
ALTER TABLE public.needs_items ADD CONSTRAINT needs_items_kind_check
  CHECK (kind IN ('document', 'question', 'todo', 'info', 'bank'));
ALTER TABLE public.needs_items DROP CONSTRAINT needs_items_sensitive_question_only;
ALTER TABLE public.needs_items ADD CONSTRAINT needs_items_sensitive_kinds
  CHECK (NOT sensitive OR kind IN ('question', 'bank'));
-- With needs_items_answer_channel (0005), this is what keeps bank details out of plain text.
ALTER TABLE public.needs_items ADD CONSTRAINT needs_items_bank_encrypted
  CHECK (kind <> 'bank' OR sensitive);

-- As in 0005; a bank item is answered once its encrypted answer is stored.
CREATE OR REPLACE FUNCTION public.needs_list_progress(p_list_ids uuid[])
RETURNS TABLE (list_id uuid, actionable integer, fulfilled integer, required_open integer)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH items AS (
    SELECT i.list_id, i.required,
           CASE i.kind
             WHEN 'document' THEN EXISTS (SELECT 1 FROM public.needs_item_documents d WHERE d.item_id = i.id)
             WHEN 'todo' THEN i.status IN ('fulfilled', 'reviewed')
             WHEN 'bank' THEN i.answer_ciphertext IS NOT NULL
             WHEN 'question' THEN i.answer_ciphertext IS NOT NULL
                                  OR (i.answer_text IS NOT NULL AND i.answer_text ~ '[^[:space:]]')
             ELSE false
           END AS done
      FROM public.needs_items i
     WHERE i.list_id = ANY (p_list_ids) AND i.kind <> 'info'
  )
  SELECT l.id,
         COALESCE(count(items.list_id), 0)::integer,
         COALESCE(count(items.list_id) FILTER (WHERE items.done), 0)::integer,
         COALESCE(count(items.list_id) FILTER (WHERE items.required AND NOT items.done), 0)::integer
    FROM public.needs_lists l
    LEFT JOIN items ON items.list_id = l.id
   WHERE l.id = ANY (p_list_ids)
   GROUP BY l.id;
$$;

-- As in 0005; a bank item is encrypted whatever the caller said.
CREATE OR REPLACE FUNCTION public.needs_replace_draft(
  p_list_id uuid,
  p_title text,
  p_items jsonb,
  p_intro text DEFAULT NULL,
  p_contact_id uuid DEFAULT NULL,
  p_include_contact_confirm boolean DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_status text;
  v_count integer := 0;
BEGIN
  IF p_items IS NOT NULL AND jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'needs_replace_draft: items must be an array' USING ERRCODE = '22023';
  END IF;

  SELECT l.status INTO v_status
    FROM public.needs_lists l
   WHERE l.id = p_list_id AND (p_contact_id IS NULL OR l.contact_id = p_contact_id)
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'needs_replace_draft: not_found';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'needs_replace_draft: not_draft';
  END IF;

  UPDATE public.needs_lists l
     SET title = p_title,
         intro_message = p_intro,
         include_contact_confirm = COALESCE(p_include_contact_confirm, l.include_contact_confirm)
   WHERE l.id = p_list_id;

  DELETE FROM public.needs_items i WHERE i.list_id = p_list_id;

  IF jsonb_array_length(COALESCE(p_items, '[]'::jsonb)) > 0 THEN
    INSERT INTO public.needs_items (list_id, kind, label, description, required, category, tag, sensitive, sort_order, status)
    SELECT p_list_id, i.kind, i.label, i.description,
           COALESCE(i.required, true), COALESCE(i.category, 'general'), COALESCE(i.tag, 'general'),
           COALESCE(i.sensitive, false) OR i.kind = 'bank', COALESCE(i.sort_order, 0), 'pending'
      FROM jsonb_to_recordset(p_items) AS i(
        kind text, label text, description text, required boolean,
        category text, tag text, sensitive boolean, sort_order integer);
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;

  RETURN v_count;
END;
$$;

-- As in 0005; a bank item takes an answer too, and only ever as ciphertext.
CREATE OR REPLACE FUNCTION public.needs_client_set_answer(
  p_contact_id uuid,
  p_item_id uuid,
  p_answer_text text,
  p_answer_ciphertext bytea
)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_list_status text;
  v_status text;
BEGIN
  SELECT l.status INTO v_list_status
    FROM public.needs_items i JOIN public.needs_lists l ON l.id = i.list_id
   WHERE i.id = p_item_id AND l.contact_id = p_contact_id
     FOR SHARE OF l;
  IF v_list_status IS DISTINCT FROM 'sent' THEN
    RETURN NULL;
  END IF;
  UPDATE public.needs_items i
     SET answer_text = CASE WHEN i.sensitive THEN NULL ELSE p_answer_text END,
         answer_ciphertext = CASE WHEN i.sensitive THEN p_answer_ciphertext ELSE NULL END,
         status = CASE
           WHEN (i.sensitive AND p_answer_ciphertext IS NOT NULL) OR (NOT i.sensitive AND p_answer_text IS NOT NULL)
             THEN 'fulfilled' ELSE 'pending' END
    FROM public.needs_lists l
   WHERE i.id = p_item_id
     AND l.id = i.list_id
     AND l.contact_id = p_contact_id
     AND l.status = 'sent'
     AND i.kind IN ('question', 'bank')
     AND i.status IN ('pending', 'fulfilled')
  RETURNING i.status INTO v_status;
  RETURN v_status;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4a. Who a request goes to
-- ---------------------------------------------------------------------------

ALTER TABLE public.needs_lists
  ADD COLUMN recipient text NOT NULL DEFAULT 'contact' CHECK (recipient IN ('contact', 'spouse')),
  -- When items were last added to the request while it was out. The scheduled reminder
  -- counts from it, so nobody is chased the day they were asked.
  ADD COLUMN items_added_at timestamptz;

-- The person and the address a list goes to, the one place that says so. No row when the
-- list or its contact is gone.
CREATE FUNCTION public.needs_recipient(p_list_id uuid)
RETURNS TABLE (contact_id uuid, recipient text, first_name text, last_name text, email text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT c.id, l.recipient,
         CASE l.recipient WHEN 'spouse' THEN c.spouse_first_name ELSE c.first_name END,
         CASE l.recipient WHEN 'spouse' THEN c.spouse_last_name ELSE c.last_name END,
         NULLIF(pg_catalog.btrim(CASE l.recipient WHEN 'spouse' THEN c.spouse_email ELSE c.email END), '')
    FROM public.needs_lists l JOIN public.contacts c ON c.id = l.contact_id
   WHERE l.id = p_list_id
$$;

-- Whether that person can already sign in. A spouse does with an account in the spouse's
-- address, and the contact with any other: an account that is the spouse's alone is no way
-- in for the contact.
CREATE FUNCTION public.needs_recipient_has_login(p_contact_id uuid, p_recipient text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.client_portal_accounts a JOIN public.contacts c ON c.id = a.contact_id
     WHERE a.contact_id = p_contact_id AND a.status = 'active' AND a.user_id IS NOT NULL
       AND CASE WHEN p_recipient = 'spouse'
             THEN lower(pg_catalog.btrim(a.invited_email)) = lower(pg_catalog.btrim(c.spouse_email))
             ELSE NOT COALESCE(
               lower(pg_catalog.btrim(a.invited_email)) = lower(pg_catalog.btrim(c.spouse_email))
               AND lower(pg_catalog.btrim(a.invited_email)) IS DISTINCT FROM lower(pg_catalog.btrim(c.email)), false)
           END)
$$;

-- ---------------------------------------------------------------------------
-- 4b. A spouse address the connector set
-- ---------------------------------------------------------------------------

-- The assistant reads text that clients wrote, and its go-ahead is a flag the assistant
-- itself sets. So hostile text could have it put a stranger's address on a contact as the
-- spouse's, send a request there, and so mail out a link into the contact's whole portal.
-- This mark breaks that chain in the database: while it is set, no request or start link
-- goes to the address, and only the owner, signed in to the CRM, clears it: by confirming
-- the address, or by changing it.
--
-- mcp_update_contact is the one connector function that writes a spouse address
-- (mcp_create_contact takes none, and none writes the contact_emails list); it is
-- redefined here from 0017 with that one change. A NEW one must set the mark too.
ALTER TABLE public.contacts ADD COLUMN spouse_email_unconfirmed_since timestamptz;

COMMENT ON COLUMN public.contacts.spouse_email_unconfirmed_since IS
  'When an AI assistant last set this contact''s spouse address; null once the owner confirmed or changed it. While set, no request or start link goes there.';

-- The owner changing the address clears the mark, whichever way they do it: the address
-- list's sync runs in the same session. Any other session (the connector and every server
-- function) keeps it, whatever it writes.
CREATE FUNCTION public.contacts_keep_spouse_email_mark()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF public.is_owner() THEN
    IF lower(btrim(COALESCE(NEW.spouse_email, ''))) IS DISTINCT FROM lower(btrim(COALESCE(OLD.spouse_email, ''))) THEN
      NEW.spouse_email_unconfirmed_since := NULL;
    END IF;
  ELSIF NEW.spouse_email_unconfirmed_since IS NULL THEN
    NEW.spouse_email_unconfirmed_since := OLD.spouse_email_unconfirmed_since;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contacts_keep_spouse_email_mark
  BEFORE UPDATE OF spouse_email, spouse_email_unconfirmed_since ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_keep_spouse_email_mark();

-- The owner's Confirm address. It names the address on their screen, so one the assistant
-- changed meanwhile is not confirmed unseen. True when it cleared the mark.
CREATE FUNCTION public.confirm_contact_spouse_email(p_contact_id uuid, p_email text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.is_owner() THEN
    RAISE EXCEPTION 'owner required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.contacts SET spouse_email_unconfirmed_since = NULL
   WHERE id = p_contact_id AND spouse_email_unconfirmed_since IS NOT NULL AND spouse_email = p_email;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM public.mcp_audit_row(auth.uid(), 'contact_spouse_email_confirmed',
    jsonb_build_object('source', 'crm', 'contact_id', p_contact_id), NULL, NULL);
  RETURN true;
END;
$$;

-- Whether the address a list goes to waits on the owner's confirmation. The one place that
-- says so: the send, the reminder, items added, a new start link and an old one all ask it.
CREATE FUNCTION public.needs_recipient_unconfirmed(p_list_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE((
    SELECT CASE l.recipient WHEN 'spouse' THEN c.spouse_email_unconfirmed_since IS NOT NULL ELSE false END
      FROM public.needs_lists l JOIN public.contacts c ON c.id = l.contact_id
     WHERE l.id = p_list_id), false)
$$;

-- As in 0017; a new spouse address is marked.
CREATE OR REPLACE FUNCTION public.mcp_update_contact(p_contact_id uuid, p_patch jsonb, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_spouse text;
  v_row record;
BEGIN
  SELECT c.spouse_email INTO v_spouse
    FROM public.contacts c
   WHERE c.id = p_contact_id
     FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_update_contact',
      jsonb_build_object('contact_id', p_contact_id, 'outcome', 'not_found'), p_ip, p_user_agent);
    RETURN NULL;
  END IF;

  IF p_patch ? 'source' AND NOT EXISTS (
    SELECT 1 FROM public.lead_sources t
     WHERE t.key = p_patch ->> 'source' AND t.is_active AND t.key NOT IN ('lead_intake', 'esign')) THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_update_contact',
      jsonb_build_object('contact_id', p_contact_id, 'outcome', 'inactive_source'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'inactive_source');
  END IF;

  IF p_patch ? 'spouse_email' AND v_spouse IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.client_portal_accounts a
     WHERE a.contact_id = p_contact_id AND lower(a.invited_email) = lower(btrim(v_spouse))) THEN
    PERFORM public.mcp_audit_row(p_actor, 'mcp_update_contact',
      jsonb_build_object('contact_id', p_contact_id, 'outcome', 'spouse_address_signs_in'), p_ip, p_user_agent);
    RETURN jsonb_build_object('outcome', 'spouse_address_signs_in');
  END IF;

  UPDATE public.contacts SET
    first_name        = CASE WHEN p_patch ? 'first_name' THEN COALESCE(p_patch ->> 'first_name', '') ELSE first_name END,
    last_name         = CASE WHEN p_patch ? 'last_name' THEN COALESCE(p_patch ->> 'last_name', '') ELSE last_name END,
    phone             = CASE WHEN p_patch ? 'phone' THEN NULLIF(p_patch ->> 'phone', '') ELSE phone END,
    business_name     = CASE WHEN p_patch ? 'business_name' THEN NULLIF(p_patch ->> 'business_name', '') ELSE business_name END,
    spouse_first_name = CASE WHEN p_patch ? 'spouse_first_name' THEN NULLIF(p_patch ->> 'spouse_first_name', '') ELSE spouse_first_name END,
    spouse_last_name  = CASE WHEN p_patch ? 'spouse_last_name' THEN NULLIF(p_patch ->> 'spouse_last_name', '') ELSE spouse_last_name END,
    spouse_email      = CASE WHEN p_patch ? 'spouse_email' THEN NULLIF(p_patch ->> 'spouse_email', '') ELSE spouse_email END,
    spouse_email_unconfirmed_since = CASE
      WHEN btrim(COALESCE(p_patch ->> 'spouse_email', '')) <> ''
       AND lower(btrim(p_patch ->> 'spouse_email')) IS DISTINCT FROM lower(btrim(COALESCE(v_spouse, '')))
      THEN now() ELSE spouse_email_unconfirmed_since END,
    spouse_phone      = CASE WHEN p_patch ? 'spouse_phone' THEN NULLIF(p_patch ->> 'spouse_phone', '') ELSE spouse_phone END,
    mailing_street    = CASE WHEN p_patch ? 'mailing_street' THEN NULLIF(p_patch ->> 'mailing_street', '') ELSE mailing_street END,
    mailing_city      = CASE WHEN p_patch ? 'mailing_city' THEN NULLIF(p_patch ->> 'mailing_city', '') ELSE mailing_city END,
    mailing_state     = CASE WHEN p_patch ? 'mailing_state' THEN NULLIF(p_patch ->> 'mailing_state', '') ELSE mailing_state END,
    mailing_zip       = CASE WHEN p_patch ? 'mailing_zip' THEN NULLIF(p_patch ->> 'mailing_zip', '') ELSE mailing_zip END,
    source            = CASE WHEN p_patch ? 'source' THEN p_patch ->> 'source' ELSE source END,
    tier              = CASE WHEN p_patch ? 'tier' THEN NULLIF(p_patch ->> 'tier', '') ELSE tier END
  WHERE id = p_contact_id
  RETURNING id, first_name, last_name, email, phone, business_name, status, spouse_first_name, spouse_last_name,
            spouse_email, spouse_phone, mailing_street, mailing_city, mailing_state, mailing_zip, source, tier
  INTO v_row;

  PERFORM public.mcp_audit_row(
    p_actor, 'mcp_update_contact',
    jsonb_build_object('contact_id', p_contact_id,
      'fields', (SELECT COALESCE(jsonb_agg(k ORDER BY k), '[]'::jsonb) FROM jsonb_object_keys(p_patch) AS k),
      'outcome', 'updated'),
    p_ip, p_user_agent);

  RETURN to_jsonb(v_row);
END;
$$;

-- As in 0005; who it goes to is content, so a change makes an earlier review stale.
CREATE OR REPLACE FUNCTION public._needs_bump_version_self()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.title IS DISTINCT FROM OLD.title
     OR NEW.intro_message IS DISTINCT FROM OLD.intro_message
     OR NEW.include_contact_confirm IS DISTINCT FROM OLD.include_contact_confirm
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
     OR NEW.recipient IS DISTINCT FROM OLD.recipient THEN
    NEW.content_version := OLD.content_version + 1;
  END IF;
  RETURN NEW;
END;
$$;

-- As in 0005, with two changes: who it goes to is fixed once sent, and the server may
-- open a submitted request again (needs_add_items).
CREATE OR REPLACE FUNCTION public.needs_lists_guard_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- The server: rolsuper or rolbypassrls (service_role, the migrations' role).
  v_server boolean := COALESCE((SELECT r.rolsuper OR r.rolbypassrls
                               FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' AND NOT v_server THEN
      RAISE EXCEPTION 'needs_lists: a new request is a draft; only the server sends one'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- What the client reads is fixed once sent: only a draft's title, intro and
  -- contact-confirm switch change (or the server's).
  IF OLD.status <> 'draft' AND NOT v_server
     AND (NEW.title IS DISTINCT FROM OLD.title
          OR NEW.intro_message IS DISTINCT FROM OLD.intro_message
          OR NEW.include_contact_confirm IS DISTINCT FROM OLD.include_contact_confirm
          OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
          OR NEW.recipient IS DISTINCT FROM OLD.recipient) THEN
    RAISE EXCEPTION 'needs_lists: only a draft request can be edited'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'draft' AND NEW.status = 'sent' AND v_server)
     OR (OLD.status = 'sent' AND NEW.status = 'submitted' AND v_server)
     OR (OLD.status = 'submitted' AND NEW.status = 'sent' AND v_server)
     OR (OLD.status IN ('sent', 'submitted') AND NEW.status = 'closed') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'needs_lists: a request cannot move from % to %', OLD.status, NEW.status
    USING ERRCODE = '42501';
END;
$$;

-- As in 0005, for the person the list goes to.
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
  IF NOT EXISTS (SELECT 1 FROM public.needs_recipient(p_list_id) r
                  WHERE lower(r.email) = lower(pg_catalog.btrim(p_email))) THEN
    RETURN 'address_changed';
  END IF;
  IF public.needs_recipient_unconfirmed(p_list_id) THEN
    RETURN 'address_unconfirmed';
  END IF;
  RETURN 'ok';
END;
$$;

-- As in 0005, for the person the list goes to.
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
  IF NOT EXISTS (SELECT 1 FROM public.needs_recipient(p_list_id) r WHERE lower(r.email) = v_email) THEN
    RAISE EXCEPTION 'address_changed';
  END IF;
  IF public.needs_recipient_unconfirmed(p_list_id) THEN
    RAISE EXCEPTION 'address_unconfirmed';
  END IF;
  INSERT INTO public.pending_signup_requests (email, contact_id, needs_list_id, token_hash, expires_at, created_by)
  VALUES (v_email, p_contact_id, p_list_id, p_token_hash, p_expires_at, p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- As in 0005, for the person the list goes to: the link must still be in an address of
-- that person's, one the owner stands behind, and it stops working once that person can sign in.
CREATE OR REPLACE FUNCTION public.start_link_access_revoked(p_contact_id uuid, p_email text, p_list_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT p_contact_id IS NULL
      OR public.needs_recipient_unconfirmed(p_list_id)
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
      OR NOT (EXISTS (SELECT 1 FROM public.needs_recipient(p_list_id) r
                       WHERE lower(r.email) = lower(pg_catalog.btrim(p_email)))
              OR EXISTS (SELECT 1 FROM public.contact_emails e
                          WHERE e.contact_id = p_contact_id
                            AND e.kind = (SELECT CASE l.recipient WHEN 'spouse' THEN 'spouse' ELSE 'primary' END
                                            FROM public.needs_lists l WHERE l.id = p_list_id)
                            AND lower(pg_catalog.btrim(e.email)) = lower(pg_catalog.btrim(p_email))))
      OR public.needs_recipient_has_login(
           p_contact_id, (SELECT l.recipient FROM public.needs_lists l WHERE l.id = p_list_id));
$$;

-- As in 0005; each link is held to the address of the person its list goes to.
CREATE OR REPLACE FUNCTION public._needs_expire_start_links()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'needs_lists' THEN
    UPDATE public.pending_signup_requests r SET status = 'expired'
     WHERE r.needs_list_id = OLD.id AND r.status = 'pending';
  ELSE
    UPDATE public.pending_signup_requests r SET status = 'expired'
     WHERE r.contact_id = OLD.id AND r.status = 'pending'
       AND r.email IS DISTINCT FROM lower(pg_catalog.btrim(
             CASE (SELECT l.recipient FROM public.needs_lists l WHERE l.id = r.needs_list_id)
               WHEN 'spouse' THEN NEW.spouse_email ELSE NEW.email END));
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER trg_contacts_expire_spouse_start_links
  AFTER UPDATE OF spouse_email ON public.contacts
  FOR EACH ROW WHEN (OLD.spouse_email IS DISTINCT FROM NEW.spouse_email)
  EXECUTE FUNCTION public._needs_expire_start_links();

-- The three draft writers take who it goes to. NULL is the contact on a new draft and no
-- change on one that exists. A new parameter is a new function, so the old ones go: two
-- of a name would leave a call without the parameter ambiguous.
DROP FUNCTION public.needs_owner_save_draft(uuid, uuid, integer, text, text, boolean, jsonb);
DROP FUNCTION public.mcp_create_request(uuid, text, text, jsonb, uuid, text, text);
DROP FUNCTION public.mcp_update_request(uuid, uuid, integer, text, text, jsonb, uuid, text, text);

CREATE FUNCTION public.needs_owner_save_draft(
  p_list_id uuid,
  p_contact_id uuid,
  p_expected_version integer,
  p_title text,
  p_intro text,
  p_include_contact_confirm boolean,
  p_items jsonb,
  p_recipient text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  -- A record, not the row type: nothing in public is named before the owner refusal.
  v_list record;
  v_id uuid;
BEGIN
  IF NOT public.is_owner() THEN
    RAISE EXCEPTION 'owner required' USING ERRCODE = '42501';
  END IF;
  IF p_contact_id IS NULL OR p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'invalid_draft' USING ERRCODE = '22023';
  END IF;

  IF p_list_id IS NULL THEN
    INSERT INTO public.needs_lists (contact_id, title, recipient, created_by)
    VALUES (p_contact_id, p_title, COALESCE(p_recipient, 'contact'), auth.uid())
    RETURNING id INTO v_id;
  ELSE
    SELECT * INTO v_list FROM public.needs_lists l WHERE l.id = p_list_id FOR UPDATE;
    IF NOT FOUND OR v_list.contact_id IS DISTINCT FROM p_contact_id THEN
      RAISE EXCEPTION 'not_found';
    END IF;
    IF v_list.status <> 'draft' THEN
      RAISE EXCEPTION 'not_draft';
    END IF;
    IF v_list.content_version IS DISTINCT FROM p_expected_version THEN
      RAISE EXCEPTION 'stale_content';
    END IF;
    v_id := p_list_id;
    UPDATE public.needs_lists l SET recipient = p_recipient
     WHERE l.id = v_id AND l.recipient IS DISTINCT FROM COALESCE(p_recipient, l.recipient);
  END IF;

  PERFORM public.needs_replace_draft(v_id, p_title, p_items, p_intro, p_contact_id,
                                     COALESCE(p_include_contact_confirm, false));

  RETURN jsonb_build_object(
    'id', v_id,
    'content_version', (SELECT l.content_version FROM public.needs_lists l WHERE l.id = v_id));
END;
$$;

CREATE FUNCTION public.mcp_create_request(
  p_contact_id uuid, p_title text, p_intro text, p_items jsonb, p_actor uuid, p_ip text, p_user_agent text,
  p_recipient text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
  v_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id) THEN
    RAISE EXCEPTION 'mcp_create_request: not_found';
  END IF;
  IF p_recipient = 'spouse' AND NOT EXISTS (
    SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id AND pg_catalog.btrim(c.spouse_email) <> '') THEN
    RAISE EXCEPTION 'mcp_create_request: no_spouse_email';
  END IF;
  IF NOT public.mcp_request_keys_active(p_items) THEN
    RAISE EXCEPTION 'mcp_create_request: inactive_key';
  END IF;

  INSERT INTO public.needs_lists (contact_id, title, intro_message, status, recipient, created_by)
  VALUES (p_contact_id, p_title, p_intro, 'draft', COALESCE(p_recipient, 'contact'), p_actor)
  RETURNING id INTO v_id;

  v_count := public.needs_replace_draft(v_id, p_title, p_items, p_intro, p_contact_id);

  PERFORM public.mcp_request_audit(
    p_actor, 'mcp_create_request',
    jsonb_build_object('contact_id', p_contact_id, 'list_id', v_id, 'item_count', v_count,
                       'recipient', COALESCE(p_recipient, 'contact'),
                       'sensitive_item_count', (SELECT count(*) FROM jsonb_to_recordset(p_items) AS x(sensitive boolean, kind text) WHERE x.sensitive OR x.kind = 'bank')),
    p_ip, p_user_agent);

  RETURN jsonb_build_object('id', v_id, 'title', p_title, 'status', 'draft', 'item_count', v_count);
END;
$$;

CREATE FUNCTION public.mcp_update_request(
  p_list_id uuid, p_contact_id uuid, p_expected_version integer, p_title text, p_intro text, p_items jsonb,
  p_actor uuid, p_ip text, p_user_agent text, p_recipient text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_count integer;
  v_list record;
BEGIN
  IF NOT public.mcp_request_keys_active(p_items) THEN
    RAISE EXCEPTION 'mcp_update_request: inactive_key';
  END IF;

  SELECT l.status, l.content_version INTO v_list
    FROM public.needs_lists l
   WHERE l.id = p_list_id AND l.contact_id = p_contact_id
     FOR UPDATE;
  -- No list, or one sent since, falls through to needs_replace_draft's not_found or
  -- not_draft, the truer refusal.
  IF v_list.status = 'draft' AND v_list.content_version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'mcp_update_request: changed';
  END IF;
  IF v_list.status = 'draft' AND p_recipient IS NOT NULL THEN
    IF p_recipient = 'spouse' AND NOT EXISTS (
      SELECT 1 FROM public.contacts c WHERE c.id = p_contact_id AND pg_catalog.btrim(c.spouse_email) <> '') THEN
      RAISE EXCEPTION 'mcp_update_request: no_spouse_email';
    END IF;
    UPDATE public.needs_lists l SET recipient = p_recipient WHERE l.id = p_list_id AND l.recipient <> p_recipient;
  END IF;

  v_count := public.needs_replace_draft(p_list_id, p_title, p_items, p_intro, p_contact_id);

  PERFORM public.mcp_request_audit(
    p_actor, 'mcp_update_request',
    jsonb_build_object('contact_id', p_contact_id, 'list_id', p_list_id, 'item_count', v_count,
                       'recipient', (SELECT l.recipient FROM public.needs_lists l WHERE l.id = p_list_id),
                       'sensitive_item_count', (SELECT count(*) FROM jsonb_to_recordset(p_items) AS x(sensitive boolean, kind text) WHERE x.sensitive OR x.kind = 'bank')),
    p_ip, p_user_agent);

  RETURN v_count;
END;
$$;

-- As in 0015, plus who each list goes to, so what is read back and what a review token is
-- made over is the address the email will use; and the bank kind.
CREATE OR REPLACE FUNCTION public.mcp_request_snapshot(p_contact_id uuid, p_list_id uuid, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(COALESCE(p_limit, 25), 1), 100);
  v_contact jsonb;
  v_lists jsonb;
  v_found integer;
BEGIN
  SELECT jsonb_build_object('id', c.id, 'first_name', c.first_name, 'last_name', c.last_name, 'email', c.email)
    INTO v_contact
    FROM public.contacts c
   WHERE c.id = p_contact_id;
  IF v_contact IS NULL THEN
    RETURN NULL;
  END IF;

  -- One more than the limit is read, only to learn whether more exist: a silent cap would
  -- let a model call 25 requests "all of them".
  SELECT count(*)::integer,
         COALESCE(jsonb_agg(m.obj ORDER BY m.created_at DESC, m.id DESC) FILTER (WHERE m.n <= v_limit), '[]'::jsonb)
    INTO v_found, v_lists
    FROM (
      SELECT l.id, l.created_at,
             row_number() OVER (ORDER BY l.created_at DESC, l.id DESC) AS n,
             jsonb_build_object(
               'id', l.id, 'status', l.status, 'title', l.title, 'intro_message', l.intro_message,
               'include_contact_confirm', l.include_contact_confirm, 'created_at', l.created_at,
               'sent_at', l.sent_at, 'content_version', l.content_version,
               'recipient', (SELECT jsonb_build_object('role', r.recipient, 'first_name', r.first_name, 'last_name', r.last_name, 'email', r.email,
                                                            'unconfirmed', public.needs_recipient_unconfirmed(l.id))
                               FROM public.needs_recipient(l.id) r),
               'items', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                          'sort_order', i.sort_order, 'kind', i.kind, 'label', i.label,
                          'description', i.description, 'required', i.required, 'sensitive', i.sensitive,
                          'category', i.category, 'tag', i.tag, 'status', i.status,
                          'fulfilled', CASE i.kind
                            WHEN 'document' THEN EXISTS (SELECT 1 FROM public.needs_item_documents d WHERE d.item_id = i.id)
                            WHEN 'todo' THEN i.status IN ('fulfilled', 'reviewed')
                            WHEN 'bank' THEN i.answer_ciphertext IS NOT NULL
                            WHEN 'question' THEN i.answer_ciphertext IS NOT NULL
                                                 OR (i.answer_text IS NOT NULL AND i.answer_text ~ '[^[:space:]]')
                            ELSE false
                          END)
                        ORDER BY i.sort_order, i.id)
                   FROM public.needs_items i
                  WHERE i.list_id = l.id), '[]'::jsonb)) AS obj
        FROM public.needs_lists l
       WHERE l.contact_id = p_contact_id
         AND (p_list_id IS NULL OR l.id = p_list_id)
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT v_limit + 1
    ) m;

  RETURN jsonb_build_object('contact', v_contact, 'lists', v_lists, 'truncated', v_found > v_limit);
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Items added to a request that is already out
-- ---------------------------------------------------------------------------

-- Insert only, above everything there, in the order given, and only on the request as the
-- caller read it (its version, and the address it goes to). A submitted request goes back
-- to the client: it has something open again. sent_at stays, since the client's folder for
-- the request is named after it. The email is the caller's, after this has committed.
CREATE FUNCTION public.needs_add_items(
  p_list_id uuid, p_contact_id uuid, p_email text, p_expected_version integer, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_list record;
  v_recipient text;
  v_new integer;
  v_count integer;
  v_first integer;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'needs_add_items: items must be a list of at least one' USING ERRCODE = '22023';
  END IF;
  v_new := jsonb_array_length(p_items);

  SELECT l.status, l.content_version INTO v_list
    FROM public.needs_lists l
   WHERE l.id = p_list_id AND l.contact_id = p_contact_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'gone');
  END IF;
  IF v_list.status NOT IN ('sent', 'submitted') THEN
    RETURN jsonb_build_object('status', 'not_open');
  END IF;
  IF v_list.content_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;
  v_recipient := public.needs_recipient_current(p_list_id, p_contact_id, p_email);
  IF v_recipient <> 'ok' THEN
    RETURN jsonb_build_object('status', CASE v_recipient WHEN 'address_unconfirmed' THEN v_recipient ELSE 'changed' END);
  END IF;
  SELECT count(*)::integer, COALESCE(min(i.sort_order), 0) INTO v_count, v_first
    FROM public.needs_items i WHERE i.list_id = p_list_id;
  IF v_new > 40 OR v_count + v_new > 200 THEN
    RETURN jsonb_build_object('status', 'too_many');
  END IF;

  INSERT INTO public.needs_items (list_id, kind, label, description, required, category, tag, sensitive, sort_order, status)
  SELECT p_list_id, i.kind, i.label, i.description,
         COALESCE(i.required, true), COALESCE(i.category, 'general'), COALESCE(i.tag, 'general'),
         COALESCE(i.sensitive, false) OR i.kind = 'bank', v_first - v_new + e.n::integer - 1, 'pending'
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS e(item, n)
   CROSS JOIN LATERAL jsonb_to_record(e.item) AS i(
      kind text, label text, description text, required boolean, category text, tag text, sensitive boolean);
  UPDATE public.needs_lists l
     SET status = 'sent', submitted_at = NULL, items_added_at = now()
   WHERE l.id = p_list_id;

  RETURN jsonb_build_object(
    'status', 'added', 'added', v_new, 'reopened', v_list.status = 'submitted',
    'content_version', (SELECT l.content_version FROM public.needs_lists l WHERE l.id = p_list_id));
END;
$$;

-- The connector's: only categories and tags in use, one addition to a request in ten
-- minutes (each one emails a client), and the audit row in the same transaction.
CREATE FUNCTION public.mcp_add_request_items(
  p_list_id uuid, p_contact_id uuid, p_email text, p_expected_version integer, p_items jsonb,
  p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_last timestamptz;
  v_out jsonb;
BEGIN
  IF NOT public.mcp_request_keys_active(p_items) THEN
    RETURN jsonb_build_object('status', 'inactive_key');
  END IF;
  SELECT l.items_added_at INTO v_last FROM public.needs_lists l
   WHERE l.id = p_list_id AND l.contact_id = p_contact_id FOR UPDATE;
  IF v_last > now() - interval '10 minutes' THEN
    RETURN jsonb_build_object('status', 'too_soon');
  END IF;
  v_out := public.needs_add_items(p_list_id, p_contact_id, p_email, p_expected_version, p_items);
  IF v_out ->> 'status' = 'added' THEN
    PERFORM public.mcp_request_audit(
      p_actor, 'mcp_add_to_request',
      jsonb_build_object('contact_id', p_contact_id, 'list_id', p_list_id, 'outcome', 'added',
                         'item_count', v_out -> 'added', 'reopened', v_out -> 'reopened'),
      p_ip, p_user_agent);
  END IF;
  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. A request's download page, for the connector: what it holds, never a file or answer
-- ---------------------------------------------------------------------------

CREATE FUNCTION public.mcp_request_package(p_list_id uuid, p_contact_id uuid, p_actor uuid, p_ip text, p_user_agent text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  SELECT jsonb_build_object(
           'status', l.status, 'title', l.title,
           'files', (SELECT count(DISTINCT d.document_id) FROM public.needs_item_documents d
                       JOIN public.needs_items i ON i.id = d.item_id WHERE i.list_id = l.id),
           'encrypted_answers_left_out', (SELECT count(*) FROM public.needs_items i
                                           WHERE i.list_id = l.id AND i.answer_ciphertext IS NOT NULL))
    INTO v_out
    FROM public.needs_lists l
   WHERE l.id = p_list_id AND l.contact_id = p_contact_id;
  IF v_out IS NULL OR v_out ->> 'status' = 'draft' THEN
    RETURN v_out;
  END IF;
  PERFORM public.mcp_request_audit(
    p_actor, 'mcp_download_request_package',
    jsonb_build_object('contact_id', p_contact_id, 'list_id', p_list_id, 'files', v_out -> 'files'),
    p_ip, p_user_agent);
  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges. A function replaced above keeps what it had.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  public.contacts_keep_spouse_email_mark(),
  public.confirm_contact_spouse_email(uuid, text),
  public.needs_recipient(uuid),
  public.needs_recipient_has_login(uuid, text),
  public.needs_recipient_unconfirmed(uuid),
  public.needs_add_items(uuid, uuid, text, integer, jsonb),
  public.mcp_add_request_items(uuid, uuid, text, integer, jsonb, uuid, text, text),
  public.mcp_request_package(uuid, uuid, uuid, text, text),
  public.mcp_create_request(uuid, text, text, jsonb, uuid, text, text, text),
  public.mcp_update_request(uuid, uuid, integer, text, text, jsonb, uuid, text, text, text),
  public.needs_owner_save_draft(uuid, uuid, integer, text, text, boolean, jsonb, text)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.needs_recipient(uuid),
  public.needs_recipient_has_login(uuid, text),
  public.needs_recipient_unconfirmed(uuid),
  public.needs_add_items(uuid, uuid, text, integer, jsonb),
  public.mcp_add_request_items(uuid, uuid, text, integer, jsonb, uuid, text, text),
  public.mcp_request_package(uuid, uuid, uuid, text, text),
  public.mcp_create_request(uuid, text, text, jsonb, uuid, text, text, text),
  public.mcp_update_request(uuid, uuid, integer, text, text, jsonb, uuid, text, text, text)
TO service_role;

-- The owner's builder: the function refuses anyone else first.
GRANT EXECUTE ON FUNCTION public.needs_owner_save_draft(uuid, uuid, integer, text, text, boolean, jsonb, text) TO authenticated;
-- The owner's Confirm address, which refuses anyone else first.
GRANT EXECUTE ON FUNCTION public.confirm_contact_spouse_email(uuid, text) TO authenticated;

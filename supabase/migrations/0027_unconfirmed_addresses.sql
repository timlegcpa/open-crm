-- An address nobody has vouched for, wherever it is used.
--
-- 0019 and 0022 mark a contact's address, or the spouse's, when the AI connector set it.
-- This closes three ways around that mark:
--
--   * A lead form's address was not marked. A stranger could post their own address with a
--     note, and an assistant that read the note could be led to email them another client's
--     details. lead_intake_record now marks it.
--   * The mark lived on the contact, so an address the connector had set lost it when the
--     owner made another the default, and stayed on the contact's list. The mark is now on
--     the list's row too, and stays there.
--   * A portal invitation, which opens everything the contact has, did not ask.
--
-- The owner's e-sign send and resend ask contact_address_vouched too (their handlers).
-- A group email does not: it is the owner's own text and opens nothing.

ALTER TABLE public.contact_emails ADD COLUMN unconfirmed_since timestamptz;

COMMENT ON COLUMN public.contact_emails.unconfirmed_since IS
  'When an AI assistant or a lead form put this address here; null once the owner confirmed it, edited it or made it the default. While set, no portal invitation or envelope goes there.';

-- The owner editing a row, or choosing it as the default, vouches for it. No one else can
-- clear a mark.
CREATE FUNCTION public.contact_emails_keep_mark()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF public.is_owner() THEN
    IF lower(NEW.email) IS DISTINCT FROM lower(OLD.email) OR (NEW.is_default AND NOT OLD.is_default) THEN
      NEW.unconfirmed_since := NULL;
    END IF;
  ELSIF NEW.unconfirmed_since IS NULL THEN
    NEW.unconfirmed_since := OLD.unconfirmed_since;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_contact_emails_keep_mark
  BEFORE UPDATE ON public.contact_emails
  FOR EACH ROW EXECUTE FUNCTION public.contact_emails_keep_mark();

-- The contact's mark, carried to the row of that address: set with it, and cleared when the
-- owner confirms that same address. Named to fire after trg_contacts_sync_to_emails, which
-- writes the row.
CREATE FUNCTION public.sync_contact_marks_to_emails()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.email_unconfirmed_since IS NOT NULL
     OR (TG_OP = 'UPDATE' AND OLD.email_unconfirmed_since IS NOT NULL AND lower(btrim(NEW.email)) = lower(btrim(OLD.email))) THEN
    UPDATE public.contact_emails SET unconfirmed_since = NEW.email_unconfirmed_since
     WHERE contact_id = NEW.id AND kind = 'primary' AND lower(email) = lower(btrim(NEW.email));
  END IF;
  IF NEW.spouse_email_unconfirmed_since IS NOT NULL
     OR (TG_OP = 'UPDATE' AND OLD.spouse_email_unconfirmed_since IS NOT NULL AND lower(btrim(NEW.spouse_email)) = lower(btrim(OLD.spouse_email))) THEN
    UPDATE public.contact_emails SET unconfirmed_since = NEW.spouse_email_unconfirmed_since
     WHERE contact_id = NEW.id AND kind = 'spouse' AND lower(email) = lower(btrim(NEW.spouse_email));
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_contacts_sync_to_marks
  AFTER INSERT OR UPDATE OF email, spouse_email, email_unconfirmed_since, spouse_email_unconfirmed_since ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.sync_contact_marks_to_emails();

-- Whether an address is on a contact's list, as the contact's own or the spouse's, with
-- nothing unconfirmed about it. It asks for the row, not only for no mark: an envelope or an
-- invitation made earlier may hold an address the owner has since corrected or removed, and
-- the mark went with the row.
CREATE FUNCTION public.contact_address_vouched(p_contact_id uuid, p_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(bool_and(e.unconfirmed_since IS NULL), false)
    FROM public.contact_emails e
   WHERE e.contact_id = p_contact_id AND lower(e.email) = lower(btrim(p_email));
$$;

REVOKE ALL ON FUNCTION
  public.contact_emails_keep_mark(),
  public.sync_contact_marks_to_emails(),
  public.contact_address_vouched(uuid, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.contact_address_vouched(uuid, text) TO service_role;

-- As in 0011; the address a form sent is marked.
CREATE OR REPLACE FUNCTION public.lead_intake_record(
  p_external_id text,
  p_first_name text,
  p_last_name text,
  p_email text,
  p_phone text,
  p_business_name text,
  p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_delivery uuid;
  v_contact uuid;
  v_status text := 'matched';
BEGIN
  IF p_email IS NULL OR btrim(p_email) = '' OR p_first_name IS NULL OR btrim(p_first_name) = '' THEN
    RAISE EXCEPTION 'lead_intake_record: first name and email are required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.lead_intake_deliveries (external_id)
  VALUES (p_external_id)
  ON CONFLICT (external_id) DO NOTHING
  RETURNING id INTO v_delivery;
  IF v_delivery IS NULL THEN
    RETURN jsonb_build_object('status', 'replayed');
  END IF;

  SELECT c.id INTO v_contact
    FROM public.contacts c
   WHERE lower(c.email) = lower(p_email)
   ORDER BY c.created_at, c.id
   LIMIT 1;

  IF v_contact IS NULL THEN
    SELECT e.contact_id INTO v_contact
      FROM public.contact_emails e
     WHERE e.kind = 'primary' AND lower(e.email) = lower(p_email)
     ORDER BY e.created_at, e.id
     LIMIT 1;
  END IF;

  IF v_contact IS NULL THEN
    INSERT INTO public.contacts (first_name, last_name, email, phone, business_name, status, source, email_unconfirmed_since)
    VALUES (p_first_name, COALESCE(p_last_name, ''), p_email, p_phone, p_business_name, 'new_lead', 'lead_intake', now())
    ON CONFLICT ((lower(email))) WHERE source = 'lead_intake' DO NOTHING
    RETURNING id INTO v_contact;

    IF v_contact IS NULL THEN
      SELECT c.id INTO v_contact
        FROM public.contacts c
       WHERE c.source = 'lead_intake' AND lower(c.email) = lower(p_email);
    ELSE
      v_status := 'created';
    END IF;
  END IF;

  IF v_contact IS NULL THEN
    RAISE EXCEPTION 'lead_intake_record: no contact for this delivery';
  END IF;

  UPDATE public.lead_intake_deliveries SET contact_id = v_contact WHERE id = v_delivery;

  INSERT INTO public.contact_notes (contact_id, body, kind, source)
  VALUES (v_contact, p_note, 'note', 'lead_intake');

  RETURN jsonb_build_object('status', v_status, 'delivery_id', v_delivery, 'contact_id', v_contact);
END;
$$;

-- As in 0012; an address nobody has vouched for gets no invitation.
CREATE OR REPLACE FUNCTION public.create_portal_invitation(
  p_contact_id uuid,
  p_email text,
  p_token_hash text,
  p_expires_at timestamptz,
  p_invited_by uuid
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM 1 FROM public.contacts c WHERE c.id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contact_not_found';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.contact_emails e
    WHERE e.contact_id = p_contact_id AND lower(e.email) = lower(trim(p_email))
  ) THEN
    RAISE EXCEPTION 'portal_invite_email_not_on_contact';
  END IF;
  IF NOT public.contact_address_vouched(p_contact_id, p_email) THEN
    RAISE EXCEPTION 'portal_invite_address_unconfirmed';
  END IF;
  IF public.portal_invite_throttled(p_contact_id) THEN
    RAISE EXCEPTION 'portal_invite_throttled';
  END IF;

  INSERT INTO public.client_portal_accounts (contact_id, status, role, invited_email, invited_at, invited_by)
  VALUES (
    p_contact_id,
    'invited',
    CASE WHEN EXISTS (
      SELECT 1 FROM public.client_portal_accounts a
      WHERE a.contact_id = p_contact_id AND a.status = 'active'
    ) THEN 'secondary' ELSE 'primary' END,
    trim(p_email),
    now(),
    p_invited_by
  );

  INSERT INTO public.portal_invitations (token_hash, email, contact_id, invited_by, status, expires_at)
  VALUES (p_token_hash, trim(p_email), p_contact_id, p_invited_by, 'pending', p_expires_at)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.reissue_portal_invitation(
  p_account_id uuid,
  p_token_hash text,
  p_expires_at timestamptz,
  p_invited_by uuid
)
RETURNS TABLE (invitation_id uuid, contact_id uuid, email text)
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_contact uuid;
  v_account public.client_portal_accounts;
  v_id uuid;
BEGIN
  SELECT a.contact_id INTO v_contact FROM public.client_portal_accounts a WHERE a.id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal_account_not_found';
  END IF;
  -- Contact first, then the account: the same order create_portal_invitation takes.
  PERFORM 1 FROM public.contacts c WHERE c.id = v_contact FOR UPDATE;
  SELECT * INTO v_account FROM public.client_portal_accounts a WHERE a.id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_account.contact_id IS DISTINCT FROM v_contact THEN
    RAISE EXCEPTION 'portal_account_not_found';
  END IF;
  IF v_account.status NOT IN ('invited', 'deactivated') OR v_account.invited_email IS NULL THEN
    RAISE EXCEPTION 'portal_account_not_reinvitable';
  END IF;
  IF v_account.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'portal_account_has_login';
  END IF;
  IF NOT public.contact_address_vouched(v_contact, v_account.invited_email) THEN
    RAISE EXCEPTION 'portal_invite_address_unconfirmed';
  END IF;
  IF public.portal_invite_throttled(v_contact) THEN
    RAISE EXCEPTION 'portal_invite_throttled';
  END IF;

  UPDATE public.portal_invitations i
     SET status = 'revoked'
   WHERE i.contact_id = v_contact
     AND lower(i.email) = lower(v_account.invited_email)
     AND i.status = 'pending';

  INSERT INTO public.portal_invitations (token_hash, email, contact_id, invited_by, status, expires_at)
  VALUES (p_token_hash, v_account.invited_email, v_contact, p_invited_by, 'pending', p_expires_at)
  RETURNING id INTO v_id;

  UPDATE public.client_portal_accounts a
     SET status = 'invited', invited_at = now(), invited_by = p_invited_by
   WHERE a.id = p_account_id;

  RETURN QUERY SELECT v_id, v_contact, v_account.invited_email;
END;
$$;

-- As in 0012, with the address asked about again when the invitation is accepted.
CREATE OR REPLACE FUNCTION public.link_portal_invitation(p_invitation_id uuid, p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_invite public.portal_invitations;
  v_account uuid;
BEGIN
  -- Locked and re-checked here, in the link's own transaction: a revoke, a reissue or the
  -- expiry that lands between the caller's check and this link must still refuse it.
  SELECT * INTO v_invite FROM public.portal_invitations i WHERE i.id = p_invitation_id FOR UPDATE;
  IF NOT FOUND OR v_invite.status <> 'pending' OR v_invite.expires_at <= now() THEN
    RETURN NULL;
  END IF;
  -- The invitation may be older than the owner's correction, or than the mark.
  IF NOT public.contact_address_vouched(v_invite.contact_id, v_invite.email) THEN
    RETURN NULL;
  END IF;
  UPDATE public.client_portal_accounts a
     SET user_id = p_user_id, status = 'active', activated_at = now()
   WHERE a.id = (
           SELECT c.id FROM public.client_portal_accounts c
           WHERE c.contact_id = v_invite.contact_id
             AND c.status IN ('invited', 'active')
             AND lower(c.invited_email) = lower(v_invite.email)
             AND c.user_id IS NULL
           ORDER BY c.invited_at DESC, c.id
           LIMIT 1)
     AND a.user_id IS NULL
     AND a.delete_claim IS NULL
  RETURNING a.id INTO v_account;
  RETURN v_account;
END;
$$;

-- Leads already here. An address stands when the owner invited it and has not taken that access
-- back. An account alone says less: a request the connector sent could have opened it.
UPDATE public.contacts c SET email_unconfirmed_since = now()
 WHERE c.source = 'lead_intake' AND c.email IS NOT NULL AND c.email_unconfirmed_since IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM public.portal_invitations i
       JOIN public.client_portal_accounts a ON a.contact_id = i.contact_id AND lower(btrim(a.invited_email)) = lower(btrim(i.email))
      WHERE i.contact_id = c.id AND lower(btrim(i.email)) = lower(btrim(c.email)) AND a.status IN ('invited', 'active'));

-- Addresses the connector set before there was a mark, from its audit rows: a refused call has
-- an outcome other than 'updated'. A portal sign-in does not clear these: before the mark, a
-- request to such an address could have created it.
UPDATE public.contacts c SET email_unconfirmed_since = now()
 WHERE c.email_unconfirmed_since IS NULL AND EXISTS (
   SELECT 1 FROM public.audit_logs a
    WHERE a.details ->> 'contact_id' = c.id::text
      AND ((a.action = 'mcp_correct_contact_email' AND NOT a.details ? 'outcome')
        OR (a.action = 'mcp_create_contact' AND a.details -> 'fields' ? 'email')));
UPDATE public.contacts c SET spouse_email_unconfirmed_since = now()
 WHERE c.spouse_email_unconfirmed_since IS NULL AND EXISTS (
   SELECT 1 FROM public.audit_logs a
    WHERE a.details ->> 'contact_id' = c.id::text
      AND a.action = 'mcp_update_contact' AND a.details -> 'fields' ? 'spouse_email'
      AND COALESCE(a.details ->> 'outcome', 'updated') = 'updated');

-- Every address already on a marked contact's list, not only the default: one the connector
-- set may have been replaced since, and nothing says which row was whose.
UPDATE public.contact_emails e
   SET unconfirmed_since = CASE e.kind WHEN 'primary' THEN c.email_unconfirmed_since ELSE c.spouse_email_unconfirmed_since END
  FROM public.contacts c
 WHERE e.contact_id = c.id AND e.unconfirmed_since IS NULL
   AND CASE e.kind WHEN 'primary' THEN c.email_unconfirmed_since ELSE c.spouse_email_unconfirmed_since END IS NOT NULL;

-- An invitation still open to such an address is withdrawn.
UPDATE public.portal_invitations i SET status = 'revoked'
 WHERE i.status = 'pending' AND NOT public.contact_address_vouched(i.contact_id, i.email);

-- Enforce invite-only sign-up in the database.
--
-- Before this, the invite code was only checked by the sign-up web page, so
-- anyone could create an account by calling Supabase Auth directly with the
-- public key. This trigger runs inside Supabase Auth's own INSERT into
-- auth.users, so no sign-up path can skip it.
--
-- * Self-service sign-ups must include a valid, unused invite code in their
--   user metadata (`invite_code`). The code is marked used atomically in the
--   same transaction, so one code = one account, even under concurrent use.
--   The code is then removed from the stored user metadata.
-- * Accounts created by the server for employee invitations are allowed
--   through: the server sets app_metadata.account_source =
--   'employee_invitation', and app_metadata can only be set with the
--   service-role key (never by a browser).
-- * Existing accounts are unaffected (INSERT only).
--
-- If sign-up is rejected, Supabase Auth returns a generic "Database error
-- saving new user"; the sign-up page validates the code first, so real users
-- see the friendly message from /api/validate-invite-code instead.

CREATE OR REPLACE FUNCTION public.enforce_signup_invite_code()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_code text := upper(btrim(coalesce(NEW.raw_user_meta_data ->> 'invite_code', '')));
  v_used uuid;
BEGIN
  IF coalesce(NEW.raw_app_meta_data ->> 'account_source', '') = 'employee_invitation' THEN
    RETURN NEW;
  END IF;

  IF v_code = '' THEN
    RAISE EXCEPTION 'An invite code is required to create an account'
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.invite_codes
     SET used_at = now(),
         used_by_email = NEW.email
   WHERE code = v_code
     AND used_at IS NULL
  RETURNING id INTO v_used;

  IF v_used IS NULL THEN
    RAISE EXCEPTION 'Invalid or already-used invite code'
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.raw_user_meta_data := NEW.raw_user_meta_data - 'invite_code';
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_signup_invite_code() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS enforce_signup_invite_code ON auth.users;
CREATE TRIGGER enforce_signup_invite_code
  BEFORE INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.enforce_signup_invite_code();

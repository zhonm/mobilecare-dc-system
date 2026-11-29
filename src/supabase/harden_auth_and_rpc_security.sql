-- ============================================================================
-- Migration: Comprehensive Cybersecurity, Anti-Takeover & Anti-Spoofing Hardening
-- File: src/supabase/harden_auth_and_rpc_security.sql
-- Safe & Idempotent: Protects all accounts and data against unauthorized access,
-- account takeover, credential brute-forcing, staff directory harvesting, and
-- unauthenticated RPC spoofing.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. PRIVATE SERVER-ONLY VAULT & BRUTE-FORCE RATE-LIMIT LEDGER
--    Inaccessible to `anon` and `authenticated` — readable ONLY by SECURITY DEFINER
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.private_security_secrets (
  secret_key TEXT PRIMARY KEY,
  secret_value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.private_security_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.private_security_secrets FROM PUBLIC, anon, authenticated;

INSERT INTO public.private_security_secrets (secret_key, secret_value)
VALUES ('session_hmac_key_v1', encode(extensions.gen_random_bytes(32), 'hex'))
ON CONFLICT (secret_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.private_login_attempts (
  email TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.private_login_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.private_login_attempts FROM PUBLIC, anon, authenticated;

-- Internal helper: mint an unforgeable HMAC-SHA256 session token bound to email + current password_hash
-- Changing or resetting a user's password immediately invalidates any previously minted token.
CREATE OR REPLACE FUNCTION public.mint_session_token(p_email TEXT, p_password_hash TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_secret TEXT;
BEGIN
  SELECT secret_value INTO v_secret
  FROM public.private_security_secrets
  WHERE secret_key = 'session_hmac_key_v1'
  LIMIT 1;

  IF v_secret IS NULL THEN
    v_secret := encode(extensions.gen_random_bytes(32), 'hex');
    INSERT INTO public.private_security_secrets (secret_key, secret_value)
    VALUES ('session_hmac_key_v1', v_secret)
    ON CONFLICT (secret_key) DO NOTHING;
  END IF;

  RETURN encode(
    extensions.hmac(
      (LOWER(TRIM(COALESCE(p_email, ''))) || ':' || COALESCE(p_password_hash, 'UNSET'))::bytea,
      v_secret::bytea,
      'sha256'
    ),
    'hex'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.mint_session_token(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- Internal helper: verify caller identity via EITHER signed Supabase JWT OR server-minted HMAC token
-- Never trusts a bare `p_admin_email` string without cryptographic proof!
CREATE OR REPLACE FUNCTION public.verify_caller_authority(
  p_claimed_email TEXT,
  p_session_token TEXT DEFAULT NULL
)
RETURNS TABLE(verified BOOLEAN, caller_email TEXT, caller_role TEXT, caller_site_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
AS $$
DECLARE
  v_jwt_email TEXT := LOWER(NULLIF(TRIM(auth.jwt() ->> 'email'), ''));
  v_clean_claimed TEXT := LOWER(NULLIF(TRIM(p_claimed_email), ''));
  v_prof RECORD;
  v_expected_token TEXT;
BEGIN
  -- Path A: Cryptographically verified Supabase Auth JWT
  IF auth.uid() IS NOT NULL AND v_jwt_email IS NOT NULL THEN
    SELECT id, LOWER(email) AS email, role::text AS role_text, site_id, is_active, is_deleted
    INTO v_prof
    FROM public.profiles
    WHERE (id = auth.uid() OR LOWER(email) = v_jwt_email)
      AND is_active = true
      AND is_deleted = false
    LIMIT 1;

    IF v_prof IS NOT NULL THEN
      RETURN QUERY SELECT true, v_prof.email, v_prof.role_text, v_prof.site_id;
      RETURN;
    END IF;
  END IF;

  -- Path B: Server-minted HMAC-SHA256 session token (unforgeable without private_security_secrets)
  IF v_clean_claimed IS NOT NULL AND p_session_token IS NOT NULL AND LENGTH(TRIM(p_session_token)) = 64 THEN
    SELECT id, LOWER(email) AS email, role::text AS role_text, site_id, password_hash
    INTO v_prof
    FROM public.profiles
    WHERE LOWER(email) = v_clean_claimed
      AND is_active = true
      AND is_deleted = false
    LIMIT 1;

    IF v_prof IS NOT NULL THEN
      v_expected_token := public.mint_session_token(v_prof.email, v_prof.password_hash);
      IF v_expected_token = TRIM(p_session_token) THEN
        RETURN QUERY SELECT true, v_prof.email, v_prof.role_text, v_prof.site_id;
        RETURN;
      END IF;
    END IF;
  END IF;

  RETURN QUERY SELECT false, NULL::TEXT, NULL::TEXT, NULL::UUID;
END;
$$;

REVOKE ALL ON FUNCTION public.verify_caller_authority(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 2. BLOCK UNAUTHENTICATED EMPLOYEE DIRECTORY HARVESTING (ZERO 42501 LOG ERRORS)
--    Grant column-level SELECT (excluding password_hash) so PostgREST never logs
--    42501 errors, while RLS returns `[]` (0 rows) to unauthenticated `anon`!
-- ============================================================================
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '4s', true);
  DROP POLICY IF EXISTS "profiles_select_anon" ON public.profiles;
  DROP POLICY IF EXISTS "user_page_permissions_select_anon" ON public.user_page_permissions;

  REVOKE ALL ON public.profiles FROM anon;
  GRANT SELECT (id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted, created_at, updated_at)
    ON public.profiles TO anon;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.profiles TO authenticated;

  REVOKE ALL ON public.user_page_permissions FROM anon;
  GRANT SELECT ON public.user_page_permissions TO anon;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_page_permissions TO authenticated;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Anon RLS tightening note: %', SQLERRM;
END
$$;

-- Verified directory RPC for authenticated sessions (JWT or HMAC session_token)
DROP FUNCTION IF EXISTS public.get_all_active_users();
DROP FUNCTION IF EXISTS public.get_all_active_users(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.get_all_active_users(
  p_caller_email TEXT DEFAULT NULL,
  p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
  v_auth RECORD;
  v_result JSONB;
BEGIN
  SELECT * INTO v_auth FROM public.verify_caller_authority(p_caller_email, p_session_token);
  IF NOT COALESCE(v_auth.verified, false) THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Site Supervisors only receive accounts assigned to their own branch; Admins/Superadmins receive all
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'user_id', p.id,
        'email', p.email,
        'fullName', p.full_name,
        'full_name', p.full_name,
        'role', p.role::text,
        'rolePosition', p.role_position,
        'role_position', p.role_position,
        'siteId', p.site_id,
        'site_id', p.site_id,
        'hasSetPassword', p.has_set_password,
        'has_set_password', p.has_set_password,
        'isActive', p.is_active,
        'is_active', p.is_active,
        'is_deleted', p.is_deleted,
        'created_at', p.created_at,
        'permittedPages', COALESCE(
          (SELECT jsonb_agg(up.page_id) FROM public.user_page_permissions up WHERE up.user_id = p.id),
          '[]'::jsonb
        )
      )
      ORDER BY p.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM public.profiles p
  WHERE p.is_deleted = false
    AND (
      v_auth.caller_role IN ('superadmin', 'admin')
      OR (
        v_auth.caller_role = 'site_supervisor'
        AND v_auth.caller_site_id IS NOT NULL
        AND p.site_id = v_auth.caller_site_id
        AND p.role::text IN ('parts_management', 'site_supervisor')
      )
      OR p.email = v_auth.caller_email
    );

  RETURN COALESCE(v_result, '[]'::jsonb);
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_all_active_users(TEXT, TEXT) TO anon, authenticated;

-- ============================================================================
-- 3. LOCK DOWN `register_or_update_auth_user` (FIXES PRIVILEGE ESCALATION)
--    Only callable via trusted internal bridge flag or verified authenticated caller,
--    and fixes `p_role::user_role` so native Supabase JWT sessions always succeed.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.register_or_update_auth_user(
    p_email TEXT,
    p_password TEXT DEFAULT NULL,
    p_full_name TEXT DEFAULT NULL,
    p_role TEXT DEFAULT 'parts_management',
    p_site_id UUID DEFAULT NULL,
    p_role_position TEXT DEFAULT NULL,
    p_is_active BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_user_id UUID;
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_jwt_email TEXT := LOWER(NULLIF(TRIM(auth.jwt() ->> 'email'), ''));
    v_caller_role TEXT := public.current_user_role();
    v_existing_prof RECORD;
    v_effective_role TEXT;
    v_effective_site UUID;
    v_encrypted_password TEXT;
    v_raw_meta JSONB;
    v_now TIMESTAMPTZ := NOW();
BEGIN
    IF v_clean_email IS NULL OR v_clean_email = '' OR v_clean_email NOT LIKE '%@mobilecareph.com' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Official @mobilecareph.com email address required');
    END IF;

    -- Strict authorization: must be invoked either from an internal verified RPC
    -- (`mdc.allow_auth_bridge = 'on'`) OR by an authenticated admin/self session.
    IF CURRENT_SETTING('mdc.allow_auth_bridge', true) <> 'on' THEN
        IF auth.uid() IS NULL THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Direct unauthenticated auth-bridge calls are blocked');
        END IF;
        IF v_caller_role NOT IN ('superadmin', 'admin') AND v_jwt_email <> v_clean_email THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Cannot modify another user auth identity');
        END IF;
    END IF;

    -- Never allow non-admin self-sync to escalate role or branch; always honor public.profiles
    SELECT id, role::text AS role_text, site_id, full_name, role_position, is_active
    INTO v_existing_prof
    FROM public.profiles
    WHERE LOWER(email) = v_clean_email
    LIMIT 1;

    IF v_existing_prof IS NULL AND CURRENT_SETTING('mdc.allow_auth_bridge', true) <> 'on' AND v_caller_role NOT IN ('superadmin', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Profile does not exist');
    END IF;

    v_effective_role := CASE
        WHEN v_caller_role IN ('superadmin', 'admin') OR CURRENT_SETTING('mdc.allow_auth_bridge', true) = 'on'
        THEN COALESCE(NULLIF(TRIM(p_role), ''), v_existing_prof.role_text, 'parts_management')
        ELSE COALESCE(v_existing_prof.role_text, 'parts_management')
    END;

    v_effective_site := CASE
        WHEN v_caller_role IN ('superadmin', 'admin') OR CURRENT_SETTING('mdc.allow_auth_bridge', true) = 'on'
        THEN COALESCE(p_site_id, v_existing_prof.site_id)
        ELSE v_existing_prof.site_id
    END;

    v_raw_meta := jsonb_build_object(
        'full_name', COALESCE(p_full_name, v_existing_prof.full_name, SPLIT_PART(v_clean_email, '@', 1)),
        'role', v_effective_role,
        'site_id', v_effective_site,
        'role_position', COALESCE(p_role_position, v_existing_prof.role_position)
    );

    SELECT id INTO v_user_id FROM auth.users WHERE LOWER(email) = v_clean_email LIMIT 1;

    IF p_password IS NOT NULL AND LENGTH(p_password) >= 8 THEN
        v_encrypted_password := extensions.crypt(p_password, extensions.gen_salt('bf'));
    END IF;

    IF v_user_id IS NULL THEN
        v_user_id := COALESCE(v_existing_prof.id, gen_random_uuid());

        INSERT INTO auth.users (
            instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
            confirmation_token, recovery_token, email_change_token_new, email_change,
            raw_app_meta_data, raw_user_meta_data, is_super_admin, created_at, updated_at,
            phone_change, phone_change_token, email_change_confirm_status, banned_until,
            reauthentication_token, is_sso_user
        ) VALUES (
            '00000000-0000-0000-0000-000000000000',
            v_user_id,
            'authenticated',
            'authenticated',
            v_clean_email,
            COALESCE(v_encrypted_password, extensions.crypt(encode(extensions.gen_random_bytes(24), 'hex'), extensions.gen_salt('bf'))),
            v_now,
            '', '', '', '',
            '{"provider": "email", "providers": ["email"]}'::jsonb,
            v_raw_meta,
            false,
            v_now,
            v_now,
            '', '', 0,
            CASE WHEN p_is_active = FALSE THEN v_now + INTERVAL '100 years' ELSE NULL END,
            '', false
        );

        INSERT INTO auth.identities (
            id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at
        ) VALUES (
            gen_random_uuid(),
            v_user_id,
            jsonb_build_object('sub', v_user_id::text, 'email', v_clean_email),
            'email',
            v_user_id::text,
            v_now, v_now, v_now
        )
        ON CONFLICT (provider, provider_id) DO UPDATE
        SET identity_data = EXCLUDED.identity_data, updated_at = v_now;
    ELSE
        UPDATE auth.users
        SET encrypted_password = COALESCE(v_encrypted_password, encrypted_password),
            email_confirmed_at = COALESCE(email_confirmed_at, v_now),
            raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || v_raw_meta,
            banned_until = CASE WHEN p_is_active = FALSE THEN v_now + INTERVAL '100 years' ELSE NULL END,
            updated_at = v_now
        WHERE id = v_user_id;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'user_id', v_user_id,
        'email', v_clean_email,
        'role', v_effective_role,
        'site_id', v_effective_site
    );
EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- Grant EXECUTE to anon & authenticated so legacy transition calls return a clean JSON
-- `{"success": false, "error": "Unauthorized"}` instead of throwing Postgres 42501 log errors,
-- while the internal guard above strictly blocks all unauthenticated invocations!
GRANT EXECUTE ON FUNCTION public.register_or_update_auth_user(TEXT, TEXT, TEXT, TEXT, UUID, TEXT, BOOLEAN) TO anon, authenticated;

-- ============================================================================
-- 4. HARDEN `set_initial_user_password` (BLOCKS ACCOUNT TAKEOVER!)
--    Strictly rejects overwriting any account that ALREADY has a password set,
--    and enforces strong password complexity server-side.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.set_initial_user_password(
    p_email TEXT,
    p_password TEXT,
    p_password_hash TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_prof RECORD;
    v_hash TEXT;
    v_token TEXT;
BEGIN
    IF v_clean_email IS NULL OR v_clean_email = '' OR p_password IS NULL OR p_password = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Email and password are required');
    END IF;

    -- Server-side password complexity enforcement (8+ chars, upper, lower, number)
    IF LENGTH(p_password) < 8
       OR p_password !~ '[A-Z]'
       OR p_password !~ '[a-z]'
       OR p_password !~ '[0-9]' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Password must be at least 8 characters and include uppercase, lowercase, and a number.'
        );
    END IF;

    SELECT * INTO v_prof
    FROM public.profiles
    WHERE LOWER(email) = v_clean_email
    LIMIT 1;

    IF v_prof IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account not found');
    END IF;

    IF v_prof.is_active = false OR v_prof.is_deleted = true THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account is deactivated or deleted');
    END IF;

    -- CRITICAL ANTI-TAKEOVER GUARD: Reject if password was already configured!
    IF v_prof.has_set_password = true AND v_prof.password_hash IS NOT NULL AND v_prof.password_hash <> '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Security block: Password is already configured for this account. Contact DC Admin for a password reset.'
        );
    END IF;

    -- Always compute salted SHA-256 server-side (never trust an arbitrary client-supplied hash string)
    v_hash := 'sha256:' || encode(
        extensions.digest(('MDC_SECURE_SALT_2026_PRO:' || p_password || ':MDC_SECURE_SALT_2026_PRO')::bytea, 'sha256'),
        'hex'
    );

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    UPDATE public.profiles
    SET has_set_password = true,
        password_hash = v_hash,
        updated_at = NOW()
    WHERE id = v_prof.id;

    -- Register into native Supabase Auth so subsequent signInWithPassword gets a signed JWT
    BEGIN
        PERFORM set_config('mdc.allow_auth_bridge', 'on', true);
        PERFORM public.register_or_update_auth_user(
            p_email => v_clean_email,
            p_password => p_password,
            p_full_name => v_prof.full_name,
            p_role => v_prof.role::text,
            p_site_id => v_prof.site_id,
            p_role_position => v_prof.role_position,
            p_is_active => true
        );
        PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
    EXCEPTION WHEN OTHERS THEN
        PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
    END;

    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);

    v_token := public.mint_session_token(v_clean_email, v_hash);

    RETURN jsonb_build_object(
        'success', true,
        'exists', true,
        'id', v_prof.id,
        'user_id', v_prof.id,
        'email', v_prof.email,
        'full_name', v_prof.full_name,
        'fullName', v_prof.full_name,
        'role', v_prof.role,
        'site_id', v_prof.site_id,
        'siteId', v_prof.site_id,
        'has_set_password', true,
        'hasSetPassword', true,
        'session_token', v_token
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.set_initial_user_password(TEXT, TEXT, TEXT) TO anon, authenticated;

-- ============================================================================
-- 5. HARDEN `verify_login_credentials` (SERVER-SIDE BRUTE-FORCE LOCKOUT + JWT SYNC)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.verify_login_credentials(
    p_email TEXT,
    p_password TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_prof RECORD;
    v_attempt RECORD;
    v_needs_setup BOOLEAN := false;
    v_is_valid BOOLEAN := false;
    v_expected_hash TEXT;
    v_perms TEXT[];
    v_token TEXT := NULL;
    v_new_fails INTEGER;
    v_lock_until TIMESTAMPTZ;
BEGIN
    IF v_clean_email IS NULL OR v_clean_email = '' OR v_clean_email NOT LIKE '%@mobilecareph.com' THEN
        RETURN jsonb_build_object('success', false, 'exists', false, 'error', 'Official @mobilecareph.com email address required');
    END IF;

    -- Server-side brute-force lockout check (cannot be bypassed via curl or clearing browser storage)
    SELECT * INTO v_attempt
    FROM public.private_login_attempts
    WHERE email = v_clean_email
    LIMIT 1;

    IF v_attempt IS NOT NULL AND v_attempt.locked_until IS NOT NULL AND v_attempt.locked_until > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'exists', true,
            'locked', true,
            'error', 'Too many failed login attempts. Account is temporarily locked for ' ||
                     GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_attempt.locked_until - NOW())) / 60))::int ||
                     ' minute(s) to protect against unauthorized access.'
        );
    END IF;

    SELECT * INTO v_prof
    FROM public.profiles
    WHERE LOWER(email) = v_clean_email
    LIMIT 1;

    IF v_prof IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'exists', false,
            'error', 'User account not found. Please contact DC if there is an issue with login.'
        );
    END IF;

    IF v_prof.is_deleted = true THEN
        RETURN jsonb_build_object(
            'success', false,
            'exists', true,
            'is_deleted', true,
            'error', 'This account has been deleted. Please contact DC if there is an issue with login.'
        );
    END IF;

    IF v_prof.is_active = false THEN
        RETURN jsonb_build_object(
            'success', false,
            'exists', true,
            'is_active', false,
            'error', 'Account is deactivated. Please contact DC if there is an issue with login.'
        );
    END IF;

    IF v_prof.has_set_password = false OR v_prof.password_hash IS NULL OR v_prof.password_hash = '' THEN
        v_needs_setup := true;
    END IF;

    -- Server-side password verification
    IF p_password IS NOT NULL AND p_password <> '' THEN
        IF v_prof.password_hash IS NOT NULL AND v_prof.password_hash <> '' THEN
            v_expected_hash := 'sha256:' || encode(
                extensions.digest(('MDC_SECURE_SALT_2026_PRO:' || p_password || ':MDC_SECURE_SALT_2026_PRO')::bytea, 'sha256'),
                'hex'
            );
            IF v_prof.password_hash = v_expected_hash THEN
                v_is_valid := true;
            ELSIF v_prof.password_hash LIKE '$2%' AND extensions.crypt(p_password, v_prof.password_hash) = v_prof.password_hash THEN
                v_is_valid := true;
            END IF;
        END IF;

        IF v_is_valid THEN
            -- Clear failed attempts on valid authentication
            DELETE FROM public.private_login_attempts WHERE email = v_clean_email;

            -- Mint unforgeable session token & ensure native Supabase Auth identity is synced
            v_token := public.mint_session_token(v_clean_email, v_prof.password_hash);
            BEGIN
                PERFORM set_config('mdc.allow_auth_bridge', 'on', true);
                PERFORM public.register_or_update_auth_user(
                    p_email => v_clean_email,
                    p_password => p_password,
                    p_full_name => v_prof.full_name,
                    p_role => v_prof.role::text,
                    p_site_id => v_prof.site_id,
                    p_role_position => v_prof.role_position,
                    p_is_active => true
                );
                PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
            EXCEPTION WHEN OTHERS THEN
                PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
            END;
        ELSE
            -- Record failed password attempt & enforce progressive lockout after 5 failures
            v_new_fails := CASE
                WHEN v_attempt IS NULL OR v_attempt.last_attempt_at < NOW() - INTERVAL '15 minutes' THEN 1
                ELSE v_attempt.failed_count + 1
            END;
            v_lock_until := CASE
                WHEN v_new_fails >= 5 THEN NOW() + (LEAST(v_new_fails - 4, 6) * INTERVAL '5 minutes')
                ELSE NULL
            END;

            INSERT INTO public.private_login_attempts (email, failed_count, locked_until, last_attempt_at)
            VALUES (v_clean_email, v_new_fails, v_lock_until, NOW())
            ON CONFLICT (email) DO UPDATE
            SET failed_count = EXCLUDED.failed_count,
                locked_until = EXCLUDED.locked_until,
                last_attempt_at = NOW();
        END IF;
    END IF;

    SELECT COALESCE(array_agg(page_id), ARRAY[]::TEXT[]) INTO v_perms
    FROM public.user_page_permissions
    WHERE user_id = v_prof.id;

    RETURN jsonb_build_object(
        'success', true,
        'exists', true,
        'id', v_prof.id,
        'user_id', v_prof.id,
        'email', v_prof.email,
        'full_name', v_prof.full_name,
        'fullName', v_prof.full_name,
        'role', v_prof.role,
        'role_position', v_prof.role_position,
        'rolePosition', v_prof.role_position,
        'site_id', v_prof.site_id,
        'siteId', v_prof.site_id,
        'is_active', v_prof.is_active,
        'isActive', v_prof.is_active,
        'is_deleted', COALESCE(v_prof.is_deleted, false),
        'has_set_password', NOT v_needs_setup,
        'hasSetPassword', NOT v_needs_setup,
        'needs_password_setup', v_needs_setup,
        'is_valid', v_is_valid,
        'session_token', v_token,
        'permitted_pages', v_perms,
        'permittedPages', v_perms
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_login_credentials(TEXT, TEXT) TO anon, authenticated;

-- ============================================================================
-- 6. UPGRADE ALL 4 ADMIN USER RPCs TO REQUIRE CRYPTOGRAPHIC CALLER PROOF
--    Blocks unauthenticated `p_admin_email` spoofing completely!
-- ============================================================================
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('admin_provision_user', 'admin_update_user', 'admin_reset_user_password', 'admin_delete_user')
  LOOP
    EXECUTE format('DROP FUNCTION IF EXISTS %s', r.sig);
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.admin_provision_user(
    p_email TEXT,
    p_full_name TEXT,
    p_role TEXT,
    p_role_position TEXT DEFAULT NULL,
    p_site_id UUID DEFAULT NULL,
    p_permitted_pages TEXT[] DEFAULT NULL,
    p_admin_email TEXT DEFAULT NULL,
    p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_auth RECORD;
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
    v_user_id UUID;
    v_persisted_id UUID;
    v_page TEXT;
BEGIN
    SELECT * INTO v_auth FROM public.verify_caller_authority(p_admin_email, p_session_token);
    IF NOT COALESCE(v_auth.verified, false) THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Session verification required: Please sign out and sign back in once to activate encrypted admin protection.'
        );
    END IF;

    v_is_admin := v_auth.caller_role IN ('superadmin', 'admin');
    v_is_site_sup := v_auth.caller_role = 'site_supervisor';

    IF NOT v_is_admin THEN
        IF NOT (
            v_is_site_sup
            AND LOWER(COALESCE(p_role, '')) = 'parts_management'
            AND v_auth.caller_site_id IS NOT NULL
            AND p_site_id = v_auth.caller_site_id
            AND NOT public.is_central_dc_site(v_auth.caller_site_id)
        ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Unauthorized: Site Supervisors can only provision PMG accounts for their own assigned branch.'
            );
        END IF;
    END IF;

    -- Prevent non-superadmins from creating superadmin/admin accounts
    IF v_auth.caller_role <> 'superadmin' AND LOWER(COALESCE(p_role, '')) IN ('superadmin', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmins can grant Superadmin or Admin roles.');
    END IF;

    IF v_clean_email IS NULL OR v_clean_email = '' OR v_clean_email NOT LIKE '%@mobilecareph.com' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Official @mobilecareph.com email address required');
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    SELECT id INTO v_user_id FROM public.profiles WHERE LOWER(email) = v_clean_email LIMIT 1;

    IF v_user_id IS NULL THEN
        v_user_id := gen_random_uuid();
        INSERT INTO public.profiles (
            id, email, full_name, role, role_position, site_id,
            has_set_password, password_hash, is_active, is_deleted,
            created_at, updated_at
        ) VALUES (
            v_user_id, v_clean_email, TRIM(p_full_name), COALESCE(NULLIF(TRIM(p_role), ''), 'parts_management')::user_role, p_role_position, p_site_id,
            false, NULL, true, false,
            NOW(), NOW()
        )
        RETURNING id INTO v_persisted_id;
    ELSE
        UPDATE public.profiles
        SET full_name = TRIM(p_full_name),
            role = COALESCE(NULLIF(TRIM(p_role), ''), 'parts_management')::user_role,
            role_position = COALESCE(p_role_position, role_position),
            site_id = COALESCE(p_site_id, site_id),
            is_active = true,
            is_deleted = false,
            updated_at = NOW()
        WHERE id = v_user_id
        RETURNING id INTO v_persisted_id;
    END IF;

    IF v_persisted_id IS NULL THEN
        PERFORM set_config('mdc.allow_profile_override', 'off', true);
        PERFORM set_config('app.bypass_profile_integrity', 'off', true);
        RETURN jsonb_build_object('success', false, 'error', 'Profile write was rejected');
    END IF;

    IF p_permitted_pages IS NOT NULL AND array_length(p_permitted_pages, 1) > 0 THEN
        BEGIN
            DELETE FROM public.user_page_permissions WHERE user_id = v_persisted_id;
            FOREACH v_page IN ARRAY p_permitted_pages
            LOOP
                INSERT INTO public.user_page_permissions (user_id, page_id)
                VALUES (v_persisted_id, v_page)
                ON CONFLICT (user_id, page_id) DO NOTHING;
            END LOOP;
        EXCEPTION WHEN foreign_key_violation THEN
            NULL;
        END;
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);

    RETURN jsonb_build_object(
        'success', true,
        'id', v_persisted_id,
        'user_id', v_persisted_id,
        'email', v_clean_email,
        'full_name', TRIM(p_full_name),
        'fullName', TRIM(p_full_name),
        'role', p_role,
        'site_id', p_site_id,
        'siteId', p_site_id,
        'has_set_password', false,
        'hasSetPassword', false
    );
EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);
    RETURN jsonb_build_object('success', false, 'error', SQLERRM);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_provision_user(TEXT, TEXT, TEXT, TEXT, UUID, TEXT[], TEXT, TEXT) TO authenticated, anon;

CREATE OR REPLACE FUNCTION public.admin_update_user(
    p_user_id UUID DEFAULT NULL,
    p_email TEXT DEFAULT NULL,
    p_full_name TEXT DEFAULT NULL,
    p_role TEXT DEFAULT NULL,
    p_role_position TEXT DEFAULT NULL,
    p_site_id UUID DEFAULT NULL,
    p_is_active BOOLEAN DEFAULT true,
    p_permitted_pages TEXT[] DEFAULT NULL,
    p_admin_email TEXT DEFAULT NULL,
    p_caller_email TEXT DEFAULT NULL,
    p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_claimed TEXT := COALESCE(NULLIF(TRIM(p_admin_email), ''), NULLIF(TRIM(p_caller_email), ''));
    v_auth RECORD;
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
    v_target_id UUID := NULL;
    v_persisted_id UUID := NULL;
    v_target_role TEXT := NULL;
    v_target_site_id UUID := NULL;
    v_page TEXT;
BEGIN
    SELECT * INTO v_auth FROM public.verify_caller_authority(v_claimed, p_session_token);
    IF NOT COALESCE(v_auth.verified, false) THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Session verification required: Please sign out and sign back in once to activate encrypted admin protection.'
        );
    END IF;

    v_is_admin := v_auth.caller_role IN ('superadmin', 'admin');
    v_is_site_sup := v_auth.caller_role = 'site_supervisor';

    IF p_user_id IS NOT NULL THEN
        SELECT id, role::text, site_id INTO v_target_id, v_target_role, v_target_site_id
        FROM public.profiles WHERE id = p_user_id LIMIT 1;
    END IF;

    IF v_target_id IS NULL AND v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
        SELECT id, role::text, site_id INTO v_target_id, v_target_role, v_target_site_id
        FROM public.profiles WHERE LOWER(email) = v_clean_email LIMIT 1;
    END IF;

    IF NOT v_is_admin THEN
        IF NOT (
            v_is_site_sup
            AND COALESCE(v_target_role, 'parts_management') = 'parts_management'
            AND LOWER(COALESCE(p_role, 'parts_management')) = 'parts_management'
            AND v_auth.caller_site_id IS NOT NULL
            AND COALESCE(v_target_site_id, p_site_id) = v_auth.caller_site_id
            AND p_site_id = v_auth.caller_site_id
            AND NOT public.is_central_dc_site(v_auth.caller_site_id)
        ) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmin, Admin, or the branch Site Supervisor can update this account');
        END IF;
    END IF;

    IF v_auth.caller_role <> 'superadmin' AND (v_target_role IN ('superadmin', 'admin') OR LOWER(COALESCE(p_role, '')) IN ('superadmin', 'admin')) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmins can modify Superadmin or Admin accounts.');
    END IF;

    IF v_clean_email IS NULL OR v_clean_email = '' OR v_clean_email NOT LIKE '%@mobilecareph.com' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Official @mobilecareph.com email address required');
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    IF v_target_id IS NULL THEN
        v_target_id := COALESCE(p_user_id, gen_random_uuid());
        INSERT INTO public.profiles (
            id, email, full_name, role, role_position, site_id,
            has_set_password, password_hash, is_active, is_deleted,
            created_at, updated_at
        ) VALUES (
            v_target_id, v_clean_email, TRIM(p_full_name), COALESCE(NULLIF(TRIM(p_role), ''), 'parts_management')::user_role, p_role_position, p_site_id,
            false, NULL, COALESCE(p_is_active, true), false,
            NOW(), NOW()
        )
        RETURNING id INTO v_persisted_id;
    ELSE
        UPDATE public.profiles
        SET full_name = TRIM(p_full_name),
            role = COALESCE(NULLIF(TRIM(p_role), '')::user_role, role),
            role_position = COALESCE(p_role_position, role_position),
            site_id = p_site_id,
            is_active = COALESCE(p_is_active, is_active),
            is_deleted = false,
            updated_at = NOW()
        WHERE id = v_target_id
        RETURNING id INTO v_persisted_id;
    END IF;

    IF p_permitted_pages IS NOT NULL AND v_persisted_id IS NOT NULL THEN
        BEGIN
            DELETE FROM public.user_page_permissions WHERE user_id = v_persisted_id;
            FOREACH v_page IN ARRAY p_permitted_pages
            LOOP
                INSERT INTO public.user_page_permissions (user_id, page_id)
                VALUES (v_persisted_id, v_page)
                ON CONFLICT (user_id, page_id) DO NOTHING;
            END LOOP;
        EXCEPTION WHEN foreign_key_violation THEN
            NULL;
        END;
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);

    RETURN jsonb_build_object(
        'success', true,
        'id', v_persisted_id,
        'email', v_clean_email,
        'full_name', TRIM(p_full_name),
        'role', p_role,
        'role_position', p_role_position,
        'site_id', p_site_id,
        'is_active', p_is_active
    );
EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);
    RETURN jsonb_build_object('success', false, 'error', SQLERRM);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_update_user(UUID, TEXT, TEXT, TEXT, TEXT, UUID, BOOLEAN, TEXT[], TEXT, TEXT, TEXT) TO authenticated, anon;

CREATE OR REPLACE FUNCTION public.admin_reset_user_password(
    p_email TEXT,
    p_new_password TEXT DEFAULT NULL,
    p_require_setup BOOLEAN DEFAULT FALSE,
    p_admin_email TEXT DEFAULT NULL,
    p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_auth RECORD;
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
    v_target_id UUID;
    v_target_role TEXT;
    v_target_site_id UUID;
    v_hash TEXT := NULL;
    v_has_set BOOLEAN := false;
    v_new_token TEXT := NULL;
BEGIN
    SELECT * INTO v_auth FROM public.verify_caller_authority(p_admin_email, p_session_token);
    IF NOT COALESCE(v_auth.verified, false) THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Session verification required: Please sign out and sign back in once to activate encrypted admin protection.'
        );
    END IF;

    v_is_admin := v_auth.caller_role IN ('superadmin', 'admin');
    v_is_site_sup := v_auth.caller_role = 'site_supervisor';

    SELECT id, role::text, site_id INTO v_target_id, v_target_role, v_target_site_id
    FROM public.profiles WHERE LOWER(email) = v_clean_email LIMIT 1;

    IF v_target_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'User profile not found');
    END IF;

    IF v_auth.caller_email <> v_clean_email THEN
        IF v_auth.caller_role <> 'superadmin' AND v_target_role IN ('superadmin', 'admin') THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmins can reset Superadmin or Admin passwords.');
        END IF;

        IF NOT v_is_admin THEN
            IF NOT (
                v_is_site_sup
                AND v_target_role = 'parts_management'
                AND v_auth.caller_site_id IS NOT NULL
                AND v_target_site_id = v_auth.caller_site_id
                AND NOT public.is_central_dc_site(v_auth.caller_site_id)
            ) THEN
                RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmin, Admin, or the branch Site Supervisor can reset this password');
            END IF;
        END IF;
    END IF;

    IF p_require_setup = true OR p_new_password IS NULL OR p_new_password = '' THEN
        v_has_set := false;
        v_hash := NULL;
    ELSE
        IF LENGTH(p_new_password) < 8 THEN
            RETURN jsonb_build_object('success', false, 'error', 'Password must be at least 8 characters long.');
        END IF;
        v_has_set := true;
        v_hash := 'sha256:' || encode(
            extensions.digest(('MDC_SECURE_SALT_2026_PRO:' || p_new_password || ':MDC_SECURE_SALT_2026_PRO')::bytea, 'sha256'),
            'hex'
        );
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    UPDATE public.profiles
    SET has_set_password = v_has_set,
        password_hash = v_hash,
        updated_at = NOW()
    WHERE id = v_target_id;

    IF v_has_set AND p_new_password IS NOT NULL THEN
        BEGIN
            PERFORM set_config('mdc.allow_auth_bridge', 'on', true);
            PERFORM public.register_or_update_auth_user(
                p_email => v_clean_email,
                p_password => p_new_password,
                p_role => v_target_role,
                p_site_id => v_target_site_id,
                p_is_active => true
            );
            PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
        EXCEPTION WHEN OTHERS THEN
            PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
        END;
    END IF;

    -- Clear any prior failed login lockouts upon administrative reset
    DELETE FROM public.private_login_attempts WHERE email = v_clean_email;

    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);

    IF v_auth.caller_email = v_clean_email AND v_hash IS NOT NULL THEN
        v_new_token := public.mint_session_token(v_clean_email, v_hash);
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'email', v_clean_email,
        'has_set_password', v_has_set,
        'session_token', v_new_token
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_reset_user_password(TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO authenticated, anon;

CREATE OR REPLACE FUNCTION public.admin_delete_user(
    p_email TEXT,
    p_user_id UUID DEFAULT NULL,
    p_admin_email TEXT DEFAULT NULL,
    p_session_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_target_id UUID := p_user_id;
    v_target_role TEXT;
    v_target_site_id UUID;
    v_auth RECORD;
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
BEGIN
    SELECT * INTO v_auth FROM public.verify_caller_authority(p_admin_email, p_session_token);
    IF NOT COALESCE(v_auth.verified, false) THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Session verification required: Please sign out and sign back in once to activate encrypted admin protection.'
        );
    END IF;

    v_is_admin := v_auth.caller_role IN ('superadmin', 'admin');
    v_is_site_sup := v_auth.caller_role = 'site_supervisor';

    IF v_target_id IS NULL AND v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
        SELECT id INTO v_target_id FROM public.profiles WHERE LOWER(email) = v_clean_email LIMIT 1;
        IF v_target_id IS NULL THEN
            SELECT id INTO v_target_id FROM auth.users WHERE LOWER(email) = v_clean_email LIMIT 1;
        END IF;
    END IF;

    IF v_target_id IS NOT NULL THEN
        SELECT role::text, site_id INTO v_target_role, v_target_site_id
        FROM public.profiles WHERE id = v_target_id LIMIT 1;
    END IF;

    IF v_auth.caller_role <> 'superadmin' AND v_target_role IN ('superadmin', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmins can delete Superadmin or Admin accounts.');
    END IF;

    IF NOT v_is_admin THEN
        IF NOT (
            v_is_site_sup
            AND v_target_role = 'parts_management'
            AND v_auth.caller_site_id IS NOT NULL
            AND v_target_site_id = v_auth.caller_site_id
            AND NOT public.is_central_dc_site(v_auth.caller_site_id)
        ) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmin, Admin, or the branch Site Supervisor can delete this account');
        END IF;
    END IF;

    IF (v_clean_email IS NOT NULL AND v_clean_email = v_auth.caller_email) OR (v_target_id IS NOT NULL AND v_target_id = auth.uid()) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Security Violation: Cannot delete your own authenticated account');
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    IF v_target_id IS NOT NULL THEN
        DELETE FROM public.user_page_permissions WHERE user_id = v_target_id;
        DELETE FROM public.profiles WHERE id = v_target_id;
    END IF;
    IF v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
        DELETE FROM public.user_page_permissions WHERE user_id IN (
            SELECT id FROM public.profiles WHERE LOWER(email) = v_clean_email
        );
        DELETE FROM public.profiles WHERE LOWER(email) = v_clean_email;
    END IF;

    BEGIN
        IF v_target_id IS NOT NULL THEN
            DELETE FROM auth.users WHERE id = v_target_id;
        END IF;
        IF v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
            DELETE FROM auth.users WHERE LOWER(email) = v_clean_email;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;

    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);

    RETURN jsonb_build_object(
        'success', true,
        'deleted_email', v_clean_email,
        'deleted_user_id', v_target_id
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_delete_user(TEXT, UUID, TEXT, TEXT) TO authenticated, anon;

-- 7. Migrate all existing active profiles into `auth.users` so every login acquires a signed JWT
DO $$
DECLARE
  r RECORD;
BEGIN
  PERFORM set_config('mdc.allow_auth_bridge', 'on', true);
  FOR r IN
    SELECT email, full_name, role::text AS role_text, site_id, role_position, is_active
    FROM public.profiles
    WHERE is_deleted = false AND email IS NOT NULL AND email <> ''
  LOOP
    PERFORM public.register_or_update_auth_user(
      r.email, NULL, r.full_name, r.role_text, r.site_id, r.role_position, COALESCE(r.is_active, true)
    );
  END LOOP;
  PERFORM set_config('mdc.allow_auth_bridge', 'off', true);
END
$$;

NOTIFY pgrst, 'reload schema';

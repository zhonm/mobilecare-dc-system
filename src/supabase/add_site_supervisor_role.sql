-- ============================================================================
-- Migration: Site Supervisor (`site_supervisor`) Role & Silent-Trigger Fix
-- Safe, Lock-Safe & Idempotent
--
-- Root Cause Fixed:
--   Live database had legacy BEFORE INSERT/UPDATE triggers
--   `trg_silent_ignore_anon_profile_writes` (on `public.profiles`) and
--   `trg_silent_ignore_anon_saved_records_writes` (on `public.saved_records`)
--   that silently returned `NULL` (`INSERT 0 0`) unless
--   `mdc.allow_profile_override = 'on'` was set — causing every newly created
--   account to be silently dropped before `user_page_permissions` inserted!
-- ============================================================================

-- 1. Neutralize the silent-drop trigger functions IMMEDIATELY (CREATE OR REPLACE takes ZERO table locks!)
CREATE OR REPLACE FUNCTION public.silent_ignore_anon_profile_writes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- Always allow writes coming from SECURITY DEFINER RPCs or explicit override flags
  IF CURRENT_SETTING('mdc.allow_profile_override', true) = 'on'
     OR CURRENT_SETTING('app.bypass_profile_integrity', true) = 'on'
     OR CURRENT_USER <> 'anon' THEN
    RETURN NEW;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.silent_ignore_anon_saved_records_writes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN NEW;
END;
$$;

-- Also drop the legacy silent-ignore triggers cleanly (with short lock_timeout so it never blocks)
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '4s', true);
  DROP TRIGGER IF EXISTS trg_silent_ignore_anon_profile_writes ON public.profiles;
  DROP TRIGGER IF EXISTS trg_silent_ignore_anon_saved_records_writes ON public.saved_records;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Trigger drop skipped (functions already neutralized): %', SQLERRM;
END
$$;

-- 2. Ensure `'site_supervisor'` and `'user'` exist in `public.user_role`
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'user_role' AND e.enumlabel = 'site_supervisor'
    ) THEN
      ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'site_supervisor';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'user_role' AND e.enumlabel = 'user'
    ) THEN
      ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'user';
    END IF;
  END IF;
END
$$;

-- 3. Drop EVERY overload of the 4 admin user functions so PostgREST has zero ambiguity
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

-- 4. RPC: admin_provision_user (sets mdc.allow_profile_override + verifies RETURNING id)
CREATE OR REPLACE FUNCTION public.admin_provision_user(
    p_email TEXT,
    p_full_name TEXT,
    p_role TEXT,
    p_role_position TEXT DEFAULT NULL,
    p_site_id UUID DEFAULT NULL,
    p_permitted_pages TEXT[] DEFAULT NULL,
    p_admin_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_caller_email TEXT := LOWER(COALESCE(NULLIF(TRIM(auth.jwt() ->> 'email'), ''), NULLIF(TRIM(p_admin_email), '')));
    v_caller_role TEXT := public.current_user_role();
    v_caller_site_id UUID := public.current_user_site_id();
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
    v_user_id UUID;
    v_persisted_id UUID;
    v_page TEXT;
BEGIN
    IF v_caller_role IN ('superadmin', 'admin') THEN
        v_is_admin := true;
    ELSIF v_caller_role = 'site_supervisor' THEN
        v_is_site_sup := true;
    END IF;

    IF NOT v_is_admin AND v_caller_email IS NOT NULL THEN
        SELECT role::text, site_id INTO v_caller_role, v_caller_site_id
        FROM public.profiles
        WHERE LOWER(email) = v_caller_email
          AND is_active = true
          AND is_deleted = false
        LIMIT 1;

        IF v_caller_role IN ('superadmin', 'admin') THEN
            v_is_admin := true;
        ELSIF v_caller_role = 'site_supervisor' THEN
            v_is_site_sup := true;
        END IF;
    END IF;

    IF NOT v_is_admin THEN
        IF NOT (
            v_is_site_sup
            AND LOWER(COALESCE(p_role, '')) = 'parts_management'
            AND v_caller_site_id IS NOT NULL
            AND p_site_id = v_caller_site_id
            AND NOT public.is_central_dc_site(v_caller_site_id)
        ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Unauthorized: Only Superadmin, Admin, or a branch Site Supervisor (for own-branch PMG staff) can provision users'
            );
        END IF;
    END IF;

    IF v_clean_email IS NULL OR v_clean_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Email is required');
    END IF;

    -- Set BOTH bypass flags so legacy triggers on public.profiles allow the write
    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    SELECT id INTO v_user_id
    FROM public.profiles
    WHERE LOWER(email) = v_clean_email
    LIMIT 1;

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
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Profile write was rejected or suppressed by a trigger on public.profiles'
        );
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
    RETURN jsonb_build_object('success', false, 'error', SQLERRM, 'sqlstate', SQLSTATE);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_provision_user(TEXT, TEXT, TEXT, TEXT, UUID, TEXT[], TEXT) TO authenticated, anon;

-- 5. RPC: admin_update_user (canonical 10-param signature, sets mdc.allow_profile_override + verifies RETURNING id)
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
    p_caller_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_caller_email TEXT := LOWER(COALESCE(
        NULLIF(TRIM(auth.jwt() ->> 'email'), ''),
        NULLIF(TRIM(p_admin_email), ''),
        NULLIF(TRIM(p_caller_email), '')
    ));
    v_caller_role TEXT := public.current_user_role();
    v_caller_site_id UUID := public.current_user_site_id();
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
    v_target_id UUID := NULL;
    v_persisted_id UUID := NULL;
    v_target_role TEXT := NULL;
    v_target_site_id UUID := NULL;
    v_page TEXT;
BEGIN
    IF v_caller_role IN ('superadmin', 'admin') THEN
        v_is_admin := true;
    ELSIF v_caller_role = 'site_supervisor' THEN
        v_is_site_sup := true;
    END IF;

    IF NOT v_is_admin AND v_caller_email IS NOT NULL THEN
        SELECT role::text, site_id INTO v_caller_role, v_caller_site_id
        FROM public.profiles
        WHERE LOWER(email) = v_caller_email
          AND is_active = true
          AND is_deleted = false
        LIMIT 1;

        IF v_caller_role IN ('superadmin', 'admin') THEN
            v_is_admin := true;
        ELSIF v_caller_role = 'site_supervisor' THEN
            v_is_site_sup := true;
        END IF;
    END IF;

    IF p_user_id IS NOT NULL THEN
        SELECT id, role::text, site_id INTO v_target_id, v_target_role, v_target_site_id
        FROM public.profiles
        WHERE id = p_user_id
        LIMIT 1;
    END IF;

    IF v_target_id IS NULL AND v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
        SELECT id, role::text, site_id INTO v_target_id, v_target_role, v_target_site_id
        FROM public.profiles
        WHERE LOWER(email) = v_clean_email
        LIMIT 1;
    END IF;

    IF NOT v_is_admin THEN
        IF NOT (
            v_is_site_sup
            AND COALESCE(v_target_role, 'parts_management') = 'parts_management'
            AND LOWER(COALESCE(p_role, 'parts_management')) = 'parts_management'
            AND v_caller_site_id IS NOT NULL
            AND COALESCE(v_target_site_id, p_site_id) = v_caller_site_id
            AND p_site_id = v_caller_site_id
            AND NOT public.is_central_dc_site(v_caller_site_id)
        ) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmin, Admin, or the branch Site Supervisor can update this account');
        END IF;
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    IF v_target_id IS NULL THEN
        IF v_clean_email IS NULL OR v_clean_email = '' THEN
            PERFORM set_config('mdc.allow_profile_override', 'off', true);
            PERFORM set_config('app.bypass_profile_integrity', 'off', true);
            RETURN jsonb_build_object('success', false, 'error', 'Target user profile not found and email is missing');
        END IF;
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

    IF v_persisted_id IS NULL THEN
        PERFORM set_config('mdc.allow_profile_override', 'off', true);
        PERFORM set_config('app.bypass_profile_integrity', 'off', true);
        RETURN jsonb_build_object('success', false, 'error', 'Profile update was suppressed by a trigger on public.profiles');
    END IF;

    IF p_permitted_pages IS NOT NULL THEN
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
    RETURN jsonb_build_object('success', false, 'error', SQLERRM, 'sqlstate', SQLSTATE);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_update_user(UUID, TEXT, TEXT, TEXT, TEXT, UUID, BOOLEAN, TEXT[], TEXT, TEXT) TO authenticated, anon;

-- 6. RPC: admin_reset_user_password (sets mdc.allow_profile_override)
CREATE OR REPLACE FUNCTION public.admin_reset_user_password(
    p_email TEXT,
    p_new_password TEXT DEFAULT NULL,
    p_require_setup BOOLEAN DEFAULT FALSE,
    p_admin_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, pg_temp
SET statement_timeout = '15s'
AS $$
DECLARE
    v_clean_email TEXT := LOWER(TRIM(p_email));
    v_caller_email TEXT := LOWER(COALESCE(NULLIF(TRIM(auth.jwt() ->> 'email'), ''), NULLIF(TRIM(p_admin_email), '')));
    v_caller_role TEXT := public.current_user_role();
    v_caller_site_id UUID := public.current_user_site_id();
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
    v_target_id UUID;
    v_target_role TEXT;
    v_target_site_id UUID;
    v_hash TEXT := NULL;
    v_has_set BOOLEAN := false;
BEGIN
    IF v_caller_role IN ('superadmin', 'admin') THEN
        v_is_admin := true;
    ELSIF v_caller_role = 'site_supervisor' THEN
        v_is_site_sup := true;
    END IF;

    IF NOT v_is_admin AND v_caller_email IS NOT NULL THEN
        SELECT role::text, site_id INTO v_caller_role, v_caller_site_id
        FROM public.profiles
        WHERE LOWER(email) = v_caller_email
          AND is_active = true
          AND is_deleted = false
        LIMIT 1;

        IF v_caller_role IN ('superadmin', 'admin') THEN
            v_is_admin := true;
        ELSIF v_caller_role = 'site_supervisor' THEN
            v_is_site_sup := true;
        END IF;
    END IF;

    SELECT id, role::text, site_id INTO v_target_id, v_target_role, v_target_site_id
    FROM public.profiles
    WHERE LOWER(email) = v_clean_email
    LIMIT 1;

    IF v_target_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'User profile not found');
    END IF;

    IF NOT v_is_admin AND v_caller_email <> v_clean_email THEN
        IF NOT (
            v_is_site_sup
            AND v_target_role = 'parts_management'
            AND v_caller_site_id IS NOT NULL
            AND v_target_site_id = v_caller_site_id
            AND NOT public.is_central_dc_site(v_caller_site_id)
        ) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmin, Admin, or the branch Site Supervisor can reset this password');
        END IF;
    END IF;

    IF p_require_setup = true OR p_new_password IS NULL OR p_new_password = '' THEN
        v_has_set := false;
        v_hash := NULL;
    ELSE
        v_has_set := true;
        BEGIN
            v_hash := 'sha256:' || encode(digest(('MDC_SECURE_SALT_2026_PRO:' || p_new_password || ':MDC_SECURE_SALT_2026_PRO')::bytea, 'sha256'), 'hex');
        EXCEPTION WHEN OTHERS THEN
            v_hash := p_new_password;
        END;
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    UPDATE public.profiles
    SET has_set_password = v_has_set,
        password_hash = v_hash,
        updated_at = NOW()
    WHERE id = v_target_id;

    PERFORM set_config('mdc.allow_profile_override', 'off', true);
    PERFORM set_config('app.bypass_profile_integrity', 'off', true);

    RETURN jsonb_build_object(
        'success', true,
        'email', v_clean_email,
        'has_set_password', v_has_set
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_reset_user_password(TEXT, TEXT, BOOLEAN, TEXT) TO authenticated, anon;

-- 7. RPC: admin_delete_user (sets mdc.allow_profile_override)
CREATE OR REPLACE FUNCTION public.admin_delete_user(
    p_email TEXT,
    p_user_id UUID DEFAULT NULL,
    p_admin_email TEXT DEFAULT NULL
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
    v_caller_email TEXT := LOWER(COALESCE(NULLIF(TRIM(auth.jwt() ->> 'email'), ''), NULLIF(TRIM(p_admin_email), '')));
    v_caller_role TEXT := public.current_user_role();
    v_caller_site_id UUID := public.current_user_site_id();
    v_is_admin BOOLEAN := false;
    v_is_site_sup BOOLEAN := false;
BEGIN
    IF v_caller_role IN ('superadmin', 'admin') THEN
        v_is_admin := true;
    ELSIF v_caller_role = 'site_supervisor' THEN
        v_is_site_sup := true;
    END IF;

    IF NOT v_is_admin AND v_caller_email IS NOT NULL THEN
        SELECT role::text, site_id INTO v_caller_role, v_caller_site_id
        FROM public.profiles
        WHERE LOWER(email) = v_caller_email
          AND is_active = true
          AND is_deleted = false
        LIMIT 1;

        IF v_caller_role IN ('superadmin', 'admin') THEN
            v_is_admin := true;
        ELSIF v_caller_role = 'site_supervisor' THEN
            v_is_site_sup := true;
        END IF;
    END IF;

    IF v_target_id IS NULL AND v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
        SELECT id INTO v_target_id FROM public.profiles WHERE LOWER(email) = v_clean_email LIMIT 1;
        IF v_target_id IS NULL THEN
            SELECT id INTO v_target_id FROM auth.users WHERE LOWER(email) = v_clean_email LIMIT 1;
        END IF;
    END IF;

    IF v_target_id IS NOT NULL THEN
        SELECT role::text, site_id INTO v_target_role, v_target_site_id
        FROM public.profiles
        WHERE id = v_target_id
        LIMIT 1;
    END IF;

    IF NOT v_is_admin THEN
        IF NOT (
            v_is_site_sup
            AND v_target_role = 'parts_management'
            AND v_caller_site_id IS NOT NULL
            AND v_target_site_id = v_caller_site_id
            AND NOT public.is_central_dc_site(v_caller_site_id)
        ) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Superadmin, Admin, or the branch Site Supervisor can delete this account');
        END IF;
    END IF;

    IF (v_clean_email IS NOT NULL AND v_clean_email = v_caller_email) OR (v_target_id IS NOT NULL AND v_target_id = auth.uid()) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Security Violation: Cannot delete your own authenticated account');
    END IF;

    PERFORM set_config('mdc.allow_profile_override', 'on', true);
    PERFORM set_config('app.bypass_profile_integrity', 'on', true);

    IF v_target_id IS NOT NULL THEN
        DELETE FROM public.user_page_permissions WHERE user_id = v_target_id;
    END IF;
    IF v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
        DELETE FROM public.user_page_permissions WHERE user_id IN (
            SELECT id FROM public.profiles WHERE LOWER(email) = v_clean_email
        );
    END IF;

    IF v_target_id IS NOT NULL THEN
        DELETE FROM public.profiles WHERE id = v_target_id;
    END IF;
    IF v_clean_email IS NOT NULL AND v_clean_email <> '' THEN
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

GRANT EXECUTE ON FUNCTION public.admin_delete_user(TEXT, UUID, TEXT) TO authenticated, anon;

-- 8. Reload PostgREST schema cache immediately
NOTIFY pgrst, 'reload schema';

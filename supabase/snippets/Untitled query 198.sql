
-- ============================================================================
-- CTS (Convert to Stock) Governance, Indexed Metadata Columns & DC-Transfer Lock
-- ============================================================================
-- 1. Promotes CTS metadata fields to dedicated columns on public.inventory_units
--    so concurrent branch edits and server-side queries do not depend solely on
--    a single JSON document.
-- 2. Enforces strict server-side DC-transfer & cross-site edit locking for
--    parts_management and site_supervisor roles via a BEFORE UPDATE/DELETE trigger.
-- 3. Ensures master_cts_stock_registry is readable by PMG/Site Supervisor accounts
--    while keeping Central DC / Superadmin in full control.
-- ============================================================================

BEGIN;

-- 1. Dedicated CTS Metadata Columns on public.inventory_units (idempotent)
ALTER TABLE public.inventory_units
  ADD COLUMN IF NOT EXISTS is_cts BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS cts_origin_site TEXT,
  ADD COLUMN IF NOT EXISTS cts_stock_type TEXT,
  ADD COLUMN IF NOT EXISTS cts_repair_id TEXT,
  ADD COLUMN IF NOT EXISTS cts_co_number TEXT,
  ADD COLUMN IF NOT EXISTS cts_ar_number TEXT,
  ADD COLUMN IF NOT EXISTS cts_model TEXT,
  ADD COLUMN IF NOT EXISTS cts_part_description TEXT,
  ADD COLUMN IF NOT EXISTS cts_remarks TEXT,
  ADD COLUMN IF NOT EXISTS cts_submitted_to_dc_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cts_submitted_by TEXT;

-- Partial index for fast all-site CTS monitoring queries
CREATE INDEX IF NOT EXISTS idx_inventory_units_cts_site_status
  ON public.inventory_units (current_site_id, status)
  WHERE is_cts = true;

-- 2. Helper: identify whether an inventory_units row is a CTS record
CREATE OR REPLACE FUNCTION public.is_cts_inventory_row(
  p_is_cts BOOLEAN,
  p_cts_origin_site TEXT,
  p_cts_stock_type TEXT,
  p_cts_repair_id TEXT,
  p_cts_co_number TEXT,
  p_cts_ar_number TEXT,
  p_notes TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    COALESCE(p_is_cts, false)
    OR NULLIF(TRIM(COALESCE(p_cts_origin_site, '')), '') IS NOT NULL
    OR NULLIF(TRIM(COALESCE(p_cts_stock_type, '')), '') IS NOT NULL
    OR NULLIF(TRIM(COALESCE(p_cts_repair_id, '')), '') IS NOT NULL
    OR NULLIF(TRIM(COALESCE(p_cts_co_number, '')), '') IS NOT NULL
    OR NULLIF(TRIM(COALESCE(p_cts_ar_number, '')), '') IS NOT NULL
    OR UPPER(COALESCE(p_notes, '')) ~ '\mCTS\M'
    OR UPPER(COALESCE(p_notes, '')) LIKE '%CONVERT TO STOCK%';
$$;

-- 3. Server-Side Trigger: Enforce CTS Ownership & DC-Transfer Lock
CREATE OR REPLACE FUNCTION public.enforce_cts_dc_transfer_lock()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT := LOWER(COALESCE(public.current_user_role(), ''));
  v_user_site_id UUID := public.current_user_site_id();
  v_is_cts BOOLEAN;
  v_old_status TEXT := LOWER(COALESCE(OLD.status::TEXT, ''));
  v_new_status TEXT;
BEGIN
  -- Service role / postgres / Superadmin / Admin always retain full control
  IF current_user IN ('postgres', 'service_role', 'supabase_admin')
     OR v_role IN ('superadmin', 'admin', '') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  v_is_cts := public.is_cts_inventory_row(
    OLD.is_cts,
    OLD.cts_origin_site,
    OLD.cts_stock_type,
    OLD.cts_repair_id,
    OLD.cts_co_number,
    OLD.cts_ar_number,
    OLD.notes
  );

  -- Only govern CTS rows for branch-scoped PMG / Site Supervisor accounts
  IF NOT v_is_cts OR v_role NOT IN ('parts_management', 'site_supervisor') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  -- Branch users cannot permanently delete CTS records
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CTS delete denied: only DC/Superadmin may delete CTS stock records.'
      USING ERRCODE = '42501';
  END IF;

  -- Rule A: Once transferred/confirmed at Central DC or in a locked transfer status, strictly view-only.
  -- Note: 'on_hold' CTS rows are pending DC receipt and still belong to their cts_origin_site.
  IF (v_old_status <> 'on_hold' AND public.is_central_dc_site(OLD.current_site_id))
     OR v_old_status IN ('packed', 'shipped', 'in_transit', 'received_confirmed', 'delivered', 'allocated', 'used', 'confirmed') THEN
    RAISE EXCEPTION 'CTS record is locked under Central DC control and is view-only for branch accounts.'
      USING ERRCODE = '42501';
  END IF;

  -- Rule B: Branch users may only edit CTS records belonging to their own assigned site
  IF v_old_status = 'on_hold' AND NULLIF(TRIM(COALESCE(OLD.cts_origin_site, '')), '') IS NOT NULL THEN
    IF v_user_site_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.sites s
      WHERE s.id = v_user_site_id
        AND (
          UPPER(TRIM(s.code)) = UPPER(TRIM(OLD.cts_origin_site))
          OR UPPER(TRIM(s.name)) = UPPER(TRIM(OLD.cts_origin_site))
          OR UPPER(TRIM(OLD.cts_origin_site)) LIKE UPPER(TRIM(s.code)) || ' %'
          OR UPPER(TRIM(OLD.cts_origin_site)) LIKE '%' || UPPER(TRIM(s.name)) || '%'
        )
    ) THEN
      RAISE EXCEPTION 'CTS on_hold record belongs to another origin site and is view-only.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_user_site_id IS NULL OR OLD.current_site_id IS DISTINCT FROM v_user_site_id THEN
    RAISE EXCEPTION 'CTS record belongs to another site and is view-only.'
      USING ERRCODE = '42501';
  END IF;

  -- Rule C: Branch users cannot reassign a CTS row to another branch or forge DC receipt
  v_new_status := LOWER(COALESCE(NEW.status::TEXT, ''));
  IF NEW.current_site_id IS DISTINCT FROM OLD.current_site_id THEN
    RAISE EXCEPTION 'Branch accounts cannot reassign CTS site ownership directly.'
      USING ERRCODE = '42501';
  END IF;

  IF v_new_status IN ('received_confirmed', 'delivered', 'allocated') THEN
    RAISE EXCEPTION 'Only DC/Superadmin can mark CTS stock as received or allocated at Central DC.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_cts_dc_transfer_lock ON public.inventory_units;
CREATE TRIGGER trg_enforce_cts_dc_transfer_lock
  BEFORE UPDATE OR DELETE ON public.inventory_units
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_cts_dc_transfer_lock();

-- 4. Ensure PMG & Site Supervisor can read master_cts_stock_registry in saved_records
--    (Non-destructive additive policy; keeps existing DC/Superadmin full-access policies intact)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'saved_records'
      AND policyname = 'pmg_read_cts_stock_registry'
  ) THEN
    CREATE POLICY pmg_read_cts_stock_registry
      ON public.saved_records
      FOR SELECT
      TO authenticated
      USING (
        id = 'master_cts_stock_registry'
        AND public.current_user_role() IN ('parts_management', 'site_supervisor', 'admin', 'superadmin')
      );
  END IF;
END $$;

COMMIT;


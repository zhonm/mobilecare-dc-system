-- ==============================================================================
-- MDC SYSTEM 2: Neon Postgres InitPlan RLS Performance Fix
--
-- ROOT CAUSE IDENTIFIED BY HEALTH SCAN:
--   public.profiles recorded 3,270,868 sequential scans in 1 hour because
--   RLS policies on inventory_units, shipments, and saved_records called
--   current_user_role() and current_user_site_id() without (SELECT ...)
--   InitPlan wrapping, causing Postgres to re-query public.profiles once per
--   scanned row (77,000+ times per sync) and burn unnecessary Neon CU-hrs.
--
-- FIX:
--   Wrap all auth/role/site helper calls in (SELECT ...) so Postgres evaluates
--   them ONCE per query (InitPlan) instead of once per row.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.inventory_units (25,720+ rows)
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS inventory_units_select ON public.inventory_units;
DROP POLICY IF EXISTS inventory_units_update ON public.inventory_units;
DROP POLICY IF EXISTS inventory_units_delete_admin_only ON public.inventory_units;

CREATE POLICY inventory_units_select ON public.inventory_units
  FOR SELECT TO anonymous, authenticated
  USING (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner', 'warehouse_staff', 'logistics_staff', 'anon')
    OR (
      (SELECT public.current_user_role()) IN ('parts_management', 'site_supervisor')
      AND NOT COALESCE(current_site_id = ANY (ARRAY(SELECT id FROM public.sites WHERE is_dc = true)), false)
    )
  );

CREATE POLICY inventory_units_update ON public.inventory_units
  FOR UPDATE TO anonymous, authenticated
  USING (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner', 'warehouse_staff', 'anon')
    OR (
      (SELECT public.current_user_role()) IN ('parts_management', 'site_supervisor')
      AND current_site_id = (SELECT public.current_user_site_id())
      AND NOT COALESCE(current_site_id = ANY (ARRAY(SELECT id FROM public.sites WHERE is_dc = true)), false)
    )
  )
  WITH CHECK (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner', 'warehouse_staff', 'anon')
    OR (
      (SELECT public.current_user_role()) IN ('parts_management', 'site_supervisor')
      AND current_site_id = (SELECT public.current_user_site_id())
      AND NOT COALESCE(current_site_id = ANY (ARRAY(SELECT id FROM public.sites WHERE is_dc = true)), false)
    )
  );

CREATE POLICY inventory_units_delete_admin_only ON public.inventory_units
  FOR DELETE TO authenticated
  USING ((SELECT public.current_user_role()) IN ('superadmin', 'admin'));

-- ------------------------------------------------------------------------------
-- 2. public.shipments
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS shipments_policy ON public.shipments;

CREATE POLICY shipments_policy ON public.shipments
  FOR ALL TO anonymous, authenticated
  USING (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner', 'warehouse_staff', 'logistics_staff', 'management_viewer', 'anon')
    OR (
      (SELECT public.current_user_role()) IN ('parts_management', 'site_supervisor')
      AND site_id = (SELECT public.current_user_site_id())
    )
  )
  WITH CHECK (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner', 'warehouse_staff', 'logistics_staff', 'anon')
    OR (
      (SELECT public.current_user_role()) IN ('parts_management', 'site_supervisor')
      AND site_id = (SELECT public.current_user_site_id())
    )
  );

-- ------------------------------------------------------------------------------
-- 3. public.saved_records
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS saved_records_select_scoped ON public.saved_records;
DROP POLICY IF EXISTS saved_records_manage_admin ON public.saved_records;

CREATE POLICY saved_records_select_scoped ON public.saved_records
  FOR SELECT TO authenticated
  USING (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner')
    OR (
      (SELECT public.current_user_role()) IN ('parts_management', 'site_supervisor')
      AND (
        id = ANY (ARRAY[
          'master_supervisor_settings_registry',
          'master_auto_logout_settings_registry',
          'master_users_registry',
          'deleted_shipment_ids_registry',
          'deleted_intake_ids_registry',
          'deleted_unit_serials_registry',
          'master_branch_inventory_registry',
          'cleared_sites_registry'
        ])
        OR record_type = ANY (ARRAY['intake_record', 'intake_batch', 'shipment', 'deletion_registry', 'branch_inventory'])
      )
    )
  );

CREATE POLICY saved_records_manage_admin ON public.saved_records
  FOR ALL TO anonymous, authenticated
  USING (
    (SELECT public.current_user_role()) IN ('superadmin', 'admin', 'planner')
    OR id = ANY (ARRAY[
      'master_supervisor_settings_registry',
      'master_auto_logout_settings_registry',
      'deleted_unit_serials_registry',
      'deleted_intake_ids_registry',
      'deleted_shipment_ids_registry',
      'live_master_dc_inventory',
      'master_dc_intakes_registry',
      'master_shipments_registry',
      'master_branch_inventory_registry',
      'cleared_sites_registry'
    ])
    OR record_type = ANY (ARRAY['intake_record', 'intake_batch', 'shipment', 'deletion_registry', 'branch_inventory'])
  );

-- ------------------------------------------------------------------------------
-- 4. Refresh statistics & PostgREST cache
-- ------------------------------------------------------------------------------
ANALYZE public.inventory_units;
ANALYZE public.shipments;
ANALYZE public.saved_records;
ANALYZE public.profiles;

NOTIFY pgrst, 'reload schema';

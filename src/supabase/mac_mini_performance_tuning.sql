-- ============================================================================
-- MOBILECARE DC SYSTEM — DEDICATED MAC MINI POSTGRES 17 PERFORMANCE TUNING
-- ============================================================================
-- Target Hardware: Mac Mini (Colima 6 CPU / 6 GB RAM, NVMe SSD, Postgres 17)
-- Safe & Idempotent: Can be re-run safely anytime.
--
-- How to apply on the Mac Mini:
--   docker exec -i supabase_db_mdc-system2 psql -U postgres -d postgres < src/supabase/mac_mini_performance_tuning.sql
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. COVERING & PARTIAL INDEXES FOR HOT SYNC / REALTIME / BRANCH QUERIES
-- ----------------------------------------------------------------------------

-- 1a. Unfiltered inventory freshness probe (ORDER BY updated_at DESC LIMIT 1)
CREATE INDEX IF NOT EXISTS idx_inventory_units_updated_at_desc
  ON public.inventory_units (updated_at DESC NULLS LAST);

-- 1b. Active (non-used, non-deleted) inventory pagination (ORDER BY id ASC)
CREATE INDEX IF NOT EXISTS idx_inventory_units_active_id
  ON public.inventory_units (id ASC)
  WHERE (is_deleted IS NULL OR is_deleted = FALSE) AND status <> 'used';

-- 1c. Post-snapshot 'used' serials delta query (status = 'used' AND updated_at >= X)
CREATE INDEX IF NOT EXISTS idx_inventory_units_used_updated_at_desc
  ON public.inventory_units (updated_at DESC NULLS LAST)
  WHERE status = 'used' AND (is_deleted IS NULL OR is_deleted = FALSE);

-- 1d. Branch-scoped active stock & CTS lookups
CREATE INDEX IF NOT EXISTS idx_inventory_units_site_status_active
  ON public.inventory_units (current_site_id, status)
  WHERE (is_deleted IS NULL OR is_deleted = FALSE);

-- 1e. Shipments & branch incoming dispatch lookups
CREATE INDEX IF NOT EXISTS idx_shipments_created_at_desc
  ON public.shipments (created_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_shipments_site_created_at_desc
  ON public.shipments (site_id, created_at DESC NULLS LAST);

-- 1f. Parts requests (PMG & DC queues)
CREATE INDEX IF NOT EXISTS idx_parts_requests_site_created_at_desc
  ON public.parts_requests (site_id, created_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_parts_requests_status_created_at_desc
  ON public.parts_requests (status, created_at DESC NULLS LAST);

-- 1g. saved_records freshness probes & record_type lookups
CREATE INDEX IF NOT EXISTS idx_saved_records_updated_at_desc
  ON public.saved_records (updated_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_saved_records_type_updated_at_desc
  ON public.saved_records (record_type, updated_at DESC NULLS LAST);

-- 1h. Parts catalog sorted pagination
CREATE INDEX IF NOT EXISTS idx_parts_part_number_asc
  ON public.parts (part_number ASC);

-- ----------------------------------------------------------------------------
-- 2. ROLE-LEVEL STATEMENT TIMEOUTS (Eliminate Free-Tier 8s Timeout Errors)
-- ----------------------------------------------------------------------------
-- Large multi-MB JSONB upserts (Fixably snapshot, Used Parts registry) and
-- bulk barcode intake batches need generous headroom on dedicated hardware.
ALTER ROLE authenticated SET statement_timeout = '60s';
ALTER ROLE anon SET statement_timeout = '30s';
ALTER ROLE service_role SET statement_timeout = '120s';

-- ----------------------------------------------------------------------------
-- 3. POSTGRES 17 HARDWARE TUNING (Mac Mini NVMe SSD + 6 GB Colima RAM)
-- ----------------------------------------------------------------------------
-- Uses ALTER DATABASE + per-table autovacuum storage parameters so this script
-- runs cleanly in BOTH Supabase Studio SQL Editor (transactional) and psql.
ALTER DATABASE postgres SET effective_cache_size = '3GB';
ALTER DATABASE postgres SET work_mem = '32MB';
ALTER DATABASE postgres SET maintenance_work_mem = '256MB';
ALTER DATABASE postgres SET random_page_cost = '1.1';
ALTER DATABASE postgres SET effective_io_concurrency = '200';

-- Aggressive autovacuum on high-churn tables to keep JSONB TOAST & indexes lean
ALTER TABLE public.inventory_units SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE public.saved_records SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE public.shipments SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE public.parts_requests SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

-- ----------------------------------------------------------------------------
-- 4. REFRESH PLANNER STATISTICS ON ALL HOT TABLES
-- ----------------------------------------------------------------------------
ANALYZE public.inventory_units;
ANALYZE public.parts;
ANALYZE public.shipments;
ANALYZE public.parts_requests;
ANALYZE public.saved_records;
ANALYZE public.sites;

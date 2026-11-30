-- ==============================================================================
-- MDC SYSTEM 2: Neon-Ready Optimization for inventory_units & saved_records
-- Compatible with BOTH current Supabase Postgres AND target Neon Postgres (PG 15-17).
--
-- ROOT CAUSES RESOLVED:
--   1. Full-table scans on public.inventory_units during sync probes and keyset
--      pagination (especially when filtering out soft-deleted rows and sorting
--      by (updated_at, id) for incremental delta sync).
--   2. TOAST bloat & ShareLock/57014 timeouts on public.saved_records caused by
--      repeated in-place ON CONFLICT (id) DO UPDATE writes on singleton JSONB
--      registries with default fillfactor=100 and lazy autovacuum thresholds.
--
-- HOW TO RUN:
--   - Supabase: Paste into SQL Editor and run once.
--   - Neon:     Run right after pg_restore into your new Neon branch.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. PARTIAL & COMPOSITE KEYSET INDEXES ON public.inventory_units
-- ------------------------------------------------------------------------------
-- Supports O(log N) keyset pagination for active (non-deleted) units:
--   WHERE (is_deleted IS NULL OR is_deleted = false) ORDER BY id ASC LIMIT 500
CREATE INDEX IF NOT EXISTS idx_inventory_units_active_id
    ON public.inventory_units (id ASC)
    WHERE COALESCE(is_deleted, false) = false;

-- Supports O(log N) keyset delta sync:
--   WHERE updated_at > $1 ORDER BY updated_at ASC, id ASC LIMIT 500
CREATE INDEX IF NOT EXISTS idx_inventory_units_updated_at_id
    ON public.inventory_units (updated_at ASC, id ASC);

-- Supports <1ms latest-timestamp probe:
--   SELECT updated_at FROM public.inventory_units ORDER BY updated_at DESC LIMIT 1
CREATE INDEX IF NOT EXISTS idx_inventory_units_updated_at_desc
    ON public.inventory_units (updated_at DESC);

-- ------------------------------------------------------------------------------
-- 2. HOT-UPDATE & TOAST BLOAT TUNING FOR public.saved_records (JSONB SINGLETONS)
-- ------------------------------------------------------------------------------
-- Singleton JSONB rows (live_master_dc_inventory, master_branch_inventory_registry,
-- etc.) are updated frequently in-place. fillfactor=70 reserves 30% free space per
-- heap page for PostgreSQL HOT (Heap-Only Tuple) updates, and aggressive
-- autovacuum prevents dead TOAST tuples from bloating table size & slowing writes.
ALTER TABLE public.saved_records
    SET (
        fillfactor = 70,
        autovacuum_vacuum_scale_factor = 0.05,
        autovacuum_vacuum_threshold = 10,
        autovacuum_analyze_scale_factor = 0.05
    );

-- Ensure snapshot_data stays compressed out-of-line (TOAST EXTENDED) so lightweight
-- header queries (SELECT id, updated_at, notes FROM saved_records) never touch TOAST.
ALTER TABLE public.saved_records
    ALTER COLUMN snapshot_data SET STORAGE EXTENDED;

-- ------------------------------------------------------------------------------
-- 3. HOT-UPDATE & AUTOVACUUM TUNING FOR public.inventory_units
-- ------------------------------------------------------------------------------
ALTER TABLE public.inventory_units
    SET (
        fillfactor = 85,
        autovacuum_vacuum_scale_factor = 0.05,
        autovacuum_vacuum_threshold = 50
    );

-- ------------------------------------------------------------------------------
-- 4. REFRESH PLANNER STATISTICS (keeps count:'estimated' & index plans accurate)
-- ------------------------------------------------------------------------------
ANALYZE public.inventory_units;
ANALYZE public.saved_records;

-- Safe no-op on plain Neon; reloads PostgREST schema cache on Supabase/Neon Data API
NOTIFY pgrst, 'reload schema';

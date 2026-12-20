import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('===================================================================');
console.log('TEST SUITE: Dedicated Mac Mini Performance & Reliability Upgrades');
console.log('===================================================================\n');

const syncCode = fs.readFileSync(path.join(__dirname, '../context/useCloudSync.js'), 'utf8');
const queueCode = fs.readFileSync(path.join(__dirname, '../utils/savedRecordsQueue.js'), 'utf8');
const clientCode = fs.readFileSync(path.join(__dirname, '../supabase/client.js'), 'utf8');
const configToml = fs.readFileSync(path.join(__dirname, '../../supabase/config.toml'), 'utf8');
const tuningSql = fs.readFileSync(path.join(__dirname, '../supabase/mac_mini_performance_tuning.sql'), 'utf8');

// 1. Parallel pagination waves tuned for Mac Mini + Cloudflare Tunnel
assert.ok(syncCode.includes('const PARALLEL_INV_PAGES = 4;'), 'inventory_units should fetch 4 pages in parallel per wave');
assert.ok(syncCode.includes('const PARALLEL_PART_PAGES = 5;'), 'parts catalog should fetch 5 pages in parallel per wave');
console.log('  ✓ PASS: Parallel inventory (4-way) and parts catalog (5-way) waves configured');

// 2. Realtime WebSocket reconnect catch-up sync
assert.ok(syncCode.includes('let hadRealtimeDisconnect = false;'), 'Realtime channel must track disconnect state');
assert.ok(syncCode.includes("reason: 'Realtime WebSocket reconnected catch-up'"), 'Realtime reconnect must trigger catch-up sync');
console.log('  ✓ PASS: Realtime WebSocket reconnect automatically triggers catch-up sync');

// 3. Responsive disconnected fallback TTLs (while preserving Realtime-active skip)
assert.ok(syncCode.includes('if (realtimeConnected) return;'), 'Tab visit still skips polling when Realtime is active');
assert.ok(syncCode.includes('if (now - lastRefreshTimeRef.current >= 60000)'), 'Disconnected fallback TTL tightened to 60s');
assert.ok(syncCode.includes('const intervalMs = 120000;'), 'Disconnected safety heartbeat tightened to 2 mins');
console.log('  ✓ PASS: Disconnected fallback TTL (60s) and heartbeat (120s) tightened without polling when Realtime is connected');

// 4. savedRecordsQueue timeouts & debounce for multi-MB JSONB snapshots
assert.ok(queueCode.includes('const DEFAULT_DEBOUNCE_MS = 600;'), 'Default queue debounce tightened to 600ms');
assert.ok(queueCode.includes('const HEAVY_SINGLETON_MIN_DEBOUNCE_MS = 1500;'), 'Heavy singleton debounce tightened to 1500ms');
assert.ok(queueCode.includes("'master_fixably_inventory_snapshot'"), 'Fixably inventory snapshot included in HEAVY_SINGLETON_IDS');
assert.ok(queueCode.includes('const UPSERT_TIMEOUT_MS = 25000;'), 'Default upsert timeout raised to 25s');
assert.ok(queueCode.includes('const HEAVY_UPSERT_TIMEOUT_MS = 45000;'), 'Heavy singleton upsert timeout raised to 45s');
console.log('  ✓ PASS: savedRecordsQueue debounce and tiered timeouts (25s / 45s) configured');

// 5. Supabase client Realtime throughput
assert.ok(clientCode.includes('eventsPerSecond: 20'), 'Supabase client Realtime eventsPerSecond tuned to 20');
console.log('  ✓ PASS: Supabase client Realtime eventsPerSecond tuned to 20');

// 6. PostgREST max_rows ceiling raised for dedicated Mac Mini
assert.ok(configToml.includes('max_rows = 5000'), 'supabase/config.toml max_rows raised to 5000');
console.log('  ✓ PASS: supabase/config.toml max_rows raised to 5000');

// 7. Mac Mini Postgres 17 tuning migration completeness
assert.ok(tuningSql.includes('idx_inventory_units_updated_at_desc'), 'Missing inventory_units updated_at DESC index');
assert.ok(tuningSql.includes('idx_inventory_units_active_id'), 'Missing active inventory_units partial index');
assert.ok(tuningSql.includes('idx_inventory_units_used_updated_at_desc'), 'Missing used inventory_units partial index');
assert.ok(tuningSql.includes('idx_inventory_units_site_status_active'), 'Missing branch site_id+status partial index');
assert.ok(tuningSql.includes("ALTER ROLE authenticated SET statement_timeout = '60s';"), 'Missing authenticated statement_timeout');
assert.ok(tuningSql.includes("ALTER DATABASE postgres SET random_page_cost = '1.1';"), 'Missing NVMe SSD random_page_cost tuning');
assert.ok(!tuningSql.includes('ALTER SYSTEM'), 'Must avoid ALTER SYSTEM so script runs cleanly in Supabase Studio SQL Editor');
assert.ok(tuningSql.includes('autovacuum_vacuum_scale_factor = 0.05'), 'Missing per-table autovacuum tuning');
assert.ok(tuningSql.includes('ANALYZE public.inventory_units;'), 'Missing ANALYZE on inventory_units');
console.log('  ✓ PASS: Mac Mini Postgres 17 SQL tuning migration includes all indexes, timeouts, NVMe tuning, and ANALYZE');

console.log('\n===================================================================');
console.log('ALL MAC MINI PERFORMANCE & RELIABILITY UPGRADE TESTS PASSED');
console.log('===================================================================\n');

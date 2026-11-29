import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { expandInventoryUnit, filterAvailableDcInStockUnits } from '../utils/appContextHelpers.js';

console.log('========================================================================');
console.log('TEST SUITE: Super Admin Sync Speed & DC Stock Zero-Loss Safeguards');
console.log('========================================================================\n');

const cloudSyncCode = fs.readFileSync(path.resolve('src/context/useCloudSync.js'), 'utf8');
const catalogSitesCode = fs.readFileSync(path.resolve('src/context/useCatalogAndSites.js'), 'utf8');
const partsRequestsCode = fs.readFileSync(path.resolve('src/context/usePartsRequests.js'), 'utf8');
const fixablyDashCode = fs.readFileSync(path.resolve('src/components/FixablyInventoryDashboard.jsx'), 'utf8');

// 1. Duplicate startup query elimination ONLY when real Supabase UUIDs exist
assert.ok(
  catalogSitesCode.includes('sites.some(s => isUUID(s?.id))'),
  'useCatalogAndSites must verify real Supabase UUIDs exist in sites before skipping lookup fetch'
);
assert.ok(
  cloudSyncCode.includes('sites.some(s => isUUID(s?.id))') &&
  cloudSyncCode.includes('parts.some(p => isUUID(p?.id))'),
  'useCloudSync shouldFetch must verify real Supabase UUIDs for sites and parts so relational inventory_units resolve accurately'
);
assert.ok(
  partsRequestsCode.includes('!Array.isArray(partsRequests) || partsRequests.length === 0'),
  'usePartsRequests must avoid firing duplicate joined parts_requests query concurrently with useCloudSync'
);
console.log('  ✓ PASS: Authoritative Supabase UUID guards verified for sites and parts');

// 2. Dedicated Raw DB & DC Snapshot Caches (Prevents Fixably/KGB branch arrays from masking missing DC stock!)
assert.ok(
  cloudSyncCode.includes('mdc_raw_db_inventory_units'),
  'fetchAllInventoryUnits must use dedicated mdc_raw_db_inventory_units cache separate from mixed mdc_inventory'
);
assert.ok(
  cloudSyncCode.includes('mdc_live_dc_inventory_units') &&
  cloudSyncCode.includes('!hasLocalDcUnits || !hasDedicatedDcSnap'),
  'live_master_dc_inventory must use dedicated mdc_live_dc_inventory_units cache and verify DC units exist locally'
);
assert.ok(
  cloudSyncCode.includes('if (!isForce && hasValidLocalCache && localInvUpdatedAt)'),
  'Manual/forced refresh (isForce) must bypass local cache to guarantee instant recovery from Supabase'
);
console.log('  ✓ PASS: Dedicated raw DB & DC snapshot caches isolate DC stock from branch-only Fixably/KGB pools');

// 3. Compact DC Unit Expansion & DC Stock Filter Integrity
const compactDcUnit = {
  s: 'F8Y6234C9AR231LB3',
  p: '661-30373',
  d: 'Battery, iPhone 14',
  c: 'DC-MDC',
  t: 'in_stock',
  r: '2026-11-20T08:00:00.000Z',
  ia: 'MDC - Forecasting'
};
const expandedDc = expandInventoryUnit(compactDcUnit);
assert.strictEqual(expandedDc.current_site_id, 'site-dc', 'Expanded DC-MDC unit must resolve current_site_id to site-dc');
assert.strictEqual(expandedDc.site_code, 'DC-MDC');

// Also verify relational UUID DC unit (e.g. 2cf62bf6-14cf-4d31-838e-9bff43fb9018) resolves as in-stock DC unit
const uuidDcSite = { id: '2cf62bf6-14cf-4d31-838e-9bff43fb9018', code: 'DC-MDC', is_dc: true };
const relationalDcUnit = {
  id: 'u-uuid-1',
  serial_number: 'G9P6043QK881PHRAL',
  part_number: '661-30373',
  description: 'Battery, iPhone 14',
  current_site_id: uuidDcSite.id,
  site_code: 'DC-MDC',
  status: 'in_stock',
  received_at: '2026-11-25T10:00:00.000Z'
};
const visibleDcStock = filterAvailableDcInStockUnits({
  inventoryUnits: [expandedDc, relationalDcUnit],
  sites: [uuidDcSite]
});
assert.strictEqual(visibleDcStock.length, 2, 'Both compact-expanded and relational-UUID DC units must be visible in DC stock');
console.log('  ✓ PASS: Compact-expanded and relational-UUID DC units remain 100% visible in filterAvailableDcInStockUnits');

// 4. O(1) Hash Map lookups, non-blocking storage writes, and sub-second Realtime coalescing
assert.ok(
  cloudSyncCode.includes('defaultCatalogByPn = new Map(') && cloudSyncCode.includes('sitesLookupMap = new Map()'),
  'O(1) Hash Maps must remain active for parts and sites lookups'
);
assert.ok(
  cloudSyncCode.includes("withTimeout(executeHydration(), 25000, 'hydrateFromSupabase')") &&
  cloudSyncCode.includes('const effectiveCooldown = isTargetedPeerSync ? 1500 : minCooldown;') &&
  fixablyDashCode.includes(".select('id, updated_at, notes')"),
  '25s watchdog, 1500ms Realtime coalescing, and Fixably header probe must remain active'
);
console.log('  ✓ PASS: Sync speed optimizations preserved alongside DC stock zero-loss guarantees');

console.log('\n========================================================================');
console.log('ALL DC STOCK ZERO-LOSS & SYNC SPEED TESTS PASSED!');
console.log('========================================================================\n');

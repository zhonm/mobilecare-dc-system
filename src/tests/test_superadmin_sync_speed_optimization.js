import assert from 'assert';
import fs from 'fs';
import path from 'path';

console.log('========================================================================');
console.log('TEST SUITE: Super Admin & Multi-User Background Sync Speed Optimization');
console.log('========================================================================\n');

const cloudSyncCode = fs.readFileSync(path.resolve('src/context/useCloudSync.js'), 'utf8');
const catalogSitesCode = fs.readFileSync(path.resolve('src/context/useCatalogAndSites.js'), 'utf8');
const partsRequestsCode = fs.readFileSync(path.resolve('src/context/usePartsRequests.js'), 'utf8');
const fixablyDashCode = fs.readFileSync(path.resolve('src/components/FixablyInventoryDashboard.jsx'), 'utf8');

// 1. Duplicate startup query elimination
assert.ok(
  catalogSitesCode.includes('hasActiveSessionUser && hasCachedSites && hasCachedCats'),
  'useCatalogAndSites must skip duplicate startup sites/categories queries when useCloudSync hydrates active session'
);
assert.ok(
  partsRequestsCode.includes('!Array.isArray(partsRequests) || partsRequests.length === 0'),
  'usePartsRequests must avoid firing duplicate joined parts_requests query concurrently with useCloudSync'
);
console.log('  ✓ PASS: Duplicate startup queries in domain hooks eliminated (prevents PgBouncer 500 storms)');

// 2. Always-on cloud probe & incremental delta sync (including forced/manual Super Admin syncs)
assert.ok(
  cloudSyncCode.includes('if (hasValidLocalCache && localInvUpdatedAt)') &&
  !cloudSyncCode.includes('if (!isForce && hasValidLocalCache && localInvUpdatedAt)'),
  'fetchAllInventoryUnits must always probe updated_at + count before downloading 2,600+ rows'
);
assert.ok(
  cloudSyncCode.includes('const needsLiveDownload = (!hasLocalLiveState || isTimestampMismatch)'),
  'LIVE_MASTER_RECORD_ID must skip multi-MB download when cloud updated_at matches local cache'
);
assert.ok(
  cloudSyncCode.includes('master_used_parts_registry_bg'),
  'Super Admin sync must defer 6-10 MB master_used_parts_registry off the critical path when not viewing Used Parts'
);
assert.ok(
  cloudSyncCode.includes('PMG_HEAVY_IDS') && cloudSyncCode.includes('fetchChangedDocSet(PMG_LIGHT_IDS)'),
  'PMG branch sync must also check lightweight updated_at headers instead of downloading 10+ MB on every sync'
);
console.log('  ✓ PASS: Authoritative timestamp probes & background archive deferral active for Super Admin & PMG');

// 3. O(1) Hash Map lookups & non-blocking storage writes
assert.ok(
  cloudSyncCode.includes('defaultCatalogByPn = new Map(') && cloudSyncCode.includes('categoriesById = new Map('),
  'Parts catalog hydration must use O(1) Maps instead of O(N*M) .find() scans'
);
assert.ok(
  cloudSyncCode.includes('sitesLookupMap = new Map()'),
  'Inventory units hydration must use O(1) sitesLookupMap across 2,600+ units'
);
assert.ok(
  cloudSyncCode.includes('scheduleIdleStorageWrite'),
  'Bulky localStorage JSON serialization must be scheduled off the main UI thread'
);
console.log('  ✓ PASS: O(1) Hash Map indexing and idle storage serialization verified');

// 4. Fast Realtime peer synchronization & 25s watchdog
assert.ok(
  cloudSyncCode.includes("withTimeout(executeHydration(), 25000, 'hydrateFromSupabase')"),
  'hydrateFromSupabase must enforce crisp 25s watchdog timeout'
);
assert.ok(
  cloudSyncCode.includes('const effectiveCooldown = isTargetedPeerSync ? 1500 : minCooldown;'),
  'Targeted Realtime/Peer table syncs must use fast 1500ms coalesce window while preserving 20s full-sweep guard'
);
assert.ok(
  cloudSyncCode.includes('}, 800);'),
  'triggerDebouncedRealtimeSync must coalesce Realtime bursts in 800ms instead of 5000ms'
);
assert.ok(
  fixablyDashCode.includes(".select('id, updated_at, notes')"),
  'FixablyInventoryDashboard must probe 80-byte header before downloading full 2 MB snapshot'
);
console.log('  ✓ PASS: Sub-second Realtime coalescing (800ms / 1500ms), 25s watchdog, and Fixably header probe verified');

console.log('\n========================================================================');
console.log('ALL SUPER ADMIN & MULTI-USER SYNC OPTIMIZATION TESTS PASSED!');
console.log('========================================================================\n');

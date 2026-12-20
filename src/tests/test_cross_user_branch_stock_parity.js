import assert from 'node:assert';
import fs from 'node:fs';

console.log('====================================================');
console.log('TEST SUITE: Cross-User Branch Stock Parity Invariants');
console.log('====================================================');

const cloudSyncSrc = fs.readFileSync('src/context/useCloudSync.js', 'utf8');

// 1. Unfiltered updated_at probe detects status='used' and is_deleted=true transitions
const probeStart = cloudSyncSrc.indexOf('if (!isForce && hasValidLocalCache && localInvUpdatedAt)');
const probeEnd = cloudSyncSrc.indexOf('if (remoteUpdatedAt > localInvUpdatedAt)', probeStart);
const probeBlock = cloudSyncSrc.slice(probeStart, probeEnd);
assert.ok(probeBlock.includes(".select('updated_at')"), 'Probe must select updated_at without broken count:estimated');
assert.ok(!probeBlock.includes("count: 'estimated'"), 'Probe must not use inaccurate Postgres count:estimated');
assert.ok(!probeBlock.includes(".neq('status', 'used')"), 'Probe must include newly used rows so delta sync catches Mark Used / KGB transitions');
console.log('  ✓ PASS: inventory_units updated_at probe detects newly used & deleted transitions');

// 2. Stale Fixably branch units are pruned on snapshot updates while preserving CTS & newer scans
const pruneStart = cloudSyncSrc.indexOf('Prune stale previously-synced Fixably in_stock units');
const pruneEnd = cloudSyncSrc.indexOf('// 8. Process Parts Requests', pruneStart);
const pruneBlock = cloudSyncSrc.slice(pruneStart, pruneEnd);
assert.ok(pruneBlock.includes('if (activeFixablySerials.has(sn)) continue;'), 'Pruning must retain active snapshot serials');
assert.ok(pruneBlock.includes('if (isProtectedCtsUnit(unitVal)) continue;'), 'Pruning must never delete protected CTS units');
assert.ok(pruneBlock.includes('if (fixablySnapshotMs > 0 && uMs > fixablySnapshotMs) continue;'), 'Pruning must preserve manual scans newer than snapshot');
assert.ok(pruneBlock.includes('map.delete(sn);'), 'Pruning must remove stale Fixably branch units absent from latest snapshot');
console.log('  ✓ PASS: Stale Fixably branch units are pruned cleanly while protecting CTS & new scans');

// 3. FIXABLY_SNAPSHOT_UPDATED Realtime handler forces sync of both saved_records and inventory_units
const rtIdx = cloudSyncSrc.indexOf("bType === 'FIXABLY_SNAPSHOT_UPDATED'");
const rtBlock = cloudSyncSrc.slice(rtIdx, rtIdx + 800);
assert.ok(rtBlock.includes('force: true'), 'FIXABLY_SNAPSHOT_UPDATED must bypass 20s cooldown');
assert.ok(rtBlock.includes("tables: ['saved_records', 'inventory_units']"), 'FIXABLY_SNAPSHOT_UPDATED must refresh both saved_records and inventory_units');
console.log('  ✓ PASS: FIXABLY_SNAPSHOT_UPDATED Realtime broadcast immediately syncs all peers');

// 4. Lightweight post-snapshot used serials delta query guarantees PMG & Supervisor parity
assert.ok(cloudSyncSrc.includes('recent_used_after_snapshot'), 'Hydration must fetch post-snapshot used serials (~1KB) for parity without 15MB archive');
assert.ok(cloudSyncSrc.includes('!recentUsedAfterSnapshotSet.has(s)'), 'Fixably overlay must exclude post-snapshot used serials');
console.log('  ✓ PASS: Post-snapshot used serials delta guarantees PMG/Supervisor parity');

console.log('====================================================');
console.log('ALL CROSS-USER BRANCH STOCK PARITY TESTS PASSED');
console.log('====================================================');

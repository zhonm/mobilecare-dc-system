// ============================================================================
// TEST SUITE: Neon-Readiness Query & Upsert Optimization Verification
// Verifies:
// 1. savedRecordsQueue skips identical JSONB rewrites via content fingerprinting
// 2. savedRecordsQueue executes when snapshot content changes or force:true is set
// 3. useCloudSync eliminates count:'exact' full-table scans on inventory_units
// 4. useInventory compacts JSONB snapshots & uses deterministic sorted chunks
// 5. Neon-ready SQL migration configures partial/keyset indexes + HOT/TOAST tuning
// ============================================================================

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  queuedSavedRecordsUpsert,
  computeSavedRecordFingerprint,
  clearSavedRecordFingerprint
} from '../utils/savedRecordsQueue.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('====================================================');
console.log('TEST SUITE: Neon-Readiness Query & Upsert Optimization');
console.log('====================================================');

let passed = 0;
let total = 0;

async function it(desc, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${desc}`);
  } catch (err) {
    console.error(`  ✗ FAIL: ${desc}`);
    console.error(`    ${err.stack || err.message}`);
  }
}

function createMockSupabase() {
  let calls = 0;
  return {
    from: () => ({
      upsert: async (payload) => {
        calls++;
        return { error: null, data: payload };
      }
    }),
    getCalls: () => calls
  };
}

(async () => {
  await it('Skips redundant JSONB upserts when content fingerprint is unchanged (ignoring updated_at)', async () => {
    const mock = createMockSupabase();
    const id = 'test_dedup_' + Date.now();
    clearSavedRecordFingerprint(id);

    const r1 = await queuedSavedRecordsUpsert(mock, {
      id,
      record_type: 'inventory_master',
      snapshot_data: { units: [{ serial_number: 'SN001', status: 'in_stock' }] },
      updated_at: '2026-11-30T08:00:00.000Z'
    }, { immediate: true });
    assert.strictEqual(r1.success, true);
    assert.strictEqual(mock.getCalls(), 1);

    // Same snapshot_data with a newer updated_at should be deduplicated
    const r2 = await queuedSavedRecordsUpsert(mock, {
      id,
      record_type: 'inventory_master',
      snapshot_data: { units: [{ serial_number: 'SN001', status: 'in_stock' }] },
      updated_at: '2026-11-30T08:05:00.000Z'
    }, { immediate: true });
    assert.strictEqual(r2.success, true);
    assert.strictEqual(r2.deduplicated, true);
    assert.strictEqual(mock.getCalls(), 1, 'Identical JSONB payload must not hit the database twice');

    // Changed content must persist
    const r3 = await queuedSavedRecordsUpsert(mock, {
      id,
      record_type: 'inventory_master',
      snapshot_data: { units: [{ serial_number: 'SN001', status: 'allocated' }] },
      updated_at: '2026-11-30T08:06:00.000Z'
    }, { immediate: true });
    assert.strictEqual(r3.success, true);
    assert.strictEqual(mock.getCalls(), 2);

    // force: true must bypass deduplication
    const r4 = await queuedSavedRecordsUpsert(mock, {
      id,
      record_type: 'inventory_master',
      snapshot_data: { units: [{ serial_number: 'SN001', status: 'allocated' }] },
      updated_at: '2026-11-30T08:07:00.000Z'
    }, { immediate: true, force: true });
    assert.strictEqual(r4.success, true);
    assert.strictEqual(mock.getCalls(), 3);
  });

  await it('computeSavedRecordFingerprint is deterministic and ignores updated_at', async () => {
    const fp1 = computeSavedRecordFingerprint({
      id: 'live_master_dc_inventory',
      record_type: 'inventory_master',
      snapshot_data: { units: [1, 2, 3] },
      updated_at: '2026-01-01T00:00:00Z'
    });
    const fp2 = computeSavedRecordFingerprint({
      id: 'live_master_dc_inventory',
      record_type: 'inventory_master',
      snapshot_data: { units: [1, 2, 3] },
      updated_at: '2026-11-30T08:00:00Z'
    });
    const fp3 = computeSavedRecordFingerprint({
      id: 'live_master_dc_inventory',
      record_type: 'inventory_master',
      snapshot_data: { units: [1, 2, 4] },
      updated_at: '2026-11-30T08:00:00Z'
    });
    assert.strictEqual(fp1, fp2);
    assert.notStrictEqual(fp1, fp3);
  });

  await it('useCloudSync.js removes count:exact full-table probe and uses keyset + adaptive pagination', async () => {
    const cloudSyncCode = fs.readFileSync(path.join(__dirname, '../context/useCloudSync.js'), 'utf8');
    assert.ok(
      cloudSyncCode.includes("select('updated_at', { count: 'estimated' })"),
      'inventory_units probe must use count: estimated instead of count: exact'
    );
    assert.ok(
      !cloudSyncCode.includes("select('updated_at', { count: 'exact' })"),
      'inventory_units probe must NOT use count: exact'
    );
    assert.ok(
      cloudSyncCode.includes("or('is_deleted.is.null,is_deleted.eq.false')"),
      'inventory_units keyset pagination must filter out soft-deleted rows'
    );
    assert.ok(
      cloudSyncCode.includes('const pageSize = supabase?.isNeon ? 1000 : 500;'),
      'inventory_units page size must adapt (1000 on Neon, 500 on Supabase)'
    );
  });

  await it('useInventory.js compacts JSONB snapshots and uses sorted low-contention chunks', async () => {
    const invCode = fs.readFileSync(path.join(__dirname, '../context/useInventory.js'), 'utf8');
    assert.ok(invCode.includes('compactSnapshotUnit'), 'useInventory.js must compact JSONB snapshot units');
    assert.ok(invCode.includes('const CHUNK_SIZE = 150;'), 'inventory_units upsert CHUNK_SIZE should be 150');
    assert.ok(invCode.includes('const CONCURRENCY = 2;'), 'inventory_units upsert CONCURRENCY should be 2');
  });

  await it('Neon-ready SQL migration includes partial/keyset indexes and HOT/TOAST tuning', async () => {
    const sqlPath = path.join(__dirname, '../supabase/optimize_inventory_and_saved_records_neon_ready.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    assert.ok(sql.includes('idx_inventory_units_active_id'), 'SQL must create partial active-id index');
    assert.ok(sql.includes('idx_inventory_units_updated_at_id'), 'SQL must create composite (updated_at, id) index');
    assert.ok(sql.includes('fillfactor = 70'), 'SQL must set fillfactor=70 on saved_records for HOT updates');
    assert.ok(sql.includes('SET STORAGE EXTENDED'), 'SQL must enforce TOAST EXTENDED storage on snapshot_data');
  });

  console.log('----------------------------------------------------');
  console.log(`Results: ${passed}/${total} tests passed.`);
  console.log('====================================================');
  if (passed !== total) process.exit(1);
})();

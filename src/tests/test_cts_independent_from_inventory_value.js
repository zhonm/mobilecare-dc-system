import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  isProtectedCtsUnit,
  compactInventoryUnit,
  expandInventoryUnit,
  saveInventoryToLocalStorage,
  readInventoryFromLocalStorage,
  filterAvailableDcInStockUnits,
  reconcileUnitsWithPackedDrafts
} from '../utils/appContextHelpers.js';

console.log('========================================================================');
console.log('TEST: CTS Stock Independence from Inventory Value Imports');
console.log('========================================================================');

// 1. Verify isProtectedCtsUnit across all CTS shapes (in-memory, on_hold, in_stock, raw DB rows)
assert.strictEqual(
  isProtectedCtsUnit({ serial_number: 'DDQQ44N4DP', status: 'on_hold', intake_assignment: 'CTS - Convert to Stock' }),
  true,
  'On Hold CTS unit must be protected'
);
assert.strictEqual(
  isProtectedCtsUnit({ serial_number: 'H3QRN0V418JP', status: 'in_stock', intake_assignment: 'CTS - Convert to Stock', cts_origin_site: 'ASP VN' }),
  true,
  'Confirmed In-Stock CTS unit must be protected'
);
assert.strictEqual(
  isProtectedCtsUnit({ id: 'uuid-1', serial_number: 'MQPD7P03TV', status: 'in_stock', notes: 'CTS - Convert to Stock | __META__:{"cts_origin_site":"ASP VN"}' }),
  true,
  'Raw Supabase public.inventory_units CTS row must be protected via notes'
);
assert.strictEqual(
  isProtectedCtsUnit({ serial_number: 'G9P5204N1R314YDAW', status: 'in_stock', intake_assignment: 'MDC - Forecasting', is_fixably_synced: true }),
  false,
  'Regular Fixably DC unit must NOT be treated as CTS'
);
assert.strictEqual(
  isProtectedCtsUnit({ serial_number: 'DELETED123', status: 'deleted', is_deleted: true, intake_assignment: 'CTS - Convert to Stock' }),
  false,
  'Deleted CTS unit must NOT be protected'
);
assert.strictEqual(
  isProtectedCtsUnit({
    serial_number: 'F5D4494N0E0KGGJFS',
    status: 'in_stock',
    site_code: 'APP BHS',
    intake_assignment: 'MDC - Forecasting',
    cts_origin_site: 'APP BHS — MOBILECARE - APP BONIFACIO HIGH STREET',
    notes: 'BHS Stock | __META__:{"cts_model":null,"cts_origin_site":null,"cts_repair_id":null}',
    cts_imported_at: '2026-12-15T00:00:00.000Z'
  }),
  false,
  'Corrupted branch in_stock unit with non-CTS assignment must NOT be treated as a protected CTS unit'
);
assert.strictEqual(
  isProtectedCtsUnit({ serial_number: 'USED123', status: 'used', intake_assignment: 'CTS - Convert to Stock' }),
  false,
  'Used unit must NOT be treated as active CTS'
);
console.log('  ✓ PASS: isProtectedCtsUnit accurately classifies CTS vs non-CTS and raw DB rows');

// 2. Verify compactInventoryUnit / expandInventoryUnit preserves CTS identity & never flags CTS as Fixably
const sampleCts = {
  id: 'unit-cts-1',
  serial_number: 'DDQQ44N4DP',
  part_number: 'Z661-55042',
  description: 'Logic Board, 256GB, A3523, ROW, iPhone 17 Pro',
  site_code: 'DC-MDC',
  current_site_id: 'site-dc',
  status: 'on_hold',
  intake_assignment: 'CTS - Convert to Stock',
  is_cts: true,
  is_fixably_synced: false,
  source: 'cts_stock',
  cts_model: 'iPhone 17 Pro Max',
  cts_repair_id: 'G708138636',
  cts_co_number: 'APL281019074251586',
  cts_ar_number: 'MS002388812',
  cts_stock_type: 'Seed Stock',
  cts_origin_site: 'APP RM - MOBILECARE - APP MAGNOLIA',
  cts_received_date: '2026-12-21',
  cts_imported_at: '2026-12-15T00:00:00.000Z',
  cts_remarks: 'Duplicate order system issue'
};
const roundTrippedCts = expandInventoryUnit(compactInventoryUnit(sampleCts));
assert.strictEqual(roundTrippedCts.is_cts, true, 'Round-tripped CTS unit must retain is_cts=true');
assert.strictEqual(roundTrippedCts.is_fixably_synced, false, 'Round-tripped CTS unit must NEVER be marked is_fixably_synced=true');
assert.strictEqual(roundTrippedCts.source, 'cts_stock', 'Round-tripped CTS unit must retain source=cts_stock');
assert.ok(!String(roundTrippedCts.id).startsWith('unit-fixably-'), 'Round-tripped CTS unit must NEVER get a unit-fixably-* ID');
assert.strictEqual(roundTrippedCts.cts_origin_site, sampleCts.cts_origin_site);
assert.strictEqual(roundTrippedCts.cts_imported_at, sampleCts.cts_imported_at);
assert.strictEqual(roundTrippedCts.cts_remarks, sampleCts.cts_remarks);
console.log('  ✓ PASS: compactInventoryUnit/expandInventoryUnit preserves full CTS metadata and isolation');

// 3. Verify saveInventoryToLocalStorage preserves 100% of CTS units even when >2,500 Inventory Value units exist
const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => memStorage.set(k, String(v)),
  removeItem: (k) => memStorage.delete(k)
};

const largePool = [];
for (let i = 0; i < 3000; i++) {
  largePool.push({
    id: `unit-fixably-SN${i}`,
    serial_number: `FIXSN${String(i).padStart(6, '0')}`,
    part_number: '661-30401',
    description: 'Display Module',
    site_code: i % 5 === 0 ? 'DC-MDC' : 'ASP VN',
    current_site_id: i % 5 === 0 ? 'site-dc' : 'site-vn',
    status: 'in_stock',
    intake_assignment: i % 5 === 0 ? 'MDC - Forecasting' : 'ASP VN Stock',
    is_fixably_synced: true,
    source: 'fixably_inventory_value'
  });
}
for (let c = 0; c < 43; c++) {
  largePool.push({
    ...sampleCts,
    id: `unit-cts-${c}`,
    serial_number: `CTSSERIAL${String(c).padStart(3, '0')}`,
    status: c < 30 ? 'on_hold' : 'in_stock'
  });
}

saveInventoryToLocalStorage(largePool);
const restoredFromLs = readInventoryFromLocalStorage();
const restoredCts = restoredFromLs.filter(isProtectedCtsUnit);
assert.strictEqual(restoredCts.length, 43, `Expected all 43 CTS units preserved in localStorage, got ${restoredCts.length}`);
console.log('  ✓ PASS: saveInventoryToLocalStorage preserves all 43 CTS units even with 3,000+ Inventory Value items');

// 4. Verify source-level safeguards across useInventory, AppContext, useCloudSync, and AllStocksImportModal
const invSrc = fs.readFileSync(new URL('../context/useInventory.js', import.meta.url), 'utf8');
const appCtxSrc = fs.readFileSync(new URL('../context/AppContext.jsx', import.meta.url), 'utf8');
const cloudSyncSrc = fs.readFileSync(new URL('../context/useCloudSync.js', import.meta.url), 'utf8');
const allStocksSrc = fs.readFileSync(new URL('../components/AllStocksImportModal.jsx', import.meta.url), 'utf8');

assert.ok(
  invSrc.includes('if (isTerminalUnit(item) || isProtectedCtsUnit(item)) return true;'),
  'saveUnitsToSupabase must preserve protected CTS units when replaceExistingDcStock/replaceExistingBranchStock is true'
);
assert.ok(
  invSrc.includes(".select('id, serial_number, status, notes')") &&
    invSrc.includes('.filter(r => !isProtectedCtsUnit(r) && !incomingDcSerials.has('),
  'saveUnitsToSupabase must select notes and exclude protected CTS units when pruning public.inventory_units'
);
assert.ok(
  invSrc.includes('if (options.isFixablySync && isProtectedCtsUnit(prevEntry))'),
  'saveUnitsToSupabase must never overwrite a protected CTS unit during Fixably Inventory Value sync'
);
assert.ok(
  invSrc.includes('isFixablySync: Boolean(options?.isFixablySync)'),
  'batchAddScanInUnits must forward isFixablySync to saveUnitsToSupabase'
);
assert.ok(
  invSrc.includes('if (!clearEntireSystem && isProtectedCtsUnit(u))'),
  'clearSiteParts must preserve protected CTS units during site/branch clean-slate imports'
);
assert.ok(
  appCtxSrc.includes('if (existing && isProtectedCtsUnit(existing))') &&
    appCtxSrc.includes('if (isProtectedCtsUnit(u)) return true;'),
  'AppContext Fixably DC hydration must never overwrite or prune protected CTS units'
);
assert.ok(
  cloudSyncSrc.includes('if (existing && isProtectedCtsUnit(existing))') &&
    cloudSyncSrc.includes('if (isProtectedCtsUnit(unitVal)) continue;'),
  'useCloudSync Fixably snapshot overlay and stale pruning must never touch protected CTS units'
);
assert.ok(
  allStocksSrc.includes('const finalReconciledPool = Array.isArray(res.reconciledPool)') &&
    allStocksSrc.includes('saveInventoryToLocalStorage(finalReconciledPool)'),
  'AllStocksImportModal must persist res.reconciledPool rather than overwriting storage with res.units'
);
console.log('  ✓ PASS: All source-level CTS isolation guards verified across useInventory, AppContext, useCloudSync, and AllStocksImportModal');

const kgbSrc = fs.readFileSync(new URL('../utils/kgbConsumptionEngine.js', import.meta.url), 'utf8');

assert.ok(
  cloudSyncSrc.includes("'master_cts_stock_registry'") &&
    cloudSyncSrc.includes('const rawRecvInfo = isDbCtsUnit ? null : receivedShipmentsMap.get(cleanSerial);') &&
    cloudSyncSrc.includes('const targetSiteId = isDbCtsUnit ? (dbU.current_site_id || \'site-dc\') :'),
  'useCloudSync must load master_cts_stock_registry and never hijack on_hold/in_stock CTS units back to historical branch shipments'
);
assert.ok(
  invSrc.includes("id: 'master_cts_stock_registry'") &&
    invSrc.includes("localStorage.setItem('mdc_cts_stock_registry_v2'"),
  'useInventory must persist CTS stock to the independent permanent master_cts_stock_registry'
);
assert.ok(
  kgbSrc.includes('if (isProtectedCtsUnit(existingUnit))'),
  'kgbConsumptionEngine must never mark active CTS units as used'
);

// 5. Verify filterAvailableDcInStockUnits preserves CTS units returned from historical branch shipments and multiple N/A CTS units
const ctsReturnedAfterOldSiteDate = {
  ...sampleCts,
  id: 'unit-cts-returned',
  serial_number: 'F5855160H26MGL3ADB',
  status: 'on_hold',
  received_at: '2026-08-24T12:00:00.000Z',
  updated_at: '2026-08-24T12:00:00.000Z'
};
const ctsNa1 = { ...sampleCts, id: 'unit-cts-na-1', serial_number: 'N/A', part_number: '661-10001' };
const ctsNa2 = { ...sampleCts, id: 'unit-cts-na-2', serial_number: 'N/A', part_number: '661-10002' };

const visibleDcUnits = filterAvailableDcInStockUnits({
  inventoryUnits: [ctsReturnedAfterOldSiteDate, ctsNa1, ctsNa2],
  activePackDraft: null,
  shipments: [
    {
      id: 'ship-historical-1',
      status: 'received_confirmed',
      site_code: 'APP BHS',
      received_at: '2026-10-15T10:00:00.000Z',
      items: [{ serial_number: 'F5855160H26MGL3ADB', part_number: '661-18346' }]
    }
  ],
  sessionScans: [
    { id: 'unit-scan-1', serial_number: 'SCANNEW001', part_number: '661-30401', site_code: 'DC-MDC', current_site_id: 'site-dc', status: 'in_stock' }
  ],
  sites: [{ id: 'site-dc', code: 'DC-MDC', is_dc: true }],
  includeOnHold: true
});
assert.ok(
  visibleDcUnits.some(u => u.serial_number === 'F5855160H26MGL3ADB'),
  'CTS unit returned from branch must remain visible even if its site-received date is older than a historical shipment'
);
assert.strictEqual(
  visibleDcUnits.filter(u => u.serial_number === 'N/A').length,
  2,
  'Multiple unserialized N/A CTS units must NOT collapse into one unit'
);
console.log('  ✓ PASS: filterAvailableDcInStockUnits preserves CTS units with historical shipments and multiple N/A CTS units');

// 6. Verify CTS units packed into active drafts or pending_pickup (Ready for Dispatch) manifests are immediately removed from DC stock
const ctsPackedReadyForDispatch = {
  ...sampleCts,
  id: 'unit-cts-ready-dispatch',
  serial_number: 'DTVHR4611H900015JG',
  part_number: '923-14164',
  status: 'in_stock',
  current_site_id: 'site-dc',
  site_code: 'DC-MDC'
};
const dcStockWithReadyManifest = filterAvailableDcInStockUnits({
  inventoryUnits: [ctsPackedReadyForDispatch],
  activePackDraft: null,
  shipments: [
    {
      id: 'ship-cts-ready-1',
      invoice_ref: 'DCOWNED#122126A',
      status: 'pending_pickup',
      site_code: 'APP BHS',
      updated_at: '2026-12-21T08:45:00.000Z',
      items: [{ serial_number: 'DTVHR4611H900015JG', part_number: '923-14164', is_cts: true }]
    }
  ],
  sites: [{ id: 'site-dc', code: 'DC-MDC', is_dc: true }]
});
assert.strictEqual(
  dcStockWithReadyManifest.length,
  0,
  'CTS unit packed into a pending_pickup (Ready for Dispatch) manifest must be excluded from Available DC Stock'
);
console.log('  ✓ PASS: filterAvailableDcInStockUnits excludes CTS units packed in Ready for Dispatch (pending_pickup) manifests');

// 7. Verify confirmed DC in_stock CTS unit with an older historical used-parts entry is never reverted to 'used'
// and boot-time local cache never auto-clobbers cloud master_cts_stock_registry
localStorage.setItem('mdc_master_used_parts_registry', JSON.stringify([
  {
    serial_number: 'CTSREUSED001',
    part_number: 'Z661-55942',
    site_code: 'APP RM',
    used_at: '2026-11-02T00:00:00.000Z',
    work_order_number: '20101077',
    source: 'GSX_KGB_USED_REPORT'
  }
]));
const confirmedCtsWithHistoricalUse = {
  id: 'unit-cts-reused',
  serial_number: 'CTSREUSED001',
  part_number: 'Z661-55942',
  description: 'Logic Board',
  status: 'in_stock',
  is_cts: true,
  intake_assignment: 'CTS - Convert to Stock',
  current_site_id: 'site-dc',
  site_code: 'DC-MDC',
  received_at: '2026-12-21T07:19:32.272Z',
  received_confirmed_at: '2026-12-21T07:19:32.272Z',
  updated_at: '2026-12-21T07:19:32.272Z'
};
const reconciledCts = reconcileUnitsWithPackedDrafts([confirmedCtsWithHistoricalUse], [], null, null);
assert.strictEqual(reconciledCts.length, 1);
assert.strictEqual(
  reconciledCts[0].status,
  'in_stock',
  'Confirmed DC in_stock CTS unit must never be downgraded to used by an older master_used_parts_registry entry'
);
assert.ok(
  cloudSyncSrc.includes('const allowLocalLifecycleOverride = isLocalLifecycle && isCloudStaleInStock && !cloudIsProtectedCts && localTime >= cloudTime;'),
  'useCloudSync must require !cloudIsProtectedCts and localTime >= cloudTime before local lifecycle can override cloud in_stock'
);
assert.ok(
  cloudSyncSrc.includes('const isNewerDcRestock = target.status === \'in_stock\' && isTargetAtDc && targetReceiveMs > 0 && recUsedMs > 0 && targetReceiveMs > recUsedMs;'),
  'useCloudSync usedRegistryRecords overlay must preserve newer DC restocks and protected CTS units'
);
assert.ok(
  !invSrc.includes('if (existingReg.length !== currentCts.length) {\n      persistCtsRegistry(inventoryUnits, { immediate: false });'),
  'useInventory boot effect must never push unverified local cache to cloud master_cts_stock_registry'
);
assert.ok(
  invSrc.includes('is_cts: isRowCts,') &&
    invSrc.includes('await saveUnitsToSupabase(confirmedUnits, { immediate: true });'),
  'useInventory must persist relational is_cts flag and flush confirmed CTS units immediately'
);
console.log('  ✓ PASS: Cross-client CTS sync guards prevent stale local used/on_hold cache from overwriting confirmed DC in_stock');

console.log('\n========================================================================');
console.log('ALL CTS STOCK INDEPENDENCE TESTS PASSED (100%)!');
console.log('========================================================================');

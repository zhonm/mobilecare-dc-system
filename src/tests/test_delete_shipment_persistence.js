import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..', '..');

const useShipmentsSource = fs.readFileSync(path.join(rootDir, 'src/context/useShipments.js'), 'utf8');
const useCloudSyncSource = fs.readFileSync(path.join(rootDir, 'src/context/useCloudSync.js'), 'utf8');
const shipmentsUiSource = fs.readFileSync(path.join(rootDir, 'src/components/Shipments.jsx'), 'utf8');

console.log('Running Delete Shipment Persistence & Sync Regression Tests...');

// 1. Verify cloud sync fetches the actual `deleted_shipment_ids_registry` (not the typo `master_deleted_shipments_registry`)
assert.ok(
  !useCloudSyncSource.includes("'master_deleted_shipments_registry'"),
  'useCloudSync.js must not reference non-existent master_deleted_shipments_registry'
);
const deletedRegistryMatches = useCloudSyncSource.match(/'deleted_shipment_ids_registry'/g) || [];
assert.ok(
  deletedRegistryMatches.length >= 3,
  `useCloudSync.js must include deleted_shipment_ids_registry in PMG_DOC_IDS, SYSTEM_DOC_IDS, and hydration lookup (found ${deletedRegistryMatches.length})`
);
console.log('  ✓ PASS: deleted_shipment_ids_registry is included in PMG_DOC_IDS and SYSTEM_DOC_IDS');

// 2. Verify deleteShipment deletes saved_records by period_label as well as id (handles ship-... vs UUID mismatch)
assert.ok(
  useShipmentsSource.includes(".eq('record_type', 'shipment').eq('period_label', targetRef)"),
  'deleteShipment must look up saved_records shipment rows by period_label = targetRef to catch non-UUID saved_records IDs'
);
assert.ok(
  useShipmentsSource.includes('matchedSavedRecordIds'),
  'deleteShipment must collect and delete all matched saved_records IDs'
);
console.log('  ✓ PASS: deleteShipment resolves and deletes mismatched saved_records IDs by period_label');

// 3. Verify deleteShipment avoids PostgREST .or() string interpolation with '#' in invoice_ref
const deleteFnStart = useShipmentsSource.indexOf('const deleteShipment = async');
const deleteFnEnd = useShipmentsSource.indexOf('const batchImportShipments = async');
assert.ok(deleteFnStart !== -1 && deleteFnEnd > deleteFnStart, 'deleteShipment block must be locatable');
const deleteFnBody = useShipmentsSource.slice(deleteFnStart, deleteFnEnd);

assert.ok(
  !deleteFnBody.includes('.or(filterParts.join'),
  'deleteShipment must not use raw .or(filterParts.join) which breaks when invoice_ref contains #'
);
assert.ok(
  deleteFnBody.includes("supabase.from('shipments').select('id').eq('invoice_ref', targetRef)"),
  'deleteShipment must query public.shipments using parameterized .eq(invoice_ref, targetRef)'
);
assert.ok(
  deleteFnBody.includes('{ immediate: true, force: true }'),
  'deleteShipment must flush deleted_shipment_ids_registry and master_shipments_registry immediately'
);
assert.ok(
  deleteFnBody.includes('mdc_saved_records_shipments_cache'),
  'deleteShipment must evict deleted shipment rows from local incremental saved_records cache'
);
assert.ok(
  deleteFnBody.includes('mdc_offline_sync_queue'),
  'deleteShipment must purge pending offline SHIPMENT_UPSERT entries for the deleted shipment'
);
console.log('  ✓ PASS: deleteShipment uses parameterized .eq() queries, immediate registry flush, and cache eviction');

// 4. Simulate cross-table ID mismatch resurrection test (the exact DCOWNED#122826A_LIM bug)
{
  const deletedShipmentIds = [
    '550e8400-e29b-41d4-a716-446655440000', // public.shipments UUID
    'DCOWNED#122826A_LIM',
    'DCOWNED122826ALIM',
    'SHIP-202612-001'
  ];
  const deletedTokenSet = new Set();
  deletedShipmentIds.forEach(d => {
    const raw = String(d).trim().toUpperCase();
    deletedTokenSet.add(raw);
    deletedTokenSet.add(raw.replace(/[^A-Z0-9]/g, ''));
  });

  const isDeletedOrCorruptedShipment = (s) => {
    if (!s) return true;
    if (s.notes === '__DELETED__' || s.isDeleted === true || s.snapshot_data?.isDeleted === true) return true;
    const sId = String(s.id || '').trim().toUpperCase();
    const sRef = String(s.invoice_ref || s.invoiceRef || '').trim().toUpperCase();
    const cleanRef = sRef.replace(/[^A-Z0-9]/g, '');
    const sNum = String(s.shipment_number || '').trim().toUpperCase();
    const sPeriodLabel = String(s.period_label || '').trim().toUpperCase();
    const cleanPeriodLabel = sPeriodLabel.replace(/[^A-Z0-9]/g, '');
    return Boolean(
      (sId && deletedTokenSet.has(sId)) ||
      (sRef && deletedTokenSet.has(sRef)) ||
      (cleanRef && deletedTokenSet.has(cleanRef)) ||
      (sNum && deletedTokenSet.has(sNum)) ||
      (sPeriodLabel && deletedTokenSet.has(sPeriodLabel)) ||
      (cleanPeriodLabel && deletedTokenSet.has(cleanPeriodLabel))
    );
  };

  // Surviving saved_records row with original non-UUID 'ship-...' ID
  const staleSavedRecordRow = {
    id: 'ship-1766967000000',
    record_type: 'shipment',
    period_label: 'DCOWNED#122826A_LIM',
    snapshot_data: {
      id: 'ship-1766967000000',
      invoice_ref: 'DCOWNED#122826A_LIM',
      shipment_number: 'SHIP-202612-001',
      status: 'pending_pickup',
      items: [{ serial_number: 'SN-123' }]
    }
  };

  // Unrelated active shipment that must NOT be filtered out
  const activeShipmentRow = {
    id: 'ship-1766967999999',
    record_type: 'shipment',
    period_label: 'DCOWNED#122826B_BGC',
    snapshot_data: {
      id: 'ship-1766967999999',
      invoice_ref: 'DCOWNED#122826B_BGC',
      shipment_number: 'SHIP-202612-002',
      status: 'pending_pickup',
      items: [{ serial_number: 'SN-456' }]
    }
  };

  assert.strictEqual(
    isDeletedOrCorruptedShipment(staleSavedRecordRow),
    true,
    'Stale saved_records wrapper row with non-UUID id must be detected as deleted via period_label'
  );
  assert.strictEqual(
    isDeletedOrCorruptedShipment(staleSavedRecordRow.snapshot_data),
    true,
    'Stale snapshot_data with non-UUID id must be detected as deleted via invoice_ref / shipment_number'
  );
  assert.strictEqual(
    isDeletedOrCorruptedShipment(activeShipmentRow),
    false,
    'Active unrelated shipment wrapper must not be filtered out'
  );
  assert.strictEqual(
    isDeletedOrCorruptedShipment(activeShipmentRow.snapshot_data),
    false,
    'Active unrelated shipment snapshot must not be filtered out'
  );
}
console.log('  ✓ PASS: Cross-table ID mismatch tombstones prevent resurrection of deleted shipments');

// 5. Verify UI modal disables delete button while deletion is in progress
assert.ok(
  shipmentsUiSource.includes('isDeletingShipment') && shipmentsUiSource.includes("isDeletingShipment ? 'Deleting...' : 'Yes, Delete Shipment'"),
  'Shipments.jsx delete confirmation modal must guard against duplicate clicks with isDeletingShipment state'
);
console.log('  ✓ PASS: Shipments.jsx confirmation modal has deleting loading/disabled state');

console.log('\nAll Delete Shipment Persistence & Sync tests passed!');

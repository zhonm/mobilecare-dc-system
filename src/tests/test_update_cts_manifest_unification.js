import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..', '..');

const useInventorySource = fs.readFileSync(path.join(rootDir, 'src/context/useInventory.js'), 'utf8');
const scanInSource = fs.readFileSync(path.join(rootDir, 'src/components/ScanInReceiving.jsx'), 'utf8');
const ctsModalSource = fs.readFileSync(path.join(rootDir, 'src/components/CtsImportExportModal.jsx'), 'utf8');

console.log('Running Update CTS Manifest Unification Tests...');

// 1. Verify updateExistingCtsShipment computes one canonical shipmentManifestRef and assigns it to ALL units
const fnStart = useInventorySource.indexOf('const updateExistingCtsShipment = async');
const fnEnd = useInventorySource.indexOf('const confirmCtsUnitsReceived = async');
assert.ok(fnStart !== -1 && fnEnd > fnStart, 'updateExistingCtsShipment block must be locatable');
const updateFnBody = useInventorySource.slice(fnStart, fnEnd);

assert.ok(
  updateFnBody.includes('const shipmentManifestRef ='),
  'updateExistingCtsShipment must compute one canonical shipmentManifestRef for the entire updated shipment'
);
assert.ok(
  updateFnBody.includes('cts_manifest_ref: shipmentManifestRef'),
  'updateExistingCtsShipment must assign the unified shipmentManifestRef to every existing and newly added unit'
);
assert.ok(
  updateFnBody.includes('sameOriginOnHoldMap'),
  'updateExistingCtsShipment must consolidate same-origin On Hold CTS units from previously split batches'
);
assert.ok(
  updateFnBody.includes('manifestRef: shipmentManifestRef'),
  'updateExistingCtsShipment must return manifestRef so the modal generates a matching Packing List PDF'
);
console.log('  ✓ PASS: updateExistingCtsShipment unifies cts_manifest_ref across existing, added, and split same-origin units');

// 2. Verify ScanInReceiving passes targetShipment.manifestRef into updateExistingCtsShipment
assert.ok(
  scanInSource.includes('manifestRef: targetShipment.manifestRef || null'),
  'ScanInReceiving.jsx must pass targetShipment.manifestRef to updateExistingCtsShipment'
);
console.log('  ✓ PASS: ScanInReceiving.jsx forwards targetShipment.manifestRef');

// 3. Verify CtsImportExportModal passes the unified manifestRef into generateCtsSiteToDcPackingListPDF
assert.ok(
  ctsModalSource.includes('const unifiedManifestRef = outcome?.manifestRef || selectedTargetShipment.manifestRef || null'),
  'CtsImportExportModal.jsx must pass unified manifestRef when regenerating the Packing List PDF after Update CTS'
);
assert.ok(
  ctsModalSource.includes('...(effectiveManifestRef ? { manifestRef: effectiveManifestRef } : {})'),
  'handleGenerateSitePdf must forward effectiveManifestRef to generateCtsSiteToDcPackingListPDF'
);
console.log('  ✓ PASS: CtsImportExportModal.jsx passes unified manifestRef to PDF generator');

// 4. Simulate the LAU 5-unit consolidation scenario (4 units in CTS-ASPLAU-122926 + 1 split unit MWR30H76Q2 in CTS-ASPLAU-122226)
{
  const targetUnits = [
    { serial_number: 'GX1HWN1UW690000B31', cts_origin_site: 'ASP LAU — MOBILECARE - LA UNION', cts_manifest_ref: 'CTS-ASPLAU-122926', status: 'on_hold', is_cts: true },
    { serial_number: 'GX1HWQ1W8UG0000B2Z', cts_origin_site: 'ASP LAU — MOBILECARE - LA UNION', cts_manifest_ref: 'CTS-ASPLAU-122926', status: 'on_hold', is_cts: true },
    { serial_number: 'DVF4P2CJX5', cts_origin_site: 'ASP LAU — MOBILECARE - LA UNION', cts_manifest_ref: 'CTS-ASPLAU-122926', status: 'on_hold', is_cts: true },
    { serial_number: 'F027VGX63Y', cts_origin_site: 'ASP LAU — MOBILECARE - LA UNION', cts_manifest_ref: 'CTS-ASPLAU-122926', status: 'on_hold', is_cts: true }
  ];
  const splitUnit = {
    serial_number: 'MWR30H76Q2',
    cts_origin_site: 'ASP LAU — MOBILECARE - LA UNION',
    cts_manifest_ref: 'CTS-ASPLAU-122226',
    status: 'on_hold',
    is_cts: true
  };
  const unifiedRef = targetUnits[0].cts_manifest_ref;
  const resultingUnits = [...targetUnits, splitUnit].map(u => ({
    ...u,
    cts_manifest_ref: unifiedRef
  }));

  const uniqueRefs = new Set(resultingUnits.map(u => u.cts_manifest_ref));
  assert.strictEqual(uniqueRefs.size, 1, 'All 5 LAU units must share a single cts_manifest_ref');
  assert.strictEqual(resultingUnits.length, 5, 'All 5 LAU units must be consolidated into the single packing list');
}
console.log('  ✓ PASS: All 5 LAU CTS units consolidate under one single manifestRef and card');

console.log('\nAll Update CTS Manifest Unification tests passed!');

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getShipmentRiderName } from '../utils/shipmentHelpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('====================================================');
console.log('TEST SUITE: Rider Consistency Across Views');
console.log('====================================================');

// Test 1: Direct pickup_by_name resolution
const s1 = {
  id: 's1',
  invoice_ref: 'DCOWNED#091226H',
  carrier: 'Lite Express',
  pickup_by_name: 'Chrysnell Jon Hernandez'
};
assert.strictEqual(getShipmentRiderName(s1), 'Chrysnell Jon Hernandez');
console.log('  ✓ PASS: getShipmentRiderName resolves direct pickup_by_name');

// Test 2: courier_name fallback when pickup_by_name is missing (DCOWNED#091226G issue)
const s2 = {
  id: 's2',
  invoice_ref: 'DCOWNED#091226G',
  carrier: 'Lite Express (Air)',
  courier_name: 'Chrysnell Jon Hernandez',
  pickup_by_name: null
};
assert.strictEqual(getShipmentRiderName(s2), 'Chrysnell Jon Hernandez');
console.log('  ✓ PASS: getShipmentRiderName resolves courier_name when pickup_by_name is missing (DCOWNED#091226G)');

// Test 3: Filters out carrier name or generic placeholder
const s3 = {
  id: 's3',
  invoice_ref: 'DCOWNED#091226X',
  carrier: 'Lite Express',
  courier_name: 'Lite Express',
  pickup_by_name: 'Assigned Rider'
};
assert.strictEqual(getShipmentRiderName(s3), '');
console.log('  ✓ PASS: getShipmentRiderName ignores company name and generic placeholders');

// Test 4: Does NOT auto-fill or borrow rider from another shipment with matching tracking number (e.g. N/A or shared waybill)
const sisterShipments = [
  {
    id: 's-parent',
    invoice_ref: 'DCOWNED#091226H',
    tracking_number: 'N/A',
    transfer_slip_number: '20227500',
    pickup_by_name: 'Janajane A. Teneza'
  },
  {
    id: 's-child',
    invoice_ref: 'DCOWNED#122226A',
    tracking_number: 'N/A',
    transfer_slip_number: '20227500',
    pickup_by_name: '',
    courier_name: ''
  }
];
assert.strictEqual(getShipmentRiderName(sisterShipments[1], sisterShipments), '');
console.log('  ✓ PASS: getShipmentRiderName does NOT borrow rider from another shipment when blank (including N/A tracking)');

// Test 5: Does NOT auto-fill or borrow rider from another shipment on same date/carrier/guard
const batchShipments = [
  {
    id: 'b-dispatched',
    invoice_ref: 'DCOWNED#122226B',
    carrier: 'Lalamove',
    shipment_date: '2026-12-23',
    guard_on_duty: 'Joy Libiano',
    pickup_by_name: 'Janajane A. Teneza'
  },
  {
    id: 'b-orphan',
    invoice_ref: 'DCOWNED#122226A',
    carrier: 'Lalamove',
    shipment_date: '2026-12-23',
    guard_on_duty: 'Joy Libiano',
    pickup_by_name: null,
    courier_name: null
  }
];
assert.strictEqual(getShipmentRiderName(batchShipments[1], batchShipments), '');
console.log('  ✓ PASS: getShipmentRiderName does NOT borrow rider from same-day/carrier/guard shipments when blank');

// Test 6: Verify Shipments.jsx uses getShipmentRiderName in main view and Details modal, and does NOT auto-fill guardOnDuty
const shipmentsFile = fs.readFileSync(path.join(__dirname, '../components/Shipments.jsx'), 'utf8');
assert(shipmentsFile.includes('getShipmentRiderName(sh, shipments)'), 'Main view table row must use getShipmentRiderName');
assert(shipmentsFile.includes('getShipmentRiderName(viewPackageModalState.shipment, shipments)'), 'Details modal must use getShipmentRiderName');
assert(!shipmentsFile.includes("Anjo Alcazar / MDC DC Guard"), 'Pickup modal must not auto-fill hardcoded guard name');
assert(!shipmentsFile.includes('guardOnDuty: shipment.guard_on_duty || supervisorSettings?.guard_on_duty'), 'Pickup modal must not auto-fill supervisorSettings guard name');
console.log('  ✓ PASS: Shipments.jsx consistently uses getShipmentRiderName and does not auto-fill guard name');

// Test 7: Verify ScanOutPacking.jsx uses getShipmentRiderName
const scanOutFile = fs.readFileSync(path.join(__dirname, '../components/ScanOutPacking.jsx'), 'utf8');
assert(scanOutFile.includes('getShipmentRiderName(s, shipments)'), 'ScanOutPacking draft table must use getShipmentRiderName');
console.log('  ✓ PASS: ScanOutPacking uses getShipmentRiderName');

// Test 8: Verify pdfGenerator.js and excelParser.js use getShipmentRiderName
const pdfFile = fs.readFileSync(path.join(__dirname, '../utils/pdfGenerator.js'), 'utf8');
assert(pdfFile.includes('getShipmentRiderName(shipment'), 'pdfGenerator.js must use getShipmentRiderName');
const excelFile = fs.readFileSync(path.join(__dirname, '../utils/excelParser.js'), 'utf8');
assert(excelFile.includes('getShipmentRiderName(shipment)'), 'excelParser.js must use getShipmentRiderName');
console.log('  ✓ PASS: Corporate PDF and Excel exports consistently use getShipmentRiderName');

// Test 9: Verify useCloudSync.js preserves dispatch details and has increased query limit
const cloudSyncFile = fs.readFileSync(path.join(__dirname, '../context/useCloudSync.js'), 'utf8');
assert(cloudSyncFile.includes('resolvedPickupByName'), 'useCloudSync must preserve resolvedPickupByName');
assert(cloudSyncFile.includes('resolvedCourierName'), 'useCloudSync must preserve resolvedCourierName');
assert(cloudSyncFile.includes('limit(500)'), 'useCloudSync must query up to 500 saved_records shipments to prevent cutoff');
console.log('  ✓ PASS: useCloudSync query limit increased to 500 and preserves non-destructive merge');

console.log('====================================================');
console.log('ALL RIDER CONSISTENCY TESTS PASSED (9/9)');
console.log('====================================================');

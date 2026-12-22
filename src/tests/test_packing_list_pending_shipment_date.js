import assert from 'assert';
import fs from 'fs';
import {
  isShipmentPreDispatch,
  resolveDispatchedShipmentDate
} from '../utils/shipmentHelpers.js';
import {
  generatePackingListPDF,
  generateSiteToSitePackingListPDF
} from '../utils/pdfGenerator.js';

console.log('========================================================================');
console.log('TEST SUITE: Packing List Blank Shipment Date for Pending / On-Hold');
console.log('========================================================================');

// 1. Pre-dispatch statuses MUST return blank shipment date even if a fallback DB date is attached
const preDispatchStatuses = [
  'draft',
  'pending',
  'pending_pickup',
  'on_hold',
  'packed',
  'ready_for_pickup',
  'ready_for_dispatch',
  'staged',
  'preparing'
];

for (const status of preDispatchStatuses) {
  const sh = {
    invoice_ref: 'DCOWNED#122226A',
    status,
    shipment_date: '2026-12-22',
    pickup_date: '2026-12-22'
  };
  assert.strictEqual(isShipmentPreDispatch(sh), true, `Status "${status}" must be treated as pre-dispatch`);
  assert.strictEqual(resolveDispatchedShipmentDate(sh), '', `Status "${status}" must resolve to blank shipment date`);
}
console.log('  ✓ PASS: All pending, on_hold, draft, and ready-for-pickup statuses resolve to blank shipment date');

// 2. Dispatched / confirmed statuses MUST display the actual dispatch/pickup date
const dispatchedStatuses = ['shipped', 'in_transit', 'dispatched', 'delivered', 'received_confirmed', 'completed'];
for (const status of dispatchedStatuses) {
  const sh = {
    invoice_ref: 'DCOWNED#122226A',
    status,
    shipment_date: '2026-12-22',
    pickup_date: '2026-12-22'
  };
  assert.strictEqual(isShipmentPreDispatch(sh), false, `Status "${status}" must be treated as dispatched`);
  assert.strictEqual(resolveDispatchedShipmentDate(sh), '2026-12-22', `Status "${status}" must preserve dispatched date`);
}
console.log('  ✓ PASS: Dispatched and confirmed shipments display their recorded shipment date');

// 3. generatePackingListPDF renders blank line (no date) for pending_pickup / on_hold, and date for shipped
{
  const mockSite = { code: 'APP MEG', name: 'MOBILECARE - APP MEGAMALL', address: 'SM Megamall' };
  const mockItems = [{ part_number: 'ZP661-50229', description: 'iPad (A16)', serial_number: 'CF92LLKQV9', box_number: 1 }];

  const pendingPdf = generatePackingListPDF(
    {
      invoice_ref: 'DCOWNED#122226A',
      status: 'pending_pickup',
      created_date: '12/22/2026',
      shipment_date: '2026-12-22',
      carrier: 'Lalamove',
      total_boxes: 1
    },
    mockItems,
    mockSite,
    { saveFile: false, includeDeclarationForm: false }
  );
  const pendingStream = pendingPdf.doc.output('datauristring');
  const pendingRaw = Buffer.from(pendingStream.split(',')[1], 'base64').toString('latin1');
  assert.ok(!pendingRaw.includes('2026-12-22'), 'Pending pickup Packing List PDF must NOT display 2026-12-22');
  assert.ok(pendingRaw.includes('SHIPMENT DATE:'), 'Pending pickup Packing List PDF must include SHIPMENT DATE label');

  const dispatchedPdf = generatePackingListPDF(
    {
      invoice_ref: 'DCOWNED#122226A',
      status: 'shipped',
      created_date: '12/22/2026',
      shipment_date: '2026-12-22',
      pickup_date: '2026-12-22',
      carrier: 'Lalamove',
      total_boxes: 1
    },
    mockItems,
    mockSite,
    { saveFile: false, includeDeclarationForm: false }
  );
  const dispatchedStream = dispatchedPdf.doc.output('datauristring');
  const dispatchedRaw = Buffer.from(dispatchedStream.split(',')[1], 'base64').toString('latin1');
  assert.ok(dispatchedRaw.includes('2026-12-22'), 'Dispatched Packing List PDF must display actual shipment date 2026-12-22');
  console.log('  ✓ PASS: generatePackingListPDF hides shipment date with write-in line while pending/on_hold and shows it once dispatched');
}

// 4. generateSiteToSitePackingListPDF renders blank line (no date, no "Pending Pickup" text) when pending_pickup
{
  const s2sPendingRes = generateSiteToSitePackingListPDF(
    {
      transfer_ref: 'STS#122226A',
      status: 'pending_pickup',
      origin_site_code: 'ASP GL5',
      origin_site_name: 'MOBILECARE - GLORIETTA 5',
      destination_site_code: 'APP MEG',
      destination_site_name: 'MOBILECARE - APP MEGAMALL',
      pickup_date: '2026-12-22',
      courier: 'Lalamove',
      total_boxes: 1,
      items: [{ part_number: 'ZP661-50229', description: 'iPad (A16)', serial_number: 'CF92LLKQV9', box_number: 1 }]
    },
    { saveFile: false }
  );
  const s2sDoc = s2sPendingRes?.doc || s2sPendingRes;
  const s2sRaw = Buffer.from(s2sDoc.output('datauristring').split(',')[1], 'base64').toString('latin1');
  assert.ok(!s2sRaw.includes('2026-12-22'), 'Pending S2S Packing List PDF must NOT display 2026-12-22');
  assert.ok(!s2sRaw.includes('Pending Pickup'), 'Pending S2S Packing List PDF must display a blank line instead of "Pending Pickup"');
  assert.ok(s2sRaw.includes('PICKUP DATE:'), 'Pending S2S Packing List PDF must include PICKUP DATE label');
  console.log('  ✓ PASS: generateSiteToSitePackingListPDF renders blank write-in line until dispatched');
}

// 5. Source-level checks for Consumables & Tools Packing List, XLSX export, and cloud sync
{
  const pdfSrc = fs.readFileSync('src/utils/pdfGenerator.js', 'utf8');
  assert.ok(pdfSrc.includes('const ctDispatchedDate = resolveDispatchedShipmentDate(shipment)'), 'Consumables & Tools Packing List must use resolveDispatchedShipmentDate');

  const xlsxSrc = fs.readFileSync('src/utils/excelParser.js', 'utf8');
  assert.ok(xlsxSrc.includes('const shipmentDate = resolveDispatchedShipmentDate(shipment)'), 'Packing List XLSX export must use resolveDispatchedShipmentDate');

  const syncSrc = fs.readFileSync('src/context/useCloudSync.js', 'utf8');
  assert.ok(syncSrc.includes('isShipmentPreDispatch'), 'useCloudSync must strip fallback DB shipment_date for pre-dispatch shipments');
  console.log('  ✓ PASS: Consumables & Tools PDF, Packing List XLSX, and Cloud Sync all enforce blank pre-dispatch date');
}

console.log('========================================================================');
console.log('ALL PACKING LIST PENDING SHIPMENT DATE TESTS PASSED (100%)!');
console.log('========================================================================');

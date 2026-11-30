import assert from 'assert';
import fs from 'fs';
import {
  validateFixablyFile,
  reconcileFixablyMultiFile,
  compactFixablySnapshot,
  hydrateFixablySnapshot,
  isFixablyDcSite,
  inferDcAssignmentFromStockName
} from '../utils/fixablyInventoryEngine.js';
import {
  filterAvailableDcInStockUnits,
  compactInventoryUnit,
  expandInventoryUnit
} from '../utils/appContextHelpers.js';
import { normalizeInventoryUnits } from '../utils/partResolver.js';
import { matchAndReconcileKgbConsumption } from '../utils/kgbConsumptionEngine.js';
import { defaultPartsCatalog } from '../data/defaultCatalog.js';

console.log('========================================================================');
console.log('TEST SUITE: Fixably Inventory Value.csv Central DC Stock Ingestion');
console.log('========================================================================\n');

const mockSites = [
  { id: '2cf62bf6-14cf-4d31-838e-9bff43fb9018', code: 'DC-MDC', name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center', is_dc: true },
  { id: 'site-gl5-uuid', code: 'ASP GL5', name: 'MOBILECARE - GLORIETTA 5', is_dc: false },
  { id: 'site-ver-uuid', code: 'ASP VN', name: 'MOBILECARE - VERTIS NORTH', is_dc: false },
  { id: 'site-ceb-uuid', code: 'ASP CEB', name: 'MOBILECARE - CEBU', is_dc: false }
];

const sampleInventoryValueCsv = [
  '"Stock Name";"Stock Type";"Part Number";"Part Description";"Part Serial";"Part IMEI";"Last Received Date";"Quantity";"Part Value";"Total Value"',
  // 1. Pre-September 2026 DC stock (2025 & early 2026 aging DC stock)
  '"DC_MSPI-Owned";"Regular";"661-30401";"Display, iPhone 14 Pro Max";"G9P5204N1R314YDAW";"";"2025-08-15";"1";"379.00";"379.00"',
  '"DC_MSPI-Owned";"Regular";"661-30397";"Battery, iPhone 14 Pro Max";"F8Y5112C5VEQ687DC";"";"2026-02-14";"1";"99.00";"99.00"',
  // 2. Alternative DC naming & assignment tags (MDC, CRBR, SVNR, Transfer)
  '"MDC_MSPI-Owned";"Regular";"661-35694";"Battery, iPhone 15 Pro";"F8Y6011A991MDC001";"";"2026-11-20";"1";"99.00";"99.00"',
  '"DC_CRBR";"Regular";"661-21988";"Display, iPhone 13";"G9Q4255XFS8CRBR01";"";"2026-10-05";"1";"279.00";"279.00"',
  '"DC_SVNR";"Regular";"661-21991";"Battery, iPhone 13";"F8Y4255XFS8SVNR01";"";"2026-10-12";"1";"89.00";"89.00"',
  // 3. Unserialized DC row with Quantity = 3 (must expand to 3 units and never be dropped!)
  '"DC_MSPI-Owned";"Regular";"923-08090";"Adhesive, Display, iPhone 14 Pro";"";"";"2026-07-01";"3";"12.00";"36.00"',
  // 4. Placeholder serial DC row ("NOT VISIBLE")
  '"Distribution Center";"Regular";"661-44954";"Battery, iPhone 16 Pro Max";"NOT VISIBLE";"";"2026-06-18";"1";"119.00";"119.00"',
  // 5. Retail branch rows (Metro Manila + Provincial)
  '"GL5_MSPI-Owned";"Regular";"661-30373";"Battery, iPhone 14";"F8YGL50000000001";"";"2026-05-10";"1";"99.00";"99.00"',
  '"VER_MSPI-Owned";"Regular";"661-35885";"Battery, iPhone 15";"F8YVER0000000001";"";"2026-09-01";"1";"99.00";"99.00"',
  '"CEB-MSPI-Owned";"Regular";"661-22294";"Battery, iPhone 13 Pro Max";"F8YCEB0000000001";"";"2026-04-22";"1";"89.00";"89.00"'
].join('\n');

// Same-day historical transfer for G9P5204N1R314YDAW (2025-08-15) MUST NOT steal active DC stock!
// Return-to-DC transfer for F8YGL50000000001 (2026-11-25 > 2026-05-10) SHOULD relocate it back to DC!
const sampleTransfersCsv = [
  'Custom reports - Stock Transfers,,,,,,,,',
  'Transfer Received Date,From Stock,To Stock,Product Code,Product Name,Transfer Quantity,Serial Number,IMEI Number,Transfer Value',
  '2025-08-15,DC_MSPI-Owned,VER_MSPI-Owned,661-30401,"Display, iPhone 14 Pro Max",1,G9P5204N1R314YDAW,,379.00',
  '2026-11-25,GL5_MSPI-Owned,DC_MSPI-Owned,661-30373,"Battery, iPhone 14",1,F8YGL50000000001,,99.00'
].join('\n');

// Historical KGB row older than DC received date (2026-01-10 < 2026-02-14) MUST NOT consume returned DC unit!
const sampleKgbCsv = [
  'Order ID,Location Name,GSX Repair Number,GSX Repair Strategy,Current GSX Status,Repair Closed Date,Product Code,Product Description,Product KGB,Product KBB',
  'ORD-1001,MOBILECARE - GLORIETTA 5,G600001,Carry-In,SCOM,2026-01-10,661-30397,"Battery, iPhone 14 Pro Max",F8Y5112C5VEQ687DC,F8YOLDKBB001'
].join('\n');

// 1. Validate Slot 1 File Breakdown (DC vs Branch Counts)
const validation = await validateFixablyFile(sampleInventoryValueCsv, 'site_stock');
assert.strictEqual(validation.valid, true, 'Slot 1 validation must succeed');
assert.strictEqual(validation.rowCount, 12, 'Total expanded unit count must be 12 (9 DC + 3 Branch)');
assert.strictEqual(validation.validationDetails.dcUnitsCount, 9, 'Slot 1 validator must detect 9 raw DC units');
assert.strictEqual(validation.validationDetails.branchUnitsCount, 3, 'Slot 1 validator must detect 3 raw Branch units');
assert.strictEqual(validation.validationDetails.hasDcStock, true, 'hasDcStock flag must be true');
console.log('  ✓ PASS: Slot 1 file validator accurately separates Central DC vs Branch stock counts');

// 2. Multi-File Reconciliation (DC Protection + Return-to-DC Relocation + Quantity Expansion)
const reconciled = await reconcileFixablyMultiFile({
  siteStockContent: sampleInventoryValueCsv,
  kgbUsedContent: sampleKgbCsv,
  stockTransferContent: sampleTransfersCsv,
  options: { sites: mockSites, currentDate: new Date('2026-11-29T00:00:00Z'), expandQuantity: true }
});
assert.strictEqual(reconciled.success, true, 'Multi-file reconciliation must succeed');
assert.strictEqual(reconciled.items.length, 12, 'All 12 units (serialized + unserialized qty=3) must be preserved');

const dcItems = reconciled.items.filter(it => isFixablyDcSite(it));
const branchItems = reconciled.items.filter(it => !isFixablyDcSite(it));
// 9 raw DC units + 1 Return-to-DC unit (F8YGL50000000001) = 10 DC units, 2 Branch units!
assert.strictEqual(dcItems.length, 10, `Expected 10 reconciled DC units (9 raw + 1 Return-to-DC), got ${dcItems.length}`);
assert.strictEqual(branchItems.length, 2, `Expected 2 remaining Branch units, got ${branchItems.length}`);
assert.strictEqual(reconciled.globalMetrics.dcUnitsCount, 10, 'globalMetrics.dcUnitsCount must equal 10');
assert.strictEqual(reconciled.globalMetrics.branchUnitsCount, 2, 'globalMetrics.branchUnitsCount must equal 2');

const crbrUnit = dcItems.find(it => it.serialNumber === 'G9Q4255XFS8CRBR01');
const svnrUnit = dcItems.find(it => it.serialNumber === 'F8Y4255XFS8SVNR01');
assert.strictEqual(crbrUnit?.dcAssignment, 'DC - CRBR', 'DC_CRBR stock name must infer DC - CRBR assignment');
assert.strictEqual(svnrUnit?.dcAssignment, 'SVNR - Service Non-Repair', 'DC_SVNR stock name must infer SVNR assignment');
assert.strictEqual(inferDcAssignmentFromStockName('DC_Transfer'), 'Transfer Parts', 'DC_Transfer must infer Transfer Parts');
console.log('  ✓ PASS: Multi-file reconciliation preserves same-day DC stock, relocates Return-to-DC, and infers DC tags');

// 3. Compact & Hydrate Round-Trip Fidelity
const compactedSnap = compactFixablySnapshot(reconciled);
const hydratedSnap = hydrateFixablySnapshot(compactedSnap, mockSites);
assert.strictEqual(hydratedSnap.globalMetrics.dcUnitsCount, 10, 'Hydrated snapshot must preserve 10 DC units');
const hydratedDcSite = hydratedSnap.sites.find(s => isFixablyDcSite(s));
assert.ok(hydratedDcSite, 'Hydrated snapshot sites must include Central DC site summary');
assert.strictEqual(hydratedDcSite.siteId, '2cf62bf6-14cf-4d31-838e-9bff43fb9018', 'Hydrated DC site must bind to real Supabase DC UUID');
console.log('  ✓ PASS: Compact/hydrate snapshot round-trip preserves DC metrics and Supabase DC UUID');

// 4. Simulate App Inventory Sync (including unserialized synthetic tracking IDs, pre-Sept 2026 dates, & KGB protection)
const seenSn = new Map();
const appSyncedUnits = hydratedSnap.items.map((it, idx) => {
  const isDc = isFixablyDcSite(it);
  const cleanPn = it.partNumber;
  let sn = String(it.serialNumber || '').trim().toUpperCase();
  let isUnserialized = false;
  if (!sn || ['NOT VISIBLE', 'N/A', 'NONE', 'UNKNOWN'].includes(sn)) {
    sn = `FIX-${isDc ? 'DC' : it.siteCode}-${cleanPn}-R${it.rowIndex ?? (idx + 1)}`;
    isUnserialized = true;
  }
  if (seenSn.has(sn)) {
    const c = seenSn.get(sn) + 1;
    seenSn.set(sn, c);
    sn = `${sn}-DUP${c}`;
  } else {
    seenSn.set(sn, 1);
  }
  return {
    id: `unit-fixably-${sn}`,
    part_id: `part-${cleanPn}`,
    part_number: cleanPn,
    description: it.description,
    serial_number: sn,
    is_unserialized: isUnserialized,
    is_fixably_synced: true,
    source: 'fixably_inventory_value',
    current_site_id: isDc ? '2cf62bf6-14cf-4d31-838e-9bff43fb9018' : it.siteId,
    site_code: isDc ? 'DC-MDC' : it.siteCode,
    site_name: isDc ? 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center' : it.siteName,
    intake_assignment: isDc ? (it.dcAssignment || 'MDC - Forecasting') : `${it.siteCode} Stock`,
    status: 'in_stock',
    received_at: it.lastReceivedDate,
    stocking_price: it.partValue,
    updated_at: '2026-11-29T11:30:00.000Z'
  };
});

// Verify KGB reconciliation does NOT mark returned DC unit (received 2026-02-14 > KGB closed 2026-01-10) as used
const kgbCheck = matchAndReconcileKgbConsumption({
  kgbRecords: [{
    orderId: 'ORD-1001',
    rawLocation: 'MOBILECARE - GLORIETTA 5',
    gsxRepairNumber: 'G600001',
    repairClosedDate: '2026-01-10',
    productCode: '661-30397',
    productDescription: 'Battery, iPhone 14 Pro Max',
    productKgb: 'F8Y5112C5VEQ687DC',
    productKbb: 'F8YOLDKBB001'
  }],
  inventoryUnits: appSyncedUnits,
  fixablySnapshot: hydratedSnap,
  repairUsageRecords: [],
  sites: mockSites,
  parts: defaultPartsCatalog
});
const returnedDcUnitAfterKgb = kgbCheck.updatedInventoryUnits.find(u => u.serial_number === 'F8Y5112C5VEQ687DC');
assert.strictEqual(returnedDcUnitAfterKgb?.status, 'in_stock', 'Returned DC unit must remain in_stock when received after historical KGB repair date');
console.log('  ✓ PASS: KGB consumption engine protects active Central DC units received after historical repair dates');

// 5. Verify LocalStorage Compact/Expand + filterAvailableDcInStockUnits Parity (DC Overview, Receive Scan-In, Pack Scan-Out)
const compactedLs = appSyncedUnits.map(compactInventoryUnit).map(expandInventoryUnit);
const normalizedUnits = normalizeInventoryUnits(compactedLs, defaultPartsCatalog);

const availableDcUnits = filterAvailableDcInStockUnits({
  inventoryUnits: normalizedUnits,
  activePackDraft: null,
  shipments: [
    // Old completed shipment from Oct 2025 must NOT hide a unit freshly synced in today's Fixably Inventory Value.csv!
    {
      id: 'old-ship-1',
      status: 'received_confirmed',
      received_at: '2025-10-01T10:00:00Z',
      items: [{ serial_number: 'G9P5204N1R314YDAW', part_number: '661-30401' }]
    }
  ],
  sites: mockSites
});
assert.strictEqual(availableDcUnits.length, 10, `All 10 DC units (including 2025/early-2026 & unserialized) must show in DC views, got ${availableDcUnits.length}`);

// Verify active packing draft DOES reserve a unit being actively packed right now
const availableWithActiveDraft = filterAvailableDcInStockUnits({
  inventoryUnits: normalizedUnits,
  activePackDraft: {
    id: 'draft-now',
    status: 'draft',
    updated_at: '2026-11-29T11:00:00Z',
    items: [{ serial_number: 'G9P5204N1R314YDAW', part_number: '661-30401' }]
  },
  shipments: [],
  sites: mockSites
});
assert.strictEqual(availableWithActiveDraft.length, 9, 'Active packing draft must reserve packed DC unit (10 -> 9)');
console.log('  ✓ PASS: filterAvailableDcInStockUnits displays 100% of Fixably DC stock (any year/month + unserialized) and reserves active drafts');

// 6. Verify static source guards in FixablyInventoryDashboard, UnifiedFixablyIngestionCenter, useInventory, and AppContext
const dashSrc = fs.readFileSync(new URL('../components/FixablyInventoryDashboard.jsx', import.meta.url), 'utf8');
const ingestionSrc = fs.readFileSync(new URL('../components/UnifiedFixablyIngestionCenter.jsx', import.meta.url), 'utf8');
const invSrc = fs.readFileSync(new URL('../context/useInventory.js', import.meta.url), 'utf8');
const appCtxSrc = fs.readFileSync(new URL('../context/AppContext.jsx', import.meta.url), 'utf8');

assert.ok(ingestionSrc.includes('replaceExistingDcStock: Boolean(dcItemsInSnapshot.length > 0)'), 'UnifiedFixablyIngestionCenter must reconcile stale DC stock when DC items are in uploaded file');
assert.ok(!dashSrc.includes('centralDcSitesList') && !dashSrc.includes("setSelectedRegion('central_dc')"), 'FixablyInventoryDashboard must NOT render Central DC Warehouse region tab or stock pool');
assert.ok(dashSrc.includes('!isFixablyDcSite(it)'), 'FixablyInventoryDashboard must filter out Central DC items from branch views');
assert.ok(invSrc.includes('INTAKE-DIRECT-FIXABLY-DC'), 'useInventory must sync Fixably DC snapshot into DC Stock Records');
assert.ok(appCtxSrc.includes('fixablyDcItems'), 'AppContext must auto-hydrate Fixably DC stock on boot');
console.log('  ✓ PASS: Source-level safeguards verified across FixablyInventoryDashboard, useInventory, and AppContext');

console.log('\n========================================================================');
console.log('ALL FIXABLY CENTRAL DC STOCK INGESTION TESTS PASSED (100%)!');
console.log('========================================================================');

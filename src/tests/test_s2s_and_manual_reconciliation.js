import assert from 'assert';
import fs from 'fs';
import {
  generateNextSiteTransferRef,
  validateSiteTransferPayload,
  applyS2STransferToUnits
} from '../utils/siteToSiteTransferEngine.js';
import {
  VERIFICATION_STATUS,
  reconcileManualStockAgainstInventoryValue,
  reconcileManualUsageAgainstKgbUsed,
  computeBranchComplianceScorecard
} from '../utils/manualReconciliationEngine.js';
import { matchAndReconcileKgbConsumption, parseKgbUsedFile } from '../utils/kgbConsumptionEngine.js';

console.log('========================================================================');
console.log('TEST SUITE: Site-to-Site Transfers & Manual Entry Reconciliation');
console.log('========================================================================');

const sites = [
  { id: 'site-dc', code: 'DC-MDC', name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center', is_dc: true },
  { id: 'site-vn', code: 'ASP VN', name: 'MOBILECARE - VERTIS NORTH', is_dc: false },
  { id: 'site-nes', code: 'ASP NES', name: 'MOBILECARE - NORTHEAST SQUARE', is_dc: false },
  { id: 'site-rm', code: 'APP RM', name: 'MOBILECARE - APP MAGNOLIA', is_dc: false },
  { id: 'site-fes', code: 'APP FES', name: 'MOBILECARE - APP FESTIVAL MALL', is_dc: false }
];

// ── 1. Site-to-Site Transfer Reference & Lifecycle ──────────────────────────
const ref1 = generateNextSiteTransferRef([], new Date('2026-12-21T09:00:00Z'));
assert.strictEqual(ref1, 'STS#122126A', 'S2S reference must use STS# prefix (distinct from DCOWNED#)');
assert.ok(!ref1.startsWith('DCOWNED'), 'S2S reference must never start with DCOWNED');
const ref2 = generateNextSiteTransferRef([{ transfer_ref: ref1 }], new Date('2026-12-21T09:00:00Z'));
assert.strictEqual(ref2, 'STS#122126B', 'Subsequent same-day S2S reference increments letter suffix');

const sameSiteCheck = validateSiteTransferPayload({
  originSite: sites[1],
  destinationSite: sites[1],
  items: [{ serial_number: 'BAT13VN001' }]
});
assert.strictEqual(sameSiteCheck.valid, false, 'Origin and destination sites cannot be identical');

const initialUnits = [
  {
    id: 'unit-bat13-1',
    part_number: '661-21994',
    description: 'Battery, iPhone 13',
    serial_number: 'BAT13VN001',
    current_site_id: 'site-vn',
    site_code: 'ASP VN',
    site_name: 'MOBILECARE - VERTIS NORTH',
    status: 'in_stock',
    current_owner: 'VN_MSPI-OWNED'
  }
];

const s2sTransfer = {
  id: 's2s-test-1',
  transfer_ref: ref1,
  origin_site_id: 'site-vn',
  origin_site_code: 'ASP VN',
  origin_site_name: 'MOBILECARE - VERTIS NORTH',
  destination_site_id: 'site-nes',
  destination_site_code: 'ASP NES',
  destination_site_name: 'MOBILECARE - NORTHEAST SQUARE',
  received_by_name: 'Janna',
  received_date: '2026-12-21',
  items: [{ unit_id: 'unit-bat13-1', part_number: '661-21994', serial_number: 'BAT13VN001', description: 'Battery, iPhone 13' }]
};

const afterCreate = applyS2STransferToUnits(initialUnits, s2sTransfer, 'create');
assert.strictEqual(afterCreate[0].status, 'packed', 'Initiating S2S transfer packs/reserves unit at origin site');

const afterDispatch = applyS2STransferToUnits(afterCreate, s2sTransfer, 'dispatch');
assert.strictEqual(afterDispatch[0].status, 'in_transit', 'Dispatching S2S transfer marks unit in_transit');

const afterReceive = applyS2STransferToUnits(afterDispatch, s2sTransfer, 'confirm_receive', { actorName: 'Janna' });
assert.strictEqual(afterReceive[0].status, 'in_stock', 'Confirming S2S receipt restores in_stock at destination');
assert.strictEqual(afterReceive[0].site_code, 'ASP NES', 'Confirmed S2S unit moves to NES Stock On Hand');
assert.strictEqual(afterReceive[0].current_owner, 'NES_MSPI-OWNED', 'Confirmed S2S unit updates owner to NES');
assert.strictEqual(afterReceive[0].recorded_by_name, 'Janna', 'Confirmed S2S receipt records receiver attribution');

const afterDcDelete = applyS2STransferToUnits(afterReceive, s2sTransfer, 'rollback');
assert.strictEqual(afterDcDelete[0].site_code, 'ASP VN', 'DC rollback restores unit cleanly to origin site');
assert.strictEqual(afterDcDelete[0].status, 'in_stock', 'DC rollback sets origin unit back to in_stock');
console.log('  ✓ PASS: Site-to-Site transfer lifecycle (STS# ref, pack, dispatch, confirm receipt -> receiver stock, DC rollback)');

// ── 2. Verify Manual Stock-In against Custom reports - Inventory Value.csv (or inline fixture matching exact format) ──
const invCsvFallback = [
  '"Stock Name";"Stock Type";"Part Number";"Part Description";"Part Serial";"Part IMEI";"Last Received Date";"Quantity";"Part Value";"Total Value"',
  '"VER_MSPI-Owned";"Regular";"661-11232";"Display, iPhone XR";"C3F3206G03LJLNMAK";"";"2025-08-15";"1";"199.00";"199.00"',
  '"VER_MSPI-Owned";"Regular";"661-11232";"Display, iPhone XR";"C3F3206G0MBJLNMA8";"";"2025-08-15";"1";"199.00";"199.00"'
].join('\n');
const invCsvText = fs.existsSync('Custom reports - Inventory Value.csv')
  ? fs.readFileSync('Custom reports - Inventory Value.csv', 'utf8')
  : invCsvFallback;
const invLines = invCsvText.split(/\r?\n/).filter(Boolean).slice(1, 30);
const parsedInvItems = invLines.map((line) => {
  const cols = line.split(';').map((c) => c.replace(/^"|"$/g, '').trim());
  return {
    originalStockName: cols[0],
    stockType: cols[1],
    partNumber: cols[2],
    description: cols[3],
    serialNumber: cols[4],
    imei: cols[5],
    lastReceivedDate: cols[6],
    quantity: Number(cols[7]) || 1,
    partValue: Number(cols[8]) || 0
  };
});

const realSerializedRow = parsedInvItems.find((r) => r.serialNumber && r.serialNumber.length > 5);
assert.ok(realSerializedRow, 'Real Inventory Value CSV must contain serialized sample row');

const manualUnitsToCheck = [
  {
    id: 'u-janna-match',
    serial_number: realSerializedRow.serialNumber,
    part_number: realSerializedRow.partNumber,
    site_code: 'ASP VN',
    stock_name: realSerializedRow.originalStockName,
    status: 'in_stock',
    is_manual_pmg_record: true,
    manual_entry_type: 'stock_in',
    recorded_by_name: 'Janna'
  },
  {
    id: 'u-janna-mismatch',
    serial_number: parsedInvItems.find((r) => r.serialNumber && r.serialNumber !== realSerializedRow.serialNumber).serialNumber,
    part_number: '661-WRONG99',
    site_code: 'ASP NES',
    status: 'in_stock',
    is_manual_pmg_record: true,
    manual_entry_type: 'stock_in',
    recorded_by_name: 'Janna'
  },
  {
    id: 'u-janna-missing',
    serial_number: 'MANUALNOTINCSV999',
    part_number: '661-21994',
    site_code: 'ASP NES',
    status: 'in_stock',
    is_manual_pmg_record: true,
    manual_entry_type: 'stock_in',
    recorded_by_name: 'Janna'
  }
];

const invReconcile = reconcileManualStockAgainstInventoryValue({
  existingUnits: manualUnitsToCheck,
  incomingFixablyItems: parsedInvItems,
  sites
});
assert.strictEqual(invReconcile.summary.verifiedMatch, 1, 'Matching manual stock entry verified against Inventory Value CSV');
assert.strictEqual(invReconcile.summary.mismatch, 1, 'Mismatched manual stock entry flagged with diff');
assert.strictEqual(invReconcile.summary.notInReport, 1, 'Manual stock entry absent from Inventory Value CSV flagged as not_in_report');
console.log('  ✓ PASS: Manual Stock-In verification against real Custom reports - Inventory Value.csv (Verified, Mismatch, Not-in-Report)');

// ── 3. Verify Manual Part-Used against Custom reports - GSX KBB KGBs Used.csv (or inline fixture matching exact format) ──
const kgbCsvFallback = [
  '"Order id";"Location Name";"GSX Repair Number";"GSX Repair Strategy";"Current GSX Status";"Repair Closed Date";"Product Code";"Product Description";"Product KGB";"Product KBB"',
  '"20006894";"MOBILECARE - APP MAGNOLIA";"G670722470";"CIN";"SCOM";"2026-05-05";"661-22309";"Display, iPhone 13 Pro Max";"G9P5265M0QNPQCLA0";"G9P5223MGSBPQCLA3"',
  '"20010735";"MOBILECARE - APP FESTIVAL MALL";"G706274047";"CIN";"SPCM";"2026-04-04";"661-25799";"Display, Starlight";"F0Y543201Q71J88AY";"GMG3244033J1J88A3"'
].join('\n');
const kgbCsvSample = fs.existsSync('Custom reports - GSX KBB  KGBs Used (1).csv')
  ? fs.readFileSync('Custom reports - GSX KBB  KGBs Used (1).csv', 'utf8').split(/\r?\n/).slice(0, 15).join('\n')
  : kgbCsvFallback;
const parsedKgb = await parseKgbUsedFile(kgbCsvSample);
assert.ok(parsedKgb.success && parsedKgb.records.length > 0, 'Real KGB Used CSV parses cleanly');

const kgbSample1 = parsedKgb.records[0];
const kgbSample2 = parsedKgb.records.find((r) => r.productKgb !== kgbSample1.productKgb);
assert.ok(kgbSample2, 'KGB Used CSV must have at least 2 distinct KGB serials');

const kgbRecResult = matchAndReconcileKgbConsumption({
  kgbRecords: [kgbSample1, kgbSample2],
  inventoryUnits: [
    {
      id: 'u-janna-used-ok',
      serial_number: kgbSample1.productKgb,
      part_number: kgbSample1.productCode,
      site_code: 'APP RM',
      status: 'used',
      work_order_number: kgbSample1.orderId,
      is_manual_pmg_record: true,
      recorded_by_name: 'Janna',
      used_by_name: 'Janna'
    }
  ],
  repairUsageRecords: [
    {
      id: 'usage-janna-1',
      serial_number: kgbSample1.productKgb,
      part_number: kgbSample1.productCode,
      site_code: 'APP RM',
      work_order_number: kgbSample1.orderId,
      is_manual_pmg_record: true,
      recorded_by_name: 'Janna',
      used_by_name: 'Janna'
    }
  ],
  sites,
  parts: [],
  currentUser: { fullName: 'Zhon Manaois', role: 'superadmin' }
});

const jannaVerified = kgbRecResult.newUsageEntries.find((e) => e.serial_number === kgbSample1.productKgb);
assert.ok(jannaVerified, 'Existing manual usage record is verified on KGB Used upload');
assert.strictEqual(jannaVerified.recorded_by_name, 'Janna', 'Original manual recorder name (Janna) is preserved after KGB upload');
assert.strictEqual(jannaVerified.kgb_verification_status, VERIFICATION_STATUS.VERIFIED_MATCH, 'Matching Order # & Part # verified as verified_match');

const unloggedEntry = kgbRecResult.newUsageEntries.find((e) => e.serial_number === kgbSample2.productKgb);
assert.strictEqual(unloggedEntry.kgb_verification_status, VERIFICATION_STATUS.UNRECORDED_BY_BRANCH, 'Unlogged KGB Used row flagged as unrecorded_by_branch');

const mismatchUsageCheck = reconcileManualUsageAgainstKgbUsed({
  existingUsageRecord: {
    part_number: kgbSample1.productCode,
    site_code: 'APP RM',
    work_order_number: 'WRONG-ORDER-999',
    is_manual_pmg_record: true,
    recorded_by_name: 'Janna'
  },
  kgbItem: kgbSample1,
  resolvedSiteCode: 'APP RM',
  sites
});
assert.strictEqual(mismatchUsageCheck.kgb_verification_status, VERIFICATION_STATUS.MISMATCH, 'Wrong Order # triggers KGB mismatch');
assert.ok(mismatchUsageCheck.kgb_verification_diff.includes('Order # mismatch'), 'Mismatch diff explains Order # discrepancy');
console.log('  ✓ PASS: Manual Part-Used verification against real Custom reports - GSX KBB KGBs Used.csv (Preserves Janna, Verified, Mismatch, Unrecorded Gap)');

// ── 4. Branch & User Compliance Scorecard ───────────────────────────────────
const scorecard = computeBranchComplianceScorecard({
  inventoryUnits: [
    {
      id: 's1',
      serial_number: 'SN-NES-1',
      part_number: '661-21994',
      site_code: 'ASP NES',
      status: 'in_stock',
      is_manual_pmg_record: true,
      recorded_by_name: 'Janna',
      inv_value_verification_status: VERIFICATION_STATUS.VERIFIED_MATCH,
      recorded_at: '2026-12-21T08:00:00Z'
    }
  ],
  repairUsageRecords: [jannaVerified, unloggedEntry],
  sites,
  usersList: [
    { id: 'u1', fullName: 'Janna', role: 'parts_management', siteCode: 'ASP NES', isActive: true },
    { id: 'u2', fullName: 'Silent Staff', role: 'parts_management', siteCode: 'APP FES', isActive: true }
  ]
});

const jannaRow = scorecard.userRows.find((u) => u.userName === 'Janna');
const silentRow = scorecard.userRows.find((u) => u.userName === 'Silent Staff');
assert.strictEqual(jannaRow.status, 'Active & Accurate', 'Janna scored Active & Accurate');
assert.strictEqual(silentRow.status, 'Not Updating', 'User with 0 manual entries scored Not Updating');
console.log('  ✓ PASS: User & Branch compliance scorecard distinguishes Active vs. Not Updating staff');

console.log('\n========================================================================');
console.log('ALL S2S TRANSFER & MANUAL RECONCILIATION TESTS PASSED (100%)!');
console.log('========================================================================');

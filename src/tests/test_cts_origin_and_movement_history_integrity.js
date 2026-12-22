import assert from 'assert';
import fs from 'fs';
import {
  normalizeSiteCode,
  resolveUnitOriginInfo,
  resolvePartOwnershipDetails,
  recordPartTransfer,
  mergeTransferHistoryRecords,
  loadLocalTransferHistory
} from '../services/transferHistoryService.js';
import { normalizeInventoryUnits } from '../utils/partResolver.js';
import { resolveSerialFullDetails } from '../utils/serialTracker.js';
import { applyS2STransferToUnits } from '../utils/siteToSiteTransferEngine.js';

console.log('========================================================================');
console.log('TEST SUITE: CTS Original Origin & Complete Part Movement History Integrity');
console.log('========================================================================');

const mockStorage = new Map();
globalThis.localStorage = {
  getItem: (key) => (mockStorage.has(key) ? mockStorage.get(key) : null),
  setItem: (key, val) => mockStorage.set(key, String(val)),
  removeItem: (key) => mockStorage.delete(key),
  clear: () => mockStorage.clear()
};
globalThis.window = { localStorage: globalThis.localStorage };

// 1. Composite CTS origin site normalization
{
  assert.strictEqual(normalizeSiteCode('APP MEG — MOBILECARE - APP MEGAMALL'), 'MEG');
  assert.strictEqual(normalizeSiteCode('APP RM — MOBILECARE - APP MAGNOLIA'), 'RM');
  assert.strictEqual(normalizeSiteCode('APP BHS — MOBILECARE - APP BONIFACIO HIGH STREET'), 'BHS');
  assert.strictEqual(normalizeSiteCode('ASP VN — MOBILECARE - VERTIS NORTH'), 'VN');
  assert.strictEqual(normalizeSiteCode('ASP POD — MOBILECARE - THE PODIUM'), 'POD');
  assert.strictEqual(normalizeSiteCode('MOBILE CARE SERVICES PHILS. INC. - Distribution Center'), 'DC');
  assert.strictEqual(normalizeSiteCode('DC-MDC'), 'DC');
  assert.strictEqual(normalizeSiteCode('Supplier'), 'Supplier');
  // Object guard (must never return "[object Object]")
  assert.strictEqual(normalizeSiteCode({ from_site: 'APP MEG — MOBILECARE - APP MEGAMALL', to_site: 'DC-MDC' }), 'DC');
  console.log('  ✓ PASS: Composite CTS origin labels normalize cleanly to canonical short site codes');
}

// 2. Exact user screenshot bug reproduction (DXQ5723K4D with corrupt legacy object in movement_history)
{
  mockStorage.clear();
  const corruptCtsUnit = {
    id: 'unit-cts-dxq5723k4d',
    part_number: 'ZP661-59822',
    description: 'Space Gray, 256GB, Wi-Fi, iPad Air 13-inch (M4)',
    iphone_model: 'iPad Air 13-inch (M4) Wi-Fi',
    serial_number: 'DXQ5723K4D',
    intake_assignment: 'CTS - Convert to Stock',
    is_cts: true,
    source: 'cts_stock',
    status: 'in_stock',
    current_site_id: 'site-dc',
    site_code: 'DC-MDC',
    site_name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
    cts_origin_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
    cts_repair_id: 'G729045093',
    cts_co_number: 'APL260927032429282',
    cts_ar_number: 'MS002371015',
    cts_stock_type: 'Seed Stock',
    cts_received_date: '2026-12-05',
    received_at: '2026-12-19T08:00:00.000Z',
    received_confirmed_at: '2026-12-19T08:00:00.000Z',
    received_confirmed_by: 'Zhon Manaois',
    created_at: '2026-12-12T08:00:00.000Z',
    current_owner: 'DC_MSPI-OWNED',
    // Exact corrupt shape that produced "DC → [object Object]" & React crash
    movement_history: [
      'DC',
      {
        date: '2026-12-19T08:00:00.000Z',
        from_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
        to_site: 'DC-MDC',
        owner: 'DC-MDC',
        status: 'Confirmed Received at DC',
        by: 'Zhon Manaois',
        notes: 'CTS transfer confirmed received at DC without issues'
      }
    ]
  };

  // A. normalizeInventoryUnits heals movement_history to clean string[] and preserves audit event
  const [healed] = normalizeInventoryUnits([corruptCtsUnit]);
  assert.deepStrictEqual(healed.movement_history, ['MEG', 'DC'], 'Healed movement_history must be ["MEG", "DC"]');
  assert.ok(healed.movement_history.every(x => typeof x === 'string'), 'Every entry in movement_history must be a string');
  assert.strictEqual(healed.transfer_count, 1, 'transfer_count must reflect MEG -> DC transfer');
  assert.ok(Array.isArray(healed.legacy_movement_events) && healed.legacy_movement_events.length === 1, 'Legacy audit event metadata must be preserved');

  // B. resolvePartOwnershipDetails works on BOTH raw corrupt unit AND healed unit
  for (const candidate of [corruptCtsUnit, healed]) {
    const ownership = resolvePartOwnershipDetails(candidate);
    assert.deepStrictEqual(ownership.movementHistory, ['MEG', 'DC']);
    assert.strictEqual(ownership.movementTrail, 'MEG → DC');
    assert.ok(!ownership.movementTrail.includes('[object Object]'), 'Trail must NEVER contain [object Object]');
    assert.strictEqual(ownership.originSiteCode, 'MEG');
    assert.strictEqual(ownership.originSiteName, 'APP MEG — MOBILECARE - APP MEGAMALL');
    assert.strictEqual(ownership.originSourceType, 'CTS Origin Branch');
    assert.strictEqual(ownership.currentOwner, 'DC_MSPI-OWNED');
    assert.strictEqual(ownership.transferCount, 1);
    assert.strictEqual(ownership.transfers.length, 1);
    assert.strictEqual(ownership.transfers[0].from_site_code, 'MEG');
    assert.strictEqual(ownership.transfers[0].to_site_code, 'DC');
    assert.strictEqual(ownership.transfers[0].user_name, 'Zhon Manaois');
  }

  // C. resolveSerialFullDetails produces full dossier with original origin and clean trail
  const dossier = resolveSerialFullDetails('DXQ5723K4D', {
    inventoryUnits: [corruptCtsUnit],
    sites: [
      { id: 'site-dc', code: 'DC-MDC', name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center', is_dc: true },
      { id: 'site-meg', code: 'APP MEG', name: 'MOBILECARE - APP MEGAMALL', is_dc: false }
    ]
  });
  assert.ok(dossier, 'Dossier must resolve DXQ5723K4D');
  assert.deepStrictEqual(dossier.movementHistory, ['MEG', 'DC']);
  assert.strictEqual(dossier.movementTrail, 'MEG → DC');
  assert.strictEqual(dossier.originSiteCode, 'MEG');
  assert.strictEqual(dossier.originSiteName, 'APP MEG — MOBILECARE - APP MEGAMALL');
  assert.strictEqual(dossier.ctsOriginSite, 'APP MEG — MOBILECARE - APP MEGAMALL');
  assert.strictEqual(dossier.ctsRepairId, 'G729045093');
  assert.strictEqual(dossier.ctsCoNumber, 'APL260927032429282');
  assert.strictEqual(dossier.ctsArNumber, 'MS002371015');
  assert.strictEqual(dossier.transferCount, 1);
  assert.strictEqual(dossier.transfers.length, 1);
  console.log('  ✓ PASS: Corrupt DXQ5723K4D CTS record heals cleanly to MEG → DC with full origin & audit trail');
}

// 3. CTS unit with NO embedded object and NO transfer history (only cts_origin_site + ['DC'])
{
  mockStorage.clear();
  const minimalCtsUnit = {
    part_number: 'ZP661-50231',
    serial_number: 'FN0HX99MY4',
    site_code: 'DC-MDC',
    current_site_id: 'site-dc',
    status: 'in_stock',
    is_cts: true,
    intake_assignment: 'CTS - Convert to Stock',
    cts_origin_site: 'APP RM — MOBILECARE - APP MAGNOLIA',
    cts_repair_id: 'G731061795',
    cts_co_number: 'APL261012071032740',
    cts_ar_number: 'MS002365396',
    cts_stock_type: 'Seed Stock',
    cts_received_date: '2026-11-22',
    movement_history: ['DC']
  };

  const ownership = resolvePartOwnershipDetails(minimalCtsUnit);
  assert.deepStrictEqual(ownership.movementHistory, ['RM', 'DC']);
  assert.strictEqual(ownership.movementTrail, 'RM → DC');
  assert.strictEqual(ownership.originSiteCode, 'RM');
  assert.strictEqual(ownership.originSiteName, 'APP RM — MOBILECARE - APP MAGNOLIA');
  assert.strictEqual(ownership.transferCount, 1);
  assert.strictEqual(ownership.transfers[0].from_site_code, 'RM');
  assert.strictEqual(ownership.transfers[0].to_site_code, 'DC');
  assert.ok(ownership.transfers[0].notes.includes('G731061795'), 'Synthesized CTS transfer must include Repair ID');
  console.log('  ✓ PASS: Minimal CTS unit with only cts_origin_site reconstructs RM → DC origin trail');
}

// 4. Multi-hop CTS lifecycle: MEG (CTS Origin) -> DC -> POD (Outbound Shipment) -> BHS (S2S Transfer)
{
  mockStorage.clear();
  const sn = 'CTS-MULTI-HOP-01';
  recordPartTransfer({
    partNumber: '661-30373',
    serialNumber: sn,
    fromSiteCode: 'DC',
    toSiteCode: 'POD',
    transferType: 'Transfer',
    manifestRef: 'DCSSR#1024',
    transferDate: '2026-12-20T09:00:00.000Z'
  });
  recordPartTransfer({
    partNumber: '661-30373',
    serialNumber: sn,
    fromSiteCode: 'POD',
    toSiteCode: 'BHS',
    transferType: 'Site-to-Site Transfer',
    manifestRef: 'STS#122126A',
    transferDate: '2026-12-21T14:00:00.000Z'
  });

  const multiHopUnit = {
    part_number: '661-30373',
    serial_number: sn,
    site_code: 'APP BHS',
    current_site_id: 'site-bhs',
    status: 'in_stock',
    is_cts: true,
    cts_origin_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
    cts_received_date: '2026-12-10',
    received_confirmed_at: '2026-12-18T10:00:00.000Z'
  };

  const ownership = resolvePartOwnershipDetails(multiHopUnit);
  assert.deepStrictEqual(ownership.movementHistory, ['MEG', 'DC', 'POD', 'BHS']);
  assert.strictEqual(ownership.movementTrail, 'MEG → DC → POD → BHS');
  assert.strictEqual(ownership.originSiteCode, 'MEG');
  assert.strictEqual(ownership.originSiteName, 'APP MEG — MOBILECARE - APP MEGAMALL');
  assert.strictEqual(ownership.currentOwner, 'BHS_MSPI-OWNED');
  assert.strictEqual(ownership.transferCount, 3);
  console.log('  ✓ PASS: Multi-hop CTS lifecycle preserves full chain MEG → DC → POD → BHS');
}

// 4b. Triple consecutive Site → DC stages (Import On Hold + Revised XLSX + Confirmed at DC) must collapse to single MEG → DC (1 transfer)
{
  mockStorage.clear();
  const tripleObjectUnit = {
    part_number: 'ZP661-59822',
    serial_number: 'DXQ5723K4D',
    site_code: 'DC-MDC',
    current_site_id: 'site-dc',
    status: 'in_stock',
    is_cts: true,
    cts_origin_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
    cts_received_date: '2026-12-05',
    received_confirmed_at: '2026-12-21T07:19:00.000Z',
    received_confirmed_by: 'Zhon Manaois',
    transfer_count: 3,
    movement_history: [
      {
        date: '2026-12-12T08:00:00.000Z',
        from_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
        to_site: 'DC-MDC',
        owner: 'DC_MSPI-OWNED',
        status: 'On Hold (CTS In-Transit to DC)',
        by: 'Zhon Manaois',
        notes: 'Imported via CTS Site Packing List Center (On Hold)'
      },
      {
        date: '2026-12-19T09:00:00.000Z',
        from_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
        to_site: 'DC-MDC',
        owner: 'DC_MSPI-OWNED',
        status: 'Revised via Resubmitted CTS XLSX',
        by: 'Zhon Manaois',
        notes: 'Updated existing On Hold CTS shipment'
      },
      {
        date: '2026-12-21T07:19:00.000Z',
        from_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
        to_site: 'DC-MDC',
        owner: 'DC_MSPI-OWNED',
        status: 'Confirmed Received at DC',
        by: 'Zhon Manaois',
        notes: 'CTS transfer confirmed received at DC without issues'
      }
    ]
  };

  // Also log 3 consecutive MEG -> DC entries in local transfer history (import, revise, confirm)
  recordPartTransfer({
    partNumber: 'ZP661-59822',
    serialNumber: 'DXQ5723K4D',
    fromSiteCode: 'APP MEG — MOBILECARE - APP MEGAMALL',
    toSiteCode: 'DC-MDC',
    transferType: 'CTS Transfer (On Hold)',
    transferDate: '2026-12-12T08:00:00.000Z'
  });
  recordPartTransfer({
    partNumber: 'ZP661-59822',
    serialNumber: 'DXQ5723K4D',
    fromSiteCode: 'APP MEG — MOBILECARE - APP MEGAMALL',
    toSiteCode: 'DC-MDC',
    transferType: 'CTS Transfer (On Hold)',
    transferDate: '2026-12-19T09:00:00.000Z'
  });
  recordPartTransfer({
    partNumber: 'ZP661-59822',
    serialNumber: 'DXQ5723K4D',
    fromSiteCode: 'APP MEG — MOBILECARE - APP MEGAMALL',
    toSiteCode: 'DC-MDC',
    transferType: 'CTS Return to DC',
    transferDate: '2026-12-21T07:19:00.000Z'
  });

  const [healedTriple] = normalizeInventoryUnits([tripleObjectUnit]);
  assert.deepStrictEqual(healedTriple.movement_history, ['MEG', 'DC'], 'Triple CTS legacy objects must normalize to single ["MEG", "DC"]');

  const dossierTriple = resolveSerialFullDetails('DXQ5723K4D', {
    inventoryUnits: [tripleObjectUnit],
    sites: [{ id: 'site-dc', code: 'DC-MDC', name: 'Distribution Center', is_dc: true }]
  });
  assert.deepStrictEqual(dossierTriple.movementHistory, ['MEG', 'DC'], 'Serial dossier must show single MEG → DC');
  assert.strictEqual(dossierTriple.movementTrail, 'MEG → DC');
  assert.strictEqual(dossierTriple.transferCount, 1, 'Consecutive same-leg CTS stages must collapse to 1 physical transfer');
  assert.strictEqual(dossierTriple.transfers.length, 1);
  assert.strictEqual(dossierTriple.transfers[0].transfer_type, 'CTS Return to DC', 'Collapsed transfer must prefer confirmed receipt stage');

  // Already-persisted corrupted string array ['RM', 'DC', 'RM', 'DC', 'RM', 'DC'] must also heal cleanly
  mockStorage.clear();
  const cachedTripleStringUnit = {
    part_number: 'ZP661-50226',
    serial_number: 'DLXYTF2YNJ',
    site_code: 'DC-MDC',
    current_site_id: 'site-dc',
    status: 'in_stock',
    is_cts: true,
    cts_origin_site: 'APP RM — MOBILECARE - APP MAGNOLIA',
    movement_history: ['RM', 'DC', 'RM', 'DC', 'RM', 'DC'],
    transfer_count: 3
  };
  const dossierRm = resolveSerialFullDetails('DLXYTF2YNJ', {
    inventoryUnits: [cachedTripleStringUnit],
    sites: [{ id: 'site-dc', code: 'DC-MDC', name: 'Distribution Center', is_dc: true }]
  });
  assert.deepStrictEqual(dossierRm.movementHistory, ['RM', 'DC'], 'Cached repeated RM -> DC -> RM -> DC -> RM -> DC must heal to ["RM", "DC"]');
  assert.strictEqual(dossierRm.movementTrail, 'RM → DC');
  assert.strictEqual(dossierRm.transferCount, 1);

  // Legitimate round-trip with actual intervening DC -> MEG transfer MUST still be preserved
  mockStorage.clear();
  recordPartTransfer({
    partNumber: 'ZP661-59822',
    serialNumber: 'ROUNDTRIP-01',
    fromSiteCode: 'MEG',
    toSiteCode: 'DC',
    transferType: 'CTS Return to DC',
    transferDate: '2026-12-10T08:00:00.000Z'
  });
  recordPartTransfer({
    partNumber: 'ZP661-59822',
    serialNumber: 'ROUNDTRIP-01',
    fromSiteCode: 'DC',
    toSiteCode: 'MEG',
    transferType: 'Transfer',
    transferDate: '2026-12-15T08:00:00.000Z'
  });
  recordPartTransfer({
    partNumber: 'ZP661-59822',
    serialNumber: 'ROUNDTRIP-01',
    fromSiteCode: 'MEG',
    toSiteCode: 'DC',
    transferType: 'Return',
    transferDate: '2026-12-20T08:00:00.000Z'
  });
  const roundTrip = resolvePartOwnershipDetails({ serial_number: 'ROUNDTRIP-01', site_code: 'DC-MDC', cts_origin_site: 'APP MEG — MOBILECARE - APP MEGAMALL' });
  assert.deepStrictEqual(roundTrip.movementHistory, ['MEG', 'DC', 'MEG', 'DC'], 'Real round-trip with intervening DC → MEG transfer must be preserved');
  assert.strictEqual(roundTrip.transferCount, 3);
  console.log('  ✓ PASS: Triple Site → DC stages collapse to single Site → DC (1 transfer) while preserving real round-trips');
}

// 5. Non-CTS origins (Supplier PO, S2S Transfer, DC-dispatched Branch Stock) & S2S Engine sanitization
{
  mockStorage.clear();
  const poUnit = {
    part_number: '661-30373',
    serial_number: 'PO-UNIT-001',
    site_code: 'DC-MDC',
    po_number: 'PO-2026-088',
    intake_assignment: 'MDC - Forecasting'
  };
  const poOrigin = resolveUnitOriginInfo(poUnit);
  assert.strictEqual(poOrigin.originSiteCode, 'Supplier');
  assert.strictEqual(poOrigin.originSiteName, 'Apple Supplier (PO-2026-088)');

  const s2sUnit = {
    part_number: '661-30373',
    serial_number: 'S2S-UNIT-002',
    site_code: 'ASP NES',
    s2s_origin_site_code: 'ASP VN',
    s2s_transfer_ref: 'STS#122126B',
    status: 'in_stock'
  };
  const s2sOwnership = resolvePartOwnershipDetails(s2sUnit);
  assert.deepStrictEqual(s2sOwnership.movementHistory, ['VN', 'NES']);
  assert.strictEqual(s2sOwnership.originSiteCode, 'VN');
  assert.strictEqual(s2sOwnership.transferCount, 1);

  // S2S confirm_receive sanitizes any legacy object in movement_history
  const s2sUpdated = applyS2STransferToUnits(
    [{
      id: 'u-1',
      serial_number: 'S2S-CLEAN-01',
      cts_origin_site: 'APP MEG — MOBILECARE - APP MEGAMALL',
      movement_history: ['DC', { from_site: 'APP MEG', to_site: 'DC-MDC' }, 'POD']
    }],
    {
      id: 's2s-1',
      transfer_ref: 'STS#122226A',
      origin_site_id: 'site-pod',
      origin_site_code: 'ASP POD',
      origin_site_name: 'MOBILECARE - THE PODIUM',
      destination_site_id: 'site-bhs',
      destination_site_code: 'APP BHS',
      destination_site_name: 'MOBILECARE - APP BONIFACIO HIGH STREET',
      items: [{ serial_number: 'S2S-CLEAN-01' }]
    },
    'confirm_receive'
  );
  assert.deepStrictEqual(s2sUpdated[0].movement_history, ['MEG', 'DC', 'POD', 'BHS']);
  console.log('  ✓ PASS: PO/Supplier, S2S, and multi-hop S2S sanitization all trace original origin cleanly');
}

// 6. Remote transfer history cloud merge deduplication
{
  mockStorage.clear();
  recordPartTransfer({
    partNumber: '661-30373',
    serialNumber: 'MERGE-SN-1',
    fromSiteCode: 'MEG',
    toSiteCode: 'DC',
    transferType: 'CTS Return to DC',
    transferDate: '2026-12-19T08:00:00.000Z'
  });
  const merged = mergeTransferHistoryRecords([
    {
      id: 'remote-dup',
      part_number: '661-30373',
      serial_number: 'MERGE-SN-1',
      from_site_code: 'APP MEG — MOBILECARE - APP MEGAMALL',
      to_site_code: 'DC-MDC',
      transfer_type: 'CTS Return to DC',
      transfer_date: '2026-12-19T08:00:00.000Z'
    },
    {
      id: 'remote-new',
      part_number: '661-30373',
      serial_number: 'MERGE-SN-1',
      from_site_code: 'DC',
      to_site_code: 'POD',
      transfer_type: 'Transfer',
      transfer_date: '2026-12-21T10:00:00.000Z'
    }
  ]);
  assert.strictEqual(merged.length, 2, 'Duplicate remote record must be deduped while preserving unique remote hops');
  assert.strictEqual(loadLocalTransferHistory().length, 2);
  console.log('  ✓ PASS: mergeTransferHistoryRecords merges cloud & local transfer histories cleanly');
}

// 7. Source-level safety verification (no object pushes into movement_history anywhere in useInventory.js)
{
  const invSrc = fs.readFileSync('src/context/useInventory.js', 'utf8');
  assert.ok(!invSrc.includes("status: 'On Hold (CTS In-Transit to DC)'"), 'useInventory must not push object entries into movement_history on CTS import');
  assert.ok(!invSrc.includes("status: 'Confirmed Received at DC'"), 'useInventory must not push object entries into movement_history on CTS confirmation');
  assert.ok(!invSrc.includes("status: existing ? 'Revised via Resubmitted CTS XLSX'"), 'useInventory must not push object entries into movement_history on CTS revision');

  const cloudSrc = fs.readFileSync('src/context/useCloudSync.js', 'utf8');
  assert.ok(cloudSrc.includes("'part_transfer_history_registry'"), 'useCloudSync must sync part_transfer_history_registry');
  assert.ok(cloudSrc.includes('mergeTransferHistoryRecords'), 'useCloudSync must merge remote transfer history');

  const modalSrc = fs.readFileSync('src/components/MovementHistoryModal.jsx', 'utf8');
  assert.ok(modalSrc.includes('effectivePart = targetPart || unit'), 'MovementHistoryModal must support both targetPart and unit props');
  assert.ok(modalSrc.includes('Original Origin:'), 'MovementHistoryModal must display Original Origin');

  const dossierSrc = fs.readFileSync('src/components/SerialDossierModal.jsx', 'utf8');
  assert.ok(dossierSrc.includes('Original Origin:'), 'SerialDossierModal must display Original Origin');
  assert.ok(dossierSrc.includes('sanitizeMovementHistory'), 'SerialDossierModal must sanitize movement history');

  console.log('  ✓ PASS: Source-level invariants verified across useInventory, useCloudSync, MovementHistoryModal, and SerialDossierModal');
}

console.log('========================================================================');
console.log('ALL CTS ORIGIN & COMPLETE PART MOVEMENT HISTORY TESTS PASSED (100%)!');
console.log('========================================================================');

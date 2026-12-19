import assert from 'node:assert';
import fs from 'node:fs';
import {
  isCtsUnit,
  isCtsTransferredToDc,
  isCtsOwnedByUserSite,
  getCtsAccessPolicy,
  getCtsLifecycleStage
} from '../utils/ctsPermissions.js';
import { ROLE_PRESETS } from '../constants/roles.js';

const mockSites = [
  { id: 'uuid-dc', code: 'DC-MDC', name: 'MobileCare - Distribution Center', is_dc: true },
  { id: 'uuid-sms', code: 'ASP SMS', name: "MOBILECARE - S'MAISON", is_dc: false },
  { id: 'uuid-gb3', code: 'APP GB3', name: 'MOBILECARE - APP GREENBELT 3', is_dc: false }
];

const pmgSms = { id: 'u1', role: 'parts_management', siteId: 'uuid-sms', siteCode: 'ASP SMS' };
const supSms = { id: 'u2', role: 'site_supervisor', siteId: 'uuid-sms', siteCode: 'ASP SMS' };
const superadmin = { id: 'u3', role: 'superadmin', siteId: 'uuid-dc', siteCode: 'DC-MDC' };
const admin = { id: 'u4', role: 'admin', siteId: 'uuid-dc', siteCode: 'DC-MDC' };

const ownSiteBranchCts = {
  id: 'c1',
  serial_number: 'SN-OWN-1',
  current_site_id: 'uuid-sms',
  site_code: 'ASP SMS',
  cts_origin_site: 'ASP SMS',
  status: 'in_stock',
  source: 'cts_stock',
  is_cts: true
};

const ownSiteOnHoldCts = {
  id: 'c2',
  serial_number: 'SN-HOLD-1',
  current_site_id: 'uuid-dc',
  site_code: 'DC-MDC',
  cts_origin_site: "ASP SMS — MOBILECARE - S'MAISON",
  status: 'on_hold',
  source: 'cts_stock',
  is_cts: true
};

const otherSiteOnHoldCts = {
  id: 'c2b',
  serial_number: 'SN-HOLD-GB3',
  current_site_id: 'uuid-dc',
  site_code: 'DC-MDC',
  cts_origin_site: 'APP GB3 — MOBILECARE - APP GREENBELT 3',
  status: 'on_hold',
  source: 'cts_stock',
  is_cts: true
};

const otherSiteCts = {
  id: 'c3',
  serial_number: 'SN-GB3-1',
  current_site_id: 'uuid-gb3',
  site_code: 'APP GB3',
  cts_origin_site: 'APP GB3',
  status: 'in_stock',
  source: 'cts_stock',
  is_cts: true
};

const transferredShippedCts = {
  id: 'c4',
  serial_number: 'SN-SHIP-1',
  current_site_id: 'uuid-sms',
  site_code: 'ASP SMS',
  cts_origin_site: 'ASP SMS',
  status: 'shipped',
  source: 'cts_stock',
  is_cts: true
};

const transferredAtDcCts = {
  id: 'c5',
  serial_number: 'SN-DC-1',
  current_site_id: 'uuid-dc',
  site_code: 'DC-MDC',
  cts_origin_site: 'ASP SMS',
  status: 'in_stock',
  source: 'cts_stock',
  is_cts: true
};

const regularPart = {
  id: 'r1',
  serial_number: 'SN-REG-1',
  current_site_id: 'uuid-sms',
  status: 'in_stock',
  intake_assignment: 'MDC - Forecasting'
};

console.log('====================================================');
console.log('TEST SUITE: CTS Monitor PMG & Supervisor Permissions');
console.log('====================================================');

// 1. Detection
assert.strictEqual(isCtsUnit(ownSiteBranchCts), true);
assert.strictEqual(isCtsUnit(regularPart), false);
console.log('  ✓ PASS: isCtsUnit distinguishes CTS vs regular inventory units');

// 2. Own site before transfer -> PMG & Site Supervisor CAN edit, cannot delete
for (const [label, user] of [['PMG', pmgSms], ['Site Supervisor', supSms]]) {
  const p = getCtsAccessPolicy(ownSiteBranchCts, user, mockSites);
  assert.strictEqual(p.canView, true);
  assert.strictEqual(p.canEdit, true, `${label} must edit own-site CTS stock before transfer`);
  assert.strictEqual(p.canDelete, false, `${label} should not permanently delete CTS stock`);
  assert.strictEqual(p.scope, 'own_site_editable');

  const pHold = getCtsAccessPolicy(ownSiteOnHoldCts, user, mockSites);
  assert.strictEqual(pHold.canEdit, true, `${label} can edit own-site on_hold CTS stock before DC confirms receipt`);
  assert.strictEqual(pHold.isLockedAtDc, false, `${label} own-site on_hold CTS must NOT be locked at DC yet`);
  assert.strictEqual(pHold.isOwnSite, true, `${label} own-site on_hold CTS must count under My Site`);

  const pOtherHold = getCtsAccessPolicy(otherSiteOnHoldCts, user, mockSites);
  assert.strictEqual(pOtherHold.canEdit, false, `${label} must NOT edit another site's on_hold CTS stock`);
  assert.strictEqual(pOtherHold.isLockedAtDc, false, `Other site's on_hold CTS must appear under Other Sites, not At DC`);
  assert.strictEqual(pOtherHold.scope, 'other_site_readonly');
}
console.log('  ✓ PASS: PMG & Site Supervisor can edit own-site CTS stock before DC transfer');

// 3. Other site -> View-only
for (const [label, user] of [['PMG', pmgSms], ['Site Supervisor', supSms]]) {
  const p = getCtsAccessPolicy(otherSiteCts, user, mockSites);
  assert.strictEqual(p.canView, true);
  assert.strictEqual(p.canEdit, false, `${label} must NOT edit another site's CTS stock`);
  assert.strictEqual(p.scope, 'other_site_readonly');
}
console.log('  ✓ PASS: Other-site CTS records are strictly view-only for PMG & Supervisor');

// 4. Transferred to DC (shipped OR received at DC) -> Locked for PMG/Supervisor
assert.strictEqual(isCtsTransferredToDc(transferredShippedCts, mockSites), true);
assert.strictEqual(isCtsTransferredToDc(transferredAtDcCts, mockSites), true);
assert.strictEqual(isCtsTransferredToDc(ownSiteBranchCts, mockSites), false);

for (const [label, user] of [['PMG', pmgSms], ['Site Supervisor', supSms]]) {
  for (const unit of [transferredShippedCts, transferredAtDcCts]) {
    const p = getCtsAccessPolicy(unit, user, mockSites);
    assert.strictEqual(p.canView, true, `${label} must still view DC-transferred CTS records`);
    assert.strictEqual(p.canEdit, false, `${label} must NOT edit ${unit.serial_number} after transfer to DC`);
    assert.strictEqual(p.isLockedAtDc, true);
    assert.strictEqual(p.scope, 'dc_locked');
  }
}
console.log('  ✓ PASS: CTS stock transferred to DC is strictly view-only for PMG & Supervisor');

// 5. DC / Superadmin / Admin -> Full control
for (const [label, user] of [['Superadmin', superadmin], ['Admin', admin]]) {
  for (const unit of [ownSiteBranchCts, otherSiteCts, transferredShippedCts, transferredAtDcCts]) {
    const p = getCtsAccessPolicy(unit, user, mockSites);
    assert.strictEqual(p.canView, true);
    assert.strictEqual(p.canEdit, true, `${label} must have edit access to ${unit.serial_number}`);
    assert.strictEqual(p.canDelete, true, `${label} must have delete access to ${unit.serial_number}`);
  }
}
console.log('  ✓ PASS: Superadmin & Admin retain full control over all CTS records');

// 6. Origin ownership check
assert.strictEqual(isCtsOwnedByUserSite(ownSiteBranchCts, pmgSms, mockSites), true);
assert.strictEqual(isCtsOwnedByUserSite(otherSiteCts, pmgSms, mockSites), false);
assert.strictEqual(isCtsOwnedByUserSite(transferredAtDcCts, pmgSms, mockSites), false);
console.log('  ✓ PASS: Ownership helper correctly releases branch ownership once moved to DC');

// 7. Lifecycle stages
assert.strictEqual(getCtsLifecycleStage(ownSiteBranchCts, mockSites), 'branch_stock');
assert.strictEqual(getCtsLifecycleStage(ownSiteOnHoldCts, mockSites), 'on_hold_transit');
assert.strictEqual(getCtsLifecycleStage(transferredShippedCts, mockSites), 'on_hold_transit');
assert.strictEqual(getCtsLifecycleStage(transferredAtDcCts, mockSites), 'dc_received');
console.log('  ✓ PASS: Lifecycle stage classification matches 3-step CTS workflow');

// 8. Role presets, cloud sync PMG allowlist, sidebar, and route wiring
assert.ok(ROLE_PRESETS.parts_management.includes('cts-monitor'));
assert.ok(ROLE_PRESETS.site_supervisor.includes('cts-monitor'));
assert.ok(ROLE_PRESETS.superadmin.includes('cts-monitor'));
assert.ok(ROLE_PRESETS.admin.includes('cts-monitor'));

const cloudSyncSrc = fs.readFileSync('src/context/useCloudSync.js', 'utf8');
const pmgDocBlock = cloudSyncSrc.slice(cloudSyncSrc.indexOf('const PMG_DOC_IDS'), cloudSyncSrc.indexOf('const PMG_HEAVY_IDS'));
assert.ok(pmgDocBlock.includes("'master_cts_stock_registry'"), 'PMG_DOC_IDS must include master_cts_stock_registry');

const sidebarSrc = fs.readFileSync('src/components/PmgSidebar.jsx', 'utf8');
assert.ok(sidebarSrc.includes("id: 'cts-monitor'"), 'PmgSidebar must expose CTS Stock Monitor navigation');

const appSrc = fs.readFileSync('src/App.jsx', 'utf8');
assert.ok(appSrc.includes("case 'cts-monitor':"), 'App.jsx must route cts-monitor to CtsMonitor');

const invSrc = fs.readFileSync('src/context/useInventory.js', 'utf8');
assert.ok(invSrc.includes('getCtsAccessPolicy(existingTarget, currentUser, sites)'), 'useInventory must enforce CTS edit guard');
assert.ok(invSrc.includes("action: 'CTS_STOCK_UPDATED'"), 'useInventory must log immutable CTS_STOCK_UPDATED audit events');
assert.ok(invSrc.includes("action: 'CTS_SUBMITTED_TO_DC'"), 'useInventory must log CTS_SUBMITTED_TO_DC audit events');
assert.ok(invSrc.includes('const submitCtsUnitToDc = async'), 'useInventory must expose submitCtsUnitToDc');

const appCtxSrc = fs.readFileSync('src/context/AppContext.jsx', 'utf8');
assert.ok(appCtxSrc.includes('submitCtsUnitToDc: inventory.submitCtsUnitToDc'), 'AppContext must expose submitCtsUnitToDc');

const dcSidebarSrc = fs.readFileSync('src/components/Sidebar.jsx', 'utf8');
assert.ok(dcSidebarSrc.includes("id: 'cts-monitor'"), 'DC/Superadmin Sidebar must include CTS Stock Monitor link');

const monitorSrc = fs.readFileSync('src/components/CtsMonitor.jsx', 'utf8');
assert.ok(monitorSrc.includes('handleSubmitToDc'), 'CtsMonitor must support branch Submit-to-DC workflow');
assert.ok(monitorSrc.includes('downloadCtsTemplateXLSX'), 'CtsMonitor must allow Supervisor/PMG users to download the CTS XLSX template');

const sqlMigration = fs.readFileSync('src/supabase/cts_pmg_governance_migration.sql', 'utf8');
assert.ok(sqlMigration.includes('enforce_cts_dc_transfer_lock'), 'SQL migration must define enforce_cts_dc_transfer_lock trigger function');
assert.ok(sqlMigration.includes('trg_enforce_cts_dc_transfer_lock'), 'SQL migration must attach BEFORE UPDATE OR DELETE trigger');
assert.ok(sqlMigration.includes('ADD COLUMN IF NOT EXISTS cts_repair_id'), 'SQL migration must add dedicated CTS metadata columns');
assert.ok(sqlMigration.includes('pmg_read_cts_stock_registry'), 'SQL migration must allow PMG/Supervisor SELECT on master_cts_stock_registry');
console.log('  ✓ PASS: Roles, PMG cloud sync allowlist, sidebars, route, edit guard, audit logs, Submit-to-DC, and SQL governance migration are wired');

console.log('====================================================');
console.log('ALL CTS PMG & SUPERVISOR PERMISSION TESTS PASSED');
console.log('====================================================');

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROLE_PRESETS,
  ROLE_OPTIONS,
  getDefaultRolePosition,
  sortUsersDeterministically,
  isSiteSupervisorRole,
  isBranchPortalRole
} from '../constants/roles.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const readSrc = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

console.log('=== Testing Site Supervisor Role, Permissions & Branch Isolation ===\n');

// 1. Role constants & helper verification
console.log('1. Checking ROLE_PRESETS, ROLE_OPTIONS, and role helpers...');
assert.ok(Array.isArray(ROLE_PRESETS.site_supervisor), 'ROLE_PRESETS.site_supervisor must be defined');
assert.ok(ROLE_PRESETS.site_supervisor.includes('request-parts'), 'Site Supervisor must access request-parts');
assert.ok(ROLE_PRESETS.site_supervisor.includes('scan-in'), 'Site Supervisor must access scan-in');
assert.ok(ROLE_PRESETS.site_supervisor.includes('multi-site'), 'Site Supervisor must access multi-site');
assert.ok(ROLE_PRESETS.site_supervisor.includes('consumables-tools'), 'Site Supervisor must access consumables-tools');
assert.ok(ROLE_PRESETS.site_supervisor.includes('user-access'), 'Site Supervisor must access user-access (Site PMG Team)');
assert.ok(ROLE_PRESETS.site_supervisor.includes('feedback'), 'Site Supervisor must access feedback');

// Must NOT have Central DC or Superadmin-only modules
for (const forbidden of ['dashboard', 'forecast', 'orders', 'allocation', 'scan-out', 'shipments', 'all-stocks', 'drive-hub', 'settings', 'audit', 'dc-stock-monitoring']) {
  assert.ok(
    !ROLE_PRESETS.site_supervisor.includes(forbidden),
    `Site Supervisor must NOT include DC/Admin page "${forbidden}"`
  );
}

// PMG Specialist must NOT have user-access
assert.ok(
  !ROLE_PRESETS.parts_management.includes('user-access'),
  'Standard PMG Specialist must NOT have user-access'
);

assert.ok(
  ROLE_OPTIONS.some(o => o.value === 'site_supervisor' && o.label === 'Site Supervisor'),
  'ROLE_OPTIONS must include Site Supervisor'
);
assert.equal(getDefaultRolePosition('site_supervisor'), 'Site Supervisor');
assert.equal(isSiteSupervisorRole('site_supervisor'), true);
assert.equal(isSiteSupervisorRole('parts_management'), false);
assert.equal(isBranchPortalRole('site_supervisor'), true);
assert.equal(isBranchPortalRole('parts_management'), true);
assert.equal(isBranchPortalRole('admin'), false);
assert.equal(isBranchPortalRole('superadmin'), false);
console.log('   PASS: Role presets, options, and helpers are configured properly.');

// 2. Deterministic sorting order
console.log('2. Checking deterministic role hierarchy ordering...');
const sorted = sortUsersDeterministically([
  { id: 'u1', fullName: 'Viewer', role: 'user' },
  { id: 'u2', fullName: 'PMG Staff', role: 'parts_management' },
  { id: 'u3', fullName: 'Branch Lead', role: 'site_supervisor' },
  { id: 'u4', fullName: 'DC Admin', role: 'admin' },
  { id: 'u5', fullName: 'Root Superadmin', role: 'superadmin' }
]);
assert.deepEqual(
  sorted.map(u => u.role),
  ['superadmin', 'admin', 'site_supervisor', 'parts_management', 'user'],
  'Role hierarchy must place site_supervisor above parts_management and below admin'
);
console.log('   PASS: Role hierarchy ordering verified.');

// 3. Simulated Site Supervisor authorization matrix (mirroring useUserManagement.js)
console.log('3. Checking Site Supervisor branch-scoped management guard logic...');
const isDcSite = (siteId) => {
  const s = String(siteId || '').toLowerCase();
  return s === 'site-dc' || s === 'dc' || s === 'dc-mdc';
};
const canSiteSupervisorManageTarget = (caller, targetRole, targetSiteId) => {
  if (!caller || String(caller.role || '').toLowerCase() !== 'site_supervisor') return false;
  if (String(targetRole || '').toLowerCase() !== 'parts_management') return false;
  if (!caller.siteId || isDcSite(caller.siteId)) return false;
  if (!targetSiteId || isDcSite(targetSiteId)) return false;
  return String(caller.siteId).toLowerCase() === String(targetSiteId).toLowerCase();
};

const supervisorNes = { id: 'sup-nes', role: 'site_supervisor', siteId: 'site-nes' };
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'parts_management', 'site-nes'), true, 'Must allow managing PMG at own branch');
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'parts_management', 'site-anx'), false, 'Must block managing PMG at another branch');
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'parts_management', 'site-dc'), false, 'Must block Central DC assignment');
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'site_supervisor', 'site-nes'), false, 'Must block managing another Site Supervisor');
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'admin', 'site-nes'), false, 'Must block role escalation to Admin');
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'superadmin', 'site-nes'), false, 'Must block role escalation to Superadmin');
assert.equal(canSiteSupervisorManageTarget(supervisorNes, 'user', 'site-nes'), false, 'Must block managing non-PMG accounts');
console.log('   PASS: All positive and negative Site Supervisor boundary checks passed.');

// 4. Static wiring verification across key modules
console.log('4. Verifying static wiring across Auth, User Management, Cloud Sync, Sidebar, Header, and UI...');
const authSrc = readSrc('src/context/useAuth.js');
assert.ok(authSrc.includes("'site_supervisor'") && authSrc.includes('ROLE_PRESETS.site_supervisor'), 'useAuth.js must handle site_supervisor in canAccess & login');

const userMgmtSrc = readSrc('src/context/useUserManagement.js');
assert.ok(userMgmtSrc.includes('canSiteSupervisorManageTarget'), 'useUserManagement.js must enforce canSiteSupervisorManageTarget');
assert.ok(userMgmtSrc.includes("role === 'site_supervisor'"), 'useUserManagement.js must enforce branch requirement & enum fallback for site_supervisor');

const cloudSyncSrc = readSrc('src/context/useCloudSync.js');
assert.ok(cloudSyncSrc.includes("role === 'site_supervisor'"), 'useCloudSync.js must scope branch sync & allow user-access table sync for site_supervisor');

const appSrc = readSrc('src/App.jsx');
assert.ok(appSrc.includes("currentUser?.role === 'site_supervisor'"), 'App.jsx must route site_supervisor through PmgSidebar and branch portal layout');

const pmgSidebarSrc = readSrc('src/components/PmgSidebar.jsx');
assert.ok(pmgSidebarSrc.includes('isSiteSupervisor'), 'PmgSidebar.jsx must render Site Supervisor navigation & badge');
assert.ok(pmgSidebarSrc.includes('Site PMG Team'), 'PmgSidebar.jsx must expose Site PMG Team nav item');

const headerSrc = readSrc('src/components/Header.jsx');
assert.ok(headerSrc.includes('Site PMG Team Management'), 'Header.jsx must display Site PMG Team Management title for site_supervisor');

const uamSrc = readSrc('src/components/UserAccessManagement.jsx');
assert.ok(uamSrc.includes('isSiteSupervisor'), 'UserAccessManagement.jsx must support dual-mode Site Supervisor oversight');
assert.ok(uamSrc.includes('scopedUsersList'), 'UserAccessManagement.jsx must strictly scope visible users for Site Supervisors');
assert.ok(uamSrc.includes('Add PMG Staff'), 'UserAccessManagement.jsx must show Add PMG Staff button for Site Supervisors');
assert.ok(!uamSrc.includes('in PostgreSQL'), 'UserAccessManagement.jsx must use user-friendly non-database wording');

const migrationSrc = readSrc('src/supabase/add_site_supervisor_role.sql');
assert.ok(migrationSrc.includes("ADD VALUE IF NOT EXISTS 'site_supervisor'"), 'SQL migration must safely add site_supervisor to user_role enum');
assert.ok(!migrationSrc.includes('CREATE POLICY "site_supervisors_manage_own_branch_pmg"'), 'SQL migration must NOT create a recursive policy on public.profiles');
assert.ok(migrationSrc.includes('CREATE OR REPLACE FUNCTION public.admin_provision_user'), 'SQL migration must upgrade admin_provision_user for Site Supervisors');
assert.ok(migrationSrc.includes("SET statement_timeout = '15s'"), 'SQL migration RPCs must set explicit statement_timeout');
assert.ok(migrationSrc.includes("p.proname IN ('admin_provision_user'"), 'SQL migration must drop every stale overload of the admin user RPCs');
assert.ok(migrationSrc.includes("set_config('mdc.allow_profile_override', 'on', true)"), 'SQL migration must set mdc.allow_profile_override to bypass silent-ignore trigger');

console.log('   PASS: All source wiring assertions verified.');
console.log('\nALL SITE SUPERVISOR ROLE & RBAC TESTS PASSED!');

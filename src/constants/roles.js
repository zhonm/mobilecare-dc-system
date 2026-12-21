export const ROLE_PRESETS = {
  superadmin: ['dashboard', 'pmg-dashboard', 'supervisor-dashboard', 'import', 'forecast', 'orders', 'scan-in', 'intake-records', 'allocation', 'scan-out', 'shipments', 'site-to-site-transfers', 'branch-compliance', 'site-transfers-fifo', 'dc-stock-monitoring', 'cts-monitor', 'forecast-reports', 'audit', 'settings', 'user-access', 'request-parts', 'all-stocks', 'multi-site', 'consumables-tools', 'consumables-receiving', 'consumables-shipping', 'consumables-history', 'feedback', 'drive-hub'],
  admin: ['dashboard', 'forecast', 'allocation', 'scan-in', 'intake-records', 'scan-out', 'shipments', 'site-to-site-transfers', 'branch-compliance', 'site-transfers-fifo', 'dc-stock-monitoring', 'cts-monitor', 'forecast-reports', 'orders', 'audit', 'request-parts', 'multi-site', 'consumables-tools', 'consumables-receiving', 'consumables-shipping', 'consumables-history', 'feedback'],
  user: ['dashboard', 'forecast', 'allocation', 'forecast-reports', 'site-transfers-fifo', 'dc-stock-monitoring', 'orders', 'audit', 'consumables-tools', 'consumables-history', 'feedback'],
  site_supervisor: ['supervisor-dashboard', 'request-parts', 'scan-in', 'site-to-site-transfers', 'multi-site', 'cts-monitor', 'consumables-tools', 'consumables-receiving', 'consumables-shipping', 'consumables-history', 'user-access', 'feedback'],
  parts_management: ['pmg-dashboard', 'request-parts', 'scan-in', 'site-to-site-transfers', 'multi-site', 'cts-monitor', 'consumables-tools', 'consumables-receiving', 'consumables-shipping', 'consumables-history', 'feedback'],
  // Legacy aliases
  warehouse_staff: ['dashboard', 'scan-in', 'intake-records', 'allocation', 'scan-out', 'shipments', 'site-to-site-transfers', 'branch-compliance', 'site-transfers-fifo', 'dc-stock-monitoring', 'cts-monitor', 'forecast-reports', 'request-parts', 'multi-site', 'consumables-tools', 'consumables-receiving', 'consumables-shipping', 'consumables-history', 'feedback'],
  site_staff: ['request-parts', 'scan-in', 'multi-site', 'cts-monitor', 'dashboard', 'forecast', 'allocation', 'shipments', 'site-transfers-fifo', 'dc-stock-monitoring', 'forecast-reports', 'consumables-tools', 'consumables-history', 'feedback'],
  management_viewer: ['dashboard', 'forecast', 'allocation', 'site-transfers-fifo', 'dc-stock-monitoring', 'cts-monitor', 'forecast-reports', 'audit', 'consumables-tools', 'consumables-history', 'feedback']
};

/**
 * Returns true if the role or user object is a Site Supervisor.
 */
export function isSiteSupervisorRole(roleOrUser) {
  const r = typeof roleOrUser === 'string' ? roleOrUser : roleOrUser?.role;
  return String(r || '').trim().toLowerCase() === 'site_supervisor';
}

/**
 * Returns true if the role or user object operates inside the branch-scoped PMG / Site Supervisor portal.
 */
export function isBranchPortalRole(roleOrUser) {
  const r = typeof roleOrUser === 'string' ? roleOrUser : roleOrUser?.role;
  const clean = String(r || '').trim().toLowerCase();
  return clean === 'parts_management' || clean === 'site_supervisor';
}

/**
 * Modules that newly rolled out for all existing admin accounts unless
 * explicitly revoked via a `!<pageId>` sentinel in user_page_permissions.
 */
export const DEFAULT_GRANTED_ADMIN_MODULES = [
  'dc-stock-monitoring',
  'site-to-site-transfers',
  'branch-compliance',
  'consumables-tools',
  'consumables-receiving',
  'consumables-shipping',
  'consumables-history'
];

/**
 * Extracts explicit revocation markers (`!pageId`) stored alongside permitted pages.
 * @param {string[]} rawPages
 * @returns {string[]}
 */
export function extractRevokedDefaultModules(rawPages = []) {
  if (!Array.isArray(rawPages)) return [];
  return Array.from(new Set(
    rawPages
      .filter(p => typeof p === 'string' && p.startsWith('!') && p.length > 1)
      .map(p => p.slice(1))
  ));
}

/**
 * Resolves effective permitted pages for a role while upgrading legacy admin
 * permission lists to include newly introduced default modules unless revoked.
 * @param {string} role
 * @param {string[]|null|undefined} rawPages
 * @param {string[]} explicitRevocations
 * @returns {string[]}
 */
export function resolveEffectivePermittedPages(role, rawPages, explicitRevocations = []) {
  if (role === 'superadmin') return [...ROLE_PRESETS.superadmin];
  const fallback = ROLE_PRESETS[role] || ROLE_PRESETS.user;
  if (!Array.isArray(rawPages) || rawPages.length === 0) {
    return [...fallback];
  }

  const revokedSet = new Set([
    ...extractRevokedDefaultModules(rawPages),
    ...(Array.isArray(explicitRevocations) ? explicitRevocations : [])
  ]);
  const cleanPages = rawPages.filter(p => typeof p === 'string' && !p.startsWith('!'));

  if (role === 'admin') {
    for (const pageId of DEFAULT_GRANTED_ADMIN_MODULES) {
      if (!cleanPages.includes(pageId) && !revokedSet.has(pageId)) {
        cleanPages.push(pageId);
      }
    }
  }

  return Array.from(new Set(cleanPages));
}

/**
 * Encodes permitted pages for persistence in Supabase/registry so intentional
 * revocations of default admin modules are preserved across future hydration.
 * @param {string} role
 * @param {string[]} cleanPages
 * @returns {string[]}
 */
export function encodePermittedPagesForStorage(role, cleanPages = []) {
  const unique = Array.from(new Set((cleanPages || []).filter(p => typeof p === 'string' && !p.startsWith('!'))));
  if (role !== 'admin') return unique;
  for (const pageId of DEFAULT_GRANTED_ADMIN_MODULES) {
    if (!unique.includes(pageId)) {
      unique.push(`!${pageId}`);
    }
  }
  return unique;
}

export const ROLE_OPTIONS = [
  {
    value: 'superadmin',
    label: 'Superadmin',
    description: 'Full unrestricted governance over all system features, forecasting algorithms, database maintenance, site catalogs, and security permissions.'
  },
  {
    value: 'admin',
    label: 'Admin',
    description: 'Operational administrator. Manages intake operations, allocations, shipments, and edits staff role positions.'
  },
  {
    value: 'site_supervisor',
    label: 'Site Supervisor',
    description: 'Branch supervisor with full PMG operational access plus authority to create, manage, activate/deactivate, and reset passwords for PMG staff assigned to their designated site.'
  },
  {
    value: 'parts_management',
    label: 'Parts Management (PMG)',
    description: 'Site-restricted parts request management, branch scan-in (manual & bulk XLSX/CSV), and multi-site inventory visibility with serial privacy.'
  },
  {
    value: 'user',
    label: 'User (View & Export Only)',
    description: 'View-only access to Demand Forecasting, Allocation Matrix, Reports, and POs with full XLSX/PDF export capabilities.'
  }
];

export const getDefaultRolePosition = (role) => {
  switch (role) {
    case 'superadmin': return 'Parts Management Specialist';
    case 'admin': return 'Distribution Operations Lead';
    case 'site_supervisor': return 'Site Supervisor';
    case 'parts_management': return 'Parts Management Specialist';
    case 'user': return 'Warehouse Operations Specialist';
    default: return 'Parts Management Specialist';
  }
};

export const INITIAL_USERS = [
  {
    id: '1b0e9f43-c2d5-4eb4-acef-2ea5d9d21280',
    email: 'zhon.manaois@mobilecareph.com',
    fullName: 'Zhon Manaois',
    role: 'superadmin',
    rolePosition: 'Parts Management Specialist',
    siteId: '2cf62bf6-14cf-4d31-838e-9bff43fb9018',
    isActive: true,
    hasSetPassword: true,
    permittedPages: ROLE_PRESETS.superadmin
  },
  {
    id: '2541421a-3383-407a-a6c2-1264198940b6',
    email: 'joshua.juvida@mobilecareph.com',
    fullName: 'Joshua Juvida',
    role: 'superadmin',
    rolePosition: 'Inventory Planner',
    siteId: '2cf62bf6-14cf-4d31-838e-9bff43fb9018',
    isActive: true,
    hasSetPassword: true,
    permittedPages: ROLE_PRESETS.superadmin
  },
  {
    id: '076a8481-2014-4aa1-a77e-5e221b40fea7',
    email: 'anjo.alcazar@mobilecareph.com',
    fullName: 'Anjo Alcazar',
    role: 'superadmin',
    rolePosition: 'Assistant Manager',
    siteId: '2cf62bf6-14cf-4d31-838e-9bff43fb9018',
    isActive: true,
    hasSetPassword: true,
    permittedPages: ROLE_PRESETS.superadmin
  },
  {
    id: '7db37a36-73cd-4d0a-ae7e-c73c61a9935a',
    email: 'daphneclaire.bascuguin@mobilecareph.com',
    fullName: 'Daphne Bascuguin',
    role: 'superadmin',
    rolePosition: 'Area Manager',
    siteId: '2cf62bf6-14cf-4d31-838e-9bff43fb9018',
    isActive: true,
    hasSetPassword: true,
    permittedPages: ROLE_PRESETS.superadmin
  },
  {
    id: '181ce98c-0cd9-476c-a4c5-2ee833c174f4',
    email: 'andres@mobilecareph.com',
    fullName: 'Andres Bonifacio',
    role: 'parts_management',
    rolePosition: 'Parts Management Analyst',
    // siteId intentionally omitted — dynamically assigned by admin and stored in Supabase.
    // Hardcoding this causes stale values to persist on the live server after site reassignment.
    isActive: true,
    hasSetPassword: true,
    permittedPages: ROLE_PRESETS.parts_management
  },
  {
    id: '3fa435cd-24bc-46ed-ab18-23222662477b',
    email: 'joserizal@mobilecareph.com',
    fullName: 'Jose Rizal',
    role: 'parts_management',
    rolePosition: 'Parts Management Specialist',
    // siteId intentionally omitted — dynamically assigned by admin and stored in Supabase.
    isActive: true,
    hasSetPassword: true,
    permittedPages: ROLE_PRESETS.parts_management
  }
];

export const LEGACY_MOCK_EMAILS = [
  'warehouse@mobilecareph.com',
  'npm.service@mobilecareph.com',
  'newuser@mobilecareph.com'
];

export const LEGACY_MOCK_IDS = [
  'usr-admin',
  'usr-warehouse',
  'usr-sitestaff',
  'usr-firsttime'
];

export function sortUsersDeterministically(users = []) {
  if (!Array.isArray(users)) return [];
  const roleRank = {
    superadmin: 1,
    admin: 2,
    site_supervisor: 3,
    parts_management: 4,
    user: 5
  };
  return [...users].sort((a, b) => {
    // 1. Role hierarchy (Superadmin first, then Admin, PMG, User)
    const rankA = roleRank[a.role] || 99;
    const rankB = roleRank[b.role] || 99;
    if (rankA !== rankB) return rankA - rankB;

    // 2. Active status (Active before Deactivated)
    const activeA = a.isActive !== false ? 1 : 0;
    const activeB = b.isActive !== false ? 1 : 0;
    if (activeA !== activeB) return activeB - activeA;

    // 3. Alphabetical by Full Name
    const nameA = String(a.fullName || a.email || '').trim().toLowerCase();
    const nameB = String(b.fullName || b.email || '').trim().toLowerCase();
    const nameComp = nameA.localeCompare(nameB);
    if (nameComp !== 0) return nameComp;

    // 4. Stable tiebreaker: ID
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

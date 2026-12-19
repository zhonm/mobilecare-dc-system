import { resolveSite } from './appContextHelpers.js';

/**
 * Returns true if the inventory unit represents a CTS (Convert to Stock) record.
 */
export function isCtsUnit(unit) {
  if (!unit || unit.is_deleted || unit.status === 'deleted') return false;
  if (unit.is_cts === true || unit.isCts === true) return true;
  if (String(unit.source || '').trim().toLowerCase() === 'cts_stock') return true;
  if (
    unit.cts_origin_site ||
    unit.cts_repair_id ||
    unit.cts_co_number ||
    unit.cts_ar_number ||
    unit.cts_stock_type
  ) {
    return true;
  }
  const assign = String(unit.intake_assignment || unit.part_assignment || unit.assignment || '').toUpperCase();
  const notes = String(unit.notes || '').toUpperCase();
  return /\bCTS\b/.test(assign) || assign.includes('CONVERT TO STOCK') || /\bCTS\s*-\s*CONVERT TO STOCK\b/.test(notes);
}

/**
 * Returns true if the given site reference represents Central DC (DC-MDC).
 */
export function isCentralDcSiteRef(siteRef, sites = []) {
  if (!siteRef) return false;
  const raw = String(siteRef).trim().toUpperCase();
  if (raw === 'SITE-DC' || raw === 'DC' || raw === 'DC-MDC' || raw.includes('DISTRIBUTION CENTER')) {
    return true;
  }
  const resolved = resolveSite(siteRef, sites);
  if (!resolved) return false;
  const code = String(resolved.code || '').trim().toUpperCase();
  return Boolean(resolved.is_dc) || code === 'DC' || code === 'DC-MDC';
}

/**
 * Returns true if a CTS unit has been transferred to / confirmed at Central DC.
 * Note: CTS units with status === 'on_hold' are staged/pending DC receipt and still
 * belong to their cts_origin_site (editable by that branch until DC confirms receipt).
 * Once DC confirms receipt (in_stock at DC) or the unit is packed/shipped/allocated/used,
 * branch PMG and Site Supervisor users lose edit rights (strictly view-only).
 */
export function isCtsTransferredToDc(unit, sites = []) {
  if (!unit) return false;
  const status = String(unit.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

  // Pending DC receipt ('on_hold') is NOT yet transferred/locked at DC — still owned by origin site
  if (status === 'on_hold') {
    return false;
  }

  const lockedStatuses = new Set([
    'shipped',
    'in_transit',
    'packed',
    'received_confirmed',
    'delivered',
    'allocated',
    'used',
    'confirmed'
  ]);
  if (lockedStatuses.has(status)) {
    return true;
  }

  const currentRef = unit.current_site_id || unit.site_id || unit.site_code || unit.siteCode || '';
  if (currentRef && isCentralDcSiteRef(currentRef, sites)) {
    return true;
  }

  return false;
}

/**
 * Resolves a CTS site string such as "ASP VN — MOBILECARE - VERTIS NORTH", "ASP VN",
 * or a site UUID against the sites list WITHOUT falling back to sites[0] on mismatch.
 */
export function matchSiteStrict(rawRef, sites = []) {
  if (!rawRef) return null;
  const rawStr = String(rawRef).trim();
  if (!rawStr) return null;

  const list = Array.isArray(sites) ? sites : [];
  const norm = (v) => String(v || '').trim().toUpperCase();
  const rawUpper = norm(rawStr);

  // Split composite labels like "ASP VN — MOBILECARE - VERTIS NORTH" or "APP BHS – ..."
  const dashParts = rawStr
    .split(/\s*[—–|]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  const candidates = Array.from(new Set([rawStr, ...dashParts]));

  // 1. Exact ID / code / name match across candidates
  for (const cand of candidates) {
    const cUpper = norm(cand);
    const cLower = cand.toLowerCase();
    const hit = list.find(
      (s) =>
        String(s?.id || '').trim().toLowerCase() === cLower ||
        norm(s?.code) === cUpper ||
        norm(s?.name) === cUpper
    );
    if (hit) return hit;
  }

  // 2. Prefix / token match (e.g. "ASP VN — MOBILECARE - VERTIS NORTH" starts with "ASP VN")
  const hitByPrefix = list.find((s) => {
    const code = norm(s?.code);
    const name = norm(s?.name);
    if (code && (rawUpper === code || rawUpper.startsWith(`${code} `) || rawUpper.startsWith(`${code}-`) || rawUpper.startsWith(`${code}—`))) {
      return true;
    }
    if (name && rawUpper.includes(name)) return true;
    return false;
  });
  if (hitByPrefix) return hitByPrefix;

  return null;
}

/**
 * Resolves the canonical origin branch code for display and ownership checks.
 */
export function getCtsOriginSiteCode(unit, sites = []) {
  const originRaw = unit?.cts_origin_site || unit?.origin_site || unit?.previous_site_code || unit?.site_code || '';
  if (!originRaw) return '';
  const matched = matchSiteStrict(originRaw, sites);
  if (matched?.code) return String(matched.code).trim().toUpperCase();
  // Fallback: extract leading code before em-dash/en-dash (e.g. "ASP VN — MOBILECARE...") -> "ASP VN"
  const lead = String(originRaw).split(/\s*[—–|]\s*/)[0].trim();
  return lead.toUpperCase();
}

/**
 * Returns true if the CTS unit belongs to the specified branch user's site.
 */
export function isCtsOwnedByUserSite(unit, user, sites = []) {
  if (!unit || !user) return false;
  if (isCtsTransferredToDc(unit, sites)) return false;

  const userSiteRef = user.siteId || user.site_id || user.siteCode || user.site_code || '';
  const userSite =
    matchSiteStrict(userSiteRef, sites) ||
    matchSiteStrict(user.siteCode || user.site_code || user.siteName, sites) ||
    resolveSite(userSiteRef, sites, user.siteCode || user.site_code || user.siteName);
  const userSiteId = String(userSite?.id || userSiteRef || '').trim().toLowerCase();
  const userSiteCode = String(userSite?.code || user.siteCode || user.site_code || '').trim().toUpperCase();

  if (!userSiteId && !userSiteCode) return false;

  const status = String(unit.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const matchesOrigin = () => {
    if (!unit.cts_origin_site) return false;
    const originMatched = matchSiteStrict(unit.cts_origin_site, sites);
    const originId = String(originMatched?.id || '').trim().toLowerCase();
    const originCode = originMatched?.code
      ? String(originMatched.code).trim().toUpperCase()
      : getCtsOriginSiteCode(unit, sites);
    if (originId && userSiteId && originId === userSiteId) return true;
    if (originCode && userSiteCode && originCode === userSiteCode) return true;
    return false;
  };

  // For on_hold CTS records (staged for DC), ownership is determined by cts_origin_site
  if (status === 'on_hold' && unit.cts_origin_site) {
    return matchesOrigin();
  }

  const currentSiteRef = unit.current_site_id || unit.site_id || unit.site_code || unit.siteCode || '';
  const currentMatched = currentSiteRef ? matchSiteStrict(currentSiteRef, sites) : null;
  const unitCurrentId = String(currentMatched?.id || unit.current_site_id || '').trim().toLowerCase();
  const unitCurrentCode = String(currentMatched?.code || unit.site_code || '').trim().toUpperCase();

  if (unitCurrentId && userSiteId && unitCurrentId === userSiteId) return true;
  if (unitCurrentCode && userSiteCode && unitCurrentCode === userSiteCode) return true;

  return matchesOrigin();
}

/**
 * Evaluates full CTS access policy for a given user & CTS unit.
 *
 * Rules:
 *  - Superadmin / Admin / Central DC staff: full control over all CTS records (including DC-transferred).
 *  - PMG / Site Supervisor:
 *      - View all CTS records across all sites.
 *      - Edit allowed ONLY for their own site's CTS records BEFORE transfer to DC.
 *      - Once transferred to DC: strictly view-only (DC/Superadmin control).
 *      - Other sites' CTS records: strictly view-only.
 */
export function getCtsAccessPolicy(unit, user, sites = []) {
  const role = String(user?.role || '').trim().toLowerCase();
  const isDcAdmin =
    role === 'superadmin' ||
    role === 'admin' ||
    Boolean(user?.isSuperAdmin) ||
    ((role === 'warehouse_staff') && isCentralDcSiteRef(user?.siteId || user?.site_id || user?.siteCode || user?.site_code, sites));

  const transferredToDc = isCtsTransferredToDc(unit, sites);
  const ownedBySite = isCtsOwnedByUserSite(unit, user, sites);

  if (isDcAdmin) {
    return {
      canView: true,
      canEdit: true,
      canDelete: true,
      scope: transferredToDc ? 'dc_controlled' : 'admin_all',
      isLockedAtDc: transferredToDc,
      isOwnSite: ownedBySite,
      lockReason: null,
      badgeLabel: transferredToDc ? 'DC Controlled (Full Access)' : 'Admin Full Access'
    };
  }

  const isBranchUser = role === 'parts_management' || role === 'site_supervisor';
  if (!isBranchUser) {
    return {
      canView: true,
      canEdit: false,
      canDelete: false,
      scope: transferredToDc ? 'dc_locked' : 'read_only',
      isLockedAtDc: transferredToDc,
      isOwnSite: ownedBySite,
      lockReason: transferredToDc
        ? 'Transferred to Central DC — view-only.'
        : 'View-only role.',
      badgeLabel: transferredToDc ? 'At DC • View-Only' : 'View-Only'
    };
  }

  if (transferredToDc) {
    return {
      canView: true,
      canEdit: false,
      canDelete: false,
      scope: 'dc_locked',
      isLockedAtDc: true,
      isOwnSite: ownedBySite,
      lockReason: 'This CTS stock has been transferred to Central DC. Only DC/Superadmin can modify it.',
      badgeLabel: 'Transferred to DC • View-Only'
    };
  }

  if (ownedBySite) {
    return {
      canView: true,
      canEdit: true,
      canDelete: false,
      scope: 'own_site_editable',
      isLockedAtDc: false,
      isOwnSite: true,
      lockReason: null,
      badgeLabel: 'My Site • Editable'
    };
  }

  return {
    canView: true,
    canEdit: false,
    canDelete: false,
    scope: 'other_site_readonly',
    isLockedAtDc: false,
    isOwnSite: false,
    lockReason: 'CTS record belongs to another branch — view-only.',
    badgeLabel: 'Other Site • View-Only'
  };
}

/**
 * Classifies a CTS unit into its lifecycle stage for the process tracker.
 *   'branch_stock'   -> at origin branch, editable by branch owner
 *   'on_hold_transit'-> staged on_hold / packed / shipped to DC
 *   'dc_received'    -> received / stored at Central DC
 */
export function getCtsLifecycleStage(unit, sites = []) {
  const status = String(unit?.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const currentRef = unit?.current_site_id || unit?.site_id || unit?.site_code || unit?.siteCode || '';
  const atDc = isCentralDcSiteRef(currentRef, sites);

  if (atDc && (status === 'in_stock' || status === 'received_confirmed' || status === 'delivered' || status === 'available' || status === 'allocated' || status === 'used')) {
    return 'dc_received';
  }
  if (status === 'on_hold' || status === 'packed' || status === 'shipped' || status === 'in_transit' || atDc) {
    return 'on_hold_transit';
  }
  return 'branch_stock';
}

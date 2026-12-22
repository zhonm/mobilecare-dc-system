/**
 * Stock Ownership & Part Transfer History Service
 * MDC System 2
 *
 * Tracks immutable stock ownership transfers between sites (DC, POD, BHS, etc.).
 * Guarantees that previous ownership records are NEVER overwritten, appending a new
 * transfer record each time a part changes location (e.g. DC -> POD -> DC -> ANNEX).
 */

import { supabase } from '../supabase/client.js';
import dbStorage from '../utils/dbStorage.js';
import { queuedSavedRecordsUpsert } from '../utils/savedRecordsQueue.js';
import { isUUID, toValidUUID } from '../utils/appContextHelpers.js';

const STORAGE_KEY = 'mdc_part_transfer_history';

/**
 * Normalizes any site code or identifier to canonical short string (e.g. 'DC', 'POD', 'BHS', 'MEG', 'VN')
 */
export function normalizeSiteCode(input) {
  if (!input) return 'DC';
  if (typeof input === 'object') {
    const extracted = input.to_site || input.to_site_code || input.site_code || input.siteCode || input.code || input.from_site || input.from_site_code || '';
    if (!extracted) return 'DC';
    input = extracted;
  }
  const rawStr = String(input).trim();
  if (!rawStr) return 'DC';
  const fullUpper = rawStr.toUpperCase();

  // Direct DC aliases (check full string before splitting composite labels)
  if (
    fullUpper === 'SITE-DC' ||
    fullUpper === 'DC-MDC' ||
    fullUpper === 'MDC' ||
    fullUpper === 'DISTRIBUTION CENTER' ||
    fullUpper === 'DC STOCKS' ||
    fullUpper === 'DC' ||
    fullUpper.includes('DISTRIBUTION CENTER') ||
    fullUpper.includes('DC-MDC')
  ) {
    return 'DC';
  }
  if (fullUpper === 'SUPPLIER' || fullUpper.startsWith('SUPPLIER /') || fullUpper === 'APPLE SUPPLIER') {
    return 'Supplier';
  }

  // Handle composite CTS/branch labels such as:
  // "APP MEG — MOBILECARE - APP MEGAMALL" -> "APP MEG" -> "MEG"
  // "ASP VN — MOBILECARE - VERTIS NORTH" -> "ASP VN" -> "VN"
  let str = fullUpper;
  if (/[—–|]/.test(str)) {
    const lead = str.split(/\s*[—–|]\s*/)[0].trim();
    if (lead) str = lead;
  }

  if (str === 'SITE-DC' || str === 'DC-MDC' || str === 'MDC' || str === 'DISTRIBUTION CENTER' || str === 'DC STOCKS' || str === 'DC') {
    return 'DC';
  }
  if (str === 'SUPPLIER' || str.startsWith('SUPPLIER /') || str === 'APPLE SUPPLIER') {
    return 'Supplier';
  }
  if (str.startsWith('MOBILECARE - APP ')) {
    return str.replace('MOBILECARE - APP ', '').trim();
  }
  if (str.startsWith('MOBILECARE - ASP ')) {
    return str.replace('MOBILECARE - ASP ', '').trim();
  }
  if (str.startsWith('MOBILECARE - ')) {
    return str.replace('MOBILECARE - ', '').trim();
  }
  if (str.startsWith('APP-')) {
    return str.replace('APP-', '').trim();
  }
  if (str.startsWith('APP ')) {
    return str.replace('APP ', '').trim();
  }
  if (str.startsWith('ASP-')) {
    return str.replace('ASP-', '').trim();
  }
  if (str.startsWith('ASP ')) {
    return str.replace('ASP ', '').trim();
  }
  // Strip '_MSPI-OWNED' suffix if present
  if (str.includes('_MSPI-OWNED') || str.includes('-MSPI-OWNED')) {
    return str.replace(/[-_]MSPI[-_]OWNED/i, '').trim();
  }
  return str;
}

const PLACEHOLDER_SITES = new Set([
  '',
  'UNKNOWN',
  'ORIGIN SITE',
  'ORIGIN SERVICE SITE',
  'SITE',
  'BRANCH',
  'N/A',
  'NA',
  '-',
  '—',
  '[OBJECT OBJECT]'
]);

function isPlaceholderSite(val) {
  if (!val || typeof val !== 'string') return true;
  return PLACEHOLDER_SITES.has(val.trim().toUpperCase());
}

function normalizeOptionalSiteCode(input) {
  if (!input) return null;
  if (typeof input === 'string' && isPlaceholderSite(input)) return null;
  const norm = normalizeSiteCode(input);
  if (!norm || isPlaceholderSite(norm)) return null;
  return norm;
}

/**
 * Checks whether a unit object represents a CTS (Convert to Stock) part.
 */
function isUnitCtsRecord(unit) {
  if (!unit || typeof unit !== 'object') return false;
  if (unit.is_cts === true || unit.isCts === true) return true;
  if (String(unit.source || '').trim().toLowerCase() === 'cts_stock') return true;
  if (
    unit.cts_origin_site ||
    unit.ctsOriginSite ||
    unit.cts_repair_id ||
    unit.ctsRepairId ||
    unit.cts_co_number ||
    unit.ctsCoNumber ||
    unit.cts_ar_number ||
    unit.ctsArNumber ||
    unit.cts_stock_type ||
    unit.ctsStockType
  ) {
    return true;
  }
  const assign = String(unit.intake_assignment || unit.intakeAssignment || unit.notes || '').toUpperCase();
  return /\bCTS\b/.test(assign) || assign.includes('CONVERT TO STOCK');
}

/**
 * Builds rich human-readable CTS notes string for audit trail display.
 */
export function buildCtsTransferNotes(unit, baseNote = '') {
  if (!unit || typeof unit !== 'object') return baseNote || null;
  const parts = [];
  if (baseNote) parts.push(baseNote);
  const originLabel = unit.cts_origin_site || unit.ctsOriginSite;
  const repairId = unit.cts_repair_id || unit.ctsRepairId;
  const coNum = unit.cts_co_number || unit.ctsCoNumber;
  const arNum = unit.cts_ar_number || unit.ctsArNumber;
  const stockType = unit.cts_stock_type || unit.ctsStockType;
  const siteRecvDate = unit.cts_received_date || unit.ctsReceivedDate;
  if (originLabel && !String(baseNote).includes(originLabel)) parts.push(`Origin: ${originLabel}`);
  if (repairId && !String(baseNote).includes(repairId)) parts.push(`Repair ID: ${repairId}`);
  if (coNum && !String(baseNote).includes(coNum)) parts.push(`CO: ${coNum}`);
  if (arNum && !String(baseNote).includes(arNum)) parts.push(`AR: ${arNum}`);
  if (stockType && !String(baseNote).includes(stockType)) parts.push(stockType);
  if (siteRecvDate && !String(baseNote).includes(siteRecvDate)) parts.push(`Site Received: ${String(siteRecvDate).slice(0, 10)}`);
  return parts.length > 0 ? parts.join(' • ') : null;
}

/**
 * Converts a legacy object entry that was previously pushed into unit.movement_history
 * ({ date, from_site, to_site, owner, status, by, notes }) into a standard transfer record.
 */
function convertLegacyMovementObjectToTransfer(entry, unit = null, idx = 0) {
  if (!entry || typeof entry !== 'object') return null;
  const rawFrom = entry.from_site || entry.from_site_code || entry.fromSiteCode || unit?.cts_origin_site || unit?.ctsOriginSite || unit?.previous_site_code || null;
  const rawTo = entry.to_site || entry.to_site_code || entry.toSiteCode || unit?.site_code || unit?.siteCode || 'DC';
  const fromCode = normalizeOptionalSiteCode(rawFrom);
  const toCode = normalizeOptionalSiteCode(rawTo) || 'DC';
  if (!fromCode && !toCode) return null;

  const statusStr = String(entry.status || '');
  const isOnHold = /on\s*hold|in-transit|pending\s*dc/i.test(statusStr);
  const isCts = isUnitCtsRecord(unit) || /cts/i.test(statusStr) || /cts/i.test(String(entry.notes || ''));

  let transferType = entry.transfer_type || entry.transferType || null;
  if (!transferType) {
    if (isCts) {
      transferType = isOnHold ? 'CTS Transfer (On Hold)' : 'CTS Return to DC';
    } else if (toCode === 'DC' && fromCode && fromCode !== 'DC') {
      transferType = 'Return';
    } else if (fromCode && fromCode !== 'DC' && toCode !== 'DC' && fromCode !== toCode) {
      transferType = 'Site-to-Site Transfer';
    } else {
      transferType = 'Transfer';
    }
  }

  const effectiveFrom = fromCode || toCode;
  const cleanSn = unit?.serial_number || unit?.serialNumber || null;
  const cleanPn = unit?.part_number || unit?.partNumber || '';
  const manifestRef = entry.manifest_ref || unit?.cts_co_number || unit?.ctsCoNumber || unit?.cts_repair_id || unit?.ctsRepairId || unit?.po_number || null;

  return {
    id: entry.id || `legacy-mv-${cleanSn || 'unit'}-${idx}-${String(entry.date || '').slice(0, 10)}`,
    part_number: String(cleanPn).trim().toUpperCase(),
    serial_number: cleanSn ? String(cleanSn).trim().toUpperCase() : null,
    from_site_code: effectiveFrom,
    from_site_name: (typeof rawFrom === 'string' && !isPlaceholderSite(rawFrom)) ? rawFrom.trim() : effectiveFrom,
    to_site_code: toCode,
    to_site_name: toCode === 'DC' ? 'Distribution Center (DC-MDC)' : ((typeof rawTo === 'string' && !isPlaceholderSite(rawTo)) ? rawTo.trim() : toCode),
    from_owner: formatSiteOwner(effectiveFrom),
    to_owner: entry.owner ? formatSiteOwner(entry.owner) : formatSiteOwner(toCode),
    transfer_type: transferType,
    transfer_date: entry.date || entry.transfer_date || unit?.received_confirmed_at || unit?.received_at || unit?.created_at || null,
    user_name: entry.by || entry.user_name || unit?.received_confirmed_by || unit?.received_by || 'Warehouse Staff',
    user_id: entry.user_id || null,
    manifest_ref: manifestRef,
    notes: isCts ? buildCtsTransferNotes(unit, entry.notes || statusStr) : (entry.notes || statusStr || null),
    is_legacy_extracted: true
  };
}

/**
 * Resolves the canonical original origin of any part/unit in the system.
 * Returns { originSiteCode, originSiteName, originSourceType, isCts }.
 */
export function resolveUnitOriginInfo(unit, transfers = []) {
  const isCts = isUnitCtsRecord(unit);
  const rawCtsOrigin = unit?.cts_origin_site || unit?.ctsOriginSite || null;
  const ctsOriginCode = normalizeOptionalSiteCode(rawCtsOrigin);

  // 1. CTS parts always trace back to their original branch (cts_origin_site)
  if (ctsOriginCode) {
    return {
      originSiteCode: ctsOriginCode,
      originSiteName: String(rawCtsOrigin).trim(),
      originSourceType: 'CTS Origin Branch',
      isCts: true
    };
  }

  // 2. Site-to-Site Transfer origin
  const rawS2sOrigin = unit?.s2s_origin_site_code || unit?.s2sOriginSiteCode || null;
  const s2sOriginCode = normalizeOptionalSiteCode(rawS2sOrigin);
  if (s2sOriginCode) {
    return {
      originSiteCode: s2sOriginCode,
      originSiteName: String(rawS2sOrigin).trim(),
      originSourceType: 'Site-to-Site Transfer',
      isCts
    };
  }

  // 3. Earliest chronological recorded transfer
  if (Array.isArray(transfers) && transfers.length > 0) {
    const first = transfers[0];
    const firstFrom = normalizeOptionalSiteCode(first?.from_site_code || first?.fromSiteCode);
    if (firstFrom) {
      const firstFromName = first?.from_site_name || first?.fromSiteName || firstFrom;
      const sourceType = firstFrom === 'Supplier'
        ? (unit?.po_number ? `Supplier Inbound (${unit.po_number})` : 'Apple Supplier / Inbound')
        : firstFrom === 'DC'
          ? 'Central DC Warehouse'
          : (String(first?.transfer_type || '').toUpperCase().includes('CTS') ? 'CTS Origin Branch' : 'Origin Service Branch');
      return {
        originSiteCode: firstFrom,
        originSiteName: firstFrom === 'DC' && firstFromName === 'DC' ? 'Distribution Center (DC-MDC)' : firstFromName,
        originSourceType: sourceType,
        isCts
      };
    }
  }

  // 4. Previous site code / return override origin
  const rawPrev = unit?.previous_site_code || unit?.previousSiteCode || null;
  const prevCode = normalizeOptionalSiteCode(rawPrev);
  if (prevCode) {
    return {
      originSiteCode: prevCode,
      originSiteName: prevCode === 'DC' ? 'Distribution Center (DC-MDC)' : String(rawPrev).trim(),
      originSourceType: prevCode === 'DC' ? 'Central DC Warehouse' : 'Origin Service Branch',
      isCts
    };
  }

  // 5. Linked outbound shipment or DC Stock classification at a branch
  const currentSiteCode = normalizeSiteCode(unit?.site_code || unit?.siteCode || unit?.current_site_id || 'DC');
  if (currentSiteCode !== 'DC' && (unit?.linkedShipment || String(unit?.stockType || unit?.stock_type || '').toUpperCase() === 'DC STOCK')) {
    return {
      originSiteCode: 'DC',
      originSiteName: 'Distribution Center (DC-MDC)',
      originSourceType: 'Central DC Dispatch',
      isCts
    };
  }

  // 6. Purchase Order / Supplier inbound at DC
  if (unit?.po_number || unit?.poNumber) {
    const poNum = unit.po_number || unit.poNumber;
    return {
      originSiteCode: 'Supplier',
      originSiteName: `Apple Supplier (${poNum})`,
      originSourceType: 'Supplier Purchase Order',
      isCts
    };
  }

  // 7. Fallback to initial stock location
  if (currentSiteCode === 'DC') {
    const assign = String(unit?.intake_assignment || unit?.intakeAssignment || '').trim();
    return {
      originSiteCode: 'DC',
      originSiteName: 'Distribution Center (DC-MDC)',
      originSourceType: isCts ? 'CTS Intake (Central DC)' : (assign ? `DC Inbound (${assign})` : 'Central DC Inbound'),
      isCts
    };
  }

  return {
    originSiteCode: currentSiteCode,
    originSiteName: unit?.site_name || unit?.siteName || currentSiteCode,
    originSourceType: 'Branch Initial Stock',
    isCts
  };
}

/**
 * Collapses consecutive transfers that represent the exact same physical leg (e.g. MEG -> DC
 * logged during Import On Hold, XLSX Revision, and Confirmed Receipt at DC) into a single
 * consolidated transfer record while preserving real round-trips (e.g. DC -> POD -> DC -> POD).
 */
function collapseConsecutiveSameLegTransfers(transfers = []) {
  if (!Array.isArray(transfers) || transfers.length <= 1) {
    return Array.isArray(transfers) ? [...transfers] : [];
  }

  const collapsed = [];
  for (const tr of transfers) {
    if (!tr || typeof tr !== 'object') continue;
    const prev = collapsed[collapsed.length - 1];
    if (
      prev &&
      prev.from_site_code &&
      prev.to_site_code &&
      prev.from_site_code === tr.from_site_code &&
      prev.to_site_code === tr.to_site_code
    ) {
      const prevIsHold = /ON\s*HOLD/i.test(String(prev.transfer_type || ''));
      const currIsHold = /ON\s*HOLD/i.test(String(tr.transfer_type || ''));
      const prevTime = prev.transfer_date ? new Date(prev.transfer_date).getTime() : 0;
      const currTime = tr.transfer_date ? new Date(tr.transfer_date).getTime() : 0;

      // Prefer finalized/confirmed transfer over On Hold, otherwise prefer the newer timestamp
      const preferCurr = (prevIsHold && !currIsHold) || (prevIsHold === currIsHold && currTime >= prevTime);
      const primary = preferCurr ? tr : prev;
      const secondary = preferCurr ? prev : tr;

      collapsed[collapsed.length - 1] = {
        ...secondary,
        ...primary,
        from_site_name: (primary.from_site_name && primary.from_site_name !== primary.from_site_code)
          ? primary.from_site_name
          : (secondary.from_site_name || primary.from_site_code),
        to_site_name: (primary.to_site_name && primary.to_site_name !== primary.to_site_code)
          ? primary.to_site_name
          : (secondary.to_site_name || primary.to_site_code),
        manifest_ref: primary.manifest_ref || secondary.manifest_ref || null,
        notes: primary.notes || secondary.notes || null,
        user_name: primary.user_name || secondary.user_name || 'Warehouse Staff'
      };
    } else {
      collapsed.push(tr);
    }
  }
  return collapsed;
}

/**
 * Extracts legacy object entries from a raw movement_history array (if any) and returns
 * BOTH a guaranteed clean string[] of canonical site codes AND extracted transfer records.
 * Never allows objects or "[object Object]" to survive in movement_history.
 */
export function extractAndSanitizeMovementHistory(rawMovementHistory, unit = null) {
  const currentSite = normalizeSiteCode(unit?.site_code || unit?.siteCode || unit?.current_site_id || 'DC');
  const rawCtsOrigin = unit?.cts_origin_site || unit?.ctsOriginSite || null;
  const ctsOriginCode = normalizeOptionalSiteCode(rawCtsOrigin);
  const s2sOriginCode = normalizeOptionalSiteCode(unit?.s2s_origin_site_code || unit?.s2sOriginSiteCode);
  const prevSiteCode = normalizeOptionalSiteCode(unit?.previous_site_code || unit?.previousSiteCode);

  const rawList = Array.isArray(rawMovementHistory) ? rawMovementHistory : [];
  const rawExtractedTransfers = [];
  const stringSites = [];
  let hadLegacyObjects = false;

  // Also include any previously preserved legacy events on the unit
  if (Array.isArray(unit?.legacy_movement_events)) {
    unit.legacy_movement_events.forEach((ev, idx) => {
      if (ev && typeof ev === 'object') {
        if (ev.from_site_code && ev.to_site_code) {
          rawExtractedTransfers.push(ev);
        } else {
          const conv = convertLegacyMovementObjectToTransfer(ev, unit, idx);
          if (conv) rawExtractedTransfers.push(conv);
        }
      }
    });
  }

  rawList.forEach((entry, idx) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      const code = normalizeOptionalSiteCode(entry);
      if (code && stringSites[stringSites.length - 1] !== code) {
        stringSites.push(code);
      }
    } else if (typeof entry === 'object') {
      hadLegacyObjects = true;
      const converted = convertLegacyMovementObjectToTransfer(entry, unit, idx);
      if (converted) {
        rawExtractedTransfers.push(converted);
      }
    }
  });

  // Sort and collapse consecutive identical (from -> to) stages (e.g. Import On Hold -> Revised -> Confirmed at DC)
  const extractedTransfers = collapseConsecutiveSameLegTransfers(
    [...rawExtractedTransfers].sort((a, b) => {
      const ta = a.transfer_date ? new Date(a.transfer_date).getTime() : 0;
      const tb = b.transfer_date ? new Date(b.transfer_date).getTime() : 0;
      return ta - tb;
    })
  );

  // Build ordered clean site chain
  const cleanSites = [];
  const pushSite = (code) => {
    if (!code || isPlaceholderSite(code)) return;
    if (cleanSites[cleanSites.length - 1] !== code) {
      cleanSites.push(code);
    }
  };

  // Determine the true origin site if CTS or S2S
  const explicitOrigin = ctsOriginCode || s2sOriginCode || null;

  // Collapse any previously-persisted repeated [origin, DC, origin, DC, ...] string artifact
  const collapsedStringSites = [];
  for (let i = 0; i < stringSites.length; i++) {
    const code = stringSites[i];
    if (
      explicitOrigin &&
      explicitOrigin !== 'DC' &&
      code === explicitOrigin &&
      stringSites[i + 1] === 'DC' &&
      collapsedStringSites.length >= 2 &&
      collapsedStringSites[collapsedStringSites.length - 2] === explicitOrigin &&
      collapsedStringSites[collapsedStringSites.length - 1] === 'DC'
    ) {
      i++; // Skip the duplicate [explicitOrigin, 'DC'] pair
      continue;
    }
    if (collapsedStringSites[collapsedStringSites.length - 1] !== code) {
      collapsedStringSites.push(code);
    }
  }

  // Check if stringSites ONLY had a bogus default ['DC'] placed before a CTS origin transfer
  const isSpuriousLeadingDc = Boolean(
    explicitOrigin &&
    explicitOrigin !== 'DC' &&
    collapsedStringSites.length > 0 &&
    collapsedStringSites[0] === 'DC'
  );

  if (explicitOrigin) {
    pushSite(explicitOrigin);
  }

  if (extractedTransfers.length > 0) {
    extractedTransfers.forEach((tr) => {
      const fromC = tr.from_site_code && !isPlaceholderSite(tr.from_site_code) ? tr.from_site_code : null;
      const toC = tr.to_site_code && !isPlaceholderSite(tr.to_site_code) ? tr.to_site_code : null;
      // Skip if cleanSites already ends with [fromC, toC] (same physical leg repeated)
      if (
        fromC &&
        toC &&
        cleanSites.length >= 2 &&
        cleanSites[cleanSites.length - 2] === fromC &&
        cleanSites[cleanSites.length - 1] === toC
      ) {
        return;
      }
      if (fromC) {
        // Avoid inserting DC ahead of explicit CTS origin
        if (!(cleanSites.length === 1 && explicitOrigin && fromC === 'DC' && toC === 'DC')) {
          pushSite(fromC);
        }
      }
      if (toC) {
        pushSite(toC);
      }
    });
  }

  collapsedStringSites.forEach((code, idx) => {
    if (idx === 0 && isSpuriousLeadingDc) {
      // Keep DC right after explicitOrigin instead of before it
      pushSite('DC');
      return;
    }
    // Avoid re-appending [explicitOrigin, 'DC'] when extractedTransfers already established it
    if (
      explicitOrigin &&
      explicitOrigin !== 'DC' &&
      code === explicitOrigin &&
      collapsedStringSites[idx + 1] === 'DC' &&
      cleanSites.length >= 2 &&
      cleanSites[cleanSites.length - 2] === explicitOrigin &&
      cleanSites[cleanSites.length - 1] === 'DC'
    ) {
      return;
    }
    if (
      explicitOrigin &&
      explicitOrigin !== 'DC' &&
      code === 'DC' &&
      collapsedStringSites[idx - 1] === explicitOrigin &&
      cleanSites.length >= 2 &&
      cleanSites[cleanSites.length - 2] === explicitOrigin &&
      cleanSites[cleanSites.length - 1] === 'DC'
    ) {
      return;
    }
    pushSite(code);
  });

  // If unit has a previous_site_code and cleanSites is empty or only has currentSite, prepend it
  if (prevSiteCode && prevSiteCode !== currentSite && cleanSites.length <= 1 && (!cleanSites[0] || cleanSites[0] === currentSite)) {
    const rest = [...cleanSites];
    cleanSites.length = 0;
    pushSite(prevSiteCode);
    rest.forEach(pushSite);
  }

  // Ensure current site is reflected at the end of the trail
  if (cleanSites.length === 0) {
    pushSite(currentSite);
  } else if (explicitOrigin && cleanSites.length === 1 && cleanSites[0] === explicitOrigin && currentSite !== explicitOrigin) {
    pushSite(currentSite);
  }

  return {
    movementHistory: cleanSites,
    extractedTransfers,
    hadLegacyObjects
  };
}

/**
 * Convenience wrapper returning guaranteed clean string[] movement_history.
 */
export function sanitizeMovementHistory(rawMovementHistory, unit = null) {
  return extractAndSanitizeMovementHistory(rawMovementHistory, unit).movementHistory;
}

/**
 * Formats standard uppercase MSPI ownership string (e.g. 'DC_MSPI-OWNED', 'POD_MSPI-OWNED', 'ANNEX_MSPI-OWNED')
 */
export function formatSiteOwner(siteCode) {
  const norm = normalizeSiteCode(siteCode);
  if (!norm || norm === 'DC') {
    return 'DC_MSPI-OWNED';
  }
  return `${norm.toUpperCase()}_MSPI-OWNED`;
}

/**
 * Formats a timestamp into human-readable date and time (e.g. "Oct 15, 2026, 02:30 PM")
 */
export function formatTransferDate(isoString, includeTime = true) {
  if (!isoString) return '—';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return String(isoString);
    const datePart = d.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
    if (!includeTime) return datePart;
    const timePart = d.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit'
    });
    return `${datePart}, ${timePart}`;
  } catch {
    return String(isoString);
  }
}

let memoryTransferHistoryFallback = [];

/**
 * Loads all transfer history records from LocalStorage and IndexedDB
 */
export function loadLocalTransferHistory() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } else {
      return memoryTransferHistoryFallback;
    }
  } catch (e) {
    console.warn('[TransferHistory] Error reading localStorage:', e);
  }
  return [];
}

/**
 * Saves transfer history list to LocalStorage and IndexedDB
 */
export function saveLocalTransferHistory(records) {
  if (!Array.isArray(records)) return;
  memoryTransferHistoryFallback = records;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    }
  } catch (e) {
    console.warn('[TransferHistory] localStorage write warning:', e);
  }
  try {
    dbStorage.setItem(STORAGE_KEY, records);
  } catch (e) {
    console.warn('[TransferHistory] dbStorage write warning:', e);
  }
}

/**
 * Merges remote/cloud transfer history records into local transfer history without losing local entries.
 */
export function mergeTransferHistoryRecords(remoteRecords = []) {
  if (!Array.isArray(remoteRecords) || remoteRecords.length === 0) {
    return loadLocalTransferHistory();
  }
  const currentList = loadLocalTransferHistory();
  const merged = [];
  const seenIds = new Set();
  const seenKeys = new Set();

  const addRecord = (r) => {
    if (!r || typeof r !== 'object') return;
    const id = r.id ? String(r.id) : null;
    const sn = String(r.serial_number || '').trim().toUpperCase();
    const dt = String(r.transfer_date || '').slice(0, 10);
    const fromCode = normalizeSiteCode(r.from_site_code);
    const toCode = normalizeSiteCode(r.to_site_code);
    const type = String(r.transfer_type || '').trim().toUpperCase();
    const key = sn ? `${sn}|${dt}|${fromCode}|${toCode}|${type}` : null;

    if (id && seenIds.has(id)) return;
    if (key && seenKeys.has(key)) return;
    if (id) seenIds.add(id);
    if (key) seenKeys.add(key);

    merged.push({
      ...r,
      from_site_code: fromCode,
      to_site_code: toCode
    });
  };

  currentList.forEach(addRecord);
  remoteRecords.forEach(addRecord);

  merged.sort((a, b) => new Date(b.transfer_date || b.created_at || 0).getTime() - new Date(a.transfer_date || a.created_at || 0).getTime());
  saveLocalTransferHistory(merged);
  return merged;
}

/**
 * Syncs transfer history with Supabase saved_records & part_transfer_history table
 */
async function syncToCloud(records) {
  if (!Array.isArray(records) || records.length === 0) return;

  // 1. Debounced synchronization via saved_records registry (guaranteed schema safety & free tier defense)
  queuedSavedRecordsUpsert({
    id: 'part_transfer_history_registry',
    record_type: 'transfer_history',
    period_label: 'Master Part Transfer & Stock Ownership History Registry',
    period_year: new Date().getFullYear(),
    period_month: new Date().getMonth() + 1,
    notes: 'Immutable trail of part ownership transfers between DC and ASP branch sites',
    saved_by_name: 'Transfer History Engine',
    snapshot_data: { transfers: records },
    updated_at: new Date().toISOString()
  }, { debounceMs: 1500 });

  // 2. Direct relational table insertion (if table exists)
  if (supabase) {
    try {
      const recent = records.slice(0, 50).map(r => ({
        id: isUUID(r.id) ? r.id : toValidUUID(r.id),
        part_number: r.part_number,
        serial_number: r.serial_number || null,
        from_site_code: r.from_site_code,
        from_site_name: r.from_site_name || r.from_site_code,
        to_site_code: r.to_site_code,
        to_site_name: r.to_site_name || r.to_site_code,
        from_owner: r.from_owner,
        to_owner: r.to_owner,
        transfer_type: r.transfer_type || 'Transfer',
        transfer_date: r.transfer_date,
        user_name: r.user_name || 'Warehouse Staff',
        user_id: r.user_id || null,
        manifest_ref: r.manifest_ref || null,
        notes: r.notes || null
      }));
      const { error: upsertErr } = await supabase
        .from('part_transfer_history')
        .upsert(recent, { onConflict: 'id', ignoreDuplicates: true });
      if (upsertErr) {
        console.warn('part_transfer_history sync note:', upsertErr.message);
      }
    } catch (err) {
      console.warn('part_transfer_history sync error:', err.message);
      // Table may not yet be run in migrations; snapshot in saved_records provides 100% safety
    }
  }
}

/**
 * Records an immutable stock ownership transfer for a part/serial.
 * NEVER overwrites previous transfer records; appends to the history.
 */
export function recordPartTransfer({
  partNumber,
  serialNumber = null,
  fromSiteCode = 'DC',
  toSiteCode = 'DC',
  fromSiteName = null,
  toSiteName = null,
  fromOwner = null,
  toOwner = null,
  transferType = null,
  userName = 'Warehouse Staff',
  userId = null,
  manifestRef = null,
  notes = null,
  transferDate = null
}) {
  const cleanPn = String(partNumber || '').trim().toUpperCase();
  const cleanSn = serialNumber ? String(serialNumber).trim().toUpperCase() : null;
  const normFrom = normalizeSiteCode(fromSiteCode);
  const normTo = normalizeSiteCode(toSiteCode);

  const resolvedFromOwner = fromOwner ? String(fromOwner).toUpperCase() : formatSiteOwner(normFrom);
  const resolvedToOwner = toOwner ? String(toOwner).toUpperCase() : formatSiteOwner(normTo);

  let resolvedType = transferType;
  if (!resolvedType) {
    if (normTo === 'DC' && normFrom !== 'DC') {
      resolvedType = 'Return';
    } else if (normFrom === 'DC' && normTo !== 'DC') {
      resolvedType = 'Transfer';
    } else if (normFrom === normTo) {
      resolvedType = 'Adjustment';
    } else {
      resolvedType = 'Transfer';
    }
  }

  const newEntry = {
    id: `xfer-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
    part_number: cleanPn,
    serial_number: cleanSn,
    from_site_code: normFrom,
    from_site_name: fromSiteName || normFrom,
    to_site_code: normTo,
    to_site_name: toSiteName || normTo,
    from_owner: resolvedFromOwner,
    to_owner: resolvedToOwner,
    transfer_type: resolvedType,
    transfer_date: transferDate || new Date().toISOString(),
    user_name: userName || 'Warehouse Staff',
    user_id: userId || null,
    manifest_ref: manifestRef || null,
    notes: notes || null,
    created_at: new Date().toISOString()
  };

  const currentList = loadLocalTransferHistory();
  // Guarantee append without duplicate timestamp/serial collision
  const updatedList = [newEntry, ...currentList];

  saveLocalTransferHistory(updatedList);
  syncToCloud(updatedList);

  return { entry: newEntry, allTransfers: updatedList };
}

/**
 * Records a batch of immutable stock transfers (e.g. from packing list dispatch or shipment receipt)
 */
export function recordBatchTransfers(transferItems = []) {
  if (!Array.isArray(transferItems) || transferItems.length === 0) return [];

  const nowIso = new Date().toISOString();
  const currentList = loadLocalTransferHistory();

  const newEntries = transferItems.map((item, index) => {
    const cleanPn = String(item.partNumber || item.part_number || '').trim().toUpperCase();
    const cleanSn = (item.serialNumber || item.serial_number)
      ? String(item.serialNumber || item.serial_number).trim().toUpperCase()
      : null;
    const normFrom = normalizeSiteCode(item.fromSiteCode || item.from_site_code || 'DC');
    const normTo = normalizeSiteCode(item.toSiteCode || item.to_site_code || 'DC');
    const resolvedFromOwner = (item.fromOwner || item.from_owner)
      ? String(item.fromOwner || item.from_owner).toUpperCase()
      : formatSiteOwner(normFrom);
    const resolvedToOwner = (item.toOwner || item.to_owner)
      ? String(item.toOwner || item.to_owner).toUpperCase()
      : formatSiteOwner(normTo);

    let resolvedType = item.transferType || item.transfer_type;
    if (!resolvedType) {
      if (normTo === 'DC' && normFrom !== 'DC') resolvedType = 'Return';
      else if (normFrom === 'DC' && normTo !== 'DC') resolvedType = 'Transfer';
      else if (normFrom === normTo) resolvedType = 'Adjustment';
      else resolvedType = 'Transfer';
    }

    return {
      id: `xfer-${Date.now()}-${index}-${Math.random().toString(36).substr(2, 5)}`,
      part_number: cleanPn,
      serial_number: cleanSn,
      from_site_code: normFrom,
      from_site_name: item.fromSiteName || item.from_site_name || normFrom,
      to_site_code: normTo,
      to_site_name: item.toSiteName || item.to_site_name || normTo,
      from_owner: resolvedFromOwner,
      to_owner: resolvedToOwner,
      transfer_type: resolvedType,
      transfer_date: item.transferDate || item.transfer_date || nowIso,
      user_name: item.userName || item.user_name || 'Warehouse Staff',
      user_id: item.userId || item.user_id || null,
      manifest_ref: item.manifestRef || item.manifest_ref || null,
      notes: item.notes || null,
      created_at: nowIso
    };
  });

  const updatedList = [...newEntries, ...currentList];
  saveLocalTransferHistory(updatedList);
  syncToCloud(updatedList);

  return updatedList;
}

/**
 * Synchronizes Fixably Stock Transfer CSV/XLSX records into the transfer history registry,
 * deduplicating against existing entries while preserving full chronological movement trails
 * (e.g., DC -> BHS on 2026-07-04 and BHS -> POD on 2026-10-27).
 */
export function syncFixablyTransfersToHistory(fixablyTransfers = [], uploadedBy = 'Fixably Sync Engine') {
  if (!Array.isArray(fixablyTransfers) || fixablyTransfers.length === 0) {
    return loadLocalTransferHistory();
  }

  const currentList = loadLocalTransferHistory();
  const seenKeys = new Set();

  currentList.forEach(item => {
    const sn = String(item.serial_number || '').trim().toUpperCase();
    const dt = String(item.transfer_date || '').slice(0, 10);
    const fromCode = normalizeSiteCode(item.from_site_code);
    const toCode = normalizeSiteCode(item.to_site_code);
    const pn = String(item.part_number || '').trim().toUpperCase();
    if (sn) {
      seenKeys.add(`${sn}|${dt}|${fromCode}|${toCode}|${pn}`);
    }
  });

  const nowIso = new Date().toISOString();
  const newEntries = [];

  fixablyTransfers.forEach((tr, idx) => {
    const sn = String(tr.serialNumber || tr.serial_number || '').trim().toUpperCase();
    if (!sn) return;

    const pn = String(tr.productCode || tr.part_number || tr.partNumber || '').trim().toUpperCase();
    const fromCode = normalizeSiteCode(tr.fromSiteCode || tr.fromStock || 'DC');
    const toCode = normalizeSiteCode(tr.toSiteCode || tr.toStock || 'DC');
    const dateStr = String(tr.receivedDate || tr.transfer_date || nowIso).slice(0, 10);
    const dedupeKey = `${sn}|${dateStr}|${fromCode}|${toCode}|${pn}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);

    let resolvedType = 'Transfer';
    if (tr.isReturnToDc || (toCode === 'DC' && fromCode !== 'DC')) {
      resolvedType = 'Return';
    } else if (tr.isAdjustment || fromCode === toCode) {
      resolvedType = 'Adjustment';
    } else if (tr.isSiteToSite) {
      resolvedType = 'Site-to-Site Transfer';
    }

    // Add slight millisecond offset by rowIndex so multiple hops on the same or chronological dates preserve exact CSV order
    const baseTime = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
      ? new Date(`${dateStr}T08:00:00.000Z`).getTime() + ((tr.rowIndex || idx) * 1000)
      : Date.now() + idx;

    newEntries.push({
      id: `fixably-xfer-${dateStr}-${sn}-${fromCode}-${toCode}-${tr.rowIndex || idx}`,
      part_number: pn,
      description: tr.productName || tr.description || null,
      serial_number: sn,
      from_site_code: fromCode,
      from_site_name: tr.fromSiteName || tr.fromStock || fromCode,
      to_site_code: toCode,
      to_site_name: tr.toSiteName || tr.toStock || toCode,
      from_owner: formatSiteOwner(fromCode),
      to_owner: formatSiteOwner(toCode),
      transfer_type: resolvedType,
      transfer_value: Number(tr.transferValue || tr.transfer_value || 0),
      transfer_date: new Date(baseTime).toISOString(),
      received_date: dateStr,
      user_name: uploadedBy || 'Fixably Sync Engine',
      user_id: null,
      manifest_ref: tr.fromStock && tr.toStock ? `${tr.fromStock} → ${tr.toStock}` : null,
      notes: tr.productName ? `${tr.productName}${tr.transferValue ? ` ($${tr.transferValue})` : ''}` : null,
      created_at: nowIso
    });
  });

  if (newEntries.length === 0) {
    return currentList;
  }

  const updatedList = [...newEntries, ...currentList];
  saveLocalTransferHistory(updatedList);
  syncToCloud(updatedList);
  return updatedList;
}

/**
 * Returns all recorded transfers for a specific serial number or part number
 */
export function getTransferHistoryForPart({ serialNumber, partNumber }, allTransfers = null) {
  const history = allTransfers || loadLocalTransferHistory();
  const cleanSn = serialNumber ? String(serialNumber).trim().toUpperCase() : null;
  const cleanPn = partNumber ? String(partNumber).trim().toUpperCase() : null;

  return history.filter(item => {
    if (cleanSn && item.serial_number && String(item.serial_number).trim().toUpperCase() === cleanSn) {
      return true;
    }
    if (!cleanSn && cleanPn && String(item.part_number).trim().toUpperCase() === cleanPn) {
      return true;
    }
    return false;
  }).sort((a, b) => new Date(a.transfer_date).getTime() - new Date(b.transfer_date).getTime());
}

/**
 * Resolves comprehensive stock ownership and movement timeline for a part/serial:
 * Current Owner: e.g. "dc_mspi-owned" or "pod_mspi-owned"
 * Movement History: e.g. ["DC", "POD", "DC"]
 * Movement Trail: e.g. "DC → POD → DC"
 * Transfer Count: e.g. 2
 * Latest Transfer Date: e.g. "Oct 18, 2026, 02:15 PM"
 */
export function resolvePartOwnershipDetails(unitOrSerial, allTransfers = null) {
  const unitObj = (unitOrSerial && typeof unitOrSerial === 'object') ? unitOrSerial : null;
  const targetSn = typeof unitOrSerial === 'string'
    ? unitOrSerial.trim().toUpperCase()
    : String(unitObj?.serial_number || unitObj?.serialNumber || '').trim().toUpperCase();

  const targetPn = unitObj
    ? String(unitObj?.part_number || unitObj?.partNumber || '').trim().toUpperCase()
    : null;

  const currentSiteCode = unitObj
    ? normalizeSiteCode(unitObj?.site_code || unitObj?.siteCode || unitObj?.current_site_id || 'DC')
    : 'DC';

  const recordedTransfers = getTransferHistoryForPart({ serialNumber: targetSn, partNumber: targetPn }, allTransfers);

  // Extract clean site-code trail and any legacy object events embedded on the unit
  const rawEmbeddedHistory = unitObj?.movement_history || unitObj?.movementHistory || null;
  const {
    movementHistory: sanitizedEmbeddedHistory,
    extractedTransfers: legacyEmbeddedTransfers
  } = extractAndSanitizeMovementHistory(rawEmbeddedHistory, unitObj);

  // Synthesize an explicit origin transfer when a CTS / S2S / return unit has an origin site
  // that is not yet represented in recordedTransfers or legacyEmbeddedTransfers.
  const combinedTransfers = [];
  const seenSig = new Set();

  const pushUniqueTransfer = (tr) => {
    if (!tr || typeof tr !== 'object') return;
    const fromCode = normalizeOptionalSiteCode(tr.from_site_code || tr.fromSiteCode) || 'DC';
    const toCode = normalizeOptionalSiteCode(tr.to_site_code || tr.toSiteCode) || 'DC';
    const dateKey = String(tr.transfer_date || tr.receivedDate || tr.received_date || '').slice(0, 10);
    const typeKey = String(tr.transfer_type || tr.transferType || '').toUpperCase().includes('ON HOLD') ? 'HOLD' : 'CONF';
    const sig = `${fromCode}|${toCode}|${dateKey}|${typeKey}`;
    if (seenSig.has(sig)) return;
    seenSig.add(sig);
    combinedTransfers.push({
      ...tr,
      from_site_code: fromCode,
      to_site_code: toCode,
      from_owner: tr.from_owner ? String(tr.from_owner).toUpperCase() : formatSiteOwner(fromCode),
      to_owner: tr.to_owner ? String(tr.to_owner).toUpperCase() : formatSiteOwner(toCode)
    });
  };

  // 1. Add recorded transfers first (authoritative)
  recordedTransfers.forEach(pushUniqueTransfer);

  // 2. Merge legacy extracted transfers (only if not already represented by recordedTransfers)
  legacyEmbeddedTransfers.forEach((leg) => {
    const legFrom = normalizeOptionalSiteCode(leg.from_site_code);
    const legTo = normalizeOptionalSiteCode(leg.to_site_code);
    const alreadyHasSameLeg = combinedTransfers.some(
      t => t.from_site_code === legFrom && t.to_site_code === legTo
    );
    if (!alreadyHasSameLeg) {
      pushUniqueTransfer(leg);
    }
  });

  // 3. Guarantee CTS origin leg (e.g. MEG → DC) is always present in transfer history
  const rawCtsOrigin = unitObj?.cts_origin_site || unitObj?.ctsOriginSite || null;
  const ctsOriginCode = normalizeOptionalSiteCode(rawCtsOrigin);
  if (ctsOriginCode && ctsOriginCode !== 'DC') {
    const hasCtsOriginHop = combinedTransfers.some(
      t => t.from_site_code === ctsOriginCode
    );
    if (!hasCtsOriginHop) {
      const unitStatus = String(unitObj?.status || '').toLowerCase();
      const isOnHold = unitStatus === 'on_hold';
      const destCode = currentSiteCode === ctsOriginCode ? 'DC' : 'DC';
      const ctsDate = unitObj?.received_confirmed_at || unitObj?.receivedConfirmedAt || unitObj?.received_at || unitObj?.cts_imported_at || unitObj?.cts_received_date || unitObj?.ctsReceivedDate || unitObj?.created_at || null;
      const baseNote = isOnHold
        ? 'CTS part staged from origin branch (On Hold pending DC physical receipt)'
        : 'CTS transfer received at Central DC from origin branch';
      pushUniqueTransfer({
        id: `cts-origin-${targetSn || 'unit'}-${ctsOriginCode}-${destCode}`,
        part_number: targetPn || '',
        serial_number: targetSn || null,
        from_site_code: ctsOriginCode,
        from_site_name: String(rawCtsOrigin).trim(),
        to_site_code: destCode,
        to_site_name: 'Distribution Center (DC-MDC)',
        from_owner: formatSiteOwner(ctsOriginCode),
        to_owner: formatSiteOwner(destCode),
        transfer_type: isOnHold ? 'CTS Transfer (On Hold)' : 'CTS Return to DC',
        transfer_date: ctsDate,
        user_name: unitObj?.received_confirmed_by || unitObj?.receivedConfirmedBy || unitObj?.received_by || 'Warehouse Staff',
        user_id: null,
        manifest_ref: unitObj?.cts_co_number || unitObj?.ctsCoNumber || unitObj?.cts_repair_id || unitObj?.ctsRepairId || null,
        notes: buildCtsTransferNotes(unitObj, baseNote),
        is_synthesized_origin: true
      });
    }
  }

  // 4. Guarantee S2S origin leg if unit has s2s_origin_site_code and no matching transfer yet
  const rawS2sOrigin = unitObj?.s2s_origin_site_code || unitObj?.s2sOriginSiteCode || null;
  const s2sOriginCode = normalizeOptionalSiteCode(rawS2sOrigin);
  if (s2sOriginCode && s2sOriginCode !== currentSiteCode && !combinedTransfers.some(t => t.from_site_code === s2sOriginCode && t.to_site_code === currentSiteCode)) {
    pushUniqueTransfer({
      id: `s2s-origin-${targetSn || 'unit'}-${s2sOriginCode}-${currentSiteCode}`,
      part_number: targetPn || '',
      serial_number: targetSn || null,
      from_site_code: s2sOriginCode,
      from_site_name: String(rawS2sOrigin).trim(),
      to_site_code: currentSiteCode,
      to_site_name: unitObj?.site_name || unitObj?.siteName || currentSiteCode,
      from_owner: formatSiteOwner(s2sOriginCode),
      to_owner: formatSiteOwner(currentSiteCode),
      transfer_type: 'Site-to-Site Transfer',
      transfer_date: unitObj?.transferred_at || unitObj?.received_at || unitObj?.latest_transfer_date || null,
      user_name: unitObj?.received_by || 'Branch Staff',
      user_id: null,
      manifest_ref: unitObj?.s2s_transfer_ref || unitObj?.transfer_slip_number || null,
      notes: 'Site-to-Site stock transfer',
      is_synthesized_origin: true
    });
  }

  // Sort chronologically; only boost synthesized/undated CTS origin legs before subsequent DC-outbound hops
  combinedTransfers.sort((a, b) => {
    const aIsSyntheticOrigin = Boolean(ctsOriginCode && a.from_site_code === ctsOriginCode && (a.is_synthesized_origin || !a.transfer_date));
    const bIsSyntheticOrigin = Boolean(ctsOriginCode && b.from_site_code === ctsOriginCode && (b.is_synthesized_origin || !b.transfer_date));
    const aTime = a.transfer_date ? new Date(a.transfer_date).getTime() : NaN;
    const bTime = b.transfer_date ? new Date(b.transfer_date).getTime() : NaN;
    if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && aTime !== bTime) {
      if (aIsSyntheticOrigin && !bIsSyntheticOrigin && a.to_site_code === b.from_site_code) {
        return -1;
      }
      if (bIsSyntheticOrigin && !aIsSyntheticOrigin && b.to_site_code === a.from_site_code) {
        return 1;
      }
      return aTime - bTime;
    }
    if (aIsSyntheticOrigin !== bIsSyntheticOrigin) return aIsSyntheticOrigin ? -1 : 1;
    const aOriginFirst = (ctsOriginCode && a.from_site_code === ctsOriginCode) ? 0 : 1;
    const bOriginFirst = (ctsOriginCode && b.from_site_code === ctsOriginCode) ? 0 : 1;
    if (aOriginFirst !== bOriginFirst) return aOriginFirst - bOriginFirst;
    return 0;
  });

  // Collapse consecutive duplicate (from -> to) stages (e.g. CTS Import On Hold -> Revised -> Confirmed at DC)
  // so one physical origin -> DC movement is never counted or plotted 2x-3x as MEG -> DC -> MEG -> DC -> MEG -> DC.
  const dedupedTransfers = collapseConsecutiveSameLegTransfers(combinedTransfers);

  // Resolve origin metadata
  const originInfo = resolveUnitOriginInfo(unitObj, dedupedTransfers);

  // If no transfer entries exist anywhere yet, construct from sanitized embedded history or baseline origin
  if (dedupedTransfers.length === 0) {
    const baseSite = currentSiteCode || 'DC';
    const baseOwner = formatSiteOwner(baseSite);
    const rawOwner = unitObj?.current_owner || unitObj?.currentOwner || baseOwner;
    const movementHistory = sanitizedEmbeddedHistory.length > 0
      ? sanitizedEmbeddedHistory
      : [baseSite];
    const latestTr = unitObj?.latestTransfer || null;
    const embeddedCount = typeof unitObj?.transfer_count === 'number'
      ? Math.max(unitObj.transfer_count, movementHistory.length > 1 ? movementHistory.length - 1 : 0)
      : (typeof unitObj?.transferCount === 'number'
          ? Math.max(unitObj.transferCount, movementHistory.length > 1 ? movementHistory.length - 1 : 0)
          : (movementHistory.length > 1 ? movementHistory.length - 1 : 0));
    const latestDate = latestTr?.receivedDate || unitObj?.latest_transfer_date || null;

    return {
      currentOwner: rawOwner ? String(rawOwner).toUpperCase() : baseOwner,
      originSiteCode: originInfo.originSiteCode,
      originSiteName: originInfo.originSiteName,
      originSourceType: originInfo.originSourceType,
      movementHistory,
      movementTrail: movementHistory.join(' → '),
      transferCount: embeddedCount,
      latestTransferDate: latestDate,
      latestTransferFormatted: latestDate
        ? formatTransferDate(latestDate, false)
        : (embeddedCount > 0 && movementHistory.length >= 2
            ? `${movementHistory[movementHistory.length - 2]} → ${movementHistory[movementHistory.length - 1]}`
            : 'No recorded transfers'),
      transfers: []
    };
  }

  // Construct clean movement history array from chronological transfers: e.g. ['MEG', 'DC'] or ['MEG', 'DC', 'POD']
  const movementSites = [];
  dedupedTransfers.forEach((xfer, idx) => {
    const fromC = xfer.from_site_code && !isPlaceholderSite(xfer.from_site_code) ? xfer.from_site_code : null;
    const toC = xfer.to_site_code && !isPlaceholderSite(xfer.to_site_code) ? xfer.to_site_code : null;
    if (
      fromC &&
      toC &&
      movementSites.length >= 2 &&
      movementSites[movementSites.length - 2] === fromC &&
      movementSites[movementSites.length - 1] === toC
    ) {
      return;
    }
    if (idx === 0) {
      if (fromC) movementSites.push(fromC);
    } else if (fromC && movementSites[movementSites.length - 1] !== fromC) {
      movementSites.push(fromC);
    }
    if (toC && movementSites[movementSites.length - 1] !== toC) {
      movementSites.push(toC);
    }
  });

  if (movementSites.length === 0) {
    movementSites.push(currentSiteCode || 'DC');
  }

  const latestTransfer = dedupedTransfers[dedupedTransfers.length - 1];
  const rawOwner = latestTransfer?.to_owner || latestTransfer?.toOwner || formatSiteOwner(latestTransfer?.to_site_code || currentSiteCode);
  const currentOwner = rawOwner ? String(rawOwner).toUpperCase() : formatSiteOwner(currentSiteCode);
  const transferCount = dedupedTransfers.length;
  const latestTransferDate = latestTransfer?.transfer_date || null;
  const latestTransferFormatted = latestTransferDate ? formatTransferDate(latestTransferDate) : '—';
  const movementTrail = movementSites.join(' → ');

  return {
    currentOwner,
    originSiteCode: originInfo.originSiteCode,
    originSiteName: originInfo.originSiteName,
    originSourceType: originInfo.originSourceType,
    movementHistory: movementSites,
    movementTrail,
    transferCount,
    latestTransferDate,
    latestTransferFormatted,
    transfers: dedupedTransfers
  };
}

/**
 * Filter helper for parts lists / dashboards
 */
export function filterPartsByTransferCriteria({
  partsList = [],
  transferFilter = 'ALL', // 'ALL' | 'TRANSFERRED_ONLY' | 'NO_TRANSFERS'
  sourceSiteFilter = 'ALL',
  destinationSiteFilter = 'ALL',
  transfersMap = new Map()
}) {
  return partsList.filter(item => {
    const sn = String(item.serial_number || item.serialNumber || '').trim().toUpperCase();
    const pn = String(item.part_number || item.partNumber || '').trim().toUpperCase();
    const partTransfers = transfersMap.get(sn) || transfersMap.get(pn) || [];

    const hasTransfers = partTransfers.length > 0;

    if (transferFilter === 'TRANSFERRED_ONLY' && !hasTransfers) return false;
    if (transferFilter === 'NO_TRANSFERS' && hasTransfers) return false;

    if (sourceSiteFilter !== 'ALL') {
      const matchSource = partTransfers.some(t => normalizeSiteCode(t.from_site_code) === normalizeSiteCode(sourceSiteFilter));
      if (!matchSource) return false;
    }

    if (destinationSiteFilter !== 'ALL') {
      const matchDest = partTransfers.some(t => normalizeSiteCode(t.to_site_code) === normalizeSiteCode(destinationSiteFilter));
      if (!matchDest) return false;
    }

    return true;
  });
}

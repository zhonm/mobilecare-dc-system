/**
 * Intelligent Apple Part Number, Serial Number Validator & Barcode Security System
 */
import { defaultPartsCatalog } from '../data/defaultCatalog.js';
import appleStockingPrices from '../data/appleStockingPrices.json' with { type: 'json' };
import { formatSiteOwner, normalizeSiteCode, extractAndSanitizeMovementHistory } from '../services/transferHistoryService.js';

const catalogIndexCache = new WeakMap();
let defaultCatalogIndex = null;

function buildCatalogIndex(partsCatalog) {
  const baseList = Array.isArray(partsCatalog) ? partsCatalog : [];
  const fullCatalog = baseList.length > 0 ? [...baseList, ...(defaultPartsCatalog || [])] : (defaultPartsCatalog || []);
  const genuineParts = [];
  const byId = new Map();
  const byPnGenuine = new Map();
  const byPnAny = new Map();
  const byDescLowerGenuine = new Map();
  const byNormDescGenuine = new Map();
  const bySuffix = new Map();

  for (let i = 0; i < fullCatalog.length; i++) {
    const p = fullCatalog[i];
    if (!p) continue;
    if (p.id && !byId.has(p.id)) byId.set(p.id, p);

    const isGenuine = Boolean(p.description && !p.description.includes('Replacement Part ('));
    if (isGenuine) genuineParts.push(p);

    if (p.part_number) {
      const pnUpper = p.part_number.toUpperCase();
      if (isGenuine && !byPnGenuine.has(pnUpper)) byPnGenuine.set(pnUpper, p);
      if (!byPnAny.has(pnUpper)) byPnAny.set(pnUpper, p);

      const dashIdx = pnUpper.lastIndexOf('-');
      if (dashIdx !== -1 && dashIdx < pnUpper.length - 1) {
        const suf = pnUpper.slice(dashIdx + 1);
        if (!bySuffix.has(suf)) bySuffix.set(suf, p);
      }
      const digits = pnUpper.replace(/[^0-9]/g, '');
      if (digits.length >= 4) {
        const tail4 = digits.slice(-4);
        const tail5 = digits.length >= 5 ? digits.slice(-5) : '';
        const tail6 = digits.length >= 6 ? digits.slice(-6) : '';
        if (tail5 && !bySuffix.has(tail5)) bySuffix.set(tail5, p);
        if (tail6 && !bySuffix.has(tail6)) bySuffix.set(tail6, p);
        if (!bySuffix.has(tail4)) bySuffix.set(tail4, p);
      }
    }

    if (isGenuine && p.description) {
      const descLower = p.description.trim().toLowerCase();
      if (descLower && !byDescLowerGenuine.has(descLower)) byDescLowerGenuine.set(descLower, p);
      const normDesc = p.description.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (normDesc && !byNormDescGenuine.has(normDesc)) byNormDescGenuine.set(normDesc, p);
    }
  }

  return {
    fullCatalog,
    genuineParts,
    byId,
    byPnGenuine,
    byPnAny,
    byDescLowerGenuine,
    byNormDescGenuine,
    bySuffix
  };
}

function getCatalogIndex(partsCatalog = []) {
  if (!Array.isArray(partsCatalog) || partsCatalog.length === 0) {
    if (!defaultCatalogIndex) {
      defaultCatalogIndex = buildCatalogIndex([]);
    }
    return defaultCatalogIndex;
  }
  const cached = catalogIndexCache.get(partsCatalog);
  if (cached && cached.length === partsCatalog.length) {
    return cached.index;
  }
  const index = buildCatalogIndex(partsCatalog);
  catalogIndexCache.set(partsCatalog, { length: partsCatalog.length, index });
  return index;
}

/**
 * Validates if a given string is a legitimate Apple Serial Number
 * @param {string} rawSerial - The serial number string to validate
 * @param {string} currentPn - The currently selected or scanned Part Number (to check for duplicates)
 * @param {Array} partsCatalog - Catalog of parts to verify the serial is not actually a part name/number
 * @returns {{ isValid: boolean, error?: string, cleanSerial?: string, isPartNumber?: boolean }}
 */
export function validateAppleSerialNumber(rawSerial, currentPn = '', partsCatalog = []) {
  if (!rawSerial) {
    return { isValid: false, error: 'Serial Number cannot be empty.' };
  }

  let str = String(rawSerial).trim();

  // Strip standard barcode GS1 prefixes 'S' or '1S' if length >= 11 (e.g. SF8Y6234C9AR231LB3 -> F8Y6234C9AR231LB3)
  if (/^1?S[A-Za-z0-9]{10,24}$/i.test(str) && str.length >= 11) {
    str = str.replace(/^1?S/i, '');
  }

  // Strip GS1 control characters
  // eslint-disable-next-line no-control-regex
  str = str.replace(/[\u001d\u001e\u0006\r\n]/g, '').trim();

  const cleanSerial = str.toUpperCase();
  const cleanPn = String(currentPn || '').trim().toUpperCase();

  // 1. Security Check: Serial Number cannot equal Part Number
  if (cleanPn && (cleanSerial === cleanPn || cleanSerial.replace(/[^A-Z0-9]/g, '') === cleanPn.replace(/[^A-Z0-9]/g, ''))) {
    return {
      isValid: false,
      isPartNumber: true,
      error: `Invalid Serial Number: The serial number cannot be identical to the Part Number (${cleanSerial}).`,
      cleanSerial
    };
  }

  // 2. Security Check: Reject standard Apple Part Number patterns (661-xxxxx, 660-xxxxx, 668-xxxxx, P661-xxxxx, 661xxxxx)
  if (/^(?:ZP|PP|Z|1P|P|S|1S)?66[0-9]-?\d{4,6}$/i.test(cleanSerial) || /^\d{3}-\d{4,6}$/.test(cleanSerial)) {
    return {
      isValid: false,
      isPartNumber: true,
      error: `"${cleanSerial}" is an Apple Part Number (P/N), not a Serial Number. Please scan the component's unique Serial Number barcode.`,
      cleanSerial
    };
  }

  // 3. Security Check: Reject if input matches any part description in catalog (e.g., "Battery, iPhone 14")
  const matchedPart = resolvePartInfo(cleanSerial, partsCatalog);
  if (matchedPart && (cleanSerial.includes('661') || cleanSerial.includes('660') || cleanSerial.includes('668') || cleanSerial.includes('Battery') || cleanSerial.includes('Display') || cleanSerial.length < 10)) {
    return {
      isValid: false,
      isPartNumber: true,
      error: `"${cleanSerial}" is a Part Description/SKU (${matchedPart.part_number}). Please scan the part's unique Serial Number barcode.`,
      cleanSerial
    };
  }

  // 3b. Security Check: Reject Shipping Box / Apple Regulatory QR URLs (e.g., HTTP://REGULATORYINFO.APPLE.COM/SHIPPINGBOX)
  if (/(https?:\/\/|www\.|\.com\b|regulatoryinfo|shippingbox|:\/\/)/i.test(cleanSerial)) {
    return {
      isValid: false,
      error: `Shipping Box QR URL Detected ("${cleanSerial}"). Please scan the component's unique hardware Serial Number barcode, not the shipping box regulatory URL.`,
      cleanSerial
    };
  }

  // 4. Security Check: Alphanumeric format check (Apple serials contain only letters and digits, no hyphens, spaces, or symbols)
  if (/[^A-Z0-9]/i.test(cleanSerial)) {
    return {
      isValid: false,
      error: `Invalid Serial Format: Serial contains illegal characters. Apple serial numbers contain only uppercase letters and digits.`,
      cleanSerial
    };
  }

  // Apple replacement parts (P/N 661-xxxxx or catalog components like Battery, Display, Camera)
  // ALWAYS have full serial numbers of at least 15 characters (standard Apple component format is 17 alphanumeric chars).
  // Device serials (Macs, iPads, iPhones) can be 10 or 12 characters.
  const isComponentPart = /^66[0-9]-?\d{4,6}$/i.test(cleanPn) || 
    (Array.isArray(partsCatalog) && partsCatalog.some(p => p.part_number?.toUpperCase() === cleanPn && 
      (p.category_id === 'cat-battery' || p.category_id === 'cat-display' || /battery|display|camera/i.test(p.description || ''))));

  const minAllowedLength = isComponentPart ? 15 : 8;

  if (cleanSerial.length < minAllowedLength) {
    return {
      isValid: false,
      error: isComponentPart
        ? `Incomplete Serial Number (${cleanSerial.length} chars). Apple component replacement serials must be complete (17 characters, min 15). Please scan the full barcode.`
        : `Serial Number too short (${cleanSerial.length} chars). Apple serial numbers must be at least 8-10 alphanumeric characters.`,
      cleanSerial
    };
  }

  if (cleanSerial.length > 26) {
    return {
      isValid: false,
      error: `Serial Number too long (${cleanSerial.length} chars). Maximum allowed is 26 characters.`,
      cleanSerial
    };
  }

  // 5. Security Check: Reject generic dummy test words
  const genericWords = ['UNKNOWN', 'SERIAL', 'SERIALNUMBER', 'TEST1234', 'SAMPLE123', 'BATTERY', 'DISPLAY', 'IPHONE14', 'IPHONE15', 'IPHONE13', 'DEFAULT'];
  if (genericWords.includes(cleanSerial)) {
    return {
      isValid: false,
      error: `Invalid Serial Number: "${cleanSerial}" is a placeholder and not a genuine Apple component serial.`,
      cleanSerial
    };
  }

  return {
    isValid: true,
    cleanSerial
  };
}

/**
 * Intelligently resolves raw barcode, scanned text, SKU, or typo input to genuine Apple Part catalog entry
 * Canonicalizes 660-xxxxx, 668-xxxxx, 662-xxxxx, and "Replacement Part (66x-xxxxx)" to canonical "661-xxxxx"
 */
export function resolvePartInfo(rawInput, partsCatalog = []) {
  if (!rawInput) return null;
  let str = String(rawInput).trim();
  if (!str) return null;

  // 1. Clean GS1 Datamatrix / QR code control characters & prefixes
  if (str.startsWith('[)>') || str.includes('06\u001d') || str.includes('\u001d') || str.includes('\u001e')) {
    const pMatch = str.match(/P([0-9]{3}-?[0-9]{4,6})/i);
    if (pMatch) str = pMatch[1];
  }
  
  const rawUpper = str.toUpperCase();
  const index = getCatalogIndex(partsCatalog);
  const { genuineParts, byPnGenuine, byPnAny, byDescLowerGenuine, byNormDescGenuine, bySuffix } = index;

  // 0. Exact raw match first (preserves prefixed Apple PNs like ZP923-13786, ZM661-xxxxx, S4883Z/A)
  const exactRawMatch = byPnGenuine.get(rawUpper) || byPnAny.get(rawUpper);
  if (exactRawMatch) return exactRawMatch;

  // Clean P / 1P / ZP / PP prefixes for Apple barcodes (e.g. P661-30373 -> 661-30373, ZP661-30373 -> 661-30373)
  if (/^(?:1?P|ZP|PP|Z)[0-9]{3}-?[0-9]{4,6}$/i.test(str)) {
    str = str.replace(/^(?:1?P|ZP|PP|Z)/i, '');
  }

  // Format 8-digit or 9-digit string 66130373 -> 661-30373, 66030373 -> 660-30373, 66830373 -> 668-30373
  if (/^[0-9]{3}[0-9]{4,6}$/.test(str)) {
    str = `${str.slice(0, 3)}-${str.slice(3)}`;
  }

  // Extract from "Replacement Part (660-30373)" or "Replacement Part (923-09536)" or "Part 076-00580"
  const embeddedPnMatch = str.match(/\b\d{3}-(?=[A-Z0-9]*\d)[A-Z0-9]{4,6}\b/i);
  if (embeddedPnMatch) {
    str = embeddedPnMatch[0];
  }

  const clean = str.toUpperCase();
  const normalizedInput = str.toLowerCase().replace(/[^a-z0-9]/g, '');

  // A. Canonicalize 660-xxxxx, 668-xxxxx, 662-xxxxx to canonical Apple 661-xxxxx
  if (/^66[0-9]-([0-9]{4,6})$/i.test(clean)) {
    const suffix = clean.match(/^66[0-9]-([0-9]{4,6})$/i)[1];
    const canonicalPn = `661-${suffix}`;
    const foundCanonical = byPnGenuine.get(canonicalPn) || byPnAny.get(canonicalPn);
    if (foundCanonical) return foundCanonical;
  }

  // B. Exact Match on part_number in genuine catalog first
  let found = byPnGenuine.get(clean);
  if (found) return found;

  // C. Match without hyphens or prefix variations (e.g. "66130373", "66030373", "66830373")
  const digitsOnly = clean.replace(/[^0-9]/g, '');
  if (digitsOnly.length >= 7 && digitsOnly.startsWith('66')) {
    const suffix = digitsOnly.slice(3);
    found = bySuffix.get(suffix);
    if (found) return found;
  }

  // D. Match by 4-6 digit numeric suffix (e.g. "30373" -> "661-30373")
  if (/^[0-9]{4,6}$/.test(clean)) {
    found = bySuffix.get(clean);
    if (found) return found;
  }

  // E. Exact Match on description (e.g. "Battery, iPhone 14")
  found = byDescLowerGenuine.get(str.toLowerCase());
  if (found) return found;

  // F. Normalized description match (ignoring spaces, punctuation, commas)
  found = byNormDescGenuine.get(normalizedInput);
  if (found) return found;

  // G. Keyword & Model Matching (e.g. "Battery, iPhone 14", "iPhone 14 battery", "Display 16 Pro Max", etc.)
  const isBattery = /battery/i.test(str);
  const isDisplay = /display|screen|oled/i.test(str);
  const isCamera = /camera/i.test(str);
  const isBackGlass = /back\s*glass|rear\s*glass/i.test(str);

  const modelRegexes = [
    /iphone\s*16\s*pro\s*max/i,
    /iphone\s*16\s*pro/i,
    /iphone\s*16\s*plus/i,
    /iphone\s*16/i,
    /iphone\s*15\s*pro\s*max/i,
    /iphone\s*15\s*pro/i,
    /iphone\s*15\s*plus/i,
    /iphone\s*15/i,
    /iphone\s*14\s*pro\s*max/i,
    /iphone\s*14\s*pro/i,
    /iphone\s*14\s*plus/i,
    /iphone\s*14/i,
    /iphone\s*13\s*pro\s*max/i,
    /iphone\s*13\s*pro/i,
    /iphone\s*13\s*mini/i,
    /iphone\s*13/i,
    /iphone\s*12\s*pro\s*max/i,
    /iphone\s*12\s*pro/i,
    /iphone\s*12\s*mini/i,
    /iphone\s*12/i,
    /iphone\s*11\s*pro\s*max/i,
    /iphone\s*11\s*pro/i,
    /iphone\s*11/i,
    /iphone\s*se/i
  ];

  for (const reg of modelRegexes) {
    if (reg.test(str)) {
      found = genuineParts.find(p => {
        const pModel = (p.iphone_model || '').toLowerCase();
        const pDesc = (p.description || '').toLowerCase();
        const matchModel = reg.test(pModel) || reg.test(pDesc);
        if (!matchModel) return false;
        if (isBattery && (pDesc.includes('battery') || p.category_id === 'cat-battery')) return true;
        if (isDisplay && (pDesc.includes('display') || pDesc.includes('screen') || p.category_id === 'cat-display')) return true;
        if (isCamera && (pDesc.includes('camera') || p.category_id === 'cat-camera')) return true;
        if (isBackGlass && (pDesc.includes('back glass') || pDesc.includes('rear') || p.category_id === 'cat-backglass')) return true;
        return false;
      });
      if (found) return found;
    }
  }

  // H. Partial substring match in genuine catalog (skip O(N) scan for SKU-shaped codes that already missed exact maps)
  const looksLikeSkuCode = /^(?:[A-Z]{1,3})?[0-9]{3}-?[0-9]{4,6}(?:\/[A-Z])?$/i.test(clean);
  if (!looksLikeSkuCode) {
    const sLower = str.toLowerCase();
    found = genuineParts.find(p => {
      if (!p.description) return false;
      const pDesc = p.description.toLowerCase();
      return pDesc.includes(sLower) || sLower.includes(pDesc);
    });
    if (found) return found;
  }

  // I. Fallback to any exact match in catalog
  found = byPnAny.get(clean);
  if (found) return found;

  return null;
}

/**
 * Detects whether a site object is a provincial service branch
 * (i.e. not the DC Central Warehouse and not a Metro Manila ASP site).
 */
export function isProvincialSite(site) {
  if (!site) return false;
  if (site.is_dc || site.code === 'DC-MDC' || site.code === 'DC') return false;
  const region = (site.region || '').trim().toLowerCase();
  if (region === 'metro manila' || region === 'ncr') return false;
  if (region && region !== 'metro manila' && region !== 'ncr') return true;

  const name = (site.name || '').toLowerCase();
  const code = (site.code || '').toUpperCase().trim();
  const isMM = (
    code.includes('BHS') || name.includes('bonifacio') || name.includes('high street') ||
    code.includes('GB3') || name.includes('greenbelt') ||
    code.includes('PPM') || name.includes('power plant') || name.includes('rockwell') ||
    code.includes('GL5') || code.includes('GLS') || name.includes('glorietta') ||
    code.includes('SMS') || name.includes("s'maison") || name.includes('smaison') ||
    code.includes('MOA') || name.includes('mall of asia') ||
    code.includes('POD') || name.includes('podium') ||
    code.includes('MEG') || name.includes('megamall') ||
    code.includes('ANX') || name.includes('annex') ||
    code.includes('TRI') || name.includes('trinoma') ||
    code.includes('VN') || name.includes('vertis')
  );
  return !isMM;
}

/**
 * Standardizes raw inventory units imported from local storage, CSV/Excel, or Supabase,
 * resolves genuine Apple parts metadata, enforces strict canonical schema,
 * AND purges invalid units where serial number was erroneously saved as a part number.
 */
export function normalizeInventoryUnits(units = [], partsCatalog = []) {
  if (!Array.isArray(units)) return [];
  const index = getCatalogIndex(partsCatalog);
  const defaultFallbackPart = index.fullCatalog.find(p => p.part_number && p.part_number.startsWith('661-')) || defaultPartsCatalog[0];
  const resolveCache = new Map();
  const resolveCached = (input) => {
    if (!input) return null;
    if (resolveCache.has(input)) return resolveCache.get(input);
    const res = resolvePartInfo(input, partsCatalog);
    resolveCache.set(input, res);
    return res;
  };

  const enrichUnitWithOwnership = (resolvedUnit, rawUnit) => {
    const rawNotes = rawUnit?.notes || '';
    let meta = null;
    if ((!rawUnit?.current_owner || !rawUnit?.movement_history || !rawUnit?.cts_origin_site) && typeof rawNotes === 'string' && rawNotes.includes('__META__')) {
      try {
        const match = rawNotes.match(/__META__:(.+)$/);
        if (match) meta = JSON.parse(match[1]);
      } catch {}
    }

    const rawCurrentOwner = rawUnit?.current_owner || meta?.current_owner || null;
    const normSite = normalizeSiteCode(rawUnit?.site_code || rawUnit?.current_site_id || 'DC');
    const resolvedOwner = (rawCurrentOwner ? String(rawCurrentOwner).toUpperCase() : null) || formatSiteOwner(normSite);
    const rawMovement = rawUnit?.movement_history || meta?.movement_history || null;
    const mergedForOrigin = {
      ...resolvedUnit,
      ...rawUnit,
      cts_origin_site: rawUnit?.cts_origin_site || resolvedUnit?.cts_origin_site || meta?.cts_origin_site || null,
      s2s_origin_site_code: rawUnit?.s2s_origin_site_code || resolvedUnit?.s2s_origin_site_code || meta?.s2s_origin_site_code || null,
      previous_site_code: rawUnit?.previous_site_code || resolvedUnit?.previous_site_code || meta?.previous_site_code || null
    };

    const { movementHistory: resolvedMovement, extractedTransfers } = extractAndSanitizeMovementHistory(rawMovement, mergedForOrigin);
    const preservedLegacyEvents = extractedTransfers.length > 0
      ? extractedTransfers
      : (Array.isArray(rawUnit?.legacy_movement_events) && rawUnit.legacy_movement_events.length > 0
          ? rawUnit.legacy_movement_events
          : null);

    const minTransfersFromTrail = resolvedMovement.length > 1 ? resolvedMovement.length - 1 : 0;
    const transferCount = typeof rawUnit?.transfer_count === 'number'
      ? Math.max(rawUnit.transfer_count, minTransfersFromTrail)
      : minTransfersFromTrail;

    return {
      ...resolvedUnit,
      ...(mergedForOrigin.cts_origin_site ? { cts_origin_site: mergedForOrigin.cts_origin_site } : {}),
      ...(mergedForOrigin.s2s_origin_site_code ? { s2s_origin_site_code: mergedForOrigin.s2s_origin_site_code } : {}),
      ...(mergedForOrigin.previous_site_code ? { previous_site_code: mergedForOrigin.previous_site_code } : {}),
      current_owner: resolvedOwner,
      movement_history: resolvedMovement,
      ...(preservedLegacyEvents ? { legacy_movement_events: preservedLegacyEvents } : {}),
      transfer_count: transferCount,
      latest_transfer_date: rawUnit?.latest_transfer_date || meta?.latest_transfer_date || null
    };
  };

  return units
    .filter(u => {
      if (!u || typeof u !== 'object') return false;
      const s = String(u.serial_number || '').trim();
      const pn = String(u.part_number || '').trim();
      // Only reject units where serial number, part number, and description are all completely absent
      if (!s && !pn && !u.description) return false;
      return true;
    })
    .map(u => {
      // O(1) fast-path for historical `used` records that already carry a valid part number & description
      if (String(u.status || '').toLowerCase() === 'used' && u.part_number && u.description) {
        return enrichUnitWithOwnership(u, u);
      }
      const rawPn = u.part_number || '';
      const cleanRawPn = String(rawPn || '').trim().toUpperCase();
      const hasExplicitValidApplePn = /^(?:[A-Z]{0,3}\d{3}-\d{4,6}|[A-Z0-9]{2,4}-\d{4,6})$/i.test(cleanRawPn);
      const rawDesc = u.description || '';
      const rawNotes = u.notes || '';
      const rawNotesUpper = rawNotes.toUpperCase();
      const rawAssignment = u.intake_assignment || (
        /\bCTS\b/.test(rawNotesUpper) || rawNotesUpper.includes('CONVERT TO STOCK')
          ? 'CTS - Convert to Stock'
          : rawNotesUpper.includes('TRANSFER PARTS')
          ? 'Transfer Parts'
          : rawNotesUpper.includes('SVNR')
          ? 'SVNR - Service Non-Repair'
          : rawNotesUpper.includes('CRBR')
          ? 'DC - CRBR'
          : 'MDC - Forecasting'
      );
      const rawAssignUpper = String(rawAssignment).toUpperCase();
      const intakeAssignment = /\bCTS\b/.test(rawAssignUpper) || rawAssignUpper.includes('CONVERT TO STOCK')
        ? 'CTS - Convert to Stock'
        : rawAssignUpper.includes('TRANSFER PARTS') || rawAssignUpper === 'TRANSFER'
        ? 'Transfer Parts'
        : rawAssignUpper.includes('SVNR')
        ? 'SVNR - Service Non-Repair'
        : rawAssignUpper.includes('CRBR')
        ? 'DC - CRBR'
        : 'MDC - Forecasting';
      const notes = u.intake_assignment
        ? (rawNotes && !/\bCTS\b/.test(rawNotesUpper) && !rawNotesUpper.includes('CONVERT TO STOCK') && !rawNotes.includes('CRBR') && !rawNotes.includes('SVNR') && !rawNotesUpper.includes('TRANSFER PARTS') && !rawNotes.includes('Forecasting') ? `${intakeAssignment} | ${rawNotes}` : intakeAssignment)
        : (rawNotes || intakeAssignment);

      // 0. Primary Resolution: Match by part_id in catalog (e.g., from relational Supabase inventory_units)
      // GUARD: Never let a stale/fallback part_id overwrite a different explicit valid Apple Part Number.
      if (u.part_id) {
        const foundById = index.byId.get(u.part_id);
        if (foundById && (!hasExplicitValidApplePn || String(foundById.part_number || '').trim().toUpperCase() === cleanRawPn)) {
          const gsxPrice = Number(appleStockingPrices?.[String(foundById.part_number || '').toUpperCase()]) || 0;
          return enrichUnitWithOwnership({
            ...u,
            part_id: foundById.id,
            part_number: foundById.part_number,
            description: foundById.description,
            category_id: foundById.category_id || u.category_id,
            intake_assignment: intakeAssignment,
            notes: notes,
            stocking_price: gsxPrice || foundById.stocking_price || u.stocking_price || 99
          }, u);
        }
        // Handle part_id containing embedded PN (e.g. "part-661-56125" or "part-661-30373")
        const embeddedInId = !hasExplicitValidApplePn ? String(u.part_id).match(/66[0-9]-?[0-9]{4,6}/i) : null;
        if (embeddedInId) {
          const resolvedFromId = resolveCached(embeddedInId[0]);
          if (resolvedFromId) {
            return enrichUnitWithOwnership({
              ...u,
              part_id: resolvedFromId.id,
              part_number: resolvedFromId.part_number,
              description: resolvedFromId.description,
              category_id: resolvedFromId.category_id || u.category_id,
              intake_assignment: intakeAssignment,
              notes: notes,
              stocking_price: resolvedFromId.stocking_price || u.stocking_price || 99
            }, u);
          }
        }
      }

      // 1. Resolve canonical Apple Genuine Part info (handles 660-xxxxx, 668-xxxxx, 661-xxxxx, 5-digit suffixes, barcodes, descriptions)
      if (rawPn && rawPn.toUpperCase() !== 'PART' && rawPn.toUpperCase() !== 'PART-UNKNOWN') {
        const resolved = resolveCached(rawPn);
        if (resolved) {
          return enrichUnitWithOwnership({
            ...u,
            part_id: resolved.id || u.part_id,
            part_number: resolved.part_number,
            description: resolved.description,
            category_id: resolved.category_id || u.category_id,
            intake_assignment: intakeAssignment,
            notes: notes,
            stocking_price: resolved.stocking_price || u.stocking_price || 99
          }, u);
        }
      }

      // 2. Exact match in catalog
      if (rawPn && rawPn.toUpperCase() !== 'PART' && rawPn.toUpperCase() !== 'PART-UNKNOWN') {
        const exactPart = index.byPnAny.get(rawPn.toUpperCase());
        if (exactPart) {
          return enrichUnitWithOwnership({
            ...u,
            part_id: exactPart.id || u.part_id,
            part_number: exactPart.part_number,
            description: exactPart.description,
            category_id: exactPart.category_id || u.category_id,
            intake_assignment: intakeAssignment,
            notes: notes,
            stocking_price: exactPart.stocking_price || u.stocking_price || 99
          }, u);
        }
      }

      // 3. Resolve by Description (ONLY when unit has no explicit valid Apple Part Number)
      if (!hasExplicitValidApplePn && rawDesc && rawDesc.toLowerCase() !== 'service replacement part' && !rawDesc.toLowerCase().includes('replacement part (')) {
        const resolvedDesc = resolveCached(rawDesc);
        if (resolvedDesc) {
          return enrichUnitWithOwnership({
            ...u,
            part_id: resolvedDesc.id || u.part_id,
            part_number: resolvedDesc.part_number,
            description: resolvedDesc.description,
            category_id: resolvedDesc.category_id || u.category_id,
            intake_assignment: intakeAssignment,
            notes: notes,
            stocking_price: resolvedDesc.stocking_price || u.stocking_price || 99
          }, u);
        }
      }

      // 4. Fallback extraction of 4-6 digit numeric suffix (ONLY when unit has no explicit valid Apple Part Number)
      const numMatch = !hasExplicitValidApplePn ? `${rawPn} ${rawDesc}`.match(/(\d{4,6})/) : null;
      if (numMatch) {
        const suffix = numMatch[1];
        const matchBySuffix = index.bySuffix.get(suffix);
        if (matchBySuffix) {
          return enrichUnitWithOwnership({
            ...u,
            part_id: matchBySuffix.id || u.part_id,
            part_number: matchBySuffix.part_number,
            description: matchBySuffix.description,
            category_id: matchBySuffix.category_id || u.category_id,
            intake_assignment: intakeAssignment,
            notes: notes,
            stocking_price: matchBySuffix.stocking_price || u.stocking_price || 99
          }, u);
        }
      }

      // 5. Ultimate Fallback: Preserve valid Apple Part Numbers & GSX prices without stamping an unrelated fallbackPart.id
      const fallbackPart = defaultFallbackPart;
      const safePn = (cleanRawPn && cleanRawPn !== 'PART' && cleanRawPn !== 'PART-UNKNOWN')
        ? cleanRawPn
        : (fallbackPart?.part_number || '661-30373');
      const safeDesc = (rawDesc && rawDesc.toLowerCase() !== 'service replacement part' && !rawDesc.toLowerCase().includes('replacement part ('))
        ? rawDesc
        : (fallbackPart?.description || 'Apple Genuine Service Part');
      const gsxLookupPrice = Number(appleStockingPrices?.[safePn]) || 0;

      return enrichUnitWithOwnership({
        ...u,
        part_id: hasExplicitValidApplePn ? null : (fallbackPart?.id || u.part_id),
        part_number: safePn,
        description: safeDesc,
        intake_assignment: intakeAssignment,
        notes: notes,
        stocking_price: gsxLookupPrice || u.stocking_price || 100
      }, u);
    });
}

/**
 * Restricts parts catalog strictly to Displays and Batteries for iPhone 13 series and newer models
 * (iPhone 13, 14, 15, 16, 17 series and above).
 * Excludes all older models (iPhone 12, 11, X, 8, SE, etc.) and all other part categories.
 *
 * @param {Object} part - Part object containing description, category_id, iphone_model, etc.
 * @returns {boolean}
 */
export function isDisplayOrBatteryForIPhone13Plus(part) {
  if (!part) return false;

  const desc = String(part.description || '').toLowerCase();
  const cat = String(part.category_id || part.category || '').toLowerCase();
  const model = String(part.iphone_model || part.model || desc || '').toLowerCase();

  // 1. Must be a Display or Battery component
  const isDisplay = cat.includes('display') || desc.includes('display') || desc.includes('screen') || desc.includes('oled');
  const isBattery = cat.includes('battery') || desc.includes('battery');

  if (!isDisplay && !isBattery) {
    return false;
  }

  // 2. Reject non-display/battery components that might have "display" or "battery" in their text
  if (
    desc.includes('camera') ||
    desc.includes('truedepth') ||
    desc.includes('back glass') ||
    desc.includes('rear glass') ||
    desc.includes('rear system') ||
    desc.includes('enclosure') ||
    desc.includes('housing') ||
    desc.includes('screw') ||
    desc.includes('speaker') ||
    desc.includes('receiver') ||
    desc.includes('taptic') ||
    desc.includes('bracket') ||
    desc.includes('flex') ||
    cat.includes('camera') ||
    cat.includes('enclosure') ||
    cat.includes('backglass')
  ) {
    return false;
  }

  // 3. Must be iPhone 13 series or newer (13, 14, 15, 16, 17, ...)
  const is13Plus = (
    model.includes('iphone 13') ||
    model.includes('iphone 14') ||
    model.includes('iphone 15') ||
    model.includes('iphone 16') ||
    model.includes('iphone 17') ||
    /iphone\s*(1[3-9]|[2-9][0-9])/i.test(model) ||
    /iphone\s*(1[3-9]|[2-9][0-9])/i.test(desc)
  );

  // 4. Reject older iPhone models if they don't match 13+
  const isLegacy = (
    model.includes('iphone 12') ||
    model.includes('iphone 11') ||
    model.includes('iphone se') ||
    model.includes('iphone x') ||
    model.includes('iphone 8') ||
    model.includes('iphone 7') ||
    model.includes('iphone 6')
  );

  if (isLegacy && !is13Plus) {
    return false;
  }

  return Boolean(is13Plus);
}

/**
 * Normalizes case and spacing for Apple iPhone model strings
 * e.g., "iphone 17 pro max" -> "iPhone 17 Pro Max"
 */
export function normalizeIPhoneModelCase(str) {
  if (!str) return 'Apple iPhone';
  let s = str.trim().replace(/\s+/g, ' ');
  // Replace iphone with iPhone
  s = s.replace(/^iphone/i, 'iPhone');
  // Normalize sub-models
  s = s.replace(/\bpro\s*max\b/i, 'Pro Max');
  s = s.replace(/\bpro\b/i, 'Pro');
  s = s.replace(/\bplus\b/i, 'Plus');
  s = s.replace(/\bmini\b/i, 'mini');
  s = s.replace(/\bultra\b/i, 'Ultra');
  s = s.replace(/\bair\b/i, 'Air');
  s = s.replace(/\bse(?:\s*(\d+))?\b/i, (m, g1) => g1 ? `SE (Gen ${g1})` : 'SE');
  return s;
}

/**
 * Intelligently extracts and standardizes canonical Apple device models from raw model and description strings.
 * Handles cases where model is generic (e.g. "iPhone", "Apple iPhone"), has variant prefixes ("pSIM, iPhone 17 Pro"),
 * or contains part descriptions ("SVC,IPHONE 14 PRO MAX, BATTERY", "Battery, eSIM, iPhone 17 Pro Max").
 */
export function resolveCanonicalIPhoneModel(rawModel = '', description = '') {
  const m = String(rawModel || '').trim();
  const desc = String(description || '').trim();

  // Pattern matching standard Apple iPhone model definitions (iPhone + Generation / Family + Variant)
  const modelRegex = /iPhone\s*(?:(?:1[1-9]|[2-9][0-9]|[6-9])|Air|SE(?:\s*\d+)?|XR|XS|X)(?:\s*(?:Pro\s*Max|Pro|Plus|mini|Ultra|Max|e))?/i;

  const isGenericOrMessyModel = !m ||
    /^apple\s*iphone$/i.test(m) ||
    /^iphone$/i.test(m) ||
    /^apple$/i.test(m) ||
    /^(battery|display|camera|svc|psim|esim)/i.test(m) ||
    m.includes(',') ||
    !modelRegex.test(m);

  // If rawModel is generic, messy, or doesn't have a specific model, extract from description
  if (isGenericOrMessyModel) {
    const descMatch = desc.match(modelRegex);
    if (descMatch) {
      return normalizeIPhoneModelCase(descMatch[0]);
    }
  }

  // Extract from rawModel if matched
  const rawMatch = m.match(modelRegex);
  if (rawMatch) {
    return normalizeIPhoneModelCase(rawMatch[0]);
  }

  // Universal / Other components
  if (m.toLowerCase().includes('universal') || desc.toLowerCase().includes('universal')) {
    return 'Universal / Multi-Model';
  }

  if (m && !isGenericOrMessyModel) {
    return normalizeIPhoneModelCase(m);
  }

  return 'Universal / Multi-Model';
}


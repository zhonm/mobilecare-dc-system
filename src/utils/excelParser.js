import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import { calculateForecastByModel, calculateLinearRegressionForecast, calculateRecommendedOrder } from './forecastEngine.js';
import {
  calculateOptionAAllocation,
  allocatePartToSites,
  calculateWeeklySplit,
  calculateWeeklySiteAllocations,
  balanceCatalogWeeklyAllocations,
  getRowParityOffset,
  getOrderRemark
} from './allocationEngine.js';
import { sanitizeForSpreadsheet } from './security.js';
import { resolvePartInfo, validateAppleSerialNumber, resolveCanonicalIPhoneModel } from './partResolver.js';
import { getPartCategory } from './categoryFilter.js';
import { getShipmentRiderName, getShipmentCourierDisplay, DECLARED_VALUE_EXCHANGE_RATE, calculateDeclaredValuePHP, resolveItemStockingPrice, getPackingListFileName, resolveDispatchedShipmentDate } from './shipmentHelpers.js';
import { OFFICIAL_BRANCH_DIRECTORY } from '../constants/branchDirectory.js';
import { normalizeSite, lookupSheet35StockPrice } from './siteTransfersReconciler.js';
import { resolveSafeRegion, getCanonicalSiteSortIndex, normalizeCanonicalPartDescription } from '../constants/config.js';

export function isForecastingMatrixSheet(rows) {
  for (let r = 0; r < Math.min(6, rows.length); r++) {
    const str = (rows[r] || []).join(' ').toLowerCase();
    if (
      (str.includes('january') || str.includes('jan')) &&
      (str.includes('february') || str.includes('feb')) &&
      (str.includes('march') || str.includes('mar')) &&
      (str.includes('part') || str.includes('battery') || str.includes('display'))
    ) {
      return true;
    }
  }
  return false;
}

export function isAllocationMatrixSheet(rows) {
  for (let r = 0; r < Math.min(8, rows.length); r++) {
    const str = (rows[r] || []).join(' ').toUpperCase();
    const hasBranchCodes = str.includes('BHS') || str.includes('GB3') || str.includes('PPM') || str.includes('GL5') || str.includes('CEB') || str.includes('MEG') || str.includes('APP ') || str.includes('ASP ') || str.includes('BONIFACIO') || str.includes('GREENBELT');
    const hasMatrixHeaders = str.includes('TOTAL') || str.includes('ALLOCATION') || str.includes('COMMODITY') || str.includes('FORECAST') || str.includes('P/N') || str.includes('PART NUMBER') || str.includes('PART DESCRIPTION');
    if (hasBranchCodes && hasMatrixHeaders) {
      return true;
    }
  }
  return false;
}

export function isRawUsageFile(sampleRows, fileName = '', sheetName = '') {
  if (/fixably|gsx|repairs|raw/i.test(fileName) || /repairs|raw/i.test(sheetName)) {
    return true;
  }
  for (let r = 0; r < Math.min(10, sampleRows.length); r++) {
    const rowStr = (sampleRows[r] || []).join(' ').toLowerCase();
    if (
      (rowStr.includes('repair') || rowStr.includes('case') || rowStr.includes('order')) &&
      (rowStr.includes('part') || rowStr.includes('description') || rowStr.includes('p/n')) &&
      (rowStr.includes('site') || rowStr.includes('branch') || rowStr.includes('location') || rowStr.includes('store') || rowStr.includes('asp'))
    ) {
      return true;
    }
  }
  return false;
}

export const CANONICAL_SITE_LIST = [
  { code: 'APP BHS', name: 'MOBILECARE - APP BONIFACIO HIGH STREET' },
  { code: 'APP GB3', name: 'MOBILECARE - APP GREENBELT 3' },
  { code: 'APP PPM', name: 'MOBILECARE - APP POWER PLANT MALL' },
  { code: 'ASP GL5', name: 'MOBILECARE - GLORIETTA 5' },
  { code: 'ASP SMS', name: "MOBILECARE - S'MAISON" },
  { code: 'APP MOA', name: 'MOBILECARE - APP MALL OF ASIA' },
  { code: 'ASP POD', name: 'MOBILECARE - THE PODIUM' },
  { code: 'APP MEG', name: 'MOBILECARE - APP MEGAMALL' },
  { code: 'APP ANX', name: 'MOBILECARE - APP THE ANNEX' },
  { code: 'APP TRI', name: 'MOBILECARE - APP TRINOMA' },
  { code: 'ASP VN', name: 'MOBILECARE - VERTIS NORTH' },
  { code: 'ASP NES', name: 'MOBILECARE - NORTHEAST SQUARE' },
  { code: 'APP FES', name: 'MOBILECARE - APP FESTIVAL MALL' },
  { code: 'ASP MRK', name: 'MOBILECARE - SM MARIKINA' },
  { code: 'APP RM', name: 'MOBILECARE - APP MAGNOLIA' },
  { code: 'ASP LIM', name: 'MOBILECARE - LIMA ESTATE' },
  { code: 'ASP NPM', name: 'MOBILECARE - NEWPOINT MALL' },
  { code: 'ASP NAG', name: 'MOBILECARE - NAGA' },
  { code: 'ASP LAU', name: 'MOBILECARE - LA UNION' },
  { code: 'ASP ILO', name: 'MOBILECARE - FESTIVE WALK ILOILO' },
  { code: 'ASP CEB', name: 'MOBILECARE - CEBU' },
  { code: 'ASP ZAM', name: 'MOBILECARE - ZAMBOANGA' },
  { code: 'ASP ABR', name: 'MOBILECARE - DAVAO' },
  { code: 'ASP COT', name: 'MOBILECARE SERVICES' },
  { code: 'ASP CDO', name: 'MOBILECARE - CAGAYAN DE ORO' }
];

/**
 * Merges the canonical 26 service branches with any custom sites added by Superadmin.
 * Ensures the system dynamically includes all newly created sites across all matrices,
 * masterlists, and allocation operations without being static.
 */
export function resolveMergedActiveServiceSites(liveSites = []) {
  const canonicalCodes = new Set(CANONICAL_SITE_LIST.map(cs => String(cs.code || '').trim().toUpperCase()));

  const liveNonDc = (Array.isArray(liveSites) ? liveSites : []).filter(s =>
    !s.is_dc &&
    s.is_active !== false &&
    !String(s.code || '').toUpperCase().includes('DC') &&
    !String(s.code || '').toUpperCase().includes('MOBILEC') &&
    !String(s.name || '').toLowerCase().includes('distribution') &&
    s.code !== 'DC-MDC'
  );

  const canonicalSitesWithLive = CANONICAL_SITE_LIST.map((cs) => {
    const existing = liveNonDc.find(s =>
      String(s.code || '').trim().toUpperCase() === cs.code ||
      (s.name && cs.name.includes(s.name)) ||
      (s.name && s.name.includes(cs.name))
    );
    return {
      ...(existing || {}),
      id: existing?.id || `site-${cs.code.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
      code: cs.code,
      name: cs.name,
      region: existing?.region || (/cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(cs.name) ? 'Provincial' : 'Metro Manila'),
      address: existing?.address || `${cs.name} Service Branch, Philippines`,
      is_dc: false,
      is_active: existing?.is_active !== undefined ? existing.is_active : true
    };
  });

  const newCustomSites = liveNonDc.filter(s => {
    const cleanCode = String(s.code || '').trim().toUpperCase();
    return !canonicalCodes.has(cleanCode) &&
      !CANONICAL_SITE_LIST.some(cs => cs.name === s.name || (s.name && cs.name.includes(s.name)));
  }).map(s => ({
    ...s,
    id: s.id || `site-${(s.code || s.name || 'custom').toLowerCase().replace(/[^a-z0-9]/g, '')}`,
    code: String(s.code || '').trim().toUpperCase(),
    name: String(s.name || s.code || '').trim(),
    region: resolveSafeRegion(s.code, s.region),
    address: s.address || s.full_address || `${s.name || s.code} Service Branch, Philippines`,
    is_dc: false,
    is_active: s.is_active !== undefined ? s.is_active : true
  }));

  const allMerged = [...canonicalSitesWithLive, ...newCustomSites];
  return allMerged.sort((a, b) => {
    const isMMA = resolveSafeRegion(a.code, a.region) === 'Metro Manila';
    const isMMB = resolveSafeRegion(b.code, b.region) === 'Metro Manila';
    if (isMMA !== isMMB) return isMMA ? -1 : 1;
    const posA = getCanonicalSiteSortIndex(a);
    const posB = getCanonicalSiteSortIndex(b);
    if (posA !== posB) return posA - posB;
    return String(a.name || a.code || '').localeCompare(String(b.name || b.code || ''));
  });
}

export const MASTER_PART_PRICING = {
  // Displays
  '661-21988': { stocking: 279, exchange: 234, desc: 'Display, iPhone 13', category: 'cat-display' },
  '661-21993': { stocking: 279, exchange: 234, desc: 'Display, iPhone 13 Pro', category: 'cat-display' },
  '661-22309': { stocking: 329, exchange: 276, desc: 'Display, iPhone 13 Pro Max', category: 'cat-display' },
  '661-30366': { stocking: 279, exchange: 234, desc: 'Display, iPhone 14', category: 'cat-display' },
  '661-30390': { stocking: 329, exchange: 276, desc: 'Display, iPhone 14 Plus', category: 'cat-display' },
  '661-29370': { stocking: 329, exchange: 276, desc: 'Display, iPhone 14 Pro', category: 'cat-display' },
  '661-30401': { stocking: 379, exchange: 318, desc: 'Display, iPhone 14 Pro Max', category: 'cat-display' },
  '661-36706': { stocking: 279, exchange: 234, desc: 'Display, iPhone 15', category: 'cat-display' },
  '661-37213': { stocking: 329, exchange: 276, desc: 'Display, iPhone 15 Plus', category: 'cat-display' },
  '661-35699': { stocking: 329, exchange: 276, desc: 'Display, iPhone 15 Pro', category: 'cat-display' },
  '661-36915': { stocking: 379, exchange: 318, desc: 'Display, iPhone 15 Pro Max', category: 'cat-display' },
  '661-44797': { stocking: 279, exchange: 246, desc: 'Display, iPhone 16', category: 'cat-display' },
  '661-42843': { stocking: 329, exchange: 290, desc: 'Display, iPhone 16 Plus', category: 'cat-display' },
  '661-42726': { stocking: 329, exchange: 290, desc: 'Display, iPhone 16 Pro', category: 'cat-display' },
  '661-44955': { stocking: 379, exchange: 334, desc: 'Display, iPhone 16 Pro Max', category: 'cat-display' },
  '661-49431': { stocking: 229, exchange: 202, desc: 'Display, iPhone 16e', category: 'cat-display' },
  '661-56065': { stocking: 329, exchange: 313, desc: 'Display, iPhone 17', category: 'cat-display' },
  '661-56125': { stocking: 329, exchange: 313, desc: 'Display, iPhone 17 Pro', category: 'cat-display' },
  '661-56050': { stocking: 379, exchange: 360, desc: 'Display, iPhone 17 Pro Max', category: 'cat-display' },
  '661-60211': { stocking: 229, exchange: 218, desc: 'Display, iPhone 17e', category: 'cat-display' },
  '661-55240': { stocking: 329, exchange: 313, desc: 'Display, iPhone Air', category: 'cat-display' },

  // Batteries
  '661-21991': { stocking: 89, exchange: 46, desc: 'Battery, iPhone 13', category: 'cat-battery' },
  '661-21996': { stocking: 89, exchange: 46, desc: 'Battery, iPhone 13 Pro', category: 'cat-battery' },
  '661-22294': { stocking: 89, exchange: 46, desc: 'Battery, iPhone 13 Pro Max', category: 'cat-battery' },
  '661-30373': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 14', category: 'cat-battery' },
  '661-30394': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 14 Plus', category: 'cat-battery' },
  '661-30382': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 14 Pro', category: 'cat-battery' },
  '661-30397': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 14 Pro Max', category: 'cat-battery' },
  '661-35885': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 15', category: 'cat-battery' },
  '661-37207': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 15 Plus', category: 'cat-battery' },
  '661-35694': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 15 Pro', category: 'cat-battery' },
  '661-36918': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 15 Pro Max', category: 'cat-battery' },
  '661-44796': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 16', category: 'cat-battery' },
  '661-42837': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 16 Plus', category: 'cat-battery' },
  '661-42720': { stocking: 119, exchange: 62, desc: 'Battery, iPhone 16 Pro', category: 'cat-battery' },
  '661-44954': { stocking: 119, exchange: 62, desc: 'Battery, iPhone 16 Pro Max', category: 'cat-battery' },
  '661-56064': { stocking: 99, exchange: 51, desc: 'Battery, iPhone 17', category: 'cat-battery' },
  '661-55235': { stocking: 119, exchange: 62, desc: 'Battery, iPhone Air', category: 'cat-battery' },
  '661-58121': { stocking: 119, exchange: 62, desc: 'Battery, pSIM, iPhone 17 Pro', category: 'cat-battery' },
  '661-56049': { stocking: 119, exchange: 62, desc: 'Battery, pSIM, iPhone 17 Pro Max', category: 'cat-battery' }
};

export const CANONICAL_DISPLAY_DESCS = [
  'Display, iPhone 13',
  'Display, iPhone 13 Pro',
  'Display, iPhone 13 Pro Max',
  'Display, iPhone 14',
  'Display, iPhone 14 Plus',
  'Display, iPhone 14 Pro',
  'Display, iPhone 14 Pro Max',
  'Display, iPhone 15',
  'Display, iPhone 15 Plus',
  'Display, iPhone 15 Pro',
  'Display, iPhone 15 Pro Max',
  'Display, iPhone 16',
  'Display, iPhone 16 Plus',
  'Display, iPhone 16 Pro',
  'Display, iPhone 16 Pro Max',
  'Display, iPhone 16e',
  'Display, iPhone 17',
  'Display, iPhone 17 Pro',
  'Display, iPhone 17 Pro Max',
  'Display, iPhone 17e',
  'Display, iPhone Air'
];

export const CANONICAL_BATTERY_DESCS = [
  'Battery, iPhone 13',
  'Battery, iPhone 13 Pro',
  'Battery, iPhone 13 Pro Max',
  'Battery, iPhone 14',
  'Battery, iPhone 14 Plus',
  'Battery, iPhone 14 Pro',
  'Battery, iPhone 14 Pro Max',
  'Battery, iPhone 15',
  'Battery, iPhone 15 Plus',
  'Battery, iPhone 15 Pro',
  'Battery, iPhone 15 Pro Max',
  'Battery, iPhone 16',
  'Battery, iPhone 16 Plus',
  'Battery, iPhone 16 Pro',
  'Battery, iPhone 16 Pro Max',
  'Battery, iPhone 17',
  'Battery, iPhone Air',
  'Battery, pSIM, iPhone 17 Pro',
  'Battery, pSIM, iPhone 17 Pro Max'
];

export const CANONICAL_BATTERY_SHARE_DESCS = [
  'Battery, iPhone 13',
  'Battery, iPhone 13 Pro',
  'Battery, iPhone 13 Pro Max',
  'Battery, iPhone 14',
  'Battery, iPhone 14 Plus',
  'Battery, iPhone 14 Pro',
  'Battery, iPhone 14 Pro Max',
  'Battery, iPhone 15',
  'Battery, iPhone 15 Plus',
  'Battery, iPhone 15 Pro',
  'Battery, iPhone 15 Pro Max',
  'Battery, iPhone 16',
  'Battery, iPhone 16 Pro',
  'Battery, iPhone 16 Pro Max',
  'Battery, iPhone 17',
  'Battery, iPhone Air',
  'Battery, pSIM, iPhone 17 Pro',
  'Battery, pSIM, iPhone 17 Pro Max'
];

export const CANONICAL_SEPTEMBER_2026_FORECASTS = {
  // Displays (21 Models -> Total: 149 units, $50,300.00)
  'Display, iPhone 13': 23,
  'Display, iPhone 13 Pro': 2,
  'Display, iPhone 13 Pro Max': 0,
  'Display, iPhone 14': 5,
  'Display, iPhone 14 Plus': 0,
  'Display, iPhone 14 Pro': 0,
  'Display, iPhone 14 Pro Max': 7,
  'Display, iPhone 15': 7,
  'Display, iPhone 15 Plus': 0,
  'Display, iPhone 15 Pro': 2,
  'Display, iPhone 15 Pro Max': 5,
  'Display, iPhone 16': 6,
  'Display, iPhone 16 Plus': 1,
  'Display, iPhone 16 Pro': 6,
  'Display, iPhone 16 Pro Max': 4,
  'Display, iPhone 16e': 2,
  'Display, iPhone 17': 14,
  'Display, iPhone 17 Pro': 18,
  'Display, iPhone 17 Pro Max': 45,
  'Display, iPhone 17e': 0,
  'Display, iPhone Air': 2,

  // Batteries (19 Models -> Total: 438 units, $40,899.00)
  'Battery, iPhone 13': 234,
  'Battery, iPhone 13 Pro': 24,
  'Battery, iPhone 13 Pro Max': 31,
  'Battery, iPhone 14': 9,
  'Battery, iPhone 14 Plus': 3,
  'Battery, iPhone 14 Pro': 25,
  'Battery, iPhone 14 Pro Max': 36,
  'Battery, iPhone 15': 15,
  'Battery, iPhone 15 Plus': 3,
  'Battery, iPhone 15 Pro': 25,
  'Battery, iPhone 15 Pro Max': 21,
  'Battery, iPhone 16': 1,
  'Battery, iPhone 16 Plus': 1,
  'Battery, iPhone 16 Pro': 0,
  'Battery, iPhone 16 Pro Max': 2,
  'Battery, iPhone 17': 6,
  'Battery, iPhone Air': 1,
  'Battery, pSIM, iPhone 17 Pro': 0,
  'Battery, pSIM, iPhone 17 Pro Max': 1
};

export const CANONICAL_AUGUST_2026_FORECASTS = {
  // Displays (21 Models -> Total: 122 units, $41,238.00)
  'Display, iPhone 13': 16,
  'Display, iPhone 13 Pro': 2,
  'Display, iPhone 13 Pro Max': 0,
  'Display, iPhone 14': 1,
  'Display, iPhone 14 Plus': 0,
  'Display, iPhone 14 Pro': 3,
  'Display, iPhone 14 Pro Max': 7,
  'Display, iPhone 15': 7,
  'Display, iPhone 15 Plus': 0,
  'Display, iPhone 15 Pro': 2,
  'Display, iPhone 15 Pro Max': 6,
  'Display, iPhone 16': 4,
  'Display, iPhone 16 Plus': 1,
  'Display, iPhone 16 Pro': 10,
  'Display, iPhone 16 Pro Max': 7,
  'Display, iPhone 16e': 1,
  'Display, iPhone 17': 7,
  'Display, iPhone 17 Pro': 11,
  'Display, iPhone 17 Pro Max': 34,
  'Display, iPhone 17e': 0,
  'Display, iPhone Air': 3,

  // Batteries (18 Models -> Total: 339 units, $31,421.00)
  'Battery, iPhone 13': 175,
  'Battery, iPhone 13 Pro': 24,
  'Battery, iPhone 13 Pro Max': 23,
  'Battery, iPhone 14': 10,
  'Battery, iPhone 14 Plus': 0,
  'Battery, iPhone 14 Pro': 21,
  'Battery, iPhone 14 Pro Max': 30,
  'Battery, iPhone 15': 11,
  'Battery, iPhone 15 Plus': 2,
  'Battery, iPhone 15 Pro': 20,
  'Battery, iPhone 15 Pro Max': 14,
  'Battery, iPhone 16': 0,
  'Battery, iPhone 16 Pro': 0,
  'Battery, iPhone 16 Pro Max': 1,
  'Battery, iPhone 17': 5,
  'Battery, iPhone Air': 1,
  'Battery, pSIM, iPhone 17 Pro': 0,
  'Battery, pSIM, iPhone 17 Pro Max': 2
};

export function lookupPartPrice(pn, desc = '', existingParts = []) {
  const cleanPn = String(pn || '').trim().toUpperCase();
  const cleanDesc = String(desc || '').trim();

  // 1. Direct PN lookup in MASTER_PART_PRICING
  if (MASTER_PART_PRICING[cleanPn]) {
    return {
      stockingPrice: MASTER_PART_PRICING[cleanPn].stocking,
      exchangePrice: MASTER_PART_PRICING[cleanPn].exchange
    };
  }

  // 2. Lookup in existingParts catalog
  const foundPart = (existingParts || []).find(p => p.part_number === cleanPn || (cleanDesc && p.description === cleanDesc));
  if (foundPart && foundPart.stocking_price) {
    return {
      stockingPrice: parseFloat(foundPart.stocking_price) || 0,
      exchangePrice: parseFloat(foundPart.exchange_price) || 0
    };
  }

  // 3. Description search in MASTER_PART_PRICING
  for (const info of Object.values(MASTER_PART_PRICING)) {
    if (cleanDesc && info.desc.toLowerCase() === cleanDesc.toLowerCase()) {
      return {
        stockingPrice: info.stocking,
        exchangePrice: info.exchange
      };
    }
  }

  // 4. Default fallback by category
  const isDisplay = cleanDesc.toLowerCase().includes('display') || cleanDesc.toLowerCase().includes('screen');
  return {
    stockingPrice: isDisplay ? 279 : 99,
    exchangePrice: isDisplay ? 234 : 51
  };
}

export const EXCLUDED_BATTERY_DISPLAY_DESCS = new Set([
  // Battery Exclusions (13 models)
  'battery, iphone 11',
  'battery, iphone 8',
  'battery, iphone 11 pro',
  'battery, iphone 11 pro max',
  'battery, iphone 12 and 12 pro',
  'battery, iphone 12 mini',
  'battery, iphone 12 pro max',
  'battery, iphone 13 mini',
  'battery, iphone 8 plus',
  'battery, iphone se 2nd gen',
  'battery, iphone se 3rd generation',
  'battery, iphone x',
  'battery, iphone xr',
  // Display Exclusions
  'display, iphone 11',
  'display, iphone 11 pro',
  'display, iphone 11 pro max',
  'display, iphone 12',
  'display, iphone 12 mini',
  'display, iphone 12 pro',
  'display, iphone 12 pro max',
  'display, iphone 13 mini',
  'display, iphone xr',
  'display, iphone x',
  'display, iphone 8',
  'display, iphone 8 plus',
  'display, iphone se 2nd gen',
  'display, iphone se 3rd generation'
].map(s => s.toLowerCase().trim()));

export const LEGACY_EXCLUDE_REGEX = /^((Battery, iPhone (11|8|11 Pro|11 Pro Max|12 and 12 Pro|12 mini|12 Pro Max|13 mini|8 Plus|SE 2nd gen|SE 3rd generation|X|XR))|(Display, iPhone (11|8|11 Pro|11 Pro Max|12|12 mini|12 Pro|12 Pro Max|13 mini|8 Plus|SE 2nd gen|SE 3rd generation|X|XR)))$/i;

/**
 * Predicate for genuine iPhone repair parts.
 * Scope Modes:
 *   - 'ALL_PARTS': Ingests every part in the file without filtering.
 *   - 'IPHONE_13_PLUS_BATTERY_DISPLAY': Legacy restricted scope (only Battery & Display).
 *   - 'ALL_IPHONE_PARTS' (Default): Ingests all iPhone parts across all 5 categories
 *     (Battery, Display, Camera, Back Glass, Mid/Rear System, and iPhone components).
 */
export function isTargetIPhonePart(desc, _pn = '', filterScope = 'ALL_IPHONE_PARTS') {
  if (filterScope === 'ALL_PARTS') return true;

  const d = String(desc || '').trim();
  const dLower = d.toLowerCase();

  // Rule a: Must contain 'iphone'
  if (!dLower.includes('iphone')) {
    return false;
  }

  // Legacy restricted scope: strictly Battery & Display
  if (filterScope === 'IPHONE_13_PLUS_BATTERY_DISPLAY') {
    const isBattery = dLower.includes('battery');
    const isDisplay = dLower.includes('display');
    if (!isBattery && !isDisplay) {
      return false;
    }
    if (EXCLUDED_BATTERY_DISPLAY_DESCS.has(dLower)) {
      return false;
    }
    return true;
  }

  // ALL_IPHONE_PARTS: Ingest all iPhone parts
  const isBattery = dLower.includes('battery') || dLower.includes('batt');
  const isDisplay = dLower.includes('display') || dLower.includes('screen');
  const isCamera = dLower.includes('camera') || dLower.includes('sensor') || dLower.includes('truedepth') || dLower.includes('face id');
  const isBackGlass = dLower.includes('back glass') || dLower.includes('rear glass');
  const isMidRear = dLower.includes('rear system') || dLower.includes('logic board') || dLower.includes('mid/rear') || dLower.includes('mid rear') || dLower.includes('housing');

  if (isBattery || isDisplay || isCamera || isBackGlass || isMidRear) {
    if ((isBattery || isDisplay) && EXCLUDED_BATTERY_DISPLAY_DESCS.has(dLower)) {
      return false;
    }
    return true;
  }

  return true;
}

export async function parseUniversalExcel(file, currentSites = [], currentParts = [], options = {}) {
  const filterScope = options.filterScope || 'ALL_IPHONE_PARTS';
  const selectedMonth = options.selectedMonth !== undefined ? options.selectedMonth : 'auto';
  const selectedYear = options.selectedYear !== undefined && options.selectedYear !== '' && options.selectedYear !== 'auto'
    ? parseInt(options.selectedYear, 10)
    : null;

  return new Promise((resolve) => {
    const reader = new FileReader();
    const isCsv = file.name.toLowerCase().endsWith('.csv');

    reader.onload = (e) => {
      try {
        let wb;
        if (isCsv) {
          const text = new TextDecoder('utf-8').decode(e.target.result);
          wb = XLSX.read(text, { type: 'string' });
        } else {
          const data = new Uint8Array(e.target.result);
          wb = XLSX.read(data, { type: 'array' });
        }

        const sheetNames = wb.SheetNames || [];
        const ALL_MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
        const nowDt = new Date();
        let detectedMonthIdx = nowDt.getMonth();

        const nameToSearch = `${file.name} ${sheetNames.join(' ')}`.toLowerCase();

        if (selectedMonth !== 'auto' && selectedMonth !== undefined && selectedMonth !== '') {
          const parsedM = parseInt(selectedMonth, 10);
          detectedMonthIdx = Math.max(0, Math.min(11, isNaN(parsedM) ? nowDt.getMonth() : parsedM));
        } else {
          const fIdx = ALL_MONTH_NAMES.findIndex(m => nameToSearch.includes(m.toLowerCase()));
          if (fIdx >= 0) {
            detectedMonthIdx = fIdx;
          } else {
            // Check month abbreviations (e.g. oct, nov, dec)
            const ALL_MONTH_ABBRS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
            const abbrIdx = ALL_MONTH_ABBRS.findIndex(a => new RegExp(`\\b${a}\\b|_${a}_|-${a}-`, 'i').test(nameToSearch));
            if (abbrIdx >= 0) {
              detectedMonthIdx = abbrIdx;
            } else {
              // Check 20th-of-the-month date patterns (e.g. 2026-10-20 or 10-20-2026)
              const isoMatch = nameToSearch.match(/\b(202[0-9]|203[0-9])[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12][0-9]|3[01])\b/);
              const usMatch = nameToSearch.match(/\b(0[1-9]|1[0-2])[-_](0[1-9]|[12][0-9]|3[01])[-_](202[0-9]|203[0-9])\b/);
              if (isoMatch) {
                detectedMonthIdx = parseInt(isoMatch[2], 10) - 1;
              } else if (usMatch) {
                detectedMonthIdx = parseInt(usMatch[1], 10) - 1;
              }
            }
          }
        }

        const yearMatch = nameToSearch.match(/\b(202[0-9]|203[0-9])\b/);
        const detectedYear = (selectedYear && !isNaN(selectedYear))
          ? selectedYear
          : (yearMatch ? parseInt(yearMatch[1], 10) : nowDt.getFullYear());

        const detectedPeriod = {
          month: detectedMonthIdx + 1,
          year: detectedYear,
          label: `${ALL_MONTH_NAMES[detectedMonthIdx]} ${detectedYear}`
        };

        // Check for Multi-Tab Comprehensive Workbook (.xlsx)
        const rawSheetName = !isCsv ? sheetNames.find(s =>
          (/master.*list|iphones|iphone|repairs|raw/i.test(s))
        ) : null;

        const allocSheetName = !isCsv ? sheetNames.find(s =>
          (/master.*alloc|allocation|_alloc/i.test(s) || /july.*alloc|august.*alloc|september.*alloc/i.test(s)) && !/forecasting|forecast/i.test(s)
        ) : null;

        const forecastSheetName = !isCsv ? sheetNames.find(s =>
          /forecasting|forecast/i.test(s) && !/allocation|_alloc/i.test(s)
        ) : null;

        // A. Primary / Authoritative: Raw Masterlist Ingestion Pipeline
        if (rawSheetName) {
          const wsRaw = wb.Sheets[rawSheetName];
          const rawMasterRows = XLSX.utils.sheet_to_json(wsRaw, { header: 1, defval: '' });
          const usageResult = processRawUsageSheet(rawMasterRows, currentSites, currentParts, {
            filterScope,
            selectedMonth,
            selectedYear: detectedYear,
            fileName: file.name,
            allocationMode: options.allocationMode || 'OPTION_B',
            forecastingModel: options.forecastingModel || 'linear'
          });

          resolve({
            success: true,
            type: 'RAW_USAGE_PIPELINE',
            sheetName: rawSheetName,
            detectedPeriod: usageResult.detectedPeriod || detectedPeriod,
            summary: {
              recordsCount: usageResult.records.length,
              partsCount: usageResult.forecastItems.length,
              sitesCount: usageResult.sites.length,
              totalForecastedUnits: usageResult.forecastItems.reduce((acc, f) => acc + (f.final_forecast || f.computed_forecast || 0), 0),
              totalAllocatedUnits: usageResult.allocations.reduce((acc, a) => acc + (a.total_allocated_qty || 0), 0),
              totalValuation: usageResult.allocations.reduce((acc, a) => acc + (a.total_stock_cost || 0), 0),
              description: `Ingested ${usageResult.records.length} in-scope repair logs from "${rawSheetName}", dynamically recomputed ${usageResult.forecastItems.length} demand forecasts and allocations across ${usageResult.sites.length} branches.`
            },
            payload: usageResult
          });
          return;
        }

        // B. Multi-Tab Workbook with Pre-Aggregated Allocation Sheet (fallback if no Masterlist tab)
        if (allocSheetName) {
          const wsAlloc = wb.Sheets[allocSheetName];
          const rawAllocRows = XLSX.utils.sheet_to_json(wsAlloc, { header: 1, defval: '' });
          const parsedAlloc = parseAllocationSheet(rawAllocRows, currentSites, filterScope);

          let parsedForecast = { forecastItems: [], parts: [] };
          if (forecastSheetName) {
            const wsForecast = wb.Sheets[forecastSheetName];
            const rawForecastRows = XLSX.utils.sheet_to_json(wsForecast, { header: 1, defval: '' });
            parsedForecast = parseForecastingSheet(rawForecastRows, filterScope);
            if (parsedAlloc.allocations.length > 0) {
              const fcastMap = new Map(parsedForecast.forecastItems.map(f => [f.part_number, f]));
              parsedForecast.forecastItems = parsedAlloc.allocations.map(a => {
                const f = fcastMap.get(a.part_number);
                const targetUnits = a.forecasted_qty || a.total_allocated_qty;
                return {
                  part_id: a.part_id,
                  part_number: a.part_number,
                  description: a.description,
                  category_id: a.category_id,
                  ytd_monthly_counts: f?.ytd_monthly_counts || [],
                  computed_forecast: targetUnits,
                  admin_override: null,
                  final_forecast: targetUnits,
                  safety_stock_units: Math.ceil(targetUnits * 0.05),
                  recommended_order: targetUnits + Math.ceil(targetUnits * 0.05)
                };
              });
            }
          } else {
            // Build fallback forecast items from allocation data
            parsedForecast.forecastItems = parsedAlloc.allocations.map(a => ({
              part_id: a.part_id,
              part_number: a.part_number,
              description: a.description,
              category_id: a.category_id,
              computed_forecast: a.forecasted_qty || a.total_allocated_qty,
              final_forecast: a.forecasted_qty || a.total_allocated_qty,
              safety_stock_units: Math.ceil((a.forecasted_qty || a.total_allocated_qty) * 0.05),
              recommended_order: (a.forecasted_qty || a.total_allocated_qty) + Math.ceil((a.forecasted_qty || a.total_allocated_qty) * 0.05),
              ytd_monthly_counts: []
            }));
          }

          resolve({
            success: true,
            type: 'WORKBOOK_BUNDLE',
            sheetName: forecastSheetName ? `${forecastSheetName} + ${allocSheetName}` : allocSheetName,
            detectedPeriod,
            summary: {
              forecastPartsCount: parsedForecast.forecastItems.length,
              allocPartsCount: parsedAlloc.allocations.length,
              sitesCount: parsedAlloc.sites.length,
              totalForecastedUnits: parsedAlloc.allocations.reduce((acc, a) => acc + (a.total_allocated_qty || 0), 0),
              description: `Extracted complete operational system data: ${parsedForecast.forecastItems.length} demand forecasts and ${parsedAlloc.allocations.length} master allocations across ${parsedAlloc.sites.length} service sites from "${allocSheetName}".`
            },
            payload: {
              forecastItems: parsedForecast.forecastItems,
              allocations: parsedAlloc.allocations,
              sites: parsedAlloc.sites,
              parts: parsedAlloc.parts.length > 0 ? parsedAlloc.parts : parsedForecast.parts
            }
          });
          return;
        }

        // B. Multi-Tab Forecasting Workbook (Demand Forecast Matrix + Raw Usage / Masterlist)
        if (forecastSheetName) {
          const wsForecast = wb.Sheets[forecastSheetName];
          const rawForecastRows = XLSX.utils.sheet_to_json(wsForecast, { header: 1, defval: '' });
          const parsedForecast = parseForecastingSheet(rawForecastRows, filterScope);

          // Extract branch site distribution from raw repair logs sheet if available
          const siteCountsPerDesc = new Map();
          if (rawSheetName) {
            const wsRaw = wb.Sheets[rawSheetName];
            const rawRows = XLSX.utils.sheet_to_json(wsRaw, { header: 1, defval: '' });
            let hIdx = 0;
            for (let i = 0; i < Math.min(6, rawRows.length); i++) {
              const s = (rawRows[i] || []).join(' ').toLowerCase();
              if (s.includes('location') || s.includes('site') || s.includes('product code') || s.includes('part') || s.includes('description')) {
                hIdx = i; break;
              }
            }
            const headers = (rawRows[hIdx] || []).map(h => String(h).toLowerCase());
            const siteCol = headers.findIndex(h => /location|site|branch/i.test(h));
            const descCol = headers.findIndex(h => /description|desc|product\s*name/i.test(h));
            const pnCol = headers.findIndex(h => /product\s*code|part\s*number|p\/n|code/i.test(h));

            for (let r = hIdx + 1; r < rawRows.length; r++) {
              const row = rawRows[r];
              if (!row) continue;
              const rawDesc = descCol >= 0 ? String(row[descCol] || '').trim() : '';
              const rawPn = pnCol >= 0 ? String(row[pnCol] || '').trim() : '';
              const loc = siteCol >= 0 ? String(row[siteCol] || '').trim() : '';
              if (!loc || (!rawDesc && !rawPn)) continue;

              const activeServiceSites = resolveMergedActiveServiceSites(currentSites);
              const matchedSite = activeServiceSites.find(s =>
                loc.toUpperCase().includes(s.code.toUpperCase()) ||
                loc.toUpperCase().includes(s.name.toUpperCase()) ||
                s.name.toUpperCase().includes(loc.toUpperCase())
              ) || CANONICAL_SITE_LIST.find(s =>
                loc.toUpperCase().includes(s.code.toUpperCase()) ||
                loc.toUpperCase().includes(s.name.toUpperCase()) ||
                s.name.toUpperCase().includes(loc.toUpperCase())
              );
              if (!matchedSite) continue;

              const matchedDesc = CANONICAL_DISPLAY_DESCS.find(d => d === rawDesc || (rawPn && MASTER_PART_PRICING[rawPn.toUpperCase()]?.desc === d))
                || CANONICAL_BATTERY_SHARE_DESCS.find(d => d === rawDesc || (rawPn && MASTER_PART_PRICING[rawPn.toUpperCase()]?.desc === d));

              if (matchedDesc) {
                if (!siteCountsPerDesc.has(matchedDesc)) siteCountsPerDesc.set(matchedDesc, {});
                const sCounts = siteCountsPerDesc.get(matchedDesc);
                sCounts[matchedSite.name] = (sCounts[matchedSite.name] || 0) + 1;
              }
            }
          }

          // Generate 2D Cumulative Box Quota allocations matching Google Sheet Master Allocation
          const activeServiceSites = resolveMergedActiveServiceSites(currentSites);

          const generatedAllocations = [];
          let curRow = 3;

          // Displays
          CANONICAL_DISPLAY_DESCS.forEach((desc) => {
            const f = parsedForecast.forecastItems.find(item => item.description === desc) || {
              part_id: `part-${desc}`,
              part_number: Object.entries(MASTER_PART_PRICING).find(([, v]) => v.desc === desc)?.[0] || `PART-${desc}`,
              description: desc,
              category_id: 'cat-display',
              computed_forecast: 0,
              final_forecast: 0
            };
            const targetQty = f.final_forecast || f.computed_forecast || 0;
            const allocResults = allocatePartToSites(targetQty, f, activeServiceSites);
            const siteQuantities = {};
            let totalAlloc = 0;
            allocResults.forEach(res => {
              siteQuantities[res.siteId] = res.allocatedQty;
              const sObj = activeServiceSites.find(s => s.id === res.siteId);
              if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
              totalAlloc += res.allocatedQty;
            });
            const pricing = lookupPartPrice(f.part_number, desc, currentParts);
            const totalCost = totalAlloc * pricing.stockingPrice;
            const split = calculateWeeklySplit(totalAlloc, totalCost, curRow);

            generatedAllocations.push({
              part_id: f.part_id,
              part_number: f.part_number,
              description: desc,
              category_id: 'cat-display',
              forecasted_qty: targetQty,
              stocking_price: pricing.stockingPrice,
              exchange_price: pricing.exchangePrice,
              total_allocated_qty: totalAlloc,
              total_stock_cost: totalCost,
              w1_qty: split.w1_qty,
              w2_qty: split.w2_qty,
              w3_qty: split.w3_qty,
              w4_qty: split.w4_qty,
              w1_cost: split.w1_cost,
              w2_cost: split.w2_cost,
              w3_cost: split.w3_cost,
              w4_cost: split.w4_cost,
              site_quantities: siteQuantities
            });
            curRow++;
          });

          curRow++; // Row parity for Batteries

          // Batteries
          CANONICAL_BATTERY_DESCS.forEach((desc) => {
            const f = parsedForecast.forecastItems.find(item => item.description === desc) || {
              part_id: `part-${desc}`,
              part_number: Object.entries(MASTER_PART_PRICING).find(([, v]) => v.desc === desc)?.[0] || `PART-${desc}`,
              description: desc,
              category_id: 'cat-battery',
              computed_forecast: 0,
              final_forecast: 0
            };
            const targetQty = f.final_forecast || f.computed_forecast || 0;
            const allocResults = allocatePartToSites(targetQty, f, activeServiceSites);
            const siteQuantities = {};
            let totalAlloc = 0;
            allocResults.forEach(res => {
              siteQuantities[res.siteId] = res.allocatedQty;
              const sObj = activeServiceSites.find(s => s.id === res.siteId);
              if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
              totalAlloc += res.allocatedQty;
            });
            const pricing = lookupPartPrice(f.part_number, desc, currentParts);
            const totalCost = totalAlloc * pricing.stockingPrice;
            const split = calculateWeeklySplit(totalAlloc, totalCost, curRow);

            generatedAllocations.push({
              part_id: f.part_id,
              part_number: f.part_number,
              description: desc,
              category_id: 'cat-battery',
              forecasted_qty: targetQty,
              stocking_price: pricing.stockingPrice,
              exchange_price: pricing.exchangePrice,
              total_allocated_qty: totalAlloc,
              total_stock_cost: totalCost,
              w1_qty: split.w1_qty,
              w2_qty: split.w2_qty,
              w3_qty: split.w3_qty,
              w4_qty: split.w4_qty,
              w1_cost: split.w1_cost,
              w2_cost: split.w2_cost,
              w3_cost: split.w3_cost,
              w4_cost: split.w4_cost,
              site_quantities: siteQuantities
            });
            curRow++;
          });

          resolve({
            success: true,
            type: 'WORKBOOK_BUNDLE',
            sheetName: rawSheetName ? `${forecastSheetName} + ${rawSheetName}` : forecastSheetName,
            detectedPeriod,
            summary: {
              forecastPartsCount: parsedForecast.forecastItems.length,
              allocPartsCount: generatedAllocations.length,
              sitesCount: activeServiceSites.length,
              totalForecastedUnits: generatedAllocations.reduce((acc, a) => acc + (a.total_allocated_qty || 0), 0),
              description: `Extracted ${parsedForecast.forecastItems.length} demand forecasts from "${forecastSheetName}" and generated 2D Cumulative Box allocations across ${activeServiceSites.length} service sites.`
            },
            payload: {
              forecastItems: parsedForecast.forecastItems,
              allocations: generatedAllocations,
              sites: activeServiceSites,
              parts: parsedForecast.parts
            }
          });
          return;
        }

        // C. Single Sheet or CSV Inspection
        const firstWs = wb.Sheets[sheetNames[0]];
        const rawRows = XLSX.utils.sheet_to_json(firstWs, { header: 1, defval: '' });

        // 1. Is it a Pre-Aggregated Allocation Matrix Sheet or Allocation CSV?
        if (isAllocationMatrixSheet(rawRows)) {
          const parsedAlloc = parseAllocationSheet(rawRows, currentSites, filterScope);
          const fallbackForecastItems = parsedAlloc.allocations.map(a => ({
            part_id: a.part_id,
            part_number: a.part_number,
            description: a.description,
            category_id: a.category_id,
            stocking_price: a.stocking_price,
            exchange_price: a.exchange_price,
            computed_forecast: a.forecasted_qty || a.total_allocated_qty,
            final_forecast: a.forecasted_qty || a.total_allocated_qty,
            safety_stock_units: Math.ceil((a.forecasted_qty || a.total_allocated_qty) * 0.05),
            recommended_order: (a.forecasted_qty || a.total_allocated_qty) + Math.ceil((a.forecasted_qty || a.total_allocated_qty) * 0.05),
            ytd_monthly_counts: []
          }));

          resolve({
            success: true,
            type: 'ALLOCATION',
            sheetName: sheetNames[0],
            detectedPeriod,
            summary: {
              partsCount: parsedAlloc.allocations.length,
              sitesCount: parsedAlloc.sites.length,
              totalForecastedUnits: parsedAlloc.allocations.reduce((acc, a) => acc + (a.total_allocated_qty || 0), 0),
              description: `Extracted ${parsedAlloc.allocations.length} allocated parts across ${parsedAlloc.sites.length} service sites from "${sheetNames[0]}".`
            },
            payload: {
              ...parsedAlloc,
              forecastItems: fallbackForecastItems
            }
          });
          return;
        }

        // 2. Is it a Pre-Aggregated Forecasting Sheet?
        if (isForecastingMatrixSheet(rawRows)) {
          const parsedForecast = parseForecastingSheet(rawRows, filterScope);
          const activeServiceSites = resolveMergedActiveServiceSites(currentSites);

          const generatedAllocations = [];
          let curRow = 3;

          CANONICAL_DISPLAY_DESCS.forEach((desc) => {
            const f = parsedForecast.forecastItems.find(item => item.description === desc) || {
              part_id: `part-${desc}`,
              part_number: Object.entries(MASTER_PART_PRICING).find(([, v]) => v.desc === desc)?.[0] || `PART-${desc}`,
              description: desc,
              category_id: 'cat-display',
              computed_forecast: 0,
              final_forecast: 0
            };
            const targetQty = f.final_forecast || f.computed_forecast || 0;
            const allocResults = allocatePartToSites(targetQty, f, activeServiceSites);
            const siteQuantities = {};
            let totalAlloc = 0;
            allocResults.forEach(res => {
              siteQuantities[res.siteId] = res.allocatedQty;
              const sObj = activeServiceSites.find(s => s.id === res.siteId);
              if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
              totalAlloc += res.allocatedQty;
            });
            const pricing = lookupPartPrice(f.part_number, desc, currentParts);
            const totalCost = totalAlloc * pricing.stockingPrice;
            const split = calculateWeeklySplit(totalAlloc, totalCost, curRow);

            generatedAllocations.push({
              part_id: f.part_id,
              part_number: f.part_number,
              description: desc,
              category_id: 'cat-display',
              forecasted_qty: targetQty,
              stocking_price: pricing.stockingPrice,
              exchange_price: pricing.exchangePrice,
              total_allocated_qty: totalAlloc,
              total_stock_cost: totalCost,
              w1_qty: split.w1_qty,
              w2_qty: split.w2_qty,
              w3_qty: split.w3_qty,
              w4_qty: split.w4_qty,
              w1_cost: split.w1_cost,
              w2_cost: split.w2_cost,
              w3_cost: split.w3_cost,
              w4_cost: split.w4_cost,
              site_quantities: siteQuantities
            });
            curRow++;
          });

          curRow++;

          CANONICAL_BATTERY_DESCS.forEach((desc) => {
            const f = parsedForecast.forecastItems.find(item => item.description === desc) || {
              part_id: `part-${desc}`,
              part_number: Object.entries(MASTER_PART_PRICING).find(([, v]) => v.desc === desc)?.[0] || `PART-${desc}`,
              description: desc,
              category_id: 'cat-battery',
              computed_forecast: 0,
              final_forecast: 0
            };
            const targetQty = f.final_forecast || f.computed_forecast || 0;
            const allocResults = allocatePartToSites(targetQty, f, activeServiceSites);
            const siteQuantities = {};
            let totalAlloc = 0;
            allocResults.forEach(res => {
              siteQuantities[res.siteId] = res.allocatedQty;
              const sObj = activeServiceSites.find(s => s.id === res.siteId);
              if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
              totalAlloc += res.allocatedQty;
            });
            const pricing = lookupPartPrice(f.part_number, desc, currentParts);
            const totalCost = totalAlloc * pricing.stockingPrice;
            const split = calculateWeeklySplit(totalAlloc, totalCost, curRow);

            generatedAllocations.push({
              part_id: f.part_id,
              part_number: f.part_number,
              description: desc,
              category_id: 'cat-battery',
              forecasted_qty: targetQty,
              stocking_price: pricing.stockingPrice,
              exchange_price: pricing.exchangePrice,
              total_allocated_qty: totalAlloc,
              total_stock_cost: totalCost,
              w1_qty: split.w1_qty,
              w2_qty: split.w2_qty,
              w3_qty: split.w3_qty,
              w4_qty: split.w4_qty,
              w1_cost: split.w1_cost,
              w2_cost: split.w2_cost,
              w3_cost: split.w3_cost,
              w4_cost: split.w4_cost,
              site_quantities: siteQuantities
            });
            curRow++;
          });

          resolve({
            success: true,
            type: 'FORECAST',
            sheetName: sheetNames[0],
            summary: {
              partsCount: parsedForecast.forecastItems.length,
              totalForecastedUnits: parsedForecast.forecastItems.reduce((acc, f) => acc + (f.final_forecast || f.computed_forecast || 0), 0),
              description: `Extracted demand matrix and linear forecasts for ${parsedForecast.forecastItems.length} genuine parts from "${sheetNames[0]}".`
            },
            payload: {
              ...parsedForecast,
              allocations: generatedAllocations
            }
          });
          return;
        }

        // 3. Default: Process as Raw Repair Logs
        const usageResult = processRawUsageSheet(rawRows, currentSites, currentParts, {
          filterScope,
          selectedMonth,
          fileName: file.name,
          allocationMode: options.allocationMode || 'OPTION_B',
          forecastingModel: options.forecastingModel || 'linear'
        });
        resolve({
          success: true,
          type: 'RAW_USAGE_PIPELINE',
          sheetName: sheetNames[0],
          detectedPeriod: usageResult.detectedPeriod || detectedPeriod,
          summary: {
            recordsCount: usageResult.records.length,
            partsCount: usageResult.forecastItems.length,
            sitesCount: usageResult.sites.length,
            totalForecastedUnits: usageResult.forecastItems.reduce((acc, f) => acc + (f.computed_forecast || 0), 0),
            description: `Extracted ${usageResult.records.length} in-scope repair logs for iPhone 13+ Battery & Display parts across ${usageResult.sites.length} branches.`
          },
          payload: usageResult
        });
      } catch (err) {
        resolve({ success: false, error: err.message });
      }
    };

    reader.onerror = () => resolve({ success: false, error: 'Failed to read file buffer' });
    reader.readAsArrayBuffer(file);
  });
}

/**
 * Sub-parser: Pre-Aggregated Forecasting Sheet (Matches Google Sheet Screenshot 3 & 4)
 * Handles both dual side-by-side Battery & Display tables and single table formats.
 */
export function parseForecastingSheet(rawRows, filterScope = 'IPHONE_13_PLUS_BATTERY_DISPLAY') {
  const forecastItems = [];
  const parts = [];

  const ALL_MONTH_KEYS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const FULL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  // Find the header row containing month names
  let headerRowIndex = 0;
  for (let r = 0; r < Math.min(8, rawRows.length); r++) {
    const rowStr = (rawRows[r] || []).join(' ').toLowerCase();
    if (rowStr.includes('january') || rowStr.includes('jan')) {
      headerRowIndex = r;
      break;
    }
  }

  const headerRow = rawRows[headerRowIndex] || [];
  const rowStr = headerRow.join(' ').toLowerCase();

  // Check if it's dual side-by-side (Battery on Left, Display on Right)
  const isDualTable = (rowStr.match(/january|jan/g) || []).length >= 2 || rawRows.some(r => (r[0] === 'Battery' || r[11] === 'Display'));

  if (isDualTable) {
    // Find dual month columns
    const leftMonthCols = [];
    const rightMonthCols = [];
    headerRow.forEach((h, colIdx) => {
      const hStr = String(h || '').trim().toLowerCase();
      const mIdx = ALL_MONTH_KEYS.findIndex(m => hStr.startsWith(m));
      if (mIdx >= 0) {
        if (colIdx < 11) leftMonthCols.push({ colIdx, monthIdx: mIdx, name: FULL_MONTHS[mIdx] });
        else rightMonthCols.push({ colIdx, monthIdx: mIdx, name: FULL_MONTHS[mIdx] });
      }
    });

    for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      if (!row || row.length === 0) continue;

      // 1. Left Table: Battery
      const pnBat = String(row[0] || '').trim();
      const descBat = normalizeCanonicalPartDescription(row[1], pnBat);
      if (pnBat && descBat && isTargetIPhonePart(descBat, pnBat, filterScope)) {
        const rawVals = leftMonthCols.map(mc => parseInt(row[mc.colIdx]) || 0);
        let targetValue = 0;
        let historyCounts = [];
        if (rawVals.length > 0) {
          if (rawVals.length > 7) {
            historyCounts = rawVals.slice(0, rawVals.length - 1);
            targetValue = rawVals[rawVals.length - 1] > 0 ? rawVals[rawVals.length - 1] : calculateLinearRegressionForecast(historyCounts, historyCounts.length + 1);
          } else {
            historyCounts = rawVals;
            targetValue = calculateLinearRegressionForecast(historyCounts, historyCounts.length + 1);
          }
        }
        const rec = calculateRecommendedOrder(targetValue, 0.05);

        const pricingBat = lookupPartPrice(pnBat, descBat, parts);
        const stockPriceBat = pricingBat.stockingPrice || 99;
        const exchangePriceBat = pricingBat.exchangePrice || 51;

        forecastItems.push({
          part_id: `part-${pnBat}`,
          part_number: pnBat,
          description: descBat,
          category_id: 'cat-battery',
          stocking_price: stockPriceBat,
          exchange_price: exchangePriceBat,
          ytd_monthly_counts: historyCounts,
          computed_forecast: targetValue,
          admin_override: null,
          final_forecast: targetValue,
          safety_stock_units: rec.safetyUnits,
          recommended_order: rec.recommendedOrder
        });

        parts.push({
          id: `part-${pnBat}`,
          part_number: pnBat,
          description: descBat,
          category_id: 'cat-battery',
          iphone_model: descBat.replace(/^(Battery),?\s*/i, ''),
          stocking_price: stockPriceBat,
          exchange_price: exchangePriceBat,
          is_active: true
        });
      }

      // 2. Right Table: Display
      const pnDisp = String(row[11] || '').trim();
      const descDisp = String(row[12] || '').trim();
      if (pnDisp && descDisp && isTargetIPhonePart(descDisp, pnDisp, filterScope)) {
        const rawVals = rightMonthCols.map(mc => parseInt(row[mc.colIdx]) || 0);
        let targetValue = 0;
        let historyCounts = [];
        if (rawVals.length > 0) {
          if (rawVals.length > 7) {
            historyCounts = rawVals.slice(0, rawVals.length - 1);
            targetValue = rawVals[rawVals.length - 1] > 0 ? rawVals[rawVals.length - 1] : calculateLinearRegressionForecast(historyCounts, historyCounts.length + 1);
          } else {
            historyCounts = rawVals;
            targetValue = calculateLinearRegressionForecast(historyCounts, historyCounts.length + 1);
          }
        }
        const rec = calculateRecommendedOrder(targetValue, 0.05);
        const pricingDisp = lookupPartPrice(pnDisp, descDisp, parts);
        const stockPriceDisp = pricingDisp.stockingPrice || 279;
        const exchangePriceDisp = pricingDisp.exchangePrice || 234;

        forecastItems.push({
          part_id: `part-${pnDisp}`,
          part_number: pnDisp,
          description: descDisp,
          category_id: 'cat-display',
          stocking_price: stockPriceDisp,
          exchange_price: exchangePriceDisp,
          ytd_monthly_counts: historyCounts,
          computed_forecast: targetValue,
          admin_override: null,
          final_forecast: targetValue,
          safety_stock_units: rec.safetyUnits,
          recommended_order: rec.recommendedOrder
        });

        parts.push({
          id: `part-${pnDisp}`,
          part_number: pnDisp,
          description: descDisp,
          category_id: 'cat-display',
          iphone_model: descDisp.replace(/^(Display),?\s*/i, ''),
          stocking_price: stockPriceDisp,
          exchange_price: exchangePriceDisp,
          is_active: true
        });
      }
    }
  } else {
    // Single Table parser (e.g. Battery & Display Forecasting stacked tables)
    const pnCol = headerRow.findIndex(h => /part\s*number|p\/n|part\s*#/i.test(String(h))) >= 0 ? headerRow.findIndex(h => /part\s*number|p\/n|part\s*#/i.test(String(h))) : 0;
    const descCol = headerRow.findIndex(h => /description|desc|part\s*name/i.test(String(h))) >= 0 ? headerRow.findIndex(h => /description|desc|part\s*name/i.test(String(h))) : 1;

    // Detect all month columns
    const monthCols = [];
    headerRow.forEach((h, colIdx) => {
      const hStr = String(h || '').trim().toLowerCase();
      const mIdx = ALL_MONTH_KEYS.findIndex(m => hStr.startsWith(m));
      if (mIdx >= 0 && colIdx !== pnCol && colIdx !== descCol) {
        monthCols.push({ colIdx, monthIdx: mIdx, name: FULL_MONTHS[mIdx] });
      }
    });

    for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      if (!row || row.length === 0) continue;

      const pn = String(row[pnCol] || '').trim();
      const desc = normalizeCanonicalPartDescription(row[descCol], pn);
      if (!pn && !desc) continue;

      if (!isTargetIPhonePart(desc, pn, filterScope)) continue;

      const rawVals = monthCols.map(mc => parseInt(row[mc.colIdx]) || 0);
      let targetValue = 0;
      let historyCounts = [];

      if (rawVals.length > 0) {
        // If sheet has a projected target month column (e.g. September, which is 9th column after Jan-Aug)
        if (rawVals.length > 7) {
          historyCounts = rawVals.slice(0, rawVals.length - 1);
          const sheetTargetVal = rawVals[rawVals.length - 1];
          targetValue = sheetTargetVal !== undefined ? sheetTargetVal : calculateLinearRegressionForecast(historyCounts, historyCounts.length + 1);
        } else {
          historyCounts = rawVals;
          targetValue = calculateLinearRegressionForecast(historyCounts, historyCounts.length + 1);
        }
      }

      const isDisplay = desc.toLowerCase().includes('display') || desc.toLowerCase().includes('screen');
      const catId = isDisplay ? 'cat-display' : 'cat-battery';
      const rec = calculateRecommendedOrder(targetValue, 0.05);
      const pricing = lookupPartPrice(pn, desc, parts);
      const stockPrice = pricing.stockingPrice || (isDisplay ? 279 : 99);
      const exchangePrice = pricing.exchangePrice || (isDisplay ? 234 : 51);

      forecastItems.push({
        part_id: `part-${pn}`,
        part_number: pn,
        description: desc,
        category_id: catId,
        stocking_price: stockPrice,
        exchange_price: exchangePrice,
        ytd_monthly_counts: historyCounts,
        computed_forecast: targetValue,
        admin_override: null,
        final_forecast: targetValue,
        safety_stock_units: rec.safetyUnits,
        recommended_order: rec.recommendedOrder
      });

      parts.push({
        id: `part-${pn}`,
        part_number: pn,
        description: desc,
        category_id: catId,
        iphone_model: desc.replace(/^(Battery|Display),?\s*/i, ''),
        stocking_price: stockPrice,
        exchange_price: exchangePrice,
        is_active: true
      });
    }
  }

  // Merge any duplicate part numbers (e.g. standard + SVC alias for 661-30397)
  // so that neither row overwrites the other downstream
  const mergedForecastMap = new Map();
  forecastItems.forEach(item => {
    const key = String(item.part_number || '').trim().toUpperCase() || item.description.trim().toLowerCase();
    if (!mergedForecastMap.has(key)) {
      mergedForecastMap.set(key, { ...item });
    } else {
      const existing = mergedForecastMap.get(key);
      const maxLen = Math.max(existing.ytd_monthly_counts?.length || 0, item.ytd_monthly_counts?.length || 0);
      const mergedCounts = Array.from({ length: maxLen }, (_, idx) =>
        (Number(existing.ytd_monthly_counts?.[idx]) || 0) + (Number(item.ytd_monthly_counts?.[idx]) || 0)
      );
      const mergedForecast = mergedCounts.length > 0
        ? calculateLinearRegressionForecast(mergedCounts, mergedCounts.length + 1)
        : (Number(existing.computed_forecast) || 0) + (Number(item.computed_forecast) || 0);
      const rec = calculateRecommendedOrder(mergedForecast, 0.05);
      mergedForecastMap.set(key, {
        ...existing,
        description: normalizeCanonicalPartDescription(existing.description, existing.part_number),
        ytd_monthly_counts: mergedCounts,
        computed_forecast: mergedForecast,
        final_forecast: mergedForecast,
        safety_stock_units: rec.safetyUnits,
        recommended_order: rec.recommendedOrder
      });
    }
  });

  const mergedPartsMap = new Map();
  parts.forEach(p => {
    const key = String(p.part_number || '').trim().toUpperCase() || p.description.trim().toLowerCase();
    if (!mergedPartsMap.has(key)) {
      mergedPartsMap.set(key, {
        ...p,
        description: normalizeCanonicalPartDescription(p.description, p.part_number)
      });
    }
  });

  return {
    forecastItems: Array.from(mergedForecastMap.values()),
    parts: Array.from(mergedPartsMap.values())
  };
}

/**
 * Sub-parser: Master Allocation Matrix Sheet (Matches Google Sheet Screenshot 1 & MasterList)
 * Dynamically identifies all 26 branch columns.
 */
export function parseAllocationSheet(rawRows, existingSites = [], existingPartsOrFilterScope = [], maybeFilterScope = null) {
  const existingParts = Array.isArray(existingPartsOrFilterScope) ? existingPartsOrFilterScope : [];
  const filterScope = typeof existingPartsOrFilterScope === 'string'
    ? existingPartsOrFilterScope
    : (maybeFilterScope || 'IPHONE_13_PLUS_BATTERY_DISPLAY');

  let headerRowIndex = 0;
  for (let r = 0; r < Math.min(8, rawRows.length); r++) {
    const rowStr = (rawRows[r] || []).join(' ').toUpperCase();
    if (rowStr.includes('BHS') || rowStr.includes('GB3') || rowStr.includes('PPM') || rowStr.includes('P/N') || rowStr.includes('PART DESCRIPTION')) {
      headerRowIndex = r;
      break;
    }
  }

  const headerRow = (rawRows[headerRowIndex] || []).map(h => String(h).trim());
  const pnCol = headerRow.findIndex(h => /part\s*number|p\/n|part\s*#|code/i.test(h)) >= 0 ? headerRow.findIndex(h => /part\s*number|p\/n|part\s*#|code/i.test(h)) : 5;
  const descCol = headerRow.findIndex(h => /description|desc|part\s*name/i.test(h)) >= 0 ? headerRow.findIndex(h => /description|desc|part\s*name/i.test(h)) : 6;
  const forecastQtyCol = headerRow.findIndex(h => /forecasted\s*qty|forecast/i.test(h));
  const stockPriceCol = headerRow.findIndex(h => /stocking\s*price|price/i.test(h));
  const exchangePriceCol = headerRow.findIndex(h => /exchange\s*price/i.test(h));
  const totalAllocCol = headerRow.findIndex(h => /total\s*parts|total\s*alloc|total/i.test(h));

  // Map site columns
  const siteCodeMap = {}; // colIdx -> siteObj
  const sites = [...existingSites];

  headerRow.forEach((h, colIdx) => {
    const cleanH = h.toUpperCase().replace(/^MOBILECARE\s*-\s*/i, '').trim();
    if (!cleanH || /commodity|forecast|price|exchange|part|p\/n|desc|total|w1|w2|w3|w4|remark/i.test(cleanH)) {
      return;
    }

    let siteObj = sites.find(s => cleanH.includes(s.code.toUpperCase()) || s.code.toUpperCase().includes(cleanH) || cleanH.includes(s.name.toUpperCase()) || s.name.toUpperCase().includes(cleanH));
    if (!siteObj) {
      const canonicalMatch = CANONICAL_SITE_LIST.find(cs => cs.code === cleanH || cleanH.includes(cs.code) || cs.name.includes(cleanH));
      const code = canonicalMatch ? canonicalMatch.code : (cleanH.replace(/[^A-Z0-9]/g, '').substring(0, 7) || `SITE-${colIdx}`);
      const name = canonicalMatch ? canonicalMatch.name : cleanH;
      siteObj = {
        id: `site-${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        code: code,
        name: name,
        region: /cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(cleanH) ? 'Provincial' : 'Metro Manila',
        address: `${name} Service Branch, Philippines`,
        is_dc: false,
        is_active: true
      };
      sites.push(siteObj);
    }
    siteCodeMap[colIdx] = siteObj;
  });

  const allocations = [];
  const parts = [];
  const seenPns = new Set();

  for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
    const row = rawRows[r];
    if (!row || row.length === 0) continue;

    const rowStr = row.join(' ').toLowerCase();
    // Stop at bottom summary/footer rows and percentage share tables
    if (
      rowStr.includes('total parts per site') ||
      rowStr.includes('total cost breakdown') ||
      rowStr.includes('repair parts usage report') ||
      rowStr.includes('stockprice')
    ) {
      break;
    }

    const pn = String(row[pnCol] || '').trim();
    const desc = normalizeCanonicalPartDescription(row[descCol], pn);
    if (!pn && !desc) continue;
    if (seenPns.has(pn)) continue; // Avoid duplicate parts from lower share tables

    if (!isTargetIPhonePart(desc, pn, filterScope)) continue;
    seenPns.add(pn);

    const siteQuantities = {};
    let rowSum = 0;
    Object.keys(siteCodeMap).forEach(colIdx => {
      const sObj = siteCodeMap[colIdx];
      const qty = parseInt(row[colIdx]) || 0;
      siteQuantities[sObj.id] = qty;
      rowSum += qty;
    });

    const totalAlloc = totalAllocCol >= 0 && row[totalAllocCol] !== '' ? (parseInt(row[totalAllocCol]) || 0) : rowSum;
    const forecastQty = forecastQtyCol >= 0 && row[forecastQtyCol] !== '' ? (parseInt(row[forecastQtyCol]) || 0) : totalAlloc;
    
    // Exact price lookup with fallback to master price map
    const defaultPricing = lookupPartPrice(pn, desc, existingParts);
    const parsedStockPrice = stockPriceCol >= 0 && row[stockPriceCol] !== '' ? (parseFloat(String(row[stockPriceCol]).replace(/[^0-9.]/g, '')) || 0) : 0;
    const parsedExchangePrice = exchangePriceCol >= 0 && row[exchangePriceCol] !== '' ? (parseFloat(String(row[exchangePriceCol]).replace(/[^0-9.]/g, '')) || 0) : 0;

    const finalStockPrice = parsedStockPrice > 0 ? parsedStockPrice : defaultPricing.stockingPrice;
    const finalExchangePrice = parsedExchangePrice > 0 ? parsedExchangePrice : defaultPricing.exchangePrice;

    const isDisplay = desc.toLowerCase().includes('display') || desc.toLowerCase().includes('screen');
    const isBattery = desc.toLowerCase().includes('battery') || desc.toLowerCase().includes('batt');
    const isCamera = desc.toLowerCase().includes('camera');
    const isBackGlass = desc.toLowerCase().includes('back glass') || desc.toLowerCase().includes('rear system');

    const catId = isDisplay ? 'cat-display' : isBattery ? 'cat-battery' : isCamera ? 'cat-camera' : isBackGlass ? 'cat-backglass' : 'cat-other';
    const totalCost = totalAlloc * finalStockPrice;
    const split = calculateWeeklySplit(totalAlloc, totalCost, r + 1);

    allocations.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: catId,
      forecasted_qty: forecastQty,
      stocking_price: finalStockPrice,
      exchange_price: finalExchangePrice,
      total_allocated_qty: totalAlloc,
      total_stock_cost: totalCost,
      w1_qty: split.w1_qty,
      w2_qty: split.w2_qty,
      w3_qty: split.w3_qty,
      w4_qty: split.w4_qty,
      w1_cost: split.w1_cost,
      w2_cost: split.w2_cost,
      w3_cost: split.w3_cost,
      w4_cost: split.w4_cost,
      site_quantities: siteQuantities
    });

    parts.push({
      id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: catId,
      iphone_model: desc.replace(/^(Battery|Display|Camera|Back Glass),?\s*/i, ''),
      stocking_price: finalStockPrice,
      exchange_price: finalExchangePrice,
      is_active: true
    });
  }

  return { allocations, sites, parts };
}

/**
 * Sub-parser: Raw Fixably / GSX repair logs & Masterlist Ingestion Pipeline
 * Step 1: Parses raw repair records (Location Name, GSX Repair Number, Repair Closed Date, Product Code, Product Description).
 * Step 2: Applies exact in-scope filter predicate (Rules a, b, c).
 * Step 3: Derives monthly usage counts across all trailing months & linear regression forecasts.
 * Step 4: Calculates all-time per-site historical shares for every part across 27 canonical sites.
 * Step 5: Computes multi-site allocation using Option A (Excel bit-for-bit parity) or Option B (self-consistent).
 * Step 6: Generates alternating row-parity 4-week split, order remarks, and summary totals.
 */
export function processRawUsageSheet(
  rawRows,
  existingSites = [],
  existingParts = [],
  optionsOrFilterScope = 'ALL_IPHONE_PARTS',
  maybeSelectedMonth = 'auto',
  maybeFileName = ''
) {
  const options = typeof optionsOrFilterScope === 'object' && optionsOrFilterScope !== null
    ? optionsOrFilterScope
    : {
        filterScope: optionsOrFilterScope || 'ALL_IPHONE_PARTS',
        selectedMonth: maybeSelectedMonth || 'auto',
        fileName: maybeFileName || '',
        allocationMode: 'OPTION_B'
      };

  const filterScope = options.filterScope || 'ALL_IPHONE_PARTS';
  const selectedMonth = options.selectedMonth !== undefined ? options.selectedMonth : 'auto';
  const selectedYear = options.selectedYear !== undefined && options.selectedYear !== '' && options.selectedYear !== 'auto'
    ? parseInt(options.selectedYear, 10)
    : null;
  const fileName = options.fileName || '';
  const allocationMode = options.allocationMode || 'OPTION_B';
  const forecastingModel = options.forecastingModel || (typeof window !== 'undefined' ? (localStorage.getItem('mdc_forecasting_model') || localStorage.getItem('mdc_default_forecasting_model')) : null) || 'linear';

  // 1. Identify header row
  let headerIndex = 0;
  for (let i = 0; i < Math.min(12, rawRows.length); i++) {
    const str = (rawRows[i] || []).map(c => String(c).toLowerCase()).join(' ');
    if (
      (str.includes('product') || str.includes('part') || str.includes('p/n') || str.includes('code') || str.includes('desc')) &&
      (str.includes('location') || str.includes('site') || str.includes('branch') || str.includes('repair') || str.includes('date') || str.includes('closed'))
    ) {
      headerIndex = i;
      break;
    }
  }

  const headers = (rawRows[headerIndex] || []).map(h => String(h).trim().toLowerCase());
  const colIndices = {
    site: headers.findIndex(h => /location\s*name|site|branch|location|asp|store/i.test(h)),
    repairId: headers.findIndex(h => /gsx\s*repair\s*number|repair\s*number|repair|order|case|ticket/i.test(h)),
    date: headers.findIndex(h => /repair\s*closed\s*date|closed\s*date|date|month|period/i.test(h)),
    partNumber: headers.findIndex(h => /product\s*code|part\s*number|p\/n|part\s*#|part_code|sku|item\s*code/i.test(h)),
    partDesc: headers.findIndex(h => /product\s*description|description|part\s*name|item\s*name|desc/i.test(h)),
    orderId: headers.findIndex(h => /order\s*id|order_id|order/i.test(h)),
    kgb: headers.findIndex(h => /product\s*kgb|kgb/i.test(h)),
    kbb: headers.findIndex(h => /product\s*kbb|kbb/i.test(h)),
    qty: headers.findIndex(h => /quantity|qty|count/i.test(h))
  };

  if (colIndices.site === -1) colIndices.site = 0;
  if (colIndices.repairId === -1) colIndices.repairId = 1;
  if (colIndices.date === -1) colIndices.date = 2;
  if (colIndices.partNumber === -1) colIndices.partNumber = 3;
  if (colIndices.partDesc === -1) colIndices.partDesc = 4;

  const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const MONTH_ABBRS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Helper: parse date to UTC Date object
  function parseRepairDate(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number' && val > 20000 && val < 60000) {
      return new Date((val - 25569) * 86400 * 1000);
    }
    const strVal = String(val).trim();
    const numVal = parseFloat(strVal);
    if (!isNaN(numVal) && numVal > 20000 && numVal < 60000) {
      return new Date((numVal - 25569) * 86400 * 1000);
    }
    const parsed = new Date(strVal);
    if (!isNaN(parsed.getTime()) && parsed.getFullYear() >= 2020) {
      return parsed;
    }
    return null;
  }

  // Build dynamic active service site index combining canonical sites and Superadmin-added sites
  const activeServiceSites = resolveMergedActiveServiceSites(existingSites);

  const rawRepairRows = [];
  let totalRawRowsRead = 0;
  let filteredOutCount = 0;

  for (let r = headerIndex + 1; r < rawRows.length; r++) {
    const row = rawRows[r];
    if (!row || row.length === 0) continue;

    const rawSite = String(row[colIndices.site] || '').trim();
    const rawRepairNo = colIndices.repairId >= 0 ? String(row[colIndices.repairId] || '').trim() : `RPR-${r}`;
    const rawDateVal = colIndices.date >= 0 ? row[colIndices.date] : null;
    const rawPn = String(row[colIndices.partNumber] || '').trim();
    const rawDesc = String(row[colIndices.partDesc] || '').trim();
    const rawOrderId = colIndices.orderId >= 0 ? String(row[colIndices.orderId] || '').trim() : '';
    const rawKgb = colIndices.kgb >= 0 ? String(row[colIndices.kgb] || '').trim() : '';
    const rawKbb = colIndices.kbb >= 0 ? String(row[colIndices.kbb] || '').trim() : '';
    const rawQty = colIndices.qty >= 0 ? Math.max(1, parseInt(row[colIndices.qty]) || 1) : 1;

    if (!rawPn && !rawDesc && !rawSite) continue;
    totalRawRowsRead++;

    // Step 2: Exact Filter Predicate
    if (!isTargetIPhonePart(rawDesc, rawPn, filterScope)) {
      filteredOutCount++;
      continue;
    }

    if (rawSite.toUpperCase().includes('SM ILOILO') || rawSite.toUpperCase().includes('APP ILO')) {
      filteredOutCount++;
      continue;
    }

    const cleanPn = rawPn ? rawPn.toUpperCase() : `PART-${r}`;
    const cleanDesc = normalizeCanonicalPartDescription(rawDesc, cleanPn);

    // Site matching
    const matchedSite = activeServiceSites.find(s =>
      rawSite.toUpperCase().includes(s.code.toUpperCase()) ||
      rawSite.toUpperCase().includes(s.name.toUpperCase()) ||
      s.name.toUpperCase().includes(rawSite.toUpperCase()) ||
      s.code.toUpperCase().includes(rawSite.toUpperCase())
    ) || activeServiceSites[0];

    // Date & Month Bucketing
    const parsedDate = parseRepairDate(rawDateVal);
    let monthIdx = -1;
    let isoDate = null;
    if (parsedDate) {
      monthIdx = parsedDate.getUTCMonth();
      isoDate = parsedDate.toISOString().split('T')[0];
    } else if (rawDateVal) {
      const dateStr = String(rawDateVal).toLowerCase();
      const mIdx = MONTH_NAMES.findIndex(m => dateStr.includes(m.toLowerCase())) !== -1
        ? MONTH_NAMES.findIndex(m => dateStr.includes(m.toLowerCase()))
        : MONTH_ABBRS.findIndex(m => dateStr.includes(m.toLowerCase()));
      if (mIdx >= 0) monthIdx = mIdx;
    }

    const detectedCat = getPartCategory(cleanDesc);
    let catId = 'cat-other';
    if (detectedCat === 'DISPLAY') catId = 'cat-display';
    else if (detectedCat === 'BATTERY') catId = 'cat-battery';
    else if (detectedCat === 'CAMERA') catId = 'cat-camera';
    else if (detectedCat === 'BACK_GLASS') catId = 'cat-backglass';
    else if (detectedCat === 'MID_REAR') catId = 'cat-midrear';

    rawRepairRows.push({
      rawRowRef: r,
      repairNumber: rawRepairNo,
      orderId: rawOrderId,
      kgbKbb: rawKgb || rawKbb,
      repairClosedDate: isoDate,
      monthIndex: monthIdx,
      monthName: monthIdx >= 0 && monthIdx < 12 ? MONTH_NAMES[monthIdx] : 'Unknown',
      partNumber: cleanPn,
      description: cleanDesc,
      siteId: matchedSite.id,
      siteCode: matchedSite.code,
      rawSiteName: rawSite,
      siteName: matchedSite.name,
      quantity: rawQty,
      category_id: catId,
      matchedSite
    });
  }

  // Determine trailing months present in the dataset
  const validMonthIndices = rawRepairRows.filter(r => r.monthIndex >= 0).map(r => r.monthIndex);
  let maxMonthIdx = validMonthIndices.length > 0 ? Math.max(...validMonthIndices) : 7;
  let targetMonthIdx = Math.min(11, maxMonthIdx + 1);

  if (fileName) {
    const fnLower = fileName.toLowerCase();
    const fnMonthIdx = MONTH_NAMES.findIndex(m => fnLower.includes(m.toLowerCase()));
    if (fnMonthIdx >= 0) {
      targetMonthIdx = fnMonthIdx;
      maxMonthIdx = Math.max(0, fnMonthIdx - 1);
    } else {
      // Check abbreviations and date patterns (e.g. 20th of the month: 2026-10-20)
      const isoMatch = fnLower.match(/\b(202[0-9]|203[0-9])[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12][0-9]|3[01])\b/);
      const usMatch = fnLower.match(/\b(0[1-9]|1[0-2])[-_](0[1-9]|[12][0-9]|3[01])[-_](202[0-9]|203[0-9])\b/);
      if (isoMatch) {
        targetMonthIdx = parseInt(isoMatch[2], 10) - 1;
        maxMonthIdx = Math.max(0, targetMonthIdx - 1);
      } else if (usMatch) {
        targetMonthIdx = parseInt(usMatch[1], 10) - 1;
        maxMonthIdx = Math.max(0, targetMonthIdx - 1);
      }
    }
  }

  if (selectedMonth !== 'auto' && selectedMonth !== undefined && selectedMonth !== '') {
    const parsedM = parseInt(selectedMonth, 10);
    if (!isNaN(parsedM)) targetMonthIdx = Math.max(0, Math.min(11, parsedM));
  }

  // Trailing window length N (e.g. 8 for Jan-Aug -> historyLength = 8, regressionTargetX = 9)
  const historyLength = maxMonthIdx + 1;
  const regressionTargetX = historyLength + 1;

  // Accumulate monthly counts and all-time site usage per part description
  const partDataMap = new Map();

  rawRepairRows.forEach(r => {
    if (!partDataMap.has(r.description)) {
      partDataMap.set(r.description, {
        partNumber: r.partNumber,
        description: r.description,
        category_id: r.category_id,
        months: new Array(historyLength).fill(0),
        siteCounts: {}
      });
    }
    const pEntry = partDataMap.get(r.description);
    if (r.monthIndex >= 0 && r.monthIndex < historyLength) {
      pEntry.months[r.monthIndex] = (pEntry.months[r.monthIndex] || 0) + r.quantity;
    }
    pEntry.siteCounts[r.siteId] = (pEntry.siteCounts[r.siteId] || 0) + r.quantity;
  });

  // Helper: Build all-time per-site empirical share matrix for a list of part descriptions
  function buildEmpiricalShareMatrix(descList, catId) {
    // 1. Calculate overall commodity-level site distribution fallback
    const catSiteCounts = new Array(activeServiceSites.length).fill(0);
    let catTotal = 0;
    rawRepairRows.filter(r => r.category_id === catId).forEach(r => {
      const sIdx = activeServiceSites.findIndex(s => s.id === r.siteId);
      if (sIdx >= 0) {
        catSiteCounts[sIdx] += r.quantity;
        catTotal += r.quantity;
      }
    });

    const fallbackShares = catTotal > 0
      ? catSiteCounts.map(c => c / catTotal)
      : activeServiceSites.map(() => 1 / activeServiceSites.length);

    // 2. Model-level share vector: (filtered repairs for this part at site) / (filtered repairs for this part, all sites)
    return descList.map(desc => {
      const pEntry = partDataMap.get(desc);
      let modelTotal = 0;
      const counts = activeServiceSites.map(s => {
        const c = pEntry?.siteCounts[s.id] || 0;
        modelTotal += c;
        return c;
      });

      if (modelTotal > 0) {
        return counts.map(c => c / modelTotal);
      }
      return [...fallbackShares];
    });
  }

  const displayShareMatrix = buildEmpiricalShareMatrix(CANONICAL_DISPLAY_DESCS, 'cat-display');
  const batteryShareMatrix = buildEmpiricalShareMatrix(CANONICAL_BATTERY_DESCS, 'cat-battery');

  const forecastItems = [];
  const allocations = [];
  const parts = [];

  let currentRowNumber = 3; // Displays start at Excel Row 3

  // 1. Process Displays
  CANONICAL_DISPLAY_DESCS.forEach((desc, matrixRowIdx) => {
    const pEntry = partDataMap.get(desc) || {
      partNumber: Object.entries(MASTER_PART_PRICING).find(([, v]) => v.desc === desc)?.[0] || `PART-${desc}`,
      description: desc,
      category_id: 'cat-display',
      months: new Array(historyLength).fill(0),
      siteCounts: {}
    };

    const pn = pEntry.partNumber;
    const computedForecast = calculateForecastByModel(pEntry.months, forecastingModel, {
      targetX: regressionTargetX,
      filterAnomalies: forecastingModel !== 'linear',
      categoryId: 'cat-display',
      description: desc
    });
    const recOrder = calculateRecommendedOrder(computedForecast, 0.05);
    const pricing = lookupPartPrice(pn, desc, existingParts);

    forecastItems.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: 'cat-display',
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      ytd_monthly_counts: pEntry.months,
      computed_forecast: computedForecast,
      admin_override: null,
      final_forecast: computedForecast,
      safety_stock_units: recOrder.safetyUnits,
      recommended_order: recOrder.recommendedOrder
    });

    const siteQuantities = {};
    let totalAlloc = 0;

    if (allocationMode === 'OPTION_A') {
      const optAAllocs = calculateOptionAAllocation(computedForecast, displayShareMatrix, matrixRowIdx);
      optAAllocs.forEach((qty, colIdx) => {
        const sObj = activeServiceSites[colIdx];
        if (sObj) {
          siteQuantities[sObj.id] = qty;
          siteQuantities[sObj.code] = qty;
          totalAlloc += qty;
        }
      });
    } else {
      const allocResults = allocatePartToSites(computedForecast, { ...pEntry, description: desc }, activeServiceSites);
      allocResults.forEach(res => {
        if (!res) return;
        const sObj = activeServiceSites.find(s => s.id === res.siteId || s.code === res.siteId);
        if (res.siteId) siteQuantities[res.siteId] = res.allocatedQty;
        if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
        if (sObj?.id) siteQuantities[sObj.id] = res.allocatedQty;
        totalAlloc += res.allocatedQty;
      });
    }

    const totalCost = totalAlloc * pricing.stockingPrice;
    const split = calculateWeeklySplit(totalAlloc, totalCost, currentRowNumber);

    allocations.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: 'cat-display',
      forecasted_qty: computedForecast,
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      total_allocated_qty: totalAlloc,
      total_stock_cost: totalCost,
      w1_qty: split.w1_qty,
      w2_qty: split.w2_qty,
      w3_qty: split.w3_qty,
      w4_qty: split.w4_qty,
      w1_cost: split.w1_cost,
      w2_cost: split.w2_cost,
      w3_cost: split.w3_cost,
      w4_cost: split.w4_cost,
      site_quantities: siteQuantities,
      remarks: getOrderRemark(totalAlloc)
    });

    parts.push({
      id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: 'cat-display',
      iphone_model: desc.replace(/^(Display),?\s*/i, ''),
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      safety_stock_pct: 0.05,
      is_active: true
    });

    currentRowNumber++;
  });

  currentRowNumber++; // Row parity: skip subtotal row to match Excel Batteries at Row 25

  // 2. Process Batteries
  CANONICAL_BATTERY_DESCS.forEach((desc, matrixRowIdx) => {
    const pEntry = partDataMap.get(desc) || {
      partNumber: Object.entries(MASTER_PART_PRICING).find(([, v]) => v.desc === desc)?.[0] || `PART-${desc}`,
      description: desc,
      category_id: 'cat-battery',
      months: new Array(historyLength).fill(0),
      siteCounts: {}
    };

    const pn = pEntry.partNumber;
    const computedForecast = calculateForecastByModel(pEntry.months, forecastingModel, {
      targetX: regressionTargetX,
      filterAnomalies: forecastingModel !== 'linear',
      categoryId: 'cat-battery',
      description: desc
    });
    const recOrder = calculateRecommendedOrder(computedForecast, 0.05);
    const pricing = lookupPartPrice(pn, desc, existingParts);

    forecastItems.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: 'cat-battery',
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      ytd_monthly_counts: pEntry.months,
      computed_forecast: computedForecast,
      admin_override: null,
      final_forecast: computedForecast,
      safety_stock_units: recOrder.safetyUnits,
      recommended_order: recOrder.recommendedOrder
    });

    const siteQuantities = {};
    let totalAlloc = 0;

    if (allocationMode === 'OPTION_A') {
      const optAAllocs = calculateOptionAAllocation(computedForecast, batteryShareMatrix, matrixRowIdx);
      optAAllocs.forEach((qty, colIdx) => {
        const sObj = activeServiceSites[colIdx];
        if (sObj) {
          siteQuantities[sObj.id] = qty;
          siteQuantities[sObj.code] = qty;
          totalAlloc += qty;
        }
      });
    } else {
      const allocResults = allocatePartToSites(computedForecast, { ...pEntry, description: desc }, activeServiceSites);
      allocResults.forEach(res => {
        if (!res) return;
        const sObj = activeServiceSites.find(s => s.id === res.siteId || s.code === res.siteId);
        if (res.siteId) siteQuantities[res.siteId] = res.allocatedQty;
        if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
        if (sObj?.id) siteQuantities[sObj.id] = res.allocatedQty;
        totalAlloc += res.allocatedQty;
      });
    }

    const totalCost = totalAlloc * pricing.stockingPrice;
    const split = calculateWeeklySplit(totalAlloc, totalCost, currentRowNumber);

    allocations.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: 'cat-battery',
      forecasted_qty: computedForecast,
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      total_allocated_qty: totalAlloc,
      total_stock_cost: totalCost,
      w1_qty: split.w1_qty,
      w2_qty: split.w2_qty,
      w3_qty: split.w3_qty,
      w4_qty: split.w4_qty,
      w1_cost: split.w1_cost,
      w2_cost: split.w2_cost,
      w3_cost: split.w3_cost,
      w4_cost: split.w4_cost,
      site_quantities: siteQuantities,
      remarks: getOrderRemark(totalAlloc)
    });

    parts.push({
      id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: 'cat-battery',
      iphone_model: desc.replace(/^(Battery),?\s*/i, ''),
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      safety_stock_pct: 0.05,
      is_active: true
    });

    currentRowNumber++;
  });

  // 3. Process All Additional In-Scope iPhone Parts (Camera, Back Glass, Mid/Rear System, etc.)
  const processedDescs = new Set([
    ...CANONICAL_DISPLAY_DESCS.map(d => d.trim().toLowerCase()),
    ...CANONICAL_BATTERY_DESCS.map(d => d.trim().toLowerCase())
  ]);

  const additionalPartsList = Array.from(partDataMap.values())
    .filter(p => !processedDescs.has(p.description.trim().toLowerCase()))
    .sort((a, b) => {
      const sumA = a.months.reduce((acc, v) => acc + v, 0);
      const sumB = b.months.reduce((acc, v) => acc + v, 0);
      if (sumB !== sumA) return sumB - sumA;
      return a.description.localeCompare(b.description);
    });

  additionalPartsList.forEach((pEntry) => {
    const desc = pEntry.description;
    const pn = pEntry.partNumber;
    const catId = pEntry.category_id || 'cat-other';

    const computedForecast = calculateForecastByModel(pEntry.months, forecastingModel, {
      targetX: regressionTargetX,
      filterAnomalies: forecastingModel !== 'linear',
      categoryId: catId,
      description: desc
    });
    const recOrder = calculateRecommendedOrder(computedForecast, 0.05);
    const pricing = lookupPartPrice(pn, desc, existingParts);

    forecastItems.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: catId,
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      ytd_monthly_counts: pEntry.months,
      computed_forecast: computedForecast,
      admin_override: null,
      final_forecast: computedForecast,
      safety_stock_units: recOrder.safetyUnits,
      recommended_order: recOrder.recommendedOrder
    });

    const siteQuantities = {};
    let totalAlloc = 0;

    const allocResults = allocatePartToSites(computedForecast, { ...pEntry, description: desc }, activeServiceSites);
    allocResults.forEach(res => {
      siteQuantities[res.siteId] = res.allocatedQty;
      const sObj = activeServiceSites.find(s => s.id === res.siteId);
      if (sObj?.code) siteQuantities[sObj.code] = res.allocatedQty;
      totalAlloc += res.allocatedQty;
    });

    const totalCost = totalAlloc * pricing.stockingPrice;
    const split = calculateWeeklySplit(totalAlloc, totalCost, currentRowNumber);

    allocations.push({
      part_id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: catId,
      forecasted_qty: computedForecast,
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      total_allocated_qty: totalAlloc,
      total_stock_cost: totalCost,
      w1_qty: split.w1_qty,
      w2_qty: split.w2_qty,
      w3_qty: split.w3_qty,
      w4_qty: split.w4_qty,
      w1_cost: split.w1_cost,
      w2_cost: split.w2_cost,
      w3_cost: split.w3_cost,
      w4_cost: split.w4_cost,
      site_quantities: siteQuantities,
      remarks: getOrderRemark(totalAlloc)
    });

    parts.push({
      id: `part-${pn}`,
      part_number: pn,
      description: desc,
      category_id: catId,
      iphone_model: desc.replace(/^(Battery|Display|Camera|Back Glass|Rear System),?\s*/i, ''),
      stocking_price: pricing.stockingPrice,
      exchange_price: pricing.exchangePrice,
      safety_stock_pct: 0.05,
      is_active: true
    });

    currentRowNumber++;
  });

  const yearMatch = fileName ? String(fileName).match(/\b(202[0-9]|203[0-9])\b/) : null;
  const detectedYear = (selectedYear && !isNaN(selectedYear))
    ? selectedYear
    : (yearMatch ? parseInt(yearMatch[1], 10) : new Date().getFullYear());

  const detectedPeriod = {
    month: targetMonthIdx + 1,
    year: detectedYear,
    label: `${MONTH_NAMES[targetMonthIdx]} ${detectedYear}`
  };

  return {
    records: rawRepairRows,
    forecastItems,
    allocations,
    parts,
    sites: activeServiceSites,
    displayShares: displayShareMatrix,
    batteryShares: batteryShareMatrix,
    allocationMode,
    detectedMonth: targetMonthIdx,
    detectedPeriod,
    summary: {
      totalRecords: rawRepairRows.length,
      filteredOut: filteredOutCount,
      partsCount: parts.length,
      sitesCount: activeServiceSites.length,
      totalForecastedUnits: forecastItems.reduce((acc, f) => acc + (f.final_forecast || f.computed_forecast || 0), 0),
      totalAllocatedUnits: allocations.reduce((acc, a) => acc + (a.total_allocated_qty || 0), 0),
      totalValuation: allocations.reduce((acc, a) => acc + (a.total_stock_cost || 0), 0)
    },
    totalRawRowsRead,
    filteredOutCount
  };
}

export async function exportAllocationToExcel(allocations, sites, period = 'August 2026', options = {}) {
  const effectiveAllocations = balanceCatalogWeeklyAllocations(
    (allocations || []).map(a => ({ ...a })),
    sites
  );

  const workbook = options?.workbook || new ExcelJS.Workbook();
  if (!options?.workbook) {
    workbook.creator = 'Mobile Care Services Phils. Inc.';
    workbook.lastModifiedBy = 'MDC DC System 2';
    workbook.created = new Date();
    workbook.modified = new Date();
  }

  const worksheet = workbook.addWorksheet('Master Allocation', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 }, // A4 Landscape
    views: [{ state: 'frozen', xSplit: 3, ySplit: 4 }]
  });

  const resolveStockPrice = (it) => {
    if (typeof it?.stocking_price === 'number' && it.stocking_price > 0) return it.stocking_price;
    const cat = getPartCategory(it);
    if (cat === 'DISPLAY') return 279;
    if (cat === 'BATTERY') return 99;
    if (cat === 'CAMERA') return 129;
    if (cat === 'BACK_GLASS') return 99;
    if (cat === 'MID_REAR') return 119;
    return 100;
  };

  // Calculate high-level summary metrics
  const totalPartsAll = effectiveAllocations.reduce((sum, it) => sum + (it.total_allocated_qty || 0), 0);
  let totalValueAll = 0;
  effectiveAllocations.forEach(it => {
    const price = resolveStockPrice(it);
    totalValueAll += (it.total_allocated_qty || 0) * price;
  });

  function getExcelColLetter(colIndex) {
    let temp, letter = '';
    while (colIndex > 0) {
      temp = (colIndex - 1) % 26;
      letter = String.fromCharCode(temp + 65) + letter;
      colIndex = Math.floor((colIndex - temp - 1) / 26);
    }
    return letter;
  }

  const lastColNum = 5 + sites.length + 11;
  const lastColLetter = getExcelColLetter(lastColNum);

  // 1. Title Banner (Row 1)
  worksheet.mergeCells(`A1:${lastColLetter}1`);
  const titleCell = worksheet.getCell('A1');
  titleCell.value = `MOBILE CARE SERVICES PHILS. INC. — Master Allocation Matrix & Weekly Batches (${period})`;
  titleCell.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } }; // Dark Navy
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  worksheet.getRow(1).height = 28;

  // 2. Subtitle / Metadata (Row 2)
  worksheet.mergeCells(`A2:${lastColLetter}2`);
  const subTitleCell = worksheet.getCell('A2');
  subTitleCell.value = `Multi-Site Proportional Allocation across ${sites.length} Branches • 4-Week Delivery Schedules • Valuation Grand Totals`;
  subTitleCell.font = { name: 'Arial', size: 9.5, italic: true, color: { argb: 'FF94A3B8' } };
  subTitleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
  subTitleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  worksheet.getRow(2).height = 18;

  // 3. KPI Highlights Banner (Row 3)
  worksheet.mergeCells('A3:D3');
  const kpi1 = worksheet.getCell('A3');
  kpi1.value = `TOTAL PARTS: ${totalPartsAll.toLocaleString()} units`;
  kpi1.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  kpi1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0284C7' } }; // Blue
  kpi1.alignment = { horizontal: 'center', vertical: 'middle' };

  worksheet.mergeCells('E3:J3');
  const kpi2 = worksheet.getCell('E3');
  kpi2.value = `ACTIVE SERVICE BRANCHES: ${sites.length} sites`;
  kpi2.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  kpi2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
  kpi2.alignment = { horizontal: 'center', vertical: 'middle' };

  worksheet.mergeCells(`K3:${lastColLetter}3`);
  const kpi3 = worksheet.getCell('K3');
  kpi3.value = `TOTAL MASTER VALUATION: $${totalValueAll.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  kpi3.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  kpi3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF15803D' } }; // Green
  kpi3.alignment = { horizontal: 'center', vertical: 'middle' };
  worksheet.getRow(3).height = 22;

  // 4. Main Table Header (Row 4)
  const headers = [
    'Commodity',
    'Part Number',
    'Description',
    'Stock Price',
    'Exchange Price',
    ...sites.map(s => s.code),
    'Total Parts',
    'Total Stock Price',
    'W1 Qty',
    'W1 Total ($)',
    'W2 Qty',
    'W2 Total ($)',
    'W3 Qty',
    'W3 Total ($)',
    'W4 Qty',
    'W4 Total ($)',
    'Remarks'
  ];

  const headerRow = worksheet.addRow(headers);
  headerRow.height = 28;

  headerRow.eachCell((cell, colNum) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };

    if (colNum <= 3) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    } else if (colNum === 4 || colNum === 5) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    } else if (colNum > 5 && colNum <= 5 + sites.length) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF38BDF8' } };
    } else if (colNum === 5 + sites.length + 1) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0284C7' } };
    } else if (colNum === 5 + sites.length + 2) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0369A1' } };
    } else if (colNum >= 5 + sites.length + 3 && colNum <= 5 + sites.length + 10) {
      const isQty = (colNum - (5 + sites.length + 3)) % 2 === 0;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: isQty ? 'FF334155' : 'FF1E293B' } };
      cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: isQty ? 'FFFFFFFF' : 'FF38BDF8' } };
    } else {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    }
  });

  const CATEGORY_ORDER = [
    { code: 'DISPLAY', label: 'DISPLAY', color: 'FFE0F2FE', text: 'FF0369A1' },
    { code: 'BATTERY', label: 'BATTERY', color: 'FFDCFCE7', text: 'FF15803D' },
    { code: 'CAMERA', label: 'CAMERA', color: 'FFFDF2F8', text: 'FF9D174D' },
    { code: 'BACK_GLASS', label: 'BACK GLASS', color: 'FFF0FDFA', text: 'FF0F766E' },
    { code: 'MID_REAR', label: 'MID/REAR', color: 'FFF5F3FF', text: 'FF6D28D9' },
    { code: 'OTHER', label: 'OTHER', color: 'FFF1F5F9', text: 'FF475569' }
  ];

  const categoryGroups = [];
  CATEGORY_ORDER.forEach(cfg => {
    const items = effectiveAllocations.filter(it => getPartCategory(it) === cfg.code);
    if (items.length > 0) {
      categoryGroups.push({
        ...cfg,
        items
      });
    }
  });

  const recognizedItems = new Set(categoryGroups.flatMap(g => g.items));
  const remainingItems = effectiveAllocations.filter(it => !recognizedItems.has(it));
  if (remainingItems.length > 0) {
    categoryGroups.push({
      code: 'OTHER',
      label: 'OTHER',
      color: 'FFF1F5F9',
      text: 'FF475569',
      items: remainingItems
    });
  }

  const addCategorySection = (items, catLabel, catColor, catText) => {
    let subtotalQty = 0;
    let subtotalCost = 0;
    let subtotalW1 = 0, subtotalW1Cost = 0;
    let subtotalW2 = 0, subtotalW2Cost = 0;
    let subtotalW3 = 0, subtotalW3Cost = 0;
    let subtotalW4 = 0, subtotalW4Cost = 0;
    const subtotalSites = {};

    items.forEach((item, idx) => {
      const stockPrice = resolveStockPrice(item);
      const exchangePrice = item.exchange_price || (stockPrice * 0.84);
      const totalQty = item.total_allocated_qty || 0;
      const totalCost = item.total_stock_cost || (totalQty * stockPrice);
      const split = (item.w1_qty !== undefined && item.w1_cost !== undefined)
        ? { w1_qty: item.w1_qty, w2_qty: item.w2_qty, w3_qty: item.w3_qty, w4_qty: item.w4_qty, w1_cost: item.w1_cost, w2_cost: item.w2_cost, w3_cost: item.w3_cost, w4_cost: item.w4_cost }
        : calculateWeeklySplit(totalQty, totalCost, idx + getRowParityOffset(item));

      subtotalQty += totalQty;
      subtotalCost += totalCost;
      subtotalW1 += split.w1_qty; subtotalW1Cost += split.w1_cost;
      subtotalW2 += split.w2_qty; subtotalW2Cost += split.w2_cost;
      subtotalW3 += split.w3_qty; subtotalW3Cost += split.w3_cost;
      subtotalW4 += split.w4_qty; subtotalW4Cost += split.w4_cost;

      const rowValues = [
        sanitizeForSpreadsheet(catLabel),
        sanitizeForSpreadsheet(item.part_number),
        sanitizeForSpreadsheet(item.description),
        stockPrice,
        exchangePrice
      ];

      sites.forEach(s => {
        const q = item.site_quantities?.[s.id] ?? item.site_quantities?.[s.code] ?? 0;
        subtotalSites[s.id] = (subtotalSites[s.id] || 0) + q;
        rowValues.push(q);
      });

      rowValues.push(
        totalQty,
        totalCost,
        split.w1_qty,
        split.w1_cost,
        split.w2_qty,
        split.w2_cost,
        split.w3_qty,
        split.w3_cost,
        split.w4_qty,
        split.w4_cost,
        totalQty > 0 ? 'ORDER REQUIRED' : 'NO NEED TO ORDER'
      );

      const dRow = worksheet.addRow(rowValues);
      dRow.height = 20;

      const isOrderRequired = totalQty > 0;

      dRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
        cell.font = { name: 'Arial', size: 9 };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
        };

        if (cNum === 1) {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: catText } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: catColor } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        } else if (cNum === 2) {
          cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        } else if (cNum === 3) {
          cell.alignment = { horizontal: 'left', vertical: 'middle' };
        } else if (cNum === 4 || cNum === 5) {
          cell.numFmt = '$#,##0.00';
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
        } else if (cNum > 5 && cNum <= 5 + sites.length) {
          const val = Number(cell.value) || 0;
          if (val > 0) {
            cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF15803D' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
          } else {
            cell.font = { name: 'Arial', size: 9, color: { argb: 'FF94A3B8' } };
          }
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        } else if (cNum === 5 + sites.length + 1) {
          cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0369A1' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        } else if (cNum === 5 + sites.length + 2) {
          cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0F172A' } };
          cell.numFmt = '$#,##0.00';
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
        } else if (cNum >= 5 + sites.length + 3 && cNum <= 5 + sites.length + 10) {
          const isQty = (cNum - (5 + sites.length + 3)) % 2 === 0;
          if (isQty) {
            cell.alignment = { horizontal: 'center', vertical: 'middle' };
          } else {
            cell.numFmt = '$#,##0.00';
            cell.alignment = { horizontal: 'right', vertical: 'middle' };
          }
        } else if (cNum === lastColNum) {
          if (isOrderRequired) {
            cell.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF15803D' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
          } else {
            cell.font = { name: 'Arial', size: 8, bold: true, color: { argb: 'FF64748B' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
          }
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        }
      });
    });

    const subtotalValues = [
      catLabel,
      'SUB-TOTAL',
      `${items.length} Parts Sub-Total`,
      '',
      ''
    ];
    sites.forEach(s => {
      subtotalValues.push(subtotalSites[s.id] || 0);
    });
    subtotalValues.push(
      subtotalQty,
      subtotalCost,
      subtotalW1,
      subtotalW1Cost,
      subtotalW2,
      subtotalW2Cost,
      subtotalW3,
      subtotalW3Cost,
      subtotalW4,
      subtotalW4Cost,
      ''
    );

    const subRow = worksheet.addRow(subtotalValues);
    subRow.height = 22;
    subRow.eachCell((cell, cNum) => {
      cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: catText } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: catColor } };
      cell.border = {
        top: { style: 'medium', color: { argb: 'FF94A3B8' } },
        bottom: { style: 'medium', color: { argb: 'FF94A3B8' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
      };

      if (cNum === 4 || cNum === 5 || cNum === 5 + sites.length + 2 || cNum === 5 + sites.length + 4 || cNum === 5 + sites.length + 6 || cNum === 5 + sites.length + 8 || cNum === 5 + sites.length + 10) {
        cell.numFmt = '$#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    });

    return {
      qty: subtotalQty,
      cost: subtotalCost,
      w1: subtotalW1, w1Cost: subtotalW1Cost,
      w2: subtotalW2, w2Cost: subtotalW2Cost,
      w3: subtotalW3, w3Cost: subtotalW3Cost,
      w4: subtotalW4, w4Cost: subtotalW4Cost,
      sites: subtotalSites
    };
  };

  const categorySummaries = categoryGroups.map(grp => {
    return addCategorySection(grp.items, grp.label, grp.color, grp.text);
  });

  // 5. Grand Total Rows
  const grandUnits = [
    'TOTAL',
    'PARTS',
    'TOTAL PARTS PER SITE',
    '',
    ''
  ];
  sites.forEach(s => {
    const siteSum = categorySummaries.reduce((sum, cs) => sum + (cs.sites[s.id] || 0), 0);
    grandUnits.push(siteSum);
  });
  grandUnits.push(
    totalPartsAll,
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w1, 0),
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w2, 0),
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w3, 0),
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w4, 0),
    '',
    'TOTAL PLAN'
  );

  const gUnitsRow = worksheet.addRow(grandUnits);
  gUnitsRow.height = 24;
  gUnitsRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF38BDF8' } },
      bottom: { style: 'thin', color: { argb: 'FF334155' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };
  });

  const grandCosts = [
    'COST',
    'VALUATION',
    'TOTAL COST BREAKDOWN',
    '',
    ''
  ];
  sites.forEach(s => {
    let siteCost = 0;
    effectiveAllocations.forEach(item => {
      const p = resolveStockPrice(item);
      const q = item.site_quantities?.[s.id] ?? item.site_quantities?.[s.code] ?? 0;
      siteCost += q * p;
    });
    grandCosts.push(siteCost);
  });
  grandCosts.push(
    '',
    totalValueAll,
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w1Cost, 0),
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w2Cost, 0),
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w3Cost, 0),
    '',
    categorySummaries.reduce((sum, cs) => sum + cs.w4Cost, 0),
    ''
  );

  const gCostRow = worksheet.addRow(grandCosts);
  gCostRow.height = 24;
  gCostRow.eachCell((cell, cNum) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF38BDF8' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'double', color: { argb: 'FF38BDF8' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };

    if ((cNum > 5 && cNum <= 5 + sites.length) || cNum === 5 + sites.length + 2 || cNum === 5 + sites.length + 4 || cNum === 5 + sites.length + 6 || cNum === 5 + sites.length + 8 || cNum === 5 + sites.length + 10) {
      cell.numFmt = '$#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
  });

  worksheet.getColumn(1).width = 12;
  worksheet.getColumn(2).width = 15;
  worksheet.getColumn(3).width = 30;
  worksheet.getColumn(4).width = 13;
  worksheet.getColumn(5).width = 13;
  sites.forEach((s, idx) => {
    worksheet.getColumn(6 + idx).width = 9;
  });
  const offset = 6 + sites.length;
  worksheet.getColumn(offset).width = 12;
  worksheet.getColumn(offset + 1).width = 16;
  worksheet.getColumn(offset + 2).width = 9;
  worksheet.getColumn(offset + 3).width = 13;
  worksheet.getColumn(offset + 4).width = 9;
  worksheet.getColumn(offset + 5).width = 13;
  worksheet.getColumn(offset + 6).width = 9;
  worksheet.getColumn(offset + 7).width = 13;
  worksheet.getColumn(offset + 8).width = 9;
  worksheet.getColumn(offset + 9).width = 13;
  worksheet.getColumn(offset + 10).width = 18;

  // Add Weekly Worksheets (Week 1, Week 2, Week 3, Week 4) matching Google Sheets multi-tab structure
  for (let w = 1; w <= 4; w++) {
    const wSheet = workbook.addWorksheet(`Week ${w}`, {
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 },
      views: [{ state: 'frozen', xSplit: 6, ySplit: 3 }]
    });

    const wLastColNum = 6 + sites.length;
    const wLastColLetter = getExcelColLetter(wLastColNum);

    // 1. Title Banner
    wSheet.mergeCells(`A1:${wLastColLetter}1`);
    const wTitle = wSheet.getCell('A1');
    wTitle.value = `MOBILE CARE SERVICES PHILS. INC. — Week ${w} Allocation Matrix (${period})`;
    wTitle.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
    wTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    wTitle.alignment = { horizontal: 'center', vertical: 'middle' };
    wSheet.getRow(1).height = 28;

    // 2. Subtitle Banner
    wSheet.mergeCells(`A2:${wLastColLetter}2`);
    const wSub = wSheet.getCell('A2');
    wSub.value = `Week ${w} Proportional Branch Allocations across ${sites.length} Service Centers`;
    wSub.font = { name: 'Arial', size: 9.5, italic: true, color: { argb: 'FF94A3B8' } };
    wSub.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    wSub.alignment = { horizontal: 'center', vertical: 'middle' };
    wSheet.getRow(2).height = 18;

    // 3. Header Row (Matching Google Sheets: Product Category, Forecasted Quantity, Stocking Price, Exchange Price, P/N, Part Description, Branches)
    const wHeaders = [
      'Product Category',
      'Forecasted Quantity',
      'Stocking Price',
      'Exchange Price',
      'P/N',
      'Part Description',
      ...sites.map(s => s.code)
    ];

    const wHeadRow = wSheet.addRow(wHeaders);
    wHeadRow.height = 26;
    wHeadRow.eachCell((cell, cIdx) => {
      cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cIdx <= 6 ? 'FF0F172A' : 'FF1E293B' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF334155' } },
        bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
        left: { style: 'thin', color: { argb: 'FF334155' } },
        right: { style: 'thin', color: { argb: 'FF334155' } }
      };
    });

    const addWeeklyCategorySection = (items, catLabel) => {
      let subtotalWQty = 0;
      const subtotalWSites = {};

      items.forEach((item, rIdx) => {
        const stockPrice = resolveStockPrice(item);
        const exchPrice = item.exchange_price || (stockPrice * 0.84);
        const offset = getRowParityOffset(item);
        const split = (item.w1_qty !== undefined && item.w1_cost !== undefined)
          ? { w1_qty: item.w1_qty, w2_qty: item.w2_qty, w3_qty: item.w3_qty, w4_qty: item.w4_qty, w1_cost: item.w1_cost, w2_cost: item.w2_cost, w3_cost: item.w3_cost, w4_cost: item.w4_cost }
          : calculateWeeklySplit(item.total_allocated_qty, (item.total_allocated_qty || 0) * stockPrice, rIdx + offset);
        const rowWQty = split[`w${w}_qty`] || 0;
        subtotalWQty += rowWQty;

        const rowValues = [
          sanitizeForSpreadsheet(catLabel),
          rowWQty,
          stockPrice,
          exchPrice,
          sanitizeForSpreadsheet(item.part_number),
          sanitizeForSpreadsheet(item.description)
        ];

        const itemWeekly = item.weekly_site_quantities || calculateWeeklySiteAllocations(item, sites, rIdx + offset);
        sites.forEach(s => {
          const bWQty = itemWeekly[w]?.[s.id] ?? itemWeekly[w]?.[s.code] ?? 0;
          subtotalWSites[s.id] = (subtotalWSites[s.id] || 0) + bWQty;
          rowValues.push(bWQty);
        });

        const dRow = wSheet.addRow(rowValues);
        dRow.height = 20;
        const isZeroRow = rowWQty === 0;
        const rowBgArgb = isZeroRow ? 'FFFEF2F2' : 'FFFFFFFF';

        dRow.eachCell({ includeEmpty: true }, (cell, cIdx) => {
          cell.font = { name: 'Arial', size: 9, color: { argb: isZeroRow ? 'FF991B1B' : 'FF0F172A' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBgArgb } };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
          };

          if (cIdx === 3 || cIdx === 4) {
            cell.numFmt = '$#,##0.00';
            cell.alignment = { horizontal: 'right', vertical: 'middle' };
          } else if (cIdx === 1 || cIdx === 2 || cIdx === 5 || cIdx > 6) {
            cell.alignment = { horizontal: 'center', vertical: 'middle' };
            if (cIdx > 6 && cell.value > 0) {
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
              cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF15803D' } };
            }
          } else {
            cell.alignment = { horizontal: 'left', vertical: 'middle' };
          }
        });
      });

      // Category Subtotal Row (Matching Google Sheets Row 26 black banner)
      const subRowValues = [
        catLabel,
        subtotalWQty,
        '',
        '',
        'SUB-TOTAL',
        `${items.length} Parts Sub-Total`
      ];
      sites.forEach(s => {
        subRowValues.push(subtotalWSites[s.id] || 0);
      });

      const sRow = wSheet.addRow(subRowValues);
      sRow.height = 22;
      sRow.eachCell((cell) => {
        cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      });

      return { qty: subtotalWQty, sites: subtotalWSites };
    };

    const weeklySummaries = categoryGroups.map(grp => {
      return addWeeklyCategorySection(grp.items, grp.label);
    });

    // Grand Total Row
    const grandWRowValues = [
      'TOTAL',
      weeklySummaries.reduce((sum, ws) => sum + ws.qty, 0),
      '',
      '',
      'GRAND TOTAL',
      `Week ${w} Total`
    ];
    sites.forEach(s => {
      grandWRowValues.push(weeklySummaries.reduce((sum, ws) => sum + (ws.sites[s.id] || 0), 0));
    });

    const gRow = wSheet.addRow(grandWRowValues);
    gRow.height = 24;
    gRow.eachCell((cell) => {
      cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF38BDF8' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = {
        top: { style: 'medium', color: { argb: 'FF38BDF8' } },
        bottom: { style: 'double', color: { argb: 'FF38BDF8' } }
      };
    });

    wSheet.getColumn(1).width = 14;
    wSheet.getColumn(2).width = 16;
    wSheet.getColumn(3).width = 13;
    wSheet.getColumn(4).width = 13;
    wSheet.getColumn(5).width = 15;
    wSheet.getColumn(6).width = 30;
    sites.forEach((s, idx) => {
      wSheet.getColumn(7 + idx).width = 9;
    });
  }

  if (options?.skipWriteBuffer) {
    return { workbook, buffer: null };
  }

  const buffer = await workbook.xlsx.writeBuffer();
  if (typeof document !== 'undefined' && options?.saveFile !== false) {
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Master_Allocation_${period.replace(/\s+/g, '_')}.xlsx`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
  return { workbook, buffer };
}

export async function exportForecastToExcel(forecastItems, period = 'September 2026', options = {}) {
  const workbook = options?.workbook || new ExcelJS.Workbook();
  if (!options?.workbook) {
    workbook.creator = 'Mobile Care Services Phils. Inc.';
    workbook.lastModifiedBy = 'MDC DC System 2';
    workbook.created = new Date();
  }

  const safeForecastSheetName = `${period} Forecast`.replace(/[\\/*?:[\]]/g, '').slice(0, 31) || 'Demand Forecast';
  const worksheet = workbook.addWorksheet(safeForecastSheetName, {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let maxHistoryLength = 0;
  forecastItems.forEach(item => {
    if (Array.isArray(item.ytd_monthly_counts)) {
      maxHistoryLength = Math.max(maxHistoryLength, item.ytd_monthly_counts.length);
    }
  });
  if (maxHistoryLength === 0) maxHistoryLength = 8;
  const months = MONTH_NAMES.slice(0, maxHistoryLength);

  function getColLetter(colIndex) {
    let temp, letter = '';
    while (colIndex > 0) {
      temp = (colIndex - 1) % 26;
      letter = String.fromCharCode(temp + 65) + letter;
      colIndex = Math.floor((colIndex - temp - 1) / 26);
    }
    return letter;
  }

  const lastColLetter = getColLetter(3 + months.length + 3);

  // Title Banner
  worksheet.mergeCells(`A1:${lastColLetter}1`);
  const tCell = worksheet.getCell('A1');
  tCell.value = `MOBILE CARE SERVICES PHILS. INC. — Demand Forecasting Engine (${period})`;
  tCell.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell.alignment = { horizontal: 'center', vertical: 'middle' };
  worksheet.getRow(1).height = 28;

  // Header Row
  const headers = [
    'Commodity',
    'Part Number',
    'Description',
    ...months.map(m => `${m} 2026`),
    'Computed Forecast',
    'Admin Override',
    'Final Recommended Order'
  ];

  const headerRow = worksheet.addRow(headers);
  headerRow.height = 26;
  headerRow.eachCell((cell, colNum) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colNum > 3 + months.length ? 'FF0284C7' : 'FF1E293B' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };
  });

  // Data Rows
  forecastItems.forEach((item, rIdx) => {
    const isEven = rIdx % 2 === 0;
    const rowBg = isEven ? 'FFFFFFFF' : 'FFF8FAFC';
    const isDisplay = item.category_id === 'cat-display' || item.description?.toLowerCase().includes('display');
    const commodity = isDisplay ? 'DISPLAY' : 'BATTERY';

    const historyCounts = item.ytd_monthly_counts || [];
    const monthlySlice = months.map((_, mIdx) => historyCounts[mIdx] || 0);
    const computedVal = item.computed_forecast !== undefined ? item.computed_forecast : calculateLinearRegressionForecast(monthlySlice, monthlySlice.length + 1);

    const rowData = [
      sanitizeForSpreadsheet(commodity),
      sanitizeForSpreadsheet(item.part_number),
      sanitizeForSpreadsheet(item.description),
      ...monthlySlice,
      computedVal,
      item.admin_override !== null && item.admin_override !== undefined ? item.admin_override : '',
      item.final_forecast || computedVal
    ];

    const row = worksheet.addRow(rowData);
    row.height = 20;

    row.eachCell((cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBg } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };

      if (cNum === 1 || cNum === 2) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.font = { name: 'Arial', size: 9, bold: true };
      } else if (cNum === 3) {
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      } else if (cNum > 3 && cNum <= 3 + months.length) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 3 + months.length + 1) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0284C7' } };
      } else if (cNum === 3 + months.length + 2) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 3 + months.length + 3) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF15803D' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDF4' } };
      }
    });
  });

  worksheet.getColumn(1).width = 14;
  worksheet.getColumn(2).width = 16;
  worksheet.getColumn(3).width = 32;
  months.forEach((_, idx) => {
    worksheet.getColumn(4 + idx).width = 11;
  });
  const fOffset = 4 + months.length;
  worksheet.getColumn(fOffset).width = 18;
  worksheet.getColumn(fOffset + 1).width = 16;
  worksheet.getColumn(fOffset + 2).width = 24;

  if (options?.skipWriteBuffer) {
    return { workbook, buffer: null };
  }

  const buffer = await workbook.xlsx.writeBuffer();
  if (typeof document !== 'undefined' && options?.saveFile !== false) {
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Demand_Forecast_${period.replace(/\s+/g, '_')}.xlsx`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
  return { workbook, buffer };
}

/**
 * Exports BOTH Demand Forecasting and Master Allocation (+ Week 1–4 batches)
 * into a single unified multi-sheet XLSX workbook.
 */
export async function exportCombinedForecastAndAllocationToExcel(
  forecastItems = [],
  allocations = [],
  sites = [],
  period = 'January 2027',
  options = {}
) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Mobile Care Services Phils. Inc.';
  workbook.lastModifiedBy = 'MDC DC System 2';
  workbook.created = new Date();
  workbook.modified = new Date();

  const cleanForecasts = Array.isArray(forecastItems) ? forecastItems : [];
  const cleanAllocations = Array.isArray(allocations) ? allocations : [];
  const activeServiceSites = (Array.isArray(sites) ? sites : []).filter(s =>
    s &&
    s.is_active !== false &&
    !s.is_dc &&
    String(s.code || '').trim().toUpperCase() !== 'DC-MDC' &&
    !String(s.name || '').toLowerCase().includes('distribution center')
  );

  if (cleanForecasts.length > 0) {
    await exportForecastToExcel(cleanForecasts, period, {
      workbook,
      saveFile: false,
      skipWriteBuffer: true
    });
  }

  if (cleanAllocations.length > 0) {
    await exportAllocationToExcel(cleanAllocations, activeServiceSites, period, {
      workbook,
      saveFile: false,
      skipWriteBuffer: true
    });
  }

  const sheetNames = workbook.worksheets.map(ws => ws.name);
  const fileName = `Forecast_and_Allocation_${String(period || 'Report').replace(/\s+/g, '_')}.xlsx`;
  const buffer = await workbook.xlsx.writeBuffer();

  if (typeof document !== 'undefined' && options?.saveFile !== false) {
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  return { workbook, buffer, fileName, sheetNames };
}

export function downloadSampleGsxFixablyCsv() {
  const sampleRecords = [
    {
      'Repair Number': 'RPR-2026-00101',
      'Closed Date': '2026-08-01',
      'Site Name': 'MOBILECARE - APP BONIFACIO HIGH STREET',
      'Part Number': '661-21991',
      'Part Description': 'Battery, iPhone 13',
      'Quantity': 1,
      'Serial Number': 'F8Y6276C0DF18FKBQ',
      'Order ID': 'GSX-ORD-99101'
    }
  ];

  const ws = XLSX.utils.json_to_sheet(sampleRecords);
  const csvContent = XLSX.utils.sheet_to_csv(ws);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', 'Fixably_GSX_Raw_Usage_Template.csv');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/**
 * Download a sample XLSX or CSV template specifically for Receive Scan-In parts intake
 */
export function downloadScanInTemplate(format = 'xlsx') {
  const noteText = 'Please input only the Part Number and Serial Number of the specific part.';
  
  const sampleAoa = [
    [noteText, ''],
    ['Part Number', 'Serial Number'],
    ['661-21991', 'F8Y6304C9QV18FKBQ'],
    ['661-21988', 'GVH54810YM8PR5PAD'],
    ['661-39373', 'F8Y6234C9AR231LB3'],
    ['661-30401', 'GH371284920000MUZ'],
    ['661-22294', 'F8Y6285C30S13XCBB']
  ];

  const ws = XLSX.utils.aoa_to_sheet(sampleAoa);
  // Merge A1:B1 for the instructional note
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];
  // Column widths
  ws['!cols'] = [
    { wch: 20 }, // Part Number
    { wch: 28 }  // Serial Number
  ];

  if (format === 'csv') {
    const csvContent = [
      `"${noteText}",`,
      'Part Number,Serial Number',
      '661-21991,F8Y6304C9QV18FKBQ',
      '661-21988,GVH54810YM8PR5PAD',
      '661-39373,F8Y6234C9AR231LB3',
      '661-30401,GH371284920000MUZ',
      '661-22294,F8Y6285C30S13XCBB'
    ].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'MDC_Receive_Parts_Import_Template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } else {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Parts Intake');
    XLSX.writeFile(wb, 'MDC_Receive_Parts_Import_Template.xlsx');
  }
}

/**
 * Safely parse date from Excel serial numbers or standard date strings into YYYY-MM-DD
 */
export function parseExcelDateCell(val) {
  if (!val) return null;
  if (typeof val === 'number' && val > 30000 && val < 65000) {
    try {
      const d = XLSX.SSF.parse_date_code(val);
      if (d && d.y) {
        return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
      }
    } catch (e) {}
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.substring(0, 10);
  return s;
}

/**
 * Detects whether a workbook follows the multi-branch inventory workbook structure
 * (Contains branch sheets with Stock on Hand, Used Parts, For Outtake, Transferred Parts, etc.)
 */
export function isMultiBranchInventoryWorkbook(workbook) {
  if (!workbook || !workbook.SheetNames || workbook.SheetNames.length === 0) return false;
  const names = workbook.SheetNames;
  const knownSheets = ['KGB Serial Lists', 'STOCKS', 'products', 'Search Bar'];
  const matches = knownSheets.filter(k => names.includes(k));
  if (matches.length >= 2) return true;

  for (const sName of names) {
    const ws = workbook.Sheets[sName];
    if (!ws) continue;
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    if (rows.length < 2) continue;
    const r0 = (rows[0] || []).join(' ').toLowerCase();
    const r1 = (rows[1] || []).join(' ').toLowerCase();
    if (
      (r0.includes('stock on hand') || r0.includes('stocks on hand')) &&
      (r0.includes('used part') || r1.includes('date used') || r0.includes('outtake') || r0.includes('transferred') || r0.includes('site stock'))
    ) {
      return true;
    }
  }
  return false;
}
export const isSiteStockMonitoringWorkbook = isMultiBranchInventoryWorkbook;

/**
 * Resolves a branch sheet name or site code to the system site object from seedData / context.
 * Gracefully handles naming discrepancies (e.g., 'ASP LIMA' -> 'ASP LIM', 'APP ILO' -> 'ASP ILO').
 */
export function resolveSiteFromSheetOrCode(sheetNameOrCode, sites = []) {
  if (!sheetNameOrCode) return null;
  const raw = String(sheetNameOrCode).trim();
  const clean = raw.toUpperCase().replace(/\s+/g, ' ');
  const norm = clean.replace(/[^A-Z0-9]/g, '');

  // Prefer an exact configured site code. APP ILO and ASP ILO are separate
  // branches; applying the legacy APPILO alias first merges their inventory.
  let match = sites.find(s => s.code?.toUpperCase() === clean);
  if (match) return match;

  // Alias maps for known sheet names in multi-branch workbooks
  if (norm === 'ASPLIMA' || norm === 'LIMA') {
    const lim = sites.find(s => s.code === 'ASP LIM');
    if (lim) return lim;
  }
  if (norm === 'APPILO' || norm === 'ASPILO' || norm === 'ILOILO') {
    const ilo = sites.find(s => s.code === 'ASP ILO');
    if (ilo) return ilo;
  }
  if (norm === 'ASPGL5' || norm === 'ASPGLS' || norm === 'GL5' || norm === 'GLS') {
    const gl5 = sites.find(s => s.code === 'ASP GL5' || s.code === 'ASP GLS');
    if (gl5) return gl5;
  }
  if (norm === 'ASPCOT' || norm === 'COT' || norm === 'CBO' || norm === 'COTABATO') {
    const cot = sites.find(s => s.code === 'ASP COT');
    if (cot) return cot;
  }

  // Exact match on site code
  match = sites.find(s => s.code?.toUpperCase() === clean);
  if (match) return match;

  // Normalized alphanumeric code match
  match = sites.find(s => s.code?.replace(/[^A-Z0-9]/g, '').toUpperCase() === norm);
  if (match) return match;

  // Match by site name
  match = sites.find(s => s.name?.toUpperCase().includes(clean));
  if (match) return match;

  return null;
}

/**
 * Extracts raw unit items from a single multi-branch workbook sheet
 */
export function extractRowsFromBranchSheet(ws, sheetName, siteObj = null) {
  if (!ws) return [];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  if (!rows || rows.length < 2) return [];

  const r0 = rows[0] || [];
  const r1 = rows[1] || [];

  let onHandStart = -1, usedStart = -1, outtakeStart = -1, transferredStart = -1, summaryStart = -1;

  for (let c = 0; c < Math.max(r0.length, r1.length); c++) {
    const v0 = String(r0[c] || '').trim().toLowerCase();
    const v1 = String(r1[c] || '').trim().toLowerCase();
    if (v0.includes('stock on hand') || v0.includes('stocks on hand')) {
      onHandStart = c;
    } else if (v0.includes('used part') || v1.includes('date used')) {
      if (usedStart === -1) usedStart = c;
    } else if (v0.includes('outtake') || (v1.includes('p/n') && c >= 12 && c <= 18 && outtakeStart === -1)) {
      if (v0.includes('outtake')) outtakeStart = c;
    } else if (v0.includes('transferred') || v1.includes('date transferred')) {
      if (transferredStart === -1) transferredStart = c;
    } else if (v0.includes('site stock') || (v1.includes('serialized count') && c >= 20)) {
      if (summaryStart === -1) summaryStart = c;
    }
  }

  if (onHandStart === -1) onHandStart = 0;
  if (usedStart === -1) usedStart = 8;
  if (outtakeStart === -1) outtakeStart = 14;
  if (transferredStart === -1) transferredStart = 19;
  if (summaryStart === -1) summaryStart = 25;

  const onHandEnd = usedStart;
  const usedEnd = outtakeStart;
  const outtakeEnd = transferredStart;
  const transferredEnd = summaryStart;

  const resolvedSiteId = siteObj?.id || null;
  const resolvedSiteCode = siteObj?.code || sheetName;
  const resolvedSiteName = siteObj?.name || sheetName;

  const sheetItems = [];
  const siteStockSummary = new Map();

  for (let r = 2; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0) continue;

    const summaryPartNumber = String(row[summaryStart + 1] || '').trim().toUpperCase();
    const summaryQuantity = Number(row[summaryStart + 3]);
    if (summaryPartNumber && Number.isFinite(summaryQuantity) && summaryQuantity > 0) {
      siteStockSummary.set(summaryPartNumber, {
        partNumber: summaryPartNumber,
        description: String(row[summaryStart + 2] || '').trim(),
        quantity: (siteStockSummary.get(summaryPartNumber)?.quantity || 0) + summaryQuantity,
        siteId: resolvedSiteId,
        siteCode: resolvedSiteCode,
        siteName: resolvedSiteName
      });
    }

    // 1. Stock on Hand
    const ohCells = row.slice(onHandStart, onHandEnd);
    let ohPn = '', ohDesc = '', ohSerial = '', ohDate = '', ohRemarks = '';
    ohCells.forEach(c => {
      const s = String(c || '').trim();
      if (!s) return;
      if (/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && !ohPn) ohPn = s.toUpperCase();
      else if (/^[A-Z0-9]{10,20}$/i.test(s) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && isNaN(Number(s)) && !ohSerial) ohSerial = s.toUpperCase();
      else if (typeof c === 'number' && c > 30000 && c < 65000 && !ohDate) ohDate = parseExcelDateCell(c);
      else if (/display|battery|kit|top case|enclosure/i.test(s) && !ohDesc) ohDesc = s;
      else if (!ohRemarks && isNaN(Number(s)) && !s.includes(sheetName)) ohRemarks = s;
    });
    if (ohPn && ohSerial) {
      sheetItems.push({
        partNumber: ohPn,
        description: ohDesc,
        serialNumber: ohSerial,
        dateReceived: ohDate,
        remarks: ohRemarks || 'On-hand',
        notes: ohRemarks || 'On-hand',
        lifecycle_status: 'in_stock',
        rowNumber: r + 1,
        sheetName,
        current_site_id: resolvedSiteId,
        site_code: resolvedSiteCode,
        site_name: resolvedSiteName
      });
    }

    // 2. Used Parts
    const uCells = row.slice(usedStart, usedEnd);
    let uPn = '', uDesc = '', uSerial = '', uDate = '', uRemarks = '';
    uCells.forEach(c => {
      const s = String(c || '').trim();
      if (!s) return;
      if (/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && !uPn) uPn = s.toUpperCase();
      else if (/^[A-Z0-9]{10,20}$/i.test(s) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && isNaN(Number(s)) && !uSerial) uSerial = s.toUpperCase();
      else if (typeof c === 'number' && c > 30000 && c < 65000 && !uDate) uDate = parseExcelDateCell(c);
      else if (/display|battery|kit|top case/i.test(s) && !uDesc) uDesc = s;
      else if (s && !uRemarks) uRemarks = s;
    });
    if (uPn && uSerial) {
      const ocMatch = uRemarks.match(/\b(?:OC#?\s*|#\s*)?(\d{7,10})\b/i);
      sheetItems.push({
        partNumber: uPn,
        description: uDesc,
        serialNumber: uSerial,
        dateUsed: uDate,
        workOrderNumber: ocMatch ? ocMatch[1] : (/^\d{7,10}$/.test(uRemarks) ? uRemarks : null),
        remarks: uRemarks,
        notes: uRemarks ? `Used in Repair (${uRemarks})` : 'Used in Repair',
        usage_notes: uRemarks,
        lifecycle_status: 'used',
        rowNumber: r + 1,
        sheetName,
        current_site_id: resolvedSiteId,
        site_code: resolvedSiteCode,
        site_name: resolvedSiteName
      });
    }

    // 3. For Outtake
    const otCells = row.slice(outtakeStart, outtakeEnd);
    let otPn = '', otDesc = '', otSerial = '', otRemarks = '';
    otCells.forEach(c => {
      const s = String(c || '').trim();
      if (!s) return;
      if (/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && !otPn) otPn = s.toUpperCase();
      else if (/^[A-Z0-9]{10,20}$/i.test(s) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && isNaN(Number(s)) && !otSerial) otSerial = s.toUpperCase();
      else if (/display|battery|kit/i.test(s) && !otDesc) otDesc = s;
      else if (s && !otRemarks) otRemarks = s;
    });
    if (otPn && otSerial) {
      sheetItems.push({
        partNumber: otPn,
        description: otDesc,
        serialNumber: otSerial,
        remarks: otRemarks,
        notes: otRemarks ? `Outtake: ${otRemarks}` : 'For Outtake',
        outtake_reason: otRemarks,
        lifecycle_status: 'outtake',
        rowNumber: r + 1,
        sheetName,
        current_site_id: resolvedSiteId,
        site_code: resolvedSiteCode,
        site_name: resolvedSiteName
      });
    }

    // 4. Transferred Parts
    const trCells = row.slice(transferredStart, transferredEnd);
    let trPn = '', trDesc = '', trSerial = '', trDate = '', trRemarks = '';
    trCells.forEach(c => {
      const s = String(c || '').trim();
      if (!s) return;
      if (/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && !trPn) trPn = s.toUpperCase();
      else if (/^[A-Z0-9]{10,20}$/i.test(s) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(s) && isNaN(Number(s)) && !trSerial) trSerial = s.toUpperCase();
      else if (typeof c === 'number' && c > 30000 && c < 65000 && !trDate) trDate = parseExcelDateCell(c);
      else if (/display|battery|kit/i.test(s) && !trDesc) trDesc = s;
      else if (s && !trRemarks) trRemarks = s;
    });
    if (trPn && trSerial) {
      const tsMatch = trRemarks.match(/\b(TS\d+)\b/i);
      const toSiteMatch = trRemarks.match(/(?:TO|to)\s+([A-Za-z0-9\s]+)/i);
      sheetItems.push({
        partNumber: trPn,
        description: trDesc,
        serialNumber: trSerial,
        dateTransferred: trDate,
        transferSlipNumber: tsMatch ? tsMatch[1] : null,
        targetSiteCode: toSiteMatch ? toSiteMatch[1].trim() : null,
        remarks: trRemarks,
        notes: trRemarks ? `Transferred: ${trRemarks}` : 'Transferred Part',
        lifecycle_status: 'transferred',
        rowNumber: r + 1,
        sheetName,
        current_site_id: resolvedSiteId,
        site_code: resolvedSiteCode,
        site_name: resolvedSiteName
      });
    }
  }

  // Preserve aggregate Site Stock quantities that have no serialized lifecycle row.
  // The source workbook can contain legacy/non-serialized stock in this section.
  sheetItems.siteStockSummary = Array.from(siteStockSummary.values());

  return sheetItems;
}

function reconcileSheetStockItems(sheetItems, existingParts = []) {
  const summaryRows = sheetItems?.siteStockSummary || [];
  if (summaryRows.length === 0) return sheetItems;

  const expectedCounts = new Map();
  summaryRows.forEach(summary => {
    const canonicalPart = resolvePartInfo(summary.partNumber, existingParts)?.part_number || summary.partNumber;
    expectedCounts.set(canonicalPart, (expectedCounts.get(canonicalPart) || 0) + summary.quantity);
  });

  const currentCounts = new Map();
  const reconciledItems = sheetItems.filter(item => {
    if (item.lifecycle_status !== 'in_stock') return true;
    // Do not deduplicate by serial here: the workbook may contain the same
    // serial in multiple lifecycle sections, and those rows must remain
    // available to the import summary.
    const canonicalPart = resolvePartInfo(item.partNumber, existingParts)?.part_number || item.partNumber;
    const expectedCount = expectedCounts.get(canonicalPart) || 0;
    const retainedCount = currentCounts.get(canonicalPart) || 0;
    if (!expectedCount || retainedCount >= expectedCount) return false;
    currentCounts.set(canonicalPart, retainedCount + 1);
    return true;
  });

  const summaryOnlyItems = [];
  summaryRows.forEach(summary => {
    const canonicalPart = resolvePartInfo(summary.partNumber, existingParts)?.part_number || summary.partNumber;
    const deficit = Math.max(0, summary.quantity - (currentCounts.get(canonicalPart) || 0));
    for (let index = 0; index < deficit; index += 1) {
      const summarySite = String(summary.siteCode || summary.siteName || 'SITE')
        .replace(/[^A-Z0-9]/gi, '')
        .toUpperCase();
      const summarySerial = `SUMMARY${summarySite}${canonicalPart.replace(/[^A-Z0-9]/gi, '')}${summaryOnlyItems.length + 1}`.toUpperCase();
      summaryOnlyItems.push({
        partNumber: canonicalPart,
        description: summary.description || `Legacy summary stock (${canonicalPart})`,
        serialNumber: summarySerial,
        lifecycle_status: 'in_stock',
        summary_only: true,
        status: 'NEW_PART',
        statusMessage: 'Imported from Site Stock summary; serial number not provided',
        sheetName: summary.siteCode,
        current_site_id: summary.siteId,
        site_code: summary.siteCode,
        site_name: summary.siteName
      });
    }
  });

  reconciledItems.push(...summaryOnlyItems);
  reconciledItems.siteStockSummary = summaryRows;
  return reconciledItems;
}

/**
 * Parses a multi-branch inventory workbook and extracts parts across:
 * 1. Stock on hand (in_stock)
 * 2. Used Parts (used)
 * 3. For Outtake (outtake)
 * 4. Transferred Parts (transferred)
 *
 * Supports single-sheet branch imports as well as network-wide consolidated parsing across all 27 branch sheets.
 */
export function parseMultiBranchInventoryWorkbook(workbook, {
  file = null,
  existingParts = [],
  existingUnits = [],
  _purchaseOrders = [],
  targetSiteId = 'site-dc',
  targetSiteCode = 'DC-MDC',
  specificSheetName = null,
  parseAllSheets = false,
  sites = []
} = {}) {
  const availableBranchSheets = workbook.SheetNames.filter(s =>
    !['STOCKS', 'products', 'Search Bar', 'Sheet17', 'KGB Serial Lists'].includes(s)
  );

  const shouldParseAll = parseAllSheets || specificSheetName === 'ALL_SHEETS' || targetSiteId === 'ALL';

  let rawExtractedItems = [];
  const siteStockSummary = new Map();
  let activeSheetName = specificSheetName;

  if (shouldParseAll) {
    activeSheetName = 'ALL_SHEETS';
    availableBranchSheets.forEach(sName => {
      const ws = workbook.Sheets[sName];
      if (!ws) return;
      const siteObj = resolveSiteFromSheetOrCode(sName, sites);
      const itemsFromSheet = extractRowsFromBranchSheet(ws, sName, siteObj);
      rawExtractedItems.push(...reconcileSheetStockItems(itemsFromSheet, existingParts));
      (itemsFromSheet.siteStockSummary || []).forEach(summary => {
        const existing = siteStockSummary.get(summary.partNumber);
        siteStockSummary.set(summary.partNumber, {
          ...summary,
          quantity: (existing?.quantity || 0) + summary.quantity
        });
      });
    });
  } else {
    const normTarget = String(targetSiteCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (!activeSheetName && normTarget && normTarget !== 'DCMDC' && normTarget !== 'DC' && normTarget !== 'SITEDC' && normTarget !== 'ALL') {
      activeSheetName = workbook.SheetNames.find(s => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase() === normTarget);
    }
    if (!activeSheetName) {
      activeSheetName = availableBranchSheets[0] || workbook.SheetNames[0];
    }

    const ws = workbook.Sheets[activeSheetName];
    if (!ws) {
      return { success: false, error: `Sheet "${activeSheetName}" could not be read.` };
    }
    const siteObj = resolveSiteFromSheetOrCode(activeSheetName, sites) || (targetSiteId ? { id: targetSiteId, code: targetSiteCode } : null);
    rawExtractedItems = extractRowsFromBranchSheet(ws, activeSheetName, siteObj);
    rawExtractedItems = reconcileSheetStockItems(rawExtractedItems, existingParts);
    (rawExtractedItems.siteStockSummary || []).forEach(summary => siteStockSummary.set(summary.partNumber, summary));
  }

  // Validate items and match with part catalog
  const isDcTarget = targetSiteId === 'site-dc' || targetSiteCode === 'DC-MDC' || targetSiteCode === 'DC' || (!targetSiteId && !targetSiteCode);
  const targetSiteUnits = (existingUnits || []).filter(u => {
    if (shouldParseAll) return true;
    if (isDcTarget) {
      return (u.current_site_id === 'site-dc' || u.site_code === 'DC-MDC' || u.site_code === 'DC' || (!u.current_site_id && !u.site_code));
    }
    return (u.current_site_id === targetSiteId || u.site_code === targetSiteCode);
  });

  const existingSerialsSet = new Set(targetSiteUnits.map(u => String(u.serial_number || '').trim().toUpperCase()));
  const seenSerialsInBatch = new Map();
  const parsedItems = [];

  rawExtractedItems.forEach((raw, idx) => {
    const resolvedPart = resolvePartInfo(raw.partNumber, existingParts) || resolvePartInfo(raw.description, existingParts);
    const cleanPN = resolvedPart ? resolvedPart.part_number : raw.partNumber.toUpperCase();
    const existingPart = resolvedPart || existingParts.find(p => p.part_number.toUpperCase() === cleanPN);
    const partDesc = resolvedPart?.description || raw.description || existingPart?.description || `Replacement Part (${cleanPN})`;

      const serialValidation = raw.summary_only
        ? { isValid: true, cleanSerial: raw.serialNumber }
        : validateAppleSerialNumber(raw.serialNumber, cleanPN, existingParts);
    const cleanSerial = serialValidation.cleanSerial || raw.serialNumber;

    // Disambiguate storage serials if repeated in the workbook so that:
    // 1. Used, outtake, and transferred parts sharing a serial with in-stock parts are preserved as real records.
    // 2. Duplicate rows within the same branch sheet are preserved without crashing database unique constraints.
    const seenCount = seenSerialsInBatch.get(cleanSerial) || 0;
    seenSerialsInBatch.set(cleanSerial, seenCount + 1);

    let storageSerial = cleanSerial;
    if (seenCount > 0) {
      if (raw.lifecycle_status === 'used') {
        storageSerial = `${cleanSerial}-USED${seenCount > 1 ? `-${seenCount}` : ''}`;
      } else if (raw.lifecycle_status === 'outtake') {
        storageSerial = `${cleanSerial}-OUTTAKE${seenCount > 1 ? `-${seenCount}` : ''}`;
      } else if (raw.lifecycle_status === 'transferred') {
        storageSerial = `${cleanSerial}-TRANSFERRED${seenCount > 1 ? `-${seenCount}` : ''}`;
      } else {
        storageSerial = `${cleanSerial}-DUP${seenCount + 1}`;
      }
    }

    let status = 'VALID';
    let statusMessage = 'Ready to import';

    if (!serialValidation.isValid) {
      status = 'ERROR';
      statusMessage = serialValidation.reason || 'Invalid serial format';
    } else if (existingSerialsSet.has(cleanSerial) || existingSerialsSet.has(storageSerial)) {
      status = 'EXISTING_INVENTORY';
      statusMessage = `Already exists in ${raw.site_code || activeSheetName || 'site'} inventory`;
    } else if (!existingPart) {
      status = 'NEW_PART';
      statusMessage = 'New part catalog SKU (auto-register on receive)';
    }

    parsedItems.push({
      id: `batch-mon-${idx}-${Math.random().toString(36).substr(2, 5)}`,
      rowNumber: raw.rowNumber,
      sheetName: raw.sheetName,
      partNumber: cleanPN,
      description: partDesc,
      serialNumber: storageSerial,
      raw_serial: cleanSerial,
      raw_serial_number: cleanSerial,
      display_serial: cleanSerial,
      lifecycle_status: raw.lifecycle_status,
      dateReceived: raw.dateReceived || null,
      dateUsed: raw.dateUsed || null,
      workOrderNumber: raw.workOrderNumber || null,
      dateTransferred: raw.dateTransferred || null,
      transferSlipNumber: raw.transferSlipNumber || null,
      targetSiteCode: raw.targetSiteCode || null,
      remarks: raw.remarks,
      notes: raw.notes,
      usage_notes: raw.usage_notes || null,
      outtake_reason: raw.outtake_reason || null,
      status,
      statusMessage,
      isExistingPart: !!existingPart,
      current_site_id: raw.current_site_id,
      site_code: raw.site_code,
      site_name: raw.site_name,
      summary_only: Boolean(raw.summary_only)
    });
  });

  const importedInStockCount = parsedItems.filter(item => item.lifecycle_status === 'in_stock' && item.status !== 'DUPLICATE').length;
  const expectedSiteStockCount = Array.from(siteStockSummary.values()).reduce((total, item) => total + item.quantity, 0);
  let summaryOnlyIndex = 0;
  const summaryOnlyTarget = shouldParseAll
    ? 0
    : Math.max(0, expectedSiteStockCount - importedInStockCount);

  if (summaryOnlyTarget > 0) {
    for (const summary of siteStockSummary.values()) {
      if (summaryOnlyIndex >= summaryOnlyTarget) break;
      const canonicalPart = resolvePartInfo(summary.partNumber, existingParts);
      const cleanPartNumber = canonicalPart?.part_number || summary.partNumber;
      const summarySite = String(summary.siteCode || summary.siteName || targetSiteCode || 'SITE')
        .replace(/[^A-Z0-9]/gi, '')
        .toUpperCase();
      const summarySerial = `SUMMARY${summarySite}${cleanPartNumber.replace(/[^A-Z0-9]/gi, '')}${summaryOnlyIndex + 1}`.toUpperCase();
      parsedItems.push({
        id: `summary-stock-${summarySerial}`,
        partNumber: cleanPartNumber,
        description: summary.description || canonicalPart?.description || `Legacy summary stock (${cleanPartNumber})`,
        serialNumber: summarySerial,
        raw_serial: summarySerial,
        raw_serial_number: summarySerial,
        display_serial: summarySerial,
        lifecycle_status: 'in_stock',
        status: 'NEW_PART',
        statusMessage: 'Imported from Site Stock summary; serial number not provided',
        summary_only: true,
        current_site_id: summary.siteId || targetSiteId,
        site_code: summary.siteCode || targetSiteCode,
        site_name: summary.siteName || resolveSiteFromSheetOrCode(targetSiteCode, sites)?.name || targetSiteCode
      });
      summaryOnlyIndex += 1;
    }
  }

  const validCount = parsedItems.filter(it => it.status === 'VALID' || it.status === 'NEW_PART' || it.status === 'EXISTING_INVENTORY').length;
  const duplicateCount = parsedItems.filter(it => it.status === 'DUPLICATE').length;
  const existingInStockCount = parsedItems.filter(it => it.status === 'EXISTING_INVENTORY').length;
  const newPartsCount = parsedItems.filter(it => it.status === 'NEW_PART').length;
  const errorCount = parsedItems.filter(it => it.status === 'ERROR').length;

  return {
    success: true,
    fileName: file?.name || (shouldParseAll ? 'Multi_Branch_Inventory_All_Branches.xlsx' : `${activeSheetName}_Inventory.xlsx`),
    isMultiBranchInventory: true,
    activeSheet: activeSheetName,
    availableSheets: ['ALL_SHEETS', ...availableBranchSheets],
    isMultiSite: shouldParseAll,
    items: parsedItems,
    workbook,
    summary: {
      total: parsedItems.length,
      valid: validCount,
      duplicates: duplicateCount,
      existingInStock: existingInStockCount,
      newParts: newPartsCount,
      errors: errorCount,
      inStock: parsedItems.filter(i => i.lifecycle_status === 'in_stock').length,
      used: parsedItems.filter(i => i.lifecycle_status === 'used').length,
      outtake: parsedItems.filter(i => i.lifecycle_status === 'outtake').length,
      transferred: parsedItems.filter(i => i.lifecycle_status === 'transferred').length
    }
  };
}
export const parseSiteStockMonitoringWorkbook = parseMultiBranchInventoryWorkbook;



/**
 * Detects whether a CSV / text content is a Fixably or GSX "Custom Reports - Inventory Value" export.
 */
export function isFixablyInventoryValueContent(content) {
  if (!content || typeof content !== 'string') return false;
  const first1000 = content.substring(0, 1000).toLowerCase();
  return (
    (first1000.includes('stock name') || first1000.includes('mspi-owned') || first1000.includes('stock type')) &&
    first1000.includes('part number') &&
    (first1000.includes('part description') || first1000.includes('part serial'))
  );
}

/**
 * Parses Fixably / GSX "Custom Reports - Inventory Value.csv".
 * Accurately extracts all parts, serial numbers, quantities, unit values, and dates,
 * mapping all branch stock names (e.g. GL5_MSPI-Owned, VER_MSPI-Owned, etc.) to the
 * official MobileCare system sites.
 */
export async function parseFixablyInventoryValueCsv(
  fileOrContent,
  _existingParts = [],
  _existingUnits = [],
  options = {}
) {
  try {
    let text = '';
    let fileName = 'Fixably_Inventory_Value.csv';
    if (typeof fileOrContent === 'string') {
      text = fileOrContent;
    } else if (fileOrContent && typeof fileOrContent.text === 'function') {
      fileName = fileOrContent.name || fileName;
      text = await fileOrContent.text();
    } else if (fileOrContent instanceof ArrayBuffer) {
      text = new TextDecoder().decode(fileOrContent);
    } else if (fileOrContent && fileOrContent.data) {
      text = String(fileOrContent.data);
    } else {
      return { success: false, error: 'Invalid file input for CSV parsing.' };
    }

    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length < 2) {
      return { success: false, error: 'CSV file is empty or contains no data rows.' };
    }

    let headerIdx = 0;
    for (let i = 0; i < Math.min(10, lines.length); i++) {
      const lower = lines[i].toLowerCase();
      if (
        lower.includes('part number') ||
        lower.includes('part description') ||
        (lower.includes('stock name') && (lower.includes('serial') || lower.includes('quantity')))
      ) {
        headerIdx = i;
        break;
      }
    }

    const delim = lines[headerIdx].includes(';') ? ';' : ',';

    function parseCSVLine(line) {
      const regex = new RegExp(`(?:^|${delim})(?:"([^"]*(?:""[^"]*)*)"|([^"${delim}]*))`, 'g');
      const row = [];
      let match;
      while ((match = regex.exec(line)) !== null) {
        let val = match[1] !== undefined ? match[1].replace(/""/g, '"') : match[2];
        row.push(val ? val.trim() : '');
      }
      return row;
    }

    const rawHeaders = parseCSVLine(lines[headerIdx]).map(h => h.trim().toLowerCase().replace(/^\ufeff/, ''));
    const firstEmptyColIdx = rawHeaders.findIndex((h, i) => i >= 4 && !h);
    const headers = firstEmptyColIdx !== -1 ? rawHeaders.slice(0, firstEmptyColIdx) : rawHeaders;
    const getIdx = (patterns) => headers.findIndex(h => patterns.some(p => h.includes(p)));

    const idxStock = getIdx(['stock name', 'location', 'site']);
    const idxType = getIdx(['stock type', 'type']);
    const idxPn = getIdx(['part number', 'part #', 'p/n', 'code']);
    const idxDesc = getIdx(['part description', 'description', 'desc']);
    const idxSerial = getIdx(['part serial', 'serial', 's/n']);
    const idxDate = getIdx(['last received', 'received date', 'date']);
    const idxQty = getIdx(['quantity', 'qty']);
    const idxVal = getIdx(['part value', 'unit value', 'price', 'value']);
    const idxTotVal = getIdx(['total value', 'total']);

    if (idxPn === -1 && idxDesc === -1) {
      return { success: false, error: 'CSV missing required "Part Number" column header.' };
    }

    const sites = options.sites || [];
    const branchKeys = Object.keys(OFFICIAL_BRANCH_DIRECTORY);

    function resolveBranchSite(stockName) {
      const cleanStock = String(stockName || '').trim();
      const norm = normalizeSite(cleanStock);
      const isDcNorm = norm.code === 'DC' || norm.code === 'DC-MDC';

      let siteMatch = (sites || []).find(s => {
        if (!s) return false;
        const sCode = String(s.code || '').toUpperCase();
        const sClean = sCode.replace(/^(ASP|APP)\s+/, '');
        if (isDcNorm) {
          return Boolean(s.is_dc || sCode === 'DC-MDC' || sCode === 'DC' || s.id === 'site-dc');
        }
        return sCode === norm.code || sClean === norm.code ||
               (norm.code === 'VER' && (sClean === 'VN' || sCode === 'ASP VN')) ||
               (norm.code === 'MAG' && (sClean === 'RM' || sCode === 'APP RM')) ||
               (norm.code === 'ILO' && (sClean === 'ILO' || sCode === 'ASP ILO')) ||
               ((norm.code === 'COT' || norm.code === 'CBO') && (sClean === 'COT' || sCode === 'ASP COT'));
      });

      if (siteMatch) {
        return {
          id: siteMatch.id,
          code: isDcNorm ? 'DC-MDC' : siteMatch.code,
          name: siteMatch.name,
          isDc: isDcNorm
        };
      }

      if (isDcNorm) {
        return {
          id: 'site-dc',
          code: 'DC-MDC',
          name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
          isDc: true
        };
      }

      const matchedKey = branchKeys.find(bk => {
        const cleanBk = bk.replace(/^(ASP|APP)\s+/, '');
        return bk === norm.code || cleanBk === norm.code ||
               (norm.code === 'VER' && cleanBk === 'VN') ||
               (norm.code === 'MAG' && cleanBk === 'RM') ||
               (norm.code === 'ILO' && cleanBk === 'ILO') ||
               ((norm.code === 'COT' || norm.code === 'CBO') && (cleanBk === 'COT' || bk === 'ASP COT'));
      });
      const dirObj = matchedKey ? OFFICIAL_BRANCH_DIRECTORY[matchedKey] : null;
      const finalCode = matchedKey || norm.code;
      return {
        id: `site-${finalCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}`,
        code: finalCode,
        name: dirObj?.name || norm.name || finalCode
      };
    }

    const items = [];
    const seenSerials = new Map();
    const extractedPartsMap = new Map();
    const siteBreakdown = {};
    let totalValue = 0;

    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = parseCSVLine(lines[i]);
      if (!cols || cols.length <= 1) continue;

      const stockName = cols[idxStock] || '';
      const stockType = cols[idxType] || '';
      const rawPnFull = cols[idxPn] || '';
      const rawDesc = cols[idxDesc] || '';
      const rawSerial = cols[idxSerial] || '';
      const dateRec = cols[idxDate] || new Date().toISOString().substring(0, 10);
      const qty = parseInt(cols[idxQty], 10) || 1;
      const partVal = parseFloat((cols[idxVal] || '0').replace(/[^0-9.]/g, '')) || 0;
      const totVal = parseFloat((cols[idxTotVal] || '0').replace(/[^0-9.]/g, '')) || (partVal * qty);

      if (!rawPnFull && !rawDesc) continue;

      const cleanPn = rawPnFull.split(/[;,]/)[0].trim().toUpperCase();
      const site = resolveBranchSite(stockName);
      totalValue += totVal;

      if (!extractedPartsMap.has(cleanPn)) {
        const catCode = getPartCategory({ part_number: cleanPn, description: rawDesc });
        const canonicalModel = resolveCanonicalIPhoneModel ? resolveCanonicalIPhoneModel(rawDesc) : null;
        extractedPartsMap.set(cleanPn, {
          part_number: cleanPn,
          description: rawDesc || `Apple Service Part (${cleanPn})`,
          category_id: catCode === 'DISPLAY' ? 'cat-display' : 'cat-battery',
          stocking_price: partVal > 0 ? partVal : 99,
          iphone_model: canonicalModel || 'iPhone Model',
          is_active: true
        });
      }

      if (!siteBreakdown[site.code]) {
        siteBreakdown[site.code] = { count: 0, name: site.name, value: 0 };
      }
      siteBreakdown[site.code].count += 1;
      siteBreakdown[site.code].value += totVal;

      const cleanSerial = String(rawSerial || '').trim().toUpperCase();
      const isInvalidOrBlankSerial = !cleanSerial || cleanSerial === 'NOT VISIBLE' || cleanSerial === 'N/A' || cleanSerial === 'N//A' || cleanSerial === 'NONE' || cleanSerial === 'UNKNOWN' || cleanSerial === 'FOR DELETE';

      if (!isInvalidOrBlankSerial) {
        const seenCount = seenSerials.get(cleanSerial) || 0;
        seenSerials.set(cleanSerial, seenCount + 1);
        const storageSerial = seenCount > 0 ? `${cleanSerial}-DUP${seenCount + 1}` : cleanSerial;

        items.push({
          partNumber: cleanPn,
          part_number: cleanPn,
          description: rawDesc,
          serialNumber: storageSerial,
          serial_number: storageSerial,
          raw_serial: cleanSerial,
          display_serial: cleanSerial,
          dateReceived: dateRec,
          received_at: dateRec,
          stocking_price: partVal,
          lifecycle_status: 'in_stock',
          status: 'VALID',
          statusMessage: 'Ready to import',
          summary_only: false,
          is_summary_only: false,
          site_code: site.code,
          site_name: site.name,
          current_site_id: site.id,
          isDcSite: Boolean(site.isDc),
          is_fixably_synced: true,
          source: 'fixably_inventory_value',
          sheetName: site.code,
          stockName,
          stockType
        });
      } else {
        const syntheticSerial = `SUMMARY-${site.code.replace(/[^A-Z0-9]/g, '')}-${cleanPn.replace(/[^A-Z0-9]/g, '')}-${items.length + 1}`;
        items.push({
          partNumber: cleanPn,
          part_number: cleanPn,
          description: rawDesc,
          serialNumber: syntheticSerial,
          serial_number: syntheticSerial,
          raw_serial: cleanSerial || syntheticSerial,
          display_serial: cleanSerial || syntheticSerial,
          dateReceived: dateRec,
          received_at: dateRec,
          stocking_price: partVal,
          lifecycle_status: 'in_stock',
          status: 'VALID',
          statusMessage: 'Ready to import (Non-serialized)',
          summary_only: true,
          is_summary_only: true,
          site_code: site.code,
          site_name: site.name,
          current_site_id: site.id,
          isDcSite: Boolean(site.isDc),
          is_fixably_synced: true,
          source: 'fixably_inventory_value',
          sheetName: site.code,
          stockName,
          stockType
        });
      }
    }

    return {
      success: true,
      fileType: 'csv',
      fileName,
      items,
      activeSheet: 'ALL_SHEETS',
      availableSheets: ['ALL_SHEETS', ...Object.keys(siteBreakdown)],
      summary: {
        total: items.length,
        valid: items.length,
        inStock: items.length,
        used: 0,
        outtake: 0,
        transferred: 0,
        serialized: items.filter(i => !i.summary_only).length,
        nonSerialized: items.filter(i => i.summary_only).length,
        uniqueParts: extractedPartsMap.size,
        sitesCount: Object.keys(siteBreakdown).length,
        totalValue: totalValue,
        siteBreakdown
      },
      extractedParts: Array.from(extractedPartsMap.values())
    };
  } catch (err) {
    console.error('parseFixablyInventoryValueCsv error:', err);
    return { success: false, error: 'Error parsing Fixably CSV: ' + (err?.message || err) };
  }
}

/**
 * Parse an uploaded XLSX or CSV file for batch parts receiving into DC inventory
 */
export async function parseScanInPartsFile(
  file,
  existingParts = [],
  existingUnits = [],
  purchaseOrders = [],
  targetSiteId = 'site-dc',
  targetSiteCode = 'DC-MDC',
  options = {}
) {
  try {
    const isCsvFile = file?.name?.toLowerCase().endsWith('.csv') || file?.type?.includes('csv');
    if (isCsvFile && typeof file?.text === 'function') {
      const text = await file.text();
      if (isFixablyInventoryValueContent(text)) {
        return parseFixablyInventoryValueCsv(text, existingParts, existingUnits, options);
      }
    }

    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array' });

    // Check if the uploaded file follows the multi-branch inventory structure
    if (isMultiBranchInventoryWorkbook(workbook)) {
      return parseMultiBranchInventoryWorkbook(workbook, {
        file,
        existingParts,
        existingUnits,
        purchaseOrders,
        targetSiteId,
        targetSiteCode,
        parseAllSheets: options.parseAllSheets || targetSiteId === 'ALL',
        specificSheetName: options.specificSheetName || null,
        sites: options.sites || []
      });
    }
    
    // Pick the best sheet by scoring content (prefers sheets with actual parts and serial data)
    let targetSheetName = workbook.SheetNames[0];
    let maxScore = -1;

    for (const sName of workbook.SheetNames) {
      const ws = workbook.Sheets[sName];
      if (!ws) continue;
      const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      if (!data || data.length === 0) continue;

      let score = 0;
      if (/parts|intake|receive|inventory|scan|stock|dc|sheet1/i.test(sName)) score += 10;

      for (let r = 0; r < Math.min(25, data.length); r++) {
        const row = data[r] || [];
        for (const cell of row) {
          const val = String(cell || '').trim();
          if (/(?:ZP|PP|Z)?661-\d{4,6}/i.test(val)) score += 5;
          if (/^[A-Z0-9]{10,20}$/i.test(val) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(val) && !/^\d{4,8}$/.test(val)) score += 3;
        }
      }

      if (score > maxScore) {
        maxScore = score;
        targetSheetName = sName;
      }
    }

    const worksheet = workbook.Sheets[targetSheetName];
    if (!worksheet) {
      return { success: false, error: 'No readable sheets found in file.' };
    }

    const rawRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
    if (!rawRows || rawRows.length < 2) {
      return { success: false, error: 'File is empty or contains no data rows.' };
    }

    // Find header row: row with at least 2 non-empty cells and relevant column headers
    let headerIdx = 0;
    for (let i = 0; i < Math.min(15, rawRows.length); i++) {
      const row = rawRows[i] || [];
      const nonEmpty = row.filter(c => String(c).trim().length > 0);
      const rowStr = row.map(c => String(c).toLowerCase()).join(' ');
      if (rowStr.includes('please input only') || rowStr.includes('specific part')) continue;
      if (nonEmpty.length < 2) continue; // Skip single-cell banner/title rows
      if (/(part|product|serial|kgb|kbb|code|item|s\/n|p\/n|imei|desc|order|box)/i.test(rowStr)) {
        headerIdx = i;
        break;
      }
    }

    const headers = (rawRows[headerIdx] || []).map(h => String(h || '').trim());
    const headerMap = {
      pnCols: [],
      serialCols: [],
      descCols: [],
      poCols: [],
      boxCols: [],
      qtyCols: []
    };

    headers.forEach((h, colIdx) => {
      const clean = h.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (/^(partnumber|partno|partnum|partcode|pn|p\/n)$/.test(clean)) {
        headerMap.pnCols.unshift(colIdx);
      } else if (/^(productcode|itemnumber|itemno|itemcode|code|part)$/.test(clean)) {
        headerMap.pnCols.push(colIdx);
      } else if (/^(productkgb|kgbserial|kgb|serialnumber|serialno|serialnum|serial|sn|s\/n|serials|imei|barcode|scannedserial)$/.test(clean)) {
        headerMap.serialCols.unshift(colIdx);
      } else if (/^(productkbb|kbbserial|kbb)$/.test(clean)) {
        headerMap.serialCols.push(colIdx);
      } else if (/^(productdescription|partdescription|itemdescription|description|desc|productname|partname|itemname|name|title)$/.test(clean)) {
        headerMap.descCols.push(colIdx);
      } else if (/^(orderid|ordernumber|ponumber|pono|po|purchaseorder)$/.test(clean)) {
        headerMap.poCols.push(colIdx);
      } else if (/^(boxnumber|boxno|box|carton|package)$/.test(clean)) {
        headerMap.boxCols.push(colIdx);
      } else if (/^(quantity|qty|count|units)$/.test(clean)) {
        headerMap.qtyCols.push(colIdx);
      }
    });

    const isDcTarget = targetSiteId === 'site-dc' || targetSiteCode === 'DC-MDC' || targetSiteCode === 'DC' || (!targetSiteId && !targetSiteCode);
    const targetSiteUnits = (existingUnits || []).filter(u => {
      if (isDcTarget) {
        return (u.current_site_id === 'site-dc' || u.site_code === 'DC-MDC' || u.site_code === 'DC' || (!u.current_site_id && !u.site_code)) && (u.status === 'in_stock' || !u.status);
      }
      return (u.current_site_id === targetSiteId || u.site_code === targetSiteCode) && (u.status === 'in_stock' || !u.status);
    });

    const parsedItems = [];
    const seenSerialsInBatch = new Set();
    const existingSerialsSet = new Set(targetSiteUnits.map(u => String(u.serial_number || '').trim().toUpperCase()));

    for (let i = headerIdx + 1; i < rawRows.length; i++) {
      const row = rawRows[i];
      if (!row || row.length === 0 || row.every(cell => String(cell || '').trim() === '')) {
        continue; // Skip empty rows
      }

      const rowStr = row.map(cell => String(cell || '').toLowerCase()).join(' ');
      if (rowStr.includes('please input only') || rowStr.includes('specific part')) {
        continue;
      }

      // Extract Part Number from mapped columns
      let rawPn = '';
      for (const col of headerMap.pnCols) {
        const val = String(row[col] || '').trim();
        if (val) { rawPn = val; break; }
      }

      // Extract Serial Number from mapped columns
      let rawSerial = '';
      for (const col of headerMap.serialCols) {
        const val = String(row[col] || '').trim();
        if (val && !/^(n\/?a|none|null|-)$/i.test(val)) { rawSerial = val; break; }
      }

      // Extract Description
      let rawDesc = '';
      for (const col of headerMap.descCols) {
        const val = String(row[col] || '').trim();
        if (val) { rawDesc = val; break; }
      }

      // Extract PO Number
      let rawPo = '';
      for (const col of headerMap.poCols) {
        const val = String(row[col] || '').trim();
        if (val) { rawPo = val; break; }
      }

      // Extract Box Number
      let rawBox = 1;
      for (const col of headerMap.boxCols) {
        const parsed = parseInt(row[col], 10);
        if (!isNaN(parsed) && parsed > 0) { rawBox = parsed; break; }
      }

      // Per-row intelligent data-driven scan if Part Number or Serial is missing
      if (!rawPn || !rawSerial) {
        row.forEach((cell, cellIdx) => {
          const val = String(cell || '').trim();
          if (!val) return;

          // Check if cell is an Apple Part Number
          if (!rawPn && (/(?:ZP|PP|Z)?661-\d{4,6}/i.test(val) || existingParts.some(p => p.part_number.toUpperCase() === val.toUpperCase()))) {
            rawPn = val;
          }
          // Check if cell is an Apple Serial Number (alphanumeric 10-20 chars, not PN, not short number)
          else if (!rawSerial && /^[A-Z0-9]{10,20}$/i.test(val) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(val) && !/^\d{4,8}$/.test(val) && !headerMap.poCols.includes(cellIdx)) {
            rawSerial = val;
          }
        });
      }

      // Skip Excel summary, total, subtotal, and count footer rows (e.g. "80 TOTAL" or "GRAND TOTAL")
      const isSummaryRow = row.some(cell => {
        const str = String(cell || '').trim();
        return /^(total|totals|grand total|grandtotal|subtotal|sub-total|count|total count|summary|all totals|report total|end of report|page \d+.*)$/i.test(str);
      });
      if (isSummaryRow && (!rawSerial || /^(total|subtotal|count)$/i.test(rawSerial))) {
        continue;
      }
      if (/^(total|totals|grand total|subtotal|count|summary|end of report)$/i.test(rawPn)) {
        continue;
      }
      if (/^\d{1,4}$/.test(rawPn) && !existingParts.some(p => p.part_number.toUpperCase() === rawPn.toUpperCase())) {
        if (!rawSerial || /^(total|subtotal|count)$/i.test(rawDesc) || !rawDesc) {
          continue;
        }
      }

      if (!rawPn && !rawSerial) {
        continue;
      }

      // Intelligent Part Resolution (matches 661-xxxxx, descriptions, models)
      const resolvedPart = resolvePartInfo(rawPn, existingParts) || resolvePartInfo(rawDesc, existingParts);
      const cleanPN = resolvedPart ? resolvedPart.part_number : (rawPn || rawDesc).toUpperCase();
      const existingPart = resolvedPart || existingParts.find(p => p.part_number.toUpperCase() === cleanPN);
      const partDesc = resolvedPart?.description || rawDesc || existingPart?.description || `Replacement Part (${cleanPN || 'Custom'})`;
      
      // Match PO if specified
      let matchedPoId = null;
      let matchedPoNumber = null;
      if (rawPo) {
        const foundPo = purchaseOrders.find(po => 
          po.po_number.toLowerCase() === rawPo.toLowerCase() || 
          po.id.toLowerCase() === rawPo.toLowerCase()
        );
        if (foundPo) {
          matchedPoId = foundPo.id;
          matchedPoNumber = foundPo.po_number;
        } else {
          matchedPoNumber = rawPo;
        }
      }

      // If serial is completely missing in file row, auto-generate fallback
      let currentSerial = rawSerial;
      let isAutoGeneratedSerial = false;
      if (!currentSerial) {
        currentSerial = `AUTO-${Date.now().toString().slice(-6)}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
        isAutoGeneratedSerial = true;
      }
      
      const cleanSerial = currentSerial.toUpperCase();
      const serialValidation = !isAutoGeneratedSerial ? validateAppleSerialNumber(cleanSerial, cleanPN, existingParts) : { isValid: true };

      let status = 'VALID';
      let statusMessage = isAutoGeneratedSerial ? 'Auto-assigned Serial (Missing from file)' : 'Ready to Import';

      if (!cleanPN) {
        status = 'ERROR';
        statusMessage = 'Missing Part Number';
      } else if (!isAutoGeneratedSerial && !serialValidation.isValid) {
        status = 'ERROR';
        statusMessage = serialValidation.error || 'Invalid Serial Number';
      } else if (seenSerialsInBatch.has(cleanSerial)) {
        // True duplicate: the exact same serial number is repeated across multiple rows within this spreadsheet
        status = 'DUPLICATE';
        statusMessage = 'Repeated serial in spreadsheet';
      } else if (existingSerialsSet.has(cleanSerial)) {
        // Already registered in this site's inventory: safe to re-import / update
        status = 'EXISTING_INVENTORY';
        statusMessage = isDcTarget ? 'Already in DC Stock (Will re-sync/update details)' : 'Already in Branch Stock (Will re-sync/update details)';
      } else if (!existingPart) {
        status = 'NEW_PART';
        statusMessage = 'New Part (will auto-register in catalog)';
      }

      seenSerialsInBatch.add(cleanSerial);

      parsedItems.push({
        id: `batch-${i}-${Math.random().toString(36).substr(2, 5)}`,
        rowNumber: i + 1,
        partNumber: cleanPN,
        description: partDesc,
        serialNumber: cleanSerial,
        poId: matchedPoId,
        poNumber: matchedPoNumber || rawPo || null,
        boxNumber: rawBox,
        status,
        statusMessage,
        isExistingPart: !!existingPart
      });
    }

    if (parsedItems.length === 0) {
      return { success: false, error: 'No valid part records found in the uploaded file.' };
    }

    const validCount = parsedItems.filter(it => it.status === 'VALID' || it.status === 'NEW_PART' || it.status === 'EXISTING_INVENTORY').length;
    const duplicateCount = parsedItems.filter(it => it.status === 'DUPLICATE').length;
    const existingInStockCount = parsedItems.filter(it => it.status === 'EXISTING_INVENTORY').length;
    const newPartsCount = parsedItems.filter(it => it.status === 'NEW_PART').length;
    const errorCount = parsedItems.filter(it => it.status === 'ERROR').length;

    return {
      success: true,
      fileName: file.name,
      items: parsedItems,
      summary: {
        total: parsedItems.length,
        valid: validCount,
        duplicates: duplicateCount,
        existingInStock: existingInStockCount,
        newParts: newPartsCount,
        errors: errorCount
      }
    };
  } catch (err) {
    console.error('Error parsing scan-in file:', err);
    return { success: false, error: `Failed to parse file: ${err?.message || err}` };
  }
}

/**
 * Download a sample XLSX or CSV template for Pack Scan-Out
 */
export function downloadScanOutTemplate(format = 'xlsx', existingSites = [], existingInventory = []) {
  const serviceSites = (existingSites || []).filter(s => !s.is_dc);
  const sampleSiteCode = serviceSites[0]?.code || 'APP BHS';
  const availableStock = (existingInventory || []).filter(u => u.status === 'in_stock');

  const sampleRows = [
    {
      'Part Number': availableStock[0]?.part_number || '661-21991',
      'Serial Number': availableStock[0]?.serial_number || 'F8Y12345613XCB',
      'Box Number': 1,
      'Destination Site': sampleSiteCode,
      'Notes': 'iPhone 13 Battery'
    },
    {
      'Part Number': availableStock[1]?.part_number || '661-21996',
      'Serial Number': availableStock[1]?.serial_number || 'DNM65432133817',
      'Box Number': 1,
      'Destination Site': sampleSiteCode,
      'Notes': 'iPhone 13 Pro Battery'
    },
    {
      'Part Number': availableStock[2]?.part_number || '661-30401',
      'Serial Number': availableStock[2]?.serial_number || 'GH398765400MUZ',
      'Box Number': 2,
      'Destination Site': sampleSiteCode,
      'Notes': 'iPhone 14 Pro Max Display'
    }
  ];

  const ws = XLSX.utils.json_to_sheet(sampleRows);
  ws['!cols'] = [
    { wch: 16 }, // Part Number
    { wch: 24 }, // Serial Number
    { wch: 12 }, // Box Number
    { wch: 20 }, // Destination Site
    { wch: 28 }  // Notes
  ];

  if (format === 'csv') {
    const csvContent = XLSX.utils.sheet_to_csv(ws);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'MDC_Pack_ScanOut_Template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } else {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Pack ScanOut');
    XLSX.writeFile(wb, 'MDC_Pack_ScanOut_Template.xlsx');
  }
}

/**
 * Parse an uploaded XLSX or CSV file for Pack Scan-Out
 */
export async function parseScanOutPartsFile(file, inventoryUnits = [], sites = [], defaultSiteId = null, extraContext = {}) {
  try {
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array' });
    
    // Pick the best sheet by scoring content
    let targetSheetName = workbook.SheetNames[0];
    let maxScore = -1;
    for (const sName of workbook.SheetNames) {
      const ws = workbook.Sheets[sName];
      if (!ws) continue;
      const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      if (!data || data.length === 0) continue;

      let score = 0;
      if (/pack|out|ship|manifest|scan|parts|inventory/i.test(sName)) score += 10;
      for (let r = 0; r < Math.min(25, data.length); r++) {
        for (const cell of (data[r] || [])) {
          const val = String(cell || '').trim();
          if (/^[A-Z0-9]{10,20}$/i.test(val)) score += 3;
        }
      }
      if (score > maxScore) {
        maxScore = score;
        targetSheetName = sName;
      }
    }

    const worksheet = workbook.Sheets[targetSheetName];
    if (!worksheet) {
      return { success: false, error: 'No readable sheets found in file.' };
    }

    const rawRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
    if (!rawRows || rawRows.length < 2) {
      return { success: false, error: 'File is empty or contains no data rows.' };
    }

    let headerIdx = -1;
    for (let i = 0; i < Math.min(15, rawRows.length); i++) {
      const row = rawRows[i] || [];
      const nonEmpty = row.filter(c => String(c).trim().length > 0);
      if (nonEmpty.length < 2) continue;
      const rowStr = row.map(c => String(c).toLowerCase()).join(' ');
      // Strong match: row containing both part identifier and serial/box identifier
      if (
        (/(part|p\/n|item|code)/i.test(rowStr) && /(serial|s\/n|sn|kgb|imei|box)/i.test(rowStr)) ||
        /(part\s*number|serial\s*number)/i.test(rowStr)
      ) {
        headerIdx = i;
        break;
      }
    }
    // Fallback if no strong compound match was found
    if (headerIdx === -1) {
      for (let i = 0; i < Math.min(15, rawRows.length); i++) {
        const row = rawRows[i] || [];
        const nonEmpty = row.filter(c => String(c).trim().length > 0);
        if (nonEmpty.length < 2) continue;
        const rowStr = row.map(c => String(c).toLowerCase()).join(' ');
        if (/(part|serial|box|site|p\/n|s\/n|kgb|kbb|code|branch)/i.test(rowStr)) {
          headerIdx = i;
          break;
        }
      }
    }
    if (headerIdx === -1) headerIdx = 0;

    const headers = (rawRows[headerIdx] || []).map(h => String(h || '').trim());
    const headerMap = {
      pnCols: [],
      serialCols: [],
      boxCols: [],
      siteCols: [],
      notesCols: []
    };

    headers.forEach((h, colIdx) => {
      const lower = h.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (/^(partnumber|partno|partnum|partcode|pn|p\/n)$/.test(lower)) {
        headerMap.pnCols.unshift(colIdx);
      } else if (/^(productcode|itemnumber|itemno|code|part)$/.test(lower)) {
        headerMap.pnCols.push(colIdx);
      } else if (/^(productkgb|kgbserial|kgb|serialnumber|serialno|serial|sn|s\/n|barcode|imei)$/.test(lower)) {
        headerMap.serialCols.unshift(colIdx);
      } else if (/^(productkbb|kbbserial|kbb)$/.test(lower)) {
        headerMap.serialCols.push(colIdx);
      } else if (/^(boxnumber|boxno|box|carton|pkg)$/.test(lower)) {
        headerMap.boxCols.push(colIdx);
      } else if (/^(destinationsite|destination|site|branch|location|asp)$/.test(lower)) {
        headerMap.siteCols.push(colIdx);
      } else if (/^(notes|description|desc|remarks|name|title)$/.test(lower)) {
        headerMap.notesCols.push(colIdx);
      }
    });

    const parsedItems = [];
    const seenSerials = new Set();

    for (let i = headerIdx + 1; i < rawRows.length; i++) {
      const row = rawRows[i];
      if (!row || row.length === 0 || row.every(cell => String(cell || '').trim() === '')) {
        continue;
      }

      let rawPn = '';
      for (const col of headerMap.pnCols) {
        const val = String(row[col] || '').trim();
        if (val) { rawPn = val; break; }
      }

      let rawSerial = '';
      for (const col of headerMap.serialCols) {
        const val = String(row[col] || '').trim();
        if (val && !/^(n\/?a|none|null|-)$/i.test(val) && !/(verified|prepared|signature|pickup|driver)/i.test(val)) {
          rawSerial = val;
          break;
        }
      }

      let rawBox = 1;
      for (const col of headerMap.boxCols) {
        const parsed = parseInt(row[col], 10);
        if (!isNaN(parsed) && parsed > 0) { rawBox = parsed; break; }
      }

      let rawSite = '';
      for (const col of headerMap.siteCols) {
        const val = String(row[col] || '').trim();
        if (val) { rawSite = val; break; }
      }

      // Per-row intelligent scan if Serial or PN is missing
      if (!rawSerial || !rawPn) {
        row.forEach((cell) => {
          const val = String(cell || '').trim();
          if (!val) return;
          if (!rawPn && /(?:ZP|PP|Z)?661-\d{4,6}/i.test(val)) {
            rawPn = val;
          } else if (!rawSerial && /^[A-Z0-9]{10,20}$/i.test(val) && !/(?:ZP|PP|Z)?661-\d{4,6}/i.test(val) && !/^\d{4,8}$/.test(val)) {
            rawSerial = val;
          }
        });
      }

      // Skip Excel summary, total, subtotal, and count footer rows, plus signatures
      const isSummaryRow = row.some(cell => {
        const str = String(cell || '').trim();
        return /^(total|totals|grand total|grandtotal|subtotal|sub-total|count|total count|summary|all totals|report total|end of report|page \d+.*|prepared.*|verified.*|pickup.*|signature.*)$/i.test(str);
      });
      if (isSummaryRow && (!rawSerial || /(verified|prepared|signature|pickup|total|subtotal|count)/i.test(rawSerial))) {
        continue;
      }
      if (/^(total|totals|grand total|subtotal|count|summary|end of report|prepared.*|verified.*)$/i.test(rawPn)) {
        continue;
      }

      if (!rawPn && !rawSerial) continue;

      const cleanPN = rawPn.toUpperCase();
      const cleanSerial = rawSerial.toUpperCase();

      let status = 'VALID';
      let statusMessage = 'In Stock (Ready to Pack)';
      let matchedUnit = null;

      // Check against inventoryUnits in DC
      if (cleanSerial) {
        matchedUnit = inventoryUnits.find(u =>
          u.serial_number.toUpperCase() === cleanSerial &&
          (!cleanPN || u.part_number.toUpperCase() === cleanPN)
        );

        if (!matchedUnit) {
          matchedUnit = inventoryUnits.find(u => u.serial_number.toUpperCase() === cleanSerial);
        }
      }

      const isAlreadyInActiveDraft = Boolean(
        extraContext?.activeDraftItems?.some(it => 
          (it.serial_number || it.serialNumber || '').trim().toUpperCase() === cleanSerial
        )
      );
      const isBelongingToCurrentShipment = Boolean(
        extraContext?.currentShipmentId && matchedUnit?.current_shipment_id === extraContext.currentShipmentId
      );

      if (!matchedUnit && isAlreadyInActiveDraft) {
        const draftIt = extraContext.activeDraftItems.find(it => 
          (it.serial_number || it.serialNumber || '').trim().toUpperCase() === cleanSerial
        );
        matchedUnit = {
          part_number: draftIt.part_number || draftIt.partNumber || cleanPN,
          description: draftIt.description || draftIt.partDescription || cleanPN,
          serial_number: cleanSerial,
          status: 'packed'
        };
      }

      if (!matchedUnit) {
        status = 'NOT_FOUND';
        statusMessage = 'Serial not found in DC inventory';
      } else if (cleanSerial && seenSerials.has(cleanSerial)) {
        status = 'DUPLICATE';
        statusMessage = 'Duplicate Serial in file';
      } else if (matchedUnit.status !== 'in_stock' && matchedUnit.status !== 'allocated') {
        if (isAlreadyInActiveDraft || isBelongingToCurrentShipment) {
          status = 'VALID';
          statusMessage = 'Part of current packing list (Updated)';
        } else {
          status = 'ALREADY_PACKED';
          statusMessage = `Unit already has status "${matchedUnit.status}"`;
        }
      }

      if (cleanSerial) {
        seenSerials.add(cleanSerial);
      }

      // Match destination site if specified
      let matchedSiteId = defaultSiteId;
      let matchedSiteName = null;

      if (rawSite) {
        const foundSite = sites.find(s =>
          s.code.toLowerCase() === rawSite.toLowerCase() ||
          s.name.toLowerCase() === rawSite.toLowerCase() ||
          s.id.toLowerCase() === rawSite.toLowerCase()
        );
        if (foundSite) {
          matchedSiteId = foundSite.id;
          matchedSiteName = foundSite.name;
        }
      }

      parsedItems.push({
        id: `scanout-${i}-${Math.random().toString(36).substr(2, 5)}`,
        rowNumber: i + 1,
        partNumber: cleanPN || matchedUnit?.part_number || '',
        serialNumber: cleanSerial,
        description: matchedUnit?.description || cleanPN,
        boxNumber: rawBox,
        destinationSiteId: matchedSiteId,
        destinationSiteName: matchedSiteName || rawSite || 'Unassigned',
        status,
        statusMessage,
        matchedUnit
      });
    }

    if (parsedItems.length === 0) {
      return { success: false, error: 'No valid part serial records found in the uploaded file.' };
    }

    return {
      success: true,
      fileName: file.name,
      items: parsedItems,
      summary: {
        total: parsedItems.length,
        valid: parsedItems.filter(it => it.status === 'VALID').length,
        notFound: parsedItems.filter(it => it.status === 'NOT_FOUND').length,
        duplicates: parsedItems.filter(it => it.status === 'DUPLICATE').length,
        alreadyPacked: parsedItems.filter(it => it.status === 'ALREADY_PACKED').length
      }
    };
  } catch (err) {
    console.error('Error parsing scan-out file:', err);
    return { success: false, error: `Failed to parse file: ${err?.message || err}` };
  }
}

/**
 * Download a sample XLSX or CSV template for Shipment Manifests
 */
export function downloadShipmentManifestTemplate(format = 'xlsx', existingSites = []) {
  const serviceSites = (existingSites || []).filter(s => !s.is_dc);
  const sampleSiteCode = serviceSites[0]?.code || 'APP BHS';

  const sampleRows = [
    {
      'Invoice Ref': 'DCMSPIOWNED#20260810A',
      'Shipment Number': 'SHIP-202608-001',
      'Destination Site': sampleSiteCode,
      'Shipment Date': '2026-08-10',
      'Carrier': 'Lite Express',
      'Tracking Number': '20227258',
      'Total Boxes': 1,
      'Status': 'shipped',
      'Prepared By': 'Joshua Juvida',
      'Verified By': 'Anjo Alcazar',
      'Part Number': '661-21991',
      'Serial Number': 'F8Y6276C1UQ13XCB1',
      'Description': 'Battery, iPhone 13',
      'Box Number': 1
    },
    {
      'Invoice Ref': 'DCMSPIOWNED#20260810A',
      'Shipment Number': 'SHIP-202608-001',
      'Destination Site': sampleSiteCode,
      'Shipment Date': '2026-08-10',
      'Carrier': 'Lite Express',
      'Tracking Number': '20227258',
      'Total Boxes': 1,
      'Status': 'shipped',
      'Prepared By': 'Joshua Juvida',
      'Verified By': 'Anjo Alcazar',
      'Part Number': '661-21996',
      'Serial Number': 'DNM6276C1UQ133817',
      'Description': 'Battery, iPhone 13 Pro',
      'Box Number': 1
    }
  ];

  const ws = XLSX.utils.json_to_sheet(sampleRows);
  ws['!cols'] = [
    { wch: 22 }, // Invoice Ref
    { wch: 18 }, // Shipment Number
    { wch: 18 }, // Destination Site
    { wch: 14 }, // Shipment Date
    { wch: 16 }, // Carrier
    { wch: 16 }, // Tracking Number
    { wch: 12 }, // Total Boxes
    { wch: 12 }, // Status
    { wch: 16 }, // Prepared By
    { wch: 16 }, // Verified By
    { wch: 16 }, // Part Number
    { wch: 22 }, // Serial Number
    { wch: 26 }, // Description
    { wch: 12 }  // Box Number
  ];

  if (format === 'csv') {
    const csvContent = XLSX.utils.sheet_to_csv(ws);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'MDC_Shipment_Manifest_Template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } else {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Shipments');
    XLSX.writeFile(wb, 'MDC_Shipment_Manifest_Template.xlsx');
  }
}

/**
 * Parse an uploaded XLSX or CSV file for Batch Shipments & Manifests
 */
export async function parseShipmentManifestFile(file, sites = [], parts = []) {
  try {
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array' });
    const worksheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!worksheet) return { success: false, error: 'No readable sheets found.' };

    const rawRows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });
    if (!rawRows || rawRows.length === 0) {
      return { success: false, error: 'File is empty.' };
    }

    const shipmentsMap = new Map();

    rawRows.forEach((row, idx) => {
      const invoiceRef = row['Invoice Ref'] || row['invoice_ref'] || row['Invoice'] || row['Reference'] || `DCOWNED#-${Date.now()}`;
      const shipmentNum = row['Shipment Number'] || row['shipment_number'] || row['Shipment #'] || `SHIP-${Date.now()}-${idx}`;
      const siteStr = row['Destination Site'] || row['Destination'] || row['Site'] || row['Branch'] || '';
      const carrier = row['Courier'] || row['Carrier'] || 'Lite Express';
      const tracking = row['Tracking Number'] || row['Tracking'] || 'N/A';
      const transferSlip = row['Transfer Slip #'] || row['Transfer Slip'] || row['Transfer Slip Number'] || row['transfer_slip_number'] || '';
      const rawStatusStr = String(row['Status'] || '').toLowerCase().trim();
      let status = 'pending_pickup';
      if (rawStatusStr.includes('confirm') || rawStatusStr === 'received_confirmed' || rawStatusStr === 'delivered' || rawStatusStr === 'received') {
        status = 'received_confirmed';
      } else if (rawStatusStr === 'shipped' || rawStatusStr === 'in_transit' || rawStatusStr === 'dispatched') {
        status = 'shipped';
      } else if (rawStatusStr === 'draft' || rawStatusStr === 'packing') {
        status = rawStatusStr;
      }
      const verBy = row['Verified By'] || 'Admin Staff';
      const pickupBy = row['Pickup By'] || row['Driver Name'] || row['Rider'] || row['Rider Name'] || row['Rider / Handover Name'] || row['Courier Name'] || row['Handover Name'] || row['pickup_by_name'] || row['courier_name'] || row['rider_name'] || '';
      const prepBy = row['Prepared By'] || 'Warehouse Staff';
      const shipDate = row['Shipment Date'] || new Date().toISOString().split('T')[0];
      const pn = row['Part Number'] || row['Part #'] || row['P/N'] || '';
      const sn = row['Serial Number'] || row['Serial #'] || row['S/N'] || '';
      const partObj = (parts || []).find(p => p.part_number === pn);
      const desc = row['Description'] || partObj?.description || `Part (${pn})`;
      const box = parseInt(row['Box Number'] || row['Box'], 10) || 1;

      const key = `${invoiceRef}__${shipmentNum}`;

      if (!shipmentsMap.has(key)) {
        let destSite = sites.find(s => s.code?.toLowerCase() === siteStr.toLowerCase() || s.name?.toLowerCase() === siteStr.toLowerCase());
        if (!destSite) destSite = sites.find(s => !s.is_dc) || sites[0];

        shipmentsMap.set(key, {
          id: `ship-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
          shipment_number: shipmentNum,
          invoice_ref: invoiceRef,
          site_id: destSite?.id,
          site_name: destSite?.name,
          shipment_date: shipDate,
          carrier,
          courier: carrier,
          tracking_number: tracking,
          transfer_slip_number: transferSlip,
          pickup_by_name: pickupBy,
          courier_name: pickupBy,
          total_boxes: box,
          status,
          prepared_by_name: prepBy,
          verified_by_name: verBy,
          receiving_signature: destSite?.code || 'ASP',
          remarks: 'KGB PARTS',
          items: []
        });
      }

      const sh = shipmentsMap.get(key);
      if (box > sh.total_boxes) sh.total_boxes = box;

      if (pn && sn) {
        sh.items.push({
          part_number: pn,
          description: desc,
          serial_number: sn,
          box_number: box
        });
      }
    });

    const parsedShipments = Array.from(shipmentsMap.values());
    return {
      success: true,
      fileName: file.name,
      shipments: parsedShipments,
      totalItems: parsedShipments.reduce((acc, s) => acc + s.items.length, 0)
    };
  } catch (err) {
    console.error('Error parsing shipment manifest file:', err);
    return { success: false, error: `Failed to parse file: ${err?.message || err}` };
  }
}

/**
 * Parse Fixably Stock Transfers Report XLSX or CSV file / string content
 */
export async function parseStockTransfersReportFile(file) {
  try {
    let workbook;
    let fileName = typeof file === 'string' ? 'Stock Transfer' : (file?.name || 'Stock Transfer');

    if (typeof file === 'string') {
      workbook = XLSX.read(file, { type: 'string' });
    } else if (file && typeof file.content === 'string') {
      workbook = XLSX.read(file.content, { type: 'string' });
      fileName = file.name || fileName;
    } else if (file && typeof file.arrayBuffer === 'function') {
      const buffer = await file.arrayBuffer();
      workbook = XLSX.read(buffer, { type: 'array' });
    } else if (file instanceof ArrayBuffer || ArrayBuffer.isView(file)) {
      workbook = XLSX.read(file, { type: 'array' });
    } else {
      return { success: false, error: 'Invalid file format or missing content.' };
    }
    
    let targetSheetName = workbook.SheetNames[0];
    const preferredSheet = workbook.SheetNames.find(name => /^stock\s*transfers?$/i.test(String(name).trim()))
      || workbook.SheetNames.find(name => /stock\s*transfer/i.test(name))
      || workbook.SheetNames.find(name => /transfer/i.test(name));
    if (preferredSheet) {
      targetSheetName = preferredSheet;
    }

    const worksheet = workbook.Sheets[targetSheetName];
    if (!worksheet) {
      return { success: false, error: 'No readable worksheet found in the uploaded file.' };
    }

    const rawRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
    if (!rawRows || rawRows.length < 2) {
      return { success: false, error: 'The uploaded file is empty or missing data rows.' };
    }

    // Locate header row
    let headerIdx = -1;
    for (let r = 0; r < Math.min(10, rawRows.length); r++) {
      const rowStr = (rawRows[r] || []).join(' ').toLowerCase();
      if (
        (rowStr.includes('from stock') || rowStr.includes('from')) &&
        (rowStr.includes('to stock') || rowStr.includes('to')) &&
        (rowStr.includes('product') || rowStr.includes('part') || rowStr.includes('serial'))
      ) {
        headerIdx = r;
        break;
      }
    }

    if (headerIdx === -1) {
      headerIdx = rawRows.length > 1 && rawRows[0].filter(c => String(c).trim()).length <= 2 ? 1 : 0;
    }

    const headers = (rawRows[headerIdx] || []).map(h => String(h || '').trim());
    
    let dateCol = -1, fromCol = -1, toCol = -1, codeCol = -1, nameCol = -1, qtyCol = -1, snCol = -1, imeiCol = -1, valCol = -1;
    
    // First locate 'from stock' so multi-table sheets (like Used Serial.csv) anchor to the Transfer table block
    const explicitFromIdx = headers.findIndex(h => /fromstock|fromlocation|fromsite/i.test(h.replace(/[^a-z0-9]/gi, '')));
    const startSearchIdx = explicitFromIdx > 0 ? Math.max(0, explicitFromIdx - 1) : 0;

    for (let idx = startSearchIdx; idx < headers.length; idx++) {
      const h = headers[idx];
      const clean = h.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (!clean) {
        if (fromCol !== -1 && toCol !== -1 && snCol !== -1) break;
        continue;
      }
      if (dateCol === -1 && /receiveddate|transferreceiveddate|transferdate|date|received/.test(clean)) dateCol = idx;
      else if (fromCol === -1 && /fromstock|fromlocation|fromsite|source|from/.test(clean)) fromCol = idx;
      else if (toCol === -1 && /tostock|tolocation|tosite|destination|dest|to/.test(clean)) toCol = idx;
      else if (codeCol === -1 && /productcode|partnumber|partno|partcode|itemcode|pn|code/.test(clean)) codeCol = idx;
      else if (nameCol === -1 && /productname|partdescription|description|itemname|product|desc|name/.test(clean)) nameCol = idx;
      else if (qtyCol === -1 && /transferquantity|quantity|qty|count/.test(clean)) qtyCol = idx;
      else if (snCol === -1 && /serialnumber|serialno|serial|sn/.test(clean)) snCol = idx;
      else if (imeiCol === -1 && /imeinumber|imei/.test(clean)) imeiCol = idx;
      else if (valCol === -1 && /transfervalue|totalvalue|value|price|cost|amount/.test(clean)) valCol = idx;
    }

    if (dateCol === -1) dateCol = 0;
    if (fromCol === -1) fromCol = 1;
    if (toCol === -1) toCol = 2;
    if (codeCol === -1) codeCol = 3;
    if (nameCol === -1) nameCol = 4;
    if (qtyCol === -1) qtyCol = 5;
    if (snCol === -1) snCol = 6;
    if (imeiCol === -1) imeiCol = 7;
    if (valCol === -1) valCol = 8;

    const records = [];
    const fromSet = new Set();
    const toSet = new Set();
    let totalQty = 0;
    let totalVal = 0;

    for (let r = headerIdx + 1; r < rawRows.length; r++) {
      const row = rawRows[r] || [];
      const fromVal = String(row[fromCol] || '').trim();
      const toVal = String(row[toCol] || '').trim();
      const codeVal = String(row[codeCol] || '').trim();
      const nameVal = String(row[nameCol] || '').trim();
      const snVal = String(row[snCol] || '').trim();

      if (!fromVal && !toVal && !codeVal && !snVal) continue;
      if (fromVal.toLowerCase().includes('total') || codeVal.toLowerCase().includes('total')) continue;

      let dateRaw = row[dateCol];
      let formattedDate = '';
      const dateNum = typeof dateRaw === 'number' ? dateRaw : (typeof dateRaw === 'string' && /^\d+(\.\d+)?$/.test(dateRaw.trim()) ? Number(dateRaw.trim()) : NaN);
      if (!isNaN(dateNum) && dateNum > 1000 && dateNum < 100000) {
        const d = new Date((dateNum - 25569) * 86400 * 1000);
        formattedDate = !isNaN(d.getTime()) ? d.toISOString().split('T')[0] : String(dateRaw);
      } else if (dateRaw) {
        const d = new Date(dateRaw);
        formattedDate = !isNaN(d.getTime()) ? d.toISOString().split('T')[0] : String(dateRaw).trim();
      }

      const qty = Number(row[qtyCol]) || 1;
      let val = 0;
      const sheet35Price = lookupSheet35StockPrice(codeVal);
      if (sheet35Price > 0) {
        val = sheet35Price * qty;
      } else if (valCol >= 0 && row[valCol] !== undefined && row[valCol] !== null && row[valCol] !== '') {
        const cleanVal = String(row[valCol]).replace(/[^0-9.-]/g, '');
        val = parseFloat(cleanVal) || 0;
      }
      if (!val || val <= 0) {
        const desc = (nameVal || '').toLowerCase();
        const isDisplay = desc.includes('display') || desc.includes('screen');
        const isBattery = desc.includes('battery');
        const isCamera = desc.includes('camera');
        const isBackGlass = desc.includes('back glass') || desc.includes('rear system') || desc.includes('mid');
        const resolved = resolvePartInfo(codeVal);
        if (resolved && Number(resolved.stocking_price) > 0) {
          val = Number(resolved.stocking_price) * qty;
        } else if (isDisplay) {
          val = 279 * qty;
        } else if (isBattery) {
          val = 99 * qty;
        } else if (isCamera) {
          val = 149 * qty;
        } else if (isBackGlass) {
          val = 129 * qty;
        } else {
          val = 89 * qty;
        }
      }

      if (fromVal) fromSet.add(fromVal);
      if (toVal) toSet.add(toVal);
      totalQty += qty;
      totalVal += val;

      records.push({
        id: `trf-${Date.now()}-${r}`,
        transfer_received_date: formattedDate,
        from_stock: fromVal || 'DC_MSPI-Owned',
        to_stock: toVal || 'SERVICE_HUB',
        product_code: codeVal || 'UNKNOWN',
        product_name: nameVal || 'Service Part',
        transfer_quantity: qty,
        serial_number: snVal,
        imei_number: String(row[imeiCol] || '').trim(),
        transfer_value: val
      });
    }

    if (records.length === 0) {
      return { success: false, error: 'No valid transfer records found in file.' };
    }

    const metadata = {
      fileName,
      uploadedAt: new Date().toISOString(),
      totalRows: records.length,
      totalQty,
      totalVal,
      uniqueFromCount: fromSet.size,
      uniqueToCount: toSet.size
    };

    return {
      success: true,
      records,
      metadata
    };
  } catch (err) {
    console.error('Error parsing Fixably stock transfers file:', err);
    return { success: false, error: `Failed to parse file: ${err?.message || err}` };
  }
}

/**
 * Exports Stock Transfers records to a beautifully styled Excel workbook using ExcelJS
 */
export async function exportStockTransfersToExcel(records = [], metadata = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Mobile Care Services Phils. Inc.';
  workbook.lastModifiedBy = 'MDC DC System 2';
  workbook.created = new Date();
  if (metadata?.fileName) {
    workbook.title = metadata.fileName;
  }

  const totalQty = records.reduce((sum, r) => sum + (Number(r.transfer_quantity) || 1), 0);
  const totalVal = records.reduce((sum, r) => sum + (Number(r.transfer_value) || 0), 0);

  // ── Sheet 1: Master Stock Transfers Ledger ──────────────────────────────────
  const ws1 = workbook.addWorksheet('Stock Transfers Ledger', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  // Title Banner
  ws1.mergeCells('A1:J1');
  const tCell1 = ws1.getCell('A1');
  tCell1.value = 'MOBILE CARE SERVICES PHILS. INC. — Comprehensive Stock Transfers Master Report';
  tCell1.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell1.alignment = { horizontal: 'center', vertical: 'middle' };
  ws1.getRow(1).height = 28;

  // KPI Row
  ws1.mergeCells('A2:C2');
  const k1 = ws1.getCell('A2');
  k1.value = `TOTAL RECORDS: ${records.length.toLocaleString()} transfers`;
  k1.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  k1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0284C7' } };
  k1.alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('D2:F2');
  const k2 = ws1.getCell('D2');
  k2.value = `TOTAL QUANTITY: ${totalQty.toLocaleString()} units`;
  k2.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  k2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
  k2.alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('G2:J2');
  const k3 = ws1.getCell('G2');
  k3.value = `TOTAL TRANSFER VALUATION: $${totalVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  k3.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  k3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF15803D' } };
  k3.alignment = { horizontal: 'center', vertical: 'middle' };
  ws1.getRow(2).height = 22;

  // Header Row
  const headers1 = [
    '#',
    'Transfer Received Date',
    'From Stock (Origin)',
    'To Stock (Destination)',
    'Product Code',
    'Product Name',
    'Transfer Quantity',
    'Serial Number',
    'IMEI Number',
    'Transfer Value ($)'
  ];

  const headerRow1 = ws1.addRow(headers1);
  headerRow1.height = 26;
  headerRow1.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };
  });

  records.forEach((r, idx) => {
    const qty = Number(r.transfer_quantity) || 1;
    const val = Number(r.transfer_value) || 0;
    const dRow = ws1.addRow([
      idx + 1,
      sanitizeForSpreadsheet(r.transfer_received_date || ''),
      sanitizeForSpreadsheet(r.from_stock || ''),
      sanitizeForSpreadsheet(r.to_stock || ''),
      sanitizeForSpreadsheet(r.product_code || ''),
      sanitizeForSpreadsheet(r.product_name || ''),
      qty,
      sanitizeForSpreadsheet(r.serial_number || ''),
      sanitizeForSpreadsheet(r.imei_number || ''),
      val
    ]);
    dRow.height = 20;

    dRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };

      if (cNum === 1 || cNum === 2) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 3) {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF92400E' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 4) {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF15803D' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 5) {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 6) {
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      } else if (cNum === 7) {
        cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0369A1' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 8 || cNum === 9) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === 10) {
        cell.numFmt = '$#,##0.00';
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      }
    });
  });

  // Footer Row for Sheet 1
  const footerRow1 = ws1.addRow(['TOTAL', '', '', '', '', `${records.length} Total Records`, totalQty, '', '', totalVal]);
  footerRow1.height = 24;
  footerRow1.eachCell((cell, cNum) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    if (cNum === 10) {
      cell.numFmt = '$#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
  });

  ws1.columns = [
    { width: 6 },
    { width: 16 },
    { width: 22 },
    { width: 22 },
    { width: 16 },
    { width: 34 },
    { width: 12 },
    { width: 25 },
    { width: 18 },
    { width: 16 }
  ];

  // ── Sheet 2: Route Distribution Summary ─────────────────────────────────────
  const routeMap = new Map();
  records.forEach(r => {
    const origin = r.from_stock || 'Unknown Origin';
    const dest = r.to_stock || 'Unknown Destination';
    const routeKey = `${origin} ➔ ${dest}`;
    if (!routeMap.has(routeKey)) {
      routeMap.set(routeKey, { origin, dest, shipmentsCount: 0, totalUnits: 0, totalVal: 0 });
    }
    const item = routeMap.get(routeKey);
    item.shipmentsCount += 1;
    item.totalUnits += (Number(r.transfer_quantity) || 1);
    item.totalVal += (Number(r.transfer_value) || 0);
  });

  const sortedRoutes = Array.from(routeMap.values()).sort((a, b) => b.totalUnits - a.totalUnits);

  const ws2 = workbook.addWorksheet('Route Distribution Summary', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws2.mergeCells('A1:F1');
  const tCell2 = ws2.getCell('A1');
  tCell2.value = 'MOBILE CARE SERVICES PHILS. INC. — Transfer Route Distribution & Network Volume';
  tCell2.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell2.alignment = { horizontal: 'center', vertical: 'middle' };
  ws2.getRow(1).height = 28;

  const headers2 = ['Route #', 'Origin Location', 'Destination Location', 'Shipments Count', 'Total Units Moved', 'Total Transfer Value ($)'];
  const headerRow2 = ws2.addRow(headers2);
  headerRow2.height = 26;
  headerRow2.eachCell(cell => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  sortedRoutes.forEach((route, idx) => {
    const rRow = ws2.addRow([
      idx + 1,
      sanitizeForSpreadsheet(route.origin),
      sanitizeForSpreadsheet(route.dest),
      route.shipmentsCount,
      route.totalUnits,
      route.totalVal
    ]);
    rRow.height = 20;
    rRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (cNum === 1 || cNum === 4 || cNum === 5) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 2) {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF92400E' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
      if (cNum === 3) {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF15803D' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
      if (cNum === 6) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '$#,##0.00';
      }
    });
  });

  const footerRow2 = ws2.addRow(['TOTAL', '', '', records.length, totalQty, totalVal]);
  footerRow2.height = 24;
  footerRow2.eachCell((cell, cNum) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    if (cNum === 6) {
      cell.numFmt = '$#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
  });

  ws2.columns = [
    { width: 8 },
    { width: 26 },
    { width: 26 },
    { width: 18 },
    { width: 18 },
    { width: 24 }
  ];

  // ── Sheet 3: Product & Commodity Summary ────────────────────────────────────
  const partMap = new Map();
  records.forEach(r => {
    const code = r.product_code || 'UNKNOWN';
    const name = r.product_name || 'Unspecified Part';
    const descLower = name.toLowerCase();
    let commodity = 'Component';
    if (descLower.includes('display') || descLower.includes('screen')) commodity = 'Display';
    else if (descLower.includes('battery')) commodity = 'Battery';
    else if (descLower.includes('camera') || descLower.includes('truedepth')) commodity = 'Camera';
    else if (descLower.includes('glass') || descLower.includes('back')) commodity = 'Back Glass';
    else if (descLower.includes('rear') || descLower.includes('mid') || descLower.includes('system')) commodity = 'Rear/Mid System';

    if (!partMap.has(code)) {
      partMap.set(code, { code, name, commodity, unitsMoved: 0, totalVal: 0 });
    }
    const item = partMap.get(code);
    item.unitsMoved += (Number(r.transfer_quantity) || 1);
    item.totalVal += (Number(r.transfer_value) || 0);
  });

  const sortedParts = Array.from(partMap.values()).sort((a, b) => b.unitsMoved - a.unitsMoved);

  const ws3 = workbook.addWorksheet('Product & Commodity Summary', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws3.mergeCells('A1:F1');
  const tCell3 = ws3.getCell('A1');
  tCell3.value = 'MOBILE CARE SERVICES PHILS. INC. — Transferred Parts & Commodity Summary';
  tCell3.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell3.alignment = { horizontal: 'center', vertical: 'middle' };
  ws3.getRow(1).height = 28;

  const headers3 = ['#', 'Product Code', 'Product Description', 'Commodity', 'Total Units Moved', 'Total Transferred Value ($)'];
  const headerRow3 = ws3.addRow(headers3);
  headerRow3.height = 26;
  headerRow3.eachCell(cell => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  sortedParts.forEach((part, idx) => {
    const pRow = ws3.addRow([
      idx + 1,
      sanitizeForSpreadsheet(part.code),
      sanitizeForSpreadsheet(part.name),
      sanitizeForSpreadsheet(part.commodity),
      part.unitsMoved,
      part.totalVal
    ]);
    pRow.height = 20;
    pRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (cNum === 1 || cNum === 2 || cNum === 4 || cNum === 5) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 3) cell.alignment = { horizontal: 'left', vertical: 'middle' };
      if (cNum === 6) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '$#,##0.00';
      }
    });
  });

  const footerRow3 = ws3.addRow(['TOTAL', `${sortedParts.length} Unique SKUs`, '', '', totalQty, totalVal]);
  footerRow3.height = 24;
  footerRow3.eachCell((cell, cNum) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    if (cNum === 6) {
      cell.numFmt = '$#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
  });

  ws3.columns = [
    { width: 8 },
    { width: 18 },
    { width: 36 },
    { width: 18 },
    { width: 18 },
    { width: 24 }
  ];

  // ── Sheet 4: Daily & Monthly Timeline Summary ───────────────────────────────
  const dateMap = new Map();
  records.forEach(r => {
    const rawDate = r.transfer_received_date || 'Unspecified Date';
    if (!dateMap.has(rawDate)) {
      dateMap.set(rawDate, { date: rawDate, count: 0, units: 0, val: 0 });
    }
    const dObj = dateMap.get(rawDate);
    dObj.count += 1;
    dObj.units += (Number(r.transfer_quantity) || 1);
    dObj.val += (Number(r.transfer_value) || 0);
  });

  const sortedDates = Array.from(dateMap.values()).sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const ws4 = workbook.addWorksheet('Timeline Summary', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws4.mergeCells('A1:E1');
  const tCell4 = ws4.getCell('A1');
  tCell4.value = 'MOBILE CARE SERVICES PHILS. INC. — Daily & Periodic Transfer Velocity';
  tCell4.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell4.alignment = { horizontal: 'center', vertical: 'middle' };
  ws4.getRow(1).height = 28;

  const headers4 = ['#', 'Transfer Received Date', 'Transfers Count', 'Total Units Moved', 'Total Transferred Value ($)'];
  const headerRow4 = ws4.addRow(headers4);
  headerRow4.height = 26;
  headerRow4.eachCell(cell => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  sortedDates.forEach((dItem, idx) => {
    const dRow = ws4.addRow([
      idx + 1,
      sanitizeForSpreadsheet(dItem.date),
      dItem.count,
      dItem.units,
      dItem.val
    ]);
    dRow.height = 20;
    dRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (cNum >= 1 && cNum <= 4) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 5) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '$#,##0.00';
      }
    });
  });

  const footerRow4 = ws4.addRow(['TOTAL', `${sortedDates.length} Active Days`, records.length, totalQty, totalVal]);
  footerRow4.height = 24;
  footerRow4.eachCell((cell, cNum) => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    if (cNum === 5) {
      cell.numFmt = '$#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
  });

  ws4.columns = [
    { width: 8 },
    { width: 26 },
    { width: 18 },
    { width: 18 },
    { width: 24 }
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `Stock_Transfers_Master_Report_${new Date().toISOString().split('T')[0]}.xlsx`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Exports Site Transfers & FIFO Audit Package to a multi-sheet formatted Excel workbook
 */
export async function exportSiteTransfersFifoAuditToExcel({
  records = [],
  sitesScorecard = [],
  kpis = {},
  fileName = 'MDC_Site_Transfers_FIFO_Audit_Package'
}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Mobile Care Services Phils. Inc.';
  workbook.lastModifiedBy = 'MDC DC System 2';
  workbook.created = new Date();

  const borderThin = {
    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
  };

  // ── Sheet 1: Executive Summary & Site Scorecard ─────────────────────────────
  const ws1 = workbook.addWorksheet('Branch FIFO Scorecard', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws1.mergeCells('A1:N1');
  const t1 = ws1.getCell('A1');
  t1.value = 'MOBILE CARE SERVICES PHILS. INC. — Multi-Site Stock Transfers, FIFO & DC Aging Stocks Audit';
  t1.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  t1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  t1.alignment = { horizontal: 'center', vertical: 'middle' };
  ws1.getRow(1).height = 28;

  // KPI Summary Row
  ws1.mergeCells('A2:B2');
  ws1.getCell('A2').value = `TOTAL SERIALS: ${(kpis.totalSerials || 0).toLocaleString()}`;
  ws1.getCell('A2').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  ws1.getCell('A2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0284C7' } };
  ws1.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('C2:D2');
  ws1.getCell('C2').value = `USED IN REPAIRS: ${(kpis.usedCount || 0).toLocaleString()} (${kpis.usedRate || 0}%)`;
  ws1.getCell('C2').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  ws1.getCell('C2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF15803D' } };
  ws1.getCell('C2').alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('E2:F2');
  ws1.getCell('E2').value = `IN STOCK: ${(kpis.inStockCount || 0).toLocaleString()} ($${(kpis.inStockValue || 0).toLocaleString()})`;
  ws1.getCell('E2').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  ws1.getCell('E2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD97706' } };
  ws1.getCell('E2').alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('G2:H2');
  ws1.getCell('G2').value = `FIFO COMPLIANCE: ${kpis.fifoComplianceRate || 100}% (${kpis.fifoViolationsCount || 0} Violations)`;
  ws1.getCell('G2').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  ws1.getCell('G2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: (kpis.fifoComplianceRate || 100) >= 90 ? 'FF16A34A' : 'FFDC2626' } };
  ws1.getCell('G2').alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('I2:K2');
  ws1.getCell('I2').value = `NON-MOVING: ${(kpis.nonMovingCount || 0).toLocaleString()} ($${(kpis.nonMovingValue || 0).toLocaleString()})`;
  ws1.getCell('I2').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  ws1.getCell('I2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF991B1B' } };
  ws1.getCell('I2').alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('L2:N2');
  ws1.getCell('L2').value = `SLOW-MOVING: ${(kpis.slowMovingCount || 0).toLocaleString()} ($${(kpis.slowMovingValue || 0).toLocaleString()})`;
  ws1.getCell('L2').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  ws1.getCell('L2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB45309' } };
  ws1.getCell('L2').alignment = { horizontal: 'center', vertical: 'middle' };
  ws1.getRow(2).height = 22;

  const scoreHeaders = [
    'Branch Code', 'Branch Full Name', 'Total Received', 'Used in Repairs',
    'In Stock (Unused)', 'FIFO Compliant', 'FIFO Violations', 'Compliance Rate (%)',
    'Non-Moving Units', 'Non-Moving Cost ($)', 'Slow-Moving Units', 'Slow-Moving Cost ($)',
    'Cross-Site Usages', 'In-Stock Value ($)'
  ];
  const sHeadRow = ws1.addRow(scoreHeaders);
  sHeadRow.height = 24;
  sHeadRow.eachCell(c => {
    c.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  sitesScorecard.forEach((s, idx) => {
    const row = ws1.addRow([
      sanitizeForSpreadsheet(s.code),
      sanitizeForSpreadsheet(s.name),
      s.totalReceived,
      s.usedCount,
      s.inStockCount,
      s.fifoCompliantCount,
      s.fifoViolationsCount,
      `${s.complianceRate}%`,
      s.nonMovingCount || 0,
      s.nonMovingValue || 0,
      s.slowMovingCount || 0,
      s.slowMovingValue || 0,
      s.crossSiteCount,
      s.inStockValue
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = borderThin;
      if (isAlt) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      if (cNum === 1 || cNum === 8) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        if (cNum === 8) {
          cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: s.complianceRate >= 90 ? 'FF15803D' : s.complianceRate >= 75 ? 'FFB45309' : 'FFDC2626' } };
        }
      } else if (cNum === 2) {
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      } else if (cNum === 10 || cNum === 12 || cNum === 14) {
        cell.numFmt = '$#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    });
  });

  ws1.columns = [
    { width: 14 }, { width: 38 }, { width: 15 }, { width: 16 },
    { width: 18 }, { width: 16 }, { width: 16 }, { width: 20 },
    { width: 18 }, { width: 20 }, { width: 18 }, { width: 20 },
    { width: 18 }, { width: 18 }
  ];

  // ── Sheet 2: Master Reconciliation Ledger ('KGB Used Serials') ──────────────
  const ws2 = workbook.addWorksheet('KGB Used Serials', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws2.mergeCells('A1:J1');
  const t2 = ws2.getCell('A1');
  t2.value = 'MOBILE CARE SERVICES PHILS. INC. — KGB Used Serials Master Reconciliation Ledger';
  t2.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  t2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  t2.alignment = { horizontal: 'center', vertical: 'middle' };
  ws2.getRow(1).height = 28;

  const mHeaders = [
    'Transfer Received Date', 'From Stock', 'To Stock', 'Serial Used by:',
    'Part Number', 'Part Description', 'Transferred Serial', 'Repair Closed Date',
    'Order Number', 'Remarks'
  ];
  const mHeadRow = ws2.addRow(mHeaders);
  mHeadRow.height = 24;
  mHeadRow.eachCell(c => {
    c.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  records.forEach((r, idx) => {
    const row = ws2.addRow([
      sanitizeForSpreadsheet(r.transfer_received_date),
      sanitizeForSpreadsheet(r.from_stock),
      sanitizeForSpreadsheet(r.to_stock),
      sanitizeForSpreadsheet(r.serial_used_by_label || r.gsx_location_name || ''),
      sanitizeForSpreadsheet(r.product_code),
      sanitizeForSpreadsheet(r.product_name),
      sanitizeForSpreadsheet(r.serial_number),
      sanitizeForSpreadsheet(r.repair_closed_date || ''),
      sanitizeForSpreadsheet(r.gsx_order_id || ''),
      r.remarks || (r.is_used ? (r.fifo_status.includes('VIOLATION') ? 'FIFO Violation (Older Stock Exists)' : 'FIFO Compliant') : 'In Stock')
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = borderThin;
      if (isAlt) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      if (cNum === 7) {
        cell.font = { name: 'Calibri', size: 9, bold: true };
      }
      if (cNum === 4 && r.is_cross_site_discrepancy) {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF7C3AED' } };
      }
      if (cNum === 10) {
        const isVio = r.fifo_status.includes('VIOLATION');
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: isVio ? 'FFDC2626' : r.is_used ? 'FF15803D' : 'FFD97706' } };
      }
    });
  });

  ws2.columns = [
    { width: 18 }, { width: 18 }, { width: 20 }, { width: 34 },
    { width: 16 }, { width: 32 }, { width: 22 }, { width: 18 },
    { width: 16 }, { width: 28 }
  ];

  // ── Sheet 3: Unused & Aging Stocks (In-Stock Site by Site) ──────────────────
  const unusedList = records.filter(r => !r.is_used);
  const ws3 = workbook.addWorksheet('DC Aging Stocks (Unused)', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws3.mergeCells('A1:I1');
  const t3 = ws3.getCell('A1');
  t3.value = `MOBILE CARE SERVICES PHILS. INC. — DC Aging Stocks (Non-Moving & Slow-Moving) (${unusedList.length.toLocaleString()} Units)`;
  t3.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  t3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD97706' } };
  t3.alignment = { horizontal: 'center', vertical: 'middle' };
  ws3.getRow(1).height = 28;

  const uHeaders = [
    'Holding Site', 'Part Number', 'Part Description', 'Serial Number',
    'Received Date', 'Days In Stock', 'Excel Aging Status', 'Aging Category', 'Cost (Stock Price $)'
  ];
  const uHeadRow = ws3.addRow(uHeaders);
  uHeadRow.height = 24;
  uHeadRow.eachCell(c => {
    c.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  unusedList.forEach((r, idx) => {
    const row = ws3.addRow([
      sanitizeForSpreadsheet(r.current_site.name),
      sanitizeForSpreadsheet(r.product_code),
      sanitizeForSpreadsheet(r.product_name),
      sanitizeForSpreadsheet(r.serial_number),
      sanitizeForSpreadsheet(r.transfer_received_date),
      r.days_in_stock,
      r.aging_status_label || 'Active (<31d)',
      r.aging_bucket,
      r.unit_price
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = borderThin;
      if (isAlt) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      if (cNum === 4) cell.font = { name: 'Calibri', size: 9, bold: true };
      if (cNum === 7 && r.aging_category === 'NON_MOVING') {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFDC2626' } };
      } else if (cNum === 7 && r.aging_category === 'SLOW_MOVING') {
        cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFB45309' } };
      }
      if (cNum === 9) {
        cell.numFmt = '$#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      }
    });
  });

  ws3.columns = [
    { width: 32 }, { width: 14 }, { width: 32 }, { width: 22 },
    { width: 14 }, { width: 14 }, { width: 24 }, { width: 20 }, { width: 20 }
  ];

  // ── Sheet 4: FIFO Violations Audit ──────────────────────────────────────────
  const violationList = records.filter(r => r.fifo_status.includes('VIOLATION'));
  const ws4 = workbook.addWorksheet('FIFO Violations Audit', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws4.mergeCells('A1:J1');
  const t4 = ws4.getCell('A1');
  t4.value = `MOBILE CARE SERVICES PHILS. INC. — Out-of-Order FIFO Violations Log (${violationList.length.toLocaleString()} Violations)`;
  t4.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  t4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDC2626' } };
  t4.alignment = { horizontal: 'center', vertical: 'middle' };
  ws4.getRow(1).height = 28;

  const fHeaders = [
    'Site Location', 'Part Number', 'Part Description', 'Consumed Serial',
    'Received Date', 'Repair Closed Date', 'Violation Type', 'Bypassed Older Serial(s)', 'Older Received Date', 'Older Idle Days'
  ];
  const fHeadRow = ws4.addRow(fHeaders);
  fHeadRow.height = 24;
  fHeadRow.eachCell(c => {
    c.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  violationList.forEach((r, idx) => {
    const firstReason = (r.fifo_violation_reasons && r.fifo_violation_reasons[0]) || {};
    const olderSerialsStr = (r.fifo_violation_reasons || []).map(o => o.olderSerial).join(', ');
    const row = ws4.addRow([
      sanitizeForSpreadsheet(r.current_site.name),
      sanitizeForSpreadsheet(r.product_code),
      sanitizeForSpreadsheet(r.product_name),
      sanitizeForSpreadsheet(r.serial_number),
      sanitizeForSpreadsheet(r.transfer_received_date),
      sanitizeForSpreadsheet(r.repair_closed_date),
      r.remarks || 'FIFO Violation (Older Stock Exists)',
      sanitizeForSpreadsheet(olderSerialsStr || '—'),
      sanitizeForSpreadsheet(firstReason.olderArrival || '—'),
      firstReason.olderDaysInStock || '—'
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = borderThin;
      if (isAlt) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      if (cNum === 4 || cNum === 8) cell.font = { name: 'Calibri', size: 9, bold: true };
      if (cNum === 7) cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFDC2626' } };
    });
  });

  ws4.columns = [
    { width: 32 }, { width: 14 }, { width: 32 }, { width: 22 },
    { width: 14 }, { width: 18 }, { width: 28 }, { width: 26 }, { width: 18 }, { width: 16 }
  ];

  // ── Sheet 5: Cross-Site Usage Mismatches ───────────────────────────────────
  const crossSiteList = records.filter(r => r.is_cross_site_discrepancy);
  const ws5 = workbook.addWorksheet('Cross-Site Mismatches', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws5.mergeCells('A1:H1');
  const t5 = ws5.getCell('A1');
  t5.value = `MOBILE CARE SERVICES PHILS. INC. — Cross-Site Consumption Mismatches (${crossSiteList.length.toLocaleString()} Records)`;
  t5.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  t5.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7C3AED' } };
  t5.alignment = { horizontal: 'center', vertical: 'middle' };
  ws5.getRow(1).height = 28;

  const dHeaders = [
    'Serial Number', 'Part Number', 'Part Description', 'Transferred Destination',
    'Serial Used by: (Excel Col D)', 'Transfer Received Date', 'Repair Closed Date', 'GSX Order #'
  ];
  const dHeadRow = ws5.addRow(dHeaders);
  dHeadRow.height = 24;
  dHeadRow.eachCell(c => {
    c.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  crossSiteList.forEach((r, idx) => {
    const row = ws5.addRow([
      sanitizeForSpreadsheet(r.serial_number),
      sanitizeForSpreadsheet(r.product_code),
      sanitizeForSpreadsheet(r.product_name),
      sanitizeForSpreadsheet(r.to_stock),
      sanitizeForSpreadsheet(r.serial_used_by_label || r.gsx_location_name),
      sanitizeForSpreadsheet(r.transfer_received_date),
      sanitizeForSpreadsheet(r.repair_closed_date),
      sanitizeForSpreadsheet(r.gsx_order_id)
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = borderThin;
      if (isAlt) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      if (cNum === 1) cell.font = { name: 'Calibri', size: 9, bold: true };
      if (cNum === 5) cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF7C3AED' } };
    });
  });

  ws5.columns = [
    { width: 22 }, { width: 14 }, { width: 32 }, { width: 24 },
    { width: 36 }, { width: 16 }, { width: 18 }, { width: 16 }
  ];

  // ── Sheets 6+: 26 Individual PMG Branch Monitoring Sheets (BHS..LAN) ────────
  // Matches the exact 4-table side-by-side layout of 'FIFO & (DC stocks only) Aging Stocks  Monitoring.xlsx'
  sitesScorecard.forEach(site => {
    const siteRecords = site.ledgerRows || records.filter(r => r.current_site.code === site.code);
    if (!siteRecords.length) return;

    const violationRows = site.violationRows || siteRecords.filter(r => r.fifo_status.includes('VIOLATION'));
    const nonMovingRows = site.nonMovingRows || siteRecords.filter(r => r.aging_category === 'NON_MOVING');
    const slowMovingRows = site.slowMovingRows || siteRecords.filter(r => r.aging_category === 'SLOW_MOVING');

    const safeSheetName = site.code.substring(0, 31);
    const wsSite = workbook.addWorksheet(safeSheetName, {
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
    });

    // Row 1: 4 Side-by-Side Table Headers (A:J, L:T, V:AA, AD:AI)
    const headerRowValues = new Array(35).fill('');
    // Table 1 (Cols 1-10: A-J)
    const t1Headers = [
      'Transfer Received Date', 'To Stock', 'Serial Used by:', 'Part Number',
      'Part Description', 'Tranferred Serial', 'Repair Closed Date', 'Order Number',
      'Remarks', 'Status'
    ];
    t1Headers.forEach((h, i) => { headerRowValues[i] = h; });

    // Table 2 (Cols 12-20: L-T)
    const t2Headers = [
      'Transfer Received Date', 'To Stock', 'Serial Used by:', 'Part Number',
      'Part Description', 'Tranferred Serial', 'Repair Closed Date', 'Order Number', 'Remarks'
    ];
    t2Headers.forEach((h, i) => { headerRowValues[11 + i] = h; });

    // Table 3 (Cols 22-27: V-AA — Non-Moving)
    const t3Headers = [
      'Transfer Received Date', 'To Stock', 'Part Number', 'Part Description',
      'Tranferred Serial', 'Non-Moving', 'Cost (Stock Price)'
    ];
    t3Headers.forEach((h, i) => { headerRowValues[20 + i] = h; });

    // Table 4 (Cols 29-35: AC-AI — Slow-Moving)
    const t4Headers = [
      'Transfer Received Date', 'To Stock', 'Part Number', 'Part Description',
      'Tranferred Serial', 'Slow-Moving', 'Cost (Stock Price)'
    ];
    t4Headers.forEach((h, i) => { headerRowValues[28 + i] = h; });

    const bHeadRow = wsSite.addRow(headerRowValues);
    bHeadRow.height = 24;
    bHeadRow.eachCell({ includeEmpty: false }, (c, colNum) => {
      if (!c.value) return;
      c.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      let bg = 'FF1E293B';
      if (colNum >= 12 && colNum <= 20) bg = 'FFDC2626';
      else if (colNum >= 21 && colNum <= 27) bg = 'FF991B1B';
      else if (colNum >= 29 && colNum <= 35) bg = 'FFB45309';
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
      c.alignment = { horizontal: 'center', vertical: 'middle' };
    });

    const maxDataRows = Math.max(
      siteRecords.length,
      violationRows.length,
      nonMovingRows.length + 1,
      slowMovingRows.length + 1
    );

    for (let idx = 0; idx < maxDataRows; idx++) {
      const rowVals = new Array(35).fill('');
      const r1 = siteRecords[idx];
      if (r1) {
        rowVals[0] = sanitizeForSpreadsheet(r1.transfer_received_date);
        rowVals[1] = sanitizeForSpreadsheet(r1.to_stock);
        rowVals[2] = sanitizeForSpreadsheet(r1.serial_used_by_label || r1.gsx_location_name || '');
        rowVals[3] = sanitizeForSpreadsheet(r1.product_code);
        rowVals[4] = sanitizeForSpreadsheet(r1.product_name);
        rowVals[5] = sanitizeForSpreadsheet(r1.serial_number);
        rowVals[6] = sanitizeForSpreadsheet(r1.repair_closed_date || '');
        rowVals[7] = sanitizeForSpreadsheet(r1.gsx_order_id || '');
        rowVals[8] = r1.remarks || (r1.is_used ? (r1.fifo_status.includes('VIOLATION') ? 'FIFO Violation (Older Stock Exists)' : 'FIFO Compliant') : 'In Stock');
        rowVals[9] = r1.aging_status_label || '';
      }

      const r2 = violationRows[idx];
      if (r2) {
        rowVals[11] = sanitizeForSpreadsheet(r2.transfer_received_date);
        rowVals[12] = sanitizeForSpreadsheet(r2.to_stock);
        rowVals[13] = sanitizeForSpreadsheet(r2.serial_used_by_label || r2.gsx_location_name || '');
        rowVals[14] = sanitizeForSpreadsheet(r2.product_code);
        rowVals[15] = sanitizeForSpreadsheet(r2.product_name);
        rowVals[16] = sanitizeForSpreadsheet(r2.serial_number);
        rowVals[17] = sanitizeForSpreadsheet(r2.repair_closed_date || '');
        rowVals[18] = sanitizeForSpreadsheet(r2.gsx_order_id || '');
        rowVals[19] = r2.remarks || 'FIFO Violation (Older Stock Exists)';
      }

      const r3 = nonMovingRows[idx];
      if (r3) {
        rowVals[20] = sanitizeForSpreadsheet(r3.transfer_received_date);
        rowVals[21] = sanitizeForSpreadsheet(r3.to_stock);
        rowVals[22] = sanitizeForSpreadsheet(r3.product_code);
        rowVals[23] = sanitizeForSpreadsheet(r3.product_name);
        rowVals[24] = sanitizeForSpreadsheet(r3.serial_number);
        rowVals[25] = r3.aging_status_label || '';
        rowVals[26] = r3.unit_price || 0;
      } else if (idx === nonMovingRows.length && nonMovingRows.length > 0) {
        rowVals[25] = 'TOTAL COST';
        rowVals[26] = site.nonMovingValue || 0;
      }

      const r4 = slowMovingRows[idx];
      if (r4) {
        rowVals[28] = sanitizeForSpreadsheet(r4.transfer_received_date);
        rowVals[29] = sanitizeForSpreadsheet(r4.to_stock);
        rowVals[30] = sanitizeForSpreadsheet(r4.product_code);
        rowVals[31] = sanitizeForSpreadsheet(r4.product_name);
        rowVals[32] = sanitizeForSpreadsheet(r4.serial_number);
        rowVals[33] = r4.aging_status_label || '';
        rowVals[34] = r4.unit_price || 0;
      } else if (idx === slowMovingRows.length && slowMovingRows.length > 0) {
        rowVals[33] = 'TOTAL COST';
        rowVals[34] = site.slowMovingValue || 0;
      }

      const row = wsSite.addRow(rowVals);
      row.height = 19;
      row.eachCell({ includeEmpty: false }, (cell, cNum) => {
        cell.font = { name: 'Arial', size: 8.5 };
        cell.border = borderThin;
        if (cNum === 6 || cNum === 17 || cNum === 25 || cNum === 33) {
          cell.font = { name: 'Calibri', size: 8.5, bold: true };
        }
        if (cNum === 9 && String(cell.value).includes('Violation')) {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FFDC2626' } };
        }
        if (cNum === 10 && String(cell.value).startsWith('Non-Moving')) {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FFDC2626' } };
        } else if (cNum === 10 && String(cell.value).startsWith('Slow-Moving')) {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FFB45309' } };
        }
        if (cNum === 27 || cNum === 35) {
          cell.numFmt = '$#,##0.00';
          cell.font = { name: 'Arial', size: 8.5, bold: true };
        }
      });
    }
  });

  // Write and download
  if (typeof document !== 'undefined') {
    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const safeBaseName = fileName.replace(/[^a-zA-Z0-9_-]/g, '_');
    link.download = `${safeBaseName}_${new Date().toISOString().split('T')[0]}.xlsx`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  } else {
    const safeBaseName = fileName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const outPath = `${safeBaseName}.xlsx`;
    await workbook.xlsx.writeFile(outPath);
  }
}

/**
 * Downloads a sample template for Fixably Stock Transfers
 */
export function downloadSampleStockTransfersTemplate(format = 'xlsx') {
  const sample = [
    {
      'Transfer Received Date': '2026-06-08',
      'From Stock': 'VER_Repair',
      'To Stock': 'VER_MSPI-Owned',
      'Product Code': '661-21996',
      'Product Name': 'Battery, iPhone 13 Pro',
      'Transfer Quantity': 1,
      'Serial Number': 'F8Y5286C0GP13RHCF',
      'IMEI Number': '',
      'Transfer Value': 46
    },
    {
      'Transfer Received Date': '2026-06-08',
      'From Stock': 'GL5_MSPI-Owned',
      'To Stock': 'NES_MSPI-Owned',
      'Product Code': '661-05755',
      'Product Name': 'Battery, iPhone 7 Plus',
      'Transfer Quantity': 1,
      'Serial Number': 'F8Y416202VFH86CBA',
      'IMEI Number': '',
      'Transfer Value': 69
    }
  ];

  const ws = XLSX.utils.json_to_sheet(sample);
  if (format === 'csv') {
    const csv = XLSX.utils.sheet_to_csv(ws);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Reports_Stock_Transfers_Template.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } else {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Stock Transfers');
    XLSX.writeFile(wb, 'Reports_Stock_Transfers_Template.xlsx');
  }
}

/**
 * Export Comprehensive Multi-Tab Forecasting Report to Excel
 */
export async function exportForecastingReportToExcel(forecastItems = [], siteAllocations = [], metadata = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Mobile Care Services Phils. Inc.';
  workbook.lastModifiedBy = 'MDC DC System 2';
  workbook.created = new Date();
  const periodLabel = metadata?.periodLabel || 'September 2026';
  const rawAllocations = metadata?.allocations || [];
  const serviceBranches = metadata?.serviceBranches || siteAllocations || [];

  const resolveStockPrice = (item) => {
    if (!item) return 100;
    if (typeof item.stocking_price === 'number' && item.stocking_price > 0) return item.stocking_price;
    const desc = String(item.description || item.part_name || '').toLowerCase();
    if (desc.includes('display')) return 279;
    if (desc.includes('battery')) return 89;
    if (desc.includes('camera')) return 129;
    if (desc.includes('glass') || desc.includes('back')) return 99;
    if (desc.includes('rear') || desc.includes('mid')) return 119;
    return 100;
  };

  const getCommodityName = (item) => {
    if (item.category_name) return item.category_name;
    const desc = String(item.description || item.part_name || '').toLowerCase();
    if (desc.includes('display')) return 'Display';
    if (desc.includes('battery')) return 'Battery';
    if (desc.includes('camera')) return 'Camera';
    if (desc.includes('glass') || desc.includes('back')) return 'Back Glass';
    if (desc.includes('rear') || desc.includes('mid')) return 'Mid/Rear System';
    return item.part_number?.startsWith('661-') ? 'Apple Part' : 'Component';
  };

  // Determine history months dynamically
  let maxHistoryLength = 0;
  forecastItems.forEach(item => {
    if (Array.isArray(item.ytd_monthly_counts) && item.ytd_monthly_counts.length > 0) {
      maxHistoryLength = Math.max(maxHistoryLength, item.ytd_monthly_counts.length);
    }
  });

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const historyMonths = (Array.isArray(metadata?.historyMonths) && metadata.historyMonths.length > 0)
    ? metadata.historyMonths
    : (maxHistoryLength > 0 ? MONTH_NAMES.slice(0, maxHistoryLength) : ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug']);

  const totalForecastUnits = forecastItems.reduce((s, it) => s + (it.final_forecast ?? it.computed_forecast ?? 0), 0);
  const totalValuation = forecastItems.reduce((s, it) => {
    const qty = it.final_forecast ?? it.computed_forecast ?? 0;
    const price = resolveStockPrice(it);
    return s + (qty * price);
  }, 0);

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 1: Master Forecast Ledger
  // ══════════════════════════════════════════════════════════════════════════
  const ws1 = workbook.addWorksheet('Forecast Master Ledger', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  // Calculate Column Count
  // 4 info cols + historyMonths.length + 5 forecast/stat cols + 2 price cols
  const lastColNum1 = 4 + historyMonths.length + 5 + 2;

  function getColLetter(colIndex) {
    let temp, letter = '';
    while (colIndex > 0) {
      temp = (colIndex - 1) % 26;
      letter = String.fromCharCode(temp + 65) + letter;
      colIndex = Math.floor((colIndex - temp - 1) / 26);
    }
    return letter;
  }
  const lastColLetter1 = getColLetter(lastColNum1);

  // Title Banner
  ws1.mergeCells(`A1:${lastColLetter1}1`);
  const tCell1 = ws1.getCell('A1');
  tCell1.value = `MOBILE CARE SERVICES PHILS. INC. — Fixably Master Demand Forecasting Report (${periodLabel})`;
  tCell1.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell1.alignment = { horizontal: 'center', vertical: 'middle' };
  ws1.getRow(1).height = 28;

  // KPI Row
  ws1.mergeCells('A2:D2');
  const k1 = ws1.getCell('A2');
  k1.value = `TOTAL PART MODELS: ${forecastItems.length.toLocaleString()} SKUs`;
  k1.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  k1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0284C7' } };
  k1.alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells('E2:H2');
  const k2 = ws1.getCell('E2');
  k2.value = `TOTAL RECOMMENDED FORECAST: ${totalForecastUnits.toLocaleString()} units`;
  k2.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  k2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
  k2.alignment = { horizontal: 'center', vertical: 'middle' };

  ws1.mergeCells(`I2:${lastColLetter1}2`);
  const k3 = ws1.getCell('I2');
  k3.value = `PROJECTED STOCK VALUATION: $${totalValuation.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  k3.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
  k3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF15803D' } };
  k3.alignment = { horizontal: 'center', vertical: 'middle' };
  ws1.getRow(2).height = 22;

  const headers1 = [
    'Part Number',
    'Description',
    'iPhone Model',
    'Commodity',
    ...historyMonths.map(m => `${m} Actuals`),
    'Base Forecast',
    'Admin Override',
    'Final Recommended Order',
    'Safety Buffer Units',
    'Growth Trend %',
    'Stocking Price ($)',
    'Total Valuation ($)'
  ];

  const headerRow1 = ws1.addRow(headers1);
  headerRow1.height = 26;
  headerRow1.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };
  });

  forecastItems.forEach((it) => {
    const rawCounts = it.ytd_monthly_counts || [];
    const monthlyVals = historyMonths.map((_, idx) => {
      return (idx < rawCounts.length) ? (Number(rawCounts[idx]) || 0) : 0;
    });

    const base = it.computed_forecast ?? 0;
    const override = it.admin_override ?? '';
    const finalVal = it.final_forecast ?? base;
    const safetyBuffer = it.safety_buffer ?? (it.reorder_point ? Math.max(0, it.reorder_point - base) : Math.round(finalVal * 0.15));
    const growthTrend = it.growth_rate !== undefined ? `${(it.growth_rate * 100).toFixed(1)}%` : '0.0%';
    const price = resolveStockPrice(it);
    const cost = finalVal * price;

    const row = ws1.addRow([
      sanitizeForSpreadsheet(it.part_number || ''),
      sanitizeForSpreadsheet(it.description || ''),
      sanitizeForSpreadsheet(it.iphone_model || ''),
      sanitizeForSpreadsheet(getCommodityName(it)),
      ...monthlyVals,
      base,
      override,
      finalVal,
      safetyBuffer,
      growthTrend,
      price,
      cost
    ]);
    row.height = 20;

    row.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      // Center align month columns and forecast numbers
      const monthStart = 5;
      const monthEnd = 4 + historyMonths.length;
      if (cNum >= monthStart && cNum <= (monthEnd + 4)) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum === monthEnd + 5) { // Growth Trend
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cNum >= monthEnd + 6) { // Price and Cost
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '$#,##0.00';
      }
    });
  });

  // Footer Row for Sheet 1
  const footerValues1 = [
    'TOTAL',
    `${forecastItems.length} Total SKUs`,
    '',
    '',
    ...historyMonths.map((_, mIdx) => {
      return forecastItems.reduce((sum, it) => {
        const counts = it.ytd_monthly_counts || [];
        return sum + (mIdx < counts.length ? (Number(counts[mIdx]) || 0) : 0);
      }, 0);
    }),
    forecastItems.reduce((s, it) => s + (it.computed_forecast ?? 0), 0),
    '',
    totalForecastUnits,
    forecastItems.reduce((s, it) => s + (it.safety_buffer || 0), 0),
    '',
    '',
    totalValuation
  ];
  const footerRow1 = ws1.addRow(footerValues1);
  footerRow1.height = 24;
  footerRow1.eachCell((cell, cNum) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    if (cNum === lastColNum1) {
      cell.numFmt = '$#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    }
  });

  // Dynamic Column Widths for Sheet 1
  const colWidths1 = [
    { width: 15 }, // PN
    { width: 32 }, // Desc
    { width: 22 }, // Model
    { width: 16 }  // Commodity
  ];
  historyMonths.forEach(() => colWidths1.push({ width: 11 }));
  colWidths1.push(
    { width: 14 }, // Base
    { width: 14 }, // Override
    { width: 22 }, // Final
    { width: 16 }, // Buffer
    { width: 14 }, // Trend %
    { width: 16 }, // Price
    { width: 20 }  // Valuation
  );
  ws1.columns = colWidths1;

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 2: Service Branch Demand Distribution
  // ══════════════════════════════════════════════════════════════════════════
  if (siteAllocations && siteAllocations.length > 0) {
    const ws2 = workbook.addWorksheet('Branch Demand Matrix', {
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
    });

    ws2.mergeCells('A1:G1');
    const tCell2 = ws2.getCell('A1');
    tCell2.value = `MOBILE CARE SERVICES PHILS. INC. — Service Branch Demand Distribution (${periodLabel})`;
    tCell2.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
    tCell2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    tCell2.alignment = { horizontal: 'center', vertical: 'middle' };
    ws2.getRow(1).height = 28;

    const headers2 = ['#', 'Branch Code', 'Branch Name', 'Region', 'Total Forecast Units', 'Projected Stock Value ($)', '% Share of DC Demand'];
    const hRow2 = ws2.addRow(headers2);
    hRow2.height = 26;
    hRow2.eachCell((cell) => {
      cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    });

    siteAllocations.forEach((site, idx) => {
      const row = ws2.addRow([
        idx + 1,
        sanitizeForSpreadsheet(site.code || ''),
        sanitizeForSpreadsheet(site.name || ''),
        sanitizeForSpreadsheet(site.region || 'Metro Manila'),
        site.totalUnits || 0,
        site.totalVal || 0,
        ((site.pct || 0) / 100)
      ]);
      row.height = 20;
      row.eachCell({ includeEmpty: true }, (cell, cNum) => {
        cell.font = { name: 'Arial', size: 9 };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
        };
        if (cNum === 1 || cNum === 2 || cNum === 4 || cNum === 5) cell.alignment = { horizontal: 'center', vertical: 'middle' };
        if (cNum === 3) cell.alignment = { horizontal: 'left', vertical: 'middle' };
        if (cNum === 6) {
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
          cell.numFmt = '$#,##0.00';
        }
        if (cNum === 7) {
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
          cell.numFmt = '0.0%';
        }
      });
    });

    const sumBranchUnits = siteAllocations.reduce((s, it) => s + (it.totalUnits || 0), 0);
    const sumBranchVal = siteAllocations.reduce((s, it) => s + (it.totalVal || 0), 0);
    const footerRow2 = ws2.addRow(['TOTAL', `${siteAllocations.length} Sites`, 'Nationwide Network', '', sumBranchUnits, sumBranchVal, 1.0]);
    footerRow2.height = 24;
    footerRow2.eachCell((cell, cNum) => {
      cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      if (cNum === 6) {
        cell.numFmt = '$#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else if (cNum === 7) {
        cell.numFmt = '0.0%';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    });

    ws2.columns = [
      { width: 6 },
      { width: 16 },
      { width: 34 },
      { width: 18 },
      { width: 20 },
      { width: 24 },
      { width: 22 }
    ];
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 3: SKU Branch Allocation Cross-Tab Matrix (All 26 Service Branches)
  // ══════════════════════════════════════════════════════════════════════════
  if (serviceBranches && serviceBranches.length > 0) {
    const ws3 = workbook.addWorksheet('SKU Branch Allocation Matrix', {
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      views: [{ state: 'frozen', xSplit: 4, ySplit: 3 }]
    });

    const branchList = serviceBranches.filter(s => s.code !== 'DC' && !s.code?.includes('CENTRAL'));
    const totalBranchCols = 4 + branchList.length + 2;
    const lastColLetter3 = getColLetter(totalBranchCols);

    // Title
    ws3.mergeCells(`A1:${lastColLetter3}1`);
    const tCell3 = ws3.getCell('A1');
    tCell3.value = `MOBILE CARE SERVICES PHILS. INC. — SKU × Service Branch Allocation Matrix (${periodLabel})`;
    tCell3.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
    tCell3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    tCell3.alignment = { horizontal: 'center', vertical: 'middle' };
    ws3.getRow(1).height = 28;

    // Subtitle Row
    ws3.mergeCells(`A2:${lastColLetter3}2`);
    const subCell3 = ws3.getCell('A2');
    subCell3.value = `Complete Nationwide Hub Allocation Matrix across ${branchList.length} Service Branches • Part-by-Part Inventory Distribution`;
    subCell3.font = { name: 'Arial', size: 9.5, italic: true, color: { argb: 'FF94A3B8' } };
    subCell3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    subCell3.alignment = { horizontal: 'center', vertical: 'middle' };
    ws3.getRow(2).height = 18;

    // Headers
    const headers3 = [
      'Part Number',
      'Description',
      'iPhone Model',
      'Commodity',
      ...branchList.map(b => b.code || b.name),
      'Total Allocated Units',
      'Total Stock Value ($)'
    ];

    const hRow3 = ws3.addRow(headers3);
    hRow3.height = 26;
    hRow3.eachCell((cell, cNum) => {
      cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cNum > 4 && cNum <= 4 + branchList.length ? 'FF0284C7' : 'FF0F172A' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF334155' } },
        bottom: { style: 'medium', color: { argb: 'FF0284C7' } },
        left: { style: 'thin', color: { argb: 'FF334155' } },
        right: { style: 'thin', color: { argb: 'FF334155' } }
      };
    });

    // Map allocations by part_number for fast lookup
    const allocByPart = new Map();
    rawAllocations.forEach(a => {
      if (a.part_number) allocByPart.set(a.part_number, a);
    });

    const branchTotals = new Array(branchList.length).fill(0);
    let matrixGrandAllocUnits = 0;
    let matrixGrandAllocVal = 0;

    forecastItems.forEach(it => {
      const pn = it.part_number || '';
      const allocRecord = allocByPart.get(pn);
      const siteQtys = allocRecord?.site_quantities || it.site_quantities || {};
      const finalForecastVal = it.final_forecast ?? it.computed_forecast ?? 0;
      const price = resolveStockPrice(it);

      let rowAllocUnits = 0;
      const branchQtyVals = branchList.map((b, bIdx) => {
        let q = Number(siteQtys[b.id] ?? siteQtys[b.code] ?? 0);
        // If site_quantities is empty but final forecast > 0, estimate based on site share
        if (q === 0 && finalForecastVal > 0 && (!siteQtys || Object.keys(siteQtys).length === 0)) {
          const weight = (b.pct ? b.pct / 100 : 1 / branchList.length);
          q = Math.max(0, Math.round(finalForecastVal * weight));
        }
        rowAllocUnits += q;
        branchTotals[bIdx] += q;
        return q;
      });

      // If sum of branches is 0 but final forecast exists, assign total
      const totalUnitsRow = rowAllocUnits > 0 ? rowAllocUnits : finalForecastVal;
      const totalValRow = totalUnitsRow * price;
      matrixGrandAllocUnits += totalUnitsRow;
      matrixGrandAllocVal += totalValRow;

      const dRow = ws3.addRow([
        sanitizeForSpreadsheet(pn),
        sanitizeForSpreadsheet(it.description || ''),
        sanitizeForSpreadsheet(it.iphone_model || ''),
        sanitizeForSpreadsheet(getCommodityName(it)),
        ...branchQtyVals,
        totalUnitsRow,
        totalValRow
      ]);
      dRow.height = 20;

      dRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
        cell.font = { name: 'Arial', size: 8.5 };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
        };
        if (cNum === 1 || cNum === 4) cell.alignment = { horizontal: 'center', vertical: 'middle' };
        if (cNum === 2 || cNum === 3) cell.alignment = { horizontal: 'left', vertical: 'middle' };
        if (cNum > 4 && cNum <= 4 + branchList.length) {
          const val = Number(cell.value) || 0;
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          if (val > 0) {
            cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FF15803D' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
          }
        }
        if (cNum === 4 + branchList.length + 1) {
          cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0369A1' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0F2FE' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        }
        if (cNum === 4 + branchList.length + 2) {
          cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
          cell.alignment = { horizontal: 'right', vertical: 'middle' };
          cell.numFmt = '$#,##0.00';
        }
      });
    });

    // Footer row
    const footerVals3 = [
      'TOTAL',
      `${forecastItems.length} SKUs`,
      'Nationwide Matrix',
      '',
      ...branchTotals,
      matrixGrandAllocUnits,
      matrixGrandAllocVal
    ];
    const footerRow3 = ws3.addRow(footerVals3);
    footerRow3.height = 24;
    footerRow3.eachCell((cell, cNum) => {
      cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      if (cNum === totalBranchCols) {
        cell.numFmt = '$#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    });

    const colWidths3 = [
      { width: 15 },
      { width: 30 },
      { width: 20 },
      { width: 16 }
    ];
    branchList.forEach(() => colWidths3.push({ width: 10 }));
    colWidths3.push({ width: 18 }, { width: 22 });
    ws3.columns = colWidths3;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 4: Commodity & Model Summary
  // ══════════════════════════════════════════════════════════════════════════
  const ws4 = workbook.addWorksheet('Commodity & Model Summary', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws4.mergeCells('A1:F1');
  const tCell4 = ws4.getCell('A1');
  tCell4.value = `MOBILE CARE SERVICES PHILS. INC. — Commodity & iPhone Model Family Portfolio (${periodLabel})`;
  tCell4.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell4.alignment = { horizontal: 'center', vertical: 'middle' };
  ws4.getRow(1).height = 28;

  // Table 1: Commodity Grouping
  const commMap = new Map();
  forecastItems.forEach(it => {
    const cName = getCommodityName(it);
    const qty = it.final_forecast ?? it.computed_forecast ?? 0;
    const val = qty * resolveStockPrice(it);
    if (!commMap.has(cName)) {
      commMap.set(cName, { name: cName, count: 0, units: 0, val: 0 });
    }
    const cObj = commMap.get(cName);
    cObj.count += 1;
    cObj.units += qty;
    cObj.val += val;
  });

  const commHeaders = ['Commodity Group', 'Total SKUs', 'Recommended Forecast Units', '% Share of Units', 'Projected Valuation ($)', '% Share of Valuation'];
  const cHeadRow = ws4.addRow(commHeaders);
  cHeadRow.height = 26;
  cHeadRow.eachCell(cell => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0284C7' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  Array.from(commMap.values()).sort((a, b) => b.units - a.units).forEach(c => {
    const cRow = ws4.addRow([
      c.name,
      c.count,
      c.units,
      totalForecastUnits > 0 ? (c.units / totalForecastUnits) : 0,
      c.val,
      totalValuation > 0 ? (c.val / totalValuation) : 0
    ]);
    cRow.height = 20;
    cRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (cNum === 1) cell.alignment = { horizontal: 'left', vertical: 'middle' };
      if (cNum === 2 || cNum === 3) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 4 || cNum === 6) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '0.0%';
      }
      if (cNum === 5) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '$#,##0.00';
      }
    });
  });

  ws4.addRow([]); // Blank spacer row

  // Table 2: Model Family Breakdown
  const modelMap = new Map();
  forecastItems.forEach(it => {
    const mName = it.iphone_model || it.description?.match(/iPhone\s+[0-9]+(?:\s+(?:Pro|Max|Plus|mini|e))*/i)?.[0] || 'Other Models';
    const qty = it.final_forecast ?? it.computed_forecast ?? 0;
    const val = qty * resolveStockPrice(it);
    if (!modelMap.has(mName)) {
      modelMap.set(mName, { name: mName, count: 0, units: 0, val: 0 });
    }
    const mObj = modelMap.get(mName);
    mObj.count += 1;
    mObj.units += qty;
    mObj.val += val;
  });

  const mHeadRow = ws4.addRow(['iPhone Model Family', 'Total SKUs', 'Recommended Forecast Units', '% Share of Units', 'Projected Valuation ($)', '% Share of Valuation']);
  mHeadRow.height = 26;
  mHeadRow.eachCell(cell => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  Array.from(modelMap.values()).sort((a, b) => b.units - a.units).forEach(m => {
    const mRow = ws4.addRow([
      m.name,
      m.count,
      m.units,
      totalForecastUnits > 0 ? (m.units / totalForecastUnits) : 0,
      m.val,
      totalValuation > 0 ? (m.val / totalValuation) : 0
    ]);
    mRow.height = 20;
    mRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (cNum === 1) cell.alignment = { horizontal: 'left', vertical: 'middle' };
      if (cNum === 2 || cNum === 3) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 4 || cNum === 6) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '0.0%';
      }
      if (cNum === 5) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        cell.numFmt = '$#,##0.00';
      }
    });
  });

  ws4.columns = [
    { width: 28 },
    { width: 16 },
    { width: 24 },
    { width: 18 },
    { width: 24 },
    { width: 18 }
  ];

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 5: Forecast vs Actual Backtesting Audit
  // ══════════════════════════════════════════════════════════════════════════
  const ws5 = workbook.addWorksheet('Forecast vs Actual Audit', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });

  ws5.mergeCells('A1:G1');
  const tCell5 = ws5.getCell('A1');
  tCell5.value = `MOBILE CARE SERVICES PHILS. INC. — Prior Period Demand Forecast vs Actual Accuracy Audit`;
  tCell5.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tCell5.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tCell5.alignment = { horizontal: 'center', vertical: 'middle' };
  ws5.getRow(1).height = 28;

  const headers5 = [
    '#',
    'Part Number',
    'Description',
    'Prior Month Actual Demand',
    'Prior Month Predicted Forecast',
    'Variance (Actual vs Forecast)',
    'Accuracy Status'
  ];
  const hRow5 = ws5.addRow(headers5);
  hRow5.height = 26;
  hRow5.eachCell(cell => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  forecastItems.forEach((it, idx) => {
    const rawCounts = it.ytd_monthly_counts || [];
    let priorActual = 0;
    let priorForecast = 0;
    if (rawCounts.length >= 2) {
      priorActual = Number(rawCounts[rawCounts.length - 1]) || 0;
      priorForecast = Number(rawCounts[rawCounts.length - 2]) || 0;
    } else if (rawCounts.length === 1) {
      priorActual = Number(rawCounts[0]) || 0;
      priorForecast = priorActual;
    }
    const variance = priorActual - priorForecast;
    let remark = 'Accurate';
    if (variance > 10) remark = 'Under-Forecast (High Demand)';
    else if (variance < -10) remark = 'Over-Forecast (Excess Stock)';

    const aRow = ws5.addRow([
      idx + 1,
      sanitizeForSpreadsheet(it.part_number || ''),
      sanitizeForSpreadsheet(it.description || ''),
      priorActual,
      priorForecast,
      variance,
      remark
    ]);
    aRow.height = 20;
    aRow.eachCell({ includeEmpty: true }, (cell, cNum) => {
      cell.font = { name: 'Arial', size: 9 };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (cNum === 1 || cNum === 2) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 3) cell.alignment = { horizontal: 'left', vertical: 'middle' };
      if (cNum >= 4 && cNum <= 6) cell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (cNum === 7) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        if (remark.startsWith('Under')) {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FFB91C1C' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        } else if (remark.startsWith('Over')) {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FF92400E' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
        } else {
          cell.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FF15803D' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
        }
      }
    });
  });

  ws5.columns = [
    { width: 6 },
    { width: 16 },
    { width: 34 },
    { width: 22 },
    { width: 24 },
    { width: 24 },
    { width: 28 }
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `Fixably_Forecasting_Report_${periodLabel.replace(/\s+/g, '_')}.xlsx`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Downloads a sample template for Fixably Forecasting
 */
export function downloadSampleFixablyForecastingTemplate(format = 'xlsx') {
  const sample = [
    {
      'Part Number': '661-21991',
      'Description': 'Battery, iPhone 13',
      'Model': 'iPhone 13',
      'Commodity': 'Battery',
      'Jan': 42,
      'Feb': 38,
      'Mar': 45,
      'Apr': 50,
      'May': 48,
      'Jun': 52,
      'Jul': 55,
      'Aug': 58,
      'Stocking Price': 49.00
    },
    {
      'Part Number': '661-21988',
      'Description': 'Display, iPhone 13',
      'Model': 'iPhone 13',
      'Commodity': 'Display',
      'Jan': 28,
      'Feb': 24,
      'Mar': 30,
      'Apr': 32,
      'May': 31,
      'Jun': 35,
      'Jul': 34,
      'Aug': 38,
      'Stocking Price': 149.00
    },
    {
      'Part Number': '661-56050',
      'Description': 'Display, iPhone 17 Pro Max',
      'Model': 'iPhone 17 Pro Max',
      'Commodity': 'Display',
      'Jan': 10,
      'Feb': 15,
      'Mar': 20,
      'Apr': 25,
      'May': 30,
      'Jun': 35,
      'Jul': 42,
      'Aug': 48,
      'Stocking Price': 329.00
    }
  ];

  const ws = XLSX.utils.json_to_sheet(sample);
  if (format === 'csv') {
    const csv = XLSX.utils.sheet_to_csv(ws);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Fixably_Forecasting_Masterlist_Template.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } else {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Forecasting Masterlist');
    XLSX.writeFile(wb, 'Fixably_Forecasting_Masterlist_Template.xlsx');
  }
}

/**
 * Export a Packing List (PL) to a beautifully styled, corporate Excel workbook (.xlsx)
 * designed as an offline backup that can be edited and re-uploaded seamlessly.
 */
export async function exportPackingListXLSX(shipment = {}, items = [], site = {}, options = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Mobile Care Services Phils. Inc.';
  workbook.lastModifiedBy = options.userName || shipment.prepared_by_name || 'MDC DC System 2';
  workbook.created = new Date();
  
  const invoiceRef = shipment.invoice_ref || shipment.shipment_number || 'DRAFT';
  workbook.title = `Packing List - ${invoiceRef}`;

  const ws = workbook.addWorksheet('Packing List', {
    pageSetup: { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 },
    views: [{ showGridLines: true }]
  });

  const siteName = (site.name || shipment.site_name || 'SERVICE HUB').toUpperCase();
  const siteCode = site.code || (site.name ? site.name.replace(/^MOBILECARE\s*-\s*/i, '') : 'SERVICE HUB');
  const carrierName = getShipmentCourierDisplay(shipment, items);
  const trackingNum = shipment.tracking_number || shipment.booking_id || '';
  const shipmentDate = resolveDispatchedShipmentDate(shipment);
  const createdDate = shipment.created_date || (shipment.created_at ? new Date(shipment.created_at).toLocaleDateString('en-US') : new Date().toLocaleDateString('en-US'));
  const totalBoxes = shipment.total_boxes || 1;
  const isCtsExportItem = (it) => Boolean(
    it && (
      it.is_cts ||
      /\bCTS\b/i.test(String(it.intake_assignment || it.assignment || '')) ||
      String(it.intake_assignment || it.assignment || '').toUpperCase().includes('CONVERT TO STOCK') ||
      it.cts_repair_id || it.cts_co_number || it.cts_ar_number || it.cts_stock_type || it.cts_origin_site
    )
  );
  const hasCtsItems = (items || []).some(isCtsExportItem);
  const lastColLetter = hasCtsItems ? 'Q' : 'I';
  const rawRemarks = shipment.remarks || 'KGB PARTS';
  const remarks = hasCtsItems
    ? (rawRemarks === 'KGB PARTS'
        ? 'CTS - CONVERT TO STOCK'
        : (rawRemarks.toUpperCase().includes('CTS') ? rawRemarks : `${rawRemarks} • CTS - CONVERT TO STOCK`))
    : rawRemarks;

  const totalDeclaredValuePHP = (typeof shipment.declared_value === 'number' && shipment.declared_value > 0)
    ? shipment.declared_value
    : calculateDeclaredValuePHP(items, options.parts || options.partsCatalog);

  // 1. Company Branding Banner
  ws.mergeCells(`A1:${lastColLetter}1`);
  const title1 = ws.getCell('A1');
  title1.value = 'MOBILE CARE SERVICES PHILS. INC.';
  title1.font = { name: 'Arial', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
  title1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF54595F' } }; // Charcoal #54595F
  title1.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  ws.mergeCells(`A2:${lastColLetter}2`);
  const title2 = ws.getCell('A2');
  title2.value = 'Business and Distribution Center — Corporate Packing List & Manifest';
  title2.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
  title2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
  title2.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(2).height = 20;

  ws.mergeCells(`A3:${lastColLetter}3`);
  const title3 = ws.getCell('A3');
  title3.value = '2/L Northeast Square, #47 Connecticut St. Northeast Greenhills, San Juan City, Metro Manila';
  title3.font = { name: 'Arial', size: 8.5, italic: true, color: { argb: 'FF64748B' } };
  title3.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(3).height = 18;

  // 2. Metadata Block (Rows 5 to 7)
  const metaStyleLabel = { font: { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } }, alignment: { horizontal: 'left', vertical: 'middle' } };
  const metaStyleVal = { font: { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0284C7' } }, alignment: { horizontal: 'left', vertical: 'middle' } };

  ws.getCell('A5').value = 'INVOICE REF:';
  ws.getCell('A5').font = metaStyleLabel.font;
  ws.getCell('B5').value = invoiceRef;
  ws.getCell('B5').font = metaStyleVal.font;

  ws.getCell('D5').value = 'SHIPMENT DATE:';
  ws.getCell('D5').font = metaStyleLabel.font;
  ws.getCell('E5').value = shipmentDate || '___________________';
  ws.getCell('E5').font = { name: 'Arial', size: 9, color: { argb: 'FF334155' } };

  ws.getCell('G5').value = 'TOTAL QTY:';
  ws.getCell('G5').font = metaStyleLabel.font;
  ws.getCell('H5').value = `${items.length} units`;
  ws.getCell('H5').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0F172A' } };

  ws.getCell('A6').value = 'DESTINATION SITE:';
  ws.getCell('A6').font = metaStyleLabel.font;
  ws.getCell('B6').value = siteName;
  ws.getCell('B6').font = metaStyleVal.font;

  ws.getCell('D6').value = 'CREATED DATE:';
  ws.getCell('D6').font = metaStyleLabel.font;
  ws.getCell('E6').value = createdDate;
  ws.getCell('E6').font = { name: 'Arial', size: 9, color: { argb: 'FF334155' } };

  ws.getCell('G6').value = 'TOTAL BOXES:';
  ws.getCell('G6').font = metaStyleLabel.font;
  ws.getCell('H6').value = totalBoxes;
  ws.getCell('H6').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF0F172A' } };

  ws.getCell('A7').value = 'COURIER:';
  ws.getCell('A7').font = metaStyleLabel.font;
  ws.getCell('B7').value = carrierName;
  ws.getCell('B7').font = { name: 'Arial', size: 9, color: { argb: 'FF334155' } };

  ws.getCell('D7').value = 'TRACKING NUMBER:';
  ws.getCell('D7').font = metaStyleLabel.font;
  ws.getCell('E7').value = trackingNum || '—';
  ws.getCell('E7').font = { name: 'Arial', size: 9, color: { argb: 'FF334155' } };

  ws.getCell('G7').value = 'DECLARED VALUE:';
  ws.getCell('G7').font = metaStyleLabel.font;
  ws.getCell('H7').value = totalDeclaredValuePHP;
  ws.getCell('H7').numFmt = '₱#,##0.00';
  ws.getCell('H7').font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FF15803D' } };

  // 3. Table Header (Row 9)
  const headerRow = ws.getRow(9);
  headerRow.values = [
    '#',
    'Part Number',
    'Description',
    'Serial Number',
    'Box Number',
    'Destination Site',
    'Price (USD)',
    'Declared Value (PHP)',
    'Remarks',
    ...(hasCtsItems ? ['Model', 'Repair ID', 'CO Number', 'AR Number', 'Stock Type', 'Origin Site', 'Parts Received Date', 'Opened / Sealed'] : [])
  ];
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF54595F' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF94A3B8' } },
      left: { style: 'thin', color: { argb: 'FF94A3B8' } },
      bottom: { style: 'medium', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF94A3B8' } }
    };
  });

  // 4. Item Data Rows
  items.forEach((it, idx) => {
    const rowNum = 10 + idx;
    const row = ws.getRow(rowNum);
    const priceUSD = resolveItemStockingPrice(it, options.parts || options.partsCatalog);
    const pricePHP = priceUSD * DECLARED_VALUE_EXCHANGE_RATE;
    const boxNum = it.box_number ? (typeof it.box_number === 'number' ? it.box_number : parseInt(String(it.box_number).split('/')[0], 10) || 1) : 1;

    const isCtsRow = isCtsExportItem(it);
    row.values = [
      idx + 1,
      it.part_number || it.partNumber || '',
      it.cts_part_description || it.description || it.partDescription || '',
      it.serial_number || it.serialNumber || '',
      boxNum,
      siteCode,
      priceUSD,
      pricePHP,
      isCtsRow ? 'CTS - Convert to Stock' : remarks,
      ...(hasCtsItems ? (isCtsRow ? [
        it.cts_model || it.iphone_model || '',
        it.cts_repair_id || '',
        it.cts_co_number || '',
        it.cts_ar_number || '',
        it.cts_stock_type || '',
        it.cts_origin_site || '',
        it.cts_received_date || '',
        it.cts_seal_status || 'Unchecked'
      ] : ['', '', '', '', '', '', '', '']) : [])
    ];
    row.height = 20;

    row.eachCell((cell, colNumber) => {
      cell.font = { name: 'Arial', size: 9, color: { argb: 'FF0F172A' } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };

      if (colNumber === 1 || colNumber === 5) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (colNumber === 2 || colNumber === 4) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.font = { name: 'Arial', size: 9, bold: colNumber === 2, color: { argb: 'FF0F172A' } };
      } else if (colNumber === 7) {
        cell.numFmt = '$#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else if (colNumber === 8) {
        cell.numFmt = '₱#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      }
    });
  });

  // 5. Total Row
  const totalRowNum = 10 + items.length;
  const totalRow = ws.getRow(totalRowNum);
  totalRow.values = [
    'TOTAL',
    '',
    `${items.length} Total Units`,
    '',
    totalBoxes,
    '',
    '',
    totalDeclaredValuePHP,
    '',
    ...(hasCtsItems ? ['', '', '', '', '', '', '', ''] : [])
  ];
  totalRow.height = 24;
  totalRow.eachCell((cell, colNumber) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF54595F' } };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF334155' } }
    };
    if (colNumber === 8) {
      cell.numFmt = '₱#,##0.00';
      cell.alignment = { horizontal: 'right', vertical: 'middle' };
    } else if (colNumber === 1 || colNumber === 5) {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    } else {
      cell.alignment = { horizontal: 'left', vertical: 'middle' };
    }
  });

  // 6. Signatures Row
  const sigRowNum = totalRowNum + 3;
  ws.getCell(`A${sigRowNum}`).value = `Prepared and Counted by: ${shipment.prepared_by_name || 'Zhon Manaois'}`;
  ws.getCell(`A${sigRowNum}`).font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF334155' } };

  ws.getCell(`D${sigRowNum}`).value = `Verified by: ${options.supervisorName || shipment.verified_by_name || 'Anjo Alcazar'}`;
  ws.getCell(`D${sigRowNum}`).font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF334155' } };

  const pickupDisplay = getShipmentRiderName(shipment) || shipment.pickup_by_name || shipment.courier_name || '';
  ws.getCell(`G${sigRowNum}`).value = `Pickup By: ${pickupDisplay || '—'}`;
  ws.getCell(`G${sigRowNum}`).font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF334155' } };

  // Set column widths
  ws.columns = [
    { width: 6 },  // #
    { width: 18 }, // Part Number
    { width: 34 }, // Description
    { width: 26 }, // Serial Number
    { width: 13 }, // Box Number
    { width: 22 }, // Destination Site
    { width: 15 }, // Price (USD)
    { width: 22 }, // Declared Value (PHP)
    { width: 18 }  // Remarks
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const downloadFilename = options?.customFileName || getPackingListFileName(shipment, site, 'xlsx');
    link.href = url;
    link.download = downloadFilename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  return { workbook, buffer };
}

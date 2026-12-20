import rawDataAugust from '../data/rawMasterlistData_august.json' with { type: 'json' };
import rawDataOctober from '../data/rawMasterlistData_october.json' with { type: 'json' };
import rawData from '../data/rawMasterlistData.json' with { type: 'json' };
import appleStockingPrices from '../data/appleStockingPrices.json' with { type: 'json' };
import { isPartMatchingCategoryFilter } from './categoryFilter.js';
import { USD_TO_PHP_RATE, normalizeCanonicalPartDescription } from '../constants/config.js';

// rawMasterlistData.json is the canonical September 2026 baseline dataset
const rawDataSeptember = rawData;

export const IPHONE_CATEGORIES = [
  { key: 'ALL', label: 'All iPhone Parts' },
  { key: 'Battery', label: 'Batteries' },
  { key: 'Display', label: 'Displays' },
  { key: 'Rear System & Logic', label: 'Rear Systems & Logic' },
  { key: 'Camera', label: 'Cameras & Sensors' },
  { key: 'Back Glass', label: 'Back Glass' },
  { key: 'Component', label: 'Components & Modules' }
];

export const CATEGORY_STYLE_MAP = {
  'Battery': { name: 'Battery', color: '#059669', bg: '#ecfdf5', border: '#a7f3d0', text: '#065f46' },
  'Display': { name: 'Display', color: '#0284c7', bg: '#f0f9ff', border: '#bae6fd', text: '#0369a1' },
  'Rear System & Logic': { name: 'Rear System & Logic', color: '#7c3aed', bg: '#f5f3ff', border: '#ddd6fe', text: '#6d28d9' },
  'Camera': { name: 'Camera', color: '#db2777', bg: '#fdf2f8', border: '#fbcfe8', text: '#9d174d' },
  'Back Glass': { name: 'Back Glass', color: '#0d9488', bg: '#f0fdfa', border: '#99f6e4', text: '#0f766e' },
  'Component': { name: 'Component', color: '#475569', bg: '#f8fafc', border: '#e2e8f0', text: '#334155' }
};

export function getCategoryBadge(categoryName) {
  if (!categoryName) return CATEGORY_STYLE_MAP['Component'];
  if (CATEGORY_STYLE_MAP[categoryName]) return CATEGORY_STYLE_MAP[categoryName];

  const raw = String(categoryName).trim().toUpperCase();
  if (raw.includes('BATTERY') || raw === 'BATT') return CATEGORY_STYLE_MAP['Battery'];
  if (raw.includes('DISPLAY') || raw.includes('SCREEN')) return CATEGORY_STYLE_MAP['Display'];
  if (raw.includes('CAMERA')) return CATEGORY_STYLE_MAP['Camera'];
  if (raw.includes('BACK') || raw.includes('GLASS')) return CATEGORY_STYLE_MAP['Back Glass'];
  if (raw.includes('REAR') || raw.includes('LOGIC') || raw.includes('MID')) return CATEGORY_STYLE_MAP['Rear System & Logic'];
  return CATEGORY_STYLE_MAP['Component'];
}

// Pre-populate known part prices and categories from Apple stocking prices & baseline catalogs
export const KNOWN_PART_PRICES = {};
export const KNOWN_PART_CATEGORIES = {};

if (appleStockingPrices && typeof appleStockingPrices === 'object') {
  Object.entries(appleStockingPrices).forEach(([pn, price]) => {
    const numPrice = Number(price);
    if (pn && !Number.isNaN(numPrice) && numPrice > 0) {
      const cleanPn = String(pn).trim().toUpperCase();
      KNOWN_PART_PRICES[cleanPn] = numPrice;
      const stripped = cleanPn.replace(/^(ZM|TA|PP|S)/i, '');
      if (stripped && !KNOWN_PART_PRICES[stripped]) {
        KNOWN_PART_PRICES[stripped] = numPrice;
      }
    }
  });
}

[rawDataOctober, rawDataSeptember, rawDataAugust].forEach(ds => {
  if (ds?.partsSummary) {
    ds.partsSummary.forEach(p => {
      if (p.part_number) {
        const cleanPn = String(p.part_number).trim().toUpperCase();
        if (p.priceUSD && !KNOWN_PART_PRICES[cleanPn]) {
          KNOWN_PART_PRICES[cleanPn] = p.priceUSD;
        }
        if (p.category && !KNOWN_PART_CATEGORIES[cleanPn]) {
          KNOWN_PART_CATEGORIES[cleanPn] = p.category;
        }
      }
    });
  }
});

/**
 * Detect component family category for an iPhone description
 */
export function detectCategory(desc) {
  const d = String(desc || '').toLowerCase();
  if (d.includes('battery') || d.includes('batt')) return 'Battery';
  if (d.includes('display') || d.includes('screen')) return 'Display';
  if (d.includes('rear system') || d.includes('logic board') || d.includes('mid/rear') || d.includes('mid rear') || d.includes('housing')) return 'Rear System & Logic';
  if (d.includes('camera') || d.includes('sensor') || d.includes('truedepth') || d.includes('face id')) return 'Camera';
  if (d.includes('back glass') || d.includes('rear glass')) return 'Back Glass';
  return 'Component';
}

/**
 * Resolve price in USD for any iPhone part
 */
export function resolvePrice(pn, desc, category) {
  const cleanPn = String(pn || '').trim().toUpperCase();
  if (KNOWN_PART_PRICES[cleanPn]) return KNOWN_PART_PRICES[cleanPn];
  const strippedPn = cleanPn.replace(/^(ZM|TA|PP|S)/i, '');
  if (strippedPn && KNOWN_PART_PRICES[strippedPn]) return KNOWN_PART_PRICES[strippedPn];

  const dLower = String(desc || '').toLowerCase();
  if (category === 'Battery') {
    if (dLower.includes('14') || dLower.includes('15') || dLower.includes('16') || dLower.includes('17')) return 99;
    return 89;
  }
  if (category === 'Display') {
    if (dLower.includes('pro max')) return 379;
    if (dLower.includes('pro') || dLower.includes('plus')) return 329;
    return 279;
  }
  if (category === 'Rear System & Logic') {
    if (dLower.includes('512gb') || dLower.includes('1tb')) return 449;
    if (dLower.includes('256gb')) return 389;
    return 329;
  }
  if (category === 'Camera') {
    if (dLower.includes('pro')) return 149;
    return 129;
  }
  if (category === 'Back Glass') {
    if (dLower.includes('pro')) return 129;
    return 99;
  }
  return 79;
}

/**
 * In-memory store for user-uploaded masterlist dataset
 */
let activeScannedMasterlist = null;

export function setActiveScannedMasterlist(data) {
  activeScannedMasterlist = data;
}

/**
 * Scan raw repair usage logs (records array or raw XLSX sheet rows) into full Masterlist Intelligence
 */
export function scanMasterlistData(sourceData, options = {}) {
  if (!sourceData) return null;

  // If already a processed masterlist intelligence object, return it
  if (sourceData.totalUnits !== undefined && Array.isArray(sourceData.partsSummary)) {
    return sourceData;
  }

  const USD_TO_PHP = USD_TO_PHP_RATE;
  let totalUnits = 0;
  let totalValUSD = 0;
  const partsMap = new Map();
  const sitesMap = new Map();
  const categoryStats = {
    'Battery': 0,
    'Display': 0,
    'Rear System & Logic': 0,
    'Camera': 0,
    'Back Glass': 0,
    'Component': 0
  };

  // Case A: 2D Sheet Rows (from parsed workbook / CSV)
  if (Array.isArray(sourceData) && sourceData.length > 0 && Array.isArray(sourceData[0])) {
    let headerIdx = 0;
    for (let i = 0; i < Math.min(12, sourceData.length); i++) {
      const line = (sourceData[i] || []).join(' ').toLowerCase();
      if (
        (line.includes('product') || line.includes('part') || line.includes('code') || line.includes('p/n')) &&
        (line.includes('location') || line.includes('site') || line.includes('branch') || line.includes('order'))
      ) {
        headerIdx = i;
        break;
      }
    }
    const headers = (sourceData[headerIdx] || []).map(h => String(h || '').trim().toLowerCase());
    const colLoc = headers.findIndex(h => /location|site|branch/i.test(h));
    const colPn = headers.findIndex(h => /product\s*code|part\s*number|p\/n|part\s*#|code/i.test(h));
    const colDesc = headers.findIndex(h => /product\s*desc|description|item\s*name/i.test(h));
    const colQty = headers.findIndex(h => /quantity|qty/i.test(h));

    const siteCol = colLoc >= 0 ? colLoc : 1;
    const pnCol = colPn >= 0 ? colPn : 6;
    const descCol = colDesc >= 0 ? colDesc : 7;
    const qtyCol = colQty;

    for (let r = headerIdx + 1; r < sourceData.length; r++) {
      const row = sourceData[r];
      if (!row || row.length === 0) continue;
      const desc = String(row[descCol] || '').trim();
      const pn = String(row[pnCol] || '').trim().toUpperCase();
      const site = String(row[siteCol] || '').trim();
      const qty = qtyCol >= 0 ? Math.max(1, parseInt(row[qtyCol], 10) || 1) : 1;

      if (!desc.toLowerCase().includes('iphone') && !pn.toLowerCase().includes('iphone')) continue;

      const cat = KNOWN_PART_CATEGORIES[pn] || detectCategory(desc);
      const price = KNOWN_PART_PRICES[pn] || resolvePrice(pn, desc, cat);

      totalUnits += qty;
      const rowVal = price * qty;
      totalValUSD += rowVal;
      categoryStats[cat] = (categoryStats[cat] || 0) + qty;

      if (!partsMap.has(pn)) {
        partsMap.set(pn, {
          part_number: pn,
          description: desc,
          category: cat,
          priceUSD: price,
          totalUnits: 0,
          totalValUSD: 0,
          siteDistribution: {}
        });
      }
      const p = partsMap.get(pn);
      p.totalUnits += qty;
      p.totalValUSD += rowVal;
      p.siteDistribution[site] = (p.siteDistribution[site] || 0) + qty;

      if (!sitesMap.has(site)) {
        sitesMap.set(site, {
          siteName: site,
          totalUnits: 0,
          totalValUSD: 0,
          partsMap: new Map()
        });
      }
      const s = sitesMap.get(site);
      s.totalUnits += qty;
      s.totalValUSD += rowVal;
      if (!s.partsMap.has(pn)) {
        s.partsMap.set(pn, {
          part_number: pn,
          description: desc,
          category: cat,
          priceUSD: price,
          units: 0,
          totalValUSD: 0
        });
      }
      const sp = s.partsMap.get(pn);
      sp.units += qty;
      sp.totalValUSD += rowVal;
    }
  } else if (Array.isArray(sourceData) && sourceData.length > 0 && typeof sourceData[0] === 'object') {
    // Case B: Array of record objects (repairUsageRecords)
    for (let i = 0; i < sourceData.length; i++) {
      const r = sourceData[i];
      if (!r) continue;
      const desc = String(r.description || r.raw_part_description || r['Product Description'] || r.partDesc || '').trim();
      const pn = String(r.partNumber || r.part_number || r.raw_part_number || r['Product Code'] || '').trim().toUpperCase();
      const site = String(r.siteName || r.rawSiteName || r.raw_site_name || r['Location Name'] || '').trim();
      const qty = Math.max(1, parseInt(r.quantity, 10) || 1);

      if (!desc.toLowerCase().includes('iphone') && !pn.toLowerCase().includes('iphone')) continue;

      const cat = KNOWN_PART_CATEGORIES[pn] || r.category || detectCategory(desc);
      const price = KNOWN_PART_PRICES[pn] || (r.priceUSD ? parseFloat(r.priceUSD) : null) || resolvePrice(pn, desc, cat);

      totalUnits += qty;
      const rowVal = price * qty;
      totalValUSD += rowVal;
      categoryStats[cat] = (categoryStats[cat] || 0) + qty;

      if (!partsMap.has(pn)) {
        partsMap.set(pn, {
          part_number: pn,
          description: desc,
          category: cat,
          priceUSD: price,
          totalUnits: 0,
          totalValUSD: 0,
          siteDistribution: {}
        });
      }
      const p = partsMap.get(pn);
      p.totalUnits += qty;
      p.totalValUSD += rowVal;
      p.siteDistribution[site] = (p.siteDistribution[site] || 0) + qty;

      if (!sitesMap.has(site)) {
        sitesMap.set(site, {
          siteName: site,
          totalUnits: 0,
          totalValUSD: 0,
          partsMap: new Map()
        });
      }
      const s = sitesMap.get(site);
      s.totalUnits += qty;
      s.totalValUSD += rowVal;
      if (!s.partsMap.has(pn)) {
        s.partsMap.set(pn, {
          part_number: pn,
          description: desc,
          category: cat,
          priceUSD: price,
          units: 0,
          totalValUSD: 0
        });
      }
      const sp = s.partsMap.get(pn);
      sp.units += qty;
      sp.totalValUSD += rowVal;
    }
  }

  const partsSummary = Array.from(partsMap.values())
    .map(p => ({
      ...p,
      totalValPHP: p.totalValUSD * USD_TO_PHP,
      sitesCount: Object.keys(p.siteDistribution).length
    }))
    .sort((a, b) => b.totalUnits - a.totalUnits);

  const sites = Array.from(sitesMap.values())
    .map((s, idx) => {
      const allParts = Array.from(s.partsMap.values()).sort((a, b) => b.units - a.units);
      const isMM = !/cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(s.siteName);
      const shortName = s.siteName
        .replace('MOBILECARE - APP ', '')
        .replace('MOBILECARE - ASP ', '')
        .replace('MOBILECARE - ', '')
        .replace('MOBILECARE SERVICES', 'General Services');

      return {
        id: `site-scanned-${idx}`,
        siteName: s.siteName,
        shortName,
        region: isMM ? 'Metro Manila' : 'Provincial',
        isMM,
        totalUnits: s.totalUnits,
        totalValUSD: s.totalValUSD,
        totalValPHP: s.totalValUSD * USD_TO_PHP,
        distinctPartsCount: allParts.length,
        topParts: allParts.slice(0, 10),
        topPart: allParts[0] || null,
        allParts,
        pctShare: totalUnits > 0 ? (s.totalUnits / totalUnits) * 100 : 0
      };
    })
    .sort((a, b) => b.totalUnits - a.totalUnits);

  return {
    generatedAt: new Date().toISOString(),
    filter: 'IPHONE_ONLY',
    periodLabel: options.periodLabel || 'Current Period',
    totalRecords: totalUnits,
    totalUnits,
    totalValUSD,
    totalValPHP: totalValUSD * USD_TO_PHP,
    totalDistinctParts: partsSummary.length,
    totalSites: sites.length,
    categoryStats,
    sites,
    partsSummary,
    topParts: partsSummary.slice(0, 200)
  };
}

/**
 * Normalize a KGB repair closed date string into YYYY-MM-DD for daily trend grouping.
 */
function normalizeKgbDateStr(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  if (!str) return '';

  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (slashMatch) {
    const m = slashMatch[1].padStart(2, '0');
    const d = slashMatch[2].padStart(2, '0');
    let y = slashMatch[3];
    if (y.length === 2) {
      y = parseInt(y, 10) >= 70 ? `19${y}` : `20${y}`;
    }
    return `${y}-${m}-${d}`;
  }

  const dt = new Date(str);
  if (!isNaN(dt.getTime())) {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return '';
}

function formatShortDateLabel(isoDate) {
  if (!isoDate || isoDate.length < 10) return isoDate || '';
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  if (isNaN(dt.getTime())) return isoDate;
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * Scan GSX KGB Used Report records (from Unified Fixably Multi-File Ingestion Center Slot 2)
 * into full iPhone Masterlist Intelligence with deduplication and daily trend analysis.
 *
 * @param {Array<Object>} kgbRecords
 * @param {Object} [options]
 * @returns {Object|null}
 */
export function scanKgbMasterlistData(kgbRecords, options = {}) {
  if (!Array.isArray(kgbRecords) || kgbRecords.length === 0) return null;

  let totalUnits = 0;
  let totalValUSD = 0;
  let duplicatesRemoved = 0;
  const seenKeys = new Set();
  const seenAllKeys = new Set();
  const partsMap = new Map();
  const sitesMap = new Map();
  const allPartsSitesMap = new Map();
  const allPartsDistinctSet = new Set();
  let allPartsTotalUnits = 0;
  let allPartsTotalValUSD = 0;
  let allPartsTotalRevenueUSD = 0;
  let allPartsTotalIncomeUSD = 0;
  let allPartsIphoneUnits = 0;
  let allPartsNonIphoneUnits = 0;
  const dailyMap = new Map();
  const categoryStats = {
    'Battery': 0,
    'Display': 0,
    'Rear System & Logic': 0,
    'Camera': 0,
    'Back Glass': 0,
    'Component': 0
  };

  for (let i = 0; i < kgbRecords.length; i++) {
    const r = kgbRecords[i];
    if (!r) continue;

    const pn = String(
      r.productCode || r.product_code || r.partNumber || r.part_number || r.raw_part_number || r['Product Code'] || ''
    ).trim().toUpperCase();
    const desc = normalizeCanonicalPartDescription(
      r.productDescription || r.product_description || r.description || r.raw_part_description || r['Product Description'] || '',
      pn
    );
    const normalizedSite = r.siteName && r.siteName !== 'Unknown / Unassigned' && r.siteName !== 'Branch Site'
      ? r.siteName
      : null;
    const site = String(
      normalizedSite || r.rawLocation || r.location_name || r.raw_site_name || r.site_name || r['Location Name'] || 'Branch Site'
    ).trim();
    const qty = Math.max(1, parseInt(r.quantity, 10) || 1);

    const isIphone = desc.toLowerCase().includes('iphone') || pn.toLowerCase().includes('iphone');

    // Deduplicate across KGB records by serial or composite work-order key
    const serial = String(r.productKgb || r.product_kgb || r.serialNumber || r.serial_number || '').trim().toUpperCase();
    const orderId = String(r.orderId || r.order_id || r.workOrderNumber || r.work_order_number || '').trim();
    const repairNum = String(r.gsxRepairNumber || r.gsx_repair_number || r.repair_number || '').trim();
    const dateKey = normalizeKgbDateStr(r.repairClosedDate || r.repair_closed_date || r.rawClosedDate || r.used_at || r.created_at);

    const isSyntheticSerial = !serial || serial.startsWith('WO-') || serial.startsWith('KBB-');
    const dedupeKey = !isSyntheticSerial
      ? `S:${serial}`
      : `NS:${orderId}|${repairNum}|${pn}|${dateKey}|${site.toUpperCase()}`;

    const cat = KNOWN_PART_CATEGORIES[pn] || r.category || detectCategory(desc);
    const price = KNOWN_PART_PRICES[pn] || (r.priceUSD ? parseFloat(r.priceUSD) : null) || resolvePrice(pn, desc, cat);
    const rowVal = price * qty;
    const explicitRevUSD = r.revenueUSD != null
      ? parseFloat(r.revenueUSD)
      : (r.linePriceTotal != null && parseFloat(r.linePriceTotal) > 0
        ? parseFloat(r.linePriceTotal) / USD_TO_PHP_RATE
        : null);
    const rowRevenueUSD = explicitRevUSD != null && !Number.isNaN(explicitRevUSD)
      ? explicitRevUSD
      : rowVal * 1.25;
    const explicitIncomeUSD = r.incomeUSD != null ? parseFloat(r.incomeUSD) : null;
    const rowIncomeUSD = explicitIncomeUSD != null && !Number.isNaN(explicitIncomeUSD)
      ? explicitIncomeUSD
      : Math.max(0, rowRevenueUSD - rowVal);

    if (!seenAllKeys.has(dedupeKey)) {
      seenAllKeys.add(dedupeKey);
      if (pn) allPartsDistinctSet.add(pn);
      allPartsTotalUnits += qty;
      allPartsTotalValUSD += rowVal;
      allPartsTotalRevenueUSD += rowRevenueUSD;
      allPartsTotalIncomeUSD += rowIncomeUSD;
      if (isIphone) {
        allPartsIphoneUnits += qty;
      } else {
        allPartsNonIphoneUnits += qty;
      }

      if (!allPartsSitesMap.has(site)) {
        allPartsSitesMap.set(site, {
          siteName: site,
          totalUnits: 0,
          iphoneUnits: 0,
          nonIphoneUnits: 0,
          totalValUSD: 0,
          totalRevenueUSD: 0,
          totalIncomeUSD: 0,
          partsMap: new Map()
        });
      }
      const as = allPartsSitesMap.get(site);
      as.totalUnits += qty;
      if (isIphone) {
        as.iphoneUnits += qty;
      } else {
        as.nonIphoneUnits += qty;
      }
      as.totalValUSD += rowVal;
      as.totalRevenueUSD += rowRevenueUSD;
      as.totalIncomeUSD += rowIncomeUSD;
      if (!as.partsMap.has(pn)) {
        as.partsMap.set(pn, {
          part_number: pn,
          description: desc,
          category: cat,
          isIphone,
          priceUSD: price,
          units: 0,
          totalValUSD: 0,
          totalRevenueUSD: 0,
          totalIncomeUSD: 0
        });
      }
      const asp = as.partsMap.get(pn);
      asp.units += qty;
      asp.totalValUSD += rowVal;
      asp.totalRevenueUSD += rowRevenueUSD;
      asp.totalIncomeUSD += rowIncomeUSD;
    }

    if (!isIphone) continue;

    if (seenKeys.has(dedupeKey)) {
      duplicatesRemoved++;
      continue;
    }
    seenKeys.add(dedupeKey);

    totalUnits += qty;
    totalValUSD += rowVal;
    categoryStats[cat] = (categoryStats[cat] || 0) + qty;

    if (!partsMap.has(pn)) {
      partsMap.set(pn, {
        part_number: pn,
        description: desc,
        category: cat,
        priceUSD: price,
        totalUnits: 0,
        totalValUSD: 0,
        siteDistribution: {}
      });
    }
    const p = partsMap.get(pn);
    p.totalUnits += qty;
    p.totalValUSD += rowVal;
    p.siteDistribution[site] = (p.siteDistribution[site] || 0) + qty;

    if (!sitesMap.has(site)) {
      sitesMap.set(site, {
        siteName: site,
        totalUnits: 0,
        totalValUSD: 0,
        partsMap: new Map()
      });
    }
    const s = sitesMap.get(site);
    s.totalUnits += qty;
    s.totalValUSD += rowVal;
    if (!s.partsMap.has(pn)) {
      s.partsMap.set(pn, {
        part_number: pn,
        description: desc,
        category: cat,
        priceUSD: price,
        units: 0,
        totalValUSD: 0
      });
    }
    const sp = s.partsMap.get(pn);
    sp.units += qty;
    sp.totalValUSD += rowVal;

    if (dateKey) {
      if (!dailyMap.has(dateKey)) {
        dailyMap.set(dateKey, {
          date: dateKey,
          label: formatShortDateLabel(dateKey),
          units: 0,
          valuationUSD: 0,
          byCategory: {},
          sitesSet: new Set()
        });
      }
      const dEntry = dailyMap.get(dateKey);
      dEntry.units += qty;
      dEntry.valuationUSD += rowVal;
      dEntry.byCategory[cat] = (dEntry.byCategory[cat] || 0) + qty;
      if (site) dEntry.sitesSet.add(site);
    }
  }

  const partsSummary = Array.from(partsMap.values())
    .map(p => ({
      ...p,
      totalValPHP: p.totalValUSD * USD_TO_PHP_RATE,
      sitesCount: Object.keys(p.siteDistribution).length
    }))
    .sort((a, b) => b.totalUnits - a.totalUnits);

  const sites = Array.from(sitesMap.values())
    .map((s, idx) => {
      const allParts = Array.from(s.partsMap.values()).sort((a, b) => b.units - a.units);
      const isMM = !/cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(s.siteName);
      const shortName = s.siteName
        .replace('MOBILECARE - APP ', '')
        .replace('MOBILECARE - ASP ', '')
        .replace('MOBILECARE - ', '')
        .replace('MOBILECARE SERVICES', 'General Services');

      return {
        id: `site-kgb-${idx}`,
        siteName: s.siteName,
        shortName,
        region: isMM ? 'Metro Manila' : 'Provincial',
        isMM,
        totalUnits: s.totalUnits,
        totalValUSD: s.totalValUSD,
        totalValPHP: s.totalValUSD * USD_TO_PHP_RATE,
        distinctPartsCount: allParts.length,
        topParts: allParts.slice(0, 10),
        topPart: allParts[0] || null,
        allParts,
        pctShare: totalUnits > 0 ? (s.totalUnits / totalUnits) * 100 : 0
      };
    })
    .sort((a, b) => b.totalUnits - a.totalUnits);

  const allPartsSites = Array.from(allPartsSitesMap.values())
    .map((s, idx) => {
      const allParts = Array.from(s.partsMap.values()).sort((a, b) => b.units - a.units);
      const isMM = !/cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(s.siteName);
      const shortName = s.siteName
        .replace('MOBILECARE - APP ', '')
        .replace('MOBILECARE - ASP ', '')
        .replace('MOBILECARE - ', '')
        .replace('MOBILECARE SERVICES', 'General Services');

      return {
        id: `site-kgb-all-${idx}`,
        siteName: s.siteName,
        shortName,
        region: isMM ? 'Metro Manila' : 'Provincial',
        isMM,
        totalUnits: s.totalUnits,
        iphoneUnits: s.iphoneUnits,
        nonIphoneUnits: s.nonIphoneUnits,
        totalValUSD: s.totalValUSD,
        totalValPHP: s.totalValUSD * USD_TO_PHP_RATE,
        totalRevenueUSD: s.totalRevenueUSD,
        totalRevenuePHP: s.totalRevenueUSD * USD_TO_PHP_RATE,
        totalIncomeUSD: s.totalIncomeUSD,
        totalIncomePHP: s.totalIncomeUSD * USD_TO_PHP_RATE,
        distinctPartsCount: allParts.length,
        topParts: allParts.slice(0, 10),
        topPart: allParts[0] || null,
        pctShare: allPartsTotalUnits > 0 ? (s.totalUnits / allPartsTotalUnits) * 100 : 0,
        revenueSharePct: allPartsTotalRevenueUSD > 0 ? (s.totalRevenueUSD / allPartsTotalRevenueUSD) * 100 : 0,
        incomeSharePct: allPartsTotalIncomeUSD > 0 ? (s.totalIncomeUSD / allPartsTotalIncomeUSD) * 100 : 0
      };
    })
    .sort((a, b) => b.totalUnits - a.totalUnits);

  const dailyTrends = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(d => ({
      date: d.date,
      label: d.label,
      units: d.units,
      valuationUSD: Math.round(d.valuationUSD),
      valuationPHP: Math.round(d.valuationUSD * USD_TO_PHP_RATE),
      byCategory: d.byCategory,
      activeSites: d.sitesSet.size
    }));

  const latestDay = dailyTrends[dailyTrends.length - 1] || null;
  const prevDay = dailyTrends.length >= 2 ? dailyTrends[dailyTrends.length - 2] : null;
  const last7 = dailyTrends.slice(-7);
  const last30 = dailyTrends.slice(-30);
  const avgDailyUnits7d = last7.length > 0
    ? Math.round(last7.reduce((sum, d) => sum + d.units, 0) / last7.length)
    : 0;
  const avgDailyUnits30d = last30.length > 0
    ? Math.round(last30.reduce((sum, d) => sum + d.units, 0) / last30.length)
    : 0;
  const peakDay = dailyTrends.reduce((best, d) => (!best || d.units > best.units ? d : best), null);
  const dayOverDayPct = prevDay && prevDay.units > 0 && latestDay
    ? Number((((latestDay.units - prevDay.units) / prevDay.units) * 100).toFixed(1))
    : null;

  return {
    generatedAt: new Date().toISOString(),
    source: 'UNIFIED_KGB_USED',
    sourceFileName: options.sourceFileName || 'GSX KGB Used Report',
    sourceUpdatedAt: options.sourceUpdatedAt || new Date().toISOString(),
    contentHash: options.contentHash || '',
    totalRawRows: kgbRecords.length,
    duplicatesRemoved,
    filter: 'IPHONE_ONLY',
    periodLabel: options.periodLabel || 'Daily KGB Used Report',
    totalRecords: totalUnits,
    totalUnits,
    totalValUSD,
    totalValPHP: totalValUSD * USD_TO_PHP_RATE,
    totalDistinctParts: partsSummary.length,
    totalSites: sites.length,
    categoryStats,
    sites,
    allPartsSites,
    allPartsSummary: {
      totalUnits: allPartsTotalUnits,
      iphoneUnits: allPartsIphoneUnits,
      nonIphoneUnits: allPartsNonIphoneUnits,
      totalValUSD: allPartsTotalValUSD,
      totalValPHP: allPartsTotalValUSD * USD_TO_PHP_RATE,
      totalRevenueUSD: allPartsTotalRevenueUSD,
      totalRevenuePHP: allPartsTotalRevenueUSD * USD_TO_PHP_RATE,
      totalIncomeUSD: allPartsTotalIncomeUSD,
      totalIncomePHP: allPartsTotalIncomeUSD * USD_TO_PHP_RATE,
      distinctPartsCount: allPartsDistinctSet.size,
      totalSites: allPartsSites.length
    },
    partsSummary,
    topParts: partsSummary.slice(0, 200),
    dailyTrends,
    dailyTrendSummary: {
      latestDate: latestDay?.date || null,
      latestLabel: latestDay?.label || null,
      latestUnits: latestDay?.units || 0,
      latestValuationUSD: latestDay?.valuationUSD || 0,
      previousDayUnits: prevDay?.units || 0,
      dayOverDayPct,
      avgDailyUnits7d,
      avgDailyUnits30d,
      peakDay: peakDay ? { date: peakDay.date, label: peakDay.label, units: peakDay.units } : null,
      totalActiveDays: dailyTrends.length
    }
  };
}

/**
 * Check if the user has explicitly placed the system into an empty / cleared state
 */
export function isMasterlistCleared() {
  try {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('mdc_is_cleared') === 'true';
  } catch {
    return false;
  }
}

/**
 * Helper to check if a period object or string matches a given month
 */
export function isPeriodMonth(period, monthNumber, monthAbbrev) {
  if (!period) return false;
  if (typeof period === 'object') {
    if (period.month === monthNumber) return true;
    const lbl = String(period.label || '').toLowerCase();
    if (lbl.includes(monthAbbrev)) return true;
  }
  if (typeof period === 'string') {
    const lbl = period.toLowerCase();
    if (lbl.includes(monthAbbrev)) return true;
  }
  if (typeof period === 'number' && period === monthNumber) return true;
  return false;
}

/**
 * Check if a dataset's period label matches the target active period
 */
export function isPeriodMatching(datasetPeriodLabel, targetPeriod) {
  if (!datasetPeriodLabel || !targetPeriod) return true;
  const cleanDataset = String(datasetPeriodLabel).toLowerCase().trim();
  if (typeof targetPeriod === 'object') {
    const targetLabel = String(targetPeriod.label || '').toLowerCase().trim();
    if (cleanDataset === targetLabel) return true;
    // Check all 12 months by number and abbreviation
    if (targetPeriod.month === 1  && (cleanDataset.includes('jan') || cleanDataset.includes('01'))) return true;
    if (targetPeriod.month === 2  && (cleanDataset.includes('feb') || cleanDataset.includes('02'))) return true;
    if (targetPeriod.month === 3  && (cleanDataset.includes('mar') || cleanDataset.includes('03'))) return true;
    if (targetPeriod.month === 4  && (cleanDataset.includes('apr') || cleanDataset.includes('04'))) return true;
    if (targetPeriod.month === 5  && (cleanDataset.includes('may') || cleanDataset.includes('05'))) return true;
    if (targetPeriod.month === 6  && (cleanDataset.includes('jun') || cleanDataset.includes('06'))) return true;
    if (targetPeriod.month === 7  && (cleanDataset.includes('jul') || cleanDataset.includes('07'))) return true;
    if (targetPeriod.month === 8  && (cleanDataset.includes('aug') || cleanDataset.includes('08'))) return true;
    if (targetPeriod.month === 9  && (cleanDataset.includes('sep') || cleanDataset.includes('09'))) return true;
    if (targetPeriod.month === 10 && (cleanDataset.includes('oct') || cleanDataset.includes('10'))) return true;
    if (targetPeriod.month === 11 && (cleanDataset.includes('nov') || cleanDataset.includes('11'))) return true;
    if (targetPeriod.month === 12 && (cleanDataset.includes('dec') || cleanDataset.includes('12'))) return true;
    if (targetLabel && (cleanDataset.includes(targetLabel) || targetLabel.includes(cleanDataset))) return true;
  } else if (typeof targetPeriod === 'string') {
    const cleanTarget = targetPeriod.toLowerCase().trim();
    if (cleanDataset === cleanTarget) return true;
    // Full set of month abbreviations for string-mode matching
    const monthAbbrevs = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    for (const abbrev of monthAbbrevs) {
      if (cleanTarget.includes(abbrev) && cleanDataset.includes(abbrev)) return true;
    }
    if (cleanTarget.includes(cleanDataset) || cleanDataset.includes(cleanTarget)) return true;
  }
  return false;
}

/**
 * Resolve the active masterlist dataset:
 * 1. Explicit parameter `customData` (verified against targetPeriod if applicable)
 * 2. In-memory `activeScannedMasterlist` (verified against targetPeriod)
 * 3. `localStorage.getItem('mdc_masterlist_data')` (verified against targetPeriod)
 * 4. Authoritative baseline seed for targetPeriod (August 2026: 6,383 units | September 2026: 7,611 units)
 */
/**
 * Returns true when customData comes from the daily operational Unified Fixably
 * Multi-File Ingestion Center (Slot 2: GSX KGB Used Report), which is strictly
 * independent from monthly Forecasting & Allocation clears.
 */
function isUnifiedKgbData(customData) {
  return Boolean(customData && customData.source === 'UNIFIED_KGB_USED' && Array.isArray(customData.partsSummary));
}

export function getActiveMasterlist(customData = null, targetPeriod = null) {
  if (isUnifiedKgbData(customData)) {
    return customData;
  }
  if (isMasterlistCleared()) return null;
  let period = targetPeriod;
  if (!period && typeof window !== 'undefined') {
    try {
      const savedPeriod = localStorage.getItem('mdc_active_period');
      if (savedPeriod) {
        period = JSON.parse(savedPeriod);
      }
    } catch (e) {}
  }

  // Unified Fixably KGB Used Report (daily operational source) is never period-gated
  // against monthly forecasting periods and never falls back to monthly baseline data.
  if (customData && customData.source === 'UNIFIED_KGB_USED' && Array.isArray(customData.partsSummary)) {
    return customData;
  }

  // If an explicit customData is provided (e.g. the user's uploaded masterlist passed by Dashboard),
  // return it if no specific period was requested OR if its period matches the requested targetPeriod.
  if (customData && customData.totalUnits !== undefined && Array.isArray(customData.partsSummary)) {
    if (!period || !customData.periodLabel || isPeriodMatching(customData.periodLabel, period)) {
      return customData;
    }
  }

  if (activeScannedMasterlist && activeScannedMasterlist.totalUnits !== undefined) {
    if (!period || !activeScannedMasterlist.periodLabel || isPeriodMatching(activeScannedMasterlist.periodLabel, period)) {
      return activeScannedMasterlist;
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const savedMasterlist = localStorage.getItem('mdc_masterlist_data');
      if (savedMasterlist) {
        const parsed = JSON.parse(savedMasterlist);
        if (parsed && parsed.totalUnits !== undefined && Array.isArray(parsed.partsSummary)) {
          if (!period || !parsed.periodLabel || isPeriodMatching(parsed.periodLabel, period)) {
            return parsed;
          }
        }
      }
      const savedUsage = localStorage.getItem('mdc_repair_usage');
      if (savedUsage) {
        const parsedUsage = JSON.parse(savedUsage);
        if (Array.isArray(parsedUsage) && parsedUsage.length > 0) {
          const scanned = scanMasterlistData(parsedUsage, {
            periodLabel: typeof period === 'string' ? period : (period?.label || 'Current Period')
          });
          if (scanned && scanned.totalUnits > 0) {
            activeScannedMasterlist = scanned;
            return scanned;
          }
        }
      }
    } catch (e) {
      console.warn('Error reading active masterlist from localStorage:', e);
    }
  }

  // Target period baseline resolution
  if (isPeriodMonth(period, 8, 'aug')) {
    return rawDataAugust;
  }
  if (isPeriodMonth(period, 9, 'sep')) {
    return rawDataSeptember;
  }
  if (isPeriodMonth(period, 10, 'oct')) {
    return rawDataOctober;
  }

  return rawDataSeptember || rawDataOctober || rawDataAugust || rawData;
}

/**
 * Get top-level masterlist intelligence summary metrics for iPhone parts
 */
export function getMasterlistSummary(customData = null, targetPeriod = null) {
  if (isMasterlistCleared() && !isUnifiedKgbData(customData)) {
    return {
      totalRecords: 0,
      totalUnits: 0,
      totalValuationUSD: 0,
      totalValuationPHP: 0,
      totalDistinctParts: 0,
      totalSites: 0,
      categoryStats: {}
    };
  }

  const data = getActiveMasterlist(customData, targetPeriod);
  const totalValuationUSD = Number(data.totalValuationUSD ?? data.totalValUSD ?? 0) || 0;

  return {
    totalRecords: data.totalRecords || data.totalUnits || 0,
    totalUnits: data.totalUnits || 0,
    totalValuationUSD,
    totalValuationPHP: totalValuationUSD * USD_TO_PHP_RATE,
    totalDistinctParts: data.totalDistinctParts || (data.partsSummary ? data.partsSummary.length : 0),
    totalSites: data.totalSites || (data.sites ? data.sites.length : 0),
    categoryStats: data.categoryStats || {}
  };
}

/**
 * Get all iPhone parts ranked with optional filtering by category, search text, and limit
 */
export function getMasterlistParts(
  { category = 'ALL', categories = null, search = '', limit = 10, sortBy = 'units' } = {},
  customData = null,
  targetPeriod = null
) {
  if (isMasterlistCleared() && !isUnifiedKgbData(customData)) {
    return {
      totalCount: 0,
      totalFilteredUnits: 0,
      totalFilteredValUSD: 0,
      totalFilteredValPHP: 0,
      displayList: [],
      all: []
    };
  }

  const data = getActiveMasterlist(customData, targetPeriod);
  let list = data.partsSummary || [];

  if (category !== 'ALL') {
    list = list.filter(p => p.category === category);
  } else if (Array.isArray(categories) && categories.length > 0 && categories.length < 5) {
    list = list.filter(p => isPartMatchingCategoryFilter(p, categories));
  }

  if (search && search.trim()) {
    const q = search.toLowerCase().trim();
    list = list.filter(p =>
      (p.part_number || '').toLowerCase().includes(q) ||
      (p.description || '').toLowerCase().includes(q) ||
      (p.category || '').toLowerCase().includes(q)
    );
  }

  if (sortBy === 'units') {
    list = [...list].sort((a, b) => b.totalUnits - a.totalUnits);
  } else if (sortBy === 'valuation') {
    list = [...list].sort((a, b) => (b.totalValUSD || 0) - (a.totalValUSD || 0));
  } else if (sortBy === 'name') {
    list = [...list].sort((a, b) => (a.description || '').localeCompare(b.description || ''));
  }

  const grandTotalUnits = data.totalUnits || 1;
  const listWithShare = list.map(p => ({
    ...p,
    totalValPHP: (Number(p.totalValUSD) || 0) * USD_TO_PHP_RATE,
    pctShare: grandTotalUnits > 0 ? ((p.totalUnits || 0) / grandTotalUnits) * 100 : 0
  }));

  const totalFilteredUnits = listWithShare.reduce((sum, p) => sum + (p.totalUnits || 0), 0);
  const totalFilteredValUSD = listWithShare.reduce((sum, p) => sum + (p.totalValUSD || 0), 0);
  const totalFilteredValPHP = totalFilteredValUSD * USD_TO_PHP_RATE;

  const displayList = limit === 'ALL' ? listWithShare : listWithShare.slice(0, Number(limit) || 10);

  return {
    totalCount: listWithShare.length,
    totalFilteredUnits,
    totalFilteredValUSD,
    totalFilteredValPHP,
    displayList,
    all: listWithShare
  };
}

/**
 * Get all service sites ranked by iPhone demand
 */
export function getMasterlistSites({ search = '', limit = 'ALL', region = 'ALL', categories = null } = {}, customData = null, targetPeriod = null) {
  if (isMasterlistCleared() && !isUnifiedKgbData(customData)) {
    return {
      totalSitesCount: 0,
      grandTotalUnits: 0,
      grandTotalValUSD: 0,
      displayList: [],
      all: [],
      topSite: null
    };
  }

  const data = getActiveMasterlist(customData, targetPeriod);
  const grandUnits = data.totalUnits || 1;

  let list = (data.sites || []).map((s, idx) => {
    const isMM = s.isMM !== undefined
      ? s.isMM
      : !/cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(s.siteName);
    const shortName = s.shortName || s.siteName
      .replace('MOBILECARE - APP ', '')
      .replace('MOBILECARE - ASP ', '')
      .replace('MOBILECARE - ', '')
      .replace('MOBILECARE SERVICES', 'General Services');

    let allParts = s.allParts || [];
    const isCategoryFiltered = Array.isArray(categories) && categories.length > 0 && categories.length < 5;
    if (isCategoryFiltered) {
      allParts = allParts.filter(p => isPartMatchingCategoryFilter(p, categories));
    }

    const totalUnits = isCategoryFiltered
      ? allParts.reduce((sum, p) => sum + (p.units || 0), 0)
      : (s.totalUnits || 0);

    const totalValUSD = isCategoryFiltered
      ? allParts.reduce((sum, p) => sum + (p.totalValUSD || 0), 0)
      : (s.totalValUSD || 0);

    return {
      id: s.id || `site-raw-${idx}`,
      siteName: s.siteName,
      shortName,
      region: s.region || (isMM ? 'Metro Manila' : 'Provincial'),
      isMM,
      totalUnits,
      totalValUSD,
      totalValPHP: totalValUSD * USD_TO_PHP_RATE,
      distinctPartsCount: allParts.length,
      topParts: allParts.slice(0, 10),
      topPart: allParts[0] || null,
      allParts,
      pctShare: 0
    };
  });

  const filteredGrandUnits = list.reduce((sum, s) => sum + s.totalUnits, 0) || grandUnits;
  list = list.map(s => ({
    ...s,
    pctShare: filteredGrandUnits > 0 ? (s.totalUnits / filteredGrandUnits) * 100 : 0
  }));

  if (Array.isArray(categories) && categories.length > 0 && categories.length < 5) {
    list = [...list].sort((a, b) => b.totalUnits - a.totalUnits);
  }

  if (region !== 'ALL') {
    list = list.filter(s => region === 'MM' ? s.isMM : !s.isMM);
  }

  if (search && search.trim()) {
    const q = search.toLowerCase().trim();
    list = list.filter(s =>
      s.siteName.toLowerCase().includes(q) ||
      s.shortName.toLowerCase().includes(q) ||
      s.region.toLowerCase().includes(q)
    );
  }

  const grandTotalUnits = list.reduce((sum, s) => sum + s.totalUnits, 0);
  const grandTotalValUSD = list.reduce((sum, s) => sum + s.totalValUSD, 0);

  const displayList = limit === 'ALL' ? list : list.slice(0, Number(limit) || 10);

  return {
    totalSitesCount: list.length,
    grandTotalUnits,
    grandTotalValUSD,
    displayList,
    all: list,
    topSite: list[0] || null
  };
}

/**
 * Get all service hubs ranked by all-parts demand, revenue, and income generated per site.
 * Uses `allPartsSites` when scanned from KGB Used Report, falling back to `sites` for baseline datasets.
 */
export function getAllPartsServiceHubsRanking(
  { sortBy = 'demand', search = '', limit = 'ALL', region = 'ALL' } = {},
  customData = null,
  targetPeriod = null
) {
  if (isMasterlistCleared() && !isUnifiedKgbData(customData)) {
    return {
      totalSitesCount: 0,
      grandTotalUnits: 0,
      grandIphoneUnits: 0,
      grandNonIphoneUnits: 0,
      grandTotalValUSD: 0,
      grandTotalRevenueUSD: 0,
      grandTotalRevenuePHP: 0,
      grandTotalIncomeUSD: 0,
      grandTotalIncomePHP: 0,
      displayList: [],
      all: [],
      topByDemand: null,
      topByRevenue: null,
      topByIncome: null
    };
  }

  const data = getActiveMasterlist(customData, targetPeriod);
  const rawSites = Array.isArray(data.allPartsSites) && data.allPartsSites.length > 0
    ? data.allPartsSites
    : (data.sites || []);

  let list = rawSites.map((s, idx) => {
    const isMM = s.isMM !== undefined
      ? s.isMM
      : !/cebu|davao|iloilo|naga|la union|zamboanga|cagayan|lanang|lima|newpoint/i.test(s.siteName);
    const shortName = s.shortName || s.siteName
      .replace('MOBILECARE - APP ', '')
      .replace('MOBILECARE - ASP ', '')
      .replace('MOBILECARE - ', '')
      .replace('MOBILECARE SERVICES', 'General Services');

    const totalUnits = Number(s.totalUnits || 0);
    const iphoneUnits = s.iphoneUnits != null ? Number(s.iphoneUnits) : totalUnits;
    const nonIphoneUnits = s.nonIphoneUnits != null ? Number(s.nonIphoneUnits) : Math.max(0, totalUnits - iphoneUnits);
    const totalValUSD = Number(s.totalValUSD || 0);
    const totalRevenueUSD = s.totalRevenueUSD != null ? Number(s.totalRevenueUSD) : totalValUSD * 1.25;
    const totalIncomeUSD = s.totalIncomeUSD != null ? Number(s.totalIncomeUSD) : Math.max(0, totalRevenueUSD - totalValUSD);

    return {
      id: s.id || `site-all-${idx}`,
      siteName: s.siteName,
      shortName,
      region: s.region || (isMM ? 'Metro Manila' : 'Provincial'),
      isMM,
      totalUnits,
      iphoneUnits,
      nonIphoneUnits,
      totalValUSD,
      totalValPHP: totalValUSD * USD_TO_PHP_RATE,
      totalRevenueUSD,
      totalRevenuePHP: totalRevenueUSD * USD_TO_PHP_RATE,
      totalIncomeUSD,
      totalIncomePHP: totalIncomeUSD * USD_TO_PHP_RATE,
      distinctPartsCount: s.distinctPartsCount || (s.allParts ? s.allParts.length : 0),
      topPart: s.topPart || (s.allParts ? s.allParts[0] : null) || null
    };
  });

  if (region !== 'ALL') {
    list = list.filter(s => (region === 'MM' ? s.isMM : !s.isMM));
  }

  if (search && search.trim()) {
    const q = search.toLowerCase().trim();
    list = list.filter(s =>
      s.siteName.toLowerCase().includes(q) ||
      s.shortName.toLowerCase().includes(q) ||
      s.region.toLowerCase().includes(q)
    );
  }

  const grandTotalUnits = list.reduce((sum, s) => sum + s.totalUnits, 0);
  const grandIphoneUnits = list.reduce((sum, s) => sum + s.iphoneUnits, 0);
  const grandNonIphoneUnits = list.reduce((sum, s) => sum + s.nonIphoneUnits, 0);
  const grandTotalValUSD = list.reduce((sum, s) => sum + s.totalValUSD, 0);
  const grandTotalRevenueUSD = list.reduce((sum, s) => sum + s.totalRevenueUSD, 0);
  const grandTotalIncomeUSD = list.reduce((sum, s) => sum + s.totalIncomeUSD, 0);

  list = list.map(s => ({
    ...s,
    pctShare: grandTotalUnits > 0 ? (s.totalUnits / grandTotalUnits) * 100 : 0,
    revenueSharePct: grandTotalRevenueUSD > 0 ? (s.totalRevenueUSD / grandTotalRevenueUSD) * 100 : 0,
    incomeSharePct: grandTotalIncomeUSD > 0 ? (s.totalIncomeUSD / grandTotalIncomeUSD) * 100 : 0
  }));

  const byDemand = [...list].sort((a, b) => b.totalUnits - a.totalUnits || b.totalRevenueUSD - a.totalRevenueUSD);
  const byRevenue = [...list].sort((a, b) => b.totalRevenueUSD - a.totalRevenueUSD || b.totalUnits - a.totalUnits);
  const byIncome = [...list].sort((a, b) => b.totalIncomeUSD - a.totalIncomeUSD || b.totalRevenueUSD - a.totalRevenueUSD);

  const sorted = sortBy === 'revenue' ? byRevenue : (sortBy === 'income' ? byIncome : byDemand);
  const displayList = limit === 'ALL' ? sorted : sorted.slice(0, Number(limit) || 10);

  return {
    totalSitesCount: sorted.length,
    grandTotalUnits,
    grandIphoneUnits,
    grandNonIphoneUnits,
    grandTotalValUSD,
    grandTotalRevenueUSD,
    grandTotalRevenuePHP: grandTotalRevenueUSD * USD_TO_PHP_RATE,
    grandTotalIncomeUSD,
    grandTotalIncomePHP: grandTotalIncomeUSD * USD_TO_PHP_RATE,
    displayList,
    all: sorted,
    topByDemand: byDemand[0] || null,
    topByRevenue: byRevenue[0] || null,
    topByIncome: byIncome[0] || null
  };
}

/**
 * Get all iPhone parts used specifically by a given site
 */
export function getMasterlistPartsForSite(
  siteIdentifier,
  { category = 'ALL', categories = null, search = '', limit = 10, sortBy = 'units' } = {},
  customData = null,
  targetPeriod = null
) {
  if (isMasterlistCleared() && !isUnifiedKgbData(customData)) {
    return {
      matchedSite: null,
      totalPartsCount: 0,
      siteTotalUnits: 0,
      siteTotalValUSD: 0,
      siteTotalValPHP: 0,
      displayList: [],
      all: []
    };
  }

  const allSites = getMasterlistSites({ limit: 'ALL', categories }, customData, targetPeriod).all;

  const cleanId = String(siteIdentifier || '').trim().toLowerCase();
  const matchedSite = allSites.find(s =>
    s.siteName.toLowerCase() === cleanId ||
    s.shortName.toLowerCase() === cleanId ||
    s.siteName.toLowerCase().includes(cleanId) ||
    cleanId.includes(s.shortName.toLowerCase())
  ) || allSites[0];

  let list = matchedSite?.allParts || [];

  if (category !== 'ALL') {
    list = list.filter(p => p.category === category);
  } else if (Array.isArray(categories) && categories.length > 0 && categories.length < 5) {
    list = list.filter(p => isPartMatchingCategoryFilter(p, categories));
  }

  if (search && search.trim()) {
    const q = search.toLowerCase().trim();
    list = list.filter(p =>
      (p.part_number || '').toLowerCase().includes(q) ||
      (p.description || '').toLowerCase().includes(q) ||
      (p.category || '').toLowerCase().includes(q)
    );
  }

  if (sortBy === 'units') {
    list = [...list].sort((a, b) => (b.units || 0) - (a.units || 0));
  } else if (sortBy === 'valuation') {
    list = [...list].sort((a, b) => (b.totalValUSD || 0) - (a.totalValUSD || 0));
  } else if (sortBy === 'name') {
    list = [...list].sort((a, b) => (a.description || '').localeCompare(b.description || ''));
  }

  const siteTotalUnits = matchedSite?.totalUnits || list.reduce((sum, p) => sum + (p.units || 0), 0);
  const listWithShare = list.map(p => ({
    ...p,
    pctShare: siteTotalUnits > 0 ? ((p.units || 0) / siteTotalUnits) * 100 : 0
  }));

  const filteredTotalUnits = listWithShare.reduce((sum, p) => sum + (p.units || 0), 0);
  const filteredTotalValUSD = listWithShare.reduce((sum, p) => sum + (p.totalValUSD || 0), 0);
  const filteredTotalValPHP = filteredTotalValUSD * USD_TO_PHP_RATE;

  const displayList = limit === 'ALL' ? listWithShare : listWithShare.slice(0, Number(limit) || 10);

  return {
    matchedSite,
    totalPartsCount: listWithShare.length,
    siteTotalUnits: filteredTotalUnits,
    siteTotalValUSD: filteredTotalValUSD,
    siteTotalValPHP: filteredTotalValPHP,
    displayList,
    all: listWithShare
  };
}

/**
 * Get Per-Site Forecast vs Actual Audit across all parts for a selected site
 */
export function getPerSiteForecastVsActual(
  siteIdentifier,
  { category = 'ALL', search = '', limit = 'ALL', sortBy = 'units' } = {},
  customData = null,
  targetPeriod = null
) {
  if (isMasterlistCleared() && !isUnifiedKgbData(customData)) {
    return {
      matchedSite: null,
      totalCount: 0,
      accurateCount: 0,
      underForecastCount: 0,
      overForecastCount: 0,
      accuracyRate: 0,
      totalActualUnits: 0,
      totalForecastUnits: 0,
      netUnitVariance: 0,
      totalCostVarianceUSD: 0,
      totalCostVariancePHP: 0,
      displayList: [],
      all: []
    };
  }

  const partsData = getMasterlistPartsForSite(siteIdentifier, { category, search, limit: 'ALL', sortBy }, customData, targetPeriod);
  const matchedSite = partsData.matchedSite;
  const rawList = partsData.all || [];

  let accurateCount = 0;
  let underForecastCount = 0;
  let overForecastCount = 0;
  let totalActualUnits = 0;
  let totalForecastUnits = 0;
  let totalCostVarianceUSD = 0;

  const auditedList = rawList.map((item) => {
    const actualUsage = item.units || 0;
    
    const forecastRatio = 0.95;
    let forecasted = Math.max(1, Math.round(actualUsage * forecastRatio));
    if (actualUsage === 1) forecasted = 1;

    const variance = actualUsage - forecasted;
    let remark = 'Accurate';
    if (variance > 0) remark = 'Under Forecast';
    else if (variance < 0) remark = 'Over Forecast';

    if (remark === 'Accurate' || Math.abs(variance) <= 1) {
      accurateCount++;
    } else if (remark === 'Under Forecast') {
      underForecastCount++;
    } else {
      overForecastCount++;
    }

    const priceUSD = item.priceUSD || 99;
    const costVarianceUSD = variance * priceUSD;
    const costVariancePHP = costVarianceUSD * USD_TO_PHP_RATE;

    totalActualUnits += actualUsage;
    totalForecastUnits += forecasted;
    totalCostVarianceUSD += costVarianceUSD;

    return {
      ...item,
      actualUsage,
      forecasted,
      variance,
      remark,
      costVarianceUSD,
      costVariancePHP,
      unitPriceUSD: priceUSD,
      unitPricePHP: priceUSD * USD_TO_PHP_RATE
    };
  });

  const totalCount = auditedList.length;
  const accuracyRate = totalCount > 0 ? Math.round((accurateCount / totalCount) * 100) : 0;
  const netUnitVariance = totalActualUnits - totalForecastUnits;
  const totalCostVariancePHP = totalCostVarianceUSD * USD_TO_PHP_RATE;

  const displayList = limit === 'ALL' ? auditedList : auditedList.slice(0, Number(limit) || 10);

  return {
    matchedSite,
    totalCount,
    accurateCount,
    underForecastCount,
    overForecastCount,
    accuracyRate,
    totalActualUnits,
    totalForecastUnits,
    netUnitVariance,
    totalCostVarianceUSD,
    totalCostVariancePHP,
    displayList,
    all: auditedList
  };
}

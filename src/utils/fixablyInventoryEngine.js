import * as XLSX from 'xlsx';
import knownDcSerialsList from '../data/knownDcSerials.json' with { type: 'json' };
import {
  OFFICIAL_BRANCH_DIRECTORY,
  resolveBranchDirectoryEntry,
  resolveCanonicalSiteName
} from '../constants/branchDirectory.js';
import { normalizeSite, normalizeDate } from './siteTransfersReconciler.js';
import { getPartCategory } from './categoryFilter.js';
import { resolveCanonicalIPhoneModel } from './partResolver.js';
import { analyzeSerialAnomaly } from './serialAnomalyDetector.js';

export { normalizeSite, normalizeDate };

// Pre-index known DC transfer serials for O(1) matching
const KNOWN_DC_SERIALS_SET = new Set(
  (knownDcSerialsList || []).map(s => String(s || '').trim().toUpperCase()).filter(Boolean)
);

/**
 * Standardized site code to branch directory mapping
 */
export const STANDARDIZED_SITE_CODES = [
  { code: 'ABR', name: 'MOBILECARE - DAVAO', city: 'Davao' },
  { code: 'ANX', name: 'MOBILECARE - APP THE ANNEX', city: 'The Annex' },
  { code: 'BHS', name: 'MOBILECARE - APP BONIFACIO HIGH STREET', city: 'Bonifacio High Street' },
  { code: 'CDO', name: 'MOBILECARE - CAGAYAN DE ORO', city: 'Cagayan De Oro' },
  { code: 'CEB', name: 'MOBILECARE - CEBU', city: 'Cebu' },
  { code: 'COT', altCode: 'CBO', name: 'MOBILECARE SERVICES - COTABATO', city: 'Cotabato' },
  { code: 'FES', name: 'MOBILECARE - APP FESTIVAL MALL', city: 'Festival Mall' },
  { code: 'GB3', name: 'MOBILECARE - APP GREENBELT 3', city: 'Greenbelt 3' },
  { code: 'GL5', name: 'MOBILECARE - GLORIETTA 5', city: 'Glorietta 5' },
  { code: 'ILO', altCode: 'APP ILO', name: 'MOBILECARE - FESTIVE WALK ILOILO', city: 'Iloilo' },
  { code: 'LAN', name: 'MOBILECARE - APP SM LANANG', city: 'SM Lanang' },
  { code: 'LAU', name: 'MOBILECARE - LA UNION', city: 'La Union' },
  { code: 'LIM', name: 'MOBILECARE - LIMA ESTATE', city: 'Lima Estate' },
  { code: 'MAG', altCode: 'RM', name: 'MOBILECARE - APP MAGNOLIA', city: 'Magnolia' },
  { code: 'MEG', name: 'MOBILECARE - APP MEGAMALL', city: 'Megamall' },
  { code: 'MOA', name: 'MOBILECARE - APP MALL OF ASIA', city: 'Mall of Asia' },
  { code: 'MRK', name: 'MOBILECARE - SM MARIKINA', city: 'SM Marikina' },
  { code: 'NAG', name: 'MOBILECARE - NAGA', city: 'Naga' },
  { code: 'NES', name: 'MOBILECARE - NORTHEAST SQUARE', city: 'Northeast Square' },
  { code: 'NPM', name: 'MOBILECARE - NEWPOINT MALL', city: 'Newpoint Mall' },
  { code: 'POD', name: 'MOBILECARE - THE PODIUM', city: 'The Podium' },
  { code: 'PPM', name: 'MOBILECARE - APP POWER PLANT MALL', city: 'Power Plant Mall' },
  { code: 'SMS', name: "MOBILECARE - S'MAISON", city: "S'Maison" },
  { code: 'TRI', name: 'MOBILECARE - APP TRINOMA', city: 'Trinoma' },
  { code: 'VER', altCode: 'VN', name: 'MOBILECARE - VERTIS NORTH', city: 'Vertis North' },
  { code: 'ZAM', name: 'MOBILECARE - ZAMBOANGA', city: 'Zamboanga' }
];

/**
 * Aging Bracket Constants
 */
export const AGING_BRACKETS = {
  IN_STOCK: 'In Stock',
  SLOW_MOVING: 'Slow-Moving',
  NON_MOVING: 'Non-Moving',
  DEAD_STOCK: 'Dead Stock'
};

/**
 * Calculates aging days and assigns categorization matching Fixably reporting.
 * - In Stock (Active): < 60 days
 * - Slow-Moving: 60 - 89 days
 * - Non-Moving: 90 - 179 days
 * - Dead Stock: >= 180 days (Label: "Dead Stock - Action Required (X days)")
 */
export function calculateAging(lastReceivedDate, currentDate = new Date()) {
  const normDateStr = normalizeDate(lastReceivedDate);
  if (!normDateStr) {
    return {
      days: 0,
      bracket: AGING_BRACKETS.IN_STOCK,
      statusLabel: 'In Stock (Active)',
      badgeColor: '#10b981',
      badgeBg: '#ecfdf5',
      receivedDate: ''
    };
  }

  const recDate = new Date(`${normDateStr}T00:00:00Z`);
  const curr = typeof currentDate === 'string' ? new Date(`${currentDate.split('T')[0]}T00:00:00Z`) : new Date(currentDate);
  const diffMs = curr.getTime() - recDate.getTime();
  const days = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));

  if (days >= 180) {
    return {
      days,
      bracket: AGING_BRACKETS.DEAD_STOCK,
      statusLabel: `Dead Stock - Action Required (${days} days)`,
      badgeColor: '#dc2626',
      badgeBg: '#fef2f2',
      receivedDate: normDateStr
    };
  }
  if (days >= 90) {
    return {
      days,
      bracket: AGING_BRACKETS.NON_MOVING,
      statusLabel: `Non-Moving (${days} days)`,
      badgeColor: '#ea580c',
      badgeBg: '#fff7ed',
      receivedDate: normDateStr
    };
  }
  if (days >= 60) {
    return {
      days,
      bracket: AGING_BRACKETS.SLOW_MOVING,
      statusLabel: `Slow-Moving (${days} days)`,
      badgeColor: '#d97706',
      badgeBg: '#fffbeb',
      receivedDate: normDateStr
    };
  }
  return {
    days,
    bracket: AGING_BRACKETS.IN_STOCK,
    statusLabel: `In Stock (${days} days)`,
    badgeColor: '#16a34a',
    badgeBg: '#f0fdf4',
    receivedDate: normDateStr
  };
}

/**
 * Determines whether a normalized site code or item belongs to Central DC Warehouse.
 */
export function isFixablyDcSite(siteOrItem) {
  if (!siteOrItem) return false;
  if (typeof siteOrItem === 'object') {
    if (siteOrItem.isDcSite || siteOrItem.is_dc) return true;
    const rawCode = String(siteOrItem.siteCode || siteOrItem.site_code || siteOrItem.cleanSiteCode || siteOrItem.code || '').trim().toUpperCase();
    if (rawCode === 'DC' || rawCode === 'DC-MDC' || rawCode === 'MDC') return true;
    const rawId = String(siteOrItem.siteId || siteOrItem.current_site_id || siteOrItem.id || '').trim().toLowerCase();
    if (rawId === 'site-dc') return true;
    const norm = normalizeSite(siteOrItem.stockName || siteOrItem.originalStockName || '');
    return norm.code === 'DC';
  }
  const clean = String(siteOrItem).trim().toUpperCase();
  if (clean === 'DC' || clean === 'DC-MDC' || clean === 'MDC' || clean === 'SITE-DC') return true;
  return normalizeSite(clean).code === 'DC';
}

/**
 * Infers the canonical Central DC intake assignment tag from Fixably Stock Name / Stock Type.
 */
export function inferDcAssignmentFromStockName(stockName = '', stockType = '') {
  const combined = `${stockName || ''} ${stockType || ''}`.toUpperCase();
  if (/\bCTS\b/.test(combined) || combined.includes('CONVERT TO STOCK')) return 'CTS - Convert to Stock';
  if (combined.includes('CRBR')) return 'DC - CRBR';
  if (combined.includes('SVNR')) return 'SVNR - Service Non-Repair';
  if (combined.includes('TRANSFER')) return 'Transfer Parts';
  return 'MDC - Forecasting';
}

/**
 * Classifies an item/serial as DC Stock vs MSPI-Owned / C/I REP.
 */
export function classifyStockType(serial, stockName = '', stockType = '', dynamicDcSerials = null) {
  const cleanSerial = String(serial || '').trim().toUpperCase();
  const cleanStockName = String(stockName || '').toUpperCase();
  const cleanStockType = String(stockType || '').toUpperCase();

  // 1. Check if serial is in dynamic DC serials set (passed from stock_transfer.csv)
  if (cleanSerial && dynamicDcSerials && dynamicDcSerials.has(cleanSerial)) {
    return 'DC Stock';
  }

  // 2. Check if serial is in known DC transfer serials set
  if (cleanSerial && KNOWN_DC_SERIALS_SET.has(cleanSerial)) {
    return 'DC Stock';
  }

  // 3. Check if stockName or stockType explicitly indicates DC origin
  if (cleanStockName.includes('DC') || cleanStockType.includes('DC')) {
    return 'DC Stock';
  }

  // Default to MSPI-Owned / C/I REP
  return 'MSPI-Owned / C/I REP';
}

/**
 * Robust CSV line parser handling semicolons or commas and quoted values with commas/semicolons.
 */
export function parseDelimitedLine(line, delim = ';') {
  const result = [];
  let current = '';
  let inQuotes = false;
  
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++; // skip escaped quote
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === delim && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Helper to extract plain text string from File, Blob, ArrayBuffer, or string.
 */
export async function extractTextContent(fileOrContent, expectedType = null) {
  if (typeof fileOrContent === 'string') return fileOrContent;

  const convertWorkbookBufferToCsv = (buf) => {
    const wb = XLSX.read(buf, { type: 'array' });
    if (!wb.SheetNames || wb.SheetNames.length === 0) return '';
    let targetSheet = wb.SheetNames[0];
    if (expectedType === 'stock_transfer') {
      const match = wb.SheetNames.find(n => /transfer/i.test(n));
      if (match) targetSheet = match;
    } else if (expectedType === 'kgb_used') {
      const match = wb.SheetNames.find(n => /kgb|used/i.test(n));
      if (match) targetSheet = match;
    } else if (expectedType === 'site_stock') {
      const match = wb.SheetNames.find(n => /site\s*stock|inventory|master/i.test(n));
      if (match) targetSheet = match;
    }
    return XLSX.utils.sheet_to_csv(wb.Sheets[targetSheet]);
  };

  if (fileOrContent && typeof fileOrContent.arrayBuffer === 'function' && /\.(xlsx|xls)$/i.test(fileOrContent.name || '')) {
    const buf = await fileOrContent.arrayBuffer();
    return convertWorkbookBufferToCsv(buf);
  }
  if (fileOrContent && typeof fileOrContent.text === 'function') {
    return await fileOrContent.text();
  }
  if (fileOrContent instanceof ArrayBuffer) {
    const u8 = new Uint8Array(fileOrContent);
    if (u8.length > 4 && u8[0] === 0x50 && u8[1] === 0x4b) {
      return convertWorkbookBufferToCsv(fileOrContent);
    }
    return new TextDecoder().decode(fileOrContent);
  }
  if (fileOrContent && fileOrContent.data) {
    return String(fileOrContent.data);
  }
  return '';
}

/**
 * Auto-detects and validates an uploaded Fixably file.
 * Returns { valid, detectedType, rowCount, delimiter, message, error, validationDetails }
 * Types: 'site_stock' | 'kgb_used' | 'stock_transfer'
 */
export async function validateFixablyFile(fileOrContent, expectedType = null) {
  try {
    const text = await extractTextContent(fileOrContent, expectedType);
    if (!text || text.trim().length === 0) {
      return { valid: false, error: 'The file is empty.' };
    }

    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length < 2) {
      return { valid: false, error: 'File contains no data rows.' };
    }

    const first5Lines = lines.slice(0, 5).join('\n').toLowerCase();
    let detectedType = null;
    let delimiter = ',';

    // 1. Detect KGB Used Report
    if (
      first5Lines.includes('product kgb') ||
      first5Lines.includes('kgb') ||
      first5Lines.includes('gsx kbb / kgb') ||
      (first5Lines.includes('repair closed date') && first5Lines.includes('order id'))
    ) {
      detectedType = 'kgb_used';
      delimiter = lines[0].includes(';') ? ';' : ',';
    }
    // 2. Detect Stock Transfer Report
    else if (
      first5Lines.includes('stock transfer') ||
      (first5Lines.includes('from stock') && first5Lines.includes('to stock')) ||
      (first5Lines.includes('transfer received') && first5Lines.includes('transfer quantity'))
    ) {
      detectedType = 'stock_transfer';
      delimiter = lines[0].includes(';') ? ';' : ',';
    }
    // 3. Detect Site Stock (output.csv)
    else if (
      (first5Lines.includes('stock name') || first5Lines.includes('mspi-owned') || first5Lines.includes('stock type')) &&
      first5Lines.includes('part number')
    ) {
      detectedType = 'site_stock';
      delimiter = lines[0].includes(';') ? ';' : ',';
    }

    if (!detectedType) {
      return {
        valid: false,
        error: 'Unable to recognize Fixably report structure. Please check the file headers.'
      };
    }

    if (expectedType && detectedType !== expectedType) {
      const typeLabels = {
        site_stock: 'Site Stocks (output.csv)',
        kgb_used: 'GSX KGB Used Report',
        stock_transfer: 'Stock Transfers Report'
      };
      return {
        valid: false,
        detectedType,
        error: `Incorrect file: Detected ${typeLabels[detectedType]}, but this slot expects ${typeLabels[expectedType]}.`
      };
    }

    // Determine exact header row index (accounting for report title lines like "Custom reports - Inventory Value")
    let headerIdx = 0;
    if (detectedType === 'site_stock') {
      for (let i = 0; i < Math.min(10, lines.length); i++) {
        const lower = lines[i].toLowerCase();
        if (
          lower.includes('part number') ||
          lower.includes('part description') ||
          lower.includes('product code') ||
          (lower.includes('stock name') && (lower.includes('serial') || lower.includes('quantity')))
        ) {
          headerIdx = i;
          delimiter = lines[i].includes(';') ? ';' : ',';
          break;
        }
      }
    } else if (detectedType === 'kgb_used') {
      for (let i = 0; i < Math.min(5, lines.length); i++) {
        const lower = lines[i].toLowerCase();
        if (lower.includes('product kgb') || lower.includes('order id') || lower.includes('repair closed')) {
          headerIdx = i;
          delimiter = lines[i].includes(';') ? ';' : ',';
          break;
        }
      }
    } else if (detectedType === 'stock_transfer') {
      for (let i = 0; i < Math.min(5, lines.length); i++) {
        const lower = lines[i].toLowerCase();
        if (lower.includes('from stock') || lower.includes('to stock') || lower.includes('serial number')) {
          headerIdx = i;
          delimiter = lines[i].includes(';') ? ';' : ',';
          break;
        }
      }
    }

    let calculatedRowCount = 0;
    let validationDetails = null;

    if (detectedType === 'site_stock') {
      const rawHeaderRow = parseDelimitedLine(lines[headerIdx], delimiter).map(h => h.trim().toLowerCase().replace(/^"|"$/g, '').replace(/^\ufeff/, ''));
      const idxStockName = rawHeaderRow.findIndex(h => h.includes('stock name') || h.includes('location') || h.includes('site') || h.includes('branch'));
      const idxQty = rawHeaderRow.findIndex(h => h.includes('quantity') || h.includes('qty'));
      const idxSerial = rawHeaderRow.findIndex(h => h.includes('serial') || h.includes('s/n'));
      const idxPart = rawHeaderRow.findIndex(h => h.includes('part number') || h.includes('product code'));
      const seenSerials = new Set();
      const branchSitesSet = new Set();
      let duplicateSerialsCount = 0;
      let missingFieldsCount = 0;
      let dcUnitsCount = 0;
      let branchUnitsCount = 0;
      let unserializedUnitsCount = 0;
      let serialAnomalyCount = 0;

      for (let i = headerIdx + 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const cols = parseDelimitedLine(lines[i], delimiter);
        if (!cols || cols.length <= 1) continue;
        const qty = idxQty !== -1 ? (parseInt((cols[idxQty] || '1').replace(/[^0-9]/g, ''), 10) || 1) : 1;
        calculatedRowCount += qty;
        const rawStock = idxStockName !== -1 ? String(cols[idxStockName] || '').replace(/^"|"$/g, '').trim() : '';
        const normStockSite = normalizeSite(rawStock);
        if (normStockSite.code === 'DC') {
          dcUnitsCount += qty;
        } else {
          branchUnitsCount += qty;
          if (normStockSite.code && normStockSite.code !== 'UNKNOWN') {
            branchSitesSet.add(normStockSite.code);
          }
        }
        const sn = idxSerial !== -1 ? String(cols[idxSerial] || '').replace(/^"|"$/g, '').trim().toUpperCase() : '';
        const pn = idxPart !== -1 ? String(cols[idxPart] || '').replace(/^"|"$/g, '').trim() : '';
        if (!pn) missingFieldsCount++;
        if (sn && analyzeSerialAnomaly(sn).isAnomaly) {
          serialAnomalyCount++;
        }
        if (sn && !['NOT VISIBLE', 'N/A', 'N//A', 'NONE', 'UNKNOWN', 'FOR DELETE'].includes(sn)) {
          if (seenSerials.has(sn)) duplicateSerialsCount++;
          else seenSerials.add(sn);
        } else {
          unserializedUnitsCount += qty;
        }
      }
      validationDetails = {
        totalRows: calculatedRowCount,
        dcUnitsCount,
        branchUnitsCount,
        hasDcStock: dcUnitsCount > 0,
        branchSitesCount: branchSitesSet.size,
        unserializedUnitsCount,
        uniqueSerials: seenSerials.size,
        duplicateCount: duplicateSerialsCount,
        missingFieldsCount,
        serialAnomalyCount,
        warnings: [
          ...(serialAnomalyCount > 0 ? [`${serialAnomalyCount} unusual/invalid serial number(s) flagged for DC review.`] : []),
          ...(duplicateSerialsCount > 0 ? [`${duplicateSerialsCount} duplicate serial(s) detected in Site Stock.`] : []),
          ...(missingFieldsCount > 0 ? [`${missingFieldsCount} row(s) missing part numbers.`] : [])
        ]
      };
    } else if (detectedType === 'stock_transfer') {
      calculatedRowCount = Math.max(0, lines.length - headerIdx - 1);
      const parsedTransfer = await parseStockTransferCsv(text);
      if (parsedTransfer.success) {
        validationDetails = {
          totalRows: calculatedRowCount,
          validRows: parsedTransfer.validRows,
          siteToSiteCount: parsedTransfer.siteToSiteCount,
          dcToSiteCount: parsedTransfer.dcToSiteTransfers?.length || 0,
          returnToDcCount: parsedTransfer.returnToDcCount || 0,
          adjustmentsCount: parsedTransfer.adjustmentsCount || 0,
          duplicateCount: parsedTransfer.validation?.duplicateCount || 0,
          missingFieldsCount: parsedTransfer.validation?.missingFieldsCount || 0,
          warnings: parsedTransfer.validation?.warnings || []
        };
      }
    } else {
      calculatedRowCount = Math.max(0, lines.length - headerIdx - 1);
    }

    const dcBreakdownSuffix = detectedType === 'site_stock' && validationDetails?.dcUnitsCount > 0
      ? ` — ${validationDetails.dcUnitsCount.toLocaleString()} Central DC + ${validationDetails.branchUnitsCount.toLocaleString()} Branch units`
      : '';

    return {
      valid: true,
      detectedType,
      rowCount: calculatedRowCount,
      delimiter,
      validationDetails,
      message: `Valid ${detectedType === 'site_stock' ? 'Site Stocks' : detectedType === 'kgb_used' ? 'KGB Used' : 'Stock Transfers'} file (${calculatedRowCount.toLocaleString()} rows${dcBreakdownSuffix})`
    };
  } catch (err) {
    return { valid: false, error: `Validation error: ${err?.message || err}` };
  }
}

/**
 * Parses KGB Used report CSV/text.
 * Skips report title row if present, extracts closed repairs and serials.
 */
export async function parseKgbUsedCsv(fileOrContent) {
  try {
    const text = await extractTextContent(fileOrContent, 'kgb_used');
    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length < 2) {
      return { success: false, error: 'KGB Used file is empty.' };
    }

    // Determine header row (typically row 0 or 1)
    let headerIdx = 0;
    for (let i = 0; i < Math.min(5, lines.length); i++) {
      const lower = lines[i].toLowerCase();
      if (lower.includes('product kgb') || lower.includes('order id') || lower.includes('repair closed')) {
        headerIdx = i;
        break;
      }
    }

    const delim = lines[headerIdx].includes(';') ? ';' : ',';
    const rawHeaders = parseDelimitedLine(lines[headerIdx], delim).map(h => h.trim().toLowerCase().replace(/^"|"$/g, '').replace(/^\ufeff/, ''));
    const firstEmptyHeaderIdx = rawHeaders.findIndex((h, i) => i >= 4 && !h);
    const headers = firstEmptyHeaderIdx !== -1 ? rawHeaders.slice(0, firstEmptyHeaderIdx) : rawHeaders;

    const getIdx = (patterns) => headers.findIndex(h => patterns.some(p => h.includes(p)));

    const idxOrder = getIdx(['order id', 'order', 'repair id']);
    const idxLoc = getIdx(['location name', 'location', 'site', 'branch']);
    const idxRepairNum = getIdx(['gsx repair number', 'repair number', 'repair no']);
    const idxStrategy = getIdx(['gsx repair strategy', 'strategy']);
    const idxStatus = getIdx(['current gsx status', 'gsx status', 'status']);
    const idxClosedDate = getIdx(['repair closed date', 'closed date', 'repair date', 'date']);
    const idxCode = getIdx(['product code', 'part number', 'code']);
    const idxDesc = getIdx(['product description', 'description', 'part desc']);
    const idxKgb = getIdx(['product kgb', 'kgb', 'serial', 'consumed serial']);
    const idxKbb = getIdx(['product kbb', 'kbb', 'return serial']);

    if (idxKgb === -1) {
      return { success: false, error: 'Missing required "Product KGB" column in KGB Used file.' };
    }

    const kgbMap = new Map();
    let totalClosed = 0;

    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = parseDelimitedLine(lines[i], delim);
      if (!cols || cols.length <= idxKgb) continue;

      const serial = String(cols[idxKgb] || '').replace(/^"|"$/g, '').trim().toUpperCase();
      const status = String(cols[idxStatus] || '').replace(/^"|"$/g, '').trim().toUpperCase();
      const rawDate = cols[idxClosedDate] || '';
      const orderId = String(cols[idxOrder] || '').replace(/^"|"$/g, '').trim();

      if (!serial) continue;

      const isClosed = status === 'SCOM' || status === 'SPCM' || !status || status.includes('SCOM') || status.includes('SPCM');
      if (isClosed) totalClosed++;

      kgbMap.set(serial, {
        serial,
        orderId,
        locationName: String(cols[idxLoc] || '').replace(/^"|"$/g, '').trim(),
        gsxRepairNumber: String(cols[idxRepairNum] || '').replace(/^"|"$/g, '').trim(),
        repairStrategy: String(cols[idxStrategy] || '').replace(/^"|"$/g, '').trim(),
        gsxStatus: status || 'SCOM',
        repairClosedDate: normalizeDate(rawDate),
        rawClosedDate: rawDate,
        productCode: String(cols[idxCode] || '').replace(/^"|"$/g, '').trim(),
        productDescription: String(cols[idxDesc] || '').replace(/^"|"$/g, '').trim(),
        productKbb: String(cols[idxKbb] || '').replace(/^"|"$/g, '').trim()
      });
    }

    return {
      success: true,
      totalRows: lines.length - headerIdx - 1,
      totalClosed,
      uniqueSerials: kgbMap.size,
      kgbMap
    };
  } catch (err) {
    console.error('parseKgbUsedCsv error:', err);
    return { success: false, error: `Failed to parse KGB Used file: ${err?.message || err}` };
  }
}

/**
 * Parses Stock Transfer report CSV/XLSX/text.
 * Skips report title row if present, extracts all DC transfer serials,
 * classifies Site-to-Site / DC-to-Site / Return / Adjustment transfers,
 * validates missing or duplicate rows, and builds chronological serial transfer chains.
 */
export async function parseStockTransferCsv(fileOrContent) {
  try {
    const text = await extractTextContent(fileOrContent, 'stock_transfer');
    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length < 2) {
      return { success: false, error: 'Stock Transfer file is empty.' };
    }

    // Determine header row
    let headerIdx = 0;
    for (let i = 0; i < Math.min(5, lines.length); i++) {
      const lower = lines[i].toLowerCase();
      if (lower.includes('from stock') || lower.includes('to stock') || lower.includes('serial number')) {
        headerIdx = i;
        break;
      }
    }

    const delim = lines[headerIdx].includes(';') ? ';' : ',';
    const headers = parseDelimitedLine(lines[headerIdx], delim).map(h => h.trim().toLowerCase().replace(/^"|"$/g, '').replace(/^\ufeff/, ''));

    const getIdx = (patterns) => headers.findIndex(h => patterns.some(p => h.includes(p)));

    const idxDate = getIdx(['transfer received date', 'received date', 'date']);
    const idxFrom = headers.findIndex(h => h === 'from stock' || h.startsWith('from ') || h === 'from' || h.includes('source stock'));
    // Note: Do NOT use h.includes('to') naively because "from stock" contains "to" in "s-to-ck"!
    const idxTo = headers.findIndex((h, idx) => idx !== idxFrom && (h === 'to stock' || h.startsWith('to ') || h === 'to' || h.includes('destination stock') || h.includes('target stock')));
    const idxCode = getIdx(['product code', 'part number', 'code']);
    const idxName = getIdx(['product name', 'description', 'name']);
    const idxQty = getIdx(['transfer quantity', 'quantity', 'qty']);
    const idxSerial = getIdx(['serial number', 'serial', 's/n']);
    const idxImei = getIdx(['imei number', 'imei']);
    const idxVal = getIdx(['transfer value', 'value', 'price']);

    if (idxSerial === -1) {
      return { success: false, error: 'Missing required "Serial Number" column in Stock Transfer file.' };
    }

    const dcSerials = new Set();
    const transfers = [];
    const siteToSiteTransfers = [];
    const dcToSiteTransfers = [];
    const returnToDcTransfers = [];
    const adjustmentTransfers = [];
    const duplicateRows = [];
    const missingFieldsRows = [];
    const seenTransferKeys = new Set();
    const serialTransferMap = new Map();

    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = parseDelimitedLine(lines[i], delim);
      if (!cols || cols.length <= 1) continue;

      const serial = String(cols[idxSerial] || '').replace(/^"|"$/g, '').trim().toUpperCase();
      const rawFromStock = idxFrom !== -1 ? String(cols[idxFrom] || '').replace(/^"|"$/g, '').trim() : '';
      const rawToStock = idxTo !== -1 ? String(cols[idxTo] || '').replace(/^"|"$/g, '').trim() : '';
      const fromStockUpper = rawFromStock.toUpperCase();
      const toStockUpper = rawToStock.toUpperCase();
      const productCode = idxCode !== -1 ? String(cols[idxCode] || '').replace(/^"|"$/g, '').trim().toUpperCase() : '';
      const productName = idxName !== -1 ? String(cols[idxName] || '').replace(/^"|"$/g, '').trim() : '';
      const receivedDate = idxDate !== -1 ? normalizeDate(cols[idxDate]) : '';
      const quantity = idxQty !== -1 ? (parseInt(String(cols[idxQty] || '1').replace(/[^0-9-]/g, ''), 10) || 1) : 1;
      const rawValStr = idxVal !== -1 ? String(cols[idxVal] || '').replace(/^"|"$/g, '').trim() : '0';
      const transferValue = parseFloat(rawValStr.replace(/[^0-9.-]/g, '')) || 0;
      const imei = idxImei !== -1 ? String(cols[idxImei] || '').replace(/^"|"$/g, '').trim() : '';

      if (!serial || ['NONE', 'N/A', 'UNKNOWN'].includes(serial)) {
        missingFieldsRows.push({
          rowNumber: i + 1,
          reason: 'Missing Serial Number',
          fromStock: rawFromStock,
          toStock: rawToStock,
          productCode
        });
        continue;
      }

      if (!rawFromStock || !rawToStock) {
        missingFieldsRows.push({
          rowNumber: i + 1,
          serialNumber: serial,
          reason: !rawFromStock ? 'Missing From Stock' : 'Missing To Stock',
          fromStock: rawFromStock,
          toStock: rawToStock,
          productCode
        });
        continue;
      }

      // Check for exact duplicate row in the same file
      const dedupeKey = `${serial}|${receivedDate}|${fromStockUpper}|${toStockUpper}|${productCode}`;
      if (seenTransferKeys.has(dedupeKey)) {
        duplicateRows.push({
          rowNumber: i + 1,
          serialNumber: serial,
          receivedDate,
          fromStock: rawFromStock,
          toStock: rawToStock,
          productCode
        });
        continue;
      }
      seenTransferKeys.add(dedupeKey);

      const fromSite = normalizeSite(rawFromStock);
      const toSite = normalizeSite(rawToStock);
      const isFromDc = fromStockUpper.includes('DC') || fromSite.code === 'DC';
      const isReturnToDc = (toStockUpper.includes('DC') || toSite.code === 'DC') && !isFromDc;
      const isAdjustment =
        fromStockUpper.includes('REPAIR') ||
        toStockUpper.includes('REPAIR') ||
        fromStockUpper.includes('FINISHED') ||
        toStockUpper.includes('FINISHED') ||
        fromStockUpper.includes('ADJUST') ||
        toStockUpper.includes('ADJUST');
      const isSiteToSite =
        !isFromDc &&
        !isReturnToDc &&
        !isAdjustment &&
        fromSite.code !== toSite.code &&
        fromSite.code !== 'UNKNOWN' &&
        toSite.code !== 'UNKNOWN';

      let transferType = 'DC-to-Site Transfer';
      if (isAdjustment) {
        transferType = 'Inventory Adjustment / Repair';
      } else if (isSiteToSite) {
        transferType = 'Site-to-Site Transfer';
      } else if (isReturnToDc) {
        transferType = 'Return to DC';
      } else if (!isFromDc && fromSite.code === toSite.code) {
        transferType = 'Internal Reclassification';
      }

      if (isFromDc) {
        dcSerials.add(serial);
      }

      const transferRecord = {
        id: `tr-${i + 1}-${serial}`,
        rowIndex: i + 1,
        receivedDate,
        fromStock: rawFromStock,
        toStock: rawToStock,
        fromSiteCode: fromSite.code,
        fromSiteName: fromSite.name,
        toSiteCode: toSite.code,
        toSiteName: toSite.name,
        productCode,
        productName,
        quantity,
        serialNumber: serial,
        imei,
        transferValue,
        isFromDc,
        isSiteToSite,
        isReturnToDc,
        isAdjustment,
        transferType,
        currentOwner: `${toSite.code}_MSPI-OWNED`
      };

      transfers.push(transferRecord);
      if (isSiteToSite) siteToSiteTransfers.push(transferRecord);
      else if (isAdjustment) adjustmentTransfers.push(transferRecord);
      else if (isReturnToDc) returnToDcTransfers.push(transferRecord);
      else if (isFromDc) dcToSiteTransfers.push(transferRecord);

      if (!serialTransferMap.has(serial)) {
        serialTransferMap.set(serial, []);
      }
      serialTransferMap.get(serial).push(transferRecord);
    }

    // Build chronological transfer chain per serial
    const enrichedSerialTransferMap = new Map();
    for (const [serial, rawChain] of serialTransferMap.entries()) {
      const sorted = [...rawChain].sort((a, b) => {
        if (a.receivedDate && b.receivedDate && a.receivedDate !== b.receivedDate) {
          return a.receivedDate.localeCompare(b.receivedDate);
        }
        return a.rowIndex - b.rowIndex;
      });

      const movementHistory = [];
      sorted.forEach((tr, idx) => {
        const fromCode = tr.fromSiteCode || 'DC';
        const toCode = tr.toSiteCode || 'UNKNOWN';
        if (idx === 0 && fromCode) {
          movementHistory.push(fromCode);
        }
        if (toCode && movementHistory[movementHistory.length - 1] !== toCode) {
          movementHistory.push(toCode);
        }
      });

      const latestTransfer = sorted[sorted.length - 1];
      const firstTransfer = sorted[0];
      const siteToSiteCount = sorted.filter(t => t.isSiteToSite).length;
      const latestOwnerCode = latestTransfer?.toSiteCode || 'DC';
      const currentOwner = `${latestOwnerCode}_MSPI-OWNED`;

      enrichedSerialTransferMap.set(serial, {
        serialNumber: serial,
        transfers: sorted,
        movementHistory,
        movementTrail: movementHistory.join(' → '),
        currentOwner,
        transferCount: sorted.length,
        siteToSiteCount,
        latestTransfer,
        firstTransfer
      });
    }

    const warnings = [];
    if (duplicateRows.length > 0) {
      warnings.push(`${duplicateRows.length} duplicate transfer record(s) automatically deduplicated.`);
    }
    if (missingFieldsRows.length > 0) {
      warnings.push(`${missingFieldsRows.length} row(s) skipped due to missing serial or stock fields.`);
    }

    return {
      success: true,
      totalRows: lines.length - headerIdx - 1,
      validRows: transfers.length,
      transfers,
      siteToSiteTransfers,
      dcToSiteTransfers,
      returnToDcTransfers,
      adjustmentTransfers,
      dcSerials,
      dcTransfersCount: dcSerials.size,
      siteToSiteCount: siteToSiteTransfers.length,
      returnToDcCount: returnToDcTransfers.length,
      adjustmentsCount: adjustmentTransfers.length,
      serialTransferMap: enrichedSerialTransferMap,
      validation: {
        totalRawRows: lines.length - headerIdx - 1,
        validRows: transfers.length,
        duplicateCount: duplicateRows.length,
        duplicateRows: duplicateRows.slice(0, 50),
        missingFieldsCount: missingFieldsRows.length,
        missingFieldsRows: missingFieldsRows.slice(0, 50),
        warnings
      }
    };
  } catch (err) {
    console.error('parseStockTransferCsv error:', err);
    return { success: false, error: `Failed to parse Stock Transfer file: ${err?.message || err}` };
  }
}

/**
 * Parses Fixably export CSV (e.g. output.csv) and joins with optional KGB & Transfer records.
 */
export async function parseFixablyExportCsv(fileOrContent, options = {}) {
  try {
    let text = '';
    let fileName = 'output.csv';

    if (typeof fileOrContent === 'string') {
      text = fileOrContent;
    } else if (fileOrContent && (typeof fileOrContent.text === 'function' || typeof fileOrContent.arrayBuffer === 'function')) {
      fileName = fileOrContent.name || fileName;
      text = await extractTextContent(fileOrContent, 'site_stock');
    } else if (fileOrContent instanceof ArrayBuffer) {
      text = await extractTextContent(fileOrContent, 'site_stock');
    } else if (fileOrContent && fileOrContent.data) {
      text = String(fileOrContent.data);
    } else {
      return { success: false, error: 'Invalid file input for Fixably CSV parsing.' };
    }

    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length < 2) {
      return { success: false, error: 'CSV file contains no inventory records.' };
    }

    // Determine header row (typically row 0, or row 1 when a report title row is present)
    let headerIdx = 0;
    for (let i = 0; i < Math.min(10, lines.length); i++) {
      const lower = lines[i].toLowerCase();
      if (
        lower.includes('part number') ||
        lower.includes('part description') ||
        lower.includes('product code') ||
        (lower.includes('stock name') && (lower.includes('serial') || lower.includes('quantity')))
      ) {
        headerIdx = i;
        break;
      }
    }

    // Auto-detect delimiter (; or ,) from header row
    const delim = lines[headerIdx].includes(';') ? ';' : ',';
    const rawHeaderRow = parseDelimitedLine(lines[headerIdx], delim).map(h => h.trim().toLowerCase().replace(/^"|"$/g, '').replace(/^\ufeff/, ''));
    const firstEmptyColIdx = rawHeaderRow.findIndex((h, i) => i >= 4 && !h);
    const headerRow = firstEmptyColIdx !== -1 ? rawHeaderRow.slice(0, firstEmptyColIdx) : rawHeaderRow;

    const getColIdx = (aliases) => headerRow.findIndex(h => aliases.some(a => h.includes(a)));

    const idxStockName = getColIdx(['stock name', 'location', 'site', 'branch']);
    const idxStockType = getColIdx(['stock type', 'type']);
    const idxPartNumber = getColIdx(['part number', 'part #', 'p/n', 'product code', 'code']);
    const idxPartDesc = getColIdx(['part description', 'product description', 'description', 'desc', 'product name']);
    const idxPartSerial = getColIdx(['part serial', 'serial number', 'serial', 's/n', 'imei']);
    const idxPartImei = getColIdx(['part imei', 'imei']);
    const idxLastReceived = getColIdx(['last received date', 'received date', 'last received', 'date']);
    const idxQty = getColIdx(['quantity', 'qty']);
    const idxPartValue = getColIdx(['part value', 'unit value', 'value', 'price']);
    const idxTotalValue = getColIdx(['total value', 'total']);

    if (idxPartNumber === -1 && idxPartDesc === -1) {
      return { success: false, error: 'Required column "Part Number" was not found in the CSV header.' };
    }

    const currentDate = options.currentDate || new Date();
    const dynamicDcSerials = options.dynamicDcSerials instanceof Set ? options.dynamicDcSerials : null;
    const kgbUsedMap = options.kgbUsedMap instanceof Map ? options.kgbUsedMap : null;
    const serialTransferMap = options.serialTransferMap instanceof Map ? options.serialTransferMap : null;
    const siteCatalog = options.sites || [];

    const resolveMatchedSite = (normSite) => {
      const isDcNorm = normSite.code === 'DC' || normSite.code === 'DC-MDC';
      const matchedSite = siteCatalog.find(s => {
        if (!s) return false;
        const code = String(s.code || '').toUpperCase();
        const clean = code.replace(/^(ASP|APP)\s+/, '');
        if (isDcNorm) {
          return Boolean(s.is_dc || code === 'DC-MDC' || code === 'DC' || s.id === 'site-dc');
        }
        return code === normSite.code || clean === normSite.code ||
          (normSite.code === 'VER' && (clean === 'VN' || code === 'ASP VN')) ||
          (normSite.code === 'MAG' && (clean === 'RM' || code === 'APP RM')) ||
          (normSite.code === 'ILO' && (clean === 'ILO' || code === 'ASP ILO')) ||
          (normSite.code === 'COT' && (clean === 'COT' || code === 'ASP COT'));
      });
      const siteCode = isDcNorm ? 'DC' : normSite.code;
      const siteName = matchedSite?.name || normSite.name;
      const siteId = matchedSite?.id || (isDcNorm ? 'site-dc' : `site-${siteCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}`);
      return { matchedSite, siteCode, siteName, siteId, isDcSite: isDcNorm };
    };

    const items = [];
    const investigationItems = [];
    const siteMap = new Map();
    const partsCatalogMap = new Map();
    const seenSerials = new Set();
    const siteMaxDateMap = new Map();
    const allSiteStockDates = [];
    let totalNetworkUnits = 0;
    let totalNetworkValue = 0;
    const globalAgingCounts = {
      [AGING_BRACKETS.IN_STOCK]: 0,
      [AGING_BRACKETS.SLOW_MOVING]: 0,
      [AGING_BRACKETS.NON_MOVING]: 0,
      [AGING_BRACKETS.DEAD_STOCK]: 0
    };
    const globalClassificationCounts = {
      'DC Stock': 0,
      'MSPI-Owned / C/I REP': 0
    };

    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = parseDelimitedLine(lines[i], delim);
      if (!cols || cols.length <= 1) continue;

      const rawStockName = (cols[idxStockName] || '').replace(/^"|"$/g, '').trim();
      const rawStockType = (cols[idxStockType] || '').replace(/^"|"$/g, '').trim();
      const rawPartNumber = (cols[idxPartNumber] || '').replace(/^"|"$/g, '').trim();
      const rawDescription = (cols[idxPartDesc] || '').replace(/^"|"$/g, '').trim();
      const rawSerial = (cols[idxPartSerial] || '').replace(/^"|"$/g, '').trim();
      const rawImei = idxPartImei !== -1 ? (cols[idxPartImei] || '').replace(/^"|"$/g, '').trim() : '';
      const rawLastReceived = (cols[idxLastReceived] || '').replace(/^"|"$/g, '').trim();
      const rawQty = parseInt((cols[idxQty] || '1').replace(/[^0-9]/g, ''), 10) || 1;
      const rawPartVal = parseFloat((cols[idxPartValue] || '0').replace(/[^0-9.]/g, '')) || 0;
      const rawTotalVal = parseFloat((cols[idxTotalValue] || '0').replace(/[^0-9.]/g, '')) || (rawPartVal * rawQty);

      if (!rawPartNumber && !rawDescription) continue;

      const cleanPn = rawPartNumber.split(/[;,]/)[0].trim().toUpperCase();
      const cleanSerial = rawSerial.trim().toUpperCase();
      const isBlankSerial = !cleanSerial || ['NOT VISIBLE', 'N/A', 'N//A', 'NONE', 'UNKNOWN', 'FOR DELETE'].includes(cleanSerial);
      if (!isBlankSerial) {
        seenSerials.add(cleanSerial);
      }

      // Site normalization
      const normSite = normalizeSite(rawStockName);
      let { matchedSite, siteCode, siteName, siteId } = resolveMatchedSite(normSite);
      const originalNormCode = normSite.code;
      const originalReceivedDate = normalizeDate(rawLastReceived);
      if (originalReceivedDate) {
        allSiteStockDates.push(originalReceivedDate);
        const prevMax = siteMaxDateMap.get(originalNormCode) || '';
        if (originalReceivedDate > prevMax) {
          siteMaxDateMap.set(originalNormCode, originalReceivedDate);
        }
      }

      let effectiveStockName = rawStockName;
      let effectiveLastReceived = rawLastReceived;
      let wasRelocatedByTransfer = false;

      // Cross-File Reconciliation with Stock Transfers
      const transferChain = (!isBlankSerial && serialTransferMap) ? serialTransferMap.get(cleanSerial) : null;
      const latestTr = transferChain?.latestTransfer || null;
      if (
        latestTr &&
        latestTr.toSiteCode &&
        latestTr.toSiteCode !== 'UNKNOWN' &&
        !latestTr.isAdjustment &&
        latestTr.toSiteCode !== originalNormCode &&
        latestTr.receivedDate
      ) {
        // For live DC stock in Inventory Value.csv, only relocate out of DC if the outbound transfer happened STRICTLY AFTER
        // the DC received date. Same-day or undated historical transfers must never steal active Central DC stock.
        const canRelocateFromDc = originalNormCode === 'DC'
          ? Boolean(originalReceivedDate && latestTr.receivedDate > originalReceivedDate && latestTr.toSiteCode !== 'DC' && !latestTr.isReturnToDc)
          : (latestTr.toSiteCode === 'DC' || latestTr.isReturnToDc)
            ? Boolean(originalReceivedDate && latestTr.receivedDate > originalReceivedDate)
            : (!originalReceivedDate || latestTr.receivedDate >= originalReceivedDate);

        if (canRelocateFromDc) {
          const destNormSite = normalizeSite(latestTr.toStock || latestTr.toSiteCode);
          const destResolved = resolveMatchedSite(destNormSite);
          matchedSite = destResolved.matchedSite;
          siteCode = destResolved.siteCode;
          siteName = destResolved.siteName;
          siteId = destResolved.siteId;
          effectiveStockName = latestTr.toStock || `${destNormSite.code}_MSPI-Owned`;
          effectiveLastReceived = latestTr.receivedDate;
          wasRelocatedByTransfer = true;
        }
      }

      // Stock Classification
      const stockClassification = classifyStockType(cleanSerial, effectiveStockName, rawStockType, dynamicDcSerials);

      // Aging
      const aging = calculateAging(effectiveLastReceived, currentDate);

      // Cross-File Reconciliation with KGB Used
      const kgbMatch = !isBlankSerial && kgbUsedMap ? kgbUsedMap.get(cleanSerial) : null;
      const isFlaggedInvestigation = Boolean(kgbMatch);

      const shouldExpandQty = Boolean(options.expandQuantity);
      const qtyUnits = (shouldExpandQty && rawQty > 1) ? rawQty : 1;
      const effectivePartVal = rawPartVal > 0 ? rawPartVal : (latestTr?.transferValue || 0);
      const effectiveUnitVal = shouldExpandQty ? effectivePartVal : (rawTotalVal > 0 ? rawTotalVal : effectivePartVal * rawQty);
      const effectiveUnitQty = shouldExpandQty ? 1 : rawQty;

      const resolvedNormCode = normalizeSite(effectiveStockName).code || siteCode;
      const defaultMovement = stockClassification === 'DC Stock' && resolvedNormCode !== 'DC'
        ? ['DC', resolvedNormCode]
        : [resolvedNormCode];
      const itemMovementHistory = transferChain?.movementHistory?.length
        ? transferChain.movementHistory
        : defaultMovement;
      const itemMovementTrail = transferChain?.movementTrail || itemMovementHistory.join(' → ');
      const itemCurrentOwner = transferChain?.currentOwner || `${resolvedNormCode}_MSPI-OWNED`;
      const itemTransferCount = transferChain
        ? transferChain.transferCount
        : (stockClassification === 'DC Stock' ? 1 : 0);

      const isItemDc = siteCode === 'DC' || siteCode === 'DC-MDC' || resolvedNormCode === 'DC';
      const itemDcAssignment = isItemDc ? inferDcAssignmentFromStockName(effectiveStockName, rawStockType) : null;

      for (let q = 1; q <= qtyUnits; q++) {
        const itemRecord = {
          id: `fixably-${i}-${cleanPn}-${cleanSerial || 'noserial'}${qtyUnits > 1 ? `-${q}` : ''}`,
          rowIndex: i,
          stockName: effectiveStockName,
          originalStockName: rawStockName,
          stockType: stockClassification,
          rawStockType,
          partNumber: cleanPn,
          part_number: cleanPn,
          description: rawDescription,
          serialNumber: cleanSerial ? (q > 1 ? `${cleanSerial}-DUP${q}` : cleanSerial) : '',
          serial_number: cleanSerial ? (q > 1 ? `${cleanSerial}-DUP${q}` : cleanSerial) : '',
          raw_serial: cleanSerial,
          imei: rawImei || latestTr?.imei || '',
          lastReceivedDate: aging.receivedDate,
          originalReceivedDate: originalReceivedDate || rawLastReceived,
          dateReceived: aging.receivedDate,
          received_at: aging.receivedDate,
          quantity: effectiveUnitQty,
          partValue: effectivePartVal,
          totalValue: effectiveUnitVal,
          stocking_price: effectivePartVal,
          siteCode,
          cleanSiteCode: resolvedNormCode,
          site_code: siteCode,
          siteName,
          site_name: siteName,
          siteId,
          current_site_id: siteId,
          isDcSite: isItemDc,
          dcAssignment: itemDcAssignment,
          agingDays: aging.days,
          agingBracket: aging.bracket,
          statusLabel: aging.statusLabel,
          badgeColor: aging.badgeColor,
          badgeBg: aging.badgeBg,
          isSerialized: !isBlankSerial,
          status: 'VALID',
          isInvestigation: isFlaggedInvestigation,
          isFlaggedInvestigation,
          investigationDetails: kgbMatch || null,
          currentOwner: itemCurrentOwner,
          current_owner: itemCurrentOwner,
          movementHistory: itemMovementHistory,
          movement_history: itemMovementHistory,
          movementTrail: itemMovementTrail,
          transferCount: itemTransferCount,
          transfer_count: itemTransferCount,
          siteToSiteCount: transferChain?.siteToSiteCount || 0,
          latestTransfer: latestTr,
          isTransferred: Boolean(transferChain && (transferChain.siteToSiteCount > 0 || wasRelocatedByTransfer)),
          wasRelocatedByTransfer,
          relocatedByTransfer: wasRelocatedByTransfer,
          synthesizedFromTransfer: false,
          previousSiteCode: wasRelocatedByTransfer ? originalNormCode : (latestTr?.isSiteToSite ? latestTr.fromSiteCode : null),
          previousReceivedDate: wasRelocatedByTransfer ? originalReceivedDate : null
        };

        items.push(itemRecord);
        if (isFlaggedInvestigation) {
          investigationItems.push(itemRecord);
        }

        totalNetworkUnits += shouldExpandQty ? effectiveUnitQty : 1;
        totalNetworkValue += effectiveUnitVal;

        globalAgingCounts[aging.bracket] = (globalAgingCounts[aging.bracket] || 0) + (shouldExpandQty ? effectiveUnitQty : 1);
        globalClassificationCounts[stockClassification] = (globalClassificationCounts[stockClassification] || 0) + (shouldExpandQty ? effectiveUnitQty : 1);

        // Group per Site
        if (!siteMap.has(siteCode)) {
          siteMap.set(siteCode, {
            siteCode,
            siteName,
            siteId,
            shipTo: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.ship_to || matchedSite?.ship_to || '',
            supervisor: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.contact_person || matchedSite?.contact_person || 'Branch Supervisor',
            phone: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.contact_phone || matchedSite?.contact_phone || '',
            email: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.contact_email || matchedSite?.contact_email || '',
            address: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.full_address || matchedSite?.full_address || matchedSite?.address || '',
            region: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.region || (['ABR', 'CDO', 'CEB', 'COT', 'ILO', 'LAN', 'LAU', 'LIM', 'NAG', 'ZAM'].includes(siteCode) ? 'Provincial' : 'Metro Manila'),
            items: []
          });
        }
        siteMap.get(siteCode).items.push(itemRecord);
      }

      // Parts catalog summary
      if (!partsCatalogMap.has(cleanPn)) {
        const catCode = getPartCategory({ part_number: cleanPn, description: rawDescription });
        const canonicalModel = resolveCanonicalIPhoneModel ? resolveCanonicalIPhoneModel(rawDescription) : null;
        partsCatalogMap.set(cleanPn, {
          part_number: cleanPn,
          description: rawDescription,
          category_id: catCode === 'DISPLAY' ? 'cat-display' : 'cat-battery',
          stocking_price: rawPartVal > 0 ? rawPartVal : 99,
          iphone_model: canonicalModel || 'iPhone Model',
          is_active: true
        });
      }
    }

    // Reconcile active transferred units that were removed from the origin site in Site Stock
    // and transferred to a destination branch in Stock Transfer after the Site Stock baseline date
    let synthesizedTransfersCount = 0;
    let relocatedTransfersCount = items.filter(it => it.wasRelocatedByTransfer).length;

    if (serialTransferMap && options.reconcileMissingTransfers !== false) {
      const sortedStockDates = allSiteStockDates.slice().sort();
      const p99StockDate = sortedStockDates.length > 0
        ? sortedStockDates[Math.min(sortedStockDates.length - 1, Math.floor(sortedStockDates.length * 0.995))]
        : '';

      for (const [serial, chain] of serialTransferMap.entries()) {
        if (seenSerials.has(serial)) continue;
        const latestTr = chain.latestTransfer;
        if (!latestTr || !latestTr.receivedDate) continue;
        const originSiteMaxDate = siteMaxDateMap.get(latestTr.fromSiteCode) || '';
        const effectiveCutoff = (originSiteMaxDate && p99StockDate)
          ? (originSiteMaxDate > p99StockDate ? originSiteMaxDate : p99StockDate)
          : (originSiteMaxDate || p99StockDate);
        if (effectiveCutoff && latestTr.receivedDate <= effectiveCutoff) continue;
        if (
          !latestTr.toSiteCode ||
          latestTr.toSiteCode === 'DC' ||
          latestTr.toSiteCode === 'UNKNOWN' ||
          latestTr.isReturnToDc ||
          latestTr.isAdjustment
        ) {
          continue;
        }

        // Skip if consumed in GSX KGB Used on or after the transfer date
        const kgbMatch = kgbUsedMap ? kgbUsedMap.get(serial) : null;
        if (kgbMatch && kgbMatch.repairClosedDate && kgbMatch.repairClosedDate >= latestTr.receivedDate) {
          continue;
        }

        const destNormSite = normalizeSite(latestTr.toStock || latestTr.toSiteCode);
        const { matchedSite, siteCode, siteName, siteId } = resolveMatchedSite(destNormSite);
        const cleanPn = (latestTr.productCode || '').trim().toUpperCase();
        const rawDescription = latestTr.productName || partsCatalogMap.get(cleanPn)?.description || 'Apple Genuine Component';
        const effectivePartVal = latestTr.transferValue > 0
          ? latestTr.transferValue
          : (partsCatalogMap.get(cleanPn)?.stocking_price || 99);
        const effectiveUnitQty = Math.max(1, latestTr.quantity || 1);
        const effectiveUnitVal = effectivePartVal * effectiveUnitQty;
        const stockClassification = classifyStockType(serial, latestTr.toStock, 'Regular', dynamicDcSerials);
        const aging = calculateAging(latestTr.receivedDate, currentDate);
        const isFlaggedInvestigation = Boolean(kgbMatch);

        const synthItem = {
          id: `fixably-transfer-${latestTr.rowIndex}-${cleanPn}-${serial}`,
          rowIndex: latestTr.rowIndex,
          stockName: latestTr.toStock || `${destNormSite.code}_MSPI-Owned`,
          stockType: stockClassification,
          rawStockType: 'Transferred',
          partNumber: cleanPn,
          part_number: cleanPn,
          description: rawDescription,
          serialNumber: serial,
          serial_number: serial,
          raw_serial: serial,
          imei: latestTr.imei || '',
          lastReceivedDate: aging.receivedDate,
          dateReceived: aging.receivedDate,
          received_at: aging.receivedDate,
          quantity: effectiveUnitQty,
          partValue: effectivePartVal,
          totalValue: effectiveUnitVal,
          stocking_price: effectivePartVal,
          siteCode,
          cleanSiteCode: destNormSite.code,
          site_code: siteCode,
          siteName,
          site_name: siteName,
          siteId,
          current_site_id: siteId,
          agingDays: aging.days,
          agingBracket: aging.bracket,
          statusLabel: aging.statusLabel,
          badgeColor: aging.badgeColor,
          badgeBg: aging.badgeBg,
          isSerialized: true,
          status: 'VALID',
          isInvestigation: isFlaggedInvestigation,
          isFlaggedInvestigation,
          investigationDetails: kgbMatch || null,
          currentOwner: chain.currentOwner || `${destNormSite.code}_MSPI-OWNED`,
          current_owner: chain.currentOwner || `${destNormSite.code}_MSPI-OWNED`,
          movementHistory: chain.movementHistory,
          movement_history: chain.movementHistory,
          movementTrail: chain.movementTrail,
          transferCount: chain.transferCount,
          transfer_count: chain.transferCount,
          siteToSiteCount: chain.siteToSiteCount,
          latestTransfer: latestTr,
          isTransferred: true,
          wasRelocatedByTransfer: true,
          relocatedByTransfer: true,
          wasSynthesizedFromTransfer: true,
          synthesizedFromTransfer: true,
          previousSiteCode: latestTr.fromSiteCode || null,
          previousReceivedDate: chain.transfers.length > 1 ? chain.transfers[chain.transfers.length - 2].receivedDate : null
        };

        items.push(synthItem);
        seenSerials.add(serial);
        synthesizedTransfersCount++;
        relocatedTransfersCount++;

        if (isFlaggedInvestigation) {
          investigationItems.push(synthItem);
        }

        totalNetworkUnits += effectiveUnitQty;
        totalNetworkValue += effectiveUnitVal;
        globalAgingCounts[aging.bracket] = (globalAgingCounts[aging.bracket] || 0) + effectiveUnitQty;
        globalClassificationCounts[stockClassification] = (globalClassificationCounts[stockClassification] || 0) + effectiveUnitQty;

        if (!siteMap.has(siteCode)) {
          siteMap.set(siteCode, {
            siteCode,
            siteName,
            siteId,
            shipTo: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.ship_to || matchedSite?.ship_to || '',
            supervisor: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.contact_person || matchedSite?.contact_person || 'Branch Supervisor',
            phone: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.contact_phone || matchedSite?.contact_phone || '',
            email: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.contact_email || matchedSite?.contact_email || '',
            address: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.full_address || matchedSite?.full_address || matchedSite?.address || '',
            region: OFFICIAL_BRANCH_DIRECTORY[siteCode]?.region || (['ABR', 'CDO', 'CEB', 'COT', 'ILO', 'LAN', 'LAU', 'LIM', 'NAG', 'ZAM'].includes(siteCode) ? 'Provincial' : 'Metro Manila'),
            items: []
          });
        }
        siteMap.get(siteCode).items.push(synthItem);

        if (cleanPn && !partsCatalogMap.has(cleanPn)) {
          const catCode = getPartCategory({ part_number: cleanPn, description: rawDescription });
          const canonicalModel = resolveCanonicalIPhoneModel ? resolveCanonicalIPhoneModel(rawDescription) : null;
          partsCatalogMap.set(cleanPn, {
            part_number: cleanPn,
            description: rawDescription,
            category_id: catCode === 'DISPLAY' ? 'cat-display' : 'cat-battery',
            stocking_price: effectivePartVal > 0 ? effectivePartVal : 99,
            iphone_model: canonicalModel || 'iPhone Model',
            is_active: true
          });
        }
      }
    }

    // Build Site KPI Summaries
    const siteSummaries = [];
    siteMap.forEach((siteData) => {
      const metrics = calculateSiteInventoryHealth(siteData.items);
      siteSummaries.push({
        ...siteData,
        metrics,
        totalUnits: metrics.total.units,
        totalValue: metrics.total.value,
        uniquePartsCount: metrics.partAggregations.length,
        investigationCount: metrics.segmentedLists.investigation.length
      });
    });

    siteSummaries.sort((a, b) => a.siteCode.localeCompare(b.siteCode));

    const dcSiteSummary = siteSummaries.find(s => isFixablyDcSite(s));
    const dcUnitsCount = dcSiteSummary?.totalUnits || 0;
    const dcValue = dcSiteSummary?.totalValue || 0;
    const branchUnitsCount = Math.max(0, totalNetworkUnits - dcUnitsCount);
    const branchValue = Math.max(0, totalNetworkValue - dcValue);
    const branchSitesCount = siteSummaries.filter(s => !isFixablyDcSite(s)).length;

    return {
      success: true,
      fileName,
      timestamp: new Date().toISOString(),
      items,
      sites: siteSummaries,
      investigationItems,
      extractedParts: Array.from(partsCatalogMap.values()),
      reconciledTransferMetrics: {
        relocatedUnitsCount: relocatedTransfersCount,
        synthesizedUnitsCount: synthesizedTransfersCount,
        transferredActiveUnitsCount: items.filter(it => it.isTransferred).length
      },
      globalMetrics: {
        totalUnits: totalNetworkUnits,
        totalValue: totalNetworkValue,
        dcUnitsCount,
        dcValue,
        branchUnitsCount,
        branchValue,
        branchSitesCount,
        hasDcStock: dcUnitsCount > 0,
        uniqueParts: partsCatalogMap.size,
        sitesCount: siteSummaries.length,
        investigationCount: investigationItems.length,
        transferredUnitsCount: items.filter(it => it.isTransferred).length,
        relocatedUnitsCount: relocatedTransfersCount,
        agingCounts: globalAgingCounts,
        classificationCounts: globalClassificationCounts,
        deadStockPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.DEAD_STOCK] / totalNetworkUnits) * 100).toFixed(1) : '0.0',
        slowMovingPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.SLOW_MOVING] / totalNetworkUnits) * 100).toFixed(1) : '0.0',
        nonMovingPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.NON_MOVING] / totalNetworkUnits) * 100).toFixed(1) : '0.0',
        inStockPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.IN_STOCK] / totalNetworkUnits) * 100).toFixed(1) : '0.0'
      }
    };
  } catch (err) {
    console.error('parseFixablyExportCsv error:', err);
    return { success: false, error: `Failed to parse Fixably CSV: ${err?.message || err}` };
  }
}

/**
 * Reconciles all 3 Fixably files:
 * 1. Site Stocks (output.csv)
 * 2. KGB Used (kgb_used.csv)
 * 3. Stock Transfer (stock_transfer.csv)
 */
export async function reconcileFixablyMultiFile({
  siteStockContent,
  kgbUsedContent = null,
  stockTransferContent = null,
  options = {}
}) {
  try {
    // 1. Parse Stock Transfers (if provided)
    let dynamicDcSerials = new Set();
    let serialTransferMap = null;
    let transferStats = null;
    let transfers = [];
    let siteToSiteTransfers = [];
    let dcToSiteTransfers = [];
    let returnToDcTransfers = [];
    let adjustmentTransfers = [];
    let transferValidation = null;

    if (stockTransferContent) {
      const transferRes = await parseStockTransferCsv(stockTransferContent);
      if (transferRes.success) {
        dynamicDcSerials = transferRes.dcSerials;
        serialTransferMap = transferRes.serialTransferMap;
        transfers = transferRes.transfers || [];
        siteToSiteTransfers = transferRes.siteToSiteTransfers || [];
        dcToSiteTransfers = transferRes.dcToSiteTransfers || [];
        returnToDcTransfers = transferRes.returnToDcTransfers || [];
        adjustmentTransfers = transferRes.adjustmentTransfers || [];
        transferValidation = transferRes.validation || null;
        transferStats = {
          totalRows: transferRes.totalRows,
          validRows: transferRes.validRows,
          dcTransfersCount: transferRes.dcTransfersCount,
          dcToSiteCount: transferRes.dcTransfersCount,
          siteToSiteCount: transferRes.siteToSiteCount,
          returnToDcCount: transferRes.returnToDcCount,
          adjustmentsCount: transferRes.adjustmentsCount,
          duplicateCount: transferRes.validation?.duplicateCount || 0,
          missingFieldsCount: transferRes.validation?.missingFieldsCount || 0
        };
      }
    }

    // 2. Parse KGB Used (if provided)
    let kgbUsedMap = new Map();
    let kgbStats = null;
    const kgbUsedBySerial = {};
    if (kgbUsedContent) {
      const kgbRes = await parseKgbUsedCsv(kgbUsedContent);
      if (kgbRes.success) {
        kgbUsedMap = kgbRes.kgbMap;
        kgbUsedMap.forEach((val, sn) => {
          if (val && (val.orderId || val.gsxRepairNumber)) {
            kgbUsedBySerial[sn] = {
              orderId: val.orderId || '',
              gsxRepairNumber: val.gsxRepairNumber || '',
              repairClosedDate: val.repairClosedDate || '',
              locationName: val.locationName || ''
            };
          }
        });
        kgbStats = {
          totalRows: kgbRes.totalRows,
          totalClosed: kgbRes.totalClosed,
          uniqueSerials: kgbRes.uniqueSerials
        };
      }
    }

    // Attach KGB Order ID & GSX Repair metadata to transfer ledger records
    if (kgbUsedMap.size > 0 && Array.isArray(transfers) && transfers.length > 0) {
      const enrichTransferWithKgb = (t) => {
        const sn = String(t.serialNumber || t.serial_number || '').trim().toUpperCase();
        const kgbMatch = sn ? kgbUsedMap.get(sn) : null;
        if (!kgbMatch) return t;
        return {
          ...t,
          ...(kgbMatch.orderId ? { kgbOrderId: kgbMatch.orderId } : {}),
          ...(kgbMatch.gsxRepairNumber ? { kgbRepairNumber: kgbMatch.gsxRepairNumber } : {}),
          ...(kgbMatch.repairClosedDate ? { kgbClosedDate: kgbMatch.repairClosedDate } : {})
        };
      };
      transfers = transfers.map(enrichTransferWithKgb);
      siteToSiteTransfers = siteToSiteTransfers.map(enrichTransferWithKgb);
      dcToSiteTransfers = dcToSiteTransfers.map(enrichTransferWithKgb);
      returnToDcTransfers = returnToDcTransfers.map(enrichTransferWithKgb);
      adjustmentTransfers = adjustmentTransfers.map(enrichTransferWithKgb);
    }

    // 3. Parse Site Stocks with joined cross-file sets
    const stockRes = await parseFixablyExportCsv(siteStockContent, {
      ...options,
      expandQuantity: options.expandQuantity !== undefined ? options.expandQuantity : false,
      dynamicDcSerials,
      kgbUsedMap,
      serialTransferMap
    });

    if (!stockRes.success) {
      return stockRes;
    }

    const enrichedTransferStats = transferStats
      ? {
          ...transferStats,
          relocatedUnitsCount: stockRes.reconciledTransferMetrics?.relocatedUnitsCount || 0,
          synthesizedUnitsCount: stockRes.reconciledTransferMetrics?.synthesizedUnitsCount || 0,
          transferredActiveUnitsCount: stockRes.reconciledTransferMetrics?.transferredActiveUnitsCount || 0
        }
      : {
          dcTransfersCount: KNOWN_DC_SERIALS_SET.size,
          siteToSiteCount: 0,
          adjustmentsCount: 0,
          returnToDcCount: 0
        };

    const batchSummary = {
      batchId: `sync-batch-${Date.now()}`,
      syncedAt: new Date().toISOString(),
      siteStocksCount: stockRes.items.length,
      transferStats: enrichedTransferStats,
      kgbStats: kgbStats || { uniqueSerials: 0 },
      flaggedInvestigationCount: stockRes.investigationItems.length,
      globalMetrics: stockRes.globalMetrics,
      validation: transferValidation
    };

    return {
      ...stockRes,
      transfers,
      siteToSiteTransfers,
      dcToSiteTransfers,
      returnToDcTransfers,
      adjustmentTransfers,
      kgbUsedBySerial,
      transferStats: enrichedTransferStats,
      validationSummary: transferValidation,
      batchSummary
    };
  } catch (err) {
    console.error('reconcileFixablyMultiFile error:', err);
    return { success: false, error: `Multi-file reconciliation failed: ${err?.message || err}` };
  }
}

/**
 * Calculates complete Inventory Health Metrics and KPI Breakdown for a site's items,
 * matching the layout and calculations of `SIte Stocks (Fixably).xlsx`.
 */
export function calculateSiteInventoryHealth(items = []) {
  const dcItems = [];
  const mspiItems = [];

  items.forEach(it => {
    if (it.stockType === 'DC Stock') {
      dcItems.push(it);
    } else {
      mspiItems.push(it);
    }
  });

  const calcGroup = (groupItems) => {
    const total = groupItems.length;
    let dead = 0;
    let nonMoving = 0;
    let slow = 0;
    let inStock = 0;
    let value = 0;

    groupItems.forEach(it => {
      value += it.totalValue || it.partValue || 0;
      if (it.agingBracket === AGING_BRACKETS.DEAD_STOCK) dead++;
      else if (it.agingBracket === AGING_BRACKETS.NON_MOVING) nonMoving++;
      else if (it.agingBracket === AGING_BRACKETS.SLOW_MOVING) slow++;
      else inStock++;
    });

    return {
      units: total,
      value,
      dead,
      deadPercent: total > 0 ? ((dead / total) * 100).toFixed(1) + '%' : '0.0%',
      nonMoving,
      nonMovingPercent: total > 0 ? ((nonMoving / total) * 100).toFixed(1) + '%' : '0.0%',
      slow,
      slowPercent: total > 0 ? ((slow / total) * 100).toFixed(1) + '%' : '0.0%',
      inStock,
      inStockPercent: total > 0 ? ((inStock / total) * 100).toFixed(1) + '%' : '0.0%'
    };
  };

  const dcGroup = calcGroup(dcItems);
  const mspiGroup = calcGroup(mspiItems);
  const totalGroup = calcGroup(items);

  // Segmented lists
  const deadStockList = items.filter(it => it.agingBracket === AGING_BRACKETS.DEAD_STOCK);
  const nonMovingList = items.filter(it => it.agingBracket === AGING_BRACKETS.NON_MOVING);
  const slowMovingList = items.filter(it => it.agingBracket === AGING_BRACKETS.SLOW_MOVING);
  const activeStockList = items.filter(it => it.agingBracket === AGING_BRACKETS.IN_STOCK);
  const investigationList = items.filter(it => it.isInvestigation);

  // Group by Part Number and Description (Total Serials On-Hand)
  const partMap = new Map();
  items.forEach(it => {
    const pn = it.partNumber;
    if (!partMap.has(pn)) {
      partMap.set(pn, {
        partNumber: pn,
        partDescription: it.description,
        totalSerialsOnHand: 0,
        serials: [],
        dcStockCount: 0,
        mspiCount: 0,
        deadCount: 0,
        nonMovingCount: 0,
        slowCount: 0,
        inStockCount: 0,
        investigationCount: 0
      });
    }
    const entry = partMap.get(pn);
    entry.totalSerialsOnHand += 1;
    if (it.serialNumber) entry.serials.push(it.serialNumber);
    if (it.stockType === 'DC Stock') entry.dcStockCount++;
    else entry.mspiCount++;

    if (it.isInvestigation) entry.investigationCount++;

    if (it.agingBracket === AGING_BRACKETS.DEAD_STOCK) entry.deadCount++;
    else if (it.agingBracket === AGING_BRACKETS.NON_MOVING) entry.nonMovingCount++;
    else if (it.agingBracket === AGING_BRACKETS.SLOW_MOVING) entry.slowCount++;
    else entry.inStockCount++;
  });

  const partAggregations = Array.from(partMap.values()).sort((a, b) => b.totalSerialsOnHand - a.totalSerialsOnHand);

  return {
    dcStock: dcGroup,
    mspiOwned: mspiGroup,
    total: totalGroup,
    segmentedLists: {
      deadStock: deadStockList,
      nonMoving: nonMovingList,
      slowMoving: slowMovingList,
      activeStock: activeStockList,
      investigation: investigationList
    },
    partAggregations
  };
}

/**
 * Generates and triggers download of Dead Stock CSV for a site or all sites.
 */
export function exportDeadStockToCsv(items = [], siteCode = 'ALL') {
  const deadStockItems = items.filter(it => it.agingBracket === AGING_BRACKETS.DEAD_STOCK);
  if (deadStockItems.length === 0) return false;

  const headers = [
    'Site Code',
    'Site Name',
    'Stock Type',
    'Part Number',
    'Part Description',
    'Part Serial',
    'IMEI',
    'Last Received Date',
    'Aging Days',
    'Status Label',
    'Part Value ($)',
    'Total Value ($)'
  ];

  const rows = deadStockItems.map(it => [
    `"${it.siteCode}"`,
    `"${it.siteName}"`,
    `"${it.stockType}"`,
    `"${it.partNumber}"`,
    `"${(it.description || '').replace(/"/g, '""')}"`,
    `"${it.serialNumber || ''}"`,
    `"${it.imei || ''}"`,
    `"${it.lastReceivedDate || ''}"`,
    it.agingDays,
    `"${it.statusLabel}"`,
    (it.partValue || 0).toFixed(2),
    (it.totalValue || 0).toFixed(2)
  ]);

  const csvContent = '\uFEFF' + [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Dead_Stock_Pullout_${siteCode}_${new Date().toISOString().split('T')[0]}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return true;
}

/**
 * Generates and triggers download of Dead Stock Excel workbook (.xlsx)
 */
export function exportDeadStockToExcel(items = [], siteCode = 'ALL') {
  const deadStockItems = items.filter(it => it.agingBracket === AGING_BRACKETS.DEAD_STOCK);
  if (deadStockItems.length === 0) return false;

  const dataRows = deadStockItems.map(it => ({
    'Site Code': it.siteCode,
    'Site Name': it.siteName,
    'Stock Type': it.stockType,
    'Part Number': it.partNumber,
    'Part Description': it.description,
    'Part Serial': it.serialNumber || '',
    'IMEI': it.imei || '',
    'Last Received Date': it.lastReceivedDate || '',
    'Aging Days': it.agingDays,
    'Status Label': it.statusLabel,
    'Part Value ($)': Number((it.partValue || 0).toFixed(2)),
    'Total Value ($)': Number((it.totalValue || 0).toFixed(2))
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(dataRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Dead Stock Pull-Out');

  const fileName = `Dead_Stock_Pullout_${siteCode}_${new Date().toISOString().split('T')[0]}.xlsx`;
  XLSX.writeFile(wb, fileName);
  return true;
}

/**
 * Generates and triggers download of Dispatch / For Investigation CSV for a site or network.
 */
export function exportInvestigationToCsv(items = [], siteCode = 'ALL') {
  const flaggedItems = items.filter(it => it.isInvestigation);
  if (flaggedItems.length === 0) return false;

  const headers = [
    'Transfer Received Date',
    'Repair Closed Date',
    'To Stock',
    'Serial Used By (Location)',
    'Part Number',
    'Part Description',
    'Transferred Serial',
    'Order Number',
    'Stock Type',
    'GSX Status'
  ];

  const rows = flaggedItems.map(it => [
    `"${it.lastReceivedDate || ''}"`,
    `"${it.investigationDetails?.repairClosedDate || ''}"`,
    `"${it.stockName || ''}"`,
    `"${it.investigationDetails?.locationName || it.siteName || ''}"`,
    `"${it.partNumber}"`,
    `"${(it.description || '').replace(/"/g, '""')}"`,
    `"${it.serialNumber || ''}"`,
    `"${it.investigationDetails?.orderId || ''}"`,
    `"${it.stockType}"`,
    `"${it.investigationDetails?.gsxStatus || 'SCOM'}"`
  ]);

  const csvContent = '\uFEFF' + [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Dispatch_Investigation_${siteCode}_${new Date().toISOString().split('T')[0]}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return true;
}

/**
 * Generates and triggers download of Dispatch / For Investigation Excel workbook (.xlsx).
 */
export function exportInvestigationToExcel(items = [], siteCode = 'ALL') {
  const flaggedItems = items.filter(it => it.isInvestigation);
  if (flaggedItems.length === 0) return false;

  const dataRows = flaggedItems.map(it => ({
    'Transfer Received Date': it.lastReceivedDate || '',
    'Repair Closed Date': it.investigationDetails?.repairClosedDate || '',
    'To Stock': it.stockName || '',
    'Serial Used by:': it.investigationDetails?.locationName || it.siteName || '',
    'Part Number': it.partNumber,
    'Part Description': it.description,
    'Transferred Serial': it.serialNumber || '',
    'Order Number': it.investigationDetails?.orderId || '',
    'Stock Type': it.stockType,
    'GSX Status': it.investigationDetails?.gsxStatus || 'SCOM'
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(dataRows);
  XLSX.utils.book_append_sheet(wb, ws, 'For Investigation');

  const fileName = `Dispatch_Investigation_${siteCode}_${new Date().toISOString().split('T')[0]}.xlsx`;
  XLSX.writeFile(wb, fileName);
  return true;
}

/**
 * Exports complete site inventory workbook with aging breakdown matching SIte Stocks (Fixably).xlsx
 */
export function exportSiteToExcel(siteData, items = []) {
  if (!siteData) return false;
  const siteCode = siteData.siteCode || 'SITE';
  const siteItems = items.filter(it => it.siteCode === siteCode || it.siteName === siteData.siteName);
  const metrics = calculateSiteInventoryHealth(siteItems);

  const wb = XLSX.utils.book_new();

  // Sheet 1: Master Site Stock
  const masterRows = siteItems.map(it => ({
    'Transfer Received Date': it.lastReceivedDate,
    'To Stock': it.stockName,
    'Part Number': it.partNumber,
    'Part Description': it.description,
    'Transferred Serial': it.serialNumber,
    'Stock Type': it.stockType,
    'Aging Days': it.agingDays,
    'Status': it.statusLabel,
    'Unit Value ($)': Number((it.partValue || 0).toFixed(2)),
    'Total Value ($)': Number((it.totalValue || 0).toFixed(2))
  }));
  const wsMaster = XLSX.utils.json_to_sheet(masterRows);
  XLSX.utils.book_append_sheet(wb, wsMaster, `${siteCode}_All_Stock`);

  // Sheet 2: Inventory Aging & Health Summary
  const summaryRows = [
    {
      'Stock Type': 'DC Stock',
      'Dead Stock': metrics.dcStock.dead,
      'Non-Moving': metrics.dcStock.nonMoving,
      'Slow-Moving': metrics.dcStock.slow,
      'In Stock': metrics.dcStock.inStock,
      'Total Units': metrics.dcStock.units,
      'Dead Stock %': metrics.dcStock.deadPercent,
      'Non-Moving %': metrics.dcStock.nonMovingPercent,
      'Slow-Moving %': metrics.dcStock.slowPercent,
      'In Stock %': metrics.dcStock.inStockPercent
    },
    {
      'Stock Type': 'MSPI-Owned / C/I REP',
      'Dead Stock': metrics.mspiOwned.dead,
      'Non-Moving': metrics.mspiOwned.nonMoving,
      'Slow-Moving': metrics.mspiOwned.slow,
      'In Stock': metrics.mspiOwned.inStock,
      'Total Units': metrics.mspiOwned.units,
      'Dead Stock %': metrics.mspiOwned.deadPercent,
      'Non-Moving %': metrics.mspiOwned.nonMovingPercent,
      'Slow-Moving %': metrics.mspiOwned.slowPercent,
      'In Stock %': metrics.mspiOwned.inStockPercent
    },
    {
      'Stock Type': 'COMBINED TOTAL',
      'Dead Stock': metrics.total.dead,
      'Non-Moving': metrics.total.nonMoving,
      'Slow-Moving': metrics.total.slow,
      'In Stock': metrics.total.inStock,
      'Total Units': metrics.total.units,
      'Dead Stock %': metrics.total.deadPercent,
      'Non-Moving %': metrics.total.nonMovingPercent,
      'Slow-Moving %': metrics.total.slowPercent,
      'In Stock %': metrics.total.inStockPercent
    }
  ];
  const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Aging Health Summary');

  // Sheet 3: Dead Stock
  const deadRows = metrics.segmentedLists.deadStock.map(it => ({
    'Transfer Received Date': it.lastReceivedDate,
    'Part Number': it.partNumber,
    'Part Description': it.description,
    'Serial Number': it.serialNumber,
    'Stock Type': it.stockType,
    'Aging Days': it.agingDays,
    'Status': it.statusLabel
  }));
  const wsDead = XLSX.utils.json_to_sheet(deadRows);
  XLSX.utils.book_append_sheet(wb, wsDead, 'Dead Stock');

  // Sheet 4: Dispatch / For Investigation
  const investigationRows = metrics.segmentedLists.investigation.map(it => ({
    'Transfer Received Date': it.lastReceivedDate,
    'Repair Closed Date': it.investigationDetails?.repairClosedDate || '',
    'To Stock': it.stockName,
    'Serial Used by:': it.investigationDetails?.locationName || it.siteName,
    'Part Number': it.partNumber,
    'Part Description': it.description,
    'Transferred Serial': it.serialNumber,
    'Order Number': it.investigationDetails?.orderId || '',
    'Stock Type': it.stockType
  }));
  const wsInv = XLSX.utils.json_to_sheet(investigationRows);
  XLSX.utils.book_append_sheet(wb, wsInv, 'For Investigation');

  // Sheet 5: Part Aggregations
  const partRows = metrics.partAggregations.map(p => ({
    'Part Number': p.partNumber,
    'Part Description': p.partDescription,
    'Total Serials On-Hand': p.totalSerialsOnHand,
    'DC Stock Units': p.dcStockCount,
    'MSPI Units': p.mspiCount,
    'Dead Stock Units': p.deadCount,
    'Active Units': p.inStockCount,
    'Flagged in KGB': p.investigationCount
  }));
  const wsParts = XLSX.utils.json_to_sheet(partRows);
  XLSX.utils.book_append_sheet(wb, wsParts, 'Part Aggregations');

  const fileName = `Fixably_Inventory_${siteCode}_${new Date().toISOString().split('T')[0]}.xlsx`;
  XLSX.writeFile(wb, fileName);
  return true;
}

/**
 * Strips redundant nested item arrays to create an ultra-compact payload (~1MB)
 * safe for both LocalStorage (<5MB limit) and Supabase PostgreSQL upserts.
 */
export function compactFixablySnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.items)) return snapshot;

  const compactItems = snapshot.items.map(it => {
    const item = {
      id: it.id,
      stockType: it.stockType || 'MSPI-Owned / C/I REP',
      partNumber: it.partNumber || it.part_number || '',
      description: it.description || '',
      serialNumber: it.serialNumber || it.serial_number || '',
      lastReceivedDate: it.lastReceivedDate || it.dateReceived || '',
      quantity: it.quantity || 1,
      partValue: it.partValue || 0,
      totalValue: it.totalValue || 0,
      siteCode: it.siteCode || it.site_code || '',
      agingDays: typeof it.agingDays === 'number' ? it.agingDays : 0,
      agingBracket: it.agingBracket || AGING_BRACKETS.IN_STOCK
    };
    if (it.rowIndex !== undefined) item.rowIndex = it.rowIndex;
    if (it.isDcSite) item.isDcSite = true;
    if (it.dcAssignment) item.dcAssignment = it.dcAssignment;
    if (it.stockName) item.stockName = it.stockName;
    if (it.originalStockName && it.originalStockName !== it.stockName) {
      item.originalStockName = it.originalStockName;
    }
    if (it.originalReceivedDate && it.originalReceivedDate !== item.lastReceivedDate) {
      item.originalReceivedDate = it.originalReceivedDate;
    }
    if (it.imei) item.imei = it.imei;
    if (Array.isArray(it.movementHistory) && it.movementHistory.length > 1) {
      item.movementHistory = it.movementHistory;
    }
    if (typeof it.transferCount === 'number' && it.transferCount > 0) {
      item.transferCount = it.transferCount;
    }
    if (typeof it.siteToSiteCount === 'number' && it.siteToSiteCount > 0) {
      item.siteToSiteCount = it.siteToSiteCount;
    }
    if (it.isTransferred) item.isTransferred = true;
    if (it.wasRelocatedByTransfer || it.relocatedByTransfer) item.wasRelocatedByTransfer = true;
    if (it.wasSynthesizedFromTransfer || it.synthesizedFromTransfer) item.wasSynthesizedFromTransfer = true;
    if (it.previousSiteCode) item.previousSiteCode = it.previousSiteCode;
    if (it.previousReceivedDate) item.previousReceivedDate = it.previousReceivedDate;
    if (it.latestTransfer && (it.isTransferred || it.wasRelocatedByTransfer || it.wasSynthesizedFromTransfer)) {
      item.latestTransfer = {
        receivedDate: it.latestTransfer.receivedDate || '',
        fromSiteCode: it.latestTransfer.fromSiteCode || '',
        toSiteCode: it.latestTransfer.toSiteCode || '',
        transferType: it.latestTransfer.transferType || '',
        isSiteToSite: Boolean(it.latestTransfer.isSiteToSite)
      };
    }
    if (it.isInvestigation || it.isFlaggedInvestigation) {
      item.isInvestigation = true;
      if (it.investigationDetails) item.investigationDetails = it.investigationDetails;
    }
    return item;
  });

  const compactTransfers = Array.isArray(snapshot.transfers)
    ? snapshot.transfers.map(t => {
        const ct = {
          rowIndex: t.rowIndex,
          fromStock: t.fromStock || '',
          fromSiteCode: t.fromSiteCode || t.from_site || '',
          toStock: t.toStock || '',
          toSiteCode: t.toSiteCode || t.to_site || '',
          receivedDate: t.receivedDate || t.received_at || '',
          productCode: t.productCode || t.part_number || '',
          productName: t.productName || t.description || '',
          serialNumber: t.serialNumber || t.serial_number || '',
          transferValue: t.transferValue ?? t.unit_value ?? 0,
          transferType: t.transferType || 'DC-to-Site Transfer'
        };
        if (t.isSiteToSite) ct.isSiteToSite = true;
        if (t.isDcToSite) ct.isDcToSite = true;
        if (t.isReturnToDc) ct.isReturnToDc = true;
        if (t.isAdjustment) ct.isAdjustment = true;
        if (t.imei) ct.imei = t.imei;
        if (t.quantity && t.quantity !== 1) ct.quantity = t.quantity;
        if (t.kgbOrderId) ct.kgbOrderId = t.kgbOrderId;
        if (t.kgbRepairNumber) ct.kgbRepairNumber = t.kgbRepairNumber;
        if (t.kgbClosedDate) ct.kgbClosedDate = t.kgbClosedDate;
        return ct;
      })
    : [];

  return {
    fileName: snapshot.fileName || 'output.csv',
    timestamp: snapshot.timestamp || new Date().toISOString(),
    slotsSignature: snapshot.slotsSignature || null,
    items: compactItems,
    transfers: compactTransfers,
    reconciledTransferMetrics: snapshot.reconciledTransferMetrics || null,
    transferStats: snapshot.transferStats || snapshot.batchSummary?.transferStats || null,
    validationSummary: snapshot.validationSummary || snapshot.batchSummary?.validation || null,
    globalMetrics: snapshot.globalMetrics || null,
    batchSummary: snapshot.batchSummary || null
  };
}

/**
 * Reconstructs all site structures, KPI health breakdowns, and segmented lists
 * from compact items in ~1ms with 100% data fidelity.
 */
export function hydrateFixablySnapshot(snapshot, sitesList = []) {
  if (!snapshot || !Array.isArray(snapshot.items) || snapshot.items.length === 0) {
    return snapshot;
  }

  if (Array.isArray(snapshot.transfers) && snapshot.transfers.length > 0) {
    snapshot.transfers = snapshot.transfers.map(t => {
      const fromSiteCode = t.fromSiteCode || t.from_site || '';
      const toSiteCode = t.toSiteCode || t.to_site || '';
      const productCode = t.productCode || t.part_number || '';
      const productName = t.productName || t.description || '';
      const serialNumber = t.serialNumber || t.serial_number || '';
      const receivedDate = t.receivedDate || t.received_at || '';
      const transferValue = t.transferValue ?? t.unit_value ?? 0;
      const transferType = t.transferType || 'DC_TO_SITE';
      return {
        id: t.id || `transfer-${t.rowIndex || 0}-${serialNumber || 'noserial'}`,
        ...t,
        fromSiteCode,
        fromSiteName: t.fromSiteName || fromSiteCode,
        from_site: fromSiteCode,
        toSiteCode,
        toSiteName: t.toSiteName || toSiteCode,
        to_site: toSiteCode,
        productCode,
        part_number: productCode,
        productName,
        description: productName,
        serialNumber,
        serial_number: serialNumber,
        receivedDate,
        received_at: receivedDate,
        transferValue,
        unit_value: transferValue,
        quantity: t.quantity || 1,
        transferType,
        currentOwner: t.currentOwner || `${toSiteCode || 'DC'}_MSPI-OWNED`,
        isDcToSite: Boolean(t.isDcToSite || transferType === 'DC-to-Site Transfer' || transferType === 'DC_TO_SITE'),
        isSiteToSite: Boolean(t.isSiteToSite || transferType === 'Site-to-Site Transfer' || transferType === 'SITE_TO_SITE'),
        isReturnToDc: Boolean(t.isReturnToDc || transferType === 'Return to DC' || transferType === 'RETURN_TO_DC'),
        isAdjustment: Boolean(t.isAdjustment || transferType.includes('Adjustment') || transferType === 'INVENTORY_ADJUSTMENT')
      };
    });
    if (!Array.isArray(snapshot.siteToSiteTransfers) || snapshot.siteToSiteTransfers.length === 0) {
      snapshot.siteToSiteTransfers = snapshot.transfers.filter(t => t.isSiteToSite);
    }
    if (!Array.isArray(snapshot.dcToSiteTransfers) || snapshot.dcToSiteTransfers.length === 0) {
      snapshot.dcToSiteTransfers = snapshot.transfers.filter(t => t.isDcToSite);
    }
    if (!Array.isArray(snapshot.returnToDcTransfers) || snapshot.returnToDcTransfers.length === 0) {
      snapshot.returnToDcTransfers = snapshot.transfers.filter(t => t.isReturnToDc);
    }
    if (!Array.isArray(snapshot.adjustmentTransfers) || snapshot.adjustmentTransfers.length === 0) {
      snapshot.adjustmentTransfers = snapshot.transfers.filter(t => t.isAdjustment);
    }
    if (snapshot.transferStats && snapshot.transferStats.dcToSiteCount === undefined) {
      snapshot.transferStats.dcToSiteCount = snapshot.transferStats.dcTransfersCount ?? snapshot.dcToSiteTransfers.length;
    }
  }

  // If sites are already present and have complete segmented lists, heal any stale short-code site names (e.g. 'VER' -> 'MOBILECARE - VERTIS NORTH') and sync investigation counts
  if (Array.isArray(snapshot.sites) && snapshot.sites.length > 0 && snapshot.sites[0]?.metrics?.segmentedLists) {
    let healedAnyName = false;
    const healedSites = snapshot.sites.map(siteObj => {
      const canonical = resolveCanonicalSiteName(siteObj.siteCode || siteObj.code, siteObj.siteName || siteObj.name);
      if (canonical && canonical !== siteObj.siteName) {
        healedAnyName = true;
        const dirEntry = resolveBranchDirectoryEntry(siteObj.siteCode || siteObj.code) || {};
        return {
          ...siteObj,
          siteName: canonical,
          shipTo: siteObj.shipTo || dirEntry.ship_to || null,
          supervisor: (!siteObj.supervisor || siteObj.supervisor === 'Store Supervisor') ? (dirEntry.contact_person || siteObj.supervisor) : siteObj.supervisor,
          phone: siteObj.phone || dirEntry.contact_phone || '',
          email: siteObj.email || dirEntry.contact_email || '',
          address: siteObj.address || dirEntry.full_address || dirEntry.address || ''
        };
      }
      return siteObj;
    });

    const healedItems = snapshot.items.map(it => {
      const code = it.cleanSiteCode || it.siteCode || it.site_code;
      const canonical = resolveCanonicalSiteName(code, it.siteName);
      if (canonical && canonical !== it.siteName) {
        healedAnyName = true;
        return { ...it, siteName: canonical };
      }
      return it;
    });

    const syncedInvestigationItems = healedItems.filter(it => it.isInvestigation);
    if (
      healedAnyName ||
      snapshot.globalMetrics?.investigationCount !== syncedInvestigationItems.length ||
      (snapshot.investigationItems?.length ?? 0) !== syncedInvestigationItems.length
    ) {
      return {
        ...snapshot,
        sites: healedSites,
        items: healedItems,
        investigationItems: syncedInvestigationItems,
        globalMetrics: {
          ...(snapshot.globalMetrics || {}),
          investigationCount: syncedInvestigationItems.length
        }
      };
    }
    return snapshot;
  }

  const siteMap = new Map();
  snapshot.items.forEach(it => {
    if (!it.badgeColor || !it.badgeBg) {
      if (it.agingBracket === AGING_BRACKETS.DEAD_STOCK) {
        it.badgeColor = '#dc2626';
        it.badgeBg = '#fee2e2';
        it.statusLabel = 'Dead Stock';
      } else if (it.agingBracket === AGING_BRACKETS.NON_MOVING) {
        it.badgeColor = '#d97706';
        it.badgeBg = '#fef3c7';
        it.statusLabel = 'Non-Moving';
      } else if (it.agingBracket === AGING_BRACKETS.SLOW_MOVING) {
        it.badgeColor = '#ea580c';
        it.badgeBg = '#ffedd5';
        it.statusLabel = 'Slow-Moving';
      } else {
        it.badgeColor = '#15803d';
        it.badgeBg = '#dcfce7';
        it.statusLabel = 'In Stock';
      }
    }
    if (it.isSerialized === undefined) {
      it.isSerialized = it.serialNumber && !it.serialNumber.startsWith('Non-serialized');
    }

    const normSite = normalizeSite(it.cleanSiteCode || it.siteCode || it.site_code || it.stockName || 'UNKNOWN');
    const siteCode = normSite.code || 'UNKNOWN';
    it.siteCode = siteCode;
    it.cleanSiteCode = siteCode;
    if (siteCode === 'DC' || siteCode === 'DC-MDC') {
      it.isDcSite = true;
      if (!it.dcAssignment) {
        it.dcAssignment = inferDcAssignmentFromStockName(it.stockName || it.originalStockName || '', it.rawStockType || '');
      }
    }
    if (it.wasRelocatedByTransfer || it.relocatedByTransfer) {
      it.relocatedByTransfer = true;
      it.wasRelocatedByTransfer = true;
    }
    if (it.wasSynthesizedFromTransfer || it.synthesizedFromTransfer) {
      it.synthesizedFromTransfer = true;
      it.wasSynthesizedFromTransfer = true;
    }
    if (!it.currentOwner) {
      it.currentOwner = it.current_owner || `${siteCode}_MSPI-OWNED`;
    }
    if (!Array.isArray(it.movementHistory) || it.movementHistory.length === 0) {
      it.movementHistory = it.stockType === 'DC Stock' && siteCode !== 'DC' ? ['DC', siteCode] : [siteCode];
    }
    if (!it.movementTrail) {
      it.movementTrail = it.movementHistory.join(' → ');
    }

    if (!siteMap.has(siteCode)) {
      const isDc = siteCode === 'DC' || siteCode === 'DC-MDC';
      const matchedSite = (sitesList || []).find(s => {
        if (!s) return false;
        const codeUpper = String(s.code || '').toUpperCase();
        const clean = codeUpper.replace(/^(ASP|APP)\s+/, '');
        if (isDc) {
          return Boolean(s.is_dc || ['DC', 'DC-MDC'].includes(codeUpper) || s.id === 'site-dc');
        }
        return codeUpper === siteCode || clean === siteCode ||
          (siteCode === 'VER' && (clean === 'VN' || codeUpper === 'ASP VN')) ||
          (siteCode === 'MAG' && (clean === 'RM' || codeUpper === 'APP RM')) ||
          (siteCode === 'COT' && (clean === 'COT' || clean === 'CBO' || codeUpper === 'ASP COT')) ||
          (siteCode === 'ILO' && (clean === 'ILO' || codeUpper === 'ASP ILO'));
      });
      const dirEntry = resolveBranchDirectoryEntry(siteCode) || OFFICIAL_BRANCH_DIRECTORY[siteCode] || OFFICIAL_BRANCH_DIRECTORY[`APP ${siteCode}`] || OFFICIAL_BRANCH_DIRECTORY[`ASP ${siteCode}`] || {};
      const siteName = resolveCanonicalSiteName(
        siteCode,
        dirEntry.name || matchedSite?.name || normSite.name || it.siteName || (isDc ? 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center' : siteCode)
      );

      siteMap.set(siteCode, {
        siteCode,
        siteName,
        siteId: matchedSite?.id || it.siteId || it.current_site_id || (isDc ? 'site-dc' : `site-${siteCode.toLowerCase()}`),
        isDcSite: isDc,
        shipTo: dirEntry.ship_to || matchedSite?.ship_to || null,
        supervisor: dirEntry.contact_person || matchedSite?.contact_person || (isDc ? 'DC Warehouse Supervisor' : 'Store Supervisor'),
        phone: dirEntry.contact_phone || matchedSite?.contact_phone || '',
        email: dirEntry.contact_email || matchedSite?.contact_email || '',
        address: dirEntry.full_address || matchedSite?.full_address || matchedSite?.address || '',
        region: isDc ? 'Central DC' : (dirEntry.region || (['ABR', 'CDO', 'CEB', 'COT', 'ILO', 'LAN', 'LAU', 'LIM', 'NAG', 'ZAM'].includes(siteCode) ? 'Provincial' : 'Metro Manila')),
        items: []
      });
    }
    const resolvedSiteName = siteMap.get(siteCode).siteName;
    if (!it.siteName || it.siteName.trim().length <= 4 || it.siteName.trim().toUpperCase() === siteCode) {
      it.siteName = resolvedSiteName;
    }
    siteMap.get(siteCode).items.push(it);
  });

  const siteSummaries = [];
  siteMap.forEach((siteData) => {
    const metrics = calculateSiteInventoryHealth(siteData.items);
    siteSummaries.push({
      ...siteData,
      metrics,
      totalUnits: metrics.total.units,
      totalValue: metrics.total.value,
      uniquePartsCount: metrics.partAggregations.length,
      investigationCount: metrics.segmentedLists.investigation.length
    });
  });

  siteSummaries.sort((a, b) => a.siteCode.localeCompare(b.siteCode));

  const investigationItems = Array.isArray(snapshot.investigationItems) && snapshot.investigationItems.length > 0
    ? snapshot.investigationItems
    : snapshot.items.filter(it => it.isInvestigation);

  const totalNetworkUnits = snapshot.items.reduce((s, it) => s + (it.quantity || 1), 0);
  const totalNetworkValue = snapshot.items.reduce((s, it) => s + (Number(it.totalValue) || Number(it.partValue) || 0), 0);
  const uniquePartsSet = new Set(snapshot.items.map(it => it.partNumber || it.part_number).filter(Boolean));
  const globalAgingCounts = {
    [AGING_BRACKETS.DEAD_STOCK]: 0,
    [AGING_BRACKETS.NON_MOVING]: 0,
    [AGING_BRACKETS.SLOW_MOVING]: 0,
    [AGING_BRACKETS.IN_STOCK]: 0
  };
  snapshot.items.forEach(it => {
    const brk = it.agingBracket || AGING_BRACKETS.IN_STOCK;
    if (globalAgingCounts[brk] !== undefined) {
      globalAgingCounts[brk] += (it.quantity || 1);
    } else {
      globalAgingCounts[AGING_BRACKETS.IN_STOCK] += (it.quantity || 1);
    }
  });

  const dcHydratedSummary = siteSummaries.find(s => isFixablyDcSite(s));
  const dcHydratedUnits = dcHydratedSummary?.totalUnits || 0;
  const dcHydratedValue = dcHydratedSummary?.totalValue || 0;
  const branchHydratedUnits = Math.max(0, totalNetworkUnits - dcHydratedUnits);
  const branchHydratedValue = Math.max(0, totalNetworkValue - dcHydratedValue);
  const branchHydratedSites = siteSummaries.filter(s => !isFixablyDcSite(s)).length;

  const reconstructedGlobalMetrics = {
    totalUnits: totalNetworkUnits,
    totalValue: totalNetworkValue,
    dcUnitsCount: dcHydratedUnits,
    dcValue: dcHydratedValue,
    branchUnitsCount: branchHydratedUnits,
    branchValue: branchHydratedValue,
    branchSitesCount: branchHydratedSites,
    hasDcStock: dcHydratedUnits > 0,
    uniqueParts: uniquePartsSet.size,
    sitesCount: siteSummaries.length,
    investigationCount: investigationItems.length,
    transferredUnitsCount: snapshot.items.filter(it => it.isTransferred).length,
    relocatedUnitsCount: snapshot.items.filter(it => it.wasRelocatedByTransfer || it.relocatedByTransfer).length,
    agingCounts: globalAgingCounts,
    deadStockPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.DEAD_STOCK] / totalNetworkUnits) * 100).toFixed(1) : '0.0',
    slowMovingPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.SLOW_MOVING] / totalNetworkUnits) * 100).toFixed(1) : '0.0',
    nonMovingPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.NON_MOVING] / totalNetworkUnits) * 100).toFixed(1) : '0.0',
    inStockPercent: totalNetworkUnits > 0 ? ((globalAgingCounts[AGING_BRACKETS.IN_STOCK] / totalNetworkUnits) * 100).toFixed(1) : '0.0'
  };

  return {
    ...snapshot,
    investigationItems,
    sites: siteSummaries,
    globalMetrics: reconstructedGlobalMetrics
  };
}

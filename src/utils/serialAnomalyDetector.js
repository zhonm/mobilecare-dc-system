import * as XLSX from 'xlsx';

/**
 * Serial Number Integrity & Anomaly Detection Engine
 *
 * Identifies unusual, malformed, placeholder, or accidentally scanned serial numbers
 * (e.g., Apple shipping box QR URLs like "HTTP://REGULATORYINFO.APPLE.COM/SHIPPINGBOX",
 * free-text notes like "FOR DELETE" or "NOT VISIBLE", corrupted part descriptions,
 * dummy repeated characters, or invalid lengths) so DC staff can flag and resolve
 * data-entry discrepancies with branch sites promptly.
 */

export const SERIAL_ANOMALY_CODES = {
  URL_OR_QR_CODE: 'URL_OR_QR_CODE',
  PLACEHOLDER_TEXT: 'PLACEHOLDER_TEXT',
  CORRUPTED_OR_INVALID_CHARS: 'CORRUPTED_OR_INVALID_CHARS',
  INVALID_LENGTH: 'INVALID_LENGTH',
  DUMMY_OR_REPEATED_PATTERN: 'DUMMY_OR_REPEATED_PATTERN',
  NUMERIC_ONLY_NON_IMEI: 'NUMERIC_ONLY_NON_IMEI',
  ALPHA_ONLY_NON_SERIAL: 'ALPHA_ONLY_NON_SERIAL'
};

const PLACEHOLDER_EXACT_SET = new Set([
  'N/A',
  'N//A',
  'NA',
  'NONE',
  'NULL',
  'NIL',
  'UNKNOWN',
  'NOT VISIBLE',
  'NOTVISIBLE',
  'UNREADABLE',
  'ILLEGIBLE',
  'FOR DELETE',
  'FORDELETE',
  'DELETE',
  'TO DELETE',
  'REPLACE',
  'REPLACEMENT',
  'WRONG',
  'ERROR',
  'INVALID',
  'MISSING',
  'NO SERIAL',
  'NOSERIAL',
  'NO S/N',
  'NOSN',
  'BLANK',
  'EMPTY',
  'PENDING',
  'TBD',
  'TBA',
  'TEMP',
  'TEST',
  'DUMMY',
  'SAMPLE',
  'DEFECTIVE',
  'DAMAGED',
  'DOA',
  'KBB',
  'KGB',
  'N',
  'X',
  'XX',
  'XXX',
  'XXXX',
  '-',
  '--',
  '---'
]);

const URL_OR_QR_REGEX = /(https?:\/\/|www\.|\.com\b|\.net\b|\.org\b|\.apple\b|regulatoryinfo|shippingbox|qr\.|:\/\/)/i;
const SUSPICIOUS_KEYWORD_REGEX = /\b(WRONG|DELETE|FOR\s+DELETE|NOT\s+VISIBLE|REPLACE|INVALID|ERROR|UNKNOWN|MISSING|DUMMY|TEST|TEMP|DISPLAY|BATTERY|IPHONE|IPAD|MACBOOK|CAMERA|SVC)\b/i;
const SUFFIX_KEYWORD_REGEX = /(WRONG|DELETE|ERROR|INVALID|MISSING)$/i;
const REPEATED_CHAR_REGEX = /(.)\1{5,}/; // 6+ identical consecutive characters (e.g., M000000001, 0000000000)

/**
 * Analyzes a single serial number string for integrity discrepancies.
 * Empty/blank serials are treated as non-serialized parts (not flagged).
 *
 * @param {string} rawSerial
 * @returns {{
 *   isAnomaly: boolean,
 *   severity: 'critical' | 'warning' | null,
 *   code: string | null,
 *   label: string | null,
 *   reason: string | null,
 *   recommendation: string | null,
 *   normalizedSerial: string
 * }}
 */
export function analyzeSerialAnomaly(rawSerial) {
  const trimmed = String(rawSerial ?? '').trim();
  const normalizedSerial = trimmed.toUpperCase();

  if (!normalizedSerial) {
    return {
      isAnomaly: false,
      severity: null,
      code: null,
      label: null,
      reason: null,
      recommendation: null,
      normalizedSerial: ''
    };
  }

  // 1. URL / Shipping Box QR Code scan (e.g. HTTP://REGULATORYINFO.APPLE.COM/SHIPPINGBOX)
  if (URL_OR_QR_REGEX.test(normalizedSerial)) {
    return {
      isAnomaly: true,
      severity: 'critical',
      code: SERIAL_ANOMALY_CODES.URL_OR_QR_CODE,
      label: 'Shipping Box / URL Scan',
      reason: 'Contains a web URL or Apple regulatory QR link instead of a hardware serial number (likely scanned from the shipping box).',
      recommendation: 'Contact the site to verify the physical part label and correct the serial number in Apple GSX / Fixably.',
      normalizedSerial
    };
  }

  // 2. Exact placeholder or free-text note (e.g. "NOT VISIBLE", "FOR DELETE", "N//A", "N", "REPLACE")
  if (PLACEHOLDER_EXACT_SET.has(normalizedSerial)) {
    return {
      isAnomaly: true,
      severity: 'critical',
      code: SERIAL_ANOMALY_CODES.PLACEHOLDER_TEXT,
      label: 'Placeholder / Note Entry',
      reason: `"${trimmed}" is a placeholder or free-text note rather than a valid Apple hardware serial number.`,
      recommendation: 'Verify the physical part with the branch and update the serial number or remove the erroneous entry in Fixably.',
      normalizedSerial
    };
  }

  // 3. Contains non-alphanumeric characters (spaces, commas, slashes, symbols)
  if (/[^A-Z0-9]/.test(normalizedSerial)) {
    const hasEmbeddedWords = SUSPICIOUS_KEYWORD_REGEX.test(normalizedSerial);
    return {
      isAnomaly: true,
      severity: 'critical',
      code: SERIAL_ANOMALY_CODES.CORRUPTED_OR_INVALID_CHARS,
      label: hasEmbeddedWords ? 'Corrupted / Text Entry' : 'Invalid Characters',
      reason: hasEmbeddedWords
        ? 'Contains spaces, punctuation, or embedded text/description instead of a clean alphanumeric serial number.'
        : 'Contains invalid punctuation, spaces, or special characters not permitted in Apple serial numbers.',
      recommendation: 'Inspect the source record with the site and replace with the exact alphanumeric serial printed on the part.',
      normalizedSerial
    };
  }

  // 4. Appended error/note suffix on an otherwise alphanumeric string (e.g. "DN8HKP0392100005KQWRONG")
  if (SUFFIX_KEYWORD_REGEX.test(normalizedSerial) && normalizedSerial.length > 18) {
    return {
      isAnomaly: true,
      severity: 'critical',
      code: SERIAL_ANOMALY_CODES.PLACEHOLDER_TEXT,
      label: 'Annotated / Wrong Serial',
      reason: 'Serial number has an error annotation or note appended (e.g., "WRONG", "DELETE", "ERROR").',
      recommendation: 'Confirm with the branch whether this unit needs to be corrected or removed from inventory.',
      normalizedSerial
    };
  }

  // 5. Invalid length for Apple device / service part serials
  // Legitimate Apple serials:
  // - 10 chars (modern randomized Apple device / logic board serials)
  // - 11-12 chars (legacy Apple device / AirPods serials)
  // - 15 chars (IMEI)
  // - 16-18 chars (Apple service parts: displays, batteries, cameras)
  if (normalizedSerial.length < 8 || normalizedSerial.length > 20) {
    return {
      isAnomaly: true,
      severity: 'critical',
      code: SERIAL_ANOMALY_CODES.INVALID_LENGTH,
      label: normalizedSerial.length < 8 ? 'Too Short (< 8 chars)' : 'Too Long (> 20 chars)',
      reason: `Length is ${normalizedSerial.length} characters, which is outside valid Apple serial number formats (10–12 or 16–18 characters).`,
      recommendation: 'Verify the physical part barcode with the branch and correct the serial number in Apple GSX / Fixably.',
      normalizedSerial
    };
  }

  // 6. Purely alphabetic strings (no digits at all — real Apple serials mix letters and digits)
  if (/^[A-Z]+$/.test(normalizedSerial)) {
    return {
      isAnomaly: true,
      severity: 'warning',
      code: SERIAL_ANOMALY_CODES.ALPHA_ONLY_NON_SERIAL,
      label: 'Letters Only (No Digits)',
      reason: 'Contains only letters with no digits, which does not match standard Apple serial number patterns.',
      recommendation: 'Check with the branch to confirm this is not a typed word or placeholder.',
      normalizedSerial
    };
  }

  // 7. Purely numeric strings that are not a standard 15-digit IMEI (e.g. dates or order numbers like "20010703")
  if (/^[0-9]+$/.test(normalizedSerial) && normalizedSerial.length !== 15) {
    return {
      isAnomaly: true,
      severity: 'warning',
      code: SERIAL_ANOMALY_CODES.NUMERIC_ONLY_NON_IMEI,
      label: 'Numeric Only (Non-IMEI)',
      reason: `Contains only digits (${normalizedSerial.length} digits) — likely a date, order ID, or reference number instead of a part serial.`,
      recommendation: 'Verify with the branch whether an order number or date was entered into the serial field by mistake.',
      normalizedSerial
    };
  }

  // 8. Dummy or repeated character runs (e.g. "M000000001", "0000000000", "AAAAAAAAAA")
  if (REPEATED_CHAR_REGEX.test(normalizedSerial)) {
    return {
      isAnomaly: true,
      severity: 'warning',
      code: SERIAL_ANOMALY_CODES.DUMMY_OR_REPEATED_PATTERN,
      label: 'Dummy / Repeated Pattern',
      reason: 'Contains 6 or more repeated identical characters, indicating a dummy or manually fabricated serial number.',
      recommendation: 'Confirm the physical part serial number with the branch and update Fixably if fabricated.',
      normalizedSerial
    };
  }

  // 9. Unusual intermediate lengths (8-9, 13-14, 19-20) — flag as warning for DC review
  if (
    (normalizedSerial.length >= 8 && normalizedSerial.length <= 9) ||
    (normalizedSerial.length >= 13 && normalizedSerial.length <= 14) ||
    (normalizedSerial.length >= 19 && normalizedSerial.length <= 20)
  ) {
    return {
      isAnomaly: true,
      severity: 'warning',
      code: SERIAL_ANOMALY_CODES.INVALID_LENGTH,
      label: `Unusual Length (${normalizedSerial.length} chars)`,
      reason: `Length is ${normalizedSerial.length} characters, which does not match standard Apple serial formats (10–12 or 15–18 characters).`,
      recommendation: 'Verify whether characters were truncated or extra characters were scanned into the serial field.',
      normalizedSerial
    };
  }

  return {
    isAnomaly: false,
    severity: null,
    code: null,
    label: null,
    reason: null,
    recommendation: null,
    normalizedSerial
  };
}

/**
 * Convenience boolean check for whether a serial number is anomalous.
 */
export function isSerialAnomaly(rawSerial) {
  return analyzeSerialAnomaly(rawSerial).isAnomaly;
}

/**
 * Summarizes all serial number anomalies across a collection of inventory items
 * (supports both Fixably snapshot items and DC inventoryUnits).
 *
 * @param {Array<Object>} items
 * @returns {{
 *   totalFlagged: number,
 *   criticalCount: number,
 *   warningCount: number,
 *   affectedSitesCount: number,
 *   bySite: Record<string, { siteCode: string, siteName: string, count: number, criticalCount: number, warningCount: number, items: Array<Object> }>,
 *   byCode: Record<string, number>,
 *   flaggedItems: Array<{ item: Object, anomaly: Object }>
 * }}
 */
export function summarizeSerialAnomalies(items = []) {
  const bySite = {};
  const byCode = {};
  const flaggedItems = [];
  let criticalCount = 0;
  let warningCount = 0;

  if (!Array.isArray(items) || items.length === 0) {
    return {
      totalFlagged: 0,
      criticalCount: 0,
      warningCount: 0,
      affectedSitesCount: 0,
      bySite,
      byCode,
      flaggedItems
    };
  }

  for (const item of items) {
    if (!item) continue;
    const rawSn = item.serialNumber ?? item.serial_number ?? '';
    const anomaly = analyzeSerialAnomaly(rawSn);
    if (!anomaly.isAnomaly) continue;

    if (anomaly.severity === 'critical') criticalCount++;
    else warningCount++;

    byCode[anomaly.code] = (byCode[anomaly.code] || 0) + 1;

    const rawSiteCode = String(
      item.cleanSiteCode ||
      item.siteCode ||
      item.site_code ||
      (item.current_site_id === 'site-dc' ? 'DC' : '') ||
      'UNKNOWN'
    )
      .trim()
      .toUpperCase()
      .replace(/^(ASP|APP)\s+/, '');

    const siteCode = rawSiteCode || 'UNKNOWN';
    const siteName = item.siteName || item.site_name || siteCode;

    if (!bySite[siteCode]) {
      bySite[siteCode] = {
        siteCode,
        siteName,
        count: 0,
        criticalCount: 0,
        warningCount: 0,
        items: []
      };
    }

    bySite[siteCode].count++;
    if (anomaly.severity === 'critical') bySite[siteCode].criticalCount++;
    else bySite[siteCode].warningCount++;
    bySite[siteCode].items.push({ item, anomaly });

    flaggedItems.push({ item, anomaly });
  }

  return {
    totalFlagged: flaggedItems.length,
    criticalCount,
    warningCount,
    affectedSitesCount: Object.keys(bySite).length,
    bySite,
    byCode,
    flaggedItems
  };
}

/**
 * Generates rows for CSV / Excel export of flagged serial discrepancies.
 */
function buildDiscrepancyExportRows(flaggedItems = []) {
  return flaggedItems.map(({ item, anomaly }, idx) => ({
    '#': idx + 1,
    'Severity': anomaly.severity === 'critical' ? 'CRITICAL' : 'WARNING',
    'Discrepancy Type': anomaly.label || anomaly.code || 'Unusual Serial',
    'Site Code': item.cleanSiteCode || item.siteCode || item.site_code || 'UNKNOWN',
    'Site Name': item.siteName || item.site_name || '',
    'Part Number': item.partNumber || item.part_number || '',
    'Part Description': item.description || item.part_name || '',
    'Flagged Serial Number': item.serialNumber || item.serial_number || '',
    'Stock Ownership': item.stockType || item.stock_type || '',
    'Last Received Date': item.lastReceivedDate || item.date_received || '',
    'Unit Value (USD)': Number(item.partValue || item.totalValue || 0).toFixed(2),
    'Issue Details': anomaly.reason || '',
    'Recommended Action': anomaly.recommendation || ''
  }));
}

/**
 * Exports flagged serial discrepancies to a downloadable CSV file.
 */
export function exportSerialAnomaliesToCsv(flaggedItems = []) {
  const rows = buildDiscrepancyExportRows(flaggedItems);
  if (rows.length === 0) return false;

  const headers = Object.keys(rows[0]);
  const escapeCsv = (val) => {
    const str = String(val ?? '');
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const csvLines = [
    headers.map(escapeCsv).join(','),
    ...rows.map(row => headers.map(h => escapeCsv(row[h])).join(','))
  ];

  const blob = new Blob(['\uFEFF' + csvLines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateStamp = new Date().toISOString().split('T')[0];
  a.href = url;
  a.download = `DC_Serial_Discrepancy_Audit_${dateStamp}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return true;
}

/**
 * Exports flagged serial discrepancies to a formatted Excel (.xlsx) workbook.
 */
export function exportSerialAnomaliesToExcel(flaggedItems = []) {
  const rows = buildDiscrepancyExportRows(flaggedItems);
  if (rows.length === 0) return false;

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 5 },
    { wch: 11 },
    { wch: 24 },
    { wch: 11 },
    { wch: 30 },
    { wch: 16 },
    { wch: 32 },
    { wch: 44 },
    { wch: 22 },
    { wch: 16 },
    { wch: 15 },
    { wch: 52 },
    { wch: 52 }
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Serial Discrepancies');

  const dateStamp = new Date().toISOString().split('T')[0];
  XLSX.writeFile(wb, `DC_Serial_Discrepancy_Audit_${dateStamp}.xlsx`);
  return true;
}

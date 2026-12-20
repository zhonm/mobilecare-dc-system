import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import { resolvePartInfo } from './partResolver.js';
import appleStockingPrices from '../data/appleStockingPrices.json' with { type: 'json' };
import { DECLARED_VALUE_EXCHANGE_RATE } from './shipmentHelpers.js';

export const CTS_DC_NES_ADDRESS = {
  companyName: 'MOBILE CARE SERVICES PHILS. INC.',
  facilityName: 'Business and Distribution Center (DC-MDC)',
  shortLocation: 'NES — Northeast Square Greenhills',
  addressLine1: '2/L Northeast Square, #47 Connecticut St., Northeast Greenhills',
  addressLine2: 'San Juan City, Metro Manila, Philippines',
  fullAddress: '2/L Northeast Square, #47 Connecticut St., Northeast Greenhills, San Juan City, Metro Manila, Philippines',
  attention: 'Distribution Center — CTS Stock Receiving'
};

export const CTS_STOCK_TYPES = [
  'Seed Stock',
  'KGB Stock',
  'Buffer Stock',
  'Service Stock',
  'Converted Stock'
];

export const CTS_REMARKS_OPTIONS = [
  'Pull Out',
  'Refund',
  'Chubb',
  'CRU',
  'Duplicate Order',
  'GPR'
];

export const CTS_TEMPLATE_HEADERS = [
  'Origin Site',
  'Model',
  'Repair ID',
  'CO Number',
  'AR Number',
  'Part Number',
  'Part Description',
  'Stock Type',
  'Part Serial #',
  'Parts Received Date',
  'Remarks'
];

const EXAMPLE_SERIAL_MARKER = 'F18HTJ009K800014XQ';

function sanitizeCell(val) {
  if (val === null || val === undefined) return '';
  const s = String(val).trim();
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

/**
 * Normalize Excel serial date, MM/DD/YYYY, YYYY-MM-DD, or JS Date into YYYY-MM-DD.
 */
export function normalizeCtsDate(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const y = raw.getFullYear();
    const m = String(raw.getMonth() + 1).padStart(2, '0');
    const d = String(raw.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof raw === 'number' && raw > 20000 && raw < 80000) {
    // Excel serial date (days since 1899-12-30)
    const utcDays = Math.floor(raw - 25569);
    const dt = new Date(utcDays * 86400 * 1000);
    if (!Number.isNaN(dt.getTime())) {
      const y = dt.getUTCFullYear();
      const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
      const d = String(dt.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }
  const str = String(raw).trim();
  if (!str) return '';
  const iso = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const mdy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (mdy) {
    let y = mdy[3];
    if (y.length === 2) y = parseInt(y, 10) >= 70 ? `19${y}` : `20${y}`;
    return `${y}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return str;
}

/**
 * Resolve a raw site input (e.g. "APP MEG", "Megamall", "APP MEG — MOBILECARE - APP MEGAMALL")
 * against the system's sites directory.
 */
export function resolveCtsOriginSite(rawSite, sites = []) {
  const clean = String(rawSite || '').trim();
  if (!clean) return { matched: null, label: '', code: '', name: '', address: '' };
  const upper = clean.toUpperCase();

  const branchSites = (sites || []).filter(s => {
    if (!s) return false;
    const c = String(s.code || '').trim().toUpperCase();
    return !s.is_dc && c !== 'DC-MDC' && c !== 'DC' && c !== 'MDC';
  });

  // 1. Exact code or full label match
  let match = branchSites.find(s => {
    const code = String(s.code || '').trim().toUpperCase();
    const name = String(s.name || '').trim().toUpperCase();
    const combined = code ? `${code} — ${name}` : name;
    return upper === code || upper === name || upper === combined;
  });

  // 2. Prefix code match (e.g. "APP MEG — ..." or "GB3")
  if (!match) {
    const codePrefix = upper.split(/\s*[—–-]\s*/)[0].trim();
    match = branchSites.find(s => {
      const code = String(s.code || '').trim().toUpperCase();
      const shortCode = code.replace(/^(APP|ASP)\s+/i, '');
      return code === codePrefix || shortCode === codePrefix || codePrefix === shortCode;
    });
  }

  // 3. Partial name match (e.g. "Greenbelt 3", "Megamall", "Vertis North")
  if (!match) {
    match = branchSites.find(s => {
      const name = String(s.name || '').trim().toUpperCase();
      const shortName = name.replace(/^MOBILECARE\s*-\s*/i, '').replace(/^(APP|ASP)\s+/i, '').trim();
      return (shortName && upper.includes(shortName)) || (upper.length >= 3 && name.includes(upper));
    });
  }

  if (match) {
    const label = match.code ? `${match.code} — ${match.name}` : match.name;
    return {
      matched: match,
      label,
      code: match.code || '',
      name: match.name || label,
      address: match.address || ''
    };
  }

  return {
    matched: null,
    label: clean,
    code: clean.split(/\s*[—–-]\s*/)[0].trim().toUpperCase().slice(0, 12),
    name: clean,
    address: ''
  };
}

function triggerBrowserDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Generates and downloads a standardized Corporate CTS Stock XLSX template
 * that DC sends to branches to fill in and return for Packing List creation.
 */
export async function downloadCtsTemplateXLSX(sites = [], options = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Mobile Care Services Phils. Inc. — DC System';
  workbook.created = new Date();

  const seenSiteKeys = new Set();
  const branchSites = (sites || [])
    .filter(s => {
      if (!s) return false;
      const c = String(s.code || '').trim().toUpperCase();
      if (s.is_dc || c === 'DC-MDC' || c === 'DC' || c === 'MDC' || !(c || s.name)) return false;
      const dedupeKey = c || String(s.name || '').trim().toUpperCase();
      if (seenSiteKeys.has(dedupeKey)) return false;
      seenSiteKeys.add(dedupeKey);
      return true;
    })
    .sort((a, b) => String(a.code || a.name || '').localeCompare(String(b.code || b.name || '')));

  // ── SHEET 1: CTS Stock Entry ──────────────────────────────────────────────
  const ws = workbook.addWorksheet('CTS Stock Entry', {
    views: [{ state: 'frozen', ySplit: 4 }]
  });

  // Corporate Banner
  ws.mergeCells('A1:K1');
  const r1 = ws.getCell('A1');
  r1.value = 'MOBILE CARE SERVICES PHILS. INC. — CTS (CONVERT TO STOCK) SITE SUBMISSION TEMPLATE';
  r1.font = { name: 'Arial', size: 12, bold: true, color: { argb: 'FFFFFFFF' } };
  r1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
  r1.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  ws.mergeCells('A2:K2');
  const r2 = ws.getCell('A2');
  r2.value = `Return Destination (DC): ${CTS_DC_NES_ADDRESS.facilityName} • ${CTS_DC_NES_ADDRESS.fullAddress}`;
  r2.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F766E' } };
  r2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDFA' } };
  r2.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(2).height = 20;

  ws.mergeCells('A3:K3');
  const r3 = ws.getCell('A3');
  r3.value = 'Fill in one row per CTS unit/device starting on Row 5 (replace or delete the shaded example row). Return this file to DC for Packing List generation.';
  r3.font = { name: 'Arial', size: 8.5, italic: true, color: { argb: 'FF475569' } };
  r3.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(3).height = 18;

  // Row 4: Standardized Headers
  const headerRow = ws.getRow(4);
  headerRow.values = CTS_TEMPLATE_HEADERS;
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF0D9488' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } }
    };
  });

  // Row 5: Shaded Example Row (auto-detected & skippable during import if left unmodified)
  const defaultExampleSite = options.preselectedSite || (branchSites[0] ? (branchSites[0].code ? `${branchSites[0].code} — ${branchSites[0].name}` : branchSites[0].name) : 'APP MEG — MOBILECARE - APP MEGAMALL');
  const exampleRow = ws.getRow(5);
  exampleRow.values = [
    defaultExampleSite,
    'iPhone 17 Pro Max',
    'G728095853',
    'APL261005013750170',
    'MS002360577',
    'ZP923-13786',
    'Cosmic Orange, Enclosure, iPhone 17 Pro Max, ROW',
    'Seed Stock',
    EXAMPLE_SERIAL_MARKER,
    '10/28/2026',
    'EXAMPLE ROW — Replace with actual CTS unit'
  ];
  exampleRow.height = 21;
  exampleRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9, italic: true, color: { argb: 'FF64748B' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
    };
  });

  // Column Widths
  const widths = [32, 22, 16, 22, 16, 16, 44, 16, 22, 18, 32];
  widths.forEach((w, idx) => {
    ws.getColumn(idx + 1).width = w;
  });

  // ── SHEET 2: Instructions & Valid Sites Reference ─────────────────────────
  const refWs = workbook.addWorksheet('Instructions & Sites');
  refWs.getColumn(1).width = 24;
  refWs.getColumn(2).width = 48;
  refWs.getColumn(3).width = 50;

  refWs.mergeCells('A1:C1');
  refWs.getCell('A1').value = 'CTS STOCK SUBMISSION GUIDE & VALID BRANCH CODES';
  refWs.getCell('A1').font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
  refWs.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
  refWs.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
  refWs.getRow(1).height = 24;

  const guideRows = [
    ['DC Return Destination', CTS_DC_NES_ADDRESS.facilityName, CTS_DC_NES_ADDRESS.fullAddress],
    ['Required Columns', 'Origin Site, Model, Repair ID, CO Number, AR Number, Part Number, Part Description, Stock Type, Part Serial #, Parts Received Date', 'Remarks is optional'],
    ['Valid Stock Types', CTS_STOCK_TYPES.join(', '), 'Use the dropdown in Column H on the CTS Stock Entry sheet'],
    ['Valid Remarks', CTS_REMARKS_OPTIONS.join(', '), 'Use the dropdown in Column K on the CTS Stock Entry sheet (optional; custom remarks also allowed)'],
    ['Date Format', 'MM/DD/YYYY or YYYY-MM-DD (e.g. 10/28/2026)', 'Parts Received Date when the CTS unit was received at site'],
    ['Whole Units / Devices', 'MacBooks, iPhones, iPads, AirPods, Enclosures, etc.', 'Enter exact Apple Part Number & Device/Part Serial #']
  ];
  guideRows.forEach((gr, i) => {
    const row = refWs.getRow(i + 3);
    row.values = gr;
    row.getCell(1).font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FF0F172A' } };
    row.getCell(2).font = { name: 'Arial', size: 9, color: { argb: 'FF1E293B' } };
    row.getCell(3).font = { name: 'Arial', size: 8.5, italic: true, color: { argb: 'FF64748B' } };
  });

  // Valid Branch List for Dropdown Validation (starting row 10)
  const siteHeaderRow = refWs.getRow(10);
  siteHeaderRow.values = ['Site Code', 'Branch Full Name (Dropdown Value)', 'Branch Address'];
  siteHeaderRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  });

  const siteLabels = branchSites.map(s => (s.code ? `${s.code} — ${s.name}` : s.name));
  branchSites.forEach((s, idx) => {
    const row = refWs.getRow(11 + idx);
    row.values = [s.code || '', siteLabels[idx], s.address || ''];
    row.getCell(1).font = { name: 'Arial', size: 9, bold: true };
    row.getCell(2).font = { name: 'Arial', size: 9 };
    row.getCell(3).font = { name: 'Arial', size: 8.5, color: { argb: 'FF64748B' } };
  });

  // Apply Excel Data Validation dropdowns on Rows 5–205 of Sheet 1
  const stockTypeFormula = `"${CTS_STOCK_TYPES.join(',')}"`;
  const remarksFormula = `"${CTS_REMARKS_OPTIONS.join(',')}"`;
  const lastSiteRow = 10 + Math.max(1, branchSites.length);
  for (let r = 5; r <= 205; r++) {
    ws.getCell(`H${r}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [stockTypeFormula],
      showErrorMessage: false
    };
    ws.getCell(`K${r}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [remarksFormula],
      showErrorMessage: false
    };
    if (branchSites.length > 0) {
      ws.getCell(`A${r}`).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: [`'Instructions & Sites'!$B$11:$B$${lastSiteRow}`],
        showErrorMessage: false
      };
    }
  }

  const buffer = await workbook.xlsx.writeBuffer();
  const dateStamp = new Date().toISOString().split('T')[0];
  const fileName = `CTS_Stock_Template_${dateStamp}.xlsx`;
  if (typeof document !== 'undefined') {
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    triggerBrowserDownload(blob, fileName);
  }
  return { buffer, fileName };
}

/**
 * Downloads a lightweight UTF-8 CSV CTS Stock template.
 */
export function downloadCtsTemplateCSV(preselectedSite = '') {
  const exampleRow = [
    preselectedSite || 'APP MEG — MOBILECARE - APP MEGAMALL',
    'iPhone 17 Pro Max',
    'G728095853',
    'APL261005013750170',
    'MS002360577',
    'ZP923-13786',
    'Cosmic Orange, Enclosure, iPhone 17 Pro Max, ROW',
    'Seed Stock',
    EXAMPLE_SERIAL_MARKER,
    '10/28/2026',
    'EXAMPLE ROW — Replace with actual CTS unit'
  ];
  const escapeCsv = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csvContent = '\uFEFF' + [CTS_TEMPLATE_HEADERS, exampleRow].map(r => r.map(escapeCsv).join(',')).join('\n');
  const dateStamp = new Date().toISOString().split('T')[0];
  const fileName = `CTS_Stock_Template_${dateStamp}.csv`;
  if (typeof document !== 'undefined') {
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    triggerBrowserDownload(blob, fileName);
  }
  return { csvContent, fileName };
}

/**
 * Parses and strictly validates an uploaded CTS Stock XLSX/XLS/CSV file returned by a site.
 */
export async function parseCtsSpreadsheetFile(fileOrBuffer, { sites = [], parts = [], existingInventory = [], fallbackOriginSite = '' } = {}) {
  try {
    let dataBuffer;
    if (fileOrBuffer instanceof ArrayBuffer) {
      dataBuffer = new Uint8Array(fileOrBuffer);
    } else if (ArrayBuffer.isView(fileOrBuffer)) {
      dataBuffer = new Uint8Array(fileOrBuffer.buffer, fileOrBuffer.byteOffset, fileOrBuffer.byteLength);
    } else if (typeof fileOrBuffer === 'string') {
      const workbook = XLSX.read(fileOrBuffer, { type: 'string' });
      return parseCtsWorkbook(workbook, { sites, parts, existingInventory, fallbackOriginSite });
    } else if (fileOrBuffer && typeof fileOrBuffer.arrayBuffer === 'function') {
      dataBuffer = new Uint8Array(await fileOrBuffer.arrayBuffer());
    } else {
      return { success: false, error: 'Unsupported file input.' };
    }

    const workbook = XLSX.read(dataBuffer, { type: 'array', cellDates: false });
    return parseCtsWorkbook(workbook, { sites, parts, existingInventory, fallbackOriginSite });
  } catch (err) {
    return { success: false, error: `Failed to read CTS spreadsheet: ${err?.message || err}` };
  }
}

const PLACEHOLDER_TEXT_RE = /^(?:n\/a|na|none|null|-+|—+|tbd|unknown|not\s*applicable|no\s*serial|unserialized)$/i;
const GENERIC_MODEL_ONLY_RE = /^(?:iphone|ipad|ipad\s+air|ipad\s+pro|ipad\s+mini|airpods|airpods\s+pro|airpods\s+max|macbook|macbook\s+air|macbook\s+pro|apple\s+watch|earpods|apple\s+hardware)$/i;

function resolveCtsModelFromCatalog(rawModel, catalogHit) {
  const cleanedRaw = String(rawModel || '').trim();
  const catalogModel = String(catalogHit?.iphone_model || catalogHit?.model || '').trim();
  if (!catalogModel) return { model: cleanedRaw, autoCompleted: false };

  // 1. Missing or placeholder model -> auto-populate from Parts Catalog
  if (!cleanedRaw || PLACEHOLDER_TEXT_RE.test(cleanedRaw)) {
    return { model: catalogModel, autoCompleted: true };
  }

  // 2. Incomplete generic family-only model (e.g. "iPhone", "iPad", "MacBook Air") -> auto-complete from Parts Catalog
  if (GENERIC_MODEL_ONLY_RE.test(cleanedRaw) && catalogModel.toLowerCase() !== cleanedRaw.toLowerCase()) {
    return { model: catalogModel, autoCompleted: true };
  }

  // 3. Truncated prefix of the catalog's specific model (e.g. "MacBook Pro (16-inch" or "iPhone 14" when SKU is iPhone 14 Pro Max)
  const rawLower = cleanedRaw.toLowerCase();
  const catLower = catalogModel.toLowerCase();
  if (catLower.startsWith(rawLower) && catalogModel.length > cleanedRaw.length + 1) {
    return { model: catalogModel, autoCompleted: true };
  }

  return { model: cleanedRaw, autoCompleted: false };
}

function normalizeCtsSerialInput(rawSerialVal) {
  const trimmed = String(rawSerialVal ?? '').trim();
  if (!trimmed || PLACEHOLDER_TEXT_RE.test(trimmed)) {
    return { serial: 'N/A', isNa: true };
  }
  const compact = trimmed.toUpperCase().replace(/\s+/g, '');
  if (!compact || PLACEHOLDER_TEXT_RE.test(compact)) {
    return { serial: 'N/A', isNa: true };
  }
  return { serial: compact, isNa: false };
}

function parseCtsWorkbook(workbook, { sites = [], parts = [], existingInventory = [], fallbackOriginSite = '' } = {}) {
  const sheetName = workbook.SheetNames.find(n => /cts/i.test(n)) || workbook.SheetNames[0];
  if (!sheetName) {
    return { success: false, error: 'Spreadsheet contains no worksheets.' };
  }
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true });
  if (!Array.isArray(rows) || rows.length < 2) {
    return { success: false, error: 'Spreadsheet is empty or missing data rows.' };
  }

  // Locate header row within first 12 rows
  let headerIdx = -1;
  for (let i = 0; i < Math.min(12, rows.length); i++) {
    const joined = (rows[i] || []).map(c => String(c || '').toLowerCase()).join(' | ');
    if (
      (joined.includes('part number') || joined.includes('part #') || joined.includes('p/n')) &&
      (joined.includes('serial') || joined.includes('repair id') || joined.includes('co number'))
    ) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) {
    return {
      success: false,
      error: 'Could not find CTS headers. Please use the standardized CTS Stock Template (Origin Site, Model, Repair ID, CO Number, AR Number, Part Number, Part Description, Stock Type, Part Serial #, Parts Received Date).'
    };
  }

  const headers = (rows[headerIdx] || []).map(h => String(h || '').trim().toLowerCase());
  const findCol = (patterns) => headers.findIndex(h => patterns.some(p => h.includes(p)));

  const idxOrigin = findCol(['origin site', 'origin branch', 'from site', 'site', 'branch', 'location']);
  const idxModel = findCol(['model', 'device']);
  const idxRepair = findCol(['repair id', 'repair #', 'repair no', 'gsx repair', 'work order']);
  const idxCo = findCol(['co number', 'co #', 'co no', 'customer order']);
  const idxAr = findCol(['ar number', 'ar #', 'ar no', 'apple ref']);
  const idxPn = findCol(['part number', 'part #', 'p/n', 'product code', 'sku']);
  const idxDesc = findCol(['part description', 'description', 'item name']);
  const idxStockType = findCol(['stock type', 'type']);
  const idxSerial = findCol(['part serial', 'serial #', 'serial number', 'serial', 's/n']);
  const idxDate = findCol(['parts received date', 'received date', 'receipt date', 'date received', 'date']);
  const idxBox = findCol(['box #', 'box number', 'box']);
  const idxRemarks = findCol(['remarks', 'notes', 'comment']);

  const existingSerialMap = new Map();
  (existingInventory || [])
    .filter(u => u && !u.is_deleted && String(u.status || '').toLowerCase() !== 'used')
    .forEach(u => {
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s && s !== 'N/A') existingSerialMap.set(s, u);
    });
  const existingRepairIds = new Set(
    (existingInventory || [])
      .map(u => String(u?.cts_repair_id || '').trim().toUpperCase())
      .filter(Boolean)
  );

  const seenSerialsInFile = new Set();
  const seenRepairPartKeysInFile = new Set();
  const parsedRows = [];
  let skippedExampleRows = 0;

  const todayIso = new Date().toISOString().split('T')[0];

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const rawRow = rows[r];
    if (!Array.isArray(rawRow)) continue;
    const isCompletelyBlank = rawRow.every(cell => String(cell ?? '').trim() === '');
    if (isCompletelyBlank) continue;

    const getVal = (idx) => (idx >= 0 && idx < rawRow.length ? String(rawRow[idx] ?? '').trim() : '');
    const rawOrigin = getVal(idxOrigin) || fallbackOriginSite;
    const rawModel = getVal(idxModel);
    const rawRepair = getVal(idxRepair).toUpperCase();
    const rawCo = getVal(idxCo).toUpperCase();
    const rawAr = getVal(idxAr).toUpperCase();
    const rawPn = getVal(idxPn).toUpperCase();
    const rawDesc = getVal(idxDesc);
    const rawStockType = getVal(idxStockType) || 'Seed Stock';
    const { serial: normalizedSerial, isNa: isSerialNa } = normalizeCtsSerialInput(getVal(idxSerial));
    const rawDateCell = idxDate >= 0 ? rawRow[idxDate] : '';
    const normalizedDate = normalizeCtsDate(rawDateCell) || todayIso;
    const rawBox = idxBox >= 0 ? parseInt(String(rawRow[idxBox] || '1'), 10) || 1 : 1;
    const rawRemarks = getVal(idxRemarks);

    // Auto-skip unmodified template example row
    if (normalizedSerial === EXAMPLE_SERIAL_MARKER && rawRemarks.toUpperCase().includes('EXAMPLE ROW')) {
      skippedExampleRows++;
      continue;
    }

    // Try resolving from parts catalog + Apple GSX stocking prices dictionary
    const catalogHit = rawPn ? resolvePartInfo(rawPn, parts) : null;
    const finalPn = (catalogHit?.part_number || rawPn || '').trim().toUpperCase();
    const gsxPriceUsd =
      finalPn && appleStockingPrices && Number(appleStockingPrices[finalPn]) > 0
        ? Number(appleStockingPrices[finalPn])
        : 0;
    const isGsxVerified = Boolean(catalogHit || gsxPriceUsd > 0);
    const resolvedUsdPrice =
      Number(catalogHit?.stocking_price) > 0
        ? Number(catalogHit.stocking_price)
        : gsxPriceUsd;
    const declaredValuePhp = Number((resolvedUsdPrice * DECLARED_VALUE_EXCHANGE_RATE).toFixed(2));
    const finalDesc = rawDesc || catalogHit?.description || '';
    const { model: finalModel, autoCompleted: modelAutoCompleted } = resolveCtsModelFromCatalog(rawModel, catalogHit);

    const originResolved = resolveCtsOriginSite(rawOrigin, sites);

    const errors = [];
    const warnings = [];

    if (!originResolved.label) errors.push('Missing Origin Site');
    if (!finalModel) errors.push('Missing Model');
    if (!rawRepair) errors.push('Missing Repair ID');
    if (!rawCo) warnings.push('Missing CO Number (can be updated later in CTS Monitor)');
    if (!rawAr) warnings.push('Missing AR Number (can be updated later in CTS Monitor)');
    if (!finalPn) {
      errors.push('Missing Part Number');
    } else if (!isGsxVerified) {
      warnings.push(`Part Number "${finalPn}" not found in Apple GSX catalog — verify SKU & USD price`);
    }
    if (!finalDesc) errors.push('Missing Part Description');
    if (!rawStockType) errors.push('Missing Stock Type');
    if (!isSerialNa) {
      const isLooksLikePn = /^(?:ZP|ZM|PP|1P|P)?[0-9]{3}-[0-9]{4,6}$/i.test(normalizedSerial);
      const isValidCtsSerial = !isLooksLikePn && /^[A-Z0-9]{8,24}$/i.test(normalizedSerial);
      if (!isValidCtsSerial) {
        errors.push(
          isLooksLikePn
            ? `Part Number entered in Serial # column (${normalizedSerial})`
            : `Invalid CTS Serial # format (${normalizedSerial} — expected 8–24 alphanumeric characters)`
        );
      } else if (seenSerialsInFile.has(normalizedSerial)) {
        errors.push(`Duplicate Serial # in file (${normalizedSerial})`);
      } else {
        seenSerialsInFile.add(normalizedSerial);
        const existingMatch = existingSerialMap.get(normalizedSerial);
        if (existingMatch) {
          const prevSite = String(existingMatch.site_code || existingMatch.site_name || '').trim();
          const isDcSite = !prevSite || /^(DC|DC-MDC|MDC)$/i.test(prevSite);
          warnings.push(
            isDcSite
              ? 'Serial # already in DC inventory — will be updated to On Hold & included in Site-to-DC Packing List'
              : `Serial # currently in ${prevSite} branch stock — will be moved to DC On Hold & included in Site-to-DC Packing List`
          );
        }
      }
    }

    if (rawRepair) {
      const repairPartKey = `${rawRepair}::${finalPn || ''}`;
      if (seenRepairPartKeysInFile.has(repairPartKey)) {
        warnings.push(`Same Repair ID & Part # repeated in file (${rawRepair} / ${finalPn || 'N/A'})`);
      } else if (existingRepairIds.has(rawRepair)) {
        warnings.push(`Repair ID already recorded in DC (${rawRepair})`);
      }
      seenRepairPartKeysInFile.add(repairPartKey);
    }

    if (!originResolved.matched && originResolved.label) {
      warnings.push(`Origin Site "${originResolved.label}" not in branch directory (kept as typed)`);
    }

    parsedRows.push({
      rowNumber: r + 1,
      valid: errors.length === 0,
      errors,
      warnings,
      is_cts: true,
      intake_assignment: 'CTS - Convert to Stock',
      part_number: finalPn,
      description: finalDesc,
      cts_part_description: finalDesc,
      serial_number: normalizedSerial,
      box_number: Math.max(1, rawBox),
      cts_model: finalModel,
      iphone_model: finalModel,
      model_auto_completed: modelAutoCompleted,
      cts_repair_id: rawRepair,
      cts_co_number: rawCo,
      cts_ar_number: rawAr,
      cts_stock_type: rawStockType,
      cts_origin_site: originResolved.label,
      origin_site_code: originResolved.code,
      origin_site_name: originResolved.name,
      origin_site_address: originResolved.address,
      cts_received_date: normalizedDate,
      remarks: rawRemarks,
      gsx_verified: isGsxVerified,
      stocking_price: resolvedUsdPrice > 0 ? resolvedUsdPrice : 100,
      declared_value_php: declaredValuePhp > 0 ? declaredValuePhp : 100 * DECLARED_VALUE_EXCHANGE_RATE
    });
  }

  const validRows = parsedRows.filter(r => r.valid);
  const invalidRows = parsedRows.filter(r => !r.valid);
  const warningRows = parsedRows.filter(r => r.valid && r.warnings.length > 0);

  // Group valid rows by Origin Site for clean per-site Packing List generation
  const siteGroupsMap = new Map();
  validRows.forEach(row => {
    const key = row.cts_origin_site || 'Unspecified Site';
    if (!siteGroupsMap.has(key)) {
      siteGroupsMap.set(key, {
        originSiteLabel: key,
        siteCode: row.origin_site_code || 'SITE',
        siteName: row.origin_site_name || key,
        siteAddress: row.origin_site_address || '',
        items: []
      });
    }
    siteGroupsMap.get(key).items.push(row);
  });

  return {
    success: true,
    sheetName,
    rows: parsedRows,
    validRows,
    invalidRows,
    warningRows,
    skippedExampleRows,
    siteGroups: Array.from(siteGroupsMap.values()),
    summary: {
      total: parsedRows.length,
      valid: validRows.length,
      invalid: invalidRows.length,
      warnings: warningRows.length,
      sitesCount: siteGroupsMap.size
    }
  };
}

/**
 * Exports CTS Stock items in the exact standardized CTS XLSX format.
 */
export async function exportCtsStockXLSX(items = [], options = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = options.userName || 'Mobile Care Services Phils. Inc. — DC System';
  workbook.created = new Date();

  const ws = workbook.addWorksheet('CTS Stock Export', {
    views: [{ state: 'frozen', ySplit: 4 }]
  });

  ws.mergeCells('A1:K1');
  const r1 = ws.getCell('A1');
  r1.value = 'MOBILE CARE SERVICES PHILS. INC. — CTS (CONVERT TO STOCK) INVENTORY REPORT';
  r1.font = { name: 'Arial', size: 12, bold: true, color: { argb: 'FFFFFFFF' } };
  r1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
  r1.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  ws.mergeCells('A2:K2');
  const r2 = ws.getCell('A2');
  r2.value = `Exported: ${new Date().toLocaleString()} • Total CTS Units: ${items.length} • DC Return Address: ${CTS_DC_NES_ADDRESS.fullAddress}`;
  r2.font = { name: 'Arial', size: 8.5, bold: true, color: { argb: 'FF0F766E' } };
  r2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDFA' } };
  r2.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(2).height = 19;

  const headerRow = ws.getRow(4);
  headerRow.values = CTS_TEMPLATE_HEADERS;
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { name: 'Arial', size: 9.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  items.forEach((it, idx) => {
    const row = ws.getRow(5 + idx);
    row.values = [
      sanitizeCell(it.cts_origin_site || ''),
      sanitizeCell(it.cts_model || it.iphone_model || ''),
      sanitizeCell(it.cts_repair_id || ''),
      sanitizeCell(it.cts_co_number || ''),
      sanitizeCell(it.cts_ar_number || ''),
      sanitizeCell(it.part_number || ''),
      sanitizeCell(it.cts_part_description || it.description || ''),
      sanitizeCell(it.cts_stock_type || 'Seed Stock'),
      sanitizeCell(it.serial_number || ''),
      sanitizeCell(it.cts_received_date || (it.received_at ? String(it.received_at).slice(0, 10) : '')),
      sanitizeCell(it.cts_remarks || it.remarks || '')
    ];
    row.height = 20;
    const rowBg = idx % 2 === 1 ? 'FFF8FAFC' : 'FFFFFFFF';
    row.eachCell((cell) => {
      cell.font = { name: 'Arial', size: 9, color: { argb: 'FF0F172A' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBg } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  });

  const widths = [32, 22, 16, 22, 16, 16, 44, 16, 22, 18, 30];
  widths.forEach((w, idx) => {
    ws.getColumn(idx + 1).width = w;
  });

  const buffer = await workbook.xlsx.writeBuffer();
  const dateStamp = new Date().toISOString().split('T')[0];
  const fileName = `CTS_Stock_Export_${dateStamp}.xlsx`;
  if (typeof document !== 'undefined') {
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    triggerBrowserDownload(blob, fileName);
  }
  return { buffer, fileName };
}

/**
 * Exports CTS Stock items in standardized CSV format.
 */
export function exportCtsStockCSV(items = []) {
  const escapeCsv = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const dataRows = items.map(it => [
    it.cts_origin_site || '',
    it.cts_model || it.iphone_model || '',
    it.cts_repair_id || '',
    it.cts_co_number || '',
    it.cts_ar_number || '',
    it.part_number || '',
    it.cts_part_description || it.description || '',
    it.cts_stock_type || 'Seed Stock',
    it.serial_number || '',
    it.cts_received_date || (it.received_at ? String(it.received_at).slice(0, 10) : ''),
    it.cts_remarks || it.remarks || ''
  ]);
  const csvContent = '\uFEFF' + [CTS_TEMPLATE_HEADERS, ...dataRows].map(r => r.map(escapeCsv).join(',')).join('\n');
  const dateStamp = new Date().toISOString().split('T')[0];
  const fileName = `CTS_Stock_Export_${dateStamp}.csv`;
  if (typeof document !== 'undefined') {
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    triggerBrowserDownload(blob, fileName);
  }
  return { csvContent, fileName };
}

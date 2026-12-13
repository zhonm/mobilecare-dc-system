/**
 * Streaming, Idempotent GSX Parts Importer (iPhone, iPad & AirPods Only)
 *
 * Streams the 57MB Apple GSX CSV ("parts_12_12_26 04_30 PM_data.csv") line-by-line,
 * filters strictly to active iPhone, iPad, and AirPods devices & whole units (excluding
 * Mac, Watch, Beats, HomePod, Apple TV, Obsolete/Vintage, and Service Intangible rows),
 * deduplicates by Part Number keeping Stocking Price (USD) as primary cost, and outputs:
 *   1. src/data/gsxPartsCatalog.json       (compact minified JSON)
 *   2. src/data/appleStockingPrices.json   (O(1) flat USD price lookup merged with existing)
 *   3. backups/gsx_parts_upsert.sql        (idempotent Postgres upsert preserving UUIDs & FKs)
 *
 * Usage:
 *   node scripts/import_gsx_12_12_26.mjs [csvPath]
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { DEFAULT_PART_CATEGORIES, resolvePartCategoryId } from '../src/utils/categoryFilter.js';
import { classifyGsxDeviceStatus, isAllowedGsxDeviceFamily } from '../src/utils/gsxCatalogImporter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const csvPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(ROOT, 'parts_12_12_26 04_30 PM_data.csv');
const csvBasename = path.basename(csvPath);

const ALLOWED_FAMILIES = ['iphone', 'ipad', 'airpods'];

// Map default category IDs (cat-display, etc.) to Postgres part_categories codes
const CAT_ID_TO_CODE = new Map(DEFAULT_PART_CATEGORIES.map((c) => [c.id, c.code]));

function parseCsvLine(line) {
  const res = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      res.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  res.push(cur);
  return res;
}

function getModelPriorityScore(modelName) {
  const m = String(modelName || '');
  const match = m.match(/iPhone\s+(\d+)/i);
  if (match) return parseInt(match[1], 10) * 10 + (m.includes('Pro Max') ? 4 : m.includes('Pro') ? 3 : m.includes('Plus') ? 2 : 1);
  if (/iPhone Air/i.test(m)) return 175;
  if (/SE \(3rd/i.test(m)) return 135;
  if (/SE \(2nd/i.test(m)) return 115;
  if (/iPad Pro/i.test(m)) return 90;
  if (/iPad Air/i.test(m)) return 80;
  if (/iPad mini/i.test(m)) return 70;
  if (/iPad/i.test(m)) return 60;
  if (/AirPods Max/i.test(m)) return 50;
  if (/AirPods Pro/i.test(m)) return 40;
  if (/AirPods/i.test(m)) return 30;
  return 0;
}

function sqlStr(val) {
  if (val === null || val === undefined) return 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

async function run() {
  if (!fs.existsSync(csvPath)) {
    throw new Error(`CSV file not found: ${csvPath}`);
  }

  console.log(`Streaming ${csvBasename}...`);
  const rl = readline.createInterface({
    input: fs.createReadStream(csvPath, { encoding: 'utf8' }),
    crlfDelay: Infinity
  });

  let headers = null;
  let idxProduct = 0;
  let idxPn = 1;
  let idxSecondary = 2;
  let idxDesc = 3;
  let idxPartType = 4;
  let idxPricingOption = 7;
  let idxPrice = 8;
  let idxSubPart = 10;
  let idxCompGroup = 11;
  let idxSerialized = 12;

  let totalCsvRows = 0;
  let blankRows = 0;
  let excludedNonTargetFamilyRows = 0;
  let excludedObsoleteRows = 0;
  let excludedServiceIntangibleRows = 0;

  const keptDevicesSet = new Set();
  const familyCounts = { iphone: new Set(), ipad: new Set(), airpods: new Set() };
  const partsByPn = new Map();

  for await (const rawLine of rl) {
    if (headers === null) {
      headers = parseCsvLine(rawLine.replace(/^\uFEFF/, '')).map((h) => h.trim());
      idxProduct = headers.indexOf('Product Name');
      idxPn = headers.indexOf('Part Number');
      idxSecondary = headers.indexOf('Secondary Part');
      idxDesc = headers.indexOf('Part Description');
      idxPartType = headers.indexOf('Part Type');
      idxPricingOption = headers.indexOf('Pricing Option');
      idxPrice = headers.indexOf('Price');
      idxSubPart = headers.indexOf('Substitute Part');
      idxCompGroup = headers.indexOf('Component Group');
      idxSerialized = headers.indexOf('Serialized Module');
      continue;
    }

    if (!rawLine || !rawLine.trim()) {
      blankRows++;
      continue;
    }

    totalCsvRows++;
    const cols = parseCsvLine(rawLine);
    const productName = String(cols[idxProduct] || '').trim();
    const partNumber = String(cols[idxPn] || '').trim().toUpperCase();

    if (!partNumber) {
      blankRows++;
      continue;
    }

    // 1. Strict device family filter: ONLY iPhone, iPad, and AirPods
    if (!isAllowedGsxDeviceFamily(productName, ALLOWED_FAMILIES)) {
      excludedNonTargetFamilyRows++;
      continue;
    }

    // 2. Exclude Obsolete (OBS,*), Vintage (VIN,*/~VIN,*), and pre-iPhone 11 legacy models
    const deviceCheck = classifyGsxDeviceStatus(productName);
    if (deviceCheck.excluded) {
      excludedObsoleteRows++;
      continue;
    }

    // 3. Exclude non-physical Service Intangible rows
    const partType = String(cols[idxPartType] || '').trim();
    if (partType === 'Service Intangible') {
      excludedServiceIntangibleRows++;
      continue;
    }

    const secondaryPart = String(cols[idxSecondary] || '').trim().toUpperCase();
    const partDesc = String(cols[idxDesc] || '').trim();
    const pricingOption = String(cols[idxPricingOption] || '').trim();
    const rawPrice = parseFloat(String(cols[idxPrice] || '0').replace(/,/g, '')) || 0;
    const substitutePart = String(cols[idxSubPart] || '').trim().toUpperCase();
    const componentGroup = String(cols[idxCompGroup] || '').trim();
    const serializedModule = String(cols[idxSerialized] || '').trim().toUpperCase() === 'Y';

    keptDevicesSet.add(productName);
    const lowerProd = productName.toLowerCase();
    if (lowerProd.includes('iphone')) familyCounts.iphone.add(partNumber);
    else if (lowerProd.includes('ipad')) familyCounts.ipad.add(partNumber);
    else if (lowerProd.includes('airpod')) familyCounts.airpods.add(partNumber);

    let entry = partsByPn.get(partNumber);
    if (!entry) {
      entry = {
        id: `part-${partNumber.toLowerCase()}`,
        part_number: partNumber,
        description: partDesc || `Apple Part ${partNumber}`,
        iphone_model: productName,
        compatible_models: new Set([productName]),
        category_id: resolvePartCategoryId({ part_number: partNumber, description: partDesc }, DEFAULT_PART_CATEGORIES),
        part_type: partType || 'Other',
        component_group: componentGroup || null,
        serialized_module: serializedModule,
        substitute_part: substitutePart || null,
        secondary_part: secondaryPart || null,
        stocking_price: 0,
        exchange_price: null,
        _fallback_price: 0,
        is_gsx_current: true,
        is_active: true,
        gsx_source: csvBasename
      };
      partsByPn.set(partNumber, entry);
    } else {
      entry.compatible_models.add(productName);
      if (getModelPriorityScore(productName) > getModelPriorityScore(entry.iphone_model)) {
        entry.iphone_model = productName;
      }
      if (!entry.description && partDesc) {
        entry.description = partDesc;
        entry.category_id = resolvePartCategoryId({ part_number: partNumber, description: partDesc }, DEFAULT_PART_CATEGORIES);
      }
      if (serializedModule) entry.serialized_module = true;
      if (!entry.substitute_part && substitutePart) entry.substitute_part = substitutePart;
      if (!entry.secondary_part && secondaryPart) entry.secondary_part = secondaryPart;
      if (!entry.component_group && componentGroup) entry.component_group = componentGroup;
    }

    const optLower = pricingOption.toLowerCase();
    if (optLower.includes('stocking')) {
      if (rawPrice > 0 || entry.stocking_price === 0) {
        entry.stocking_price = rawPrice;
      }
    } else if (optLower.includes('exchange')) {
      if (entry.exchange_price === null || rawPrice > 0) {
        entry.exchange_price = rawPrice;
      }
    } else if (rawPrice > 0 && entry._fallback_price === 0) {
      entry._fallback_price = rawPrice;
    }
  }

  // Finalize lean deduplicated parts array
  const importedParts = Array.from(partsByPn.values())
    .map((item) => {
      const finalStockingPrice =
        item.stocking_price > 0
          ? item.stocking_price
          : item.exchange_price && item.exchange_price > 0
          ? item.exchange_price
          : item._fallback_price;
      // Cap compatible_models to at most 8 models to keep DB & JSON lean
      const models = Array.from(item.compatible_models).sort().slice(0, 8);
      return {
        id: item.id,
        part_number: item.part_number,
        description: item.description,
        iphone_model: item.iphone_model,
        compatible_models: models,
        category_id: item.category_id,
        part_type: item.part_type,
        component_group: item.component_group,
        serialized_module: item.serialized_module,
        substitute_part: item.substitute_part,
        secondary_part: item.secondary_part,
        stocking_price: Number(finalStockingPrice.toFixed(2)),
        exchange_price: item.exchange_price !== null ? Number(item.exchange_price.toFixed(2)) : null,
        is_gsx_current: true,
        is_active: true,
        gsx_source: item.gsx_source
      };
    })
    .sort((a, b) => a.part_number.localeCompare(b.part_number));

  const stats = {
    sourceFile: csvBasename,
    totalCsvRows,
    blankRows,
    excludedNonTargetFamilyRows,
    excludedObsoleteRows,
    excludedServiceIntangibleRows,
    keptDevicesCount: keptDevicesSet.size,
    importedUniquePartsCount: importedParts.length,
    familyUniquePartCounts: {
      iphone: familyCounts.iphone.size,
      ipad: familyCounts.ipad.size,
      airpods: familyCounts.airpods.size
    },
    allowedFamilies: ALLOWED_FAMILIES
  };

  // 1. Write compact minified src/data/gsxPartsCatalog.json
  const gsxCatalogOut = path.join(ROOT, 'src', 'data', 'gsxPartsCatalog.json');
  fs.writeFileSync(
    gsxCatalogOut,
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      stats,
      keptDevices: Array.from(keptDevicesSet).sort(),
      parts: importedParts
    })
  );

  // 2. Merge into compact O(1) src/data/appleStockingPrices.json (preserving existing entries, updating with latest GSX USD prices)
  const pricesPath = path.join(ROOT, 'src', 'data', 'appleStockingPrices.json');
  let existingPrices = {};
  if (fs.existsSync(pricesPath)) {
    try {
      existingPrices = JSON.parse(fs.readFileSync(pricesPath, 'utf8')) || {};
    } catch {
      existingPrices = {};
    }
  }
  const mergedPrices = { ...existingPrices };
  let updatedPriceEntries = 0;
  for (const p of importedParts) {
    if (p.stocking_price > 0) {
      mergedPrices[p.part_number] = p.stocking_price;
      updatedPriceEntries++;
    }
  }
  const sortedPrices = {};
  for (const k of Object.keys(mergedPrices).sort()) {
    sortedPrices[k] = mergedPrices[k];
  }
  fs.writeFileSync(pricesPath, JSON.stringify(sortedPrices));

  // 3. Generate idempotent SQL upsert file for Postgres public.parts
  const backupsDir = path.join(ROOT, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const sqlOutPath = path.join(backupsDir, 'gsx_parts_upsert.sql');
  const sqlLines = [
    '-- Auto-generated idempotent GSX Parts Upsert (iPhone, iPad, AirPods)',
    `-- Source: ${csvBasename} | Parts: ${importedParts.length}`,
    'BEGIN;',
    'CREATE TEMP TABLE _gsx_stage (',
    '  part_number text PRIMARY KEY,',
    '  description text NOT NULL,',
    '  iphone_model text,',
    '  compatible_models jsonb NOT NULL,',
    '  category_code text NOT NULL,',
    '  part_type text,',
    '  component_group text,',
    '  serialized_module boolean,',
    '  substitute_part text,',
    '  secondary_part text,',
    '  stocking_price numeric(10,2),',
    '  exchange_price numeric(10,2),',
    '  gsx_source text',
    ') ON COMMIT DROP;'
  ];

  const CHUNK_SIZE = 250;
  for (let i = 0; i < importedParts.length; i += CHUNK_SIZE) {
    const chunk = importedParts.slice(i, i + CHUNK_SIZE);
    const values = chunk.map((p) => {
      const catCode = CAT_ID_TO_CODE.get(p.category_id) || 'OTHER';
      return `(${sqlStr(p.part_number)},${sqlStr(p.description)},${sqlStr(p.iphone_model)},${sqlStr(JSON.stringify(p.compatible_models))}::jsonb,${sqlStr(catCode)},${sqlStr(p.part_type)},${sqlStr(p.component_group)},${p.serialized_module ? 'true' : 'false'},${sqlStr(p.substitute_part)},${sqlStr(p.secondary_part)},${p.stocking_price},${p.exchange_price === null ? 'NULL' : p.exchange_price},${sqlStr(p.gsx_source)})`;
    });
    sqlLines.push(
      `INSERT INTO _gsx_stage (part_number,description,iphone_model,compatible_models,category_code,part_type,component_group,serialized_module,substitute_part,secondary_part,stocking_price,exchange_price,gsx_source) VALUES\n${values.join(',\n')};`
    );
  }

  sqlLines.push(`
INSERT INTO public.parts (
  part_number,
  category_id,
  description,
  iphone_model,
  stocking_price,
  exchange_price,
  part_type,
  component_group,
  serialized_module,
  substitute_part,
  secondary_part,
  compatible_models,
  is_gsx_current,
  is_active,
  is_deleted,
  gsx_source,
  updated_at
)
SELECT
  s.part_number,
  COALESCE(
    (SELECT c.id FROM public.part_categories c WHERE UPPER(c.code) = UPPER(s.category_code) LIMIT 1),
    (SELECT c.id FROM public.part_categories c WHERE UPPER(c.code) = 'OTHER' LIMIT 1),
    (SELECT c.id FROM public.part_categories c LIMIT 1)
  ),
  s.description,
  s.iphone_model,
  s.stocking_price,
  s.exchange_price,
  s.part_type,
  s.component_group,
  s.serialized_module,
  s.substitute_part,
  s.secondary_part,
  s.compatible_models,
  true,
  true,
  false,
  s.gsx_source,
  now()
FROM _gsx_stage s
ON CONFLICT (part_number) DO UPDATE SET
  description = EXCLUDED.description,
  iphone_model = EXCLUDED.iphone_model,
  stocking_price = CASE WHEN EXCLUDED.stocking_price > 0 THEN EXCLUDED.stocking_price ELSE public.parts.stocking_price END,
  exchange_price = COALESCE(EXCLUDED.exchange_price, public.parts.exchange_price),
  part_type = EXCLUDED.part_type,
  component_group = COALESCE(EXCLUDED.component_group, public.parts.component_group),
  serialized_module = COALESCE(EXCLUDED.serialized_module, public.parts.serialized_module),
  substitute_part = COALESCE(EXCLUDED.substitute_part, public.parts.substitute_part),
  secondary_part = COALESCE(EXCLUDED.secondary_part, public.parts.secondary_part),
  compatible_models = EXCLUDED.compatible_models,
  is_gsx_current = true,
  is_active = true,
  is_deleted = false,
  gsx_source = EXCLUDED.gsx_source,
  updated_at = now();
COMMIT;
ANALYZE public.parts;
`);

  fs.writeFileSync(sqlOutPath, sqlLines.join('\n'));

  const catalogSizeKb = Math.round(fs.statSync(gsxCatalogOut).size / 1024);
  const pricesSizeKb = Math.round(fs.statSync(pricesPath).size / 1024);
  console.log('Import complete!');
  console.log('Stats:', JSON.stringify(stats, null, 2));
  console.log(`Outputs: gsxPartsCatalog.json (${catalogSizeKb} KB), appleStockingPrices.json (${pricesSizeKb} KB, ${Object.keys(sortedPrices).length} total SKUs, ${updatedPriceEntries} updated from CSV), backups/gsx_parts_upsert.sql`);
}

run().catch((err) => {
  console.error('GSX import failed:', err);
  process.exit(1);
});

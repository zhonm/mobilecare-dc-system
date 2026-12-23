import assert from 'node:assert';
import {
  generateCtsSiteToDcPackingListPDF,
  buildNextCtsManifestRef,
  parseCtsManifestRefDate
} from '../utils/pdfGenerator.js';

console.log('Running CTS Packing List Number Option tests...');

// 1. parseCtsManifestRefDate
{
  const parsed = parseCtsManifestRefDate('CTS-ASPLAU-122226');
  assert.ok(parsed instanceof Date && !Number.isNaN(parsed.getTime()), 'Parses standard CTS ref date');
  assert.strictEqual(parsed.getFullYear(), 2026);
  assert.strictEqual(parsed.getMonth(), 11); // December (0-indexed)
  assert.strictEqual(parsed.getDate(), 22);

  const parsedWithSeq = parseCtsManifestRefDate('CTS-ASPLAU-122326-2');
  assert.ok(parsedWithSeq instanceof Date, 'Parses sequenced CTS ref date');
  assert.strictEqual(parsedWithSeq.getFullYear(), 2026);
  assert.strictEqual(parsedWithSeq.getMonth(), 11);
  assert.strictEqual(parsedWithSeq.getDate(), 23);

  assert.strictEqual(parseCtsManifestRefDate('INVALID'), null, 'Returns null for invalid ref');
}

// 2. buildNextCtsManifestRef — new date vs collision vs same-day regeneration
{
  const dec23 = new Date(2026, 11, 23, 11, 40, 0);

  // Original was 12/22/26; generating new number on 12/23/26 yields CTS-ASPLAU-122326
  const ref1 = buildNextCtsManifestRef('ASP LAU', ['CTS-ASPLAU-122226'], dec23);
  assert.strictEqual(ref1, 'CTS-ASPLAU-122326', 'Should generate today date-stamped CTS number');

  // When CTS-ASPLAU-122326 already exists (either same-day batch or explicit regeneration), increments to -2
  const ref2 = buildNextCtsManifestRef('ASP LAU', ['CTS-ASPLAU-122226', 'CTS-ASPLAU-122326'], dec23);
  assert.strictEqual(ref2, 'CTS-ASPLAU-122326-2', 'Should increment sequence to -2 when base ref exists');

  // When -2 also exists, increments to -3
  const ref3 = buildNextCtsManifestRef('ASP LAU', ['CTS-ASPLAU-122326', 'CTS-ASPLAU-122326-2'], dec23);
  assert.strictEqual(ref3, 'CTS-ASPLAU-122326-3', 'Should increment sequence to -3');
}

// 3. PDF Generation — Generate New Number vs Keep Original Number
{
  const sampleItems = [
    {
      part_number: 'TA661-55208',
      cts_model: 'IPHONE 17 PRO MAX,ROW,256GB,BLU',
      cts_part_description: 'Deep Blue, 256GB, iPhone 17 Pro Max, ROW, CI/AR, Taiwan',
      cts_stock_type: 'Converted Stock',
      serial_number: 'MWR30H76Q2',
      cts_repair_id: 'G729851821',
      cts_co_number: 'APL261006104640913',
      cts_ar_number: 'MS002369434',
      cts_received_date: '2026-11-28',
      cts_imported_at: '2026-12-22T09:00:00.000Z',
      cts_manifest_ref: 'CTS-ASPLAU-122226'
    }
  ];

  // Option A: Generate New Number for 12/23/2026
  const newRes = generateCtsSiteToDcPackingListPDF(sampleItems, {
    originSiteName: 'MOBILECARE - LA UNION',
    originSiteCode: 'ASP LAU',
    originSiteAddress: 'Space 316, Level 3, Digiworld, Robinsons Place La Union',
    courier: 'Warehouse Team',
    createdAt: new Date(2026, 11, 23, 11, 40, 0).toISOString(),
    manifestRef: 'CTS-ASPLAU-122326'
  });

  assert.strictEqual(newRes.manifestRef, 'CTS-ASPLAU-122326');
  assert.strictEqual(newRes.fileName, 'CTS_PACKING_LIST_ASPLAU_122326.pdf');
  const newPdfRaw = newRes.doc.output();
  assert.ok(newPdfRaw.includes('CTS-ASPLAU-122326'), 'New-number PDF must contain CTS-ASPLAU-122326');
  assert.ok(newPdfRaw.includes('12/23/2026'), 'New-number PDF must display generated date 12/23/2026');
  assert.ok(!newPdfRaw.includes('CTS-ASPLAU-122226'), 'New-number PDF must NOT contain old CTS-ASPLAU-122226');

  // Option B: Keep Original Number (12/22/2026)
  const keepRes = generateCtsSiteToDcPackingListPDF(sampleItems, {
    originSiteName: 'MOBILECARE - LA UNION',
    originSiteCode: 'ASP LAU',
    originSiteAddress: 'Space 316, Level 3, Digiworld, Robinsons Place La Union',
    courier: 'Warehouse Team',
    createdAt: new Date(2026, 11, 22, 12, 0, 0).toISOString(),
    manifestRef: 'CTS-ASPLAU-122226'
  });

  assert.strictEqual(keepRes.manifestRef, 'CTS-ASPLAU-122226');
  assert.strictEqual(keepRes.fileName, 'CTS_PACKING_LIST_ASPLAU_122226.pdf');
  const keepPdfRaw = keepRes.doc.output();
  assert.ok(keepPdfRaw.includes('CTS-ASPLAU-122226'), 'Keep-original PDF must contain CTS-ASPLAU-122226');
  assert.ok(keepPdfRaw.includes('12/22/2026'), 'Keep-original PDF must display original date 12/22/2026');
}

console.log('All CTS Packing List Number Option tests PASSED!');

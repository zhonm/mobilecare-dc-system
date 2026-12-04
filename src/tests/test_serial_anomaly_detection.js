import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  analyzeSerialAnomaly,
  isSerialAnomaly,
  summarizeSerialAnomalies,
  SERIAL_ANOMALY_CODES
} from '../utils/serialAnomalyDetector.js';
import { validateAppleSerialNumber } from '../utils/partResolver.js';
import { validateFixablyFile } from '../utils/fixablyInventoryEngine.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

async function run() {
  console.log('\n=== Serial Number Integrity & Anomaly Detection Tests ===\n');

  test('Flags Apple shipping box regulatory URL scan as CRITICAL URL_OR_QR_CODE', () => {
    const res = analyzeSerialAnomaly('HTTP://REGULATORYINFO.APPLE.COM/SHIPPINGBOX');
    assert.equal(res.isAnomaly, true);
    assert.equal(res.severity, 'critical');
    assert.equal(res.code, SERIAL_ANOMALY_CODES.URL_OR_QR_CODE);
    assert.equal(res.label, 'Shipping Box / URL Scan');
  });

  test('Flags lowercase https URL and www domains as URL_OR_QR_CODE', () => {
    assert.equal(analyzeSerialAnomaly('https://apple.com/support').code, SERIAL_ANOMALY_CODES.URL_OR_QR_CODE);
    assert.equal(analyzeSerialAnomaly('www.regulatoryinfo.apple.com').code, SERIAL_ANOMALY_CODES.URL_OR_QR_CODE);
  });

  test('Flags placeholder & free-text entries (NOT VISIBLE, FOR DELETE, N//A, N, REPLACE)', () => {
    for (const sn of ['NOT VISIBLE', 'FOR DELETE', 'N//A', 'N', 'REPLACE', 'N/A', 'UNKNOWN']) {
      const res = analyzeSerialAnomaly(sn);
      assert.equal(res.isAnomaly, true, `Expected "${sn}" to be flagged`);
      assert.equal(res.severity, 'critical');
      assert.equal(res.code, SERIAL_ANOMALY_CODES.PLACEHOLDER_TEXT);
    }
  });

  test('Flags corrupted entries with embedded part descriptions/commas', () => {
    const res = analyzeSerialAnomaly('DKH00SVC, DISPLAY, IPHONE X41662NHNJYAZ');
    assert.equal(res.isAnomaly, true);
    assert.equal(res.severity, 'critical');
    assert.equal(res.code, SERIAL_ANOMALY_CODES.CORRUPTED_OR_INVALID_CHARS);
  });

  test('Flags annotated/appended wrong serials (e.g. DN8HKP0392100005KQWRONG)', () => {
    const res = analyzeSerialAnomaly('DN8HKP0392100005KQWRONG');
    assert.equal(res.isAnomaly, true);
    assert.equal(res.severity, 'critical');
    assert.equal(res.code, SERIAL_ANOMALY_CODES.PLACEHOLDER_TEXT);
  });

  test('Flags dummy repeated patterns (M000000001) and numeric-only non-IMEI (20010703)', () => {
    const dummy = analyzeSerialAnomaly('M000000001');
    assert.equal(dummy.isAnomaly, true);
    assert.equal(dummy.code, SERIAL_ANOMALY_CODES.DUMMY_OR_REPEATED_PATTERN);

    const numeric = analyzeSerialAnomaly('20010703');
    assert.equal(numeric.isAnomaly, true);
    assert.equal(numeric.code, SERIAL_ANOMALY_CODES.NUMERIC_ONLY_NON_IMEI);
  });

  test('Accepts valid Apple serial formats (10, 12, 16, 17, 18 chars) and 15-digit IMEIs with zero false positives', () => {
    const validSerials = [
      'MXTH6LY9MX',        // 10-char randomized Apple serial
      'GWKNT6RR26K0',      // 12-char legacy Apple serial
      '356789101234567',   // 15-digit numeric IMEI
      'F8Y544C0WSM6YNDU',  // 16-char Apple part serial
      'F8Y3097B3D2H86CBT', // 17-char Apple part serial
      'G9P4415BP4M1C9FA60' // 18-char Apple part serial
    ];
    for (const sn of validSerials) {
      assert.equal(isSerialAnomaly(sn), false, `Expected valid serial "${sn}" NOT to be flagged`);
    }
  });

  test('Does not flag empty/blank serials (non-serialized parts)', () => {
    assert.equal(isSerialAnomaly(''), false);
    assert.equal(isSerialAnomaly('   '), false);
    assert.equal(isSerialAnomaly(null), false);
  });

  test('summarizeSerialAnomalies groups discrepancies accurately by site and severity', () => {
    const sampleItems = [
      { id: '1', siteCode: 'ILO', partNumber: '661-22374', serialNumber: 'HTTP://REGULATORYINFO.APPLE.COM/SHIPPINGBOX' },
      { id: '2', siteCode: 'ILO', partNumber: '661-21988', serialNumber: 'FOR DELETE' },
      { id: '3', siteCode: 'ILO', partNumber: '661-29370', serialNumber: 'G9P5271P54614YCAY' },
      { id: '4', siteCode: 'MRK', partNumber: '661-44956', serialNumber: '20010703' }
    ];
    const summary = summarizeSerialAnomalies(sampleItems);
    assert.equal(summary.totalFlagged, 3);
    assert.equal(summary.criticalCount, 2);
    assert.equal(summary.warningCount, 1);
    assert.equal(summary.affectedSitesCount, 2);
    assert.equal(summary.bySite.ILO.count, 2);
    assert.equal(summary.bySite.MRK.count, 1);
  });

  test('validateAppleSerialNumber blocks Shipping Box QR URLs at DC Scan-In with clear message', () => {
    const res = validateAppleSerialNumber('HTTP://REGULATORYINFO.APPLE.COM/SHIPPINGBOX', '661-22374', []);
    assert.equal(res.isValid, false);
    assert.match(res.error, /Shipping Box QR URL Detected/i);
  });

  // Validate against real Fixably CSV if present in workspace
  if (fs.existsSync('Custom reports - Inventory Value.csv')) {
    const csvText = fs.readFileSync('Custom reports - Inventory Value.csv', 'utf8');
    const validation = await validateFixablyFile(csvText, 'site_stock');
    test('validateFixablyFile detects serialAnomalyCount on real Custom reports - Inventory Value.csv', () => {
      assert.equal(validation.valid, true);
      assert.equal(validation.validationDetails.serialAnomalyCount, 10, `Expected 10 anomalies, got ${validation.validationDetails.serialAnomalyCount}`);
      assert.ok(
        validation.validationDetails.warnings.some(w => /unusual\/invalid serial/i.test(w)),
        'Expected warning about unusual/invalid serial numbers in validationDetails.warnings'
      );
    });
  }

  console.log(`\nAll ${passed} tests passed!\n`);
}

run();

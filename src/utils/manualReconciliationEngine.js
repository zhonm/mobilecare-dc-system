/**
 * Manual Entry Attribution, Reconciliation & Branch Compliance Engine
 *
 * Cross-checks manually recorded branch stock-in and part-used transactions against:
 *  1. Daily DC "Custom reports - Inventory Value.csv" uploads
 *  2. Daily DC "Custom reports - GSX KBB  KGBs Used.csv" uploads
 *
 * Preserves the original named user (e.g. "Janna") across daily imports even though
 * Fixably / GSX reports do not include individual branch recorder usernames, and scores
 * which branches and users are consistently updating their inventory vs. skipping updates.
 */

export const VERIFICATION_STATUS = {
  VERIFIED_MATCH: 'verified_match',
  MISMATCH: 'mismatch',
  NOT_IN_REPORT: 'not_in_report',
  PENDING: 'pending_verification',
  IMPORT_ONLY: 'import_only',
  UNRECORDED_BY_BRANCH: 'unrecorded_by_branch'
};

export function isGenericSystemActor(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return true;
  return (
    s === 'warehouse staff' ||
    s === 'warehouse staff (import)' ||
    s === 'branch staff' ||
    s === 'branch specialist' ||
    s === 'system' ||
    s === 'unknown' ||
    s.startsWith('gsx kgb import') ||
    s.startsWith('fixably') ||
    s.includes('auto import') ||
    s.includes('daily import')
  );
}

/**
 * Normalizes Fixably Stock Names ("NES_MSPI-Owned", "VER_MSPI-Owned"),
 * GSX Location Names ("MOBILECARE - APP MAGNOLIA", "MOBILECARE - NORTHEAST SQUARE"),
 * and system site codes ("ASP NES", "ASP VN", "APP BHS") into a canonical short branch key.
 */
export function normalizeBranchKey(raw = '', sites = []) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';

  // Direct alias map matching Mobile Care's Fixably & GSX naming conventions
  const aliasRules = [
    { key: 'NES', tests: ['NES', 'NORTHEAST SQUARE', 'NORTH EAST'] },
    { key: 'VN', tests: ['VER', 'ASP VN', 'VERTIS NORTH', 'VERTIS'] },
    { key: 'GL5', tests: ['GL5', 'GLORIETTA'] },
    { key: 'BHS', tests: ['BHS', 'BONIFACIO HIGH', 'BGC'] },
    { key: 'FES', tests: ['FES', 'FESTIVAL MALL', 'ALABANG'] },
    { key: 'MEG', tests: ['MEG', 'MEGAMALL'] },
    { key: 'POD', tests: ['POD', 'PODIUM'] },
    { key: 'TRI', tests: ['TRI', 'TRINOMA'] },
    { key: 'RM', tests: ['APP RM', 'RM_', 'ROBINSONS MAGNOLIA', 'MAGNOLIA'] },
    { key: 'GB3', tests: ['GB3', 'GREENBELT'] },
    { key: 'AUR', tests: ['AUR', 'AURA'] },
    { key: 'ILO', tests: ['ILO', 'ILOILO', 'FESTIVE WALK'] },
    { key: 'CEB', tests: ['CEB', 'CEBU', 'GALLERIA CEBU', 'AYALA CEBU'] },
    { key: 'BAC', tests: ['BAC', 'BACOLOD'] },
    { key: 'DVO', tests: ['DVO', 'DAVAO', 'ABREEZA'] },
    { key: 'CDO', tests: ['CDO', 'CAGAYAN'] },
    { key: 'NPM', tests: ['NPM', 'NORTH EDSA'] },
    { key: 'DC', tests: ['DC-MDC', 'SITE-DC', 'DISTRIBUTION CENTER', 'DC_MSPI'] }
  ];

  // Try exact site match first if sites list is provided
  if (Array.isArray(sites) && sites.length > 0) {
    const matchedSite = sites.find((st) => {
      const id = String(st?.id || '').trim().toUpperCase();
      const code = String(st?.code || '').trim().toUpperCase();
      const name = String(st?.name || '').trim().toUpperCase();
      return s === id || s === code || s === name;
    });
    if (matchedSite?.code) {
      const stripped = String(matchedSite.code).trim().toUpperCase().replace(/^(ASP|APP)\s+/, '');
      if (stripped === 'VER') return 'VN';
      return stripped;
    }
  }

  // Prefix token before underscore/dash (e.g. "NES_MSPI-Owned" -> "NES", "VER_Repair" -> "VER")
  const prefix = s.split(/[_\-\s]+/)[0];
  if (prefix === 'VER') return 'VN';

  for (const rule of aliasRules) {
    if (rule.tests.some((t) => s === t || prefix === t || s.includes(t))) {
      return rule.key;
    }
  }

  return s.replace(/^(ASP|APP)\s+/, '').split(/[_\s]+/)[0];
}

export function getVerificationBadgeMeta(status, recorderName = '') {
  const cleanRecorder = !isGenericSystemActor(recorderName) ? String(recorderName).trim() : '';
  const byLabel = cleanRecorder ? `Manual by ${cleanRecorder}` : 'Manual Entry';

  switch (status) {
    case VERIFICATION_STATUS.VERIFIED_MATCH:
      return {
        label: `${byLabel} • Verified ✓`,
        shortLabel: 'Verified ✓',
        bg: '#dcfce7',
        color: '#166534',
        border: '#86efac'
      };
    case VERIFICATION_STATUS.MISMATCH:
      return {
        label: `${byLabel} • Mismatch ⚠`,
        shortLabel: 'Mismatch ⚠',
        bg: '#fef2f2',
        color: '#b91c1c',
        border: '#fca5a5'
      };
    case VERIFICATION_STATUS.NOT_IN_REPORT:
      return {
        label: `${byLabel} • Not in Report`,
        shortLabel: 'Not in Report',
        bg: '#fff7ed',
        color: '#c2410c',
        border: '#fdba74'
      };
    case VERIFICATION_STATUS.PENDING:
      return {
        label: `${byLabel} • Pending Check`,
        shortLabel: 'Pending Check',
        bg: '#eff6ff',
        color: '#1d4ed8',
        border: '#bfdbfe'
      };
    case VERIFICATION_STATUS.UNRECORDED_BY_BRANCH:
      return {
        label: 'KGB Import Only • Not Logged',
        shortLabel: 'Not Logged',
        bg: '#fef3c7',
        color: '#92400e',
        border: '#fcd34d'
      };
    case VERIFICATION_STATUS.IMPORT_ONLY:
    default:
      return {
        label: 'Inventory Import Only',
        shortLabel: 'Import Only',
        bg: '#f1f5f9',
        color: '#475569',
        border: '#cbd5e1'
      };
  }
}

/**
 * Reconciles manually recorded branch stock units against a newly imported
 * Fixably Inventory Value dataset ("Custom reports - Inventory Value.csv").
 *
 * Returns a lookup map keyed by uppercase serial number containing:
 *  { status, verifiedAt, diff, matchedItem, recorderName }
 * plus summary counters for UI banners & audit logs.
 */
export function reconcileManualStockAgainstInventoryValue({
  existingUnits = [],
  incomingFixablyItems = [],
  sites = [],
  nowIso = new Date().toISOString()
}) {
  const incomingBySerial = new Map();
  const incomingByBranchPn = new Map();

  (Array.isArray(incomingFixablyItems) ? incomingFixablyItems : []).forEach((it) => {
    const sn = String(it?.serialNumber || it?.serial_number || it?.partSerial || '').trim().toUpperCase();
    const pn = String(it?.partNumber || it?.part_number || '').trim().toUpperCase();
    const branchKey = normalizeBranchKey(
      it?.siteCode || it?.site_code || it?.originalStockName || it?.stockName || it?.stock_name || '',
      sites
    );
    const normalizedRow = {
      serialNumber: sn,
      partNumber: pn,
      branchKey,
      stockName: it?.originalStockName || it?.stockName || it?.stock_name || '',
      stockType: it?.stockType || it?.rawStockType || it?.stock_type || '',
      partValue: Number(it?.partValue || it?.stocking_price || 0) || 0,
      lastReceivedDate: it?.lastReceivedDate || it?.dateReceived || ''
    };

    if (sn && sn !== 'N/A' && !sn.startsWith('FIX-') && !sn.startsWith('NOSERIAL')) {
      incomingBySerial.set(sn, normalizedRow);
    }
    if (branchKey && pn) {
      const bpKey = `${branchKey}::${pn}`;
      incomingByBranchPn.set(bpKey, (incomingByBranchPn.get(bpKey) || 0) + (Number(it?.quantity) || 1));
    }
  });

  const verificationBySerial = new Map();
  const summary = {
    totalManualChecked: 0,
    verifiedMatch: 0,
    mismatch: 0,
    notInReport: 0,
    details: []
  };

  (Array.isArray(existingUnits) ? existingUnits : []).forEach((u) => {
    if (!u || u.is_deleted) return;
    const statusNorm = String(u.status || '').toLowerCase();
    if (statusNorm === 'used' || statusNorm === 'deleted' || statusNorm === 'outtake') return;

    const recorderName = u.recorded_by_name || u.received_by || '';
    const isManualBranch = Boolean(
      (u.is_manual_pmg_record || u.source === 'manual_pmg_record' || u.source === 'scan_in' || u.manual_entry_type === 'stock_in' || u.manual_entry_type === 's2s_receive') &&
      !isGenericSystemActor(recorderName)
    );
    if (!isManualBranch) return;

    const uBranchKey = normalizeBranchKey(u.site_code || u.stock_name || u.current_site_id || '', sites);
    if (!uBranchKey || uBranchKey === 'DC') return;

    const sn = String(u.serial_number || '').trim().toUpperCase();
    const pn = String(u.part_number || '').trim().toUpperCase();
    if (!sn) return;

    summary.totalManualChecked += 1;

    const matched = incomingBySerial.get(sn);
    let verificationStatus;
    const diffs = [];

    if (matched) {
      if (pn && matched.partNumber && pn !== matched.partNumber) {
        diffs.push(`Part # mismatch: recorded ${pn}, Inventory Value shows ${matched.partNumber}`);
      }
      if (uBranchKey && matched.branchKey && uBranchKey !== matched.branchKey) {
        diffs.push(`Branch mismatch: recorded at ${uBranchKey}, Inventory Value shows ${matched.branchKey}`);
      }
      if (diffs.length === 0) {
        verificationStatus = VERIFICATION_STATUS.VERIFIED_MATCH;
        summary.verifiedMatch += 1;
      } else {
        verificationStatus = VERIFICATION_STATUS.MISMATCH;
        summary.mismatch += 1;
      }
    } else if (u.is_unserialized || sn.startsWith('FIX-') || sn.startsWith('NOSERIAL')) {
      const bpKey = `${uBranchKey}::${pn}`;
      if ((incomingByBranchPn.get(bpKey) || 0) > 0) {
        verificationStatus = VERIFICATION_STATUS.VERIFIED_MATCH;
        summary.verifiedMatch += 1;
      } else {
        verificationStatus = VERIFICATION_STATUS.NOT_IN_REPORT;
        diffs.push(`Unserialized part ${pn} not found under ${uBranchKey} in latest Inventory Value report`);
        summary.notInReport += 1;
      }
    } else {
      verificationStatus = VERIFICATION_STATUS.NOT_IN_REPORT;
      diffs.push(`Serial ${sn} recorded by ${recorderName} at ${uBranchKey} was not found in latest Inventory Value report`);
      summary.notInReport += 1;
    }

    const result = {
      serialNumber: sn,
      partNumber: pn,
      branchKey: uBranchKey,
      recorderName,
      status: verificationStatus,
      diff: diffs.length > 0 ? diffs.join('; ') : null,
      verifiedAt: nowIso,
      matchedStockName: matched?.stockName || null
    };
    verificationBySerial.set(sn, result);
    summary.details.push(result);
  });

  return { verificationBySerial, summary };
}

/**
 * Reconciles manually recorded branch part-used transactions against a newly uploaded
 * KGB Used report ("Custom reports - GSX KBB  KGBs Used.csv").
 */
export function reconcileManualUsageAgainstKgbUsed({
  existingUnit = null,
  existingUsageRecord = null,
  kgbItem = null,
  resolvedSiteCode = '',
  sites = [],
  nowIso = new Date().toISOString()
}) {
  const recorderName =
    existingUsageRecord?.recorded_by_name ||
    existingUsageRecord?.used_by_name ||
    existingUsageRecord?.used_by ||
    existingUnit?.recorded_by_name ||
    existingUnit?.used_by_name ||
    '';

  const hasManualUser = Boolean(
    (existingUsageRecord?.is_manual_pmg_record || existingUnit?.is_manual_pmg_record || !isGenericSystemActor(recorderName)) &&
    !isGenericSystemActor(recorderName)
  );

  if (!hasManualUser) {
    return {
      isManual: false,
      recorderName: null,
      kgb_verification_status: VERIFICATION_STATUS.UNRECORDED_BY_BRANCH,
      kgb_verification_diff: 'Consumed in GSX KGB Used report without a prior manual branch log',
      kgb_verified_at: nowIso
    };
  }

  if (!kgbItem) {
    return {
      isManual: true,
      recorderName,
      kgb_verification_status: VERIFICATION_STATUS.NOT_IN_REPORT,
      kgb_verification_diff: 'Manually recorded by branch, not yet present in uploaded KGB Used report',
      kgb_verified_at: nowIso
    };
  }

  const diffs = [];
  const recPn = String(existingUsageRecord?.part_number || existingUnit?.part_number || '').trim().toUpperCase();
  const kgbPn = String(kgbItem.productCode || '').trim().toUpperCase();
  if (recPn && kgbPn && recPn !== kgbPn) {
    diffs.push(`Part # mismatch: recorded ${recPn}, KGB Used shows ${kgbPn}`);
  }

  const recBranch = normalizeBranchKey(existingUsageRecord?.site_code || existingUnit?.site_code || '', sites);
  const kgbBranch = normalizeBranchKey(resolvedSiteCode || kgbItem.rawLocation || '', sites);
  if (recBranch && kgbBranch && recBranch !== kgbBranch) {
    diffs.push(`Branch mismatch: recorded at ${recBranch}, KGB Used shows ${kgbBranch}`);
  }

  const recOrder = String(existingUsageRecord?.work_order_number || existingUnit?.work_order_number || '').trim().toUpperCase();
  const kgbOrder = String(kgbItem.orderId || '').trim().toUpperCase();
  const kgbRepair = String(kgbItem.gsxRepairNumber || '').trim().toUpperCase();
  if (recOrder && (kgbOrder || kgbRepair)) {
    const orderMatches =
      (kgbOrder && (recOrder === kgbOrder || recOrder.includes(kgbOrder) || kgbOrder.includes(recOrder))) ||
      (kgbRepair && (recOrder === kgbRepair || recOrder.includes(kgbRepair) || kgbRepair.includes(recOrder)));
    if (!orderMatches) {
      diffs.push(`Order # mismatch: recorded "${recOrder}", KGB Used shows Order ${kgbOrder || '—'} / Repair ${kgbRepair || '—'}`);
    }
  }

  return {
    isManual: true,
    recorderName,
    kgb_verification_status: diffs.length === 0 ? VERIFICATION_STATUS.VERIFIED_MATCH : VERIFICATION_STATUS.MISMATCH,
    kgb_verification_diff: diffs.length > 0 ? diffs.join('; ') : null,
    kgb_verified_at: nowIso
  };
}

/**
 * Computes per-branch and per-user compliance metrics across BOTH Inventory Value stock-in
 * and KGB Used repair consumption so DC/Superadmin can immediately see which users & branches
 * are properly updating their stock records and which are falling behind.
 */
export function computeBranchComplianceScorecard({
  inventoryUnits = [],
  repairUsageRecords = [],
  sites = [],
  usersList = []
}) {
  const retailSites = (Array.isArray(sites) ? sites : []).filter((s) => {
    const code = String(s?.code || '').trim().toUpperCase();
    return code && !s?.is_dc && code !== 'DC' && code !== 'DC-MDC' && s?.id !== 'site-dc';
  });

  const branchMap = new Map();
  const ensureBranch = (rawSite, fallbackName = '') => {
    const key = normalizeBranchKey(rawSite, sites);
    if (!key || key === 'DC') return null;
    if (!branchMap.has(key)) {
      const matchedSite = retailSites.find((s) => normalizeBranchKey(s.code, sites) === key);
      branchMap.set(key, {
        branchKey: key,
        siteCode: matchedSite?.code || rawSite || key,
        siteName: matchedSite?.name || fallbackName || key,
        manualStockTotal: 0,
        manualStockVerified: 0,
        manualStockMismatch: 0,
        manualStockPending: 0,
        importOnlyStockCount: 0,
        manualUsageTotal: 0,
        manualUsageVerified: 0,
        manualUsageMismatch: 0,
        manualUsagePending: 0,
        unrecordedKgbCount: 0,
        activeRecorders: new Set(),
        lastManualActivityAt: ''
      });
    }
    return branchMap.get(key);
  };

  // Seed all retail sites so silent/non-updating branches still appear on the scorecard!
  retailSites.forEach((s) => ensureBranch(s.code, s.name));

  const userMap = new Map();
  const ensureUser = (name, branchKey, roleLabel = 'PMG') => {
    const clean = String(name || '').trim();
    if (!clean || isGenericSystemActor(clean)) return null;
    const key = clean.toLowerCase();
    if (!userMap.has(key)) {
      userMap.set(key, {
        userName: clean,
        branchKey: branchKey || '—',
        role: roleLabel,
        manualStockCount: 0,
        stockVerifiedCount: 0,
        stockMismatchCount: 0,
        stockPendingCount: 0,
        manualUsageCount: 0,
        usageVerifiedCount: 0,
        usageMismatchCount: 0,
        usagePendingCount: 0,
        lastActivityAt: ''
      });
    }
    const row = userMap.get(key);
    if (row.branchKey === '—' && branchKey) row.branchKey = branchKey;
    return row;
  };

  // Seed active PMG & Site Supervisor users so DC can see who has ZERO recorded activity
  (Array.isArray(usersList) ? usersList : []).forEach((usr) => {
    if (!usr || usr.isActive === false) return;
    const r = String(usr.role || '').toLowerCase();
    if (r !== 'parts_management' && r !== 'site_supervisor') return;
    const bKey = normalizeBranchKey(usr.siteCode || usr.site_code || usr.siteId || usr.site_id || '', sites);
    ensureUser(usr.fullName || usr.name || usr.email, bKey, r === 'site_supervisor' ? 'Site Supervisor' : 'PMG');
  });

  const verificationEvents = [];

  // 1. Scan Branch Stock-In records from inventoryUnits
  const seenStockSerials = new Set();
  (Array.isArray(inventoryUnits) ? inventoryUnits : []).forEach((u) => {
    if (!u || u.is_deleted) return;
    const st = String(u.status || '').toLowerCase();
    if (st !== 'in_stock') return;

    const branch = ensureBranch(u.site_code || u.stock_name || u.current_site_id || '', u.site_name);
    if (!branch) return;

    const sn = String(u.serial_number || '').trim().toUpperCase();
    if (sn && seenStockSerials.has(sn)) return;
    if (sn) seenStockSerials.add(sn);

    const recorderName = u.recorded_by_name || u.received_by || '';
    const isManual = Boolean(
      (u.is_manual_pmg_record || u.source === 'manual_pmg_record' || u.source === 'scan_in' || u.manual_entry_type === 'stock_in' || u.manual_entry_type === 's2s_receive') &&
      !isGenericSystemActor(recorderName)
    );

    const vStatus = isManual
      ? (u.inv_value_verification_status || VERIFICATION_STATUS.PENDING)
      : VERIFICATION_STATUS.IMPORT_ONLY;

    if (isManual) {
      branch.manualStockTotal += 1;
      branch.activeRecorders.add(recorderName);
      const ts = u.recorded_at || u.received_at || u.updated_at || '';
      if (ts && ts > branch.lastManualActivityAt) branch.lastManualActivityAt = ts;

      if (vStatus === VERIFICATION_STATUS.VERIFIED_MATCH) branch.manualStockVerified += 1;
      else if (vStatus === VERIFICATION_STATUS.MISMATCH) branch.manualStockMismatch += 1;
      else branch.manualStockPending += 1;

      const uEntry = ensureUser(recorderName, branch.branchKey);
      if (uEntry) {
        uEntry.manualStockCount += 1;
        if (vStatus === VERIFICATION_STATUS.VERIFIED_MATCH) uEntry.stockVerifiedCount += 1;
        else if (vStatus === VERIFICATION_STATUS.MISMATCH) uEntry.stockMismatchCount += 1;
        else uEntry.stockPendingCount += 1;
        if (ts && ts > uEntry.lastActivityAt) uEntry.lastActivityAt = ts;
      }

      verificationEvents.push({
        id: `stk-${u.id || sn}`,
        category: 'stock_in',
        categoryLabel: 'Stock Arrival (Inventory Value)',
        siteCode: branch.siteCode,
        branchKey: branch.branchKey,
        partNumber: u.part_number || '—',
        description: u.description || '—',
        serialNumber: sn || '—',
        orderNumber: u.s2s_transfer_ref || u.transfer_slip_number || '—',
        recordedBy: recorderName,
        isManual: true,
        status: vStatus,
        diff: u.inv_value_verification_diff || null,
        timestamp: ts
      });
    } else {
      branch.importOnlyStockCount += 1;
    }
  });

  // 2. Scan Repair Consumption / KGB Used records
  const seenUsageSerials = new Set();
  const allUsageSources = Array.isArray(repairUsageRecords) && repairUsageRecords.length > 0
    ? repairUsageRecords
    : (Array.isArray(inventoryUnits) ? inventoryUnits.filter((u) => String(u?.status || '').toLowerCase() === 'used') : []);

  allUsageSources.forEach((rec) => {
    if (!rec) return;
    const sn = String(rec.serial_number || rec.product_kgb || '').trim().toUpperCase();
    if (sn && seenUsageSerials.has(sn)) return;
    if (sn) seenUsageSerials.add(sn);

    const branch = ensureBranch(rec.site_code || rec.raw_site_name || rec.site_name || rec.site_id || '', rec.site_name);
    if (!branch) return;

    const recorderName = rec.recorded_by_name || rec.used_by_name || rec.used_by || '';
    const isManual = Boolean(
      (rec.is_manual_pmg_record || rec.source === 'manual_pmg_record') &&
      !isGenericSystemActor(recorderName)
    );

    const vStatus = isManual
      ? (rec.kgb_verification_status || VERIFICATION_STATUS.PENDING)
      : (rec.kgb_verification_status || VERIFICATION_STATUS.UNRECORDED_BY_BRANCH);

    const ts = rec.used_at || rec.date_used || rec.updated_at || '';

    if (isManual) {
      branch.manualUsageTotal += 1;
      branch.activeRecorders.add(recorderName);
      if (ts && ts > branch.lastManualActivityAt) branch.lastManualActivityAt = ts;

      if (vStatus === VERIFICATION_STATUS.VERIFIED_MATCH) branch.manualUsageVerified += 1;
      else if (vStatus === VERIFICATION_STATUS.MISMATCH) branch.manualUsageMismatch += 1;
      else branch.manualUsagePending += 1;

      const uEntry = ensureUser(recorderName, branch.branchKey);
      if (uEntry) {
        uEntry.manualUsageCount += 1;
        if (vStatus === VERIFICATION_STATUS.VERIFIED_MATCH) uEntry.usageVerifiedCount += 1;
        else if (vStatus === VERIFICATION_STATUS.MISMATCH) uEntry.usageMismatchCount += 1;
        else uEntry.usagePendingCount += 1;
        if (ts && ts > uEntry.lastActivityAt) uEntry.lastActivityAt = ts;
      }
    } else {
      branch.unrecordedKgbCount += 1;
    }

    verificationEvents.push({
      id: `use-${rec.id || sn}`,
      category: 'part_used',
      categoryLabel: 'Part Used (KGB Used)',
      siteCode: branch.siteCode,
      branchKey: branch.branchKey,
      partNumber: rec.part_number || rec.raw_part_number || '—',
      description: rec.description || rec.raw_part_description || '—',
      serialNumber: sn || '—',
      orderNumber: rec.work_order_number || rec.repair_number || '—',
      recordedBy: isManual ? recorderName : 'Not Logged (KGB Import Only)',
      isManual,
      status: vStatus,
      diff: rec.kgb_verification_diff || null,
      timestamp: ts
    });
  });

  // Compute branch compliance scores
  const branchRows = Array.from(branchMap.values())
    .map((b) => {
      const totalUsageMovements = b.manualUsageTotal + b.unrecordedKgbCount;
      const usageCompliancePct = totalUsageMovements > 0
        ? Math.round((b.manualUsageTotal / totalUsageMovements) * 100)
        : (b.manualStockTotal > 0 ? 100 : 0);

      const verifiedCount = b.manualStockVerified + b.manualUsageVerified;
      const checkedManualCount = b.manualStockVerified + b.manualStockMismatch + b.manualUsageVerified + b.manualUsageMismatch;
      const accuracyPct = checkedManualCount > 0 ? Math.round((verifiedCount / checkedManualCount) * 100) : null;

      const hasAnyActivity = b.manualStockTotal > 0 || b.manualUsageTotal > 0;
      const tier = !hasAnyActivity && (b.unrecordedKgbCount > 0 || b.importOnlyStockCount > 0)
        ? 'not_updating'
        : usageCompliancePct >= 80 && (accuracyPct === null || accuracyPct >= 85)
          ? 'compliant'
          : usageCompliancePct >= 40
            ? 'needs_attention'
            : 'not_updating';

      return {
        ...b,
        activeRecorders: Array.from(b.activeRecorders),
        complianceScore: usageCompliancePct,
        accuracyScore: accuracyPct,
        tier
      };
    })
    .sort((a, b) => a.complianceScore - b.complianceScore || b.unrecordedKgbCount - a.unrecordedKgbCount);

  const userRows = Array.from(userMap.values())
    .map((u) => {
      const totalManual = u.manualStockCount + u.manualUsageCount;
      const verified = u.stockVerifiedCount + u.usageVerifiedCount;
      const mismatches = u.stockMismatchCount + u.usageMismatchCount;
      const checked = verified + mismatches;
      const accuracyRate = checked > 0 ? Math.round((verified / checked) * 100) : null;
      const status = totalManual === 0
        ? 'Not Updating'
        : mismatches > 0
          ? 'Active (Has Mismatches)'
          : 'Active & Accurate';
      return { ...u, totalManual, verified, mismatches, accuracyRate, status };
    })
    .sort((a, b) => b.totalManual - a.totalManual || a.userName.localeCompare(b.userName));

  verificationEvents.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

  return { branchRows, userRows, verificationEvents };
}

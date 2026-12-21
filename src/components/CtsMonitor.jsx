import { useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Download,
  Edit3,
  Eye,
  FileSpreadsheet,
  Lock,
  Package,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Truck,
  X
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { resolveSite } from '../utils/appContextHelpers';
import { resolveItemStockingPrice, DECLARED_VALUE_EXCHANGE_RATE } from '../utils/shipmentHelpers';
import { CTS_STOCK_TYPES, downloadCtsTemplateXLSX, exportCtsStockXLSX } from '../utils/ctsSpreadsheetEngine';
import {
  getCtsAccessPolicy,
  getCtsLifecycleStage,
  getCtsOriginSiteCode,
  isCentralDcSiteRef,
  isCtsUnit
} from '../utils/ctsPermissions';

const STAGE_META = {
  branch_stock: {
    label: 'Branch Stock',
    color: '#0369a1',
    bg: '#e0f2fe',
    border: '#bae6fd'
  },
  on_hold_transit: {
    label: 'On Hold / In Transit to DC',
    color: '#b45309',
    bg: '#fef3c7',
    border: '#fde68a'
  },
  dc_received: {
    label: 'Received at DC',
    color: '#047857',
    bg: '#d1fae5',
    border: '#a7f3d0'
  }
};

function formatStatusLabel(status) {
  const s = String(status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const labels = {
    in_stock: 'In Stock',
    on_hold: 'On Hold (CTS)',
    packed: 'Packed for DC',
    shipped: 'Shipped to DC',
    in_transit: 'In Transit to DC',
    received_confirmed: 'Received at DC',
    delivered: 'Delivered to DC',
    allocated: 'Allocated',
    used: 'Used'
  };
  return labels[s] || (s ? s.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) : 'Recorded');
}

export default function CtsMonitor() {
  const {
    inventoryUnits = [],
    shipments = [],
    sites = [],
    parts = [],
    currentUser,
    updateUnitDetails,
    submitCtsUnitToDc,
    autoRefreshData,
    isAutoRefreshing,
    showToast
  } = useApp();

  const [scopeFilter, setScopeFilter] = useState('all'); // all | my_site | dc_locked | other_sites
  const [siteFilter, setSiteFilter] = useState('all');
  const [stageFilter, setStageFilter] = useState('all');
  const [stockTypeFilter, setStockTypeFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRecord, setSelectedRecord] = useState(null); // { row, mode: 'view' | 'edit' }
  const [isSaving, setIsSaving] = useState(false);
  const [isDownloadingTemplate, setIsDownloadingTemplate] = useState(false);
  const [submittingSerial, setSubmittingSerial] = useState(null);
  const [editForm, setEditForm] = useState({});

  const role = String(currentUser?.role || '').trim().toLowerCase();
  const isDcOrAdmin = role === 'superadmin' || role === 'admin' || Boolean(currentUser?.isSuperAdmin);
  const userSite = useMemo(
    () =>
      resolveSite(
        currentUser?.siteId || currentUser?.site_id || currentUser?.siteCode,
        sites,
        currentUser?.siteCode || currentUser?.site_code || currentUser?.siteName
      ),
    [currentUser, sites]
  );

  // Cross-reference active outbound manifests (draft / pending_pickup / shipped / in_transit) by serial
  // so packed or ready-for-pickup CTS units immediately reflect their DC dispatch lock & destination site
  const activeOutboundBySerial = useMemo(() => {
    const map = new Map();
    const activeStatuses = new Set([
      'draft',
      'packing',
      'in_progress',
      'pending_pickup',
      'ready_for_pickup',
      'ready_for_dispatch',
      'saved',
      'shipped',
      'in_transit'
    ]);
    (shipments || []).forEach((sh) => {
      if (!sh || !Array.isArray(sh.items)) return;
      const st = String(sh.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
      if (!activeStatuses.has(st)) return;
      const shTime = new Date(sh.updated_at || sh.created_at || sh.shipment_date || 0).getTime() || 0;
      sh.items.forEach((it) => {
        const s = String(it?.serial_number || it?.serialNumber || it?.serial || '').trim().toUpperCase();
        if (!s || s === 'N/A' || s === 'NA') return;
        const prev = map.get(s);
        if (!prev || shTime >= prev.shTime) {
          map.set(s, { shipment: sh, status: st, shTime });
        }
      });
    });
    return map;
  }, [shipments]);

  // Enrich every CTS unit across ALL sites with ownership policy & lifecycle stage
  const allCtsRows = useMemo(() => {
    const seen = new Set();
    const list = [];
    for (let idx = 0; idx < (inventoryUnits || []).length; idx++) {
      const u = inventoryUnits[idx];
      if (!isCtsUnit(u)) continue;
      const serialRaw = String(u.serial_number || '').trim().toUpperCase();
      const isNonSerialized = !serialRaw || serialRaw === 'N/A' || serialRaw === 'NA' || serialRaw === '—';
      const key = isNonSerialized
        ? String(u.id || `NA::${u.part_number || u.partNumber || ''}::${u.cts_repair_id || ''}::${u.cts_origin_site || ''}::${idx}`).trim().toUpperCase()
        : serialRaw;
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const outboundMatch = !isNonSerialized ? activeOutboundBySerial.get(serialRaw) : null;
      const effectiveUnit = outboundMatch
        ? {
            ...u,
            status: (outboundMatch.status === 'shipped' || outboundMatch.status === 'in_transit') ? outboundMatch.status : 'packed',
            current_site_id: outboundMatch.shipment.site_id || u.current_site_id,
            site_code: outboundMatch.shipment.site_code || u.site_code
          }
        : u;

      const policy = getCtsAccessPolicy(effectiveUnit, currentUser, sites);
      const stage = getCtsLifecycleStage(effectiveUnit, sites);
      const originCode = getCtsOriginSiteCode(effectiveUnit, sites);
      const currentSiteRef = effectiveUnit.current_site_id || effectiveUnit.site_id || effectiveUnit.site_code || '';
      const currentSiteObj = currentSiteRef ? resolveSite(currentSiteRef, sites) : null;
      const statusNorm = String(effectiveUnit.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
      const currentSiteCode =
        statusNorm === 'on_hold'
          ? 'Pending DC'
          : isCentralDcSiteRef(currentSiteRef, sites)
            ? 'DC-MDC'
            : currentSiteObj?.code || String(effectiveUnit.site_code || originCode || '—').toUpperCase();

      const outboundStatusLabel = outboundMatch
        ? (outboundMatch.status === 'pending_pickup' || outboundMatch.status === 'ready_for_pickup' || outboundMatch.status === 'ready_for_dispatch')
          ? 'Ready for Pickup'
          : (outboundMatch.status === 'shipped' || outboundMatch.status === 'in_transit')
            ? 'In Transit'
            : 'Packed (Draft)'
        : null;

      const usdPrice = resolveItemStockingPrice(u, parts);

      list.push({
        unit: effectiveUnit,
        key,
        serial_number: u.serial_number || '—',
        part_number: u.part_number || u.partNumber || '—',
        description: u.cts_part_description || u.description || u.part_description || '—',
        usd_price: usdPrice,
        php_price: usdPrice * DECLARED_VALUE_EXCHANGE_RATE,
        cts_model: u.cts_model || '',
        cts_origin_site: originCode || '—',
        current_site_code: currentSiteCode,
        cts_stock_type: u.cts_stock_type || 'Seed Stock',
        cts_repair_id: u.cts_repair_id || '',
        cts_co_number: u.cts_co_number || '',
        cts_ar_number: u.cts_ar_number || '',
        cts_remarks: u.cts_remarks || '',
        box_number: u.box_number || '',
        notes: u.notes || '',
        status: effectiveUnit.status || 'in_stock',
        statusLabel: outboundStatusLabel || formatStatusLabel(effectiveUnit.status),
        manifest_ref: outboundMatch?.shipment?.invoice_ref || outboundMatch?.shipment?.shipment_number || '',
        cts_submitted_to_dc_at: u.cts_submitted_to_dc_at || '',
        cts_submitted_by: u.cts_submitted_by || '',
        updated_at: outboundMatch?.shipment?.updated_at || u.updated_at || u.received_at || u.created_at || '',
        stage,
        policy
      });
    }

    return list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }, [inventoryUnits, activeOutboundBySerial, currentUser, sites, parts]);

  const metrics = useMemo(() => {
    let mySiteEditable = 0;
    let dcLocked = 0;
    let otherReadOnly = 0;
    let stageBranch = 0;
    let stageTransit = 0;
    let stageDcReceived = 0;

    for (const r of allCtsRows) {
      if (r.policy.isLockedAtDc) dcLocked++;
      else if (r.policy.isOwnSite) mySiteEditable++;
      else otherReadOnly++;

      if (r.stage === 'branch_stock') stageBranch++;
      else if (r.stage === 'on_hold_transit') stageTransit++;
      else stageDcReceived++;
    }

    return {
      total: allCtsRows.length,
      mySiteEditable,
      dcLocked,
      otherReadOnly,
      stageBranch,
      stageTransit,
      stageDcReceived
    };
  }, [allCtsRows]);

  const availableSites = useMemo(() => {
    const s = new Set();
    allCtsRows.forEach((r) => {
      if (r.cts_origin_site && r.cts_origin_site !== '—') s.add(r.cts_origin_site);
      if (r.current_site_code && r.current_site_code !== '—') s.add(r.current_site_code);
    });
    return Array.from(s).sort();
  }, [allCtsRows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allCtsRows.filter((r) => {
      if (scopeFilter === 'my_site' && !r.policy.isOwnSite) return false;
      if (scopeFilter === 'dc_locked' && !r.policy.isLockedAtDc) return false;
      if (scopeFilter === 'other_sites' && (r.policy.isOwnSite || r.policy.isLockedAtDc)) return false;
      if (stageFilter !== 'all' && r.stage !== stageFilter) return false;
      if (siteFilter !== 'all' && r.cts_origin_site !== siteFilter && r.current_site_code !== siteFilter) {
        return false;
      }
      if (stockTypeFilter !== 'all' && r.cts_stock_type !== stockTypeFilter) return false;
      if (q) {
        const hay = [
          r.serial_number,
          r.part_number,
          r.description,
          r.cts_model,
          r.cts_origin_site,
          r.current_site_code,
          r.cts_repair_id,
          r.cts_co_number,
          r.cts_ar_number,
          r.cts_stock_type,
          r.box_number,
          r.notes
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allCtsRows, scopeFilter, stageFilter, siteFilter, stockTypeFilter, searchQuery]);

  const siteUsdSummaries = useMemo(() => {
    const bySite = new Map();
    for (const r of allCtsRows) {
      const code = r.cts_origin_site && r.cts_origin_site !== '—' ? r.cts_origin_site : 'UNASSIGNED';
      const entry = bySite.get(code) || { code, count: 0, usd: 0 };
      entry.count += 1;
      entry.usd += Number(r.usd_price) || 0;
      bySite.set(code, entry);
    }
    return Array.from(bySite.values()).sort((a, b) => b.usd - a.usd || a.code.localeCompare(b.code));
  }, [allCtsRows]);

  const filteredTotalUsd = useMemo(
    () => filteredRows.reduce((sum, r) => sum + (Number(r.usd_price) || 0), 0),
    [filteredRows]
  );

  const openModal = (row, mode) => {
    const effectiveMode = mode === 'edit' && row.policy.canEdit ? 'edit' : 'view';
    setSelectedRecord({ row, mode: effectiveMode });
    setEditForm({
      part_number: row.part_number && row.part_number !== '—' ? row.part_number : '',
      cts_stock_type: row.cts_stock_type || 'Seed Stock',
      cts_repair_id: row.cts_repair_id || '',
      cts_co_number: row.cts_co_number || '',
      cts_ar_number: row.cts_ar_number || '',
      cts_model: row.cts_model || '',
      box_number: row.box_number || '',
      cts_remarks: row.cts_remarks || '',
      notes: row.notes || ''
    });
  };

  const handleSaveEdit = async (e) => {
    e.preventDefault();
    if (!selectedRecord?.row?.policy?.canEdit || typeof updateUnitDetails !== 'function') return;
    setIsSaving(true);
    try {
      const res = await updateUnitDetails(selectedRecord.row.serial_number, {
        ...editForm,
        unitId: selectedRecord.row.unit?.id || null
      });
      if (res?.success) {
        setSelectedRecord(null);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmitToDc = async (row) => {
    if (!row?.policy?.canEdit || typeof submitCtsUnitToDc !== 'function') return;
    setSubmittingSerial(row.key);
    try {
      const res = await submitCtsUnitToDc(row.serial_number, { unitId: row.unit?.id || null });
      if (res?.success && selectedRecord?.row?.key === row.key) {
        setSelectedRecord(null);
      }
    } finally {
      setSubmittingSerial(null);
    }
  };

  const handleDownloadTemplate = async () => {
    setIsDownloadingTemplate(true);
    try {
      const preselectedSite =
        !isDcOrAdmin && userSite?.code
          ? (userSite.name ? `${userSite.code} — ${userSite.name}` : userSite.code)
          : '';
      await downloadCtsTemplateXLSX(sites, { preselectedSite });
      if (typeof showToast === 'function') {
        showToast('Downloaded CTS Stock XLSX Template.', 'success');
      }
    } catch (err) {
      if (typeof showToast === 'function') {
        showToast(err?.message || 'Template download failed.', 'error');
      }
    } finally {
      setIsDownloadingTemplate(false);
    }
  };

  const handleExport = async () => {
    try {
      await exportCtsStockXLSX(
        filteredRows.map((r) => r.unit),
        { filename: `CTS_Monitor_${new Date().toISOString().slice(0, 10)}.xlsx` }
      );
      if (typeof showToast === 'function') showToast('Exported CTS records to Excel.', 'success');
    } catch (err) {
      if (typeof showToast === 'function') showToast(err?.message || 'Export failed.', 'error');
    }
  };

  const handleRefresh = () => {
    if (typeof autoRefreshData === 'function') {
      autoRefreshData({
        force: true,
        silent: false,
        isManual: true,
        tables: ['inventory_units', 'saved_records'],
        reason: 'CTS Monitor manual refresh'
      });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', paddingBottom: '32px' }}>
      {/* Header Banner */}
      <div
        style={{
          background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
          borderRadius: '14px',
          padding: '20px 24px',
          color: '#f8fafc',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          boxShadow: '0 4px 20px rgba(15, 23, 42, 0.14)'
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h1 style={{ fontSize: '20px', fontWeight: 700, margin: 0, color: '#ffffff' }}>CTS Stock Monitor</h1>
            <span
              style={{
                fontSize: '11px',
                fontWeight: 700,
                padding: '3px 10px',
                borderRadius: '999px',
                background: isDcOrAdmin ? 'rgba(16, 185, 129, 0.2)' : 'rgba(56, 189, 248, 0.2)',
                color: isDcOrAdmin ? '#6ee7b7' : '#7dd3fc',
                border: `1px solid ${isDcOrAdmin ? 'rgba(16, 185, 129, 0.4)' : 'rgba(56, 189, 248, 0.4)'}`
              }}
            >
              {isDcOrAdmin ? 'DC / SUPERADMIN • FULL CONTROL' : `${userSite?.code || 'BRANCH'} • SCOPED EDIT`}
            </span>
          </div>
          <p style={{ margin: '6px 0 0', fontSize: '12.5px', color: '#cbd5e1' }}>
            {isDcOrAdmin
              ? 'Full visibility and governance over all Convert-to-Stock (CTS) units across every branch and Central DC.'
              : 'Monitor CTS stock across all sites. Edit is enabled only for your site before transfer — once transferred to DC, records become view-only.'}
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isAutoRefreshing}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              background: 'rgba(255, 255, 255, 0.08)',
              color: '#f8fafc',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            <RefreshCw size={14} className={isAutoRefreshing ? 'spin' : ''} />
            Sync
          </button>
          <button
            type="button"
            onClick={handleDownloadTemplate}
            disabled={isDownloadingTemplate}
            title="Download official CTS Stock Excel (.xlsx) submission template"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid rgba(45, 212, 191, 0.45)',
              background: 'rgba(15, 118, 110, 0.35)',
              color: '#ccfbf1',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: isDownloadingTemplate ? 'wait' : 'pointer',
              opacity: isDownloadingTemplate ? 0.7 : 1
            }}
          >
            <FileSpreadsheet size={14} />
            {isDownloadingTemplate ? 'Generating...' : 'XLSX Template'}
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={filteredRows.length === 0}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              borderRadius: '8px',
              border: 'none',
              background: '#0284c7',
              color: '#ffffff',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: filteredRows.length === 0 ? 'not-allowed' : 'pointer',
              opacity: filteredRows.length === 0 ? 0.55 : 1
            }}
          >
            <Download size={14} />
            Export XLSX
          </button>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
          gap: '12px'
        }}
      >
        <KpiCard
          label="All CTS Records"
          value={metrics.total}
          sub="Across all service sites & DC"
          icon={Building2}
          accent="#0284c7"
          onClick={() => setScopeFilter('all')}
          active={scopeFilter === 'all'}
        />
        <KpiCard
          label={isDcOrAdmin ? 'Branch Stock (Open)' : 'My Site (Editable)'}
          value={metrics.mySiteEditable}
          sub={isDcOrAdmin ? 'Active before DC receipt' : `Editable at ${userSite?.code || 'your site'}`}
          icon={Edit3}
          accent="#16a34a"
          onClick={() => setScopeFilter('my_site')}
          active={scopeFilter === 'my_site'}
        />
        <KpiCard
          label="At DC (Locked)"
          value={metrics.dcLocked}
          sub={isDcOrAdmin ? 'Under DC/Superadmin control' : 'View-only — DC controlled'}
          icon={Lock}
          accent="#b45309"
          onClick={() => setScopeFilter('dc_locked')}
          active={scopeFilter === 'dc_locked'}
        />
        <KpiCard
          label="Other Sites"
          value={metrics.otherReadOnly}
          sub="Network visibility • View-only"
          icon={Eye}
          accent="#6366f1"
          onClick={() => setScopeFilter('other_sites')}
          active={scopeFilter === 'other_sites'}
        />
      </div>

      {/* Process Lifecycle Tracker */}
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '12px',
          padding: '14px 18px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px'
        }}
      >
        <StagePill
          step="1"
          label="Branch Stock"
          count={metrics.stageBranch}
          icon={Package}
          active={stageFilter === 'branch_stock'}
          color="#0369a1"
          bg="#e0f2fe"
          onClick={() => setStageFilter(stageFilter === 'branch_stock' ? 'all' : 'branch_stock')}
        />
        <ArrowRight size={16} color="#94a3b8" />
        <StagePill
          step="2"
          label="On Hold / In Transit to DC"
          count={metrics.stageTransit}
          icon={Truck}
          active={stageFilter === 'on_hold_transit'}
          color="#b45309"
          bg="#fef3c7"
          onClick={() => setStageFilter(stageFilter === 'on_hold_transit' ? 'all' : 'on_hold_transit')}
        />
        <ArrowRight size={16} color="#94a3b8" />
        <StagePill
          step="3"
          label="Received at DC (Locked)"
          count={metrics.stageDcReceived}
          icon={CheckCircle2}
          active={stageFilter === 'dc_received'}
          color="#047857"
          bg="#d1fae5"
          onClick={() => setStageFilter(stageFilter === 'dc_received' ? 'all' : 'dc_received')}
        />
      </div>

      {/* Filters Bar */}
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '12px',
          padding: '12px 14px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '10px'
        }}
      >
        <div style={{ position: 'relative', flex: '1 1 240px', minWidth: '200px' }}>
          <Search
            size={15}
            color="#64748b"
            style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }}
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search serial, part #, description, origin site, Repair/CO/AR..."
            style={{
              width: '100%',
              padding: '8px 10px 8px 32px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '12.5px',
              outline: 'none'
            }}
          />
        </div>

        <select
          value={siteFilter}
          onChange={(e) => setSiteFilter(e.target.value)}
          style={selectStyle}
          aria-label="Filter by site"
        >
          <option value="all">All Sites</option>
          {availableSites.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>

        <select
          value={stockTypeFilter}
          onChange={(e) => setStockTypeFilter(e.target.value)}
          style={selectStyle}
          aria-label="Filter by stock type"
        >
          <option value="all">All Stock Types</option>
          {CTS_STOCK_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>

        {(scopeFilter !== 'all' || stageFilter !== 'all' || siteFilter !== 'all' || stockTypeFilter !== 'all' || searchQuery) && (
          <button
            type="button"
            onClick={() => {
              setScopeFilter('all');
              setStageFilter('all');
              setSiteFilter('all');
              setStockTypeFilter('all');
              setSearchQuery('');
            }}
            style={{
              padding: '7px 12px',
              borderRadius: '8px',
              border: '1px solid #e2e8f0',
              background: '#f8fafc',
              color: '#475569',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            Reset Filters
          </button>
        )}
      </div>

      {/* Per-Site USD Valuation Breakdown */}
      {siteUsdSummaries.length > 0 && (
        <div
          style={{
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '12px',
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap'
          }}
        >
          <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#0f172a', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
            Site USD Value:
          </span>
          {siteUsdSummaries.map((s) => {
            const isSelected = siteFilter === s.code;
            return (
              <button
                key={s.code}
                type="button"
                onClick={() => setSiteFilter(isSelected ? 'all' : s.code)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '4px 10px',
                  borderRadius: '999px',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  background: isSelected ? '#0284c7' : '#f8fafc',
                  color: isSelected ? '#ffffff' : '#0f172a',
                  border: `1px solid ${isSelected ? '#0284c7' : '#cbd5e1'}`
                }}
                title={`Filter CTS records for ${s.code}`}
              >
                <span>{s.code}</span>
                <span style={{ opacity: 0.75, fontWeight: 600 }}>({s.count})</span>
                <span style={{ color: isSelected ? '#e0f2fe' : '#1d4ed8', fontFamily: 'monospace' }}>
                  ${s.usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Table */}
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '12px',
          overflow: 'hidden'
        }}
      >
        <div
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid #e2e8f0',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '8px'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '13.5px', fontWeight: 700, color: '#0f172a' }}>
              CTS Records ({filteredRows.length})
            </span>
            <span
              style={{
                background: '#eff6ff',
                color: '#1d4ed8',
                border: '1px solid #bfdbfe',
                borderRadius: '999px',
                padding: '2px 9px',
                fontSize: '11.5px',
                fontWeight: 800,
                fontFamily: 'monospace'
              }}
            >
              Total: ${filteredTotalUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
            </span>
            <span
              style={{
                background: '#ecfdf5',
                color: '#047857',
                border: '1px solid #a7f3d0',
                borderRadius: '999px',
                padding: '2px 9px',
                fontSize: '11.5px',
                fontWeight: 700,
                fontFamily: 'monospace'
              }}
            >
              PHP {(filteredTotalUsd * DECLARED_VALUE_EXCHANGE_RATE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>
          <span style={{ fontSize: '11.5px', color: '#64748b', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <ShieldCheck size={13} color="#0284c7" />
            Own site editable before transfer • Other sites & DC stock are view-only
          </span>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' }}>
            <thead>
              <tr style={{ background: '#f8fafc', color: '#475569', textAlign: 'left', borderBottom: '1px solid #e2e8f0' }}>
                <th style={thStyle}>Serial / Part</th>
                <th style={thStyle}>Description & Model</th>
                <th style={thStyle}>Origin → Location</th>
                <th style={thStyle}>Stage & Status</th>
                <th style={thStyle}>Stock Type & Refs</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Price (USD)</th>
                <th style={thStyle}>Access</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ padding: '40px 16px', textAlign: 'center', color: '#64748b' }}>
                    No CTS records match the current filters.
                  </td>
                </tr>
              ) : (
                filteredRows.map((r) => {
                  const stageMeta = STAGE_META[r.stage] || STAGE_META.branch_stock;
                  return (
                    <tr key={r.key} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={tdStyle}>
                        <div style={{ fontWeight: 700, color: '#0f172a', fontFamily: 'monospace' }}>{r.serial_number}</div>
                        <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>{r.part_number}</div>
                      </td>
                      <td style={tdStyle}>
                        <div style={{ fontWeight: 600, color: '#1e293b', maxWidth: '260px' }}>{r.description}</div>
                        {r.cts_model && <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>{r.cts_model}</div>}
                      </td>
                      <td style={tdStyle}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 600 }}>
                          <span style={siteChipStyle('#e0f2fe', '#0369a1')}>{r.cts_origin_site}</span>
                          <ArrowRight size={12} color="#94a3b8" />
                          <span style={siteChipStyle(r.policy.isLockedAtDc ? '#fef3c7' : '#f1f5f9', r.policy.isLockedAtDc ? '#b45309' : '#334155')}>
                            {r.current_site_code}
                          </span>
                        </div>
                      </td>
                      <td style={tdStyle}>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700,
                            color: stageMeta.color,
                            background: stageMeta.bg,
                            border: `1px solid ${stageMeta.border}`
                          }}
                        >
                          {r.statusLabel}
                        </span>
                        {r.manifest_ref && (
                          <div style={{ fontSize: '10px', color: '#0369a1', fontWeight: 600, marginTop: '3px', fontFamily: 'monospace' }}>
                            {r.manifest_ref}
                          </div>
                        )}
                        {r.cts_submitted_to_dc_at && (
                          <div style={{ fontSize: '10px', color: '#64748b', marginTop: '3px' }}>
                            Submitted{r.cts_submitted_by ? ` by ${r.cts_submitted_by}` : ''}
                          </div>
                        )}
                      </td>
                      <td style={tdStyle}>
                        <div style={{ fontWeight: 600, color: '#0f766e', fontSize: '11.5px' }}>{r.cts_stock_type}</div>
                        <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                          {[
                            r.cts_repair_id ? `Repair: ${r.cts_repair_id}` : null,
                            r.cts_co_number ? `CO: ${r.cts_co_number}` : null,
                            r.cts_ar_number ? `AR: ${r.cts_ar_number}` : null
                          ]
                            .filter(Boolean)
                            .join(' • ') || '—'}
                        </div>
                      </td>
                      <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ fontWeight: 700, color: '#1d4ed8', fontFamily: 'monospace', fontSize: '12px' }}>
                          ${Number(r.usd_price || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                        <div style={{ fontSize: '10px', color: '#64748b', fontFamily: 'monospace', marginTop: '2px' }}>
                          PHP {Number(r.php_price || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                      </td>
                      <td style={tdStyle}>
                        {r.policy.canEdit ? (
                          <span style={accessBadgeStyle('#dcfce7', '#166534', '#86efac')}>
                            <Edit3 size={11} /> {r.policy.badgeLabel}
                          </span>
                        ) : r.policy.isLockedAtDc ? (
                          <span style={accessBadgeStyle('#fef3c7', '#92400e', '#fcd34d')}>
                            <Lock size={11} /> {r.policy.badgeLabel}
                          </span>
                        ) : (
                          <span style={accessBadgeStyle('#eef2ff', '#3730a3', '#c7d2fe')}>
                            <Eye size={11} /> {r.policy.badgeLabel}
                          </span>
                        )}
                      </td>
                      <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          {r.policy.canEdit && r.stage === 'branch_stock' && (
                            <button
                              type="button"
                              disabled={submittingSerial === r.key}
                              onClick={() => handleSubmitToDc(r)}
                              title="Mark as On Hold and notify Central DC for transfer"
                              style={btnStyle('#0f766e', '#ffffff')}
                            >
                              <Send size={12} /> {submittingSerial === r.key ? 'Submitting...' : 'Submit to DC'}
                            </button>
                          )}
                          {r.policy.canEdit ? (
                            <button
                              type="button"
                              onClick={() => openModal(r, 'edit')}
                              style={btnStyle('#0284c7', '#ffffff')}
                            >
                              <Edit3 size={12} /> Edit
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => openModal(r, 'view')}
                              style={btnStyle('#f1f5f9', '#334155')}
                            >
                              <Eye size={12} /> View
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* View / Edit Modal */}
      {selectedRecord && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
            zIndex: 1000
          }}
          onClick={() => setSelectedRecord(null)}
        >
          <div
            style={{
              width: '100%',
              maxWidth: '560px',
              background: '#ffffff',
              borderRadius: '14px',
              overflow: 'hidden',
              boxShadow: '0 20px 50px rgba(15, 23, 42, 0.3)'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: '16px 20px',
                background: '#0f172a',
                color: '#f8fafc',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700 }}>
                  {selectedRecord.mode === 'edit' ? 'Edit CTS Stock Record' : 'CTS Record Details (View-Only)'}
                </h3>
                <div style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: '2px', fontFamily: 'monospace' }}>
                  {selectedRecord.row.serial_number} • {selectedRecord.row.part_number}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedRecord(null)}
                style={{ background: 'transparent', border: 'none', color: '#cbd5e1', cursor: 'pointer' }}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            {selectedRecord.mode === 'view' && selectedRecord.row.policy.lockReason && (
              <div
                style={{
                  margin: '14px 20px 0',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: selectedRecord.row.policy.isLockedAtDc ? '#fef3c7' : '#eef2ff',
                  border: `1px solid ${selectedRecord.row.policy.isLockedAtDc ? '#fcd34d' : '#c7d2fe'}`,
                  color: selectedRecord.row.policy.isLockedAtDc ? '#92400e' : '#3730a3',
                  fontSize: '12px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px'
                }}
              >
                {selectedRecord.row.policy.isLockedAtDc ? <Lock size={14} /> : <Eye size={14} />}
                <span>{selectedRecord.row.policy.lockReason}</span>
              </div>
            )}

            <form onSubmit={handleSaveEdit} style={{ padding: '16px 20px 20px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <Field label="Origin Site" value={selectedRecord.row.cts_origin_site} readOnly />
              <Field label="Current Location" value={selectedRecord.row.current_site_code} readOnly />
              <div style={{ gridColumn: '1 / -1' }}>
                <Field label="Part Description" value={selectedRecord.row.description} readOnly />
              </div>

              <label style={labelStyle}>
                <span>Stock Type</span>
                <select
                  value={editForm.cts_stock_type}
                  disabled={selectedRecord.mode !== 'edit'}
                  onChange={(e) => setEditForm((f) => ({ ...f, cts_stock_type: e.target.value }))}
                  style={inputStyle}
                >
                  {CTS_STOCK_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>

              <Field
                label="Device Model"
                value={editForm.cts_model}
                readOnly={selectedRecord.mode !== 'edit'}
                onChange={(v) => setEditForm((f) => ({ ...f, cts_model: v }))}
              />
              <Field
                label="Repair ID"
                value={editForm.cts_repair_id}
                readOnly={selectedRecord.mode !== 'edit'}
                onChange={(v) => setEditForm((f) => ({ ...f, cts_repair_id: v }))}
              />
              <Field
                label="CO Number"
                value={editForm.cts_co_number}
                readOnly={selectedRecord.mode !== 'edit'}
                onChange={(v) => setEditForm((f) => ({ ...f, cts_co_number: v }))}
              />
              <Field
                label="AR Number"
                value={editForm.cts_ar_number}
                readOnly={selectedRecord.mode !== 'edit'}
                onChange={(v) => setEditForm((f) => ({ ...f, cts_ar_number: v }))}
              />
              <Field
                label="Part Number"
                value={editForm.part_number}
                readOnly={selectedRecord.mode !== 'edit'}
                onChange={(v) => setEditForm((f) => ({ ...f, part_number: v.toUpperCase() }))}
              />
              <Field
                label="Box Number"
                value={editForm.box_number}
                readOnly={selectedRecord.mode !== 'edit'}
                onChange={(v) => setEditForm((f) => ({ ...f, box_number: v }))}
              />

              <div style={{ gridColumn: '1 / -1' }}>
                <Field
                  label="Remarks / Notes"
                  value={editForm.notes}
                  readOnly={selectedRecord.mode !== 'edit'}
                  onChange={(v) => setEditForm((f) => ({ ...f, notes: v }))}
                />
              </div>

              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' }}>
                <button
                  type="button"
                  onClick={() => setSelectedRecord(null)}
                  style={btnStyle('#f1f5f9', '#334155')}
                >
                  {selectedRecord.mode === 'edit' ? 'Cancel' : 'Close'}
                </button>
                {selectedRecord.mode === 'edit' && (
                  <button
                    type="submit"
                    disabled={isSaving}
                    style={btnStyle('#0284c7', '#ffffff')}
                  >
                    {isSaving ? 'Saving...' : 'Save Changes'}
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function KpiCard({ label, value, sub, icon: Icon, accent, onClick, active }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        textAlign: 'left',
        background: '#ffffff',
        border: `1.5px solid ${active ? accent : '#e2e8f0'}`,
        borderRadius: '12px',
        padding: '14px 16px',
        cursor: 'pointer',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        boxShadow: active ? `0 0 0 3px ${accent}22` : 'none'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>{label}</span>
        <Icon size={16} color={accent} />
      </div>
      <div style={{ fontSize: '26px', fontWeight: 800, color: '#0f172a', lineHeight: 1.1 }}>{value}</div>
      <div style={{ fontSize: '11px', color: '#64748b' }}>{sub}</div>
    </button>
  );
}

function StagePill({ step, label, count, icon: Icon, active, color, bg, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        flex: '1 1 180px',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        padding: '10px 14px',
        borderRadius: '10px',
        border: `1.5px solid ${active ? color : '#e2e8f0'}`,
        background: active ? bg : '#f8fafc',
        cursor: 'pointer',
        textAlign: 'left'
      }}
    >
      <div
        style={{
          width: '28px',
          height: '28px',
          borderRadius: '8px',
          background: bg,
          color,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontWeight: 800,
          fontSize: '12px'
        }}
      >
        <Icon size={15} />
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b' }}>STEP {step}</div>
        <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a' }}>{label}</div>
      </div>
      <span style={{ fontSize: '16px', fontWeight: 800, color }}>{count}</span>
    </button>
  );
}

function Field({ label, value, readOnly, onChange }) {
  return (
    <label style={labelStyle}>
      <span>{label}</span>
      <input
        type="text"
        value={value || ''}
        readOnly={readOnly}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
        style={{
          ...inputStyle,
          background: readOnly ? '#f8fafc' : '#ffffff',
          color: readOnly ? '#475569' : '#0f172a'
        }}
      />
    </label>
  );
}

const selectStyle = {
  padding: '8px 10px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '12.5px',
  background: '#ffffff',
  color: '#0f172a'
};

const thStyle = {
  padding: '10px 14px',
  fontSize: '11px',
  fontWeight: 700,
  textTransform: 'uppercase',
  letterSpacing: '0.03em'
};

const tdStyle = {
  padding: '11px 14px',
  verticalAlign: 'middle'
};

const siteChipStyle = (bg, color) => ({
  display: 'inline-block',
  padding: '2px 7px',
  borderRadius: '6px',
  fontSize: '11px',
  fontWeight: 700,
  background: bg,
  color
});

const accessBadgeStyle = (bg, color, border) => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  padding: '3px 8px',
  borderRadius: '999px',
  fontSize: '11px',
  fontWeight: 700,
  background: bg,
  color,
  border: `1px solid ${border}`
});

const btnStyle = (bg, color) => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '5px',
  padding: '6px 12px',
  borderRadius: '7px',
  border: 'none',
  background: bg,
  color,
  fontSize: '12px',
  fontWeight: 600,
  cursor: 'pointer'
});

const labelStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
  fontSize: '11.5px',
  fontWeight: 600,
  color: '#475569'
};

const inputStyle = {
  padding: '8px 10px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '12.5px',
  outline: 'none'
};

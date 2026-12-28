import { useMemo, useState } from 'react';
import { useApp } from '../context/AppContext';
import { resolveSite } from '../utils/appContextHelpers';
import {
  buildSerialDictionary,
  getShipmentCourierDisplay,
  getShipmentRiderName,
  healShipmentItem,
  isShipmentActive,
  isShipmentReceived
} from '../utils/shipmentHelpers';
import ConfirmReceiveModal from './ConfirmReceiveModal';
import StatusChangeLoadingModal from './StatusChangeLoadingModal';
import { summarizeSerialAnomalies } from '../utils/serialAnomalyDetector';
import {
  ShieldCheck,
  ShieldAlert,
  Truck,
  DollarSign,
  AlertOctagon,
  Users,
  BarChart3,
  PackageCheck,
  Clock,
  Copy,
  Check,
  ArrowRight,
  FolderCheck,
  ExternalLink,
  Building2,
  CheckCircle2,
  Sparkles,
  Wrench
} from 'lucide-react';

const formatCurrency = (val) => {
  const num = Number(val) || 0;
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const formatShortDate = (raw) => {
  if (!raw) return '—';
  try {
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
      const [y, m, d] = raw.trim().split('-').map(Number);
      return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }
    const d = new Date(raw);
    if (isNaN(d.getTime())) return String(raw);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return String(raw);
  }
};

const isRecentDispatch = (sh) => {
  const raw = sh?.dispatched_at || sh?.pickup_date || sh?.shipment_date || sh?.created_at;
  if (!raw) return true;
  const parsed = new Date(raw);
  if (isNaN(parsed.getTime())) return false;
  return (Date.now() - parsed.getTime()) / (1000 * 60 * 60 * 24) <= 7;
};

export default function SupervisorDashboard() {
  const {
    currentUser,
    sites = [],
    parts = [],
    shipments = [],
    ctShipments = [],
    inventoryUnits = [],
    partsRequests = [],
    usersList = [],
    getStockOnHandForSite,
    confirmSiteReceive,
    updatePartsRequestStatus,
    supervisorSettings,
    showToast,
    setActiveTab,
    setPmgSubTab,
    fixablySnapshot
  } = useApp();

  const [copiedWaybill, setCopiedWaybill] = useState(null);
  const [receiveModalState, setReceiveModalState] = useState(null);
  const [statusLoadingState, setStatusLoadingState] = useState(null);

  const userSite = useMemo(() => {
    return resolveSite(
      currentUser?.siteId || currentUser?.site_id || currentUser?.siteCode,
      sites,
      currentUser?.siteCode || currentUser?.site_code || currentUser?.siteName
    );
  }, [sites, currentUser?.siteId, currentUser?.site_id, currentUser?.siteCode, currentUser?.site_code, currentUser?.siteName]);

  const { serialDict, partsMapByPn } = useMemo(() => {
    return buildSerialDictionary({ inventoryUnits, parts, shipments });
  }, [inventoryUnits, parts, shipments]);

  // Branch Stock & Aging Risk Analytics
  const siteStockData = useMemo(() => {
    if (typeof getStockOnHandForSite === 'function') {
      return getStockOnHandForSite(userSite.id);
    }
    return { totalInStock: 0, partsSummary: [], units: [] };
  }, [getStockOnHandForSite, userSite.id]);

  // Serial Discrepancies strictly based on Fixably Inventory Value records for this site
  const branchSerialAnomalies = useMemo(() => {
    if (!Array.isArray(fixablySnapshot?.items) || fixablySnapshot.items.length === 0) {
      return summarizeSerialAnomalies([]);
    }
    const targetClean = String(userSite.code || '')
      .trim()
      .toUpperCase()
      .replace(/^(ASP|APP)\s+/, '');
    if (!targetClean) return summarizeSerialAnomalies([]);

    const siteInvItems = fixablySnapshot.items.filter(it => {
      if (!it || it.synthesizedFromTransfer || it.wasSynthesizedFromTransfer) return false;
      const itemClean = String(it.cleanSiteCode || it.siteCode || '')
        .trim()
        .toUpperCase()
        .replace(/^(ASP|APP)\s+/, '');
      if (itemClean === targetClean) return true;
      if ((itemClean === 'ANX' || itemClean === 'THE ANNEX') && (targetClean === 'ANX' || targetClean === 'THE ANNEX')) return true;
      return false;
    });
    return summarizeSerialAnomalies(siteInvItems);
  }, [fixablySnapshot, userSite.code]);

  const agingAnalytics = useMemo(() => {
    const rawUnits = Array.isArray(siteStockData?.units) ? siteStockData.units : [];
    const units = rawUnits.filter(u => u && u.status === 'in_stock');
    const tiers = {
      active: { count: 0, value: 0 },
      slow: { count: 0, value: 0 },
      nonMoving: { count: 0, value: 0 },
      dead: { count: 0, value: 0 }
    };
    let totalValue = 0;
    let dcOwned = 0;
    let mspiOwned = 0;
    let relocated = 0;

    units.forEach(u => {
      const days = typeof u.aging_days === 'number' ? u.aging_days : 0;
      const val = Number(u.totalValue ?? u.unit_value ?? u.unitValue ?? u.partValue ?? u.stocking_price ?? 0) || 0;
      totalValue += val;

      const cl = String(u.stockType || u.classification || '').toUpperCase();
      if (cl.includes('DC')) dcOwned++;
      else mspiOwned++;

      const isRelocated = Boolean(
        u.siteToSiteCount > 0 ||
        u.relocatedByTransfer ||
        u.synthesizedFromTransfer ||
        cl.includes('RELOCAT')
      );
      if (isRelocated) relocated++;

      const bracket = String(u.aging_bracket || '').toUpperCase();
      if (bracket === 'DEAD_STOCK' || bracket === 'DEAD STOCK' || days >= 180) {
        tiers.dead.count++;
        tiers.dead.value += val;
      } else if (bracket === 'NON_MOVING' || bracket === 'NON-MOVING' || days >= 90) {
        tiers.nonMoving.count++;
        tiers.nonMoving.value += val;
      } else if (bracket === 'SLOW_MOVING' || bracket === 'SLOW-MOVING' || days >= 60) {
        tiers.slow.count++;
        tiers.slow.value += val;
      } else {
        tiers.active.count++;
        tiers.active.value += val;
      }
    });

    const total = units.length || 1;
    return {
      totalUnits: units.length,
      totalValue,
      dcOwned,
      mspiOwned,
      relocated,
      active: { ...tiers.active, pct: ((tiers.active.count / total) * 100).toFixed(1) },
      slow: { ...tiers.slow, pct: ((tiers.slow.count / total) * 100).toFixed(1) },
      nonMoving: { ...tiers.nonMoving, pct: ((tiers.nonMoving.count / total) * 100).toFixed(1) },
      dead: { ...tiers.dead, pct: ((tiers.dead.count / total) * 100).toFixed(1) }
    };
  }, [siteStockData]);

  // Site-scoped shipments (incoming + confirmed)
  const siteShipments = useMemo(() => {
    const targetSiteId = userSite.id;
    const targetSiteCode = userSite.code;
    return (shipments || []).filter(sh => {
      const shSite = resolveSite(sh.site_id || sh.site_code || sh.siteId || sh.siteCode, sites);
      return (
        (shSite.id && (shSite.id === targetSiteId || shSite.id === targetSiteCode)) ||
        (shSite.code && targetSiteCode && shSite.code.toUpperCase() === String(targetSiteCode).toUpperCase()) ||
        (sh.site_id && (sh.site_id === targetSiteId || sh.site_id === targetSiteCode)) ||
        (sh.site_code && (sh.site_code === targetSiteCode || sh.site_code === targetSiteId))
      );
    });
  }, [shipments, userSite, sites]);

  const incomingShipments = useMemo(() => {
    return siteShipments
      .filter(sh => {
        if (!sh.items || sh.items.length === 0) return false;
        if (!isShipmentActive(sh)) return false;
        const normStatus = String(sh.status || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
        return normStatus !== 'draft' && normStatus !== 'packing';
      })
      .map(sh => {
        const healedItems = (sh.items || []).map(it => healShipmentItem(it, serialDict, partsMapByPn));
        const resolvedRider = getShipmentRiderName(sh, shipments);
        const norm = String(sh.status || '').trim().toLowerCase();
        const isShipped = norm === 'shipped' || norm === 'in_transit' || norm === 'in-transit';
        return {
          ...sh,
          items: healedItems,
          isShipped,
          isNew: isRecentDispatch(sh),
          pickup_by_name: resolvedRider || sh.pickup_by_name || sh.courier_name || '',
          courier_name: resolvedRider || sh.courier_name || sh.pickup_by_name || ''
        };
      })
      .sort((a, b) => {
        if (a.isShipped !== b.isShipped) return a.isShipped ? -1 : 1;
        return new Date(b.dispatched_at || b.created_at || 0) - new Date(a.dispatched_at || a.created_at || 0);
      });
  }, [siteShipments, shipments, serialDict, partsMapByPn]);

  const inTransitCount = incomingShipments.filter(s => s.isShipped).length;
  const packedAtDcCount = incomingShipments.filter(s => !s.isShipped).length;
  const totalIncomingParts = incomingShipments.reduce((sum, s) => sum + (s.items?.length || 0), 0);

  const incomingCtShipments = useMemo(() => {
    const targetId = String(userSite.id || '').toLowerCase();
    const targetCode = String(userSite.code || '').toLowerCase();
    return (ctShipments || []).filter(s => {
      const status = String(s.status || '').toLowerCase();
      if (status === 'received' || status === 'received_confirmed' || status === 'delivered' || status === 'cancelled' || status === 'draft') {
        return false;
      }
      const sSite = resolveSite(s.site_id || s.site_code || s.siteId || s.siteCode, sites);
      return (
        (sSite.id && sSite.id.toLowerCase() === targetId) ||
        (sSite.code && targetCode && sSite.code.toLowerCase() === targetCode)
      );
    });
  }, [ctShipments, userSite, sites]);

  const confirmedShipments = useMemo(() => {
    return siteShipments
      .filter(sh => isShipmentReceived(sh))
      .sort((a, b) => new Date(b.received_at || b.updated_at || 0) - new Date(a.received_at || a.updated_at || 0));
  }, [siteShipments]);

  const confirmedLast30Days = useMemo(() => {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    return confirmedShipments.filter(sh => {
      const t = new Date(sh.received_at || sh.received_date || sh.updated_at || 0).getTime();
      return !isNaN(t) && t >= cutoff;
    }).length;
  }, [confirmedShipments]);

  // Requisition SLA metrics
  const requestStats = useMemo(() => {
    const list = (partsRequests || []).filter(
      r => r.site_id === userSite.id || r.site_code === userSite.code
    );
    const total = list.length;
    const fulfilled = list.filter(r => ['fulfilled', 'completed', 'shipped', 'delivered'].includes(String(r.status || '').toLowerCase())).length;
    const pending = list.filter(r => String(r.status || 'pending').toLowerCase() === 'pending').length;
    const rate = total > 0 ? Math.round((fulfilled / total) * 100) : 100;
    return { total, fulfilled, pending, rate };
  }, [partsRequests, userSite]);

  // Branch PMG Team Roster (scoped strictly to this supervisor's branch)
  const branchPmgTeam = useMemo(() => {
    const mySiteId = String(userSite?.id || '').trim().toLowerCase();
    const mySiteCode = String(userSite?.code || '').trim().toLowerCase();
    return (usersList || []).filter(u => {
      if (u.role !== 'parts_management') return false;
      const uSiteId = String(u.siteId || u.site_id || '').trim().toLowerCase();
      const uSiteCode = String(u.siteCode || u.site_code || '').trim().toLowerCase();
      return (mySiteId && uSiteId === mySiteId) || (mySiteCode && uSiteCode === mySiteCode);
    });
  }, [usersList, userSite]);

  const activePmgCount = branchPmgTeam.filter(u => u.isActive !== false).length;

  const handleCopyWaybill = (wb) => {
    const clean = String(wb || '').replace(/^#\s*/, '').trim();
    if (!clean) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(clean).catch(() => {});
    }
    setCopiedWaybill(clean);
    showToast?.(`Copied Waybill #${clean}`, 'info');
    setTimeout(() => setCopiedWaybill(null), 2000);
  };

  const handleConfirmSiteReceiveSubmit = async (payload = {}) => {
    if (!receiveModalState) return;
    const trimmedReceiver = String(payload?.receivedByName || receiveModalState.receivedByName || '').trim();
    if (!trimmedReceiver) {
      showToast?.('Please enter the name of the staff member who received the package.', 'warning');
      return;
    }

    const targetShipment = receiveModalState.shipment;
    const isShipped = targetShipment?.status === 'shipped' || targetShipment?.status === 'in_transit';
    if (!isShipped) {
      showToast?.('Package cannot be confirmed until it has been dispatched from Central DC.', 'warning');
      return;
    }

    setStatusLoadingState({
      isOpen: true,
      title: 'Confirming Site Package Receipt...',
      invoiceRef: targetShipment?.invoice_ref || targetShipment?.shipment_number || 'Shipment',
      siteName: userSite?.name || targetShipment?.site_name || '',
      targetStatus: 'Received Confirmed & Stock Added',
      isConfirmReceive: true
    });

    const startTime = Date.now();
    try {
      if (typeof confirmSiteReceive === 'function') {
        await confirmSiteReceive(
          targetShipment.id,
          {
            receivedByName: trimmedReceiver,
            receivedDate: payload?.receivedDate || receiveModalState.receivedDate,
            receivedCondition: payload?.receivedCondition || receiveModalState.receivedCondition,
            receivingNotes: payload?.receivingNotes || receiveModalState.receivingNotes,
            signedPlDriveLink: payload?.signedPlDriveLink,
            signedPlFileId: payload?.signedPlFileId,
            signedPlFilename: payload?.signedPlFilename,
            siteFolder: payload?.siteFolder
          },
          { partsRequests, updatePartsRequestStatus }
        );
      }
      const elapsed = Date.now() - startTime;
      if (elapsed < 350) await new Promise(r => setTimeout(r, 350 - elapsed));
      setReceiveModalState(null);
    } catch (err) {
      console.error('Error confirming site receipt:', err);
    } finally {
      setStatusLoadingState(null);
    }
  };

  const goTo = (tab, subTab) => {
    if (typeof setActiveTab === 'function') setActiveTab(tab);
    if (subTab && typeof setPmgSubTab === 'function') setPmgSubTab(subTab);
  };

  return (
    <div className="branch-dash-wrap sup-dash-theme">
      {/* 1. Executive Command Center Banner (Indigo / Deep Slate — distinct from PMG) */}
      <div className="sup-command-banner">
        <div className="sup-command-left">
          <div className="sup-command-badge-row">
            <span className="sup-command-pill">
              <ShieldCheck size={12} />
              <span>SITE SUPERVISOR COMMAND CENTER</span>
            </span>
            <span className="sup-site-chip">
              <Building2 size={12} />
              <span>{userSite.code || 'BRANCH'} — {userSite.name || 'MobileCare Site'}</span>
            </span>
          </div>
          <h2 className="sup-command-title">
            Branch Operations &amp; Delivery Oversight
          </h2>
          <p className="sup-command-subtitle">
            Monitor incoming Central DC dispatches, branch inventory valuation, aging risk exposure, and PMG team readiness.
          </p>
        </div>

        <div className="sup-command-actions">
          <button
            type="button"
            className="sup-banner-btn sup-banner-btn-primary"
            onClick={() => goTo('user-access')}
          >
            <Users size={15} />
            <span>Manage PMG Team ({branchPmgTeam.length})</span>
          </button>
          <button
            type="button"
            className="sup-banner-btn"
            onClick={() => goTo('multi-site', 'multi_site')}
          >
            <BarChart3 size={15} />
            <span>Multi-Site Analytics</span>
          </button>
        </div>
      </div>

      {/* 2. HERO SPOTLIGHT: Inbound DC Pipeline & Delivery Verification Board */}
      <section className={`sup-inbound-board ${incomingShipments.length > 0 ? 'has-active' : ''}`}>
        <div className="sup-inbound-top">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '9px', flexWrap: 'wrap' }}>
              <div className="sup-inbound-icon">
                <Truck size={18} />
              </div>
              <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a' }}>
                Incoming DC Dispatches &amp; Delivery Pipeline
              </h3>
              {incomingShipments.length > 0 && (
                <span className="sup-alert-badge">
                  <Sparkles size={11} />
                  <span>{incomingShipments.length} Active Inbound • {totalIncomingParts} Parts</span>
                </span>
              )}
              {incomingCtShipments.length > 0 && (
                <button
                  type="button"
                  className="pmg-incoming-ct-pill"
                  onClick={() => goTo('consumables-tools')}
                >
                  <Wrench size={11} />
                  <span>+{incomingCtShipments.length} Tools/Consumables</span>
                </button>
              )}
            </div>
            <p style={{ margin: '4px 0 0 0', fontSize: '12.5px', color: '#475569' }}>
              Supervisory visibility over all packages dispatched from Central DC to {userSite.name || 'your branch'}.
            </p>
          </div>

          {/* Pipeline Stage Counters */}
          <div className="sup-pipeline-counters">
            <div className="sup-pipeline-pill" style={{ borderColor: '#bae6fd', background: '#f0f9ff' }}>
              <span className="sup-pipeline-num" style={{ color: '#0369a1' }}>{inTransitCount}</span>
              <span className="sup-pipeline-lbl">En Route</span>
            </div>
            <div className="sup-pipeline-pill" style={{ borderColor: '#fde68a', background: '#fffbeb' }}>
              <span className="sup-pipeline-num" style={{ color: '#b45309' }}>{packedAtDcCount}</span>
              <span className="sup-pipeline-lbl">Packed at DC</span>
            </div>
            <div className="sup-pipeline-pill" style={{ borderColor: '#bbf7d0', background: '#f0fdf4' }}>
              <span className="sup-pipeline-num" style={{ color: '#15803d' }}>{confirmedLast30Days}</span>
              <span className="sup-pipeline-lbl">Verified (30D)</span>
            </div>
          </div>
        </div>

        {incomingShipments.length > 0 ? (
          <div className="sup-inbound-table-wrap">
            <table className="data-table sup-inbound-table">
              <thead>
                <tr>
                  <th>Manifest / TS</th>
                  <th>Status</th>
                  <th>Courier &amp; Waybill</th>
                  <th>Dispatched</th>
                  <th>Volume</th>
                  <th style={{ textAlign: 'right' }}>Verification Action</th>
                </tr>
              </thead>
              <tbody>
                {incomingShipments.map(sh => {
                  const invRef = sh.invoice_ref || sh.shipment_number || 'Manifest';
                  const cleanTS = (sh.transfer_slip_number || sh.transfer_slip)
                    ? String(sh.transfer_slip_number || sh.transfer_slip).replace(/^TS[:#\s-]*/i, '').trim()
                    : '';
                  const cleanWaybill = sh.tracking_number ? String(sh.tracking_number).replace(/^#\s*/, '').trim() : '';

                  return (
                    <tr key={sh.id}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <strong style={{ color: '#0f172a', fontSize: '13px' }}>{invRef}</strong>
                          {sh.isNew && <span className="sup-new-dot-pill">NEW</span>}
                        </div>
                        {cleanTS && (
                          <div style={{ fontSize: '11.5px', color: '#4f46e5', fontWeight: 600, marginTop: '2px' }}>
                            TS #{cleanTS}
                          </div>
                        )}
                      </td>
                      <td>
                        <span
                          className="pmg-status-chip"
                          style={
                            sh.isShipped
                              ? { background: '#e0f2fe', color: '#0369a1', borderColor: '#bae6fd' }
                              : { background: '#fef3c7', color: '#b45309', borderColor: '#fde68a' }
                          }
                        >
                          {sh.isShipped ? 'IN TRANSIT' : 'PACKED AT DC'}
                        </span>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, fontSize: '12.5px', color: '#0f172a' }}>
                          {getShipmentCourierDisplay(sh)}
                        </div>
                        {cleanWaybill ? (
                          <button
                            type="button"
                            className="pmg-waybill-copy font-mono select-all"
                            style={{ marginTop: '3px' }}
                            onClick={() => handleCopyWaybill(cleanWaybill)}
                            title="Click to copy Waybill"
                          >
                            <span>#{cleanWaybill}</span>
                            {copiedWaybill === cleanWaybill ? <Check size={11} color="#16a34a" /> : <Copy size={11} />}
                          </button>
                        ) : (
                          <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>Hand Carry / Direct</span>
                        )}
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, fontSize: '12.5px', color: '#0f172a' }}>
                          {formatShortDate(sh.pickup_date || sh.dispatched_at || sh.shipment_date)}
                        </div>
                        <div style={{ fontSize: '11px', color: '#64748b' }}>
                          {sh.pickup_by_name || 'Assigned Courier'}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                          {sh.items.length} {sh.items.length === 1 ? 'Part' : 'Parts'}
                        </div>
                        <div style={{ fontSize: '11px', color: '#64748b' }}>
                          {sh.total_boxes || 1} Box{(sh.total_boxes || 1) > 1 ? 'es' : ''}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {sh.isShipped ? (
                          <button
                            type="button"
                            className="sup-verify-btn"
                            onClick={() =>
                              setReceiveModalState({
                                shipment: sh,
                                site: userSite,
                                receivedByName: currentUser?.fullName || currentUser?.name || '',
                                receivedDate: new Date().toISOString().split('T')[0],
                                receivedCondition: 'Good Condition (All parts intact & verified)',
                                receivingNotes: ''
                              })
                            }
                          >
                            <PackageCheck size={14} />
                            <span>Verify &amp; Confirm</span>
                          </button>
                        ) : (
                          <span className="pmg-awaiting-dispatch-pill">
                            <Clock size={12} />
                            <span>Awaiting Pickup</span>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="sup-inbound-clear">
            <CheckCircle2 size={18} color="#10b981" />
            <span>
              All Central DC dispatches to <strong>{userSite.name || 'your branch'}</strong> have been received and confirmed.
            </span>
          </div>
        )}
      </section>

      {/* 3. Executive Branch Health KPI Strip */}
      <div className="sup-kpi-grid">
        <div className="sup-kpi-card" onClick={() => goTo('scan-in', 'stock_on_hand')} role="button" tabIndex={0}>
          <div className="sup-kpi-head">
            <span>Branch Valuation</span>
            <div className="sup-kpi-icon" style={{ background: '#eef2ff', color: '#4f46e5' }}>
              <DollarSign size={16} />
            </div>
          </div>
          <div className="sup-kpi-val">{formatCurrency(agingAnalytics.totalValue)}</div>
          <div className="sup-kpi-sub">
            {agingAnalytics.totalUnits.toLocaleString()} serialized units on-hand
          </div>
        </div>

        <div className="sup-kpi-card" onClick={() => goTo('scan-in', 'stock_on_hand')} role="button" tabIndex={0}>
          <div className="sup-kpi-head">
            <span>Dead Stock Risk (≥ 180D)</span>
            <div className="sup-kpi-icon" style={{ background: '#fef2f2', color: '#dc2626' }}>
              <AlertOctagon size={16} />
            </div>
          </div>
          <div className="sup-kpi-val" style={{ color: agingAnalytics.dead.count > 0 ? '#dc2626' : '#059669' }}>
            {agingAnalytics.dead.count.toLocaleString()}
            <span className="sup-kpi-pct">{agingAnalytics.dead.pct}%</span>
          </div>
          <div className="sup-kpi-sub">
            {formatCurrency(agingAnalytics.dead.value)} exposure • Active: {agingAnalytics.active.pct}%
          </div>
        </div>

        <div className="sup-kpi-card" onClick={() => goTo('request-parts', 'requests_table')} role="button" tabIndex={0}>
          <div className="sup-kpi-head">
            <span>Requisition Fulfillment</span>
            <div className="sup-kpi-icon" style={{ background: '#ecfdf5', color: '#059669' }}>
              <CheckCircle2 size={16} />
            </div>
          </div>
          <div className="sup-kpi-val">{requestStats.rate}%</div>
          <div className="sup-kpi-sub">
            {requestStats.fulfilled}/{requestStats.total} fulfilled • {requestStats.pending} pending
          </div>
        </div>

        <div className="sup-kpi-card" onClick={() => goTo('user-access')} role="button" tabIndex={0}>
          <div className="sup-kpi-head">
            <span>Branch PMG Team</span>
            <div className="sup-kpi-icon" style={{ background: '#f5f3ff', color: '#7c3aed' }}>
              <Users size={16} />
            </div>
          </div>
          <div className="sup-kpi-val">
            {activePmgCount}
            <span className="sup-kpi-pct" style={{ background: '#eef2ff', color: '#4338ca' }}>
              of {branchPmgTeam.length} active
            </span>
          </div>
          <div className="sup-kpi-sub">
            Assigned to {userSite.code || 'branch'} station
          </div>
        </div>

        {branchSerialAnomalies.totalFlagged > 0 && (
          <div
            className="sup-kpi-card"
            onClick={() => {
              try {
                sessionStorage.setItem('mdc_open_branch_serial_anomalies', '1');
              } catch {}
              goTo('scan-in', 'stock_on_hand');
            }}
            role="button"
            tabIndex={0}
            style={{
              background: '#fef2f2',
              border: '1.5px solid #fca5a5',
              borderTop: '3px solid #dc2626'
            }}
          >
            <div className="sup-kpi-head">
              <span style={{ color: '#b91c1c' }}>Unusual Serials</span>
              <div className="sup-kpi-icon" style={{ background: '#fee2e2', color: '#dc2626' }}>
                <ShieldAlert size={16} />
              </div>
            </div>
            <div className="sup-kpi-val" style={{ color: '#b91c1c' }}>
              {branchSerialAnomalies.totalFlagged.toLocaleString()}
              <span className="sup-kpi-pct" style={{ background: '#fecaca', color: '#991b1b' }}>
                ACTION REQUIRED
              </span>
            </div>
            <div className="sup-kpi-sub" style={{ color: '#991b1b', fontWeight: 600 }}>
              Unusual serials at {userSite.code || 'branch'} • Click to review
            </div>
          </div>
        )}
      </div>

      {/* 4. Two-Column Governance & Analytics Grid */}
      <div className="sup-two-col">
        {/* Left: Inventory Aging Risk & Ownership Breakdown */}
        <div className="sup-panel">
          <div className="sup-panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <BarChart3 size={16} color="#4f46e5" />
              <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                Branch Stock Aging &amp; Risk Profile
              </h4>
            </div>
            <button
              type="button"
              className="sup-link-btn"
              onClick={() => goTo('scan-in', 'stock_on_hand')}
            >
              <span>Inspect Stock</span>
              <ArrowRight size={13} />
            </button>
          </div>

          {/* Stacked Progress Bar */}
          <div className="sup-aging-bar">
            {Number(agingAnalytics.active.pct) > 0 && (
              <div style={{ width: `${agingAnalytics.active.pct}%`, background: '#10b981' }} title={`Active (<60D): ${agingAnalytics.active.pct}%`} />
            )}
            {Number(agingAnalytics.slow.pct) > 0 && (
              <div style={{ width: `${agingAnalytics.slow.pct}%`, background: '#f59e0b' }} title={`Slow-Moving (60-89D): ${agingAnalytics.slow.pct}%`} />
            )}
            {Number(agingAnalytics.nonMoving.pct) > 0 && (
              <div style={{ width: `${agingAnalytics.nonMoving.pct}%`, background: '#f97316' }} title={`Non-Moving (90-179D): ${agingAnalytics.nonMoving.pct}%`} />
            )}
            {Number(agingAnalytics.dead.pct) > 0 && (
              <div style={{ width: `${agingAnalytics.dead.pct}%`, background: '#ef4444' }} title={`Dead Stock (≥ 180D): ${agingAnalytics.dead.pct}%`} />
            )}
          </div>

          <div className="sup-aging-rows">
            {[
              { label: 'Active Stock (< 60 Days)', color: '#10b981', data: agingAnalytics.active },
              { label: 'Slow-Moving (60–89 Days)', color: '#f59e0b', data: agingAnalytics.slow },
              { label: 'Non-Moving (90–179 Days)', color: '#f97316', data: agingAnalytics.nonMoving },
              { label: 'Dead Stock (≥ 180 Days)', color: '#ef4444', data: agingAnalytics.dead }
            ].map(tier => (
              <div key={tier.label} className="sup-aging-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ width: '10px', height: '10px', borderRadius: '3px', background: tier.color, flexShrink: 0 }} />
                  <span style={{ fontSize: '12.5px', fontWeight: 600, color: '#334155' }}>{tier.label}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '14px', fontSize: '12.5px' }}>
                  <span style={{ fontWeight: 700, color: '#0f172a' }}>{tier.data.count} units</span>
                  <span style={{ color: '#64748b', minWidth: '42px', textAlign: 'right' }}>{tier.data.pct}%</span>
                  <span style={{ fontWeight: 600, color: '#475569', minWidth: '82px', textAlign: 'right' }}>
                    {formatCurrency(tier.data.value)}
                  </span>
                </div>
              </div>
            ))}
          </div>

          {/* Ownership Mix Footer */}
          <div className="sup-ownership-strip">
            <span><strong>DC Stock:</strong> {agingAnalytics.dcOwned}</span>
            <span><strong>MSPI-Owned:</strong> {agingAnalytics.mspiOwned}</span>
            <span><strong>Relocated:</strong> {agingAnalytics.relocated}</span>
          </div>
        </div>

        {/* Right: Site PMG Team Roster + Recent Confirmed Deliveries */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Branch PMG Specialists Roster */}
          <div className="sup-panel">
            <div className="sup-panel-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Users size={16} color="#4f46e5" />
                <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                  Site PMG Team Roster
                </h4>
              </div>
              <button
                type="button"
                className="sup-link-btn"
                onClick={() => goTo('user-access')}
              >
                <span>Manage Team</span>
                <ArrowRight size={13} />
              </button>
            </div>

            {branchPmgTeam.length === 0 ? (
              <div className="pmg-panel-empty">
                No PMG Specialists currently assigned to {userSite.code || 'this branch'}.
              </div>
            ) : (
              <div className="pmg-list-rows">
                {branchPmgTeam.slice(0, 5).map((member, idx) => {
                  const name = member.fullName || member.full_name || member.name || member.email || 'PMG Staff';
                  const initials = name
                    .split(' ')
                    .filter(Boolean)
                    .slice(0, 2)
                    .map(s => s[0].toUpperCase())
                    .join('');
                  const isActive = member.isActive !== false;

                  return (
                    <div key={member.id || idx} className="pmg-list-row">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                        <div className="sup-avatar-chip">{initials || 'PM'}</div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>{name}</div>
                          <div style={{ fontSize: '11.5px', color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {member.email || member.position || 'Parts Management Specialist'}
                          </div>
                        </div>
                      </div>
                      <span
                        style={{
                          fontSize: '10.5px',
                          fontWeight: 700,
                          padding: '2px 8px',
                          borderRadius: '999px',
                          flexShrink: 0,
                          background: isActive ? '#dcfce7' : '#f1f5f9',
                          color: isActive ? '#15803d' : '#64748b'
                        }}
                      >
                        {isActive ? 'ACTIVE' : 'INACTIVE'}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Recent Confirmed Deliveries (Audit Proof) */}
          <div className="sup-panel">
            <div className="sup-panel-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <FolderCheck size={16} color="#059669" />
                <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                  Recent Confirmed Deliveries
                </h4>
              </div>
              <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
                {confirmedShipments.length} total verified
              </span>
            </div>

            {confirmedShipments.length === 0 ? (
              <div className="pmg-panel-empty">
                No confirmed DC deliveries recorded yet for this branch.
              </div>
            ) : (
              <div className="pmg-list-rows">
                {confirmedShipments.slice(0, 4).map(sh => (
                  <div key={sh.id} className="pmg-list-row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '12.5px', color: '#0f172a' }}>
                        {sh.invoice_ref || sh.shipment_number}
                        <span style={{ fontWeight: 500, color: '#64748b', marginLeft: '6px' }}>
                          ({(sh.items || []).length} parts)
                        </span>
                      </div>
                      <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                        Received by <strong>{sh.received_by_name || 'Branch Staff'}</strong> • {formatShortDate(sh.received_at || sh.received_date)}
                      </div>
                    </div>
                    {sh.signed_pl_drive_link ? (
                      <a
                        href={sh.signed_pl_drive_link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="sup-signed-pl-link"
                        title="Open Signed Packing List in Google Drive"
                      >
                        <span>Signed PL</span>
                        <ExternalLink size={11} />
                      </a>
                    ) : (
                      <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600, flexShrink: 0 }}>
                        Verified
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Direct Site Receipt Confirmation Modal */}
      <ConfirmReceiveModal
        isOpen={Boolean(receiveModalState)}
        shipment={receiveModalState?.shipment}
        site={receiveModalState?.site}
        shipments={shipments}
        currentUser={currentUser}
        isSuperadmin={false}
        supervisorSettings={supervisorSettings}
        onClose={() => setReceiveModalState(null)}
        onConfirmed={handleConfirmSiteReceiveSubmit}
        showToast={showToast}
      />

      <StatusChangeLoadingModal {...statusLoadingState} />
    </div>
  );
}

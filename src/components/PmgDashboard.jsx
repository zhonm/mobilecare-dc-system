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
  Truck,
  PackageCheck,
  Inbox,
  Wrench,
  ScanBarcode,
  PlusCircle,
  ArrowRight,
  Copy,
  Check,
  Clock,
  CheckCircle2,
  AlertTriangle,
  ShieldAlert,
  Box,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Calendar,
  MapPin
} from 'lucide-react';

const isRecentDispatch = (sh) => {
  const raw = sh?.dispatched_at || sh?.pickup_date || sh?.shipment_date || sh?.created_at;
  if (!raw) return true;
  const parsed = new Date(raw);
  if (isNaN(parsed.getTime())) return false;
  const diffDays = (Date.now() - parsed.getTime()) / (1000 * 60 * 60 * 24);
  return diffDays <= 7;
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

export default function PmgDashboard() {
  const {
    currentUser,
    sites = [],
    parts = [],
    shipments = [],
    ctShipments = [],
    inventoryUnits = [],
    partsRequests = [],
    getStockOnHandForSite,
    getUsedUnitsLog,
    confirmSiteReceive,
    updatePartsRequestStatus,
    supervisorSettings,
    showToast,
    setActiveTab,
    setPmgSubTab,
    fixablySnapshot
  } = useApp();

  const [copiedToken, setCopiedToken] = useState(null);
  const [expandedShipmentIds, setExpandedShipmentIds] = useState({});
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

  // Live branch stock snapshot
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

  // Live incoming parts dispatches from Central DC for this site
  const incomingShipments = useMemo(() => {
    const targetSiteId = userSite.id;
    const targetSiteCode = userSite.code;

    return (shipments || [])
      .filter(sh => {
        if (!sh.items || sh.items.length === 0) return false;
        if (!isShipmentActive(sh)) return false;
        const normStatus = String(sh.status || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
        if (normStatus === 'draft' || normStatus === 'packing') return false;

        const shSite = resolveSite(sh.site_id || sh.site_code || sh.siteId || sh.siteCode, sites);
        return (
          (shSite.id && (shSite.id === targetSiteId || shSite.id === targetSiteCode)) ||
          (shSite.code && targetSiteCode && shSite.code.toUpperCase() === String(targetSiteCode).toUpperCase()) ||
          (sh.site_id && (sh.site_id === targetSiteId || sh.site_id === targetSiteCode)) ||
          (sh.site_code && (sh.site_code === targetSiteCode || sh.site_code === targetSiteId))
        );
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
        // Shipped/In-Transit first, then newest first
        if (a.isShipped !== b.isShipped) return a.isShipped ? -1 : 1;
        return new Date(b.dispatched_at || b.created_at || 0) - new Date(a.dispatched_at || a.created_at || 0);
      });
  }, [shipments, userSite, sites, serialDict, partsMapByPn]);

  // Incoming Consumables & Tools shipments to this site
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

  const totalIncomingParts = useMemo(
    () => incomingShipments.reduce((sum, s) => sum + (s.items?.length || 0), 0),
    [incomingShipments]
  );

  // Most recent confirmed receipt for empty state context
  const lastReceivedShipment = useMemo(() => {
    const targetId = userSite.id;
    const targetCode = userSite.code;
    return (shipments || [])
      .filter(sh => {
        if (!isShipmentReceived(sh)) return false;
        const shSite = resolveSite(sh.site_id || sh.site_code || sh.siteId || sh.siteCode, sites);
        return (
          (shSite.id && shSite.id === targetId) ||
          (shSite.code && targetCode && shSite.code.toUpperCase() === String(targetCode).toUpperCase())
        );
      })
      .sort((a, b) => new Date(b.received_at || b.updated_at || 0) - new Date(a.received_at || a.updated_at || 0))[0] || null;
  }, [shipments, userSite, sites]);

  // Branch parts requests
  const branchRequests = useMemo(() => {
    return (partsRequests || [])
      .filter(r =>
        r.site_id === userSite.id ||
        r.site_code === userSite.code ||
        r.requested_by === currentUser?.id
      )
      .sort((a, b) => new Date(b.created_at || b.request_date || 0) - new Date(a.created_at || a.request_date || 0));
  }, [partsRequests, userSite, currentUser?.id]);

  const openRequests = useMemo(() => {
    return branchRequests.filter(r => {
      const s = String(r.status || 'pending').toLowerCase();
      return s !== 'fulfilled' && s !== 'completed' && s !== 'cancelled' && s !== 'rejected';
    });
  }, [branchRequests]);

  // Recent technician consumption log
  const usedUnitsLog = useMemo(() => {
    if (typeof getUsedUnitsLog === 'function') {
      return getUsedUnitsLog(userSite.id) || [];
    }
    return [];
  }, [getUsedUnitsLog, userSite.id]);

  const usedLast30Days = useMemo(() => {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    return usedUnitsLog.filter(u => {
      const t = new Date(u.used_at || u.updated_at || u.date || 0).getTime();
      return !isNaN(t) && t >= cutoff;
    }).length;
  }, [usedUnitsLog]);

  // Normalize partsSummary (object map keyed by partNumber) into an array
  const partsSummaryList = useMemo(() => {
    const raw = siteStockData?.partsSummary;
    if (!raw) return [];
    return Array.isArray(raw) ? raw : Object.values(raw);
  }, [siteStockData]);

  // Low-stock / Out-of-stock SKUs watchlist
  const lowStockWatchlist = useMemo(() => {
    return partsSummaryList
      .filter(p => (p?.inStock || 0) <= 1)
      .sort((a, b) => (a?.inStock || 0) - (b?.inStock || 0))
      .slice(0, 6);
  }, [partsSummaryList]);

  const handleCopyText = (val, label = 'Copied') => {
    const clean = String(val || '').replace(/^#\s*/, '').trim();
    if (!clean) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(clean).catch(() => {});
    }
    setCopiedToken(clean);
    showToast?.(`${label}: ${clean}`, 'info');
    setTimeout(() => setCopiedToken(null), 2000);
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

  const firstName = (currentUser?.fullName || currentUser?.name || 'PMG Specialist').split(' ')[0];

  return (
    <div className="branch-dash-wrap pmg-dash-theme">
      {/* 1. Compact Operational Action Bar */}
      <div className="pmg-dash-hero">
        <div className="pmg-dash-hero-left">
          <div className="pmg-dash-eyebrow">
            <MapPin size={12} />
            <span>{userSite.code || 'BRANCH'} • {userSite.name || 'MobileCare Branch'}</span>
          </div>
          <h2 className="pmg-dash-title">Welcome back, {firstName}</h2>
          <p className="pmg-dash-subtitle">
            Daily parts bench workspace — verify incoming DC packages, track requisitions, and monitor branch stock.
          </p>
        </div>
        <div className="pmg-dash-quick-actions">
          <button
            type="button"
            className="pmg-quick-btn pmg-quick-btn-primary"
            onClick={() => goTo('scan-in', 'station')}
          >
            <ScanBarcode size={15} />
            <span>Receive Scan-In</span>
          </button>
          <button
            type="button"
            className="pmg-quick-btn"
            onClick={() => goTo('request-parts', 'requests_table')}
          >
            <PlusCircle size={15} color="#0284c7" />
            <span>Parts Requests</span>
          </button>
          <button
            type="button"
            className="pmg-quick-btn"
            onClick={() => goTo('scan-in', 'stock_on_hand')}
          >
            <Box size={15} color="#0d9488" />
            <span>Stock On Hand</span>
          </button>
        </div>
      </div>

      {/* 2. HERO SPOTLIGHT: Incoming Dispatches from Central DC */}
      <section className={`pmg-incoming-spotlight ${incomingShipments.length > 0 ? 'has-incoming' : 'is-clear'}`}>
        <div className="pmg-incoming-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div className={`pmg-incoming-icon ${incomingShipments.length > 0 ? 'pulse' : ''}`}>
              <Truck size={20} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a' }}>
                  Incoming Dispatches from Central DC
                </h3>
                {incomingShipments.length > 0 ? (
                  <span className="pmg-incoming-pill-active">
                    <Sparkles size={11} />
                    <span>
                      {incomingShipments.length} New Manifest{incomingShipments.length > 1 ? 's' : ''} • {totalIncomingParts} Part{totalIncomingParts === 1 ? '' : 's'}
                    </span>
                  </span>
                ) : (
                  <span className="pmg-incoming-pill-clear">
                    <CheckCircle2 size={11} />
                    <span>All Caught Up</span>
                  </span>
                )}
                {incomingCtShipments.length > 0 && (
                  <button
                    type="button"
                    className="pmg-incoming-ct-pill"
                    onClick={() => goTo('consumables-tools')}
                    title="View incoming consumables & tools shipments"
                  >
                    <Wrench size={11} />
                    <span>+{incomingCtShipments.length} Consumables/Tools</span>
                  </button>
                )}
              </div>
              <p style={{ margin: '3px 0 0 0', fontSize: '12.5px', color: '#475569' }}>
                {incomingShipments.length > 0
                  ? 'Confirm physical arrival below to activate serialized parts into your branch stock immediately.'
                  : 'No parts shipments are currently en route to your branch from Central DC.'}
              </p>
            </div>
          </div>

          {incomingShipments.length > 0 && (
            <button
              type="button"
              className="pmg-link-btn"
              onClick={() => goTo('scan-in', 'stock_on_hand')}
            >
              <span>Open Branch Stock</span>
              <ArrowRight size={14} />
            </button>
          )}
        </div>

        {incomingShipments.length > 0 ? (
          <div className="pmg-dispatch-list">
            {incomingShipments.map(sh => {
              const invRef = sh.invoice_ref || sh.shipment_number || 'Manifest';
              const cleanWaybill = sh.tracking_number ? String(sh.tracking_number).replace(/^#\s*/, '').trim() : '';
              const isExpanded = Boolean(expandedShipmentIds[sh.id]);
              const previewItems = isExpanded ? sh.items : sh.items.slice(0, 3);

              return (
                <div key={sh.id} className="pmg-dispatch-card">
                  <div className="pmg-dispatch-card-top">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '14px', color: '#0f172a' }}>{invRef}</strong>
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
                      {sh.isNew && (
                        <span className="pmg-new-badge">NEW DISPATCH</span>
                      )}
                      {sh.transfer_slip_number || sh.transfer_slip ? (
                        <span className="pmg-meta-chip">
                          TS #{String(sh.transfer_slip_number || sh.transfer_slip).replace(/^TS[:#\s-]*/i, '').trim()}
                        </span>
                      ) : null}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className="pmg-unit-count-chip">
                        {sh.items.length} {sh.items.length === 1 ? 'Part' : 'Parts'} • {sh.total_boxes || 1} Box{(sh.total_boxes || 1) > 1 ? 'es' : ''}
                      </span>
                    </div>
                  </div>

                  <div className="pmg-dispatch-meta-row">
                    <div className="pmg-dispatch-meta-item">
                      <span className="pmg-dispatch-meta-label">Courier &amp; Waybill</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, color: '#0f172a' }}>{getShipmentCourierDisplay(sh)}</span>
                        {cleanWaybill && (
                          <button
                            type="button"
                            className="pmg-waybill-copy font-mono select-all"
                            onClick={() => handleCopyText(cleanWaybill, 'Copied Waybill')}
                            title="Click to copy Waybill"
                          >
                            <span>#{cleanWaybill}</span>
                            {copiedToken === cleanWaybill ? <Check size={11} color="#16a34a" /> : <Copy size={11} />}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="pmg-dispatch-meta-item">
                      <span className="pmg-dispatch-meta-label">Dispatched</span>
                      <span style={{ fontWeight: 600, color: '#0f172a' }}>
                        {formatShortDate(sh.pickup_date || sh.dispatched_at || sh.shipment_date)}
                      </span>
                    </div>

                    <div className="pmg-dispatch-meta-item">
                      <span className="pmg-dispatch-meta-label">Rider / Packed By</span>
                      <span style={{ fontWeight: 600, color: '#0f172a' }}>
                        {sh.pickup_by_name || 'Assigned Courier'}
                        {sh.prepared_by_name ? ` • Packed by ${sh.prepared_by_name}` : ''}
                      </span>
                    </div>
                  </div>

                  {/* Included parts preview */}
                  <div className="pmg-dispatch-parts-strip">
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', flex: 1 }}>
                      {previewItems.map((it, i) => (
                        <span key={i} className="pmg-part-pill" title={`${it.description || ''} ${it.serial_number || ''}`}>
                          <strong>{it.part_number || it.partNumber || 'PART'}</strong>
                          {it.description ? <span className="pmg-part-pill-desc"> • {it.description}</span> : null}
                        </span>
                      ))}
                      {sh.items.length > 3 && (
                        <button
                          type="button"
                          className="pmg-expand-parts-btn"
                          onClick={() =>
                            setExpandedShipmentIds(prev => ({ ...prev, [sh.id]: !prev[sh.id] }))
                          }
                        >
                          {isExpanded ? (
                            <>
                              <ChevronUp size={12} />
                              <span>Show less</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown size={12} />
                              <span>+{sh.items.length - 3} more</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    {sh.isShipped ? (
                      <button
                        type="button"
                        className="pmg-confirm-cta"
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
                        <PackageCheck size={15} />
                        <span>Confirm Site Package</span>
                      </button>
                    ) : (
                      <span className="pmg-awaiting-dispatch-pill">
                        <Clock size={13} />
                        <span>Awaiting DC Handover</span>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="pmg-incoming-empty">
            <CheckCircle2 size={18} color="#10b981" />
            <span>
              Your branch has no unconfirmed DC dispatches.
              {lastReceivedShipment
                ? ` Last confirmed delivery: ${lastReceivedShipment.invoice_ref || lastReceivedShipment.shipment_number} on ${formatShortDate(lastReceivedShipment.received_at || lastReceivedShipment.received_date)}.`
                : ''}
            </span>
          </div>
        )}
      </section>

      {/* 3. Operational KPI Strip */}
      <div className="pmg-kpi-grid">
        <div className="pmg-kpi-card" onClick={() => goTo('scan-in', 'stock_on_hand')} role="button" tabIndex={0}>
          <div className="pmg-kpi-top">
            <span className="pmg-kpi-label">Branch Stock On-Hand</span>
            <div className="pmg-kpi-icon" style={{ background: '#e0f2fe', color: '#0284c7' }}>
              <PackageCheck size={16} />
            </div>
          </div>
          <div className="pmg-kpi-value">{(siteStockData.totalInStock || 0).toLocaleString()}</div>
          <div className="pmg-kpi-foot">
            Across <strong>{partsSummaryList.filter(p => (p?.inStock || 0) > 0).length}</strong> active SKUs
          </div>
        </div>

        <div className="pmg-kpi-card" onClick={() => goTo('scan-in', 'stock_on_hand')} role="button" tabIndex={0}>
          <div className="pmg-kpi-top">
            <span className="pmg-kpi-label">Incoming From DC</span>
            <div className="pmg-kpi-icon" style={{ background: '#fef3c7', color: '#d97706' }}>
              <Truck size={16} />
            </div>
          </div>
          <div className="pmg-kpi-value" style={{ color: incomingShipments.length > 0 ? '#b45309' : '#0f172a' }}>
            {incomingShipments.length}
          </div>
          <div className="pmg-kpi-foot">
            <strong>{totalIncomingParts}</strong> serialized part{totalIncomingParts === 1 ? '' : 's'} arriving
          </div>
        </div>

        <div className="pmg-kpi-card" onClick={() => goTo('request-parts', 'requests_table')} role="button" tabIndex={0}>
          <div className="pmg-kpi-top">
            <span className="pmg-kpi-label">Open Requisitions</span>
            <div className="pmg-kpi-icon" style={{ background: '#ede9fe', color: '#7c3aed' }}>
              <Inbox size={16} />
            </div>
          </div>
          <div className="pmg-kpi-value">{openRequests.length}</div>
          <div className="pmg-kpi-foot">
            {branchRequests.filter(r => r.status === 'pending').length} pending DC review
          </div>
        </div>

        <div className="pmg-kpi-card" onClick={() => goTo('request-parts', 'usage_history')} role="button" tabIndex={0}>
          <div className="pmg-kpi-top">
            <span className="pmg-kpi-label">Parts Consumed (30D)</span>
            <div className="pmg-kpi-icon" style={{ background: '#dcfce7', color: '#15803d' }}>
              <Wrench size={16} />
            </div>
          </div>
          <div className="pmg-kpi-value">{usedLast30Days.toLocaleString()}</div>
          <div className="pmg-kpi-foot">
            {usedUnitsLog.length.toLocaleString()} lifetime units logged
          </div>
        </div>

        {branchSerialAnomalies.totalFlagged > 0 && (
          <div
            className="pmg-kpi-card"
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
            <div className="pmg-kpi-top">
              <span className="pmg-kpi-label" style={{ color: '#b91c1c' }}>Serial Discrepancies</span>
              <div className="pmg-kpi-icon" style={{ background: '#fee2e2', color: '#dc2626' }}>
                <ShieldAlert size={16} />
              </div>
            </div>
            <div className="pmg-kpi-value" style={{ color: '#b91c1c', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>{branchSerialAnomalies.totalFlagged.toLocaleString()}</span>
              <span style={{ fontSize: '10px', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', background: '#fecaca', color: '#991b1b' }}>
                ACTION REQUIRED
              </span>
            </div>
            <div className="pmg-kpi-foot" style={{ color: '#991b1b', fontWeight: 600 }}>
              Unusual serials at {userSite.code || 'branch'} • Click to review
            </div>
          </div>
        )}
      </div>

      {/* 4. Two-Column Daily Bench Workspace */}
      <div className="pmg-two-col">
        {/* Left: Active Parts Requests Tracker */}
        <div className="pmg-panel">
          <div className="pmg-panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Inbox size={16} color="#0284c7" />
              <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                My Branch Parts Requests
              </h4>
            </div>
            <button
              type="button"
              className="pmg-link-btn"
              onClick={() => goTo('request-parts', 'requests_table')}
            >
              <span>View All</span>
              <ArrowRight size={13} />
            </button>
          </div>

          {branchRequests.length === 0 ? (
            <div className="pmg-panel-empty">
              No parts requests submitted yet for {userSite.code || 'this branch'}.
            </div>
          ) : (
            <div className="pmg-list-rows">
              {branchRequests.slice(0, 6).map((req, idx) => {
                const st = String(req.status || 'pending').toLowerCase();
                const pillStyle =
                  st === 'fulfilled' || st === 'completed'
                    ? { background: '#dcfce7', color: '#15803d' }
                    : st === 'approved' || st === 'packed' || st === 'shipped'
                    ? { background: '#e0f2fe', color: '#0369a1' }
                    : st === 'rejected' || st === 'cancelled'
                    ? { background: '#fee2e2', color: '#b91c1c' }
                    : { background: '#fef3c7', color: '#b45309' };

                return (
                  <div key={req.id || idx} className="pmg-list-row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                        {req.part_number || req.partNumber || 'Part Requisition'}
                        <span style={{ fontWeight: 500, color: '#64748b', marginLeft: '6px' }}>
                          ×{req.quantity || req.qty || 1}
                        </span>
                      </div>
                      <div style={{ fontSize: '11.5px', color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {req.part_description || req.description || req.notes || 'Branch replenishment'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '3px', flexShrink: 0 }}>
                      <span
                        style={{
                          fontSize: '10.5px',
                          fontWeight: 700,
                          textTransform: 'uppercase',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          ...pillStyle
                        }}
                      >
                        {st.replace(/_/g, ' ')}
                      </span>
                      <span style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                        {formatShortDate(req.created_at || req.request_date)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Low-Stock Watchlist & Recent Consumption */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Low-Stock Watchlist */}
          <div className="pmg-panel">
            <div className="pmg-panel-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangle size={16} color="#d97706" />
                <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                  Low / Zero Stock Watchlist
                </h4>
              </div>
              <button
                type="button"
                className="pmg-link-btn"
                onClick={() => goTo('request-parts', 'requests_table')}
              >
                <span>Request Stock</span>
                <ArrowRight size={13} />
              </button>
            </div>

            {lowStockWatchlist.length === 0 ? (
              <div className="pmg-panel-empty">
                All active catalog SKUs have more than 1 unit in stock.
              </div>
            ) : (
              <div className="pmg-list-rows">
                {lowStockWatchlist.map((item, idx) => (
                  <div key={item.partNumber || idx} className="pmg-list-row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '12.5px', color: '#0f172a' }}>
                        {item.partNumber}
                      </div>
                      <div style={{ fontSize: '11.5px', color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {item.description || item.model || 'Service Part'}
                      </div>
                    </div>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '999px',
                        flexShrink: 0,
                        background: (item.inStock || 0) === 0 ? '#fee2e2' : '#fef3c7',
                        color: (item.inStock || 0) === 0 ? '#b91c1c' : '#b45309'
                      }}
                    >
                      {(item.inStock || 0) === 0 ? 'OUT OF STOCK' : '1 LEFT'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Recent Technician Consumption */}
          <div className="pmg-panel">
            <div className="pmg-panel-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Calendar size={15} color="#0d9488" />
                <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                  Recent Parts Consumption
                </h4>
              </div>
              <button
                type="button"
                className="pmg-link-btn"
                onClick={() => goTo('request-parts', 'usage_history')}
              >
                <span>Full Log</span>
                <ArrowRight size={13} />
              </button>
            </div>

            {usedUnitsLog.length === 0 ? (
              <div className="pmg-panel-empty">
                No technician consumption logged yet for this branch.
              </div>
            ) : (
              <div className="pmg-list-rows">
                {usedUnitsLog.slice(0, 4).map((u, idx) => (
                  <div key={u.id || u.serial_number || idx} className="pmg-list-row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '12.5px', color: '#0f172a' }}>
                        {u.part_number || u.partNumber || 'Part'}
                        <span style={{ fontWeight: 500, color: '#0369a1', marginLeft: '6px', fontSize: '11.5px' }}>
                          {u.serial_number || u.serialNumber || ''}
                        </span>
                      </div>
                      <div style={{ fontSize: '11.5px', color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {u.description || 'Installed in repair'}
                      </div>
                    </div>
                    <span style={{ fontSize: '11px', color: '#64748b', flexShrink: 0 }}>
                      {formatShortDate(u.used_at || u.updated_at)}
                    </span>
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

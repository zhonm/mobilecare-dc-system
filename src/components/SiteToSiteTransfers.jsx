import { useCallback, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Download,
  Edit3,
  Package,
  PackageCheck,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Truck,
  X
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { resolveSite } from '../utils/appContextHelpers';
import { getTodayDateString } from '../utils/shipmentHelpers';
import { generateSiteToSitePackingListPDF } from '../utils/pdfGenerator';
import {
  S2S_STATUS,
  normalizeS2SStatus,
  getS2SStatusMeta
} from '../utils/siteToSiteTransferEngine';

const COURIER_OPTIONS = [
  'Lalamove',
  'Grab Express',
  'Lite Express (Air)',
  'Lite Express (Land)',
  'LBC Express',
  'Utility / Hand Carry',
  'Direct Branch Staff Pickup'
];

export default function SiteToSiteTransfers() {
  const {
    currentUser,
    sites = [],
    parts = [],
    inventoryUnits = [],
    siteToSiteTransfers = [],
    createSiteToSiteTransfer,
    dispatchSiteToSiteTransfer,
    confirmSiteToSiteReceive,
    updateSiteToSiteTransfer,
    deleteSiteToSiteTransfer,
    autoRefreshData,
    isAutoRefreshing,
    showToast
  } = useApp();

  const role = String(currentUser?.role || '').trim().toLowerCase();
  const isDcOrAdmin = role === 'superadmin' || role === 'admin' || role === 'warehouse_staff' || Boolean(currentUser?.isSuperAdmin);

  const userSite = useMemo(
    () =>
      resolveSite(
        currentUser?.siteId || currentUser?.site_id || currentUser?.siteCode,
        sites,
        currentUser?.siteCode || currentUser?.site_code || currentUser?.siteName
      ),
    [currentUser, sites]
  );

  // Retail branch list (excluding Central DC)
  const retailBranches = useMemo(() => {
    return (sites || [])
      .filter((s) => {
        const code = String(s?.code || '').trim().toUpperCase();
        return !s?.is_dc && code !== 'DC' && code !== 'DC-MDC' && s?.id !== 'site-dc';
      })
      .sort((a, b) => String(a.code || '').localeCompare(String(b.code || '')));
  }, [sites]);

  // Filters
  const [directionTab, setDirectionTab] = useState(isDcOrAdmin ? 'all' : 'incoming'); // all | incoming | outgoing
  const [statusFilter, setStatusFilter] = useState('all'); // all | pending_pickup | in_transit | received_confirmed
  const [siteFilter, setSiteFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Create Transfer Modal
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [originSiteId, setOriginSiteId] = useState('');
  const [destSiteId, setDestSiteId] = useState('');
  const [stockSearch, setStockSearch] = useState('');
  const [selectedUnitsMap, setSelectedUnitsMap] = useState({});
  const [courier, setCourier] = useState('Lalamove');
  const [trackingNumber, setTrackingNumber] = useState('');
  const [transferSlipNumber, setTransferSlipNumber] = useState('');
  const [totalBoxes, setTotalBoxes] = useState(1);
  const [remarks, setRemarks] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Dispatch Modal
  const [dispatchModalTransfer, setDispatchModalTransfer] = useState(null);
  const [dispatchForm, setDispatchForm] = useState({});

  // Confirm Receive Modal
  const [receiveModalTransfer, setReceiveModalTransfer] = useState(null);
  const [receiveForm, setReceiveForm] = useState({});

  // DC Edit Modal
  const [editModalTransfer, setEditModalTransfer] = useState(null);
  const [editForm, setEditForm] = useState({});

  // Details Modal
  const [detailTransfer, setDetailTransfer] = useState(null);

  const matchesUserSite = useCallback((siteId, siteCode) => {
    if (!userSite) return false;
    const uId = String(userSite.id || '').trim().toLowerCase();
    const uCode = String(userSite.code || '').trim().toUpperCase();
    const tId = String(siteId || '').trim().toLowerCase();
    const tCode = String(siteCode || '').trim().toUpperCase();
    return (uId && tId && uId === tId) || (uCode && tCode && uCode === tCode);
  }, [userSite]);

  // Scope visible transfers by role (Branch sees incoming + outgoing involving their site; DC/Admin sees all)
  const scopedTransfers = useMemo(() => {
    const sorted = [...(siteToSiteTransfers || [])].sort((a, b) =>
      String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || ''))
    );
    if (isDcOrAdmin) return sorted;
    return sorted.filter(
      (t) =>
        matchesUserSite(t.origin_site_id, t.origin_site_code) ||
        matchesUserSite(t.destination_site_id, t.destination_site_code)
    );
  }, [siteToSiteTransfers, isDcOrAdmin, matchesUserSite]);

  const metrics = useMemo(() => {
    let pendingPickup = 0;
    let inTransit = 0;
    let received = 0;
    let incomingPending = 0;
    let outgoingActive = 0;

    for (const t of scopedTransfers) {
      const st = normalizeS2SStatus(t.status);
      if (st === S2S_STATUS.PENDING_PICKUP) pendingPickup++;
      else if (st === S2S_STATUS.IN_TRANSIT) inTransit++;
      else if (st === S2S_STATUS.RECEIVED_CONFIRMED) received++;

      if (!isDcOrAdmin) {
        if (matchesUserSite(t.destination_site_id, t.destination_site_code) && st !== S2S_STATUS.RECEIVED_CONFIRMED) {
          incomingPending++;
        }
        if (matchesUserSite(t.origin_site_id, t.origin_site_code) && st !== S2S_STATUS.RECEIVED_CONFIRMED) {
          outgoingActive++;
        }
      }
    }
    return { total: scopedTransfers.length, pendingPickup, inTransit, received, incomingPending, outgoingActive };
  }, [scopedTransfers, isDcOrAdmin, matchesUserSite]);

  const filteredTransfers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return scopedTransfers.filter((t) => {
      const st = normalizeS2SStatus(t.status);
      if (!isDcOrAdmin) {
        if (directionTab === 'incoming' && !matchesUserSite(t.destination_site_id, t.destination_site_code)) return false;
        if (directionTab === 'outgoing' && !matchesUserSite(t.origin_site_id, t.origin_site_code)) return false;
      }
      if (statusFilter !== 'all' && st !== statusFilter) return false;
      if (siteFilter !== 'all' && t.origin_site_code !== siteFilter && t.destination_site_code !== siteFilter) return false;
      if (q) {
        const hay = [
          t.transfer_ref,
          t.origin_site_code,
          t.origin_site_name,
          t.destination_site_code,
          t.destination_site_name,
          t.courier,
          t.tracking_number,
          t.transfer_slip_number,
          t.prepared_by_name,
          t.received_by_name,
          t.remarks,
          ...(t.items || []).flatMap((it) => [it.part_number, it.description, it.model, it.serial_number])
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [scopedTransfers, directionTab, statusFilter, siteFilter, searchQuery, isDcOrAdmin, matchesUserSite]);

  // Available in-stock units for the selected origin branch in the Create modal
  const effectiveOriginId = isDcOrAdmin ? originSiteId : (userSite?.id || '');
  const effectiveOriginSite = useMemo(
    () => (effectiveOriginId ? resolveSite(effectiveOriginId, sites) : null),
    [effectiveOriginId, sites]
  );

  const originAvailableUnits = useMemo(() => {
    if (!effectiveOriginSite) return [];
    const targetId = String(effectiveOriginSite.id || '').trim().toLowerCase();
    const targetCode = String(effectiveOriginSite.code || '').trim().toUpperCase();
    const q = stockSearch.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

    // Exclude serials currently locked in active (non-received, non-cancelled) S2S transfers
    const activeS2sSerials = new Set();
    (siteToSiteTransfers || []).forEach((t) => {
      const st = normalizeS2SStatus(t.status);
      if (st === S2S_STATUS.PENDING_PICKUP || st === S2S_STATUS.IN_TRANSIT) {
        (t.items || []).forEach((it) => {
          const s = String(it?.serial_number || '').trim().toUpperCase();
          if (s) activeS2sSerials.add(s);
        });
      }
    });

    const partsByPn = new Map();
    (parts || []).forEach((p) => {
      const pn = String(p?.part_number || '').trim().toUpperCase();
      if (pn) partsByPn.set(pn, p);
    });

    const out = [];
    const seen = new Set();
    for (const u of inventoryUnits || []) {
      if (!u || u.is_deleted || String(u.status || '').toLowerCase() !== 'in_stock') continue;
      const uSiteId = String(u.current_site_id || u.site_id || '').trim().toLowerCase();
      const uSiteCode = String(u.site_code || '').trim().toUpperCase();
      const isOriginMatch = (targetId && uSiteId === targetId) || (targetCode && uSiteCode === targetCode);
      if (!isOriginMatch) continue;

      const sn = String(u.serial_number || '').trim().toUpperCase();
      if (!sn || seen.has(sn) || activeS2sSerials.has(sn)) continue;
      seen.add(sn);

      const pn = String(u.part_number || '').trim().toUpperCase();
      const cat = partsByPn.get(pn);
      const model = String(u.iphone_model || u.cts_model || cat?.iphone_model || cat?.model || '').trim();
      const desc = String(u.description || cat?.description || '').trim();
      const hay = `${pn} ${model} ${desc} ${sn}`.toLowerCase();
      if (tokens.length > 0 && !tokens.every((tok) => hay.includes(tok))) continue;

      out.push({
        id: u.id,
        unit_id: u.id,
        part_id: u.part_id || cat?.id || null,
        part_number: pn,
        description: desc,
        model,
        serial_number: sn,
        stock_type: u.stock_type || 'MSPI-Owned / C/I REP',
        stocking_price: Number(u.stocking_price || cat?.stocking_price || 0) || 0,
        box_number: 1
      });
    }
    return out;
  }, [effectiveOriginSite, inventoryUnits, parts, siteToSiteTransfers, stockSearch]);

  const selectedUnitsList = useMemo(() => Object.values(selectedUnitsMap), [selectedUnitsMap]);

  const openCreateModal = () => {
    setOriginSiteId(isDcOrAdmin ? (retailBranches[0]?.id || '') : (userSite?.id || ''));
    setDestSiteId('');
    setStockSearch('');
    setSelectedUnitsMap({});
    setCourier('Lalamove');
    setTrackingNumber('');
    setTransferSlipNumber('');
    setTotalBoxes(1);
    setRemarks('');
    setIsCreateOpen(true);
  };

  const toggleSelectUnit = (unit) => {
    setSelectedUnitsMap((prev) => {
      const next = { ...prev };
      if (next[unit.serial_number]) delete next[unit.serial_number];
      else next[unit.serial_number] = unit;
      return next;
    });
  };

  const handleCreateSubmit = async (e) => {
    e.preventDefault();
    if (selectedUnitsList.length === 0) {
      showToast?.('Select at least one part from stock to transfer.', 'warning');
      return;
    }
    if (!destSiteId) {
      showToast?.('Please select a destination branch.', 'warning');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await createSiteToSiteTransfer({
        originSiteId: effectiveOriginId,
        destinationSiteId: destSiteId,
        items: selectedUnitsList,
        courier,
        trackingNumber,
        transferSlipNumber,
        totalBoxes,
        remarks
      });
      if (res?.success && res.transfer) {
        setIsCreateOpen(false);
        // Automatically download the dedicated Site-to-Site Transfer Packing List PDF
        try {
          generateSiteToSitePackingListPDF(res.transfer, { parts });
        } catch (pdfErr) {
          console.warn('S2S PDF generation note:', pdfErr?.message || pdfErr);
        }
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const openDispatchModal = (t) => {
    setDispatchModalTransfer(t);
    setDispatchForm({
      courier: t.courier || 'Lalamove',
      trackingNumber: t.tracking_number || '',
      transferSlipNumber: t.transfer_slip_number || '',
      riderName: t.rider_name || '',
      riderPhone: t.rider_phone || '',
      pickupDate: getTodayDateString()
    });
  };

  const handleDispatchSubmit = async (e) => {
    e.preventDefault();
    if (!dispatchModalTransfer) return;
    setIsSubmitting(true);
    try {
      const res = await dispatchSiteToSiteTransfer(dispatchModalTransfer.id, dispatchForm);
      if (res?.success) setDispatchModalTransfer(null);
    } finally {
      setIsSubmitting(false);
    }
  };

  const openReceiveModal = (t) => {
    setReceiveModalTransfer(t);
    setReceiveForm({
      receivedByName: currentUser?.fullName || currentUser?.name || '',
      receivedDate: getTodayDateString(),
      receivingCondition: 'Good Condition (All parts intact & verified)',
      receivingNotes: `Received from ${t.origin_site_code} via ${t.courier || 'Courier'}`
    });
  };

  const handleReceiveSubmit = async (e) => {
    e.preventDefault();
    if (!receiveModalTransfer) return;
    if (!String(receiveForm.receivedByName || '').trim()) {
      showToast?.('Please enter the name of the receiving staff.', 'warning');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await confirmSiteToSiteReceive(receiveModalTransfer.id, receiveForm);
      if (res?.success) setReceiveModalTransfer(null);
    } finally {
      setIsSubmitting(false);
    }
  };

  const openEditModal = (t) => {
    setEditModalTransfer(t);
    setEditForm({
      destination_site_id: t.destination_site_id || '',
      courier: t.courier || 'Lalamove',
      tracking_number: t.tracking_number || '',
      transfer_slip_number: t.transfer_slip_number || '',
      rider_name: t.rider_name || '',
      pickup_date: t.pickup_date || '',
      total_boxes: t.total_boxes || 1,
      status: normalizeS2SStatus(t.status),
      remarks: t.remarks || ''
    });
  };

  const handleEditSubmit = async (e) => {
    e.preventDefault();
    if (!editModalTransfer) return;
    setIsSubmitting(true);
    try {
      const res = await updateSiteToSiteTransfer(editModalTransfer.id, editForm);
      if (res?.success) setEditModalTransfer(null);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteTransfer = async (t) => {
    const isReceived = normalizeS2SStatus(t.status) === S2S_STATUS.RECEIVED_CONFIRMED;
    const msg = isReceived
      ? `Delete Site-to-Site Transfer ${t.transfer_ref} (${t.origin_site_code} → ${t.destination_site_code})?\n\nParts will be restored back to ${t.origin_site_code} Stock On Hand.`
      : `Delete Site-to-Site Transfer ${t.transfer_ref} (${t.origin_site_code} → ${t.destination_site_code}) and return the reserved part(s) back to ${t.origin_site_code} Stock On Hand?`;
    if (!window.confirm(msg)) return;
    await deleteSiteToSiteTransfer(t.id, { restoreOriginStock: true });
  };

  const handleDownloadPdf = (t) => {
    try {
      generateSiteToSitePackingListPDF(t, { parts });
    } catch (err) {
      console.error('Failed to generate Site-to-Site PDF:', err);
      showToast?.(`Could not generate PDF: ${err?.message || 'Unknown error'}`, 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Hero Banner — Distinct Indigo Site-to-Site Identity */}
      <div
        style={{
          background: 'linear-gradient(135deg, #1e1b4b 0%, #312e81 55%, #4338ca 100%)',
          borderRadius: '14px',
          padding: '20px 24px',
          color: '#ffffff',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '14px',
          boxShadow: '0 10px 25px -10px rgba(49, 46, 129, 0.45)'
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={{ background: 'rgba(255,255,255,0.15)', padding: '8px', borderRadius: '10px', display: 'flex' }}>
              <ArrowLeftRight size={20} color="#c7d2fe" />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 800, color: '#ffffff' }}>
                  Site-to-Site Part Transfers
                </h2>
                <span
                  style={{
                    fontSize: '10.5px',
                    fontWeight: 700,
                    padding: '2px 9px',
                    borderRadius: '999px',
                    background: 'rgba(199, 210, 254, 0.2)',
                    border: '1px solid rgba(199, 210, 254, 0.4)',
                    color: '#e0e7ff'
                  }}
                >
                  {isDcOrAdmin ? 'DC / SUPERADMIN FULL CONTROL' : `${userSite?.code || 'BRANCH'} PORTAL`}
                </span>
              </div>
              <p style={{ margin: '4px 0 0', fontSize: '12.5px', color: '#c7d2fe' }}>
                Direct inter-branch part transfers with dedicated Site-to-Site Packing Lists (STS#), live courier tracking, and automatic Stock On Hand updates upon receipt.
              </p>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => autoRefreshData?.({ silent: false })}
            disabled={isAutoRefreshing}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '9px 14px',
              borderRadius: '9px',
              border: '1px solid rgba(255,255,255,0.28)',
              background: 'rgba(255,255,255,0.1)',
              color: '#ffffff',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            <RefreshCw size={14} className={isAutoRefreshing ? 'animate-spin' : ''} />
            Sync
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              padding: '9px 16px',
              borderRadius: '9px',
              border: 'none',
              background: '#ffffff',
              color: '#312e81',
              fontSize: '12.5px',
              fontWeight: 800,
              cursor: 'pointer',
              boxShadow: '0 4px 12px rgba(0,0,0,0.15)'
            }}
          >
            <Plus size={15} />
            Initiate Site-to-Site Transfer
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' }}>
        <div
          onClick={() => setStatusFilter('all')}
          className="card"
          style={{
            padding: '14px 16px',
            cursor: 'pointer',
            border: statusFilter === 'all' ? '1.5px solid #4338ca' : '1px solid #e2e8f0'
          }}
        >
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Total S2S Transfers</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#1e1b4b', marginTop: '4px' }}>{metrics.total}</div>
          <div style={{ fontSize: '11px', color: '#64748b' }}>Dedicated STS# manifests</div>
        </div>
        <div
          onClick={() => setStatusFilter(S2S_STATUS.PENDING_PICKUP)}
          className="card"
          style={{
            padding: '14px 16px',
            cursor: 'pointer',
            border: statusFilter === S2S_STATUS.PENDING_PICKUP ? '1.5px solid #d97706' : '1px solid #e2e8f0'
          }}
        >
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#b45309', textTransform: 'uppercase' }}>Ready for Pickup</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#b45309', marginTop: '4px' }}>{metrics.pendingPickup}</div>
          <div style={{ fontSize: '11px', color: '#64748b' }}>Packed at sending branch</div>
        </div>
        <div
          onClick={() => setStatusFilter(S2S_STATUS.IN_TRANSIT)}
          className="card"
          style={{
            padding: '14px 16px',
            cursor: 'pointer',
            border: statusFilter === S2S_STATUS.IN_TRANSIT ? '1.5px solid #0284c7' : '1px solid #e2e8f0'
          }}
        >
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#0369a1', textTransform: 'uppercase' }}>In Transit</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#0369a1', marginTop: '4px' }}>{metrics.inTransit}</div>
          <div style={{ fontSize: '11px', color: '#64748b' }}>En route to destination site</div>
        </div>
        <div
          onClick={() => setStatusFilter(S2S_STATUS.RECEIVED_CONFIRMED)}
          className="card"
          style={{
            padding: '14px 16px',
            cursor: 'pointer',
            border: statusFilter === S2S_STATUS.RECEIVED_CONFIRMED ? '1.5px solid #059669' : '1px solid #e2e8f0'
          }}
        >
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#047857', textTransform: 'uppercase' }}>Received Confirmed</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#047857', marginTop: '4px' }}>{metrics.received}</div>
          <div style={{ fontSize: '11px', color: '#64748b' }}>Added to receiver stock</div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="card" style={{ padding: '14px 16px', display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {!isDcOrAdmin && (
            <div style={{ display: 'inline-flex', background: '#f1f5f9', padding: '3px', borderRadius: '8px', gap: '3px' }}>
              {[
                { id: 'incoming', label: `Incoming to ${userSite?.code || 'Site'}`, count: metrics.incomingPending },
                { id: 'outgoing', label: `Outgoing from ${userSite?.code || 'Site'}`, count: metrics.outgoingActive },
                { id: 'all', label: 'All Site Transfers', count: metrics.total }
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDirectionTab(tab.id)}
                  style={{
                    border: 'none',
                    padding: '6px 12px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: directionTab === tab.id ? '#4338ca' : 'transparent',
                    color: directionTab === tab.id ? '#ffffff' : '#475569'
                  }}
                >
                  {tab.label} {tab.count > 0 ? `(${tab.count})` : ''}
                </button>
              ))}
            </div>
          )}

          {isDcOrAdmin && (
            <select
              className="form-input"
              value={siteFilter}
              onChange={(e) => setSiteFilter(e.target.value)}
              style={{ width: 'auto', minWidth: '170px', fontSize: '12px', padding: '7px 10px' }}
            >
              <option value="all">All Branches</option>
              {retailBranches.map((b) => (
                <option key={b.id} value={b.code}>{b.code} — {b.name}</option>
              ))}
            </select>
          )}

          <select
            className="form-input"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ width: 'auto', minWidth: '155px', fontSize: '12px', padding: '7px 10px' }}
          >
            <option value="all">All Statuses</option>
            <option value={S2S_STATUS.PENDING_PICKUP}>Ready for Pickup</option>
            <option value={S2S_STATUS.IN_TRANSIT}>In Transit</option>
            <option value={S2S_STATUS.RECEIVED_CONFIRMED}>Received Confirmed</option>
          </select>
        </div>

        <div style={{ position: 'relative', minWidth: '250px', flex: '1 1 250px', maxWidth: '380px' }}>
          <Search size={14} color="#64748b" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
          <input
            type="text"
            className="form-input"
            placeholder="Search STS ref, part #, serial, branch, courier..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={{ paddingLeft: '32px', fontSize: '12px', paddingTop: '7px', paddingBottom: '7px' }}
          />
        </div>
      </div>

      {/* Transfers Table */}
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '11px', color: '#475569', textTransform: 'uppercase' }}>
                <th style={{ padding: '12px 14px' }}>Transfer Ref</th>
                <th style={{ padding: '12px 14px' }}>Route (From → To)</th>
                <th style={{ padding: '12px 14px' }}>Parts &amp; Serials</th>
                <th style={{ padding: '12px 14px' }}>Pickup &amp; Receive Dates</th>
                <th style={{ padding: '12px 14px' }}>Courier &amp; Tracking</th>
                <th style={{ padding: '12px 14px' }}>Status</th>
                <th style={{ padding: '12px 14px', textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredTransfers.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ padding: '44px 16px', textAlign: 'center', color: '#64748b' }}>
                    <Package size={28} color="#94a3b8" style={{ marginBottom: '8px' }} />
                    <div style={{ fontWeight: 700, color: '#334155', fontSize: '13.5px' }}>
                      No Site-to-Site transfers found
                    </div>
                    <div style={{ fontSize: '12px', marginTop: '4px' }}>
                      Click <strong>Initiate Site-to-Site Transfer</strong> to send parts directly to another branch and generate a Site-to-Site Packing List.
                    </div>
                  </td>
                </tr>
              ) : (
                filteredTransfers.map((t) => {
                  const st = normalizeS2SStatus(t.status);
                  const meta = getS2SStatusMeta(st);
                  const isOriginUser = matchesUserSite(t.origin_site_id, t.origin_site_code);
                  const isDestUser = matchesUserSite(t.destination_site_id, t.destination_site_code);
                  const canDispatch = (isOriginUser || isDcOrAdmin) && st === S2S_STATUS.PENDING_PICKUP;
                  const canConfirmReceive = (isDestUser || isDcOrAdmin) && st !== S2S_STATUS.RECEIVED_CONFIRMED && st !== S2S_STATUS.CANCELLED;

                  return (
                    <tr key={t.id} style={{ borderBottom: '1px solid #f1f5f9', fontSize: '12.5px' }}>
                      <td style={{ padding: '12px 14px', verticalAlign: 'middle' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <strong style={{ color: '#312e81', fontFamily: 'monospace', fontSize: '13px' }}>{t.transfer_ref}</strong>
                          <span style={{ fontSize: '9.5px', fontWeight: 800, padding: '1px 6px', borderRadius: '4px', background: '#eef2ff', color: '#4338ca', border: '1px solid #c7d2fe' }}>
                            S2S
                          </span>
                        </div>
                        <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                          By: {t.prepared_by_name || 'Branch Staff'}
                        </div>
                        {t.transfer_slip_number && (
                          <div style={{ fontSize: '10.5px', color: '#0369a1', fontWeight: 600 }}>TS: {t.transfer_slip_number}</div>
                        )}
                      </td>

                      <td style={{ padding: '12px 14px', verticalAlign: 'middle' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}>
                          <span style={{ padding: '2px 7px', borderRadius: '5px', background: '#f1f5f9', color: '#0f172a', fontSize: '11.5px' }}>
                            {t.origin_site_code}
                          </span>
                          <ArrowRight size={13} color="#6366f1" />
                          <span style={{ padding: '2px 7px', borderRadius: '5px', background: '#eef2ff', color: '#3730a3', border: '1px solid #c7d2fe', fontSize: '11.5px' }}>
                            {t.destination_site_code}
                          </span>
                        </div>
                        <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '3px' }}>
                          {t.origin_site_name} → {t.destination_site_name}
                        </div>
                      </td>

                      <td style={{ padding: '12px 14px', verticalAlign: 'middle', maxWidth: '240px' }}>
                        <div style={{ fontWeight: 700, color: '#0f172a' }}>
                          {(t.items || []).length} unit{(t.items || []).length === 1 ? '' : 's'} · {t.total_boxes || 1} box
                        </div>
                        {(t.items || []).slice(0, 2).map((it, idx) => (
                          <div key={idx} style={{ fontSize: '11px', color: '#475569', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            <strong>{it.part_number}</strong> · <span style={{ fontFamily: 'monospace', color: '#4338ca' }}>{it.serial_number}</span>
                          </div>
                        ))}
                        {(t.items || []).length > 2 && (
                          <div style={{ fontSize: '10.5px', color: '#6366f1', fontWeight: 600 }}>
                            +{(t.items || []).length - 2} more part(s)
                          </div>
                        )}
                      </td>

                      <td style={{ padding: '12px 14px', verticalAlign: 'middle' }}>
                        <div style={{ fontSize: '11.5px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <span style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Pickup:</span>
                          {st === S2S_STATUS.PENDING_PICKUP ? (
                            <span style={{ color: '#d97706', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                              <Clock size={11} /> Pending Pickup
                            </span>
                          ) : (
                            <strong style={{ color: '#0f172a' }}>{t.pickup_date || (t.dispatched_at ? String(t.dispatched_at).substring(0, 10) : '—')}</strong>
                          )}
                        </div>
                        {st === S2S_STATUS.RECEIVED_CONFIRMED && (
                          <div style={{ marginTop: '3px', display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 6px', borderRadius: '4px', background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', fontSize: '10.5px', fontWeight: 600 }}>
                            <CheckCircle2 size={11} /> Recv: {t.received_date || 'Confirmed'} ({t.received_by_name})
                          </div>
                        )}
                      </td>

                      <td style={{ padding: '12px 14px', verticalAlign: 'middle' }}>
                        <div style={{ fontWeight: 600, color: '#0f172a' }}>{t.courier || 'Lalamove'}</div>
                        <div style={{ fontSize: '11px', color: t.tracking_number ? '#0369a1' : '#94a3b8', fontFamily: t.tracking_number ? 'monospace' : 'inherit' }}>
                          {t.tracking_number || 'No Tracking #'}
                        </div>
                        {t.rider_name && <div style={{ fontSize: '10.5px', color: '#64748b' }}>Rider: {t.rider_name}</div>}
                      </td>

                      <td style={{ padding: '12px 14px', verticalAlign: 'middle' }}>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '3px 9px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700,
                            background: meta.bg,
                            color: meta.color,
                            border: `1px solid ${meta.border}`,
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {st === S2S_STATUS.IN_TRANSIT && <Truck size={11} />}
                          {st === S2S_STATUS.RECEIVED_CONFIRMED && <CheckCircle2 size={11} />}
                          {st === S2S_STATUS.PENDING_PICKUP && <Clock size={11} />}
                          {meta.label}
                        </span>
                      </td>

                      <td style={{ padding: '12px 14px', verticalAlign: 'middle', textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '5px 8px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                            onClick={() => handleDownloadPdf(t)}
                            title="Download Site-to-Site Packing List PDF"
                          >
                            <Download size={12} /> PDF
                          </button>

                          {canDispatch && (
                            <button
                              type="button"
                              style={{
                                padding: '5px 9px',
                                fontSize: '11px',
                                fontWeight: 700,
                                borderRadius: '6px',
                                border: 'none',
                                background: '#d97706',
                                color: '#ffffff',
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                              onClick={() => openDispatchModal(t)}
                            >
                              <Send size={11} /> Dispatch
                            </button>
                          )}

                          {canConfirmReceive && (
                            <button
                              type="button"
                              style={{
                                padding: '5px 9px',
                                fontSize: '11px',
                                fontWeight: 700,
                                borderRadius: '6px',
                                border: 'none',
                                background: '#059669',
                                color: '#ffffff',
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                              onClick={() => openReceiveModal(t)}
                            >
                              <PackageCheck size={12} /> Confirm Receipt
                            </button>
                          )}

                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '5px 8px', fontSize: '11px' }}
                            onClick={() => setDetailTransfer(t)}
                          >
                            Details
                          </button>

                          {isDcOrAdmin && (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ padding: '5px 7px', fontSize: '11px' }}
                                onClick={() => openEditModal(t)}
                                title="DC Admin Edit"
                              >
                                <Edit3 size={12} />
                              </button>
                              <button
                                type="button"
                                style={{
                                  padding: '5px 7px',
                                  borderRadius: '6px',
                                  border: '1px solid #fecaca',
                                  background: '#fef2f2',
                                  color: '#dc2626',
                                  cursor: 'pointer'
                                }}
                                onClick={() => handleDeleteTransfer(t)}
                                title="DC Admin Delete & Restore Stock"
                              >
                                <Trash2 size={12} />
                              </button>
                            </>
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

      {/* ── MODAL 1: INITIATE SITE-TO-SITE TRANSFER (no accidental outside-click close) ── */}
      {isCreateOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(5px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999,
            padding: '16px'
          }}
        >
          <div className="card" style={{ maxWidth: '740px', width: '100%', maxHeight: '92vh', overflowY: 'auto', padding: '22px', borderRadius: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingBottom: '12px', marginBottom: '14px', borderBottom: '1px solid #e2e8f0' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: '#eef2ff', padding: '8px', borderRadius: '10px', display: 'flex' }}>
                  <ArrowLeftRight size={18} color="#4338ca" />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#1e1b4b' }}>
                    Initiate Site-to-Site Part Transfer
                  </h3>
                  <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                    Generates a dedicated Site-to-Site Packing List (STS#) separate from DC Packing Lists
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateOpen(false)}
                style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '28px', height: '28px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
              >
                <X size={15} />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '14px' }}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">From Branch (Sending Site) *</label>
                  {isDcOrAdmin ? (
                    <select
                      className="form-input"
                      value={originSiteId}
                      onChange={(e) => {
                        setOriginSiteId(e.target.value);
                        setSelectedUnitsMap({});
                      }}
                      required
                    >
                      <option value="">-- Select Origin Branch --</option>
                      {retailBranches.map((b) => (
                        <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      className="form-input"
                      value={`${userSite?.code || ''} — ${userSite?.name || ''}`}
                      readOnly
                      style={{ background: '#f8fafc', fontWeight: 700, color: '#1e293b' }}
                    />
                  )}
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">To Branch (Receiving Site) *</label>
                  <select
                    className="form-input"
                    value={destSiteId}
                    onChange={(e) => setDestSiteId(e.target.value)}
                    required
                  >
                    <option value="">-- Select Receiving Branch --</option>
                    {retailBranches
                      .filter((b) => String(b.id) !== String(effectiveOriginId))
                      .map((b) => (
                        <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
                      ))}
                  </select>
                </div>
              </div>

              {/* Search & Select Origin Branch Stock */}
              <div className="form-group" style={{ marginBottom: '14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <label className="form-label" style={{ margin: 0 }}>
                    Select Part(s) from {effectiveOriginSite?.code || 'Origin'} Available Stock *
                  </label>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: '#4338ca', background: '#eef2ff', padding: '2px 8px', borderRadius: '999px' }}>
                    {selectedUnitsList.length} selected · {originAvailableUnits.length} available
                  </span>
                </div>

                <div style={{ position: 'relative', marginBottom: '8px' }}>
                  <Search size={14} color="#64748b" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Search by part number, model (e.g. iPhone 13 battery), or serial..."
                    value={stockSearch}
                    onChange={(e) => setStockSearch(e.target.value)}
                    style={{ paddingLeft: '32px', fontSize: '12.5px' }}
                  />
                </div>

                <div
                  style={{
                    border: '1px solid #e2e8f0',
                    borderRadius: '8px',
                    maxHeight: '200px',
                    overflowY: 'auto',
                    padding: '6px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    background: '#ffffff'
                  }}
                >
                  {originAvailableUnits.length === 0 ? (
                    <div style={{ padding: '18px', textAlign: 'center', fontSize: '12px', color: '#64748b' }}>
                      No matching in-stock parts found for {effectiveOriginSite?.code || 'this branch'}.
                    </div>
                  ) : (
                    originAvailableUnits.slice(0, 80).map((u) => {
                      const checked = Boolean(selectedUnitsMap[u.serial_number]);
                      return (
                        <div
                          key={u.serial_number}
                          onClick={() => toggleSelectUnit(u)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '8px 10px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            border: checked ? '1.5px solid #4338ca' : '1px solid #f1f5f9',
                            background: checked ? '#eef2ff' : '#ffffff'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '9px', minWidth: 0 }}>
                            <div
                              style={{
                                width: '17px',
                                height: '17px',
                                borderRadius: '4px',
                                border: checked ? '1.5px solid #4338ca' : '1.5px solid #94a3b8',
                                background: checked ? '#4338ca' : '#ffffff',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: '#ffffff',
                                flexShrink: 0
                              }}
                            >
                              {checked && <Check size={11} strokeWidth={3} />}
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                <strong style={{ fontSize: '12px', fontFamily: 'monospace', color: '#0f172a' }}>{u.part_number}</strong>
                                {u.model && (
                                  <span style={{ fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: '4px', background: '#e0f2fe', color: '#0369a1' }}>
                                    {u.model}
                                  </span>
                                )}
                                <span style={{ fontSize: '11.5px', fontFamily: 'monospace', fontWeight: 700, color: '#4338ca' }}>
                                  {u.serial_number}
                                </span>
                              </div>
                              <div style={{ fontSize: '11px', color: '#475569', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {u.description}
                              </div>
                            </div>
                          </div>
                          {u.stocking_price > 0 && (
                            <span style={{ fontSize: '11px', fontWeight: 700, color: '#0f172a', marginLeft: '8px', whiteSpace: 'nowrap' }}>
                              ${u.stocking_price.toFixed(2)}
                            </span>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Logistics Details */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px', marginBottom: '12px' }}>
                <div>
                  <label className="form-label">Courier / Mode *</label>
                  <select className="form-input" value={courier} onChange={(e) => setCourier(e.target.value)}>
                    {COURIER_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <label className="form-label">Tracking / Waybill #</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Optional (or add on dispatch)"
                    value={trackingNumber}
                    onChange={(e) => setTrackingNumber(e.target.value)}
                  />
                </div>
                <div>
                  <label className="form-label">Transfer Slip #</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Optional TS #"
                    value={transferSlipNumber}
                    onChange={(e) => setTransferSlipNumber(e.target.value)}
                  />
                </div>
                <div>
                  <label className="form-label">Total Boxes</label>
                  <input
                    type="number"
                    min="1"
                    className="form-input"
                    value={totalBoxes}
                    onChange={(e) => setTotalBoxes(Math.max(1, Number(e.target.value) || 1))}
                  />
                </div>
              </div>

              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label className="form-label">Remarks / Request Reference</label>
                <textarea
                  className="form-input"
                  rows="2"
                  placeholder="e.g. Requested by NES via PM for urgent customer repair"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setIsCreateOpen(false)} disabled={isSubmitting}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || selectedUnitsList.length === 0 || !destSiteId}
                  style={{
                    padding: '9px 16px',
                    borderRadius: '8px',
                    border: 'none',
                    background: '#4338ca',
                    color: '#ffffff',
                    fontWeight: 700,
                    fontSize: '12.5px',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <Download size={14} />
                  {isSubmitting ? 'Creating...' : 'Create Transfer & Download S2S Packing List'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL 2: MARK DISPATCHED / COURIER PICKUP ── */}
      {dispatchModalTransfer && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.65)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: '16px' }}>
          <div className="card" style={{ maxWidth: '480px', width: '100%', padding: '20px', borderRadius: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 800 }}>
                Confirm Courier Pickup — {dispatchModalTransfer.transfer_ref}
              </h3>
              <button type="button" onClick={() => setDispatchModalTransfer(null)} style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '26px', height: '26px', cursor: 'pointer' }}>
                <X size={14} />
              </button>
            </div>
            <form onSubmit={handleDispatchSubmit}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label className="form-label">Courier</label>
                  <select className="form-input" value={dispatchForm.courier} onChange={(e) => setDispatchForm({ ...dispatchForm, courier: e.target.value })}>
                    {COURIER_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <label className="form-label">Pickup Date *</label>
                  <input type="date" className="form-input" value={dispatchForm.pickupDate} onChange={(e) => setDispatchForm({ ...dispatchForm, pickupDate: e.target.value })} required />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label className="form-label">Tracking / Waybill #</label>
                  <input type="text" className="form-input" value={dispatchForm.trackingNumber} onChange={(e) => setDispatchForm({ ...dispatchForm, trackingNumber: e.target.value })} placeholder="Booking / Waybill #" />
                </div>
                <div>
                  <label className="form-label">Transfer Slip #</label>
                  <input type="text" className="form-input" value={dispatchForm.transferSlipNumber} onChange={(e) => setDispatchForm({ ...dispatchForm, transferSlipNumber: e.target.value })} placeholder="TS #" />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '16px' }}>
                <div>
                  <label className="form-label">Rider / Courier Name</label>
                  <input type="text" className="form-input" value={dispatchForm.riderName} onChange={(e) => setDispatchForm({ ...dispatchForm, riderName: e.target.value })} placeholder="Rider full name" />
                </div>
                <div>
                  <label className="form-label">Rider Contact #</label>
                  <input type="text" className="form-input" value={dispatchForm.riderPhone} onChange={(e) => setDispatchForm({ ...dispatchForm, riderPhone: e.target.value })} placeholder="Optional phone" />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setDispatchModalTransfer(null)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={isSubmitting} style={{ background: '#d97706', borderColor: '#d97706' }}>
                  {isSubmitting ? 'Updating...' : 'Mark In Transit'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL 3: CONFIRM SITE RECEIPT ── */}
      {receiveModalTransfer && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.65)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: '16px' }}>
          <div className="card" style={{ maxWidth: '500px', width: '100%', padding: '20px', borderRadius: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: '#065f46' }}>
                  Confirm Receipt — {receiveModalTransfer.transfer_ref}
                </h3>
                <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                  {receiveModalTransfer.origin_site_code} → {receiveModalTransfer.destination_site_code} · {(receiveModalTransfer.items || []).length} unit(s) will be added to {receiveModalTransfer.destination_site_code} Stock On Hand
                </div>
              </div>
              <button type="button" onClick={() => setReceiveModalTransfer(null)} style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '26px', height: '26px', cursor: 'pointer' }}>
                <X size={14} />
              </button>
            </div>
            <form onSubmit={handleReceiveSubmit}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label className="form-label">Received By (Staff Name) *</label>
                  <input type="text" className="form-input" value={receiveForm.receivedByName} onChange={(e) => setReceiveForm({ ...receiveForm, receivedByName: e.target.value })} required />
                </div>
                <div>
                  <label className="form-label">Date Received *</label>
                  <input type="date" className="form-input" value={receiveForm.receivedDate} onChange={(e) => setReceiveForm({ ...receiveForm, receivedDate: e.target.value })} required />
                </div>
              </div>
              <div className="form-group" style={{ marginBottom: '10px' }}>
                <label className="form-label">Package Condition</label>
                <select className="form-input" value={receiveForm.receivingCondition} onChange={(e) => setReceiveForm({ ...receiveForm, receivingCondition: e.target.value })}>
                  <option value="Good Condition (All parts intact & verified)">Good Condition (All parts intact &amp; verified)</option>
                  <option value="Opened Seal / Verified Working">Opened Seal / Verified Working</option>
                  <option value="Discrepancy Noted (See Remarks)">Discrepancy Noted (See Remarks)</option>
                </select>
              </div>
              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label className="form-label">Receiving Notes</label>
                <textarea className="form-input" rows="2" value={receiveForm.receivingNotes} onChange={(e) => setReceiveForm({ ...receiveForm, receivingNotes: e.target.value })} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setReceiveModalTransfer(null)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={isSubmitting} style={{ background: '#059669', borderColor: '#059669' }}>
                  {isSubmitting ? 'Confirming...' : 'Confirm & Add to Stock On Hand'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL 4: DC ADMIN EDIT TRANSFER ── */}
      {editModalTransfer && isDcOrAdmin && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.65)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: '16px' }}>
          <div className="card" style={{ maxWidth: '520px', width: '100%', padding: '20px', borderRadius: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 800 }}>
                Edit Transfer — {editModalTransfer.transfer_ref}
              </h3>
              <button type="button" onClick={() => setEditModalTransfer(null)} style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '26px', height: '26px', cursor: 'pointer' }}>
                <X size={14} />
              </button>
            </div>
            <form onSubmit={handleEditSubmit}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label className="form-label">Destination Site</label>
                  <select className="form-input" value={editForm.destination_site_id} onChange={(e) => setEditForm({ ...editForm, destination_site_id: e.target.value })}>
                    {retailBranches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="form-label">Status</label>
                  <select className="form-input" value={editForm.status} onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}>
                    <option value={S2S_STATUS.PENDING_PICKUP}>Ready for Pickup</option>
                    <option value={S2S_STATUS.IN_TRANSIT}>In Transit</option>
                    <option value={S2S_STATUS.RECEIVED_CONFIRMED}>Received Confirmed</option>
                  </select>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label className="form-label">Courier</label>
                  <select className="form-input" value={editForm.courier} onChange={(e) => setEditForm({ ...editForm, courier: e.target.value })}>
                    {COURIER_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <label className="form-label">Tracking #</label>
                  <input type="text" className="form-input" value={editForm.tracking_number} onChange={(e) => setEditForm({ ...editForm, tracking_number: e.target.value })} />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label className="form-label">Transfer Slip #</label>
                  <input type="text" className="form-input" value={editForm.transfer_slip_number} onChange={(e) => setEditForm({ ...editForm, transfer_slip_number: e.target.value })} />
                </div>
                <div>
                  <label className="form-label">Pickup Date</label>
                  <input type="date" className="form-input" value={editForm.pickup_date} onChange={(e) => setEditForm({ ...editForm, pickup_date: e.target.value })} />
                </div>
                <div>
                  <label className="form-label">Total Boxes</label>
                  <input type="number" min="1" className="form-input" value={editForm.total_boxes} onChange={(e) => setEditForm({ ...editForm, total_boxes: Number(e.target.value) || 1 })} />
                </div>
              </div>
              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label className="form-label">Remarks</label>
                <textarea className="form-input" rows="2" value={editForm.remarks} onChange={(e) => setEditForm({ ...editForm, remarks: e.target.value })} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setEditModalTransfer(null)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={isSubmitting} style={{ background: '#4338ca', borderColor: '#4338ca' }}>
                  {isSubmitting ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL 5: TRANSFER DETAILS ── */}
      {detailTransfer && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.65)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: '16px' }}>
          <div className="card" style={{ maxWidth: '640px', width: '100%', maxHeight: '88vh', overflowY: 'auto', padding: '20px', borderRadius: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingBottom: '10px', marginBottom: '12px', borderBottom: '1px solid #e2e8f0' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#1e1b4b' }}>
                  {detailTransfer.transfer_ref} — {detailTransfer.origin_site_code} → {detailTransfer.destination_site_code}
                </h3>
                <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                  Prepared by {detailTransfer.prepared_by_name} · Courier: {detailTransfer.courier || 'Lalamove'}
                </div>
              </div>
              <button type="button" onClick={() => setDetailTransfer(null)} style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '28px', height: '28px', cursor: 'pointer' }}>
                <X size={15} />
              </button>
            </div>

            <div style={{ overflowX: 'auto', marginBottom: '12px' }}>
              <table className="data-table" style={{ width: '100%', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: '#eef2ff', color: '#312e81' }}>
                    <th style={{ padding: '8px' }}>#</th>
                    <th style={{ padding: '8px', textAlign: 'left' }}>Part Number</th>
                    <th style={{ padding: '8px', textAlign: 'left' }}>Description / Model</th>
                    <th style={{ padding: '8px' }}>Serial Number</th>
                  </tr>
                </thead>
                <tbody>
                  {(detailTransfer.items || []).map((it, idx) => (
                    <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '8px', textAlign: 'center' }}>{idx + 1}</td>
                      <td style={{ padding: '8px', fontWeight: 700, fontFamily: 'monospace' }}>{it.part_number}</td>
                      <td style={{ padding: '8px' }}>
                        <div>{it.description}</div>
                        {it.model && <div style={{ fontSize: '10.5px', color: '#64748b' }}>{it.model}</div>}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center', fontFamily: 'monospace', fontWeight: 700, color: '#4338ca' }}>
                        {it.serial_number}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {detailTransfer.remarks && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', background: '#f8fafc', fontSize: '12px', marginBottom: '12px' }}>
                <strong>Remarks:</strong> {detailTransfer.remarks}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button type="button" className="btn btn-secondary" onClick={() => handleDownloadPdf(detailTransfer)}>
                <Download size={13} /> Download S2S Packing List PDF
              </button>
              <button type="button" className="btn btn-primary" onClick={() => setDetailTransfer(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

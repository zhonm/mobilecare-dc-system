import { useState } from 'react';
import { useApp } from '../context/AppContext';
import {
  X,
  Copy,
  Check,
  Building2,
  Calendar,
  Wrench,
  Truck,
  CheckCircle2,
  Clock,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Barcode,
  History,
  MapPin
} from 'lucide-react';
import MovementHistoryModal from './MovementHistoryModal.jsx';
import { analyzeSerialAnomaly } from '../utils/serialAnomalyDetector.js';
import { sanitizeMovementHistory } from '../services/transferHistoryService.js';

export default function SerialDossierModal({
  serialDetails,
  onClose,
  onNavigateTab: propNavigateTab
}) {
  const { setActiveTab } = useApp?.() || {};
  const onNavigateTab = propNavigateTab || setActiveTab;
  const [copied, setCopied] = useState(false);
  const [showMovementHistoryModal, setShowMovementHistoryModal] = useState(false);

  if (!serialDetails) return null;

  const handleCopy = async () => {
    if (navigator?.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(serialDetails.serialNumber);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch (err) {
        console.warn('Clipboard write error:', err);
      }
    }
  };

  const badgeStyles = {
    dc: { background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd' },
    site: { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' },
    transit: { background: '#fef3c7', color: '#b45309', border: '1px solid #fde68a' },
    used: { background: '#ede9fe', color: '#6d28d9', border: '1px solid #ddd6fe' }
  };

  const currentBadgeStyle = badgeStyles[serialDetails.statusBadgeType] || badgeStyles.dc;
  const serialAnomaly = analyzeSerialAnomaly(serialDetails.serialNumber);
  const safeMovementSites = sanitizeMovementHistory(serialDetails.movementHistory || serialDetails.movement_history, serialDetails);
  const safeMovementTrail = safeMovementSites.length > 0
    ? safeMovementSites.join(' → ')
    : (serialDetails.isDcSite ? 'DC' : `${serialDetails.siteCode || 'SITE'}`);
  const originDisplayName = serialDetails.ctsOriginSite || serialDetails.originSiteName || serialDetails.originSiteCode || (safeMovementSites[0] || (serialDetails.isDcSite ? 'Distribution Center (DC-MDC)' : serialDetails.siteName));
  const originSourceLabel = serialDetails.originSourceType || (serialDetails.isCts ? 'CTS Origin Branch' : 'Initial Stock');

  return (
    <div
      className="modal-backdrop"
      style={{
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(15, 23, 42, 0.75)',
        backdropFilter: 'blur(4px)',
        padding: '16px'
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-content"
        style={{
          width: '100%',
          maxWidth: '680px',
          maxHeight: '90vh',
          overflowY: 'auto',
          padding: '24px',
          position: 'relative'
        }}
      >
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1px solid #f1f5f9', paddingBottom: '14px', marginBottom: '18px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
              <div style={{ padding: '4px 8px', borderRadius: '6px', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', ...currentBadgeStyle }}>
                {serialDetails.statusBadgeLabel}
              </div>
              {serialAnomaly.isAnomaly ? (
                <span className="badge" style={{ fontSize: '11px', background: '#fef2f2', color: '#b91c1c', border: '1px solid #fca5a5', fontWeight: 800 }}>
                  <ShieldAlert size={12} style={{ display: 'inline', marginRight: '3px', verticalAlign: 'text-bottom' }} color="#dc2626" />
                  Unusual Serial: {serialAnomaly.label}
                </span>
              ) : (
                <span className="badge" style={{ fontSize: '11px', background: '#f8fafc', color: '#475569', border: '1px solid #e2e8f0' }}>
                  <ShieldCheck size={12} style={{ display: 'inline', marginRight: '3px', verticalAlign: 'text-bottom' }} color="#0284c7" />
                  Apple Genuine Part
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 800, color: serialAnomaly.isAnomaly ? '#991b1b' : '#0f172a', fontFamily: 'var(--font-sans)', wordBreak: 'break-all' }}>
                {serialDetails.serialNumber}
              </h2>
              <button
                type="button"
                onClick={handleCopy}
                style={{
                  border: '1px solid #cbd5e1',
                  background: copied ? '#dcfce7' : '#f8fafc',
                  color: copied ? '#15803d' : '#64748b',
                  borderRadius: '6px',
                  padding: '4px 8px',
                  cursor: 'pointer',
                  fontSize: '11px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                  fontWeight: 600,
                  transition: 'all 0.15s ease'
                }}
                title="Copy Serial Number"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <p style={{ margin: '4px 0 0', fontSize: '13px', color: '#334155', fontWeight: 600 }}>
              {serialDetails.partNumber} &bull; {serialDetails.description} ({serialDetails.iphoneModel})
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            style={{
              border: 'none',
              background: '#f1f5f9',
              color: '#64748b',
              borderRadius: '8px',
              padding: '6px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Serial Number Integrity Discrepancy Alert */}
        {serialAnomaly.isAnomaly && (
          <div
            style={{
              background: serialAnomaly.severity === 'critical' ? '#fef2f2' : '#fffbeb',
              border: `1.5px solid ${serialAnomaly.severity === 'critical' ? '#fca5a5' : '#fcd34d'}`,
              borderLeft: `5px solid ${serialAnomaly.severity === 'critical' ? '#dc2626' : '#d97706'}`,
              borderRadius: '10px',
              padding: '14px 16px',
              marginBottom: '18px',
              display: 'flex',
              alignItems: 'flex-start',
              gap: '12px'
            }}
          >
            <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: serialAnomaly.severity === 'critical' ? '#fee2e2' : '#fef3c7', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <AlertTriangle size={17} color={serialAnomaly.severity === 'critical' ? '#dc2626' : '#d97706'} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div style={{ fontSize: '12.5px', fontWeight: 800, color: serialAnomaly.severity === 'critical' ? '#991b1b' : '#92400e', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                Serial Integrity Alert — {serialAnomaly.label}
              </div>
              <div style={{ fontSize: '12.5px', color: serialAnomaly.severity === 'critical' ? '#7f1d1d' : '#78350f', lineHeight: 1.45 }}>
                {serialAnomaly.reason}
              </div>
              <div style={{ fontSize: '12px', color: '#475569', fontWeight: 600, marginTop: '2px' }}>
                Recommended Action: {serialAnomaly.recommendation}
              </div>
            </div>
          </div>
        )}

        {/* Stock Ownership & Movement History Card */}
        <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '10px', padding: '14px', marginBottom: '18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ flex: 1, minWidth: '240px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 800, color: '#166534', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              <History size={13} color="#15803d" />
              <span>Stock Ownership &amp; Transfer History</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '4px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '13px', color: '#14532d', fontWeight: 700 }}>
                Current Owner: <code style={{ background: '#dcfce7', padding: '2px 6px', borderRadius: '4px', color: '#15803d', fontFamily: 'var(--font-sans)' }}>{(serialDetails.currentOwner ? String(serialDetails.currentOwner).toUpperCase() : 'DC_MSPI-OWNED')}</code>
              </span>
              <span style={{ color: '#86efac' }}>&bull;</span>
              <span style={{ fontSize: '13px', color: '#14532d', fontWeight: 700 }}>
                Movement History: <strong style={{ color: '#0f172a', fontFamily: 'var(--font-sans)' }}>{safeMovementTrail}</strong>
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '5px', flexWrap: 'wrap', fontSize: '12px', color: '#14532d' }}>
              <MapPin size={12} color="#0284c7" />
              <span style={{ fontWeight: 700, color: '#0369a1' }}>Original Origin:</span>
              <strong style={{ color: '#0f172a' }}>{originDisplayName}</strong>
              <span style={{ background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd', borderRadius: '4px', padding: '1px 6px', fontSize: '10.5px', fontWeight: 700 }}>
                {originSourceLabel}
              </span>
            </div>
            <div style={{ fontSize: '11.5px', color: '#15803d', marginTop: '4px' }}>
              Transfers: <strong>{serialDetails.transferCount || 0}</strong> &bull; Latest: <strong>{serialDetails.latestTransferFormatted || 'Recorded'}</strong>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowMovementHistoryModal(true)}
            style={{
              background: '#ffffff',
              border: '1px solid #86efac',
              color: '#15803d',
              fontWeight: 700,
              fontSize: '11.5px',
              padding: '6px 12px',
              borderRadius: '6px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              cursor: 'pointer'
            }}
          >
            <History size={13} />
            <span>View Transfer Timeline</span>
          </button>
        </div>

        {/* 4 Essential Intelligence Highlights Requested by User */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px', marginBottom: '20px' }}>
          
          {/* 1. Stock Location: DC vs Site */}
          <div style={{ background: '#f8fafc', padding: '14px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', marginBottom: '4px' }}>
              <Building2 size={14} />
              <span>Current Stock Location</span>
            </div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a' }}>
              {serialDetails.isDcSite ? 'DC Stocks' : serialDetails.siteName}
            </div>
            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
              {serialDetails.isDcSite ? (
                <span>Distribution Center (DC-MDC) &bull; Box #{serialDetails.boxNumber}</span>
              ) : (
                <span>Branch Code: <strong>{serialDetails.siteCode}</strong> &bull; {serialDetails.siteRegion}</span>
              )}
            </div>
          </div>

          {/* 2. Usage Status & Consumed Date */}
          <div style={{ background: serialDetails.isUsed ? '#faf5ff' : serialDetails.isHistoricalTransfer ? '#fffbeb' : '#f0fdf4', padding: '14px', borderRadius: '10px', border: serialDetails.isUsed ? '1px solid #e9d5ff' : serialDetails.isHistoricalTransfer ? '1px solid #fde68a' : '1px solid #bbf7d0' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 700, color: serialDetails.isUsed ? '#7c3aed' : serialDetails.isHistoricalTransfer ? '#b45309' : '#15803d', textTransform: 'uppercase', marginBottom: '4px' }}>
              <Wrench size={14} />
              <span>Usage / Stock Status</span>
            </div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: serialDetails.isUsed ? '#6d28d9' : serialDetails.isHistoricalTransfer ? '#92400e' : '#166534' }}>
              {serialDetails.isUsed
                ? 'Used in Customer Repair'
                : serialDetails.isHistoricalTransfer
                  ? (serialDetails.kgbOrderId ? `Consumed · Order #${serialDetails.kgbOrderId}` : 'Historical / Consumed Transfer')
                  : 'Available & Unused Stock'}
            </div>
            <div style={{ fontSize: '11.5px', color: serialDetails.isUsed ? '#5b21b6' : serialDetails.isHistoricalTransfer ? '#b45309' : '#15803d', marginTop: '2px' }}>
              {serialDetails.isUsed ? (
                <>Date Used: <strong>{serialDetails.dateUsedFormatted || 'Recorded'}</strong> &bull; WO: <strong>{serialDetails.workOrderNumber}</strong></>
              ) : serialDetails.isHistoricalTransfer ? (
                serialDetails.kgbOrderId ? (
                  <span>
                    {serialDetails.kgbRepairNumber ? `GSX: ${serialDetails.kgbRepairNumber} · ` : ''}
                    {serialDetails.kgbClosedDate ? `Closed: ${serialDetails.kgbClosedDate} · ` : ''}
                    {serialDetails.latestTransferType || 'Site-to-Site Transfer'}
                  </span>
                ) : (
                  <span>Recorded in Stock Transfer Ledger ({serialDetails.latestTransferType || 'Site-to-Site Transfer'})</span>
                )
              ) : (
                <span>Active in inventory ready for work order allocation</span>
              )}
            </div>
          </div>

          {/* 3. Recorded Site Arrival Date */}
          <div style={{ background: '#f8fafc', padding: '14px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', marginBottom: '4px' }}>
              <Calendar size={14} />
              <span>Recorded Site Arrival Date</span>
            </div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a' }}>
              {serialDetails.siteArrivalFormatted || (serialDetails.statusBadgeType === 'transit' ? 'Pending Arrival' : (serialDetails.dcScanInFormatted ? `DC Intake: ${serialDetails.dcScanInFormatted}` : 'In DC Stock'))}
            </div>
            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
              {serialDetails.siteArrivalFormatted ? (
                <span>Confirmed physical arrival at <strong>{serialDetails.siteName}</strong></span>
              ) : serialDetails.statusBadgeType === 'transit' ? (
                <span>Dispatched via {serialDetails.linkedShipment?.courierName || 'Courier'} &bull; In Transit</span>
              ) : (
                <span>Currently stored at Central DC (Not yet dispatched to branch)</span>
              )}
            </div>
          </div>

          {/* 4. Manifest / Courier Dispatch Info */}
          <div style={{ background: '#f8fafc', padding: '14px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', marginBottom: '4px' }}>
              <Truck size={14} />
              <span>Dispatch Manifest &amp; Tracking</span>
            </div>
            <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a' }}>
              {serialDetails.linkedShipment ? (
                <span>{serialDetails.linkedShipment.invoiceRef}</span>
              ) : (
                <span style={{ color: '#64748b', fontWeight: 500 }}>No Outbound Shipment Manifest</span>
              )}
            </div>
            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
              {serialDetails.linkedShipment ? (
                <span>
                  {serialDetails.linkedShipment.carrier || serialDetails.linkedShipment.courierName || 'Courier'}
                  {' '}&bull;{' '}
                  {serialDetails.linkedShipment.trackingNumber
                    ? `#${String(serialDetails.linkedShipment.trackingNumber).replace(/^#+/, '')}`
                    : 'Direct Transfer'}
                  {serialDetails.linkedShipment.riderName ? ` • Rider: ${serialDetails.linkedShipment.riderName}` : ''}
                </span>
              ) : (
                <span>Stored at DC or received directly at site</span>
              )}
            </div>
          </div>
        </div>

        {/* Lifecycle Milestone Visual Timeline */}
        <div style={{ background: '#f8fafc', borderRadius: '10px', padding: '16px', border: '1px solid #e2e8f0', marginBottom: '20px' }}>
          <h4 style={{ margin: '0 0 12px', fontSize: '12.5px', fontWeight: 700, color: '#334155', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Component Custody &amp; Lifecycle Timeline
          </h4>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {/* Step 0: Original Source / Origin Branch (shown for CTS parts, S2S transfers, or PO/Supplier origins) */}
            {(serialDetails.ctsOriginSite || serialDetails.isCts || serialDetails.s2s_origin_site_code || serialDetails.po_number || (serialDetails.originSiteCode && serialDetails.originSiteCode !== 'DC')) && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                <div style={{ padding: '4px', background: '#e0f2fe', color: '#0284c7', borderRadius: '50%', marginTop: '2px' }}>
                  <MapPin size={14} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#0369a1' }}>
                      0. Original Origin &amp; Provenance ({originSourceLabel})
                    </span>
                    <span style={{ fontSize: '11px', color: '#0284c7', fontWeight: 700 }}>
                      {serialDetails.ctsReceivedDate
                        ? `Site Received: ${String(serialDetails.ctsReceivedDate).slice(0, 10)}`
                        : (serialDetails.po_number ? `PO: ${serialDetails.po_number}` : 'Origin Recorded')}
                    </span>
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#334155', marginTop: '2px' }}>
                    Originated from: <strong>{originDisplayName}</strong>
                    {serialDetails.ctsStockType ? <> &bull; {serialDetails.ctsStockType}</> : null}
                  </div>
                  {(serialDetails.ctsManifestRef || serialDetails.ctsRepairId || serialDetails.ctsCoNumber || serialDetails.ctsArNumber) && (
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                      {serialDetails.ctsManifestRef && (
                        <span style={{ fontSize: '10.5px', background: '#eef2ff', color: '#3730a3', border: '1px solid #c7d2fe', borderRadius: '4px', padding: '1px 6px', fontWeight: 700, fontFamily: 'var(--font-mono, monospace)' }}>
                          CTS PL: {serialDetails.ctsManifestRef}
                        </span>
                      )}
                      {serialDetails.ctsRepairId && (
                        <span style={{ fontSize: '10.5px', background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd', borderRadius: '4px', padding: '1px 6px', fontWeight: 700 }}>
                          Repair ID: {serialDetails.ctsRepairId}
                        </span>
                      )}
                      {serialDetails.ctsCoNumber && (
                        <span style={{ fontSize: '10.5px', background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', borderRadius: '4px', padding: '1px 6px', fontWeight: 700 }}>
                          CO: {serialDetails.ctsCoNumber}
                        </span>
                      )}
                      {serialDetails.ctsArNumber && (
                        <span style={{ fontSize: '10.5px', background: '#f0fdf4', color: '#15803d', border: '1px solid #bbf7d0', borderRadius: '4px', padding: '1px 6px', fontWeight: 700 }}>
                          AR: {serialDetails.ctsArNumber}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Step 1: DC Intake */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
              <div style={{ padding: '4px', background: '#dcfce7', color: '#16a34a', borderRadius: '50%', marginTop: '2px' }}>
                <CheckCircle2 size={14} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a' }}>1. DC Warehouse Inbound Scan-In</span>
                  <span style={{ fontSize: '11px', color: '#64748b' }}>{serialDetails.dcScanInFormatted || 'Recorded'}</span>
                </div>
                <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                  Received at Central DC
                  {serialDetails.ctsOriginSite ? <> (from <strong>{serialDetails.ctsOriginSite}</strong>)</> : null}
                  {' '}&bull; Assignment: {serialDetails.intakeAssignment} &bull; Box #{serialDetails.boxNumber}
                </div>
              </div>
            </div>

            {/* Step 2: Outbound Packing & Dispatch */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
              <div style={{ padding: '4px', background: serialDetails.linkedShipment ? '#dcfce7' : '#f1f5f9', color: serialDetails.linkedShipment ? '#16a34a' : '#94a3b8', borderRadius: '50%', marginTop: '2px' }}>
                {serialDetails.linkedShipment ? <CheckCircle2 size={14} /> : <Clock size={14} />}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12.5px', fontWeight: 700, color: serialDetails.linkedShipment ? '#0f172a' : '#64748b' }}>
                    2. Outbound Branch Dispatch
                  </span>
                  <span style={{ fontSize: '11px', color: '#64748b' }}>{serialDetails.linkedShipment?.shipmentDate || '—'}</span>
                </div>
                <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                  {serialDetails.linkedShipment ? (
                    <>
                      Manifest: <strong>{serialDetails.linkedShipment.invoiceRef}</strong> via <strong>{serialDetails.linkedShipment.carrier || serialDetails.linkedShipment.courierName || 'Courier'}</strong>
                      {serialDetails.linkedShipment.riderName ? <> (Rider: {serialDetails.linkedShipment.riderName})</> : null}
                      {' '}to <strong>{serialDetails.linkedShipment.siteName || serialDetails.siteName}</strong>
                    </>
                  ) : (
                    <span>Currently held in Central DC reserve inventory</span>
                  )}
                </div>
              </div>
            </div>

            {/* Step 3: Branch Site Arrival Confirmation */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
              <div style={{ padding: '4px', background: serialDetails.siteArrivalFormatted ? '#dcfce7' : '#f1f5f9', color: serialDetails.siteArrivalFormatted ? '#16a34a' : '#94a3b8', borderRadius: '50%', marginTop: '2px' }}>
                {serialDetails.siteArrivalFormatted ? <CheckCircle2 size={14} /> : <Clock size={14} />}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12.5px', fontWeight: 700, color: serialDetails.siteArrivalFormatted ? '#0f172a' : '#64748b' }}>
                    3. Site Physical Arrival &amp; Package Confirmation
                  </span>
                  <span style={{ fontSize: '11px', color: serialDetails.siteArrivalFormatted ? '#0284c7' : '#64748b', fontWeight: 700 }}>
                    {serialDetails.siteArrivalFormatted ? `Arrived: ${serialDetails.siteArrivalFormatted}` : 'Awaiting Arrival'}
                  </span>
                </div>
                <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                  {serialDetails.siteArrivalFormatted ? (
                    serialDetails.isDcSite && !serialDetails.linkedShipment ? (
                      <>Confirmed physical receipt at <strong>Central DC (DC-MDC)</strong> &bull; Activated into available DC stock</>
                    ) : (
                      <>Confirmed arrival at <strong>{serialDetails.siteName}</strong> &bull; Activated into active branch stock</>
                    )
                  ) : serialDetails.statusBadgeType === 'transit' ? (
                    <span>Dispatched from DC &bull; Courier in transit to destination branch</span>
                  ) : (
                    <span>Unit has not been dispatched from DC</span>
                  )}
                </div>
              </div>
            </div>

            {/* Step 4: Repair Consumption */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
              <div style={{ padding: '4px', background: serialDetails.isUsed ? '#ede9fe' : '#f1f5f9', color: serialDetails.isUsed ? '#7c3aed' : '#94a3b8', borderRadius: '50%', marginTop: '2px' }}>
                {serialDetails.isUsed ? <CheckCircle2 size={14} /> : <Clock size={14} />}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12.5px', fontWeight: 700, color: serialDetails.isUsed ? '#6d28d9' : '#64748b' }}>
                    4. Repair Usage &amp; Work Order Consumption
                  </span>
                  <span style={{ fontSize: '11px', color: serialDetails.isUsed ? '#7c3aed' : '#64748b', fontWeight: 700 }}>
                    {serialDetails.isUsed ? `Used: ${serialDetails.dateUsedFormatted}` : 'Unused'}
                  </span>
                </div>
                <div style={{ fontSize: '11.5px', color: '#64748b' }}>
                  {serialDetails.isUsed ? (
                    <>Work Order: <strong>{serialDetails.workOrderNumber}</strong> &bull; Consumed by: <strong>{serialDetails.usedByName}</strong> {serialDetails.usageNotes && `(${serialDetails.usageNotes})`}</>
                  ) : (
                    <span>Unit remains available in inventory for future repair jobs</span>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Modal Actions */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '14px', borderTop: '1px solid #f1f5f9', flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {onNavigateTab && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    onNavigateTab('all-stocks');
                    onClose();
                  }}
                  style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                >
                  <Building2 size={13} />
                  <span>View in All Stocks</span>
                </button>
                {serialDetails.linkedShipment && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      onNavigateTab('shipments');
                      onClose();
                    }}
                    style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                  >
                    <Truck size={13} />
                    <span>View Shipment Manifest</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    onNavigateTab('audit');
                    onClose();
                  }}
                  style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                >
                  <Barcode size={13} />
                  <span>Audit Trail</span>
                </button>
              </>
            )}
          </div>

          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onClose}
            style={{ minWidth: '80px' }}
          >
            Close
          </button>
        </div>
      </div>

      {showMovementHistoryModal && (
        <MovementHistoryModal
          targetPart={serialDetails}
          onClose={() => setShowMovementHistoryModal(false)}
          onNavigateTab={onNavigateTab}
        />
      )}
    </div>
  );
}

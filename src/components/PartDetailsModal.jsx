import { useState, useMemo } from 'react';
import {
  Tag,
  X,
  Copy,
  Check,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  ArrowRight
} from 'lucide-react';
import { DECLARED_VALUE_EXCHANGE_RATE, resolveItemStockingPrice } from '../utils/shipmentHelpers';

/**
 * Fixably-inspired instant Part Details Modal.
 * Displays complete Apple GSX part specifications, USD + PHP (USD × exchange rate) pricing,
 * compatible models, and live DC / Branch stock availability.
 */
export default function PartDetailsModal({
  part,
  parts = [],
  inventoryUnits = [],
  fixablyItems = [],
  exchangeRate = DECLARED_VALUE_EXCHANGE_RATE,
  canAccess,
  onNavigateTab,
  onClose
}) {
  const [copied, setCopied] = useState(false);

  const partInfo = useMemo(() => {
    if (!part) return null;
    const pn = String(part.part_number || '').trim().toUpperCase();
    const stockingUsd = Number(part.stocking_price) > 0
      ? Number(part.stocking_price)
      : resolveItemStockingPrice({ part_number: pn, description: part.description }, parts);
    const exchangeUsd = Number(part.exchange_price) > 0 ? Number(part.exchange_price) : null;
    const stockingPhp = stockingUsd > 0 ? stockingUsd * exchangeRate : 0;
    const exchangePhp = exchangeUsd ? exchangeUsd * exchangeRate : null;

    // Live stock availability across DC (in_stock / on_hold) and Branches
    let dcInStock = 0;
    let dcOnHold = 0;
    let branchInStock = 0;

    (inventoryUnits || []).forEach((u) => {
      if (!u || u.is_deleted || u.status === 'deleted') return;
      const uPn = String(u.part_number || '').trim().toUpperCase();
      if (uPn !== pn) return;
      const st = String(u.status || 'in_stock').toLowerCase();
      if (st !== 'in_stock' && st !== 'on_hold') return;
      const siteCode = String(u.site_code || '').toUpperCase();
      const isDc = u.current_site_id === 'site-dc' || siteCode === 'DC-MDC' || siteCode === 'DC' || (!u.current_site_id && !siteCode);
      if (isDc) {
        if (st === 'on_hold') dcOnHold++;
        else dcInStock++;
      } else if (st === 'in_stock') {
        branchInStock++;
      }
    });

    // Include Fixably multi-site on-hand units if available and higher than local branch count
    let fixablyBranchQty = 0;
    (fixablyItems || []).forEach((it) => {
      if (!it || it.status === 'used' || it.usedInKgb) return;
      const fPn = String(it.partNumber || it.part_number || '').trim().toUpperCase();
      if (fPn !== pn) return;
      const rawCode = String(it.siteCode || it.site_code || '').toUpperCase();
      const isDc = Boolean(it.isDcSite || rawCode === 'DC' || rawCode === 'DC-MDC' || rawCode === 'MDC');
      if (!isDc) fixablyBranchQty += Number(it.quantity || it.qty || 1) || 1;
    });

    const effectiveBranchStock = Math.max(branchInStock, fixablyBranchQty);
    const totalAvailable = dcInStock + effectiveBranchStock;

    const compatibleModels = Array.isArray(part.compatible_models) && part.compatible_models.length > 0
      ? part.compatible_models
      : (part.iphone_model ? [part.iphone_model] : []);

    return {
      pn,
      description: part.description || 'Apple Genuine Service Part',
      model: part.iphone_model || compatibleModels[0] || 'Apple Hardware',
      compatibleModels,
      partType: part.part_type || part.catalog_type || 'Module',
      componentGroup: part.component_group || null,
      serialized: part.serialized_module === true ? 'Yes' : part.serialized_module === false ? 'No' : 'Standard',
      substitutePart: part.substitute_part || null,
      secondaryPart: part.secondary_part || null,
      stockingUsd,
      stockingPhp,
      exchangeUsd,
      exchangePhp,
      dcInStock,
      dcOnHold,
      branchStock: effectiveBranchStock,
      totalAvailable,
      updatedAt: part.updated_at || null
    };
  }, [part, parts, inventoryUnits, fixablyItems, exchangeRate]);

  if (!partInfo) return null;

  const fmtUsd = (n) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const fmtPhp = (n) => `PHP ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const handleCopyPn = () => {
    try {
      navigator.clipboard?.writeText(partInfo.pn);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard restriction
    }
  };

  const canOpenMultiSite = Boolean((!canAccess || canAccess('multi-site')) && onNavigateTab);

  const handleOpenMultiSiteStock = () => {
    if (!canOpenMultiSite) return;
    try {
      sessionStorage.setItem('mdc_multi_site_part_lookup', partInfo.pn);
    } catch {
      // Ignore storage restrictions
    }
    try {
      window.dispatchEvent(new CustomEvent('mdc:multi-site-part-lookup', { detail: { partNumber: partInfo.pn } }));
    } catch {
      // Ignore event restrictions
    }
    onNavigateTab('multi-site');
  };

  const rowStyle = {
    display: 'grid',
    gridTemplateColumns: '155px 1fr',
    gap: '12px',
    alignItems: 'baseline',
    padding: '6px 0',
    borderBottom: '1px solid #f1f5f9',
    fontSize: '13px'
  };
  const labelStyle = {
    textAlign: 'right',
    fontWeight: 700,
    color: '#334155',
    fontSize: '12.5px'
  };
  const valStyle = {
    color: '#0f172a',
    fontWeight: 500,
    wordBreak: 'break-word'
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.6)',
        backdropFilter: 'blur(3px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10050,
        padding: '16px'
      }}
      onClick={(e) => {
        e.stopPropagation();
        onClose?.();
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '580px',
          background: '#ffffff',
          borderRadius: '12px',
          boxShadow: '0 25px 60px rgba(15, 23, 42, 0.35)',
          border: '1px solid #e2e8f0',
          overflow: 'hidden'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header (Fixably-style title + code) */}
        <div
          style={{
            padding: '18px 22px 14px',
            borderBottom: '1px solid #e2e8f0',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', minWidth: 0 }}>
            <Tag size={18} color="#0f172a" style={{ marginTop: '3px', flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: '#0f172a', lineHeight: 1.3 }}>
                {partInfo.description}
              </h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '3px' }}>
                <span className="font-mono" style={{ fontSize: '13px', fontWeight: 700, color: '#64748b' }}>
                  {partInfo.pn}
                </span>
                <button
                  type="button"
                  onClick={handleCopyPn}
                  style={{
                    border: '1px solid #e2e8f0',
                    background: '#f8fafc',
                    color: copied ? '#059669' : '#475569',
                    borderRadius: '5px',
                    padding: '1px 6px',
                    fontSize: '11px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px'
                  }}
                  title="Copy Part Number"
                >
                  {copied ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: 'transparent',
              border: 'none',
              color: '#94a3b8',
              cursor: 'pointer',
              padding: '2px',
              borderRadius: '6px'
            }}
            title="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Spec Table Body */}
        <div style={{ padding: '14px 24px 16px' }}>
          <div style={rowStyle}>
            <div style={labelStyle}>Spare part code</div>
            <div className="font-mono" style={{ ...valStyle, fontWeight: 700 }}>{partInfo.pn}</div>
          </div>
          <div style={rowStyle}>
            <div style={labelStyle}>Manufacturer</div>
            <div style={valStyle}>Apple</div>
          </div>
          <div style={rowStyle}>
            <div style={labelStyle}>Device / Model</div>
            <div style={valStyle}>{partInfo.model}</div>
          </div>
          <div style={rowStyle}>
            <div style={labelStyle}>Type</div>
            <div style={valStyle}>
              {partInfo.partType}
              {partInfo.componentGroup ? ` (${partInfo.componentGroup})` : ''}
            </div>
          </div>
          <div style={rowStyle}>
            <div style={labelStyle}>Serialized</div>
            <div style={valStyle}>{partInfo.serialized}</div>
          </div>

          {/* Stocking Price (PHP & USD) */}
          <div style={rowStyle}>
            <div style={labelStyle}>Stocking price</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 800, color: '#0f172a', fontSize: '13.5px' }}>
                {fmtPhp(partInfo.stockingPhp)}
              </span>
              <ArrowRight size={12} color="#94a3b8" />
              <span style={{ fontWeight: 700, color: '#0f766e', fontSize: '12.5px' }}>
                {fmtUsd(partInfo.stockingUsd)} USD
              </span>
              <span style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                (× {exchangeRate})
              </span>
            </div>
          </div>

          {/* Exchange Price (if present in GSX) */}
          {partInfo.exchangeUsd !== null && (
            <div style={rowStyle}>
              <div style={labelStyle}>Exchange price</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, color: '#15803d', fontSize: '13px' }}>
                  {fmtPhp(partInfo.exchangePhp)}
                </span>
                <ArrowRight size={12} color="#94a3b8" />
                <span style={{ fontWeight: 600, color: '#64748b', fontSize: '12.5px' }}>
                  {fmtUsd(partInfo.exchangeUsd)} USD
                </span>
              </div>
            </div>
          )}

          {(partInfo.substitutePart || partInfo.secondaryPart) && (
            <div style={rowStyle}>
              <div style={labelStyle}>Alternate / Sub P/N</div>
              <div className="font-mono" style={valStyle}>
                {[partInfo.substitutePart, partInfo.secondaryPart].filter(Boolean).join(' • ')}
              </div>
            </div>
          )}

          {partInfo.updatedAt && (
            <div style={rowStyle}>
              <div style={labelStyle}>Last updated at</div>
              <div style={{ ...valStyle, color: '#64748b', fontSize: '12px' }}>
                {new Date(partInfo.updatedAt).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: '2-digit' })}
              </div>
            </div>
          )}

          {partInfo.compatibleModels.length > 1 && (
            <div style={rowStyle}>
              <div style={labelStyle}>Compatible models</div>
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                {partInfo.compatibleModels.slice(0, 8).map((m) => (
                  <span
                    key={m}
                    style={{
                      background: '#0284c7',
                      color: '#ffffff',
                      fontSize: '10.5px',
                      fontWeight: 700,
                      padding: '1px 6px',
                      borderRadius: '4px'
                    }}
                  >
                    {m}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Live Availability (clickable → redirects to Multi-Site Stock for this part) */}
          <div style={{ ...rowStyle, borderBottom: 'none', paddingTop: '8px' }}>
            <div style={labelStyle}>Availability</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              {partInfo.totalAvailable > 0 ? (
                <button
                  type="button"
                  onClick={canOpenMultiSite ? handleOpenMultiSiteStock : undefined}
                  disabled={!canOpenMultiSite}
                  title={canOpenMultiSite ? `Click to view all Multi-Site stock records for ${partInfo.pn}` : undefined}
                  style={{
                    background: '#dcfce7',
                    color: '#15803d',
                    border: '1px solid #86efac',
                    fontSize: '11px',
                    fontWeight: 800,
                    padding: '3px 9px',
                    borderRadius: '5px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    cursor: canOpenMultiSite ? 'pointer' : 'default',
                    transition: 'filter 0.12s ease, transform 0.12s ease'
                  }}
                >
                  <CheckCircle2 size={12} />
                  <span>IN STOCK ({partInfo.dcInStock} DC · {partInfo.branchStock} Branches)</span>
                  {canOpenMultiSite && <ExternalLink size={11} style={{ opacity: 0.8 }} />}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={canOpenMultiSite ? handleOpenMultiSiteStock : undefined}
                  disabled={!canOpenMultiSite}
                  title={canOpenMultiSite ? `Click to check Multi-Site stock records for ${partInfo.pn}` : undefined}
                  style={{
                    background: '#fee2e2',
                    color: '#dc2626',
                    border: '1px solid #fca5a5',
                    fontSize: '11px',
                    fontWeight: 800,
                    padding: '3px 9px',
                    borderRadius: '5px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    cursor: canOpenMultiSite ? 'pointer' : 'default',
                    transition: 'filter 0.12s ease, transform 0.12s ease'
                  }}
                >
                  <AlertTriangle size={12} />
                  <span>OUT OF STOCK</span>
                  {canOpenMultiSite && <ExternalLink size={11} style={{ opacity: 0.75 }} />}
                </button>
              )}
              {partInfo.dcOnHold > 0 && (
                <span
                  style={{
                    background: '#fef3c7',
                    color: '#b45309',
                    border: '1px solid #f59e0b',
                    fontSize: '11px',
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: '4px'
                  }}
                >
                  {partInfo.dcOnHold} ON HOLD (CTS)
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Footer Quick Navigation */}
        <div
          style={{
            padding: '12px 20px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {onNavigateTab && (!canAccess || canAccess('settings')) && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onNavigateTab('settings')}
                style={{ fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                <ExternalLink size={12} />
                <span>Parts Catalog</span>
              </button>
            )}
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            style={{ fontSize: '12px', fontWeight: 600 }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

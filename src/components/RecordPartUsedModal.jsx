import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Wrench,
  X,
  Search,
  Check,
  CheckCircle2,
  AlertTriangle,
  ChevronDown
} from 'lucide-react';

export default function RecordPartUsedModal({
  isOpen,
  onClose,
  onSubmit,
  isSubmitting,
  activeSiteObj,
  userSiteObj,
  currentUser,
  parts,
  stockRows,
  markUsedPartPn,
  setMarkUsedPartPn,
  markUsedPartDesc,
  setMarkUsedPartDesc,
  markUsedSerials,
  setMarkUsedSerials,
  serialSearchFilter,
  setSerialSearchFilter,
  markUsedStockType,
  setMarkUsedStockType,
  markUsedStockName,
  setMarkUsedStockName,
  markUsedPartValue,
  setMarkUsedPartValue,
  markUsedLastReceivedDate,
  setMarkUsedLastReceivedDate,
  markUsedImei,
  setMarkUsedImei,
  markUsedRepairType,
  setMarkUsedRepairType,
  markUsedWorkOrder,
  setMarkUsedWorkOrder,
  markUsedNotes,
  setMarkUsedNotes,
  detectedSerialMeta,
  availableSerialsForMarkUsed,
  displayedSerials,
  handlePasteInSearchBar,
  handleSelectAllDisplayedSerials,
  handleDeselectAllSerials,
  handleToggleMarkUsedSerial,
  getCleanDisplaySerial
}) {
  const [partSearchQuery, setPartSearchQuery] = useState('');
  const [isPartDropdownOpen, setIsPartDropdownOpen] = useState(false);
  const [highlightedPartIdx, setHighlightedPartIdx] = useState(0);
  const partComboRef = useRef(null);

  // Build unified searchable catalog of branch-stock parts (prioritized) + master catalog parts
  const allPartOptions = useMemo(() => {
    const seen = new Set();
    const options = [];
    const safeStockRows = Array.isArray(stockRows) ? stockRows : [];
    const safeParts = Array.isArray(parts) ? parts : [];

    for (const r of safeStockRows) {
      if (!(r?.inStock > 0)) continue;
      const pn = String(r.partNumber || '').trim();
      const pnKey = pn.toUpperCase();
      if (!pnKey || seen.has(pnKey)) continue;
      seen.add(pnKey);
      const matchedCatalog = safeParts.find(p => String(p?.part_number || '').trim().toUpperCase() === pnKey);
      const model = String(r.model || r.iphone_model || matchedCatalog?.iphone_model || matchedCatalog?.model || '').trim();
      const description = String(r.description || matchedCatalog?.description || '').trim();
      options.push({
        partNumber: pn,
        description,
        model,
        inStock: Number(r.inStock) || 0,
        stockingPrice: r.stocking_price || matchedCatalog?.stocking_price || null,
        searchHaystack: `${pn} ${model} ${description}`.toLowerCase()
      });
    }

    for (const p of safeParts) {
      const pn = String(p?.part_number || '').trim();
      const pnKey = pn.toUpperCase();
      if (!pnKey || seen.has(pnKey)) continue;
      seen.add(pnKey);
      const model = String(p.iphone_model || p.model || p.device_model || '').trim();
      const description = String(p.description || '').trim();
      options.push({
        partNumber: pn,
        description,
        model,
        inStock: 0,
        stockingPrice: p.stocking_price || null,
        searchHaystack: `${pn} ${model} ${description}`.toLowerCase()
      });
    }

    return options;
  }, [stockRows, parts]);

  const selectedPartOption = useMemo(() => {
    const target = String(markUsedPartPn || '').trim().toUpperCase();
    if (!target) return null;
    return allPartOptions.find(opt => opt.partNumber.toUpperCase() === target) || {
      partNumber: markUsedPartPn,
      description: markUsedPartDesc || '',
      model: '',
      inStock: 0,
      stockingPrice: null
    };
  }, [markUsedPartPn, markUsedPartDesc, allPartOptions]);

  const filteredPartOptions = useMemo(() => {
    const raw = partSearchQuery.trim().toLowerCase();
    if (!raw) return allPartOptions;
    const tokens = raw.split(/\s+/).filter(Boolean);
    return allPartOptions.filter(opt => tokens.every(tok => opt.searchHaystack.includes(tok)));
  }, [allPartOptions, partSearchQuery]);

  // Reset search input when modal opens/closes or when part is externally cleared/auto-detected
  useEffect(() => {
    if (!isOpen) {
      setPartSearchQuery('');
      setIsPartDropdownOpen(false);
      setHighlightedPartIdx(0);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isPartDropdownOpen) {
      if (selectedPartOption) {
        const label = [
          selectedPartOption.partNumber,
          selectedPartOption.model ? `(${selectedPartOption.model})` : null,
          selectedPartOption.description ? `— ${selectedPartOption.description}` : null
        ].filter(Boolean).join(' ');
        setPartSearchQuery(label);
      } else {
        setPartSearchQuery('');
      }
    }
  }, [selectedPartOption, isPartDropdownOpen]);

  // Close dropdown on outside click
  useEffect(() => {
    if (!isPartDropdownOpen) return;
    const handleClickOutside = (event) => {
      if (partComboRef.current && !partComboRef.current.contains(event.target)) {
        setIsPartDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isPartDropdownOpen]);

  const handleSelectPartOption = (opt) => {
    if (!opt) return;
    const nextPn = opt.partNumber;
    setMarkUsedPartPn(nextPn);
    const matchedPart = (parts || []).find(p => p.part_number?.toUpperCase() === nextPn.toUpperCase());
    setMarkUsedPartDesc(opt.description || matchedPart?.description || '');
    if (!markUsedPartValue && (opt.stockingPrice || matchedPart?.stocking_price)) {
      setMarkUsedPartValue(String(opt.stockingPrice || matchedPart.stocking_price));
    }
    setMarkUsedSerials([]);
    setSerialSearchFilter('');
    setIsPartDropdownOpen(false);
    setHighlightedPartIdx(0);
  };

  const handleClearSelectedPart = () => {
    setMarkUsedPartPn('');
    setMarkUsedPartDesc('');
    setMarkUsedSerials([]);
    setSerialSearchFilter('');
    setPartSearchQuery('');
    setIsPartDropdownOpen(true);
    setHighlightedPartIdx(0);
  };

  if (!isOpen) return null;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.65)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9999,
        padding: '16px'
      }}
    >
      <div
        className="card"
        style={{
          maxWidth: '660px',
          width: '100%',
          background: '#ffffff',
          borderRadius: '14px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
          padding: '24px',
          maxHeight: '92vh',
          overflowY: 'auto'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '14px', paddingBottom: '12px', borderBottom: '1px solid #e2e8f0' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ background: '#dcfce7', padding: '8px', borderRadius: '10px', display: 'flex' }}>
              <Wrench size={18} color="#059669" />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>
                Record Part(s) as Used / Consumed
              </h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '3px', fontSize: '11.5px', color: '#64748b' }}>
                <span>Branch: <strong>{activeSiteObj.name} ({activeSiteObj.code})</strong></span>
                <span style={{ color: '#cbd5e1' }}>•</span>
                <span style={{ color: '#0369a1', fontWeight: 600 }}>
                  Recorded By: <strong>{currentUser?.fullName || 'Branch Specialist'}</strong>
                </span>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '28px', height: '28px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#64748b' }}
          >
            <X size={15} />
          </button>
        </div>

        <form onSubmit={onSubmit}>
          {/* Searchable Part Number & Model Selection (Auto-resolved from serial lookup — even for already-used parts!) */}
          <div className="form-group" style={{ marginBottom: '12px' }} ref={partComboRef}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <label className="form-label" style={{ margin: 0 }}>Apple Part Number / Model *</label>
              {detectedSerialMeta?.partNumber && (
                <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#0369a1', background: '#e0f2fe', padding: '2px 8px', borderRadius: '999px' }}>
                  Auto-Detected from Serial: {detectedSerialMeta.partNumber}
                </span>
              )}
            </div>
            <div style={{ position: 'relative' }}>
              <Search
                size={15}
                color="#64748b"
                style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', zIndex: 1 }}
              />
              <input
                type="text"
                className="form-input"
                placeholder="Search part number, model, or description (e.g. 661-44799, iPhone 16 Pro)..."
                value={partSearchQuery}
                onFocus={() => {
                  setIsPartDropdownOpen(true);
                  setHighlightedPartIdx(0);
                  // If showing formatted selected label, clear to let user type immediately while keeping current selection until changed
                  if (selectedPartOption && partSearchQuery.startsWith(selectedPartOption.partNumber)) {
                    setPartSearchQuery('');
                  }
                }}
                onChange={(e) => {
                  setPartSearchQuery(e.target.value);
                  setIsPartDropdownOpen(true);
                  setHighlightedPartIdx(0);
                }}
                onKeyDown={(e) => {
                  const visibleList = filteredPartOptions.slice(0, 60);
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setIsPartDropdownOpen(true);
                    setHighlightedPartIdx(prev => (visibleList.length > 0 ? Math.min(prev + 1, visibleList.length - 1) : 0));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setHighlightedPartIdx(prev => Math.max(prev - 1, 0));
                  } else if (e.key === 'Enter' && isPartDropdownOpen && visibleList.length > 0) {
                    e.preventDefault();
                    handleSelectPartOption(visibleList[highlightedPartIdx] || visibleList[0]);
                  } else if (e.key === 'Escape') {
                    setIsPartDropdownOpen(false);
                  }
                }}
                style={{
                  paddingLeft: '34px',
                  paddingRight: (markUsedPartPn || partSearchQuery) ? '56px' : '32px',
                  fontSize: '12.5px',
                  borderColor: isPartDropdownOpen ? '#2563eb' : (markUsedPartPn ? '#059669' : undefined)
                }}
                autoComplete="off"
              />
              {/* Hidden required input to preserve native form validation */}
              <input
                type="text"
                value={markUsedPartPn || ''}
                onChange={() => {}}
                required
                tabIndex={-1}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  opacity: 0,
                  pointerEvents: 'none',
                  height: 0,
                  width: 0,
                  bottom: 0,
                  left: '50%'
                }}
              />
              <div style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                {(markUsedPartPn || partSearchQuery) && (
                  <button
                    type="button"
                    onClick={handleClearSelectedPart}
                    title="Clear part selection"
                    style={{
                      border: 'none',
                      background: '#f1f5f9',
                      borderRadius: '50%',
                      width: '20px',
                      height: '20px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      color: '#64748b',
                      padding: 0
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setIsPartDropdownOpen(prev => !prev)}
                  title="Toggle parts list"
                  style={{
                    border: 'none',
                    background: 'transparent',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    color: '#64748b',
                    padding: '2px'
                  }}
                >
                  <ChevronDown size={15} style={{ transform: isPartDropdownOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease' }} />
                </button>
              </div>

              {isPartDropdownOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 4px)',
                    left: 0,
                    right: 0,
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '10px',
                    boxShadow: '0 14px 32px rgba(15, 23, 42, 0.16)',
                    maxHeight: '260px',
                    overflowY: 'auto',
                    zIndex: 50,
                    padding: '4px'
                  }}
                >
                  {filteredPartOptions.length === 0 ? (
                    <div style={{ padding: '14px 12px', textAlign: 'center', fontSize: '12px', color: '#64748b' }}>
                      No parts matching <strong>&ldquo;{partSearchQuery}&rdquo;</strong>
                    </div>
                  ) : (
                    <>
                      {filteredPartOptions.slice(0, 60).map((opt, idx) => {
                        const isSelected = String(markUsedPartPn || '').toUpperCase() === opt.partNumber.toUpperCase();
                        const isHighlighted = idx === highlightedPartIdx;
                        return (
                          <div
                            key={opt.partNumber}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              handleSelectPartOption(opt);
                            }}
                            onMouseEnter={() => setHighlightedPartIdx(idx)}
                            style={{
                              padding: '8px 10px',
                              borderRadius: '7px',
                              cursor: 'pointer',
                              background: isSelected ? '#ecfdf5' : isHighlighted ? '#f1f5f9' : 'transparent',
                              border: isSelected ? '1px solid #a7f3d0' : '1px solid transparent',
                              marginBottom: '2px'
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                <span style={{ fontFamily: 'monospace', fontWeight: 800, fontSize: '12.5px', color: '#0f172a' }}>
                                  {opt.partNumber}
                                </span>
                                {opt.model && (
                                  <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#0369a1', background: '#e0f2fe', padding: '1px 6px', borderRadius: '4px' }}>
                                    {opt.model}
                                  </span>
                                )}
                              </div>
                              {opt.inStock > 0 ? (
                                <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#047857', background: '#d1fae5', padding: '1px 7px', borderRadius: '999px' }}>
                                  {opt.inStock} in stock
                                </span>
                              ) : (
                                <span style={{ fontSize: '10px', fontWeight: 600, color: '#94a3b8' }}>
                                  Catalog
                                </span>
                              )}
                            </div>
                            {opt.description && (
                              <div style={{ fontSize: '11.5px', color: '#475569', marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {opt.description}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {filteredPartOptions.length > 60 && (
                        <div style={{ padding: '6px 10px', textAlign: 'center', fontSize: '11px', color: '#64748b', borderTop: '1px solid #f1f5f9' }}>
                          Showing top 60 of {filteredPartOptions.length} matching parts — keep typing to narrow results
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            {(selectedPartOption?.model || markUsedPartDesc) && (
              <div style={{ fontSize: '11.5px', color: '#475569', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                {selectedPartOption?.model && (
                  <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#0369a1', background: '#e0f2fe', padding: '1px 6px', borderRadius: '4px' }}>
                    {selectedPartOption.model}
                  </span>
                )}
                {markUsedPartDesc && (
                  <span>Part Description: <strong>{markUsedPartDesc}</strong></span>
                )}
              </div>
            )}
          </div>

          {/* Already-Used Serial Detection Banner */}
          {detectedSerialMeta?.alreadyUsed && (
            <div
              style={{
                marginBottom: '12px',
                padding: '10px 12px',
                borderRadius: '8px',
                background: '#fffbeb',
                border: '1px solid #fcd34d',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '8px',
                fontSize: '12px',
                color: '#92400e'
              }}
            >
              <AlertTriangle size={16} color="#d97706" style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>Already Recorded as Used:</strong> Serial <code>{detectedSerialMeta.serialNumber}</code> maps to{' '}
                <strong>{detectedSerialMeta.partNumber}</strong>
                {detectedSerialMeta.description ? ` (${detectedSerialMeta.description})` : ''}.
                <div style={{ fontSize: '11px', marginTop: '2px', color: '#b45309' }}>
                  {detectedSerialMeta.usedBy ? `Originally recorded by ${detectedSerialMeta.usedBy}` : 'Previously consumed'}
                  {detectedSerialMeta.usedAt ? ` on ${detectedSerialMeta.usedAt}` : ''}
                  {detectedSerialMeta.workOrder ? ` • Order #${detectedSerialMeta.workOrder}` : ''}.
                </div>
              </div>
            </div>
          )}

          {/* Search Bar & Check Serials */}
          <div className="form-group" style={{ marginBottom: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <label className="form-label" style={{ margin: 0, fontWeight: 700, fontSize: '12.5px' }}>
                Serial Number Search &amp; Selection *
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {availableSerialsForMarkUsed.length > 0 && (
                  <span style={{ fontSize: '11px', color: '#059669', fontWeight: 600, background: '#ecfdf5', padding: '2px 7px', borderRadius: '4px' }}>
                    {availableSerialsForMarkUsed.length} available in branch
                  </span>
                )}
                {markUsedSerials.length > 0 && (
                  <span style={{ fontSize: '11px', color: '#16a34a', fontWeight: 700, background: '#dcfce7', padding: '2px 8px', borderRadius: '4px' }}>
                    {markUsedSerials.length} checked
                  </span>
                )}
              </div>
            </div>

            {/* Primary Search & Paste Bar */}
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center', marginBottom: '8px' }}>
              <Search size={16} color="#64748b" style={{ position: 'absolute', left: '12px', pointerEvents: 'none' }} />
              <input
                type="text"
                className="form-input"
                placeholder="Paste or type serial number here..."
                value={serialSearchFilter}
                onChange={(e) => setSerialSearchFilter(e.target.value)}
                onPaste={handlePasteInSearchBar}
                autoFocus
                style={{
                  paddingLeft: '36px',
                  paddingRight: serialSearchFilter ? '32px' : '12px',
                  fontSize: '13px',
                  fontFamily: 'var(--font-sans)',
                  height: '42px',
                  borderRadius: '8px',
                  border: '1.5px solid #2563eb',
                  background: '#f8fafc',
                  boxShadow: '0 1px 3px rgba(37, 99, 235, 0.08)'
                }}
              />
              {serialSearchFilter && (
                <button
                  type="button"
                  onClick={() => setSerialSearchFilter('')}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    color: '#94a3b8',
                    padding: '4px',
                    display: 'flex',
                    alignItems: 'center'
                  }}
                  title="Clear search"
                >
                  <X size={14} />
                </button>
              )}
            </div>

            <div style={{ fontSize: '11px', color: '#64748b', marginBottom: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>
                {serialSearchFilter.trim() ? (
                  <span>Showing matching serials for: <strong>&ldquo;{serialSearchFilter.trim()}&rdquo;</strong></span>
                ) : (
                  <span>Paste serial from GSX/Dispatch, or select from branch stock:</span>
                )}
              </span>
              {displayedSerials.length > 0 && (
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    onClick={handleSelectAllDisplayedSerials}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#2563eb',
                      fontSize: '11px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: 0
                    }}
                  >
                    Check All ({displayedSerials.length})
                  </button>
                  {markUsedSerials.length > 0 && (
                    <>
                      <span>•</span>
                      <button
                        type="button"
                        onClick={handleDeselectAllSerials}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#ef4444',
                          fontSize: '11px',
                          fontWeight: 600,
                          cursor: 'pointer',
                          padding: 0
                        }}
                      >
                        Uncheck All
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Serials List with Checkbox */}
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                background: '#ffffff',
                maxHeight: '175px',
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                padding: '6px'
              }}
            >
              {displayedSerials.map((item) => {
                const isChecked = markUsedSerials.includes(item.serial_number);
                return (
                  <div
                    key={item.serial_number}
                    onClick={() => handleToggleMarkUsedSerial(item.serial_number)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      border: isChecked ? '1.5px solid #059669' : '1px solid #f1f5f9',
                      background: isChecked ? '#ecfdf5' : '#ffffff',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                      <div
                        style={{
                          width: '18px',
                          height: '18px',
                          borderRadius: '4px',
                          border: isChecked ? '1.5px solid #059669' : '1.5px solid #94a3b8',
                          background: isChecked ? '#059669' : '#ffffff',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: '#ffffff',
                          flexShrink: 0
                        }}
                      >
                        {isChecked && <Check size={12} strokeWidth={3} />}
                      </div>

                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontFamily: 'var(--font-sans)',
                            fontSize: '12.5px',
                            fontWeight: isChecked ? 700 : 600,
                            color: isChecked ? '#065f46' : '#0f172a',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }}
                        >
                          {getCleanDisplaySerial(item.serial_number, item)}
                        </div>
                        <div style={{ fontSize: '10.5px', color: '#64748b', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginTop: '2px' }}>
                          {item.partNumber && (
                            <span style={{ fontWeight: 700, color: '#0369a1', background: '#e0f2fe', padding: '1px 6px', borderRadius: '4px' }}>
                              {item.partNumber}
                            </span>
                          )}
                          <span>Box {item.box_number || 1}</span>
                          <span>•</span>
                          {item.alreadyUsed ? (
                            <span style={{ color: '#b45309', fontWeight: 700 }}>
                              Already Used{item.usedBy ? ` (${item.usedBy})` : ''}
                            </span>
                          ) : item.inStock ? (
                            <span style={{ color: '#059669', fontWeight: 600 }}>In Branch Stock</span>
                          ) : (
                            <span style={{ color: '#d97706', fontWeight: 600 }}>Pasted / Manual Serial</span>
                          )}
                          {item.stockType && (
                            <>
                              <span>•</span>
                              <span style={{ color: '#475569', fontWeight: 600 }}>{item.stockType}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div style={{ flexShrink: 0, marginLeft: '8px' }}>
                      {isChecked ? (
                        <span
                          style={{
                            fontSize: '10.5px',
                            fontWeight: 700,
                            color: '#059669',
                            background: '#dcfce7',
                            padding: '2px 8px',
                            borderRadius: '4px'
                          }}
                        >
                          Checked to Consume
                        </span>
                      ) : (
                        <span
                          style={{
                            fontSize: '10.5px',
                            fontWeight: 500,
                            color: '#94a3b8',
                            background: '#f8fafc',
                            border: '1px solid #e2e8f0',
                            padding: '2px 7px',
                            borderRadius: '4px'
                          }}
                        >
                          Click to Check
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}

              {displayedSerials.length === 0 && (
                <div style={{ padding: '16px', textAlign: 'center', color: '#64748b', fontSize: '12px' }}>
                  <p style={{ margin: '0 0 6px 0', fontWeight: 600, color: '#334155' }}>
                    No serial matching &ldquo;{serialSearchFilter}&rdquo;
                  </p>
                  {serialSearchFilter.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        const custom = serialSearchFilter.trim().toUpperCase();
                        setMarkUsedSerials(prev => Array.from(new Set([...prev, custom])));
                      }}
                      className="btn btn-secondary"
                      style={{ fontSize: '11px', padding: '4px 10px' }}
                    >
                      Check &ldquo;{serialSearchFilter.trim().toUpperCase()}&rdquo; as Custom Serial
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Checked Serials Notification */}
            {markUsedSerials.length > 0 ? (
              <div
                style={{
                  marginTop: '8px',
                  padding: '8px 12px',
                  background: '#f0fdf4',
                  border: '1px solid #bbf7d0',
                  borderRadius: '6px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <CheckCircle2 size={15} color="#16a34a" />
                  <span style={{ fontSize: '11.5px', color: '#166534', fontWeight: 600 }}>
                    {markUsedSerials.length} serial{markUsedSerials.length > 1 ? 's' : ''} checked for consumption: <strong>{markUsedSerials.join(', ')}</strong>
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleDeselectAllSerials}
                  style={{ background: 'none', border: 'none', color: '#dc2626', fontSize: '11px', fontWeight: 600, cursor: 'pointer', padding: 0 }}
                >
                  Clear
                </button>
              </div>
            ) : (
              <div
                style={{
                  marginTop: '8px',
                  padding: '7px 10px',
                  background: '#fffbeb',
                  border: '1px dashed #fcd34d',
                  borderRadius: '6px',
                  fontSize: '11px',
                  color: '#92400e',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <AlertTriangle size={13} color="#d97706" style={{ flexShrink: 0 }} />
                <span>Paste your serial in the search bar above and check it to proceed.</span>
              </div>
            )}
          </div>

          {/* Inventory Value Parity Fields (Ensures 1:1 matching with daily DC Inventory Value imports) */}
          <div
            style={{
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              borderRadius: '10px',
              padding: '12px 14px',
              marginBottom: '12px'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 800, color: '#334155', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Inventory Value Format Details
              </span>
              <span style={{ fontSize: '10.5px', color: '#0369a1', fontWeight: 600 }}>
                Matches daily DC Inventory Value import &amp; preserves PMG attribution
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '10px' }}>
              <div>
                <label className="form-label" style={{ fontSize: '11px', marginBottom: '3px' }}>Stock Name</label>
                <input
                  type="text"
                  className="form-input"
                  style={{ fontSize: '12px', padding: '6px 9px' }}
                  placeholder="e.g. NES_MSPI-Owned"
                  value={markUsedStockName}
                  onChange={(e) => setMarkUsedStockName(e.target.value)}
                />
              </div>
              <div>
                <label className="form-label" style={{ fontSize: '11px', marginBottom: '3px' }}>Stock Type</label>
                <select
                  className="form-input"
                  style={{ fontSize: '12px', padding: '6px 9px' }}
                  value={markUsedStockType}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    setMarkUsedStockType(nextType);
                    const cleanBranch = String(activeSiteObj?.code || userSiteObj?.code || 'BRANCH').toUpperCase().replace(/^(ASP|APP)\s+/, '');
                    setMarkUsedStockName(`${cleanBranch}_${nextType.toLowerCase().includes('dc') ? 'DC Stock' : 'MSPI-Owned'}`);
                  }}
                >
                  <option value="MSPI-Owned / C/I REP">MSPI-Owned / C/I REP</option>
                  <option value="DC Stock">DC Stock</option>
                </select>
              </div>
              <div>
                <label className="form-label" style={{ fontSize: '11px', marginBottom: '3px' }}>Part Value (USD)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  className="form-input"
                  style={{ fontSize: '12px', padding: '6px 9px' }}
                  placeholder="0.00"
                  value={markUsedPartValue}
                  onChange={(e) => setMarkUsedPartValue(e.target.value)}
                />
              </div>
              <div>
                <label className="form-label" style={{ fontSize: '11px', marginBottom: '3px' }}>Last Received Date</label>
                <input
                  type="date"
                  className="form-input"
                  style={{ fontSize: '12px', padding: '6px 9px' }}
                  value={markUsedLastReceivedDate}
                  onChange={(e) => setMarkUsedLastReceivedDate(e.target.value)}
                />
              </div>
              <div>
                <label className="form-label" style={{ fontSize: '11px', marginBottom: '3px' }}>Part IMEI (Optional)</label>
                <input
                  type="text"
                  className="form-input"
                  style={{ fontSize: '12px', padding: '6px 9px' }}
                  placeholder="Optional IMEI"
                  value={markUsedImei}
                  onChange={(e) => setMarkUsedImei(e.target.value)}
                />
              </div>
              <div>
                <label className="form-label" style={{ fontSize: '11px', marginBottom: '3px' }}>Quantity</label>
                <input
                  type="text"
                  className="form-input"
                  style={{ fontSize: '12px', padding: '6px 9px', background: '#f1f5f9', fontWeight: 700, color: '#0f172a' }}
                  value={`${Math.max(1, markUsedSerials.length || (serialSearchFilter.trim() ? serialSearchFilter.trim().split(/[\s,;\n\r]+/).filter(Boolean).length : 1))} unit(s)`}
                  readOnly
                />
              </div>
            </div>
          </div>

          {/* Order Number & Repair Type */}
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '10px', marginBottom: '12px' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Order Number *</label>
              <input
                type="text"
                className="form-input"
                placeholder="Enter Order Number (e.g. G727279145 or WO-2026-8812)"
                value={markUsedWorkOrder}
                onChange={(e) => setMarkUsedWorkOrder(e.target.value)}
                required
              />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Repair Type</label>
              <select
                className="form-input"
                value={markUsedRepairType}
                onChange={(e) => setMarkUsedRepairType(e.target.value)}
              >
                <option value="">-- Optional --</option>
                <option value="CIN">CIN (Carry-In)</option>
                <option value="CRBR">CRBR</option>
                <option value="Warranty">Warranty</option>
                <option value="Out-of-Warranty">Out-of-Warranty</option>
              </select>
            </div>
          </div>

          {/* Usage Notes */}
          <div className="form-group" style={{ marginBottom: '18px' }}>
            <label className="form-label">Usage Notes / Repair Summary</label>
            <textarea
              className="form-input"
              rows="2"
              placeholder="e.g. Rear camera replaced on iPhone 15 Pro, customer pickup completed"
              value={markUsedNotes}
              onChange={(e) => setMarkUsedNotes(e.target.value)}
            />
          </div>

          {/* Action Buttons */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
              disabled={isSubmitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              style={{
                background: '#059669',
                borderColor: '#059669',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontWeight: 700
              }}
              disabled={isSubmitting || (markUsedSerials.length === 0 && !serialSearchFilter.trim())}
            >
              <Check size={14} />
              <span>
                {isSubmitting
                  ? 'Recording...'
                  : markUsedSerials.length > 1
                  ? `Confirm ${markUsedSerials.length} Parts Used`
                  : 'Confirm Part Used'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

import { useState, useMemo, useRef } from 'react';
import {
  X,
  Upload,
  Download,
  FileSpreadsheet,
  FileText,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Truck,
  MapPin,
  Package
} from 'lucide-react';
import {
  CTS_DC_NES_ADDRESS,
  downloadCtsTemplateXLSX,
  downloadCtsTemplateCSV,
  parseCtsSpreadsheetFile,
  exportCtsStockXLSX,
  exportCtsStockCSV
} from '../utils/ctsSpreadsheetEngine';
import { generateCtsSiteToDcPackingListPDF } from '../utils/pdfGenerator';

export default function CtsImportExportModal({
  isOpen,
  onClose,
  sites = [],
  parts = [],
  existingInventory = [],
  currentCtsUnits = [],
  onHoldShipments = [],
  initialTargetBatchKey = '',
  currentUser = null,
  onImportCtsRows,
  onUpdateCtsShipment,
  showToast
}) {
  const fileInputRef = useRef(null);
  const [fallbackOriginSite, setFallbackOriginSite] = useState('');
  const [uploadedFileName, setUploadedFileName] = useState('');
  const [parsedResult, setParsedResult] = useState(null);
  const [isParsing, setIsParsing] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [importMode, setImportMode] = useState(initialTargetBatchKey ? 'update' : 'new');
  const [selectedBatchKey, setSelectedBatchKey] = useState(initialTargetBatchKey || (onHoldShipments[0]?.batchKey || ''));

  const selectedTargetShipment = useMemo(() => {
    if (importMode !== 'update') return null;
    return (onHoldShipments || []).find(s => s.batchKey === selectedBatchKey) || null;
  }, [importMode, onHoldShipments, selectedBatchKey]);

  const updateDiffSummary = useMemo(() => {
    if (importMode !== 'update' || !selectedTargetShipment || !parsedResult?.validRows) return null;
    const targetSerials = new Set(
      (selectedTargetShipment.units || []).map(u => String(u?.serial_number || '').trim().toUpperCase()).filter(Boolean)
    );
    const revisedSerials = new Set(
      parsedResult.validRows.map(r => String(r?.serial_number || '').trim().toUpperCase()).filter(Boolean)
    );
    let toUpdate = 0;
    let toAdd = 0;
    revisedSerials.forEach(sn => {
      if (targetSerials.has(sn)) toUpdate++;
      else toAdd++;
    });
    let toRemove = 0;
    targetSerials.forEach(sn => {
      if (!revisedSerials.has(sn)) toRemove++;
    });
    return { toUpdate, toAdd, toRemove };
  }, [importMode, selectedTargetShipment, parsedResult]);

  const branchSites = useMemo(() => {
    return (sites || [])
      .filter(s => {
        if (!s) return false;
        const c = String(s.code || '').trim().toUpperCase();
        return !s.is_dc && c !== 'DC-MDC' && c !== 'DC' && c !== 'MDC' && Boolean(c || s.name);
      })
      .sort((a, b) => String(a.code || a.name || '').localeCompare(String(b.code || b.name || '')));
  }, [sites]);

  if (!isOpen) return null;

  const handleFile = async (file) => {
    if (!file) return;
    setIsParsing(true);
    setUploadedFileName(file.name);
    try {
      const res = await parseCtsSpreadsheetFile(file, {
        sites,
        parts,
        existingInventory,
        fallbackOriginSite
      });
      if (!res.success) {
        setParsedResult(null);
        showToast?.(res.error || 'Failed to parse CTS file.', 'error');
      } else {
        setParsedResult(res);
        showToast?.(
          `Parsed ${res.summary.total} CTS row(s): ${res.summary.valid} valid across ${res.summary.sitesCount} site(s)` +
            (res.summary.invalid > 0 ? `, ${res.summary.invalid} with errors` : ''),
          res.summary.invalid > 0 ? 'warning' : 'success'
        );
      }
    } catch (err) {
      showToast?.(`Error reading file: ${err?.message || err}`, 'error');
    } finally {
      setIsParsing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDownloadTemplateXlsx = async () => {
    try {
      const { fileName } = await downloadCtsTemplateXLSX(sites, {
        preselectedSite: fallbackOriginSite || undefined
      });
      showToast?.(`Downloaded CTS Template: ${fileName}`, 'success');
    } catch (err) {
      showToast?.(`Failed to generate template: ${err?.message || err}`, 'error');
    }
  };

  const handleDownloadTemplateCsv = () => {
    const { fileName } = downloadCtsTemplateCSV(fallbackOriginSite || '');
    showToast?.(`Downloaded CTS CSV Template: ${fileName}`, 'success');
  };

  const handleExportCurrentCts = async (format = 'xlsx') => {
    const sourceItems = parsedResult?.validRows?.length > 0 ? parsedResult.validRows : currentCtsUnits;
    if (!sourceItems || sourceItems.length === 0) {
      showToast?.('No CTS Stock records available to export yet.', 'warning');
      return;
    }
    try {
      if (format === 'csv') {
        const { fileName } = exportCtsStockCSV(sourceItems);
        showToast?.(`Exported ${sourceItems.length} CTS unit(s) to ${fileName}`, 'success');
      } else {
        const { fileName } = await exportCtsStockXLSX(sourceItems, {
          userName: currentUser?.fullName || currentUser?.name || 'DC Staff'
        });
        showToast?.(`Exported ${sourceItems.length} CTS unit(s) to ${fileName}`, 'success');
      }
    } catch (err) {
      showToast?.(`Export failed: ${err?.message || err}`, 'error');
    }
  };

  const handleGenerateSitePdf = (group, overrideCreatedAt = null, overrideManifestRef = null) => {
    if (!group || !group.items || group.items.length === 0) return;
    const effectiveCreatedAt =
      overrideCreatedAt || (importMode === 'update' ? new Date().toISOString() : selectedTargetShipment?.importedAt || null);
    const effectiveManifestRef =
      overrideManifestRef || (importMode === 'update' ? selectedTargetShipment?.manifestRef || null : null);
    const { fileName } = generateCtsSiteToDcPackingListPDF(group.items, {
      originSiteName: group.siteName || group.originSiteLabel,
      originSiteCode: group.siteCode,
      originSiteAddress: group.siteAddress,
      courier: 'Warehouse Team',
      createdAt: effectiveCreatedAt,
      ...(effectiveManifestRef ? { manifestRef: effectiveManifestRef } : {}),
      parts
    });
    showToast?.(`Generated Site-to-DC CTS Packing List PDF: ${fileName}`, 'success');
  };

  const handleGenerateAllSitePdfs = (overrideCreatedAt = null, overrideManifestRef = null) => {
    if (!parsedResult?.siteGroups?.length) return;
    parsedResult.siteGroups.forEach(group => {
      handleGenerateSitePdf(group, overrideCreatedAt, overrideManifestRef);
    });
  };

  const handleImportAndGeneratePdfs = async () => {
    if (!parsedResult?.validRows?.length) return;
    setIsImporting(true);
    try {
      if (importMode === 'update' && selectedTargetShipment && onUpdateCtsShipment) {
        const outcome = await onUpdateCtsShipment(parsedResult.validRows, selectedTargetShipment);
        const unifiedManifestRef = outcome?.manifestRef || selectedTargetShipment.manifestRef || null;
        handleGenerateAllSitePdfs(outcome?.updatedImportedAt || new Date().toISOString(), unifiedManifestRef);
        showToast?.(
          `Updated ${selectedTargetShipment.origin} (${selectedTargetShipment.dateLabel}): ` +
            `${outcome?.updatedCount || 0} updated` +
            (outcome?.addedCount ? `, ${outcome.addedCount} added` : '') +
            (outcome?.removedCount ? `, ${outcome.removedCount} removed` : '') +
            ' & regenerated Packing List PDF.',
          'success'
        );
        onClose();
        return;
      }

      let importedCount = 0;
      let skippedCount = 0;
      if (onImportCtsRows) {
        const importOutcome = await onImportCtsRows(parsedResult.validRows);
        importedCount = importOutcome?.importedCount || 0;
        skippedCount = importOutcome?.skippedCount || 0;
      }
      handleGenerateAllSitePdfs();
      showToast?.(
        `Imported ${importedCount} CTS unit(s) as On Hold (In-Transit to DC)` +
          (skippedCount > 0 ? ` (${skippedCount} already in DC)` : '') +
          ` & generated ${parsedResult.siteGroups.length} Site-to-DC Packing List PDF(s).`,
        'success'
      );
      onClose();
    } catch (err) {
      showToast?.(`Import error: ${err?.message || err}`, 'error');
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1300,
        padding: '16px'
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-content"
        style={{
          maxWidth: '980px',
          width: '100%',
          maxHeight: '90vh',
          backgroundColor: '#ffffff',
          borderRadius: '14px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)',
          border: '1px solid #cbd5e1',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden'
        }}
      >
        {/* Header */}
        <div
          style={{
            background: 'linear-gradient(135deg, #0f172a 0%, #115e59 100%)',
            color: '#ffffff',
            padding: '16px 22px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div style={{ width: '38px', height: '38px', borderRadius: '9px', background: 'rgba(45, 212, 191, 0.2)', border: '1px solid rgba(45, 212, 191, 0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <FileSpreadsheet size={20} color="#5eead4" />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '16.5px', fontWeight: 800, color: '#ffffff' }}>
                CTS Stock — Template, Import &amp; Site-to-DC Packing List Center
              </h3>
              <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: '#ccfbf1' }}>
                Download standardized CTS template for branches → Import completed site XLSX/CSV → Generate printable Site-to-DC Packing List (NES Address)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{ background: 'rgba(255,255,255,0.1)', border: 'none', color: '#ffffff', borderRadius: '7px', padding: '6px', cursor: 'pointer', display: 'flex' }}
            title="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: '18px 22px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Step 1: Download Template & Export */}
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '14px 16px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', marginBottom: '10px' }}>
              <div>
                <div style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
                  Step 1 — Download Standardized CTS Template (Send to Sites) or Export CTS Stock
                </div>
                <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
                  Includes built-in dropdowns for Origin Site &amp; Stock Type plus NES return instructions on Sheet 2.
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={handleDownloadTemplateXlsx}
                  className="btn btn-sm"
                  style={{ background: '#0d9488', color: '#ffffff', border: '1px solid #0f766e', fontWeight: 700, fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 12px', borderRadius: '7px', cursor: 'pointer' }}
                >
                  <Download size={14} />
                  <span>CTS Template (.xlsx)</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadTemplateCsv}
                  className="btn btn-secondary btn-sm"
                  style={{ fontSize: '12px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '6px 11px', borderRadius: '7px' }}
                >
                  <FileText size={13} />
                  <span>CSV Template</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleExportCurrentCts('xlsx')}
                  className="btn btn-secondary btn-sm"
                  style={{ fontSize: '12px', fontWeight: 600, color: '#15803d', borderColor: '#86efac', background: '#f0fdf4', display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '6px 11px', borderRadius: '7px' }}
                  title="Export CTS Stock to standardized XLSX"
                >
                  <FileSpreadsheet size={13} />
                  <span>Export CTS ({parsedResult?.validRows?.length || currentCtsUnits.length})</span>
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px', marginTop: '8px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  Default / Fallback Origin Site (optional)
                </label>
                <select
                  className="form-select"
                  value={fallbackOriginSite}
                  onChange={(e) => setFallbackOriginSite(e.target.value)}
                  style={{ width: '100%', height: '34px', fontSize: '12px' }}
                >
                  <option value="">Auto-detect from spreadsheet Origin Site column</option>
                  {branchSites.map(s => {
                    const label = s.code ? `${s.code} — ${s.name}` : s.name;
                    return <option key={s.id || s.code || s.name} value={label}>{label}</option>;
                  })}
                </select>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  Courier for Site-to-DC Packing List
                </label>
                <input
                  type="text"
                  className="form-input"
                  value="Warehouse Team"
                  readOnly
                  style={{ width: '100%', height: '34px', fontSize: '12px', background: '#f8fafc', color: '#334155', fontWeight: 600 }}
                />
              </div>
            </div>
          </div>

          {/* Import Mode Selector: New Shipment vs Update Specific Existing On Hold Shipment */}
          {onHoldShipments.length > 0 && (
            <div
              style={{
                background: importMode === 'update' ? '#eff6ff' : '#f8fafc',
                border: `1px solid ${importMode === 'update' ? '#3b82f6' : '#e2e8f0'}`,
                borderRadius: '10px',
                padding: '12px 14px',
                marginBottom: '14px'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#0f172a' }}>
                  Import Action Mode
                </div>
                <div style={{ display: 'inline-flex', gap: '6px' }}>
                  <button
                    type="button"
                    onClick={() => setImportMode('new')}
                    className="btn btn-sm"
                    style={{
                      padding: '4px 10px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      borderRadius: '6px',
                      border: importMode === 'new' ? '1px solid #0d9488' : '1px solid #cbd5e1',
                      background: importMode === 'new' ? '#0d9488' : '#ffffff',
                      color: importMode === 'new' ? '#ffffff' : '#475569'
                    }}
                  >
                    New Shipment (On Hold)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setImportMode('update');
                      if (!selectedBatchKey && onHoldShipments[0]) {
                        setSelectedBatchKey(onHoldShipments[0].batchKey);
                      }
                    }}
                    className="btn btn-sm"
                    style={{
                      padding: '4px 10px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      borderRadius: '6px',
                      border: importMode === 'update' ? '1px solid #2563eb' : '1px solid #cbd5e1',
                      background: importMode === 'update' ? '#2563eb' : '#ffffff',
                      color: importMode === 'update' ? '#ffffff' : '#475569'
                    }}
                  >
                    Update Existing On Hold Shipment
                  </button>
                </div>
              </div>

              {importMode === 'update' && (
                <div style={{ marginTop: '10px' }}>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#1e40af', marginBottom: '4px' }}>
                    Select Shipment to Update (other sites &amp; shipments will NOT be changed):
                  </label>
                  <select
                    className="form-select"
                    value={selectedBatchKey}
                    onChange={(e) => setSelectedBatchKey(e.target.value)}
                    style={{ width: '100%', height: '34px', fontSize: '12px', borderColor: '#93c5fd', fontWeight: 600 }}
                  >
                    {onHoldShipments.map(sh => (
                      <option key={sh.batchKey} value={sh.batchKey}>
                        {sh.manifestRef ? `[${sh.manifestRef}] ` : ''}{sh.origin} · Imported {sh.dateLabel} ({sh.units.length} unit{sh.units.length === 1 ? '' : 's'} On Hold)
                      </option>
                    ))}
                  </select>
                  {updateDiffSummary && (
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px', fontSize: '11px', fontWeight: 700 }}>
                      <span style={{ background: '#dbeafe', color: '#1d4ed8', padding: '2px 8px', borderRadius: '5px' }}>
                        {updateDiffSummary.toUpdate} To Update
                      </span>
                      {updateDiffSummary.toAdd > 0 && (
                        <span style={{ background: '#dcfce7', color: '#15803d', padding: '2px 8px', borderRadius: '5px' }}>
                          +{updateDiffSummary.toAdd} New Unit{updateDiffSummary.toAdd === 1 ? '' : 's'}
                        </span>
                      )}
                      {updateDiffSummary.toRemove > 0 && (
                        <span style={{ background: '#fee2e2', color: '#b91c1c', padding: '2px 8px', borderRadius: '5px' }}>
                          -{updateDiffSummary.toRemove} Removed from Shipment
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step 2: Upload Returned Site File */}
          <div
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const f = e.dataTransfer?.files?.[0];
              if (f) handleFile(f);
            }}
            onClick={() => fileInputRef.current?.click()}
            style={{
              border: `2px dashed ${isDragging ? '#0d9488' : '#94a3b8'}`,
              background: isDragging ? '#f0fdfa' : '#ffffff',
              borderRadius: '10px',
              padding: '22px 16px',
              textAlign: 'center',
              cursor: 'pointer',
              transition: 'all 0.15s ease'
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              style={{ display: 'none' }}
              onChange={(e) => handleFile(e.target.files?.[0])}
            />
            <Upload size={26} color="#0d9488" style={{ marginBottom: '6px' }} />
            <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a' }}>
              {isParsing
                ? 'Parsing & validating CTS spreadsheet...'
                : uploadedFileName
                  ? `Loaded: ${uploadedFileName} (Click or drop to replace)`
                  : 'Step 2 — Drop Returned Site CTS File (.xlsx / .csv) Here or Click to Browse'}
            </div>
            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '3px' }}>
              Auto-validates Model, Repair ID, CO#, AR#, Part #, Serial #, Stock Type, Origin Site &amp; Received Date
            </div>
          </div>

          {/* NES Destination Return Address Strip */}
          <div
            style={{
              background: '#f0fdfa',
              border: '1px solid #99f6e4',
              borderLeft: '4px solid #0d9488',
              borderRadius: '8px',
              padding: '10px 14px',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              fontSize: '12px'
            }}
          >
            <MapPin size={18} color="#0f766e" style={{ flexShrink: 0 }} />
            <div>
              <strong style={{ color: '#0f766e' }}>Packing List Return Destination (DC — NES):</strong>{' '}
              <span style={{ color: '#0f172a', fontWeight: 600 }}>
                {CTS_DC_NES_ADDRESS.facilityName} • {CTS_DC_NES_ADDRESS.fullAddress}
              </span>
            </div>
          </div>

          {/* Step 3: Validation Summary & Preview */}
          {parsedResult && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {/* KPI Strip */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px' }}>
                <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 12px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Total Rows</div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: '#0f172a' }}>{parsedResult.summary.total}</div>
                </div>
                <div style={{ background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '8px', padding: '8px 12px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#047857', textTransform: 'uppercase' }}>Valid CTS Units</div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: '#047857' }}>{parsedResult.summary.valid}</div>
                </div>
                <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', padding: '8px 12px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#b45309', textTransform: 'uppercase' }}>Warnings</div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: '#b45309' }}>{parsedResult.summary.warnings}</div>
                </div>
                <div style={{ background: parsedResult.summary.invalid > 0 ? '#fef2f2' : '#f8fafc', border: `1px solid ${parsedResult.summary.invalid > 0 ? '#fecaca' : '#e2e8f0'}`, borderRadius: '8px', padding: '8px 12px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: parsedResult.summary.invalid > 0 ? '#b91c1c' : '#64748b', textTransform: 'uppercase' }}>Errors</div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: parsedResult.summary.invalid > 0 ? '#b91c1c' : '#64748b' }}>{parsedResult.summary.invalid}</div>
                </div>
                <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '8px', padding: '8px 12px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#1d4ed8', textTransform: 'uppercase' }}>Origin Sites</div>
                  <div style={{ fontSize: '20px', fontWeight: 800, color: '#1d4ed8' }}>{parsedResult.summary.sitesCount}</div>
                </div>
              </div>

              {/* Per-Site Packing List Quick Download Strip */}
              {parsedResult.siteGroups.length > 0 && (
                <div style={{ background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '9px', padding: '10px 14px' }}>
                  <div style={{ fontSize: '11.5px', fontWeight: 800, color: '#0f172a', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Truck size={14} color="#0d9488" />
                    <span>Step 3 — Site-to-DC Packing Lists Ready ({parsedResult.siteGroups.length} Site{parsedResult.siteGroups.length === 1 ? '' : 's'})</span>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                    {parsedResult.siteGroups.map((group) => (
                      <div
                        key={group.originSiteLabel}
                        style={{
                          background: '#ffffff',
                          border: '1px solid #99f6e4',
                          borderRadius: '7px',
                          padding: '7px 10px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '10px',
                          fontSize: '11.5px'
                        }}
                      >
                        <div>
                          <div style={{ fontWeight: 700, color: '#0f172a' }}>{group.siteCode || group.originSiteLabel}</div>
                          <div style={{ fontSize: '10.5px', color: '#64748b' }}>{group.items.length} CTS unit{group.items.length === 1 ? '' : 's'} → DC (NES)</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleGenerateSitePdf(group)}
                          style={{
                            background: '#0f766e',
                            color: '#ffffff',
                            border: 'none',
                            borderRadius: '5px',
                            padding: '5px 9px',
                            fontSize: '11px',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px'
                          }}
                        >
                          <Download size={12} />
                          <span>Site PDF</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Preview Table */}
              <div style={{ maxHeight: '260px', overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
                <table className="data-table" style={{ width: '100%', fontSize: '11.5px', borderCollapse: 'collapse' }}>
                  <thead style={{ position: 'sticky', top: 0, background: '#0f172a', color: '#ffffff', zIndex: 2 }}>
                    <tr>
                      <th style={{ padding: '7px 8px', textAlign: 'center' }}>Row</th>
                      <th style={{ padding: '7px 8px' }}>Status</th>
                      <th style={{ padding: '7px 8px' }}>Origin Site</th>
                      <th style={{ padding: '7px 8px' }}>Part # / Model</th>
                      <th style={{ padding: '7px 8px' }}>Description &amp; Type</th>
                      <th style={{ padding: '7px 8px' }}>Serial #</th>
                      <th style={{ padding: '7px 8px' }}>Repair / CO / AR</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parsedResult.rows.map((row) => (
                      <tr
                        key={row.rowNumber}
                        style={{
                          borderBottom: '1px solid #f1f5f9',
                          background: !row.valid ? '#fef2f2' : (row.warnings.length > 0 ? '#fffbeb' : '#ffffff')
                        }}
                      >
                        <td style={{ padding: '6px 8px', textAlign: 'center', color: '#64748b' }}>{row.rowNumber}</td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>
                          {!row.valid ? (
                            <span style={{ color: '#b91c1c', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                              <XCircle size={13} /> Error
                            </span>
                          ) : row.warnings.length > 0 ? (
                            <span style={{ color: '#b45309', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                              <AlertTriangle size={13} /> Warning
                            </span>
                          ) : (
                            <span style={{ color: '#047857', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                              <CheckCircle2 size={13} /> Valid
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '6px 8px', fontWeight: 600 }}>{row.cts_origin_site || '—'}</td>
                        <td style={{ padding: '6px 8px' }}>
                          <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                            <span>{row.part_number || '—'}</span>
                            {row.gsx_verified ? (
                              <span style={{ fontSize: '9.5px', background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0', borderRadius: '4px', padding: '0 4px', fontWeight: 700 }}>
                                GSX Verified
                              </span>
                            ) : (
                              <span style={{ fontSize: '9.5px', background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a', borderRadius: '4px', padding: '0 4px', fontWeight: 700 }}>
                                Unverified
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: '10.5px', color: '#64748b' }}>{row.cts_model || '—'}</div>
                          {Number(row.stocking_price) > 0 && (
                            <div style={{ fontSize: '10px', color: '#0f766e', fontWeight: 600, marginTop: '2px' }}>
                              ${Number(row.stocking_price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD · PHP {Number(row.declared_value_php || row.stocking_price * 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '6px 8px' }}>
                          <div>{row.cts_part_description || '—'}</div>
                          <div style={{ fontSize: '10.5px', color: '#0f766e', fontWeight: 600 }}>{row.cts_stock_type}</div>
                          {row.errors.length > 0 && (
                            <div style={{ fontSize: '10.5px', color: '#b91c1c', fontWeight: 700, marginTop: '2px' }}>
                              {row.errors.join(' • ')}
                            </div>
                          )}
                          {row.warnings.length > 0 && (
                            <div style={{ fontSize: '10.5px', color: '#b45309', marginTop: '2px' }}>
                              {row.warnings.join(' • ')}
                            </div>
                          )}
                        </td>
                        <td className="font-mono" style={{ padding: '6px 8px', fontWeight: 700, color: '#0369a1' }}>
                          {row.serial_number || '—'}
                        </td>
                        <td style={{ padding: '6px 8px', fontSize: '10.5px', lineHeight: 1.4 }}>
                          {row.cts_repair_id && <div><strong>R:</strong> {row.cts_repair_id}</div>}
                          {row.cts_co_number && <div><strong>CO:</strong> {row.cts_co_number}</div>}
                          {row.cts_ar_number && <div><strong>AR:</strong> {row.cts_ar_number}</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div
          style={{
            padding: '14px 22px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px'
          }}
        >
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={!parsedResult?.validRows?.length || isImporting}
              onClick={handleGenerateAllSitePdfs}
              className="btn btn-secondary btn-sm"
              style={{
                borderColor: '#0d9488',
                color: '#0f766e',
                background: '#f0fdfa',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                opacity: !parsedResult?.validRows?.length ? 0.5 : 1
              }}
              title="Generate Site-to-DC Packing List PDF(s) to send back to sites for printing (does not mark received in DC yet)"
            >
              <Download size={14} />
              <span>Generate Site-to-DC PDF Only ({parsedResult?.siteGroups?.length || 0})</span>
            </button>

            <button
              type="button"
              disabled={!parsedResult?.validRows?.length || isImporting || (importMode === 'update' && !selectedTargetShipment)}
              onClick={handleImportAndGeneratePdfs}
              className="btn btn-primary btn-sm"
              style={{
                background: importMode === 'update' ? '#2563eb' : '#0d9488',
                borderColor: importMode === 'update' ? '#1d4ed8' : '#0f766e',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                opacity: !parsedResult?.validRows?.length ? 0.5 : 1
              }}
              title={
                importMode === 'update'
                  ? 'Update ONLY the selected On Hold CTS shipment with this revised spreadsheet and regenerate its Packing List PDF'
                  : 'Import all valid CTS rows as On Hold (In-Transit to DC) and download Site-to-DC Packing List PDF(s)'
              }
            >
              <Package size={14} />
              <span>
                {isImporting
                  ? (importMode === 'update' ? 'Updating Shipment...' : 'Importing...')
                  : importMode === 'update'
                  ? `Update Selected Shipment (${parsedResult?.summary?.valid || 0}) & Generate PDF`
                  : `Import ${parsedResult?.summary?.valid || 0} CTS Unit(s) (On Hold) & Generate PDF`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

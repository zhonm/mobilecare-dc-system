import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useApp } from '../context/AppContext';
import { parseUniversalExcel, downloadSampleGsxFixablyCsv } from '../utils/excelParser';
import ClearDataConfirmationModal from './ClearDataConfirmationModal';
import DriveAutoSyncModal from './DriveAutoSyncModal';
import UnifiedFixablyIngestionCenter from './UnifiedFixablyIngestionCenter';
import { autoArchiveDatasetToDrive } from '../services/driveAutoSyncService';
import {
  UploadCloud,
  TrendingUp,
  Split,
  Boxes,
  FileText,
  Download,
  RotateCcw,
  Sparkles,
  ArrowRight,
  RefreshCw,
  Smartphone,
  Calendar,
  ShieldAlert,
  Lock,
  Trash2,
  Layers,
  Database,
  CheckCircle2
} from 'lucide-react';

export default function DataImport() {
  const {
    applyParsedDataset,
    sites,
    parts,
    autoRegisterPartsToCatalog,
    currentUser,
    showToast,
    activePeriod,
    setActivePeriod,
    setActiveTab,
    forecastingModel,
    forecastItems = [],
    allocations = [],
    repairUsageRecords = [],
    masterlistData
  } = useApp();
  const [isProcessing, setIsProcessing] = useState(false);
  const [showClearModal, setShowClearModal] = useState(false);
  const [parsedData, setParsedData] = useState(null);
  const [fileName, setFileName] = useState('');
  const [lastFileObj, setLastFileObj] = useState(null);
  const [driveModalState, setDriveModalState] = useState({
    isOpen: false,
    stage: 'saving',
    statusMessage: '',
    forecastResult: null,
    allocationResult: null,
    errorMessage: ''
  });
  const [filterScope, setFilterScope] = useState(() => {
    try {
      return localStorage.getItem('mdc_filter_scope') || 'ALL_IPHONE_PARTS';
    } catch {
      return 'ALL_IPHONE_PARTS';
    }
  });

  // Default Allocation Mode is strictly Option B (zero-drift exact match proportional allocation)
  const allocationMode = 'OPTION_B';

  const MONTH_FULL_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  // Do not pre-select any month by default; require explicit manual selection.
  // Default Target Year smartly rolls over to next year on Dec 20–31 (monthly 20th cutoff).
  const [selectedMonth, setSelectedMonth] = useState('');
  const [selectedYear, setSelectedYear] = useState(() => {
    const now = new Date();
    const baseYear = now.getFullYear();
    const isDecRollover = now.getMonth() === 11 && now.getDate() >= 20;
    return String(isDecRollover ? baseYear + 1 : (activePeriod?.year || baseYear));
  });
  const monthSelectRef = useRef(null);

  const yearOptions = useMemo(() => {
    const currentYr = new Date().getFullYear();
    const activeYr = activePeriod?.year || currentYr;
    const minYr = Math.min(currentYr - 1, activeYr - 1);
    const maxYr = Math.max(currentYr + 3, activeYr + 2);
    const list = [];
    for (let y = minYr; y <= maxYr; y++) list.push(y);
    return list;
  }, [activePeriod?.year]);

  const [previewTab, setPreviewTab] = useState('forecast'); // 'forecast' | 'allocation' | 'raw'
  const [activePipelineView, setActivePipelineView] = useState('all'); // 'all' | 'operational' | 'forecasting'
  const [ingestionStatus, setIngestionStatus] = useState({
    loadedCount: 0,
    pendingCount: 0,
    totalUnits: 0,
    sitesCount: 0,
    lastUpdated: null
  });

  const handleIngestionStatusChange = useCallback((status) => {
    setIngestionStatus(status);
  }, []);

  const isSuperAdmin = currentUser?.role === 'superadmin';

  // Clear any legacy persisted month selection so the dropdown always starts on "Select a Month"
  useEffect(() => {
    try {
      localStorage.removeItem('mdc_selected_ingestion_month');
    } catch (e) {}
  }, []);

  // Determine if active operational data exists inside the system
  const hasExistingData = useMemo(() => {
    const isCleared = typeof window !== 'undefined' && localStorage.getItem('mdc_is_cleared') === 'true';
    if (isCleared) return false;
    return Boolean(
      (forecastItems && forecastItems.length > 0) ||
      (allocations && allocations.length > 0) ||
      (repairUsageRecords && repairUsageRecords.length > 0) ||
      (masterlistData && masterlistData.totalUnits > 0)
    );
  }, [forecastItems, allocations, repairUsageRecords, masterlistData]);

  // Aggregate metrics summary of existing data in the system
  const existingDataStats = useMemo(() => {
    const fc = forecastItems?.length || 0;
    const al = allocations?.length || 0;
    const units = masterlistData?.totalUnits || repairUsageRecords?.length || (allocations || []).reduce((s, a) => s + (a.total_allocated_qty || 0), 0);
    const period = activePeriod?.label || 'Current Period';
    return { fc, al, units, period };
  }, [forecastItems, allocations, masterlistData, repairUsageRecords, activePeriod]);

  const handleFileUpload = async (e) => {
    if (!isSuperAdmin) {
      showToast('Access restricted: Only Superadmin can upload forecasting and allocation data.', 'error');
      if (e.target) e.target.value = '';
      return;
    }

    if (hasExistingData) {
      showToast('Upload Locked: Existing system data detected. You must delete current data first before uploading a new dataset.', 'error');
      if (e.target) e.target.value = '';
      return;
    }

    const parsedMonthIdx = parseInt(selectedMonth, 10);
    if (selectedMonth === '' || isNaN(parsedMonthIdx) || parsedMonthIdx < 0 || parsedMonthIdx > 11) {
      showToast('Please select a Target Ingestion Month before uploading a dataset.', 'error');
      if (e.target) e.target.value = '';
      monthSelectRef.current?.focus();
      return;
    }

    const file = e.target.files?.[0];
    if (!file) return;

    // Security validation: file size limit (50MB) and allowed extensions
    if (file.size > 50 * 1024 * 1024) {
      showToast('File size exceeds the 50MB security threshold.', 'error');
      if (e.target) e.target.value = '';
      return;
    }

    const validExtensions = ['.xlsx', '.xls', '.csv'];
    const lowerName = (file.name || '').toLowerCase();
    if (!validExtensions.some(ext => lowerName.endsWith(ext))) {
      showToast('Invalid file format. Only .xlsx, .xls, and .csv files are permitted.', 'error');
      if (e.target) e.target.value = '';
      return;
    }

    setLastFileObj(file);
    setFileName(file.name);
    await processFile(file, filterScope, selectedMonth, allocationMode, selectedYear);
  };

  const processFile = async (file, scope, month, mode = allocationMode, year = selectedYear) => {
    setIsProcessing(true);
    try {
      const activeModel = forecastingModel || (typeof window !== 'undefined' ? localStorage.getItem('mdc_forecasting_model') : null) || 'linear';
      const parsedYearNum = parseInt(year, 10);
      const result = await parseUniversalExcel(file, sites, parts, {
        filterScope: scope,
        selectedMonth: month,
        selectedYear: !isNaN(parsedYearNum) ? parsedYearNum : undefined,
        allocationMode: mode,
        forecastingModel: activeModel
      });
      if (result.success) {
        setParsedData(result);
        if (result.type === 'RAW_USAGE_PIPELINE') {
          setPreviewTab('forecast');
          showToast(`Filtered to ${result.summary.partsCount} iPhone parts (${result.summary.recordsCount} repairs matched)!`, 'success');
        } else {
          showToast(`Successfully analyzed "${file.name}" as ${result.type.replace('_', ' ')}!`, 'success');
        }
      } else {
        showToast(result.error || 'Failed to parse file', 'error');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleScopeChange = async (newScope) => {
    setFilterScope(newScope);
    try {
      localStorage.setItem('mdc_filter_scope', newScope);
    } catch (e) {}
    if (lastFileObj) {
      await processFile(lastFileObj, newScope, selectedMonth, allocationMode, selectedYear);
    }
  };


  const handleMonthChange = async (newMonth) => {
    setSelectedMonth(newMonth);

    const mIdx = parseInt(newMonth, 10);
    if (!isNaN(mIdx) && mIdx >= 0 && mIdx <= 11) {
      // Smart year rollover: if user selects January while in December, auto-advance to next year
      const now = new Date();
      let effectiveYear = parseInt(selectedYear, 10) || now.getFullYear();
      if (mIdx === 0 && now.getMonth() === 11 && effectiveYear === now.getFullYear()) {
        effectiveYear = now.getFullYear() + 1;
        setSelectedYear(String(effectiveYear));
      }

      if (!hasExistingData) {
        const newPeriod = {
          month: mIdx + 1,
          year: effectiveYear,
          label: `${MONTH_FULL_NAMES[mIdx]} ${effectiveYear}`
        };
        setActivePeriod(newPeriod);
        try {
          localStorage.setItem('mdc_active_period', JSON.stringify(newPeriod));
        } catch (e) {}
      }

      if (lastFileObj) {
        await processFile(lastFileObj, filterScope, newMonth, allocationMode, String(effectiveYear));
      }
    }
  };

  const handleYearChange = async (newYear) => {
    setSelectedYear(newYear);
    const yrNum = parseInt(newYear, 10);
    const mIdx = parseInt(selectedMonth, 10);
    if (!isNaN(yrNum) && !isNaN(mIdx) && mIdx >= 0 && mIdx <= 11) {
      if (!hasExistingData) {
        const newPeriod = {
          month: mIdx + 1,
          year: yrNum,
          label: `${MONTH_FULL_NAMES[mIdx]} ${yrNum}`
        };
        setActivePeriod(newPeriod);
        try {
          localStorage.setItem('mdc_active_period', JSON.stringify(newPeriod));
        } catch (e) {}
      }

      if (lastFileObj) {
        await processFile(lastFileObj, filterScope, selectedMonth, allocationMode, newYear);
      }
    }
  };

  const handleConfirmImport = async () => {
    if (!parsedData) return;
    if (!isSuperAdmin) {
      showToast('Action restricted: Only Superadmin is authorized to apply datasets.', 'error');
      return;
    }
    if (hasExistingData) {
      showToast('Action restricted: Current system data must be deleted first before applying a new dataset.', 'error');
      return;
    }

    const selectedIdx = parseInt(selectedMonth, 10);
    if (selectedMonth === '' || isNaN(selectedIdx) || selectedIdx < 0 || selectedIdx > 11) {
      showToast('Please select a Target Ingestion Month before applying the dataset.', 'error');
      monthSelectRef.current?.focus();
      return;
    }

    const totalAllocUnits = parsedData.payload?.allocations?.reduce((s, a) => s + (a.total_allocated_qty || 0), 0) || parsedData.summary?.totalForecastedUnits || 0;
    const totalCost = parsedData.payload?.allocations?.reduce((s, a) => s + (a.total_stock_cost || 0), 0) || 0;
    const partsCount = parsedData.payload?.allocations?.length || parsedData.summary?.partsCount || 0;
    const sitesCount = parsedData.payload?.sites?.length || parsedData.summary?.sitesCount || 26;

    const parsedSelectedYear = parseInt(selectedYear, 10);
    const periodYear = !isNaN(parsedSelectedYear)
      ? parsedSelectedYear
      : (parsedData.detectedPeriod?.year || activePeriod?.year || new Date().getFullYear());
    const periodMonth = selectedIdx + 1;
    const targetMonthName = `${MONTH_FULL_NAMES[selectedIdx]} ${periodYear}`;
    const effectiveParsedData = {
      ...parsedData,
      detectedPeriod: {
        month: periodMonth,
        year: periodYear,
        label: targetMonthName
      }
    };

    const auditMeta = {
      id: `log-import-${Date.now()}`,
      timestamp: new Date().toISOString(),
      action_type: 'FILE_IMPORT_APPLIED',
      file_name: fileName || lastFileObj?.name || 'Uploaded Dataset.xlsx',
      file_type: parsedData.type,
      target_month: targetMonthName,
      period_month: periodMonth,
      period_year: periodYear,
      filter_scope: filterScope,
      total_forecast_units: parsedData.summary?.totalForecastedUnits || totalAllocUnits,
      total_allocated_units: totalAllocUnits,
      total_master_cost: totalCost,
      parts_count: partsCount,
      sites_count: sitesCount,
      user_id: currentUser?.id || 'usr-superadmin',
      user_name: currentUser?.fullName || 'Superadmin User',
      user_email: currentUser?.email || 'superadmin@mobilecare.com',
      user_role: currentUser?.role || 'superadmin',
      status: 'ACTIVE_ON_CLOUD'
    };

    setIsProcessing(true);
    setDriveModalState({
      isOpen: true,
      stage: 'saving',
      statusMessage: 'Applying dataset & archiving workbooks to Google Drive...',
      forecastResult: null,
      allocationResult: null,
      errorMessage: ''
    });

    try {
      await applyParsedDataset(effectiveParsedData, auditMeta);

      const itemsForForecast = parsedData.payload?.forecastItems || parsedData.forecastItems || [];
      const allocsForCatalog = parsedData.payload?.allocations || parsedData.allocations || [];
      const partsForCatalog = parsedData.payload?.parts || parsedData.parts || [];
      if (typeof autoRegisterPartsToCatalog === 'function') {
        await autoRegisterPartsToCatalog(
          [...partsForCatalog, ...allocsForCatalog, ...itemsForForecast],
          { silent: false }
        ).catch(() => {});
      }
      const itemsForAlloc = parsedData.payload?.allocations || parsedData.allocations || [];

      // Auto-archive both workbooks to Google Drive
      const archiveRes = await autoArchiveDatasetToDrive({
        forecastItems: itemsForForecast,
        allocations: itemsForAlloc,
        sites: sites || [],
        periodLabel: targetMonthName,
        onProgress: ({ message }) => {
          setDriveModalState(prev => ({ ...prev, statusMessage: message }));
        }
      });

      if (archiveRes.success) {
        setDriveModalState({
          isOpen: true,
          stage: 'completed',
          statusMessage: 'Archived to Google Drive!',
          forecastResult: archiveRes.forecastResult,
          allocationResult: archiveRes.allocationResult,
          errorMessage: ''
        });
      } else {
        setDriveModalState({
          isOpen: true,
          stage: 'error',
          statusMessage: 'Dataset applied with Drive note',
          forecastResult: archiveRes.forecastResult,
          allocationResult: archiveRes.allocationResult,
          errorMessage: archiveRes.error || 'Failed to auto-archive workbooks to Google Drive'
        });
      }
    } catch (err) {
      console.error('Error during dataset import:', err);
      showToast(`Error applying dataset: ${err.message}`, 'error');
      setDriveModalState(prev => ({ ...prev, isOpen: false }));
      setIsProcessing(false);
    }
  };

  const handleProceedAfterDriveSync = () => {
    setParsedData(null);
    setFileName('');
    setLastFileObj(null);
    setSelectedMonth('');
    setIsProcessing(false);
    setDriveModalState(prev => ({ ...prev, isOpen: false }));
    showToast('Master dataset applied and synced to Google Drive!', 'success');
    if (typeof setActiveTab === 'function') {
      setActiveTab('forecast');
    }
  };

  const handleDownloadTemplate = () => {
    downloadSampleGsxFixablyCsv(sites, parts);
    showToast('Downloaded Fixably_GSX_Raw_Usage_Template.csv', 'info');
  };

  return (
    <div className="data-import-view" style={{ maxWidth: '1240px', margin: '0 auto' }}>
      {/* Centralized Data Ingestion Hub Banner & Pipeline Filter */}
      <div
        className="card"
        style={{
          marginBottom: '20px',
          padding: '18px 22px',
          background: 'linear-gradient(135deg, #ffffff 0%, #f8fafc 100%)',
          border: '1px solid #e2e8f0',
          borderRadius: '14px',
          boxShadow: '0 1px 4px rgba(15, 23, 42, 0.04)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <Database size={18} color="var(--primary)" />
              <h1 style={{ fontSize: '18px', fontWeight: 800, margin: 0, color: '#0f172a', letterSpacing: '-0.01em' }}>
                Centralized Fixably &amp; GSX Data Import Hub
              </h1>
            </div>
            <p style={{ fontSize: '12.5px', color: '#64748b', margin: '4px 0 0' }}>
              Manage daily multi-file operational inventory sync and monthly forecasting/allocation imports from a single unified workspace.
            </p>
          </div>

          {/* Pipeline View Switcher */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              background: '#f1f5f9',
              padding: '4px',
              borderRadius: '10px',
              border: '1px solid #e2e8f0'
            }}
          >
            {[
              { id: 'all', label: 'All Pipelines', icon: Layers },
              { id: 'operational', label: 'Daily Inventory (3-Slot)', icon: UploadCloud },
              { id: 'forecasting', label: 'Monthly Forecasting', icon: TrendingUp }
            ].map(tab => {
              const TabIcon = tab.icon;
              const isActive = activePipelineView === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActivePipelineView(tab.id)}
                  style={{
                    border: 'none',
                    background: isActive ? '#ffffff' : 'transparent',
                    color: isActive ? '#0284c7' : '#475569',
                    fontWeight: isActive ? 800 : 600,
                    fontSize: '12px',
                    padding: '6px 12px',
                    borderRadius: '7px',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    boxShadow: isActive ? '0 1px 3px rgba(15, 23, 42, 0.08)' : 'none',
                    transition: 'all 0.15s ease',
                    whiteSpace: 'nowrap'
                  }}
                >
                  <TabIcon size={13} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Live Pipeline Status Strip */}
        <div
          style={{
            marginTop: '14px',
            paddingTop: '12px',
            borderTop: '1px solid #e2e8f0',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: '12px'
          }}
        >
          {/* Status Card 1: Daily Operational Ingestion */}
          <div
            onClick={() => setActivePipelineView(prev => (prev === 'operational' ? 'all' : 'operational'))}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              padding: '10px 14px',
              borderRadius: '10px',
              background: '#ffffff',
              border: activePipelineView === 'operational' ? '1.5px solid #0284c7' : '1px solid #e2e8f0',
              cursor: 'pointer',
              transition: 'border-color 0.15s ease'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#e0f2fe', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <UploadCloud size={16} color="#0284c7" />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#0f172a' }}>Operational Inventory &amp; Transfers</div>
                <div style={{ fontSize: '11px', color: '#64748b' }}>
                  {ingestionStatus.totalUnits > 0
                    ? `${ingestionStatus.totalUnits.toLocaleString()} units across ${ingestionStatus.sitesCount} sites`
                    : 'No operational snapshot synced yet'}
                </div>
              </div>
            </div>
            <span
              style={{
                fontSize: '11px',
                fontWeight: 800,
                padding: '3px 9px',
                borderRadius: '999px',
                whiteSpace: 'nowrap',
                background: ingestionStatus.pendingCount > 0 ? '#e0f2fe' : ingestionStatus.loadedCount > 0 ? '#dcfce7' : '#f1f5f9',
                color: ingestionStatus.pendingCount > 0 ? '#0369a1' : ingestionStatus.loadedCount > 0 ? '#15803d' : '#64748b'
              }}
            >
              {ingestionStatus.pendingCount > 0
                ? `${ingestionStatus.pendingCount} Staged`
                : `${ingestionStatus.loadedCount}/3 Slots Active`}
            </span>
          </div>

          {/* Status Card 2: Monthly Forecasting & Allocation */}
          <div
            onClick={() => setActivePipelineView(prev => (prev === 'forecasting' ? 'all' : 'forecasting'))}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              padding: '10px 14px',
              borderRadius: '10px',
              background: '#ffffff',
              border: activePipelineView === 'forecasting' ? '1.5px solid #0284c7' : '1px solid #e2e8f0',
              cursor: 'pointer',
              transition: 'border-color 0.15s ease'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: hasExistingData ? '#fef2f2' : '#ecfdf5', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                {hasExistingData ? <Lock size={16} color="#dc2626" /> : <CheckCircle2 size={16} color="#16a34a" />}
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#0f172a' }}>Forecasting &amp; Allocation Dataset</div>
                <div style={{ fontSize: '11px', color: '#64748b' }}>
                  {hasExistingData
                    ? `${existingDataStats.period} · ${existingDataStats.fc.toLocaleString()} SKUs · ${existingDataStats.al.toLocaleString()} Allocations`
                    : 'Empty state · Ready for new monthly import'}
                </div>
              </div>
            </div>
            <span
              style={{
                fontSize: '11px',
                fontWeight: 800,
                padding: '3px 9px',
                borderRadius: '999px',
                whiteSpace: 'nowrap',
                background: hasExistingData ? '#fee2e2' : '#dcfce7',
                color: hasExistingData ? '#b91c1c' : '#15803d'
              }}
            >
              {hasExistingData ? 'Active / Locked' : 'Ready to Upload'}
            </span>
          </div>
        </div>
      </div>

      {/* SECTION 1: Unified Fixably Multi-File Ingestion Center (Daily Operational Sync) */}
      {(activePipelineView === 'all' || activePipelineView === 'operational') && (
        <UnifiedFixablyIngestionCenter onStatusChange={handleIngestionStatusChange} />
      )}

      {/* SECTION 2: Fixably / GSX Raw Usage & Dynamic Data Importer (Monthly Forecasting) */}
      {(activePipelineView === 'all' || activePipelineView === 'forecasting') && (
      <div
        className="card"
        style={{
          marginBottom: '20px',
          borderRadius: '14px',
          border: '1px solid #cbd5e1',
          borderTop: '4px solid #6366f1',
          boxShadow: '0 2px 10px rgba(15, 23, 42, 0.05)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px', paddingBottom: '14px', borderBottom: '1px solid #e2e8f0' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: 1, minWidth: '260px' }}>
            <div
              style={{
                width: '42px',
                height: '42px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #eef2ff 0%, #e0e7ff 100%)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                border: '1px solid #c7d2fe'
              }}
            >
              <TrendingUp size={21} color="#4f46e5" />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h2 style={{ fontSize: '17.5px', fontWeight: 800, margin: 0, color: '#0f172a', letterSpacing: '-0.01em' }}>
                  Fixably / GSX Raw Usage &amp; Dynamic Data Importer
                </h2>
                <span
                  style={{
                    fontSize: '10.5px',
                    fontWeight: 800,
                    padding: '2px 8px',
                    borderRadius: '999px',
                    background: '#eef2ff',
                    color: '#4338ca',
                    border: '1px solid #c7d2fe',
                    textTransform: 'uppercase',
                    letterSpacing: '0.02em'
                  }}
                >
                  Monthly Planning Pipeline
                </span>
              </div>
              <p style={{ fontSize: '12.5px', color: 'var(--text-muted)', marginTop: '4px', marginBottom: 0 }}>
                Upload raw repair exports (.csv, .xlsx) from Fixably / GSX. The engine automatically filters for <strong>iPhone 13 and newer (Battery &amp; Display)</strong> and computes forecasts and allocations.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={handleDownloadTemplate}
              title="Download a formatted sample Fixably / GSX CSV file"
            >
              <Download size={14} />
              <span>Download Sample Fixably/GSX CSV</span>
            </button>

            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setShowClearModal(true)}
              title="Reset to fresh empty state with zero forecasts or allocations"
            >
              <RotateCcw size={14} />
              <span>Clear to Empty State</span>
            </button>
          </div>
        </div>

        {/* Superadmin Upload Permission Notice */}
        {!isSuperAdmin && (
          <div
            style={{
              background: '#fffbeb',
              border: '1px solid #fde68a',
              borderRadius: 'var(--radius-sm)',
              padding: '14px 18px',
              marginTop: '16px',
              display: 'flex',
              alignItems: 'center',
              gap: '12px'
            }}
          >
            <ShieldAlert size={22} color="#d97706" style={{ flexShrink: 0 }} />
            <div>
              <strong style={{ color: '#92400e', fontSize: '13.5px' }}>
                Upload Restricted: Super Admin Only
              </strong>
              <p style={{ color: '#b45309', fontSize: '12px', margin: '2px 0 0' }}>
                Only users with the <strong>Superadmin</strong> role are authorized to ingest and apply Forecasting and Master Allocation datasets to the Distribution Center.
              </p>
            </div>
          </div>
        )}

        {/* Configuration Bar: Target Month & Part Scope */}
        <div
          style={{
            marginTop: '16px',
            padding: '14px 18px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-light)',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            gap: '16px',
            alignItems: 'center'
          }}
        >
          {/* Target Month & Year Selector */}
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
              <Calendar size={15} color="var(--primary)" />
              <strong style={{ fontSize: '13px', color: 'var(--text-main)' }}>
                Target Forecast Period (Month &amp; Year):
              </strong>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <select
                ref={monthSelectRef}
                className="form-select"
                value={selectedMonth}
                onChange={(e) => handleMonthChange(e.target.value)}
                disabled={!isSuperAdmin}
                aria-label="Target Ingestion Month"
                style={{
                  flex: 2,
                  minWidth: 0,
                  fontSize: '12.5px',
                  padding: '7px 10px',
                  background: '#fff',
                  color: selectedMonth === '' ? 'var(--text-muted)' : 'var(--text-main)'
                }}
              >
                <option value="" disabled>Select a Month</option>
                <option value="0">January (Jan)</option>
                <option value="1">February (Feb)</option>
                <option value="2">March (Mar)</option>
                <option value="3">April (Apr)</option>
                <option value="4">May (May)</option>
                <option value="5">June (Jun)</option>
                <option value="6">July (Jul)</option>
                <option value="7">August (Aug)</option>
                <option value="8">September (Sep)</option>
                <option value="9">October (Oct)</option>
                <option value="10">November (Nov)</option>
                <option value="11">December (Dec)</option>
              </select>
              <select
                className="form-select"
                value={selectedYear}
                onChange={(e) => handleYearChange(e.target.value)}
                disabled={!isSuperAdmin}
                aria-label="Target Forecast Year"
                style={{
                  flex: 1,
                  minWidth: '92px',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  padding: '7px 10px',
                  background: '#fff',
                  color: 'var(--text-main)'
                }}
              >
                {yearOptions.map((yr) => (
                  <option key={yr} value={String(yr)}>
                    {yr}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Part Filter Scope Selector */}
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
              <Smartphone size={15} color="var(--primary)" />
              <strong style={{ fontSize: '13px', color: 'var(--text-main)' }}>
                Hardware Filter Scope:
              </strong>
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                className={`btn btn-sm ${filterScope === 'ALL_IPHONE_PARTS' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => handleScopeChange('ALL_IPHONE_PARTS')}
                disabled={!isSuperAdmin}
                style={{ fontSize: '12px', flex: 1, padding: '7px 8px', textAlign: 'center', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                title="Forecast & allocate all iPhone parts (Battery, Display, Camera, Back Glass, Mid/Rear)"
              >
                All iPhone Parts
              </button>
              <button
                type="button"
                className={`btn btn-sm ${filterScope === 'IPHONE_13_PLUS_BATTERY_DISPLAY' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => handleScopeChange('IPHONE_13_PLUS_BATTERY_DISPLAY')}
                disabled={!isSuperAdmin}
                style={{ fontSize: '12px', padding: '7px 8px', textAlign: 'center', whiteSpace: 'nowrap' }}
                title="Filter for iPhone Battery & Display parts only"
              >
                Batt & Disp Only
              </button>
              <button
                type="button"
                className={`btn btn-sm ${filterScope === 'ALL_PARTS' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => handleScopeChange('ALL_PARTS')}
                disabled={!isSuperAdmin}
                style={{ fontSize: '12px', padding: '7px 8px', textAlign: 'center', whiteSpace: 'nowrap' }}
                title="Include all hardware categories in the file"
              >
                All Parts
              </button>
            </div>
          </div>

        </div>

        {/* Universal Dropzone */}
        {hasExistingData ? (
          <div
            style={{
              border: '2px dashed #f87171',
              borderRadius: 'var(--radius-md)',
              padding: '36px 20px',
              textAlign: 'center',
              background: '#fef2f2',
              position: 'relative',
              marginTop: '16px',
              boxShadow: '0 4px 12px rgba(239, 68, 68, 0.08)'
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' }}>
              <div
                style={{
                  width: '56px',
                  height: '56px',
                  borderRadius: '50%',
                  background: '#fee2e2',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#dc2626',
                  boxShadow: '0 4px 12px rgba(220, 38, 38, 0.2)'
                }}
              >
                <Lock size={26} />
              </div>
              <div style={{ maxWidth: '640px' }}>
                <strong style={{ fontSize: '16.5px', color: '#991b1b', display: 'block' }}>
                  Upload Locked: Existing System Data Detected
                </strong>
                <p style={{ fontSize: '13px', color: '#b91c1c', marginTop: '6px', lineHeight: '1.5' }}>
                  The system currently holds active operational data for <strong>{existingDataStats.period}</strong> ({existingDataStats.fc.toLocaleString()} Forecast SKUs, {existingDataStats.al.toLocaleString()} Allocations, {existingDataStats.units.toLocaleString()} Records).
                  To maintain data integrity and prevent cross-period duplication, you cannot upload new Fixably or GSX datasets until the current system data has been deleted.
                </p>
              </div>
              {isSuperAdmin && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => setShowClearModal(true)}
                  style={{
                    marginTop: '8px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '10px 20px',
                    fontWeight: 600,
                    fontSize: '13px',
                    cursor: 'pointer'
                  }}
                  title="Wipe current forecasting, allocation, and masterlist data to unlock uploads"
                >
                  <Trash2 size={16} />
                  <span>Delete Current Data to Unlock Upload</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div
            onClick={() => {
              if (isSuperAdmin && selectedMonth === '') {
                showToast('Please select a Target Ingestion Month before uploading a dataset.', 'error');
                monthSelectRef.current?.focus();
              }
            }}
            onDragOver={(e) => {
              if (isSuperAdmin && selectedMonth === '') {
                e.preventDefault();
              }
            }}
            onDrop={(e) => {
              if (isSuperAdmin && selectedMonth === '') {
                e.preventDefault();
                showToast('Please select a Target Ingestion Month before uploading a dataset.', 'error');
                monthSelectRef.current?.focus();
              }
            }}
            style={{
              border: isSuperAdmin ? (selectedMonth !== '' ? '2px dashed var(--primary)' : '2px dashed #f59e0b') : '2px dashed #cbd5e1',
              borderRadius: 'var(--radius-md)',
              padding: '40px 20px',
              textAlign: 'center',
              background: isSuperAdmin ? (selectedMonth !== '' ? 'var(--bg-primary)' : '#fffbeb') : '#f8fafc',
              cursor: isSuperAdmin ? 'pointer' : 'not-allowed',
              position: 'relative',
              marginTop: '16px',
              transition: 'all 0.2s ease',
              opacity: isSuperAdmin ? 1 : 0.75
            }}
          >
            {isSuperAdmin && selectedMonth !== '' && (
              <input
                type="file"
                accept=".xlsx, .xls, .csv"
                onChange={handleFileUpload}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: '100%',
                  opacity: 0,
                  cursor: 'pointer'
                }}
              />
            )}
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' }}>
              <div
                style={{
                  width: '56px',
                  height: '56px',
                  borderRadius: '50%',
                  background: isSuperAdmin ? (selectedMonth !== '' ? 'var(--primary-light)' : '#fef3c7') : '#f1f5f9',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: isSuperAdmin ? (selectedMonth !== '' ? 'var(--primary)' : '#d97706') : '#94a3b8',
                  boxShadow: isSuperAdmin ? (selectedMonth !== '' ? '0 4px 12px rgba(2, 132, 199, 0.2)' : '0 4px 12px rgba(217, 119, 6, 0.15)') : 'none'
                }}
              >
                {!isSuperAdmin ? <Lock size={24} /> : selectedMonth === '' ? <Calendar size={26} /> : isProcessing ? <RefreshCw className="animate-spin" size={26} /> : <UploadCloud size={26} />}
              </div>
              <div>
                <strong style={{ fontSize: '16px', color: isSuperAdmin ? (selectedMonth !== '' ? 'var(--text-main)' : '#92400e') : 'var(--text-muted)' }}>
                  {!isSuperAdmin
                    ? 'Upload Disabled — Super Admin Permission Required'
                    : selectedMonth === ''
                      ? 'Please Select a Target Ingestion Month Above to Unlock Upload'
                      : fileName ? fileName : 'Drag and drop your Fixably/GSX CSV or Excel file here or click to browse'}
                </strong>
                <p style={{ fontSize: '12.5px', color: isSuperAdmin && selectedMonth === '' ? '#b45309' : 'var(--text-muted)', marginTop: '4px' }}>
                  {!isSuperAdmin
                    ? 'Please log in with a Superadmin account to upload new forecast and allocation masterlists.'
                    : selectedMonth === ''
                      ? 'Choose the desired reporting month from the "Target Ingestion Month" dropdown before uploading your dataset.'
                      : <>Target Period: <strong>{MONTH_FULL_NAMES[parseInt(selectedMonth, 10)]} {parseInt(selectedYear, 10) || activePeriod?.year || new Date().getFullYear()}</strong> • Accepts <strong>.CSV</strong> and <strong>.XLSX</strong></>}
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
      )}

      {/* Auto-Detection & Calculation Preview Card */}
      {parsedData && (activePipelineView === 'all' || activePipelineView === 'forecasting') && (
        <div className="card" style={{ border: '2px solid var(--primary)', background: '#f0f9ff', marginBottom: '24px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '16px', flexWrap: 'wrap', gap: '14px' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span className="badge badge-primary" style={{ fontSize: '12px', padding: '4px 10px', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  {parsedData.type === 'RAW_USAGE_PIPELINE' && <Sparkles size={13} />}
                  {parsedData.type === 'FORECAST' && <TrendingUp size={13} />}
                  {parsedData.type === 'ALLOCATION' && <Split size={13} />}
                  {parsedData.type === 'INVENTORY_STOCK' && <Boxes size={13} />}
                  {parsedData.type === 'RAW_USAGE_PIPELINE' ? 'Raw Fixably / GSX Engine Processed' : `Detected: ${parsedData.type.replace('_', ' ')}`}
                </span>
                <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Source: <strong>{fileName}</strong> ({parsedData.sheetName})
                </span>
              </div>

              <h3 style={{ fontSize: '18px', marginTop: '8px', color: 'var(--text-main)' }}>
                {parsedData.type === 'RAW_USAGE_PIPELINE'
                  ? 'Forecasting & Multi-Site Allocations Ready to Apply'
                  : `Ready to Apply "${fileName}" to Live System`}
              </h3>

              <p style={{ fontSize: '13px', color: '#0369a1', marginTop: '2px' }}>
                {parsedData.summary.description}
              </p>
            </div>

            <button
              className="btn btn-primary btn-lg"
              onClick={handleConfirmImport}
              disabled={!isSuperAdmin}
              style={{ boxShadow: 'var(--shadow-md)', minWidth: '220px', cursor: isSuperAdmin ? 'pointer' : 'not-allowed' }}
            >
              <span>Apply & Update Live System</span>
              <ArrowRight size={18} />
            </button>
          </div>

          {/* Quick Metrics KPIs */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginBottom: '16px' }}>
            {parsedData.summary.recordsCount !== undefined && (
              <div style={{ background: '#fff', padding: '12px 14px', borderRadius: '8px', border: '1px solid #bae6fd' }}>
                <div style={{ fontSize: '11px', color: '#0369a1', fontWeight: 600, textTransform: 'uppercase' }}>In-Scope Repairs Matched</div>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#0284c7' }}>{parsedData.summary.recordsCount}</div>
              </div>
            )}
            <div style={{ background: '#fff', padding: '12px 14px', borderRadius: '8px', border: '1px solid #bae6fd' }}>
              <div style={{ fontSize: '11px', color: '#0369a1', fontWeight: 600, textTransform: 'uppercase' }}>Target iPhone Parts</div>
              <div style={{ fontSize: '20px', fontWeight: 700, color: '#0284c7' }}>
                {parsedData.payload?.forecastItems?.length || parsedData.payload?.allocations?.length || parsedData.summary.partsCount || 0}
              </div>
            </div>
            {parsedData.payload?.sites?.length > 0 && (
              <div style={{ background: '#fff', padding: '12px 14px', borderRadius: '8px', border: '1px solid #bae6fd' }}>
                <div style={{ fontSize: '11px', color: '#0369a1', fontWeight: 600, textTransform: 'uppercase' }}>Service Sites Matched</div>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#0284c7' }}>{parsedData.payload.sites.length}</div>
              </div>
            )}
            <div style={{ background: '#fff', padding: '12px 14px', borderRadius: '8px', border: '1px solid #bae6fd' }}>
              <div style={{ fontSize: '11px', color: '#0369a1', fontWeight: 600, textTransform: 'uppercase' }}>Total Demand Forecast</div>
              <div style={{ fontSize: '20px', fontWeight: 700, color: '#0284c7' }}>
                {parsedData.summary.totalForecastedUnits || (parsedData.payload?.forecastItems || []).reduce((acc, f) => acc + (f.final_forecast || f.computed_forecast || 0), 0)} units
              </div>
            </div>
          </div>

          {/* Sub Navigation Tabs */}
          <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
            {parsedData.payload?.forecastItems?.length > 0 && (
              <button
                className={`btn btn-sm ${previewTab === 'forecast' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setPreviewTab('forecast')}
              >
                <TrendingUp size={14} />
                <span>Demand Forecasts ({parsedData.payload.forecastItems.length})</span>
              </button>
            )}
            {parsedData.payload?.allocations?.length > 0 && (
              <button
                className={`btn btn-sm ${previewTab === 'allocation' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setPreviewTab('allocation')}
              >
                <Split size={14} />
                <span>Master Allocations ({parsedData.payload.allocations.length})</span>
              </button>
            )}
            {parsedData.payload?.records?.length > 0 && (
              <button
                className={`btn btn-sm ${previewTab === 'raw' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setPreviewTab('raw')}
              >
                <FileText size={14} />
                <span>In-Scope Repair Records ({parsedData.payload.records.length})</span>
              </button>
            )}
          </div>

          {/* Preview Tab 1: Forecasts */}
          {previewTab === 'forecast' && parsedData.payload?.forecastItems?.length > 0 && (
            <div className="table-container" style={{ maxHeight: '360px', overflowY: 'auto', background: '#fff', borderRadius: '8px' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Part Number</th>
                    <th>Description</th>
                    <th style={{ textAlign: 'center' }}>Monthly Trend</th>
                    <th style={{ textAlign: 'center' }}>{selectedMonth !== '' && !isNaN(parseInt(selectedMonth, 10)) ? `${MONTH_FULL_NAMES[parseInt(selectedMonth, 10)]} Forecast` : (parsedData.detectedPeriod?.label ? `${parsedData.detectedPeriod.label.split(' ')[0]} Forecast` : 'Forecast Demand')}</th>
                    <th style={{ textAlign: 'center' }}>Safety Stock (5%)</th>
                    <th style={{ textAlign: 'center', background: '#ecfdf5', color: '#065f46' }}>Recommended Order</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedData.payload.forecastItems.map(item => (
                    <tr key={item.part_id}>
                      <td className="font-mono"><strong>{item.part_number}</strong></td>
                      <td>{item.description}</td>
                      <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)', fontSize: '12px' }}>
                        {item.ytd_monthly_counts.join(', ')}
                      </td>
                      <td style={{ textAlign: 'center', fontWeight: 700, fontFamily: 'var(--font-sans)' }}>
                        {item.final_forecast || item.computed_forecast}
                      </td>
                      <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)', color: 'var(--text-muted)' }}>
                        {item.safety_stock_units}
                      </td>
                      <td style={{ textAlign: 'center', fontWeight: 700, fontFamily: 'var(--font-sans)', color: '#15803d' }}>
                        {item.recommended_order}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Preview Tab 2: Allocations */}
          {previewTab === 'allocation' && parsedData.payload?.allocations?.length > 0 && (
            <div className="table-container" style={{ maxHeight: '360px', overflowY: 'auto', background: '#fff', borderRadius: '8px' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Part Number</th>
                    <th>Description</th>
                    <th style={{ textAlign: 'right' }}>Stock Price</th>
                    <th style={{ textAlign: 'center', background: '#e0f2fe' }}>Total Parts</th>
                    <th style={{ textAlign: 'right', background: '#e0f2fe' }}>Total Cost</th>
                    <th style={{ textAlign: 'center' }}>W1 Qty</th>
                    <th style={{ textAlign: 'right' }}>W1 Total</th>
                    <th style={{ textAlign: 'center' }}>W2 Qty</th>
                    <th style={{ textAlign: 'right' }}>W2 Total</th>
                    <th style={{ textAlign: 'center' }}>W3 Qty</th>
                    <th style={{ textAlign: 'right' }}>W3 Total</th>
                    <th style={{ textAlign: 'center' }}>W4 Qty</th>
                    <th style={{ textAlign: 'right' }}>W4 Total</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedData.payload.allocations.map(item => {
                    const price = item.stocking_price || 0;
                    const totalQty = item.total_allocated_qty || 0;
                    const totalCost = item.total_stock_cost || (totalQty * price);
                    return (
                      <tr key={item.part_id}>
                        <td className="font-mono"><strong>{item.part_number}</strong></td>
                        <td>{item.description}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-sans)' }}>${price.toFixed(2)}</td>
                        <td style={{ textAlign: 'center', fontWeight: 700, fontFamily: 'var(--font-sans)', color: 'var(--primary)' }}>
                          {totalQty}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 700, fontFamily: 'var(--font-sans)' }}>
                          ${totalCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)' }}>{item.w1_qty ?? 0}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-sans)' }}>${((item.w1_cost ?? (item.w1_qty * price)) || 0).toFixed(2)}</td>
                        <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)' }}>{item.w2_qty ?? 0}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-sans)' }}>${((item.w2_cost ?? (item.w2_qty * price)) || 0).toFixed(2)}</td>
                        <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)' }}>{item.w3_qty ?? 0}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-sans)' }}>${((item.w3_cost ?? (item.w3_qty * price)) || 0).toFixed(2)}</td>
                        <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)' }}>{item.w4_qty ?? 0}</td>
                        <td style={{ textAlign: 'right', fontFamily: 'var(--font-sans)' }}>${((item.w4_cost ?? (item.w4_qty * price)) || 0).toFixed(2)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Preview Tab 3: Raw Repair Records */}
          {parsedData.type === 'RAW_USAGE_PIPELINE' && previewTab === 'raw' && (
            <div className="table-container" style={{ maxHeight: '360px', overflowY: 'auto', background: '#fff', borderRadius: '8px' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Repair #</th>
                    <th>Date / Month</th>
                    <th>Branch / Site</th>
                    <th>Part Number</th>
                    <th>Description</th>
                    <th style={{ textAlign: 'center' }}>Qty</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedData.payload.records.slice(0, 100).map((rec, idx) => (
                    <tr key={idx}>
                      <td className="font-mono">{rec.repairNumber}</td>
                      <td>{rec.closedDate}</td>
                      <td>{rec.rawSiteName || rec.siteId}</td>
                      <td className="font-mono"><strong>{rec.partNumber}</strong></td>
                      <td>{rec.description}</td>
                      <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)' }}>{rec.quantity}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {parsedData.payload.records.length > 100 && (
                <div style={{ textAlign: 'center', padding: '8px', fontSize: '12px', color: 'var(--text-muted)' }}>
                  Showing first 100 of {parsedData.payload.records.length} records. All records will be saved.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* High-Security Clear Data Confirmation Modal */}
      {showClearModal && (
        <ClearDataConfirmationModal
          isOpen={showClearModal}
          onClose={() => setShowClearModal(false)}
          title="Reset System to Fresh Empty State"
        />
      )}

      {/* Google Drive Automated Import Sync & Archiving Modal */}
      <DriveAutoSyncModal
        isOpen={driveModalState.isOpen}
        stage={driveModalState.stage}
        statusMessage={driveModalState.statusMessage}
        forecastResult={driveModalState.forecastResult}
        allocationResult={driveModalState.allocationResult}
        errorMessage={driveModalState.errorMessage}
        onClose={handleProceedAfterDriveSync}
        onProceed={handleProceedAfterDriveSync}
      />
    </div>
  );
}

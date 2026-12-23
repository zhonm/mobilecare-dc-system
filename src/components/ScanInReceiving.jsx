import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useApp } from '../context/AppContext';
import {
  Barcode,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
  UploadCloud,
  FileSpreadsheet,
  Download,
  X,
  FileText,
  RefreshCw,
  Search,
  Check,
  BookmarkPlus,
  Building2,
  Database,
  Trash2,
  PackageCheck,
  ShieldAlert,
  ShieldCheck,
  Layers,
  Tag,
  ArrowLeftRight,
  AlertTriangle,
  Copy,
  Boxes,
  User,
  Lock,
  Shield,
  Package,
  History,
  Edit3
} from 'lucide-react';
import MovementHistoryModal from './MovementHistoryModal';
import {
  parseScanInPartsFile,
  parseMultiBranchInventoryWorkbook,
  downloadScanInTemplate
} from '../utils/excelParser';
import { resolvePartInfo, normalizeInventoryUnits, validateAppleSerialNumber } from '../utils/partResolver';
import { formatPartDate } from '../utils/dateUtils';
import { exportPmgBranchInventoryToExcel, exportDcCompleteStockInventoryToExcel } from '../utils/stockExportUtils';
import { barcodeAudio } from '../utils/barcodeAudio';
import { filterAvailableDcInStockUnits } from '../utils/appContextHelpers';
import SaveIntakeRecordModal from './SaveIntakeRecordModal';
import IntakeRecords from './IntakeRecords';
import RequestParts from './RequestParts';
import ScanInAuditTrailPanel from './ScanInAuditTrailPanel';
import { doesAuditRecordBelongToSite } from '../services/scanInAuditService';
import { loadScanInAuditLedger, subscribeScanInAuditSync } from '../services/scanInAuditService';
import CtsImportExportModal from './CtsImportExportModal';
import {
  generateCtsSiteToDcPackingListPDF,
  buildNextCtsManifestRef,
  parseCtsManifestRefDate
} from '../utils/pdfGenerator';
import { resolveCtsOriginSite } from '../utils/ctsSpreadsheetEngine';
import { calculateDeclaredValuePHP, resolveItemStockingPrice, DECLARED_VALUE_EXCHANGE_RATE } from '../utils/shipmentHelpers';

// Pure category & assignment classification helpers
function isUnitCts(u) {
  if (!u) return false;
  const a = String(u.intake_assignment || u.part_assignment || u.assignment || u.notes || '').trim().toUpperCase();
  return /\bCTS\b/.test(a) || a.includes('CONVERT TO STOCK') || Boolean(u.isCts);
}

function isUnitTransferParts(u) {
  if (!u) return false;
  const a = String(u.intake_assignment || u.part_assignment || u.assignment || u.notes || '').trim().toUpperCase();
  return (a.includes('TRANSFER PARTS') || a === 'TRANSFER' || Boolean(u.isTransferParts)) && !isUnitCts(u);
}

function isUnitSvnr(u) {
  if (!u) return false;
  const a = String(u.intake_assignment || u.part_assignment || u.assignment || u.notes || '').trim().toUpperCase();
  return (a.includes('SVNR') || a.includes('NON-REPAIR') || a.includes('NON REPAIR') || Boolean(u.isSvnr)) && !isUnitTransferParts(u) && !isUnitCts(u);
}

function isUnitCrbr(u) {
  if (!u) return false;
  const a = String(u.intake_assignment || u.part_assignment || u.assignment || u.notes || '').trim().toUpperCase();
  return (a.includes('CRBR') || Boolean(u.isCrbr)) && !isUnitSvnr(u) && !isUnitTransferParts(u) && !isUnitCts(u);
}

function isUnitForecasting(u) {
  return !isUnitCts(u) && !isUnitSvnr(u) && !isUnitCrbr(u) && !isUnitTransferParts(u);
}

export default function ScanInReceiving({ initialTab = 'station', onNavigateTab: propNavigateTab }) {
  const {
    addScanInUnit,
    deleteScanInUnit,
    batchImportCtsUnits,
    updateExistingCtsShipment,
    confirmCtsUnitsReceived,
    updateCtsUnitsManifestRef,
    clearSiteParts,
    updateUnitAssignment,
    updateUnitDetails,
    batchAddScanInUnits,
    purchaseOrders,
    selectedPoId: globalSelectedPoId,
    setSelectedPoId: setGlobalSelectedPoId,
    parts,
    ctCatalog = [],
    categories = [],
    inventoryUnits,
    dcIntakeRecords,
    showToast,
    _setActiveTab,
    setActiveTab,
    setPmgSubTab,
    activePackDraft,
    shipments,
    currentUser,
    sites = [],
    getStockOnHandForSite,
  } = useApp();

  const onNavigateTab = propNavigateTab || setActiveTab;

  const isPmgUser = currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor';
  const isSuperadmin = currentUser?.role === 'SUPERADMIN' || currentUser?.role === 'superadmin';

  // Top Segmented Tab:
  // Superadmin: 'station' (DC Receive Scan-In Station) | 'records' (DC Stock Records)
  // PMG: 'stock' (Branch Stock On Hand) | 'station' (Branch Receive Scan-In Station)
  const [activeReceiveTab, setActiveReceiveTab] = useState(() => {
    if (initialTab && initialTab !== 'default') return initialTab;
    if (isPmgUser) {
      try {
        return localStorage.getItem('mdc_pmg_receive_tab') || 'stock';
      } catch (e) {
        return 'stock';
      }
    }
    return 'station';
  });

  useEffect(() => {
    if (initialTab && initialTab !== 'default') {
      setActiveReceiveTab(initialTab);
    }
  }, [initialTab]);

  const userSiteObj = useMemo(() => {
    const rawId = currentUser?.siteId || currentUser?.site_id;
    const rawCode = currentUser?.siteCode || currentUser?.site_code;
    return sites.find(s =>
      (rawId && (s.id === rawId || s.code === rawId)) ||
      (rawCode && (s.code === rawCode || s.id === rawCode))
    ) || sites[0] || {};
  }, [sites, currentUser?.siteId, currentUser?.site_id, currentUser?.siteCode, currentUser?.site_code]);

  const dcSiteObj = useMemo(() => {
    return sites.find(s => s.is_dc || s.code === 'DC-MDC' || s.code === 'DC') || { id: 'site-dc', code: 'DC-MDC', name: 'Distribution Center' };
  }, [sites]);

  const activeReceivingSite = useMemo(() => {
    if (isPmgUser) return userSiteObj;
    return dcSiteObj;
  }, [isPmgUser, userSiteObj, dcSiteObj]);

  const [auditRecordCount, setAuditRecordCount] = useState(0);
  useEffect(() => {
    let mounted = true;
    const refreshCount = () => {
      loadScanInAuditLedger().then(list => {
        if (!mounted) return;
        const arr = Array.isArray(list) ? list : [];
        const scoped = isPmgUser
          ? arr.filter(r => doesAuditRecordBelongToSite(r, activeReceivingSite))
          : arr;
        setAuditRecordCount(scoped.length);
      }).catch(() => {});
    };
    // Defer IndexedDB ledger count slightly so initial tab paint is never blocked
    const initTimer = setTimeout(refreshCount, 180);
    const unsub = subscribeScanInAuditSync(refreshCount);
    return () => {
      mounted = false;
      clearTimeout(initTimer);
      unsub();
    };
  }, [inventoryUnits?.length, isPmgUser, activeReceivingSite]);

  // PMG Site View Modes (Unified own-site stock + network summary): 'site_available' | 'site_summary'
  const [pmgViewMode, setPmgViewMode] = useState('site_available');

  // Edit Own-Site Stock Record Modal State (all edits permanently recorded in Audit Trail)
  const [unitToEdit, setUnitToEdit] = useState(null);
  const [editUnitForm, setEditUnitForm] = useState({
    part_number: '',
    serial_number: '',
    box_number: 1,
    received_at: '',
    notes: ''
  });
  const [isSavingUnitEdit, setIsSavingUnitEdit] = useState(false);

  const openEditUnitModal = useCallback((unit) => {
    if (!unit) return;
    setUnitToEdit(unit);
    setEditUnitForm({
      part_number: unit.part_number || '',
      serial_number: unit.serial_number || '',
      box_number: unit.box_number || 1,
      received_at: unit.received_at ? String(unit.received_at).slice(0, 10) : '',
      notes: unit.notes || ''
    });
  }, []);

  const handleSaveUnitEdit = async (e) => {
    e.preventDefault();
    if (!unitToEdit || typeof updateUnitDetails !== 'function') return;
    const cleanPn = String(editUnitForm.part_number || '').trim().toUpperCase();
    const cleanSn = String(editUnitForm.serial_number || '').trim().toUpperCase();
    if (!cleanPn || !cleanSn) {
      showToast?.('Part Number and Serial Number are required.', 'warning');
      return;
    }
    setIsSavingUnitEdit(true);
    try {
      const res = await updateUnitDetails(unitToEdit.serial_number, {
        unitId: unitToEdit.id || null,
        part_number: cleanPn,
        serial_number: cleanSn,
        box_number: Number(editUnitForm.box_number) || 1,
        received_at: editUnitForm.received_at ? `${editUnitForm.received_at}T12:00:00.000Z` : undefined,
        notes: editUnitForm.notes
      });
      if (res?.success) {
        setUnitToEdit(null);
      }
    } finally {
      setIsSavingUnitEdit(false);
    }
  };

  // Detect whether a unit belongs to DC stock (which PMG users are strictly barred from viewing/accessing)
  const isDcStockUnit = useCallback((unit) => {
    if (!unit) return false;
    const siteId = String(unit.current_site_id || unit.site_id || unit.siteId || '').toLowerCase();
    const siteCode = String(unit.site_code || unit.siteCode || '').toUpperCase();
    return (
      siteId === 'site-dc' || siteId === 'dc' ||
      siteCode === 'DC-MDC' || siteCode === 'DC' || siteCode.startsWith('DC-') ||
      (!siteId && !siteCode)
    );
  }, []);

  // Determine if the specified inventory unit was added/received by the current logged-in user
  const isUnitAddedByCurrentUser = useCallback((unit) => {
    if (!currentUser || !unit) return false;
    if (currentUser.role === 'superadmin') return true;
    const curId = String(currentUser.id || '').trim();
    const curName = String(currentUser.fullName || currentUser.name || '').trim().toLowerCase();
    const unitAddedId = String(unit.added_by_user_id || unit.received_by_id || '').trim();
    const unitAddedName = String(unit.received_by || unit.saved_by_name || '').trim().toLowerCase();
    if (curId && unitAddedId && curId === unitAddedId) return true;
    if (curName && unitAddedName && curName === unitAddedName) return true;
    return false;
  }, [currentUser]);

  // Determine if a unit belongs to the current user's assigned branch location
  const isUnitInCurrentUserSite = useCallback((unit) => {
    if (!currentUser || !unit) return false;
    if (currentUser.role === 'superadmin' || currentUser.role === 'admin') return true;

    const userSiteId = String(currentUser.siteId || currentUser.site_id || userSiteObj?.id || '').trim().toLowerCase();
    const userSiteCode = String(currentUser.siteCode || currentUser.site_code || userSiteObj?.code || '').trim().toUpperCase();

    const uSiteId = String(unit.current_site_id || unit.site_id || unit.siteId || '').trim().toLowerCase();
    const uSiteCode = String(unit.site_code || unit.siteCode || '').trim().toUpperCase();

    // Direct match by ID
    if (userSiteId && uSiteId && userSiteId === uSiteId) return true;
    // Direct match by Code
    if (userSiteCode && uSiteCode && userSiteCode === uSiteCode) return true;
    // Cross-match if userSiteId is a code or uSiteId is a code
    if (userSiteCode && uSiteId && userSiteCode.toLowerCase() === uSiteId) return true;
    if (userSiteId && uSiteCode && userSiteId.toUpperCase() === uSiteCode) return true;

    // Match via sites catalog lookup
    if (userSiteObj?.id && (uSiteId === userSiteObj.id.toLowerCase() || uSiteCode === userSiteObj.code?.toUpperCase())) return true;
    if (userSiteObj?.code && (uSiteCode === userSiteObj.code.toUpperCase() || uSiteId === userSiteObj.code.toLowerCase())) return true;

    // Match via active receiving site if in PMG mode
    if (isPmgUser && activeReceivingSite) {
      const activeId = String(activeReceivingSite.id || '').toLowerCase();
      const activeCode = String(activeReceivingSite.code || '').toUpperCase();
      if (activeId && uSiteId && activeId === uSiteId) return true;
      if (activeCode && uSiteCode && activeCode === uSiteCode) return true;
    }

    return false;
  }, [currentUser, userSiteObj, isPmgUser, activeReceivingSite]);

  // Determine whether current user has permission to view authentic serial number of a unit
  // Rule: Serials for the user's assigned site and user-added parts must remain visible.
  // Serials for other external sites are masked/protected.
  const canViewUnitSerial = useCallback((unit) => {
    if (!currentUser || !unit) return false;
    if (currentUser.role === 'superadmin' || currentUser.role === 'admin') return true;
    if (isUnitInCurrentUserSite(unit)) return true;
    if (isUnitAddedByCurrentUser(unit)) return true;
    return false;
  }, [currentUser, isUnitInCurrentUserSite, isUnitAddedByCurrentUser]);

  const pmgIncomingShipments = useMemo(() => {
    if (!isPmgUser) return [];
    return (shipments || []).filter(sh => {
      if (!sh.items || sh.items.length === 0) return false;
      const isShipped = sh.status === 'shipped' || sh.status === 'in_transit';
      if (!isShipped) return false;
      const shSite = sites.find(s => s.id === sh.site_id || s.code === sh.site_code) || {};
      return (
        shSite.id === userSiteObj.id ||
        shSite.code === userSiteObj.code ||
        sh.site_id === userSiteObj.id ||
        sh.site_code === userSiteObj.code ||
        sh.site_id === currentUser?.siteId ||
        sh.site_code === currentUser?.siteCode
      );
    });
  }, [shipments, isPmgUser, userSiteObj, sites, currentUser?.siteId, currentUser?.siteCode]);

  // Verified in-stock parts count for this branch to display on the tab badge
  const branchStockUnitsCount = useMemo(() => {
    if (!activeReceivingSite?.id && !activeReceivingSite?.code) return 0;
    if (typeof getStockOnHandForSite === 'function') {
      const siteStock = getStockOnHandForSite(activeReceivingSite.id || activeReceivingSite.code);
      if (siteStock && typeof siteStock.totalInStock === 'number') {
        return siteStock.totalInStock;
      }
    }
    const siteId = activeReceivingSite.id;
    const siteCode = activeReceivingSite.code;
    return (inventoryUnits || []).filter(u => {
      const uSiteId = u.current_site_id || u.siteId;
      const uSiteCode = u.site_code || u.siteCode;
      const matchesSite = (siteId && uSiteId === siteId) || (siteCode && uSiteCode === siteCode);
      return matchesSite && String(u.status || '').toLowerCase() === 'in_stock';
    }).length;
  }, [inventoryUnits, activeReceivingSite, getStockOnHandForSite]);
  
  const [selectedPoId, setSelectedPoId] = useState(() => {
    return globalSelectedPoId || '';
  });

  useEffect(() => {
    if (globalSelectedPoId) {
      setSelectedPoId(globalSelectedPoId);
    }
  }, [globalSelectedPoId]);

  const handlePoChange = (poId) => {
    setSelectedPoId(poId);
    if (setGlobalSelectedPoId) {
      setGlobalSelectedPoId(poId);
    }
  };

  const activePo = useMemo(() => {
    return purchaseOrders.find(p => p.id === selectedPoId) || null;
  }, [purchaseOrders, selectedPoId]);
  const [partNumberInput, setPartNumberInput] = useState('');
  const [serialInput, setSerialInput] = useState('');
  const [scanResult, setScanResult] = useState(null); // { type: 'success' | 'error', message: '' }
  const [isSaveIntakeModalOpen, setIsSaveIntakeModalOpen] = useState(false);
  const [unitToDelete, setUnitToDelete] = useState(null);
  const [isDeletingUnit, setIsDeletingUnit] = useState(false);
  const [deletionReason, setDeletionReason] = useState('Wrong Serial Scanned');
  const [customDeletionReason, setCustomDeletionReason] = useState('');
  const [showPnDropdown, setShowPnDropdown] = useState(false);

  // CTS (Convert to Stock) Dedicated Manual Input State
  const todayIsoDate = new Date().toISOString().split('T')[0];
  const [ctsModel, setCtsModel] = useState('');
  const [ctsRepairId, setCtsRepairId] = useState('');
  const [ctsCoNumber, setCtsCoNumber] = useState('');
  const [ctsArNumber, setCtsArNumber] = useState('');
  const [ctsPartDescription, setCtsPartDescription] = useState('');
  const [ctsStockType, setCtsStockType] = useState('Seed Stock');
  const [ctsOriginSite, setCtsOriginSite] = useState('');
  const [ctsReceivedDate, setCtsReceivedDate] = useState(todayIsoDate);
  const [isCtsImportModalOpen, setIsCtsImportModalOpen] = useState(false);
  const [ctsModalTargetBatchKey, setCtsModalTargetBatchKey] = useState('');
  const [ctsConfirmModal, setCtsConfirmModal] = useState(null);
  const [isConfirmingCts, setIsConfirmingCts] = useState(false);
  const [ctsPdfDownloadModal, setCtsPdfDownloadModal] = useState(null);
  const [isGeneratingCtsPdf, setIsGeneratingCtsPdf] = useState(false);

  // Branch sites available as CTS Origin Site (excludes DC itself)
  const ctsOriginSiteOptions = useMemo(() => {
    return (sites || [])
      .filter(s => {
        if (!s) return false;
        const code = String(s.code || '').trim().toUpperCase();
        if (s.is_dc || code === 'DC-MDC' || code === 'DC' || code === 'MDC') return false;
        return Boolean(code || s.name);
      })
      .sort((a, b) => String(a.code || a.name || '').localeCompare(String(b.code || b.name || '')));
  }, [sites]);


  // Part Intake Assignment: 'MDC - Forecasting' | 'DC - CRBR' | 'SVNR - Service Non-Repair'
  const [intakeAssignment, setIntakeAssignment] = useState(() => {
    try {
      const migrated = localStorage.getItem('mdc_intake_assignment_default_v2');
      if (!migrated) {
        localStorage.setItem('mdc_intake_assignment_default_v2', 'true');
        localStorage.setItem('mdc_intake_assignment', 'MDC - Forecasting');
        return 'MDC - Forecasting';
      }
      return localStorage.getItem('mdc_intake_assignment') || 'MDC - Forecasting';
    } catch (e) {
      return 'MDC - Forecasting';
    }
  });

  // Keep intakeAssignmentRef synced to eliminate any closure stale-state during rapid barcode scanner firing
  const intakeAssignmentRef = useRef(intakeAssignment);
  useEffect(() => {
    intakeAssignmentRef.current = intakeAssignment;
    try {
      localStorage.setItem('mdc_intake_assignment', intakeAssignment);
    } catch (e) {}
  }, [intakeAssignment]);

  // Auto-Receive Feature State with localStorage persistence (Default ON for fast workflow)
  const [autoReceive, setAutoReceive] = useState(() => {
    try {
      const key = isPmgUser ? 'mdc_pmg_auto_receive' : 'mdc_auto_receive';
      const saved = localStorage.getItem(key);
      return saved !== null ? JSON.parse(saved) : true; // Default ON for seamless warehouse/branch workflow
    } catch (e) {
      return true;
    }
  });

  const [keepPartNumber, setKeepPartNumber] = useState(() => {
    try {
      const key = isPmgUser ? 'mdc_pmg_keep_pn' : 'mdc_keep_pn';
      const saved = localStorage.getItem(key);
      return saved !== null ? JSON.parse(saved) : true; // Keep P/N by default for batch serial scanning
    } catch (e) {
      return true;
    }
  });

  // Sync Auto-Receive settings to localStorage
  useEffect(() => {
    try {
      const key = isPmgUser ? 'mdc_pmg_auto_receive' : 'mdc_auto_receive';
      localStorage.setItem(key, JSON.stringify(autoReceive));
    } catch (e) {}
  }, [autoReceive, isPmgUser]);

  useEffect(() => {
    try {
      const key = isPmgUser ? 'mdc_pmg_keep_pn' : 'mdc_keep_pn';
      localStorage.setItem(key, JSON.stringify(keepPartNumber));
    } catch (e) {}
  }, [keepPartNumber, isPmgUser]);

  // In-memory scans state for current component lifecycle (cleared on unmount/session switch)
  const [sessionScans, setSessionScans] = useState([]);

  // Ensure persistent cross-user session scans cache is thoroughly cleared
  useEffect(() => {
    try {
      localStorage.removeItem('mdc_recent_scans');
    } catch (e) {}
  }, []);

  // View & Filter States for Table (Defaults to All Authorized In-Stock)
  const [assignmentFilter, setAssignmentFilter] = useState('ALL'); // 'ALL' | 'MDC - Forecasting' | 'DC - CRBR' | 'SVNR' | 'Transfer Parts' | 'CTS - Convert to Stock' | 'ON_HOLD'
  const [categoryFilter, setCategoryFilter] = useState('ALL'); // 'ALL' | category code
  const [originSiteFilter, setOriginSiteFilter] = useState('ALL'); // 'ALL' | normalized origin site code (In-Stock only)
  const [sortMode, setSortMode] = useState('site_asc'); // 'site_asc' | 'date_desc' | 'date_asc' | 'part_asc'
  const [ctsInStockGroupedView, setCtsInStockGroupedView] = useState(true); // Group in-stock CTS units by single combined PL #
  const [tableSearch, setTableSearch] = useState('');

  const handleCopySerial = (serial) => {
    if (!serial) return;
    try {
      navigator.clipboard?.writeText(serial);
      showToast(`Copied serial #${serial} to clipboard`, 'info');
    } catch (e) {}
  };

  const getCategoryBadgeStyle = (catCode = '') => {
    const code = String(catCode).toUpperCase();
    if (code.includes('BATTERY')) return { background: '#fef3c7', color: '#b45309', border: '1px solid #fde68a' };
    if (code.includes('DISPLAY')) return { background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd' };
    if (code.includes('CAMERA')) return { background: '#f3e8ff', color: '#7e22ce', border: '1px solid #e9d5ff' };
    if (code.includes('BACK') || code.includes('GLASS')) return { background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' };
    if (code.includes('MID') || code.includes('REAR')) return { background: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca' };
    return { background: '#f1f5f9', color: '#475569', border: '1px solid #e2e8f0' };
  };

  // Helper functions for Part Intake Assignment Classification


  // Import Modal State
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [modalAssignment, setModalAssignment] = useState('MDC - Forecasting');
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [parsedBatch, setParsedBatch] = useState(null);
  const [modalPoId, setModalPoId] = useState(purchaseOrders[0]?.id || '');
  const [importFilter, setImportFilter] = useState('ALL'); // 'ALL' | 'VALID' | 'DUPLICATE'
  const [isClearSiteModalOpen, setIsClearSiteModalOpen] = useState(false);
  const [isClearingSiteParts, setIsClearingSiteParts] = useState(false);
  const [clearSiteScope, setClearSiteScope] = useState('CURRENT');
  const [clearBeforeBatchImport, setClearBeforeBatchImport] = useState(false);

  const pnInputRef = useRef(null);
  const serialInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const autoScanTimerRef = useRef(null);
  const dropdownRef = useRef(null);
  const isScanningRef = useRef(false);
  const sessionSerialsSetRef = useRef(new Set());
  const lastSuccessScanRef = useRef({ serial: '', timestamp: 0 });

  // Keep synchronous deduplication set in sync with session scans
  useEffect(() => {
    const nextSet = new Set();
    (sessionScans || []).forEach(u => {
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s) nextSet.add(s);
    });
    sessionSerialsSetRef.current = nextSet;
  }, [sessionScans]);

  // Auto-focus Part Number input on mount
  useEffect(() => {
    pnInputRef.current?.focus();
    return () => {
      if (autoScanTimerRef.current) {
        clearTimeout(autoScanTimerRef.current);
      }
    };
  }, []);

  // Close suggestions dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target) && pnInputRef.current && !pnInputRef.current.contains(e.target)) {
        setShowPnDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Sync modal PO with hero PO when opening
  useEffect(() => {
    if (isImportModalOpen) {
      setModalPoId(selectedPoId);
      setModalAssignment(intakeAssignment);
    }
  }, [isImportModalOpen, selectedPoId, intakeAssignment]);

  // Real-time resolved Apple genuine part from user's current P/N or description input
  const matchedPart = useMemo(() => {
    return resolvePartInfo(partNumberInput, parts);
  }, [partNumberInput, parts]);

  // Auto-fill empty CTS Model & Part Description when a known hardware part is matched in CTS mode
  useEffect(() => {
    if (intakeAssignment !== 'CTS - Convert to Stock' || !matchedPart) return;
    if (!ctsPartDescription && matchedPart.description) {
      setCtsPartDescription(matchedPart.description);
    }
    if (!ctsModel && (matchedPart.iphone_model || matchedPart.model)) {
      setCtsModel(matchedPart.iphone_model || matchedPart.model);
    }
  }, [intakeAssignment, matchedPart, ctsPartDescription, ctsModel]);

  // Detect dedicated Consumables & Tools catalog matches only (never hijack hardware repair parts mirrored from Master Catalog)
  const matchedCtItem = useMemo(() => {
    if (matchedPart) return null;
    if (intakeAssignment === 'CTS - Convert to Stock') return null;
    const clean = String(partNumberInput || '').trim().toUpperCase();
    if (!clean) return null;
    return (ctCatalog || []).find(c =>
      !c.is_master_catalog_mirror &&
      c.category !== 'Master Catalog' &&
      String(c.part_number || '').trim().toUpperCase() === clean
    ) || null;
  }, [partNumberInput, ctCatalog, matchedPart, intakeAssignment]);

  // Autocomplete Suggestions for Part Number field
  const suggestedParts = useMemo(() => {
    if (!partNumberInput.trim()) return [];
    const q = partNumberInput.toLowerCase().trim();
    return (parts || []).filter(p => {
      const pn = (p.part_number || '').toLowerCase();
      const desc = (p.description || '').toLowerCase();
      const model = (p.iphone_model || '').toLowerCase();
      return pn.includes(q) || desc.includes(q) || model.includes(q);
    }).slice(0, 6);
  }, [partNumberInput, parts]);

  // Lazy on-demand lookup map for serial numbers already present in the active site (only built when a serial is typed/scanned)
  const systemSerialsCache = useMemo(
    () => ({ map: null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionScans, inventoryUnits, activeReceivingSite, dcSiteObj?.id, dcSiteObj?.code]
  );

  const getSystemSerialsMap = useCallback(() => {
    if (systemSerialsCache.map) return systemSerialsCache.map;
    const map = new Map();
    const isDcMode = Boolean(activeReceivingSite?.is_dc) ||
      activeReceivingSite.id === 'site-dc' ||
      activeReceivingSite.code === 'DC-MDC' ||
      activeReceivingSite.code === 'DC' ||
      activeReceivingSite.id === dcSiteObj?.id ||
      activeReceivingSite.code === dcSiteObj?.code;

    // 1. Current Session Scans (highest priority / most immediate)
    (sessionScans || []).forEach((u, idx) => {
      if (!u || u.is_deleted || u.status === 'deleted') return;
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s && !map.has(s)) {
        map.set(s, {
          serial_number: s,
          part_number: u.part_number,
          description: u.description || 'Genuine Apple Part',
          assignment: u.intake_assignment || u.notes || 'Received Stock',
          received_at: u.received_at || new Date().toISOString(),
          location: `Current Session (Item #${idx + 1})`
        });
      }
    });

    // 2. Active Site Inventory Units (Strict Site Isolation)
    (inventoryUnits || []).forEach(u => {
      if (!u || u.is_deleted || u.status === 'deleted') return;
      const unitIsDc = u.current_site_id === 'site-dc' ||
        u.current_site_id === dcSiteObj?.id ||
        u.current_site_id === activeReceivingSite?.id ||
        u.site_code === 'DC-MDC' ||
        u.site_code === 'DC' ||
        u.site_code === dcSiteObj?.code ||
        u.site_code === activeReceivingSite?.code ||
        (!u.current_site_id && !u.site_code);
      const isSiteMatch = isDcMode ? unitIsDc : (u.current_site_id === activeReceivingSite.id || u.site_code === activeReceivingSite.code);
      if (!isSiteMatch) return; // Completely ignore other sites to avoid false cross-site conflicts

      if (isDcMode) {
        const isCtsUnit = Boolean(
          String(u.status || '').toLowerCase() === 'on_hold' ||
          u.is_cts ||
          u.cts_origin_site ||
          u.cts_repair_id ||
          u.cts_imported_at ||
          String(u.intake_assignment || '').toUpperCase().includes('CTS')
        );
        const recvDate = (u.received_at || '').substring(0, 10);
        if (!isCtsUnit && recvDate && recvDate < '2026-09-01') return;
        if (!isCtsUnit && (u.is_generated || String(u.id || '').startsWith('unit-mdc') || (recvDate === '2026-09-01' && u.po_number))) return;
      }

      // Only check active units that are currently in stock, allocated, or packed
      if (u.status !== 'in_stock' && u.status !== 'allocated' && u.status !== 'packed' && u.status) return;

      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s && !map.has(s)) {
        map.set(s, {
          serial_number: s,
          part_number: u.part_number,
          description: u.description || 'Genuine Apple Part',
          assignment: u.intake_assignment || u.notes || (isDcMode ? 'DC Warehouse Stock' : `${activeReceivingSite.code} Stock`),
          received_at: u.received_at || u.created_at,
          location: u.status === 'packed' || u.status === 'shipped' ? 'Packed in Outbound Shipment' : (isDcMode ? 'DC Inventory Stock' : `${activeReceivingSite.code} Stock`)
        });
      }
    });

    systemSerialsCache.map = map;
    return map;
  }, [systemSerialsCache, sessionScans, inventoryUnits, activeReceivingSite, dcSiteObj?.id, dcSiteObj?.code]);

  // Lazy on-demand lookup map for parts previously shipped to another site (only built when a serial is typed/scanned; avoids expensive toLocaleDateString in hot loops)
  const shippedSerialsCache = useMemo(
    () => ({ map: null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shipments, inventoryUnits, sites, dcSiteObj?.id]
  );

  const getShippedSerialsLookupMap = useCallback(() => {
    if (shippedSerialsCache.map) return shippedSerialsCache.map;
    const map = new Map();
    const sitesById = new Map((sites || []).map(s => [s.id, s]));
    const sitesByCode = new Map((sites || []).map(s => [String(s.code || '').toUpperCase(), s]));

    // 1. Scan all non-cancelled shipments (most recent first)
    const sortedShipments = [...(shipments || [])].reverse();
    sortedShipments.forEach(sh => {
      if (!sh || sh.status === 'cancelled' || !Array.isArray(sh.items)) return;
      const siteObj = sitesById.get(sh.site_id) ||
        sitesByCode.get(String(sh.site_code || sh.destination_site_code || '').toUpperCase()) ||
        (sites || []).find(s => s.name === sh.site_name || s.name === sh.destination_site_name);
      const resolvedSiteCode = siteObj?.code || sh.site_code || sh.destination_site_code || 'Branch Site';
      const resolvedSiteName = siteObj?.name || sh.site_name || sh.destination_site_name || 'Service Partner Site';
      const manifestRef = sh.invoice_ref || sh.shipment_number || 'Packing List';
      const shipDate = sh.shipment_date || sh.created_date || (sh.created_at ? String(sh.created_at).substring(0, 10) : 'N/A');

      sh.items.forEach(it => {
        if (!it) return;
        const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
        if (s && !map.has(s)) {
          map.set(s, {
            serial_number: s,
            part_number: it.part_number || '',
            description: it.description || 'Genuine Apple Part',
            manifest_ref: manifestRef,
            shipment_id: sh.id,
            shipment_status: sh.status || 'shipped',
            shipment_date: shipDate,
            site_code: resolvedSiteCode,
            site_name: resolvedSiteName,
            carrier: sh.carrier || sh.courier || 'Standard Freight',
            tracking_number: sh.tracking_number || '',
            box_number: it.box_number || 1,
            assignment: it.intake_assignment || 'Transfer Parts',
            location: `Shipped to ${resolvedSiteCode} (${manifestRef})`,
            isShippedToSite: true
          });
        }
      });
    });

    // 2. Also include any inventoryUnits currently assigned to another branch site or marked 'shipped'/'packed'
    (inventoryUnits || []).forEach(u => {
      if (!u || u.is_deleted || u.status === 'deleted') return;
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (!s || map.has(s)) return;
      const unitIsDc = u.current_site_id === 'site-dc' ||
        u.current_site_id === dcSiteObj?.id ||
        u.site_code === 'DC-MDC' ||
        u.site_code === 'DC' ||
        (!u.current_site_id && !u.site_code);
      if (!unitIsDc || u.status === 'shipped' || u.status === 'packed') {
        const siteObj = sitesById.get(u.current_site_id || u.destination_site_id) ||
          sitesByCode.get(String(u.site_code || '').toUpperCase());
        const resolvedSiteCode = siteObj?.code || u.site_code || 'Branch Site';
        const resolvedSiteName = siteObj?.name || u.site_name || 'Service Partner Site';
        const rawDate = u.shipped_at || u.received_at || '';
        map.set(s, {
          serial_number: s,
          part_number: u.part_number || '',
          description: u.description || 'Genuine Apple Part',
          manifest_ref: u.previous_manifest_ref || u.shipment_number || 'Branch Assignment',
          shipment_status: u.status || 'shipped',
          shipment_date: rawDate ? String(rawDate).substring(0, 10) : 'N/A',
          site_code: resolvedSiteCode,
          site_name: resolvedSiteName,
          carrier: '',
          tracking_number: '',
          box_number: u.box_number || 1,
          assignment: u.intake_assignment || u.notes || 'Transfer Parts',
          location: `Assigned to ${resolvedSiteCode} (${resolvedSiteName})`,
          isShippedToSite: true
        });
      }
    });

    shippedSerialsCache.map = map;
    return map;
  }, [shippedSerialsCache, shipments, inventoryUnits, sites, dcSiteObj?.id]);

  // Override Modal State for Returned / Previously Shipped Parts
  const [overrideModalState, setOverrideModalState] = useState(null);
  const [overrideReason, setOverrideReason] = useState('Returned to DC — Valid Site Return / Reassignment');
  const [overrideAssignmentTag, setOverrideAssignmentTag] = useState('Transfer Parts');
  const [movementModalPart, setMovementModalPart] = useState(null);

  const openReceiveOverrideModal = useCallback((info, pnCandidate = '', snCandidate = '') => {
    if (!info) return;
    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }
    const resolvedPn = (pnCandidate || info.part_number || partNumberInput || '').trim();
    if (resolvedPn && !partNumberInput) {
      setPartNumberInput(resolvedPn);
    }
    const resolvedPartObj = resolvePartInfo(resolvedPn, parts);
    const defaultReason = info.isShippedToSite
      ? `Returned to DC from ${info.site_code || 'Site'} (${info.manifest_ref || 'Previous Shipment'}) — Valid Return / Reassignment`
      : 'Returned to DC — Authorized Stock Reassignment / Transfer';
    setOverrideReason(defaultReason);
    setOverrideAssignmentTag(intakeAssignmentRef.current || intakeAssignment || 'Transfer Parts');
    setOverrideModalState({
      serial_number: (snCandidate || info.serial_number || serialInput).trim().toUpperCase(),
      part_number: resolvedPartObj?.part_number || resolvedPn || info.part_number || '',
      description: resolvedPartObj?.description || info.description || matchedPart?.description || 'Apple Genuine Service Part',
      manifest_ref: info.manifest_ref || 'Previous Record',
      shipment_status: info.shipment_status || 'shipped',
      shipment_date: info.shipment_date || (info.received_at ? new Date(info.received_at).toLocaleDateString('en-US') : 'N/A'),
      site_code: info.site_code || activeReceivingSite?.code || 'Site',
      site_name: info.site_name || info.location || 'Previous Site',
      carrier: info.carrier || null,
      tracking_number: info.tracking_number || null,
      box_number: info.box_number || null,
      assignment: info.assignment || 'MDC - Forecasting',
      location: info.location || 'System Stock',
      isShippedToSite: Boolean(info.isShippedToSite)
    });
  }, [partNumberInput, parts, intakeAssignment, serialInput, matchedPart, activeReceivingSite?.code]);

  // Check if current serial input is already scanned / present in the system or previously shipped
  const duplicateSerialMatch = useMemo(() => {
    const clean = String(serialInput || '').trim().toUpperCase();
    if (!clean || clean.length < 4) return null;
    const localMatch = getSystemSerialsMap().get(clean);
    const shippedMatch = getShippedSerialsLookupMap().get(clean);
    if (localMatch && shippedMatch) {
      return { ...localMatch, ...shippedMatch, location: `${localMatch.location} • ${shippedMatch.location}` };
    }
    return localMatch || shippedMatch || null;
  }, [serialInput, getSystemSerialsMap, getShippedSerialsLookupMap]);

  // Real-time Serial Number Security Validation
  const serialValidation = useMemo(() => {
    if (!serialInput.trim()) return null;
    const currentPn = matchedPart ? matchedPart.part_number : partNumberInput;
    const base = validateAppleSerialNumber(serialInput, currentPn, parts);
    return {
      ...base,
      isDuplicate: !!duplicateSerialMatch,
      duplicateInfo: duplicateSerialMatch
    };
  }, [serialInput, matchedPart, partNumberInput, parts, duplicateSerialMatch]);

  // Auto-highlight/select the serial input text when a duplicate serial number is detected
  // so warehouse operators immediately see the duplicate entry and can scan or type the correct serial number
  // without needing to click the "X" clear button
  useEffect(() => {
    if (duplicateSerialMatch && !overrideModalState && serialInputRef.current) {
      const timer = setTimeout(() => {
        if (serialInputRef.current) {
          serialInputRef.current.focus();
          serialInputRef.current.select();
        }
      }, 30);
      return () => clearTimeout(timer);
    }
  }, [duplicateSerialMatch, overrideModalState]);

  // Select part from autocomplete dropdown
  const handleSelectSuggestedPart = (p) => {
    setPartNumberInput(p.part_number);
    setShowPnDropdown(false);
    showToast(`Selected ${p.part_number} — ${p.description}`, 'info');
    serialInputRef.current?.focus();
    serialInputRef.current?.select();
  };

  // Helper to parse combined 2D / GS1 DataMatrix / Tab / Slash delimited barcode formats
  const parseBarcodeData = (raw) => {
    if (!raw) return null;
    let str = String(raw).trim();

    // 1. GS1 DataMatrix with Group Separators or control headers
    if (str.startsWith('[)>') || str.includes('06\x1d') || str.includes('\x1d') || str.includes('\x1e')) {
      const pMatch = str.match(/P([0-9]{3}-?[0-9]{4,6})/i);
      const sMatch = str.match(/S([A-Za-z0-9]{8,24})/i);
      if (pMatch && sMatch) {
        let pn = pMatch[1];
        if (/^[0-9]{7,9}$/.test(pn)) pn = `${pn.slice(0, 3)}-${pn.slice(3)}`;
        return { pn, sn: sMatch[1] };
      }
    }

    // 2. Delimited formats: PN,SN or PN/SN or PN\tSN or PN|SN or PN#SN
    const match = str.match(/^([A-Za-z0-9-,s]+?)[,\t/|#;]([A-Za-z0-9-]+)$/);
    if (match) {
      let pn = match[1].trim();
      let sn = match[2].trim();
      if (/^1?P[0-9]{3}-?[0-9]{4,6}$/i.test(pn)) pn = pn.replace(/^1?P/i, '');
      if (/^1?S[A-Za-z0-9]{8,24}$/i.test(sn) && sn.length > 10) sn = sn.replace(/^1?S/i, '');
      if (pn.toUpperCase() === 'PART' || pn.toUpperCase() === 'PART-UNKNOWN') return null;
      return { pn, sn };
    }

    // 3. Space-separated: PN SN
    const spaceMatch = str.match(/^([0-9]{3}-?[0-9]{4,6}|[A-Za-z0-9-,s]+?)\s+([A-Za-z0-9]{8,24})$/);
    if (spaceMatch) {
      let pn = spaceMatch[1].trim();
      let sn = spaceMatch[2].trim();
      if (pn.toUpperCase() === 'PART' || pn.toUpperCase() === 'PART-UNKNOWN') return null;
      return { pn, sn };
    }

    return null;
  };

  const executeScan = (overridePn = null, overrideSn = null, scanOptions = {}) => {
    const {
      allowOverride = false,
      overrideReason: customOverrideReason = null,
      overrideAssignment = null,
      previousManifestRef = null,
      previousSiteCode = null
    } = scanOptions;

    if (isScanningRef.current) return false;
    isScanningRef.current = true;

    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }

    try {
      const domSn = serialInputRef.current ? serialInputRef.current.value : '';
      const rawPn = (overridePn !== null ? overridePn : partNumberInput).trim();
      const rawSn = (overrideSn !== null ? overrideSn : (domSn || serialInput)).trim();

      if (!rawSn) {
        if ((Date.now() - lastSuccessScanRef.current.timestamp) < 1500) {
          return true;
        }
        barcodeAudio.playError();
        setScanResult({
          type: 'error',
          message: 'Please scan or enter a Serial Number'
        });
        serialInputRef.current?.focus();
        return false;
      }

      // 1. Immediate Duplicate / Shipped Part Detection
      const cleanSN = rawSn.toUpperCase();
      if (!allowOverride && lastSuccessScanRef.current.serial === cleanSN && (Date.now() - lastSuccessScanRef.current.timestamp) < 1500) {
        if (serialInputRef.current) serialInputRef.current.value = '';
        setSerialInput('');
        return true;
      }

      const isLocalDup = sessionSerialsSetRef.current.has(cleanSN);
      const shippedInfo = getShippedSerialsLookupMap().get(cleanSN);
      const localDupInfo = getSystemSerialsMap().get(cleanSN) || (isLocalDup ? {
        serial_number: cleanSN,
        part_number: rawPn,
        description: 'Received in Current Session',
        assignment: intakeAssignmentRef.current || intakeAssignment,
        location: 'Current Session'
      } : null);
      const dup = (localDupInfo && shippedInfo)
        ? { ...localDupInfo, ...shippedInfo, location: `${localDupInfo.location} • ${shippedInfo.location}` }
        : (shippedInfo || localDupInfo);

      if (dup && !allowOverride) {
        barcodeAudio.playError();
        const isShipped = Boolean(dup.isShippedToSite);
        const dupMsg = isShipped
          ? `[PREVIOUSLY SHIPPED PART] S/N "${cleanSN}" was previously shipped to ${dup.site_code} — ${dup.site_name} (${dup.manifest_ref || 'Packing List'}). Click "Override & Receive" to authorize receiving this returned part.`
          : `[DUPLICATE SERIAL DETECTED] S/N "${cleanSN}" has already been received in the system (${dup.part_number} — ${dup.description}, Tagged: ${dup.assignment}, Location: ${dup.location}). Click "Override & Receive" if this is a returned/reassigned part.`;
        setScanResult({
          type: 'error',
          message: dupMsg,
          overrideCandidate: dup
        });
        openReceiveOverrideModal(dup, rawPn || dup.part_number, cleanSN);
        return false;
      }

      const effectiveRawPn = rawPn || dup?.part_number || '';
      const activeAssignForCtCheck = overrideAssignment || intakeAssignmentRef.current || intakeAssignment;
      if (effectiveRawPn && activeAssignForCtCheck !== 'CTS - Convert to Stock') {
        const cleanCtPn = String(effectiveRawPn).trim().toUpperCase();
        const ctHit = (ctCatalog || []).find(c =>
          !c.is_master_catalog_mirror &&
          c.category !== 'Master Catalog' &&
          String(c.part_number || '').trim().toUpperCase() === cleanCtPn
        );
        if (ctHit && !resolvePartInfo(cleanCtPn, parts)) {
          try {
            localStorage.setItem('mdc_ct_pending_receive_pn', ctHit.part_number);
          } catch {}
          showToast(
            `Detected ${ctHit.item_kind.toUpperCase()} "${ctHit.part_number}" — routed to Consumables & Tools Receiving.`,
            'info'
          );
          if (onNavigateTab) onNavigateTab('consumables-receiving');
          return false;
        }
      }
      if (!effectiveRawPn) {
        barcodeAudio.playError();
        setScanResult({
          type: 'error',
          message: `Please scan or select a Part Number for S/N ${rawSn}`
        });
        pnInputRef.current?.focus();
        return false;
      }

      // Resolve canonical Apple Part Number (661-xxxxx)
      const resolved = resolvePartInfo(effectiveRawPn, parts);
      const pnToUse = resolved ? resolved.part_number : effectiveRawPn;

      // Security Verification: Validate Serial Number before adding
      const validation = validateAppleSerialNumber(rawSn, pnToUse, parts);
      if (!validation.isValid) {
        barcodeAudio.playError();
        setScanResult({
          type: 'error',
          message: validation.error
        });
        serialInputRef.current?.focus();
        serialInputRef.current?.select();
        return false;
      }

      const snToUse = validation.cleanSerial;
      const currentAssignment = overrideAssignment || intakeAssignmentRef.current || intakeAssignment;
      const isCtsMode = currentAssignment === 'CTS - Convert to Stock';

      let ctsDetailsPayload = null;
      if (isCtsMode && !isPmgUser) {
        const effectiveCtsDesc = (ctsPartDescription || resolved?.description || '').trim();
        const effectiveCtsModel = (ctsModel || resolved?.iphone_model || resolved?.model || '').trim();
        const missingFields = [];
        if (!effectiveCtsModel) missingFields.push('Model');
        if (!ctsRepairId.trim()) missingFields.push('Repair ID');
        if (!ctsCoNumber.trim()) missingFields.push('CO Number');
        if (!ctsArNumber.trim()) missingFields.push('AR Number');
        if (!effectiveCtsDesc) missingFields.push('Part Description');
        if (!ctsStockType.trim()) missingFields.push('Stock Type');
        if (!ctsOriginSite.trim()) missingFields.push('Origin Site');
        if (!ctsReceivedDate.trim()) missingFields.push('Parts Received Date');

        if (missingFields.length > 0) {
          barcodeAudio.playError();
          setScanResult({
            type: 'error',
            message: `[CTS - Convert to Stock] Please fill in required CTS details: ${missingFields.join(', ')}.`
          });
          return false;
        }

        ctsDetailsPayload = {
          model: effectiveCtsModel,
          repairId: ctsRepairId.trim().toUpperCase(),
          coNumber: ctsCoNumber.trim().toUpperCase(),
          arNumber: ctsArNumber.trim().toUpperCase(),
          partDescription: effectiveCtsDesc,
          stockType: ctsStockType.trim(),
          originSite: ctsOriginSite.trim(),
          receivedDate: ctsReceivedDate.trim()
        };
      }

      const res = addScanInUnit({
        partNumber: pnToUse,
        serialNumber: snToUse,
        poId: selectedPoId || null,
        intakeAssignment: currentAssignment,
        notes: customOverrideReason ? `${currentAssignment} [Override: ${customOverrideReason}]` : currentAssignment,
        targetSiteId: activeReceivingSite.id,
        targetSiteCode: activeReceivingSite.code,
        targetSiteName: activeReceivingSite.name,
        allowOverride,
        overrideReason: customOverrideReason,
        previousManifestRef: previousManifestRef || dup?.manifest_ref || null,
        previousSiteCode: previousSiteCode || dup?.site_code || null,
        ctsDetails: ctsDetailsPayload
      });

      if (res.success) {
        barcodeAudio.playSuccess();
        sessionSerialsSetRef.current.add(snToUse);
        lastSuccessScanRef.current = { serial: snToUse.toUpperCase(), timestamp: Date.now() };
        setOverrideModalState(null);
        let poDetail;
        const matchedPo = res.matchedPo;
        if (matchedPo) {
          const poItem = matchedPo.items?.find(it => it.part_number.toUpperCase() === res.unit.part_number.toUpperCase());
          const recCount = poItem ? (poItem.quantity_received || 0) + 1 : 1;
          const totalOrd = poItem ? (poItem.quantity_ordered || 0) : 1;
          const routeLabel = res.isAutoRouted ? ` Auto-Assigned to PO ${matchedPo.po_number}` : ` [PO ${matchedPo.po_number}]`;
          poDetail = `${routeLabel} [${recCount}/${totalOrd} Units Received] (Recorded in Parts Saved History Records)`;
        } else if (allowOverride) {
          poDetail = ` [OVERRIDE APPROVED — Returned from ${previousSiteCode || dup?.site_code || 'Site'} & Re-Received into ${activeReceivingSite.code}]`;
        } else {
          poDetail = ` [Direct Stock Intake — Added to DC Warehouse]`;
        }

        setScanResult({
          type: 'success',
          message: `[RECEIVED ${currentAssignment}${allowOverride ? ' • OVERRIDE' : ''}] ${res.unit.part_number} — ${res.unit.description} (SN: ${res.unit.serial_number})${poDetail}`
        });
        setSessionScans(prev => [res.unit, ...prev.filter(u => String(u.serial_number || '').trim().toUpperCase() !== snToUse.toUpperCase())]);
        setShowPnDropdown(false);
        
        // Immediately and synchronously clear DOM input and state
        if (serialInputRef.current) {
          serialInputRef.current.value = '';
        }
        setSerialInput('');
        if (isCtsMode) {
          setCtsRepairId('');
          setCtsCoNumber('');
          setCtsArNumber('');
          if (!keepPartNumber && overridePn === null) {
            setCtsModel('');
            setCtsPartDescription('');
          }
        }
        if (!keepPartNumber && overridePn === null) {
          if (pnInputRef.current) pnInputRef.current.value = '';
          setPartNumberInput('');
          pnInputRef.current?.focus();
        } else {
          serialInputRef.current?.focus();
        }
        return true;
      } else {
        barcodeAudio.playError();
        setScanResult({
          type: 'error',
          message: res.error
        });
        serialInputRef.current?.focus();
        serialInputRef.current?.select();
        return false;
      }
    } finally {
      isScanningRef.current = false;
    }
  };

  // Handle Part Number change
  const handlePnChange = (e) => {
    const val = e.target.value;
    setPartNumberInput(val);
    setShowPnDropdown(true);

    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }

    const cleanPn = val.trim();
    const combined = parseBarcodeData(cleanPn);
    if (combined) {
      const resolved = resolvePartInfo(combined.pn, parts);
      const actualPn = resolved ? resolved.part_number : combined.pn;
      setPartNumberInput(actualPn);
      setSerialInput(combined.sn);
      setShowPnDropdown(false);
      if (autoReceive) {
        executeScan(actualPn, combined.sn);
      } else {
        serialInputRef.current?.focus();
      }
      return;
    }

    // Auto-advance to Serial field once valid Apple Part Number is entered (e.g. 661-xxxxx)
    if (/^[0-9]{3}-[0-9]{4,6}$/i.test(cleanPn)) {
      autoScanTimerRef.current = setTimeout(() => {
        setShowPnDropdown(false);
        serialInputRef.current?.focus();
        serialInputRef.current?.select();
      }, 150);
    }
  };

  // Handle Serial change with security verification and real-time duplicate / shipped-part alerting
  const handleSerialChange = (e) => {
    const val = e.target.value;
    setSerialInput(val);

    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }

    const cleanSerial = val.trim();
    const cleanPn = (matchedPart ? matchedPart.part_number : partNumberInput).trim();

    // Check for combined 2D barcode format
    const combined = parseBarcodeData(cleanSerial);
    if (combined) {
      const resolved = resolvePartInfo(combined.pn, parts);
      const actualPn = resolved ? resolved.part_number : combined.pn;
      setPartNumberInput(actualPn);
      setSerialInput(combined.sn);
      setShowPnDropdown(false);
      if (autoReceive) {
        executeScan(actualPn, combined.sn);
      } else {
        serialInputRef.current?.focus();
      }
      return;
    }

    // Immediate Duplicate / Shipped-Part Alert: If entered value matches an existing or shipped serial in the system
    const cleanSN = cleanSerial.toUpperCase();
    if (cleanSN && lastSuccessScanRef.current.serial === cleanSN && (Date.now() - lastSuccessScanRef.current.timestamp) < 1500) {
      if (serialInputRef.current) serialInputRef.current.value = '';
      setSerialInput('');
      return;
    }
    const isLocalDup = sessionSerialsSetRef.current.has(cleanSN);
    const shippedInfo = getShippedSerialsLookupMap().get(cleanSN);
    const localDup = getSystemSerialsMap().get(cleanSN) || (isLocalDup ? {
      serial_number: cleanSN,
      part_number: cleanPn,
      description: 'Received in Current Session',
      assignment: intakeAssignmentRef.current || intakeAssignment,
      location: 'Current Session'
    } : null);
    const dup = (localDup && shippedInfo)
      ? { ...localDup, ...shippedInfo, location: `${localDup.location} • ${shippedInfo.location}` }
      : (shippedInfo || localDup);

    if (dup) {
      barcodeAudio.playError();
      const isShipped = Boolean(dup.isShippedToSite);
      setScanResult({
        type: 'error',
        message: isShipped
          ? `[PREVIOUSLY SHIPPED PART] S/N "${cleanSN}" was previously shipped to ${dup.site_code} — ${dup.site_name} (${dup.manifest_ref || 'Packing List'}). Use Override to receive this returned part.`
          : `[DUPLICATE SERIAL DETECTED] S/N "${cleanSN}" has already been received in the system (${dup.part_number} — ${dup.description}, Tagged: ${dup.assignment}, Location: ${dup.location}).`,
        overrideCandidate: dup
      });
      // Automatically open Override Popup if this part was shipped to another site or exists outside the immediate session
      if (isShipped || !isLocalDup) {
        openReceiveOverrideModal(dup, cleanPn || dup.part_number, cleanSN);
      } else {
        setTimeout(() => {
          if (serialInputRef.current) {
            serialInputRef.current.focus();
            serialInputRef.current.select();
          }
        }, 20);
      }
      return; // Do NOT auto-receive without explicit Override confirmation!
    }

    // Security Verification: If entered value is an Apple Part Number, block auto-receive and alert user!
    const validation = validateAppleSerialNumber(cleanSerial, cleanPn, parts);
    if (validation.isPartNumber) {
      setScanResult({
        type: 'error',
        message: `[SECURITY GUARD] Part Number detected in Serial field — auto-cleared. Please rescan the Serial Number barcode. (Got: ${cleanSerial.toUpperCase()})`
      });
      // Auto-clear after brief pause so user sees the warning, then refocus for immediate rescan
      if (autoScanTimerRef.current) clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = setTimeout(() => {
        setSerialInput('');
        serialInputRef.current?.focus();
        autoScanTimerRef.current = null;
      }, 900);
      return; // Do NOT auto-receive when a Part Number is entered into Serial field!
    }

    // When valid serial number is scanned and part number is present, auto-receive (skip auto-submit in CTS manual entry mode)
    if (autoReceive && cleanPn && validation.isValid && (intakeAssignmentRef.current || intakeAssignment) !== 'CTS - Convert to Stock') {
      const isComponent = /^66[0-9]-?\d{4,6}$/i.test(cleanPn);
      const isCompleteLength = isComponent ? validation.cleanSerial.length >= 17 : validation.cleanSerial.length >= 10;

      // NEVER schedule auto-receive on timer for partial/incomplete serial lengths
      if (isCompleteLength) {
        autoScanTimerRef.current = setTimeout(() => {
          const latestDomVal = (serialInputRef.current?.value || '').trim();
          const latestValidation = validateAppleSerialNumber(latestDomVal, cleanPn, parts);
          if (latestValidation.isValid) {
            executeScan(cleanPn, latestValidation.cleanSerial);
          }
        }, 300);
      }
    }
  };

  // Handle Part Number Enter key
  const handlePnKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const combined = parseBarcodeData(partNumberInput);
      if (combined) {
        const resolved = resolvePartInfo(combined.pn, parts);
        const actualPn = resolved ? resolved.part_number : combined.pn;
        setPartNumberInput(actualPn);
        setSerialInput(combined.sn);
        setShowPnDropdown(false);
        if (autoReceive) {
          executeScan(actualPn, combined.sn);
        } else {
          serialInputRef.current?.focus();
        }
        return;
      }

      // If matched part from text
      const resolved = resolvePartInfo(partNumberInput, parts);
      if (resolved) {
        setPartNumberInput(resolved.part_number);
      }
      setShowPnDropdown(false);
      serialInputRef.current?.focus();
      serialInputRef.current?.select();
    } else if (e.key === 'Escape') {
      setShowPnDropdown(false);
    }
  };

  // Handle Serial Enter key
  const handleSerialKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (autoScanTimerRef.current) {
        clearTimeout(autoScanTimerRef.current);
        autoScanTimerRef.current = null;
      }
      const domSn = (serialInputRef.current?.value || serialInput).trim();
      const cleanSN = domSn.toUpperCase();
      if (!cleanSN && (Date.now() - lastSuccessScanRef.current.timestamp) < 1500) {
        return;
      }
      if (cleanSN && lastSuccessScanRef.current.serial === cleanSN && (Date.now() - lastSuccessScanRef.current.timestamp) < 1500) {
        if (serialInputRef.current) serialInputRef.current.value = '';
        setSerialInput('');
        return;
      }
      if (duplicateSerialMatch || sessionSerialsSetRef.current.has(cleanSN)) {
        barcodeAudio.playError();
        if (duplicateSerialMatch) {
          openReceiveOverrideModal(duplicateSerialMatch, partNumberInput || duplicateSerialMatch.part_number, cleanSN);
        } else {
          serialInputRef.current?.focus();
          serialInputRef.current?.select();
        }
        return;
      }
      const combined = parseBarcodeData(domSn);
      if (combined) {
        const resolved = resolvePartInfo(combined.pn, parts);
        const actualPn = resolved ? resolved.part_number : combined.pn;
        setPartNumberInput(actualPn);
        setSerialInput(combined.sn);
        setShowPnDropdown(false);
        const cleanCombinedSn = String(combined.sn || '').trim().toUpperCase();
        if (cleanCombinedSn && lastSuccessScanRef.current.serial === cleanCombinedSn && (Date.now() - lastSuccessScanRef.current.timestamp) < 1500) {
          if (serialInputRef.current) serialInputRef.current.value = '';
          setSerialInput('');
          return;
        }
        const combinedDup = getShippedSerialsLookupMap().get(cleanCombinedSn) || getSystemSerialsMap().get(cleanCombinedSn);
        if (cleanCombinedSn && (combinedDup || sessionSerialsSetRef.current.has(cleanCombinedSn))) {
          barcodeAudio.playError();
          if (combinedDup) {
            openReceiveOverrideModal(combinedDup, actualPn, cleanCombinedSn);
          } else {
            setTimeout(() => {
              serialInputRef.current?.focus();
              serialInputRef.current?.select();
            }, 20);
          }
          return;
        }
        if (autoReceive) {
          executeScan(actualPn, combined.sn);
        } else {
          serialInputRef.current?.focus();
        }
        return;
      }
      executeScan(null, domSn);
    }
  };


  // --- XLSX / CSV File Import Handling ---
  const handleFileSelect = async (file) => {
    if (!file) return;

    // Security validation: file size limit (50MB) and allowed extensions
    if (file.size > 50 * 1024 * 1024) {
      showToast?.('File size exceeds the 50MB security threshold.', 'error');
      return;
    }

    const validExtensions = ['.xlsx', '.xls', '.csv'];
    const lowerName = (file.name || '').toLowerCase();
    if (!validExtensions.some(ext => lowerName.endsWith(ext))) {
      showToast?.('Invalid file format. Only .xlsx, .xls, and .csv files are permitted.', 'error');
      return;
    }

    setIsParsing(true);
    try {
      const isSuperadminOrDc = !isPmgUser && (activeReceivingSite?.id === 'site-dc' || currentUser?.role === 'SUPERADMIN' || currentUser?.role === 'superadmin');
      const res = await parseScanInPartsFile(
        file,
        parts,
        inventoryUnits,
        purchaseOrders,
        activeReceivingSite?.id,
        activeReceivingSite?.code,
        {
          parseAllSheets: isSuperadminOrDc,
          sites
        }
      );
      if (res.success) {
        setParsedBatch(res);
        const label = res.activeSheet === 'ALL_SHEETS' ? 'all 27 branch sheets' : (res.activeSheet || 'file');
        showToast(`Parsed ${res.summary.total} rows (${res.summary.valid} ready to import) from ${label}`, 'info');
      } else {
        showToast(res.error || 'Failed to parse parts file', 'error');
        setParsedBatch(null);
      }
    } catch (err) {
      console.error(err);
      showToast('Error processing file: ' + err.message, 'error');
      setParsedBatch(null);
    } finally {
      setIsParsing(false);
    }
  };

  // Switch Active Worksheet in Modal (Instant Client-Side Switch)
  const handleSheetChange = (sheetName) => {
    if (!parsedBatch?.workbook) return;
    const parseAll = sheetName === 'ALL_SHEETS';
    const siteObj = parseAll ? null : sites.find(s => s.code === sheetName || s.name?.includes(sheetName));
    const res = parseMultiBranchInventoryWorkbook(parsedBatch.workbook, {
      existingParts: parts,
      existingUnits: inventoryUnits,
      purchaseOrders,
      targetSiteId: parseAll ? 'ALL' : (siteObj?.id || activeReceivingSite?.id),
      targetSiteCode: parseAll ? 'ALL' : (siteObj?.code || activeReceivingSite?.code),
      specificSheetName: sheetName,
      parseAllSheets: parseAll,
      sites
    });
    if (res.success) {
      setParsedBatch(res);
      showToast(`Switched to ${parseAll ? 'All 27 Branch Sheets' : `Sheet "${sheetName}"`} (${res.summary.valid} valid records)`, 'info');
    }
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = async (e) => {
    e.preventDefault();
    setIsDragging(false);
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      await handleFileSelect(files[0]);
    }
  };

  const handleDownloadTemplate = (format) => {
    downloadScanInTemplate(format, parts, purchaseOrders);
    showToast(`Downloaded sample template (${format.toUpperCase()})`, 'info');
  };

  const handleConfirmBatchImport = async () => {
    if (!parsedBatch || !parsedBatch.items) return;

    const isMulti = parsedBatch?.activeSheet === 'ALL_SHEETS';

    if (clearBeforeBatchImport && typeof clearSiteParts === 'function') {
      if (isMulti) {
        await clearSiteParts({
          clearAllSites: true,
          reason: 'Pre-import clean slate for all retail branch sites prior to consolidated inventory import'
        });
      } else {
        await clearSiteParts({
          siteId: activeReceivingSite.id,
          siteCode: activeReceivingSite.code,
          clearAllSites: false,
          reason: `Pre-import clean slate for ${activeReceivingSite.name} prior to batch import`
        });
      }
    }

    const effectiveDest = isPmgUser ? `${activeReceivingSite.code} Stock` : modalAssignment;

    const validItems = parsedBatch.items
      .filter(it => it.status === 'VALID' || it.status === 'NEW_PART' || it.status === 'EXISTING_INVENTORY')
      .map(it => ({
        ...it,
        intake_assignment: isPmgUser ? `${it.site_code || activeReceivingSite.code} Stock` : (it.notes?.includes('CRBR') ? 'DC - CRBR' : modalAssignment),
        notes: it.notes || (isPmgUser ? `${it.site_code || activeReceivingSite.code} Stock` : modalAssignment),
        current_site_id: isMulti ? (it.current_site_id || activeReceivingSite.id) : activeReceivingSite.id,
        site_code: isMulti ? (it.site_code || activeReceivingSite.code) : activeReceivingSite.code,
        site_name: isMulti ? (it.site_name || activeReceivingSite.name) : activeReceivingSite.name
      }));

    if (validItems.length === 0) {
      showToast('No valid parts to import.', 'error');
      return;
    }

    const res = await batchAddScanInUnits(
      validItems,
      isPmgUser ? null : (modalPoId || selectedPoId || null),
      effectiveDest,
      isMulti ? 'ALL' : activeReceivingSite.id,
      isMulti ? 'ALL' : activeReceivingSite.code,
      isMulti ? 'All Retail Branches' : activeReceivingSite.name
    );
    if (res.success) {
      const importedWithFlag = res.units.map(u => ({ ...u, isImported: true }));
      setSessionScans(prev => [...importedWithFlag, ...prev]);

      const breakdown = parsedBatch.isMultiBranchInventory
        ? ` (${parsedBatch.summary.inStock || 0} In-Stock, ${parsedBatch.summary.used || 0} Used, ${parsedBatch.summary.transferred || 0} Transferred, ${parsedBatch.summary.outtake || 0} Outtake)`
        : '';

      const branchCount = (sites || []).filter(s => !s.is_dc && s.is_active !== false).length;
      const destTargetName = isMulti ? `all ${branchCount} branch sites` : activeReceivingSite.name;
      setScanResult({
        type: 'success',
        message: `[BATCH IMPORT COMPLETE] Successfully received & saved ${res.count} parts${breakdown} across ${destTargetName} database!`
      });

      setParsedBatch(null);
      setIsImportModalOpen(false);
      setClearBeforeBatchImport(false);
      pnInputRef.current?.focus();
    } else {
      showToast(res.error || 'Batch import failed', 'error');
    }
  };

  const handleConfirmClearActiveSite = async () => {
    if (typeof clearSiteParts !== 'function') return;
    setIsClearingSiteParts(true);
    try {
      if (clearSiteScope === 'SYSTEM') {
        await clearSiteParts({
          clearEntireSystem: true,
          reason: 'Complete system-wide purge by Superadmin prior to fresh master import'
        });
      } else if (clearSiteScope === 'ALL') {
        await clearSiteParts({
          clearAllSites: true,
          reason: 'Bulk cleared all retail branch sites prior to consolidated inventory import'
        });
      } else {
        await clearSiteParts({
          siteId: activeReceivingSite.id,
          siteCode: activeReceivingSite.code,
          clearAllSites: false,
          reason: `Cleared old shipped parts for ${activeReceivingSite.name} prior to Excel import`
        });
      }
      setIsClearSiteModalOpen(false);
    } catch (err) {
      showToast?.('Error clearing parts: ' + err.message, 'error');
    } finally {
      setIsClearingSiteParts(false);
    }
  };

  const filteredPreviewItems = (parsedBatch?.items || []).filter(item => {
    if (importFilter === 'VALID') return item.status === 'VALID' || item.status === 'NEW_PART' || item.status === 'EXISTING_INVENTORY';
    if (importFilter === 'EXISTING') return item.status === 'EXISTING_INVENTORY';
    if (importFilter === 'DUPLICATE') return item.status === 'DUPLICATE';
    if (importFilter === 'IN_STOCK') return item.lifecycle_status === 'in_stock';
    if (importFilter === 'USED') return item.lifecycle_status === 'used';
    if (importFilter === 'OUTTAKE') return item.lifecycle_status === 'outtake';
    if (importFilter === 'TRANSFERRED') return item.lifecycle_status === 'transferred';
    return true;
  });

  // Serials that are currently in an active packing list draft or saved/dispatched shipments
  const packedSerialsSet = useMemo(() => {
    const set = new Set();
    if (activePackDraft?.items && Array.isArray(activePackDraft.items) && activePackDraft.status !== 'cancelled') {
      activePackDraft.items.forEach(it => {
        const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
        if (s) set.add(s);
      });
    }
    (shipments || []).forEach(sh => {
      if (sh && sh.status !== 'cancelled' && sh.items && Array.isArray(sh.items)) {
        sh.items.forEach(it => {
          const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
          if (s) set.add(s);
        });
      }
    });
    return set;
  }, [activePackDraft, shipments]);

  // Filter for currently available IN-STOCK units in DC or Branch (normalized to ensure Apple P/N and exclude mislabeled/packed units)
  const availableInStockUnits = useMemo(() => {
    // For Central DC Warehouse mode, use canonical shared filter for 100% system-wide parity
    if (!isPmgUser && (!activeReceivingSite || activeReceivingSite?.is_dc || activeReceivingSite?.code === 'DC-MDC' || activeReceivingSite?.code === 'DC' || activeReceivingSite?.id === 'site-dc')) {
      const rawDc = filterAvailableDcInStockUnits({
        inventoryUnits,
        activePackDraft,
        shipments,
        sessionScans,
        sites: [dcSiteObj, activeReceivingSite].filter(Boolean),
        includeOnHold: true
      });
      return normalizeInventoryUnits(rawDc, parts);
    }

    // 1. Pre-filter inventoryUnits by status & site BEFORE building serialMap (avoids allocating 10,000+ entries for other sites)
    const targetSiteId = activeReceivingSite?.id;
    const targetSiteCode = activeReceivingSite?.code;
    const isNonDcTarget = Boolean(targetSiteCode && targetSiteCode !== 'DC-MDC' && targetSiteCode !== 'DC');

    const matchesBranchSite = (u) => {
      if (!u) return false;
      if (u.status === 'packed' || u.status === 'shipped' || u.status === 'dispatched' || u.status === 'allocated' || u.status === 'deleted' || u.is_deleted) return false;
      if (u.status !== 'in_stock' && u.status !== 'on_hold' && u.status) return false;

      if (isPmgUser) {
        // PMG users cannot view or access DC stocks under any circumstances!
        if (isDcStockUnit(u)) return false;
        const uSite = u.current_site_id || u.site_id || u.siteId;
        const uCode = u.site_code || u.siteCode;
        return (
          uSite === targetSiteId ||
          uSite === targetSiteCode ||
          uCode === targetSiteCode ||
          uCode === targetSiteId ||
          isUnitAddedByCurrentUser(u)
        );
      }

      if (isNonDcTarget) {
        const uSite = u.current_site_id || u.site_id || u.siteId;
        const uCode = u.site_code || u.siteCode;
        return (
          uSite === targetSiteId ||
          uSite === targetSiteCode ||
          uCode === targetSiteCode ||
          uCode === targetSiteId ||
          u.added_by_user_id === currentUser?.id ||
          u.received_by_id === currentUser?.id
        );
      }

      return (
        u.current_site_id === 'site-dc' ||
        u.current_site_id === dcSiteObj?.id ||
        u.current_site_id === activeReceivingSite?.id ||
        u.site_code === 'DC-MDC' ||
        u.site_code === 'DC' ||
        u.site_code === dcSiteObj?.code ||
        u.site_code === activeReceivingSite?.code ||
        (!u.current_site_id && !u.site_code)
      );
    };

    const serialMap = new Map();
    const sessionSet = new Set();
    (inventoryUnits || []).forEach(u => {
      if (!matchesBranchSite(u)) return;
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s) serialMap.set(s, u);
    });
    (sessionScans || []).forEach(u => {
      if (!matchesBranchSite(u)) return;
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s) {
        sessionSet.add(s);
        const existing = serialMap.get(s);
        serialMap.set(s, { ...existing, ...u });
      }
    });

    const raw = [];
    serialMap.forEach((u, cleanSerial) => {
      const isInSession = cleanSerial && sessionSet.has(cleanSerial);
      if (!isInSession && cleanSerial && packedSerialsSet.has(cleanSerial)) return;
      raw.push(u);
    });
    return activeReceiveTab === 'station' ? normalizeInventoryUnits(raw, parts) : raw;
  }, [activeReceiveTab, inventoryUnits, sessionScans, packedSerialsSet, parts, isPmgUser, activeReceivingSite, dcSiteObj, currentUser, isDcStockUnit, isUnitAddedByCurrentUser, activePackDraft, shipments]);

  // Enrich available stock units with part catalog info and accurate Apple category classification
  const enrichedReceivedUnits = useMemo(() => {
    if (activeReceiveTab !== 'station') return [];
    const partsMap = new Map((parts || []).map(p => [String(p.part_number || '').toUpperCase(), p]));
    const catMap = new Map((categories || []).map(c => [c.id, c]));

    return (availableInStockUnits || []).map(unit => {
      const pn = String(unit.part_number || '').toUpperCase();
      const partInfo = partsMap.get(pn);
      const desc = unit.description || partInfo?.description || 'Apple Genuine Service Part';
      const descLower = desc.toLowerCase();

      const isDisplay = descLower.includes('display') || descLower.includes('screen');
      const isBattery = descLower.includes('battery');
      const isCamera = descLower.includes('camera');
      const isBackGlass = descLower.includes('back glass') || descLower.includes('rear glass') || descLower.includes('back cover');
      const isLogicOrMid = descLower.includes('enclosure') || descLower.includes('mid rear') || descLower.includes('logic');

      let category_code = 'OTHER';
      let category_name = 'Service Parts';

      if (isDisplay) {
        category_code = 'DISPLAY';
        category_name = 'Display Module';
      } else if (isBattery) {
        category_code = 'BATTERY';
        category_name = 'Battery Unit';
      } else if (isCamera) {
        category_code = 'CAMERA';
        category_name = 'Camera Module';
      } else if (isBackGlass) {
        category_code = 'BACK_GLASS';
        category_name = 'Back Glass';
      } else if (isLogicOrMid) {
        category_code = 'MID_REAR';
        category_name = 'Enclosure / Logic';
      } else if (unit.category_code) {
        category_code = unit.category_code;
        category_name = unit.category_name || catMap.get(unit.category_id)?.name || 'Service Parts';
      }

      const rawNotesUpper = String(unit.notes || '').toUpperCase();
      const rawAssign = unit.intake_assignment || unit.part_assignment || unit.assignment || (/\bCTS\b/.test(rawNotesUpper) || rawNotesUpper.includes('CONVERT TO STOCK') ? 'CTS - Convert to Stock' : rawNotesUpper.includes('TRANSFER PARTS') ? 'Transfer Parts' : rawNotesUpper.includes('SVNR') ? 'SVNR - Service Non-Repair' : rawNotesUpper.includes('CRBR') ? 'DC - CRBR' : 'MDC - Forecasting');
      const rawAssignUpper = String(rawAssign).toUpperCase();
      const intakeAssignment = /\bCTS\b/.test(rawAssignUpper) || rawAssignUpper.includes('CONVERT TO STOCK')
        ? 'CTS - Convert to Stock'
        : rawAssignUpper.includes('TRANSFER PARTS') || rawAssignUpper === 'TRANSFER'
        ? 'Transfer Parts'
        : rawAssignUpper.includes('SVNR')
        ? 'SVNR - Service Non-Repair'
        : rawAssignUpper.includes('CRBR')
        ? 'DC - CRBR'
        : 'MDC - Forecasting';

      return {
        ...unit,
        description: desc,
        iphone_model: unit.iphone_model || partInfo?.model || 'Universal / Multi-Model',
        category_code,
        category_name,
        intake_assignment: intakeAssignment
      };
    });
  }, [activeReceiveTab, availableInStockUnits, parts, categories]);

  // Assignment counts for DC intake tabs (On-Hold CTS units are strictly separated into the On Hold tab)
  const assignmentCounts = useMemo(() => {
    let allInStock = 0;
    let forecasting = 0;
    let crbr = 0;
    let svnr = 0;
    let transferParts = 0;
    let cts = 0;
    let onHold = 0;

    (availableInStockUnits || []).forEach(u => {
      if (u.status === 'on_hold') {
        onHold++;
        return;
      }
      allInStock++;
      if (isUnitCts(u)) cts++;
      else if (isUnitTransferParts(u)) transferParts++;
      else if (isUnitSvnr(u)) svnr++;
      else if (isUnitCrbr(u)) crbr++;
      else forecasting++;
    });

    return {
      all: allInStock,
      totalAll: (availableInStockUnits || []).length,
      forecasting,
      crbr,
      svnr,
      transferParts,
      cts,
      onHold
    };
  }, [availableInStockUnits]);

  // CTS units currently On Hold (in transit from origin site to DC)
  const onHoldCtsUnits = useMemo(() => {
    if (isPmgUser || activeReceiveTab !== 'station') return [];
    return (enrichedReceivedUnits || []).filter(u => u.status === 'on_hold');
  }, [isPmgUser, activeReceiveTab, enrichedReceivedUnits]);

  const buildOnHoldShipmentGroups = useCallback((unitsList) => {
    const byOriginDate = new Map();
    (unitsList || []).forEach(u => {
      const origin = String(u.cts_origin_site || 'Origin Site').trim() || 'Origin Site';
      const rawImportTs = u?.cts_imported_at || u?.created_at || '';
      const dateObj = rawImportTs ? new Date(rawImportTs) : null;
      const validDate = dateObj && !Number.isNaN(dateObj.getTime()) ? dateObj : null;
      const dateKey = validDate
        ? `${validDate.getFullYear()}-${String(validDate.getMonth() + 1).padStart(2, '0')}-${String(validDate.getDate()).padStart(2, '0')}`
        : 'undated';
      const dateLabel = validDate
        ? validDate.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' })
        : '—';
      const dateStamp = validDate
        ? `${String(validDate.getMonth() + 1).padStart(2, '0')}${String(validDate.getDate()).padStart(2, '0')}${String(validDate.getFullYear()).slice(-2)}`
        : '000000';
      const odKey = `${origin}::${dateKey}`;
      if (!byOriginDate.has(odKey)) {
        byOriginDate.set(odKey, { origin, dateKey, dateLabel, dateStamp, units: [] });
      }
      byOriginDate.get(odKey).units.push(u);
    });

    const BATCH_SPLIT_GAP_MS = 2 * 60 * 1000; // Separate distinct same-day imports (>2 mins apart)
    const result = [];

    for (const group of byOriginDate.values()) {
      const originResolved = resolveCtsOriginSite(group.origin, sites);
      const cleanCode = String(originResolved.code || group.origin).replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'SITE';

      // Sort chronologically by import timestamp so Batch 1 is earliest, Batch 2 is next, etc.
      const sortedUnits = [...group.units].sort((a, b) => {
        const tsA = new Date(a?.cts_imported_at || a?.created_at || 0).getTime() || 0;
        const tsB = new Date(b?.cts_imported_at || b?.created_at || 0).getTime() || 0;
        return tsA - tsB;
      });

      const subBatches = [];
      for (const u of sortedUnits) {
        const explicitRef = String(u?.cts_batch_ref || u?.cts_manifest_ref || '').trim();
        const ts = new Date(u?.cts_imported_at || u?.created_at || 0).getTime() || 0;
        const prevBatch = subBatches[subBatches.length - 1];
        const canJoinPrev = Boolean(
          prevBatch &&
          ((explicitRef && prevBatch.explicitRef && explicitRef === prevBatch.explicitRef) ||
            (!explicitRef && !prevBatch.explicitRef && Math.abs(ts - prevBatch.lastTs) <= BATCH_SPLIT_GAP_MS))
        );
        if (canJoinPrev) {
          prevBatch.units.push(u);
          if (ts > prevBatch.lastTs) prevBatch.lastTs = ts;
        } else {
          subBatches.push({ explicitRef, lastTs: ts, units: [u] });
        }
      }

      subBatches.forEach((sb, idx) => {
        const seq = idx + 1;
        const seqSuffix = seq > 1 ? `-${seq}` : '';
        const manifestRef = sb.explicitRef || `CTS-${cleanCode}-${group.dateStamp}${seqSuffix}`;
        const batchKey = `${group.origin}::${group.dateKey}::${seq}`;
        const timestamps = sb.units.map(u => u?.cts_imported_at || u?.created_at).filter(Boolean).sort();
        result.push({
          batchKey,
          manifestRef,
          batchSequence: seq,
          origin: group.origin,
          dateKey: group.dateKey,
          dateLabel: group.dateLabel,
          units: sb.units,
          declaredValuePhp: calculateDeclaredValuePHP(sb.units, parts),
          importedAt: timestamps[timestamps.length - 1] || null,
          latestImportedAt: timestamps[timestamps.length - 1] || null
        });
      });
    }

    return result.sort((a, b) => {
      const timeB = b.latestImportedAt ? new Date(b.latestImportedAt).getTime() : 0;
      const timeA = a.latestImportedAt ? new Date(a.latestImportedAt).getTime() : 0;
      if (timeB !== timeA) return timeB - timeA;
      return b.dateKey.localeCompare(a.dateKey) || a.origin.localeCompare(b.origin) || b.batchSequence - a.batchSequence;
    });
  }, [parts, sites]);

  const onHoldCtsByOrigin = useMemo(() => buildOnHoldShipmentGroups(onHoldCtsUnits), [buildOnHoldShipmentGroups, onHoldCtsUnits]);

  const handleDownloadOnHoldCtsPdf = (origin, units, explicitManifestRef = null) => {
    if (!Array.isArray(units) || units.length === 0) return;
    const originResolved = resolveCtsOriginSite(origin, sites);
    const cleanCode = String(originResolved.code || origin || 'SITE').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'SITE';

    const latestPlGeneratedAt = units
      .map((u) => u?.cts_pl_generated_at)
      .filter(Boolean)
      .sort()
      .pop() || null;
    const latestImportedAt = units
      .map((u) => u?.cts_imported_at || u?.created_at)
      .filter(Boolean)
      .sort()
      .pop() || null;

    const fallbackOriginalDate = latestImportedAt ? new Date(latestImportedAt) : new Date();
    const originalManifestRef =
      String(explicitManifestRef || units[0]?.cts_manifest_ref || units[0]?.cts_batch_ref || '').trim() ||
      buildNextCtsManifestRef(cleanCode, [], fallbackOriginalDate);

    const parsedRefDate = parseCtsManifestRefDate(originalManifestRef);
    const originalCreatedAt =
      latestPlGeneratedAt ||
      (parsedRefDate ? parsedRefDate.toISOString() : null) ||
      latestImportedAt ||
      new Date().toISOString();

    const now = new Date();
    const newCreatedAt = now.toISOString();
    const todayDateStamp = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}${String(now.getFullYear()).slice(-2)}`;
    const origMatch = String(originalManifestRef).match(/-(\d{6})(?:-\d+)?$/);
    const origDateStamp = origMatch ? origMatch[1] : '';
    const isDifferentDay = Boolean(origDateStamp && origDateStamp !== todayDateStamp);

    const existingRefs = [];
    (inventoryUnits || []).forEach((u) => {
      if (u?.cts_manifest_ref) existingRefs.push(u.cts_manifest_ref);
      if (u?.cts_batch_ref) existingRefs.push(u.cts_batch_ref);
    });
    if (originalManifestRef) existingRefs.push(originalManifestRef);

    const newManifestRef = buildNextCtsManifestRef(cleanCode, existingRefs, now);

    setCtsPdfDownloadModal({
      origin,
      originResolved,
      units,
      originalManifestRef,
      originalCreatedAt,
      newManifestRef,
      newCreatedAt,
      isDifferentDay,
      mode: isDifferentDay ? 'new' : 'keep'
    });
  };

  const handleConfirmCtsPdfDownload = async () => {
    if (!ctsPdfDownloadModal || !Array.isArray(ctsPdfDownloadModal.units) || ctsPdfDownloadModal.units.length === 0) return;
    setIsGeneratingCtsPdf(true);
    try {
      const {
        origin,
        originResolved,
        units,
        originalManifestRef,
        originalCreatedAt,
        newManifestRef,
        newCreatedAt,
        mode
      } = ctsPdfDownloadModal;
      const useNewNumber = mode === 'new';
      const chosenManifestRef = useNewNumber ? newManifestRef : originalManifestRef;
      const chosenCreatedAt = useNewNumber ? newCreatedAt : originalCreatedAt;

      if (useNewNumber && updateCtsUnitsManifestRef) {
        const serials = units.map((u) => u.serial_number).filter(Boolean);
        await updateCtsUnitsManifestRef(serials, chosenManifestRef, chosenCreatedAt);
        setSessionScans((prev) =>
          (prev || []).map((u) => {
            const sn = String(u.serial_number || '').toUpperCase();
            return serials.some((s) => String(s).toUpperCase() === sn)
              ? {
                  ...u,
                  cts_manifest_ref: chosenManifestRef,
                  ...(u.cts_batch_ref ? { cts_batch_ref: chosenManifestRef } : {}),
                  cts_pl_generated_at: chosenCreatedAt,
                  updated_at: chosenCreatedAt
                }
              : u;
          })
        );
      }

      const { fileName } = generateCtsSiteToDcPackingListPDF(units, {
        originSiteName: originResolved.name || origin,
        originSiteCode: originResolved.code || 'SITE',
        originSiteAddress: originResolved.address || '',
        courier: 'Warehouse Team',
        createdAt: chosenCreatedAt,
        manifestRef: chosenManifestRef,
        parts
      });

      showToast?.(
        useNewNumber
          ? `Generated new CTS Packing List # ${chosenManifestRef} & downloaded ${fileName}`
          : `Downloaded CTS Packing List PDF (${chosenManifestRef}): ${fileName}`,
        'success'
      );
      setCtsPdfDownloadModal(null);
    } catch (err) {
      showToast?.(`Failed to generate Packing List PDF: ${err?.message || err}`, 'error');
    } finally {
      setIsGeneratingCtsPdf(false);
    }
  };

  const handleConfirmCtsReceipt = async () => {
    if (!ctsConfirmModal?.units?.length || !confirmCtsUnitsReceived) return;
    setIsConfirmingCts(true);
    try {
      const serials = ctsConfirmModal.units.map(u => u.serial_number).filter(Boolean);
      const res = await confirmCtsUnitsReceived(serials, { manifestRef: ctsConfirmModal.manifestRef || null });
      if (res?.success) {
        setSessionScans(prev => (prev || []).map(u => {
          const sn = String(u.serial_number || '').toUpperCase();
          return serials.some(s => String(s).toUpperCase() === sn)
            ? { ...u, status: 'in_stock', updated_at: new Date().toISOString() }
            : u;
        }));
        showToast?.(
          `Confirmed ${res.confirmedCount} CTS unit(s) received at DC — moved from On Hold to In Stock.`,
          'success'
        );
        if (assignmentFilter === 'ON_HOLD' && onHoldCtsUnits.length <= res.confirmedCount) {
          setAssignmentFilter('CTS - Convert to Stock');
        }
      } else {
        showToast?.('No On Hold CTS units were found to confirm.', 'info');
      }
      setCtsConfirmModal(null);
    } catch (err) {
      showToast?.(`Failed to confirm CTS receipt: ${err?.message || err}`, 'error');
    } finally {
      setIsConfirmingCts(false);
    }
  };

  // PMG counts for PMG navigation tabs
  const pmgCounts = useMemo(() => {
    if (!isPmgUser || activeReceiveTab !== 'station') return { myAdded: 0, siteStock: 0, summaryKinds: 0 };
    const siteUnits = (enrichedReceivedUnits || []).filter(u => !isDcStockUnit(u));
    const myUnits = siteUnits.filter(u => isUnitAddedByCurrentUser(u));
    const uniquePns = new Set(siteUnits.map(u => String(u.part_number || '').toUpperCase()));
    return {
      myAdded: myUnits.length,
      siteStock: siteUnits.length,
      summaryKinds: uniquePns.size
    };
  }, [activeReceiveTab, isPmgUser, enrichedReceivedUnits, isDcStockUnit, isUnitAddedByCurrentUser]);

  // Resolve canonical CTS Packing List number (e.g. "CTS-ASPNES-122226") for any CTS unit
  const resolveUnitCtsPackingListRef = useCallback((u) => {
    if (!u) return '';
    const explicit = String(u.cts_manifest_ref || u.cts_batch_ref || '').trim();
    if (explicit) return explicit;
    if (!isUnitCts(u)) return '';
    const origin = String(u.cts_origin_site || '').trim();
    const resolved = origin ? resolveCtsOriginSite(origin, sites) : null;
    const cleanCode = String(resolved?.code || origin.split(/\s*[—–|]\s*/)[0] || 'SITE').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'SITE';
    const rawTs = u.cts_imported_at || u.created_at || u.received_at || '';
    const d = rawTs ? new Date(rawTs) : null;
    const valid = d && !Number.isNaN(d.getTime()) ? d : null;
    const dateStamp = valid
      ? `${String(valid.getMonth() + 1).padStart(2, '0')}${String(valid.getDate()).padStart(2, '0')}${String(valid.getFullYear()).slice(-2)}`
      : '000000';
    return `CTS-${cleanCode}-${dateStamp}`;
  }, [sites]);

  // Resolve canonical origin site key/label for grouping & sorting In-Stock units by Site
  const getUnitOriginSiteKey = useCallback((u) => {
    const rawOrigin = String(u?.cts_origin_site || '').trim();
    if (!rawOrigin) return '';
    const resolved = resolveCtsOriginSite(rawOrigin, sites);
    return String(resolved?.code || rawOrigin.split(/\s*[—–|]\s*/)[0] || rawOrigin).trim().toUpperCase();
  }, [sites]);

  // Base filtered units BEFORE category & origin-site filters (strictly excludes on_hold outside ON_HOLD tab)
  const assignmentScopedUnits = useMemo(() => {
    if (activeReceiveTab !== 'station') return [];
    return (enrichedReceivedUnits || []).filter(u => {
      if (isPmgUser) {
        // PMG users cannot view or access DC stocks under any circumstances
        if (isDcStockUnit(u)) return false;
        // In 'my_added' mode, strictly show units added by current user
        if (pmgViewMode === 'my_added' && !isUnitAddedByCurrentUser(u)) {
          return false;
        }
        return true;
      }

      // 1. Assignment & Status Filter (DC only)
      // On-hold parts are strictly isolated to the dedicated On Hold (In-Transit) tab
      if (assignmentFilter === 'ON_HOLD') {
        return u.status === 'on_hold';
      }
      if (u.status === 'on_hold') return false;

      if (assignmentFilter === 'MDC - Forecasting' && !isUnitForecasting(u)) return false;
      if (assignmentFilter === 'DC - CRBR' && !isUnitCrbr(u)) return false;
      if ((assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') && !isUnitSvnr(u)) return false;
      if (assignmentFilter === 'Transfer Parts' && !isUnitTransferParts(u)) return false;
      if (assignmentFilter === 'CTS - Convert to Stock' && !isUnitCts(u)) return false;
      return true;
    });
  }, [activeReceiveTab, enrichedReceivedUnits, isPmgUser, pmgViewMode, isDcStockUnit, isUnitAddedByCurrentUser, assignmentFilter]);

  // Available Origin Site options built strictly from In-Stock units (never includes On Hold parts)
  const inStockOriginSites = useMemo(() => {
    if (isPmgUser || assignmentFilter === 'ON_HOLD') return [];
    const map = new Map();
    assignmentScopedUnits.forEach(u => {
      if (u.status === 'on_hold') return;
      const siteCode = getUnitOriginSiteKey(u);
      if (!siteCode) return;
      const prev = map.get(siteCode);
      if (prev) {
        prev.count += 1;
      } else {
        const resolved = resolveCtsOriginSite(u.cts_origin_site, sites);
        map.set(siteCode, {
          code: siteCode,
          name: resolved?.name || u.cts_origin_site || siteCode,
          count: 1
        });
      }
    });
    return Array.from(map.values()).sort((a, b) => a.code.localeCompare(b.code));
  }, [isPmgUser, assignmentFilter, assignmentScopedUnits, getUnitOriginSiteKey, sites]);

  // Keep originSiteFilter valid when switching tabs or when a site's stock reaches 0
  useEffect(() => {
    if (assignmentFilter === 'ON_HOLD') {
      if (originSiteFilter !== 'ALL') setOriginSiteFilter('ALL');
      return;
    }
    if (originSiteFilter !== 'ALL' && !inStockOriginSites.some(s => s.code === originSiteFilter)) {
      setOriginSiteFilter('ALL');
    }
  }, [assignmentFilter, inStockOriginSites, originSiteFilter]);

  // Units filtered by Assignment, Origin Site, and Search (used for accurate Part Type pill counts)
  const preCategoryFilteredUnits = useMemo(() => {
    return assignmentScopedUnits.filter(u => {
      // Origin Site Filter (DC In-Stock tabs only)
      if (!isPmgUser && assignmentFilter !== 'ON_HOLD' && originSiteFilter !== 'ALL') {
        if (getUnitOriginSiteKey(u) !== originSiteFilter) return false;
      }

      // Search Filter
      if (tableSearch.trim()) {
        const q = tableSearch.toLowerCase().trim();
        const matchesPn = (u.part_number || '').toLowerCase().includes(q);
        // Allow searching by serial if user has serial visibility permission (own site or added by self)
        const matchesSn = (!isPmgUser || canViewUnitSerial(u)) && (u.serial_number || '').toLowerCase().includes(q);
        const matchesDesc = (u.description || '').toLowerCase().includes(q);
        const matchesModel = (u.iphone_model || '').toLowerCase().includes(q);
        const matchesCat = (u.category_name || '').toLowerCase().includes(q);
        const matchesAssign = (u.intake_assignment || '').toLowerCase().includes(q);
        const matchesNotes = (u.notes || '').toLowerCase().includes(q);
        const matchesCts =
          (u.cts_model || '').toLowerCase().includes(q) ||
          (u.cts_repair_id || '').toLowerCase().includes(q) ||
          (u.cts_co_number || '').toLowerCase().includes(q) ||
          (u.cts_ar_number || '').toLowerCase().includes(q) ||
          (u.cts_stock_type || '').toLowerCase().includes(q) ||
          (u.cts_origin_site || '').toLowerCase().includes(q) ||
          resolveUnitCtsPackingListRef(u).toLowerCase().includes(q);
        if (!matchesPn && !matchesSn && !matchesDesc && !matchesModel && !matchesCat && !matchesAssign && !matchesNotes && !matchesCts) return false;
      }

      return true;
    });
  }, [assignmentScopedUnits, isPmgUser, assignmentFilter, originSiteFilter, getUnitOriginSiteKey, tableSearch, canViewUnitSerial, resolveUnitCtsPackingListRef]);

  // Table items calculation with Category Filter & Deterministic Sorting (default: Site A→Z, then Part #, then Date)
  const displayedUnits = useMemo(() => {
    const filtered = preCategoryFilteredUnits.filter(u => {
      if (categoryFilter !== 'ALL') {
        const targetCode = categoryFilter.toUpperCase();
        const uCode = (u.category_code || '').toUpperCase();
        const uName = (u.category_name || '').toUpperCase();
        if (uCode !== targetCode && !uName.includes(targetCode)) return false;
      }
      return true;
    });

    const getDateSortVal = (u) => String(u.cts_received_date || u.received_at || u.created_at || '').slice(0, 10);

    return [...filtered].sort((a, b) => {
      if (sortMode === 'site_asc') {
        const siteA = getUnitOriginSiteKey(a) || 'ZZZ';
        const siteB = getUnitOriginSiteKey(b) || 'ZZZ';
        const siteCmp = siteA.localeCompare(siteB);
        if (siteCmp !== 0) return siteCmp;
        const pnCmp = String(a.part_number || '').localeCompare(String(b.part_number || ''));
        if (pnCmp !== 0) return pnCmp;
        return getDateSortVal(b).localeCompare(getDateSortVal(a));
      }
      if (sortMode === 'date_asc') {
        const dtCmp = getDateSortVal(a).localeCompare(getDateSortVal(b));
        if (dtCmp !== 0) return dtCmp;
        return String(a.part_number || '').localeCompare(String(b.part_number || ''));
      }
      if (sortMode === 'part_asc') {
        const pnCmp = String(a.part_number || '').localeCompare(String(b.part_number || ''));
        if (pnCmp !== 0) return pnCmp;
        return (getUnitOriginSiteKey(a) || 'ZZZ').localeCompare(getUnitOriginSiteKey(b) || 'ZZZ');
      }
      // Default 'date_desc'
      return String(b.received_at || '').localeCompare(String(a.received_at || ''));
    });
  }, [preCategoryFilteredUnits, categoryFilter, sortMode, getUnitOriginSiteKey]);

  const displayedOnHoldByOrigin = useMemo(() => {
    if (isPmgUser || assignmentFilter !== 'ON_HOLD') return [];
    return buildOnHoldShipmentGroups(displayedUnits);
  }, [isPmgUser, assignmentFilter, displayedUnits, buildOnHoldShipmentGroups]);

  // Combine all in-stock CTS parts sharing the same CTS Packing List # into a single organized PL card
  const displayedInStockCtsByPl = useMemo(() => {
    if (isPmgUser || assignmentFilter === 'ON_HOLD' || !ctsInStockGroupedView) return [];
    const ctsOnly = (displayedUnits || []).filter(u => isUnitCts(u));
    if (ctsOnly.length === 0) return [];
    // Only engage grouped PL cards when viewing CTS tab or when every displayed unit is CTS
    if (assignmentFilter !== 'CTS - Convert to Stock' && ctsOnly.length !== displayedUnits.length) return [];

    const byPl = new Map();
    ctsOnly.forEach(u => {
      const plRef = resolveUnitCtsPackingListRef(u) || 'CTS-UNASSIGNED';
      const origin = String(u.cts_origin_site || 'Origin Site').trim() || 'Origin Site';
      const originCode = getUnitOriginSiteKey(u) || 'SITE';
      if (!byPl.has(plRef)) {
        byPl.set(plRef, {
          manifestRef: plRef,
          origin,
          originCode,
          units: [],
          latestConfirmedAt: null
        });
      }
      const grp = byPl.get(plRef);
      grp.units.push(u);
      const ts = u.received_confirmed_at || u.received_at || u.updated_at || u.created_at || null;
      if (ts && (!grp.latestConfirmedAt || String(ts) > String(grp.latestConfirmedAt))) {
        grp.latestConfirmedAt = ts;
      }
    });

    return Array.from(byPl.values())
      .map(grp => ({
        ...grp,
        declaredValuePhp: calculateDeclaredValuePHP(grp.units, parts)
      }))
      .sort((a, b) => {
        if (sortMode === 'date_desc') {
          return String(b.latestConfirmedAt || '').localeCompare(String(a.latestConfirmedAt || '')) || a.originCode.localeCompare(b.originCode);
        }
        if (sortMode === 'date_asc') {
          return String(a.latestConfirmedAt || '').localeCompare(String(b.latestConfirmedAt || '')) || a.originCode.localeCompare(b.originCode);
        }
        return a.originCode.localeCompare(b.originCode) || a.manifestRef.localeCompare(b.manifestRef);
      });
  }, [isPmgUser, assignmentFilter, ctsInStockGroupedView, displayedUnits, resolveUnitCtsPackingListRef, getUnitOriginSiteKey, parts, sortMode]);

  // Aggregated Designated Sites Summary Table (Part Numbers & Quantities Only - Zero Serial Visibility)
  const pmgSiteSummaryRows = useMemo(() => {
    if (!isPmgUser || activeReceiveTab !== 'station') return [];
    const grouped = {};
    (enrichedReceivedUnits || []).forEach(u => {
      if (isDcStockUnit(u)) return;
      const pn = String(u.part_number || '').trim().toUpperCase();
      if (!pn) return;
      if (!grouped[pn]) {
        grouped[pn] = {
          part_number: pn,
          description: u.description || 'Apple Genuine Service Part',
          iphone_model: u.iphone_model || 'Universal / Multi-Model',
          category_name: u.category_name || 'Service Parts',
          category_code: u.category_code || 'OTHER',
          site_code: u.site_code || activeReceivingSite?.code || 'Branch',
          site_name: activeReceivingSite?.name || 'Designated Site',
          my_added_qty: 0,
          total_qty: 0
        };
      }
      grouped[pn].total_qty += 1;
      if (isUnitAddedByCurrentUser(u)) {
        grouped[pn].my_added_qty += 1;
      }
    });

    let list = Object.values(grouped);
    if (tableSearch.trim()) {
      const q = tableSearch.toLowerCase().trim();
      list = list.filter(r =>
        r.part_number.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        r.iphone_model.toLowerCase().includes(q) ||
        r.category_name.toLowerCase().includes(q)
      );
    }
    if (categoryFilter !== 'ALL') {
      const targetCode = categoryFilter.toUpperCase();
      list = list.filter(r => (r.category_code || '').toUpperCase() === targetCode || (r.category_name || '').toUpperCase().includes(targetCode));
    }
    return list.sort((a, b) => b.total_qty - a.total_qty || a.part_number.localeCompare(b.part_number));
  }, [activeReceiveTab, isPmgUser, enrichedReceivedUnits, isDcStockUnit, activeReceivingSite, isUnitAddedByCurrentUser, tableSearch, categoryFilter]);

  // Pagination for Receive Station tables (default 50 items per page for fast DOM rendering)
  const [stationPage, setStationPage] = useState(1);
  const [stationPageSize, setStationPageSize] = useState(50);

  useEffect(() => {
    setStationPage(1);
  }, [tableSearch, categoryFilter, assignmentFilter, originSiteFilter, sortMode, pmgViewMode, activeReceiveTab, stationPageSize]);

  const activeStationTotal = (isPmgUser && pmgViewMode === 'site_summary')
    ? pmgSiteSummaryRows.length
    : displayedUnits.length;
  const totalStationPages = Math.max(1, Math.ceil(activeStationTotal / stationPageSize));
  const safeStationPage = Math.min(Math.max(1, stationPage), totalStationPages);

  const paginatedDisplayedUnits = useMemo(() => {
    const start = (safeStationPage - 1) * stationPageSize;
    return displayedUnits.slice(start, start + stationPageSize);
  }, [displayedUnits, safeStationPage, stationPageSize]);

  const paginatedSiteSummaryRows = useMemo(() => {
    const start = (safeStationPage - 1) * stationPageSize;
    return pmgSiteSummaryRows.slice(start, start + stationPageSize);
  }, [pmgSiteSummaryRows, safeStationPage, stationPageSize]);

  const handleConfirmDeletePart = async () => {
    if (!unitToDelete || isDeletingUnit) return;
    const targetUnit = unitToDelete;
    const serial = targetUnit.serial_number;
    const finalReason = deletionReason === 'OTHER'
      ? (customDeletionReason.trim() || 'Inventory unit removed from stock by user')
      : (deletionReason || 'Inventory unit removed from stock by user');
    setIsDeletingUnit(true);
    try {
      const result = await deleteScanInUnit(targetUnit, finalReason);
      if (result?.success !== false) {
        setSessionScans(prev => prev.filter(u => String(u.serial_number).toUpperCase() !== String(serial).toUpperCase()));
        if (serial) {
          sessionSerialsSetRef.current.delete(String(serial).trim().toUpperCase());
        }
        setUnitToDelete(null);
        setDeletionReason('Wrong Serial Scanned');
        setCustomDeletionReason('');
      }
    } finally {
      setIsDeletingUnit(false);
    }
  };

  const handleExportPmgPartsXLSX = async () => {
    try {
      if (isPmgUser) {
        const itemsToExport = (displayedUnits && displayedUnits.length > 0)
          ? displayedUnits
          : (pmgViewMode === 'my_added'
              ? availableInStockUnits.filter(u => isUnitAddedByCurrentUser(u))
              : availableInStockUnits);

        if (!itemsToExport || itemsToExport.length === 0) {
          showToast(`No parts currently found in ${pmgViewMode === 'my_added' ? 'your added parts' : 'inventory'} to export.`, 'warning');
          return;
        }

        const res = await exportPmgBranchInventoryToExcel({
          items: itemsToExport,
          summaryItems: pmgSiteSummaryRows,
          siteCode: activeReceivingSite?.code || 'BRANCH',
          siteName: activeReceivingSite?.name || 'Retail Branch',
          userName: currentUser?.fullName || 'PMG Specialist',
          pmgViewMode
        });

        if (res) {
          showToast(`Exported ${itemsToExport.length} parts to Excel (.xlsx)`, 'success');
        }
      } else {
        const itemsToExport = (displayedUnits && displayedUnits.length > 0)
          ? displayedUnits
          : availableInStockUnits;

        if (!itemsToExport || itemsToExport.length === 0) {
          showToast('No DC stock parts found to export.', 'warning');
          return;
        }

        await exportDcCompleteStockInventoryToExcel(itemsToExport);
        showToast(`Exported ${itemsToExport.length} DC stock parts to Excel (.xlsx)`, 'success');
      }
    } catch (err) {
      console.error('Error exporting parts to Excel:', err);
      showToast(`Export failed: ${err.message}`, 'error');
    }
  };

  return (
    <div className="scanner-container">
      {/* Top Dual-Card Navigation: Workstation vs Stock Records / Stock On Hand */}
      <div className="scanin-top-tabs-bar" role="tablist" aria-label="Receive Scan-In Navigation">
        {isPmgUser ? (
          <>
            {/* PMG Card 1: Branch Stock On Hand */}
            <button
              type="button"
              role="tab"
              aria-selected={activeReceiveTab === 'stock'}
              className={`scanin-tab-card scanin-tab-btn ${activeReceiveTab === 'stock' ? 'active' : ''}`}
              onClick={() => {
                setActiveReceiveTab('stock');
                try {
                  localStorage.setItem('mdc_pmg_receive_tab', 'stock');
                } catch (e) {}
              }}
            >
              <div className="scanin-tab-card-icon">
                <Package size={22} />
              </div>
              <div className="scanin-tab-card-content">
                <div className="scanin-tab-card-header">
                  <span className="scanin-tab-card-title">Branch Stock On Hand</span>
                  <span className="scanin-tab-badge">
                    <span className="scanin-tab-dot live" />
                    {branchStockUnitsCount} in stock
                  </span>
                </div>
                <div className="scanin-tab-card-subtitle">
                  Local inventory, verified physical stock & device catalog
                </div>
              </div>
            </button>

            {/* PMG Card 2: Branch Receive Scan-In Station */}
            <button
              type="button"
              role="tab"
              aria-selected={activeReceiveTab === 'station'}
              className={`scanin-tab-card scanin-tab-btn ${activeReceiveTab === 'station' ? 'active' : ''}`}
              onClick={() => {
                setActiveReceiveTab('station');
                try {
                  localStorage.setItem('mdc_pmg_receive_tab', 'station');
                } catch (e) {}
              }}
            >
              <div className="scanin-tab-card-icon">
                <Barcode size={22} />
              </div>
              <div className="scanin-tab-card-content">
                <div className="scanin-tab-card-header">
                  <span className="scanin-tab-card-title">Branch Receive Scan-In Station</span>
                  <span className="scanin-tab-badge">
                    <span className="scanin-tab-dot records" />
                    {availableInStockUnits.length} in stock
                  </span>
                </div>
                <div className="scanin-tab-card-subtitle">
                  Branch inbound barcode scanning & inventory intake
                </div>
              </div>
            </button>

            {/* PMG Card 3: Permanent Scan-In Audit Trail */}
            <button
              type="button"
              role="tab"
              aria-selected={activeReceiveTab === 'audit'}
              className={`scanin-tab-card scanin-tab-btn ${activeReceiveTab === 'audit' ? 'active' : ''}`}
              onClick={() => {
                setActiveReceiveTab('audit');
                try {
                  localStorage.setItem('mdc_pmg_receive_tab', 'audit');
                } catch (e) {}
              }}
            >
              <div className="scanin-tab-card-icon">
                <ShieldCheck size={22} />
              </div>
              <div className="scanin-tab-card-content">
                <div className="scanin-tab-card-header">
                  <span className="scanin-tab-card-title">Scan-In Audit Trail</span>
                  <span className="scanin-tab-badge">
                    <Lock size={11} />
                    {auditRecordCount.toLocaleString()} locked
                  </span>
                </div>
                <div className="scanin-tab-card-subtitle">
                  Permanent read-only receipt proof &amp; compliance log
                </div>
              </div>
            </button>
          </>
        ) : (
          <>
            {/* Superadmin Card 1: DC Receive Scan-In Station */}
            <button
              type="button"
              role="tab"
              aria-selected={activeReceiveTab === 'station'}
              className={`scanin-tab-card scanin-tab-btn ${activeReceiveTab === 'station' ? 'active' : ''}`}
              onClick={() => setActiveReceiveTab('station')}
            >
              <div className="scanin-tab-card-icon">
                <Barcode size={22} />
              </div>
              <div className="scanin-tab-card-content">
                <div className="scanin-tab-card-header">
                  <span className="scanin-tab-card-title">DC Receive Scan-In Station</span>
                  <span className="scanin-tab-badge">
                    <span className="scanin-tab-dot live" />
                    {assignmentCounts.all} in stock
                  </span>
                </div>
                <div className="scanin-tab-card-subtitle">
                  Serial barcode workstation, real-time intake & PO routing
                </div>
              </div>
            </button>

            {/* Superadmin Card 2: DC Stock Records */}
            <button
              type="button"
              role="tab"
              aria-selected={activeReceiveTab === 'records'}
              className={`scanin-tab-card scanin-tab-btn ${activeReceiveTab === 'records' ? 'active' : ''}`}
              onClick={() => setActiveReceiveTab('records')}
            >
              <div className="scanin-tab-card-icon">
                <BookmarkPlus size={22} />
              </div>
              <div className="scanin-tab-card-content">
                <div className="scanin-tab-card-header">
                  <span className="scanin-tab-card-title">DC Stock Records</span>
                  <span className="scanin-tab-badge">
                    <span className="scanin-tab-dot records" />
                    {dcIntakeRecords?.length || 0} batches
                  </span>
                </div>
                <div className="scanin-tab-card-subtitle">
                  Historical intake batches, saved audit logs & Excel exports
                </div>
              </div>
            </button>

            {/* Superadmin Card 3: Permanent Scan-In Audit Trail */}
            <button
              type="button"
              role="tab"
              aria-selected={activeReceiveTab === 'audit'}
              className={`scanin-tab-card scanin-tab-btn ${activeReceiveTab === 'audit' ? 'active' : ''}`}
              onClick={() => setActiveReceiveTab('audit')}
            >
              <div className="scanin-tab-card-icon">
                <ShieldCheck size={22} />
              </div>
              <div className="scanin-tab-card-content">
                <div className="scanin-tab-card-header">
                  <span className="scanin-tab-card-title">Scan-In Audit Trail</span>
                  <span className="scanin-tab-badge">
                    <Lock size={11} />
                    {auditRecordCount.toLocaleString()} locked
                  </span>
                </div>
                <div className="scanin-tab-card-subtitle">
                  Permanent immutable receipt log — read-only &amp; tamper-proof
                </div>
              </div>
            </button>
          </>
        )}
      </div>

      {activeReceiveTab === 'audit' ? (
        <ScanInAuditTrailPanel
          inventoryUnits={inventoryUnits}
          dcIntakeRecords={dcIntakeRecords}
          sites={sites}
          currentUser={currentUser}
          showToast={showToast}
          onCountChange={setAuditRecordCount}
        />
      ) : isPmgUser && activeReceiveTab === 'stock' ? (
        <RequestParts
          defaultTab="stock_on_hand"
          embeddedMode={true}
          onNavigateToStation={() => {
            setActiveReceiveTab('station');
            try {
              localStorage.setItem('mdc_pmg_receive_tab', 'station');
            } catch (e) {}
          }}
        />
      ) : !isPmgUser && activeReceiveTab === 'records' ? (
        <IntakeRecords 
          embeddedMode={true} 
          onNavigateToScanIn={() => setActiveReceiveTab('station')} 
        />
      ) : (
        <>
          {/* PMG Arriving Site Packages Notification Banner */}
          {isPmgUser && pmgIncomingShipments.length > 0 && (
            <div style={{
              margin: '0 0 16px 0',
              padding: '12px 18px',
              borderRadius: '8px',
              background: 'linear-gradient(135deg, #065f46 0%, #047857 100%)',
              color: '#ffffff',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '12px',
              boxShadow: '0 4px 12px rgba(5, 150, 105, 0.25)',
              border: '1px solid #10b981'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: 'rgba(255,255,255,0.2)', padding: '6px', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <PackageCheck size={20} color="#ffffff" />
                </div>
                <div>
                  <div style={{ fontWeight: 800, fontSize: '13.5px' }}>
                    {pmgIncomingShipments.length} Arriving Site Package{pmgIncomingShipments.length > 1 ? 's' : ''} Awaiting Confirmation at {userSiteObj.code}
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#a7f3d0' }}>
                    Packages dispatched from DC containing {pmgIncomingShipments.reduce((acc, s) => acc + (s.items?.length || 0), 0)} parts are ready for confirmation.
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                style={{
                  background: '#ffffff',
                  color: '#065f46',
                  fontWeight: 800,
                  fontSize: '13px',
                  border: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '9px 18px',
                  borderRadius: '8px',
                  boxShadow: '0 2px 6px rgba(0, 0, 0, 0.1)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease'
                }}
                onClick={() => {
                  if (setActiveTab) setActiveTab('request-parts');
                  if (setPmgSubTab) setPmgSubTab('stock_on_hand');
                }}
              >
                <PackageCheck size={17} strokeWidth={2.4} />
                <span>Confirm Site Package</span>
              </button>
            </div>
          )}

          {/* Scanner Workstation Hero Card */}
          <div className="scanner-hero">
            {/* Workstation Header & Site Metadata */}
            <div className="workstation-hero-header">
              <div className="workstation-hero-meta">
                <div className="workstation-title-row">
                  <span className="workstation-icon-chip">
                    <Barcode size={18} />
                  </span>
                  <h2 className="workstation-title">
                    {isPmgUser ? 'Branch Barcode Intake Console' : 'Central DC Barcode Workstation'}
                  </h2>
                </div>
                <div className="workstation-sub-row">
                  <span className="workstation-meta-item">
                    <Building2 size={13} color="#38bdf8" />
                    <span>Site: <strong style={{ color: '#f1f5f9' }}>{activeReceivingSite.name} ({activeReceivingSite.code})</strong></span>
                  </span>
                  <span className="workstation-meta-divider">•</span>
                  <span className="workstation-meta-item">
                    <User size={13} color="#38bdf8" />
                    <span>Receiver: <strong style={{ color: '#f1f5f9' }}>{currentUser?.fullName || 'Zhon Manaois'}</strong></span>
                  </span>
                  <span className="workstation-meta-divider">•</span>
                  <span className="workstation-meta-item">
                    <Database size={13} color="#38bdf8" />
                    <span>
                      {isPmgUser ? `${activeReceivingSite?.code || 'Branch'} Stock:` : 'DC Stock:'}{' '}
                      <strong style={{ color: '#38bdf8' }}>{isPmgUser ? availableInStockUnits.length : assignmentCounts.all}</strong> in stock
                      {!isPmgUser && assignmentCounts.onHold > 0 && (
                        <span style={{ color: '#fbbf24', marginLeft: '6px', fontWeight: 700 }}>
                          ({assignmentCounts.onHold} on hold)
                        </span>
                      )}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            {/* Workstation Configuration Toolbar Card */}
            <div className="workstation-toolbar-card">
              <div className={`workstation-toolbar-grid ${isPmgUser ? 'pmg-layout' : ''}`}>
                {/* Control 1: PO Auto-Detection & Routing (DC Only) */}
                {!isPmgUser && (
                  <div className="workstation-tool-col">
                    <div className="workstation-col-header">
                      <label className="workstation-col-label">
                        <Building2 size={13} color="#38bdf8" />
                        <span>Purchase Order Routing</span>
                      </label>
                      <span className="workstation-mini-tag">
                        Auto-Detect
                      </span>
                    </div>
                    <select
                      className="workstation-select"
                      value={selectedPoId}
                      onChange={(e) => handlePoChange(e.target.value)}
                    >
                      <option value="">Auto-Route to Designated PO ({purchaseOrders.filter(p => p.status !== 'received').length} Pending Orders)</option>
                      {purchaseOrders.map(po => {
                        const totalOrd = po.items?.reduce((s, it) => s + (it.quantity_ordered || 0), 0) || 0;
                        const totalRec = po.items?.reduce((s, it) => s + (it.quantity_received || 0), 0) || 0;
                        const statusLabel = po.status === 'received' ? 'Fully Received' : `${totalRec}/${totalOrd} received`;
                        return (
                          <option key={po.id} value={po.id}>
                            Focus PO: {po.po_number} {po.invoice_ref ? `(${po.invoice_ref})` : ''} — {statusLabel}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                )}

                {/* Control 2: Part Assignment Classification - Forecasting, CRBR, SVNR, Transfer Parts, CTS */}
                {!isPmgUser && (
                  <div className="workstation-tool-col">
                    <div className="workstation-col-header">
                      <label className="workstation-col-label">
                        <Layers size={13} color="#38bdf8" />
                        <span>Part Assignment Tag</span>
                      </label>
                      <span
                        className="workstation-active-tag-label"
                        style={{
                          color: intakeAssignment === 'CTS - Convert to Stock'
                            ? '#2dd4bf'
                            : intakeAssignment === 'Transfer Parts'
                            ? '#34d399'
                            : intakeAssignment === 'SVNR - Service Non-Repair'
                            ? '#c084fc'
                            : intakeAssignment === 'DC - CRBR'
                            ? '#fbbf24'
                            : '#38bdf8'
                        }}
                      >
                        {intakeAssignment === 'CTS - Convert to Stock'
                          ? 'CTS - Convert to Stock'
                          : intakeAssignment === 'Transfer Parts'
                          ? 'Transfer Parts'
                          : intakeAssignment === 'SVNR - Service Non-Repair'
                          ? 'SVNR'
                          : intakeAssignment === 'DC - CRBR'
                          ? 'DC - CRBR'
                          : 'Forecasting'}
                      </span>
                    </div>
                    <select
                      className="workstation-select"
                      value={intakeAssignment}
                      onChange={(e) => {
                        const next = e.target.value;
                        setIntakeAssignment(next);
                        intakeAssignmentRef.current = next;
                        try { localStorage.setItem('mdc_intake_assignment', next); } catch (err) {}
                        const displayLabel = next === 'SVNR - Service Non-Repair' ? 'SVNR' : next;
                        showToast(`Part assignment set to "${displayLabel}"`, 'info');
                      }}
                      title="Select Part Assignment Tag for incoming scanned parts"
                    >
                      <option value="MDC - Forecasting">MDC - Forecasting</option>
                      <option value="DC - CRBR">DC - CRBR</option>
                      <option value="SVNR - Service Non-Repair">SVNR</option>
                      <option value="Transfer Parts">Transfer Parts</option>
                      <option value="CTS - Convert to Stock">CTS - Convert to Stock</option>
                    </select>
                  </div>
                )}

                {/* Control 3: Auto-Receive Switch & Settings */}
                <div className="workstation-tool-col">
                  <div className="workstation-col-header">
                    <label className="workstation-col-label">
                      <Barcode size={13} color={autoReceive ? "#10b981" : "#94a3b8"} />
                      <span>{isPmgUser ? 'Barcode Intake Mode' : 'Scanner Intake Mode'}</span>
                    </label>
                  </div>
                  <div
                    className={`auto-receive-card-switch ${autoReceive ? 'active' : ''}`}
                    onClick={() => {
                      const next = !autoReceive;
                      setAutoReceive(next);
                      showToast(`Auto-Receive Parts ${next ? 'ENABLED (Instant intake on barcode scan)' : 'DISABLED (Manual confirmation required)'}`, next ? 'success' : 'info');
                    }}
                    title={autoReceive ? "Click to disable Auto-Receive" : "Click to enable Auto-Receive"}
                  >
                    <div className="auto-receive-text-col">
                      <span className="auto-receive-title">
                        {autoReceive ? 'Auto-Receive: ON' : 'Auto-Receive: OFF'}
                      </span>
                      <span className="auto-receive-sub">
                        {autoReceive ? 'Saves instantly to DB on scan' : 'Requires manual click'}
                      </span>
                    </div>
                    <div className={`toggle-switch-pill ${autoReceive ? 'checked' : ''}`}>
                      <div className="toggle-knob" />
                    </div>
                  </div>
                </div>
              </div>

              {/* Sub-row: Batch scanning checkbox + Quick Actions Ribbon */}
              <div className="workstation-sub-actions-row">
                <div className="workstation-options-group" style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <label className="workstation-checkbox-label" style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, color: '#f1f5f9' }}>
                    <input
                      type="checkbox"
                      checked={keepPartNumber}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setKeepPartNumber(next);
                        showToast(next ? 'Keep Part Number (P/N) ENABLED for rapid serial scanning' : 'Keep Part Number DISABLED', 'info');
                      }}
                      style={{ width: '16px', height: '16px', accentColor: '#0284c7', cursor: 'pointer' }}
                    />
                    <span>Keep Part Number (P/N) for batch serial scanning</span>
                  </label>
                  {isPmgUser && (
                    <span style={{ fontSize: '11.5px', color: '#38bdf8', background: 'rgba(2, 132, 199, 0.15)', border: '1px solid rgba(56, 189, 248, 0.3)', padding: '2px 8px', borderRadius: '4px', fontWeight: 600 }}>
                      PMG Fast Barcode Intake Active
                    </span>
                  )}
                </div>

                {/* Batch Action Buttons Ribbon */}
                <div className="workstation-buttons-ribbon">
                  <button
                    type="button"
                    className="btn-batch-sky"
                    onClick={() => setIsImportModalOpen(true)}
                    title="Bulk upload parts spreadsheet (.xlsx / .csv)"
                  >
                    <FileSpreadsheet size={14} />
                    <span>Import Spreadsheet (XLSX/CSV)</span>
                  </button>

                  {isSuperadmin && (
                    <button
                      type="button"
                      className="btn-batch-outline"
                      style={{ color: '#dc2626', borderColor: '#fca5a5', background: '#fff1f2' }}
                      onClick={() => setIsClearSiteModalOpen(true)}
                      title={`Clear old parts from ${activeReceivingSite?.name || 'site'} prior to import`}
                    >
                      <Trash2 size={14} color="#dc2626" />
                      <span>Clear Site Parts</span>
                    </button>
                  )}

                  {isPmgUser && (
                    <button
                      type="button"
                      className="btn-batch-outline"
                      onClick={handleExportPmgPartsXLSX}
                      title="Download branch parts inventory as Excel (.xlsx)"
                    >
                      <Download size={14} />
                      <span>Download Parts (XLSX)</span>
                    </button>
                  )}

                  {isPmgUser && (
                    <button
                      type="button"
                      className="btn-batch-outline"
                      onClick={() => handleDownloadTemplate('xlsx')}
                      title="Download sample Excel template for importing parts (.xlsx)"
                    >
                      <FileSpreadsheet size={14} />
                      <span>Download Template (.xlsx)</span>
                    </button>
                  )}

                  {isPmgUser && (
                    <button
                      type="button"
                      className="btn-batch-outline"
                      onClick={() => handleDownloadTemplate('csv')}
                      title="Download clean CSV template with exact 2 columns for Apple Numbers (.csv)"
                    >
                      <FileSpreadsheet size={14} />
                      <span>Download Template (.csv)</span>
                    </button>
                  )}

                  {!isPmgUser && (
                    <button
                      type="button"
                      className="btn-batch-outline"
                      onClick={() => setIsSaveIntakeModalOpen(true)}
                      title="Save current scanned parts into a named Parts Saved History Record (MDC202600015)"
                    >
                      <BookmarkPlus size={14} />
                      <span>Save Parts History Record</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

        {/* Linked PO Progress & Inspection Card (if PO is selected) */}
        {!isPmgUser && activePo && (
          <div style={{
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: '8px',
            padding: '12px 16px',
            marginBottom: '16px',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.04)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '13.5px', fontWeight: 700, fontFamily: 'var(--font-sans)', color: '#0f172a' }}>
                  Linked PO: {activePo.po_number}
                </span>
                <span className={`badge ${activePo.status === 'received' ? 'badge-success' : activePo.status === 'partially_received' ? 'badge-info' : 'badge-warning'}`} style={{ fontSize: '11px' }}>
                  {activePo.status === 'received' ? 'Fully Received' : activePo.status === 'partially_received' ? 'Partially Received' : 'Pending Arrival'}
                </span>
                {activePo.invoice_ref && (
                  <span style={{ fontSize: '11.5px', color: '#64748b' }}>
                    Ref: <strong style={{ color: '#334155' }}>{activePo.invoice_ref}</strong>
                  </span>
                )}
                {activePo.supplier && (
                  <span style={{ fontSize: '11.5px', color: '#64748b' }}>
                    Supplier: <strong style={{ color: '#334155' }}>{activePo.supplier}</strong>
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '12.5px', fontFamily: 'var(--font-sans)', fontWeight: 600, color: '#2563eb' }}>
                  {activePo.items?.reduce((s, it) => s + (it.quantity_received || 0), 0)} / {activePo.items?.reduce((s, it) => s + (it.quantity_ordered || 0), 0)} Units Received ({activePo.items?.reduce((s, it) => s + (it.quantity_ordered || 0), 0) > 0 ? Math.round((activePo.items?.reduce((s, it) => s + (it.quantity_received || 0), 0) / activePo.items?.reduce((s, it) => s + (it.quantity_ordered || 0), 0)) * 100) : 0}%)
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setActiveTab('orders')}
                  style={{ fontSize: '11px', padding: '2px 8px', height: '24px' }}
                >
                  View PO Details
                </button>
              </div>
            </div>

            {/* Part fulfillment chips */}
            <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
              {activePo.items?.map(it => {
                const rem = Math.max(0, (it.quantity_ordered || 0) - (it.quantity_received || 0));
                const isFulfilled = (it.quantity_received || 0) >= (it.quantity_ordered || 0);
                return (
                  <div
                    key={it.id || it.part_number}
                    style={{
                      background: isFulfilled ? '#f0fdf4' : '#ffffff',
                      border: isFulfilled ? '1px solid #bbf7d0' : '1px solid #cbd5e1',
                      borderRadius: '6px',
                      padding: '4px 8px',
                      fontSize: '11.5px',
                      whiteSpace: 'nowrap',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.03)'
                    }}
                    title={it.description}
                  >
                    <span style={{ fontFamily: 'var(--font-sans)', fontWeight: 600, color: isFulfilled ? '#15803d' : '#2563eb' }}>
                      {it.part_number}
                    </span>
                    <span style={{ color: '#475569', fontWeight: 500 }}>
                      {it.quantity_received || 0}/{it.quantity_ordered || 0}
                    </span>
                    {rem > 0 ? (
                      <span style={{ color: '#b45309', fontSize: '10.5px', fontWeight: 600 }}>({rem} remaining)</span>
                    ) : (
                      <span style={{ color: '#16a34a', fontSize: '10.5px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                        <Check size={11} /> Complete
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Dedicated CTS - Convert to Stock Manual Entry Panel */}
        {!isPmgUser && intakeAssignment === 'CTS - Convert to Stock' && (
          <div
            style={{
              background: 'rgba(13, 148, 136, 0.12)',
              border: '1px solid rgba(45, 212, 191, 0.4)',
              borderRadius: '10px',
              padding: '14px 16px',
              marginBottom: '14px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span
                  style={{
                    background: '#0d9488',
                    color: '#ffffff',
                    fontSize: '10.5px',
                    fontWeight: 800,
                    padding: '2px 8px',
                    borderRadius: '4px',
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase'
                  }}
                >
                  CTS Manual Record
                </span>
                <span style={{ color: '#f1f5f9', fontSize: '12.5px', fontWeight: 700 }}>
                  Convert to Stock — Required Part &amp; Reference Details
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => setIsCtsImportModalOpen(true)}
                  style={{
                    background: '#0d9488',
                    border: '1px solid #2dd4bf',
                    color: '#ffffff',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    padding: '4px 11px',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px'
                  }}
                  title="Download CTS XLSX/CSV Template, Import Returned Site CTS File, or Generate Site-to-DC Packing List PDF (NES Address)"
                >
                  <FileSpreadsheet size={13} />
                  <span>CTS Import / Export &amp; Site Packing List</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCtsModel('');
                    setCtsRepairId('');
                    setCtsCoNumber('');
                    setCtsArNumber('');
                    setCtsPartDescription('');
                    setCtsStockType('Seed Stock');
                    setCtsOriginSite('');
                    setCtsReceivedDate(new Date().toISOString().split('T')[0]);
                  }}
                  style={{
                    background: 'rgba(15, 23, 42, 0.5)',
                    border: '1px solid rgba(148, 163, 184, 0.35)',
                    color: '#cbd5e1',
                    fontSize: '11px',
                    fontWeight: 600,
                    padding: '4px 9px',
                    borderRadius: '6px',
                    cursor: 'pointer'
                  }}
                >
                  Reset CTS Fields
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(195px, 1fr))', gap: '10px' }}>
              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  Model *
                </label>
                <input
                  type="text"
                  className="scanner-input"
                  placeholder="e.g. iPhone 17 Pro Max"
                  value={ctsModel}
                  onChange={(e) => setCtsModel(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px' }}
                />
              </div>

              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  Repair ID *
                </label>
                <input
                  type="text"
                  className="scanner-input"
                  placeholder="e.g. G728095853"
                  value={ctsRepairId}
                  onChange={(e) => setCtsRepairId(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px' }}
                />
              </div>

              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  CO Number *
                </label>
                <input
                  type="text"
                  className="scanner-input"
                  placeholder="e.g. APL261005013750170"
                  value={ctsCoNumber}
                  onChange={(e) => setCtsCoNumber(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px' }}
                />
              </div>

              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  AR Number *
                </label>
                <input
                  type="text"
                  className="scanner-input"
                  placeholder="e.g. MS002360577"
                  value={ctsArNumber}
                  onChange={(e) => setCtsArNumber(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px' }}
                />
              </div>

              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  Stock Type *
                </label>
                <input
                  type="text"
                  list="cts-stock-type-options"
                  className="scanner-input"
                  placeholder="e.g. Seed Stock"
                  value={ctsStockType}
                  onChange={(e) => setCtsStockType(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px' }}
                />
                <datalist id="cts-stock-type-options">
                  <option value="Seed Stock" />
                  <option value="KGB Stock" />
                  <option value="Buffer Stock" />
                  <option value="Service Stock" />
                  <option value="Converted Stock" />
                </datalist>
              </div>

              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  Origin Site *
                </label>
                <select
                  className="workstation-select"
                  value={ctsOriginSite}
                  onChange={(e) => setCtsOriginSite(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 10px', width: '100%' }}
                >
                  <option value="">Select Origin Branch...</option>
                  {ctsOriginSiteOptions.map(s => {
                    const label = s.code ? `${s.code} — ${s.name}` : s.name;
                    return (
                      <option key={s.id || s.code || s.name} value={label}>
                        {label}
                      </option>
                    );
                  })}
                  <option value="Apple / Supplier Direct">Apple / Supplier Direct</option>
                </select>
              </div>

              <div>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  Parts Received Date *
                </label>
                <input
                  type="date"
                  className="scanner-input"
                  value={ctsReceivedDate}
                  onChange={(e) => setCtsReceivedDate(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px', colorScheme: 'dark' }}
                />
              </div>

              <div style={{ gridColumn: '1 / -1' }}>
                <label className="scanner-field-label" style={{ display: 'block', marginBottom: '4px', color: '#99f6e4' }}>
                  Part Description *
                </label>
                <input
                  type="text"
                  className="scanner-input"
                  placeholder="e.g. Cosmic Orange, Enclosure, iPhone 17 Pro Max, ROW"
                  value={ctsPartDescription}
                  onChange={(e) => setCtsPartDescription(e.target.value)}
                  style={{ height: '38px', fontSize: '12.5px', padding: '0 12px' }}
                />
              </div>
            </div>
          </div>
        )}

        {/* Dual Input Fields for Barcode Scans with Autocomplete & Security Validation */}
        <div className="scan-input-grid" style={{ position: 'relative' }}>
          {/* Part Number Input Column */}
          <div style={{ position: 'relative' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <label className="scanner-field-label">Part Number (P/N)</label>
              {matchedPart && (
                <span className="badge badge-success" style={{ fontSize: '11px', padding: '2px 6px', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                  <Check size={11} /> {matchedPart.part_number}
                </span>
              )}
            </div>

            <div style={{ position: 'relative' }}>
              <input
                ref={pnInputRef}
                type="text"
                className="scanner-input"
                placeholder="Scan barcode or type e.g. 661-30373 or Battery, iPhone 14"
                value={partNumberInput}
                onChange={handlePnChange}
                onKeyDown={handlePnKeyDown}
                onFocus={() => setShowPnDropdown(true)}
                style={{
                  borderColor: matchedPart ? '#10b981' : undefined,
                  boxShadow: matchedPart ? '0 0 0 1px rgba(16, 185, 129, 0.3)' : undefined
                }}
              />

              {/* Clear button */}
              {partNumberInput && (
                <button
                  type="button"
                  onClick={() => {
                    setPartNumberInput('');
                    setShowPnDropdown(false);
                    pnInputRef.current?.focus();
                  }}
                  style={{
                    position: 'absolute',
                    right: '12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer'
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {/* Live Consumable / Tool Routing Banner */}
            {matchedCtItem && (
              <div style={{
                marginTop: '8px',
                padding: '8px 12px',
                borderRadius: '8px',
                background: 'rgba(14, 165, 233, 0.14)',
                border: '1px solid rgba(56, 189, 248, 0.45)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                fontSize: '12px'
              }}>
                <span>
                  Detected <strong>{matchedCtItem.item_kind.toUpperCase()}</strong> ({matchedCtItem.part_number}): {matchedCtItem.description}
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    try {
                      localStorage.setItem('mdc_ct_pending_receive_pn', matchedCtItem.part_number);
                    } catch {}
                    if (onNavigateTab) onNavigateTab('consumables-receiving');
                  }}
                >
                  Open Consumables & Tools Receiving →
                </button>
              </div>
            )}

            {/* Live Apple Genuine Part Recognition Banner */}
            {matchedPart && (
              <div style={{
                background: 'rgba(16, 185, 129, 0.15)',
                border: '1px solid rgba(16, 185, 129, 0.35)',
                borderRadius: '6px',
                padding: '6px 10px',
                marginTop: '6px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: '12px',
                color: '#34d399'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Check size={13} color="#34d399" />
                  <span><strong>{matchedPart.part_number}</strong> — {matchedPart.description}</span>
                </div>
                <span style={{ color: '#cbd5e1', fontSize: '11px' }}>
                  {matchedPart.iphone_model || 'Genuine Service Part'}
                </span>
              </div>
            )}

            {/* Interactive Suggestions Dropdown */}
            {showPnDropdown && suggestedParts.length > 0 && !matchedPart && (
              <div
                ref={dropdownRef}
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  right: 0,
                  zIndex: 100,
                  background: '#1e293b',
                  border: '1px solid #334155',
                  borderRadius: 'var(--radius-md)',
                  boxShadow: '0 10px 25px rgba(0,0,0,0.5)',
                  marginTop: '4px',
                  maxHeight: '260px',
                  overflowY: 'auto'
                }}
              >
                <div style={{ padding: '6px 10px', fontSize: '11px', color: '#94a3b8', borderBottom: '1px solid #334155', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  Select Matching Apple Part:
                </div>
                {suggestedParts.map((p) => (
                  <div
                    key={p.id || p.part_number}
                    onClick={() => handleSelectSuggestedPart(p)}
                    style={{
                      padding: '8px 12px',
                      cursor: 'pointer',
                      borderBottom: '1px solid #334155',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      transition: 'background 0.15s'
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.background = '#334155'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <div>
                      <span className="font-mono" style={{ color: '#38bdf8', fontWeight: 700, fontSize: '12.5px', marginRight: '8px' }}>
                        {p.part_number}
                      </span>
                      <span style={{ color: '#fff', fontSize: '12px' }}>
                        {p.description}
                      </span>
                    </div>
                    <span className="badge" style={{ background: '#0f172a', color: '#94a3b8', fontSize: '11px' }}>
                      {p.iphone_model || 'Part'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Serial Number Input Column with Security Validation & Duplicate Alert */}
          <div style={{ position: 'relative' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <label className="scanner-field-label">Serial Number (S/N)</label>
              {duplicateSerialMatch ? (
                <span 
                  className="badge badge-danger" 
                  onClick={() => openReceiveOverrideModal(duplicateSerialMatch, partNumberInput || duplicateSerialMatch.part_number, serialInput.trim().toUpperCase())}
                  title="Click to open Override dialog for returned/reassigned part"
                  style={{ fontSize: '11px', padding: '2px 8px', background: duplicateSerialMatch.isShippedToSite ? '#d97706' : '#dc2626', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '4px', fontWeight: 700, cursor: 'pointer' }}
                >
                  <AlertCircle size={11} /> {duplicateSerialMatch.isShippedToSite ? `SHIPPED TO ${duplicateSerialMatch.site_code} (CLICK TO OVERRIDE)` : 'DUPLICATE S/N (CLICK TO OVERRIDE)'}
                </span>
              ) : serialValidation && serialValidation.isPartNumber ? (
                <span className="badge badge-danger" style={{ fontSize: '11px', padding: '2px 6px', background: '#dc2626', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                  <AlertTriangle size={11} /> Part Number Detected
                </span>
              ) : serialValidation && serialValidation.isValid ? (
                <span className="badge badge-success" style={{ fontSize: '11px', padding: '2px 6px', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                  <Check size={11} /> Valid S/N
                </span>
              ) : null}
            </div>

            <div style={{ position: 'relative' }}>
              <input
                ref={serialInputRef}
                type="text"
                className={`scanner-input ${duplicateSerialMatch ? 'scanner-input-duplicate' : ''}`}
                placeholder="Scan barcode e.g. F8Y6234C9AR231LB3"
                value={serialInput}
                onChange={handleSerialChange}
                onKeyDown={handleSerialKeyDown}
                onFocus={(e) => {
                  if (duplicateSerialMatch && !overrideModalState) {
                    e.target.select();
                  }
                }}
                onClick={(e) => {
                  if (duplicateSerialMatch && !overrideModalState) {
                    e.target.select();
                  }
                }}
                style={{
                  borderColor: duplicateSerialMatch ? (duplicateSerialMatch.isShippedToSite ? '#f59e0b' : '#ef4444') : serialValidation?.isPartNumber ? '#ef4444' : serialValidation?.isValid ? '#10b981' : undefined,
                  boxShadow: duplicateSerialMatch ? (duplicateSerialMatch.isShippedToSite ? '0 0 0 2px rgba(245, 158, 11, 0.5)' : '0 0 0 2px rgba(239, 68, 68, 0.5)') : serialValidation?.isPartNumber ? '0 0 0 1px rgba(239, 68, 68, 0.4)' : undefined,
                  background: duplicateSerialMatch ? '#241419' : undefined
                }}
              />

              {/* Clear button */}
              {serialInput && (
                <button
                  type="button"
                  onClick={() => {
                    setSerialInput('');
                    serialInputRef.current?.focus();
                  }}
                  title="Clear serial (or simply scan new barcode)"
                  style={{
                    position: 'absolute',
                    right: '12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer'
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {/* Serial Number Duplicate / Shipped Part Alert Banner with Override Button */}
            {duplicateSerialMatch && (
              <div 
                style={{
                  background: duplicateSerialMatch.isShippedToSite ? 'rgba(245, 158, 11, 0.14)' : 'rgba(239, 68, 68, 0.15)',
                  border: duplicateSerialMatch.isShippedToSite ? '1px solid rgba(245, 158, 11, 0.5)' : '1px solid rgba(239, 68, 68, 0.45)',
                  borderRadius: '6px',
                  padding: '8px 12px',
                  marginTop: '6px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  fontSize: '12px',
                  color: '#fca5a5',
                  flexWrap: 'wrap'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: 1 }}>
                  <AlertTriangle size={16} color={duplicateSerialMatch.isShippedToSite ? '#f59e0b' : '#ef4444'} style={{ marginTop: '1px', flexShrink: 0 }} />
                  <div>
                    <div style={{ color: duplicateSerialMatch.isShippedToSite ? '#fbbf24' : '#f87171', fontWeight: 700 }}>
                      {duplicateSerialMatch.isShippedToSite
                        ? `Previously Shipped Part: "${serialInput.trim().toUpperCase()}" was shipped to ${duplicateSerialMatch.site_code} — ${duplicateSerialMatch.site_name}`
                        : `Duplicate Serial Detected: "${serialInput.trim().toUpperCase()}" has already been received in the system!`}
                    </div>
                    <div style={{ fontSize: '11.5px', color: '#cbd5e1', marginTop: '2px' }}>
                      <strong>Recorded Unit:</strong> {duplicateSerialMatch.part_number} — {duplicateSerialMatch.description} ({duplicateSerialMatch.assignment}) • <strong>Location:</strong> {duplicateSerialMatch.location}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openReceiveOverrideModal(duplicateSerialMatch, partNumberInput || duplicateSerialMatch.part_number, serialInput.trim().toUpperCase())}
                  style={{
                    background: 'linear-gradient(135deg, #d97706 0%, #b45309 100%)',
                    border: '1px solid #fbbf24',
                    color: '#ffffff',
                    padding: '6px 12px',
                    borderRadius: '6px',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    whiteSpace: 'nowrap',
                    boxShadow: '0 2px 6px rgba(217, 119, 6, 0.35)'
                  }}
                >
                  <ArrowLeftRight size={13} />
                  <span>Override &amp; Receive</span>
                </button>
              </div>
            )}

            {/* Serial Number Security Warning Banner */}
            {!duplicateSerialMatch && serialValidation?.isPartNumber && (
              <div style={{
                background: 'rgba(239, 68, 68, 0.15)',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                borderRadius: '6px',
                padding: '6px 10px',
                marginTop: '6px',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                color: '#f87171'
              }}>
                <ShieldAlert size={14} color="#ef4444" />
                <span><strong>Security Guard:</strong> "{serialInput}" is a Part Number! Please scan the component's unique Serial Number (S/N).</span>
              </div>
            )}

            {/* Serial Number Verified Banner */}
            {!duplicateSerialMatch && serialValidation?.isValid && (
              <div style={{
                background: 'rgba(16, 185, 129, 0.12)',
                border: '1px solid rgba(16, 185, 129, 0.35)',
                borderRadius: '6px',
                padding: '6px 10px',
                marginTop: '6px',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                color: '#34d399'
              }}>
                <ShieldCheck size={14} color="#34d399" />
                <span>Verified Component Serial: <strong>{serialValidation.cleanSerial}</strong></span>
              </div>
            )}
          </div>

          {/* Receive Submit Button Column with Alignment Spacer & Override Action */}
          <div className="receive-btn-col">
            <div
              className="receive-btn-spacer"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '4px'
              }}
              aria-hidden="true"
            >
              <label className="scanner-field-label" style={{ visibility: 'hidden', userSelect: 'none' }}>
                Action
              </label>
            </div>
            <button
              type="button"
              className={`btn ${duplicateSerialMatch ? 'btn-warning' : autoReceive ? 'btn-primary' : 'btn-secondary'} btn-lg`}
              onClick={() => {
                if (duplicateSerialMatch) {
                  openReceiveOverrideModal(duplicateSerialMatch, partNumberInput || duplicateSerialMatch.part_number, serialInput.trim().toUpperCase());
                  return;
                }
                executeScan();
              }}
              style={{
                height: '48px',
                minWidth: '130px',
                background: duplicateSerialMatch
                  ? 'linear-gradient(135deg, #d97706 0%, #b45309 100%)'
                  : autoReceive
                  ? 'linear-gradient(135deg, #0284c7 0%, #0369a1 100%)'
                  : '#1e293b',
                borderColor: duplicateSerialMatch ? '#fbbf24' : autoReceive ? '#38bdf8' : '#475569',
                color: '#fff',
                fontWeight: 700,
                borderRadius: '10px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                transition: 'all 0.15s ease-in-out'
              }}
              title={
                duplicateSerialMatch
                  ? `Previously Shipped / Existing Serial: Click to open Override dialog and receive returned part`
                  : autoReceive
                  ? "Auto-Receive is Active: Press Enter or scan barcode to receive automatically"
                  : "Click to manually confirm and receive part"
              }
            >
              {duplicateSerialMatch ? (
                <>
                  <ArrowLeftRight size={18} color="#fff" />
                  <span>Override</span>
                </>
              ) : (
                <>
                  <span>Receive</span>
                  <ArrowRight size={18} />
                </>
              )}
            </button>
          </div>
        </div>

        {/* Real-Time Scan Feedback Box */}
        {scanResult && (
          <div
            className={`scanner-feedback-box ${
              scanResult.type === 'success' ? 'scanner-feedback-success' : 'scanner-feedback-error'
            }`}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1 }}>
              {scanResult.type === 'success' ? (
                <CheckCircle2 size={20} color="#10b981" style={{ flexShrink: 0 }} />
              ) : (
                <AlertCircle size={20} color="#ef4444" style={{ flexShrink: 0 }} />
              )}
              <span style={{ fontSize: '14px', fontWeight: 600 }}>{scanResult.message}</span>
            </div>
            {scanResult.overrideCandidate && (
              <button
                type="button"
                onClick={() => openReceiveOverrideModal(scanResult.overrideCandidate, partNumberInput || scanResult.overrideCandidate.part_number, scanResult.overrideCandidate.serial_number)}
                style={{
                  background: '#d97706',
                  border: '1px solid #fbbf24',
                  color: '#ffffff',
                  padding: '5px 12px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  whiteSpace: 'nowrap'
                }}
              >
                <ArrowLeftRight size={14} />
                <span>Override &amp; Receive</span>
              </button>
            )}
          </div>
        )}
      </div>


      {/* Scanned Inventory Units Table - Both Central DC Superadmin & Retail Branch PMG */}
      <div className="card scanin-inventory-card">
        {/* Table Header Controls */}
        <div className="scanin-table-header-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ background: '#e0f2fe', color: '#0284c7', padding: '7px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Boxes size={19} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '15px', color: '#0f172a', fontWeight: 700 }}>
                  {isPmgUser ? `${activeReceivingSite?.code || 'Branch'} Received Stock & Inventory Table` : 'Received DC Stock & Intake History'}
                </h3>
                <span className="badge badge-success" style={{ fontSize: '11.5px', padding: '2px 8px' }}>
                  {isPmgUser ? availableInStockUnits.length : assignmentCounts.all} in-stock
                </span>
                {!isPmgUser && assignmentCounts.onHold > 0 && (
                  <span
                    className="badge"
                    style={{
                      background: '#fef3c7',
                      color: '#b45309',
                      border: '1px solid #f59e0b',
                      fontSize: '11px',
                      fontWeight: 700,
                      padding: '2px 8px'
                    }}
                  >
                    {assignmentCounts.onHold} On Hold
                  </span>
                )}
                {!isPmgUser && (
                  <span className="badge" style={{ background: '#e0f2fe', color: '#0369a1', fontSize: '11px', padding: '2px 8px' }}>
                    {assignmentCounts.totalAll} Total Units
                  </span>
                )}
              </div>
              <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                {isPmgUser
                  ? `Branch serial visibility active: Your assigned branch (${activeReceivingSite?.code || 'Branch'}) stock displays authentic serial numbers. Serials for external sites remain protected.`
                  : 'Manage serialized inventory in DC and click any assignment badge to switch tags'}
              </p>
            </div>
          </div>

          <div className="scanin-table-controls">
            <div className="scanin-table-search">
              <Search size={13} style={{ position: 'absolute', left: '8px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                type="text"
                placeholder={isPmgUser ? "Search P/N, Serial, Model..." : "Search P/N, Serial, Tag, Model..."}
                value={tableSearch}
                onChange={(e) => setTableSearch(e.target.value)}
                className="form-input"
                style={{ paddingLeft: '26px', paddingRight: tableSearch ? '24px' : '8px', height: '32px', fontSize: '12px', width: '100%' }}
              />
              {tableSearch && (
                <button
                  type="button"
                  onClick={() => setTableSearch('')}
                  style={{ position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: 0 }}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleExportPmgPartsXLSX}
              title={isPmgUser ? "Download parts table as Excel (.xlsx)" : "Export stock inventory to Excel (.xlsx)"}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                height: '32px',
                fontSize: '12px',
                fontWeight: 600,
                padding: '0 12px',
                whiteSpace: 'nowrap',
                background: '#ffffff',
                border: '1px solid #cbd5e1',
                color: '#0f172a',
                borderRadius: '6px',
                cursor: 'pointer',
                boxShadow: '0 1px 2px rgba(0,0,0,0.05)'
              }}
            >
              <Download size={13} color="#0284c7" />
              <span>Download XLSX</span>
            </button>
          </div>
        </div>

        {/* 1. PMG User View Mode Tabs (Unified Own-Site Stock + Designated Sites Summary) */}
        {isPmgUser && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px', flexWrap: 'wrap', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
            <span style={{ fontSize: '11px', fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.4px', marginRight: '4px' }}>
              Table View Mode:
            </span>

            {/* Unified Mode 1: Own Site Stock (combines All Stock & Manually Added Parts) */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setPmgViewMode('site_available')}
              style={{
                padding: '7px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: pmgViewMode !== 'site_summary' ? '1px solid #059669' : '1px solid #cbd5e1',
                background: pmgViewMode !== 'site_summary' ? '#059669' : '#ffffff',
                color: pmgViewMode !== 'site_summary' ? '#ffffff' : '#334155',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: pmgViewMode !== 'site_summary' ? '0 1px 3px rgba(5,150,105,0.3)' : 'none'
              }}
            >
              <Building2 size={13} />
              <span>{activeReceivingSite?.code || 'Designated Site'} Stock</span>
              <span
                style={{
                  background: pmgViewMode !== 'site_summary' ? 'rgba(255,255,255,0.25)' : '#dcfce7',
                  color: pmgViewMode !== 'site_summary' ? '#ffffff' : '#047857',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {pmgCounts.siteStock}
              </span>
            </button>

            {/* Mode 3: Designated Sites Summary (Part Numbers & Quantities Only) */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setPmgViewMode('site_summary')}
              style={{
                padding: '7px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: pmgViewMode === 'site_summary' ? '1px solid #7c3aed' : '1px solid #cbd5e1',
                background: pmgViewMode === 'site_summary' ? '#7c3aed' : '#ffffff',
                color: pmgViewMode === 'site_summary' ? '#ffffff' : '#334155',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: pmgViewMode === 'site_summary' ? '0 1px 3px rgba(124,58,237,0.3)' : 'none'
              }}
            >
              <Shield size={13} />
              <span>Designated Sites Summary (P/N & Qty Only)</span>
              <span
                style={{
                  background: pmgViewMode === 'site_summary' ? 'rgba(255,255,255,0.25)' : '#ede9fe',
                  color: pmgViewMode === 'site_summary' ? '#ffffff' : '#6d28d9',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {pmgCounts.summaryKinds} P/Ns
              </span>
            </button>
          </div>
        )}

        {/* 1b. Central DC Part Assignment Tabs (Superadmin Only) */}
        {!isPmgUser && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', flexWrap: 'wrap', borderBottom: '1px solid #e2e8f0', paddingBottom: '10px' }}>
            <span style={{ fontSize: '11px', fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.4px', marginRight: '4px' }}>
              Inventory Tag:
            </span>

            {/* All Destinations / All Parts Tab */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAssignmentFilter('ALL')}
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: assignmentFilter === 'ALL' ? '1px solid #0f172a' : '1px solid #cbd5e1',
                background: assignmentFilter === 'ALL' ? '#0f172a' : '#ffffff',
                color: assignmentFilter === 'ALL' ? '#ffffff' : '#334155',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: assignmentFilter === 'ALL' ? '0 1px 3px rgba(15,23,42,0.2)' : 'none'
              }}
            >
              <span>All Parts</span>
              <span
                style={{
                  background: assignmentFilter === 'ALL' ? 'rgba(255,255,255,0.25)' : '#e2e8f0',
                  color: assignmentFilter === 'ALL' ? '#ffffff' : '#0f172a',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {assignmentCounts.all}
              </span>
            </button>

            {/* MDC – Forecasting Tab */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAssignmentFilter('MDC - Forecasting')}
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: assignmentFilter === 'MDC - Forecasting' ? '1px solid #0284c7' : '1px solid #cbd5e1',
                background: assignmentFilter === 'MDC - Forecasting' ? '#0284c7' : '#ffffff',
                color: assignmentFilter === 'MDC - Forecasting' ? '#ffffff' : '#0369a1',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: assignmentFilter === 'MDC - Forecasting' ? '0 1px 3px rgba(2,132,199,0.2)' : 'none'
              }}
            >
              <span>MDC – Forecasting</span>
              <span
                style={{
                  background: assignmentFilter === 'MDC - Forecasting' ? 'rgba(255,255,255,0.25)' : '#e0f2fe',
                  color: assignmentFilter === 'MDC - Forecasting' ? '#ffffff' : '#0369a1',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {assignmentCounts.forecasting}
              </span>
            </button>

            {/* DC – CRBR Tab */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAssignmentFilter('DC - CRBR')}
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: assignmentFilter === 'DC - CRBR' ? '1px solid #d97706' : '1px solid #cbd5e1',
                background: assignmentFilter === 'DC - CRBR' ? '#d97706' : '#ffffff',
                color: assignmentFilter === 'DC - CRBR' ? '#ffffff' : '#b45309',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: assignmentFilter === 'DC - CRBR' ? '0 1px 3px rgba(217,119,6,0.2)' : 'none'
              }}
            >
              <span>DC – CRBR</span>
              <span
                style={{
                  background: assignmentFilter === 'DC - CRBR' ? 'rgba(255,255,255,0.25)' : '#fef3c7',
                  color: assignmentFilter === 'DC - CRBR' ? '#ffffff' : '#b45309',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {assignmentCounts.crbr}
              </span>
            </button>

            {/* SVNR Tab */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAssignmentFilter('SVNR - Service Non-Repair')}
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: (assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') ? '1px solid #9333ea' : '1px solid #cbd5e1',
                background: (assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') ? '#9333ea' : '#ffffff',
                color: (assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') ? '#ffffff' : '#7e22ce',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: (assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') ? '0 1px 3px rgba(147,51,234,0.2)' : 'none'
              }}
            >
              <span>SVNR</span>
              <span
                style={{
                  background: (assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') ? 'rgba(255,255,255,0.25)' : '#f3e8ff',
                  color: (assignmentFilter === 'SVNR - Service Non-Repair' || assignmentFilter === 'SVNR') ? '#ffffff' : '#7e22ce',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {assignmentCounts.svnr}
              </span>
            </button>

            {/* Transfer Parts Tab */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAssignmentFilter('Transfer Parts')}
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: assignmentFilter === 'Transfer Parts' ? '1px solid #059669' : '1px solid #cbd5e1',
                background: assignmentFilter === 'Transfer Parts' ? '#059669' : '#ffffff',
                color: assignmentFilter === 'Transfer Parts' ? '#ffffff' : '#047857',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: assignmentFilter === 'Transfer Parts' ? '0 1px 3px rgba(5,150,105,0.2)' : 'none'
              }}
            >
              <span>Transfer Parts</span>
              <span
                style={{
                  background: assignmentFilter === 'Transfer Parts' ? 'rgba(255,255,255,0.25)' : '#ecfdf5',
                  color: assignmentFilter === 'Transfer Parts' ? '#ffffff' : '#047857',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {assignmentCounts.transferParts}
              </span>
            </button>

            {/* CTS - Convert to Stock Tab */}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAssignmentFilter('CTS - Convert to Stock')}
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                fontWeight: 700,
                borderRadius: '6px',
                border: assignmentFilter === 'CTS - Convert to Stock' ? '1px solid #0d9488' : '1px solid #cbd5e1',
                background: assignmentFilter === 'CTS - Convert to Stock' ? '#0d9488' : '#ffffff',
                color: assignmentFilter === 'CTS - Convert to Stock' ? '#ffffff' : '#0f766e',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                boxShadow: assignmentFilter === 'CTS - Convert to Stock' ? '0 1px 3px rgba(13,148,136,0.2)' : 'none'
              }}
            >
              <span>CTS - Convert to Stock</span>
              <span
                style={{
                  background: assignmentFilter === 'CTS - Convert to Stock' ? 'rgba(255,255,255,0.25)' : '#f0fdfa',
                  color: assignmentFilter === 'CTS - Convert to Stock' ? '#ffffff' : '#0f766e',
                  padding: '1px 7px',
                  borderRadius: '10px',
                  fontSize: '11px',
                  fontWeight: 800
                }}
              >
                {assignmentCounts.cts}
              </span>
            </button>

            {/* On Hold (CTS In-Transit) Tab */}
            {(assignmentCounts.onHold > 0 || assignmentFilter === 'ON_HOLD') && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setAssignmentFilter('ON_HOLD')}
                style={{
                  padding: '6px 14px',
                  fontSize: '12px',
                  fontWeight: 700,
                  borderRadius: '6px',
                  border: assignmentFilter === 'ON_HOLD' ? '1px solid #d97706' : '1px solid #fcd34d',
                  background: assignmentFilter === 'ON_HOLD' ? '#d97706' : '#fffbeb',
                  color: assignmentFilter === 'ON_HOLD' ? '#ffffff' : '#b45309',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  cursor: 'pointer',
                  boxShadow: assignmentFilter === 'ON_HOLD' ? '0 1px 3px rgba(217,119,6,0.25)' : 'none'
                }}
              >
                <span>On Hold (In-Transit)</span>
                <span
                  style={{
                    background: assignmentFilter === 'ON_HOLD' ? 'rgba(255,255,255,0.25)' : '#fef3c7',
                    color: assignmentFilter === 'ON_HOLD' ? '#ffffff' : '#b45309',
                    padding: '1px 7px',
                    borderRadius: '10px',
                    fontSize: '11px',
                    fontWeight: 800
                  }}
                >
                  {assignmentCounts.onHold}
                </span>
              </button>
            )}
          </div>
        )}

        {/* CTS In-Transit / On Hold Summary Bar (Clean, uncluttered — site-level controls live on each site card below) */}
        {!isPmgUser && onHoldCtsUnits.length > 0 && (
          <div
            style={{
              background: assignmentFilter === 'ON_HOLD' ? '#fffbeb' : 'linear-gradient(90deg, #fffbeb 0%, #fef3c7 100%)',
              border: '1px solid #f59e0b',
              borderRadius: '8px',
              padding: '10px 14px',
              marginBottom: '12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '1 1 320px' }}>
              <PackageCheck size={18} color="#d97706" style={{ flexShrink: 0 }} />
              <div>
                <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#92400e', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span>
                    {onHoldCtsUnits.length} CTS Unit{onHoldCtsUnits.length === 1 ? '' : 's'} On Hold across {onHoldCtsByOrigin.length} Site{onHoldCtsByOrigin.length === 1 ? '' : 's'}
                  </span>
                  <span
                    style={{
                      background: '#ffffff',
                      color: '#0f766e',
                      border: '1px solid #99f6e4',
                      borderRadius: '4px',
                      padding: '1px 6px',
                      fontSize: '11px',
                      fontWeight: 700
                    }}
                  >
                    Total: ${(calculateDeclaredValuePHP(onHoldCtsUnits, parts) / DECLARED_VALUE_EXCHANGE_RATE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD · PHP {calculateDeclaredValuePHP(onHoldCtsUnits, parts).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
                <div style={{ fontSize: '11px', color: '#78350f', marginTop: '1px' }}>
                  {assignmentFilter === 'ON_HOLD'
                    ? 'Parts are grouped by originating site below. Download each site’s Packing List PDF or confirm receipt once arrived at DC.'
                    : 'These imported CTS parts are held from packable DC stock until physically confirmed at DC.'}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
              {assignmentFilter !== 'ON_HOLD' ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setAssignmentFilter('ON_HOLD')}
                  style={{
                    padding: '6px 12px',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    background: '#d97706',
                    color: '#ffffff',
                    border: '1px solid #b45309',
                    borderRadius: '6px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    cursor: 'pointer'
                  }}
                >
                  <span>View Grouped by Site ({onHoldCtsUnits.length})</span>
                  <ArrowRight size={13} />
                </button>
              ) : onHoldCtsByOrigin.length > 1 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setCtsConfirmModal({
                    title: 'Confirm All CTS Parts Received at DC',
                    subtitle: `Confirm that all ${onHoldCtsUnits.length} On Hold CTS unit(s) across ${onHoldCtsByOrigin.length} sites have arrived at DC without issues and move them to In Stock.`,
                    units: onHoldCtsUnits
                  })}
                  style={{
                    padding: '6px 14px',
                    fontSize: '12px',
                    fontWeight: 700,
                    background: '#047857',
                    borderColor: '#065f46',
                    color: '#ffffff',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <CheckCircle2 size={14} />
                  <span>Confirm All Sites ({onHoldCtsUnits.length})</span>
                </button>
              ) : null}
            </div>
          </div>
        )}

        {/* 2. Origin Site Filter Pills (In-Stock Only) + Sort Control */}
        {!isPmgUser && assignmentFilter !== 'ON_HOLD' && inStockOriginSites.length > 0 && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px', padding: '7px 10px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
            <span style={{ fontSize: '11px', color: '#334155', fontWeight: 700, marginRight: '2px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <Building2 size={12} color="#0284c7" />
              <span>Filter by Site (In-Stock):</span>
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setOriginSiteFilter('ALL')}
              style={{
                padding: '2px 9px',
                fontSize: '11px',
                fontWeight: 700,
                borderRadius: 'var(--radius-full)',
                border: originSiteFilter === 'ALL' ? '1px solid #0284c7' : '1px solid #cbd5e1',
                background: originSiteFilter === 'ALL' ? '#0284c7' : '#ffffff',
                color: originSiteFilter === 'ALL' ? '#ffffff' : '#334155',
                cursor: 'pointer'
              }}
            >
              All Sites ({assignmentScopedUnits.length})
            </button>
            {inStockOriginSites.map(siteOpt => {
              const isSelected = originSiteFilter === siteOpt.code;
              return (
                <button
                  key={siteOpt.code}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setOriginSiteFilter(siteOpt.code)}
                  title={`${siteOpt.name} — ${siteOpt.count} in-stock part${siteOpt.count === 1 ? '' : 's'}`}
                  style={{
                    padding: '2px 9px',
                    fontSize: '11px',
                    fontWeight: 700,
                    borderRadius: 'var(--radius-full)',
                    border: isSelected ? '1px solid #0f766e' : '1px solid #cbd5e1',
                    background: isSelected ? '#0f766e' : '#ffffff',
                    color: isSelected ? '#ffffff' : '#0f766e',
                    cursor: 'pointer'
                  }}
                >
                  {siteOpt.code} ({siteOpt.count})
                </button>
              );
            })}
          </div>
        )}

        {/* 2b. Sub-Category Filter Pills + Sort Order & Active View Value */}
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px', paddingBottom: '4px' }}>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600, marginRight: '2px' }}>Filter Part Type:</span>
            <button
              type="button"
              className={`btn btn-sm ${categoryFilter === 'ALL' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setCategoryFilter('ALL')}
              style={{ padding: '2px 8px', fontSize: '11px', borderRadius: 'var(--radius-full)' }}
            >
              All Types ({(isPmgUser && pmgViewMode === 'site_summary' ? pmgSiteSummaryRows : preCategoryFilteredUnits).length})
            </button>
            {['DISPLAY', 'BATTERY', 'CAMERA', 'BACK_GLASS', 'MID_REAR'].map(code => {
              const sourceForCatCounts = isPmgUser && pmgViewMode === 'site_summary' ? pmgSiteSummaryRows : preCategoryFilteredUnits;
              const countForCat = sourceForCatCounts.filter(u =>
                u.category_code === code || u.category_name?.toUpperCase().includes(code)
              ).length;
              if (countForCat === 0 && categoryFilter !== code) return null;
              const catLabel = code === 'DISPLAY' ? 'Display' : code === 'BATTERY' ? 'Battery' : code === 'CAMERA' ? 'Camera' : code === 'BACK_GLASS' ? 'Back Glass' : 'Logic / Mid';
              return (
                <button
                  key={code}
                  type="button"
                  className={`btn btn-sm ${categoryFilter === code ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setCategoryFilter(code)}
                  style={{ padding: '2px 8px', fontSize: '11px', borderRadius: 'var(--radius-full)' }}
                >
                  {catLabel} ({countForCat})
                </button>
              );
            })}
            {(originSiteFilter !== 'ALL' || categoryFilter !== 'ALL' || tableSearch.trim()) && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setOriginSiteFilter('ALL');
                  setCategoryFilter('ALL');
                  setTableSearch('');
                }}
                style={{
                  padding: '2px 8px',
                  fontSize: '11px',
                  fontWeight: 700,
                  borderRadius: 'var(--radius-full)',
                  background: '#fef2f2',
                  color: '#b91c1c',
                  border: '1px solid #fecaca',
                  cursor: 'pointer'
                }}
              >
                Reset Filters
              </button>
            )}
          </div>

          {!isPmgUser && assignmentFilter !== 'ON_HOLD' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {(assignmentFilter === 'CTS - Convert to Stock' || (displayedUnits.length > 0 && displayedUnits.every(u => isUnitCts(u)))) && (
                <div style={{ display: 'inline-flex', border: '1px solid #cbd5e1', borderRadius: '6px', overflow: 'hidden', background: '#ffffff' }}>
                  <button
                    type="button"
                    onClick={() => setCtsInStockGroupedView(true)}
                    style={{
                      padding: '3px 9px',
                      fontSize: '11px',
                      fontWeight: 700,
                      border: 'none',
                      cursor: 'pointer',
                      background: ctsInStockGroupedView ? '#0f766e' : '#ffffff',
                      color: ctsInStockGroupedView ? '#ffffff' : '#475569'
                    }}
                    title="Combine all parts belonging to each CTS Packing List into one card"
                  >
                    Grouped by PL
                  </button>
                  <button
                    type="button"
                    onClick={() => setCtsInStockGroupedView(false)}
                    style={{
                      padding: '3px 9px',
                      fontSize: '11px',
                      fontWeight: 700,
                      border: 'none',
                      borderLeft: '1px solid #cbd5e1',
                      cursor: 'pointer',
                      background: !ctsInStockGroupedView ? '#0f766e' : '#ffffff',
                      color: !ctsInStockGroupedView ? '#ffffff' : '#475569'
                    }}
                    title="Show flat list of individual parts"
                  >
                    Flat List
                  </button>
                </div>
              )}
              {displayedUnits.length > 0 && (
                <span
                  style={{
                    background: '#f0fdfa',
                    color: '#0f766e',
                    border: '1px solid #99f6e4',
                    borderRadius: '6px',
                    padding: '2px 8px',
                    fontSize: '11px',
                    fontWeight: 700
                  }}
                >
                  In-Stock Value: ${(calculateDeclaredValuePHP(displayedUnits, parts) / DECLARED_VALUE_EXCHANGE_RATE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD · PHP {calculateDeclaredValuePHP(displayedUnits, parts).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              )}
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', color: '#475569', fontWeight: 700 }}>
                <span>Sort:</span>
                <select
                  value={sortMode}
                  onChange={(e) => setSortMode(e.target.value)}
                  className="form-input"
                  style={{ height: '26px', padding: '0 8px', fontSize: '11px', fontWeight: 600, width: 'auto' }}
                >
                  <option value="site_asc">Site (A → Z), Part #</option>
                  <option value="date_desc">Date Received (Newest)</option>
                  <option value="date_asc">Date Received (Oldest / FIFO)</option>
                  <option value="part_asc">Part Number (A → Z)</option>
                </select>
              </label>
            </div>
          )}
        </div>

        {/* 3. Table / Empty State */}
        {availableInStockUnits.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '36px 16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
            <CheckCircle2 size={28} color="#10b981" style={{ margin: '0 auto 6px' }} />
            <h4 style={{ margin: '0 0 2px 0', fontSize: '13.5px', color: '#0f172a', fontWeight: 600 }}>All Scanned Units Processed</h4>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-muted)' }}>
              No parts currently in {isPmgUser ? (activeReceivingSite?.code || 'Branch') : 'DC'} inventory. Scan barcode or upload XLSX/CSV to receive parts.
            </p>
          </div>
        ) : isPmgUser && pmgViewMode === 'site_summary' ? (
          /* PMG Mode 3: Designated Sites Summary Table (Part Numbers & Quantities Only - Zero Serials) */
          pmgSiteSummaryRows.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '28px 16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
              <Search size={22} color="#94a3b8" style={{ margin: '0 auto 4px' }} />
              <p style={{ margin: '0 0 8px 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                No part numbers match "{tableSearch}".
              </p>
            </div>
          ) : (
            <div className="table-container scanin-table-container">
              <table className="data-table scanin-data-table">
                <thead>
                  <tr>
                    <th className="col-nowrap" style={{ width: '38px', textAlign: 'center' }}>#</th>
                    <th className="col-nowrap">Part Number</th>
                    <th className="col-desc">Description / Model</th>
                    <th className="col-nowrap">Category</th>
                    <th className="col-nowrap">Designated Site</th>
                    <th className="col-nowrap" style={{ textAlign: 'center' }}>Your Added Qty</th>
                    <th className="col-nowrap" style={{ textAlign: 'center' }}>Total Available Qty</th>
                    <th className="col-nowrap" style={{ textAlign: 'center' }}>Privacy Status</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedSiteSummaryRows.map((row, idx) => {
                    const rowNumber = (safeStationPage - 1) * stationPageSize + idx + 1;
                    const catBadge = getCategoryBadgeStyle(row.category_code);
                    return (
                      <tr key={`${row.part_number}-${rowNumber}`}>
                        <td className="col-nowrap" style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '11px' }}>
                          {rowNumber}
                        </td>
                        <td className="font-mono col-nowrap" style={{ fontWeight: 700, color: '#0f172a' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                            <span>{row.part_number}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                if (e && e.preventDefault) e.preventDefault();
                                navigator.clipboard.writeText(row.part_number);
                                showToast?.(`Copied ${row.part_number} to clipboard`, 'info');
                              }}
                              style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: '1px' }}
                              title="Copy Part Number"
                            >
                              <Copy size={11} />
                            </button>
                          </div>
                        </td>
                        <td className="col-desc">
                          <div className="desc-title">{row.description}</div>
                          {row.iphone_model && (
                            <div className="desc-model">Model: <strong>{row.iphone_model}</strong></div>
                          )}
                        </td>
                        <td className="col-nowrap">
                          <span className="badge" style={{ ...catBadge, fontSize: '10px', padding: '1px 6px' }}>
                            {row.category_name}
                          </span>
                        </td>
                        <td>
                          <span
                            className="badge"
                            style={{
                              background: '#f0fdf4',
                              color: '#166534',
                              border: '1px solid #bbf7d0',
                              fontWeight: 600,
                              fontSize: '11px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 7px',
                              borderRadius: '4px'
                            }}
                          >
                            <Building2 size={11} color="#16a34a" />
                            <span>{row.site_code} Stock</span>
                          </span>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span
                            className="badge"
                            style={{
                              background: row.my_added_qty > 0 ? '#ecfdf5' : '#f8fafc',
                              color: row.my_added_qty > 0 ? '#047857' : '#94a3b8',
                              border: row.my_added_qty > 0 ? '1px solid #a7f3d0' : '1px solid #e2e8f0',
                              fontWeight: 700,
                              fontSize: '11.5px',
                              padding: '2px 8px'
                            }}
                          >
                            {row.my_added_qty} unit{row.my_added_qty === 1 ? '' : 's'}
                          </span>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span
                            className="badge badge-success"
                            style={{
                              fontSize: '12px',
                              fontWeight: 800,
                              padding: '3px 10px'
                            }}
                          >
                            {row.total_qty} in-stock
                          </span>
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span
                            className="badge"
                            style={{
                              background: '#f8fafc',
                              color: '#475569',
                              border: '1px solid #cbd5e1',
                              fontSize: '10px',
                              padding: '2px 6px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px'
                            }}
                            title="Serial numbers hidden to preserve sensitive serial privacy across sites"
                          >
                            <Lock size={10} />
                            <span>Serials Hidden</span>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : displayedUnits.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '28px 16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
            <Search size={22} color="#94a3b8" style={{ margin: '0 auto 4px' }} />
            <p style={{ margin: '0 0 8px 0', fontSize: '12px', color: 'var(--text-muted)' }}>
              {isPmgUser && pmgViewMode === 'my_added'
                ? `You have not added any active in-stock parts at ${activeReceivingSite?.code || 'this branch'} yet.`
                : assignmentFilter !== 'ALL'
                ? `No available units found under "${assignmentFilter === 'MDC - Forecasting' ? 'MDC – Forecasting' : assignmentFilter === 'DC - CRBR' ? 'DC – CRBR' : assignmentFilter === 'Transfer Parts' ? 'Transfer Parts' : assignmentFilter === 'CTS - Convert to Stock' ? 'CTS - Convert to Stock' : assignmentFilter === 'ON_HOLD' ? 'On Hold (In-Transit)' : 'SVNR'}".`
                : `No available parts match "${tableSearch}".`}
            </p>
            {((!isPmgUser && assignmentFilter !== 'ALL') || categoryFilter !== 'ALL' || tableSearch || (isPmgUser && pmgViewMode !== 'site_available')) && availableInStockUnits.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  if (!isPmgUser) setAssignmentFilter('ALL');
                  if (isPmgUser) setPmgViewMode('site_available');
                  setCategoryFilter('ALL');
                  setTableSearch('');
                }}
                style={{ fontSize: '11px', padding: '3px 10px' }}
              >
                View All {isPmgUser ? `${activeReceivingSite?.code || 'Branch'} Available Stock (${availableInStockUnits.length})` : `Received Parts (${assignmentCounts.all})`}
              </button>
            )}
          </div>
        ) : !isPmgUser && assignmentFilter === 'ON_HOLD' ? (
          /* Organized Site-Grouped View for On Hold CTS Transfers */
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {displayedOnHoldByOrigin.map(({ batchKey, manifestRef, origin, dateLabel, units: siteUnits, declaredValuePhp }) => {
              const importedDateLabel = dateLabel && dateLabel !== '—' ? dateLabel : null;
              return (
                <div
                  key={batchKey}
                  style={{
                    border: '1px solid #cbd5e1',
                    borderLeft: '4px solid #0d9488',
                    borderRadius: '8px',
                    background: '#ffffff',
                    overflow: 'hidden',
                    boxShadow: '0 1px 3px rgba(15, 23, 42, 0.05)'
                  }}
                >
                  {/* Site Group Header */}
                  <div
                    style={{
                      background: 'linear-gradient(90deg, #f8fafc 0%, #f0fdfa 100%)',
                      borderBottom: '1px solid #e2e8f0',
                      padding: '10px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '12px',
                      flexWrap: 'wrap'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                      <div style={{ background: '#ccfbf1', color: '#0f766e', padding: '6px', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Building2 size={16} />
                      </div>
                      <div>
                        <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span>{origin}</span>
                          {manifestRef && (
                            <span
                              className="badge"
                              style={{
                                background: '#f0fdfa',
                                color: '#0f766e',
                                border: '1px solid #99f6e4',
                                fontSize: '10.5px',
                                fontWeight: 800,
                                fontFamily: 'monospace',
                                padding: '1px 7px'
                              }}
                            >
                              {manifestRef}
                            </span>
                          )}
                          <span
                            className="badge"
                            style={{
                              background: '#fef3c7',
                              color: '#b45309',
                              border: '1px solid #f59e0b',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '1px 7px'
                            }}
                          >
                            {siteUnits.length} Unit{siteUnits.length === 1 ? '' : 's'} On Hold
                          </span>
                          <span
                            className="badge"
                            style={{
                              background: '#eff6ff',
                              color: '#1d4ed8',
                              border: '1px solid #bfdbfe',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '1px 7px'
                            }}
                          >
                            ${(declaredValuePhp / DECLARED_VALUE_EXCHANGE_RATE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                          </span>
                          <span
                            className="badge"
                            style={{
                              background: '#ecfdf5',
                              color: '#047857',
                              border: '1px solid #a7f3d0',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '1px 7px'
                            }}
                          >
                            PHP {declaredValuePhp.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        </div>
                        <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                          CTS Stock Transfer to DC (NES){importedDateLabel ? ` · Imported ${importedDateLabel}` : ''}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setCtsModalTargetBatchKey(batchKey);
                          setIsCtsImportModalOpen(true);
                        }}
                        style={{
                          padding: '5px 11px',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          background: '#eff6ff',
                          color: '#1d4ed8',
                          border: '1px solid #93c5fd',
                          borderRadius: '6px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          cursor: 'pointer'
                        }}
                        title={`Upload a revised XLSX to update ONLY this ${origin} (${dateLabel}) shipment`}
                      >
                        <UploadCloud size={13} />
                        <span>Update via XLSX</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => handleDownloadOnHoldCtsPdf(origin, siteUnits, manifestRef)}
                        style={{
                          padding: '5px 11px',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          background: '#ffffff',
                          color: '#0f766e',
                          border: '1px solid #0d9488',
                          borderRadius: '6px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          cursor: 'pointer'
                        }}
                        title={`Download Site-to-DC CTS Packing List PDF for ${origin}`}
                      >
                        <Download size={13} />
                        <span>Packing List PDF</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setCtsConfirmModal({
                          title: `Confirm CTS Parts Received from ${origin}`,
                          subtitle: `Confirm all ${siteUnits.length} On Hold CTS unit(s) from ${origin} have arrived at DC without issues and move them to In Stock.`,
                          units: siteUnits,
                          manifestRef
                        })}
                        style={{
                          padding: '5px 12px',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          background: '#059669',
                          color: '#ffffff',
                          border: '1px solid #047857',
                          borderRadius: '6px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          cursor: 'pointer'
                        }}
                      >
                        <CheckCircle2 size={13} />
                        <span>Confirm Received ({siteUnits.length})</span>
                      </button>
                    </div>
                  </div>

                  {/* Site Parts Table */}
                  <div className="table-container scanin-table-container" style={{ border: 'none', borderRadius: 0 }}>
                    <table className="data-table scanin-data-table">
                      <thead>
                        <tr>
                          <th className="col-nowrap" style={{ width: '36px', textAlign: 'center' }}>#</th>
                          <th className="col-nowrap">Part Number</th>
                          <th className="col-desc">Description / Model &amp; CTS Refs</th>
                          <th className="col-nowrap">Serial Number</th>
                          <th className="col-nowrap">Site Received</th>
                          <th className="col-nowrap">Status</th>
                          <th className="col-nowrap" style={{ textAlign: 'right' }}>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {siteUnits.map((unit, idx) => (
                          <tr key={unit.id || `${unit.serial_number}-${idx}`}>
                            <td className="col-nowrap" style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '11px' }}>
                              {idx + 1}
                            </td>
                            <td className="font-mono col-nowrap" style={{ fontWeight: 700, color: '#0f172a' }}>
                              <div>{unit.part_number}</div>
                              <div style={{ fontSize: '10.5px', fontWeight: 600, color: '#1d4ed8', marginTop: '2px' }}>
                                ${resolveItemStockingPrice(unit, parts).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                              </div>
                            </td>
                            <td className="col-desc">
                              <div className="desc-title">{unit.cts_part_description || unit.description}</div>
                              {(unit.cts_model || unit.iphone_model) && (
                                <div className="desc-model">Model: <strong>{unit.cts_model || unit.iphone_model}</strong></div>
                              )}
                              {(unit.cts_repair_id || unit.cts_co_number || unit.cts_ar_number || unit.cts_stock_type) && (
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px', fontSize: '10.5px' }}>
                                  {unit.cts_repair_id && (
                                    <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                      Repair ID: {unit.cts_repair_id}
                                    </span>
                                  )}
                                  {unit.cts_co_number && (
                                    <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                      CO: {unit.cts_co_number}
                                    </span>
                                  )}
                                  {unit.cts_ar_number && (
                                    <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                      AR: {unit.cts_ar_number}
                                    </span>
                                  )}
                                  {unit.cts_stock_type && (
                                    <span style={{ background: '#ecfeff', color: '#155e75', border: '1px solid #a5f3fc', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                      {unit.cts_stock_type}
                                    </span>
                                  )}
                                </div>
                              )}
                              {(() => {
                                const remarkText = String(unit.cts_remarks || unit.remarks || '').trim();
                                if (!remarkText) return null;
                                return (
                                  <div
                                    style={{
                                      marginTop: '4px',
                                      fontSize: '11px',
                                      color: '#475569',
                                      background: '#fffbeb',
                                      border: '1px solid #fde68a',
                                      borderRadius: '4px',
                                      padding: '2px 7px',
                                      display: 'inline-block',
                                      lineHeight: 1.35
                                    }}
                                  >
                                    <strong style={{ color: '#92400e' }}>Remarks:</strong> {remarkText}
                                  </div>
                                );
                              })()}
                            </td>
                            <td className="font-mono col-nowrap" style={{ fontWeight: 600, color: '#0369a1', letterSpacing: '0.02em' }}>
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                <span>{unit.serial_number}</span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    if (e && e.preventDefault) e.preventDefault();
                                    handleCopySerial(unit.serial_number);
                                  }}
                                  style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: '1px' }}
                                  title="Copy Serial Number"
                                >
                                  <Copy size={11} />
                                </button>
                              </div>
                            </td>
                            <td className="font-mono col-nowrap" style={{ fontSize: '11.5px', color: '#475569' }}>
                              <div>{formatPartDate(unit)}</div>
                              <div style={{ fontFamily: 'inherit', fontSize: '9.5px', fontWeight: 600, color: '#b45309', marginTop: '2px' }}>
                                Site Received
                              </div>
                            </td>
                            <td className="col-nowrap">
                              <span
                                className="badge"
                                style={{
                                  fontSize: '10.5px',
                                  padding: '2px 7px',
                                  background: '#fef3c7',
                                  color: '#b45309',
                                  border: '1px solid #f59e0b',
                                  fontWeight: 700
                                }}
                              >
                                On Hold
                              </span>
                            </td>
                            <td className="col-nowrap" style={{ textAlign: 'right' }}>
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setMovementModalPart(unit)}
                                  style={{
                                    padding: '3px 7px',
                                    fontSize: '11px',
                                    color: '#0284c7',
                                    borderColor: '#bae6fd',
                                    background: '#f0f9ff',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '3px',
                                    borderRadius: '4px'
                                  }}
                                  title="View stock ownership & transfer movement history"
                                >
                                  <History size={11} />
                                  <span>Trail</span>
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setUnitToDelete(unit)}
                                  style={{
                                    padding: '3px 7px',
                                    fontSize: '11px',
                                    color: '#ef4444',
                                    borderColor: '#fca5a5',
                                    background: '#fff',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '3px',
                                    borderRadius: '4px'
                                  }}
                                  title={`Delete part #${unit.part_number} (${unit.serial_number})`}
                                >
                                  <Trash2 size={12} />
                                  <span>Delete</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        ) : !isPmgUser && displayedInStockCtsByPl.length > 0 ? (
          /* Combined Single-PL Cards for In-Stock CTS Parts */
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {displayedInStockCtsByPl.map(({ manifestRef, origin, units: plUnits, declaredValuePhp, latestConfirmedAt }) => {
              const confirmedLabel = latestConfirmedAt
                ? new Date(latestConfirmedAt).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' })
                : null;
              return (
                <div
                  key={manifestRef}
                  style={{
                    border: '1px solid #cbd5e1',
                    borderLeft: '4px solid #059669',
                    borderRadius: '8px',
                    background: '#ffffff',
                    overflow: 'hidden',
                    boxShadow: '0 1px 3px rgba(15, 23, 42, 0.05)'
                  }}
                >
                  {/* Combined PL Header */}
                  <div
                    style={{
                      background: 'linear-gradient(90deg, #f8fafc 0%, #ecfdf5 100%)',
                      borderBottom: '1px solid #e2e8f0',
                      padding: '10px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '12px',
                      flexWrap: 'wrap'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                      <div style={{ background: '#d1fae5', color: '#047857', padding: '6px', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Building2 size={16} />
                      </div>
                      <div>
                        <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span>{origin}</span>
                          <button
                            type="button"
                            onClick={() => {
                              try {
                                navigator.clipboard?.writeText(manifestRef);
                                showToast(`Copied CTS Packing List # ${manifestRef}`, 'info');
                              } catch (e) {}
                            }}
                            title="Click to copy CTS Packing List #"
                            style={{
                              background: '#eef2ff',
                              color: '#3730a3',
                              border: '1px solid #c7d2fe',
                              borderRadius: '6px',
                              fontSize: '11px',
                              fontWeight: 800,
                              fontFamily: 'var(--font-mono, monospace)',
                              padding: '2px 8px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px'
                            }}
                          >
                            <span>PL: {manifestRef}</span>
                            <Copy size={10} />
                          </button>
                          <span
                            className="badge"
                            style={{
                              background: '#dcfce7',
                              color: '#15803d',
                              border: '1px solid #86efac',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '1px 7px'
                            }}
                          >
                            {plUnits.length} Unit{plUnits.length === 1 ? '' : 's'} In Stock
                          </span>
                          <span
                            className="badge"
                            style={{
                              background: '#eff6ff',
                              color: '#1d4ed8',
                              border: '1px solid #bfdbfe',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '1px 7px'
                            }}
                          >
                            ${(declaredValuePhp / DECLARED_VALUE_EXCHANGE_RATE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                          </span>
                          <span
                            className="badge"
                            style={{
                              background: '#ecfdf5',
                              color: '#047857',
                              border: '1px solid #a7f3d0',
                              fontSize: '10.5px',
                              fontWeight: 700,
                              padding: '1px 7px'
                            }}
                          >
                            PHP {declaredValuePhp.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        </div>
                        <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                          Confirmed In-Stock CTS Packing List{confirmedLabel ? ` · DC Confirmed ${confirmedLabel}` : ''} · All {plUnits.length} part{plUnits.length === 1 ? '' : 's'} combined under {manifestRef}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => handleDownloadOnHoldCtsPdf(origin, plUnits, manifestRef)}
                        style={{
                          padding: '5px 11px',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          background: '#ffffff',
                          color: '#0f766e',
                          border: '1px solid #0d9488',
                          borderRadius: '6px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          cursor: 'pointer'
                        }}
                        title={`Download combined CTS Packing List PDF (${manifestRef})`}
                      >
                        <Download size={13} />
                        <span>Packing List PDF</span>
                      </button>
                    </div>
                  </div>

                  {/* Combined Parts Table for this PL */}
                  <div className="table-container scanin-table-container" style={{ border: 'none', borderRadius: 0 }}>
                    <table className="data-table scanin-data-table" style={{ margin: 0 }}>
                      <thead>
                        <tr>
                          <th className="col-nowrap" style={{ width: '36px', textAlign: 'center' }}>#</th>
                          <th className="col-nowrap">Part Number</th>
                          <th className="col-desc">Description / Model &amp; References</th>
                          <th className="col-nowrap">Category</th>
                          <th className="col-nowrap">Serial Number</th>
                          <th className="col-nowrap">Date Received</th>
                          <th className="col-nowrap">Status</th>
                          <th className="col-nowrap" style={{ textAlign: 'right' }}>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plUnits.map((unit, uIdx) => {
                          const catBadge = getCategoryBadgeStyle(unit.category_code);
                          const remarkText = String(unit.cts_remarks || unit.remarks || '').trim();
                          return (
                            <tr key={unit.id || `${manifestRef}-${unit.serial_number}-${uIdx}`}>
                              <td className="col-nowrap" style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '11px' }}>
                                {uIdx + 1}
                              </td>
                              <td className="font-mono col-nowrap" style={{ fontWeight: 700, color: '#0f172a' }}>
                                {unit.part_number}
                              </td>
                              <td className="col-desc">
                                <div className="desc-title">{unit.cts_part_description || unit.description}</div>
                                {(unit.cts_model || unit.iphone_model) && (
                                  <div className="desc-model">Model: <strong>{unit.cts_model || unit.iphone_model}</strong></div>
                                )}
                                {(unit.cts_repair_id || unit.cts_co_number || unit.cts_ar_number || unit.cts_stock_type) && (
                                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px', fontSize: '10.5px' }}>
                                    {unit.cts_repair_id && (
                                      <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                        Repair ID: {unit.cts_repair_id}
                                      </span>
                                    )}
                                    {unit.cts_co_number && (
                                      <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                        CO: {unit.cts_co_number}
                                      </span>
                                    )}
                                    {unit.cts_ar_number && (
                                      <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                        AR: {unit.cts_ar_number}
                                      </span>
                                    )}
                                    {unit.cts_stock_type && (
                                      <span style={{ background: '#ecfeff', color: '#155e75', border: '1px solid #a5f3fc', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                        {unit.cts_stock_type}
                                      </span>
                                    )}
                                  </div>
                                )}
                                {remarkText && (
                                  <div style={{ marginTop: '4px', fontSize: '11px', color: '#475569', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '4px', padding: '2px 6px', display: 'inline-block' }}>
                                    <strong style={{ color: '#92400e' }}>Remarks:</strong> {remarkText}
                                  </div>
                                )}
                              </td>
                              <td className="col-nowrap">
                                <span className="badge" style={{ fontSize: '10px', padding: '2px 6px', ...catBadge }}>
                                  {unit.category_name}
                                </span>
                              </td>
                              <td className="font-mono col-nowrap" style={{ fontWeight: 600, color: '#0369a1', letterSpacing: '0.02em' }}>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <span>{unit.serial_number}</span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      if (e && e.preventDefault) e.preventDefault();
                                      handleCopySerial(unit.serial_number);
                                    }}
                                    style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: '1px' }}
                                    title="Copy Serial Number"
                                  >
                                    <Copy size={11} />
                                  </button>
                                </div>
                              </td>
                              <td className="font-mono col-nowrap" style={{ fontSize: '11.5px', color: '#475569' }}>
                                {formatPartDate(unit)}
                              </td>
                              <td className="col-nowrap">
                                <span className="badge badge-success" style={{ fontSize: '10.5px', padding: '1px 6px' }}>In Stock</span>
                              </td>
                              <td className="col-nowrap" style={{ textAlign: 'right' }}>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => setMovementModalPart(unit)}
                                    style={{
                                      padding: '3px 7px',
                                      fontSize: '11px',
                                      color: '#0284c7',
                                      borderColor: '#bae6fd',
                                      background: '#f0f9ff',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '3px',
                                      borderRadius: '4px'
                                    }}
                                    title="View stock ownership & transfer movement history"
                                  >
                                    <History size={11} />
                                    <span>Trail</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => openEditUnitModal(unit)}
                                    style={{
                                      padding: '3px 7px',
                                      fontSize: '11px',
                                      color: '#4338ca',
                                      borderColor: '#c7d2fe',
                                      background: '#eef2ff',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '3px',
                                      borderRadius: '4px'
                                    }}
                                    title={`Edit part #${unit.part_number} (${unit.serial_number})`}
                                  >
                                    <Edit3 size={11} />
                                    <span>Edit</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => setUnitToDelete(unit)}
                                    style={{
                                      padding: '3px 7px',
                                      fontSize: '11px',
                                      color: '#ef4444',
                                      borderColor: '#fca5a5',
                                      background: '#fff',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '3px',
                                      borderRadius: '4px'
                                    }}
                                    title={`Delete part #${unit.part_number} (${unit.serial_number})`}
                                  >
                                    <Trash2 size={12} />
                                    <span>Delete</span>
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="table-container scanin-table-container">
            <table className="data-table scanin-data-table">
              <thead>
                <tr>
                  <th className="col-nowrap" style={{ width: '36px', textAlign: 'center' }}>#</th>
                  <th className="col-nowrap">Part Number</th>
                  <th className="col-desc">Description / Model</th>
                  <th className="col-nowrap">Category</th>
                  <th className="col-nowrap">Serial Number</th>
                  <th className="col-nowrap" title={isPmgUser ? undefined : 'Click any assignment badge to switch tags'}>
                    {isPmgUser ? 'Receiving Branch' : 'Assignment'}
                  </th>
                  <th className="col-nowrap">Date Received</th>
                  <th className="col-nowrap">Status</th>
                  <th className="col-nowrap" style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {paginatedDisplayedUnits.map((unit, idx) => {
                  const rowNumber = (safeStationPage - 1) * stationPageSize + idx + 1;
                  const catBadge = getCategoryBadgeStyle(unit.category_code);
                  const isCts = isUnitCts(unit);
                  const isTransferParts = isUnitTransferParts(unit);
                  const isSvnr = isUnitSvnr(unit);
                  const isCrbr = isUnitCrbr(unit);
                  const badgeBg = isCts ? '#f0fdfa' : isTransferParts ? '#ecfdf5' : isSvnr ? '#f3e8ff' : isCrbr ? '#fef3c7' : '#e0f2fe';
                  const badgeColor = isCts ? '#0f766e' : isTransferParts ? '#047857' : isSvnr ? '#7e22ce' : isCrbr ? '#92400e' : '#0369a1';
                  const badgeBorder = isCts ? '1px solid #99f6e4' : isTransferParts ? '1px solid #a7f3d0' : isSvnr ? '1px solid #e9d5ff' : isCrbr ? '1px solid #fde68a' : '1px solid #bae6fd';
                  const badgeLabel = isCts ? 'CTS - Convert to Stock' : isTransferParts ? 'Transfer Parts' : isSvnr ? 'SVNR' : isCrbr ? 'DC – CRBR' : 'MDC – Forecasting';
                  const canSeeSerial = canViewUnitSerial(unit);

                  return (
                    <tr key={unit.id || `${unit.serial_number}-${rowNumber}`}>
                      <td className="col-nowrap" style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '11px' }}>
                        {rowNumber}
                      </td>
                      <td className="font-mono col-nowrap" style={{ fontWeight: 700, color: '#0f172a' }}>
                        {unit.part_number}
                      </td>
                      <td className="col-desc">
                        <div className="desc-title">{unit.cts_part_description || unit.description}</div>
                        {(unit.cts_model || unit.iphone_model) && (
                          <div className="desc-model">Model: <strong>{unit.cts_model || unit.iphone_model}</strong></div>
                        )}
                        {(unit.cts_origin_site || unit.cts_repair_id || unit.cts_co_number || unit.cts_ar_number || unit.cts_stock_type || isCts) && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px', fontSize: '10.5px' }}>
                            {(() => {
                              const ctsPlRef = resolveUnitCtsPackingListRef(unit);
                              if (!ctsPlRef) return null;
                              return (
                                <button
                                  type="button"
                                  onClick={() => {
                                    try {
                                      navigator.clipboard?.writeText(ctsPlRef);
                                      showToast(`Copied CTS Packing List # ${ctsPlRef}`, 'info');
                                    } catch (e) {}
                                  }}
                                  title="Click to copy CTS Packing List #"
                                  style={{
                                    background: '#eef2ff',
                                    color: '#3730a3',
                                    border: '1px solid #c7d2fe',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 700,
                                    fontFamily: 'var(--font-mono, monospace)',
                                    fontSize: '10.5px',
                                    cursor: 'pointer'
                                  }}
                                >
                                  PL: {ctsPlRef}
                                </button>
                              );
                            })()}
                            {unit.cts_origin_site && (
                              <span style={{ background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                From: {unit.cts_origin_site}
                              </span>
                            )}
                            {unit.cts_repair_id && (
                              <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                Repair ID: {unit.cts_repair_id}
                              </span>
                            )}
                            {unit.cts_co_number && (
                              <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                CO: {unit.cts_co_number}
                              </span>
                            )}
                            {unit.cts_ar_number && (
                              <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                AR: {unit.cts_ar_number}
                              </span>
                            )}
                            {unit.cts_stock_type && (
                              <span style={{ background: '#ecfeff', color: '#155e75', border: '1px solid #a5f3fc', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                {unit.cts_stock_type}
                              </span>
                            )}
                          </div>
                        )}
                        {(() => {
                          const remarkText = String(unit.cts_remarks || unit.remarks || '').trim();
                          if (!remarkText) return null;
                          return (
                            <div
                              style={{
                                marginTop: '4px',
                                fontSize: '11px',
                                color: '#475569',
                                background: '#fffbeb',
                                border: '1px solid #fde68a',
                                borderRadius: '4px',
                                padding: '2px 7px',
                                display: 'inline-block',
                                lineHeight: 1.35
                              }}
                            >
                              <strong style={{ color: '#92400e' }}>Remarks:</strong> {remarkText}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="col-nowrap">
                        <span className="badge" style={{ ...catBadge, fontSize: '10px', padding: '1px 6px' }}>
                          {unit.category_name}
                        </span>
                      </td>
                      <td className="font-mono col-nowrap" style={{ fontWeight: 600, color: '#0369a1', letterSpacing: '0.02em' }}>
                        {isPmgUser && !canSeeSerial ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                            <span style={{ color: '#94a3b8', letterSpacing: '0.08em', fontSize: '11.5px' }}>
                              ••••••••••••••••
                            </span>
                            <span
                              className="badge"
                              style={{
                                background: '#fef2f2',
                                color: '#b91c1c',
                                border: '1px solid #fecaca',
                                fontSize: '10px',
                                padding: '1px 5px',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '3px'
                              }}
                              title="Protected: Serial numbers for external sites are restricted."
                            >
                              <Lock size={10} />
                              <span>Protected</span>
                            </span>
                          </div>
                        ) : (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <span>{unit.serial_number}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                if (e && e.preventDefault) e.preventDefault();
                                handleCopySerial(unit.serial_number);
                              }}
                              style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: '1px' }}
                              title="Copy Serial Number"
                            >
                              <Copy size={11} />
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="col-nowrap">
                        {isPmgUser ? (
                          <span
                            className="badge"
                            style={{
                              background: '#f0fdf4',
                              color: '#166534',
                              border: '1px solid #bbf7d0',
                              fontWeight: 600,
                              fontSize: '11.5px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '3px 8px',
                              borderRadius: '4px'
                            }}
                          >
                            <Building2 size={11} color="#16a34a" />
                            <span>{unit.site_code || activeReceivingSite.code} Stock</span>
                          </span>
                        ) : (unit.status === 'on_hold' || isCts) ? (
                          <span
                            className="badge"
                            style={{
                              background: badgeBg,
                              color: badgeColor,
                              border: badgeBorder,
                              fontWeight: 700,
                              fontSize: '11px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              cursor: 'default',
                              padding: '3px 8px',
                              borderRadius: '4px'
                            }}
                            title="Locked: CTS stock assignment cannot be changed"
                          >
                            <Layers size={11} />
                            <span>{badgeLabel}</span>
                            <Lock size={10} style={{ opacity: 0.65, marginLeft: '2px' }} />
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={async () => {
                              let newDest = 'MDC - Forecasting';
                              if (isTransferParts) {
                                newDest = 'MDC - Forecasting';
                              } else if (isSvnr) {
                                newDest = 'Transfer Parts';
                              } else if (isCrbr) {
                                newDest = 'SVNR - Service Non-Repair';
                              } else {
                                newDest = 'DC - CRBR';
                              }
                              setSessionScans(prev => (prev || []).map(u => String(u.serial_number || '').toUpperCase() === String(unit.serial_number || '').toUpperCase() ? { ...u, intake_assignment: newDest, notes: newDest, updated_at: new Date().toISOString() } : u));
                              if (updateUnitAssignment) {
                                await updateUnitAssignment(unit.serial_number, newDest);
                              }
                            }}
                            className="badge"
                            style={{
                              background: badgeBg,
                              color: badgeColor,
                              border: badgeBorder,
                              fontWeight: 700,
                              fontSize: '11px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              cursor: 'pointer',
                              padding: '3px 8px',
                              borderRadius: '4px',
                              transition: 'all 0.15s'
                            }}
                            title={`Click to switch assignment (${badgeLabel})`}
                          >
                            {isTransferParts ? <ArrowLeftRight size={11} color="#047857" /> : isSvnr ? <Layers size={11} color="#7e22ce" /> : isCrbr ? <Tag size={11} /> : <Layers size={11} />}
                            <span>{badgeLabel}</span>
                            <ArrowLeftRight size={10} style={{ opacity: 0.6, marginLeft: '2px' }} />
                          </button>
                        )}
                      </td>
                      <td className="font-mono col-nowrap" style={{ fontSize: '11.5px', color: '#475569' }}>
                        <div>{formatPartDate(unit)}</div>
                        {unit.status === 'on_hold' && (
                          <div
                            style={{
                              fontFamily: 'inherit',
                              fontSize: '9.5px',
                              fontWeight: 600,
                              color: '#b45309',
                              marginTop: '2px',
                              whiteSpace: 'nowrap'
                            }}
                            title={`Date received at origin site (${unit.cts_origin_site || 'Branch'}) — still On Hold, not yet received at DC`}
                          >
                            Site Received
                          </div>
                        )}
                      </td>
                      <td className="col-nowrap">
                        {unit.status === 'on_hold' ? (
                          <span
                            className="badge"
                            style={{
                              fontSize: '10.5px',
                              padding: '2px 7px',
                              background: '#fef3c7',
                              color: '#b45309',
                              border: '1px solid #f59e0b',
                              fontWeight: 700
                            }}
                            title="CTS part is On Hold while in transit from origin site to DC"
                          >
                            On Hold
                          </span>
                        ) : (
                          <span className="badge badge-success" style={{ fontSize: '10.5px', padding: '1px 6px' }}>In Stock</span>
                        )}
                      </td>
                      <td className="col-nowrap" style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setMovementModalPart(unit)}
                            style={{
                              padding: '3px 7px',
                              fontSize: '11px',
                              color: '#0284c7',
                              borderColor: '#bae6fd',
                              background: '#f0f9ff',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              borderRadius: '4px'
                            }}
                            title="View stock ownership & transfer movement history (DC → POD → DC)"
                          >
                            <History size={11} />
                            <span>Trail</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openEditUnitModal(unit)}
                            style={{
                              padding: '3px 7px',
                              fontSize: '11px',
                              color: '#4338ca',
                              borderColor: '#c7d2fe',
                              background: '#eef2ff',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              borderRadius: '4px'
                            }}
                            title={`Edit part #${unit.part_number} (${unit.serial_number}) — all changes are recorded in Audit Trail`}
                          >
                            <Edit3 size={11} />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setUnitToDelete(unit)}
                            style={{
                              padding: '3px 7px',
                              fontSize: '11px',
                              color: '#ef4444',
                              borderColor: '#fca5a5',
                              background: '#fff',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              borderRadius: '4px'
                            }}
                            title={`Delete part #${unit.part_number} (${unit.serial_number}) — permanently logged in Audit Trail`}
                          >
                            <Trash2 size={12} />
                            <span>Delete</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Controls for Receive Station Table (Default: 50 items/page) */}
        {activeStationTotal > 0 && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '10px',
              marginTop: '12px',
              paddingTop: '10px',
              borderTop: '1px solid #e2e8f0',
              fontSize: '12px',
              color: '#475569'
            }}
          >
            <div>
              Showing <strong style={{ color: '#0f172a' }}>{(safeStationPage - 1) * stationPageSize + 1}</strong>–
              <strong style={{ color: '#0f172a' }}>{Math.min(safeStationPage * stationPageSize, activeStationTotal)}</strong> of{' '}
              <strong style={{ color: '#0f172a' }}>{activeStationTotal.toLocaleString()}</strong> items
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px', color: '#64748b' }}>
                <span>Per page:</span>
                <select
                  className="form-select"
                  value={stationPageSize}
                  onChange={(e) => setStationPageSize(Number(e.target.value))}
                  style={{ height: '28px', padding: '0 8px', fontSize: '11.5px', width: 'auto' }}
                >
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                  <option value={200}>200</option>
                </select>
              </label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={safeStationPage <= 1}
                onClick={() => setStationPage(p => Math.max(1, p - 1))}
                style={{ padding: '4px 10px', fontSize: '11.5px' }}
              >
                Previous
              </button>
              <span style={{ fontWeight: 600, color: '#0f172a', fontSize: '12px' }}>
                Page {safeStationPage} of {totalStationPages}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={safeStationPage >= totalStationPages}
                onClick={() => setStationPage(p => Math.min(totalStationPages, p + 1))}
                style={{ padding: '4px 10px', fontSize: '11.5px' }}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* --- XLSX / CSV Import Modal Dialog --- */}
      {isImportModalOpen && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setIsImportModalOpen(false); }}>
          <div className="modal-content">
            {/* Modal Header */}
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: 'rgba(56, 189, 248, 0.15)', padding: '8px', borderRadius: '8px' }}>
                  <FileSpreadsheet size={22} color="#38bdf8" />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '17px', margin: 0 }}>Import Parts (XLSX / CSV)</h3>
                  <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                    Bulk receive parts with serial numbers, destination assignment, and persistent database save
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsImportModalOpen(false)}
                style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="modal-body">
              {/* Template Download & Options Row */}
              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '12px',
                padding: '12px 16px',
                background: '#f8fafc',
                borderRadius: 'var(--radius-md)',
                marginBottom: '16px',
                border: '1px solid #e2e8f0'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Download size={16} color="var(--primary)" />
                  <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--text-main)' }}>Need a formatted template?</span>
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>

                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleDownloadTemplate('xlsx')}
                    style={{ background: '#fff', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}
                  >
                    <FileSpreadsheet size={13} color="#16a34a" />
                    <span>Download Excel (.xlsx)</span>
                  </button>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleDownloadTemplate('csv')}
                    style={{ background: '#fff', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}
                  >
                    <FileText size={13} color="#0284c7" />
                    <span>Download CSV (.csv)</span>
                  </button>
                </div>
              </div>

              {/* Target Destination & Linked PO (DC Only) */}
              {!isPmgUser ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '16px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '6px', color: 'var(--text-main)' }}>
                      Linked Purchase Order:
                    </label>
                    <select
                      className="form-select"
                      style={{ width: '100%' }}
                      value={modalPoId}
                      onChange={(e) => setModalPoId(e.target.value)}
                    >
                      <option value="">-- No PO (Direct Dispatch) --</option>
                      {purchaseOrders.map(po => (
                        <option key={po.id} value={po.id}>
                          {po.po_number} ({po.status})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '6px', color: 'var(--text-main)' }}>
                      Intake Assignment / Destination:
                    </label>
                    <select
                      className="form-select"
                      style={{ width: '100%' }}
                      value={modalAssignment}
                      onChange={(e) => setModalAssignment(e.target.value)}
                    >
                      <option value="MDC - Forecasting">MDC - Forecasting (Stock Allocation)</option>
                      <option value="DC - CRBR">DC - CRBR (Customer Return & Buffer)</option>
                      <option value="SVNR - Service Non-Repair">SVNR - Service Non-Repair</option>
                      <option value="Transfer Parts">Transfer Parts</option>
                      <option value="CTS - Convert to Stock">CTS - Convert to Stock</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div style={{
                  padding: '10px 14px',
                  background: '#f0fdf4',
                  border: '1px solid #bbf7d0',
                  borderRadius: 'var(--radius-md)',
                  marginBottom: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontSize: '12.5px',
                  color: '#15803d'
                }}>
                  <Building2 size={16} color="#16a34a" />
                  <span>
                    Receiving directly into Branch Stock: <strong style={{ color: '#166534' }}>{activeReceivingSite.name} ({activeReceivingSite.code})</strong>
                  </span>
                </div>
              )}

              {/* Dropzone Area */}
              {!parsedBatch ? (
                <div
                  className={`dropzone ${isDragging ? 'active' : ''}`}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  style={{ minHeight: '180px' }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx, .xls, .csv"
                    style={{ display: 'none' }}
                    onChange={(e) => handleFileSelect(e.target.files?.[0])}
                  />
                  <div style={{ background: 'var(--primary-light)', padding: '14px', borderRadius: '50%', marginBottom: '12px' }}>
                    <UploadCloud size={32} color="var(--primary)" />
                  </div>
                  <h4 style={{ fontSize: '15px', fontWeight: 600, marginBottom: '4px' }}>
                    {isParsing ? 'Processing and validating intake file...' : isDragging ? 'Drop your file here' : 'Click to browse or drag & drop file'}
                  </h4>
                  <p style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                    Supports Microsoft Excel (<strong>.xlsx, .xls</strong>) and <strong>.csv</strong> files
                  </p>
                  <span style={{ fontSize: '11.5px', color: 'var(--text-subtle)', marginTop: '8px' }}>
                    Columns detected: Part Number, Serial Number, Description, PO Number, Box Number
                  </span>
                </div>
              ) : (
                /* Parsed Batch Results & Preview */
                <div>
                  {/* File Info Bar */}
                  <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    background: '#f1f5f9',
                    padding: '10px 14px',
                    borderRadius: 'var(--radius-md)',
                    marginBottom: '16px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <FileSpreadsheet size={18} color="var(--primary)" />
                      <strong style={{ fontSize: '13px' }}>{parsedBatch.fileName}</strong>
                      <span className="badge" style={{
                        background: modalAssignment === 'DC - CRBR' ? '#fef3c7' : '#e0f2fe',
                        color: modalAssignment === 'DC - CRBR' ? '#92400e' : '#0369a1'
                      }}>
                        {modalAssignment}
                      </span>
                    </div>
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => { setParsedBatch(null); }}
                      style={{ fontSize: '12px', background: '#fff' }}
                    >
                      <RefreshCw size={12} style={{ display: 'inline', marginRight: '4px' }} />
                      Choose Different File
                    </button>
                  </div>

                  {/* Sheet Selector (for multi-sheet workbooks) */}
                  {parsedBatch.isMultiBranchInventory && parsedBatch.availableSheets?.length > 1 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 12px', background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '8px', marginBottom: '14px' }}>
                      <label style={{ fontSize: '12px', fontWeight: 700, color: '#334155', minWidth: '85px', margin: 0 }}>
                        Active Sheet:
                      </label>
                      <select
                        className="form-select form-select-sm"
                        value={parsedBatch.activeSheet}
                        onChange={(e) => handleSheetChange(e.target.value)}
                        style={{ fontSize: '12px', fontWeight: 600, flex: 1, padding: '4px 8px' }}
                      >
                        <option value="ALL_SHEETS">
                          ★ All 27 Retail Branch Sheets (Update All 26 Sites — Consolidated)
                        </option>
                        {parsedBatch.availableSheets.filter(s => s !== 'ALL_SHEETS').map(sName => (
                          <option key={sName} value={sName}>
                            Branch Sheet: {sName}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* Summary Metric Cards */}
                  {parsedBatch.isMultiBranchInventory ? (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: '10px', marginBottom: '16px' }}>
                      <div className="import-stat-card">
                        <span className="import-stat-label">Total Rows</span>
                        <span className="import-stat-value">{parsedBatch.summary.total}</span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: '#bfdbfe', background: '#eff6ff' }}>
                        <span className="import-stat-label" style={{ color: '#1d4ed8' }}>Stock on Hand</span>
                        <span className="import-stat-value" style={{ color: '#1d4ed8' }}>{parsedBatch.summary.inStock || 0}</span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: '#fde68a', background: '#fffbeb' }}>
                        <span className="import-stat-label" style={{ color: '#b45309' }}>Used in Repair</span>
                        <span className="import-stat-value" style={{ color: '#b45309' }}>{parsedBatch.summary.used || 0}</span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: '#e9d5ff', background: '#faf5ff' }}>
                        <span className="import-stat-label" style={{ color: '#7c3aed' }}>For Outtake</span>
                        <span className="import-stat-value" style={{ color: '#7c3aed' }}>{parsedBatch.summary.outtake || 0}</span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: '#a5f3fc', background: '#ecfeff' }}>
                        <span className="import-stat-label" style={{ color: '#0891b2' }}>Transferred</span>
                        <span className="import-stat-value" style={{ color: '#0891b2' }}>{parsedBatch.summary.transferred || 0}</span>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '12px', marginBottom: '16px' }}>
                      <div className="import-stat-card">
                        <span className="import-stat-label">Total Rows</span>
                        <span className="import-stat-value">{parsedBatch.summary.total}</span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: '#bbf7d0', background: '#f0fdf4' }}>
                        <span className="import-stat-label" style={{ color: '#16a34a' }}>Ready to Receive</span>
                        <span className="import-stat-value" style={{ color: '#16a34a' }}>{parsedBatch.summary.valid}</span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: (parsedBatch.summary.existingInStock || 0) > 0 ? '#bae6fd' : '#e2e8f0', background: (parsedBatch.summary.existingInStock || 0) > 0 ? '#f0f9ff' : 'transparent' }}>
                        <span className="import-stat-label" style={{ color: (parsedBatch.summary.existingInStock || 0) > 0 ? '#0284c7' : 'var(--text-muted)' }}>
                          Already in Stock
                        </span>
                        <span className="import-stat-value" style={{ color: (parsedBatch.summary.existingInStock || 0) > 0 ? '#0284c7' : 'var(--text-muted)' }}>
                          {parsedBatch.summary.existingInStock || 0}
                        </span>
                      </div>
                      <div className="import-stat-card" style={{ borderColor: parsedBatch.summary.duplicates > 0 ? '#fecaca' : '#e2e8f0' }}>
                        <span className="import-stat-label" style={{ color: parsedBatch.summary.duplicates > 0 ? '#dc2626' : 'var(--text-muted)' }}>
                          Duplicates in File
                        </span>
                        <span className="import-stat-value" style={{ color: parsedBatch.summary.duplicates > 0 ? '#dc2626' : 'var(--text-muted)' }}>
                          {parsedBatch.summary.duplicates}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Filter Tabs */}
                  <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${importFilter === 'ALL' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setImportFilter('ALL')}
                      style={{ fontSize: '12px' }}
                    >
                      All Items ({parsedBatch.items.length})
                    </button>
                    {parsedBatch.isMultiBranchInventory ? (
                      <>
                        <button
                          type="button"
                          className={`btn btn-sm ${importFilter === 'IN_STOCK' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setImportFilter('IN_STOCK')}
                          style={{ fontSize: '12px' }}
                        >
                          Stock on Hand ({parsedBatch.summary.inStock || 0})
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm ${importFilter === 'USED' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setImportFilter('USED')}
                          style={{ fontSize: '12px' }}
                        >
                          Used ({parsedBatch.summary.used || 0})
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm ${importFilter === 'OUTTAKE' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setImportFilter('OUTTAKE')}
                          style={{ fontSize: '12px' }}
                        >
                          Outtake ({parsedBatch.summary.outtake || 0})
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm ${importFilter === 'TRANSFERRED' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setImportFilter('TRANSFERRED')}
                          style={{ fontSize: '12px' }}
                        >
                          Transferred ({parsedBatch.summary.transferred || 0})
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`btn btn-sm ${importFilter === 'VALID' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setImportFilter('VALID')}
                        style={{ fontSize: '12px' }}
                      >
                        Valid ({parsedBatch.summary.valid})
                      </button>
                    )}
                    {parsedBatch.summary.duplicates > 0 && (
                      <button
                        type="button"
                        className={`btn btn-sm ${importFilter === 'DUPLICATE' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setImportFilter('DUPLICATE')}
                        style={{ fontSize: '12px' }}
                      >
                        Duplicates ({parsedBatch.summary.duplicates})
                      </button>
                    )}
                  </div>

                  {/* Preview Table */}
                  <div className="table-container" style={{ maxHeight: '280px', overflowY: 'auto' }}>
                    <table className="data-table" style={{ fontSize: '12px' }}>
                      <thead>
                        <tr>
                          <th>Row</th>
                          <th>Part Number</th>
                          <th>Description</th>
                          <th>Serial Number</th>
                          <th>{parsedBatch.isMultiBranchInventory ? 'Lifecycle Category' : (isPmgUser ? 'Receiving Site' : 'Destination')}</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredPreviewItems.map((item, idx) => (
                          <tr key={item.id || idx}>
                            <td>{item.rowNumber}</td>
                            <td className="font-mono"><strong>{item.partNumber}</strong></td>
                            <td>{item.description}</td>
                            <td className="font-mono">{item.serialNumber}</td>
                            <td>
                              {parsedBatch.isMultiBranchInventory ? (
                                <span className="badge" style={{
                                  background: item.lifecycle_status === 'used' ? '#fffbeb' : item.lifecycle_status === 'outtake' ? '#faf5ff' : item.lifecycle_status === 'transferred' ? '#ecfeff' : '#eff6ff',
                                  color: item.lifecycle_status === 'used' ? '#b45309' : item.lifecycle_status === 'outtake' ? '#7c3aed' : item.lifecycle_status === 'transferred' ? '#0891b2' : '#1d4ed8',
                                  border: '1px solid currentColor',
                                  fontWeight: 700,
                                  fontSize: '11px'
                                }}>
                                  {item.lifecycle_status === 'used' ? 'Used in Repair' : item.lifecycle_status === 'outtake' ? 'For Outtake' : item.lifecycle_status === 'transferred' ? 'Transferred' : 'Stock on Hand'}
                                </span>
                              ) : (
                                <span className="badge" style={{
                                  background: isPmgUser ? '#f0fdf4' : (modalAssignment === 'DC - CRBR' ? '#fef3c7' : '#e0f2fe'),
                                  color: isPmgUser ? '#166534' : (modalAssignment === 'DC - CRBR' ? '#92400e' : '#0369a1'),
                                  border: isPmgUser ? '1px solid #bbf7d0' : undefined,
                                  fontSize: '11px'
                                }}>
                                  {isPmgUser ? activeReceivingSite.code : modalAssignment}
                                </span>
                              )}
                            </td>
                            <td>
                              <span className={`badge ${
                                item.status === 'VALID' ? 'badge-success' :
                                item.status === 'NEW_PART' ? 'badge-info' :
                                item.status === 'EXISTING_INVENTORY' ? 'badge-warning' : 'badge-danger'
                              }`}>
                                {item.statusMessage}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Optional Pre-Import Clear Checkbox */}
              {parsedBatch && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', margin: '14px 0 6px', padding: '10px 14px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', fontSize: '12px', color: '#92400e', fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={clearBeforeBatchImport}
                    onChange={(e) => setClearBeforeBatchImport(e.target.checked)}
                    style={{ width: '16px', height: '16px', accentColor: '#d97706' }}
                  />
                  <span>Clear existing old parts for {activeReceivingSite.name} before importing (recommended for clean replacement)</span>
                </label>
              )}
            </div>

            {/* Modal Footer */}
            <div className="modal-footer">
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setParsedBatch(null);
                  setIsImportModalOpen(false);
                }}
              >
                Cancel
              </button>
              {parsedBatch && (
                <button
                  className="btn btn-primary"
                  onClick={handleConfirmBatchImport}
                  disabled={parsedBatch.summary.valid === 0}
                  style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <CheckCircle2 size={16} />
                  <span>Receive & Save {parsedBatch.summary.valid} Parts {isPmgUser ? `(${activeReceivingSite.code})` : `(${modalAssignment})`}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Clear Site Parts Modal (Superadmin Only) */}
      {isSuperadmin && isClearSiteModalOpen && (
        <div className="modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.65)', backdropFilter: 'blur(3px)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
          <div className="modal-dialog" style={{ background: '#ffffff', borderRadius: '12px', maxWidth: '500px', width: '100%', boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.2)', border: '1px solid #fecaca', overflow: 'hidden' }}>
            <div style={{ padding: '16px 20px', background: '#fef2f2', borderBottom: '1px solid #fecaca', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <div style={{ padding: '6px', background: '#fee2e2', borderRadius: '8px', color: '#dc2626' }}>
                  <Trash2 size={18} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#991b1b' }}>
                    Clear Site Parts — {activeReceivingSite.name}
                  </h3>
                  <div style={{ fontSize: '11px', color: '#b91c1c' }}>
                    Branch Code: {activeReceivingSite.code}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsClearSiteModalOpen(false)}
                disabled={isClearingSiteParts}
                style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8' }}
              >
                <X size={18} />
              </button>
            </div>

            <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ fontSize: '12.5px', color: '#334155', lineHeight: 1.5 }}>
                Select the scope of parts to clear prior to importing inventory records:
              </div>

              {/* Scope Selector */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '10px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: clearSiteScope === 'CURRENT' ? '2px solid #dc2626' : '1px solid #e2e8f0',
                    background: clearSiteScope === 'CURRENT' ? '#fff1f2' : '#f8fafc',
                    cursor: 'pointer'
                  }}
                >
                  <input
                    type="radio"
                    name="clearSiteScopeRadio"
                    value="CURRENT"
                    checked={clearSiteScope === 'CURRENT'}
                    onChange={() => setClearSiteScope('CURRENT')}
                    style={{ marginTop: '3px', accentColor: '#dc2626' }}
                  />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 800, fontSize: '13px', color: '#0f172a' }}>
                      Clear Current Site: {activeReceivingSite.name} ({activeReceivingSite.code})
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      Removes old parts from {activeReceivingSite.code} only.
                    </div>
                  </div>
                </label>

                {(!isPmgUser || currentUser?.role === 'SUPERADMIN' || currentUser?.role === 'superadmin') && (
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '10px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      border: clearSiteScope === 'ALL' ? '2px solid #dc2626' : '1px solid #e2e8f0',
                      background: clearSiteScope === 'ALL' ? '#fff1f2' : '#f8fafc',
                      cursor: 'pointer'
                    }}
                  >
                    <input
                      type="radio"
                      name="clearSiteScopeRadio"
                      value="ALL"
                      checked={clearSiteScope === 'ALL'}
                      onChange={() => setClearSiteScope('ALL')}
                      style={{ marginTop: '3px', accentColor: '#dc2626' }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontWeight: 800, fontSize: '13px', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>Clear ALL Retail Branches (26 Sites)</span>
                        <span className="badge" style={{ background: '#fef2f2', color: '#dc2626', border: '1px solid #fca5a5', fontSize: '10px' }}>
                          Network-wide
                        </span>
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                        Purges all retail branches. Central DC inventory is strictly preserved.
                      </div>
                    </div>
                  </label>
                )}

                {(currentUser?.role === 'SUPERADMIN' || currentUser?.role === 'superadmin') && (
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '10px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      border: clearSiteScope === 'SYSTEM' ? '2px solid #991b1b' : '1px solid #e2e8f0',
                      background: clearSiteScope === 'SYSTEM' ? '#fef2f2' : '#f8fafc',
                      cursor: 'pointer'
                    }}
                  >
                    <input
                      type="radio"
                      name="clearSiteScopeRadio"
                      value="SYSTEM"
                      checked={clearSiteScope === 'SYSTEM'}
                      onChange={() => setClearSiteScope('SYSTEM')}
                      style={{ marginTop: '3px', accentColor: '#991b1b' }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontWeight: 800, fontSize: '13px', color: '#991b1b', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>Clear ENTIRE System (Central DC + All 26 Branches)</span>
                        <span className="badge" style={{ background: '#991b1b', color: '#fff', fontSize: '10px' }}>
                          Superadmin Full Reset
                        </span>
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                        100% clean factory reset across all sites and DC before master workbook import.
                      </div>
                    </div>
                  </label>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 12px', background: '#fef3c7', border: '1px solid #fde68a', borderRadius: '8px', fontSize: '11.5px', color: '#92400e' }}>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-start' }}>
                  <AlertTriangle size={16} color="#d97706" style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>Cleared parts will be removed from local storage and the database. You can import your updated spreadsheet immediately after.</span>
                </div>
                <div style={{ borderTop: '1px dashed #fcd34d', paddingTop: '6px', fontSize: '11px', color: '#78350f', fontWeight: 600 }}>
                  ✓ <strong>Shipment Records Protected:</strong> All DC shipments, packing lists, dispatches, and delivery logs are 100% preserved. The clear feature applies strictly to site inventory parts.
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '4px', paddingTop: '12px', borderTop: '1px solid #f1f5f9' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={isClearingSiteParts}
                  onClick={() => setIsClearSiteModalOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{
                    background: '#dc2626',
                    borderColor: '#dc2626',
                    color: '#ffffff',
                    fontWeight: 800,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '6px 16px'
                  }}
                  disabled={isClearingSiteParts}
                  onClick={handleConfirmClearActiveSite}
                >
                  {isClearingSiteParts ? (
                    <>
                      <RefreshCw size={13} className="spin" />
                      <span>Clearing Site Parts...</span>
                    </>
                  ) : (
                    <>
                      <Trash2 size={13} />
                      <span>Confirm Clear {activeReceivingSite.code} Parts</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Save Intake Record Modal */}
      <SaveIntakeRecordModal
        isOpen={isSaveIntakeModalOpen}
        onClose={() => setIsSaveIntakeModalOpen(false)}
        initialUnits={availableInStockUnits}
        onSaved={(newRec) => {
          setSessionScans([]);
          try { localStorage.removeItem('mdc_recent_scans'); } catch (e) {}
          setScanResult({
            type: 'success',
            message: `[PARTS SAVED HISTORY RECORD CREATED] Successfully created record ${newRec.id} with ${newRec.total_units} units!`
          });
          setActiveReceiveTab('records');
        }}
      />

      {/* Delete Single Unit Confirmation Dialog */}
      {unitToDelete && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isDeletingUnit) setUnitToDelete(null);
          }}
        >
          <div className="modal-content" style={{ maxWidth: '450px' }}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AlertCircle size={20} color="#ef4444" />
                <h3 style={{ color: '#fff', fontSize: '17px', margin: 0 }}>Delete Unit from DC Stock?</h3>
              </div>
              <button
                onClick={() => { if (!isDeletingUnit) setUnitToDelete(null); }}
                disabled={isDeletingUnit}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#94a3b8',
                  cursor: isDeletingUnit ? 'not-allowed' : 'pointer',
                  opacity: isDeletingUnit ? 0.5 : 1
                }}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: '13.5px', color: 'var(--text-main)', margin: '0 0 10px 0' }}>
                Are you sure you want to delete unit <strong>#{unitToDelete.part_number}</strong> with Serial <strong>{unitToDelete.serial_number}</strong>?
              </p>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', margin: '0 0 12px 0' }}>
                This will remove the item from active DC In-Stock inventory and delete its registration in the central database.
              </p>
              <div>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--text-main)', marginBottom: '5px' }}>
                  Reason for Deletion:
                </label>
                <select
                  className="form-select"
                  value={deletionReason}
                  onChange={(e) => setDeletionReason(e.target.value)}
                  disabled={isDeletingUnit}
                  style={{ width: '100%', fontSize: '12.5px', marginBottom: '8px' }}
                >
                  <option value="Wrong Serial Scanned">Wrong Serial Scanned</option>
                  <option value="Defective / Damaged Part">Defective / Damaged Part</option>
                  <option value="Barcode Mismatch">Barcode Mismatch</option>
                  <option value="Incorrect Part Number">Incorrect Part Number</option>
                  <option value="Test Intake Voided">Test Intake Voided</option>
                  <option value="OTHER">Other Reason (Specify)</option>
                </select>
                {deletionReason === 'OTHER' && (
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Enter reason for deletion..."
                    value={customDeletionReason}
                    onChange={(e) => setCustomDeletionReason(e.target.value)}
                    disabled={isDeletingUnit}
                    style={{ width: '100%', fontSize: '12px' }}
                    autoFocus
                  />
                )}
              </div>
              {isDeletingUnit && (
                <div
                  role="status"
                  aria-live="polite"
                  style={{
                    marginTop: '12px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: 'rgba(239, 68, 68, 0.08)',
                    border: '1px solid rgba(239, 68, 68, 0.28)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '12.5px',
                    color: '#dc2626',
                    fontWeight: 600
                  }}
                >
                  <RefreshCw size={15} className="spin" />
                  <span>Deleting unit from inventory and syncing with database...</span>
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button
                className="btn btn-secondary"
                onClick={() => setUnitToDelete(null)}
                disabled={isDeletingUnit}
              >
                Cancel
              </button>
              <button
                className="btn btn-danger"
                onClick={handleConfirmDeletePart}
                disabled={isDeletingUnit}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: '120px', justifyContent: 'center' }}
              >
                {isDeletingUnit ? (
                  <>
                    <RefreshCw size={14} className="spin" />
                    <span>Deleting...</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={14} />
                    <span>Delete Unit</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Shipped / Returned Part Override Confirmation Modal */}
      {overrideModalState && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 9999 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setOverrideModalState(null);
          }}
        >
          <div className="modal-content" style={{ maxWidth: '580px', borderRadius: '14px', overflow: 'hidden', border: '1px solid #f59e0b', boxShadow: '0 20px 50px rgba(0, 0, 0, 0.45)' }}>
            <div
              className="modal-header"
              style={{
                background: 'linear-gradient(135deg, #78350f 0%, #92400e 50%, #b45309 100%)',
                borderBottom: '1px solid #f59e0b',
                padding: '16px 20px'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: 'rgba(251, 191, 36, 0.2)', padding: '8px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid rgba(251, 191, 36, 0.4)' }}>
                  <ArrowLeftRight size={20} color="#fbbf24" />
                </div>
                <div>
                  <h3 style={{ color: '#ffffff', fontSize: '16.5px', fontWeight: 800, margin: 0 }}>
                    {overrideModalState.isShippedToSite
                      ? 'Part Previously Shipped to Another Site — Override'
                      : 'Existing System Serial Detected — Override'}
                  </h3>
                  <div style={{ fontSize: '11.5px', color: '#fde68a', marginTop: '2px' }}>
                    Authorized DC Return / Part Transfer &amp; Reassignment Verification
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOverrideModalState(null)}
                style={{ background: 'transparent', border: 'none', color: '#fde68a', cursor: 'pointer', padding: '4px' }}
              >
                <X size={18} />
              </button>
            </div>

            <div className="modal-body" style={{ padding: '18px 20px', background: '#ffffff', color: '#0f172a' }}>
              {/* Warning Notice Banner */}
              <div
                style={{
                  background: '#fffbeb',
                  border: '1px solid #fcd34d',
                  borderRadius: '8px',
                  padding: '12px 14px',
                  marginBottom: '16px',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  fontSize: '12.5px',
                  color: '#92400e',
                  lineHeight: 1.45
                }}
              >
                <AlertTriangle size={18} color="#d97706" style={{ flexShrink: 0, marginTop: '1px' }} />
                <div>
                  <strong>Notice:</strong> This part (S/N <strong className="font-mono">{overrideModalState.serial_number}</strong>) has already been{' '}
                  {overrideModalState.isShippedToSite ? (
                    <>
                      shipped to <strong>{overrideModalState.site_code} — {overrideModalState.site_name}</strong> under Packing List{' '}
                      <strong className="font-mono">{overrideModalState.manifest_ref}</strong>.
                    </>
                  ) : (
                    <>
                      recorded in the system under <strong>{overrideModalState.location}</strong>.
                    </>
                  )}{' '}
                  If this unit was returned to the DC for a valid reason, click <strong>&ldquo;Override &amp; Receive Part&rdquo;</strong> below to proceed with receiving and reassignment.
                </div>
              </div>

              {/* Relevant Part & Previous Shipment Information Grid */}
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '14px 16px',
                  marginBottom: '16px',
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: '12px'
                }}
              >
                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Serial Number (S/N)
                  </div>
                  <div className="font-mono" style={{ fontSize: '13.5px', fontWeight: 800, color: '#0369a1', marginTop: '2px' }}>
                    {overrideModalState.serial_number}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Part Number &amp; Description
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                    <span className="font-mono" style={{ color: '#0f172a' }}>{overrideModalState.part_number || 'N/A'}</span>
                    <span style={{ fontWeight: 500, color: '#475569', marginLeft: '6px', fontSize: '12px' }}>
                      — {overrideModalState.description}
                    </span>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Previously Shipped To Site
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#b45309', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <Building2 size={13} color="#d97706" />
                    <span>{overrideModalState.site_code} — {overrideModalState.site_name}</span>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Previous Packing List / Ref
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                    <span className="font-mono" style={{ background: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: '4px', border: '1px solid #fde68a' }}>
                      {overrideModalState.manifest_ref || 'Previous Record'}
                    </span>
                    {overrideModalState.shipment_date && (
                      <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 500, marginLeft: '6px' }}>
                        ({overrideModalState.shipment_date})
                      </span>
                    )}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Previous Status / Location
                  </div>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: '#334155', marginTop: '2px' }}>
                    {overrideModalState.location}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    New Receiving Site
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#047857', marginTop: '2px' }}>
                    ✓ {activeReceivingSite.code} — {activeReceivingSite.name}
                  </div>
                </div>
              </div>

              {/* Editable Part Number (if blank) + Part Assignment Tag */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '14px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                    Apple Part Number (P/N):
                  </label>
                  <input
                    type="text"
                    className="form-input font-mono"
                    value={overrideModalState.part_number}
                    onChange={(e) => {
                      const val = e.target.value;
                      const resolved = resolvePartInfo(val, parts);
                      setOverrideModalState(prev => ({
                        ...prev,
                        part_number: val,
                        description: resolved ? resolved.description : prev.description
                      }));
                    }}
                    placeholder="e.g. 661-44732"
                    style={{ width: '100%', fontSize: '12.5px', height: '36px' }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                    Reassign Part Tag:
                  </label>
                  <select
                    className="form-select"
                    value={overrideAssignmentTag}
                    onChange={(e) => setOverrideAssignmentTag(e.target.value)}
                    style={{ width: '100%', fontSize: '12.5px', height: '36px', fontWeight: 600 }}
                  >
                    <option value="Transfer Parts">Transfer Parts</option>
                    <option value="MDC - Forecasting">MDC - Forecasting</option>
                    <option value="DC - CRBR">DC - CRBR</option>
                    <option value="SVNR - Service Non-Repair">SVNR</option>
                    <option value="CTS - Convert to Stock">CTS - Convert to Stock</option>
                  </select>
                </div>
              </div>

              {/* Override Reason Selection & Input */}
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                  Authorized Return / Override Reason:
                </label>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
                  {[
                    `Returned to DC from ${overrideModalState.site_code || 'Site'} — Valid Return / Reassignment`,
                    'Transfer Parts Between Sites',
                    'Unused / Excess Branch Stock Returned to DC',
                    'Cancelled Repair / KGB Return to DC'
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setOverrideReason(preset)}
                      style={{
                        fontSize: '11px',
                        padding: '4px 9px',
                        borderRadius: '14px',
                        border: overrideReason === preset ? '1px solid #d97706' : '1px solid #cbd5e1',
                        background: overrideReason === preset ? '#fef3c7' : '#f8fafc',
                        color: overrideReason === preset ? '#92400e' : '#475569',
                        fontWeight: overrideReason === preset ? 700 : 500,
                        cursor: 'pointer'
                      }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  className="form-input"
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  placeholder="Enter reason for override / return to DC..."
                  style={{ width: '100%', fontSize: '12.5px', height: '36px' }}
                />
              </div>
            </div>

            <div
              className="modal-footer"
              style={{
                background: '#f8fafc',
                borderTop: '1px solid #e2e8f0',
                padding: '12px 20px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}
            >
              <span style={{ fontSize: '11.5px', color: '#64748b' }}>
                Authorized by: <strong style={{ color: '#0f172a' }}>{currentUser?.fullName || 'Warehouse Staff'}</strong>
              </span>
              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setOverrideModalState(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{
                    background: 'linear-gradient(135deg, #d97706 0%, #b45309 100%)',
                    border: '1px solid #f59e0b',
                    color: '#ffffff',
                    fontWeight: 800,
                    padding: '8px 18px',
                    borderRadius: '8px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                    cursor: 'pointer',
                    boxShadow: '0 3px 10px rgba(217, 119, 6, 0.3)'
                  }}
                  onClick={() => {
                    const targetPn = (overrideModalState.part_number || partNumberInput || '').trim();
                    const targetSn = (overrideModalState.serial_number || serialInput || '').trim();
                    if (!targetPn) {
                      showToast('Please enter a valid Apple Part Number (e.g. 661-xxxxx) before overriding.', 'error');
                      return;
                    }
                    setPartNumberInput(targetPn);
                    setIntakeAssignment(overrideAssignmentTag);
                    intakeAssignmentRef.current = overrideAssignmentTag;
                    executeScan(targetPn, targetSn, {
                      allowOverride: true,
                      overrideReason: overrideReason.trim() || 'Returned to DC — Authorized Override',
                      overrideAssignment: overrideAssignmentTag,
                      previousManifestRef: overrideModalState.manifest_ref,
                      previousSiteCode: overrideModalState.site_code
                    });
                  }}
                >
                  <ArrowLeftRight size={15} />
                  <span>Override &amp; Receive Part</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {movementModalPart && (
        <MovementHistoryModal
          targetPart={movementModalPart}
          onClose={() => setMovementModalPart(null)}
          onNavigateTab={onNavigateTab}
        />
      )}

      {isCtsImportModalOpen && (
        <CtsImportExportModal
          key={ctsModalTargetBatchKey || 'new-cts'}
          isOpen={isCtsImportModalOpen}
          onClose={() => {
            setIsCtsImportModalOpen(false);
            setCtsModalTargetBatchKey('');
          }}
          sites={sites}
          parts={parts}
          existingInventory={inventoryUnits}
          currentCtsUnits={(enrichedReceivedUnits || []).filter(isUnitCts)}
          onHoldShipments={onHoldCtsByOrigin}
          initialTargetBatchKey={ctsModalTargetBatchKey}
          currentUser={currentUser}
          showToast={showToast}
          onUpdateCtsShipment={async (validRows, targetShipment) => {
            if (!updateExistingCtsShipment) return { updatedCount: 0, addedCount: 0, removedCount: 0 };
            const res = await updateExistingCtsShipment(validRows, targetShipment.units, {
              targetSiteId: activeReceivingSite?.id || 'site-dc',
              targetSiteCode: activeReceivingSite?.code || 'DC-MDC',
              targetSiteName: activeReceivingSite?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center'
            });
            const removedUpper = new Set((res?.removedSerials || []).map(s => String(s || '').trim().toUpperCase()));
            const updatedBySerial = new Map(
              (res?.resultingUnits || []).map(u => [String(u?.serial_number || '').trim().toUpperCase(), u])
            );
            setSessionScans(prev => (prev || [])
              .filter(u => !removedUpper.has(String(u?.serial_number || '').trim().toUpperCase()))
              .map(u => {
                const sn = String(u?.serial_number || '').trim().toUpperCase();
                return updatedBySerial.get(sn) || u;
              })
            );
            setAssignmentFilter('ON_HOLD');
            return res;
          }}
          onImportCtsRows={async (validRows) => {
            if (batchImportCtsUnits) {
              const res = await batchImportCtsUnits(validRows, {
                targetSiteId: activeReceivingSite?.id || 'site-dc',
                targetSiteCode: activeReceivingSite?.code || 'DC-MDC',
                targetSiteName: activeReceivingSite?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center'
              });
              if (res?.importedCount > 0) {
                setAssignmentFilter('ON_HOLD');
              }
              return {
                importedCount: res?.importedCount || 0,
                skippedCount: res?.skippedCount || 0
              };
            }
            let importedCount = 0;
            let skippedCount = 0;
            for (const row of validRows) {
              const res = addScanInUnit({
                partNumber: row.part_number,
                serialNumber: row.serial_number,
                poId: null,
                intakeAssignment: 'CTS - Convert to Stock',
                initialStatus: 'on_hold',
                notes: row.remarks ? `CTS - Convert to Stock | ${row.remarks}` : 'CTS - Convert to Stock',
                targetSiteId: activeReceivingSite?.id || 'site-dc',
                targetSiteCode: activeReceivingSite?.code || 'DC-MDC',
                targetSiteName: activeReceivingSite?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
                ctsDetails: {
                  model: row.cts_model,
                  repairId: row.cts_repair_id,
                  coNumber: row.cts_co_number,
                  arNumber: row.cts_ar_number,
                  partDescription: row.cts_part_description,
                  stockType: row.cts_stock_type,
                  originSite: row.cts_origin_site,
                  receivedDate: row.cts_received_date
                }
              });
              if (res?.success) {
                importedCount++;
              } else {
                skippedCount++;
              }
            }
            if (importedCount > 0) {
              setAssignmentFilter('ON_HOLD');
            }
            return { importedCount, skippedCount };
          }}
        />
      )}

      {ctsPdfDownloadModal && (
        <div
          className="modal-backdrop"
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1120,
            padding: '16px'
          }}
          onClick={() => !isGeneratingCtsPdf && setCtsPdfDownloadModal(null)}
        >
          <div
            className="card"
            style={{
              width: '100%',
              maxWidth: '500px',
              background: '#ffffff',
              borderRadius: '10px',
              padding: '20px',
              boxShadow: '0 20px 50px rgba(15, 23, 42, 0.3)'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <FileText size={19} color="#0f766e" />
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#0f172a' }}>
                  Download CTS Packing List PDF
                </h3>
              </div>
              <button
                type="button"
                disabled={isGeneratingCtsPdf}
                onClick={() => setCtsPdfDownloadModal(null)}
                style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#64748b' }}
              >
                <X size={18} />
              </button>
            </div>

            <p style={{ margin: '0 0 14px 0', fontSize: '12.5px', color: '#475569' }}>
              <strong>{ctsPdfDownloadModal.origin}</strong> · {ctsPdfDownloadModal.units.length} unit{ctsPdfDownloadModal.units.length === 1 ? '' : 's'}. Choose whether to generate a new CTS Packing List number for today or keep the original number.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '18px' }}>
              {/* Option 1: Generate New Number */}
              <label
                onClick={() => !isGeneratingCtsPdf && setCtsPdfDownloadModal((prev) => ({ ...prev, mode: 'new' }))}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  padding: '12px',
                  borderRadius: '8px',
                  border: ctsPdfDownloadModal.mode === 'new' ? '2px solid #0d9488' : '1px solid #cbd5e1',
                  background: ctsPdfDownloadModal.mode === 'new' ? '#f0fdfa' : '#ffffff',
                  cursor: isGeneratingCtsPdf ? 'not-allowed' : 'pointer',
                  transition: 'all 0.15s ease'
                }}
              >
                <input
                  type="radio"
                  name="ctsPdfNumberMode"
                  checked={ctsPdfDownloadModal.mode === 'new'}
                  disabled={isGeneratingCtsPdf}
                  onChange={() => setCtsPdfDownloadModal((prev) => ({ ...prev, mode: 'new' }))}
                  style={{ marginTop: '3px', accentColor: '#0d9488' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                      <RefreshCw size={13} color="#0f766e" />
                      Generate New Number (Today)
                    </span>
                    <span
                      className="font-mono"
                      style={{
                        fontSize: '11px',
                        fontWeight: 800,
                        padding: '2px 7px',
                        borderRadius: '5px',
                        background: '#ccfbf1',
                        color: '#0f766e',
                        border: '1px solid #5eead4'
                      }}
                    >
                      {ctsPdfDownloadModal.newManifestRef}
                    </span>
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#475569', marginTop: '4px', lineHeight: 1.4 }}>
                    Sets generated date to{' '}
                    <strong>
                      {new Date(ctsPdfDownloadModal.newCreatedAt).toLocaleDateString('en-US', {
                        month: '2-digit',
                        day: '2-digit',
                        year: 'numeric'
                      })}
                    </strong>{' '}
                    and updates the CTS number on these unit(s) in the system to match the PDF.
                  </div>
                </div>
              </label>

              {/* Option 2: Keep Original Number */}
              <label
                onClick={() => !isGeneratingCtsPdf && setCtsPdfDownloadModal((prev) => ({ ...prev, mode: 'keep' }))}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  padding: '12px',
                  borderRadius: '8px',
                  border: ctsPdfDownloadModal.mode === 'keep' ? '2px solid #4f46e5' : '1px solid #cbd5e1',
                  background: ctsPdfDownloadModal.mode === 'keep' ? '#eef2ff' : '#ffffff',
                  cursor: isGeneratingCtsPdf ? 'not-allowed' : 'pointer',
                  transition: 'all 0.15s ease'
                }}
              >
                <input
                  type="radio"
                  name="ctsPdfNumberMode"
                  checked={ctsPdfDownloadModal.mode === 'keep'}
                  disabled={isGeneratingCtsPdf}
                  onChange={() => setCtsPdfDownloadModal((prev) => ({ ...prev, mode: 'keep' }))}
                  style={{ marginTop: '3px', accentColor: '#4f46e5' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                      <History size={13} color="#4338ca" />
                      Keep Original Number
                    </span>
                    <span
                      className="font-mono"
                      style={{
                        fontSize: '11px',
                        fontWeight: 800,
                        padding: '2px 7px',
                        borderRadius: '5px',
                        background: '#e0e7ff',
                        color: '#3730a3',
                        border: '1px solid #c7d2fe'
                      }}
                    >
                      {ctsPdfDownloadModal.originalManifestRef}
                    </span>
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#475569', marginTop: '4px', lineHeight: 1.4 }}>
                    Re-downloads with the existing CTS number and original date (
                    <strong>
                      {new Date(ctsPdfDownloadModal.originalCreatedAt).toLocaleDateString('en-US', {
                        month: '2-digit',
                        day: '2-digit',
                        year: 'numeric'
                      })}
                    </strong>
                    ) without changing system records.
                  </div>
                </div>
              </label>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isGeneratingCtsPdf}
                onClick={() => setCtsPdfDownloadModal(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isGeneratingCtsPdf}
                onClick={handleConfirmCtsPdfDownload}
                style={{
                  background: ctsPdfDownloadModal.mode === 'new' ? '#0f766e' : '#4338ca',
                  borderColor: ctsPdfDownloadModal.mode === 'new' ? '#0d9488' : '#3730a3',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <Download size={14} />
                <span>
                  {isGeneratingCtsPdf
                    ? 'Generating PDF...'
                    : `Download PDF (${
                        ctsPdfDownloadModal.mode === 'new'
                          ? ctsPdfDownloadModal.newManifestRef
                          : ctsPdfDownloadModal.originalManifestRef
                      })`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {ctsConfirmModal && (
        <div
          className="modal-backdrop"
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1100,
            padding: '16px'
          }}
          onClick={() => !isConfirmingCts && setCtsConfirmModal(null)}
        >
          <div
            className="card"
            style={{
              width: '100%',
              maxWidth: '520px',
              background: '#ffffff',
              borderRadius: '10px',
              padding: '20px',
              boxShadow: '0 20px 50px rgba(15, 23, 42, 0.3)'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle2 size={20} color="#059669" />
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#0f172a' }}>
                  {ctsConfirmModal.title}
                </h3>
              </div>
              <button
                type="button"
                disabled={isConfirmingCts}
                onClick={() => setCtsConfirmModal(null)}
                style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#64748b' }}
              >
                <X size={18} />
              </button>
            </div>
            <p style={{ margin: '0 0 12px 0', fontSize: '12.5px', color: '#475569' }}>
              {ctsConfirmModal.subtitle}
            </p>
            <div
              style={{
                maxHeight: '220px',
                overflowY: 'auto',
                border: '1px solid #e2e8f0',
                borderRadius: '6px',
                background: '#f8fafc',
                padding: '8px 10px',
                marginBottom: '16px',
                fontSize: '11.5px'
              }}
            >
              {(ctsConfirmModal.units || []).map((u, i) => (
                <div
                  key={u.serial_number || i}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '4px 0',
                    borderBottom: i < ctsConfirmModal.units.length - 1 ? '1px solid #e2e8f0' : 'none',
                    gap: '8px'
                  }}
                >
                  <div>
                    <strong className="font-mono" style={{ color: '#0f172a' }}>{u.part_number}</strong>
                    <span style={{ color: '#64748b', marginLeft: '6px' }}>{u.cts_origin_site || 'Origin Site'}</span>
                  </div>
                  <span className="font-mono" style={{ color: '#0369a1', fontWeight: 600 }}>{u.serial_number}</span>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isConfirmingCts}
                onClick={() => setCtsConfirmModal(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isConfirmingCts}
                onClick={handleConfirmCtsReceipt}
                style={{
                  background: '#059669',
                  borderColor: '#047857',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <CheckCircle2 size={14} />
                <span>
                  {isConfirmingCts
                    ? 'Confirming...'
                    : `Confirm Received & Move to In Stock (${ctsConfirmModal.units.length})`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Own-Site Stock Record Modal (No backdrop outside-click close; every edit logged in Audit Trail) */}
      {unitToEdit && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999,
            padding: '16px'
          }}
        >
          <div className="card" style={{ maxWidth: '500px', width: '100%', padding: '20px', borderRadius: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingBottom: '10px', marginBottom: '12px', borderBottom: '1px solid #e2e8f0' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a' }}>
                  Edit Stock Record ({activeReceivingSite?.code || 'Site'})
                </h3>
                <div style={{ fontSize: '11px', color: '#4338ca', fontWeight: 600, marginTop: '2px' }}>
                  All edits are permanently logged in the Audit Trail under {currentUser?.fullName || 'your account'}.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setUnitToEdit(null)}
                disabled={isSavingUnitEdit}
                style={{ border: 'none', background: '#f1f5f9', borderRadius: '50%', width: '28px', height: '28px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
              >
                <X size={15} />
              </button>
            </div>
            <form onSubmit={handleSaveUnitEdit}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Part Number *</label>
                  <input
                    type="text"
                    className="form-input"
                    value={editUnitForm.part_number}
                    onChange={(e) => setEditUnitForm({ ...editUnitForm, part_number: e.target.value })}
                    required
                  />
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Serial Number *</label>
                  <input
                    type="text"
                    className="form-input"
                    value={editUnitForm.serial_number}
                    onChange={(e) => setEditUnitForm({ ...editUnitForm, serial_number: e.target.value })}
                    required
                  />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Date Received</label>
                  <input
                    type="date"
                    className="form-input"
                    value={editUnitForm.received_at}
                    onChange={(e) => setEditUnitForm({ ...editUnitForm, received_at: e.target.value })}
                  />
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Box #</label>
                  <input
                    type="number"
                    min="1"
                    className="form-input"
                    value={editUnitForm.box_number}
                    onChange={(e) => setEditUnitForm({ ...editUnitForm, box_number: Number(e.target.value) || 1 })}
                  />
                </div>
              </div>
              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label className="form-label">Notes / Reason for Edit</label>
                <textarea
                  className="form-input"
                  rows="2"
                  placeholder="Optional reason or note (recorded in permanent audit trail)"
                  value={editUnitForm.notes}
                  onChange={(e) => setEditUnitForm({ ...editUnitForm, notes: e.target.value })}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="button" className="btn btn-secondary btn-sm" disabled={isSavingUnitEdit} onClick={() => setUnitToEdit(null)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={isSavingUnitEdit}
                  style={{ background: '#4338ca', borderColor: '#4338ca', fontWeight: 700 }}
                >
                  {isSavingUnitEdit ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

        </>
      )}
    </div>
  );
}

import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useApp } from '../context/AppContext';
import { generatePackingListPDF } from '../utils/pdfGenerator';
import { autoArchivePackingListToDrive } from '../services/driveAutoSyncService';
import {
  PackageCheck,
  Download,
  AlertCircle,
  CheckCircle2,
  ArrowRight,
  Trash2,
  FileSpreadsheet,
  UploadCloud,
  FileText,
  X,
  RefreshCw,
  Search,
  Check,
  AlertTriangle,
  RotateCcw,
  Database,
  Eye,
  Edit2,
  Boxes,
  Copy,
  Plus,
  Building2,
  MapPin,
  ChevronDown,
  ChevronUp,
  Users,
  ShieldAlert,
  SlidersHorizontal,
  Clock,
  Truck,
  Plane,
  Loader2,
  ArrowLeftRight,
  Save,
  Layers
} from 'lucide-react';
import { parseScanOutPartsFile, downloadScanOutTemplate, exportPackingListXLSX } from '../utils/excelParser';
import { generateNextInvoiceRef, generateNextShipmentNumber, filterAvailableDcInStockUnits, isDraftSupersededOrFulfilled } from '../utils/appContextHelpers';
import { cleanSerialNumberInput, extractSerialNumber } from '../utils/serialTracker';
import { barcodeAudio } from '../utils/barcodeAudio';
import mdcDcLogoNoBg from '../assets/mdc logo-noBG.png';
import StatusChangeLoadingModal from './StatusChangeLoadingModal';
import { getDefaultRolePosition } from '../constants/roles';
import {
  hasBatteryItem,
  detectRecommendedShippingMode,
  formatCourierWithMode,
  getShipmentCourierDisplay,
  getShipmentRiderName,
  resolveSiteBranchCode,
  resolvePackingListSiteCode,
  applySiteCodeToInvoiceRef,
  DECLARED_VALUE_EXCHANGE_RATE,
  calculateDeclaredValuePHP
} from '../utils/shipmentHelpers';
import { resolveSafeRegion } from '../constants/config';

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
  const a = String(u.intake_assignment || u.part_assignment || u.assignment || '').trim().toUpperCase();
  return (a.includes('SVNR') || a.includes('NON-REPAIR') || a.includes('NON REPAIR') || Boolean(u.isSvnr)) && !isUnitTransferParts(u) && !isUnitCts(u);
}

function isUnitCrbr(u) {
  if (!u) return false;
  const a = String(u.intake_assignment || u.part_assignment || u.assignment || '').trim().toUpperCase();
  return (a.includes('CRBR') || Boolean(u.isCrbr)) && !isUnitSvnr(u) && !isUnitTransferParts(u) && !isUnitCts(u);
}

function isUnitForecasting(u) {
  return !isUnitCts(u) && !isUnitSvnr(u) && !isUnitCrbr(u) && !isUnitTransferParts(u);
}

function buildCtsTransferRemarks(destSite, existingRemarks = '') {
  const destCode = resolvePackingListSiteCode(destSite);
  if (!destCode) return '';
  const trimmed = String(existingRemarks || '').trim();
  const match = trimmed.match(/^This is a CTS Site-to-Site Transfer from (.*?) to [A-Z0-9\s\-&'().]+\.?$/i);
  const manualSource = match ? match[1].trim() : '';
  return manualSource
    ? `This is a CTS Site-to-Site Transfer from ${manualSource} to ${destCode}.`
    : `This is a CTS Site-to-Site Transfer from  to ${destCode}.`;
}

function isAutoManagedRemarks(val) {
  const trimmed = String(val || '').trim();
  if (!trimmed) return true;
  if (trimmed === 'KGB PARTS' || trimmed === 'CTS - CONVERT TO STOCK') return true;
  if (/^This is a CTS Site-to-Site Transfer from .*? to .+\.?$/i.test(trimmed)) return true;
  return false;
}

export default function ScanOutPacking() {
  const {
    sites,
    inventoryUnits,
    parts,
    categories,
    shipments,
    saveShipment,
    updateShipmentStatus,
    deleteShipment,
    safeArchiveDraft,
    reconcileCompletedDrafts,
    addScanOutUnit,
    removeScanOutUnit,
    batchAddScanOutUnits,
    clearShipmentDraftItems,
    currentUser,
    usersList = [],
    showToast,
    autoRefreshData,
    isAutoRefreshing,
    canUserDeleteRecord,
    activePackingStations,
    broadcastPackingPresence,
    syncActivePackDraftToCloud,
    supervisorSettings
  } = useApp();

  const serviceSites = useMemo(() => {
    const raw = (sites || []).filter(s => !s.is_dc && s.is_active !== false);
    const seen = new Map();
    for (const s of raw) {
      const normCode = String(s.code || s.name || s.id || '').trim().toUpperCase();
      if (!normCode) continue;
      if (!seen.has(normCode)) {
        seen.set(normCode, s);
      } else {
        const existing = seen.get(normCode);
        const existingScore = (existing.ship_to ? 1 : 0) + (existing.address || existing.full_address ? 1 : 0) + (existing.contact_person ? 1 : 0);
        const candidateScore = (s.ship_to ? 1 : 0) + (s.address || s.full_address ? 1 : 0) + (s.contact_person ? 1 : 0);
        if (candidateScore > existingScore) {
          seen.set(normCode, s);
        }
      }
    }
    return Array.from(seen.values());
  }, [sites]);

  const [selectedSiteId, setSelectedSiteId] = useState(() => {
    const userKey = currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_pack_draft_default';
    try {
      const saved = localStorage.getItem(userKey) || localStorage.getItem('mdc_active_pack_draft');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.site_id && sites.some(s => s.id === parsed.site_id || s.code === parsed.site_id)) {
          return parsed.site_id;
        }
      }
    } catch (e) {}
    return '';
  });

  const selectedSite = useMemo(() => {
    if (!selectedSiteId) return null;
    return sites.find(s => s.id === selectedSiteId || s.code === selectedSiteId) || null;
  }, [sites, selectedSiteId]);

  // Pop-up Site Selection Modal State
  const [isSiteModalOpen, setIsSiteModalOpen] = useState(false);
  const [siteSearchQuery, setSiteSearchQuery] = useState('');
  const [siteRegionFilter, setSiteRegionFilter] = useState('ALL');

  const [totalBoxes, setTotalBoxes] = useState(1);
  const [boxNumber, setBoxNumber] = useState(1);
  const [inspectShipmentModal, setInspectShipmentModal] = useState(null);
  const [isDetailsExpanded, setIsDetailsExpanded] = useState(false);
  const [isFinalizeModalOpen, setIsFinalizeModalOpen] = useState(false);
  const [isFinalizingShipment, setIsFinalizingShipment] = useState(false);

  // User-isolated draft storage key (prevents draft clashing between simultaneous users)
  const userDraftStorageKey = useMemo(() => {
    return currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_pack_draft_default';
  }, [currentUser]);

  // Active Shipment Draft with user-scoped LocalStorage persistence
  const [currentShipment, setCurrentShipment] = useState(() => {
    const userKey = currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_pack_draft_default';

    try {
      const saved = localStorage.getItem(userKey) || localStorage.getItem('mdc_active_pack_draft');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.id && Array.isArray(parsed.items) && parsed.items.length > 0) {
          const rawTrk = parsed.tracking_number;
          const cleanTrk = (rawTrk === '20227258' || rawTrk === '20227303') ? '' : (rawTrk || '');
          const draftSite = sites.find(s => s.id === parsed.site_id);
          const initialCourier = draftSite?.region === 'Provincial' || (draftSite && draftSite.region !== 'Metro Manila') ? 'Lite Express' : 'Lalamove';
          const isLite = String(parsed.carrier || parsed.courier || initialCourier).toLowerCase().includes('lite express');
          let resolvedMode = parsed.shipping_mode || parsed.freight_mode || (isLite ? detectRecommendedShippingMode(parsed.items) : '');
          if (resolvedMode === 'Sea') {
            resolvedMode = isLite ? detectRecommendedShippingMode(parsed.items) : '';
          }
          return {
            ...parsed,
            created_date: parsed.created_date || (parsed.created_at ? new Date(parsed.created_at).toLocaleDateString('en-US') : new Date().toLocaleDateString('en-US')),
            shipment_date: (parsed.status === 'draft' || parsed.status === 'pending_pickup') ? '' : (parsed.shipment_date || ''),
            carrier: isLite ? formatCourierWithMode('Lite Express', resolvedMode) : (parsed.carrier || parsed.courier || initialCourier),
            courier: isLite ? formatCourierWithMode('Lite Express', resolvedMode) : (parsed.carrier || parsed.courier || initialCourier),
            shipping_mode: resolvedMode,
            transfer_slip_number: parsed.transfer_slip_number || parsed.transfer_slip || '',
            pickup_by_name: parsed.pickup_by_name || parsed.courier_name || (parsed.carrier === 'Utility' ? 'Utility' : ''),
            courier_name: parsed.courier_name || parsed.pickup_by_name || '',
            tracking_number: cleanTrk,
            prepared_by_name: parsed.prepared_by_name && parsed.prepared_by_name !== 'Warehouse Staff' ? parsed.prepared_by_name : ''
          };
        }
      }
    } catch (e) {
      console.warn('Could not read user pack draft:', e);
    }
    return {
      id: `ship-${Date.now()}`,
      shipment_number: generateNextShipmentNumber(shipments),
      invoice_ref: generateNextInvoiceRef(shipments),
      site_id: '',
      week_number: 1,
      created_date: new Date().toLocaleDateString('en-US'),
      shipment_date: '',
      carrier: 'Lalamove',
      courier: 'Lalamove',
      shipping_mode: '',
      tracking_number: '',
      transfer_slip_number: '',
      total_boxes: 1,
      status: 'draft',
      prepared_by_name: '',
      verified_by_name: 'Anjo Alcazar',
      pickup_by_name: '',
      receiving_signature: '',
      remarks: 'KGB PARTS',
      items: []
    };
  });

  // Tracking Number Required Prompt Modal State
  const [trackingModalState, setTrackingModalState] = useState(null);
  // trackingModalState: { shipment, items, site, action: 'print' | 'pdf', isDraft, trackingInput, carrierInput }

  // Status Change Loading Screen State
  const [statusLoadingState, setStatusLoadingState] = useState(null);
  const [isSubmittingTracking, setIsSubmittingTracking] = useState(false);
  const isSubmittingTrackingRef = useRef(false);

  const handleStatusChange = async (shipmentId, newStatus) => {
    const target = (shipments || []).find(s => s.id === shipmentId || s.invoice_ref === shipmentId || s.shipment_number === shipmentId);
    const targetLabel = (newStatus === 'pending_pickup' || newStatus === 'ready_for_pickup')
      ? 'Ready for Pickup'
      : (newStatus === 'draft' ? 'Draft' : newStatus);

    setStatusLoadingState({
      isOpen: true,
      invoiceRef: target?.invoice_ref || target?.shipment_number || 'Packing List',
      siteName: target?.site_name || target?.destination_site_name || '',
      targetStatus: targetLabel
    });

    const startTime = Date.now();
    try {
      let extraData = {};
      if ((newStatus === 'pending_pickup' || newStatus === 'ready_for_pickup') && target) {
        try {
          const dest = (sites || []).find(s => s.id === target.site_id || s.name === target.site_name) || {};
          const sourceItems = target.items && target.items.length > 0 ? target.items : [];
          const resolvedRider = getShipmentRiderName(target, shipments);
          const driveResult = await autoArchivePackingListToDrive(target, sourceItems, dest, {
            supervisorName: supervisorSettings?.supervisor_name || target.verified_by_name || 'Anjo Alcazar',
            supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
            guardOnDuty: target.guard_on_duty || '',
            pickupDate: target.pickup_date || target.shipment_date,
            pickupByName: resolvedRider,
            allShipments: shipments
          });
          if (driveResult?.success && driveResult?.webViewLink) {
            extraData.google_drive_link = driveResult.webViewLink;
            extraData.google_drive_file_id = driveResult.fileId;
            showToast(`Auto-archived Packing List to Google Drive (${driveResult.filename})`, 'success');
          }
        } catch (driveErr) {
          console.warn('[Google Drive] Auto-archive on status change failed:', driveErr);
        }
      }

      await updateShipmentStatus(shipmentId, newStatus, extraData);
      if (currentShipment?.id === shipmentId) {
        setCurrentShipment(prev => ({
          ...prev,
          status: newStatus,
          ...(extraData.google_drive_link ? {
            google_drive_link: extraData.google_drive_link,
            google_drive_file_id: extraData.google_drive_file_id
          } : {})
        }));
      }
      const elapsed = Date.now() - startTime;
      if (elapsed < 350) {
        await new Promise(r => setTimeout(r, 350 - elapsed));
      }
    } finally {
      setStatusLoadingState(null);
    }
  };

  // Prepared By is intentionally left blank for manual user input on each new packing list.

  // Ref to track timestamp of local workstation edits
  const lastLocalEditTimeRef = useRef(0);

  const markLocalDraftEdit = () => {
    lastLocalEditTimeRef.current = Date.now();
  };

  // Keep active user draft persisted to user-scoped LocalStorage
  useEffect(() => {
    const isSaved = currentShipment?.id && shipments.some(s => s.id === currentShipment.id && (s.status === 'shipped' || s.status === 'delivered' || s.status === 'saved' || s.status === 'pending_pickup' || s.status === 'received_confirmed'));
    if (isSaved) return;

    if (currentShipment?.items && currentShipment.items.length > 0) {
      try {
        localStorage.setItem(userDraftStorageKey, JSON.stringify(currentShipment));
        localStorage.setItem('mdc_active_pack_draft', JSON.stringify(currentShipment));
      } catch (e) {
        console.warn('Could not persist pack draft:', e);
      }
    } else {
      try {
        localStorage.removeItem(userDraftStorageKey);
        localStorage.removeItem('mdc_active_pack_draft');
      } catch (e) {}
    }
  }, [currentShipment, shipments, userDraftStorageKey]);

  // If active workstation draft has already been fulfilled/shipped, reset workstation to fresh draft
  useEffect(() => {
    if (
      currentShipment &&
      currentShipment.id &&
      Array.isArray(currentShipment.items) &&
      currentShipment.items.length > 0 &&
      isDraftSupersededOrFulfilled(currentShipment, shipments, sites)
    ) {
      try {
        localStorage.removeItem(userDraftStorageKey);
        localStorage.removeItem('mdc_active_pack_draft');
      } catch (e) {}
      setCurrentShipment({
        id: `ship-${Date.now()}`,
        shipment_number: generateNextShipmentNumber(shipments),
        invoice_ref: generateNextInvoiceRef(shipments),
        site_id: '',
        week_number: 1,
        created_date: new Date().toLocaleDateString('en-US'),
        shipment_date: '',
        carrier: 'Lalamove',
        courier: 'Lalamove',
        shipping_mode: '',
        tracking_number: '',
        transfer_slip_number: '',
        total_boxes: 1,
        status: 'draft',
        prepared_by_name: '',
        verified_by_name: 'Anjo Alcazar',
        pickup_by_name: '',
        receiving_signature: '',
        remarks: 'KGB PARTS',
        items: []
      });
      setSelectedSiteId('');
    }
  }, [shipments, sites, currentShipment, userDraftStorageKey, currentUser]);

  // Synchronize active workstation draft with the authoritative shipment draft in shipments
  useEffect(() => {
    if (!currentShipment) return;
    // Never overwrite recent local edits (e.g. removing an item or clearing the draft)
    if (Date.now() - lastLocalEditTimeRef.current < 15000) return;

    const matchingDraft = (shipments || []).find(s => {
      if (!s || !Array.isArray(s.items) || s.items.length === 0) return false;
      const st = String(s.status || '').toLowerCase().trim();
      if (st === 'shipped' || st === 'received_confirmed' || st === 'delivered' || s.is_superseded) return false;
      return (
        (s.id && currentShipment.id && s.id === currentShipment.id) ||
        (s.invoice_ref && currentShipment.invoice_ref && s.invoice_ref.trim().toUpperCase() === currentShipment.invoice_ref.trim().toUpperCase())
      );
    });

    if (matchingDraft && Array.isArray(matchingDraft.items) && matchingDraft.items.length > 0) {
      const curUpdatedMs = currentShipment.updated_at ? new Date(currentShipment.updated_at).getTime() : 0;
      const matchUpdatedMs = matchingDraft.updated_at ? new Date(matchingDraft.updated_at).getTime() : 0;
      if (curUpdatedMs > matchUpdatedMs) return;

      const curCount = currentShipment.items?.length || 0;
      const matchCount = matchingDraft.items.length;
      // If matching shipment in database is strictly newer and has more items than current workstation state, synchronize workstation state
      if (matchCount > curCount) {
        setCurrentShipment(prev => {
          const merged = {
            ...matchingDraft,
            ...prev,
            items: matchingDraft.items,
            total_boxes: matchingDraft.total_boxes || prev.total_boxes || 1,
            declared_value: matchingDraft.declared_value || prev.declared_value,
            carrier: matchingDraft.carrier || prev.carrier,
            shipping_mode: matchingDraft.shipping_mode || prev.shipping_mode,
            courier: matchingDraft.courier || prev.courier,
            transfer_slip_number: matchingDraft.transfer_slip_number || prev.transfer_slip_number,
            updated_at: matchingDraft.updated_at || new Date().toISOString()
          };
          try {
            localStorage.setItem(userDraftStorageKey, JSON.stringify(merged));
            localStorage.setItem('mdc_active_pack_draft', JSON.stringify(merged));
          } catch (e) {}
          return merged;
        });
        if (matchingDraft.site_id) {
          setSelectedSiteId(matchingDraft.site_id);
        }
      }
    }
  }, [shipments, currentShipment, userDraftStorageKey]);

  // Auto-migrate obsolete 'Sea' freight mode to Land or Air
  useEffect(() => {
    if (currentShipment?.shipping_mode === 'Sea') {
      const isLite = String(currentShipment.carrier || currentShipment.courier || '').toLowerCase().includes('lite express');
      const fallbackMode = detectRecommendedShippingMode(currentShipment.items || []);
      setCurrentShipment(prev => {
        if (prev.shipping_mode !== 'Sea') return prev;
        const newCarrier = isLite ? formatCourierWithMode('Lite Express', fallbackMode) : prev.carrier;
        return {
          ...prev,
          shipping_mode: fallbackMode,
          carrier: newCarrier,
          courier: newCarrier
        };
      });
    }
  }, [currentShipment?.shipping_mode, currentShipment?.items, currentShipment?.carrier, currentShipment?.courier]);

  // Live Packing Presence & Draft Sync: broadcast current user's active packing station to peers
  const currentItems = useMemo(() => currentShipment?.items || [], [currentShipment]);
  const currentItemsRef = useRef(currentItems);
  useEffect(() => {
    currentItemsRef.current = currentItems;
  }, [currentItems]);

  // Request other active packing stations when mounting
  useEffect(() => {
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        const bus = new BroadcastChannel('mdc_sync_bus');
        bus.postMessage({ type: 'REQUEST_PACKING_STATIONS', timestamp: Date.now() });
        bus.close();
      }
    } catch (e) {}
  }, []);

  // Auto-synchronize and reconcile active drafts against completed shipments on initial mount (silent background operation)
  const hasMountedSyncRef = useRef(false);
  useEffect(() => {
    if (!hasMountedSyncRef.current && typeof reconcileCompletedDrafts === 'function') {
      hasMountedSyncRef.current = true;
      reconcileCompletedDrafts(null, { silent: true });
    }
  }, [reconcileCompletedDrafts]);

  const sendPresence = useCallback((isPacking = true, explicitItems = null) => {
    if (!currentUser || !broadcastPackingPresence) return;
    const itemsToSend = explicitItems !== null ? explicitItems : (currentItemsRef.current || []);
    broadcastPackingPresence({
      userId: currentUser.id || 'user',
      userName: currentUser.fullName || currentUser.name || 'Warehouse Staff',
      userEmail: currentUser.email || '',
      siteId: selectedSiteId,
      siteCode: selectedSite?.code || '',
      siteName: selectedSite?.name || '',
      itemCount: itemsToSend.length,
      items: itemsToSend,
      isPacking
    });
  }, [currentUser, selectedSiteId, selectedSite?.code, selectedSite?.name, broadcastPackingPresence]);

  // Immediate presence broadcast when site or items change + 60s heartbeat (quota defense)
  useEffect(() => {
    sendPresence(true);
    const heartbeatInterval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        sendPresence(true);
      }
    }, 60000);

    return () => {
      clearInterval(heartbeatInterval);
      sendPresence(false, []);
    };
  }, [sendPresence]);

  const [serialInput, setSerialInput] = useState('');
  const [scanResult, setScanResult] = useState(null);
  const [manifestSearch, setManifestSearch] = useState('');

  // Auto-Add on Scan Toggle state with localStorage persistence
  const [autoAdd, setAutoAdd] = useState(() => {
    try {
      const saved = localStorage.getItem('mdc_pack_auto_add');
      return saved !== null ? saved === 'true' : true;
    } catch (e) {
      return true;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('mdc_pack_auto_add', String(autoAdd));
    } catch (e) {}
  }, [autoAdd]);

  // Auto-highlight helper: selects entered text so scanning next barcode overwrites without clicking "X"
  const highlightSerialInput = (valToHighlight = null) => {
    if (valToHighlight !== null) {
      setSerialInput(valToHighlight);
    }
    setTimeout(() => {
      if (serialInputRef.current) {
        serialInputRef.current.focus();
        serialInputRef.current.select();
      }
    }, 20);
  };

  // Clear Confirmation Modal State
  const [isClearModalOpen, setIsClearModalOpen] = useState(false);

  // Import Modal State
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [parsedBatch, setParsedBatch] = useState(null);
  const [importFilter, setImportFilter] = useState('ALL'); // 'ALL' | 'VALID' | 'NOT_FOUND'
  const [importMode, setImportMode] = useState('replace'); // 'replace' | 'append'

  const serialInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const autoPackTimerRef = useRef(null);
  const isPackingRef = useRef(false);
  const sessionPackedSerialsRef = useRef(new Set());
  const currentShipmentRef = useRef(currentShipment);

  useEffect(() => {
    currentShipmentRef.current = currentShipment;
    const newSet = new Set();
    (currentShipment?.items || []).forEach(it => {
      const s = cleanSerialNumberInput(it.serial_number || it.serialNumber);
      if (s) newSet.add(s);
    });
    sessionPackedSerialsRef.current = newSet;
  }, [currentShipment]);

  useEffect(() => {
    return () => {
      if (autoPackTimerRef.current) {
        clearTimeout(autoPackTimerRef.current);
      }
    };
  }, []);

  // Total Declared Value = sum of (part price × 100 PHP)
  const shipmentItems = currentShipment?.items;
  const totalDeclaredValuePHP = useMemo(() => {
    const items = shipmentItems;
    if (!items || items.length === 0) return 0;
    return calculateDeclaredValuePHP(items, parts);
  }, [shipmentItems, parts]);

  // Auto-focus Serial Number input on mount
  useEffect(() => {
    serialInputRef.current?.focus();
  }, []);

  // Update shipment when site changes (auto-select Courier: Lalamove for MM, Lite Express for provincial)
  const handleSiteChange = (newSiteId) => {
    setSelectedSiteId(newSiteId);
    const siteObj = sites.find(s => s.id === newSiteId || s.code === newSiteId);
    const isMM = resolveSafeRegion(siteObj?.code, siteObj?.region) === 'Metro Manila';
    const autoCourier = isMM ? 'Lalamove' : 'Lite Express';

    setCurrentShipment(prev => {
      const isUtility = prev.carrier === 'Utility';
      const isWarehouse = prev.carrier === 'Warehouse';
      const baseCourier = isUtility ? 'Utility' : (isWarehouse ? 'Warehouse' : autoCourier);
      const isLite = baseCourier.toLowerCase().includes('lite express');
      const resolvedMode = isLite ? (prev.shipping_mode || detectRecommendedShippingMode(prev.items)) : '';
      const finalCourier = isLite ? formatCourierWithMode('Lite Express', resolvedMode) : baseCourier;

      return {
        ...prev,
        site_id: siteObj?.id || newSiteId,
        site_code: siteObj?.code || prev.site_code,
        site_name: siteObj?.name || prev.site_name,
        carrier: finalCourier,
        courier: finalCourier,
        shipping_mode: resolvedMode,
        receiving_signature: resolveSiteBranchCode(siteObj, prev),
        pickup_by_name: isUtility ? 'Utility' : prev.pickup_by_name
      };
    });
  };

  // Handler for Courier selection changes (auto-set Pickup By: Utility when Utility selected)
  const handleCourierChange = (newCourier) => {
    const isLite = String(newCourier).toLowerCase().includes('lite express');
    setCurrentShipment(prev => {
      const resolvedMode = isLite ? (prev.shipping_mode || detectRecommendedShippingMode(prev.items)) : '';
      const finalCourier = isLite ? formatCourierWithMode('Lite Express', resolvedMode) : newCourier;
      return {
        ...prev,
        carrier: finalCourier,
        courier: finalCourier,
        shipping_mode: resolvedMode,
        pickup_by_name: newCourier === 'Utility' ? 'Utility' : (prev.pickup_by_name === 'Utility' ? '' : prev.pickup_by_name)
      };
    });
  };

  // Handler for Lite Express freight mode selection (Air vs. Land)
  const handleShippingModeChange = (newMode) => {
    setCurrentShipment(prev => {
      const finalCourier = formatCourierWithMode('Lite Express', newMode);
      return {
        ...prev,
        shipping_mode: newMode,
        carrier: finalCourier,
        courier: finalCourier
      };
    });
    showToast(`Courier freight mode set to Lite Express (${newMode})`, 'info');
  };

  // Filtered sites for Pop-up Modal
  const availableRegions = useMemo(() => {
    const set = new Set(serviceSites.map(s => s.region || 'Metro Manila'));
    return ['ALL', ...Array.from(set)];
  }, [serviceSites]);

  const filteredServiceSites = useMemo(() => {
    return serviceSites.filter(site => {
      if (siteRegionFilter !== 'ALL' && (site.region || 'Metro Manila') !== siteRegionFilter) {
        return false;
      }
      if (siteSearchQuery.trim()) {
        const q = siteSearchQuery.toLowerCase().trim();
        const code = (site.code || '').toLowerCase();
        const name = (site.name || '').toLowerCase();
        const region = (site.region || '').toLowerCase();
        const addr = (site.address || site.full_address || '').toLowerCase();
        const contact = (site.contact_person || '').toLowerCase();
        const shipTo = (site.ship_to || '').toLowerCase();
        return code.includes(q) || name.includes(q) || region.includes(q) || addr.includes(q) || contact.includes(q) || shipTo.includes(q);
      }
      return true;
    });
  }, [serviceSites, siteRegionFilter, siteSearchQuery]);

  const handleSelectSiteFromModal = (site) => {
    handleSiteChange(site.id);
    setSiteSearchQuery('');
    setIsSiteModalOpen(false);
    showToast(`Destination branch set to ${site.code} (${site.name})`, 'success');
  };

  // Packed serial numbers in active draft set for O(1) deduplication
  const packedSerialsSet = useMemo(() => {
    const set = new Set();
    const items = currentShipment?.items || [];
    items.forEach(it => {
      const s = cleanSerialNumberInput(it.serial_number || it.serialNumber);
      if (s) set.add(s);
    });
    return set;
  }, [currentShipment]);

  // Map of serial numbers reserved by OTHER active packing stations across concurrent users
  const otherUsersReservedSerialsMap = useMemo(() => {
    const map = new Map();
    const myId = currentUser?.id || 'user';
    const now = Date.now();

    Object.values(activePackingStations || {}).forEach(st => {
      if (!st || st.userId === myId || st.isPacking === false) return;
      if (now - (st.timestamp || 0) > 60000) return;

      if (Array.isArray(st.items)) {
        st.items.forEach(it => {
          const raw = it.serial_number || it.serialNumber || (typeof it === 'string' ? it : '');
          const s = cleanSerialNumberInput(raw);
          if (s) {
            map.set(s, {
              userId: st.userId,
              userName: st.userName || 'Other Station',
              siteCode: st.siteCode || st.siteName || 'Other Branch',
              boxNumber: it.box_number || 1
            });
          }
        });
      }
    });
    return map;
  }, [activePackingStations, currentUser?.id]);

  // Reliable Available Stock Calculation (synchronized with DC Stock Records & System Dashboard)
  const availableStockUnits = useMemo(() => {
    const canonicalDcUnits = filterAvailableDcInStockUnits({
      inventoryUnits,
      activePackDraft: currentShipment,
      shipments,
      sites
    });

    return canonicalDcUnits.filter(u => {
      const cleanSerial = cleanSerialNumberInput(u.serial_number);
      if (!cleanSerial) return false;
      if (packedSerialsSet.has(cleanSerial)) return false;
      if (otherUsersReservedSerialsMap.has(cleanSerial)) return false;
      return true;
    });
  }, [inventoryUnits, currentShipment, shipments, sites, packedSerialsSet, otherUsersReservedSerialsMap]);

  // Shipped Part Override Modal State (for parts returned to DC & reassigned to a new Packing List)
  const [packOverrideModalState, setPackOverrideModalState] = useState(null);
  const [packOverrideReason, setPackOverrideReason] = useState('Returned to DC — Reassigned to New Site');

  const openPackOverrideModal = useCallback((candidate) => {
    if (!candidate) return;
    if (autoPackTimerRef.current) {
      clearTimeout(autoPackTimerRef.current);
      autoPackTimerRef.current = null;
    }
    const defaultReason = candidate.manifest_ref
      ? `Returned to DC from ${candidate.previous_site_code || 'Site'} (${candidate.manifest_ref}) — Reassigned to ${selectedSite?.code || 'New Site'}`
      : `Returned to DC — Reassigned to ${selectedSite?.code || 'New Site'}`;
    setPackOverrideReason(defaultReason);
    setPackOverrideModalState(candidate);
  }, [selectedSite?.code]);

  // Unified Serial-Based Auto-Pack Engine (Instant Match & Pack on Scan or Paste)
  // This command reads mutable scanner/draft refs so it always uses live state.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const packUnitBySerial = (targetSerialInput, options = {}) => {
    const {
      allowOverride = false,
      overrideReason = null,
      previousManifestRef = null,
      previousSiteCode = null,
      fallbackUnit = null
    } = options;

    const rawInput = String(targetSerialInput !== undefined ? targetSerialInput : (serialInputRef.current?.value || serialInput || '')).trim();
    const cleanSerial = extractSerialNumber(rawInput);
    if (!cleanSerial) {
      setScanResult({ type: 'error', message: 'Please scan or paste a Serial Number.' });
      highlightSerialInput('');
      return { success: false, error: 'Empty serial number' };
    }

    if (!selectedSiteId || !selectedSite) {
      barcodeAudio?.playError?.();
      showToast('Please select a destination site first before packing parts.', 'warning');
      setIsSiteModalOpen(true);
      setScanResult({ type: 'error', message: 'Destination site required. Please select a destination branch first.' });
      return { success: false, error: 'Destination site required' };
    }

    // Security Check: Alert if entered value is an Apple Part Number (e.g. 661-xxxxx) instead of a serial
    if (/^(?:ZP|PP|Z|1P|P)?66[0-9]-?\d{4,6}$/i.test(cleanSerial) || /^\d{3}-\d{4,6}$/.test(cleanSerial)) {
      barcodeAudio?.playError?.();
      const msg = `"${cleanSerial}" is an Apple Part Number (P/N), not a Serial Number. Please scan the part's unique Serial Number (S/N).`;
      setScanResult({ type: 'error', message: msg, isNotSerial: true });
      showToast(msg, 'warning');
      highlightSerialInput(cleanSerial);
      return { success: false, error: 'Part Number scanned instead of Serial Number' };
    }

    // Security Check: Alert if entered value has invalid characters or is too short to be an Apple serial
    if (/[^A-Z0-9]/i.test(cleanSerial) || cleanSerial.length < 8) {
      barcodeAudio?.playError?.();
      const msg = `"${cleanSerial}" is not a valid Apple Serial Number. Please scan the component's unique Serial Number barcode (S/N).`;
      setScanResult({ type: 'error', message: msg, isNotSerial: true });
      showToast(msg, 'warning');
      highlightSerialInput(cleanSerial);
      return { success: false, error: 'Invalid serial format' };
    }

    // 1. Duplicate check in active draft
    if (packedSerialsSet.has(cleanSerial) || sessionPackedSerialsRef.current.has(cleanSerial)) {
      barcodeAudio?.playError?.();
      const activeItems = currentShipmentRef.current?.items || currentShipment?.items || [];
      const alreadyPackedItem = activeItems.find(it => cleanSerialNumberInput(it.serial_number || it.serialNumber) === cleanSerial);
      const boxMsg = alreadyPackedItem?.box_number ? `in Box #${alreadyPackedItem.box_number}` : 'in this shipment';
      setScanResult({
        type: 'error',
        message: `Duplicate Protection: Unit #${cleanSerial} is already packed ${boxMsg}.`
      });
      showToast(`Duplicate: #${cleanSerial} is already packed ${boxMsg}`, 'warning');
      highlightSerialInput(cleanSerial);
      return { success: false, error: 'Already packed' };
    }

    // 1.5 Conflict check against other concurrent users' packing stations
    if (otherUsersReservedSerialsMap.has(cleanSerial)) {
      barcodeAudio?.playError?.();
      const reserved = otherUsersReservedSerialsMap.get(cleanSerial);
      const conflictMsg = `Station Conflict: Unit #${cleanSerial} is currently being packed by ${reserved.userName} for ${reserved.siteCode}.`;
      setScanResult({
        type: 'error',
        message: conflictMsg
      });
      showToast(conflictMsg, 'error');
      highlightSerialInput(cleanSerial);
      return { success: false, error: conflictMsg };
    }

    // Lookup matching unit in Available DC Stock or Global Inventory
    const matchingUnit = (availableStockUnits || []).find(u => {
      const uClean = cleanSerialNumberInput(u.serial_number);
      const uRaw = String(u.serial_number || '').trim().toUpperCase();
      return uClean === cleanSerial || uRaw === cleanSerial;
    });

    const anyUnit = (inventoryUnits || []).find(u => {
      const uClean = cleanSerialNumberInput(u.serial_number);
      const uRaw = String(u.serial_number || '').trim().toUpperCase();
      return uClean === cleanSerial || uRaw === cleanSerial;
    });

    // 1.8 Conflict check against other saved/finalized shipments
    const conflictingShipment = (shipments || []).find(sh => {
      if (!sh || sh.status === 'cancelled' || !Array.isArray(sh.items)) return false;
      if (sh.id === currentShipment?.id || (sh.invoice_ref && currentShipment?.invoice_ref && sh.invoice_ref.trim().toUpperCase() === currentShipment.invoice_ref.trim().toUpperCase())) return false;
      return sh.items.some(it => cleanSerialNumberInput(it.serial_number || it.serialNumber) === cleanSerial);
    });

    if (conflictingShipment && !allowOverride) {
      barcodeAudio?.playError?.();
      const ref = conflictingShipment.invoice_ref || conflictingShipment.shipment_number || 'another manifest';
      const isShipped = conflictingShipment.status === 'shipped' || conflictingShipment.status === 'received_confirmed';
      const statusLabel = isShipped ? 'already shipped/delivered' : 'already packed in manifest';
      const conflictingItem = (conflictingShipment.items || []).find(it => cleanSerialNumberInput(it.serial_number || it.serialNumber) === cleanSerial);
      const prevSiteObj = (sites || []).find(s =>
        s.id === conflictingShipment.site_id ||
        s.code === conflictingShipment.site_code ||
        s.name === conflictingShipment.site_name ||
        s.name === conflictingShipment.destination_site_name
      );
      const prevSiteCode = prevSiteObj?.code || conflictingShipment.site_code || conflictingShipment.destination_site_code || 'Branch Site';
      const prevSiteName = prevSiteObj?.name || conflictingShipment.site_name || conflictingShipment.destination_site_name || 'Service Partner Site';
      const unitInfo = matchingUnit || anyUnit || conflictingItem || {
        part_number: conflictingItem?.part_number || 'UNKNOWN',
        description: conflictingItem?.description || 'Apple Genuine Part',
        serial_number: cleanSerial
      };
      const candidate = {
        serial_number: cleanSerial,
        part_number: unitInfo.part_number || conflictingItem?.part_number || 'N/A',
        description: unitInfo.description || conflictingItem?.description || 'Apple Genuine Service Part',
        manifest_ref: ref,
        shipment_id: conflictingShipment.id,
        shipment_status: conflictingShipment.status || 'shipped',
        shipment_date: conflictingShipment.shipment_date || conflictingShipment.created_date || (conflictingShipment.created_at ? new Date(conflictingShipment.created_at).toLocaleDateString('en-US') : 'N/A'),
        previous_site_code: prevSiteCode,
        previous_site_name: prevSiteName,
        carrier: conflictingShipment.carrier || conflictingShipment.courier || 'Standard Freight',
        tracking_number: conflictingShipment.tracking_number || '',
        assignment: unitInfo.intake_assignment || unitInfo.notes || 'Transfer Parts',
        in_dc_stock: Boolean(matchingUnit),
        unitInfo
      };
      const msg = `Manifest Conflict: Unit #${cleanSerial} is ${statusLabel} (${ref} → ${prevSiteCode}). Use "Override" if returned to DC for reassignment.`;
      setScanResult({
        type: 'error',
        message: msg,
        overrideCandidate: candidate
      });
      openPackOverrideModal(candidate);
      highlightSerialInput(cleanSerial);
      return { success: false, error: msg };
    }

    // 2. Check Available DC Stock (or trigger Override if unit is assigned to a branch / marked shipped)
    const effectiveUnit = matchingUnit || (allowOverride ? (anyUnit || fallbackUnit) : null);

    if (!effectiveUnit) {
      barcodeAudio?.playError?.();
      let errMsg = `Stock Error: Serial #${cleanSerial} not found in DC inventory records.`;
      if (anyUnit) {
        const isDc = anyUnit.current_site_id === 'site-dc' || anyUnit.site_code === 'DC-MDC' || anyUnit.site_code === 'DC' || (!anyUnit.current_site_id && !anyUnit.site_code);
        const prevSiteObj = (sites || []).find(s => s.id === (anyUnit.current_site_id || anyUnit.destination_site_id) || s.code === anyUnit.site_code);
        const prevSiteCode = prevSiteObj?.code || anyUnit.site_code || 'Branch Site';
        const prevSiteName = prevSiteObj?.name || anyUnit.site_name || 'Service Partner Site';

        if (!isDc) {
          errMsg = `Unavailable: Unit #${cleanSerial} is assigned to branch ${prevSiteCode} (${prevSiteName}). Use "Override" to transfer/reassign.`;
        } else if (anyUnit.status && anyUnit.status !== 'in_stock' && anyUnit.status !== 'allocated') {
          errMsg = `Unavailable: Unit #${cleanSerial} is currently marked "${anyUnit.status}". Use "Override" if returned to DC.`;
        } else {
          errMsg = `Unavailable: Unit #${cleanSerial} is not currently available for packing in DC.`;
        }

        const candidate = {
          serial_number: cleanSerial,
          part_number: anyUnit.part_number || 'N/A',
          description: anyUnit.description || 'Apple Genuine Service Part',
          manifest_ref: anyUnit.previous_manifest_ref || anyUnit.shipment_number || 'Branch Stock Record',
          shipment_status: anyUnit.status || 'shipped',
          shipment_date: anyUnit.shipped_at ? new Date(anyUnit.shipped_at).toLocaleDateString('en-US') : (anyUnit.received_at ? new Date(anyUnit.received_at).toLocaleDateString('en-US') : 'N/A'),
          previous_site_code: prevSiteCode,
          previous_site_name: prevSiteName,
          carrier: '',
          tracking_number: '',
          assignment: anyUnit.intake_assignment || anyUnit.notes || 'Transfer Parts',
          in_dc_stock: isDc,
          unitInfo: anyUnit
        };

        setScanResult({
          type: 'error',
          message: errMsg,
          overrideCandidate: candidate
        });
        openPackOverrideModal(candidate);
        highlightSerialInput(cleanSerial);
        return { success: false, error: errMsg };
      }

      setScanResult({
        type: 'error',
        message: errMsg
      });
      showToast(errMsg, 'error');
      highlightSerialInput(cleanSerial);
      return { success: false, error: errMsg };
    }

    // 3. Execute Pack (with optional Override)
    markLocalDraftEdit();
    sessionPackedSerialsRef.current.add(cleanSerial);

    const res = addScanOutUnit({
      shipmentId: currentShipment.id,
      siteId: selectedSiteId,
      partNumber: effectiveUnit.part_number,
      serialNumber: effectiveUnit.serial_number || cleanSerial,
      boxNumber: boxNumber,
      allowOverride,
      overrideReason,
      previousManifestRef,
      previousSiteCode,
      fallbackUnit: effectiveUnit
    });

    if (res.success) {
      barcodeAudio?.playSuccess?.();
      setPackOverrideModalState(null);
      const overrideLabel = allowOverride
        ? ` [Override Reassigned${previousManifestRef ? ` from ${previousManifestRef}` : ''}]`
        : '';
      setScanResult({
        type: 'success',
        message: `${allowOverride ? 'Override Packed' : 'Auto-Packed'}: ${res.item.description || effectiveUnit.description || 'Part'} (SN: ${cleanSerial})${overrideLabel} → Box ${boxNumber}`
      });
      showToast(`Packed ${effectiveUnit.part_number} (${cleanSerial})${allowOverride ? ' [Override]' : ''} into Box #${boxNumber}`, 'success');

      setCurrentShipment(prev => {
        const prevItems = prev.items || [];
        const nextItems = prevItems.some(it => cleanSerialNumberInput(it.serial_number || it.serialNumber) === cleanSerial)
          ? prevItems
          : [...prevItems, res.item];
        const isLite = String(prev.carrier || prev.courier || '').toLowerCase().includes('lite express');
        const hasBatt = hasBatteryItem(nextItems);
        let nextMode = prev.shipping_mode;
        if (isLite) {
          if (hasBatt && prev.shipping_mode !== 'Land') {
            nextMode = 'Land';
            showToast('Battery detected: Freight mode automatically switched to Land Cargo for compliance.', 'info');
          } else if (!nextMode || nextMode === 'Sea') {
            nextMode = hasBatt ? 'Land' : 'Air';
          }
        }
        const nextCarrier = isLite ? formatCourierWithMode('Lite Express', nextMode) : prev.carrier;

        const updatedDraft = {
          ...prev,
          site_id: prev.site_id || selectedSiteId,
          items: nextItems,
          carrier: nextCarrier,
          courier: nextCarrier,
          shipping_mode: isLite ? nextMode : prev.shipping_mode,
          updated_at: new Date().toISOString()
        };
        currentShipmentRef.current = updatedDraft;
        try {
          localStorage.setItem(userDraftStorageKey, JSON.stringify(updatedDraft));
          localStorage.setItem('mdc_active_pack_draft', JSON.stringify(updatedDraft));
        } catch (e) {}
        sendPresence(true, updatedDraft.items);
        return updatedDraft;
      });

      setSerialInput('');
      if (serialInputRef.current) {
        serialInputRef.current.value = '';
        serialInputRef.current.focus();
      }
      return { success: true, item: res.item };
    } else {
      sessionPackedSerialsRef.current.delete(cleanSerial);
      barcodeAudio?.playError?.();
      setScanResult({
        type: 'error',
        message: res.error || 'Failed to pack unit'
      });
      highlightSerialInput(cleanSerial);
      return { success: false, error: res.error };
    }
  };

  // Safe Auto-Pack execution wrapper with double-scan debouncing protection
  const executeAutoPack = useCallback((candidateVal) => {
    if (isPackingRef.current) return;
    isPackingRef.current = true;

    if (autoPackTimerRef.current) {
      clearTimeout(autoPackTimerRef.current);
      autoPackTimerRef.current = null;
    }

    try {
      const raw = candidateVal !== undefined ? candidateVal : (serialInputRef.current?.value || serialInput);
      packUnitBySerial(raw);
    } finally {
      // 120ms safety guard window to absorb any trailing keystroke/Enter event from physical scanner
      setTimeout(() => {
        isPackingRef.current = false;
      }, 120);
    }
  }, [packUnitBySerial, serialInput]);

  // Keyboard, Paste, and Scanner Input Handlers
  const handleSerialChange = (e) => {
    const val = e.target.value;
    setSerialInput(val);

    if (autoPackTimerRef.current) {
      clearTimeout(autoPackTimerRef.current);
      autoPackTimerRef.current = null;
    }

    // If Auto-Add toggle is OFF, do not auto-pack on typing/scanning. Wait for Enter or button click.
    if (!autoAdd) {
      return;
    }

    // Delimiter check: If scanner output includes newline or carriage return, trigger immediately
    if (val.includes('\n') || val.includes('\r')) {
      executeAutoPack(val);
      return;
    }

    const cleanCandidate = extractSerialNumber(val);
    if (!cleanCandidate) return;

    // Instant Match: If the scanned string already matches an in-stock DC unit, pack immediately with zero delay!
    const isDirectMatch = availableStockUnits.some(u => {
      const uClean = cleanSerialNumberInput(u.serial_number);
      return uClean === cleanCandidate || String(u.serial_number || '').trim().toUpperCase() === cleanCandidate;
    });

    if (isDirectMatch) {
      executeAutoPack(cleanCandidate);
      return;
    }

    // Debounce fallback: Wait 220ms after last character input.
    // If input is at least 8 chars long and typing has ceased, attempt auto-pack
    // (This triggers auto-packing for scanners without Enter or triggers clear error messages / auto-highlighting)
    if (cleanCandidate.length >= 8) {
      autoPackTimerRef.current = setTimeout(() => {
        const latestVal = serialInputRef.current?.value || val;
        executeAutoPack(latestVal);
      }, 220);
    }
  };

  const handleSerialPaste = (e) => {
    const pasted = e.clipboardData?.getData('text');
    if (pasted) {
      const clean = pasted.trim();
      if (clean) {
        e.preventDefault();
        if (autoPackTimerRef.current) {
          clearTimeout(autoPackTimerRef.current);
          autoPackTimerRef.current = null;
        }
        setSerialInput(clean);
        executeAutoPack(clean);
      }
    }
  };

  const handleSerialKeyDown = (e) => {
    if (e.key === 'Enter' || e.keyCode === 13 || e.which === 13 || e.key === 'Tab' || e.keyCode === 9) {
      e.preventDefault();
      if (autoPackTimerRef.current) {
        clearTimeout(autoPackTimerRef.current);
        autoPackTimerRef.current = null;
      }
      const valToPack = (e.target.value || serialInputRef.current?.value || serialInput).trim();
      if (valToPack) {
        executeAutoPack(valToPack);
      }
    }
  };

  const executePackScan = () => {
    const val = (serialInputRef.current?.value || serialInput).trim();
    executeAutoPack(val);
  };

  // State for upgraded Available Stock Verification UI
  const [stockAssignmentTab, setStockAssignmentTab] = useState('ALL'); // 'ALL' | 'MDC_FORECASTING' | 'DC_CRBR' | 'SVNR'
  const [stockCategoryTab, setStockCategoryTab] = useState('ALL'); // 'ALL' | category code
  const [stockInspectUnit, setStockInspectUnit] = useState(null); // unit for detail modal
  const [copiedSerial, setCopiedSerial] = useState(null);

  const handleCopySerial = (serial) => {
    if (!serial) return;
    try {
      navigator.clipboard?.writeText(serial);
      setCopiedSerial(serial);
      showToast(`Copied serial #${serial} to clipboard`, 'info');
      setTimeout(() => setCopiedSerial(null), 2500);
    } catch (e) {}
  };

  const [copiedWaybill, setCopiedWaybill] = useState(null);

  const handleCopyWaybill = async (rawTracking) => {
    if (!rawTracking) return;
    const clean = String(rawTracking).replace(/^#\s*/, '').trim();
    if (!clean) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(clean);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = clean;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedWaybill(clean);
      showToast(`Copied Waybill #${clean} to clipboard!`, 'success');
      setTimeout(() => setCopiedWaybill(null), 2000);
    } catch (err) {
      console.error('Failed to copy waybill:', err);
      showToast('Failed to copy Waybill to clipboard', 'error');
    }
  };

  const [copiedTS, setCopiedTS] = useState(null);

  const handleCopyTS = async (rawTS) => {
    if (!rawTS) return;
    const clean = String(rawTS).replace(/^TS[:#\s-]*/i, '').trim();
    if (!clean) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(clean);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = clean;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedTS(clean);
      showToast(`Copied TS #${clean} to clipboard!`, 'success');
      setTimeout(() => setCopiedTS(null), 2000);
    } catch (err) {
      console.error('Failed to copy TS:', err);
      showToast('Failed to copy TS number to clipboard', 'error');
    }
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


  // Assignment counts for Available DC Stock Units
  const assignmentCounts = useMemo(() => {
    let forecasting = 0;
    let crbr = 0;
    let svnr = 0;
    let transferParts = 0;
    let cts = 0;

    (availableStockUnits || []).forEach(u => {
      if (isUnitCts(u)) cts++;
      else if (isUnitTransferParts(u)) transferParts++;
      else if (isUnitSvnr(u)) svnr++;
      else if (isUnitCrbr(u)) crbr++;
      else forecasting++;
    });

    return {
      all: availableStockUnits.length,
      forecasting,
      crbr,
      svnr,
      transferParts,
      cts
    };
  }, [availableStockUnits]);

  // Enrich available stock units with part catalog info and accurate Apple category classification
  const enrichedStockUnits = useMemo(() => {
    const partsMap = new Map((parts || []).map(p => [String(p.part_number || '').toUpperCase(), p]));
    const catMap = new Map((categories || []).map(c => [c.id, c]));

    return availableStockUnits.map(unit => {
      const pn = String(unit.part_number || '').toUpperCase();
      const partInfo = partsMap.get(pn);
      const desc = unit.description || partInfo?.description || 'Apple Genuine Service Part';
      const descLower = desc.toLowerCase();

      // Resolve true category from description first, then category_id mapping
      const isDisplay = descLower.includes('display') || descLower.includes('screen');
      const isBattery = descLower.includes('battery');
      const isCamera = descLower.includes('camera');
      const isBackGlass = descLower.includes('back glass') || descLower.includes('rear glass');
      const isMidSystem = descLower.includes('logic') || descLower.includes('mid system') || descLower.includes('rear system');

      const categoryObj = partInfo?.category_id ? catMap.get(partInfo.category_id) : null;
      let categoryName = 'General';
      let categoryCode = 'GENERAL';

      if (isDisplay) {
        categoryName = 'Display';
        categoryCode = 'DISPLAY';
      } else if (isBattery) {
        categoryName = 'Battery';
        categoryCode = 'BATTERY';
      } else if (isCamera) {
        categoryName = 'Camera';
        categoryCode = 'CAMERA';
      } else if (isBackGlass) {
        categoryName = 'Back Glass';
        categoryCode = 'BACK_GLASS';
      } else if (isMidSystem) {
        categoryName = 'Logic / Mid System';
        categoryCode = 'MID_REAR';
      } else if (categoryObj?.name) {
        categoryName = categoryObj.name;
        categoryCode = categoryObj.code || 'GENERAL';
      } else if (pn.startsWith('661-')) {
        categoryName = 'Apple Part';
        categoryCode = 'APPLE_PART';
      }

      const iphoneModel = partInfo?.iphone_model || unit.iphone_model || '';

      return {
        ...unit,
        description: desc,
        iphone_model: iphoneModel,
        category_name: categoryName,
        category_code: categoryCode,
        stocking_price: partInfo?.stocking_price || unit.stocking_price || (isDisplay ? 329 : isBattery ? 99 : 50)
      };
    });
  }, [availableStockUnits, parts, categories]);

  // Lookup map to hydrate CTS metadata onto packed draft items (including drafts packed before CTS carry-over)
  const inventoryBySerialMap = useMemo(() => {
    const map = new Map();
    (inventoryUnits || []).forEach(u => {
      const s = cleanSerialNumberInput(u?.serial_number || u?.serialNumber || '');
      if (s) map.set(s, u);
    });
    return map;
  }, [inventoryUnits]);

  const hydrateCtsItems = useCallback((rawItems = []) => {
    return (rawItems || []).map(it => {
      if (!it) return it;
      const sn = cleanSerialNumberInput(it.serial_number || it.serialNumber || '');
      const invUnit = sn ? inventoryBySerialMap.get(sn) : null;
      const isCts =
        Boolean(it.is_cts) ||
        isUnitCts(it) ||
        (invUnit && isUnitCts(invUnit)) ||
        Boolean(it.cts_repair_id || it.cts_co_number || it.cts_ar_number || it.cts_stock_type || it.cts_origin_site) ||
        Boolean(invUnit && (invUnit.cts_repair_id || invUnit.cts_co_number || invUnit.cts_ar_number || invUnit.cts_stock_type || invUnit.cts_origin_site));
      if (!isCts) return it;
      return {
        ...it,
        is_cts: true,
        intake_assignment: it.intake_assignment || invUnit?.intake_assignment || 'CTS - Convert to Stock',
        cts_model: it.cts_model || invUnit?.cts_model || invUnit?.iphone_model || null,
        cts_repair_id: it.cts_repair_id || invUnit?.cts_repair_id || null,
        cts_co_number: it.cts_co_number || invUnit?.cts_co_number || null,
        cts_ar_number: it.cts_ar_number || invUnit?.cts_ar_number || null,
        cts_stock_type: it.cts_stock_type || invUnit?.cts_stock_type || null,
        cts_origin_site: it.cts_origin_site || invUnit?.cts_origin_site || null,
        cts_received_date: it.cts_received_date || invUnit?.cts_received_date || (invUnit?.received_at ? String(invUnit.received_at).slice(0, 10) : null),
        cts_part_description: it.cts_part_description || invUnit?.cts_part_description || it.description || null
      };
    });
  }, [inventoryBySerialMap]);

  // Automatically sync CTS Site-to-Site Transfer remarks whenever packed items or destination site changes
  useEffect(() => {
    const hydrated = hydrateCtsItems(currentShipment.items || []);
    const ctsItems = hydrated.filter(it => Boolean(it?.is_cts || isUnitCts(it)));

    if (ctsItems.length > 0 && selectedSite) {
      setCurrentShipment(prev => {
        if (!isAutoManagedRemarks(prev.remarks)) return prev;
        const nextRemarks = buildCtsTransferRemarks(selectedSite, prev.remarks);
        if (!nextRemarks || prev.remarks === nextRemarks) return prev;
        return { ...prev, remarks: nextRemarks };
      });
    } else if (ctsItems.length === 0) {
      setCurrentShipment(prev => {
        if (/^This is a CTS Site-to-Site Transfer from .*? to .+\.?$/i.test(String(prev.remarks || '').trim())) {
          return { ...prev, remarks: 'KGB PARTS' };
        }
        return prev;
      });
    }
  }, [currentShipment.items, selectedSite, hydrateCtsItems]);

  // Automatically append/update destination site code on standard DCOWNED# invoice references (e.g. DCOWNED#122726A_BHS)
  useEffect(() => {
    setCurrentShipment(prev => {
      if (!prev?.invoice_ref) return prev;
      const updatedRef = applySiteCodeToInvoiceRef(prev.invoice_ref, selectedSite, prev);
      if (updatedRef === prev.invoice_ref) return prev;
      return {
        ...prev,
        invoice_ref: updatedRef
      };
    });
  }, [selectedSite]);

  // Filtered Stock Units based on Assignment, Category & Search
  const filteredStockUnits = useMemo(() => {
    return enrichedStockUnits.filter(u => {
      // 1. Assignment Tab Filter
      if (stockAssignmentTab === 'MDC_FORECASTING' && !isUnitForecasting(u)) return false;
      if (stockAssignmentTab === 'DC_CRBR' && !isUnitCrbr(u)) return false;
      if (stockAssignmentTab === 'SVNR' && !isUnitSvnr(u)) return false;
      if (stockAssignmentTab === 'TRANSFER_PARTS' && !isUnitTransferParts(u)) return false;
      if (stockAssignmentTab === 'CTS' && !isUnitCts(u)) return false;

      // 2. Sub-Category filter
      if (stockCategoryTab !== 'ALL') {
        const targetCode = stockCategoryTab.toUpperCase();
        const uCode = (u.category_code || '').toUpperCase();
        const uName = (u.category_name || '').toUpperCase();
        if (uCode !== targetCode && !uName.includes(targetCode)) {
          return false;
        }
      }

      return true;
    });
  }, [enrichedStockUnits, stockAssignmentTab, stockCategoryTab]);

  const uniquePartTypesCount = useMemo(() => {
    const set = new Set(availableStockUnits.map(u => (u.part_number || '').toUpperCase()));
    return set.size;
  }, [availableStockUnits]);

  // Filter only Drafts / Pending manifests for clean workstation UI (historical/shipped manifests reside in Shipments & Packing Lists)
  const draftShipments = useMemo(() => {
    return (shipments || []).filter(s => {
      if (!s || !Array.isArray(s.items) || s.items.length === 0) return false;
      const st = String(s.status || '').toLowerCase().trim();
      if (st === 'shipped' || st === 'received_confirmed' || st === 'delivered' || s.is_superseded || st === 'completed_superseded') {
        return false;
      }
      if (isDraftSupersededOrFulfilled(s, shipments, sites)) {
        return false;
      }
      return st === 'draft' || st === 'pending_pickup' || st === 'ready_for_pickup' || st === 'packing' || st === 'in_progress' || st === 'saved' || !st;
    });
  }, [shipments, sites]);

  const handleSimulatePack = (unit, e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (!unit || !unit.serial_number) return;
    packUnitBySerial(unit.serial_number);
  };

  // --- XLSX / CSV File Import Handling ---
  const handleFileSelect = async (file) => {
    if (!file) return;
    if (!selectedSiteId || !selectedSite) {
      showToast('Please select a destination site first before importing packing lists.', 'warning');
      setIsSiteModalOpen(true);
      return;
    }
    setIsParsing(true);
    try {
      const res = await parseScanOutPartsFile(file, inventoryUnits, sites, selectedSiteId, {
        activeDraftItems: currentShipment?.items || [],
        currentShipmentId: currentShipment?.id
      });
      if (res.success) {
        setParsedBatch(res);
        // Default to 'replace' if draft already has items, otherwise 'append'
        setImportMode((currentShipment?.items && currentShipment.items.length > 0) ? 'replace' : 'append');
        showToast(`Parsed ${res.summary.total} rows (${res.summary.valid} ready to pack)`, 'info');
      } else {
        showToast(res.error || 'Failed to parse pack file', 'error');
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

  const handleDownloadTemplate = (format) => {
    downloadScanOutTemplate(format, sites, inventoryUnits);
    showToast(`Downloaded Scan-Out template (${format.toUpperCase()})`, 'info');
  };

  const handleConfirmBatchPack = async () => {
    if (!parsedBatch || !parsedBatch.items) return;

    const validItems = parsedBatch.items.filter(it => it.status === 'VALID');
    if (validItems.length === 0) {
      showToast('No valid parts ready to pack.', 'error');
      return;
    }

    markLocalDraftEdit();

    // If replace mode: restore removed parts back to DC stock
    if (importMode === 'replace' && currentShipment.items && currentShipment.items.length > 0) {
      const validSerialsSet = new Set(validItems.map(it => (it.serialNumber || it.serial_number || '').trim().toUpperCase()));
      const itemsToRestore = currentShipment.items.filter(it => {
        const s = (it.serial_number || it.serialNumber || '').trim().toUpperCase();
        return s && !validSerialsSet.has(s);
      });
      if (itemsToRestore.length > 0) {
        await clearShipmentDraftItems(currentShipment.id, itemsToRestore);
      }
    }

    const res = batchAddScanOutUnits({
      shipmentId: currentShipment.id,
      siteId: selectedSiteId,
      items: validItems
    });

    if (res.success) {
      const updatedDraft = {
        ...currentShipment,
        items: importMode === 'replace'
          ? (res.items || validItems)
          : [...(currentShipment.items || []), ...(res.items || [])],
        updated_at: new Date().toISOString()
      };
      setCurrentShipment(updatedDraft);
      sendPresence(true, updatedDraft.items);

      setScanResult({
        type: 'success',
        message: `[BATCH PACK COMPLETE] ${importMode === 'replace' ? 'Replaced draft with' : 'Packed'} ${res.count || (res.items || []).length} units from "${parsedBatch.fileName}" into Manifest ${currentShipment.invoice_ref}!`
      });

      setParsedBatch(null);
      setIsImportModalOpen(false);
      serialInputRef.current?.focus();
    } else {
      showToast(res.error || 'Batch pack failed', 'error');
    }
  };

  // --- Safe Individual Item Removal (returns part to DC stock) ---
  const handleRemoveItem = (serialNumber) => {
    const cleanSerial = cleanSerialNumberInput(serialNumber);
    if (!cleanSerial) return;

    markLocalDraftEdit();
    sessionPackedSerialsRef.current.delete(cleanSerial);

    const targetItem = (currentShipmentRef.current?.items || currentShipment.items || []).find(it => 
      cleanSerialNumberInput(it.serial_number || it.serialNumber) === cleanSerial
    );

    const res = removeScanOutUnit({
      shipmentId: currentShipment.id,
      serialNumber: cleanSerial,
      partInfo: targetItem
    });

    if (res.success) {
      let nextUpdatedDraft = null;
      setCurrentShipment(prev => {
        const remainingItems = (prev.items || []).filter(it => {
          const itemSerial = cleanSerialNumberInput(it.serial_number || it.serialNumber);
          return itemSerial !== cleanSerial;
        });

        const updatedDraft = {
          ...prev,
          items: remainingItems,
          updated_at: new Date().toISOString()
        };
        nextUpdatedDraft = updatedDraft;
        currentShipmentRef.current = updatedDraft;
        sendPresence(true, remainingItems);

        if (remainingItems.length > 0) {
          try {
            localStorage.setItem(userDraftStorageKey, JSON.stringify(updatedDraft));
            localStorage.setItem('mdc_active_pack_draft', JSON.stringify(updatedDraft));
          } catch (e) {}
        } else {
          try {
            localStorage.removeItem(userDraftStorageKey);
            localStorage.removeItem('mdc_active_pack_draft');
          } catch (e) {}
        }
        return updatedDraft;
      });

      // Sync removal to saved draft in shipments DB so cloud/context sync cannot resurrect the removed part
      const matchingSavedDraft = (shipments || []).find(s => {
        if (!s) return false;
        const st = String(s.status || '').toLowerCase().trim();
        if (st === 'shipped' || st === 'received_confirmed' || st === 'delivered') return false;
        return (
          (s.id && currentShipment.id && s.id === currentShipment.id) ||
          (s.invoice_ref && currentShipment.invoice_ref && s.invoice_ref.trim().toUpperCase() === currentShipment.invoice_ref.trim().toUpperCase())
        );
      });
      if (matchingSavedDraft) {
        const remainingForDb = (matchingSavedDraft.items || []).filter(
          it => cleanSerialNumberInput(it.serial_number || it.serialNumber) !== cleanSerial
        );
        if (remainingForDb.length > 0 && saveShipment) {
          saveShipment({
            ...matchingSavedDraft,
            ...(nextUpdatedDraft || {}),
            items: remainingForDb,
            updated_at: new Date().toISOString()
          }).catch(() => {});
        } else if (remainingForDb.length === 0 && deleteShipment) {
          deleteShipment(matchingSavedDraft.id).catch(() => {});
        }
      }
    }
  };

  // --- Safe Clear / Unpack Handling (Clears ONLY active draft, preserves all database history below) ---
  const handleConfirmClearDraft = async () => {
    markLocalDraftEdit();
    sessionPackedSerialsRef.current.clear();

    // If the active draft has items not yet saved to the database, restore them to DC stock
    if (currentShipment.items && currentShipment.items.length > 0) {
      const isAlreadySaved = shipments.some(s => s.id === currentShipment.id && (s.status === 'saved' || s.status === 'shipped' || s.status === 'pending_pickup' || s.status === 'received_confirmed'));
      if (!isAlreadySaved) {
        await clearShipmentDraftItems(currentShipment.id, currentShipment.items);
      }
      const isDraftInShipments = shipments.some(s => s.id === currentShipment.id && s.status === 'draft');
      if (isDraftInShipments) {
        if (typeof safeArchiveDraft === 'function') {
          await safeArchiveDraft(currentShipment.id);
        } else if (typeof deleteShipment === 'function') {
          await deleteShipment(currentShipment.id);
        }
      }
    }

    try {
      localStorage.removeItem(userDraftStorageKey);
      localStorage.removeItem('mdc_active_pack_draft');
    } catch (e) {}

    // Generate fresh new draft so the user can start a new packing list for another site
    const newDraftId = `ship-${Date.now()}`;
    const newInvoiceRef = generateNextInvoiceRef(shipments);

    setSelectedSiteId('');
    setCurrentShipment({
      id: newDraftId,
      shipment_number: generateNextShipmentNumber(shipments),
      invoice_ref: newInvoiceRef,
      site_id: '',
      week_number: 1,
      created_date: new Date().toLocaleDateString('en-US'),
      shipment_date: '',
      carrier: 'Lalamove',
      courier: 'Lalamove',
      shipping_mode: '',
      tracking_number: '',
      transfer_slip_number: '',
      total_boxes: 1,
      status: 'draft',
      prepared_by_name: '',
      verified_by_name: 'Anjo Alcazar',
      pickup_by_name: '',
      receiving_signature: '',
      remarks: 'KGB PARTS',
      items: []
    });
    setTotalBoxes(1);
    setBoxNumber(1);

    setIsClearModalOpen(false);
    setScanResult(null);
    sendPresence(true, []);
    showToast('Active packing list cleared. Ready to create a new packing list for another site.', 'info');
  };

  // --- Save Draft Action: Persist PL as Draft without Finalizing ---
  const [isSavingDraft, setIsSavingDraft] = useState(false);

  const handleSaveDraft = async () => {
    if (!selectedSiteId || !selectedSite) {
      showToast('Please select a destination site before saving the draft.', 'warning');
      setIsSiteModalOpen(true);
      return;
    }

    if (!currentShipment.items || currentShipment.items.length === 0) {
      showToast('Cannot save an empty draft. Please add parts first.', 'warning');
      return;
    }

    setIsSavingDraft(true);
    markLocalDraftEdit();

    try {
      const cleanTracking = String(currentShipment.tracking_number || '').trim();
      const isMM = selectedSite?.region === 'Metro Manila';
      const isLite = String(currentShipment.carrier || '').toLowerCase().includes('lite express');
      const resolvedMode = currentShipment.shipping_mode || (isLite ? detectRecommendedShippingMode(currentShipment.items) : '');
      const autoCourier = isLite
        ? formatCourierWithMode('Lite Express', resolvedMode)
        : (currentShipment.carrier || (isMM ? 'Lalamove' : (selectedSite ? 'Lite Express' : 'Lalamove')));

      const manualPreparedBy = (currentShipment.prepared_by_name || '').trim();
      const savedByName = currentUser?.fullName || currentUser?.name || manualPreparedBy || '';
      const resolvedDraftInvoiceRef = applySiteCodeToInvoiceRef(currentShipment.invoice_ref, selectedSite, currentShipment);

      const draftShipment = {
        ...currentShipment,
        invoice_ref: resolvedDraftInvoiceRef,
        id: currentShipment.id || `ship-${Date.now()}`,
        carrier: autoCourier,
        courier: autoCourier,
        shipping_mode: isLite ? resolvedMode : (currentShipment.shipping_mode || ''),
        total_boxes: totalBoxes,
        box_number: boxNumber,
        box_number_label: `${boxNumber}/${totalBoxes}`,
        tracking_number: cleanTracking,
        declared_value: totalDeclaredValuePHP,
        status: 'draft', // Strictly keep status as 'draft'
        prepared_by_name: manualPreparedBy,
        saved_by_name: savedByName,
        shipment_date: currentShipment.shipment_date || '',
        created_at: currentShipment.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      // 1. Permanently save to Shipments database state and cloud DB with status: 'draft'
      await saveShipment(draftShipment);

      // 2. Persist locally to active draft storage
      try {
        localStorage.setItem(userDraftStorageKey, JSON.stringify(draftShipment));
        localStorage.setItem('mdc_active_pack_draft', JSON.stringify(draftShipment));
      } catch (e) {}

      // 3. Sync to peer presence
      if (typeof syncActivePackDraftToCloud === 'function') {
        syncActivePackDraftToCloud(draftShipment);
      }

      // 4. Update current shipment in station state so continued edits use this saved draft ID & ref
      setCurrentShipment(draftShipment);
      sendPresence(true, draftShipment.items || []);

      showToast(`Pick List ${draftShipment.invoice_ref} saved as Draft! Status remains Draft until finalized.`, 'success');
    } catch (err) {
      console.error('Save draft error:', err);
      showToast('Error saving Pick List draft', 'error');
    } finally {
      setIsSavingDraft(false);
    }
  };

  // --- Start Fresh Pick List (Leaves saved drafts safely stored in database) ---
  const handleStartNewShipment = () => {
    try {
      localStorage.removeItem(userDraftStorageKey);
      localStorage.removeItem('mdc_active_pack_draft');
    } catch (e) {}

    const newDraftId = `ship-${Date.now()}`;
    const nextInvoiceRef = generateNextInvoiceRef(shipments);
    const nextShipmentNumber = generateNextShipmentNumber(shipments);

    setSelectedSiteId('');
    setCurrentShipment({
      id: newDraftId,
      shipment_number: nextShipmentNumber,
      invoice_ref: nextInvoiceRef,
      site_id: '',
      carrier: 'Lalamove',
      courier: 'Lalamove',
      shipping_mode: '',
      shipment_date: '',
      box_number: 1,
      total_boxes: 1,
      tracking_number: '',
      status: 'draft',
      prepared_by_name: '',
      verified_by_name: 'Anjo Alcazar',
      pickup_by_name: '',
      receiving_signature: '',
      remarks: 'KGB PARTS',
      items: []
    });
    setTotalBoxes(1);
    setBoxNumber(1);
    sessionPackedSerialsRef.current.clear();
    sendPresence(true, []);
    showToast(`Started fresh Pick List (${nextInvoiceRef}). Any saved drafts remain stored in the table below.`, 'info');
  };

  // --- Open Finalize & Save Options Modal (validates first, no auto-download) ---
  const handleOpenFinalizeModal = () => {
    if (!selectedSiteId || !selectedSite) {
      showToast('Please select a destination site before finalizing the packing list.', 'error');
      setIsSiteModalOpen(true);
      return;
    }

    if (!currentShipment.items || currentShipment.items.length === 0) {
      showToast('Cannot finalize an empty packing list. Please add parts first.', 'error');
      return;
    }

    const enrichedFinalItems = hydrateCtsItems(currentShipment.items || []);
    const hasCtsInFinal = enrichedFinalItems.some(it => it?.is_cts || isUnitCts(it));

    // Require physical Opened / Sealed verification for every CTS item before finalizing
    if (hasCtsInFinal) {
      const uncheckedCts = enrichedFinalItems.filter(it => (it?.is_cts || isUnitCts(it)) && !it.cts_seal_status);
      if (uncheckedCts.length > 0) {
        showToast(
          `Please select "Opened" or "Sealed (Unopened)" for all ${uncheckedCts.length} CTS item(s) in the Packing List preview before finalizing.`,
          'warning'
        );
        return;
      }
    }

    setIsFinalizeModalOpen(true);
  };

  // --- Combined Action: Save to Database & Finalize Packing List with chosen download option ---
  const handleFinalizeShipment = async (downloadMode = 'save_only') => {
    if (isFinalizingShipment) return;

    if (!selectedSiteId || !selectedSite) {
      showToast('Please select a destination site before finalizing the packing list.', 'error');
      setIsSiteModalOpen(true);
      return;
    }

    if (!currentShipment.items || currentShipment.items.length === 0) {
      showToast('Cannot finalize an empty packing list. Please add parts first.', 'error');
      return;
    }

    markLocalDraftEdit();
    setIsFinalizingShipment(true);

    try {
      const cleanTracking = String(currentShipment.tracking_number || '').trim();
      const isMM = selectedSite?.region === 'Metro Manila';
      const isLite = String(currentShipment.carrier || '').toLowerCase().includes('lite express');
      const resolvedMode = currentShipment.shipping_mode || (isLite ? detectRecommendedShippingMode(currentShipment.items) : '');
      const autoCourier = isLite
        ? formatCourierWithMode('Lite Express', resolvedMode)
        : (currentShipment.carrier || (isMM ? 'Lalamove' : (selectedSite ? 'Lite Express' : 'Lalamove')));

      const manualPreparedBy = (currentShipment.prepared_by_name || '').trim();
      const savedByName = currentUser?.fullName || currentUser?.name || manualPreparedBy || '';

      const enrichedFinalItems = hydrateCtsItems(currentShipment.items || []);
      const hasCtsInFinal = enrichedFinalItems.some(it => it?.is_cts || isUnitCts(it));

      // Require physical Opened / Sealed verification for every CTS item before finalizing
      if (hasCtsInFinal) {
        const uncheckedCts = enrichedFinalItems.filter(it => (it?.is_cts || isUnitCts(it)) && !it.cts_seal_status);
        if (uncheckedCts.length > 0) {
          showToast(
            `Please select "Opened" or "Sealed (Unopened)" for all ${uncheckedCts.length} CTS item(s) in the Packing List preview before finalizing.`,
            'warning'
          );
          return;
        }
      }

      const baseRemarks = currentShipment.remarks || 'KGB PARTS';
      const autoCtsRemarks = hasCtsInFinal ? buildCtsTransferRemarks(selectedSite, baseRemarks) : '';
      const finalRemarks = hasCtsInFinal
        ? (isAutoManagedRemarks(baseRemarks) && autoCtsRemarks
            ? autoCtsRemarks
            : (baseRemarks.toUpperCase().includes('CTS') ? baseRemarks : `${baseRemarks} • ${autoCtsRemarks || 'CTS - CONVERT TO STOCK'}`))
        : baseRemarks;
      const resolvedFinalInvoiceRef = applySiteCodeToInvoiceRef(currentShipment.invoice_ref, selectedSite, currentShipment);
      const finalized = {
        ...currentShipment,
        invoice_ref: resolvedFinalInvoiceRef,
        items: enrichedFinalItems,
        remarks: finalRemarks,
        id: currentShipment.id || `ship-${Date.now()}`,
        carrier: autoCourier,
        courier: autoCourier,
        shipping_mode: isLite ? resolvedMode : (currentShipment.shipping_mode || ''),
        total_boxes: totalBoxes,
        box_number: boxNumber,
        box_number_label: `${boxNumber}/${totalBoxes}`,
        tracking_number: cleanTracking,
        declared_value: totalDeclaredValuePHP,
        manual_declared_value: undefined,
        is_manual_declared_value: false,
        status: 'pending_pickup',
        prepared_by_name: manualPreparedBy,
        prepared_by_role_position: currentUser?.rolePosition || (currentUser?.role ? getDefaultRolePosition(currentUser.role) : ''),
        saved_by_name: savedByName,
        shipment_date: currentShipment.shipment_date || '',
        created_at: currentShipment.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      // 1. Permanently save to Database History and Cloud DB (AWAITED)
      await saveShipment(finalized);
      setIsFinalizeModalOpen(false);

      // 2. Download PDF only if user explicitly selected a download option
      const resolvedFinalizedRider = getShipmentRiderName(finalized, shipments);
      if (downloadMode === 'pl_only' || downloadMode === 'both') {
        const includeDeclarationForm = downloadMode === 'both';
        try {
          generatePackingListPDF(finalized, finalized.items || [], selectedSite, {
            supervisorName: supervisorSettings?.supervisor_name || 'Anjo Alcazar',
            supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
            guardOnDuty: finalized.guard_on_duty || '',
            pickupDate: finalized.pickup_date || finalized.shipment_date,
            pickupByName: resolvedFinalizedRider,
            allShipments: shipments,
            parts: parts,
            usersList: usersList,
            currentUser: currentUser,
            includeDeclarationForm
          });
          showToast(
            includeDeclarationForm
              ? `Finalized & Saved Packing List ${finalized.invoice_ref} (${finalized.items.length} parts) — Packing List & Declaration Form downloaded!`
              : `Finalized & Saved Packing List ${finalized.invoice_ref} (${finalized.items.length} parts) — Packing List PDF downloaded!`,
            'success'
          );
        } catch (pdfErr) {
          console.warn('PDF generation note:', pdfErr);
          showToast(`Finalized & Saved Packing List ${finalized.invoice_ref} (${finalized.items.length} parts) to Database!`, 'success');
        }
      } else {
        showToast(
          `Finalized & Saved Packing List ${finalized.invoice_ref} (${finalized.items.length} parts) to Database! You can download it anytime from Outbound Shipments.`,
          'success'
        );
      }

      // 3. Automatically archive Packing List PDF to Google Drive with date & time in filename
      try {
        autoArchivePackingListToDrive(finalized, finalized.items || [], selectedSite, {
          supervisorName: supervisorSettings?.supervisor_name || 'Anjo Alcazar',
          supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
          guardOnDuty: finalized.guard_on_duty || '',
          pickupDate: finalized.pickup_date || finalized.shipment_date,
          pickupByName: resolvedFinalizedRider,
          allShipments: shipments,
          parts: parts,
          usersList: usersList,
          currentUser: currentUser
        }).then(async (driveRes) => {
          if (driveRes?.success && driveRes?.webViewLink) {
            await saveShipment({
              ...finalized,
              google_drive_link: driveRes.webViewLink,
              google_drive_file_id: driveRes.fileId
            });
            showToast(`Auto-archived Packing List to Google Drive (${driveRes.filename})`, 'success');
          }
        }).catch((err) => {
          console.warn('[Google Drive] Auto-archive background error:', err);
        });
      } catch (driveErr) {
        console.warn('[Google Drive] Auto-archive note:', driveErr);
      }
      
      // 4. Reset draft from localStorage and initialize fresh workstation for next shipment
      try {
        localStorage.removeItem(userDraftStorageKey);
        localStorage.removeItem('mdc_active_pack_draft');
      } catch (e) {}

      const nextShipmentNumber = generateNextShipmentNumber([finalized, ...shipments]);
      const nextInvoiceRef = generateNextInvoiceRef([finalized, ...shipments]);

      setSelectedSiteId('');
      setCurrentShipment({
        id: `ship-${Date.now()}`,
        shipment_number: nextShipmentNumber,
        invoice_ref: nextInvoiceRef,
        site_id: '',
        carrier: 'Lalamove',
        courier: 'Lalamove',
        shipping_mode: '',
        shipment_date: '',
        box_number: 1,
        total_boxes: 1,
        tracking_number: '',
        status: 'draft',
        prepared_by_name: '',
        verified_by_name: 'Anjo Alcazar',
        pickup_by_name: '',
        receiving_signature: '',
        remarks: 'KGB PARTS',
        items: []
      });
      sendPresence(true, []);
      showToast(`Workstation ready for next shipment! (${nextInvoiceRef})`, 'info');
    } catch (err) {
      console.error('Finalize error:', err);
      showToast('Error saving packing list to database', 'error');
    } finally {
      setIsFinalizingShipment(false);
    }
  };

  // --- Corporate PDF Download Handler (Generates exact 2-Page vector PDF) ---
  const handleRequestPrintOrPDF = (shipmentObj, items, siteObj, _action = 'pdf', _isDraft = false) => {
    const targetShipment = (shipments || []).find(s => s.id === shipmentObj?.id) || shipmentObj;
    const resolvedRider = getShipmentRiderName(targetShipment, shipments) || getShipmentRiderName(shipmentObj, shipments);
    const pdfOptions = {
      supervisorName: supervisorSettings?.supervisor_name || targetShipment.verified_by_name || shipmentObj.verified_by_name || 'Anjo Alcazar',
      supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
      guardOnDuty: targetShipment.guard_on_duty || shipmentObj.guard_on_duty || '',
      pickupDate: targetShipment.pickup_date || targetShipment.shipment_date || shipmentObj.pickup_date || shipmentObj.shipment_date,
      pickupByName: resolvedRider,
      allShipments: shipments,
      parts: parts,
      usersList: usersList,
      currentUser: currentUser
    };

    generatePackingListPDF(targetShipment, hydrateCtsItems(items || targetShipment.items || []), siteObj || {}, pdfOptions);
    showToast(`Downloaded 2-Page PDF (Packing List + Declaration Form) for ${targetShipment.invoice_ref || shipmentObj.invoice_ref || 'manifest'}`, 'info');
  };

  // --- Corporate Excel (.xlsx) Download Handler ---
  const handleDownloadXLSX = async (shipmentObj, items, siteObj) => {
    try {
      const exportOptions = {
        supervisorName: supervisorSettings?.supervisor_name || shipmentObj.verified_by_name || 'Anjo Alcazar',
        supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
        userName: currentUser?.fullName || currentUser?.name || shipmentObj.prepared_by_name || 'Zhon Manaois',
        parts: parts
      };
      await exportPackingListXLSX(shipmentObj, hydrateCtsItems(items || []), siteObj || {}, exportOptions);
      showToast(`Downloaded Excel Packing List (.xlsx) for ${shipmentObj.invoice_ref || shipmentObj.shipment_number || 'manifest'}`, 'success');
    } catch (err) {
      console.error('Failed to export XLSX:', err);
      showToast('Failed to export Excel file: ' + err.message, 'error');
    }
  };

  const handleConfirmTrackingModal = async () => {
    if (!trackingModalState) return;
    if (isSubmittingTrackingRef.current) return;

    const cleanTrk = String(trackingModalState.trackingInput || '').trim();
    if (!cleanTrk) {
      showToast('Booking ID / Tracking Number is required.', 'warning');
      return;
    }

    isSubmittingTrackingRef.current = true;
    setIsSubmittingTracking(true);

    const rawCarrierInput = String(trackingModalState.carrierInput || '').trim() || 'Lite Express';
    const isLite = rawCarrierInput.toLowerCase().includes('lite express');
    const modalMode = trackingModalState.shippingModeInput || (isLite ? (trackingModalState.shipment?.shipping_mode || detectRecommendedShippingMode(trackingModalState.items)) : '');
    const cleanCarrier = isLite ? formatCourierWithMode('Lite Express', modalMode) : rawCarrierInput;
    const cleanCourierName = String(trackingModalState.courierNameInput || '').trim();
    const cleanGuardOnDuty = String(trackingModalState.guardOnDutyInput || '').trim();
    const cleanPickupDate = String(trackingModalState.pickupDateInput || '').trim() || new Date().toLocaleDateString('en-US');

    const updatedShipment = {
      ...trackingModalState.shipment,
      tracking_number: cleanTrk,
      booking_id: cleanTrk,
      carrier: cleanCarrier,
      courier: cleanCarrier,
      shipping_mode: isLite ? modalMode : (trackingModalState.shipment?.shipping_mode || ''),
      pickup_by_name: cleanCourierName,
      courier_name: cleanCourierName,
      pickup_date: cleanPickupDate,
      guard_on_duty: cleanGuardOnDuty,
      rider_phone: String(trackingModalState.riderPhoneInput || '').trim(),
      vehicle_plate: String(trackingModalState.vehiclePlateInput || '').trim()
    };

    const startTime = Date.now();
    if (!trackingModalState.isDraft) {
      const invRef = updatedShipment.invoice_ref || updatedShipment.shipment_number || 'Packing List';
      const siteName = trackingModalState.site?.name || updatedShipment.site_name || '';
      setStatusLoadingState({
        isOpen: true,
        title: 'Saving Dispatch Details...',
        subtitle: 'Recording tracking details & generating Packing List PDF...',
        invoiceRef: invRef,
        siteName: siteName,
        targetStatus: 'DISPATCH RECORD'
      });
    }

    try {
      if (trackingModalState.isDraft) {
        setCurrentShipment(prev => ({
          ...prev,
          tracking_number: cleanTrk,
          booking_id: cleanTrk,
          carrier: updatedShipment.carrier,
          courier: updatedShipment.carrier,
          shipping_mode: updatedShipment.shipping_mode,
          pickup_by_name: cleanCourierName,
          courier_name: cleanCourierName,
          pickup_date: cleanPickupDate,
          guard_on_duty: updatedShipment.guard_on_duty,
          rider_phone: updatedShipment.rider_phone,
          vehicle_plate: updatedShipment.vehicle_plate
        }));
      } else {
        await saveShipment(updatedShipment);
      }

      if (!trackingModalState.isDraft) {
        const elapsed = Date.now() - startTime;
        if (elapsed < 350) {
          await new Promise(r => setTimeout(r, 350 - elapsed));
        }
      }

      showToast(`Dispatch details & Booking ID #${cleanTrk} saved!`, 'success');

      const resolvedRider = cleanCourierName || getShipmentRiderName(updatedShipment, shipments);
      const pdfOptions = {
        supervisorName: supervisorSettings?.supervisor_name || 'Anjo Alcazar',
        supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
        guardOnDuty: updatedShipment.guard_on_duty || '',
        pickupDate: updatedShipment.pickup_date,
        pickupByName: resolvedRider,
        allShipments: shipments,
        parts: parts,
        usersList: usersList,
        currentUser: currentUser
      };

      generatePackingListPDF(updatedShipment, hydrateCtsItems(trackingModalState.items || []), trackingModalState.site, pdfOptions);
      setTrackingModalState(null);
    } catch (err) {
      console.error('Failed to save tracking details:', err);
      showToast('Failed to save dispatch details: ' + (err.message || 'Unknown error'), 'error');
    } finally {
      setStatusLoadingState(null);
      isSubmittingTrackingRef.current = false;
      setIsSubmittingTracking(false);
    }
  };

  const filteredManifestItems = useMemo(() => {
    const items = currentShipment.items || [];
    if (!manifestSearch.trim()) return items;
    const q = manifestSearch.toLowerCase().trim();
    return items.filter(it =>
      (it.part_number && it.part_number.toLowerCase().includes(q)) ||
      (it.serial_number && it.serial_number.toLowerCase().includes(q)) ||
      (it.description && it.description.toLowerCase().includes(q))
    );
  }, [currentShipment.items, manifestSearch]);

  const filteredPreviewItems = (parsedBatch?.items || []).filter(item => {
    if (importFilter === 'VALID') return item.status === 'VALID';
    if (importFilter === 'NOT_FOUND') return item.status === 'NOT_FOUND' || item.status === 'ALREADY_PACKED';
    return true;
  });

  // Active packing stations list across all concurrent warehouse users
  const activeStationsList = useMemo(() => {
    const now = Date.now();
    const list = Object.values(activePackingStations || {}).filter(st => {
      return st && st.userId && st.isPacking && (now - (st.timestamp || 0) < 60000);
    });

    // Ensure current user is always included in the active station list
    const hasCurrent = list.some(st => st.userId === currentUser?.id);
    if (!hasCurrent && currentUser) {
      list.unshift({
        userId: currentUser.id || 'user',
        userName: currentUser.fullName || currentUser.name || 'Warehouse Staff',
        userEmail: currentUser.email || '',
        siteId: selectedSiteId,
        siteCode: selectedSite?.code || '',
        siteName: selectedSite?.name || '',
        itemCount: (currentShipment?.items || []).length,
        isPacking: true,
        timestamp: Date.now()
      });
    }
    return list;
  }, [activePackingStations, currentUser, selectedSiteId, selectedSite, currentShipment]);

  const otherActiveStations = useMemo(() => {
    return activeStationsList.filter(st => st.userId !== currentUser?.id);
  }, [activeStationsList, currentUser?.id]);

  const siteConflictUsers = useMemo(() => {
    if (!selectedSiteId) return [];
    return otherActiveStations.filter(st => st.siteId === selectedSiteId);
  }, [otherActiveStations, selectedSiteId]);

  return (
    <div className="scan-out-packing-view" style={{ maxWidth: '1150px', margin: '0 auto' }}>
      {/* Active Packing Stations & Multi-User Team Activity Banner */}
      <div
        style={{
          background: otherActiveStations.length > 0
            ? 'linear-gradient(135deg, rgba(15, 23, 42, 0.95) 0%, rgba(30, 41, 59, 0.95) 100%)'
            : 'rgba(15, 23, 42, 0.85)',
          border: otherActiveStations.length > 0
            ? '1px solid rgba(56, 189, 248, 0.35)'
            : '1px solid rgba(51, 65, 85, 0.6)',
          borderRadius: '10px',
          padding: '12px 18px',
          marginBottom: '18px',
          boxShadow: '0 4px 16px rgba(0, 0, 0, 0.12)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div
              style={{
                width: '32px',
                height: '32px',
                borderRadius: '8px',
                background: otherActiveStations.length > 0 ? 'rgba(56, 189, 248, 0.18)' : 'rgba(71, 85, 105, 0.25)',
                color: otherActiveStations.length > 0 ? '#38bdf8' : '#94a3b8',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}
            >
              <Users size={18} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h4 style={{ margin: 0, fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', letterSpacing: '0.2px' }}>
                  Simultaneous Multi-User Packing Activity
                </h4>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontSize: '11px',
                    fontWeight: 600,
                    padding: '2px 8px',
                    borderRadius: '12px',
                    background: otherActiveStations.length > 0 ? 'rgba(16, 185, 129, 0.15)' : 'rgba(56, 189, 248, 0.12)',
                    color: otherActiveStations.length > 0 ? '#34d399' : '#38bdf8',
                    border: otherActiveStations.length > 0 ? '1px solid rgba(16, 185, 129, 0.3)' : '1px solid rgba(56, 189, 248, 0.25)'
                  }}
                >
                  <span
                    style={{
                      width: '6px',
                      height: '6px',
                      borderRadius: '50%',
                      background: otherActiveStations.length > 0 ? '#10b981' : '#38bdf8',
                      boxShadow: otherActiveStations.length > 0 ? '0 0 6px #10b981' : '0 0 6px #38bdf8'
                    }}
                  />
                  {activeStationsList.length} Active {activeStationsList.length === 1 ? 'Station' : 'Stations'}
                </span>
              </div>
              <p style={{ margin: '2px 0 0 0', fontSize: '11.5px', color: '#94a3b8' }}>
                Workstation drafts are private. Parts in stock remain synchronized in real-time across all users with instant reservation upon scan.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {activeStationsList.map(st => {
              const isMe = st.userId === currentUser?.id;
              return (
                <div
                  key={st.userId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '5px 10px',
                    borderRadius: '6px',
                    background: isMe ? 'rgba(56, 189, 248, 0.12)' : 'rgba(30, 41, 59, 0.9)',
                    border: isMe ? '1px solid rgba(56, 189, 248, 0.4)' : '1px solid rgba(71, 85, 105, 0.4)',
                    fontSize: '11.5px'
                  }}
                  title={isMe ? 'Your active packing workstation' : `Active packing station of ${st.userName}`}
                >
                  <div
                    style={{
                      width: '20px',
                      height: '20px',
                      borderRadius: '50%',
                      background: isMe ? '#0284c7' : '#475569',
                      color: '#fff',
                      fontSize: '10px',
                      fontWeight: 700,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}
                  >
                    {(st.userName || 'U').charAt(0).toUpperCase()}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <span style={{ fontWeight: 600, color: isMe ? '#38bdf8' : '#f1f5f9', lineHeight: 1.1 }}>
                      {st.userName} {isMe && <span style={{ fontSize: '10px', opacity: 0.8 }}>(You)</span>}
                    </span>
                    <span style={{ fontSize: '10.5px', color: '#94a3b8', lineHeight: 1.1 }}>
                      {st.siteCode ? `→ ${st.siteCode}` : 'Selecting Site'} • <strong style={{ color: '#cbd5e1' }}>{st.itemCount || 0}</strong> parts
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Site Conflict Alert if two active users are packing for the same site */}
        {siteConflictUsers.length > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '6px 12px',
              borderRadius: '6px',
              background: 'rgba(234, 179, 8, 0.12)',
              border: '1px solid rgba(234, 179, 8, 0.35)',
              color: '#fde047',
              fontSize: '11.5px'
            }}
          >
            <ShieldAlert size={14} color="#facc15" />
            <span>
              <strong>Branch Notice:</strong> {siteConflictUsers.map(u => u.userName).join(', ')} is also preparing a packing list for <strong>{selectedSite?.code || selectedSite?.name}</strong>.
            </span>
          </div>
        )}
      </div>

      {/* Modern High-Efficiency Scan-Out Workstation Hero */}
      <div
        style={{
          background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
          borderRadius: '14px',
          border: '1px solid rgba(56, 189, 248, 0.25)',
          padding: '22px 26px',
          marginBottom: '22px',
          boxShadow: '0 10px 30px rgba(0, 0, 0, 0.3)'
        }}
      >
        {/* Workstation Header & Quick Tools */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px', marginBottom: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ background: 'rgba(56, 189, 248, 0.15)', color: '#38bdf8', padding: '8px', borderRadius: '10px' }}>
              <PackageCheck size={22} />
            </div>
            <div>
              <h2 style={{ color: '#fff', fontSize: '18.5px', margin: 0, fontWeight: 700, letterSpacing: '-0.01em' }}>
                Pack Scan-Out Station
              </h2>
              <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                Real-time serialized stock verification & automated branch packing list generation
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setIsImportModalOpen(true)}
              style={{
                background: 'rgba(30, 41, 59, 0.8)',
                color: '#38bdf8',
                borderColor: 'rgba(56, 189, 248, 0.4)',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                height: '34px'
              }}
            >
              <FileSpreadsheet size={15} />
              <span>Import XLSX / CSV</span>
            </button>

            {currentShipment.items && currentShipment.items.length > 0 && (
              <button
                className="btn btn-danger btn-sm"
                onClick={() => setIsClearModalOpen(true)}
                style={{ display: 'flex', alignItems: 'center', gap: '6px', height: '34px' }}
              >
                <RotateCcw size={14} />
                <span>Clear Draft ({currentShipment.items.length})</span>
              </button>
            )}
          </div>
        </div>

        {/* Operational Overview: 4 Clean & Balanced Information Cards */}
        <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1.3fr 0.9fr 1.3fr', gap: '12px', marginBottom: '18px' }}>
          {/* Card 1: Destination Branch */}
          <div
            style={{
              background: !selectedSite ? 'linear-gradient(135deg, rgba(245, 158, 11, 0.16) 0%, rgba(217, 119, 6, 0.26) 100%)' : 'rgba(15, 23, 42, 0.75)',
              border: !selectedSite ? '1.5px solid #f59e0b' : '1px solid rgba(56, 189, 248, 0.3)',
              borderRadius: '10px',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              transition: 'all 0.2s ease'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <span style={{ fontSize: '10.5px', textTransform: 'uppercase', color: !selectedSite ? '#fbbf24' : '#94a3b8', fontWeight: 800, letterSpacing: '0.4px' }}>
                Destination Site {!selectedSite && <span style={{ color: '#ef4444' }}>*</span>}
              </span>
              <button
                type="button"
                onClick={() => { setIsSiteModalOpen(true); setSiteSearchQuery(''); }}
                style={{
                  background: !selectedSite ? '#f59e0b' : 'rgba(56, 189, 248, 0.15)',
                  border: !selectedSite ? '1px solid #d97706' : '1px solid rgba(56, 189, 248, 0.4)',
                  color: !selectedSite ? '#ffffff' : '#38bdf8',
                  borderRadius: '4px',
                  padding: '2px 8px',
                  fontSize: '10.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  boxShadow: !selectedSite ? '0 1px 4px rgba(245, 158, 11, 0.4)' : 'none'
                }}
              >
                {!selectedSite ? 'Select Site' : 'Change'}
              </button>
            </div>
            <div
              onClick={() => { setIsSiteModalOpen(true); setSiteSearchQuery(''); }}
              style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px' }}
            >
              <div style={{ background: !selectedSite ? 'rgba(245, 158, 11, 0.2)' : 'rgba(56, 189, 248, 0.12)', padding: '5px', borderRadius: '6px', color: !selectedSite ? '#f59e0b' : '#38bdf8', flexShrink: 0 }}>
                <Building2 size={16} />
              </div>
              <div style={{ overflow: 'hidden' }}>
                <div style={{ fontWeight: 800, color: !selectedSite ? '#fef08a' : '#38bdf8', fontSize: '13px', lineHeight: 1.2 }}>
                  {selectedSite?.code || '— SELECT SITE —'}
                </div>
                <div style={{ color: !selectedSite ? '#fed7aa' : '#cbd5e1', fontSize: '11px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: '2px' }}>
                  {selectedSite?.name || 'Please select a destination site first'}
                </div>
              </div>
            </div>
          </div>

          {/* Card 2: Courier & Transfer Slip */}
          <div
            style={{
              background: 'rgba(15, 23, 42, 0.75)',
              border: '1px solid #334155',
              borderRadius: '10px',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '6px'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '10.5px', textTransform: 'uppercase', color: '#94a3b8', fontWeight: 700, letterSpacing: '0.4px' }}>
                Courier & Transfer
              </span>
              <span style={{ fontSize: '10.5px', color: '#38bdf8', fontWeight: 600 }}>
                {getShipmentCourierDisplay(currentShipment, currentShipment.items)}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: '6px' }}>
              <select
                style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '6px', fontSize: '11px', padding: '4px 6px', height: '30px' }}
                value={
                  String(currentShipment.carrier || '').toLowerCase().includes('lite express')
                    ? 'Lite Express'
                    : String(currentShipment.carrier || '').toLowerCase().includes('utility')
                      ? 'Utility'
                      : String(currentShipment.carrier || '').toLowerCase().includes('warehouse')
                        ? 'Warehouse'
                        : 'Lalamove'
                }
                onChange={(e) => handleCourierChange(e.target.value)}
              >
                <option value="Lalamove">Lalamove (MM)</option>
                <option value="Lite Express">Lite Express (Prov)</option>
                <option value="Utility">Utility Pickup</option>
                <option value="Warehouse">Warehouse</option>
              </select>
              <input
                type="text"
                placeholder="TS # (Manual)"
                style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '6px', fontSize: '11px', padding: '4px 6px', height: '30px', fontFamily: 'var(--font-sans)' }}
                value={currentShipment.transfer_slip_number || ''}
                onChange={(e) => setCurrentShipment(prev => ({ ...prev, transfer_slip_number: e.target.value }))}
                title="Transfer Slip Number (e.g. TS-2026-0089)"
              />
            </div>
            {String(currentShipment.carrier || 'Lalamove').toLowerCase().includes('lite express') && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', background: 'rgba(30, 41, 59, 0.6)', padding: '3px 6px', borderRadius: '6px', border: '1px solid #334155' }}>
                <span style={{ fontSize: '9.5px', color: '#94a3b8', fontWeight: 700, letterSpacing: '0.3px' }}>
                  FREIGHT:
                </span>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <button
                    type="button"
                    onClick={() => handleShippingModeChange('Air')}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 8px',
                      borderRadius: '4px',
                      fontSize: '10.5px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: (currentShipment.shipping_mode === 'Air' || (!currentShipment.shipping_mode && !hasBatteryItem(currentShipment.items)))
                        ? '1px solid #0284c7'
                        : '1px solid #334155',
                      background: (currentShipment.shipping_mode === 'Air' || (!currentShipment.shipping_mode && !hasBatteryItem(currentShipment.items)))
                        ? '#0284c7'
                        : '#1e293b',
                      color: '#ffffff',
                      transition: 'all 0.15s'
                    }}
                    title="Air Express (Display & non-battery parts)"
                  >
                    <Plane size={11} /> Air
                  </button>
                  <button
                    type="button"
                    onClick={() => handleShippingModeChange('Land')}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 8px',
                      borderRadius: '4px',
                      fontSize: '10.5px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: (currentShipment.shipping_mode === 'Land' || (!currentShipment.shipping_mode && hasBatteryItem(currentShipment.items)))
                        ? '1px solid #f59e0b'
                        : '1px solid #334155',
                      background: (currentShipment.shipping_mode === 'Land' || (!currentShipment.shipping_mode && hasBatteryItem(currentShipment.items)))
                        ? '#d97706'
                        : '#1e293b',
                      color: '#ffffff',
                      transition: 'all 0.15s'
                    }}
                    title="Land Cargo (Batteries & dangerous goods)"
                  >
                    <Truck size={11} /> Land
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Card 3: Box Management */}
          <div
            style={{
              background: 'rgba(15, 23, 42, 0.75)',
              border: '1px solid #334155',
              borderRadius: '10px',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <span style={{ fontSize: '10.5px', textTransform: 'uppercase', color: '#94a3b8', fontWeight: 700, letterSpacing: '0.4px' }}>
                Box #
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '3px' }}>
                <span style={{ fontSize: '10px', color: '#64748b' }}>Total:</span>
                <select
                  style={{ background: '#1e293b', color: '#38bdf8', border: '1px solid #334155', borderRadius: '4px', fontSize: '10px', padding: '0 4px', height: '20px' }}
                  value={totalBoxes}
                  onChange={(e) => {
                    const nextTotal = Math.max(1, parseInt(e.target.value) || 1);
                    setTotalBoxes(nextTotal);
                    if (boxNumber > nextTotal) setBoxNumber(nextTotal);
                  }}
                >
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                  <option value={3}>3</option>
                  <option value={4}>4</option>
                  <option value={5}>5</option>
                </select>
              </div>
            </div>
            <select
              style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '6px', fontSize: '12px', fontWeight: 700, padding: '4px 6px', height: '30px' }}
              value={boxNumber}
              onChange={(e) => setBoxNumber(parseInt(e.target.value))}
            >
              {Array.from({ length: totalBoxes }, (_, i) => i + 1).map(b => (
                <option key={b} value={b}>
                  Box {b}/{totalBoxes}
                </option>
              ))}
            </select>
          </div>

          {/* Card 4: Total Units & Declared Value */}
          <div
            style={{
              background: 'linear-gradient(135deg, rgba(16, 185, 129, 0.12) 0%, rgba(5, 150, 105, 0.18) 100%)',
              border: '1px solid rgba(16, 185, 129, 0.35)',
              borderRadius: '10px',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '10.5px', textTransform: 'uppercase', color: '#6ee7b7', fontWeight: 700, letterSpacing: '0.4px' }}>
                Packed Units
              </span>
              <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#38bdf8', background: 'rgba(56, 189, 248, 0.15)', padding: '1px 6px', borderRadius: '8px' }}>
                {currentShipment.items?.length || 0} units
              </span>
            </div>
            <div>
              <div style={{ fontSize: '10px', color: '#a7f3d0' }}>Declared Value ({DECLARED_VALUE_EXCHANGE_RATE} PHP):</div>
              <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#34d399', fontFamily: 'var(--font-sans)', lineHeight: 1.2 }}>
                ₱{totalDeclaredValuePHP.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
            </div>
          </div>
        </div>

        {/* Primary Barcode Scanner & Paste Input (Hero Stage) */}
        <div
          style={{
            background: 'rgba(15, 23, 42, 0.95)',
            border: '2px solid rgba(56, 189, 248, 0.45)',
            borderRadius: '12px',
            padding: '16px 20px',
            marginBottom: '14px',
            boxShadow: '0 4px 20px rgba(0, 0, 0, 0.25)'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <label style={{ color: '#38bdf8', fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '8px', letterSpacing: '0.4px', margin: 0 }}>
                <span>Serial Number (S/N)</span>
              </label>
              <button
                type="button"
                onClick={() => {
                  const next = !autoAdd;
                  setAutoAdd(next);
                  showToast(`Auto-Add on scan ${next ? 'ENABLED (Instant pack on scan)' : 'DISABLED (Manual pack required)'}`, next ? 'success' : 'info');
                }}
                style={{
                  background: autoAdd ? 'rgba(16, 185, 129, 0.18)' : 'rgba(148, 163, 184, 0.15)',
                  color: autoAdd ? '#34d399' : '#94a3b8',
                  border: autoAdd ? '1px solid rgba(16, 185, 129, 0.45)' : '1px solid rgba(148, 163, 184, 0.3)',
                  padding: '3px 10px',
                  borderRadius: '20px',
                  fontWeight: 700,
                  fontSize: '11px',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  transition: 'all 0.15s ease'
                }}
                title={autoAdd ? "Auto-Add is active: Click to turn OFF" : "Auto-Add is disabled: Click to turn ON"}
              >
                <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: autoAdd ? '#10b981' : '#64748b' }} />
                <span>{autoAdd ? 'Auto-Add: ON' : 'Auto-Add: OFF'}</span>
              </button>
            </div>
            <span style={{ fontSize: '11px', color: '#94a3b8' }}>
              {autoAdd
                ? `Paste or scan serial to auto-detect part & pack to Box #${boxNumber}`
                : `Scan or type serial, then press Enter or click "Pack Unit"`}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <input
                ref={serialInputRef}
                type="text"
                className="scanner-input"
                placeholder="Scan or paste Serial Number (e.g. G9PQHU084CQ9D088S5L4B)..."
                value={serialInput}
                onChange={handleSerialChange}
                onKeyDown={handleSerialKeyDown}
                onPaste={handleSerialPaste}
                autoFocus
                style={{
                  height: '48px',
                  fontSize: '15px',
                  borderRadius: '8px',
                  width: '100%',
                  paddingRight: serialInput ? '36px' : '14px',
                  border: scanResult?.type === 'error' ? '2px solid #ef4444' : '1px solid rgba(56, 189, 248, 0.45)'
                }}
              />
              {serialInput && (
                <button
                  type="button"
                  onClick={() => {
                    if (autoPackTimerRef.current) {
                      clearTimeout(autoPackTimerRef.current);
                      autoPackTimerRef.current = null;
                    }
                    setSerialInput('');
                    if (serialInputRef.current) {
                      serialInputRef.current.value = '';
                      serialInputRef.current.focus();
                    }
                  }}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'transparent',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer',
                    padding: '4px'
                  }}
                  title="Clear input"
                >
                  <X size={16} />
                </button>
              )}
            </div>

            <button
              className="btn btn-primary btn-lg"
              onClick={executePackScan}
              style={{ height: '48px', padding: '0 24px', fontSize: '14px', fontWeight: 700, borderRadius: '8px', display: 'inline-flex', alignItems: 'center', gap: '8px', whiteSpace: 'nowrap' }}
            >
              <span>{autoAdd ? 'Pack Unit ↵' : 'Pack Unit'}</span>
              <ArrowRight size={17} />
            </button>
          </div>
        </div>

        {/* Scan Result Feedback Box */}
        {scanResult && (
          <div
            className={`scanner-feedback-box ${
              scanResult.type === 'success' ? 'scanner-feedback-success' : 'scanner-feedback-error'
            }`}
            style={{ marginBottom: '14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1 }}>
              {scanResult.type === 'success' ? (
                <CheckCircle2 size={18} color="#10b981" style={{ marginTop: '2px', flexShrink: 0 }} />
              ) : (
                <AlertCircle size={18} color="#ef4444" style={{ marginTop: '2px', flexShrink: 0 }} />
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                <span style={{ fontSize: '13px', fontWeight: 600 }}>{scanResult.message}</span>
                {scanResult.type === 'error' && (
                  <span style={{ fontSize: '11.5px', color: '#fca5a5', fontWeight: 600 }}>
                    Text auto-highlighted: scan next barcode or type to overwrite directly without clicking &ldquo;✕&rdquo;.
                  </span>
                )}
              </div>
            </div>
            {scanResult.overrideCandidate && (
              <button
                type="button"
                onClick={() => openPackOverrideModal(scanResult.overrideCandidate)}
                style={{
                  background: 'linear-gradient(135deg, #d97706 0%, #b45309 100%)',
                  border: '1px solid #fbbf24',
                  color: '#ffffff',
                  padding: '6px 14px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  whiteSpace: 'nowrap',
                  boxShadow: '0 2px 8px rgba(217, 119, 6, 0.35)'
                }}
              >
                <ArrowLeftRight size={14} />
                <span>Override &amp; Pack Unit</span>
              </button>
            )}
          </div>
        )}

        {/* Collapsible Manifest Reference & Signatures Settings Bar */}
        <div>
          <button
            type="button"
            onClick={() => setIsDetailsExpanded(!isDetailsExpanded)}
            style={{
              background: 'transparent',
              border: 'none',
              color: '#94a3b8',
              fontSize: '11.5px',
              fontWeight: 600,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '2px 0'
            }}
          >
            <SlidersHorizontal size={13} color="#38bdf8" />
            <span>{isDetailsExpanded ? 'Hide Manifest Reference & Signatures' : 'Show Manifest Reference & Signatures (Invoice Ref, Tracking, Signatures)'}</span>
            {isDetailsExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>

          {isDetailsExpanded && (
            <div
              style={{
                marginTop: '10px',
                background: 'rgba(15, 23, 42, 0.65)',
                border: '1px solid #334155',
                borderRadius: '8px',
                padding: '12px 16px',
                display: 'grid',
                gridTemplateColumns: '1.2fr 1fr 1fr 1fr 1fr',
                gap: '10px'
              }}
            >
              <div>
                <label style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600, marginBottom: '4px', display: 'block' }}>Invoice Ref</label>
                <input
                  type="text"
                  className="form-input font-mono"
                  style={{ width: '100%', background: '#1e293b', color: '#fff', borderColor: '#334155', fontSize: '11.5px', height: '32px' }}
                  value={currentShipment.invoice_ref || ''}
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, invoice_ref: e.target.value }))}
                />
              </div>

              <div>
                <label style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600, marginBottom: '4px', display: 'block' }}>Tracking # (Optional)</label>
                <input
                  type="text"
                  className="form-input font-mono"
                  style={{ width: '100%', background: '#1e293b', color: '#fff', borderColor: '#334155', fontSize: '11.5px', height: '32px' }}
                  value={currentShipment.tracking_number || ''}
                  placeholder="e.g. 20227258"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, tracking_number: e.target.value }))}
                />
              </div>

              <div>
                <label style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600, marginBottom: '4px', display: 'block' }}>Prepared By</label>
                <input
                  type="text"
                  className="form-input"
                  style={{ width: '100%', background: '#1e293b', color: '#fff', borderColor: '#334155', fontSize: '11.5px', height: '32px' }}
                  value={currentShipment.prepared_by_name || ''}
                  placeholder="Enter name..."
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, prepared_by_name: e.target.value }))}
                />
              </div>

              <div>
                <label style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600, marginBottom: '4px', display: 'block' }}>Verified By</label>
                <input
                  type="text"
                  className="form-input"
                  style={{ width: '100%', background: '#1e293b', color: '#fff', borderColor: '#334155', fontSize: '11.5px', height: '32px' }}
                  value={currentShipment.verified_by_name ?? 'Anjo Alcazar'}
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, verified_by_name: e.target.value }))}
                />
              </div>

              <div>
                <label style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600, marginBottom: '4px', display: 'block' }}>Pickup By</label>
                <input
                  type="text"
                  className="form-input"
                  style={{ width: '100%', background: '#1e293b', color: '#fff', borderColor: '#334155', fontSize: '11.5px', height: '32px' }}
                  value={currentShipment.pickup_by_name || (currentShipment.carrier === 'Utility' ? 'Utility' : '')}
                  placeholder={currentShipment.carrier === 'Utility' ? 'Utility' : 'Driver Name'}
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, pickup_by_name: e.target.value }))}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Simplified & High-Usability Available DC Inventory Table */}
      <div className="card" style={{ marginBottom: '24px', background: '#ffffff', border: '1px solid #e2e8f0', padding: '18px 20px' }}>
        {/* Header with Title, Stats Badges, Search & Category Filters */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ background: '#e0f2fe', color: '#0284c7', padding: '8px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Boxes size={20} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '15.5px', color: '#0f172a', fontWeight: 700 }}>
                  Available Stock Units in DC
                </h3>
                <span className="badge badge-success" style={{ fontSize: '11.5px', padding: '2px 8px' }}>
                  {availableStockUnits.length} in-stock
                </span>
                <span className="badge" style={{ background: '#e0f2fe', color: '#0369a1', fontSize: '11px', padding: '2px 8px' }}>
                  {uniquePartTypesCount} Part Models
                </span>
                {currentShipment.items && currentShipment.items.length > 0 && (
                  <span className="badge" style={{ background: '#fef3c7', color: '#92400e', fontSize: '11px', padding: '2px 8px' }}>
                    {currentShipment.items.length} In Active Manifest
                  </span>
                )}
                {otherUsersReservedSerialsMap && otherUsersReservedSerialsMap.size > 0 && (
                  <span className="badge" style={{ background: '#ffedd5', color: '#c2410c', fontSize: '11px', padding: '2px 8px' }} title="Parts currently selected by other packing stations">
                    {otherUsersReservedSerialsMap.size} In Other Stations
                  </span>
                )}
              </div>
              <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                Click "Pack" on any serialized unit to immediately add it to Box #{boxNumber}
              </p>
            </div>
          </div>

          {/* Hard Sync Button */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {autoRefreshData && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={async (e) => {
                  if (e && e.preventDefault) e.preventDefault();
                  showToast('Re-pulling latest stock from Cloud Database...', 'info');
                  const ok = await autoRefreshData({ force: true, silent: false, reason: 'Manual hard sync' });
                  if (ok) {
                    showToast('Stock re-synchronized from Cloud Database!', 'success');
                  }
                }}
                disabled={isAutoRefreshing}
                title="Hard Sync: Re-pull all serialized stock from Cloud Database"
                style={{ height: '32px', padding: '0 10px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                <RefreshCw size={12} className={isAutoRefreshing ? 'spin' : ''} />
                <span style={{ fontSize: '11px' }}>Sync</span>
              </button>
            )}
          </div>
        </div>

        {/* 1. Primary Part Assignment Tabs (Forecasting, CRBR, SVNR) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', flexWrap: 'wrap', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
          <span style={{ fontSize: '11px', fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.4px', marginRight: '4px' }}>
            Inventory Tag:
          </span>

          {/* All Parts Tab */}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setStockAssignmentTab('ALL')}
            style={{
              padding: '6px 14px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: '6px',
              border: stockAssignmentTab === 'ALL' ? '1px solid #0f172a' : '1px solid #cbd5e1',
              background: stockAssignmentTab === 'ALL' ? '#0f172a' : '#ffffff',
              color: stockAssignmentTab === 'ALL' ? '#ffffff' : '#334155',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              cursor: 'pointer',
              boxShadow: stockAssignmentTab === 'ALL' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none'
            }}
          >
            <span>All Parts</span>
            <span
              style={{
                background: stockAssignmentTab === 'ALL' ? 'rgba(255,255,255,0.22)' : '#e2e8f0',
                color: stockAssignmentTab === 'ALL' ? '#ffffff' : '#334155',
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
            onClick={() => setStockAssignmentTab('MDC_FORECASTING')}
            style={{
              padding: '6px 14px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: '6px',
              border: stockAssignmentTab === 'MDC_FORECASTING' ? '1px solid #0284c7' : '1px solid #cbd5e1',
              background: stockAssignmentTab === 'MDC_FORECASTING' ? '#0284c7' : '#ffffff',
              color: stockAssignmentTab === 'MDC_FORECASTING' ? '#ffffff' : '#0369a1',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              cursor: 'pointer',
              boxShadow: stockAssignmentTab === 'MDC_FORECASTING' ? '0 1px 3px rgba(2,132,199,0.2)' : 'none'
            }}
          >
            <span>MDC – Forecasting</span>
            <span
              style={{
                background: stockAssignmentTab === 'MDC_FORECASTING' ? 'rgba(255,255,255,0.25)' : '#e0f2fe',
                color: stockAssignmentTab === 'MDC_FORECASTING' ? '#ffffff' : '#0369a1',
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
            onClick={() => setStockAssignmentTab('DC_CRBR')}
            style={{
              padding: '6px 14px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: '6px',
              border: stockAssignmentTab === 'DC_CRBR' ? '1px solid #d97706' : '1px solid #cbd5e1',
              background: stockAssignmentTab === 'DC_CRBR' ? '#d97706' : '#ffffff',
              color: stockAssignmentTab === 'DC_CRBR' ? '#ffffff' : '#b45309',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              cursor: 'pointer',
              boxShadow: stockAssignmentTab === 'DC_CRBR' ? '0 1px 3px rgba(217,119,6,0.2)' : 'none'
            }}
          >
            <span>DC – CRBR</span>
            <span
              style={{
                background: stockAssignmentTab === 'DC_CRBR' ? 'rgba(255,255,255,0.25)' : '#fef3c7',
                color: stockAssignmentTab === 'DC_CRBR' ? '#ffffff' : '#b45309',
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
            onClick={() => setStockAssignmentTab('SVNR')}
            style={{
              padding: '6px 14px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: '6px',
              border: stockAssignmentTab === 'SVNR' ? '1px solid #9333ea' : '1px solid #cbd5e1',
              background: stockAssignmentTab === 'SVNR' ? '#9333ea' : '#ffffff',
              color: stockAssignmentTab === 'SVNR' ? '#ffffff' : '#7e22ce',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              cursor: 'pointer',
              boxShadow: stockAssignmentTab === 'SVNR' ? '0 1px 3px rgba(147,51,234,0.2)' : 'none'
            }}
          >
            <span>SVNR</span>
            <span
              style={{
                background: stockAssignmentTab === 'SVNR' ? 'rgba(255,255,255,0.25)' : '#f3e8ff',
                color: stockAssignmentTab === 'SVNR' ? '#ffffff' : '#7e22ce',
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
            onClick={() => setStockAssignmentTab('TRANSFER_PARTS')}
            style={{
              padding: '6px 14px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: '6px',
              border: stockAssignmentTab === 'TRANSFER_PARTS' ? '1px solid #059669' : '1px solid #cbd5e1',
              background: stockAssignmentTab === 'TRANSFER_PARTS' ? '#059669' : '#ffffff',
              color: stockAssignmentTab === 'TRANSFER_PARTS' ? '#ffffff' : '#047857',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              cursor: 'pointer',
              boxShadow: stockAssignmentTab === 'TRANSFER_PARTS' ? '0 1px 3px rgba(5,150,105,0.2)' : 'none'
            }}
          >
            <span>Transfer Parts</span>
            <span
              style={{
                background: stockAssignmentTab === 'TRANSFER_PARTS' ? 'rgba(255,255,255,0.25)' : '#ecfdf5',
                color: stockAssignmentTab === 'TRANSFER_PARTS' ? '#ffffff' : '#047857',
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
            onClick={() => setStockAssignmentTab('CTS')}
            style={{
              padding: '6px 14px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: '6px',
              border: stockAssignmentTab === 'CTS' ? '1px solid #0d9488' : '1px solid #cbd5e1',
              background: stockAssignmentTab === 'CTS' ? '#0d9488' : '#ffffff',
              color: stockAssignmentTab === 'CTS' ? '#ffffff' : '#0f766e',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              cursor: 'pointer',
              boxShadow: stockAssignmentTab === 'CTS' ? '0 1px 3px rgba(13,148,136,0.2)' : 'none'
            }}
          >
            <span>CTS - Convert to Stock</span>
            <span
              style={{
                background: stockAssignmentTab === 'CTS' ? 'rgba(255,255,255,0.25)' : '#f0fdfa',
                color: stockAssignmentTab === 'CTS' ? '#ffffff' : '#0f766e',
                padding: '1px 7px',
                borderRadius: '10px',
                fontSize: '11px',
                fontWeight: 800
              }}
            >
              {assignmentCounts.cts}
            </span>
          </button>
        </div>

        {/* 2. Sub-Category Filter Pills */}
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '12px', paddingBottom: '8px' }}>
          <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600, marginRight: '2px' }}>Filter Part Type:</span>
          <button
            type="button"
            className={`btn btn-sm ${stockCategoryTab === 'ALL' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setStockCategoryTab('ALL')}
            style={{ padding: '2px 8px', fontSize: '11px', borderRadius: 'var(--radius-full)' }}
          >
            All Types
          </button>
          {['DISPLAY', 'BATTERY', 'CAMERA', 'BACK_GLASS', 'MID_REAR'].map(code => {
            const countForCat = enrichedStockUnits.filter(u => {
              if (stockAssignmentTab === 'MDC_FORECASTING' && !isUnitForecasting(u)) return false;
              if (stockAssignmentTab === 'DC_CRBR' && !isUnitCrbr(u)) return false;
              if (stockAssignmentTab === 'SVNR' && !isUnitSvnr(u)) return false;
              if (stockAssignmentTab === 'TRANSFER_PARTS' && !isUnitTransferParts(u)) return false;
              if (stockAssignmentTab === 'CTS' && !isUnitCts(u)) return false;
              return u.category_code === code || u.category_name?.toUpperCase().includes(code);
            }).length;
            if (countForCat === 0 && stockCategoryTab !== code) return null;
            const catLabel = code === 'DISPLAY' ? 'Display' : code === 'BATTERY' ? 'Battery' : code === 'CAMERA' ? 'Camera' : code === 'BACK_GLASS' ? 'Back Glass' : 'Logic / Mid';
            return (
              <button
                key={code}
                type="button"
                className={`btn btn-sm ${stockCategoryTab === code ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setStockCategoryTab(code)}
                style={{ padding: '2px 8px', fontSize: '11px', borderRadius: 'var(--radius-full)' }}
              >
                {catLabel} ({countForCat})
              </button>
            );
          })}
        </div>

        {/* Simplified Unified Stock Table */}
        {availableStockUnits.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '28px 16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
            <CheckCircle2 size={28} color="#10b981" style={{ margin: '0 auto 6px' }} />
            <h4 style={{ margin: '0 0 2px 0', fontSize: '13.5px', color: '#0f172a', fontWeight: 600 }}>All Available DC Units Packed</h4>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-muted)' }}>
              {currentShipment.items && currentShipment.items.length > 0
                ? `All ${currentShipment.items.length} units in DC stock are currently loaded into the active manifest below.`
                : 'No units in DC stock. Receive or import parts in the Receive Scan-In page first.'}
            </p>
          </div>
        ) : filteredStockUnits.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '24px 16px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
            <Search size={22} color="#94a3b8" style={{ margin: '0 auto 4px' }} />
            <p style={{ margin: '0 0 8px 0', fontSize: '12px', color: 'var(--text-muted)' }}>
              {stockAssignmentTab !== 'ALL'
                ? `No available units found under "${stockAssignmentTab === 'MDC_FORECASTING' ? 'MDC – Forecasting' : stockAssignmentTab === 'DC_CRBR' ? 'DC – CRBR' : stockAssignmentTab === 'TRANSFER_PARTS' ? 'Transfer Parts' : stockAssignmentTab === 'CTS' ? 'CTS - Convert to Stock' : 'SVNR'}".`
                : 'No available units match the selected category filter.'}
            </p>
            {assignmentCounts.all > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => { setStockAssignmentTab('ALL'); setStockCategoryTab('ALL'); }}
                style={{ fontSize: '11px', padding: '3px 10px' }}
              >
                View All Available Parts ({assignmentCounts.all})
              </button>
            )}
          </div>
        ) : (
          <div className="table-container" style={{ maxHeight: '360px', overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: '6px' }}>
            <table className="data-table" style={{ fontSize: '12px', width: '100%', borderCollapse: 'collapse' }}>
              <thead style={{ position: 'sticky', top: 0, background: '#f8fafc', zIndex: 2 }}>
                <tr>
                  <th style={{ width: '36px', textAlign: 'center' }}>#</th>
                  <th style={{ width: '110px' }}>Part Number</th>
                  <th>Description / Model</th>
                  <th style={{ width: '100px' }}>Category</th>
                  <th style={{ width: '190px' }}>Serial Number</th>
                  <th style={{ width: '130px' }}>Assignment</th>
                  <th style={{ textAlign: 'right', width: '110px' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredStockUnits.map((unit, idx) => {
                  const catBadge = getCategoryBadgeStyle(unit.category_code);
                  const isCts = isUnitCts(unit);
                  const isTransferParts = isUnitTransferParts(unit);
                  const isSvnr = isUnitSvnr(unit);
                  const isCrbr = isUnitCrbr(unit);
                  return (
                    <tr key={unit.id || `${unit.serial_number}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: '11px' }}>
                        {idx + 1}
                      </td>
                      <td className="font-mono" style={{ fontWeight: 700, color: '#0f172a' }}>
                        {unit.part_number}
                      </td>
                      <td>
                        <div style={{ fontWeight: 500, color: '#1e293b' }}>{unit.cts_part_description || unit.description}</div>
                        {(unit.cts_model || unit.iphone_model) && (
                          <div style={{ fontSize: '11px', color: '#64748b' }}>Model: <strong>{unit.cts_model || unit.iphone_model}</strong></div>
                        )}
                        {(unit.cts_origin_site || unit.cts_repair_id || unit.cts_co_number || unit.cts_ar_number || unit.cts_stock_type) && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '3px', fontSize: '10px' }}>
                            {unit.cts_origin_site && (
                              <span style={{ background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                From: {unit.cts_origin_site}
                              </span>
                            )}
                            {unit.cts_repair_id && (
                              <span style={{ background: '#f0fdfa', color: '#0f766e', border: '1px solid #99f6e4', padding: '1px 5px', borderRadius: '4px', fontWeight: 600 }}>
                                Repair: {unit.cts_repair_id}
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
                      </td>
                      <td>
                        <span className="badge" style={{ ...catBadge, fontSize: '10px', padding: '1px 6px' }}>
                          {unit.category_name}
                        </span>
                      </td>
                      <td className="font-mono" style={{ fontWeight: 600, color: '#0369a1', letterSpacing: '0.02em' }}>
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
                      <td>
                        <span
                          className="badge"
                          style={{
                            background: isCts ? '#f0fdfa' : isTransferParts ? '#ecfdf5' : isSvnr ? '#f3e8ff' : isCrbr ? '#fef3c7' : '#e0f2fe',
                            color: isCts ? '#0f766e' : isTransferParts ? '#047857' : isSvnr ? '#7e22ce' : isCrbr ? '#92400e' : '#0369a1',
                            border: isCts ? '1px solid #99f6e4' : isTransferParts ? '1px solid #a7f3d0' : isSvnr ? '1px solid #e9d5ff' : isCrbr ? '1px solid #fde68a' : '1px solid #bae6fd',
                            fontSize: '10.5px',
                            fontWeight: 700,
                            padding: '2px 6px',
                            borderRadius: '4px'
                          }}
                        >
                          {isCts ? 'CTS - Convert to Stock' : isTransferParts ? 'Transfer Parts' : isSvnr ? 'SVNR' : isCrbr ? 'DC – CRBR' : 'MDC – Forecasting'}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={(e) => handleSimulatePack(unit, e)}
                          style={{ padding: '3px 8px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px', borderRadius: '4px' }}
                          title={`Pack ${unit.part_number} (${unit.serial_number}) into Box #${boxNumber}`}
                        >
                          <Plus size={12} />
                          <span>Pack</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Corporate Packing List Live Preview */}
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h3 style={{ margin: 0 }}>Live Packing Manifest Preview</h3>
              <span className="badge" style={{ background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' }}>
                <Check size={11} style={{ display: 'inline', marginRight: '3px' }} />
                Persistent Draft
              </span>
              <select
                className="packing-inline-input"
                style={{
                  fontWeight: 700,
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '4px',
                  background: currentShipment.status === 'pending_pickup' ? '#fffbeb' : '#f1f5f9',
                  color: currentShipment.status === 'pending_pickup' ? '#b45309' : '#475569',
                  border: currentShipment.status === 'pending_pickup' ? '1px solid #fde68a' : '1px solid #cbd5e1',
                  cursor: 'pointer'
                }}
                value={currentShipment.status === 'pending_pickup' ? 'pending_pickup' : 'draft'}
                onChange={async (e) => {
                  const newSt = e.target.value;
                  markLocalDraftEdit();
                  if (currentShipment?.id && shipments.some(s => s.id === currentShipment.id)) {
                    await handleStatusChange(currentShipment.id, newSt);
                  } else {
                    setCurrentShipment(prev => ({ ...prev, status: newSt }));
                    showToast(`Packing list status set to ${newSt === 'pending_pickup' ? 'Ready for Pickup' : 'Draft'}`, 'info');
                  }
                }}
                title="Packing list status: Draft while editing, Ready for Pickup when finalized"
              >
                <option value="draft">DRAFT (Editing)</option>
                <option value="pending_pickup">READY FOR PICKUP</option>
              </select>
            </div>
            <p style={{ fontSize: '12.5px', color: 'var(--text-muted)', marginTop: '2px' }}>
              Formatted identically to Apple Authorized Service Partner corporate standard
            </p>
          </div>

          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            {/* Quick Search */}
            <div style={{ position: 'relative', width: '200px' }}>
              <Search size={13} style={{ position: 'absolute', left: '8px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                type="text"
                placeholder="Search packed items..."
                value={manifestSearch}
                onChange={(e) => setManifestSearch(e.target.value)}
                className="form-input"
                style={{ paddingLeft: '26px', height: '34px', fontSize: '12px', width: '100%' }}
              />
            </div>

            {currentShipment.items && currentShipment.items.length > 0 && (
              <>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleDownloadXLSX(currentShipment, currentShipment.items || [], selectedSite)}
                  style={{
                    height: '34px',
                    background: '#f0fdf4',
                    color: '#15803d',
                    borderColor: '#bbf7d0',
                    fontWeight: 600,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    cursor: 'pointer'
                  }}
                  title="Download Packing List as Excel (.xlsx) spreadsheet backup"
                >
                  <FileSpreadsheet size={15} color="#16a34a" />
                  <span>Download XLSX</span>
                </button>

                <button
                  className="btn btn-danger btn-sm"
                  onClick={() => setIsClearModalOpen(true)}
                  style={{ height: '34px' }}
                  title="Remove all parts and return them to In-Stock inventory"
                >
                  <RotateCcw size={13} />
                  <span>Clear Draft</span>
                </button>
              </>
            )}

            {shipments.some(s => s.id === currentShipment?.id && s.status === 'draft') && (
              <button
                className="btn btn-secondary btn-sm"
                onClick={handleStartNewShipment}
                style={{
                  height: '34px',
                  background: '#f8fafc',
                  color: '#475569',
                  borderColor: '#cbd5e1',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  cursor: 'pointer'
                }}
                title="Start a new blank Pick List for another site while keeping this saved draft stored"
              >
                <Plus size={14} />
                <span>New Pick List</span>
              </button>
            )}

            <button
              className="btn btn-secondary btn-sm"
              onClick={handleSaveDraft}
              disabled={isSavingDraft}
              style={{
                height: '34px',
                background: '#f0f9ff',
                color: '#0284c7',
                borderColor: '#bae6fd',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                cursor: isSavingDraft ? 'not-allowed' : 'pointer'
              }}
              title="Save current Pick List progress as draft without marking as Ready for Pickup"
            >
              {isSavingDraft ? <Loader2 size={15} className="spin" /> : <Save size={15} color="#0284c7" />}
              <span>{isSavingDraft ? 'Saving Draft...' : 'Save Draft'}</span>
            </button>

            <button
              className="btn btn-primary btn-sm"
              onClick={handleOpenFinalizeModal}
              disabled={isFinalizingShipment}
              style={{
                height: '34px',
                background: '#0284c7',
                borderColor: '#0284c7',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                cursor: isFinalizingShipment ? 'not-allowed' : 'pointer'
              }}
              title="Finalize and save packing list with download options (PL Only, PL + Declaration Form, or Save Only)"
            >
              <CheckCircle2 size={15} />
              <span>Finalize & Save Packing List</span>
            </button>
          </div>
        </div>

        {/* Exact Corporate Packing List Sheet Matching PDF standard */}
        <div className="packing-list-sheet">
          {/* Top Title Banner */}
          <div className="packing-list-header-banner">
            <h2>Packing List</h2>
          </div>

          {/* Company Branding & Metadata Block — 1:1 Parity with Corporate PDF */}
          <div
            className="packing-company-meta"
            style={{
              alignItems: 'stretch',
              paddingBottom: '14px',
              marginBottom: '14px',
              borderBottom: '1px solid #e2e8f0'
            }}
          >
            <div
              className="packing-company-brand"
              style={{
                flexDirection: 'column',
                alignItems: 'flex-start',
                justifyContent: 'flex-start',
                gap: '6px'
              }}
            >
              <div style={{ overflow: 'hidden', lineHeight: 0 }}>
                <img
                  src={mdcDcLogoNoBg}
                  alt="Mobile Care Distribution Center Logo"
                  className="packing-company-logo"
                  style={{
                    width: '215px',
                    height: 'auto',
                    objectFit: 'contain',
                    display: 'block',
                    marginLeft: '-15px',
                    marginTop: '-19px',
                    marginBottom: '-9px'
                  }}
                />
              </div>
              <div className="packing-company-address" style={{ marginTop: '4px' }}>
                <h3 className="packing-company-name" style={{ marginBottom: '2px' }}>
                  MOBILE CARE SERVICES PHILS. INC.
                </h3>
                <p className="packing-company-line">Business and Distribution Center</p>
                <p className="packing-company-line">2/L Northeast Square, #47 Connecticut St., Northeast Greenhills</p>
                <p className="packing-company-line" style={{ margin: 0 }}>San Juan City, Metro Manila</p>
              </div>
            </div>

            {/* Right Meta Card (matching PDF rounded #F8FAFC card, preserving App.css 2-col grid) */}
            <div
              className="packing-invoice-meta"
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '6px',
                padding: '10px 14px',
                width: '340px',
                flexShrink: 0,
                alignContent: 'center'
              }}
            >
              <div className="packing-invoice-meta-row">
                <strong style={{ color: '#475569' }}>INVOICE REF:</strong>
                <input
                  type="text"
                  className="packing-inline-input font-mono"
                  style={{ fontWeight: 700, color: '#0f172a', minWidth: 0, letterSpacing: '-0.01em' }}
                  value={currentShipment.invoice_ref || ''}
                  placeholder="___________________"
                  title="Click to edit Invoice Reference"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, invoice_ref: e.target.value }))}
                />
              </div>
              <div className="packing-invoice-meta-row">
                <strong style={{ color: '#475569' }}>CREATED DATE:</strong>
                <input
                  type="text"
                  className="packing-inline-input"
                  value={currentShipment.created_date ?? (currentShipment.created_at ? new Date(currentShipment.created_at).toLocaleDateString('en-US') : new Date().toLocaleDateString('en-US'))}
                  title="Created Date"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, created_date: e.target.value }))}
                />
              </div>
              <div className="packing-invoice-meta-row">
                <strong style={{ color: '#475569' }}>SHIPMENT DATE:</strong>
                <input
                  type="text"
                  className="packing-inline-input"
                  value={currentShipment.shipment_date || ''}
                  placeholder="___________________"
                  title="Shipment Date"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, shipment_date: e.target.value }))}
                />
              </div>
              <div className="packing-invoice-meta-row">
                <strong style={{ color: '#475569' }}>TRACKING NUMBER:</strong>
                <input
                  type="text"
                  className="packing-inline-input font-mono"
                  value={currentShipment.tracking_number || ''}
                  placeholder="___________________"
                  title="Tracking Number"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, tracking_number: e.target.value }))}
                />
              </div>
              <div className="packing-invoice-meta-row">
                <strong style={{ color: '#475569' }}>BOX/S #:</strong>
                <span className="packing-meta-val">
                  {currentShipment.box_number_label || `${boxNumber}/${totalBoxes}`}
                </span>
              </div>
              <div className="packing-invoice-meta-row">
                <strong style={{ color: '#475569' }}>COURIER:</strong>
                <input
                  type="text"
                  className="packing-inline-input"
                  value={getShipmentCourierDisplay(currentShipment, currentShipment.items)}
                  placeholder="Lite Express"
                  title="Click to edit Courier"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, carrier: e.target.value, courier: e.target.value }))}
                />
              </div>
              {(() => {
                const rawTsVal = currentShipment.transfer_slip_number || currentShipment.transfer_slip || '';
                const hasTransferSlip = Boolean(String(rawTsVal).trim());
                return (
                  <div className="packing-invoice-meta-row">
                    <strong
                      style={{
                        color: '#475569',
                        ...(hasTransferSlip ? {} : { marginTop: '12px', alignSelf: 'end', paddingBottom: '2px' })
                      }}
                    >
                      TRANSFER SLIP #:
                    </strong>
                    <input
                      type="text"
                      className="packing-inline-input font-mono"
                      style={
                        hasTransferSlip
                          ? undefined
                          : {
                              marginTop: '12px',
                              height: '26px',
                              lineHeight: '24px',
                              borderBottom: '1.5px solid #64748b',
                              borderRadius: 0,
                              padding: '0 2px 2px 2px'
                            }
                      }
                      value={rawTsVal}
                      placeholder={hasTransferSlip ? '___________________' : ''}
                      title={hasTransferSlip ? 'Click to edit Transfer Slip Number' : 'Leave blank for manual handwritten Transfer Slip #, or click to enter digitally'}
                      onChange={(e) => setCurrentShipment(prev => ({ ...prev, transfer_slip_number: e.target.value }))}
                    />
                  </div>
                );
              })()}
            </div>
          </div>

          {/* Ship To Section */}
          <div className="packing-shipto-section">
            <div style={{ display: 'flex', gap: '14px', alignItems: 'flex-start' }}>
              <strong style={{ minWidth: '55px', fontSize: '11px', color: '#0f172a' }}>Ship To:</strong>
              <div>
                <div style={{ fontSize: '11.5px', fontWeight: 700, color: selectedSite ? '#0f172a' : '#d97706', textTransform: 'uppercase', letterSpacing: '0.01em' }}>
                  {selectedSite?.name || '— PLEASE SELECT DESTINATION SITE —'}
                </div>
                <div style={{ color: selectedSite ? '#475569' : '#94a3b8', fontSize: '10.5px', marginTop: '2px', lineHeight: '1.4' }}>
                  {selectedSite?.address || 'Click "Select Site" above to choose the target receiving branch.'}
                </div>
              </div>
            </div>
          </div>

          {/* Packing Manifest Table */}
          {(() => {
            const hydratedPreviewItems = hydrateCtsItems(filteredManifestItems);
            const previewHasCts =
              hydratedPreviewItems.some(it => Boolean(it?.is_cts || isUnitCts(it))) ||
              /\bCTS\b/i.test(String(currentShipment?.remarks || '')) ||
              String(currentShipment?.remarks || '').toUpperCase().includes('CONVERT TO STOCK');

            return (
              <div className="packing-table-container">
                {previewHasCts && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '6px',
                      background: '#f0fdfa',
                      border: '1px solid #99f6e4',
                      borderLeft: '4px solid #0d9488',
                      borderRadius: '6px',
                      padding: '6px 10px',
                      marginBottom: '8px'
                    }}
                  >
                    <span style={{ fontSize: '10.5px', fontWeight: 800, color: '#0f766e', letterSpacing: '0.03em' }}>
                      CTS — CONVERT TO STOCK DISPATCH MANIFEST
                    </span>
                    <span style={{ fontSize: '9.5px', color: '#475569', fontWeight: 600 }}>
                      Complete Device / Whole-Unit &amp; Reference Traceability Record
                    </span>
                  </div>
                )}

                <table className="packing-manifest-table">
                  <thead>
                    {previewHasCts ? (
                      <tr>
                        <th style={{ width: '26px', background: '#0f766e' }}>#</th>
                        <th style={{ width: '115px', textAlign: 'left', paddingLeft: '8px', background: '#0f766e' }}>PART # / MODEL</th>
                        <th style={{ textAlign: 'left', paddingLeft: '8px', background: '#0f766e' }}>DESCRIPTION &amp; STOCK</th>
                        <th style={{ width: '135px', background: '#0f766e' }}>SERIAL NUMBER</th>
                        <th style={{ width: '150px', textAlign: 'left', paddingLeft: '8px', background: '#0f766e' }}>REFERENCE IDS</th>
                        <th style={{ width: '115px', textAlign: 'left', paddingLeft: '8px', background: '#0f766e' }}>ORIGIN / RECV</th>
                        <th style={{ width: '108px', background: '#0f766e' }}>OPENED/SEALED</th>
                        <th style={{ width: '40px', background: '#0f766e' }}>BOX</th>
                        <th className="hide-on-print" style={{ width: '28px', textAlign: 'center', padding: 0, background: '#0f766e' }}></th>
                      </tr>
                    ) : (
                      <tr>
                        <th style={{ width: '40px' }}>#</th>
                        <th style={{ width: '130px' }}>PART NUMBER</th>
                        <th style={{ textAlign: 'left', paddingLeft: '10px' }}>DESCRIPTION</th>
                        <th style={{ width: '210px' }}>SERIAL NUMBER</th>
                        <th style={{ width: '60px' }}>BOX #</th>
                        <th className="hide-on-print" style={{ width: '32px', textAlign: 'center', padding: 0 }}></th>
                      </tr>
                    )}
                  </thead>
                  <tbody>
                    {hydratedPreviewItems.length === 0 ? (
                      <tr>
                        <td colSpan={previewHasCts ? 9 : 6} style={{ textAlign: 'center', padding: '32px', color: '#94a3b8', fontSize: '11.5px' }}>
                          {manifestSearch ? `No packed items match "${manifestSearch}"` : 'No items packed yet. Scan parts or import spreadsheet above.'}
                        </td>
                      </tr>
                    ) : (
                      hydratedPreviewItems.map((it, i) => {
                        const itemBoxDisplay = it.box_number 
                          ? (String(it.box_number).includes('/') ? it.box_number : `${it.box_number}/${totalBoxes}`)
                          : `${boxNumber}/${totalBoxes}`;

                        if (previewHasCts) {
                          const compactOrigin = it.cts_origin_site
                            ? String(it.cts_origin_site).replace(/MOBILECARE\s*-\s*/i, '')
                            : '—';
                          return (
                            <tr key={i} className={i % 2 === 1 ? 'packing-table-row-alt' : ''}>
                              <td style={{ textAlign: 'center', color: '#64748b', verticalAlign: 'middle' }}>{i + 1}</td>
                              <td style={{ textAlign: 'left', paddingLeft: '8px', verticalAlign: 'middle' }}>
                                <div style={{ fontWeight: 800, color: '#0f172a', fontFamily: 'var(--font-sans)' }}>{it.part_number}</div>
                                {(it.cts_model || it.iphone_model) && (
                                  <div style={{ fontSize: '9.5px', color: '#475569', marginTop: '2px' }}>{it.cts_model || it.iphone_model}</div>
                                )}
                              </td>
                              <td style={{ textAlign: 'left', paddingLeft: '8px', verticalAlign: 'middle' }}>
                                <div style={{ color: '#0f172a', fontWeight: 500 }}>{it.cts_part_description || it.description}</div>
                                {it.cts_stock_type && (
                                  <div style={{ fontSize: '9.5px', color: '#0f766e', fontWeight: 700, marginTop: '2px' }}>
                                    Type: {it.cts_stock_type}
                                  </div>
                                )}
                              </td>
                              <td style={{ textAlign: 'center', fontWeight: 700, color: '#0369a1', fontFamily: 'var(--font-sans)', verticalAlign: 'middle' }}>
                                {it.serial_number}
                              </td>
                              <td style={{ textAlign: 'left', paddingLeft: '8px', fontSize: '9.5px', lineHeight: 1.45, color: '#1e293b', verticalAlign: 'middle' }}>
                                {it.cts_repair_id && <div><strong>Repair:</strong> {it.cts_repair_id}</div>}
                                {it.cts_co_number && <div><strong>CO:</strong> {it.cts_co_number}</div>}
                                {it.cts_ar_number && <div><strong>AR:</strong> {it.cts_ar_number}</div>}
                                {!it.cts_repair_id && !it.cts_co_number && !it.cts_ar_number && <span style={{ color: '#94a3b8' }}>—</span>}
                              </td>
                              <td style={{ textAlign: 'left', paddingLeft: '8px', fontSize: '9.5px', lineHeight: 1.45, color: '#334155', verticalAlign: 'middle' }}>
                                <div style={{ fontWeight: 600 }}>{compactOrigin}</div>
                                {it.cts_received_date && (
                                  <div style={{ color: '#64748b' }}>Recv: {it.cts_received_date}</div>
                                )}
                              </td>
                              <td style={{ textAlign: 'center', verticalAlign: 'middle', padding: '3px 4px' }}>
                                <select
                                  value={it.cts_seal_status || ''}
                                  onChange={(e) => {
                                    const nextStatus = e.target.value;
                                    const targetSn = cleanSerialNumberInput(it.serial_number || it.serialNumber || '');
                                    setCurrentShipment(prev => ({
                                      ...prev,
                                      items: (prev.items || []).map(row =>
                                        cleanSerialNumberInput(row.serial_number || row.serialNumber || '') === targetSn
                                          ? { ...row, cts_seal_status: nextStatus }
                                          : row
                                      )
                                    }));
                                  }}
                                  style={{
                                    width: '100%',
                                    fontSize: '10px',
                                    fontWeight: 700,
                                    padding: '3px 4px',
                                    borderRadius: '4px',
                                    border: it.cts_seal_status === 'Opened'
                                      ? '1px solid #ef4444'
                                      : it.cts_seal_status === 'Sealed'
                                      ? '1px solid #22c55e'
                                      : '1px solid #94a3b8',
                                    background: it.cts_seal_status === 'Opened'
                                      ? '#fef2f2'
                                      : it.cts_seal_status === 'Sealed'
                                      ? '#f0fdf4'
                                      : '#f8fafc',
                                    color: it.cts_seal_status === 'Opened'
                                      ? '#dc2626'
                                      : it.cts_seal_status === 'Sealed'
                                      ? '#15803d'
                                      : '#475569',
                                    cursor: 'pointer'
                                  }}
                                  title="Physically check part: Select whether the CTS unit is Sealed (Unopened) or Opened"
                                >
                                  <option value="">Select...</option>
                                  <option value="Sealed">Sealed (No)</option>
                                  <option value="Opened">Opened (Yes)</option>
                                </select>
                              </td>
                              <td style={{ textAlign: 'center', fontWeight: 700, verticalAlign: 'middle' }}>{itemBoxDisplay}</td>
                              <td className="hide-on-print" style={{ textAlign: 'center', padding: '2px', verticalAlign: 'middle' }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => handleRemoveItem(it.serial_number)}
                                  title="Remove part from packing list & return to DC in-stock inventory"
                                  style={{
                                    background: 'transparent',
                                    color: '#94a3b8',
                                    border: 'none',
                                    padding: '2px 4px',
                                    borderRadius: '4px',
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    transition: 'all 0.15s'
                                  }}
                                  onMouseEnter={(e) => { e.currentTarget.style.color = '#ef4444'; e.currentTarget.style.background = '#fee2e2'; }}
                                  onMouseLeave={(e) => { e.currentTarget.style.color = '#94a3b8'; e.currentTarget.style.background = 'transparent'; }}
                                >
                                  <Trash2 size={12} />
                                </button>
                              </td>
                            </tr>
                          );
                        }

                        return (
                          <tr key={i} className={i % 2 === 1 ? 'packing-table-row-alt' : ''}>
                            <td style={{ textAlign: 'center', color: '#64748b' }}>{i + 1}</td>
                            <td style={{ textAlign: 'center', fontWeight: 700, fontFamily: 'var(--font-sans)' }}>{it.part_number}</td>
                            <td style={{ textAlign: 'left', paddingLeft: '10px' }}>{it.description}</td>
                            <td style={{ textAlign: 'center', fontFamily: 'var(--font-sans)' }}>{it.serial_number}</td>
                            <td style={{ textAlign: 'center' }}>{itemBoxDisplay}</td>
                            <td className="hide-on-print" style={{ textAlign: 'center', padding: '2px' }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => handleRemoveItem(it.serial_number)}
                                title="Remove part from packing list & return to DC in-stock inventory"
                                style={{
                                  background: 'transparent',
                                  color: '#94a3b8',
                                  border: 'none',
                                  padding: '2px 4px',
                                  borderRadius: '4px',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  transition: 'all 0.15s'
                                }}
                                onMouseEnter={(e) => { e.currentTarget.style.color = '#ef4444'; e.currentTarget.style.background = '#fee2e2'; }}
                                onMouseLeave={(e) => { e.currentTarget.style.color = '#94a3b8'; e.currentTarget.style.background = 'transparent'; }}
                              >
                                <Trash2 size={12} />
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            );
          })()}

          {/* Remarks & Totals Block */}
          <div className="packing-summary-bar">
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', flex: 1, minWidth: '240px', marginRight: '16px' }}>
              <span style={{ fontWeight: 700, fontSize: '11px', color: '#0f172a' }}>Remarks</span>
              <input
                type="text"
                className="packing-inline-input packing-inline-input-left"
                style={{ width: '100%', fontWeight: 400, fontSize: '11px', color: '#0f172a' }}
                value={currentShipment.remarks ?? 'KGB PARTS'}
                placeholder="KGB PARTS"
                title="Click to edit Remarks"
                onChange={(e) => setCurrentShipment(prev => ({ ...prev, remarks: e.target.value }))}
              />
            </div>

            <div className="packing-totals-box">
              <div className="packing-total-row">
                <div className="packing-total-label">TOTAL QTY</div>
                <div className="packing-total-val">{currentShipment.items?.length || 0}</div>
              </div>
              <div className="packing-total-row">
                <div className="packing-total-label">TOTAL BOXES</div>
                <div className="packing-total-val">{totalBoxes}</div>
              </div>
              <div className="packing-total-row">
                <div className="packing-total-label">DECLARED VALUE</div>
                <div className="packing-total-val">
                  {`PHP ${totalDeclaredValuePHP.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                </div>
              </div>
            </div>
          </div>

          {/* Signatures Row */}
          <div className="packing-signatures">
            <div className="packing-sig-col">
              <div className="packing-sig-item">
                <strong className="packing-sig-title">Prepared and Counted by:</strong>
                <input
                  type="text"
                  className="packing-inline-input packing-inline-input-left packing-sig-val"
                  value={currentShipment.prepared_by_name || ''}
                  placeholder="Enter name..."
                  title="Click to enter Prepared By name"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, prepared_by_name: e.target.value }))}
                />
              </div>
              <div className="packing-sig-item">
                <strong className="packing-sig-title">Receiving Branch Signature:</strong>
                <input
                  type="text"
                  className="packing-inline-input packing-inline-input-left packing-sig-val"
                  value={
                    currentShipment.receiving_signature &&
                    !((currentShipment.receiving_signature === 'APP RM' || currentShipment.receiving_signature === 'APP  RM') && resolveSiteBranchCode(selectedSite, currentShipment) !== 'APP RM')
                      ? currentShipment.receiving_signature
                      : resolveSiteBranchCode(selectedSite, currentShipment)
                  }
                  placeholder={resolveSiteBranchCode(selectedSite, currentShipment)}
                  title="Click to edit Receiving Branch Signature (ASP, ABR, etc.)"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, receiving_signature: e.target.value }))}
                />
              </div>
              <div className="packing-sig-item" style={{ marginTop: '3px' }}>
                <strong className="packing-sig-title">Receiving Staff Name:</strong>
                <input
                  type="text"
                  className="packing-inline-input packing-inline-input-left packing-sig-val"
                  value={currentShipment.received_by_name ?? ((currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? (currentUser?.fullName || currentUser?.name || '') : '')}
                  placeholder={(currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? (currentUser?.fullName || currentUser?.name || 'PMG Staff Name') : 'Branch Staff Name'}
                  title="Click to edit Receiving Staff Name (auto-filled for PMG users)"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, received_by_name: e.target.value }))}
                />
              </div>
            </div>

            <div className="packing-sig-col packing-sig-col-right">
              <div className="packing-sig-item">
                <strong className="packing-sig-title">Verified by:</strong>
                <input
                  type="text"
                  className="packing-inline-input packing-inline-input-left packing-sig-val"
                  value={currentShipment.verified_by_name ?? 'Anjo Alcazar'}
                  placeholder="Anjo Alcazar"
                  title="Click to edit Verified By"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, verified_by_name: e.target.value }))}
                />
              </div>
              <div className="packing-sig-item">
                <strong className="packing-sig-title">Pickup By:</strong>
                <input
                  type="text"
                  className="packing-inline-input packing-inline-input-left packing-sig-val"
                  value={currentShipment.pickup_by_name || (currentShipment.carrier === 'Utility' ? 'Utility' : '')}
                  placeholder={currentShipment.carrier === 'Utility' ? 'Utility' : '___________________'}
                  title="Click to edit Pickup By"
                  onChange={(e) => setCurrentShipment(prev => ({ ...prev, pickup_by_name: e.target.value }))}
                />
              </div>
            </div>
          </div>

          {/* Document Confidentiality & Pagination Footer */}
          <div className="packing-sheet-footer">
            <span>CONFIDENTIAL — MOBILE CARE SERVICES PHILS. INC. (DISTRIBUTION CENTER)</span>
            <span>Page 1 of {Math.max(1, Math.ceil((currentShipment.items?.length || 0) / 50))}</span>
          </div>
        </div>
      </div>

      {/* Active Drafts & Pending Manifests Section */}
      <div className="card" style={{ marginTop: '24px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ background: '#e0e7ff', color: '#4338ca', padding: '8px', borderRadius: '8px' }}>
              <FileText size={20} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '16.5px' }}>Active Packing Drafts & Pending Manifests</h3>
              <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                Active in-progress packing lists and pending manifests. Shipped and confirmed records are archived in the Shipments page.
              </p>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {draftShipments.some(s => s.status !== 'pending_pickup') && (
              <button
                className="btn btn-sm"
                onClick={async () => {
                  const unreadyDrafts = draftShipments.filter(s => s.status !== 'pending_pickup');
                  if (unreadyDrafts.length === 0) return;
                  if (window.confirm(`Update status of all ${unreadyDrafts.length} draft packing list(s) to "Ready for Pickup"?`)) {
                    setStatusLoadingState({
                      isOpen: true,
                      invoiceRef: `${unreadyDrafts.length} Packing Lists`,
                      siteName: 'All Draft Sites',
                      targetStatus: 'Ready for Pickup'
                    });
                    const startTime = Date.now();
                    try {
                      for (const ds of unreadyDrafts) {
                        let extraData = {};
                        try {
                          const dest = (sites || []).find(s => s.id === ds.site_id || s.name === ds.site_name) || {};
                          const sourceItems = ds.items && ds.items.length > 0 ? ds.items : [];
                          const resolvedRider = getShipmentRiderName(ds, shipments);
                          const driveRes = await autoArchivePackingListToDrive(ds, sourceItems, dest, {
                            supervisorName: supervisorSettings?.supervisor_name || ds.verified_by_name || 'Anjo Alcazar',
                            supervisorTitle: supervisorSettings?.supervisor_title || 'MDC Supervisor of DC',
                            guardOnDuty: ds.guard_on_duty || '',
                            pickupDate: ds.pickup_date || ds.shipment_date,
                            pickupByName: resolvedRider,
                            allShipments: shipments
                          });
                          if (driveRes?.success && driveRes?.webViewLink) {
                            extraData.google_drive_link = driveRes.webViewLink;
                            extraData.google_drive_file_id = driveRes.fileId;
                          }
                        } catch (e) {
                          console.warn('[Google Drive] Batch archive error:', e);
                        }

                        await updateShipmentStatus(ds.id, 'pending_pickup', extraData);
                        if (currentShipment?.id === ds.id) {
                          setCurrentShipment(prev => ({
                            ...prev,
                            status: 'pending_pickup',
                            ...(extraData.google_drive_link ? {
                              google_drive_link: extraData.google_drive_link,
                              google_drive_file_id: extraData.google_drive_file_id
                            } : {})
                          }));
                        }
                      }
                      const elapsed = Date.now() - startTime;
                      if (elapsed < 350) {
                        await new Promise(r => setTimeout(r, 350 - elapsed));
                      }
                      showToast(`Updated ${unreadyDrafts.length} packing list(s) to Ready for Pickup!`, 'success');
                    } finally {
                      setStatusLoadingState(null);
                    }
                  }
                }}
                style={{
                  padding: '4px 10px',
                  fontSize: '11.5px',
                  background: '#fffbeb',
                  color: '#b45309',
                  borderColor: '#fde68a',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  cursor: 'pointer'
                }}
                title="Mark all active draft packing lists as Ready for Pickup"
              >
                <CheckCircle2 size={13} />
                <span>Mark All Ready for Pickup</span>
              </button>
            )}
            <button
              className="btn btn-sm"
              onClick={async () => {
                if (typeof reconcileCompletedDrafts === 'function') {
                  await reconcileCompletedDrafts(null, { silent: false });
                }
              }}
              style={{
                padding: '4px 10px',
                fontSize: '11.5px',
                background: '#f0f9ff',
                color: '#0369a1',
                borderColor: '#bae6fd',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                cursor: 'pointer'
              }}
              title="Synchronize and reconcile active drafts with completed shipments"
            >
              <RefreshCw size={13} />
              <span>Sync with Shipments</span>
            </button>
            <span className="badge" style={{ background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' }}>
              <Database size={11} style={{ display: 'inline', marginRight: '4px' }} />
              {draftShipments.length} Active PL{draftShipments.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        {draftShipments.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '36px 20px', color: '#94a3b8', border: '1px dashed #e2e8f0', borderRadius: 'var(--radius-md)' }}>
            <FileText size={32} style={{ margin: '0 auto 8px', color: '#cbd5e1' }} />
            <p style={{ margin: 0, fontSize: '13.5px', fontWeight: 600, color: '#334155' }}>No active packing drafts pending.</p>
            <p style={{ margin: '4px 0 0 0', fontSize: '12px', color: '#94a3b8' }}>
              Scan parts above to build an outbound manifest. Once shipped, records are safely archived in the Shipments page.
            </p>
          </div>
        ) : (
          <div className="table-container">
            <table className="data-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Invoice Reference</th>
                <th>Destination Branch</th>
                <th>Total Parts</th>
                <th>Courier & Tracking</th>
                <th>Prepared / Verified</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {draftShipments.map(s => {
                const destSite = sites.find(st => st.id === s.site_id) || { code: s.site_code || 'HUB', name: s.site_name || 'Branch' };
                const formattedDate = s.created_date || (s.created_at ? new Date(s.created_at).toLocaleDateString('en-US') : 'Draft');
                return (
                  <tr key={s.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 600, color: '#b45309' }}>
                        <Clock size={13} color="#d97706" />
                        <span>{formattedDate}</span>
                      </div>
                    </td>
                    <td className="font-mono" style={{ fontWeight: 700, color: '#0f172a' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span>{s.invoice_ref || s.shipment_number}</span>
                        {(hydrateCtsItems(s.items || []).some(it => Boolean(it?.is_cts || isUnitCts(it))) || /\bCTS\b/i.test(String(s.remarks || ''))) && (
                          <span
                            className="badge"
                            style={{
                              background: '#f0fdfa',
                              color: '#0f766e',
                              border: '1px solid #99f6e4',
                              fontSize: '9.5px',
                              fontWeight: 800,
                              padding: '1px 6px',
                              borderRadius: '4px',
                              letterSpacing: '0.03em'
                            }}
                            title="CTS (Convert to Stock) Packing List"
                          >
                            CTS PL
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <strong>{destSite.code}</strong> <span style={{ color: '#64748b', fontSize: '11.5px' }}>({destSite.name})</span>
                    </td>
                    <td>
                      <span className="badge" style={{ background: '#e0f2fe', color: '#0369a1', fontWeight: 700 }}>
                        {s.items?.length || 0} units
                      </span>
                    </td>
                    <td style={{ fontSize: '12px' }}>
                      <div><strong>{s.carrier || s.courier || 'Lite Express'}</strong></div>
                      {s.tracking_number ? (
                        <div
                          className="font-mono select-all"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleCopyWaybill(s.tracking_number);
                          }}
                          style={{
                            fontSize: '13px',
                            fontWeight: 700,
                            color: copiedWaybill === String(s.tracking_number).replace(/^#\s*/, '').trim() ? '#15803d' : '#0f172a',
                            marginTop: '1.5px',
                            letterSpacing: '0.02em',
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '1px 5px',
                            marginLeft: '-5px',
                            borderRadius: '4px',
                            transition: 'background-color 0.15s ease'
                          }}
                          title={copiedWaybill === String(s.tracking_number).replace(/^#\s*/, '').trim() ? "Copied to clipboard!" : "Click to copy Waybill number"}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.backgroundColor = '#f1f5f9';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.backgroundColor = 'transparent';
                          }}
                        >
                          <span style={{ fontSize: '10.5px', fontWeight: 600, color: '#64748b', marginRight: '3px', textTransform: 'uppercase' }}>
                            Waybill
                          </span>
                          #{s.tracking_number}
                          {copiedWaybill === String(s.tracking_number).replace(/^#\s*/, '').trim() ? (
                            <span style={{ fontSize: '10.5px', color: '#16a34a', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '2px', marginLeft: '3px' }}>
                              <Check size={12} strokeWidth={2.5} />
                              Copied!
                            </span>
                          ) : (
                            <Copy size={11} color="#94a3b8" style={{ opacity: 0.7, flexShrink: 0, marginLeft: '2px' }} />
                          )}
                        </div>
                      ) : (
                        <span className="font-mono" style={{ fontSize: '11px', color: '#64748b' }}>
                          Pending Tracking
                        </span>
                      )}
                      {(() => {
                        const rider = getShipmentRiderName(s, shipments) || s.pickup_by_name || s.courier_name;
                        if (!rider) return null;
                        return (
                          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '1px' }}>
                            Rider: {rider}
                          </div>
                        );
                      })()}
                      {(s.transfer_slip_number || s.transfer_slip) && (() => {
                        const cleanTS = String(s.transfer_slip_number || s.transfer_slip).replace(/^TS[:#\s-]*/i, '').trim();
                        const isCopied = copiedTS === cleanTS;
                        return (
                          <div
                            className="font-mono select-all"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCopyTS(cleanTS);
                            }}
                            style={{
                              fontSize: '10.5px',
                              color: isCopied ? '#15803d' : '#0284c7',
                              marginTop: '2px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              padding: '1px 4px',
                              marginLeft: '-4px',
                              borderRadius: '4px',
                              transition: 'background-color 0.15s ease'
                            }}
                            title={isCopied ? "Copied to clipboard!" : "Click to copy TS number"}
                            onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#e0f2fe'; }}
                            onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                          >
                            <span style={{ fontWeight: 500, color: '#64748b' }}>TS:</span>
                            <span style={{ fontWeight: 700 }}>{cleanTS}</span>
                            {isCopied ? (
                              <span style={{ fontSize: '9.5px', color: '#16a34a', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '2px' }}>
                                <Check size={10} strokeWidth={2.5} />
                                Copied!
                              </span>
                            ) : (
                              <Copy size={10} color="#0284c7" style={{ opacity: 0.7 }} />
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td style={{ fontSize: '11.5px', color: '#475569' }}>
                      <div>By: <strong>{s.prepared_by_name || 'Warehouse Staff'}</strong></div>
                      <div>Ver: {s.verified_by_name || 'Anjo Alcazar'}</div>
                    </td>
                    <td>
                      {s.status === 'pending_pickup' ? (
                        <span
                          className="badge"
                          style={{
                            background: '#fffbeb',
                            color: '#b45309',
                            border: '1px solid #fde68a',
                            fontWeight: 700,
                            fontSize: '10.5px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '3px 8px',
                            borderRadius: '8px'
                          }}
                        >
                          <Clock size={11} />
                          <span>READY FOR PICKUP</span>
                        </span>
                      ) : s.status === 'shipped' ? (
                        <span
                          className="badge"
                          style={{
                            background: '#f0f9ff',
                            color: '#0369a1',
                            border: '1px solid #bae6fd',
                            fontWeight: 700,
                            fontSize: '10.5px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '3px 8px',
                            borderRadius: '8px'
                          }}
                        >
                          <Truck size={11} />
                          <span>SHIPPED</span>
                        </span>
                      ) : s.status === 'received_confirmed' ? (
                        <span
                          className="badge"
                          style={{
                            background: '#ecfdf5',
                            color: '#047857',
                            border: '1px solid #a7f3d0',
                            fontWeight: 700,
                            fontSize: '10.5px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '3px 8px',
                            borderRadius: '8px'
                          }}
                        >
                          <CheckCircle2 size={11} />
                          <span>RECEIVED</span>
                        </span>
                      ) : (
                        <span
                          className="badge"
                          style={{
                            background: '#f1f5f9',
                            color: '#475569',
                            border: '1px solid #cbd5e1',
                            fontWeight: 700,
                            fontSize: '10.5px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '3px 8px',
                            borderRadius: '8px'
                          }}
                        >
                          <FileText size={11} />
                          <span>DRAFT</span>
                        </span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        {s.status === 'draft' ? (
                          <button
                            className="btn btn-sm"
                            onClick={() => handleStatusChange(s.id, 'pending_pickup')}
                            title="Mark this packing list as Ready for Pickup"
                            style={{ padding: '4px 8px', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#fffbeb', color: '#b45309', borderColor: '#fde68a', fontWeight: 600 }}
                          >
                            <CheckCircle2 size={12} />
                            <span>Mark Ready</span>
                          </button>
                        ) : (
                          <button
                            className="btn btn-sm"
                            onClick={() => handleStatusChange(s.id, 'draft')}
                            title="Revert status to Draft for further edits"
                            style={{ padding: '4px 8px', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#f1f5f9', color: '#475569', borderColor: '#cbd5e1', fontWeight: 600 }}
                          >
                            <RotateCcw size={12} />
                            <span>Set Draft</span>
                          </button>
                        )}
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={() => {
                            const resumedItems = hydrateCtsItems(s.items || []);
                            const isResumedCts =
                              resumedItems.some(it => Boolean(it?.is_cts || isUnitCts(it))) ||
                              /\bCTS\b/i.test(String(s.remarks || '')) ||
                              String(s.remarks || '').toUpperCase().includes('CONVERT TO STOCK');
                            const hydratedShipment = {
                              ...s,
                              items: resumedItems,
                              is_manual_declared_value: false,
                              manual_declared_value: undefined
                            };
                            setCurrentShipment(hydratedShipment);
                            if (s.site_id) setSelectedSiteId(s.site_id);
                            if (s.total_boxes) setTotalBoxes(s.total_boxes);
                            if (s.box_number) setBoxNumber(s.box_number);
                            try {
                              localStorage.setItem(userDraftStorageKey, JSON.stringify(hydratedShipment));
                              localStorage.setItem('mdc_active_pack_draft', JSON.stringify(hydratedShipment));
                            } catch (e) {}
                            sendPresence(true, resumedItems);
                            showToast(`Loaded ${isResumedCts ? 'CTS ' : ''}draft ${s.invoice_ref || s.shipment_number} (${resumedItems.length} parts) into packing station`, 'info');
                            if (typeof window !== 'undefined') {
                              window.scrollTo({ top: 0, behavior: 'smooth' });
                            }
                          }}
                          title="Load this draft to continue packing"
                          style={{ padding: '4px 8px', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                        >
                          <Edit2 size={12} />
                          <span>Resume</span>
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => setInspectShipmentModal(s)}
                          title="View all serialized parts included in this draft"
                          style={{ padding: '4px 8px', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                        >
                          <Eye size={12} />
                          <span>Inspect</span>
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => handleRequestPrintOrPDF(s, s.items || [], destSite, 'pdf', true)}
                          title="Download Draft PDF Manifest"
                          style={{ padding: '4px 8px', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                        >
                          <Download size={12} />
                          <span>PDF</span>
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => handleDownloadXLSX(s, s.items || [], destSite)}
                          title="Download Draft Excel (.xlsx) Backup"
                          style={{ padding: '4px 8px', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#f0fdf4', color: '#15803d', borderColor: '#bbf7d0' }}
                        >
                          <FileSpreadsheet size={12} color="#16a34a" />
                          <span>XLSX</span>
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={async () => {
                            if (window.confirm(`Dismiss draft manifest "${s.invoice_ref || s.shipment_number}" from workstation? (Completed shipments and inventory stock remain preserved)`)) {
                              if (typeof safeArchiveDraft === 'function') {
                                await safeArchiveDraft(s.id);
                              } else if (typeof deleteShipment === 'function') {
                                await deleteShipment(s.id);
                              }
                            }
                          }}
                          style={{
                            padding: '4px 8px',
                            fontSize: '11.5px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            background: '#fef2f2',
                            color: '#dc2626',
                            borderColor: '#fecaca',
                            fontWeight: 600
                          }}
                          title="Dismiss draft from active list (preserves inventory and completed shipments)"
                        >
                          <Trash2 size={12} />
                          <span>Dismiss</span>
                        </button>
                        {canUserDeleteRecord(s, currentUser) && (
                          <button
                            className="btn btn-danger btn-sm"
                            onClick={() => {
                              if (window.confirm(`Permanently delete draft packing list "${s.invoice_ref || s.shipment_number}"? This will return its parts to DC stock.`)) {
                                deleteShipment(s.id);
                              }
                            }}
                            title="Delete Draft and Revert Units to Stock"
                            style={{ padding: '4px 8px', fontSize: '11.5px', background: '#fee2e2', color: '#dc2626', borderColor: '#fca5a5' }}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            </table>
          </div>
        )}
      </div>

      {/* --- Modal: Inspect Parts in Saved Manifest Record --- */}
      {inspectShipmentModal && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setInspectShipmentModal(null); }}>
          <div className="modal-content" style={{ maxWidth: '780px' }}>
            <div className="modal-header" style={{ background: '#0f172a' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: '#38bdf8', padding: '6px', borderRadius: '6px', color: '#0f172a' }}>
                  <PackageCheck size={20} />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '16.5px', margin: 0 }}>
                    Manifest {inspectShipmentModal.invoice_ref || inspectShipmentModal.shipment_number}
                  </h3>
                  <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                    Destination: {inspectShipmentModal.site_name || inspectShipmentModal.site_code || 'Service Hub'} • Date: {inspectShipmentModal.shipment_date || 'N/A'} • Total: {inspectShipmentModal.items?.length || 0} parts
                  </p>
                </div>
              </div>
              <button onClick={() => setInspectShipmentModal(null)} style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}>
                <X size={20} />
              </button>
            </div>

            <div className="modal-body" style={{ maxHeight: '420px', overflowY: 'auto' }}>
              <div
                style={{
                  marginBottom: '12px',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0'
                }}
              >
                <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '3px' }}>
                  Packing List Remarks
                </div>
                <div style={{ fontSize: '12.5px', fontWeight: 600, color: String(inspectShipmentModal.remarks || '').trim() ? '#0f172a' : '#94a3b8', fontStyle: String(inspectShipmentModal.remarks || '').trim() ? 'normal' : 'italic', whiteSpace: 'pre-wrap' }}>
                  {String(inspectShipmentModal.remarks || '').trim() || 'No remarks specified'}
                </div>
              </div>

              <table className="data-table" style={{ fontSize: '12px' }}>
                <thead>
                  <tr>
                    <th style={{ width: '40px' }}>#</th>
                    <th>Part Number</th>
                    <th>Description</th>
                    <th>Serial Number</th>
                    <th style={{ width: '60px', textAlign: 'center' }}>Box #</th>
                  </tr>
                </thead>
                <tbody>
                  {(inspectShipmentModal.items || []).map((it, idx) => (
                    <tr key={idx}>
                      <td style={{ textAlign: 'center', color: '#64748b' }}>{idx + 1}</td>
                      <td className="font-mono" style={{ fontWeight: 700 }}>{it.part_number}</td>
                      <td>{it.description}</td>
                      <td className="font-mono" style={{ color: '#0369a1', fontWeight: 600 }}>{it.serial_number}</td>
                      <td style={{ textAlign: 'center' }}>{it.box_number || 1}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
              <div style={{ fontSize: '12px', color: '#64748b' }}>
                Carrier: <strong>{inspectShipmentModal.carrier || 'Lite Express'}</strong> • Tracking:{' '}
                {inspectShipmentModal.tracking_number ? (
                  <span
                    className="font-mono"
                    onClick={() => handleCopyWaybill(inspectShipmentModal.tracking_number)}
                    style={{
                      cursor: 'pointer',
                      fontWeight: 600,
                      color: copiedWaybill === String(inspectShipmentModal.tracking_number).replace(/^#\s*/, '').trim() ? '#15803d' : '#0f172a',
                      padding: '1px 5px',
                      borderRadius: '3px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '2px',
                      transition: 'background-color 0.15s ease'
                    }}
                    title="Click to copy Waybill number"
                    onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = '#f1f5f9'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
                  >
                    #{inspectShipmentModal.tracking_number}
                    {copiedWaybill === String(inspectShipmentModal.tracking_number).replace(/^#\s*/, '').trim() ? (
                      <Check size={11} strokeWidth={2.5} color="#15803d" />
                    ) : (
                      <Copy size={10} color="#94a3b8" style={{ opacity: 0.7 }} />
                    )}
                  </span>
                ) : (
                  <span className="font-mono">None</span>
                )}
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  className="btn btn-secondary"
                  onClick={() => {
                    const dest = sites.find(s => s.id === inspectShipmentModal.site_id) || {};
                    handleRequestPrintOrPDF(inspectShipmentModal, inspectShipmentModal.items || [], dest, 'pdf', false);
                  }}
                  style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <Download size={14} />
                  <span>Download PDF</span>
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={() => {
                    const dest = sites.find(s => s.id === inspectShipmentModal.site_id) || {};
                    handleDownloadXLSX(inspectShipmentModal, inspectShipmentModal.items || [], dest);
                  }}
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', background: '#f0fdf4', color: '#15803d', borderColor: '#bbf7d0' }}
                >
                  <FileSpreadsheet size={14} color="#16a34a" />
                  <span>Download Excel (.xlsx)</span>
                </button>
                <button className="btn btn-primary" onClick={() => setInspectShipmentModal(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* --- Modal: Double-Check Part & Serial Details --- */}
      {stockInspectUnit && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setStockInspectUnit(null); }}>
          <div className="modal-content" style={{ maxWidth: '560px' }}>
            <div className="modal-header" style={{ background: '#0f172a' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: '#38bdf8', padding: '6px', borderRadius: '6px', color: '#0f172a' }}>
                  <Boxes size={20} />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '16.5px', margin: 0 }}>
                    Part Verification & Details
                  </h3>
                  <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                    Serialized DC Inventory Unit
                  </p>
                </div>
              </div>
              <button onClick={() => setStockInspectUnit(null)} style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}>
                <X size={20} />
              </button>
            </div>

            <div className="modal-body" style={{ padding: '20px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', background: '#f8fafc', padding: '14px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                  <div>
                    <span style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 600 }}>Part Number</span>
                    <div className="font-mono" style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                      {stockInspectUnit.part_number}
                    </div>
                  </div>
                  <div>
                    <span style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 600 }}>Category</span>
                    <div style={{ marginTop: '2px' }}>
                      <span className="badge" style={getCategoryBadgeStyle(stockInspectUnit.category_code)}>
                        {stockInspectUnit.category_name}
                      </span>
                    </div>
                  </div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <span style={{ fontSize: '11px', color: '#64748b', textTransform: 'uppercase', fontWeight: 600 }}>Description</span>
                    <div style={{ fontSize: '13px', fontWeight: 600, color: '#1e293b', marginTop: '2px' }}>
                      {stockInspectUnit.description}
                    </div>
                    {stockInspectUnit.iphone_model && (
                      <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                        Device Compatibility: <strong>{stockInspectUnit.iphone_model}</strong>
                      </div>
                    )}
                  </div>
                </div>

                <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', padding: '14px', borderRadius: '8px' }}>
                  <span style={{ fontSize: '11px', color: '#16a34a', textTransform: 'uppercase', fontWeight: 700 }}>Serial Number</span>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px' }}>
                    <span className="font-mono" style={{ fontSize: '15px', fontWeight: 700, color: '#047857', letterSpacing: '0.04em' }}>
                      {stockInspectUnit.serial_number}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleCopySerial(stockInspectUnit.serial_number)}
                      style={{ background: '#fff', fontSize: '11.5px', padding: '3px 8px', display: 'flex', alignItems: 'center', gap: '4px' }}
                    >
                      <Copy size={12} />
                      <span>{copiedSerial === stockInspectUnit.serial_number ? 'Copied!' : 'Copy S/N'}</span>
                    </button>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', fontSize: '12px' }}>
                  <div>
                    <span style={{ color: '#64748b' }}>Current Storage:</span>{' '}
                    <strong style={{ color: '#0f172a' }}>Distribution Center (DC-MDC)</strong>
                  </div>
                  <div>
                    <span style={{ color: '#64748b' }}>Inventory Status:</span>{' '}
                    <span className="badge badge-success" style={{ fontSize: '10.5px' }}>In Stock</span>
                  </div>
                  <div>
                    <span style={{ color: '#64748b' }}>Received Date:</span>{' '}
                    <strong>{stockInspectUnit.received_at ? new Date(stockInspectUnit.received_at).toLocaleDateString('en-US') : 'Recent Intake'}</strong>
                  </div>
                  <div>
                    <span style={{ color: '#64748b' }}>Received By:</span>{' '}
                    <strong>{stockInspectUnit.received_by || 'Warehouse Staff'}</strong>
                  </div>
                </div>
              </div>
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
              <button className="btn btn-secondary" onClick={() => setStockInspectUnit(null)}>
                Close
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  handleSimulatePack(stockInspectUnit);
                  setStockInspectUnit(null);
                }}
                style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                <PackageCheck size={16} />
                <span>Pack into Current Manifest (Box {boxNumber})</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- Safety Confirmation Modal: Clear Packing Draft --- */}
      {isClearModalOpen && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setIsClearModalOpen(false); }}>
          <div className="modal-content" style={{ maxWidth: '480px' }}>
            <div className="modal-header" style={{ background: '#991b1b' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangle size={20} color="#fff" />
                <h3 style={{ color: '#fff', fontSize: '16px', margin: 0 }}>Clear Active Packing Draft?</h3>
              </div>
              <button onClick={() => setIsClearModalOpen(false)} style={{ background: 'transparent', border: 'none', color: '#fff', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>
            <div className="modal-body" style={{ padding: '20px' }}>
              <p style={{ fontSize: '13.5px', color: 'var(--text-main)', marginBottom: '12px' }}>
                Are you sure you want to remove all <strong>{currentShipment.items?.length || 0} items</strong> from this packing draft?
              </p>
              <div style={{ background: '#fee2e2', border: '1px solid #fca5a5', padding: '10px 14px', borderRadius: 'var(--radius-md)', fontSize: '12px', color: '#991b1b' }}>
                <strong>Safety Note:</strong> All packed parts will be safely returned to <strong>In-Stock DC inventory</strong> so no stock is lost.
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setIsClearModalOpen(false)}>
                Cancel
              </button>
              <button className="btn btn-danger" onClick={handleConfirmClearDraft}>
                Yes, Clear Draft & Restore Stock
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- XLSX / CSV Import Modal Dialog --- */}
      {isImportModalOpen && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setIsImportModalOpen(false); }}>
          <div className="modal-content">
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: 'rgba(56, 189, 248, 0.15)', padding: '8px', borderRadius: '8px' }}>
                  <FileSpreadsheet size={22} color="#38bdf8" />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '17px', margin: 0 }}>Batch Pack Scan-Out (XLSX / CSV)</h3>
                  <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                    Bulk pack parts into Manifest for {selectedSite?.name || 'Selected Destination Site'}
                  </p>
                </div>
              </div>
              <button onClick={() => setIsImportModalOpen(false)} style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}>
                <X size={20} />
              </button>
            </div>

            <div className="modal-body">
              {/* Template Download Row */}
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
                  <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--text-main)' }}>Need a formatted scan-out template?</span>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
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

              {!parsedBatch ? (
                <div
                  className={`dropzone ${isDragging ? 'active' : ''}`}
                  onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={async (e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    if (e.dataTransfer.files?.[0]) await handleFileSelect(e.dataTransfer.files[0]);
                  }}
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
                    {isParsing ? 'Processing and validating batch file...' : isDragging ? 'Drop pack file here' : 'Click to browse or drag & drop scan-out file'}
                  </h4>
                  <p style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                    Supports Microsoft Excel (<strong>.xlsx, .xls</strong>) and <strong>.csv</strong> files
                  </p>
                  <span style={{ fontSize: '11.5px', color: 'var(--text-subtle)', marginTop: '8px' }}>
                    Columns: Part Number, Serial Number, Box Number, Destination Site
                  </span>
                </div>
              ) : (
                <div>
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
                    </div>
                    <button className="btn btn-secondary btn-sm" onClick={() => setParsedBatch(null)} style={{ fontSize: '12px', background: '#fff' }}>
                      <RefreshCw size={12} style={{ display: 'inline', marginRight: '4px' }} />
                      Choose Different File
                    </button>
                  </div>

                  {/* Summary Metric Cards */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px', marginBottom: '16px' }}>
                    <div className="import-stat-card">
                      <span className="import-stat-label">Total Rows</span>
                      <span className="import-stat-value">{parsedBatch.summary.total}</span>
                    </div>
                    <div className="import-stat-card" style={{ borderColor: '#bbf7d0', background: '#f0fdf4' }}>
                      <span className="import-stat-label" style={{ color: '#16a34a' }}>Ready to Pack</span>
                      <span className="import-stat-value" style={{ color: '#16a34a' }}>{parsedBatch.summary.valid}</span>
                    </div>
                    <div className="import-stat-card" style={{ borderColor: parsedBatch.summary.notFound > 0 ? '#fed7aa' : '#e2e8f0' }}>
                      <span className="import-stat-label" style={{ color: parsedBatch.summary.notFound > 0 ? '#ea580c' : 'var(--text-muted)' }}>
                        Not In DC Stock (Skip)
                      </span>
                      <span className="import-stat-value" style={{ color: parsedBatch.summary.notFound > 0 ? '#ea580c' : 'var(--text-muted)' }}>
                        {parsedBatch.summary.notFound}
                      </span>
                    </div>
                  </div>

                  {/* Filter tabs */}
                  <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                    <button className={`btn btn-sm ${importFilter === 'ALL' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setImportFilter('ALL')}>
                      All ({parsedBatch.items.length})
                    </button>
                    <button className={`btn btn-sm ${importFilter === 'VALID' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setImportFilter('VALID')}>
                      Ready ({parsedBatch.summary.valid})
                    </button>
                    {parsedBatch.summary.notFound > 0 && (
                      <button className={`btn btn-sm ${importFilter === 'NOT_FOUND' ? 'btn-danger' : 'btn-secondary'}`} onClick={() => setImportFilter('NOT_FOUND')}>
                        Not in Stock ({parsedBatch.summary.notFound})
                      </button>
                    )}
                  </div>

                  {/* Table */}
                  <div className="table-container" style={{ maxHeight: '240px', overflowY: 'auto' }}>
                    <table className="data-table" style={{ fontSize: '12.5px' }}>
                      <thead>
                        <tr>
                          <th>Row</th>
                          <th>Status</th>
                          <th>Part Number</th>
                          <th>Description</th>
                          <th>Serial Number</th>
                          <th>Box #</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredPreviewItems.map(item => (
                          <tr key={item.id}>
                            <td className="font-mono" style={{ fontSize: '11.5px' }}>#{item.rowNumber}</td>
                            <td>
                              {item.status === 'VALID' && (
                                <span className="badge badge-success" style={{ fontSize: '11px' }}>In Stock</span>
                              )}
                              {item.status === 'NOT_FOUND' && (
                                <span className="badge" style={{ background: '#fee2e2', color: '#dc2626', fontSize: '11px' }}>Not in Stock</span>
                              )}
                              {item.status === 'ALREADY_PACKED' && (
                                <span className="badge" style={{ background: '#fef3c7', color: '#b45309', fontSize: '11px' }}>Already Packed</span>
                              )}
                            </td>
                            <td className="font-mono"><strong>{item.partNumber}</strong></td>
                            <td>{item.description}</td>
                            <td className="font-mono" style={{ fontSize: '11.5px' }}>{item.serialNumber}</td>
                            <td>{item.boxNumber}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Mode Selector when current draft already has packed items */}
                  {currentShipment.items && currentShipment.items.length > 0 && (
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '16px',
                      background: '#f8fafc',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      border: '1px solid #cbd5e1',
                      marginTop: '12px',
                      flexWrap: 'wrap'
                    }}>
                      <span style={{ fontSize: '12px', fontWeight: 700, color: '#0f172a' }}>Import Mode:</span>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer', fontWeight: importMode === 'replace' ? 700 : 500 }}>
                        <input
                          type="radio"
                          name="importMode"
                          value="replace"
                          checked={importMode === 'replace'}
                          onChange={() => setImportMode('replace')}
                        />
                        <span>Sync / Replace Draft (Apply edits from Excel)</span>
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer', fontWeight: importMode === 'append' ? 700 : 500 }}>
                        <input
                          type="radio"
                          name="importMode"
                          value="append"
                          checked={importMode === 'append'}
                          onChange={() => setImportMode('append')}
                        />
                        <span>Append New Parts Only</span>
                      </label>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setIsImportModalOpen(false)}>
                Cancel
              </button>
              {parsedBatch && (
                <button
                  className="btn btn-primary"
                  onClick={handleConfirmBatchPack}
                  disabled={parsedBatch.summary.valid === 0}
                  style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <CheckCircle2 size={16} />
                  <span>
                    {importMode === 'replace' && currentShipment.items?.length > 0
                      ? `Sync & Replace Draft (${parsedBatch.summary.valid} Parts)`
                      : `Pack ${parsedBatch.summary.valid} Valid Units into Manifest`}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* --- Modal: Tracking Number Required for Official Print / PDF --- */}
      {trackingModalState && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setTrackingModalState(null); }}>
          <div className="modal-content" style={{ maxWidth: '580px', width: '95%' }}>
            <div className="modal-header" style={{ background: '#0f172a' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: '#38bdf8', padding: '6px', borderRadius: '6px', color: '#0f172a' }}>
                  <Download size={20} />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '15px', margin: 0 }}>
                    Dispatch Details &amp; Declaration Form Record
                  </h3>
                  <p style={{ color: '#94a3b8', fontSize: '11.5px', margin: '2px 0 0 0' }}>
                    Manifest {trackingModalState.shipment?.invoice_ref || trackingModalState.shipment?.shipment_number || 'Draft'} • Destination: {trackingModalState.site?.name || 'Service Hub'}
                  </p>
                </div>
              </div>
              <button onClick={() => setTrackingModalState(null)} style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}>
                <X size={20} />
              </button>
            </div>

            <form onSubmit={(e) => { e.preventDefault(); handleConfirmTrackingModal(); }}>
              <div className="modal-body" style={{ maxHeight: '72vh', overflowY: 'auto' }}>
                <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '10px 12px', marginBottom: '14px' }}>
                  <p style={{ margin: 0, fontSize: '12px', color: '#334155', lineHeight: 1.4 }}>
                    To generate the official 2-Page corporate Packing List and Declaration Form, please provide the courier and pickup details below.
                  </p>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '12px' }}>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label font-bold" style={{ fontSize: '12px' }}>
                      Booking ID / Airway Bill <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      type="text"
                      className="form-input font-mono"
                      placeholder="e.g. TRK-20227258, LAL-897123"
                      value={trackingModalState.trackingInput}
                      onChange={(e) => setTrackingModalState(prev => ({ ...prev, trackingInput: e.target.value }))}
                      autoFocus
                      required
                      style={{ fontSize: '12.5px' }}
                    />
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label font-bold" style={{ fontSize: '12px' }}>
                      Type of Courier <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Lalamove, Lite Express, Grab"
                      value={trackingModalState.carrierInput}
                      onChange={(e) => setTrackingModalState(prev => ({ ...prev, carrierInput: e.target.value }))}
                      required
                      style={{ fontSize: '12.5px' }}
                    />
                    {String(trackingModalState.carrierInput || '').toLowerCase().includes('lite express') && (
                      <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>Mode:</span>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            type="button"
                            onClick={() => setTrackingModalState(prev => ({ ...prev, shippingModeInput: 'Air', carrierInput: 'Lite Express (Air)' }))}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontSize: '11px',
                              fontWeight: 600,
                              cursor: 'pointer',
                              border: (trackingModalState.shippingModeInput === 'Air' || (!trackingModalState.shippingModeInput && !hasBatteryItem(trackingModalState.items)))
                                ? '1px solid #0284c7'
                                : '1px solid #cbd5e1',
                              background: (trackingModalState.shippingModeInput === 'Air' || (!trackingModalState.shippingModeInput && !hasBatteryItem(trackingModalState.items)))
                                ? '#0284c7'
                                : '#f8fafc',
                              color: (trackingModalState.shippingModeInput === 'Air' || (!trackingModalState.shippingModeInput && !hasBatteryItem(trackingModalState.items)))
                                ? '#ffffff'
                                : '#334155'
                            }}
                          >
                            <Plane size={11} /> Air
                          </button>
                          <button
                            type="button"
                            onClick={() => setTrackingModalState(prev => ({ ...prev, shippingModeInput: 'Land', carrierInput: 'Lite Express (Land)' }))}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontSize: '11px',
                              fontWeight: 600,
                              cursor: 'pointer',
                              border: (trackingModalState.shippingModeInput === 'Land' || (!trackingModalState.shippingModeInput && hasBatteryItem(trackingModalState.items)))
                                ? '1px solid #f59e0b'
                                : '1px solid #cbd5e1',
                              background: (trackingModalState.shippingModeInput === 'Land' || (!trackingModalState.shippingModeInput && hasBatteryItem(trackingModalState.items)))
                                ? '#d97706'
                                : '#f8fafc',
                              color: (trackingModalState.shippingModeInput === 'Land' || (!trackingModalState.shippingModeInput && hasBatteryItem(trackingModalState.items)))
                                ? '#ffffff'
                                : '#334155'
                            }}
                          >
                            <Truck size={11} /> Land
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '12px' }}>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px' }}>
                      Courier / Rider Name (Optional)
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Juan Dela Cruz (or leave blank)"
                      value={trackingModalState.courierNameInput}
                      onChange={(e) => setTrackingModalState(prev => ({ ...prev, courierNameInput: e.target.value }))}
                      style={{ fontSize: '12.5px' }}
                    />
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px' }}>
                      Guard on Duty (Optional)
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. SG. Roberto Cruz (or leave blank for physical sign)"
                      value={trackingModalState.guardOnDutyInput}
                      onChange={(e) => setTrackingModalState(prev => ({ ...prev, guardOnDutyInput: e.target.value }))}
                      style={{ fontSize: '12.5px' }}
                    />
                  </div>
                </div>

                <div className="form-group" style={{ marginBottom: '12px' }}>
                  <label className="form-label font-bold" style={{ fontSize: '12px' }}>
                    Date of Pickup <span style={{ color: '#dc2626' }}>*</span>
                  </label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="e.g. 8/30/2026"
                    value={trackingModalState.pickupDateInput}
                    onChange={(e) => setTrackingModalState(prev => ({ ...prev, pickupDateInput: e.target.value }))}
                    required
                    style={{ fontSize: '12.5px' }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '4px' }}>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px' }}>
                      Rider Contact Phone (Optional)
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. 0917-123-4567"
                      value={trackingModalState.riderPhoneInput}
                      onChange={(e) => setTrackingModalState(prev => ({ ...prev, riderPhoneInput: e.target.value }))}
                      style={{ fontSize: '12.5px' }}
                    />
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label" style={{ fontSize: '12px' }}>
                      Vehicle Plate # (Optional)
                    </label>
                    <input
                      type="text"
                      className="form-input font-mono"
                      placeholder="e.g. ABC 1234"
                      value={trackingModalState.vehiclePlateInput}
                      onChange={(e) => setTrackingModalState(prev => ({ ...prev, vehiclePlateInput: e.target.value }))}
                      style={{ fontSize: '12.5px' }}
                    />
                  </div>
                </div>
              </div>

              <div className="modal-footer" style={{ justifyContent: 'flex-end', gap: '8px' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isSubmittingTracking}
                  onClick={() => setTrackingModalState(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingTracking}
                  className="btn btn-primary"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    opacity: isSubmittingTracking ? 0.75 : 1,
                    cursor: isSubmittingTracking ? 'not-allowed' : 'pointer'
                  }}
                >
                  {isSubmittingTracking ? (
                    <>
                      <Loader2 size={14} className="spin" />
                      <span>Saving Dispatch Details...</span>
                    </>
                  ) : (
                    <>
                      <Download size={14} />
                      <span>Save &amp; Download PDF (2 Pages)</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* --- Modal: Searchable Destination Branch Site Selector --- */}
      {isSiteModalOpen && (
        <div
          className="modal-backdrop"
          onClick={(e) => { if (e.target === e.currentTarget) setIsSiteModalOpen(false); }}
          style={{ zIndex: 1100 }}
        >
          <div className="modal-content" style={{ maxWidth: '840px', width: '95%', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}>
            {/* Modal Header */}
            <div className="modal-header" style={{ background: '#0f172a', padding: '16px 20px', borderBottom: '1px solid #1e293b' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ background: 'rgba(56, 189, 248, 0.15)', color: '#38bdf8', padding: '8px', borderRadius: '8px' }}>
                  <Building2 size={20} />
                </div>
                <div>
                  <h3 style={{ color: '#fff', fontSize: '17px', margin: 0, fontWeight: 700 }}>
                    Select Destination Branch Site
                  </h3>
                  <p style={{ color: '#94a3b8', fontSize: '12px', margin: '2px 0 0 0' }}>
                    Choose destination for Packing List • <strong>{serviceSites.length} Active Branch Sites Available</strong>
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsSiteModalOpen(false)}
                style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}
                title="Close (Esc)"
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Search & Region Filter Toolbar */}
            <div style={{ padding: '16px 20px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
              <div style={{ position: 'relative', marginBottom: '12px' }}>
                <Search size={16} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Search by branch code (e.g. BHS, NAG, PPM), branch name, region, address, or contact person..."
                  value={siteSearchQuery}
                  onChange={(e) => setSiteSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && filteredServiceSites.length > 0) {
                      e.preventDefault();
                      handleSelectSiteFromModal(filteredServiceSites[0]);
                    } else if (e.key === 'Escape') {
                      setIsSiteModalOpen(false);
                    }
                  }}
                  autoFocus
                  style={{
                    paddingLeft: '38px',
                    paddingRight: siteSearchQuery ? '36px' : '12px',
                    height: '42px',
                    fontSize: '13.5px',
                    borderRadius: '8px',
                    background: '#fff',
                    borderColor: '#cbd5e1',
                    width: '100%',
                    boxSizing: 'border-box'
                  }}
                />
                {siteSearchQuery && (
                  <button
                    onClick={() => setSiteSearchQuery('')}
                    style={{
                      position: 'absolute',
                      right: '10px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      background: 'transparent',
                      border: 'none',
                      color: '#94a3b8',
                      cursor: 'pointer',
                      padding: '4px'
                    }}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              {/* Region Filter Chips */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', overflowX: 'auto', paddingBottom: '2px' }}>
                <span style={{ fontSize: '11.5px', fontWeight: 600, color: '#64748b', marginRight: '4px', whiteSpace: 'nowrap' }}>
                  Region:
                </span>
                {availableRegions.map(reg => {
                  const count = reg === 'ALL'
                    ? serviceSites.length
                    : serviceSites.filter(s => (s.region || 'Metro Manila') === reg).length;
                  const isActive = siteRegionFilter === reg;
                  return (
                    <button
                      key={reg}
                      type="button"
                      onClick={() => setSiteRegionFilter(reg)}
                      style={{
                        padding: '4px 10px',
                        fontSize: '11.5px',
                        fontWeight: isActive ? 700 : 500,
                        borderRadius: '6px',
                        border: isActive ? '1px solid #0284c7' : '1px solid #e2e8f0',
                        background: isActive ? '#0284c7' : '#ffffff',
                        color: isActive ? '#ffffff' : '#475569',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      {reg} ({count})
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Modal Body: Grid of Branch Cards */}
            <div className="modal-body" style={{ maxHeight: '460px', overflowY: 'auto', padding: '16px 20px', background: '#f1f5f9' }}>
              {filteredServiceSites.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 20px', color: '#64748b' }}>
                  <Building2 size={36} color="#cbd5e1" style={{ margin: '0 auto 12px auto' }} />
                  <h4 style={{ margin: '0 0 6px 0', color: '#334155' }}>No branch sites found</h4>
                  <p style={{ margin: 0, fontSize: '13px' }}>
                    No sites match &ldquo;{siteSearchQuery}&rdquo;. Try clearing your search or selecting &ldquo;ALL&rdquo; regions.
                  </p>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(350px, 1fr))', gap: '12px' }}>
                  {filteredServiceSites.map(site => {
                    const isSelected = selectedSiteId === site.id;
                    return (
                      <div
                        key={site.id}
                        onClick={() => handleSelectSiteFromModal(site)}
                        style={{
                          background: isSelected ? '#eff6ff' : '#ffffff',
                          border: isSelected ? '2px solid #0284c7' : '1px solid #e2e8f0',
                          borderRadius: '10px',
                          padding: '14px 16px',
                          cursor: 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: '10px',
                          transition: 'all 0.15s ease',
                          boxShadow: isSelected ? '0 2px 8px rgba(2, 132, 199, 0.15)' : '0 1px 2px rgba(0,0,0,0.03)',
                          position: 'relative'
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '6px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span
                                style={{
                                  background: isSelected ? '#0284c7' : '#0f172a',
                                  color: '#fff',
                                  padding: '3px 8px',
                                  borderRadius: '5px',
                                  fontSize: '12px',
                                  fontWeight: 700,
                                  fontFamily: 'var(--font-sans)'
                                }}
                              >
                                {site.code}
                              </span>
                              <span style={{ fontSize: '11px', fontWeight: 600, color: '#64748b', background: '#f1f5f9', padding: '2px 7px', borderRadius: '4px' }}>
                                {site.region || 'Metro Manila'}
                              </span>
                              {site.ship_to && (
                                <span style={{ fontSize: '11px', fontWeight: 700, color: '#0369a1', background: '#e0f2fe', padding: '2px 7px', borderRadius: '4px', fontFamily: 'var(--font-sans)', letterSpacing: '0.4px' }}>
                                  Ship-To: {site.ship_to}
                                </span>
                              )}
                            </div>

                            {isSelected && (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', fontWeight: 700, color: '#0284c7' }}>
                                <Check size={14} />
                                <span>Active</span>
                              </span>
                            )}
                          </div>

                          <h4 style={{ margin: '0 0 6px 0', fontSize: '14px', fontWeight: 700, color: '#0f172a', lineHeight: 1.3 }}>
                            {site.name}
                          </h4>

                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: '12px', color: '#475569', lineHeight: 1.4 }}>
                            <MapPin size={13} color="#94a3b8" style={{ flexShrink: 0, marginTop: '2px' }} />
                            <span style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                              {site.full_address || site.address || 'Address on file'}
                            </span>
                          </div>
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', paddingTop: '8px', borderTop: '1px solid #f1f5f9', fontSize: '12px', color: '#475569', gap: '10px' }}>
                          <div style={{ lineHeight: 1.35 }}>
                            {site.contact_person && (
                              <div>
                                Supervisor: <strong style={{ color: '#0f172a' }}>{site.contact_person}</strong>
                                {site.contact_phone ? <span style={{ color: '#0284c7', fontFamily: 'var(--font-sans)', marginLeft: '5px' }}>• {site.contact_phone}</span> : ''}
                              </div>
                            )}
                            {site.contact_email && (
                              <div style={{ color: '#64748b', fontSize: '11.5px', marginTop: '2px', wordBreak: 'break-all' }}>
                                {site.contact_email}
                              </div>
                            )}
                          </div>
                          <span style={{ color: '#0284c7', fontWeight: 600, flexShrink: 0, fontSize: '12px', marginTop: '2px' }}>
                            {isSelected ? '✓ Selected' : 'Select Branch →'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="modal-footer" style={{ background: '#ffffff', borderTop: '1px solid #e2e8f0', padding: '12px 20px', justifyContent: 'space-between' }}>
              <div style={{ fontSize: '12.5px', color: '#64748b' }}>
                Showing <strong>{filteredServiceSites.length}</strong> of <strong>{serviceSites.length}</strong> branch service hubs
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setIsSiteModalOpen(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Shipped / Returned Part Override Confirmation Modal (Pack Scan-Out & PL Process) */}
      {packOverrideModalState && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 9999 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPackOverrideModalState(null);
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
                    Part Already Shipped to Another Site — Override
                  </h3>
                  <div style={{ fontSize: '11.5px', color: '#fde68a', marginTop: '2px' }}>
                    Packing List Reassignment &amp; Authorized Transfer Verification
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPackOverrideModalState(null)}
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
                  <strong>Manifest Conflict Notice:</strong> Unit <strong className="font-mono">#{packOverrideModalState.serial_number}</strong> has already been shipped to{' '}
                  <strong>{packOverrideModalState.previous_site_code} — {packOverrideModalState.previous_site_name}</strong> under Packing List{' '}
                  <strong className="font-mono">{packOverrideModalState.manifest_ref}</strong>. If this part was returned to the DC for a valid reason, click{' '}
                  <strong>&ldquo;Override &amp; Pack Unit&rdquo;</strong> to proceed with the transfer or reassignment into the active Packing List for{' '}
                  <strong>{selectedSite?.code} — {selectedSite?.name}</strong>.
                </div>
              </div>

              {/* Relevant Part & Shipment Information Grid */}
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
                    {packOverrideModalState.serial_number}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Part Number &amp; Description
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                    <span className="font-mono">{packOverrideModalState.part_number}</span>
                    <span style={{ fontWeight: 500, color: '#475569', marginLeft: '6px', fontSize: '12px' }}>
                      — {packOverrideModalState.description}
                    </span>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Previously Shipped To Site
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#b45309', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <Building2 size={13} color="#d97706" />
                    <span>{packOverrideModalState.previous_site_code} — {packOverrideModalState.previous_site_name}</span>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Previous Packing List Ref
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                    <span className="font-mono" style={{ background: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: '4px', border: '1px solid #fde68a' }}>
                      {packOverrideModalState.manifest_ref}
                    </span>
                    {packOverrideModalState.shipment_date && (
                      <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 500, marginLeft: '6px' }}>
                        ({packOverrideModalState.shipment_date})
                      </span>
                    )}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    New Destination Site
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#047857', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <CheckCircle2 size={13} color="#10b981" />
                    <span>{selectedSite?.code} — {selectedSite?.name}</span>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Target Packing List &amp; Box
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                    <span className="font-mono" style={{ color: '#0284c7' }}>
                      {currentShipment?.invoice_ref || currentShipment?.shipment_number || 'Active Draft'}
                    </span>
                    <span style={{ fontSize: '11.5px', color: '#475569', marginLeft: '6px' }}>
                      • Box #{boxNumber}
                    </span>
                  </div>
                </div>
              </div>

              {/* Override Reason Selection & Input */}
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                  Authorized Transfer / Reassignment Reason:
                </label>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
                  {[
                    `Returned to DC from ${packOverrideModalState.previous_site_code || 'Site'} — Reassigned to ${selectedSite?.code || 'New Site'}`,
                    'Transfer Parts Between Sites',
                    'Unused / Excess Branch Stock Returned to DC',
                    'Cancelled Repair / KGB Reassignment'
                  ].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setPackOverrideReason(preset)}
                      style={{
                        fontSize: '11px',
                        padding: '4px 9px',
                        borderRadius: '14px',
                        border: packOverrideReason === preset ? '1px solid #d97706' : '1px solid #cbd5e1',
                        background: packOverrideReason === preset ? '#fef3c7' : '#f8fafc',
                        color: packOverrideReason === preset ? '#92400e' : '#475569',
                        fontWeight: packOverrideReason === preset ? 700 : 500,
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
                  value={packOverrideReason}
                  onChange={(e) => setPackOverrideReason(e.target.value)}
                  placeholder="Enter reason for override / transfer..."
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
                  onClick={() => setPackOverrideModalState(null)}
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
                    if (!selectedSiteId || !selectedSite) {
                      showToast('Please select a destination site first before packing parts.', 'warning');
                      setIsSiteModalOpen(true);
                      return;
                    }
                    packUnitBySerial(packOverrideModalState.serial_number, {
                      allowOverride: true,
                      overrideReason: packOverrideReason.trim() || `Returned to DC — Reassigned to ${selectedSite?.code || 'New Site'}`,
                      previousManifestRef: packOverrideModalState.manifest_ref,
                      previousSiteCode: packOverrideModalState.previous_site_code,
                      fallbackUnit: packOverrideModalState.unitInfo
                    });
                  }}
                >
                  <ArrowLeftRight size={15} />
                  <span>Override &amp; Pack Unit</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Finalize & Save Packing List Options Modal */}
      {isFinalizeModalOpen && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 9999 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !isFinalizingShipment) setIsFinalizeModalOpen(false);
          }}
        >
          <div
            className="modal-content"
            style={{
              maxWidth: '540px',
              width: '94%',
              padding: 0,
              borderRadius: '14px',
              overflow: 'hidden',
              boxShadow: '0 24px 50px -12px rgba(15, 23, 42, 0.28)'
            }}
          >
            {/* Modal Header */}
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                padding: '18px 22px',
                borderBottom: '1px solid #e2e8f0',
                background: '#f8fafc'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div
                  style={{
                    width: '40px',
                    height: '40px',
                    borderRadius: '10px',
                    background: '#e0f2fe',
                    border: '1px solid #bae6fd',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#0284c7',
                    flexShrink: 0
                  }}
                >
                  <CheckCircle2 size={21} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>
                    Finalize &amp; Save Packing List
                  </h3>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '3px' }}>
                    <span>Manifest: <strong style={{ color: '#0f172a' }}>{currentShipment.invoice_ref || currentShipment.shipment_number || 'Manifest'}</strong></span>
                    <span style={{ margin: '0 6px' }}>•</span>
                    <span>Destination: <strong style={{ color: '#0f172a' }}>{selectedSite?.name || selectedSite?.code || 'Service Hub'}</strong></span>
                    <span style={{ margin: '0 6px' }}>•</span>
                    <span><strong style={{ color: '#0f172a' }}>{currentShipment.items?.length || 0}</strong> {(currentShipment.items?.length || 0) === 1 ? 'part' : 'parts'}</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={isFinalizingShipment}
                onClick={() => setIsFinalizeModalOpen(false)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#94a3b8',
                  cursor: isFinalizingShipment ? 'not-allowed' : 'pointer',
                  padding: '4px',
                  borderRadius: '6px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
                title="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <div style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <p style={{ margin: 0, fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
                Choose how you would like to finalize and save this packing list:
              </p>

              {/* Option 1: Download Packing List Only */}
              <button
                type="button"
                disabled={isFinalizingShipment}
                onClick={() => handleFinalizeShipment('pl_only')}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  border: '1.5px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '15px 16px',
                  cursor: isFinalizingShipment ? 'not-allowed' : 'pointer',
                  transition: 'all 0.18s ease',
                  background: '#ffffff',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '14px',
                  opacity: isFinalizingShipment ? 0.65 : 1
                }}
                onMouseEnter={(e) => {
                  if (isFinalizingShipment) return;
                  e.currentTarget.style.borderColor = '#3b82f6';
                  e.currentTarget.style.background = '#f8faff';
                  e.currentTarget.style.boxShadow = '0 4px 12px rgba(59, 130, 246, 0.08)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = '#e2e8f0';
                  e.currentTarget.style.background = '#ffffff';
                  e.currentTarget.style.boxShadow = 'none';
                }}
              >
                <div
                  style={{
                    width: '38px',
                    height: '38px',
                    borderRadius: '8px',
                    background: '#eff6ff',
                    border: '1px solid #dbeafe',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#2563eb',
                    flexShrink: 0,
                    marginTop: '2px'
                  }}
                >
                  <FileText size={20} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px', gap: '8px' }}>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      Download Packing List Only
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        color: '#2563eb',
                        background: '#eff6ff',
                        padding: '2px 8px',
                        borderRadius: '12px',
                        border: '1px solid #bfdbfe',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      PL Only
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '12.5px', color: '#64748b', lineHeight: 1.45 }}>
                    Save the packing list to the database and download only the Packing List manifest PDF (without the Declaration Form).
                  </p>
                  <div style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12.5px', fontWeight: 600, color: '#2563eb' }}>
                    <Download size={13} />
                    <span>Finalize &amp; Download PL Only →</span>
                  </div>
                </div>
              </button>

              {/* Option 2: Download Both Packing List & Declaration Form */}
              <button
                type="button"
                disabled={isFinalizingShipment}
                onClick={() => handleFinalizeShipment('both')}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  border: '1.5px solid #bbf7d0',
                  borderRadius: '10px',
                  padding: '15px 16px',
                  cursor: isFinalizingShipment ? 'not-allowed' : 'pointer',
                  transition: 'all 0.18s ease',
                  background: '#fcfdfb',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '14px',
                  opacity: isFinalizingShipment ? 0.65 : 1
                }}
                onMouseEnter={(e) => {
                  if (isFinalizingShipment) return;
                  e.currentTarget.style.borderColor = '#16a34a';
                  e.currentTarget.style.background = '#f0fdf4';
                  e.currentTarget.style.boxShadow = '0 4px 12px rgba(22, 163, 74, 0.1)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = '#bbf7d0';
                  e.currentTarget.style.background = '#fcfdfb';
                  e.currentTarget.style.boxShadow = 'none';
                }}
              >
                <div
                  style={{
                    width: '38px',
                    height: '38px',
                    borderRadius: '8px',
                    background: '#dcfce7',
                    border: '1px solid #bbf7d0',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#15803d',
                    flexShrink: 0,
                    marginTop: '2px'
                  }}
                >
                  <Layers size={20} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px', gap: '8px' }}>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      Download Both (PL &amp; Declaration Form)
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        color: '#15803d',
                        background: '#f0fdf4',
                        padding: '2px 8px',
                        borderRadius: '12px',
                        border: '1px solid #bbf7d0',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      Complete Package
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '12.5px', color: '#64748b', lineHeight: 1.45 }}>
                    Save the packing list and download the complete 2-page package containing both the Packing List and the MDC Declaration Form.
                  </p>
                  <div style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12.5px', fontWeight: 600, color: '#15803d' }}>
                    <Download size={13} />
                    <span>Finalize &amp; Download Both →</span>
                  </div>
                </div>
              </button>

              {/* Option 3: Save & Download Later */}
              <button
                type="button"
                disabled={isFinalizingShipment}
                onClick={() => handleFinalizeShipment('save_only')}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  border: '1.5px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '15px 16px',
                  cursor: isFinalizingShipment ? 'not-allowed' : 'pointer',
                  transition: 'all 0.18s ease',
                  background: '#ffffff',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '14px',
                  opacity: isFinalizingShipment ? 0.65 : 1
                }}
                onMouseEnter={(e) => {
                  if (isFinalizingShipment) return;
                  e.currentTarget.style.borderColor = '#64748b';
                  e.currentTarget.style.background = '#f8fafc';
                  e.currentTarget.style.boxShadow = '0 4px 12px rgba(100, 116, 139, 0.08)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = '#e2e8f0';
                  e.currentTarget.style.background = '#ffffff';
                  e.currentTarget.style.boxShadow = 'none';
                }}
              >
                <div
                  style={{
                    width: '38px',
                    height: '38px',
                    borderRadius: '8px',
                    background: '#f1f5f9',
                    border: '1px solid #cbd5e1',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#475569',
                    flexShrink: 0,
                    marginTop: '2px'
                  }}
                >
                  <Save size={20} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px', gap: '8px' }}>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      Save &amp; Download Later
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        color: '#475569',
                        background: '#f1f5f9',
                        padding: '2px 8px',
                        borderRadius: '12px',
                        border: '1px solid #cbd5e1',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      No Download
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '12.5px', color: '#64748b', lineHeight: 1.45 }}>
                    Save and finalize the packing list to the database without downloading any PDF right now. You can download it anytime from Outbound Shipments.
                  </p>
                  <div style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12.5px', fontWeight: 600, color: '#334155' }}>
                    <CheckCircle2 size={13} />
                    <span>Save Without Downloading →</span>
                  </div>
                </div>
              </button>

              {isFinalizingShipment && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    background: '#f0f9ff',
                    border: '1px solid #bae6fd',
                    color: '#0369a1',
                    fontSize: '12.5px',
                    fontWeight: 600
                  }}
                >
                  <Loader2 size={15} className="spin" />
                  <span>Finalizing and saving packing list to database...</span>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                alignItems: 'center',
                padding: '12px 22px',
                borderTop: '1px solid #e2e8f0',
                background: '#f8fafc'
              }}
            >
              <button
                type="button"
                className="btn btn-secondary"
                disabled={isFinalizingShipment}
                onClick={() => setIsFinalizeModalOpen(false)}
                style={{
                  fontSize: '13px',
                  padding: '6px 14px',
                  borderRadius: '6px',
                  cursor: isFinalizingShipment ? 'not-allowed' : 'pointer'
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lightweight Status Transition Loading Screen */}
      <StatusChangeLoadingModal {...statusLoadingState} />
    </div>
  );
}

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Building2,
  Package,
  AlertTriangle,
  Clock,
  CheckCircle2,
  FileSpreadsheet,
  UploadCloud,
  Download,
  Search,
  X,
  Copy,
  ChevronRight,
  ChevronLeft,
  Layers,
  Phone,
  Mail,
  MapPin,
  RefreshCw,
  Trash2,
  Boxes,
  Check,
  TrendingDown,
  ShieldAlert,
  Zap,
  Lock,
  ArrowRightLeft,
  Barcode
} from 'lucide-react';
import dbStorage from '../utils/dbStorage.js';
import { supabase } from '../supabase/client.js';
import { resolveSite } from '../utils/appContextHelpers.js';
import { resolveCanonicalSiteName } from '../constants/branchDirectory.js';
import { isProvincialSite } from '../utils/partResolver.js';
import { resolveSerialFullDetails } from '../utils/serialTracker.js';
import { syncFixablyTransfersToHistory, loadLocalTransferHistory } from '../services/transferHistoryService.js';
import { executeKgbConsumptionSync } from '../utils/kgbConsumptionEngine.js';
import SerialDossierModal from './SerialDossierModal.jsx';
import PartDetailsModal from './PartDetailsModal.jsx';
import { DECLARED_VALUE_EXCHANGE_RATE, resolveItemStockingPrice } from '../utils/shipmentHelpers.js';
import MovementHistoryModal from './MovementHistoryModal.jsx';
import {
  validateFixablyFile,
  parseKgbUsedCsv,
  reconcileFixablyMultiFile,
  compactFixablySnapshot,
  hydrateFixablySnapshot,
  exportDeadStockToCsv,
  exportDeadStockToExcel,
  exportInvestigationToCsv,
  exportInvestigationToExcel,
  exportSiteToExcel,
  isFixablyDcSite,
  AGING_BRACKETS
} from '../utils/fixablyInventoryEngine.js';
import {
  analyzeSerialAnomaly,
  summarizeSerialAnomalies,
  exportSerialAnomaliesToExcel
} from '../utils/serialAnomalyDetector.js';

export default function FixablyInventoryDashboard({
  currentUser = null,
  sites = [],
  parts = [],
  _parts = [],
  inventoryUnits = [],
  _inventoryUnits = [],
  batchAddScanInUnits: _batchAddScanInUnits = null,
  clearSiteParts = null,
  showToast = null,
  broadcastCloudEvent = null,
  snapshot: propSnapshot = null,
  setSnapshot: propSetSnapshot = null,
  initialViewMode = 'all_stocks',
  initialSelectedSiteId = null,
  setInventoryUnits = null,
  repairUsageRecords = [],
  setRepairUsageRecords = null,
  autoRegisterPartsToCatalog: _autoRegisterPartsToCatalog = null,
  onNavigateToImport = null
}) {
  const effectiveInventoryUnits = inventoryUnits?.length ? inventoryUnits : _inventoryUnits;
  const isSuperadmin = Boolean(currentUser?.role === 'superadmin' || currentUser?.role === 'SUPERADMIN' || currentUser?.isSuperAdmin);
  const isPmgUser = currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor';

  // Resolve user assigned branch
  const userAssignedSite = useMemo(() => {
    return resolveSite(currentUser?.siteId || currentUser?.site_id || currentUser?.siteCode, sites);
  }, [currentUser?.siteId, currentUser?.site_id, currentUser?.siteCode, sites]);

  const userSiteCodeClean = useMemo(() => {
    const raw = userAssignedSite?.code || currentUser?.siteCode || '';
    return raw.toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
  }, [userAssignedSite?.code, currentUser?.siteCode]);

  // 1. Core State: strictly lock viewMode to 'multi_site' or 'site_transfers' for non-superadmins
  const [viewMode, setViewMode] = useState(() => {
    if (!isSuperadmin) return 'multi_site';
    return initialViewMode || 'all_stocks';
  });

  // Synchronize viewMode when initialViewMode prop changes via Sidebar navigation
  useEffect(() => {
    if (!isSuperadmin) {
      setViewMode('multi_site');
    } else if (initialViewMode) {
      setViewMode(initialViewMode);
    }
  }, [isSuperadmin, initialViewMode]);

  // Guard against illegal viewMode states for non-superadmins
  useEffect(() => {
    if (!isSuperadmin && viewMode === 'all_stocks') {
      setViewMode('multi_site');
    }
  }, [isSuperadmin, viewMode]);

  const [localSnapshot, setLocalSnapshot] = useState(propSnapshot || null);
  const [fallbackKgbMap, setFallbackKgbMap] = useState(() => new Map());

  useEffect(() => {
    const activeSnap = propSnapshot || localSnapshot;
    if (activeSnap?.kgbUsedBySerial && Object.keys(activeSnap.kgbUsedBySerial).length > 0) return;
    let cancelled = false;
    dbStorage.getItem('mdc_uploaded_slot_kgb_used').then(async (slot) => {
      if (cancelled || !slot?.content) return;
      const parsed = await parseKgbUsedCsv(slot.content);
      if (!cancelled && parsed?.success && parsed.kgbMap instanceof Map && parsed.kgbMap.size > 0) {
        setFallbackKgbMap(parsed.kgbMap);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [propSnapshot, localSnapshot]);

  const kgbOrderLookup = useMemo(() => {
    const map = new Map();
    if (fallbackKgbMap instanceof Map) {
      fallbackKgbMap.forEach((val, sn) => {
        if (sn && (val?.orderId || val?.gsxRepairNumber)) {
          map.set(sn, val);
        }
      });
    }
    const activeSnap = propSnapshot || localSnapshot;
    if (activeSnap?.kgbUsedBySerial && typeof activeSnap.kgbUsedBySerial === 'object') {
      Object.entries(activeSnap.kgbUsedBySerial).forEach(([sn, val]) => {
        if (sn && val && (val.orderId || val.gsxRepairNumber)) {
          map.set(String(sn).trim().toUpperCase(), val);
        }
      });
    }
    if (Array.isArray(activeSnap?.transfers)) {
      activeSnap.transfers.forEach(tr => {
        const sn = String(tr.serialNumber || tr.serial_number || '').trim().toUpperCase();
        if (sn && (tr.kgbOrderId || tr.kgbRepairNumber) && !map.has(sn)) {
          map.set(sn, {
            orderId: tr.kgbOrderId || '',
            gsxRepairNumber: tr.kgbRepairNumber || '',
            repairClosedDate: tr.kgbClosedDate || ''
          });
        }
      });
    }
    if (Array.isArray(repairUsageRecords)) {
      repairUsageRecords.forEach(r => {
        const sn = String(r.serial_number || r.serialNumber || '').trim().toUpperCase();
        const orderId = String(r.order_id || r.orderId || r.work_order_number || '').trim();
        const gsxRepairNumber = String(r.gsx_repair_number || r.gsxRepairNumber || '').trim();
        if (sn && (orderId || gsxRepairNumber) && !map.has(sn)) {
          map.set(sn, {
            orderId,
            gsxRepairNumber,
            repairClosedDate: r.used_at || r.date_used || ''
          });
        }
      });
    }
    return map;
  }, [fallbackKgbMap, propSnapshot, localSnapshot, repairUsageRecords]);

  const formatConsumedOrderLabel = useCallback((serial, transfer = null) => {
    const cleanSn = String(serial || '').trim().toUpperCase();
    const info = (transfer?.kgbOrderId || transfer?.kgbRepairNumber)
      ? { orderId: transfer.kgbOrderId || '', gsxRepairNumber: transfer.kgbRepairNumber || '', repairClosedDate: transfer.kgbClosedDate || '' }
      : (cleanSn ? kgbOrderLookup.get(cleanSn) : null);
    if (info?.orderId) return `Consumed · Order #${info.orderId}`;
    if (info?.gsxRepairNumber) return `Consumed · ${info.gsxRepairNumber}`;
    return 'Historical / Consumed';
  }, [kgbOrderLookup]);
  const snapshotTimestampRef = useRef(propSnapshot?.timestamp || '');
  const snapshotHasTransfersRef = useRef(Boolean(propSnapshot?.transfers?.length > 0));
  const sitesRef = useRef(sites);
  useEffect(() => {
    sitesRef.current = sites;
  }, [sites]);

  const effectiveParts = useMemo(
    () => (parts && parts.length > 0) ? parts : (_parts || []),
    [parts, _parts]
  );
  const partsRef = useRef(effectiveParts);
  useEffect(() => {
    partsRef.current = effectiveParts;
  }, [effectiveParts]);
  const kgbSyncCtxRef = useRef({
    inventoryUnits: effectiveInventoryUnits,
    repairUsageRecords,
    setInventoryUnits,
    setRepairUsageRecords,
    currentUser
  });
  useEffect(() => {
    kgbSyncCtxRef.current = {
      inventoryUnits: effectiveInventoryUnits,
      repairUsageRecords,
      setInventoryUnits,
      setRepairUsageRecords,
      currentUser
    };
  }, [effectiveInventoryUnits, repairUsageRecords, setInventoryUnits, setRepairUsageRecords, currentUser]);

  // Keep snapshotTimestampRef & snapshotHasTransfersRef synchronized whenever localSnapshot updates
  useEffect(() => {
    if (localSnapshot?.timestamp) {
      snapshotTimestampRef.current = localSnapshot.timestamp;
    }
    if (Array.isArray(localSnapshot?.transfers)) {
      snapshotHasTransfersRef.current = localSnapshot.transfers.length > 0;
    }
  }, [localSnapshot?.timestamp, localSnapshot?.transfers]);

  const setSnapshot = useCallback((val) => {
    if (val?.timestamp) {
      snapshotTimestampRef.current = val.timestamp;
    }
    if (Array.isArray(val?.transfers)) {
      snapshotHasTransfersRef.current = val.transfers.length > 0;
    }
    setLocalSnapshot(val);
    if (typeof propSetSnapshot === 'function') {
      propSetSnapshot(val);
    }
  }, [propSetSnapshot]);

  // Synchronize from parent propSnapshot ONLY if propSnapshot is newer/equal AND does not strip transfers
  useEffect(() => {
    if (propSnapshot && Array.isArray(propSnapshot.items) && propSnapshot.items.length > 0) {
      const incomingHasTransfers = Array.isArray(propSnapshot.transfers) && propSnapshot.transfers.length > 0;
      if (snapshotHasTransfersRef.current && !incomingHasTransfers) {
        // Never allow an unreconciled parent snapshot (0 transfers) to overwrite a reconciled local snapshot
        return;
      }
      const incomingMs = propSnapshot.timestamp ? new Date(propSnapshot.timestamp).getTime() : 0;
      const currentMs = snapshotTimestampRef.current ? new Date(snapshotTimestampRef.current).getTime() : 0;
      if (incomingMs >= currentMs || !currentMs || (!snapshotHasTransfersRef.current && incomingHasTransfers)) {
        snapshotTimestampRef.current = propSnapshot.timestamp || '';
        snapshotHasTransfersRef.current = incomingHasTransfers;
        setLocalSnapshot(propSnapshot);
      }
    }
  }, [propSnapshot]);

  // Evaluate active snapshot by transfer-completeness and timestamp to guarantee reconciled data is never shadowed
  const snapshot = useMemo(() => {
    if (!propSnapshot) return localSnapshot;
    if (!localSnapshot) return propSnapshot;
    const localHasTransfers = Array.isArray(localSnapshot.transfers) && localSnapshot.transfers.length > 0;
    const propHasTransfers = Array.isArray(propSnapshot.transfers) && propSnapshot.transfers.length > 0;
    if (localHasTransfers && !propHasTransfers) return localSnapshot;
    if (propHasTransfers && !localHasTransfers) return propSnapshot;
    const propMs = propSnapshot.timestamp ? new Date(propSnapshot.timestamp).getTime() : 0;
    const localMs = localSnapshot.timestamp ? new Date(localSnapshot.timestamp).getTime() : 0;
    return localMs >= propMs ? localSnapshot : propSnapshot;
  }, [propSnapshot, localSnapshot]);

  const [isLoading, setIsLoading] = useState(true);

  // 3. All Stocks Master Table Filters
  const [masterSearch, setMasterSearch] = useState('');
  const [siteFilter, setSiteFilter] = useState('ALL');
  const [agingFilter, setAgingFilter] = useState('ALL');
  const [classificationFilter, setClassificationFilter] = useState('ALL');
  const [investigationFilter, setInvestigationFilter] = useState('ALL'); // 'ALL' | 'INVESTIGATION_ONLY' | 'CLEAN_ONLY'
  const [serialAnomalyFilter, setSerialAnomalyFilter] = useState('ALL'); // 'ALL' | 'ANOMALY_ONLY' | 'VALID_ONLY'
  const [transferFilter, setTransferFilter] = useState('ALL'); // 'ALL' | 'TRANSFERRED_ONLY' | 'SITE_TO_SITE_ONLY' | 'DC_TRANSFERS_ONLY'
  const [currentPage, setCurrentPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(50);
  const [copiedSerial, setCopiedSerial] = useState(null);

  // 3b. Site Transfers & Movement Ledger View State
  const [transfersSubTab, setTransfersSubTab] = useState('site_to_site'); // 'site_to_site' | 'all_movements' | 'adjustments' | 'activity_logs'
  const [transfersSearch, setTransfersSearch] = useState('');
  const [transfersFromFilter, setTransfersFromFilter] = useState('ALL');
  const [transfersToFilter, setTransfersToFilter] = useState('ALL');
  const [transfersTypeFilter, setTransfersTypeFilter] = useState('ALL');
  const [transfersPage, setTransfersPage] = useState(1);
  const [inspectedMovementUnit, setInspectedMovementUnit] = useState(null);
  const [activityLogs, setActivityLogs] = useState(() => {
    try {
      const saved = localStorage.getItem('mdc_fixably_activity_logs');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  // 4. Multi-Site View State
  const [selectedRegion, setSelectedRegion] = useState(() => {
    if (isPmgUser && userAssignedSite && isProvincialSite(userAssignedSite)) {
      return 'provincial';
    }
    return 'metro_manila';
  });
  const [selectedSiteCode, setSelectedSiteCode] = useState(() => {
    if (isPmgUser && userSiteCodeClean) {
      return userSiteCodeClean;
    }
    if (initialSelectedSiteId) {
      const match = sites.find(s => s.id === initialSelectedSiteId || s.code === initialSelectedSiteId);
      if (match) return match.code.replace(/^(ASP|APP)\s+/, '');
    }
    return '';
  });
  const [segmentedTab, setSegmentedTab] = useState('dead_stock'); // 'dead_stock' | 'non_moving' | 'slow_moving' | 'active_stock' | 'investigation' | 'part_aggregations' | 'all_stock'
  const [expandedPartPn, setExpandedPartPn] = useState(null);

  // Allow external navigation (e.g. DC Overview alert banner) to jump straight to flagged serial discrepancies
  useEffect(() => {
    try {
      const pending = sessionStorage.getItem('mdc_open_serial_anomalies_filter');
      if (pending) {
        sessionStorage.removeItem('mdc_open_serial_anomalies_filter');
        if (isSuperadmin) {
          setViewMode('all_stocks');
          setSerialAnomalyFilter('ANOMALY_ONLY');
        } else {
          setViewMode('multi_site');
          setSegmentedTab('serial_anomalies');
        }
      }
    } catch {}
  }, [isSuperadmin]);

  // 5. Cross-Site Part Number & Serial Number Search & Autocomplete State
  const [partSearchInput, setPartSearchInput] = useState('');
  const [partSearchQuery, setPartSearchQuery] = useState('');
  const [partSearchRegionFilter, setPartSearchRegionFilter] = useState('all'); // 'all' | 'metro_manila' | 'provincial'
  const [selectedSerialUnit, setSelectedSerialUnit] = useState(null);
  const [highlightedSerial, setHighlightedSerial] = useState(null);
  const [inspectedSerialDetails, setInspectedSerialDetails] = useState(null);
  const [inspectedCatalogPart, setInspectedCatalogPart] = useState(null);
  const [isPartDropdownOpen, setIsPartDropdownOpen] = useState(false);
  const [highlightedPartIndex, setHighlightedPartIndex] = useState(-1);
  const [branchFilterQuery, setBranchFilterQuery] = useState('');
  const partSearchContainerRef = useRef(null);

  // Reset region filter and clear any previously selected site whenever a new part/serial search is executed
  useEffect(() => {
    setPartSearchRegionFilter('all');
    if (partSearchQuery) {
      setSelectedSiteCode('');
    }
  }, [partSearchQuery]);

  // Deep-link part lookup from PartDetailsModal Availability click (across tabs or while already on Multi-Site)
  useEffect(() => {
    const applyPartLookup = (rawPn) => {
      const pn = String(rawPn || '').trim().toUpperCase();
      if (!pn) return;
      try {
        sessionStorage.removeItem('mdc_multi_site_part_lookup');
      } catch {
        // Ignore storage restrictions
      }
      setViewMode('multi_site');
      setSelectedSerialUnit(null);
      setIsPartDropdownOpen(false);
      setPartSearchInput(pn);
      setPartSearchQuery(pn);
      setTimeout(() => {
        partSearchContainerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    };

    try {
      const pendingPn = sessionStorage.getItem('mdc_multi_site_part_lookup');
      if (pendingPn) applyPartLookup(pendingPn);
    } catch {
      // Ignore storage restrictions
    }

    const handleLookupEvent = (e) => {
      const pn = e?.detail?.partNumber;
      if (pn) applyPartLookup(pn);
    };
    window.addEventListener('mdc:multi-site-part-lookup', handleLookupEvent);
    return () => window.removeEventListener('mdc:multi-site-part-lookup', handleLookupEvent);
  }, []);

  // Close autocomplete dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (partSearchContainerRef.current && !partSearchContainerRef.current.contains(e.target)) {
        setIsPartDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Multi-Tier Local Persistence Helper: saves timestamps first, then IndexedDB, then quota-safe LocalStorage
  const persistFixablySnapshotLocally = useCallback(async (snapToPersist) => {
    if (!snapToPersist || !Array.isArray(snapToPersist.items) || snapToPersist.items.length === 0) return;
    const effectiveTs = snapToPersist.timestamp || new Date().toISOString();
    snapToPersist.timestamp = effectiveTs;
    snapshotTimestampRef.current = effectiveTs;
    if (Array.isArray(snapToPersist.transfers)) {
      snapshotHasTransfersRef.current = snapToPersist.transfers.length > 0;
    }

    // 1. Always persist timestamps first so a localStorage payload quota limit never leaves stale timestamps
    try {
      localStorage.setItem('mdc_fixably_snapshot_timestamp', effectiveTs);
      localStorage.setItem('mdc_fixably_updated_at', effectiveTs);
    } catch (e) {}
    try {
      await dbStorage.setItem('mdc_fixably_updated_at', effectiveTs);
    } catch (e) {}

    // 2. Persist full hydrated snapshot in IndexedDB (no 5MB limit)
    try {
      await dbStorage.setItem('mdc_fixably_snapshot', snapToPersist);
    } catch (e) {
      console.warn('dbStorage.setItem mdc_fixably_snapshot note:', e);
    }

    // 3. Persist permanent archival backup in IndexedDB STORE_SAVED_RECORDS
    try {
      await dbStorage.putSavedRecord({
        id: 'master_fixably_inventory_snapshot',
        record_type: 'fixably_snapshot',
        snapshot: snapToPersist,
        created_at: effectiveTs
      });
    } catch (e) {
      console.warn('dbStorage.putSavedRecord master_fixably_inventory_snapshot note:', e);
    }

    // 4. Persist compact snapshot in localStorage with automatic slim fallback if browser 5MB quota is tight
    try {
      const compact = compactFixablySnapshot(snapToPersist);
      localStorage.setItem('mdc_fixably_snapshot', JSON.stringify(compact));
    } catch (quotaErr) {
      try {
        const compact = compactFixablySnapshot(snapToPersist);
        const slimCompact = {
          ...compact,
          transfers: Array.isArray(compact.transfers)
            ? compact.transfers.filter(t => t.transferType === 'SITE_TO_SITE' || t.isSiteToSite)
            : []
        };
        localStorage.setItem('mdc_fixably_snapshot', JSON.stringify(slimCompact));
      } catch (fallbackErr) {
        try {
          localStorage.removeItem('mdc_fixably_snapshot');
        } catch (e) {}
      }
    }
  }, []);

  // Push compact snapshot to Supabase Cloud (<2.5MB) and broadcast to peers
  const syncSnapshotToCloud = useCallback(async (snapToSync) => {
    if (!supabase || !snapToSync?.items?.length) return false;
    try {
      const compact = compactFixablySnapshot(snapToSync);
      const effectiveTimestamp = snapToSync.timestamp || compact.timestamp || new Date().toISOString();
      const cloudPayload = {
        id: 'master_fixably_inventory_snapshot',
        record_type: 'fixably_snapshot',
        period_label: 'Master Fixably Inventory Snapshot',
        period_year: new Date().getFullYear(),
        period_month: new Date().getMonth() + 1,
        snapshot_data: compact,
        saved_by_name: currentUser?.fullName || currentUser?.email || 'System',
        updated_at: effectiveTimestamp
      };
      const { error: cloudErr } = await supabase
        .from('saved_records')
        .upsert(cloudPayload, { onConflict: 'id' });

      if (cloudErr) {
        console.warn('Cloud sync error for master_fixably_inventory_snapshot:', cloudErr);
        return false;
      }

      try {
        localStorage.setItem('mdc_fixably_snapshot_timestamp', effectiveTimestamp);
        localStorage.setItem('mdc_fixably_updated_at', effectiveTimestamp);
        await dbStorage.setItem('mdc_fixably_updated_at', effectiveTimestamp);
      } catch (e) {}

      if (typeof broadcastCloudEvent === 'function') {
        broadcastCloudEvent('FIXABLY_SNAPSHOT_UPDATED', {
          timestamp: effectiveTimestamp,
          totalUnits: snapToSync.items.length
        });
      }
      try {
        const roomChan = supabase.channel('mdc_fixably_snapshot_room');
        await roomChan.send({
          type: 'broadcast',
          event: 'FIXABLY_SNAPSHOT_UPDATED',
          payload: { timestamp: effectiveTimestamp, totalUnits: snapToSync.items.length }
        });
      } catch (_) {}
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        const bus = new BroadcastChannel('mdc_sync_bus');
        bus.postMessage({
          type: 'FIXABLY_SNAPSHOT_UPDATED',
          payload: { snapshot: snapToSync, timestamp: effectiveTimestamp }
        });
        bus.close();
      }
      return true;
    } catch (e) {
      console.warn('syncSnapshotToCloud exception:', e);
      return false;
    }
  }, [broadcastCloudEvent, currentUser]);

  // Load initial data from Storage and automatically reconcile uploaded Stock Transfers
  useEffect(() => {
    let isMounted = true;

    async function loadInitialData() {
      setIsLoading(true);
      try {
        // 0. Hydrate persistent activity logs
        try {
          let savedLogs = await dbStorage.getItem('mdc_fixably_activity_logs');
          if (!Array.isArray(savedLogs) || savedLogs.length === 0) {
            const rawLogs = localStorage.getItem('mdc_fixably_activity_logs');
            if (rawLogs) savedLogs = JSON.parse(rawLogs);
          }
          if (Array.isArray(savedLogs) && isMounted) {
            setActivityLogs(savedLogs);
          }
        } catch (e) {}

        // 1. Hydrate persistent uploaded slots from IndexedDB
        let [savedSiteStock, savedKgb, savedTransfer] = await Promise.all([
          dbStorage.getItem('mdc_uploaded_slot_site_stock'),
          dbStorage.getItem('mdc_uploaded_slot_kgb_used'),
          dbStorage.getItem('mdc_uploaded_slot_stock_transfer')
        ]);

        if (savedSiteStock?.content) {
          try {
            const v = await validateFixablyFile(savedSiteStock.content, 'site_stock');
            if (v.valid && v.rowCount) {
              savedSiteStock.rowCount = v.rowCount;
              savedSiteStock.validationDetails = v.validationDetails;
            }
          } catch (e) {}
        }

        if (savedTransfer?.content) {
          try {
            const vt = await validateFixablyFile(savedTransfer.content, 'stock_transfer');
            if (vt.valid) {
              savedTransfer.rowCount = vt.rowCount;
              savedTransfer.validationDetails = vt.validationDetails;
            }
          } catch (e) {}
        }

        if (savedSiteStock || savedKgb || savedTransfer) {
          // Ensure uploaded Slot 2 (GSX KGB Used Report) is fully synchronized into Used Parts History
          const kgbCtx = kgbSyncCtxRef.current;
          if (savedKgb?.content && (!kgbCtx.repairUsageRecords || kgbCtx.repairUsageRecords.length < 100)) {
            executeKgbConsumptionSync({
              fileOrContent: savedKgb.content,
              fileName: savedKgb.name || 'GSX_KGB_Used_Report.csv',
              inventoryUnits: kgbCtx.inventoryUnits?.length ? kgbCtx.inventoryUnits : (await dbStorage.getItem('mdc_inventory').catch(() => []) || []),
              setInventoryUnits: kgbCtx.setInventoryUnits,
              fixablySnapshot: null,
              setFixablySnapshot: null,
              repairUsageRecords: kgbCtx.repairUsageRecords || [],
              setRepairUsageRecords: kgbCtx.setRepairUsageRecords,
              sites: sitesRef.current,
              parts: partsRef.current,
              currentUser: kgbCtx.currentUser,
              supabase: null,
              broadcastCloudEvent: null
            }).catch(() => {});
          }
        }

        // 2. Probe lightweight cloud updated_at header alongside local IndexedDB cache first (~80 bytes vs 2 MB)
        let [cached, headerProbe] = await Promise.all([
          dbStorage.getItem('mdc_fixably_snapshot').catch(() => null),
          supabase
            ? supabase
                .from('saved_records')
                .select('id, updated_at, notes')
                .eq('id', 'master_fixably_inventory_snapshot')
                .maybeSingle()
                .catch(() => ({ data: null, error: null }))
            : Promise.resolve({ data: null, error: null })
        ]);

        // Secondary fallback to permanent saved records archive in IndexedDB
        if (!cached || !cached.items || cached.items.length === 0) {
          try {
            const savedRecs = await dbStorage.getAllSavedRecords();
            const snapRec = savedRecs.find(r => r.id === 'master_fixably_inventory_snapshot' || r.record_type === 'fixably_snapshot');
            if (snapRec && snapRec.snapshot && snapRec.snapshot.items?.length > 0) {
              cached = snapRec.snapshot;
            } else if (snapRec && snapRec.snapshot_data && snapRec.snapshot_data.items?.length > 0) {
              cached = snapRec.snapshot_data;
            }
          } catch (e) {}
        }

        // Tertiary fallback to localStorage
        if (!cached || !cached.items || cached.items.length === 0) {
          try {
            const rawLocal = localStorage.getItem('mdc_fixably_snapshot');
            if (rawLocal) cached = JSON.parse(rawLocal);
          } catch (e) {}
        }

        const localProbeTs = cached?.timestamp || (() => {
          try {
            return localStorage.getItem('mdc_fixably_snapshot_timestamp') || localStorage.getItem('mdc_fixably_updated_at') || '';
          } catch {
            return '';
          }
        })();
        const localProbeMs = localProbeTs ? new Date(localProbeTs).getTime() : 0;
        const remoteProbeMs = headerProbe?.data?.updated_at ? new Date(headerProbe.data.updated_at).getTime() : 0;
        const hasCachedItems = Boolean(cached && Array.isArray(cached.items) && cached.items.length > 0);
        const needsFullCloudSnap = Boolean(
          supabase &&
          headerProbe?.data &&
          headerProbe.data.notes !== '__CLEARED__' &&
          (!hasCachedItems || (remoteProbeMs > 0 && remoteProbeMs > localProbeMs))
        );

        const cloudResult = needsFullCloudSnap
          ? await supabase
              .from('saved_records')
              .select('*')
              .eq('id', 'master_fixably_inventory_snapshot')
              .maybeSingle()
              .then((res) => res, () => ({ data: null, error: null }))
          : { data: null, error: null };

        const cloudRec = cloudResult?.data;
        const cloudSnapData = cloudRec?.snapshot_data;
        const hasCloudSnapshot = Boolean(cloudSnapData && Array.isArray(cloudSnapData.items) && cloudSnapData.items.length > 0);
        const hasLocalSnapshot = Boolean(cached && Array.isArray(cached.items) && cached.items.length > 0);

        const cloudHasTransfers = Boolean(hasCloudSnapshot && Array.isArray(cloudSnapData.transfers) && cloudSnapData.transfers.length > 0);
        const localHasTransfers = Boolean(hasLocalSnapshot && Array.isArray(cached.transfers) && cached.transfers.length > 0);

        const cloudTimestamp = cloudRec?.updated_at || cloudSnapData?.timestamp || '';
        const cloudMs = cloudTimestamp ? new Date(cloudTimestamp).getTime() : 0;

        const localTimestamp = cached?.timestamp || snapshotTimestampRef.current || localStorage.getItem('mdc_fixably_snapshot_timestamp') || '';
        const localMs = localTimestamp ? new Date(localTimestamp).getTime() : 0;

        let winningSnapshot = null;
        let shouldSyncWinningToCloud = false;

        if (hasCloudSnapshot && hasLocalSnapshot) {
          // Resolution between Cloud and Local:
          if (cloudHasTransfers && !localHasTransfers) {
            // Cloud has full reconciled transfers, local is missing them -> Cloud MUST win!
            winningSnapshot = cloudSnapData;
            if (cloudTimestamp && !winningSnapshot.timestamp) winningSnapshot.timestamp = cloudTimestamp;
          } else if (localHasTransfers && !cloudHasTransfers) {
            // Local has transfers, cloud lacks them -> Local wins and heals cloud!
            winningSnapshot = cached;
            shouldSyncWinningToCloud = true;
          } else if (cloudMs >= localMs) {
            // Cloud is equal or newer -> Cloud wins
            winningSnapshot = cloudSnapData;
            if (cloudTimestamp && !winningSnapshot.timestamp) winningSnapshot.timestamp = cloudTimestamp;
          } else {
            // Local is strictly newer -> Local wins and syncs to cloud
            winningSnapshot = cached;
            shouldSyncWinningToCloud = true;
          }
        } else if (hasCloudSnapshot) {
          winningSnapshot = cloudSnapData;
          if (cloudTimestamp && !winningSnapshot.timestamp) winningSnapshot.timestamp = cloudTimestamp;
        } else if (hasLocalSnapshot) {
          winningSnapshot = cached;
          shouldSyncWinningToCloud = true;
        } else {
          // No snapshot exists anywhere: only in this rare cold-start scenario do we auto-reconcile from saved slots if available
          if (savedSiteStock?.content) {
            try {
              const autoReconciled = await reconcileFixablyMultiFile({
                siteStockContent: savedSiteStock.content,
                kgbUsedContent: savedKgb?.content || null,
                stockTransferContent: savedTransfer?.content || null,
                options: { sites: sitesRef.current, currentDate: new Date(), expandQuantity: true }
              });
              if (autoReconciled.success && autoReconciled.items?.length > 0) {
                winningSnapshot = autoReconciled;
                shouldSyncWinningToCloud = true;
              }
            } catch (coldStartErr) {
              console.warn('[Fixably] Cold-start auto-reconciliation note:', coldStartErr);
            }
          }
        }

        if (winningSnapshot && winningSnapshot.items && winningSnapshot.items.length > 0) {
          const hydrated = hydrateFixablySnapshot(winningSnapshot, sitesRef.current);
          if (winningSnapshot.timestamp && !hydrated.timestamp) {
            hydrated.timestamp = winningSnapshot.timestamp;
          }

          // Persist hydrated snapshot locally
          await persistFixablySnapshotLocally(hydrated);

          // Sync transfers to transfer history ledger
          if (Array.isArray(hydrated.transfers) && hydrated.transfers.length > 0) {
            syncFixablyTransfersToHistory(hydrated.transfers, kgbSyncCtxRef.current.currentUser?.email || 'Auto-Sync').catch(() => {});
          }

          if (shouldSyncWinningToCloud && supabase) {
            await syncSnapshotToCloud(hydrated);
          }

          if (isMounted) {
            setSnapshot(hydrated);
            setIsLoading(false);
          }
          return;
        }

        // If no snapshot exists yet, finish loading to display empty-state guidance
        if (isMounted) {
          setIsLoading(false);
        }
      } catch (err) {
        console.error('Error loading initial Fixably data:', err);
        if (isMounted) setIsLoading(false);
      }
    }

    loadInitialData();

    return () => {
      isMounted = false;
    };
  }, [persistFixablySnapshotLocally, syncSnapshotToCloud, setSnapshot]);

  // Real-time multi-user & cross-device snapshot synchronization listener
  useEffect(() => {
    let bus = null;
    let realtimeChannel = null;

    const handleApplySyncedSnapshot = (incomingSnapshot) => {
      if (incomingSnapshot && Array.isArray(incomingSnapshot.items) && incomingSnapshot.items.length > 0) {
        const incomingHasTransfers = Array.isArray(incomingSnapshot.transfers) && incomingSnapshot.transfers.length > 0;
        if (snapshotHasTransfersRef.current && !incomingHasTransfers) {
          console.log('[FixablyDashboard] Ignoring incoming snapshot that lacks transfer records.');
          return;
        }
        const incomingMs = incomingSnapshot.timestamp ? new Date(incomingSnapshot.timestamp).getTime() : 0;
        const currentMs = snapshotTimestampRef.current ? new Date(snapshotTimestampRef.current).getTime() : 0;
        if (currentMs > 0 && incomingMs > 0 && incomingMs < currentMs) {
          console.log('[FixablyDashboard] Ignoring older incoming snapshot:', incomingSnapshot.timestamp, 'vs active:', snapshotTimestampRef.current);
          return;
        }
        setSnapshot(incomingSnapshot);
        // Keep Data Sync Upload panel state untouched on sync events so uploads or background syncs never auto-close it
        setIsLoading(false);
      }
    };

    // 1. Cross-tab BroadcastChannel listener
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        bus = new BroadcastChannel('mdc_sync_bus');
        bus.onmessage = async (ev) => {
          if (ev.data?.type === 'FIXABLY_SNAPSHOT_UPDATED') {
            if (ev.data?.payload?.snapshot) {
              handleApplySyncedSnapshot(ev.data.payload.snapshot);
            } else {
              const latest = await dbStorage.getItem('mdc_fixably_snapshot');
              if (latest?.items?.length > 0) {
                handleApplySyncedSnapshot(latest);
              }
            }
          } else if (ev.data?.type === 'FIXABLY_SNAPSHOT_CLEARED') {
            setSnapshot(null);
          }
        };
      }
    } catch (e) {}

    // 2. Storage event listener (fallback for other tabs in same browser)
    const handleStorageEvent = (e) => {
      if (e.key === 'mdc_fixably_snapshot' && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue);
          handleApplySyncedSnapshot(hydrateFixablySnapshot(parsed, sitesRef.current));
        } catch (err) {}
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', handleStorageEvent);
    }

    // 3. Supabase Realtime Broadcast Channel: Receives snapshot updates without postgres_changes WAL overhead
    if (supabase) {
      const channelId = 'mdc_fixably_snapshot_room';
      realtimeChannel = supabase
        .channel(channelId)
        .on(
          'broadcast',
          { event: 'FIXABLY_SNAPSHOT_UPDATED' },
          async (msg) => {
            const payload = msg?.payload || {};
            let snapData = null;
            let remoteTimestamp = payload.timestamp || '';

            const remoteHintMs = remoteTimestamp ? new Date(remoteTimestamp).getTime() : 0;
            const currentHintMs = snapshotTimestampRef.current ? new Date(snapshotTimestampRef.current).getTime() : 0;
            if (currentHintMs > 0 && remoteHintMs > 0 && remoteHintMs <= currentHintMs) {
              return;
            }

            try {
              const { data: fullCloudRec, error: cloudErr } = await supabase
                .from('saved_records')
                .select('*')
                .eq('id', 'master_fixably_inventory_snapshot')
                .maybeSingle();
              if (!cloudErr && fullCloudRec?.snapshot_data && Array.isArray(fullCloudRec.snapshot_data.items)) {
                snapData = fullCloudRec.snapshot_data;
                remoteTimestamp = fullCloudRec.updated_at || snapData.timestamp || remoteTimestamp;
              }
            } catch (fetchErr) {
              console.warn('Realtime fetch full snapshot error:', fetchErr);
            }

            if (snapData && Array.isArray(snapData.items) && snapData.items.length > 0) {
              const incomingHasTransfers = Array.isArray(snapData.transfers) && snapData.transfers.length > 0;
              if (snapshotHasTransfersRef.current && !incomingHasTransfers) {
                console.log('[FixablyDashboard Realtime] Ignoring incomplete cloud payload (0 transfers).');
                return;
              }
              const remoteMs = remoteTimestamp ? new Date(remoteTimestamp).getTime() : 0;
              const currentMs = snapshotTimestampRef.current ? new Date(snapshotTimestampRef.current).getTime() : 0;
              if (currentMs > 0 && remoteMs > 0 && remoteMs < currentMs) {
                console.log('[FixablyDashboard Realtime] Ignoring older cloud payload:', remoteTimestamp, 'vs active:', snapshotTimestampRef.current);
                return;
              }
              const newSnapshot = hydrateFixablySnapshot(snapData, sitesRef.current);
              if (remoteTimestamp && !newSnapshot.timestamp) {
                newSnapshot.timestamp = remoteTimestamp;
              }
              await persistFixablySnapshotLocally(newSnapshot);
              handleApplySyncedSnapshot(newSnapshot);
            }
          }
        )
        .on(
          'broadcast',
          { event: 'mdc_sync' },
          async (msg) => {
            const evType = msg?.payload?.type;
            if (evType === 'FIXABLY_SNAPSHOT_UPDATED') {
              const sender = msg?.payload?.senderId;
              const curId = String(currentUser?.id || '').trim();
              if (curId && (sender === curId || sender === currentUser?.email)) return;
              try {
                const { data: cloudRec } = await supabase
                  .from('saved_records')
                  .select('*')
                  .eq('id', 'master_fixably_inventory_snapshot')
                  .maybeSingle();
                if (cloudRec?.snapshot_data && Array.isArray(cloudRec.snapshot_data.items)) {
                  const incomingHasTransfers = Array.isArray(cloudRec.snapshot_data.transfers) && cloudRec.snapshot_data.transfers.length > 0;
                  if (snapshotHasTransfersRef.current && !incomingHasTransfers) return;
                  const remoteTimestamp = cloudRec.updated_at || cloudRec.snapshot_data.timestamp || '';
                  const remoteMs = remoteTimestamp ? new Date(remoteTimestamp).getTime() : 0;
                  const currentMs = snapshotTimestampRef.current ? new Date(snapshotTimestampRef.current).getTime() : 0;
                  if (currentMs > 0 && remoteMs > 0 && remoteMs < currentMs) return;
                  const newSnapshot = hydrateFixablySnapshot(cloudRec.snapshot_data, sitesRef.current);
                  if (remoteTimestamp && !newSnapshot.timestamp) newSnapshot.timestamp = remoteTimestamp;
                  await persistFixablySnapshotLocally(newSnapshot);
                  handleApplySyncedSnapshot(newSnapshot);
                }
              } catch (e) {}
            }
          }
        )
        .subscribe();
    }

    // 4. Tab visibility and focus listener: auto-sync if dashboard was in background while another user uploaded
    const handleVisibilityOrFocus = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && supabase) {
        try {
          const { data: cloudRec } = await supabase
            .from('saved_records')
            .select('id, updated_at')
            .eq('id', 'master_fixably_inventory_snapshot')
            .maybeSingle();
          if (cloudRec?.updated_at) {
            const cloudMs = new Date(cloudRec.updated_at).getTime();
            const currentMs = snapshotTimestampRef.current ? new Date(snapshotTimestampRef.current).getTime() : 0;
            if (cloudMs > 0 && cloudMs > currentMs) {
              const { data: fullDoc } = await supabase
                .from('saved_records')
                .select('*')
                .eq('id', 'master_fixably_inventory_snapshot')
                .maybeSingle();
              if (fullDoc?.snapshot_data?.items) {
                const incomingHasTransfers = Array.isArray(fullDoc.snapshot_data.transfers) && fullDoc.snapshot_data.transfers.length > 0;
                if (snapshotHasTransfersRef.current && !incomingHasTransfers) return;
                const refreshed = hydrateFixablySnapshot(fullDoc.snapshot_data, sitesRef.current);
                if (fullDoc.updated_at && !refreshed.timestamp) refreshed.timestamp = fullDoc.updated_at;
                await persistFixablySnapshotLocally(refreshed);
                handleApplySyncedSnapshot(refreshed);
              }
            }
          }
        } catch (e) {}
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleVisibilityOrFocus);
      document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    }

    return () => {
      if (bus) bus.close();
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', handleStorageEvent);
        window.removeEventListener('focus', handleVisibilityOrFocus);
        document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      }
      if (realtimeChannel && supabase) {
        supabase.removeChannel(realtimeChannel).catch(() => {});
      }
    };
  }, [persistFixablySnapshotLocally, setSnapshot, currentUser?.email, currentUser?.id]);

  // Strictly exclude Central DC Warehouse stock from Multi-Site & All Stocks views.
  // Central DC inventory is managed exclusively in the DC module (Received DC Stock & Intake History / Pack Scan-Out).
  const branchItems = useMemo(
    () => (Array.isArray(snapshot?.items) ? snapshot.items.filter(it => !isFixablyDcSite(it)) : []),
    [snapshot]
  );
  const branchSites = useMemo(
    () => (Array.isArray(snapshot?.sites) ? snapshot.sites.filter(s => !isFixablyDcSite(s)) : []),
    [snapshot]
  );
  const branchInvestigationItems = useMemo(
    () => branchItems.filter(it => it.isInvestigation),
    [branchItems]
  );
  const serialAnomalySummary = useMemo(
    () => summarizeSerialAnomalies(
      branchItems.filter(it => !it.synthesizedFromTransfer && !it.wasSynthesizedFromTransfer)
    ),
    [branchItems]
  );
  const serialAnomalyByItemId = useMemo(() => {
    const map = new Map();
    for (const entry of serialAnomalySummary.flaggedItems) {
      if (entry.item?.id) map.set(entry.item.id, entry.anomaly);
    }
    return map;
  }, [serialAnomalySummary]);

  // Filtered Master Items for All Stocks Page (Branch sites only — Central DC excluded)
  const filteredMasterItems = useMemo(() => {
    if (branchItems.length === 0) return [];

    const activeMatches = branchItems.filter(item => {
      // 1. Site Filter
      if (siteFilter !== 'ALL') {
        const itemSite = String(item.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
        const targetSite = siteFilter.toUpperCase().replace(/^(ASP|APP)\s+/, '');
        if (itemSite !== targetSite) return false;
      }

      // 2. Aging Filter
      if (agingFilter !== 'ALL') {
        if (item.agingBracket !== agingFilter) return false;
      }

      // 3. Classification Filter
      if (classificationFilter !== 'ALL') {
        if (item.stockType !== classificationFilter) return false;
      }

      // 4. Investigation Status Filter
      if (investigationFilter === 'INVESTIGATION_ONLY' && !item.isInvestigation) {
        return false;
      }
      if (investigationFilter === 'CLEAN_ONLY' && item.isInvestigation) {
        return false;
      }

      // 4b. Serial Integrity / Discrepancy Filter (strictly based on Inventory Value records)
      if (serialAnomalyFilter !== 'ALL') {
        const isFromInventoryValue = !item.synthesizedFromTransfer && !item.wasSynthesizedFromTransfer;
        const hasAnomaly = isFromInventoryValue && (serialAnomalyByItemId.has(item.id) || analyzeSerialAnomaly(item.serialNumber).isAnomaly);
        if (serialAnomalyFilter === 'ANOMALY_ONLY' && !hasAnomaly) return false;
        if (serialAnomalyFilter === 'VALID_ONLY' && hasAnomaly) return false;
      }

      // 5. Stock Transfer / Movement Filter
      if (transferFilter === 'SITE_TO_SITE_ONLY') {
        if (!(item.siteToSiteCount > 0 || item.relocatedByTransfer || item.synthesizedFromTransfer)) return false;
      } else if (transferFilter === 'TRANSFERRED_ONLY') {
        if (!(item.transferCount > 0 || item.isDcTransfer || item.relocatedByTransfer || item.synthesizedFromTransfer)) return false;
      } else if (transferFilter === 'RELOCATED_ONLY') {
        if (!(item.relocatedByTransfer || item.synthesizedFromTransfer)) return false;
      }

      // 6. Search query (includes serial, part, branch, movement trail, owner, previous branch)
      if (masterSearch.trim()) {
        const q = masterSearch.toLowerCase().trim();
        const pn = String(item.partNumber || '').toLowerCase();
        const desc = String(item.description || '').toLowerCase();
        const sn = String(item.serialNumber || '').toLowerCase();
        const site = String(item.siteCode || '').toLowerCase();
        const siteNm = String(item.siteName || '').toLowerCase();
        const orderId = String(item.investigationDetails?.orderId || '').toLowerCase();
        const trail = String(item.movementTrail || '').toLowerCase();
        const owner = String(item.currentOwner || '').toLowerCase();
        const prevSite = String(item.previousSiteCode || '').toLowerCase();
        if (
          !pn.includes(q) &&
          !desc.includes(q) &&
          !sn.includes(q) &&
          !site.includes(q) &&
          !siteNm.includes(q) &&
          !orderId.includes(q) &&
          !trail.includes(q) &&
          !owner.includes(q) &&
          !prevSite.includes(q)
        ) {
          return false;
        }
      }

      return true;
    });

    // When a search query is entered, also surface matching historical/consumed transfer records
    // from snapshot.transfers that are not in active on-hand snapshot.items
    if (masterSearch.trim().length >= 3 && Array.isArray(snapshot?.transfers) && snapshot.transfers.length > 0) {
      const q = masterSearch.toLowerCase().trim();
      const seenActiveSerials = new Set(
        snapshot.items.map(it => String(it.serialNumber || '').trim().toUpperCase()).filter(Boolean)
      );
      const transferBySerial = new Map();
      snapshot.transfers.forEach(tr => {
        const sn = String(tr.serialNumber || tr.serial_number || '').trim().toUpperCase();
        if (!sn || seenActiveSerials.has(sn)) return;
        const pn = String(tr.productCode || tr.part_number || '').toLowerCase();
        const desc = String(tr.productName || tr.description || '').toLowerCase();
        const fromSite = String(tr.fromSiteCode || '').toLowerCase();
        const toSite = String(tr.toSiteCode || '').toLowerCase();
        if (
          sn.toLowerCase().includes(q) ||
          pn.includes(q) ||
          desc.includes(q) ||
          `${fromSite} -> ${toSite}`.includes(q) ||
          `${fromSite} → ${toSite}`.includes(q)
        ) {
          if (!transferBySerial.has(sn)) transferBySerial.set(sn, []);
          transferBySerial.get(sn).push(tr);
        }
      });

      const historicalTransferItems = [];
      for (const [sn, trList] of transferBySerial.entries()) {
        const latestTr = trList[trList.length - 1];
        const destCode = String(latestTr.toSiteCode || 'BRANCH').toUpperCase();
        if (siteFilter !== 'ALL') {
          const targetSite = siteFilter.toUpperCase().replace(/^(ASP|APP)\s+/, '');
          if (destCode !== targetSite && String(latestTr.fromSiteCode || '').toUpperCase() !== targetSite) continue;
        }
        const movementSites = [];
        trList.forEach((t, idx) => {
          if (idx === 0 && t.fromSiteCode) movementSites.push(t.fromSiteCode);
          if (t.toSiteCode && movementSites[movementSites.length - 1] !== t.toSiteCode) {
            movementSites.push(t.toSiteCode);
          }
        });
        historicalTransferItems.push({
          id: `hist-xfer-${sn}`,
          partNumber: latestTr.productCode || 'N/A',
          description: latestTr.productName || 'Transferred Service Part',
          siteCode: latestTr.toSiteName || destCode,
          cleanSiteCode: destCode,
          siteName: resolveCanonicalSiteName(destCode, latestTr.toSiteName || `MOBILECARE - ${destCode}`),
          stockType: latestTr.isDcToSite ? 'DC Stock' : 'MSPI-Owned / C/I REP',
          serialNumber: sn,
          quantity: 1,
          lastReceivedDate: latestTr.receivedDate || '—',
          agingDays: 0,
          agingBracket: 'IN_STOCK',
          statusLabel: formatConsumedOrderLabel(sn, latestTr),
          badgeColor: '#6d28d9',
          badgeBg: '#f5f3ff',
          partValue: Number(latestTr.transferValue || 0),
          totalValue: Number(latestTr.transferValue || 0),
          isTransferred: true,
          transferCount: trList.length,
          siteToSiteCount: trList.filter(t => t.isSiteToSite).length,
          relocatedByTransfer: Boolean(latestTr.isSiteToSite),
          previousSiteCode: latestTr.fromSiteCode || null,
          movementHistory: movementSites,
          movementTrail: movementSites.join(' → '),
          currentOwner: latestTr.currentOwner || `${destCode}_MSPI-OWNED`,
          latestTransfer: latestTr,
          isHistoricalTransferRecord: true
        });
      }

      return [...activeMatches, ...historicalTransferItems];
    }

    return activeMatches;
  }, [branchItems, snapshot, siteFilter, agingFilter, classificationFilter, investigationFilter, serialAnomalyFilter, serialAnomalyByItemId, transferFilter, masterSearch, formatConsumedOrderLabel]);

  // Pagination for Master Table
  const paginatedMasterItems = useMemo(() => {
    if (rowsPerPage === 'ALL') return filteredMasterItems;
    const start = (currentPage - 1) * rowsPerPage;
    return filteredMasterItems.slice(start, start + rowsPerPage);
  }, [filteredMasterItems, currentPage, rowsPerPage]);

  const totalPages = useMemo(() => {
    if (rowsPerPage === 'ALL' || rowsPerPage <= 0) return 1;
    return Math.ceil(filteredMasterItems.length / rowsPerPage) || 1;
  }, [filteredMasterItems, rowsPerPage]);

  // Helper to match site against current user's assigned site (supports codes like 'ANX', 'APP ANX', 'APP THE ANNEX', 'THE ANNEX')
  const isSiteMatchingUser = useCallback((siteCodeOrObj) => {
    if (!userSiteCodeClean) return false;
    const rawCode = typeof siteCodeOrObj === 'string'
      ? siteCodeOrObj
      : (siteCodeOrObj?.siteCode || siteCodeOrObj?.code || siteCodeOrObj?.siteName || siteCodeOrObj?.name || '');
    const clean = rawCode.toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
    if (clean && clean === userSiteCodeClean) return true;
    if ((clean === 'ANX' || clean === 'THE ANNEX') && (userSiteCodeClean === 'ANX' || userSiteCodeClean === 'THE ANNEX')) return true;
    if (userAssignedSite?.id && siteCodeOrObj?.id && userAssignedSite.id === siteCodeOrObj.id) return true;
    if (userAssignedSite?.id && siteCodeOrObj?.siteId && userAssignedSite.id === siteCodeOrObj.siteId) return true;
    return false;
  }, [userSiteCodeClean, userAssignedSite]);

  // Current Site Data for Multi-Site Page (Branch sites only — Central DC excluded)
  const currentSiteData = useMemo(() => {
    if (!branchSites.length || !selectedSiteCode) return null;
    const target = selectedSiteCode.toUpperCase().replace(/^(ASP|APP)\s+/, '');
    if (!target) return null;
    return branchSites.find(s => {
      const clean = s.siteCode.toUpperCase().replace(/^(ASP|APP)\s+/, '');
      return clean === target || (clean === 'ANX' && target === 'THE ANNEX') || (clean === 'THE ANNEX' && target === 'ANX');
    }) || null;
  }, [branchSites, selectedSiteCode]);

  // Filtered part aggregations for the currently viewed site based on branchFilterQuery
  const displayedPartAggregations = useMemo(() => {
    if (!currentSiteData?.metrics?.partAggregations) return [];
    const q = String(branchFilterQuery || '').trim().toLowerCase();
    if (!q) return currentSiteData.metrics.partAggregations;

    return currentSiteData.metrics.partAggregations.filter(partRow => {
      const pn = String(partRow.partNumber || '').toLowerCase();
      const desc = String(partRow.partDescription || '').toLowerCase();
      const hasSerial = (partRow.serials || []).some(s => String(s).toLowerCase().includes(q));
      return pn.includes(q) || desc.includes(q) || hasSerial;
    });
  }, [currentSiteData, branchFilterQuery]);

  // Check if current viewed site is assigned to the active user
  const isCurrentSiteAssignedToUser = useMemo(() => {
    if (!currentSiteData) return false;
    return isSiteMatchingUser(currentSiteData);
  }, [currentSiteData, isSiteMatchingUser]);

  // User's assigned branch data from snapshot (used for PMG metrics scoping)
  const userSiteData = useMemo(() => {
    if (!branchSites.length || !userSiteCodeClean) return null;
    return branchSites.find(s => isSiteMatchingUser(s)) || null;
  }, [branchSites, userSiteCodeClean, isSiteMatchingUser]);

  // Scoped items for All Stocks & Inventory when a specific site is selected in the Branch Location filter
  const isAllStocksSiteFiltered = isSuperadmin && viewMode === 'all_stocks' && siteFilter !== 'ALL';

  const scopedBranchItems = useMemo(() => {
    if (!isAllStocksSiteFiltered) return branchItems;
    const targetSite = String(siteFilter || '').toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
    return branchItems.filter(it => {
      const itemSite = String(it.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
      return itemSite === targetSite;
    });
  }, [isAllStocksSiteFiltered, branchItems, siteFilter]);

  const scopedInvestigationItems = useMemo(
    () => (isAllStocksSiteFiltered ? scopedBranchItems.filter(it => it.isInvestigation) : branchInvestigationItems),
    [isAllStocksSiteFiltered, scopedBranchItems, branchInvestigationItems]
  );

  // Metrics to display on the top summary cards:
  // Superadmin sees combined all-sites metrics when All Branches is selected, or dynamically scoped metrics when a specific site is selected.
  // PMG users strictly see ONLY metrics for their designated assigned site!
  const displayMetrics = useMemo(() => {
    if (!isSuperadmin && isPmgUser) {
      if (userSiteData) {
        const m = userSiteData.metrics?.total || {};
        const siteVal = userSiteData.totalValue || userSiteData.items?.reduce((sum, it) => sum + (Number(it.totalValue ?? it.partValue) || 0), 0) || 0;
        const userAnomalySummary = summarizeSerialAnomalies(
          (userSiteData.items || []).filter(it => !it.synthesizedFromTransfer && !it.wasSynthesizedFromTransfer)
        );
        return {
          isScopedToBranch: true,
          isFilteredToSite: false,
          branchName: userSiteData.siteName || (userSiteCodeClean ? `ASP ${userSiteCodeClean}` : 'Assigned Branch'),
          branchCode: userSiteData.siteCode || userSiteCodeClean || 'BRANCH',
          totalUnits: userSiteData.totalUnits || 0,
          totalValue: siteVal,
          uniqueParts: userSiteData.uniquePartsCount || userSiteData.metrics?.partAggregations?.length || 0,
          sitesCount: 1,
          investigationCount: userSiteData.investigationCount || 0,
          serialAnomalyCount: userAnomalySummary.totalFlagged,
          affectedSitesCount: userAnomalySummary.affectedSitesCount,
          siteToSiteCount: 0,
          totalTransfersCount: 0,
          agingCounts: {
            [AGING_BRACKETS.DEAD_STOCK]: m.dead || 0,
            [AGING_BRACKETS.NON_MOVING]: m.nonMoving || 0,
            [AGING_BRACKETS.SLOW_MOVING]: m.slow || 0,
            [AGING_BRACKETS.IN_STOCK]: m.inStock || 0
          },
          deadStockPercent: m.deadPercent || '0.0',
          nonMovingPercent: m.nonMovingPercent || '0.0',
          slowMovingPercent: m.slowMovingPercent || '0.0',
          inStockPercent: m.inStockPercent || '0.0'
        };
      }
      return {
        isScopedToBranch: true,
        isFilteredToSite: false,
        branchName: userSiteCodeClean ? `ASP ${userSiteCodeClean}` : 'Assigned Branch',
        branchCode: userSiteCodeClean || 'BRANCH',
        totalUnits: 0,
        totalValue: 0,
        uniqueParts: 0,
        sitesCount: 1,
        investigationCount: 0,
        serialAnomalyCount: 0,
        affectedSitesCount: 0,
        siteToSiteCount: 0,
        totalTransfersCount: 0,
        agingCounts: {
          [AGING_BRACKETS.DEAD_STOCK]: 0,
          [AGING_BRACKETS.NON_MOVING]: 0,
          [AGING_BRACKETS.SLOW_MOVING]: 0,
          [AGING_BRACKETS.IN_STOCK]: 0
        },
        deadStockPercent: '0.0',
        nonMovingPercent: '0.0',
        slowMovingPercent: '0.0',
        inStockPercent: '0.0'
      };
    }

    // Superadmin: dynamically scope to selected site on All Stocks & Inventory, or aggregate across all branch sites
    const activeItems = scopedBranchItems;
    const totalUnits = activeItems.length;
    const totalValue = activeItems.reduce((sum, it) => sum + (Number(it.totalValue ?? it.partValue) || 0), 0);
    const uniquePartsSet = new Set(activeItems.map(it => String(it.partNumber || '').trim().toUpperCase()).filter(Boolean));
    const deadCount = activeItems.filter(it => it.agingBracket === AGING_BRACKETS.DEAD_STOCK).length;
    const nonMovingCount = activeItems.filter(it => it.agingBracket === AGING_BRACKETS.NON_MOVING).length;
    const slowMovingCount = activeItems.filter(it => it.agingBracket === AGING_BRACKETS.SLOW_MOVING).length;
    const inStockCount = activeItems.filter(it => it.agingBracket === AGING_BRACKETS.IN_STOCK).length;
    const pct = (n) => (totalUnits > 0 ? ((n / totalUnits) * 100).toFixed(1) : '0.0');

    const activeAnomalySummary = isAllStocksSiteFiltered
      ? summarizeSerialAnomalies(activeItems.filter(it => !it.synthesizedFromTransfer && !it.wasSynthesizedFromTransfer))
      : serialAnomalySummary;

    const allTransfersList = Array.isArray(snapshot?.transfers) ? snapshot.transfers : [];
    const allSiteToSiteList = Array.isArray(snapshot?.siteToSiteTransfers)
      ? snapshot.siteToSiteTransfers
      : allTransfersList.filter(t => t.isSiteToSite);

    let siteToSiteCount = snapshot?.siteToSiteTransfers?.length || snapshot?.transferStats?.siteToSiteCount || 0;
    let totalTransfersCount = snapshot?.transfers?.length || snapshot?.transferStats?.totalTransfers || 0;
    let filteredBranchName = '';
    let filteredBranchCode = '';

    if (isAllStocksSiteFiltered) {
      const targetSite = String(siteFilter || '').toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
      const matchedSiteObj = branchSites.find(
        s => String(s.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '').trim() === targetSite
      );
      filteredBranchCode = matchedSiteObj?.siteCode || siteFilter;
      filteredBranchName = matchedSiteObj?.siteName || filteredBranchCode;

      const matchesSelectedSite = (tr) => {
        const fromCode = String(tr.fromSiteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
        const toCode = String(tr.toSiteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '').trim();
        return fromCode === targetSite || toCode === targetSite;
      };
      siteToSiteCount = allSiteToSiteList.filter(matchesSelectedSite).length;
      totalTransfersCount = allTransfersList.filter(matchesSelectedSite).length;
    }

    return {
      isScopedToBranch: false,
      isFilteredToSite: isAllStocksSiteFiltered,
      branchName: filteredBranchName,
      branchCode: filteredBranchCode,
      totalUnits,
      totalValue,
      uniqueParts: uniquePartsSet.size,
      sitesCount: isAllStocksSiteFiltered ? 1 : branchSites.length,
      investigationCount: scopedInvestigationItems.length,
      serialAnomalyCount: activeAnomalySummary.totalFlagged,
      affectedSitesCount: activeAnomalySummary.affectedSitesCount,
      siteToSiteCount,
      totalTransfersCount,
      agingCounts: {
        [AGING_BRACKETS.DEAD_STOCK]: deadCount,
        [AGING_BRACKETS.NON_MOVING]: nonMovingCount,
        [AGING_BRACKETS.SLOW_MOVING]: slowMovingCount,
        [AGING_BRACKETS.IN_STOCK]: inStockCount
      },
      deadStockPercent: pct(deadCount),
      nonMovingPercent: pct(nonMovingCount),
      slowMovingPercent: pct(slowMovingCount),
      inStockPercent: pct(inStockCount)
    };
  }, [isSuperadmin, isPmgUser, userSiteData, userSiteCodeClean, isAllStocksSiteFiltered, siteFilter, scopedBranchItems, scopedInvestigationItems, branchSites, serialAnomalySummary, snapshot]);

  // Auto-switch to part aggregations or all stock if a PMG user views another site
  useEffect(() => {
    if (!isSuperadmin && isPmgUser && !isCurrentSiteAssignedToUser) {
      if (['dead_stock', 'non_moving', 'slow_moving', 'active_stock', 'investigation', 'serial_anomalies'].includes(segmentedTab)) {
        setSegmentedTab('part_aggregations');
      }
    }
  }, [isSuperadmin, isPmgUser, isCurrentSiteAssignedToUser, segmentedTab]);

  // Serial privacy rule: Superadmins see all serials; PMG users can ONLY view serials of their assigned site
  const canViewCurrentSiteSerials = isSuperadmin || !isPmgUser || isCurrentSiteAssignedToUser;

  // Sanitized items for site export (strictly prevents other-site serial leaks into Excel/CSV)
  const itemsForBranchExport = useMemo(() => {
    if (!currentSiteData?.items) return [];
    if (canViewCurrentSiteSerials) return currentSiteData.items;
    return currentSiteData.items.map(it => ({
      ...it,
      serialNumber: '[RESTRICTED]',
      partSerial: '[RESTRICTED]'
    }));
  }, [currentSiteData, canViewCurrentSiteSerials]);

  // Available Branch Sites grouped by region (Metro Manila & Provincial Service Branches only — Central DC excluded)
  const { metroManilaSitesList, provincialSitesList } = useMemo(() => {
    if (!branchSites.length) return { metroManilaSitesList: [], provincialSitesList: [] };

    const provCodes = new Set(['ABR', 'CDO', 'CEB', 'COT', 'CBO', 'ILO', 'LAN', 'LAU', 'LIM', 'NAG', 'ZAM']);

    const mm = [];
    const prov = [];

    branchSites.forEach(s => {
      const clean = s.siteCode.toUpperCase().replace(/^(ASP|APP)\s+/, '');
      if (provCodes.has(clean)) {
        prov.push(s);
      } else {
        mm.push(s);
      }
    });

    return { metroManilaSitesList: mm, provincialSitesList: prov };
  }, [branchSites]);

  // Copy helper
  const handleCopy = (text, label) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopiedSerial(text);
    showToast?.(`Copied ${label || text} to clipboard`, 'info');
    setTimeout(() => setCopiedSerial(null), 2000);
  };

  // 6. Cross-Site Part Number Search Computations (Branch sites only — Central DC excluded)
  // Catalog of all unique active part numbers across service branches with total units & stocking site counts
  const activePartCatalog = useMemo(() => {
    const map = new Map();
    // Gather from branchItems (Fixably branch ground truth, excluding Central DC)
    branchItems.forEach(it => {
        const pn = String(it.partNumber || '').trim();
        if (!pn) return;
        const cleanPn = pn.toUpperCase();
        if (!map.has(cleanPn)) {
          map.set(cleanPn, {
            partNumber: it.partNumber || cleanPn,
            description: it.description || it.partDescription || '',
            totalUnits: 0,
            sitesSet: new Set()
          });
        }
        const entry = map.get(cleanPn);
        entry.totalUnits += 1;
        const site = it.siteCode || it.siteName || '';
        if (site) entry.sitesSet.add(site);
        if (!entry.description && (it.description || it.partDescription)) {
          entry.description = it.description || it.partDescription;
        }
      });

    // Also incorporate active parts list from props/context
    const partsArray = parts?.length > 0 ? parts : _parts;
    if (Array.isArray(partsArray)) {
      partsArray.forEach(p => {
        const pn = String(p.part_number || p.partNumber || '').trim();
        if (!pn) return;
        const cleanPn = pn.toUpperCase();
        if (!map.has(cleanPn)) {
          map.set(cleanPn, {
            partNumber: p.part_number || p.partNumber || cleanPn,
            description: p.description || p.part_description || '',
            totalUnits: 0,
            sitesSet: new Set()
          });
        } else {
          const entry = map.get(cleanPn);
          if (!entry.description && (p.description || p.part_description)) {
            entry.description = p.description || p.part_description;
          }
        }
      });
    }

    return Array.from(map.values())
      .map(entry => ({
        ...entry,
        siteCount: entry.sitesSet.size
      }))
      .sort((a, b) => {
        if (b.totalUnits !== a.totalUnits) return b.totalUnits - a.totalUnits;
        return a.partNumber.localeCompare(b.partNumber);
      });
  }, [branchItems, parts, _parts]);

  // Total serialized units across branch sites (Central DC excluded)
  const totalSerializedUnits = useMemo(() => {
    return branchItems.filter(it => it.serialNumber && !it.serialNumber.startsWith('Non-serialized')).length;
  }, [branchItems]);

  // Autocomplete matching serial numbers based on user search input
  const matchingSerials = useMemo(() => {
    const raw = String(partSearchInput || '').trim();
    if (!raw || raw.length < 2) return [];
    const q = raw.toUpperCase();
    const qClean = q.replace(/[^A-Z0-9]/g, '');

    if (branchItems.length === 0) return [];

    const matches = [];
    const seen = new Set();

    for (const it of branchItems) {
      const sn = String(it.serialNumber || it.serial_number || '').trim();
      if (!sn || sn.startsWith('Non-serialized')) continue;
      const snClean = sn.toUpperCase().replace(/[^A-Z0-9]/g, '');

      if (sn.toUpperCase().includes(q) || (qClean && snClean.includes(qClean))) {
        const key = `${sn.toUpperCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push(it);
          if (matches.length >= 25) break;
        }
      }
    }

    if (matches.length < 25 && Array.isArray(snapshot?.transfers)) {
      for (const tr of snapshot.transfers) {
        const sn = String(tr.serialNumber || tr.serial_number || '').trim();
        if (!sn || sn.startsWith('Non-serialized')) continue;
        const snClean = sn.toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (sn.toUpperCase().includes(q) || (qClean && snClean.includes(qClean))) {
          const key = `${sn.toUpperCase()}`;
          if (!seen.has(key)) {
            seen.add(key);
            matches.push({
              serialNumber: sn,
              partNumber: tr.productCode || tr.part_number || 'N/A',
              description: tr.productName || tr.description || 'Transferred Part',
              siteCode: tr.toSiteName || tr.toSiteCode || 'BRANCH',
              siteName: resolveCanonicalSiteName(tr.toSiteCode, tr.toSiteName || `MOBILECARE - ${tr.toSiteCode || 'BRANCH'}`),
              agingDays: 0,
              statusLabel: formatConsumedOrderLabel(sn, tr),
              badgeBg: '#f5f3ff',
              badgeColor: '#6d28d9',
              stockType: tr.isSiteToSite ? 'Site-to-Site Transfer' : 'Transfer Ledger',
              lastReceivedDate: tr.receivedDate || '',
              isHistoricalTransferRecord: true
            });
            if (matches.length >= 25) break;
          }
        }
      }
    }

    matches.sort((a, b) => {
      const snA = String(a.serialNumber || '').toUpperCase();
      const snB = String(b.serialNumber || '').toUpperCase();
      if (snA === q) return -1;
      if (snB === q) return 1;
      if (snA.startsWith(q) && !snB.startsWith(q)) return -1;
      if (!snA.startsWith(q) && snB.startsWith(q)) return 1;
      return snA.localeCompare(snB);
    });

    return matches;
  }, [branchItems, snapshot, partSearchInput, formatConsumedOrderLabel]);

  // Autocomplete filtered list based on user search input
  const filteredPartCatalog = useMemo(() => {
    const raw = String(partSearchInput || '').trim();
    if (!raw) return activePartCatalog.slice(0, 40);
    const q = raw.toUpperCase();
    const qClean = q.replace(/[^A-Z0-9]/g, '');

    return activePartCatalog.filter(p => {
      const pn = p.partNumber.toUpperCase();
      const pnClean = pn.replace(/[^A-Z0-9]/g, '');
      const desc = (p.description || '').toUpperCase();
      return pn.includes(q) || (qClean && pnClean.includes(qClean)) || desc.includes(q);
    }).slice(0, 40);
  }, [activePartCatalog, partSearchInput]);

  // Serial unit located by exact serial search query or user selection
  const locatedSerialUnit = useMemo(() => {
    if (selectedSerialUnit) return selectedSerialUnit;
    const query = String(partSearchQuery || partSearchInput || '').trim().toUpperCase();
    if (!query || query.length < 3) return null;
    const queryClean = query.replace(/[^A-Z0-9]/g, '');

    if (branchItems.length === 0) return null;

    const exact = branchItems.find(it => {
      const sn = String(it.serialNumber || it.serial_number || '').trim().toUpperCase();
      const snClean = sn.replace(/[^A-Z0-9]/g, '');
      return sn === query || (queryClean && snClean === queryClean);
    });

    if (exact) return exact;

    if (Array.isArray(snapshot?.transfers)) {
      const matchedTrs = snapshot.transfers.filter(tr => {
        const sn = String(tr.serialNumber || tr.serial_number || '').trim().toUpperCase();
        const snClean = sn.replace(/[^A-Z0-9]/g, '');
        return sn === query || (queryClean && snClean === queryClean);
      });
      if (matchedTrs.length > 0) {
        const latestTr = matchedTrs[matchedTrs.length - 1];
        return {
          serialNumber: latestTr.serialNumber || latestTr.serial_number,
          partNumber: latestTr.productCode || latestTr.part_number || 'N/A',
          description: latestTr.productName || latestTr.description || 'Transferred Part',
          siteCode: latestTr.toSiteName || latestTr.toSiteCode || 'BRANCH',
          siteName: resolveCanonicalSiteName(latestTr.toSiteCode, latestTr.toSiteName || `MOBILECARE - ${latestTr.toSiteCode || 'BRANCH'}`),
          agingDays: 0,
          statusLabel: formatConsumedOrderLabel(latestTr.serialNumber || latestTr.serial_number, latestTr),
          badgeBg: '#f5f3ff',
          badgeColor: '#6d28d9',
          stockType: latestTr.isSiteToSite ? 'Site-to-Site Transfer' : 'Transfer Ledger',
          lastReceivedDate: latestTr.receivedDate || '',
          isHistoricalTransferRecord: true
        };
      }
    }

    return null;
  }, [selectedSerialUnit, partSearchQuery, partSearchInput, branchItems, snapshot, formatConsumedOrderLabel]);

  // Available stock per site for the currently searched part number or located serial (Branch sites only — Central DC excluded)
  const partStockBySite = useMemo(() => {
    const query = String(partSearchQuery || '').trim().toUpperCase();
    if (!query) return null;

    // If query matches a serial or if serial was located, resolve to its part number
    const matchedSerial = locatedSerialUnit || branchItems.find(it => {
      const sn = String(it.serialNumber || it.serial_number || '').trim().toUpperCase();
      const clean = sn.replace(/[^A-Z0-9]/g, '');
      const qClean = query.replace(/[^A-Z0-9]/g, '');
      return sn === query || (qClean && clean === qClean);
    }) || null;

    const targetPartQuery = matchedSerial ? String(matchedSerial.partNumber || '').trim().toUpperCase() : query;
    const queryClean = targetPartQuery.replace(/[^A-Z0-9]/g, '');

    const provCodes = new Set(['ABR', 'CDO', 'CEB', 'COT', 'CBO', 'ILO', 'LAN', 'LAU', 'LIM', 'NAG', 'ZAM']);

    // Find all matching items across branch sites (Central DC Warehouse is strictly excluded)
    const matchingItems = branchItems.filter(it => {
      const itPn = String(it.partNumber || '').trim().toUpperCase();
      const itPnClean = itPn.replace(/[^A-Z0-9]/g, '');
      return itPn === targetPartQuery || (queryClean && itPnClean === queryClean);
    });

    const catalogEntry = activePartCatalog.find(p => {
      const pPn = p.partNumber.toUpperCase();
      return pPn === targetPartQuery || (queryClean && pPn.replace(/[^A-Z0-9]/g, '') === queryClean);
    });

    const partDescription = matchedSerial?.description || matchingItems[0]?.description || catalogEntry?.description || '';
    const canonicalPartNumber = matchedSerial?.partNumber || catalogEntry?.partNumber || matchingItems[0]?.partNumber || targetPartQuery;

    // Group items by site
    const siteStockMap = new Map();

    matchingItems.forEach(it => {
      const rawSiteCode = String(it.siteCode || '').trim();
      const cleanSiteCode = rawSiteCode.toUpperCase().replace(/^(ASP|APP)\s+/, '');

      if (!siteStockMap.has(cleanSiteCode)) {
        const siteObj = branchSites.find(s => {
          const sc = String(s.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
          return sc === cleanSiteCode ||
            (cleanSiteCode === 'VER' && sc === 'VN') ||
            (cleanSiteCode === 'MAG' && sc === 'RM') ||
            (cleanSiteCode === 'COT' && sc === 'CBO');
        }) || (sites || []).find(s => {
          const sc = String(s.code || s.site_code || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
          return sc === cleanSiteCode ||
            (cleanSiteCode === 'VER' && sc === 'VN') ||
            (cleanSiteCode === 'MAG' && sc === 'RM') ||
            (cleanSiteCode === 'COT' && sc === 'CBO');
        });

        const isProv = provCodes.has(cleanSiteCode) || isProvincialSite(siteObj || { code: cleanSiteCode, name: it.siteName });
        const resolvedSiteName = resolveCanonicalSiteName(cleanSiteCode, siteObj?.siteName || siteObj?.name || it.siteName || `Service Branch ${cleanSiteCode}`);

        siteStockMap.set(cleanSiteCode, {
          siteCode: it.siteCode || cleanSiteCode,
          cleanCode: cleanSiteCode,
          siteName: resolvedSiteName,
          region: isProv ? 'provincial' : 'metro_manila',
          totalUnits: 0,
          dcStockUnits: 0,
          mspiOwnedUnits: 0,
          agingBrackets: {
            inStock: 0,
            slow: 0,
            nonMoving: 0,
            dead: 0
          }
        });
      }

      const sEntry = siteStockMap.get(cleanSiteCode);
      sEntry.totalUnits += 1;
      if (it.stockType === 'DC_STOCK' || it.stockType === 'DC Stock') {
        sEntry.dcStockUnits += 1;
      } else {
        sEntry.mspiOwnedUnits += 1;
      }

      if (it.agingBracket === 'IN_STOCK') sEntry.agingBrackets.inStock += 1;
      else if (it.agingBracket === 'SLOW_MOVING') sEntry.agingBrackets.slow += 1;
      else if (it.agingBracket === 'NON_MOVING') sEntry.agingBrackets.nonMoving += 1;
      else if (it.agingBracket === 'DEAD_STOCK') sEntry.agingBrackets.dead += 1;
    });

    const sitesWithStock = Array.from(siteStockMap.values()).sort((a, b) => b.totalUnits - a.totalUnits);

    return {
      searchedPartNumber: canonicalPartNumber,
      partDescription,
      totalNetworkUnits: matchingItems.length,
      sitesCount: sitesWithStock.length,
      sitesWithStock,
      locatedSerial: matchedSerial
    };
  }, [partSearchQuery, branchItems, branchSites, sites, activePartCatalog, locatedSerialUnit]);

  const handleSelectSerial = useCallback((unit) => {
    if (!unit) return;
    setSelectedSerialUnit(unit);
    setPartSearchInput(unit.serialNumber);
    setPartSearchQuery(unit.serialNumber);
    setIsPartDropdownOpen(false);
    setSelectedSiteCode('');
    setHighlightedSerial(unit.serialNumber);

    showToast?.(`Located serial ${unit.serialNumber} at ${unit.siteName || unit.siteCode}`, 'success');
  }, [showToast]);

  const handleJumpToSerialSite = useCallback((unit) => {
    if (!unit) return;
    const cleanSiteCode = String(unit.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
    const siteObj = branchSites.find(s => {
      const sc = String(s.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
      return sc === cleanSiteCode;
    }) || (sites || []).find(s => {
      const sc = String(s.code || s.site_code || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
      return sc === cleanSiteCode;
    });

    const provCodes = new Set(['ABR', 'CDO', 'CEB', 'COT', 'CBO', 'ILO', 'LAN', 'LAU', 'LIM', 'NAG', 'ZAM']);
    const isProv = provCodes.has(cleanSiteCode) || isProvincialSite(siteObj || { code: cleanSiteCode, name: unit.siteName });

    setSelectedRegion(isProv ? 'provincial' : 'metro_manila');
    setSelectedSiteCode(cleanSiteCode);
    setSegmentedTab('part_aggregations');
    setExpandedPartPn(unit.partNumber);
    setHighlightedSerial(unit.serialNumber);

    setTimeout(() => {
      const el = document.getElementById(`serial-chip-${unit.serialNumber}`) || document.getElementById('branch-stock-section');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 150);
  }, [branchSites, sites]);

  const handleSelectSiteFromSearch = useCallback((site) => {
    if (!site) return;
    if (site.region) {
      setSelectedRegion(site.region);
    }
    const cleanCode = site.cleanCode || String(site.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
    setSelectedSiteCode(cleanCode);
    setSegmentedTab('part_aggregations');

    const searchedPn = partStockBySite?.searchedPartNumber || String(partSearchQuery || partSearchInput || '').trim();
    if (searchedPn) {
      setExpandedPartPn(searchedPn);
      setBranchFilterQuery(searchedPn);
    }

    showToast?.(`Selected ${site.siteCode || cleanCode} (${site.totalUnits} on-hand for Part #${searchedPn || site.cleanCode})`, 'info');

    setTimeout(() => {
      const el = document.getElementById('branch-stock-section');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 50);
  }, [showToast, partStockBySite?.searchedPartNumber, partSearchQuery, partSearchInput]);
  useEffect(() => {
    setCurrentPage(1);
  }, [masterSearch, siteFilter, agingFilter, classificationFilter, investigationFilter, serialAnomalyFilter, rowsPerPage]);

  if (isLoading) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '360px', gap: '14px' }}>
        <RefreshCw size={36} color="#0284c7" className="animate-spin" />
        <div style={{ fontSize: '15px', fontWeight: 700, color: '#0f172a' }}>Loading Inventory Snapshot...</div>
        <div style={{ fontSize: '12px', color: '#64748b' }}>Checking local cache and inventory sync state</div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', width: '100%' }}>

      {/* 1. Executive Page Header */}
      <div
        className="card"
        style={{
          padding: '20px 24px',
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '14px',
          boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
          
          <div style={{ flex: 1, minWidth: '280px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <div
                style={{
                  width: '44px',
                  height: '44px',
                  borderRadius: '12px',
                  background: 'linear-gradient(135deg, #eff6ff 0%, #e0f2fe 100%)',
                  border: '1px solid #bae6fd',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0
                }}
              >
                {viewMode === 'multi_site' ? (
                  <Building2 size={22} color="#0284c7" />
                ) : (
                  <Layers size={22} color="#0284c7" />
                )}
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 800, color: '#0f172a', letterSpacing: '-0.02em' }}>
                    {(!isSuperadmin && isPmgUser)
                      ? 'Branch Inventory Health & Multi-Site Stock'
                      : viewMode === 'multi_site'
                      ? 'Multi-Site Inventory Dashboard'
                      : 'All Stocks & Inventory'}
                  </h2>
                  {snapshot && (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        padding: '3px 10px',
                        borderRadius: '999px',
                        fontSize: '11.5px',
                        fontWeight: 700,
                        background: '#ecfdf5',
                        color: '#047857',
                        border: '1px solid #a7f3d0'
                      }}
                    >
                      <CheckCircle2 size={12} color="#059669" />
                      <span>Live Reconciled</span>
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '13px', color: '#64748b', marginTop: '4px', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                  {snapshot ? (
                    <>
                      <span>
                        Source: <strong style={{ color: '#334155', fontWeight: 600 }}>{snapshot.fileName || 'output.csv'}</strong>
                      </span>
                      <span style={{ color: '#cbd5e1' }}>•</span>
                      <span>
                        Updated {new Date(snapshot.timestamp).toLocaleDateString()} at {new Date(snapshot.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                      <span style={{ color: '#cbd5e1' }}>•</span>
                      <span style={{ color: '#0f172a', fontWeight: 600 }}>
                        {(!isSuperadmin && isPmgUser)
                          ? `${displayMetrics.totalUnits.toLocaleString()} Branch Units (${branchItems.length.toLocaleString()} Network)`
                          : displayMetrics.isFilteredToSite
                            ? `${displayMetrics.totalUnits.toLocaleString()} Units at ${displayMetrics.branchCode} (${branchItems.length.toLocaleString()} Network)`
                            : `${branchItems.length.toLocaleString()} Units across ${branchSites.length} Service Points`}
                      </span>
                    </>
                  ) : (
                    <span>Network-wide on-hand inventory visibility, Fixably aging health &amp; stock transfer reconciliation</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Right Utility Controls (No duplicate navigation buttons) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {!isSuperadmin && isPmgUser && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', background: '#f8fafc', padding: '7px 14px', borderRadius: '8px', border: '1px solid #e2e8f0', fontSize: '12px' }}>
                <Building2 size={15} color="#0284c7" />
                <span style={{ fontWeight: 600, color: '#475569' }}>Assigned Branch:</span>
                <strong style={{ color: '#0284c7', fontWeight: 800 }}>{userSiteCodeClean ? `ASP ${userSiteCodeClean}` : 'PMG Branch'}</strong>
              </div>
            )}

            {isSuperadmin && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {snapshot && (
                  <button
                    type="button"
                    onClick={() => exportDeadStockToExcel(scopedBranchItems, displayMetrics.isFilteredToSite ? displayMetrics.branchCode : 'NETWORK')}
                    style={{
                      height: '36px',
                      padding: '0 14px',
                      fontSize: '12.5px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontWeight: 600,
                      color: '#334155',
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                      transition: 'all 0.15s ease'
                    }}
                    title={displayMetrics.isFilteredToSite ? `Export ${displayMetrics.branchCode} dead stock (≥ 180 days) to Excel` : 'Export network dead stock (≥ 180 days) to Excel'}
                  >
                    <Download size={14} color="#64748b" />
                    <span>Export Dead Stock</span>
                  </button>
                )}

                {snapshot && scopedInvestigationItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => exportInvestigationToExcel(scopedInvestigationItems, displayMetrics.isFilteredToSite ? displayMetrics.branchCode : 'NETWORK')}
                    style={{
                      height: '36px',
                      padding: '0 14px',
                      fontSize: '12.5px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontWeight: 600,
                      color: '#be123c',
                      border: '1px solid #fecdd3',
                      background: '#fff1f2',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease'
                    }}
                    title={displayMetrics.isFilteredToSite ? `Export ${displayMetrics.branchCode} flagged investigation items (closed GSX repairs) to Excel` : 'Export flagged investigation items (closed GSX repairs) to Excel'}
                  >
                    <ShieldAlert size={14} color="#e11d48" />
                    <span>Export Flagged ({scopedInvestigationItems.length})</span>
                  </button>
                )}
              </div>
            )}
          </div>

        </div>
      </div>

      {/* 2. Empty-State Guidance (Uploads centralized in Fixably & GSX Data Import) */}
      {!isLoading && (!snapshot || !Array.isArray(snapshot.items) || snapshot.items.length === 0) && (
        <div
          className="card"
          style={{
            padding: '28px 24px',
            background: '#ffffff',
            border: '1px dashed #cbd5e1',
            borderRadius: '12px',
            textAlign: 'center'
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px', maxWidth: '540px', margin: '0 auto' }}>
            <div style={{ width: '48px', height: '48px', borderRadius: '12px', background: '#f0f9ff', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid #bae6fd' }}>
              <UploadCloud size={22} color="#0284c7" />
            </div>
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>
              No Reconciled Inventory Snapshot Yet
            </h3>
            <p style={{ margin: 0, fontSize: '13px', color: '#64748b', lineHeight: 1.5 }}>
              Operational inventory files (Site Stocks, GSX KGB Used Report, and Stock Transfers) are managed centrally in the <strong>Fixably &amp; GSX Data Import</strong> page.
            </p>
            {isSuperadmin && typeof onNavigateToImport === 'function' && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={onNavigateToImport}
                style={{ marginTop: '6px', padding: '9px 18px', fontSize: '13px', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '7px' }}
              >
                <UploadCloud size={15} />
                <span>Go to Fixably &amp; GSX Data Import</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* 3. Global Summary KPI Cards (Balanced 4-Column Executive Grid) */}
      {(displayMetrics || snapshot?.globalMetrics) && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
            gap: '14px'
          }}
        >
          {/* Card 1: Total Active Value */}
          <div
            className="card"
            style={{
              padding: '18px 20px',
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              borderTop: '3px solid #0284c7',
              borderRadius: '12px',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Active Inventory Value
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#f0f9ff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Boxes size={16} color="#0284c7" />
              </div>
            </div>
            <div style={{ fontSize: '23px', fontWeight: 800, color: '#0f172a', fontFamily: 'var(--font-sans)', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
              ${Number(displayMetrics.totalValue || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
              {displayMetrics.isScopedToBranch
                ? `Assigned Branch (${displayMetrics.branchCode})`
                : displayMetrics.isFilteredToSite
                  ? `Selected Site (${displayMetrics.branchCode})`
                  : `Across ${displayMetrics.sitesCount} service points`}
            </div>
          </div>

          {/* Card 2: Total Units On-Hand */}
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setAgingFilter('ALL');
                setInvestigationFilter('ALL');
                setSerialAnomalyFilter('ALL');
                setTransferFilter('ALL');
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('all_stock');
              }
            }}
            style={{
              padding: '18px 20px',
              background: '#ffffff',
              border: (viewMode === 'all_stocks' && agingFilter === 'ALL' && investigationFilter === 'ALL' && serialAnomalyFilter === 'ALL' && transferFilter === 'ALL') ? '2px solid #0284c7' : '1px solid #e2e8f0',
              borderTop: '3px solid #10b981',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title={displayMetrics.isScopedToBranch ? 'Click to view branch on-hand units' : 'Click to view all on-hand units'}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Total Units On-Hand
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#ecfdf5', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Package size={16} color="#059669" />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: '#0f172a', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {displayMetrics.totalUnits.toLocaleString()}
              </div>
              <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#059669', background: '#ecfdf5', padding: '2px 7px', borderRadius: '999px' }}>
                {displayMetrics.uniqueParts} SKUs
              </span>
            </div>
            <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
              {displayMetrics.isScopedToBranch
                ? 'Active branch catalog'
                : displayMetrics.isFilteredToSite
                  ? `On-hand stock at ${displayMetrics.branchCode}`
                  : 'Click to view all on-hand stock'}
            </div>
          </div>

          {/* Card 3: Dead Stock (>= 180 days) */}
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setAgingFilter(prev => prev === AGING_BRACKETS.DEAD_STOCK ? 'ALL' : AGING_BRACKETS.DEAD_STOCK);
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('dead_stock');
              }
            }}
            style={{
              padding: '18px 20px',
              background: agingFilter === AGING_BRACKETS.DEAD_STOCK ? '#fff1f2' : '#ffffff',
              border: agingFilter === AGING_BRACKETS.DEAD_STOCK ? '2px solid #e11d48' : '1px solid #e2e8f0',
              borderTop: '3px solid #e11d48',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title={displayMetrics.isScopedToBranch ? 'Click to view branch Dead Stock (≥ 180 days)' : 'Click to filter to Dead Stock (≥ 180 days)'}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#be123c', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Dead Stock (≥ 180d)
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#fff1f2', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <AlertTriangle size={16} color="#e11d48" />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: '#be123c', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {displayMetrics.agingCounts[AGING_BRACKETS.DEAD_STOCK]?.toLocaleString() || 0}
              </div>
              <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#be123c', background: '#ffe4e6', padding: '2px 7px', borderRadius: '999px' }}>
                {displayMetrics.deadStockPercent}%
              </span>
            </div>
            <div style={{ fontSize: '11.5px', fontWeight: 600, color: agingFilter === AGING_BRACKETS.DEAD_STOCK ? '#be123c' : '#64748b' }}>
              {agingFilter === AGING_BRACKETS.DEAD_STOCK ? 'Filter active • Click to reset' : 'Action required (RMA pull-out)'}
            </div>
          </div>

          {/* Card 4: Non-Moving (90 - 179 days) */}
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setAgingFilter(prev => prev === AGING_BRACKETS.NON_MOVING ? 'ALL' : AGING_BRACKETS.NON_MOVING);
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('non_moving');
              }
            }}
            style={{
              padding: '18px 20px',
              background: agingFilter === AGING_BRACKETS.NON_MOVING ? '#fff7ed' : '#ffffff',
              border: agingFilter === AGING_BRACKETS.NON_MOVING ? '2px solid #ea580c' : '1px solid #e2e8f0',
              borderTop: '3px solid #ea580c',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title={displayMetrics.isScopedToBranch ? 'Click to view branch Non-Moving Stock (90–179 days)' : 'Click to filter to Non-Moving Stock (90–179 days)'}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#c2410c', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Non-Moving (90–179d)
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#fff7ed', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Clock size={16} color="#ea580c" />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: '#c2410c', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {displayMetrics.agingCounts[AGING_BRACKETS.NON_MOVING]?.toLocaleString() || 0}
              </div>
              <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#c2410c', background: '#ffedd5', padding: '2px 7px', borderRadius: '999px' }}>
                {displayMetrics.nonMovingPercent}%
              </span>
            </div>
            <div style={{ fontSize: '11.5px', color: agingFilter === AGING_BRACKETS.NON_MOVING ? '#c2410c' : '#64748b', fontWeight: 600 }}>
              {agingFilter === AGING_BRACKETS.NON_MOVING ? 'Filter active • Click to reset' : 'Pre-aging inventory tier'}
            </div>
          </div>

          {/* Card 5: Slow-Moving (60 - 89 days) */}
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setAgingFilter(prev => prev === AGING_BRACKETS.SLOW_MOVING ? 'ALL' : AGING_BRACKETS.SLOW_MOVING);
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('slow_moving');
              }
            }}
            style={{
              padding: '18px 20px',
              background: agingFilter === AGING_BRACKETS.SLOW_MOVING ? '#fffbeb' : '#ffffff',
              border: agingFilter === AGING_BRACKETS.SLOW_MOVING ? '2px solid #d97706' : '1px solid #e2e8f0',
              borderTop: '3px solid #d97706',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title={displayMetrics.isScopedToBranch ? 'Click to view branch Slow-Moving Stock (60–89 days)' : 'Click to filter to Slow-Moving Stock (60–89 days)'}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#b45309', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Slow-Moving (60–89d)
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#fffbeb', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <TrendingDown size={16} color="#d97706" />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: '#b45309', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {displayMetrics.agingCounts[AGING_BRACKETS.SLOW_MOVING]?.toLocaleString() || 0}
              </div>
              <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#b45309', background: '#fef3c7', padding: '2px 7px', borderRadius: '999px' }}>
                {displayMetrics.slowMovingPercent}%
              </span>
            </div>
            <div style={{ fontSize: '11.5px', color: agingFilter === AGING_BRACKETS.SLOW_MOVING ? '#b45309' : '#64748b', fontWeight: 600 }}>
              {agingFilter === AGING_BRACKETS.SLOW_MOVING ? 'Filter active • Click to reset' : 'Monitor branch rotation'}
            </div>
          </div>

          {/* Card 6: In Stock / Active (< 60 days) */}
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setAgingFilter(prev => prev === AGING_BRACKETS.IN_STOCK ? 'ALL' : AGING_BRACKETS.IN_STOCK);
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('active_stock');
              }
            }}
            style={{
              padding: '18px 20px',
              background: agingFilter === AGING_BRACKETS.IN_STOCK ? '#f0fdf4' : '#ffffff',
              border: agingFilter === AGING_BRACKETS.IN_STOCK ? '2px solid #16a34a' : '1px solid #e2e8f0',
              borderTop: '3px solid #16a34a',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title={displayMetrics.isScopedToBranch ? 'Click to view branch Active In-Stock (< 60 days)' : 'Click to filter to Active In-Stock (< 60 days)'}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#15803d', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Active Stock (&lt; 60d)
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#f0fdf4', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <CheckCircle2 size={16} color="#16a34a" />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: '#15803d', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {displayMetrics.agingCounts[AGING_BRACKETS.IN_STOCK]?.toLocaleString() || 0}
              </div>
              <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#15803d', background: '#dcfce7', padding: '2px 7px', borderRadius: '999px' }}>
                {displayMetrics.inStockPercent}%
              </span>
            </div>
            <div style={{ fontSize: '11.5px', color: agingFilter === AGING_BRACKETS.IN_STOCK ? '#15803d' : '#64748b', fontWeight: 600 }}>
              {agingFilter === AGING_BRACKETS.IN_STOCK ? 'Filter active • Click to reset' : 'Healthy active rotation'}
            </div>
          </div>

          {/* Card 7: KGB Closed Repairs */}
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setInvestigationFilter(prev => prev === 'INVESTIGATION_ONLY' ? 'ALL' : 'INVESTIGATION_ONLY');
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('investigation');
              }
            }}
            style={{
              padding: '18px 20px',
              background: investigationFilter === 'INVESTIGATION_ONLY' ? '#fff1f2' : '#ffffff',
              border: investigationFilter === 'INVESTIGATION_ONLY' ? '2px solid #e11d48' : '1px solid #e2e8f0',
              borderTop: '3px solid #f43f5e',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title={displayMetrics.isScopedToBranch ? 'Click to view branch parts flagged in closed repairs' : 'Click to filter on-hand parts consumed in GSX repairs'}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#be123c', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                KGB Closed Repairs
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#fff1f2', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <ShieldAlert size={16} color="#e11d48" />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: '#be123c', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {displayMetrics.investigationCount.toLocaleString()}
              </div>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#be123c', background: '#ffe4e6', padding: '2px 7px', borderRadius: '999px' }}>
                FLAGGED
              </span>
            </div>
            <div style={{ fontSize: '11.5px', fontWeight: 600, color: investigationFilter === 'INVESTIGATION_ONLY' ? '#be123c' : '#64748b' }}>
              {investigationFilter === 'INVESTIGATION_ONLY' ? 'Filter active • Click to reset' : 'On-hand parts matched in GSX'}
            </div>
          </div>

          {/* Card 8: Site Transfers & Stock Movements */}
          {isSuperadmin && (
            <div
              className="card"
              onClick={() => {
                setViewMode(prev => prev === 'site_transfers' ? 'all_stocks' : 'site_transfers');
                setTransfersSubTab('site_to_site');
              }}
              style={{
                padding: '18px 20px',
                background: viewMode === 'site_transfers' ? '#f5f3ff' : '#ffffff',
                border: viewMode === 'site_transfers' ? '2px solid #6d28d9' : '1px solid #e2e8f0',
                borderTop: '3px solid #6d28d9',
                borderRadius: '12px',
                cursor: 'pointer',
                boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: '8px',
                transition: 'all 0.15s ease'
              }}
              title="Click to toggle between On-Hand Stock Directory and Site Transfers & Movement Ledger"
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '11px', fontWeight: 700, color: '#6d28d9', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                  Site Transfers
                </span>
                <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: '#f5f3ff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <ArrowRightLeft size={16} color="#6d28d9" />
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
                <div style={{ fontSize: '23px', fontWeight: 800, color: '#5b21b6', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                  {(displayMetrics.siteToSiteCount || 0).toLocaleString()}
                </div>
                <span style={{ fontSize: '11px', fontWeight: 700, color: '#6d28d9', background: '#ede9fe', padding: '2px 7px', borderRadius: '999px' }}>
                  SITE-TO-SITE
                </span>
              </div>
              <div style={{ fontSize: '11.5px', fontWeight: 600, color: viewMode === 'site_transfers' ? '#6d28d9' : '#64748b' }}>
                {(displayMetrics.totalTransfersCount || 0).toLocaleString()} {displayMetrics.isFilteredToSite ? 'site' : 'total'} movements • {viewMode === 'site_transfers' ? 'Viewing Ledger' : 'View Ledger'}
              </div>
            </div>
          )}

          {/* Card 9: Serial Discrepancies / Integrity Security Check (shown to Superadmin, or to PMG/Supervisor only if their site has discrepancies) */}
          {(isSuperadmin || displayMetrics.serialAnomalyCount > 0) && (
          <div
            className="card"
            onClick={() => {
              if (isSuperadmin) {
                setViewMode('all_stocks');
                setSerialAnomalyFilter(prev => prev === 'ANOMALY_ONLY' ? 'ALL' : 'ANOMALY_ONLY');
              } else {
                if (userSiteCodeClean) setSelectedSiteCode(userSiteCodeClean);
                setSegmentedTab('serial_anomalies');
              }
            }}
            style={{
              padding: '18px 20px',
              background: serialAnomalyFilter === 'ANOMALY_ONLY'
                ? '#fef2f2'
                : (displayMetrics.serialAnomalyCount > 0 ? '#fffbeb' : '#ffffff'),
              border: serialAnomalyFilter === 'ANOMALY_ONLY'
                ? '2px solid #dc2626'
                : (displayMetrics.serialAnomalyCount > 0 ? '1.5px solid #f59e0b' : '1px solid #e2e8f0'),
              borderTop: displayMetrics.serialAnomalyCount > 0 ? '3px solid #dc2626' : '3px solid #16a34a',
              borderRadius: '12px',
              cursor: 'pointer',
              boxShadow: displayMetrics.serialAnomalyCount > 0
                ? '0 2px 8px rgba(220, 38, 38, 0.08)'
                : '0 1px 3px rgba(15, 23, 42, 0.04)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '8px',
              transition: 'all 0.15s ease'
            }}
            title="Click to filter unusual, malformed, or accidentally scanned serial numbers (e.g. shipping box URLs, placeholders)"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: displayMetrics.serialAnomalyCount > 0 ? '#b91c1c' : '#15803d', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>
                Unusual Serials
              </span>
              <div style={{ width: '32px', height: '32px', borderRadius: '8px', background: displayMetrics.serialAnomalyCount > 0 ? '#fee2e2' : '#f0fdf4', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <ShieldAlert size={16} color={displayMetrics.serialAnomalyCount > 0 ? '#dc2626' : '#16a34a'} />
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
              <div style={{ fontSize: '23px', fontWeight: 800, color: displayMetrics.serialAnomalyCount > 0 ? '#b91c1c' : '#15803d', letterSpacing: '-0.02em', lineHeight: 1.15 }}>
                {(displayMetrics.serialAnomalyCount || 0).toLocaleString()}
              </div>
              <span style={{
                fontSize: '10.5px',
                fontWeight: 800,
                color: displayMetrics.serialAnomalyCount > 0 ? '#991b1b' : '#166534',
                background: displayMetrics.serialAnomalyCount > 0 ? '#fecaca' : '#dcfce7',
                padding: '2px 7px',
                borderRadius: '999px'
              }}>
                {displayMetrics.serialAnomalyCount > 0 ? 'ACTION REQUIRED' : 'VERIFIED'}
              </span>
            </div>
            <div style={{ fontSize: '11.5px', fontWeight: 600, color: serialAnomalyFilter === 'ANOMALY_ONLY' ? '#b91c1c' : (displayMetrics.serialAnomalyCount > 0 ? '#92400e' : '#64748b') }}>
              {serialAnomalyFilter === 'ANOMALY_ONLY'
                ? 'Filter active • Click to reset'
                : displayMetrics.serialAnomalyCount > 0
                  ? ((displayMetrics.isScopedToBranch || displayMetrics.isFilteredToSite)
                      ? `Unusual serials at ${displayMetrics.branchCode} • Click to review`
                      : `${displayMetrics.affectedSitesCount} site${displayMetrics.affectedSitesCount === 1 ? '' : 's'} flagged • Click to review`)
                  : 'All serial formats valid'}
            </div>
          </div>
          )}

        </div>
      )}

      {/* ========================================================================= */}
      {/* VIEW 1: "ALL STOCKS" MASTER DIRECTORY TABLE (Clean Integrated Workspace)  */}
      {/* ========================================================================= */}
      {viewMode === 'all_stocks' && isSuperadmin && (
        <div
          className="card"
          style={{
            padding: 0,
            overflow: 'hidden',
            border: '1px solid #e2e8f0',
            borderRadius: '14px',
            background: '#ffffff',
            boxShadow: '0 2px 12px rgba(15, 23, 42, 0.04)'
          }}
        >
          {/* Integrated Workspace Tab Header (Replaces Duplicate Top Page Switcher) */}
          <div
            style={{
              padding: '0 24px',
              background: '#ffffff',
              borderBottom: '1px solid #e2e8f0',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '12px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '24px', overflowX: 'auto' }}>
              <button
                type="button"
                onClick={() => setViewMode('all_stocks')}
                style={{
                  padding: '15px 4px',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: '2.5px solid #0284c7',
                  color: '#0284c7',
                  fontSize: '13.5px',
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  whiteSpace: 'nowrap'
                }}
              >
                <Package size={16} />
                <span>On-Hand Stock Directory</span>
                <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 800, background: '#e0f2fe', color: '#0369a1' }}>
                  {displayMetrics.totalUnits.toLocaleString()}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setViewMode('site_transfers');
                  setTransfersSubTab('site_to_site');
                }}
                style={{
                  padding: '15px 4px',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: '2.5px solid transparent',
                  color: '#64748b',
                  fontSize: '13.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  whiteSpace: 'nowrap',
                  transition: 'color 0.15s ease'
                }}
              >
                <ArrowRightLeft size={16} />
                <span>Site Transfers &amp; Movement Ledger</span>
                <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#f5f3ff', color: '#6d28d9' }}>
                  {(displayMetrics.siteToSiteCount || 0).toLocaleString()} Site-to-Site
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setViewMode('site_transfers');
                  setTransfersSubTab('activity_logs');
                }}
                style={{
                  padding: '15px 4px',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: '2.5px solid transparent',
                  color: '#64748b',
                  fontSize: '13.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  whiteSpace: 'nowrap',
                  transition: 'color 0.15s ease'
                }}
              >
                <Clock size={15} />
                <span>Upload &amp; Sync Audit Log</span>
                {activityLogs.length > 0 && (
                  <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#f1f5f9', color: '#475569' }}>
                    {activityLogs.length}
                  </span>
                )}
              </button>
            </div>

            {/* Quick Summary Pills */}
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', padding: '8px 0' }}>
              <span style={{ padding: '4px 10px', borderRadius: '999px', background: '#f5f3ff', color: '#6d28d9', border: '1px solid #ddd6fe', fontSize: '11.5px', fontWeight: 700 }}>
                DC Stock: {filteredMasterItems.filter(i => i.stockType === 'DC Stock').length.toLocaleString()}
              </span>
              <span style={{ padding: '4px 10px', borderRadius: '999px', background: '#f0f9ff', color: '#0369a1', border: '1px solid #bae6fd', fontSize: '11.5px', fontWeight: 700 }}>
                MSPI-Owned: {filteredMasterItems.filter(i => i.stockType !== 'DC Stock').length.toLocaleString()}
              </span>
              <span
                onClick={() => {
                  setViewMode('site_transfers');
                  setTransfersSubTab('site_to_site');
                }}
                style={{ padding: '4px 10px', borderRadius: '999px', background: '#faf5ff', color: '#5b21b6', border: '1px solid #e9d5ff', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer' }}
                title="Click to inspect Site-to-Site Transfer Ledger"
              >
                Relocated: {filteredMasterItems.filter(i => i.siteToSiteCount > 0 || i.relocatedByTransfer || i.synthesizedFromTransfer).length.toLocaleString()}
              </span>
              {filteredMasterItems.filter(i => i.isInvestigation).length > 0 && (
                <span style={{ padding: '4px 10px', borderRadius: '999px', background: '#fff1f2', color: '#be123c', border: '1px solid #fecdd3', fontSize: '11.5px', fontWeight: 700 }}>
                  Flagged: {filteredMasterItems.filter(i => i.isInvestigation).length.toLocaleString()}
                </span>
              )}
            </div>
          </div>

          {/* Structured Filter Toolbar */}
          <div style={{ padding: '18px 24px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
            {/* Row 1: Expansive Search Input + Result Count + Reset */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '14px' }}>
              <div style={{ position: 'relative', flex: '1 1 360px', maxWidth: '640px' }}>
                <Search size={16} style={{ position: 'absolute', left: '14px', top: '50%', transform: 'translateY(-50%)', color: '#64748b' }} />
                <input
                  type="text"
                  className="form-input"
                  style={{
                    width: '100%',
                    paddingLeft: '40px',
                    paddingRight: masterSearch ? '34px' : '12px',
                    fontSize: '13px',
                    height: '40px',
                    borderRadius: '10px',
                    border: '1px solid #cbd5e1',
                    background: '#ffffff',
                    color: '#0f172a',
                    fontWeight: 500,
                    boxShadow: '0 1px 2px rgba(15, 23, 42, 0.03)'
                  }}
                  placeholder="Search by part number, description, serial number, branch code, or movement trail..."
                  value={masterSearch}
                  onChange={(e) => setMasterSearch(e.target.value)}
                />
                {masterSearch && (
                  <button
                    type="button"
                    onClick={() => setMasterSearch('')}
                    style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'transparent', cursor: 'pointer', color: '#64748b', display: 'flex', alignItems: 'center' }}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <div style={{ fontSize: '12.5px', color: '#475569' }}>
                  Showing <strong style={{ color: '#0f172a', fontWeight: 800 }}>{filteredMasterItems.length.toLocaleString()}</strong> of {displayMetrics.totalUnits.toLocaleString()} units
                </div>

                {(masterSearch || siteFilter !== 'ALL' || agingFilter !== 'ALL' || classificationFilter !== 'ALL' || investigationFilter !== 'ALL' || serialAnomalyFilter !== 'ALL' || transferFilter !== 'ALL') && (
                  <button
                    type="button"
                    onClick={() => {
                      setMasterSearch('');
                      setSiteFilter('ALL');
                      setAgingFilter('ALL');
                      setClassificationFilter('ALL');
                      setInvestigationFilter('ALL');
                      setSerialAnomalyFilter('ALL');
                      setTransferFilter('ALL');
                    }}
                    style={{
                      fontSize: '12px',
                      padding: '0 12px',
                      height: '34px',
                      fontWeight: 700,
                      borderRadius: '8px',
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      color: '#dc2626',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px'
                    }}
                    title="Reset all active filters"
                  >
                    <X size={13} />
                    <span>Clear Filters</span>
                  </button>
                )}
              </div>
            </div>

            {/* Row 2: 6-Column Uniform Filter Grid with Stacked Micro-Labels */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                gap: '12px'
              }}
            >
              {/* Branch Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Branch Location
                </label>
                <select
                  className="form-select"
                  style={{ width: '100%', fontSize: '12.5px', padding: '0 10px', height: '38px', borderRadius: '8px', border: siteFilter !== 'ALL' ? '1.5px solid #0284c7' : '1px solid #cbd5e1', background: '#ffffff', fontWeight: 600, color: '#0f172a' }}
                  value={siteFilter}
                  onChange={(e) => setSiteFilter(e.target.value)}
                >
                  <option value="ALL">All Branches ({branchSites.length})</option>
                  {branchSites.map(s => (
                    <option key={s.siteCode} value={s.siteCode}>
                      {s.siteCode} ({s.totalUnits})
                    </option>
                  ))}
                </select>
              </div>

              {/* Aging Bracket Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Aging Bracket
                </label>
                <select
                  className="form-select"
                  style={{ width: '100%', fontSize: '12.5px', padding: '0 10px', height: '38px', borderRadius: '8px', border: agingFilter !== 'ALL' ? '1.5px solid #0284c7' : '1px solid #cbd5e1', background: '#ffffff', fontWeight: 600, color: '#0f172a' }}
                  value={agingFilter}
                  onChange={(e) => setAgingFilter(e.target.value)}
                >
                  <option value="ALL">All Aging Brackets</option>
                  <option value={AGING_BRACKETS.DEAD_STOCK}>Dead Stock (≥ 180d)</option>
                  <option value={AGING_BRACKETS.NON_MOVING}>Non-Moving (90–179d)</option>
                  <option value={AGING_BRACKETS.SLOW_MOVING}>Slow-Moving (60–89d)</option>
                  <option value={AGING_BRACKETS.IN_STOCK}>Active Stock (&lt; 60d)</option>
                </select>
              </div>

              {/* Stock Classification Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Stock Ownership
                </label>
                <select
                  className="form-select"
                  style={{ width: '100%', fontSize: '12.5px', padding: '0 10px', height: '38px', borderRadius: '8px', border: classificationFilter !== 'ALL' ? '1.5px solid #0284c7' : '1px solid #cbd5e1', background: '#ffffff', fontWeight: 600, color: '#0f172a' }}
                  value={classificationFilter}
                  onChange={(e) => setClassificationFilter(e.target.value)}
                >
                  <option value="ALL">All Stock Types</option>
                  <option value="DC Stock">DC Stock</option>
                  <option value="MSPI-Owned / C/I REP">MSPI-Owned / C/I REP</option>
                </select>
              </div>

              {/* Stock Movement / Transfer Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Transfer Movement
                </label>
                <select
                  className="form-select"
                  style={{
                    width: '100%',
                    fontSize: '12.5px',
                    padding: '0 10px',
                    height: '38px',
                    borderRadius: '8px',
                    border: transferFilter !== 'ALL' ? '1.5px solid #6d28d9' : '1px solid #cbd5e1',
                    background: transferFilter !== 'ALL' ? '#f5f3ff' : '#ffffff',
                    color: transferFilter !== 'ALL' ? '#6d28d9' : '#0f172a',
                    fontWeight: 600
                  }}
                  value={transferFilter}
                  onChange={(e) => setTransferFilter(e.target.value)}
                >
                  <option value="ALL">All Movements</option>
                  <option value="SITE_TO_SITE_ONLY">
                    Site-to-Site Transferred ({snapshot?.items?.filter(i => i.siteToSiteCount > 0 || i.relocatedByTransfer || i.synthesizedFromTransfer).length || 0})
                  </option>
                  <option value="RELOCATED_ONLY">
                    Relocated / Post-Cutoff ({snapshot?.items?.filter(i => i.relocatedByTransfer || i.synthesizedFromTransfer).length || 0})
                  </option>
                  <option value="TRANSFERRED_ONLY">
                    All Transferred Units ({snapshot?.items?.filter(i => i.transferCount > 0 || i.isDcTransfer).length || 0})
                  </option>
                </select>
              </div>

              {/* GSX Repair Audit Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  GSX Repair Audit
                </label>
                <select
                  className="form-select"
                  style={{
                    width: '100%',
                    fontSize: '12.5px',
                    padding: '0 10px',
                    height: '38px',
                    borderRadius: '8px',
                    border: investigationFilter === 'INVESTIGATION_ONLY' ? '1.5px solid #e11d48' : '1px solid #cbd5e1',
                    background: investigationFilter === 'INVESTIGATION_ONLY' ? '#fff1f2' : '#ffffff',
                    color: investigationFilter === 'INVESTIGATION_ONLY' ? '#be123c' : '#0f172a',
                    fontWeight: 600
                  }}
                  value={investigationFilter}
                  onChange={(e) => setInvestigationFilter(e.target.value)}
                >
                  <option value="ALL">All Audit Statuses</option>
                  <option value="INVESTIGATION_ONLY">Flagged in Closed Repairs ({displayMetrics?.investigationCount ?? 0})</option>
                  <option value="CLEAN_ONLY">Verified Clean Stock</option>
                </select>
              </div>

              {/* Serial Integrity Filter */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Serial Integrity
                </label>
                <select
                  className="form-select"
                  style={{
                    width: '100%',
                    fontSize: '12.5px',
                    padding: '0 10px',
                    height: '38px',
                    borderRadius: '8px',
                    border: serialAnomalyFilter === 'ANOMALY_ONLY' ? '1.5px solid #dc2626' : '1px solid #cbd5e1',
                    background: serialAnomalyFilter === 'ANOMALY_ONLY' ? '#fef2f2' : '#ffffff',
                    color: serialAnomalyFilter === 'ANOMALY_ONLY' ? '#b91c1c' : '#0f172a',
                    fontWeight: 600
                  }}
                  value={serialAnomalyFilter}
                  onChange={(e) => setSerialAnomalyFilter(e.target.value)}
                >
                  <option value="ALL">All Serials</option>
                  <option value="ANOMALY_ONLY">Unusual Serials ({displayMetrics?.serialAnomalyCount ?? 0})</option>
                  <option value="VALID_ONLY">Valid Serials Only</option>
                </select>
              </div>

              {/* Rows Per Page */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <label style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Page Size
                </label>
                <select
                  className="form-select"
                  style={{ width: '100%', fontSize: '12.5px', padding: '0 10px', height: '38px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#ffffff', fontWeight: 600, color: '#0f172a' }}
                  value={rowsPerPage}
                  onChange={(e) => setRowsPerPage(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))}
                >
                  <option value={25}>25 rows / page</option>
                  <option value={50}>50 rows / page</option>
                  <option value={100}>100 rows / page</option>
                  <option value={200}>200 rows / page</option>
                  <option value="ALL">Show All Rows</option>
                </select>
              </div>
            </div>
          </div>

          {/* Master Table: High-Visibility Dark Sticky Header & High-Contrast Typography */}
          <div className="table-container" style={{ overflowX: 'auto', maxHeight: '720px' }}>
            {paginatedMasterItems.length === 0 ? (
              <div style={{ padding: '60px 20px', textAlign: 'center', color: '#64748b' }}>
                <Boxes size={40} color="#94a3b8" style={{ marginBottom: '10px' }} />
                <h4 style={{ margin: '0 0 4px', color: '#0f172a', fontSize: '16px', fontWeight: 800 }}>No Inventory Records Match Your Filter</h4>
                <p style={{ margin: 0, fontSize: '13px' }}>Try broadening your search query or resetting the dropdown filters.</p>
              </div>
            ) : (
              <table className="data-table" style={{ width: '100%', fontSize: '13px', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid #0284c7' }}>
                    <th style={{ width: '50px', textAlign: 'center', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>#</th>
                    <th style={{ minWidth: '150px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Part Number</th>
                    <th style={{ minWidth: '220px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Description</th>
                    <th style={{ width: '110px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Branch</th>
                    <th style={{ width: '140px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Classification</th>
                    <th style={{ minWidth: '175px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Serial Number</th>
                    <th style={{ minWidth: '210px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Movement History &amp; Owner</th>
                    <th style={{ width: '120px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Last Received</th>
                    <th style={{ minWidth: '220px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Aging &amp; Status</th>
                    <th style={{ minWidth: '180px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>GSX / Dispatch Status</th>
                    <th style={{ width: '110px', textAlign: 'right', padding: '12px 16px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Value</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedMasterItems.map((item, idx) => {
                    const rowNumber = rowsPerPage === 'ALL' ? idx + 1 : (currentPage - 1) * rowsPerPage + idx + 1;
                    const isCopied = copiedSerial === item.serialNumber;
                    const isEven = idx % 2 === 1;
                    const isSiteTransferred = Boolean(item.siteToSiteCount > 0 || item.relocatedByTransfer || item.synthesizedFromTransfer);
                    const isFromInventoryValue = !item.synthesizedFromTransfer && !item.wasSynthesizedFromTransfer && !item.isHistoricalTransferRecord;
                    const serialAnomaly = isFromInventoryValue
                      ? (serialAnomalyByItemId.get(item.id) || analyzeSerialAnomaly(item.serialNumber))
                      : null;
                    const hasSerialAnomaly = Boolean(serialAnomaly?.isAnomaly);
                    const movementTrailText = item.movementTrail || (item.isDcTransfer ? `DC → ${item.cleanSiteCode || item.siteCode}` : `${item.cleanSiteCode || item.siteCode}`);
                    const currentOwnerText = item.currentOwner || `${item.cleanSiteCode || item.siteCode}_MSPI-OWNED`;
                    const defaultRowBg = hasSerialAnomaly
                      ? (serialAnomaly.severity === 'critical' ? '#fef2f2' : '#fffbeb')
                      : item.isInvestigation
                        ? '#fff5f5'
                        : isSiteTransferred
                          ? '#faf5ff'
                          : isEven
                            ? '#f8fafc'
                            : '#ffffff';

                    return (
                      <tr
                        key={item.id}
                        style={{
                          borderBottom: '1px solid #e2e8f0',
                          borderLeft: hasSerialAnomaly ? `4px solid ${serialAnomaly.severity === 'critical' ? '#dc2626' : '#f59e0b'}` : undefined,
                          background: defaultRowBg,
                          transition: 'background-color 0.1s ease'
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = '#e0f2fe';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = defaultRowBg;
                        }}
                      >
                        <td style={{ textAlign: 'center', color: '#64748b', fontSize: '12px', fontWeight: 700, verticalAlign: 'middle', padding: '12px 10px', whiteSpace: 'nowrap' }}>
                          {rowNumber}
                        </td>
                        
                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ color: '#0284c7', fontFamily: 'var(--font-sans)', fontSize: '13px', fontWeight: 700 }}>
                              {item.partNumber}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopy(item.partNumber, 'Part Number')}
                              style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px', display: 'inline-flex', alignItems: 'center' }}
                              title="Copy Part Number"
                            >
                              <Copy size={12} />
                            </button>
                          </div>
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px' }}>
                          <div style={{ color: '#0f172a', fontWeight: 500, fontSize: '13px', lineHeight: 1.4, minWidth: '220px' }}>
                            {item.description}
                          </div>
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', alignItems: 'flex-start' }}>
                            <span
                              onClick={() => {
                                setSelectedSiteCode(item.cleanSiteCode || item.siteCode.replace(/^(ASP|APP)\s+/, ''));
                                setViewMode('multi_site');
                              }}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                padding: '4px 9px',
                                borderRadius: '6px',
                                background: isSiteTransferred ? '#ede9fe' : '#f1f5f9',
                                color: isSiteTransferred ? '#5b21b6' : '#1e293b',
                                fontWeight: 800,
                                fontSize: '11.5px',
                                cursor: 'pointer',
                                whiteSpace: 'nowrap',
                                border: isSiteTransferred ? '1px solid #c4b5fd' : '1px solid #e2e8f0',
                                transition: 'background-color 0.15s ease'
                              }}
                              title="Click to view branch in Multi-Site dashboard"
                            >
                              {item.siteCode}
                            </span>
                            {item.previousSiteCode && item.previousSiteCode !== (item.cleanSiteCode || item.siteCode.replace(/^(ASP|APP)\s+/, '')) && (
                              <span style={{ fontSize: '10px', color: '#6d28d9', fontWeight: 700 }}>
                                From {item.previousSiteCode}
                              </span>
                            )}
                          </div>
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '3px 9px',
                              borderRadius: '6px',
                              fontSize: '11px',
                              fontWeight: 700,
                              whiteSpace: 'nowrap',
                              background: item.stockType === 'DC Stock' ? '#f5f3ff' : '#f0f9ff',
                              color: item.stockType === 'DC Stock' ? '#6d28d9' : '#0369a1',
                              border: item.stockType === 'DC Stock' ? '1px solid #ddd6fe' : '1px solid #bae6fd'
                            }}
                          >
                            <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: item.stockType === 'DC Stock' ? '#8b5cf6' : '#0284c7' }} />
                            {item.stockType}
                          </span>
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          {item.serialNumber ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                <span
                                  onClick={() => {
                                    const details = resolveSerialFullDetails(item.serialNumber, {
                                      inventoryUnits: effectiveInventoryUnits,
                                      fixablyItems: snapshot?.items || [],
                                      fixablyTransfers: snapshot?.transfers || [],
                                      sites,
                                      parts
                                    });
                                    if (details) setInspectedSerialDetails(details);
                                  }}
                                  style={{
                                    fontSize: '12px',
                                    color: hasSerialAnomaly
                                      ? (serialAnomaly.severity === 'critical' ? '#991b1b' : '#92400e')
                                      : '#0f172a',
                                    background: hasSerialAnomaly
                                      ? (serialAnomaly.severity === 'critical' ? '#fee2e2' : '#fef3c7')
                                      : '#f8fafc',
                                    border: hasSerialAnomaly
                                      ? `1.5px solid ${serialAnomaly.severity === 'critical' ? '#f87171' : '#f59e0b'}`
                                      : '1px solid #cbd5e1',
                                    padding: '3px 8px',
                                    borderRadius: '5px',
                                    fontWeight: hasSerialAnomaly ? 800 : 700,
                                    fontFamily: 'var(--font-sans)',
                                    letterSpacing: '0.02em',
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px'
                                  }}
                                  title={
                                    hasSerialAnomaly
                                      ? `UNUSUAL SERIAL (${serialAnomaly.label}): ${serialAnomaly.reason} — ${serialAnomaly.recommendation}`
                                      : 'Click to inspect full Serial Details & Ownership History'
                                  }
                                >
                                  {hasSerialAnomaly && (
                                    <AlertTriangle size={12} color={serialAnomaly.severity === 'critical' ? '#dc2626' : '#d97706'} />
                                  )}
                                  <span>{item.serialNumber}</span>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleCopy(item.serialNumber, 'Serial')}
                                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: isCopied ? '#16a34a' : '#94a3b8', padding: '2px', display: 'inline-flex', alignItems: 'center' }}
                                  title="Copy Serial Number"
                                >
                                  {isCopied ? <Check size={12} color="#16a34a" /> : <Copy size={12} />}
                                </button>
                              </div>
                              {hasSerialAnomaly && (
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                    padding: '2px 7px',
                                    borderRadius: '999px',
                                    fontSize: '10px',
                                    fontWeight: 800,
                                    background: serialAnomaly.severity === 'critical' ? '#dc2626' : '#d97706',
                                    color: '#ffffff',
                                    letterSpacing: '0.02em'
                                  }}
                                  title={`${serialAnomaly.reason} ${serialAnomaly.recommendation}`}
                                >
                                  <ShieldAlert size={10} />
                                  <span>{serialAnomaly.label}</span>
                                </span>
                              )}
                            </div>
                          ) : (
                            <span style={{ color: '#94a3b8', fontSize: '11.5px', fontStyle: 'italic' }}>Non-serialized (Qty: {item.quantity})</span>
                          )}
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          <div
                            onClick={() => setInspectedMovementUnit({
                              ...item,
                              serial_number: item.serialNumber,
                              part_number: item.partNumber,
                              site_code: item.siteCode,
                              current_owner: currentOwnerText,
                              movement_history: item.movementHistory
                            })}
                            style={{ cursor: 'pointer', display: 'inline-flex', flexDirection: 'column', gap: '3px' }}
                            title="Click to inspect chronological Stock Transfer & Movement Timeline"
                          >
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  padding: '2px 8px',
                                  borderRadius: '5px',
                                  fontSize: '11px',
                                  fontWeight: 800,
                                  background: isSiteTransferred ? '#ede9fe' : item.transferCount > 0 ? '#eff6ff' : '#f1f5f9',
                                  color: isSiteTransferred ? '#5b21b6' : item.transferCount > 0 ? '#0369a1' : '#475569',
                                  border: isSiteTransferred ? '1px solid #c4b5fd' : item.transferCount > 0 ? '1px solid #bae6fd' : '1px solid #e2e8f0'
                                }}
                              >
                                <ArrowRightLeft size={11} />
                                <span>{movementTrailText}</span>
                              </span>
                              {(item.transferCount > 0) && (
                                <span style={{ fontSize: '10.5px', fontWeight: 800, color: isSiteTransferred ? '#6d28d9' : '#0284c7' }}>
                                  ({item.transferCount} {item.transferCount === 1 ? 'transfer' : 'transfers'})
                                </span>
                              )}
                            </div>
                            <span style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 700, fontFamily: 'var(--font-sans)' }}>
                              Owner: {currentOwnerText}
                            </span>
                          </div>
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', fontSize: '12px', color: '#475569', fontWeight: 600, fontFamily: 'var(--font-sans)', whiteSpace: 'nowrap' }}>
                          {item.lastReceivedDate || '—'}
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' }}>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                padding: '3px 9px',
                                borderRadius: '6px',
                                fontSize: '11.5px',
                                fontWeight: 700,
                                whiteSpace: 'nowrap',
                                background: item.badgeBg,
                                color: item.badgeColor,
                                border: item.agingBracket === AGING_BRACKETS.DEAD_STOCK ? '1px solid #fca5a5'
                                  : item.agingBracket === AGING_BRACKETS.NON_MOVING ? '1px solid #fdba74'
                                  : item.agingBracket === AGING_BRACKETS.SLOW_MOVING ? '1px solid #fde047'
                                  : '1px solid #86efac'
                              }}
                              title={item.statusLabel}
                            >
                              {item.agingBracket === AGING_BRACKETS.DEAD_STOCK && <AlertTriangle size={12} color="#dc2626" />}
                              {item.agingBracket === AGING_BRACKETS.NON_MOVING && <Clock size={12} color="#ea580c" />}
                              {item.agingBracket === AGING_BRACKETS.SLOW_MOVING && <TrendingDown size={12} color="#d97706" />}
                              {item.agingBracket === AGING_BRACKETS.IN_STOCK && <CheckCircle2 size={12} color="#16a34a" />}
                              <span>
                                {item.agingBracket === AGING_BRACKETS.DEAD_STOCK
                                  ? `Dead Stock (${item.agingDays}d)`
                                  : item.agingBracket === AGING_BRACKETS.NON_MOVING
                                  ? `Non-Moving (${item.agingDays}d)`
                                  : item.agingBracket === AGING_BRACKETS.SLOW_MOVING
                                  ? `Slow-Moving (${item.agingDays}d)`
                                  : `In Stock (${item.agingDays}d)`}
                              </span>
                            </span>

                            {item.agingBracket === AGING_BRACKETS.DEAD_STOCK && (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  fontSize: '10px',
                                  fontWeight: 800,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.04em',
                                  background: '#fee2e2',
                                  color: '#b91c1c',
                                  border: '1px solid #fca5a5',
                                  whiteSpace: 'nowrap'
                                }}
                                title="Action Required: RMA pull-out or site reallocation"
                              >
                                Action Req.
                              </span>
                            )}
                          </div>
                        </td>

                        <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                          {item.isInvestigation ? (
                            <div
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                padding: '3px 8px',
                                borderRadius: '6px',
                                fontSize: '11px',
                                fontWeight: 700,
                                background: '#fff1f2',
                                color: '#be123c',
                                border: '1px solid #fecdd3'
                              }}
                              title={`Closed GSX Repair Order #${item.investigationDetails?.orderId || ''} (${item.investigationDetails?.gsxStatus || 'SCOM'}) closed on ${item.investigationDetails?.repairClosedDate || ''} at ${item.investigationDetails?.locationName || ''}`}
                            >
                              <ShieldAlert size={12} color="#e11d48" />
                              <span>Order #{item.investigationDetails?.orderId} ({item.investigationDetails?.gsxStatus || 'SCOM'})</span>
                            </div>
                          ) : (
                            <span style={{ color: '#059669', fontSize: '11.5px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <Check size={13} color="#059669" />
                              <span>Verified Clean</span>
                            </span>
                          )}
                        </td>

                        <td style={{ verticalAlign: 'middle', textAlign: 'right', fontWeight: 700, fontFamily: 'var(--font-sans)', fontSize: '13px', color: '#0f172a', padding: '12px 16px', whiteSpace: 'nowrap' }}>
                          ${(item.totalValue || item.partValue || 0).toFixed(2)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* Pagination Controls with High Contrast */}
          {rowsPerPage !== 'ALL' && totalPages > 1 && (
            <div style={{ padding: '12px 20px', background: '#f8fafc', borderTop: '1.5px solid #cbd5e1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
              <div style={{ fontSize: '12.5px', color: '#334155', fontWeight: 600 }}>
                Page <strong style={{ color: '#0f172a' }}>{currentPage}</strong> of <strong style={{ color: '#0f172a' }}>{totalPages}</strong>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={currentPage <= 1}
                  onClick={() => setCurrentPage(1)}
                  style={{ fontSize: '12px', padding: '5px 10px', fontWeight: 700 }}
                >
                  First
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={currentPage <= 1}
                  onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                  style={{ fontSize: '12px', padding: '5px 8px' }}
                >
                  <ChevronLeft size={14} />
                </button>

                <span style={{ fontSize: '12.5px', padding: '0 10px', fontWeight: 800, color: '#0f172a' }}>
                  {currentPage} / {totalPages}
                </span>

                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={currentPage >= totalPages}
                  onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                  style={{ fontSize: '12px', padding: '5px 8px' }}
                >
                  <ChevronRight size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={currentPage >= totalPages}
                  onClick={() => setCurrentPage(totalPages)}
                  style={{ fontSize: '12px', padding: '5px 10px', fontWeight: 700 }}
                >
                  Last
                </button>
              </div>
            </div>
          )}

        </div>
      )}

      {/* ========================================================================= */}
      {/* VIEW 3: SITE TRANSFERS, MOVEMENT HISTORY & ACTIVITY AUDIT LEDGER          */}
      {/* ========================================================================= */}
      {viewMode === 'site_transfers' && isSuperadmin && (() => {
        const allTransfersList = Array.isArray(snapshot?.transfers) ? snapshot.transfers : [];
        const siteToSiteList = Array.isArray(snapshot?.siteToSiteTransfers)
          ? snapshot.siteToSiteTransfers
          : allTransfersList.filter(t => t.isSiteToSite);
        const adjustmentList = [
          ...(Array.isArray(snapshot?.adjustmentTransfers) ? snapshot.adjustmentTransfers : allTransfersList.filter(t => t.isAdjustment)),
          ...(Array.isArray(snapshot?.returnToDcTransfers) ? snapshot.returnToDcTransfers : allTransfersList.filter(t => t.isReturnToDc))
        ];

        const activeSourceList =
          transfersSubTab === 'site_to_site'
            ? siteToSiteList
            : transfersSubTab === 'adjustments'
            ? adjustmentList
            : allTransfersList;

        // Sort newest receivedDate first so recent transfers (e.g. 2026-10-27 BHS -> POD) appear at the top
        const sortedTransfers = [...activeSourceList].sort((a, b) => {
          const da = a.receivedDate || '';
          const db = b.receivedDate || '';
          if (da !== db) return db.localeCompare(da);
          return (b.rowIndex || 0) - (a.rowIndex || 0);
        });

        const uniqueFromCodes = Array.from(new Set(activeSourceList.map(t => t.fromSiteCode).filter(Boolean))).sort();
        const uniqueToCodes = Array.from(new Set(activeSourceList.map(t => t.toSiteCode).filter(Boolean))).sort();

        const filteredTransfers = sortedTransfers.filter(tr => {
          if (transfersFromFilter !== 'ALL' && tr.fromSiteCode !== transfersFromFilter) return false;
          if (transfersToFilter !== 'ALL' && tr.toSiteCode !== transfersToFilter) return false;
          if (transfersTypeFilter !== 'ALL' && tr.transferType !== transfersTypeFilter) return false;
          if (transfersSearch.trim()) {
            const q = transfersSearch.toLowerCase().trim();
            const sn = String(tr.serialNumber || '').toLowerCase();
            const pn = String(tr.productCode || '').toLowerCase();
            const desc = String(tr.productName || '').toLowerCase();
            const fromSt = String(tr.fromStock || '').toLowerCase();
            const toSt = String(tr.toStock || '').toLowerCase();
            const fromNm = String(tr.fromSiteName || '').toLowerCase();
            const toNm = String(tr.toSiteName || '').toLowerCase();
            if (
              !sn.includes(q) &&
              !pn.includes(q) &&
              !desc.includes(q) &&
              !fromSt.includes(q) &&
              !toSt.includes(q) &&
              !fromNm.includes(q) &&
              !toNm.includes(q)
            ) {
              return false;
            }
          }
          return true;
        });

        const trRowsPerPage = 50;
        const trTotalPages = Math.max(1, Math.ceil(filteredTransfers.length / trRowsPerPage));
        const safeTrPage = Math.min(transfersPage, trTotalPages);
        const paginatedTransfers = filteredTransfers.slice((safeTrPage - 1) * trRowsPerPage, safeTrPage * trRowsPerPage);

        const activeItemBySerial = new Map();
        (snapshot?.items || []).forEach(it => {
          if (it.serialNumber) activeItemBySerial.set(it.serialNumber.toUpperCase(), it);
        });

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {/* Integrated Workspace Card with Top Navigation Tabs */}
            <div className="card" style={{ padding: 0, overflow: 'hidden', border: '1px solid #e2e8f0', borderRadius: '14px', background: '#ffffff', boxShadow: '0 2px 12px rgba(15, 23, 42, 0.04)' }}>
              <div
                style={{
                  padding: '0 24px',
                  background: '#ffffff',
                  borderBottom: '1px solid #e2e8f0',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '12px'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '24px', overflowX: 'auto' }}>
                  <button
                    type="button"
                    onClick={() => setViewMode('all_stocks')}
                    style={{
                      padding: '15px 4px',
                      background: 'transparent',
                      border: 'none',
                      borderBottom: '2.5px solid transparent',
                      color: '#64748b',
                      fontSize: '13.5px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    <Package size={16} />
                    <span>On-Hand Stock Directory</span>
                    <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#f1f5f9', color: '#475569' }}>
                      {(snapshot?.items?.length || 0).toLocaleString()}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('site_transfers');
                      if (transfersSubTab === 'activity_logs') setTransfersSubTab('site_to_site');
                    }}
                    style={{
                      padding: '15px 4px',
                      background: 'transparent',
                      border: 'none',
                      borderBottom: transfersSubTab !== 'activity_logs' ? '2.5px solid #6d28d9' : '2.5px solid transparent',
                      color: transfersSubTab !== 'activity_logs' ? '#6d28d9' : '#64748b',
                      fontSize: '13.5px',
                      fontWeight: transfersSubTab !== 'activity_logs' ? 800 : 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    <ArrowRightLeft size={16} />
                    <span>Site Transfers &amp; Movement Ledger</span>
                    <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 800, background: '#ede9fe', color: '#6d28d9' }}>
                      {siteToSiteList.length.toLocaleString()} Site-to-Site
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('site_transfers');
                      setTransfersSubTab('activity_logs');
                    }}
                    style={{
                      padding: '15px 4px',
                      background: 'transparent',
                      border: 'none',
                      borderBottom: transfersSubTab === 'activity_logs' ? '2.5px solid #0f172a' : '2.5px solid transparent',
                      color: transfersSubTab === 'activity_logs' ? '#0f172a' : '#64748b',
                      fontSize: '13.5px',
                      fontWeight: transfersSubTab === 'activity_logs' ? 800 : 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    <Clock size={15} />
                    <span>Upload &amp; Sync Audit Log</span>
                    {activityLogs.length > 0 && (
                      <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#f1f5f9', color: '#475569' }}>
                        {activityLogs.length}
                      </span>
                    )}
                  </button>
                </div>
              </div>

              {/* Top Summary Banner for Stock Transfers & Validation */}
              <div style={{ padding: '18px 24px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                <div style={{ padding: '14px 16px', background: '#ffffff', border: '1px solid #e2e8f0', borderLeft: '3px solid #6d28d9', borderRadius: '10px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#6d28d9', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Site-to-Site Transfer Records
                  </div>
                  <div style={{ fontSize: '22px', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>
                    {siteToSiteList.length.toLocaleString()}
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600, marginTop: '2px' }}>
                    {siteToSiteList.length > 0 && sortedTransfers[0]
                      ? `Latest: ${sortedTransfers[0].fromSiteCode} → ${sortedTransfers[0].toSiteCode} (${sortedTransfers[0].receivedDate})`
                      : 'Branch-to-branch stock movements'}
                  </div>
                </div>

                <div style={{ padding: '14px 16px', background: '#ffffff', border: '1px solid #e2e8f0', borderLeft: '3px solid #0284c7', borderRadius: '10px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Total Stock Movement Ledger
                  </div>
                  <div style={{ fontSize: '22px', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>
                    {allTransfersList.length.toLocaleString()}
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600, marginTop: '2px' }}>
                    {(snapshot?.transferStats?.dcToSiteCount ?? snapshot?.transferStats?.dcTransfersCount ?? snapshot?.dcToSiteTransfers?.length ?? 0).toLocaleString()} DC-to-Site • {siteToSiteList.length.toLocaleString()} Site-to-Site
                  </div>
                </div>

                <div style={{ padding: '14px 16px', background: '#ffffff', border: '1px solid #e2e8f0', borderLeft: '3px solid #16a34a', borderRadius: '10px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#15803d', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Active Relocated / Synced Units
                  </div>
                  <div style={{ fontSize: '22px', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>
                    {(snapshot?.items?.filter(i => i.siteToSiteCount > 0 || i.relocatedByTransfer || i.synthesizedFromTransfer).length || 0).toLocaleString()}
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600, marginTop: '2px' }}>
                    Reflected in active destination branch stock
                  </div>
                </div>

                <div style={{ padding: '14px 16px', background: '#ffffff', border: '1px solid #e2e8f0', borderLeft: '3px solid #d97706', borderRadius: '10px' }}>
                  <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#b45309', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Adjustments, Repair &amp; DC Returns
                  </div>
                  <div style={{ fontSize: '22px', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>
                    {adjustmentList.length.toLocaleString()}
                  </div>
                  <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600, marginTop: '2px' }}>
                    {(snapshot?.transferStats?.adjustmentsCount || 0).toLocaleString()} Repair/Adj • {(snapshot?.transferStats?.returnToDcCount || 0).toLocaleString()} Return to DC
                  </div>
                </div>
              </div>

              <div style={{ padding: '14px 24px', background: '#ffffff', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                <div style={{ display: 'inline-flex', background: '#e2e8f0', padding: '3px', borderRadius: '8px', gap: '2px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => { setTransfersSubTab('site_to_site'); setTransfersPage(1); }}
                    style={{
                      padding: '6px 14px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: transfersSubTab === 'site_to_site' ? 800 : 600,
                      background: transfersSubTab === 'site_to_site' ? '#6d28d9' : 'transparent',
                      color: transfersSubTab === 'site_to_site' ? '#ffffff' : '#334155',
                      cursor: 'pointer'
                    }}
                  >
                    Site-to-Site Transfers ({siteToSiteList.length.toLocaleString()})
                  </button>
                  <button
                    type="button"
                    onClick={() => { setTransfersSubTab('all_movements'); setTransfersPage(1); }}
                    style={{
                      padding: '6px 14px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: transfersSubTab === 'all_movements' ? 800 : 600,
                      background: transfersSubTab === 'all_movements' ? '#0284c7' : 'transparent',
                      color: transfersSubTab === 'all_movements' ? '#ffffff' : '#334155',
                      cursor: 'pointer'
                    }}
                  >
                    All Stock Movement History ({allTransfersList.length.toLocaleString()})
                  </button>
                  <button
                    type="button"
                    onClick={() => { setTransfersSubTab('adjustments'); setTransfersPage(1); }}
                    style={{
                      padding: '6px 14px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: transfersSubTab === 'adjustments' ? 800 : 600,
                      background: transfersSubTab === 'adjustments' ? '#d97706' : 'transparent',
                      color: transfersSubTab === 'adjustments' ? '#ffffff' : '#334155',
                      cursor: 'pointer'
                    }}
                  >
                    Inventory Adjustments &amp; DC Returns ({adjustmentList.length.toLocaleString()})
                  </button>
                  <button
                    type="button"
                    onClick={() => setTransfersSubTab('activity_logs')}
                    style={{
                      padding: '6px 14px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: transfersSubTab === 'activity_logs' ? 800 : 600,
                      background: transfersSubTab === 'activity_logs' ? '#0f172a' : 'transparent',
                      color: transfersSubTab === 'activity_logs' ? '#ffffff' : '#334155',
                      cursor: 'pointer'
                    }}
                  >
                    Upload &amp; Sync Activity Logs ({activityLogs.length})
                  </button>
                </div>

                {transfersSubTab !== 'activity_logs' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <div style={{ position: 'relative', minWidth: '240px' }}>
                      <Search size={15} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: '#6d28d9' }} />
                      <input
                        type="text"
                        className="form-input"
                        style={{ paddingLeft: '32px', height: '34px', fontSize: '12.5px', borderRadius: '7px', border: '1.5px solid #cbd5e1', fontWeight: 600 }}
                        placeholder="Search serial, part #, branch (e.g. BHS, POD)..."
                        value={transfersSearch}
                        onChange={(e) => { setTransfersSearch(e.target.value); setTransfersPage(1); }}
                      />
                    </div>

                    <select
                      className="form-select"
                      style={{ height: '34px', fontSize: '12px', padding: '4px 8px', borderRadius: '7px', border: '1.5px solid #cbd5e1', fontWeight: 600 }}
                      value={transfersFromFilter}
                      onChange={(e) => { setTransfersFromFilter(e.target.value); setTransfersPage(1); }}
                    >
                      <option value="ALL">From: All Sources</option>
                      {uniqueFromCodes.map(c => (
                        <option key={c} value={c}>From: {c}</option>
                      ))}
                    </select>

                    <select
                      className="form-select"
                      style={{ height: '34px', fontSize: '12px', padding: '4px 8px', borderRadius: '7px', border: '1.5px solid #cbd5e1', fontWeight: 600 }}
                      value={transfersToFilter}
                      onChange={(e) => { setTransfersToFilter(e.target.value); setTransfersPage(1); }}
                    >
                      <option value="ALL">To: All Destinations</option>
                      {uniqueToCodes.map(c => (
                        <option key={c} value={c}>To: {c}</option>
                      ))}
                    </select>

                    {(transfersSearch || transfersFromFilter !== 'ALL' || transfersToFilter !== 'ALL' || transfersTypeFilter !== 'ALL') && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        onClick={() => {
                          setTransfersSearch('');
                          setTransfersFromFilter('ALL');
                          setTransfersToFilter('ALL');
                          setTransfersTypeFilter('ALL');
                          setTransfersPage(1);
                        }}
                        style={{ height: '34px', fontSize: '12px', fontWeight: 700 }}
                      >
                        Reset
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Sub-Tab Content: Activity Logs vs Transfer Ledger Table */}
              {transfersSubTab === 'activity_logs' ? (
                <div style={{ padding: '20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <div>
                      <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>
                        File Upload, Validation &amp; Synchronization Audit Log
                      </h4>
                      <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                        Tracks who uploaded each file, when it was uploaded, validation results, and how many inventory &amp; transfer records were updated.
                      </div>
                    </div>
                  </div>

                  {activityLogs.length === 0 ? (
                    <div style={{ padding: '40px 20px', textAlign: 'center', color: '#64748b', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1' }}>
                      No upload activity logs recorded yet in this browser session. Upload a file in the 3-Slot Ingestion Center to log validation &amp; sync events.
                    </div>
                  ) : (
                    <div className="table-container" style={{ overflowX: 'auto' }}>
                      <table className="data-table" style={{ width: '100%', fontSize: '12.5px', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr style={{ background: '#0f172a', color: '#ffffff' }}>
                            <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800 }}>Timestamp</th>
                            <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800 }}>Uploaded By</th>
                            <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800 }}>Action / Event</th>
                            <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800 }}>File Name</th>
                            <th style={{ padding: '10px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800 }}>Records Affected &amp; Details</th>
                            <th style={{ padding: '10px 12px', textAlign: 'center', fontSize: '11px', fontWeight: 800 }}>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activityLogs.map((log) => (
                            <tr key={log.id} style={{ borderBottom: '1px solid #e2e8f0' }}>
                              <td style={{ padding: '10px 12px', whiteSpace: 'nowrap', fontFamily: 'var(--font-sans)', fontSize: '11.5px', color: '#334155', fontWeight: 600 }}>
                                {new Date(log.timestamp).toLocaleDateString()} {new Date(log.timestamp).toLocaleTimeString()}
                              </td>
                              <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                                <div style={{ fontWeight: 700, color: '#0f172a' }}>{log.uploadedBy}</div>
                                <div style={{ fontSize: '11px', color: '#64748b' }}>{log.userEmail} ({log.userRole})</div>
                              </td>
                              <td style={{ padding: '10px 12px', whiteSpace: 'nowrap', fontWeight: 700, color: '#1e293b' }}>
                                {log.actionType}
                              </td>
                              <td style={{ padding: '10px 12px', whiteSpace: 'nowrap', fontFamily: 'var(--font-sans)', fontSize: '12px', color: '#0284c7', fontWeight: 700 }}>
                                {log.fileName}
                              </td>
                              <td style={{ padding: '10px 12px', color: '#334155', lineHeight: 1.4 }}>
                                {log.summary}
                              </td>
                              <td style={{ padding: '10px 12px', textAlign: 'center', whiteSpace: 'nowrap' }}>
                                <span
                                  style={{
                                    padding: '3px 8px',
                                    borderRadius: '999px',
                                    fontSize: '10.5px',
                                    fontWeight: 800,
                                    background: log.status === 'ERROR' ? '#fee2e2' : log.status === 'WARNING' ? '#fef3c7' : '#dcfce7',
                                    color: log.status === 'ERROR' ? '#b91c1c' : log.status === 'WARNING' ? '#b45309' : '#15803d'
                                  }}
                                >
                                  {log.status}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div style={{ padding: '10px 20px', background: '#ffffff', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12px', color: '#475569' }}>
                    <div>
                      Showing <strong style={{ color: '#0f172a' }}>{filteredTransfers.length.toLocaleString()}</strong> transfer transactions
                      {transfersSubTab === 'site_to_site' && sortedTransfers[0] && (
                        <span style={{ marginLeft: '8px', color: '#6d28d9', fontWeight: 700 }}>
                          • Sorted newest first (Latest: {sortedTransfers[0].fromStock} → {sortedTransfers[0].toStock})
                        </span>
                      )}
                    </div>
                    {snapshot?.validationSummary?.stockTransfer?.warnings?.length > 0 && (
                      <div style={{ color: '#b45309', fontWeight: 700, fontSize: '11.5px' }}>
                        Validation Note: {snapshot.validationSummary.stockTransfer.warnings.join(' ')}
                      </div>
                    )}
                  </div>

                  <div className="table-container" style={{ overflowX: 'auto', maxHeight: '680px' }}>
                    {paginatedTransfers.length === 0 ? (
                      <div style={{ padding: '50px 20px', textAlign: 'center', color: '#64748b' }}>
                        <ArrowRightLeft size={36} color="#94a3b8" style={{ marginBottom: '8px' }} />
                        <h4 style={{ margin: '0 0 4px', color: '#0f172a', fontSize: '15px', fontWeight: 800 }}>No Matching Stock Transfer Records</h4>
                        <p style={{ margin: 0, fontSize: '12.5px' }}>Try clearing your search or selecting another transfer category tab.</p>
                      </div>
                    ) : (
                      <table className="data-table" style={{ width: '100%', fontSize: '12.5px', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr style={{ background: '#0f172a', color: '#ffffff', borderBottom: '2px solid #6d28d9' }}>
                            <th style={{ padding: '11px 12px', textAlign: 'center', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>#</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>Received Date</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>Transaction Type</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>From Stock (Origin)</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>To Stock (Destination)</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>Product Code &amp; Description</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>Serial Number</th>
                            <th style={{ padding: '11px 12px', textAlign: 'left', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>Current Stock Status</th>
                            <th style={{ padding: '11px 12px', textAlign: 'right', fontSize: '11px', fontWeight: 800, position: 'sticky', top: 0, background: '#0f172a', zIndex: 10 }}>Value</th>
                          </tr>
                        </thead>
                        <tbody>
                          {paginatedTransfers.map((tr, idx) => {
                            const rowNum = (safeTrPage - 1) * trRowsPerPage + idx + 1;
                            const activeUnit = activeItemBySerial.get(String(tr.serialNumber || '').toUpperCase());
                            const isSiteToSite = tr.isSiteToSite;

                            return (
                              <tr
                                key={tr.id || `${tr.serialNumber}-${idx}`}
                                style={{
                                  borderBottom: '1px solid #e2e8f0',
                                  background: isSiteToSite ? '#faf5ff' : idx % 2 === 1 ? '#f8fafc' : '#ffffff'
                                }}
                              >
                                <td style={{ padding: '10px 12px', textAlign: 'center', color: '#64748b', fontWeight: 700 }}>
                                  {rowNum}
                                </td>
                                <td style={{ padding: '10px 12px', whiteSpace: 'nowrap', fontFamily: 'var(--font-sans)', fontWeight: 700, color: '#0f172a' }}>
                                  {tr.receivedDate || '—'}
                                </td>
                                <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                                  <span
                                    style={{
                                      padding: '3px 8px',
                                      borderRadius: '6px',
                                      fontSize: '11px',
                                      fontWeight: 800,
                                      background: isSiteToSite ? '#ede9fe' : tr.isAdjustment ? '#fef3c7' : tr.isReturnToDc ? '#fee2e2' : '#e0f2fe',
                                      color: isSiteToSite ? '#5b21b6' : tr.isAdjustment ? '#b45309' : tr.isReturnToDc ? '#b91c1c' : '#0369a1',
                                      border: isSiteToSite ? '1px solid #c4b5fd' : '1px solid #cbd5e1'
                                    }}
                                  >
                                    {tr.transferType}
                                  </span>
                                </td>
                                <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                                  <div style={{ fontWeight: 800, color: '#334155' }}>{tr.fromSiteCode}</div>
                                  <div style={{ fontSize: '11px', color: '#64748b', fontFamily: 'var(--font-sans)' }}>{tr.fromStock}</div>
                                </td>
                                <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 800, color: isSiteToSite ? '#5b21b6' : '#0284c7' }}>
                                    <span>→ {tr.toSiteCode}</span>
                                  </div>
                                  <div style={{ fontSize: '11px', color: '#64748b', fontFamily: 'var(--font-sans)' }}>{tr.toStock}</div>
                                </td>
                                <td style={{ padding: '10px 12px' }}>
                                  <div style={{ fontWeight: 800, color: '#0284c7', fontFamily: 'var(--font-sans)', fontSize: '12px' }}>{tr.productCode}</div>
                                  <div style={{ fontSize: '12px', color: '#0f172a', fontWeight: 500 }}>{tr.productName}</div>
                                </td>
                                <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                    <span
                                      onClick={() => {
                                        const details = resolveSerialFullDetails(tr.serialNumber, {
                                          inventoryUnits: effectiveInventoryUnits,
                                          fixablyItems: snapshot?.items || [],
                                          fixablyTransfers: snapshot?.transfers || [],
                                          sites,
                                          parts
                                        });
                                        if (details) setInspectedSerialDetails(details);
                                      }}
                                      style={{
                                        fontFamily: 'var(--font-sans)',
                                        fontSize: '12px',
                                        fontWeight: 800,
                                        color: '#0f172a',
                                        background: '#f8fafc',
                                        border: '1px solid #cbd5e1',
                                        padding: '3px 8px',
                                        borderRadius: '5px',
                                        cursor: 'pointer'
                                      }}
                                      title="Click to inspect full Serial Details & Ownership Trail"
                                    >
                                      {tr.serialNumber}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => setInspectedMovementUnit({
                                        serialNumber: tr.serialNumber,
                                        serial_number: tr.serialNumber,
                                        partNumber: tr.productCode,
                                        part_number: tr.productCode,
                                        description: tr.productName,
                                        siteCode: activeUnit?.siteCode || tr.toSiteCode,
                                        siteName: activeUnit?.siteName || tr.toSiteName,
                                        currentOwner: activeUnit?.currentOwner || tr.currentOwner,
                                        movementHistory: activeUnit?.movementHistory || [tr.fromSiteCode, tr.toSiteCode]
                                      })}
                                      style={{
                                        border: '1px solid #c4b5fd',
                                        background: '#ede9fe',
                                        color: '#5b21b6',
                                        borderRadius: '4px',
                                        padding: '2px 6px',
                                        fontSize: '10.5px',
                                        fontWeight: 800,
                                        cursor: 'pointer'
                                      }}
                                      title="View Movement Timeline"
                                    >
                                      Timeline
                                    </button>
                                  </div>
                                </td>
                                <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                                  {activeUnit ? (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: '#15803d', fontWeight: 800, fontSize: '11.5px' }}>
                                        <CheckCircle2 size={12} color="#16a34a" />
                                        <span>In Stock at {activeUnit.siteCode}</span>
                                      </span>
                                      {activeUnit.movementTrail && (
                                        <span style={{ fontSize: '10.5px', color: '#6d28d9', fontWeight: 700 }}>
                                          Trail: {activeUnit.movementTrail}
                                        </span>
                                      )}
                                    </div>
                                  ) : (() => {
                                    const rowSn = String(tr.serialNumber || '').trim().toUpperCase();
                                    const kgbInfo = (tr.kgbOrderId || tr.kgbRepairNumber)
                                      ? { orderId: tr.kgbOrderId || '', gsxRepairNumber: tr.kgbRepairNumber || '', repairClosedDate: tr.kgbClosedDate || '' }
                                      : (rowSn ? kgbOrderLookup.get(rowSn) : null);
                                    if (kgbInfo?.orderId || kgbInfo?.gsxRepairNumber) {
                                      return (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: '#0369a1', fontWeight: 700, fontSize: '11.5px', fontFamily: 'var(--font-mono)' }}>
                                            {kgbInfo.orderId ? `Consumed · Order #${kgbInfo.orderId}` : `Consumed · ${kgbInfo.gsxRepairNumber}`}
                                          </span>
                                          {(kgbInfo.gsxRepairNumber && kgbInfo.orderId) && (
                                            <span style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>
                                              GSX: {kgbInfo.gsxRepairNumber}{kgbInfo.repairClosedDate ? ` (${kgbInfo.repairClosedDate})` : ''}
                                            </span>
                                          )}
                                        </div>
                                      );
                                    }
                                    return (
                                      <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>
                                        Historical / Consumed
                                      </span>
                                    );
                                  })()}
                                </td>
                                <td style={{ padding: '10px 12px', textAlign: 'right', fontFamily: 'var(--font-sans)', fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap' }}>
                                  ${Number(tr.transferValue || 0).toFixed(2)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>

                  {trTotalPages > 1 && (
                    <div style={{ padding: '12px 20px', background: '#f8fafc', borderTop: '1.5px solid #cbd5e1', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div style={{ fontSize: '12px', fontWeight: 600, color: '#334155' }}>
                        Page <strong>{safeTrPage}</strong> of <strong>{trTotalPages}</strong>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          disabled={safeTrPage <= 1}
                          onClick={() => setTransfersPage(p => Math.max(1, p - 1))}
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          disabled={safeTrPage >= trTotalPages}
                          onClick={() => setTransfersPage(p => Math.min(trTotalPages, p + 1))}
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* ========================================================================= */}
      {/* VIEW 2: "MULTI-SITE" BRANCH AGING & HEALTH DASHBOARD */}
      {/* ========================================================================= */}
      {viewMode === 'multi_site' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          
          {/* ========================================================================= */}
          {/* CROSS-SITE PART NUMBER AVAILABILITY SEARCH BAR & AUTOCOMPLETE */}
          {/* ========================================================================= */}
          <div
            className="card"
            style={{
              padding: '18px 22px',
              background: '#ffffff',
              border: '1.5px solid #cbd5e1',
              borderRadius: '12px',
              boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)',
              position: 'relative'
            }}
          >
            {/* Header with Title, Description, and Catalog Count Badge */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px', marginBottom: '14px' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Search size={18} color="#0284c7" />
                  <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a', letterSpacing: '-0.01em' }}>
                    Search Stock Availability by Part Number or Serial #
                  </h3>
                </div>
                <p style={{ margin: '3px 0 0', fontSize: '12.5px', color: '#64748b' }}>
                  Lookup any active Apple part number or search a serial number to view immediate branch location and on-hand quantities across all authorized service branch sites.
                </p>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span
                  style={{
                    fontSize: '11.5px',
                    fontWeight: 700,
                    padding: '4px 10px',
                    borderRadius: '20px',
                    background: '#f0f9ff',
                    color: '#0369a1',
                    border: '1px solid #bae6fd'
                  }}
                >
                  {activePartCatalog.length.toLocaleString()} Active Parts • {totalSerializedUnits.toLocaleString()} Serials
                </span>
              </div>
            </div>

            {/* Interactive Search Bar with Autocomplete Dropdown */}
            <div ref={partSearchContainerRef} style={{ position: 'relative' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  background: '#f8fafc',
                  border: isPartDropdownOpen ? '2px solid #0284c7' : '1.5px solid #cbd5e1',
                  borderRadius: '10px',
                  padding: '4px 12px',
                  transition: 'all 0.15s ease',
                  boxShadow: isPartDropdownOpen ? '0 0 0 3px rgba(2, 132, 199, 0.12)' : 'none'
                }}
              >
                <Search size={18} color={isPartDropdownOpen ? '#0284c7' : '#94a3b8'} style={{ flexShrink: 0, marginRight: '10px' }} />
                <input
                  type="text"
                  value={partSearchInput}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPartSearchInput(val);
                    setIsPartDropdownOpen(true);
                    setHighlightedPartIndex(-1);
                    if (!val.trim()) {
                      setSelectedSerialUnit(null);
                      setPartSearchQuery('');
                    }
                  }}
                  onFocus={() => setIsPartDropdownOpen(true)}
                  onKeyDown={(e) => {
                    const totalItems = matchingSerials.length + filteredPartCatalog.length;
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setHighlightedPartIndex(prev => Math.min(prev + 1, totalItems - 1));
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setHighlightedPartIndex(prev => Math.max(prev - 1, 0));
                    } else if (e.key === 'Enter') {
                      e.preventDefault();
                      if (highlightedPartIndex >= 0) {
                        if (highlightedPartIndex < matchingSerials.length) {
                          handleSelectSerial(matchingSerials[highlightedPartIndex]);
                          return;
                        } else {
                          const pIdx = highlightedPartIndex - matchingSerials.length;
                          if (filteredPartCatalog[pIdx]) {
                            const sel = filteredPartCatalog[pIdx];
                            setSelectedSerialUnit(null);
                            setPartSearchInput(sel.partNumber);
                            setPartSearchQuery(sel.partNumber);
                            setIsPartDropdownOpen(false);
                            return;
                          }
                        }
                      }

                      // If not explicitly highlighted, check if the query looks like a part number or matches catalog
                      const rawQuery = String(partSearchInput || '').trim();
                      const isPartNumberFormat = /^[0-9]{3}-/i.test(rawQuery) || filteredPartCatalog.some(p =>
                        p.partNumber.toUpperCase() === rawQuery.toUpperCase() ||
                        p.partNumber.replace(/[^A-Z0-9]/g, '') === rawQuery.toUpperCase().replace(/[^A-Z0-9]/g, '')
                      );

                      if (isPartNumberFormat && filteredPartCatalog.length > 0) {
                        const exactPn = filteredPartCatalog.find(p => p.partNumber.toUpperCase() === rawQuery.toUpperCase()) || filteredPartCatalog[0];
                        setSelectedSerialUnit(null);
                        setPartSearchInput(exactPn.partNumber);
                        setPartSearchQuery(exactPn.partNumber);
                        setIsPartDropdownOpen(false);
                        return;
                      }

                      // Check exact serial match
                      const exactSerial = matchingSerials.find(u =>
                        String(u.serialNumber || '').trim().toUpperCase() === rawQuery.toUpperCase()
                      );
                      if (exactSerial) {
                        handleSelectSerial(exactSerial);
                        return;
                      }

                      if (filteredPartCatalog.length > 0) {
                        const sel = filteredPartCatalog[0];
                        setSelectedSerialUnit(null);
                        setPartSearchInput(sel.partNumber);
                        setPartSearchQuery(sel.partNumber);
                        setIsPartDropdownOpen(false);
                        return;
                      }

                      if (matchingSerials.length > 0 && !isPartNumberFormat) {
                        handleSelectSerial(matchingSerials[0]);
                        return;
                      }

                      if (rawQuery) {
                        setSelectedSerialUnit(null);
                        setPartSearchQuery(rawQuery);
                        setIsPartDropdownOpen(false);
                      }
                    } else if (e.key === 'Escape') {
                      setIsPartDropdownOpen(false);
                    }
                  }}
                  placeholder="Type or scan Serial # (e.g. G9QHQ...), Part Number (e.g. 661-44797), or description..."
                  style={{
                    flex: 1,
                    border: 'none',
                    outline: 'none',
                    background: 'transparent',
                    fontSize: '13.5px',
                    fontWeight: 600,
                    color: '#0f172a',
                    padding: '8px 0'
                  }}
                />
                {partSearchInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedSerialUnit(null);
                      setHighlightedSerial(null);
                      setPartSearchInput('');
                      setPartSearchQuery('');
                      setIsPartDropdownOpen(false);
                      setHighlightedPartIndex(-1);
                    }}
                    style={{
                      background: '#e2e8f0',
                      border: 'none',
                      borderRadius: '50%',
                      width: '22px',
                      height: '22px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      color: '#475569',
                      marginLeft: '8px'
                    }}
                    title="Clear search"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {/* Autocomplete Dropdown List */}
              {isPartDropdownOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    left: 0,
                    right: 0,
                    zIndex: 1000,
                    background: '#ffffff',
                    border: '1.5px solid #cbd5e1',
                    borderRadius: '10px',
                    boxShadow: '0 12px 30px -4px rgba(15, 23, 42, 0.18), 0 0 0 1px rgba(226, 232, 240, 0.8)',
                    maxHeight: '360px',
                    overflowY: 'auto'
                  }}
                  className="custom-scrollbar"
                >
                  {/* SECTION A: Matching Serial Numbers */}
                  {matchingSerials.length > 0 && (
                    <div>
                      <div style={{ padding: '8px 14px', background: '#f0fdf4', borderBottom: '1px solid #bbf7d0', fontSize: '11px', fontWeight: 800, color: '#15803d', textTransform: 'uppercase', letterSpacing: '0.04em', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <Barcode size={13} color="#15803d" />
                          Matching Serial Numbers ({matchingSerials.length})
                        </span>
                        <span style={{ fontSize: '10px', color: '#166534', fontWeight: 700 }}>Direct Branch Location</span>
                      </div>
                      {matchingSerials.map((unit, idx) => {
                        const isHighlighted = idx === highlightedPartIndex;
                        const isSelected = selectedSerialUnit?.serialNumber === unit.serialNumber;

                        return (
                          <div
                            key={`sn-${unit.serialNumber}-${unit.siteCode}-${idx}`}
                            onClick={() => handleSelectSerial(unit)}
                            onMouseEnter={() => setHighlightedPartIndex(idx)}
                            style={{
                              padding: '10px 14px',
                              borderBottom: '1px solid #f1f5f9',
                              cursor: 'pointer',
                              background: isSelected ? '#f0f9ff' : (isHighlighted ? '#f0fdf4' : '#ffffff'),
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '12px',
                              transition: 'background 0.1s ease'
                            }}
                          >
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{ fontWeight: 800, fontSize: '13.5px', color: '#0f172a', fontFamily: 'var(--font-sans)' }}>
                                  {unit.serialNumber}
                                </span>
                                <span style={{ fontSize: '10.5px', fontWeight: 800, padding: '1px 6px', borderRadius: '4px', background: unit.badgeBg || '#fee2e2', color: unit.badgeColor || '#dc2626' }}>
                                  {unit.agingDays}d {unit.statusLabel || ''}
                                </span>
                                <span style={{ fontSize: '10px', fontWeight: 700, padding: '1px 5px', borderRadius: '4px', background: '#f1f5f9', color: '#475569' }}>
                                  {unit.stockType || 'Stock'}
                                </span>
                                {isSelected && (
                                  <span style={{ fontSize: '10px', fontWeight: 800, background: '#16a34a', color: '#ffffff', padding: '1px 6px', borderRadius: '4px' }}>
                                    Selected Serial
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: '12px', color: '#475569', marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                <strong style={{ color: '#0284c7' }}>{unit.partNumber}</strong> — {unit.description || 'Apple Service Component'}
                              </div>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, textAlign: 'right' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
                                <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a' }}>
                                  {unit.siteName || `Branch ${unit.siteCode}`}
                                </span>
                                <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#64748b' }}>
                                  Branch Location
                                </span>
                              </div>
                              <span style={{ fontSize: '11.5px', fontWeight: 800, padding: '4px 9px', borderRadius: '6px', background: '#0f172a', color: '#ffffff', letterSpacing: '0.02em' }}>
                                {unit.siteCode}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* SECTION B: Matching Part Number Catalog */}
                  {filteredPartCatalog.length > 0 && (
                    <div>
                      <div style={{ padding: '8px 14px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em', display: 'flex', justifyContent: 'space-between' }}>
                        <span>Active Part Number Catalog</span>
                        <span>{filteredPartCatalog.length} Matching Results</span>
                      </div>
                      {filteredPartCatalog.map((item, idx) => {
                        const globalIdx = matchingSerials.length + idx;
                        const isHighlighted = globalIdx === highlightedPartIndex;
                        const isSelected = !selectedSerialUnit && partSearchQuery.toUpperCase() === item.partNumber.toUpperCase();

                        return (
                          <div
                            key={item.partNumber}
                            onClick={() => {
                              setSelectedSerialUnit(null);
                              setSelectedSiteCode('');
                              setPartSearchInput(item.partNumber);
                              setPartSearchQuery(item.partNumber);
                              setIsPartDropdownOpen(false);
                            }}
                            onMouseEnter={() => setHighlightedPartIndex(globalIdx)}
                            style={{
                              padding: '10px 14px',
                              borderBottom: '1px solid #f1f5f9',
                              cursor: 'pointer',
                              background: isSelected ? '#f0f9ff' : (isHighlighted ? '#f8fafc' : '#ffffff'),
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '12px',
                              transition: 'background 0.1s ease'
                            }}
                          >
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ fontWeight: 800, fontSize: '13.5px', color: '#0284c7', fontFamily: 'var(--font-sans)' }}>
                                  {item.partNumber}
                                </span>
                                {isSelected && (
                                  <span style={{ fontSize: '10px', fontWeight: 800, background: '#0284c7', color: '#ffffff', padding: '1px 6px', borderRadius: '4px' }}>
                                    Active Query
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: '12px', color: '#475569', marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {item.description || 'Apple Service Component'}
                              </div>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexShrink: 0 }}>
                              <div style={{ textAlign: 'right' }}>
                                <div style={{ fontSize: '15px', fontWeight: 800, color: item.totalUnits > 0 ? '#047857' : '#b91c1c', fontVariantNumeric: 'tabular-nums', lineHeight: 1.1 }}>
                                  {item.totalUnits}
                                  <span style={{ fontSize: '11px', fontWeight: 600, color: '#64748b', marginLeft: '4px' }}>
                                    {item.totalUnits === 1 ? 'unit' : 'units'}
                                  </span>
                                </div>
                                <div style={{ fontSize: '11px', fontWeight: 600, color: '#64748b', marginTop: '2px' }}>
                                  {item.siteCount} {item.siteCount === 1 ? 'branch site' : 'branch sites'}
                                </div>
                              </div>
                              <ChevronRight size={15} color="#94a3b8" />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Empty State */}
                  {matchingSerials.length === 0 && filteredPartCatalog.length === 0 && (
                    <div style={{ padding: '24px 16px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
                      No active part numbers or serials matching <code style={{ color: '#0f172a', fontWeight: 700 }}>"{partSearchInput}"</code>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* RESULTS PANEL: When a part number or serial is searched */}
            {partStockBySite && (
              <div
                style={{
                  marginTop: '18px',
                  padding: '20px',
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px'
                }}
              >
                {/* Dedicated Serial Located Card */}
                {partStockBySite.locatedSerial && (
                  <div
                    style={{
                      marginBottom: '18px',
                      padding: '16px 20px',
                      background: '#ffffff',
                      border: '1px solid #cbd5e1',
                      borderLeft: '4px solid #16a34a',
                      borderRadius: '10px',
                      boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)'
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '14px', flex: '1 1 320px' }}>
                        <div style={{ width: '42px', height: '42px', borderRadius: '10px', background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#15803d', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                          <Barcode size={22} />
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '11px', fontWeight: 800, color: '#15803d', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                              Serial Number Located
                            </span>
                            <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '4px', background: partStockBySite.locatedSerial.badgeBg || '#fee2e2', color: partStockBySite.locatedSerial.badgeColor || '#dc2626' }}>
                              {partStockBySite.locatedSerial.agingDays}d {partStockBySite.locatedSerial.statusLabel || ''}
                            </span>
                            <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '4px', background: '#f1f5f9', color: '#334155', border: '1px solid #e2e8f0' }}>
                              {partStockBySite.locatedSerial.stockType || 'Stock'}
                            </span>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '18px', fontWeight: 800, color: '#0f172a', fontFamily: 'var(--font-sans)', letterSpacing: '-0.01em' }}>
                              {partStockBySite.locatedSerial.serialNumber}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopy(partStockBySite.locatedSerial.serialNumber, 'Serial')}
                              style={{ border: '1px solid #e2e8f0', background: '#f8fafc', borderRadius: '5px', cursor: 'pointer', color: '#475569', padding: '3px 6px', display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', fontWeight: 600 }}
                              title="Copy serial"
                            >
                              <Copy size={12} />
                              <span>Copy</span>
                            </button>
                          </div>

                          <div style={{ fontSize: '13px', color: '#334155', marginTop: '4px' }}>
                            <strong style={{ color: '#0f172a', fontFamily: 'var(--font-sans)' }}>{partStockBySite.locatedSerial.partNumber}</strong>
                            <span style={{ color: '#94a3b8', margin: '0 6px' }}>•</span>
                            <span>{partStockBySite.locatedSerial.description || partStockBySite.partDescription || 'Apple Genuine Component'}</span>
                          </div>

                          <div style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '5px 10px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '6px' }}>
                            <MapPin size={14} color="#0284c7" />
                            <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 600 }}>On-hand at:</span>
                            <span style={{ fontSize: '11px', fontWeight: 800, padding: '1px 6px', borderRadius: '4px', background: '#0f172a', color: '#ffffff' }}>
                              {partStockBySite.locatedSerial.siteCode}
                            </span>
                            <strong style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>
                              {partStockBySite.locatedSerial.siteName || `Branch ${partStockBySite.locatedSerial.siteCode}`}
                            </strong>
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => handleJumpToSerialSite(partStockBySite.locatedSerial)}
                          style={{
                            padding: '9px 14px',
                            background: '#0f172a',
                            color: '#ffffff',
                            border: 'none',
                            borderRadius: '7px',
                            fontSize: '12.5px',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px'
                          }}
                        >
                          <Building2 size={14} />
                          <span>Jump to {partStockBySite.locatedSerial.siteCode} Stock &amp; Highlight</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            const sd = resolveSerialFullDetails(partStockBySite.locatedSerial.serialNumber, {
                              inventoryUnits: snapshot?.items || [],
                              shipments: [],
                              repairUsageRecords: [],
                              sites,
                              parts,
                              fixablyItems: snapshot?.items || [],
                              fixablyTransfers: snapshot?.transfers || []
                            });
                            if (sd) setInspectedSerialDetails(sd);
                          }}
                          style={{
                            padding: '9px 14px',
                            background: '#ffffff',
                            color: '#0f172a',
                            border: '1px solid #cbd5e1',
                            borderRadius: '7px',
                            fontSize: '12.5px',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px'
                          }}
                        >
                          <Zap size={14} color="#0284c7" />
                          <span>Serial Details</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Result Summary Bar: Part Identity, Availability Status & Network Totals */}
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '16px',
                    marginBottom: '18px',
                    padding: '16px 20px',
                    background: '#ffffff',
                    border: '1px solid #e2e8f0',
                    borderRadius: '10px',
                    boxShadow: '0 1px 3px rgba(15, 23, 42, 0.03)'
                  }}
                >
                  {/* Part Details & Status */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flex: '1 1 300px', minWidth: 0 }}>
                    <div
                      style={{
                        width: '46px',
                        height: '46px',
                        borderRadius: '10px',
                        background: '#f1f5f9',
                        border: '1px solid #e2e8f0',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0
                      }}
                    >
                      <Package size={22} color="#0f172a" />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <span
                          style={{
                            fontSize: '20px',
                            fontWeight: 800,
                            color: '#0f172a',
                            fontFamily: 'var(--font-sans)',
                            letterSpacing: '-0.02em',
                            lineHeight: 1.1
                          }}
                        >
                          {partStockBySite.searchedPartNumber}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopy(partStockBySite.searchedPartNumber, 'Part Number')}
                          style={{
                            border: '1px solid #e2e8f0',
                            background: '#f8fafc',
                            borderRadius: '5px',
                            cursor: 'pointer',
                            color: '#64748b',
                            padding: '3px 6px',
                            display: 'inline-flex',
                            alignItems: 'center'
                          }}
                          title="Copy part number"
                        >
                          <Copy size={12} />
                        </button>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            fontSize: '11.5px',
                            fontWeight: 700,
                            padding: '3px 10px',
                            borderRadius: '6px',
                            background: partStockBySite.totalNetworkUnits > 0 ? '#f0fdf4' : '#fef2f2',
                            color: partStockBySite.totalNetworkUnits > 0 ? '#15803d' : '#b91c1c',
                            border: partStockBySite.totalNetworkUnits > 0 ? '1px solid #bbf7d0' : '1px solid #fecaca'
                          }}
                        >
                          {partStockBySite.totalNetworkUnits > 0 ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                          <span>{partStockBySite.totalNetworkUnits > 0 ? 'In Stock' : 'Out of Stock'}</span>
                        </span>
                      </div>
                      <div style={{ fontSize: '14px', fontWeight: 500, color: '#334155', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <span>{partStockBySite.partDescription || 'Apple Genuine Service Part'}</span>
                        {(() => {
                          const catalogMatch = (parts || []).find(
                            p => String(p?.part_number || '').trim().toUpperCase() === String(partStockBySite.searchedPartNumber || '').trim().toUpperCase()
                          );
                          const usdPrice = Number(catalogMatch?.stocking_price) > 0
                            ? Number(catalogMatch.stocking_price)
                            : resolveItemStockingPrice({ part_number: partStockBySite.searchedPartNumber, description: partStockBySite.partDescription }, parts);
                          const phpPrice = usdPrice * DECLARED_VALUE_EXCHANGE_RATE;
                          return (
                            <>
                              {usdPrice > 0 && (
                                <span
                                  style={{
                                    background: '#f0fdfa',
                                    color: '#0f766e',
                                    border: '1px solid #99f6e4',
                                    fontSize: '11.5px',
                                    fontWeight: 700,
                                    padding: '2px 8px',
                                    borderRadius: '6px'
                                  }}
                                >
                                  PHP {phpPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} · ${usdPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => setInspectedCatalogPart(catalogMatch || {
                                  part_number: partStockBySite.searchedPartNumber,
                                  description: partStockBySite.partDescription || 'Apple Genuine Service Part',
                                  stocking_price: usdPrice
                                })}
                                style={{
                                  border: '1px solid #cbd5e1',
                                  background: '#ffffff',
                                  color: '#0369a1',
                                  borderRadius: '6px',
                                  padding: '2px 9px',
                                  fontSize: '11.5px',
                                  fontWeight: 700,
                                  cursor: 'pointer'
                                }}
                              >
                                Part Details
                              </button>
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  </div>

                  {/* Key Metrics + Clear Action */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '18px', padding: '6px 16px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                          Total On-Hand
                        </div>
                        <div style={{ fontSize: '20px', fontWeight: 800, color: partStockBySite.totalNetworkUnits > 0 ? '#047857' : '#b91c1c', lineHeight: 1.15, fontVariantNumeric: 'tabular-nums', marginTop: '2px' }}>
                          {partStockBySite.totalNetworkUnits.toLocaleString()}
                        </div>
                      </div>
                      <div style={{ width: '1px', height: '28px', background: '#cbd5e1' }} />
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                          Branch {partStockBySite.sitesCount === 1 ? 'Site' : 'Sites'}
                        </div>
                        <div style={{ fontSize: '20px', fontWeight: 800, color: '#0f172a', lineHeight: 1.15, fontVariantNumeric: 'tabular-nums', marginTop: '2px' }}>
                          {partStockBySite.sitesCount}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSerialUnit(null);
                        setHighlightedSerial(null);
                        setPartSearchInput('');
                        setPartSearchQuery('');
                        setIsPartDropdownOpen(false);
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '8px 14px',
                        background: '#ffffff',
                        border: '1px solid #cbd5e1',
                        borderRadius: '7px',
                        fontSize: '12.5px',
                        fontWeight: 700,
                        color: '#475569',
                        cursor: 'pointer'
                      }}
                    >
                      <X size={14} />
                      <span>Clear</span>
                    </button>
                  </div>
                </div>

                {/* Branch Stock Availability Listing */}
                {partStockBySite.sitesWithStock.length === 0 ? (
                  <div style={{ padding: '32px 20px', textAlign: 'center', background: '#ffffff', borderRadius: '10px', border: '1px dashed #cbd5e1' }}>
                    <AlertTriangle size={32} color="#d97706" style={{ margin: '0 auto 10px', opacity: 0.85 }} />
                    <div style={{ fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>
                      No Available Stock for Part #{partStockBySite.searchedPartNumber}
                    </div>
                    <div style={{ fontSize: '13px', color: '#64748b', marginTop: '4px', maxWidth: '520px', marginLeft: 'auto', marginRight: 'auto' }}>
                      Currently 0 on-hand units across all 26 authorized service locations. You may create a parts requisition or check alternative part numbers.
                    </div>
                  </div>
                ) : (
                  (() => {
                    const mmSites = partStockBySite.sitesWithStock.filter(s => s.region === 'metro_manila');
                    const provSites = partStockBySite.sitesWithStock.filter(s => s.region !== 'metro_manila');
                    const mmUnits = mmSites.reduce((sum, s) => sum + s.totalUnits, 0);
                    const provUnits = provSites.reduce((sum, s) => sum + s.totalUnits, 0);
                    const displayedSearchSites =
                      partSearchRegionFilter === 'metro_manila'
                        ? mmSites
                        : partSearchRegionFilter === 'provincial'
                          ? provSites
                          : partStockBySite.sitesWithStock;

                    return (
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '12px', padding: '0 2px' }}>
                          <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                            Branch Availability Breakdown — Sorted by Highest Stock
                          </span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            {mmSites.length > 0 && provSites.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setPartSearchRegionFilter('all')}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  fontSize: '11.5px',
                                  fontWeight: 700,
                                  padding: '4px 11px',
                                  borderRadius: '999px',
                                  cursor: 'pointer',
                                  background: partSearchRegionFilter === 'all' ? '#0f172a' : '#ffffff',
                                  color: partSearchRegionFilter === 'all' ? '#ffffff' : '#475569',
                                  border: partSearchRegionFilter === 'all' ? '1px solid #0f172a' : '1px solid #cbd5e1',
                                  boxShadow: partSearchRegionFilter === 'all' ? '0 2px 6px rgba(15, 23, 42, 0.18)' : 'none',
                                  transition: 'all 0.15s ease'
                                }}
                                title="Show all sites"
                              >
                                <span>All: <strong>{partStockBySite.sitesWithStock.length}</strong></span>
                              </button>
                            )}
                            {mmSites.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setPartSearchRegionFilter(prev => (prev === 'metro_manila' ? 'all' : 'metro_manila'))}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  fontSize: '11.5px',
                                  fontWeight: 700,
                                  padding: '4px 11px',
                                  borderRadius: '999px',
                                  cursor: 'pointer',
                                  background: partSearchRegionFilter === 'metro_manila' ? '#0284c7' : '#eff6ff',
                                  color: partSearchRegionFilter === 'metro_manila' ? '#ffffff' : '#0369a1',
                                  border: partSearchRegionFilter === 'metro_manila' ? '1px solid #0284c7' : '1px solid #bae6fd',
                                  boxShadow: partSearchRegionFilter === 'metro_manila' ? '0 2px 6px rgba(2, 132, 199, 0.28)' : 'none',
                                  transition: 'all 0.15s ease'
                                }}
                                title={partSearchRegionFilter === 'metro_manila' ? 'Click to show all sites' : 'Filter to Metro Manila sites only'}
                              >
                                <Building2 size={12} color={partSearchRegionFilter === 'metro_manila' ? '#ffffff' : '#0284c7'} />
                                <span>Metro Manila: <strong>{mmSites.length}</strong> ({mmUnits} {mmUnits === 1 ? 'unit' : 'units'})</span>
                              </button>
                            )}
                            {provSites.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setPartSearchRegionFilter(prev => (prev === 'provincial' ? 'all' : 'provincial'))}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  fontSize: '11.5px',
                                  fontWeight: 700,
                                  padding: '4px 11px',
                                  borderRadius: '999px',
                                  cursor: 'pointer',
                                  background: partSearchRegionFilter === 'provincial' ? '#d97706' : '#fffbeb',
                                  color: partSearchRegionFilter === 'provincial' ? '#ffffff' : '#b45309',
                                  border: partSearchRegionFilter === 'provincial' ? '1px solid #d97706' : '1px solid #fde68a',
                                  boxShadow: partSearchRegionFilter === 'provincial' ? '0 2px 6px rgba(217, 119, 6, 0.28)' : 'none',
                                  transition: 'all 0.15s ease'
                                }}
                                title={partSearchRegionFilter === 'provincial' ? 'Click to show all sites' : 'Filter to Provincial sites only'}
                              >
                                <MapPin size={12} color={partSearchRegionFilter === 'provincial' ? '#ffffff' : '#d97706'} />
                                <span>Provincial: <strong>{provSites.length}</strong> ({provUnits} {provUnits === 1 ? 'unit' : 'units'})</span>
                              </button>
                            )}
                          </div>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: '14px' }}>
                          {displayedSearchSites.map(site => {
                            const isCurrentSelected = Boolean(selectedSiteCode && selectedSiteCode.toUpperCase() === site.cleanCode.toUpperCase());
                            const isMetroManila = site.region === 'metro_manila';
                            const regionAccent = isMetroManila ? '#0284c7' : '#d97706';

                            return (
                              <div
                                key={site.siteCode}
                                style={{
                                  background: '#ffffff',
                                  border: isCurrentSelected ? `2px solid ${regionAccent}` : '1px solid #cbd5e1',
                                  borderTop: `3px solid ${regionAccent}`,
                                  borderRadius: '10px',
                                  padding: '14px 16px',
                                  boxShadow: isCurrentSelected
                                    ? `0 4px 14px ${isMetroManila ? 'rgba(2, 132, 199, 0.16)' : 'rgba(217, 119, 6, 0.16)'}`
                                    : '0 1px 2px rgba(15, 23, 42, 0.04)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  justifyContent: 'space-between',
                                  gap: '12px',
                                  transition: 'all 0.15s ease'
                                }}
                              >
                                {/* Top Row: Site Code + Distinct Region Badge (Left) & Simple Stock Quantity (Right) */}
                                <div>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '9px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      <span
                                        style={{
                                          background: '#0f172a',
                                          color: '#ffffff',
                                          padding: '2px 7px',
                                          borderRadius: '4px',
                                          fontSize: '11px',
                                          fontWeight: 800,
                                          letterSpacing: '0.03em'
                                        }}
                                      >
                                        {site.siteCode}
                                      </span>
                                      <span
                                        style={{
                                          display: 'inline-flex',
                                          alignItems: 'center',
                                          gap: '4px',
                                          fontSize: '11px',
                                          fontWeight: 800,
                                          padding: '2px 8px',
                                          borderRadius: '999px',
                                          background: isMetroManila ? '#eff6ff' : '#fffbeb',
                                          color: isMetroManila ? '#0369a1' : '#b45309',
                                          border: isMetroManila ? '1px solid #bae6fd' : '1px solid #fde68a',
                                          letterSpacing: '0.01em'
                                        }}
                                      >
                                        {isMetroManila ? <Building2 size={11} color="#0284c7" /> : <MapPin size={11} color="#d97706" />}
                                        <span>{isMetroManila ? 'Metro Manila' : 'Provincial'}</span>
                                      </span>
                                    </div>

                                    <div
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'baseline',
                                        gap: '4px',
                                        flexShrink: 0
                                      }}
                                    >
                                      <span
                                        style={{
                                          fontSize: '20px',
                                          fontWeight: 800,
                                          color: '#047857',
                                          lineHeight: 1,
                                          fontVariantNumeric: 'tabular-nums'
                                        }}
                                      >
                                        {site.totalUnits}
                                      </span>
                                      <span
                                        style={{
                                          fontSize: '11.5px',
                                          fontWeight: 700,
                                          color: '#475569'
                                        }}
                                      >
                                        {site.totalUnits === 1 ? 'unit' : 'units'}
                                      </span>
                                    </div>
                                  </div>

                                  {/* Highlighted Site Name with Region-Coded Accent */}
                                  <div
                                    style={{
                                      borderLeft: `3px solid ${regionAccent}`,
                                      paddingLeft: '9px'
                                    }}
                                  >
                                    <div
                                      style={{
                                        fontSize: '14.5px',
                                        fontWeight: 800,
                                        color: '#0f172a',
                                        lineHeight: 1.3,
                                        letterSpacing: '-0.01em',
                                        wordBreak: 'break-word'
                                      }}
                                    >
                                      {site.siteName}
                                    </div>
                                  </div>
                                </div>

                            {/* Middle Section: Structured Stock Breakdown */}
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: site.agingBrackets.dead > 0 ? 'repeat(3, 1fr)' : 'repeat(2, 1fr)',
                                gap: '8px',
                                padding: '9px 12px',
                                background: '#f8fafc',
                                border: '1px solid #e2e8f0',
                                borderRadius: '8px'
                              }}
                            >
                              <div>
                                <div style={{ fontSize: '10.5px', fontWeight: 600, color: '#64748b' }}>DC Stock</div>
                                <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#0f172a', fontVariantNumeric: 'tabular-nums', marginTop: '1px' }}>
                                  {site.dcStockUnits}
                                </div>
                              </div>
                              <div style={{ borderLeft: '1px solid #e2e8f0', paddingLeft: '10px' }}>
                                <div style={{ fontSize: '10.5px', fontWeight: 600, color: '#64748b' }}>MSPI-Owned</div>
                                <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#0f172a', fontVariantNumeric: 'tabular-nums', marginTop: '1px' }}>
                                  {site.mspiOwnedUnits}
                                </div>
                              </div>
                              {site.agingBrackets.dead > 0 && (
                                <div style={{ borderLeft: '1px solid #e2e8f0', paddingLeft: '10px' }}>
                                  <div style={{ fontSize: '10.5px', fontWeight: 600, color: '#b91c1c' }}>Dead Stock</div>
                                  <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#dc2626', fontVariantNumeric: 'tabular-nums', marginTop: '1px' }}>
                                    {site.agingBrackets.dead}
                                  </div>
                                </div>
                              )}
                            </div>

                            {/* Bottom Action Button */}
                            <button
                              type="button"
                              onClick={() => handleSelectSiteFromSearch(site)}
                              style={{
                                width: '100%',
                                padding: '9px 12px',
                                borderRadius: '8px',
                                border: isCurrentSelected ? `1.5px solid ${regionAccent}` : '1px solid #cbd5e1',
                                background: isCurrentSelected ? regionAccent : '#ffffff',
                                color: isCurrentSelected ? '#ffffff' : '#0f172a',
                                fontSize: '12.5px',
                                fontWeight: 700,
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                gap: '6px',
                                transition: 'all 0.15s ease'
                              }}
                            >
                              {isMetroManila
                                ? <Building2 size={14} color={isCurrentSelected ? '#ffffff' : '#0284c7'} />
                                : <MapPin size={14} color={isCurrentSelected ? '#ffffff' : '#d97706'} />}
                              <span>{isCurrentSelected ? 'Currently Viewing This Branch' : `View ${site.siteCode} Stock`}</span>
                              {!isCurrentSelected && <ChevronRight size={14} color="#64748b" />}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                    );
                  })()
                )}
              </div>
            )}
          </div>

          {/* Site Navigation Card: Region tabs & Branch Selector Chips */}
          <div className="card" style={{ padding: '18px 22px', background: '#ffffff', border: '1.5px solid #cbd5e1', borderRadius: '12px', boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)' }}>
            
            {/* Region Tabs (Metro Manila vs Provincial) */}
            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
              <button
                type="button"
                onClick={() => {
                  setSelectedRegion('metro_manila');
                  if (selectedSiteCode && metroManilaSitesList.length > 0 && !metroManilaSitesList.some(s => s.siteCode.replace(/^(ASP|APP)\s+/, '').toUpperCase() === selectedSiteCode.toUpperCase())) {
                    setSelectedSiteCode('');
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: '220px',
                  padding: '11px 18px',
                  borderRadius: '8px',
                  border: 'none',
                  cursor: 'pointer',
                  background: selectedRegion === 'metro_manila' ? 'linear-gradient(135deg, #0284c7 0%, #0369a1 100%)' : '#f8fafc',
                  color: selectedRegion === 'metro_manila' ? '#ffffff' : '#1e293b',
                  boxShadow: selectedRegion === 'metro_manila' ? '0 4px 10px rgba(2, 132, 199, 0.25)' : 'none',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  transition: 'all 0.15s ease'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Building2 size={18} color={selectedRegion === 'metro_manila' ? '#ffffff' : '#0284c7'} />
                  <div style={{ textAlign: 'left' }}>
                    <div style={{ fontWeight: 800, fontSize: '13.5px' }}>Metro Manila Sites</div>
                    <div style={{ fontSize: '11.5px', opacity: 0.9 }}>{metroManilaSitesList.length} Authorized Service Points</div>
                  </div>
                </div>
                <span style={{ background: selectedRegion === 'metro_manila' ? 'rgba(255, 255, 255, 0.25)' : '#e2e8f0', color: selectedRegion === 'metro_manila' ? '#ffffff' : '#0f172a', padding: '3px 10px', borderRadius: '999px', fontSize: '11.5px', fontWeight: 800 }}>
                  {metroManilaSitesList.reduce((acc, s) => acc + s.totalUnits, 0).toLocaleString()} units
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSelectedRegion('provincial');
                  if (selectedSiteCode && provincialSitesList.length > 0 && !provincialSitesList.some(s => s.siteCode.replace(/^(ASP|APP)\s+/, '').toUpperCase() === selectedSiteCode.toUpperCase())) {
                    setSelectedSiteCode('');
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: '220px',
                  padding: '11px 18px',
                  borderRadius: '8px',
                  border: 'none',
                  cursor: 'pointer',
                  background: selectedRegion === 'provincial' ? 'linear-gradient(135deg, #d97706 0%, #b45309 100%)' : '#f8fafc',
                  color: selectedRegion === 'provincial' ? '#ffffff' : '#1e293b',
                  boxShadow: selectedRegion === 'provincial' ? '0 4px 10px rgba(217, 119, 6, 0.25)' : 'none',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  transition: 'all 0.15s ease'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <MapPin size={18} color={selectedRegion === 'provincial' ? '#ffffff' : '#d97706'} />
                  <div style={{ textAlign: 'left' }}>
                    <div style={{ fontWeight: 800, fontSize: '13.5px' }}>Provincial Sites</div>
                    <div style={{ fontSize: '11.5px', opacity: 0.9 }}>{provincialSitesList.length} Regional Service Points</div>
                  </div>
                </div>
                <span style={{ background: selectedRegion === 'provincial' ? 'rgba(255, 255, 255, 0.25)' : '#e2e8f0', color: selectedRegion === 'provincial' ? '#ffffff' : '#0f172a', padding: '3px 10px', borderRadius: '999px', fontSize: '11.5px', fontWeight: 800 }}>
                  {provincialSitesList.reduce((acc, s) => acc + s.totalUnits, 0).toLocaleString()} units
                </span>
              </button>
            </div>

            {/* Individual Branch Selector Chips with Crisp Contrast */}
            <div style={{ paddingTop: '10px', borderTop: '1px solid #e2e8f0' }}>
              <div style={{ fontSize: '11.5px', fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '8px' }}>
                {(!isSuperadmin && isPmgUser) ? 'Select Site to View Available Inventory:' : 'Select Site to View Health & Inventory Aging:'}
              </div>
              
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {(selectedRegion === 'provincial' ? provincialSitesList : metroManilaSitesList).map(site => {
                  const cleanCode = site.siteCode.replace(/^(ASP|APP)\s+/, '');
                  const isSelected = Boolean(selectedSiteCode && selectedSiteCode.toUpperCase() === cleanCode.toUpperCase());
                  const isSiteAssignedToUser = isSiteMatchingUser(site);
                  const showSiteHealthMetrics = isSuperadmin || isSiteAssignedToUser;
                  const deadCount = showSiteHealthMetrics ? (site.metrics?.dcStock?.dead + site.metrics?.mspiOwned?.dead || 0) : 0;
                  const invCount = showSiteHealthMetrics ? (site.investigationCount || site.metrics?.segmentedLists?.investigation?.length || 0) : 0;

                  return (
                    <button
                      key={site.siteCode}
                      type="button"
                      onClick={() => {
                        setSelectedSiteCode(cleanCode);
                        setTimeout(() => {
                          const el = document.getElementById('branch-stock-section');
                          if (el) {
                            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          }
                        }, 50);
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '7px 12px',
                        borderRadius: '6px',
                        border: isSelected
                          ? (selectedRegion === 'provincial' ? '2px solid #d97706' : '2px solid #0284c7')
                          : '1.5px solid #cbd5e1',
                        background: isSelected
                          ? (selectedRegion === 'provincial' ? '#fffbeb' : '#f0f9ff')
                          : '#ffffff',
                        color: isSelected
                          ? (selectedRegion === 'provincial' ? '#92400e' : '#0369a1')
                          : '#0f172a',
                        cursor: 'pointer',
                        fontWeight: isSelected ? 800 : 600,
                        fontSize: '12.5px',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      <span>{site.siteCode}</span>
                      <span
                        style={{
                          background: site.totalUnits > 0 ? (isSelected ? '#0284c7' : '#e2e8f0') : '#fee2e2',
                          color: site.totalUnits > 0 ? (isSelected ? '#ffffff' : '#0f172a') : '#dc2626',
                          borderRadius: '999px',
                          padding: '1px 6px',
                          fontSize: '11px',
                          fontWeight: 700
                        }}
                      >
                        {site.totalUnits}
                      </span>
                      {deadCount > 0 && (
                        <span
                          style={{
                            background: '#fee2e2',
                            color: '#dc2626',
                            border: '1px solid #fecdd3',
                            borderRadius: '999px',
                            padding: '1px 5px',
                            fontSize: '10px',
                            fontWeight: 800
                          }}
                          title={`${deadCount} dead stock units requiring pull-out`}
                        >
                          {deadCount} dead
                        </span>
                      )}
                      {invCount > 0 && (
                        <span
                          style={{
                            background: '#fff1f2',
                            color: '#be123c',
                            border: '1px solid #fecdd3',
                            borderRadius: '999px',
                            padding: '1px 5px',
                            fontSize: '10px',
                            fontWeight: 800
                          }}
                          title={`${invCount} serials flagged in closed repairs`}
                        >
                          {invCount}
                        </span>
                      )}
                      {(() => {
                        const cleanSiteKey = String(site.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
                        const siteAnomCount = serialAnomalySummary.bySite[cleanSiteKey]?.count || 0;
                        if (siteAnomCount <= 0 || (!isSuperadmin && !isSiteMatchingUser(site))) return null;
                        return (
                          <span
                            style={{
                              background: '#dc2626',
                              color: '#ffffff',
                              borderRadius: '999px',
                              padding: '1px 6px',
                              fontSize: '10px',
                              fontWeight: 800,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px'
                            }}
                            title={`${siteAnomCount} unusual serial${siteAnomCount === 1 ? '' : 's'} detected at ${site.siteCode}`}
                          >
                            <AlertTriangle size={9} />
                            {siteAnomCount}
                          </span>
                        );
                      })()}
                    </button>
                  );
                })}
              </div>
            </div>

          </div>

          {/* No Branch Site Selected Placeholder */}
          {!currentSiteData && (
            <div
              className="card"
              style={{
                padding: '36px 20px',
                textAlign: 'center',
                background: '#ffffff',
                border: '1.5px dashed #cbd5e1',
                borderRadius: '12px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px'
              }}
            >
              <div style={{ width: '44px', height: '44px', borderRadius: '10px', background: '#f0f9ff', color: '#0284c7', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Building2 size={24} />
              </div>
              <div style={{ fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>
                No Branch Site Selected
              </div>
              <p style={{ margin: 0, fontSize: '12.5px', color: '#64748b', maxWidth: '480px' }}>
                Select an authorized branch site above or click <strong>View Stock →</strong> on any search result to inspect branch inventory aging, health metrics, and active on-hand units.
              </p>
            </div>
          )}

          {/* Selected Site Detail Banner */}
          {currentSiteData && (
            <div id="branch-stock-section" className="card" style={{ padding: '18px 22px', background: '#ffffff', border: '1.5px solid #cbd5e1', borderRadius: '12px', boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '16px' }}>
                
                <div style={{ flex: 1, minWidth: '280px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                    <Building2 size={22} color="#0284c7" />
                    <h3 style={{ margin: 0, fontSize: '19px', fontWeight: 800, color: '#0f172a' }}>
                      {currentSiteData.siteName}
                    </h3>
                    <span className="badge badge-primary" style={{ fontSize: '11.5px', fontWeight: 800 }}>
                      {currentSiteData.siteCode}
                    </span>
                    {currentSiteData.shipTo && (
                      <span className="badge" style={{ fontSize: '11.5px', background: '#e0e7ff', color: '#3730a3', fontWeight: 700, border: '1px solid #c7d2fe' }}>
                        Ship-To: {currentSiteData.shipTo}
                      </span>
                    )}
                    {currentSiteData.investigationCount > 0 && (isSuperadmin || isCurrentSiteAssignedToUser) && (
                      <span className="badge" style={{ fontSize: '11.5px', background: '#fff1f2', color: '#be123c', border: '1.5px solid #fecdd3', fontWeight: 800 }}>
                        {currentSiteData.investigationCount} Closed Repair Matches
                      </span>
                    )}
                    {(() => {
                      const cleanKey = String(currentSiteData.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
                      const siteAnomCount = serialAnomalySummary.bySite[cleanKey]?.count || 0;
                      if (siteAnomCount <= 0 || (!isSuperadmin && !isCurrentSiteAssignedToUser)) return null;
                      return (
                        <button
                          type="button"
                          onClick={() => setSegmentedTab('serial_anomalies')}
                          style={{
                            fontSize: '11.5px',
                            background: '#fef2f2',
                            color: '#b91c1c',
                            border: '1.5px solid #fca5a5',
                            borderRadius: '999px',
                            padding: '2px 10px',
                            fontWeight: 800,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px'
                          }}
                          title="Click to inspect unusual serial numbers flagged at this branch"
                        >
                          <ShieldAlert size={12} color="#dc2626" />
                          <span>{siteAnomCount} Unusual Serial{siteAnomCount === 1 ? '' : 's'}</span>
                        </button>
                      );
                    })()}
                    {isPmgUser && (
                      canViewCurrentSiteSerials ? (
                        <span className="badge" style={{ fontSize: '11.5px', background: '#ecfdf5', color: '#065f46', border: '1.5px solid #a7f3d0', fontWeight: 800, display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                          <CheckCircle2 size={12} color="#059669" /> Assigned Branch: Full Serial Access
                        </span>
                      ) : (
                        <span className="badge" style={{ fontSize: '11.5px', background: '#fef3c7', color: '#92400e', border: '1.5px solid #fde68a', fontWeight: 800, display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                          <Lock size={12} color="#d97706" /> Other Branch: Serials Masked
                        </span>
                      )
                    )}
                  </div>

                  <div style={{ fontSize: '12.5px', color: '#475569', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <MapPin size={14} color="#64748b" />
                    <span>{currentSiteData.address || 'Standard Authorized Service Facility'}</span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid #e2e8f0', fontSize: '12.5px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#0f172a' }}>
                      <span style={{ color: '#64748b', fontWeight: 600 }}>Branch Supervisor:</span>
                      <strong>{currentSiteData.supervisor}</strong>
                    </div>

                    {currentSiteData.phone && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <Phone size={13} color="#0284c7" />
                        <a href={`tel:${currentSiteData.phone}`} style={{ color: '#0284c7', textDecoration: 'none', fontWeight: 700 }}>
                          {currentSiteData.phone}
                        </a>
                      </div>
                    )}

                    {currentSiteData.email && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <Mail size={13} color="#0284c7" />
                        <a href={`mailto:${currentSiteData.email}`} style={{ color: '#0284c7', textDecoration: 'none', fontWeight: 700 }}>
                          {currentSiteData.email}
                        </a>
                      </div>
                    )}
                  </div>
                </div>

                {/* Quick Action Exports: Dead Stock & Investigation exports restricted to Superadmin or assigned site staff */}
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  {(isSuperadmin || isCurrentSiteAssignedToUser) && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          const deadItems = currentSiteData.metrics.segmentedLists.deadStock;
                          if (deadItems.length === 0) {
                            showToast?.(`No dead stock found for ${currentSiteData.siteCode}.`, 'info');
                            return;
                          }
                          exportDeadStockToCsv(itemsForBranchExport, currentSiteData.siteCode);
                          showToast?.(`Exported ${deadItems.length} dead stock items for ${currentSiteData.siteCode}`, 'success');
                        }}
                        style={{
                          fontSize: '12px',
                          padding: '8px 12px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          fontWeight: 700,
                          color: '#dc2626',
                          border: '1.5px solid #f87171',
                          background: '#fff1f2',
                          borderRadius: '6px',
                          cursor: 'pointer'
                        }}
                        title="Export Dead Stock CSV for RMA logistics"
                      >
                        <Download size={13} color="#dc2626" />
                        <span>Dead Stock CSV</span>
                      </button>

                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          exportDeadStockToExcel(itemsForBranchExport, currentSiteData.siteCode);
                          showToast?.(`Exported Dead Stock Excel workbook for ${currentSiteData.siteCode}`, 'success');
                        }}
                        style={{
                          fontSize: '12px',
                          padding: '8px 12px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          fontWeight: 700,
                          color: '#ea580c',
                          border: '1.5px solid #fb923c',
                          background: '#fff7ed',
                          borderRadius: '6px',
                          cursor: 'pointer'
                        }}
                        title="Export Dead Stock Excel (.xlsx)"
                      >
                        <FileSpreadsheet size={13} color="#ea580c" />
                        <span>Dead Stock Excel</span>
                      </button>

                      {currentSiteData.investigationCount > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            exportInvestigationToExcel(itemsForBranchExport, currentSiteData.siteCode);
                            showToast?.(`Exported ${currentSiteData.investigationCount} flagged items to Excel for ${currentSiteData.siteCode}`, 'success');
                          }}
                          style={{
                            fontSize: '12px',
                            padding: '8px 12px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            fontWeight: 700,
                            color: '#be123c',
                            border: '1.5px solid #fecdd3',
                            background: '#ffe4e6',
                            borderRadius: '6px',
                            cursor: 'pointer'
                          }}
                          title="Export items flagged in closed repairs to Excel"
                        >
                          <ShieldAlert size={13} color="#be123c" />
                          <span>Investigation XLSX</span>
                        </button>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      exportSiteToExcel(currentSiteData, itemsForBranchExport);
                      showToast?.(`Exported complete multi-tab inventory workbook for ${currentSiteData.siteCode}`, 'success');
                    }}
                    style={{
                      fontSize: '12px',
                      padding: '8px 12px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontWeight: 700,
                      color: '#0284c7',
                      border: '1.5px solid #0284c7',
                      background: '#f0f9ff',
                      borderRadius: '6px',
                      cursor: 'pointer'
                    }}
                    title="Export complete site inventory workbook with aging breakdown"
                  >
                    <FileSpreadsheet size={13} color="#0284c7" />
                    <span>Site XLSX</span>
                  </button>

                  {isSuperadmin && typeof clearSiteParts === 'function' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        if (window.confirm(`Are you sure you want to clear old site parts for ${currentSiteData.siteCode}?`)) {
                          clearSiteParts({ siteId: currentSiteData.siteId, siteCode: currentSiteData.siteCode });
                          showToast?.(`Cleared parts for ${currentSiteData.siteCode}`, 'info');
                        }
                      }}
                      style={{
                        fontSize: '11.5px',
                        padding: '8px 10px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontWeight: 700,
                        color: '#64748b',
                        border: '1px solid #cbd5e1',
                        background: '#f8fafc',
                        borderRadius: '6px',
                        cursor: 'pointer'
                      }}
                      title="Clear old parts prior to fresh intake"
                    >
                      <Trash2 size={13} color="#94a3b8" />
                      <span>Clear Site</span>
                    </button>
                  )}

                  {isSuperadmin && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setSelectedSiteCode('');
                        showToast?.('Closed branch view', 'info');
                      }}
                      style={{
                        fontSize: '11.5px',
                        padding: '8px 10px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontWeight: 700,
                        color: '#475569',
                        border: '1px solid #cbd5e1',
                        background: '#f1f5f9',
                        borderRadius: '6px',
                        cursor: 'pointer'
                      }}
                      title="Deselect site and return to all-sites view"
                    >
                      <X size={13} color="#64748b" />
                      <span>Close View</span>
                    </button>
                  )}
                </div>

              </div>
            </div>
          )}

          {/* SITE KPI HEALTH SUMMARY TABLE: Visible ONLY for Superadmin OR User's Assigned Branch */}
          {currentSiteData?.metrics && (
            (isSuperadmin || isCurrentSiteAssignedToUser) ? (
              <div className="card" style={{ padding: 0, overflow: 'hidden', border: '1.5px solid #cbd5e1', borderRadius: '12px', background: '#ffffff', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.05)' }}>
                <div style={{ padding: '14px 20px', background: '#f8fafc', borderBottom: '1.5px solid #cbd5e1', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Boxes size={18} color="#0284c7" />
                    <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>
                      Inventory Aging &amp; Health Summary ({currentSiteData.siteCode})
                    </h4>
                  </div>
                  <div style={{ fontSize: '12px', color: '#475569', fontWeight: 600 }}>
                    Parity Model matching <code style={{ fontWeight: 700, color: '#0284c7' }}>SIte Stocks (Fixably).xlsx</code>
                  </div>
                </div>

                <div className="table-container" style={{ overflowX: 'auto' }}>
                  <table className="data-table" style={{ width: '100%', fontSize: '13px', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ borderBottom: '2px solid #0284c7' }}>
                        <th style={{ minWidth: '180px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>Stock Classification</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#fca5a5', padding: '12px 10px', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>Dead Stock (≥ 180d)</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#fdba74', padding: '12px 10px', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>Non-Moving (90–179d)</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#fde047', padding: '12px 10px', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>Slow-Moving (60–89d)</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#86efac', padding: '12px 10px', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>In Stock (&lt; 60d)</th>
                        <th style={{ textAlign: 'center', fontWeight: 900, background: '#0f172a', color: '#ffffff', padding: '12px 10px', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>Total Units</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#fca5a5', padding: '12px 10px', fontSize: '11px', fontWeight: 800, whiteSpace: 'nowrap' }}>Dead %</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#fdba74', padding: '12px 10px', fontSize: '11px', fontWeight: 800, whiteSpace: 'nowrap' }}>Non-Moving %</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#fde047', padding: '12px 10px', fontSize: '11px', fontWeight: 800, whiteSpace: 'nowrap' }}>Slow %</th>
                        <th style={{ textAlign: 'center', background: '#0f172a', color: '#86efac', padding: '12px 10px', fontSize: '11px', fontWeight: 800, whiteSpace: 'nowrap' }}>In Stock %</th>
                      </tr>
                    </thead>
                    <tbody>
                      {/* DC Stock Row */}
                      <tr style={{ background: '#ffffff', borderBottom: '1px solid #e2e8f0' }}>
                        <td style={{ fontWeight: 800, color: '#6d28d9', padding: '12px 14px' }}>
                          <span style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: '#8b5cf6', marginRight: '6px' }} />
                          DC Stock
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 800, color: '#dc2626', background: '#fff1f2', padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.dead}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#ea580c', padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.nonMoving}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#d97706', padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.slow}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#16a34a', padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.inStock}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 900, background: '#f8fafc', color: '#0f172a', padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.units}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 800, color: '#dc2626', background: '#fff1f2', padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.deadPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#ea580c', fontWeight: 600, padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.nonMovingPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#d97706', fontWeight: 600, padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.slowPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#16a34a', fontWeight: 700, padding: '12px 10px' }}>
                          {currentSiteData.metrics.dcStock.inStockPercent}
                        </td>
                      </tr>

                      {/* MSPI-Owned / C/I REP Row */}
                      <tr style={{ background: '#f8fafc', borderBottom: '1.5px solid #cbd5e1' }}>
                        <td style={{ fontWeight: 800, color: '#0369a1', padding: '12px 14px' }}>
                          <span style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: '#0284c7', marginRight: '6px' }} />
                          MSPI-Owned / C/I REP
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 800, color: '#dc2626', background: '#fff1f2', padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.dead}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#ea580c', padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.nonMoving}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#d97706', padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.slow}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: '#16a34a', padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.inStock}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 900, background: '#f1f5f9', color: '#0f172a', padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.units}
                        </td>
                        <td style={{ textAlign: 'center', fontWeight: 800, color: '#dc2626', background: '#fff1f2', padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.deadPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#ea580c', fontWeight: 600, padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.nonMovingPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#d97706', fontWeight: 600, padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.slowPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#16a34a', fontWeight: 700, padding: '12px 10px' }}>
                          {currentSiteData.metrics.mspiOwned.inStockPercent}
                        </td>
                      </tr>

                      {/* COMBINED TOTAL Row */}
                      <tr style={{ background: '#f1f5f9', fontWeight: 900, borderTop: '2px solid #94a3b8' }}>
                        <td style={{ color: '#0f172a', padding: '12px 14px' }}>COMBINED TOTAL</td>
                        <td style={{ textAlign: 'center', color: '#dc2626', background: '#ffe4e6', padding: '12px 10px', fontWeight: 900 }}>
                          {currentSiteData.metrics.total.dead}
                        </td>
                        <td style={{ textAlign: 'center', color: '#ea580c', padding: '12px 10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.total.nonMoving}
                        </td>
                        <td style={{ textAlign: 'center', color: '#d97706', padding: '12px 10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.total.slow}
                        </td>
                        <td style={{ textAlign: 'center', color: '#16a34a', padding: '12px 10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.total.inStock}
                        </td>
                        <td style={{ textAlign: 'center', fontSize: '14px', color: '#0f172a', background: '#e2e8f0', padding: '12px 10px', fontWeight: 900 }}>
                          {currentSiteData.metrics.total.units}
                        </td>
                        <td style={{ textAlign: 'center', color: '#dc2626', background: '#ffe4e6', padding: '12px 10px', fontWeight: 900 }}>
                          {currentSiteData.metrics.total.deadPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#ea580c', padding: '12px 10px', fontWeight: 700 }}>
                          {currentSiteData.metrics.total.nonMovingPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#d97706', padding: '12px 10px', fontWeight: 700 }}>
                          {currentSiteData.metrics.total.slowPercent}
                        </td>
                        <td style={{ textAlign: 'center', color: '#16a34a', padding: '12px 10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.total.inStockPercent}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div
                className="card"
                style={{
                  padding: '16px 20px',
                  background: '#f8fafc',
                  border: '1.5px solid #cbd5e1',
                  borderRadius: '12px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '14px',
                  boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)'
                }}
              >
                <div style={{ width: '38px', height: '38px', borderRadius: '8px', background: '#e0f2fe', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Lock size={18} color="#0284c7" />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a' }}>
                    Cross-Branch Inventory Query: {currentSiteData.siteCode} ({currentSiteData.siteName || 'Service Branch'})
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                    Part availability and stock quantities are visible below for requisitions and stock queries. Aging health and dead stock metrics are restricted to the designated branch staff and Superadmin.
                  </div>
                </div>
                <span className="badge" style={{ fontSize: '11px', background: '#f1f5f9', color: '#334155', border: '1px solid #cbd5e1', fontWeight: 700 }}>
                  Stock Only Mode
                </span>
              </div>
            )
          )}

          {/* SEGMENTED LISTS & SUB-TABS */}
          {currentSiteData?.metrics && (
            <div className="card" style={{ padding: 0, overflow: 'hidden', border: '1.5px solid #cbd5e1', borderRadius: '12px', background: '#ffffff', boxShadow: '0 4px 16px rgba(15, 23, 42, 0.05)' }}>
              
              {/* Segmented Sub-Tab Header with Branch Filter */}
              <div style={{ padding: '10px 16px', background: '#f8fafc', borderBottom: '1.5px solid #cbd5e1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', flex: 1, minWidth: '280px' }}>
                  {/* Aging & Investigation Sub-Tabs strictly for Superadmin or Assigned Site */}
                  {(isSuperadmin || isCurrentSiteAssignedToUser) && (
                    <>
                      {/* Tab 1: Dead Stock */}
                      <button
                        type="button"
                        onClick={() => setSegmentedTab('dead_stock')}
                        style={{
                          padding: '8px 14px',
                          borderRadius: '6px',
                          border: 'none',
                          fontSize: '12px',
                          fontWeight: segmentedTab === 'dead_stock' ? 800 : 600,
                          background: segmentedTab === 'dead_stock' ? '#fff1f2' : 'transparent',
                          color: segmentedTab === 'dead_stock' ? '#dc2626' : '#64748b',
                          borderBottom: segmentedTab === 'dead_stock' ? '2px solid #dc2626' : '2px solid transparent',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px'
                        }}
                      >
                        <AlertTriangle size={13} color={segmentedTab === 'dead_stock' ? '#dc2626' : '#94a3b8'} />
                        <span>Dead Stock (≥ 180d)</span>
                        <span style={{ background: '#fecdd3', color: '#be123c', padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.segmentedLists.deadStock.length}
                        </span>
                      </button>

                      {/* Tab 2: Non-Moving */}
                      <button
                        type="button"
                        onClick={() => setSegmentedTab('non_moving')}
                        style={{
                          padding: '8px 14px',
                          borderRadius: '6px',
                          border: 'none',
                          fontSize: '12px',
                          fontWeight: segmentedTab === 'non_moving' ? 800 : 600,
                          background: segmentedTab === 'non_moving' ? '#fff7ed' : 'transparent',
                          color: segmentedTab === 'non_moving' ? '#ea580c' : '#64748b',
                          borderBottom: segmentedTab === 'non_moving' ? '2px solid #ea580c' : '2px solid transparent',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px'
                        }}
                      >
                        <Clock size={13} color={segmentedTab === 'non_moving' ? '#ea580c' : '#94a3b8'} />
                        <span>Non-Moving (90–179d)</span>
                        <span style={{ background: '#fed7aa', color: '#c2410c', padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.segmentedLists.nonMoving.length}
                        </span>
                      </button>

                      {/* Tab 3: Slow-Moving */}
                      <button
                        type="button"
                        onClick={() => setSegmentedTab('slow_moving')}
                        style={{
                          padding: '8px 14px',
                          borderRadius: '6px',
                          border: 'none',
                          fontSize: '12px',
                          fontWeight: segmentedTab === 'slow_moving' ? 800 : 600,
                          background: segmentedTab === 'slow_moving' ? '#fffbeb' : 'transparent',
                          color: segmentedTab === 'slow_moving' ? '#d97706' : '#64748b',
                          borderBottom: segmentedTab === 'slow_moving' ? '2px solid #d97706' : '2px solid transparent',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px'
                        }}
                      >
                        <TrendingDown size={13} color={segmentedTab === 'slow_moving' ? '#d97706' : '#94a3b8'} />
                        <span>Slow-Moving (60–89d)</span>
                        <span style={{ background: '#fde68a', color: '#b45309', padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.segmentedLists.slowMoving.length}
                        </span>
                      </button>

                      {/* Tab 4: Active Stock */}
                      <button
                        type="button"
                        onClick={() => setSegmentedTab('active_stock')}
                        style={{
                          padding: '8px 14px',
                          borderRadius: '6px',
                          border: 'none',
                          fontSize: '12px',
                          fontWeight: segmentedTab === 'active_stock' ? 800 : 600,
                          background: segmentedTab === 'active_stock' ? '#f0fdf4' : 'transparent',
                          color: segmentedTab === 'active_stock' ? '#16a34a' : '#64748b',
                          borderBottom: segmentedTab === 'active_stock' ? '2px solid #16a34a' : '2px solid transparent',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px'
                        }}
                      >
                        <CheckCircle2 size={13} color={segmentedTab === 'active_stock' ? '#16a34a' : '#94a3b8'} />
                        <span>Active Stock (&lt; 60d)</span>
                        <span style={{ background: '#bbf7d0', color: '#15803d', padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 800 }}>
                          {currentSiteData.metrics.segmentedLists.activeStock.length}
                        </span>
                      </button>

                      {/* Tab 5: Dispatch / For Investigation */}
                      <button
                        type="button"
                        onClick={() => setSegmentedTab('investigation')}
                        style={{
                          padding: '8px 14px',
                          borderRadius: '6px',
                          border: 'none',
                          fontSize: '12px',
                          fontWeight: segmentedTab === 'investigation' ? 800 : 600,
                          background: segmentedTab === 'investigation' ? '#fff1f2' : 'transparent',
                          color: segmentedTab === 'investigation' ? '#be123c' : '#64748b',
                          borderBottom: segmentedTab === 'investigation' ? '2px solid #be123c' : '2px solid transparent',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px'
                        }}
                      >
                        <ShieldAlert size={13} color={segmentedTab === 'investigation' ? '#be123c' : '#94a3b8'} />
                        <span>Investigation / Cross-Used Serials</span>
                        <span
                          style={{
                            background: currentSiteData.metrics.segmentedLists.investigation.length > 0 ? '#fecdd3' : '#e2e8f0',
                            color: currentSiteData.metrics.segmentedLists.investigation.length > 0 ? '#be123c' : '#475569',
                            padding: '1px 6px',
                            borderRadius: '999px',
                            fontSize: '10px',
                            fontWeight: 800
                          }}
                        >
                          {currentSiteData.metrics.segmentedLists.investigation.length}
                        </span>
                      </button>

                      {/* Tab 5b: Serial Discrepancies */}
                      {(() => {
                        const cleanKey = String(currentSiteData.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
                        const siteAnomCount = serialAnomalySummary.bySite[cleanKey]?.count || 0;
                        return (
                          <button
                            type="button"
                            onClick={() => setSegmentedTab('serial_anomalies')}
                            style={{
                              padding: '8px 14px',
                              borderRadius: '6px',
                              border: 'none',
                              fontSize: '12px',
                              fontWeight: segmentedTab === 'serial_anomalies' ? 800 : 600,
                              background: segmentedTab === 'serial_anomalies' ? '#fef2f2' : 'transparent',
                              color: segmentedTab === 'serial_anomalies' ? '#b91c1c' : '#64748b',
                              borderBottom: segmentedTab === 'serial_anomalies' ? '2px solid #dc2626' : '2px solid transparent',
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px'
                            }}
                          >
                            <AlertTriangle size={13} color={segmentedTab === 'serial_anomalies' || siteAnomCount > 0 ? '#dc2626' : '#94a3b8'} />
                            <span>Unusual Serials</span>
                            <span
                              style={{
                                background: siteAnomCount > 0 ? '#dc2626' : '#e2e8f0',
                                color: siteAnomCount > 0 ? '#ffffff' : '#475569',
                                padding: '1px 6px',
                                borderRadius: '999px',
                                fontSize: '10px',
                                fontWeight: 800
                              }}
                            >
                              {siteAnomCount}
                            </span>
                          </button>
                        );
                      })()}
                    </>
                  )}

                  {/* Tab 6: Part Aggregations */}
                  <button
                    type="button"
                    onClick={() => setSegmentedTab('part_aggregations')}
                    style={{
                      padding: '8px 14px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: segmentedTab === 'part_aggregations' ? 800 : 600,
                      background: segmentedTab === 'part_aggregations' ? '#eff6ff' : 'transparent',
                      color: segmentedTab === 'part_aggregations' ? '#0284c7' : '#64748b',
                      borderBottom: segmentedTab === 'part_aggregations' ? '2px solid #0284c7' : '2px solid transparent',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}
                  >
                    <Boxes size={13} color={segmentedTab === 'part_aggregations' ? '#0284c7' : '#94a3b8'} />
                    <span>Part Aggregations (On-Hand Summary)</span>
                    <span style={{ background: '#bae6fd', color: '#0369a1', padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 800 }}>
                      {currentSiteData.metrics.partAggregations.length} parts
                    </span>
                  </button>

                  {/* Tab 7: All Site Stock */}
                  <button
                    type="button"
                    onClick={() => setSegmentedTab('all_stock')}
                    style={{
                      padding: '8px 14px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '12px',
                      fontWeight: segmentedTab === 'all_stock' ? 800 : 600,
                      background: segmentedTab === 'all_stock' ? '#f1f5f9' : 'transparent',
                      color: segmentedTab === 'all_stock' ? '#0f172a' : '#64748b',
                      borderBottom: segmentedTab === 'all_stock' ? '2px solid #0f172a' : '2px solid transparent',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}
                  >
                    <Layers size={13} color={segmentedTab === 'all_stock' ? '#0f172a' : '#94a3b8'} />
                    <span>All Site Stock</span>
                    <span style={{ background: '#e2e8f0', color: '#0f172a', padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 800 }}>
                      {currentSiteData.items.length} units
                    </span>
                  </button>
                </div>

                {/* Quick Branch Stock Search / Filter Input */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    background: '#ffffff',
                    border: '1.5px solid #cbd5e1',
                    borderRadius: '8px',
                    padding: '4px 10px',
                    minWidth: '220px',
                    maxWidth: '340px',
                    boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)'
                  }}
                >
                  <Search size={14} color="#0284c7" style={{ marginRight: '6px', flexShrink: 0 }} />
                  <input
                    type="text"
                    value={branchFilterQuery}
                    onChange={(e) => setBranchFilterQuery(e.target.value)}
                    placeholder="Filter branch parts or serials..."
                    style={{
                      border: 'none',
                      background: 'transparent',
                      outline: 'none',
                      fontSize: '12px',
                      width: '100%',
                      color: '#0f172a',
                      fontWeight: 600
                    }}
                  />
                  {branchFilterQuery && (
                    <button
                      type="button"
                      onClick={() => setBranchFilterQuery('')}
                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px', display: 'flex', alignItems: 'center' }}
                      title="Clear filter"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>

              {/* Tab Content Display */}
              <div className="table-container" style={{ overflowX: 'auto', maxHeight: '680px' }}>
                
                {/* 5.1 Part Aggregations View */}
                {segmentedTab === 'part_aggregations' ? (
                  <table className="data-table" style={{ width: '100%', fontSize: '13px', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ borderBottom: '2px solid #0284c7' }}>
                        <th style={{ minWidth: '160px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Part Number</th>
                        <th style={{ minWidth: '240px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Part Description</th>
                        <th style={{ textAlign: 'center', width: '150px', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Total Serials</th>
                        <th style={{ textAlign: 'center', width: '110px', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>DC Stock</th>
                        <th style={{ minWidth: '110px', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>MSPI-Owned</th>
                        <th style={{ minWidth: '220px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>
                          {(isSuperadmin || isCurrentSiteAssignedToUser) ? 'Aging Breakdown' : 'Stock Availability'}
                        </th>
                        <th style={{ textAlign: 'center', width: '120px', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedPartAggregations.map((partRow, pIdx) => {
                        const hasMatchingSerialInBranchFilter = branchFilterQuery && (partRow.serials || []).some(s => String(s).toLowerCase().includes(branchFilterQuery.toLowerCase().trim()));
                        const isExpanded = expandedPartPn === partRow.partNumber || Boolean(hasMatchingSerialInBranchFilter);
                        const isEven = pIdx % 2 === 1;

                        return (
                          <React.Fragment key={partRow.partNumber}>
                            <tr
                              style={{
                                borderBottom: isExpanded ? 'none' : '1px solid #e2e8f0',
                                background: isExpanded ? '#f0f9ff' : isEven ? '#f8fafc' : '#ffffff'
                              }}
                            >
                              <td style={{ verticalAlign: 'middle', padding: '11px 14px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <strong style={{ color: '#0284c7', fontFamily: 'var(--font-sans)', fontSize: '13px', fontWeight: 800 }}>
                                    {partRow.partNumber}
                                  </strong>
                                  <button
                                    type="button"
                                    onClick={() => handleCopy(partRow.partNumber, 'Part Number')}
                                    style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px' }}
                                  >
                                    <Copy size={12} />
                                  </button>
                                </div>
                              </td>

                              <td style={{ verticalAlign: 'middle', fontWeight: 600, color: '#0f172a', padding: '11px 14px' }}>
                                {partRow.partDescription}
                              </td>

                              <td style={{ textAlign: 'center', verticalAlign: 'middle', padding: '11px 10px' }}>
                                <span style={{ background: '#e0f2fe', color: '#0369a1', padding: '4px 10px', borderRadius: '999px', fontWeight: 800, fontSize: '12px', border: '1px solid #7dd3fc' }}>
                                  {partRow.totalSerialsOnHand} UNITS
                                </span>
                              </td>

                              <td style={{ textAlign: 'center', verticalAlign: 'middle', fontWeight: 800, color: '#6d28d9', padding: '11px 10px' }}>
                                {partRow.dcStockCount}
                              </td>

                              <td style={{ textAlign: 'center', verticalAlign: 'middle', fontWeight: 800, color: '#0369a1', padding: '11px 10px' }}>
                                {partRow.mspiCount}
                              </td>

                              <td style={{ verticalAlign: 'middle', padding: '11px 14px' }}>
                                {(isSuperadmin || isCurrentSiteAssignedToUser) ? (
                                  <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                    {partRow.deadCount > 0 && (
                                      <span className="badge" style={{ background: '#fee2e2', color: '#dc2626', border: '1px solid #fecdd3', fontSize: '10.5px', fontWeight: 800 }}>
                                        {partRow.deadCount} Dead
                                      </span>
                                    )}
                                    {partRow.nonMovingCount > 0 && (
                                      <span className="badge" style={{ background: '#ffedd5', color: '#ea580c', border: '1px solid #fed7aa', fontSize: '10.5px', fontWeight: 800 }}>
                                        {partRow.nonMovingCount} Non-Moving
                                      </span>
                                    )}
                                    {partRow.slowCount > 0 && (
                                      <span className="badge" style={{ background: '#fef3c7', color: '#d97706', border: '1px solid #fde68a', fontSize: '10.5px', fontWeight: 800 }}>
                                        {partRow.slowCount} Slow
                                      </span>
                                    )}
                                    {partRow.inStockCount > 0 && (
                                      <span className="badge" style={{ background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0', fontSize: '10.5px', fontWeight: 800 }}>
                                        {partRow.inStockCount} Active
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <span className="badge" style={{ background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0', fontSize: '11px', fontWeight: 700 }}>
                                    {partRow.totalSerialsOnHand} In Branch Stock
                                  </span>
                                )}
                              </td>

                              <td style={{ textAlign: 'center', verticalAlign: 'middle', padding: '11px 10px' }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => setExpandedPartPn(isExpanded ? null : partRow.partNumber)}
                                  style={{
                                    fontSize: '11.5px',
                                    padding: '5px 12px',
                                    fontWeight: 800,
                                    color: isExpanded ? '#dc2626' : '#0284c7',
                                    background: isExpanded ? '#fff1f2' : '#ffffff',
                                    border: isExpanded ? '1.5px solid #fecdd3' : '1.5px solid #0284c7',
                                    borderRadius: '6px',
                                    cursor: 'pointer'
                                  }}
                                >
                                  {isExpanded ? 'Hide Serials' : `Serials (${partRow.serials.length})`}
                                </button>
                              </td>
                            </tr>

                            {/* Expanded serial listing row */}
                            {isExpanded && (
                              <tr style={{ background: '#f8fafc', borderBottom: '1.5px solid #cbd5e1' }}>
                                <td colSpan={7} style={{ padding: '14px 20px' }}>
                                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#334155', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                    <span>Serials in Stock for {partRow.partNumber} ({partRow.serials.length} units):</span>
                                    {!canViewCurrentSiteSerials && (
                                      <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 600, background: '#e2e8f0', padding: '2px 8px', borderRadius: '4px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                        <Lock size={11} color="#64748b" /> Serial numbers restricted to assigned site staff
                                      </span>
                                    )}
                                  </div>
                                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                                    {currentSiteData.items
                                      .filter(it => it.partNumber === partRow.partNumber)
                                      .map((unit, sIdx) => {
                                        const isHighlighted = (highlightedSerial && String(unit.serialNumber || '').toUpperCase() === String(highlightedSerial).toUpperCase()) ||
                                          (branchFilterQuery && String(unit.serialNumber || '').toLowerCase().includes(branchFilterQuery.toLowerCase().trim()));

                                        return (
                                          <div
                                            key={`${unit.serialNumber || 'noserial'}-${sIdx}`}
                                            id={`serial-chip-${unit.serialNumber}`}
                                            style={{
                                              background: isHighlighted ? '#fef08a' : '#ffffff',
                                              border: isHighlighted
                                                ? '2px solid #ca8a04'
                                                : (unit.isInvestigation && (isSuperadmin || isCurrentSiteAssignedToUser))
                                                ? '1.5px solid #f87171'
                                                : '1.5px solid #cbd5e1',
                                              borderRadius: '6px',
                                              padding: '4px 8px',
                                              display: 'inline-flex',
                                              alignItems: 'center',
                                              gap: '6px',
                                              fontSize: '12px',
                                              boxShadow: isHighlighted ? '0 0 0 3px rgba(234, 179, 8, 0.4)' : 'none',
                                              transition: 'all 0.2s ease'
                                            }}
                                          >
                                            <code style={{ color: isHighlighted ? '#854d0e' : (unit.isInvestigation && (isSuperadmin || isCurrentSiteAssignedToUser)) ? '#be123c' : '#0f172a', fontWeight: 800 }}>
                                              {!canViewCurrentSiteSerials ? (
                                                <span style={{ color: '#64748b', fontStyle: 'italic', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                                                  <Lock size={10} color="#94a3b8" /> ••••••••••••
                                                </span>
                                              ) : (
                                                unit.serialNumber || 'NON-SERIALIZED'
                                              )}
                                            </code>
                                            {(isSuperadmin || isCurrentSiteAssignedToUser) && (
                                              <span style={{ fontSize: '10.5px', padding: '1px 5px', borderRadius: '4px', background: unit.badgeBg, color: unit.badgeColor, fontWeight: 800 }}>
                                                {unit.agingDays}d
                                              </span>
                                            )}
                                            {(isSuperadmin || isCurrentSiteAssignedToUser) && unit.isInvestigation && (
                                              <span style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '4px', background: '#ffe4e6', color: '#9f1239', fontWeight: 800 }}>
                                                KGB Used
                                              </span>
                                            )}
                                            {canViewCurrentSiteSerials && unit.serialNumber && (
                                              <button
                                                type="button"
                                                onClick={() => handleCopy(unit.serialNumber, 'Serial')}
                                                style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '1px' }}
                                                title="Copy serial"
                                              >
                                                <Copy size={11} />
                                              </button>
                                            )}
                                            {canViewCurrentSiteSerials && unit.serialNumber && (
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  const sd = resolveSerialFullDetails(unit.serialNumber, {
                                                    inventoryUnits: snapshot?.items || [],
                                                    shipments: [],
                                                    repairUsageRecords: [],
                                                    sites,
                                                    parts,
                                                    fixablyItems: snapshot?.items || []
                                                  });
                                                  if (sd) setInspectedSerialDetails(sd);
                                                }}
                                                style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#0284c7', padding: '1px' }}
                                                title="View serial details"
                                              >
                                                <Zap size={11} />
                                              </button>
                                            )}
                                          </div>
                                        );
                                      })}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                ) : segmentedTab === 'investigation' ? (
                  /* 5.2 Dedicated Dispatch / For Investigation Tab */
                  (() => {
                    const invList = currentSiteData.metrics.segmentedLists.investigation;

                    if (invList.length === 0) {
                      return (
                        <div style={{ padding: '48px 20px', textAlign: 'center', color: '#64748b' }}>
                          <CheckCircle2 size={36} color="#10b981" style={{ margin: '0 auto 8px' }} />
                          <h4 style={{ margin: '0 0 4px', color: '#0f172a', fontSize: '16px', fontWeight: 800 }}>
                            No Dispatched / Closed GSX Contradictions for {currentSiteData.siteCode}
                          </h4>
                          <p style={{ margin: 0, fontSize: '13px' }}>
                            None of the on-hand units at this site match repairs in the KGB Used Report. All serials are verified clean.
                          </p>
                        </div>
                      );
                    }

                    return (
                      <div>
                        {/* Sub-header with export actions */}
                        <div style={{ padding: '12px 18px', background: '#fff1f2', borderBottom: '1.5px solid #fecdd3', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <ShieldAlert size={18} color="#be123c" />
                            <span style={{ fontSize: '13px', fontWeight: 800, color: '#be123c' }}>
                              {invList.length} Units Flagged in Closed GSX Repairs (Investigation Required)
                            </span>
                          </div>

                          <div style={{ display: 'flex', gap: '8px' }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => exportInvestigationToCsv(itemsForBranchExport, currentSiteData.siteCode)}
                              style={{
                                fontSize: '11.5px',
                                padding: '5px 12px',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                fontWeight: 700,
                                color: '#be123c',
                                background: '#ffffff',
                                border: '1.5px solid #fecdd3',
                                borderRadius: '5px',
                                cursor: 'pointer'
                              }}
                            >
                              <Download size={12} color="#be123c" />
                              <span>Export Investigation CSV</span>
                            </button>

                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => exportInvestigationToExcel(itemsForBranchExport, currentSiteData.siteCode)}
                              style={{
                                fontSize: '11.5px',
                                padding: '5px 12px',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                fontWeight: 700,
                                color: '#be123c',
                                background: '#ffffff',
                                border: '1.5px solid #fecdd3',
                                borderRadius: '5px',
                                cursor: 'pointer'
                              }}
                            >
                              <FileSpreadsheet size={12} color="#be123c" />
                              <span>Export Investigation Excel</span>
                            </button>
                          </div>
                        </div>

                        <table className="data-table" style={{ width: '100%', fontSize: '13px', borderCollapse: 'collapse' }}>
                          <thead>
                            <tr style={{ borderBottom: '2px solid #0284c7' }}>
                              <th style={{ width: '45px', textAlign: 'center', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>#</th>
                              <th style={{ minWidth: '150px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Part Number</th>
                              <th style={{ minWidth: '220px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Description</th>
                              <th style={{ minWidth: '170px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>
                                Transferred Serial {!canViewCurrentSiteSerials && <span style={{ fontSize: '10px', color: '#fca5a5', textTransform: 'none', fontWeight: 600 }}>(Restricted)</span>}
                              </th>
                              <th style={{ width: '120px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Stock Type</th>
                              <th style={{ minWidth: '130px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Order Number</th>
                              <th style={{ width: '120px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Closed Date</th>
                              <th style={{ minWidth: '180px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Used By (Location)</th>
                              <th style={{ width: '100px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>GSX Status</th>
                              <th style={{ width: '110px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Last Received</th>
                            </tr>
                          </thead>
                          <tbody>
                            {invList.map((unit, uIdx) => (
                              <tr key={unit.id} style={{ borderBottom: '1px solid #e2e8f0', background: '#fff5f5' }}>
                                <td style={{ textAlign: 'center', color: '#64748b', fontSize: '12px', fontWeight: 700, verticalAlign: 'middle', padding: '11px 10px' }}>
                                  {uIdx + 1}
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '11px 12px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                    <strong style={{ color: '#0284c7', fontFamily: 'var(--font-sans)', fontSize: '13px', fontWeight: 800 }}>{unit.partNumber}</strong>
                                    <button
                                      type="button"
                                      onClick={() => handleCopy(unit.partNumber, 'Part Number')}
                                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px' }}
                                    >
                                      <Copy size={12} />
                                    </button>
                                  </div>
                                </td>

                                <td style={{ verticalAlign: 'middle', fontWeight: 600, color: '#0f172a', padding: '11px 12px' }}>
                                  {unit.description}
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '11px 12px' }}>
                                  {!canViewCurrentSiteSerials ? (
                                    <span style={{
                                      fontSize: '11.5px',
                                      color: '#64748b',
                                      background: '#f1f5f9',
                                      border: '1px solid #cbd5e1',
                                      padding: '3px 8px',
                                      borderRadius: '5px',
                                      fontWeight: 600,
                                      fontStyle: 'italic',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '4px'
                                    }}>
                                      <Lock size={11} color="#94a3b8" />
                                      •••••••••••• (Restricted)
                                    </span>
                                  ) : (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                      <code style={{ fontSize: '12px', color: '#9f1239', background: '#ffe4e6', border: '1.5px solid #fecdd3', padding: '3px 8px', borderRadius: '5px', fontWeight: 800, fontFamily: 'var(--font-sans)' }}>
                                        {unit.serialNumber}
                                      </code>
                                      <button
                                        type="button"
                                        onClick={() => handleCopy(unit.serialNumber, 'Serial')}
                                        style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px' }}
                                        title="Copy Serial Number"
                                      >
                                        <Copy size={12} />
                                      </button>
                                    </div>
                                  )}
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '11px 12px' }}>
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '3px 8px',
                                      borderRadius: '6px',
                                      fontSize: '11px',
                                      fontWeight: 800,
                                      background: unit.stockType === 'DC Stock' ? '#ede9fe' : '#e0f2fe',
                                      color: unit.stockType === 'DC Stock' ? '#6d28d9' : '#0369a1',
                                      border: unit.stockType === 'DC Stock' ? '1.5px solid #c4b5fd' : '1.5px solid #7dd3fc'
                                    }}
                                  >
                                    {unit.stockType}
                                  </span>
                                </td>

                                <td style={{ verticalAlign: 'middle', fontWeight: 800, color: '#0f172a', fontFamily: 'var(--font-sans)', padding: '11px 12px' }}>
                                  {unit.investigationDetails?.orderId || '—'}
                                </td>

                                <td style={{ verticalAlign: 'middle', fontSize: '12.5px', color: '#1e293b', fontWeight: 600, padding: '11px 12px' }}>
                                  {unit.investigationDetails?.repairClosedDate || '—'}
                                </td>

                                <td style={{ verticalAlign: 'middle', fontSize: '12.5px', color: '#0f172a', fontWeight: 700, padding: '11px 12px' }}>
                                  {unit.investigationDetails?.locationName || currentSiteData.siteName}
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '11px 12px' }}>
                                  <span className="badge" style={{ background: '#ecfdf5', color: '#065f46', border: '1px solid #a7f3d0', fontSize: '11px', fontWeight: 800 }}>
                                    {unit.investigationDetails?.gsxStatus || 'SCOM'}
                                  </span>
                                </td>

                                <td style={{ verticalAlign: 'middle', fontSize: '12.5px', color: '#475569', fontWeight: 600, padding: '11px 12px' }}>
                                  {unit.lastReceivedDate || '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })()
                ) : segmentedTab === 'serial_anomalies' ? (
                  /* 5.2b Serial Discrepancies Audit View for Selected Branch */
                  (() => {
                    const cleanKey = String(currentSiteData.siteCode || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
                    const siteFlagged = serialAnomalySummary.bySite[cleanKey]?.items || [];
                    const q = String(branchFilterQuery || '').trim().toLowerCase();
                    const filteredFlagged = q
                      ? siteFlagged.filter(({ item, anomaly }) =>
                          String(item.partNumber || '').toLowerCase().includes(q) ||
                          String(item.description || '').toLowerCase().includes(q) ||
                          String(item.serialNumber || '').toLowerCase().includes(q) ||
                          String(anomaly.label || '').toLowerCase().includes(q)
                        )
                      : siteFlagged;

                    if (filteredFlagged.length === 0) {
                      return (
                        <div style={{ padding: '44px 20px', textAlign: 'center', color: '#64748b' }}>
                          <CheckCircle2 size={36} color="#16a34a" style={{ marginBottom: '8px' }} />
                          <div style={{ fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>No Unusual Serial Numbers</div>
                          <div style={{ fontSize: '12.5px', marginTop: '4px' }}>
                            All serialized inventory units at {currentSiteData.siteCode} pass Apple serial format validation.
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div>
                        <div style={{ padding: '12px 16px', background: '#fef2f2', borderBottom: '1px solid #fecaca', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                          <div style={{ fontSize: '12.5px', color: '#991b1b', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <ShieldAlert size={16} color="#dc2626" />
                            <span>
                              {filteredFlagged.length} unusual serial number{filteredFlagged.length === 1 ? '' : 's'} flagged at {currentSiteData.siteCode} — verify physical part labels and correct in Apple GSX / Fixably.
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              exportSerialAnomaliesToExcel(filteredFlagged);
                              showToast?.(`Exported ${filteredFlagged.length} unusual serials for ${currentSiteData.siteCode}`, 'success');
                            }}
                            style={{
                              padding: '6px 12px',
                              borderRadius: '7px',
                              border: '1px solid #fca5a5',
                              background: '#ffffff',
                              color: '#991b1b',
                              fontSize: '11.5px',
                              fontWeight: 700,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px'
                            }}
                          >
                            <FileSpreadsheet size={13} />
                            <span>Export Unusual Serials (.xlsx)</span>
                          </button>
                        </div>
                        <div className="table-container" style={{ overflowX: 'auto', maxHeight: '550px' }}>
                          <table className="data-table" style={{ width: '100%', fontSize: '13px', borderCollapse: 'collapse' }}>
                            <thead>
                              <tr style={{ borderBottom: '2px solid #dc2626' }}>
                                <th style={{ width: '48px', textAlign: 'center', padding: '11px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', position: 'sticky', top: 0, zIndex: 10 }}>#</th>
                                <th style={{ minWidth: '130px', padding: '11px 12px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', position: 'sticky', top: 0, zIndex: 10 }}>Part Number</th>
                                <th style={{ minWidth: '200px', padding: '11px 12px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', position: 'sticky', top: 0, zIndex: 10 }}>Description</th>
                                <th style={{ minWidth: '220px', padding: '11px 12px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', position: 'sticky', top: 0, zIndex: 10 }}>Flagged Serial</th>
                                <th style={{ minWidth: '180px', padding: '11px 12px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', position: 'sticky', top: 0, zIndex: 10 }}>Alert Type</th>
                                <th style={{ minWidth: '260px', padding: '11px 12px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', position: 'sticky', top: 0, zIndex: 10 }}>Issue &amp; Recommended Action</th>
                                <th style={{ width: '120px', padding: '11px 12px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', position: 'sticky', top: 0, zIndex: 10 }}>Last Received</th>
                              </tr>
                            </thead>
                            <tbody>
                              {filteredFlagged.map(({ item: unit, anomaly }, uIdx) => (
                                <tr key={unit.id || uIdx} style={{ borderBottom: '1px solid #fecaca', background: anomaly.severity === 'critical' ? '#fef2f2' : '#fffbeb' }}>
                                  <td style={{ textAlign: 'center', color: '#64748b', fontSize: '12px', fontWeight: 700, padding: '11px 10px' }}>{uIdx + 1}</td>
                                  <td style={{ padding: '11px 12px', fontWeight: 800, color: '#0284c7' }}>{unit.partNumber}</td>
                                  <td style={{ padding: '11px 12px', fontWeight: 600, color: '#0f172a' }}>{unit.description}</td>
                                  <td style={{ padding: '11px 12px' }}>
                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                      <code style={{ fontSize: '12px', color: '#991b1b', background: '#fee2e2', border: '1.5px solid #f87171', padding: '3px 8px', borderRadius: '5px', fontWeight: 800 }}>
                                        {unit.serialNumber}
                                      </code>
                                      <button
                                        type="button"
                                        onClick={() => handleCopy(unit.serialNumber, 'Serial')}
                                        style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px' }}
                                        title="Copy Flagged Serial"
                                      >
                                        <Copy size={12} />
                                      </button>
                                    </div>
                                  </td>
                                  <td style={{ padding: '11px 12px' }}>
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '3px 9px', borderRadius: '999px', fontSize: '11px', fontWeight: 800, background: anomaly.severity === 'critical' ? '#dc2626' : '#d97706', color: '#ffffff' }}>
                                      <ShieldAlert size={11} />
                                      <span>{anomaly.label}</span>
                                    </span>
                                  </td>
                                  <td style={{ padding: '11px 12px', fontSize: '12px', color: '#334155', lineHeight: 1.45 }}>
                                    <div style={{ fontWeight: 600, color: '#7f1d1d' }}>{anomaly.reason}</div>
                                    <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>{anomaly.recommendation}</div>
                                  </td>
                                  <td style={{ padding: '11px 12px', fontSize: '12px', color: '#475569', fontWeight: 600 }}>{unit.lastReceivedDate || '—'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })()
                ) : (
                  /* 5.3 Segmented Lists View (Dead Stock, Non-Moving, Slow-Moving, Active Stock, All Stock) */
                  (() => {
                    const activeList =
                      segmentedTab === 'dead_stock'
                        ? currentSiteData.metrics.segmentedLists.deadStock
                        : segmentedTab === 'non_moving'
                        ? currentSiteData.metrics.segmentedLists.nonMoving
                        : segmentedTab === 'slow_moving'
                        ? currentSiteData.metrics.segmentedLists.slowMoving
                        : segmentedTab === 'active_stock'
                        ? currentSiteData.metrics.segmentedLists.activeStock
                        : currentSiteData.items;

                    if (activeList.length === 0) {
                      return (
                        <div style={{ padding: '48px 20px', textAlign: 'center', color: '#64748b' }}>
                          <CheckCircle2 size={36} color="#10b981" style={{ margin: '0 auto 8px' }} />
                          <h4 style={{ margin: '0 0 4px', color: '#0f172a', fontSize: '16px', fontWeight: 800 }}>
                            No Items in this Aging Bracket
                          </h4>
                          <p style={{ margin: 0, fontSize: '13px' }}>
                            {currentSiteData.siteCode} has 0 parts classified in this bracket.
                          </p>
                        </div>
                      );
                    }

                    return (
                      <table className="data-table" style={{ width: '100%', fontSize: '13px', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr style={{ borderBottom: '2px solid #0284c7' }}>
                            <th style={{ width: '50px', textAlign: 'center', padding: '12px 10px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>#</th>
                            <th style={{ minWidth: '150px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Part Number</th>
                            <th style={{ minWidth: '220px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Description</th>
                            <th style={{ width: '130px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Classification</th>
                            <th style={{ minWidth: '175px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>
                              Serial Number {!canViewCurrentSiteSerials && <span style={{ fontSize: '10px', color: '#94a3b8', textTransform: 'none', fontWeight: 600 }}>(Restricted)</span>}
                            </th>
                            <th style={{ width: '120px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Last Received</th>
                            <th style={{ minWidth: '220px', padding: '12px 14px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>
                              {(isSuperadmin || isCurrentSiteAssignedToUser) ? 'Aging & Status' : 'Stock Availability'}
                            </th>
                            <th style={{ width: '110px', textAlign: 'right', padding: '12px 16px', fontSize: '11px', fontWeight: 800, background: '#0f172a', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid #0284c7', whiteSpace: 'nowrap' }}>Part Value</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeList.map((unit, uIdx) => {
                            const isEven = uIdx % 2 === 1;

                            return (
                              <tr
                                key={unit.id}
                                style={{
                                  borderBottom: '1px solid #e2e8f0',
                                  background: isEven ? '#f8fafc' : '#ffffff',
                                  transition: 'background-color 0.1s ease'
                                }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.backgroundColor = '#e0f2fe';
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.backgroundColor = isEven ? '#f8fafc' : '#ffffff';
                                }}
                              >
                                <td style={{ textAlign: 'center', color: '#64748b', fontSize: '12px', fontWeight: 700, verticalAlign: 'middle', padding: '12px 10px', whiteSpace: 'nowrap' }}>
                                  {uIdx + 1}
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                    <span style={{ color: '#0284c7', fontFamily: 'var(--font-sans)', fontSize: '13px', fontWeight: 700 }}>{unit.partNumber}</span>
                                    <button
                                      type="button"
                                      onClick={() => handleCopy(unit.partNumber, 'Part Number')}
                                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px', display: 'inline-flex', alignItems: 'center' }}
                                    >
                                      <Copy size={12} />
                                    </button>
                                  </div>
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '12px 14px' }}>
                                  <div style={{ color: '#0f172a', fontWeight: 500, fontSize: '13px', lineHeight: 1.4, minWidth: '220px' }}>
                                    {unit.description}
                                  </div>
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                                  <span
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '5px',
                                      padding: '3px 9px',
                                      borderRadius: '6px',
                                      fontSize: '11px',
                                      fontWeight: 700,
                                      whiteSpace: 'nowrap',
                                      background: unit.stockType === 'DC Stock' ? '#f5f3ff' : '#f0f9ff',
                                      color: unit.stockType === 'DC Stock' ? '#6d28d9' : '#0369a1',
                                      border: unit.stockType === 'DC Stock' ? '1px solid #ddd6fe' : '1px solid #bae6fd'
                                    }}
                                  >
                                    <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: unit.stockType === 'DC Stock' ? '#8b5cf6' : '#0284c7' }} />
                                    {unit.stockType}
                                  </span>
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                                  {!canViewCurrentSiteSerials ? (
                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                      <span style={{
                                        fontSize: '11.5px',
                                        color: '#64748b',
                                        background: '#f1f5f9',
                                        border: '1px solid #cbd5e1',
                                        padding: '3px 8px',
                                        borderRadius: '5px',
                                        fontWeight: 600,
                                        fontStyle: 'italic',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '4px'
                                      }}>
                                        <Lock size={11} color="#94a3b8" />
                                        •••••••••••• (Restricted)
                                      </span>
                                    </div>
                                  ) : unit.serialNumber ? (
                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                      <span style={{
                                        fontSize: '12px',
                                        color: '#0f172a',
                                        background: '#f8fafc',
                                        border: '1px solid #e2e8f0',
                                        padding: '3px 8px',
                                        borderRadius: '5px',
                                        fontWeight: 600,
                                        fontFamily: 'var(--font-sans)',
                                        letterSpacing: '0.02em'
                                      }}>
                                        {unit.serialNumber}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => handleCopy(unit.serialNumber, 'Serial')}
                                        style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: '2px', display: 'inline-flex', alignItems: 'center' }}
                                      >
                                        <Copy size={12} />
                                      </button>
                                    </div>
                                  ) : (
                                    <span style={{ color: '#94a3b8', fontSize: '11.5px', fontStyle: 'italic' }}>Non-serialized</span>
                                  )}
                                </td>

                                <td style={{ verticalAlign: 'middle', fontSize: '12.5px', color: '#475569', fontWeight: 600, fontFamily: 'var(--font-sans)', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                                  {unit.lastReceivedDate || '—'}
                                </td>

                                <td style={{ verticalAlign: 'middle', padding: '12px 14px', whiteSpace: 'nowrap' }}>
                                  {(isSuperadmin || isCurrentSiteAssignedToUser) ? (
                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' }}>
                                      <span
                                        style={{
                                          display: 'inline-flex',
                                          alignItems: 'center',
                                          gap: '5px',
                                          padding: '3px 9px',
                                          borderRadius: '6px',
                                          fontSize: '11.5px',
                                          fontWeight: 700,
                                          whiteSpace: 'nowrap',
                                          background: unit.badgeBg,
                                          color: unit.badgeColor,
                                          border: unit.agingBracket === AGING_BRACKETS.DEAD_STOCK ? '1px solid #fca5a5'
                                            : unit.agingBracket === AGING_BRACKETS.NON_MOVING ? '1px solid #fdba74'
                                            : unit.agingBracket === AGING_BRACKETS.SLOW_MOVING ? '1px solid #fde047'
                                            : '1px solid #86efac'
                                        }}
                                        title={unit.statusLabel}
                                      >
                                        {unit.agingBracket === AGING_BRACKETS.DEAD_STOCK && <AlertTriangle size={12} color="#dc2626" />}
                                        {unit.agingBracket === AGING_BRACKETS.NON_MOVING && <Clock size={12} color="#ea580c" />}
                                        {unit.agingBracket === AGING_BRACKETS.SLOW_MOVING && <TrendingDown size={12} color="#d97706" />}
                                        {unit.agingBracket === AGING_BRACKETS.IN_STOCK && <CheckCircle2 size={12} color="#16a34a" />}
                                        <span>
                                          {unit.agingBracket === AGING_BRACKETS.DEAD_STOCK
                                            ? `Dead Stock (${unit.agingDays}d)`
                                            : unit.agingBracket === AGING_BRACKETS.NON_MOVING
                                            ? `Non-Moving (${unit.agingDays}d)`
                                            : unit.agingBracket === AGING_BRACKETS.SLOW_MOVING
                                            ? `Slow-Moving (${unit.agingDays}d)`
                                            : `In Stock (${unit.agingDays}d)`}
                                        </span>
                                      </span>

                                      {unit.agingBracket === AGING_BRACKETS.DEAD_STOCK && (
                                        <span
                                          style={{
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            padding: '2px 6px',
                                            borderRadius: '4px',
                                            fontSize: '10px',
                                            fontWeight: 800,
                                            textTransform: 'uppercase',
                                            letterSpacing: '0.04em',
                                            background: '#fee2e2',
                                            color: '#b91c1c',
                                            border: '1px solid #fca5a5',
                                            whiteSpace: 'nowrap'
                                          }}
                                          title="Action Required: RMA pull-out or site reallocation"
                                        >
                                          Action Req.
                                        </span>
                                      )}
                                    </div>
                                  ) : (
                                    <span
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '5px',
                                        padding: '3px 9px',
                                        borderRadius: '6px',
                                        fontSize: '11.5px',
                                        fontWeight: 700,
                                        whiteSpace: 'nowrap',
                                        background: '#ecfdf5',
                                        color: '#15803d',
                                        border: '1px solid #86efac'
                                      }}
                                      title="Part is in physical stock at this branch and available for requisition/transfer"
                                    >
                                      <CheckCircle2 size={12} color="#16a34a" />
                                      <span>In Stock / Available</span>
                                    </span>
                                  )}
                                </td>

                                <td style={{ verticalAlign: 'middle', textAlign: 'right', fontWeight: 700, fontFamily: 'var(--font-sans)', fontSize: '13px', color: '#0f172a', padding: '12px 16px', whiteSpace: 'nowrap' }}>
                                  ${(unit.totalValue || unit.partValue || 0).toFixed(2)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    );
                  })()
                )}

              </div>
            </div>
          )}

        </div>
      )}

      {/* Fixably-Style Instant Part Details Modal */}
      {inspectedCatalogPart && (
        <PartDetailsModal
          part={inspectedCatalogPart}
          parts={parts}
          inventoryUnits={inventoryUnits}
          fixablyItems={snapshot?.items || []}
          onClose={() => setInspectedCatalogPart(null)}
        />
      )}

      {/* Serial Dossier Intelligence Modal */}
      {inspectedSerialDetails && (
        <SerialDossierModal
          serialDetails={inspectedSerialDetails}
          onClose={() => setInspectedSerialDetails(null)}
        />
      )}

      {/* Chronological Stock Movement & Ownership Timeline Modal */}
      {inspectedMovementUnit && (
        <MovementHistoryModal
          unit={inspectedMovementUnit}
          sites={sites}
          transferHistory={loadLocalTransferHistory()}
          onClose={() => setInspectedMovementUnit(null)}
        />
      )}

    </div>
  );
}

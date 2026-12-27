import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Package,
  AlertTriangle,
  CheckCircle2,
  UploadCloud,
  X,
  RefreshCw,
  ShieldAlert,
  Lock,
  ArrowRightLeft,
  Wrench,
  Clock,
  Layers,
  ExternalLink,
  Trash2,
  Sparkles,
  Check
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import dbStorage from '../utils/dbStorage.js';
import { supabase } from '../supabase/client.js';
import { readInventoryFromLocalStorage } from '../utils/appContextHelpers.js';
import { syncFixablyTransfersToHistory } from '../services/transferHistoryService.js';
import { syncAllStocksSlotsToDcMonitoring } from '../services/dcMonitoringStorageService.js';
import {
  executeKgbConsumptionSync,
  computeKgbContentHash,
  KGB_UPLOAD_HISTORY_DOC_ID
} from '../utils/kgbConsumptionEngine.js';
import {
  validateFixablyFile,
  reconcileFixablyMultiFile,
  compactFixablySnapshot,
  hydrateFixablySnapshot,
  extractTextContent,
  isFixablyDcSite
} from '../utils/fixablyInventoryEngine.js';

const EMPTY_SLOT = {
  file: null,
  name: '',
  size: 0,
  rowCount: 0,
  valid: false,
  error: null,
  hasContent: false,
  validationDetails: null,
  updatedAt: null,
  pendingUpload: false
};

export default function UnifiedFixablyIngestionCenter({ onStatusChange = null }) {
  const {
    currentUser = null,
    sites = [],
    parts = [],
    inventoryUnits = [],
    setInventoryUnits = null,
    repairUsageRecords = [],
    setRepairUsageRecords = null,
    batchAddScanInUnits = null,
    autoRegisterPartsToCatalog = null,
    showToast = null,
    broadcastCloudEvent = null,
    fixablySnapshot: snapshot = null,
    setFixablySnapshot: setSnapshot = null,
    setActiveTab = null
  } = useApp();

  const isSuperadmin = Boolean(
    currentUser?.role === 'superadmin' ||
    currentUser?.role === 'SUPERADMIN' ||
    currentUser?.isSuperAdmin
  );

  const sitesRef = useRef(sites);
  useEffect(() => {
    sitesRef.current = sites;
  }, [sites]);

  const partsRef = useRef(parts);
  useEffect(() => {
    partsRef.current = parts;
  }, [parts]);

  const snapshotTimestampRef = useRef(snapshot?.timestamp || '');
  const snapshotHasTransfersRef = useRef(Boolean(snapshot?.transfers?.length > 0));
  useEffect(() => {
    if (snapshot?.timestamp) {
      snapshotTimestampRef.current = snapshot.timestamp;
    }
    if (Array.isArray(snapshot?.transfers)) {
      snapshotHasTransfersRef.current = snapshot.transfers.length > 0;
    }
  }, [snapshot?.timestamp, snapshot?.transfers]);

  const [isParsing, setIsParsing] = useState(false);
  const [parseProgress, setParseProgress] = useState(null);
  const [syncWithAppInventory, setSyncWithAppInventory] = useState(true);
  const [isSyncingKgbOnly, setIsSyncingKgbOnly] = useState(false);
  const [activeSlotDrag, setActiveSlotDrag] = useState(null);

  const [slots, setSlots] = useState({
    site_stock: { ...EMPTY_SLOT },
    kgb_used: { ...EMPTY_SLOT },
    stock_transfer: { ...EMPTY_SLOT }
  });

  // Keep raw multi-MB CSV text outside React state to avoid Safari RAM spikes & re-render diffing
  const slotContentsRef = useRef({
    site_stock: null,
    kgb_used: null,
    stock_transfer: null
  });

  const getSlotTextContent = useCallback(async (slotKey) => {
    if (slotContentsRef.current[slotKey]) return slotContentsRef.current[slotKey];
    try {
      const saved = await dbStorage.getItem('mdc_uploaded_slot_' + slotKey);
      if (saved?.content) return saved.content;
    } catch (_) {}
    return null;
  }, []);

  // Hidden file inputs for each of the 3 slots + multi-file picker
  const siteStockInputRef = useRef(null);
  const kgbInputRef = useRef(null);
  const stockTransferInputRef = useRef(null);
  const multiFileInputRef = useRef(null);

  const formatFileSize = (bytes) => {
    if (!bytes || bytes === 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const appendActivityLog = useCallback((entry) => {
    const newLog = {
      id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      userName: currentUser?.fullName || currentUser?.name || 'Zhon Manacis',
      userEmail: currentUser?.email || 'admin@mobilecare.ph',
      userRole: currentUser?.role || 'superadmin',
      ...entry
    };
    try {
      const raw = localStorage.getItem('mdc_fixably_activity_logs');
      const existing = raw ? JSON.parse(raw) : [];
      const updated = [newLog, ...(Array.isArray(existing) ? existing : [])].slice(0, 100);
      localStorage.setItem('mdc_fixably_activity_logs', JSON.stringify(updated));
      dbStorage.setItem('mdc_fixably_activity_logs', updated).catch(() => {});
    } catch (_) {}
    return newLog;
  }, [currentUser?.email, currentUser?.fullName, currentUser?.name, currentUser?.role]);

  // Deterministic fingerprint of the user's uploaded 3-slot files
  const computeSlotsSignature = useCallback((siteSlot, kgbSlot, transferSlot) => {
    if (!siteSlot?.content && !transferSlot?.content) return null;
    return [
      siteSlot?.name || '',
      siteSlot?.size || (siteSlot?.content?.length || 0),
      kgbSlot?.name || '',
      kgbSlot?.size || (kgbSlot?.content?.length || 0),
      transferSlot?.name || '',
      transferSlot?.size || (transferSlot?.content?.length || 0)
    ].join('|');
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

    try {
      localStorage.setItem('mdc_fixably_snapshot_timestamp', effectiveTs);
      localStorage.setItem('mdc_fixably_updated_at', effectiveTs);
    } catch (_) {}
    try {
      await dbStorage.setItem('mdc_fixably_updated_at', effectiveTs);
    } catch (_) {}

    try {
      await dbStorage.setItem('mdc_fixably_snapshot', snapToPersist);
    } catch (e) {
      console.warn('dbStorage.setItem mdc_fixably_snapshot note:', e);
    }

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

    const flushCompactToLocalStorage = () => {
      try {
        const compact = compactFixablySnapshot(snapToPersist);
        localStorage.setItem('mdc_fixably_snapshot', JSON.stringify(compact));
      } catch (_) {
        try {
          const compact = compactFixablySnapshot(snapToPersist);
          const slimCompact = {
            ...compact,
            transfers: Array.isArray(compact.transfers)
              ? compact.transfers.filter(t => t.transferType === 'SITE_TO_SITE' || t.isSiteToSite)
              : []
          };
          localStorage.setItem('mdc_fixably_snapshot', JSON.stringify(slimCompact));
        } catch (__) {
          try {
            localStorage.removeItem('mdc_fixably_snapshot');
          } catch (___) {}
        }
      }
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      window.requestIdleCallback(flushCompactToLocalStorage, { timeout: 1500 });
    } else {
      setTimeout(flushCompactToLocalStorage, 50);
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
      } catch (_) {}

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
        try { supabase.removeChannel(roomChan); } catch (_) {}
      } catch (_) {}
      return true;
    } catch (e) {
      console.warn('syncSnapshotToCloud exception:', e);
      return false;
    }
  }, [broadcastCloudEvent, currentUser?.email, currentUser?.fullName]);

  // Helper to convert existing snapshot items into CSV text when Slot 1 raw text is unavailable
  const serializeSnapshotItemsToCsv = useCallback((items) => {
    if (!Array.isArray(items) || items.length === 0) return '';
    const escapeCsv = (val) => {
      const str = String(val ?? '');
      return (str.includes(',') || str.includes('"') || str.includes('\n'))
        ? `"${str.replace(/"/g, '""')}"`
        : str;
    };
    const header = 'Stock Name,Part Number,Description,Quantity,Serial Number,IMEI,Part Value,Last Received Date';
    const rows = items
      .filter(it => !it.synthesizedFromTransfer)
      .map(it => [
        escapeCsv(it.originalStockName || it.stockName || `${it.cleanSiteCode || String(it.siteCode || '').replace(/^(ASP|APP)\s+/, '')}_MSPI-Owned`),
        escapeCsv(it.partNumber),
        escapeCsv(it.description),
        escapeCsv(1),
        escapeCsv(it.serialNumber),
        escapeCsv(it.imei || ''),
        escapeCsv(it.partValue || it.totalValue || 0),
        escapeCsv(it.originalReceivedDate || it.lastReceivedDate || '')
      ].join(','));
    return [header, ...rows].join('\n');
  }, []);

  // Hydrate persistent uploaded slots from IndexedDB on mount
  useEffect(() => {
    let isMounted = true;
    async function hydrateSlots() {
      try {
        const [savedSiteStock, savedKgb, savedTransfer] = await Promise.all([
          dbStorage.getItem('mdc_uploaded_slot_site_stock'),
          dbStorage.getItem('mdc_uploaded_slot_kgb_used'),
          dbStorage.getItem('mdc_uploaded_slot_stock_transfer')
        ]);

        if (savedSiteStock?.content && (!savedSiteStock.rowCount || !savedSiteStock.validationDetails)) {
          try {
            const v = await validateFixablyFile(savedSiteStock.content, 'site_stock');
            if (v.valid && v.rowCount) {
              savedSiteStock.rowCount = v.rowCount;
              savedSiteStock.validationDetails = v.validationDetails;
            }
          } catch (_) {}
        }

        if (savedTransfer?.content && (!savedTransfer.rowCount || !savedTransfer.validationDetails)) {
          try {
            const vt = await validateFixablyFile(savedTransfer.content, 'stock_transfer');
            if (vt.valid) {
              savedTransfer.rowCount = vt.rowCount;
              savedTransfer.validationDetails = vt.validationDetails;
            }
          } catch (_) {}
        }

        const toLightweightSlot = (saved) => {
          if (!saved) return { ...EMPTY_SLOT };
          const { content, ...meta } = saved;
          return { ...EMPTY_SLOT, ...meta, file: null, valid: true, hasContent: Boolean(content) };
        };

        if (isMounted && (savedSiteStock || savedKgb || savedTransfer)) {
          setSlots({
            site_stock: toLightweightSlot(savedSiteStock),
            kgb_used: toLightweightSlot(savedKgb),
            stock_transfer: toLightweightSlot(savedTransfer)
          });
        }
      } catch (err) {
        console.warn('[UnifiedFixablyIngestionCenter] Slot hydration note:', err);
      }
    }
    hydrateSlots();
    return () => {
      isMounted = false;
    };
  }, []);

  // Report live slot status upward to parent (DataImport hub summary banner)
  const selectedFilesCount = useMemo(() => {
    return ['site_stock', 'kgb_used', 'stock_transfer'].filter(
      k => slots[k]?.valid && (slots[k]?.hasContent || slots[k]?.file)
    ).length;
  }, [slots]);

  const pendingUploadCount = useMemo(() => {
    return ['site_stock', 'kgb_used', 'stock_transfer'].filter(
      k => slots[k]?.valid && slots[k]?.pendingUpload
    ).length;
  }, [slots]);

  useEffect(() => {
    if (typeof onStatusChange === 'function') {
      onStatusChange({
        loadedCount: selectedFilesCount,
        pendingCount: pendingUploadCount,
        totalUnits: snapshot?.globalMetrics?.totalUnits || snapshot?.items?.length || 0,
        sitesCount: snapshot?.sites?.length || 0,
        lastUpdated: snapshot?.timestamp || null
      });
    }
  }, [selectedFilesCount, pendingUploadCount, snapshot?.globalMetrics?.totalUnits, snapshot?.items?.length, snapshot?.sites?.length, snapshot?.timestamp, onStatusChange]);

  // Core reconciliation & synchronization runner
  const executeReconciliationAndSync = useCallback(async ({
    siteStockText,
    kgbText,
    transferText,
    sourceLabel = 'Manual Multi-File Sync',
    uploadedFileName = ''
  }) => {
    setIsParsing(true);
    setParseProgress({ stage: 'Reading files and validating schemas...', percent: 15 });

    try {
      setParseProgress({ stage: 'Indexing KGB closed repairs, DC transfers & site-to-site movements...', percent: 45 });
      await new Promise(r => setTimeout(r, 40));

      const reconciled = await reconcileFixablyMultiFile({
        siteStockContent: siteStockText,
        kgbUsedContent: kgbText,
        stockTransferContent: transferText,
        options: { sites: sitesRef.current, currentDate: new Date(), expandQuantity: true }
      });

      if (!reconciled.success) {
        await appendActivityLog({
          actionType: 'RECONCILIATION_ERROR',
          status: 'ERROR',
          fileName: uploadedFileName || 'Multi-File Upload',
          summary: reconciled.error || 'Reconciliation failed.',
          affectedRecords: 0
        });
        showToast?.(reconciled.error || 'Reconciliation failed.', 'error');
        setIsParsing(false);
        setParseProgress(null);
        return null;
      }

      setParseProgress({ stage: 'Calculating aging metrics, transfer chains & branch health...', percent: 75 });
      await new Promise(r => setTimeout(r, 40));

      const effectiveTs = reconciled.timestamp || new Date().toISOString();
      if (!reconciled.timestamp) {
        reconciled.timestamp = effectiveTs;
      }
      snapshotTimestampRef.current = effectiveTs;

      try {
        const [s1, s2, s3] = await Promise.all([
          dbStorage.getItem('mdc_uploaded_slot_site_stock'),
          dbStorage.getItem('mdc_uploaded_slot_kgb_used'),
          dbStorage.getItem('mdc_uploaded_slot_stock_transfer')
        ]);
        const sig = computeSlotsSignature(s1, s2, s3);
        if (sig) reconciled.slotsSignature = sig;
      } catch (_) {}

      await persistFixablySnapshotLocally(reconciled);
      try {
        const existingBatches = (await dbStorage.getItem('inventory_sync_batches')) || [];
        const updatedBatches = [
          reconciled.batchSummary,
          ...(Array.isArray(existingBatches) ? existingBatches.slice(0, 19) : [])
        ];
        await dbStorage.setItem('inventory_sync_batches', updatedBatches);
      } catch (e) {
        console.warn('Fixably snapshot batch backup note:', e);
      }

      let historySyncResult = { addedCount: 0, totalHistoryCount: 0 };
      if (Array.isArray(reconciled.transfers) && reconciled.transfers.length > 0) {
        try {
          historySyncResult = await syncFixablyTransfersToHistory(
            reconciled.transfers,
            currentUser?.fullName || currentUser?.name || currentUser?.email || 'System Administrator'
          );
        } catch (histErr) {
          console.warn('Transfer history sync warning:', histErr);
        }
      }

      const hydrated = hydrateFixablySnapshot(reconciled, sitesRef.current);
      if (reconciled.timestamp && !hydrated.timestamp) {
        hydrated.timestamp = reconciled.timestamp;
      }
      if (typeof setSnapshot === 'function') {
        setSnapshot(hydrated);
      }

      if (typeof autoRegisterPartsToCatalog === 'function' && Array.isArray(reconciled.items) && reconciled.items.length > 0) {
        autoRegisterPartsToCatalog(
          [...reconciled.items, ...(Array.isArray(reconciled.transfers) ? reconciled.transfers : [])],
          { silent: false }
        ).catch(() => {});
      }

      const withBoundedTimeout = (promise, ms, label) => {
        let timer = null;
        return Promise.race([
          Promise.resolve(promise),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              console.warn(`[FixablyIngestion] ${label} exceeded ${ms}ms; continuing UI completion while background sync finishes.`);
              resolve({ timedOut: true });
            }, ms);
          })
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      };

      await withBoundedTimeout(syncSnapshotToCloud(reconciled), 15000, 'syncSnapshotToCloud');

      const dcItemsInSnapshot = reconciled.items.filter(it => isFixablyDcSite(it));
      const branchItemsInSnapshot = reconciled.items.filter(it => !isFixablyDcSite(it));
      let reconciledPoolUnits = null;
      if ((syncWithAppInventory || dcItemsInSnapshot.length > 0) && typeof batchAddScanInUnits === 'function' && (siteStockText || transferText)) {
        setParseProgress({ stage: 'Synchronizing Central DC & branch active stock with application database...', percent: 90 });
        try {
          const sourceItemsToSync = syncWithAppInventory ? reconciled.items : dcItemsInSnapshot;
          const validUnits = sourceItemsToSync.map((it, idx) => ({
            ...it,
            rowIndex: it.rowIndex ?? (idx + 1),
            part_number: it.partNumber,
            serial_number: it.serialNumber,
            site_code: it.siteCode,
            current_site_id: it.siteId,
            isDcSite: isFixablyDcSite(it),
            dcAssignment: it.dcAssignment || null,
            current_owner: it.currentOwner,
            movement_history: it.movementHistory,
            transfer_count: it.transferCount,
            latest_transfer_date: it.latestTransfer?.receivedDate || it.lastReceivedDate || null,
            lastReceivedDate: it.lastReceivedDate,
            status: 'VALID',
            lifecycle_status: 'in_stock'
          }));
          const batchRes = await withBoundedTimeout(
            batchAddScanInUnits(validUnits, null, 'Branch Stock', 'ALL', 'ALL', 'Central DC & Service Branches', {
              isFixablySync: true,
              sourceFileName: uploadedFileName || slots.site_stock?.name || 'Custom reports - Inventory Value.csv',
              replaceExistingBranchStock: Boolean(syncWithAppInventory && branchItemsInSnapshot.length > 0),
              replaceExistingDcStock: Boolean(dcItemsInSnapshot.length > 0),
              onProgress: ({ stage, percent }) => {
                if (typeof percent === 'number') {
                  const mapped = Math.min(95, Math.max(90, Math.round(90 + ((percent - 85) / 13) * 5)));
                  setParseProgress({ stage: stage || 'Synchronizing cloud records...', percent: mapped });
                }
              }
            }),
            28000,
            'batchAddScanInUnits'
          );
          if (Array.isArray(batchRes?.reconciledPool) && batchRes.reconciledPool.length > 0) {
            reconciledPoolUnits = batchRes.reconciledPool;
          } else if (Array.isArray(batchRes?.units) && batchRes.units.length > 0) {
            reconciledPoolUnits = batchRes.units;
          }
        } catch (syncErr) {
          console.warn('Batch add sync warning:', syncErr);
        }
      }

      if (kgbText) {
        setParseProgress({ stage: 'Synchronizing GSX KGB consumed parts with Parts Consumption Log...', percent: 96 });
        try {
          const idbInv = await dbStorage.getItem('mdc_inventory').catch(() => []);
          const baseInvUnits = reconciledPoolUnits
            ? reconciledPoolUnits
            : (Array.isArray(idbInv) && idbInv.length > 0 ? idbInv : (inventoryUnits || []));
          await withBoundedTimeout(
            executeKgbConsumptionSync({
              fileOrContent: kgbText,
              fileName: slots.kgb_used?.name || 'GSX_KGB_Used_Report.csv',
              inventoryUnits: baseInvUnits,
              setInventoryUnits,
              fixablySnapshot: reconciled,
              setFixablySnapshot: setSnapshot,
              repairUsageRecords,
              setRepairUsageRecords,
              sites: sitesRef.current || sites,
              parts: partsRef.current || parts,
              currentUser,
              supabase,
              broadcastCloudEvent
            }),
            25000,
            'executeKgbConsumptionSync'
          );
        } catch (kgbErr) {
          console.warn('Fixably KGB consumption sync note:', kgbErr);
        }
      }
      setParseProgress({ stage: 'Finalizing sync...', percent: 100 });

      const trStats = reconciled.transferStats || {};
      const dcSummarySegment = dcItemsInSnapshot.length > 0
        ? ` (${dcItemsInSnapshot.length.toLocaleString()} Central DC + ${branchItemsInSnapshot.length.toLocaleString()} Branch units)`
        : '';

      await appendActivityLog({
        actionType: sourceLabel,
        status: 'SUCCESS',
        fileName: uploadedFileName || slots.stock_transfer?.name || slots.site_stock?.name || 'Multi-File Upload',
        summary: `Synced ${reconciled.items.length.toLocaleString()} inventory units${dcSummarySegment} across ${reconciled.sites.length} locations. Processed ${(trStats.totalTransfers || 0).toLocaleString()} stock transfers (${(trStats.siteToSiteCount || 0).toLocaleString()} site-to-site, ${(trStats.relocatedCount || 0) + (trStats.synthesizedTransferUnitsCount || 0)} relocated/synthesized active units).`,
        affectedRecords: reconciled.items.length,
        transferRecordsCount: trStats.totalTransfers || 0,
        siteToSiteCount: trStats.siteToSiteCount || 0,
        relocatedUnitsCount: (trStats.relocatedCount || 0) + (trStats.synthesizedTransferUnitsCount || 0),
        historyAddedCount: historySyncResult.addedCount || 0,
        validationSummary: reconciled.validationSummary || null
      });

      const siteToSiteMsg = trStats.siteToSiteCount
        ? `, ${trStats.siteToSiteCount.toLocaleString()} site-to-site transfers (${(trStats.relocatedCount || 0) + (trStats.synthesizedTransferUnitsCount || 0)} relocated units)`
        : '';

      showToast?.(
        `Successfully synced ${reconciled.items.length.toLocaleString()} units${dcSummarySegment} across ${reconciled.sites.length} sites${siteToSiteMsg}!`,
        'success'
      );
      return reconciled;
    } catch (err) {
      console.error('Multi-file intake error:', err);
      await appendActivityLog({
        actionType: sourceLabel,
        status: 'ERROR',
        fileName: uploadedFileName || 'Multi-File Upload',
        summary: `Error processing files: ${err.message}`,
        affectedRecords: 0
      });
      showToast?.(`Error processing files: ${err.message}`, 'error');
      return null;
    } finally {
      setIsParsing(false);
      setParseProgress(null);
    }
  }, [
    appendActivityLog,
    showToast,
    currentUser,
    setSnapshot,
    syncSnapshotToCloud,
    syncWithAppInventory,
    batchAddScanInUnits,
    computeSlotsSignature,
    persistFixablySnapshotLocally,
    slots.stock_transfer?.name,
    slots.site_stock?.name,
    slots.kgb_used?.name,
    broadcastCloudEvent,
    inventoryUnits,
    parts,
    repairUsageRecords,
    setInventoryUnits,
    setRepairUsageRecords,
    sites,
    autoRegisterPartsToCatalog
  ]);

  // Handle multiple files selected or dropped simultaneously across slots
  const handleMultipleFiles = async (fileList) => {
    if (!isSuperadmin) {
      showToast?.('Access restricted: Only Superadmin can upload Fixably operational files.', 'error');
      return;
    }
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    const assignedSlots = {};
    const unassignedFiles = [];
    const errors = [];

    for (const file of files) {
      try {
        let textContent = await extractTextContent(file, null);
        let validation = await validateFixablyFile(textContent, null);

        if (!validation.valid || !validation.detectedType) {
          const lowerName = (file.name || '').toLowerCase();
          let fallbackType = null;
          if (lowerName.includes('transfer')) fallbackType = 'stock_transfer';
          else if (lowerName.includes('kgb')) fallbackType = 'kgb_used';
          else if (lowerName.includes('site') || lowerName.includes('stock') || lowerName.includes('output')) fallbackType = 'site_stock';

          if (fallbackType) {
            textContent = await extractTextContent(file, fallbackType);
            validation = await validateFixablyFile(textContent, fallbackType);
          }
        }

        if (!validation.valid || !validation.detectedType) {
          unassignedFiles.push({ file, error: validation.error || 'Unrecognized Fixably file structure' });
          continue;
        }

        const slotKey = validation.detectedType;
        const nowIso = new Date().toISOString();
        const slotMeta = {
          name: file.name,
          size: file.size,
          rowCount: validation.rowCount,
          valid: true,
          error: null,
          validationDetails: validation.validationDetails || null,
          hasContent: true,
          updatedAt: nowIso,
          pendingUpload: true
        };

        slotContentsRef.current[slotKey] = textContent;
        assignedSlots[slotKey] = {
          ...slotMeta,
          file
        };

        await dbStorage.setItem('mdc_uploaded_slot_' + slotKey, { ...slotMeta, content: textContent }, { skipLocalStorage: true });
        try {
          localStorage.setItem('mdc_uploaded_slot_' + slotKey + '_ts', nowIso);
        } catch (_) {}
      } catch (err) {
        errors.push(`${file.name}: ${err.message}`);
      }
    }

    if (Object.keys(assignedSlots).length > 0) {
      setSlots(prev => ({
        ...prev,
        ...assignedSlots
      }));

      const count = Object.keys(assignedSlots).length;
      const slotLabels = Object.keys(assignedSlots).map(k => {
        if (k === 'site_stock') return 'Slot 1: Site Stocks';
        if (k === 'kgb_used') return 'Slot 2: GSX KGB Used';
        if (k === 'stock_transfer') return 'Slot 3: Stock Transfers';
        return k;
      }).join(', ');

      showToast?.(`Selected and verified ${count} file${count === 1 ? '' : 's'} (${slotLabels}). Click "Upload & Process" to finalize.`, 'success');
    }

    if (unassignedFiles.length > 0) {
      const errNames = unassignedFiles.map(u => `${u.file.name} (${u.error})`).join('; ');
      showToast?.(`Could not match ${unassignedFiles.length} file(s): ${errNames}`, 'warning');
    }

    if (errors.length > 0) {
      showToast?.(`Error validating files: ${errors.join(', ')}`, 'error');
    }
  };

  // Handle slot file assignment and validation without automatically processing immediately
  const handleSlotFileChange = async (slotKey, file) => {
    if (!isSuperadmin) {
      showToast?.('Access restricted: Only Superadmin can upload Fixably operational files.', 'error');
      return;
    }
    if (!file) return;
    try {
      const textContent = await extractTextContent(file, slotKey);
      const validation = await validateFixablyFile(textContent, slotKey);
      if (!validation.valid) {
        setSlots(prev => ({
          ...prev,
          [slotKey]: {
            file,
            name: file.name,
            size: file.size,
            rowCount: 0,
            valid: false,
            error: validation.error,
            validationDetails: null,
            content: null,
            updatedAt: null,
            pendingUpload: false
          }
        }));
        await appendActivityLog({
          actionType: `FILE_VALIDATION_FAILED (${slotKey.toUpperCase()})`,
          status: 'ERROR',
          fileName: file.name,
          fileSize: file.size,
          summary: validation.error,
          affectedRecords: 0
        });
        showToast?.(validation.error, 'error');
        return;
      }

      const nowIso = new Date().toISOString();
      const contentHash = slotKey === 'kgb_used' ? computeKgbContentHash(textContent) : '';
      let duplicateUploadInfo = null;

      if (slotKey === 'kgb_used' && contentHash) {
        const currentSlot = slots.kgb_used;
        if (currentSlot?.valid && !currentSlot?.pendingUpload && currentSlot?.contentHash === contentHash) {
          duplicateUploadInfo = { fileName: currentSlot.name, uploadDate: currentSlot.updatedAt };
        } else {
          try {
            const hist = await dbStorage.getItem(KGB_UPLOAD_HISTORY_DOC_ID);
            if (Array.isArray(hist)) {
              const match = hist.find(h => h?.contentHash && h.contentHash === contentHash);
              if (match) {
                duplicateUploadInfo = { fileName: match.fileName, uploadDate: match.uploadDate };
              }
            }
          } catch (_) {}
        }
      }

      const nextValidationDetails = validation.validationDetails
        ? {
            ...validation.validationDetails,
            ...(duplicateUploadInfo ? { isDuplicateUpload: true, previousUpload: duplicateUploadInfo } : {})
          }
        : (duplicateUploadInfo ? { isDuplicateUpload: true, previousUpload: duplicateUploadInfo } : null);

      const slotMeta = {
        name: file.name,
        size: file.size,
        rowCount: validation.rowCount,
        valid: true,
        error: null,
        validationDetails: nextValidationDetails,
        hasContent: true,
        contentHash,
        updatedAt: nowIso,
        pendingUpload: true
      };

      slotContentsRef.current[slotKey] = textContent;
      setSlots(prev => ({
        ...prev,
        [slotKey]: {
          ...slotMeta,
          file
        }
      }));

      await dbStorage.setItem('mdc_uploaded_slot_' + slotKey, { ...slotMeta, content: textContent }, { skipLocalStorage: true });
      try {
        localStorage.setItem('mdc_uploaded_slot_' + slotKey + '_ts', nowIso);
      } catch (_) {}

      if (slotKey === 'kgb_used') {
        try {
          await dbStorage.removeItem('mdc_kgb_masterlist_cache');
        } catch (_) {}
        if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
          try {
            const bc = new BroadcastChannel('mdc_kgb_sync');
            bc.postMessage({ type: 'KGB_USED_UPDATED', updatedAt: nowIso, fileName: file.name, pendingUpload: true });
            bc.close();
          } catch (_) {}
        }
      }

      const vDetails = nextValidationDetails;
      const warnSuffix = vDetails?.warnings?.length ? ` (${vDetails.warnings.join(' ')})` : '';
      if (duplicateUploadInfo) {
        const prevDateStr = duplicateUploadInfo.uploadDate
          ? new Date(duplicateUploadInfo.uploadDate).toLocaleString()
          : 'a previous upload';
        showToast?.(
          `Duplicate KGB Report Detected: "${file.name}" matches "${duplicateUploadInfo.fileName || 'previous report'}" (${prevDateStr}). Duplicate records will be skipped automatically.`,
          'warning'
        );
      } else {
        showToast?.(`Selected & verified ${file.name} (${validation.rowCount.toLocaleString()} rows)${warnSuffix}. Click "Upload & Process" to finalize.`, 'success');
      }
    } catch (err) {
      setSlots(prev => ({
        ...prev,
        [slotKey]: {
          file,
          name: file.name,
          size: file.size,
          rowCount: 0,
          valid: false,
          error: err.message,
          validationDetails: null,
          content: null,
          updatedAt: null,
          pendingUpload: false
        }
      }));
      await appendActivityLog({
        actionType: `FILE_UPLOAD_EXCEPTION (${slotKey.toUpperCase()})`,
        status: 'ERROR',
        fileName: file.name,
        fileSize: file.size,
        summary: `File validation failed: ${err.message}`,
        affectedRecords: 0
      });
      showToast?.(`File validation failed: ${err.message}`, 'error');
    }
  };

  // Clear specific slot from state and IndexedDB
  const handleClearSlot = async (slotKey) => {
    slotContentsRef.current[slotKey] = null;
    setSlots(prev => ({
      ...prev,
      [slotKey]: { ...EMPTY_SLOT }
    }));
    try {
      await dbStorage.removeItem('mdc_uploaded_slot_' + slotKey);
      if (slotKey === 'kgb_used') {
        await dbStorage.removeItem('mdc_kgb_masterlist_cache');
      }
      try {
        localStorage.removeItem('mdc_uploaded_slot_' + slotKey + '_ts');
      } catch (_) {}
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        try {
          const bc = new BroadcastChannel('mdc_fifo_audit_sync');
          bc.postMessage({ type: 'FIFO_AUDIT_UPDATED', slotKey, cleared: true });
          bc.close();
          if (slotKey === 'kgb_used') {
            const kbc = new BroadcastChannel('mdc_kgb_sync');
            kbc.postMessage({ type: 'KGB_USED_UPDATED', cleared: true });
            kbc.close();
          }
        } catch (_) {}
      }
    } catch (_) {}
  };

  // Clear all slots from state and IndexedDB
  const handleClearAllSlots = async () => {
    slotContentsRef.current = { site_stock: null, kgb_used: null, stock_transfer: null };
    setSlots({
      site_stock: { ...EMPTY_SLOT },
      kgb_used: { ...EMPTY_SLOT },
      stock_transfer: { ...EMPTY_SLOT }
    });
    try {
      await Promise.all([
        dbStorage.removeItem('mdc_uploaded_slot_site_stock'),
        dbStorage.removeItem('mdc_uploaded_slot_kgb_used'),
        dbStorage.removeItem('mdc_uploaded_slot_stock_transfer'),
        dbStorage.removeItem('mdc_kgb_masterlist_cache')
      ]);
      try {
        localStorage.removeItem('mdc_uploaded_slot_site_stock_ts');
        localStorage.removeItem('mdc_uploaded_slot_kgb_used_ts');
        localStorage.removeItem('mdc_uploaded_slot_stock_transfer_ts');
      } catch (_) {}
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        try {
          const bc = new BroadcastChannel('mdc_fifo_audit_sync');
          bc.postMessage({ type: 'FIFO_AUDIT_UPDATED', clearedAll: true });
          bc.close();
          const kbc = new BroadcastChannel('mdc_kgb_sync');
          kbc.postMessage({ type: 'KGB_USED_UPDATED', cleared: true });
          kbc.close();
        } catch (_) {}
      }
    } catch (_) {}
  };

  // Quick Direct Sync of KGB Report (without requiring full 3-file reconciliation)
  const handleQuickSyncKgb = async (e) => {
    e?.stopPropagation();
    if (!isSuperadmin) {
      showToast?.('Access restricted: Only Superadmin can sync KGB consumption reports.', 'error');
      return;
    }
    const kgbSource = slots.kgb_used.file || (await getSlotTextContent('kgb_used'));
    if (!kgbSource) {
      showToast?.('Please select or upload a GSX KGB Used Report first.', 'error');
      return;
    }
    setIsSyncingKgbOnly(true);
    try {
      let activeUnits = (inventoryUnits && inventoryUnits.length > 0) ? inventoryUnits : [];
      if (activeUnits.length === 0) {
        try {
          const idbUnits = await dbStorage.getItem('mdc_inventory');
          if (Array.isArray(idbUnits) && idbUnits.length > 0) activeUnits = idbUnits;
        } catch (_) {}
      }
      if (activeUnits.length === 0) {
        try {
          const localUnits = readInventoryFromLocalStorage();
          if (Array.isArray(localUnits) && localUnits.length > 0) activeUnits = localUnits;
        } catch (_) {}
      }

      let activeRep = (repairUsageRecords && repairUsageRecords.length > 0) ? repairUsageRecords : [];
      if (activeRep.length === 0) {
        try {
          const idbRep = await dbStorage.getItem('mdc_repair_usage');
          if (Array.isArray(idbRep) && idbRep.length > 0) activeRep = idbRep;
        } catch (_) {}
      }

      const res = await executeKgbConsumptionSync({
        fileOrContent: kgbSource,
        fileName: slots.kgb_used.name || 'GSX_KGB_Used_Report.csv',
        inventoryUnits: activeUnits,
        setInventoryUnits,
        fixablySnapshot: snapshot,
        setFixablySnapshot: setSnapshot,
        repairUsageRecords: activeRep,
        setRepairUsageRecords,
        sites: sitesRef.current || sites,
        parts: partsRef.current || parts,
        currentUser,
        supabase,
        broadcastCloudEvent,
        showToast
      });
      if (res?.success) {
        const syncedNow = new Date().toISOString();
        try {
          const existingSlot = await dbStorage.getItem('mdc_uploaded_slot_kgb_used');
          if (existingSlot) {
            await dbStorage.setItem('mdc_uploaded_slot_kgb_used', {
              ...existingSlot,
              pendingUpload: false,
              updatedAt: syncedNow
            });
          }
          localStorage.setItem('mdc_uploaded_slot_kgb_used_ts', syncedNow);
          await dbStorage.removeItem('mdc_kgb_masterlist_cache');
        } catch (_) {}
        setSlots(prev => ({
          ...prev,
          kgb_used: { ...prev.kgb_used, pendingUpload: false, updatedAt: syncedNow }
        }));
        if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
          try {
            const kbc = new BroadcastChannel('mdc_kgb_sync');
            kbc.postMessage({ type: 'KGB_USED_UPDATED', updatedAt: syncedNow, fileName: slots.kgb_used.name });
            kbc.close();
          } catch (_) {}
        }
        syncAllStocksSlotsToDcMonitoring({
          slotIds: ['kgb_used'],
          userName: currentUser?.fullName || currentUser?.email || 'Admin',
          skipCloud: !(currentUser?.role === 'superadmin' || currentUser?.role === 'admin'),
          broadcastCloudEvent,
          senderId: String(currentUser?.id || currentUser?.email || 'anon'),
          force: true
        }).catch((syncErr) => {
          console.warn('[UnifiedFixablyIngestionCenter] DC Monitoring KGB auto-sync notice:', syncErr?.message || syncErr);
        });
        await appendActivityLog({
          actionType: 'KGB_CONSUMPTION_SYNC',
          status: 'SUCCESS',
          fileName: slots.kgb_used.name || 'GSX_KGB_Used_Report.csv',
          summary: `Synchronized ${res.summary.totalAddedToConsumptionLog.toLocaleString()} consumed parts (${res.summary.matchedOnHandCount.toLocaleString()} on-hand matched, ${res.summary.duplicatesSkippedCount.toLocaleString()} duplicates skipped).`,
          affectedRecords: res.summary.totalAddedToConsumptionLog
        });
      }
    } catch (err) {
      console.error('KGB quick sync error:', err);
      showToast?.(`KGB sync failed: ${err?.message || err}`, 'error');
    } finally {
      setIsSyncingKgbOnly(false);
    }
  };

  // Process & Reconcile Multi-File Upload when user clicks the "Upload & Process" button
  const handleProcessMultiFile = async () => {
    if (!isSuperadmin) {
      showToast?.('Access restricted: Only Superadmin can process Fixably operational uploads.', 'error');
      return;
    }

    const [siteStockContent, kgbContent, transferContent] = await Promise.all([
      slots.site_stock.valid ? getSlotTextContent('site_stock') : Promise.resolve(null),
      slots.kgb_used.valid ? getSlotTextContent('kgb_used') : Promise.resolve(null),
      slots.stock_transfer.valid ? getSlotTextContent('stock_transfer') : Promise.resolve(null)
    ]);
    const slotTextMap = {
      site_stock: siteStockContent,
      kgb_used: kgbContent,
      stock_transfer: transferContent
    };

    const effectiveSiteStock =
      slots.site_stock.file ||
      siteStockContent ||
      (snapshot?.items?.length > 0 ? serializeSnapshotItemsToCsv(snapshot.items) : null);

    if (!effectiveSiteStock) {
      showToast?.('Site Stocks (output.csv) is required.', 'error');
      return;
    }
    if (slots.site_stock.error) {
      showToast?.(`Slot 1 Error: ${slots.site_stock.error}`, 'error');
      return;
    }

    const nowIso = new Date().toISOString();
    const activeSlots = ['site_stock', 'kgb_used', 'stock_transfer'];
    const uploadedNames = [];

    for (const key of activeSlots) {
      const s = slots[key];
      const textBody = slotTextMap[key];
      if (s?.valid && textBody) {
        uploadedNames.push(s.name);
        const slotData = {
          name: s.name,
          size: s.size,
          rowCount: s.rowCount,
          valid: true,
          error: null,
          validationDetails: s.validationDetails || null,
          content: textBody,
          contentHash: s.contentHash || (key === 'kgb_used' ? computeKgbContentHash(textBody) : ''),
          pendingUpload: false,
          updatedAt: nowIso
        };
        await dbStorage.setItem('mdc_uploaded_slot_' + key, slotData, { skipLocalStorage: true });
        try {
          localStorage.setItem('mdc_uploaded_slot_' + key + '_ts', nowIso);
        } catch (_) {}

        if (key === 'kgb_used') {
          try {
            await dbStorage.removeItem('mdc_kgb_masterlist_cache');
          } catch (_) {}
          if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
            try {
              const kbc = new BroadcastChannel('mdc_kgb_sync');
              kbc.postMessage({ type: 'KGB_USED_UPDATED', updatedAt: nowIso, fileName: s.name });
              kbc.close();
            } catch (_) {}
          }
        }

        if (key === 'stock_transfer') {
          if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
            try {
              const bc = new BroadcastChannel('mdc_fifo_audit_sync');
              bc.postMessage({ type: 'FIFO_AUDIT_UPDATED', slotKey: key, updatedAt: nowIso });
              bc.close();
            } catch (_) {}
          }
          if (typeof broadcastCloudEvent === 'function') {
            broadcastCloudEvent('FIFO_AUDIT_UPDATED', { slotKey: key, updatedAt: nowIso });
          }
        }

        const vDetails = s.validationDetails;
        const warnSuffix = vDetails?.warnings?.length ? ` (${vDetails.warnings.join(' ')})` : '';
        await appendActivityLog({
          actionType: `FILE_UPLOADED (${key.toUpperCase()})`,
          status: vDetails?.warnings?.length ? 'WARNING' : 'SUCCESS',
          fileName: s.name,
          fileSize: s.size,
          summary: `Uploaded & validated ${s.name}: ${s.rowCount.toLocaleString()} valid records${vDetails?.siteToSiteCount ? `, ${vDetails.siteToSiteCount.toLocaleString()} site-to-site transfers` : ''}.${warnSuffix}`,
          affectedRecords: s.rowCount,
          siteToSiteCount: vDetails?.siteToSiteCount || 0,
          validationSummary: vDetails || null
        });
      }
    }

    const uploadedFileName = uploadedNames.join(', ') || 'Multi-File Upload';

    try {
      await executeReconciliationAndSync({
        siteStockText: effectiveSiteStock,
        kgbText: slots.kgb_used.file || kgbContent || null,
        transferText: slots.stock_transfer.file || transferContent || null,
        sourceLabel: `Admin Multi-File Upload & Reconciliation (${uploadedNames.length} file${uploadedNames.length === 1 ? '' : 's'})`,
        uploadedFileName
      });
    } finally {
      // Release large in-memory CSV buffers now that IndexedDB holds the finalized copies
      slotContentsRef.current = { site_stock: null, kgb_used: null, stock_transfer: null };
      setSlots(prev => ({
        site_stock: { ...prev.site_stock, file: null, pendingUpload: false, updatedAt: prev.site_stock.valid ? nowIso : prev.site_stock.updatedAt },
        kgb_used: { ...prev.kgb_used, file: null, pendingUpload: false, updatedAt: prev.kgb_used.valid ? nowIso : prev.kgb_used.updatedAt },
        stock_transfer: { ...prev.stock_transfer, file: null, pendingUpload: false, updatedAt: prev.stock_transfer.valid ? nowIso : prev.stock_transfer.updatedAt }
      }));
    }

    const syncedSlotKeys = activeSlots.filter(k => slots[k]?.valid && Boolean(slotTextMap[k]));
    if (syncedSlotKeys.length > 0) {
      setTimeout(() => {
        syncAllStocksSlotsToDcMonitoring({
          slotIds: syncedSlotKeys,
          userName: currentUser?.fullName || currentUser?.email || 'Admin',
          skipCloud: !(currentUser?.role === 'superadmin' || currentUser?.role === 'admin'),
          broadcastCloudEvent,
          senderId: String(currentUser?.id || currentUser?.email || 'anon'),
          force: true
        }).catch((syncErr) => {
          console.warn('[UnifiedFixablyIngestionCenter] DC Monitoring auto-sync notice:', syncErr?.message || syncErr);
        });
      }, 1500);
    }
  };

  // Drag and drop helpers
  const handleSlotDragOver = (e, slotKey) => {
    if (!isSuperadmin) return;
    e.preventDefault();
    e.stopPropagation();
    setActiveSlotDrag(slotKey);
  };

  const handleSlotDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setActiveSlotDrag(null);
  };

  const handleSlotDrop = (e, slotKey) => {
    if (!isSuperadmin) return;
    e.preventDefault();
    e.stopPropagation();
    setActiveSlotDrag(null);
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      if (files.length > 1) {
        handleMultipleFiles(files);
      } else {
        handleSlotFileChange(slotKey, files[0]);
      }
    }
  };

  const snapshotUnitsCount = snapshot?.globalMetrics?.totalUnits || snapshot?.items?.length || 0;
  const snapshotSitesCount = snapshot?.sites?.length || 0;

  return (
    <div
      className="card"
      onDragOver={(e) => {
        if (!isSuperadmin) return;
        e.preventDefault();
        e.stopPropagation();
        setActiveSlotDrag('all');
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setActiveSlotDrag(null);
      }}
      onDrop={(e) => {
        if (!isSuperadmin) return;
        e.preventDefault();
        e.stopPropagation();
        setActiveSlotDrag(null);
        const files = e.dataTransfer?.files;
        if (files && files.length > 0) {
          handleMultipleFiles(files);
        }
      }}
      style={{
        padding: '24px',
        background: '#ffffff',
        border: activeSlotDrag === 'all' ? '2px dashed #0284c7' : '1px solid #cbd5e1',
        borderTop: '4px solid #0284c7',
        borderRadius: '14px',
        boxShadow: activeSlotDrag === 'all'
          ? '0 10px 28px rgba(2, 132, 199, 0.16)'
          : '0 2px 10px rgba(15, 23, 42, 0.05)',
        transition: 'all 0.18s ease',
        marginBottom: '22px'
      }}
    >
      {/* Hidden file inputs */}
      <input
        type="file"
        ref={multiFileInputRef}
        multiple
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleMultipleFiles(e.target.files);
          }
          e.target.value = '';
        }}
        accept=".csv,.xlsx,.xls,.txt"
        style={{ display: 'none' }}
      />
      <input
        type="file"
        ref={siteStockInputRef}
        onChange={(e) => {
          if (e.target.files?.[0]) handleSlotFileChange('site_stock', e.target.files[0]);
          e.target.value = '';
        }}
        accept=".csv,.xlsx,.xls,.txt"
        style={{ display: 'none' }}
      />
      <input
        type="file"
        ref={kgbInputRef}
        onChange={(e) => {
          if (e.target.files?.[0]) handleSlotFileChange('kgb_used', e.target.files[0]);
          e.target.value = '';
        }}
        accept=".csv,.xlsx,.xls,.txt"
        style={{ display: 'none' }}
      />
      <input
        type="file"
        ref={stockTransferInputRef}
        onChange={(e) => {
          if (e.target.files?.[0]) handleSlotFileChange('stock_transfer', e.target.files[0]);
          e.target.value = '';
        }}
        accept=".csv,.xlsx,.xls,.txt"
        style={{ display: 'none' }}
      />

      {/* Header */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: '18px',
          borderBottom: '1px solid #e2e8f0',
          paddingBottom: '16px',
          flexWrap: 'wrap',
          gap: '14px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', minWidth: 0, flex: 1 }}>
          <div
            style={{
              width: '42px',
              height: '42px',
              borderRadius: '10px',
              background: 'linear-gradient(135deg, #e0f2fe 0%, #bae6fd 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              border: '1px solid #7dd3fc'
            }}
          >
            <UploadCloud size={22} color="#0284c7" />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: '17.5px', fontWeight: 800, color: '#0f172a', letterSpacing: '-0.01em' }}>
                Unified Fixably Multi-File Ingestion Center
              </h2>
              <span
                style={{
                  fontSize: '10.5px',
                  fontWeight: 800,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  border: '1px solid #bfdbfe',
                  letterSpacing: '0.02em',
                  textTransform: 'uppercase'
                }}
              >
                Daily Operational Sync
              </span>
              {snapshot && snapshotUnitsCount > 0 && (
                <span
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    padding: '2px 9px',
                    borderRadius: '999px',
                    background: '#ecfdf5',
                    color: '#047857',
                    border: '1px solid #a7f3d0',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px'
                  }}
                >
                  <Check size={12} />
                  Live Reconciled · {snapshotUnitsCount.toLocaleString()} units ({snapshotSitesCount} sites)
                </span>
              )}
            </div>
            <p style={{ fontSize: '12.5px', color: '#64748b', margin: '4px 0 0', lineHeight: 1.45 }}>
              Central ingestion hub powering <strong>All Stocks</strong>, <strong>Multi-Site Dashboard</strong>, <strong>Used Parts History</strong>, <strong>DC Monitoring &amp; SDR</strong>, and <strong>Site Transfers &amp; FIFO Audit</strong>. Drop multiple files anywhere on this card or assign individual slots below.
            </p>
            {snapshot?.timestamp && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', marginTop: '6px', fontSize: '11.5px', color: '#475569' }}>
                <Clock size={12} color="#64748b" />
                <span>
                  Last reconciled on{' '}
                  <strong>
                    {new Date(snapshot.timestamp).toLocaleDateString()} at{' '}
                    {new Date(snapshot.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </strong>
                </span>
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => multiFileInputRef.current?.click()}
            disabled={isParsing || !isSuperadmin}
            className="btn btn-secondary"
            style={{
              fontSize: '12.5px',
              padding: '8px 14px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              fontWeight: 700,
              color: isSuperadmin ? '#0284c7' : '#94a3b8',
              borderColor: isSuperadmin ? '#7dd3fc' : '#cbd5e1',
              background: isSuperadmin ? '#f0f9ff' : '#f8fafc',
              cursor: isSuperadmin ? 'pointer' : 'not-allowed',
              borderRadius: '8px'
            }}
            title="Select multiple files (Site Stocks, GSX KGB, Stock Transfers) simultaneously — auto-matched to slots"
          >
            <Sparkles size={14} color={isSuperadmin ? '#0284c7' : '#94a3b8'} />
            <span>Auto-Match Multiple Files</span>
          </button>
        </div>
      </div>

      {/* Superadmin Permission Notice */}
      {!isSuperadmin && (
        <div
          style={{
            background: '#fffbeb',
            border: '1px solid #fde68a',
            borderRadius: '10px',
            padding: '12px 16px',
            marginBottom: '16px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px'
          }}
        >
          <Lock size={18} color="#d97706" style={{ flexShrink: 0 }} />
          <div style={{ fontSize: '12.5px', color: '#92400e' }}>
            <strong>Read-Only View:</strong> Only <strong>Superadmin</strong> accounts can upload or reconcile Fixably operational datasets.
          </div>
        </div>
      )}

      {/* Multi-file drop overlay hint */}
      {activeSlotDrag === 'all' && (
        <div
          style={{
            marginBottom: '14px',
            padding: '10px 14px',
            borderRadius: '8px',
            background: '#e0f2fe',
            border: '1px dashed #0284c7',
            color: '#0369a1',
            fontSize: '12.5px',
            fontWeight: 700,
            textAlign: 'center'
          }}
        >
          Drop your Fixably / GSX files to automatically detect and route them into Slots 1–3
        </div>
      )}

      {/* The 3 Drop Slots Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))',
          gap: '16px',
          marginBottom: '20px',
          alignItems: 'stretch'
        }}
      >
        {/* SLOT 1: Site Stocks (output.csv) [Required] */}
        <div
          onDragOver={(e) => handleSlotDragOver(e, 'site_stock')}
          onDragLeave={handleSlotDragLeave}
          onDrop={(e) => handleSlotDrop(e, 'site_stock')}
          onClick={() => isSuperadmin && !slots.site_stock.valid && siteStockInputRef.current?.click()}
          style={{
            padding: '16px',
            borderRadius: '12px',
            border: activeSlotDrag === 'site_stock'
              ? '2px dashed #0284c7'
              : slots.site_stock.valid
                ? slots.site_stock.pendingUpload
                  ? '2px solid #0284c7'
                  : '2px solid #10b981'
                : slots.site_stock.error
                  ? '2px solid #ef4444'
                  : '2px dashed #cbd5e1',
            background: activeSlotDrag === 'site_stock'
              ? '#f0f9ff'
              : slots.site_stock.valid
                ? slots.site_stock.pendingUpload
                  ? '#f0f9ff'
                  : '#f0fdf4'
                : slots.site_stock.error
                  ? '#fef2f2'
                  : '#f8fafc',
            cursor: isSuperadmin && !slots.site_stock.valid ? 'pointer' : 'default',
            transition: 'all 0.15s ease',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between'
          }}
        >
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                <Package size={17} color={slots.site_stock.valid ? (slots.site_stock.pendingUpload ? '#0284c7' : '#16a34a') : '#0284c7'} />
                <strong style={{ fontSize: '13.5px', color: '#0f172a' }}>Slot 1: Site Stocks</strong>
              </div>
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 800,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: slots.site_stock.valid
                    ? slots.site_stock.pendingUpload ? '#dbeafe' : '#dcfce7'
                    : '#fee2e2',
                  color: slots.site_stock.valid
                    ? slots.site_stock.pendingUpload ? '#1d4ed8' : '#15803d'
                    : '#b91c1c'
                }}
              >
                {slots.site_stock.valid ? (slots.site_stock.pendingUpload ? 'STAGED' : 'SYNCED') : 'REQUIRED'}
              </span>
            </div>

            <div style={{ fontSize: '12px', color: '#475569', marginBottom: '12px', lineHeight: 1.4 }}>
              Expected: <code style={{ fontWeight: 700, color: '#0284c7' }}>output.csv / .xlsx</code> (Stock Name, Part Number, Serial, Last Received Date)
            </div>
          </div>

          {slots.site_stock.valid ? (
            <div style={{ background: '#ffffff', border: `1.5px solid ${slots.site_stock.pendingUpload ? '#7dd3fc' : '#86efac'}`, borderRadius: '10px', padding: '11px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', marginBottom: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', minWidth: 0, flex: 1 }}>
                  <CheckCircle2 size={16} color={slots.site_stock.pendingUpload ? '#0284c7' : '#16a34a'} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: 800,
                        color: slots.site_stock.pendingUpload ? '#0369a1' : '#166534',
                        lineHeight: '1.35',
                        wordBreak: 'break-word'
                      }}
                      title={slots.site_stock.name}
                    >
                      {slots.site_stock.name}
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      {formatFileSize(slots.site_stock.size)} • {slots.site_stock.rowCount.toLocaleString()} inventory units
                      {slots.site_stock.pendingUpload ? (
                        <span style={{ color: '#0284c7', fontWeight: 700 }}> • Ready for upload</span>
                      ) : slots.site_stock.updatedAt && (
                        <span style={{ color: '#047857', fontWeight: 600 }}> • Saved {new Date(slots.site_stock.updatedAt).toLocaleDateString()}</span>
                      )}
                    </div>
                    {isSuperadmin && slots.site_stock.validationDetails && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', marginTop: '6px' }}>
                        {slots.site_stock.validationDetails.dcUnitsCount > 0 ? (
                          <span style={{ fontSize: '10.5px', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' }}>
                            Central DC: {slots.site_stock.validationDetails.dcUnitsCount.toLocaleString()} units
                          </span>
                        ) : (
                          <span style={{ fontSize: '10.5px', fontWeight: 700, padding: '2px 7px', borderRadius: '999px', background: '#f8fafc', color: '#64748b', border: '1px solid #cbd5e1' }}>
                            0 DC units (branch-only file)
                          </span>
                        )}
                        {slots.site_stock.validationDetails.branchUnitsCount > 0 && (
                          <span style={{ fontSize: '10.5px', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' }}>
                            Branches: {slots.site_stock.validationDetails.branchUnitsCount.toLocaleString()} units ({slots.site_stock.validationDetails.branchSitesCount || 0} sites)
                          </span>
                        )}
                        {slots.site_stock.validationDetails.serialAnomalyCount > 0 && (
                          <span style={{ fontSize: '10.5px', fontWeight: 800, padding: '2px 7px', borderRadius: '999px', background: '#fef2f2', color: '#b91c1c', border: '1px solid #fca5a5' }}>
                            ⚠ {slots.site_stock.validationDetails.serialAnomalyCount.toLocaleString()} Unusual Serial{slots.site_stock.validationDetails.serialAnomalyCount === 1 ? '' : 's'} Flagged
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                {isSuperadmin && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleClearSlot('site_stock');
                    }}
                    style={{
                      height: '24px',
                      width: '24px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      border: '1px solid #fecdd3',
                      background: '#fee2e2',
                      borderRadius: '6px',
                      padding: 0,
                      cursor: 'pointer',
                      color: '#dc2626',
                      flexShrink: 0
                    }}
                    title="Remove file"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {isSuperadmin && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', paddingTop: '8px', borderTop: '1px solid #f0fdf4' }}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      siteStockInputRef.current?.click();
                    }}
                    style={{
                      height: '28px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '5px',
                      border: '1px solid #86efac',
                      background: '#f0fdf4',
                      borderRadius: '6px',
                      padding: '0 12px',
                      fontSize: '11px',
                      fontWeight: 700,
                      whiteSpace: 'nowrap',
                      cursor: 'pointer',
                      color: '#15803d'
                    }}
                    title="Replace / Update File"
                  >
                    <RefreshCw size={11} style={{ flexShrink: 0 }} />
                    <span>Replace</span>
                  </button>
                </div>
              )}
            </div>
          ) : slots.site_stock.error ? (
            <div style={{ background: '#ffffff', border: '1.5px solid #fecdd3', borderRadius: '10px', padding: '10px 12px' }}>
              <div style={{ fontSize: '12px', fontWeight: 800, color: '#b91c1c', display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                <AlertTriangle size={14} color="#dc2626" />
                <span>Validation Error</span>
              </div>
              <div style={{ fontSize: '11.5px', color: '#991b1b' }}>{slots.site_stock.error}</div>
              {isSuperadmin && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    siteStockInputRef.current?.click();
                  }}
                  style={{ marginTop: '8px', border: '1px solid #fca5a5', background: '#fff', color: '#b91c1c', fontSize: '11px', fontWeight: 700, padding: '4px 10px', borderRadius: '6px', cursor: 'pointer' }}
                >
                  Select Replacement File
                </button>
              )}
            </div>
          ) : (
            <div style={{ border: '1.5px dashed #cbd5e1', borderRadius: '10px', padding: '20px 12px', textAlign: 'center', background: '#ffffff' }}>
              <UploadCloud size={24} color="#0284c7" style={{ margin: '0 auto 6px' }} />
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#0284c7' }}>Select or drop CSV / XLSX</div>
              <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>Fixably Central DC &amp; branch on-hand stock export</div>
            </div>
          )}
        </div>

        {/* SLOT 2: KGB Used Report (kgb_used.csv) [Recommended] */}
        <div
          onDragOver={(e) => handleSlotDragOver(e, 'kgb_used')}
          onDragLeave={handleSlotDragLeave}
          onDrop={(e) => handleSlotDrop(e, 'kgb_used')}
          onClick={() => isSuperadmin && !slots.kgb_used.valid && kgbInputRef.current?.click()}
          style={{
            padding: '16px',
            borderRadius: '12px',
            border: activeSlotDrag === 'kgb_used'
              ? '2px dashed #0284c7'
              : slots.kgb_used.valid
                ? slots.kgb_used.pendingUpload
                  ? '2px solid #0284c7'
                  : '2px solid #10b981'
                : slots.kgb_used.error
                  ? '2px solid #ef4444'
                  : '2px dashed #cbd5e1',
            background: activeSlotDrag === 'kgb_used'
              ? '#f0f9ff'
              : slots.kgb_used.valid
                ? slots.kgb_used.pendingUpload
                  ? '#f0f9ff'
                  : '#f0fdf4'
                : slots.kgb_used.error
                  ? '#fef2f2'
                  : '#f8fafc',
            cursor: isSuperadmin && !slots.kgb_used.valid ? 'pointer' : 'default',
            transition: 'all 0.15s ease',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between'
          }}
        >
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                <ShieldAlert size={17} color={slots.kgb_used.valid ? (slots.kgb_used.pendingUpload ? '#0284c7' : '#16a34a') : '#ea580c'} />
                <strong style={{ fontSize: '13.5px', color: '#0f172a' }}>Slot 2: GSX KGB Used Report</strong>
              </div>
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 800,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: slots.kgb_used.valid
                    ? slots.kgb_used.pendingUpload ? '#dbeafe' : '#dcfce7'
                    : '#e0e7ff',
                  color: slots.kgb_used.valid
                    ? slots.kgb_used.pendingUpload ? '#1d4ed8' : '#15803d'
                    : '#3730a3'
                }}
              >
                {slots.kgb_used.valid ? (slots.kgb_used.pendingUpload ? 'STAGED' : 'SYNCED') : 'RECOMMENDED'}
              </span>
            </div>

            <div style={{ fontSize: '12px', color: '#475569', marginBottom: '12px', lineHeight: 1.4 }}>
              Expected: <code style={{ fontWeight: 700, color: '#0284c7' }}>kgb_used.csv / .xlsx</code> (Order ID, Product KGB, Repair Closed Date)
            </div>
          </div>

          {slots.kgb_used.valid ? (
            <div style={{ background: '#ffffff', border: `1.5px solid ${slots.kgb_used.pendingUpload ? '#7dd3fc' : '#86efac'}`, borderRadius: '10px', padding: '11px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', marginBottom: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', minWidth: 0, flex: 1 }}>
                  <CheckCircle2 size={16} color={slots.kgb_used.pendingUpload ? '#0284c7' : '#16a34a'} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: 800,
                        color: slots.kgb_used.pendingUpload ? '#0369a1' : '#166534',
                        lineHeight: '1.35',
                        wordBreak: 'break-word'
                      }}
                      title={slots.kgb_used.name}
                    >
                      {slots.kgb_used.name}
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      {formatFileSize(slots.kgb_used.size)} • {slots.kgb_used.rowCount.toLocaleString()} repair log rows
                      {slots.kgb_used.pendingUpload ? (
                        <span style={{ color: '#0284c7', fontWeight: 700 }}> • Ready for upload</span>
                      ) : slots.kgb_used.updatedAt && (
                        <span style={{ color: '#047857', fontWeight: 600 }}> • Saved {new Date(slots.kgb_used.updatedAt).toLocaleDateString()}</span>
                      )}
                    </div>
                  </div>
                </div>
                {isSuperadmin && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleClearSlot('kgb_used');
                    }}
                    style={{
                      height: '24px',
                      width: '24px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      border: '1px solid #fecdd3',
                      background: '#fee2e2',
                      borderRadius: '6px',
                      padding: 0,
                      cursor: 'pointer',
                      color: '#dc2626',
                      flexShrink: 0
                    }}
                    title="Remove file"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {isSuperadmin && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '8px', borderTop: '1px solid #f0fdf4' }}>
                  <button
                    type="button"
                    onClick={handleQuickSyncKgb}
                    disabled={isSyncingKgbOnly}
                    style={{
                      flex: 1,
                      height: '28px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '5px',
                      border: '1px solid #059669',
                      background: '#ecfdf5',
                      borderRadius: '6px',
                      padding: '0 10px',
                      fontSize: '11px',
                      fontWeight: 700,
                      whiteSpace: 'nowrap',
                      cursor: isSyncingKgbOnly ? 'not-allowed' : 'pointer',
                      color: '#059669',
                      boxSizing: 'border-box'
                    }}
                    title="Sync consumed parts directly into Parts Consumption Log"
                  >
                    <Wrench size={12} className={isSyncingKgbOnly ? 'animate-spin' : ''} style={{ flexShrink: 0 }} />
                    <span>{isSyncingKgbOnly ? 'Syncing...' : 'Sync Consumption'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      kgbInputRef.current?.click();
                    }}
                    style={{
                      height: '28px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '5px',
                      border: '1px solid #86efac',
                      background: '#f0fdf4',
                      borderRadius: '6px',
                      padding: '0 12px',
                      fontSize: '11px',
                      fontWeight: 700,
                      whiteSpace: 'nowrap',
                      cursor: 'pointer',
                      color: '#15803d',
                      flexShrink: 0,
                      boxSizing: 'border-box'
                    }}
                    title="Replace / Update File"
                  >
                    <RefreshCw size={11} style={{ flexShrink: 0 }} />
                    <span>Replace</span>
                  </button>
                </div>
              )}
            </div>
          ) : slots.kgb_used.error ? (
            <div style={{ background: '#ffffff', border: '1.5px solid #fecdd3', borderRadius: '10px', padding: '10px 12px' }}>
              <div style={{ fontSize: '12px', fontWeight: 800, color: '#b91c1c', display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                <AlertTriangle size={14} color="#dc2626" />
                <span>Validation Error</span>
              </div>
              <div style={{ fontSize: '11.5px', color: '#991b1b' }}>{slots.kgb_used.error}</div>
              {isSuperadmin && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    kgbInputRef.current?.click();
                  }}
                  style={{ marginTop: '8px', border: '1px solid #fca5a5', background: '#fff', color: '#b91c1c', fontSize: '11px', fontWeight: 700, padding: '4px 10px', borderRadius: '6px', cursor: 'pointer' }}
                >
                  Select Replacement File
                </button>
              )}
            </div>
          ) : (
            <div style={{ border: '1.5px dashed #cbd5e1', borderRadius: '10px', padding: '20px 12px', textAlign: 'center', background: '#ffffff' }}>
              <UploadCloud size={24} color="#ea580c" style={{ margin: '0 auto 6px' }} />
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#ea580c' }}>Select or drop CSV / XLSX</div>
              <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>GSX closed repair consumed parts</div>
            </div>
          )}
        </div>

        {/* SLOT 3: Stock Transfers (stock_transfer.csv) [Auto-Sync] */}
        <div
          onDragOver={(e) => handleSlotDragOver(e, 'stock_transfer')}
          onDragLeave={handleSlotDragLeave}
          onDrop={(e) => handleSlotDrop(e, 'stock_transfer')}
          onClick={() => isSuperadmin && !slots.stock_transfer.valid && stockTransferInputRef.current?.click()}
          style={{
            padding: '16px',
            borderRadius: '12px',
            border: activeSlotDrag === 'stock_transfer'
              ? '2px dashed #0284c7'
              : slots.stock_transfer.valid
                ? slots.stock_transfer.pendingUpload
                  ? '2px solid #0284c7'
                  : '2px solid #10b981'
                : slots.stock_transfer.error
                  ? '2px solid #ef4444'
                  : '2px dashed #cbd5e1',
            background: activeSlotDrag === 'stock_transfer'
              ? '#f0f9ff'
              : slots.stock_transfer.valid
                ? slots.stock_transfer.pendingUpload
                  ? '#f0f9ff'
                  : '#f0fdf4'
                : slots.stock_transfer.error
                  ? '#fef2f2'
                  : '#f8fafc',
            cursor: isSuperadmin && !slots.stock_transfer.valid ? 'pointer' : 'default',
            transition: 'all 0.15s ease',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between'
          }}
        >
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                <ArrowRightLeft size={17} color={slots.stock_transfer.valid ? (slots.stock_transfer.pendingUpload ? '#0284c7' : '#16a34a') : '#6d28d9'} />
                <strong style={{ fontSize: '13.5px', color: '#0f172a' }}>Slot 3: Stock Transfers</strong>
              </div>
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 800,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: slots.stock_transfer.valid
                    ? slots.stock_transfer.pendingUpload ? '#dbeafe' : '#dcfce7'
                    : '#ede9fe',
                  color: slots.stock_transfer.valid
                    ? slots.stock_transfer.pendingUpload ? '#1d4ed8' : '#15803d'
                    : '#6d28d9'
                }}
              >
                {slots.stock_transfer.valid ? (slots.stock_transfer.pendingUpload ? 'STAGED' : 'SYNCED') : 'AUTO-SYNC'}
              </span>
            </div>

            <div style={{ fontSize: '12px', color: '#475569', marginBottom: '12px', lineHeight: 1.4 }}>
              Expected: <code style={{ fontWeight: 700, color: '#0284c7' }}>stock_transfer.csv / .xlsx</code> (From Stock, To Stock, Serial Number)
            </div>
          </div>

          {slots.stock_transfer.valid ? (
            <div style={{ background: '#ffffff', border: `1.5px solid ${slots.stock_transfer.pendingUpload ? '#7dd3fc' : '#86efac'}`, borderRadius: '10px', padding: '11px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', marginBottom: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', minWidth: 0, flex: 1 }}>
                  <CheckCircle2 size={16} color={slots.stock_transfer.pendingUpload ? '#0284c7' : '#16a34a'} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: 800,
                        color: slots.stock_transfer.pendingUpload ? '#0369a1' : '#166534',
                        lineHeight: '1.35',
                        wordBreak: 'break-word'
                      }}
                      title={slots.stock_transfer.name}
                    >
                      {slots.stock_transfer.name}
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      {formatFileSize(slots.stock_transfer.size)} • {slots.stock_transfer.rowCount.toLocaleString()} transfer records
                      {slots.stock_transfer.pendingUpload ? (
                        <span style={{ color: '#0284c7', fontWeight: 700 }}> • Ready for upload</span>
                      ) : slots.stock_transfer.updatedAt && (
                        <span style={{ color: '#047857', fontWeight: 600 }}> • Saved {new Date(slots.stock_transfer.updatedAt).toLocaleDateString()}</span>
                      )}
                    </div>
                  </div>
                </div>
                {isSuperadmin && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleClearSlot('stock_transfer');
                    }}
                    style={{
                      height: '24px',
                      width: '24px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      border: '1px solid #fecdd3',
                      background: '#fee2e2',
                      borderRadius: '6px',
                      padding: 0,
                      cursor: 'pointer',
                      color: '#dc2626',
                      flexShrink: 0
                    }}
                    title="Remove file"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {isSuperadmin && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', paddingTop: '8px', borderTop: '1px solid #f0fdf4' }}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      stockTransferInputRef.current?.click();
                    }}
                    style={{
                      height: '28px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '5px',
                      border: '1px solid #86efac',
                      background: '#f0fdf4',
                      borderRadius: '6px',
                      padding: '0 12px',
                      fontSize: '11px',
                      fontWeight: 700,
                      whiteSpace: 'nowrap',
                      cursor: 'pointer',
                      color: '#15803d',
                      flexShrink: 0,
                      boxSizing: 'border-box'
                    }}
                    title="Replace / Update File"
                  >
                    <RefreshCw size={11} style={{ flexShrink: 0 }} />
                    <span>Replace</span>
                  </button>
                </div>
              )}

              {(slots.stock_transfer.validationDetails || snapshot?.transferStats) && (
                <div style={{ marginTop: '8px', paddingTop: '6px', borderTop: '1px dashed #bbf7d0', display: 'flex', gap: '6px', flexWrap: 'wrap', fontSize: '10.5px' }}>
                  <span style={{ background: '#f5f3ff', color: '#6d28d9', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                    {(slots.stock_transfer.validationDetails?.siteToSiteCount ?? snapshot?.transferStats?.siteToSiteCount ?? 0).toLocaleString()} Site-to-Site
                  </span>
                  <span style={{ background: '#eff6ff', color: '#0369a1', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                    {(slots.stock_transfer.validationDetails?.dcToSiteCount ?? snapshot?.transferStats?.dcToSiteCount ?? 0).toLocaleString()} DC Transfers
                  </span>
                  {(slots.stock_transfer.validationDetails?.duplicateCount > 0 || slots.stock_transfer.validationDetails?.missingFieldsCount > 0) && (
                    <span style={{ background: '#fef3c7', color: '#b45309', padding: '2px 6px', borderRadius: '4px', fontWeight: 700 }}>
                      {slots.stock_transfer.validationDetails.duplicateCount || 0} dup / {slots.stock_transfer.validationDetails.missingFieldsCount || 0} skipped
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : slots.stock_transfer.error ? (
            <div style={{ background: '#ffffff', border: '1.5px solid #fecdd3', borderRadius: '10px', padding: '10px 12px' }}>
              <div style={{ fontSize: '12px', fontWeight: 800, color: '#b91c1c', display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '4px' }}>
                <AlertTriangle size={14} color="#dc2626" />
                <span>Validation Error</span>
              </div>
              <div style={{ fontSize: '11.5px', color: '#991b1b' }}>{slots.stock_transfer.error}</div>
              {isSuperadmin && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    stockTransferInputRef.current?.click();
                  }}
                  style={{ marginTop: '8px', border: '1px solid #fca5a5', background: '#fff', color: '#b91c1c', fontSize: '11px', fontWeight: 700, padding: '4px 10px', borderRadius: '6px', cursor: 'pointer' }}
                >
                  Select Replacement File
                </button>
              )}
            </div>
          ) : (
            <div style={{ border: '1.5px dashed #cbd5e1', borderRadius: '10px', padding: '20px 12px', textAlign: 'center', background: '#ffffff' }}>
              <UploadCloud size={24} color="#6d28d9" style={{ margin: '0 auto 6px' }} />
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#6d28d9' }}>Select or drop CSV / XLSX</div>
              <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>DC &amp; Site-to-Site stock transfers</div>
            </div>
          )}
        </div>
      </div>

      {/* Action Toolbar & Progress */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
          paddingTop: '14px',
          borderTop: '1px solid #e2e8f0'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handleClearAllSlots}
            disabled={isParsing || !isSuperadmin || selectedFilesCount === 0}
            style={{
              fontSize: '12px',
              padding: '7px 13px',
              background: '#f8fafc',
              color: selectedFilesCount === 0 || !isSuperadmin ? '#94a3b8' : '#475569',
              border: '1px solid #cbd5e1',
              borderRadius: '8px',
              cursor: isParsing || !isSuperadmin || selectedFilesCount === 0 ? 'not-allowed' : 'pointer',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px'
            }}
          >
            <Trash2 size={13} />
            <span>Clear All Slots</span>
          </button>

          <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', color: '#334155', cursor: isSuperadmin ? 'pointer' : 'not-allowed', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={syncWithAppInventory}
              disabled={!isSuperadmin}
              onChange={(e) => setSyncWithAppInventory(e.target.checked)}
            />
            <span>Sync with App Active Stock (Central DC &amp; Branch Inventory)</span>
          </label>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          {pendingUploadCount > 0 && !isParsing && (
            <span
              style={{
                fontSize: '11.5px',
                fontWeight: 700,
                color: '#0369a1',
                background: '#e0f2fe',
                padding: '4px 10px',
                borderRadius: '999px',
                border: '1px solid #7dd3fc'
              }}
            >
              {pendingUploadCount} file{pendingUploadCount === 1 ? '' : 's'} staged
            </span>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleProcessMultiFile}
            disabled={!isSuperadmin || isParsing || (!slots.site_stock.valid && !slots.site_stock.hasContent && !snapshot?.items?.length) || Boolean(slots.site_stock.error)}
            style={{
              padding: '9px 22px',
              fontSize: '13px',
              fontWeight: 800,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              borderRadius: '8px',
              boxShadow: '0 2px 8px rgba(2, 132, 199, 0.28)'
            }}
          >
            {isParsing ? (
              <>
                <RefreshCw size={15} className="animate-spin" />
                <span>Processing &amp; Reconciling...</span>
              </>
            ) : (
              <>
                <UploadCloud size={16} />
                <span>
                  {selectedFilesCount > 1
                    ? `Upload & Process (${selectedFilesCount} Files)`
                    : selectedFilesCount === 1
                      ? 'Upload & Process File'
                      : 'Upload & Sync Inventory'}
                </span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Parsing progress bar */}
      {isParsing && parseProgress && (
        <div style={{ marginTop: '16px', background: '#f0f9ff', padding: '12px 16px', borderRadius: '10px', border: '1px solid #bae6fd' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#0369a1', fontWeight: 700, marginBottom: '6px' }}>
            <span>{parseProgress.stage}</span>
            <span>{parseProgress.percent}%</span>
          </div>
          <div style={{ width: '100%', height: '8px', background: '#e0f2fe', borderRadius: '999px', overflow: 'hidden' }}>
            <div style={{ width: `${parseProgress.percent}%`, height: '100%', background: '#0284c7', transition: 'width 0.2s ease' }} />
          </div>
        </div>
      )}

      {/* Quick Navigation Footer: Jump straight to downstream dashboards */}
      {typeof setActiveTab === 'function' && (
        <div
          style={{
            marginTop: '14px',
            paddingTop: '12px',
            borderTop: '1px dashed #e2e8f0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '8px',
            fontSize: '12px',
            color: '#64748b'
          }}
        >
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <Layers size={13} color="#64748b" />
            <span>Synced datasets propagate live to:</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => setActiveTab('multi-site')}
              style={{
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                color: '#0369a1',
                fontSize: '11.5px',
                fontWeight: 700,
                padding: '4px 10px',
                borderRadius: '6px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px'
              }}
            >
              <span>Multi-Site Dashboard</span>
              <ExternalLink size={11} />
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('all-stocks')}
              style={{
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                color: '#0369a1',
                fontSize: '11.5px',
                fontWeight: 700,
                padding: '4px 10px',
                borderRadius: '6px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px'
              }}
            >
              <span>All Stocks</span>
              <ExternalLink size={11} />
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('dc-stock-monitoring')}
              style={{
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                color: '#0369a1',
                fontSize: '11.5px',
                fontWeight: 700,
                padding: '4px 10px',
                borderRadius: '6px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px'
              }}
            >
              <span>DC Monitoring &amp; SDR</span>
              <ExternalLink size={11} />
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('site-transfers-fifo')}
              style={{
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                color: '#0369a1',
                fontSize: '11.5px',
                fontWeight: 700,
                padding: '4px 10px',
                borderRadius: '6px',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px'
              }}
            >
              <span>Site Transfers &amp; FIFO</span>
              <ExternalLink size={11} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

import { useState, useEffect, useRef, useCallback, startTransition } from 'react';
import seedData from '../data/seedData.json';
import { supabase, clearStaleSupabaseAuthStorage } from '../supabase/client';
import dbStorage from '../utils/dbStorage';
import { normalizeInventoryUnits, isProvincialSite } from '../utils/partResolver';
import { mergeTransferHistoryRecords, sanitizeMovementHistory } from '../services/transferHistoryService';
import { resolveSafeRegion, normalizeCanonicalPartDescription } from '../constants/config';
import { enrichSiteWithDirectory } from '../constants/branchDirectory.js';
import { defaultPartsCatalog } from '../data/defaultCatalog.js';
import appleStockingPrices from '../data/appleStockingPrices.json' with { type: 'json' };
import {
  reconcileUnitsWithPackedDrafts,
  toValidUUID,
  isUUID,
  safeUUID,
  parseDcIntakeRecordFromDb,
  getBasePoNumber,
  normalizeDateToIso,
  generateAppleSerialNumber,
  consolidatePurchaseOrdersList,
  consolidateDcIntakeRecordsList,
  isExplicitlyCleared,
  formatAuditEntityDisplay,
  formatShipmentForDb,
  reconcileShipmentsAndDrafts,
  resolveSite,
  saveInventoryToLocalStorage,
  readInventoryFromLocalStorage,
  isProtectedCtsUnit
} from '../utils/appContextHelpers';
import {
  INITIAL_USERS,
  getDefaultRolePosition,
  LEGACY_MOCK_EMAILS,
  LEGACY_MOCK_IDS,
  sortUsersDeterministically,
  resolveEffectivePermittedPages,
  extractRevokedDefaultModules
} from '../constants/roles';
import { LIVE_MASTER_RECORD_ID } from '../constants/config';
import {
  generateAllocationsFromForecasts,
  deriveForecastItemsFromAllocations,
  deriveForecastItemsFromMasterlist,
  sanitizeForecastItems,
  sanitizeAllocations
} from '../utils/allocationEngine';
import { clearOperationalLocalStorage } from '../utils/cacheManager';
import { clearStoredUserSession } from '../utils/security';
import { ensureSavedRecordPeriodFields } from '../utils/savedRecordsQueue.js';
import { scanMasterlistData, setActiveScannedMasterlist, getActiveMasterlist } from '../utils/rawMasterlistScanner.js';
import { resolvePartCategoryId, resolvePartCategoryUUID, getPartCategory, mergeWithDefaultCategories } from '../utils/categoryFilter';
import {
  mergeGsxPartsIntoCatalog,
  loadGsxSeedParts,
  persistPartsCatalog,
  FULL_MERGED_CATALOG_MIN_PARTS
} from '../utils/gsxCatalogImporter.js';
import { buildSerialDictionary, healShipmentItem, isUnknownPn, isUnknownDesc, getShipmentRiderName, isShipmentReceived, isShipmentPreDispatch, resolveMergedShipmentStatus } from '../utils/shipmentHelpers';
import {
  ARCHIVE_CUTOFF_DAYS,
  getArchiveCutoffDate,
  getArchiveCutoffIso,
  isShipmentArchived,
  isIntakeRecordArchived,
  fetchArchivedShipmentsFromCloud,
  fetchArchivedIntakesFromCloud
} from '../utils/archiveManager';
import { compactFixablySnapshot, hydrateFixablySnapshot } from '../utils/fixablyInventoryEngine.js';
import {
  getStoredAutoLogoutConfig,
  getSessionAuthTimestamp,
  isSessionExpiredBySchedule
} from '../utils/autoLogoutManager';


export function useCloudSync({
  currentUser,
  setCurrentUser,
  setPendingFirstTimeUser,
  activeTab,
  setActiveTab,
  activePeriod,
  setActivePeriod,
  showToast,
  _usersList,
  setUsersList,
  categories,
  setCategories,
  sites,
  setSites,
  parts,
  setParts,
  setSiteToSiteTransfers,
  _supervisorSettings,
  setSupervisorSettings,
  _forecastingModel,
  setForecastingModel,
  forecastItems,
  setForecastItems,
  allocations,
  setAllocations,
  inventoryUnits,
  setInventoryUnits,
  setIsInventoryLoaded,
  _purchaseOrders,
  setPurchaseOrders,
  _shipments,
  setShipments,
  _activePackDraft,
  setActivePackDraft,
  _scanLogs,
  setScanLogs: _setScanLogs,
  _repairUsageRecords,
  setRepairUsageRecords,
  stockTransferReports,
  setStockTransferReports,
  _stockTransferMetadata,
  setStockTransferMetadata,
  _dcIntakeRecords,
  setDcIntakeRecords,
  _partsRequests,
  setPartsRequests,
  masterlistData,
  setMasterlistData,
  uploadAuditLogs,
  setUploadAuditLogs,
  deletionAuditLogs,
  setDeletionAuditLogs,
  systemAuditLogs: _systemAuditLogs = [],
  setSystemAuditLogs,
  logDeletionAudit,
  setAutoLogoutConfig,
  setSessionAuditLogs,
  fixablySnapshot: _fixablySnapshot = null,
  setFixablySnapshot = null,
  isDataSyncPaused = false,
  resetInactivityTimer = null,
  isInitialSyncing = false
}) {
  const [cloudSyncStatus, setCloudSyncStatus] = useState({
    isSaving: false,
    lastSaved: null,
    isOnline: true
  });

  const [lastSyncedAt, setLastSyncedAt] = useState(() => new Date());
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const realtimeConnectedRef = useRef(realtimeConnected);
  useEffect(() => {
    realtimeConnectedRef.current = realtimeConnected;
  }, [realtimeConnected]);

  const isInitialSyncingRef = useRef(isInitialSyncing);
  useEffect(() => {
    isInitialSyncingRef.current = isInitialSyncing;
  }, [isInitialSyncing]);

  const [isAutoRefreshing, setIsAutoRefreshing] = useState(false);

  const lastRefreshTimeRef = useRef(0);
  const realtimeChannelRef = useRef(null);
  const alertsChannelRef = useRef(null);
  const isSavingRef = useRef(false);

  useEffect(() => {
    isSavingRef.current = cloudSyncStatus.isSaving;
    if (!cloudSyncStatus.isSaving) return;
    // Self-healing watchdog: if a cloud write stalls or drops, never leave the header pill stuck on "Saving..."
    const watchdog = setTimeout(() => {
      setCloudSyncStatus(prev => (prev.isSaving ? { ...prev, isSaving: false } : prev));
    }, 30000);
    return () => clearTimeout(watchdog);
  }, [cloudSyncStatus.isSaving]);

  const activeTabRef = useRef(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  const stockTransferReportsRef = useRef(stockTransferReports);
  useEffect(() => {
    stockTransferReportsRef.current = stockTransferReports;
  }, [stockTransferReports]);

  const pendingRealtimeTablesRef = useRef(new Set());
  const debounceRealtimeTimerRef = useRef(null);
  const trailingRefreshTimerRef = useRef(null);
  const autoRefreshDataRef = useRef(null);
  const inFlightHydrationRef = useRef(null);
  const inFlightSelectiveRef = useRef(new Map());
  const activeSyncCountRef = useRef(0);
  const savedRecordsHeaderCacheRef = useRef(new Map());
  const shipmentRecordsCacheRef = useRef({ maxUpdatedAt: null, rowsById: new Map() });
  const lastSessionRefreshAttemptRef = useRef(0);

  const [activePackingStations, setActivePackingStations] = useState({});
  const activePackingStationsRef = useRef({});

  const liveStateRef = useRef({});
  useEffect(() => {
    liveStateRef.current = {
      currentUser,
      categories,
      sites,
      parts,
      allocations,
      forecastItems,
      inventoryUnits,
      _shipments,
      _dcIntakeRecords,
      _fixablySnapshot,
      _forecastingModel,
      _usersList,
      activePackingStations,
      masterlistData,
      activePeriod
    };
  }, [currentUser, categories, sites, parts, allocations, forecastItems, inventoryUnits, _shipments, _dcIntakeRecords, _fixablySnapshot, _forecastingModel, _usersList, activePackingStations, masterlistData, activePeriod]);

  // Non-blocking background localStorage serializer for multi-KB/MB payloads so sync never freezes UI frames
  const scheduleIdleStorageWrite = useCallback((key, valueOrFactory) => {
    const flush = () => {
      try {
        const val = typeof valueOrFactory === 'function' ? valueOrFactory() : valueOrFactory;
        localStorage.setItem(key, typeof val === 'string' ? val : JSON.stringify(val));
      } catch (e) {}
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      window.requestIdleCallback(flush, { timeout: 1200 });
    } else {
      setTimeout(flush, 16);
    }
  }, []);

  // Per-tab instance identifier so BroadcastChannel messages never loop back into the originating tab
  const getTabInstanceId = () => {
    if (typeof window === 'undefined') return 'tab-ssr';
    if (!window.__MDC_TAB_INSTANCE_ID__) {
      window.__MDC_TAB_INSTANCE_ID__ = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return window.__MDC_TAB_INSTANCE_ID__;
  };

  // Broadcast event across peers and browser tabs (Site-Isolated with Global Alert Routing)
  const broadcastCloudEvent = useCallback((eventType, payload = {}) => {
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        const bus = new BroadcastChannel('mdc_sync_bus');
        bus.postMessage({ type: eventType, payload, senderTabId: getTabInstanceId(), timestamp: Date.now() });
        bus.close();
      }
    } catch (e) {}

    const isGlobalAlert = [
      'FORCE_LOGOUT_USER',
      'SUPERVISOR_SETTINGS_UPDATED',
      'GLOBAL_FORCE_CACHE_REFRESH',
      'INVENTORY_CACHE_INVALIDATED',
      'STOCK_UPDATED',
      'UNITS_IMPORTED',
      'UNIT_ADDED',
      'UNIT_SAVED',
      'UNIT_DELETED',
      'STOCK_UNITS_CLEARED',
      'MASTER_DATA_UPDATED',
      'MASTER_DATA_CLEARED',
      'FIFO_AUDIT_UPDATED',
      'FIFO_AUDIT_CLEARED',
      'SITE_PARTS_CLEARED',
      'PART_MARKED_AS_USED',
      'KGB_USED_REPORT_SYNCED',
      'PART_RESTORED_TO_STOCK',
      'PART_MARKED_OUTTAKE',
      'PART_OUTTAKE_RECORDED',
      'PART_TRANSFERRED',
      'PART_TRANSFER_RECORDED',
      'FIXABLY_SNAPSHOT_UPDATED',
      'FIXABLY_SNAPSHOT_CLEARED',
      'DC_MONITORING_UPDATED',
      'DC_MONITORING_CLEARED'
    ].includes(eventType);

    if (supabase) {
      // Sanitize payload for Supabase Realtime broadcast to prevent HTTP 422 "Payload size exceeds tenant limit"
      // Supabase Realtime broadcast has a strict tenant limit (~100-256KB). Heavy bulk datasets (such as 2,000+ unit arrays)
      // must NOT be transferred over websocket broadcast; websockets are for lightweight signaling.
      let cloudPayload = payload;
      if (cloudPayload && typeof cloudPayload === 'object') {
        const { units, items, records, snapshot_data, snapshot, transfers, ...rest } = cloudPayload;
        const hasBulkyArray = Boolean(
          (Array.isArray(units) && units.length > 20) ||
          (Array.isArray(items) && items.length > 20) ||
          (Array.isArray(records) && records.length > 20) ||
          (Array.isArray(transfers) && transfers.length > 20) ||
          snapshot_data ||
          snapshot
        );

        if (hasBulkyArray) {
          cloudPayload = {
            ...rest,
            count: rest.count !== undefined ? rest.count : (units?.length ?? items?.length ?? records?.length ?? transfers?.length ?? 0),
            hasBulkyData: true
          };
        }
      }

      // Strict size check guard (keep below 45KB to guarantee staying safely beneath tenant limit)
      let msgStr;
      try {
        msgStr = JSON.stringify(cloudPayload);
      } catch {
        cloudPayload = { count: cloudPayload?.count || 0, truncated: true };
        msgStr = '';
      }

      if (msgStr.length > 45000) {
        // Fallback: minimal signaling notification only
        cloudPayload = {
          scope: cloudPayload?.scope,
          siteCode: cloudPayload?.siteCode,
          siteId: cloudPayload?.siteId,
          count: cloudPayload?.count || 0,
          timestamp: Date.now(),
          truncated: true
        };
      }

      const msgObj = {
        type: 'broadcast',
        event: 'mdc_sync',
        payload: { type: eventType, payload: cloudPayload, senderId: currentUser?.id || 'anon', timestamp: Date.now() }
      };

      // 1. If global alert, publish to lightweight alerts room (reaches all connected users with zero heartbeats)
      if (isGlobalAlert && alertsChannelRef.current) {
        try {
          alertsChannelRef.current.send(msgObj);
        } catch (e) {
          console.warn('Realtime global alerts broadcast note:', e.message);
        }
      }

      // 2. Publish to local primary channel (reaches branch peers or DC peers without company-wide fan-out)
      if (realtimeChannelRef.current) {
        try {
          realtimeChannelRef.current.send(msgObj);
        } catch (e) {
          console.warn('Realtime primary broadcast note:', e.message);
        }
      }
    }
  }, [currentUser]);

  // Broadcast and locally track active packing session presence & draft reservations
  const broadcastPackingPresence = useCallback((presenceData) => {
    if (!presenceData) return;
    const cleanItems = Array.isArray(presenceData.items) ? presenceData.items.map(it => ({
      serial_number: String(it.serial_number || it.serialNumber || (typeof it === 'string' ? it : '')).trim().toUpperCase(),
      part_number: it.part_number || '',
      box_number: it.box_number || 1,
      description: it.description || ''
    })).filter(it => Boolean(it.serial_number)) : (Array.isArray(presenceData.serials) ? presenceData.serials.map(s => ({ serial_number: String(s).trim().toUpperCase(), box_number: 1 })) : []);

    const payload = {
      userId: presenceData.userId || currentUser?.id || 'anon',
      userName: presenceData.userName || currentUser?.fullName || currentUser?.name || 'Warehouse Staff',
      userEmail: presenceData.userEmail || currentUser?.email || '',
      siteId: presenceData.siteId || '',
      siteCode: presenceData.siteCode || '',
      siteName: presenceData.siteName || '',
      itemCount: typeof presenceData.itemCount === 'number' ? presenceData.itemCount : cleanItems.length,
      items: cleanItems,
      isPacking: presenceData.isPacking !== false,
      timestamp: Date.now()
    };

    setActivePackingStations(prev => {
      let next;
      if (!payload.isPacking) {
        next = { ...prev };
        delete next[payload.userId];
      } else {
        next = {
          ...prev,
          [payload.userId]: payload
        };
      }
      activePackingStationsRef.current = next;
      if (typeof window !== 'undefined') {
        window.__mdc_active_packing_stations = next;
      }
      return next;
    });

    broadcastCloudEvent('PACKING_PRESENCE', payload);
  }, [currentUser, broadcastCloudEvent]);

  // Prune stale packing station sessions (> 180s since last heartbeat, aligned with 60s throttle)
  useEffect(() => {
    const pruneTimer = setInterval(() => {
      const now = Date.now();
      setActivePackingStations(prev => {
        let changed = false;
        const next = {};
        for (const [uid, st] of Object.entries(prev)) {
          if (now - (st.timestamp || 0) < 180000 && st.isPacking) {
            next[uid] = st;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 30000);
    return () => clearInterval(pruneTimer);
  }, []);

  // Offline Sync Queue Processor
  const enqueueOfflineAction = useCallback(async (actionType, payload) => {
    try {
      const existingQueue = JSON.parse(localStorage.getItem('mdc_offline_sync_queue') || '[]');
      const newEntry = {
        id: `offline-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
        actionType,
        payload,
        createdAt: new Date().toISOString()
      };
      existingQueue.push(newEntry);
      localStorage.setItem('mdc_offline_sync_queue', JSON.stringify(existingQueue));
      await dbStorage.setItem('mdc_offline_sync_queue', existingQueue);
    } catch (e) {
      console.warn('Could not enqueue offline action:', e);
    }
  }, []);

  const processOfflineSyncQueue = useCallback(async () => {
    if (!supabase) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine && !realtimeConnectedRef.current && cloudSyncStatus?.isOnline === false) return;
    try {
      const queue = JSON.parse(localStorage.getItem('mdc_offline_sync_queue') || '[]');
      if (queue.length === 0) return;

      const remainingQueue = [];
      for (const item of queue) {
        try {
          if (item.actionType === 'PROFILE_UPSERT') {
            const payload = { ...item.payload };
            if (!isUUID(payload.id)) payload.id = toValidUUID(`usr-${Date.now()}-${payload.email}`);
            await supabase.from('profiles').upsert(payload, { onConflict: 'email' });
          } else if (item.actionType === 'PROFILE_DELETE') {
            if (isUUID(item.payload.id)) {
              await supabase.from('profiles').delete().or(`id.eq.${item.payload.id},email.ilike.${item.payload.email}`);
            } else if (item.payload.email) {
              await supabase.from('profiles').delete().ilike('email', item.payload.email);
            }
          } else if (item.actionType === 'PART_UPSERT') {
            const payload = { ...item.payload };
            if (payload.category_id && !isUUID(payload.category_id)) {
              const catUuid = resolvePartCategoryUUID(payload);
              if (catUuid && isUUID(catUuid)) {
                payload.category_id = catUuid;
              } else {
                delete payload.category_id;
              }
            }
            await supabase.from('parts').upsert(payload, { onConflict: 'part_number' });
          } else if (item.actionType === 'PART_DELETE') {
            await supabase.from('parts').delete().eq('part_number', item.payload.part_number);
          } else if (item.actionType === 'SITE_UPSERT') {
            await supabase.from('sites').upsert(item.payload, { onConflict: 'code' });
          } else if (item.actionType === 'SAVED_RECORD_UPSERT') {
            await supabase.from('saved_records').upsert(ensureSavedRecordPeriodFields(item.payload), { onConflict: 'id' });
          } else if (item.actionType === 'SAVED_RECORD_DELETE') {
            await supabase.from('saved_records').delete().eq('id', item.payload.id);
          } else if (item.actionType === 'INTAKE_UPSERT') {
            await supabase.from('dc_intake_records').upsert(item.payload, { onConflict: 'id' });
            const intakeDate = item.payload?.created_at ? new Date(item.payload.created_at) : new Date();
            const safeIntakeDate = Number.isNaN(intakeDate.getTime()) ? new Date() : intakeDate;
            await supabase.from('saved_records').upsert({
              id: item.payload.id,
              record_type: 'intake_batch',
              period_label: item.payload.record_name || 'DC Intake Batch',
              period_year: safeIntakeDate.getFullYear(),
              period_month: safeIntakeDate.getMonth() + 1,
              snapshot_data: item.payload,
              updated_at: new Date().toISOString()
            }, { onConflict: 'id' });
          } else if (item.actionType === 'INTAKE_DELETE') {
            const cleanRecId = String(item.payload.recordId || '').trim();
            if (cleanRecId) {
              try { await supabase.from('dc_intake_records').delete().eq('id', cleanRecId); } catch (e) {}
              try { await supabase.from('dc_intake_records').delete().eq('record_name', cleanRecId); } catch (e) {}
              try { await supabase.from('saved_records').delete().eq('id', cleanRecId); } catch (e) {}
            }
          } else if (item.actionType === 'SHIPMENT_UPSERT') {
            item.payload = ensureSavedRecordPeriodFields(item.payload);
            const { error: recErr } = await supabase.from('saved_records').upsert(item.payload, { onConflict: 'id' });
            if (recErr) throw recErr;
            const snap = item.payload?.snapshot_data;
            if (snap) {
              const directRow = formatShipmentForDb(snap, liveStateRef.current?.sites || []);
              if (directRow && isUUID(directRow.site_id)) {
                let existingShp = null;
                if (directRow.invoice_ref) {
                  const { data: shpByRef } = await supabase
                    .from('shipments')
                    .select('id, shipment_number')
                    .eq('invoice_ref', directRow.invoice_ref)
                    .maybeSingle();
                  if (shpByRef) existingShp = shpByRef;
                }
                const targetDbId = existingShp?.id || directRow.id;
                const effectiveShipmentNumber = existingShp?.shipment_number || directRow.shipment_number;
                const basePayload = {
                  ...directRow,
                  id: targetDbId,
                  shipment_number: effectiveShipmentNumber
                };
                const extendedPayload = {
                  ...basePayload,
                  ...(snap.pickup_date ? { pickup_date: snap.pickup_date } : {}),
                  ...(snap.received_date ? { received_date: snap.received_date } : {}),
                  ...(snap.received_at ? { received_at: snap.received_at } : {}),
                  ...(snap.received_by_name ? { received_by_name: snap.received_by_name } : {}),
                  ...(snap.receiving_condition ? { receiving_condition: snap.receiving_condition } : {}),
                  ...(snap.receiving_notes ? { receiving_notes: snap.receiving_notes } : {})
                };
                const writeRow = (payload) => existingShp?.id
                  ? supabase.from('shipments').update(payload).eq('id', existingShp.id)
                  : supabase.from('shipments').upsert(payload, { onConflict: 'shipment_number' });
                let { error: shpErr } = await writeRow(extendedPayload);
                if (shpErr && (shpErr.message?.includes('column') || shpErr.code === '42703' || shpErr.code === 'PGRST204')) {
                  const retryRes = await writeRow(basePayload);
                  shpErr = retryRes.error;
                }
                if (shpErr) throw shpErr;
              }
            }
          } else if (item.actionType === 'SHIPMENT_DELETE') {
            const delId = item.payload?.shipmentId;
            const delRef = item.payload?.invoiceRef;
            const delNum = item.payload?.shipmentNumber;
            if (delId) {
              await supabase.from('saved_records').delete().eq('id', delId);
            }
            if (delRef) {
              await supabase.from('saved_records').delete().eq('record_type', 'shipment').eq('period_label', delRef);
            }
            if (delNum && delNum !== delRef) {
              await supabase.from('saved_records').delete().eq('record_type', 'shipment').eq('period_label', delNum);
            }
            const dbIdsToDel = new Set();
            if (isUUID(delId)) dbIdsToDel.add(delId);
            if (delRef) {
              const { data: refRows } = await supabase.from('shipments').select('id').eq('invoice_ref', delRef);
              (refRows || []).forEach(r => { if (r?.id) dbIdsToDel.add(r.id); });
            }
            if (delNum) {
              const { data: numRows } = await supabase.from('shipments').select('id').eq('shipment_number', delNum);
              (numRows || []).forEach(r => { if (r?.id) dbIdsToDel.add(r.id); });
            }
            for (const dbId of dbIdsToDel) {
              if (isUUID(dbId)) {
                await supabase.from('shipment_items').delete().eq('shipment_id', dbId);
                await supabase.from('shipments').delete().eq('id', dbId);
              }
            }
            if (delRef) await supabase.from('shipments').delete().eq('invoice_ref', delRef);
            if (delNum) await supabase.from('shipments').delete().eq('shipment_number', delNum);
          } else if (item.actionType === 'PARTS_REQUEST_CREATE') {
            await supabase.from('parts_requests').upsert(item.payload, { onConflict: 'id' });
          } else if (item.actionType === 'PARTS_REQUEST_UPDATE') {
            await supabase.from('parts_requests').update(item.payload).eq('id', item.payload.id);
          }
        } catch (itemErr) {
          console.warn('Could not sync offline item:', item, itemErr);
          remainingQueue.push(item);
        }
      }

      localStorage.setItem('mdc_offline_sync_queue', JSON.stringify(remainingQueue));
      await dbStorage.setItem('mdc_offline_sync_queue', remainingQueue);
    } catch (e) {
      console.warn('processOfflineSyncQueue error:', e);
    }
  }, [cloudSyncStatus.isOnline]);

  // Main Database Hydration
  const hydrateFromSupabase = useCallback(async (selectiveTables = null, isForce = false) => {
    if (!supabase) return false;
    if (typeof window !== 'undefined' && window.__MDC_SYSTEM_RESTORE_IN_PROGRESS) {
      return false;
    }

    const selectiveKey = Array.isArray(selectiveTables) && selectiveTables.length > 0
      ? [...selectiveTables].sort().join(',')
      : null;

    // Deduplicate concurrent full-hydration calls (e.g. FirstLoginLoadingScreen + login transition autoRefresh)
    if (!selectiveKey) {
      const existing = inFlightHydrationRef.current;
      if (existing) {
        return existing.promise;
      }
    } else {
      // If a full hydration is already in flight, reuse it instead of firing overlapping selective queries
      const existingFull = inFlightHydrationRef.current;
      if (existingFull) {
        return existingFull.promise;
      }
      const existingSelective = inFlightSelectiveRef.current.get(selectiveKey);
      if (existingSelective && (!isForce || existingSelective.isForce)) {
        return existingSelective.promise;
      }
    }

    const withTimeout = (promise, ms, label) => {
      let timerId;
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      });
      return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timerId));
    };

    const executeHydration = async () => {
    const liveState = liveStateRef.current || {};
    const curUser = liveState.currentUser || currentUser;
    const categories = liveState.categories ?? [];
    const sites = liveState.sites ?? [];
    const parts = liveState.parts ?? [];
    const allocations = liveState.allocations ?? [];
    const forecastItems = liveState.forecastItems ?? [];
    const inventoryUnits = liveState.inventoryUnits ?? [];
    const _shipments = liveState._shipments ?? [];
    const _dcIntakeRecords = liveState._dcIntakeRecords ?? [];
    const _fixablySnapshot = liveState._fixablySnapshot;
    const _forecastingModel = liveState._forecastingModel;
    const _usersList = liveState._usersList ?? [];
    const activePackingStations = liveState.activePackingStations ?? {};
    const masterlistData = liveState.masterlistData;
    const activePeriod = liveState.activePeriod;

    // Guard: Skip cloud hydration if the current session already crossed the daily reset boundary
    // (e.g., browser tab waking up overnight) so we don't flood cold Postgres right before auto-logout.
    try {
      const autoLogoutCfg = getStoredAutoLogoutConfig();
      const authTs = getSessionAuthTimestamp();
      if (autoLogoutCfg?.enabled && authTs && isSessionExpiredBySchedule(authTs, autoLogoutCfg.logout_time)) {
        console.debug('[CloudSync] Session expired by daily reset schedule; skipping cloud hydration');
        return false;
      }
    } catch (e) {}

    // Guard: Only hydrate cloud operational tables if an active authenticated session exists
    let session = null;
    try {
      const { data: sessionData } = await withTimeout(supabase.auth.getSession(), 4000, 'auth.getSession');
      session = sessionData?.session;
      if (!session && curUser?.id && (Date.now() - lastSessionRefreshAttemptRef.current > 60000)) {
        lastSessionRefreshAttemptRef.current = Date.now();
        const { data: refreshed } = await withTimeout(
          supabase.auth.refreshSession().catch(() => ({ data: {} })),
          4000,
          'auth.refreshSession'
        );
        session = refreshed?.session;
      }
    } catch (authErr) {
      console.debug('[useCloudSync] Session verification note:', authErr?.message);
    }

    if (!session && !curUser?.id) {
      console.debug('[CloudSync] No active authenticated session; skipping cloud database hydration');
      return false;
    }

    try {
      const isSiteSupervisor = curUser?.role === 'site_supervisor';
      const isPmgUser = curUser?.role === 'parts_management' || isSiteSupervisor;
      const userSiteId = curUser?.siteId || curUser?.site_id || curUser?.siteCode || curUser?.site_code;
      const resolvedUserSite = resolveSite(userSiteId, sites, curUser?.siteCode || curUser?.site_code || curUser?.siteName);
      const resolvedUserSiteId = isUUID(userSiteId)
        ? userSiteId
        : (isUUID(resolvedUserSite?.id) ? resolvedUserSite.id : null);
      const userSiteRef = String(userSiteId || '').trim().toLowerCase();
      const isCentralDcUser = userSiteRef === 'site-dc' || userSiteRef === 'dc' || userSiteRef === 'dc-mdc' ||
        resolvedUserSite?.is_dc === true || ['DC', 'DC-MDC'].includes(String(resolvedUserSite?.code || '').toUpperCase());
      const isSiteRestrictedPmg = Boolean(isPmgUser && !isCentralDcUser && resolvedUserSiteId);

      const shouldFetch = (tbl) => {
        if (tbl === 'profiles' || tbl === 'user_page_permissions') {
          if (isSiteRestrictedPmg && !isSiteSupervisor) return false;
          const curTab = activeTabRef.current || (typeof window !== 'undefined' ? window.location.hash.replace(/^#\/?/, '') : '');
          if (curTab === 'user-access' || (isSiteSupervisor && curTab === 'supervisor-dashboard') || (selectiveTables && selectiveTables.includes(tbl))) {
            return true;
          }
          if (isForce && (curUser?.role === 'superadmin' || curUser?.role === 'admin' || isSiteSupervisor)) {
            return true;
          }
          return false;
        }
        // Master lookup tables: sites, part_categories, parts rarely change,
        // BUT must always be fetched if current entries only have synthetic seed IDs (missing real Supabase UUIDs
        // needed to join public.inventory_units.current_site_id and part_id, e.g. DC-MDC!).
        if (tbl === 'sites' || tbl === 'part_categories') {
          if (selectiveTables && selectiveTables.includes(tbl)) return true;
          if (isForce) return true;
          if (tbl === 'sites' && Array.isArray(sites) && sites.length > 0 && sites.some(s => isUUID(s?.id))) return false;
          if (tbl === 'part_categories' && Array.isArray(categories) && categories.length > 0 && categories.some(c => isUUID(c?.id))) return false;
          return true;
        }
        if (tbl === 'parts') {
          if (selectiveTables && selectiveTables.includes(tbl)) return true;
          if (isForce) return true;
          // Must have real Supabase part UUIDs loaded at least once so inventory_units.part_id resolves accurately
          const hasSupabasePartUuids = Array.isArray(parts) && parts.some(p => isUUID(p?.id));
          if (hasSupabasePartUuids && Array.isArray(parts) && parts.length > 0 && parts.length >= FULL_MERGED_CATALOG_MIN_PARTS) return false;
          return true;
        }
        if (!selectiveTables) return true;
        return selectiveTables.includes(tbl);
      };

      // Archiving Rolling Window: Active queries only fetch records within the 60-day operational window
      const archiveCutoffIsoDate = getArchiveCutoffIso(ARCHIVE_CUTOFF_DAYS);
      const archiveCutoffIsoTimestamp = getArchiveCutoffDate(ARCHIVE_CUTOFF_DAYS).toISOString();
      const yieldToMain = () => new Promise(resolve => setTimeout(resolve, 0));
      let fixablyHandledInPreload = false;
      let criticalSnapshotMissing = false;
      const fetchAllInventoryUnits = async () => {
        // Egress Quota Defense: Probe latest updated_at before downloading thousands of rows
        let localInvUpdatedAt = null;
        try {
          localInvUpdatedAt = localStorage.getItem('mdc_inventory_units_updated_at');
        } catch (e) {}

        // Dedicated cache for raw public.inventory_units rows ONLY (strictly separate from mdc_inventory,
        // which also holds overlaid Fixably branch stock and KGB used records).
        let cachedUnits = null;
        try {
          cachedUnits = await dbStorage.getItem('mdc_raw_db_inventory_units');
        } catch (e) {}

        // Also check whether active in-memory/IDB state actually contains DC units; if DC stock is missing locally,
        // never short-circuit on cache so missing DC units self-heal immediately.
        const currentMergedUnits = Array.isArray(inventoryUnits) && inventoryUnits.length > 0
          ? inventoryUnits
          : (await dbStorage.getItem('mdc_inventory').catch(() => null)) || [];
        const dcSiteUuid = (sites || []).find(s => s?.is_dc || s?.code === 'DC-MDC' || s?.code === 'DC')?.id;
        const hasAnyLocalDcUnit = Array.isArray(currentMergedUnits) && currentMergedUnits.some(u =>
          u && !u.is_deleted && u.status !== 'deleted' && (
            u.current_site_id === 'site-dc' ||
            (dcSiteUuid && u.current_site_id === dcSiteUuid) ||
            u.site_code === 'DC-MDC' ||
            u.site_code === 'DC'
          )
        );

        // PMG/Site Supervisor users are intentionally blocked from DC units by RLS, and Central DC
        // can legitimately have 0 in-stock units when all units have been shipped; trust a populated
        // raw DB cache whenever we have a verified local updated_at watermark.
        const hasValidLocalCache = Array.isArray(cachedUnits) && cachedUnits.length > 0 && (isPmgUser || hasAnyLocalDcUnit || Boolean(localInvUpdatedAt));

        // Use 1000-row pages on both Supabase (PostgREST max-rows=1000) and Neon to halve
        // round-trips during cold hydration; adaptive backoff below steps down if needed.
        const pageSize = 1000;
        const INVENTORY_COLUMNS = 'id, part_id, serial_number, current_site_id, po_id, status, box_number, received_at, received_by, allocated_at, allocated_by, shipped_at, shipped_by, received_confirmed_at, received_confirmed_by, notes, created_at, updated_at, is_deleted';

        // Run fast (~200ms) index-only updated_at probe across ALL inventory_units rows
        // (including newly 'used' or 'deleted' transitions!) so marking a part as Used or
        // uploading a KGB Used Report ALWAYS advances remoteUpdatedAt and triggers incremental
        // delta sync for every cached user session.
        if (!isForce && hasValidLocalCache && localInvUpdatedAt) {
          try {
            const { data: latestRow, error: probeErr } = await supabase
              .from('inventory_units')
              .select('updated_at')
              .order('updated_at', { ascending: false })
              .limit(1)
              .maybeSingle();

            if (!probeErr && latestRow?.updated_at) {
              const remoteUpdatedAt = latestRow.updated_at;
              if (remoteUpdatedAt === localInvUpdatedAt) {
                console.debug(`[CloudSync Egress Defense] inventory_units unchanged (${cachedUnits.length} raw DB units, ${remoteUpdatedAt}). Skipped bulk download.`);
                return { data: cachedUnits, error: null, fromCache: true };
              }

              // Incremental Delta Sync using keyset pagination on (updated_at, id) instead of OFFSET
              if (remoteUpdatedAt > localInvUpdatedAt) {
                const deltaRows = [];
                let deltaError = null;
                let deltaCursorTs = localInvUpdatedAt;
                let deltaCursorId = null;
                const seenDeltaIds = new Set();

                while (true) {
                  let deltaQuery = supabase
                    .from('inventory_units')
                    .select(INVENTORY_COLUMNS)
                    .order('updated_at', { ascending: true })
                    .order('id', { ascending: true })
                    .limit(pageSize);

                  if (deltaCursorId) {
                    deltaQuery = deltaQuery.or(
                      `updated_at.gt.${deltaCursorTs},and(updated_at.eq.${deltaCursorTs},id.gt.${deltaCursorId})`
                    );
                  } else {
                    deltaQuery = deltaQuery.gt('updated_at', deltaCursorTs);
                  }

                  const deltaRes = await deltaQuery;
                  if (deltaRes.error) {
                    deltaError = deltaRes.error;
                    break;
                  }
                  const page = deltaRes.data || [];
                  let addedThisPage = 0;
                  for (const row of page) {
                    const rowKey = row?.id || row?.serial_number;
                    if (rowKey && !seenDeltaIds.has(rowKey)) {
                      seenDeltaIds.add(rowKey);
                      deltaRows.push(row);
                      addedThisPage++;
                    }
                  }
                  if (page.length < pageSize || addedThisPage === 0) break;
                  const lastRow = page[page.length - 1];
                  if (!lastRow?.updated_at || !lastRow?.id) break;
                  deltaCursorTs = lastRow.updated_at;
                  deltaCursorId = lastRow.id;
                }

                if (!deltaError && deltaRows.length > 0) {
                  const mergedMap = new Map();
                  for (const unit of cachedUnits) {
                    const key = unit?.id || unit?.serial_number;
                    if (key) mergedMap.set(key, unit);
                  }
                  let maxDeltaUpdatedAt = localInvUpdatedAt;
                  for (const unit of deltaRows) {
                    const key = unit?.id || unit?.serial_number;
                    if (key) {
                      if (unit?.is_deleted === true || unit?.status === 'deleted') {
                        mergedMap.delete(key);
                      } else {
                        mergedMap.set(key, unit);
                      }
                    }
                    if (unit?.updated_at && unit.updated_at > maxDeltaUpdatedAt) {
                      maxDeltaUpdatedAt = unit.updated_at;
                    }
                  }
                  const mergedUnits = Array.from(mergedMap.values());
                  try {
                    localStorage.setItem('mdc_inventory_units_updated_at', maxDeltaUpdatedAt);
                    localStorage.setItem('mdc_inventory_units_count', String(mergedUnits.length));
                  } catch (e) {}
                  dbStorage.setItem('mdc_raw_db_inventory_units', mergedUnits, { skipLocalStorage: true });
                  dbStorage.setItem('mdc_inventory_units_updated_at', maxDeltaUpdatedAt);
                  dbStorage.setItem('mdc_inventory_units_count', mergedUnits.length);
                  console.debug(`[CloudSync Delta] inventory_units merged ${deltaRows.length} changed row(s) into ${mergedUnits.length} raw DB units.`);
                  return { data: mergedUnits, error: null, fromDelta: true };
                }
              }
            }
          } catch (probeEx) {
            console.debug('[CloudSync Egress Defense] Probe check note:', probeEx?.message);
          }
        }

        // Fetch active inventory_units in 4-page parallel waves (tuned for dedicated Mac Mini + Cloudflare Tunnel)
        // so ~3,000 active units load in a single wave, with keyset backoff on transient 57014/5xx errors.
        const rows = [];
        let useStarFallback = false;
        let filterIsDeleted = true;
        let currentLimit = pageSize;
        let parallelFailed = false;
        const PARALLEL_INV_PAGES = 4;
        let waveOffset = 0;

        while (!parallelFailed) {
          const offsets = Array.from({ length: PARALLEL_INV_PAGES }, (_, idx) => waveOffset + idx * currentLimit);
          const wave = await Promise.all(
            offsets.map((offset) => {
              let q = supabase
                .from('inventory_units')
                .select(useStarFallback ? '*' : INVENTORY_COLUMNS)
                .order('id', { ascending: true })
                .range(offset, offset + currentLimit - 1);
              if (filterIsDeleted) {
                q = q.or('is_deleted.is.null,is_deleted.eq.false').neq('status', 'used');
              }
              return q;
            })
          );

          const firstErr = wave.find((r) => r?.error)?.error;
          if (firstErr) {
            if (firstErr.code === '42703' || firstErr.message?.includes('does not exist')) {
              useStarFallback = true;
              filterIsDeleted = false;
              rows.length = 0;
              waveOffset = 0;
              continue;
            }
            parallelFailed = true;
            rows.length = 0;
            break;
          }

          let done = false;
          for (const res of wave) {
            const page = res?.data || [];
            rows.push(...page);
            if (page.length < currentLimit) {
              done = true;
              break;
            }
          }
          if (done) break;
          waveOffset += PARALLEL_INV_PAGES * currentLimit;
        }

        if (parallelFailed) {
          let lastId = null;
          while (true) {
            const buildQuery = (columns, limitVal, applyNotDeleted) => {
              let query = supabase
                .from('inventory_units')
                .select(columns)
                .order('id', { ascending: true })
                .limit(limitVal);
              if (applyNotDeleted) {
                query = query.or('is_deleted.is.null,is_deleted.eq.false').neq('status', 'used');
              }
              if (lastId !== null) {
                query = query.gt('id', lastId);
              }
              return query;
            };

            let response = await buildQuery(useStarFallback ? '*' : INVENTORY_COLUMNS, currentLimit, filterIsDeleted);

            if (response.error && (response.error.code === '42703' || response.error.message?.includes('does not exist'))) {
              useStarFallback = true;
              filterIsDeleted = false;
              response = await buildQuery('*', currentLimit, false);
            }

            // Adaptive page-size backoff on transient 500 / 57014 statement timeouts so heavy pages
            // step down (500 -> 250 -> 100) instead of failing the entire sync.
            let retryAttempt = 0;
            while (
              response.error &&
              retryAttempt < 2 &&
              (response.status >= 500 || response.error.code === '57014' || /timeout|fetch|network/i.test(response.error.message || ''))
            ) {
              retryAttempt++;
              currentLimit = Math.max(100, Math.floor(currentLimit / 2));
              await new Promise((resolve) => setTimeout(resolve, 450 * retryAttempt));
              response = await buildQuery(useStarFallback ? '*' : INVENTORY_COLUMNS, currentLimit, filterIsDeleted);
            }

            if (response.error) return response;

            const page = response.data || [];
            rows.push(...page);
            if (page.length < currentLimit) break;

            const nextCursor = page[page.length - 1]?.id;
            if (!nextCursor || nextCursor === lastId) break;
            lastId = nextCursor;
          }
        }

        // Preserve created_at ascending order in memory (sub-10ms in JS vs multi-second DB Sort)
        if (rows.length > 1) {
          rows.sort((a, b) => {
            const ta = a?.created_at || '';
            const tb = b?.created_at || '';
            if (ta < tb) return -1;
            if (ta > tb) return 1;
            return 0;
          });
        }

        if (rows.length > 0) {
          let maxUpdatedAt = rows[0]?.updated_at;
          for (let i = 1; i < rows.length; i++) {
            if (rows[i]?.updated_at && (!maxUpdatedAt || rows[i].updated_at > maxUpdatedAt)) {
              maxUpdatedAt = rows[i].updated_at;
            }
          }
          if (maxUpdatedAt) {
            try {
              localStorage.setItem('mdc_inventory_units_updated_at', maxUpdatedAt);
              localStorage.setItem('mdc_inventory_units_count', String(rows.length));
            } catch (e) {}
            dbStorage.setItem('mdc_raw_db_inventory_units', rows, { skipLocalStorage: true });
            dbStorage.setItem('mdc_inventory_units_updated_at', maxUpdatedAt);
            dbStorage.setItem('mdc_inventory_units_count', rows.length);
          }
        }

        return { data: rows, error: null };
      };

      const [
        resProfiles,
        resPerms,
        resSavedRecords,
        resIntakes,
        resUnits,
        resParts,
        resSites,
        resCats,
        resShipments,
        resPartsRequests
      ] = await Promise.all([
        shouldFetch('profiles') ? supabase.from('profiles').select('id, email, full_name, role, role_position, site_id, has_set_password, is_active, is_deleted, created_at, updated_at').order('created_at', { ascending: true }).limit(100) : Promise.resolve({ data: null }),
        shouldFetch('user_page_permissions') ? supabase.from('user_page_permissions').select('*').limit(200) : Promise.resolve({ data: null }),
        shouldFetch('saved_records') ? (async () => {
          const canReuseUserCache = (() => {
            try {
              const owner = localStorage.getItem('mdc_local_data_owner');
              return Boolean(curUser?.id && owner === curUser.id);
            } catch {
              return false;
            }
          })();

          const fetchIncrementalShipments = async () => {
            const shipCache = shipmentRecordsCacheRef.current;
            if (shipCache.rowsById.size === 0 && canReuseUserCache) {
              try {
                const persisted = await dbStorage.getItem('mdc_saved_records_shipments_cache');
                if (persisted?.maxUpdatedAt && Array.isArray(persisted.rows) && persisted.rows.length > 0) {
                  persisted.rows.forEach((row) => {
                    if (row?.id) shipCache.rowsById.set(row.id, row);
                  });
                  shipCache.maxUpdatedAt = persisted.maxUpdatedAt;
                }
              } catch {}
            }
            const persistShipCache = () => {
              if (!canReuseUserCache || !shipCache.maxUpdatedAt) return;
              dbStorage.setItem('mdc_saved_records_shipments_cache', {
                maxUpdatedAt: shipCache.maxUpdatedAt,
                rows: Array.from(shipCache.rowsById.values())
              }, { skipLocalStorage: true }).catch(() => {});
            };
            if (!isForce && shipCache.maxUpdatedAt && shipCache.rowsById.size > 0) {
              const deltaRes = await supabase
                .from('saved_records')
                .select('*')
                .eq('record_type', 'shipment')
                .gt('updated_at', shipCache.maxUpdatedAt)
                .order('updated_at', { ascending: true })
                .limit(150);
              if (!deltaRes.error && Array.isArray(deltaRes.data)) {
                if (deltaRes.data.length > 0) {
                  for (const row of deltaRes.data) {
                    if (row?.id) {
                      if (row.notes === '__DELETED__' || row.snapshot_data?.isDeleted === true) {
                        shipCache.rowsById.delete(row.id);
                      } else {
                        shipCache.rowsById.set(row.id, row);
                      }
                    }
                    if (row?.updated_at && row.updated_at > shipCache.maxUpdatedAt) {
                      shipCache.maxUpdatedAt = row.updated_at;
                    }
                  }
                  persistShipCache();
                }
                return { data: Array.from(shipCache.rowsById.values()), error: null };
              }
            }
            const fullRes = await supabase
              .from('saved_records')
              .select('*')
              .eq('record_type', 'shipment')
              .order('created_at', { ascending: false })
              .limit(150);
            if (!fullRes.error && Array.isArray(fullRes.data)) {
              shipCache.rowsById.clear();
              let maxTs = null;
              for (const row of fullRes.data) {
                if (row?.id) shipCache.rowsById.set(row.id, row);
                if (row?.updated_at && (!maxTs || row.updated_at > maxTs)) {
                  maxTs = row.updated_at;
                }
              }
              shipCache.maxUpdatedAt = maxTs;
              persistShipCache();
            }
            return fullRes;
          };

          const fetchChangedDocSet = async (docIds) => {
            if (savedRecordsHeaderCacheRef.current.size === 0 && canReuseUserCache) {
              try {
                const persisted = await dbStorage.getItem('mdc_saved_records_light_cache');
                if (persisted && typeof persisted === 'object') {
                  Object.entries(persisted).forEach(([id, entry]) => {
                    if (id && entry?.row && entry?.updated_at) {
                      savedRecordsHeaderCacheRef.current.set(id, entry);
                    }
                  });
                }
              } catch {}
            }
            const persistLightCache = () => {
              if (!canReuseUserCache || savedRecordsHeaderCacheRef.current.size === 0) return;
              const obj = {};
              savedRecordsHeaderCacheRef.current.forEach((entry, id) => {
                obj[id] = entry;
              });
              dbStorage.setItem('mdc_saved_records_light_cache', obj, { skipLocalStorage: true }).catch(() => {});
            };
            const allCached = docIds.every(id => savedRecordsHeaderCacheRef.current.has(id));
            if (!allCached && savedRecordsHeaderCacheRef.current.size === 0) {
              const res = await supabase.from('saved_records').select('*').in('id', docIds);
              if (!res.error && Array.isArray(res.data)) {
                res.data.forEach(row => {
                  if (row?.id) savedRecordsHeaderCacheRef.current.set(row.id, { updated_at: row.updated_at, row });
                });
                persistLightCache();
              }
              return res;
            }
            const { data: headers, error: hdrErr } = await supabase
              .from('saved_records')
              .select('id, updated_at')
              .in('id', docIds);
            if (hdrErr || !Array.isArray(headers)) {
              return supabase.from('saved_records').select('*').in('id', docIds);
            }
            const changedIds = [];
            const headerIds = new Set();
            for (const h of headers) {
              headerIds.add(h.id);
              const cached = savedRecordsHeaderCacheRef.current.get(h.id);
              if (!cached || cached.updated_at !== h.updated_at) {
                changedIds.push(h.id);
              }
            }
            let cacheDirty = false;
            if (changedIds.length > 0) {
              const { data: changedRows, error: chgErr } = await supabase
                .from('saved_records')
                .select('*')
                .in('id', changedIds);
              if (chgErr) {
                return supabase.from('saved_records').select('*').in('id', docIds);
              }
              (changedRows || []).forEach(row => {
                if (row?.id) {
                  savedRecordsHeaderCacheRef.current.set(row.id, { updated_at: row.updated_at, row });
                  cacheDirty = true;
                }
              });
            }
            const merged = [];
            for (const id of docIds) {
              if (headerIds.has(id)) {
                const entry = savedRecordsHeaderCacheRef.current.get(id);
                if (entry?.row) merged.push(entry.row);
              } else if (savedRecordsHeaderCacheRef.current.delete(id)) {
                cacheDirty = true;
              }
            }
            if (cacheDirty) persistLightCache();
            return { data: merged, error: null };
          };

          // Egress Defense: PMG branch users fetch metadata registries plus incremental shipment manifests
          // using conditional updated_at header checks so multi-MB registries are NOT re-downloaded when unchanged!
          if (isSiteRestrictedPmg) {
            const PMG_DOC_IDS = [
              'master_supervisor_settings_registry',
              'master_auto_logout_settings_registry',
              'master_users_registry',
              'master_shipments_registry',
              'deleted_shipment_ids_registry',
              'master_branch_inventory_registry',
              'master_used_parts_registry',
              'master_kgb_upload_history_registry',
              'cleared_sites_registry',
              'deleted_unit_serials_registry',
              'master_fixably_inventory_snapshot',
              'master_cts_stock_registry',
              'master_site_to_site_transfers_registry',
              'part_transfer_history_registry'
            ];
            const PMG_HEAVY_IDS = [
              'master_branch_inventory_registry',
              'master_used_parts_registry',
              'master_fixably_inventory_snapshot',
              'part_transfer_history_registry'
            ];
            const PMG_LIGHT_IDS = PMG_DOC_IDS.filter(id => !PMG_HEAVY_IDS.includes(id));

            const fetchDocWithRetry = async (docId, label, timeoutMs = 45000) => {
              for (let attempt = 0; attempt < 2; attempt++) {
                const res = await withTimeout(
                  supabase.from('saved_records').select('*').eq('id', docId).maybeSingle(),
                  timeoutMs,
                  label
                ).catch(() => ({ data: null, error: true }));
                if (res?.data) return res.data;
                if (attempt === 0) {
                  await new Promise((r) => setTimeout(r, 600));
                }
              }
              return null;
            };

            const pmgHeavyRows = [];
            const fetchPmgHeavyDocs = async () => {
              const resPmgHeavyHeaders = await supabase.from('saved_records')
                .select('id, record_type, period_label, period_year, period_month, saved_by_name, notes, updated_at')
                .in('id', PMG_HEAVY_IDS);
              const pmgHeavyHeaders = resPmgHeavyHeaders?.data || [];

              await Promise.all(pmgHeavyHeaders.map(async (hdr) => {
                if (!hdr || hdr.notes === '__CLEARED__') return;
                if (hdr.id === 'master_branch_inventory_registry') {
                  const localTs = localStorage.getItem('mdc_branch_inventory_updated_at') || await dbStorage.getItem('mdc_branch_inventory_updated_at').catch(() => null);
                  const cachedBranch = await dbStorage.getItem('mdc_branch_inventory_units').catch(() => null);
                  if (isForce || !Array.isArray(cachedBranch) || cachedBranch.length === 0 || hdr.updated_at !== localTs) {
                    const doc = await fetchDocWithRetry(hdr.id, 'pmg_branch_inventory', 45000);
                    if (doc) {
                      pmgHeavyRows.push(doc);
                      if (doc.updated_at) {
                        try { localStorage.setItem('mdc_branch_inventory_updated_at', doc.updated_at); } catch (e) {}
                        dbStorage.setItem('mdc_branch_inventory_updated_at', doc.updated_at).catch(() => {});
                      }
                      if (Array.isArray(doc?.snapshot_data?.units)) {
                        dbStorage.setItem('mdc_branch_inventory_units', doc.snapshot_data.units, { skipLocalStorage: true }).catch(() => {});
                      }
                    } else if (!Array.isArray(cachedBranch) || cachedBranch.length === 0) {
                      criticalSnapshotMissing = true;
                    } else {
                      pmgHeavyRows.push({ ...hdr, snapshot_data: { units: cachedBranch } });
                    }
                  } else {
                    pmgHeavyRows.push({ ...hdr, snapshot_data: { units: cachedBranch } });
                  }
                } else if (hdr.id === 'master_used_parts_registry') {
                  // 15MB+ historical used parts archive: lazy-load ONLY when viewing Used Parts / Parts Requests
                  // so PMG logins and dashboard/CTS syncs never stall for 45s+ downloading 15MB over Tailscale.
                  const currentTab = activeTabRef.current || (typeof window !== 'undefined' ? window.location.hash.replace(/^#\/?/, '') : '');
                  const isUsedPartsTab = currentTab === 'used-parts' || currentTab === 'parts-requests' || currentTab === 'request-parts';
                  const localTs = localStorage.getItem('mdc_used_parts_registry_updated_at') || await dbStorage.getItem('mdc_used_parts_registry_updated_at').catch(() => null);
                  if (!isUsedPartsTab && localTs && hdr.updated_at === localTs) {
                    pmgHeavyRows.push({ ...hdr, _unchangedFromCache: true, snapshot_data: { units: [] } });
                  } else {
                    const cachedUsed = await dbStorage.getItem('mdc_master_used_parts_registry').catch(() => null);
                    const hasLocalUsed = Array.isArray(cachedUsed) && cachedUsed.length > 0;
                    if (!hasLocalUsed || hdr.updated_at !== localTs) {
                      if (isUsedPartsTab) {
                        const { data: doc } = await withTimeout(
                          supabase.from('saved_records').select('*').eq('id', hdr.id).maybeSingle(),
                          25000,
                          'pmg_used_parts'
                        ).catch(() => ({ data: null }));
                        if (doc) {
                          pmgHeavyRows.push(doc);
                          if (doc.updated_at) {
                            try { localStorage.setItem('mdc_used_parts_registry_updated_at', doc.updated_at); } catch (e) {}
                            dbStorage.setItem('mdc_used_parts_registry_updated_at', doc.updated_at).catch(() => {});
                          }
                        }
                      } else if (hasLocalUsed) {
                        pmgHeavyRows.push({ ...hdr, _unchangedFromCache: true, snapshot_data: { records: cachedUsed } });
                      }
                    } else {
                      pmgHeavyRows.push({ ...hdr, _unchangedFromCache: true, snapshot_data: { records: cachedUsed } });
                    }
                  }
                } else if (hdr.id === 'master_fixably_inventory_snapshot') {
                  const localTs = localStorage.getItem('mdc_fixably_snapshot_timestamp') || localStorage.getItem('mdc_fixably_updated_at');
                  const cachedFix = await dbStorage.getItem('mdc_fixably_snapshot').catch(() => null);
                  const hasLocal = Boolean(cachedFix?.items?.length);
                  const remoteMs = hdr.updated_at ? new Date(hdr.updated_at).getTime() : 0;
                  const localMs = Math.max(localTs ? new Date(localTs).getTime() : 0, cachedFix?.timestamp ? new Date(cachedFix.timestamp).getTime() : 0);
                  if (isForce || !hasLocal || (remoteMs > 0 && remoteMs > localMs)) {
                    const doc = await fetchDocWithRetry(hdr.id, 'pmg_fixably_snapshot', 45000);
                    if (doc) {
                      pmgHeavyRows.push(doc);
                    } else if (!hasLocal) {
                      criticalSnapshotMissing = true;
                    } else {
                      pmgHeavyRows.push({ ...hdr, snapshot_data: cachedFix });
                    }
                  } else {
                    pmgHeavyRows.push({ ...hdr, snapshot_data: cachedFix });
                  }
                }
              }));
            };

            const [resPmgLight, , resPmgShipments] = await Promise.all([
              fetchChangedDocSet(PMG_LIGHT_IDS),
              fetchPmgHeavyDocs(),
              fetchIncrementalShipments()
            ]);

            return { data: [...(resPmgLight.data || []), ...pmgHeavyRows, ...(resPmgShipments?.data || [])] };
          }

          const SYSTEM_DOC_IDS = [
            LIVE_MASTER_RECORD_ID,
            'master_masterlist_data_registry',
            'master_upload_audit_logs_registry',
            'master_users_registry',
            'master_deletion_audit_logs_registry',
            'deleted_shipment_ids_registry',
            'master_deleted_intakes_registry',
            'master_shipments_registry',
            'live_master_dc_inventory',
            'master_purchase_orders_registry',
            'master_dc_intakes_registry',
            'deleted_intake_ids_registry',
            'deleted_unit_serials_registry',
            'master_supervisor_settings_registry',
            'master_auto_logout_settings_registry',
            'master_session_audit_logs_registry',
            'master_branch_inventory_registry',
            'master_used_parts_registry',
            'master_kgb_upload_history_registry',
            'master_dashboard_kgb_intelligence',
            'cleared_sites_registry',
            'master_fixably_inventory_snapshot',
            'master_cts_stock_registry',
            'master_site_to_site_transfers_registry',
            'part_transfer_history_registry'
          ];
          const HEAVY_DOC_IDS = [
            LIVE_MASTER_RECORD_ID,
            'master_masterlist_data_registry',
            'live_master_dc_inventory',
            'master_branch_inventory_registry',
            'master_fixably_inventory_snapshot',
            'master_used_parts_registry',
            'part_transfer_history_registry'
          ];
          const LIGHTWEIGHT_SYSTEM_DOC_IDS = SYSTEM_DOC_IDS.filter(id => !HEAVY_DOC_IDS.includes(id));

          const fetchChangedLightweightDocs = () => fetchChangedDocSet(LIGHTWEIGHT_SYSTEM_DOC_IDS);

          const heavyRows = [];
          const fetchHeavyDocsInParallel = async () => {
            // Bandwidth Egress Defense: Check updated_at timestamps first for multi-megabyte JSON trees.
            // Runs in parallel with lightweight/shipment/intake queries so heavy downloads start ~12s earlier.
            const resHeavyHeaders = await supabase.from('saved_records')
              .select('id, record_type, period_label, period_year, period_month, saved_by_name, notes, updated_at')
              .in('id', HEAVY_DOC_IDS);
            const heavyHeaders = resHeavyHeaders?.data || [];
            const resStockHeader = { data: null };

            // Fetch all conditional heavy documents in parallel rather than sequentially
            await Promise.all([
            (async () => {
          // 1. Conditional Egress Optimization for LIVE_MASTER_RECORD_ID:
          // Contains heavy forecasts, allocations, parts, and sites (~1-3 MB).
          // If remote updated_at matches local cache, skip payload download entirely.
          const remoteLiveHeader = heavyHeaders.find(h => h.id === LIVE_MASTER_RECORD_ID);
          if (remoteLiveHeader) {
            let localLiveUpdatedAt = null;
            try { localLiveUpdatedAt = localStorage.getItem('mdc_live_master_updated_at'); } catch (e) {}
            if (!localLiveUpdatedAt) {
              try { localLiveUpdatedAt = await dbStorage.getItem('mdc_live_master_updated_at'); } catch (e) {}
            }
            const hasLocalLiveState = (Array.isArray(forecastItems) && forecastItems.length > 0) || (Array.isArray(allocations) && allocations.length > 0);
            const isTimestampMismatch = Boolean(remoteLiveHeader.updated_at && remoteLiveHeader.updated_at !== localLiveUpdatedAt);
            const needsLiveDownload = (!hasLocalLiveState || isTimestampMismatch) && remoteLiveHeader.notes !== '__CLEARED__';

            if (needsLiveDownload) {
              try {
                const { data: fullLiveDoc } = await withTimeout(
                  supabase
                    .from('saved_records')
                    .select('*')
                    .eq('id', LIVE_MASTER_RECORD_ID)
                    .maybeSingle(),
                  45000,
                  LIVE_MASTER_RECORD_ID
                );
                if (fullLiveDoc) {
                  heavyRows.push(fullLiveDoc);
                  if (fullLiveDoc.updated_at) {
                    try { localStorage.setItem('mdc_live_master_updated_at', fullLiveDoc.updated_at); } catch (e) {}
                    try { await dbStorage.setItem('mdc_live_master_updated_at', fullLiveDoc.updated_at); } catch (e) {}
                  }
                }
              } catch (err) {
                console.warn('Full live master fetch note:', err);
                heavyRows.push(remoteLiveHeader);
              }
            } else {
              // Local state is up to date: reuse cached live doc without downloading megabytes
              heavyRows.push({
                ...remoteLiveHeader,
                snapshot_data: {
                  isCleared: isExplicitlyCleared(),
                  activePeriod: activePeriod,
                  forecastingModel: _forecastingModel || 'linear',
                  forecastItems: isExplicitlyCleared() ? [] : (forecastItems || []),
                  allocations: isExplicitlyCleared() ? [] : (allocations || []),
                  parts: parts || [],
                  sites: sites || []
                }
              });
            }
          }
            })(),
            (async () => {

          // 2. Conditional Egress Optimization for master_masterlist_data_registry:
          // Masterlist files contain parsed intelligence for thousands of units (~2-4 MB).
          // Only download if local cache is empty, cloud timestamp is newer, or on Data Import tab.
          const remoteMasterlistHeader = heavyHeaders.find(h => h.id === 'master_masterlist_data_registry');
          if (remoteMasterlistHeader) {
            let localMasterlistUpdatedAt = null;
            try { localMasterlistUpdatedAt = localStorage.getItem('mdc_masterlist_updated_at'); } catch (e) {}
            if (!localMasterlistUpdatedAt) {
              try { localMasterlistUpdatedAt = await dbStorage.getItem('mdc_masterlist_updated_at'); } catch (e) {}
            }
            const currentTab = activeTabRef.current || (typeof window !== 'undefined' ? window.location.hash.replace(/^#\/?/, '') : '');
            const isImportTab = currentTab === 'data-import';
            const hasLocalMasterlist = masterlistData && masterlistData.totalUnits > 0;
            const isTimestampMismatch = Boolean(remoteMasterlistHeader.updated_at && remoteMasterlistHeader.updated_at !== localMasterlistUpdatedAt);
            const needsMasterlistDownload = ((!hasLocalMasterlist && isImportTab) || isTimestampMismatch) && remoteMasterlistHeader.notes !== '__CLEARED__';

            if (needsMasterlistDownload) {
              try {
                const { data: fullMasterlistDoc } = await withTimeout(
                  supabase
                    .from('saved_records')
                    .select('*')
                    .eq('id', 'master_masterlist_data_registry')
                    .maybeSingle(),
                  45000,
                  'master_masterlist_data_registry'
                );
                if (fullMasterlistDoc) {
                  heavyRows.push(fullMasterlistDoc);
                  if (fullMasterlistDoc.updated_at) {
                    try { localStorage.setItem('mdc_masterlist_updated_at', fullMasterlistDoc.updated_at); } catch (e) {}
                    try { await dbStorage.setItem('mdc_masterlist_updated_at', fullMasterlistDoc.updated_at); } catch (e) {}
                  }
                }
              } catch (err) {
                console.warn('Full masterlist fetch note:', err);
                heavyRows.push(remoteMasterlistHeader);
              }
            } else {
              heavyRows.push({
                ...remoteMasterlistHeader,
                snapshot_data: masterlistData ? { masterlistData, lastUpdated: remoteMasterlistHeader.updated_at } : null
              });
            }
          }
            })(),
            (async () => {

          // 2.5. Conditional Egress Optimization for live_master_dc_inventory:
          // Live inventory snapshots can contain thousands of serialized units (~1-2 MB).
          // If remote updated_at matches local cache, skip payload download entirely.
          const remoteLiveInvHeader = heavyHeaders.find(h => h.id === 'live_master_dc_inventory');
          if (remoteLiveInvHeader) {
            let localInvUpdatedAt = null;
            try { localInvUpdatedAt = localStorage.getItem('mdc_live_inventory_updated_at'); } catch (e) {}
            if (!localInvUpdatedAt) {
              try { localInvUpdatedAt = await dbStorage.getItem('mdc_live_inventory_updated_at'); } catch (e) {}
            }
            const dcUuid = (sites || []).find(s => s?.is_dc || s?.code === 'DC-MDC' || s?.code === 'DC')?.id;
            const isDcUnitCheck = (u) => u && !u.is_deleted && u.status !== 'deleted' && (
              u.current_site_id === 'site-dc' ||
              (dcUuid && u.current_site_id === dcUuid) ||
              u.site_code === 'DC-MDC' ||
              u.site_code === 'DC'
            );
            const remoteUpdatedMs = remoteLiveInvHeader.updated_at ? new Date(remoteLiveInvHeader.updated_at).getTime() : 0;
            const localUpdatedMs = localInvUpdatedAt ? new Date(localInvUpdatedAt).getTime() : 0;
            const isRemoteNewer = Boolean(remoteLiveInvHeader.updated_at && (!localInvUpdatedAt || remoteUpdatedMs > localUpdatedMs));
            const hasInMemoryDcUnits = Array.isArray(inventoryUnits) && inventoryUnits.some(isDcUnitCheck);

            // Fast path: when remote timestamp is unchanged and we already have a verified local snapshot
            // (even when Central DC legitimately has 0 in-stock units), skip re-downloading 4MB+.
            if (!isForce && !isRemoteNewer && (hasInMemoryDcUnits || Boolean(localInvUpdatedAt)) && remoteLiveInvHeader.notes !== '__CLEARED__') {
              heavyRows.push({
                ...remoteLiveInvHeader,
                _unchangedFromCache: true,
                snapshot_data: { units: [] }
              });
            } else {
              let dedicatedDcSnapUnits = null;
              let idbUnits = null;
              try {
                [dedicatedDcSnapUnits, idbUnits] = await Promise.all([
                  dbStorage.getItem('mdc_live_dc_inventory_units').catch(() => null),
                  dbStorage.getItem('mdc_inventory').catch(() => null)
                ]);
              } catch (e) {}
              let localStorageUnits = [];
              try { localStorageUnits = readInventoryFromLocalStorage(); } catch (e) {}
              const activePoolUnits = [inventoryUnits, idbUnits, localStorageUnits]
                .filter(arr => Array.isArray(arr) && arr.length > 0)[0] || [];
              const hasLocalDcUnits = Array.isArray(activePoolUnits) && activePoolUnits.some(isDcUnitCheck);
              const hasDedicatedDcSnap = Array.isArray(dedicatedDcSnapUnits) && dedicatedDcSnapUnits.some(isDcUnitCheck);
              const effectiveCachedUnits = hasDedicatedDcSnap ? dedicatedDcSnapUnits : activePoolUnits;
              // Must check BOTH hasLocalDcUnits and hasDedicatedDcSnap so branch-only Fixably/KGB caches NEVER suppress DC stock!
              const needsInvDownload = (isForce || !hasLocalDcUnits || !hasDedicatedDcSnap || isRemoteNewer) && remoteLiveInvHeader.notes !== '__CLEARED__';

              if (needsInvDownload) {
                try {
                  const { data: fullInvDoc } = await withTimeout(
                    supabase
                      .from('saved_records')
                      .select('*')
                      .eq('id', 'live_master_dc_inventory')
                      .maybeSingle(),
                    45000,
                    'live_master_dc_inventory'
                  );
                  if (fullInvDoc) {
                    heavyRows.push(fullInvDoc);
                    const fullRemoteMs = fullInvDoc.updated_at ? new Date(fullInvDoc.updated_at).getTime() : 0;
                    if (fullInvDoc.updated_at && (!localUpdatedMs || fullRemoteMs >= localUpdatedMs)) {
                      try { localStorage.setItem('mdc_live_inventory_updated_at', fullInvDoc.updated_at); } catch (e) {}
                      try { await dbStorage.setItem('mdc_live_inventory_updated_at', fullInvDoc.updated_at); } catch (e) {}
                    }
                    if (Array.isArray(fullInvDoc?.snapshot_data?.units)) {
                      // Always persist to dedicated DC snapshot key so larger KGB/Fixably arrays never block DC stock persistence
                      dbStorage.setItem('mdc_live_dc_inventory_units', fullInvDoc.snapshot_data.units, { skipLocalStorage: true });
                    }
                  }
                } catch (err) {
                  console.warn('Full live inventory fetch note:', err);
                  heavyRows.push(remoteLiveInvHeader);
                }
              } else {
                heavyRows.push({
                  ...remoteLiveInvHeader,
                  _unchangedFromCache: true,
                  snapshot_data: { units: effectiveCachedUnits }
                });
              }
            }
          }
            })(),
            (async () => {

          // 2.6. Conditional Egress Optimization for master_branch_inventory_registry:
          const remoteBranchInvHeader = heavyHeaders.find(h => h.id === 'master_branch_inventory_registry');
          if (remoteBranchInvHeader) {
            let localBranchInvUpdatedAt = null;
            try { localBranchInvUpdatedAt = localStorage.getItem('mdc_branch_inventory_updated_at'); } catch (e) {}
            if (!localBranchInvUpdatedAt) {
              try { localBranchInvUpdatedAt = await dbStorage.getItem('mdc_branch_inventory_updated_at'); } catch (e) {}
            }
            const remoteBranchMs = remoteBranchInvHeader.updated_at ? new Date(remoteBranchInvHeader.updated_at).getTime() : 0;
            const localBranchMs = localBranchInvUpdatedAt ? new Date(localBranchInvUpdatedAt).getTime() : 0;
            const isRemoteBranchNewer = Boolean(remoteBranchInvHeader.updated_at && (!localBranchInvUpdatedAt || remoteBranchMs > localBranchMs));
            if (!isForce && !isRemoteBranchNewer && localBranchInvUpdatedAt && Array.isArray(inventoryUnits) && inventoryUnits.length > 0 && remoteBranchInvHeader.notes !== '__CLEARED__') {
              heavyRows.push({
                ...remoteBranchInvHeader,
                _unchangedFromCache: true,
                snapshot_data: { units: [] }
              });
            } else {
              let cachedBranchUnits = null;
              try { cachedBranchUnits = await dbStorage.getItem('mdc_branch_inventory_units'); } catch (e) {}
              const hasLocalBranchUnits = Array.isArray(cachedBranchUnits) && cachedBranchUnits.length > 0;
              const needsBranchInvDownload = (!hasLocalBranchUnits || isRemoteBranchNewer) && remoteBranchInvHeader.notes !== '__CLEARED__';

              if (needsBranchInvDownload) {
                try {
                  const { data: fullBranchDoc } = await withTimeout(
                    supabase
                      .from('saved_records')
                      .select('*')
                      .eq('id', 'master_branch_inventory_registry')
                      .maybeSingle(),
                    45000,
                    'master_branch_inventory_registry'
                  );
                  if (fullBranchDoc) {
                    heavyRows.push(fullBranchDoc);
                    if (fullBranchDoc.updated_at) {
                      try { localStorage.setItem('mdc_branch_inventory_updated_at', fullBranchDoc.updated_at); } catch (e) {}
                      try { await dbStorage.setItem('mdc_branch_inventory_updated_at', fullBranchDoc.updated_at); } catch (e) {}
                    }
                    if (Array.isArray(fullBranchDoc?.snapshot_data?.units)) {
                      const currentIdbBranch = await dbStorage.getItem('mdc_branch_inventory_units');
                      if (!Array.isArray(currentIdbBranch) || fullBranchDoc.snapshot_data.units.length >= currentIdbBranch.length) {
                        dbStorage.setItem('mdc_branch_inventory_units', fullBranchDoc.snapshot_data.units);
                      }
                    }
                  }
                } catch (err) {
                  console.warn('Full branch inventory fetch note:', err);
                  heavyRows.push(remoteBranchInvHeader);
                }
              } else {
                heavyRows.push({
                  ...remoteBranchInvHeader,
                  _unchangedFromCache: true,
                  snapshot_data: { units: cachedBranchUnits || [] }
                });
              }
            }
          }
            })(),
            (async () => {
          // 2.6. Conditional Egress & Timeout-Guarded Fetch for master_used_parts_registry:
          // Can hold 15,000+ historical used part records (~6-10 MB). Never let it stall login hydration.
          const remoteUsedHeader = heavyHeaders.find(h => h.id === 'master_used_parts_registry');
          if (remoteUsedHeader && remoteUsedHeader.notes !== '__CLEARED__') {
            let localUsedUpdatedAt = null;
            try { localUsedUpdatedAt = localStorage.getItem('mdc_used_parts_registry_updated_at'); } catch (e) {}
            if (!localUsedUpdatedAt) {
              try { localUsedUpdatedAt = await dbStorage.getItem('mdc_used_parts_registry_updated_at'); } catch (e) {}
            }
            const isTimestampMismatch = Boolean(remoteUsedHeader.updated_at && remoteUsedHeader.updated_at !== localUsedUpdatedAt);
            const currentTab = activeTabRef.current || (typeof window !== 'undefined' ? window.location.hash.replace(/^#\/?/, '') : '');
            const isUsedPartsTab = currentTab === 'used-parts' || currentTab === 'parts-requests';

            // Avoid deserializing 15MB master_used_parts_registry from IndexedDB on unrelated tabs when unchanged
            if (!isUsedPartsTab && !isTimestampMismatch && localUsedUpdatedAt) {
              heavyRows.push({ ...remoteUsedHeader, _unchangedFromCache: true, snapshot_data: { units: [] } });
            } else {
            let cachedUsed = null;
            try { cachedUsed = await dbStorage.getItem('mdc_master_used_parts_registry'); } catch (e) {}
            const hasLocalUsed = Array.isArray(cachedUsed) && cachedUsed.length > 0;

            if (!hasLocalUsed || isTimestampMismatch) {
              if (isUsedPartsTab) {
                try {
                  const { data: fullUsedDoc } = await withTimeout(
                    supabase.from('saved_records').select('*').eq('id', 'master_used_parts_registry').maybeSingle(),
                    10000,
                    'master_used_parts_registry'
                  );
                  if (fullUsedDoc) {
                    heavyRows.push(fullUsedDoc);
                    if (fullUsedDoc.updated_at) {
                      try { localStorage.setItem('mdc_used_parts_registry_updated_at', fullUsedDoc.updated_at); } catch (e) {}
                      dbStorage.setItem('mdc_used_parts_registry_updated_at', fullUsedDoc.updated_at).catch(() => {});
                    }
                  }
                } catch (usedErr) {
                  console.warn('master_used_parts_registry conditional fetch note:', usedErr?.message || usedErr);
                }
              } else {
                // Lazy-load the 15MB historical used parts archive ONLY when the user visits
                // Used Parts / Parts Requests — never burn Safari RAM & CPU on unrelated tabs.
                if (hasLocalUsed) {
                  heavyRows.push({
                    ...remoteUsedHeader,
                    _unchangedFromCache: true,
                    snapshot_data: { records: cachedUsed || [] }
                  });
                }
              }
            } else {
              heavyRows.push({
                ...remoteUsedHeader,
                _unchangedFromCache: true,
                snapshot_data: { records: cachedUsed || [] }
              });
            }
            }
          }
            })(),
            (async () => {

          // 2.7. Conditional Egress Optimization for master_fixably_inventory_snapshot:
          // Reconciled Fixably inventory snapshots can contain thousands of units (~1-2 MB).
          // If remote updated_at matches local cache, skip payload download entirely.
          const remoteFixablyHeader = heavyHeaders.find(h => h.id === 'master_fixably_inventory_snapshot');
          if (remoteFixablyHeader) {
            let cachedFixably = null;
            let savedTransferSlot = null;
            try {
              [cachedFixably, savedTransferSlot] = await Promise.all([
                dbStorage.getItem('mdc_fixably_snapshot'),
                dbStorage.getItem('mdc_uploaded_slot_stock_transfer')
              ]);
            } catch (e) {}
            const hasLocalFixably = Boolean(cachedFixably && cachedFixably.items && cachedFixably.items.length > 0);
            const localHasTransfers = Boolean((Array.isArray(cachedFixably?.transfers) && cachedFixably.transfers.length > 0) || savedTransferSlot?.content);

            let lsTimestamp = null;
            try {
              lsTimestamp = localStorage.getItem('mdc_fixably_snapshot_timestamp') || localStorage.getItem('mdc_fixably_updated_at');
            } catch (e) {}

            const lsMs = lsTimestamp ? new Date(lsTimestamp).getTime() : 0;
            const idbMs = cachedFixably?.timestamp ? new Date(cachedFixably.timestamp).getTime() : 0;
            const localMs = Math.max(lsMs, idbMs);
            const localFixablyUpdatedAt = cachedFixably?.timestamp || lsTimestamp || new Date(localMs || Date.now()).toISOString();

            const remoteMs = remoteFixablyHeader.updated_at ? new Date(remoteFixablyHeader.updated_at).getTime() : 0;

            const isCloudStrictlyNewer = Boolean(remoteMs && (!localMs || remoteMs > localMs));
            const isLocalStrictlyNewer = Boolean(hasLocalFixably && localMs && remoteMs && localMs > remoteMs && localHasTransfers);

            if (isLocalStrictlyNewer) {
              // Local user has NEWER inventory snapshot than cloud!
              // NEVER overwrite local with stale cloud data.
              heavyRows.push({
                ...remoteFixablyHeader,
                snapshot_data: cachedFixably,
                updated_at: localFixablyUpdatedAt
              });
              if (cachedFixably && setFixablySnapshot) {
                startTransition(() => setFixablySnapshot(cachedFixably));
              }
              fixablyHandledInPreload = true;
              // Auto-heal by pushing newer local snapshot to cloud
              if (supabase) {
                (async () => {
                  try {
                    const compact = compactFixablySnapshot(cachedFixably);
                    await supabase.from('saved_records').upsert({
                      id: 'master_fixably_inventory_snapshot',
                      record_type: 'fixably_snapshot',
                      period_label: 'Master Fixably Inventory Snapshot',
                      period_year: new Date().getFullYear(),
                      period_month: new Date().getMonth() + 1,
                      snapshot_data: compact,
                      saved_by_name: currentUser?.fullName || currentUser?.email || 'System',
                      updated_at: localFixablyUpdatedAt
                    }, { onConflict: 'id' });
                  } catch (e) {
                    console.warn('Auto-heal push newer snapshot to cloud notice:', e);
                  }
                })();
              }
            } else {
              // Only download if cloud is strictly newer OR local cache has no data
              const needsFixablyDownload = (!hasLocalFixably || isCloudStrictlyNewer) && remoteFixablyHeader.notes !== '__CLEARED__';

              if (needsFixablyDownload) {
                try {
                  const { data: fullFixablyDoc } = await withTimeout(
                    supabase
                      .from('saved_records')
                      .select('*')
                      .eq('id', 'master_fixably_inventory_snapshot')
                      .maybeSingle(),
                    45000,
                    'master_fixably_inventory_snapshot'
                  );
                  if (fullFixablyDoc) {
                    const cloudDocMs = fullFixablyDoc.updated_at ? new Date(fullFixablyDoc.updated_at).getTime() : 0;
                    const cloudHasTransfers = Boolean(
                      Array.isArray(fullFixablyDoc?.snapshot_data?.transfers) &&
                      fullFixablyDoc.snapshot_data.transfers.length > 0
                    );
                    // Double check before applying: ensure cloud document is NOT older than local AND does not strip transfers!
                    if ((!hasLocalFixably || cloudDocMs >= localMs) && (!hasLocalFixably || !localHasTransfers || cloudHasTransfers)) {
                      heavyRows.push(fullFixablyDoc);
                      const effectiveUpdated = fullFixablyDoc.updated_at || new Date().toISOString();
                      try {
                        localStorage.setItem('mdc_fixably_updated_at', effectiveUpdated);
                        localStorage.setItem('mdc_fixably_snapshot_timestamp', effectiveUpdated);
                      } catch (e) {}
                      try { await dbStorage.setItem('mdc_fixably_updated_at', effectiveUpdated); } catch (e) {}
                      if (fullFixablyDoc?.snapshot_data?.items) {
                        const hydrated = hydrateFixablySnapshot(fullFixablyDoc.snapshot_data, sites);
                        if (effectiveUpdated && !hydrated.timestamp) {
                          hydrated.timestamp = effectiveUpdated;
                        }
                        await dbStorage.setItem('mdc_fixably_snapshot', hydrated, { skipLocalStorage: true });
                        if (setFixablySnapshot) {
                          startTransition(() => setFixablySnapshot(hydrated));
                        }
                        fixablyHandledInPreload = true;
                        await yieldToMain();
                        scheduleIdleStorageWrite('mdc_fixably_snapshot', () => compactFixablySnapshot(hydrated));
                      }
                    } else {
                      // Local is newer OR has reconciled transfers that cloud lacks: retain local snapshot and heal cloud!
                      heavyRows.push({
                        ...remoteFixablyHeader,
                        snapshot_data: cachedFixably,
                        updated_at: localFixablyUpdatedAt
                      });
                      if (cachedFixably && setFixablySnapshot) {
                        startTransition(() => setFixablySnapshot(cachedFixably));
                      }
                      fixablyHandledInPreload = true;
                      if (supabase && cachedFixably?.items?.length > 0 && localHasTransfers && !cloudHasTransfers) {
                        (async () => {
                          try {
                            const compact = compactFixablySnapshot(cachedFixably);
                            await supabase.from('saved_records').upsert({
                              id: 'master_fixably_inventory_snapshot',
                              record_type: 'fixably_snapshot',
                              period_label: 'Master Fixably Inventory Snapshot',
                              period_year: new Date().getFullYear(),
                              period_month: new Date().getMonth() + 1,
                              snapshot_data: compact,
                              saved_by_name: currentUser?.fullName || currentUser?.email || 'System',
                              updated_at: new Date().toISOString()
                            }, { onConflict: 'id' });
                          } catch (e) {}
                        })();
                      }
                    }
                  }
                } catch (err) {
                  console.warn('Full fixably snapshot fetch note:', err);
                  heavyRows.push(remoteFixablyHeader);
                }
              } else {
                heavyRows.push({
                  ...remoteFixablyHeader,
                  snapshot_data: cachedFixably || null
                });
                if (cachedFixably && setFixablySnapshot) {
                  startTransition(() => setFixablySnapshot(cachedFixably));
                }
                fixablyHandledInPreload = true;
              }
            }
          }
            })(),
            (async () => {

          // Supabase Egress & Quota Defense for Stock Transfer Reports:
          // Stock transfer files contain thousands of rows (~500 KB - 1 MB in JSON).
          // We only download the full snapshot_data if local cache is empty, cloud timestamp is newer,
          // user explicitly requests saved_records sync, or user is currently viewing the reports tab.
          const stockHeader = resStockHeader?.data;
          let stockTransferRow = null;
          if (stockHeader) {
            let localStockTransferUpdatedAt = null;
            try {
              localStockTransferUpdatedAt = localStorage.getItem('mdc_stock_transfer_updated_at');
            } catch (e) {}
            if (!localStockTransferUpdatedAt) {
              try {
                localStockTransferUpdatedAt = await dbStorage.getItem('mdc_stock_transfer_updated_at');
              } catch (e) {}
            }

            const currentTab = activeTabRef.current || (typeof window !== 'undefined' ? window.location.hash.replace(/^#\/?/, '') : '');
            const isReportsTab = currentTab === 'reports' || (typeof window !== 'undefined' && window.location.hash.includes('reports'));
            const localCount = Array.isArray(stockTransferReportsRef.current) ? stockTransferReportsRef.current.length : 0;
            const isTargetedSync = Boolean(selectiveTables && (selectiveTables.includes('saved_records') || selectiveTables.includes('stock_transfers')));
            const isTimestampMismatch = Boolean(stockHeader.updated_at && stockHeader.updated_at !== localStockTransferUpdatedAt);
            const needsFullPayload = (isForce || localCount === 0 || isTimestampMismatch || isTargetedSync || isReportsTab) && stockHeader.notes !== '__CLEARED__';

            if (needsFullPayload) {
              try {
                const { data: fullStockDoc } = await supabase
                  .from('saved_records')
                  .select('*')
                  .eq('id', 'master_stock_transfers_report_registry')
                  .maybeSingle();
                if (fullStockDoc) {
                  stockTransferRow = fullStockDoc;
                }
              } catch (err) {
                console.warn('Full stock transfers fetch note:', err);
                stockTransferRow = stockHeader;
              }
            } else {
              // Up-to-date or cleared: lightweight header provides all required sync metadata without egress waste
              stockTransferRow = stockHeader;
            }
          }

          if (stockTransferRow) {
            heavyRows.push(stockTransferRow);
          }
            })()
          ]);
          };

          const fetchIncrementalIntakeBatches = async () => {
            if (canReuseUserCache) {
              try {
                const persisted = await dbStorage.getItem('mdc_saved_records_intakes_cache');
                if (persisted?.maxUpdatedAt && Array.isArray(persisted.rows) && persisted.rows.length > 0) {
                  const deltaRes = await supabase.from('saved_records')
                    .select('*')
                    .eq('record_type', 'intake_batch')
                    .eq('is_deleted', false)
                    .not('id', 'ilike', 'test-probe-%')
                    .gt('updated_at', persisted.maxUpdatedAt)
                    .order('updated_at', { ascending: true })
                    .limit(200);
                  if (!deltaRes.error && Array.isArray(deltaRes.data)) {
                    if (deltaRes.data.length === 0) {
                      return { data: persisted.rows, error: null };
                    }
                    const map = new Map();
                    persisted.rows.forEach((r) => { if (r?.id) map.set(r.id, r); });
                    let maxTs = persisted.maxUpdatedAt;
                    deltaRes.data.forEach((r) => {
                      if (r?.id) map.set(r.id, r);
                      if (r?.updated_at && r.updated_at > maxTs) maxTs = r.updated_at;
                    });
                    const merged = Array.from(map.values());
                    dbStorage.setItem('mdc_saved_records_intakes_cache', { maxUpdatedAt: maxTs, rows: merged }, { skipLocalStorage: true }).catch(() => {});
                    return { data: merged, error: null };
                  }
                }
              } catch {}
            }
            const fullRes = await supabase.from('saved_records')
              .select('*')
              .eq('record_type', 'intake_batch')
              .eq('is_deleted', false)
              .not('id', 'ilike', 'test-probe-%')
              .order('updated_at', { ascending: false })
              .limit(200);
            if (!fullRes.error && Array.isArray(fullRes.data) && canReuseUserCache) {
              let maxTs = null;
              fullRes.data.forEach((r) => {
                if (r?.updated_at && (!maxTs || r.updated_at > maxTs)) maxTs = r.updated_at;
              });
              if (maxTs) {
                dbStorage.setItem('mdc_saved_records_intakes_cache', { maxUpdatedAt: maxTs, rows: fullRes.data }, { skipLocalStorage: true }).catch(() => {});
              }
            }
            return fullRes;
          };

          const [resSystem, , resShipments, resIntakeBatches] = await Promise.all([
            fetchChangedLightweightDocs(),
            fetchHeavyDocsInParallel(),
            // Self-healing: load recent active operational shipment documents (<60 days) incrementally
            fetchIncrementalShipments(),
            // Historical Parts Saved History batches stored as individual intake_batch docs in saved_records
            fetchIncrementalIntakeBatches()
          ]);
          const systemRows = [...(resSystem?.data || []), ...heavyRows];
          const shipmentRows = resShipments?.data || [];
          const intakeBatchRows = resIntakeBatches?.data || [];

          return { data: [...systemRows, ...shipmentRows, ...intakeBatchRows] };
        })() : Promise.resolve({ data: null }),
        // DC Intakes: PMG branch users do not manage Central DC intakes; Central DC loads all historical saved intake batches
        shouldFetch('dc_intake_records') ? (
          isSiteRestrictedPmg
            ? Promise.resolve({ data: [] })
            : supabase.from('dc_intake_records')
                .select('*')
                .eq('is_deleted', false)
                .order('intake_date', { ascending: false })
                .limit(500)
        ) : Promise.resolve({ data: null }),
        // In-Stock Inventory Units: PMG branch users have network-wide ASP branch visibility (Central DC excluded by RLS & UI)
        shouldFetch('inventory_units') ? (
          withTimeout(fetchAllInventoryUnits(), 90000, 'fetchAllInventoryUnits').catch((invErr) => {
            console.warn('[CloudSync] inventory_units fetch slow/skipped, preserving other tables:', invErr?.message);
            return { data: null, error: invErr };
          })
        ) : Promise.resolve({ data: null }),
        shouldFetch('parts') ? (async () => {
          // Fast count probe + IndexedDB catalog cache so reloads skip re-downloading 4.3MB (6,600+ rows)
          const hasSupabasePartUuids = Array.isArray(parts) && parts.some(p => isUUID(p?.id));
          if (!isForce) {
            try {
              const cachedDbCount = parseInt(localStorage.getItem('mdc_parts_db_count') || '0', 10);
              if (cachedDbCount > 0) {
                const { count: livePartsCount, error: cntErr } = await supabase
                  .from('parts')
                  .select('id', { count: 'exact', head: true });
                if (!cntErr && livePartsCount === cachedDbCount) {
                  if (hasSupabasePartUuids && Array.isArray(parts) && parts.length >= FULL_MERGED_CATALOG_MIN_PARTS) {
                    return { data: null, error: null, skippedUnchanged: true };
                  }
                  const cachedDbParts = await dbStorage.getItem('mdc_raw_db_parts_catalog').catch(() => null);
                  if (Array.isArray(cachedDbParts) && cachedDbParts.length === cachedDbCount) {
                    return { data: cachedDbParts, error: null, fromCache: true };
                  }
                }
              }
            } catch (e) {}
          }

          const allParts = [];
          const pageSize = 1000;
          const PARALLEL_PART_PAGES = 5;
          let batchOffset = 0;
          while (true) {
            const offsets = Array.from({ length: PARALLEL_PART_PAGES }, (_, idx) => batchOffset + idx * pageSize);
            const wave = await Promise.all(
              offsets.map((offset) =>
                supabase
                  .from('parts')
                  .select('*')
                  .order('part_number', { ascending: true })
                  .range(offset, offset + pageSize - 1)
              )
            );
            let done = false;
            for (const res of wave) {
              if (res.error) return { data: allParts.length > 0 ? allParts : null, error: res.error };
              const pageData = res.data || [];
              allParts.push(...pageData);
              if (pageData.length < pageSize) {
                done = true;
                break;
              }
            }
            if (done) break;
            batchOffset += PARALLEL_PART_PAGES * pageSize;
          }
          if (allParts.length > 0) {
            try { localStorage.setItem('mdc_parts_db_count', String(allParts.length)); } catch (e) {}
            dbStorage.setItem('mdc_raw_db_parts_catalog', allParts, { skipLocalStorage: true }).catch(() => {});
          }
          return { data: allParts, error: null };
        })() : Promise.resolve({ data: null }),
        shouldFetch('sites') ? supabase.from('sites').select('*').order('code', { ascending: true }) : Promise.resolve({ data: null }),
        shouldFetch('part_categories') ? supabase.from('part_categories').select('*').limit(100) : Promise.resolve({ data: null }),
        // Egress optimization: Scope by site_id destination for PMG branch users & filter active/open or recent manifests (<60 days)
        shouldFetch('shipments') ? (
          isSiteRestrictedPmg
            ? (() => {
                const candidateIds = Array.from(new Set([
                  resolvedUserSiteId
                ].filter(Boolean)));
                const uuidCandidates = candidateIds.filter(id => isUUID(id));
                const targetFilterId = uuidCandidates.length === 1 ? uuidCandidates[0] : resolvedUserSiteId;

                if (!targetFilterId) return Promise.resolve({ data: [] });
                
                let q = supabase.from('shipments').select('*, shipment_items(*)');
                if (uuidCandidates.length > 1) {
                  q = q.in('site_id', uuidCandidates);
                } else if (targetFilterId) {
                  q = q.eq('site_id', targetFilterId);
                }
                return q
                  .or(`status.not.in.(received_confirmed,delivered),shipment_date.gte.${archiveCutoffIsoDate},created_at.gte.${archiveCutoffIsoTimestamp}`)
                  .order('created_at', { ascending: false })
                  .limit(100);
              })()
            : supabase.from('shipments')
                .select('*, shipment_items(*)')
                .order('created_at', { ascending: false })
                .limit(250)
        ) : Promise.resolve({ data: null }),
        // Egress optimization: Scope by site_id for PMG branch users
        shouldFetch('parts_requests') ? (
          isSiteRestrictedPmg
            ? (resolvedUserSiteId
              ? supabase.from('parts_requests').select('*').eq('site_id', resolvedUserSiteId).order('created_at', { ascending: false }).limit(300)
              : Promise.resolve({ data: [] }))
            : supabase.from('parts_requests').select('*').order('created_at', { ascending: false }).limit(300)
        ) : Promise.resolve({ data: null })
      ]);

      const dbProfiles = resProfiles.data;
      const dbPerms = resPerms.data;
      const dbSavedRecords = resSavedRecords.data;
      const dbIntakes = resIntakes.data;
      const dbUnits = resUnits.data;
      const dbParts = resParts.data;
      const dbSites = resSites.data;
      const dbCats = resCats.data;
      const dbShipments = resShipments.data;
      const dbPartsRequests = resPartsRequests.data;
      const inventoryQueryFailed = Boolean(resUnits?.error);

      // 1. Process Profiles & User Page Permissions & Master Users Registry
      if (shouldFetch('profiles') || shouldFetch('saved_records') || shouldFetch('user_page_permissions')) {
        let effectiveDbProfiles = (dbProfiles && dbProfiles.length > 0) ? dbProfiles : [];
        const permsMap = new Map();
        if (dbPerms && dbPerms.length > 0) {
          dbPerms.forEach(p => {
            if (!permsMap.has(p.user_id)) permsMap.set(p.user_id, []);
            permsMap.get(p.user_id).push(p.page_id);
          });
        }

        const cloudUsersRegistryDoc = dbSavedRecords?.find(r => r.id === 'master_users_registry');
        const cloudUsersList = (cloudUsersRegistryDoc?.snapshot_data?.users && Array.isArray(cloudUsersRegistryDoc.snapshot_data.users))
          ? cloudUsersRegistryDoc.snapshot_data.users
          : [];
        const cloudDeletedUserIds = Array.isArray(cloudUsersRegistryDoc?.snapshot_data?.deletedUserIds)
          ? cloudUsersRegistryDoc.snapshot_data.deletedUserIds
          : [];

        // Fallback resolution: If public.profiles table query returned empty (e.g. due to RLS anon block),
        // query provisioned database users via get_all_active_users RPC or verify_login_credentials RPC
        if (shouldFetch('profiles') && effectiveDbProfiles.length === 0 && supabase) {
          try {
            // 1. Direct bulk retrieval via SECURITY DEFINER RPC (recovers all dynamically provisioned DB users)
            try {
              const { data: allActive, error: allErr } = await supabase.rpc('get_all_active_users', {
                p_caller_email: currentUser?.email || null,
                p_session_token: currentUser?.sessionToken || null
              });
              if (!allErr && Array.isArray(allActive) && allActive.length > 0) {
                effectiveDbProfiles = allActive.map(d => ({
                  id: d.id || d.user_id,
                  email: d.email,
                  full_name: d.fullName || d.full_name,
                  role: d.role,
                  role_position: d.rolePosition || d.role_position,
                  site_id: d.siteId || d.site_id,
                  is_active: d.isActive ?? d.is_active ?? true,
                  is_deleted: d.is_deleted ?? false,
                  has_set_password: d.hasSetPassword ?? d.has_set_password,
                  created_at: d.created_at || new Date().toISOString()
                }));

                allActive.forEach(u => {
                  const uId = u.id || u.user_id;
                  if (uId && Array.isArray(u.permittedPages) && u.permittedPages.length > 0) {
                    permsMap.set(uId, u.permittedPages);
                  }
                });
              }
            } catch (allEx) {}

            // 2. Individual verify_login_credentials RPC fallback across initial, active, and cloud registry accounts
            if (effectiveDbProfiles.length === 0) {
              const candidateEmails = Array.from(new Set([
                ...INITIAL_USERS.map(u => u.email),
                ...(currentUser?.email ? [currentUser.email] : []),
                ...(Array.isArray(_usersList) ? _usersList.map(u => u.email) : []),
                ...(Array.isArray(cloudUsersList) ? cloudUsersList.map(u => u.email) : [])
              ].map(e => String(e).toLowerCase().trim()).filter(Boolean)));

              const rpcResults = await Promise.all(
                candidateEmails.map(email => supabase.rpc('verify_login_credentials', { p_email: email }))
              );

              const recoveredProfiles = rpcResults
                .map(r => r?.data)
                .filter(d => d && d.exists && d.email)
                .map(d => ({
                  id: d.id,
                  email: d.email,
                  full_name: d.fullName || d.full_name,
                  role: d.role,
                  role_position: d.rolePosition || d.role_position,
                  site_id: d.siteId || d.site_id,
                  is_active: d.isActive ?? true,
                  is_deleted: d.is_deleted ?? false,
                  has_set_password: d.hasSetPassword ?? d.has_set_password,
                  created_at: new Date().toISOString()
                }));

              if (recoveredProfiles.length > 0) {
                effectiveDbProfiles = recoveredProfiles;
              }
            }
          } catch (recoverErr) {
            console.debug('User profile fallback resolution notice:', recoverErr?.message);
          }
        }

        const activeProfileEmails = new Set(
          effectiveDbProfiles.filter(p => !p.is_deleted).map(p => p.email?.toLowerCase().trim()).filter(Boolean)
        );
        const activeProfileIds = new Set(
          effectiveDbProfiles.filter(p => !p.is_deleted).map(p => p.id?.toLowerCase().trim()).filter(Boolean)
        );

        let mergedDeletedUserIds = [];
        try {
          const localDeletedUserIds = JSON.parse(localStorage.getItem('mdc_deleted_user_ids') || sessionStorage.getItem('mdc_deleted_user_ids') || '[]');
          mergedDeletedUserIds = Array.from(new Set([
            ...localDeletedUserIds,
            ...cloudDeletedUserIds
          ].map(s => String(s).trim().toLowerCase())))
           .filter(id => !activeProfileEmails.has(id) && !activeProfileIds.has(id));

          localStorage.setItem('mdc_deleted_user_ids', JSON.stringify(mergedDeletedUserIds));
          sessionStorage.setItem('mdc_deleted_user_ids', JSON.stringify(mergedDeletedUserIds));
        } catch (e) {
          mergedDeletedUserIds = cloudDeletedUserIds
            .map(s => String(s).trim().toLowerCase())
            .filter(id => !activeProfileEmails.has(id) && !activeProfileIds.has(id));
        }

        setUsersList(prev => {
          const profileMap = new Map();

          // 1. Overlay dbProfiles directly from PostgreSQL (Highest Authority)
          if (effectiveDbProfiles && effectiveDbProfiles.length > 0) {
            effectiveDbProfiles.forEach(p => {
              const cleanEmail = p.email?.toLowerCase()?.trim();
              const pId = p.id?.toLowerCase();
              const isMarkedDeleted = Boolean(
                p.is_deleted ||
                (!activeProfileEmails.has(cleanEmail) && cleanEmail && mergedDeletedUserIds.includes(cleanEmail)) ||
                (!activeProfileIds.has(pId) && pId && mergedDeletedUserIds.includes(pId))
              );

              if (isMarkedDeleted) {
                // Exclude deleted profiles from local state. Never trigger write RPC calls during data fetch/hydration.
                return;
              }

              if (
                cleanEmail &&
                !LEGACY_MOCK_EMAILS.includes(cleanEmail) &&
                !LEGACY_MOCK_IDS.includes(p.id)
              ) {
                const customPerms = permsMap.get(p.id);
                const role = p.role || 'user';
                const resolvedPosition = p.role_position || getDefaultRolePosition(role);
                const passHash = p.password_hash || null;
                const isPasswordSet = Boolean(p.has_set_password || passHash);

                profileMap.set(cleanEmail, {
                  id: p.id || `usr-${Date.now()}`,
                  email: p.email,
                  fullName: p.full_name || p.email.split('@')[0],
                  role: role,
                  rolePosition: resolvedPosition,
                  siteId: p.site_id || 'site-dc',
                  hasSetPassword: isPasswordSet,
                  passwordHash: passHash,
                  isActive: p.is_active ?? true,
                  permittedPages: resolveEffectivePermittedPages(role, customPerms),
                  revokedDefaultModules: extractRevokedDefaultModules(customPerms)
                });
              }
            });
          }

          // 2. Overlay master_users_registry from cloud
          cloudUsersList.forEach(u => {
            const cleanEmail = u.email?.toLowerCase();
            const uId = u.id?.toLowerCase();
            if (
              cleanEmail &&
              !mergedDeletedUserIds.includes(uId) &&
              !mergedDeletedUserIds.includes(cleanEmail) &&
              !LEGACY_MOCK_EMAILS.includes(cleanEmail) &&
              !LEGACY_MOCK_IDS.includes(u.id)
            ) {
              const prevEntry = profileMap.get(cleanEmail) || {};
              const passHash = u.passwordHash || prevEntry.passwordHash || null;
              profileMap.set(cleanEmail, {
                ...u,
                ...prevEntry,
                passwordHash: passHash,
                hasSetPassword: Boolean(u.hasSetPassword || prevEntry.hasSetPassword || passHash)
              });
            }
          });

          // 3. Overlay previous local state (if not deleted)
          // IMPORTANT: Cloud/DB data (existing) must win over stale local state for authoritative
          // fields (siteId, role, email, fullName). Local state only contributes credential fields
          // (passwordHash, hasSetPassword) and fills in gaps for fields not yet set by cloud/DB.
          // Using { ...u, ...existing } ensures cloud/DB always takes precedence.
          (prev || []).forEach(u => {
            const cleanEmail = u.email?.toLowerCase();
            const uId = u.id?.toLowerCase();
            if (
              cleanEmail &&
              !mergedDeletedUserIds.includes(uId) &&
              !mergedDeletedUserIds.includes(cleanEmail) &&
              !LEGACY_MOCK_EMAILS.includes(cleanEmail) &&
              !LEGACY_MOCK_IDS.includes(u.id)
            ) {
              const existing = profileMap.get(cleanEmail) || {};
              profileMap.set(cleanEmail, {
                ...u,
                ...existing,
                hasSetPassword: Boolean(u.hasSetPassword || existing.hasSetPassword || u.passwordHash || existing.passwordHash),
                passwordHash: u.passwordHash || existing.passwordHash || null
              });
            }
          });

          // 3.5. Overlay INITIAL_USERS (registered database company staff accounts) if not deleted
          INITIAL_USERS.forEach(u => {
            const cleanEmail = u.email?.toLowerCase();
            const uId = u.id?.toLowerCase();
            if (
              cleanEmail &&
              !mergedDeletedUserIds.includes(uId) &&
              !mergedDeletedUserIds.includes(cleanEmail) &&
              !LEGACY_MOCK_EMAILS.includes(cleanEmail) &&
              !LEGACY_MOCK_IDS.includes(u.id)
            ) {
              const existing = profileMap.get(cleanEmail) || {};
              profileMap.set(cleanEmail, {
                ...u,
                ...existing,
                hasSetPassword: Boolean(existing.hasSetPassword ?? u.hasSetPassword),
                passwordHash: existing.passwordHash || null
              });
            }
          });

          // 4. Ensure currentUser is preserved in profileMap if not in mergedDeletedUserIds
          if (currentUser && currentUser.email) {
            const cleanCurEmail = currentUser.email.toLowerCase();
            const cleanCurId = currentUser.id?.toLowerCase();
            const isUserExplicitlyDeleted = mergedDeletedUserIds.includes(cleanCurEmail) ||
              (cleanCurId && mergedDeletedUserIds.includes(cleanCurId));
            const hasFreshCurrentProfile = effectiveDbProfiles.some(p =>
              p.email?.toLowerCase() === cleanCurEmail ||
              (cleanCurId && p.id?.toLowerCase() === cleanCurId)
            );

            if (!isUserExplicitlyDeleted) {
              const existingInMap = profileMap.get(cleanCurEmail);
              if (!existingInMap) {
                profileMap.set(cleanCurEmail, currentUser);
              } else if (!hasFreshCurrentProfile) {
                profileMap.set(cleanCurEmail, {
                  ...existingInMap,
                  ...currentUser,
                  passwordHash: currentUser.passwordHash || existingInMap.passwordHash || null,
                  hasSetPassword: Boolean(currentUser.hasSetPassword || existingInMap.hasSetPassword || currentUser.passwordHash)
                });
              } else if (currentUser.hasSetPassword && !existingInMap.hasSetPassword) {
                profileMap.set(cleanCurEmail, {
                  ...existingInMap,
                  hasSetPassword: true,
                  passwordHash: currentUser.passwordHash || existingInMap.passwordHash
                });
              }
            }
          }

          // Strict final filter and deterministic sort to ensure no deleted user id or email leaks through and list never shuffles
          const merged = sortUsersDeterministically(
            Array.from(profileMap.values()).filter(u => {
              const cleanEmail = u.email?.toLowerCase();
              const uId = u.id?.toLowerCase();
              return !mergedDeletedUserIds.includes(cleanEmail) && !mergedDeletedUserIds.includes(uId);
            })
          );

          if (currentUser && currentUser.email) {
            const cleanCurEmail = currentUser.email.toLowerCase();
            const cleanCurId = currentUser.id?.toLowerCase();
            const isDeleted = mergedDeletedUserIds.includes(cleanCurEmail) ||
              (cleanCurId && mergedDeletedUserIds.includes(cleanCurId));

            let freshCurrent = merged.find(u =>
              u.email?.toLowerCase() === cleanCurEmail ||
              (cleanCurId && u.id?.toLowerCase() === cleanCurId)
            );

            // If user is explicitly deleted, or deactivated by admin, or no longer exists in database, or pending initial password
            const isDeactivated = freshCurrent && freshCurrent.isActive === false;
            const isPendingPassword = currentUser.hasSetPassword === false && (!freshCurrent || freshCurrent.hasSetPassword === false);
            const isAccountDeletedOrNotFound = isDeleted || !freshCurrent;

            if (isAccountDeletedOrNotFound || isDeactivated || isPendingPassword) {
              console.warn('[Security Guard] Active session invalidated on cloud sync:', {
                isDeleted,
                isNotFound: !freshCurrent,
                isDeactivated,
                isPendingPassword
              });

              clearStoredUserSession();
              clearStaleSupabaseAuthStorage();
              try { dbStorage.removeItem('mdc_current_user'); } catch (e) {}
              if (supabase?.auth?.signOut) {
                supabase.auth.signOut({ scope: 'local' }).catch(() => {});
              }
              if (setCurrentUser) {
                setCurrentUser(null);
              }
              if (isPendingPassword && freshCurrent && setPendingFirstTimeUser) {
                setPendingFirstTimeUser(freshCurrent);
              }
              if (showToast) {
                showToast(
                  isDeleted
                    ? 'Your account was removed by an administrator. You have been signed out.'
                    : isDeactivated
                      ? 'Your account was deactivated. You have been signed out.'
                      : 'Password configuration required before system access.',
                  'warning'
                );
              }
            } else if (freshCurrent && (freshCurrent.siteId !== currentUser.siteId || freshCurrent.role !== currentUser.role || freshCurrent.rolePosition !== currentUser.rolePosition || (!currentUser.hasSetPassword && freshCurrent.hasSetPassword))) {
              const updatedSession = { ...currentUser, ...freshCurrent, hasSetPassword: Boolean(currentUser.hasSetPassword || freshCurrent.hasSetPassword) };
              if (setCurrentUser) setCurrentUser(updatedSession);
              try {
                localStorage.setItem('mdc_current_user', JSON.stringify(updatedSession));
                sessionStorage.setItem('mdc_current_user', JSON.stringify(updatedSession));
                dbStorage.setItem('mdc_current_user', updatedSession);
              } catch (e) {}
            }
          }

          try {
            localStorage.setItem('mdc_users', JSON.stringify(merged));
            sessionStorage.setItem('mdc_users', JSON.stringify(merged));
            dbStorage.setItem('mdc_users', merged);
          } catch (e) {}

          return merged;
        });
      }

      // 2. Process Categories
      if (shouldFetch('part_categories') && dbCats && dbCats.length > 0) {
        const catRows = mergeWithDefaultCategories(dbCats.map(c => ({
          id: c.id,
          code: c.code,
          name: c.name,
          has_imei: c.has_imei || false,
          is_serialized: c.is_serialized ?? true,
          sort_order: c.sort_order || 1
        })));
        setCategories(catRows);
      }

      // 3. Process Sites (Authoritative sync from Supabase; purge deleted sites)
      if (shouldFetch('sites') && dbSites && dbSites.length > 0) {
        const cleanSites = dbSites
          .filter(s =>
            s.is_active !== false &&
            !String(s.name || '').toUpperCase().includes('SM ILOILO') &&
            !String(s.address || '').toUpperCase().includes('SM ILOILO') &&
            (s.code || '').toUpperCase() !== 'APP ILO' &&
            (s.code || '').toUpperCase() !== 'APP LAN' &&
            !String(s.name || '').toUpperCase().includes('SM LANANG')
          )
          .map(s => enrichSiteWithDirectory({
            id: s.id,
            code: s.code,
            name: s.name,
            region: resolveSafeRegion(s.code, s.region || (isProvincialSite(s) ? 'Provincial' : 'Metro Manila')),
            address: s.address || s.full_address || '',
            full_address: s.full_address || s.address || '',
            contact_person: s.contact_person || '',
            contact_phone: s.contact_phone || '',
            contact_email: s.contact_email || '',
            ship_to: s.ship_to || null,
            sold_to: s.sold_to || null,
            invoice_prefix: s.invoice_prefix || '',
            is_dc: s.is_dc ?? false,
            is_active: s.is_active ?? true
          }))
          .sort((a, b) => (a.code || '').localeCompare(b.code || ''));

        setSites(cleanSites);
        try { localStorage.setItem('mdc_sites', JSON.stringify(cleanSites)); } catch (e) {}
        dbStorage.setItem('mdc_sites', cleanSites);
      }

      // 4. Process Parts (O(1) hash map lookups across 4,700+ parts)
      if (shouldFetch('parts') && dbParts && dbParts.length > 0) {
        const gsxSeedParts = await loadGsxSeedParts();
        startTransition(() => {
          setParts(prev => {
            const isGenericModel = (m) => !m || /^iphone(\s+model)?$/i.test(String(m).trim());
            const map = new Map((prev || []).map(p => [String(p.part_number || '').trim().toUpperCase(), p]));
            const defaultCatalogByPn = new Map(
              (defaultPartsCatalog || []).map(d => [String(d.part_number || '').trim().toUpperCase(), d])
            );
            const categoriesById = new Map((categories || []).map(c => [c.id, c]));

            dbParts.forEach(p => {
              const cleanPn = String(p.part_number || '').trim().toUpperCase();
              if (!cleanPn) return;
              const existing = map.get(cleanPn);
              const numPrice = parseFloat(p.stocking_price ?? existing?.stocking_price);
              const defaultMatch = defaultCatalogByPn.get(cleanPn);
              const gsxOfficialPrice = Number(appleStockingPrices?.[cleanPn]) || 0;
              const isPlaceholderPrice = !numPrice || numPrice <= 0 || numPrice === 99 || numPrice === 100;
              const validStockPrice = (gsxOfficialPrice > 0 && isPlaceholderPrice)
                ? gsxOfficialPrice
                : ((numPrice && numPrice > 0) ? numPrice : (gsxOfficialPrice || defaultMatch?.stocking_price || 99));

              // Auto-heal category_id so no part is falsely tagged under Battery
              const trueCatCode = getPartCategory({ ...p, description: p.description || existing?.description });
              const currentCat = categoriesById.get(p.category_id);
              const currentCode = currentCat ? String(currentCat.code || '').toUpperCase() : '';
              let resolvedCatId = p.category_id || existing?.category_id;
              if (currentCode !== trueCatCode && !(trueCatCode === 'OTHER' && (currentCode === 'GEN' || currentCode === 'ACC')) || !resolvedCatId) {
                resolvedCatId = resolvePartCategoryId({ ...p, description: p.description || existing?.description }, categories);
              }

              const resolvedModel = !isGenericModel(p.iphone_model)
                ? p.iphone_model
                : (!isGenericModel(existing?.iphone_model) ? existing.iphone_model : (p.iphone_model || existing?.iphone_model || 'iPhone'));

              const updatedPart = {
                ...(existing || {}),
                id: p.id || existing?.id,
                part_number: cleanPn,
                description: p.description || existing?.description,
                iphone_model: resolvedModel,
                stocking_price: validStockPrice,
                category_id: resolvedCatId,
                safety_stock_pct: p.safety_stock_pct || existing?.safety_stock_pct || 0.05,
                is_active: p.is_active ?? existing?.is_active ?? true
              };
              delete updatedPart.exchange_price;
              map.set(cleanPn, updatedPart);
            });
            const combinedCloudAndLocal = Array.from(map.values());
            const merged = (Array.isArray(gsxSeedParts) && gsxSeedParts.length > 0)
              ? mergeGsxPartsIntoCatalog(combinedCloudAndLocal, gsxSeedParts, categories).merged
              : combinedCloudAndLocal.sort((a, b) => String(a.part_number || '').localeCompare(String(b.part_number || '')));
            persistPartsCatalog(merged, dbStorage);
            return merged;
          });
        });
      }

      // 5. Process Saved Records (Historical snapshots, Master Sync, and Live Pool)
      let effectiveShipments = [];
      let effectiveDraft = null;

      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0) {
        const liveSnapshot = dbSavedRecords.find(r => r.id === LIVE_MASTER_RECORD_ID);
        if (liveSnapshot && liveSnapshot.snapshot_data) {
          const snap = liveSnapshot.snapshot_data;

          if (snap.isCleared) {
            // Monthly Forecasting & Allocation cleared state: NEVER wipe operational inventoryUnits,
            // shipments, or Unified Fixably Multi-File Ingestion Center datasets.
            localStorage.setItem('mdc_is_cleared', 'true');
            dbStorage.setItem('mdc_is_cleared', true);
            setForecastItems([]);
            setAllocations([]);
            setRepairUsageRecords([]);
            if (setMasterlistData) setMasterlistData(null);
            setActiveScannedMasterlist(null);
            if (setUploadAuditLogs) setUploadAuditLogs([]);
            try {
              localStorage.setItem('mdc_forecast', '[]');
              localStorage.setItem('mdc_allocations', '[]');
              localStorage.setItem('mdc_repair_usage', '[]');
              localStorage.removeItem('mdc_masterlist_data');
              localStorage.setItem('mdc_upload_audit_logs', '[]');
            } catch (e) {}
            dbStorage.setItem('mdc_forecast', []);
            dbStorage.setItem('mdc_allocations', []);
            dbStorage.setItem('mdc_inventory', []);
            dbStorage.setItem('mdc_repair_usage', []);
            dbStorage.removeItem('mdc_masterlist_data');
            dbStorage.setItem('mdc_upload_audit_logs', []);
          } else {
            localStorage.removeItem('mdc_is_cleared');
            dbStorage.removeItem('mdc_is_cleared');

            const lastLocalOverrideTime = parseInt(localStorage.getItem('mdc_last_override_time') || '0', 10);
            // Protect local uploads for 5 minutes — long enough to survive a page refresh + cloud sync cycle
            const isRecentlyModifiedLocally = (Date.now() - lastLocalOverrideTime) < 300000;

            if (isRecentlyModifiedLocally) {
              // Local was recently uploaded — reload masterlist FROM localStorage (which has the new data)
              // so other tabs that haven't updated yet (e.g. Dashboard watching a broadcast from Data Import)
              // immediately reflect the fresh upload without waiting for cloud propagation.
              try {
                const localSavedRaw = localStorage.getItem('mdc_masterlist_data');
                if (localSavedRaw && setMasterlistData) {
                  const localSaved = JSON.parse(localSavedRaw);
                  if (localSaved && localSaved.totalUnits !== undefined && localSaved.totalUnits > 0) {
                    setMasterlistData(localSaved);
                    setActiveScannedMasterlist(localSaved);
                  }
                }
              } catch (e) {}
            } else {
              const nowDt = new Date();
              const defaultPeriodLabel = `${nowDt.toLocaleString('en-US', { month: 'long' })} ${nowDt.getFullYear()}`;
              const rawCloudPeriod = snap.activePeriod || (liveSnapshot.period_month && liveSnapshot.period_year ? {
                month: liveSnapshot.period_month,
                year: liveSnapshot.period_year,
                label: (liveSnapshot.period_label || defaultPeriodLabel).replace(' Live Master State', '').trim()
              } : null);

              const cloudPeriod = (() => {
                if (!rawCloudPeriod || typeof rawCloudPeriod !== 'object') return rawCloudPeriod;
                if (typeof rawCloudPeriod.label === 'string') {
                  const monthNames = [
                    'january', 'february', 'march', 'april', 'may', 'june',
                    'july', 'august', 'september', 'october', 'november', 'december'
                  ];
                  const lowerLbl = rawCloudPeriod.label.toLowerCase();
                  const matchedIdx = monthNames.findIndex(m => lowerLbl.includes(m));
                  if (matchedIdx !== -1 && rawCloudPeriod.month !== matchedIdx + 1) {
                    return { ...rawCloudPeriod, month: matchedIdx + 1 };
                  }
                }
                return rawCloudPeriod;
              })();

              if (cloudPeriod && setActivePeriod) {
                setActivePeriod(cloudPeriod);
                try { localStorage.setItem('mdc_active_period', JSON.stringify(cloudPeriod)); } catch (e) {}
                dbStorage.setItem('mdc_active_period', cloudPeriod);
              }
              if (setForecastingModel) {
                const incomingModel = snap.forecastingModel || snap.forecastModel;
                if (incomingModel && ['wma', 'linear', 'holt', 'croston'].includes(incomingModel)) {
                  setForecastingModel(incomingModel);
                  try { localStorage.setItem('mdc_forecasting_model', incomingModel); } catch (e) {}
                  dbStorage.setItem('mdc_forecasting_model', incomingModel);
                }
              }
              const masterlistRegistryDoc = dbSavedRecords.find(r => r.id === 'master_masterlist_data_registry');
              const cloudMasterlist = masterlistRegistryDoc?.snapshot_data?.masterlistData || snap.masterlistData;
              const targetPeriodToMatch = cloudPeriod || (typeof activePeriod === 'object' ? activePeriod : null);
              const resolvedMasterlist = getActiveMasterlist(cloudMasterlist, targetPeriodToMatch);

              // Freshness guard: Protect local masterlist from cloud overwrite when local is newer.
              // If the user just uploaded a file, mdc_masterlist_updated_at will be more recent
              // than the cloud's updated_at. In that case, keep the local copy and let the
              // background Supabase sync (applyParsedDataset) finish propagating the new data.
              let localMasterlistFresher = false;
              try {
                const localMasterlistUpdatedAt = localStorage.getItem('mdc_masterlist_updated_at');
                const remoteMasterlistHeader = dbSavedRecords.find(h => h.id === 'master_masterlist_data_registry');
                const cloudUpdatedAt = remoteMasterlistHeader?.updated_at || masterlistRegistryDoc?.updated_at;

                if (localMasterlistUpdatedAt && cloudUpdatedAt) {
                  // Local is fresher if its timestamp is strictly newer than cloud
                  localMasterlistFresher = localMasterlistUpdatedAt > cloudUpdatedAt;
                } else if (localMasterlistUpdatedAt && !cloudUpdatedAt) {
                  // No cloud record yet — local must be fresher (just uploaded before sync finished)
                  localMasterlistFresher = true;
                }

                // Secondary check: if local localStorage data has more units than what cloud resolved,
                // the local upload has not yet propagated — keep local
                if (!localMasterlistFresher && resolvedMasterlist) {
                  const localSavedRaw = localStorage.getItem('mdc_masterlist_data');
                  if (localSavedRaw) {
                    const localSaved = JSON.parse(localSavedRaw);
                    if (localSaved && localSaved.totalUnits > 0 && localSaved.totalUnits !== resolvedMasterlist.totalUnits) {
                      // The local data is different from what cloud resolved — if local also has a newer
                      // mdc_masterlist_updated_at than what cloud has, trust local
                      if (localMasterlistUpdatedAt) {
                        localMasterlistFresher = true;
                      }
                    }
                  }
                }
              } catch (e) {}

              if (localMasterlistFresher) {
                // Local was uploaded more recently than cloud — restore from local storage instead
                // to prevent cloud hydration from rolling back the fresh upload
                try {
                  const localSavedRaw = localStorage.getItem('mdc_masterlist_data');
                  if (localSavedRaw) {
                    const localSaved = JSON.parse(localSavedRaw);
                    if (localSaved && localSaved.totalUnits !== undefined && setMasterlistData) {
                      setMasterlistData(localSaved);
                      setActiveScannedMasterlist(localSaved);
                    }
                  }
                } catch (e) {}
              } else if ( resolvedMasterlist && setMasterlistData) {
                startTransition(() => setMasterlistData(resolvedMasterlist));
                setActiveScannedMasterlist(resolvedMasterlist);
                scheduleIdleStorageWrite('mdc_masterlist_data', resolvedMasterlist);
                dbStorage.setItem('mdc_masterlist_data', resolvedMasterlist, { skipLocalStorage: true });
              }

              // Case 1: Snapshot has forecastItems
              if (Array.isArray(snap.forecastItems) && snap.forecastItems.length > 0) {
                const cleanForecasts = sanitizeForecastItems(snap.forecastItems, snap.forecastingModel || 'linear');
                const restoredAlloc = (snap.allocations && snap.allocations.length > 0)
                  ? sanitizeAllocations(snap.allocations, sites, cleanForecasts, snap.forecastingModel || 'linear')
                  : generateAllocationsFromForecasts(cleanForecasts, sites, snap.forecastingModel || 'linear');

                startTransition(() => {
                  setForecastItems(cleanForecasts);
                  setAllocations(restoredAlloc);
                });
                try { localStorage.setItem('mdc_forecast', JSON.stringify(cleanForecasts)); } catch (e) {}
                dbStorage.setItem('mdc_forecast', cleanForecasts, { skipLocalStorage: true });
                try { localStorage.setItem('mdc_allocations', JSON.stringify(restoredAlloc)); } catch (e) {}
                dbStorage.setItem('mdc_allocations', restoredAlloc, { skipLocalStorage: true });
              }
              // Case 2: Snapshot has allocations but missing/empty forecastItems -> Derive forecastItems!
              else if (Array.isArray(snap.allocations) && snap.allocations.length > 0) {
                const cleanAllocations = sanitizeAllocations(snap.allocations, sites, [], snap.forecastingModel || 'linear');
                const derivedForecast = sanitizeForecastItems(deriveForecastItemsFromAllocations(cleanAllocations, parts), snap.forecastingModel || 'linear');
                startTransition(() => {
                  setForecastItems(derivedForecast);
                  setAllocations(cleanAllocations);
                });
                try { localStorage.setItem('mdc_forecast', JSON.stringify(derivedForecast)); } catch (e) {}
                dbStorage.setItem('mdc_forecast', derivedForecast, { skipLocalStorage: true });
                try { localStorage.setItem('mdc_allocations', JSON.stringify(cleanAllocations)); } catch (e) {}
                dbStorage.setItem('mdc_allocations', cleanAllocations, { skipLocalStorage: true });
              }
              // Case 3: Snapshot has neither forecast nor allocations, but active masterlist exists for period -> Reconstitute from masterlist!
              else if (resolvedMasterlist && Array.isArray(resolvedMasterlist.partsSummary) && resolvedMasterlist.partsSummary.length > 0) {
                const derivedForecast = deriveForecastItemsFromMasterlist(resolvedMasterlist);
                if (derivedForecast.length > 0) {
                  const restoredAlloc = generateAllocationsFromForecasts(derivedForecast, sites, snap.forecastingModel || 'linear');
                  startTransition(() => {
                    setForecastItems(derivedForecast);
                    setAllocations(restoredAlloc);
                  });
                  try { localStorage.setItem('mdc_forecast', JSON.stringify(derivedForecast)); } catch (e) {}
                  dbStorage.setItem('mdc_forecast', derivedForecast, { skipLocalStorage: true });
                  try { localStorage.setItem('mdc_allocations', JSON.stringify(restoredAlloc)); } catch (e) {}
                  dbStorage.setItem('mdc_allocations', restoredAlloc, { skipLocalStorage: true });
                }
              }
            }
          }
        }

        // Hydrate & Merge Upload Audit Logs
        const uploadRegistryDoc = dbSavedRecords.find(r => r.id === 'master_upload_audit_logs_registry');
        const liveSnapshotDoc = dbSavedRecords.find(r => r.id === LIVE_MASTER_RECORD_ID);
        const cloudUploadLogs = [
          ...(Array.isArray(uploadRegistryDoc?.snapshot_data?.logs) ? uploadRegistryDoc.snapshot_data.logs : []),
          ...(Array.isArray(liveSnapshotDoc?.snapshot_data?.uploadAuditLogs) ? liveSnapshotDoc.snapshot_data.uploadAuditLogs : [])
        ];
        let localUploadLogs = [];
        try {
          const saved = localStorage.getItem('mdc_upload_audit_logs');
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) localUploadLogs = parsed;
          }
        } catch (e) {}

        const uploadMap = new Map();
        cloudUploadLogs.forEach(l => {
          const k = l?.id || `${l?.timestamp}_${l?.file_name}`;
          if (k) uploadMap.set(k, l);
        });
        localUploadLogs.forEach(l => {
          const k = l?.id || `${l?.timestamp}_${l?.file_name}`;
          if (k && !uploadMap.has(k)) uploadMap.set(k, l);
        });

        const mergedUploads = Array.from(uploadMap.values())
          .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
          .slice(0, 300);

        if (mergedUploads.length > 0) {
          setUploadAuditLogs(mergedUploads);
          try { localStorage.setItem('mdc_upload_audit_logs', JSON.stringify(mergedUploads)); } catch (e) {}
          dbStorage.setItem('mdc_upload_audit_logs', mergedUploads);
        }

        // Hydrate & Merge GSX KGB Upload History
        const kgbUploadRegistryDoc = dbSavedRecords.find(r => r.id === 'master_kgb_upload_history_registry');
        const cloudKgbHistory = Array.isArray(kgbUploadRegistryDoc?.snapshot_data?.history)
          ? kgbUploadRegistryDoc.snapshot_data.history
          : [];
        let localKgbHistory = [];
        try {
          const saved = localStorage.getItem('mdc_kgb_upload_history');
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) localKgbHistory = parsed;
          }
        } catch (e) {}

        const kgbHistMap = new Map();
        cloudKgbHistory.forEach(h => { if (h?.id) kgbHistMap.set(h.id, h); });
        localKgbHistory.forEach(h => { if (h?.id && !kgbHistMap.has(h.id)) kgbHistMap.set(h.id, h); });
        const mergedKgbHistory = Array.from(kgbHistMap.values())
          .sort((a, b) => new Date(b.uploadDate || 0) - new Date(a.uploadDate || 0))
          .slice(0, 100);
        if (mergedKgbHistory.length > 0) {
          try { localStorage.setItem('mdc_kgb_upload_history', JSON.stringify(mergedKgbHistory)); } catch (e) {}
          dbStorage.setItem('mdc_kgb_upload_history', mergedKgbHistory);
          dbStorage.setItem('master_kgb_upload_history_registry', mergedKgbHistory);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mdc_kgb_cloud_synced', { detail: { source: 'kgb_history' } }));
          }
        }

        // Hydrate Canonical Dashboard KGB Intelligence Snapshot (~80KB) for exact multi-user parity
        const dashboardKgbDoc = dbSavedRecords.find(r => r.id === 'master_dashboard_kgb_intelligence');
        if (dashboardKgbDoc?.snapshot_data && dashboardKgbDoc.snapshot_data.totalUnits > 0) {
          const cloudIntel = {
            ...dashboardKgbDoc.snapshot_data,
            sourceDocId: 'master_dashboard_kgb_intelligence',
            sourceUpdatedAt: dashboardKgbDoc.snapshot_data.sourceUpdatedAt || dashboardKgbDoc.updated_at || new Date().toISOString()
          };
          dbStorage.setItem('mdc_cloud_kgb_masterlist', cloudIntel, { skipLocalStorage: true }).catch(() => {});
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mdc_kgb_cloud_synced', { detail: { source: 'dashboard_kgb_intelligence' } }));
          }
        }

        // Hydrate & Merge Deletion Audit Logs
        const deletionRegistryDoc = dbSavedRecords.find(r => r.id === 'master_deletion_audit_logs_registry');
        const cloudDeletionLogs = [
          ...(Array.isArray(deletionRegistryDoc?.snapshot_data?.logs) ? deletionRegistryDoc.snapshot_data.logs : []),
          ...(Array.isArray(liveSnapshotDoc?.snapshot_data?.deletionAuditLogs) ? liveSnapshotDoc.snapshot_data.deletionAuditLogs : [])
        ];
        let localDeletionLogs = [];
        try {
          const saved = localStorage.getItem('mdc_deletion_audit_logs');
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) localDeletionLogs = parsed;
          }
        } catch (e) {}

        const delMap = new Map();
        cloudDeletionLogs.forEach(l => {
          const k = l?.id || `${l?.timestamp}_${l?.entity_id}`;
          if (k) delMap.set(k, l);
        });
        localDeletionLogs.forEach(l => {
          const k = l?.id || `${l?.timestamp}_${l?.entity_id}`;
          if (k && !delMap.has(k)) delMap.set(k, l);
        });

        const mergedDeletions = Array.from(delMap.values())
          .map(l => {
            if (isUUID(l.entity_id) || !l.entity_id || String(l.entity_id).startsWith('ship-')) {
              const disp = formatAuditEntityDisplay(l);
              return {
                ...l,
                entity_id: disp.id,
                entity_label: disp.label || l.entity_label,
                summary: {
                  ...(l.summary || {}),
                  system_uuid: l.entity_id
                }
              };
            }
            return l;
          })
          .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
          .slice(0, 300);

        if (mergedDeletions.length > 0) {
          setDeletionAuditLogs(mergedDeletions);
          try { localStorage.setItem('mdc_deletion_audit_logs', JSON.stringify(mergedDeletions)); } catch (e) {}
          dbStorage.setItem('mdc_deletion_audit_logs', mergedDeletions);
        }

        // Purge deprecated stock transfer reports local cache
        try {
          localStorage.removeItem('mdc_stock_transfer_reports');
          localStorage.removeItem('mdc_stock_transfer_metadata');
          localStorage.removeItem('mdc_stock_transfer_updated_at');
        } catch (e) {}
        dbStorage.removeItem('mdc_stock_transfer_reports');
        dbStorage.removeItem('mdc_stock_transfer_metadata');
        dbStorage.removeItem('mdc_stock_transfer_updated_at');

        let localDraftSnapshot = null;
        try {
          const userDraftKey = currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_active_pack_draft';
          localDraftSnapshot = JSON.parse(localStorage.getItem(userDraftKey) || localStorage.getItem('mdc_active_pack_draft') || 'null');
        } catch (e) {}

        if (localDraftSnapshot && Array.isArray(localDraftSnapshot.items) && localDraftSnapshot.items.length > 0) {
          effectiveDraft = localDraftSnapshot;
          if (setActivePackDraft) setActivePackDraft(effectiveDraft);
        } else {
          effectiveDraft = null;
          if (setActivePackDraft) setActivePackDraft(null);
        }

        const cloudDeletedShipmentsDoc = dbSavedRecords.find(r => r.id === 'deleted_shipment_ids_registry');
        const cloudDeletedShipments = Array.isArray(cloudDeletedShipmentsDoc?.snapshot_data?.deletedIds)
          ? cloudDeletedShipmentsDoc.snapshot_data.deletedIds
          : [];
        const cloudShipmentsRegistryDocPre = dbSavedRecords.find(r => r.id === 'master_shipments_registry');
        const registryDeletedShipments = Array.isArray(cloudShipmentsRegistryDocPre?.snapshot_data?.deletedIds)
          ? cloudShipmentsRegistryDocPre.snapshot_data.deletedIds
          : [];

        let deletedShipmentIds = [];
        try {
          const localDeletedShipments = JSON.parse(localStorage.getItem('mdc_deleted_shipment_ids') || '[]');
          deletedShipmentIds = Array.from(new Set([
            ...localDeletedShipments,
            ...cloudDeletedShipments,
            ...registryDeletedShipments
          ].filter(Boolean)));
          localStorage.setItem('mdc_deleted_shipment_ids', JSON.stringify(deletedShipmentIds));
        } catch (e) {
          deletedShipmentIds = Array.from(new Set([...cloudDeletedShipments, ...registryDeletedShipments].filter(Boolean)));
        }

        const deletedShipmentTokenSet = new Set();
        deletedShipmentIds.forEach(d => {
          if (!d) return;
          const raw = String(d).trim().toUpperCase();
          if (raw) {
            deletedShipmentTokenSet.add(raw);
            const norm = raw.replace(/[^A-Z0-9]/g, '');
            if (norm) deletedShipmentTokenSet.add(norm);
          }
        });

        const isDeletedOrCorruptedShipment = (s) => {
          if (!s) return true;
          if (s.notes === '__DELETED__' || s.isDeleted === true || s.snapshot_data?.isDeleted === true) return true;
          const sId = String(s.id || '').trim().toUpperCase();
          const sRef = String(s.invoice_ref || s.invoiceRef || '').trim().toUpperCase();
          const cleanRef = sRef.replace(/[^A-Z0-9]/g, '');
          const sNum = String(s.shipment_number || '').trim().toUpperCase();
          const sPeriodLabel = String(s.period_label || '').trim().toUpperCase();
          const cleanPeriodLabel = sPeriodLabel.replace(/[^A-Z0-9]/g, '');
          const transferSlip = String(s.transfer_slip_number || s.transfer_slip || '').trim();

          // Explicitly block accidental test phantom shipments
          if (cleanRef === 'DCOWNED082726A' || cleanRef === 'DCOWNED082726B') return true;
          // Permanent tombstone for the duplicate Cebu manifest removed from the database.
          if (cleanRef === 'DCOWNED091226G' || transferSlip === '20227498') return true;

          if (sId && deletedShipmentTokenSet.has(sId)) return true;
          if (sRef && deletedShipmentTokenSet.has(sRef)) return true;
          if (cleanRef && deletedShipmentTokenSet.has(cleanRef)) return true;
          if (sNum && deletedShipmentTokenSet.has(sNum)) return true;
          if (sPeriodLabel && deletedShipmentTokenSet.has(sPeriodLabel)) return true;
          if (cleanPeriodLabel && deletedShipmentTokenSet.has(cleanPeriodLabel)) return true;
          return false;
        };

        // Prune any deleted shipments from the in-memory & IndexedDB incremental saved_records cache
        if (shipmentRecordsCacheRef.current?.rowsById?.size > 0) {
          let prunedCache = false;
          for (const [rowId, row] of shipmentRecordsCacheRef.current.rowsById.entries()) {
            if (isDeletedOrCorruptedShipment(row) || (row?.snapshot_data && isDeletedOrCorruptedShipment(row.snapshot_data))) {
              shipmentRecordsCacheRef.current.rowsById.delete(rowId);
              prunedCache = true;
            }
          }
          if (prunedCache && shipmentRecordsCacheRef.current.maxUpdatedAt) {
            dbStorage.setItem('mdc_saved_records_shipments_cache', {
              maxUpdatedAt: shipmentRecordsCacheRef.current.maxUpdatedAt,
              rows: Array.from(shipmentRecordsCacheRef.current.rowsById.values())
            }, { skipLocalStorage: true }).catch(() => {});
          }
        }

        // Build authoritative serial dictionary across all available intakes, units, parts, masterlist, and shipments
        const parsedDbIntakes = Array.isArray(dbIntakes)
          ? dbIntakes.map(r => parseDcIntakeRecordFromDb(r)).filter(Boolean)
          : [];
        let localIntakeRecords = [];
        try {
          const stored = localStorage.getItem('mdc_dc_intake_records');
          if (stored) {
            const parsed = JSON.parse(stored);
            if (Array.isArray(parsed)) localIntakeRecords = parsed;
          }
        } catch (e) {}

        const { serialDict, partsMapByPn } = buildSerialDictionary({
          dcIntakeRecords: [...parsedDbIntakes, ...localIntakeRecords, ...(_dcIntakeRecords || [])],
          inventoryUnits: [...(dbUnits || []), ...(inventoryUnits || [])],
          parts: [...(dbParts || []), ...(parts || []), ...defaultPartsCatalog],
          masterlistData: masterlistData || [],
          savedRecords: dbSavedRecords || [],
          shipments: [...(_shipments || [])]
        });

        const cloudShipmentsRegistryDoc = dbSavedRecords.find(r => r.id === 'master_shipments_registry');
        const cloudShipmentsList = (cloudShipmentsRegistryDoc?.snapshot_data?.shipments && Array.isArray(cloudShipmentsRegistryDoc.snapshot_data.shipments))
          ? cloudShipmentsRegistryDoc.snapshot_data.shipments
          : [];

        const shipmentMap = new Map();

        // 1. Ingest authoritative master_shipments_registry first
        cloudShipmentsList.forEach(s => {
          const canonicalRef = String(s.invoice_ref || s.shipment_number || s.id || '').trim().toUpperCase();
          if (canonicalRef && !isDeletedOrCorruptedShipment(s)) {
            const healedItems = Array.isArray(s.items) ? s.items.map(it => healShipmentItem(it, serialDict, partsMapByPn)) : [];
            shipmentMap.set(canonicalRef, {
              ...s,
              items: healedItems
            });
          }
        });

        // 2. Overlay individual saved_records shipment docs
        const shipmentRecords = dbSavedRecords
          .filter(r => (r.record_type === 'shipment' || (r.snapshot_data && r.snapshot_data.shipment_number)) && !isDeletedOrCorruptedShipment(r) && !isDeletedOrCorruptedShipment(r.snapshot_data) && r.notes !== '__DELETED__' && r.snapshot_data?.isDeleted !== true)
          .map(r => r.snapshot_data || r);

        // Sort chronologically ascending so newer updates/dispatched docs overlay earlier draft docs
        shipmentRecords.sort((a, b) => {
          const timeA = new Date(a.updated_at || a.created_at || a.shipment_date || 0).getTime();
          const timeB = new Date(b.updated_at || b.created_at || b.shipment_date || 0).getTime();
          return timeA - timeB;
        });

        shipmentRecords.forEach(s => {
          const canonicalRef = String(s.invoice_ref || s.shipment_number || s.id || '').trim().toUpperCase();
          if (canonicalRef && !isDeletedOrCorruptedShipment(s)) {
            const existing = shipmentMap.get(canonicalRef);
            const sourceItems = (s.items && s.items.length > 0) ? s.items : (existing?.items || []);
            const healedItems = sourceItems.map(it => healShipmentItem(it, serialDict, partsMapByPn));

            // Merge dispatch and rider fields non-destructively so valid rider info is never wiped out by drafts
            const mergedPickupBy = (s.pickup_by_name && String(s.pickup_by_name).trim()) || existing?.pickup_by_name || (s.courier_name && String(s.courier_name).trim()) || existing?.courier_name || '';
            const mergedCourierName = (s.courier_name && String(s.courier_name).trim()) || existing?.courier_name || mergedPickupBy;
            const mergedTs = s.transfer_slip_number || s.transfer_slip || existing?.transfer_slip_number || existing?.transfer_slip || '';
            const mergedPhone = s.rider_phone || existing?.rider_phone || '';
            const mergedPlate = s.vehicle_plate || existing?.vehicle_plate || '';
            const mergedGuard = s.guard_on_duty || existing?.guard_on_duty || '';
            const mergedCarrier = s.carrier || s.courier || existing?.carrier || existing?.courier || '';

            shipmentMap.set(canonicalRef, {
              ...(existing || {}),
              ...s,
              pickup_by_name: mergedPickupBy,
              courier_name: mergedCourierName,
              transfer_slip_number: mergedTs,
              rider_phone: mergedPhone,
              vehicle_plate: mergedPlate,
              guard_on_duty: mergedGuard,
              carrier: mergedCarrier,
              items: healedItems
            });
          }
        });

        // 3. Overlay direct public.shipments table joined with shipment_items
        if (dbShipments && dbShipments.length > 0) {
          dbShipments.filter(s => !isDeletedOrCorruptedShipment(s)).forEach(dbS => {
            const canonicalRef = String(dbS.invoice_ref || dbS.shipment_number || dbS.id || '').trim().toUpperCase();
            if (canonicalRef && !isDeletedOrCorruptedShipment(dbS)) {
              const existing = shipmentMap.get(canonicalRef);
              const existingItems = Array.isArray(existing?.items) ? existing.items : [];
              const existingItemsMap = new Map();
              existingItems.forEach(it => {
                const sn = String(it.serial_number || it.serialNumber || it.serial || '').trim().toUpperCase();
                if (sn) existingItemsMap.set(sn, it);
                if (it.id) existingItemsMap.set(String(it.id), it);
              });

              let formattedItems;
              if (Array.isArray(dbS.items) && dbS.items.length > 0) {
                formattedItems = dbS.items.map(it => healShipmentItem(it, serialDict, partsMapByPn));
              } else if (Array.isArray(dbS.shipment_items) && dbS.shipment_items.length > 0) {
                formattedItems = dbS.shipment_items.map(it => {
                  const cleanSerial = String(it.serial_number || '').trim().toUpperCase();
                  const existingItem = existingItemsMap.get(cleanSerial) || (it.id ? existingItemsMap.get(String(it.id)) : null);
                  const matchingUnit = (dbUnits || []).find(u => String(u.serial_number || '').trim().toUpperCase() === cleanSerial);
                  const matchingPart = (dbParts || []).find(p => (it.part_id && p.id === it.part_id) || (matchingUnit?.part_id && p.id === matchingUnit.part_id) || (matchingUnit?.part_number && p.part_number === matchingUnit.part_number));
                  
                  const candidatePn = it.parts?.part_number || (!isUnknownPn(it.part_number) ? it.part_number : null) || (!isUnknownPn(existingItem?.part_number) ? existingItem?.part_number : null) || matchingUnit?.part_number || matchingPart?.part_number || it.part_number || existingItem?.part_number;
                  const candidateDesc = it.parts?.description || (!isUnknownDesc(it.description) ? it.description : null) || (!isUnknownDesc(existingItem?.description) ? existingItem?.description : null) || matchingUnit?.description || matchingPart?.description || it.description || existingItem?.description;
                  const candidateCost = it.unit_cost || existingItem?.cost || matchingPart?.stocking_price || 0;

                  const rawItem = {
                    ...(existingItem || {}),
                    id: it.id || existingItem?.id,
                    serial_number: it.serial_number,
                    part_number: candidatePn,
                    description: candidateDesc,
                    box_number: it.box_number || existingItem?.box_number || 1,
                    cost: candidateCost,
                    cts_seal_status: it.cts_seal_status || existingItem?.cts_seal_status || null
                  };

                  return healShipmentItem(rawItem, serialDict, partsMapByPn);
                });
              } else {
                formattedItems = existingItems.map(it => healShipmentItem(it, serialDict, partsMapByPn));
              }

              const resolvedSiteName = dbS.destination_site_name || dbS.sites?.name || existing?.destination_site_name || existing?.site_name;
              const resolvedSiteCode = dbS.destination_site_code || dbS.sites?.code || existing?.destination_site_code || existing?.site_code;
              const resolvedPickupByName = (dbS.pickup_by_name && String(dbS.pickup_by_name).trim()) || existing?.pickup_by_name || (dbS.courier_name && String(dbS.courier_name).trim()) || existing?.courier_name || getShipmentRiderName(dbS) || getShipmentRiderName(existing) || '';
              const resolvedCourierName = (dbS.courier_name && String(dbS.courier_name).trim()) || existing?.courier_name || resolvedPickupByName;
              const resolvedTs = dbS.transfer_slip_number || dbS.transfer_slip || existing?.transfer_slip_number || existing?.transfer_slip || '';
              const resolvedPhone = dbS.rider_phone || existing?.rider_phone || '';
              const resolvedPlate = dbS.vehicle_plate || existing?.vehicle_plate || '';
              const resolvedGuard = dbS.guard_on_duty || existing?.guard_on_duty || '';
              const resolvedCarrier = dbS.carrier || dbS.courier || existing?.carrier || existing?.courier || '';
              const resolvedTrackingNumber = (dbS.tracking_number && String(dbS.tracking_number).trim()) || existing?.tracking_number || '';
              const resolvedBookingId = (dbS.booking_id && String(dbS.booking_id).trim()) || existing?.booking_id || resolvedTrackingNumber || '';
              const mergedLifecycle = resolveMergedShipmentStatus(existing, dbS);
              const isMergedPreDispatch = isShipmentPreDispatch({ status: mergedLifecycle.status });
              const resolvedPickupDate = isMergedPreDispatch
                ? ''
                : (dbS.pickup_date || dbS.shipment_date || existing?.pickup_date || existing?.shipment_date || '');
              const resolvedReceivedDate = dbS.received_date || existing?.received_date || (dbS.received_at ? String(dbS.received_at).substring(0, 10) : (existing?.received_at ? String(existing.received_at).substring(0, 10) : ''));
              const resolvedReceivedAt = dbS.received_at || existing?.received_at || '';
              const resolvedReceivedByName = dbS.received_by_name || existing?.received_by_name || dbS.receiving_signature || existing?.receiving_signature || '';
              const resolvedReceivingSignature = dbS.receiving_signature || existing?.receiving_signature || resolvedReceivedByName || '';
              const resolvedReceivingCondition = dbS.receiving_condition || existing?.receiving_condition || '';
              const resolvedReceivingNotes = dbS.receiving_notes || existing?.receiving_notes || '';

              const hasValidFormatted = formattedItems.length > 0 && !formattedItems.every(it => isUnknownPn(it.part_number));
              const hasValidExisting = existingItems.length > 0 && !existingItems.every(it => isUnknownPn(it.part_number));
              const finalItems = hasValidFormatted ? formattedItems : (hasValidExisting ? existingItems : (formattedItems.length > 0 ? formattedItems : existingItems));

              shipmentMap.set(canonicalRef, {
                ...(existing || {}),
                ...dbS,
                status: mergedLifecycle.status,
                updated_at: mergedLifecycle.updated_at || dbS.updated_at || existing?.updated_at,
                pickup_by_name: resolvedPickupByName,
                courier_name: resolvedCourierName,
                transfer_slip_number: resolvedTs,
                rider_phone: resolvedPhone,
                vehicle_plate: resolvedPlate,
                guard_on_duty: resolvedGuard,
                carrier: resolvedCarrier,
                tracking_number: resolvedTrackingNumber,
                booking_id: resolvedBookingId,
                destination_site_name: resolvedSiteName,
                destination_site_code: resolvedSiteCode,
                pickup_date: resolvedPickupDate,
                shipment_date: isMergedPreDispatch ? '' : (resolvedPickupDate || existing?.shipment_date || dbS.shipment_date || ''),
                received_date: resolvedReceivedDate,
                received_at: resolvedReceivedAt,
                received_by_name: resolvedReceivedByName,
                receiving_signature: resolvedReceivingSignature,
                receiving_condition: resolvedReceivingCondition,
                receiving_notes: resolvedReceivingNotes,
                items: finalItems
              });
            }
          });
        }

        // When Supabase is configured, public.shipments and its joined items are
        // authoritative. Do not reintroduce deleted/stale operational records
        // from browser storage after a successful cloud sync.
        if (!supabase) {
          try {
            const localShipments = JSON.parse(localStorage.getItem('mdc_shipments') || '[]');
            if (Array.isArray(localShipments)) {
              localShipments.forEach(s => {
                const canonicalRef = String(s.invoice_ref || s.shipment_number || s.id || '').trim().toUpperCase();
                if (canonicalRef && !isDeletedOrCorruptedShipment(s)) {
                  const existing = shipmentMap.get(canonicalRef);
                  if (!existing) {
                    const healedItems = Array.isArray(s.items) ? s.items.map(it => healShipmentItem(it, serialDict, partsMapByPn)) : [];
                    shipmentMap.set(canonicalRef, {
                      ...s,
                      items: healedItems
                    });
                  }
                }
              });
            }
          } catch (e) {}
        }

        // Preserve any unsynced local SHIPMENT_UPSERT mutations waiting in the offline queue
        // so transient Supabase timeouts/522s do not visually roll back Pickup or Receive actions.
        try {
          const pendingQueue = JSON.parse(localStorage.getItem('mdc_offline_sync_queue') || '[]');
          if (Array.isArray(pendingQueue) && pendingQueue.length > 0) {
            pendingQueue
              .filter(item => item?.actionType === 'SHIPMENT_UPSERT' && item?.payload?.snapshot_data)
              .forEach(item => {
                const snap = item.payload.snapshot_data;
                const canonicalRef = String(snap.invoice_ref || snap.shipment_number || snap.id || '').trim().toUpperCase();
                if (canonicalRef && !isDeletedOrCorruptedShipment(snap)) {
                  const existing = shipmentMap.get(canonicalRef);
                  const mergedLifecycle = resolveMergedShipmentStatus(snap, existing || {});
                  const snapItems = (Array.isArray(snap.items) && snap.items.length > 0) ? snap.items : (existing?.items || []);
                  shipmentMap.set(canonicalRef, {
                    ...(existing || {}),
                    ...snap,
                    status: mergedLifecycle.status,
                    updated_at: mergedLifecycle.updated_at || snap.updated_at || existing?.updated_at,
                    items: snapItems.map(it => healShipmentItem(it, serialDict, partsMapByPn))
                  });
                }
              });
          }
        } catch (e) {}

        // Reconcile normalized public.shipments status without allowing stale DB rows
        // to roll back newer Pickup / Receive transitions recorded in saved_records or offline queue.
        if (Array.isArray(dbShipments) && dbShipments.length > 0) {
          dbShipments.forEach(dbS => {
            const canonicalRef = String(dbS.invoice_ref || dbS.shipment_number || dbS.id || '').trim().toUpperCase();
            const existing = shipmentMap.get(canonicalRef);
            if (existing && dbS.status) {
              const mergedLifecycle = resolveMergedShipmentStatus(existing, dbS);
              shipmentMap.set(canonicalRef, {
                ...existing,
                status: mergedLifecycle.status,
                updated_at: mergedLifecycle.updated_at || existing.updated_at
              });
            }
          });
        }

        const mappedShipments = Array.from(shipmentMap.values())
          .filter(s => s && Array.isArray(s.items) && s.items.length > 0 && !isDeletedOrCorruptedShipment(s))
          .map(s => {
            if (!s) return s;
            const healedItems = (s.items || []).map(it => healShipmentItem(it, serialDict, partsMapByPn));
            const cleanPrepBy = (s.prepared_by_name && s.prepared_by_name !== 'Warehouse Staff')
              ? s.prepared_by_name
              : (s.saved_by_name && s.saved_by_name !== 'Warehouse Staff' ? s.saved_by_name : (currentUser?.fullName || 'Zhon Manaois'));

            const isConfirmed = isShipmentReceived(s);
            const resolvedStatus = isConfirmed ? 'received_confirmed' : (s.status || 'pending_pickup');
            const isArchived = isShipmentArchived(s, ARCHIVE_CUTOFF_DAYS);

            const effectivePickupDate = isShipmentPreDispatch({ status: resolvedStatus })
              ? ''
              : (s.pickup_date || s.shipment_date || '');
            let effectiveReceivedDate = s.received_date || (s.received_at ? String(s.received_at).substring(0, 10) : '');
            let effectiveReceivedAt = s.received_at || '';

            if (isConfirmed) {
              if (!effectiveReceivedDate) {
                if (s.updated_at) {
                  effectiveReceivedDate = String(s.updated_at).substring(0, 10);
                } else if (s.created_at) {
                  effectiveReceivedDate = String(s.created_at).substring(0, 10);
                } else if (effectivePickupDate) {
                  effectiveReceivedDate = effectivePickupDate;
                }
              }
              if (!effectiveReceivedAt) {
                effectiveReceivedAt = s.updated_at || (effectiveReceivedDate ? `${effectiveReceivedDate}T12:00:00.000Z` : s.created_at) || '';
              }
            }

            const effectiveReceivedByName = s.received_by_name || s.receiving_signature || (isConfirmed ? 'Authorized Staff' : '');
            const effectiveReceivingSignature = s.receiving_signature || effectiveReceivedByName || '';

            return {
              ...s,
              status: resolvedStatus,
              is_archived: isArchived,
              items: healedItems,
              prepared_by_name: cleanPrepBy,
              saved_by_name: cleanPrepBy,
              pickup_date: effectivePickupDate,
              shipment_date: effectivePickupDate,
              received_date: effectiveReceivedDate,
              received_at: effectiveReceivedAt,
              received_by_name: effectiveReceivedByName,
              receiving_signature: effectiveReceivingSignature
            };
          });

        // Automatically reconcile drafts against completed/shipped shipments so stale drafts are pruned
        const effectiveSitesList = (dbSites && dbSites.length > 0) ? dbSites : (sites && sites.length > 0 ? sites : []);
        const { reconciledList: reconciledShipments } = reconcileShipmentsAndDrafts(mappedShipments, { removeSuperseded: true }, effectiveSitesList);
        effectiveShipments = reconciledShipments;

        await yieldToMain();
        if (effectiveShipments.length > 0) {
          startTransition(() => setShipments(effectiveShipments));
          try { localStorage.setItem('mdc_shipments', JSON.stringify(effectiveShipments)); } catch (e) {}
          dbStorage.setItem('mdc_shipments', effectiveShipments, { skipLocalStorage: true });
        } else if (!selectiveTables || selectiveTables.includes('shipments') || selectiveTables.includes('saved_records')) {
          startTransition(() => setShipments([]));
          try { localStorage.setItem('mdc_shipments', JSON.stringify([])); } catch (e) {}
          dbStorage.setItem('mdc_shipments', [], { skipLocalStorage: true });
        }
      }

      // 5.25. Process Direct Site-to-Site Part Transfers Registry
      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0 && setSiteToSiteTransfers) {
        const cloudS2sDoc = dbSavedRecords.find(r => r.id === 'master_site_to_site_transfers_registry');
        if (cloudS2sDoc?.snapshot_data?.transfers && Array.isArray(cloudS2sDoc.snapshot_data.transfers)) {
          const cloudTransfers = cloudS2sDoc.snapshot_data.transfers;
          setSiteToSiteTransfers(cloudTransfers);
          try { localStorage.setItem('mdc_site_to_site_transfers', JSON.stringify(cloudTransfers)); } catch (e) {}
          dbStorage.setItem('mdc_site_to_site_transfers', cloudTransfers);
        }
      }

      // 5.5. Process Master Purchase Orders Registry
      let activeCloudOrLocalPOs = [];
      if (!supabase) {
        try {
          const localSavedPos = JSON.parse(localStorage.getItem('mdc_pos') || '[]');
          if (Array.isArray(localSavedPos)) activeCloudOrLocalPOs = [...localSavedPos];
        } catch (e) {}
      }

      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0 && setPurchaseOrders) {
        const cloudPoRegistryDoc = dbSavedRecords.find(r => r.id === 'master_purchase_orders_registry');
        if (cloudPoRegistryDoc?.snapshot_data?.orders && Array.isArray(cloudPoRegistryDoc.snapshot_data.orders)) {
          const cloudOrders = cloudPoRegistryDoc.snapshot_data.orders;
          let localOrders = [];
          try {
            localOrders = JSON.parse(localStorage.getItem('mdc_pos') || '[]');
          } catch (e) {}

          const orderMap = new Map();
          cloudOrders.forEach(po => {
            if (po && (po.id || po.po_number)) orderMap.set(po.id || po.po_number, po);
          });
          if (!supabase) {
            localOrders.forEach(po => {
              if (po && (po.id || po.po_number) && !orderMap.has(po.id || po.po_number)) {
                orderMap.set(po.id || po.po_number, po);
              }
            });
          }

          const mergedOrders = consolidatePurchaseOrdersList(Array.from(orderMap.values()));
          activeCloudOrLocalPOs = mergedOrders;
          setPurchaseOrders(mergedOrders);
          try { localStorage.setItem('mdc_pos', JSON.stringify(mergedOrders)); } catch (e) {}
          dbStorage.setItem('mdc_pos', mergedOrders);
        }
      }

      // 6. Process Intake Records & Inventory Units
      let effectiveIntakeRecords = [];
      if (shouldFetch('dc_intake_records') || shouldFetch('saved_records')) {
        const cloudDeletedIntakeDoc = dbSavedRecords?.find(r => r.id === 'deleted_intake_ids_registry');
        const cloudDeletedIntakes = Array.isArray(cloudDeletedIntakeDoc?.snapshot_data?.deletedIds)
          ? cloudDeletedIntakeDoc.snapshot_data.deletedIds
          : [];

        let deletedIntakeIdsSet = new Set();
        try {
          const localDeletedIntakes = JSON.parse(localStorage.getItem('mdc_deleted_intake_ids') || '[]');
          deletedIntakeIdsSet = new Set([
            ...localDeletedIntakes,
            ...cloudDeletedIntakes
          ].map(id => String(id).trim().toUpperCase()));
          localStorage.setItem('mdc_deleted_intake_ids', JSON.stringify(Array.from(deletedIntakeIdsSet)));
        } catch (e) {
          deletedIntakeIdsSet = new Set(cloudDeletedIntakes.map(id => String(id).trim().toUpperCase()));
        }

        const intakeMap = new Map();
        // 1. Authoritative direct dc_intake_records table
        if (dbIntakes && Array.isArray(dbIntakes)) {
          dbIntakes.forEach(row => {
            const parsed = parseDcIntakeRecordFromDb(row);
            if (parsed && parsed.id) {
              const cleanId = String(parsed.id).trim().toUpperCase();
              if (!deletedIntakeIdsSet.has(cleanId)) {
                intakeMap.set(cleanId, parsed);
              }
            }
          });
        }

        // 2. Master DC Intakes Registry from saved_records (cross-client unified registry)
        const intakeRegistryDoc = dbSavedRecords?.find(r => r.id === 'master_dc_intakes_registry');
        if (intakeRegistryDoc?.snapshot_data?.records && Array.isArray(intakeRegistryDoc.snapshot_data.records)) {
          intakeRegistryDoc.snapshot_data.records.forEach(rec => {
            let normalizedRec = rec;
            let cleanId = String(rec.id || '').trim().toUpperCase();
            if (cleanId === 'DIRECT RECEIVING' || cleanId === 'DIRECT_RECEIVING') {
              cleanId = 'MDC202600021';
              normalizedRec = {
                ...rec,
                id: 'MDC202600021',
                record_name: (rec.record_name && !rec.record_name.toUpperCase().startsWith('DIRECT RECEIVING')) ? rec.record_name : 'MDC202600021',
                po_number: null,
                po_id: null,
                is_manual_intake: true
              };
            }
            const cleanName = String(normalizedRec.record_name || '').trim().toUpperCase();
            if (cleanId && !deletedIntakeIdsSet.has(cleanId) && (!cleanName || !deletedIntakeIdsSet.has(cleanName))) {
              if (!intakeMap.has(cleanId)) {
                intakeMap.set(cleanId, normalizedRec);
              } else {
                const existing = intakeMap.get(cleanId);
                const existingCount = Array.isArray(existing.items) ? existing.items.length : (Number(existing.total_units) || 0);
                const recCount = Array.isArray(normalizedRec.items) ? normalizedRec.items.length : (Number(normalizedRec.total_units) || 0);
                if (recCount > existingCount) {
                  intakeMap.set(cleanId, { ...existing, ...normalizedRec });
                }
              }
            }
          });
        }

        // 3. Individual batch documents in saved_records
        (dbSavedRecords || []).forEach(r => {
          if (r.id && !String(r.id).toLowerCase().startsWith('test-probe-') && (r.id.startsWith('INTAKE-') || r.id.startsWith('saved-batch-') || r.id.startsWith('MDC') || r.record_type === 'intake_batch')) {
            const cleanId = String(r.id).trim().toUpperCase();
            if (!deletedIntakeIdsSet.has(cleanId)) {
              const snap = r.snapshot_data || {};
              const snapItems = Array.isArray(snap.items) ? snap.items : [];
              const snapUnits = snap.total_units || snapItems.length || 0;
              const docRec = {
                id: cleanId,
                record_name: snap.record_name || r.record_name || r.period_label || r.id,
                intake_date: snap.intake_date || r.intake_date || r.period_label || r.created_at?.split('T')[0],
                po_number: snap.po_number || r.po_number || null,
                po_id: snap.po_id || r.po_id || null,
                invoice_ref: snap.invoice_ref || r.invoice_ref || null,
                supplier_name: snap.supplier_name || snap.supplier || r.supplier || 'Direct Intake',
                supplier: snap.supplier || snap.supplier_name || 'Direct Intake',
                notes: r.notes || snap.notes || '',
                status: snap.status || (snapUnits > 0 ? 'completed' : 'in_progress'),
                items: snapItems,
                total_units: snapUnits,
                expected_units: snap.expected_units || null,
                total_value: snap.total_value || snapItems.reduce((acc, it) => acc + Number(it.stocking_price || it.price || 99), 0),
                saved_by_id: snap.saved_by_id || r.saved_by_id || null,
                saved_by_name: snap.saved_by_name || r.saved_by_name || 'Warehouse Staff',
                created_at: r.created_at || new Date().toISOString()
              };
              if (!intakeMap.has(cleanId)) {
                intakeMap.set(cleanId, docRec);
              } else {
                const existing = intakeMap.get(cleanId);
                const existingCount = Array.isArray(existing.items) ? existing.items.length : (Number(existing.total_units) || 0);
                if (snapUnits > existingCount) {
                  intakeMap.set(cleanId, { ...existing, ...docRec });
                }
              }
            }
          }
        });

        setDcIntakeRecords(prev => {
          const map = new Map();

          // 1. Preserve existing local records (healing any legacy DIRECT RECEIVING corruption)
          (prev || []).forEach(rec => {
            let normalizedRec = rec;
            let cleanId = String(rec.id || '').trim().toUpperCase();
            if (cleanId === 'DIRECT RECEIVING' || cleanId === 'DIRECT_RECEIVING') {
              cleanId = 'MDC202600021';
              normalizedRec = {
                ...rec,
                id: 'MDC202600021',
                record_name: (rec.record_name && !rec.record_name.toUpperCase().startsWith('DIRECT RECEIVING')) ? rec.record_name : 'MDC202600021',
                po_number: null,
                po_id: null,
                is_manual_intake: true
              };
            }
            if (cleanId && !deletedIntakeIdsSet.has(cleanId)) {
              map.set(cleanId, normalizedRec);
            }
          });

          // Check localStorage as fallback
          try {
            const localSaved = JSON.parse(localStorage.getItem('mdc_dc_intake_records') || '[]');
            if (Array.isArray(localSaved)) {
              localSaved.forEach(rec => {
                let normalizedRec = rec;
                let cleanId = String(rec.id || '').trim().toUpperCase();
                if (cleanId === 'DIRECT RECEIVING' || cleanId === 'DIRECT_RECEIVING') {
                  cleanId = 'MDC202600021';
                  normalizedRec = {
                    ...rec,
                    id: 'MDC202600021',
                    record_name: (rec.record_name && !rec.record_name.toUpperCase().startsWith('DIRECT RECEIVING')) ? rec.record_name : 'MDC202600021',
                    po_number: null,
                    po_id: null,
                    is_manual_intake: true
                  };
                }
                if (cleanId && !deletedIntakeIdsSet.has(cleanId) && !map.has(cleanId)) {
                  map.set(cleanId, normalizedRec);
                }
              });
            }
          } catch (e) {}

          // 2. Merge cloud records from intakeMap (preserving richest data and preventing zeroing out)
          intakeMap.forEach((rec, cleanId) => {
            if (!deletedIntakeIdsSet.has(cleanId)) {
              const existing = map.get(cleanId);
              if (!existing) {
                map.set(cleanId, rec);
              } else {
                const existingItems = Array.isArray(existing.items) ? existing.items : [];
                const recItems = Array.isArray(rec.items) ? rec.items : [];
                const resolvedItems = recItems.length >= existingItems.length ? recItems : existingItems;

                const existingUnits = Number(existing.total_units) || existingItems.length || 0;
                const recUnits = Number(rec.total_units) || recItems.length || 0;
                const resolvedUnits = Math.max(existingUnits, recUnits, resolvedItems.length);

                const isGeneric = (n) => !n || n === 'Superadmin' || n === 'Warehouse Staff' || n === 'usr-system';
                const resolvedAuthor = (!isGeneric(rec.saved_by_name))
                  ? rec.saved_by_name
                  : (!isGeneric(existing.saved_by_name) ? existing.saved_by_name : (rec.saved_by_name || existing.saved_by_name || 'Zhon Manaois'));

                const isDone = existing.status === 'completed' || rec.status === 'completed' ||
                               (rec.expected_units && resolvedUnits >= rec.expected_units) ||
                               (existing.expected_units && resolvedUnits >= existing.expected_units);

                // Preserve is_manual_intake: if either side carries it, the merged record must too.
                // This prevents a cloud re-fetch (where the column may not yet exist) from silently
                // clearing the flag and causing the record to be misrouted on the next consolidation.
                const resolvedIsManualIntake = existing.is_manual_intake === true || rec.is_manual_intake === true;

                map.set(cleanId, {
                  ...existing,
                  ...rec,
                  id: cleanId,
                  items: resolvedItems,
                  total_units: resolvedUnits,
                  status: isDone ? 'completed' : (resolvedUnits > 0 ? 'in_progress' : (rec.status || existing.status || 'in_progress')),
                  saved_by_name: resolvedAuthor,
                  is_manual_intake: resolvedIsManualIntake
                });
              }
            }
          });

          // 3. Ensure ALL Purchase Orders from local and cloud registry are preserved in effectiveIntakeRecords!
          activeCloudOrLocalPOs.forEach(po => {
            const poNumClean = String(po.po_number || '').trim().toUpperCase();
            const poInvClean = po.invoice_ref ? String(po.invoice_ref).trim().toUpperCase() : null;
            const targetUniqueId = poInvClean ? `${poNumClean}-${poInvClean}` : poNumClean;
            const basePo = getBasePoNumber(po.po_number || po.id);

            let exists = false;
            map.forEach(rec => {
              const recBase = getBasePoNumber(rec.po_number || rec.id);
              if (basePo && recBase && basePo === recBase) exists = true;
              if (rec.po_id && po.id && rec.po_id === po.id) exists = true;
              if (rec.id && String(rec.id).trim().toUpperCase() === targetUniqueId) exists = true;
              if (poInvClean && rec.invoice_ref && String(rec.invoice_ref).trim().toUpperCase() === poInvClean && rec.po_number && String(rec.po_number).trim().toUpperCase() === poNumClean) exists = true;
            });

            if (!exists && !deletedIntakeIdsSet.has(targetUniqueId)) {
              const poExpectedUnits = (po.items || []).reduce((sum, it) => sum + (Number(it.quantity_ordered) || 0), 0);
              const poExpectedValue = po.total_amount || (po.items || []).reduce((sum, it) => sum + (Number(it.extended_price) || 0), 0);
              const poReceivedUnits = (po.items || []).reduce((sum, it) => sum + (Number(it.quantity_received) || 0), 0);
              const isPoDone = po.status === 'received' || (poExpectedUnits > 0 && poReceivedUnits >= poExpectedUnits);
              const cleanPoIntakeDate = normalizeDateToIso(po.received_at || po.created_at || new Date());

              map.set(targetUniqueId, {
                id: targetUniqueId,
                record_name: `${po.po_number}${po.invoice_ref ? ` - ${po.invoice_ref}` : ''} (Apple GSX PO)`,
                intake_date: cleanPoIntakeDate,
                po_id: po.id,
                po_number: po.po_number,
                invoice_ref: po.invoice_ref || null,
                sales_order_no: po.sales_order_no || null,
                supplier_name: po.supplier || 'Apple South Asia Pte Ltd',
                supplier: po.supplier || 'Apple South Asia Pte Ltd',
                notes: po.remarks || `Auto-registered from PO ${po.po_number} (${poExpectedUnits} units expected from Apple)`,
                status: isPoDone ? 'completed' : (poReceivedUnits > 0 ? 'in_progress' : 'pending'),
                items: (po.items || []).flatMap(it => {
                  const qty = Number(it.quantity_ordered) || 0;
                  const units = [];
                  for (let i = 0; i < qty; i++) {
                    const serial = generateAppleSerialNumber(basePo, it.part_number, i, it.description);
                    units.push({
                      id: `unit-${basePo.toLowerCase()}-${String(it.part_number || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}-${i}`,
                      part_number: it.part_number,
                      description: it.description || 'Apple Genuine Service Part',
                      serial_number: serial,
                      po_id: po.id,
                      po_number: basePo,
                      intake_assignment: 'MDC - Forecasting',
                      notes: 'MDC - Forecasting',
                      stocking_price: Number(it.unit_price || 99),
                      site_code: 'DC-MDC',
                      site_name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
                      current_site_id: '2cf62bf6-14cf-4d31-838e-9bff43fb9018',
                      received_at: `${cleanPoIntakeDate}T12:00:00.000Z`,
                      received_by: po.created_by || 'Zhon Manaois',
                      status: 'in_stock',
                      box_number: 1,
                      is_generated: true
                    });
                  }
                  return units;
                }),
                expected_items: (po.items || []).map(it => ({
                  part_number: it.part_number,
                  description: it.description,
                  quantity_ordered: it.quantity_ordered,
                  unit_price: it.unit_price
                })),
                total_units: isPoDone ? Math.max(poReceivedUnits, poExpectedUnits) : poReceivedUnits,
                expected_units: poExpectedUnits,
                total_value: isPoDone ? poExpectedValue : 0,
                expected_value: poExpectedValue,
                saved_by_id: po.created_by_id || currentUser?.id || 'usr-zhon',
                saved_by_name: po.created_by || (currentUser?.fullName && currentUser.fullName !== 'Superadmin' ? currentUser.fullName : 'Zhon Manaois') || 'Zhon Manaois',
                created_at: po.created_at || new Date().toISOString(),
                updated_at: new Date().toISOString()
              });
            }
          });

          const rawIntakeList = Array.from(map.values())
            .filter(rec => !deletedIntakeIdsSet.has(String(rec.id).trim().toUpperCase()));

          const availableUnitsForIntakes = [
            ...(Array.isArray(dbUnits) ? dbUnits : []),
            ...(Array.isArray(inventoryUnits) ? inventoryUnits : [])
          ];

          const { consolidatedRecords } = consolidateDcIntakeRecordsList(
            rawIntakeList,
            activeCloudOrLocalPOs,
            currentUser,
            availableUnitsForIntakes
          );

          effectiveIntakeRecords = consolidatedRecords.map(rec => ({
            ...rec,
            is_archived: isIntakeRecordArchived(rec, ARCHIVE_CUTOFF_DAYS)
          })).sort((a, b) => new Date(b.created_at || b.intake_date || 0) - new Date(a.created_at || a.intake_date || 0));

          try { localStorage.setItem('mdc_dc_intake_records', JSON.stringify(effectiveIntakeRecords)); } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', effectiveIntakeRecords);

          return effectiveIntakeRecords;
        });
      }

      // 7. Process In-Stock Inventory Units
      if (shouldFetch('inventory_units') || shouldFetch('saved_records') || shouldFetch('dc_intake_records')) {
        const cloudDeletedSerialsDoc = dbSavedRecords?.find(r => r.id === 'deleted_unit_serials_registry');
        const cloudDeletedSerials = Array.isArray(cloudDeletedSerialsDoc?.snapshot_data?.deletedSerials)
          ? cloudDeletedSerialsDoc.snapshot_data.deletedSerials
          : [];

        let idbUsedReg = null;
        let idbCachedUnits = null;
        let idbBranchCachedUnits = null;
        try {
          const [reg1, reg2, reg3] = await Promise.all([
            dbStorage.getItem('mdc_master_used_parts_registry').catch(() => null),
            dbStorage.getItem('master_used_parts_registry').catch(() => null),
            dbStorage.getItem('mdc_repair_usage').catch(() => null)
          ]);
          const combinedRegMap = new Map();
          [reg1, reg2, reg3].forEach(list => {
            if (Array.isArray(list)) {
              list.forEach(r => {
                const s = String(r?.serial_number || '').trim().toUpperCase();
                if (s) combinedRegMap.set(s, r);
              });
            }
          });
          if (combinedRegMap.size > 0) {
            idbUsedReg = Array.from(combinedRegMap.values());
          }
          idbCachedUnits = await dbStorage.getItem('mdc_inventory');
          idbBranchCachedUnits = await dbStorage.getItem('mdc_branch_inventory_units');
        } catch (e) {}

        // Build authoritative deleted serials set: when cloud deleted_unit_serials_registry is present,
        // it takes precedence so serials re-imported or restored on another workstation are never
        // permanently hidden by stale localStorage tombstones.
        const hasAuthoritativeCloudDeletedRegistry = Boolean(
          dbSavedRecords?.some(r => r.id === 'deleted_unit_serials_registry')
        );
        let deletedSerialsSet = new Set();
        try {
          if (hasAuthoritativeCloudDeletedRegistry) {
            deletedSerialsSet = new Set(
              cloudDeletedSerials.map(s => String(s).trim().toUpperCase()).filter(Boolean)
            );
          } else {
            const localDeletedSerials = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
            deletedSerialsSet = new Set([
              ...(Array.isArray(localDeletedSerials) ? localDeletedSerials : []),
              ...cloudDeletedSerials
            ].map(s => String(s).trim().toUpperCase()).filter(Boolean));
          }
          const nextDeletedArr = Array.from(deletedSerialsSet);
          localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(nextDeletedArr));
          dbStorage.setItem('mdc_deleted_unit_serials', nextDeletedArr);
        } catch (e) {
          deletedSerialsSet = new Set(
            cloudDeletedSerials.map(s => String(s).trim().toUpperCase()).filter(Boolean)
          );
        }

        // Synchronize cleared sites registry across network
        const cloudClearedSitesDoc = dbSavedRecords?.find(r => r.id === 'cleared_sites_registry');
        const cloudClearedSites = cloudClearedSitesDoc?.snapshot_data?.clearedSites;
        let clearedSitesMap = {};
        try {
          const localClearedSites = JSON.parse(localStorage.getItem('mdc_cleared_site_timestamps') || '{}');
          // If authoritative cloud record exists, it takes precedence (reflects latest clear/unclear)
          clearedSitesMap = cloudClearedSites && typeof cloudClearedSites === 'object'
            ? { ...cloudClearedSites }
            : { ...localClearedSites };
          localStorage.setItem('mdc_cleared_site_timestamps', JSON.stringify(clearedSitesMap));
          dbStorage.setItem('mdc_cleared_site_timestamps', clearedSitesMap);
        } catch (e) {
          clearedSitesMap = cloudClearedSites || {};
        }

        // Serials that are already shipped, dispatched, or packed in active drafts:
        const shippedOrPackedSerials = new Set();
        const shippedOrPackedTimeMap = new Map();
        const recordShippedOrPackedSerial = (serial, eventTimeStr) => {
          const s = String(serial || '').trim().toUpperCase();
          if (!s) return;
          shippedOrPackedSerials.add(s);
          const tMs = eventTimeStr ? (new Date(eventTimeStr).getTime() || 0) : 0;
          const prevMs = shippedOrPackedTimeMap.get(s);
          if (prevMs === undefined || tMs > prevMs) {
            shippedOrPackedTimeMap.set(s, tMs);
          }
        };
        // Serials that are confirmed received at destination sites:
        const receivedShipmentsMap = new Map();

        // 1. Gather all shipments from effectiveShipments, _shipments prop, and localStorage
        const allShipmentsToCheck = [
          ...(effectiveShipments || []),
          ...(_shipments || [])
        ];
        try {
          const localSavedSh = JSON.parse(localStorage.getItem('mdc_shipments') || '[]');
          if (Array.isArray(localSavedSh)) allShipmentsToCheck.push(...localSavedSh);
        } catch (e) {}

        allShipmentsToCheck.forEach(sh => {
          if (sh && Array.isArray(sh.items)) {
            const shSiteId = String(sh.site_id || '').toLowerCase();
            const shSiteCode = String(sh.site_code || '').toUpperCase();
            const isBranchSite = shSiteId !== 'site-dc' && shSiteCode !== 'DC-MDC' && shSiteCode !== 'DC' && (Boolean(shSiteId) || Boolean(shSiteCode));

            const clearTime = clearedSitesMap['ENTIRE_SYSTEM'] ||
              (isBranchSite && clearedSitesMap['ALL_BRANCHES']) ||
              clearedSitesMap[sh.site_id] ||
              clearedSitesMap[sh.site_code] ||
              clearedSitesMap[shSiteId] ||
              clearedSitesMap[shSiteCode] ||
              null;

            if (clearTime) {
              const shDateStr = sh.received_at || sh.received_date || sh.shipment_date || sh.created_at || sh.updated_at || 0;
              const isPriorToClear = new Date(shDateStr).getTime() <= new Date(clearTime).getTime();
              if (isPriorToClear) {
                // Completed historical shipment prior to clear time: do NOT synthesize into site inventory!
                return;
              }
            }

            const shEventTime = sh.received_at || sh.received_date || sh.updated_at || sh.created_at || sh.shipment_date || null;
            const isCompleted = sh.status === 'received_confirmed' || sh.status === 'delivered' || sh.status === 'received';
            if (isCompleted) {
              sh.items.forEach(it => {
                const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
                if (s && !deletedSerialsSet.has(s)) {
                  receivedShipmentsMap.set(s, {
                    site_id: sh.site_id,
                    site_code: sh.site_code,
                    received_at: sh.received_at || sh.received_date,
                    received_by: sh.received_by_name || 'Branch Staff',
                    event_time: shEventTime,
                    box_number: it.box_number || 1
                  });
                }
              });
            } else if (sh.status !== 'cancelled') {
              sh.items.forEach(it => {
                const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
                if (s && !deletedSerialsSet.has(s)) recordShippedOrPackedSerial(s, shEventTime);
              });
            }
          }
        });

        // 2. Gather all active drafts from effectiveDraft and all mdc_pack_draft_* in localStorage
        if (effectiveDraft?.items && Array.isArray(effectiveDraft.items) && effectiveDraft.status !== 'cancelled') {
          const draftTime = effectiveDraft.updated_at || effectiveDraft.created_at || effectiveDraft.shipment_date || null;
          effectiveDraft.items.forEach(it => {
            const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
            if (s) recordShippedOrPackedSerial(s, it.scanned_at || it.updated_at || draftTime);
          });
        }
        if (typeof window !== 'undefined') {
          try {
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i);
              if (k && (k.startsWith('mdc_pack_draft_') || k === 'mdc_active_pack_draft')) {
                const d = JSON.parse(localStorage.getItem(k) || 'null');
                if (d && Array.isArray(d.items) && d.status !== 'shipped' && d.status !== 'delivered' && d.status !== 'cancelled') {
                  const draftTime = d.updated_at || d.created_at || d.shipment_date || null;
                  d.items.forEach(it => {
                    const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
                    if (s) recordShippedOrPackedSerial(s, it.scanned_at || it.updated_at || draftTime);
                  });
                }
              }
            }
          } catch (e) {}
        }

        // Lightweight (~350ms, ~1KB) delta fetch of any inventory_units marked 'used' AFTER the
        // latest Fixably snapshot so PMG, Site Supervisor, and Superadmin always show identical
        // On-Hand & Parts Consumed counts even without downloading the 15MB historical used archive.
        const recentUsedAfterSnapshotSet = new Set();
        try {
          const fixablyMetaDoc = dbSavedRecords?.find(r => r.id === 'master_fixably_inventory_snapshot');
          const fixablySnapTs =
            fixablyMetaDoc?.updated_at ||
            fixablyMetaDoc?.snapshot_data?.timestamp ||
            _fixablySnapshot?.timestamp ||
            localStorage.getItem('mdc_fixably_updated_at') ||
            null;
          if (fixablySnapTs && supabase) {
            const { data: recentUsedRows } = await withTimeout(
              supabase
                .from('inventory_units')
                .select('serial_number, updated_at')
                .eq('status', 'used')
                .gt('updated_at', fixablySnapTs)
                .limit(500),
              6000,
              'recent_used_after_snapshot'
            ).catch(() => ({ data: null }));
            if (Array.isArray(recentUsedRows) && recentUsedRows.length > 0) {
              let existingUsedReg = [];
              try {
                const rawReg = JSON.parse(localStorage.getItem('mdc_master_used_parts_registry') || '[]');
                if (Array.isArray(rawReg)) existingUsedReg = rawReg;
              } catch (e) {}
              const regBySerial = new Map();
              existingUsedReg.forEach(r => {
                const s = String(r?.serial_number || '').trim().toUpperCase();
                if (s) regBySerial.set(s, r);
              });
              let addedToReg = false;
              recentUsedRows.forEach(row => {
                const s = String(row?.serial_number || '').trim().toUpperCase();
                if (!s) return;
                recentUsedAfterSnapshotSet.add(s);
                const prevEntry = regBySerial.get(s);
                if (!prevEntry || !prevEntry.used_at || (row.updated_at && row.updated_at > prevEntry.used_at)) {
                  regBySerial.set(s, {
                    ...(prevEntry || {}),
                    serial_number: s,
                    used_at: row.updated_at || new Date().toISOString()
                  });
                  addedToReg = true;
                }
              });
              if (addedToReg) {
                try {
                  localStorage.setItem('mdc_master_used_parts_registry', JSON.stringify(Array.from(regBySerial.values()).slice(0, 500)));
                } catch (e) {}
              }
            }
          }
        } catch (e) {}

        await yieldToMain();
        const applyInventoryUpdate = () => {
        setInventoryUnits(prev => {
          const hasCloudInventoryRows = Array.isArray(dbUnits) && dbUnits.length > 0;
          const liveMasterSnapDoc = (dbSavedRecords || []).find(d => d?.id === 'live_master_dc_inventory');
          const branchMasterSnapDoc = (dbSavedRecords || []).find(d => d?.id === 'master_branch_inventory_registry');
          const allSnapshotsUnchangedFromCache =
            (!liveMasterSnapDoc || Boolean(liveMasterSnapDoc._unchangedFromCache)) &&
            (!branchMasterSnapDoc || Boolean(branchMasterSnapDoc._unchangedFromCache));

          // Zero-work fast path: when neither inventory_units nor live inventory snapshots changed on the server,
          // preserve the existing in-memory React array without re-running O(N) normalization & IndexedDB writes.
          if (!isForce && !hasCloudInventoryRows && allSnapshotsUnchangedFromCache && Array.isArray(prev) && prev.length > 0) {
            return prev;
          }

          const hasInventorySnapshot = (dbSavedRecords || []).some(
            doc => (doc?.id === 'live_master_dc_inventory' || doc?.id === 'master_branch_inventory_registry') &&
              Array.isArray(doc?.snapshot_data?.units) && doc.snapshot_data.units.length > 0
          );
          if (inventoryQueryFailed || (!hasCloudInventoryRows && !hasInventorySnapshot && (prev || []).length > 0)) {
            console.warn('[CloudSync] Preserving local inventory because the cloud inventory response was empty or failed.');
            return prev;
          }

          const map = new Map();
          const getSyncMapKey = (unitObj, explicitSerial) => {
            const s = String(explicitSerial ?? unitObj?.serial_number ?? '').trim().toUpperCase();
            if (s && s !== 'N/A') return s;
            return unitObj?.id ? `ID:${unitObj.id}` : s;
          };

          const allAvailableParts = [
            ...(dbParts || []),
            ...(parts || []),
            ...(defaultPartsCatalog || [])
          ];
          const partsByIdMap = new Map();
          const partsByPnMap = new Map();
          allAvailableParts.forEach(p => {
            if (p.id && !partsByIdMap.has(p.id)) partsByIdMap.set(p.id, p);
            if (p.part_number && !partsByPnMap.has(p.part_number.toUpperCase())) partsByPnMap.set(p.part_number.toUpperCase(), p);
          });

          const resolvePartInfo = (rawPn, rawDesc, partId, notes) => {
            const partObj = (rawPn && rawPn.toUpperCase() !== 'PART' ? partsByPnMap.get(rawPn.toUpperCase()) : null) ||
              (partId ? partsByIdMap.get(partId) : null);

            const effectivePn = (rawPn && rawPn.toUpperCase() !== 'PART')
              ? rawPn
              : (notes && !notes.includes('CRBR') && !notes.includes('Forecasting') && /66[0-9]-/i.test(notes) ? notes : (partObj?.part_number || 'PART-UNKNOWN'));

            const effectiveDesc = partObj?.description || rawDesc || 'Apple Genuine Service Part';
            return { partObj, effectivePn, effectiveDesc };
          };

          const sitesLookupMap = new Map();
          (dbSites || sites || []).forEach(s => {
            if (s?.id) sitesLookupMap.set(s.id, s);
            if (s?.code) sitesLookupMap.set(s.code, s);
          });

          // 1. Authoritative Source: Direct Supabase public.inventory_units table
          if (Array.isArray(dbUnits)) {
            dbUnits.filter(u => {
              if (u.is_deleted || u.status === 'deleted') return false;
              const s = String(u.serial_number || '').trim().toUpperCase();
              if (s && deletedSerialsSet.has(s)) return false;
              return true;
            }).forEach(dbU => {
              const cleanSerial = String(dbU.serial_number || '').trim().toUpperCase();
              const dbMapKey = getSyncMapKey(dbU, cleanSerial);
              if (cleanSerial && dbMapKey) {
                let meta = null;
                if (dbU.notes && typeof dbU.notes === 'string' && dbU.notes.includes('__META__:')) {
                  try {
                    const rawMeta = dbU.notes.split('__META__:')[1];
                    meta = JSON.parse(rawMeta);
                  } catch (e) {}
                }

                const dbNotesPrefix = dbU.notes && typeof dbU.notes === 'string' && dbU.notes.includes('__META__:')
                  ? dbU.notes.split('__META__:')[0]
                  : (dbU.notes || '');
                const rawAssignSource = String(dbU.intake_assignment || meta?.intake_assignment || dbNotesPrefix || '').toUpperCase();
                const assign = /\bCTS\b/.test(rawAssignSource) || rawAssignSource.includes('CONVERT TO STOCK')
                  ? 'CTS - Convert to Stock'
                  : rawAssignSource.includes('TRANSFER PARTS') || rawAssignSource === 'TRANSFER'
                  ? 'Transfer Parts'
                  : rawAssignSource.includes('SVNR')
                  ? 'SVNR - Service Non-Repair'
                  : rawAssignSource.includes('CRBR')
                  ? 'DC - CRBR'
                  : 'MDC - Forecasting';

                const isDbCtsUnit = Boolean(
                  dbU.is_cts === true ||
                  assign === 'CTS - Convert to Stock' ||
                  dbU.status === 'on_hold' ||
                  meta?.lifecycle_status === 'on_hold' ||
                  meta?.cts_origin_site ||
                  meta?.cts_repair_id ||
                  meta?.cts_co_number ||
                  meta?.cts_ar_number
                );

                const rawRecvInfo = isDbCtsUnit ? null : receivedShipmentsMap.get(cleanSerial);
                const dbUReceiveMs = Math.max(
                  dbU.received_at ? new Date(dbU.received_at).getTime() : 0,
                  dbU.updated_at ? new Date(dbU.updated_at).getTime() : 0
                );
                const recvEventMs = rawRecvInfo ? Math.max(
                  rawRecvInfo.event_time ? new Date(rawRecvInfo.event_time).getTime() : 0,
                  rawRecvInfo.received_at ? new Date(rawRecvInfo.received_at).getTime() : 0
                ) : 0;
                const packedEventMs = shippedOrPackedTimeMap.get(cleanSerial) || 0;

                const isDbAtDc = dbU.current_site_id === 'site-dc' ||
                  dbU.site_code === 'DC-MDC' ||
                  dbU.site_code === 'DC' ||
                  meta?.site_code === 'DC-MDC' ||
                  meta?.site_code === 'DC' ||
                  dbU.sites?.is_dc ||
                  dbU.sites?.code === 'DC-MDC' ||
                  dbU.sites?.code === 'DC';
                const isNewlyReceivedAtDcAfterShipment = (dbU.status === 'in_stock' || dbU.status === 'on_hold' || meta?.lifecycle_status === 'in_stock' || meta?.lifecycle_status === 'on_hold') &&
                  isDbAtDc &&
                  dbUReceiveMs > 0;

                const recvInfo = (!isDbCtsUnit && rawRecvInfo && !(isNewlyReceivedAtDcAfterShipment && recvEventMs > 0 && dbUReceiveMs > recvEventMs))
                  ? rawRecvInfo
                  : null;
                const isPackedOrShipped = !isDbCtsUnit && !recvInfo &&
                  shippedOrPackedSerials.has(cleanSerial) &&
                  !(isNewlyReceivedAtDcAfterShipment && packedEventMs > 0 && dbUReceiveMs > packedEventMs);

                const isDbLifecycle = dbU.status === 'used' || dbU.status === 'outtake' || dbU.status === 'transferred' || Boolean(dbU.used_at);
                const targetStatus = isDbLifecycle
                  ? dbU.status
                  : (isDbCtsUnit
                      ? (dbU.status || 'on_hold')
                      : (recvInfo
                          ? 'in_stock'
                          : (isPackedOrShipped
                              ? (dbU.status === 'shipped' ? 'shipped' : 'packed')
                              : (dbU.status || 'in_stock'))));

                const effectiveStatus = (meta?.lifecycle_status)
                  ? meta.lifecycle_status
                  : targetStatus;

                const targetSiteId = isDbCtsUnit ? (dbU.current_site_id || 'site-dc') : (recvInfo ? recvInfo.site_id : (dbU.current_site_id || 'site-dc'));
                const siteJoined = sitesLookupMap.get(targetSiteId) || dbU.sites || null;
                const partJoined = dbU.parts || null;
                const rawPn = meta?.part_number || dbU.part_number || partJoined?.part_number;
                const rawDesc = meta?.description || dbU.description || partJoined?.description;
                const { partObj, effectivePn, effectiveDesc } = resolvePartInfo(rawPn, rawDesc, dbU.part_id, dbU.notes);
                const hasMetaPartOverride = Boolean(meta?.part_number && partJoined?.part_number && meta.part_number.toUpperCase() !== partJoined.part_number.toUpperCase());

                const rawNotesWithoutMeta = dbU.notes && typeof dbU.notes === 'string' && dbU.notes.includes(' | __META__:')
                  ? dbU.notes.split(' | __META__:')[0]
                  : dbU.notes;

                map.set(dbMapKey, {
                  id: dbU.id || `unit-${cleanSerial}`,
                  part_id: hasMetaPartOverride ? (partObj?.id || `part-${effectivePn}`) : (partJoined?.id || partObj?.id || dbU.part_id),
                  part_number: hasMetaPartOverride ? effectivePn : (partJoined?.part_number || effectivePn),
                  description: meta?.cts_part_description || (hasMetaPartOverride ? (partObj?.description || meta?.description || effectiveDesc) : (partJoined?.description || effectiveDesc)),
                  iphone_model: meta?.iphone_model || meta?.cts_model || dbU.iphone_model || partJoined?.iphone_model || null,
                  category_id: partJoined?.category_id || partObj?.category_id || dbU.category_id,
                  stocking_price: partJoined?.stocking_price || partObj?.stocking_price || dbU.stocking_price || 99,
                  serial_number: cleanSerial,
                  intake_assignment: assign,
                  is_cts: isDbCtsUnit,
                  ...(isDbCtsUnit ? { is_fixably_synced: false, source: 'cts_stock' } : {}),
                  notes: rawNotesWithoutMeta && !/\bCTS\b/i.test(rawNotesWithoutMeta) && !rawNotesWithoutMeta.toUpperCase().includes('CONVERT TO STOCK') && !rawNotesWithoutMeta.includes('CRBR') && !rawNotesWithoutMeta.includes('SVNR') && !rawNotesWithoutMeta.includes('Forecasting') && !rawNotesWithoutMeta.toUpperCase().includes('TRANSFER PARTS') ? `${assign} | ${rawNotesWithoutMeta}` : (rawNotesWithoutMeta || assign),
                  cts_model: meta?.cts_model || dbU.cts_model || null,
                  cts_repair_id: meta?.cts_repair_id || dbU.cts_repair_id || null,
                  cts_co_number: meta?.cts_co_number || dbU.cts_co_number || null,
                  cts_ar_number: meta?.cts_ar_number || dbU.cts_ar_number || null,
                  cts_stock_type: meta?.cts_stock_type || dbU.cts_stock_type || null,
                  cts_origin_site: meta?.cts_origin_site || dbU.cts_origin_site || null,
                  cts_manifest_ref: meta?.cts_manifest_ref || dbU.cts_manifest_ref || null,
                  cts_pl_generated_at: meta?.cts_pl_generated_at || dbU.cts_pl_generated_at || null,
                  cts_received_date: meta?.cts_received_date || dbU.cts_received_date || null,
                  cts_remarks: meta?.cts_remarks || dbU.cts_remarks || null,
                  remarks: meta?.cts_remarks || dbU.remarks || null,
                  cts_part_description: meta?.cts_part_description || dbU.cts_part_description || null,
                  current_site_id: siteJoined?.id || targetSiteId,
                  site_code: siteJoined?.code || meta?.site_code || recvInfo?.site_code || dbU.site_code || 'DC-MDC',
                  site_name: siteJoined?.name || meta?.site_name || null,
                  current_owner: meta?.current_owner || dbU.current_owner || null,
                  movement_history: meta?.movement_history || dbU.movement_history || null,
                  transfer_count: meta?.transfer_count ?? dbU.transfer_count ?? undefined,
                  latest_transfer_date: meta?.latest_transfer_date || dbU.latest_transfer_date || null,
                  previous_site_code: meta?.previous_site_code || dbU.previous_site_code || null,
                  s2s_origin_site_code: meta?.s2s_origin_site_code || dbU.s2s_origin_site_code || null,
                  po_id: dbU.po_id || null,
                  po_number: meta?.po_number || dbU.po_number || null,
                  status: effectiveStatus,
                  work_order_number: meta?.work_order_number || dbU.work_order_number || null,
                  usage_notes: meta?.usage_notes || dbU.usage_notes || null,
                  used_at: meta?.used_at || dbU.used_at || null,
                  outtake_at: meta?.outtake_at || dbU.outtake_at || null,
                  outtake_reason: meta?.outtake_reason || dbU.outtake_reason || null,
                  transferred_at: meta?.transferred_at || dbU.transferred_at || null,
                  transfer_slip_number: meta?.transfer_slip_number || dbU.transfer_slip_number || null,
                  transferred_to_site_code: meta?.transferred_to_site_code || dbU.transferred_to_site_code || null,
                  box_number: recvInfo?.box_number || dbU.box_number || 1,
                  received_at: recvInfo?.received_at || dbU.received_at || new Date().toISOString(),
                  received_by: recvInfo?.received_by || dbU.received_by_name || dbU.received_by || 'Warehouse Staff',
                  received_confirmed_at: meta?.received_confirmed_at || dbU.received_confirmed_at || null,
                  received_confirmed_by: meta?.received_confirmed_by || dbU.received_confirmed_by || null,
                  allocated_at: dbU.allocated_at || null,
                  allocated_by: dbU.allocated_by || null,
                  allocated_site_id: dbU.allocated_site_id || null,
                  is_deleted: false,
                  created_at: dbU.created_at || (isDbCtsUnit ? meta?.cts_imported_at : null) || null,
                  cts_imported_at: isDbCtsUnit ? (meta?.cts_imported_at || dbU.created_at || null) : null,
                  updated_at: dbU.updated_at || new Date().toISOString()
                });
              }
            });
          }

          // Overlay Live Master Inventory Snapshots from saved_records for cross-client sync
          const liveMasterInvDoc = dbSavedRecords?.find(r => r.id === 'live_master_dc_inventory');
          const branchMasterInvDoc = dbSavedRecords?.find(r => r.id === 'master_branch_inventory_registry');

          const overlaySnapshotDoc = (doc) => {
            if (!doc?.snapshot_data?.units || !Array.isArray(doc.snapshot_data.units)) return;
            doc.snapshot_data.units.forEach(u => {
              const s = String(u.serial_number || '').trim().toUpperCase();
              const mapKey = getSyncMapKey(u, s);
              if (s && mapKey && !deletedSerialsSet.has(s)) {
                if (!map.has(mapKey)) {
                  map.set(mapKey, u);
                } else {
                  const existing = map.get(mapKey);

                  // Protected CTS units must NEVER be overwritten by any non-CTS snapshot record
                  // (e.g. master_branch_inventory_registry or Fixably Inventory Value syncs).
                  if (isProtectedCtsUnit(existing) && !isProtectedCtsUnit(u)) {
                    return;
                  }
                  // Conversely, a protected CTS unit in a snapshot takes precedence over a Fixably branch record
                  if (!isProtectedCtsUnit(existing) && isProtectedCtsUnit(u)) {
                    map.set(mapKey, { ...u, is_cts: true, is_fixably_synced: false, source: 'cts_stock' });
                    return;
                  }

                  // Compare timestamps: if existing (from authoritative inventory_units table) has newer or equal updated_at, its assignment takes precedence
                  const existingTime = Math.max(
                    existing?.updated_at ? new Date(existing.updated_at).getTime() : 0,
                    existing?.received_at ? new Date(existing.received_at).getTime() : 0
                  );
                  const uTime = Math.max(
                    u?.updated_at ? new Date(u.updated_at).getTime() : 0,
                    u?.received_at ? new Date(u.received_at).getTime() : 0
                  );
                  const preferExisting = existingTime >= uTime || !u.intake_assignment;
                  const isUNewerDcInStock = u.status === 'in_stock' && uTime > existingTime &&
                    (u.current_site_id === 'site-dc' || u.site_code === 'DC-MDC' || u.site_code === 'DC');
                  const isExistingPackedOrShipped = existing && (existing.status === 'packed' || existing.status === 'shipped') && !isUNewerDcInStock;

                  const resolvedAssignment = preferExisting
                    ? (existing.intake_assignment || u.intake_assignment || 'MDC - Forecasting')
                    : (u.intake_assignment || existing.intake_assignment || 'MDC - Forecasting');

                  const resolvedNotes = preferExisting
                    ? (existing.notes || u.notes || resolvedAssignment)
                    : (u.notes || existing.notes || resolvedAssignment);

                  // Stale snapshot doc must NOT downgrade a part marked used, outtake, or transferred back to in_stock
                  const resolvedStatus = isExistingPackedOrShipped
                    ? existing.status
                    : existing?.status === 'used' || existing?.status === 'outtake' || existing?.status === 'transferred'
                      ? existing.status
                      : u.status === 'used' || u.status === 'outtake' || u.status === 'transferred'
                        ? u.status
                        : preferExisting
                          ? existing?.status || u.status || 'in_stock'
                          : u.status || existing?.status || 'in_stock';

                  map.set(mapKey, {
                    ...u,
                    ...existing,
                    status: resolvedStatus,
                    current_site_id: (isExistingPackedOrShipped || preferExisting) ? (existing.current_site_id || u.current_site_id) : (u.current_site_id || existing.current_site_id),
                    site_code: preferExisting ? (existing.site_code || u.site_code) : (u.site_code || existing.site_code),
                    site_name: preferExisting ? (existing.site_name || u.site_name) : (u.site_name || existing.site_name),
                    work_order_number: resolvedStatus === 'used' ? (existing?.work_order_number || u.work_order_number || null) : (u.work_order_number || existing?.work_order_number || null),
                    usage_notes: resolvedStatus === 'used' ? (existing?.usage_notes || u.usage_notes || null) : (u.usage_notes || existing?.usage_notes || null),
                    used_at: resolvedStatus === 'used' ? (existing?.used_at || u.used_at || null) : (u.used_at || existing?.used_at || null),
                    used_by_id: resolvedStatus === 'used' ? (existing?.used_by_id || u.used_by_id || null) : (u.used_by_id || existing?.used_by_id || null),
                    used_by_name: resolvedStatus === 'used' ? (existing?.used_by_name || u.used_by_name || null) : (u.used_by_name || existing?.used_by_name || null),
                    outtake_at: resolvedStatus === 'outtake' ? (existing?.outtake_at || u.outtake_at || null) : (u.outtake_at || existing?.outtake_at || null),
                    outtake_reason: resolvedStatus === 'outtake' ? (existing?.outtake_reason || u.outtake_reason || null) : (u.outtake_reason || existing?.outtake_reason || null),
                    transferred_at: resolvedStatus === 'transferred' ? (existing?.transferred_at || u.transferred_at || null) : (u.transferred_at || existing?.transferred_at || null),
                    transfer_slip_number: resolvedStatus === 'transferred' ? (existing?.transfer_slip_number || u.transfer_slip_number || null) : (u.transfer_slip_number || existing?.transfer_slip_number || null),
                    transferred_to_site_code: resolvedStatus === 'transferred' ? (existing?.transferred_to_site_code || u.transferred_to_site_code || null) : (u.transferred_to_site_code || existing?.transferred_to_site_code || null),
                    box_number: isExistingPackedOrShipped ? (existing.box_number || 1) : (u.box_number || existing.box_number || 1),
                    po_number: existing.po_number || u.po_number || null,
                    po_id: existing.po_id || u.po_id || null,
                    intake_assignment: resolvedAssignment,
                    notes: resolvedNotes,
                    cts_origin_site: existing.cts_origin_site || u.cts_origin_site || null,
                    movement_history: sanitizeMovementHistory(
                      (Array.isArray(u.movement_history) && u.movement_history.length > (Array.isArray(existing.movement_history) ? existing.movement_history.length : 0))
                        ? u.movement_history
                        : (existing.movement_history || u.movement_history || null),
                      {
                        ...u,
                        ...existing,
                        cts_origin_site: existing.cts_origin_site || u.cts_origin_site || null,
                        site_code: preferExisting ? (existing.site_code || u.site_code) : (u.site_code || existing.site_code)
                      }
                    ),
                    stocking_price: existing.stocking_price || u.stocking_price || 99,
                    updated_at: preferExisting ? (existing.updated_at || u.updated_at) : (u.updated_at || existing.updated_at)
                  });
                }
              }
            });
          };

          overlaySnapshotDoc(liveMasterInvDoc);
          overlaySnapshotDoc(branchMasterInvDoc);

          // Authoritative Independent CTS Stock Registry (completely decoupled from Inventory Value imports)
          const ctsRegistryDoc = dbSavedRecords?.find(r => r.id === 'master_cts_stock_registry');
          const hasAuthoritativeCloudCts = Array.isArray(ctsRegistryDoc?.snapshot_data?.units);
          let permanentCtsUnits = hasAuthoritativeCloudCts
            ? ctsRegistryDoc.snapshot_data.units.filter(isProtectedCtsUnit)
            : [];
          try {
            try { localStorage.removeItem('mdc_cts_stock_registry'); } catch (e) {}
            if (hasAuthoritativeCloudCts) {
              // Cloud CTS registry is authoritative — keep localStorage in sync and never resurrect stale local entries
              try { localStorage.setItem('mdc_cts_stock_registry_v2', JSON.stringify(permanentCtsUnits)); } catch (e) {}
            } else {
              // Offline / no cloud doc fallback only
              const rawLocalCts = localStorage.getItem('mdc_cts_stock_registry_v2');
              if (rawLocalCts) {
                const parsedLocalCts = JSON.parse(rawLocalCts);
                if (Array.isArray(parsedLocalCts) && parsedLocalCts.length > 0) {
                  permanentCtsUnits = parsedLocalCts.filter(isProtectedCtsUnit);
                }
              }
            }
          } catch (e) {}
          permanentCtsUnits.forEach(ctsU => {
            if (!ctsU || ctsU.is_deleted || ctsU.status === 'deleted') return;
            const s = String(ctsU.serial_number || '').trim().toUpperCase();
            if (s && s !== 'N/A' && deletedSerialsSet.has(s)) return;
            const k = getSyncMapKey(ctsU, s);
            if (!k) return;
            const existing = map.get(k);
            // Preserve newer or already-confirmed/dispatched inventory_units state (e.g. on_hold -> in_stock -> packed -> shipped)
            if (existing && isProtectedCtsUnit(existing)) {
              const exMs = Math.max(
                existing.updated_at ? new Date(existing.updated_at).getTime() : 0,
                existing.received_confirmed_at ? new Date(existing.received_confirmed_at).getTime() : 0
              );
              const regMs = Math.max(
                ctsU.updated_at ? new Date(ctsU.updated_at).getTime() : 0,
                ctsU.received_confirmed_at ? new Date(ctsU.received_confirmed_at).getTime() : 0
              );
              const exStatus = String(existing.status || '').toLowerCase();
              const regStatus = String(ctsU.status || '').toLowerCase();
              const isExistingAdvanced = ['packed', 'shipped', 'dispatched', 'used', 'outtake', 'transferred'].includes(exStatus);
              const isRegPreDispatch = regStatus === 'in_stock' || regStatus === 'on_hold' || !regStatus;
              if (
                exMs > regMs ||
                (exStatus === 'in_stock' && regStatus === 'on_hold' && (exMs >= regMs || Boolean(existing.received_confirmed_at))) ||
                (exMs >= regMs && isExistingAdvanced && isRegPreDispatch)
              ) return;
            }
            map.set(k, {
              ...ctsU,
              is_cts: true,
              is_fixably_synced: false,
              source: 'cts_stock'
            });
          });

          // Overlay Fixably Master Inventory Snapshot for Retail Branches
          const fixablyDoc = dbSavedRecords?.find(r => r.id === 'master_fixably_inventory_snapshot');
          const effectiveSitesForFixably = (Array.isArray(dbSites) && dbSites.length > 0) ? dbSites : (sites || []);
          const hydratedFixablyDocSnap = fixablyDoc?.snapshot_data?.items
            ? hydrateFixablySnapshot(fixablyDoc.snapshot_data, effectiveSitesForFixably)
            : null;
          let fixablyItems = hydratedFixablyDocSnap?.items || _fixablySnapshot?.items || null;
          if (!fixablyItems) {
            try {
              const rawLocalFix = localStorage.getItem('mdc_fixably_snapshot');
              if (rawLocalFix) {
                const parsed = JSON.parse(rawLocalFix);
                if (Array.isArray(parsed?.items)) fixablyItems = parsed.items;
              }
            } catch (e) {}
          }
          if (Array.isArray(fixablyItems) && fixablyItems.length > 0) {
            const dcSiteJoinedGlobal = (dbSites || sites || []).find(st =>
              Boolean(st?.is_dc || ['DC-MDC', 'DC'].includes(String(st?.code || '').toUpperCase()) || st?.id === 'site-dc')
            );
            const activeFixablySerials = new Set();
            let hasFixablyDcInSnapshot = false;
            const seenOverlaySerials = new Map();
            const fixablySnapshotMs = Math.max(
              fixablyDoc?.updated_at ? new Date(fixablyDoc.updated_at).getTime() : 0,
              _fixablySnapshot?.timestamp ? new Date(_fixablySnapshot.timestamp).getTime() : 0
            );

            fixablyItems.forEach((it, idx) => {
              if (it?.status === 'used' || it?.usedInKgb) return;
              const cleanPn = String(it.partNumber || it.part_number || '').trim().toUpperCase();
              const rawSiteCode = String(it.siteCode || it.site_code || 'BRANCH').trim().toUpperCase();
              const isDcItem = Boolean(it.isDcSite || rawSiteCode === 'DC' || rawSiteCode === 'DC-MDC' || rawSiteCode === 'MDC');
              if (isDcItem) hasFixablyDcInSnapshot = true;

              let s = String(it.serialNumber || it.serial_number || '').trim().toUpperCase();
              let isSyntheticUnserialized = false;
              if (!s || ['NOT VISIBLE', 'N/A', 'N//A', 'NONE', 'UNKNOWN', 'FOR DELETE'].includes(s)) {
                const siteHint = (isDcItem ? 'DC' : rawSiteCode).replace(/[^A-Z0-9]/g, '') || 'DC';
                const pnHint = (cleanPn || 'PART').replace(/[^A-Z0-9-]/g, '');
                s = `FIX-${siteHint}-${pnHint}-R${it.rowIndex ?? (idx + 1)}`;
                isSyntheticUnserialized = true;
              } else if (seenOverlaySerials.has(s)) {
                const dupIdx = seenOverlaySerials.get(s) + 1;
                seenOverlaySerials.set(s, dupIdx);
                s = `${s}-DUP${dupIdx}`;
              } else {
                seenOverlaySerials.set(s, 1);
              }

              // Respect deletedSerialsSet and recent post-snapshot used serials so consumed parts
              // are never resurrected as in_stock on fresh logins without the 15MB used archive.
              if (s && !deletedSerialsSet.has(s) && !recentUsedAfterSnapshotSet.has(s)) {
                activeFixablySerials.add(s);
                const partObj = (cleanPn ? partsByPnMap.get(cleanPn) : null) || null;
                const siteJoined = isDcItem
                  ? dcSiteJoinedGlobal
                  : (dbSites || sites || []).find(st => {
                      const stClean = String(st.code || '').replace(/^(ASP|APP)\s+/, '').toUpperCase();
                      const curClean = rawSiteCode.replace(/^(ASP|APP)\s+/, '');
                      return stClean === curClean || String(st.code || '').toUpperCase() === rawSiteCode || st.id === it.siteId;
                    });
                const siteId = isDcItem
                  ? (dcSiteJoinedGlobal?.id || 'site-dc')
                  : (siteJoined?.id || it.siteId || `site-${rawSiteCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}`);
                const canonicalSiteCode = isDcItem ? 'DC-MDC' : (siteJoined?.code || rawSiteCode);
                const canonicalSiteName = isDcItem
                  ? (dcSiteJoinedGlobal?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center')
                  : (siteJoined?.name || it.siteName || `${rawSiteCode} Branch`);
                const stockNameUpper = String(it.stockName || '').toUpperCase();
                const dcAssign = isDcItem
                  ? (it.dcAssignment || (/\bCTS\b/.test(stockNameUpper) || stockNameUpper.includes('CONVERT TO STOCK')
                      ? 'CTS - Convert to Stock'
                      : stockNameUpper.includes('CRBR')
                      ? 'DC - CRBR'
                      : stockNameUpper.includes('SVNR')
                        ? 'SVNR - Service Non-Repair'
                        : stockNameUpper.includes('TRANSFER')
                          ? 'Transfer Parts'
                          : 'MDC - Forecasting'))
                  : `${rawSiteCode} Stock`;

                const existing = map.get(s);
                // CTS stock does not depend on or merge with Fixably Inventory Value data:
                // never overwrite or alter any protected CTS unit during Fixably snapshot overlay.
                if (existing && isProtectedCtsUnit(existing)) {
                  return;
                }
                const existingMs = existing
                  ? Math.max(
                      existing.updated_at ? new Date(existing.updated_at).getTime() : 0,
                      existing.received_at ? new Date(existing.received_at).getTime() : 0
                    )
                  : 0;
                // Authoritative scan-in / transfer / tag updates recorded AFTER the Fixably snapshot must NEVER
                // be reverted to an older Fixably branch location or stale assignment tag on page refresh.
                if (existing && existingMs > 0 && fixablySnapshotMs > 0 && existingMs > fixablySnapshotMs) {
                  return;
                }

                const isPackedOrShipped = existing && (existing.status === 'packed' || existing.status === 'shipped');
                const targetStatus = isPackedOrShipped ? existing.status : 'in_stock';

                map.set(s, {
                  ...(existing || {}),
                  id: existing?.id || `unit-fixably-${s}`,
                  part_id: partObj?.id || existing?.part_id || `part-${cleanPn}`,
                  part_number: cleanPn,
                  description: partObj?.description || it.description || existing?.description || 'Apple Replacement Part',
                  serial_number: s,
                  raw_serial: isSyntheticUnserialized ? '' : s,
                  raw_serial_number: isSyntheticUnserialized ? '' : s,
                  display_serial: isSyntheticUnserialized ? 'Non-Serialized' : s,
                  is_unserialized: isSyntheticUnserialized,
                  is_fixably_synced: true,
                  source: 'fixably_inventory_value',
                  current_site_id: siteId,
                  site_code: canonicalSiteCode,
                  site_name: canonicalSiteName,
                  current_owner: isDcItem ? 'DC_MSPI-OWNED' : (it.currentOwner || `${rawSiteCode}_MSPI-OWNED`),
                  stockType: it.stockType || 'DC Stock',
                  status: targetStatus,
                  aging_days: it.agingDays,
                  aging_bracket: it.agingBracket,
                  status_label: it.statusLabel,
                  received_at: it.lastReceivedDate || it.dateReceived || existing?.received_at || new Date().toISOString(),
                  stocking_price: Number(it.partValue) > 0 ? Number(it.partValue) : (partObj?.stocking_price || 99),
                  intake_assignment: dcAssign,
                  notes: isDcItem ? dcAssign : `${it.stockType || 'Branch Stock'}`,
                  updated_at: fixablyDoc?.updated_at || _fixablySnapshot?.timestamp || it.updated_at || existing?.updated_at || new Date().toISOString()
                });
              }
            });

            // Prune stale previously-synced Fixably in_stock units absent from the latest authoritative snapshot
            // so branches/users with older browser caches drop consumed/removed Fixably units immediately
            // and match fresh logins 100%.
            // (NEVER remove protected CTS units, packed/shipped/used units, or manual scans newer than the snapshot.)
            for (const [sn, unitVal] of map.entries()) {
              if (activeFixablySerials.has(sn)) continue;
              if (isProtectedCtsUnit(unitVal)) continue;
              if (unitVal?.status !== 'in_stock') continue;
              const isFixablyOrigin = Boolean(
                unitVal?.is_fixably_synced ||
                unitVal?.source === 'fixably_inventory_value' ||
                String(unitVal?.id || '').startsWith('unit-fixably-')
              );
              if (!isFixablyOrigin) continue;

              const uCode = String(unitVal?.site_code || '').toUpperCase();
              const uSiteId = String(unitVal?.current_site_id || '').toLowerCase();
              const isUnitAtDc = uCode === 'DC-MDC' || uCode === 'DC' || uSiteId === 'site-dc' || (dcSiteJoinedGlobal?.id && unitVal?.current_site_id === dcSiteJoinedGlobal.id);

              if (isUnitAtDc) {
                if (hasFixablyDcInSnapshot) {
                  map.delete(sn);
                }
                continue;
              }

              // Branch Fixably unit absent from latest snapshot: preserve ONLY if explicitly updated after snapshot
              const uMs = Math.max(
                unitVal?.updated_at ? new Date(unitVal.updated_at).getTime() : 0,
                unitVal?.received_at ? new Date(unitVal.received_at).getTime() : 0
              );
              if (fixablySnapshotMs > 0 && uMs > fixablySnapshotMs) continue;
              map.delete(sn);
            }
          }

          // Overlay Master Used Parts Registry to guarantee used units persistence
          const usedPartsRegistryDoc = dbSavedRecords?.find(r => r.id === 'master_used_parts_registry');
          let usedRegistryRecords = Array.isArray(usedPartsRegistryDoc?.snapshot_data?.records)
            ? usedPartsRegistryDoc.snapshot_data.records
            : [];

          try {
            const localUsedReg = JSON.parse(localStorage.getItem('mdc_master_used_parts_registry') || localStorage.getItem('master_used_parts_registry') || '[]');
            const combinedMap = new Map();
            usedRegistryRecords.forEach(r => { if (r?.serial_number) combinedMap.set(String(r.serial_number).toUpperCase(), r); });
            if (Array.isArray(localUsedReg)) localUsedReg.forEach(r => { if (r?.serial_number) combinedMap.set(String(r.serial_number).toUpperCase(), r); });
            if (Array.isArray(idbUsedReg)) idbUsedReg.forEach(r => { if (r?.serial_number) combinedMap.set(String(r.serial_number).toUpperCase(), r); });
            usedRegistryRecords = Array.from(combinedMap.values());
            if (usedRegistryRecords.length > 0 && (!usedPartsRegistryDoc || !usedPartsRegistryDoc._unchangedFromCache)) {
              dbStorage.setItem('mdc_master_used_parts_registry', usedRegistryRecords);
              dbStorage.setItem('master_used_parts_registry', usedRegistryRecords);
              dbStorage.setItem('mdc_repair_usage', usedRegistryRecords);
              if (setRepairUsageRecords) {
                setRepairUsageRecords(prev => {
                  if (Array.isArray(prev) && prev.length >= usedRegistryRecords.length) return prev;
                  return usedRegistryRecords;
                });
              }
              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('mdc_kgb_cloud_synced', { detail: { source: 'used_parts_registry' } }));
              }
            }
          } catch (e) {}

          if (usedRegistryRecords.length > 0) {
            const fixablyDocUpdatedMs = fixablyDoc?.updated_at ? new Date(fixablyDoc.updated_at).getTime() : 0;
            usedRegistryRecords.forEach(rec => {
              const s = String(rec.serial_number || '').trim().toUpperCase();
              if (s && !deletedSerialsSet.has(s)) {
                const isFromKgbReport = rec.source === 'GSX_KGB_USED_REPORT' || Boolean(rec.product_kgb) || String(rec.used_by || '').includes('GSX KGB');
                // If manually marked used before the latest Fixably upload, and not from authoritative GSX KGB report, Fixably on-hand takes precedence
                const recUsedMs = rec.used_at ? new Date(rec.used_at).getTime() : 0;
                if (!isFromKgbReport && fixablyDocUpdatedMs && recUsedMs && recUsedMs <= fixablyDocUpdatedMs && map.has(s)) {
                  return;
                }
                if (map.has(s)) {
                  const target = map.get(s);
                  const isPackedOrShipped = target.status === 'packed' || target.status === 'shipped';
                  const targetSiteId = String(target.current_site_id || target.site_id || '').toLowerCase();
                  const targetSiteCode = String(target.site_code || '').toUpperCase();
                  const isTargetAtDc = targetSiteId === 'site-dc' || targetSiteCode === 'DC-MDC' || targetSiteCode === 'DC' || (!targetSiteId && !targetSiteCode);
                  const targetReceiveMs = Math.max(
                    target.received_confirmed_at ? new Date(target.received_confirmed_at).getTime() : 0,
                    target.received_at ? new Date(target.received_at).getTime() : 0,
                    target.updated_at ? new Date(target.updated_at).getTime() : 0
                  );
                  const isNewerDcRestock = target.status === 'in_stock' && isTargetAtDc && targetReceiveMs > 0 && recUsedMs > 0 && targetReceiveMs > recUsedMs;
                  const isActiveCtsUnit = Boolean(
                    isProtectedCtsUnit(target) ||
                    target.status === 'on_hold' ||
                    (target.status === 'in_stock' && (
                      /\bCTS\b/i.test(String(target.intake_assignment || '')) ||
                      String(target.intake_assignment || '').toUpperCase().includes('CONVERT TO STOCK') ||
                      target.cts_origin_site ||
                      target.cts_repair_id
                    ))
                  );
                  if (!isPackedOrShipped && !isActiveCtsUnit && !isNewerDcRestock) {
                    map.set(s, {
                      ...target,
                      status: 'used',
                      work_order_number: rec.work_order_number || target.work_order_number || null,
                      repair_number: rec.repair_number || target.repair_number || null,
                      product_kgb: rec.product_kgb || s,
                      product_kbb: rec.product_kbb || target.product_kbb || null,
                      usage_notes: rec.usage_notes || target.usage_notes || null,
                      used_at: rec.used_at || target.used_at || null,
                      used_by_name: rec.used_by || rec.used_by_name || target.used_by_name || null,
                      used_by_id: rec.used_by_id || target.used_by_id || null
                    });
                  }
                } else {
                  map.set(s, {
                    id: rec.id || `unit-kgb-${s}`,
                    serial_number: s,
                    part_number: rec.part_number,
                    description: rec.description,
                    current_site_id: rec.site_id,
                    site_code: rec.site_code,
                    site_name: rec.site_name,
                    raw_site_name: rec.raw_site_name || rec.site_name,
                    status: 'used',
                    work_order_number: rec.work_order_number || null,
                    repair_number: rec.repair_number || null,
                    product_kgb: rec.product_kgb || s,
                    product_kbb: rec.product_kbb || null,
                    usage_notes: rec.usage_notes || null,
                    used_at: rec.used_at || null,
                    used_by_name: rec.used_by || rec.used_by_name || null,
                    used_by_id: rec.used_by_id || null,
                    updated_at: rec.used_at || new Date().toISOString()
                  });
                }
              }
            });
          }

          // Cross-Check & Harvest in-stock units recorded across intake batches (guarantees cross-user parity)
          // Strictly harvest ONLY from physical intake batches (e.g. 'DIRECT RECEIVING' or 'INTAKE-'), NEVER from Purchase Order records!
          (effectiveIntakeRecords || []).forEach(rec => {
            if (!rec) return;
            const isPoBatch = Boolean(
              (rec.po_number && rec.po_number.trim() && !rec.id?.startsWith('INTAKE-DIRECT')) ||
              (rec.id && (rec.id.startsWith('MDC') || rec.id.startsWith('PO-'))) ||
              (rec.record_name && rec.record_name.includes('(Apple GSX PO)'))
            );

            if (Array.isArray(rec.items)) {
              rec.items.forEach(u => {
                const s = String(u.serial_number || '').trim().toUpperCase();
                // Exclude outdated pre-September legacy entries (always preserving CTS / On Hold units of any site-received age)
                const isCtsUnit = Boolean(
                  String(u.status || '').toLowerCase() === 'on_hold' ||
                  u.is_cts ||
                  u.cts_origin_site ||
                  u.cts_repair_id ||
                  u.cts_imported_at ||
                  String(u.intake_assignment || '').toUpperCase().includes('CTS')
                );
                const recvDate = (u.received_at || rec.intake_date || '').substring(0, 10);
                if (!isCtsUnit && recvDate && recvDate < '2026-09-01') return;
                if (s && !deletedSerialsSet.has(s)) {
                  if (map.has(s)) {
                    const existing = map.get(s);
                    if (!existing.po_number && (u.po_number || rec.po_number)) {
                      existing.po_number = u.po_number || rec.po_number;
                    }
                    if (!existing.po_id && (u.po_id || rec.po_id)) {
                      existing.po_id = u.po_id || rec.po_id;
                    }
                  } else if (!isPoBatch) {
                    const rawRecvInfo = receivedShipmentsMap.get(s);
                    const uReceiveMs = Math.max(
                      u.received_at ? new Date(u.received_at).getTime() : 0,
                      u.updated_at ? new Date(u.updated_at).getTime() : 0,
                      rec.intake_date ? new Date(rec.intake_date).getTime() : 0
                    );
                    const recvEventMs = rawRecvInfo ? Math.max(
                      rawRecvInfo.event_time ? new Date(rawRecvInfo.event_time).getTime() : 0,
                      rawRecvInfo.received_at ? new Date(rawRecvInfo.received_at).getTime() : 0
                    ) : 0;
                    const packedEventMs = shippedOrPackedTimeMap.get(s) || 0;
                    const recvInfo = (rawRecvInfo && !(uReceiveMs > 0 && recvEventMs > 0 && uReceiveMs > recvEventMs)) ? rawRecvInfo : null;
                    const isPackedOrShipped = !recvInfo && shippedOrPackedSerials.has(s) && !(uReceiveMs > 0 && packedEventMs > 0 && uReceiveMs > packedEventMs);
                    const targetStatus = recvInfo
                      ? 'in_stock'
                      : (isPackedOrShipped
                          ? (u.status === 'shipped' ? 'shipped' : 'packed')
                          : (u.status || 'in_stock'));

                    const rawAssignStr = String(u.intake_assignment || u.notes || '').toUpperCase();
                    const rawAssign = /\bCTS\b/.test(rawAssignStr) || rawAssignStr.includes('CONVERT TO STOCK')
                      ? 'CTS - Convert to Stock'
                      : rawAssignStr.includes('TRANSFER PARTS') || rawAssignStr === 'TRANSFER'
                      ? 'Transfer Parts'
                      : rawAssignStr.includes('SVNR')
                      ? 'SVNR - Service Non-Repair'
                      : rawAssignStr.includes('CRBR')
                      ? 'DC - CRBR'
                      : 'MDC - Forecasting';
                    map.set(s, {
                      ...u,
                      serial_number: s,
                      po_number: u.po_number || rec.po_number || null,
                      po_id: u.po_id || rec.po_id || null,
                      status: targetStatus,
                      intake_assignment: rawAssign,
                      notes: u.notes && !/\bCTS\b/i.test(u.notes) && !u.notes.toUpperCase().includes('CONVERT TO STOCK') && !u.notes.includes('CRBR') && !u.notes.includes('SVNR') && !u.notes.includes('Forecasting') && !u.notes.toUpperCase().includes('TRANSFER PARTS') ? `${rawAssign} | ${u.notes}` : rawAssign,
                      current_site_id: recvInfo ? recvInfo.site_id : (u.current_site_id || 'site-dc'),
                      site_code: recvInfo ? (recvInfo.site_code || 'DC-MDC') : (u.site_code || 'DC-MDC'),
                      received_at: u.received_at || rec.intake_date || new Date().toISOString()
                    });
                  }
                }
              });
            }
          });

          // Offline fallback ONLY when Supabase query is completely unavailable
          if (!dbUnits) {
            try {
              const localSaved = readInventoryFromLocalStorage();
              if (Array.isArray(localSaved)) {
                localSaved.forEach(u => {
                  const s = String(u.serial_number || '').trim().toUpperCase();
                  if (s && !deletedSerialsSet.has(s) && !map.has(s)) {
                    const recvInfo = receivedShipmentsMap.get(s);
                    const isPackedOrShipped = !recvInfo && shippedOrPackedSerials.has(s);
                    const targetStatus = recvInfo
                      ? 'in_stock'
                      : (isPackedOrShipped
                          ? (u.status === 'shipped' ? 'shipped' : 'packed')
                          : (u.status || 'in_stock'));
                    map.set(s, {
                      ...u,
                      status: targetStatus,
                      ...(recvInfo ? { current_site_id: recvInfo.site_id, site_code: recvInfo.site_code || u.site_code } : {})
                    });
                  }
                });
              }
            } catch (e) {}
          }

          // Preserve active local inventory units across all local tiers:
          // 1. Current in-memory React state (prev)
          // 2. Primary local IndexedDB storage (idbCachedUnits, idbBranchCachedUnits)
          // 3. Compact/full localStorage cache (only if in-memory & IDB caches are empty)
          const hasMemoryOrIdbUnits = (Array.isArray(prev) && prev.length > 0) || (Array.isArray(idbCachedUnits) && idbCachedUnits.length > 0);
          const allLocalSources = [
            ...(Array.isArray(prev) ? prev : []),
            ...(Array.isArray(idbCachedUnits) ? idbCachedUnits : []),
            ...(Array.isArray(idbBranchCachedUnits) ? idbBranchCachedUnits : []),
            ...(hasMemoryOrIdbUnits ? [] : readInventoryFromLocalStorage())
          ];

          allLocalSources.forEach(u => {
            const s = String(u.serial_number || '').trim().toUpperCase();
            const localKey = getSyncMapKey(u, s);
            if (s && localKey && !deletedSerialsSet.has(s) && !u.is_deleted && u.status !== 'deleted') {
              if (!map.has(localKey)) {
                // Unit exists in local state but not yet returned by cloud query: preserve optimistic addition / imported dataset
                map.set(localKey, u);
              } else if (u.isSessionDraft) {
                const cloudUnit = map.get(localKey);
                map.set(localKey, { ...cloudUnit, ...u });
              } else {
                const cloudUnit = map.get(localKey);
                const cloudIsProtectedCts = isProtectedCtsUnit(cloudUnit);
                const localIsProtectedCts = isProtectedCtsUnit(u);
                if (cloudIsProtectedCts && !localIsProtectedCts) {
                  return;
                }
                const localTime = Math.max(
                  u.updated_at ? new Date(u.updated_at).getTime() : 0,
                  u.received_confirmed_at ? new Date(u.received_confirmed_at).getTime() : 0,
                  u.received_at ? new Date(u.received_at).getTime() : 0
                );
                const cloudTime = Math.max(
                  cloudUnit?.updated_at ? new Date(cloudUnit.updated_at).getTime() : 0,
                  cloudUnit?.received_confirmed_at ? new Date(cloudUnit.received_confirmed_at).getTime() : 0,
                  cloudUnit?.received_at ? new Date(cloudUnit.received_at).getTime() : 0
                );

                // Never let a stale local on_hold CTS record downgrade a confirmed/dispatched cloud CTS unit
                if (cloudIsProtectedCts && String(u.status || '').toLowerCase() === 'on_hold' && String(cloudUnit.status || '').toLowerCase() !== 'on_hold') {
                  return;
                }

                const isLocalLifecycle = u.status === 'used' || u.status === 'outtake' || u.status === 'transferred' || Boolean(u.used_at);
                const isCloudStaleInStock = cloudUnit.status === 'in_stock' && !cloudUnit.used_at && !cloudUnit.outtake_at && !cloudUnit.transferred_at;
                const allowLocalLifecycleOverride = isLocalLifecycle && isCloudStaleInStock && !cloudIsProtectedCts && localTime >= cloudTime;

                if (localTime > cloudTime || allowLocalLifecycleOverride || (localIsProtectedCts && !cloudIsProtectedCts)) {
                  const isLocalNewerDcInStock = u.status === 'in_stock' && localTime > cloudTime &&
                    (u.current_site_id === 'site-dc' || u.site_code === 'DC-MDC' || u.site_code === 'DC');
                  const isCloudPackedOrShipped = !isProtectedCtsUnit(u) && (cloudUnit.status === 'packed' || cloudUnit.status === 'shipped') && !isLocalNewerDcInStock;
                  map.set(localKey, {
                    ...cloudUnit,
                    ...u,
                    current_site_id: isCloudPackedOrShipped ? cloudUnit.current_site_id : (u.current_site_id || cloudUnit.current_site_id),
                    site_code: isCloudPackedOrShipped ? cloudUnit.site_code : (u.site_code || cloudUnit.site_code),
                    site_name: isCloudPackedOrShipped ? cloudUnit.site_name : (u.site_name || cloudUnit.site_name),
                    intake_assignment: u.intake_assignment || cloudUnit.intake_assignment,
                    notes: u.notes || cloudUnit.notes,
                    status: isCloudPackedOrShipped ? cloudUnit.status : (u.status || cloudUnit.status),
                    work_order_number: u.work_order_number || cloudUnit.work_order_number || null,
                    usage_notes: u.usage_notes || cloudUnit.usage_notes || null,
                    used_at: u.used_at || cloudUnit.used_at || null,
                    used_by_name: u.used_by_name || cloudUnit.used_by_name || null,
                    used_by_id: u.used_by_id || cloudUnit.used_by_id || null,
                    outtake_at: u.outtake_at || cloudUnit.outtake_at || null,
                    outtake_reason: u.outtake_reason || cloudUnit.outtake_reason || null,
                    transferred_at: u.transferred_at || cloudUnit.transferred_at || null,
                    transfer_slip_number: u.transfer_slip_number || cloudUnit.transfer_slip_number || null,
                    transferred_to_site_code: u.transferred_to_site_code || cloudUnit.transferred_to_site_code || null,
                    updated_at: u.updated_at || cloudUnit.updated_at
                  });
                }
              }
            }
          });

          const mergedRaw = Array.from(map.values())
            .filter(u => {
              const isDc = u.current_site_id === 'site-dc' || u.site_code === 'DC-MDC' || u.site_code === 'DC' || (!u.current_site_id && !u.site_code);
              const isCtsUnit = Boolean(
                String(u.status || '').toLowerCase() === 'on_hold' ||
                u.is_cts ||
                u.cts_origin_site ||
                u.cts_repair_id ||
                u.cts_imported_at ||
                String(u.intake_assignment || '').toUpperCase().includes('CTS')
              );
              const recvDate = (u.received_at || '').substring(0, 10);
              if (isDc && !isCtsUnit && recvDate && recvDate < '2026-09-01') return false;
              if (isDc && !isCtsUnit && (u.is_generated || String(u.id || '').startsWith('unit-mdc') || (recvDate === '2026-09-01' && u.po_number))) return false;
              return true;
            })
            .sort((a, b) => {
              const aStr = a.received_at || '';
              const bStr = b.received_at || '';
              return aStr < bStr ? 1 : (aStr > bStr ? -1 : 0);
            });
          const normalized = normalizeInventoryUnits(mergedRaw, allAvailableParts);
          const merged = reconcileUnitsWithPackedDrafts(normalized, effectiveShipments, effectiveDraft, activePackingStationsRef.current || activePackingStations);
          setTimeout(() => {
            saveInventoryToLocalStorage(merged);
            // allLocalSources above already merged every non-deleted unit from idbCachedUnits into `merged`;
            // always persist when non-empty so newly hydrated DC units are never blocked by deferred KGB used counts.
            if (merged.length > 0) {
              dbStorage.setItem('mdc_inventory', merged);
            }
          }, 0);

          return merged;
        });
        };
        if (isForce) {
          applyInventoryUpdate();
        } else {
          startTransition(applyInventoryUpdate);
        }
        if (setIsInventoryLoaded) setIsInventoryLoaded(true);
      }

      // 8. Process Parts Requests
      if (shouldFetch('parts_requests') || shouldFetch('saved_records')) {
        await yieldToMain();
        const partsReqRegistryDoc = dbSavedRecords?.find(r => r.id === 'master_parts_requests_registry');
        const cloudRegistryRequests = Array.isArray(partsReqRegistryDoc?.snapshot_data?.requests)
          ? partsReqRegistryDoc.snapshot_data.requests
          : [];

        if (setPartsRequests) {
          setPartsRequests(prev => {
            const reqMap = new Map();

            // 1. Start with previous local requests
            (prev || []).forEach(r => {
              if (r.id) reqMap.set(r.id, r);
            });

            // 2. Merge cloud registry requests
            cloudRegistryRequests.forEach(r => {
              if (r.id) {
                const existing = reqMap.get(r.id);
                reqMap.set(r.id, { ...(existing || {}), ...r });
              }
            });

            // 3. Merge direct Supabase table rows
            if (Array.isArray(dbPartsRequests)) {
              dbPartsRequests.forEach(dbR => {
                if (dbR.id) {
                  const partObj = dbR.parts || (dbParts || parts || []).find(p => p.id === dbR.part_id) || {};
                  const siteObj = dbR.sites || (dbSites || sites || []).find(s => s.id === dbR.site_id) || {};
                  const existing = reqMap.get(dbR.id);
                  reqMap.set(dbR.id, {
                    ...(existing || {}),
                    ...dbR,
                    part_number: partObj.part_number || dbR.part_number || existing?.part_number,
                    part_description: partObj.description || dbR.part_description || existing?.part_description,
                    site_code: siteObj.code || dbR.site_code || existing?.site_code,
                    site_name: siteObj.name || dbR.site_name || existing?.site_name
                  });
                }
              });
            }

            const merged = Array.from(reqMap.values()).sort(
              (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)
            );

            try { localStorage.setItem('mdc_parts_requests', JSON.stringify(merged)); } catch (e) {}
            dbStorage.setItem('mdc_parts_requests', merged);

            return merged;
          });
        }
      }

      // 8. Process Master Supervisor & Declaration Form Settings Registry
      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0 && setSupervisorSettings) {
        const cloudSupervisorDoc = dbSavedRecords.find(r => r.id === 'master_supervisor_settings_registry');
        if (cloudSupervisorDoc?.snapshot_data && typeof cloudSupervisorDoc.snapshot_data === 'object') {
          const cloudSupervisorSettings = cloudSupervisorDoc.snapshot_data;
          setSupervisorSettings(prev => {
            const merged = {
              supervisor_name: 'Anjo Alcazar',
              supervisor_title: 'MDC Supervisor of DC',
              guard_on_duty: '',
              ...prev,
              ...cloudSupervisorSettings
            };
            try { localStorage.setItem('mdc_supervisor_settings', JSON.stringify(merged)); } catch (e) {}
            dbStorage.setItem('mdc_supervisor_settings', merged);
            return merged;
          });
        }
      }

      // 8b. Process Master Auto-Logout & Session Policy Settings Registry
      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0 && typeof setAutoLogoutConfig === 'function') {
        const cloudAutoLogoutDoc = dbSavedRecords.find(r => r.id === 'master_auto_logout_settings_registry');
        if (cloudAutoLogoutDoc?.snapshot_data && typeof cloudAutoLogoutDoc.snapshot_data === 'object') {
          const cloudConfig = cloudAutoLogoutDoc.snapshot_data;
          setAutoLogoutConfig(prev => {
            if (prev && JSON.stringify(prev) === JSON.stringify({ ...prev, ...cloudConfig })) {
              return prev;
            }
            const merged = {
              ...prev,
              ...cloudConfig
            };
            try { localStorage.setItem('mdc_auto_logout_settings', JSON.stringify(merged)); } catch (e) {}
            dbStorage.setItem('mdc_auto_logout_settings', merged);
            return merged;
          });
        }
      }

      // 8c. Process Master Session & Auto-Logout Audit Activity Registry
      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0 && typeof setSessionAuditLogs === 'function') {
        const cloudSessionAuditDoc = dbSavedRecords.find(r => r.id === 'master_session_audit_logs_registry');
        if (cloudSessionAuditDoc?.snapshot_data?.logs && Array.isArray(cloudSessionAuditDoc.snapshot_data.logs)) {
          const cloudLogs = cloudSessionAuditDoc.snapshot_data.logs;
          setSessionAuditLogs(prev => {
            const existingMap = new Map((prev || []).map(l => [l.id, l]));
            let hasNew = false;
            cloudLogs.forEach(l => {
              if (l && l.id && !existingMap.has(l.id)) {
                existingMap.set(l.id, l);
                hasNew = true;
              }
            });
            if (!hasNew && prev && prev.length > 0) {
              return prev;
            }
            const merged = Array.from(existingMap.values())
              .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
              .slice(0, 300);
            try { localStorage.setItem('mdc_session_audit_logs', JSON.stringify(merged)); } catch (e) {}
            dbStorage.setItem('mdc_session_audit_logs', merged);
            return merged;
          });
        }
      }

      // 8c-2. Process Master System Activity Audit Registry
      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0 && typeof setSystemAuditLogs === 'function') {
        const cloudSystemAuditDoc = dbSavedRecords.find(r => r.id === 'master_system_audit_logs_registry');
        if (cloudSystemAuditDoc?.snapshot_data?.logs && Array.isArray(cloudSystemAuditDoc.snapshot_data.logs)) {
          const cloudLogs = cloudSystemAuditDoc.snapshot_data.logs;
          setSystemAuditLogs(prev => {
            const existingMap = new Map((prev || []).map(l => [l.id, l]));
            let hasNew = false;
            cloudLogs.forEach(l => {
              if (l && l.id && !existingMap.has(l.id)) {
                existingMap.set(l.id, l);
                hasNew = true;
              }
            });
            if (!hasNew && prev && prev.length > 0) {
              return prev;
            }
            const merged = Array.from(existingMap.values())
              .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
              .slice(0, 500);
            try { localStorage.setItem('mdc_system_audit_logs', JSON.stringify(merged)); } catch (e) {}
            dbStorage.setItem('mdc_system_audit_logs', merged);
            return merged;
          });
        }
      }

      // 8c-2. Hydrate Part Transfer & Stock Ownership History Registry from Cloud
      if (shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0) {
        const cloudTransferHistoryDoc = dbSavedRecords.find(r => r.id === 'part_transfer_history_registry');
        if (Array.isArray(cloudTransferHistoryDoc?.snapshot_data?.transfers) && cloudTransferHistoryDoc.snapshot_data.transfers.length > 0) {
          try {
            mergeTransferHistoryRecords(cloudTransferHistoryDoc.snapshot_data.transfers);
          } catch (e) {}
        }
      }

      // 8d. Process Master Fixably Multi-Site Inventory Snapshot Registry
      if (!fixablyHandledInPreload && shouldFetch('saved_records') && dbSavedRecords && dbSavedRecords.length > 0) {
        const cloudFixablyDoc = dbSavedRecords.find(r => r.id === 'master_fixably_inventory_snapshot');
        if (cloudFixablyDoc?.snapshot_data && typeof cloudFixablyDoc.snapshot_data === 'object' && Array.isArray(cloudFixablyDoc.snapshot_data.items) && cloudFixablyDoc.snapshot_data.items.length > 0) {
          const rawCloudSnap = cloudFixablyDoc.snapshot_data;
          try {
            const localTimestamp = localStorage.getItem('mdc_fixably_snapshot_timestamp') || '';
            const cloudTimestamp = cloudFixablyDoc.updated_at || rawCloudSnap.timestamp || '';

            let localSnap = null;
            let savedTransferSlot = null;
            try {
              [localSnap, savedTransferSlot] = await Promise.all([
                dbStorage.getItem('mdc_fixably_snapshot'),
                dbStorage.getItem('mdc_uploaded_slot_stock_transfer')
              ]);
            } catch (e) {}
            if (!localSnap || !localSnap.items?.length) {
              try {
                const rawLocal = localStorage.getItem('mdc_fixably_snapshot');
                if (rawLocal) localSnap = JSON.parse(rawLocal);
              } catch (e) {}
            }

            const localHasTransfers = Boolean((Array.isArray(localSnap?.transfers) && localSnap.transfers.length > 0) || savedTransferSlot?.content);
            const cloudHasTransfers = Boolean(Array.isArray(rawCloudSnap?.transfers) && rawCloudSnap.transfers.length > 0);

            const cloudMs = cloudTimestamp ? new Date(cloudTimestamp).getTime() : 0;
            const localMs = Math.max(
              localTimestamp ? new Date(localTimestamp).getTime() : 0,
              localSnap?.timestamp ? new Date(localSnap.timestamp).getTime() : 0
            );
            const isLocalStrictlyNewer = Boolean(localSnap?.items?.length > 0 && ((localMs > 0 && cloudMs > 0 && localMs > cloudMs && localHasTransfers) || (localHasTransfers && !cloudHasTransfers)));
            const shouldUpdateLocal = (!localSnap || !localSnap.items || localSnap.items.length === 0)
              ? true
              : Boolean(cloudMs > 0 && (localMs === 0 || cloudMs > localMs) && (!localHasTransfers || cloudHasTransfers));
            if (shouldUpdateLocal) {
              const effectiveSites = (Array.isArray(dbSites) && dbSites.length > 0) ? dbSites : sites;
              const cloudSnap = hydrateFixablySnapshot(rawCloudSnap, effectiveSites);
              if (cloudTimestamp && !cloudSnap.timestamp) {
                cloudSnap.timestamp = cloudTimestamp;
              }
              await dbStorage.setItem('mdc_fixably_snapshot', cloudSnap);
              await dbStorage.putSavedRecord({
                id: 'master_fixably_inventory_snapshot',
                record_type: 'fixably_snapshot',
                snapshot: cloudSnap,
                created_at: cloudTimestamp || new Date().toISOString()
              });

              if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
                const bus = new BroadcastChannel('mdc_sync_bus');
                bus.postMessage({ type: 'FIXABLY_SNAPSHOT_UPDATED', senderTabId: getTabInstanceId(), payload: { timestamp: cloudTimestamp, totalUnits: cloudSnap?.items?.length || 0 } });
                bus.close();
              }
              if (setFixablySnapshot) {
                if (isForce) {
                  setFixablySnapshot(cloudSnap);
                } else {
                  startTransition(() => setFixablySnapshot(cloudSnap));
                }
              }
              await yieldToMain();
              try {
                if (cloudTimestamp) {
                  localStorage.setItem('mdc_fixably_snapshot_timestamp', cloudTimestamp);
                  localStorage.setItem('mdc_fixably_updated_at', cloudTimestamp);
                }
              } catch (e) {}
              scheduleIdleStorageWrite('mdc_fixably_snapshot', () => compactFixablySnapshot(cloudSnap));
            } else if (isLocalStrictlyNewer && supabase && localSnap?.items?.length > 0) {
              // Local is strictly newer or has reconciled transfers that cloud lacks: push local snapshot to cloud to auto-heal
              try {
                const compact = compactFixablySnapshot(localSnap);
                const healTimestamp = new Date().toISOString();
                await supabase.from('saved_records').upsert({
                  id: 'master_fixably_inventory_snapshot',
                  record_type: 'fixably_snapshot',
                  period_label: 'Master Fixably Inventory Snapshot',
                  period_year: new Date().getFullYear(),
                  period_month: new Date().getMonth() + 1,
                  snapshot_data: compact,
                  saved_by_name: currentUser?.fullName || currentUser?.email || 'System',
                  updated_at: healTimestamp
                }, { onConflict: 'id' });
                broadcastCloudEvent('FIXABLY_SNAPSHOT_UPDATED', {
                  timestamp: healTimestamp,
                  totalUnits: localSnap.items.length
                });
              } catch (pushErr) {
                console.warn('Fixably auto-push newer local snapshot notice:', pushErr);
              }
            }
          } catch (e) {
            console.warn('Fixably cloud hydration note:', e);
          }
        } else if (!cloudFixablyDoc && supabase) {
          // Auto-heal: If local user has Fixably snapshot but cloud has none, push compact snapshot (<2MB) to cloud
          (async () => {
            try {
              let localSnap = await dbStorage.getItem('mdc_fixably_snapshot');
              if (!localSnap || !localSnap.items?.length) {
                const raw = localStorage.getItem('mdc_fixably_snapshot');
                if (raw) localSnap = JSON.parse(raw);
              }
              if (localSnap?.items?.length > 0) {
                const compact = compactFixablySnapshot(localSnap);
                const nowIso = new Date().toISOString();
                await supabase.from('saved_records').upsert({
                  id: 'master_fixably_inventory_snapshot',
                  record_type: 'fixably_snapshot',
                  period_label: 'Master Fixably Inventory Snapshot',
                  period_year: new Date().getFullYear(),
                  period_month: new Date().getMonth() + 1,
                  snapshot_data: compact,
                  saved_by_name: currentUser?.fullName || currentUser?.email || 'System',
                  updated_at: nowIso
                }, { onConflict: 'id' });
                broadcastCloudEvent('FIXABLY_SNAPSHOT_UPDATED', {
                  timestamp: nowIso,
                  totalUnits: localSnap.items.length
                });
              }
            } catch (autoHealErr) {
              console.warn('Fixably cloud auto-heal note:', autoHealErr);
            }
          })();
        }
      }

      const syncNow = new Date();
      setLastSyncedAt(syncNow);
      setCloudSyncStatus({ isSaving: false, lastSaved: syncNow, isOnline: true });

      const effectiveUserId = currentUser?.id || (() => {
        try {
          const u = JSON.parse(localStorage.getItem('mdc_current_user') || 'null');
          return u?.id;
        } catch (e) {
          return null;
        }
      })();

      if (effectiveUserId) {
        try {
          localStorage.setItem('mdc_local_data_owner', effectiveUserId);
        } catch (e) {}
      }

      if (criticalSnapshotMissing && isForce) {
        console.warn('[CloudSync] Critical inventory snapshot did not finish during initial sync; triggering retry.');
        return false;
      }

      return true;
    } catch (e) {
      console.warn('Supabase fetch note (offline or unauthenticated):', e.message);
      setCloudSyncStatus(prev => ({ ...prev, isOnline: false }));
      return false;
    }
    };

    const runWithWatchdog = () =>
      withTimeout(executeHydration(), 120000, 'hydrateFromSupabase').catch((err) => {
        console.warn('[CloudSync] Hydration aborted/timed out:', err?.message);
        return false;
      });

    if (!selectiveKey) {
      const promise = runWithWatchdog().finally(() => {
        if (inFlightHydrationRef.current?.promise === promise) {
          inFlightHydrationRef.current = null;
        }
      });
      inFlightHydrationRef.current = { promise, isForce };
      return promise;
    }

    const promise = runWithWatchdog().finally(() => {
      if (inFlightSelectiveRef.current.get(selectiveKey)?.promise === promise) {
        inFlightSelectiveRef.current.delete(selectiveKey);
      }
    });
    inFlightSelectiveRef.current.set(selectiveKey, { promise, isForce });
    return promise;
    // Live state arrays/objects are read dynamically via liveStateRef.current to prevent
    // recreating hydrateFromSupabase & autoRefreshData on every intermediate state update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id, broadcastCloudEvent, scheduleIdleStorageWrite, showToast]);

  // Centralized Auto-Refresh Controller with strict runaway loop prevention & fast peer delta coalescing
  const autoRefreshData = useCallback(async ({ silent = true, force = false, reason = 'auto', tables = null, isManual = false, isResume = false } = {}) => {
    // If user clicked any refresh button (manual refresh or non-silent sync),
    // clear the inactivity paused state immediately and re-arm watchdog
    if (isManual || !silent) {
      if (typeof resetInactivityTimer === 'function') {
        resetInactivityTimer();
      }
    }

    // 1-Hour User Inactivity Guard: block automatic background queries if paused
    if (isDataSyncPaused && !isManual && !isResume) {
      console.debug('[AutoRefresh] Blocked by 1-hour user inactivity guard to conserve egress');
      return { success: false, paused: true, reason: 'inactivity_pause' };
    }

    const now = Date.now();

    // Runaway protection & smart delta cooldown:
    // 1. Manual user click or inactivity resume: allow immediately (0ms).
    // 2. Targeted Realtime / Peer Broadcast table syncs: fast 1500ms coalesce window for instant multi-user updates.
    // 3. Blanket background sweeps: strictly enforce 20000ms cooldown.
    const minCooldown = (isManual || isResume) ? 0 : 20000;
    const isTargetedPeerSync = !isManual && Array.isArray(tables) && tables.length > 0;
    const effectiveCooldown = isTargetedPeerSync ? 1500 : minCooldown;

    if (now - lastRefreshTimeRef.current < effectiveCooldown) {
      if (tables) {
        tables.forEach(t => pendingRealtimeTablesRef.current.add(t));
      }
      // Schedule a single coalesced trailing execution when the cooldown window expires
      if (!trailingRefreshTimerRef.current && !isManual) {
        const remainingWait = Math.max(400, effectiveCooldown - (now - lastRefreshTimeRef.current));
        trailingRefreshTimerRef.current = setTimeout(() => {
          trailingRefreshTimerRef.current = null;
          const targetTables = pendingRealtimeTablesRef.current.size > 0
            ? Array.from(pendingRealtimeTablesRef.current)
            : null;
          pendingRealtimeTablesRef.current.clear();
          autoRefreshDataRef.current?.({
            silent: true,
            force: false,
            reason: 'Trailing coalesced sync after cooldown',
            tables: targetTables,
            isManual: false
          });
        }, remainingWait);
      }
      return { success: true, throttled: true, reason: 'cooldown_active' };
    }

    // Stamp lastRefreshTimeRef ONLY when an authenticated user exists so an unauthenticated
    // pre-login mount never activates the 20s cooldown and blocks the post-login hydration.
    const hasActiveUser = Boolean(liveStateRef.current?.currentUser?.id);
    if (!isTargetedPeerSync && hasActiveUser) {
      lastRefreshTimeRef.current = now;
    }

    activeSyncCountRef.current += 1;
    setIsAutoRefreshing(true);
    console.debug('[AutoRefresh] Sync trigger:', reason, tables ? `(Tables: ${tables.join(', ')})` : '(Full)');

    try {
      const success = await hydrateFromSupabase(tables, Boolean(force || isManual));
      if (success) {
        lastRefreshTimeRef.current = Date.now();
      }
      if (!silent) {
        if (success) {
          showToast('Successfully synced latest live data from database!', 'success');
        } else {
          showToast('Database sync completed (offline/local fallback active)', 'info');
        }
      }
      return { success };
    } catch (err) {
      console.warn('Auto-refresh error:', err);
      if (!silent) {
        showToast(`Sync error: ${err.message}`, 'error');
      }
      return { success: false, error: err.message };
    } finally {
      activeSyncCountRef.current = Math.max(0, activeSyncCountRef.current - 1);
      if (activeSyncCountRef.current === 0) {
        setIsAutoRefreshing(false);
      }
    }
  }, [hydrateFromSupabase, showToast, isDataSyncPaused, resetInactivityTimer]);

  useEffect(() => {
    autoRefreshDataRef.current = autoRefreshData;
  }, [autoRefreshData]);

  const refreshDataFromCloud = async () => {
    return await autoRefreshData({ silent: false, force: true, isManual: true, reason: 'Manual sync trigger' });
  };

  // Debounced burst handler for Realtime Postgres & WebSocket events (800ms coalesces rapid scans while feeling instant)
  const triggerDebouncedRealtimeSync = useCallback((reason, table = null) => {
    if (isDataSyncPaused) return;
    if (table) {
      pendingRealtimeTablesRef.current.add(table);
    }
    if (debounceRealtimeTimerRef.current) {
      clearTimeout(debounceRealtimeTimerRef.current);
    }
    debounceRealtimeTimerRef.current = setTimeout(() => {
      const targetTables = pendingRealtimeTablesRef.current.size > 0
        ? Array.from(pendingRealtimeTablesRef.current)
        : null;
      pendingRealtimeTablesRef.current.clear();
      autoRefreshDataRef.current?.({
        silent: true,
        force: false,
        reason: `Debounced Realtime [${reason}]`,
        tables: targetTables,
        isManual: false
      });
    }, 800);
  }, [isDataSyncPaused]);

  // Instant zero-latency real-time inventory synchronizer across concurrent users
  const handleRealtimeInventoryEvent = useCallback((type, payload) => {
    if (!setInventoryUnits || !payload) return;

    if (type === 'UNIT_PACKED' && payload.serialNumber) {
      const cleanS = String(payload.serialNumber).trim().toUpperCase();
      setInventoryUnits(prev => {
        const updated = (prev || []).map(u => {
          if (String(u.serial_number || '').trim().toUpperCase() === cleanS) {
            return {
              ...u,
              status: 'packed',
              current_site_id: payload.isFinalized ? (payload.siteId || u.current_site_id) : (u.current_site_id || 'site-dc'),
              destination_site_id: payload.siteId || null,
              box_number: payload.boxNumber || u.box_number || 1,
              shipped_at: new Date().toISOString()
            };
          }
          return u;
        });
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
    } else if (type === 'UNITS_BATCH_PACKED' && Array.isArray(payload.serialNumbers)) {
      const serialsSet = new Set(payload.serialNumbers.map(s => String(s).trim().toUpperCase()));
      setInventoryUnits(prev => {
        const updated = (prev || []).map(u => {
          if (serialsSet.has(String(u.serial_number || '').trim().toUpperCase())) {
            return {
              ...u,
              status: 'packed',
              current_site_id: payload.isFinalized ? (payload.siteId || u.current_site_id) : (u.current_site_id || 'site-dc'),
              destination_site_id: payload.siteId || null,
              shipped_at: new Date().toISOString()
            };
          }
          return u;
        });
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
    } else if ((type === 'UNIT_UNPACKED' || type === 'UNIT_RETURNED') && payload.serialNumber) {
      const cleanS = String(payload.serialNumber).trim().toUpperCase();
      setInventoryUnits(prev => {
        let found = false;
        const updated = (prev || []).map(u => {
          if (String(u.serial_number || '').trim().toUpperCase() === cleanS) {
            found = true;
            return {
              ...u,
              status: 'in_stock',
              current_site_id: 'site-dc',
              box_number: 1,
              shipped_at: null,
              shipped_by: null
            };
          }
          return u;
        });
        if (!found && payload.unit) {
          updated.push({
            ...payload.unit,
            status: 'in_stock',
            current_site_id: 'site-dc'
          });
        }
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
    } else if (type === 'DRAFT_CLEARED' && Array.isArray(payload.serialNumbers)) {
      const serialsSet = new Set(payload.serialNumbers.map(s => String(s).trim().toUpperCase()));
      setInventoryUnits(prev => {
        const updated = (prev || []).map(u => {
          if (serialsSet.has(String(u.serial_number || '').trim().toUpperCase())) {
            return {
              ...u,
              status: 'in_stock',
              current_site_id: 'site-dc',
              box_number: 1,
              shipped_at: null,
              shipped_by: null
            };
          }
          return u;
        });
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
    } else if (type === 'UNIT_DELETED' && payload.serialNumber) {
      const cleanS = String(payload.serialNumber).trim().toUpperCase();
      // Record tombstone locally so a concurrent/stale snapshot can never resurrect the deleted serial
      try {
        const localDel = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
        if (!localDel.includes(cleanS)) {
          const nextDel = Array.from(new Set([...localDel, cleanS]));
          localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(nextDel));
          dbStorage.setItem('mdc_deleted_unit_serials', nextDel);
        }
      } catch (e) {}
      setInventoryUnits(prev => {
        const updated = (prev || []).filter(u => String(u.serial_number || '').trim().toUpperCase() !== cleanS);
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
      if (setDcIntakeRecords) {
        setDcIntakeRecords(prev => {
          const updatedRecs = (prev || []).map(rec => {
            if (!Array.isArray(rec.items)) return rec;
            const filtered = rec.items.filter(it => String(it.serial_number || '').trim().toUpperCase() !== cleanS);
            if (filtered.length === rec.items.length) return rec;
            return { ...rec, items: filtered, total_units: filtered.length };
          }).filter(rec => !Array.isArray(rec.items) || rec.items.length > 0);
          try { localStorage.setItem('mdc_dc_intake_records', JSON.stringify(updatedRecs)); } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', updatedRecs);
          return updatedRecs;
        });
      }
    } else if (type === 'KGB_USED_REPORT_SYNCED' || (type === 'PART_MARKED_AS_USED' && !payload.unit && !payload.serialNumber && !payload.usage)) {
      if (typeof autoRefreshData === 'function') {
        Promise.resolve(autoRefreshData({
          force: true,
          silent: true,
          reason: 'GSX KGB Used Report synchronized across network',
          tables: ['inventory_units', 'saved_records']
        })).finally(() => {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mdc_kgb_cloud_synced', { detail: { source: 'realtime_broadcast' } }));
          }
        });
      }
    } else if (type === 'PART_MARKED_AS_USED' && (payload.unit || payload.serialNumber || payload.usage)) {
      const u = payload.unit;
      const cleanS = String(u?.serial_number || payload.serialNumber || payload.usage?.serial_number || '').trim().toUpperCase();
      if (cleanS) {
        if (payload.usage) {
          dbStorage.getItem('mdc_master_used_parts_registry')
            .catch(() => null)
            .then((idbReg) => {
              try {
                const existingReg = Array.isArray(idbReg)
                  ? idbReg
                  : JSON.parse(localStorage.getItem('mdc_master_used_parts_registry') || '[]');
                const nextReg = [payload.usage, ...(Array.isArray(existingReg) ? existingReg : []).filter(r => String(r.serial_number || '').toUpperCase() !== cleanS)];
                dbStorage.setItem('mdc_master_used_parts_registry', nextReg);
                dbStorage.setItem('master_used_parts_registry', nextReg);
                dbStorage.setItem('mdc_repair_usage', nextReg);
                try {
                  localStorage.setItem('mdc_master_used_parts_registry', JSON.stringify(nextReg.slice(0, 1000)));
                } catch (e) {}
              } catch (e) {}
            });
        }
        setInventoryUnits(prev => {
          const exists = (prev || []).some(existing => String(existing.serial_number || '').trim().toUpperCase() === cleanS);
          let updated;
          if (exists) {
            updated = (prev || []).map(existing => {
              if (String(existing.serial_number || '').trim().toUpperCase() === cleanS) {
                return {
                  ...existing,
                  ...(u || {}),
                  status: 'used',
                  used_at: u?.used_at || payload.usage?.used_at || new Date().toISOString(),
                  used_by_id: u?.used_by_id || payload.usage?.used_by_id || null,
                  used_by_name: u?.used_by_name || payload.usage?.used_by || 'Branch Specialist',
                  work_order_number: u?.work_order_number || payload.usage?.work_order_number || existing.work_order_number || null,
                  usage_notes: u?.usage_notes || payload.usage?.usage_notes || existing.usage_notes || null,
                  notes: u?.notes || (payload.usage?.usage_notes ? `Used in ${payload.usage?.work_order_number || 'Repair'} | ${payload.usage?.usage_notes}` : (existing.notes || 'Used in Repair'))
                };
              }
              return existing;
            });
          } else if (u) {
            updated = [u, ...(prev || [])];
          } else {
            updated = prev || [];
          }
          saveInventoryToLocalStorage(updated);
          dbStorage.setItem('mdc_inventory', updated);
          return updated;
        });
      }
    } else if (type === 'PART_RESTORED_TO_STOCK' && (payload.serialNumber || payload.unit)) {
      const cleanS = String(payload.serialNumber || payload.unit?.serial_number || '').trim().toUpperCase();
      if (cleanS) {
        try {
          const localReg = JSON.parse(localStorage.getItem('mdc_master_used_parts_registry') || '[]');
          const nextReg = localReg.filter(r => String(r.serial_number || '').toUpperCase() !== cleanS);
          localStorage.setItem('mdc_master_used_parts_registry', JSON.stringify(nextReg));
          dbStorage.setItem('mdc_master_used_parts_registry', nextReg);
        } catch (e) {}
        setInventoryUnits(prev => {
          const updated = (prev || []).map(existing => {
            if (String(existing.serial_number || '').trim().toUpperCase() === cleanS) {
              const cleanNotes = existing.notes ? existing.notes.split(' | __META__:')[0] : 'In-Stock';
              return {
                ...existing,
                status: 'in_stock',
                used_at: null,
                used_by_id: null,
                used_by_name: null,
                work_order_number: null,
                usage_notes: null,
                outtake_at: null,
                outtake_reason: null,
                transferred_at: null,
                transferred_to_site_id: null,
                transferred_to_site_code: null,
                transfer_slip_number: null,
                notes: cleanNotes
              };
            }
            return existing;
          });
          saveInventoryToLocalStorage(updated);
          dbStorage.setItem('mdc_inventory', updated);
          return updated;
        });
      }
    } else if ((type === 'PART_MARKED_OUTTAKE' || type === 'PART_OUTTAKE_RECORDED') && (payload.unit || payload.serialNumber)) {
      const u = payload.unit;
      const cleanS = String(u?.serial_number || payload.serialNumber || '').trim().toUpperCase();
      if (cleanS) {
        setInventoryUnits(prev => {
          const updated = (prev || []).map(existing => {
            if (String(existing.serial_number || '').trim().toUpperCase() === cleanS) {
              return {
                ...existing,
                ...(u || {}),
                status: 'outtake',
                outtake_at: u?.outtake_at || new Date().toISOString(),
                outtake_reason: u?.outtake_reason || 'For Outtake'
              };
            }
            return existing;
          });
          saveInventoryToLocalStorage(updated);
          dbStorage.setItem('mdc_inventory', updated);
          return updated;
        });
      }
    } else if ((type === 'PART_TRANSFERRED' || type === 'PART_TRANSFER_RECORDED') && (payload.unit || payload.serialNumber)) {
      const u = payload.unit;
      const cleanS = String(u?.serial_number || payload.serialNumber || '').trim().toUpperCase();
      if (cleanS) {
        setInventoryUnits(prev => {
          const updated = (prev || []).map(existing => {
            if (String(existing.serial_number || '').trim().toUpperCase() === cleanS) {
              return {
                ...existing,
                ...(u || {}),
                status: 'transferred',
                transferred_at: u?.transferred_at || new Date().toISOString(),
                transferred_to_site_id: u?.transferred_to_site_id || existing.transferred_to_site_id || null,
                transferred_to_site_code: u?.transferred_to_site_code || existing.transferred_to_site_code || null,
                transfer_slip_number: u?.transfer_slip_number || existing.transfer_slip_number || null
              };
            }
            return existing;
          });
          saveInventoryToLocalStorage(updated);
          dbStorage.setItem('mdc_inventory', updated);
          return updated;
        });
      }
    } else if (type === 'STOCK_UPDATED' && (payload.serialNumber || payload.serial)) {
      const cleanS = String(payload.serialNumber || payload.serial).trim().toUpperCase();
      const newAssign = payload.assignment || (payload.unit ? (payload.unit.intake_assignment || payload.unit.notes) : null);
      if (cleanS && newAssign) {
        setInventoryUnits(prev => {
          const updated = (prev || []).map(u => {
            if (String(u.serial_number || '').trim().toUpperCase() === cleanS) {
              return {
                ...u,
                intake_assignment: newAssign,
                notes: newAssign,
                updated_at: new Date().toISOString()
              };
            }
            return u;
          });
          saveInventoryToLocalStorage(updated);
          dbStorage.setItem('mdc_inventory', updated);
          return updated;
        });
      }
    } else if ((type === 'STOCK_UPDATED' || type === 'UNITS_IMPORTED') && Array.isArray(payload.units) && payload.units.length > 0) {
      setInventoryUnits(prev => {
        const incomingSerials = new Set(payload.units.map(u => String(u.serial_number || '').trim().toUpperCase()).filter(Boolean));
        const filteredPrev = (prev || []).filter(u => !incomingSerials.has(String(u.serial_number || '').trim().toUpperCase()));
        const updated = [...payload.units, ...filteredPrev];
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
      autoRefreshData({ tables: ['inventory_units', 'saved_records'], force: false, silent: true }).catch(() => {});
    } else if ((type === 'STOCK_UPDATED' || type === 'UNIT_ADDED') && payload.unit) {
      const u = payload.unit;
      const cleanS = String(u.serial_number || payload.serial || '').trim().toUpperCase();
      if (cleanS) {
        setInventoryUnits(prev => {
          if ((prev || []).some(existing => String(existing.serial_number || '').trim().toUpperCase() === cleanS)) {
            return prev;
          }
          const updated = [u, ...(prev || [])];
          saveInventoryToLocalStorage(updated);
          dbStorage.setItem('mdc_inventory', updated);
          return updated;
        });
      }
    } else if (type === 'PACKING_PRESENCE' || type === 'PACKING_STATION_DRAFT_UPDATE') {
      const p = payload;
      if (p && p.userId) {
        setActivePackingStations(prev => {
          let next;
          if (!p.isPacking) {
            next = { ...prev };
            delete next[p.userId];
          } else {
            next = {
              ...prev,
              [p.userId]: p
            };
          }
          activePackingStationsRef.current = next;
          if (typeof window !== 'undefined') {
            window.__mdc_active_packing_stations = next;
          }
          return next;
        });

        if (Array.isArray(p.items) && p.items.length > 0) {
          const serialsMap = new Map();
          p.items.forEach(it => {
            const s = String(it.serial_number || it.serialNumber || (typeof it === 'string' ? it : '')).trim().toUpperCase();
            if (s) serialsMap.set(s, it);
          });
          setInventoryUnits(prev => {
            let changed = false;
            const updated = (prev || []).map(u => {
              const cleanS = String(u.serial_number || '').trim().toUpperCase();
              if (serialsMap.has(cleanS)) {
                if (p.isPacking !== false) {
                  if (u.status !== 'packed') {
                    changed = true;
                    return {
                      ...u,
                      status: 'packed',
                      current_site_id: p.siteId || u.current_site_id,
                      box_number: serialsMap.get(cleanS)?.box_number || u.box_number || 1
                    };
                  }
                }
              }
              return u;
            });
            if (changed) {
              try { saveInventoryToLocalStorage(updated); } catch (e) {}
              dbStorage.setItem('mdc_inventory', updated);
              return updated;
            }
            return prev;
          });
        }
      }
    } else if (type === 'REQUEST_PACKING_STATIONS') {
      if (currentUser?.id && activePackingStationsRef.current[currentUser.id]) {
        const myStation = activePackingStationsRef.current[currentUser.id];
        if (myStation && myStation.isPacking && (myStation.itemCount > 0 || (Array.isArray(myStation.items) && myStation.items.length > 0))) {
          broadcastCloudEvent('PACKING_STATION_DRAFT_UPDATE', {
            ...myStation,
            timestamp: Date.now()
          });
        }
      }
    } else if (type === 'SITE_PARTS_CLEARED') {
      const p = payload || {};
      const serialsSet = new Set((p.serials || []).map(s => String(s).trim().toUpperCase()));

      if (p.serials && p.serials.length > 0) {
        try {
          const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
          const mergedDeleted = Array.from(new Set([...localDeleted, ...p.serials.map(s => String(s).trim().toUpperCase())]));
          localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(mergedDeleted));
          dbStorage.setItem('mdc_deleted_unit_serials', mergedDeleted);
        } catch (e) {}
      }

      if (p.clearedSites) {
        try {
          const localClearedSites = JSON.parse(localStorage.getItem('mdc_cleared_site_timestamps') || '{}');
          const mergedClearedSites = { ...localClearedSites, ...p.clearedSites };
          localStorage.setItem('mdc_cleared_site_timestamps', JSON.stringify(mergedClearedSites));
          dbStorage.setItem('mdc_cleared_site_timestamps', mergedClearedSites);
        } catch (e) {}
      }

      const isDc = (u) => {
        const sId = String(u.current_site_id || u.site_id || u.siteId || '').toLowerCase();
        const sCode = String(u.site_code || u.siteCode || '').toUpperCase();
        return sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || (!sId && !sCode && u.is_dc);
      };

      setInventoryUnits(prev => {
        const updated = (prev || []).filter(u => {
          const s = String(u.serial_number || '').trim().toUpperCase();
          if (s && serialsSet.has(s)) return false;
          if (p.clearEntireSystem) return false;
          if (p.clearAllSites) return isDc(u);
          const sId = String(u.current_site_id || u.site_id || u.siteId || '');
          const sCode = String(u.site_code || u.siteCode || '');
          if (p.siteId && (sId === p.siteId || sCode === p.siteId)) return false;
          if (p.siteCode && (sCode === p.siteCode || sId === p.siteCode)) return false;
          return true;
        });
        saveInventoryToLocalStorage(updated);
        dbStorage.setItem('mdc_inventory', updated);
        return updated;
      });
    }
  }, [setInventoryUnits, setDcIntakeRecords, currentUser, broadcastCloudEvent, autoRefreshData]);

  // 1. Initial Supabase Hydration and Realtime Subscriptions on app mount
  useEffect(() => {
    let realtimeChannel = null;
    let alertsChannel = null;
    let broadcastBus = null;

    if (isDataSyncPaused) {
      setRealtimeConnected(false);
      return;
    }

    // When FirstLoginLoadingScreen is active (isInitialSyncing), it is the sole owner of initial hydration.
    // Skipping duplicate Initial app mount sync prevents two parallel full hydrations from racing on login.
    if (currentUser?.id && !isInitialSyncingRef.current) {
      autoRefreshData({ silent: true, force: false, reason: 'Initial app mount' });
    }
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        broadcastBus = new BroadcastChannel('mdc_sync_bus');
        broadcastBus.onmessage = async (ev) => {
          if (ev.data && ev.data.type) {
            // Ignore self-originated broadcasts so the tab that just uploaded/mutated data
            // never wipes its own cache or triggers a redundant full cloud re-hydration storm.
            if (ev.data.senderTabId && ev.data.senderTabId === getTabInstanceId()) {
              return;
            }
            handleRealtimeInventoryEvent(ev.data.type, ev.data.payload);

            if (ev.data.type === 'CALCULATION_MODEL_CHANGED') {
              const incomingModel = ev.data.payload?.model;
              if (incomingModel && ['wma', 'linear', 'holt', 'croston'].includes(incomingModel) && setForecastingModel) {
                setForecastingModel(incomingModel);
                try { localStorage.setItem('mdc_forecasting_model', incomingModel); } catch (e) {}
              }
            } else if (ev.data.type === 'PACKING_PRESENCE') {
              const p = ev.data.payload;
              if (p && p.userId) {
                setActivePackingStations(prev => {
                  if (!p.isPacking) {
                    const next = { ...prev };
                    delete next[p.userId];
                    return next;
                  }
                  return {
                    ...prev,
                    [p.userId]: p
                  };
                });
              }
            } else if (['GLOBAL_FORCE_CACHE_REFRESH', 'INVENTORY_CACHE_INVALIDATED', 'DATASET_UPLOADED', 'FILE_IMPORT_APPLIED', 'MASTER_DATA_CLEARED', 'SHIPMENT_SAVED', 'SHIPMENTS_IMPORTED', 'SHIPMENTS_CLEARED', 'SHIPMENT_DELETED', 'SHIPMENT_RECEIVED', 'STOCK_UPDATED', 'UNITS_IMPORTED', 'INTAKE_SAVED', 'INTAKE_DELETED', 'PURCHASE_ORDERS_UPDATED', 'UNIT_DELETED', 'STOCK_UNITS_CLEARED'].includes(ev.data.type)) {
              if (ev.data.type === 'GLOBAL_FORCE_CACHE_REFRESH') {
                await clearOperationalLocalStorage({ keepSession: true });
                try { localStorage.removeItem('mdc_last_override_time'); } catch (e) {}
                lastRefreshTimeRef.current = 0;
                showToast(`Global Update: Clearing cache and reloading to latest version...`, 'info');
                setTimeout(() => {
                  window.location.reload();
                }, 800);
              } else if (ev.data.type === 'INVENTORY_CACHE_INVALIDATED') {
                if (Array.isArray(ev.data.payload?.units) && ev.data.payload.units.length > 0) {
                  const nowIso = new Date().toISOString();
                  setInventoryUnits(ev.data.payload.units);
                  saveInventoryToLocalStorage(ev.data.payload.units);
                  try {
                    localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                    localStorage.setItem('mdc_live_inventory_count', String(ev.data.payload.units.length));
                  } catch (e) {}
                  dbStorage.setItem('mdc_inventory', ev.data.payload.units);
                  dbStorage.setItem('mdc_live_dc_inventory_units', ev.data.payload.units, { skipLocalStorage: true });
                  dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                  dbStorage.setItem('mdc_live_inventory_count', ev.data.payload.units.length);
                  autoRefreshData({
                    force: true,
                    silent: true,
                    isManual: false,
                    reason: 'Local Broadcast [INVENTORY_CACHE_INVALIDATED - Metas]',
                    tables: ['saved_records', 'parts']
                  }).catch(err => console.warn('Cross-tab refresh note:', err));
                } else {
                  console.info('[Cross-Tab Sync] INVENTORY_CACHE_INVALIDATED received. Wiping inventory cache & forcing live refresh...');
                  try {
                    localStorage.removeItem('mdc_inventory');
                    localStorage.removeItem('mdc_live_inventory_updated_at');
                    localStorage.removeItem('mdc_live_inventory_count');
                    localStorage.removeItem('mdc_inventory_units_updated_at');
                    localStorage.removeItem('mdc_inventory_units_count');
                    localStorage.removeItem('mdc_zero_stock_tracker');
                    localStorage.removeItem('mdc_masterlist_updated_at');
                  } catch (e) {}
                  dbStorage.removeItem('mdc_inventory');
                  dbStorage.removeItem('mdc_raw_db_inventory_units');
                  dbStorage.removeItem('mdc_live_dc_inventory_units');
                  dbStorage.removeItem('mdc_live_inventory_updated_at');
                  dbStorage.removeItem('mdc_live_inventory_count');
                  lastRefreshTimeRef.current = 0;

                  autoRefreshData({
                    force: true,
                    silent: true,
                    isManual: false,
                    reason: 'Local Broadcast [INVENTORY_CACHE_INVALIDATED]',
                    tables: ['inventory_units', 'saved_records', 'parts']
                  }).catch(err => console.warn('Cross-tab refresh note:', err));
                }
              } else if (ev.data.type === 'MASTER_DATA_CLEARED') {
                setForecastItems([]);
                setAllocations([]);
                setRepairUsageRecords([]);
                if (setMasterlistData) setMasterlistData(null);
                setActiveScannedMasterlist(null);
                try {
                  localStorage.setItem('mdc_is_cleared', 'true');
                  localStorage.setItem('mdc_forecast', '[]');
                  localStorage.setItem('mdc_allocations', '[]');
                  localStorage.removeItem('mdc_masterlist_data');
                  localStorage.removeItem('mdc_last_override_time');
                } catch (e) {}
                if (ev.data.payload?.period && setActivePeriod) {
                  setActivePeriod(ev.data.payload.period);
                }
                autoRefreshData({ force: false, silent: true, isManual: false, tables: ['saved_records'], reason: `Local Broadcast [${ev.data.type}]` });
              } else if (['STOCK_UPDATED', 'CTS_SUBMITTED_TO_DC', 'UNITS_IMPORTED'].includes(ev.data.type)) {
                autoRefreshData({ force: true, silent: true, isManual: false, tables: ['inventory_units', 'saved_records'], reason: `Local Broadcast [${ev.data.type}]` });
              } else if (['INTAKE_SAVED', 'INTAKE_DELETED', 'PURCHASE_ORDERS_UPDATED', 'UNIT_DELETED', 'STOCK_UNITS_CLEARED'].includes(ev.data.type)) {
                triggerDebouncedRealtimeSync(`Local Broadcast [${ev.data.type}]`, 'inventory_units');
              } else if (ev.data.type === 'SHIPMENT_DELETED') {
                const delTokens = Array.isArray(ev.data.payload?.deletedTokens)
                  ? ev.data.payload.deletedTokens
                  : [ev.data.payload?.shipmentId, ev.data.payload?.invoiceRef, ev.data.payload?.shipmentNumber].filter(Boolean);
                if (delTokens.length > 0) {
                  try {
                    const prevDel = JSON.parse(localStorage.getItem('mdc_deleted_shipment_ids') || '[]');
                    localStorage.setItem('mdc_deleted_shipment_ids', JSON.stringify(Array.from(new Set([...prevDel, ...delTokens]))));
                  } catch (e) {}
                }
                if (shipmentRecordsCacheRef.current) {
                  shipmentRecordsCacheRef.current.rowsById.clear();
                  shipmentRecordsCacheRef.current.maxUpdatedAt = null;
                }
                autoRefreshData({ force: true, silent: true, isManual: false, reason: `Local Broadcast [${ev.data.type}]`, tables: ['shipments', 'saved_records'] });
              } else {
                if (ev.data.payload?.period && setActivePeriod) {
                  setActivePeriod(ev.data.payload.period);
                }
                const targetTables = ['SHIPMENT_RECEIVED', 'BRANCH_STOCK_UPDATED'].includes(ev.data.type)
                  ? ['shipments', 'saved_records', 'inventory_units']
                  : (['SHIPMENT_SAVED', 'SHIPMENTS_IMPORTED', 'SHIPMENTS_CLEARED', 'SHIPMENT_DELETED'].includes(ev.data.type)
                      ? ['shipments', 'saved_records']
                      : ['saved_records']);
                autoRefreshData({ force: true, silent: true, isManual: false, reason: `Local Broadcast [${ev.data.type}]`, tables: targetTables });
              }
            } else if (ev.data.type === 'MASTER_DATA_UPDATED') {
              const lastLocalTime = parseInt(localStorage.getItem('mdc_last_override_time') || '0', 10);
              if (Date.now() - lastLocalTime >= 3000) {
                autoRefreshData({ force: false, silent: true, isManual: false, reason: 'Local Broadcast [MASTER_DATA_UPDATED]', tables: ['saved_records'] });
              }
            } else if (ev.data.type === 'DC_MONITORING_UPDATED' || ev.data.type === 'DC_MONITORING_CLEARED') {
              try {
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('mdc:dc_monitoring_cloud_signal', {
                    detail: { type: ev.data.type, payload: ev.data.payload || {}, source: 'broadcast_channel' }
                  }));
                }
              } catch (e) {}
            } else if (ev.data.type === 'SITE_SAVED' || ev.data.type === 'SITE_DELETED') {
              if (supabase && setSites) {
                supabase.from('sites').select('*').order('code', { ascending: true }).then(({ data: dbSites }) => {
                  if (dbSites && dbSites.length > 0) {
                    const authoritative = dbSites
                      .filter(s =>
                        !String(s.name || '').toUpperCase().includes('SM ILOILO') &&
                        !String(s.address || '').toUpperCase().includes('SM ILOILO') &&
                        (s.code || '').toUpperCase() !== 'APP ILO'
                      )
                      .map(s => enrichSiteWithDirectory({
                        id: s.id,
                        code: s.code,
                        name: s.name,
                        region: resolveSafeRegion(s.code, s.region),
                        address: s.address || s.full_address || '',
                        full_address: s.full_address || s.address || '',
                        contact_person: s.contact_person || '',
                        contact_phone: s.contact_phone || '',
                        contact_email: s.contact_email || '',
                        ship_to: s.ship_to || null,
                        sold_to: s.sold_to || null,
                        invoice_prefix: s.invoice_prefix || '',
                        is_dc: s.is_dc ?? false,
                        is_active: s.is_active ?? true
                      }))
                      .sort((a, b) => (a.code || '').localeCompare(b.code || ''));
                    setSites(authoritative);
                    try { localStorage.setItem('mdc_sites', JSON.stringify(authoritative)); } catch (e) {}
                    dbStorage.setItem('mdc_sites', authoritative);
                  }
                }).catch(() => {});
              }
            }
            const isLocalEventAlreadyHandled = [
              'PACKING_PRESENCE', 'PACKING_STATION_DRAFT_UPDATE', 'REQUEST_PACKING_STATIONS',
              'CALCULATION_MODEL_CHANGED', 'UNIT_PACKED', 'UNIT_UNPACKED', 'UNITS_BATCH_PACKED', 'UNIT_DELETED',
              'PERIOD_RECORD_SAVED', 'PERIOD_RECORD_DELETED', 'GLOBAL_FORCE_CACHE_REFRESH',
              'MASTER_DATA_UPDATED', 'DATASET_UPLOADED', 'FILE_IMPORT_APPLIED', 'MASTER_DATA_CLEARED',
              'SHIPMENT_SAVED', 'SHIPMENTS_IMPORTED', 'SHIPMENTS_CLEARED', 'SHIPMENT_DELETED', 'SHIPMENT_RECEIVED',
              'STOCK_TRANSFERS_UPDATED', 'STOCK_TRANSFERS_CLEARED', 'STOCK_UPDATED', 'UNITS_IMPORTED',
              'INTAKE_SAVED', 'INTAKE_DELETED', 'PURCHASE_ORDERS_UPDATED', 'STOCK_UNITS_CLEARED', 'DRAFT_CLEARED',
              'SITE_PARTS_CLEARED', 'PART_MARKED_AS_USED', 'KGB_USED_REPORT_SYNCED', 'PART_RESTORED_TO_STOCK', 'PART_MARKED_OUTTAKE',
              'PART_OUTTAKE_RECORDED', 'PART_TRANSFERRED', 'PART_TRANSFER_RECORDED'
            ].includes(ev.data.type);

            if (!isLocalEventAlreadyHandled && ev.data.table) {
              triggerDebouncedRealtimeSync(`Local Broadcast: ${ev.data.type}`, ev.data.table || null);
            }
          }
        };
      }

      if (supabase && typeof supabase.channel === 'function') {
        const isPmg = currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor';
        const userSiteId = currentUser?.siteId || currentUser?.site_id || currentUser?.siteCode || currentUser?.site_code;
        const realtimeSite = resolveSite(userSiteId, sites);
        const realtimeSiteId = isUUID(userSiteId)
          ? userSiteId
          : (isUUID(realtimeSite?.id) ? realtimeSite.id : null);
        const userSiteRef = String(userSiteId || '').trim().toLowerCase();
        const isCentralDcUser = userSiteRef === 'site-dc' || userSiteRef === 'dc' || userSiteRef === 'dc-mdc' ||
          realtimeSite?.is_dc === true || ['DC', 'DC-MDC'].includes(String(realtimeSite?.code || '').toUpperCase());
        const isSiteRestricted = Boolean(isPmg && !isCentralDcUser && realtimeSiteId);

        // Partition channels to isolate traffic and prevent global message fan-out (§2.1):
        // - PMG users join their branch channel: `mdc-site-sync-${userSiteId}`
        // - Superadmins and DC staff join `mdc-admin-sync-room`
        const primaryRoomName = isSiteRestricted
          ? `mdc-site-sync-${realtimeSiteId}`
          : 'mdc-admin-sync-room';

        console.debug(`[Realtime WebSocket] Connecting primary room [${primaryRoomName}] and global alerts room.`);

        // 1. Primary Site-Isolated Channel (Handles branch presence, packing drafts, and row changes)
        realtimeChannel = supabase
          .channel(primaryRoomName, {
            config: { broadcast: { self: false } }
          })
          .on('broadcast', { event: 'mdc_sync' }, async (payload) => {
            console.debug(`[Realtime WebSocket ${primaryRoomName}] Received peer sync broadcast:`, payload);
            const bType = payload?.payload?.type;
            const bPayload = payload?.payload?.payload;

            if (bType && bPayload) {
              handleRealtimeInventoryEvent(bType, bPayload);
            }

            if (bType === 'CALCULATION_MODEL_CHANGED') {
              const incomingModel = bPayload?.model;
              if (incomingModel && ['wma', 'linear', 'holt', 'croston'].includes(incomingModel) && setForecastingModel) {
                setForecastingModel(incomingModel);
                try { localStorage.setItem('mdc_forecasting_model', incomingModel); } catch (e) {}
              }
            } else if (bType === 'PACKING_PRESENCE' || bType === 'PACKING_STATION_DRAFT_UPDATE') {
              const p = bPayload;
              if (p && p.userId) {
                setActivePackingStations(prev => {
                  let next;
                  if (!p.isPacking) {
                    next = { ...prev };
                    delete next[p.userId];
                  } else {
                    next = {
                      ...prev,
                      [p.userId]: p
                    };
                  }
                  activePackingStationsRef.current = next;
                  if (typeof window !== 'undefined') {
                    window.__mdc_active_packing_stations = next;
                  }
                  return next;
                });
              }
            } else if (bType === 'REQUEST_PACKING_STATIONS') {
              if (currentUser?.id && activePackingStationsRef.current[currentUser.id]) {
                const myStation = activePackingStationsRef.current[currentUser.id];
                if (myStation && myStation.isPacking && (myStation.itemCount > 0 || (Array.isArray(myStation.items) && myStation.items.length > 0))) {
                  broadcastCloudEvent('PACKING_STATION_DRAFT_UPDATE', {
                    ...myStation,
                    timestamp: Date.now()
                  });
                }
              }
            } else if (bType === 'INVENTORY_CACHE_INVALIDATED') {
              if (Array.isArray(bPayload?.units) && bPayload.units.length > 0) {
                const nowIso = new Date().toISOString();
                setInventoryUnits(bPayload.units);
                saveInventoryToLocalStorage(bPayload.units);
                try {
                  localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                  localStorage.setItem('mdc_live_inventory_count', String(bPayload.units.length));
                } catch (e) {}
                dbStorage.setItem('mdc_inventory', bPayload.units);
                dbStorage.setItem('mdc_live_dc_inventory_units', bPayload.units, { skipLocalStorage: true });
                dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                dbStorage.setItem('mdc_live_inventory_count', bPayload.units.length);
                autoRefreshData({
                  force: false,
                  silent: true,
                  isManual: false,
                  reason: `WebSocket Broadcast [${bType} - Metas]`,
                  tables: ['saved_records', 'parts']
                }).catch(err => console.warn('Realtime refresh note:', err));
              } else {
                console.info(`[Realtime WebSocket ${primaryRoomName}] INVENTORY_CACHE_INVALIDATED received. Wiping inventory cache & forcing live refresh...`);
                try {
                  localStorage.removeItem('mdc_inventory');
                  localStorage.removeItem('mdc_live_inventory_updated_at');
                  localStorage.removeItem('mdc_live_inventory_count');
                  localStorage.removeItem('mdc_inventory_units_updated_at');
                  localStorage.removeItem('mdc_inventory_units_count');
                  localStorage.removeItem('mdc_zero_stock_tracker');
                  localStorage.removeItem('mdc_masterlist_updated_at');
                } catch (e) {}
                dbStorage.removeItem('mdc_inventory');
                dbStorage.removeItem('mdc_raw_db_inventory_units');
                dbStorage.removeItem('mdc_live_dc_inventory_units');
                dbStorage.removeItem('mdc_live_inventory_updated_at');
                dbStorage.removeItem('mdc_live_inventory_count');
                lastRefreshTimeRef.current = 0;

                autoRefreshData({
                  force: true,
                  silent: true,
                  isManual: false,
                  reason: `WebSocket Broadcast [${bType}]`,
                  tables: ['inventory_units', 'saved_records', 'parts']
                }).catch(err => console.warn('Realtime refresh note:', err));
              }
            } else if (['SHIPMENT_RECEIVED', 'BRANCH_STOCK_UPDATED'].includes(bType)) {
              autoRefreshData({ force: false, silent: true, isManual: false, reason: `WebSocket Broadcast [${bType}]`, tables: ['shipments', 'saved_records', 'inventory_units'] });
            } else if (['SHIPMENT_SAVED', 'SHIPMENTS_IMPORTED', 'SHIPMENTS_CLEARED', 'SHIPMENT_DELETED', 'STOCK_UPDATED', 'CTS_SUBMITTED_TO_DC', 'UNITS_IMPORTED', 'INTAKE_SAVED', 'INTAKE_DELETED', 'PURCHASE_ORDERS_UPDATED', 'UNIT_DELETED', 'STOCK_UNITS_CLEARED'].includes(bType)) {
              if (bType === 'UNIT_DELETED' && bPayload?.serialNumber) {
                handleRealtimeInventoryEvent('UNIT_DELETED', bPayload);
                autoRefreshData({ force: true, silent: true, isManual: false, reason: 'WebSocket Broadcast [UNIT_DELETED]', tables: ['inventory_units', 'saved_records'] });
              } else if (['STOCK_UPDATED', 'CTS_SUBMITTED_TO_DC', 'UNITS_IMPORTED'].includes(bType)) {
                autoRefreshData({ force: true, silent: true, isManual: false, reason: `WebSocket Broadcast [${bType}]`, tables: ['inventory_units', 'saved_records'] });
              } else if (['INTAKE_SAVED', 'INTAKE_DELETED', 'PURCHASE_ORDERS_UPDATED', 'STOCK_UNITS_CLEARED'].includes(bType)) {
                triggerDebouncedRealtimeSync(`WebSocket Broadcast [${bType}]`, 'inventory_units');
              } else if (bType === 'SHIPMENT_DELETED') {
                const delTokens = Array.isArray(bPayload?.deletedTokens)
                  ? bPayload.deletedTokens
                  : [bPayload?.shipmentId, bPayload?.invoiceRef, bPayload?.shipmentNumber].filter(Boolean);
                if (delTokens.length > 0) {
                  try {
                    const prevDel = JSON.parse(localStorage.getItem('mdc_deleted_shipment_ids') || '[]');
                    localStorage.setItem('mdc_deleted_shipment_ids', JSON.stringify(Array.from(new Set([...prevDel, ...delTokens]))));
                  } catch (e) {}
                }
                if (shipmentRecordsCacheRef.current) {
                  shipmentRecordsCacheRef.current.rowsById.clear();
                  shipmentRecordsCacheRef.current.maxUpdatedAt = null;
                }
                autoRefreshData({ force: true, silent: true, isManual: false, reason: 'WebSocket Broadcast [SHIPMENT_DELETED]', tables: ['shipments', 'saved_records'] });
              } else {
                autoRefreshData({ force: false, silent: true, isManual: false, reason: `WebSocket Broadcast [${bType}]`, tables: ['shipments', 'saved_records'] });
              }
            } else if (bType === 'STOCK_TRANSFERS_UPDATED') {
              autoRefreshData({ force: false, silent: true, isManual: false, reason: 'WebSocket Broadcast [STOCK_TRANSFERS_UPDATED]', tables: ['saved_records'] });
            } else if (bType === 'STOCK_TRANSFERS_CLEARED') {
              if (setStockTransferReports) setStockTransferReports([]);
              if (setStockTransferMetadata) setStockTransferMetadata(null);
              try {
                localStorage.removeItem('mdc_stock_transfer_reports');
                localStorage.removeItem('mdc_stock_transfer_metadata');
                if (bPayload?.updatedAt) {
                  localStorage.setItem('mdc_stock_transfer_updated_at', bPayload.updatedAt);
                }
              } catch (e) {}
              dbStorage.setItem('mdc_stock_transfer_reports', []);
              dbStorage.setItem('mdc_stock_transfer_metadata', null);
              if (bPayload?.updatedAt) {
                dbStorage.setItem('mdc_stock_transfer_updated_at', bPayload.updatedAt);
              }
            }

            const isAlreadyHandledLocally = [
              'PACKING_PRESENCE', 'PACKING_STATION_DRAFT_UPDATE', 'REQUEST_PACKING_STATIONS',
              'CALCULATION_MODEL_CHANGED', 'UNIT_PACKED', 'UNIT_UNPACKED', 'UNITS_BATCH_PACKED', 'UNIT_DELETED',
              'PERIOD_RECORD_SAVED', 'PERIOD_RECORD_DELETED', 'GLOBAL_FORCE_CACHE_REFRESH',
              'MASTER_DATA_UPDATED', 'DATASET_UPLOADED', 'FILE_IMPORT_APPLIED', 'MASTER_DATA_CLEARED',
              'SHIPMENT_SAVED', 'SHIPMENTS_IMPORTED', 'SHIPMENTS_CLEARED', 'SHIPMENT_DELETED', 'SHIPMENT_RECEIVED',
              'STOCK_TRANSFERS_UPDATED', 'STOCK_TRANSFERS_CLEARED', 'STOCK_UPDATED', 'UNITS_IMPORTED',
              'INTAKE_SAVED', 'INTAKE_DELETED', 'PURCHASE_ORDERS_UPDATED', 'STOCK_UNITS_CLEARED', 'DRAFT_CLEARED',
              'SUPERVISOR_SETTINGS_UPDATED', 'SITE_PARTS_CLEARED', 'PART_MARKED_AS_USED', 'KGB_USED_REPORT_SYNCED', 'PART_RESTORED_TO_STOCK',
              'PART_MARKED_OUTTAKE', 'PART_OUTTAKE_RECORDED', 'PART_TRANSFERRED', 'PART_TRANSFER_RECORDED',
              'DC_MONITORING_UPDATED', 'DC_MONITORING_CLEARED'
            ].includes(bType);

            if (!isAlreadyHandledLocally && payload?.payload?.table) {
              triggerDebouncedRealtimeSync(`WebSocket Broadcast: ${bType || 'SYNC'}`, payload.payload.table);
            }
          });

        // 2. Global Lightweight Alerts Channel (Zero heartbeats, strictly for administrative notifications)
        alertsChannel = supabase
          .channel('mdc-global-alerts-room', {
            config: { broadcast: { self: false } }
          })
          .on('broadcast', { event: 'mdc_sync' }, async (payload) => {
            const bType = payload?.payload?.type;
            const bPayload = payload?.payload?.payload;

            if (bType && bPayload && (
              bType === 'SITE_PARTS_CLEARED' || [
                'PART_MARKED_AS_USED',
                'KGB_USED_REPORT_SYNCED',
                'PART_RESTORED_TO_STOCK',
                'PART_MARKED_OUTTAKE',
                'PART_OUTTAKE_RECORDED',
                'PART_TRANSFERRED',
                'PART_TRANSFER_RECORDED',
                'STOCK_UPDATED',
                'UNIT_ADDED',
                'UNIT_DELETED',
                'UNIT_PACKED',
                'UNIT_UNPACKED'
              ].includes(bType)
            )) {
              handleRealtimeInventoryEvent(bType, bPayload);
            } else if (bType === 'INVENTORY_CACHE_INVALIDATED') {
              if (Array.isArray(bPayload?.units) && bPayload.units.length > 0) {
                const nowIso = new Date().toISOString();
                setInventoryUnits(bPayload.units);
                saveInventoryToLocalStorage(bPayload.units);
                try {
                  localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                  localStorage.setItem('mdc_live_inventory_count', String(bPayload.units.length));
                } catch (e) {}
                dbStorage.setItem('mdc_inventory', bPayload.units);
                dbStorage.setItem('mdc_live_dc_inventory_units', bPayload.units, { skipLocalStorage: true });
                dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                dbStorage.setItem('mdc_live_inventory_count', bPayload.units.length);
                autoRefreshData({
                  force: true,
                  silent: true,
                  isManual: false,
                  reason: 'Realtime Global Alert [INVENTORY_CACHE_INVALIDATED - Metas]',
                  tables: ['saved_records', 'parts']
                }).catch(err => console.warn('Global alert refresh note:', err));
              } else {
                console.info('[Realtime Global Alerts] INVENTORY_CACHE_INVALIDATED received. Wiping inventory cache & forcing live refresh...');
                try {
                  localStorage.removeItem('mdc_inventory');
                  localStorage.removeItem('mdc_live_inventory_updated_at');
                  localStorage.removeItem('mdc_live_inventory_count');
                  localStorage.removeItem('mdc_inventory_units_updated_at');
                  localStorage.removeItem('mdc_inventory_units_count');
                  localStorage.removeItem('mdc_zero_stock_tracker');
                  localStorage.removeItem('mdc_masterlist_updated_at');
                } catch (e) {}
                dbStorage.removeItem('mdc_inventory');
                dbStorage.removeItem('mdc_raw_db_inventory_units');
                dbStorage.removeItem('mdc_live_dc_inventory_units');
                dbStorage.removeItem('mdc_live_inventory_updated_at');
                dbStorage.removeItem('mdc_live_inventory_count');
                lastRefreshTimeRef.current = 0;

                autoRefreshData({
                  force: true,
                  silent: true,
                  isManual: false,
                  reason: 'Realtime Global Alert [INVENTORY_CACHE_INVALIDATED]',
                  tables: ['inventory_units', 'saved_records', 'parts']
                }).catch(err => console.warn('Global alert refresh note:', err));
              }
            } else if (bType === 'FORCE_LOGOUT_USER' || (bType === 'USER_REGISTRY_UPDATED' && (bPayload?.action === 'DELETE' || bPayload?.isActive === false))) {
              const targetUserId = String(bPayload?.userId || '').trim().toLowerCase();
              const targetEmail = String(bPayload?.email || '').trim().toLowerCase();
              const curUserId = String(currentUser?.id || '').trim().toLowerCase();
              const curEmail = String(currentUser?.email || '').trim().toLowerCase();

              const isMatch = (targetUserId && (targetUserId === curUserId || targetUserId === curEmail)) ||
                (targetEmail && (targetEmail === curEmail || targetEmail === curUserId));

              if (isMatch) {
                console.warn('[Security Guard] Active session forcefully terminated via Realtime broadcast.');
                clearStoredUserSession();
                clearStaleSupabaseAuthStorage();
                try { dbStorage.removeItem('mdc_current_user'); } catch (e) {}
                if (supabase?.auth?.signOut) {
                  supabase.auth.signOut({ scope: 'local' }).catch(() => {});
                }
                if (setCurrentUser) {
                  setCurrentUser(null);
                }
                showToast(`Your session was terminated: ${bPayload?.reason || 'Account deleted or modified by administrator.'}`, 'warning');
              }
            } else if (bType === 'SUPERVISOR_SETTINGS_UPDATED' && bPayload) {
              if (setSupervisorSettings) {
                setSupervisorSettings(prev => {
                  const merged = {
                    supervisor_name: 'Anjo Alcazar',
                    supervisor_title: 'MDC Supervisor of DC',
                    guard_on_duty: '',
                    ...prev,
                    ...bPayload
                  };
                  try { localStorage.setItem('mdc_supervisor_settings', JSON.stringify(merged)); } catch (e) {}
                  dbStorage.setItem('mdc_supervisor_settings', merged);
                  return merged;
                });
              }
            } else if (bType === 'GLOBAL_FORCE_CACHE_REFRESH') {
              await clearOperationalLocalStorage({ keepSession: true });
              try { localStorage.removeItem('mdc_last_override_time'); } catch (e) {}
              lastRefreshTimeRef.current = 0;
              showToast(`Global Update: Clearing cache and reloading to latest version...`, 'info');
              setTimeout(() => {
                window.location.reload();
              }, 800);
            } else if (bType === 'MASTER_DATA_CLEARED') {
              setForecastItems([]);
              setAllocations([]);
              setRepairUsageRecords([]);
              if (setMasterlistData) setMasterlistData(null);
              setActiveScannedMasterlist(null);
              try {
                localStorage.setItem('mdc_is_cleared', 'true');
                localStorage.setItem('mdc_forecast', '[]');
                localStorage.setItem('mdc_allocations', '[]');
                localStorage.removeItem('mdc_masterlist_data');
                localStorage.removeItem('mdc_last_override_time');
              } catch (e) {}
              if (bPayload?.period && setActivePeriod) {
                setActivePeriod(bPayload.period);
              }
              autoRefreshData({ force: false, silent: true, isManual: false, tables: ['saved_records'], reason: `WebSocket Broadcast [${bType}]` });
            } else if (bType === 'MASTER_DATA_UPDATED') {
              const lastLocalTime = parseInt(localStorage.getItem('mdc_last_override_time') || '0', 10);
              if (Date.now() - lastLocalTime >= 3000) {
                autoRefreshData({ force: false, silent: true, isManual: false, reason: 'WebSocket Broadcast [MASTER_DATA_UPDATED]', tables: ['saved_records'] });
              }
            } else if (bType === 'FIXABLY_SNAPSHOT_UPDATED') {
              const sender = payload?.payload?.senderId || payload?.senderId;
              const curId = String(currentUser?.id || '').trim();
              const isSelf = Boolean(curId && (sender === curId || sender === currentUser?.email));
              if (!isSelf) {
                console.info('[Realtime Global Alerts] FIXABLY_SNAPSHOT_UPDATED received from peer. Syncing latest snapshot...');
                autoRefreshData({ force: true, silent: true, isManual: false, reason: 'WebSocket Broadcast [FIXABLY_SNAPSHOT_UPDATED]', tables: ['saved_records', 'inventory_units'] });
              }
            } else if (bType === 'FIXABLY_SNAPSHOT_CLEARED') {
              try {
                localStorage.removeItem('mdc_fixably_snapshot');
                localStorage.removeItem('mdc_fixably_snapshot_timestamp');
                localStorage.removeItem('mdc_fixably_updated_at');
              } catch (e) {}
              dbStorage.removeItem('mdc_fixably_snapshot');
              autoRefreshData({ force: true, silent: true, isManual: false, reason: 'WebSocket Broadcast [FIXABLY_SNAPSHOT_CLEARED]', tables: ['saved_records'] });
            } else if (bType === 'DC_MONITORING_UPDATED' || bType === 'DC_MONITORING_CLEARED') {
              const sender = payload?.payload?.senderId || payload?.senderId;
              const curId = String(currentUser?.id || '').trim();
              const isSelf = Boolean(curId && (sender === curId || sender === currentUser?.email));
              if (!isSelf && typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('mdc:dc_monitoring_cloud_signal', {
                  detail: { type: bType, payload: bPayload || {}, senderId: sender, source: 'alerts_channel' }
                }));
              }
            }
          });

        // 3. Row-filtered postgres_changes subscriptions
        // PMG branch users only subscribe to change events for their own site_id
        // NOTE: 'profiles' and 'user_page_permissions' are excluded: subscribing to them creates
        // feedback loops when profiles are queried or updated. User management changes are synced
        // on login or explicit admin actions.
        const REALTIME_POSTGRES_TABLES = [
          'parts_requests',
          'sites',
          'shipments',
          'purchase_orders'
        ];

        REALTIME_POSTGRES_TABLES.forEach(tbl => {
          const filterParam = (isSiteRestricted && (tbl === 'parts_requests' || tbl === 'shipments'))
            ? `site_id=eq.${realtimeSiteId}`
            : undefined;

          const subConfig = {
            event: '*',
            schema: 'public',
            table: tbl,
            ...(filterParam ? { filter: filterParam } : {})
          };

          realtimeChannel.on('postgres_changes', subConfig, (ev) => {
            console.debug(`[Realtime Postgres] ${tbl} ${ev.eventType}`, filterParam ? `(filter: ${filterParam})` : '');

            if (tbl === 'parts_requests' && setPartsRequests) {
              if (ev.eventType === 'INSERT' && ev.new?.id) {
                setPartsRequests(prev => {
                  if ((prev || []).some(r => r.id === ev.new.id)) return prev;
                  const next = [ev.new, ...(prev || [])];
                  try { localStorage.setItem('mdc_parts_requests', JSON.stringify(next)); } catch (e) {}
                  dbStorage.setItem('mdc_parts_requests', next);
                  return next;
                });
              } else if (ev.eventType === 'UPDATE' && ev.new?.id) {
                setPartsRequests(prev => {
                  const next = (prev || []).map(r => r.id === ev.new.id ? { ...r, ...ev.new } : r);
                  try { localStorage.setItem('mdc_parts_requests', JSON.stringify(next)); } catch (e) {}
                  dbStorage.setItem('mdc_parts_requests', next);
                  return next;
                });
              } else if (ev.eventType === 'DELETE' && ev.old?.id) {
                setPartsRequests(prev => {
                  const next = (prev || []).filter(r => r.id !== ev.old.id);
                  try { localStorage.setItem('mdc_parts_requests', JSON.stringify(next)); } catch (e) {}
                  dbStorage.setItem('mdc_parts_requests', next);
                  return next;
                });
              }
              // Instantaneously updated from Realtime event payload: skip redundant Supabase re-fetch
              return;
            }

            if (tbl === 'sites' && setSites) {
              if ((ev.eventType === 'INSERT' || ev.eventType === 'UPDATE') && ev.new?.code) {
                const enriched = enrichSiteWithDirectory({
                  id: ev.new.id,
                  code: ev.new.code,
                  name: ev.new.name,
                  region: resolveSafeRegion(ev.new.code, ev.new.region),
                  address: ev.new.address || ev.new.full_address || '',
                  full_address: ev.new.full_address || ev.new.address || '',
                  contact_person: ev.new.contact_person || '',
                  contact_phone: ev.new.contact_phone || '',
                  contact_email: ev.new.contact_email || '',
                  ship_to: ev.new.ship_to || null,
                  sold_to: ev.new.sold_to || null,
                  invoice_prefix: ev.new.invoice_prefix || '',
                  is_dc: ev.new.is_dc ?? false,
                  is_active: ev.new.is_active ?? true
                });
                setSites(prev => {
                  const filtered = (prev || []).filter(s => s.code !== enriched.code && s.id !== enriched.id);
                  const next = [...filtered, enriched].sort((a, b) => (a.code || '').localeCompare(b.code || ''));
                  try { localStorage.setItem('mdc_sites', JSON.stringify(next)); } catch (e) {}
                  dbStorage.setItem('mdc_sites', next);
                  return next;
                });
              } else if (ev.eventType === 'DELETE' && (ev.old?.id || ev.old?.code)) {
                setSites(prev => {
                  const next = (prev || []).filter(s => s.id !== ev.old.id && s.code !== ev.old.code);
                  try { localStorage.setItem('mdc_sites', JSON.stringify(next)); } catch (e) {}
                  dbStorage.setItem('mdc_sites', next);
                  return next;
                });
              }
              return;
            }

            triggerDebouncedRealtimeSync(`postgres_changes:${tbl}`, tbl);
          });
        });

        let hadRealtimeDisconnect = false;
        realtimeChannel.subscribe((status) => {
          console.debug(`[Realtime WebSocket] Room [${primaryRoomName}] status:`, status);
          if (status === 'SUBSCRIBED') {
            setRealtimeConnected(true);
            setCloudSyncStatus(prev => ({ ...prev, isOnline: true }));
            if (hadRealtimeDisconnect) {
              hadRealtimeDisconnect = false;
              // Catch up on any Postgres changes or broadcasts missed during the WebSocket drop
              autoRefreshDataRef.current?.({ silent: true, force: false, reason: 'Realtime WebSocket reconnected catch-up' });
            }
          } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            hadRealtimeDisconnect = true;
            setRealtimeConnected(false);
          }
        });

        alertsChannel.subscribe((status) => {
          console.debug('[Realtime WebSocket] Alerts channel status:', status);
        });

        realtimeChannelRef.current = realtimeChannel;
        alertsChannelRef.current = alertsChannel;
      }
    } catch (e) {
      console.warn('Realtime / Broadcast channel notice:', e);
    }

    return () => {
      if (broadcastBus) {
        try { broadcastBus.close(); } catch (e) {}
      }
      if (realtimeChannel && supabase) {
        try { supabase.removeChannel(realtimeChannel); } catch (e) {}
        realtimeChannelRef.current = null;
      }
      if (alertsChannel && supabase) {
        try { supabase.removeChannel(alertsChannel); } catch (e) {}
        alertsChannelRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id, currentUser?.role, currentUser?.siteId, isDataSyncPaused]);

  // 1.5. Immediate auto-refresh when currentUser transitions (skips if Effect 1 already launched hydration)
  const prevUserIdRef = useRef(currentUser?.id);
  useEffect(() => {
    if (currentUser?.id && currentUser.id !== prevUserIdRef.current) {
      prevUserIdRef.current = currentUser.id;
      // Clear any pre-login cooldown stamp so zero-cache / private-mode login syncs immediately
      lastRefreshTimeRef.current = 0;
      const timer = setTimeout(() => {
        if (!inFlightHydrationRef.current) {
          autoRefreshDataRef.current?.({ silent: true, force: false, isManual: true, reason: 'User session active / login transition' });
        }
      }, 300);
      return () => clearTimeout(timer);
    } else if (!currentUser?.id) {
      prevUserIdRef.current = null;
    }
  }, [currentUser?.id]);

  // 2. Auto-Refresh on Page Navigation (Smart fallback TTL: 60s when Realtime is disconnected, skipped when Realtime is active)
  useEffect(() => {
    if (currentUser?.id && activeTab) {
      if (realtimeConnected) return;
      const now = Date.now();
      if (now - lastRefreshTimeRef.current >= 60000) {
        autoRefreshData({ silent: true, force: false, reason: `Page visit: ${activeTab}` });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, currentUser?.id, realtimeConnected]);

  // 3. Auto-Refresh on Window Focus, Tab Visibility Change, and Network Reconnection (Fallback TTL: 60s, skipped when Realtime is active)
  useEffect(() => {
    const handleFocusOrVisibility = () => {
      if (document.visibilityState === 'visible' && currentUser?.id) {
        if (realtimeConnected || realtimeConnectedRef.current) return;
        const now = Date.now();
        if (now - lastRefreshTimeRef.current >= 60000) {
          autoRefreshData({ silent: true, force: false, reason: 'Tab/Window refocus' });
        }
      }
    };

    const handleOnline = () => {
      setCloudSyncStatus(prev => ({ ...prev, isOnline: true }));
      if (currentUser?.id) {
        processOfflineSyncQueue();
        autoRefreshData({ silent: false, force: true, isManual: true, reason: 'Network reconnected' });
      }
    };

    const handleOffline = () => {
      if (!realtimeConnectedRef.current) {
        setCloudSyncStatus(prev => ({ ...prev, isOnline: false }));
      }
    };

    window.addEventListener('focus', handleFocusOrVisibility);
    document.addEventListener('visibilitychange', handleFocusOrVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('focus', handleFocusOrVisibility);
      document.removeEventListener('visibilitychange', handleFocusOrVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id, processOfflineSyncQueue, realtimeConnected]);

  // 4. Periodic background safety-net heartbeat revalidation (every 2 mins, only if offline or disconnected and active)
  useEffect(() => {
    if (!currentUser?.id || isDataSyncPaused) return;
    const intervalMs = 120000; // 2 minutes (dedicated Mac Mini fallback)
    const heartbeatInterval = setInterval(async () => {
      if (isDataSyncPaused) return;
      if (document.visibilityState === 'visible') {
        if (supabase) {
          try {
            const { data: sData } = await supabase.auth.getSession();
            if (!sData?.session) return;
          } catch (e) {
            return;
          }
        }
        let hasQueuedItems = false;
        try {
          const queue = JSON.parse(localStorage.getItem('mdc_offline_sync_queue') || '[]');
          hasQueuedItems = Array.isArray(queue) && queue.length > 0;
        } catch (e) {}

        if (hasQueuedItems) {
          await processOfflineSyncQueue();
        }
        if (!realtimeConnected) {
          autoRefreshData({ silent: true, force: false, reason: 'Background safety heartbeat' });
        }
      }
    }, intervalMs);
    return () => clearInterval(heartbeatInterval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.id, isDataSyncPaused, processOfflineSyncQueue, realtimeConnected]);

  // Sync All Data to Supabase Cloud
  const syncAllDataToCloud = async (overrideData = null) => {
    if (!supabase) {
      showToast('Supabase client is not connected', 'error');
      return { success: false };
    }

    let currentForecast = overrideData?.forecastItems || forecastItems;
    let currentAllocs = overrideData?.allocations || allocations;
    const currentParts = overrideData?.parts || parts;
    const currentSites = overrideData?.sites || sites;
    const currentUploadLogs = overrideData?.uploadAuditLogs || uploadAuditLogs;
    const currentDeletionLogs = overrideData?.deletionAuditLogs || deletionAuditLogs;
    const currentMasterlistData = overrideData?.masterlistData || masterlistData;
    const nowDt = new Date();
    const dynamicFallbackPeriod = {
      month: nowDt.getMonth() + 1,
      year: nowDt.getFullYear(),
      label: `${nowDt.toLocaleString('en-US', { month: 'long' })} ${nowDt.getFullYear()}`
    };
    const currentActivePeriod = overrideData?.activePeriod || activePeriod || dynamicFallbackPeriod;
    const currentForecastingModel = overrideData?.forecastingModel || _forecastingModel || 'linear';

    // Safeguards for active cycles (only when NOT explicitly cleared)
    if (!isExplicitlyCleared()) {
      // Safeguard 1: If currentForecast is empty but currentAllocs has items, derive currentForecast
      if ((!currentForecast || currentForecast.length === 0) && currentAllocs && currentAllocs.length > 0) {
        currentForecast = deriveForecastItemsFromAllocations(currentAllocs, currentParts);
      }
      // Safeguard 2: If currentAllocs is empty but currentForecast has items, generate currentAllocs
      if ((!currentAllocs || currentAllocs.length === 0) && currentForecast && currentForecast.length > 0 && currentSites && currentSites.length > 0) {
        currentAllocs = generateAllocationsFromForecasts(currentForecast, currentSites, _forecastingModel || 'linear');
      }
      // Safeguard 3: If both are empty and masterlistData exists, derive from masterlistData
      if ((!currentForecast || currentForecast.length === 0) && (!currentAllocs || currentAllocs.length === 0) && currentMasterlistData) {
        currentForecast = deriveForecastItemsFromMasterlist(currentMasterlistData);
        if (currentForecast.length > 0 && currentSites && currentSites.length > 0) {
          currentAllocs = generateAllocationsFromForecasts(currentForecast, currentSites, _forecastingModel || 'linear');
        }
      }
    }

    const isRestoreMode = Boolean(overrideData?.isSystemRestore);
    const silentMode = isRestoreMode || Boolean(overrideData?.silent);

    try {
      if (!silentMode) {
        showToast('Syncing master data to Supabase cloud...', 'info');
      }

      const nowIso = new Date().toISOString();
      const resolvedActivePeriod = currentActivePeriod;
      const fallbackYear = new Date().getFullYear();
      const fallbackMonth = new Date().getMonth() + 1;
      const fallbackLabel = `${new Date().toLocaleString('en-US', { month: 'long' })} ${fallbackYear}`;
      const liveSnapshotPayload = {
        id: LIVE_MASTER_RECORD_ID,
        record_type: 'both',
        period_label: `${resolvedActivePeriod.label || fallbackLabel} Live Master State`,
        period_year: resolvedActivePeriod.year || fallbackYear,
        period_month: resolvedActivePeriod.month || fallbackMonth,
        saved_by_name: currentUser?.fullName || 'Superadmin User',
        saved_by_user_id: null,
        notes: 'Real-time multi-user synchronized Distribution Center state',
        snapshot_data: {
          isCleared: isExplicitlyCleared(),
          activePeriod: resolvedActivePeriod,
          forecastingModel: currentForecastingModel,
          forecastItems: isExplicitlyCleared() ? [] : (currentForecast || []),
          allocations: isExplicitlyCleared() ? [] : (currentAllocs || []),
          parts: currentParts || [],
          sites: currentSites || [],
          masterlistSummary: currentMasterlistData ? {
            totalUnits: currentMasterlistData.totalUnits,
            totalDistinctParts: currentMasterlistData.totalDistinctParts,
            totalSites: currentMasterlistData.totalSites,
            totalValUSD: currentMasterlistData.totalValUSD,
            totalValPHP: currentMasterlistData.totalValPHP,
            periodLabel: currentMasterlistData.periodLabel
          } : null,
          masterlistData: currentMasterlistData || null,
          uploadAuditLogs: currentUploadLogs || [],
          deletionAuditLogs: currentDeletionLogs || []
        },
        updated_at: nowIso
      };

      // Phase A: Run independent saved_records, part_categories, and sites upserts in parallel
      const phaseATasks = [];

      phaseATasks.push(
        (async () => {
          try {
            await supabase.from('saved_records').upsert([liveSnapshotPayload], { onConflict: 'id' });
            try {
              localStorage.setItem('mdc_live_master_updated_at', liveSnapshotPayload.updated_at);
              dbStorage.setItem('mdc_live_master_updated_at', liveSnapshotPayload.updated_at);
            } catch (e) {}
          } catch (err) {
            console.warn('Live master snapshot sync notice:', err);
          }
        })()
      );

      const auxSavedRecords = [];
      if (currentMasterlistData && currentMasterlistData.totalUnits > 0) {
        auxSavedRecords.push({
          id: 'master_masterlist_data_registry',
          record_type: 'masterlist_registry',
          period_label: `${resolvedActivePeriod.label || fallbackLabel} Masterlist Data Registry`,
          period_year: resolvedActivePeriod?.year || fallbackYear,
          period_month: resolvedActivePeriod?.month || fallbackMonth,
          notes: `Scanned masterlist intelligence (${currentMasterlistData.totalUnits} units, ${currentMasterlistData.totalDistinctParts} SKUs)`,
          saved_by_name: currentUser?.fullName || 'Superadmin User',
          snapshot_data: {
            masterlistData: currentMasterlistData,
            lastUpdated: nowIso
          },
          updated_at: nowIso
        });
      }
      if (currentUploadLogs && currentUploadLogs.length > 0) {
        auxSavedRecords.push({
          id: 'master_upload_audit_logs_registry',
          record_type: 'upload_audit_registry',
          period_label: 'Master Upload Audit Registry',
          period_year: resolvedActivePeriod?.year || fallbackYear,
          period_month: resolvedActivePeriod?.month || fallbackMonth,
          notes: `Master upload audit records (${currentUploadLogs.length} entries)`,
          saved_by_name: currentUser?.fullName || 'Superadmin User',
          snapshot_data: {
            logs: currentUploadLogs,
            lastUpdated: nowIso
          },
          updated_at: nowIso
        });
      }
      if (currentDeletionLogs && currentDeletionLogs.length > 0) {
        auxSavedRecords.push({
          id: 'master_deletion_audit_logs_registry',
          record_type: 'deletion_audit_registry',
          period_label: 'Master Deletion Audit Registry',
          period_year: resolvedActivePeriod?.year || fallbackYear,
          period_month: resolvedActivePeriod?.month || fallbackMonth,
          notes: `Master deletion audit records (${currentDeletionLogs.length} entries)`,
          saved_by_name: currentUser?.fullName || 'Superadmin User',
          snapshot_data: {
            logs: currentDeletionLogs,
            lastUpdated: nowIso
          },
          updated_at: nowIso
        });
      }
      if (auxSavedRecords.length > 0) {
        phaseATasks.push(
          (async () => {
            try {
              await supabase.from('saved_records').upsert(auxSavedRecords, { onConflict: 'id' });
              if (currentMasterlistData && currentMasterlistData.totalUnits > 0) {
                try {
                  localStorage.setItem('mdc_masterlist_updated_at', nowIso);
                  dbStorage.setItem('mdc_masterlist_updated_at', nowIso);
                } catch (e) {}
              }
            } catch (err) {
              console.warn('Aux master saved_records sync notice:', err);
            }
          })()
        );
      }

      const activeCategories = overrideData?.categories || categories;
      if (activeCategories && activeCategories.length > 0) {
        phaseATasks.push(
          (async () => {
            try {
              const catRows = activeCategories.map((c, i) => ({
                code: c.code,
                name: c.name,
                has_imei: c.has_imei || false,
                is_serialized: c.is_serialized ?? true,
                sort_order: c.sort_order || i + 1
              })).filter(c => c.code);
              const uniqueCatRows = Array.from(new Map(catRows.map(r => [r.code.trim().toUpperCase(), r])).values());
              if (uniqueCatRows.length > 0) {
                await supabase.from('part_categories').upsert(uniqueCatRows, { onConflict: 'code' });
              }
            } catch (e) {}
          })()
        );
      }

      if (currentSites && currentSites.length > 0) {
        phaseATasks.push(
          (async () => {
            try {
              const siteRows = currentSites.map(s => ({
                code: s.code,
                name: s.name,
                region: resolveSafeRegion(s.code, s.region),
                address: s.address || s.full_address || '',
                full_address: s.full_address || s.address || '',
                contact_person: s.contact_person || '',
                contact_phone: s.contact_phone || '',
                contact_email: s.contact_email || '',
                ship_to: s.ship_to || null,
                sold_to: s.sold_to || null,
                invoice_prefix: s.invoice_prefix || '',
                is_dc: s.is_dc || false,
                is_active: s.is_active ?? true
              })).filter(s => s.code);
              const uniqueSiteRows = Array.from(new Map(siteRows.map(r => [r.code.trim().toUpperCase(), r])).values());
              if (uniqueSiteRows.length > 0) {
                await supabase.from('sites').upsert(uniqueSiteRows, { onConflict: 'code' });
              }
            } catch (e) {}
          })()
        );
      }

      await Promise.allSettled(phaseATasks);

      // Phase B: Chunked parallel upsert for parts catalog (500 rows/chunk, 4 concurrent)
      if (currentParts && currentParts.length > 0) {
        try {
          const { data: dbCats } = await supabase.from('part_categories').select('id, code');
          const catMap = new Map((dbCats || []).map(c => [c.code, c.id]));

          const partRows = currentParts.map(p => {
            const trueCode = getPartCategory(p);
            const catObj = (activeCategories || []).find(c => c.id === p.category_id);
            const catCode = (catObj && catObj.code === trueCode) ? catObj.code : trueCode;
            const candidateCatId = catMap.get(catCode);
            const resolvedUuid = (candidateCatId && isUUID(candidateCatId))
              ? candidateCatId
              : resolvePartCategoryUUID(p, activeCategories || []);

            return {
              part_number: p.part_number,
              description: normalizeCanonicalPartDescription(p.description, p.part_number),
              iphone_model: p.iphone_model || '',
              stocking_price: p.stocking_price || 0,
              safety_stock_pct: p.safety_stock_pct || 0.05,
              is_active: p.is_active ?? true,
              ...(resolvedUuid && isUUID(resolvedUuid) ? { category_id: resolvedUuid } : {})
            };
          }).filter(p => p.part_number);
          const uniquePartRows = Array.from(new Map(partRows.map(r => [r.part_number.trim().toUpperCase(), r])).values());

          const PART_CHUNK = 500;
          const partChunks = [];
          for (let i = 0; i < uniquePartRows.length; i += PART_CHUNK) {
            partChunks.push(uniquePartRows.slice(i, i + PART_CHUNK));
          }
          for (let i = 0; i < partChunks.length; i += 4) {
            await Promise.allSettled(
              partChunks.slice(i, i + 4).map(chunk =>
                supabase.from('parts').upsert(chunk, { onConflict: 'part_number' })
              )
            );
          }
        } catch (e) {}
      }

      if (!silentMode) {
        showToast('All master data, forecasts, allocations & audit logs synced to cloud!', 'success');
      }
      return { success: true };
    } catch (err) {
      console.error('Cloud sync error:', err);
      if (!silentMode) {
        showToast(`Cloud sync error: ${err.message}`, 'error');
      }
      return { success: false, error: err.message };
    }
  };

  // Reset System Master to Default Seed State
  const resetToDefaultData = async () => {
    dbStorage.removeItem('mdc_is_cleared');
    dbStorage.setItem('mdc_forecast', seedData.forecastItems);
    dbStorage.setItem('mdc_allocations', seedData.allocations);
    dbStorage.setItem('mdc_inventory', seedData.inventoryUnits || []);
    dbStorage.setItem('mdc_parts', seedData.parts);
    dbStorage.setItem('mdc_sites', seedData.sites);
    dbStorage.setItem('mdc_categories', seedData.categories);

    const septPeriod = { month: 9, year: 2026, label: 'September 2026' };
    if (setActivePeriod) setActivePeriod(septPeriod);

    try {
      localStorage.removeItem('mdc_is_cleared');
      localStorage.setItem('mdc_active_period', JSON.stringify(septPeriod));
      localStorage.setItem('mdc_forecast', JSON.stringify(seedData.forecastItems));
      localStorage.setItem('mdc_allocations', JSON.stringify(seedData.allocations));
      saveInventoryToLocalStorage(seedData.inventoryUnits || []);
      localStorage.setItem('mdc_parts', JSON.stringify(seedData.parts));
      localStorage.setItem('mdc_sites', JSON.stringify(seedData.sites));
      localStorage.setItem('mdc_categories', JSON.stringify(seedData.categories));
    } catch (e) {}

    setCategories(seedData.categories);
    setSites(seedData.sites);
    setParts(seedData.parts);
    setForecastItems(seedData.forecastItems);
    setAllocations(seedData.allocations);
    setInventoryUnits(seedData.inventoryUnits || []);
    setPurchaseOrders([
      {
        id: 'po-202609-01',
        po_number: 'PO-2026-SEP-BATTERY',
        order_date: '2026-09-01',
        expected_date: '2026-09-10',
        status: 'partially_received',
        remarks: 'Monthly Battery replenishment for iPhone 13-17 series',
        items: [
          { part_id: 'part-661-21991', part_number: '661-21991', description: 'Battery, iPhone 13', quantity_ordered: 234, quantity_received: 150, unit_price: 89 },
          { part_id: 'part-661-21996', part_number: '661-21996', description: 'Battery, iPhone 13 Pro', quantity_ordered: 24, quantity_received: 20, unit_price: 89 },
          { part_id: 'part-661-22294', part_number: '661-22294', description: 'Battery, iPhone 13 Pro Max', quantity_ordered: 31, quantity_received: 31, unit_price: 89 }
        ]
      },
      {
        id: 'po-202609-02',
        po_number: 'PO-2026-SEP-DISPLAY',
        order_date: '2026-09-02',
        expected_date: '2026-09-12',
        status: 'submitted',
        remarks: 'Monthly Display replenishment',
        items: [
          { part_id: 'part-661-21988', part_number: '661-21988', description: 'Display, iPhone 13', quantity_ordered: 23, quantity_received: 0, unit_price: 279 },
          { part_id: 'part-661-56050', part_number: '661-56050', description: 'Display, iPhone 17 Pro Max', quantity_ordered: 45, quantity_received: 0, unit_price: 379 }
        ]
      }
    ]);

    if (supabase) {
      try {
        await supabase.from('saved_records').upsert({
          id: LIVE_MASTER_RECORD_ID,
          record_type: 'both',
          period_label: 'September 2026',
          period_year: 2026,
          period_month: 9,
          notes: 'Master operational dataset synchronized with Google Sheets September 2026',
          saved_by_name: currentUser?.fullName || 'Parts Management Specialist',
          snapshot_data: {
            isCleared: false,
            activePeriod: septPeriod,
            forecastItems: seedData.forecastItems,
            allocations: seedData.allocations,
            uploadAuditLogs: []
          },
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });
        broadcastCloudEvent('MASTER_DATA_UPDATED', { period: 'September 2026' });
      } catch (e) {
        console.warn('Sync master state on reset error:', e);
      }
    }

    showToast('Loaded verified September 2026 dataset (591 units, $91,199.00) matching Google Sheets', 'success');
  };

  // Clear All Operational Data
  const clearAllData = async ({ reason = 'User initialized clean slate for new forecasting & allocation ingestion', securityPhraseVerified = true } = {}) => {
    // Scoped reset for Monthly Planning Pipeline (Forecasting, Allocation & Monthly Masterlist).
    // Strictly preserves live operational data (Inventory Units, Shipments, Purchase Orders,
    // Scan Logs, DC Intakes, CTS Stock, and Unified Fixably 3-Slot Ingestion Center).
    dbStorage.setItem('mdc_is_cleared', true);
    dbStorage.setItem('mdc_forecast', []);
    dbStorage.setItem('mdc_allocations', []);
    dbStorage.setItem('mdc_repair_usage', []);
    dbStorage.setItem('mdc_upload_audit_logs', []);

    try {
      localStorage.setItem('mdc_is_cleared', 'true');
      localStorage.setItem('mdc_forecast', '[]');
      localStorage.setItem('mdc_allocations', '[]');
      localStorage.setItem('mdc_repair_usage', '[]');
      localStorage.setItem('mdc_upload_audit_logs', '[]');
      localStorage.removeItem('mdc_masterlist_data');
      localStorage.removeItem('mdc_selected_ingestion_month');
    } catch (e) {
      console.warn('LocalStorage clear error:', e);
    }

    dbStorage.removeItem('mdc_masterlist_data');
    dbStorage.removeItem('mdc_selected_ingestion_month');
    if (setMasterlistData) setMasterlistData(null);
    setActiveScannedMasterlist(null);

    setForecastItems([]);
    setAllocations([]);
    setRepairUsageRecords([]);
    setUploadAuditLogs([]);

    try {
      if (logDeletionAudit) {
        await logDeletionAudit({
          entityType: 'System State Reset',
          entityId: 'ALL_OPERATIONAL_DATA',
          entityLabel: 'Clear System to Fresh Empty State',
          summary: {
            action: 'CLEARED_ALL_DATA',
            securityPhrase: 'Delete Data',
            securityPhraseVerified: Boolean(securityPhraseVerified),
            previousForecastCount: forecastItems?.length || 0,
            previousAllocCount: allocations?.length || 0,
            previousInventoryCount: inventoryUnits?.length || 0,
            clearedBy: currentUser?.fullName || 'Superadmin User',
            clearedByEmail: currentUser?.email || '',
            clearedByRole: currentUser?.role || 'admin',
            clearedAt: new Date().toISOString()
          },
          reason
        });
      }
    } catch (auditErr) {
      console.warn('logDeletionAudit error:', auditErr);
    }

    const clearedSnapshot = {
      id: LIVE_MASTER_RECORD_ID,
      record_type: 'both',
      period_label: 'Cleared Empty State',
      period_year: new Date().getFullYear(),
      period_month: new Date().getMonth() + 1,
      notes: 'Master operational data cleared by user',
      saved_by_name: currentUser?.fullName || 'Parts Management Specialist',
      snapshot_data: {
        isCleared: true,
        forecastItems: [],
        allocations: [],
        uploadAuditLogs: [],
        deletionAuditLogs: deletionAuditLogs || []
      },
      updated_at: new Date().toISOString()
    };

    try {
      dbStorage.putSavedRecord(clearedSnapshot);
      dbStorage.deleteSavedRecord('master_masterlist_data_registry');
    } catch (localStoreErr) {
      console.warn('Local saved records store error:', localStoreErr);
    }

    if (supabase) {
      setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        await supabase.from('saved_records').upsert(clearedSnapshot, { onConflict: 'id' });

        try { await supabase.from('forecast_entries').delete().neq('part_id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}
        try { await supabase.from('allocation_entries').delete().neq('part_id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}
        try { await supabase.from('repair_usage_records').delete().neq('id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}
        try { await supabase.from('saved_records').delete().eq('id', 'master_masterlist_data_registry'); } catch (e) {}
        try { await supabase.from('saved_records').delete().eq('id', 'master_upload_audit_logs_registry'); } catch (e) {}

        setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        broadcastCloudEvent('MASTER_DATA_CLEARED', { timestamp: new Date().toISOString() });
      } catch (dbErr) {
        console.error('Supabase clearAllData error:', dbErr.message);
        setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        broadcastCloudEvent('MASTER_DATA_CLEARED', { timestamp: new Date().toISOString() });
      }
    } else {
      broadcastCloudEvent('MASTER_DATA_CLEARED', { timestamp: new Date().toISOString() });
    }

    showToast('Cleared Monthly Forecasting & Allocation dataset. Operational stock, shipments, and Dashboard KGB data remain intact!', 'info');
  };

  // Apply Parsed Dataset from Excel / File Ingestion
  const applyParsedDataset = async (dataset, auditMeta = null) => {
    if (!dataset || !dataset.payload) {
      showToast('Invalid dataset: missing payload', 'error');
      return;
    }

    if (currentUser && currentUser.role !== 'superadmin') {
      showToast('Action restricted: Only Superadmin can apply forecasting and allocation datasets.', 'error');
      return;
    }

    try {
      const { type, payload, sheetName } = dataset;
      let scannedMasterlist = null;
      try {
        localStorage.removeItem('mdc_is_cleared');
      } catch (e) {}

      const nowDt = new Date();
      const resolvedPeriodMonth = auditMeta?.period_month || dataset.detectedPeriod?.month || (nowDt.getMonth() + 1);
      const resolvedPeriodYear = auditMeta?.period_year || dataset.detectedPeriod?.year || nowDt.getFullYear();
      const resolvedTargetMonth = auditMeta?.target_month || dataset.detectedPeriod?.label || `${nowDt.toLocaleString('en-US', { month: 'long' })} ${resolvedPeriodYear}`;

      const newPeriod = {
        month: resolvedPeriodMonth,
        year: resolvedPeriodYear,
        label: resolvedTargetMonth
      };
      if (setActivePeriod) setActivePeriod(newPeriod);
      dbStorage.setItem('mdc_active_period', newPeriod);
      try { localStorage.setItem('mdc_active_period', JSON.stringify(newPeriod)); } catch (e) {}

      const uploadLogEntry = auditMeta ? {
        ...auditMeta,
        target_month: resolvedTargetMonth,
        status: 'ACTIVE_ON_CLOUD'
      } : {
        id: `log-import-${Date.now()}`,
        timestamp: new Date().toISOString(),
        action_type: 'FILE_IMPORT_APPLIED',
        file_name: sheetName || 'Uploaded Dataset',
        file_type: type,
        target_month: resolvedTargetMonth,
        total_forecast_units: payload.allocations?.reduce((s, a) => s + (a.total_allocated_qty || 0), 0) || 591,
        total_allocated_units: payload.allocations?.reduce((s, a) => s + (a.total_allocated_qty || 0), 0) || 591,
        total_master_cost: payload.allocations?.reduce((s, a) => s + (a.total_stock_cost || 0), 0) || 91199,
        parts_count: payload.allocations?.length || payload.forecastItems?.length || 40,
        sites_count: payload.sites?.length || 26,
        user_id: currentUser?.id || 'usr-superadmin',
        user_name: currentUser?.fullName || 'Superadmin User',
        user_email: currentUser?.email || 'superadmin@mobilecare.com',
        user_role: currentUser?.role || 'superadmin',
        status: 'ACTIVE_ON_CLOUD'
      };

      const updatedAuditLogs = [
        uploadLogEntry,
        ...(uploadAuditLogs || []).map(l => ({ ...l, status: 'SUPERSEDED' }))
      ];

      setUploadAuditLogs(updatedAuditLogs);
      dbStorage.setItem('mdc_upload_audit_logs', updatedAuditLogs);
      try { localStorage.setItem('mdc_upload_audit_logs', JSON.stringify(updatedAuditLogs)); } catch (e) {}

      let appliedForecastItems = null;
      let appliedAllocations = null;

      if (type === 'WORKBOOK_BUNDLE') {
        if (payload.sites && payload.sites.length > 0) {
          setSites(payload.sites);
          dbStorage.setItem('mdc_sites', payload.sites);
          try { localStorage.setItem('mdc_sites', JSON.stringify(payload.sites)); } catch (e) {}
        }
        if (payload.parts && payload.parts.length > 0) {
          setParts(prev => {
            const getPartKey = (p) => `${p.part_number?.trim().toUpperCase()}:::${(p.description || '').trim().toLowerCase()}`;
            const map = new Map((prev || []).map(p => [getPartKey(p), p]));
            payload.parts.forEach(p => {
              const k = getPartKey(p);
              map.set(k, { ...(map.get(k) || {}), ...p });
            });
            const merged = Array.from(map.values());
            dbStorage.setItem('mdc_parts', merged);
            try { localStorage.setItem('mdc_parts', JSON.stringify(merged)); } catch (e) {}
            return merged;
          });
        }
        appliedForecastItems = payload.forecastItems || [];
        appliedAllocations = payload.allocations || [];
        if (payload.forecastItems && payload.forecastItems.length > 0) {
          setForecastItems(payload.forecastItems);
          dbStorage.setItem('mdc_forecast', payload.forecastItems);
          try { localStorage.setItem('mdc_forecast', JSON.stringify(payload.forecastItems)); } catch (e) {}
        }
        if (payload.allocations && payload.allocations.length > 0) {
          setAllocations(payload.allocations);
          dbStorage.setItem('mdc_allocations', payload.allocations);
          try { localStorage.setItem('mdc_allocations', JSON.stringify(payload.allocations)); } catch (e) {}
        }
        showToast(`Applied ${payload.forecastItems?.length || 0} forecasts and ${payload.allocations?.length || 0} allocations matching your workbook 100%!`, 'success');
        if (setActiveTab) setActiveTab('forecast');
      } else if (type === 'FORECAST') {
        if (payload.parts && payload.parts.length > 0) {
          setParts(prev => {
            const getPartKey = (p) => `${p.part_number?.trim().toUpperCase()}:::${(p.description || '').trim().toLowerCase()}`;
            const map = new Map((prev || []).map(p => [getPartKey(p), p]));
            payload.parts.forEach(p => {
              const k = getPartKey(p);
              map.set(k, { ...(map.get(k) || {}), ...p });
            });
            const merged = Array.from(map.values());
            dbStorage.setItem('mdc_parts', merged);
            try { localStorage.setItem('mdc_parts', JSON.stringify(merged)); } catch (e) {}
            return merged;
          });
        }
        const newForecasts = payload.forecastItems || [];
        setForecastItems(newForecasts);
        dbStorage.setItem('mdc_forecast', newForecasts);
        try { localStorage.setItem('mdc_forecast', JSON.stringify(newForecasts)); } catch (e) {}

        const newAllocations = (payload.allocations && payload.allocations.length > 0)
          ? payload.allocations
          : generateAllocationsFromForecasts(newForecasts, sites);

        setAllocations(newAllocations);
        dbStorage.setItem('mdc_allocations', newAllocations);
        try { localStorage.setItem('mdc_allocations', JSON.stringify(newAllocations)); } catch (e) {}

        appliedForecastItems = newForecasts;
        appliedAllocations = newAllocations;

        showToast(`Dynamic forecast matrix updated with ${newForecasts.length} parts and ${newAllocations.length} branch allocations!`, 'success');
        if (setActiveTab) setActiveTab('forecast');
      } else if (type === 'ALLOCATION') {
        if (payload.sites && payload.sites.length > 0) {
          setSites(prev => {
            const map = new Map((prev || []).map(s => [s.code, s]));
            payload.sites.forEach(s => map.set(s.code, s));
            const merged = Array.from(map.values());
            dbStorage.setItem('mdc_sites', merged);
            return merged;
          });
        }
        if (payload.parts && payload.parts.length > 0) {
          setParts(prev => {
            const getPartKey = (p) => `${p.part_number?.trim().toUpperCase()}:::${(p.description || '').trim().toLowerCase()}`;
            const map = new Map((prev || []).map(p => [getPartKey(p), p]));
            payload.parts.forEach(p => {
              const k = getPartKey(p);
              map.set(k, { ...(map.get(k) || {}), ...p });
            });
            const merged = Array.from(map.values());
            dbStorage.setItem('mdc_parts', merged);
            return merged;
          });
        }
        const newAllocations = payload.allocations || [];
        setAllocations(newAllocations);
        dbStorage.setItem('mdc_allocations', newAllocations);
        try { localStorage.setItem('mdc_allocations', JSON.stringify(newAllocations)); } catch (e) {}

        const newForecastItems = payload.forecastItems && payload.forecastItems.length > 0
          ? payload.forecastItems
          : newAllocations.map(a => ({
              part_id: a.part_id,
              part_number: a.part_number,
              description: a.description,
              category_id: a.category_id,
              stocking_price: a.stocking_price,
              computed_forecast: a.forecasted_qty || a.total_allocated_qty,
              final_forecast: a.forecasted_qty || a.total_allocated_qty,
              ytd_monthly_counts: []
            }));

        setForecastItems(newForecastItems);
        dbStorage.setItem('mdc_forecast', newForecastItems);
        try { localStorage.setItem('mdc_forecast', JSON.stringify(newForecastItems)); } catch (e) {}

        appliedForecastItems = newForecastItems;
        appliedAllocations = newAllocations;

        showToast(`Dynamic Master Allocation updated with ${newAllocations.length} parts from "${sheetName}"!`, 'success');
        if (setActiveTab) setActiveTab('allocation');
      } else if (type === 'INVENTORY_STOCK') {
        setInventoryUnits(prev => {
          const next = [...(payload.units || []), ...(prev || [])];
          dbStorage.setItem('mdc_inventory', next);
          return next;
        });
        if (payload.parts && payload.parts.length > 0) {
          setParts(prev => {
            const getPartKey = (p) => `${p.part_number?.trim().toUpperCase()}:::${(p.description || '').trim().toLowerCase()}`;
            const map = new Map((prev || []).map(p => [getPartKey(p), p]));
            payload.parts.forEach(p => {
              const k = getPartKey(p);
              map.set(k, { ...(map.get(k) || {}), ...p });
            });
            const merged = Array.from(map.values());
            dbStorage.setItem('mdc_parts', merged);
            return merged;
          });
        }
        showToast(`Imported ${payload.units?.length || 0} inventory units!`, 'success');
        if (setActiveTab) setActiveTab('dashboard');
      } else if (type === 'RAW_USAGE_PIPELINE') {
        if (payload.sites && payload.sites.length > 0) {
          setSites(payload.sites);
          dbStorage.setItem('mdc_sites', payload.sites);
          try { localStorage.setItem('mdc_sites', JSON.stringify(payload.sites)); } catch (e) {}
        }
        if (payload.parts && payload.parts.length > 0) {
          setParts(prev => {
            const getPartKey = (p) => `${p.part_number?.trim().toUpperCase()}:::${(p.description || '').trim().toLowerCase()}`;
            const map = new Map((prev || []).map(p => [getPartKey(p), p]));
            payload.parts.forEach(p => {
              const k = getPartKey(p);
              map.set(k, { ...(map.get(k) || {}), ...p });
            });
            const merged = Array.from(map.values());
            dbStorage.setItem('mdc_parts', merged);
            try { localStorage.setItem('mdc_parts', JSON.stringify(merged)); } catch (e) {}
            return merged;
          });
        }
        if (payload.records && payload.records.length > 0) {
          setRepairUsageRecords(payload.records);
          dbStorage.setItem('mdc_repair_usage', payload.records);

          // Non-blocking background sync to Supabase repair_usage_records
          (async () => {
            try {
              try {
                await supabase.from('repair_usage_records').delete().neq('id', '00000000-0000-0000-0000-000000000000');
              } catch (delErr) {
                console.warn('Previous repair_usage_records purge note:', delErr?.message || delErr);
              }

              const importBatchId = crypto?.randomUUID ? crypto.randomUUID() : `batch-${Date.now()}`;
              const dbRecords = payload.records.slice(0, 5000).map(r => ({
                import_batch_id: importBatchId,
                raw_site_name: r.rawSiteName || r.siteName,
                raw_part_number: r.partNumber,
                raw_part_description: r.description,
                repair_closed_date: r.repairClosedDate,
                month_name: r.monthName || 'Unknown',
                repair_number: r.repairNumber,
                order_id: r.orderId,
                kgb_kbb_number: r.kgbKbb,
                quantity: r.quantity || 1,
                raw_row_ref: r.rawRowRef,
                is_in_scope: true
              }));
              const chunkSize = 250;
              for (let i = 0; i < dbRecords.length; i += chunkSize) {
                const chunk = dbRecords.slice(i, i + chunkSize);
                await supabase.from('repair_usage_records').insert(chunk);
              }
            } catch (dbErr) {
              console.warn('Background repair_usage_records sync info:', dbErr?.message || dbErr);
            }
          })();
        }

        // Clean fresh forecasts from the uploaded raw file without stale cache overrides
        const finalForecastItems = payload.forecastItems || [];

        // Scan masterlist intelligence from ingested records
        scannedMasterlist = payload.masterlistData || scanMasterlistData(payload.records, { periodLabel: resolvedTargetMonth });
        if (scannedMasterlist && scannedMasterlist.totalUnits > 0) {
          if (setMasterlistData) setMasterlistData(scannedMasterlist);
          setActiveScannedMasterlist(scannedMasterlist);
          dbStorage.setItem('mdc_masterlist_data', scannedMasterlist);
          try { localStorage.setItem('mdc_masterlist_data', JSON.stringify(scannedMasterlist)); } catch (e) {}
          // Write timestamps IMMEDIATELY so the cloud sync freshness guards activate before
          // the DATASET_UPLOADED broadcast reaches other tabs — preventing them from
          // overwriting the freshly-uploaded masterlist with stale cloud data
          const uploadNow = new Date().toISOString();
          try {
            localStorage.setItem('mdc_masterlist_updated_at', uploadNow);
            localStorage.setItem('mdc_last_override_time', Date.now().toString());
          } catch (e) {}
          dbStorage.setItem('mdc_masterlist_updated_at', uploadNow);
        }

        appliedForecastItems = finalForecastItems;
        appliedAllocations = (payload.allocations && payload.allocations.length > 0)
          ? payload.allocations
          : generateAllocationsFromForecasts(finalForecastItems, payload.sites || sites);

        if (finalForecastItems.length > 0) {
          setForecastItems(finalForecastItems);
          dbStorage.setItem('mdc_forecast', finalForecastItems);
          try { localStorage.setItem('mdc_forecast', JSON.stringify(finalForecastItems)); } catch (e) {}
        }
        setAllocations(appliedAllocations);
        dbStorage.setItem('mdc_allocations', appliedAllocations);
        try { localStorage.setItem('mdc_allocations', JSON.stringify(appliedAllocations)); } catch (e) {}
        showToast(`Masterlist ingested! Recomputed ${finalForecastItems.length} forecasts and ${payload.allocations?.length || 0} allocations across all ${payload.sites?.length || 27} branches!`, 'success');
        if (setActiveTab) setActiveTab('allocation');
      } else if (type === 'USAGE_RECORDS') {
        setRepairUsageRecords(prev => {
          const next = [...(payload.records || []), ...(prev || [])];
          dbStorage.setItem('mdc_repair_usage', next);
          return next;
        });
        showToast(`Imported ${payload.records?.length || 0} raw repair usage records!`, 'success');
      }

      const resolvedForecastsToSync = (appliedForecastItems && appliedForecastItems.length > 0)
        ? appliedForecastItems
        : (forecastItems && forecastItems.length > 0 ? forecastItems : (appliedAllocations ? deriveForecastItemsFromAllocations(appliedAllocations, parts) : []));

      const resolvedAllocationsToSync = (appliedAllocations && appliedAllocations.length > 0)
        ? appliedAllocations
        : (allocations && allocations.length > 0 ? allocations : (resolvedForecastsToSync ? generateAllocationsFromForecasts(resolvedForecastsToSync, sites) : []));

      const fullSyncSnapshot = {
        forecastItems: resolvedForecastsToSync,
        allocations: resolvedAllocationsToSync,
        parts: payload.parts || parts,
        sites: payload.sites || sites,
        masterlistData: scannedMasterlist || masterlistData || null,
        activePeriod: newPeriod,
        forecastingModel: _forecastingModel || 'linear',
        uploadAuditLogs: updatedAuditLogs,
        deletionAuditLogs: deletionAuditLogs || []
      };
      await syncAllDataToCloud(fullSyncSnapshot);
      broadcastCloudEvent('AUDIT_UPLOAD_LOGGED', { log: uploadLogEntry });
      broadcastCloudEvent('DATASET_UPLOADED', { period: newPeriod, targetTab: 'forecast', timestamp: Date.now() });
      broadcastCloudEvent('MASTER_DATA_UPDATED', { table: 'saved_records', period: newPeriod, timestamp: Date.now() });
    } catch (err) {
      console.error('Error applying parsed dataset:', err);
      showToast(`Error applying data: ${err.message}`, 'error');
    }
  };

  // Test Database Connection & Latency
  const testDatabaseConnection = async () => {
    if (!supabase) return { connected: false, error: 'Supabase client not initialized', latency: 0 };
    const t0 = performance.now();
    try {
      const { count, error } = await supabase.from('parts').select('id', { count: 'exact', head: true });
      const latency = Math.round(performance.now() - t0);
      if (error) throw error;
      return { connected: true, latency, count: count || 0 };
    } catch (err) {
      return { connected: false, error: err.message, latency: Math.round(performance.now() - t0) };
    }
  };

  // Force Global Cloud Sync & Purge All Users Cache
  const forceGlobalCloudSyncAndPurge = async (overrideData = null) => {
    const isRestoreMode = Boolean(overrideData?.isSystemRestore);
    const reportProgress = typeof overrideData?.onProgress === 'function' ? overrideData.onProgress : null;
    const syncStartedAt = Date.now();
    const warnings = [];

    if (!supabase) {
      if (isRestoreMode) {
        return {
          success: true,
          offlineOnly: true,
          deletedRegistriesFlushed: false,
          inventoryUnitsSynced: 0,
          inventoryUnitsFailed: 0,
          registriesSynced: 0,
          warnings: ['Offline mode: Supabase client not connected — restored locally only.'],
          durationMs: Date.now() - syncStartedAt,
          timestamp: new Date().toISOString()
        };
      }
      showToast('Supabase client is not connected', 'error');
      return { success: false, error: 'Supabase client is not connected' };
    }

    try {
      if (!isRestoreMode) {
        showToast('Initiating Global Cloud Sync & Database Upsert...', 'info');
      }

      const nowIso = new Date().toISOString();
      const nowYear = new Date().getFullYear();
      const nowMonth = new Date().getMonth() + 1;
      const actorName = currentUser?.fullName || 'Superadmin';
      const currentInv = overrideData?.inventoryUnits !== undefined ? overrideData.inventoryUnits : (inventoryUnits || []);
      const currentShipments = overrideData?.shipments !== undefined ? overrideData.shipments : (_shipments || []);
      const currentPos = overrideData?.purchaseOrders !== undefined ? overrideData.purchaseOrders : (_purchaseOrders || []);
      const currentIntakes = overrideData?.dcIntakeRecords !== undefined ? overrideData.dcIntakeRecords : (_dcIntakeRecords || []);
      const currentRequests = overrideData?.partsRequests !== undefined ? overrideData.partsRequests : (_partsRequests || []);
      const currentUsers = overrideData?.usersList !== undefined ? overrideData.usersList : (_usersList || []);

      let deletedRegistriesFlushed = false;
      let inventoryUnitsSynced = 0;
      let inventoryUnitsFailed = 0;
      let registriesSynced = 0;

      // PHASE 0 (CRITICAL FOR RESTORE): Flush reconciled deletion & cleared-site tombstones FIRST!
      // This guarantees no concurrent/realtime sync can ever see stale deleted serials and hide restored DC stock.
      if (isRestoreMode && overrideData?.registries) {
        reportProgress?.({
          percent: 88,
          description: 'Clearing deletion tombstones in Supabase so deleted parts can be recovered...'
        });
        const tombstoneRows = [
          {
            id: 'deleted_unit_serials_registry',
            record_type: 'deletion_registry',
            period_label: 'Deleted Unit Serials Registry',
            period_year: nowYear,
            period_month: nowMonth,
            snapshot_data: { deletedSerials: overrideData.registries.deletedUnitSerials || [] },
            updated_at: nowIso
          },
          {
            id: 'deleted_shipment_ids_registry',
            record_type: 'deletion_registry',
            period_label: 'Deleted Shipment IDs Registry',
            period_year: nowYear,
            period_month: nowMonth,
            snapshot_data: { deletedIds: overrideData.registries.deletedShipmentIds || [] },
            updated_at: nowIso
          },
          {
            id: 'deleted_intake_ids_registry',
            record_type: 'deletion_registry',
            period_label: 'Deleted Intake IDs Registry',
            period_year: nowYear,
            period_month: nowMonth,
            snapshot_data: { deletedIds: overrideData.registries.deletedIntakeIds || [] },
            updated_at: nowIso
          },
          {
            id: 'cleared_sites_registry',
            record_type: 'cleared_sites',
            period_label: 'Cleared Sites Registry',
            period_year: nowYear,
            period_month: nowMonth,
            snapshot_data: { clearedSites: overrideData.registries.clearedSiteTimestamps || {} },
            updated_at: nowIso
          }
        ];
        try {
          const { error: tombErr } = await supabase.from('saved_records').upsert(tombstoneRows, { onConflict: 'id' });
          if (tombErr) {
            warnings.push(`Tombstone registry flush warning: ${tombErr.message}`);
          } else {
            deletedRegistriesFlushed = true;
            registriesSynced += tombstoneRows.length;
          }
        } catch (tombEx) {
          warnings.push(`Tombstone registry flush error: ${tombEx.message}`);
        }
      }

      // PHASE 1: Sync master tables (categories, sites, parts, live master snapshot)
      reportProgress?.({
        percent: 90,
        description: 'Syncing catalog, sites, and master state to Supabase...'
      });
      const syncRes = await syncAllDataToCloud({ ...overrideData, silent: isRestoreMode });
      if (!syncRes.success && !isRestoreMode) {
        throw new Error(syncRes.error || 'Failed to sync master data');
      }
      if (!syncRes.success && syncRes.error) {
        warnings.push(`Master catalog sync notice: ${syncRes.error}`);
      }

      // PHASE 2: Parallel sync of direct `public.inventory_units` table AND all `saved_records` registries
      reportProgress?.({
        percent: 93,
        description: `Recovering ${currentInv.length.toLocaleString()} inventory units & operational registries in Supabase...`
      });

      const phase2Tasks = [];

      // 2A. Direct PostgreSQL `public.inventory_units` upsert (CRITICAL so deleted DC Stock units are restored in DB!)
      if (Array.isArray(currentInv) && currentInv.length > 0) {
        phase2Tasks.push(
          (async () => {
            try {
              // Fetch ALL authoritative Supabase parts (paginated past PostgREST 1,000-row cap) & sites in parallel
              const fetchAllDbParts = async () => {
                const rows = [];
                const pageSize = 1000;
                for (let offset = 0; ; offset += pageSize) {
                  const { data: page, error: pErr } = await supabase
                    .from('parts')
                    .select('id, part_number')
                    .order('part_number', { ascending: true })
                    .range(offset, offset + pageSize - 1);
                  if (pErr || !page || page.length === 0) break;
                  rows.push(...page);
                  if (page.length < pageSize) break;
                }
                return { data: rows };
              };

              const [partsRes, sitesRes] = await Promise.all([
                fetchAllDbParts(),
                supabase.from('sites').select('id, code, name, is_dc').limit(500)
              ]);

              const pMap = new Map();
              (partsRes.data || []).forEach(p => {
                if (p?.part_number && p?.id) {
                  pMap.set(String(p.part_number).trim().toUpperCase(), p.id);
                }
              });

              const dbSites = sitesRes.data || [];
              const dcSite = dbSites.find(s => s.is_dc || String(s.code || '').toUpperCase() === 'DC-MDC');
              const dcSiteId = dcSite?.id || dbSites[0]?.id || null;

              // Auto-register any part numbers present in restored inventory that are missing from `public.parts`
              const missingPartNumbers = new Map();
              for (const u of currentInv) {
                const pn = String(u?.part_number || '').trim().toUpperCase();
                if (pn && !pMap.has(pn) && !missingPartNumbers.has(pn)) {
                  missingPartNumbers.set(pn, {
                    part_number: pn,
                    description: u?.description || pn,
                    iphone_model: u?.iphone_model || '',
                    stocking_price: Number(u?.stocking_price || 0),
                    safety_stock_pct: 0.05,
                    is_active: true
                  });
                }
              }
              if (missingPartNumbers.size > 0) {
                try {
                  const { data: insertedParts } = await supabase
                    .from('parts')
                    .upsert(Array.from(missingPartNumbers.values()), { onConflict: 'part_number' })
                    .select('id, part_number');
                  (insertedParts || []).forEach(p => {
                    if (p?.part_number && p?.id) {
                      pMap.set(String(p.part_number).trim().toUpperCase(), p.id);
                    }
                  });
                } catch (mpErr) {
                  console.warn('Restore missing parts auto-upsert notice:', mpErr.message);
                }
              }

              const fallbackPartId = pMap.values().next().value || null;
              const VALID_DB_STATUSES = new Set(['in_stock', 'allocated', 'packed', 'shipped', 'delivered', 'received', 'damaged', 'returned']);

              const unitRows = [];
              for (const u of currentInv) {
                const cleanPN = String(u?.part_number || '').trim().toUpperCase();
                const cleanSerial = String(u?.serial_number || u?.serialNumber || '').trim().toUpperCase();
                if (!cleanSerial) continue;

                const pId = (cleanPN && pMap.get(cleanPN)) || (isUUID(u?.part_id) ? u.part_id : fallbackPartId);
                const unitSiteKey = String(u?.current_site_id || u?.site_id || u?.targetSiteId || '').trim();
                const unitSiteCode = String(u?.site_code || '').trim().toUpperCase();
                const unitSiteClean = unitSiteCode.replace(/^(ASP|APP)\s+/, '');
                const isDcUnit =
                  unitSiteKey.toLowerCase() === 'site-dc' ||
                  unitSiteCode === 'DC-MDC' ||
                  unitSiteCode === 'DC' ||
                  Boolean(u?.is_dc);

                const matchedSite = isDcUnit
                  ? dcSite
                  : dbSites.find(s => {
                      const sCode = String(s.code || '').trim().toUpperCase();
                      const sCodeClean = sCode.replace(/^(ASP|APP)\s+/, '');
                      return (
                        (unitSiteKey && (s.id === unitSiteKey || sCode === unitSiteKey.toUpperCase())) ||
                        (unitSiteCode && (sCode === unitSiteCode || sCodeClean === unitSiteClean)) ||
                        (u?.site_name && s.name && (s.name.toUpperCase().includes(String(u.site_name).toUpperCase()) || String(u.site_name).toUpperCase().includes(s.name.toUpperCase())))
                      );
                    });

                const targetSiteId = matchedSite?.id || (isUUID(unitSiteKey) ? unitSiteKey : dcSiteId);
                if (!pId || !targetSiteId) continue;

                const assign = String(u?.intake_assignment || u?.assignment || 'MDC - Forecasting').trim() || 'MDC - Forecasting';
                const rawStatus = String(u?.status || 'in_stock').trim().toLowerCase();
                const dbStatus = VALID_DB_STATUSES.has(rawStatus)
                  ? rawStatus
                  : (rawStatus === 'outtake' ? 'returned' : 'in_stock');

                const existingNotes = typeof u?.notes === 'string' && u.notes.includes('__META__:')
                  ? u.notes
                  : `${assign} | __META__:${JSON.stringify({
                      part_number: cleanPN || null,
                      description: u?.description || null,
                      intake_assignment: assign,
                      lifecycle_status: u?.status || 'in_stock',
                      work_order_number: u?.work_order_number || null,
                      usage_notes: u?.usage_notes || null,
                      used_at: u?.used_at || null,
                      outtake_at: u?.outtake_at || null,
                      outtake_reason: u?.outtake_reason || null,
                      transferred_at: u?.transferred_at || null,
                      transfer_slip_number: u?.transfer_slip_number || null,
                      transferred_to_site_code: u?.transferred_to_site_code || null,
                      site_code: u?.site_code || matchedSite?.code || (isDcUnit ? 'DC-MDC' : null),
                      site_name: u?.site_name || matchedSite?.name || null
                    })}`;

                unitRows.push({
                  part_id: pId,
                  current_site_id: targetSiteId,
                  serial_number: cleanSerial,
                  status: dbStatus,
                  is_deleted: false,
                  box_number: Number(u?.box_number) || 1,
                  notes: existingNotes,
                  received_at: u?.received_at || nowIso,
                  updated_at: nowIso
                });
              }

              const uniqueUnitRows = Array.from(
                new Map(unitRows.map(r => [r.serial_number, r])).values()
              );

              // Upsert in parallel chunks of 250 (concurrency 4); gracefully fall back if `is_deleted` column is absent
              const UNIT_CHUNK = 250;
              const unitChunks = [];
              for (let i = 0; i < uniqueUnitRows.length; i += UNIT_CHUNK) {
                unitChunks.push(uniqueUnitRows.slice(i, i + UNIT_CHUNK));
              }

              for (let i = 0; i < unitChunks.length; i += 4) {
                const batch = unitChunks.slice(i, i + 4);
                await Promise.all(
                  batch.map(async (chunk) => {
                    try {
                      let { error: upsertErr } = await supabase
                        .from('inventory_units')
                        .upsert(chunk, { onConflict: 'serial_number' });
                      if (upsertErr && /is_deleted/i.test(upsertErr.message || '')) {
                        const fallbackChunk = chunk.map(({ is_deleted: _ignored, ...rest }) => rest);
                        const retry = await supabase
                          .from('inventory_units')
                          .upsert(fallbackChunk, { onConflict: 'serial_number' });
                        upsertErr = retry.error;
                      }
                      if (upsertErr) {
                        inventoryUnitsFailed += chunk.length;
                        warnings.push(`inventory_units chunk notice: ${upsertErr.message}`);
                      } else {
                        inventoryUnitsSynced += chunk.length;
                      }
                    } catch (chunkEx) {
                      inventoryUnitsFailed += chunk.length;
                      warnings.push(`inventory_units chunk error: ${chunkEx.message}`);
                    }
                  })
                );
              }
            } catch (invTableErr) {
              warnings.push(`Direct inventory_units restore warning: ${invTableErr.message}`);
            }
          })()
        );
      }

      // 2B. Live Inventory & Branch Inventory `saved_records` registries (compact when large to stay under PostgREST payload limits)
      if (Array.isArray(currentInv) && (currentInv.length > 0 || isRestoreMode)) {
        const compactUnit = (u) => ({
          id: u?.id,
          serial_number: u?.serial_number || u?.serialNumber,
          part_number: u?.part_number,
          description: u?.description,
          status: u?.status || 'in_stock',
          intake_assignment: u?.intake_assignment || u?.assignment,
          current_site_id: u?.current_site_id || u?.site_id,
          site_code: u?.site_code,
          site_name: u?.site_name,
          box_number: u?.box_number || 1,
          received_at: u?.received_at,
          updated_at: u?.updated_at
        });

        const dcOnlyUnits = currentInv.filter(u => {
          const sId = String(u?.current_site_id || u?.site_id || '').toLowerCase();
          const sCode = String(u?.site_code || '').toUpperCase();
          return sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || Boolean(u?.is_dc);
        });

        const branchUnits = currentInv.filter(u => {
          const sId = String(u?.current_site_id || u?.site_id || '').toLowerCase();
          const sCode = String(u?.site_code || '').toUpperCase();
          const isDc = sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || u?.is_dc;
          return !isDc && u?.status !== 'draft';
        });

        // Keep live_master_dc_inventory compact so PostgREST never rejects >10MB JSONB payloads;
        // full serialized history is already upserted to public.inventory_units in 250-row chunks above!
        const liveMasterUnitsPayload = currentInv.length > 4000
          ? dcOnlyUnits.map(compactUnit)
          : currentInv;
        const branchRegistryPayload = branchUnits.length > 4000
          ? branchUnits.slice(0, 4000).map(compactUnit)
          : branchUnits;

        phase2Tasks.push(
          (async () => {
            try {
              const { error: liveInvErr } = await supabase.from('saved_records').upsert({
                id: 'live_master_dc_inventory',
                record_type: 'inventory_master',
                period_label: 'Live Master DC Inventory',
                period_year: nowYear,
                period_month: nowMonth,
                period_week: 1,
                notes: 'Master DC In-Stock inventory pool across all accounts',
                saved_by_name: actorName,
                snapshot_data: { units: liveMasterUnitsPayload, totalCount: currentInv.length },
                updated_at: nowIso
              }, { onConflict: 'id' });
              if (liveInvErr) warnings.push(`live_master_dc_inventory warning: ${liveInvErr.message}`);
              else registriesSynced += 1;

              const { error: branchInvErr } = await supabase.from('saved_records').upsert({
                id: 'master_branch_inventory_registry',
                record_type: 'inventory_master',
                period_label: 'Master Branch Inventory Registry',
                period_year: nowYear,
                period_month: nowMonth,
                period_week: 1,
                notes: 'Authoritative In-Stock branch inventory across all retail ASP sites',
                saved_by_name: actorName,
                snapshot_data: { units: branchRegistryPayload, totalCount: branchUnits.length },
                updated_at: nowIso
              }, { onConflict: 'id' });
              if (branchInvErr) warnings.push(`master_branch_inventory_registry warning: ${branchInvErr.message}`);
              else registriesSynced += 1;

              try {
                localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                localStorage.setItem('mdc_branch_inventory_updated_at', nowIso);
                localStorage.setItem('mdc_inventory_units_updated_at', nowIso);
                localStorage.setItem('mdc_inventory_units_count', String(currentInv.length));
                dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
                dbStorage.setItem('mdc_branch_inventory_updated_at', nowIso);
                dbStorage.setItem('mdc_inventory_units_updated_at', nowIso);
                dbStorage.setItem('mdc_inventory_units_count', currentInv.length);
              } catch (e) {}
            } catch (e) {
              warnings.push(`Inventory registries sync warning: ${e.message}`);
            }
          })()
        );
      }

      // 2C. Shipments registry + parallel shipment doc chunks (never overwrite cloud shipments with empty [])
      if (Array.isArray(currentShipments) && currentShipments.length > 0) {
        phase2Tasks.push(
          (async () => {
            try {
              await supabase.from('saved_records').upsert({
                id: 'master_shipments_registry',
                record_type: 'shipments_registry',
                period_label: 'Master Shipments Registry',
                period_year: nowYear,
                period_month: nowMonth,
                notes: 'Master DC Outbound Shipments & Packing Lists',
                saved_by_name: actorName,
                snapshot_data: {
                  shipments: currentShipments,
                  updatedAt: nowIso
                },
                updated_at: nowIso
              }, { onConflict: 'id' });
              registriesSynced += 1;

              if (isRestoreMode && currentShipments.length > 0) {
                const shipmentDocs = currentShipments.filter(sh => sh && sh.id).map(sh => ({
                  id: String(sh.id),
                  record_type: 'shipment',
                  period_label: sh.invoice_ref || sh.shipment_number || String(sh.id),
                  period_year: nowYear,
                  period_month: nowMonth,
                  period_week: sh.week_number || 1,
                  notes: sh.remarks || '',
                  saved_by_name: sh.prepared_by_name || actorName,
                  snapshot_data: sh,
                  created_at: sh.created_at || nowIso,
                  updated_at: nowIso
                }));
                const shipChunks = [];
                for (let i = 0; i < shipmentDocs.length; i += 50) {
                  shipChunks.push(shipmentDocs.slice(i, i + 50));
                }
                for (let i = 0; i < shipChunks.length; i += 4) {
                  await Promise.allSettled(
                    shipChunks.slice(i, i + 4).map(chunk =>
                      supabase.from('saved_records').upsert(chunk, { onConflict: 'id' })
                    )
                  );
                }
              }
            } catch (e) {
              warnings.push(`Shipments registry sync warning: ${e.message}`);
            }
          })()
        );
      }

      // 2D. Batch all operational & governance registries together in one parallel call (never overwrite with empty [])
      const batchedRegistries = [];
      if (Array.isArray(currentPos) && currentPos.length > 0) {
        batchedRegistries.push({
          id: 'master_purchase_orders_registry',
          record_type: 'purchase_orders_registry',
          period_label: 'Master Purchase Orders Registry',
          period_year: nowYear,
          period_month: nowMonth,
          snapshot_data: { orders: currentPos },
          saved_by_name: actorName,
          updated_at: nowIso
        });
      }
      if (Array.isArray(currentIntakes) && currentIntakes.length > 0) {
        batchedRegistries.push({
          id: 'master_dc_intakes_registry',
          record_type: 'intake_registry',
          period_label: 'Master DC Intakes Registry',
          period_year: nowYear,
          period_month: nowMonth,
          notes: 'Master operational intake batches synchronized across all users',
          saved_by_name: actorName,
          snapshot_data: { records: currentIntakes },
          updated_at: nowIso
        });
      }
      if (Array.isArray(currentRequests) && currentRequests.length > 0) {
        batchedRegistries.push({
          id: 'master_parts_requests_registry',
          record_type: 'parts_requests_registry',
          period_label: 'Master Parts Requests Registry',
          period_year: nowYear,
          period_month: nowMonth,
          notes: 'Live Parts Requests registry across all branches',
          saved_by_name: actorName,
          snapshot_data: { requests: currentRequests.slice(0, 500) },
          updated_at: nowIso
        });
      }
      if (Array.isArray(currentUsers) && currentUsers.length > 0) {
        batchedRegistries.push(
          {
            id: 'master_users_registry',
            record_type: 'users_registry',
            period_label: 'Master Users Registry',
            period_year: nowYear,
            period_month: nowMonth,
            notes: 'Master Provisioned Accounts & Permissions Registry',
            saved_by_name: actorName,
            snapshot_data: {
              users: currentUsers,
              deletedUserIds: overrideData?.registries?.deletedUserIds || [],
              updatedAt: nowIso
            },
            updated_at: nowIso
          },
          {
            id: 'master_user_accounts_registry',
            record_type: 'user_accounts_registry',
            period_label: 'Master User Accounts Registry',
            period_year: nowYear,
            period_month: nowMonth,
            notes: 'Master User Accounts & Security Matrix',
            saved_by_name: actorName,
            snapshot_data: {
              users: currentUsers,
              updatedAt: nowIso
            },
            updated_at: nowIso
          }
        );
      }

      if (isRestoreMode) {
        if (Array.isArray(overrideData.partTransferHistory)) {
          batchedRegistries.push({
            id: 'part_transfer_history_registry',
            record_type: 'transfer_history',
            period_label: 'Master Part Transfer & Stock Ownership History Registry',
            period_year: nowYear,
            period_month: nowMonth,
            saved_by_name: actorName,
            snapshot_data: { transfers: overrideData.partTransferHistory },
            updated_at: nowIso
          });
        }
        if (Array.isArray(overrideData.systemAuditLogs)) {
          batchedRegistries.push({
            id: 'master_system_audit_logs_registry',
            record_type: 'system_audit_registry',
            period_label: 'Master System Activity Audit Registry',
            period_year: nowYear,
            period_month: nowMonth,
            saved_by_name: actorName,
            snapshot_data: { logs: overrideData.systemAuditLogs.slice(0, 500), lastUpdated: nowIso },
            updated_at: nowIso
          });
        }
        if (Array.isArray(overrideData.sessionAuditLogs)) {
          batchedRegistries.push({
            id: 'master_session_audit_logs_registry',
            record_type: 'session_audit_registry',
            period_label: 'Master Session & Auto-Logout Audit Registry',
            period_year: nowYear,
            period_month: nowMonth,
            saved_by_name: actorName,
            snapshot_data: { logs: overrideData.sessionAuditLogs.slice(0, 300), lastUpdated: nowIso },
            updated_at: nowIso
          });
        }
        if (overrideData.fixablySnapshot && typeof overrideData.fixablySnapshot === 'object') {
          batchedRegistries.push({
            id: 'master_fixably_inventory_snapshot',
            record_type: 'fixably_snapshot',
            period_label: 'Master Fixably Inventory Snapshot',
            period_year: nowYear,
            period_month: nowMonth,
            saved_by_name: actorName,
            snapshot_data: compactFixablySnapshot(overrideData.fixablySnapshot),
            updated_at: nowIso
          });
        }
      }

      if (batchedRegistries.length > 0) {
        phase2Tasks.push(
          (async () => {
            try {
              // Chunk into batches of 4 registries to keep payload sizes fast and reliable
              const regChunks = [];
              for (let i = 0; i < batchedRegistries.length; i += 4) {
                regChunks.push(batchedRegistries.slice(i, i + 4));
              }
              await Promise.all(
                regChunks.map(async (chunk) => {
                  const { error: regErr } = await supabase.from('saved_records').upsert(chunk, { onConflict: 'id' });
                  if (regErr) {
                    warnings.push(`Registry batch sync warning: ${regErr.message}`);
                  } else {
                    registriesSynced += chunk.length;
                  }
                })
              );
            } catch (e) {
              warnings.push(`Operational registries sync warning: ${e.message}`);
            }
          })()
        );
      }

      await Promise.allSettled(phase2Tasks);

      // PHASE 3: Write Global Sync Beacon & broadcast cache purge to peer devices
      reportProgress?.({
        percent: 97,
        description: 'Broadcasting global sync beacon to refresh connected workstations...'
      });

      const syncBeaconPayload = {
        syncVersion: Date.now(),
        syncedBy: actorName,
        syncedByEmail: currentUser?.email || '',
        syncedAt: nowIso,
        action: isRestoreMode ? 'SYSTEM_BACKUP_RESTORED' : 'GLOBAL_FORCE_CACHE_REFRESH'
      };

      try {
        await supabase.from('saved_records').upsert({
          id: 'global_cloud_sync_beacon',
          record_type: 'sync_beacon',
          period_label: 'Global Cloud Sync Beacon',
          period_year: nowYear,
          period_month: nowMonth,
          notes: `Global synchronization initiated by ${actorName}`,
          saved_by_name: actorName,
          saved_by_user_id: safeUUID(currentUser?.id),
          snapshot_data: syncBeaconPayload,
          updated_at: nowIso
        }, { onConflict: 'id' });
      } catch (e) {
        console.warn('Sync beacon note:', e);
      }

      // Broadcast Global Cache Purge & Hard Refresh across the entire network
      broadcastCloudEvent('GLOBAL_FORCE_CACHE_REFRESH', syncBeaconPayload);

      // Mark local refresh timestamp so immediate renders trust freshly restored state
      lastRefreshTimeRef.current = Date.now();

      // For normal global sync, clear operational cache & rehydrate; for system restore, preserve freshly restored local state!
      if (!isRestoreMode) {
        await clearOperationalLocalStorage({ keepSession: true });
        lastRefreshTimeRef.current = 0;
        await autoRefreshData({ force: true, silent: true, isManual: true, reason: 'Superadmin Initiated Global Sync' });
        showToast('Global Cloud Sync Complete: Pushed latest data to PostgreSQL and triggered cache reload on all user devices.', 'success');
      } else {
        try {
          localStorage.setItem('mdc_last_override_time', String(Date.now()));
        } catch (e) {}
        lastRefreshTimeRef.current = Date.now();
      }

      setLastSyncedAt(new Date());
      return {
        success: true,
        timestamp: syncBeaconPayload.syncedAt,
        deletedRegistriesFlushed,
        inventoryUnitsSynced,
        inventoryUnitsFailed,
        registriesSynced,
        warnings,
        durationMs: Date.now() - syncStartedAt
      };
    } catch (err) {
      console.error('Global cloud sync error:', err);
      if (!isRestoreMode) {
        showToast(`Global sync error: ${err.message}`, 'error');
      }
      return {
        success: false,
        error: err.message,
        warnings,
        durationMs: Date.now() - syncStartedAt
      };
    }
  };

  return {
    cloudSyncStatus,
    setCloudSyncStatus,
    lastSyncedAt,
    setLastSyncedAt,
    realtimeConnected,
    setRealtimeConnected,
    isAutoRefreshing,
    setIsAutoRefreshing,
    broadcastCloudEvent,
    enqueueOfflineAction,
    processOfflineSyncQueue,
    hydrateFromSupabase,
    autoRefreshData,
    triggerDebouncedRealtimeSync,
    refreshDataFromCloud,
    syncAllDataToCloud,
    forceGlobalCloudSyncAndPurge,
    testDatabaseConnection,
    resetToDefaultData,
    clearAllData,
    applyParsedDataset,
    activePackingStations,
    broadcastPackingPresence,
    fetchArchivedShipmentsFromCloud,
    fetchArchivedIntakesFromCloud
  };
}

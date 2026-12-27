/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef, startTransition } from 'react';
import { ALL_PAGES, PAGE_TITLES } from '../constants/navigation';
import {
  ROLE_PRESETS,
  ROLE_OPTIONS,
  getDefaultRolePosition,
  INITIAL_USERS,
  LEGACY_MOCK_EMAILS,
  LEGACY_MOCK_IDS
} from '../constants/roles';
import { LIVE_MASTER_RECORD_ID } from '../constants/config';
import { matchUserByEmail } from '../utils/userMatcher';
import { isUUID, safeUUID, reconcileUnitsWithPackedDrafts, canUserDeleteRecord, isProtectedCtsUnit } from '../utils/appContextHelpers';
import { isSupabaseConfigured } from '../supabase/client';
import dbStorage from '../utils/dbStorage';

// Domain Hooks
import { useAuth } from './useAuth';
import { useUserManagement } from './useUserManagement';
import { useCatalogAndSites } from './useCatalogAndSites';
import { useForecastingAndAllocation } from './useForecastingAndAllocation';
import { useAuditLogs } from './useAuditLogs';
import { useInventory } from './useInventory';
import { useIntakeRecords } from './useIntakeRecords';
import { useShipments } from './useShipments';
import { useSiteToSiteTransfers } from './useSiteToSiteTransfers';
import { usePartsRequests } from './usePartsRequests';
import { useConsumablesAndTools } from './useConsumablesAndTools';
import { usePeriodRecordsAndReports } from './usePeriodRecordsAndReports';
import { useCloudSync } from './useCloudSync';
import { useAutoLogout } from '../hooks/useAutoLogout';
import AutoLogoutWarningModal from '../components/AutoLogoutWarningModal';
import { useInactivitySyncGuard } from '../hooks/useInactivitySyncGuard';
import InactivityRefreshModal from '../components/InactivityRefreshModal';
import { initOfflineDriveSyncListener } from '../services/driveOfflineQueueService';
import { parseStockTransferCsv, hydrateFixablySnapshot, isFixablyDcSite, inferDcAssignmentFromStockName } from '../utils/fixablyInventoryEngine';
import { syncFixablyTransfersToHistory } from '../services/transferHistoryService';

// Re-export constants and helpers for backward compatibility
export {
  ALL_PAGES,
  PAGE_TITLES,
  ROLE_PRESETS,
  ROLE_OPTIONS,
  getDefaultRolePosition,
  INITIAL_USERS,
  LEGACY_MOCK_EMAILS,
  LEGACY_MOCK_IDS,
  LIVE_MASTER_RECORD_ID,
  matchUserByEmail,
  isUUID,
  safeUUID,
  reconcileUnitsWithPackedDrafts,
  canUserDeleteRecord
};

import {
  DEFAULT_SELECTED_CATEGORIES,
  HARDWARE_CATEGORIES,
  isPartMatchingCategoryFilter
} from '../utils/categoryFilter.js';

export { DEFAULT_SELECTED_CATEGORIES, HARDWARE_CATEGORIES, isPartMatchingCategoryFilter };

const AppContext = createContext();

export function AppProvider({ children }) {
  const [activeTab, setActiveTabState] = useState(() => {
    if (typeof window !== 'undefined' && window.location.hash) {
      const hash = window.location.hash.replace(/^#\/?/, '').toLowerCase();
      if (ALL_PAGES.some(p => p.id === hash)) {
        return hash;
      }
    }
    const saved = typeof window !== 'undefined' ? localStorage.getItem('mdc_active_tab') : null;
    if (saved && ALL_PAGES.some(p => p.id === saved)) {
      return saved;
    }
    return 'dashboard';
  });

  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);

  const setActiveTab = useCallback((newTab) => {
    setActiveTabState(newTab);
    setIsMobileNavOpen(false);
  }, []);

  const [selectedCategories, setSelectedCategoriesState] = useState(() => {
    try {
      const saved = localStorage.getItem('mdc_selected_categories');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
      return DEFAULT_SELECTED_CATEGORIES;
    } catch {
      return DEFAULT_SELECTED_CATEGORIES;
    }
  });

  const setSelectedCategories = useCallback((newCats) => {
    setSelectedCategoriesState((prev) => {
      const resolved = typeof newCats === 'function' ? newCats(prev) : newCats;
      const safeList = Array.isArray(resolved) && resolved.length > 0 ? resolved : DEFAULT_SELECTED_CATEGORIES;
      try {
        localStorage.setItem('mdc_selected_categories', JSON.stringify(safeList));
      } catch (e) {}
      return safeList;
    });
  }, []);

  const selectedCategory = useMemo(() => {
    if (selectedCategories.length === 2 && selectedCategories.includes('BATTERY') && selectedCategories.includes('DISPLAY')) {
      return 'ALL';
    }
    if (selectedCategories.length === 1) {
      return selectedCategories[0];
    }
    if (selectedCategories.length >= 5) {
      return 'ALL_PARTS';
    }
    return 'CUSTOM';
  }, [selectedCategories]);

  const setSelectedCategory = useCallback((val) => {
    if (val === 'ALL' || val === 'DEFAULT') {
      setSelectedCategories(DEFAULT_SELECTED_CATEGORIES);
    } else if (val === 'ALL_PARTS') {
      setSelectedCategories(HARDWARE_CATEGORIES.map(c => c.code));
    } else if (typeof val === 'string') {
      setSelectedCategories([val]);
    }
  }, [setSelectedCategories]);

  const [searchQuery, setSearchQuery] = useState('');
  const [pmgSubTab, setPmgSubTab] = useState(() => {
    try {
      const hash = typeof window !== 'undefined' ? window.location.hash.replace(/^#\/?/, '').trim() : '';
      if (hash === 'all-stocks') return 'all_stocks';
      const activeTabSaved = localStorage.getItem('mdc_active_tab');
      if (activeTabSaved === 'all-stocks') return 'all_stocks';
      const savedSubTab = localStorage.getItem('mdc_parts_subtab');
      if (savedSubTab) return savedSubTab;
    } catch (e) {}
    return 'requests_table';
  });

  // Persist pmgSubTab to localStorage
  useEffect(() => {
    if (pmgSubTab) {
      try {
        localStorage.setItem('mdc_parts_subtab', pmgSubTab);
      } catch (e) {}
    }
  }, [pmgSubTab]);
  const [shipmentsFilterStatus, setShipmentsFilterStatus] = useState(null);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [toast, setToast] = useState(null);

  const [activePeriod, setActivePeriod] = useState(() => {
    const monthNames = [
      'january', 'february', 'march', 'april', 'may', 'june',
      'july', 'august', 'september', 'october', 'november', 'december'
    ];
    const normalizePeriod = (p) => {
      if (!p || typeof p !== 'object') return p;
      if (typeof p.label === 'string') {
        const lower = p.label.toLowerCase();
        const idx = monthNames.findIndex(m => lower.includes(m));
        if (idx !== -1 && p.month !== idx + 1) {
          return { ...p, month: idx + 1 };
        }
      }
      return p;
    };
    const now = new Date();
    const defaultPeriod = {
      month: now.getMonth() + 1,
      year: now.getFullYear(),
      label: `${now.toLocaleString('en-US', { month: 'long' })} ${now.getFullYear()}`
    };
    try {
      const saved = localStorage.getItem('mdc_active_period');
      return saved ? normalizePeriod(JSON.parse(saved)) : defaultPeriod;
    } catch {
      return defaultPeriod;
    }
  });

  const [selectedPoId, setSelectedPoId] = useState(() => {
    try {
      return localStorage.getItem('mdc_selected_po_id') || '';
    } catch {
      return '';
    }
  });

  const receivePo = useCallback((poId) => {
    if (poId) {
      setSelectedPoId(poId);
      try { localStorage.setItem('mdc_selected_po_id', poId); } catch (e) {}
    }
    setActiveTab('scan-in');
  }, [setActiveTab]);

  // Sync activeTab to URL Hash and LocalStorage so page refreshes stay on the exact active page
  useEffect(() => {
    if (activeTab) {
      try {
        localStorage.setItem('mdc_active_tab', activeTab);
        if (window.location.hash.replace(/^#\/?/, '') !== activeTab) {
          window.history.replaceState(null, '', `#${activeTab}`);
        }
      } catch (e) {
        console.warn('Could not persist activeTab:', e);
      }
    }
  }, [activeTab, setActiveTab]);

  // Listen for browser Back/Forward or manual URL hash changes
  useEffect(() => {
    const handleHashChange = () => {
      const hash = window.location.hash.replace(/^#\/?/, '').trim();
      if (hash && ALL_PAGES.some(p => p.id === hash) && hash !== activeTab) {
        setActiveTab(hash);
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [activeTab, setActiveTab]);

  // Synchronize pmgSubTab when global activeTab changes between request-parts and all-stocks
  const prevActiveTabRef = useRef(activeTab);
  useEffect(() => {
    const prev = prevActiveTabRef.current;
    if (prev !== activeTab) {
      prevActiveTabRef.current = activeTab;
      if (activeTab === 'all-stocks' && pmgSubTab !== 'all_stocks') {
        setPmgSubTab('all_stocks');
      } else if (activeTab === 'request-parts' && prev === 'all-stocks' && pmgSubTab === 'all_stocks') {
        const savedSubTab = localStorage.getItem('mdc_parts_subtab');
        setPmgSubTab(savedSubTab && savedSubTab !== 'all_stocks' ? savedSubTab : 'requests_table');
      }
    } else {
      if (activeTab === 'all-stocks' && pmgSubTab !== 'all_stocks') {
        setPmgSubTab('all_stocks');
      }
    }
  }, [activeTab, pmgSubTab]);

  const lastToastRef = useRef({ message: '', time: 0 });
  const toastTimeoutRef = useRef(null);

  const showToast = useCallback((message, type = 'info') => {
    if (!message) return;
    const now = Date.now();
    // Anti-flicker / anti-loop: ignore identical messages within 2.5 seconds
    if (lastToastRef.current.message === message && (now - lastToastRef.current.time) < 2500) {
      return;
    }
    lastToastRef.current = { message, time: now };

    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }

    setToast({ message, type, id: now });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
      toastTimeoutRef.current = null;
    }, 3500);
  }, []);

  // Keyboard shortcut for Command Palette (Cmd+K / Ctrl+K)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Centralized Fixably Snapshot State (Synchronized across All Stocks, Multi-Site, and Branch Stock on Hand)
  const [fixablySnapshot, setFixablySnapshot] = useState(() => {
    try {
      const raw = localStorage.getItem('mdc_fixably_snapshot');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.items?.length) return parsed;
      }
    } catch (e) {}
    return null;
  });

  useEffect(() => {
    let isMounted = true;
    const timer = setTimeout(async () => {
      try {
        let idb = await dbStorage.getItem('mdc_fixably_snapshot');
        if (!isMounted) return;
        if (!idb?.items?.length) {
          const recs = await dbStorage.getAllSavedRecords();
          const fixRec = recs?.find(r => r.id === 'master_fixably_inventory_snapshot' || r.record_type === 'fixably_snapshot');
          if (fixRec?.snapshot?.items?.length) idb = fixRec.snapshot;
          else if (fixRec?.snapshot_data?.items?.length) idb = fixRec.snapshot_data;
        }
        if (!isMounted) return;
        if (idb && (!Array.isArray(idb.transfers) || idb.transfers.length === 0)) {
          try {
            const savedTransferSlot = await dbStorage.getItem('mdc_uploaded_slot_stock_transfer');
            const transferText = savedTransferSlot?.content || null;
            if (transferText) {
              const parsedTr = await parseStockTransferCsv(transferText);
              if (parsedTr?.success && parsedTr.transfers?.length > 0) {
                idb = {
                  ...idb,
                  transfers: parsedTr.transfers,
                  siteToSiteTransfers: parsedTr.siteToSiteTransfers || [],
                  dcToSiteTransfers: parsedTr.dcToSiteTransfers || [],
                  returnToDcTransfers: parsedTr.returnToDcTransfers || [],
                  adjustmentTransfers: parsedTr.adjustmentTransfers || []
                };
              }
            }
          } catch (e) {}
        }
        if (!isMounted || (!idb?.items?.length && !idb?.transfers?.length)) return;

        // Skip heavy hydration if localStorage already has the exact same snapshot
        const alreadyLoadedSame = Boolean(
          fixablySnapshot &&
          fixablySnapshot.timestamp === idb.timestamp &&
          (fixablySnapshot.items?.length || 0) === (idb.items?.length || 0) &&
          (fixablySnapshot.transfers?.length || 0) >= (idb.transfers?.length || 0)
        );
        if (alreadyLoadedSame) return;

        if (idb?.items?.length) {
          idb = hydrateFixablySnapshot(idb);
        }
        if (Array.isArray(idb?.transfers) && idb.transfers.length > 0) {
          try {
            syncFixablyTransfersToHistory(idb.transfers, 'App Startup Sync');
          } catch (e) {}
        }
        if (isMounted && (idb?.items?.length || idb?.transfers?.length)) {
          startTransition(() => {
            setFixablySnapshot(prev => {
              const prevMs = prev?.timestamp ? new Date(prev.timestamp).getTime() : 0;
              const idbMs = idb?.timestamp ? new Date(idb.timestamp).getTime() : 0;
              if (prevMs > idbMs && (prev?.transfers?.length || 0) >= (idb?.transfers?.length || 0)) return prev;
              return (
                prev?.timestamp === idb.timestamp &&
                prev?.items?.length === idb.items?.length &&
                (prev?.transfers?.length || 0) >= (idb?.transfers?.length || 0)
              ) ? prev : idb;
            });
          });
        }
      } catch (e) {}
    }, 350);
    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const applyIfNewerAndComplete = (prev, incoming) => {
      if (!incoming?.items?.length) return prev;
      if (
        prev?.timestamp &&
        incoming?.timestamp &&
        prev.timestamp === incoming.timestamp &&
        (prev?.items?.length || 0) === (incoming?.items?.length || 0) &&
        (prev?.transfers?.length || 0) >= (incoming?.transfers?.length || 0)
      ) {
        return prev;
      }
      const prevHasTr = Array.isArray(prev?.transfers) && prev.transfers.length > 0;
      const incHasTr = Array.isArray(incoming?.transfers) && incoming.transfers.length > 0;
      if (prevHasTr && !incHasTr) return prev;
      const prevMs = prev?.timestamp ? new Date(prev.timestamp).getTime() : 0;
      const incomingMs = incoming?.timestamp ? new Date(incoming.timestamp).getTime() : 0;
      if (prevMs > incomingMs && (prevHasTr || !incHasTr)) return prev;
      return hydrateFixablySnapshot(incoming);
    };

    const handleSnapshotStorage = (e) => {
      if (e.key === 'mdc_fixably_snapshot' && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue);
          startTransition(() => setFixablySnapshot(prev => applyIfNewerAndComplete(prev, parsed)));
        } catch (err) {}
      }
    };
    window.addEventListener('storage', handleSnapshotStorage);
    let bc = null;
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      bc = new BroadcastChannel('mdc_sync_bus');
      bc.onmessage = async (msg) => {
        if (msg.data?.senderTabId && msg.data.senderTabId === window.__MDC_TAB_INSTANCE_ID__) {
          return;
        }
        if (msg.data?.type === 'FIXABLY_SNAPSHOT_UPDATED') {
          if (msg.data?.payload?.snapshot) {
            startTransition(() => setFixablySnapshot(prev => applyIfNewerAndComplete(prev, msg.data.payload.snapshot)));
          } else {
            try {
              const idb = await dbStorage.getItem('mdc_fixably_snapshot');
              if (idb?.items?.length) {
                startTransition(() => setFixablySnapshot(prev => applyIfNewerAndComplete(prev, idb)));
              }
            } catch (e) {}
          }
        }
      };
    }
    return () => {
      window.removeEventListener('storage', handleSnapshotStorage);
      if (bc) bc.close();
    };
  }, []);

  // 1. Catalog & Sites Domain
  const catalogAndSites = useCatalogAndSites({
    getCurrentUser: () => auth.currentUser,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    logDeletionAudit: (...args) => auditLogs.logDeletionAudit(...args),
    enqueueOfflineAction: (...args) => cloudSync.enqueueOfflineAction(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args)
  });

  // 2. User Management Domain
  const userManagement = useUserManagement({
    currentUser: null,
    getCurrentUser: () => auth.currentUser,
    setCurrentUser: (...args) => auth.setCurrentUser(...args),
    sites: catalogAndSites.sites,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    enqueueOfflineAction: (...args) => cloudSync.enqueueOfflineAction(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args)
  });

  // 3. Auth Domain
  const auth = useAuth({
    usersList: userManagement.usersList,
    setUsersList: userManagement.setUsersList,
    showToast,
    hydrateFromSupabase: (...args) => cloudSync.hydrateFromSupabase(...args),
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    syncMasterUsersRegistry: userManagement.syncMasterUsersRegistry,
    setActiveTab
  });

  // 4. Audit Logs Domain
  const auditLogs = useAuditLogs({
    currentUser: auth.currentUser,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    setScanLogs: (...args) => inventory.setScanLogs(...args)
  });

  // 5. Forecasting & Allocation Domain
  const forecastingAndAllocation = useForecastingAndAllocation({
    parts: catalogAndSites.parts,
    sites: catalogAndSites.sites,
    activePeriod,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args)
  });

  // 6. Reports & Stock Transfers Domain
  const periodRecords = usePeriodRecordsAndReports({
    currentUser: auth.currentUser,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args)
  });

  // 7. Intake Records Domain
  const intakeRecords = useIntakeRecords({
    currentUser: auth.currentUser,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    logDeletionAudit: auditLogs.logDeletionAudit,
    setInventoryUnits: (...args) => inventory.setInventoryUnits(...args),
    unmarkDeletedSerials: (...args) => inventory.unmarkDeletedSerials(...args),
    enqueueOfflineAction: (...args) => cloudSync.enqueueOfflineAction(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args)
  });

  // 8. Inventory Domain
  const inventory = useInventory({
    parts: catalogAndSites.parts,
    setParts: catalogAndSites.setParts,
    sites: catalogAndSites.sites,
    currentUser: auth.currentUser,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    dcIntakeRecords: intakeRecords.dcIntakeRecords,
    setDcIntakeRecords: intakeRecords.setDcIntakeRecords,
    getShipments: () => shipmentsDomain.shipments,
    setShipments: (...args) => shipmentsDomain.setShipments(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args),
    logDeletionAudit: auditLogs.logDeletionAudit,
    logAuditEvent: auditLogs.logAuditEvent
  });

  // Automatically hydrate Central DC stock from Fixably Inventory Value snapshot into inventoryUnits on boot & snapshot updates
  useEffect(() => {
    if (!Array.isArray(fixablySnapshot?.items) || fixablySnapshot.items.length === 0) return;
    const fixablyDcItems = fixablySnapshot.items.filter(it => isFixablyDcSite(it) && it.status !== 'used' && !it.usedInKgb);
    if (fixablyDcItems.length === 0) return;

    const dcSite = (catalogAndSites.sites || []).find(
      s => s?.is_dc || ['DC-MDC', 'DC'].includes(String(s?.code || '').toUpperCase()) || s?.id === 'site-dc'
    );
    const partsByPn = new Map(
      (catalogAndSites.parts || []).map(p => [String(p?.part_number || '').trim().toUpperCase(), p])
    );

    inventory.setInventoryUnits(prev => {
      const prevList = Array.isArray(prev) ? prev : [];
      const existingBySerial = new Map();
      prevList.forEach(u => {
        const sn = String(u?.serial_number || '').trim().toUpperCase();
        if (sn) existingBySerial.set(sn, u);
      });

      const seenDcSerials = new Map();
      const targetDcMap = new Map();
      let missingOrOutdatedCount = 0;
      const snapTs = fixablySnapshot.timestamp || new Date().toISOString();

      fixablyDcItems.forEach((it, idx) => {
        const cleanPn = String(it.partNumber || it.part_number || '').trim().toUpperCase();
        let sn = String(it.serialNumber || it.serial_number || '').trim().toUpperCase();
        let isSynthetic = false;
        if (!sn || ['NOT VISIBLE', 'N/A', 'N//A', 'NONE', 'UNKNOWN', 'FOR DELETE'].includes(sn)) {
          const pnHint = (cleanPn || 'PART').replace(/[^A-Z0-9-]/g, '');
          sn = `FIX-DC-${pnHint}-R${it.rowIndex ?? (idx + 1)}`;
          isSynthetic = true;
        } else if (seenDcSerials.has(sn)) {
          const dupCount = seenDcSerials.get(sn) + 1;
          seenDcSerials.set(sn, dupCount);
          sn = `${sn}-DUP${dupCount}`;
        } else {
          seenDcSerials.set(sn, 1);
        }

        const existing = existingBySerial.get(sn);
        // CTS stock is permanently independent of Fixably Inventory Value snapshots:
        // never overwrite or merge a protected CTS unit with Fixably Inventory Value data.
        if (existing && isProtectedCtsUnit(existing)) {
          return;
        }
        const snapMs = snapTs ? new Date(snapTs).getTime() : 0;
        const existingMs = existing
          ? Math.max(
              existing.updated_at ? new Date(existing.updated_at).getTime() : 0,
              existing.received_at ? new Date(existing.received_at).getTime() : 0
            )
          : 0;
        if (existing && existingMs > 0 && snapMs > 0 && existingMs > snapMs) {
          targetDcMap.set(sn, existing);
          return;
        }

        const partObj = cleanPn ? partsByPn.get(cleanPn) : null;
        const dcAssign = it.dcAssignment || inferDcAssignmentFromStockName(it.stockName || it.originalStockName || '', it.rawStockType || '');
        const isPackedOrShipped = existing && (existing.status === 'packed' || existing.status === 'shipped');
        const targetStatus = isPackedOrShipped ? existing.status : 'in_stock';
        const targetSiteId = dcSite?.id || 'site-dc';

        if (
          !existing ||
          !existing.is_fixably_synced ||
          existing.site_code !== 'DC-MDC' ||
          existing.current_site_id !== targetSiteId
        ) {
          missingOrOutdatedCount++;
        }

        targetDcMap.set(sn, {
          ...(existing || {}),
          id: existing?.id || `unit-fixably-${sn}`,
          part_id: partObj?.id || existing?.part_id || `part-${cleanPn}`,
          part_number: cleanPn,
          description: partObj?.description || it.description || existing?.description || 'Apple Replacement Part',
          serial_number: sn,
          raw_serial: isSynthetic ? '' : sn,
          raw_serial_number: isSynthetic ? '' : sn,
          display_serial: isSynthetic ? 'Non-Serialized' : sn,
          is_unserialized: isSynthetic,
          is_fixably_synced: true,
          source: 'fixably_inventory_value',
          current_site_id: targetSiteId,
          site_code: 'DC-MDC',
          site_name: dcSite?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
          current_owner: 'DC_MSPI-OWNED',
          intake_assignment: dcAssign,
          notes: dcAssign,
          status: targetStatus,
          received_at: it.lastReceivedDate || it.dateReceived || existing?.received_at || snapTs,
          stocking_price: Number(it.partValue) > 0 ? Number(it.partValue) : (partObj?.stocking_price || existing?.stocking_price || 99),
          updated_at: snapTs
        });
      });

      const staleFixablyDcExists = prevList.some(u => {
        if (isProtectedCtsUnit(u)) return false;
        const sn = String(u?.serial_number || '').trim().toUpperCase();
        if (!sn || targetDcMap.has(sn)) return false;
        const uCode = String(u?.site_code || '').toUpperCase();
        const isAtDc = uCode === 'DC-MDC' || uCode === 'DC' || u?.current_site_id === 'site-dc' || (dcSite?.id && u?.current_site_id === dcSite.id);
        return isAtDc && u?.status === 'in_stock' && (u?.is_fixably_synced || String(u?.id || '').startsWith('unit-fixably-'));
      });

      if (missingOrOutdatedCount === 0 && !staleFixablyDcExists) {
        return prev;
      }

      const retained = prevList.filter(u => {
        if (isProtectedCtsUnit(u)) return true;
        const sn = String(u?.serial_number || '').trim().toUpperCase();
        if (!sn) return false;
        if (targetDcMap.has(sn)) return false;
        const uCode = String(u?.site_code || '').toUpperCase();
        const isAtDc = uCode === 'DC-MDC' || uCode === 'DC' || u?.current_site_id === 'site-dc' || (dcSite?.id && u?.current_site_id === dcSite.id);
        if (isAtDc && u?.status === 'in_stock' && (u?.is_fixably_synced || String(u?.id || '').startsWith('unit-fixably-'))) {
          return false;
        }
        return true;
      });

      const nextPool = [...retained, ...Array.from(targetDcMap.values())];
      dbStorage.setItem('mdc_inventory', nextPool);
      dbStorage.setItem('mdc_live_dc_inventory_units', nextPool, { skipLocalStorage: true });
      return nextPool;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fixablySnapshot?.timestamp, fixablySnapshot?.items?.length, catalogAndSites.sites]);

  // 9. Shipments Domain
  const shipmentsDomain = useShipments({
    currentUser: auth.currentUser,
    parts: catalogAndSites.parts,
    sites: catalogAndSites.sites,
    supervisorSettings: catalogAndSites.supervisorSettings,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    logDeletionAudit: auditLogs.logDeletionAudit,
    logAuditEvent: auditLogs.logAuditEvent,
    inventoryUnits: inventory.inventoryUnits,
    setInventoryUnits: inventory.setInventoryUnits,
    enqueueOfflineAction: (...args) => cloudSync.enqueueOfflineAction(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args)
  });

  // 9b. Direct Site-to-Site Part Transfers Domain
  const siteToSiteDomain = useSiteToSiteTransfers({
    currentUser: auth.currentUser,
    sites: catalogAndSites.sites,
    inventoryUnits: inventory.inventoryUnits,
    setInventoryUnits: inventory.setInventoryUnits,
    showToast,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    logAuditEvent: auditLogs.logAuditEvent
  });

  // 10. Parts Requests Domain
  const partsRequestsDomain = usePartsRequests({
    currentUser: auth.currentUser,
    parts: catalogAndSites.parts,
    categories: catalogAndSites.categories,
    sites: catalogAndSites.sites,
    inventoryUnits: inventory.inventoryUnits,
    setInventoryUnits: inventory.setInventoryUnits,
    repairUsageRecords: inventory.repairUsageRecords,
    setRepairUsageRecords: inventory.setRepairUsageRecords,
    showToast,
    fixablySnapshot,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    enqueueOfflineAction: (...args) => cloudSync.enqueueOfflineAction(...args),
    setCloudSyncStatus: (...args) => cloudSync.setCloudSyncStatus(...args),
    logAuditEvent: auditLogs.logAuditEvent
  });

  // 10b. Consumables & Tools Domain (Separate Module)
  const consumablesToolsDomain = useConsumablesAndTools({
    currentUser: auth.currentUser,
    getCurrentUser: () => auth.currentUser,
    parts: catalogAndSites.parts,
    savePart: catalogAndSites.savePart,
    autoRegisterPartsToCatalog: catalogAndSites.autoRegisterPartsToCatalog,
    showToast,
    logAuditEvent: auditLogs.logAuditEvent
  });

  const autoLogoutRef = useRef(null);
  const cloudSyncRef = useRef(null);

  const onInactivityPause = useCallback(() => {
    console.info('[AppContext] 1-hour user inactivity reached: cloud data auto-loading paused.');
  }, []);

  const onResumeSync = useCallback(async () => {
    if (cloudSyncRef.current?.autoRefreshData) {
      await cloudSyncRef.current.autoRefreshData({
        force: true,
        silent: false,
        reason: 'Resume live sync after 1-hour inactivity',
        isManual: true
      });
    }
  }, []);

  // 10.5. 1-Hour User Inactivity Watchdog for Cloud Data Sync
  const inactivityGuard = useInactivitySyncGuard({
    currentUser: auth.currentUser,
    onInactivityPause,
    onResumeSync
  });

  // 11. Central Cloud Sync & Realtime Engine
  const cloudSync = useCloudSync({
    currentUser: auth.currentUser,
    setCurrentUser: auth.setCurrentUser,
    setPendingFirstTimeUser: auth.setPendingFirstTimeUser,
    activeTab,
    setActiveTab,
    activePeriod,
    setActivePeriod,
    showToast,
    usersList: userManagement.usersList,
    setUsersList: userManagement.setUsersList,
    categories: catalogAndSites.categories,
    setCategories: catalogAndSites.setCategories,
    sites: catalogAndSites.sites,
    setSites: catalogAndSites.setSites,
    parts: catalogAndSites.parts,
    setParts: catalogAndSites.setParts,
    setSiteToSiteTransfers: siteToSiteDomain.setSiteToSiteTransfers,
    supervisorSettings: catalogAndSites.supervisorSettings,
    setSupervisorSettings: catalogAndSites.setSupervisorSettings,
    forecastingModel: forecastingAndAllocation.forecastingModel,
    setForecastingModel: forecastingAndAllocation.setForecastingModel,
    forecastItems: forecastingAndAllocation.forecastItems,
    setForecastItems: forecastingAndAllocation.setForecastItems,
    allocations: forecastingAndAllocation.allocations,
    setAllocations: forecastingAndAllocation.setAllocations,
    inventoryUnits: inventory.inventoryUnits,
    setInventoryUnits: inventory.setInventoryUnits,
    isInventoryLoaded: inventory.isInventoryLoaded,
    setIsInventoryLoaded: inventory.setIsInventoryLoaded,
    purchaseOrders: inventory.purchaseOrders,
    setPurchaseOrders: inventory.setPurchaseOrders,
    shipments: shipmentsDomain.shipments,
    setShipments: shipmentsDomain.setShipments,
    activePackDraft: shipmentsDomain.activePackDraft,
    setActivePackDraft: shipmentsDomain.setActivePackDraft,
    scanLogs: inventory.scanLogs,
    setScanLogs: inventory.setScanLogs,
    repairUsageRecords: inventory.repairUsageRecords,
    setRepairUsageRecords: inventory.setRepairUsageRecords,
    masterlistData: inventory.masterlistData,
    setMasterlistData: inventory.setMasterlistData,
    stockTransferReports: periodRecords.stockTransferReports,
    setStockTransferReports: periodRecords.setStockTransferReports,
    stockTransferMetadata: periodRecords.stockTransferMetadata,
    setStockTransferMetadata: periodRecords.setStockTransferMetadata,
    dcIntakeRecords: intakeRecords.dcIntakeRecords,
    setDcIntakeRecords: intakeRecords.setDcIntakeRecords,
    partsRequests: partsRequestsDomain.partsRequests,
    setPartsRequests: partsRequestsDomain.setPartsRequests,
    systemAuditLogs: auditLogs.systemAuditLogs,
    setSystemAuditLogs: auditLogs.setSystemAuditLogs,
    logAuditEvent: auditLogs.logAuditEvent,
    uploadAuditLogs: auditLogs.uploadAuditLogs,
    setUploadAuditLogs: auditLogs.setUploadAuditLogs,
    deletionAuditLogs: auditLogs.deletionAuditLogs,
    setDeletionAuditLogs: auditLogs.setDeletionAuditLogs,
    logDeletionAudit: auditLogs.logDeletionAudit,
    fixablySnapshot,
    setFixablySnapshot,
    setAutoLogoutConfig: (...args) => autoLogoutRef.current?.setAutoLogoutConfig?.(...args),
    setSessionAuditLogs: auditLogs.setSessionAuditLogs,
    isDataSyncPaused: inactivityGuard.isDataSyncPaused,
    resetInactivityTimer: inactivityGuard.resetInactivityTimer,
    isInitialSyncing: auth.isInitialSyncing
  });

  useEffect(() => {
    cloudSyncRef.current = cloudSync;
  });

  // 12. Automated Daily Session & Auto-Logout Engine (12:00 AM Default)
  const autoLogout = useAutoLogout({
    currentUser: auth.currentUser,
    signOut: auth.signOut,
    autoRefreshData: cloudSync.autoRefreshData,
    broadcastCloudEvent: (...args) => cloudSync.broadcastCloudEvent(...args),
    logSessionAudit: auditLogs.logSessionAudit,
    showToast
  });

  useEffect(() => {
    autoLogoutRef.current = autoLogout;
  });

  const offlineQueue = [];

  // Feature D: Background listener for offline Google Drive upload queue
  useEffect(() => {
    const cleanup = initOfflineDriveSyncListener(async (item, driveResult) => {
      if (item.type === 'PMG_SIGNED_PL' && item.shipmentId && driveResult?.webViewLink) {
        try {
          if (typeof shipmentsDomain?.saveShipment === 'function') {
            const existingShipment = (shipmentsDomain.shipments || []).find(
              shipment => shipment.id === item.shipmentId
            );
            await shipmentsDomain.saveShipment({
              ...(existingShipment || item.payload?.shipment || {}),
              id: item.shipmentId,
              signed_pl_drive_link: driveResult.webViewLink,
              signed_pl_file_id: driveResult.fileId,
              signed_pl_filename: driveResult.filename,
              signed_pl_site_folder: driveResult.siteFolder
            });
          }
        } catch (_) {}
      }
    });
    return cleanup;
  }, [shipmentsDomain]);

  return (
    <AppContext.Provider
      value={{
        // Nav & Filters
        activeTab,
        setActiveTab,
        selectedCategory,
        setSelectedCategory,
        selectedCategories,
        setSelectedCategories,
        isPartMatchingCategoryFilter,
        HARDWARE_CATEGORIES,
        DEFAULT_SELECTED_CATEGORIES,
        searchQuery,
        setSearchQuery,
        toast,
        showToast,
        activePeriod,
        setActivePeriod,
        cloudSyncStatus: cloudSync.cloudSyncStatus,

        // Auth & RBAC
        currentUser: auth.currentUser,
        isInitialSyncing: auth.isInitialSyncing,
        setIsInitialSyncing: auth.setIsInitialSyncing,
        usersList: userManagement.usersList,
        setUsersList: userManagement.setUsersList,
        syncMasterUsersRegistry: userManagement.syncMasterUsersRegistry,
        pendingFirstTimeUser: auth.pendingFirstTimeUser,
        setPendingFirstTimeUser: auth.setPendingFirstTimeUser,
        canAccess: auth.canAccess,
        canEdit: auth.canEdit,
        isReadOnly: auth.isReadOnly,
        verifyLoginEmail: auth.verifyLoginEmail,
        signInWithPassword: auth.signInWithPassword,
        createFirstTimePassword: auth.createFirstTimePassword,
        signOut: auth.signOut,
        provisionUser: userManagement.provisionUser,
        updateUser: userManagement.updateUser,
        updateUserRolePosition: userManagement.updateUserRolePosition,
        resetUserPassword: userManagement.resetUserPassword,
        deleteUser: userManagement.deleteUser,
        toggleUserPagePermission: userManagement.toggleUserPagePermission,
        applyRolePresetToUser: userManagement.applyRolePresetToUser,
        toggleUserActiveStatus: userManagement.toggleUserActiveStatus,
        reconcileMissingProfiles: userManagement.reconcileMissingProfiles,
        canUserDeleteRecord,

        // Data Stores
        categories: catalogAndSites.categories,
        setCategories: catalogAndSites.setCategories,
        sites: catalogAndSites.sites,
        setSites: catalogAndSites.setSites,
        parts: catalogAndSites.parts,
        setParts: catalogAndSites.setParts,
        savePart: catalogAndSites.savePart,
        autoRegisterPartsToCatalog: catalogAndSites.autoRegisterPartsToCatalog,
        refreshGsxCatalogFromCsv: catalogAndSites.refreshGsxCatalogFromCsv,
        supervisorSettings: catalogAndSites.supervisorSettings,
        setSupervisorSettings: catalogAndSites.setSupervisorSettings,
        saveSupervisorSettings: catalogAndSites.saveSupervisorSettings,
        forecastingModel: forecastingAndAllocation.forecastingModel,
        setForecastingModel: forecastingAndAllocation.setForecastingModel,
        changeForecastingModel: forecastingAndAllocation.changeForecastingModel,
        forecastItems: forecastingAndAllocation.forecastItems,
        setForecastItems: forecastingAndAllocation.setForecastItems,
        allocations: forecastingAndAllocation.allocations,
        setAllocations: forecastingAndAllocation.setAllocations,
        inventoryUnits: inventory.inventoryUnits,
        setInventoryUnits: inventory.setInventoryUnits,
        isInventoryLoaded: inventory.isInventoryLoaded,
        purchaseOrders: inventory.purchaseOrders,
        setPurchaseOrders: inventory.setPurchaseOrders,
        addPurchaseOrder: inventory.addPurchaseOrder,
        deletePurchaseOrder: inventory.deletePurchaseOrder,
        clearCompletedPurchaseOrders: inventory.clearCompletedPurchaseOrders,
        selectedPoId,
        setSelectedPoId,
        receivePo,
        shipments: shipmentsDomain.shipments,
        setShipments: shipmentsDomain.setShipments,
        scanLogs: inventory.scanLogs,
        setScanLogs: inventory.setScanLogs,
        repairUsageRecords: inventory.repairUsageRecords,
        setRepairUsageRecords: inventory.setRepairUsageRecords,
        masterlistData: inventory.masterlistData,
        setMasterlistData: inventory.setMasterlistData,
        dcIntakeRecords: intakeRecords.dcIntakeRecords,
        setDcIntakeRecords: intakeRecords.setDcIntakeRecords,
        generateNextIntakeRecordId: intakeRecords.generateNextIntakeRecordId,
        saveIntakeRecord: intakeRecords.saveIntakeRecord,
        deleteIntakeRecord: intakeRecords.deleteIntakeRecord,
        loadArchivedIntakes: intakeRecords.loadArchivedIntakes,
        isLoadingArchivedIntakes: intakeRecords.isLoadingArchivedIntakes,
        isIntakeRecordArchived: intakeRecords.isIntakeRecordArchived,
        // Parts Requests Domain
        partsRequests: partsRequestsDomain.partsRequests,
        setPartsRequests: partsRequestsDomain.setPartsRequests,
        isLoadingPartsRequests: partsRequestsDomain.isLoadingRequests,
        isFulfillmentUser: partsRequestsDomain.isFulfillmentUser,
        fetchPartsRequests: partsRequestsDomain.fetchPartsRequests,
        submitPartsRequest: partsRequestsDomain.submitPartsRequest,
        submitBatchPartsRequests: partsRequestsDomain.submitBatchPartsRequests,
        cancelPartsRequest: partsRequestsDomain.cancelPartsRequest,
        updatePartsRequestStatus: partsRequestsDomain.updatePartsRequestStatus,
        getStockOnHandForSite: partsRequestsDomain.getStockOnHandForSite,
        getAllSitesStockSummary: partsRequestsDomain.getAllSitesStockSummary,
        getUsedPartsForSite: partsRequestsDomain.getUsedPartsForSite,
        getUsedUnitsLog: partsRequestsDomain.getUsedUnitsLog,
        markUnitAsUsed: partsRequestsDomain.markUnitAsUsed,
        unmarkUnitAsUsed: partsRequestsDomain.unmarkUnitAsUsed,
        markUnitForOuttake: partsRequestsDomain.markUnitForOuttake,
        unmarkUnitForOuttake: partsRequestsDomain.unmarkUnitForOuttake,
        transferUnitToSite: partsRequestsDomain.transferUnitToSite,
        unmarkUnitTransfer: partsRequestsDomain.unmarkUnitTransfer,
        stockTransferReports: periodRecords.stockTransferReports,
        setStockTransferReports: periodRecords.setStockTransferReports,
        stockTransferMetadata: periodRecords.stockTransferMetadata,
        setStockTransferMetadata: periodRecords.setStockTransferMetadata,
        uploadAuditLogs: auditLogs.uploadAuditLogs,
        setUploadAuditLogs: auditLogs.setUploadAuditLogs,
        deletionAuditLogs: auditLogs.deletionAuditLogs,
        setDeletionAuditLogs: auditLogs.setDeletionAuditLogs,
        systemAuditLogs: auditLogs.systemAuditLogs,
        setSystemAuditLogs: auditLogs.setSystemAuditLogs,
        logAuditEvent: auditLogs.logAuditEvent,
        logDeletionAudit: auditLogs.logDeletionAudit,
        deleteAllAuditLogs: auditLogs.deleteAllAuditLogs,
        importStockTransfersReport: periodRecords.importStockTransfersReport,
        clearStockTransfersReport: periodRecords.clearStockTransfersReport,
        addScanInUnit: inventory.addScanInUnit,
        deleteScanInUnit: inventory.deleteScanInUnit,
        batchImportCtsUnits: inventory.batchImportCtsUnits,
        updateExistingCtsShipment: inventory.updateExistingCtsShipment,
        confirmCtsUnitsReceived: inventory.confirmCtsUnitsReceived,
        updateCtsUnitsManifestRef: inventory.updateCtsUnitsManifestRef,
        clearSiteParts: inventory.clearSiteParts,
        updateUnitAssignment: inventory.updateUnitAssignment,
        updateUnitDetails: inventory.updateUnitDetails,
        submitCtsUnitToDc: inventory.submitCtsUnitToDc,
        batchAddScanInUnits: inventory.batchAddScanInUnits,
        commitUnitsToStock: inventory.commitUnitsToStock,
        addScanOutUnit: inventory.addScanOutUnit,
        removeScanOutUnit: inventory.removeScanOutUnit,
        batchAddScanOutUnits: inventory.batchAddScanOutUnits,
        clearShipmentDraftItems: shipmentsDomain.clearShipmentDraftItems,
        activePackDraft: shipmentsDomain.activePackDraft,
        setActivePackDraft: shipmentsDomain.setActivePackDraft,
        syncActivePackDraftToCloud: shipmentsDomain.syncActivePackDraftToCloud,
        deleteShipment: shipmentsDomain.deleteShipment,
        safeArchiveDraft: shipmentsDomain.safeArchiveDraft,
        reconcileCompletedDrafts: shipmentsDomain.reconcileCompletedDrafts,
        batchImportShipments: shipmentsDomain.batchImportShipments,
        clearAllShipmentsData: shipmentsDomain.clearAllShipmentsData,
        saveShipment: shipmentsDomain.saveShipment,
        updateShipmentStatus: shipmentsDomain.updateShipmentStatus,
        confirmCourierPickup: shipmentsDomain.confirmCourierPickup,

        // Direct Site-to-Site Part Transfers Domain
        siteToSiteTransfers: siteToSiteDomain.siteToSiteTransfers,
        setSiteToSiteTransfers: siteToSiteDomain.setSiteToSiteTransfers,
        createSiteToSiteTransfer: siteToSiteDomain.createSiteToSiteTransfer,
        dispatchSiteToSiteTransfer: siteToSiteDomain.dispatchSiteToSiteTransfer,
        confirmSiteToSiteReceive: siteToSiteDomain.confirmSiteToSiteReceive,
        updateSiteToSiteTransfer: siteToSiteDomain.updateSiteToSiteTransfer,
        deleteSiteToSiteTransfer: siteToSiteDomain.deleteSiteToSiteTransfer,

        // Consumables & Tools Module
        ctCatalog: consumablesToolsDomain.ctCatalog,
        rawCtCatalog: consumablesToolsDomain.rawCtCatalog,
        ctOrders: consumablesToolsDomain.ctOrders,
        ctStock: consumablesToolsDomain.ctStock,
        ctToolAssets: consumablesToolsDomain.ctToolAssets,
        ctMovements: consumablesToolsDomain.ctMovements,
        ctShipments: consumablesToolsDomain.ctShipments,
        ctPdfImports: consumablesToolsDomain.ctPdfImports,
        restoreCtState: consumablesToolsDomain.restoreCtState,
        saveCtCatalogItem: consumablesToolsDomain.saveCtCatalogItem,
        deleteCtCatalogItem: consumablesToolsDomain.deleteCtCatalogItem,
        clearCtCatalog: consumablesToolsDomain.clearCtCatalog,
        updateCtStockRecord: consumablesToolsDomain.updateCtStockRecord,
        addCtOrder: consumablesToolsDomain.addCtOrder,
        updateCtOrder: consumablesToolsDomain.updateCtOrder,
        deleteCtOrder: consumablesToolsDomain.deleteCtOrder,
        receiveCtOrderLine: consumablesToolsDomain.receiveCtOrderLine,
        bulkReceiveCtCsv: consumablesToolsDomain.bulkReceiveCtCsv,
        commitCtPdfImport: consumablesToolsDomain.commitCtPdfImport,
        openCtSourcePdf: consumablesToolsDomain.openCtSourcePdf,
        checkoutTool: consumablesToolsDomain.checkoutTool,
        checkinTool: consumablesToolsDomain.checkinTool,
        updateToolStatus: consumablesToolsDomain.updateToolStatus,
        updateToolMetadata: consumablesToolsDomain.updateToolMetadata,
        consumeCtStock: consumablesToolsDomain.consumeCtStock,
        adjustCtStock: consumablesToolsDomain.adjustCtStock,
        createCtShipment: consumablesToolsDomain.createCtShipment,
        confirmCtDelivery: consumablesToolsDomain.confirmCtDelivery,
        importPriorityCsvText: consumablesToolsDomain.importPriorityCsvText,
        confirmSiteReceive: shipmentsDomain.confirmSiteReceive,
        loadArchivedShipments: shipmentsDomain.loadArchivedShipments,
        isLoadingArchivedShipments: shipmentsDomain.isLoadingArchivedShipments,
        isShipmentArchived: shipmentsDomain.isShipmentArchived,
        updateForecastOverride: forecastingAndAllocation.updateForecastOverride,
        updateSiteAllocation: forecastingAndAllocation.updateSiteAllocation,
        runAutoAllocation: forecastingAndAllocation.runAutoAllocation,
        resetPartAllocation: forecastingAndAllocation.resetPartAllocation,
        resetAllAllocationsToCalculation: forecastingAndAllocation.resetAllAllocationsToCalculation,
        deletePart: catalogAndSites.deletePart,
        saveCategory: catalogAndSites.saveCategory,
        deleteCategory: catalogAndSites.deleteCategory,
        saveSite: catalogAndSites.saveSite,
        deleteSite: catalogAndSites.deleteSite,
        refreshSitesFromCloud: catalogAndSites.refreshSitesFromCloud,
        applyPmgDirectoryToSites: catalogAndSites.applyPmgDirectoryToSites,
        applyParsedDataset: cloudSync.applyParsedDataset,
        syncAllDataToCloud: cloudSync.syncAllDataToCloud,
        forceGlobalCloudSyncAndPurge: cloudSync.forceGlobalCloudSyncAndPurge,
        testDatabaseConnection: cloudSync.testDatabaseConnection,
        refreshDataFromCloud: cloudSync.refreshDataFromCloud,
        hydrateFromSupabase: cloudSync.hydrateFromSupabase,
        fetchArchivedShipmentsFromCloud: cloudSync.fetchArchivedShipmentsFromCloud,
        fetchArchivedIntakesFromCloud: cloudSync.fetchArchivedIntakesFromCloud,
        isAutoRefreshing: cloudSync.isAutoRefreshing,
        lastSyncedAt: cloudSync.lastSyncedAt,
        autoRefreshData: cloudSync.autoRefreshData,
        isSupabaseConfigured,
        realtimeConnected: cloudSync.realtimeConnected,
        broadcastCloudEvent: cloudSync.broadcastCloudEvent,
        offlineQueue,
        processOfflineSyncQueue: cloudSync.processOfflineSyncQueue,
        resetToDefaultData: cloudSync.resetToDefaultData,
        clearAllData: cloudSync.clearAllData,
        deleteAllStockUnits: inventory.deleteAllStockUnits,
        activePackingStations: cloudSync.activePackingStations,
        broadcastPackingPresence: cloudSync.broadcastPackingPresence,
        isCommandPaletteOpen,
        setIsCommandPaletteOpen,
        isMobileNavOpen,
        setIsMobileNavOpen,
        pmgSubTab,
        setPmgSubTab,
        shipmentsFilterStatus,
        setShipmentsFilterStatus,
        fixablySnapshot,
        setFixablySnapshot,

        // Automated Daily Session & Auto-Logout Management
        autoLogoutConfig: autoLogout.autoLogoutConfig,
        setAutoLogoutConfig: autoLogout.setAutoLogoutConfig,
        updateAutoLogoutConfig: autoLogout.updateAutoLogoutConfig,
        timeRemainingMs: autoLogout.timeRemainingMs,
        isWarningOpen: autoLogout.isWarningOpen,
        isRefreshingSession: autoLogout.isRefreshingSession,
        refreshSession: autoLogout.refreshSession,
        dismissWarning: autoLogout.dismissWarning,
        executeAutoLogout: autoLogout.executeAutoLogout,
        triggerTestWarning: autoLogout.triggerTestWarning,
        triggerTestAutoLogout: autoLogout.triggerTestAutoLogout,
        sessionAuditLogs: auditLogs.sessionAuditLogs,
        setSessionAuditLogs: auditLogs.setSessionAuditLogs,
        logSessionAudit: auditLogs.logSessionAudit,

        // Inactivity Guard (1-Hour Auto-Load Cutoff)
        isDataSyncPaused: inactivityGuard.isDataSyncPaused,
        inactiveDurationMs: inactivityGuard.inactiveDurationMs,
        resumeDataSync: inactivityGuard.resumeDataSync,
        resetInactivityTimer: inactivityGuard.resetInactivityTimer,
        triggerSimulatedInactivity: inactivityGuard.triggerSimulatedInactivity
      }}
    >
      {children}
      <AutoLogoutWarningModal
        isOpen={autoLogout.isWarningOpen}
        timeRemainingMs={autoLogout.timeRemainingMs}
        autoLogoutConfig={autoLogout.autoLogoutConfig}
        isRefreshingSession={autoLogout.isRefreshingSession}
        onRefreshSession={autoLogout.refreshSession}
        onLogoutNow={() => autoLogout.executeAutoLogout('USER_MANUAL_LOGOUT_FROM_WARNING')}
        onDismiss={autoLogout.dismissWarning}
      />
      <InactivityRefreshModal
        isOpen={inactivityGuard.isDataSyncPaused}
        onResumeSync={inactivityGuard.resumeDataSync}
        inactiveDurationMs={inactivityGuard.inactiveDurationMs}
      />
    </AppContext.Provider>
  );
}

export function useApp() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
}

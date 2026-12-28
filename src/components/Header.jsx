import { useState, useEffect, useRef } from 'react';
import { useApp } from '../context/AppContext';
import { clearOperationalLocalStorage } from '../utils/cacheManager';
import { Search, RefreshCw, Calendar, Menu, CheckCircle2, CloudOff, PauseCircle } from 'lucide-react';
import HeaderCategoryFilter from './HeaderCategoryFilter';
import { formatTo12HourTime } from '../utils/dateUtils';

export default function Header() {
  const {
    activeTab,
    cloudSyncStatus,
    isAutoRefreshing,
    lastSyncedAt,
    autoRefreshData,
    showToast,
    setIsCommandPaletteOpen,
    isSupabaseConfigured,
    realtimeConnected,
    isDataSyncPaused,
    offlineQueue,
    processOfflineSyncQueue: _processOfflineSyncQueue,
    activePeriod,
    isMobileNavOpen,
    setIsMobileNavOpen,
    currentUser,
    pmgSubTab
  } = useApp();

  const handleManualSync = async () => {
    try {
      // Clear any stale local storage cache while keeping session
      await clearOperationalLocalStorage({ keepSession: true });
      try { localStorage.removeItem('mdc_last_override_time'); } catch (e) {}
      if (autoRefreshData) {
        await autoRefreshData({ force: true, silent: false, isManual: true, reason: 'Header manual sync' });
      }
    } catch (err) {
      console.error('Manual sync error:', err);
      showToast('Error syncing with cloud database', 'error');
    }
  };

  const tabConfig = {
    dashboard: { title: 'DC Overview & Analytics', section: 'Core', showCategories: true },
    'pmg-dashboard': { title: 'PMG Operations Dashboard', section: 'Branch Operations', showCategories: false },
    'supervisor-dashboard': { title: 'Site Supervisor Command Center', section: 'Branch Operations', showCategories: false },
    import: { title: 'Fixably & GSX Data Import', section: 'Planning', showCategories: false },
    forecast: { title: 'Demand Forecasting & POs', section: 'Planning', showCategories: true },
    orders: { title: 'Purchase Orders', section: 'Planning', showCategories: false },
    'scan-in': { 
      title: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor')
        ? (pmgSubTab === 'stock_on_hand'
            ? 'Branch Stock On Hand'
            : pmgSubTab === 'audit'
              ? 'Scan-In Audit Trail'
              : 'Receive Scan-In Station')
        : 'Receive Scan-In',
      section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Branch Operations' : 'Warehouse Operations', 
      showCategories: false 
    },
    'intake-records': { title: 'DC Parts Stock Records', section: 'Warehouse Operations', showCategories: false },
    allocation: { title: 'Inventory Allocation Matrix', section: 'Planning', showCategories: true },
    'scan-out': { title: 'Pack Scan-Out & Manifest', section: 'Warehouse Operations', showCategories: false },
    shipments: { title: 'Outbound Shipments', section: 'Distribution', showCategories: false },
    reports: { title: 'Stock Transfer Reports', section: 'Reports & Analytics', showCategories: true },
    'dc-stock-monitoring': { title: 'DC Stock Monitoring & SDR', section: 'Reports & Analytics', showCategories: false },
    'site-transfers-fifo': { title: 'Site Transfers & FIFO Audit', section: 'Reports & Analytics', showCategories: false },
    'forecast-reports': { title: 'Forecasting Reports & Analytics', section: 'Reports & Analytics', showCategories: true },
    audit: { title: 'Serialized Audit Trail', section: 'Traceability', showCategories: false },
    settings: { title: 'Settings', section: 'Admin', showCategories: true },
    'user-access': {
      title: currentUser?.role === 'site_supervisor' ? 'Site PMG Team Management' : 'User Access Management',
      section: currentUser?.role === 'site_supervisor' ? 'Site Administration' : 'Admin',
      showCategories: false
    },
    'request-parts': (pmgSubTab === 'stock_on_hand')
      ? { title: 'Branch Stock On Hand', section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Branch Operations' : 'Operations & Logistics', showCategories: false }
      : (pmgSubTab === 'usage_history')
        ? { title: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Parts Consumption Log' : 'Used Parts History', section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Branch Operations' : 'Operations & Logistics', showCategories: false }
        : (pmgSubTab === 'all_stocks' || pmgSubTab === 'multi_site')
          ? { title: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Multi-Site Inventory Dashboard' : 'All Stocks & Multi-Site', section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Network Visibility' : 'Operations & Logistics', showCategories: false }
          : { title: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Parts Requests' : 'Parts Requests & Replenishment', section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Branch Operations' : 'Operations & Logistics', showCategories: false },
    'all-stocks': { 
      title: 'All Stocks & Inventory', 
      section: 'Operations & Logistics', 
      showCategories: false 
    },
    'multi-site': { 
      title: 'Multi-Site Inventory Dashboard', 
      section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Network Visibility' : 'Operations & Logistics', 
      showCategories: false 
    },
    'cts-monitor': {
      title: 'CTS Stock Monitor',
      section: (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'Network Visibility' : 'Operations & Logistics',
      showCategories: false
    },
    feedback: {
      title: 'Developer Direct Support',
      section: 'Support & Help',
      showCategories: false
    },
    'drive-hub': {
      title: 'Google Drive Document Hub & Archive',
      section: 'Cloud Storage & Documents',
      showCategories: false
    },
    'consumables-tools': {
      title: 'Consumables & Service Tools',
      section: 'Consumables & Tools',
      showCategories: false
    },
    'consumables-receiving': {
      title: 'Consumables & Tools Receiving',
      section: 'Consumables & Tools',
      showCategories: false
    },
    'consumables-shipping': {
      title: 'Consumables & Tools Packing List',
      section: 'Consumables & Tools',
      showCategories: false
    },
    'consumables-history': {
      title: 'CT Movement & Shipment Archive',
      section: 'Consumables & Tools',
      showCategories: false
    }
  };

  const currentMeta = tabConfig[activeTab] || { title: 'MobileCare DC System', section: 'Operations', showCategories: false };

  const formattedSyncTime = lastSyncedAt
    ? formatTo12HourTime(lastSyncedAt)
    : 'Just now';

  const [networkOnline, setNetworkOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [probeOnline, setProbeOnline] = useState(null);

  useEffect(() => {
    const handleOnline = () => {
      setNetworkOnline(true);
      setProbeOnline(true);
    };
    const handleOffline = () => {
      setNetworkOnline(false);
      checkConnectivity();
    };

    const checkConnectivity = async () => {
      if (typeof window === 'undefined') return;
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);
        const res = await fetch(`${window.location.origin}/favicon.ico?_t=${Date.now()}`, {
          method: 'HEAD',
          cache: 'no-store',
          signal: controller.signal
        });
        clearTimeout(timeoutId);
        setProbeOnline(res.ok || res.status < 500);
      } catch (e) {
        setProbeOnline(false);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // If browser navigator reports offline on mount, verify with probe to bypass Chromium false negatives
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      checkConnectivity();
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Multi-tier resilient online status:
  // 1. Supabase Realtime WebSocket connected -> 100% Online
  // 2. Cloud DB reported online -> 100% Online
  // 3. Active HTTP probe succeeded -> 100% Online
  // 4. Browser reports online and cloud sync has not failed -> Online
  const isEffectivelyOnline = Boolean(
    realtimeConnected ||
    cloudSyncStatus?.isOnline === true ||
    probeOnline === true ||
    (networkOnline && cloudSyncStatus?.isOnline !== false)
  );
  const isOffline = !isEffectivelyOnline;

  const currentSystemYear = new Date().getFullYear();
  const currentMonthName = new Date().toLocaleString('en-US', { month: 'long' });
  const displayPeriod = (() => {
    if (!activePeriod) return `${currentMonthName} ${currentSystemYear}`;
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const pYear = activePeriod.year || currentSystemYear;
    if (activePeriod.label && !activePeriod.label.toLowerCase().includes('master')) {
      return activePeriod.label;
    }
    if (activePeriod.month && activePeriod.month >= 1 && activePeriod.month <= 12) {
      return `${monthNames[activePeriod.month - 1]} ${pYear}`;
    }
    return `${currentMonthName} ${pYear}`;
  })();

  const isPmg = currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor';
  const pmgBranchCode = String(currentUser?.siteCode || currentUser?.site_code || 'Branch').trim();
  const isSyncActive = Boolean(isSupabaseConfigured && !isOffline && (isAutoRefreshing || cloudSyncStatus?.isSaving));
  const isSavingOnly = Boolean(cloudSyncStatus?.isSaving && !isAutoRefreshing);
  const [justSynced, setJustSynced] = useState(false);
  const [syncElapsedSec, setSyncElapsedSec] = useState(0);
  const wasSyncActiveRef = useRef(false);

  useEffect(() => {
    if (!isSyncActive) {
      setSyncElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const interval = setInterval(() => {
      setSyncElapsedSec((Date.now() - startedAt) / 1000);
    }, 500);
    return () => clearInterval(interval);
  }, [isSyncActive]);

  useEffect(() => {
    if (wasSyncActiveRef.current && !isSyncActive && isSupabaseConfigured && !isOffline) {
      setJustSynced(true);
      const timer = setTimeout(() => setJustSynced(false), 2400);
      wasSyncActiveRef.current = false;
      return () => clearTimeout(timer);
    }
    wasSyncActiveRef.current = isSyncActive;
  }, [isSyncActive, isSupabaseConfigured, isOffline]);

  return (
    <header
      className={`header-bar ${isPmg ? 'floating-header pmg-floating-header' : ''} ${
        isSyncActive ? 'header-is-syncing' : ''
      } ${isSyncActive || justSynced ? 'header-has-sync-banner' : ''}`}
    >
      {/* Left: Hamburger, Section Breadcrumb, Page Title & Category Filters */}
      <div className="header-left">
        <button
          type="button"
          className={`header-mobile-toggle-btn ${isMobileNavOpen ? 'active' : ''}`}
          onClick={() => setIsMobileNavOpen(prev => !prev)}
          aria-label="Toggle navigation menu"
          title={isMobileNavOpen ? 'Close Menu' : 'Open Menu'}
        >
          <Menu size={20} />
        </button>

        <div className="header-title-container">
          <div className="header-section-breadcrumb">
            <span>{currentMeta.section}</span>
          </div>
          <h1 className="header-page-title" title={currentMeta.title}>
            <span>{currentMeta.title}</span>
          </h1>
        </div>

        {/* Global Part Category Multi-Select Filter Popover */}
        {currentMeta.showCategories && <HeaderCategoryFilter />}
      </div>

      {/* Right: Active Period, Live Sync Badge, Global ⌘K Search, Force Sync & Scan Switcher */}
      <div className="header-right">
        {/* Active Data Collection Period Display */}
        <div className="header-period-badge" title={`Data Collection Period: ${displayPeriod}`}>
          <Calendar size={13} className="period-icon" />
          <span className="period-label">Period:</span>
          <strong className="period-value">{displayPeriod}</strong>
        </div>

        {/* Live Cloud DB Auto-Refresh & Auto-Save Indicator */}
        <button
          type="button"
          className={`header-sync-badge ${
            !isSupabaseConfigured
              ? 'sync-local'
              : isOffline
              ? 'sync-offline'
              : isAutoRefreshing
              ? 'sync-refreshing'
              : cloudSyncStatus?.isSaving
              ? 'sync-saving'
              : isDataSyncPaused
              ? 'sync-inactive'
              : justSynced
              ? 'sync-online sync-just-completed'
              : 'sync-online'
          }`}
          onClick={handleManualSync}
          aria-live="polite"
          aria-busy={isSyncActive}
          title={
            !isSupabaseConfigured
              ? 'Cloud sync is not configured — working in local mode'
              : isOffline
              ? `You are offline. ${offlineQueue?.length || 0} change(s) will sync automatically when reconnected.`
              : isAutoRefreshing
              ? 'Updating your latest stock and records in the background...'
              : cloudSyncStatus?.isSaving
              ? 'Saving your latest changes...'
              : isDataSyncPaused
              ? 'Sync is inactive due to prolonged idle time to conserve bandwidth. Click or interact anywhere to resume syncing.'
              : `All data is up to date (last checked at ${formattedSyncTime}). Click to refresh now.`
          }
        >
          {!isSupabaseConfigured ? (
            <>
              <span className="status-dot dot-red" />
              <span>Local Mode</span>
            </>
          ) : isOffline ? (
            <>
              <CloudOff size={13} className="sync-icon" />
              <span>Offline {offlineQueue && offlineQueue.length > 0 ? `(${offlineQueue.length})` : ''}</span>
            </>
          ) : isAutoRefreshing ? (
            <>
              <RefreshCw size={13} className="spin sync-icon" />
              <span className="sync-text-full">{isPmg ? 'Syncing Branch...' : 'Syncing Cloud Data...'}</span>
              <span className="sync-text-short">Syncing...</span>
            </>
          ) : cloudSyncStatus?.isSaving ? (
            <>
              <RefreshCw size={13} className="spin sync-icon" />
              <span className="sync-text-full">Saving Changes...</span>
              <span className="sync-text-short">Saving...</span>
            </>
          ) : isDataSyncPaused ? (
            <>
              <PauseCircle size={13} className="sync-icon" />
              <span className="sync-text-full">Sync Inactive</span>
              <span className="sync-text-short">Inactive</span>
            </>
          ) : offlineQueue && offlineQueue.length > 0 ? (
            <>
              <RefreshCw size={13} className="spin sync-icon" />
              <span>{offlineQueue.length} pending</span>
            </>
          ) : justSynced ? (
            <>
              <CheckCircle2 size={13} className="sync-icon" />
              <span className="sync-text-full">Synced Just Now</span>
              <span className="sync-text-short">Synced</span>
            </>
          ) : (
            <>
              <span className="status-dot dot-green" />
              <span className="sync-text-full">{realtimeConnected ? 'Live Realtime Synced' : 'Cloud Synced'}</span>
              <span className="sync-text-short">Synced</span>
            </>
          )}
        </button>

        {/* Mobile Search Icon Button */}
        <button
          type="button"
          className="header-mobile-search-btn"
          onClick={() => setIsCommandPaletteOpen(true)}
          title="Search parts, serials (Cmd+K)"
          aria-label="Search"
        >
          <Search size={16} />
        </button>

        {/* Global Command Palette / Search Trigger */}
        <button
          type="button"
          className="header-search-btn search-input-box"
          onClick={() => setIsCommandPaletteOpen(true)}
          title="Open Command Palette & Global Search (Cmd+K / Ctrl+K)"
          aria-label="Search parts, serials"
        >
          <div className="header-search-left">
            <Search size={15} className="header-search-icon" />
            <span className="header-search-placeholder">Search parts, serials...</span>
          </div>
          <kbd className="header-search-shortcut">⌘K</kbd>
        </button>
      </div>

      {/* Full-width indeterminate background sync/save progress indicator along the header bottom edge */}
      {isSyncActive && (
        <div
          className={`header-sync-progress-track ${isSavingOnly ? 'is-saving' : 'is-syncing'}`}
          aria-hidden="true"
        >
          <div className="header-sync-progress-bar" />
        </div>
      )}

      {/* Prominent Global Live Synchronization Banner (visible across all pages while syncing, saving, or just completed) */}
      {(isSyncActive || justSynced) && (
        <div
          className={`global-sync-banner ${
            justSynced && !isSyncActive
              ? 'banner-complete'
              : isSavingOnly
              ? 'banner-saving'
              : 'banner-syncing'
          }`}
          role="status"
          aria-live="polite"
        >
          <div className="global-sync-banner-left">
            <span className="global-sync-banner-icon">
              {justSynced && !isSyncActive ? (
                <CheckCircle2 size={15} />
              ) : (
                <RefreshCw size={15} className="spin" />
              )}
            </span>
            <div className="global-sync-banner-copy">
              <span className="global-sync-banner-title">
                {justSynced && !isSyncActive
                  ? (isPmg ? `${pmgBranchCode} Data Up to Date` : 'All Data Up to Date')
                  : isSavingOnly
                  ? (isPmg ? `Saving ${pmgBranchCode} Changes...` : 'Saving Your Changes...')
                  : (isPmg ? `Syncing ${pmgBranchCode} Data...` : 'Syncing Latest Data...')}
              </span>
              <span className="global-sync-banner-subtitle">
                {justSynced && !isSyncActive
                  ? (isPmg
                      ? `${pmgBranchCode} inventory, tools & branch records are synced (${formattedSyncTime})`
                      : `Inventory, stock levels & branch records are synced (${formattedSyncTime})`)
                  : isSavingOnly
                  ? (isPmg
                      ? `Updating your latest changes for ${pmgBranchCode}`
                      : 'Updating your changes across Central DC and all connected service branches')
                  : (isPmg
                      ? `Updating ${pmgBranchCode} stock, requests, tools & branch records`
                      : 'Updating Central DC stock, branch inventory & recent changes across the system')}
              </span>
            </div>
          </div>

          <div className="global-sync-banner-right">
            {isSyncActive ? (
              <>
                <div className="global-sync-inline-track" aria-hidden="true">
                  <div className="global-sync-inline-fill" />
                </div>
                <span className="global-sync-elapsed">
                  {syncElapsedSec > 0 ? `${syncElapsedSec.toFixed(1)}s` : 'Live'}
                </span>
              </>
            ) : (
              <span className="global-sync-done-pill">Up to Date</span>
            )}
          </div>
        </div>
      )}
    </header>
  );
}

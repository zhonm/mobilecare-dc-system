import { Component, lazy as reactLazy, Suspense, useEffect } from 'react';
import { AppProvider, useApp } from './context/AppContext';
import Login from './components/Login';
import CreatePassword from './components/CreatePassword';
import FirstLoginLoadingScreen from './components/FirstLoginLoadingScreen';
import Sidebar from './components/Sidebar';
import PmgSidebar from './components/PmgSidebar';
import Header from './components/Header';
import CommandPalette from './components/CommandPalette';
import UnauthorizedAccess from './components/UnauthorizedAccess';
import MobileNoticeModal from './components/MobileNoticeModal';
import { CheckCircle2, AlertCircle, Info, Loader2, RefreshCw } from 'lucide-react';
import { lazyWithRetry, isModuleLoadError, handleChunkLoadError, CHUNK_RELOAD_GUARD_KEY } from './utils/chunkLoadRecovery';
import './App.css';

// Resilient code-splitting: auto-retries transient network drops and synchronizes new deployments
const lazy = (importer) => reactLazy(() => lazyWithRetry(importer));

// Route-based code splitting: Lazy load heavy modules to optimize initial bundle size & load speed
const Dashboard = lazy(() => import('./components/Dashboard'));
const PmgDashboard = lazy(() => import('./components/PmgDashboard'));
const SupervisorDashboard = lazy(() => import('./components/SupervisorDashboard'));
const DataImport = lazy(() => import('./components/DataImport'));
const Forecasting = lazy(() => import('./components/Forecasting'));
const PurchaseOrders = lazy(() => import('./components/PurchaseOrders'));
const ScanInReceiving = lazy(() => import('./components/ScanInReceiving'));
const AllocationMatrix = lazy(() => import('./components/AllocationMatrix'));
const ScanOutPacking = lazy(() => import('./components/ScanOutPacking'));
const Shipments = lazy(() => import('./components/Shipments'));
const SiteTransfersFifoReport = lazy(() => import('./components/SiteTransfersFifoReport'));
const DcStockMonitoring = lazy(() => import('./components/DcStockMonitoring'));
const ForecastingReports = lazy(() => import('./components/ForecastingReports'));
const AuditTrail = lazy(() => import('./components/AuditTrail'));
const SettingsCatalog = lazy(() => import('./components/SettingsCatalog'));
const UserAccessManagement = lazy(() => import('./components/UserAccessManagement'));
const RequestParts = lazy(() => import('./components/RequestParts'));
const Feedback = lazy(() => import('./components/Feedback'));
const DriveDocumentHub = lazy(() => import('./components/DriveDocumentHub'));
const ConsumablesToolsModule = lazy(() => import('./components/ConsumablesToolsModule'));
const CtsMonitor = lazy(() => import('./components/CtsMonitor'));
const SiteToSiteTransfers = lazy(() => import('./components/SiteToSiteTransfers'));
const BranchComplianceMonitor = lazy(() => import('./components/BranchComplianceMonitor'));

function ModuleLoadingFallback() {
  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: '55vh',
      gap: '14px',
      color: '#64748b'
    }}>
      <Loader2 size={36} className="animate-spin" color="#2563eb" />
      <span style={{ fontSize: '13px', fontWeight: 600, letterSpacing: '0.02em' }}>
        Loading module...
      </span>
    </div>
  );
}

function MainApp() {
  const {
    currentUser,
    isInitialSyncing,
    pendingFirstTimeUser,
    activeTab,
    setActiveTab,
    pmgSubTab,
    canAccess,
    toast,
    isCommandPaletteOpen,
    setIsCommandPaletteOpen
  } = useApp();

  // Auto-redirect branch portal roles from the Central DC 'dashboard' tab to their own role dashboard
  useEffect(() => {
    if (!currentUser?.id || isInitialSyncing) return;
    if (activeTab === 'dashboard') {
      if (currentUser.role === 'site_supervisor') {
        setActiveTab('supervisor-dashboard');
      } else if (currentUser.role === 'parts_management') {
        setActiveTab('pmg-dashboard');
      }
    }
  }, [currentUser?.id, currentUser?.role, isInitialSyncing, activeTab, setActiveTab]);

  // Preload core operational route chunks after authentication so tab transitions stay instant.
  // Branch portal roles (PMG / Site Supervisor) immediately preload ScanInReceiving & RequestParts first.
  useEffect(() => {
    if (!currentUser?.id || isInitialSyncing) return;
    let cancelled = false;
    const isBranchRole = currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor';

    if (isBranchRole) {
      const quickTimer = setTimeout(() => {
        if (cancelled) return;
        import('./components/ScanInReceiving').catch(() => {});
        import('./components/RequestParts').catch(() => {});
      }, 250);
      return () => {
        cancelled = true;
        clearTimeout(quickTimer);
      };
    }

    const loaders = [
      () => import('./components/ScanInReceiving').catch(() => {}),
      () => import('./components/ScanOutPacking').catch(() => {}),
      () => import('./components/Shipments').catch(() => {}),
      () => import('./components/RequestParts').catch(() => {}),
      () => import('./components/SiteTransfersFifoReport').catch(() => {}),
      () => import('./components/DcStockMonitoring').catch(() => {})
    ];
    let idx = 0;
    let timerId = null;
    let idleId = null;

    const scheduleNext = (delayMs) => {
      if (cancelled || idx >= loaders.length) return;
      timerId = setTimeout(() => {
        if (cancelled || idx >= loaders.length) return;
        const run = () => {
          if (cancelled || idx >= loaders.length) return;
          loaders[idx++]();
          scheduleNext(900);
        };
        if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
          idleId = window.requestIdleCallback(run, { timeout: 2000 });
        } else {
          run();
        }
      }, delayMs);
    };

    scheduleNext(2000);
    return () => {
      cancelled = true;
      if (timerId) clearTimeout(timerId);
      if (idleId && typeof window !== 'undefined' && 'cancelIdleCallback' in window) {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [currentUser?.id, currentUser?.role, isInitialSyncing]);

  // 1. Auth Guard: Show CreatePassword or Login if not authenticated or password not set
  if (!currentUser || currentUser.hasSetPassword === false || !currentUser.hasSetPassword) {
    if (pendingFirstTimeUser || (currentUser && !currentUser.hasSetPassword)) {
      return <CreatePassword />;
    }
    return <Login />;
  }

  // 2. Initial Sync Guard: Block UI until live Supabase data hydration completes
  if (isInitialSyncing) {
    return <FirstLoginLoadingScreen />;
  }

  // 2. Route Guard: Check permission for active tab
  const renderActiveTab = () => {
    if (!canAccess(activeTab)) {
      return <UnauthorizedAccess />;
    }

    switch (activeTab) {
      case 'dashboard':
        return <Dashboard />;
      case 'pmg-dashboard':
        return <PmgDashboard />;
      case 'supervisor-dashboard':
        return <SupervisorDashboard />;
      case 'import':
        return <DataImport />;
      case 'forecast':
        return <Forecasting />;
      case 'orders':
        return <PurchaseOrders />;
      case 'scan-in':
        return (
          <ScanInReceiving
            initialTab={
              (currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor')
                ? (pmgSubTab === 'station'
                    ? 'station'
                    : pmgSubTab === 'audit'
                      ? 'audit'
                      : pmgSubTab === 'stock_on_hand'
                        ? 'stock'
                        : null)
                : 'station'
            }
          />
        );
      case 'intake-records':
        return <ScanInReceiving initialTab="records" />;
      case 'allocation':
        return <AllocationMatrix />;
      case 'scan-out':
        return <ScanOutPacking />;
      case 'shipments':
        return <Shipments />;
      case 'site-to-site-transfers':
        return <SiteToSiteTransfers />;
      case 'branch-compliance':
        return <BranchComplianceMonitor />;
      case 'request-parts':
        if ((currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') && pmgSubTab === 'stock_on_hand') {
          return <ScanInReceiving initialTab="stock" />;
        }
        return <RequestParts defaultTab={pmgSubTab || 'requests_table'} key="request-parts" />;
      case 'all-stocks':
        if (currentUser?.role !== 'superadmin' && !currentUser?.isSuperAdmin) {
          return <RequestParts defaultTab="all_stocks" initialView="multi_site" key="multi-site" />;
        }
        return <RequestParts defaultTab="all_stocks" initialView="all_stocks" key="all-stocks" />;
      case 'multi-site':
        return <RequestParts defaultTab="all_stocks" initialView="multi_site" key="multi-site" />;
      case 'reports':
      case 'site-transfers-fifo':
        return <SiteTransfersFifoReport />;
      case 'dc-stock-monitoring':
        return <DcStockMonitoring />;
      case 'cts-monitor':
        return <CtsMonitor />;
      case 'forecast-reports':
        return <ForecastingReports />;
      case 'audit':
        return <AuditTrail />;
      case 'settings':
        return <SettingsCatalog />;
      case 'user-access':
        return <UserAccessManagement />;
      case 'feedback':
        return <Feedback />;
      case 'consumables-tools':
        return <ConsumablesToolsModule initialSection="assets" key="ct-assets" />;
      case 'consumables-receiving':
        return <ConsumablesToolsModule initialSection="orders_receiving" key="ct-receiving" />;
      case 'consumables-shipping':
        return <ConsumablesToolsModule initialSection="shipping" key="ct-shipping" />;
      case 'consumables-history':
        return <ConsumablesToolsModule initialSection="history" key="ct-history" />;
      case 'drive-hub':
        return currentUser?.role === 'superadmin' ? <DriveDocumentHub /> : <UnauthorizedAccess />;
      default:
        return <Dashboard />;
    }
  };

  return (
    <div className="app-container">
      <MobileNoticeModal isLoginScreen={false} />
      {(currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? <PmgSidebar /> : <Sidebar />}
      <div className={`main-content ${(currentUser?.role === 'parts_management' || currentUser?.role === 'site_supervisor') ? 'pmg-main-content' : ''}`}>
        <Header />
        <main className="page-body">
          <Suspense fallback={<ModuleLoadingFallback />}>
            {renderActiveTab()}
          </Suspense>
        </main>
      </div>

      {/* Global Command Palette (Cmd+K / Ctrl+K) */}
      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
      />

      {/* Global Toast Notifications */}
      {toast && (
        <div className={`toast-notification toast-${toast.type}`}>
          {toast.type === 'success' ? (
            <CheckCircle2 size={18} />
          ) : toast.type === 'error' ? (
            <AlertCircle size={18} />
          ) : (
            <Info size={18} />
          )}
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}

// Error Boundary to prevent blank white screens and auto-recover from stale chunks / inactive tab errors
class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[React Error Boundary]', error, errorInfo);
    // If a module/chunk import fails (e.g. after prolonged inactivity or new deploy), auto-reload
    if (isModuleLoadError(error)) {
      handleChunkLoadError(error);
    }
  }

  render() {
    if (this.state.hasError) {
      const isChunkError = isModuleLoadError(this.state.error);
      return (
        <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#0f172a', color: '#f8fafc', padding: '24px', fontFamily: 'var(--font-sans)' }}>
          <div style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '12px', padding: '32px', maxWidth: '520px', textAlign: 'center', boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5)' }}>
            <div style={{
              width: '48px',
              height: '48px',
              borderRadius: '50%',
              background: isChunkError ? '#e0f2fe' : '#fee2e2',
              color: isChunkError ? '#0284c7' : '#dc2626',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '16px'
            }}>
              {isChunkError ? <RefreshCw size={24} /> : <AlertCircle size={24} />}
            </div>
            <h2 style={{ fontSize: '20px', fontWeight: 700, color: '#f8fafc', marginBottom: '8px' }}>
              {isChunkError ? 'System Update Available' : 'Something went wrong'}
            </h2>
            <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '20px', lineHeight: 1.5 }}>
              {isChunkError
                ? 'A new system update was published or your connection was interrupted while inactive. Please reload to sync the latest version.'
                : (this.state.error?.message || 'An unexpected rendering error occurred.')}
            </p>
            <div style={{ display: 'flex', gap: '12px', justifyContent: 'center' }}>
              <button
                type="button"
                onClick={() => {
                  this.setState({ hasError: false, error: null });
                  try {
                    sessionStorage.removeItem(CHUNK_RELOAD_GUARD_KEY);
                  } catch {}
                  window.location.reload();
                }}
                style={{ background: '#0284c7', color: '#fff', border: 'none', padding: '10px 18px', borderRadius: '6px', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}
              >
                {isChunkError ? 'Update & Reload Application' : 'Reload Application'}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppProvider>
        <MainApp />
      </AppProvider>
    </ErrorBoundary>
  );
}

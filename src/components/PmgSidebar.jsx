import { useMemo, useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { resolveSite } from '../utils/appContextHelpers';
import { isShipmentActive } from '../utils/shipmentHelpers';
import { isCtsUnit } from '../utils/ctsPermissions';
import mobileCareLogo from '../assets/mdc logo-noBG.png';
import {
  LayoutDashboard,
  Inbox,
  Wrench,
  ClipboardList,
  LogOut,
  ShieldCheck,
  X,
  MessageSquare,
  ChevronRight,
  ChevronDown,
  Building2,
  PackageCheck,
  Package,
  ScanBarcode,
  RefreshCw,
  Users,
  ArrowLeftRight,
  Route
} from 'lucide-react';

export default function PmgSidebar() {
  const {
    activeTab,
    setActiveTab,
    pmgSubTab,
    setPmgSubTab,
    currentUser,
    signOut,
    sites = [],
    shipments = [],
    siteToSiteTransfers = [],
    usersList = [],
    partsRequests = [],
    getStockOnHandForSite,
    inventoryUnits = [],
    isAutoRefreshing,
    isDataSyncPaused,
    isMobileNavOpen,
    setIsMobileNavOpen
  } = useApp();

  // Resolve user site object with universal resolver
  const userSite = useMemo(() => {
    return resolveSite(
      currentUser?.siteId || currentUser?.site_id || currentUser?.siteCode,
      sites,
      currentUser?.siteCode || currentUser?.site_code || currentUser?.siteName
    );
  }, [sites, currentUser?.siteId, currentUser?.site_id, currentUser?.siteCode, currentUser?.site_code, currentUser?.siteName]);

  // Compute live branch stock and requests metrics for sidebar widget
  const branchStock = useMemo(() => {
    if (typeof getStockOnHandForSite === 'function') {
      return getStockOnHandForSite(userSite.id);
    }
    const units = (inventoryUnits || []).filter(u => {
      const uSiteId = u.current_site_id || u.siteId;
      const uSiteCode = u.site_code || u.siteCode;
      return (uSiteId === userSite.id || uSiteCode === userSite.code) && String(u.status || '').toLowerCase() === 'in_stock';
    });
    return { totalInStock: units.length };
  }, [getStockOnHandForSite, userSite, inventoryUnits]);

  // Requests metrics for this branch
  const branchRequests = useMemo(() => {
    return (partsRequests || []).filter(r =>
      r.site_id === userSite.id ||
      r.site_code === userSite.code ||
      r.requested_by === currentUser?.id
    );
  }, [partsRequests, userSite, currentUser?.id]);

  const pendingCount = branchRequests.filter(r => r.status === 'pending').length;

  const isSiteSupervisor = currentUser?.role === 'site_supervisor';

  // Live incoming DC dispatches count for this site (highlighted on Dashboard nav card)
  const incomingDispatchCount = useMemo(() => {
    const targetSiteId = userSite?.id;
    const targetSiteCode = userSite?.code;
    return (shipments || []).filter(sh => {
      if (!sh.items || sh.items.length === 0) return false;
      if (!isShipmentActive(sh)) return false;
      const normStatus = String(sh.status || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
      if (normStatus === 'draft' || normStatus === 'packing') return false;
      const shSite = resolveSite(sh.site_id || sh.site_code || sh.siteId || sh.siteCode, sites);
      return (
        (shSite.id && (shSite.id === targetSiteId || shSite.id === targetSiteCode)) ||
        (shSite.code && targetSiteCode && shSite.code.toUpperCase() === String(targetSiteCode).toUpperCase()) ||
        (sh.site_id && (sh.site_id === targetSiteId || sh.site_id === targetSiteCode)) ||
        (sh.site_code && (sh.site_code === targetSiteCode || sh.site_code === targetSiteId))
      );
    }).length;
  }, [shipments, userSite, sites]);

  // Count of PMG Specialist accounts assigned to this Site Supervisor's branch
  const branchPmgCount = useMemo(() => {
    if (!isSiteSupervisor) return 0;
    const mySiteId = String(userSite?.id || '').trim().toLowerCase();
    const mySiteCode = String(userSite?.code || '').trim().toLowerCase();
    return (usersList || []).filter(u => {
      if (u.role !== 'parts_management') return false;
      const uSiteId = String(u.siteId || u.site_id || '').trim().toLowerCase();
      const uSiteCode = String(u.siteCode || u.site_code || '').trim().toLowerCase();
      return (mySiteId && uSiteId === mySiteId) || (mySiteCode && uSiteCode === mySiteCode);
    }).length;
  }, [isSiteSupervisor, usersList, userSite]);

  const totalCtsCount = useMemo(() => {
    return (inventoryUnits || []).filter(isCtsUnit).length;
  }, [inventoryUnits]);

  const incomingS2sCount = useMemo(() => {
    const myId = String(userSite?.id || '').trim().toLowerCase();
    const myCode = String(userSite?.code || '').trim().toUpperCase();
    return (siteToSiteTransfers || []).filter((t) => {
      const st = String(t?.status || '').toLowerCase();
      if (st === 'received_confirmed' || st === 'cancelled') return false;
      const dId = String(t?.destination_site_id || '').trim().toLowerCase();
      const dCode = String(t?.destination_site_code || '').trim().toUpperCase();
      return (myId && dId === myId) || (myCode && dCode === myCode);
    }).length;
  }, [siteToSiteTransfers, userSite]);

  const isStockReceiveActive =
    activeTab === 'scan-in' || (activeTab === 'request-parts' && pmgSubTab === 'stock_on_hand');

  const [isStockReceiveOpen, setIsStockReceiveOpen] = useState(isStockReceiveActive);

  useEffect(() => {
    setIsStockReceiveOpen(isStockReceiveActive);
  }, [isStockReceiveActive, activeTab, pmgSubTab]);

  const activeStockReceiveKey = useMemo(() => {
    if (!isStockReceiveActive) return '';
    if (pmgSubTab === 'station') return 'station';
    if (pmgSubTab === 'audit') return 'audit';
    if (pmgSubTab === 'stock_on_hand') return 'stock';
    try {
      return localStorage.getItem('mdc_pmg_receive_tab') || 'stock';
    } catch {
      return 'stock';
    }
  }, [isStockReceiveActive, pmgSubTab]);

  // PMG Navigation Items with rich subtitles and enlarged layout
  const pmgNavItems = [
    {
      id: isSiteSupervisor ? 'supervisor-dashboard' : 'pmg-dashboard',
      label: isSiteSupervisor ? 'Supervisor Dashboard' : 'PMG Dashboard',
      description: isSiteSupervisor
        ? 'Branch oversight & incoming DC'
        : 'Daily bench & incoming DC',
      section: 'Branch Operations',
      icon: LayoutDashboard,
      badge: incomingDispatchCount,
      badgeColor: '#f59e0b',
      onClick: () => {
        setActiveTab(isSiteSupervisor ? 'supervisor-dashboard' : 'pmg-dashboard');
      },
      isActive: activeTab === (isSiteSupervisor ? 'supervisor-dashboard' : 'pmg-dashboard')
    },
    {
      id: 'requests',
      label: 'Parts Requests',
      description: 'Requisitions & fulfillment',
      section: 'Branch Operations',
      icon: Inbox,
      badge: pendingCount,
      badgeColor: '#f59e0b',
      onClick: () => {
        setActiveTab('request-parts');
        if (setPmgSubTab) setPmgSubTab('requests_table');
      },
      isActive: activeTab === 'request-parts' && pmgSubTab === 'requests_table'
    },
    {
      id: 'stock-receive',
      label: 'Stock On Hand & Receive',
      description: 'Branch stock & scan-in station',
      section: 'Branch Operations',
      icon: PackageCheck,
      badge: branchStock.totalInStock,
      badgeColor: '#0284c7',
      isDropdown: true,
      isOpen: isStockReceiveOpen,
      onClick: () => {
        setIsStockReceiveOpen(prev => !prev);
      },
      isActive: isStockReceiveActive,
      children: [
        {
          id: 'branch-stock-on-hand',
          label: 'Branch Stock On Hand',
          icon: Package,
          badge: branchStock.totalInStock,
          isActive: isStockReceiveActive && activeStockReceiveKey === 'stock',
          onClick: () => {
            setActiveTab('scan-in');
            if (setPmgSubTab) setPmgSubTab('stock_on_hand');
            try {
              localStorage.setItem('mdc_pmg_receive_tab', 'stock');
            } catch {}
          }
        },
        {
          id: 'branch-receive-station',
          label: 'Receive Scan-In Station',
          icon: ScanBarcode,
          isActive: isStockReceiveActive && activeStockReceiveKey === 'station',
          onClick: () => {
            setActiveTab('scan-in');
            if (setPmgSubTab) setPmgSubTab('station');
            try {
              localStorage.setItem('mdc_pmg_receive_tab', 'station');
            } catch {}
          }
        },
        {
          id: 'branch-scanin-audit',
          label: 'Scan-In Audit Trail',
          icon: ShieldCheck,
          isActive: isStockReceiveActive && activeStockReceiveKey === 'audit',
          onClick: () => {
            setActiveTab('scan-in');
            if (setPmgSubTab) setPmgSubTab('audit');
            try {
              localStorage.setItem('mdc_pmg_receive_tab', 'audit');
            } catch {}
          }
        }
      ]
    },
    {
      id: 'used-parts',
      label: 'Parts Consumption Log',
      description: 'Technician usage history',
      section: 'Branch Operations',
      icon: ClipboardList,
      onClick: () => {
        setActiveTab('request-parts');
        if (setPmgSubTab) setPmgSubTab('usage_history');
      },
      isActive: activeTab === 'request-parts' && pmgSubTab === 'usage_history'
    },
    {
      id: 'site-to-site-transfers',
      label: 'Site-to-Site Transfers',
      description: 'Direct branch transfers & STS#',
      section: 'Branch Operations',
      icon: Route,
      badge: incomingS2sCount,
      badgeColor: '#4338ca',
      onClick: () => {
        setActiveTab('site-to-site-transfers');
      },
      isActive: activeTab === 'site-to-site-transfers'
    },
    {
      id: 'consumables-tools',
      label: 'Consumables & Tools',
      description: 'Supplies, tools & packing lists',
      section: 'Branch Operations',
      icon: Wrench,
      onClick: () => {
        setActiveTab('consumables-tools');
      },
      isActive: activeTab === 'consumables-tools' || activeTab === 'consumables-receiving' || activeTab === 'consumables-shipping' || activeTab === 'consumables-history'
    },
    {
      id: 'multi-site',
      label: 'Multi-Site Dashboard',
      description: 'Branch aging & health analytics',
      section: 'Network Visibility',
      icon: Building2,
      onClick: () => {
        setActiveTab('multi-site');
        if (setPmgSubTab) setPmgSubTab('multi_site');
      },
      isActive: activeTab === 'multi-site'
    },
    {
      id: 'cts-monitor',
      label: 'CTS Stock Monitor',
      description: 'All-site CTS view & branch edit',
      section: 'Network Visibility',
      icon: ArrowLeftRight,
      badge: totalCtsCount,
      badgeColor: '#0f766e',
      onClick: () => {
        setActiveTab('cts-monitor');
      },
      isActive: activeTab === 'cts-monitor'
    },
    ...(isSiteSupervisor
      ? [
          {
            id: 'user-access',
            label: 'Site PMG Team',
            description: `Manage ${userSite.code || 'branch'} PMG accounts`,
            section: 'Site Administration',
            icon: Users,
            badge: branchPmgCount,
            badgeColor: '#6366f1',
            onClick: () => {
              setActiveTab('user-access');
            },
            isActive: activeTab === 'user-access'
          }
        ]
      : []),
    {
      id: 'feedback',
      label: 'Developer Contact',
      description: 'Direct support & feedback',
      section: 'Support & Help',
      icon: MessageSquare,
      onClick: () => {
        setActiveTab('feedback');
      },
      isActive: activeTab === 'feedback'
    }
  ];

  const sections = isSiteSupervisor
    ? ['Branch Operations', 'Network Visibility', 'Site Administration', 'Support & Help']
    : ['Branch Operations', 'Network Visibility', 'Support & Help'];

  return (
    <>
      {isMobileNavOpen && (
        <div
          className="mobile-nav-backdrop"
          onClick={() => setIsMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside className={`sidebar pmg-sidebar floating-sidebar ${isMobileNavOpen ? 'mobile-open' : ''}`}>
        {/* Brand Header */}
        <div className="sidebar-header">
          <div className="sidebar-brand-wrapper">
            <div className="sidebar-logo-card">
              <img
                src={mobileCareLogo}
                alt="Mobile Care"
                className="sidebar-logo-img"
              />
            </div>
            <div className="sidebar-brand-info">
              <div className="sidebar-brand-title-row">
                <h2 className="sidebar-brand-title">DC System</h2>
                <span
                  className="pmg-role-badge"
                  style={isSiteSupervisor ? { background: 'linear-gradient(135deg, #4f46e5 0%, #6366f1 100%)', borderColor: '#818cf8' } : undefined}
                >
                  {isSiteSupervisor ? 'SUPERVISOR PORTAL' : 'PMG PORTAL'}
                </span>
              </div>
              <div className="sidebar-company-row">
                <span className="sidebar-status-dot" title="Live Database Synchronization Active"></span>
                <span className="sidebar-company-name">Mobile Care Services Inc.</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            className="sidebar-mobile-close"
            onClick={() => setIsMobileNavOpen(false)}
            aria-label="Close navigation"
          >
            <X size={18} />
          </button>
        </div>

        {/* Enriched & Enlarged Navigation Items */}
        <div className="sidebar-nav custom-scrollbar" style={{ flex: 1 }}>
          {sections.map(secName => {
            const items = pmgNavItems.filter(item => item.section === secName);
            if (items.length === 0) return null;

            return (
              <div key={secName} className="pmg-nav-section">
                <div className="pmg-nav-section-title">
                  <span>{secName}</span>
                  <span className="pmg-nav-section-line" />
                </div>
                {items.map(item => {
                  const Icon = item.icon;
                  const isActive = item.isActive;
                  return (
                    <div key={item.id}>
                      <div
                        className={`pmg-nav-card ${isActive ? 'active' : ''}`}
                        onClick={() => {
                          if (typeof item.onClick === 'function') item.onClick();
                          if (!item.isDropdown) {
                            setIsStockReceiveOpen(false);
                            setIsMobileNavOpen(false);
                          }
                        }}
                        role="button"
                        tabIndex={0}
                        aria-expanded={item.isDropdown ? Boolean(item.isOpen) : undefined}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (typeof item.onClick === 'function') item.onClick();
                            if (!item.isDropdown) {
                              setIsStockReceiveOpen(false);
                              setIsMobileNavOpen(false);
                            }
                          }
                        }}
                        title={`${item.label} — ${item.description}`}
                      >
                        <div className="pmg-nav-card-left">
                          <div className="pmg-nav-icon-tile">
                            <Icon size={19} />
                          </div>
                          <div className="pmg-nav-text-col">
                            <span className="pmg-nav-card-title">{item.label}</span>
                            <span className="pmg-nav-card-desc">{item.description}</span>
                          </div>
                        </div>
                        <div className="pmg-nav-card-right">
                          {typeof item.badge === 'number' && item.badge > 0 && (
                            <span
                              className="pmg-nav-pill-badge"
                              style={item.badgeColor ? { background: `${item.badgeColor}25`, borderColor: `${item.badgeColor}66`, color: item.badgeColor } : undefined}
                            >
                              {item.badge}
                            </span>
                          )}
                          {item.isDropdown && (
                            item.isOpen ? (
                              <ChevronDown size={15} className="pmg-nav-chevron" />
                            ) : (
                              <ChevronRight size={15} className="pmg-nav-chevron" />
                            )
                          )}
                        </div>
                      </div>

                      {item.isDropdown && item.isOpen && Array.isArray(item.children) && (
                        <div className="pmg-nav-submenu" role="menu">
                          {item.children.map(child => {
                            const ChildIcon = child.icon;
                            return (
                              <button
                                key={child.id}
                                type="button"
                                role="menuitem"
                                className={`pmg-nav-subitem ${child.isActive ? 'active' : ''}`}
                                onClick={() => {
                                  if (typeof child.onClick === 'function') child.onClick();
                                  setIsMobileNavOpen(false);
                                }}
                              >
                                <span className="pmg-nav-subitem-left">
                                  <ChildIcon size={14} />
                                  <span>{child.label}</span>
                                </span>
                                {typeof child.badge === 'number' && child.badge > 0 && (
                                  <span className="pmg-nav-subitem-badge">{child.badge}</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* Branch Station & Operational Telemetry Card */}
        <div className="pmg-station-card">
          <div className="pmg-station-header">
            <div className="pmg-station-badge">
              <Building2 size={12} />
              <span>{userSite.code || 'BRANCH'} STATION</span>
            </div>
            <div
              className="pmg-station-status"
              style={
                isAutoRefreshing
                  ? {
                      color: '#ffffff',
                      background: 'linear-gradient(135deg, #0284c7 0%, #2563eb 100%)',
                      padding: '2px 8px',
                      borderRadius: '999px',
                      fontWeight: 700,
                      fontSize: '10.5px',
                      boxShadow: '0 0 10px rgba(56, 189, 248, 0.35)'
                    }
                  : isDataSyncPaused
                  ? { color: '#94a3b8' }
                  : { color: '#10b981' }
              }
            >
              {isAutoRefreshing ? (
                <RefreshCw size={10} className="spin" />
              ) : isDataSyncPaused ? (
                <span className="status-dot" style={{ background: '#94a3b8' }} />
              ) : (
                <span className="status-dot dot-green" />
              )}
              <span>{isAutoRefreshing ? 'Syncing...' : isDataSyncPaused ? 'Inactive' : 'Connected'}</span>
            </div>
          </div>

          <div className="pmg-station-grid">
            <div className="pmg-station-metric">
              <span className="pmg-station-metric-label">Stock Units</span>
              <span className="pmg-station-metric-val font-mono" style={{ color: '#38bdf8' }}>
                {branchStock.totalInStock}
              </span>
            </div>
            <div className="pmg-station-metric">
              <span className="pmg-station-metric-label">Pending Reqs</span>
              <span className="pmg-station-metric-val font-mono" style={{ color: pendingCount > 0 ? '#f59e0b' : '#94a3b8' }}>
                {pendingCount}
              </span>
            </div>
          </div>

          <div className="pmg-station-footer-row" style={{ justifyContent: 'center' }}>
            <span className="font-mono" style={{ fontSize: '10.5px', color: '#94a3b8' }}>
              {userSite.name || 'MobileCare'}
            </span>
          </div>
        </div>

        {/* User Details Footer at the Bottom to Prevent Accidental Sign-Outs */}
        <div className="sidebar-footer pmg-sidebar-footer">
          <div className="user-profile-card">
            <div className="user-avatar-wrapper">
              <div
                className="user-avatar"
                style={{
                  background: isSiteSupervisor
                    ? 'linear-gradient(135deg, #4f46e5 0%, #6366f1 100%)'
                    : 'linear-gradient(135deg, #0284c7 0%, #0369a1 100%)'
                }}
              >
                <ShieldCheck size={18} color="#ffffff" />
              </div>
              <span className="user-online-ring"></span>
            </div>

            <div className="user-info-text">
              <h4 title={currentUser?.fullName || 'User'}>
                {currentUser?.fullName || 'User'}
              </h4>
              <div className="user-role-position" title={currentUser?.rolePosition || (isSiteSupervisor ? 'Site Supervisor' : 'Parts Management Specialist')}>
                {currentUser?.rolePosition || (isSiteSupervisor ? 'Site Supervisor' : 'Parts Management Specialist')}
              </div>
              <div className="user-tags-row">
                <span
                  className="user-role-badge user-role-pmg"
                  style={isSiteSupervisor ? { background: 'rgba(99, 102, 241, 0.22)', color: '#c7d2fe', borderColor: 'rgba(129, 140, 248, 0.45)' } : undefined}
                >
                  {isSiteSupervisor ? 'SITE SUPERVISOR' : 'PMG SPECIALIST'}
                </span>
                <span className="user-site-code">
                  <span className="user-dot-sep">•</span>
                  <span>{userSite.code}</span>
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={signOut}
            className="sidebar-signout-btn"
            title="Sign Out of PMG Portal"
          >
            <LogOut size={14} />
            <span>Sign Out</span>
          </button>
        </div>
      </aside>
    </>
  );
}
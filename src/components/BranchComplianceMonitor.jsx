import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  Download,
  RefreshCw,
  Search,
  ShieldCheck,
  UserCheck,
  Users
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  VERIFICATION_STATUS,
  computeBranchComplianceScorecard,
  getVerificationBadgeMeta
} from '../utils/manualReconciliationEngine';

export default function BranchComplianceMonitor() {
  const {
    inventoryUnits = [],
    repairUsageRecords = [],
    sites = [],
    usersList = [],
    autoRefreshData,
    isAutoRefreshing
  } = useApp();

  const [activeView, setActiveView] = useState('branches'); // branches | users | log
  const [branchFilter, setBranchFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all'); // all | stock_in | part_used
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  const scorecard = useMemo(
    () =>
      computeBranchComplianceScorecard({
        inventoryUnits,
        repairUsageRecords,
        sites,
        usersList
      }),
    [inventoryUnits, repairUsageRecords, sites, usersList]
  );

  const { branchRows, userRows, verificationEvents } = scorecard;

  const summaryStats = useMemo(() => {
    const compliantBranches = branchRows.filter((b) => b.tier === 'compliant').length;
    const notUpdatingBranches = branchRows.filter((b) => b.tier === 'not_updating').length;
    const totalManualStock = branchRows.reduce((s, b) => s + b.manualStockTotal, 0);
    const verifiedStock = branchRows.reduce((s, b) => s + b.manualStockVerified, 0);
    const mismatchStock = branchRows.reduce((s, b) => s + b.manualStockMismatch, 0);
    const totalManualUsage = branchRows.reduce((s, b) => s + b.manualUsageTotal, 0);
    const verifiedUsage = branchRows.reduce((s, b) => s + b.manualUsageVerified, 0);
    const mismatchUsage = branchRows.reduce((s, b) => s + b.manualUsageMismatch, 0);
    const unrecordedKgb = branchRows.reduce((s, b) => s + b.unrecordedKgbCount, 0);
    const activeUsers = userRows.filter((u) => u.totalManual > 0).length;
    const inactiveUsers = userRows.filter((u) => u.totalManual === 0).length;

    return {
      compliantBranches,
      notUpdatingBranches,
      totalManualStock,
      verifiedStock,
      mismatchStock,
      totalManualUsage,
      verifiedUsage,
      mismatchUsage,
      unrecordedKgb,
      activeUsers,
      inactiveUsers
    };
  }, [branchRows, userRows]);

  const filteredEvents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return verificationEvents.filter((ev) => {
      if (branchFilter !== 'all' && ev.branchKey !== branchFilter) return false;
      if (categoryFilter !== 'all' && ev.category !== categoryFilter) return false;
      if (statusFilter !== 'all' && ev.status !== statusFilter) return false;
      if (q) {
        const hay = [
          ev.siteCode,
          ev.partNumber,
          ev.description,
          ev.serialNumber,
          ev.orderNumber,
          ev.recordedBy,
          ev.diff
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [verificationEvents, branchFilter, categoryFilter, statusFilter, searchQuery]);

  const handleExportCsv = () => {
    const headers = [
      'Category',
      'Branch',
      'Part Number',
      'Description',
      'Serial Number',
      'Order / Ref #',
      'Recorded By',
      'Manual Entry?',
      'Verification Status',
      'Mismatch / Audit Notes',
      'Timestamp'
    ];
    const rows = filteredEvents.map((ev) => [
      ev.categoryLabel,
      ev.siteCode,
      ev.partNumber,
      ev.description,
      ev.serialNumber,
      ev.orderNumber,
      ev.recordedBy,
      ev.isManual ? 'Yes' : 'No',
      ev.status,
      ev.diff || '',
      ev.timestamp || ''
    ]);
    const csv = [headers, ...rows]
      .map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Branch_Recording_Compliance_${new Date().toISOString().substring(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderTierBadge = (tier) => {
    if (tier === 'compliant') {
      return (
        <span style={{ padding: '2px 9px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#dcfce7', color: '#166534', border: '1px solid #86efac' }}>
          Compliant
        </span>
      );
    }
    if (tier === 'needs_attention') {
      return (
        <span style={{ padding: '2px 9px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' }}>
          Needs Attention
        </span>
      );
    }
    return (
      <span style={{ padding: '2px 9px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#fee2e2', color: '#b91c1c', border: '1px solid #fca5a5' }}>
        Not Updating
      </span>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Header Banner */}
      <div
        style={{
          background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 55%, #0f766e 100%)',
          borderRadius: '14px',
          padding: '20px 24px',
          color: '#ffffff',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '14px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{ background: 'rgba(255,255,255,0.14)', padding: '9px', borderRadius: '10px', display: 'flex' }}>
            <ShieldCheck size={22} color="#5eead4" />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 800, color: '#ffffff' }}>
              Branch Recording Compliance &amp; Verification Monitor
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: '12.5px', color: '#cbd5e1' }}>
              Tracks which PMG &amp; Supervisor users manually update stock arrivals and parts used—and automatically verifies entries against daily DC Inventory Value &amp; KGB Used imports.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => autoRefreshData?.({ silent: false })}
            disabled={isAutoRefreshing}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 13px',
              borderRadius: '8px',
              border: '1px solid rgba(255,255,255,0.28)',
              background: 'rgba(255,255,255,0.1)',
              color: '#ffffff',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            <RefreshCw size={13} className={isAutoRefreshing ? 'animate-spin' : ''} /> Sync
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              borderRadius: '8px',
              border: 'none',
              background: '#ffffff',
              color: '#0f172a',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer'
            }}
          >
            <Download size={13} /> Export Audit CSV
          </button>
        </div>
      </div>

      {/* KPI Row */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
        <div className="card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Manual Stock Arrivals</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>{summaryStats.totalManualStock}</div>
          <div style={{ fontSize: '11.5px', color: '#059669', fontWeight: 600 }}>
            {summaryStats.verifiedStock} Verified ✓ · <span style={{ color: '#dc2626' }}>{summaryStats.mismatchStock} Mismatch</span>
          </div>
        </div>
        <div className="card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Manual Parts Used</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>{summaryStats.totalManualUsage}</div>
          <div style={{ fontSize: '11.5px', color: '#059669', fontWeight: 600 }}>
            {summaryStats.verifiedUsage} KGB Verified ✓ · <span style={{ color: '#dc2626' }}>{summaryStats.mismatchUsage} Mismatch</span>
          </div>
        </div>
        <div className="card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#b45309', textTransform: 'uppercase' }}>Unrecorded KGB Usage Gaps</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#b45309', marginTop: '4px' }}>{summaryStats.unrecordedKgb}</div>
          <div style={{ fontSize: '11.5px', color: '#64748b' }}>In KGB Used CSV without branch log</div>
        </div>
        <div className="card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: '#0369a1', textTransform: 'uppercase' }}>Branch Staff Activity</div>
          <div style={{ fontSize: '26px', fontWeight: 800, color: '#0369a1', marginTop: '4px' }}>
            {summaryStats.activeUsers} <span style={{ fontSize: '13px', fontWeight: 600, color: '#64748b' }}>/ {summaryStats.activeUsers + summaryStats.inactiveUsers} active</span>
          </div>
          <div style={{ fontSize: '11.5px', color: summaryStats.inactiveUsers > 0 ? '#dc2626' : '#059669', fontWeight: 600 }}>
            {summaryStats.inactiveUsers} staff with 0 manual logs
          </div>
        </div>
      </div>

      {/* View Switcher Tabs */}
      <div className="card" style={{ padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
        <div style={{ display: 'inline-flex', background: '#f1f5f9', padding: '4px', borderRadius: '9px', gap: '4px' }}>
          {[
            { id: 'branches', label: 'Branch Scorecard', icon: Building2, count: branchRows.length },
            { id: 'users', label: 'User Activity & Accuracy', icon: Users, count: userRows.length },
            { id: 'log', label: 'Verification Audit Log', icon: ClipboardCheck, count: verificationEvents.length }
          ].map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveView(tab.id)}
                style={{
                  border: 'none',
                  padding: '7px 14px',
                  borderRadius: '7px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: activeView === tab.id ? '#0f172a' : 'transparent',
                  color: activeView === tab.id ? '#ffffff' : '#475569'
                }}
              >
                <Icon size={14} /> {tab.label} ({tab.count})
              </button>
            );
          })}
        </div>

        {activeView === 'log' && (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <select className="form-input" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} style={{ width: 'auto', fontSize: '12px', padding: '6px 9px' }}>
              <option value="all">All Categories</option>
              <option value="stock_in">Stock Arrivals (Inventory Value)</option>
              <option value="part_used">Parts Used (KGB Used)</option>
            </select>
            <select className="form-input" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: 'auto', fontSize: '12px', padding: '6px 9px' }}>
              <option value="all">All Verification States</option>
              <option value={VERIFICATION_STATUS.VERIFIED_MATCH}>Verified Match ✓</option>
              <option value={VERIFICATION_STATUS.MISMATCH}>Mismatch ⚠</option>
              <option value={VERIFICATION_STATUS.PENDING}>Pending Verification</option>
              <option value={VERIFICATION_STATUS.NOT_IN_REPORT}>Not in Report</option>
              <option value={VERIFICATION_STATUS.UNRECORDED_BY_BRANCH}>Unrecorded by Branch (KGB Only)</option>
            </select>
            <select className="form-input" value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)} style={{ width: 'auto', fontSize: '12px', padding: '6px 9px' }}>
              <option value="all">All Branches</option>
              {branchRows.map((b) => (
                <option key={b.branchKey} value={b.branchKey}>{b.siteCode}</option>
              ))}
            </select>
            <div style={{ position: 'relative' }}>
              <Search size={13} color="#64748b" style={{ position: 'absolute', left: '9px', top: '50%', transform: 'translateY(-50%)' }} />
              <input
                type="text"
                className="form-input"
                placeholder="Search user, serial, order #..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{ paddingLeft: '28px', fontSize: '12px', width: '210px', paddingTop: '6px', paddingBottom: '6px' }}
              />
            </div>
          </div>
        )}
      </div>

      {/* VIEW 1: BRANCH SCORECARD */}
      {activeView === 'branches' && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '11px', color: '#475569', textTransform: 'uppercase' }}>
                  <th style={{ padding: '12px 14px' }}>Branch</th>
                  <th style={{ padding: '12px 14px' }}>Active Recorders</th>
                  <th style={{ padding: '12px 14px' }}>Manual Stock Arrivals</th>
                  <th style={{ padding: '12px 14px' }}>Manual Parts Used</th>
                  <th style={{ padding: '12px 14px' }}>Unrecorded KGB Gaps</th>
                  <th style={{ padding: '12px 14px' }}>Compliance Rate</th>
                  <th style={{ padding: '12px 14px' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {branchRows.map((b) => (
                  <tr key={b.branchKey} style={{ borderBottom: '1px solid #f1f5f9', fontSize: '12.5px' }}>
                    <td style={{ padding: '12px 14px' }}>
                      <strong style={{ color: '#0f172a' }}>{b.siteCode}</strong>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>{b.siteName}</div>
                    </td>
                    <td style={{ padding: '12px 14px' }}>
                      {b.activeRecorders.length > 0 ? (
                        <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                          {b.activeRecorders.map((name) => (
                            <span key={name} style={{ fontSize: '11px', fontWeight: 600, padding: '2px 7px', borderRadius: '999px', background: '#e0f2fe', color: '#0369a1' }}>
                              {name}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span style={{ fontSize: '11.5px', color: '#dc2626', fontWeight: 600 }}>None recording</span>
                      )}
                    </td>
                    <td style={{ padding: '12px 14px' }}>
                      <strong>{b.manualStockTotal}</strong>
                      <div style={{ fontSize: '10.5px', color: '#64748b' }}>
                        <span style={{ color: '#059669' }}>{b.manualStockVerified} ✓</span> · <span style={{ color: '#dc2626' }}>{b.manualStockMismatch} ⚠</span> · {b.manualStockPending} pending
                      </div>
                    </td>
                    <td style={{ padding: '12px 14px' }}>
                      <strong>{b.manualUsageTotal}</strong>
                      <div style={{ fontSize: '10.5px', color: '#64748b' }}>
                        <span style={{ color: '#059669' }}>{b.manualUsageVerified} ✓</span> · <span style={{ color: '#dc2626' }}>{b.manualUsageMismatch} ⚠</span> · {b.manualUsagePending} pending
                      </div>
                    </td>
                    <td style={{ padding: '12px 14px' }}>
                      <span style={{ fontWeight: 700, color: b.unrecordedKgbCount > 0 ? '#b45309' : '#059669' }}>
                        {b.unrecordedKgbCount}
                      </span>
                    </td>
                    <td style={{ padding: '12px 14px', minWidth: '140px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1, height: '7px', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden' }}>
                          <div
                            style={{
                              width: `${b.complianceScore}%`,
                              height: '100%',
                              background: b.complianceScore >= 80 ? '#16a34a' : b.complianceScore >= 40 ? '#d97706' : '#dc2626'
                            }}
                          />
                        </div>
                        <strong style={{ fontSize: '12px', minWidth: '34px' }}>{b.complianceScore}%</strong>
                      </div>
                      {b.accuracyScore !== null && (
                        <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                          Match accuracy: {b.accuracyScore}%
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '12px 14px' }}>{renderTierBadge(b.tier)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* VIEW 2: USER ACTIVITY & ACCURACY */}
      {activeView === 'users' && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '11px', color: '#475569', textTransform: 'uppercase' }}>
                  <th style={{ padding: '12px 14px' }}>User Name</th>
                  <th style={{ padding: '12px 14px' }}>Branch</th>
                  <th style={{ padding: '12px 14px' }}>Role</th>
                  <th style={{ padding: '12px 14px' }}>Stock Arrivals Logged</th>
                  <th style={{ padding: '12px 14px' }}>Parts Used Logged</th>
                  <th style={{ padding: '12px 14px' }}>Verified ✓ / Mismatch ⚠</th>
                  <th style={{ padding: '12px 14px' }}>Last Activity</th>
                  <th style={{ padding: '12px 14px' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {userRows.map((u) => (
                  <tr key={u.userName} style={{ borderBottom: '1px solid #f1f5f9', fontSize: '12.5px' }}>
                    <td style={{ padding: '12px 14px', fontWeight: 700, color: '#0f172a' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <UserCheck size={14} color={u.totalManual > 0 ? '#059669' : '#94a3b8'} />
                        {u.userName}
                      </div>
                    </td>
                    <td style={{ padding: '12px 14px', fontWeight: 600 }}>{u.branchKey}</td>
                    <td style={{ padding: '12px 14px', color: '#64748b' }}>{u.role}</td>
                    <td style={{ padding: '12px 14px', fontWeight: 700 }}>{u.manualStockCount}</td>
                    <td style={{ padding: '12px 14px', fontWeight: 700 }}>{u.manualUsageCount}</td>
                    <td style={{ padding: '12px 14px' }}>
                      <span style={{ color: '#059669', fontWeight: 700 }}>{u.verified} ✓</span>
                      {' / '}
                      <span style={{ color: u.mismatches > 0 ? '#dc2626' : '#64748b', fontWeight: 700 }}>{u.mismatches} ⚠</span>
                      {u.accuracyRate !== null && <span style={{ fontSize: '11px', color: '#64748b' }}> ({u.accuracyRate}%)</span>}
                    </td>
                    <td style={{ padding: '12px 14px', fontSize: '11.5px', color: '#64748b' }}>
                      {u.lastActivityAt ? String(u.lastActivityAt).substring(0, 10) : 'No entries yet'}
                    </td>
                    <td style={{ padding: '12px 14px' }}>
                      {u.status === 'Active & Accurate' ? (
                        <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#dcfce7', color: '#166534' }}>Active &amp; Accurate</span>
                      ) : u.status === 'Active (Has Mismatches)' ? (
                        <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#fef3c7', color: '#92400e' }}>Active (Has Mismatches)</span>
                      ) : (
                        <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: '#fee2e2', color: '#b91c1c' }}>Not Updating</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* VIEW 3: DETAILED VERIFICATION AUDIT LOG */}
      {activeView === 'log' && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '11px', color: '#475569', textTransform: 'uppercase' }}>
                  <th style={{ padding: '11px 14px' }}>Category</th>
                  <th style={{ padding: '11px 14px' }}>Branch</th>
                  <th style={{ padding: '11px 14px' }}>Part &amp; Serial</th>
                  <th style={{ padding: '11px 14px' }}>Order / Ref #</th>
                  <th style={{ padding: '11px 14px' }}>Attribution &amp; Verification</th>
                  <th style={{ padding: '11px 14px' }}>Reconciliation Notes</th>
                </tr>
              </thead>
              <tbody>
                {filteredEvents.slice(0, 150).map((ev) => {
                  const badge = getVerificationBadgeMeta(ev.status, ev.isManual ? ev.recordedBy : '');
                  return (
                    <tr key={ev.id} style={{ borderBottom: '1px solid #f1f5f9', fontSize: '12px' }}>
                      <td style={{ padding: '10px 14px', fontWeight: 600 }}>{ev.categoryLabel}</td>
                      <td style={{ padding: '10px 14px', fontWeight: 700 }}>{ev.siteCode}</td>
                      <td style={{ padding: '10px 14px' }}>
                        <div style={{ fontWeight: 700, fontFamily: 'monospace' }}>{ev.partNumber}</div>
                        <div style={{ fontSize: '11px', fontFamily: 'monospace', color: '#0369a1' }}>{ev.serialNumber}</div>
                      </td>
                      <td style={{ padding: '10px 14px', fontFamily: 'monospace', fontSize: '11.5px' }}>{ev.orderNumber}</td>
                      <td style={{ padding: '10px 14px' }}>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700,
                            background: badge.bg,
                            color: badge.color,
                            border: `1px solid ${badge.border}`
                          }}
                        >
                          {ev.status === VERIFICATION_STATUS.VERIFIED_MATCH && <CheckCircle2 size={11} />}
                          {ev.status === VERIFICATION_STATUS.MISMATCH && <AlertTriangle size={11} />}
                          {badge.label}
                        </span>
                      </td>
                      <td style={{ padding: '10px 14px', fontSize: '11.5px', color: ev.status === VERIFICATION_STATUS.MISMATCH ? '#b91c1c' : '#64748b' }}>
                        {ev.diff || (ev.status === VERIFICATION_STATUS.VERIFIED_MATCH ? 'Exact match confirmed against daily report' : 'Awaiting next daily DC import')}
                      </td>
                    </tr>
                  );
                })}
                {filteredEvents.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ padding: '32px', textAlign: 'center', color: '#64748b' }}>
                      No verification records match the selected filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

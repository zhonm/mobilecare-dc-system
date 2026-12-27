import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INACTIVITY_TIMEOUT_MS,
  INACTIVITY_STORAGE_KEY,
  INACTIVITY_PAUSED_STORAGE_KEY,
  ACTIVE_INTERACTION_EVENTS,
  RESUME_INTERACTION_EVENTS
} from '../hooks/useInactivitySyncGuard.js';
import {
  extractEntryModuleSrc,
  checkIfPageRefreshRequired
} from '../utils/chunkLoadRecovery.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('====================================================');
console.log('TEST SUITE: 1-Hour User Inactivity Guard & Seamless Auto-Resume');
console.log('====================================================\n');

// ----------------------------------------------------
// 1. Inactivity Configuration & Constants
// ----------------------------------------------------
console.log('--- 1. Inactivity Guard Constants ---');
assert.strictEqual(INACTIVITY_TIMEOUT_MS, 60 * 60 * 1000, 'Inactivity timeout must be exactly 1 hour (3,600,000 ms)');
assert.strictEqual(INACTIVITY_STORAGE_KEY, 'mdc_last_user_activity_time', 'Storage key for last activity timestamp matches');
assert.strictEqual(INACTIVITY_PAUSED_STORAGE_KEY, 'mdc_is_sync_paused_inactivity', 'Storage key for paused flag matches');
assert.ok(ACTIVE_INTERACTION_EVENTS.includes('mousemove'), 'Active interaction tracking includes mousemove');
assert.ok(RESUME_INTERACTION_EVENTS.includes('click') && RESUME_INTERACTION_EVENTS.includes('keydown'), 'Deliberate user interactions resume sync');
assert.ok(!RESUME_INTERACTION_EVENTS.includes('mousemove'), 'Passive mouse jitter alone does not falsely wake an idle PC');
console.log('  ✓ PASS: Inactivity threshold and interaction event lists are properly configured');

// ----------------------------------------------------
// 2. Codebase Static Verification: useCloudSync Inactivity Blocking
// ----------------------------------------------------
console.log('\n--- 2. useCloudSync Inactivity Blocking Verification ---');
const cloudSyncCode = fs.readFileSync(path.join(__dirname, '../context/useCloudSync.js'), 'utf-8');

assert.ok(cloudSyncCode.includes('isDataSyncPaused = false'), 'useCloudSync must accept isDataSyncPaused');
assert.ok(
  cloudSyncCode.includes('if (isDataSyncPaused && !isManual && !isResume)') &&
  cloudSyncCode.includes("reason: 'inactivity_pause'"),
  'autoRefreshData must abort automatic background refreshes when isDataSyncPaused is true while allowing manual and resume syncs'
);
assert.ok(
  cloudSyncCode.includes('if (isDataSyncPaused)') &&
  cloudSyncCode.includes('setRealtimeConnected(false);'),
  'Realtime subscription effect must disconnect and abort when isDataSyncPaused is true'
);
assert.ok(
  cloudSyncCode.includes('if (!currentUser?.id || isDataSyncPaused) return;') &&
  cloudSyncCode.includes('if (isDataSyncPaused) return;'),
  'Heartbeat interval must not execute when isDataSyncPaused is true'
);
assert.ok(
  !cloudSyncCode.includes('const hasQueuedItems = processOfflineSyncQueue();'),
  'Heartbeat must NOT use un-awaited processOfflineSyncQueue() which returned a truthy Promise'
);
assert.ok(
  cloudSyncCode.includes('hasQueuedItems = Array.isArray(queue) && queue.length > 0;'),
  'Heartbeat correctly inspects queued items synchronously'
);
console.log('  ✓ PASS: Background sync, Realtime channels, and heartbeat halt when inactive and allow seamless resume');

// ----------------------------------------------------
// 3. No Blocking Pop-Up Modal & Sync Status Indicator Verification
// ----------------------------------------------------
console.log('\n--- 3. Popup Removal & Inactive Sync Status UI Verification ---');
const modalPath = path.join(__dirname, '../components/InactivityRefreshModal.jsx');
assert.strictEqual(fs.existsSync(modalPath), false, 'InactivityRefreshModal.jsx must be removed');

const appContextCode = fs.readFileSync(path.join(__dirname, '../context/AppContext.jsx'), 'utf-8');
assert.ok(appContextCode.includes('useInactivitySyncGuard'), 'AppContext imports useInactivitySyncGuard');
assert.ok(!appContextCode.includes('InactivityRefreshModal'), 'AppContext must NOT import or render InactivityRefreshModal');
assert.ok(appContextCode.includes('isDataSyncPaused: inactivityGuard.isDataSyncPaused'), 'isDataSyncPaused is passed to cloudSync and exposed in context');
assert.ok(appContextCode.includes('isResume: true'), 'AppContext onResumeSync triggers seamless background resume');

const headerCode = fs.readFileSync(path.join(__dirname, '../components/Header.jsx'), 'utf-8');
assert.ok(headerCode.includes('isDataSyncPaused'), 'Header reads isDataSyncPaused from AppContext');
assert.ok(headerCode.includes("'sync-inactive'"), 'Header applies sync-inactive class when paused');
assert.ok(headerCode.includes('Sync Inactive'), 'Header displays Sync Inactive status when paused');

const pmgSidebarCode = fs.readFileSync(path.join(__dirname, '../components/PmgSidebar.jsx'), 'utf-8');
assert.ok(pmgSidebarCode.includes('isDataSyncPaused'), 'PmgSidebar reads isDataSyncPaused');
assert.ok(pmgSidebarCode.includes("'Inactive'"), 'PmgSidebar displays Inactive status when paused');

const settingsCode = fs.readFileSync(path.join(__dirname, '../components/SettingsCatalog.jsx'), 'utf-8');
assert.ok(settingsCode.includes('isDataSyncPaused'), 'SettingsCatalog reads isDataSyncPaused');
assert.ok(settingsCode.includes('Sync Inactive (Paused While Idle)'), 'SettingsCatalog shows Sync Inactive status when paused');
console.log('  ✓ PASS: Blocking popup modal removed and UI sync badges show Inactive status');

// ----------------------------------------------------
// 4. Auto-Resume on Interaction & Conditional Page Refresh
// ----------------------------------------------------
console.log('\n--- 4. Auto-Resume on Interaction & Conditional Refresh Check ---');
const guardCode = fs.readFileSync(path.join(__dirname, '../hooks/useInactivitySyncGuard.js'), 'utf-8');

assert.ok(
  guardCode.includes('const [isDataSyncPaused, setIsDataSyncPaused] = useState(false);'),
  'isDataSyncPaused must initialize to false on mount'
);
assert.ok(
  guardCode.includes('localStorage.removeItem(INACTIVITY_PAUSED_STORAGE_KEY);'),
  'useInactivitySyncGuard must clear INACTIVITY_PAUSED_STORAGE_KEY on mount'
);
assert.ok(
  guardCode.includes('RESUME_INTERACTION_EVENTS.includes(event?.type)') &&
  guardCode.includes('resumeDataSync();'),
  'useInactivitySyncGuard automatically resumes syncing on user click/interaction'
);
assert.ok(
  guardCode.includes('checkIfPageRefreshRequired()') &&
  guardCode.includes('handleChunkLoadError'),
  'resumeDataSync checks if a full page refresh is required before deciding whether to reload or sync in-place'
);

// Unit test extractEntryModuleSrc
const sampleHtmlV1 = '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-AAA111.js"></script></head></html>';
const sampleHtmlV2 = '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-BBB222.js"></script></head></html>';
assert.strictEqual(extractEntryModuleSrc(sampleHtmlV1), '/assets/index-AAA111.js', 'Extracts hashed entry module src');
assert.strictEqual(extractEntryModuleSrc(sampleHtmlV2), '/assets/index-BBB222.js', 'Extracts updated hashed entry module src');
assert.strictEqual(extractEntryModuleSrc('<script type="module" src="/src/main.jsx"></script>'), null, 'Ignores Vite dev script path');

// Unit test checkIfPageRefreshRequired with mocked browser environment
const originalWindow = global.window;
const originalDocument = global.document;
const originalFetch = global.fetch;

try {
  global.window = { location: { origin: 'https://mobilecare-dc-system.vercel.app' } };
  global.document = {
    querySelector: () => ({ getAttribute: () => '/assets/index-AAA111.js' })
  };

  // Case A: Same deployment -> NO refresh required
  global.fetch = async () => ({ ok: true, text: async () => sampleHtmlV1 });
  const sameVersionRes = await checkIfPageRefreshRequired();
  assert.strictEqual(sameVersionRes.required, false, 'Must NOT require page refresh when deployment bundle matches');

  // Case B: New deployment -> Refresh IS required
  global.fetch = async () => ({ ok: true, text: async () => sampleHtmlV2 });
  const newVersionRes = await checkIfPageRefreshRequired();
  assert.strictEqual(newVersionRes.required, true, 'Must require page refresh when a new deployment bundle is detected');
  assert.strictEqual(newVersionRes.reason, 'new_deployment', 'Reason identifies new deployment');

  // Case C: Network error / offline -> NO forced refresh
  global.fetch = async () => { throw new Error('Network offline'); };
  const offlineRes = await checkIfPageRefreshRequired();
  assert.strictEqual(offlineRes.required, false, 'Must NOT force page refresh when offline or fetch fails');

  // Case D: Dev server (no /assets/ script) -> NO forced refresh
  global.document = { querySelector: () => null };
  const devRes = await checkIfPageRefreshRequired();
  assert.strictEqual(devRes.required, false, 'Must NOT require refresh in dev mode');
} finally {
  global.window = originalWindow;
  global.document = originalDocument;
  global.fetch = originalFetch;
}
console.log('  ✓ PASS: Auto-resume checks for new deployments and only refreshes the page when genuinely required');

console.log('\n====================================================');
console.log('ALL INACTIVITY GUARD & SEAMLESS AUTO-RESUME TESTS PASSED');
console.log('====================================================\n');

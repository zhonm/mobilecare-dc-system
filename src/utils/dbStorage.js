/**
 * MDC System 2 - High-Capacity IndexedDB Persistent Storage Engine
 * Provides robust, non-volatile database storage that survives page refreshes and browser restarts.
 */

const DB_NAME = 'MDC_SYSTEM_DB';
const DB_VERSION = 1;
const STORE_APP_STATE = 'app_state';
const STORE_SAVED_RECORDS = 'saved_records';

const IDB_PRIMARY_KEYS = new Set([
  'mdc_fixably_snapshot',
  'mdc_masterlist_data',
  'mdc_repair_usage',
  'mdc_master_used_parts_registry',
  'master_used_parts_registry',
  'mdc_inventory',
  'mdc_raw_db_inventory_units',
  'mdc_live_dc_inventory_units',
  'mdc_branch_inventory_units',
  'mdc_system_audit_logs',
  'mdc_upload_audit_logs',
  'mdc_stock_transfer_reports',
  'mdc_kgb_masterlist_cache',
  'mdc_cloud_kgb_masterlist',
  'mdc_kgb_upload_history',
  'inventory_sync_batches',
  'mdc_parts',
  'mdc_dc_intake_records',
  'mdc_shipments',
  'mdc_dc_monitoring_datasets_v1',
  'mdc_dc_monitoring_ledger_v1',
  'mdc_saved_records_intakes_cache',
  'mdc_uploaded_slot_site_stock',
  'mdc_uploaded_slot_kgb_used',
  'mdc_uploaded_slot_stock_transfer'
]);

const IDB_PRIMARY_PREFIXES = [
  'mdc_uploaded_slot_',
  'mdc_dc_monitoring_',
  'mdc_saved_records_'
];

function isIdbPrimaryKey(key) {
  if (!key) return false;
  if (IDB_PRIMARY_KEYS.has(key)) return true;
  for (let i = 0; i < IDB_PRIMARY_PREFIXES.length; i++) {
    if (String(key).startsWith(IDB_PRIMARY_PREFIXES[i])) return true;
  }
  return false;
}

class DbStorage {
  constructor() {
    this.db = null;
    this.initPromise = null;
  }

  async getDb() {
    if (this.db) return this.db;
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise((resolve) => {
      if (typeof window === 'undefined' || !window.indexedDB) {
        resolve(null);
        return;
      }

      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_APP_STATE)) {
          db.createObjectStore(STORE_APP_STATE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_SAVED_RECORDS)) {
          db.createObjectStore(STORE_SAVED_RECORDS, { keyPath: 'id' });
        }
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        resolve(this.db);
      };

      request.onerror = (event) => {
        console.warn('[IndexedDB] Failed to open database, falling back to LocalStorage:', event.target.error);
        resolve(null);
      };
    });

    return this.initPromise;
  }

  // --- APP STATE KEY-VALUE OPERATIONS ---

  async getItem(key, fallbackValue = null) {
    try {
      const db = await this.getDb();
      if (db) {
        const tx = db.transaction(STORE_APP_STATE, 'readonly');
        const store = tx.objectStore(STORE_APP_STATE);
        const req = store.get(key);
        const result = await new Promise((resolve) => {
          req.onsuccess = () => resolve(req.result ? req.result.value : null);
          req.onerror = () => resolve(null);
        });
        if (result !== null && result !== undefined) return result;
      }
    } catch (err) {
      console.warn(`[IndexedDB] Read error for ${key}:`, err);
    }

    // Fallback to localStorage
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem(key);
        if (raw !== null && raw !== undefined) {
          return JSON.parse(raw);
        }
      }
    } catch (err) {
      console.debug('LocalStorage read fallback note:', err);
    }

    return fallbackValue;
  }

  async setItem(key, value, options = {}) {
    const db = await this.getDb();
    const skipLocal = Boolean(options?.skipLocalStorage) || (Boolean(db) && isIdbPrimaryKey(key));

    // 1. Sync to localStorage only when needed (skip for large IDB-primary keys when IndexedDB is active)
    if (!skipLocal) {
      if (typeof window !== 'undefined' && window.localStorage) {
        let serialized = null;
        try {
          serialized = JSON.stringify(value);
          window.localStorage.setItem(key, serialized);
        } catch (err) {
          try {
            window.localStorage.removeItem(key);
            if (serialized !== null) {
              window.localStorage.setItem(key, serialized);
            }
          } catch (retryErr) {
            if (db) {
              try { window.localStorage.removeItem(key); } catch {}
            }
            console.debug('LocalStorage quota note:', retryErr || err);
          }
        }
      }
    }

    // 2. Persist to IndexedDB
    try {
      if (db) {
        const tx = db.transaction(STORE_APP_STATE, 'readwrite');
        const store = tx.objectStore(STORE_APP_STATE);
        store.put({ key, value, updated_at: new Date().toISOString() });
        await new Promise((resolve) => {
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        });
      }
    } catch (err) {
      console.warn(`[IndexedDB] Write error for ${key}:`, err);
    }
  }

  async removeItem(key) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch (err) {
      console.debug('LocalStorage remove note:', err);
    }

    try {
      const db = await this.getDb();
      if (db) {
        const tx = db.transaction(STORE_APP_STATE, 'readwrite');
        const store = tx.objectStore(STORE_APP_STATE);
        store.delete(key);
      }
    } catch (err) {
      console.warn(`[IndexedDB] Delete error for ${key}:`, err);
    }
  }

  async clearOperationalCache(preserveKeys = [
    'mdc_current_user',
    'mdc_session_sig',
    'mdc_users',
    'mdc_fixably_snapshot',
    'inventory_sync_batches',
    'mdc_saved_records',
    'mdc_supervisor_settings',
    'mdc_auto_logout_settings',
    'mdc_uploaded_slot_site_stock',
    'mdc_uploaded_slot_kgb_used',
    'mdc_uploaded_slot_stock_transfer',
    'mdc_scan_in_audit_ledger_v1'
  ]) {
    try {
      const db = await this.getDb();
      if (db) {
        const tx = db.transaction(STORE_APP_STATE, 'readwrite');
        const store = tx.objectStore(STORE_APP_STATE);
        const req = store.openCursor();
        req.onsuccess = (event) => {
          const cursor = event.target.result;
          if (cursor) {
            const k = cursor.key;
            if (!preserveKeys.includes(k) && !String(k).startsWith('sb-') && !String(k).startsWith('mdc_uploaded_slot_') && !String(k).startsWith('mdc_scan_in_audit_')) {
              cursor.delete();
            }
            cursor.continue();
          }
        };
        await new Promise((resolve) => {
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        });
      }
    } catch (err) {
      console.warn('[IndexedDB] Clear operational cache error:', err);
    }
  }

  // --- SAVED PERIOD RECORDS (PERMANENT ARCHIVE) ---

  async getAllSavedRecords() {
    try {
      const db = await this.getDb();
      if (db) {
        const tx = db.transaction(STORE_SAVED_RECORDS, 'readonly');
        const store = tx.objectStore(STORE_SAVED_RECORDS);
        const req = store.getAll();
        const records = await new Promise((resolve) => {
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => resolve([]);
        });
        if (records && records.length > 0) {
          return records.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        }
      }
    } catch (err) {
      console.warn('[IndexedDB] Failed to get saved records:', err);
    }

    // Fallback to localStorage
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem('mdc_saved_records');
        if (raw) return JSON.parse(raw);
      }
    } catch (err) {
      console.debug('LocalStorage saved records read note:', err);
    }

    return [];
  }

  async putSavedRecord(record) {
    if (!record || !record.id) return;

    let idbSaved = false;
    try {
      const db = await this.getDb();
      if (db) {
        const tx = db.transaction(STORE_SAVED_RECORDS, 'readwrite');
        const store = tx.objectStore(STORE_SAVED_RECORDS);
        store.put(record);
        idbSaved = true;
      }
    } catch (err) {
      console.warn('[IndexedDB] Failed to save record:', err);
    }

    // Skip heavy synchronous localStorage serialization for large Fixably snapshots when IndexedDB is active
    if (idbSaved && (record.id === 'master_fixably_inventory_snapshot' || record.record_type === 'fixably_snapshot')) {
      return;
    }

    // Also update localStorage
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const existing = JSON.parse(window.localStorage.getItem('mdc_saved_records') || '[]');
        const updated = [record, ...existing.filter(r => r.id !== record.id)].slice(0, 50);
        window.localStorage.setItem('mdc_saved_records', JSON.stringify(updated));
      }
    } catch (err) {
      console.debug('LocalStorage put saved record note:', err);
    }
  }

  async deleteSavedRecord(recordId) {
    if (!recordId) return;

    try {
      const db = await this.getDb();
      if (db) {
        const tx = db.transaction(STORE_SAVED_RECORDS, 'readwrite');
        const store = tx.objectStore(STORE_SAVED_RECORDS);
        store.delete(recordId);
      }
    } catch (err) {
      console.warn('[IndexedDB] Failed to delete saved record:', err);
    }

    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const existing = JSON.parse(window.localStorage.getItem('mdc_saved_records') || '[]');
        const updated = existing.filter(r => r.id !== recordId);
        window.localStorage.setItem('mdc_saved_records', JSON.stringify(updated));
      }
    } catch (err) {
      console.debug('LocalStorage delete saved record note:', err);
    }
  }
}

export const dbStorage = new DbStorage();
export default dbStorage;

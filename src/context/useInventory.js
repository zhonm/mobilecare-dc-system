import { useState, useEffect, useRef, useCallback, startTransition } from 'react';
import { supabase } from '../supabase/client';
import dbStorage from '../utils/dbStorage';
import { barcodeAudio } from '../utils/barcodeAudio';
import { resolvePartInfo, normalizeInventoryUnits, validateAppleSerialNumber } from '../utils/partResolver';
import {
  reconcileUnitsWithPackedDrafts,
  isExplicitlyCleared,
  canUserDeleteRecord,
  formatDcIntakeRecordForDb,
  isUUID,
  toValidUUID,
  getBasePoNumber,
  normalizeDateToIso,
  consolidatePurchaseOrdersList,
  consolidateDcIntakeRecordsList,
  saveInventoryToLocalStorage,
  readInventoryFromLocalStorage,
  isProtectedCtsUnit
} from '../utils/appContextHelpers';
import { getPartCategory, resolvePartCategoryUUID } from '../utils/categoryFilter';
import { queuedSavedRecordsUpsert, flushSavedRecordsQueue } from '../utils/savedRecordsQueue';
import { cleanSerialNumberInput } from '../utils/serialTracker';
import { resolveSiteFromSheetOrCode } from '../utils/siteResolver';
import { formatSiteOwner, normalizeSiteCode, recordPartTransfer, recordBatchTransfers, sanitizeMovementHistory, buildCtsTransferNotes } from '../services/transferHistoryService';
import { buildScanInAuditRecord, appendScanInAuditRecords, isDcAuditSite } from '../services/scanInAuditService';
import { parseKgbUsedFile, matchAndReconcileKgbConsumption, MASTER_USED_PARTS_REGISTRY_DOC_ID } from '../utils/kgbConsumptionEngine';
import { isCtsUnit, getCtsAccessPolicy } from '../utils/ctsPermissions';
import {
  VERIFICATION_STATUS,
  reconcileManualStockAgainstInventoryValue
} from '../utils/manualReconciliationEngine';

export { getBasePoNumber, consolidatePurchaseOrdersList, consolidateDcIntakeRecordsList };

// Bounded timeout helper so stalled cloud HTTP requests never freeze the UI or keep "Saving..." stuck
function runWithTimeout(promise, ms = 12000, label = 'cloud operation') {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[useInventory] ${label} timed out after ${ms}ms; continuing safely.`);
        resolve({ timedOut: true, data: null, error: { message: `Timeout after ${ms}ms` } });
      }, ms);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}


// Builds the canonical CTS Site-to-DC Packing List number (e.g. "CTS-ASPNES-122226")
function buildCtsManifestRef(originSite, isoTimestamp) {
  const rawOrigin = String(originSite || '').trim();
  const leadCode = rawOrigin ? rawOrigin.split(/\s*[—–|]\s*/)[0].trim() : '';
  const cleanCode = leadCode.replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'SITE';
  const d = isoTimestamp ? new Date(isoTimestamp) : new Date();
  const valid = !Number.isNaN(d.getTime()) ? d : new Date();
  const mm = String(valid.getMonth() + 1).padStart(2, '0');
  const dd = String(valid.getDate()).padStart(2, '0');
  const yy = String(valid.getFullYear()).slice(-2);
  return `CTS-${cleanCode}-${mm}${dd}${yy}`;
}

export function useInventory({
  parts = [],
  setParts,
  sites: propSites = [],
  _sites = [],
  currentUser,
  showToast,
  broadcastCloudEvent,
  dcIntakeRecords = [],
  setDcIntakeRecords,
  getShipments,
  setShipments,
  setCloudSyncStatus,
  logDeletionAudit,
  logAuditEvent
}) {
  const sites = propSites && propSites.length > 0 ? propSites : _sites;
  const [inventoryUnits, setInventoryUnits] = useState(() => {
    try {
      if (isExplicitlyCleared()) return [];

      // Load deleted serials FIRST to filter them out immediately (prevents ghost flash on refresh)
      let deletedSerialsSet = new Set();
      try {
        const deletedSerials = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
        deletedSerialsSet = new Set(deletedSerials.map(s => String(s).trim().toUpperCase()));
      } catch (e) {}

      const parsed = readInventoryFromLocalStorage();
      let baseUnits = [];
      if (Array.isArray(parsed) && parsed.length > 0) {
        baseUnits = parsed;
      }

      // Filter out deleted serials and pre-September legacy DC stock units (always preserving CTS / On Hold units of any site-received age)
      const filtered = baseUnits.filter(u => {
        const s = String(u.serial_number || '').trim().toUpperCase();
        if (s && deletedSerialsSet.has(s)) return false;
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
      });

      return reconcileUnitsWithPackedDrafts(filtered);
    } catch {
      return [];
    }
  });

  const [isInventoryLoaded, setIsInventoryLoaded] = useState(() => {
    try {
      if (isExplicitlyCleared()) return true;
      return inventoryUnits.length > 0;
    } catch (e) {}
    return false;
  });

  // Rapid recovery from IndexedDB (dbStorage) on app startup
  // Guarantees immediate access to complete thousands of inventory units even when localStorage was limited or wiped
  useEffect(() => {
    let isMounted = true;
    dbStorage.getItem('mdc_inventory').then(cachedUnits => {
      if (!isMounted) return;
      if (!Array.isArray(cachedUnits) || cachedUnits.length === 0) {
        setIsInventoryLoaded(true);
        return;
      }
      if (isExplicitlyCleared()) {
        setIsInventoryLoaded(true);
        return;
      }

      let deletedSerialsSet = new Set();
      try {
        const deletedSerials = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
        deletedSerialsSet = new Set(deletedSerials.map(s => String(s).trim().toUpperCase()));
      } catch (e) {}

      const filtered = cachedUnits.filter(u => {
        const s = String(u.serial_number || '').trim().toUpperCase();
        if (s && deletedSerialsSet.has(s)) return false;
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
      });

      const reconciled = reconcileUnitsWithPackedDrafts(filtered);

      setInventoryUnits(prev => {
        if (!prev || prev.length === 0) return reconciled;
        if (!reconciled || reconciled.length === 0) return prev;

        const map = new Map();
        reconciled.forEach(u => {
          const s = String(u.serial_number || '').trim().toUpperCase();
          if (s) map.set(s, u);
          else map.set(u.id || Math.random(), u);
        });

        prev.forEach(u => {
          const s = String(u.serial_number || '').trim().toUpperCase();
          if (!s) return;
          const ex = map.get(s);
          if (!ex) {
            map.set(s, u);
          } else {
            const uIsProtectedCts = isProtectedCtsUnit(u);
            const exIsProtectedCts = isProtectedCtsUnit(ex);
            if (uIsProtectedCts && !exIsProtectedCts) {
              map.set(s, u);
              return;
            }
            if (exIsProtectedCts && !uIsProtectedCts) {
              map.set(s, ex);
              return;
            }
            const uTime = Math.max(
              u.updated_at ? new Date(u.updated_at).getTime() : 0,
              u.received_confirmed_at ? new Date(u.received_confirmed_at).getTime() : 0,
              u.received_at ? new Date(u.received_at).getTime() : 0
            );
            const exTime = Math.max(
              ex.updated_at ? new Date(ex.updated_at).getTime() : 0,
              ex.received_confirmed_at ? new Date(ex.received_confirmed_at).getTime() : 0,
              ex.received_at ? new Date(ex.received_at).getTime() : 0
            );
            const base = uTime >= exTime ? u : ex;
            const other = base === u ? ex : u;
            const resolvedBase = (
              uIsProtectedCts &&
              exIsProtectedCts &&
              String(base.status || '').toLowerCase() === 'on_hold' &&
              String(other.status || '').toLowerCase() !== 'on_hold'
            ) ? other : base;
            const isResolvedProtectedCts = isProtectedCtsUnit(resolvedBase);
            const isUsed = !isResolvedProtectedCts && (
              resolvedBase.status === 'used' ||
              (Boolean(resolvedBase.used_at) && resolvedBase.status !== 'in_stock')
            );
            map.set(s, {
              ...ex,
              ...u,
              ...resolvedBase,
              status: isUsed ? 'used' : (resolvedBase.status || ex.status || u.status),
              work_order_number: (isUsed ? (resolvedBase.work_order_number || u.work_order_number || ex.work_order_number) : resolvedBase.work_order_number) || null,
              usage_notes: (isUsed ? (resolvedBase.usage_notes || u.usage_notes || ex.usage_notes) : resolvedBase.usage_notes) || null,
              used_at: (isUsed ? (resolvedBase.used_at || u.used_at || ex.used_at) : resolvedBase.used_at) || null,
              dateUsed: (isUsed ? (resolvedBase.dateUsed || u.dateUsed || ex.dateUsed) : resolvedBase.dateUsed) || null
            });
          }
        });

        const mergedUnits = Array.from(map.values());
        if (mergedUnits.length !== prev.length) {
          setTimeout(() => saveInventoryToLocalStorage(mergedUnits), 0);
        }
        return mergedUnits;
      });
      setIsInventoryLoaded(true);
    }).catch(err => {
      console.debug('[useInventory] IDB inventory cache load note:', err);
      if (isMounted) setIsInventoryLoaded(true);
    });

    return () => { isMounted = false; };
  }, []);

  const [purchaseOrders, setPurchaseOrders] = useState(() => {
    try {
      if (isExplicitlyCleared()) return [];
      const saved = localStorage.getItem('mdc_pos');
      if (saved !== null) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return consolidatePurchaseOrdersList(parsed);
      }
      return [];
    } catch {
      return [];
    }
  });

  const [scanLogs, setScanLogs] = useState(() => {
    try {
      if (isExplicitlyCleared()) return [];
      const saved = localStorage.getItem('mdc_scan_logs');
      if (saved !== null) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
      return [];
    } catch {
      return [];
    }
  });

  const [repairUsageRecords, setRepairUsageRecords] = useState(() => {
    try {
      if (isExplicitlyCleared()) return [];
      const saved = localStorage.getItem('mdc_repair_usage') || localStorage.getItem('mdc_master_used_parts_registry') || localStorage.getItem(MASTER_USED_PARTS_REGISTRY_DOC_ID);
      if (saved !== null) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
      return [];
    } catch {
      return [];
    }
  });

  // Keep latest refs so startup KGB hydration runs once without re-parsing 20k+ rows on every sites/parts/user update
  const kgbHydrationRefs = useRef({ sites, parts, currentUser });
  useEffect(() => {
    kgbHydrationRefs.current = { sites, parts, currentUser };
  }, [sites, parts, currentUser]);

  // Automatically hydrate full repairUsageRecords from IndexedDB once on startup
  // Avoids loading 3 duplicate 15MB copies or re-parsing a 3MB+ KGB CSV on every page refresh
  const hasHydratedKgbRef = useRef(false);
  useEffect(() => {
    if (hasHydratedKgbRef.current) return;
    if (isExplicitlyCleared()) return;
    hasHydratedKgbRef.current = true;
    let isMounted = true;

    const timer = setTimeout(async () => {
      try {
        if (!isMounted || isExplicitlyCleared()) return;

        // 1. Read single authoritative IndexedDB registry sequentially (fallback only if empty)
        let bestRegistry = await dbStorage.getItem('mdc_repair_usage').catch(() => null);
        if (!Array.isArray(bestRegistry) || bestRegistry.length === 0) {
          bestRegistry = await dbStorage.getItem('mdc_master_used_parts_registry').catch(() => null);
        }
        if (!Array.isArray(bestRegistry) || bestRegistry.length === 0) {
          bestRegistry = await dbStorage.getItem(MASTER_USED_PARTS_REGISTRY_DOC_ID).catch(() => null);
        }
        if (!Array.isArray(bestRegistry)) bestRegistry = [];

        if (!isMounted || isExplicitlyCleared()) return;

        // 2. Only read and parse the multi-MB Slot 2 KGB CSV if our cached registry is empty
        //    or strictly older than the last uploaded Slot 2 KGB file timestamp.
        let slotKgbTs = '';
        let hydratedTs = '';
        let hydratedHash = '';
        try {
          slotKgbTs = localStorage.getItem('mdc_uploaded_slot_kgb_used_ts') || '';
          hydratedTs = localStorage.getItem('mdc_kgb_hydrated_ts') || '';
          hydratedHash = localStorage.getItem('mdc_kgb_hydrated_hash') || '';
        } catch (_) {}

        const slotMs = slotKgbTs ? Date.parse(slotKgbTs) || 0 : 0;
        const hydratedMs = hydratedTs ? Date.parse(hydratedTs) || 0 : 0;
        const needsKgbReparse = bestRegistry.length === 0 || (slotMs > 0 && slotMs > hydratedMs);

        if (needsKgbReparse) {
          const slotKgb = await dbStorage.getItem('mdc_uploaded_slot_kgb_used').catch(() => null);
          if (!isMounted || isExplicitlyCleared()) return;

          const sameHashAlreadyHydrated = Boolean(
            bestRegistry.length > 0 &&
            slotKgb?.contentHash &&
            hydratedHash &&
            slotKgb.contentHash === hydratedHash
          );

          let kgbContentToParse = !sameHashAlreadyHydrated ? (slotKgb?.content || null) : null;
          if (!kgbContentToParse && !sameHashAlreadyHydrated && bestRegistry.length < 100 && typeof fetch === 'function') {
            try {
              const resp = await fetch('/kgb_used.csv');
              if (resp.ok) {
                const text = await resp.text();
                if (text && (text.includes('Product KGB') || text.includes('Order id'))) {
                  kgbContentToParse = text;
                }
              }
            } catch (e) {}
          }

          if (kgbContentToParse) {
            const parsedKgb = await parseKgbUsedFile(kgbContentToParse);
            if (!isMounted || isExplicitlyCleared()) return;
            if (parsedKgb.success && Array.isArray(parsedKgb.records) && parsedKgb.records.length > bestRegistry.length) {
              const { sites: curSites, parts: curParts, currentUser: curUser } = kgbHydrationRefs.current;
              const reconciled = matchAndReconcileKgbConsumption({
                kgbRecords: parsedKgb.records,
                inventoryUnits: [],
                repairUsageRecords: [],
                sites: curSites,
                parts: curParts,
                currentUser: curUser
              });
              if (Array.isArray(reconciled.newUsageEntries) && reconciled.newUsageEntries.length > 0) {
                const mergedMap = new Map();
                bestRegistry.forEach(r => {
                  const s = String(r?.serial_number || '').trim().toUpperCase();
                  if (s) mergedMap.set(s, r);
                });
                reconciled.newUsageEntries.forEach(r => {
                  const s = String(r?.serial_number || '').trim().toUpperCase();
                  if (s) mergedMap.set(s, r);
                });
                bestRegistry = Array.from(mergedMap.values());
                await Promise.all([
                  dbStorage.setItem('mdc_master_used_parts_registry', bestRegistry, { skipLocalStorage: true }).catch(() => {}),
                  dbStorage.setItem(MASTER_USED_PARTS_REGISTRY_DOC_ID, bestRegistry, { skipLocalStorage: true }).catch(() => {}),
                  dbStorage.setItem('mdc_repair_usage', bestRegistry, { skipLocalStorage: true }).catch(() => {})
                ]);
              }
            }
            try {
              const markTs = slotKgb?.updatedAt || slotKgbTs || new Date().toISOString();
              localStorage.setItem('mdc_kgb_hydrated_ts', markTs);
              if (slotKgb?.contentHash || parsedKgb?.contentHash) {
                localStorage.setItem('mdc_kgb_hydrated_hash', slotKgb?.contentHash || parsedKgb?.contentHash);
              }
            } catch (_) {}
          }
        }

        if (!isMounted || isExplicitlyCleared()) return;

        if (bestRegistry.length > 0) {
          startTransition(() => {
            setRepairUsageRecords(prev => {
              if (Array.isArray(prev) && prev.length >= bestRegistry.length) return prev;
              const map = new Map();
              bestRegistry.forEach(r => {
                const s = String(r?.serial_number || '').trim().toUpperCase();
                if (s) map.set(s, r);
              });
              (Array.isArray(prev) ? prev : []).forEach(r => {
                const s = String(r?.serial_number || '').trim().toUpperCase();
                if (s) map.set(s, r);
              });
              return Array.from(map.values());
            });
          });
        }
      } catch (err) {
        console.debug('[useInventory] KGB / repair usage hydration note:', err);
      }
    }, 120);

    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
  }, []);

  const [masterlistData, setMasterlistData] = useState(() => {
    try {
      if (isExplicitlyCleared()) return null;
      const saved = localStorage.getItem('mdc_masterlist_data');
      if (saved !== null) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.totalUnits !== undefined) return parsed;
      }
      return null;
    } catch {
      return null;
    }
  });

  const logScan = (scanType, partNumber, serialNumber, isValid, errorMessage = null) => {
    const logEntry = {
      id: `log-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      scan_type: scanType,
      part_number: partNumber,
      serial_number: serialNumber,
      user_name: currentUser?.fullName || 'Staff',
      is_valid: isValid,
      error_message: errorMessage,
      created_at: new Date().toISOString()
    };
    setScanLogs(prev => {
      const updated = [logEntry, ...(prev || []).slice(0, 299)];
      try {
        localStorage.setItem('mdc_scan_logs', JSON.stringify(updated));
        dbStorage.setItem('mdc_scan_logs', updated);
      } catch (e) {}
      return updated;
    });

    // Mirror to Supabase scan_logs table if accessible
    if (supabase) {
      supabase.from('scan_logs').insert([{
        scan_type: scanType,
        part_number: partNumber,
        serial_number: serialNumber,
        user_name: currentUser?.fullName || 'Staff',
        is_valid: isValid,
        error_message: errorMessage,
        created_at: logEntry.created_at
      }]).then(({ error }) => {
        if (error) console.warn('Supabase scan_logs insert note:', error.message);
      }).catch(() => {});
    }

    // Forward to Universal Audit Stream
    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: isValid ? `SCAN_${scanType}` : `SCAN_${scanType}_REJECTED`,
        category: 'HARDWARE_SCAN',
        entityType: 'Barcode Scan',
        entityId: serialNumber || partNumber,
        entityLabel: `${partNumber || 'PART'} - ${serialNumber || 'N/A'}${errorMessage ? ` (${errorMessage})` : ''}`,
        siteId: currentUser?.siteId || 'site-dc',
        siteCode: currentUser?.siteCode || (currentUser?.siteId ? 'BRANCH' : 'DC-MDC'),
        siteName: currentUser?.siteName || (currentUser?.siteId ? 'Branch' : 'Distribution Center'),
        details: {
          scanType,
          partNumber,
          serialNumber,
          isValid,
          errorMessage
        },
        user: currentUser,
        status: isValid ? 'SUCCESS' : 'FAILED'
      });
    }
  };

  const unmarkDeletedSerials = async (serialsToKeep, options = {}) => {
    if (!serialsToKeep || serialsToKeep.length === 0) return;
    const serialSetToKeep = new Set(serialsToKeep.map(s => String(s).trim().toUpperCase()));
    let hadDeletedMatch = false;
    try {
      const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      const filtered = localDeleted.filter(s => {
        const clean = String(s).trim().toUpperCase();
        if (serialSetToKeep.has(clean)) {
          hadDeletedMatch = true;
          return false;
        }
        return true;
      });
      if (hadDeletedMatch) {
        localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(filtered));
        dbStorage.setItem('mdc_deleted_unit_serials', filtered);
      }
    } catch (e) {}

    // Free-Tier Egress Optimization: Only query/upsert deleted_unit_serials_registry in Supabase
    // if one of the serials was actually in the deleted registry
    if (supabase && hadDeletedMatch) {
      try {
        const { data: reg } = await supabase.from('saved_records').select('snapshot_data').eq('id', 'deleted_unit_serials_registry').maybeSingle();
        if (reg?.snapshot_data?.deletedSerials && Array.isArray(reg.snapshot_data.deletedSerials)) {
          const updatedCloud = reg.snapshot_data.deletedSerials.filter(serial =>
            !serialSetToKeep.has(String(serial).trim().toUpperCase())
          );
          if (updatedCloud.length !== reg.snapshot_data.deletedSerials.length) {
            await queuedSavedRecordsUpsert({
              id: 'deleted_unit_serials_registry',
              record_type: 'deletion_registry',
              period_label: 'Deleted Unit Serials Registry',
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              snapshot_data: { deletedSerials: updatedCloud },
              updated_at: new Date().toISOString()
            }, { debounceMs: 1000, immediate: Boolean(options.immediate) });
          }
        }
      } catch (e) {}
    }
  };

  const persistPurchaseOrders = async (orders) => {
    try {
      localStorage.setItem('mdc_pos', JSON.stringify(orders));
    } catch (e) {
      console.warn('Error saving POs to localStorage:', e);
    }
    try {
      dbStorage.setItem('mdc_pos', orders);
    } catch (e) {}

    if (supabase) {
      try {
        queuedSavedRecordsUpsert({
          id: 'master_purchase_orders_registry',
          record_type: 'purchase_orders_registry',
          period_label: 'Master Purchase Orders Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          snapshot_data: { orders },
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          updated_at: new Date().toISOString()
        }, { debounceMs: 1200 });
      } catch (err) {
        console.warn('master_purchase_orders_registry sync note:', err.message);
      }
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('PURCHASE_ORDERS_UPDATED', { count: orders.length, timestamp: Date.now() });
    }
  };

  const addPurchaseOrder = async (poData) => {
    const newPo = {
      id: poData.id || `po-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      po_number: String(poData.po_number || `PO-${Date.now()}`).trim(),
      invoice_ref: poData.invoice_ref ? String(poData.invoice_ref).trim() : null,
      sales_order_no: poData.sales_order_no ? String(poData.sales_order_no).trim() : null,
      customer_no: poData.customer_no ? String(poData.customer_no).trim() : null,
      supplier: poData.supplier || 'Apple South Asia Pte Ltd',
      order_date: normalizeDateToIso(poData.order_date),
      expected_date: normalizeDateToIso(poData.expected_date || poData.order_date),
      status: 'pending', // Strictly pending initially, zero auto-confirmation!
      currency: poData.currency || 'USD',
      total_amount: poData.total_amount || 0,
      remarks: poData.remarks || '',
      source_filename: poData.source_filename || null,
      created_at: poData.created_at || new Date().toISOString(),
      created_by: currentUser?.fullName || 'Superadmin',
      items: (poData.items || []).map((it, idx) => ({
        id: it.id || `po-item-${idx}-${Date.now()}`,
        part_number: String(it.part_number || '').trim().toUpperCase(),
        description: it.description || `Apple Genuine Part ${it.part_number}`,
        quantity_ordered: Number(it.quantity_ordered) || 0,
        quantity_shipped: Number(it.quantity_shipped) || Number(it.quantity_ordered) || 0,
        quantity_received: 0, // Always 0 on initial upload
        unit_price: Number(it.unit_price) || 0,
        extended_price: Number(it.extended_price) || (Number(it.quantity_ordered || 0) * Number(it.unit_price || 0))
      }))
    };

    const basePoNum = getBasePoNumber(newPo.po_number);
    newPo.po_number = basePoNum;
    newPo.id = `po-${basePoNum.toLowerCase()}`;

    let consolidatedPos = [];
    setPurchaseOrders(prev => {
      consolidatedPos = consolidatePurchaseOrdersList([newPo, ...(prev || [])]);
      persistPurchaseOrders(consolidatedPos);
      return consolidatedPos;
    });

    // Auto-save and consolidate directly into Parts Saved History Records (dcIntakeRecords)
    if (setDcIntakeRecords) {
      setDcIntakeRecords(prev => {
        const { consolidatedRecords, obsoleteIdsToPurge } = consolidateDcIntakeRecordsList(
          prev || [],
          consolidatedPos.length > 0 ? consolidatedPos : [newPo],
          currentUser,
          inventoryUnits
        );
        try {
          localStorage.setItem('mdc_dc_intake_records', JSON.stringify(consolidatedRecords));
        } catch (e) {}
        dbStorage.setItem('mdc_dc_intake_records', consolidatedRecords);

        if (supabase && obsoleteIdsToPurge.length > 0) {
          const cleanObsolete = obsoleteIdsToPurge.filter(Boolean);
          if (cleanObsolete.length > 0) {
            supabase.from('dc_intake_records').delete().in('id', cleanObsolete).then(() => {}).catch(() => {});
            supabase.from('dc_intake_records').delete().in('record_name', cleanObsolete).then(() => {}).catch(() => {});
            supabase.from('saved_records').delete().in('id', cleanObsolete).then(() => {}).catch(() => {});
          }
        }

        const canonicalHistoryRecord = consolidatedRecords.find(r => r.id === basePoNum);
        if (supabase && canonicalHistoryRecord) {
          const formattedRow = formatDcIntakeRecordForDb(canonicalHistoryRecord, currentUser);
          if (formattedRow) {
            supabase.from('dc_intake_records').upsert(formattedRow, { onConflict: 'id' }).then(() => {}).catch(() => {});
          }
        }

        return consolidatedRecords;
      });
    }

    showToast(`Purchase Order ${basePoNum} saved (${newPo.items.length} parts) and synchronized in Parts Saved History Records`, 'success');
    return newPo;
  };

  const deletePurchaseOrder = async (poId) => {
    const targetBasePo = getBasePoNumber(poId);
    setPurchaseOrders(prev => {
      const targetPo = (prev || []).find(p => p.id === poId || getBasePoNumber(p.po_number || p.id) === targetBasePo);
      const updated = (prev || []).filter(p => p.id !== poId && getBasePoNumber(p.po_number || p.id) !== targetBasePo);
      persistPurchaseOrders(updated);

      // Preserve permanent record in Parts Saved History Records (dcIntakeRecords)
      if (setDcIntakeRecords && (targetPo || targetBasePo)) {
        setDcIntakeRecords(prevRecords => {
          const nextRecords = (prevRecords || []).map(r => {
            const rBase = getBasePoNumber(r.po_number || r.id);
            if (r.po_id === poId || (rBase && targetBasePo && rBase === targetBasePo)) {
              return {
                ...r,
                status: 'completed',
                notes: r.notes ? `${r.notes} (PO completed & cleared from active tracking)` : 'PO completed & cleared from active tracking',
                updated_at: new Date().toISOString()
              };
            }
            return r;
          });
          try {
            localStorage.setItem('mdc_dc_intake_records', JSON.stringify(nextRecords));
          } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', nextRecords);
          return nextRecords;
        });
      }

      return updated;
    });
    showToast('Purchase Order removed from active tracking. History record safely preserved in Parts Saved History Records.', 'info');
  };

  const clearCompletedPurchaseOrders = async () => {
    let clearedCount = 0;
    setPurchaseOrders(prev => {
      const completed = (prev || []).filter(p => p.status === 'received');
      clearedCount = completed.length;
      if (clearedCount === 0) return prev;
      const remaining = (prev || []).filter(p => p.status !== 'received');
      persistPurchaseOrders(remaining);

      if (setDcIntakeRecords) {
        const completedPoBases = new Set(completed.map(p => getBasePoNumber(p.po_number || p.id)));
        setDcIntakeRecords(prevRecords => {
          const nextRecords = (prevRecords || []).map(r => {
            const rBase = getBasePoNumber(r.po_number || r.id);
            if (rBase && completedPoBases.has(rBase)) {
              return {
                ...r,
                status: 'completed',
                updated_at: new Date().toISOString()
              };
            }
            return r;
          });
          try {
            localStorage.setItem('mdc_dc_intake_records', JSON.stringify(nextRecords));
          } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', nextRecords);
          return nextRecords;
        });
      }

      return remaining;
    });
    if (clearedCount > 0) {
      showToast(`Cleared ${clearedCount} completed Purchase Order${clearedCount > 1 ? 's' : ''} from active tracking`, 'success');
    }
  };

  // Dynamic Self-Healing Reconciliation Engine:
  // Continuously ensure that every PO in purchaseOrders has an accurate, synchronized batch record in dcIntakeRecords.
  // Consolidates multiple invoices or suffixed PO records into 1 canonical history record per base PO (e.g. 54 and 51 units).
  useEffect(() => {
    if (!setDcIntakeRecords) return;

    setDcIntakeRecords(prevRecords => {
      const { consolidatedRecords, obsoleteIdsToPurge } = consolidateDcIntakeRecordsList(
        prevRecords || [],
        purchaseOrders || [],
        currentUser,
        inventoryUnits
      );

      const hasLengthDiff = (prevRecords || []).length !== consolidatedRecords.length;
      const hasObsolete = obsoleteIdsToPurge.length > 0;
      const hasContentDiff = consolidatedRecords.some(cr => {
        const orig = (prevRecords || []).find(r => r.id === cr.id);
        return !orig ||
          orig.expected_units !== cr.expected_units ||
          orig.po_number !== cr.po_number ||
          orig.total_units !== cr.total_units ||
          orig.intake_date !== cr.intake_date ||
          (orig.items || []).length !== (cr.items || []).length;
      });

      if (hasLengthDiff || hasObsolete || hasContentDiff) {
        try {
          localStorage.setItem('mdc_dc_intake_records', JSON.stringify(consolidatedRecords));
        } catch (e) {}
        dbStorage.setItem('mdc_dc_intake_records', consolidatedRecords);
        return consolidatedRecords;
      }

      return prevRecords;
    });
  }, [purchaseOrders, currentUser, setDcIntakeRecords, inventoryUnits]);

  // In-memory UUID lookup cache to prevent redundant full-table fetches on every scan (Supabase Free-Tier Egress Optimization)
  const dbCatalogCacheRef = useRef({
    cats: null,
    sites: null,
    partsMap: new Map(),
    fallbackPartId: null
  });

  // Dedicated permanent CTS Stock Registry helpers (completely independent of Fixably Inventory Value syncs)
  const readLocalCtsRegistry = () => {
    try {
      try { localStorage.removeItem('mdc_cts_stock_registry'); } catch (e) {}
      const raw = localStorage.getItem('mdc_cts_stock_registry_v2');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isProtectedCtsUnit) : [];
    } catch (e) {
      return [];
    }
  };

  const persistCtsRegistry = (unitsList, { immediate = false } = {}) => {
    try {
      const ctsOnly = (Array.isArray(unitsList) ? unitsList : [])
        .filter(u => isProtectedCtsUnit(u) && !u.is_deleted && String(u.status || '').toLowerCase() !== 'deleted')
        .map(u => ({
          ...u,
          is_cts: true,
          is_fixably_synced: false,
          source: 'cts_stock'
        }));
      try {
        localStorage.removeItem('mdc_cts_stock_registry');
        localStorage.setItem('mdc_cts_stock_registry_v2', JSON.stringify(ctsOnly));
      } catch (e) {}
      dbStorage.setItem('mdc_cts_stock_registry_v2', ctsOnly);
      if (supabase) {
        const nowIso = new Date().toISOString();
        queuedSavedRecordsUpsert({
          id: 'master_cts_stock_registry',
          record_type: 'cts_registry',
          period_label: 'Master CTS Stock Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: 1,
          notes: 'Permanent CTS (Convert to Stock) inventory registry — independent of Inventory Value imports',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { units: ctsOnly },
          updated_at: nowIso
        }, { debounceMs: 500, immediate: Boolean(immediate) });
      }
    } catch (e) {
      console.warn('[useInventory] persistCtsRegistry notice:', e?.message || e);
    }
  };

  // Seed local CTS cache mirror only when empty; NEVER auto-push unverified boot cache to Supabase
  // (a browser booting with stale local cache must never clobber newer cloud CTS confirmations).
  useEffect(() => {
    if (!Array.isArray(inventoryUnits) || inventoryUnits.length === 0) return;
    const currentCts = inventoryUnits.filter(u => isProtectedCtsUnit(u) && !u.is_deleted && String(u.status || '').toLowerCase() !== 'deleted');
    if (currentCts.length === 0) return;
    try {
      const rawExisting = localStorage.getItem('mdc_cts_stock_registry_v2');
      const existingReg = rawExisting ? JSON.parse(rawExisting) : [];
      if (!Array.isArray(existingReg) || existingReg.length === 0) {
        localStorage.setItem('mdc_cts_stock_registry_v2', JSON.stringify(currentCts));
        dbStorage.setItem('mdc_cts_stock_registry_v2', currentCts);
      }
    } catch (e) {}
  }, [inventoryUnits]);

  const saveUnitsToSupabase = async (units, options = {}) => {
    if (!supabase || !units || units.length === 0) return;
    // Start unmarkDeletedSerials immediately (its localStorage cleanup runs synchronously on first tick, and only hits Supabase if serial was actually deleted)
    const unmarkPromise = unmarkDeletedSerials(units.map(u => u.serial_number), { immediate: Boolean(options.immediate) });
    if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));

    const resolveUnitAssignment = (u) => {
      const raw = u?.intake_assignment || u?.notes || '';
      const upper = String(raw).toUpperCase();
      if (/\bCTS\b/.test(upper) || upper.includes('CONVERT TO STOCK')) return 'CTS - Convert to Stock';
      if (upper.includes('TRANSFER PARTS') || upper === 'TRANSFER') return 'Transfer Parts';
      if (upper.includes('SVNR') || upper.includes('NON-REPAIR') || upper.includes('NON REPAIR')) return 'SVNR - Service Non-Repair';
      if (upper.includes('CRBR')) return 'DC - CRBR';
      return u?.intake_assignment || 'MDC - Forecasting';
    };

    try {
      // STEP 1: Immediately merge and persist to local storage + IndexedDB + live_master_dc_inventory snapshot
      // BEFORE running multi-step table queries so a quick page refresh never loses newly scanned parts!
      try {
        let currentInv = [];
        let idbInv = [];
        let lsInv = [];
        try {
          const rawIdb = await dbStorage.getItem('mdc_inventory');
          if (Array.isArray(rawIdb) && rawIdb.length > 0) idbInv = rawIdb;
        } catch (e) {}
        try {
          const rawLs = readInventoryFromLocalStorage();
          if (Array.isArray(rawLs) && rawLs.length > 0) lsInv = rawLs;
        } catch (e) {}
        const memInv = Array.isArray(inventoryUnits) ? inventoryUnits : [];
        if (idbInv.length >= memInv.length && idbInv.length >= lsInv.length && idbInv.length > 0) {
          currentInv = idbInv;
        } else if (memInv.length >= lsInv.length && memInv.length > 0) {
          currentInv = memInv;
        } else {
          currentInv = lsInv;
        }
        // Always union any protected CTS units present in memory, IndexedDB, or localStorage
        // so a truncated cache tier can never drop CTS stock during an Inventory Value sync.
        const getPoolKey = (item) => {
          const s = String(item?.serial_number || '').trim().toUpperCase();
          if (s && s !== 'N/A') return s;
          return item?.id ? `ID:${item.id}` : '';
        };
        const ctsRegInv = readLocalCtsRegistry();
        const currentInvKeys = new Set(currentInv.map(getPoolKey).filter(Boolean));
        [memInv, idbInv, lsInv, ctsRegInv].forEach(sourceArr => {
          sourceArr.forEach(item => {
            if (!isProtectedCtsUnit(item)) return;
            const k = getPoolKey(item);
            if (k && !currentInvKeys.has(k)) {
              currentInvKeys.add(k);
              currentInv = [...currentInv, item];
            }
          });
        });
        const isDcCheck = (item) => {
          const sId = String(item.current_site_id || item.site_id || item.siteId || '').toLowerCase();
          const sCode = String(item.site_code || item.siteCode || '').toUpperCase();
          const matchedDc = (sites || []).find(s => s?.is_dc && String(s.id).toLowerCase() === sId);
          return sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || Boolean(matchedDc);
        };
        const isTerminalUnit = (item) => {
          const st = String(item?.status || '').toLowerCase();
          return st === 'used' || st === 'packed' || st === 'shipped' || st === 'dispatched' || Boolean(item?.used_at);
        };
        if (options.replaceExistingBranchStock || options.replaceExistingDcStock) {
          currentInv = (currentInv || []).filter(item => {
            if (isTerminalUnit(item) || isProtectedCtsUnit(item)) return true;
            const unitIsDc = isDcCheck(item);
            if (unitIsDc && options.replaceExistingDcStock) return false;
            if (!unitIsDc && options.replaceExistingBranchStock) return false;
            return true;
          });
        }
        const mergedMap = new Map();
        currentInv.forEach(u => {
          const k = getPoolKey(u);
          if (k) mergedMap.set(k, u);
        });
        const nowIso = new Date().toISOString();
        units.forEach(u => {
          const k = getPoolKey(u);
          if (k) {
            const prevEntry = mergedMap.get(k) || {};
            // CTS stock is completely independent of Fixably Inventory Value syncs:
            // never overwrite or merge an existing protected CTS unit with a Fixably sync record.
            if (options.isFixablySync && isProtectedCtsUnit(prevEntry)) {
              return;
            }
            const assign = resolveUnitAssignment(u);
            mergedMap.set(k, {
              ...prevEntry,
              ...u,
              id: u.id || prevEntry.id || `unit-${u.serial_number}`,
              part_id: u.part_id || prevEntry.part_id || `part-${u.part_number}`,
              part_number: u.part_number,
              description: u.description || prevEntry.description || 'Service Replacement Part',
              serial_number: u.serial_number,
              intake_assignment: assign,
              notes: u.notes || assign,
              current_site_id: u.current_site_id || prevEntry.current_site_id || 'site-dc',
              site_code: u.site_code || prevEntry.site_code || 'DC-MDC',
              site_name: u.site_name || prevEntry.site_name || null,
              status: u.status || prevEntry.status || 'in_stock',
              is_deleted: false,
              is_cts: Boolean(u.is_cts || prevEntry.is_cts || assign === 'CTS - Convert to Stock' || u.status === 'on_hold'),
              work_order_number: u.work_order_number || prevEntry.work_order_number || null,
              usage_notes: u.usage_notes || prevEntry.usage_notes || null,
              used_at: u.used_at || prevEntry.used_at || null,
              outtake_at: u.outtake_at || prevEntry.outtake_at || null,
              outtake_reason: u.outtake_reason || prevEntry.outtake_reason || null,
              transferred_at: u.transferred_at || prevEntry.transferred_at || null,
              transfer_slip_number: u.transfer_slip_number || prevEntry.transfer_slip_number || null,
              transferred_to_site_code: u.transferred_to_site_code || prevEntry.transferred_to_site_code || null,
              box_number: u.box_number || prevEntry.box_number || 1,
              iphone_model: u.iphone_model || prevEntry.iphone_model || null,
              cts_model: u.cts_model || prevEntry.cts_model || null,
              cts_repair_id: u.cts_repair_id || prevEntry.cts_repair_id || null,
              cts_co_number: u.cts_co_number || prevEntry.cts_co_number || null,
              cts_ar_number: u.cts_ar_number || prevEntry.cts_ar_number || null,
              cts_stock_type: u.cts_stock_type || prevEntry.cts_stock_type || null,
              cts_origin_site: u.cts_origin_site || prevEntry.cts_origin_site || null,
              cts_received_date: u.cts_received_date || prevEntry.cts_received_date || null,
              cts_imported_at: u.cts_imported_at || prevEntry.cts_imported_at || null,
              cts_remarks: u.cts_remarks || u.remarks || prevEntry.cts_remarks || prevEntry.remarks || null,
              remarks: u.cts_remarks || u.remarks || prevEntry.cts_remarks || prevEntry.remarks || null,
              cts_part_description: u.cts_part_description || prevEntry.cts_part_description || null,
              received_at: u.received_at || prevEntry.received_at || nowIso,
              received_by: u.received_by || prevEntry.received_by || currentUser?.fullName || 'Warehouse Staff',
              received_by_id: u.received_by_id || prevEntry.received_by_id || currentUser?.id || null,
              added_by_user_id: u.added_by_user_id || prevEntry.added_by_user_id || currentUser?.id || null,
              shipped_at: u.shipped_at || prevEntry.shipped_at || null,
              stocking_price: u.stocking_price || prevEntry.stocking_price || 99,
              updated_at: u.updated_at || nowIso
            });
          }
        });
        const allPoolUnits = Array.from(mergedMap.values());
        // Cloud operational snapshots store active/in-transit units only (historical `used` KGB rows live in master_used_parts_registry)
        const activeCloudPoolUnits = allPoolUnits.filter(
          u => u && String(u.status || '').toLowerCase() !== 'used' && !String(u.id || '').startsWith('unit-kgb-')
        );

        // Compact JSONB snapshot units by stripping null/undefined/empty-string bloat keys
        // (cuts saved_records TOAST write size, egress, and Neon CU-hrs without losing any real data)
        const compactSnapshotUnit = (unit) => {
          if (!unit || typeof unit !== 'object') return unit;
          const out = {};
          for (const [k, v] of Object.entries(unit)) {
            if (v !== null && v !== undefined && v !== '') {
              out[k] = v;
            }
          }
          return out;
        };
        const compactedCloudPoolUnits = activeCloudPoolUnits.map(compactSnapshotUnit);

        saveInventoryToLocalStorage(allPoolUnits);
        dbStorage.setItem('mdc_inventory', allPoolUnits);
        dbStorage.setItem('mdc_live_dc_inventory_units', activeCloudPoolUnits, { skipLocalStorage: true });
        if (!options.isFixablySync && units.some(isProtectedCtsUnit)) {
          persistCtsRegistry(allPoolUnits, { immediate: Boolean(options.immediate) });
        }
        try {
          localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
          localStorage.setItem('mdc_last_inventory_write_time', String(Date.now()));
        } catch (e) {}
        dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);

        await runWithTimeout(
          Promise.all([
            unmarkPromise,
            queuedSavedRecordsUpsert({
              id: 'live_master_dc_inventory',
              record_type: 'inventory_master',
              period_label: 'Live Master DC Inventory',
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              period_week: 1,
              notes: 'Master In-Stock inventory pool across all accounts',
              saved_by_name: currentUser?.fullName || 'Warehouse Staff',
              snapshot_data: {
                units: compactedCloudPoolUnits
              },
              updated_at: nowIso
            }, { debounceMs: 2500, immediate: Boolean(options.immediate) })
          ]),
          15000,
          'live_master_dc_inventory upsert'
        );

        // Synchronize dedicated retail branch inventory registry ONLY when branch units are modified
        const isDcUnit = (item) => {
          const sId = String(item.current_site_id || item.site_id || item.siteId || '').toLowerCase();
          const sCode = String(item.site_code || item.siteCode || '').toUpperCase();
          return sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || (!sId && !sCode && item.is_dc);
        };
        const hasBranchChanges = Boolean(options.replaceExistingBranchStock) || units.some(item => !isDcUnit(item));
        if (hasBranchChanges) {
          const branchUnitsList = activeCloudPoolUnits.filter(item => !isDcUnit(item));
          if (branchUnitsList.length > 0) {
            dbStorage.setItem('mdc_branch_inventory_units', branchUnitsList);
            try { localStorage.setItem('mdc_branch_inventory_updated_at', nowIso); } catch (e) {}
            dbStorage.setItem('mdc_branch_inventory_updated_at', nowIso);

            await runWithTimeout(
              queuedSavedRecordsUpsert({
                id: 'master_branch_inventory_registry',
                record_type: 'branch_inventory',
                period_label: 'Master Retail Branch Inventory',
                period_year: new Date().getFullYear(),
                period_month: new Date().getMonth() + 1,
                period_week: 1,
                notes: 'Master In-Stock multi-site inventory across all MobileCare ASP service points',
                saved_by_name: currentUser?.fullName || 'Warehouse Staff',
                snapshot_data: {
                  units: branchUnitsList.map(compactSnapshotUnit)
                },
                updated_at: nowIso
              }, { debounceMs: 2500, immediate: Boolean(options.immediate) }),
              15000,
              'master_branch_inventory_registry upsert'
            );
          }
        }
      } catch (poolErr) {
        console.warn('live_master_dc_inventory sync note:', poolErr.message);
      }

      // STEP 2: Synchronize normalized rows to public.inventory_units (with Free-Tier Cache Optimization)
      const cache = dbCatalogCacheRef.current;

      // 2a. Resolve categories from cache or fetch once per session
      if (!cache.cats || cache.cats.length === 0) {
        const { data: dbCats } = await supabase.from('part_categories').select('id, code');
        if (Array.isArray(dbCats) && dbCats.length > 0) cache.cats = dbCats;
      }
      const catMap = new Map((cache.cats || []).map(c => [c.code, c.id]));
      const defaultCatId = cache.cats?.[0]?.id || null;

      // 2b. Resolve sites from in-memory props/cache or fetch once per session
      if (!cache.sites || cache.sites.length === 0) {
        const inMemUuidSites = (sites || []).filter(s => isUUID(s?.id));
        if (inMemUuidSites.length > 0) {
          cache.sites = inMemUuidSites;
        } else {
          const { data: dbSites } = await supabase.from('sites').select('id, code, name, is_dc');
          if (Array.isArray(dbSites) && dbSites.length > 0) cache.sites = dbSites;
        }
      }
      const siteList = cache.sites || [];

      let dcSiteId = null;
      const dcSite = siteList.find(s => s.is_dc || s.code === 'DC-MDC' || s.code === 'DC');
      if (dcSite?.id) {
        dcSiteId = dcSite.id;
      } else if (siteList[0]?.id) {
        dcSiteId = siteList[0].id;
      }

      // 2c. Seed parts UUID map from in-memory parts catalog first
      const pMap = cache.partsMap;
      (parts || []).forEach(p => {
        if (p?.part_number && isUUID(p?.id)) {
          const upperPn = p.part_number.toUpperCase();
          pMap.set(upperPn, p.id);
          if (!cache.fallbackPartId) cache.fallbackPartId = p.id;
        }
      });

      // Only query Supabase `parts` for part numbers in `units` that are not yet in our UUID cache
      const unknownPNs = Array.from(new Set(
        units
          .map(u => String(u.part_number || '').trim().toUpperCase())
          .filter(pn => pn && !pMap.has(pn))
      ));

      if (unknownPNs.length > 0) {
        const { data: matchedDbParts } = await supabase
          .from('parts')
          .select('id, part_number')
          .in('part_number', unknownPNs.slice(0, 200));
        (matchedDbParts || []).forEach(p => {
          if (p.part_number && p.id) {
            pMap.set(p.part_number.toUpperCase(), p.id);
            if (!cache.fallbackPartId) cache.fallbackPartId = p.id;
          }
        });
      }

      // Batch create any missing parts in a single query
      const missingPartsMap = new Map();
      for (const u of units) {
        const cleanPN = String(u.part_number || '').trim().toUpperCase();
        if (cleanPN && !pMap.has(cleanPN) && !missingPartsMap.has(cleanPN)) {
          const catCode = getPartCategory({ part_number: cleanPN, description: u.description });
          const rawCatId = catMap.get(catCode) || defaultCatId;
          const partCatUuid = (rawCatId && isUUID(rawCatId))
            ? rawCatId
            : resolvePartCategoryUUID({ part_number: cleanPN, description: u.description });
          missingPartsMap.set(cleanPN, {
            part_number: cleanPN,
            description: u.description || `Part ${cleanPN}`,
            ...(partCatUuid && isUUID(partCatUuid) ? { category_id: partCatUuid } : {})
          });
        }
      }

      if (missingPartsMap.size > 0) {
        try {
          const { data: createdParts } = await supabase.from('parts').upsert(
            Array.from(missingPartsMap.values()),
            { onConflict: 'part_number' }
          ).select('id, part_number');
          (createdParts || []).forEach(p => {
            if (p.part_number && p.id) {
              pMap.set(p.part_number.toUpperCase(), p.id);
              if (!cache.fallbackPartId) cache.fallbackPartId = p.id;
            }
          });
        } catch (err) {
          console.warn('Batch parts upsert notice:', err.message);
        }
      }

      if (!cache.fallbackPartId) {
        try {
          const { data: onePart } = await supabase.from('parts').select('id').limit(1).maybeSingle();
          if (onePart?.id) cache.fallbackPartId = onePart.id;
        } catch (e) {}
      }
      const fallbackDbPartId = cache.fallbackPartId;

      const VALID_DB_STATUSES = new Set(['in_stock', 'on_hold', 'allocated', 'packed', 'shipped', 'delivered', 'received', 'damaged', 'returned', 'used']);
      const unitRows = [];
      for (const u of units) {
        const cleanPN = String(u.part_number || '').trim().toUpperCase();
        const cleanSerial = String(u.serial_number || '').trim().toUpperCase();
        if (!cleanPN || !cleanSerial) continue;

        const pId = pMap.get(cleanPN) || (isUUID(u.part_id) ? u.part_id : fallbackDbPartId);

        // Resolve Target Site UUID: match against Supabase sites by ID, code, or name
        const unitSiteKey = String(u.current_site_id || u.site_id || u.targetSiteId || '').trim();
        const unitSiteCode = String(u.site_code || '').trim().toUpperCase();
        const unitSiteClean = unitSiteCode.replace(/^(ASP|APP)\s+/, '');
        const matchedSite = resolveSiteFromSheetOrCode(unitSiteCode || u.site_name || unitSiteKey, siteList) || siteList.find(s => {
          const sCodeClean = String(s.code || '').replace(/^(ASP|APP)\s+/, '').toUpperCase();
          return (unitSiteKey && (s.id === unitSiteKey || s.code?.toUpperCase() === unitSiteKey.toUpperCase())) ||
                 (unitSiteCode && (s.code?.toUpperCase() === unitSiteCode || sCodeClean === unitSiteClean)) ||
                 (u.site_name && s.name && (s.name.toUpperCase().includes(u.site_name.toUpperCase()) || u.site_name.toUpperCase().includes(s.name.toUpperCase())));
        });

        const isBranchUnit = unitSiteCode && unitSiteCode !== 'DC-MDC' && unitSiteCode !== 'DC';
        const targetSiteId = matchedSite?.id || (isUUID(unitSiteKey) ? unitSiteKey : (isBranchUnit ? (siteList.find(s => !s.is_dc)?.id || dcSiteId) : dcSiteId));

        if (pId && targetSiteId) {
          const assign = resolveUnitAssignment(u);
          const dbStatus = VALID_DB_STATUSES.has(u.status) ? u.status : (u.status === 'outtake' ? 'returned' : 'in_stock');
          const cleanMovementHistory = sanitizeMovementHistory(u.movement_history, u);
          const metaPayload = {
            part_number: cleanPN,
            description: u.description || null,
            intake_assignment: assign,
            lifecycle_status: u.status || 'in_stock',
            work_order_number: u.work_order_number || null,
            usage_notes: u.usage_notes || null,
            used_at: u.used_at || null,
            outtake_at: u.outtake_at || null,
            outtake_reason: u.outtake_reason || null,
            transferred_at: u.transferred_at || null,
            transfer_slip_number: u.transfer_slip_number || null,
            transferred_to_site_code: u.transferred_to_site_code || null,
            site_code: u.site_code || matchedSite?.code || null,
            site_name: u.site_name || matchedSite?.name || null,
            current_owner: u.current_owner || null,
            movement_history: cleanMovementHistory,
            transfer_count: Math.max(Number(u.transfer_count) || 0, cleanMovementHistory.length > 1 ? cleanMovementHistory.length - 1 : 0),
            latest_transfer_date: u.latest_transfer_date || null,
            previous_site_code: u.previous_site_code || null,
            s2s_origin_site_code: u.s2s_origin_site_code || null,
            po_number: u.po_number || null,
            iphone_model: u.iphone_model || u.cts_model || null,
            cts_model: u.cts_model || null,
            cts_repair_id: u.cts_repair_id || null,
            cts_co_number: u.cts_co_number || null,
            cts_ar_number: u.cts_ar_number || null,
            cts_stock_type: u.cts_stock_type || null,
            cts_origin_site: u.cts_origin_site || null,
            cts_manifest_ref: u.cts_manifest_ref || u.cts_batch_ref || null,
            cts_received_date: u.cts_received_date || null,
            cts_imported_at: isProtectedCtsUnit(u) ? (u.cts_imported_at || u.created_at || null) : null,
            cts_remarks: u.cts_remarks || u.remarks || null,
            cts_part_description: u.cts_part_description || null,
            received_confirmed_at: u.received_confirmed_at || null,
            received_confirmed_by: u.received_confirmed_by || null
          };
          const encodedNotes = `${assign} | __META__:${JSON.stringify(metaPayload)}`;
          const isRowCts = Boolean(
            u.is_cts === true ||
            assign === 'CTS - Convert to Stock' ||
            dbStatus === 'on_hold' ||
            isProtectedCtsUnit(u)
          );

          unitRows.push({
            part_id: pId,
            current_site_id: targetSiteId,
            serial_number: cleanSerial,
            status: dbStatus,
            is_cts: isRowCts,
            is_deleted: false,
            box_number: u.box_number || 1,
            notes: encodedNotes,
            received_at: u.received_at || new Date().toISOString(),
            updated_at: u.updated_at || new Date().toISOString()
          });
        }
      }

      if (options.replaceExistingDcStock && dcSiteId && isUUID(dcSiteId)) {
        try {
          const incomingDcSerials = new Set(
            unitRows
              .filter(r => r.current_site_id === dcSiteId)
              .map(r => String(r.serial_number || '').trim().toUpperCase())
              .filter(Boolean)
          );
          const { data: existingDcDbRows } = await runWithTimeout(
            supabase
              .from('inventory_units')
              .select('id, serial_number, status, notes')
              .eq('current_site_id', dcSiteId)
              .eq('status', 'in_stock')
              .limit(5000),
            10000,
            'fetch stale DC rows'
          );
          if (Array.isArray(existingDcDbRows) && existingDcDbRows.length > 0) {
            const staleDcIds = existingDcDbRows
              .filter(r => !isProtectedCtsUnit(r) && !incomingDcSerials.has(String(r.serial_number || '').trim().toUpperCase()))
              .map(r => r.id)
              .filter(Boolean);
            for (let i = 0; i < staleDcIds.length; i += 200) {
              await runWithTimeout(
                supabase.from('inventory_units').delete().in('id', staleDcIds.slice(i, i + 200)),
                10000,
                'delete stale DC rows'
              );
            }
          }
          dbStorage.removeItem('mdc_raw_db_inventory_units');
        } catch (dcPruneErr) {
          console.warn('DC stale rows cleanup notice:', dcPruneErr.message);
        }
      }

      if (unitRows.length > 0) {
        // Sort deterministically by serial_number so concurrent Postgres transactions acquire
        // B-tree index locks in identical order, preventing ShareLock/deadlock 57014 timeouts.
        const uniqueUnitRows = Array.from(new Map(unitRows.map(r => [r.serial_number.trim().toUpperCase(), r])).values())
          .sort((a, b) => (a.serial_number < b.serial_number ? -1 : a.serial_number > b.serial_number ? 1 : 0));
        const CHUNK_SIZE = 150;
        const CONCURRENCY = 2;
        const chunks = [];
        for (let i = 0; i < uniqueUnitRows.length; i += CHUNK_SIZE) {
          chunks.push(uniqueUnitRows.slice(i, i + CHUNK_SIZE));
        }
        for (let i = 0; i < chunks.length; i += CONCURRENCY) {
          const batch = chunks.slice(i, i + CONCURRENCY);
          await Promise.all(batch.map(async chunk => {
            try {
              const { error: upsertErr } = await runWithTimeout(
                supabase.from('inventory_units').upsert(chunk, { onConflict: 'serial_number' }),
                12000,
                'inventory_units chunk upsert'
              );
              if (upsertErr) {
                console.warn('inventory_units chunk upsert notice:', upsertErr.message);
              }
            } catch (chunkErr) {
              console.warn('inventory_units chunk error:', chunkErr.message);
            }
          }));

          if (options?.onProgress) {
            const completedCount = Math.min((i + batch.length) * CHUNK_SIZE, uniqueUnitRows.length);
            const pct = Math.min(98, Math.round(85 + (completedCount / uniqueUnitRows.length) * 13));
            options.onProgress({
              stage: 'Synchronizing cloud records...',
              detail: 'Saving inventory records to database',
              percent: pct,
              current: completedCount,
              total: uniqueUnitRows.length
            });
            await new Promise(r => setTimeout(r, 0));
          }
        }
      }

      if (broadcastCloudEvent && !options.skipBroadcast) {
        broadcastCloudEvent('STOCK_UPDATED', { count: units.length, timestamp: Date.now() });
        broadcastCloudEvent('UNITS_IMPORTED', { count: units.length, timestamp: Date.now() });
      }
    } catch (err) {
      console.warn('saveUnitsToSupabase notice:', err.message);
    } finally {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, lastSaved: new Date(), isOnline: true }));
    }
  };

  const addScanInUnit = ({
    partNumber,
    serialNumber,
    poId,
    intakeAssignment = 'MDC - Forecasting',
    notes = null,
    targetSiteId = null,
    targetSiteCode = null,
    targetSiteName = null,
    allowOverride = false,
    overrideReason = null,
    previousManifestRef = null,
    previousSiteCode = null,
    ctsDetails = null,
    initialStatus = 'in_stock'
  }) => {
    const rawPN = String(partNumber || '').trim();
    const cleanSerial = String(serialNumber || '').trim().toUpperCase();

    if (!rawPN || !cleanSerial) {
      barcodeAudio.playError();
      showToast('Scan error: Missing part number or serial number', 'error');
      return { success: false, error: 'Missing part number or serial number' };
    }

    let part = resolvePartInfo(rawPN, parts);
    if (!part) {
      const cleanPN = rawPN.toUpperCase();
      // Block generic dummy placeholders from being treated as part numbers; allow standard & prefixed Apple PNs (e.g. 661-xxxxx, ZP923-13786)
      if (cleanPN === 'PART' || cleanPN === 'PART-UNKNOWN' || cleanPN === 'UNKNOWN' || !/^(?:[A-Z]{1,3})?[0-9]{3}-?[0-9]{4,6}(?:\/[A-Z])?$/i.test(cleanPN)) {
        barcodeAudio.playError();
        showToast(`Invalid Part Number "${rawPN}". Please scan or enter a valid Apple Part Number (e.g. 661-xxxxx or ZP923-13786).`, 'error');
        return { success: false, error: `Invalid Part Number "${rawPN}". Please scan a valid Apple Part Number (e.g. 661-xxxxx or ZP923-13786).` };
      }
      const newPart = {
        id: `part-${cleanPN}`,
        part_number: cleanPN,
        description: ctsDetails?.partDescription?.trim() || `Apple Genuine Part (${cleanPN})`,
        category_id: 'cat-other',
        iphone_model: ctsDetails?.model?.trim() || 'iPhone Model',
        stocking_price: 100,
        is_active: true
      };
      if (setParts) setParts(prev => [newPart, ...prev]);
      part = newPart;
    }

    const cleanPN = part.part_number;
    const serialValidation = validateAppleSerialNumber(cleanSerial, cleanPN, parts);
    if (!serialValidation.isValid) {
      barcodeAudio.playError();
      showToast(serialValidation.error, 'error');
      logScan('RECEIVE_IN', cleanPN, cleanSerial, false, serialValidation.error);
      return { success: false, error: serialValidation.error, isInvalidSerial: true };
    }

    const resolvedSiteId = targetSiteId || currentUser?.siteId || 'site-dc';
    const resolvedSiteCode = targetSiteCode || (currentUser?.siteId ? (currentUser.siteCode || 'BRANCH') : 'DC-MDC');
    const isDcDest = resolvedSiteId === 'site-dc' ||
      resolvedSiteCode === 'DC-MDC' ||
      resolvedSiteCode === 'DC' ||
      (!resolvedSiteId && !resolvedSiteCode) ||
      (_sites || []).some(s => s.is_dc && (s.id === resolvedSiteId || s.code === resolvedSiteCode));

    const existingUnit = inventoryUnits.find(u => {
      if (String(u.serial_number || '').toUpperCase() !== cleanSerial) return false;
      if (u.is_deleted || u.status === 'deleted') return false;
      if (u.status !== 'in_stock' && u.status !== 'on_hold' && u.status) return false;
      if (isDcDest) {
        return u.current_site_id === 'site-dc' ||
          u.current_site_id === resolvedSiteId ||
          u.site_code === 'DC-MDC' ||
          u.site_code === 'DC' ||
          u.site_code === resolvedSiteCode ||
          (!u.current_site_id && !u.site_code);
      }
      return u.current_site_id === resolvedSiteId || u.site_code === resolvedSiteCode;
    });

    if (existingUnit && !allowOverride) {
      barcodeAudio.playError();
      showToast(`Duplicate Serial: ${cleanSerial} already exists in ${isDcDest ? 'DC stock' : resolvedSiteCode}!`, 'error');
      logScan('RECEIVE_IN', cleanPN, cleanSerial, false, 'Duplicate serial number');
      return { success: false, error: `Duplicate serial number: ${cleanSerial}` };
    }

    const rawAssignUpper = String(intakeAssignment || '').trim().toUpperCase();
    const effectiveAssignment = intakeAssignment === 'CTS - Convert to Stock' || /\bCTS\b/.test(rawAssignUpper) || rawAssignUpper.includes('CONVERT TO STOCK')
      ? 'CTS - Convert to Stock'
      : rawAssignUpper.includes('TRANSFER PARTS') || rawAssignUpper === 'TRANSFER'
      ? 'Transfer Parts'
      : intakeAssignment === 'SVNR - Service Non-Repair' || rawAssignUpper.includes('SVNR')
      ? 'SVNR - Service Non-Repair'
      : intakeAssignment === 'DC - CRBR' || rawAssignUpper.includes('CRBR')
      ? 'DC - CRBR'
      : 'MDC - Forecasting';
    const effectiveNotes = notes || effectiveAssignment;

    // Intelligent Multi-PO Cross-Order Auto-Routing Engine:
    // 1. If an explicit poId was passed, verify whether that PO has pending capacity for cleanPN
    let matchedPo = null;
    let isAutoRouted = false;

    if (poId) {
      const explicitPo = purchaseOrders.find(p => p.id === poId || String(p.po_number).toUpperCase() === String(poId).toUpperCase());
      const hasPartWithCapacity = explicitPo && explicitPo.status !== 'received' && explicitPo.items?.some(it => 
        (it.part_number.toUpperCase() === cleanPN || it.part_number.toUpperCase() === rawPN.toUpperCase()) &&
        (it.quantity_received || 0) < (it.quantity_ordered || 0)
      );
      if (hasPartWithCapacity) {
        matchedPo = explicitPo;
      }
    }

    // 2. If no explicit PO or the selected PO does NOT contain this part with pending capacity,
    // automatically search across ALL active pending POs for an order expecting this part!
    if (!matchedPo) {
      const candidatePo = purchaseOrders.find(p => 
        p.status !== 'received' &&
        p.items?.some(it => 
          (it.part_number.toUpperCase() === cleanPN || it.part_number.toUpperCase() === rawPN.toUpperCase()) &&
          (it.quantity_received || 0) < (it.quantity_ordered || 0)
        )
      );
      if (candidatePo) {
        matchedPo = candidatePo;
        isAutoRouted = true;
      }
    }

    // 3. Fallback: If not found with remaining unfulfilled capacity, check if explicit PO lists it
    if (!matchedPo && poId) {
      const explicitPo = purchaseOrders.find(p => p.id === poId || String(p.po_number).toUpperCase() === String(poId).toUpperCase());
      if (explicitPo?.items?.some(it => it.part_number.toUpperCase() === cleanPN || it.part_number.toUpperCase() === rawPN.toUpperCase())) {
        matchedPo = explicitPo;
      }
    }

    const targetPoId = matchedPo ? matchedPo.id : null;
    const nowIso = new Date().toISOString();

    const normDest = normalizeSiteCode(resolvedSiteCode);
    const hasCtsDetails = Boolean(ctsDetails && typeof ctsDetails === 'object');
    const cleanCtsModel = hasCtsDetails ? String(ctsDetails.model || '').trim() || null : null;
    const cleanCtsRepairId = hasCtsDetails ? String(ctsDetails.repairId || '').trim().toUpperCase() || null : null;
    const cleanCtsCoNumber = hasCtsDetails ? String(ctsDetails.coNumber || '').trim().toUpperCase() || null : null;
    const cleanCtsArNumber = hasCtsDetails ? String(ctsDetails.arNumber || '').trim().toUpperCase() || null : null;
    const cleanCtsStockType = hasCtsDetails ? String(ctsDetails.stockType || '').trim() || null : null;
    const cleanCtsOriginSite = hasCtsDetails ? String(ctsDetails.originSite || '').trim() || null : null;
    const cleanCtsPartDesc = hasCtsDetails ? String(ctsDetails.partDescription || '').trim() || null : null;
    const cleanCtsReceivedDate = hasCtsDetails ? String(ctsDetails.receivedDate || '').trim() || null : null;

    let effectiveReceivedAt = nowIso;
    if (cleanCtsReceivedDate) {
      const parsedCtsDate = new Date(cleanCtsReceivedDate.includes('T') ? cleanCtsReceivedDate : `${cleanCtsReceivedDate}T00:00:00`);
      if (!Number.isNaN(parsedCtsDate.getTime())) {
        effectiveReceivedAt = parsedCtsDate.toISOString();
      }
    }

    const ctsOriginCode = cleanCtsOriginSite ? normalizeSiteCode(cleanCtsOriginSite) : null;
    const isManualCtsUnit = effectiveAssignment === 'CTS - Convert to Stock' || initialStatus === 'on_hold' || hasCtsDetails;

    let newMovementHistory;
    if (allowOverride) {
      const prevNorm = normalizeSiteCode(previousSiteCode || cleanCtsOriginSite || existingUnit?.site_code || 'POD');
      const existingCleanHistory = sanitizeMovementHistory(existingUnit?.movement_history, existingUnit);
      const baseHistory = existingCleanHistory.length > 0
        ? [...existingCleanHistory]
        : (prevNorm !== normDest ? [prevNorm] : ['DC']);

      if (baseHistory[baseHistory.length - 1] !== normDest) {
        baseHistory.push(normDest);
      }
      newMovementHistory = baseHistory;

      // Record transfer audit trail entry immutably (e.g. POD -> DC)
      recordPartTransfer({
        partNumber: cleanPN,
        serialNumber: cleanSerial,
        fromSiteCode: prevNorm,
        fromSiteName: cleanCtsOriginSite || previousSiteCode || prevNorm,
        toSiteCode: normDest,
        toSiteName: targetSiteName || (normDest === 'DC' ? 'Distribution Center (DC-MDC)' : resolvedSiteCode),
        fromOwner: formatSiteOwner(prevNorm),
        toOwner: formatSiteOwner(normDest),
        transferType: isManualCtsUnit ? 'CTS Return to DC' : 'Return',
        userName: currentUser?.fullName || 'Warehouse Staff',
        userId: currentUser?.id || null,
        manifestRef: cleanCtsCoNumber || cleanCtsRepairId || previousManifestRef || null,
        notes: overrideReason || 'Returned to DC — Authorized Stock Reassignment',
        transferDate: nowIso
      });
    } else if (isManualCtsUnit && ctsOriginCode && ctsOriginCode !== normDest) {
      newMovementHistory = [ctsOriginCode, normDest];
      recordPartTransfer({
        partNumber: cleanPN,
        serialNumber: cleanSerial,
        fromSiteCode: ctsOriginCode,
        fromSiteName: cleanCtsOriginSite,
        toSiteCode: normDest,
        toSiteName: targetSiteName || (normDest === 'DC' ? 'Distribution Center (DC-MDC)' : resolvedSiteCode),
        fromOwner: formatSiteOwner(ctsOriginCode),
        toOwner: formatSiteOwner(normDest),
        transferType: initialStatus === 'on_hold' ? 'CTS Transfer (On Hold)' : (normDest === 'DC' ? 'CTS Return to DC' : 'CTS Intake'),
        userName: currentUser?.fullName || 'Warehouse Staff',
        userId: currentUser?.id || null,
        manifestRef: cleanCtsCoNumber || cleanCtsRepairId || matchedPo?.po_number || null,
        notes: buildCtsTransferNotes({
          cts_origin_site: cleanCtsOriginSite,
          cts_repair_id: cleanCtsRepairId,
          cts_co_number: cleanCtsCoNumber,
          cts_ar_number: cleanCtsArNumber,
          cts_stock_type: cleanCtsStockType,
          cts_received_date: cleanCtsReceivedDate
        }, effectiveAssignment),
        transferDate: effectiveReceivedAt
      });
    } else {
      newMovementHistory = [normDest];
      // Record initial inbound intake
      recordPartTransfer({
        partNumber: cleanPN,
        serialNumber: cleanSerial,
        fromSiteCode: 'Supplier',
        fromSiteName: matchedPo?.po_number ? `Apple Supplier (${matchedPo.po_number})` : 'Apple Supplier',
        toSiteCode: normDest,
        toSiteName: targetSiteName || (normDest === 'DC' ? 'Distribution Center (DC-MDC)' : resolvedSiteCode),
        fromOwner: 'SUPPLIER',
        toOwner: formatSiteOwner(normDest),
        transferType: 'Inbound Intake',
        userName: currentUser?.fullName || 'Warehouse Staff',
        userId: currentUser?.id || null,
        manifestRef: matchedPo?.po_number || null,
        notes: effectiveAssignment,
        transferDate: nowIso
      });
    }
    const newUnit = {
      id: (existingUnit?.id && !(isManualCtsUnit && String(existingUnit.id).startsWith('unit-fixably-')))
        ? existingUnit.id
        : `unit-${isManualCtsUnit ? 'cts-' : ''}${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      part_id: part.id || `part-${part.part_number}`,
      part_number: part.part_number,
      description: cleanCtsPartDesc || part.description,
      iphone_model: cleanCtsModel || part.iphone_model || part.model || null,
      category_id: part.category_id,
      serial_number: cleanSerial,
      intake_assignment: effectiveAssignment,
      notes: effectiveNotes,
      is_cts: isManualCtsUnit,
      is_fixably_synced: isManualCtsUnit ? false : Boolean(existingUnit?.is_fixably_synced),
      source: isManualCtsUnit ? 'cts_stock' : (existingUnit?.source || 'scan_in'),
      work_order_number: cleanCtsRepairId || existingUnit?.work_order_number || null,
      cts_model: cleanCtsModel,
      cts_repair_id: cleanCtsRepairId,
      cts_co_number: cleanCtsCoNumber,
      cts_ar_number: cleanCtsArNumber,
      cts_stock_type: cleanCtsStockType,
      cts_origin_site: cleanCtsOriginSite,
      cts_manifest_ref: isManualCtsUnit ? (ctsDetails?.manifestRef || existingUnit?.cts_manifest_ref || buildCtsManifestRef(cleanCtsOriginSite, nowIso)) : (existingUnit?.cts_manifest_ref || null),
      cts_received_date: cleanCtsReceivedDate,
      cts_part_description: cleanCtsPartDesc,
      current_site_id: resolvedSiteId,
      site_code: resolvedSiteCode,
      site_name: targetSiteName || null,
      po_id: targetPoId || null,
      po_number: matchedPo?.po_number || null,
      status: initialStatus === 'on_hold' ? 'on_hold' : 'in_stock',
      received_confirmed_at: initialStatus === 'on_hold' ? null : nowIso,
      received_confirmed_by: initialStatus === 'on_hold' ? null : (currentUser?.fullName || 'Warehouse Staff'),
      is_deleted: false,
      box_number: 1,
      received_at: effectiveReceivedAt,
      created_at: existingUnit?.created_at || nowIso,
      updated_at: nowIso,
      received_by: currentUser?.fullName || 'Warehouse Staff',
      received_by_id: currentUser?.id || null,
      added_by_user_id: currentUser?.id || null,
      created_by_site_id: currentUser?.siteId || resolvedSiteId,
      recorded_by_name: currentUser?.fullName || null,
      recorded_by_id: currentUser?.id || null,
      recorded_by_role: currentUser?.role || null,
      recorded_at: nowIso,
      is_manual_pmg_record: !isDcDest && !isManualCtsUnit,
      manual_entry_type: (!isDcDest && !isManualCtsUnit) ? 'stock_in' : null,
      inv_value_verification_status: (!isDcDest && !isManualCtsUnit) ? VERIFICATION_STATUS.PENDING : null,
      stocking_price: part.stocking_price || 99,
      is_returned_override: Boolean(allowOverride),
      override_reason: overrideReason || null,
      overridden_by: allowOverride ? (currentUser?.fullName || 'Warehouse Staff') : null,
      overridden_at: allowOverride ? nowIso : null,
      previous_manifest_ref: previousManifestRef || null,
      previous_site_code: previousSiteCode || null,
      current_owner: formatSiteOwner(normDest),
      movement_history: newMovementHistory,
      transfer_count: newMovementHistory.length > 1 ? newMovementHistory.length - 1 : 0,
      latest_transfer_date: nowIso
    };

    // Permanently record EVERY scanned part across all sites & transaction types (Transfer, Forecasting, SVNR, CRBR, etc.)
    try {
      const auditRec = buildScanInAuditRecord(newUnit, {
        originSite: cleanCtsOriginSite || previousSiteCode || (effectiveAssignment === 'Transfer Parts' ? 'Inter-Site Transfer' : 'Supplier / Inbound'),
        receivingSiteCode: resolvedSiteCode || (isDcDest ? 'DC-MDC' : 'BRANCH'),
        receivingSiteName: targetSiteName || (isDcDest ? 'Distribution Center (DC-MDC)' : resolvedSiteCode),
        referenceNumber: cleanCtsCoNumber || cleanCtsRepairId || matchedPo?.po_number || previousManifestRef || newUnit.id,
        intakeMethod: allowOverride ? 'Return Override' : (hasCtsDetails ? 'CTS Manual Entry' : 'Barcode Scan'),
        recordSource: 'scan_in',
        notes: overrideReason || (hasCtsDetails ? [cleanCtsModel, cleanCtsRepairId && `Repair: ${cleanCtsRepairId}`, cleanCtsCoNumber && `CO: ${cleanCtsCoNumber}`, cleanCtsArNumber && `AR: ${cleanCtsArNumber}`, cleanCtsStockType].filter(Boolean).join(' • ') : '')
      });
      appendScanInAuditRecords([auditRec], {
        userName: currentUser?.fullName || 'Warehouse Staff'
      }).catch(() => {});
    } catch (e) {}

    // Clean any stale local packing drafts that might contain this serial from a previous session
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('mdc_pack_draft_') || key === 'mdc_active_pack_draft')) {
          const saved = localStorage.getItem(key);
          if (saved) {
            const d = JSON.parse(saved);
            if (d && Array.isArray(d.items) && d.items.some(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase() === cleanSerial)) {
              const filteredItems = d.items.filter(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase() !== cleanSerial);
              localStorage.setItem(key, JSON.stringify({ ...d, items: filteredItems }));
            }
          }
        }
      }
    } catch (e) {}

    unmarkDeletedSerials([cleanSerial], { immediate: true });

    try {
      const localExisting = readInventoryFromLocalStorage();
      const baseList = Array.isArray(inventoryUnits) && inventoryUnits.length >= (localExisting?.length || 0)
        ? inventoryUnits
        : (localExisting || []);
      const syncUpdated = [newUnit, ...baseList.filter(u => String(u.serial_number || '').trim().toUpperCase() !== cleanSerial)];
      const syncNormalized = normalizeInventoryUnits(syncUpdated, parts);
      localStorage.removeItem('mdc_is_cleared');
      saveInventoryToLocalStorage(syncNormalized);
      localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
      localStorage.setItem('mdc_last_inventory_write_time', String(Date.now()));
      localStorage.setItem('mdc_parts', JSON.stringify(parts));
      localStorage.removeItem('mdc_recent_scans');
      dbStorage.setItem('mdc_inventory', syncNormalized);
      dbStorage.setItem('mdc_live_dc_inventory_units', syncNormalized, { skipLocalStorage: true });
      dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
    } catch (e) {}

    setInventoryUnits(prev => {
      const updated = [newUnit, ...(prev || []).filter(u => String(u.serial_number || '').trim().toUpperCase() !== cleanSerial)];
      const normalized = normalizeInventoryUnits(updated, parts);
      try {
        localStorage.removeItem('mdc_is_cleared');
        saveInventoryToLocalStorage(normalized);
        localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
        localStorage.setItem('mdc_last_inventory_write_time', String(Date.now()));
        localStorage.setItem('mdc_parts', JSON.stringify(parts));
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {
        console.warn('LocalStorage save error:', e);
      }
      dbStorage.setItem('mdc_inventory', normalized);
      dbStorage.setItem('mdc_live_dc_inventory_units', normalized, { skipLocalStorage: true });
      dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    saveUnitsToSupabase([newUnit], { immediate: true });

    let matchedPoNumber = matchedPo?.po_number || null;
    let matchedPoSupplier = matchedPo?.supplier || null;

    if (targetPoId) {
      setPurchaseOrders(prev => {
        const nextOrders = prev.map(po => {
          if (po.id === targetPoId || po.po_number.toUpperCase() === String(targetPoId).toUpperCase()) {
            matchedPoNumber = po.po_number;
            matchedPoSupplier = po.supplier;
            const updatedItems = po.items.map(item => {
              if (item.part_number.toUpperCase() === cleanPN || item.part_number.toUpperCase() === rawPN.toUpperCase()) {
                return { ...item, quantity_received: (item.quantity_received || 0) + 1 };
              }
              return item;
            });
            const allReceived = updatedItems.every(it => (it.quantity_received || 0) >= it.quantity_ordered);
            return {
              ...po,
              items: updatedItems,
              status: allReceived ? 'received' : 'partially_received'
            };
          }
          return po;
        });
        persistPurchaseOrders(nextOrders);
        return nextOrders;
      });

      // Automatically append this scanned part & serial into the PO's batch in Parts Saved History Records!
      if (setDcIntakeRecords) {
        setDcIntakeRecords(prev => {
          let found = false;
          const targetBasePo = getBasePoNumber(matchedPoNumber || targetPoId);

          const nextRecords = (prev || []).map(rec => {
            const recBasePo = getBasePoNumber(rec.po_number || rec.id);
            const isMatch = (targetBasePo && recBasePo && targetBasePo === recBasePo) ||
                            (targetPoId && rec.po_id === targetPoId) || 
                            (targetPoId && rec.id && rec.id.toUpperCase() === String(targetPoId).toUpperCase());
            if (isMatch) {
              found = true;
              const existingItems = Array.isArray(rec.items) ? rec.items : [];
              const updatedItems = [newUnit, ...existingItems.filter(it => it.serial_number !== newUnit.serial_number)];
              const totalUnits = updatedItems.length;
              const totalValue = updatedItems.reduce((acc, it) => acc + Number(it.stocking_price || 99), 0);
              const isAllDone = rec.expected_units ? totalUnits >= rec.expected_units : false;
              const updatedRec = {
                ...rec,
                items: updatedItems,
                total_units: totalUnits,
                total_value: totalValue,
                status: isAllDone ? 'completed' : 'in_progress',
                updated_at: new Date().toISOString()
              };
              if (supabase) {
                const formattedRow = formatDcIntakeRecordForDb(updatedRec, currentUser);
                if (formattedRow) {
                  supabase.from('dc_intake_records').upsert(formattedRow, { onConflict: 'id' }).then(() => {}).catch(() => {});
                }
              }
              return updatedRec;
            }
            return rec;
          });

          if (!found && targetBasePo) {
            const autoRec = {
              id: targetBasePo,
              record_name: `${targetBasePo} (Apple GSX PO)`,
              intake_date: new Date().toISOString().split('T')[0],
              po_id: targetPoId || `po-${targetBasePo.toLowerCase()}`,
              po_number: targetBasePo,
              invoice_ref: matchedPo?.invoice_ref || null,
              sales_order_no: matchedPo?.sales_order_no || null,
              supplier_name: matchedPoSupplier || 'Apple South Asia Pte Ltd',
              supplier: matchedPoSupplier || 'Apple South Asia Pte Ltd',
              status: 'in_progress',
              items: [newUnit],
              total_units: 1,
              expected_units: (matchedPo?.items || []).reduce((s, it) => s + (it.quantity_ordered || 0), 0) || 1,
              total_value: Number(newUnit.stocking_price || 99),
              expected_value: matchedPo?.total_amount || 0,
              saved_by_id: currentUser?.id || 'usr-system',
              saved_by_name: currentUser?.fullName || 'Warehouse Staff',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            };
            const nextList = [autoRec, ...prev];
            try {
              localStorage.setItem('mdc_dc_intake_records', JSON.stringify(nextList));
            } catch (e) {}
            dbStorage.setItem('mdc_dc_intake_records', nextList);

            if (supabase) {
              const formatted = formatDcIntakeRecordForDb(autoRec, currentUser);
              if (formatted) {
                supabase.from('dc_intake_records').upsert(formatted, { onConflict: 'id' }).then(() => {}).catch(() => {});
              }
              queuedSavedRecordsUpsert({
                id: 'master_dc_intakes_registry',
                record_type: 'intake_registry',
                period_label: 'Master DC Intakes Registry',
                period_year: new Date().getFullYear(),
                period_month: new Date().getMonth() + 1,
                notes: 'Master operational intake batches synchronized across all users',
                saved_by_name: currentUser?.fullName || 'Warehouse Staff',
                snapshot_data: { records: nextList },
                updated_at: new Date().toISOString()
              }, { debounceMs: 1200 });
            }

            return nextList;
          }

          try {
            localStorage.setItem('mdc_dc_intake_records', JSON.stringify(nextRecords));
          } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', nextRecords);

          if (supabase) {
            queuedSavedRecordsUpsert({
              id: 'master_dc_intakes_registry',
              record_type: 'intake_registry',
              period_label: 'Master DC Intakes Registry',
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              notes: 'Master operational intake batches synchronized across all users',
              saved_by_name: currentUser?.fullName || 'Warehouse Staff',
              snapshot_data: { records: nextRecords },
              updated_at: new Date().toISOString()
            }, { debounceMs: 1200 });
          }

          return nextRecords;
        });
      }
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('STOCK_UPDATED', {
        count: 1,
        unit: newUnit,
        matchedPoNumber,
        timestamp: Date.now()
      });
    }

    barcodeAudio.playSuccess();
    logScan('RECEIVE_IN', cleanPN, cleanSerial, true);
    showToast(`Received ${part.part_number} — ${part.description} (${cleanSerial})`, 'success');
    return { success: true, unit: newUnit, matchedPo, isAutoRouted };
  };

  const batchImportCtsUnits = async (rows = [], options = {}) => {
    if (!Array.isArray(rows) || rows.length === 0) {
      return { importedCount: 0, skippedCount: 0, importedUnits: [] };
    }

    const nowIso = new Date().toISOString();
    const targetSiteId = options.targetSiteId || currentUser?.siteId || 'site-dc';
    const targetSiteCode = options.targetSiteCode || 'DC-MDC';
    const targetSiteName = options.targetSiteName || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center';
    const isDcDest = targetSiteId === 'site-dc' || targetSiteCode === 'DC-MDC' || targetSiteCode === 'DC';
    const normDest = normalizeSiteCode(targetSiteCode || targetSiteId || 'DC');

    // Map existing non-N/A units by serial so returned branch/existing serials are NEVER skipped —
    // instead they are cleanly transitioned to DC On Hold (CTS) while preserving movement history & ID.
    const existingBySerial = new Map();
    (inventoryUnits || []).forEach(u => {
      if (!u) return;
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (s && s !== 'N/A') existingBySerial.set(s, u);
    });

    const seenInThisBatch = new Set();
    const newPartsToAdd = [];
    const newUnits = [];
    const auditRecs = [];
    const ctsTransferEntries = [];
    let skippedCount = 0;

    for (const row of rows) {
      const rawPN = String(row.part_number || '').trim();
      const rawSerial = String(row.serial_number || '').trim().toUpperCase();
      const isUnserializedNa = !rawSerial || rawSerial === 'N/A' || rawSerial === 'NA' || rawSerial === 'NONE' || rawSerial === '-';
      const cleanSerial = isUnserializedNa ? 'N/A' : rawSerial;
      if (!rawPN || (!isUnserializedNa && seenInThisBatch.has(cleanSerial))) {
        skippedCount++;
        continue;
      }
      if (!isUnserializedNa) seenInThisBatch.add(cleanSerial);
      const existingUnit = !isUnserializedNa ? (existingBySerial.get(cleanSerial) || null) : null;

      let part = resolvePartInfo(rawPN, parts);
      if (!part) {
        const cleanPN = rawPN.toUpperCase();
        part = {
          id: `part-${cleanPN}`,
          part_number: cleanPN,
          description: row.cts_part_description?.trim() || row.description?.trim() || `Apple Genuine Part (${cleanPN})`,
          category_id: 'cat-other',
          iphone_model: row.cts_model?.trim() || 'iPhone Model',
          stocking_price: Number(row.stocking_price) > 0 ? Number(row.stocking_price) : 100,
          is_active: true
        };
        if (!newPartsToAdd.some(p => p.part_number === cleanPN)) {
          newPartsToAdd.push(part);
        }
      }

      const cleanCtsModel = String(row.cts_model || '').trim() || part.iphone_model || part.model || null;
      const cleanCtsRepairId = String(row.cts_repair_id || '').trim() || null;
      const cleanCtsCoNumber = String(row.cts_co_number || '').trim() || null;
      const cleanCtsArNumber = String(row.cts_ar_number || '').trim() || null;
      const cleanCtsStockType = String(row.cts_stock_type || '').trim() || null;
      const cleanCtsOriginSite = String(row.cts_origin_site || '').trim() || null;
      const cleanCtsPartDesc = String(row.cts_part_description || '').trim() || null;
      const cleanCtsReceivedDate = String(row.cts_received_date || '').trim() || null;
      const cleanCtsRemarks = String(row.cts_remarks || row.remarks || '').trim() || null;

      let effectiveReceivedAt = nowIso;
      if (cleanCtsReceivedDate) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(cleanCtsReceivedDate)) {
          // Anchor literal calendar date at UTC noon so it never shifts -1 day across UTC+8 / UTC-X timezones
          effectiveReceivedAt = `${cleanCtsReceivedDate}T12:00:00.000Z`;
        } else {
          const parsedCtsDate = new Date(cleanCtsReceivedDate);
          if (!Number.isNaN(parsedCtsDate.getTime())) {
            effectiveReceivedAt = parsedCtsDate.toISOString();
          }
        }
      }

      const ctsOriginCode = cleanCtsOriginSite
        ? normalizeSiteCode(cleanCtsOriginSite)
        : (existingUnit?.site_code ? normalizeSiteCode(existingUnit.site_code) : null);
      const cleanMovementHistory = sanitizeMovementHistory(
        existingUnit?.movement_history,
        {
          ...existingUnit,
          cts_origin_site: cleanCtsOriginSite || existingUnit?.cts_origin_site || null,
          site_code: targetSiteCode
        }
      );
      if (cleanMovementHistory[cleanMovementHistory.length - 1] !== normDest) {
        cleanMovementHistory.push(normDest);
      }

      const preservedCtsId = (existingUnit?.id && !String(existingUnit.id).startsWith('unit-fixably-'))
        ? existingUnit.id
        : `unit-cts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const newUnit = {
        ...(existingUnit || {}),
        id: preservedCtsId,
        part_id: part.id || `part-${part.part_number}`,
        part_number: part.part_number,
        description: cleanCtsPartDesc || part.description,
        iphone_model: cleanCtsModel || part.iphone_model || part.model || null,
        category_id: part.category_id,
        serial_number: cleanSerial,
        intake_assignment: 'CTS - Convert to Stock',
        notes: cleanCtsRemarks ? `CTS - Convert to Stock | ${cleanCtsRemarks}` : 'CTS - Convert to Stock',
        is_cts: true,
        is_fixably_synced: false,
        source: 'cts_stock',
        work_order_number: cleanCtsRepairId || null,
        cts_model: cleanCtsModel,
        cts_repair_id: cleanCtsRepairId,
        cts_co_number: cleanCtsCoNumber,
        cts_ar_number: cleanCtsArNumber,
        cts_stock_type: cleanCtsStockType,
        cts_origin_site: cleanCtsOriginSite,
        cts_manifest_ref: String(row.cts_manifest_ref || row.cts_batch_ref || options.manifestRef || '').trim() || buildCtsManifestRef(cleanCtsOriginSite, nowIso),
        cts_received_date: cleanCtsReceivedDate,
        cts_imported_at: nowIso,
        cts_remarks: cleanCtsRemarks,
        remarks: cleanCtsRemarks,
        cts_part_description: cleanCtsPartDesc,
        current_site_id: targetSiteId,
        site_code: targetSiteCode,
        site_name: targetSiteName,
        po_id: null,
        po_number: null,
        status: 'on_hold',
        received_confirmed_at: null,
        received_confirmed_by: null,
        is_deleted: false,
        box_number: Math.max(1, parseInt(row.box_number, 10) || 1),
        received_at: effectiveReceivedAt,
        created_at: nowIso,
        updated_at: nowIso,
        received_by: currentUser?.fullName || 'Warehouse Staff',
        received_by_id: currentUser?.id || null,
        added_by_user_id: currentUser?.id || null,
        created_by_site_id: currentUser?.siteId || targetSiteId,
        stocking_price: Number(part.stocking_price) > 0 ? Number(part.stocking_price) : (Number(row.stocking_price) || 99),
        current_owner: formatSiteOwner(normDest),
        movement_history: cleanMovementHistory,
        transfer_count: cleanMovementHistory.length > 1 ? cleanMovementHistory.length - 1 : 0,
        latest_transfer_date: nowIso
      };

      newUnits.push(newUnit);
      if (ctsOriginCode && ctsOriginCode !== normDest) {
        ctsTransferEntries.push({
          partNumber: part.part_number,
          serialNumber: cleanSerial !== 'N/A' ? cleanSerial : null,
          fromSiteCode: ctsOriginCode,
          fromSiteName: cleanCtsOriginSite || ctsOriginCode,
          toSiteCode: normDest,
          toSiteName: targetSiteName || 'Distribution Center (DC-MDC)',
          fromOwner: formatSiteOwner(ctsOriginCode),
          toOwner: formatSiteOwner(normDest),
          transferType: 'CTS Transfer (On Hold)',
          userName: currentUser?.fullName || 'Warehouse Staff',
          userId: currentUser?.id || null,
          manifestRef: newUnit.cts_manifest_ref || cleanCtsCoNumber || cleanCtsRepairId || null,
          notes: buildCtsTransferNotes(
            newUnit,
            cleanCtsRemarks
              ? `Imported via CTS Site Packing List Center (On Hold) — ${cleanCtsRemarks}`
              : 'Imported via CTS Site Packing List Center (On Hold pending DC arrival)'
          ),
          transferDate: effectiveReceivedAt
        });
      }
      auditRecs.push(
        buildScanInAuditRecord(newUnit, {
          originSite: cleanCtsOriginSite || 'Origin Service Site',
          receivingSiteCode: targetSiteCode || (isDcDest ? 'DC-MDC' : 'BRANCH'),
          receivingSiteName: targetSiteName,
          referenceNumber: cleanCtsCoNumber || cleanCtsRepairId || newUnit.id,
          intakeMethod: 'CTS Batch Import (On Hold)',
          recordSource: 'scan_in',
          notes: [cleanCtsModel, cleanCtsRepairId && `Repair: ${cleanCtsRepairId}`, cleanCtsCoNumber && `CO: ${cleanCtsCoNumber}`, cleanCtsArNumber && `AR: ${cleanCtsArNumber}`, cleanCtsStockType, cleanCtsRemarks && `Remarks: ${cleanCtsRemarks}`].filter(Boolean).join(' • ')
        })
      );
    }

    if (newUnits.length === 0) {
      return { importedCount: 0, skippedCount, importedUnits: [] };
    }

    if (newPartsToAdd.length > 0 && setParts) {
      setParts(prev => [...newPartsToAdd, ...(prev || [])]);
    }

    const importedNonNaSerials = new Set(
      newUnits
        .map(u => String(u.serial_number || '').trim().toUpperCase())
        .filter(s => s && s !== 'N/A')
    );
    const importedIds = new Set(newUnits.map(u => u.id));
    if (importedNonNaSerials.size > 0) {
      unmarkDeletedSerials(Array.from(importedNonNaSerials), { immediate: true });
    }

    setInventoryUnits(prev => {
      const filteredPrev = (prev || []).filter(u => {
        if (importedIds.has(u.id)) return false;
        const s = String(u.serial_number || '').trim().toUpperCase();
        if (s && s !== 'N/A' && importedNonNaSerials.has(s)) return false;
        return true;
      });
      const normalized = normalizeInventoryUnits([...newUnits, ...filteredPrev], parts);
      try {
        localStorage.removeItem('mdc_is_cleared');
        saveInventoryToLocalStorage(normalized);
        localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
        localStorage.setItem('mdc_last_inventory_write_time', String(Date.now()));
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', normalized);
      dbStorage.setItem('mdc_live_dc_inventory_units', normalized, { skipLocalStorage: true });
      dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    if (ctsTransferEntries.length > 0) {
      try { recordBatchTransfers(ctsTransferEntries); } catch (e) {}
    }

    try {
      appendScanInAuditRecords(auditRecs, { userName: currentUser?.fullName || 'Warehouse Staff' }).catch(() => {});
    } catch (e) {}

    await saveUnitsToSupabase(newUnits, { immediate: true });
    barcodeAudio.playSuccess();

    return {
      importedCount: newUnits.length,
      skippedCount,
      importedUnits: newUnits
    };
  };

  const updateExistingCtsShipment = async (rows = [], targetUnits = [], options = {}) => {
    if (!Array.isArray(rows) || rows.length === 0 || !Array.isArray(targetUnits) || targetUnits.length === 0) {
      return { updatedCount: 0, addedCount: 0, removedCount: 0, resultingUnits: [] };
    }

    const nowIso = new Date().toISOString();
    const targetSiteId = options.targetSiteId || targetUnits[0]?.current_site_id || currentUser?.siteId || 'site-dc';
    const targetSiteCode = options.targetSiteCode || targetUnits[0]?.site_code || 'DC-MDC';
    const targetSiteName = options.targetSiteName || targetUnits[0]?.site_name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center';
    const normDest = normalizeSiteCode(targetSiteCode || targetSiteId || 'DC');

    // Refresh cts_imported_at to nowIso so updated shipments and regenerated Packing Lists reflect the new date
    const originalImportedAt =
      targetUnits.map(u => u?.cts_imported_at || u?.created_at).filter(Boolean).sort()[0] || nowIso;

    // Resolve ONE canonical cts_manifest_ref for the entire updated shipment so existing and newly added
    // units always stay unified under the same Packing List card and PDF reference number.
    const normalizeOriginKey = (val) => String(val || '').trim().split(/\s*[—–|]\s*/)[0].replace(/[^A-Z0-9]/gi, '').toUpperCase();
    const targetOriginRaw = targetUnits.find(u => u?.cts_origin_site)?.cts_origin_site || rows.find(r => r?.cts_origin_site)?.cts_origin_site || '';
    const targetOriginKey = normalizeOriginKey(targetOriginRaw);
    const existingTargetRef = targetUnits
      .map(u => String(u?.cts_manifest_ref || u?.cts_batch_ref || '').trim())
      .find(Boolean) || '';
    const shipmentManifestRef =
      String(options.manifestRef || existingTargetRef || '').trim() ||
      buildCtsManifestRef(targetOriginRaw, originalImportedAt || nowIso);

    const targetMap = new Map();
    targetUnits.forEach(u => {
      const s = String(u?.serial_number || '').trim().toUpperCase();
      if (s && s !== 'N/A') {
        targetMap.set(s, u);
      } else {
        const fallbackKey = `NA::${String(u?.cts_repair_id || '').trim().toUpperCase()}::${String(u?.part_number || '').trim().toUpperCase()}`;
        targetMap.set(fallbackKey, u);
      }
    });

    // Track same-origin On Hold CTS units from any split batch so re-uploading a combined XLSX
    // consolidates them into this shipment's unified manifestRef instead of skipping them.
    const sameOriginOnHoldMap = new Map();
    // Serials belonging to OTHER active shipments/inventory that must NEVER be overwritten
    const otherActiveSerials = new Set();
    (inventoryUnits || []).forEach(u => {
      if (!u || u.is_deleted || u.status === 'deleted') return;
      if (u.status !== 'in_stock' && u.status !== 'on_hold' && u.status) return;
      const s = String(u.serial_number || '').trim().toUpperCase();
      if (!s || s === 'N/A' || targetMap.has(s)) return;
      const isSameOriginOnHoldCts =
        u.status === 'on_hold' &&
        Boolean(u.is_cts || u.source === 'cts_stock' || String(u.intake_assignment || '').toUpperCase().includes('CTS')) &&
        Boolean(targetOriginKey && normalizeOriginKey(u.cts_origin_site) === targetOriginKey);
      if (isSameOriginOnHoldCts) {
        sameOriginOnHoldMap.set(s, u);
      } else {
        otherActiveSerials.add(s);
      }
    });

    const newPartsToAdd = [];
    const upsertedUnits = [];
    const seenInRevision = new Set();
    let updatedCount = 0;
    let addedCount = 0;

    for (const row of rows) {
      const rawPN = String(row.part_number || '').trim();
      const rawSerial = String(row.serial_number || '').trim().toUpperCase();
      const isUnserializedNa = !rawSerial || rawSerial === 'N/A' || rawSerial === 'NA' || rawSerial === 'NONE' || rawSerial === '-';
      const cleanSerial = isUnserializedNa ? 'N/A' : rawSerial;
      if (!rawPN) continue;
      if (!isUnserializedNa) {
        if (seenInRevision.has(cleanSerial) || otherActiveSerials.has(cleanSerial)) continue;
        seenInRevision.add(cleanSerial);
      }

      let part = resolvePartInfo(rawPN, parts);
      if (!part) {
        const cleanPN = rawPN.toUpperCase();
        part = {
          id: `part-${cleanPN}`,
          part_number: cleanPN,
          description: row.cts_part_description?.trim() || row.description?.trim() || `Apple Genuine Part (${cleanPN})`,
          category_id: 'cat-other',
          iphone_model: row.cts_model?.trim() || 'iPhone Model',
          stocking_price: Number(row.stocking_price) > 0 ? Number(row.stocking_price) : 100,
          is_active: true
        };
        if (!newPartsToAdd.some(p => p.part_number === cleanPN)) {
          newPartsToAdd.push(part);
        }
      }

      const lookupKey = isUnserializedNa
        ? `NA::${String(row.cts_repair_id || '').trim().toUpperCase()}::${rawPN.toUpperCase()}`
        : cleanSerial;
      const existing = targetMap.get(lookupKey) || (!isUnserializedNa ? sameOriginOnHoldMap.get(cleanSerial) : null) || null;
      const cleanCtsModel = String(row.cts_model || '').trim() || part.iphone_model || part.model || null;
      const cleanCtsRepairId = String(row.cts_repair_id || '').trim() || null;
      const cleanCtsCoNumber = String(row.cts_co_number || '').trim() || null;
      const cleanCtsArNumber = String(row.cts_ar_number || '').trim() || null;
      const cleanCtsStockType = String(row.cts_stock_type || '').trim() || null;
      const cleanCtsOriginSite = String(row.cts_origin_site || existing?.cts_origin_site || '').trim() || null;
      const cleanCtsPartDesc = String(row.cts_part_description || '').trim() || null;
      const cleanCtsReceivedDate = String(row.cts_received_date || '').trim() || null;
      const cleanCtsRemarks = String(row.cts_remarks || row.remarks || '').trim() || null;

      let effectiveReceivedAt = existing?.received_at || nowIso;
      if (cleanCtsReceivedDate) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(cleanCtsReceivedDate)) {
          // Anchor literal calendar date at UTC noon so it never shifts -1 day across UTC+8 / UTC-X timezones
          effectiveReceivedAt = `${cleanCtsReceivedDate}T12:00:00.000Z`;
        } else {
          const parsedCtsDate = new Date(cleanCtsReceivedDate);
          if (!Number.isNaN(parsedCtsDate.getTime())) {
            effectiveReceivedAt = parsedCtsDate.toISOString();
          }
        }
      }

      const cleanMovementHistory = sanitizeMovementHistory(
        existing?.movement_history,
        {
          ...existing,
          cts_origin_site: cleanCtsOriginSite || existing?.cts_origin_site || null,
          site_code: targetSiteCode
        }
      );
      if (cleanMovementHistory[cleanMovementHistory.length - 1] !== normDest) {
        cleanMovementHistory.push(normDest);
      }

      const preservedCtsId = (existing?.id && !String(existing.id).startsWith('unit-fixably-'))
        ? existing.id
        : `unit-cts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const unitObj = {
        ...(existing || {}),
        id: preservedCtsId,
        part_id: part.id || `part-${part.part_number}`,
        part_number: part.part_number,
        description: cleanCtsPartDesc || part.description,
        iphone_model: cleanCtsModel || part.iphone_model || part.model || null,
        category_id: part.category_id,
        serial_number: cleanSerial,
        intake_assignment: 'CTS - Convert to Stock',
        notes: cleanCtsRemarks ? `CTS - Convert to Stock | ${cleanCtsRemarks}` : 'CTS - Convert to Stock',
        is_cts: true,
        is_fixably_synced: false,
        source: 'cts_stock',
        work_order_number: cleanCtsRepairId || null,
        cts_model: cleanCtsModel,
        cts_repair_id: cleanCtsRepairId,
        cts_co_number: cleanCtsCoNumber,
        cts_ar_number: cleanCtsArNumber,
        cts_stock_type: cleanCtsStockType,
        cts_origin_site: cleanCtsOriginSite,
        cts_manifest_ref: shipmentManifestRef,
        ...(existing?.cts_batch_ref ? { cts_batch_ref: shipmentManifestRef } : {}),
        cts_received_date: cleanCtsReceivedDate,
        cts_imported_at: nowIso,
        cts_remarks: cleanCtsRemarks,
        remarks: cleanCtsRemarks,
        cts_part_description: cleanCtsPartDesc,
        current_site_id: targetSiteId,
        site_code: targetSiteCode,
        site_name: targetSiteName,
        status: existing?.status || 'on_hold',
        is_deleted: false,
        box_number: 1,
        received_at: effectiveReceivedAt,
        created_at: existing?.created_at || originalImportedAt,
        updated_at: nowIso,
        received_by: existing?.received_by || currentUser?.fullName || 'Warehouse Staff',
        stocking_price: Number(part.stocking_price) > 0 ? Number(part.stocking_price) : (Number(row.stocking_price) || 99),
        current_owner: existing?.current_owner || formatSiteOwner(normDest),
        movement_history: cleanMovementHistory,
        transfer_count: cleanMovementHistory.length > 1 ? cleanMovementHistory.length - 1 : 0,
        latest_transfer_date: nowIso
      };

      if (existing) updatedCount++;
      else addedCount++;
      upsertedUnits.push(unitObj);
    }

    // Identify serials that belonged ONLY to the selected target shipment and were removed in the revised XLSX
    const removedSerials = [];
    const removedUnitIds = [];
    targetMap.forEach((unit, sn) => {
      if (!seenInRevision.has(sn)) {
        if (sn && !sn.startsWith('NA::')) {
          removedSerials.push(sn);
        }
        if (unit?.id) {
          removedUnitIds.push(unit.id);
        }
      }
    });

    if (newPartsToAdd.length > 0 && setParts) {
      setParts(prev => [...newPartsToAdd, ...(prev || [])]);
    }

    const upsertedSet = new Set(upsertedUnits.map(u => String(u.serial_number || '').trim().toUpperCase()));
    const removedSet = new Set(removedSerials.map(s => String(s || '').trim().toUpperCase()));
    const removedIdSet = new Set(removedUnitIds);
    if (upsertedSet.size > 0) {
      unmarkDeletedSerials(Array.from(upsertedSet), { immediate: true });
    }

    // Record removed serials in local & IndexedDB deletion tombstone so CloudSync never resurrects them
    let updatedDeletedSerials = [];
    if (removedSerials.length > 0) {
      try {
        const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
        updatedDeletedSerials = Array.from(new Set([...localDeleted, ...removedSerials]));
        localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(updatedDeletedSerials));
      } catch (e) {
        updatedDeletedSerials = [...removedSerials];
      }
      dbStorage.setItem('mdc_deleted_unit_serials', updatedDeletedSerials);

      // Immediately purge removed serials from raw DB IndexedDB cache so refresh never brings them back
      dbStorage.getItem('mdc_raw_db_inventory_units').then((rawCached) => {
        if (Array.isArray(rawCached) && rawCached.length > 0) {
          const filteredRaw = rawCached.filter(u => {
            const s = String(u?.serial_number || '').trim().toUpperCase();
            return !removedSet.has(s) && (!u?.id || !removedIdSet.has(u.id));
          });
          if (filteredRaw.length !== rawCached.length) {
            dbStorage.setItem('mdc_raw_db_inventory_units', filteredRaw, { skipLocalStorage: true });
          }
        }
      }).catch(() => {});
    }

    let nextNormalizedUnits = [];
    setInventoryUnits(prev => {
      const keptPrev = (prev || []).filter(u => {
        const s = String(u?.serial_number || '').trim().toUpperCase();
        return !upsertedSet.has(s) && !removedSet.has(s) && (!u?.id || !removedIdSet.has(u.id));
      });
      const normalized = normalizeInventoryUnits([...upsertedUnits, ...keptPrev], parts);
      nextNormalizedUnits = normalized;
      try {
        saveInventoryToLocalStorage(normalized);
        localStorage.setItem('mdc_live_inventory_updated_at', nowIso);
        localStorage.setItem('mdc_last_inventory_write_time', String(Date.now()));
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', normalized);
      dbStorage.setItem('mdc_live_dc_inventory_units', normalized.filter(u => u && String(u.status || '').toLowerCase() !== 'used' && !String(u.id || '').startsWith('unit-kgb-')), { skipLocalStorage: true });
      dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    if (upsertedUnits.length > 0) {
      await saveUnitsToSupabase(upsertedUnits, { immediate: true });
    }

    if (removedSerials.length > 0 && supabase) {
      try {
        // Soft-delete with enum fallback (inventory_status enum may not accept 'deleted'), then hard-delete
        const { error: softDelErr } = await supabase
          .from('inventory_units')
          .update({ is_deleted: true, status: 'deleted', updated_at: nowIso })
          .in('serial_number', removedSerials);
        if (softDelErr && (softDelErr.code === '22P02' || /enum|inventory_status/i.test(softDelErr.message || ''))) {
          await supabase
            .from('inventory_units')
            .update({ is_deleted: true, updated_at: nowIso })
            .in('serial_number', removedSerials);
        }

        const deleteTasks = [
          Promise.resolve(supabase.from('inventory_units').delete().in('serial_number', removedSerials)).catch(() => {})
        ];
        const validRemovedUuids = removedUnitIds.filter(id => isUUID(id));
        if (validRemovedUuids.length > 0) {
          deleteTasks.push(
            Promise.resolve(supabase.from('inventory_units').delete().in('id', validRemovedUuids)).catch(() => {})
          );
        }
        await Promise.allSettled(deleteTasks);

        // Persist deletion tombstone & updated live master snapshot so CloudSync cannot resurrect removed units
        const { data: reg } = await supabase.from('saved_records').select('snapshot_data').eq('id', 'deleted_unit_serials_registry').maybeSingle();
        const cloudDeleted = reg?.snapshot_data?.deletedSerials || [];
        const mergedDeleted = Array.from(new Set([...cloudDeleted, ...updatedDeletedSerials, ...removedSerials]));

        await Promise.allSettled([
          queuedSavedRecordsUpsert({
            id: 'deleted_unit_serials_registry',
            record_type: 'deletion_registry',
            period_label: 'Deleted Unit Serials Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { deletedSerials: mergedDeleted },
            updated_at: nowIso
          }, { immediate: true }),
          nextNormalizedUnits.length > 0
            ? queuedSavedRecordsUpsert({
                id: 'live_master_dc_inventory',
                record_type: 'inventory_master',
                period_label: 'Live Master DC Inventory',
                period_year: new Date().getFullYear(),
                period_month: new Date().getMonth() + 1,
                snapshot_data: { units: nextNormalizedUnits },
                updated_at: nowIso
              }, { immediate: true })
            : Promise.resolve()
        ]);
      } catch (e) {
        console.warn('[useInventory] updateExistingCtsShipment remove sync warning:', e?.message || e);
      }
    }

    if (logAuditEvent) {
      logAuditEvent({
        action: 'UPDATE_CTS_SHIPMENT',
        module: 'Receive Scan-In',
        details: `Updated On Hold CTS shipment (${targetUnits[0]?.cts_origin_site || 'Site'}): ${updatedCount} updated, ${addedCount} added, ${removedSerials.length} removed.`
      });
    }

    barcodeAudio.playSuccess();
    return {
      updatedCount,
      addedCount,
      removedCount: removedSerials.length,
      removedSerials,
      resultingUnits: upsertedUnits,
      manifestRef: shipmentManifestRef,
      updatedImportedAt: nowIso,
      originalImportedAt
    };
  };

  const confirmCtsUnitsReceived = async (serialNumbers = [], options = {}) => {
    const rawList = Array.isArray(serialNumbers) ? serialNumbers : [serialNumbers];
    const targetSet = new Set(rawList.map(s => String(s || '').trim().toUpperCase()).filter(Boolean));
    if (targetSet.size === 0) return { success: false, confirmedCount: 0, confirmedSerials: [] };

    const nowIso = new Date().toISOString();
    const confirmerName = currentUser?.fullName || currentUser?.name || 'DC Staff';
    const explicitManifestRef = String(options?.manifestRef || '').trim() || null;
    const confirmedUnits = [];

    setInventoryUnits(prev => {
      const updated = (prev || []).map(u => {
        const cleanSerial = String(u.serial_number || '').trim().toUpperCase();
        if (!targetSet.has(cleanSerial)) return u;
        if (u.status !== 'on_hold') return u;

        const normDest = normalizeSiteCode(u.site_code || 'DC-MDC');
        const nextHistory = sanitizeMovementHistory(u.movement_history, u);
        if (nextHistory[nextHistory.length - 1] !== normDest) {
          nextHistory.push(normDest);
        }

        const nextUnit = {
          ...u,
          status: 'in_stock',
          is_cts: true,
          is_fixably_synced: false,
          source: 'cts_stock',
          intake_assignment: 'CTS - Convert to Stock',
          used_at: null,
          dateUsed: null,
          work_order_number: null,
          usage_notes: null,
          received_at: nowIso,
          received_confirmed_at: nowIso,
          received_confirmed_by: confirmerName,
          cts_manifest_ref: explicitManifestRef || u.cts_manifest_ref || u.cts_batch_ref || buildCtsManifestRef(u.cts_origin_site, u.cts_imported_at || u.created_at || nowIso),
          updated_at: nowIso,
          current_owner: formatSiteOwner(normDest),
          movement_history: nextHistory,
          transfer_count: nextHistory.length > 1 ? nextHistory.length - 1 : 0,
          latest_transfer_date: nowIso
        };
        confirmedUnits.push(nextUnit);
        return nextUnit;
      });

      const normalized = normalizeInventoryUnits(updated, parts);
      try {
        saveInventoryToLocalStorage(normalized);
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', normalized);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    if (confirmedUnits.length === 0) {
      return { success: false, confirmedCount: 0, confirmedSerials: [] };
    }

    // Record immutable transfer history entries (Origin Branch -> DC) for confirmed CTS receipt
    try {
      const confirmedXfers = confirmedUnits.map(unit => {
        const rawOrigin = unit.cts_origin_site || unit.previous_site_code || null;
        const fromCode = rawOrigin ? normalizeSiteCode(rawOrigin) : 'DC';
        const toCode = normalizeSiteCode(unit.site_code || 'DC-MDC');
        return {
          partNumber: unit.part_number,
          serialNumber: unit.serial_number && unit.serial_number !== 'N/A' ? unit.serial_number : null,
          fromSiteCode: fromCode,
          fromSiteName: rawOrigin || fromCode,
          toSiteCode: toCode,
          toSiteName: unit.site_name || 'Distribution Center (DC-MDC)',
          fromOwner: formatSiteOwner(fromCode),
          toOwner: formatSiteOwner(toCode),
          transferType: 'CTS Return to DC',
          userName: confirmerName,
          userId: currentUser?.id || null,
          manifestRef: unit.cts_manifest_ref || unit.cts_co_number || unit.cts_repair_id || null,
          notes: buildCtsTransferNotes(unit, `CTS transfer confirmed received at DC by ${confirmerName}`),
          transferDate: nowIso
        };
      });
      if (confirmedXfers.length > 0) {
        recordBatchTransfers(confirmedXfers);
      }
    } catch (e) {}

    // Record permanent audit trail entries for confirmed CTS receipt
    try {
      const auditRecs = confirmedUnits.map(unit =>
        buildScanInAuditRecord(unit, {
          originSite: unit.cts_origin_site || 'Origin Service Site',
          receivingSiteCode: unit.site_code || 'DC-MDC',
          receivingSiteName: unit.site_name || 'Distribution Center (DC-MDC)',
          referenceNumber: unit.cts_manifest_ref || unit.cts_co_number || unit.cts_repair_id || unit.id,
          intakeMethod: 'CTS Receipt Confirmed',
          recordSource: 'scan_in',
          notes: `Confirmed received at DC by ${confirmerName} (moved from On Hold to In Stock)`
        })
      );
      if (auditRecs.length > 0) {
        appendScanInAuditRecords(auditRecs);
      }
    } catch (e) {}

    // Persist confirmed In Stock status to Supabase immediately (including live_master_dc_inventory + realtime broadcast)
    try {
      await saveUnitsToSupabase(confirmedUnits, { immediate: true });
    } catch (e) {
      console.warn('[useInventory] confirmCtsUnitsReceived cloud sync warning:', e?.message || e);
    }

    if (logAuditEvent) {
      logAuditEvent({
        action: 'CONFIRM_CTS_RECEIPT',
        module: 'Receive Scan-In',
        details: `Confirmed ${confirmedUnits.length} CTS unit(s) received at DC (On Hold → In Stock): ${confirmedUnits.map(u => u.serial_number).slice(0, 10).join(', ')}`
      });
    }

    barcodeAudio.playSuccess();
    return {
      success: true,
      confirmedCount: confirmedUnits.length,
      confirmedSerials: confirmedUnits.map(u => u.serial_number)
    };
  };

  /**
   * Updates the CTS Packing List reference number (cts_manifest_ref) and generation
   * timestamp on a batch of CTS units when the user chooses to generate a new
   * packing list number on download.
   */
  const updateCtsUnitsManifestRef = async (serialNumbers = [], newManifestRef, generatedAtIso = null) => {
    const cleanRef = String(newManifestRef || '').trim().toUpperCase();
    const rawList = Array.isArray(serialNumbers) ? serialNumbers : [serialNumbers];
    const targetSet = new Set(rawList.map(s => String(s || '').trim().toUpperCase()).filter(Boolean));
    if (!cleanRef || targetSet.size === 0) {
      return { success: false, updatedCount: 0, manifestRef: cleanRef };
    }

    const nowIso = generatedAtIso || new Date().toISOString();
    const updatedUnits = [];

    setInventoryUnits(prev => {
      const updated = (prev || []).map(u => {
        const cleanSerial = String(u.serial_number || '').trim().toUpperCase();
        if (!targetSet.has(cleanSerial)) return u;
        const nextUnit = {
          ...u,
          cts_manifest_ref: cleanRef,
          ...(u.cts_batch_ref ? { cts_batch_ref: cleanRef } : {}),
          cts_pl_generated_at: nowIso,
          updated_at: nowIso
        };
        updatedUnits.push(nextUnit);
        return nextUnit;
      });

      const normalized = normalizeInventoryUnits(updated, parts);
      try {
        saveInventoryToLocalStorage(normalized);
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', normalized);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    if (updatedUnits.length === 0) {
      return { success: false, updatedCount: 0, manifestRef: cleanRef };
    }

    try {
      await saveUnitsToSupabase(updatedUnits, { immediate: true });
    } catch (e) {
      console.warn('[useInventory] updateCtsUnitsManifestRef cloud sync warning:', e?.message || e);
    }

    if (logAuditEvent) {
      logAuditEvent({
        action: 'UPDATE_CTS_PACKING_LIST_REF',
        module: 'Receive Scan-In',
        details: `Generated new CTS Packing List # ${cleanRef} for ${updatedUnits.length} CTS unit(s): ${updatedUnits.map(u => u.serial_number).slice(0, 10).join(', ')}`
      });
    }

    return {
      success: true,
      updatedCount: updatedUnits.length,
      manifestRef: cleanRef,
      generatedAt: nowIso
    };
  };

  const updateUnitAssignment = async (serialNumber, newAssignment) => {
    if (!serialNumber) return;
    const cleanSerial = String(serialNumber).trim().toUpperCase();
    const targetExisting = (inventoryUnits || []).find(
      u => String(u.serial_number || '').trim().toUpperCase() === cleanSerial
    );
    const isLockedCtsOrHold = Boolean(
      targetExisting && (
        targetExisting.status === 'on_hold' ||
        /\bCTS\b/i.test(String(targetExisting.intake_assignment || '')) ||
        String(targetExisting.intake_assignment || '').toUpperCase().includes('CONVERT TO STOCK') ||
        targetExisting.cts_origin_site ||
        targetExisting.cts_repair_id ||
        targetExisting.cts_co_number ||
        targetExisting.cts_ar_number ||
        targetExisting.cts_stock_type
      )
    );
    if (isLockedCtsOrHold) {
      showToast?.('CTS / On Hold stock assignment is locked and cannot be changed.', 'info');
      return;
    }
    const rawAssignUpper = String(newAssignment || '').trim().toUpperCase();
    const effectiveAssignment = /\bCTS\b/.test(rawAssignUpper) || rawAssignUpper.includes('CONVERT TO STOCK')
      ? 'CTS - Convert to Stock'
      : rawAssignUpper.includes('TRANSFER PARTS') || rawAssignUpper === 'TRANSFER'
      ? 'Transfer Parts'
      : rawAssignUpper.includes('SVNR')
      ? 'SVNR - Service Non-Repair'
      : rawAssignUpper.includes('CRBR')
      ? 'DC - CRBR'
      : 'MDC - Forecasting';

    const nowIso = new Date().toISOString();

    let updatedUnits = [];
    setInventoryUnits(prev => {
      const updated = (prev || []).map(u => {
        if (String(u.serial_number || '').toUpperCase() === cleanSerial) {
          return {
            ...u,
            intake_assignment: effectiveAssignment,
            notes: effectiveAssignment,
            updated_at: nowIso
          };
        }
        return u;
      });
      const normalized = normalizeInventoryUnits(updated, parts);
      updatedUnits = normalized;
      try {
        saveInventoryToLocalStorage(normalized);
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', normalized);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    if (updatedUnits.length === 0) {
      try {
        const saved = readInventoryFromLocalStorage();
        if (Array.isArray(saved) && saved.length > 0) {
          updatedUnits = saved.map(u => {
            if (String(u.serial_number || '').toUpperCase() === cleanSerial) {
              return { ...u, intake_assignment: effectiveAssignment, notes: effectiveAssignment, updated_at: nowIso };
            }
            return u;
          });
        }
      } catch (e) {}
    }

    let updatedRecords = [];
    const matchingBatches = [];
    if (setDcIntakeRecords) {
      setDcIntakeRecords(prev => {
        let modified = false;
        const nextRecords = (prev || []).map(rec => {
          if (Array.isArray(rec.items) && rec.items.some(it => String(it.serial_number || '').toUpperCase() === cleanSerial)) {
            modified = true;
            const updatedItems = rec.items.map(it => {
              if (String(it.serial_number || '').toUpperCase() === cleanSerial) {
                return { ...it, intake_assignment: effectiveAssignment, notes: effectiveAssignment, updated_at: nowIso };
              }
              return it;
            });
            const updatedRec = { ...rec, items: updatedItems, updated_at: nowIso };
            matchingBatches.push(updatedRec);
            return updatedRec;
          }
          return rec;
        });
        if (modified) {
          updatedRecords = nextRecords;
          try { localStorage.setItem('mdc_dc_intake_records', JSON.stringify(nextRecords)); } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', nextRecords);
        }
        return nextRecords;
      });
    }

    if (updatedRecords.length === 0) {
      try {
        const savedIntakes = JSON.parse(localStorage.getItem('mdc_dc_intake_records') || '[]');
        if (Array.isArray(savedIntakes) && savedIntakes.length > 0) {
          let modified = false;
          updatedRecords = savedIntakes.map(rec => {
            if (Array.isArray(rec.items) && rec.items.some(it => String(it.serial_number || '').toUpperCase() === cleanSerial)) {
              modified = true;
              const updatedItems = rec.items.map(it => {
                if (String(it.serial_number || '').toUpperCase() === cleanSerial) {
                  return { ...it, intake_assignment: effectiveAssignment, notes: effectiveAssignment, updated_at: nowIso };
                }
                return it;
              });
              const updatedRec = { ...rec, items: updatedItems, updated_at: nowIso };
              matchingBatches.push(updatedRec);
              return updatedRec;
            }
            return rec;
          });
          if (modified) {
            try { localStorage.setItem('mdc_dc_intake_records', JSON.stringify(updatedRecords)); } catch (e) {}
            dbStorage.setItem('mdc_dc_intake_records', updatedRecords);
          }
        }
      } catch (e) {}
    }

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const { error: updateErr } = await supabase
          .from('inventory_units')
          .update({
            notes: effectiveAssignment,
            updated_at: nowIso
          })
          .eq('serial_number', cleanSerial);
        if (updateErr) {
          console.warn('Supabase inventory_units assignment update notice:', updateErr.message);
        }
      } catch (e) {
        console.error('Supabase assignment update error:', e.message);
      }

      for (const updatedRec of matchingBatches) {
        try {
          const formattedRow = formatDcIntakeRecordForDb(updatedRec, currentUser);
          if (formattedRow) {
            await supabase.from('dc_intake_records').upsert(formattedRow, { onConflict: 'id' });
          }
          const intakeYear = new Date(updatedRec.intake_date || nowIso).getFullYear() || new Date().getFullYear();
          const intakeMonth = (new Date(updatedRec.intake_date || nowIso).getMonth() + 1) || (new Date().getMonth() + 1);
          await queuedSavedRecordsUpsert(supabase, {
            id: updatedRec.id,
            record_type: 'intake_batch',
            period_label: updatedRec.record_name,
            period_year: intakeYear,
            period_month: intakeMonth,
            snapshot_data: updatedRec,
            updated_at: nowIso
          }, { immediate: true });
        } catch (e) {
          console.warn('Failed to upsert updated intake record batch:', e.message);
        }
      }

      if (updatedUnits.length > 0) {
        const activeSnapshotUnits = updatedUnits.filter(
          u => u && String(u.status || '').toLowerCase() !== 'used' && !String(u.id || '').startsWith('unit-kgb-')
        );
        dbStorage.setItem('mdc_live_dc_inventory_units', activeSnapshotUnits, { skipLocalStorage: true });
        queuedSavedRecordsUpsert(supabase, {
          id: 'live_master_dc_inventory',
          record_type: 'master_inventory',
          period_label: 'Live Master DC Inventory',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Master operational serialized inventory snapshot synchronized across all users',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { units: activeSnapshotUnits },
          updated_at: nowIso
        }, { debounceMs: 500 });
      }

      if (updatedRecords.length > 0) {
        queuedSavedRecordsUpsert(supabase, {
          id: 'master_dc_intakes_registry',
          record_type: 'intake_registry',
          period_label: 'Master DC Intakes Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Master operational intake batches synchronized across all users',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { records: updatedRecords },
          updated_at: nowIso
        }, { debounceMs: 500 });
      }

      if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('STOCK_UPDATED', {
        serialNumber: cleanSerial,
        serial: cleanSerial,
        assignment: effectiveAssignment,
        table: 'inventory_units'
      });
      broadcastCloudEvent('UNIT_SAVED', {
        serialNumber: cleanSerial,
        assignment: effectiveAssignment
      });
    }

    showToast(`Updated ${cleanSerial} assignment to "${effectiveAssignment}"`, 'success');
    return { success: true, assignment: effectiveAssignment };
  };

  const updateUnitDetails = async (serialNumber, updates = {}) => {
    const targetId = updates?.unitId ? String(updates.unitId).trim() : '';
    if (!serialNumber && !targetId) return { success: false, error: 'Missing serial number' };
    const cleanSerial = String(serialNumber || '').trim().toUpperCase();
    const isNonSerialized = !cleanSerial || cleanSerial === 'N/A' || cleanSerial === 'NA' || cleanSerial === '—';
    const matchesTarget = (u) => {
      if (!u) return false;
      if (targetId && u.id !== undefined && u.id !== null) {
        return String(u.id).trim() === targetId;
      }
      return !isNonSerialized && String(u.serial_number || '').trim().toUpperCase() === cleanSerial;
    };

    // Permission Guard: Enforce CTS ownership & own-site isolation for branch roles
    const existingTarget = (inventoryUnits || []).find(matchesTarget);
    if (existingTarget && isCtsUnit(existingTarget) && currentUser) {
      const policy = getCtsAccessPolicy(existingTarget, currentUser, sites);
      if (!policy.canEdit) {
        const msg = policy.lockReason || 'You do not have permission to modify this CTS record.';
        if (typeof showToast === 'function') showToast(msg, 'error');
        return { success: false, error: msg, locked: true };
      }
    } else if (existingTarget && currentUser) {
      const uRole = String(currentUser.role || '').trim().toLowerCase();
      const isBranchRole = (uRole === 'parts_management' || uRole === 'site_supervisor') && !currentUser.isSuperAdmin;
      if (isBranchRole) {
        const mySiteId = String(currentUser.siteId || currentUser.site_id || '').trim().toLowerCase();
        const mySiteCode = String(currentUser.siteCode || currentUser.site_code || '').trim().toUpperCase();
        const unitSiteId = String(existingTarget.current_site_id || existingTarget.site_id || '').trim().toLowerCase();
        const unitSiteCode = String(existingTarget.site_code || '').trim().toUpperCase();
        const isDcUnit = unitSiteId === 'site-dc' || unitSiteCode === 'DC-MDC' || unitSiteCode === 'DC';
        const isOwnSite = !isDcUnit && ((mySiteId && unitSiteId === mySiteId) || (mySiteCode && unitSiteCode === mySiteCode));
        if (!isOwnSite) {
          const msg = 'Permission Denied: You can only edit stock records belonging to your own assigned site.';
          if (typeof showToast === 'function') showToast(msg, 'error');
          return { success: false, error: msg, locked: true };
        }
      }
    }

    const nowIso = new Date().toISOString();
    const isCtsRecord = Boolean(existingTarget && isCtsUnit(existingTarget));
    const trackedFields = [
      'part_number',
      'serial_number',
      'received_at',
      'cts_stock_type',
      'cts_repair_id',
      'cts_co_number',
      'cts_ar_number',
      'cts_remarks',
      'cts_model',
      'cts_part_description',
      'box_number',
      'notes',
      'status'
    ];
    const fieldDiffs = [];
    if (existingTarget) {
      for (const field of trackedFields) {
        const incoming = field === 'box_number'
          ? (updates.box_number !== undefined ? updates.box_number : updates.boxNumber)
          : updates[field];
        if (incoming === undefined) continue;
        const prevVal = String(existingTarget[field] ?? '').trim();
        const nextVal = String(incoming ?? '').trim();
        if (prevVal !== nextVal) {
          fieldDiffs.push(`${field}: "${prevVal || '—'}" -> "${nextVal || '—'}"`);
        }
      }
    }

    const nextSerialClean = updates.serial_number !== undefined && String(updates.serial_number).trim()
      ? String(updates.serial_number).trim().toUpperCase()
      : null;

    let updatedUnit = null;
    setInventoryUnits(prev => {
      const updated = (prev || []).map(u => {
        if (matchesTarget(u)) {
          const prevPn = String(u.part_number || '').trim().toUpperCase();
          const nextPn = updates.part_number !== undefined && String(updates.part_number).trim()
            ? String(updates.part_number).trim().toUpperCase()
            : prevPn;
          const pnChanged = Boolean(nextPn && nextPn !== prevPn);
          const resolvedNewPart = pnChanged ? resolvePartInfo(nextPn, parts) : null;
          updatedUnit = {
            ...u,
            part_number: nextPn || u.part_number,
            ...(nextSerialClean ? { serial_number: nextSerialClean, raw_serial: nextSerialClean, raw_serial_number: nextSerialClean, display_serial: nextSerialClean } : {}),
            ...(pnChanged ? {
              part_id: resolvedNewPart?.id || null,
              description: resolvedNewPart?.description || u.description,
              ...(resolvedNewPart?.stocking_price > 0 ? { stocking_price: resolvedNewPart.stocking_price } : {})
            } : {}),
            ...(updates.received_at !== undefined && updates.received_at ? { received_at: updates.received_at } : {}),
            box_number: updates.box_number !== undefined ? updates.box_number : (updates.boxNumber !== undefined ? updates.boxNumber : u.box_number),
            notes: updates.notes !== undefined ? updates.notes : u.notes,
            work_order_number: updates.work_order_number !== undefined ? updates.work_order_number : u.work_order_number,
            status: updates.status !== undefined ? updates.status : u.status,
            ...(updates.cts_stock_type !== undefined ? { cts_stock_type: updates.cts_stock_type } : {}),
            ...(updates.cts_repair_id !== undefined ? { cts_repair_id: updates.cts_repair_id } : {}),
            ...(updates.cts_co_number !== undefined ? { cts_co_number: updates.cts_co_number } : {}),
            ...(updates.cts_ar_number !== undefined ? { cts_ar_number: updates.cts_ar_number } : {}),
            ...(updates.cts_remarks !== undefined ? { cts_remarks: updates.cts_remarks } : {}),
            ...(updates.cts_model !== undefined ? { cts_model: updates.cts_model } : {}),
            ...(updates.cts_part_description !== undefined ? { cts_part_description: updates.cts_part_description } : {}),
            ...(updates.cts_submitted_to_dc_at !== undefined ? { cts_submitted_to_dc_at: updates.cts_submitted_to_dc_at } : {}),
            ...(updates.cts_submitted_by !== undefined ? { cts_submitted_by: updates.cts_submitted_by } : {}),
            edited_by_name: currentUser?.fullName || currentUser?.email || 'User',
            updated_at: nowIso
          };
          return updatedUnit;
        }
        return u;
      });
      const normalized = normalizeInventoryUnits(updated, parts);
      saveInventoryToLocalStorage(normalized);
      dbStorage.setItem('mdc_inventory', normalized);
      persistCtsRegistry(normalized, { immediate: true });
      return normalized;
    });

    if (supabase) {
      try {
        const basePatch = { updated_at: nowIso };
        if (nextSerialClean) basePatch.serial_number = nextSerialClean;
        if (updates.received_at !== undefined && updates.received_at) basePatch.received_at = updates.received_at;
        if (updates.box_number !== undefined || updates.boxNumber !== undefined) {
          basePatch.box_number = updates.box_number ?? updates.boxNumber;
        }
        if (updates.notes !== undefined) basePatch.notes = updates.notes;
        if (updates.work_order_number !== undefined) basePatch.work_order_number = updates.work_order_number;
        if (updates.status !== undefined) basePatch.status = updates.status;
        if (updatedUnit?.part_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(updatedUnit.part_id))) {
          basePatch.part_id = updatedUnit.part_id;
        }

        const extendedPatch = {
          ...basePatch,
          ...(isCtsRecord ? { is_cts: true } : {}),
          ...(updates.cts_stock_type !== undefined ? { cts_stock_type: updates.cts_stock_type } : {}),
          ...(updates.cts_repair_id !== undefined ? { cts_repair_id: updates.cts_repair_id } : {}),
          ...(updates.cts_co_number !== undefined ? { cts_co_number: updates.cts_co_number } : {}),
          ...(updates.cts_ar_number !== undefined ? { cts_ar_number: updates.cts_ar_number } : {}),
          ...(updates.cts_remarks !== undefined ? { cts_remarks: updates.cts_remarks } : {}),
          ...(updates.cts_model !== undefined ? { cts_model: updates.cts_model } : {}),
          ...(updates.cts_part_description !== undefined ? { cts_part_description: updates.cts_part_description } : {}),
          ...(updates.cts_submitted_to_dc_at !== undefined ? { cts_submitted_to_dc_at: updates.cts_submitted_to_dc_at } : {}),
          ...(updates.cts_submitted_by !== undefined ? { cts_submitted_by: updates.cts_submitted_by } : {})
        };

        const targetRowId = updatedUnit?.id || existingTarget?.id || targetId;
        const canUpdateById = targetRowId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(targetRowId));
        if (canUpdateById || !isNonSerialized) {
          const applyFilter = (q) => (canUpdateById ? q.eq('id', String(targetRowId)) : q.eq('serial_number', cleanSerial));
          const { error: extErr } = await applyFilter(
            supabase.from('inventory_units').update(extendedPatch)
          );
          if (extErr && (extErr.code === '42703' || extErr.code === 'PGRST204' || /column/i.test(extErr.message || ''))) {
            await applyFilter(supabase.from('inventory_units').update(basePatch));
          }
        }
      } catch (e) {
        console.warn('updateUnitDetails cloud sync notice:', e.message);
      }
    }

    const actorName = currentUser?.fullName || currentUser?.email || 'User';
    if (fieldDiffs.length > 0) {
      if (typeof logAuditEvent === 'function') {
        logAuditEvent({
          action: isCtsRecord ? 'CTS_STOCK_UPDATED' : 'STOCK_RECORD_EDITED',
          module: isCtsRecord ? 'CTS Stock Monitor' : 'Receive Scan-In',
          details: `Edited ${isCtsRecord ? 'CTS' : 'Stock'} #${nextSerialClean || cleanSerial} (${existingTarget?.site_code || existingTarget?.cts_origin_site || 'Branch'}) by ${actorName}: ${fieldDiffs.join('; ')}`
        });
      }
      // Permanently append edit record to the immutable Scan-In Permanent Audit Trail
      try {
        const targetSiteObj = (sites || []).find(
          (s) => s.id === existingTarget?.current_site_id || s.code === existingTarget?.site_code
        );
        const editAuditRec = buildScanInAuditRecord(updatedUnit || existingTarget, {
          classification: 'Stock Record Edited',
          originSite: targetSiteObj?.code || existingTarget?.site_code || 'Branch',
          receivingSiteCode: targetSiteObj?.code || existingTarget?.site_code || 'DC-MDC',
          receivingSiteName: targetSiteObj?.name || existingTarget?.site_name || existingTarget?.site_code || 'Branch',
          referenceNumber: `EDIT-${(nextSerialClean || cleanSerial).slice(-6)}`,
          intakeMethod: 'Manual Edit',
          scannedBy: actorName,
          notes: `Edited by ${actorName}: ${fieldDiffs.join(' | ')}`,
          recordSource: 'manual_edit'
        });
        appendScanInAuditRecords([editAuditRec], { userName: actorName }).catch(() => {});
      } catch (e) {}
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('STOCK_UPDATED', {
        serialNumber: nextSerialClean || cleanSerial,
        updates,
        table: 'inventory_units'
      });
    }

    showToast(`Updated part details for serial #${nextSerialClean || cleanSerial} (recorded in Audit Trail)`, 'success');
    return { success: true, unit: updatedUnit, diffs: fieldDiffs };
  };

  /**
   * Branch-initiated workflow: marks an editable branch CTS unit as Ready for DC Transfer
   * (status -> 'on_hold', stamps cts_submitted_to_dc_at & cts_submitted_by, logs audit trail,
   * and notifies Central DC via Realtime broadcast).
   */
  const submitCtsUnitToDc = async (serialNumber, { notes, unitId } = {}) => {
    const targetId = unitId ? String(unitId).trim() : '';
    if (!serialNumber && !targetId) return { success: false, error: 'Missing serial number' };
    const cleanSerial = String(serialNumber || '').trim().toUpperCase();
    const isNonSerialized = !cleanSerial || cleanSerial === 'N/A' || cleanSerial === 'NA' || cleanSerial === '—';
    const existingTarget = (inventoryUnits || []).find(
      u => (targetId && String(u?.id || '').trim() === targetId) || (!isNonSerialized && String(u?.serial_number || '').trim().toUpperCase() === cleanSerial)
    );
    if (!existingTarget || !isCtsUnit(existingTarget)) {
      return { success: false, error: 'CTS record not found.' };
    }
    if (currentUser) {
      const policy = getCtsAccessPolicy(existingTarget, currentUser, sites);
      if (!policy.canEdit) {
        const msg = policy.lockReason || 'You do not have permission to submit this CTS record.';
        if (typeof showToast === 'function') showToast(msg, 'error');
        return { success: false, error: msg, locked: true };
      }
    }

    const nowIso = new Date().toISOString();
    const actorName = currentUser?.fullName || currentUser?.email || 'Branch Staff';
    const nextNotes = notes !== undefined
      ? notes
      : (existingTarget.notes ? `${existingTarget.notes} | Submitted to DC` : 'Submitted to DC for transfer');

    const res = await updateUnitDetails(cleanSerial, {
      unitId: existingTarget.id || targetId || null,
      status: 'on_hold',
      notes: nextNotes,
      cts_submitted_to_dc_at: nowIso,
      cts_submitted_by: actorName
    });

    if (res?.success) {
      if (typeof logAuditEvent === 'function') {
        logAuditEvent({
          action: 'CTS_SUBMITTED_TO_DC',
          module: 'CTS Stock Monitor',
          details: `Submitted CTS #${cleanSerial} (${existingTarget?.cts_origin_site || existingTarget?.site_code || 'Branch'}) for DC transfer by ${actorName}.`
        });
      }
      if (broadcastCloudEvent) {
        broadcastCloudEvent('CTS_SUBMITTED_TO_DC', {
          serialNumber: cleanSerial,
          originSite: existingTarget?.cts_origin_site || existingTarget?.site_code || null,
          submittedBy: actorName,
          submittedAt: nowIso
        });
      }
      if (typeof showToast === 'function') {
        showToast(`CTS #${cleanSerial} submitted for DC transfer (On Hold).`, 'success');
      }
    }
    return res;
  };

  const batchAddScanInUnits = async (
    itemsList = [],
    defaultPoId = null,
    defaultAssignment = 'MDC - Forecasting',
    targetSiteId = null,
    targetSiteCode = null,
    targetSiteName = null,
    options = {}
  ) => {
    if (!itemsList || itemsList.length === 0) {
      return { success: false, error: 'No units provided to import' };
    }

    let currentParts = [...parts];
    const newUnits = [];
    const newLogs = [];
    const newlyCreatedParts = [];
    const poMap = new Map();

    // Fast indexed caches for O(1) resolution over thousands of items
    const partsByPnMap = new Map();
    const partsByDescMap = new Map();
    currentParts.forEach(p => {
      if (p.part_number) partsByPnMap.set(String(p.part_number).trim().toUpperCase(), p);
      if (p.description) partsByDescMap.set(String(p.description).trim().toLowerCase(), p);
    });

    const sitesByIdMap = new Map((sites || []).map(s => [s.id, s]));
    const sitesByCodeMap = new Map((sites || []).map(s => [String(s.code).toUpperCase(), s]));
    const sitesByCleanCodeMap = new Map((sites || []).map(s => [String(s.code).replace(/^(ASP|APP)\s+/, '').toUpperCase(), s]));
    const canonicalDcSite = (sites || []).find(s => s?.is_dc || ['DC-MDC', 'DC'].includes(String(s?.code || '').toUpperCase()) || s?.id === 'site-dc') || null;

    const seenSerials = new Set();
    const duplicateSerialCounters = new Map();
    const isMultiSite = targetSiteId === 'ALL' || itemsList.some(it => it.site_code && it.site_code !== targetSiteCode && it.site_code !== 'DC-MDC');
    const resolvedSiteId = isMultiSite ? 'ALL' : (targetSiteId || currentUser?.siteId || 'site-dc');
    const resolvedSiteCode = isMultiSite ? 'ALL' : (targetSiteCode || (currentUser?.siteId ? (currentUser.siteCode || 'BRANCH') : 'DC-MDC'));
    const isDcDest = !isMultiSite && (resolvedSiteId === 'site-dc' || resolvedSiteCode === 'DC-MDC' || resolvedSiteCode === 'DC' || (!resolvedSiteId && !resolvedSiteCode));

    const siteInventoryUnits = (inventoryUnits || []).filter(u => {
      if (isMultiSite) return true;
      if (isDcDest) {
        return u.current_site_id === 'site-dc' || u.current_site_id === canonicalDcSite?.id || u.site_code === 'DC-MDC' || u.site_code === 'DC' || (!u.current_site_id && !u.site_code);
      }
      return u.current_site_id === resolvedSiteId || u.site_code === resolvedSiteCode;
    });
    const existingInventoryMap = new Map(siteInventoryUnits.map(u => [String(u.serial_number || '').toUpperCase(), u]));

    // Active DC CTS units (on_hold or CTS in_stock) must NEVER be overwritten or wiped by Fixably Inventory Value syncs
    const protectedCtsSerials = new Set();
    const localCtsBackup = readLocalCtsRegistry();
    if (options?.isFixablySync) {
      [...(inventoryUnits || []), ...localCtsBackup].forEach(u => {
        if (!isProtectedCtsUnit(u)) return;
        const s = String(u.serial_number || '').trim().toUpperCase();
        if (s && s !== 'N/A') protectedCtsSerials.add(s);
      });
    }

    const nowIsoBatch = new Date().toISOString();
    const manualStockReconciliation = options?.isFixablySync
      ? reconcileManualStockAgainstInventoryValue({
          existingUnits: inventoryUnits,
          incomingFixablyItems: itemsList,
          sites,
          nowIso: nowIsoBatch
        })
      : null;

    for (let idx = 0; idx < itemsList.length; idx++) {
      const item = itemsList[idx];
      const rawPN = String(item.part_number || item.partNumber || '').trim();
      const rawDesc = String(item.description || '').trim();
      let cleanSerial = String(item.serial_number || item.serialNumber || '').trim().toUpperCase();
      const isPlaceholderSerial = !cleanSerial || ['NOT VISIBLE', 'N/A', 'N//A', 'NONE', 'UNKNOWN', 'FOR DELETE'].includes(cleanSerial);
      let isSyntheticSerial = Boolean(item.is_unserialized);

      if (!rawPN && !rawDesc) continue;
      if (isPlaceholderSerial) {
        if (options?.isFixablySync || item.allow_synthetic_serial) {
          const itemSiteHint = String(item.site_code || item.siteCode || (isDcDest ? 'DC' : resolvedSiteCode) || 'DC')
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '') || 'DC';
          const pnHint = (rawPN || 'PART').toUpperCase().replace(/[^A-Z0-9-]/g, '');
          cleanSerial = `FIX-${itemSiteHint}-${pnHint}-R${item.rowIndex ?? (idx + 1)}`;
          isSyntheticSerial = true;
        } else {
          continue;
        }
      }
      if (seenSerials.has(cleanSerial)) {
        if (options?.isFixablySync) {
          const nextDup = (duplicateSerialCounters.get(cleanSerial) || 1) + 1;
          duplicateSerialCounters.set(cleanSerial, nextDup);
          cleanSerial = `${cleanSerial}-DUP${nextDup}`;
        } else {
          continue;
        }
      }
      if (options?.isFixablySync && protectedCtsSerials.has(cleanSerial)) {
        continue;
      }
      seenSerials.add(cleanSerial);

      let part = (rawPN ? partsByPnMap.get(rawPN.toUpperCase()) : null) ||
                 (rawDesc ? partsByDescMap.get(rawDesc.toLowerCase()) : null) ||
                 resolvePartInfo(rawPN, currentParts) ||
                 resolvePartInfo(rawDesc, currentParts);
      if (!part) {
        const cleanPN = (rawPN || rawDesc).toUpperCase();
        const newPart = {
          id: `part-${cleanPN}`,
          part_number: cleanPN,
          description: rawDesc || `Replacement Part (${cleanPN})`,
          category_id: 'cat-battery',
          iphone_model: 'iPhone Model',
          stocking_price: 100,
          is_active: true
        };
        currentParts = [newPart, ...currentParts];
        partsByPnMap.set(cleanPN, newPart);
        if (rawDesc) partsByDescMap.set(rawDesc.toLowerCase(), newPart);
        newlyCreatedParts.push(newPart);
        part = newPart;
      }

      const cleanPN = part.part_number;
      const serialToValidate = item.raw_serial || item.raw_serial_number || item.display_serial || cleanSerial;
      const serialValidation = item.summary_only
        ? { isValid: true, cleanSerial }
        : validateAppleSerialNumber(serialToValidate, cleanPN, currentParts);
      // For batch inventory imports, never drop parts if technician serial is non-standard
      const validatedSerial = (serialValidation.isValid ? serialValidation.cleanSerial : null) || cleanSerial;
      if (options?.isFixablySync && protectedCtsSerials.has(validatedSerial)) {
        continue;
      }

      let effectivePoId = item.poId || defaultPoId || null;
      if (effectivePoId) {
        const explicitPo = purchaseOrders.find(p => p.id === effectivePoId || p.po_number === effectivePoId);
        const hasPart = explicitPo?.items?.some(it => it.part_number.toUpperCase() === cleanPN);
        if (!hasPart) effectivePoId = null;
      }
      if (!effectivePoId) {
        const candidatePo = purchaseOrders.find(p => 
          p.status !== 'received' &&
          p.items?.some(it => it.part_number.toUpperCase() === cleanPN && (it.quantity_received || 0) < (it.quantity_ordered || 0))
        );
        if (candidatePo) effectivePoId = candidatePo.id;
      }
      const existingUnit = existingInventoryMap.get(validatedSerial);
      const assignedPoId = effectivePoId || existingUnit?.po_id || null;

      // Resolve site for this unit with alias normalization support
      let resolvedItemSite = null;
      const rawSiteKey = item.current_site_id || item.site_id || item.siteId;
      if (rawSiteKey) {
        resolvedItemSite = sitesByIdMap.get(rawSiteKey) || sitesByCodeMap.get(String(rawSiteKey).toUpperCase());
      }
      if (!resolvedItemSite && (item.site_code || item.siteCode || item.sheetName)) {
        const sKey = String(item.site_code || item.siteCode || item.sheetName).toUpperCase();
        resolvedItemSite = sitesByCodeMap.get(sKey) || sitesByCleanCodeMap.get(sKey.replace(/^(ASP|APP)\s+/, '')) || resolveSiteFromSheetOrCode(sKey, sites || []);
      }
      if (!resolvedItemSite && (item.site_name || item.siteName)) {
        resolvedItemSite = resolveSiteFromSheetOrCode(item.site_name || item.siteName, sites || []);
      }

      if (options?.onProgress && itemsList.length > 300 && seenSerials.size % 800 === 0) {
        options.onProgress({
          stage: 'Indexing & validating parts...',
          detail: 'Assigning branch locations and verifying serial numbers',
          percent: Math.min(70, Math.round(35 + (seenSerials.size / itemsList.length) * 35)),
          current: seenSerials.size,
          total: itemsList.length
        });
        await new Promise(r => setTimeout(r, 0));
      }

      const rawCandidateSiteId = resolvedItemSite?.id || item.current_site_id || item.site_id || (isMultiSite ? (resolvedItemSite?.id || (item.site_code ? `site-${item.site_code.toLowerCase().replace(/[^a-z0-9]/g, '-')}` : null)) : resolvedSiteId);
      const rawCandidateSiteCode = resolvedItemSite?.code || item.site_code || item.siteCode || (isMultiSite ? (resolvedItemSite?.code || 'BRANCH') : resolvedSiteCode);
      const upperCandidateCode = String(rawCandidateSiteCode || '').trim().toUpperCase();
      const isItemDc = Boolean(
        item.isDcSite ||
        resolvedItemSite?.is_dc ||
        upperCandidateCode === 'DC' ||
        upperCandidateCode === 'DC-MDC' ||
        upperCandidateCode === 'MDC' ||
        String(rawCandidateSiteId || '').toLowerCase() === 'site-dc' ||
        (canonicalDcSite?.id && rawCandidateSiteId === canonicalDcSite.id) ||
        isDcDest
      );

      const itemSiteId = isItemDc
        ? (canonicalDcSite?.id || 'site-dc')
        : rawCandidateSiteId;
      const itemSiteCode = isItemDc
        ? 'DC-MDC'
        : rawCandidateSiteCode;
      const itemSiteName = isItemDc
        ? (canonicalDcSite?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center')
        : (resolvedItemSite?.name || item.site_name || item.siteName || (isMultiSite ? (resolvedItemSite?.name || `${itemSiteCode} Branch`) : targetSiteName));

      const assignedType = item.dcAssignment || item.intake_assignment || item.intakeAssignment || item.notes || (isItemDc ? 'MDC - Forecasting' : (defaultAssignment || 'Branch Stock'));
      const assignedUpper = String(assignedType || '').trim().toUpperCase();
      const effectiveAssignment = isItemDc
        ? (/\bCTS\b/.test(assignedUpper) || assignedUpper.includes('CONVERT TO STOCK')
            ? 'CTS - Convert to Stock'
            : assignedUpper.includes('TRANSFER PARTS') || assignedUpper === 'TRANSFER'
            ? 'Transfer Parts'
            : assignedUpper.includes('SVNR')
            ? 'SVNR - Service Non-Repair'
            : assignedUpper.includes('CRBR')
            ? 'DC - CRBR'
            : 'MDC - Forecasting')
        : (item.intake_assignment || `${itemSiteCode || resolvedSiteCode} Stock`);
      const effectiveNotes = item.notes || effectiveAssignment;
      const resolvedStockingPrice = Number(item.partValue || item.stocking_price) > 0
        ? Number(item.partValue || item.stocking_price)
        : (part.stocking_price || 99);

      const nowIso = new Date().toISOString();

      // Preserve original PMG / manual user attribution when a DC user imports the next-day Inventory Value file
      const isGenericImportActor = (name) => {
        const s = String(name || '').trim().toLowerCase();
        return !s || s.includes('warehouse staff') || s.includes('branch staff') || s.includes('branch specialist') || s.startsWith('gsx kgb import');
      };
      const hasExistingManualAttribution = Boolean(
        options?.isFixablySync &&
        existingUnit && (
          existingUnit.is_manual_pmg_record ||
          existingUnit.source === 'manual_pmg_record' ||
          existingUnit.source === 'scan_in' ||
          !isGenericImportActor(existingUnit.recorded_by_name) ||
          !isGenericImportActor(existingUnit.used_by_name) ||
          !isGenericImportActor(existingUnit.received_by)
        )
      );
      const existingUsedDateStr = String(existingUnit?.used_at || existingUnit?.dateUsed || '').substring(0, 10);
      const incomingRecvDateStr = String(item.dateReceived || item.lastReceivedDate || item.received_at || '').substring(0, 10);
      const preserveManualUsedState = Boolean(
        options?.isFixablySync &&
        existingUnit &&
        String(existingUnit.status || '').toLowerCase() === 'used' &&
        (!incomingRecvDateStr || !existingUsedDateStr || incomingRecvDateStr <= existingUsedDateStr)
      );

      const resolvedStatus = preserveManualUsedState
        ? 'used'
        : (item.lifecycle_status || (item.status && item.status !== 'VALID' ? item.status : 'in_stock'));

      const processedUnit = {
        id: existingUnit?.id || (options?.isFixablySync ? `unit-fixably-${validatedSerial}` : `unit-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`),
        part_id: part.id || `part-${part.part_number}`,
        part_number: part.part_number,
        description: part.description || rawDesc || existingUnit?.description || '',
        serial_number: validatedSerial,
        raw_serial: isSyntheticSerial ? '' : (item.raw_serial || item.raw_serial_number || cleanSerial),
        raw_serial_number: isSyntheticSerial ? '' : (item.raw_serial_number || item.raw_serial || cleanSerial),
        display_serial: isSyntheticSerial ? 'Non-Serialized' : (item.display_serial || cleanSerial),
        is_unserialized: isSyntheticSerial,
        is_fixably_synced: Boolean(options?.isFixablySync || item.is_fixably_synced),
        source: hasExistingManualAttribution ? (existingUnit.source || 'manual_pmg_record') : (options?.isFixablySync ? 'fixably_inventory_value' : (item.source || 'scan_in')),
        stock_name: item.originalStockName || item.stockName || item.stock_name || existingUnit?.stock_name || null,
        stock_type: item.stockType || item.stock_type || existingUnit?.stock_type || null,
        imei: item.imei || existingUnit?.imei || null,
        intake_assignment: effectiveAssignment,
        notes: preserveManualUsedState ? (existingUnit.notes || effectiveNotes) : effectiveNotes,
        current_site_id: itemSiteId,
        site_code: itemSiteCode,
        site_name: itemSiteName,
        po_id: assignedPoId || existingUnit?.po_id || null,
        status: resolvedStatus,
        used_at: preserveManualUsedState ? existingUnit.used_at : (item.dateUsed || item.used_at || (item.lifecycle_status === 'used' ? nowIso : null)),
        dateUsed: preserveManualUsedState ? (existingUnit.dateUsed || existingUsedDateStr || null) : (item.dateUsed || null),
        used_by_id: preserveManualUsedState ? (existingUnit.used_by_id || existingUnit.recorded_by_id || null) : (existingUnit?.used_by_id || null),
        used_by_name: preserveManualUsedState ? (existingUnit.used_by_name || existingUnit.recorded_by_name || null) : (existingUnit?.used_by_name || null),
        recorded_by_id: hasExistingManualAttribution ? (existingUnit.recorded_by_id || existingUnit.used_by_id || existingUnit.received_by_id || null) : (existingUnit?.recorded_by_id || null),
        recorded_by_name: hasExistingManualAttribution ? (existingUnit.recorded_by_name || existingUnit.used_by_name || existingUnit.received_by || null) : (existingUnit?.recorded_by_name || null),
        recorded_by_role: existingUnit?.recorded_by_role || null,
        recorded_at: existingUnit?.recorded_at || null,
        is_manual_pmg_record: Boolean(existingUnit?.is_manual_pmg_record || hasExistingManualAttribution),
        manual_entry_type: existingUnit?.manual_entry_type || (hasExistingManualAttribution ? 'stock_in' : null),
        inv_value_verification_status: options?.isFixablySync
          ? (manualStockReconciliation?.verificationBySerial?.get(validatedSerial)?.status ||
              (hasExistingManualAttribution ? VERIFICATION_STATUS.VERIFIED_MATCH : VERIFICATION_STATUS.IMPORT_ONLY))
          : (existingUnit?.inv_value_verification_status || (!isItemDc ? VERIFICATION_STATUS.PENDING : null)),
        inv_value_verification_diff: options?.isFixablySync
          ? (manualStockReconciliation?.verificationBySerial?.get(validatedSerial)?.diff || null)
          : (existingUnit?.inv_value_verification_diff || null),
        inv_value_verified_at: options?.isFixablySync ? nowIso : (existingUnit?.inv_value_verified_at || null),
        work_order_number: preserveManualUsedState ? (existingUnit.work_order_number || null) : (item.workOrderNumber || item.work_order_number || null),
        repair_type: preserveManualUsedState ? (existingUnit.repair_type || null) : (item.repair_type || null),
        usage_notes: preserveManualUsedState ? (existingUnit.usage_notes || null) : (item.usage_notes || (item.lifecycle_status === 'used' ? item.remarks : null)),
        outtake_at: item.dateOuttake || item.outtake_at || (item.lifecycle_status === 'outtake' ? nowIso : null),
        outtake_reason: item.outtake_reason || (item.lifecycle_status === 'outtake' ? item.remarks : null),
        transferred_at: item.dateTransferred || item.transferred_at || (item.lifecycle_status === 'transferred' ? nowIso : null),
        transfer_slip_number: item.transferSlipNumber || item.transfer_slip_number || null,
        transferred_to_site_code: item.targetSiteCode || item.transferred_to_site_code || null,
        box_number: item.boxNumber || item.box_number || existingUnit?.box_number || 1,
        received_at: item.dateReceived || item.lastReceivedDate || item.received_at || existingUnit?.received_at || nowIso,
        received_by: hasExistingManualAttribution
          ? (existingUnit.recorded_by_name || existingUnit.used_by_name || existingUnit.received_by)
          : (currentUser?.fullName || (isItemDc ? 'Warehouse Staff (Import)' : 'Branch Staff')),
        received_by_id: hasExistingManualAttribution
          ? (existingUnit.recorded_by_id || existingUnit.used_by_id || existingUnit.received_by_id || null)
          : (currentUser?.id || null),
        added_by_user_id: hasExistingManualAttribution
          ? (existingUnit.added_by_user_id || existingUnit.recorded_by_id || existingUnit.used_by_id || existingUnit.received_by_id || null)
          : (currentUser?.id || null),
        created_by_site_id: existingUnit?.created_by_site_id || itemSiteId,
        stocking_price: resolvedStockingPrice,
        current_owner: isItemDc ? 'DC_MSPI-OWNED' : (item.current_owner || item.currentOwner || existingUnit?.current_owner || null),
        movement_history: sanitizeMovementHistory(item.movement_history || item.movementHistory || existingUnit?.movement_history || null, {
          ...existingUnit,
          ...item,
          site_code: itemSiteCode
        }),
        transfer_count: item.transfer_count ?? item.transferCount ?? existingUnit?.transfer_count ?? 0,
        latest_transfer_date: item.latest_transfer_date || item.latestTransfer?.receivedDate || existingUnit?.latest_transfer_date || null,
        is_summary_only: Boolean(item.summary_only),
        updated_at: item.updated_at || nowIso
      };

      newUnits.push(processedUnit);

      if (assignedPoId) {
        if (!poMap.has(assignedPoId)) {
          poMap.set(assignedPoId, new Map());
        }
        const pnMap = poMap.get(assignedPoId);
        pnMap.set(cleanPN, (pnMap.get(cleanPN) || 0) + 1);
      }

      newLogs.push({
        id: `log-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
        scan_type: 'RECEIVE_IN_BATCH',
        part_number: cleanPN,
        serial_number: cleanSerial,
        site_id: itemSiteId,
        site_code: itemSiteCode,
        site_name: itemSiteName,
        user_name: currentUser?.fullName || 'Warehouse Staff (Import)',
        is_valid: true,
        error_message: null,
        created_at: processedUnit.received_at || item.dateReceived || item.lastReceivedDate || item.received_at || nowIso
      });
    }

    if (newUnits.length === 0) {
      return { success: false, error: 'No valid units found to import' };
    }

    // Permanently record all spreadsheet scan-in batches across all sites & transaction types (excluding Fixably sync snapshots)
    if (!options?.isFixablySync) {
      try {
        const batchAuditRecs = newUnits.map(u => {
          const siteCode = u.site_code || (isDcAuditSite(u.site_code, u.current_site_id) ? 'DC-MDC' : 'BRANCH');
          return buildScanInAuditRecord(u, {
            originSite: u.previous_site_code || (String(u.intake_assignment || '').toUpperCase().includes('TRANSFER') ? 'Inter-Site Transfer' : 'Supplier / Inbound'),
            receivingSiteCode: siteCode,
            receivingSiteName: u.site_name || (siteCode === 'DC-MDC' ? 'Distribution Center (DC-MDC)' : siteCode),
            referenceNumber: u.po_number || u.id || 'BATCH-IMPORT',
            intakeMethod: 'Spreadsheet Import',
            recordSource: 'scan_in'
          });
        });
        if (batchAuditRecs.length > 0) {
          appendScanInAuditRecords(batchAuditRecs, {
            userName: currentUser?.fullName || 'Warehouse Staff (Import)'
          }).catch(() => {});
        }
      } catch (e) {}
    }

    if (newlyCreatedParts.length > 0 && setParts) {
      setParts(currentParts);
    }

    const isDcUnitMatch = (item) => {
      const sId = String(item?.current_site_id || '').toLowerCase();
      const sCode = String(item?.site_code || '').toUpperCase();
      return sId === 'site-dc' || (canonicalDcSite?.id && String(canonicalDcSite.id).toLowerCase() === sId) || sCode === 'DC-MDC' || sCode === 'DC';
    };
    const isTerminalLifecycle = (item) => {
      const st = String(item?.status || '').toLowerCase();
      return st === 'used' || st === 'packed' || st === 'shipped' || st === 'dispatched' || Boolean(item?.used_at);
    };
    const dcNewUnits = newUnits.filter(isDcUnitMatch);
    const shouldReplaceBranch = Boolean(options?.replaceExistingBranchStock ?? isMultiSite);
    const shouldReplaceDc = Boolean(options?.replaceExistingDcStock);

    const buildReconciledPool = (prevList) => {
      let baseUnits = Array.isArray(prevList) ? prevList : [];
      if (shouldReplaceBranch || shouldReplaceDc) {
        baseUnits = baseUnits.filter(item => {
          if (isTerminalLifecycle(item) || isProtectedCtsUnit(item)) return true;
          const unitIsDc = isDcUnitMatch(item);
          if (unitIsDc && shouldReplaceDc) return false;
          if (!unitIsDc && shouldReplaceBranch) return false;
          return true;
        });
      }

      const serialsToImport = new Set(newUnits.map(u => String(u.serial_number || '').toUpperCase()));
      const untouchedUnits = baseUnits.filter(u => {
        if (options?.isFixablySync && isProtectedCtsUnit(u)) return true;
        const s = String(u.serial_number || '').trim().toUpperCase();
        if (!s || s === 'N/A') return true;
        return !serialsToImport.has(s);
      });
      if (options?.isFixablySync && localCtsBackup.length > 0) {
        const presentKeys = new Set(untouchedUnits.map(u => {
          const s = String(u?.serial_number || '').trim().toUpperCase();
          return (s && s !== 'N/A') ? s : (u?.id ? `ID:${u.id}` : '');
        }).filter(Boolean));
        localCtsBackup.forEach(ctsU => {
          const s = String(ctsU?.serial_number || '').trim().toUpperCase();
          const k = (s && s !== 'N/A') ? s : (ctsU?.id ? `ID:${ctsU.id}` : '');
          if (k && !presentKeys.has(k)) {
            presentKeys.add(k);
            untouchedUnits.push(ctsU);
          }
        });
      }
      return [...untouchedUnits, ...newUnits];
    };

    let reconciledPoolSnapshot = buildReconciledPool(inventoryUnits);
    setInventoryUnits(prev => {
      const updated = buildReconciledPool(prev);
      reconciledPoolSnapshot = updated;
      const nowIso = new Date().toISOString();
      dbStorage.setItem('mdc_inventory', updated, { skipLocalStorage: true });
      dbStorage.setItem('mdc_live_dc_inventory_units', updated, { skipLocalStorage: true });
      dbStorage.setItem('mdc_live_inventory_updated_at', nowIso);
      const branchOnly = updated.filter(item => !isDcUnitMatch(item));
      if (branchOnly.length > 0) {
        dbStorage.setItem('mdc_branch_inventory_units', branchOnly, { skipLocalStorage: true });
        try { localStorage.setItem('mdc_branch_inventory_updated_at', nowIso); } catch (e) {}
        dbStorage.setItem('mdc_branch_inventory_updated_at', nowIso);
      }
      setTimeout(() => {
        try {
          localStorage.removeItem('mdc_is_cleared');
          saveInventoryToLocalStorage(updated);
          localStorage.removeItem('mdc_recent_scans');
        } catch (e) {
          console.warn('LocalStorage batch save error:', e);
        }
      }, 0);
      return updated;
    });

    // Synchronize Fixably DC Snapshot Batch into DC Stock Records (Receive Scan-In -> DC Stock Records)
    if (options?.isFixablySync && dcNewUnits.length > 0 && setDcIntakeRecords) {
      try {
        const snapshotDateIso = new Date().toISOString();
        const fixablyDcRecord = {
          id: 'INTAKE-DIRECT-FIXABLY-DC',
          record_name: `Fixably Inventory Value — Central DC Stock (${dcNewUnits.length.toLocaleString()} units)`,
          intake_date: snapshotDateIso,
          po_number: null,
          po_id: null,
          supplier: 'Fixably Daily Inventory Value Sync',
          received_by: currentUser?.fullName || 'Super Admin',
          received_by_id: currentUser?.id || null,
          site_id: canonicalDcSite?.id || 'site-dc',
          site_code: 'DC-MDC',
          site_name: canonicalDcSite?.name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
          total_units: dcNewUnits.length,
          items: dcNewUnits.map(u => ({
            id: u.id,
            part_id: u.part_id,
            part_number: u.part_number,
            description: u.description,
            serial_number: u.serial_number,
            intake_assignment: u.intake_assignment || 'MDC - Forecasting',
            stocking_price: u.stocking_price || 99,
            received_at: u.received_at || snapshotDateIso,
            status: 'in_stock',
            is_fixably_synced: true,
            source: 'fixably_inventory_value'
          })),
          notes: options?.sourceFileName
            ? `Synced from Fixably Unified Ingestion (${options.sourceFileName})`
            : 'Synced from Fixably Inventory Value CSV',
          updated_at: snapshotDateIso
        };

        let nextIntakeRecords = [];
        setDcIntakeRecords(prev => {
          const filteredPrev = (prev || []).filter(r => r?.id !== 'INTAKE-DIRECT-FIXABLY-DC');
          nextIntakeRecords = [fixablyDcRecord, ...filteredPrev];
          try {
            localStorage.setItem('mdc_dc_intake_records', JSON.stringify(nextIntakeRecords));
          } catch (e) {}
          dbStorage.setItem('mdc_dc_intake_records', nextIntakeRecords);
          return nextIntakeRecords;
        });

        if (supabase) {
          const formattedRow = formatDcIntakeRecordForDb(fixablyDcRecord, currentUser);
          if (formattedRow) {
            supabase.from('dc_intake_records').upsert(formattedRow, { onConflict: 'id' }).then(() => {}).catch(() => {});
          }
          queuedSavedRecordsUpsert({
            id: 'master_dc_intakes_registry',
            record_type: 'intake_registry',
            period_label: 'Master DC Intakes Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { records: nextIntakeRecords },
            updated_at: snapshotDateIso
          }, { debounceMs: 500 });
        }
      } catch (intakeSyncErr) {
        console.warn('Fixably DC Stock Records batch sync notice:', intakeSyncErr?.message || intakeSyncErr);
      }
    }

    // Reset cleared site timestamps for imported sites so units are visible immediately and persist across sync
    try {
      const localClearedSites = JSON.parse(localStorage.getItem('mdc_cleared_site_timestamps') || '{}');
      const updatedClearedSites = { ...localClearedSites };
      if (isMultiSite || resolvedSiteId === 'ALL') {
        delete updatedClearedSites['ALL_BRANCHES'];
        delete updatedClearedSites['ENTIRE_SYSTEM'];
      }
      if (dcNewUnits.length > 0) {
        ['site-dc', 'SITE-DC', 'DC', 'dc', 'DC-MDC', 'dc-mdc', canonicalDcSite?.id, String(canonicalDcSite?.id || '').toLowerCase(), String(canonicalDcSite?.id || '').toUpperCase()].forEach(k => {
          if (k) delete updatedClearedSites[k];
        });
      }
      newUnits.forEach(u => {
        const sId = String(u.current_site_id || '').trim();
        const sCode = String(u.site_code || '').trim();
        const cleanCode = sCode.replace(/^(ASP|APP)\s+/i, '');
        [sId, sId.toLowerCase(), sId.toUpperCase(), sCode, sCode.toLowerCase(), sCode.toUpperCase(), cleanCode, cleanCode.toLowerCase(), cleanCode.toUpperCase()].forEach(k => {
          if (k) delete updatedClearedSites[k];
        });
      });
      localStorage.setItem('mdc_cleared_site_timestamps', JSON.stringify(updatedClearedSites));
      dbStorage.setItem('mdc_cleared_site_timestamps', updatedClearedSites);

      if (supabase) {
        await runWithTimeout(
          queuedSavedRecordsUpsert({
            id: 'cleared_sites_registry',
            record_type: 'cleared_sites',
            period_label: 'Cleared Sites Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { clearedSites: updatedClearedSites },
            updated_at: new Date().toISOString()
          }, { debounceMs: 0, immediate: true }),
          10000,
          'cleared_sites_registry upsert'
        );
      }
    } catch (e) {}

    const importedSerials = newUnits.map(u => String(u.serial_number || '').trim().toUpperCase()).filter(Boolean);
    if (importedSerials.length > 0) {
      await runWithTimeout(unmarkDeletedSerials(importedSerials, { immediate: true }), 10000, 'unmarkDeletedSerials');
    }

    if (options?.onProgress) {
      options.onProgress({
        stage: 'Synchronizing with cloud database...',
        detail: 'Saving inventory records to database',
        percent: 85,
        current: newUnits.length,
        total: itemsList.length
      });
      await new Promise(r => setTimeout(r, 0));
    }

    await runWithTimeout(
      saveUnitsToSupabase(newUnits, {
        immediate: true,
        skipBroadcast: true,
        isFixablySync: Boolean(options?.isFixablySync),
        replaceExistingBranchStock: shouldReplaceBranch,
        replaceExistingDcStock: shouldReplaceDc,
        onProgress: options?.onProgress
      }),
      25000,
      'saveUnitsToSupabase'
    );
    await runWithTimeout(flushSavedRecordsQueue(), 10000, 'flushSavedRecordsQueue');
    if (setCloudSyncStatus) {
      setCloudSyncStatus(prev => ({ ...prev, isSaving: false, lastSaved: new Date() }));
    }

    // Immediately notify peer clients (PMG branch portals and other admin tabs) once with a single coalesced event
    if (broadcastCloudEvent) {
      broadcastCloudEvent('INVENTORY_CACHE_INVALIDATED', {
        scope: isMultiSite ? 'ALL' : resolvedSiteCode,
        siteId: resolvedSiteId,
        siteCode: resolvedSiteCode,
        count: newUnits.length,
        timestamp: Date.now()
      });
      if (!options?.isFixablySync) {
        broadcastCloudEvent('STOCK_UPDATED', { count: newUnits.length, timestamp: Date.now() });
        broadcastCloudEvent('UNITS_IMPORTED', { count: newUnits.length, timestamp: Date.now() });
      }
    }

    if (poMap.size > 0) {
      setPurchaseOrders(prev => {
        const nextOrders = prev.map(po => {
          if (poMap.has(po.id)) {
            const pnIncrements = poMap.get(po.id);
            const updatedItems = po.items.map(it => {
              const inc = pnIncrements.get(it.part_number.toUpperCase()) || 0;
              if (inc > 0) {
                return { ...it, quantity_received: it.quantity_received + inc };
              }
              return it;
            });
            const allReceived = updatedItems.every(it => it.quantity_received >= it.quantity_ordered);
            return {
              ...po,
              items: updatedItems,
              status: allReceived ? 'received' : 'partially_received'
            };
          }
          return po;
        });
        persistPurchaseOrders(nextOrders);
        return nextOrders;
      });
    }

    if (newLogs.length > 0) {
      setScanLogs(prev => {
        const updated = [...newLogs.slice(0, 100), ...(prev || [])].slice(0, 300);
        try {
          localStorage.setItem('mdc_scan_logs', JSON.stringify(updated));
          dbStorage.setItem('mdc_scan_logs', updated);
        } catch (e) {}
        return updated;
      });
    }

    barcodeAudio.playSuccess();
    const destMsg = isMultiSite
      ? `across branch sites`
      : `into ${isDcDest ? 'DC Stock' : (targetSiteName || 'branch stock')}`;

    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: isMultiSite ? 'MULTI_SITE_INVENTORY_IMPORT' : 'BATCH_SCAN_INTAKE',
        category: 'INVENTORY',
        entityType: 'Inventory Unit Batch',
        entityId: `BATCH-${Date.now()}`,
        entityLabel: `${newUnits.length} parts received ${destMsg}`,
        siteId: resolvedSiteId,
        siteCode: resolvedSiteCode,
        siteName: targetSiteName || resolvedSiteCode,
        details: {
          count: newUnits.length,
          isMultiSite,
          destination: destMsg,
          sampleSerials: newUnits.slice(0, 5).map(u => u.serial_number)
        },
        user: currentUser,
        status: 'COMPLETED'
      });
    }

    showToast(`Successfully imported ${newUnits.length} parts ${destMsg}!`, 'success');
    return { success: true, count: newUnits.length, dcCount: dcNewUnits.length, units: newUnits, reconciledPool: reconciledPoolSnapshot };
  };

  const commitUnitsToStock = async (unitsList = []) => {
    let targetUnits = unitsList;
    if (!targetUnits || targetUnits.length === 0) {
      targetUnits = inventoryUnits;
    }
    if (!targetUnits || targetUnits.length === 0) {
      targetUnits = (dcIntakeRecords || []).flatMap(r => Array.isArray(r.items) ? r.items : []);
    }
    if (!targetUnits || targetUnits.length === 0) {
      showToast('No units found to add to stock', 'error');
      return { success: false, error: 'No units found' };
    }

    const nowIso = new Date().toISOString();
    const resolvedUnits = targetUnits.map(u => {
      const cleanSerial = String(u.serial_number || '').trim().toUpperCase();
      const rawPN = String(u.part_number || '').trim();
      const rawDesc = String(u.description || '').trim();
      const part = resolvePartInfo(rawPN, parts) || resolvePartInfo(rawDesc, parts);

      return {
        ...u,
        id: u.id || `unit-${cleanSerial}`,
        part_id: part?.id || u.part_id || `part-${part?.part_number || rawPN}`,
        part_number: part?.part_number || rawPN,
        description: part?.description || rawDesc || 'Service Replacement Part',
        category_id: part?.category_id || u.category_id,
        serial_number: cleanSerial,
        current_site_id: 'site-dc',
        site_code: 'DC-MDC',
        status: 'in_stock',
        box_number: 1,
        received_at: u.received_at || nowIso,
        received_by: u.received_by || currentUser?.fullName || 'Warehouse Staff',
        stocking_price: part?.stocking_price || u.stocking_price || 99,
        shipped_at: null,
        shipped_by: null
      };
    });
    const finalUnits = normalizeInventoryUnits(resolvedUnits, parts);

    let allUpdatedUnits = [];
    setInventoryUnits(prev => {
      const map = new Map((prev || []).map(u => [String(u.serial_number || '').toUpperCase(), u]));
      finalUnits.forEach(u => map.set(String(u.serial_number).toUpperCase(), u));
      allUpdatedUnits = Array.from(map.values());
      try {
        localStorage.removeItem('mdc_is_cleared');
        saveInventoryToLocalStorage(allUpdatedUnits);
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', allUpdatedUnits);
      return allUpdatedUnits;
    });

    saveUnitsToSupabase(finalUnits);
    if (broadcastCloudEvent) broadcastCloudEvent('STOCK_UPDATED', { count: finalUnits.length });

    barcodeAudio.playSuccess();
    showToast(`Successfully added ${finalUnits.length} parts to DC In-Stock! Visible for packing list creation across all accounts.`, 'success');
    return { success: true, count: finalUnits.length, units: finalUnits };
  };

  const deleteScanInUnit = async (serialOrUnit, reason = 'Inventory unit removed from stock by user') => {
    let cleanSerial = '';
    let existing = null;

    if (typeof serialOrUnit === 'object' && serialOrUnit !== null) {
      cleanSerial = String(serialOrUnit.serial_number || serialOrUnit.serialNumber || '').trim().toUpperCase();
      existing = serialOrUnit;
    } else {
      const searchKey = String(serialOrUnit || '').trim().toUpperCase();
      existing = (inventoryUnits || []).find(u =>
        String(u.serial_number || '').toUpperCase() === searchKey ||
        String(u.id || '').toUpperCase() === searchKey
      );
      cleanSerial = String(existing?.serial_number || searchKey).trim().toUpperCase();
    }

    if (!existing) {
      try {
        const localInv = readInventoryFromLocalStorage();
        existing = localInv.find(u =>
          String(u.serial_number || '').toUpperCase() === cleanSerial ||
          String(u.id || '').toUpperCase() === cleanSerial
        );
      } catch (e) {}
    }

    if (!cleanSerial) {
      return { success: false, error: 'Invalid or missing serial number' };
    }

    // Authority Rule:
    // - Superadmins & Admins can delete any unit.
    // - PMG & Site Supervisors can delete any unit belonging to their own assigned site (strictly blocked from DC or external sites).
    if (existing) {
      const uRole = String(currentUser?.role || '').trim().toLowerCase();
      const isBranchRole = (uRole === 'parts_management' || uRole === 'site_supervisor') && !currentUser?.isSuperAdmin;
      if (isBranchRole) {
        const mySiteId = String(currentUser?.siteId || currentUser?.site_id || '').trim().toLowerCase();
        const mySiteCode = String(currentUser?.siteCode || currentUser?.site_code || '').trim().toUpperCase();
        const unitSiteId = String(existing.current_site_id || existing.site_id || '').trim().toLowerCase();
        const unitSiteCode = String(existing.site_code || '').trim().toUpperCase();
        const isDcUnit = unitSiteId === 'site-dc' || unitSiteCode === 'DC-MDC' || unitSiteCode === 'DC';
        const isOwnSite = !isDcUnit && ((mySiteId && unitSiteId === mySiteId) || (mySiteCode && unitSiteCode === mySiteCode));
        if (!isOwnSite) {
          showToast('Permission Denied: You can only delete stock records belonging to your own assigned site.', 'error');
          return { success: false, error: 'Permission Denied: External or DC site stock cannot be deleted.' };
        }
      } else if (!canUserDeleteRecord(existing, currentUser)) {
        const creatorName = existing.received_by_name || existing.received_by || existing.saved_by_name || 'the original user';
        showToast(`Permission Denied: Only ${creatorName} can delete this stock part.`, 'error');
        return { success: false, error: `Permission Denied: Only ${creatorName} can delete this part.` };
      }
    }

    // Permanently record deletion inside the immutable Scan-In Permanent Audit Trail
    try {
      const delActor = currentUser?.fullName || currentUser?.email || 'User';
      const delSiteObj = (sites || []).find(
        (s) => s.id === existing?.current_site_id || s.code === existing?.site_code
      );
      const delAuditRec = buildScanInAuditRecord(
        existing || { serial_number: cleanSerial, part_number: 'UNKNOWN', description: 'Removed Inventory Unit' },
        {
          classification: 'Stock Record Deleted',
          originSite: delSiteObj?.code || existing?.site_code || 'Branch',
          receivingSiteCode: delSiteObj?.code || existing?.site_code || 'DC-MDC',
          receivingSiteName: delSiteObj?.name || existing?.site_name || existing?.site_code || 'Branch',
          referenceNumber: `DEL-${cleanSerial.slice(-6)}`,
          intakeMethod: 'Manual Delete',
          scannedBy: delActor,
          notes: `Deleted by ${delActor}: ${reason || 'Removed from site stock'}`,
          recordSource: 'manual_delete'
        }
      );
      appendScanInAuditRecords([delAuditRec], { userName: delActor }).catch(() => {});
    } catch (e) {}

    let updatedDeleted = [];
    try {
      const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      updatedDeleted = Array.from(new Set([...localDeleted, cleanSerial]));
      localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(updatedDeleted));
    } catch (e) {
      updatedDeleted = [cleanSerial];
    }
    dbStorage.setItem('mdc_deleted_unit_serials', updatedDeleted);

    if (logDeletionAudit) {
      // Run audit log persistence asynchronously so 3 sequential cloud audit calls
      // never block the Delete button or freeze the confirmation modal.
      Promise.resolve(logDeletionAudit({
        entityType: 'Inventory Unit',
        entityId: cleanSerial,
        entityLabel: existing?.part_number
          ? `${existing.part_number} — ${existing.description || 'Apple Service Part'}`
          : `Unit Serial ${cleanSerial}`,
        summary: {
          partNumber: existing?.part_number || 'N/A',
          serialNumber: cleanSerial,
          siteCode: existing?.site_code || existing?.site_name || 'DC',
          intakeAssignment: existing?.intake_assignment || 'DC Stock',
          poNumber: existing?.po_number || 'N/A'
        },
        reason: reason || 'Inventory unit removed from stock by user'
      })).catch((auditErr) => {
        console.warn('[useInventory] Background deletion audit log warning:', auditErr?.message || auditErr);
      });
    }

    let nextUnits = [];
    setInventoryUnits(prev => {
      nextUnits = (prev || []).filter(u =>
        String(u.serial_number || '').toUpperCase() !== cleanSerial &&
        (!existing?.id || u.id !== existing.id)
      );
      try {
        saveInventoryToLocalStorage(nextUnits);
        localStorage.removeItem('mdc_recent_scans');
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', nextUnits);
      if (isProtectedCtsUnit(existing)) {
        persistCtsRegistry(nextUnits, { immediate: true });
      }
      return nextUnits;
    });

    // Also purge the deleted serial from the raw DB IndexedDB cache immediately so
    // an immediate browser refresh never resurrects the unit before delta sync finishes.
    dbStorage.getItem('mdc_raw_db_inventory_units').then((rawCached) => {
      if (Array.isArray(rawCached) && rawCached.length > 0) {
        const filteredRaw = rawCached.filter(u =>
          String(u?.serial_number || '').toUpperCase() !== cleanSerial &&
          (!existing?.id || u?.id !== existing.id)
        );
        if (filteredRaw.length !== rawCached.length) {
          dbStorage.setItem('mdc_raw_db_inventory_units', filteredRaw, { skipLocalStorage: true });
        }
      }
    }).catch(() => {});

    let updatedRecords = [];
    const recordsToUpdateInDb = [];
    if (setDcIntakeRecords) {
      setDcIntakeRecords(prev => {
        updatedRecords = (prev || []).map(rec => {
          if (Array.isArray(rec.items) && rec.items.some(it => String(it.serial_number || '').toUpperCase() === cleanSerial)) {
            const filteredItems = rec.items.filter(it => String(it.serial_number || '').toUpperCase() !== cleanSerial);
            const updatedRec = {
              ...rec,
              items: filteredItems,
              total_units: filteredItems.length,
              updated_at: new Date().toISOString()
            };
            recordsToUpdateInDb.push(updatedRec);
            return updatedRec;
          }
          return rec;
        });
        try {
          localStorage.setItem('mdc_dc_intake_records', JSON.stringify(updatedRecords));
        } catch (e) {}
        dbStorage.setItem('mdc_dc_intake_records', updatedRecords);
        return updatedRecords;
      });
    }

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));

      // 1. Primary fast DB deletion on inventory_units (awaited with a short 4s ceiling so
      // the Delete button shows instant progress and confirms DB removal cleanly without hanging).
      const primaryDbDelete = (async () => {
        const nowIso = new Date().toISOString();
        try {
          const { error: softDelErr } = await supabase
            .from('inventory_units')
            .update({ is_deleted: true, status: 'deleted', updated_at: nowIso })
            .eq('serial_number', cleanSerial);
          if (softDelErr && (softDelErr.code === '22P02' || /enum|inventory_status/i.test(softDelErr.message || ''))) {
            await supabase
              .from('inventory_units')
              .update({ is_deleted: true, updated_at: nowIso })
              .eq('serial_number', cleanSerial);
          }
        } catch (e) {}

        const hardDeleteTasks = [
          Promise.resolve(supabase.from('inventory_units').delete().eq('serial_number', cleanSerial)).catch(() => {})
        ];
        if (existing?.id && isUUID(existing.id)) {
          hardDeleteTasks.push(
            Promise.resolve(supabase.from('inventory_units').delete().eq('id', existing.id)).catch(() => {})
          );
        }
        await Promise.allSettled(hardDeleteTasks);
      })();

      await Promise.race([
        primaryDbDelete,
        new Promise((resolve) => setTimeout(resolve, 4000))
      ]);

      // 2. Background snapshot & registry persistence (non-blocking for snappy UI)
      (async () => {
        try {
          const { data: reg } = await supabase.from('saved_records').select('snapshot_data').eq('id', 'deleted_unit_serials_registry').maybeSingle();
          const cloudDeleted = reg?.snapshot_data?.deletedSerials || [];
          const updatedCloudDeleted = Array.from(new Set([...cloudDeleted, ...updatedDeleted, cleanSerial]));

          const registryUpsertPromise = queuedSavedRecordsUpsert({
            id: 'deleted_unit_serials_registry',
            record_type: 'deletion_registry',
            period_label: 'Deleted Unit Serials Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { deletedSerials: updatedCloudDeleted },
            updated_at: new Date().toISOString()
          }, { immediate: true });

          dbStorage.setItem('mdc_live_dc_inventory_units', nextUnits, { skipLocalStorage: true });
          const liveInvUpsertPromise = queuedSavedRecordsUpsert({
            id: 'live_master_dc_inventory',
            record_type: 'inventory_master',
            period_label: 'Live Master DC Inventory',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { units: nextUnits },
            updated_at: new Date().toISOString()
          }, { immediate: true });

          const intakesRegistryPromise = queuedSavedRecordsUpsert({
            id: 'master_dc_intakes_registry',
            record_type: 'intake_registry',
            period_label: 'Master DC Intakes Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { records: updatedRecords },
            updated_at: new Date().toISOString()
          }, { immediate: true });

          await Promise.all([primaryDbDelete, registryUpsertPromise, liveInvUpsertPromise, intakesRegistryPromise]);

          for (const rec of recordsToUpdateInDb) {
            try {
              const formattedRow = formatDcIntakeRecordForDb(rec, currentUser);
              if (formattedRow) {
                await supabase.from('dc_intake_records').upsert(formattedRow, { onConflict: 'id' });
              }
              const rYear = new Date(rec.intake_date || new Date()).getFullYear() || new Date().getFullYear();
              const rMonth = (new Date(rec.intake_date || new Date()).getMonth() + 1) || (new Date().getMonth() + 1);
              await supabase.from('saved_records').upsert({
                id: rec.id,
                record_type: 'intake_batch',
                period_label: rec.record_name,
                period_year: rYear,
                period_month: rMonth,
                snapshot_data: rec,
                updated_at: new Date().toISOString()
              }, { onConflict: 'id' });
            } catch (e) {}
          }

          if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
          if (broadcastCloudEvent) broadcastCloudEvent('UNIT_DELETED', { serialNumber: cleanSerial });
        } catch (dbErr) {
          console.warn('Supabase delete inventory_unit notice:', dbErr.message);
          if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false }));
        }
      })();
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('UNIT_DELETED', { serialNumber: cleanSerial });
    }

    if (existing?.po_id) {
      setPurchaseOrders(prev => {
        const nextOrders = prev.map(po => {
          if (po.id === existing.po_id) {
            const updatedItems = (po.items || []).map(it => {
              if (existing?.part_number && it.part_number.toUpperCase() === existing.part_number.toUpperCase() && it.quantity_received > 0) {
                return { ...it, quantity_received: it.quantity_received - 1 };
              }
              return it;
            });
            const allReceived = updatedItems.every(it => it.quantity_received >= it.quantity_ordered);
            const anyReceived = updatedItems.some(it => it.quantity_received > 0);
            return {
              ...po,
              items: updatedItems,
              status: allReceived ? 'received' : anyReceived ? 'partially_received' : 'pending'
            };
          }
          return po;
        });
        persistPurchaseOrders(nextOrders);
        return nextOrders;
      });
    }

    if (broadcastCloudEvent) broadcastCloudEvent('STOCK_UPDATED', { serial: cleanSerial });
    logScan('DELETE_RECEIVED_UNIT', existing?.part_number || 'PART', cleanSerial, true, 'Manually deleted by operator');
    barcodeAudio.playSuccess();
    showToast(`Deleted part ${existing?.part_number || 'unit'} (${cleanSerial}) from inventory and database`, 'success');
    return { success: true };
  };

  const clearSiteParts = async ({
    siteId = null,
    siteCode = null,
    clearAllSites = false,
    clearEntireSystem = false,
    onlyInStock = false,
    reason = 'Old shipped parts cleared by user prior to multi-site inventory import'
  } = {}) => {
    // Resolve matching target site object
    const targetSite = (sites || []).find(s =>
      (siteId && (s.id === siteId || s.code === siteId)) ||
      (siteCode && (s.code === siteCode || s.id === siteCode))
    );
    const resolvedId = targetSite?.id || siteId;
    const resolvedCode = targetSite?.code || siteCode;

    const isDc = (u) => {
      const sId = String(u.current_site_id || u.site_id || u.siteId || '').toLowerCase();
      const sCode = String(u.site_code || u.siteCode || '').toUpperCase();
      return sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || (!sId && !sCode && u.is_dc);
    };

    const isMatch = (u) => {
      if (!clearEntireSystem && isProtectedCtsUnit(u)) {
        // CTS stock is permanently stored independently of site/branch clean-slate imports
        return false;
      }
      if (onlyInStock) {
        // STRICTLY preserve used, outtake, and transferred parts!
        const st = u.lifecycle_status || u.status || 'in_stock';
        if (st !== 'in_stock') return false;
      }
      if (clearEntireSystem) {
        return true;
      }
      if (clearAllSites) {
        // Exclude Central DC: Central DC stock is strictly preserved!
        return !isDc(u);
      }
      const sId = String(u.current_site_id || u.site_id || u.siteId || '');
      const sCode = String(u.site_code || u.siteCode || '');
      if (resolvedId && (sId === resolvedId || sCode === resolvedId)) return true;
      if (resolvedCode && (sCode === resolvedCode || sId === resolvedCode)) return true;
      if (targetSite && (sId === targetSite.id || sCode === targetSite.code || sId === targetSite.code || sCode === targetSite.id)) return true;
      return false;
    };

    // 1. Gather all current matching units
    const currentUnits = Array.isArray(inventoryUnits) ? inventoryUnits : [];
    const unitsToClear = currentUnits.filter(isMatch);

    let localUnits = [];
    try {
      localUnits = readInventoryFromLocalStorage();
    } catch (e) {}
    const unitsToClearIds = new Set(unitsToClear.map(u => u.id).filter(Boolean));
    const unitsToClearSerials = new Set(unitsToClear.map(u => u.serial_number ? String(u.serial_number).trim().toUpperCase() : null).filter(Boolean));
    const extraLocal = Array.isArray(localUnits)
      ? localUnits.filter(u => isMatch(u) && !unitsToClearIds.has(u.id) && (!u.serial_number || !unitsToClearSerials.has(String(u.serial_number).trim().toUpperCase())))
      : [];
    const allClearedUnits = [...unitsToClear, ...extraLocal];

    // 2. CRITICAL: Harvest ALL serial numbers from completed/historical shipments matching the target site(s)
    // As per user policy: Shipment records themselves (manifests, dispatches, tracking) remain 100% intact!
    // But all their serials are registered so reconcileUnitsWithPackedDrafts will never resurrect them into site inventory.
    let allShipments = [];
    if (typeof getShipments === 'function') {
      try {
        const liveSh = getShipments();
        if (Array.isArray(liveSh)) allShipments = liveSh;
      } catch (e) {}
    }
    if (!allShipments.length && typeof window !== 'undefined') {
      try {
        const savedSh = localStorage.getItem('mdc_shipments');
        if (savedSh) {
          const parsed = JSON.parse(savedSh);
          if (Array.isArray(parsed)) allShipments = parsed;
        }
      } catch (e) {}
    }

    const shipmentSerials = [];
    if (!onlyInStock) {
      allShipments.forEach(sh => {
        if (!sh || !Array.isArray(sh.items)) return;
        const shSiteId = String(sh.site_id || sh.siteId || sh.destination_site_id || sh.target_site_id || sh.destinationSiteId || '');
        const shSiteCode = String(sh.site_code || sh.siteCode || sh.destination_site_code || sh.targetSiteCode || sh.destination || '');
        const isShDc = shSiteId === 'site-dc' || shSiteCode === 'DC-MDC' || shSiteCode === 'DC';

        let isShipmentTarget = false;
        if (clearEntireSystem) {
          isShipmentTarget = true;
        } else if (clearAllSites) {
          isShipmentTarget = !isShDc;
        } else {
          if (resolvedId && (shSiteId === resolvedId || shSiteCode === resolvedId)) isShipmentTarget = true;
          if (resolvedCode && (shSiteCode === resolvedCode || shSiteId === resolvedCode)) isShipmentTarget = true;
          if (targetSite && (shSiteId === targetSite.id || shSiteCode === targetSite.code || shSiteId === targetSite.code || shSiteCode === targetSite.id)) isShipmentTarget = true;
          const shClean = shSiteCode.toUpperCase().replace(/^(ASP|APP)\s+/, '');
          const targetClean = String(resolvedCode || targetSite?.code || '').toUpperCase().replace(/^(ASP|APP)\s+/, '');
          if (targetClean && shClean && targetClean === shClean) isShipmentTarget = true;
        }

        if (isShipmentTarget) {
          sh.items.forEach(it => {
            const s = String(it.serial_number || it.serialNumber || (typeof it === 'string' ? it : '')).trim().toUpperCase();
            if (s) shipmentSerials.push(s);
          });
        }
      });
    }

    const clearedSerials = Array.from(new Set([
      ...allClearedUnits.map(u => String(u.serial_number || '').trim().toUpperCase()),
      ...shipmentSerials
    ].filter(Boolean)));

    const clearedUnitIds = Array.from(new Set(
      allClearedUnits
        .map(u => u.id)
        .filter(id => id && isUUID(id))
    ));

    // 3. Add to deleted unit serials registry in local storage
    let updatedDeleted = [];
    try {
      const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      updatedDeleted = Array.from(new Set([...localDeleted, ...clearedSerials]));
      localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(updatedDeleted));
    } catch (e) {
      updatedDeleted = [...clearedSerials];
    }
    dbStorage.setItem('mdc_deleted_unit_serials', updatedDeleted);

    // 4. Record cleared site timestamp only during full clean slates (NEVER on routine stock-on-hand synchronization)
    const nowIso = new Date().toISOString();
    let updatedClearedSites = {};
    if (!onlyInStock) {
      try {
        const localClearedSites = JSON.parse(localStorage.getItem('mdc_cleared_site_timestamps') || '{}');
        updatedClearedSites = { ...localClearedSites };
      } catch (e) {}

      if (clearEntireSystem) {
        updatedClearedSites['ENTIRE_SYSTEM'] = nowIso;
        updatedClearedSites['ALL_BRANCHES'] = nowIso;
        (sites || []).forEach(s => {
          if (s.id) updatedClearedSites[s.id] = nowIso;
          if (s.code) updatedClearedSites[s.code] = nowIso;
        });
      } else if (clearAllSites) {
        updatedClearedSites['ALL_BRANCHES'] = nowIso;
        (sites || []).forEach(s => {
          const isBranch = s.id !== 'site-dc' && s.code !== 'DC-MDC' && s.code !== 'DC' && !s.is_dc;
          if (isBranch) {
            if (s.id) updatedClearedSites[s.id] = nowIso;
            if (s.code) updatedClearedSites[s.code] = nowIso;
          }
        });
      } else {
        if (resolvedId) updatedClearedSites[resolvedId] = nowIso;
        if (resolvedCode) updatedClearedSites[resolvedCode] = nowIso;
        if (targetSite?.id) updatedClearedSites[targetSite.id] = nowIso;
        if (targetSite?.code) updatedClearedSites[targetSite.code] = nowIso;
      }
      try {
        localStorage.setItem('mdc_cleared_site_timestamps', JSON.stringify(updatedClearedSites));
      } catch (e) {}
      dbStorage.setItem('mdc_cleared_site_timestamps', updatedClearedSites);
    }

    // 5. Update inventoryUnits state
    const nextUnits = currentUnits.filter(u => !isMatch(u));
    setInventoryUnits(nextUnits);
    const remainingBranchUnits = nextUnits.filter(u => !isDc(u));
    try {
      saveInventoryToLocalStorage(nextUnits);
      localStorage.removeItem('mdc_recent_scans');
      localStorage.setItem('mdc_branch_inventory_units', JSON.stringify(remainingBranchUnits));
    } catch (e) {}
    dbStorage.setItem('mdc_inventory', nextUnits);
    dbStorage.setItem('mdc_live_dc_inventory_units', nextUnits, { skipLocalStorage: true });
    dbStorage.removeItem('mdc_raw_db_inventory_units');
    dbStorage.setItem('mdc_branch_inventory_units', remainingBranchUnits);

    // 6. Cloud deletion and registry sync
    if (supabase) {
      (async () => {
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
        try {
          // Cloud deleted serials registry
          const { data: reg } = await supabase.from('saved_records').select('snapshot_data').eq('id', 'deleted_unit_serials_registry').maybeSingle();
          const cloudDeleted = reg?.snapshot_data?.deletedSerials || [];
          const updatedCloudDeleted = Array.from(new Set([...cloudDeleted, ...updatedDeleted]));

          queuedSavedRecordsUpsert({
            id: 'deleted_unit_serials_registry',
            record_type: 'deletion_registry',
            period_label: 'Deleted Unit Serials Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { deletedSerials: updatedCloudDeleted },
            updated_at: new Date().toISOString()
          }, { debounceMs: 500 });

          // Cloud cleared sites registry
          const { data: csReg } = await supabase.from('saved_records').select('snapshot_data').eq('id', 'cleared_sites_registry').maybeSingle();
          const cloudClearedSites = csReg?.snapshot_data?.clearedSites || {};
          const mergedCloudClearedSites = { ...cloudClearedSites, ...updatedClearedSites };

          queuedSavedRecordsUpsert({
            id: 'cleared_sites_registry',
            record_type: 'cleared_sites',
            period_label: 'Cleared Sites Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { clearedSites: mergedCloudClearedSites },
            updated_at: new Date().toISOString()
          }, { debounceMs: 500 });

          // Chunked deletion from Supabase inventory_units (batched concurrent requests)
          const CHUNK_DEL_SIZE = 250;
          for (let i = 0; i < clearedSerials.length; i += CHUNK_DEL_SIZE * 4) {
            const batchChunks = [];
            for (let b = 0; b < 4 && (i + b * CHUNK_DEL_SIZE) < clearedSerials.length; b++) {
              batchChunks.push(clearedSerials.slice(i + b * CHUNK_DEL_SIZE, i + (b + 1) * CHUNK_DEL_SIZE));
            }
            await Promise.all(batchChunks.map(async chunk => {
              try {
                await supabase.from('inventory_units').delete().in('serial_number', chunk);
              } catch (e) {}
            }));
          }
          for (let i = 0; i < clearedUnitIds.length; i += CHUNK_DEL_SIZE * 4) {
            const batchChunks = [];
            for (let b = 0; b < 4 && (i + b * CHUNK_DEL_SIZE) < clearedUnitIds.length; b++) {
              batchChunks.push(clearedUnitIds.slice(i + b * CHUNK_DEL_SIZE, i + (b + 1) * CHUNK_DEL_SIZE));
            }
            await Promise.all(batchChunks.map(async chunk => {
              try {
                await supabase.from('inventory_units').delete().in('id', chunk);
              } catch (e) {}
            }));
          }

          if (clearEntireSystem) {
            try {
              let q = supabase.from('inventory_units').delete().neq('id', '00000000-0000-0000-0000-000000000000');
              if (onlyInStock) q = q.eq('status', 'in_stock');
              await q;
            } catch (e) {}
          } else if (clearAllSites) {
            // Branch rows use Supabase site UUIDs, not the local `site-dc`
            // sentinel. Delete each configured non-DC site explicitly so
            // cleared branch inventory cannot be rehydrated on refresh.
            const branchSiteIds = (sites || [])
              .filter(site => !site.is_dc && site.code !== 'DC-MDC' && site.code !== 'DC' && site.id !== 'site-dc')
              .map(site => site.id)
              .filter(id => isUUID(id));
            for (const branchSiteId of branchSiteIds) {
              let q = supabase.from('inventory_units').delete().eq('current_site_id', branchSiteId);
              if (onlyInStock) q = q.eq('status', 'in_stock');
              const { error } = await q;
              if (error) throw error;
              try {
                let q2 = supabase.from('inventory_units').delete().eq('allocated_site_id', branchSiteId);
                if (onlyInStock) q2 = q2.eq('status', 'in_stock');
                await q2;
              } catch (e) {}
            }
          } else if (resolvedId && isUUID(resolvedId)) {
            try {
              let q = supabase.from('inventory_units').delete().eq('current_site_id', resolvedId);
              if (onlyInStock) q = q.eq('status', 'in_stock');
              const { error } = await q;
              if (error) throw error;
              try {
                let q2 = supabase.from('inventory_units').delete().eq('allocated_site_id', resolvedId);
                if (onlyInStock) q2 = q2.eq('status', 'in_stock');
                await q2;
              } catch (e) {}
            } catch (e) {}
          }

          // Replace the shared snapshots immediately. The debounced queue
          // below is eventually consistent, but a refresh during its delay
          // could overlay a stale branch row back into the UI.
          const snapshotBase = {
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            period_week: 1,
            updated_at: new Date().toISOString()
          };
          const { error: liveSnapshotError } = await supabase.from('saved_records').upsert({
            id: 'live_master_dc_inventory',
            record_type: 'inventory_master',
            period_label: 'Live Master DC Inventory',
            ...snapshotBase,
            snapshot_data: { units: nextUnits }
          }, { onConflict: 'id' });
          if (liveSnapshotError) throw liveSnapshotError;

          const remainingBranchUnits = nextUnits.filter(u => !isDc(u));
          const { error: branchSnapshotError } = await supabase.from('saved_records').upsert({
            id: 'master_branch_inventory_registry',
            record_type: 'branch_inventory',
            period_label: 'Master Retail Branch Inventory',
            ...snapshotBase,
            snapshot_data: { units: remainingBranchUnits }
          }, { onConflict: 'id' });
          if (branchSnapshotError) throw branchSnapshotError;

          // Update live_master_dc_inventory snapshot
          queuedSavedRecordsUpsert({
            id: 'live_master_dc_inventory',
            record_type: 'inventory_master',
            period_label: 'Live Master DC Inventory',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: { units: nextUnits },
            updated_at: new Date().toISOString()
          }, { debounceMs: 800 });

          // Update master_branch_inventory_registry snapshot for retail branches
          queuedSavedRecordsUpsert({
            id: 'master_branch_inventory_registry',
            record_type: 'branch_inventory',
            period_label: 'Master Retail Branch Inventory',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            period_week: 1,
            notes: 'Master In-Stock multi-site inventory across all MobileCare ASP service points',
            saved_by_name: currentUser?.fullName || 'Warehouse Staff',
            snapshot_data: { units: remainingBranchUnits },
            updated_at: new Date().toISOString()
          }, { debounceMs: 800 });

        } catch (dbErr) {
          console.warn('Supabase clear site parts notice:', dbErr.message);
        } finally {
          if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false }));
        }
      })();
    }

    // 7. Audit Logging
    const targetLabel = clearEntireSystem
      ? 'Entire System (All Sites + Central DC)'
      : clearAllSites
        ? 'All Retail Branches'
        : (resolvedCode || resolvedId || 'Site');

    if (logDeletionAudit) {
      await logDeletionAudit({
        entityType: 'Site Inventory Purge',
        entityId: clearEntireSystem ? 'ENTIRE_SYSTEM' : (clearAllSites ? 'ALL_BRANCH_SITES' : (resolvedCode || resolvedId)),
        entityLabel: `Cleared all parts for ${targetLabel}`,
        summary: {
          clearedCount: allClearedUnits.length,
          targetSites: clearEntireSystem ? 'ENTIRE_SYSTEM' : (clearAllSites ? 'ALL_SITES' : targetLabel),
          serialsCount: clearedSerials.length,
          actionUser: currentUser?.fullName || currentUser?.email || 'Staff'
        },
        reason: reason
      });
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('SITE_PARTS_CLEARED', {
        siteId: resolvedId,
        siteCode: resolvedCode,
        clearAllSites,
        clearEntireSystem,
        count: allClearedUnits.length,
        serials: clearedSerials,
        clearedSites: updatedClearedSites
      });
    }
    barcodeAudio.playSuccess();
    const countMsg = allClearedUnits.length;
    showToast(`Successfully cleared ${countMsg} parts from ${targetLabel}. Ready for fresh Excel import.`, 'success');
    return { success: true, count: countMsg, serials: clearedSerials, targetLabel };
  };

  // Supabase Quota Defense: Debounced batch upsert buffer for scanning operations
  const pendingPackUpsertBufferRef = useRef(new Map());
  const packUpsertTimerRef = useRef(null);

  const flushPackUpserts = useCallback(async () => {
    if (packUpsertTimerRef.current) {
      clearTimeout(packUpsertTimerRef.current);
      packUpsertTimerRef.current = null;
    }
    if (!supabase || pendingPackUpsertBufferRef.current.size === 0) return;

    const rows = Array.from(pendingPackUpsertBufferRef.current.values());
    pendingPackUpsertBufferRef.current.clear();

    try {
      await supabase
        .from('inventory_units')
        .upsert(rows, { onConflict: 'serial_number' });
    } catch (err) {
      console.warn('Debounced batch pack unit upsert note:', err.message);
    }
  }, []);

  const queuePackUpsert = useCallback((row) => {
    if (!supabase || !row || !row.serial_number) return;
    pendingPackUpsertBufferRef.current.set(row.serial_number, row);
    if (packUpsertTimerRef.current) clearTimeout(packUpsertTimerRef.current);
    packUpsertTimerRef.current = setTimeout(() => {
      flushPackUpserts();
    }, 1200);
  }, [flushPackUpserts]);

  const addScanOutUnit = ({
    shipmentId,
    siteId,
    partNumber,
    serialNumber,
    boxNumber = 1,
    allowOverride = false,
    overrideReason = null,
    previousManifestRef = null,
    previousSiteCode = null,
    fallbackUnit = null
  }) => {
    const rawSerial = String(serialNumber || '').trim().toUpperCase();
    const cleanSerial = cleanSerialNumberInput(rawSerial) || rawSerial;

    let currentUnit = (inventoryUnits || []).find(u => {
      const uRaw = String(u.serial_number || '').trim().toUpperCase();
      const uClean = cleanSerialNumberInput(uRaw);
      return uClean === cleanSerial || uRaw === rawSerial || uRaw === cleanSerial;
    });

    if (!currentUnit && allowOverride && fallbackUnit) {
      const resolvedPart = resolvePartInfo(partNumber || fallbackUnit.part_number, parts);
      currentUnit = {
        id: fallbackUnit.id || `unit-${cleanSerial}`,
        part_id: fallbackUnit.part_id || resolvedPart?.id || `part-${fallbackUnit.part_number || partNumber || 'UNKNOWN'}`,
        part_number: fallbackUnit.part_number || resolvedPart?.part_number || partNumber || 'UNKNOWN',
        description: fallbackUnit.description || resolvedPart?.description || 'Apple Genuine Part',
        serial_number: cleanSerial,
        status: 'in_stock',
        current_site_id: 'site-dc',
        site_code: 'DC-MDC'
      };
    }

    const cleanPN = String(partNumber || currentUnit?.part_number || '').trim().toUpperCase();

    if (!currentUnit) {
      barcodeAudio.playError();
      showToast(`Unit not found in stock: ${cleanSerial}`, 'error');
      logScan('PACK_OUT', cleanPN || 'UNKNOWN', cleanSerial, false, 'Unit not found in stock');
      return { success: false, error: 'Unit not found in DC stock' };
    }

    if (!allowOverride && currentUnit.status !== 'in_stock' && currentUnit.status !== 'allocated') {
      barcodeAudio.playError();
      showToast(`Unit ${cleanSerial} cannot be scanned out (Status: ${currentUnit.status})`, 'error');
      logScan('PACK_OUT', cleanPN, cleanSerial, false, `Invalid status: ${currentUnit.status}`);
      return { success: false, error: `Unit is already ${currentUnit.status}` };
    }

    const nowIso = new Date().toISOString();
    const isUnitCts =
      /\bCTS\b/i.test(String(currentUnit.intake_assignment || currentUnit.notes || '')) ||
      String(currentUnit.intake_assignment || currentUnit.notes || '').toUpperCase().includes('CONVERT TO STOCK') ||
      Boolean(currentUnit.cts_repair_id || currentUnit.cts_co_number || currentUnit.cts_ar_number || currentUnit.cts_stock_type || currentUnit.cts_origin_site);

    const itemToAdd = {
      id: currentUnit.id || `unit-${cleanSerial}`,
      part_id: currentUnit.part_id,
      part_number: currentUnit.part_number,
      description: currentUnit.cts_part_description || currentUnit.description,
      serial_number: currentUnit.serial_number,
      box_number: boxNumber,
      ...(currentUnit.intake_assignment ? { intake_assignment: currentUnit.intake_assignment } : {}),
      ...(isUnitCts ? {
        is_cts: true,
        cts_model: currentUnit.cts_model || currentUnit.iphone_model || null,
        cts_repair_id: currentUnit.cts_repair_id || null,
        cts_co_number: currentUnit.cts_co_number || null,
        cts_ar_number: currentUnit.cts_ar_number || null,
        cts_stock_type: currentUnit.cts_stock_type || null,
        cts_origin_site: currentUnit.cts_origin_site || null,
        cts_received_date: currentUnit.cts_received_date || (currentUnit.received_at ? String(currentUnit.received_at).slice(0, 10) : null),
        cts_part_description: currentUnit.cts_part_description || currentUnit.description || null
      } : {}),
      ...(allowOverride ? {
        is_override_transfer: true,
        override_reason: overrideReason || 'Returned to DC — Reassigned to New Site',
        overridden_by: currentUser?.fullName || 'Warehouse Staff',
        overridden_at: nowIso,
        previous_manifest_ref: previousManifestRef || null,
        previous_site_code: previousSiteCode || null
      } : {})
    };

    setInventoryUnits(prev => {
      let matchedInList = false;
      const updated = (prev || []).map(u => {
        const uRaw = String(u.serial_number || '').trim().toUpperCase();
        const uClean = cleanSerialNumberInput(uRaw);
        if (uClean === cleanSerial || uRaw === rawSerial || uRaw === cleanSerial) {
          matchedInList = true;
          return {
            ...u,
            status: 'packed',
            // Parts in draft packing station remain DC stock inventory (not transferred to branch until PL is finalized)
            current_site_id: 'site-dc',
            site_code: 'DC-MDC',
            destination_site_id: siteId || null,
            box_number: boxNumber,
            shipped_at: nowIso,
            shipped_by: currentUser?.fullName || 'Warehouse Staff',
            ...(allowOverride ? {
              is_override_transfer: true,
              override_reason: overrideReason || 'Returned to DC — Reassigned to New Site',
              overridden_by: currentUser?.fullName || 'Warehouse Staff',
              overridden_at: nowIso,
              previous_manifest_ref: previousManifestRef || null,
              previous_site_code: previousSiteCode || null
            } : {})
          };
        }
        return u;
      });
      const finalUpdated = (!matchedInList && allowOverride && currentUnit)
        ? [{
            ...currentUnit,
            status: 'packed',
            current_site_id: 'site-dc',
            site_code: 'DC-MDC',
            destination_site_id: siteId || null,
            box_number: boxNumber,
            shipped_at: nowIso,
            shipped_by: currentUser?.fullName || 'Warehouse Staff',
            is_override_transfer: true,
            override_reason: overrideReason || 'Returned to DC — Reassigned to New Site',
            overridden_by: currentUser?.fullName || 'Warehouse Staff',
            overridden_at: nowIso,
            previous_manifest_ref: previousManifestRef || null,
            previous_site_code: previousSiteCode || null
          }, ...updated]
        : updated;
      try {
        saveInventoryToLocalStorage(finalUpdated);
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', finalUpdated);
      return finalUpdated;
    });

    // Supabase Quota Protection: Queue row into debounced batcher instead of sending 1 HTTP request per scan
    queuePackUpsert({
      part_id: currentUnit.part_id,
      serial_number: cleanSerial,
      status: 'packed',
      box_number: boxNumber,
      current_site_id: 'site-dc',
      shipped_at: nowIso
    });

    if (setShipments) {
      setShipments(prev => prev.map(sh => {
        if (sh.id === shipmentId) {
          return {
            ...sh,
            items: [...(sh.items || []), itemToAdd]
          };
        }
        return sh;
      }));
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('UNIT_PACKED', {
        userId: currentUser?.id || 'anon',
        packerName: currentUser?.fullName || currentUser?.name || 'Warehouse Staff',
        serialNumber: cleanSerial,
        partNumber: cleanPN,
        siteId: siteId || 'site-dc',
        boxNumber: boxNumber,
        status: 'packed',
        shippedBy: currentUser?.fullName || 'Warehouse Staff'
      });
    }

    barcodeAudio.playSuccess();
    logScan('PACK_OUT', cleanPN, cleanSerial, true);
    showToast(`Packed: ${itemToAdd.description} (#${cleanSerial}) into Box ${boxNumber}`, 'success');
    return { success: true, item: itemToAdd };
  };

  const batchAddScanOutUnits = (shipmentIdOrOpts, maybeSiteId, maybeScannedRows = []) => {
    let shipmentId = shipmentIdOrOpts;
    let siteId = maybeSiteId;
    let scannedRows = maybeScannedRows;

    if (typeof shipmentIdOrOpts === 'object' && shipmentIdOrOpts !== null) {
      shipmentId = shipmentIdOrOpts.shipmentId || shipmentIdOrOpts.id;
      siteId = shipmentIdOrOpts.siteId || maybeSiteId;
      scannedRows = shipmentIdOrOpts.items || shipmentIdOrOpts.scannedRows || [];
    }

    if (!scannedRows || scannedRows.length === 0) {
      return { success: false, error: 'No parts to pack.' };
    }

    const itemsToAdd = [];
    const newLogs = [];
    const updatedSerialsMap = new Map();

    for (const row of scannedRows) {
      const cleanPN = (row.part_number || '').trim().toUpperCase();
      const cleanSerial = (row.serial_number || '').trim().toUpperCase();
      if (!cleanSerial) continue;

      const unit = (inventoryUnits || []).find(u => 
        u.serial_number && 
        u.serial_number.toUpperCase() === cleanSerial &&
        (u.status === 'in_stock' || u.status === 'allocated')
      );

      if (unit) {
        const itemObj = {
          part_number: unit.part_number,
          description: unit.description,
          serial_number: unit.serial_number,
          box_number: row.box_number || 1
        };
        itemsToAdd.push(itemObj);

        updatedSerialsMap.set(cleanSerial, {
          ...unit,
          status: 'packed',
          current_site_id: unit.current_site_id || 'site-dc',
          destination_site_id: siteId || null,
          box_number: row.box_number || 1,
          shipped_at: new Date().toISOString(),
          shipped_by: currentUser?.fullName || 'Warehouse Staff'
        });

        newLogs.push({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          scan_type: 'PACK_OUT',
          part_number: cleanPN,
          serial_number: cleanSerial,
          is_valid: true,
          error_message: null,
          created_at: new Date().toISOString()
        });
      }
    }

    if (itemsToAdd.length === 0) {
      return { success: false, error: 'No matching in-stock units found to pack.' };
    }

    setInventoryUnits(prev => {
      const updatedInventory = (prev || []).map(u => {
        const match = updatedSerialsMap.get(String(u.serial_number || '').toUpperCase());
        return match ? match : u;
      });
      try {
        saveInventoryToLocalStorage(updatedInventory);
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', updatedInventory);
      return updatedInventory;
    });

    // Queue and immediately flush batch upsert to Supabase in 1 single HTTP request
    itemsToAdd.forEach(it => {
      const matchUnit = updatedSerialsMap.get(it.serial_number.toUpperCase());
      queuePackUpsert({
        part_id: matchUnit?.part_id || `part-${it.part_number}`,
        serial_number: it.serial_number,
        status: 'packed',
        box_number: it.box_number || 1,
        current_site_id: matchUnit?.current_site_id || 'site-dc',
        shipped_at: new Date().toISOString()
      });
    });
    flushPackUpserts();

    let targetShipmentNumber = '';
    if (setShipments) {
      setShipments(prev => prev.map(sh => {
        if (sh.id === shipmentId) {
          targetShipmentNumber = sh.invoice_ref || sh.shipment_number;
          return {
            ...sh,
            items: [...(sh.items || []), ...itemsToAdd]
          };
        }
        return sh;
      }));
    }

    setScanLogs(prev => [...newLogs, ...(prev || [])].slice(0, 300));
    if (broadcastCloudEvent) {
      broadcastCloudEvent('UNITS_BATCH_PACKED', {
        userId: currentUser?.id || 'anon',
        packerName: currentUser?.fullName || currentUser?.name || 'Warehouse Staff',
        count: itemsToAdd.length,
        serialNumbers: itemsToAdd.map(it => it.serial_number),
        items: itemsToAdd,
        siteId: siteId || 'site-dc',
        status: 'packed'
      });
    }

    barcodeAudio.playSuccess();
    showToast(`Batch packed ${itemsToAdd.length} units into ${targetShipmentNumber || 'Shipment'}!`, 'success');
    return { success: true, count: itemsToAdd.length, items: itemsToAdd };
  };

  const removeScanOutUnit = ({ shipmentId, serialNumber, partInfo = null }) => {
    const rawSerial = String(serialNumber || '').trim().toUpperCase();
    const cleanSerial = cleanSerialNumberInput(rawSerial) || rawSerial;
    if (!cleanSerial) return { success: false };

    // 1. Unmark from deleted serials registry
    try {
      const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      const filtered = localDeleted.filter(s => {
        const sRaw = String(s).trim().toUpperCase();
        return cleanSerialNumberInput(sRaw) !== cleanSerial && sRaw !== rawSerial;
      });
      localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(filtered));
    } catch (e) {}

    let revertedPart = null;
    setInventoryUnits(prev => {
      let found = false;
      const updated = (prev || []).map(u => {
        const uRaw = String(u.serial_number || '').trim().toUpperCase();
        const uClean = cleanSerialNumberInput(uRaw);
        if (uClean === cleanSerial || uRaw === rawSerial || uRaw === cleanSerial) {
          found = true;
          revertedPart = {
            ...u,
            status: 'in_stock',
            current_site_id: 'site-dc',
            box_number: 1,
            shipped_at: null,
            shipped_by: null
          };
          return revertedPart;
        }
        return u;
      });

      // If unit wasn't in inventoryUnits array, construct it from partInfo fallback
      if (!found && partInfo) {
        revertedPart = {
          id: partInfo.id || `unit-${cleanSerial}`,
          part_id: partInfo.part_id || `part-${partInfo.part_number || 'unknown'}`,
          part_number: partInfo.part_number,
          description: partInfo.description || 'Service Replacement Part',
          serial_number: cleanSerial,
          current_site_id: 'site-dc',
          site_code: 'DC-MDC',
          status: 'in_stock',
          box_number: 1,
          received_at: partInfo.received_at || new Date().toISOString(),
          received_by: partInfo.received_by || currentUser?.fullName || 'Warehouse Staff'
        };
        updated.push(revertedPart);
      }

      try {
        saveInventoryToLocalStorage(updated);
      } catch (e) {}
      dbStorage.setItem('mdc_inventory', updated);
      return updated;
    });

    if (setShipments) {
      setShipments(prev => prev.map(sh => {
        if (sh.id === shipmentId) {
          return {
            ...sh,
            items: (sh.items || []).filter(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase() !== cleanSerial)
          };
        }
        return sh;
      }));
    }

    if (supabase) {
      (async () => {
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
        try {
          let dcSiteId = null;
          const { data: dcSite } = await supabase.from('sites').select('id').or('is_dc.eq.true,code.eq.DC-MDC,code.eq.DC').limit(1).maybeSingle();
          if (dcSite?.id) dcSiteId = dcSite.id;
          else {
            const { data: anySite } = await supabase.from('sites').select('id').limit(1).maybeSingle();
            dcSiteId = anySite?.id;
          }

          await supabase
            .from('inventory_units')
            .update({
              status: 'in_stock',
              current_site_id: dcSiteId || 'site-dc',
              shipped_at: null,
              box_number: 1
            })
            .eq('serial_number', cleanSerial);

          if (revertedPart) {
            const partId = isUUID(revertedPart.part_id) ? revertedPart.part_id : toValidUUID(revertedPart.part_id || 'part-' + (revertedPart.part_number || cleanSerial));
            if (isUUID(partId)) {
              await supabase.from('inventory_units').upsert({
                id: isUUID(revertedPart.id) ? revertedPart.id : toValidUUID(revertedPart.id || cleanSerial),
                part_id: partId,
                serial_number: cleanSerial,
                status: 'in_stock',
                current_site_id: dcSiteId || 'site-dc',
                box_number: 1,
                received_at: revertedPart.received_at || new Date().toISOString(),
                received_by_name: revertedPart.received_by || currentUser?.fullName || 'Warehouse Staff',
                updated_at: new Date().toISOString()
              }, { onConflict: 'serial_number' });
            }
          }

          if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        } catch (dbErr) {
          console.warn('Supabase unit revert error:', dbErr.message);
          if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false }));
        }
      })();
    }

    if (pendingPackUpsertBufferRef.current.has(cleanSerial)) {
      pendingPackUpsertBufferRef.current.delete(cleanSerial);
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('UNIT_UNPACKED', {
        userId: currentUser?.id || 'anon',
        packerName: currentUser?.fullName || currentUser?.name || 'Warehouse Staff',
        serialNumber: cleanSerial,
        status: 'in_stock',
        unit: revertedPart
      });
    }

    showToast(`Removed #${cleanSerial} from packing list. Returned to DC In-Stock inventory.`, 'info');
    return { success: true, unit: revertedPart };
  };

  const deleteAllStockUnits = async () => {
    const allSerialsToDelete = new Set();
    (inventoryUnits || []).forEach(u => { if (u.serial_number) allSerialsToDelete.add(String(u.serial_number).toUpperCase()); });
    (dcIntakeRecords || []).forEach(r => {
      if (Array.isArray(r.items)) {
        r.items.forEach(it => { if (it.serial_number) allSerialsToDelete.add(String(it.serial_number).toUpperCase()); });
      }
    });

    const deletedSerialsArray = Array.from(allSerialsToDelete);

    try {
      const existingDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      const updatedDeleted = Array.from(new Set([...existingDeleted, ...deletedSerialsArray]));
      localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(updatedDeleted));
      localStorage.setItem('mdc_inventory', '[]');
      localStorage.setItem('mdc_dc_intake_records', '[]');
      localStorage.removeItem('mdc_recent_scans');
      localStorage.removeItem('mdc_is_cleared');
      localStorage.removeItem('mdc_deleted_intake_ids');
    } catch (e) {}

    setInventoryUnits([]);
    if (setDcIntakeRecords) setDcIntakeRecords([]);
    dbStorage.setItem('mdc_inventory', []);
    dbStorage.setItem('mdc_live_dc_inventory_units', [], { skipLocalStorage: true });
    dbStorage.removeItem('mdc_raw_db_inventory_units');
    dbStorage.setItem('mdc_dc_intake_records', []);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        await supabase.from('saved_records').upsert({
          id: 'deleted_unit_serials_registry',
          record_type: 'deletion_registry',
          period_label: 'Deleted Unit Serials Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Global registry of purged stock unit serial numbers',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { deletedSerials: deletedSerialsArray },
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });

        await supabase.from('saved_records').upsert({
          id: 'live_master_dc_inventory',
          record_type: 'both',
          period_label: 'Live Master DC Inventory',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Cleared stock parts for testing',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { units: [] },
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });

        await supabase.from('saved_records').upsert({
          id: 'master_dc_intakes_registry',
          record_type: 'intake_registry',
          period_label: 'Master DC Intakes Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Cleared intake records for testing',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { records: [] },
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });

        try { await supabase.from('saved_records').delete().eq('record_type', 'intake_batch'); } catch (e) {}
        try { await supabase.from('saved_records').delete().eq('record_type', 'intake_record'); } catch (e) {}

        try {
          const { data: mdcRecs } = await supabase.from('saved_records').select('id');
          if (Array.isArray(mdcRecs)) {
            const mdcIds = mdcRecs.filter(r => r.id && (r.id.startsWith('MDC') || r.id.startsWith('intake-'))).map(r => r.id);
            if (mdcIds.length > 0) {
              await supabase.from('saved_records').delete().in('id', mdcIds);
            }
          }
        } catch (e) {}

        try { await supabase.from('inventory_units').delete().neq('id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}
        try { await supabase.from('dc_intake_records').delete().neq('id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('STOCK_UNITS_CLEARED', { timestamp: new Date().toISOString() });
      } catch (err) {
        console.error('deleteAllStockUnits error:', err);
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('STOCK_UNITS_CLEARED', { timestamp: new Date().toISOString() });
    }

    showToast('Deleted all stock parts & intake records for testing!', 'success');
    return { success: true };
  };

  return {
    inventoryUnits,
    setInventoryUnits,
    scanLogs,
    setScanLogs,
    purchaseOrders,
    setPurchaseOrders,
    addPurchaseOrder,
    deletePurchaseOrder,
    clearCompletedPurchaseOrders,
    persistPurchaseOrders,
    repairUsageRecords,
    setRepairUsageRecords,
    masterlistData,
    setMasterlistData,
    addScanInUnit,
    deleteScanInUnit,
    batchImportCtsUnits,
    updateExistingCtsShipment,
    confirmCtsUnitsReceived,
    updateCtsUnitsManifestRef,
    updateUnitAssignment,
    updateUnitDetails,
    submitCtsUnitToDc,
    batchAddScanInUnits,
    commitUnitsToStock,
    addScanOutUnit,
    removeScanOutUnit,
    batchAddScanOutUnits,
    deleteAllStockUnits,
    clearSiteParts,
    unmarkDeletedSerials,
    saveUnitsToSupabase,
    logScan,
    isInventoryLoaded,
    setIsInventoryLoaded
  };
}

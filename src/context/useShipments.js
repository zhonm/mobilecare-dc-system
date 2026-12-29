import { useState, useCallback } from 'react';
import { supabase } from '../supabase/client';
import dbStorage from '../utils/dbStorage';
import { isUUID, safeUUID, toValidUUID, isExplicitlyCleared, canUserDeleteRecord, isLockedConfirmedShipment, formatShipmentForDb, formatShipmentItemsForDb, generateNextInvoiceRef, generateNextShipmentNumber, isDraftSupersededOrFulfilled, reconcileShipmentsAndDrafts, saveInventoryToLocalStorage, isProtectedCtsUnit } from '../utils/appContextHelpers';
import { unmarkDeletedShipmentIds, unmarkDeletedSerials } from '../services/deletionRegistryService';
import { queuedSavedRecordsUpsert } from '../utils/savedRecordsQueue';
import { isShipmentArchived, fetchArchivedShipmentsFromCloud } from '../utils/archiveManager';
import { getTodayDateString, isShipmentReceived, isShipmentPreDispatch, detectRecommendedShippingMode, formatCourierWithMode } from '../utils/shipmentHelpers';
import { formatSiteOwner, normalizeSiteCode, recordBatchTransfers, sanitizeMovementHistory } from '../services/transferHistoryService';
import { getDefaultRolePosition } from '../constants/roles';

export function useShipments({
  currentUser,
  _parts = [],
  sites = [],
  supervisorSettings: _supervisorSettings = {},
  showToast,
  broadcastCloudEvent,
  logDeletionAudit,
  inventoryUnits = [],
  setInventoryUnits,
  enqueueOfflineAction,
  setCloudSyncStatus,
  logAuditEvent
}) {
  const [shipments, setShipments] = useState(() => {
    try {
      if (isExplicitlyCleared()) return [];
      let deletedTokensSet = new Set(['DCOWNED082726A', 'DCOWNED082726B', 'DCOWNED#082726A', 'DCOWNED#082726B']);
      try {
        const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_shipment_ids') || '[]');
        localDeleted.forEach(d => {
          if (d) {
            const raw = String(d).trim().toUpperCase();
            deletedTokensSet.add(raw);
            deletedTokensSet.add(raw.replace(/[^A-Z0-9]/g, ''));
          }
        });
      } catch (e) {}

      const saved = localStorage.getItem('mdc_shipments');
      if (saved !== null) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const mapped = parsed
            .filter(s => {
              if (!s) return false;
              const sId = String(s.id || '').trim().toUpperCase();
              const sRef = String(s.invoice_ref || s.invoiceRef || '').trim().toUpperCase();
              const sNum = String(s.shipment_number || '').trim().toUpperCase();
              const sNorm = sRef.replace(/[^A-Z0-9]/g, '');
              const transferSlip = String(s.transfer_slip_number || s.transfer_slip || '').trim();

              // Explicitly filter out accidental test shipments
              if (sNorm === 'DCOWNED082726A' || sNorm === 'DCOWNED082726B') return false;
              if (sRef.includes('082726A') || sRef.includes('082726B')) return false;
              if (sNorm === 'DCOWNED091226G' || transferSlip === '20227498') return false;

              if (
                (sId && deletedTokensSet.has(sId)) ||
                (sRef && deletedTokensSet.has(sRef)) ||
                (sNorm && deletedTokensSet.has(sNorm)) ||
                (sNum && deletedTokensSet.has(sNum))
              ) {
                return false;
              }
              return true;
            })
            .map(s => {
              if (!s) return s;
              const cleanPreparedBy = (s.prepared_by_name && s.prepared_by_name !== 'Warehouse Staff') ? s.prepared_by_name : (currentUser?.fullName || 'Zhon Manaois');
              const isReceived = isShipmentReceived(s);
              return {
                ...s,
                status: isReceived ? 'received_confirmed' : (s.status || 'pending_pickup'),
                prepared_by_name: cleanPreparedBy,
                saved_by_name: cleanPreparedBy
              };
            });

          // Auto-reconcile: prune drafts that have already been fulfilled in shipped/delivered shipments
          const { reconciledList } = reconcileShipmentsAndDrafts(mapped, { removeSuperseded: true }, sites);
          return reconciledList;
        }
      }
      return [];
    } catch {
      return [];
    }
  });

  const [activePackDraft, setActivePackDraft] = useState(() => {
    try {
      const saved = localStorage.getItem('mdc_active_pack_draft');
      return saved ? JSON.parse(saved) : null;
    } catch (e) {
      return null;
    }
  });

  const [isLoadingArchivedShipments, setIsLoadingArchivedShipments] = useState(false);

  const loadArchivedShipments = useCallback(async (options = {}) => {
    setIsLoadingArchivedShipments(true);
    try {
      const archivedRows = await fetchArchivedShipmentsFromCloud(options);
      if (archivedRows && archivedRows.length > 0) {
        setShipments(prev => {
          const map = new Map();
          (prev || []).forEach(s => {
            const ref = String(s.invoice_ref || s.shipment_number || s.id || '').trim().toUpperCase();
            if (ref) map.set(ref, s);
          });
          archivedRows.forEach(s => {
            const ref = String(s.invoice_ref || s.shipment_number || s.id || '').trim().toUpperCase();
            if (ref && !map.has(ref)) {
              map.set(ref, { ...s, is_archived: true });
            }
          });
          return Array.from(map.values());
        });
        showToast?.(`Loaded ${archivedRows.length} archived shipments from cloud`, 'success');
      } else {
        showToast?.('No archived shipments found older than 60 days', 'info');
      }
      return archivedRows;
    } catch (err) {
      console.error('Failed to load archived shipments:', err);
      showToast?.('Failed to load archived shipments', 'error');
      return [];
    } finally {
      setIsLoadingArchivedShipments(false);
    }
  }, [showToast]);

  const syncActivePackDraftToCloud = useCallback(async (draftObj) => {
    const hasItems = draftObj && Array.isArray(draftObj.items) && draftObj.items.length > 0;
    const cleanDraft = hasItems ? draftObj : null;

    setActivePackDraft(cleanDraft);
    const userDraftKey = currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_active_pack_draft';
    try {
      if (cleanDraft) {
        localStorage.setItem(userDraftKey, JSON.stringify(cleanDraft));
        localStorage.setItem('mdc_active_pack_draft', JSON.stringify(cleanDraft));
      } else {
        localStorage.removeItem(userDraftKey);
        localStorage.removeItem('mdc_active_pack_draft');
      }
    } catch (e) {}
  }, [currentUser]);

  const clearShipmentDraftItems = async (shipmentIdOrObj, explicitItems = []) => {
    let targetShipmentId = typeof shipmentIdOrObj === 'object' ? (shipmentIdOrObj.shipmentId || shipmentIdOrObj.id) : shipmentIdOrObj;
    let itemsToProcess = [];

    if (Array.isArray(explicitItems) && explicitItems.length > 0) {
      itemsToProcess = explicitItems;
    } else if (typeof shipmentIdOrObj === 'object' && Array.isArray(shipmentIdOrObj.items) && shipmentIdOrObj.items.length > 0) {
      itemsToProcess = shipmentIdOrObj.items;
    } else {
      const targetShipment = shipments.find(s => s.id === targetShipmentId);
      if (targetShipment && Array.isArray(targetShipment.items)) {
        itemsToProcess = targetShipment.items;
      }
    }

    if (itemsToProcess.length === 0) {
      return { success: true, count: 0 };
    }

    const serialsToRevert = new Set(
      itemsToProcess.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean)
    );

    // 1. Remove these serials from deleted serials registry so they are never filtered out
    try {
      const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      const filteredDeleted = localDeleted.filter(s => !serialsToRevert.has(String(s).trim().toUpperCase()));
      localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(filteredDeleted));
    } catch (e) {}

    // 2. Restore all units in local inventoryUnits state
    if (serialsToRevert.size > 0 && setInventoryUnits) {
      const existingSerialsMap = new Map();
      const updatedInventory = (inventoryUnits || []).map(u => {
        const s = String(u.serial_number || '').trim().toUpperCase();
        if (s) existingSerialsMap.set(s, true);
        if (serialsToRevert.has(s)) {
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

      // If any units from draft were missing in inventoryUnits, construct and append them
      itemsToProcess.forEach(it => {
        const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
        if (s && serialsToRevert.has(s) && !existingSerialsMap.has(s)) {
          updatedInventory.push({
            id: it.id || `unit-${s}`,
            part_id: it.part_id || `part-${it.part_number || 'unknown'}`,
            part_number: it.part_number,
            description: it.description || 'Service Replacement Part',
            serial_number: s,
            current_site_id: 'site-dc',
            site_code: 'DC-MDC',
            status: 'in_stock',
            box_number: 1,
            received_at: it.received_at || new Date().toISOString(),
            received_by: it.received_by || currentUser?.fullName || 'Warehouse Staff'
          });
          existingSerialsMap.set(s, true);
        }
      });

      setInventoryUnits(updatedInventory);
      dbStorage.setItem('mdc_inventory', updatedInventory);
      try { saveInventoryToLocalStorage(updatedInventory); } catch (e) {}
    }

    if (targetShipmentId) {
      setShipments(prev => prev.map(sh => {
        if (sh.id === targetShipmentId) {
          return {
            ...sh,
            items: []
          };
        }
        return sh;
      }));
    }

    // 3. Update Supabase with both update and upsert fallback
    if (supabase && serialsToRevert.size > 0) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const serialsArray = Array.from(serialsToRevert);
        let dcSiteId = null;
        const { data: dcSite } = await supabase.from('sites').select('id').or('is_dc.eq.true,code.eq.DC-MDC,code.eq.DC').limit(1).maybeSingle();
        if (dcSite?.id) {
          dcSiteId = dcSite.id;
        } else {
          const { data: anySite } = await supabase.from('sites').select('id').limit(1).maybeSingle();
          dcSiteId = anySite?.id;
        }

        if (dcSiteId && serialsArray.length > 0) {
          await supabase
            .from('inventory_units')
            .update({
              status: 'in_stock',
              current_site_id: dcSiteId,
              box_number: 1,
              shipped_at: null,
              shipped_by: null
            })
            .in('serial_number', serialsArray);

          // Upsert fallback to ensure rows definitely exist in Supabase
          const rowsToUpsert = itemsToProcess.map(it => {
            const cleanS = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
            return {
              id: isUUID(it.id) ? it.id : toValidUUID(it.id || cleanS),
              part_id: isUUID(it.part_id) ? it.part_id : toValidUUID('part-' + (it.part_number || 'unknown')),
              serial_number: cleanS,
              status: 'in_stock',
              current_site_id: dcSiteId,
              box_number: 1,
              received_at: it.received_at || new Date().toISOString(),
              received_by_name: it.received_by || currentUser?.fullName || 'Warehouse Staff',
              notes: it.notes || null,
              updated_at: new Date().toISOString()
            };
          }).filter(r => r.serial_number && isUUID(r.part_id));

          if (rowsToUpsert.length > 0) {
            await supabase.from('inventory_units').upsert(rowsToUpsert, { onConflict: 'serial_number' });
          }
        }
        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('DRAFT_CLEARED', { shipmentId: targetShipmentId, serialNumbers: Array.from(serialsToRevert), status: 'in_stock' });
      } catch (dbErr) {
        console.error('Supabase inventory revert error:', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) broadcastCloudEvent('DRAFT_CLEARED', { shipmentId: targetShipmentId, serialNumbers: Array.from(serialsToRevert), status: 'in_stock' });
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('DRAFT_CLEARED', { shipmentId: targetShipmentId, serialNumbers: Array.from(serialsToRevert), status: 'in_stock' });
    }

    showToast(`Cleared ${serialsToRevert.size} packed items from draft. Units returned to In-Stock DC inventory!`, 'info');
    return { success: true, count: serialsToRevert.size };
  };

  const deleteShipment = async (shipmentId, reason = 'Deleted by warehouse dispatcher / admin (parts purged)') => {
    const cleanLookup = String(shipmentId || '').trim();
    const target = shipments.find(s =>
      s && (
        s.id === cleanLookup ||
        (s.invoice_ref && String(s.invoice_ref).trim() === cleanLookup) ||
        (s.shipment_number && String(s.shipment_number).trim() === cleanLookup)
      )
    );
    if (!target) return { success: false, error: 'Shipment not found' };

    // Immutability Rule: Shipped / in-transit / received confirmed shipments cannot be deleted from system UI
    if (isLockedConfirmedShipment(target) || target.status === 'shipped' || target.status === 'in_transit') {
      showToast('Locked Record: This shipment has already been SHIPPED and picked up by the courier (or Confirmed Received). Dispatched shipments cannot be deleted through the system UI. To delete shipments, manage them directly in Supabase.', 'error');
      return { success: false, error: 'Dispatched shipments cannot be deleted through the system interface.' };
    }

    // Authority Rule: Only the user who originally saved/prepared the shipment has permission to delete it
    if (!canUserDeleteRecord(target, currentUser)) {
      const creatorName = target.prepared_by_name || target.saved_by_name || 'the original creator';
      showToast(`Permission Denied: Only ${creatorName} can delete this shipment manifest.`, 'error');
      return { success: false, error: `Permission Denied: Only ${creatorName} can delete this shipment.` };
    }

    let serialsToDelete = [];
    let updatedInventory = inventoryUnits;
    if (target.items && target.items.length > 0) {
      serialsToDelete = target.items.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean);
      const serialsSet = new Set(serialsToDelete);
      
      // Permanently remove these units from live DC inventory
      updatedInventory = (inventoryUnits || []).filter(u => !serialsSet.has(String(u.serial_number || '').toUpperCase()));
      if (setInventoryUnits) setInventoryUnits(updatedInventory);
      dbStorage.setItem('mdc_inventory', updatedInventory);
      try { saveInventoryToLocalStorage(updatedInventory); } catch (e) {}

      // Register deleted serials in local deletion registry
      try {
        const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
        const updatedDeletedSerials = Array.from(new Set([...localDeleted, ...serialsToDelete]));
        localStorage.setItem('mdc_deleted_unit_serials', JSON.stringify(updatedDeletedSerials));
      } catch (e) {}
    }

    const targetId = String(target?.id || shipmentId || '').trim();
    const targetRef = target?.invoice_ref ? String(target.invoice_ref).trim() : '';
    const targetNum = target?.shipment_number ? String(target.shipment_number).trim() : '';
    const cleanRef = targetRef.toUpperCase().replace(/[^A-Z0-9]/g, '');

    const matchesDeletedTarget = (s) => {
      if (!s) return false;
      const sId = String(s.id || '').trim();
      const sRef = String(s.invoice_ref || s.invoiceRef || s.period_label || '').trim();
      const sNum = String(s.shipment_number || '').trim();
      const sNorm = sRef.toUpperCase().replace(/[^A-Z0-9]/g, '');

      if (sId && (sId === targetId || sId === cleanLookup)) return true;
      if (targetRef && sRef && sRef.toUpperCase() === targetRef.toUpperCase()) return true;
      if (targetNum && sNum && sNum.toUpperCase() === targetNum.toUpperCase()) return true;
      if (cleanRef && sNorm && sNorm === cleanRef) return true;
      return false;
    };

    const nextList = shipments.filter(s => s && !matchesDeletedTarget(s));

    setShipments(nextList);
    dbStorage.setItem('mdc_shipments', nextList);

    const baseTokensToAdd = Array.from(new Set([
      targetId,
      cleanLookup,
      targetRef,
      cleanRef,
      targetNum
    ].filter(Boolean)));

    let updatedDeletedList = [...baseTokensToAdd];
    try {
      localStorage.setItem('mdc_shipments', JSON.stringify(nextList));
      const deletedList = JSON.parse(localStorage.getItem('mdc_deleted_shipment_ids') || '[]');
      updatedDeletedList = Array.from(new Set([...deletedList, ...baseTokensToAdd]));
      localStorage.setItem('mdc_deleted_shipment_ids', JSON.stringify(updatedDeletedList));
    } catch (e) {}

    // Purge any pending offline SHIPMENT_UPSERT for this shipment so it cannot resurrect on reconnect
    try {
      const offlineQueue = JSON.parse(localStorage.getItem('mdc_offline_sync_queue') || '[]');
      if (Array.isArray(offlineQueue) && offlineQueue.length > 0) {
        const filteredQueue = offlineQueue.filter(item => {
          if (item?.actionType !== 'SHIPMENT_UPSERT') return true;
          const snap = item?.payload?.snapshot_data || item?.payload || {};
          return !matchesDeletedTarget(snap) && !matchesDeletedTarget(item?.payload || {});
        });
        if (filteredQueue.length !== offlineQueue.length) {
          localStorage.setItem('mdc_offline_sync_queue', JSON.stringify(filteredQueue));
          dbStorage.setItem('mdc_offline_sync_queue', filteredQueue).catch?.(() => {});
        }
      }
    } catch (e) {}

    // Evict deleted shipment rows from the local incremental saved_records cache
    try {
      const cachedShipRows = await dbStorage.getItem('mdc_saved_records_shipments_cache');
      if (cachedShipRows && Array.isArray(cachedShipRows.rows)) {
        const prunedRows = cachedShipRows.rows.filter(row => {
          if (!row) return false;
          return !matchesDeletedTarget(row) && !matchesDeletedTarget(row.snapshot_data || {});
        });
        if (prunedRows.length !== cachedShipRows.rows.length) {
          await dbStorage.setItem('mdc_saved_records_shipments_cache', {
            ...cachedShipRows,
            rows: prunedRows
          }, { skipLocalStorage: true });
        }
      }
    } catch (e) {}

    if (logDeletionAudit) {
      const cleanEntityId = target.invoice_ref || target.shipment_number || target.tracking_number || shipmentId;
      const cleanLabel = target.destination_site_name
        ? `Shipment to ${target.destination_site_name}`
        : (target.shipment_number && target.shipment_number !== cleanEntityId ? target.shipment_number : 'Shipment Manifest');

      await logDeletionAudit({
        entityType: 'Shipment Manifest',
        entityId: cleanEntityId,
        entityLabel: cleanLabel,
        summary: {
          rawId: shipmentId,
          invoiceRef: target.invoice_ref || 'N/A',
          shipmentNumber: target.shipment_number || 'N/A',
          destinationSite: target.destination_site_name || target.destination_site_id || 'Branch',
          itemsCount: target.items?.length || 0,
          boxCount: target.box_count || 1,
          shippedAt: target.shipped_at || target.created_at
        },
        reason: reason || 'Deleted by warehouse dispatcher / admin (parts purged)'
      });
    }

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const nowIso = new Date().toISOString();

        // 1. Find ALL saved_records rows for this shipment (id may be 'ship-...' while public.shipments id is a UUID)
        const matchedSavedRecordIds = new Set([targetId, cleanLookup].filter(Boolean));
        try {
          const savedRecLookups = [];
          if (targetRef) {
            savedRecLookups.push(
              supabase.from('saved_records').select('id').eq('record_type', 'shipment').eq('period_label', targetRef)
            );
          }
          if (targetNum && targetNum !== targetRef) {
            savedRecLookups.push(
              supabase.from('saved_records').select('id').eq('record_type', 'shipment').eq('period_label', targetNum)
            );
          }
          const savedLookupResults = await Promise.allSettled(savedRecLookups);
          savedLookupResults.forEach(res => {
            if (res.status === 'fulfilled' && Array.isArray(res.value?.data)) {
              res.value.data.forEach(r => {
                if (r?.id) matchedSavedRecordIds.add(String(r.id).trim());
              });
            }
          });
        } catch (srLookupErr) {
          console.warn('saved_records shipment lookup notice:', srLookupErr?.message);
        }

        // Delete every matched saved_records shipment row (falling back to __DELETED__ tombstone if RLS blocks hard delete)
        for (const recId of matchedSavedRecordIds) {
          try {
            const { error: delRecErr } = await supabase.from('saved_records').delete().eq('id', recId);
            if (delRecErr) {
              await supabase.from('saved_records').update({
                notes: '__DELETED__',
                snapshot_data: { isDeleted: true, id: recId, invoice_ref: targetRef, shipment_number: targetNum },
                updated_at: nowIso
              }).eq('id', recId);
            }
          } catch (recDelEx) {
            console.warn(`saved_records delete notice for ${recId}:`, recDelEx?.message);
          }
        }

        // 2. Find ALL actual PostgreSQL public.shipments UUIDs using clean parameterized .eq() queries
        // (avoids PostgREST .or() parser failures when invoice_ref contains '#' like 'DCOWNED#122826A_LIM')
        const matchedDbIds = new Set();
        if (isUUID(targetId)) matchedDbIds.add(targetId);
        if (isUUID(cleanLookup)) matchedDbIds.add(cleanLookup);

        try {
          const dbLookups = [];
          if (isUUID(targetId)) {
            dbLookups.push(supabase.from('shipments').select('id').eq('id', targetId));
          }
          if (isUUID(cleanLookup) && cleanLookup !== targetId) {
            dbLookups.push(supabase.from('shipments').select('id').eq('id', cleanLookup));
          }
          if (targetRef) {
            dbLookups.push(supabase.from('shipments').select('id').eq('invoice_ref', targetRef));
          }
          if (targetNum) {
            dbLookups.push(supabase.from('shipments').select('id').eq('shipment_number', targetNum));
          }

          if (dbLookups.length > 0) {
            const dbLookupResults = await Promise.allSettled(dbLookups);
            dbLookupResults.forEach(res => {
              if (res.status === 'fulfilled' && Array.isArray(res.value?.data)) {
                res.value.data.forEach(r => {
                  if (r?.id) matchedDbIds.add(String(r.id).trim());
                });
              }
            });
          }
        } catch (mErr) {
          console.warn('public.shipments lookup notice:', mErr?.message);
        }

        // 3. Delete child shipment_items for every matched UUID first to prevent foreign key constraint violations
        for (const dbId of matchedDbIds) {
          if (isUUID(dbId)) {
            try {
              const { error: itemDelErr } = await supabase.from('shipment_items').delete().eq('shipment_id', dbId);
              if (itemDelErr) console.warn(`shipment_items delete notice for ${dbId}:`, itemDelErr.message);
            } catch (e) {}
          }
        }

        // 4. Delete parent public.shipments rows by UUID, invoice_ref, and shipment_number
        for (const dbId of matchedDbIds) {
          if (isUUID(dbId)) {
            try {
              const { error: shpDelErr } = await supabase.from('shipments').delete().eq('id', dbId);
              if (shpDelErr) console.warn(`shipments delete by id notice (${dbId}):`, shpDelErr.message);
            } catch (e) {}
          }
        }
        if (targetRef) {
          try {
            const { error: refDelErr } = await supabase.from('shipments').delete().eq('invoice_ref', targetRef);
            if (refDelErr) console.warn(`shipments delete by invoice_ref notice (${targetRef}):`, refDelErr.message);
          } catch (e) {}
        }
        if (targetNum) {
          try {
            const { error: numDelErr } = await supabase.from('shipments').delete().eq('shipment_number', targetNum);
            if (numDelErr) console.warn(`shipments delete by shipment_number notice (${targetNum}):`, numDelErr.message);
          } catch (e) {}
        }

        // 5. Merge ALL discovered IDs/refs with existing cloud deleted_shipment_ids_registry so no other user's tombstones are lost
        const allNewTokens = Array.from(new Set([
          ...baseTokensToAdd,
          ...Array.from(matchedDbIds),
          ...Array.from(matchedSavedRecordIds)
        ].filter(Boolean)));

        let mergedDeletedList = Array.from(new Set([...updatedDeletedList, ...allNewTokens]));
        try {
          const { data: existingDelReg } = await supabase
            .from('saved_records')
            .select('snapshot_data')
            .eq('id', 'deleted_shipment_ids_registry')
            .maybeSingle();
          const cloudExistingDeleted = Array.isArray(existingDelReg?.snapshot_data?.deletedIds)
            ? existingDelReg.snapshot_data.deletedIds
            : [];
          mergedDeletedList = Array.from(new Set([...cloudExistingDeleted, ...mergedDeletedList]));
        } catch (e) {}

        updatedDeletedList = mergedDeletedList;
        try {
          localStorage.setItem('mdc_deleted_shipment_ids', JSON.stringify(updatedDeletedList));
        } catch (e) {}

        await queuedSavedRecordsUpsert(supabase, {
          id: 'deleted_shipment_ids_registry',
          record_type: 'deletion_registry',
          period_label: 'Deleted Shipment IDs Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          snapshot_data: { deletedIds: updatedDeletedList },
          updated_at: nowIso
        }, { immediate: true, force: true });

        try {
          await queuedSavedRecordsUpsert(supabase, {
            id: 'master_shipments_registry',
            record_type: 'shipments_registry',
            period_label: 'Master Shipments Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            notes: 'Master DC Outbound Shipments & Packing Lists',
            saved_by_name: currentUser?.fullName || 'Warehouse Staff',
            snapshot_data: {
              shipments: nextList,
              deletedIds: updatedDeletedList,
              updatedAt: nowIso
            },
            updated_at: nowIso
          }, { immediate: true, force: true });
        } catch (mErr) {
          console.warn('master_shipments_registry delete note:', mErr.message);
        }

        if (updatedInventory && updatedInventory.length > 0) {
          await queuedSavedRecordsUpsert(supabase, {
            id: 'live_master_dc_inventory',
            record_type: 'inventory_master',
            period_label: 'Live Master DC Inventory',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            period_week: 1,
            notes: 'Master DC In-Stock inventory pool across all accounts',
            saved_by_name: currentUser?.fullName || 'Warehouse Staff',
            snapshot_data: {
              units: updatedInventory
            },
            updated_at: nowIso
          }, { debounceMs: 1200 });
        }

        // Permanently delete units from Supabase inventory_units and update deletion registry
        if (serialsToDelete.length > 0) {
          try {
            await supabase.from('inventory_units').delete().in('serial_number', serialsToDelete);
          } catch (delUnitErr) {
            console.warn('Supabase inventory_units delete notice:', delUnitErr.message);
          }

          try {
            const localDeleted = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
            await queuedSavedRecordsUpsert(supabase, {
              id: 'deleted_unit_serials_registry',
              record_type: 'deletion_registry',
              period_label: 'Deleted Unit Serials Registry',
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              snapshot_data: { deletedSerials: localDeleted },
              updated_at: nowIso
            }, { debounceMs: 500 });
          } catch (regErr) {
            console.warn('Deleted unit serials registry update notice:', regErr.message);
          }
        }
        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) {
          broadcastCloudEvent('SHIPMENT_DELETED', {
            shipmentId: targetId,
            invoiceRef: targetRef,
            shipmentNumber: targetNum,
            deletedTokens: allNewTokens
          });
        }
      } catch (dbErr) {
        console.error('Supabase delete shipment error:', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (enqueueOfflineAction) {
          enqueueOfflineAction('SHIPMENT_DELETE', {
            shipmentId: targetId,
            invoiceRef: targetRef,
            shipmentNumber: targetNum
          });
        }
        if (broadcastCloudEvent) {
          broadcastCloudEvent('SHIPMENT_DELETED', {
            shipmentId: targetId,
            invoiceRef: targetRef,
            shipmentNumber: targetNum,
            deletedTokens: baseTokensToAdd
          });
        }
      }
    } else {
      if (broadcastCloudEvent) {
        broadcastCloudEvent('SHIPMENT_DELETED', {
          shipmentId: targetId,
          invoiceRef: targetRef,
          shipmentNumber: targetNum,
          deletedTokens: baseTokensToAdd
        });
      }
    }

    showToast(`Deleted manifest ${target.invoice_ref || target.shipment_number} and permanently removed all included parts from database.`, 'info');
    return { success: true };
  };

  const batchImportShipments = async (newShipmentsList) => {
    if (!newShipmentsList || newShipmentsList.length === 0) {
      return { success: false, error: 'No shipments to import' };
    }

    const updated = [...newShipmentsList, ...shipments.filter(s => !newShipmentsList.some(ns => ns.id === s.id))];
    setShipments(updated);

    try {
      localStorage.setItem('mdc_shipments', JSON.stringify(updated));
    } catch (e) {
      console.warn('LocalStorage save error:', e);
    }
    dbStorage.setItem('mdc_shipments', updated);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const recordsToUpsert = newShipmentsList.map(sh => ({
          id: sh.id,
          record_type: 'shipment',
          period_label: sh.invoice_ref || sh.shipment_number,
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: sh.week_number || 1,
          notes: sh.remarks || '',
          saved_by_name: sh.prepared_by_name || currentUser?.fullName || 'Warehouse Staff',
          saved_by_user_id: safeUUID(currentUser?.id),
          snapshot_data: sh,
          created_at: sh.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString()
        }));
        const { error } = await supabase.from('saved_records').upsert(recordsToUpsert, { onConflict: 'id' });
        if (error) throw error;

        try {
          await queuedSavedRecordsUpsert(supabase, {
            id: 'master_shipments_registry',
            record_type: 'shipments_registry',
            period_label: 'Master Shipments Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            notes: 'Master DC Outbound Shipments & Packing Lists',
            saved_by_name: currentUser?.fullName || 'Warehouse Staff',
            snapshot_data: {
              shipments: newShipmentsList,
              updatedAt: new Date().toISOString()
            },
            updated_at: new Date().toISOString()
          }, { debounceMs: 800 });
        } catch (mErr) {
          console.warn('master_shipments_registry batch import note:', mErr.message);
        }

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('SHIPMENTS_IMPORTED', { count: newShipmentsList.length });
      } catch (dbErr) {
        console.error('Supabase batch import shipments error:', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) broadcastCloudEvent('SHIPMENTS_IMPORTED', { count: newShipmentsList.length });
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('SHIPMENTS_IMPORTED', { count: newShipmentsList.length });
    }

    showToast(`Successfully imported ${newShipmentsList.length} shipment manifests!`, 'success');
    return { success: true, count: newShipmentsList.length };
  };

  const clearAllShipmentsData = async () => {
    let updatedInventory = inventoryUnits;
    if (setInventoryUnits) {
      updatedInventory = inventoryUnits.map(u => {
        if (u.status === 'packed' || u.status === 'shipped') {
          return {
            ...u,
            status: 'in_stock',
            current_site_id: 'site-dc',
            shipped_at: null,
            shipped_by: null
          };
        }
        return u;
      });
      setInventoryUnits(updatedInventory);
    }
    setShipments([]);

    try {
      saveInventoryToLocalStorage(updatedInventory);
      localStorage.removeItem('mdc_shipments');
      localStorage.removeItem('mdc_active_pack_draft');
    } catch (e) {
      console.warn('LocalStorage save error:', e);
    }
    dbStorage.setItem('mdc_inventory', updatedInventory);
    dbStorage.setItem('mdc_shipments', []);

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        await supabase.from('saved_records').delete().eq('record_type', 'shipment');
        try {
          await queuedSavedRecordsUpsert(supabase, {
            id: 'master_shipments_registry',
            record_type: 'shipments_registry',
            period_label: 'Master Shipments Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            notes: 'Master DC Outbound Shipments & Packing Lists',
            saved_by_name: currentUser?.fullName || 'Warehouse Staff',
            snapshot_data: {
              shipments: [],
              updatedAt: new Date().toISOString()
            },
            updated_at: new Date().toISOString()
          }, { debounceMs: 0 });
        } catch (mErr) {}
        try { await supabase.from('shipment_items').delete().neq('id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}
        try { await supabase.from('shipments').delete().neq('id', '00000000-0000-0000-0000-000000000000'); } catch (e) {}
        await supabase.from('inventory_units').update({ status: 'in_stock', current_site_id: 'site-dc', shipped_at: null }).neq('id', '00000000-0000-0000-0000-000000000000');
        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) broadcastCloudEvent('SHIPMENTS_CLEARED');
      } catch (dbErr) {
        console.error('Supabase clear all shipments error:', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (broadcastCloudEvent) broadcastCloudEvent('SHIPMENTS_CLEARED');
      }
    } else {
      if (broadcastCloudEvent) broadcastCloudEvent('SHIPMENTS_CLEARED');
    }

    showToast('Cleared all shipment records and restored parts to DC stock.', 'info');
  };

  const saveShipment = async (shipmentData) => {
    if (!shipmentData) return null;
    const isUpdate = shipmentData.id && (shipments || []).some(s => s.id === shipmentData.id);
    const resolvedPreparedBy = (shipmentData.prepared_by_name && shipmentData.prepared_by_name !== 'Warehouse Staff')
      ? shipmentData.prepared_by_name
      : (currentUser?.fullName || currentUser?.name || 'Zhon Manaois');
    const existingShipment = isUpdate ? (shipments || []).find(s => s.id === shipmentData.id) : null;
    const resolvedPreparedByRolePosition =
      shipmentData.prepared_by_role_position ||
      existingShipment?.prepared_by_role_position ||
      (!isUpdate ? (currentUser?.rolePosition || (currentUser?.role ? getDefaultRolePosition(currentUser.role) : '')) : '');

    const isPrePickupStatus = isShipmentPreDispatch(shipmentData);
    const cleanShipmentDate = isPrePickupStatus
      ? ''
      : (shipmentData.shipment_date || shipmentData.pickup_date || '');

    const cleanPickupDate = isPrePickupStatus
      ? ''
      : (shipmentData.pickup_date || cleanShipmentDate || '');
    const isConfirmedStatus = shipmentData.status === 'received_confirmed' || shipmentData.status === 'delivered';
    const cleanReceivedDate = shipmentData.received_date || (shipmentData.received_at ? String(shipmentData.received_at).substring(0, 10) : (isConfirmedStatus ? getTodayDateString() : ''));
    const cleanReceivedAt = shipmentData.received_at || (cleanReceivedDate ? `${cleanReceivedDate}T12:00:00.000Z` : (isConfirmedStatus ? new Date().toISOString() : ''));
    const cleanReceivedByName = shipmentData.received_by_name || shipmentData.receiving_signature || '';
    const cleanReceivingSignature = shipmentData.receiving_signature || cleanReceivedByName || '';

    const newShipment = {
      ...shipmentData,
      id: shipmentData.id || `ship-${Date.now()}`,
      shipment_number: shipmentData.shipment_number || generateNextShipmentNumber(shipments),
      invoice_ref: shipmentData.invoice_ref || generateNextInvoiceRef(shipments),
      status: shipmentData.status || 'pending_pickup',
      prepared_by_name: resolvedPreparedBy,
      prepared_by_role_position: resolvedPreparedByRolePosition,
      saved_by_name: resolvedPreparedBy,
      pickup_by_name: shipmentData.pickup_by_name || shipmentData.courier_name || '',
      courier_name: shipmentData.courier_name || shipmentData.pickup_by_name || '',
      pickup_date: cleanPickupDate,
      shipment_date: cleanShipmentDate || cleanPickupDate,
      received_date: cleanReceivedDate,
      received_at: cleanReceivedAt,
      received_by_name: cleanReceivedByName,
      receiving_signature: cleanReceivingSignature,
      receiving_condition: shipmentData.receiving_condition || '',
      receiving_notes: shipmentData.receiving_notes || '',
      created_at: shipmentData.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    // Unmark any previous accidental deletion markers in background so this shipment is never hidden
    unmarkDeletedShipmentIds([newShipment.id, newShipment.invoice_ref, newShipment.shipment_number]).catch(() => {});

    // When a non-draft shipment is saved (packed/ready/shipped/received), unmark all its unit serials so they are never hidden by stale deletion tombstones
    if (newShipment.items && newShipment.items.length > 0 && newShipment.status !== 'draft') {
      const serialsToUnmark = newShipment.items.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean);
      if (serialsToUnmark.length > 0) {
        await unmarkDeletedSerials(serialsToUnmark);
      }
    }

    let computedNextList = [];
    setShipments(prev => {
      const currentList = Array.isArray(prev) ? prev : [];
      const isUpd = newShipment.id && currentList.some(s => s.id === newShipment.id);
      let mergedList = isUpd 
        ? currentList.map(s => s.id === newShipment.id ? newShipment : s)
        : [newShipment, ...currentList.filter(s => s.id !== newShipment.id)];

      // Auto-reconcile superseded drafts when a shipment is saved as shipped or received
      if (newShipment.status === 'shipped' || newShipment.status === 'received_confirmed' || newShipment.status === 'delivered') {
        const { reconciledList } = reconcileShipmentsAndDrafts(mergedList, { removeSuperseded: true }, sites);
        computedNextList = reconciledList;
      } else {
        computedNextList = mergedList;
      }

      try {
        localStorage.setItem('mdc_shipments', JSON.stringify(computedNextList));
      } catch (e) {}
      dbStorage.setItem('mdc_shipments', computedNextList);
      return computedNextList;
    });

    const nextList = computedNextList.length > 0 ? computedNextList : [newShipment, ...(shipments || []).filter(s => s.id !== newShipment.id)];

    let updatedInv = [];
    if (newShipment.items && newShipment.items.length > 0 && setInventoryUnits) {
      const serialsInShipment = new Set(newShipment.items.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean));
      const isDraft = newShipment.status === 'draft';
      const isConfirmed = newShipment.status === 'received_confirmed' || newShipment.status === 'delivered';
      const isShipped = newShipment.status === 'shipped' || newShipment.status === 'in_transit';
      const targetUnitStatus = isConfirmed 
        ? 'in_stock' 
        : (isShipped ? 'shipped' : 'packed');
      
      const destCode = normalizeSiteCode(newShipment.site_code);
      const destOwner = formatSiteOwner(destCode);

      if (!isDraft && newShipment.items && newShipment.items.length > 0) {
        const xferBatch = newShipment.items.map(it => {
          const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
          const p = String(it.part_number || it.partNumber || '').trim().toUpperCase();
          return {
            partNumber: p,
            serialNumber: s || null,
            fromSiteCode: 'DC',
            toSiteCode: destCode,
            fromOwner: 'DC_MSPI-OWNED',
            toOwner: destOwner,
            transferType: 'Transfer',
            manifestRef: newShipment.invoice_ref || newShipment.shipment_number,
            userName: resolvedPreparedBy,
            userId: currentUser?.id || null,
            transferDate: newShipment.shipment_date || new Date().toISOString()
          };
        });
        recordBatchTransfers(xferBatch);
      }

      setInventoryUnits(prev => {
        const existingMatched = new Set();
        updatedInv = (prev || []).map(u => {
          const s = String(u.serial_number || '').trim().toUpperCase();
          if (serialsInShipment.has(s)) {
            existingMatched.add(s);
            const baseHistory = sanitizeMovementHistory(u.movement_history, u);
            if (!isDraft && destCode && baseHistory[baseHistory.length - 1] !== destCode) {
              baseHistory.push(destCode);
            }

            return {
              ...u,
              status: targetUnitStatus,
              box_number: u.box_number || 1,
              // Only assign to destination branch once the PL is finalized (not in draft mode)
              current_site_id: isDraft ? (u.current_site_id || 'site-dc') : (newShipment.site_id || u.current_site_id),
              site_code: isDraft ? (u.site_code || 'DC-MDC') : (newShipment.site_code || u.site_code),
              destination_site_id: newShipment.site_id || u.destination_site_id,
              shipped_at: isDraft ? null : (newShipment.shipment_date || u.shipped_at || new Date().toISOString()),
              shipped_by: resolvedPreparedBy,
              received_at: isConfirmed ? (newShipment.received_at || new Date().toISOString()) : (u.received_at || new Date().toISOString()),
              received_by: isConfirmed ? (newShipment.received_by_name || (currentUser?.role === 'superadmin' ? 'Branch Staff' : currentUser?.fullName) || 'Branch Staff') : u.received_by,
              current_owner: isDraft ? (u.current_owner ? String(u.current_owner).toUpperCase() : 'DC_MSPI-OWNED') : destOwner,
              movement_history: baseHistory,
              transfer_count: baseHistory.length > 1 ? baseHistory.length - 1 : 0,
              latest_transfer_date: isDraft ? u.latest_transfer_date : (newShipment.shipment_date || new Date().toISOString()),
              updated_at: new Date().toISOString()
            };
          }
          return u;
        });

        // Add any shipment items that were not already in inventoryUnits:
        // - Always for confirmed/delivered shipments
        // - Always for CTS items in non-draft shipments so every CTS transfer is permanently recorded in DB & CTS Monitor
        const shouldBackfillAll = newShipment.status === 'received_confirmed' || newShipment.status === 'delivered';
        if (shouldBackfillAll || !isDraft) {
          newShipment.items.forEach(it => {
            const isCtsItem = isProtectedCtsUnit(it);
            if (!shouldBackfillAll && !isCtsItem) return;
            const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
            if (s && !existingMatched.has(s)) {
              const newMovement = [];
              if (isCtsItem && it.cts_origin_site) {
                const ctsOrig = normalizeSiteCode(it.cts_origin_site);
                if (ctsOrig && ctsOrig !== 'DC') newMovement.push(ctsOrig);
              }
              newMovement.push('DC');
              if (destCode && destCode !== 'DC') newMovement.push(destCode);
              updatedInv.push({
                id: it.id || `unit-${s}`,
                part_id: it.part_id || null,
                part_number: it.part_number || '',
                description: it.cts_part_description || it.description || '',
                serial_number: s,
                status: shouldBackfillAll ? 'in_stock' : targetUnitStatus,
                box_number: it.box_number || 1,
                current_site_id: newShipment.site_id,
                site_code: newShipment.site_code || null,
                site_name: newShipment.site_name || null,
                shipped_at: isShipped || isConfirmed ? (newShipment.shipment_date || new Date().toISOString()) : null,
                shipped_by: resolvedPreparedBy,
                received_at: isConfirmed ? (newShipment.received_at || new Date().toISOString()) : null,
                received_by: isConfirmed ? (newShipment.received_by_name || (currentUser?.role === 'superadmin' ? 'Branch Staff' : currentUser?.fullName) || 'Branch Staff') : null,
                created_at: newShipment.created_at || new Date().toISOString(),
                updated_at: new Date().toISOString(),
                current_owner: destOwner,
                movement_history: newMovement,
                transfer_count: newMovement.length > 1 ? newMovement.length - 1 : 0,
                latest_transfer_date: newShipment.shipment_date || new Date().toISOString(),
                ...(isCtsItem ? {
                  is_cts: true,
                  is_fixably_synced: false,
                  source: 'cts_stock',
                  intake_assignment: it.intake_assignment || 'CTS - Convert to Stock',
                  cts_model: it.cts_model || it.iphone_model || '',
                  cts_origin_site: it.cts_origin_site || '',
                  cts_stock_type: it.cts_stock_type || 'Seed Stock',
                  cts_repair_id: it.cts_repair_id || '',
                  cts_co_number: it.cts_co_number || '',
                  cts_ar_number: it.cts_ar_number || '',
                  cts_seal_status: it.cts_seal_status || null,
                  cts_received_date: it.cts_received_date || '',
                  cts_part_description: it.cts_part_description || it.description || '',
                  cts_remarks: it.cts_remarks || newShipment.remarks || '',
                  notes: 'CTS - Convert to Stock'
                } : {})
              });
              existingMatched.add(s);
            }
          });
        }

        try { saveInventoryToLocalStorage(updatedInv); } catch (e) {}
        dbStorage.setItem('mdc_inventory', updatedInv);
        return updatedInv;
      });
    }

    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
      try {
        const { error: recErr } = await supabase.from('saved_records').upsert({
          id: newShipment.id,
          record_type: 'shipment',
          period_label: newShipment.invoice_ref || newShipment.shipment_number,
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: newShipment.week_number || 1,
          notes: newShipment.remarks || '',
          saved_by_name: resolvedPreparedBy,
          saved_by_user_id: safeUUID(currentUser?.id),
          snapshot_data: newShipment,
          created_at: newShipment.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });

        if (recErr) throw recErr;

        // Channel 0: Upsert to authoritative master_shipments_registry (Background queued)
        try {
          queuedSavedRecordsUpsert(supabase, {
            id: 'master_shipments_registry',
            record_type: 'shipments_registry',
            period_label: 'Master Shipments Registry',
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            notes: 'Master DC Outbound Shipments & Packing Lists',
            saved_by_name: resolvedPreparedBy,
            saved_by_user_id: safeUUID(currentUser?.id),
            snapshot_data: {
              shipments: nextList,
              updatedAt: new Date().toISOString()
            },
            updated_at: new Date().toISOString()
          }, { debounceMs: 1200 });
        } catch (mErr) {
          console.warn('master_shipments_registry save note:', mErr.message);
        }

        // Channel 1: Atomic Upsert to direct shipments table in Supabase
        const directShipmentRow = formatShipmentForDb(newShipment, sites);
        let effectiveDbShipmentId = directShipmentRow?.id;
        let shipmentSavedInDb = false;

        if (directShipmentRow && isUUID(directShipmentRow.site_id)) {
          try {
            // First check if matching row exists by exact invoice_ref (canonical business identifier)
            let existingShp = null;
            if (directShipmentRow.invoice_ref) {
              const { data: shpByRef } = await supabase
                .from('shipments')
                .select('id, shipment_number, invoice_ref')
                .eq('invoice_ref', directShipmentRow.invoice_ref)
                .maybeSingle();
              if (shpByRef) existingShp = shpByRef;
            }

            // If not found by invoice_ref and we have a valid direct UUID id, check by ID
            if (!existingShp && isUUID(directShipmentRow.id)) {
              const { data: shpById } = await supabase
                .from('shipments')
                .select('id, shipment_number, invoice_ref')
                .eq('id', directShipmentRow.id)
                .maybeSingle();
              if (shpById) existingShp = shpById;
            }

            // Check if there is a collision on shipment_number with a DIFFERENT invoice_ref
            if (directShipmentRow.shipment_number) {
              const { data: shpByNum } = await supabase
                .from('shipments')
                .select('id, shipment_number, invoice_ref')
                .eq('shipment_number', directShipmentRow.shipment_number)
                .maybeSingle();

              if (shpByNum && shpByNum.invoice_ref && directShipmentRow.invoice_ref &&
                  String(shpByNum.invoice_ref).trim().toUpperCase() !== String(directShipmentRow.invoice_ref).trim().toUpperCase()) {
                // Collision detected! Another shipment already uses this shipment_number!
                // Dynamically reassign next available shipment number to guarantee uniqueness
                const safeNewNum = generateNextShipmentNumber(nextList);
                directShipmentRow.shipment_number = safeNewNum;
                newShipment.shipment_number = safeNewNum;
              }
            }

            const targetDbId = existingShp?.id || directShipmentRow.id;
            const effectiveShipmentNumber = existingShp?.shipment_number || directShipmentRow.shipment_number;
            effectiveDbShipmentId = targetDbId;

            // Prepare payload with only valid public.shipments columns. Attempt extended columns first.
            const basePayload = {
              ...directShipmentRow,
              id: targetDbId,
              shipment_number: effectiveShipmentNumber
            };
            const extendedPayload = {
              ...basePayload,
              ...(newShipment.pickup_date ? { pickup_date: newShipment.pickup_date } : {}),
              ...(newShipment.received_date ? { received_date: newShipment.received_date } : {}),
              ...(newShipment.received_at ? { received_at: newShipment.received_at } : {}),
              ...(newShipment.received_by_name ? { received_by_name: newShipment.received_by_name } : {}),
              ...(newShipment.receiving_condition ? { receiving_condition: newShipment.receiving_condition } : {}),
              ...(newShipment.receiving_notes ? { receiving_notes: newShipment.receiving_notes } : {})
            };

            const writeShipmentRow = async (payload) => {
              if (existingShp?.id) {
                return supabase
                  .from('shipments')
                  .update(payload)
                  .eq('id', existingShp.id)
                  .select('id');
              }
              return supabase
                .from('shipments')
                .upsert(payload, { onConflict: 'shipment_number' })
                .select('id');
            };

            let { data: upsertData, error: upsertErr } = await writeShipmentRow(extendedPayload);

            if (upsertErr && (upsertErr.message?.includes('column') || upsertErr.code === '42703' || upsertErr.code === 'PGRST204')) {
              // Table schema in Supabase does not have extended columns yet, retry with base schema payload
              const retryRes = await writeShipmentRow(basePayload);
              upsertData = retryRes.data;
              upsertErr = retryRes.error;
            }

            if (!upsertErr) {
              shipmentSavedInDb = true;
              if (upsertData && upsertData[0]?.id) {
                effectiveDbShipmentId = upsertData[0].id;
              }
            } else {
              console.warn('Direct shipments table upsert notice:', upsertErr.message);
              // Fallback direct update by id or invoice_ref or shipment_number using base payload
              let fallbackErr = upsertErr;
              if (existingShp?.id) {
                const { error: idErr } = await supabase.from('shipments').update(basePayload).eq('id', existingShp.id);
                fallbackErr = idErr;
              } else if (directShipmentRow.invoice_ref) {
                const { error: refErr } = await supabase.from('shipments').update(basePayload).eq('invoice_ref', directShipmentRow.invoice_ref);
                fallbackErr = refErr;
              } else {
                const { error: numErr } = await supabase.from('shipments').update(basePayload).eq('shipment_number', effectiveShipmentNumber);
                fallbackErr = numErr;
              }
              if (!fallbackErr) {
                shipmentSavedInDb = true;
              }
            }
          } catch (shpErr) {
            console.warn('Direct shipments table catch notice:', shpErr.message);
          }

          if (!shipmentSavedInDb && enqueueOfflineAction) {
            enqueueOfflineAction('SHIPMENT_UPSERT', {
              id: newShipment.id,
              record_type: 'shipment',
              period_label: newShipment.invoice_ref || newShipment.shipment_number,
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              period_week: newShipment.week_number || 1,
              notes: newShipment.remarks || '',
              saved_by_name: resolvedPreparedBy,
              saved_by_user_id: safeUUID(currentUser?.id),
              snapshot_data: newShipment,
              created_at: newShipment.created_at || new Date().toISOString(),
              updated_at: newShipment.updated_at || new Date().toISOString()
            });
          }
        }

        // Channel 1b: Upsert to direct shipment_items table with DB foreign key integrity resolution
        if (shipmentSavedInDb && effectiveDbShipmentId && isUUID(effectiveDbShipmentId) && newShipment.items && newShipment.items.length > 0) {
          try {
            // Verify that parent shipment actually exists in database before inserting child items
            const { data: verifyParent } = await supabase
              .from('shipments')
              .select('id')
              .eq('id', effectiveDbShipmentId)
              .maybeSingle();

            if (verifyParent?.id) {
              const shipmentItemsRows = formatShipmentItemsForDb(
                { ...newShipment, id: verifyParent.id },
                [],
                [],
                currentUser
              );

              if (shipmentItemsRows.length > 0) {
                // Delete old items for this shipment first to prevent duplicates & constraint collisions
                await supabase.from('shipment_items').delete().eq('shipment_id', verifyParent.id);
                // Insert with safe null part, unit, and user references to ensure zero foreign key collisions
                const safeRows = shipmentItemsRows.map(r => ({
                  ...r,
                  shipment_id: verifyParent.id,
                  part_id: null,
                  inventory_unit_id: null,
                  scanned_by: null
                }));
                const { error: itInsErr } = await supabase
                  .from('shipment_items')
                  .upsert(safeRows, { onConflict: 'id' });
                if (itInsErr) {
                  console.warn('Direct shipment_items insert notice (attempting stripped retry):', itInsErr.message);
                  const strippedRows = safeRows.map(r => ({
                    id: r.id,
                    shipment_id: r.shipment_id,
                    serial_number: r.serial_number,
                    box_number: r.box_number || 1,
                    scanned_at: r.scanned_at || new Date().toISOString()
                  }));
                  const { error: retryErr } = await supabase
                    .from('shipment_items')
                    .upsert(strippedRows, { onConflict: 'id' });
                  if (retryErr) {
                    console.warn('Direct shipment_items stripped insert notice:', retryErr.message);
                  }
                }
              }
            }
          } catch (itErr) {
            console.warn('Direct shipment_items table notice:', itErr.message);
          }
        }

        setActivePackDraft(null);
        try {
          const userDraftKey = currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_active_pack_draft';
          localStorage.removeItem(userDraftKey);
          localStorage.removeItem('mdc_active_pack_draft');
        } catch (e) {}

        if (updatedInv && updatedInv.length > 0) {
          try {
            queuedSavedRecordsUpsert(supabase, {
              id: 'live_master_dc_inventory',
              record_type: 'inventory_master',
              period_label: 'Live Master DC Inventory',
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              period_week: 1,
              notes: 'Master DC In-Stock inventory pool across all accounts',
              saved_by_name: currentUser?.fullName || 'Warehouse Staff',
              snapshot_data: {
                units: updatedInv
              },
              updated_at: new Date().toISOString()
            }, { debounceMs: 1200 });

            // Also persist retail branch units to master_branch_inventory_registry for PMG branches
            const branchUnits = updatedInv.filter(u => {
              const sId = String(u.current_site_id || u.site_id || '').toLowerCase();
              const sCode = String(u.site_code || '').toUpperCase();
              const isDc = sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || u.is_dc;
              if (isDc) return false;
              if (u.status === 'draft' || (u.status === 'packed' && newShipment.status === 'draft')) return false;
              return true;
            });
            queuedSavedRecordsUpsert(supabase, {
              id: 'master_branch_inventory_registry',
              record_type: 'inventory_master',
              period_label: 'Master Branch Inventory Registry',
              period_year: new Date().getFullYear(),
              period_month: new Date().getMonth() + 1,
              period_week: 1,
              notes: 'Authoritative In-Stock branch inventory across all retail ASP sites',
              saved_by_name: currentUser?.fullName || 'Branch Staff',
              snapshot_data: {
                units: branchUnits
              },
              updated_at: new Date().toISOString()
            }, { debounceMs: 1200 });

            // Keep independent master_cts_stock_registry synchronized when CTS units are packed, shipped, or confirmed
            const ctsUnitsUpdated = updatedInv
              .filter(u => isProtectedCtsUnit(u) && !u.is_deleted && String(u.status || '').toLowerCase() !== 'deleted')
              .map(u => ({
                ...u,
                is_cts: true,
                is_fixably_synced: false,
                source: 'cts_stock'
              }));
            if (ctsUnitsUpdated.length > 0) {
              try {
                localStorage.setItem('mdc_cts_stock_registry_v2', JSON.stringify(ctsUnitsUpdated));
                dbStorage.setItem('mdc_cts_stock_registry_v2', ctsUnitsUpdated);
              } catch (e) {}
              queuedSavedRecordsUpsert(supabase, {
                id: 'master_cts_stock_registry',
                record_type: 'cts_registry',
                period_label: 'Master CTS Stock Registry',
                period_year: new Date().getFullYear(),
                period_month: new Date().getMonth() + 1,
                period_week: 1,
                notes: 'Permanent CTS (Convert to Stock) inventory registry — independent of Inventory Value imports',
                saved_by_name: currentUser?.fullName || 'Warehouse Staff',
                snapshot_data: { units: ctsUnitsUpdated },
                updated_at: new Date().toISOString()
              }, { debounceMs: 800 });
            }
          } catch (invErr) {
            console.warn('Inventory registry updates note:', invErr.message);
          }
        }

        if (newShipment.items && newShipment.items.length > 0) {
          const isDraft = newShipment.status === 'draft';
          const isConfirmed = newShipment.status === 'received_confirmed' || newShipment.status === 'delivered';
          const isShipped = newShipment.status === 'shipped' || newShipment.status === 'in_transit';
          const targetUnitStatus = isConfirmed 
            ? 'in_stock' 
            : (isShipped ? 'shipped' : 'packed');
          
          const rowsToUpsert = newShipment.items.map(it => {
            const cleanSerial = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
            const existingU = inventoryUnits.find(u => String(u.serial_number || '').toUpperCase() === cleanSerial);
            const partId = isUUID(existingU?.part_id) ? existingU.part_id : null;
            const siteId = isUUID(newShipment.site_id) ? newShipment.site_id : null;

            return {
              ...(partId ? { part_id: partId } : {}),
              serial_number: cleanSerial,
              status: targetUnitStatus,
              box_number: it.box_number || 1,
              // Only assign to destination branch site in database once finalized (not draft)
              ...(siteId && !isDraft ? { current_site_id: siteId } : {}),
              shipped_at: isDraft ? null : (newShipment.shipment_date || new Date().toISOString()),
              received_at: existingU?.received_at || it.received_at || new Date().toISOString(),
              ...(isConfirmed ? { received_confirmed_at: newShipment.received_at || new Date().toISOString() } : {})
            };
          }).filter(r => r.serial_number);

          if (rowsToUpsert.length > 0) {
            try {
              await supabase.from('inventory_units').upsert(rowsToUpsert, { onConflict: 'serial_number' });
            } catch (uErr) {
              console.warn('Supabase inventory_units upsert note:', uErr.message);
            }
          }
        }

        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        if (broadcastCloudEvent) {
          broadcastCloudEvent('SHIPMENT_SAVED', { shipmentId: newShipment.id });
          broadcastCloudEvent('DRAFT_UPDATED', { count: 0 });
          if (newShipment.status === 'received_confirmed') {
            broadcastCloudEvent('SHIPMENT_RECEIVED', { shipmentId: newShipment.id, siteId: newShipment.site_id });
          }
        }
      } catch (dbErr) {
        console.error('Supabase save shipment error:', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: false }));
        if (enqueueOfflineAction) {
          enqueueOfflineAction('SHIPMENT_UPSERT', {
            id: newShipment.id,
            record_type: 'shipment',
            period_label: newShipment.invoice_ref || newShipment.shipment_number,
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            period_week: newShipment.week_number || 1,
            notes: newShipment.remarks || '',
            saved_by_name: newShipment.prepared_by_name || currentUser?.fullName || 'Warehouse Staff',
            saved_by_user_id: safeUUID(currentUser?.id),
            snapshot_data: newShipment,
            created_at: newShipment.created_at || new Date().toISOString(),
            updated_at: new Date().toISOString()
          });
        }
        if (broadcastCloudEvent) {
          broadcastCloudEvent('SHIPMENT_SAVED', { shipmentId: newShipment.id });
          broadcastCloudEvent('DRAFT_UPDATED', { count: 0 });
          if (newShipment.status === 'received_confirmed') {
            broadcastCloudEvent('SHIPMENT_RECEIVED', { shipmentId: newShipment.id, siteId: newShipment.site_id });
          }
        }
      }
    } else {
      if (broadcastCloudEvent) {
        broadcastCloudEvent('SHIPMENT_SAVED', { shipmentId: newShipment.id });
        broadcastCloudEvent('DRAFT_UPDATED', { count: 0 });
        if (newShipment.status === 'received_confirmed') {
          broadcastCloudEvent('SHIPMENT_RECEIVED', { shipmentId: newShipment.id, siteId: newShipment.site_id });
        }
      }
    }

    showToast(isUpdate ? `Shipment ${newShipment.invoice_ref || newShipment.shipment_number} updated` : `Created Packing List Manifest: ${newShipment.invoice_ref || newShipment.shipment_number}`, 'success');
    return newShipment;
  };

  // Dedicated High-Performance Courier Pickup & Dispatch Handover Handler
  const confirmCourierPickup = async (shipmentIdOrObj, courierDetails = {}) => {
    const shipmentId = typeof shipmentIdOrObj === 'object' ? shipmentIdOrObj?.id : shipmentIdOrObj;
    const targetShipment = typeof shipmentIdOrObj === 'object' && (shipmentIdOrObj?.items || shipmentIdOrObj?.invoice_ref)
      ? shipmentIdOrObj
      : (shipments || []).find(s => s.id === shipmentId || s.invoice_ref === shipmentId || s.shipment_number === shipmentId);

    if (!targetShipment) {
      showToast?.('Shipment manifest not found for pickup confirmation.', 'error');
      return { success: false, error: 'Shipment not found' };
    }

    const cleanTrk = String(courierDetails.trackingNumber || courierDetails.tracking_number || targetShipment.tracking_number || '').trim();
    if (!cleanTrk) {
      showToast?.('Booking ID / Tracking Number is required for dispatch.', 'warning');
      return { success: false, error: 'Tracking number is required' };
    }

    const isLite = String(courierDetails.carrier || targetShipment.carrier || targetShipment.courier || '').toLowerCase().includes('lite express');
    const shippingMode = isLite
      ? (courierDetails.shippingMode || courierDetails.shipping_mode || targetShipment.shipping_mode || detectRecommendedShippingMode(targetShipment.items))
      : '';
    const cleanCarrier = isLite
      ? formatCourierWithMode('Lite Express', shippingMode)
      : (String(courierDetails.carrier || targetShipment.carrier || targetShipment.courier || '').trim() || 'Lite Express');

    const hasExplicitRider = courierDetails.riderName !== undefined || courierDetails.pickup_by_name !== undefined || courierDetails.courier_name !== undefined;
    const cleanRider = String(
      hasExplicitRider
        ? (courierDetails.riderName ?? courierDetails.pickup_by_name ?? courierDetails.courier_name ?? '')
        : (targetShipment.pickup_by_name ?? '')
    ).trim();
    const cleanPickupDate = String(courierDetails.pickupDate || courierDetails.pickup_date || courierDetails.shipment_date || '').trim() || getTodayDateString();
    const cleanTS = String(courierDetails.transferSlip || courierDetails.transfer_slip || courierDetails.transfer_slip_number || targetShipment.transfer_slip || '').trim();
    const hasExplicitPhone = courierDetails.riderPhone !== undefined || courierDetails.rider_phone !== undefined;
    const cleanRiderPhone = String(
      hasExplicitPhone
        ? (courierDetails.riderPhone ?? courierDetails.rider_phone ?? '')
        : (targetShipment.rider_phone ?? '')
    ).trim();
    const hasExplicitPlate = courierDetails.vehiclePlate !== undefined || courierDetails.vehicle_plate !== undefined;
    const cleanVehiclePlate = String(
      hasExplicitPlate
        ? (courierDetails.vehiclePlate ?? courierDetails.vehicle_plate ?? '')
        : (targetShipment.vehicle_plate ?? '')
    ).trim();
    const hasExplicitGuard = courierDetails.guardOnDuty !== undefined || courierDetails.guard_on_duty !== undefined;
    const cleanGuardOnDuty = String(
      hasExplicitGuard
        ? (courierDetails.guardOnDuty ?? courierDetails.guard_on_duty ?? '')
        : (targetShipment.guard_on_duty ?? '')
    ).trim();
    const nowIso = new Date().toISOString();
    const resolvedDispatchedBy = currentUser?.fullName || currentUser?.name || 'Warehouse Staff';

    const updatedShipment = {
      ...targetShipment,
      status: 'shipped',
      carrier: cleanCarrier,
      courier: cleanCarrier,
      shipping_mode: isLite ? shippingMode : (targetShipment.shipping_mode || ''),
      tracking_number: cleanTrk,
      booking_id: cleanTrk,
      pickup_by_name: cleanRider,
      courier_name: cleanRider,
      pickup_date: cleanPickupDate,
      shipment_date: cleanPickupDate,
      rider_phone: cleanRiderPhone,
      vehicle_plate: cleanVehiclePlate,
      guard_on_duty: cleanGuardOnDuty,
      ...(cleanTS ? { transfer_slip: cleanTS, transfer_slip_number: cleanTS } : {}),
      dispatched_at: targetShipment.dispatched_at || nowIso,
      dispatched_by: resolvedDispatchedBy,
      updated_at: nowIso
    };

    // 1. Immediately update shipments in local state, localStorage & IndexedDB (Optimistic UI)
    let nextList = [];
    setShipments(prev => {
      const currentList = Array.isArray(prev) ? prev : [];
      const updated = currentList.map(s => (s.id === updatedShipment.id || s.invoice_ref === updatedShipment.invoice_ref) ? updatedShipment : s);
      const { reconciledList } = reconcileShipmentsAndDrafts(updated, { removeSuperseded: true }, sites);
      nextList = reconciledList;
      try { localStorage.setItem('mdc_shipments', JSON.stringify(reconciledList)); } catch (e) {}
      dbStorage.setItem('mdc_shipments', reconciledList);
      return reconciledList;
    });

    if (nextList.length === 0) {
      nextList = (shipments || []).map(s => (s.id === updatedShipment.id || s.invoice_ref === updatedShipment.invoice_ref) ? updatedShipment : s);
    }

    // 2. Immediately update inventory units in local state, localStorage & IndexedDB
    const destCode = normalizeSiteCode(updatedShipment.site_code);
    const destOwner = formatSiteOwner(destCode);
    let updatedInv = [];

    if (updatedShipment.items && updatedShipment.items.length > 0) {
      const serialsInShipment = new Set(updatedShipment.items.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean));

      const xferBatch = updatedShipment.items.map(it => {
        const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
        const p = String(it.part_number || it.partNumber || '').trim().toUpperCase();
        return {
          partNumber: p,
          serialNumber: s || null,
          fromSiteCode: 'DC',
          toSiteCode: destCode,
          fromOwner: 'DC_MSPI-OWNED',
          toOwner: destOwner,
          transferType: 'Transfer',
          manifestRef: updatedShipment.invoice_ref || updatedShipment.shipment_number,
          userName: resolvedDispatchedBy,
          userId: currentUser?.id || null,
          transferDate: cleanPickupDate
        };
      });
      recordBatchTransfers(xferBatch);

      if (setInventoryUnits) {
        setInventoryUnits(prev => {
          updatedInv = (prev || []).map(u => {
            const s = String(u.serial_number || '').trim().toUpperCase();
            if (serialsInShipment.has(s)) {
              const baseHistory = sanitizeMovementHistory(u.movement_history, u);
              if (destCode && baseHistory[baseHistory.length - 1] !== destCode) {
                baseHistory.push(destCode);
              }
              return {
                ...u,
                status: 'shipped',
                current_site_id: updatedShipment.site_id || u.current_site_id,
                site_code: updatedShipment.site_code || u.site_code,
                destination_site_id: updatedShipment.site_id || u.destination_site_id,
                shipped_at: cleanPickupDate || nowIso,
                shipped_by: resolvedDispatchedBy,
                current_owner: destOwner,
                movement_history: baseHistory,
                transfer_count: baseHistory.length > 1 ? baseHistory.length - 1 : 0,
                latest_transfer_date: cleanPickupDate || nowIso
              };
            }
            return u;
          });
          try { saveInventoryToLocalStorage(updatedInv); } catch (e) {}
          dbStorage.setItem('mdc_inventory', updatedInv);
          return updatedInv;
        });
      }
    }

    // Clean up active pack draft
    setActivePackDraft(null);
    try {
      const userDraftKey = currentUser?.id ? `mdc_pack_draft_${currentUser.id}` : 'mdc_active_pack_draft';
      localStorage.removeItem(userDraftKey);
      localStorage.removeItem('mdc_active_pack_draft');
    } catch (e) {}

    // Unmark any previous deletion markers asynchronously in background
    unmarkDeletedShipmentIds([updatedShipment.id, updatedShipment.invoice_ref, updatedShipment.shipment_number]).catch(() => {});

    // 3. Fast Targeted Database Writes (Concurrent & Non-Blocking)
    if (supabase) {
      if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));

      const directShipmentRow = formatShipmentForDb(updatedShipment, sites);
      const dbPromises = [];

      // A: Direct saved_records row for this single shipment
      const savedRecordPromise = (async () => {
        const { error: recErr } = await supabase.from('saved_records').upsert({
          id: updatedShipment.id,
          record_type: 'shipment',
          period_label: updatedShipment.invoice_ref || updatedShipment.shipment_number,
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: updatedShipment.week_number || 1,
          notes: updatedShipment.remarks || '',
          saved_by_name: updatedShipment.prepared_by_name || resolvedDispatchedBy,
          saved_by_user_id: safeUUID(currentUser?.id),
          snapshot_data: updatedShipment,
          created_at: updatedShipment.created_at || nowIso,
          updated_at: nowIso
        }, { onConflict: 'id' });
        if (recErr) throw recErr;
      })();
      dbPromises.push(savedRecordPromise);

      // B: Direct shipments table row update (strictly schema-valid public.shipments columns)
      if (directShipmentRow) {
        const shipmentUpdatePromise = (async () => {
          let existingShp = null;
          if (directShipmentRow.invoice_ref) {
            const { data: shpByRef } = await supabase
              .from('shipments')
              .select('id, shipment_number, invoice_ref')
              .eq('invoice_ref', directShipmentRow.invoice_ref)
              .maybeSingle();
            if (shpByRef) existingShp = shpByRef;
          }
          if (!existingShp && isUUID(updatedShipment.id)) {
            const { data: shpById } = await supabase
              .from('shipments')
              .select('id, shipment_number, invoice_ref')
              .eq('id', updatedShipment.id)
              .maybeSingle();
            if (shpById) existingShp = shpById;
          }

          const targetDbId = existingShp?.id || (isUUID(updatedShipment.id) ? updatedShipment.id : directShipmentRow.id);
          const effectiveShipmentNumber = existingShp?.shipment_number || directShipmentRow.shipment_number;

          const basePayload = {
            ...directShipmentRow,
            id: targetDbId,
            shipment_number: effectiveShipmentNumber,
            status: 'shipped',
            carrier: cleanCarrier,
            tracking_number: cleanTrk,
            shipment_date: cleanPickupDate,
            updated_at: nowIso
          };
          const shipmentUpdatePayload = {
            ...basePayload,
            ...(cleanPickupDate ? { pickup_date: cleanPickupDate } : {})
          };

          const writeDispatchRow = async (payload) => {
            if (existingShp?.id) {
              return supabase.from('shipments').update(payload).eq('id', existingShp.id);
            }
            return supabase.from('shipments').upsert(payload, { onConflict: 'shipment_number' });
          };

          let { error: upsErr } = await writeDispatchRow(shipmentUpdatePayload);

          if (upsErr && (upsErr.message?.includes('column') || upsErr.code === '42703' || upsErr.code === 'PGRST204')) {
            const retryRes = await writeDispatchRow(basePayload);
            upsErr = retryRes.error;
          }

          if (upsErr) {
            console.warn('Shipment table dispatch upsert notice:', upsErr.message);
            const fallbackQuery = existingShp?.id
              ? supabase.from('shipments').update(basePayload).eq('id', existingShp.id)
              : (directShipmentRow.invoice_ref
                ? supabase.from('shipments').update(basePayload).eq('invoice_ref', directShipmentRow.invoice_ref)
                : supabase.from('shipments').update(basePayload).eq('shipment_number', effectiveShipmentNumber));
            const { error: fbErr } = await fallbackQuery;
            if (fbErr) throw fbErr;
          }
        })();
        dbPromises.push(shipmentUpdatePromise);
      }

      // C: Direct inventory_units table update for the units in this shipment
      if (updatedShipment.items && updatedShipment.items.length > 0) {
        const rowsToUpsert = updatedShipment.items.map(it => {
          const cleanSerial = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
          const existingU = (inventoryUnits || []).find(u => String(u.serial_number || '').toUpperCase() === cleanSerial);
          const partId = isUUID(existingU?.part_id) ? existingU.part_id : null;
          const siteId = isUUID(updatedShipment.site_id) ? updatedShipment.site_id : null;

          return {
            ...(partId ? { part_id: partId } : {}),
            serial_number: cleanSerial,
            status: 'shipped',
            box_number: it.box_number || 1,
            ...(siteId ? { current_site_id: siteId } : {}),
            shipped_at: cleanPickupDate || nowIso,
            received_at: existingU?.received_at || it.received_at || nowIso
          };
        }).filter(r => r.serial_number);

        if (rowsToUpsert.length > 0) {
          const unitsPromise = (async () => {
            try {
              await supabase.from('inventory_units').upsert(rowsToUpsert, { onConflict: 'serial_number' });
            } catch (uErr) {
              console.warn('Supabase inventory_units dispatch upsert note:', uErr.message);
            }
          })();
          dbPromises.push(unitsPromise);
        }
      }

      // Concurrently execute core DB writes with safe 5s race timeout
      try {
        await Promise.race([
          Promise.all(dbPromises),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Cloud DB persistence timeout')), 5000))
        ]);
        if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
      } catch (dbErr) {
        console.warn('Fast dispatch DB persistence notice (local state preserved):', dbErr.message);
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: false, isOnline: true }));
        if (enqueueOfflineAction) {
          enqueueOfflineAction('SHIPMENT_UPSERT', {
            id: updatedShipment.id,
            record_type: 'shipment',
            period_label: updatedShipment.invoice_ref || updatedShipment.shipment_number,
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            snapshot_data: updatedShipment,
            updated_at: nowIso
          });
        }
      }

      // 4. Background (Non-Blocking) Queued Registry Snapshots (Fire and Forget)
      queuedSavedRecordsUpsert(supabase, {
        id: 'master_shipments_registry',
        record_type: 'shipments_registry',
        period_label: 'Master Shipments Registry',
        period_year: new Date().getFullYear(),
        period_month: new Date().getMonth() + 1,
        notes: 'Master DC Outbound Shipments & Packing Lists',
        saved_by_name: resolvedDispatchedBy,
        saved_by_user_id: safeUUID(currentUser?.id),
        snapshot_data: {
          shipments: nextList,
          updatedAt: nowIso
        },
        updated_at: nowIso
      }, { debounceMs: 1200 });

      if (updatedInv && updatedInv.length > 0) {
        queuedSavedRecordsUpsert(supabase, {
          id: 'live_master_dc_inventory',
          record_type: 'inventory_master',
          period_label: 'Live Master DC Inventory',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: 1,
          notes: 'Master DC In-Stock inventory pool across all accounts',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: { units: updatedInv },
          updated_at: nowIso
        }, { debounceMs: 1200 });

        const branchUnits = updatedInv.filter(u => {
          const sId = String(u.current_site_id || u.site_id || '').toLowerCase();
          const sCode = String(u.site_code || '').toUpperCase();
          const isDc = sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || u.is_dc;
          return !isDc && u.status !== 'draft';
        });

        queuedSavedRecordsUpsert(supabase, {
          id: 'master_branch_inventory_registry',
          record_type: 'inventory_master',
          period_label: 'Master Branch Inventory Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: 1,
          notes: 'Authoritative In-Stock branch inventory across all retail ASP sites',
          saved_by_name: currentUser?.fullName || 'Branch Staff',
          snapshot_data: { units: branchUnits },
          updated_at: nowIso
        }, { debounceMs: 1200 });
      }

      // 5. Broadcast Cloud Events
      if (broadcastCloudEvent) {
        broadcastCloudEvent('SHIPMENT_SAVED', { shipmentId: updatedShipment.id });
        broadcastCloudEvent('DRAFT_UPDATED', { count: 0 });
        broadcastCloudEvent('SHIPMENT_STATUS_UPDATED', {
          id: updatedShipment.id,
          invoice_ref: updatedShipment.invoice_ref,
          status: 'shipped'
        });
      }
    } else {
      if (broadcastCloudEvent) {
        broadcastCloudEvent('SHIPMENT_SAVED', { shipmentId: updatedShipment.id });
        broadcastCloudEvent('DRAFT_UPDATED', { count: 0 });
        broadcastCloudEvent('SHIPMENT_STATUS_UPDATED', {
          id: updatedShipment.id,
          invoice_ref: updatedShipment.invoice_ref,
          status: 'shipped'
        });
      }
    }

    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'SHIPMENT_DISPATCHED',
        category: 'LOGISTICS',
        entityType: 'Outbound Shipment',
        entityId: updatedShipment.invoice_ref || updatedShipment.shipment_number || updatedShipment.id,
        entityLabel: `Manifest ${updatedShipment.invoice_ref || updatedShipment.shipment_number} dispatched to ${destCode} (${updatedShipment.items?.length || 0} parts)`,
        siteId: updatedShipment.site_id,
        siteCode: destCode,
        siteName: updatedShipment.site_name || destCode,
        details: {
          manifestNumber: updatedShipment.invoice_ref || updatedShipment.shipment_number,
          carrier: cleanCarrier,
          trackingNumber: cleanTrk,
          riderName: cleanRider,
          partsCount: updatedShipment.items?.length || 0,
          destinationSite: destCode
        },
        user: currentUser,
        status: 'IN_TRANSIT'
      });
    }

    return { success: true, shipment: updatedShipment };
  };

  // Dedicated Site Receipt & Package Confirmation Handler (Superadmin & PMG branch users)
  const confirmSiteReceive = async (shipmentId, receiveDetails = {}, { partsRequests = [], updatePartsRequestStatus = null } = {}) => {
    const target = shipments.find(s => s.id === shipmentId || s.shipment_number === shipmentId || s.invoice_ref === shipmentId);
    if (!target) {
      showToast?.('Shipment manifest not found.', 'error');
      return { success: false, error: 'Shipment not found' };
    }

    const normStatus = String(target.status || '').toLowerCase();
    if (normStatus !== 'shipped' && normStatus !== 'in_transit' && normStatus !== 'pending_pickup') {
      showToast?.('Package must be packed or shipped from DC before site receipt can be confirmed.', 'warning');
      return { success: false, error: 'Package must be shipped before confirmation' };
    }

    const isSuperadmin = currentUser?.role === 'superadmin' || currentUser?.isSuperAdmin;
    const providedReceiver = String(receiveDetails.receivedByName || '').trim();
    if (!providedReceiver && isSuperadmin) {
      showToast?.('Received By (Staff Name) must be completed before confirming site receipt.', 'warning');
      return { success: false, error: 'Received By name is required' };
    }

    const cleanReceiver = providedReceiver || (!isSuperadmin ? (currentUser?.fullName || currentUser?.name || 'Branch Staff') : '');
    if (!cleanReceiver) {
      showToast?.('Received By (Staff Name) must be completed before confirming site receipt.', 'warning');
      return { success: false, error: 'Received By name is required' };
    }
    const cleanDate = String(receiveDetails.receivedDate || '').trim() || getTodayDateString();
    const cleanCondition = receiveDetails.receivedCondition || 'Good Condition (All parts intact & verified)';
    const cleanNotes = receiveDetails.receivingNotes || 'Confirmed physical receipt of package and parts at branch.';

    const updatedShipment = {
      ...target,
      status: 'received_confirmed',
      received_at: new Date().toISOString(),
      received_date: cleanDate,
      received_by_name: cleanReceiver,
      receiving_signature: cleanReceiver,
      receiving_condition: cleanCondition,
      receiving_notes: cleanNotes,
      signed_pl_drive_link: receiveDetails.signedPlDriveLink || target.signed_pl_drive_link || null,
      signed_pl_file_id: receiveDetails.signedPlFileId || target.signed_pl_file_id || null,
      signed_pl_filename: receiveDetails.signedPlFilename || target.signed_pl_filename || null,
      signed_pl_site_folder: receiveDetails.siteFolder || target.signed_pl_site_folder || null,
      updated_at: new Date().toISOString()
    };

    if (target.items && target.items.length > 0) {
      const serials = target.items.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean);
      if (serials.length > 0) {
        await unmarkDeletedSerials(serials);
      }
    }

    await saveShipment(updatedShipment);

    if (broadcastCloudEvent) {
      broadcastCloudEvent('SHIPMENT_RECEIVED', { shipmentId: updatedShipment.id, siteId: updatedShipment.site_id });
      broadcastCloudEvent('BRANCH_STOCK_UPDATED', { siteId: updatedShipment.site_id });
    }

    // Automatically fulfill linked parts requests for this destination site and parts
    if (typeof updatePartsRequestStatus === 'function' && Array.isArray(partsRequests) && partsRequests.length > 0) {
      const shipmentPartNumbers = new Set((target.items || []).map(it => String(it.part_number || '').trim().toUpperCase()).filter(Boolean));
      const targetSiteId = target.site_id;

      const matchingRequests = partsRequests.filter(req => {
        if (req.status === 'fulfilled' || req.status === 'cancelled' || req.status === 'rejected') return false;
        const matchesSite = req.site_id === targetSiteId || req.site_code === target.site_code;
        const reqPN = String(req.part_number || '').trim().toUpperCase();
        const matchesPart = !reqPN || shipmentPartNumbers.has(reqPN);
        return matchesSite && matchesPart;
      });

      for (const req of matchingRequests) {
        try {
          await updatePartsRequestStatus(req.id, {
            status: 'fulfilled',
            quantityFulfilled: req.quantity_requested || 1,
            reviewedBy: cleanReceiver,
            notes: `Auto-fulfilled via confirmed shipment ${target.invoice_ref || target.shipment_number}`,
            fulfilledShipmentId: target.id
          });
        } catch (reqErr) {
          console.warn('Auto fulfill parts request note:', reqErr.message);
        }
      }
    }

    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'SHIPMENT_RECEIVED_CONFIRMED',
        category: 'LOGISTICS',
        entityType: 'Outbound Shipment',
        entityId: updatedShipment.invoice_ref || updatedShipment.shipment_number || updatedShipment.id,
        entityLabel: `Manifest ${updatedShipment.invoice_ref || updatedShipment.shipment_number} confirmed at ${updatedShipment.site_code} by ${cleanReceiver}`,
        siteId: updatedShipment.site_id,
        siteCode: updatedShipment.site_code,
        siteName: updatedShipment.site_name || updatedShipment.site_code,
        details: {
          manifestNumber: updatedShipment.invoice_ref || updatedShipment.shipment_number,
          receiver: cleanReceiver,
          condition: cleanCondition,
          partsCount: updatedShipment.items?.length || 0,
          receivingNotes: cleanNotes
        },
        user: currentUser,
        status: 'RECEIVED'
      });
    }

    showToast?.(`Confirmed Site Package! Package ${updatedShipment.invoice_ref || updatedShipment.shipment_number} parts are now ACTIVE & IN STOCK at branch.`, 'success');
    return { success: true, shipment: updatedShipment };
  };

  const updateShipmentStatus = async (shipmentId, newStatus, extraData = {}) => {
    if (!shipmentId) return null;
    const target = (shipments || []).find(s => s.id === shipmentId || s.invoice_ref === shipmentId || s.shipment_number === shipmentId);
    if (!target) {
      console.warn(`[useShipments] Could not find shipment with id/ref: ${shipmentId}`);
      return null;
    }

    // Normalize newStatus
    let resolvedStatus = newStatus;
    const raw = String(newStatus || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    if (raw === 'ready_for_pickup' || raw === 'ready_for_dispatch' || raw === 'pending_pickup' || raw === 'ready') {
      resolvedStatus = 'pending_pickup';
    } else if (raw === 'draft' || raw === 'packing') {
      resolvedStatus = 'draft';
    } else if (raw === 'shipped' || raw === 'in_transit') {
      resolvedStatus = 'shipped';
    }

    const isNowConfirmed = resolvedStatus === 'received_confirmed' || resolvedStatus === 'delivered';
    const updatedShipment = {
      ...target,
      ...extraData,
      status: resolvedStatus,
      ...(isNowConfirmed ? {
        received_at: extraData.received_at || target.received_at || new Date().toISOString(),
        received_date: extraData.received_date || target.received_date || getTodayDateString()
      } : {}),
      updated_at: new Date().toISOString()
    };

    const isLightweightStatusChange = Object.keys(extraData).length === 0 &&
      (resolvedStatus === 'draft' || resolvedStatus === 'pending_pickup');

    if (isLightweightStatusChange) {
      setShipments(prev => {
        const nextList = (prev || []).map(shipment => (
          shipment.id === target.id ? updatedShipment : shipment
        ));
        try { localStorage.setItem('mdc_shipments', JSON.stringify(nextList)); } catch (e) {}
        dbStorage.setItem('mdc_shipments', nextList);
        return nextList;
      });

      // Ensure packed items are marked 'packed' in inventoryUnits when toggling Ready for Pickup / Draft
      if (Array.isArray(updatedShipment.items) && updatedShipment.items.length > 0 && setInventoryUnits) {
        const serialsInShipment = new Set(
          updatedShipment.items
            .map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase())
            .filter(Boolean)
        );
        if (serialsInShipment.size > 0) {
          const isNowDraft = resolvedStatus === 'draft';
          const destCode = normalizeSiteCode(updatedShipment.site_code);
          const destOwner = formatSiteOwner(destCode);
          let nextInvSnapshot = [];
          setInventoryUnits(prev => {
            nextInvSnapshot = (prev || []).map(u => {
              const s = String(u.serial_number || '').trim().toUpperCase();
              if (!serialsInShipment.has(s)) return u;
              return {
                ...u,
                status: 'packed',
                current_site_id: isNowDraft ? (u.current_site_id || 'site-dc') : (updatedShipment.site_id || u.current_site_id),
                site_code: isNowDraft ? (u.site_code || 'DC-MDC') : (updatedShipment.site_code || u.site_code),
                destination_site_id: updatedShipment.site_id || u.destination_site_id,
                current_owner: isNowDraft ? (u.current_owner || 'DC_MSPI-OWNED') : destOwner,
                updated_at: updatedShipment.updated_at
              };
            });
            try { saveInventoryToLocalStorage(nextInvSnapshot); } catch (e) {}
            dbStorage.setItem('mdc_inventory', nextInvSnapshot);
            return nextInvSnapshot;
          });
          if (supabase && nextInvSnapshot.length > 0) {
            const ctsUnitsUpdated = nextInvSnapshot
              .filter(u => isProtectedCtsUnit(u) && !u.is_deleted && String(u.status || '').toLowerCase() !== 'deleted')
              .map(u => ({ ...u, is_cts: true, is_fixably_synced: false, source: 'cts_stock' }));
            if (ctsUnitsUpdated.length > 0) {
              try {
                localStorage.setItem('mdc_cts_stock_registry_v2', JSON.stringify(ctsUnitsUpdated));
                dbStorage.setItem('mdc_cts_stock_registry_v2', ctsUnitsUpdated);
              } catch (e) {}
              queuedSavedRecordsUpsert(supabase, {
                id: 'master_cts_stock_registry',
                record_type: 'cts_registry',
                period_label: 'Master CTS Stock Registry',
                period_year: new Date().getFullYear(),
                period_month: new Date().getMonth() + 1,
                period_week: 1,
                notes: 'Permanent CTS (Convert to Stock) inventory registry — independent of Inventory Value imports',
                saved_by_name: currentUser?.fullName || 'Warehouse Staff',
                snapshot_data: { units: ctsUnitsUpdated },
                updated_at: updatedShipment.updated_at
              }, { debounceMs: 800 });
            }
          }
        }
      }

      if (supabase) {
        if (setCloudSyncStatus) setCloudSyncStatus(prev => ({ ...prev, isSaving: true }));
        try {
          const savedRecordPromise = supabase.from('saved_records').upsert({
            id: updatedShipment.id,
            record_type: 'shipment',
            period_label: updatedShipment.invoice_ref || updatedShipment.shipment_number,
            period_year: new Date().getFullYear(),
            period_month: new Date().getMonth() + 1,
            period_week: updatedShipment.week_number || 1,
            notes: updatedShipment.remarks || '',
            saved_by_name: updatedShipment.prepared_by_name || currentUser?.fullName || 'Warehouse Staff',
            saved_by_user_id: safeUUID(currentUser?.id),
            snapshot_data: updatedShipment,
            created_at: updatedShipment.created_at || new Date().toISOString(),
            updated_at: updatedShipment.updated_at
          }, { onConflict: 'id' });

          const shipmentQuery = isUUID(target.id)
            ? supabase.from('shipments').update({ status: resolvedStatus, updated_at: updatedShipment.updated_at }).eq('id', target.id)
            : supabase.from('shipments').update({ status: resolvedStatus, updated_at: updatedShipment.updated_at }).eq('shipment_number', target.shipment_number || target.invoice_ref);

          const [{ error: savedRecordError }, { error: shipmentError }] = await Promise.all([
            savedRecordPromise,
            shipmentQuery
          ]);

          if (savedRecordError) throw savedRecordError;
          if (shipmentError) throw shipmentError;
          if (setCloudSyncStatus) setCloudSyncStatus({ isSaving: false, lastSaved: new Date(), isOnline: true });
        } catch (dbErr) {
          console.warn('Fast shipment status update failed; using full save fallback:', dbErr.message);
          await saveShipment(updatedShipment);
        }
      }

      if (broadcastCloudEvent) {
        broadcastCloudEvent('SHIPMENT_SAVED', { shipmentId: updatedShipment.id });
        broadcastCloudEvent('DRAFT_UPDATED', { count: 0 });
        broadcastCloudEvent('SHIPMENT_STATUS_UPDATED', {
          id: updatedShipment.id,
          invoice_ref: updatedShipment.invoice_ref,
          status: resolvedStatus
        });
      }

      const readableLabel = resolvedStatus === 'pending_pickup' ? 'Ready for Pickup' : 'Draft';
      showToast?.(`Updated status of ${updatedShipment.invoice_ref || updatedShipment.shipment_number} to "${readableLabel}".`, 'success');
      return updatedShipment;
    }

    if (resolvedStatus === 'shipped') {
      const res = await confirmCourierPickup(target, extraData);
      return res?.shipment || updatedShipment;
    }

    await saveShipment(updatedShipment);

    if (broadcastCloudEvent) {
      broadcastCloudEvent('SHIPMENT_STATUS_UPDATED', {
        id: updatedShipment.id,
        invoice_ref: updatedShipment.invoice_ref,
        status: resolvedStatus
      });
    }

    const readableLabel = resolvedStatus === 'pending_pickup' ? 'Ready for Pickup' : (resolvedStatus === 'draft' ? 'Draft' : resolvedStatus);
    showToast?.(`Updated status of ${updatedShipment.invoice_ref || updatedShipment.shipment_number} to "${readableLabel}".`, 'success');

    return updatedShipment;
  };

  const reconcileCompletedDrafts = useCallback(async (explicitShipments = null, options = { silent: false }) => {
    const isSilent = Boolean(options?.silent);
    const listToReconcile = Array.isArray(explicitShipments) ? explicitShipments : (shipments || []);
    const { reconciledList, supersededDraftIds, count } = reconcileShipmentsAndDrafts(listToReconcile, { removeSuperseded: true }, sites);

    if (count === 0) {
      if (!isSilent) {
        showToast?.('All packing drafts and manifests are already fully synchronized with Shipments.', 'info');
      }
      return { success: true, count: 0 };
    }

    setShipments(reconciledList);
    try {
      localStorage.setItem('mdc_shipments', JSON.stringify(reconciledList));
    } catch (e) {}
    dbStorage.setItem('mdc_shipments', reconciledList);

    // Also clean any user draft localStorage keys matching superseded drafts
    try {
      if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('mdc_pack_draft_') || k === 'mdc_active_pack_draft')) {
            try {
              const d = JSON.parse(localStorage.getItem(k) || '{}');
              if (
                d &&
                (supersededDraftIds.includes(d.id) ||
                 supersededDraftIds.includes(d.invoice_ref) ||
                 supersededDraftIds.includes(d.shipment_number) ||
                 isDraftSupersededOrFulfilled(d, reconciledList, sites))
              ) {
                keysToRemove.push(k);
              }
            } catch (e) {}
          }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
      }
    } catch (e) {}

    if (supabase) {
      try {
        for (const draftId of supersededDraftIds) {
          try {
            await supabase.from('saved_records').delete().eq('id', draftId);
          } catch (delErr) {
            try {
              await supabase.from('saved_records').update({
                notes: '__SUPERSEDED_DRAFT__',
                snapshot_data: { isDeleted: true, isSuperseded: true },
                updated_at: new Date().toISOString()
              }).eq('id', draftId);
            } catch (innerE) {}
          }
        }

        await queuedSavedRecordsUpsert(supabase, {
          id: 'master_shipments_registry',
          record_type: 'shipments_registry',
          period_label: 'Master Shipments Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Master DC Outbound Shipments & Packing Lists',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: {
            shipments: reconciledList,
            updatedAt: new Date().toISOString()
          },
          updated_at: new Date().toISOString()
        }, { debounceMs: 500 });
      } catch (err) {
        console.warn('Draft cloud reconciliation error:', err.message);
      }
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('DRAFTS_RECONCILED', { count, supersededDraftIds });
    }

    showToast?.(`Synchronized & cleared ${count} old draft manifest(s) whose packages are completed in Shipments!`, 'success');
    return { success: true, count, supersededDraftIds };
  }, [shipments, sites, currentUser, showToast, broadcastCloudEvent]);

  const safeArchiveDraft = useCallback(async (draftId) => {
    if (!draftId) return { success: false, error: 'Draft ID required' };
    const target = (shipments || []).find(s => s.id === draftId || s.invoice_ref === draftId || s.shipment_number === draftId);
    if (!target) return { success: false, error: 'Draft not found' };

    const targetId = target.id || draftId;
    const targetRef = target.invoice_ref || '';
    const cleanNextList = (shipments || []).filter(s => s.id !== targetId && s.invoice_ref !== targetRef);

    setShipments(cleanNextList);
    try {
      localStorage.setItem('mdc_shipments', JSON.stringify(cleanNextList));
    } catch (e) {}
    dbStorage.setItem('mdc_shipments', cleanNextList);

    if (supabase) {
      try {
        await supabase.from('saved_records').delete().eq('id', targetId);
        await queuedSavedRecordsUpsert(supabase, {
          id: 'master_shipments_registry',
          record_type: 'shipments_registry',
          period_label: 'Master Shipments Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Master DC Outbound Shipments & Packing Lists',
          saved_by_name: currentUser?.fullName || 'Warehouse Staff',
          snapshot_data: {
            shipments: cleanNextList,
            updatedAt: new Date().toISOString()
          },
          updated_at: new Date().toISOString()
        }, { debounceMs: 500 });
      } catch (e) {
        console.warn('Cloud archive draft note:', e.message);
      }
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('DRAFT_ARCHIVED', { draftId: targetId });
    }

    showToast?.(`Removed draft manifest ${target.invoice_ref || target.shipment_number}. Preserved all active inventory units.`, 'info');
    return { success: true };
  }, [shipments, currentUser, showToast, broadcastCloudEvent]);

  return {
    shipments,
    setShipments,
    activePackDraft,
    setActivePackDraft,
    syncActivePackDraftToCloud,
    clearShipmentDraftItems,
    deleteShipment,
    safeArchiveDraft,
    reconcileCompletedDrafts,
    batchImportShipments,
    clearAllShipmentsData,
    saveShipment,
    updateShipmentStatus,
    confirmCourierPickup,
    confirmSiteReceive,
    loadArchivedShipments,
    isLoadingArchivedShipments,
    isShipmentArchived
  };
}

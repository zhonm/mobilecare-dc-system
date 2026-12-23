import { useState, useCallback, useEffect } from 'react';
import { supabase } from '../supabase/client';
import dbStorage from '../utils/dbStorage';
import { queuedSavedRecordsUpsert } from '../utils/savedRecordsQueue';
import { safeUUID, saveInventoryToLocalStorage, resolveSite } from '../utils/appContextHelpers';
import { formatSiteOwner, normalizeSiteCode, recordBatchTransfers } from '../services/transferHistoryService';
import { getTodayDateString } from '../utils/shipmentHelpers';
import {
  S2S_REGISTRY_DOC_ID,
  S2S_LOCAL_STORAGE_KEY,
  S2S_STATUS,
  normalizeS2SStatus,
  generateNextSiteTransferRef,
  validateSiteTransferPayload,
  applyS2STransferToUnits
} from '../utils/siteToSiteTransferEngine';

export function useSiteToSiteTransfers({
  currentUser,
  sites = [],
  setInventoryUnits,
  showToast,
  broadcastCloudEvent,
  logAuditEvent
}) {
  const [siteToSiteTransfers, setSiteToSiteTransfers] = useState(() => {
    try {
      const saved = localStorage.getItem(S2S_LOCAL_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {}
    return [];
  });

  // Hydrate from IndexedDB on mount if localStorage was empty
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const cached = await dbStorage.getItem(S2S_LOCAL_STORAGE_KEY);
        if (active && Array.isArray(cached) && cached.length > 0) {
          setSiteToSiteTransfers(prev => (prev.length === 0 ? cached : prev));
        }
      } catch (e) {}
    })();
    return () => { active = false; };
  }, []);

  const persistTransfersList = useCallback(async (nextList, actorName = null) => {
    const cleanList = Array.isArray(nextList) ? nextList : [];
    try {
      localStorage.setItem(S2S_LOCAL_STORAGE_KEY, JSON.stringify(cleanList));
    } catch (e) {}
    dbStorage.setItem(S2S_LOCAL_STORAGE_KEY, cleanList);

    if (supabase) {
      const nowIso = new Date().toISOString();
      try {
        await queuedSavedRecordsUpsert(supabase, {
          id: S2S_REGISTRY_DOC_ID,
          record_type: 'site_to_site_transfers_registry',
          period_label: 'Master Site-to-Site Transfers Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          notes: 'Direct branch-to-branch (S2S) part transfer packing lists & receipts',
          saved_by_name: actorName || currentUser?.fullName || 'Branch Staff',
          saved_by_user_id: safeUUID(currentUser?.id),
          snapshot_data: {
            transfers: cleanList,
            updatedAt: nowIso
          },
          updated_at: nowIso
        }, { immediate: true });
      } catch (err) {
        console.warn('[useSiteToSiteTransfers] Registry save notice:', err?.message || err);
      }
    }
  }, [currentUser]);

  const persistInventoryAfterS2S = useCallback(async (nextUnits, transfer, action, nowIso) => {
    if (!Array.isArray(nextUnits) || nextUnits.length === 0) return;
    try { saveInventoryToLocalStorage(nextUnits); } catch (e) {}
    dbStorage.setItem('mdc_inventory', nextUnits);

    if (!supabase) return;

    const actorName = currentUser?.fullName || 'Branch Staff';
    // 1. Update relational inventory_units rows for the transferred serials
    const serials = (transfer.items || [])
      .map(it => String(it?.serial_number || it?.serialNumber || '').trim().toUpperCase())
      .filter(Boolean);

    if (serials.length > 0) {
      try {
        if (action === 'confirm_receive') {
          await supabase
            .from('inventory_units')
            .update({
              status: 'in_stock',
              current_site_id: transfer.destination_site_id,
              received_at: transfer.received_at || nowIso,
              updated_at: nowIso
            })
            .in('serial_number', serials);
        } else if (action === 'create' || action === 'dispatch') {
          await supabase
            .from('inventory_units')
            .update({
              status: action === 'dispatch' ? 'in_transit' : 'packed',
              updated_at: nowIso
            })
            .in('serial_number', serials);
        } else if (action === 'rollback') {
          await supabase
            .from('inventory_units')
            .update({
              status: 'in_stock',
              current_site_id: transfer.origin_site_id,
              updated_at: nowIso
            })
            .in('serial_number', serials);
        }
      } catch (e) {
        console.warn('[useSiteToSiteTransfers] inventory_units update notice:', e?.message || e);
      }
    }

    // 2. Sync branch inventory registry (and DC live master when admin/superadmin)
    try {
      const isDcUnit = (u) => {
        const sId = String(u.current_site_id || u.site_id || '').toLowerCase();
        const sCode = String(u.site_code || '').toUpperCase();
        return sId === 'site-dc' || sCode === 'DC-MDC' || sCode === 'DC' || Boolean(u.is_dc);
      };
      const branchUnits = nextUnits.filter(u => !isDcUnit(u));
      if (branchUnits.length > 0) {
        queuedSavedRecordsUpsert(supabase, {
          id: 'master_branch_inventory_registry',
          record_type: 'inventory_master',
          period_label: 'Master Branch Inventory Registry',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: 1,
          notes: 'Authoritative In-Stock branch inventory across all retail ASP sites',
          saved_by_name: actorName,
          snapshot_data: { units: branchUnits },
          updated_at: nowIso
        }, { debounceMs: 800 });
      }

      const role = String(currentUser?.role || '').toLowerCase();
      if (role === 'superadmin' || role === 'admin' || currentUser?.isSuperAdmin) {
        queuedSavedRecordsUpsert(supabase, {
          id: 'live_master_dc_inventory',
          record_type: 'inventory_master',
          period_label: 'Live Master DC Inventory',
          period_year: new Date().getFullYear(),
          period_month: new Date().getMonth() + 1,
          period_week: 1,
          notes: 'Master DC In-Stock inventory pool across all accounts',
          saved_by_name: actorName,
          snapshot_data: { units: nextUnits },
          updated_at: nowIso
        }, { debounceMs: 1000 });
      }
    } catch (e) {
      console.warn('[useSiteToSiteTransfers] inventory registry sync notice:', e?.message || e);
    }
  }, [currentUser]);

  // 1. Create a new Site-to-Site Transfer & Packing List
  const createSiteToSiteTransfer = useCallback(async ({
    originSiteId,
    destinationSiteId,
    items = [],
    courier = 'Lalamove',
    trackingNumber = '',
    transferSlipNumber = '',
    totalBoxes = 1,
    remarks = '',
    preparedByName = ''
  }) => {
    const originSite = resolveSite(originSiteId, sites);
    const destinationSite = resolveSite(destinationSiteId, sites);

    const validation = validateSiteTransferPayload({ originSite, destinationSite, items });
    if (!validation.valid) {
      showToast?.(validation.error, 'error');
      return { success: false, error: validation.error };
    }

    const nowIso = new Date().toISOString();
    const actorName = String(preparedByName || currentUser?.fullName || currentUser?.name || 'Branch Staff').trim();
    const transferRef = generateNextSiteTransferRef(siteToSiteTransfers);

    const normalizedItems = items.map((it, idx) => ({
      id: it.id || `s2s-item-${Date.now()}-${idx}`,
      unit_id: it.unit_id || it.id || null,
      part_id: it.part_id || null,
      part_number: String(it.part_number || it.partNumber || '').trim().toUpperCase(),
      description: String(it.description || '').trim(),
      model: String(it.model || it.iphone_model || '').trim(),
      serial_number: String(it.serial_number || it.serialNumber || '').trim().toUpperCase(),
      stock_type: it.stock_type || 'MSPI-Owned / C/I REP',
      stocking_price: Number(it.stocking_price || it.part_value || 0) || 0,
      box_number: Number(it.box_number) || 1
    }));

    const declaredValueUsd = normalizedItems.reduce((sum, it) => sum + (Number(it.stocking_price) || 0), 0);

    const newTransfer = {
      id: `s2s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      transfer_ref: transferRef,
      transfer_type: 'site_to_site',
      status: S2S_STATUS.PENDING_PICKUP,
      origin_site_id: originSite.id,
      origin_site_code: originSite.code,
      origin_site_name: originSite.name,
      origin_site_address: originSite.address || '',
      destination_site_id: destinationSite.id,
      destination_site_code: destinationSite.code,
      destination_site_name: destinationSite.name,
      destination_site_address: destinationSite.address || '',
      items: normalizedItems,
      total_units: normalizedItems.length,
      total_boxes: Number(totalBoxes) || 1,
      declared_value_usd: declaredValueUsd,
      declared_value_php: declaredValueUsd * 100,
      courier: String(courier || 'Lalamove').trim(),
      tracking_number: String(trackingNumber || '').trim(),
      transfer_slip_number: String(transferSlipNumber || '').trim(),
      remarks: String(remarks || '').trim(),
      prepared_by_id: currentUser?.id || null,
      prepared_by_name: actorName,
      prepared_by_role: currentUser?.role || 'parts_management',
      dispatched_at: null,
      dispatched_by_name: '',
      pickup_date: '',
      rider_name: '',
      rider_phone: '',
      received_at: null,
      received_date: '',
      received_by_id: null,
      received_by_name: '',
      receiving_condition: '',
      receiving_notes: '',
      created_at: nowIso,
      updated_at: nowIso
    };

    const nextList = [newTransfer, ...(siteToSiteTransfers || [])];
    setSiteToSiteTransfers(nextList);

    let nextUnits = [];
    if (setInventoryUnits) {
      setInventoryUnits(prev => {
        nextUnits = applyS2STransferToUnits(prev, newTransfer, 'create', { nowIso, actorName, actorId: currentUser?.id });
        return nextUnits;
      });
    }

    await persistTransfersList(nextList, actorName);
    await persistInventoryAfterS2S(nextUnits, newTransfer, 'create', nowIso);

    if (broadcastCloudEvent) {
      broadcastCloudEvent('S2S_TRANSFER_UPDATED', { transferId: newTransfer.id, action: 'create' });
      broadcastCloudEvent('BRANCH_STOCK_UPDATED', { siteId: originSite.id });
    }
    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'CREATE_SITE_TO_SITE_TRANSFER',
        entityType: 'site_to_site_transfer',
        entityId: newTransfer.transfer_ref,
        details: `Created S2S transfer ${newTransfer.transfer_ref}: ${originSite.code} -> ${destinationSite.code} (${normalizedItems.length} part(s))`
      });
    }

    showToast?.(`Site-to-Site Transfer ${transferRef} created (${originSite.code} → ${destinationSite.code}).`, 'success');
    return { success: true, transfer: newTransfer };
  }, [siteToSiteTransfers, sites, currentUser, setInventoryUnits, persistTransfersList, persistInventoryAfterS2S, broadcastCloudEvent, logAuditEvent, showToast]);

  // 2. Mark S2S Transfer as Dispatched / Picked Up by Courier
  const dispatchSiteToSiteTransfer = useCallback(async (transferId, dispatchDetails = {}) => {
    const target = (siteToSiteTransfers || []).find(t => t.id === transferId || t.transfer_ref === transferId);
    if (!target) {
      showToast?.('Site-to-Site transfer record not found.', 'error');
      return { success: false, error: 'Not found' };
    }

    const nowIso = new Date().toISOString();
    const actorName = currentUser?.fullName || currentUser?.name || 'Branch Staff';
    const updatedTransfer = {
      ...target,
      status: S2S_STATUS.IN_TRANSIT,
      courier: dispatchDetails.courier || target.courier,
      tracking_number: dispatchDetails.trackingNumber !== undefined ? String(dispatchDetails.trackingNumber).trim() : target.tracking_number,
      transfer_slip_number: dispatchDetails.transferSlipNumber !== undefined ? String(dispatchDetails.transferSlipNumber).trim() : target.transfer_slip_number,
      rider_name: dispatchDetails.riderName !== undefined ? String(dispatchDetails.riderName).trim() : String(target.rider_name || '').trim(),
      rider_phone: dispatchDetails.riderPhone !== undefined ? String(dispatchDetails.riderPhone).trim() : String(target.rider_phone || '').trim(),
      pickup_date: String(dispatchDetails.pickupDate || getTodayDateString()).trim(),
      dispatched_at: nowIso,
      dispatched_by_name: actorName,
      updated_at: nowIso
    };

    const nextList = (siteToSiteTransfers || []).map(t => (t.id === target.id ? updatedTransfer : t));
    setSiteToSiteTransfers(nextList);

    let nextUnits = [];
    if (setInventoryUnits) {
      setInventoryUnits(prev => {
        nextUnits = applyS2STransferToUnits(prev, updatedTransfer, 'dispatch', { nowIso, actorName, actorId: currentUser?.id });
        return nextUnits;
      });
    }

    await persistTransfersList(nextList, actorName);
    await persistInventoryAfterS2S(nextUnits, updatedTransfer, 'dispatch', nowIso);

    if (broadcastCloudEvent) {
      broadcastCloudEvent('S2S_TRANSFER_UPDATED', { transferId: updatedTransfer.id, action: 'dispatch' });
    }
    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'DISPATCH_SITE_TO_SITE_TRANSFER',
        entityType: 'site_to_site_transfer',
        entityId: updatedTransfer.transfer_ref,
        details: `Dispatched S2S transfer ${updatedTransfer.transfer_ref} via ${updatedTransfer.courier}${updatedTransfer.tracking_number ? ` (Tracking: ${updatedTransfer.tracking_number})` : ''}`
      });
    }

    showToast?.(`Transfer ${updatedTransfer.transfer_ref} marked as In Transit to ${updatedTransfer.destination_site_code}.`, 'success');
    return { success: true, transfer: updatedTransfer };
  }, [siteToSiteTransfers, currentUser, setInventoryUnits, persistTransfersList, persistInventoryAfterS2S, broadcastCloudEvent, logAuditEvent, showToast]);

  // 3. Confirm Receipt at Destination Branch (or by DC/Superadmin) -> Auto-adds parts to Destination Stock On Hand
  const confirmSiteToSiteReceive = useCallback(async (transferId, receiveDetails = {}) => {
    const target = (siteToSiteTransfers || []).find(t => t.id === transferId || t.transfer_ref === transferId);
    if (!target) {
      showToast?.('Site-to-Site transfer record not found.', 'error');
      return { success: false, error: 'Not found' };
    }
    if (normalizeS2SStatus(target.status) === S2S_STATUS.RECEIVED_CONFIRMED) {
      showToast?.(`Transfer ${target.transfer_ref} is already confirmed received.`, 'info');
      return { success: true, transfer: target };
    }

    const nowIso = new Date().toISOString();
    const receiverName = String(receiveDetails.receivedByName || currentUser?.fullName || currentUser?.name || 'Branch Staff').trim();
    const receivedDate = String(receiveDetails.receivedDate || getTodayDateString()).trim();

    const updatedTransfer = {
      ...target,
      status: S2S_STATUS.RECEIVED_CONFIRMED,
      pickup_date: target.pickup_date || receivedDate,
      received_at: nowIso,
      received_date: receivedDate,
      received_by_id: currentUser?.id || null,
      received_by_name: receiverName,
      receiving_condition: String(receiveDetails.receivingCondition || 'Good Condition (All parts intact & verified)').trim(),
      receiving_notes: String(receiveDetails.receivingNotes || `Confirmed receipt at ${target.destination_site_code}`).trim(),
      confirmed_by_dc: Boolean(currentUser?.role === 'superadmin' || currentUser?.role === 'admin' || currentUser?.isSuperAdmin),
      updated_at: nowIso
    };

    const nextList = (siteToSiteTransfers || []).map(t => (t.id === target.id ? updatedTransfer : t));
    setSiteToSiteTransfers(nextList);

    let nextUnits = [];
    if (setInventoryUnits) {
      setInventoryUnits(prev => {
        nextUnits = applyS2STransferToUnits(prev, updatedTransfer, 'confirm_receive', {
          nowIso,
          actorName: receiverName,
          actorId: currentUser?.id
        });
        return nextUnits;
      });
    }

    // Record permanent part transfer history entries
    try {
      const fromCode = normalizeSiteCode(updatedTransfer.origin_site_code);
      const toCode = normalizeSiteCode(updatedTransfer.destination_site_code);
      const xferBatch = (updatedTransfer.items || []).map(it => ({
        partNumber: it.part_number,
        serialNumber: it.serial_number || null,
        fromSiteCode: fromCode,
        toSiteCode: toCode,
        fromOwner: formatSiteOwner(fromCode),
        toOwner: formatSiteOwner(toCode),
        transferType: 'Site-to-Site Transfer',
        manifestRef: updatedTransfer.transfer_ref,
        userName: receiverName,
        userId: currentUser?.id || null,
        transferDate: updatedTransfer.received_at
      }));
      if (xferBatch.length > 0) recordBatchTransfers(xferBatch);
    } catch (e) {}

    await persistTransfersList(nextList, receiverName);
    await persistInventoryAfterS2S(nextUnits, updatedTransfer, 'confirm_receive', nowIso);

    if (broadcastCloudEvent) {
      broadcastCloudEvent('S2S_TRANSFER_UPDATED', { transferId: updatedTransfer.id, action: 'confirm_receive' });
      broadcastCloudEvent('BRANCH_STOCK_UPDATED', { siteId: updatedTransfer.destination_site_id });
      broadcastCloudEvent('BRANCH_STOCK_UPDATED', { siteId: updatedTransfer.origin_site_id });
    }
    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'CONFIRM_SITE_TO_SITE_RECEIVE',
        entityType: 'site_to_site_transfer',
        entityId: updatedTransfer.transfer_ref,
        details: `Confirmed S2S receipt ${updatedTransfer.transfer_ref} at ${updatedTransfer.destination_site_code} by ${receiverName} (${(updatedTransfer.items || []).length} part(s) added to destination stock)`
      });
    }

    showToast?.(
      `Receipt confirmed! ${(updatedTransfer.items || []).length} part(s) from ${updatedTransfer.origin_site_code} are now in ${updatedTransfer.destination_site_code} Stock On Hand.`,
      'success'
    );
    return { success: true, transfer: updatedTransfer };
  }, [siteToSiteTransfers, currentUser, setInventoryUnits, persistTransfersList, persistInventoryAfterS2S, broadcastCloudEvent, logAuditEvent, showToast]);

  // 4. DC / Superadmin Edit S2S Transfer
  const updateSiteToSiteTransfer = useCallback(async (transferId, updates = {}) => {
    const target = (siteToSiteTransfers || []).find(t => t.id === transferId || t.transfer_ref === transferId);
    if (!target) {
      showToast?.('Site-to-Site transfer not found.', 'error');
      return { success: false, error: 'Not found' };
    }

    const nowIso = new Date().toISOString();
    const actorName = currentUser?.fullName || currentUser?.name || 'DC Admin';

    let nextDest = {
      destination_site_id: target.destination_site_id,
      destination_site_code: target.destination_site_code,
      destination_site_name: target.destination_site_name,
      destination_site_address: target.destination_site_address || ''
    };
    if (updates.destination_site_id && updates.destination_site_id !== target.destination_site_id) {
      const resolvedDest = resolveSite(updates.destination_site_id, sites);
      if (resolvedDest?.id) {
        nextDest = {
          destination_site_id: resolvedDest.id,
          destination_site_code: resolvedDest.code,
          destination_site_name: resolvedDest.name,
          destination_site_address: resolvedDest.address || ''
        };
      }
    }

    const updatedTransfer = {
      ...target,
      ...nextDest,
      courier: updates.courier !== undefined ? String(updates.courier).trim() : target.courier,
      tracking_number: updates.tracking_number !== undefined ? String(updates.tracking_number).trim() : target.tracking_number,
      transfer_slip_number: updates.transfer_slip_number !== undefined ? String(updates.transfer_slip_number).trim() : target.transfer_slip_number,
      rider_name: updates.rider_name !== undefined ? String(updates.rider_name).trim() : target.rider_name,
      pickup_date: updates.pickup_date !== undefined ? String(updates.pickup_date).trim() : target.pickup_date,
      total_boxes: updates.total_boxes !== undefined ? (Number(updates.total_boxes) || 1) : target.total_boxes,
      remarks: updates.remarks !== undefined ? String(updates.remarks).trim() : target.remarks,
      status: updates.status ? normalizeS2SStatus(updates.status) : target.status,
      edited_by_name: actorName,
      updated_at: nowIso
    };

    const nextList = (siteToSiteTransfers || []).map(t => (t.id === target.id ? updatedTransfer : t));
    setSiteToSiteTransfers(nextList);

    await persistTransfersList(nextList, actorName);

    if (broadcastCloudEvent) {
      broadcastCloudEvent('S2S_TRANSFER_UPDATED', { transferId: updatedTransfer.id, action: 'edit' });
    }
    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'EDIT_SITE_TO_SITE_TRANSFER',
        entityType: 'site_to_site_transfer',
        entityId: updatedTransfer.transfer_ref,
        details: `Edited S2S transfer ${updatedTransfer.transfer_ref} by ${actorName}`
      });
    }

    showToast?.(`Updated Site-to-Site Transfer ${updatedTransfer.transfer_ref}.`, 'success');
    return { success: true, transfer: updatedTransfer };
  }, [siteToSiteTransfers, sites, currentUser, persistTransfersList, broadcastCloudEvent, logAuditEvent, showToast]);

  // 5. DC / Superadmin Delete S2S Transfer (with optional stock rollback to origin branch)
  const deleteSiteToSiteTransfer = useCallback(async (transferId, { restoreOriginStock = true } = {}) => {
    const target = (siteToSiteTransfers || []).find(t => t.id === transferId || t.transfer_ref === transferId);
    if (!target) {
      showToast?.('Site-to-Site transfer not found.', 'error');
      return { success: false, error: 'Not found' };
    }

    const nowIso = new Date().toISOString();
    const actorName = currentUser?.fullName || currentUser?.name || 'DC Admin';
    const nextList = (siteToSiteTransfers || []).filter(t => t.id !== target.id);
    setSiteToSiteTransfers(nextList);

    let nextUnits = [];
    if (restoreOriginStock && setInventoryUnits) {
      setInventoryUnits(prev => {
        nextUnits = applyS2STransferToUnits(prev, target, 'rollback', { nowIso, actorName, actorId: currentUser?.id });
        return nextUnits;
      });
    }

    await persistTransfersList(nextList, actorName);
    if (restoreOriginStock && nextUnits.length > 0) {
      await persistInventoryAfterS2S(nextUnits, target, 'rollback', nowIso);
    }

    if (broadcastCloudEvent) {
      broadcastCloudEvent('S2S_TRANSFER_UPDATED', { transferId: target.id, action: 'delete' });
      broadcastCloudEvent('BRANCH_STOCK_UPDATED', { siteId: target.origin_site_id });
      broadcastCloudEvent('BRANCH_STOCK_UPDATED', { siteId: target.destination_site_id });
    }
    if (typeof logAuditEvent === 'function') {
      logAuditEvent({
        action: 'DELETE_SITE_TO_SITE_TRANSFER',
        entityType: 'site_to_site_transfer',
        entityId: target.transfer_ref,
        details: `Deleted S2S transfer ${target.transfer_ref} (${target.origin_site_code} -> ${target.destination_site_code}) by ${actorName}${restoreOriginStock ? ' — stock restored to origin site' : ''}`
      });
    }

    showToast?.(
      `Deleted Site-to-Site Transfer ${target.transfer_ref}${restoreOriginStock ? ` and restored part(s) to ${target.origin_site_code}` : ''}.`,
      'success'
    );
    return { success: true };
  }, [siteToSiteTransfers, currentUser, setInventoryUnits, persistTransfersList, persistInventoryAfterS2S, broadcastCloudEvent, logAuditEvent, showToast]);

  return {
    siteToSiteTransfers,
    setSiteToSiteTransfers,
    createSiteToSiteTransfer,
    dispatchSiteToSiteTransfer,
    confirmSiteToSiteReceive,
    updateSiteToSiteTransfer,
    deleteSiteToSiteTransfer
  };
}

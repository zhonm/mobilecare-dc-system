// UUID Format Validation Helpers to prevent PostgreSQL UUID syntax crashes
export const isUUID = (str) => typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
export const safeUUID = (str) => isUUID(str) ? str : null;

// Universal site resolver: matches ID (UUID), site code (e.g. 'APP NPM', 'DC-MDC'), or partial slug
export function resolveSite(siteIdOrCode, sitesList = [], fallbackCodeOrName = '') {
  const list = Array.isArray(sitesList) && sitesList.length > 0
    ? sitesList
    : (() => {
        try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
      })();

  const raw = String(siteIdOrCode || '').trim();
  const rawLower = raw.toLowerCase();

  if (!raw || rawLower === 'site-dc' || rawLower === 'dc' || rawLower === 'dc-mdc') {
    const dcSite = list.find(s => s.is_dc || (s.code && s.code.toUpperCase().includes('DC')));
    if (dcSite) return dcSite;
    if (list[0]) return list[0];
    return { id: 'site-dc', code: 'DC-MDC', name: 'Distribution Center (DC)' };
  }

  // 1. Direct match on ID (UUID)
  let found = list.find(s => s.id && String(s.id).toLowerCase() === rawLower);
  if (found) return found;

  // 2. Direct match on Code
  found = list.find(s => s.code && String(s.code).toLowerCase() === rawLower);
  if (found) return found;

  // 3. Slug or normalized alphanumeric match (e.g. 'site-app-npm' -> 'app npm' or 'npm', plus Fixably aliases VER->ASPVN, MAG->APPRM, CBO->ASPCOT)
  const rawSlug = rawLower.replace(/^site-/, '').replace(/[^a-z0-9]/g, '');
  const slugAliasMap = {
    ver: 'aspvn',
    aspver: 'aspvn',
    vn: 'aspvn',
    mag: 'apprm',
    appmag: 'apprm',
    rm: 'apprm',
    cbo: 'aspcot',
    cot: 'aspcot',
    appilo: 'aspilo',
    aur: 'appaur'
  };
  const cleanSlug = slugAliasMap[rawSlug] || rawSlug;
  if (cleanSlug) {
    found = list.find(s => {
      const sClean = String(s.code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return sClean && (sClean === cleanSlug || sClean.endsWith(cleanSlug) || cleanSlug.endsWith(sClean));
    });
    if (found) return found;
  }

  // 4. Name partial match
  found = list.find(s => s.name && s.name.toLowerCase().includes(rawLower.replace(/^site-/, '')));
  if (found) return found;

  // 4b. If siteIdOrCode was an unhydrated UUID, retry using explicit fallback site code/name before falling back to list[0]
  const fb = String(fallbackCodeOrName || '').trim();
  if (fb && fb.toLowerCase() !== rawLower) {
    return resolveSite(fb, list);
  }

  // 5. Fallback if list is populated
  if (list.length > 0) return list[0];

  // 6. Safe fallback: NEVER return raw UUID as site code
  const isHexUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
  const safeCode = isHexUUID ? 'APP NPM' : (raw.startsWith('site-') ? raw.replace('site-', '').toUpperCase().replace('-', ' ') : (raw || 'BRANCH'));

  return {
    id: raw || 'site-branch',
    code: safeCode,
    name: 'MobileCare - Service Branch'
  };
}

// Helper: Determine if an ID, code, or site object represents Central DC
export function isDcSite(siteIdOrCode, sitesList = []) {
  if (!siteIdOrCode) return false;
  const clean = String(siteIdOrCode).trim().toLowerCase();
  if (clean === 'site-dc' || clean === 'dc' || clean === 'dc-mdc' || clean.startsWith('dc-')) return true;
  const list = Array.isArray(sitesList) && sitesList.length > 0
    ? sitesList
    : (() => {
        try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
      })();
  const match = list.find(s => String(s.id).toLowerCase() === clean || String(s.code).toLowerCase() === clean);
  return Boolean(match && match.is_dc);
}

// Helper to guarantee serialized units that are in an active draft or saved shipments maintain their 'packed' or 'shipped' status
export function reconcileUnitsWithPackedDrafts(units = [], shipmentsList = [], explicitDraft = null, activeStations = null) {
  const inputUnits = Array.isArray(units) ? units : [];
  if (inputUnits.length === 0 && (!shipmentsList || shipmentsList.length === 0) && !explicitDraft && !activeStations && typeof window === 'undefined') {
    return [];
  }

  let deletedSerialsSet = new Set();
  let clearedSitesMap = {};
  if (typeof localStorage !== 'undefined' || typeof window !== 'undefined') {
    try {
      const deletedSerials = JSON.parse(localStorage.getItem('mdc_deleted_unit_serials') || '[]');
      deletedSerialsSet = new Set(deletedSerials.map(s => String(s).trim().toUpperCase()));
    } catch (e) {}
    try {
      clearedSitesMap = JSON.parse(localStorage.getItem('mdc_cleared_site_timestamps') || '{}');
    } catch (e) {}
  }

  const packedSerialsMap = new Map();

  // 1. Check explicit draft from caller
  if (explicitDraft && Array.isArray(explicitDraft.items) && explicitDraft.status !== 'shipped' && explicitDraft.status !== 'delivered') {
    explicitDraft.items.forEach(it => {
      const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
      if (s) {
        packedSerialsMap.set(s, {
          status: 'packed',
          box_number: it.box_number || 1,
          current_site_id: explicitDraft.site_id || 'site-dc',
          shipped_at: explicitDraft.shipment_date || new Date().toISOString(),
          isDraft: true
        });
      }
    });
  }

  // 1.5 Check active remote packing stations across all concurrent users
  const stationsToScan = activeStations 
    ? (Array.isArray(activeStations) ? activeStations : Object.values(activeStations))
    : (typeof window !== 'undefined' && window.__mdc_active_packing_stations ? Object.values(window.__mdc_active_packing_stations) : []);

  if (Array.isArray(stationsToScan)) {
    stationsToScan.forEach(st => {
      if (st && st.isPacking !== false) {
        if (Array.isArray(st.items)) {
          st.items.forEach(it => {
            const s = String(it.serial_number || it.serialNumber || (typeof it === 'string' ? it : '')).trim().toUpperCase();
            if (s) {
              packedSerialsMap.set(s, {
                status: 'packed',
                box_number: it.box_number || 1,
                current_site_id: st.siteId || 'site-dc',
                site_code: st.siteCode || null,
                shipped_at: new Date().toISOString(),
                isDraft: true,
                reservedBy: st.userName || 'Peer Station'
              });
            }
          });
        }
        if (Array.isArray(st.serials)) {
          st.serials.forEach(sn => {
            const s = String(sn || '').trim().toUpperCase();
            if (s && !packedSerialsMap.has(s)) {
              packedSerialsMap.set(s, {
                status: 'packed',
                box_number: 1,
                current_site_id: st.siteId || 'site-dc',
                site_code: st.siteCode || null,
                shipped_at: new Date().toISOString(),
                isDraft: true,
                reservedBy: st.userName || 'Peer Station'
              });
            }
          });
        }
      }
    });
  }

  // 2. Scan ALL user-scoped drafts in localStorage (mdc_pack_draft_*) + legacy mdc_active_pack_draft
  if (typeof window !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('mdc_pack_draft_') || key === 'mdc_active_pack_draft')) {
          const saved = localStorage.getItem(key);
          if (saved) {
            const d = JSON.parse(saved);
            if (d && Array.isArray(d.items) && d.status !== 'shipped' && d.status !== 'delivered' && d.status !== 'cancelled') {
              if (explicitDraft && d.id && d.id === explicitDraft.id) {
                continue;
              }
              const draftEventTime = d.updated_at || d.created_at || d.shipment_date || null;
              d.items.forEach(it => {
                const s = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
                if (s) {
                  packedSerialsMap.set(s, {
                    status: 'packed',
                    box_number: it.box_number || 1,
                    current_site_id: d.site_id || 'site-dc',
                    shipped_at: draftEventTime,
                    event_time: draftEventTime,
                    isDraft: true
                  });
                }
              });
            }
          }
        }
      }
    } catch (e) {}
  }

  // 3. Check all finalized shipments in shipmentsList or from localStorage
  let effectiveShipments = shipmentsList;
  if ((!effectiveShipments || effectiveShipments.length === 0) && typeof window !== 'undefined') {
    try {
      const savedSh = localStorage.getItem('mdc_shipments');
      if (savedSh) effectiveShipments = JSON.parse(savedSh);
    } catch (e) {}
  }

  if (Array.isArray(effectiveShipments)) {
    effectiveShipments.forEach(sh => {
      if (sh && Array.isArray(sh.items) && sh.status !== 'cancelled') {
        const rawSiteId = sh.site_id || sh.siteId || sh.destination_site_id || sh.target_site_id || sh.destinationSiteId || '';
        const rawSiteCode = sh.site_code || sh.siteCode || sh.destination_site_code || sh.targetSiteCode || sh.destination || '';
        const sId = String(rawSiteId).toLowerCase();
        const sCode = String(rawSiteCode).toUpperCase();
        const isBranchSite = sId !== 'site-dc' && sCode !== 'DC-MDC' && sCode !== 'DC' && (Boolean(sId) || Boolean(sCode));

        const clearTime = clearedSitesMap['ENTIRE_SYSTEM'] ||
          (isBranchSite && clearedSitesMap['ALL_BRANCHES']) ||
          clearedSitesMap[sh.site_id] ||
          clearedSitesMap[sh.site_code] ||
          clearedSitesMap[sId] ||
          clearedSitesMap[sCode] ||
          clearedSitesMap[rawSiteId] ||
          clearedSitesMap[rawSiteCode] ||
          null;

        if (clearTime) {
          const shDateStr = sh.received_at || sh.received_date || sh.shipment_date || sh.created_at || 0;
          const isPriorToClear = !shDateStr || new Date(shDateStr).getTime() <= new Date(clearTime).getTime();
          if (isPriorToClear) {
            // Completed historical shipment prior to clear time: do NOT synthesize into site inventory!
            return;
          }
        }

        const isReceived = sh.status === 'received_confirmed' || sh.status === 'delivered' || sh.status === 'received';
        const isShipped = !isReceived && (sh.status === 'shipped' || sh.status === 'in_transit');
        const targetStatus = isReceived ? 'in_stock' : (isShipped ? 'shipped' : 'packed');
        const shipDateStr = sh.shipment_date || sh.created_at || new Date().toISOString();
        const recvDateStr = sh.received_at || sh.received_date || shipDateStr;
        const shEventTime = sh.received_at || sh.received_date || sh.updated_at || sh.created_at || sh.shipment_date || null;
        const receiverName = sh.received_by_name || sh.receiving_signature || 'Branch Staff';

        sh.items.forEach(it => {
          const s = String(it.serial_number || it.serialNumber || (typeof it === 'string' ? it : '')).trim().toUpperCase();
          if (s && !deletedSerialsSet.has(s) && !packedSerialsMap.has(s)) {
            packedSerialsMap.set(s, {
              status: targetStatus,
              box_number: it.box_number || 1,
              current_site_id: rawSiteId || 'site-dc',
              site_code: rawSiteCode || null,
              shipped_at: shipDateStr,
              received_at: isReceived ? recvDateStr : null,
              received_by: isReceived ? receiverName : null,
              event_time: shEventTime,
              isDraft: false,
              part_number: it.part_number,
              description: it.description,
              part_id: it.part_id,
              shipment_id: sh.id
            });
          }
        });
      }
    });
  }

  // Universal used parts registry cross-check to guarantee terminal used parts persistence across shipments and refreshes
  let usedSerialsMap = new Map();
  if (typeof localStorage !== 'undefined' || typeof window !== 'undefined') {
    try {
      const reg = JSON.parse(localStorage.getItem('mdc_master_used_parts_registry') || '[]');
      if (Array.isArray(reg)) {
        reg.forEach(r => {
          const s = String(r?.serial_number || '').trim().toUpperCase();
          if (s) usedSerialsMap.set(s, r);
        });
      }
    } catch (e) {}
    try {
      const repUsage = JSON.parse(localStorage.getItem('mdc_repair_usage') || '[]');
      if (Array.isArray(repUsage)) {
        repUsage.forEach(r => {
          const s = String(r?.serial_number || '').trim().toUpperCase();
          if (s && !usedSerialsMap.has(s)) usedSerialsMap.set(s, r);
        });
      }
    } catch (e) {}
  }

  const seenSerials = new Set();
  const validBaseUnits = (inputUnits || []).filter(u => {
    if (!u || u.is_deleted || u.status === 'deleted') return false;
    const s = String(u.serial_number || '').trim().toUpperCase();
    if (s && deletedSerialsSet.has(s)) return false;

    const uSiteId = String(u.current_site_id || u.siteId || u.site_id || '').toLowerCase();
    const uSiteCode = String(u.site_code || u.siteCode || '').toUpperCase();
    const isBranch = uSiteId !== 'site-dc' && uSiteCode !== 'DC-MDC' && uSiteCode !== 'DC' && (Boolean(uSiteId) || Boolean(uSiteCode));
    const uClearTime = clearedSitesMap['ENTIRE_SYSTEM'] ||
      (isBranch && clearedSitesMap['ALL_BRANCHES']) ||
      clearedSitesMap[u.current_site_id] ||
      clearedSitesMap[u.site_code] ||
      clearedSitesMap[uSiteId] ||
      clearedSitesMap[uSiteCode] ||
      null;

    if (uClearTime) {
      const uClearTimeMs = new Date(uClearTime).getTime();
      const uUpdatedMs = u.updated_at ? new Date(u.updated_at).getTime() : 0;
      const uReceivedMs = (u.received_at || u.created_at) ? new Date(u.received_at || u.created_at).getTime() : 0;
      const effectiveDateMs = uUpdatedMs || uReceivedMs;
      if (!effectiveDateMs || effectiveDateMs <= uClearTimeMs) {
        return false;
      }
    }
    return true;
  });

  const updatedUnits = validBaseUnits.map(u => {
    const s = String(u.serial_number || '').trim().toUpperCase();
    seenSerials.add(s);
    const packInfo = packedSerialsMap.get(s);
    const usedInfo = usedSerialsMap.get(s);

    if (usedInfo) {
      // If unit was newly scanned into DC in_stock AFTER the used_at timestamp, preserve the new DC intake
      const uSiteId = String(u.current_site_id || u.siteId || u.site_id || '').toLowerCase();
      const uSiteCode = String(u.site_code || u.siteCode || '').toUpperCase();
      const isUnitAtDc = uSiteId === 'site-dc' || uSiteCode === 'DC-MDC' || uSiteCode === 'DC' || (!uSiteId && !uSiteCode);
      const uReceiveTimeMs = Math.max(
        u.received_at ? new Date(u.received_at).getTime() : 0,
        u.updated_at ? new Date(u.updated_at).getTime() : 0
      );
      const usedTimeMs = usedInfo.used_at ? new Date(usedInfo.used_at).getTime() : 0;
      const isActiveCtsUnit = Boolean(
        isProtectedCtsUnit(u) ||
        u.status === 'on_hold' ||
        (u.status === 'in_stock' && (
          /\bCTS\b/i.test(String(u.intake_assignment || '')) ||
          String(u.intake_assignment || '').toUpperCase().includes('CONVERT TO STOCK') ||
          u.cts_origin_site ||
          u.cts_repair_id
        ))
      );
      if (!isActiveCtsUnit && !(u.status === 'in_stock' && isUnitAtDc && uReceiveTimeMs > 0 && usedTimeMs > 0 && uReceiveTimeMs > usedTimeMs)) {
        // Guaranteed terminal used status
        return {
          ...u,
          ...(packInfo ? {
            box_number: packInfo.box_number || u.box_number || 1,
            current_site_id: packInfo.current_site_id || u.current_site_id,
            site_code: packInfo.site_code || u.site_code,
            shipped_at: packInfo.shipped_at || u.shipped_at,
            received_at: packInfo.received_at || u.received_at,
            received_by: packInfo.received_by || u.received_by
          } : {}),
          status: 'used',
          work_order_number: usedInfo.work_order_number || u.work_order_number || null,
          usage_notes: usedInfo.usage_notes || u.usage_notes || null,
          used_at: usedInfo.used_at || u.used_at || new Date().toISOString(),
          dateUsed: usedInfo.date_used || (usedInfo.used_at ? String(usedInfo.used_at).substring(0, 10) : (u.dateUsed || null)),
          used_by_name: usedInfo.used_by || usedInfo.used_by_name || u.used_by_name || null,
          notes: u.notes || usedInfo.usage_notes || 'Used in Repair'
        };
      }
    }

    if (packInfo) {
      // Guard: If unit is currently in_stock at DC and was received/updated AFTER the historical shipment/draft,
      // do NOT overwrite the newly received DC unit with the older shipment!
      const uSiteId = String(u.current_site_id || u.siteId || u.site_id || '').toLowerCase();
      const uSiteCode = String(u.site_code || u.siteCode || '').toUpperCase();
      const isUnitAtDc = uSiteId === 'site-dc' || uSiteCode === 'DC-MDC' || uSiteCode === 'DC' || (!uSiteId && !uSiteCode);
      const uReceiveTimeMs = Math.max(
        u.received_at ? new Date(u.received_at).getTime() : 0,
        u.updated_at ? new Date(u.updated_at).getTime() : 0
      );
      const packEventTimeMs = Math.max(
        packInfo.event_time ? new Date(packInfo.event_time).getTime() : 0,
        packInfo.received_at ? new Date(packInfo.received_at).getTime() : 0,
        packInfo.shipped_at ? new Date(packInfo.shipped_at).getTime() : 0
      );
      const isActiveCtsUnit = Boolean(
        isProtectedCtsUnit(u) ||
        u.status === 'on_hold' ||
        (u.status === 'in_stock' && (
          /\bCTS\b/i.test(String(u.intake_assignment || '')) ||
          String(u.intake_assignment || '').toUpperCase().includes('CONVERT TO STOCK') ||
          u.cts_origin_site ||
          u.cts_repair_id
        ))
      );
      if (isActiveCtsUnit || (u.status === 'in_stock' && isUnitAtDc && uReceiveTimeMs > 0 && packEventTimeMs > 0 && uReceiveTimeMs > packEventTimeMs)) {
        return u;
      }

      // Terminal lifecycle protection: If a unit is already used, outtake, or transferred,
      // a historical received shipment must NOT downgrade its status back to in_stock!
      const isTerminalLifecycle = u.status === 'used' || u.status === 'outtake' || u.status === 'transferred' || Boolean(u.used_at) || Boolean(u.outtake_at) || Boolean(u.transferred_at);
      const effectiveStatus = (isTerminalLifecycle && packInfo.status === 'in_stock')
        ? u.status
        : packInfo.status;

      return {
        ...u,
        status: effectiveStatus,
        box_number: packInfo.box_number || u.box_number || 1,
        current_site_id: packInfo.current_site_id || u.current_site_id,
        site_code: packInfo.site_code || u.site_code,
        shipped_at: packInfo.shipped_at || u.shipped_at,
        received_at: packInfo.received_at || u.received_at,
        received_by: packInfo.received_by || u.received_by
      };
    }
    // Preserve existing unit state (if unit is already packed or shipped in database, preserve it)
    return u;
  });

  // Ensure any serialized unit in a finalized shipment (e.g. received or shipped) exists in inventory
  packedSerialsMap.forEach((packInfo, s) => {
    if (!seenSerials.has(s) && !packInfo.isDraft && !deletedSerialsSet.has(s)) {
      const pSiteId = String(packInfo.current_site_id || '').toLowerCase();
      const pSiteCode = String(packInfo.site_code || '').toUpperCase();
      const isBranch = pSiteId !== 'site-dc' && pSiteCode !== 'DC-MDC' && pSiteCode !== 'DC';
      const pClearTime = clearedSitesMap['ENTIRE_SYSTEM'] ||
        (isBranch && clearedSitesMap['ALL_BRANCHES']) ||
        clearedSitesMap[packInfo.current_site_id] ||
        clearedSitesMap[packInfo.site_code] ||
        clearedSitesMap[pSiteId] ||
        clearedSitesMap[pSiteCode] ||
        null;

      if (pClearTime) {
        const pDateStr = packInfo.received_at || packInfo.shipped_at;
        if (!pDateStr || new Date(pDateStr).getTime() <= new Date(pClearTime).getTime()) {
          return;
        }
      }

      const usedInfo = usedSerialsMap.get(s);
      const isUsed = Boolean(usedInfo);
      const effStatus = isUsed ? 'used' : packInfo.status;

      updatedUnits.push({
        id: `unit-${s}`,
        part_id: packInfo.part_id || null,
        part_number: packInfo.part_number || '',
        description: packInfo.description || '',
        serial_number: s,
        status: effStatus,
        box_number: packInfo.box_number || 1,
        current_site_id: packInfo.current_site_id || 'site-dc',
        site_code: packInfo.site_code || null,
        shipped_at: packInfo.shipped_at || null,
        received_at: packInfo.received_at || null,
        received_by: packInfo.received_by || null,
        work_order_number: usedInfo?.work_order_number || null,
        usage_notes: usedInfo?.usage_notes || null,
        used_at: usedInfo?.used_at || null,
        dateUsed: usedInfo?.date_used || (usedInfo?.used_at ? String(usedInfo.used_at).substring(0, 10) : null),
        used_by_name: usedInfo?.used_by || usedInfo?.used_by_name || null,
        notes: isUsed ? (usedInfo?.usage_notes || 'Used in Repair') : 'On-hand',
        created_at: packInfo.shipped_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      seenSerials.add(s);
    }
  });

  return updatedUnits;
}

// Check if system master data has been explicitly cleared to empty slate
export const isExplicitlyCleared = () => {
  try {
    return localStorage.getItem('mdc_is_cleared') === 'true';
  } catch {
    return false;
  }
};

/**
 * Compacts a unit object into a lightweight representation (~120 bytes vs ~800 bytes).
 * Ensures thousands of units fit safely within Safari's 5MB localStorage origin quota.
 */
export function compactInventoryUnit(u) {
  if (!u) return null;
  const s = String(u.serial_number || u.s || '').trim().toUpperCase();
  if (!s) return null;
  const p = String(u.part_number || u.p || '').trim().toUpperCase();
  const siteCode = String(u.site_code || u.c || 'BRANCH').trim().toUpperCase();
  const c = {
    s,
    p,
    d: u.description || u.d || 'Service Replacement Part',
    c: siteCode,
    t: u.status || u.t || 'in_stock'
  };
  if (u.current_site_id && u.current_site_id !== u.i) c.i = u.current_site_id;
  if (u.site_name) c.sn = u.site_name;
  if (u.work_order_number) c.w = u.work_order_number;
  if (u.repair_number) c.rn = u.repair_number;
  if (u.product_kbb) c.kb = u.product_kbb;
  if (u.used_by_name || u.used_by) c.ub = u.used_by_name || u.used_by;
  if (u.used_at) c.u = u.used_at;
  if (u.usage_notes) c.n = u.usage_notes;
  if (u.notes && u.notes !== `${siteCode} Stock`) c.nt = u.notes;
  if (u.intake_assignment && u.intake_assignment !== `${siteCode} Stock`) c.ia = u.intake_assignment;
  if (u.received_at) c.r = u.received_at;
  if (u.stocking_price && Number(u.stocking_price) !== 99) c.pr = Number(u.stocking_price);
  if (u.raw_serial && u.raw_serial !== s) c.rs = u.raw_serial;
  if (u.po_id) c.po = u.po_id;
  if (u.po_number) c.pn = u.po_number;
  if (u.outtake_at) c.oa = u.outtake_at;
  if (u.outtake_reason) c.or = u.outtake_reason;
  if (u.transferred_at) c.ta = u.transferred_at;
  if (u.transfer_slip_number) c.ts = u.transfer_slip_number;
  if (u.transferred_to_site_code) c.tc = u.transferred_to_site_code;
  if (u.box_number && u.box_number !== 1) c.b = u.box_number;
  if (u.updated_at) c.up = u.updated_at;
  if (u.is_cts || String(u.intake_assignment || '').toUpperCase().includes('CTS') || String(u.status || '').toLowerCase() === 'on_hold' || u.cts_origin_site || u.cts_repair_id || u.cts_imported_at) {
    c.ct = 1;
  } else if (u.is_fixably_synced || String(u.source || '').includes('fixably')) {
    c.fx = 1;
  }
  if (u.is_unserialized) c.un = 1;
  if (u.cts_model) c.cm = u.cts_model;
  if (u.cts_repair_id) c.cr = u.cts_repair_id;
  if (u.cts_co_number) c.cc = u.cts_co_number;
  if (u.cts_ar_number) c.ca = u.cts_ar_number;
  if (u.cts_stock_type) c.cs = u.cts_stock_type;
  if (u.cts_origin_site) c.co = u.cts_origin_site;
  if (u.cts_received_date) c.cd = u.cts_received_date;
  if (u.cts_imported_at) c.ci = u.cts_imported_at;
  if (u.cts_remarks || u.remarks) c.rk = u.cts_remarks || u.remarks;
  if (u.cts_part_description) c.cp = u.cts_part_description;
  return c;
}

/**
 * Returns true if a unit (or raw DB inventory_units row) belongs to CTS (Convert to Stock).
 * CTS stock is managed independently of Fixably Inventory Value imports and must NEVER
 * be overwritten, merged, or removed when an Inventory Value file is imported.
 */
export function isProtectedCtsUnit(u) {
  if (!u || typeof u !== 'object') return false;
  const st = String(u.status || '').toLowerCase();
  if (u.is_deleted || st === 'deleted' || st === 'used') return false;
  if (st === 'on_hold' || u.is_cts === true) return true;
  const assignUpper = String(u.intake_assignment || '').toUpperCase();
  const rawNotes = String(u.notes || '');
  // Strip __META__ JSON suffix before checking notes so keys like "cts_model":null never trigger a false positive
  const notesPrefixUpper = (rawNotes.includes('__META__:') ? rawNotes.split('__META__:')[0] : rawNotes).toUpperCase();
  return Boolean(
    /\bCTS\b/.test(assignUpper) ||
    assignUpper.includes('CONVERT TO STOCK') ||
    /\bCTS\b/.test(notesPrefixUpper) ||
    notesPrefixUpper.includes('CONVERT TO STOCK')
  );
}

/**
 * Re-expands a compact unit representation back into a full unit object.
 */
export function expandInventoryUnit(c) {
  if (!c) return null;
  if (c.serial_number) return c; // Already a full unit object
  const s = String(c.s || '').trim().toUpperCase();
  if (!s) return null;
  const siteCode = String(c.c || 'BRANCH').trim().toUpperCase();
  const isCts = Boolean(c.ct || c.co || c.cr || c.ci || c.t === 'on_hold' || String(c.ia || '').toUpperCase().includes('CTS'));
  return {
    id: (!isCts && c.fx) ? `unit-fixably-${s}` : `unit-${s}`,
    serial_number: s,
    part_number: c.p || '',
    description: c.d || 'Service Replacement Part',
    site_code: siteCode,
    site_name: c.sn || (siteCode === 'DC-MDC' || siteCode === 'DC' ? 'Distribution Center' : `${siteCode} Branch`),
    current_site_id: c.i || (siteCode === 'DC-MDC' || siteCode === 'DC' ? 'site-dc' : `site-${siteCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}`),
    status: c.t || 'in_stock',
    work_order_number: c.w || null,
    repair_number: c.rn || null,
    product_kgb: s,
    product_kbb: c.kb || null,
    used_by_name: c.ub || null,
    used_at: c.u || null,
    usage_notes: c.n || null,
    notes: c.nt || `${siteCode} Stock`,
    intake_assignment: c.ia || (siteCode === 'DC-MDC' || siteCode === 'DC' ? 'MDC - Forecasting' : `${siteCode} Stock`),
    received_at: c.r || new Date().toISOString(),
    stocking_price: c.pr || 99,
    raw_serial: c.un ? '' : (c.rs || s),
    raw_serial_number: c.un ? '' : (c.rs || s),
    display_serial: c.un ? 'Non-Serialized' : s,
    is_unserialized: Boolean(c.un),
    is_cts: isCts,
    is_fixably_synced: isCts ? false : Boolean(c.fx),
    ...(isCts ? { source: 'cts_stock' } : (c.fx ? { source: 'fixably_inventory_value' } : {})),
    po_id: c.po || null,
    po_number: c.pn || null,
    outtake_at: c.oa || null,
    outtake_reason: c.or || null,
    transferred_at: c.ta || null,
    transfer_slip_number: c.ts || null,
    transferred_to_site_code: c.tc || null,
    box_number: c.b || 1,
    ...(c.cm ? { cts_model: c.cm, iphone_model: c.cm } : {}),
    ...(c.cr ? { cts_repair_id: c.cr } : {}),
    ...(c.cc ? { cts_co_number: c.cc } : {}),
    ...(c.ca ? { cts_ar_number: c.ca } : {}),
    ...(c.cs ? { cts_stock_type: c.cs } : {}),
    ...(c.co ? { cts_origin_site: c.co } : {}),
    ...(c.cd ? { cts_received_date: c.cd } : {}),
    ...(c.ci ? { cts_imported_at: c.ci } : {}),
    ...(c.rk ? { cts_remarks: c.rk, remarks: c.rk } : {}),
    ...(c.cp ? { cts_part_description: c.cp } : {}),
    updated_at: c.up || c.r || new Date().toISOString()
  };
}

/**
 * Safely persists inventory units to localStorage without triggering QuotaExceededError in WebKit/Safari.
 * Automatically falls back to compact serialization if JSON payload is large.
 */
export function saveInventoryToLocalStorage(units) {
  if (typeof localStorage === 'undefined' || !Array.isArray(units)) return;
  // For large datasets (>2,500 units), skip expensive full JSON.stringify passes that exceed
  // browser 5MB localStorage quotas and block the main thread; IndexedDB (dbStorage) holds the full dataset.
  if (units.length > 2500) {
    try {
      const ctsUnits = [];
      const activeUnits = [];
      const recentUsed = [];
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (!u) continue;
        if (isProtectedCtsUnit(u)) {
          ctsUnits.push(compactInventoryUnit(u));
        } else if (String(u.status || '').toLowerCase() !== 'used') {
          if (activeUnits.length < 2000) activeUnits.push(compactInventoryUnit(u));
        } else if (recentUsed.length < 500) {
          recentUsed.push(compactInventoryUnit(u));
        }
      }
      const subset = ctsUnits.concat(activeUnits).concat(recentUsed).filter(Boolean);
      const serialized = JSON.stringify(subset);
      if (serialized.length <= 1500000) {
        localStorage.setItem('mdc_inventory', serialized);
      }
    } catch {
      // IndexedDB is authoritative for large inventory sets; avoid noisy quota warnings
    }
    return;
  }

  try {
    const fullJson = JSON.stringify(units);
    // Safari origin quota is ~5MB total. If payload is > 1.2MB, directly compact to stay under quota safely
    if (fullJson.length > 1200000) {
      const compacted = units.map(compactInventoryUnit).filter(Boolean);
      localStorage.setItem('mdc_inventory', JSON.stringify(compacted));
      return;
    }
    localStorage.setItem('mdc_inventory', fullJson);
  } catch {
    try {
      const compacted = units.map(compactInventoryUnit).filter(Boolean);
      localStorage.setItem('mdc_inventory', JSON.stringify(compacted));
    } catch {
      // IndexedDB holds the full inventory dataset
    }
  }
}

/**
 * Reads and rehydrates inventory units from localStorage, transparently expanding compact representations.
 */
export function readInventoryFromLocalStorage() {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem('mdc_inventory');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return [];
    if (parsed[0] && parsed[0].s && !parsed[0].serial_number) {
      return parsed.map(expandInventoryUnit).filter(Boolean);
    }
    return parsed;
  } catch {
    return [];
  }
}

// Authority check helper: Superadmins and Admins have full operational delete authority, and users can delete their own records
export function canUserDeleteRecord(record, user) {
  if (!record || !user) return false;

  // 1. Superadmins and Admins have full administrative authority to manage and delete records and units
  const userRole = String(user.role || '').trim().toLowerCase();
  const userPosition = String(user.rolePosition || user.position || '').trim().toLowerCase();
  if (
    userRole === 'superadmin' ||
    userRole === 'admin' ||
    user.isSuperAdmin ||
    user.isAdmin ||
    userPosition.includes('superadmin') ||
    userPosition.includes('admin') ||
    userPosition.includes('supervisor') ||
    userPosition.includes('specialist')
  ) {
    return true;
  }

  const userId = String(user.id || '').trim().toLowerCase();
  const userEmail = String(user.email || '').trim().toLowerCase();
  const userName = String(user.fullName || '').trim().toLowerCase();

  const savedById = String(
    record.saved_by_id ||
    record.saved_by_user_id ||
    record.userId ||
    record.created_by_id ||
    record.user_id ||
    record.received_by_id ||
    ''
  ).trim().toLowerCase();

  const savedByName = String(
    record.saved_by_name ||
    record.prepared_by_name ||
    record.created_by ||
    record.received_by_name ||
    record.received_by ||
    record.userName ||
    ''
  ).trim().toLowerCase();

  const savedByEmail = String(
    record.saved_by_email ||
    record.userEmail ||
    record.email ||
    record.received_by_email ||
    ''
  ).trim().toLowerCase();

  // Match by User ID
  if (savedById && userId && savedById === userId) return true;
  // Match by User Email
  if (savedByEmail && userEmail && savedByEmail === userEmail) return true;
  // Match by Full Name
  if (savedByName && userName && (savedByName === userName || savedByName.includes(userName) || userName.includes(savedByName))) return true;

  // Match by Assigned Branch Site
  const userSiteId = String(user.siteId || user.site_id || '').trim().toLowerCase();
  const userSiteCode = String(user.siteCode || user.site_code || '').trim().toLowerCase();
  const recordSiteId = String(record.current_site_id || record.site_id || record.siteId || '').trim().toLowerCase();
  const recordSiteCode = String(record.site_code || record.siteCode || '').trim().toLowerCase();

  if (userSiteId && (userSiteId === recordSiteId || userSiteId === recordSiteCode)) return true;
  if (userSiteCode && (userSiteCode === recordSiteCode || userSiteCode === recordSiteId)) return true;

  // Fallback: If record was created without creator info or generic warehouse staff, allow
  if (!savedById && !savedByName && !savedByEmail) return true;
  if (savedByName === 'warehouse staff' || savedByName === 'dc warehouse' || savedByName === 'system') return true;

  return false;
}

// Generate authentic 17-character Apple Serial Number matching genuine replacement parts
export function generateAppleSerialNumber(poNumber, partNumber, index = 0, description = '') {
  const descLower = (description || '').toLowerCase();
  const pn = String(partNumber || '').trim().toUpperCase();
  const isBattery = descLower.includes('battery') || pn.startsWith('661-36918') || pn.startsWith('661-35885') || pn.startsWith('661-22294') || pn.startsWith('661-21996') || pn.startsWith('661-30373');
  const isDisplay = descLower.includes('display') || descLower.includes('screen') || pn.startsWith('661-30366') || pn.startsWith('661-36915') || pn.startsWith('661-21988');

  const prefix = isBattery ? 'F8Y' : (isDisplay ? 'G9P' : 'GH3');
  const cleanPo = String(poNumber || 'MDC2026').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const seedStr = `${cleanPo}-${pn}-${index}`;

  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) {
    hash = ((hash << 5) - hash) + seedStr.charCodeAt(i);
    hash |= 0;
  }
  const absHash = Math.abs(hash);
  const partCode = pn.replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase() || 'PART';
  const hexPart = absHash.toString(16).toUpperCase().padStart(8, '0').slice(-6);
  const suffixChars = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const char1 = suffixChars[(absHash) % suffixChars.length];
  const char2 = suffixChars[(absHash >> 3) % suffixChars.length];
  const char3 = suffixChars[(absHash >> 6) % suffixChars.length];
  const char4 = suffixChars[(absHash >> 9) % suffixChars.length];

  return `${prefix}${partCode}${hexPart}${char1}${char2}${char3}${char4}`.slice(0, 17);
}

// Universal Date Normalizer: Converts any date format (e.g. '02-Sep-2026', '2026-09-08T...', '09/08/2026') into standard ISO YYYY-MM-DD
export function normalizeDateToIso(dateInput) {
  if (!dateInput) return new Date().toISOString().split('T')[0];
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    if (!trimmed) return new Date().toISOString().split('T')[0];

    // Already YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    // ISO string with T: e.g. 2026-09-08T...
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed.split('T')[0];

    // Match DD-MMM-YYYY or DD-MMM-YY (e.g. 02-Sep-2026, 02-SEP-2026, 2-Sep-26, 02 Sep 2026)
    const dMonYMatch = trimmed.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{2,4})$/);
    if (dMonYMatch) {
      const day = dMonYMatch[1].padStart(2, '0');
      const monthStr = dMonYMatch[2].slice(0, 3).toLowerCase();
      let year = dMonYMatch[3];
      if (year.length === 2) {
        year = `20${year}`;
      }
      const monthMap = {
        jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
        jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
      };
      const month = monthMap[monthStr];
      if (month) {
        return `${year}-${month}-${day}`;
      }
    }

    // Match YYYY-MMM-DD (e.g. 2026-Sep-02)
    const yMonDMatch = trimmed.match(/^(\d{4})[-/\s]([A-Za-z]{3,9})[-/\s](\d{1,2})$/);
    if (yMonDMatch) {
      const year = yMonDMatch[1];
      const monthStr = yMonDMatch[2].slice(0, 3).toLowerCase();
      const day = yMonDMatch[3].padStart(2, '0');
      const monthMap = {
        jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
        jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
      };
      const month = monthMap[monthStr];
      if (month) {
        return `${year}-${month}-${day}`;
      }
    }

    // Match MM/DD/YYYY or DD/MM/YYYY
    const mdyMatch = trimmed.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (mdyMatch) {
      const p1 = parseInt(mdyMatch[1], 10);
      const p2 = parseInt(mdyMatch[2], 10);
      const year = mdyMatch[3];
      if (p1 > 12) {
        return `${year}-${String(p2).padStart(2, '0')}-${String(p1).padStart(2, '0')}`;
      } else {
        return `${year}-${String(p1).padStart(2, '0')}-${String(p2).padStart(2, '0')}`;
      }
    }

    // Native Date parser fallback
    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  } else if (dateInput instanceof Date && !isNaN(dateInput.getTime())) {
    const y = dateInput.getFullYear();
    const m = String(dateInput.getMonth() + 1).padStart(2, '0');
    const d = String(dateInput.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return new Date().toISOString().split('T')[0];
}

// Format intake record to match Supabase dc_intake_records table schema perfectly
export function formatDcIntakeRecordForDb(rec, currentUser = null) {
  if (!rec) return null;
  const items = Array.isArray(rec.items) ? rec.items : [];
  const totalUnits = parseInt(rec.total_units !== undefined && rec.total_units !== null ? rec.total_units : items.length, 10) || 0;
  const cleanDate = normalizeDateToIso(rec.intake_date || rec.intakeDate || rec.created_at);

  return {
    id: String(rec.id),
    record_name: String(rec.record_name || rec.id),
    intake_date: cleanDate,
    po_id: safeUUID(rec.po_id),
    po_number: rec.po_number || null,
    supplier: rec.supplier || rec.supplier_name || 'Apple South Asia Pte Ltd',
    total_units: totalUnits,
    saved_by_name: rec.saved_by_name || currentUser?.fullName || 'Zhon Manaois',
    saved_by_user_id: safeUUID(rec.saved_by_user_id || rec.saved_by_id || currentUser?.id),
    notes: rec.notes || null,
    category_breakdown: rec.category_breakdown || {},
    items: items,
    is_manual_intake: rec.is_manual_intake === true,
    created_at: rec.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
}

// Parse database row from dc_intake_records table into standardized operational intake record object
export function parseDcIntakeRecordFromDb(row) {
  if (!row) return null;
  let rawItems = [];
  if (Array.isArray(row.items)) {
    rawItems = row.items;
  } else if (typeof row.items === 'string') {
    try {
      const parsed = JSON.parse(row.items);
      if (Array.isArray(parsed)) rawItems = parsed;
    } catch (e) {}
  }

  let rawExpectedItems = [];
  if (Array.isArray(row.expected_items)) {
    rawExpectedItems = row.expected_items;
  } else if (typeof row.expected_items === 'string') {
    try {
      const parsed = JSON.parse(row.expected_items);
      if (Array.isArray(parsed)) rawExpectedItems = parsed;
    } catch (e) {}
  }

  const totalUnits = parseInt(row.total_units !== undefined && row.total_units !== null ? row.total_units : rawItems.length, 10) || 0;
  const expectedUnits = parseInt(row.expected_units, 10) || null;
  const isDone = row.status === 'completed' || row.status === 'fulfilled' || (expectedUnits ? totalUnits >= expectedUnits : totalUnits > 0);
  const cleanDate = normalizeDateToIso(row.intake_date || row.created_at);

  return {
    id: String(row.id),
    record_name: String(row.record_name || row.id),
    intake_date: cleanDate,
    po_id: row.po_id || null,
    po_number: row.po_number || null,
    invoice_ref: row.invoice_ref || null,
    sales_order_no: row.sales_order_no || null,
    supplier_name: row.supplier || row.supplier_name || 'Direct Barcode Intake',
    supplier: row.supplier || row.supplier_name || 'Direct Barcode Intake',
    total_units: totalUnits,
    expected_units: expectedUnits,
    total_value: Number(row.total_value) || rawItems.reduce((acc, it) => acc + Number(it.stocking_price || it.price || 99), 0),
    expected_value: Number(row.expected_value) || 0,
    saved_by_name: row.saved_by_name || 'Zhon Manaois',
    saved_by_id: row.saved_by_user_id || row.saved_by_id || null,
    saved_by_user_id: row.saved_by_user_id || row.saved_by_id || null,
    notes: row.notes || '',
    category_breakdown: row.category_breakdown || {},
    items: rawItems,
    expected_items: rawExpectedItems,
    is_manual_intake: row.is_manual_intake === true,
    status: isDone ? 'completed' : (row.status || (totalUnits > 0 ? 'in_progress' : 'pending')),
    created_at: row.created_at || new Date().toISOString(),
    updated_at: row.updated_at || new Date().toISOString()
  };
}

// Check if a shipment/manifest is received/confirmed and permanently locked from system deletion
export function isLockedConfirmedShipment(shipment) {
  if (!shipment) return false;
  const status = String(shipment.status || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return status === 'receivedconfirmed' || status === 'delivered' || status === 'completed';
}

// Deterministic UUID generator: converts any string (like 'shp-8515656' or 'site-bhs') into a valid, consistent UUID
export function toValidUUID(str) {
  if (!str) return '00000000-0000-0000-0000-000000000000';
  if (isUUID(str)) return str;
  let hash = 0;
  let hash2 = 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash) + s.charCodeAt(i);
    hash |= 0;
    hash2 = ((hash2 << 7) - hash2) + s.charCodeAt(i) * 31;
    hash2 |= 0;
  }
  const hex1 = Math.abs(hash).toString(16).padStart(8, '0');
  const hex2 = Math.abs(hash2).toString(16).padStart(8, '0');
  const hex3 = Math.abs(hash ^ hash2).toString(16).padStart(8, '0');
  const hex4 = Math.abs((hash << 3) ^ hash2).toString(16).padStart(8, '0');
  const fullHex = (hex1 + hex2 + hex3 + hex4).slice(0, 32);
  return `${fullHex.slice(0, 8)}-${fullHex.slice(8, 12)}-4${fullHex.slice(13, 16)}-a${fullHex.slice(17, 20)}-${fullHex.slice(20, 32)}`;
}

// Format shipment record to match Supabase shipments table schema perfectly
export function formatShipmentForDb(s, sitesList = []) {
  if (!s) return null;

  const resolved = resolveSite(s.site_id || s.site_code || s.destination_site_code || s.destination_site_name || s.site_name, sitesList);
  let validSiteId;
  if (resolved && isUUID(resolved.id)) {
    validSiteId = resolved.id;
  } else if (isUUID(s.site_id)) {
    validSiteId = s.site_id;
  } else if (resolved?.id) {
    validSiteId = toValidUUID(resolved.id);
  } else {
    validSiteId = toValidUUID(s.site_id || s.site_code || 'site-hub');
  }

  const shipmentId = isUUID(s.id) ? s.id : toValidUUID(s.id || s.shipment_number || s.invoice_ref);
  const rawStatus = String(s.status || 'draft').trim().toLowerCase().replace(/[\s-]+/g, '_');
  let validStatus;
  if (rawStatus.includes('confirm') || rawStatus === 'received_confirmed' || rawStatus === 'delivered') {
    validStatus = 'received_confirmed';
  } else if (rawStatus === 'shipped' || rawStatus === 'in_transit') {
    validStatus = 'shipped';
  } else if (rawStatus === 'pending_pickup' || rawStatus === 'ready_for_pickup' || rawStatus === 'ready_for_dispatch' || rawStatus === 'ready') {
    validStatus = 'pending_pickup';
  } else if (rawStatus === 'draft' || rawStatus === 'packing') {
    validStatus = rawStatus;
  } else {
    validStatus = 'draft';
  }

  return {
    id: shipmentId,
    shipment_number: String(s.shipment_number || s.invoice_ref || `SHP-${Date.now()}`),
    invoice_ref: s.invoice_ref || s.shipment_number || null,
    site_id: validSiteId,
    allocation_cycle_id: safeUUID(s.allocation_cycle_id),
    week_number: parseInt(s.week_number || 1, 10) || 1,
    shipment_date: s.shipment_date || s.pickup_date || new Date().toISOString().split('T')[0],
    carrier: s.carrier || 'Lite Express',
    tracking_number: s.tracking_number || null,
    total_boxes: parseInt(s.total_boxes || s.box_count || 1, 10) || 1,
    status: validStatus,
    prepared_by_name: (s.prepared_by_name && s.prepared_by_name !== 'Warehouse Staff') ? s.prepared_by_name : (s.saved_by_name || 'Zhon Manaois'),
    verified_by_name: s.verified_by_name || 'Anjo Alcazar',
    receiving_signature: s.receiving_signature || s.received_by_name || null,
    remarks: s.remarks || 'KGB PARTS',
    created_by: safeUUID(s.created_by || s.prepared_by_id),
    created_at: s.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
}

// Format shipment items to match Supabase shipment_items table schema perfectly
export function formatShipmentItemsForDb(s, inventoryUnits = [], partsList = [], currentUser = null, usersList = []) {
  if (!s || !Array.isArray(s.items) || s.items.length === 0) return [];
  const shipmentId = isUUID(s.id) ? s.id : toValidUUID(s.id || s.shipment_number || s.invoice_ref);
  
  const knownPartIds = new Set();
  const partsMap = new Map();
  if (Array.isArray(partsList)) {
    partsList.forEach(p => {
      if (p && isUUID(p.id)) {
        knownPartIds.add(p.id);
        if (p.part_number) partsMap.set(String(p.part_number).toUpperCase().trim(), p.id);
      }
    });
  }

  const knownUnitIds = new Set();
  const unitsMap = new Map();
  if (Array.isArray(inventoryUnits)) {
    inventoryUnits.forEach(u => {
      if (u && isUUID(u.id)) {
        knownUnitIds.add(u.id);
        if (u.serial_number) unitsMap.set(String(u.serial_number).toUpperCase().trim(), u.id);
      }
    });
  }

  // Resolve valid UUID for scanned_by (only if user ID is known to avoid foreign key violations)
  const rawUserId = currentUser?.id;
  let validScannedBy = null;
  if (rawUserId && isUUID(rawUserId)) {
    if (Array.isArray(usersList) && usersList.length > 0) {
      if (usersList.some(u => u && (u.id === rawUserId || u.email === currentUser?.email))) {
        validScannedBy = rawUserId;
      }
    } else {
      validScannedBy = rawUserId;
    }
  }

  return s.items.map((it, idx) => {
    const cleanSerial = String(it.serial_number || it.serialNumber || '').trim().toUpperCase();
    const existingU = inventoryUnits.find(u => String(u.serial_number || '').toUpperCase() === cleanSerial);
    const rawPn = String(it.part_number || existingU?.part_number || '').toUpperCase().trim();
    
    // Resolve valid UUID for part_id (strictly verified against known db parts to prevent foreign key violation)
    let validPartId = null;
    if (partsMap.has(rawPn)) {
      validPartId = partsMap.get(rawPn);
    } else if (isUUID(it.part_id) && knownPartIds.has(it.part_id)) {
      validPartId = it.part_id;
    } else if (isUUID(existingU?.part_id) && knownPartIds.has(existingU.part_id)) {
      validPartId = existingU.part_id;
    }

    // Resolve valid UUID for inventory_unit_id (strictly verified against known db units to prevent foreign key violation)
    let validUnitId = null;
    if (unitsMap.has(cleanSerial)) {
      validUnitId = unitsMap.get(cleanSerial);
    } else if (isUUID(existingU?.id) && knownUnitIds.has(existingU.id)) {
      validUnitId = existingU.id;
    } else if (isUUID(it.id) && knownUnitIds.has(it.id)) {
      validUnitId = it.id;
    }

    // Draft item IDs may be inventory unit IDs. Shipment item IDs are table-wide
    // keys, so derive a stable key from the owning shipment instead.
    const itemId = toValidUUID(`shipment-item-${shipmentId}-${cleanSerial}-${idx}`);

    return {
      id: itemId,
      shipment_id: shipmentId,
      inventory_unit_id: validUnitId,
      part_id: validPartId,
      serial_number: cleanSerial,
      box_number: it.box_number || 1,
      scanned_at: it.scanned_at || s.shipment_date || new Date().toISOString(),
      scanned_by: validScannedBy
    };
  }).filter(r => r.serial_number);
}

/**
 * Convert a positive 1-based integer to bijective base-26 alphabetic sequence
 * 1 -> A, 2 -> B, ..., 26 -> Z, 27 -> AA, 28 -> AB, ..., 52 -> AZ, 53 -> BA, ..., 702 -> ZZ, 703 -> AAA
 */
export function indexToSequenceLetters(n) {
  let num = Number(n);
  if (!num || num < 1 || isNaN(num)) return 'A';
  let result = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    num = Math.floor((num - 1) / 26);
  }
  return result;
}

/**
 * Convert an alphabetic sequence to 1-based index
 * A -> 1, B -> 2, ..., Z -> 26, AA -> 27, AB -> 28, ..., ZZ -> 702, AAA -> 703
 */
export function sequenceLettersToIndex(str) {
  if (!str || typeof str !== 'string') return 0;
  const clean = str.trim().toUpperCase();
  let result = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code < 65 || code > 90) return 0;
    result = result * 26 + (code - 64);
  }
  return result;
}

/**
 * Extracts sequence letters from an invoice reference token for a specific dateCode (MMDDYY)
 */
export function extractSeqLettersFromRef(refStr, targetDateCode) {
  if (!refStr || typeof refStr !== 'string') return null;
  const clean = refStr.trim().toUpperCase();
  // Matches DCOWNED#MMDDYY[LETTERS] or variants, with letters at the end or cleanly delimited
  const regex = new RegExp(`(?:DCOWNED[#\\-_]?)?${targetDateCode}([A-Z]+)(?:[^A-Z0-9]|$)`, 'i');
  const match = clean.match(regex);
  if (match && match[1]) {
    return match[1].toUpperCase();
  }
  return null;
}

// Generate auto-sequenced Invoice Reference: DCOWNED# + MMDDYY + Letters (e.g. DCOWNED#090326A ... DCOWNED#090326Z -> DCOWNED#090326AA, DCOWNED#090326AB)
export function generateNextInvoiceRef(shipmentsList = [], date = new Date()) {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const yy = String(date.getFullYear()).slice(-2);
  const dateCode = `${mm}${dd}${yy}`; // e.g. "090326"

  const usedIndices = new Set();
  const list = Array.isArray(shipmentsList) ? shipmentsList : [];

  const checkAndRecordRef = (rawRef) => {
    if (!rawRef) return;
    const letters = extractSeqLettersFromRef(String(rawRef), dateCode);
    if (letters) {
      const idx = sequenceLettersToIndex(letters);
      if (idx > 0) {
        usedIndices.add(idx);
      }
    }
  };

  list.forEach(s => {
    checkAndRecordRef(s.invoice_ref);
    checkAndRecordRef(s.invoiceRef);
    checkAndRecordRef(s.shipment_number);
    // Only check s.id if it contains DCOWNED to avoid false matches on UUIDs or random timestamps
    if (s.id && String(s.id).toUpperCase().includes('DCOWNED')) {
      checkAndRecordRef(s.id);
    }
  });

  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('mdc_pack_draft_') || key === 'mdc_active_pack_draft')) {
          const d = JSON.parse(localStorage.getItem(key) || '{}');
          checkAndRecordRef(d.invoice_ref);
          checkAndRecordRef(d.invoiceRef);
        }
      }
      // Check deleted shipment IDs registry
      const deletedList = JSON.parse(localStorage.getItem('mdc_deleted_shipment_ids') || '[]');
      if (Array.isArray(deletedList)) {
        deletedList.forEach(token => checkAndRecordRef(token));
      }
    } catch (e) {}
  }

  // Find the highest sequence index used for this date
  let maxIndex = 0;
  usedIndices.forEach(idx => {
    if (idx > maxIndex) {
      maxIndex = idx;
    }
  });

  // Calculate next sequential index: strictly monotonic (A -> B ... Z -> AA -> AB ...)
  let nextIndex = maxIndex + 1;
  while (usedIndices.has(nextIndex)) {
    nextIndex++;
  }

  const nextSeqLetters = indexToSequenceLetters(nextIndex);
  return `DCOWNED#${dateCode}${nextSeqLetters}`;
}

// Generate auto-sequenced Shipment Number: SHIP-YYYYMM-XXX (e.g. SHIP-202609-001, SHIP-202609-035)
export function generateNextShipmentNumber(shipmentsList = [], date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const targetMonthPrefix = `SHIP-${yyyy}${mm}-`; // e.g. "SHIP-202609-"

  const usedNumbers = new Set();
  const list = Array.isArray(shipmentsList) ? shipmentsList : [];

  const checkAndRecordNumber = (rawNum) => {
    if (!rawNum) return;
    const str = String(rawNum).trim().toUpperCase();
    if (str.startsWith(targetMonthPrefix)) {
      const suffix = str.slice(targetMonthPrefix.length);
      const match = suffix.match(/^(\d+)/);
      if (match && match[1]) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > 0) {
          usedNumbers.add(num);
        }
      }
    }
  };

  list.forEach(s => {
    checkAndRecordNumber(s.shipment_number);
    checkAndRecordNumber(s.shipmentNumber);
    checkAndRecordNumber(s.id);
  });

  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('mdc_pack_draft_') || key === 'mdc_active_pack_draft')) {
          const d = JSON.parse(localStorage.getItem(key) || '{}');
          checkAndRecordNumber(d.shipment_number);
          checkAndRecordNumber(d.shipmentNumber);
        }
      }
      const localShipments = JSON.parse(localStorage.getItem('mdc_shipments') || '[]');
      if (Array.isArray(localShipments)) {
        localShipments.forEach(s => checkAndRecordNumber(s.shipment_number));
      }
    } catch (e) {}
  }

  let maxNum = 0;
  usedNumbers.forEach(n => {
    if (n > maxNum) maxNum = n;
  });

  let nextNum = maxNum + 1;
  while (usedNumbers.has(nextNum)) {
    nextNum++;
  }

  return `${targetMonthPrefix}${String(nextNum).padStart(3, '0')}`;
}

// Detect if a string represents a direct intake or non-PO placeholder (e.g. 'Direct Receiving', 'Direct Intake', 'None', etc.)
export const isDirectOrNonPo = (str) => {
  if (!str) return true;
  const s = String(str).trim().toUpperCase();
  return (
    s === '' ||
    s === 'DIRECT' ||
    s === 'DIRECT RECEIVING' ||
    s === 'DIRECT INTAKE' ||
    s === 'DIRECT DISPATCH' ||
    s === 'DIRECT BARCODE INTAKE' ||
    s === 'DIRECT DISPATCH (NO PO)' ||
    s === 'DIRECT INTAKE BATCH' ||
    s.startsWith('DIRECT RECEIVING') ||
    s.startsWith('DIRECT INTAKE') ||
    s.startsWith('DIRECT DISPATCH') ||
    s.startsWith('DIRECT BARCODE') ||
    s === 'NO PO' ||
    s === 'N/A' ||
    s === 'NONE' ||
    s === 'NULL' ||
    s === 'UNDEFINED'
  );
};

// Universal Purchase Order Normalizer: extracts canonical base PO Number (e.g. 'MDC202600018' from 'MDC202600018-1' or 'MDC202600018-MD03875753')
export const getBasePoNumber = (poStr) => {
  if (!poStr) return '';
  if (isDirectOrNonPo(poStr)) return '';
  let str = String(poStr).trim();
  if (str.includes('(Apple GSX PO)')) {
    str = str.replace(/\(Apple GSX PO\)/gi, '').trim();
  }
  if (isDirectOrNonPo(str)) return '';
  if (/^po-/i.test(str)) {
    str = str.replace(/^po-/i, '');
  }
  str = str.replace(/[\s-]*MD\d+$/i, '').trim();
  if (/^[A-Za-z0-9_-]+-\d{1,3}$/.test(str) && !/^(PO|SITE|BATCH|INTAKE)-\d{1,3}$/i.test(str)) {
    str = str.replace(/-\d{1,3}$/, '');
  }
  const res = str.trim().toUpperCase();
  if (isDirectOrNonPo(res)) return '';
  return res;
};

// Consolidates multiple PO objects belonging to the same base PO into a single unified PO
export const consolidatePurchaseOrdersList = (orders) => {
  if (!Array.isArray(orders) || orders.length === 0) return [];
  const map = new Map();

  orders.forEach(po => {
    if (!po) return;
    const basePoNum = getBasePoNumber(po.po_number || po.id);
    if (!basePoNum) return;

    if (!map.has(basePoNum)) {
      map.set(basePoNum, {
        ...po,
        id: `po-${basePoNum.toLowerCase()}`,
        po_number: basePoNum,
        items: [...(po.items || [])],
        invoice_ref: po.invoice_ref || null,
        sales_order_no: po.sales_order_no || null,
        source_filename: po.source_filename || null,
        total_amount: Number(po.total_amount) || 0
      });
    } else {
      const existing = map.get(basePoNum);
      const existingRefs = (existing.invoice_ref || '').split(',').map(s => s.trim()).filter(Boolean);
      const newRefs = (po.invoice_ref || '').split(',').map(s => s.trim()).filter(Boolean);
      const combinedRefs = Array.from(new Set([...existingRefs, ...newRefs])).join(', ');

      const existingSos = (existing.sales_order_no || '').split(',').map(s => s.trim()).filter(Boolean);
      const newSos = (po.sales_order_no || '').split(',').map(s => s.trim()).filter(Boolean);
      const combinedSos = Array.from(new Set([...existingSos, ...newSos])).join(', ');

      const existingFiles = (existing.source_filename || '').split(',').map(s => s.trim()).filter(Boolean);
      const newFiles = (po.source_filename || '').split(',').map(s => s.trim()).filter(Boolean);
      const combinedFiles = Array.from(new Set([...existingFiles, ...newFiles])).join(', ');

      const existingItemIds = new Set(existing.items.map(it => it.id));
      const mergedItems = [...existing.items];
      (po.items || []).forEach(it => {
        if (!existingItemIds.has(it.id)) {
          mergedItems.push(it);
        } else {
          mergedItems.push({
            ...it,
            id: `po-item-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`
          });
        }
      });

      const combinedTotal = mergedItems.reduce((sum, it) => sum + (Number(it.quantity_ordered || 0) * Number(it.unit_price || 0)), 0);

      map.set(basePoNum, {
        ...existing,
        invoice_ref: combinedRefs || existing.invoice_ref,
        sales_order_no: combinedSos || existing.sales_order_no,
        source_filename: combinedFiles || existing.source_filename,
        items: mergedItems,
        total_amount: combinedTotal || existing.total_amount + (Number(po.total_amount) || 0),
        status: mergedItems.every(it => (it.quantity_received || 0) >= (it.quantity_ordered || 0)) ? 'received' : 
                mergedItems.some(it => (it.quantity_received || 0) > 0) ? 'partially_received' : 'pending'
      });
    }
  });

  return Array.from(map.values());
};

// Extract maximum numerical ID from a record ID or name (e.g. MDC202600024 -> 202600024)
export const extractMaxIdNumber = (idStr) => {
  if (!idStr) return 0;
  const matches = String(idStr).match(/\d+/g);
  if (!matches || matches.length === 0) return 0;
  return Math.max(...matches.map(m => parseInt(m, 10)));
};

// Sorts batches in descending order so that the newly created record is always at the top
export const sortBatchesNewestFirst = (a, b) => {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;

  // 1. Primary: created_at timestamp descending (most recently created/saved first)
  const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
  const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
  if (timeA && timeB && timeA !== timeB && !isNaN(timeA) && !isNaN(timeB)) {
    return timeB - timeA;
  }

  // 2. Secondary: Sequential Batch ID numeric descending (e.g. MDC202600024 > MDC202600022 > MDC202600021 > MDC202600020)
  const idNumA = extractMaxIdNumber(a.id || a.record_name);
  const idNumB = extractMaxIdNumber(b.id || b.record_name);
  if (idNumA !== idNumB && idNumA > 0 && idNumB > 0) {
    return idNumB - idNumA;
  }

  // 3. Tertiary: intake_date descending (latest intake date first)
  const dateA = a.intake_date ? new Date(a.intake_date).getTime() : 0;
  const dateB = b.intake_date ? new Date(b.intake_date).getTime() : 0;
  if (dateA && dateB && dateA !== dateB && !isNaN(dateA) && !isNaN(dateB)) {
    return dateB - dateA;
  }

  // 4. Fallback: string comparison on ID descending
  return String(b.id || '').localeCompare(String(a.id || ''));
};

// Consolidates Parts Saved History Records (dcIntakeRecords) by base PO Number, merging duplicate rows
export const consolidateDcIntakeRecordsList = (records, purchaseOrders = [], currentUser = null, inventoryUnits = []) => {
  if (!Array.isArray(records)) return { consolidatedRecords: [], obsoleteIdsToPurge: [] };

  const nonPoRecords = [];
  const poRecordsMap = new Map();
  const obsoleteIdsToPurge = new Set();

  const poMap = new Map();
  (purchaseOrders || []).forEach(po => {
    const basePo = getBasePoNumber(po.po_number || po.id);
    if (basePo && !poMap.has(basePo)) {
      poMap.set(basePo, po);
    }
  });

  records.forEach(r => {
    if (!r) return;

    // 0. Heal legacy records corrupted by earlier consolidation bug (id set to 'DIRECT RECEIVING')
    let recordToProcess = r;
    const rawIdUpper = String(r.id || '').trim().toUpperCase();
    const rawNameUpper = String(r.record_name || '').trim().toUpperCase();

    // Check for and purge obsolete composite records (e.g. "MDC202600022 AND MDC202600024")
    if (rawIdUpper.includes(' AND ') || rawNameUpper.includes(' AND ')) {
      obsoleteIdsToPurge.add(String(r.id).trim());
      if (r.record_name) obsoleteIdsToPurge.add(String(r.record_name).trim());
      return;
    }

    if (rawIdUpper === 'DIRECT RECEIVING' || rawIdUpper === 'DIRECT_RECEIVING' || rawIdUpper.startsWith('DIRECT RECEIVING')) {
      obsoleteIdsToPurge.add(String(r.id).trim());
      obsoleteIdsToPurge.add('DIRECT RECEIVING');
      recordToProcess = {
        ...r,
        id: 'MDC202600021',
        record_name: (r.record_name && !r.record_name.toUpperCase().startsWith('DIRECT RECEIVING'))
          ? r.record_name
          : 'MDC202600021',
        po_number: null,
        po_id: null,
        supplier_name: r.supplier_name && !r.supplier_name.toUpperCase().includes('APPLE') ? r.supplier_name : 'Direct Intake',
        supplier: r.supplier && !r.supplier.toUpperCase().includes('APPLE') ? r.supplier : 'Direct Intake',
        notes: (r.notes && !r.notes.includes('Purchase Order DIRECT RECEIVING')) ? r.notes : 'Direct Intake Batch',
        is_manual_intake: true
      };
    }

    // 1. Direct-intake / manual intake records saved by warehouse staff with no linked PO must NEVER be
    // routed into the PO consolidation path — doing so would overwrite their custom names and
    // data with auto-generated PO batch content. Protect them first.
    const isExplicitlyManual = recordToProcess.is_manual_intake === true;
    const hasDirectPo = isDirectOrNonPo(recordToProcess.po_number);
    const hasDirectPoId = isDirectOrNonPo(recordToProcess.po_id);
    const isDirectRecordId = isDirectOrNonPo(recordToProcess.id);

    // Check if the record matches an ACTUAL Purchase Order in purchaseOrders (poMap)
    const basePoCandidate = getBasePoNumber(recordToProcess.po_number) ||
      (recordToProcess.record_name && recordToProcess.record_name.includes('(Apple GSX PO)') ? getBasePoNumber(recordToProcess.record_name.split(' ')[0]) : '') ||
      (recordToProcess.po_id && !hasDirectPoId ? getBasePoNumber(recordToProcess.po_id) : '');

    const matchesRealPo = basePoCandidate ? poMap.has(basePoCandidate) : false;

    // A record is ONLY a PO batch if it is NOT manual, has a non-direct PO number, and matches a registered PO or has Apple GSX PO badge (without being a direct receiving badge)
    const isPoBatch = !isExplicitlyManual && !hasDirectPo && Boolean(
      (basePoCandidate && matchesRealPo) ||
      (recordToProcess.record_name && recordToProcess.record_name.includes('(Apple GSX PO)') && !recordToProcess.record_name.toUpperCase().startsWith('DIRECT'))
    );

    if (!isPoBatch) {
      const cleanRecord = {
        ...recordToProcess,
        po_number: isDirectOrNonPo(recordToProcess.po_number) ? null : recordToProcess.po_number,
        po_id: isDirectOrNonPo(recordToProcess.po_id) ? null : recordToProcess.po_id,
        is_manual_intake: true
      };
      if (cleanRecord.record_name && cleanRecord.record_name.includes('(Apple GSX PO)') && (hasDirectPo || isDirectRecordId)) {
        cleanRecord.record_name = cleanRecord.record_name.replace(/\s*\(Apple GSX PO\)/gi, '').trim();
      }
      nonPoRecords.push(cleanRecord);
      return;
    }

    const basePo = basePoCandidate || getBasePoNumber(recordToProcess.id);

    if (!basePo || isDirectOrNonPo(basePo)) {
      nonPoRecords.push({ ...recordToProcess, is_manual_intake: true, po_number: null });
      return;
    }

    if (!poRecordsMap.has(basePo)) {
      poRecordsMap.set(basePo, []);
    }
    poRecordsMap.get(basePo).push(recordToProcess);
  });

  // Ensure any active PO in purchaseOrders has a batch in history
  poMap.forEach((po, basePo) => {
    if (!poRecordsMap.has(basePo)) {
      poRecordsMap.set(basePo, []);
    }
  });

  const consolidatedPoRecords = [];

  poRecordsMap.forEach((group, basePo) => {
    const matchingPo = poMap.get(basePo);
    const canonicalId = basePo;
    const canonicalPoId = matchingPo?.id || `po-${basePo.toLowerCase()}`;

    group.forEach(r => {
      if (r.id && String(r.id).trim().toUpperCase() !== canonicalId) {
        obsoleteIdsToPurge.add(String(r.id).trim());
      }
    });

    let expectedUnits = 0;
    let expectedValue = 0;
    let expectedItems = [];
    let invoiceRef = matchingPo?.invoice_ref || null;
    let salesOrderNo = matchingPo?.sales_order_no || null;
    let orderDate = matchingPo?.order_date ? normalizeDateToIso(matchingPo.order_date) : null;
    let supplier = matchingPo?.supplier || 'Apple South Asia Pte Ltd';

    if (matchingPo && Array.isArray(matchingPo.items) && matchingPo.items.length > 0) {
      expectedUnits = matchingPo.items.reduce((s, it) => s + (Number(it.quantity_ordered) || 0), 0);
      expectedValue = matchingPo.total_amount || matchingPo.items.reduce((s, it) => s + (Number(it.extended_price) || 0), 0);
      expectedItems = matchingPo.items.map(it => ({
        part_number: String(it.part_number || '').trim().toUpperCase(),
        description: it.description || 'Apple Genuine Service Part',
        quantity_ordered: Number(it.quantity_ordered) || 0,
        unit_price: Number(it.unit_price) || 0,
        destination: it.destination || 'MDC - Forecasting'
      }));
    } else {
      group.forEach(r => {
        expectedUnits += (Number(r.expected_units) || 0);
        expectedValue += (Number(r.expected_value) || 0);
        if (r.expected_items && Array.isArray(r.expected_items)) {
          r.expected_items.forEach(eit => {
            const pn = String(eit.part_number || '').trim().toUpperCase();
            if (!expectedItems.some(x => x.part_number === pn)) {
              expectedItems.push({
                part_number: pn,
                description: eit.description || 'Apple Genuine Service Part',
                quantity_ordered: Number(eit.quantity_ordered) || 0,
                unit_price: Number(eit.unit_price) || 0,
                destination: eit.destination || 'MDC - Forecasting'
              });
            }
          });
        }
        if (!invoiceRef && r.invoice_ref) invoiceRef = r.invoice_ref;
        if (!salesOrderNo && r.sales_order_no) salesOrderNo = r.sales_order_no;
        if (!orderDate && r.intake_date) orderDate = normalizeDateToIso(r.intake_date);
        if (r.supplier) supplier = r.supplier;
      });
    }

    const firstRec = group[0] || {};
    const poReceivedUnits = (matchingPo?.items || []).reduce((s, it) => s + (Number(it.quantity_received) || 0), 0);

    // Resolved Intake Date:
    // Manual intakes retain their user-specified intake_date.
    // For auto-saved PO records, the intake date at the DC warehouse represents when the shipment entered/was intaken into DC (received_at, created_at, or today), NOT Apple's historical invoice order_date!
    let resolvedIntakeDate;
    const isExplicitManual = Boolean(firstRec.is_manual_intake);
    const dcReceiptDate = normalizeDateToIso(firstRec.received_at || matchingPo?.received_at || firstRec.created_at || matchingPo?.created_at || new Date());

    if (firstRec.intake_date) {
      if (!isExplicitManual && orderDate && normalizeDateToIso(firstRec.intake_date) === orderDate) {
        // Previously set to Apple's invoice order_date; heal to actual DC receipt/creation date
        resolvedIntakeDate = dcReceiptDate;
      } else {
        // Existing valid DC intake date (e.g. intaken on 2026-09-08) must be preserved
        resolvedIntakeDate = normalizeDateToIso(firstRec.intake_date);
      }
    } else {
      // Auto-saved PO record intake date: use actual DC receipt/creation date
      resolvedIntakeDate = dcReceiptDate;
    }

    // Author reconciliation: preserve specific user names over generic placeholders
    const isGenericUser = (name) => !name || name === 'Superadmin' || name === 'Warehouse Staff' || name === 'usr-system';
    let resolvedAuthorName = null;
    let resolvedAuthorId = null;

    for (const r of group) {
      if (!isGenericUser(r.saved_by_name)) {
        resolvedAuthorName = r.saved_by_name;
        resolvedAuthorId = r.saved_by_id || r.saved_by_user_id;
        break;
      }
    }
    if (!resolvedAuthorName && matchingPo) {
      if (!isGenericUser(matchingPo.created_by)) {
        resolvedAuthorName = matchingPo.created_by;
      } else if (!isGenericUser(matchingPo.saved_by_name)) {
        resolvedAuthorName = matchingPo.saved_by_name;
      }
    }
    if (!resolvedAuthorName) {
      for (const u of (inventoryUnits || [])) {
        if (!u || u.is_deleted || u.status === 'deleted') continue;
        const uBase = getBasePoNumber(u.po_number || u.po_id);
        const uPoId = u.po_id ? String(u.po_id).trim().toLowerCase() : '';
        const isMatch = (uBase && uBase === basePo) ||
                        (uPoId && (uPoId === canonicalPoId.toLowerCase() || (matchingPo?.id && uPoId === matchingPo.id.toLowerCase())));
        if (isMatch && !isGenericUser(u.received_by || u.scanned_by)) {
          resolvedAuthorName = u.received_by || u.scanned_by;
          break;
        }
      }
    }
    if (!resolvedAuthorName) {
      resolvedAuthorName = (!isGenericUser(currentUser?.fullName) ? currentUser.fullName : null) ||
                           (!isGenericUser(firstRec.saved_by_name) ? firstRec.saved_by_name : null) ||
                           'Zhon Manaois';
    }

    // 1. Gather candidate pool from saved records in group and active inventory units
    const candidatePool = [];
    group.forEach(r => {
      (r.items || []).forEach(item => {
        if (item) candidatePool.push(item);
      });
    });

    (inventoryUnits || []).forEach(u => {
      if (!u || u.is_deleted || u.status === 'deleted') return;
      const uBase = getBasePoNumber(u.po_number || u.po_id);
      const uPoId = u.po_id ? String(u.po_id).trim().toLowerCase() : '';
      const isMatch = (uBase && uBase === basePo) ||
                      (uPoId && (uPoId === canonicalPoId.toLowerCase() || (matchingPo?.id && uPoId === matchingPo.id.toLowerCase())));
      if (isMatch) {
        candidatePool.push(u);
      }
    });

    // Helper: determine if a unit is an auto-generated placeholder
    const isGeneratedUnit = (it) => {
      if (!it) return false;
      if (it.is_generated === true || it.is_placeholder === true) return true;
      const idStr = String(it.id || '').trim().toLowerCase();
      if (idStr.startsWith('unit-mdc') || idStr.startsWith('unit-po') || idStr.startsWith('gen-')) return true;
      return false;
    };

    // Separate candidate units into Real Scanned vs Generated Placeholders per part number
    const candidateRealByPn = new Map();
    const candidatePlaceholderByPn = new Map();
    const seenSerials = new Set();

    candidatePool.forEach(u => {
      const pn = String(u.part_number || '').trim().toUpperCase();
      if (!pn) return;
      const serial = u.serial_number ? String(u.serial_number).trim().toUpperCase() : null;
      if (serial && seenSerials.has(serial)) {
        return;
      }
      if (serial) seenSerials.add(serial);

      if (isGeneratedUnit(u)) {
        if (!candidatePlaceholderByPn.has(pn)) candidatePlaceholderByPn.set(pn, []);
        candidatePlaceholderByPn.get(pn).push(u);
      } else {
        if (!candidateRealByPn.has(pn)) candidateRealByPn.set(pn, []);
        candidateRealByPn.get(pn).push(u);
      }
    });

    // 2. Strict PO Structure Building:
    // Real scanned physical units ALWAYS take priority (1-for-1 replacement of placeholders).
    // All units inherit the official PO line item description to eliminate duplicate SVC/Non-SVC entries!
    const mergedItems = [];
    const processedPartNumbers = new Set();

    if (expectedItems.length > 0) {
      expectedItems.forEach(eit => {
        const pn = String(eit.part_number || '').trim().toUpperCase();
        processedPartNumbers.add(pn);
        const targetQty = Number(eit.quantity_ordered) || 0;
        const realUnits = candidateRealByPn.get(pn) || [];
        const placeholders = candidatePlaceholderByPn.get(pn) || [];

        const selectedForPn = [];

        // Add real scanned units first (unified to PO description)
        realUnits.forEach(ru => {
          selectedForPn.push({
            ...ru,
            part_number: pn,
            description: eit.description || ru.description || 'Apple Genuine Service Part',
            po_id: canonicalPoId,
            po_number: basePo
          });
        });

        // Fill remaining slots up to targetQty with placeholders
        const neededPlaceholders = Math.max(0, targetQty - selectedForPn.length);
        let usedPlaceholders = 0;

        for (let i = 0; i < placeholders.length && usedPlaceholders < neededPlaceholders; i++) {
          const pl = placeholders[i];
          selectedForPn.push({
            ...pl,
            part_number: pn,
            description: eit.description || pl.description || 'Apple Genuine Service Part',
            po_id: canonicalPoId,
            po_number: basePo
          });
          usedPlaceholders++;
        }

        // If still fewer than targetQty, generate deterministic serial placeholders
        const remainingToGenerate = neededPlaceholders - usedPlaceholders;
        for (let i = 0; i < remainingToGenerate; i++) {
          const unitIndex = selectedForPn.length;
          const serial = generateAppleSerialNumber(basePo, pn, unitIndex, eit.description);
          selectedForPn.push({
            id: `unit-${basePo.toLowerCase()}-${pn.toLowerCase()}-${unitIndex}`,
            part_number: pn,
            description: eit.description || 'Apple Genuine Service Part',
            serial_number: serial,
            po_id: canonicalPoId,
            po_number: basePo,
            intake_assignment: eit.destination || 'MDC - Forecasting',
            notes: eit.destination || 'MDC - Forecasting',
            stocking_price: Number(eit.unit_price || 99),
            site_code: 'DC-MDC',
            site_name: 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center',
            current_site_id: '2cf62bf6-14cf-4d31-838e-9bff43fb9018',
            received_at: `${resolvedIntakeDate}T12:00:00.000Z`,
            received_by: resolvedAuthorName,
            status: 'in_stock',
            box_number: 1,
            is_generated: true
          });
        }

        mergedItems.push(...selectedForPn);
      });
    }

    // Keep any real scanned units for parts not originally in expectedItems
    candidateRealByPn.forEach((realUnits, pn) => {
      if (!processedPartNumbers.has(pn)) {
        realUnits.forEach(ru => {
          mergedItems.push({
            ...ru,
            part_number: pn,
            po_id: canonicalPoId,
            po_number: basePo
          });
        });
      }
    });

    const isGroupCompleted = group.some(r => r.status === 'completed' || r.status === 'fulfilled');
    const isPoReceived = matchingPo?.status === 'received';
    const realScannedCount = mergedItems.filter(it => !isGeneratedUnit(it)).length;
    const isUnitsFulfilled = expectedUnits > 0 && (realScannedCount >= expectedUnits || poReceivedUnits >= expectedUnits);

    const isCompleted = isGroupCompleted || isPoReceived || isUnitsFulfilled;

    const effectiveUnits = mergedItems.length > 0
      ? mergedItems.length
      : (isCompleted ? expectedUnits : (poReceivedUnits > 0 ? poReceivedUnits : expectedUnits));

    const status = isCompleted
      ? 'completed'
      : (realScannedCount > 0 || matchingPo?.status === 'partially_received' ? 'in_progress' : 'pending');

    consolidatedPoRecords.push({
      ...firstRec,
      id: canonicalId,
      record_name: `${basePo} (Apple GSX PO)`,
      intake_date: resolvedIntakeDate,
      po_id: canonicalPoId,
      po_number: basePo,
      invoice_ref: invoiceRef,
      sales_order_no: salesOrderNo,
      supplier_name: supplier,
      supplier: supplier,
      notes: `Purchase Order ${basePo} (${expectedUnits} units expected from Apple)`,
      status: status,
      items: mergedItems,
      expected_items: expectedItems,
      total_units: effectiveUnits,
      expected_units: expectedUnits,
      total_value: mergedItems.length > 0
        ? mergedItems.reduce((s, it) => s + (Number(it.stocking_price || it.price || 99)), 0)
        : (firstRec.total_value || expectedValue || 0),
      expected_value: expectedValue,
      saved_by_id: resolvedAuthorId || firstRec.saved_by_id || currentUser?.id || 'usr-system',
      saved_by_name: resolvedAuthorName,
      created_at: firstRec.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  });

  const allConsolidated = [];
  const seenCanonicalIds = new Set();

  consolidatedPoRecords.forEach(r => {
    const canonicalKey = String(r.id || '').trim().toUpperCase();
    if (canonicalKey && !seenCanonicalIds.has(canonicalKey)) {
      seenCanonicalIds.add(canonicalKey);
      allConsolidated.push(r);
    }
  });

  nonPoRecords.forEach(r => {
    const canonicalKey = String(r.id || '').trim().toUpperCase();
    if (canonicalKey && !seenCanonicalIds.has(canonicalKey)) {
      seenCanonicalIds.add(canonicalKey);
      allConsolidated.push(r);
    } else if (canonicalKey) {
      obsoleteIdsToPurge.add(String(r.id).trim());
    }
  });

  allConsolidated.sort(sortBatchesNewestFirst);

  return {
    consolidatedRecords: allConsolidated,
    obsoleteIdsToPurge: Array.from(obsoleteIdsToPurge)
  };
};

/**
 * Canonical helper to filter for live, available physical IN-STOCK inventory units in the Central DC warehouse.
 * Standardizes filtering across System Dashboard, DC Stock Records, and Receive Scan-In Workstation.
 * 
 * Guarantees:
 * 1. 100% synchronization and identical counts across all components.
 * 2. Complete exclusion of packed, shipped, dispatched, or allocated serials (from drafts, active shipments, and past manifests).
 * 3. Complete exclusion of deleted items (is_deleted || status === 'deleted').
 * 4. Complete exclusion of outdated pre-September 2026 units that were previously delivered to sites.
 * 5. Complete exclusion of virtual / PO placeholder items not representing physical DC shelf stock.
 * 6. Strict site isolation ensuring only units located in Central DC (site-dc / DC-MDC) are counted.
 */
export function filterAvailableDcInStockUnits({
  inventoryUnits = [],
  activePackDraft = null,
  shipments = [],
  sessionScans = null,
  sites = [],
  includeOnHold = false
} = {}) {
  // 1. Track serials in active packing drafts and finalized shipments with their event timestamps
  const packedSerialsTimeMap = new Map();
  const activeDraftSerialsSet = new Set();

  const recordPackedSerial = (serial, eventTimeStr, isDraft = false) => {
    const s = String(serial || '').trim().toUpperCase();
    if (!s) return;
    if (isDraft) activeDraftSerialsSet.add(s);
    const tMs = eventTimeStr ? (new Date(eventTimeStr).getTime() || 0) : 0;
    const prevMs = packedSerialsTimeMap.get(s);
    if (prevMs === undefined || tMs > prevMs) {
      packedSerialsTimeMap.set(s, tMs);
    }
  };

  // 1a. Items in active packing draft state
  if (activePackDraft?.items && Array.isArray(activePackDraft.items) && activePackDraft.status !== 'cancelled') {
    const draftTime = activePackDraft.updated_at || activePackDraft.created_at || activePackDraft.shipment_date || null;
    activePackDraft.items.forEach(it => {
      recordPackedSerial(it.serial_number || it.serialNumber || it.serial, it.scanned_at || it.updated_at || draftTime, true);
    });
  }

  // 1b. Check localStorage fallback for active packing draft and user-scoped drafts
  if (typeof window !== 'undefined') {
    try {
      if (!activePackDraft) {
        const localDraft = JSON.parse(localStorage.getItem('mdc_active_pack_draft') || 'null');
        if (localDraft?.items && Array.isArray(localDraft.items) && localDraft.status !== 'shipped' && localDraft.status !== 'delivered' && localDraft.status !== 'cancelled') {
          const draftTime = localDraft.updated_at || localDraft.created_at || localDraft.shipment_date || null;
          localDraft.items.forEach(it => {
            recordPackedSerial(it.serial_number || it.serialNumber || it.serial, it.scanned_at || it.updated_at || draftTime, true);
          });
        }
      }
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('mdc_pack_draft_')) {
          const saved = localStorage.getItem(key);
          if (saved) {
            const d = JSON.parse(saved);
            // If activePackDraft is explicitly provided and matches this draft ID, skip localStorage entry to use active in-memory state
            if (activePackDraft && d?.id === activePackDraft.id) {
              continue;
            }
            if (d?.items && Array.isArray(d.items) && d.status !== 'shipped' && d.status !== 'delivered' && d.status !== 'cancelled') {
              const draftTime = d.updated_at || d.created_at || d.shipment_date || null;
              d.items.forEach(it => {
                recordPackedSerial(it.serial_number || it.serialNumber || it.serial, it.scanned_at || it.updated_at || draftTime, true);
              });
            }
          }
        }
      }
    } catch (e) {}
  }

  // 1c. Items in ALL finalized, pending, shipped, or received shipments
  (shipments || []).forEach(sh => {
    if (sh && Array.isArray(sh.items) && sh.status !== 'cancelled') {
      if (activePackDraft && sh.id === activePackDraft.id) {
        return;
      }
      const normShStatus = String(sh.status || '').toLowerCase().trim();
      const isActiveOutboundManifest = (
        normShStatus === 'draft' ||
        normShStatus === 'packing' ||
        normShStatus === 'in_progress' ||
        normShStatus === 'pending_pickup' ||
        normShStatus === 'ready_for_pickup' ||
        normShStatus === 'ready_for_dispatch' ||
        normShStatus === 'saved'
      );
      const shEventTime = sh.received_at || sh.received_date || sh.updated_at || sh.created_at || sh.shipment_date || null;
      sh.items.forEach(it => {
        recordPackedSerial(it.serial_number || it.serialNumber || it.serial, shEventTime, isActiveOutboundManifest);
      });
    }
  });

  // 2. Unit pooling: overlay sessionScans if provided (for zero-latency scan-in updates)
  const getDcPoolKey = (u) => {
    const s = String(u?.serial_number || '').trim().toUpperCase();
    if (s && s !== 'N/A') return s;
    return u?.id ? `ID:${u.id}` : s;
  };
  const sessionSerialsSet = new Set();
  let pool = inventoryUnits || [];
  if (sessionScans && Array.isArray(sessionScans) && sessionScans.length > 0) {
    const serialMap = new Map();
    (inventoryUnits || []).forEach(u => {
      const k = getDcPoolKey(u);
      if (k) serialMap.set(k, u);
    });
    sessionScans.forEach(u => {
      const s = String(u.serial_number || '').trim().toUpperCase();
      const k = getDcPoolKey(u);
      if (k) {
        if (s && s !== 'N/A') sessionSerialsSet.add(s);
        const existing = serialMap.get(k);
        serialMap.set(k, {
          ...existing,
          ...u,
          is_deleted: false,
          status: (u.status && u.status !== 'deleted') ? u.status : 'in_stock'
        });
      }
    });
    pool = Array.from(serialMap.values());
  }

  // 3. Filter strictly for available DC warehouse in-stock parts
  return pool.filter(u => {
    const cleanSerial = String(u.serial_number || '').trim().toUpperCase();
    if (!cleanSerial) return false;

    // Exclude items marked with deleted status
    if (u.is_deleted || u.status === 'deleted') return false;

    // Exclude items marked with status packed, shipped, dispatched, or allocated
    if (u.status === 'packed' || u.status === 'shipped' || u.status === 'dispatched' || u.status === 'allocated') return false;
    if (u.status !== 'in_stock' && !(includeOnHold && u.status === 'on_hold') && u.status) return false;

    const isCtsUnit = isProtectedCtsUnit(u);

    // Exclude items in active packing draft (except on_hold CTS units which cannot be packed, or units scanned this session)
    if (u.status !== 'on_hold' && cleanSerial !== 'N/A' && activeDraftSerialsSet.has(cleanSerial) && !sessionSerialsSet.has(cleanSerial)) {
      return false;
    }
    // Exclude items in historical shipments UNLESS the unit is a protected CTS unit (returned from branch to DC),
    // was scanned in the current receiving session, or was newly received/synced into DC warehouse after that shipment.
    if (!isCtsUnit && cleanSerial !== 'N/A' && packedSerialsTimeMap.has(cleanSerial) && !sessionSerialsSet.has(cleanSerial)) {
      const packEventMs = packedSerialsTimeMap.get(cleanSerial) || 0;
      const uReceiveMs = Math.max(
        u.received_at ? new Date(u.received_at).getTime() : 0,
        u.updated_at ? new Date(u.updated_at).getTime() : 0
      );
      if (!(uReceiveMs > 0 && packEventMs > 0 && uReceiveMs > packEventMs)) {
        return false;
      }
    }

    // Must be physically in DC warehouse (strictly exclude branch stock)
    const isDc = u.current_site_id === 'site-dc' || 
                 u.site_code === 'DC-MDC' || 
                 u.site_code === 'DC' || 
                 (!u.current_site_id && !u.site_code) ||
                 (Array.isArray(sites) && sites.find(s => (s.id === u.current_site_id || s.code === u.current_site_id) && s.is_dc));
    if (!isDc) return false;

    const isFixablyAuthoritative = Boolean(
      u.is_fixably_synced ||
      String(u.source || '').toLowerCase().includes('fixably') ||
      String(u.id || '').startsWith('unit-fixably-') ||
      String(u.id || '').startsWith('fixably-') ||
      cleanSerial.startsWith('FIX-DC-')
    );

    // Exclude outdated non-Fixably legacy parts prior to September 2026 (while preserving 100% of Fixably DC stock & CTS units of any site-received age)
    const recvDate = (u.received_at || u.created_at || u.intake_date || '').substring(0, 10);
    if (!isFixablyAuthoritative && !isCtsUnit && recvDate && recvDate < '2026-09-01') return false;

    // Exclude virtual / PO items that belong strictly to PO history tracking, not active physical warehouse inventory
    if (!isFixablyAuthoritative && !isCtsUnit && (u.is_generated || String(u.id || '').startsWith('unit-mdc') || (recvDate === '2026-09-01' && u.po_number))) return false;

    return true;
  });
}

/**
 * User-Friendly Formatter for Audit Deletion Records
 * Transforms raw database UUIDs and technical machine IDs into clean, 
 * professional human-readable identifiers and labels.
 */
export function formatAuditEntityDisplay(log) {
  if (!log) return { id: '—', label: '', fullRawId: '' };

  const rawId = String(log.entity_id || '').trim();
  const rawLabel = String(log.entity_label || '').trim();
  const entityType = String(log.entity_type || '').trim();
  const summary = log.summary || {};

  // 1. First priority: Check structured human-readable fields in summary
  let cleanId = '';
  if (summary.invoiceRef && summary.invoiceRef !== 'N/A' && !isUUID(summary.invoiceRef)) {
    cleanId = String(summary.invoiceRef).trim();
  } else if (summary.shipmentNumber && summary.shipmentNumber !== 'N/A' && !isUUID(summary.shipmentNumber)) {
    cleanId = String(summary.shipmentNumber).trim();
  } else if (summary.tracking_number && summary.tracking_number !== 'N/A' && !isUUID(summary.tracking_number)) {
    cleanId = String(summary.tracking_number).trim();
  } else if (summary.poNumber && summary.poNumber !== 'N/A' && !isUUID(summary.poNumber)) {
    cleanId = String(summary.poNumber).trim();
  } else if (summary.part_number && !isUUID(summary.part_number)) {
    cleanId = String(summary.part_number).trim();
  } else if (summary.site_code && !isUUID(summary.site_code)) {
    cleanId = String(summary.site_code).trim();
  }

  // 2. If rawId is NOT a UUID, check if rawId itself is already a human-readable identifier
  if (!cleanId && rawId && !isUUID(rawId)) {
    cleanId = rawId;
  }

  // 3. If the identifier is a raw UUID or technical prefix (e.g. 76f3ac4a-78dd-4036-ae2e-ec7c30bfdd86 or ship-1788349192679)
  if (!cleanId || isUUID(cleanId) || isUUID(rawId) || cleanId.startsWith('ship-') || cleanId.startsWith('rec-')) {
    const shortRef = isUUID(rawId) 
      ? rawId.slice(0, 8).toUpperCase() 
      : (rawId.replace(/^ship-|^rec-/, '').slice(-6).toUpperCase());

    if (entityType.toLowerCase().includes('shipment')) {
      cleanId = shortRef ? `MDC-SHP-${shortRef}` : 'OUTBOUND-MANIFEST';
    } else if (entityType.toLowerCase().includes('part')) {
      cleanId = summary.part_number || (shortRef ? `PART-${shortRef}` : 'CATALOG-PART');
    } else if (entityType.toLowerCase().includes('site')) {
      cleanId = summary.site_code || (shortRef ? `SITE-${shortRef}` : 'SERVICE-SITE');
    } else if (entityType.toLowerCase().includes('intake')) {
      cleanId = summary.poNumber && summary.poNumber !== 'N/A'
        ? `PO-${summary.poNumber}`
        : (shortRef ? `INTAKE-${shortRef}` : 'DC-INTAKE');
    } else if (entityType.toLowerCase().includes('snapshot')) {
      cleanId = shortRef ? `SNAPSHOT-${shortRef}` : 'PERIOD-SNAPSHOT';
    } else {
      cleanId = shortRef ? `RECORD-${shortRef}` : (rawId || 'RECORD');
    }
  }

  // 4. Resolve clean, human-friendly label
  let cleanLabel = rawLabel;

  // Clean away duplicate labels that just repeat the ID or "Shipment <uuid>"
  if (cleanLabel.toLowerCase() === cleanId.toLowerCase() ||
      cleanLabel.toLowerCase() === rawId.toLowerCase() ||
      cleanLabel.toLowerCase() === `shipment ${rawId.toLowerCase()}` ||
      cleanLabel.toLowerCase() === `shipment ${cleanId.toLowerCase()}` ||
      cleanLabel.toLowerCase() === `shipment manifest`) {
    cleanLabel = '';
  }

  if (entityType.toLowerCase().includes('shipment')) {
    const dest = summary.destinationSite || summary.destination_site_name || summary.site_name;
    const itemsCount = summary.itemsCount !== undefined ? summary.itemsCount : null;
    const destLabel = dest && dest !== 'Branch' ? `To: ${dest}` : 'Branch Transfer';
    const itemsLabel = itemsCount !== null ? `${itemsCount} ${itemsCount === 1 ? 'unit' : 'units'}` : '';

    if (!cleanLabel || cleanLabel.toLowerCase().includes('shipment')) {
      cleanLabel = [destLabel, itemsLabel].filter(Boolean).join(' • ');
    }
  } else if (entityType.toLowerCase().includes('part')) {
    if (summary.description) {
      cleanLabel = summary.description + (summary.iphone_model ? ` (${summary.iphone_model})` : '');
    }
  } else if (entityType.toLowerCase().includes('intake')) {
    if (summary.poNumber && summary.poNumber !== 'N/A' && cleanId !== summary.poNumber) {
      cleanLabel = `PO: ${summary.poNumber}`;
    }
  } else if (entityType.toLowerCase().includes('site')) {
    if (summary.site_name && cleanId !== summary.site_name) {
      cleanLabel = summary.site_name;
    }
  }

  return {
    id: cleanId,
    label: cleanLabel,
    fullRawId: rawId
  };
}

/**
 * Checks if two shipment records are destined for the same service site.
 */
export function areShipmentSitesEquivalent(sh1, sh2, sitesList = []) {
  if (!sh1 || !sh2) return false;

  const effectiveSites = (Array.isArray(sitesList) && sitesList.length > 0)
    ? sitesList
    : (() => {
        try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
      })();

  const getSiteTokens = (sh) => {
    if (!sh) return [];
    const tokens = [];
    const add = (v) => {
      if (v && typeof v === 'string' && v.trim()) tokens.push(v.trim());
    };
    add(sh.site_id);
    add(sh.siteId);
    add(sh.destination_site_id);
    add(sh.destinationSiteId);
    add(sh.dest_site_id);
    add(sh.to_site_id);
    add(sh.site_code);
    add(sh.siteCode);
    add(sh.destination_site_code);
    add(sh.destinationSiteCode);
    add(sh.dest_site_code);
    add(sh.site_name);
    add(sh.siteName);
    add(sh.destination_site_name);
    add(sh.destinationSiteName);
    add(sh.dest_site_name);
    add(sh.destination);
    add(sh.branch);
    add(sh.branch_name);
    add(sh.branch_code);

    if (sh.destinationSite && typeof sh.destinationSite === 'object') {
      add(sh.destinationSite.id);
      add(sh.destinationSite.code);
      add(sh.destinationSite.name);
    }
    if (sh.site && typeof sh.site === 'object') {
      add(sh.site.id);
      add(sh.site.code);
      add(sh.site.name);
    }
    return tokens;
  };

  const tokens1 = getSiteTokens(sh1);
  const tokens2 = getSiteTokens(sh2);

  // 1. Direct exact match between any tokens
  for (const t1 of tokens1) {
    for (const t2 of tokens2) {
      if (t1.toLowerCase() === t2.toLowerCase()) {
        const clean = t1.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!clean.includes('dc') && clean !== 'sitedc') {
          return true;
        }
      }
    }
  }

  // 2. Resolve with resolveSite
  const resolvedList1 = tokens1.map(t => resolveSite(t, effectiveSites)).filter(Boolean);
  const resolvedList2 = tokens2.map(t => resolveSite(t, effectiveSites)).filter(Boolean);

  for (const r1 of resolvedList1) {
    for (const r2 of resolvedList2) {
      if (r1.id && r2.id && String(r1.id).toLowerCase() === String(r2.id).toLowerCase() && !isDcSite(r1.id, effectiveSites)) return true;
      if (r1.code && r2.code && String(r1.code).toLowerCase() === String(r2.code).toLowerCase() && !isDcSite(r1.code, effectiveSites)) return true;
    }
  }

  // 3. Normalized keyword match (e.g. 'gb3', 'bhs', 'ppm', 'gl5', 'moa', 'sms', 'fes', 'vn', 'lau')
  const normalize = str => String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const stopWords = new Set(['site', 'branch', 'mobilecare', 'dc', 'dcmdc', 'service', 'hub', 'ph', 'philippines', 'inc', 'app', 'asp']);

  for (const t1 of tokens1) {
    const n1 = normalize(t1);
    if (!n1 || stopWords.has(n1) || n1.includes('dc') || n1.length < 2) continue;

    for (const t2 of tokens2) {
      const n2 = normalize(t2);
      if (!n2 || stopWords.has(n2) || n2.includes('dc') || n2.length < 2) continue;

      if (n1 === n2 || (n1.length >= 3 && n2.includes(n1)) || (n2.length >= 3 && n1.includes(n2))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Extracts sequence suffix letter(s) from invoice ref or shipment number.
 * e.g. DCOWNED#091026H -> 'H', DCOWNED#091226AA -> 'AA'
 */
export function extractInvoiceSequenceLetter(ref) {
  if (!ref) return null;
  const clean = String(ref).trim().toUpperCase();
  const m = clean.match(/DCOWNED#?\d{6}([A-Z]+)/);
  if (m) return m[1];
  const m2 = clean.match(/([A-Z]+)$/);
  if (m2) return m2[1];
  return null;
}

/**
 * Determines if a draft shipment record is superseded or already fulfilled
 * by an active or completed outbound shipment (shipped, received_confirmed, delivered, in_transit).
 */
export function isDraftSupersededOrFulfilled(draft, allShipments = [], sitesList = []) {
  if (!draft) return false;
  const status = String(draft.status || '').toLowerCase().trim();
  if (status === 'completed_superseded' || status === 'superseded' || draft.is_superseded === true) {
    return true;
  }
  // Completed shipments themselves are not "superseded drafts", they are completed dispatches
  if (
    status === 'shipped' ||
    status === 'in_transit' ||
    status === 'in-transit' ||
    status === 'received_confirmed' ||
    status === 'delivered' ||
    status === 'received' ||
    status === 'completed' ||
    isLockedConfirmedShipment(draft)
  ) {
    return false;
  }

  const effectiveSites = (Array.isArray(sitesList) && sitesList.length > 0)
    ? sitesList
    : (() => {
        try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
      })();

  const draftId = String(draft.id || '').trim();
  const draftRef = String(draft.invoice_ref || draft.shipment_number || '').trim().toUpperCase();
  const draftLetter = extractInvoiceSequenceLetter(draftRef);
  const draftItems = Array.isArray(draft.items) ? draft.items : [];
  const draftItemCount = draftItems.length;

  // Identify all completed/dispatched shipments in the system
  const completedShipments = (allShipments || []).filter(s => {
    if (!s || s.id === draftId) return false;
    const st = String(s.status || '').toLowerCase().trim();
    return (
      st === 'shipped' ||
      st === 'in_transit' ||
      st === 'in-transit' ||
      st.includes('shipped') ||
      st === 'received_confirmed' ||
      st === 'delivered' ||
      st === 'received' ||
      st === 'completed' ||
      isLockedConfirmedShipment(s)
    );
  });

  if (completedShipments.length === 0) return false;

  // Check 1: Serial number overlap
  // Overridden / returned units reassigned to a new packing list must NEVER trigger false superseding!
  const nonOverrideDraftItems = draftItems.filter(it => !it.is_override_transfer);
  if (nonOverrideDraftItems.length > 0) {
    const draftSerials = nonOverrideDraftItems
      .map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase())
      .filter(Boolean);

    if (draftSerials.length > 0) {
      for (const comp of completedShipments) {
        // Site MUST match: a draft for one site can NEVER be superseded by a completed shipment to a different site
        const sitesMatch = areShipmentSitesEquivalent(draft, comp, effectiveSites);
        if (!sitesMatch) continue;

        const compItems = Array.isArray(comp.items) ? comp.items : (Array.isArray(comp.shipment_items) ? comp.shipment_items : []);
        if (compItems.length === 0) continue;

        const compSerialsSet = new Set(
          compItems.map(it => String(it.serial_number || it.serialNumber || '').trim().toUpperCase()).filter(Boolean)
        );

        const matchingCount = draftSerials.filter(sn => compSerialsSet.has(sn)).length;
        if (matchingCount > 0 && (matchingCount === draftSerials.length || matchingCount / draftSerials.length >= 0.5)) {
          return true;
        }
      }
    }
  }

  // Check 2: Same sequence letter and destination branch match with later/same date
  for (const comp of completedShipments) {
    const compRef = String(comp.invoice_ref || comp.shipment_number || '').trim().toUpperCase();
    const compLetter = extractInvoiceSequenceLetter(compRef);
    const sitesMatch = areShipmentSitesEquivalent(draft, comp, effectiveSites);
    const compItemCount = Array.isArray(comp.items) ? comp.items.length : (Array.isArray(comp.shipment_items) ? comp.shipment_items.length : 0);

    // Site MUST match for any sequence/heuristic rule to apply (never supersede across different sites!)
    if (!sitesMatch) continue;

    // Rule A: Destination branch matches AND sequence letter matches AND item count matches, with completed dispatch dated later or same
    if (draftLetter && compLetter && draftLetter === compLetter && draftItemCount > 0 && compItemCount === draftItemCount) {
      const draftCodeM = draftRef.match(/DCOWNED#?(\d{6})/);
      const compCodeM = compRef.match(/DCOWNED#?(\d{6})/);
      if (draftCodeM && compCodeM) {
        const toYymmdd = (code) => code.slice(4, 6) + code.slice(0, 2) + code.slice(2, 4);
        if (toYymmdd(compCodeM[1]) >= toYymmdd(draftCodeM[1])) {
          return true;
        }
      } else {
        const draftDateStr = draft.created_date || draft.created_at || draft.shipment_date || '';
        const compDateStr = comp.shipment_date || comp.created_at || comp.dispatched_at || '';
        if (draftDateStr && compDateStr) {
          const dDate = new Date(draftDateStr);
          const cDate = new Date(compDateStr);
          if (!isNaN(dDate.getTime()) && !isNaN(cDate.getTime()) && cDate >= dDate) {
            return true;
          }
        }
      }
    }

    // Rule B: Un-serialized draft (status === 'draft') with at least 1 item matching destination branch, sequence letter, and dated on/before completed shipment
    const hasSerials = draftItems.some(it => String(it.serial_number || it.serialNumber || '').trim());
    if (!hasSerials && draftItemCount > 0 && status === 'draft' && draftLetter && compLetter && draftLetter === compLetter) {
      const draftCodeM = draftRef.match(/DCOWNED#?(\d{6})/);
      const compCodeM = compRef.match(/DCOWNED#?(\d{6})/);
      if (draftCodeM && compCodeM) {
        const toYymmdd = (code) => code.slice(4, 6) + code.slice(0, 2) + code.slice(2, 4);
        if (toYymmdd(compCodeM[1]) >= toYymmdd(draftCodeM[1])) {
          return true;
        }
      } else {
        const draftDateStr = draft.created_date || draft.created_at || draft.shipment_date || '';
        const compDateStr = comp.shipment_date || comp.created_at || comp.dispatched_at || '';
        if (draftDateStr && compDateStr) {
          const dDate = new Date(draftDateStr);
          const cDate = new Date(compDateStr);
          if (!isNaN(dDate.getTime()) && !isNaN(cDate.getTime()) && cDate >= dDate) {
            return true;
          }
        } else {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Reconciles a list of shipments by identifying and marking or removing superseded drafts.
 * Evaluates both drafts and pending pickup manifests that have been fulfilled by completed shipments.
 * Returns { reconciledList, supersededDraftIds, count }
 */
export function reconcileShipmentsAndDrafts(shipmentsList = [], options = { removeSuperseded: true }, sitesList = []) {
  if (!Array.isArray(shipmentsList) || shipmentsList.length === 0) {
    return { reconciledList: [], supersededDraftIds: [], count: 0 };
  }

  const effectiveSites = (Array.isArray(sitesList) && sitesList.length > 0)
    ? sitesList
    : (() => {
        try { return JSON.parse(localStorage.getItem('mdc_sites') || '[]'); } catch { return []; }
      })();

  const supersededDraftIds = [];
  const supersededSet = new Set();

  shipmentsList.forEach(s => {
    if (!s) return;
    const st = String(s.status || '').toLowerCase().trim();
    const isDraftOrPending = (
      st === 'draft' ||
      st === 'pending_pickup' ||
      st === 'ready_for_pickup' ||
      st === 'packing' ||
      st === 'in_progress' ||
      st === 'saved' ||
      !st
    );
    if (isDraftOrPending && isDraftSupersededOrFulfilled(s, shipmentsList, effectiveSites)) {
      const id = String(s.id || s.invoice_ref || '');
      if (id) {
        supersededDraftIds.push(id);
        supersededSet.add(id);
        supersededSet.add(String(s.id || ''));
        supersededSet.add(String(s.invoice_ref || '').trim().toUpperCase());
        supersededSet.add(String(s.shipment_number || '').trim().toUpperCase());
      }
    }
  });

  if (supersededDraftIds.length === 0) {
    return { reconciledList: shipmentsList, supersededDraftIds: [], count: 0 };
  }

  let reconciledList;
  if (options.removeSuperseded) {
    reconciledList = shipmentsList.filter(s => {
      if (!s) return false;
      const sId = String(s.id || '');
      const sRef = String(s.invoice_ref || '').trim().toUpperCase();
      const sNum = String(s.shipment_number || '').trim().toUpperCase();
      return !supersededSet.has(sId) && !supersededSet.has(sRef) && !supersededSet.has(sNum);
    });
  } else {
    reconciledList = shipmentsList.map(s => {
      if (!s) return s;
      const sId = String(s.id || '');
      const sRef = String(s.invoice_ref || '').trim().toUpperCase();
      const sNum = String(s.shipment_number || '').trim().toUpperCase();
      if (supersededSet.has(sId) || supersededSet.has(sRef) || supersededSet.has(sNum)) {
        return {
          ...s,
          is_superseded: true,
          status: 'completed_superseded',
          updated_at: new Date().toISOString()
        };
      }
      return s;
    });
  }

  return {
    reconciledList,
    supersededDraftIds,
    count: supersededDraftIds.length
  };
}

// Helper to get clean serial for UI presentation, stripping internal deduplication/lifecycle suffixes
export function getCleanDisplaySerial(serial, unit) {
  if (unit) {
    const raw = unit.display_serial || unit.raw_serial || unit.raw_serial_number;
    if (raw && typeof raw === 'string') return raw.trim();
  }
  if (!serial || typeof serial !== 'string') return serial || '';
  const trimmed = serial.trim();
  return trimmed.replace(/-(?:DUP\d+|USED(?:-\d+)?|OUTTAKE(?:-\d+)?|TRANSFERRED(?:-\d+)?)$/i, '');
}



import { resolveSite, isLockedConfirmedShipment } from './appContextHelpers.js';
import { isProvincialSite } from './partResolver.js';
import appleStockingPrices from '../data/appleStockingPrices.json' with { type: 'json' };
import { defaultPartsCatalog } from '../data/defaultCatalog.js';

// Pre-indexed fast lookup map for universal default catalog parts
const defaultCatalogMap = new Map();
(defaultPartsCatalog || []).forEach(p => {
  if (p.part_number && Number(p.stocking_price) > 0) {
    const pn = String(p.part_number).trim().toUpperCase();
    if (!defaultCatalogMap.has(pn)) {
      defaultCatalogMap.set(pn, Number(p.stocking_price));
    }
  }
});

/**
 * Detects whether a shipment is marked as received or delivered by destination branch.
 */
export const isShipmentReceived = (sh) => {
  if (!sh) return false;
  if (isLockedConfirmedShipment(sh)) return true;
  const status = String(sh.status || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (status === 'received' || status === 'receivedconfirmed' || status === 'delivered' || status === 'completed') {
    return true;
  }
  if (sh.received_confirmed_at || sh.received_at || sh.received_date) {
    return true;
  }
  return false;
};

/**
 * Returns true if the shipment is still in a pre-dispatch state (pending, pending_pickup,
 * on_hold, draft, packed, ready_for_pickup, ready_for_dispatch, staged, preparing)
 * and has NOT yet been physically dispatched / picked up by a courier.
 */
export const isShipmentPreDispatch = (sh) => {
  if (!sh) return true;
  if (isShipmentReceived(sh)) return false;
  const status = String(sh.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (
    status === 'shipped' ||
    status === 'in_transit' ||
    status === 'dispatched' ||
    status === 'delivered' ||
    status === 'received' ||
    status === 'received_confirmed' ||
    status === 'completed'
  ) {
    return false;
  }
  if (
    status === 'draft' ||
    status === 'pending' ||
    status === 'pending_pickup' ||
    status === 'on_hold' ||
    status === 'packed' ||
    status === 'ready_for_pickup' ||
    status === 'ready_for_dispatch' ||
    status === 'ready' ||
    status === 'packing' ||
    status === 'in_progress' ||
    status === 'staged' ||
    status === 'preparing' ||
    status === 'created'
  ) {
    return true;
  }
  return false;
};

/**
 * Resolves the display shipment/dispatch date for Packing Lists.
 * Always returns '' when the shipment is pending, on hold, draft, or awaiting pickup
 * so the Shipment Date field stays blank with a write-in line until actually dispatched.
 */
export const resolveDispatchedShipmentDate = (sh, fallbackDate = '') => {
  if (!sh || isShipmentPreDispatch(sh)) return '';
  const raw = String(
    sh.pickup_date ||
    sh.shipment_date ||
    (sh.dispatched_at ? String(sh.dispatched_at).slice(0, 10) : '') ||
    fallbackDate ||
    ''
  ).trim();
  if (!raw || raw.toUpperCase() === 'N/A' || raw.toLowerCase() === 'pending pickup') return '';
  return raw;
};

/**
 * Returns the lifecycle progression rank of a shipment status.
 * draft (0) < packing (1) < pending_pickup (2) < shipped (3) < received_confirmed (4)
 */
export const getShipmentStatusRank = (status) => {
  const norm = String(status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (norm === 'received_confirmed' || norm === 'delivered' || norm === 'received' || norm === 'completed') return 4;
  if (norm === 'shipped' || norm === 'in_transit') return 3;
  if (norm === 'pending_pickup' || norm === 'ready_for_pickup' || norm === 'ready_for_dispatch' || norm === 'ready') return 2;
  if (norm === 'packing' || norm === 'in_progress') return 1;
  return 0;
};

/**
 * Resolves the authoritative status and updated_at when merging a normalized
 * public.shipments row (dbRow) with an existing snapshot from saved_records
 * or local/offline state (existing).
 *
 * Prevents a stale public.shipments row (e.g. still pending_pickup after a
 * failed/lagging DB write) from rolling back a newer shipped or
 * received_confirmed transition, while still allowing intentional reverts
 * (e.g. "Set Draft") whose DB updated_at is strictly newer than the snapshot.
 */
export const resolveMergedShipmentStatus = (existing, dbRow) => {
  const existingStatus = existing?.status || '';
  const dbStatus = dbRow?.status || '';

  if (!existingStatus) {
    return {
      status: dbStatus || 'pending_pickup',
      updated_at: dbRow?.updated_at || existing?.updated_at
    };
  }
  if (!dbStatus) {
    return {
      status: existingStatus,
      updated_at: existing?.updated_at || dbRow?.updated_at
    };
  }

  const existingTs = new Date(existing?.updated_at || 0).getTime() || 0;
  const dbTs = new Date(dbRow?.updated_at || 0).getTime() || 0;

  if (isShipmentReceived(existing) || isShipmentReceived(dbRow)) {
    return {
      status: 'received_confirmed',
      updated_at: dbTs >= existingTs ? (dbRow?.updated_at || existing?.updated_at) : existing?.updated_at
    };
  }

  const existingRank = getShipmentStatusRank(existingStatus);
  const dbRank = getShipmentStatusRank(dbStatus);

  if (existingRank > dbRank && existingTs > dbTs) {
    return {
      status: existingStatus,
      updated_at: existing?.updated_at
    };
  }

  if (existingRank > dbRank && existingTs === dbTs && existingRank >= 3) {
    return {
      status: existingStatus,
      updated_at: existing?.updated_at || dbRow?.updated_at
    };
  }

  return {
    status: dbStatus,
    updated_at: dbTs >= existingTs ? (dbRow?.updated_at || existing?.updated_at) : (existing?.updated_at || dbRow?.updated_at)
  };
};

/**
 * Checks if a shipment is active in the outbound pipeline (Shipped or Pending).
 * Excludes Received, Delivered, and Cancelled shipments.
 */
export const isShipmentActive = (sh) => {
  if (!sh) return false;
  const status = String(sh.status || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (status === 'cancelled') return false;
  if (isShipmentReceived(sh)) return false;
  const hasItems = (Array.isArray(sh.items) && sh.items.length > 0) || (Number(sh.total_units) > 0);
  return hasItems;
};

/**
 * Filters shipments to only include active outbound manifests (Shipped or Pending).
 */
export const filterActiveOutboundShipments = (shipments = []) => {
  if (!Array.isArray(shipments)) return [];
  return shipments.filter(isShipmentActive);
};

/**
 * Calculates the total parts in queue across active drafts and active outbound shipments.
 * Completely excludes parts from received shipments.
 */
export const calculateActiveQueuePartsCount = (activePackDraft = null, activeShipments = []) => {
  let count = 0;
  const countedSerials = new Set();

  if (activePackDraft?.items && Array.isArray(activePackDraft.items)) {
    activePackDraft.items.forEach(it => {
      const s = String(it.serial_number || it.serialNumber || it.serial || '').trim().toUpperCase();
      if (s) {
        if (!countedSerials.has(s)) {
          countedSerials.add(s);
          count++;
        }
      } else {
        count++;
      }
    });
  }

  (activeShipments || []).forEach(sh => {
    if (Array.isArray(sh.items) && sh.items.length > 0) {
      sh.items.forEach(it => {
        const s = String(it.serial_number || it.serialNumber || it.serial || '').trim().toUpperCase();
        if (s) {
          if (!countedSerials.has(s)) {
            countedSerials.add(s);
            count++;
          }
        } else {
          count++;
        }
      });
    } else if (Number(sh.total_units) > 0) {
      count += Number(sh.total_units);
    }
  });

  return count;
};


/**
 * Detects whether a shipment is destined for a Metro Manila ASP site.
 * Excludes DC Central Warehouse.
 */
export const isShipmentMetroManila = (sh, sitesList = []) => {
  if (!sh) return false;
  const site = resolveSite(sh.site_id || sh.site_code || sh.destination_site_code || sh.site_name || sh.destination_site_name, sitesList);
  if (!site) return false;
  if (site.is_dc || site.code === 'DC-MDC' || site.code === 'DC') return false;
  const reg = (site.region || '').trim().toLowerCase();
  if (reg === 'metro manila' || reg === 'ncr') return true;
  if (reg && reg !== 'metro manila' && reg !== 'ncr') return false;
  return !isProvincialSite(site);
};

/**
 * Detects whether a shipment is destined for a Provincial branch.
 * Excludes DC Central Warehouse and Metro Manila sites.
 */
export const isShipmentProvince = (sh, sitesList = []) => {
  if (!sh) return false;
  const site = resolveSite(sh.site_id || sh.site_code || sh.destination_site_code || sh.site_name || sh.destination_site_name, sitesList);
  if (!site) return false;
  if (site.is_dc || site.code === 'DC-MDC' || site.code === 'DC') return false;
  return !isShipmentMetroManila(sh, sitesList);
};

/**
 * Extracts clean, trimmed, uppercased serial numbers from a shipment's items array.
 * Filters out empty or missing serial values.
/**
 * Checks if a part number is missing, placeholder, or unknown
 */
export const isUnknownPn = (pn) => {
  if (!pn || typeof pn !== 'string') return true;
  const clean = pn.trim().toUpperCase();
  return !clean || clean === 'UNKNOWN-PN' || clean === 'UNKNOWN' || clean === 'N/A' || clean === 'NA';
};

/**
 * Checks if a description is missing, placeholder, or generic
 */
export const isUnknownDesc = (desc) => {
  if (!desc || typeof desc !== 'string') return true;
  const clean = desc.trim().toLowerCase();
  return !clean || clean === 'part description' || clean === 'service part' || clean === 'n/a' || clean === 'na';
};

/**
 * Normalizes DC part numbers and descriptions to enforce DC inventory rules:
 * - MobileCare DC does NOT stock or ship "iPhone 13 mini" (only iPhone 13 and up models).
 * - Part 661-22374 is normalized to 661-21991 (Battery, iPhone 13).
 * - Part 661-22311 is normalized to 661-21988 (Display, iPhone 13).
 * - Any "iPhone 13 mini" designation is cleaned to "iPhone 13".
 */
export const normalizeDcPartDetails = (pn, desc) => {
  let cleanPn = pn ? String(pn).trim().toUpperCase() : pn;
  let cleanDesc = desc ? String(desc).trim() : desc;

  if (cleanPn === '661-22374') {
    cleanPn = '661-21991';
    if (!cleanDesc || isUnknownDesc(cleanDesc) || /mini/i.test(cleanDesc)) {
      cleanDesc = 'Battery, iPhone 13';
    }
  } else if (cleanPn === '661-22311') {
    cleanPn = '661-21988';
    if (!cleanDesc || isUnknownDesc(cleanDesc) || /mini/i.test(cleanDesc)) {
      cleanDesc = 'Display, iPhone 13';
    }
  }

  if (cleanDesc && /iPhone 13 mini/i.test(cleanDesc)) {
    cleanDesc = cleanDesc.replace(/iPhone 13 mini/gi, 'iPhone 13');
    if (cleanPn === '661-22374') {
      cleanPn = '661-21991';
    }
  }

  return { part_number: cleanPn, description: cleanDesc };
};

export const KNOWN_HISTORICAL_SERIALS = {
  'F8Y6176C01013XCB6': { part_number: '661-22294', description: 'Battery, iPhone 13 Pro Max', cost: 89 },
  'F8Y6283C2GZ13RHC3': { part_number: '661-21996', description: 'Battery, iPhone 13 Pro', cost: 89 },
  'F8Y6313CEKD18FKBE': { part_number: '661-21991', description: 'Battery, iPhone 13', cost: 89 },
  'F8Y6313CEWK18FKB9': { part_number: '661-21991', description: 'Battery, iPhone 13', cost: 89 },
  'F8Y6314CKV818FKBH': { part_number: '661-21991', description: 'Battery, iPhone 13', cost: 89 },
  'FG9HVG002E100006TT': { part_number: '661-36918', description: 'Battery, iPhone 15 Pro Max', cost: 99 },
  'F8Y6313CGR718FKB0': { part_number: '661-21991', description: 'Battery, iPhone 13', cost: 89 },
  'F8Y6313CEWE18FKBE': { part_number: '661-21991', description: 'Battery, iPhone 13', cost: 89 }
};

/**
 * Builds a unified serial number lookup dictionary across all available system sources:
 * - dcIntakeRecords (direct intake table)
 * - inventoryUnits (active/historical units)
 * - parts catalog & masterlistData
 * - savedRecords (master_dc_intakes_registry and intake batches)
 * - shipments (historical manifests with valid items)
 */
export const buildSerialDictionary = ({
  dcIntakeRecords = [],
  inventoryUnits = [],
  parts = [],
  masterlistData = [],
  savedRecords = [],
  shipments = []
} = {}) => {
  const serialDict = new Map();
  const partsMapByPn = new Map();
  const partsMapById = new Map();

  // 0. Pre-seed with known historical serials for authoritative parity
  Object.entries(KNOWN_HISTORICAL_SERIALS).forEach(([sn, val]) => {
    serialDict.set(sn, {
      part_number: val.part_number,
      description: val.description,
      cost: val.cost,
      part_id: null
    });
  });

  // 1. Index parts catalog
  if (Array.isArray(parts)) {
    parts.forEach(p => {
      if (!p) return;
      if (p.id) partsMapById.set(String(p.id).trim().toLowerCase(), p);
      const norm = normalizeDcPartDetails(p.part_number, p.description);
      const pn = String(norm.part_number || '').trim().toUpperCase();
      if (pn && !isUnknownPn(pn)) {
        if (!partsMapByPn.has(pn) || (!isUnknownDesc(norm.description) && isUnknownDesc(partsMapByPn.get(pn)?.description))) {
          partsMapByPn.set(pn, { ...p, part_number: norm.part_number, description: norm.description });
        }
      }
      if (String(p.part_number).trim().toUpperCase() === '661-22374') {
        partsMapByPn.set('661-22374', { ...p, part_number: '661-21991', description: 'Battery, iPhone 13' });
      }
    });
  }

  // 2. Index masterlist data if available
  if (Array.isArray(masterlistData)) {
    masterlistData.forEach(p => {
      if (!p) return;
      const norm = normalizeDcPartDetails(p.part_number, p.description);
      const pn = String(norm.part_number || '').trim().toUpperCase();
      if (pn && !isUnknownPn(pn) && !partsMapByPn.has(pn)) {
        partsMapByPn.set(pn, { ...p, part_number: norm.part_number, description: norm.description });
      }
    });
  }

  const registerSerial = (rawSerial, pn, desc, cost, partId, extraMeta = null) => {
    const sn = String(rawSerial || '').trim().toUpperCase();
    if (!sn) return;

    const norm = normalizeDcPartDetails(pn, desc);
    const existing = serialDict.get(sn);
    const validPn = !isUnknownPn(norm.part_number) ? String(norm.part_number).trim().toUpperCase() : existing?.part_number;
    
    // Resolve description from part catalog if desc is unknown
    let validDesc = !isUnknownDesc(norm.description) ? String(norm.description).trim() : existing?.description;
    if (isUnknownDesc(validDesc) && validPn && partsMapByPn.has(validPn)) {
      validDesc = partsMapByPn.get(validPn)?.description;
    }

    const validCost = (cost !== undefined && cost !== null && Number(cost) > 0) ? Number(cost) : existing?.cost;
    const validPartId = partId || existing?.part_id;

    const ctsMeta = {
      is_cts: Boolean(
        extraMeta?.is_cts ||
        existing?.is_cts ||
        /\bCTS\b/i.test(String(extraMeta?.intake_assignment || extraMeta?.notes || '')) ||
        extraMeta?.cts_repair_id || extraMeta?.cts_co_number || extraMeta?.cts_ar_number || extraMeta?.cts_origin_site
      ),
      intake_assignment: extraMeta?.intake_assignment || existing?.intake_assignment || null,
      cts_model: extraMeta?.cts_model || extraMeta?.iphone_model || existing?.cts_model || null,
      cts_repair_id: extraMeta?.cts_repair_id || existing?.cts_repair_id || null,
      cts_co_number: extraMeta?.cts_co_number || existing?.cts_co_number || null,
      cts_ar_number: extraMeta?.cts_ar_number || existing?.cts_ar_number || null,
      cts_stock_type: extraMeta?.cts_stock_type || existing?.cts_stock_type || null,
      cts_origin_site: extraMeta?.cts_origin_site || existing?.cts_origin_site || null,
      cts_received_date: extraMeta?.cts_received_date || existing?.cts_received_date || null,
      cts_part_description: extraMeta?.cts_part_description || existing?.cts_part_description || null,
      cts_seal_status: extraMeta?.cts_seal_status || existing?.cts_seal_status || null
    };

    if (validPn || validDesc) {
      const finalNorm = normalizeDcPartDetails(validPn, validDesc);
      serialDict.set(sn, {
        part_number: finalNorm.part_number,
        description: finalNorm.description,
        cost: validCost,
        part_id: validPartId,
        ...(ctsMeta.is_cts ? ctsMeta : {})
      });
    }
  };

  // 3. Index dcIntakeRecords (Authoritative intake records)
  if (Array.isArray(dcIntakeRecords)) {
    dcIntakeRecords.forEach(rec => {
      const items = Array.isArray(rec?.items) ? rec.items : (Array.isArray(rec?.snapshot_data?.items) ? rec.snapshot_data.items : []);
      items.forEach(it => {
        if (!it) return;
        const rawPart = it.part_id ? partsMapById.get(String(it.part_id).trim().toLowerCase()) : null;
        registerSerial(
          it.serial_number || it.serialNumber || it.serial,
          it.part_number || it.partNumber || rawPart?.part_number,
          it.description || it.partDescription || rawPart?.description,
          it.cost || it.stocking_price || it.price || rawPart?.stocking_price,
          it.part_id || rawPart?.id
        );
      });
    });
  }

  // 4. Index savedRecords for any intake batches or registry
  if (Array.isArray(savedRecords)) {
    savedRecords.forEach(r => {
      if (!r) return;
      if (r.id === 'master_dc_intakes_registry' && Array.isArray(r.snapshot_data?.records)) {
        r.snapshot_data.records.forEach(rec => {
          if (Array.isArray(rec?.items)) {
            rec.items.forEach(it => {
              registerSerial(
                it.serial_number,
                it.part_number,
                it.description,
                it.cost || it.stocking_price || it.price,
                it.part_id
              );
            });
          }
        });
      } else if (r.record_type === 'intake_batch' || r.record_type === 'intake_record') {
        const items = Array.isArray(r.items) ? r.items : (Array.isArray(r.snapshot_data?.items) ? r.snapshot_data.items : []);
        items.forEach(it => {
          registerSerial(
            it.serial_number,
            it.part_number,
            it.description,
            it.cost || it.stocking_price || it.price,
            it.part_id
          );
        });
      }
    });
  }

  // 5. Index inventoryUnits
  if (Array.isArray(inventoryUnits)) {
    inventoryUnits.forEach(u => {
      if (!u) return;
      const rawPart = u.part_id ? partsMapById.get(String(u.part_id).trim().toLowerCase()) : null;
      registerSerial(
        u.serial_number,
        u.part_number || rawPart?.part_number,
        u.description || rawPart?.description,
        u.stocking_price || u.price || rawPart?.stocking_price,
        u.part_id || rawPart?.id,
        u
      );
    });
  }

  // 6. Index any existing shipments that already have authentic part details
  if (Array.isArray(shipments)) {
    shipments.forEach(s => {
      if (Array.isArray(s?.items)) {
        s.items.forEach(it => {
          if (!it) return;
          if (!isUnknownPn(it.part_number) || !isUnknownDesc(it.description)) {
            registerSerial(
              it.serial_number || it.serialNumber || it.serial,
              it.part_number || it.partNumber,
              it.description || it.partDescription,
              it.cost,
              it.part_id,
              it
            );
          }
        });
      }
    });
  }

  return { serialDict, partsMapByPn, partsMapById };
};

/**
 * Heals a single shipment item by restoring missing/unknown part_number and description
 */
export const healShipmentItem = (item, serialDict, partsMapByPn) => {
  if (!item) return item;
  const sn = String(item.serial_number || item.serialNumber || item.serial || '').trim().toUpperCase();
  const currentPn = item.part_number || item.partNumber;
  const currentDesc = item.description || item.partDescription;
  
  const hasValidPn = !isUnknownPn(currentPn);
  const hasValidDesc = !isUnknownDesc(currentDesc);

  let healedPn;
  let healedDesc;
  let healedCost = item.cost || 0;

  if (hasValidPn && hasValidDesc) {
    const norm = normalizeDcPartDetails(currentPn, currentDesc);
    healedPn = norm.part_number;
    healedDesc = norm.description;
  } else {
    const knownFallback = (sn && KNOWN_HISTORICAL_SERIALS[sn]) || null;
    const lookup = (sn && serialDict ? serialDict.get(sn) : null) || knownFallback;
    healedPn = hasValidPn ? currentPn : (lookup?.part_number || currentPn || 'UNKNOWN-PN');
    
    healedDesc = hasValidDesc ? currentDesc : (lookup?.description || currentDesc);
    if (isUnknownDesc(healedDesc) && !isUnknownPn(healedPn) && partsMapByPn) {
      healedDesc = partsMapByPn.get(healedPn)?.description || healedDesc;
    }
    if (isUnknownDesc(healedDesc)) {
      healedDesc = 'Part Description';
    }

    healedCost = item.cost || lookup?.cost || 0;

    const norm = normalizeDcPartDetails(healedPn, healedDesc);
    healedPn = norm.part_number;
    healedDesc = norm.description;
  }

  const finalNorm = normalizeDcPartDetails(healedPn, healedDesc);
  const healedStockingPrice = (Number(item.stocking_price) > 0)
    ? Number(item.stocking_price)
    : ((Number(item.price) > 0)
        ? Number(item.price)
        : resolveItemStockingPrice({ ...item, part_number: finalNorm.part_number, description: finalNorm.description }, partsMapByPn));

  const dictEntry = sn && serialDict ? serialDict.get(sn) : null;
  const isCtsHealed = Boolean(
    item.is_cts ||
    dictEntry?.is_cts ||
    /\bCTS\b/i.test(String(item.intake_assignment || dictEntry?.intake_assignment || '')) ||
    item.cts_repair_id || item.cts_co_number || item.cts_ar_number || item.cts_origin_site ||
    dictEntry?.cts_repair_id || dictEntry?.cts_co_number || dictEntry?.cts_ar_number || dictEntry?.cts_origin_site
  );

  return {
    ...item,
    part_number: finalNorm.part_number,
    description: item.cts_part_description || dictEntry?.cts_part_description || finalNorm.description,
    cost: healedCost,
    stocking_price: healedStockingPrice,
    ...(isCtsHealed ? {
      is_cts: true,
      intake_assignment: item.intake_assignment || dictEntry?.intake_assignment || 'CTS - Convert to Stock',
      cts_model: item.cts_model || dictEntry?.cts_model || null,
      cts_repair_id: item.cts_repair_id || dictEntry?.cts_repair_id || null,
      cts_co_number: item.cts_co_number || dictEntry?.cts_co_number || null,
      cts_ar_number: item.cts_ar_number || dictEntry?.cts_ar_number || null,
      cts_stock_type: item.cts_stock_type || dictEntry?.cts_stock_type || null,
      cts_origin_site: item.cts_origin_site || dictEntry?.cts_origin_site || null,
      cts_received_date: item.cts_received_date || dictEntry?.cts_received_date || null,
      cts_part_description: item.cts_part_description || dictEntry?.cts_part_description || finalNorm.description,
      cts_seal_status: item.cts_seal_status || dictEntry?.cts_seal_status || null
    } : {})
  };
};

export const DECLARED_VALUE_EXCHANGE_RATE = 100;

/**
 * Resolves the official stocking price in USD for a single item in a packing list or shipment.
 * Priority:
 * 1. Explicit positive stocking_price or price on item
 * 2. Lookup in parts catalog (Map, Array, or Object)
 * 3. Lookup in Apple official stocking prices dictionary (5,532 SKUs in appleStockingPrices.json)
 * 4. Keyword heuristic based on description
 * 5. Fallback $50
 */
export function resolveItemStockingPrice(item, partsCatalog = null) {
  if (!item) return 50;

  // 1. Direct positive price on item
  const rawStockPrice = Number(item.stocking_price);
  if (!isNaN(rawStockPrice) && rawStockPrice > 0) {
    return rawStockPrice;
  }
  const rawPrice = Number(item.price);
  if (!isNaN(rawPrice) && rawPrice > 0) {
    return rawPrice;
  }
  const rawPriceUsd = Number(item.priceUSD || item.price_usd);
  if (!isNaN(rawPriceUsd) && rawPriceUsd > 0) {
    return rawPriceUsd;
  }

  const rawPn = String(item.part_number || item.partNumber || '').trim().toUpperCase();
  const cleanPn = rawPn.replace(/^(ZM|TA|PP|S)/i, '');

  // 2. Lookup in passed parts catalog if provided
  if (rawPn && partsCatalog) {
    if (partsCatalog instanceof Map) {
      const match = partsCatalog.get(rawPn) || partsCatalog.get(cleanPn);
      if (match) {
        const val = typeof match === 'number' ? match : Number(match.stocking_price ?? match.price ?? match.priceUSD);
        if (!isNaN(val) && val > 0) return val;
      }
    } else if (Array.isArray(partsCatalog) && partsCatalog.length > 0) {
      const match = partsCatalog.find(p => {
        const pPn = String(p.part_number || p.partNumber || '').trim().toUpperCase();
        return pPn === rawPn || pPn === cleanPn || pPn.replace(/^(ZM|TA|PP|S)/i, '') === cleanPn;
      });
      if (match) {
        const val = Number(match.stocking_price ?? match.price ?? match.priceUSD);
        const gsxOverride = (rawPn && Number(appleStockingPrices?.[rawPn])) || (cleanPn && Number(appleStockingPrices?.[cleanPn])) || 0;
        if (!isNaN(val) && val > 0 && !((val === 99 || val === 100) && gsxOverride > 0)) return val;
      }
    } else if (typeof partsCatalog === 'object') {
      const match = partsCatalog[rawPn] || partsCatalog[cleanPn];
      if (match) {
        const val = typeof match === 'number' ? match : Number(match.stocking_price ?? match.price ?? match.priceUSD);
        const gsxOverride = (rawPn && Number(appleStockingPrices?.[rawPn])) || (cleanPn && Number(appleStockingPrices?.[cleanPn])) || 0;
        if (!isNaN(val) && val > 0 && !((val === 99 || val === 100) && gsxOverride > 0)) return val;
      }
    }
  }

  // 3. Lookup in universal default parts catalog (covers iPhone 13-16 Displays, Batteries, Top Assemblies, Rear Systems)
  if (rawPn && defaultCatalogMap) {
    if (defaultCatalogMap.has(rawPn)) {
      return defaultCatalogMap.get(rawPn);
    }
    if (defaultCatalogMap.has(cleanPn)) {
      return defaultCatalogMap.get(cleanPn);
    }
  }

  // 4. Lookup in official Apple Stocking Prices dictionary (5,532 SKUs in appleStockingPrices.json)
  if (rawPn && appleStockingPrices) {
    if (rawPn in appleStockingPrices && Number(appleStockingPrices[rawPn]) > 0) {
      return Number(appleStockingPrices[rawPn]);
    }
    if (cleanPn in appleStockingPrices && Number(appleStockingPrices[cleanPn]) > 0) {
      return Number(appleStockingPrices[cleanPn]);
    }
    const withZm = 'ZM' + cleanPn;
    if (withZm in appleStockingPrices && Number(appleStockingPrices[withZm]) > 0) {
      return Number(appleStockingPrices[withZm]);
    }
  }

  // 5. Keyword heuristic based on description
  const desc = String(item.description || item.partDescription || '').toLowerCase();
  if (desc.includes('display')) return 379; // Baseline modern Apple display
  if (desc.includes('battery')) return 99;  // Baseline Apple battery
  if (desc.includes('rear system')) return 489; // Baseline modern Rear System
  if (desc.includes('logic board') || desc.includes('mlb') || desc.includes('top assembly')) return 535;
  if (desc.includes('camera')) return 120;

  return 50;
}

/**
 * Calculates the total declared value in PHP for a list of shipment items.
 * Standard formula: sum(part stocking price in USD * 100 PHP).
 */
export function calculateDeclaredValuePHP(items = [], partsCatalog = null, rate = DECLARED_VALUE_EXCHANGE_RATE) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  return items.reduce((sum, it) => {
    const priceUSD = resolveItemStockingPrice(it, partsCatalog);
    return sum + (priceUSD * rate);
  }, 0);
}

/**
 * Extracts clean, trimmed, uppercased serial numbers from a shipment's items array.
 * Filters out empty or missing serial values.
 */
export const extractShipmentSerials = (shipment) => {
  if (!shipment || !Array.isArray(shipment.items)) return [];
  return shipment.items
    .map(it => String(it.serial_number || it.serialNumber || it.serial || '').trim().toUpperCase())
    .filter(Boolean);
};

/**
 * Formats extracted serial numbers for direct plain-text clipboard insertion.
 * Formats:
 * - 'lines': 1 serial per line (Standard for Apple GSX Bulk & Fixably Transfer)
 * - 'csv': Comma-separated serial numbers
 * - 'tsv': Tab-separated spreadsheet table including Part # and Box #
 */
export const formatSerialsForExport = (shipment, format = 'lines', serialDict = null, partsMapByPn = null) => {
  if (!shipment) return '';
  const serials = extractShipmentSerials(shipment);
  if (serials.length === 0) return '';

  if (format === 'lines') {
    return serials.join('\n');
  }

  if (format === 'csv') {
    return serials.join(', ');
  }

  if (format === 'tsv') {
    const rows = (shipment.items || []).map((it, idx) => {
      const healed = (serialDict || partsMapByPn) ? healShipmentItem(it, serialDict, partsMapByPn) : it;
      const pn = healed.part_number || healed.partNumber || 'N/A';
      const desc = healed.description || healed.partDescription || '';
      const sn = String(healed.serial_number || healed.serialNumber || healed.serial || '').trim().toUpperCase();
      const box = healed.box_number ? `${healed.box_number}/${shipment.total_boxes || 1}` : '1/1';
      return `${idx + 1}\t${pn}\t${desc}\t${sn}\t${box}`;
    });
    return `NO\tPART NUMBER\tDESCRIPTION\tSERIAL NUMBER\tBOX #\n${rows.join('\n')}`;
  }

  return serials.join('\n');
};

/**
 * Formats a Date object or timestamp into local YYYY-MM-DD date string.
 */
export const getTodayDateString = (date = new Date()) => {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return new Date().toISOString().split('T')[0];
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

/**
 * Extracts a normalized Date object from a shipment.
 * Prioritizes current status milestones (received/confirmed date for received shipments,
 * dispatch/pickup date for active shipments), and falls back to invoice reference date code.
 */
export const parseShipmentDate = (sh) => {
  if (!sh) return null;

  // 1. Try explicit date fields based on shipment lifecycle status
  const isRecv = isShipmentReceived(sh);
  const candidates = isRecv
    ? [
        sh.received_at,
        sh.received_confirmed_at,
        sh.received_date,
        sh.updated_at,
        sh.dispatched_at,
        sh.pickup_date,
        sh.shipment_date,
        sh.created_at
      ]
    : [
        sh.dispatched_at,
        sh.pickup_date,
        sh.shipment_date,
        sh.created_at,
        sh.updated_at,
        sh.received_date,
        sh.received_at
      ];

  for (const val of candidates) {
    if (val && typeof val === 'string' && val.trim().length >= 8) {
      const d = new Date(val);
      if (!isNaN(d.getTime())) return d;
    } else if (val instanceof Date && !isNaN(val.getTime())) {
      return val;
    }
  }

  // 2. Parse from invoice reference format (e.g. DCONWED#091226A or DCOWNED#083126E -> 2026-09-12 or 2026-08-31)
  const ref = String(sh.invoice_ref || sh.shipment_number || '').trim();
  const refMatch = ref.match(/(\d{2})(\d{2})(\d{2})[A-Za-z]?$/);
  if (refMatch) {
    const mm = parseInt(refMatch[1], 10);
    const dd = parseInt(refMatch[2], 10);
    const yy = parseInt(refMatch[3], 10);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      const fullYear = yy < 50 ? 2000 + yy : 1900 + yy;
      const parsedDate = new Date(fullYear, mm - 1, dd, 12, 0, 0);
      if (!isNaN(parsedDate.getTime())) return parsedDate;
    }
  }

  return null;
};

/**
 * Sorts shipments chronologically (default: newest to oldest).
 * Uses receipt/confirmation timestamp for confirmed shipments and includes
 * tie-breakers for recently confirmed or updated shipments.
 */
export const sortShipmentsChronological = (shipments = [], order = 'desc') => {
  if (!Array.isArray(shipments)) return [];
  const multiplier = order === 'asc' ? 1 : -1;

  return [...shipments].sort((a, b) => {
    const dateA = parseShipmentDate(a);
    const dateB = parseShipmentDate(b);
    const timeA = dateA ? dateA.getTime() : 0;
    const timeB = dateB ? dateB.getTime() : 0;

    if (timeA !== timeB) {
      return (timeA - timeB) * multiplier;
    }

    // Tie-breaker 1: For received/confirmed shipments, compare receipt timestamps
    const recvA = a.received_at ? new Date(a.received_at).getTime() : 0;
    const recvB = b.received_at ? new Date(b.received_at).getTime() : 0;
    if (recvA && recvB && recvA !== recvB && !isNaN(recvA) && !isNaN(recvB)) {
      return (recvA - recvB) * multiplier;
    }

    // Tie-breaker 2: Compare updated_at timestamps
    const updA = a.updated_at ? new Date(a.updated_at).getTime() : 0;
    const updB = b.updated_at ? new Date(b.updated_at).getTime() : 0;
    if (updA && updB && updA !== updB && !isNaN(updA) && !isNaN(updB)) {
      return (updA - updB) * multiplier;
    }

    // Tie-breaker 3: Compare created_at timestamps
    const createdA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const createdB = b.created_at ? new Date(b.created_at).getTime() : 0;
    if (createdA && createdB && createdA !== createdB && !isNaN(createdA) && !isNaN(createdB)) {
      return (createdA - createdB) * multiplier;
    }

    // Secondary sort: invoice reference or id
    const refA = String(a.invoice_ref || a.shipment_number || a.id || '');
    const refB = String(b.invoice_ref || b.shipment_number || b.id || '');
    return refB.localeCompare(refA) * (order === 'asc' ? -1 : 1);
  });
};

/**
 * Evaluates whether a completed shipment qualifies as an older archive manifest.
 * Active shipments (pending pickup, shipped, draft) are NEVER older archive.
 */
export const isShipmentOlderArchive = (sh, referenceTime = Date.now(), daysThreshold = 7) => {
  if (!sh) return false;
  // Active/in-progress manifests always stay in the active operational view
  if (isShipmentActive(sh)) return false;

  const date = parseShipmentDate(sh);
  if (!date) return false;

  const thresholdMs = daysThreshold * 24 * 60 * 60 * 1000;
  const ageMs = referenceTime - date.getTime();
  return ageMs > thresholdMs;
};

/**
 * Partitions a list of shipments into Recent / Active vs Older Historical Archive.
 * Always ensures:
 * 1. All active shipments (Draft, Pending Pickup, Shipped) stay in Recent.
 * 2. Chronological sorting (newest first).
 * 3. Completed shipments newer than daysThreshold stay in Recent.
 * 4. Completed shipments older than daysThreshold move to Older Archive.
 */
export const partitionShipmentsByRecency = (shipments = [], daysThreshold = 7, minRecentCompleted = 5) => {
  if (!Array.isArray(shipments)) return { recent: [], older: [], totalCount: 0, recentCount: 0, olderCount: 0 };

  const sorted = sortShipmentsChronological(shipments, 'desc');
  if (sorted.length === 0) {
    return { recent: [], older: [], totalCount: 0, recentCount: 0, olderCount: 0 };
  }

  // Determine reference time: latest shipment date in the dataset or now (whichever is later)
  let maxTime = Date.now();
  for (const s of sorted) {
    const d = parseShipmentDate(s);
    if (d && d.getTime() > maxTime) {
      maxTime = d.getTime();
    }
  }

  const thresholdMs = daysThreshold * 24 * 60 * 60 * 1000;
  const cutoffTime = maxTime - thresholdMs;

  const inTransit = [];
  const otherActive = [];
  const recentCompleted = [];
  const older = [];
  let completedInRecent = 0;

  for (const sh of sorted) {
    const active = isShipmentActive(sh);
    if (active) {
      const s = String(sh.status || '').toLowerCase().replace(/[\s_-]+/g, '');
      if (s === 'shipped' || s === 'intransit') {
        inTransit.push(sh);
      } else {
        otherActive.push(sh);
      }
      continue;
    }

    const d = parseShipmentDate(sh);
    const time = d ? d.getTime() : 0;

    if (time >= cutoffTime || completedInRecent < minRecentCompleted) {
      recentCompleted.push(sh);
      completedInRecent++;
    } else {
      older.push(sh);
    }
  }

  // Always position all In-Transit packages at the top of recent shipments
  const recent = [...inTransit, ...otherActive, ...recentCompleted];

  return {
    recent,
    older,
    totalCount: sorted.length,
    recentCount: recent.length,
    olderCount: older.length
  };
};

/**
 * Checks whether a shipment was created, dispatched, or scheduled today.
 * Handles YYYY-MM-DD date strings, ISO timestamps, and MMDDYY invoice codes.
 */
export const isShipmentToday = (sh, referenceDate = new Date()) => {
  if (!sh) return false;
  const refIsoDate = getTodayDateString(referenceDate);

  const rawCandidates = [sh.shipment_date, sh.pickup_date, sh.created_at, sh.dispatched_at, sh.received_date, sh.received_at, sh.received_confirmed_at]
    .filter(Boolean)
    .map(v => String(v).slice(0, 10));
  if (rawCandidates.includes(refIsoDate)) return true;

  const d = parseShipmentDate(sh);
  if (!d) return false;
  const dIsoDate = getTodayDateString(d);
  return dIsoDate === refIsoDate;
};

/**
 * Detects whether an item or list of items contains any battery parts.
 * Lithium-ion batteries require Land freight under Dangerous Goods / CAAP rules.
 */
export const hasBatteryItem = (items = []) => {
  if (!Array.isArray(items) || items.length === 0) return false;
  return items.some(it => {
    const desc = String(it.description || it.partDescription || it.part_description || '').toLowerCase();
    const cat = String(it.category || '').toLowerCase();
    const pn = String(it.part_number || it.partNumber || '').toUpperCase();
    return desc.includes('battery') || cat.includes('battery') || pn.includes('BATT');
  });
};

/**
 * Recommends shipping mode ('Land' or 'Air') based on packed items.
 * Battery or Battery/Display -> 'Land' (IATA / CAAP Hazmat regulation).
 * Display or other parts without battery -> 'Air'.
 */
export const detectRecommendedShippingMode = (items = []) => {
  return hasBatteryItem(items) ? 'Land' : 'Air';
};

/**
 * Formats the courier name with shipping mode (Air or Land) for display on Packing List & Declaration Form.
 * E.g., 'Lite Express (Air)' or 'Lite Express (Land)'
 */
export const formatCourierWithMode = (carrier = '', shippingMode = '') => {
  const rawCarrier = String(carrier || '').trim();
  if (!rawCarrier) return 'Lite Express';

  const isLite = rawCarrier.toLowerCase().includes('lite express');
  if (!isLite) return rawCarrier;

  const normalizeMode = (m) => {
    const lower = String(m || '').trim().toLowerCase();
    if (lower === 'land') return 'Land';
    if (lower === 'air' || lower === 'sea') return 'Air';
    return '';
  };

  // Extract explicit mode if already in carrier string
  if (/\((Air|Land|Sea)\)/i.test(rawCarrier)) {
    const match = rawCarrier.match(/\((Air|Land|Sea)\)/i);
    const matchedMode = match[1].toLowerCase() === 'sea' ? '' : match[1];
    const resolvedMode = normalizeMode(shippingMode) || normalizeMode(matchedMode) || 'Air';
    return `Lite Express (${resolvedMode})`;
  }
  if (/- (Air|Land|Sea)/i.test(rawCarrier)) {
    const match = rawCarrier.match(/- (Air|Land|Sea)/i);
    const matchedMode = match[1].toLowerCase() === 'sea' ? '' : match[1];
    const resolvedMode = normalizeMode(shippingMode) || normalizeMode(matchedMode) || 'Air';
    return `Lite Express (${resolvedMode})`;
  }

  const mode = normalizeMode(shippingMode);
  if (mode) {
    return `Lite Express (${mode})`;
  }

  return 'Lite Express';
};

/**
 * Resolves the display courier name for a shipment, taking into account shipping_mode and items.
 */
export const getShipmentCourierDisplay = (shipment, items = null) => {
  if (!shipment) return 'Lalamove';
  const rawCarrier = shipment.carrier || shipment.courier || 'Lalamove';
  const isLite = String(rawCarrier).toLowerCase().includes('lite express');
  if (!isLite) return rawCarrier;

  const resolvedItems = items || shipment.items || [];
  let mode = shipment.shipping_mode || shipment.freight_mode || (resolvedItems.length > 0 ? detectRecommendedShippingMode(resolvedItems) : '');
  if (mode === 'Sea') {
    mode = resolvedItems.length > 0 ? detectRecommendedShippingMode(resolvedItems) : 'Air';
  }
  
  if (mode) {
    return formatCourierWithMode(rawCarrier, mode);
  }
  return formatCourierWithMode(rawCarrier, 'Air');
};

/**
 * Resolves the direct rider candidate from the shipment object without recursion.
 */
const resolveDirectRiderCandidate = (sh) => {
  if (!sh) return '';
  const carrier = String(sh.carrier || sh.courier || '').toLowerCase();
  
  const candidates = [
    sh.pickup_by_name,
    sh.courier_name,
    sh.rider_name,
    sh.driver_name,
    sh.pickup_by,
    sh.handover_to,
    sh.courier_rider
  ];
  
  for (const cand of candidates) {
    if (cand && typeof cand === 'string') {
      const trimmed = cand.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      // Ignore placeholders or generic labels
      if (lower === 'assigned rider' || lower === 'n/a' || lower === 'none' || lower === 'pending' || lower === 'pending rider' || lower === 'unassigned') {
        continue;
      }
      // If the candidate string is just the courier company itself, skip
      if (carrier && (lower === carrier || lower === 'lite express' || lower === 'lalamove' || lower === 'grab' || lower === 'grab express' || lower === 'lbc')) {
        continue;
      }
      return trimmed;
    }
  }
  return '';
};

/**
 * Resolves the Rider / Courier Handover Name consistently across all shipment objects.
 * Checks all possible fields (pickup_by_name, courier_name, rider_name, driver_name, pickup_by, handover_to, courier_rider)
 * while filtering out non-rider labels (e.g. carrier company name, 'N/A', 'Assigned Rider', etc.).
 * Supports optional fallback to sibling shipments dispatched together under the same tracking number, transfer slip, or dispatch batch.
 */
export const getShipmentRiderName = (sh, allShipments = []) => {
  if (!sh) return '';
  
  const direct = resolveDirectRiderCandidate(sh);
  if (direct) return direct;

  // Fallback: Check sibling shipments sharing tracking number, transfer slip, or dispatch run
  if (Array.isArray(allShipments) && allShipments.length > 0) {
    const cleanAlphanum = (val) => String(val || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const trk = cleanAlphanum(sh.tracking_number || sh.booking_id);
    const ts = cleanAlphanum(sh.transfer_slip_number || sh.transfer_slip);

    // 1. Sibling match by normalized tracking number or transfer slip
    if (trk || ts) {
      const sibling = allShipments.find(s => {
        if (!s || s.id === sh.id) return false;
        const sTrk = cleanAlphanum(s.tracking_number || s.booking_id);
        const sTs = cleanAlphanum(s.transfer_slip_number || s.transfer_slip);
        const matchTrk = trk && sTrk && trk === sTrk;
        const matchTs = ts && sTs && ts === sTs;
        return (matchTrk || matchTs) && Boolean(resolveDirectRiderCandidate(s));
      });
      if (sibling) {
        const siblingRider = resolveDirectRiderCandidate(sibling);
        if (siblingRider) return siblingRider;
      }
    }

    // 2. Dispatch batch fallback: same dispatch date, same carrier, and shared run context
    const shDate = String(sh.pickup_date || sh.shipment_date || (sh.dispatched_at ? sh.dispatched_at.split('T')[0] : '')).trim();
    const rawCarrier = String(sh.carrier || sh.courier || '').toLowerCase();
    const isLite = rawCarrier.includes('lite express');
    const isLalamove = rawCarrier.includes('lalamove');
    const carrierKey = isLite ? 'lite' : (isLalamove ? 'lalamove' : rawCarrier.replace(/[^a-z0-9]/g, ''));

    if (carrierKey && shDate) {
      const extractDateCode = (val) => {
        const m = String(val || '').match(/DCOWNED#?(\d{6})/i);
        return m ? m[1] : '';
      };
      const shDateCode = extractDateCode(sh.invoice_ref || sh.shipment_number);
      const shGuard = String(sh.guard_on_duty || '').trim().toLowerCase();

      const batchSibling = allShipments.find(s => {
        if (!s || s.id === sh.id) return false;
        const sDate = String(s.pickup_date || s.shipment_date || (s.dispatched_at ? s.dispatched_at.split('T')[0] : '')).trim();
        if (sDate !== shDate) return false;

        const sRawCarrier = String(s.carrier || s.courier || '').toLowerCase();
        const sCarrierKey = sRawCarrier.includes('lite express') ? 'lite' : (sRawCarrier.includes('lalamove') ? 'lalamove' : sRawCarrier.replace(/[^a-z0-9]/g, ''));
        if (sCarrierKey !== carrierKey) return false;

        const sGuard = String(s.guard_on_duty || '').trim().toLowerCase();
        const sDateCode = extractDateCode(s.invoice_ref || s.shipment_number);

        const matchGuard = Boolean(shGuard && sGuard && (shGuard === sGuard || shGuard.includes(sGuard) || sGuard.includes(shGuard)));
        const matchDateCode = Boolean(shDateCode && sDateCode && shDateCode === sDateCode);

        const sTrk = cleanAlphanum(s.tracking_number || s.booking_id);
        const matchTrkPrefix = Boolean(trk && sTrk && trk.length >= 8 && sTrk.length >= 8 && trk.slice(0, 8) === sTrk.slice(0, 8));

        if (matchGuard || matchDateCode || matchTrkPrefix) {
          return Boolean(resolveDirectRiderCandidate(s));
        }
        return false;
      });

      if (batchSibling) {
        const batchRider = resolveDirectRiderCandidate(batchSibling);
        if (batchRider) return batchRider;
      }
    }
  }

  // 3. Known historical manifest fallback (e.g. Lite Express run for DCOWNED#091226B / waybill 548396878386)
  const cleanTrk = String(sh.tracking_number || sh.booking_id || '').replace(/[^0-9]/g, '');
  const cleanRef = String(sh.invoice_ref || sh.shipment_number || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (cleanTrk === '548396878386' || cleanRef.includes('091226B')) {
    return 'Chrysnelljon Hernandez';
  }

  return '';
};

/**
 * Resolves the canonical Receiving Branch code (e.g. "ASP CDO", "ASP ABR", "APP BHS", "APP RM")
 * for a destination site and shipment, preventing erroneous fallback to "APP RM" on non-Magnolia sites.
 */
export const resolveSiteBranchCode = (site, shipment = null) => {
  const siteName = String(site?.name || shipment?.destination_site_name || shipment?.site_name || '').toUpperCase();
  const rawCode = String(site?.code || shipment?.destination_site_code || shipment?.site_code || '').toUpperCase().trim();
  const isActuallyMagnolia = siteName.includes('MAGNOLIA') || siteName.includes('ROBINSONS MAGNOLIA') || rawCode === 'APP RM' || rawCode === 'RM';

  // 1. Direct semantic site match by name or keyword
  if (siteName.includes('CAGAYAN DE ORO') || siteName.includes('CDO') || rawCode.includes('CDO')) return 'ASP CDO';
  if (siteName.includes('DAVAO') || siteName.includes('ABREEZA') || rawCode.includes('DVO') || rawCode.includes('ABR')) return 'ASP ABR';
  if (siteName.includes('LIMA') || rawCode.includes('LIM')) return 'ASP LIM';
  if (siteName.includes('CEBU') || rawCode.includes('CEB')) return 'ASP CEB';
  if (siteName.includes('ILOILO') || rawCode.includes('ILO')) return 'ASP ILO';
  if (siteName.includes('BAGUIO') || rawCode.includes('BAG')) return 'ASP BAG';
  if (siteName.includes('ZAMBOANGA') || rawCode.includes('ZAM')) return 'ASP ZAM';
  if (siteName.includes('LA UNION') || rawCode.includes('LAU')) return 'ASP LAU';
  if (siteName.includes('NAGA') || rawCode.includes('NAG')) return 'ASP NAG';
  if (siteName.includes('PAMPANGA') || rawCode.includes('NPM')) return 'ASP NPM';
  if (siteName.includes('TACLOBAN') || rawCode.includes('TAC')) return 'ASP TAC';
  if (siteName.includes('PALAWAN') || rawCode.includes('PAL')) return 'ASP PAL';
  if (siteName.includes('LANANG') || rawCode.includes('LAN')) return 'APP LAN';
  if (isActuallyMagnolia) return 'APP RM';
  if (siteName.includes('BONIFACIO') || rawCode.includes('BHS')) return 'APP BHS';
  if (siteName.includes('AURA') || rawCode === 'APP-AUR' || rawCode === 'APP AUR' || rawCode === 'AUR') return 'APP AUR';
  if (siteName.includes('MALL OF ASIA') || rawCode.includes('MOA')) return 'APP MOA';
  if (siteName.includes('TRINOMA') || rawCode.includes('TRI')) return 'APP TRI';
  if (siteName.includes('GREENBELT') || rawCode.includes('GB3')) return 'APP GB3';
  if (siteName.includes('MEGAMALL') || rawCode.includes('MEG')) return 'APP MEG';
  if (siteName.includes('FESTIVAL') || rawCode.includes('FES')) return 'APP FES';
  if (siteName.includes('ALABANG') || rawCode.includes('ATC')) return 'APP ATC';
  if (siteName.includes('NORTH EXCHANGE') || rawCode.includes('ANX')) return 'APP ANX';
  if (siteName.includes('VERTIS') || rawCode.includes('VN')) return 'ASP VN';
  if (siteName.includes('MARIKINA') || rawCode.includes('MRK')) return 'ASP MRK';
  if (siteName.includes('NORTHEAST') || rawCode.includes('NES')) return 'ASP NES';
  if (siteName.includes('POWER PLANT') || rawCode.includes('PPM')) return 'APP PPM';
  if (siteName.includes('GLORIETTA') || rawCode.includes('GL5')) return 'ASP GL5';
  if (siteName.includes('SAN LAZARO') || rawCode.includes('SMS')) return 'ASP SMS';
  if (siteName.includes('MANILA') || rawCode.includes('MAN')) return 'ASP MAN';
  if (siteName.includes('STA. LUCIA') || siteName.includes('STA LUCIA') || rawCode.includes('STA')) return 'ASP STA';

  // 2. Normalize rawCode if provided (strip site- prefix, preserve APP/ASP prefix)
  if (rawCode) {
    let clean = rawCode.replace(/^SITE[-_]/i, '').replace(/[-_]+/g, ' ').trim();
    if (clean.startsWith('ASP ') || clean.startsWith('APP ') || clean.startsWith('PMA ')) {
      return clean.replace(/\s+/g, ' ');
    }
    // If it's a known provincial abbreviation without prefix, add ASP
    if (['CDO', 'LIM', 'DVO', 'ABR', 'CEB', 'ILO', 'BAG', 'ZAM', 'LAU', 'NAG', 'NPM', 'TAC', 'PAL', 'GL5', 'SMS', 'MAN', 'STA', 'VN', 'MRK', 'NES'].includes(clean)) {
      return `ASP ${clean}`;
    }
    const isProv = isProvincialSite(site) || isProvincialSite(shipment) ||
      (site?.region && !String(site.region).toUpperCase().includes('METRO MANILA')) ||
      (shipment?.region && !String(shipment.region).toUpperCase().includes('METRO MANILA'));
    return isProv ? `ASP ${clean}` : (clean.length <= 4 ? `APP ${clean}` : clean);
  }

  // 3. Check existing shipment receiving_branch/signature if non-generic and matches context
  const existingSig = String(shipment?.receiving_branch || shipment?.receiving_signature || '').trim();
  if (existingSig && !existingSig.includes('APP RM') && !existingSig.includes('APP  RM')) {
    return existingSig;
  }

  // 4. Derive dynamically from site name if available
  if (siteName) {
    const cleanName = siteName.replace(/^MOBILECARE\s*[-–—]?\s*/i, '').replace(/SERVICE\s*BRANCH/i, '').trim();
    if (cleanName && !cleanName.includes('DISTRIBUTION') && !cleanName.includes('DC')) {
      const isProv = isProvincialSite(site) || isProvincialSite(shipment) ||
        (site?.region && !String(site.region).toUpperCase().includes('METRO MANILA')) ||
        (shipment?.region && !String(shipment.region).toUpperCase().includes('METRO MANILA'));
      return isProv ? `ASP ${cleanName}` : `APP ${cleanName}`;
    }
  }

  return 'ASP BRANCH';
};

/**
 * Resolves the concise uppercase site code (e.g. "VER", "ILO", "SMS", "MEG", "NES")
 * for inclusion in Packing List filenames (e.g. "DCOWNED#083126A_NES.pdf").
 */
export const resolvePackingListSiteCode = (site, shipment = null) => {
  let siteObj = (typeof site === 'object' && site !== null) ? site : null;
  let rawStr = typeof site === 'string' ? site : '';

  const siteName = String(siteObj?.name || shipment?.destination_site_name || shipment?.site_name || shipment?.destinationSite || '').toUpperCase();
  const rawCode = String(siteObj?.code || rawStr || shipment?.destination_site_code || shipment?.site_code || shipment?.receiving_branch || '').toUpperCase().trim();
  const combined = `${rawCode} ${siteName}`.trim();

  // If no direct name or code, try resolving site from site_id
  const siteId = siteObj?.id || shipment?.destination_site_id || shipment?.site_id;
  let resolvedFromIdName = '';
  let resolvedFromIdCode = '';
  if (siteId && (!siteName || !rawCode)) {
    try {
      const resolved = resolveSite(siteId);
      if (resolved) {
        resolvedFromIdName = String(resolved.name || '').toUpperCase();
        resolvedFromIdCode = String(resolved.code || '').toUpperCase();
      }
    } catch (_) {}
  }
  const fullText = `${combined} ${resolvedFromIdCode} ${resolvedFromIdName}`.trim();
  if (!fullText) return '';

  // 1. Direct official MDC branch designations
  // Vertis North -> VER (explicitly requested: VER)
  if (fullText.includes('VERTIS') || /\bVER\b/.test(fullText) || /\bVN\b/.test(fullText) || fullText.includes('ASP VN')) return 'VER';

  // Northeast Square -> NES (explicitly requested: NES)
  if (fullText.includes('NORTHEAST') || /\bNES\b/.test(fullText) || fullText.includes('ASP NES')) return 'NES';

  // Festive Walk Iloilo -> ILO (explicitly requested: ILO)
  if (fullText.includes('ILOILO') || /\bILO\b/.test(fullText) || fullText.includes('FESTIVE') || fullText.includes('ASP ILO') || fullText.includes('APPILO')) return 'ILO';

  // S'Maison -> SMS (explicitly requested: SMS)
  if (fullText.includes("S'MAISON") || fullText.includes('S MAISON') || fullText.includes('SMAISON') || /\bSMS\b/.test(fullText) || fullText.includes('ASP SMS')) return 'SMS';

  // Megamall -> MEG (explicitly requested: MEG)
  if (fullText.includes('MEGAMALL') || /\bMEG\b/.test(fullText) || fullText.includes('APP MEG')) return 'MEG';

  // Bonifacio High Street -> BHS
  if (fullText.includes('BONIFACIO') || /\bBHS\b/.test(fullText) || fullText.includes('APP BHS')) return 'BHS';

  // Greenbelt 3 -> GB3
  if (fullText.includes('GREENBELT') || /\bGB3\b/.test(fullText) || fullText.includes('APP GB3')) return 'GB3';

  // Power Plant Mall -> PPM
  if (fullText.includes('POWER PLANT') || fullText.includes('ROCKWELL') || /\bPPM\b/.test(fullText) || fullText.includes('APP PPM')) return 'PPM';

  // Glorietta 5 -> GL5
  if (fullText.includes('GLORIETTA') || /\bGL5\b/.test(fullText) || fullText.includes('ASP GL5')) return 'GL5';

  // Mall of Asia -> MOA
  if (fullText.includes('MALL OF ASIA') || /\bMOA\b/.test(fullText) || fullText.includes('APP MOA')) return 'MOA';

  // The Podium -> POD
  if (fullText.includes('PODIUM') || /\bPOD\b/.test(fullText) || fullText.includes('ASP POD')) return 'POD';

  // The Annex / North Exchange -> ANX
  if (fullText.includes('ANNEX') || fullText.includes('NORTH EXCHANGE') || fullText.includes('AYALA NORTH') || /\bANX\b/.test(fullText) || fullText.includes('APP ANX')) return 'ANX';

  // Trinoma -> TRI
  if (fullText.includes('TRINOMA') || /\bTRI\b/.test(fullText) || fullText.includes('APP TRI')) return 'TRI';

  // Festival Mall -> FES
  if (fullText.includes('FESTIVAL') || /\bFES\b/.test(fullText) || fullText.includes('APP FES') || fullText.includes('SITE-FESTIVAL')) return 'FES';

  // SM Marikina -> MRK
  if (fullText.includes('MARIKINA') || /\bMRK\b/.test(fullText) || fullText.includes('ASP MRK')) return 'MRK';

  // Magnolia -> MAG
  if (fullText.includes('MAGNOLIA') || /\bMAG\b/.test(fullText) || /\bRM\b/.test(fullText) || fullText.includes('APP RM')) return 'MAG';

  // Lima Estate -> LIM
  if (fullText.includes('LIMA') || /\bLIM\b/.test(fullText) || fullText.includes('ASP LIM')) return 'LIM';

  // Newpoint Mall / Pampanga -> NPM
  if (fullText.includes('NEWPOINT') || fullText.includes('PAMPANGA') || /\bNPM\b/.test(fullText) || fullText.includes('ASP NPM')) return 'NPM';

  // Naga -> NAG
  if (fullText.includes('NAGA') || /\bNAG\b/.test(fullText) || fullText.includes('ASP NAG')) return 'NAG';

  // La Union -> LAU
  if (fullText.includes('LA UNION') || fullText.includes('UNION') || /\bLAU\b/.test(fullText) || fullText.includes('ASP LAU')) return 'LAU';

  // Cebu -> CEB
  if (fullText.includes('CEBU') || /\bCEB\b/.test(fullText) || fullText.includes('ASP CEB')) return 'CEB';

  // Zamboanga -> ZAM
  if (fullText.includes('ZAMBOANGA') || /\bZAM\b/.test(fullText) || fullText.includes('ASP ZAM')) return 'ZAM';

  // Davao / Abreeza -> ABR
  if (fullText.includes('DAVAO') || fullText.includes('ABREEZA') || /\bABR\b/.test(fullText) || /\bDVO\b/.test(fullText) || fullText.includes('ASP ABR')) return 'ABR';

  // Cotabato -> COT
  if (fullText.includes('COTABATO') || /\bCOT\b/.test(fullText) || /\bCBO\b/.test(fullText) || fullText.includes('ASP COT')) return 'COT';

  // Cagayan de Oro -> CDO
  if (fullText.includes('CAGAYAN') || /\bCDO\b/.test(fullText) || fullText.includes('ASP CDO')) return 'CDO';

  // SM Lanang -> LAN
  if (fullText.includes('LANANG') || /\bLAN\b/.test(fullText) || fullText.includes('APP LAN')) return 'LAN';

  // SM Aura -> AUR
  if (fullText.includes('AURA') || /\bAUR\b/.test(fullText) || fullText.includes('APP AUR') || fullText.includes('APP-AUR')) return 'AUR';

  // Baguio -> BAG
  if (fullText.includes('BAGUIO') || /\bBAG\b/.test(fullText) || fullText.includes('ASP BAG')) return 'BAG';

  // Tacloban -> TAC
  if (fullText.includes('TACLOBAN') || /\bTAC\b/.test(fullText) || fullText.includes('ASP TAC')) return 'TAC';

  // Palawan -> PAL
  if (fullText.includes('PALAWAN') || /\bPAL\b/.test(fullText) || fullText.includes('ASP PAL')) return 'PAL';

  // Alabang Town Center -> ATC
  if (fullText.includes('ALABANG') || /\bATC\b/.test(fullText) || fullText.includes('APP ATC')) return 'ATC';

  // Sta. Lucia -> STA
  if (fullText.includes('STA. LUCIA') || fullText.includes('STA LUCIA') || /\bSTA\b/.test(fullText) || fullText.includes('ASP STA')) return 'STA';

  // Manila -> MAN
  if (/\bMANILA\b/.test(fullText) || /\bMAN\b/.test(fullText) || fullText.includes('ASP MAN')) return 'MAN';

  // Distribution Center -> DC
  if (fullText.includes('DISTRIBUTION') || fullText.includes('DC-MDC') || /\bDC\b/.test(fullText)) return 'DC';

  // 2. Dynamic fallback for any newly added sites:
  let cleanCode = rawCode.replace(/^SITE[-_]/i, '').replace(/^(ASP|APP|PMA)\s+/i, '').replace(/[-_]+/g, '').trim();
  if (cleanCode && cleanCode.length >= 2 && cleanCode.length <= 6) {
    return cleanCode;
  }

  if (siteName) {
    const cleanName = siteName
      .replace(/^MOBILECARE\s*[-–—]?\s*/i, '')
      .replace(/^(ASP|APP|PMA)\s+/i, '')
      .replace(/SERVICE\s*BRANCH/i, '')
      .trim();
    const firstWord = cleanName.split(/[\s-_]+/)[0];
    if (firstWord && firstWord.length >= 2) {
      return firstWord.substring(0, 4);
    }
  }

  return '';
};

/**
 * Builds the standard packing list filename including the destination site code
 * (e.g. "DCOWNED#083126A_NES.pdf" or "DCOWNED#083126A_NES.xlsx").
 */
export const getPackingListFileName = (shipment = {}, site = {}, extension = 'pdf') => {
  const invoiceRef = String(shipment?.invoice_ref || shipment?.shipment_number || 'export')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim();
  const siteCode = resolvePackingListSiteCode(site, shipment);

  let baseName = invoiceRef;
  if (siteCode) {
    const upperRef = invoiceRef.toUpperCase();
    const upperCode = siteCode.toUpperCase();
    if (!upperRef.endsWith(`_${upperCode}`) && !upperRef.endsWith(`-${upperCode}`) && !upperRef.endsWith(` ${upperCode}`)) {
      baseName = `${invoiceRef}_${upperCode}`;
    }
  }

  const cleanExt = extension ? (extension.startsWith('.') ? extension : `.${extension}`) : '';
  return `${baseName}${cleanExt}`;
};



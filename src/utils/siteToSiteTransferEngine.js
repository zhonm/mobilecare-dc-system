/**
 * Site-to-Site (S2S) Part Transfer Engine
 *
 * Manages direct inter-branch part transfers (e.g. ASP VN -> ASP NES)
 * completely separate from Central DC outbound shipments (DCOWNED#).
 *
 * Reference format: STS#MMDDYY[A-Z] (e.g. STS#122126A)
 * Lifecycle:
 *   pending_pickup (Packed / Ready for Pickup at origin branch)
 *   -> in_transit  (Handed to courier / in transit to destination branch)
 *   -> received_confirmed (Confirmed by destination branch or DC -> auto-added to destination stock on hand)
 */

export const S2S_REGISTRY_DOC_ID = 'master_site_to_site_transfers_registry';
export const S2S_LOCAL_STORAGE_KEY = 'mdc_site_to_site_transfers';

export const S2S_STATUS = {
  PENDING_PICKUP: 'pending_pickup',
  IN_TRANSIT: 'in_transit',
  RECEIVED_CONFIRMED: 'received_confirmed',
  CANCELLED: 'cancelled'
};

export function normalizeS2SStatus(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'received_confirmed' || s === 'received' || s === 'delivered' || s === 'completed') {
    return S2S_STATUS.RECEIVED_CONFIRMED;
  }
  if (s === 'in_transit' || s === 'shipped' || s === 'dispatched') {
    return S2S_STATUS.IN_TRANSIT;
  }
  if (s === 'cancelled' || s === 'canceled') {
    return S2S_STATUS.CANCELLED;
  }
  return S2S_STATUS.PENDING_PICKUP;
}

export function getS2SStatusMeta(status) {
  const norm = normalizeS2SStatus(status);
  switch (norm) {
    case S2S_STATUS.RECEIVED_CONFIRMED:
      return {
        label: 'Received Confirmed',
        shortLabel: 'Received',
        bg: '#dcfce7',
        color: '#166534',
        border: '#86efac'
      };
    case S2S_STATUS.IN_TRANSIT:
      return {
        label: 'In Transit',
        shortLabel: 'In Transit',
        bg: '#e0f2fe',
        color: '#0369a1',
        border: '#bae6fd'
      };
    case S2S_STATUS.CANCELLED:
      return {
        label: 'Cancelled',
        shortLabel: 'Cancelled',
        bg: '#fee2e2',
        color: '#991b1b',
        border: '#fecaca'
      };
    case S2S_STATUS.PENDING_PICKUP:
    default:
      return {
        label: 'Ready for Pickup',
        shortLabel: 'Pending Pickup',
        bg: '#fef3c7',
        color: '#92400e',
        border: '#fcd34d'
      };
  }
}

/**
 * Generates a unique Site-to-Site transfer reference number (distinct from DCOWNED#).
 * Format: STS#MMDDYYA, STS#MMDDYYB, ...
 */
export function generateNextSiteTransferRef(existingTransfers = [], nowDate = new Date()) {
  const mm = String(nowDate.getMonth() + 1).padStart(2, '0');
  const dd = String(nowDate.getDate()).padStart(2, '0');
  const yy = String(nowDate.getFullYear()).slice(-2);
  const prefix = `STS#${mm}${dd}${yy}`;

  const usedRefs = new Set(
    (Array.isArray(existingTransfers) ? existingTransfers : [])
      .map(t => String(t?.transfer_ref || '').trim().toUpperCase())
      .filter(Boolean)
  );

  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    const candidate = `${prefix}${letter}`;
    if (!usedRefs.has(candidate)) return candidate;
  }

  let seq = 1;
  while (usedRefs.has(`${prefix}Z${seq}`)) seq += 1;
  return `${prefix}Z${seq}`;
}

/**
 * Validates a new site-to-site transfer payload before creation.
 */
export function validateSiteTransferPayload({ originSite, destinationSite, items = [] }) {
  if (!originSite?.id && !originSite?.code) {
    return { valid: false, error: 'Origin (sending) branch is required.' };
  }
  if (!destinationSite?.id && !destinationSite?.code) {
    return { valid: false, error: 'Destination (receiving) branch is required.' };
  }
  const origKey = String(originSite.id || originSite.code || '').trim().toLowerCase();
  const destKey = String(destinationSite.id || destinationSite.code || '').trim().toLowerCase();
  const origCode = String(originSite.code || '').trim().toUpperCase();
  const destCode = String(destinationSite.code || '').trim().toUpperCase();

  if ((origKey && destKey && origKey === destKey) || (origCode && destCode && origCode === destCode)) {
    return { valid: false, error: 'Origin and destination sites cannot be the same branch.' };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { valid: false, error: 'Select at least one part/serial to transfer.' };
  }
  return { valid: true, error: null };
}

/**
 * Computes clean unit transition when an S2S transfer is created, confirmed, or rolled back.
 */
export function applyS2STransferToUnits(inventoryUnits = [], transfer, action = 'create', meta = {}) {
  if (!transfer || !Array.isArray(transfer.items) || transfer.items.length === 0) {
    return Array.isArray(inventoryUnits) ? [...inventoryUnits] : [];
  }

  const nowIso = meta.nowIso || new Date().toISOString();
  const serialsSet = new Set(
    transfer.items
      .map(it => String(it?.serial_number || it?.serialNumber || '').trim().toUpperCase())
      .filter(Boolean)
  );
  const idsSet = new Set(
    transfer.items
      .map(it => String(it?.unit_id || it?.id || '').trim())
      .filter(Boolean)
  );

  const destShortCode = String(transfer.destination_site_code || 'BRANCH').toUpperCase().replace(/^(ASP|APP)\s+/, '');
  const originShortCode = String(transfer.origin_site_code || 'BRANCH').toUpperCase().replace(/^(ASP|APP)\s+/, '');
  const destOwner = `${destShortCode}_MSPI-OWNED`;
  const originOwner = `${originShortCode}_MSPI-OWNED`;

  const matchedSerials = new Set();
  const nextUnits = (Array.isArray(inventoryUnits) ? inventoryUnits : []).map((u) => {
    const s = String(u?.serial_number || '').trim().toUpperCase();
    const uid = String(u?.id || '').trim();
    const isMatch = (s && serialsSet.has(s)) || (uid && idsSet.has(uid));
    if (!isMatch) return u;
    if (s) matchedSerials.add(s);

    if (action === 'create' || action === 'dispatch') {
      return {
        ...u,
        status: action === 'dispatch' ? 'in_transit' : 'packed',
        s2s_transfer_id: transfer.id,
        s2s_transfer_ref: transfer.transfer_ref,
        transferred_to_site_id: transfer.destination_site_id,
        transferred_to_site_code: transfer.destination_site_code,
        transfer_slip_number: transfer.transfer_slip_number || u.transfer_slip_number || null,
        updated_at: nowIso
      };
    }

    if (action === 'confirm_receive') {
      const rawHistory = Array.isArray(u.movement_history) ? u.movement_history : [];
      const baseHistory = [];
      const normCode = (rawVal) => {
        const clean = String(rawVal || '').trim().toUpperCase().split(/\s*[—–|]\s*/)[0].replace(/^(ASP|APP)[-\s]+/, '').trim();
        const code = (clean === 'DC-MDC' || clean === 'SITE-DC' || clean === 'MDC') ? 'DC' : clean;
        if (!code || code === '[OBJECT OBJECT]' || code === 'ORIGIN SITE') return '';
        return code;
      };
      const pushCode = (rawVal) => {
        const code = normCode(rawVal);
        if (code && baseHistory[baseHistory.length - 1] !== code) {
          baseHistory.push(code);
        }
      };
      const ctsOriginCode = u.cts_origin_site ? normCode(u.cts_origin_site) : '';
      if (ctsOriginCode) pushCode(ctsOriginCode);

      const objectEntries = rawHistory.filter(e => e && typeof e === 'object');
      const stringEntries = rawHistory.filter(e => typeof e === 'string').map(normCode).filter(Boolean);
      const isSpuriousLeadingDc = Boolean(ctsOriginCode && ctsOriginCode !== 'DC' && stringEntries[0] === 'DC');

      objectEntries.forEach((entry) => {
        if (entry.from_site || entry.from_site_code) pushCode(entry.from_site || entry.from_site_code);
        if (entry.to_site || entry.to_site_code) pushCode(entry.to_site || entry.to_site_code);
      });
      stringEntries.forEach((code, idx) => {
        if (idx === 0 && isSpuriousLeadingDc) {
          pushCode('DC');
          return;
        }
        pushCode(code);
      });
      if (baseHistory.length === 0) pushCode(originShortCode);
      if (destShortCode && baseHistory[baseHistory.length - 1] !== destShortCode) {
        baseHistory.push(destShortCode);
      }

      return {
        ...u,
        status: 'in_stock',
        current_site_id: transfer.destination_site_id,
        site_code: transfer.destination_site_code,
        site_name: transfer.destination_site_name,
        current_owner: destOwner,
        s2s_transfer_id: transfer.id,
        s2s_transfer_ref: transfer.transfer_ref,
        s2s_origin_site_code: transfer.origin_site_code,
        transferred_at: transfer.received_at || nowIso,
        transferred_to_site_id: transfer.destination_site_id,
        transferred_to_site_code: transfer.destination_site_code,
        transfer_slip_number: transfer.transfer_slip_number || u.transfer_slip_number || null,
        received_at: transfer.received_at || nowIso,
        received_by: transfer.received_by_name || meta.actorName || 'Branch Staff',
        received_by_id: transfer.received_by_id || meta.actorId || null,
        is_manual_pmg_record: true,
        manual_entry_type: 's2s_receive',
        recorded_by_name: transfer.received_by_name || meta.actorName || u.recorded_by_name || null,
        recorded_by_id: transfer.received_by_id || meta.actorId || u.recorded_by_id || null,
        inv_value_verification_status: 'pending_verification',
        movement_history: baseHistory,
        transfer_count: Math.max((Number(u.transfer_count) || 0) + 1, baseHistory.length > 1 ? baseHistory.length - 1 : 1),
        latest_transfer_date: transfer.received_date || nowIso.substring(0, 10),
        updated_at: nowIso
      };
    }

    if (action === 'rollback') {
      return {
        ...u,
        status: 'in_stock',
        current_site_id: transfer.origin_site_id,
        site_code: transfer.origin_site_code,
        site_name: transfer.origin_site_name,
        current_owner: originOwner,
        s2s_transfer_id: null,
        s2s_transfer_ref: null,
        transferred_to_site_id: null,
        transferred_to_site_code: null,
        updated_at: nowIso
      };
    }

    return u;
  });

  // On confirm_receive, if a transferred item wasn't present in local inventoryUnits yet, add it to destination stock on hand!
  if (action === 'confirm_receive') {
    transfer.items.forEach((it) => {
      const s = String(it?.serial_number || it?.serialNumber || '').trim().toUpperCase();
      if (!s || matchedSerials.has(s)) return;
      nextUnits.push({
        id: it.unit_id || it.id || `unit-s2s-${s}`,
        part_id: it.part_id || null,
        part_number: it.part_number || '',
        description: it.description || '',
        iphone_model: it.model || it.iphone_model || '',
        serial_number: s,
        status: 'in_stock',
        current_site_id: transfer.destination_site_id,
        site_code: transfer.destination_site_code,
        site_name: transfer.destination_site_name,
        current_owner: destOwner,
        stock_name: `${destShortCode}_MSPI-Owned`,
        stock_type: it.stock_type || 'MSPI-Owned / C/I REP',
        stocking_price: Number(it.stocking_price || it.part_value || 0) || 0,
        box_number: it.box_number || 1,
        s2s_transfer_id: transfer.id,
        s2s_transfer_ref: transfer.transfer_ref,
        s2s_origin_site_code: transfer.origin_site_code,
        transferred_at: transfer.received_at || nowIso,
        transfer_slip_number: transfer.transfer_slip_number || null,
        received_at: transfer.received_at || nowIso,
        received_by: transfer.received_by_name || meta.actorName || 'Branch Staff',
        received_by_id: transfer.received_by_id || meta.actorId || null,
        is_manual_pmg_record: true,
        manual_entry_type: 's2s_receive',
        recorded_by_name: transfer.received_by_name || meta.actorName || null,
        recorded_by_id: transfer.received_by_id || meta.actorId || null,
        inv_value_verification_status: 'pending_verification',
        movement_history: [originShortCode, destShortCode],
        transfer_count: 1,
        latest_transfer_date: transfer.received_date || nowIso.substring(0, 10),
        created_at: nowIso,
        updated_at: nowIso,
        is_deleted: false
      });
    });
  }

  return nextUnits;
}

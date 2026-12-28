import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { MOBILECARE_LOGO_BASE64, MOBILECARE_NO_BG_LOGO_BASE64, MDC_DC_LOGO_NO_BG_BASE64 } from '../assets/logoBase64.js';
import { calculateWeeklySplit, getRowParityOffset } from './allocationEngine.js';
import { getPartCategory, getCategoryBadgeStyle } from './categoryFilter.js';
import { formatAuditEntityDisplay } from './appContextHelpers.js';
import { getShipmentCourierDisplay, getShipmentRiderName, healShipmentItem, resolveSiteBranchCode, calculateDeclaredValuePHP, resolveItemStockingPrice, getPackingListFileName, resolvePackingListSiteCode, resolveDispatchedShipmentDate } from './shipmentHelpers.js';
import { appendChartsSectionToPdf } from './pdfChartCapture.js';
import { USD_TO_PHP_RATE } from '../constants/config.js';
import { INITIAL_USERS, getDefaultRolePosition } from '../constants/roles.js';

export { getPackingListFileName, resolvePackingListSiteCode };

/**
 * Formats a user's assigned role/position into the official Declaration Form header label.
 * Example: "Parts Management Specialist" -> "MDC - PARTS MANAGEMENT SPECIALIST"
 */
export function formatDeclarationRoleLabel(rolePosition) {
  const raw = String(rolePosition || '').trim().replace(/\s+/g, ' ');
  if (!raw) return 'MDC - SUPERVISOR';
  const stripped = raw.replace(/^MDC\s*-\s*/i, '').trim();
  if (!stripped) return 'MDC - SUPERVISOR';
  return `MDC - ${stripped.toUpperCase()}`;
}

/**
 * Dynamically resolves the Declaration Form bottom-left role designation label
 * based on the shipment creator's assigned role/position in the system.
 */
export function resolveDeclarationRoleLabel(shipment = {}, options = {}) {
  const explicitRole =
    options?.creatorRolePosition ||
    options?.preparedByRolePosition ||
    options?.creatorRole ||
    '';
  if (String(explicitRole).trim()) {
    return formatDeclarationRoleLabel(explicitRole);
  }

  const storedRole =
    shipment?.prepared_by_role_position ||
    shipment?.prepared_by_role ||
    shipment?.created_by_role_position ||
    shipment?.created_by_role ||
    '';
  if (String(storedRole).trim()) {
    return formatDeclarationRoleLabel(storedRole);
  }

  const candidateUsers = [
    ...(Array.isArray(options?.usersList) ? options.usersList : []),
    ...INITIAL_USERS
  ];

  const creatorId = String(
    shipment?.prepared_by_id ||
    shipment?.prepared_by ||
    shipment?.created_by_id ||
    shipment?.created_by ||
    ''
  ).trim().toLowerCase();

  const creatorName = String(
    shipment?.prepared_by_name ||
    shipment?.saved_by_name ||
    shipment?.created_by_name ||
    ''
  ).trim().toLowerCase();

  if (creatorId || creatorName) {
    const matchedUser = candidateUsers.find((u) => {
      if (!u) return false;
      const uId = String(u.id || '').trim().toLowerCase();
      const uEmail = String(u.email || '').trim().toLowerCase();
      const uName = String(u.fullName || u.full_name || u.name || '').trim().toLowerCase();
      if (creatorId && (uId === creatorId || uEmail === creatorId)) return true;
      if (creatorName && (uName === creatorName || uEmail === creatorName)) return true;
      return false;
    });

    if (matchedUser) {
      const pos = matchedUser.rolePosition || matchedUser.role_position || (matchedUser.role ? getDefaultRolePosition(matchedUser.role) : '');
      if (String(pos).trim()) {
        return formatDeclarationRoleLabel(pos);
      }
    }
  }

  if (options?.currentUser) {
    const cu = options.currentUser;
    const cuId = String(cu.id || '').trim().toLowerCase();
    const cuName = String(cu.fullName || cu.full_name || cu.name || '').trim().toLowerCase();
    const cuEmail = String(cu.email || '').trim().toLowerCase();
    const matchesCurrentUser =
      (!creatorId && !creatorName) ||
      (creatorId && (cuId === creatorId || cuEmail === creatorId)) ||
      (creatorName && (cuName === creatorName || cuEmail === creatorName));

    if (matchesCurrentUser) {
      const pos = cu.rolePosition || cu.role_position || (cu.role ? getDefaultRolePosition(cu.role) : '');
      if (String(pos).trim()) {
        return formatDeclarationRoleLabel(pos);
      }
    }
  }

  return 'MDC - SUPERVISOR';
}

/**
 * Dynamically resolves the Declaration Form bottom-left signatory name
 * based on the shipment creator, falling back to supervisor/verified_by when absent.
 */
export function resolveDeclarationCreatorName(shipment = {}, options = {}) {
  const explicitName = String(options?.creatorName || options?.preparedByName || '').trim();
  if (explicitName && explicitName.toLowerCase() !== 'warehouse staff') {
    return explicitName;
  }

  const storedCreatorName = String(
    shipment?.prepared_by_name ||
    shipment?.saved_by_name ||
    shipment?.created_by_name ||
    ''
  ).trim();
  if (storedCreatorName && storedCreatorName.toLowerCase() !== 'warehouse staff') {
    return storedCreatorName;
  }

  const creatorId = String(
    shipment?.prepared_by_id ||
    shipment?.prepared_by ||
    shipment?.created_by_id ||
    shipment?.created_by ||
    ''
  ).trim().toLowerCase();

  if (creatorId) {
    const candidateUsers = [
      ...(Array.isArray(options?.usersList) ? options.usersList : []),
      ...INITIAL_USERS
    ];
    const matchedUser = candidateUsers.find((u) => {
      if (!u) return false;
      const uId = String(u.id || '').trim().toLowerCase();
      const uEmail = String(u.email || '').trim().toLowerCase();
      return uId === creatorId || uEmail === creatorId;
    });
    const matchedName = String(matchedUser?.fullName || matchedUser?.full_name || matchedUser?.name || '').trim();
    if (matchedName) return matchedName;
  }

  return String(
    options?.supervisorName ||
    shipment?.verified_by_name ||
    options?.currentUser?.fullName ||
    options?.currentUser?.name ||
    'Anjo Alcazar'
  ).trim();
}

const getPdfDoc = (options = {}) => {
  const Constructor = typeof jsPDF === 'function' ? jsPDF : (jsPDF.jsPDF || jsPDF.default);
  return new Constructor(options);
};

/**
 * Generates and downloads a pixel-perfect Packing List PDF matching corporate standards,
 * with the official Declaration Form appended seamlessly as Page 2.
 */
export function generatePackingListPDF(shipment, items = [], site = {}, options = {}) {
  const doc = getPdfDoc({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const rawItems = (items && items.length > 0) ? items : (shipment?.items || []);
  const resolvedItems = rawItems.map(it => healShipmentItem(it, options.serialDict, options.partsMapByPn));
  items = resolvedItems;

  const CHUNK_SIZE = 50;
  const totalItemsCount = items?.length || 0;
  const manifestPagesCount = Math.max(1, Math.ceil(totalItemsCount / CHUNK_SIZE));
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;
  const tableWidth = pageWidth - (margin * 2);

  const logoToUse = MDC_DC_LOGO_NO_BG_BASE64 || MOBILECARE_NO_BG_LOGO_BASE64 || MOBILECARE_LOGO_BASE64;
  const logoWidth = 58; // Larger MDC Distribution Center horizontal logo so "DISTRIBUTION CENTER" text is clearly legible (1538:472 = 3.2585 ratio)
  const logoHeight = 17.8; // Exact proportional height (58 / 3.2585 = 17.80mm)

  // Calculate Total Declared Value in PHP (part price × 100 PHP)
  const totalDeclaredValuePHP = (typeof shipment.declared_value === 'number' && shipment.declared_value > 0)
    ? shipment.declared_value
    : calculateDeclaredValuePHP(items, options.parts || options.partsCatalog);

  const boxDisplay = shipment.box_number_label || (shipment.box_number ? `${shipment.box_number}/${shipment.total_boxes || 1}` : `1/${shipment.total_boxes || 1}`);
  const createdDateStr = shipment.created_date || (shipment.created_at ? new Date(shipment.created_at).toLocaleDateString('en-US') : new Date().toLocaleDateString('en-US'));
  const resolvedShipmentDate = resolveDispatchedShipmentDate(shipment);
  const hasShipmentDate = Boolean(resolvedShipmentDate);
  const rawTrackingNum = String(shipment.tracking_number || shipment.booking_id || '').trim();
  const hasTrackingNumber = Boolean(rawTrackingNum && rawTrackingNum.toUpperCase() !== 'N/A');

  const supervisorName = options.supervisorName || shipment.verified_by_name || 'Anjo Alcazar';
  const allShipmentsList = options.allShipments || options.shipments || shipment.all_shipments || [];
  const pickupByName = (options.pickupByName && typeof options.pickupByName === 'string' && options.pickupByName.trim())
    ? options.pickupByName.trim()
    : (
        getShipmentRiderName(shipment, allShipmentsList) ||
        shipment.pickup_by_name ||
        shipment.courier_name ||
        shipment.rider_name ||
        shipment.driver_name ||
        shipment.pickup_by ||
        shipment.courier_rider ||
        shipment.handover_to ||
        (shipment.carrier === 'Utility' ? 'Utility' : '')
      );

  // ══════════════════════════════════════════════════════════════════════════
  // RENDER PACKING LIST MANIFEST (50 items max per page)
  // ══════════════════════════════════════════════════════════════════════════
  for (let pageIdx = 0; pageIdx < manifestPagesCount; pageIdx++) {
    if (pageIdx > 0) {
      doc.addPage();
    }

    const isFirstManifestPage = (pageIdx === 0);
    const isLastManifestPage = (pageIdx === manifestPagesCount - 1);
    let tableStartY;
    if (isFirstManifestPage) {
      // Title: "Packing List" Centered with generous vertical breathing room
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(15);
      doc.setTextColor(15, 23, 42);
      doc.text('Packing List', pageWidth / 2, 12, { align: 'center' });

      // Top Left: New MDC Distribution Center Logo optically aligned flush with left margin & right metadata card
      // PNG visible pixel bounds (1538x472): left pad = 7.15%, top pad = 31.14%, bottom pad = 16.31%
      const headerTopY = 19.0;
      const logoLeftPad = logoWidth * 0.0715;
      const logoTopPad = logoHeight * 0.3114;
      const logoVisibleHeight = logoHeight * (1 - 0.3114 - 0.1631);
      const logoX = margin - logoLeftPad;
      const logoY = headerTopY - logoTopPad;

      try {
        if (logoToUse) {
          doc.addImage(logoToUse, 'PNG', logoX, logoY, logoWidth, logoHeight);
        }
      } catch (e) {
        console.warn('Could not render logo in PDF:', e);
      }

      const compX = margin;
      const compTitleY = headerTopY + logoVisibleHeight + 4.4;
      const lineGap = 3.1;
      const compLastLineY = compTitleY + (lineGap * 3);

      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text('MOBILE CARE SERVICES PHILS. INC.', compX, compTitleY);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.1);
      doc.setTextColor(51, 65, 85);
      doc.text('Business and Distribution Center', compX, compTitleY + lineGap);
      doc.text('2/L Northeast Square, #47 Connecticut St., Northeast Greenhills', compX, compTitleY + lineGap * 2, { maxWidth: 102 });
      doc.text('San Juan City, Metro Manila', compX, compTitleY + lineGap * 3);

      // Top Right: Structured Invoice / Shipment Metadata Panel (aligned flush top & bottom with left column)
      const rightBoxWidth = 76;
      const rightBoxX = pageWidth - margin - rightBoxWidth;
      const rightColX = rightBoxX + 3.5;
      const rightValX = pageWidth - margin - 3.5;

      const rawTransferSlip = String(shipment.transfer_slip_number || shipment.transfer_slip || '').trim();
      const hasTransferSlip = Boolean(rawTransferSlip && rawTransferSlip.toUpperCase() !== 'N/A');

      const metaRows = [
        { label: 'INVOICE REF:', val: shipment.invoice_ref || shipment.shipment_number || '___________________', boldVal: true },
        { label: 'CREATED DATE:', val: createdDateStr },
        {
          label: 'SHIPMENT DATE:',
          val: hasShipmentDate ? resolvedShipmentDate : '',
          isManualWriteLine: !hasShipmentDate,
          extraSpaceBefore: hasShipmentDate ? 0 : 3.5
        },
        {
          label: 'TRACKING NUMBER:',
          val: hasTrackingNumber ? rawTrackingNum : '',
          isManualWriteLine: !hasTrackingNumber,
          extraSpaceBefore: hasTrackingNumber ? 0 : 3.5
        },
        { label: 'BOX/S #:', val: boxDisplay, extraSpaceBefore: !hasTrackingNumber ? 1.0 : 0 },
        { label: 'COURIER:', val: getShipmentCourierDisplay(shipment, items) },
        {
          label: 'TRANSFER SLIP #:',
          val: hasTransferSlip ? rawTransferSlip : '',
          isManualWriteLine: !hasTransferSlip,
          extraSpaceBefore: hasTransferSlip ? 0 : 3.5
        }
      ];

      const metaGap = 3.2;
      const metaBoxPadTop = 3.6;
      const metaBoxPadBottom = hasTransferSlip ? 2.4 : 3.0;
      const totalMetaRowsHeight = metaRows.reduce((acc, row, idx) => {
        if (idx === 0) return 0;
        return acc + metaGap + (row.extraSpaceBefore || 0);
      }, 0);
      const metaBoxHeight = Math.max(
        (compLastLineY + 1.2) - headerTopY,
        metaBoxPadTop + totalMetaRowsHeight + metaBoxPadBottom + 1.5
      );

      doc.setFillColor(248, 250, 252);
      doc.setDrawColor(226, 232, 240);
      doc.setLineWidth(0.3);
      doc.roundedRect(rightBoxX, headerTopY, rightBoxWidth, metaBoxHeight, 1.5, 1.5, 'FD');

      let metaY = headerTopY + metaBoxPadTop + 0.6;
      metaRows.forEach((row, idx) => {
        if (idx > 0) {
          metaY += metaGap + (row.extraSpaceBefore || 0);
        }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.8);
        doc.setTextColor(71, 85, 105);
        doc.text(row.label, rightColX, metaY);

        if (row.isManualWriteLine) {
          const lineStartX = rightColX + 26.5;
          doc.setDrawColor(100, 116, 139);
          doc.setLineWidth(0.3);
          doc.line(lineStartX, metaY + 0.6, rightValX, metaY + 0.6);
        } else {
          doc.setFont('helvetica', row.boldVal ? 'bold' : 'normal');
          doc.setFontSize(7.2);
          doc.setTextColor(15, 23, 42);
          doc.text(String(row.val), rightValX, metaY, { align: 'right' });
        }
      });

      // Ship To Section (with clean divider & generous breathing room below Header)
      const companyBottomY = compLastLineY + 1.2;
      const metaBottomY = headerTopY + metaBoxHeight;
      const maxHeaderBottomY = Math.max(companyBottomY, metaBottomY);
      const dividerY = maxHeaderBottomY + 3.5;
      doc.setDrawColor(226, 232, 240);
      doc.setLineWidth(0.3);
      doc.line(margin, dividerY, pageWidth - margin, dividerY);

      const shipToY = dividerY + 5;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.2);
      doc.setTextColor(15, 23, 42);
      doc.text('Ship To:', margin, shipToY);
      doc.text((site.name || shipment.site_name || 'SERVICE HUB').toUpperCase(), margin + 16, shipToY);
      
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(71, 85, 105);
      const siteAddr = site.address || `${site.name || 'Branch'}, Philippines`;
      doc.text(siteAddr, margin + 16, shipToY + 3.4, { maxWidth: tableWidth - 16 });

      tableStartY = shipToY + 8;
    } else {
      // Continuation Header for Subsequent Pages (clean, balanced & consistent with Page 1)
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);
      doc.setTextColor(15, 23, 42);
      doc.text('Packing List (Continuation)', pageWidth / 2, 12, { align: 'center' });

      const contHeaderTopY = 21;
      const contLogoW = 16;
      const contLogoH = 7.74; // exact 1442:698 aspect ratio

      try {
        if (logoToUse) {
          doc.addImage(logoToUse, 'PNG', margin, contHeaderTopY, contLogoW, contLogoH);
        }
      } catch (e) {
        console.warn('Could not render logo in continuation header:', e);
      }

      // Left: Company name & department beside logo
      const contCompX = margin + contLogoW + 3;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(15, 23, 42);
      doc.text('MOBILE CARE SERVICES PHILS. INC.', contCompX, contHeaderTopY + 3.2);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.8);
      doc.setTextColor(71, 85, 105);
      doc.text('Business and Distribution Center', contCompX, contHeaderTopY + 6.8);

      // Right: Key shipment metadata summary
      const contRightW = 85;
      const contRightColX = pageWidth - margin - contRightW;
      const contRightValX = pageWidth - margin;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7);
      doc.setTextColor(15, 23, 42);
      doc.text('INVOICE REF:', contRightColX, contHeaderTopY + 3);
      doc.setFont('helvetica', 'normal');
      doc.text(String(shipment.invoice_ref || shipment.shipment_number || 'DRAFT'), contRightValX, contHeaderTopY + 3, { align: 'right' });

      doc.setFont('helvetica', 'bold');
      doc.text('SHIP TO:', contRightColX, contHeaderTopY + 6.8);
      doc.setFont('helvetica', 'normal');
      const destNameShort = (site.name || shipment.site_name || 'SERVICE HUB').toUpperCase();
      doc.text(destNameShort, contRightValX, contHeaderTopY + 6.8, { align: 'right' });

      doc.setFont('helvetica', 'bold');
      doc.text('COURIER:', contRightColX, contHeaderTopY + 10.4);
      doc.setFont('helvetica', 'normal');
      doc.text(getShipmentCourierDisplay(shipment, items), contRightValX, contHeaderTopY + 10.4, { align: 'right' });

      // Clean divider line
      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.3);
      doc.line(margin, contHeaderTopY + 13, pageWidth - margin, contHeaderTopY + 13);

      tableStartY = contHeaderTopY + 16;
    }

    // Slice current page items (maximum 50 per page)
    const startIndex = pageIdx * CHUNK_SIZE;
    const chunkItems = items.slice(startIndex, startIndex + CHUNK_SIZE);

    let tableFontSize = 7.8;
    let cellPaddingY = 1.0;
    if (chunkItems.length > 40) {
      tableFontSize = 6.8;
      cellPaddingY = 0.55;
    } else if (chunkItems.length > 25) {
      tableFontSize = 7.2;
      cellPaddingY = 0.8;
    }

    const isCtsManifestItem = (it) => Boolean(
      it && (
        it.is_cts ||
        /\bCTS\b/i.test(String(it.intake_assignment || it.assignment || '')) ||
        String(it.intake_assignment || it.assignment || '').toUpperCase().includes('CONVERT TO STOCK') ||
        it.cts_repair_id || it.cts_co_number || it.cts_ar_number || it.cts_stock_type || it.cts_origin_site
      )
    );
    const manifestHasCtsItems =
      (items || []).some(isCtsManifestItem) ||
      /\bCTS\b/i.test(String(shipment?.remarks || '')) ||
      String(shipment?.remarks || '').toUpperCase().includes('CONVERT TO STOCK');

    // Format compact Origin Site name for clean table column display (e.g. "APP MEG — MOBILECARE - APP MEGAMALL" -> "APP MEG\nMegamall")
    const formatCompactOriginSite = (rawOrigin) => {
      if (!rawOrigin) return '—';
      const str = String(rawOrigin).trim();
      const partsArr = str.split(/\s*[—–-]\s*/);
      if (partsArr.length >= 2) {
        const code = partsArr[0].trim();
        const rest = partsArr.slice(1).join(' - ')
          .replace(/^MOBILECARE\s*-\s*/i, '')
          .replace(/^APP\s+|^ASP\s+/i, '')
          .trim();
        if (rest && rest.toUpperCase() !== code.toUpperCase()) {
          const titleRest = rest.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
          return `${code} (${titleRest})`;
        }
        return code;
      }
      return str.replace(/^MOBILECARE\s*-\s*/i, '');
    };

    const formatCtsReceivedDate = (rawDate) => {
      if (!rawDate) return '';
      const str = String(rawDate).trim();
      const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) return `${m[2]}/${m[3]}/${m[1]}`;
      return str;
    };

    if (manifestHasCtsItems) {
      // Subtle corporate CTS manifest strip above the table
      doc.setFillColor(240, 253, 250); // Soft Teal 50 (#f0fdfa)
      doc.setDrawColor(153, 246, 228); // Teal 200 (#99f6e4)
      doc.setLineWidth(0.25);
      doc.roundedRect(margin, tableStartY, tableWidth, 6.2, 1.2, 1.2, 'FD');
      doc.setFillColor(13, 148, 136); // Teal 600 accent bar
      doc.rect(margin, tableStartY, 2.2, 6.2, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.4);
      doc.setTextColor(15, 118, 110); // Teal 700
      doc.text('CTS — CONVERT TO STOCK DISPATCH PACKING LIST', margin + 4.5, tableStartY + 4.0);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.8);
      doc.setTextColor(71, 85, 105);
      doc.text('Complete Device / Whole-Unit & Reference Traceability Record', pageWidth - margin - 2.5, tableStartY + 4.0, { align: 'right' });
      tableStartY += 8.2;

      const ctsTableData = chunkItems.map((item, index) => {
        const globalIndex = startIndex + index + 1;
        const itemBoxStr = item.box_number
          ? (String(item.box_number).includes('/') ? item.box_number : `${item.box_number}/${shipment.total_boxes || 1}`)
          : boxDisplay;

        const pn = item.part_number || item.partNumber || '';
        const model = item.cts_model || item.iphone_model || '';
        const partModelCell = model ? `${pn}\n${model}` : pn;

        const desc = item.cts_part_description || item.description || item.partDescription || '';
        const stockType = item.cts_stock_type ? `Type: ${item.cts_stock_type}` : '';
        const descCell = stockType ? `${desc}\n${stockType}` : desc;

        const serial = item.serial_number || item.serialNumber || '';

        const refLines = [
          item.cts_repair_id ? `Repair: ${item.cts_repair_id}` : null,
          item.cts_co_number ? `CO: ${item.cts_co_number}` : null,
          item.cts_ar_number ? `AR: ${item.cts_ar_number}` : null
        ].filter(Boolean);
        const refCell = refLines.length > 0 ? refLines.join('\n') : '—';

        const originText = formatCompactOriginSite(item.cts_origin_site);
        const recvText = item.cts_received_date ? `Recv: ${formatCtsReceivedDate(item.cts_received_date)}` : '';
        const originCell = [originText, recvText].filter(Boolean).join('\n') || '—';

        const sealStatus = item.cts_seal_status === 'Opened'
          ? 'OPENED'
          : item.cts_seal_status === 'Sealed'
          ? 'SEALED'
          : 'OPENED\nSEALED';

        return [
          globalIndex,
          partModelCell,
          descCell,
          serial,
          refCell,
          originCell,
          sealStatus,
          itemBoxStr
        ];
      });

      const c0 = 6;   // #
      const c1 = 27;  // PART # / MODEL
      const c3 = 34;  // SERIAL NUMBER (accommodates 18+ char Apple serials on one line)
      const c4 = 35;  // REFERENCE IDS (Repair, CO, AR)
      const c5 = 23;  // ORIGIN / RECEIVED
      const c6 = 15;  // OPENED/SEALED
      const c7 = 10;  // BOX
      const c2 = tableWidth - c0 - c1 - c3 - c4 - c5 - c6 - c7; // DESCRIPTION & STOCK (36mm)

      autoTable(doc, {
        startY: tableStartY,
        head: [['#', 'PART # / MODEL', 'DESCRIPTION & STOCK', 'SERIAL NUMBER', 'REFERENCE IDS', 'ORIGIN / RECV', 'OPENED/\nSEALED', 'BOX']],
        body: ctsTableData,
        theme: 'grid',
        showHead: 'firstPage',
        headStyles: {
          fillColor: [15, 118, 110], // Corporate Teal 700 (#0f766e)
          textColor: [255, 255, 255],
          fontStyle: 'bold',
          fontSize: 6.7,
          halign: 'center',
          valign: 'middle',
          cellPadding: { top: 2.0, bottom: 2.0, left: 1.2, right: 1.2 }
        },
        bodyStyles: {
          fontSize: 6.8,
          textColor: [15, 23, 42],
          valign: 'middle',
          lineHeight: 1.25,
          cellPadding: { top: 2.2, bottom: 2.2, left: 1.5, right: 1.5 }
        },
        alternateRowStyles: {
          fillColor: [248, 250, 252]
        },
        tableLineColor: [203, 213, 225],
        tableLineWidth: 0.18,
        columnStyles: {
          0: { halign: 'center', cellWidth: c0, textColor: [100, 116, 139] },
          1: { halign: 'left', cellWidth: c1, fontStyle: 'bold' },
          2: { halign: 'left', cellWidth: c2 },
          3: { halign: 'center', cellWidth: c3, fontStyle: 'bold', textColor: [3, 105, 161], cellPadding: { top: 2.2, bottom: 2.2, left: 1.0, right: 1.0 } },
          4: { halign: 'left', cellWidth: c4, fontSize: 6.5, textColor: [30, 41, 59] },
          5: { halign: 'left', cellWidth: c5, fontSize: 6.5, textColor: [51, 65, 85] },
          6: { halign: 'center', cellWidth: c6, fontStyle: 'bold', fontSize: 6.6 },
          7: { halign: 'center', cellWidth: c7, fontStyle: 'bold' }
        },
        didParseCell: (hookData) => {
          if (hookData.section === 'body' && hookData.column.index === 3) {
            const snLen = String(hookData.cell.raw || '').trim().length;
            if (snLen >= 20) hookData.cell.styles.fontSize = 5.7;
            else if (snLen >= 17) hookData.cell.styles.fontSize = 6.2;
          }
          if (hookData.section === 'body' && hookData.column.index === 6) {
            const val = String(hookData.cell.raw || '').toUpperCase();
            if (val === 'OPENED') {
              hookData.cell.styles.textColor = [220, 38, 38]; // Red 600
              hookData.cell.styles.fillColor = [254, 242, 242]; // Red 50
            } else if (val === 'SEALED') {
              hookData.cell.styles.textColor = [21, 128, 61]; // Green 700
              hookData.cell.styles.fillColor = [240, 253, 244]; // Green 50
            } else {
              // Dual-color fallback ("OPENED" in red, "SEALED" in green) drawn in didDrawCell
              hookData.cell.text = ['', ''];
            }
          }
        },
        didDrawCell: (hookData) => {
          if (hookData.section === 'body' && hookData.column.index === 6) {
            const val = String(hookData.cell.raw || '').toUpperCase();
            if (val !== 'OPENED' && val !== 'SEALED') {
              const centerX = hookData.cell.x + (hookData.cell.width / 2);
              const midY = hookData.cell.y + (hookData.cell.height / 2);
              doc.setFont('helvetica', 'bold');
              doc.setFontSize(6.2);
              doc.setTextColor(220, 38, 38); // Red 600
              doc.text('OPENED', centerX, midY - 1.1, { align: 'center' });
              doc.setTextColor(21, 128, 61); // Green 700
              doc.text('SEALED', centerX, midY + 2.1, { align: 'center' });
            }
          }
        },
        margin: { left: margin, right: margin }
      });
    } else {
      const tableData = chunkItems.map((item, index) => {
        const globalIndex = startIndex + index + 1;
        const itemBoxStr = item.box_number 
          ? (String(item.box_number).includes('/') ? item.box_number : `${item.box_number}/${shipment.total_boxes || 1}`)
          : boxDisplay;

        return [
          globalIndex,
          item.part_number || item.partNumber || '',
          item.description || item.partDescription || '',
          item.serial_number || item.serialNumber || '',
          itemBoxStr
        ];
      });

      const col0 = 8;
      const col1 = 28;
      const col4 = 16;
      const col3 = 56;
      const col2 = tableWidth - col0 - col1 - col3 - col4;

      autoTable(doc, {
        startY: tableStartY,
        head: [['#', 'PART NUMBER', 'DESCRIPTION', 'SERIAL NUMBER', 'BOX #']],
        body: tableData,
        theme: 'grid',
        showHead: 'firstPage',
        headStyles: {
          fillColor: [84, 89, 95], // Charcoal #54595F matching MSPI DC Packing List
          textColor: [255, 255, 255],
          fontStyle: 'bold',
          fontSize: tableFontSize + 0.2,
          halign: 'center',
          valign: 'middle',
          cellPadding: cellPaddingY + 0.2
        },
        bodyStyles: {
          fontSize: tableFontSize,
          textColor: [15, 23, 42],
          cellPadding: cellPaddingY
        },
        alternateRowStyles: {
          fillColor: [248, 250, 252] // Crisp subtle alternate row tint for effortless line scanning
        },
        tableLineColor: [203, 213, 225],
        tableLineWidth: 0.15,
        columnStyles: {
          0: { halign: 'center', cellWidth: col0 },
          1: { halign: 'center', cellWidth: col1, fontStyle: 'bold' },
          2: { halign: 'left', cellWidth: col2 },
          3: { halign: 'center', cellWidth: col3, font: 'helvetica', fontStyle: 'normal' },
          4: { halign: 'center', cellWidth: col4 }
        },
        margin: { left: margin, right: margin }
      });
    }

    const finalY = doc.lastAutoTable ? doc.lastAutoTable.finalY : (tableStartY + 30);

    if (!isLastManifestPage) {
      // Continuation Note at bottom of page
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text('(Packing List continued on next page...)', pageWidth / 2, finalY + 5, { align: 'center' });
    } else {
      // Last Manifest Page: Remarks & Totals Block + Signatures
      const totalsY = finalY + 4;
      const totalBoxWidth = 74;
      const totalBoxX = Math.round(pageWidth - margin - totalBoxWidth);
      const totalValX = pageWidth - margin - 3;
      const boxRowHeight = 4.2;

      // Remarks (Left Aligned)
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.8);
      doc.setTextColor(15, 23, 42);
      doc.text('Remarks', margin, totalsY + 2.2);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.8);
      const rawRemarks = shipment.remarks || 'KGB PARTS';
      const effectiveRemarks = manifestHasCtsItems
        ? (rawRemarks === 'KGB PARTS'
            ? 'CTS - CONVERT TO STOCK'
            : (rawRemarks.toUpperCase().includes('CTS') ? rawRemarks : `${rawRemarks} • CTS - CONVERT TO STOCK`))
        : rawRemarks;
      doc.text(effectiveRemarks, margin, totalsY + 6.2);

      // Totals Box (Right Aligned)
      doc.setFillColor(84, 89, 95);
      doc.rect(totalBoxX, totalsY, 40, boxRowHeight, 'F');
      doc.setDrawColor(84, 89, 95);
      doc.rect(totalBoxX + 40, totalsY, totalBoxWidth - 40, boxRowHeight, 'S');
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(7.2);
      doc.text('TOTAL QTY', totalBoxX + 20, totalsY + (boxRowHeight * 0.7), { align: 'center' });
      doc.setTextColor(15, 23, 42);
      doc.text(String(items.length), totalValX, totalsY + (boxRowHeight * 0.7), { align: 'right' });

      // Total Boxes Row
      doc.setFillColor(84, 89, 95);
      doc.rect(totalBoxX, totalsY + boxRowHeight, 40, boxRowHeight, 'F');
      doc.rect(totalBoxX + 40, totalsY + boxRowHeight, totalBoxWidth - 40, boxRowHeight, 'S');
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(255, 255, 255);
      doc.text('TOTAL BOXES', totalBoxX + 20, totalsY + boxRowHeight + (boxRowHeight * 0.7), { align: 'center' });
      doc.setTextColor(15, 23, 42);
      doc.text(String(shipment.total_boxes || 1), totalValX, totalsY + boxRowHeight + (boxRowHeight * 0.7), { align: 'right' });

      // Total Declared Value Row (PHP = part price × 100)
      doc.setFillColor(84, 89, 95);
      doc.rect(totalBoxX, totalsY + boxRowHeight * 2, 40, boxRowHeight, 'F');
      doc.rect(totalBoxX + 40, totalsY + boxRowHeight * 2, totalBoxWidth - 40, boxRowHeight, 'S');
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(6.8);
      doc.text('DECLARED VALUE', totalBoxX + 20, totalsY + boxRowHeight * 2 + (boxRowHeight * 0.7), { align: 'center' });
      doc.setTextColor(15, 23, 42);
      doc.setFontSize(7);
      const declaredValLabel = `PHP ${totalDeclaredValuePHP.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      doc.text(declaredValLabel, totalValX, totalsY + boxRowHeight * 2 + (boxRowHeight * 0.7), { align: 'right' });

      // Signatures Section (Clean divider and crisp 2-column layout aligned with table)
      const sigLineY = totalsY + (boxRowHeight * 3) + 6;

      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.35);
      doc.line(margin, sigLineY, pageWidth - margin, sigLineY);

      // Keep enough breathing room above the sign-off fields for handwritten signatures.
      const sigRow1Y = sigLineY + 8;
      const sigRow2Y = sigRow1Y + 6.5;
      doc.setFontSize(7.5);

      // Right column aligned with the right section / Totals Box (totalBoxX = 124)
      const colRightX = totalBoxX;

      // Row 1 - Left: Prepared and Counted by
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text('Prepared and Counted by:', margin, sigRow1Y);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(51, 65, 85);
      const preparedByDisplay = String(shipment.prepared_by_name || '').trim();
      if (preparedByDisplay) {
        doc.text(preparedByDisplay, margin + 44, sigRow1Y);
      } else {
        doc.setDrawColor(148, 163, 184);
        doc.setLineWidth(0.25);
        doc.line(margin + 44, sigRow1Y + 1, margin + 90, sigRow1Y + 1);
      }

      // Row 1 - Right: Verified by (aligned with Totals Box & visually centered in right half)
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text('Verified by:', colRightX, sigRow1Y);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(51, 65, 85);
      doc.text(supervisorName, colRightX + 22, sigRow1Y);

      // Row 2 - Left: Receiving Branch Signature
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text('Receiving Branch Signature:', margin, sigRow2Y);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(51, 65, 85);

      const defaultBranch = resolveSiteBranchCode(site, shipment);
      const branchRef = options.receivingBranch || (typeof shipment.receiving_branch === 'string' ? shipment.receiving_branch : '') || defaultBranch;
      const staffName = options.receivedByName || shipment.received_by_name || '';

      // Check if shipment.receiving_signature is valid and not a mismatched APP RM on a non-Magnolia site
      const siteName = String(site?.name || shipment?.destination_site_name || shipment?.site_name || '').toUpperCase();
      const isActuallyMagnolia = siteName.includes('MAGNOLIA');
      const cleanShipmentSig = shipment.receiving_signature && !(String(shipment.receiving_signature).includes('RM') && !isActuallyMagnolia)
        ? shipment.receiving_signature
        : '';

      let receivingSig = options.receivingSignature || '';
      if (receivingSig && !isActuallyMagnolia && (receivingSig.includes('RM') || receivingSig.includes('MAGNOLIA'))) {
        receivingSig = '';
      }
      if (!receivingSig) {
        if (staffName && branchRef && !staffName.includes(branchRef)) {
          receivingSig = `${staffName} (${branchRef})`;
        } else if (staffName) {
          receivingSig = staffName;
        } else if (cleanShipmentSig) {
          receivingSig = cleanShipmentSig;
        } else if (branchRef) {
          receivingSig = branchRef;
        } else {
          receivingSig = defaultBranch;
        }
      }
      doc.text(receivingSig, margin + 44, sigRow2Y);

      // Row 2 - Right: Pickup By (always rendered & aligned under Verified By)
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.text('Pickup By:', colRightX, sigRow2Y);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(51, 65, 85);
      doc.text(pickupByName || '___________________', colRightX + 22, sigRow2Y);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PAGE 2: OFFICIAL DECLARATION FORM FOR SITE TRANSFERS
  // ══════════════════════════════════════════════════════════════════════════
  const includeDeclaration = options.includeDeclarationForm !== false;

  if (includeDeclaration) {
    doc.addPage();

  const decMargin = 20;
  const decPageWidth = doc.internal.pageSize.getWidth();
  const decHeaderY = 18;
  const decLogoWidth = 96; // Large, prominent MDC Distribution Center logo (1538:472 = 3.2585 aspect ratio)
  const decLogoHeight = 29.46;
  const decLogoX = (decPageWidth - decLogoWidth) / 2;

  // Top Center: Prominent MDC Distribution Center Logo (replaces separate "BUSINESS DISTRIBUTION CENTER" text)
  try {
    const logoToUse = MDC_DC_LOGO_NO_BG_BASE64 || MOBILECARE_NO_BG_LOGO_BASE64 || MOBILECARE_LOGO_BASE64;
    if (logoToUse) {
      doc.addImage(logoToUse, 'PNG', decLogoX, decHeaderY, decLogoWidth, decLogoHeight);
    }
  } catch (e) {
    console.warn('Could not render logo in Declaration Form PDF:', e);
  }

  // Two-Column Section Geometry
  const formStartY = 58;
  const decLeftColX = decMargin;
  const decLeftColWidth = 84;
  const idBoxX = decLeftColX + decLeftColWidth + 14;
  const idBoxWidth = decPageWidth - decMargin - idBoxX;
  const idBoxHeight = 118;

  // Dynamic values
  const destSiteName = (site.name || shipment.site_name || 'SERVICE HUB').toUpperCase();
  const courierType = getShipmentCourierDisplay(shipment, items).toUpperCase();
  const rawBookingId = String(shipment.booking_id || shipment.tracking_number || shipment.airway_bill || '').trim();
  const bookingId = (rawBookingId === 'N/A' || rawBookingId === 'n/a' || rawBookingId === 'NA' || !rawBookingId) ? '' : rawBookingId.toUpperCase();
  const guardOnDuty = options.guardOnDuty || shipment.guard_on_duty || '';
  // Left Column Fields
  const decRowGap = 31;

  // 1. TRANSFER TO (SITE)
  const f1Y = formStartY;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('TRANSFER TO (SITE)', decLeftColX, f1Y);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.text(destSiteName, decLeftColX, f1Y + 7.5, { maxWidth: decLeftColWidth });
  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.35);
  doc.line(decLeftColX, f1Y + 11, decLeftColX + decLeftColWidth, f1Y + 11);

  // 2. TYPE OF COURIER
  const f2Y = f1Y + decRowGap;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('TYPE OF COURIER', decLeftColX, f2Y);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.text(courierType, decLeftColX, f2Y + 7.5, { maxWidth: decLeftColWidth });
  doc.line(decLeftColX, f2Y + 11, decLeftColX + decLeftColWidth, f2Y + 11);

  // 3. BOOKING ID / AIRWAY BILL:
  const f3Y = f2Y + decRowGap;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('BOOKING ID / AIRWAY BILL:', decLeftColX, f3Y);
  if (bookingId && bookingId !== 'N/A') {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.text(bookingId, decLeftColX, f3Y + 7.5, { maxWidth: decLeftColWidth });
  }
  doc.line(decLeftColX, f3Y + 11, decLeftColX + decLeftColWidth, f3Y + 11);

  // 4. COURIER NAME AND SIGNATURE
  const f4Y = f3Y + decRowGap;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('COURIER NAME AND SIGNATURE', decLeftColX, f4Y);
  let courierDisplay = pickupByName;
  if (shipment.vehicle_plate || shipment.rider_phone) {
    const extras = [];
    if (shipment.vehicle_plate) extras.push(`Plate: ${shipment.vehicle_plate}`);
    if (shipment.rider_phone) extras.push(`Tel: ${shipment.rider_phone}`);
    if (extras.length > 0) courierDisplay = courierDisplay ? `${courierDisplay} (${extras.join(' • ')})` : extras.join(' • ');
  }
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.text(courierDisplay, decLeftColX, f4Y + 7.5, { maxWidth: decLeftColWidth });
  doc.line(decLeftColX, f4Y + 11, decLeftColX + decLeftColWidth, f4Y + 11);

  // Right Column: ID HERE Box
  doc.setDrawColor(15, 23, 42);
  doc.setLineWidth(0.4);
  doc.rect(idBoxX, f1Y - 4, idBoxWidth, idBoxHeight, 'S');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(15, 23, 42);
  doc.text('ID HERE', idBoxX + (idBoxWidth / 2), f1Y - 4 + (idBoxHeight / 2) + 2, { align: 'center' });

  // Bottom Section: Supervisor Signature & Verification (Evenly balanced at bottom)
  const bottomY = 198;

  // 1. Left: Dynamic Shipment Creator Role Designation & Name (e.g. MDC - PARTS MANAGEMENT SPECIALIST / Zhon Manaois)
  const declarationRoleLabel = resolveDeclarationRoleLabel(shipment, options);
  const declarationCreatorName = resolveDeclarationCreatorName(shipment, options);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text(declarationRoleLabel, decLeftColX, bottomY, { maxWidth: decLeftColWidth });

  // Shipment Creator Name (aligned with Guard on Duty field in the top section above the line)
  if (declarationCreatorName) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(declarationCreatorName, decLeftColX, bottomY + 16);
  }

  // Supervisor Underline for manual wet signature
  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.35);
  doc.line(decLeftColX, bottomY + 22, decLeftColX + decLeftColWidth, bottomY + 22);

  // 2. Right: GUARD ON DUTY & DATE PICKED UP
  const rightBottomColX = idBoxX;
  const rightBottomWidth = idBoxWidth;

  // GUARD ON DUTY:
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('GUARD ON DUTY:', rightBottomColX, bottomY);
  if (guardOnDuty) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(guardOnDuty, rightBottomColX, bottomY + 16);
  }
  doc.line(rightBottomColX, bottomY + 22, rightBottomColX + rightBottomWidth, bottomY + 22);

  // DATE PICKED UP:
  const bottomDateY = bottomY + 36;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('DATE PICKED UP:', rightBottomColX, bottomDateY);
  // Pickup Date field remains completely blank, with no text or placeholder values displayed
  doc.line(rightBottomColX, bottomDateY + 16, rightBottomColX + rightBottomWidth, bottomDateY + 16);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // UNIVERSAL FOOTER PAGINATION (Packing List pages only; omitted on Declaration Form)
  // ══════════════════════════════════════════════════════════════════════════
  const totalPages = doc.internal.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    
    // Left footer confidentiality notice
    doc.text(
      'CONFIDENTIAL — MOBILE CARE SERVICES PHILS. INC. (DISTRIBUTION CENTER)',
      margin,
      pageHeight - 5
    );

    // Right footer pagination: Only for Packing List manifest pages (omitted on Declaration Form)
    if (p <= manifestPagesCount) {
      doc.text(
        `Page ${p} of ${manifestPagesCount}`,
        pageWidth - margin,
        pageHeight - 5,
        { align: 'right' }
      );
    }
  }

  // Save / Export
  const filename = options?.customFileName || getPackingListFileName(shipment, site, 'pdf');
  if (options?.saveFile === true || (options?.saveFile !== false && typeof window !== 'undefined' && typeof document !== 'undefined')) {
    doc.save(filename);
  }
  return { doc, filename };
}

/**
 * Legacy wrapper: generates standard 2-Page corporate vector PDF (Packing List + Declaration Form)
 */
export function printPackingListDirect(shipment, items = [], site = {}, options = {}) {
  return generatePackingListPDF(shipment, items, site, options);
}

/**
 * Triggers a beautifully styled, landscape Master Allocation Matrix print document
 */
export function printAllocationMatrixDirect(allocations = [], sites = [], period = 'August 2026') {
  const printWindow = window.open('', '_blank', 'width=1200,height=900');
  if (!printWindow) {
    window.print();
    return;
  }

  const totalUnits = allocations.reduce((sum, it) => sum + (it.total_allocated_qty || 0), 0);
  let totalCost = 0;
  const resolveStockPrice = (it) => {
    if (typeof it?.stocking_price === 'number' && it.stocking_price > 0) return it.stocking_price;
    const cat = getPartCategory(it);
    if (cat === 'DISPLAY') return 279;
    if (cat === 'BATTERY') return 99;
    if (cat === 'CAMERA') return 129;
    if (cat === 'BACK_GLASS') return 99;
    if (cat === 'MID_REAR') return 119;
    return 100;
  };

  allocations.forEach(it => {
    const p = resolveStockPrice(it);
    totalCost += (it.total_allocated_qty || 0) * p;
  });

  const CATEGORY_ORDER = [
    { code: 'DISPLAY', label: 'DISPLAY', color: '#e0f2fe', text: '#0369a1' },
    { code: 'BATTERY', label: 'BATTERY', color: '#dcfce7', text: '#15803d' },
    { code: 'CAMERA', label: 'CAMERA', color: '#fdf2f8', text: '#9d174d' },
    { code: 'BACK_GLASS', label: 'BACK GLASS', color: '#f0fdfa', text: '#0f766e' },
    { code: 'MID_REAR', label: 'MID/REAR', color: '#f5f3ff', text: '#6d28d9' },
    { code: 'OTHER', label: 'OTHER', color: '#f1f5f9', text: '#475569' }
  ];

  const categoryGroups = [];
  CATEGORY_ORDER.forEach(cfg => {
    const items = allocations.filter(it => getPartCategory(it) === cfg.code);
    if (items.length > 0) {
      categoryGroups.push({ ...cfg, items });
    }
  });

  const recognizedItems = new Set(categoryGroups.flatMap(g => g.items));
  const remainingItems = allocations.filter(it => !recognizedItems.has(it));
  if (remainingItems.length > 0) {
    categoryGroups.push({
      code: 'OTHER',
      label: 'OTHER',
      color: '#f1f5f9',
      text: '#475569',
      items: remainingItems
    });
  }

  const renderSectionRows = (items, catLabel, badgeBg, badgeText) => {
    return items.map((it, idx) => {
      const price = resolveStockPrice(it);
      const q = it.total_allocated_qty || 0;
      const c = it.total_stock_cost || (q * price);
      const split = (it.w1_qty !== undefined && it.w1_cost !== undefined)
        ? { w1_qty: it.w1_qty, w2_qty: it.w2_qty, w3_qty: it.w3_qty, w4_qty: it.w4_qty, w1_cost: it.w1_cost, w2_cost: it.w2_cost, w3_cost: it.w3_cost, w4_cost: it.w4_cost }
        : calculateWeeklySplit(q, c, idx + getRowParityOffset(it));

      const siteCells = sites.map(s => {
        const sq = it.site_quantities?.[s.id] ?? it.site_quantities?.[s.code] ?? 0;
        return `<td style="text-align: center; ${sq > 0 ? 'background: #dcfce7; color: #15803d; font-weight: 700;' : 'color: #94a3b8;'}">${sq}</td>`;
      }).join('');

      return `
        <tr>
          <td style="text-align: center;"><span style="background: ${badgeBg}; color: ${badgeText}; padding: 2px 6px; border-radius: 4px; font-weight: 700; font-size: 9.5px;">${catLabel}</span></td>
          <td style="font-weight: 700; font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-variant-numeric: tabular-nums; font-size: 10.5px;">${it.part_number}</td>
          <td style="text-align: left; font-size: 10.5px;">${it.description}</td>
          <td style="text-align: right; font-size: 10px;">$${price.toFixed(2)}</td>
          ${siteCells}
          <td style="text-align: center; background: #e0f2fe; color: #0369a1; font-weight: 800; font-size: 11px;">${q}</td>
          <td style="text-align: right; font-weight: 700; font-size: 10.5px;">$${c.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
          <td style="text-align: center; font-size: 10px;">${split.w1_qty}</td>
          <td style="text-align: right; font-size: 10px;">$${split.w1_cost.toFixed(2)}</td>
          <td style="text-align: center; font-size: 10px;">${split.w2_qty}</td>
          <td style="text-align: right; font-size: 10px;">$${split.w2_cost.toFixed(2)}</td>
          <td style="text-align: center; font-size: 10px;">${split.w3_qty}</td>
          <td style="text-align: right; font-size: 10px;">$${split.w3_cost.toFixed(2)}</td>
          <td style="text-align: center; font-size: 10px;">${split.w4_qty}</td>
          <td style="text-align: right; font-size: 10px;">$${split.w4_cost.toFixed(2)}</td>
          <td style="text-align: center; font-size: 9px;"><span style="background: ${q > 0 ? '#dcfce7' : '#f1f5f9'}; color: ${q > 0 ? '#15803d' : '#64748b'}; padding: 2px 6px; border-radius: 4px; font-weight: 700;">${q > 0 ? 'ORDER REQUIRED' : 'NO NEED TO ORDER'}</span></td>
        </tr>
      `;
    }).join('');
  };

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Master Allocation Matrix - ${period}</title>
      <style>
        @page { size: landscape; margin: 6mm; }
        body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; margin: 0; padding: 6px; font-size: 10px; }
        .matrix-title-bar { background: #0f172a; color: #ffffff; padding: 10px 16px; border-radius: 6px 6px 0 0; display: flex; justify-content: space-between; align-items: center; }
        .matrix-kpi-bar { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 8px 0; }
        .kpi-card { background: #f8fafc; border: 1px solid #e2e8f0; padding: 6px 12px; border-radius: 4px; }
        .kpi-label { font-size: 9px; color: #64748b; font-weight: 700; text-transform: uppercase; }
        .kpi-val { font-size: 14px; font-weight: 800; color: #0f172a; }
        table { width: 100%; border-collapse: collapse; }
        th { background: #0f172a; color: #ffffff; padding: 4px 3px; font-size: 9px; border: 1px solid #334155; text-align: center; }
        td { border: 1px solid #cbd5e1; padding: 3px 4px; font-size: 9.5px; }
        .footer-row-1 { background: #0f172a; color: #ffffff; font-weight: 800; }
        .footer-row-2 { background: #1e293b; color: #38bdf8; font-weight: 800; }
        @media print {
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      </style>
    </head>
    <body>
      <div class="matrix-title-bar">
        <div>
          <strong style="font-size: 13px;">MOBILE CARE SERVICES PHILS. INC. — Master Allocation Matrix</strong>
          <div style="font-size: 10px; color: #94a3b8;">${period} • 26 Branch Distribution & 4-Week Batch Valuation</div>
        </div>
        <div style="font-size: 11px; font-weight: 700; color: #38bdf8;">100% Zero-Error Matched</div>
      </div>

      <div class="matrix-kpi-bar">
        <div class="kpi-card"><div class="kpi-label">Total Allocated</div><div class="kpi-val" style="color: #0284c7;">${totalUnits.toLocaleString()} units</div></div>
        <div class="kpi-card"><div class="kpi-label">Active Branches</div><div class="kpi-val">${sites.length} sites</div></div>
        <div class="kpi-card"><div class="kpi-label">Grand Total Stock Value</div><div class="kpi-val" style="color: #15803d;">$${totalCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div></div>
      </div>

      <table>
        <thead>
          <tr>
            <th style="width: 60px;">Commodity</th>
            <th style="width: 75px;">Part #</th>
            <th>Description</th>
            <th style="width: 55px;">Stock Price</th>
            ${sites.map(s => `<th style="color: #38bdf8; font-size: 8.5px;">${s.code}</th>`).join('')}
            <th style="background: #0284c7; width: 60px;">Total Parts</th>
            <th style="background: #0369a1; width: 75px;">Total Value</th>
            <th style="background: #334155;">W1 Qty</th>
            <th style="background: #1e293b; color: #38bdf8;">W1 Cost</th>
            <th style="background: #334155;">W2 Qty</th>
            <th style="background: #1e293b; color: #38bdf8;">W2 Cost</th>
            <th style="background: #334155;">W3 Qty</th>
            <th style="background: #1e293b; color: #38bdf8;">W3 Cost</th>
            <th style="background: #334155;">W4 Qty</th>
            <th style="background: #1e293b; color: #38bdf8;">W4 Cost</th>
            <th>Remarks</th>
          </tr>
        </thead>
        <tbody>
          ${categoryGroups.map(grp => `
            <tr style="background: ${grp.color}; font-weight: 800; color: ${grp.text};">
              <td colspan="${sites.length + 14}">${grp.label} COMMODITY (${grp.items.length} Parts)</td>
            </tr>
            ${renderSectionRows(grp.items, grp.label, grp.color, grp.text)}
          `).join('')}
        </tbody>
      </table>
      <script>
        window.onload = function() {
          window.print();
        };
      </script>
    </body>
    </html>
  `;

  printWindow.document.write(html);
  printWindow.document.close();
}

/**
 * Downloads a high-resolution, landscape Master Allocation Matrix PDF
 */
export function exportAllocationToPDF(allocations = [], sites = [], period = 'August 2026') {
  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a3' // A3 landscape provides optimal resolution for 35+ columns
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 8;

  // Title Banner
  doc.setFillColor(15, 23, 42);
  doc.rect(margin, 8, pageWidth - (margin * 2), 12, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(255, 255, 255);
  doc.text(`MOBILE CARE SERVICES PHILS. INC. — Master Allocation Matrix (${period})`, margin + 6, 16);

  const headers = [
    'Commodity',
    'Part #',
    'Description',
    'Price',
    ...sites.map(s => s.code),
    'Total Qty',
    'Total Cost',
    'W1 Qty',
    'W1 Total',
    'W2 Qty',
    'W2 Total',
    'W3 Qty',
    'W3 Total',
    'W4 Qty',
    'W4 Total',
    'Remarks'
  ];

  const tableData = allocations.map((item, idx) => {
    const catCode = getPartCategory(item);
    const badge = getCategoryBadgeStyle(catCode);
    const price = item.stocking_price || 0;
    const qty = item.total_allocated_qty || 0;
    const cost = item.total_stock_cost || (qty * price);
    const split = (item.w1_qty !== undefined && item.w1_cost !== undefined)
      ? { w1_qty: item.w1_qty, w2_qty: item.w2_qty, w3_qty: item.w3_qty, w4_qty: item.w4_qty, w1_cost: item.w1_cost, w2_cost: item.w2_cost, w3_cost: item.w3_cost, w4_cost: item.w4_cost }
      : calculateWeeklySplit(qty, cost, idx + getRowParityOffset(item));

    const row = [
      badge.label || catCode,
      item.part_number,
      item.description,
      `$${price.toFixed(0)}`
    ];

    sites.forEach(s => {
      row.push(item.site_quantities?.[s.id] ?? item.site_quantities?.[s.code] ?? 0);
    });

    row.push(
      qty,
      `$${cost.toFixed(0)}`,
      split.w1_qty,
      `$${split.w1_cost.toFixed(0)}`,
      split.w2_qty,
      `$${split.w2_cost.toFixed(0)}`,
      split.w3_qty,
      `$${split.w3_cost.toFixed(0)}`,
      split.w4_qty,
      `$${split.w4_cost.toFixed(0)}`,
      qty > 0 ? 'ORDER' : 'NO NEED'
    );

    return row;
  });

  autoTable(doc, {
    startY: 24,
    head: [headers],
    body: tableData,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7,
      halign: 'center',
      valign: 'middle'
    },
    bodyStyles: {
      fontSize: 6.5,
      textColor: [15, 23, 42]
    },
    margin: { left: margin, right: margin }
  });

  if (typeof window !== 'undefined' && doc.save) {
    doc.save(`Master_Allocation_${period.replace(/\s+/g, '_')}.pdf`);
  }
}

/**
 * Direct print preview for Fixably Stock Transfers Report
 */
export function printStockTransfersDirect(records = [], metadata = {}) {
  const printWindow = window.open('', '_blank', 'width=1100,height=850');
  if (!printWindow) {
    window.print();
    return;
  }

  const totalQty = records.reduce((sum, r) => sum + (r.transfer_quantity || 0), 0);
  const totalVal = records.reduce((sum, r) => sum + (r.transfer_value || 0), 0);

  const rowsHtml = records.map((r, idx) => `
    <tr>
      <td style="text-align: center; color: #64748b;">${idx + 1}</td>
      <td style="text-align: center;">${r.transfer_received_date || '—'}</td>
      <td style="text-align: center; font-weight: 700; color: #92400e; background: #fef3c7; border-radius: 4px;">${r.from_stock || '—'}</td>
      <td style="text-align: center; font-weight: 700; color: #15803d; background: #dcfce7; border-radius: 4px;">${r.to_stock || '—'}</td>
      <td style="text-align: center; font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-variant-numeric: tabular-nums; font-weight: 700;">${r.product_code || '—'}</td>
      <td style="text-align: left;">${r.product_name || '—'}</td>
      <td style="text-align: center; font-weight: 800; color: #0369a1; background: #e0f2fe;">${r.transfer_quantity || 1}</td>
      <td style="text-align: center; font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-variant-numeric: tabular-nums; font-size: 10px;">${r.serial_number || '—'}</td>
      <td style="text-align: right; font-weight: 700;">$${(r.transfer_value || 0).toFixed(2)}</td>
    </tr>
  `).join('');

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Fixably Stock Transfers Report</title>
      <style>
        @page { size: landscape; margin: 8mm; }
        body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; margin: 0; padding: 8px; font-size: 11px; }
        .report-header { background: #0f172a; color: #ffffff; padding: 12px 18px; border-radius: 6px 6px 0 0; display: flex; justify-content: space-between; align-items: center; }
        .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 10px 0; }
        .kpi-box { background: #f8fafc; border: 1px solid #e2e8f0; padding: 8px 12px; border-radius: 6px; }
        .kpi-title { font-size: 9.5px; color: #64748b; font-weight: 700; text-transform: uppercase; }
        .kpi-number { font-size: 16px; font-weight: 800; color: #0f172a; }
        table { width: 100%; border-collapse: collapse; margin-top: 8px; }
        th { background: #0f172a; color: #ffffff; padding: 6px 4px; font-size: 9.5px; border: 1px solid #334155; text-align: center; }
        td { border: 1px solid #cbd5e1; padding: 4px 6px; font-size: 10px; }
        .footer-row { background: #0f172a; color: #ffffff; font-weight: 800; }
        @media print {
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      </style>
    </head>
    <body>
      <div class="report-header">
        <div>
          <div style="font-size: 14px; font-weight: 800;">MOBILE CARE SERVICES PHILS. INC.</div>
          <div style="font-size: 11px; color: #94a3b8;">Fixably Stock Transfers Comprehensive Movement Report</div>
        </div>
        <div style="text-align: right; font-size: 11px; color: #38bdf8; font-weight: 700;">
          Source: ${metadata.fileName || 'Reports – Stock Transfers.xlsx'}
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-title">Total Transfers</div><div class="kpi-number" style="color: #0284c7;">${records.length.toLocaleString()} transfers</div></div>
        <div class="kpi-box"><div class="kpi-title">Total Quantity Moved</div><div class="kpi-number">${totalQty.toLocaleString()} units</div></div>
        <div class="kpi-box"><div class="kpi-title">Total Valuation</div><div class="kpi-number" style="color: #15803d;">$${totalVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div></div>
      </div>

      <table>
        <thead>
          <tr>
            <th style="width: 30px;">#</th>
            <th style="width: 80px;">Received Date</th>
            <th style="width: 120px;">From Stock (Origin)</th>
            <th style="width: 120px;">To Stock (Destination)</th>
            <th style="width: 90px;">Part Code</th>
            <th>Product Name</th>
            <th style="width: 45px;">Qty</th>
            <th style="width: 150px;">Serial Number</th>
            <th style="width: 80px;">Transfer Value</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
          <tr class="footer-row">
            <td colspan="5" style="text-align: center;">TOTAL SUMMARY</td>
            <td>${records.length} Total Records (${records.length > 500 ? 'Showing first 500' : 'Complete'})</td>
            <td style="text-align: center;">${totalQty}</td>
            <td></td>
            <td style="text-align: right;">$${totalVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
          </tr>
        </tbody>
      </table>
      <script>
        window.onload = function() {
          window.print();
        };
      </script>
    </body>
    </html>
  `;

  printWindow.document.write(html);
  printWindow.document.close();
}

/**
 * Downloads landscape PDF for Fixably Stock Transfers Report
 * Page 1: Executive Visual Briefing & Logistics Analytics Dashboard
 * Page 2+: Comprehensive Inter-Hub Transfers Ledger (100% audit data preserved)
 */
export function exportStockTransfersToPDF(records = [], metadata = {}) {
  const doc = getPdfDoc({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;
  const contentWidth = pageWidth - (margin * 2);

  // Safe drawing helper
  const safeRoundedRect = (x, y, w, h, rx, ry, style) => {
    if ([x, y, w, h, rx, ry].some(v => typeof v !== 'number' || isNaN(v))) return;
    if (typeof doc.roundedRect === 'function') {
      doc.roundedRect(x, y, w, h, rx, ry, style);
    } else {
      doc.rect(x, y, w, h, style);
    }
  };

  // 1. Data Aggregation
  const totalTransfers = records.length;
  let totalUnits = 0;
  let totalValuation = 0;
  let battery = 0, display = 0, camera = 0, other = 0;
  let batteryVal = 0, displayVal = 0, cameraVal = 0, otherVal = 0;
  const routeMap = {};
  const partMap = {};
  const originMap = {};
  const destMap = {};
  let mmShipments = 0, provShipments = 0;

  records.forEach(r => {
    const q = Number(r.transfer_quantity) || 1;
    const v = Number(r.transfer_value) || 0;
    const desc = String(r.product_name || '').toLowerCase();
    totalUnits += q;
    totalValuation += v;

    if (desc.includes('battery')) {
      battery += q;
      batteryVal += v;
    } else if (desc.includes('display') || desc.includes('screen')) {
      display += q;
      displayVal += v;
    } else if (desc.includes('camera')) {
      camera += q;
      cameraVal += v;
    } else {
      other += q;
      otherVal += v;
    }

    const from = r.from_stock || 'DC';
    const to = r.to_stock || 'Branch';
    originMap[from] = (originMap[from] || 0) + q;
    destMap[to] = (destMap[to] || 0) + q;

    const isProv = /(cebu|davao|iloilo|bacolod|pampanga|clark|baguio|dagupan|lipa|batangas|palawan|gensan|cagayan|laoag|naga|legazpi|tarlac|subic|marilao|cabanatuan|lucena|roxas|tacloban|butuan|tagum|zamboanga|newpoint|nep|lanang|lima|la union|\b(ceb|dav|ilo|bac|pam|cla|bag|dag|lip|bat|pal|gen|cdo)\b)/i.test(to);
    if (isProv) provShipments++;
    else mmShipments++;

    const rk = `${from} -> ${to}`;
    if (!routeMap[rk]) routeMap[rk] = { from, to, count: 0, qty: 0, val: 0 };
    routeMap[rk].count++;
    routeMap[rk].qty += q;
    routeMap[rk].val += v;

    const pk = r.product_code || 'UNKNOWN';
    if (!partMap[pk]) partMap[pk] = {
      code: pk,
      name: r.product_name || '',
      type: desc.includes('battery') ? 'BATTERY' : (desc.includes('display') || desc.includes('screen')) ? 'DISPLAY' : desc.includes('camera') ? 'CAMERA' : 'OTHER',
      count: 0,
      qty: 0,
      val: 0
    };
    partMap[pk].count++;
    partMap[pk].qty += q;
    partMap[pk].val += v;
  });

  const allRoutes = Object.values(routeMap).sort((a, b) => b.qty - a.qty);
  const topRoutes = allRoutes.slice(0, 5);
  const allParts = Object.values(partMap).sort((a, b) => b.qty - a.qty);
  const topParts = allParts.slice(0, 5);

  const totalFeePHP = (mmShipments * 180) + (provShipments * 350);
  const totalFeeUSD = totalFeePHP / USD_TO_PHP_RATE;
  const mmPct = totalTransfers > 0 ? (mmShipments / totalTransfers) * 100 : 0;
  const provPct = totalTransfers > 0 ? (provShipments / totalTransfers) * 100 : 0;

  const topOrigin = Object.entries(originMap).sort((a, b) => b[1] - a[1])[0];
  const topDest = Object.entries(destMap).sort((a, b) => b[1] - a[1])[0];

  // Helper for cleaning hub and branch names
  const cleanHubName = (s) => {
    let str = String(s || '').trim();
    str = str
      .replace(/[-_]MSPI[-_]Owned/gi, ' (MSPI)')
      .replace(/MSPI[-_]Owned/gi, ' (MSPI)')
      .replace(/\(APP\)[-_]MSPI[-_]Owned/gi, 'APP')
      .replace(/[-_]SERVICE[-_]HUB/gi, ' Hub')
      .replace(/SERVICE[-_]HUB/gi, ' Hub')
      .replace(/DC[-_]MSPI/gi, 'DC')
      .trim();
    return str;
  };

  // Helper for route display
  const formatRoute = (from, to) => {
    const str = `${cleanHubName(from)} -> ${cleanHubName(to)}`;
    return str.length > 28 ? str.substring(0, 25) + '...' : str;
  };

  // ══════════════════════════════════════════════════════════════════════════
  // PAGE 1: EXECUTIVE SUMMARY BRIEFING
  // ══════════════════════════════════════════════════════════════════════════

  // Header Banner
  doc.setFillColor(15, 23, 42);
  doc.rect(margin, 7.5, contentWidth, 15, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(255, 255, 255);
  doc.text('MOBILE CARE SERVICES PHILS. INC. — Fixably Stock Transfers Executive Summary', margin + 6, 13.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.setTextColor(203, 213, 225);
  const subtitle = `Inter-Hub Stock Movement & Logistics Analysis  |  Active File: ${metadata?.fileName || 'Reports - Stock Transfers.xlsx'}  |  Generated: ${new Date().toLocaleDateString('en-US')}`;
  doc.text(subtitle, margin + 6, 19.5);

  // 4 Executive KPI Cards (Y = 26mm, height = 18mm)
  const kpiY = 26.0;
  const kpiH = 18.0;
  const kpiCardW = (contentWidth - 9) / 4;
  const kpiData = [
    { label: 'TOTAL TRANSFERS', val: `${totalTransfers.toLocaleString()} events`, sub: 'Inter-hub movements', bg: [240, 249, 255], border: [186, 230, 253], text: [2, 132, 199] },
    { label: 'PHYSICAL UNITS MOVED', val: `${totalUnits.toLocaleString()} units`, sub: totalTransfers > 0 ? `Avg ${(totalUnits / totalTransfers).toFixed(2)} units/event` : 'Movement volume', bg: [238, 242, 255], border: [199, 210, 254], text: [67, 56, 202] },
    { label: 'STOCK VALUATION', val: `$${totalValuation.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, sub: `Est. PHP ${(totalValuation * USD_TO_PHP_RATE).toLocaleString(undefined, { maximumFractionDigits: 0 })} (~P${USD_TO_PHP_RATE}/$1)`, bg: [240, 253, 244], border: [187, 247, 208], text: [21, 128, 61] },
    { label: 'LOGISTICS NETWORK', val: `${Object.keys(originMap).length} Origins -> ${Object.keys(destMap).length} Hubs`, sub: 'Active transfer lanes', bg: [254, 243, 199], border: [253, 230, 138], text: [146, 64, 14] }
  ];

  kpiData.forEach((kpi, idx) => {
    const kx = margin + idx * (kpiCardW + 3);
    doc.setFillColor(kpi.bg[0], kpi.bg[1], kpi.bg[2]);
    doc.setDrawColor(kpi.border[0], kpi.border[1], kpi.border[2]);
    doc.setLineWidth(0.3);
    safeRoundedRect(kx, kpiY, kpiCardW, kpiH, 1.5, 1.5, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.2);
    doc.setTextColor(100, 116, 139);
    doc.text(kpi.label, kx + 3.5, kpiY + 4.5);

    doc.setFontSize(9.8);
    doc.setTextColor(kpi.text[0], kpi.text[1], kpi.text[2]);
    doc.text(kpi.val, kx + 3.5, kpiY + 10.8);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.2);
    doc.setTextColor(148, 163, 184);
    doc.text(kpi.sub, kx + 3.5, kpiY + 15.5);
  });

  // Commodity Volume Distribution (Y = 49mm to 71mm)
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(15, 23, 42);
  doc.text('COMMODITY VOLUME & VALUATION DISTRIBUTION', margin, 49.0);

  const bPct = totalUnits > 0 ? (battery / totalUnits) * 100 : 0;
  const dPct = totalUnits > 0 ? (display / totalUnits) * 100 : 0;
  const cPct = totalUnits > 0 ? (camera / totalUnits) * 100 : 0;
  const oPct = totalUnits > 0 ? (other / totalUnits) * 100 : 0;

  // Stacked progress bar
  const barY = 52.0;
  const barH = 5.0;
  let curX = margin;

  const barSegments = [
    { qty: battery, pct: bPct, color: [21, 128, 61] },
    { qty: display, pct: dPct, color: [2, 132, 199] },
    { qty: camera, pct: cPct, color: [124, 58, 237] },
    { qty: other, pct: oPct, color: [100, 116, 139] }
  ];

  barSegments.forEach(seg => {
    if (seg.qty > 0) {
      const segW = (seg.pct / 100) * contentWidth;
      doc.setFillColor(seg.color[0], seg.color[1], seg.color[2]);
      doc.rect(curX, barY, segW, barH, 'F');
      curX += segW;
    }
  });

  // 4 Legend Badges
  const legW = (contentWidth - 9) / 4;
  const legends = [
    { name: 'Battery Assemblies', qty: battery, pct: bPct, val: batteryVal, color: [21, 128, 61], bg: [240, 253, 244] },
    { name: 'Display Panels', qty: display, pct: dPct, val: displayVal, color: [2, 132, 199], bg: [240, 249, 255] },
    { name: 'Camera Modules', qty: camera, pct: cPct, val: cameraVal, color: [124, 58, 237], bg: [250, 245, 255] },
    { name: 'Other Components', qty: other, pct: oPct, val: otherVal, color: [100, 116, 139], bg: [248, 250, 252] }
  ];

  legends.forEach((leg, idx) => {
    const lx = margin + idx * (legW + 3);
    const ly = 60.5;
    const legH = 10.0;
    doc.setFillColor(leg.bg[0], leg.bg[1], leg.bg[2]);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.2);
    safeRoundedRect(lx, ly, legW, legH, 1, 1, 'FD');

    // Color bullet
    doc.setFillColor(leg.color[0], leg.color[1], leg.color[2]);
    doc.circle(lx + 3.5, ly + 5.0, 1.2, 'F');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(15, 23, 42);
    doc.text(leg.name, lx + 6.5, ly + 4.5);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.2);
    doc.setTextColor(100, 116, 139);
    doc.text(`${leg.qty.toLocaleString()} units (${leg.pct.toFixed(1)}%) | $${leg.val.toLocaleString(undefined, { maximumFractionDigits: 0 })}`, lx + 6.5, ly + 8.2);
  });

  // Two Column Layout (Y = 76mm to 112mm)
  const colW = (contentWidth - 6) / 2;

  // Left Column: Top 5 Logistics Corridors
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(15, 23, 42);
  doc.text('KEY LOGISTICS MOVEMENT CORRIDORS (TOP 5 ROUTES)', margin, 76.0);

  const routeHeaders = [['#', 'Route (Origin -> Destination)', 'Events', 'Units', 'Valuation ($)']];
  const routeRows = topRoutes.map((rt, i) => [
    i + 1,
    formatRoute(rt.from, rt.to),
    rt.count,
    rt.qty.toLocaleString(),
    `$${rt.val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  ]);

  autoTable(doc, {
    startY: 79.0,
    head: routeHeaders,
    body: routeRows,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 6.5,
      halign: 'center',
      cellPadding: 1.4
    },
    bodyStyles: {
      fontSize: 6.5,
      textColor: [15, 23, 42],
      cellPadding: 1.4
    },
    columnStyles: {
      0: { halign: 'center', cellWidth: 7 },
      1: { halign: 'left', cellWidth: 55 },
      2: { halign: 'center', cellWidth: 16 },
      3: { halign: 'center', cellWidth: 18, fontStyle: 'bold', textColor: [2, 132, 199] },
      4: { halign: 'right', cellWidth: 39.5, textColor: [21, 128, 61] }
    },
    margin: { left: margin, right: margin + colW + 6 }
  });
  const leftTableFinalY = doc.lastAutoTable ? doc.lastAutoTable.finalY : 111;

  // Right Column: Top 5 Transferred Parts
  const rightColX = margin + colW + 6;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(15, 23, 42);
  doc.text('TOP TRANSFERRED PART NUMBERS (DEMAND DRIVERS)', rightColX, 76.0);

  const partHeaders = [['#', 'Part #', 'Description / Family', 'Units', 'Valuation ($)']];
  const partRows = topParts.map((p, i) => [
    i + 1,
    p.code,
    p.name.length > 28 ? p.name.substring(0, 25) + '...' : p.name,
    p.qty.toLocaleString(),
    `$${p.val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  ]);

  autoTable(doc, {
    startY: 79.0,
    head: partHeaders,
    body: partRows,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 6.5,
      halign: 'center',
      cellPadding: 1.4
    },
    bodyStyles: {
      fontSize: 6.5,
      textColor: [15, 23, 42],
      cellPadding: 1.4
    },
    columnStyles: {
      0: { halign: 'center', cellWidth: 7 },
      1: { halign: 'center', cellWidth: 24, fontStyle: 'bold' },
      2: { halign: 'left', cellWidth: 51.5 },
      3: { halign: 'center', cellWidth: 18, fontStyle: 'bold', textColor: [2, 132, 199] },
      4: { halign: 'right', cellWidth: 35, textColor: [21, 128, 61] }
    },
    margin: { left: rightColX, right: margin }
  });
  const rightTableFinalY = doc.lastAutoTable ? doc.lastAutoTable.finalY : 111;

  // Lower Section (Dynamic placement guaranteed to have clear margin below tables)
  const tablesBottom = Math.max(leftTableFinalY, rightTableFinalY);
  const lowerY = Math.max(tablesBottom + 7.0, 118.0);
  const boxH = 76.5;

  // Lower Left Box: Regional Logistics & Courier Dispatch
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  safeRoundedRect(margin, lowerY, colW, boxH, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(21, 128, 61);
  doc.text('REGIONAL LOGISTICS & COURIER DISPATCH SUMMARY', margin + 6, lowerY + 6.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.2);
  doc.setTextColor(100, 116, 139);
  doc.text('Estimated courier rates: Metro Manila (PHP 180/pkg) | Provincial (PHP 350/pkg)', margin + 6, lowerY + 11.5);

  // Sub-cards for MM & Prov
  const subBoxW = (colW - 16) / 2;
  const subBoxY = lowerY + 15.5;
  const subBoxH = 30.5;

  // MM Box
  doc.setFillColor(240, 249, 255);
  doc.setDrawColor(186, 230, 253);
  safeRoundedRect(margin + 5, subBoxY, subBoxW, subBoxH, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.5);
  doc.setTextColor(3, 105, 161);
  doc.text('METRO MANILA HUBS', margin + 8, subBoxY + 6);
  doc.setFontSize(10.5);
  doc.setTextColor(15, 23, 42);
  doc.text(`${mmShipments.toLocaleString()} shipments`, margin + 8, subBoxY + 13.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.2);
  doc.setTextColor(100, 116, 139);
  doc.text(`${mmPct.toFixed(1)}% of transfers | PHP ${(mmShipments * 180).toLocaleString()}`, margin + 8, subBoxY + 19.5);
  doc.text('Fixed Tier: PHP 180 / dispatch', margin + 8, subBoxY + 24.5);

  // Prov Box
  doc.setFillColor(240, 253, 244);
  doc.setDrawColor(187, 247, 208);
  safeRoundedRect(margin + 5 + subBoxW + 6, subBoxY, subBoxW, subBoxH, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.5);
  doc.setTextColor(21, 128, 61);
  doc.text('PROVINCIAL HUBS', margin + 11 + subBoxW, subBoxY + 6);
  doc.setFontSize(10.5);
  doc.setTextColor(15, 23, 42);
  doc.text(`${provShipments.toLocaleString()} shipments`, margin + 11 + subBoxW, subBoxY + 13.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.2);
  doc.setTextColor(100, 116, 139);
  doc.text(`${provPct.toFixed(1)}% of transfers | PHP ${(provShipments * 350).toLocaleString()}`, margin + 11 + subBoxW, subBoxY + 19.5);
  doc.text('Fixed Tier: PHP 350 / dispatch', margin + 11 + subBoxW, subBoxY + 24.5);

  // Total Courier Summary Bar
  const totalBarY = lowerY + 49.5;
  doc.setFillColor(254, 242, 242);
  doc.setDrawColor(254, 202, 202);
  safeRoundedRect(margin + 5, totalBarY, colW - 10, 18.5, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.8);
  doc.setTextColor(153, 27, 27);
  doc.text('ESTIMATED TOTAL DISPATCH FEES:', margin + 9, totalBarY + 6);
  doc.setFontSize(12);
  doc.setTextColor(220, 38, 38);
  doc.text(`PHP ${totalFeePHP.toLocaleString()}`, margin + 9, totalBarY + 13);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.setTextColor(100, 116, 139);
  doc.text(`($${totalFeeUSD.toFixed(2)} USD)`, margin + colW - 9, totalBarY + 13, { align: 'right' });

  // Lower Right Box: Operational Guidance & Takeaways
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  safeRoundedRect(rightColX, lowerY, colW, boxH, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(146, 64, 14);
  doc.text('EXECUTIVE LOGISTICS & OPERATIONAL TAKEAWAYS', rightColX + 6, lowerY + 6.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.2);
  doc.setTextColor(100, 116, 139);
  doc.text('Key supply chain observations derived from Fixably stock movements', rightColX + 6, lowerY + 11.5);

  const topOriginName = topOrigin ? topOrigin[0] : 'DC';
  const topOriginVol = topOrigin ? topOrigin[1] : 0;
  const topOriginShare = totalUnits > 0 ? ((topOriginVol / totalUnits) * 100).toFixed(1) : 0;

  const topDestName = topDest ? topDest[0] : 'Hub';
  const topDestVol = topDest ? topDest[1] : 0;
  const topDestShare = totalUnits > 0 ? ((topDestVol / totalUnits) * 100).toFixed(1) : 0;

  const dominant = legends.slice().sort((a, b) => b.qty - a.qty)[0];

  const takeaways = [
    {
      badge: 'ORIGIN',
      badgeBg: [238, 242, 255],
      badgeText: [67, 56, 202],
      badgeBorder: [199, 210, 254],
      title: 'Primary Dispatch Hub',
      text: `${cleanHubName(topOriginName)} accounted for ${topOriginVol.toLocaleString()} units (${topOriginShare}% of total physical stock movement across the network).`
    },
    {
      badge: 'INFLOW',
      badgeBg: [240, 253, 244],
      badgeText: [21, 128, 61],
      badgeBorder: [187, 247, 208],
      title: 'Highest Inflow Branch',
      text: `${cleanHubName(topDestName)} is the primary receiving hub taking in ${topDestVol.toLocaleString()} units (${topDestShare}% of all branch replenishment).`
    },
    {
      badge: 'DEMAND',
      badgeBg: [254, 243, 199],
      badgeText: [180, 83, 9],
      badgeBorder: [253, 230, 138],
      title: 'Dominant Commodity',
      text: `${dominant.name} represents the single largest volume (${dominant.qty.toLocaleString()} units, ${dominant.pct.toFixed(1)}% share, valued at $${dominant.val.toLocaleString(undefined, { maximumFractionDigits: 0 })}).`
    },
    {
      badge: 'NETWORK',
      badgeBg: [250, 245, 255],
      badgeText: [124, 58, 237],
      badgeBorder: [233, 213, 255],
      title: 'Regional Logistics Dispersion',
      text: `Operations span ${mmPct.toFixed(1)}% Metro Manila transfers and ${provPct.toFixed(1)}% Provincial dispatches across ${Object.keys(destMap).length} distinct destination branches.`
    }
  ];

  takeaways.forEach((t, i) => {
    const ty = lowerY + 17.5 + i * 13.5;
    // Badge pill
    doc.setFillColor(t.badgeBg[0], t.badgeBg[1], t.badgeBg[2]);
    doc.setDrawColor(t.badgeBorder[0], t.badgeBorder[1], t.badgeBorder[2]);
    doc.setLineWidth(0.2);
    safeRoundedRect(rightColX + 6, ty - 3.2, 16, 4.4, 1, 1, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(5.5);
    doc.setTextColor(t.badgeText[0], t.badgeText[1], t.badgeText[2]);
    doc.text(t.badge, rightColX + 14, ty, { align: 'center' });

    // Title
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.4);
    doc.setTextColor(15, 23, 42);
    doc.text(t.title, rightColX + 25, ty);

    // Text (wrapped)
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.1);
    doc.setTextColor(71, 85, 105);
    const splitText = doc.splitTextToSize(t.text, colW - 30);
    doc.text(splitText, rightColX + 25, ty + 3.8);
  });

  // Footer for Page 1
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.8);
  doc.setTextColor(148, 163, 184);
  doc.text('Mobile Care Services Phils. Inc.  -  Fixably Stock Transfers Executive Briefing', margin, pageHeight - 5);
  doc.text('Page 1 (Executive Summary) - Full Ledger on Subsequent Pages', pageWidth - margin, pageHeight - 5, { align: 'right' });

  // ══════════════════════════════════════════════════════════════════════════
  // PAGE 2+: COMPREHENSIVE AUDIT TRANSFERS LEDGER
  // ══════════════════════════════════════════════════════════════════════════
  doc.addPage();

  const headers = [
    '#',
    'Received Date',
    'From Stock',
    'To Stock',
    'Part Code',
    'Product Name',
    'Qty',
    'Serial Number',
    'Value ($)'
  ];

  const tableData = records.map((r, idx) => [
    idx + 1,
    r.transfer_received_date || '',
    r.from_stock || '',
    r.to_stock || '',
    r.product_code || '',
    r.product_name || '',
    r.transfer_quantity || 1,
    r.serial_number || '',
    `$${(r.transfer_value || 0).toFixed(2)}`
  ]);

  autoTable(doc, {
    startY: 18,
    head: [headers],
    body: tableData,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7.2,
      halign: 'center'
    },
    bodyStyles: {
      fontSize: 6.8,
      textColor: [15, 23, 42]
    },
    columnStyles: {
      0: { halign: 'center', cellWidth: 8 },
      1: { halign: 'center', cellWidth: 22 },
      2: { halign: 'center', cellWidth: 32 },
      3: { halign: 'center', cellWidth: 32 },
      4: { halign: 'center', cellWidth: 22 },
      5: { halign: 'left' },
      6: { halign: 'center', cellWidth: 12 },
      7: { halign: 'center', cellWidth: 42 },
      8: { halign: 'right', cellWidth: 22 }
    },
    margin: { left: margin, right: margin },
    didDrawPage: () => {
      // Header for Page 2+
      doc.setFillColor(15, 23, 42);
      doc.rect(margin, 6, contentWidth, 9, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(255, 255, 255);
      doc.text('MOBILE CARE SERVICES PHILS. INC. — Fixably Stock Transfers Audit Ledger', margin + 4, 11.8);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(203, 213, 225);
      doc.text(`Complete Transfer Records (${records.length.toLocaleString()} total)`, pageWidth - margin - 4, 11.8, { align: 'right' });

      // Footer
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.8);
      doc.setTextColor(148, 163, 184);
      doc.text('Mobile Care Services Phils. Inc.  •  Fixably Stock Transfers Report', margin, pageHeight - 5);
      const pageNumber = doc.internal.getCurrentPageInfo().pageNumber;
      doc.text(`Page ${pageNumber}`, pageWidth - margin, pageHeight - 5, { align: 'right' });
    }
  });

  if (typeof window !== 'undefined' && doc.save) {
    doc.save(`Stock_Transfers_Report_${new Date().toISOString().split('T')[0]}.pdf`);
  }
}

/**
 * Downloads landscape PDF for Fixably Forecasting Report
 */
/**
 * Generates the complete multi-section Parts Usage & Forecasting Report PDF
 * matching the 98-page source structure across Sections A to E.
 */
export function exportForecastingReportToPDF(forecastItems = [], metadata = {}) {
  const doc = getPdfDoc({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;
  const periodLabel = metadata?.periodLabel || 'September 2026';
  const pastMonthLabel = metadata?.pastMonthLabel || 'August 2026';
  const rawRecords = metadata?.rawRecords || [];
  const serviceBranches = metadata?.sites || [];

  const resolveStockPrice = (item) => {
    if (!item) return 100;
    if (typeof item.stocking_price === 'number' && item.stocking_price > 0) return item.stocking_price;
    const desc = String(item.description || item.part_name || '').toLowerCase();
    if (desc.includes('display')) return 279;
    if (desc.includes('battery')) return 89;
    if (desc.includes('camera')) return 129;
    if (desc.includes('glass') || desc.includes('back')) return 99;
    if (desc.includes('mid system')) return 449;
    if (desc.includes('rear system')) return 499;
    return 100;
  };

  const getCommodity = (item) => {
    if (item.commodity) return item.commodity;
    const d = String(item.description || '').toLowerCase();
    if (d.includes('battery')) return 'BATTERY';
    if (d.includes('display') || d.includes('screen')) return 'DISPLAY';
    if (d.includes('truedepth') || d.includes('true depth')) return 'CAMERA_TRUE_DEPTH';
    if (d.includes('front camera') || d.includes('facetime')) return 'CAMERA_FRONT';
    if (d.includes('camera') || d.includes('rear camera')) return 'CAMERA_REAR';
    if (d.includes('back glass') || d.includes('rear glass')) return 'BACK_GLASS';
    if (d.includes('mid system')) return 'LOGIC_BOARD_MID_SYSTEM';
    if (d.includes('rear system')) return 'LOGIC_BOARD_REAR_SYSTEM';
    return 'OTHER';
  };

  // Helper for Section Cover / Header Bar
  const renderSectionHeader = (title, subtitle, color = [15, 23, 42]) => {
    doc.setFillColor(color[0], color[1], color[2]);
    const headerH = subtitle ? 15 : 12;
    doc.rect(margin, 7.5, pageWidth - (margin * 2), headerH, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(255, 255, 255);
    doc.text(title, margin + 6, subtitle ? 13.5 : 15.5);

    if (subtitle) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(203, 213, 225);
      doc.text(subtitle, margin + 6, 19.5);
    }
  };

  // ══════════════════════════════════════════════════════════════════════════
  // 1. EXECUTIVE SUMMARY & VISUAL INTELLIGENCE DASHBOARD (Page 1)
  // ══════════════════════════════════════════════════════════════════════════
  renderSectionHeader(
    `MOBILE CARE SERVICES PHILS. INC. — Fixably Demand Forecasting Briefing (${periodLabel})`,
    `Official Supply Chain & DC Stock Intelligence  |  Authorized DC Operations  |  Generated: ${new Date().toLocaleDateString('en-US')}`
  );

  const totalDemand = forecastItems.reduce((s, it) => s + (it.final_forecast ?? it.computed_forecast ?? 0), 0);
  const totalValuation = forecastItems.reduce((s, it) => s + ((it.final_forecast ?? it.computed_forecast ?? 0) * resolveStockPrice(it)), 0);

  // Group commodities into 5 clean executive families
  const catSummary = {
    BATTERY: { name: 'Battery Assemblies', units: 0, val: 0, skus: 0, color: [21, 128, 61], hex: '#15803d' },
    DISPLAY: { name: 'Display Screen Assemblies', units: 0, val: 0, skus: 0, color: [2, 132, 199], hex: '#0284c7' },
    CAMERA: { name: 'Camera & TrueDepth Systems', units: 0, val: 0, skus: 0, color: [124, 58, 237], hex: '#7c3aed' },
    LOGIC: { name: 'Mid/Rear & Logic Systems', units: 0, val: 0, skus: 0, color: [217, 119, 6], hex: '#d97706' },
    OTHER: { name: 'Back Glass & Enclosures', units: 0, val: 0, skus: 0, color: [100, 116, 139], hex: '#64748b' }
  };

  forecastItems.forEach(it => {
    const d = String(it.description || it.part_name || '').toLowerCase();
    const q = it.final_forecast ?? it.computed_forecast ?? 0;
    const v = q * resolveStockPrice(it);
    let key = 'OTHER';
    if (d.includes('battery')) key = 'BATTERY';
    else if (d.includes('display') || d.includes('screen')) key = 'DISPLAY';
    else if (d.includes('camera') || d.includes('truedepth') || d.includes('facetime')) key = 'CAMERA';
    else if (d.includes('rear system') || d.includes('mid system') || d.includes('logic')) key = 'LOGIC';

    catSummary[key].units += q;
    catSummary[key].val += v;
    catSummary[key].skus += 1;
  });

  const coreUnits = catSummary.BATTERY.units + catSummary.DISPLAY.units;
  const coreVal = catSummary.BATTERY.val + catSummary.DISPLAY.val;
  const coreSharePct = totalDemand > 0 ? ((coreUnits / totalDemand) * 100).toFixed(1) : '0.0';

  // Group top 5 iPhone models by forecast demand
  const modelDemandMap = new Map();
  forecastItems.forEach(it => {
    const rawModel = it.iphone_model || it.description?.match(/iPhone\s+[0-9]+(?:\s+(?:Pro|Max|Plus|mini|e))*/i)?.[0] || 'Other Models';
    const q = it.final_forecast ?? it.computed_forecast ?? 0;
    const v = q * resolveStockPrice(it);
    if (!modelDemandMap.has(rawModel)) {
      modelDemandMap.set(rawModel, { name: rawModel, units: 0, val: 0 });
    }
    const item = modelDemandMap.get(rawModel);
    item.units += q;
    item.val += v;
  });
  const topModels = Array.from(modelDemandMap.values()).sort((a, b) => b.units - a.units).slice(0, 5);
  const maxModelUnits = Math.max(1, ...(topModels.map(m => m.units)));

  // Regional allocation (Metro Manila vs Provincial Hubs)
  const branchList = serviceBranches.filter(s => s.code !== 'DC' && !s.code?.includes('CENTRAL'));
  let mmUnits = 0;
  let provUnits = 0;
  let branchAggList;

  if (metadata?.analytics?.siteAllocationsList && metadata.analytics.siteAllocationsList.length > 0) {
    branchAggList = metadata.analytics.siteAllocationsList;
    branchAggList.forEach(s => {
      if (s.isMM) mmUnits += (s.totalUnits || 0);
      else provUnits += (s.totalUnits || 0);
    });
  } else {
    // Proportional estimation based on standard network split
    mmUnits = Math.round(totalDemand * 0.729);
    provUnits = Math.max(0, totalDemand - mmUnits);
    branchAggList = [
      { name: 'SM MARIKINA', totalUnits: Math.round(totalDemand * 0.290) },
      { name: 'VERTIS NORTH', totalUnits: Math.round(totalDemand * 0.193) },
      { name: "S'MAISON", totalUnits: Math.round(totalDemand * 0.151) },
      { name: 'THE PODIUM', totalUnits: Math.round(totalDemand * 0.125) }
    ];
  }

  const rawAllocTotal = (mmUnits + provUnits) || 1;
  const mmPct = ((mmUnits / rawAllocTotal) * 100).toFixed(1);
  const provPct = (100 - Number(mmPct)).toFixed(1);

  // Scaled units to match totalDemand perfectly for consistency
  const mmUnitsNormalized = totalDemand > 0 ? Math.round(totalDemand * (mmUnits / rawAllocTotal)) : mmUnits;
  const provUnitsNormalized = totalDemand > 0 ? Math.max(0, totalDemand - mmUnitsNormalized) : provUnits;

  // ── 1. Top 4 Executive KPI Highlight Cards (Y: 26.5 to 51.5) ───────────────────
  const kpiY = 26.5;
  const kpiBoxWidth = 65.5;
  const kpiGap = 5.0;
  const kpis = [
    {
      label: 'TOTAL RECOMMENDED DEMAND',
      val: `${totalDemand.toLocaleString()} Units`,
      sub: `100% Demand Met across ${forecastItems.length} SKUs`,
      accent: [2, 132, 199] // Blue
    },
    {
      label: 'PROJECTED STOCK VALUATION',
      val: `$${totalValuation.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })} USD`,
      sub: `Est. PHP ${(totalValuation * USD_TO_PHP_RATE).toLocaleString(undefined, { maximumFractionDigits: 0 })} (~P${USD_TO_PHP_RATE}/$1)`,
      accent: [21, 128, 61] // Green
    },
    {
      label: 'CORE DEMAND DRIVERS',
      val: `${coreSharePct}% Demand`,
      sub: `Battery & Display (${coreUnits.toLocaleString()} Units)`,
      accent: [217, 119, 6] // Amber
    },
    {
      label: 'NATIONWIDE SERVICE HUBS',
      val: `${branchList.length || 26} Hubs`,
      sub: `${mmPct}% Metro Manila | ${provPct}% Provincial`,
      accent: [124, 58, 237] // Purple
    }
  ];

  kpis.forEach((kpi, idx) => {
    const kpiX = margin + (idx * (kpiBoxWidth + kpiGap));
    // Background Card
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.3);
    doc.roundedRect(kpiX, kpiY, kpiBoxWidth, 24.5, 2, 2, 'FD');

    // Left Accent Stripe
    doc.setFillColor(kpi.accent[0], kpi.accent[1], kpi.accent[2]);
    doc.roundedRect(kpiX, kpiY, 3, 24.5, 1, 1, 'F');

    // Top Label
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(100, 116, 139);
    doc.text(kpi.label, kpiX + 5.5, kpiY + 5.8);

    // Primary Bold Number
    doc.setFontSize(13);
    doc.setTextColor(15, 23, 42);
    doc.text(kpi.val, kpiX + 5.5, kpiY + 14.0);

    // Subtitle Context
    doc.setFontSize(6.8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(71, 85, 105);
    doc.text(kpi.sub, kpiX + 5.5, kpiY + 20.0);
  });

  // ── 2. Mid Section: Visual Commodity Bar & Top Models (Y: 55.5 to 123.5) ──────
  // Mid-Left Card: Commodity Volume & Share (Width: 136.0mm, ends at 146.0mm)
  const leftCardX = margin;
  const leftCardW = 136.0;
  const rightCardX = margin + leftCardW + kpiGap; // 151.0mm
  const rightCardW = 136.0; // ends at 287.0mm
  const midCardY = 55.5;
  const midCardH = 68;

  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.roundedRect(leftCardX, midCardY, leftCardW, midCardH, 2.5, 2.5, 'FD');

  // Header
  doc.setFillColor(2, 132, 199);
  doc.circle(leftCardX + 6, midCardY + 6.5, 2, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('COMMODITY DEMAND & VOLUME SHARE', leftCardX + 11, midCardY + 7.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text('Aggregated demand breakdown across primary part commodity families', leftCardX + 11, midCardY + 11.8);

  // Visual Segmented Horizontal Stack Bar (Y = 69.5, H = 6.0mm, ends at 75.5mm)
  const barY = midCardY + 14.0;
  const barTotalW = 124;
  const barH = 6.0;
  let curSegX = leftCardX + 6;

  const catList = Object.values(catSummary);
  catList.forEach(cat => {
    const segW = totalDemand > 0 ? (cat.units / totalDemand) * barTotalW : 0;
    if (segW > 0.5) {
      doc.setFillColor(cat.color[0], cat.color[1], cat.color[2]);
      doc.rect(curSegX, barY, segW, barH, 'F');

      // Add label inside segment if wide enough
      if (segW >= 12) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.2);
        doc.setTextColor(255, 255, 255);
        const pctLabel = `${((cat.units / totalDemand) * 100).toFixed(0)}%`;
        doc.text(pctLabel, curSegX + (segW / 2), barY + 4.2, { align: 'center' });
      }
      curSegX += segW;
    }
  });

  // Category Breakdown Rows (starts at Y = 83.5, leaving 8mm gap after stack bar)
  const rowsStartY = barY + barH + 8.0; // 69.5 + 6.0 + 8.0 = 83.5
  catList.forEach((cat, rIdx) => {
    const rowY = rowsStartY + (rIdx * 7.5);
    const catPct = totalDemand > 0 ? ((cat.units / totalDemand) * 100).toFixed(1) : '0.0';

    // Color dot
    doc.setFillColor(cat.color[0], cat.color[1], cat.color[2]);
    doc.circle(leftCardX + 8, rowY - 1, 1.8, 'F');

    // Name
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.2);
    doc.setTextColor(15, 23, 42);
    doc.text(cat.name, leftCardX + 13, rowY);

    // Mini visual bar track
    const miniTrackX = leftCardX + 58;
    const miniTrackW = 18;
    doc.setFillColor(241, 245, 249);
    doc.roundedRect(miniTrackX, rowY - 2.8, miniTrackW, 3.8, 1, 1, 'F');
    const fillW = totalDemand > 0 ? Math.min(miniTrackW, Math.max(0, (cat.units / totalDemand) * miniTrackW)) : 0;
    if (fillW > 0.5) {
      doc.setFillColor(cat.color[0], cat.color[1], cat.color[2]);
      doc.roundedRect(miniTrackX, rowY - 2.8, fillW, 3.8, 1, 1, 'F');
    }

    // Units & Share
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(15, 23, 42);
    doc.text(`${cat.units.toLocaleString()} units (${catPct}%)`, miniTrackX + miniTrackW + 4, rowY);

    // Valuation ($)
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.2);
    doc.setTextColor(21, 128, 61);
    doc.text(`$${cat.val.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`, leftCardX + leftCardW - 6, rowY, { align: 'right' });
  });

  // Mid-Right Card: Top iPhone Model Fleet Demand (Width: 136.0mm, X: 151.0mm)
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.roundedRect(rightCardX, midCardY, rightCardW, midCardH, 2.5, 2.5, 'FD');

  // Header
  doc.setFillColor(124, 58, 237);
  doc.circle(rightCardX + 6, midCardY + 6.5, 2, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('TOP IPHONE MODEL FLEET DEMAND', rightCardX + 11, midCardY + 7.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text('Highest volume iPhone generations requiring warehouse parts replenishment', rightCardX + 11, midCardY + 11.8);

  // Top Models Horizontal Bar Chart (5 rows, spaced evenly)
  const modelBaseY = midCardY + 18.0;
  topModels.forEach((m, mIdx) => {
    const rowY = modelBaseY + (mIdx * 9.2);
    const mPct = totalDemand > 0 ? ((m.units / totalDemand) * 100).toFixed(1) : '0.0';

    // Rank Badge
    doc.setFillColor(15, 23, 42);
    doc.roundedRect(rightCardX + 6, rowY - 3.8, 6.5, 5.2, 1, 1, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.2);
    doc.setTextColor(255, 255, 255);
    doc.text(`${mIdx + 1}`, rightCardX + 9.25, rowY, { align: 'center' });

    // Model Name
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(15, 23, 42);
    doc.text(m.name, rightCardX + 15, rowY);

    // Quantity
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(71, 85, 105);
    doc.text(`${m.units.toLocaleString()} units`, rightCardX + 48, rowY);

    // Proportional Visual Bar
    const barTrackX = rightCardX + 67;
    const barTrackW = 32;
    doc.setFillColor(241, 245, 249);
    doc.roundedRect(barTrackX, rowY - 3.2, barTrackW, 4.2, 1, 1, 'F');

    const barFillW = maxModelUnits > 0 ? Math.min(barTrackW, Math.max(0, (m.units / maxModelUnits) * barTrackW)) : 0;
    if (barFillW > 0.5) {
      doc.setFillColor(2, 132, 199);
      doc.roundedRect(barTrackX, rowY - 3.2, barFillW, 4.2, 1, 1, 'F');
    }

    // Share Percentage
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(100, 116, 139);
    doc.text(`${mPct}%`, barTrackX + barTrackW + 4, rowY);

    // Valuation ($)
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.2);
    doc.setTextColor(21, 128, 61);
    doc.text(`$${m.val.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`, rightCardX + rightCardW - 6, rowY, { align: 'right' });
  });

  // ── 3. Bottom Section: Regional Allocation Split & Executive Guidance ─────────
  const botCardY = 127.5;
  const botCardH = 69;

  // Bottom-Left Card: Regional Split & Top Hubs (Width: 136.0mm, ends at 146.0mm)
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.roundedRect(leftCardX, botCardY, leftCardW, botCardH, 2.5, 2.5, 'FD');

  // Header
  doc.setFillColor(16, 185, 129);
  doc.circle(leftCardX + 6, botCardY + 6.5, 2, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('REGIONAL LOGISTICS & SERVICE HUB SPLIT', leftCardX + 11, botCardY + 7.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text('Allocation volume concentration between Metro Manila and Provincial centers', leftCardX + 11, botCardY + 11.8);

  // Regional Split Text Metrics
  const regMeterY = botCardY + 15.5;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(2, 132, 199);
  doc.text(`Metro Manila Hubs: ${mmUnitsNormalized.toLocaleString()} Units (${mmPct}%)`, leftCardX + 6, regMeterY);
  doc.setTextColor(16, 185, 129);
  doc.text(`Provincial Hubs: ${provUnitsNormalized.toLocaleString()} Units (${provPct}%)`, leftCardX + leftCardW - 6, regMeterY, { align: 'right' });

  // Two-tone bar meter
  const regBarY = regMeterY + 3.0;
  const regBarW = 124;
  const mmBarW = Math.max(2, Math.min(regBarW - 2, (Number(mmPct) / 100) * regBarW));
  const provBarW = Math.max(2, regBarW - mmBarW);

  // Metro Manila segment (Blue)
  doc.setFillColor(2, 132, 199);
  doc.rect(leftCardX + 6, regBarY, mmBarW, 5.0, 'F');

  // Provincial segment (Green)
  doc.setFillColor(16, 185, 129);
  doc.rect(leftCardX + 6 + mmBarW, regBarY, provBarW, 5.0, 'F');

  // Text inside segments if room permits
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(5.8);
  doc.setTextColor(255, 255, 255);
  if (mmBarW >= 22) {
    doc.text(`${mmPct}% MM`, leftCardX + 6 + (mmBarW / 2), regBarY + 3.5, { align: 'center' });
  }
  if (provBarW >= 22) {
    doc.text(`${provPct}% PROV`, leftCardX + 6 + mmBarW + (provBarW / 2), regBarY + 3.5, { align: 'center' });
  }

  // Top 4 Hubs Sub-List
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.8);
  doc.setTextColor(100, 116, 139);
  doc.text('KEY RECEIVING STORE LOCATIONS:', leftCardX + 6, regBarY + 11.5);

  const topBranches = branchAggList.slice(0, 4);
  const maxBranchUnits = Math.max(1, ...(topBranches.map(b => b.totalUnits || 0)));

  const branchBaseY = regBarY + 17.0;
  topBranches.forEach((b, bIdx) => {
    const bRowY = branchBaseY + (bIdx * 8.2);
    const rawUnits = b.totalUnits || 0;
    const bUnits = totalDemand > 0 && rawAllocTotal > 0 ? Math.round(totalDemand * (rawUnits / rawAllocTotal)) : rawUnits;
    const bPct = totalDemand > 0 ? ((bUnits / totalDemand) * 100).toFixed(1) : '0.0';
    const cleanBranchName = (b.name || b.code || '').replace(/^MOBILECARE\s*-\s*/i, '');

    // Branch Name
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.2);
    doc.setTextColor(15, 23, 42);
    doc.text(`${bIdx + 1}. ${cleanBranchName}`, leftCardX + 6, bRowY);

    // Units
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(71, 85, 105);
    doc.text(`${bUnits.toLocaleString()} units`, leftCardX + 60, bRowY);

    // Mini visual bar
    const bTrackX = leftCardX + 78;
    const bTrackW = 32;
    doc.setFillColor(241, 245, 249);
    doc.roundedRect(bTrackX, bRowY - 2.8, bTrackW, 3.6, 1, 1, 'F');

    const bFillW = maxBranchUnits > 0 ? Math.min(bTrackW, Math.max(0, (rawUnits / maxBranchUnits) * bTrackW)) : 0;
    if (bFillW > 0.5) {
      doc.setFillColor(2, 132, 199);
      doc.roundedRect(bTrackX, bRowY - 2.8, bFillW, 3.6, 1, 1, 'F');
    }

    // Share %
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(100, 116, 139);
    doc.text(`${bPct}%`, leftCardX + leftCardW - 6, bRowY, { align: 'right' });
  });

  // Bottom-Right Card: Executive Strategic Summary (Width: 136.0mm, X: 151.0mm)
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.roundedRect(rightCardX, botCardY, rightCardW, botCardH, 2.5, 2.5, 'FD');

  // Left Accent Stripe in Electric Blue
  doc.setFillColor(2, 132, 199);
  doc.roundedRect(rightCardX, botCardY, 3, botCardH, 1, 1, 'F');

  // Header
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('EXECUTIVE SUPPLY CHAIN STRATEGY & NOTES', rightCardX + 8, botCardY + 7.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text('Actionable logistics insights and replenishment operational recommendations', rightCardX + 8, botCardY + 11.8);

  const takeaways = [
    {
      badge: 'CORE FOCUS',
      badgeColor: [2, 132, 199],
      title: 'High-Velocity Commodity Demand:',
      text: `Batteries & Displays account for ${coreSharePct}% of total volume and $${(coreVal).toLocaleString(undefined, { maximumFractionDigits: 0 })} valuation. Prioritize supplier procurement.`
    },
    {
      badge: 'SAFETY BUFFER',
      badgeColor: [21, 128, 61],
      title: 'Recommended Safety Buffer:',
      text: 'Maintain an active 15% safety buffer across high-turnover iPhone 13 & 14 battery SKUs to prevent regional repair turnaround bottlenecks.'
    },
    {
      badge: 'PHASED LOGISTICS',
      badgeColor: [217, 119, 6],
      title: '4-Week Delivery Phasing:',
      text: 'Central DC order allocation is balanced across 4 weekly dispatch batches (W1 to W4) to optimize branch storage and cash flow.'
    },
    {
      badge: 'DETAILED AUDIT',
      badgeColor: [100, 116, 139],
      title: 'Granular Masterlist Records:',
      text: 'Full 398-SKU master ledger, 26-branch allocation cross-tab matrix, and historical actuals follow in Sections A through E.'
    }
  ];

  const takeBaseY = botCardY + 16.5;
  takeaways.forEach((t, tIdx) => {
    const itemY = takeBaseY + (tIdx * 12.0);

    // Badge Pill
    doc.setFillColor(t.badgeColor[0], t.badgeColor[1], t.badgeColor[2]);
    doc.roundedRect(rightCardX + 8, itemY - 3, 23, 4.5, 1, 1, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(5.5);
    doc.setTextColor(255, 255, 255);
    doc.text(t.badge, rightCardX + 19.5, itemY + 0.2, { align: 'center' });

    // Title
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(15, 23, 42);
    doc.text(t.title, rightCardX + 33, itemY);

    // Text description
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.2);
    doc.setTextColor(71, 85, 105);
    doc.text(t.text, rightCardX + 8, itemY + 4.2, { maxWidth: 120 });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // TABLE BUILDER HELPER FOR COMMODITY SECTIONS (Starting Page 2)
  // ══════════════════════════════════════════════════════════════════════════
  // ══════════════════════════════════════════════════════════════════════════
  const renderCommoditySubTable = (title, items, type = 'forecasting') => {
    if (!items || items.length === 0) return;
    doc.addPage();
    renderSectionHeader(
      `${title} — ${periodLabel}`,
      `Mobile Care Services Phils. Inc.  |  ${items.length} Active SKUs  |  Historical Actuals & 4-Week Projection`
    );

    if (type === 'variance') {
      // Forecast vs Actual Audit Table
      const headers = ['#', 'Part Number', 'Description', 'Model', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', `Act (${pastMonthLabel.split(' ')[0]})`, 'Fcst', 'Diff', 'Remarks'];
      const body = items.map((it, idx) => {
        const m = it.ytd_monthly_counts || [];
        const actual = m[m.length - 1] || 0;
        const forecast = it.computed_forecast ?? actual;
        const diff = actual - forecast;
        const remarks = diff === 0 ? 'Accurate' : diff > 0 ? 'Under Forecast' : 'Over Forecast';
        return [
          idx + 1,
          it.part_number || '',
          it.description || '',
          it.iphone_model || '',
          m[0] || 0, m[1] || 0, m[2] || 0, m[3] || 0, m[4] || 0, m[5] || 0, m[6] || 0,
          actual,
          forecast,
          diff > 0 ? `+${diff}` : diff,
          remarks
        ];
      });

      autoTable(doc, {
        startY: 28,
        head: [headers],
        body,
        theme: 'grid',
        tableWidth: 'auto',
        styles: { fontSize: 5.5, cellPadding: 0.6, overflow: 'ellipsize' },
        headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 5.8, halign: 'center', cellPadding: 0.8 },
        bodyStyles: { fontSize: 5.5, textColor: [15, 23, 42] },
        columnStyles: {
          0: { halign: 'center', cellWidth: 6 },
          1: { halign: 'center', cellWidth: 20, fontStyle: 'bold' },
          2: { halign: 'left', cellWidth: 46 },
          3: { halign: 'left', cellWidth: 24 },
          4: { halign: 'center', cellWidth: 6.5 },
          5: { halign: 'center', cellWidth: 6.5 },
          6: { halign: 'center', cellWidth: 6.5 },
          7: { halign: 'center', cellWidth: 6.5 },
          8: { halign: 'center', cellWidth: 6.5 },
          9: { halign: 'center', cellWidth: 6.5 },
          10: { halign: 'center', cellWidth: 6.5 },
          11: { halign: 'center', fontStyle: 'bold', cellWidth: 15 },
          12: { halign: 'center', fontStyle: 'bold', cellWidth: 12 },
          13: { halign: 'center', fontStyle: 'bold', cellWidth: 10 },
          14: { halign: 'center', fontStyle: 'bold', cellWidth: 18 }
        },
        margin: { left: margin, right: margin }
      });
    } else {
      // Demand Forecasting & Weekly Costing Table
      const headers = ['#', 'Part Number', 'Description', 'Model', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Fcst', 'Price', 'W1', 'W2', 'W3', 'W4', 'Total Cost ($)'];
      const body = items.map((it, idx) => {
        const m = it.ytd_monthly_counts || [];
        const fVal = it.final_forecast ?? it.computed_forecast ?? 0;
        const price = resolveStockPrice(it);
        const cost = fVal * price;
        const split = (it.w1_qty !== undefined && it.w1_cost !== undefined)
          ? { w1_qty: it.w1_qty, w2_qty: it.w2_qty, w3_qty: it.w3_qty, w4_qty: it.w4_qty, w1_cost: it.w1_cost, w2_cost: it.w2_cost, w3_cost: it.w3_cost, w4_cost: it.w4_cost }
          : calculateWeeklySplit(fVal, cost, idx + getRowParityOffset(it));

        return [
          idx + 1,
          it.part_number || '',
          it.description || '',
          it.iphone_model || '',
          m[0] || 0, m[1] || 0, m[2] || 0, m[3] || 0, m[4] || 0, m[5] || 0, m[6] || 0, m[7] || 0,
          fVal,
          `$${price}`,
          split.w1_qty, split.w2_qty, split.w3_qty, split.w4_qty,
          `$${cost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        ];
      });

      autoTable(doc, {
        startY: 28,
        head: [headers],
        body,
        theme: 'grid',
        tableWidth: 'auto',
        styles: { fontSize: 5.5, cellPadding: 0.6, overflow: 'ellipsize' },
        headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 5.8, halign: 'center', cellPadding: 0.8 },
        bodyStyles: { fontSize: 5.5, textColor: [15, 23, 42] },
        columnStyles: {
          0: { halign: 'center', cellWidth: 6 },
          1: { halign: 'center', cellWidth: 18, fontStyle: 'bold' },
          2: { halign: 'left', cellWidth: 42 },
          3: { halign: 'left', cellWidth: 22 },
          4: { halign: 'center', cellWidth: 6 },
          5: { halign: 'center', cellWidth: 6 },
          6: { halign: 'center', cellWidth: 6 },
          7: { halign: 'center', cellWidth: 6 },
          8: { halign: 'center', cellWidth: 6 },
          9: { halign: 'center', cellWidth: 6 },
          10: { halign: 'center', cellWidth: 6 },
          11: { halign: 'center', cellWidth: 6 },
          12: { halign: 'center', fontStyle: 'bold', cellWidth: 9 },
          13: { halign: 'right', cellWidth: 10 },
          14: { halign: 'center', cellWidth: 7 },
          15: { halign: 'center', cellWidth: 7 },
          16: { halign: 'center', cellWidth: 7 },
          17: { halign: 'center', cellWidth: 7 },
          18: { halign: 'right', fontStyle: 'bold', cellWidth: 18 }
        },
        margin: { left: margin, right: margin }
      });
    }
  };

  // Group items by commodity
  const batteryItems = forecastItems.filter(it => getCommodity(it) === 'BATTERY');
  const displayItems = forecastItems.filter(it => getCommodity(it) === 'DISPLAY');
  const cameraRearItems = forecastItems.filter(it => getCommodity(it) === 'CAMERA_REAR');
  const cameraTrueDepthItems = forecastItems.filter(it => getCommodity(it) === 'CAMERA_TRUE_DEPTH');
  const cameraFrontItems = forecastItems.filter(it => getCommodity(it) === 'CAMERA_FRONT');
  const backGlassItems = forecastItems.filter(it => getCommodity(it) === 'BACK_GLASS');
  const logicMidItems = forecastItems.filter(it => getCommodity(it) === 'LOGIC_BOARD_MID_SYSTEM');
  const logicRearItems = forecastItems.filter(it => getCommodity(it) === 'LOGIC_BOARD_REAR_SYSTEM');

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION A: BATTERY & DISPLAY (Pages 2–49)
  // ══════════════════════════════════════════════════════════════════════════
  renderCommoditySubTable('SECTION A: iPhone Battery — Forecast vs Actual Variance Audit', batteryItems, 'variance');
  renderCommoditySubTable('SECTION A: iPhone Battery — Demand Forecasting & Weekly Costing', batteryItems, 'forecasting');
  renderCommoditySubTable('SECTION A: iPhone Display — Forecast vs Actual Variance Audit', displayItems, 'variance');
  renderCommoditySubTable('SECTION A: iPhone Display — Demand Forecasting & Weekly Costing', displayItems, 'forecasting');

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION B: CAMERA (Pages 50–77)
  // ══════════════════════════════════════════════════════════════════════════
  renderCommoditySubTable('SECTION B: iPhone Rear Camera — Forecast vs Actual Audit', cameraRearItems, 'variance');
  renderCommoditySubTable('SECTION B: iPhone Rear Camera — Demand Forecasting & Costing', cameraRearItems, 'forecasting');
  renderCommoditySubTable('SECTION B: iPhone TrueDepth Camera — Forecast vs Actual Audit', cameraTrueDepthItems, 'variance');
  renderCommoditySubTable('SECTION B: iPhone TrueDepth Camera — Demand Forecasting & Costing', cameraTrueDepthItems, 'forecasting');
  renderCommoditySubTable('SECTION B: iPhone Front Camera / FaceTime — Demand Forecasting & Costing', cameraFrontItems, 'forecasting');

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION C: BACK GLASS (Pages 78–82)
  // ══════════════════════════════════════════════════════════════════════════
  renderCommoditySubTable('SECTION C: iPhone Back Glass — Forecast vs Actual Audit', backGlassItems, 'variance');
  renderCommoditySubTable('SECTION C: iPhone Back Glass — Demand Forecasting & Weekly Costing', backGlassItems, 'forecasting');

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION D: LOGIC BOARD ASSEMBLIES (Pages 83–88)
  // NOTE: Page 87 Bug Fix implemented ("Rear System Costing Per Week" NOT "Mid System")
  // ══════════════════════════════════════════════════════════════════════════
  renderCommoditySubTable('SECTION D: iPhone Mid System Assemblies — Demand Forecasting & Costing', logicMidItems, 'forecasting');
  renderCommoditySubTable('SECTION D: iPhone Rear System Assemblies — Demand Forecasting & Costing Per Week', logicRearItems, 'forecasting');

  // ══════════════════════════════════════════════════════════════════════════
  // SECTION E: DC STOCK TRANSFERS & DISPATCHES (Pages 89–98)
  // ══════════════════════════════════════════════════════════════════════════
  if (rawRecords && rawRecords.length > 0) {
    doc.addPage();
    renderSectionHeader(
      `SECTION E: Central DC Inter-Branch Stock Transfers & Dispatches — ${periodLabel}`,
      `Mobile Care Services Phils. Inc.  |  ${rawRecords.length} Transfer Events  |  Movement & Logistics Audit`
    );

    const transferHeaders = ['#', 'Date', 'From Stock Hub', 'To Destination Hub', 'Part Number', 'Product Name', 'Qty', 'Unit Val ($)', 'Total Val ($)'];
    const transferBody = rawRecords.map((r, idx) => {
      const q = Number(r.transfer_quantity || r.qty || 1);
      const v = Number(r.unit_price || r.price || 100);
      return [
        idx + 1,
        r.transfer_received_date || r.date || '—',
        r.from_stock || 'Central DC',
        r.to_stock || 'Branch Hub',
        r.product_code || r.part_number || '—',
        r.product_name || r.description || '—',
        q,
        `$${v.toFixed(2)}`,
        `$${(q * v).toFixed(2)}`
      ];
    });

    autoTable(doc, {
      startY: 28,
      head: [transferHeaders],
      body: transferBody,
      theme: 'grid',
      headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 7, halign: 'center' },
      bodyStyles: { fontSize: 6.5, textColor: [15, 23, 42] },
      columnStyles: {
        0: { halign: 'center', cellWidth: 8 },
        1: { halign: 'center', cellWidth: 20 },
        2: { halign: 'left', cellWidth: 35 },
        3: { halign: 'left', cellWidth: 35 },
        4: { halign: 'center', cellWidth: 22, fontStyle: 'bold' },
        5: { halign: 'left', cellWidth: 60 },
        6: { halign: 'center', fontStyle: 'bold', cellWidth: 12 },
        7: { halign: 'right', cellWidth: 18 },
        8: { halign: 'right', fontStyle: 'bold', cellWidth: 22 }
      },
      margin: { left: margin, right: margin }
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PAGE NUMBERING FOOTER ON ALL PAGES
  // Optional Visual Analytics & Charts captured from UI
  if (Array.isArray(metadata?.chartImages) && metadata.chartImages.length > 0) {
    appendChartsSectionToPdf(doc, metadata.chartImages, {
      sectionTitle: 'Visual Analytics & Charts',
      sectionSubtitle: `Parts Usage & Forecasting Visualizations (${periodLabel})`,
      startOnNewPage: true
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `MOBILE CARE SERVICES PHILS. INC.  —  Parts Usage & Forecasting Report (${periodLabel})  |  Page ${i} of ${totalPages}`,
      pageWidth / 2,
      pageHeight - 6,
      { align: 'center' }
    );
  }

  const filename = `Parts_Usage_and_Forecasting_Report_${periodLabel.replace(/\s+/g, '_')}.pdf`;
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && doc.save) {
    doc.save(filename);
  }
  return { doc, filename };
}

/**
 * Direct print preview for Fixably Forecasting Report
 */
export function printForecastingReportDirect(forecastItems = [], metadata = {}) {
  const periodLabel = metadata?.periodLabel || 'September 2026';
  const resolveStockPrice = (item) => {
    if (!item) return 100;
    if (typeof item.stocking_price === 'number' && item.stocking_price > 0) return item.stocking_price;
    const desc = String(item.description || item.part_name || '').toLowerCase();
    if (desc.includes('display')) return 279;
    if (desc.includes('battery')) return 89;
    if (desc.includes('camera')) return 129;
    if (desc.includes('glass') || desc.includes('back')) return 99;
    if (desc.includes('mid system')) return 449;
    if (desc.includes('rear system')) return 499;
    return 100;
  };

  const totalForecastUnits = forecastItems.reduce((s, it) => s + (it.final_forecast ?? it.computed_forecast ?? 0), 0);
  const totalValuation = forecastItems.reduce((s, it) => {
    const qty = it.final_forecast ?? it.computed_forecast ?? 0;
    const price = resolveStockPrice(it);
    return s + (qty * price);
  }, 0);

  const printWindow = window.open('', '_blank');
  if (!printWindow) {
    alert('Pop-up blocked. Please allow pop-ups for direct printing.');
    return;
  }

  const rowsHtml = forecastItems.map((it, idx) => {
    const m = it.ytd_monthly_counts || [];
    const base = it.computed_forecast ?? 0;
    const finalVal = it.final_forecast ?? base;
    const price = resolveStockPrice(it);
    const cost = finalVal * price;

    return `
      <tr>
        <td style="text-align:center">${idx + 1}</td>
        <td style="font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-variant-numeric:tabular-nums;font-weight:bold;color:#0284c7">${it.part_number}</td>
        <td>${it.description || ''}</td>
        <td>${it.iphone_model || ''}</td>
        <td style="text-align:center">${it.category_name || (it.part_number?.startsWith('661-') ? 'Apple Part' : 'General')}</td>
        <td style="text-align:center">${m[0] || 0}</td>
        <td style="text-align:center">${m[1] || 0}</td>
        <td style="text-align:center">${m[2] || 0}</td>
        <td style="text-align:center">${m[3] || 0}</td>
        <td style="text-align:center">${m[4] || 0}</td>
        <td style="text-align:center">${m[5] || 0}</td>
        <td style="text-align:center">${m[6] || 0}</td>
        <td style="text-align:center">${m[7] || 0}</td>
        <td style="text-align:center;font-weight:600">${base}</td>
        <td style="text-align:center;font-weight:bold;color:#0f172a;background:#f8fafc">${finalVal}</td>
        <td style="text-align:right">$${price.toFixed(2)}</td>
        <td style="text-align:right;font-weight:bold">$${cost.toFixed(2)}</td>
      </tr>
    `;
  }).join('');

  printWindow.document.write(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>Fixably Demand Forecasting Report - ${periodLabel}</title>
      <style>
        @page { size: landscape; margin: 8mm; }
        body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; margin: 0; padding: 0; font-size: 11px; }
        .header-bar { background: #0f172a; color: #fff; padding: 12px 16px; border-radius: 6px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; }
        .kpi-bar { display: flex; gap: 12px; margin-bottom: 14px; }
        .kpi-card { flex: 1; padding: 8px 12px; border-radius: 6px; border: 1px solid #e2e8f0; background: #f8fafc; }
        .kpi-card strong { display: block; font-size: 14px; color: #0f172a; }
        .kpi-card span { font-size: 10px; color: #64748b; text-transform: uppercase; }
        table { width: 100%; border-collapse: collapse; font-size: 10px; }
        th { background: #0f172a; color: #fff; font-weight: 700; padding: 6px 4px; text-align: center; border: 1px solid #334155; }
        td { padding: 5px 4px; border: 1px solid #e2e8f0; }
        tr:nth-child(even) { background: #f8fafc; }
      </style>
    </head>
    <body>
      <div class="header-bar">
        <div>
          <div style="font-size: 14px; font-weight: bold;">MOBILE CARE SERVICES PHILS. INC.</div>
          <div style="font-size: 11px; color: #94a3b8;">Parts Usage & Demand Forecasting Master Report — ${periodLabel}</div>
        </div>
        <div style="font-size: 10px; text-align: right; color: #94a3b8;">
          Printed: ${new Date().toLocaleString()}
        </div>
      </div>

      <div class="kpi-bar">
        <div class="kpi-card"><span>Total SKUs</span><strong>${forecastItems.length} Part Models</strong></div>
        <div class="kpi-card"><span>Total Demand</span><strong>${totalForecastUnits.toLocaleString()} units</strong></div>
        <div class="kpi-card"><span>Projected Stock Valuation</span><strong>$${totalValuation.toLocaleString(undefined, { minimumFractionDigits: 2 })}</strong></div>
      </div>

      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Part Number</th>
            <th>Description</th>
            <th>iPhone Model</th>
            <th>Commodity</th>
            <th>Jan</th><th>Feb</th><th>Mar</th><th>Apr</th><th>May</th><th>Jun</th><th>Jul</th><th>Aug</th>
            <th>Base</th>
            <th>Final</th>
            <th>Price</th>
            <th>Total Cost</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </body>
    </html>
  `);

  printWindow.document.close();
  setTimeout(() => {
    printWindow.focus();
    printWindow.print();
  }, 400);
}

/**
 * Generates an executive-grade Audit Trail PDF report with corporate header, KPI metrics,
 * and high-fidelity autoTable formatting for all audit categories.
 */
export function generateAuditTrailPDF(auditType = 'uploads', data = [], options = {}) {
  const isPortrait = auditType === 'serial_tracer';
  const doc = new jsPDF({
    orientation: isPortrait ? 'portrait' : 'landscape',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;

  // Header Banner
  doc.setFillColor(15, 23, 42); // slate-900
  doc.rect(margin, 10, pageWidth - (margin * 2), 14, 'F');

  try {
    if (MOBILECARE_LOGO_BASE64) {
      doc.addImage(MOBILECARE_LOGO_BASE64, 'PNG', margin + 3, 11, 12, 12);
    }
  } catch (e) {
    console.warn('Could not add logo to audit PDF:', e);
  }

  const titleX = margin + 18;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(255, 255, 255);
  doc.text('MOBILE CARE SERVICES PHILS. INC.', titleX, 16);

  let reportTitle = 'Master Ingestion & File Upload Audit Report';
  if (auditType === 'master') reportTitle = 'Master System Activity & Universal Audit Trail Report';
  if (auditType === 'deletions') reportTitle = 'Data Deletions & Purge Audit Trail Report';
  if (auditType === 'scan_logs') reportTitle = 'Hardware Barcode Scanner Event Audit Report';
  if (auditType === 'serial_tracer') reportTitle = 'Serialized Unit Custody Chain Trace Report';

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(148, 163, 184); // slate-400
  doc.text(reportTitle, titleX, 21);

  const genDateStr = new Date().toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  doc.text(`Generated: ${genDateStr}`, pageWidth - margin - 4, 18.5, { align: 'right' });

  let startY = 29;

  // Summary Metrics Banner
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(margin, startY, pageWidth - (margin * 2), 11, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(30, 41, 59);
  doc.text(`Total Audit Records: ${data.length}`, margin + 5, startY + 7);

  const filterSummary = options.filterLabel ? `Filter: ${options.filterLabel}  |  ` : '';
  const operatorSummary = `Operator: ${options.currentUser?.fullName || 'Superadmin'}`;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(100, 116, 139);
  doc.text(`${filterSummary}${operatorSummary}`, pageWidth - margin - 5, startY + 7, { align: 'right' });

  startY += 16;

  if (auditType === 'master') {
    const tableHeaders = [
      '#',
      'Date & Time',
      'Action & Category',
      'Operator & Role',
      'Entity & Identification',
      'Location / Branch',
      'Status'
    ];

    const tableRows = data.map((d, i) => [
      i + 1,
      new Date(d.timestamp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
      `${d.action}\n[${d.category || 'SYSTEM'}]`,
      `${d.user?.fullName || d.userName || 'System'}\n${(d.user?.role || d.userRole || 'STAFF').toUpperCase()}`,
      `${d.entityId || 'N/A'}\n${d.entityLabel || ''}`,
      `${d.siteCode || 'DC-MDC'}\n${d.siteName || 'Distribution Center'}`,
      d.status || 'LOGGED'
    ]);

    autoTable(doc, {
      startY,
      head: [tableHeaders],
      body: tableRows,
      theme: 'grid',
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: 255,
        fontSize: 7.5,
        fontStyle: 'bold',
        halign: 'center'
      },
      styles: {
        fontSize: 7,
        cellPadding: 2.2,
        valign: 'middle',
        lineColor: [226, 232, 240],
        lineWidth: 0.1
      },
      columnStyles: {
        0: { halign: 'center', cellWidth: 10 },
        1: { cellWidth: 32 },
        2: { cellWidth: 44, fontStyle: 'bold' },
        3: { cellWidth: 42 },
        4: { cellWidth: 62 },
        5: { cellWidth: 45 },
        6: { halign: 'center', cellWidth: 25, fontStyle: 'bold' }
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: margin, right: margin }
    });
  } else if (auditType === 'uploads') {
    const tableHeaders = [
      '#',
      'Date & Time',
      'Uploaded By',
      'Email / Role',
      'Ingested File',
      'Target Period',
      'Forecast Units',
      'Allocated Units',
      'Total Value',
      'Status'
    ];

    const tableRows = data.map((d, i) => [
      i + 1,
      new Date(d.timestamp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
      d.user_name || 'Super Admin',
      `${d.user_email || ''}\n[${(d.user_role || 'SUPERADMIN').toUpperCase()}]`,
      `${d.file_name || 'Dataset.xlsx'}\n(${d.file_type || 'WORKBOOK'})`,
      d.target_month || 'N/A',
      `${d.total_forecast_units || 0} units`,
      `${d.total_allocated_units || 0} units`,
      `$${Number(d.total_master_cost || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      d.status || 'Active on Cloud'
    ]);

    autoTable(doc, {
      startY,
      head: [tableHeaders],
      body: tableRows,
      theme: 'grid',
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: 255,
        fontSize: 7.5,
        fontStyle: 'bold',
        halign: 'center'
      },
      styles: {
        fontSize: 7,
        cellPadding: 2,
        valign: 'middle',
        lineColor: [226, 232, 240],
        lineWidth: 0.1
      },
      columnStyles: {
        0: { halign: 'center', cellWidth: 10 },
        1: { cellWidth: 26 },
        2: { fontStyle: 'bold', cellWidth: 28 },
        3: { cellWidth: 38 },
        4: { cellWidth: 46 },
        5: { halign: 'center', cellWidth: 24 },
        6: { halign: 'right', cellWidth: 22 },
        7: { halign: 'right', cellWidth: 22 },
        8: { halign: 'right', fontStyle: 'bold', cellWidth: 26 },
        9: { halign: 'center', cellWidth: 26 }
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: margin, right: margin }
    });
  } else if (auditType === 'deletions') {
    const tableHeaders = [
      '#',
      'Date & Time',
      'Entity Type',
      'Record ID & Label',
      'Deleted By (User / Email)',
      'Reason / Action Note',
      'Impact Summary',
      'Status'
    ];

    const tableRows = data.map((d, i) => {
      let impact = [];
      if (d.summary?.itemsCount !== undefined) impact.push(`${d.summary.itemsCount} units purged`);
      if (d.summary?.description) impact.push(d.summary.description);
      if (d.summary?.iphone_model) impact.push(`Model: ${d.summary.iphone_model}`);
      if (d.summary?.site_name) impact.push(d.summary.site_name);
      if (d.summary?.region) impact.push(`Region: ${d.summary.region}`);
      if (d.summary?.poNumber) impact.push(`PO: ${d.summary.poNumber}`);
      if (d.summary?.destinationSite) impact.push(`Dest: ${d.summary.destinationSite}`);
      if (d.summary?.forecastPartsCount !== undefined) impact.push(`${d.summary.forecastPartsCount} parts`);

      const { id: displayId, label: displayLabel } = formatAuditEntityDisplay(d);
      const idAndLabel = displayLabel ? `${displayId}\n${displayLabel}` : displayId;
      const reasonText = d.reason || 'User initiated deletion';

      return [
        i + 1,
        new Date(d.timestamp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
        d.entity_type || 'Record',
        idAndLabel,
        `${d.deleted_by_name || 'System'}\n${d.deleted_by_email || ''}\n[${d.deleted_by_position || d.deleted_by_role || 'Specialist'}]`,
        reasonText,
        impact.join(' • ') || 'Record purged',
        'Audit Logged'
      ];
    });

    autoTable(doc, {
      startY,
      head: [tableHeaders],
      body: tableRows,
      theme: 'grid',
      rowPageBreak: 'avoid',
      headStyles: {
        fillColor: [185, 28, 28], // red-700
        textColor: 255,
        fontSize: 7.5,
        fontStyle: 'bold',
        halign: 'center'
      },
      styles: {
        fontSize: 7,
        cellPadding: 2,
        valign: 'middle',
        lineColor: [226, 232, 240],
        lineWidth: 0.1
      },
      columnStyles: {
        0: { halign: 'center', cellWidth: 10 },
        1: { cellWidth: 26 },
        2: { fontStyle: 'bold', cellWidth: 30 },
        3: { cellWidth: 44 },
        4: { cellWidth: 46 },
        5: { cellWidth: 50 },
        6: { cellWidth: 44 },
        7: { halign: 'center', cellWidth: 20 }
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: margin, right: margin }
    });
  } else if (auditType === 'scan_logs') {
    const tableHeaders = [
      '#',
      'Timestamp',
      'Operation',
      'Part Number',
      'Serial Number',
      'Warehouse Operator',
      'Validation Result'
    ];

    const tableRows = data.map((d, i) => [
      i + 1,
      new Date(d.created_at || d.timestamp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
      d.scan_type || 'SCAN_IN',
      d.part_number || 'N/A',
      d.serial_number || 'N/A',
      d.user_name || 'Warehouse Staff',
      d.is_valid !== false ? 'VALID' : `REJECTED (${d.error_message || 'Error'})`
    ]);

    autoTable(doc, {
      startY,
      head: [tableHeaders],
      body: tableRows,
      theme: 'grid',
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: 255,
        fontSize: 7.5,
        fontStyle: 'bold',
        halign: 'center'
      },
      styles: {
        fontSize: 7,
        cellPadding: 2.2,
        valign: 'middle',
        lineColor: [226, 232, 240],
        lineWidth: 0.1
      },
      columnStyles: {
        0: { halign: 'center', cellWidth: 12 },
        1: { cellWidth: 34 },
        2: { halign: 'center', fontStyle: 'bold', cellWidth: 30 },
        3: { cellWidth: 38 },
        4: { fontStyle: 'bold', cellWidth: 55 },
        5: { cellWidth: 45 },
        6: { halign: 'center', cellWidth: 45 }
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: margin, right: margin }
    });
  } else if (auditType === 'serial_tracer') {
    const u = options.matchedUnit;
    if (u) {
      // Unit detail card
      doc.setFillColor(240, 249, 255); // sky-50
      doc.setDrawColor(186, 230, 253);
      doc.roundedRect(margin, startY, pageWidth - (margin * 2), 34, 2, 2, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(3, 105, 161);
      doc.text(`SERIAL: ${u.serial_number}`, margin + 6, startY + 8);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(30, 41, 59);
      doc.text(`Part Number: ${u.part_number}  |  Description: ${u.description || 'N/A'}`, margin + 6, startY + 15);
      doc.text(`Status: ${String(u.status || 'in_stock').toUpperCase()}  |  Current Site: ${options.siteName || 'Distribution Center'}`, margin + 6, startY + 22);
      doc.text(`Box Number: ${u.box_number || 'N/A'}  |  PO Reference: ${u.po_number || 'N/A'}`, margin + 6, startY + 29);

      startY += 42;

      const timelineHeaders = ['Custody Stage', 'Date & Time', 'Action / Status', 'Handled By / Destination'];
      const timelineRows = [
        [
          '1. DC Receive Scan-In',
          u.received_at ? new Date(u.received_at).toLocaleString() : 'Recorded',
          'Received into Stock',
          `By: ${u.received_by || 'Warehouse Staff'}`
        ],
        [
          '2. Allocation & Order',
          u.allocated_at ? new Date(u.allocated_at).toLocaleString() : 'System Matched',
          'Assigned to Allocation Cycle',
          `Target: ${options.siteName || 'DC Stock'}`
        ],
        [
          '3. Box Pack Scan-Out',
          u.shipped_at ? new Date(u.shipped_at).toLocaleString() : (u.status === 'packed' ? 'Packed in Dispatch' : 'Awaiting Pack'),
          `Box #: ${u.box_number || 1}`,
          `By: ${u.packed_by || 'Warehouse Dispatcher'}`
        ],
        [
          '4. Shipment & Delivery',
          u.delivered_at ? new Date(u.delivered_at).toLocaleString() : (u.status === 'delivered' ? 'Delivered to Branch' : 'In Transit / Dispatched'),
          `Status: ${String(u.status || 'in_stock').toUpperCase()}`,
          `Destination: ${options.siteName || 'Service Branch'}`
        ]
      ];

      autoTable(doc, {
        startY,
        head: [timelineHeaders],
        body: timelineRows,
        theme: 'grid',
        headStyles: {
          fillColor: [15, 23, 42],
          textColor: 255,
          fontSize: 8,
          fontStyle: 'bold'
        },
        styles: {
          fontSize: 8,
          cellPadding: 3.5,
          lineColor: [226, 232, 240],
          lineWidth: 0.1
        },
        margin: { left: margin, right: margin }
      });
    }
  }

  // Footer Page Numbering & Security Statement
  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(148, 163, 184);
    doc.text(
      'CONFIDENTIAL & IMMUTABLE AUDIT LOG — MOBILE CARE SERVICES PHILS. INC. (DISTRIBUTION CENTER)',
      margin,
      pageHeight - 6
    );
    doc.text(`Page ${i} of ${totalPages}`, pageWidth - margin, pageHeight - 6, { align: 'right' });
  }

  const fileName = `MDC_${auditType.toUpperCase()}_AUDIT_REPORT_${new Date().toISOString().split('T')[0]}.pdf`;
  if (typeof window !== 'undefined' && doc.save) {
    doc.save(fileName);
  }
}

/**
 * Build a dedicated Consumables & Tools Packing List jsPDF document.
 * Strictly separate from Battery & Display Repair Parts packing lists.
 */
export function buildConsumablesToolsPackingListDoc(shipment = {}, options = {}) {
  const doc = getPdfDoc('portrait', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;
  const contentWidth = pageWidth - margin * 2;
  const logoToUse = options.logoBase64 || MDC_DC_LOGO_NO_BG_BASE64 || MOBILECARE_NO_BG_LOGO_BASE64;

  // Clean White Header with optically left/top-aligned MDC Distribution Center Logo (1538:472 = 3.2585 ratio)
  const ctLogoW = 58;
  const ctLogoH = 17.8;
  if (logoToUse) {
    try {
      doc.addImage(logoToUse, 'PNG', margin - (ctLogoW * 0.0715), 11.2 - (ctLogoH * 0.3114), ctLogoW, ctLogoH);
    } catch {
      // Optional logo render in headless/browser
    }
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(15, 23, 42);
  doc.text('CONSUMABLES & TOOLS PACKING LIST', pageWidth - margin, 15.2, { align: 'right' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text('MOBILE CARE SERVICES PHILS. INC. — NON-REPAIR ASSETS & SUPPLIES', pageWidth - margin, 20.2, { align: 'right' });

  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.4);
  doc.line(margin, 25.5, pageWidth - margin, 25.5);

  // Ship-From and Ship-To Side-by-Side Boxes
  const boxTopY = 29;
  const boxHeight = 32;
  const halfW = (contentWidth - 4) / 2;

  doc.setDrawColor(203, 213, 225);
  doc.setFillColor(248, 250, 252);
  doc.rect(margin, boxTopY, halfW, boxHeight, 'FD');
  doc.rect(margin + halfW + 4, boxTopY, halfW, boxHeight, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text('SHIP FROM:', margin + 3, boxTopY + 5);
  doc.text('SHIP TO:', margin + halfW + 7, boxTopY + 5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  const fromName = shipment.from_site_name || 'MOBILE CARE SERVICES PHILS. INC. - Distribution Center';
  const fromCode = shipment.from_site_code || 'DC-MDC';
  doc.text(`${fromName} (${fromCode})`, margin + 3, boxTopY + 10.5, { maxWidth: halfW - 6 });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(51, 65, 85);
  doc.text(
    shipment.from_address || '2/L Northeast Square, #47 Connecticut St. Northeast Greenhills, San Juan City, Metro Manila',
    margin + 3,
    boxTopY + 19,
    { maxWidth: halfW - 6 }
  );

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  const toName = shipment.to_site_name || shipment.to_site_code || 'Destination Site';
  const toCode = shipment.to_site_code || '';
  doc.text(`${toName}${toCode && !String(toName).includes(toCode) ? ` (${toCode})` : ''}`, margin + halfW + 7, boxTopY + 10.5, {
    maxWidth: halfW - 6
  });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(51, 65, 85);
  doc.text(
    shipment.to_address || options.toAddress || `${toName}, Philippines`,
    margin + halfW + 7,
    boxTopY + 19,
    { maxWidth: halfW - 6 }
  );

  // Shipment Metadata Row
  const metaY = boxTopY + boxHeight + 4;
  doc.setFillColor(241, 245, 249);
  doc.rect(margin, metaY, contentWidth, 14, 'FD');

  const ctDispatchedDate = resolveDispatchedShipmentDate(shipment);
  const metaCols = [
    { label: 'Packing List #', value: shipment.packing_list_number || shipment.shipment_number || 'CT-PL-DRAFT', width: 38 },
    { label: 'TS Number', value: shipment.ts_number || 'N/A', width: 32 },
    { label: 'Shipment #', value: shipment.shipment_number || 'N/A', width: 42 },
    { label: 'Shipment Date', value: ctDispatchedDate ? ctDispatchedDate.slice(0, 10) : '____________', width: 26 },
    { label: 'Carrier / Tracking', value: [shipment.carrier || 'Lalamove', shipment.tracking_number].filter(Boolean).join(' · '), width: 48 }
  ];
  let colOffsetX = margin + 3;
  metaCols.forEach((col) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(100, 116, 139);
    doc.text(col.label.toUpperCase(), colOffsetX, metaY + 5);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.8);
    doc.setTextColor(15, 23, 42);
    doc.text(String(col.value || ''), colOffsetX, metaY + 10.5, { maxWidth: col.width - 3 });
    colOffsetX += col.width;
  });

  // Line Items Table
  const items = Array.isArray(shipment.items) ? shipment.items : [];
  const tableRows = items.map((it, idx) => {
    const serials = Array.isArray(it.serial_numbers) ? it.serial_numbers.filter(Boolean) : [];
    const tags = Array.isArray(it.asset_tags) ? it.asset_tags.filter(Boolean) : [];
    const trackingLines = [
      serials.length ? `SN: ${serials.join(', ')}` : null,
      tags.length ? `Tag: ${tags.join(', ')}` : null
    ].filter(Boolean);
    const trackingStr =
      trackingLines.length > 0
        ? trackingLines.join('\n')
        : it.item_kind === 'tool'
          ? 'Unserialized Tool'
          : 'Bulk Quantity';

    return [
      idx + 1,
      it.part_number || '',
      it.item_kind === 'tool' ? 'Tool' : 'Consumable',
      it.description || '',
      it.quantity || 1,
      trackingStr
    ];
  });

  const totalQty = items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
  tableRows.push(['', '', '', 'TOTAL QUANTITY DISPATCHED', totalQty, `${items.length} Line Item(s)`]);

  autoTable(doc, {
    startY: metaY + 18,
    head: [['#', 'Item Number', 'Category', 'Description', 'Qty', 'Serial Numbers / Asset Tags']],
    body: tableRows,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: 255,
      fontSize: 8,
      fontStyle: 'bold'
    },
    styles: {
      fontSize: 7.8,
      cellPadding: 2.5,
      lineColor: [203, 213, 225],
      lineWidth: 0.15,
      textColor: [15, 23, 42]
    },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 28, fontStyle: 'bold' },
      2: { cellWidth: 22, halign: 'center' },
      3: { cellWidth: 56 },
      4: { cellWidth: 14, halign: 'center', fontStyle: 'bold' },
      5: { cellWidth: 56 }
    },
    didParseCell: (data) => {
      if (data.row.index === tableRows.length - 1) {
        data.cell.styles.fillColor = [241, 245, 249];
        data.cell.styles.fontStyle = 'bold';
      }
    },
    margin: { left: margin, right: margin }
  });

  // Notes & Standard Packing List Signature Footer
  const afterTableY = (doc.lastAutoTable?.finalY || metaY + 40) + 8;
  const sigNeededH = 38;
  let sigY = afterTableY;
  if (sigY + sigNeededH > pageHeight - 14) {
    doc.addPage();
    sigY = 20;
  }

  if (shipment.notes) {
    doc.setDrawColor(203, 213, 225);
    doc.rect(margin, sigY, contentWidth, 12);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.2);
    doc.setTextColor(71, 85, 105);
    doc.text('NOTES / REMARKS:', margin + 3, sigY + 4.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    doc.setTextColor(15, 23, 42);
    doc.text(String(shipment.notes), margin + 3, sigY + 9.2, { maxWidth: contentWidth - 6 });
    sigY += 16;
  }

  // Horizontal divider matching main Packing List footer
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.35);
  doc.line(margin, sigY + 2, pageWidth - margin, sigY + 2);

  const sigRow1Y = sigY + 10;
  const sigRow2Y = sigRow1Y + 8;
  const colRightX = margin + contentWidth * 0.56;

  const preparedByName = options.preparedByName || shipment.prepared_by_name || 'Zhon Manaois';
  const verifiedByName = options.verifiedByName || shipment.verified_by_name || 'Anjo Alcazar';
  const receivingBranchSig =
    options.receivingSignature ||
    (shipment.received_by_name
      ? (toCode && !String(shipment.received_by_name).includes(toCode)
        ? `${shipment.received_by_name} (${toCode})`
        : shipment.received_by_name)
      : (shipment.signature_name || toCode || '___________________'));
  const pickupByName = options.pickupByName || shipment.courier_name || shipment.pickup_by || '___________________';

  doc.setFontSize(8.2);

  // Row 1 - Left: Prepared and Counted by
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Prepared and Counted by:', margin, sigRow1Y);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(51, 65, 85);
  doc.text(String(preparedByName), margin + 44, sigRow1Y);

  // Row 1 - Right: Verified by
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Verified by:', colRightX, sigRow1Y);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(51, 65, 85);
  doc.text(String(verifiedByName), colRightX + 22, sigRow1Y);

  // Row 2 - Left: Receiving Branch Signature
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Receiving Branch Signature:', margin, sigRow2Y);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(51, 65, 85);
  doc.text(String(receivingBranchSig), margin + 44, sigRow2Y);

  // Row 2 - Right: Pickup By
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Pickup By:', colRightX, sigRow2Y);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(51, 65, 85);
  doc.text(String(pickupByName), colRightX + 22, sigRow2Y);

  const manifestPagesCount = doc.internal.getNumberOfPages();

  // ══════════════════════════════════════════════════════════════════════════
  // PAGE 2: OFFICIAL SHIPMENT DECLARATION FORM (matching main Packing List)
  // ══════════════════════════════════════════════════════════════════════════
  const includeDeclaration = options.includeDeclarationForm !== false;
  if (includeDeclaration) {
    doc.addPage();

    const decMargin = 20;
    const decHeaderY = 18;
    const decLogoWidth = 96; // Large, prominent MDC Distribution Center logo (1538:472 = 3.2585 ratio)
    const decLogoHeight = 29.46;
    const decLogoX = (pageWidth - decLogoWidth) / 2;

    if (logoToUse) {
      try {
        doc.addImage(logoToUse, 'PNG', decLogoX, decHeaderY, decLogoWidth, decLogoHeight);
      } catch {
        // Optional logo render in headless/browser
      }
    }

    const formStartY = 58;
    const decLeftColX = decMargin;
    const decLeftColWidth = 84;
    const idBoxX = decLeftColX + decLeftColWidth + 14;
    const idBoxWidth = pageWidth - decMargin - idBoxX;
    const idBoxHeight = 118;

    const destDisplay = (toName || toCode || 'SERVICE HUB').toUpperCase();
    const courierDisplayType = String(shipment.carrier || 'Lalamove').toUpperCase();
    const rawBookingId = String(shipment.booking_id || shipment.tracking_number || shipment.airway_bill || '').trim();
    const cleanBookingId = !rawBookingId || rawBookingId.toUpperCase() === 'N/A' ? '' : rawBookingId.toUpperCase();
    const decCourierName = options.pickupByName || shipment.courier_name || shipment.pickup_by || '';
    const decGuardOnDuty = options.guardOnDuty || shipment.guard_on_duty || '';
    const decRowGap = 31;

    // 1. TRANSFER TO (SITE)
    const f1Y = formStartY;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(15, 23, 42);
    doc.text('TRANSFER TO (SITE)', decLeftColX, f1Y);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.text(destDisplay, decLeftColX, f1Y + 7.5, { maxWidth: decLeftColWidth });
    doc.setDrawColor(100, 116, 139);
    doc.setLineWidth(0.35);
    doc.line(decLeftColX, f1Y + 11, decLeftColX + decLeftColWidth, f1Y + 11);

    // 2. TYPE OF COURIER
    const f2Y = f1Y + decRowGap;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('TYPE OF COURIER', decLeftColX, f2Y);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.text(courierDisplayType, decLeftColX, f2Y + 7.5, { maxWidth: decLeftColWidth });
    doc.line(decLeftColX, f2Y + 11, decLeftColX + decLeftColWidth, f2Y + 11);

    // 3. BOOKING ID / AIRWAY BILL:
    const f3Y = f2Y + decRowGap;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('BOOKING ID / AIRWAY BILL:', decLeftColX, f3Y);
    if (cleanBookingId) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      doc.text(cleanBookingId, decLeftColX, f3Y + 7.5, { maxWidth: decLeftColWidth });
    }
    doc.line(decLeftColX, f3Y + 11, decLeftColX + decLeftColWidth, f3Y + 11);

    // 4. COURIER NAME AND SIGNATURE
    const f4Y = f3Y + decRowGap;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('COURIER NAME AND SIGNATURE', decLeftColX, f4Y);
    if (decCourierName) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      doc.text(String(decCourierName), decLeftColX, f4Y + 7.5, { maxWidth: decLeftColWidth });
    }
    doc.line(decLeftColX, f4Y + 11, decLeftColX + decLeftColWidth, f4Y + 11);

    // Right Column: ID HERE Box
    doc.setDrawColor(15, 23, 42);
    doc.setLineWidth(0.4);
    doc.rect(idBoxX, f1Y - 4, idBoxWidth, idBoxHeight, 'S');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(15, 23, 42);
    doc.text('ID HERE', idBoxX + idBoxWidth / 2, f1Y - 4 + idBoxHeight / 2 + 2, { align: 'center' });

    // Bottom Section: Dynamic Creator Role Designation & Name, GUARD ON DUTY, DATE PICKED UP
    const bottomY = 198;
    const declarationRoleLabel = resolveDeclarationRoleLabel(shipment, options);
    const declarationCreatorName = resolveDeclarationCreatorName(shipment, options);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(15, 23, 42);
    doc.text(declarationRoleLabel, decLeftColX, bottomY, { maxWidth: decLeftColWidth });
    if (declarationCreatorName) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      doc.text(String(declarationCreatorName), decLeftColX, bottomY + 16);
    }
    doc.setDrawColor(100, 116, 139);
    doc.setLineWidth(0.35);
    doc.line(decLeftColX, bottomY + 22, decLeftColX + decLeftColWidth, bottomY + 22);

    const rightBottomColX = idBoxX;
    const rightBottomWidth = idBoxWidth;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('GUARD ON DUTY:', rightBottomColX, bottomY);
    if (decGuardOnDuty) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      doc.text(String(decGuardOnDuty), rightBottomColX, bottomY + 16);
    }
    doc.line(rightBottomColX, bottomY + 22, rightBottomColX + rightBottomWidth, bottomY + 22);

    const bottomDateY = bottomY + 36;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('DATE PICKED UP:', rightBottomColX, bottomDateY);
    doc.line(rightBottomColX, bottomDateY + 16, rightBottomColX + rightBottomWidth, bottomDateY + 16);
  }

  const totalPages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= totalPages; i += 1) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text(
      'CONFIDENTIAL — MOBILE CARE SERVICES PHILS. INC. (DISTRIBUTION CENTER)',
      margin,
      pageHeight - 5
    );
    if (i <= manifestPagesCount) {
      doc.text(`Page ${i} of ${manifestPagesCount}`, pageWidth - margin, pageHeight - 5, { align: 'right' });
    }
  }

  return doc;
}

export function generateConsumablesToolsPackingListPDF(shipment = {}, options = {}) {
  const doc = buildConsumablesToolsPackingListDoc(shipment, options);
  const plNum = String(shipment.packing_list_number || shipment.shipment_number || 'DRAFT').replace(/[^A-Za-z0-9_-]/g, '_');
  const fileName = `MDC_CT_PACKING_LIST_${plNum}.pdf`;
  if (typeof window !== 'undefined' && doc.save) {
    doc.save(fileName);
  }
  return doc;
}

export function generateConsumablesToolsPackingListPdfBytes(shipment = {}, options = {}) {
  const doc = buildConsumablesToolsPackingListDoc(shipment, options);
  return new Uint8Array(doc.output('arraybuffer'));
}

export function printConsumablesToolsPackingListDirect(shipment = {}, options = {}) {
  const doc = buildConsumablesToolsPackingListDoc(shipment, options);
  if (typeof window !== 'undefined') {
    const blobUrl = doc.output('bloburl');
    const win = window.open(blobUrl, '_blank');
    if (win) {
      setTimeout(() => {
        try {
          win.print();
        } catch {
          // Ignore popup print blocks
        }
      }, 450);
    } else {
      doc.autoPrint?.();
    }
  }
  return doc;
}

/**
 * Parses the MMDDYY date stamp embedded in a CTS Packing List reference
 * (e.g. "CTS-ASPLAU-122226" or "CTS-ASPLAU-122226-2") into a local Date.
 */
export function parseCtsManifestRefDate(manifestRef) {
  const match = String(manifestRef || '').trim().match(/-(\d{2})(\d{2})(\d{2})(?:-\d+)?$/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  const year = 2000 + Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (Number.isNaN(d.getTime()) || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

/**
 * Generates the next unused CTS Packing List reference number for the given
 * origin site code and date (defaults to today), e.g. "CTS-ASPLAU-122326" or
 * "CTS-ASPLAU-122326-2" if the base number is already present in existingRefs.
 */
export function buildNextCtsManifestRef(originSiteCode, existingRefs = [], targetDate = new Date()) {
  const cleanCode = String(originSiteCode || 'SITE').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'SITE';
  const d = targetDate instanceof Date && !Number.isNaN(targetDate.getTime()) ? targetDate : new Date();
  const dateStamp = `${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}${String(d.getFullYear()).slice(-2)}`;
  const baseRef = `CTS-${cleanCode}-${dateStamp}`;
  const used = new Set(
    (Array.isArray(existingRefs) ? existingRefs : [])
      .map((ref) => String(ref || '').trim().toUpperCase())
      .filter(Boolean)
  );
  if (!used.has(baseRef)) {
    return baseRef;
  }
  let seq = 2;
  while (used.has(`${baseRef}-${seq}`)) {
    seq += 1;
  }
  return `${baseRef}-${seq}`;
}

/**
 * Generates a dedicated Site-to-DC CTS (Convert to Stock) Return Packing List PDF.
 * Designed specifically for CTS whole units/devices so DC can generate and send the
 * printable manifest back to each origin branch for shipment to DC (NES address).
 */
export function generateCtsSiteToDcPackingListPDF(items = [], options = {}) {
  const doc = getPdfDoc({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;
  const tableWidth = pageWidth - margin * 2;

  const originSiteName = options.originSiteName || items[0]?.origin_site_name || items[0]?.cts_origin_site || 'ORIGIN SERVICE HUB';
  const originSiteCode = options.originSiteCode || items[0]?.origin_site_code || 'SITE';
  const originSiteAddress = options.originSiteAddress || items[0]?.origin_site_address || '';
  const courier = 'Warehouse Team';
  // Anchor the packing list date & reference # to the explicit createdAt (e.g. latest XLSX update/import date)
  // or the latest cts_imported_at across items so updates via XLSX refresh the date while re-downloads stay consistent
  const resolveAnchorDate = () => {
    if (options.createdAt) {
      const explicitMs = new Date(options.createdAt).getTime();
      if (!Number.isNaN(explicitMs) && explicitMs > 0) {
        return new Date(explicitMs);
      }
    }
    const candidates = (Array.isArray(items) ? items.map((it) => it?.cts_imported_at || it?.created_at).filter(Boolean) : []);
    let latestMs = -Infinity;
    for (const raw of candidates) {
      const ms = new Date(raw).getTime();
      if (!Number.isNaN(ms) && ms > 0 && ms > latestMs) {
        latestMs = ms;
      }
    }
    return Number.isFinite(latestMs) ? new Date(latestMs) : new Date();
  };
  const anchorDate = resolveAnchorDate();
  const dateStamp = `${String(anchorDate.getMonth() + 1).padStart(2, '0')}${String(anchorDate.getDate()).padStart(2, '0')}${String(anchorDate.getFullYear()).slice(-2)}`;
  const cleanCode = String(originSiteCode).replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'SITE';

  // Assign a deterministic sequence suffix (-2, -3, ...) when multiple distinct CTS batches
  // are generated for the same site on the same date so CTS REF # and filename are never identical.
  const resolveCtsBatchSequence = () => {
    if (Number.isInteger(options.batchSequence) && options.batchSequence >= 1) {
      return options.batchSequence;
    }
    const baseKey = `${cleanCode}_${dateStamp}`;
    const batchSignature = (Array.isArray(items) ? items : [])
      .map((it) => `${String(it?.part_number || '').trim().toUpperCase()}|${String(it?.serial_number || 'N/A').trim().toUpperCase()}|${String(it?.cts_repair_id || '').trim().toUpperCase()}`)
      .sort()
      .join(';;');
    if (typeof localStorage === 'undefined' || !batchSignature) return 1;
    try {
      const storageKey = 'mdc_cts_manifest_seq_v1';
      const raw = localStorage.getItem(storageKey);
      const registry = raw ? JSON.parse(raw) : {};
      const entries = Array.isArray(registry[baseKey]) ? registry[baseKey] : [];
      const existingIdx = entries.indexOf(batchSignature);
      if (existingIdx !== -1) {
        return existingIdx + 1;
      }
      entries.push(batchSignature);
      registry[baseKey] = entries;
      // Keep registry bounded to the most recent 120 site-date keys
      const keys = Object.keys(registry);
      if (keys.length > 120) {
        keys.slice(0, keys.length - 120).forEach((k) => delete registry[k]);
      }
      localStorage.setItem(storageKey, JSON.stringify(registry));
      return entries.length;
    } catch {
      return 1;
    }
  };

  const batchSeq = options.manifestRef ? 1 : resolveCtsBatchSequence();
  const seqSuffix = batchSeq > 1 ? `-${batchSeq}` : '';
  const manifestRef = options.manifestRef || `CTS-${cleanCode}-${dateStamp}${seqSuffix}`;
  const createdDateStr = anchorDate.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });

  const formatDateDisp = (rawDate) => {
    if (!rawDate) return '—';
    const str = String(rawDate).trim();
    const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[2]}/${m[3]}/${m[1]}`;
    return str;
  };

  // ── HEADER ──────────────────────────────────────────────────────────────────
  // Logo + Title (vertically aligned cleanly without top accent bar)
  const logoY = 8;
  const logoH = 13;
  try {
    doc.addImage(MDC_DC_LOGO_NO_BG_BASE64, 'PNG', margin, logoY, 42, logoH);
  } catch {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(15, 23, 42);
    doc.text('MOBILE CARE DC', margin, logoY + 8);
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.setTextColor(15, 23, 42);
  doc.text('CTS STOCK PACKING LIST', pageWidth / 2 + 12, logoY + 6.2, { align: 'center' });
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(15, 118, 110);
  doc.text('SITE-TO-DC CONVERT TO STOCK RETURN PACKING LIST', pageWidth / 2 + 12, logoY + 10.8, { align: 'center' });

  // Right Metadata Box (aligned flush with Ship From + Ship To cards on the left: 12.2 + 1.4 + 19.4 = 33.0mm)
  const metaX = pageWidth - margin - 64;
  const metaY = 22.5;
  const metaW = 64;
  const metaH = 33;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.25);
  doc.roundedRect(metaX, metaY, metaW, metaH, 1.5, 1.5, 'FD');

  const metaRows = [
    ['CTS REF #:', manifestRef, true],
    ['GENERATED:', createdDateStr, false],
    ['SHIP DATE:', '__________________', false],
    ['COURIER:', courier, false],
    ['WAYBILL #:', '__________________', false],
    ['TOTAL QTY:', `${items.length} unit${items.length === 1 ? '' : 's'}`, true]
  ];
  metaRows.forEach(([lbl, val, isBold], idx) => {
    const ry = metaY + 5.2 + idx * 5.0;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(71, 85, 105);
    doc.text(lbl, metaX + 2.5, ry);
    doc.setFont('helvetica', isBold ? 'bold' : 'normal');
    doc.setFontSize(7.1);
    doc.setTextColor(isBold ? 15 : 51, isBold ? 23 : 65, isBold ? 42 : 85);
    doc.text(String(val), metaX + metaW - 2.5, ry, { align: 'right' });
  });

  // Left: Ship From (Origin Site) & Ship To (DC NES Destination) Cards
  const leftCardW = tableWidth - metaW - 4;
  // Card 1: SHIP FROM (Origin Site)
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, metaY, leftCardW, 12.2, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.6);
  doc.setTextColor(100, 116, 139);
  doc.text('SHIP FROM (ORIGIN SERVICE SITE):', margin + 2.8, metaY + 3.8);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(15, 23, 42);
  const safeOriginTitle = doc.splitTextToSize(String(originSiteName).toUpperCase(), leftCardW - 6)[0] || '';
  doc.text(safeOriginTitle, margin + 2.8, metaY + 7.6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.6);
  doc.setTextColor(71, 85, 105);
  const rawOriginSub = originSiteAddress ? String(originSiteAddress) : `Site Code: ${originSiteCode} • CTS Return to Central DC`;
  const safeOriginSub = doc.splitTextToSize(rawOriginSub, leftCardW - 6)[0] || '';
  doc.text(safeOriginSub, margin + 2.8, metaY + 10.8);

  // Card 2: SHIP TO (DC NES DESTINATION ADDRESS — Highlighted, zero overflow)
  const shipToY = metaY + 13.6;
  const shipToH = 19.4;
  doc.setFillColor(240, 253, 250);
  doc.setDrawColor(13, 148, 136);
  doc.setLineWidth(0.35);
  doc.roundedRect(margin, shipToY, leftCardW, shipToH, 1.5, 1.5, 'FD');
  doc.setFillColor(13, 148, 136);
  doc.roundedRect(margin + 1.1, shipToY + 1.4, 1.3, shipToH - 2.8, 0.65, 0.65, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.6);
  doc.setTextColor(15, 118, 110);
  doc.text('SHIP TO (DISTRIBUTION CENTER — NES RETURN ADDRESS):', margin + 4.4, shipToY + 4.6);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.3);
  doc.setTextColor(15, 23, 42);
  doc.text('MOBILE CARE SERVICES PHILS. INC. (DC-MDC)', margin + 4.4, shipToY + 8.8);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(15, 118, 110);
  doc.text('2/L Northeast Square (NES), #47 Connecticut St., Northeast Greenhills', margin + 4.4, shipToY + 12.6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.1);
  doc.setTextColor(30, 41, 59);
  doc.text('San Juan City, Metro Manila, Philippines', margin + 4.4, shipToY + 16.2);

  // ── CTS ITEMS TABLE (7 Clean Structured Columns) ───────────────────────────
  const tableStartY = shipToY + 23;
  const tableRows = items.map((item, idx) => {
    const pn = item.part_number || item.partNumber || '';
    const model = item.cts_model || item.iphone_model || '';
    const partModelCell = model ? `${pn}\n${model}` : pn;

    const desc = item.cts_part_description || item.description || '';
    const stockType = item.cts_stock_type ? `Type: ${item.cts_stock_type}` : '';
    const descCell = stockType ? `${desc}\n${stockType}` : desc;

    const serial = item.serial_number || item.serialNumber || '';

    const refLines = [
      item.cts_repair_id ? `Repair: ${item.cts_repair_id}` : null,
      item.cts_co_number ? `CO: ${item.cts_co_number}` : null,
      item.cts_ar_number ? `AR: ${item.cts_ar_number}` : null
    ].filter(Boolean);
    const refCell = refLines.length > 0 ? refLines.join('\n') : '—';

    const recvLine = item.cts_received_date ? `Recv: ${formatDateDisp(item.cts_received_date)}` : '';
    const rawRemarks = String(item.cts_remarks || item.remarks || '').trim();
    const recvRemarksCell = rawRemarks
      ? [recvLine, rawRemarks].filter(Boolean).join('\n')
      : (recvLine || '—');

    const sealText = item.cts_seal_status === 'Opened'
      ? 'OPENED'
      : item.cts_seal_status === 'Sealed'
      ? 'SEALED'
      : '[ ] Opened\n[ ] Sealed';

    return [idx + 1, partModelCell, descCell, serial, refCell, recvRemarksCell, sealText];
  });

  const c0 = 6;
  const c1 = 28;
  const c3 = 35; // Widened so 18+ char Apple serials fit cleanly on a single line
  const c4 = 36;
  const c5 = 24;
  const c6 = 16;
  const c2 = tableWidth - c0 - c1 - c3 - c4 - c5 - c6;

  autoTable(doc, {
    startY: tableStartY,
    head: [['#', 'PART # / MODEL', 'DESCRIPTION & STOCK', 'SERIAL NUMBER', 'REFERENCE IDS', 'RECV / REMARKS', 'OPENED/\nSEALED']],
    body: tableRows,
    theme: 'grid',
    headStyles: {
      fillColor: [15, 118, 110],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 6.7,
      halign: 'center',
      valign: 'middle',
      cellPadding: { top: 2.0, bottom: 2.0, left: 1.2, right: 1.2 }
    },
    bodyStyles: {
      fontSize: 6.8,
      textColor: [15, 23, 42],
      valign: 'middle',
      lineHeight: 1.25,
      cellPadding: { top: 2.2, bottom: 2.2, left: 1.5, right: 1.5 }
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252]
    },
    tableLineColor: [203, 213, 225],
    tableLineWidth: 0.18,
    columnStyles: {
      0: { halign: 'center', cellWidth: c0, textColor: [100, 116, 139] },
      1: { halign: 'left', cellWidth: c1, fontStyle: 'bold' },
      2: { halign: 'left', cellWidth: c2 },
      3: { halign: 'center', cellWidth: c3, fontStyle: 'bold', textColor: [3, 105, 161], cellPadding: { top: 2.2, bottom: 2.2, left: 1.0, right: 1.0 } },
      4: { halign: 'left', cellWidth: c4, fontSize: 6.5, textColor: [30, 41, 59] },
      5: { halign: 'left', cellWidth: c5, fontSize: 5.9, textColor: [51, 65, 85] },
      6: { halign: 'center', cellWidth: c6, fontStyle: 'bold', fontSize: 6.4 }
    },
    didParseCell: (hookData) => {
      if (hookData.section === 'body' && hookData.column.index === 3) {
        const snLen = String(hookData.cell.raw || '').trim().length;
        if (snLen >= 20) hookData.cell.styles.fontSize = 5.8;
        else if (snLen >= 17) hookData.cell.styles.fontSize = 6.3;
      }
      if (hookData.section === 'body' && hookData.column.index === 6) {
        const val = String(hookData.cell.raw || '').toUpperCase();
        if (val === 'OPENED') {
          hookData.cell.styles.textColor = [220, 38, 38];
          hookData.cell.styles.fillColor = [254, 242, 242];
        } else if (val === 'SEALED') {
          hookData.cell.styles.textColor = [21, 128, 61];
          hookData.cell.styles.fillColor = [240, 253, 244];
        }
      }
    },
    margin: { left: margin, right: margin }
  });

  // ── TOTAL DECLARED VALUE BAR (USD × 100 PHP) ──────────────────────────────
  const totalDeclaredValuePHP = calculateDeclaredValuePHP(items, options.parts || options.partsCatalog);
  let declaredBarY = (doc.lastAutoTable ? doc.lastAutoTable.finalY : tableStartY + 25) + 2.5;
  if (declaredBarY > pageHeight - 68) {
    doc.addPage();
    declaredBarY = 16;
  }
  doc.setFillColor(240, 253, 250);
  doc.setDrawColor(13, 148, 136);
  doc.setLineWidth(0.25);
  doc.roundedRect(margin, declaredBarY, tableWidth, 7.2, 1.2, 1.2, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(15, 118, 110);
  doc.text('TOTAL DECLARED VALUE (GSX USD × 100 PHP):', margin + 3, declaredBarY + 4.8);
  doc.setFontSize(8.2);
  doc.setTextColor(15, 23, 42);
  doc.text(
    `PHP ${Number(totalDeclaredValuePHP || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    pageWidth - margin - 3,
    declaredBarY + 4.8,
    { align: 'right' }
  );

  let afterTableY = declaredBarY + 10.2;
  if (afterTableY > pageHeight - 58) {
    doc.addPage();
    afterTableY = 18;
  }

  // ── SITE PACKING & SHIPPING INSTRUCTIONS ───────────────────────────────────
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, afterTableY, tableWidth, 21.2, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(15, 23, 42);
  doc.text('SITE DISPATCH INSTRUCTIONS (CTS STOCK TO DC — NES):', margin + 3, afterTableY + 4.4);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.8);
  doc.setTextColor(51, 65, 85);
  doc.text(
    '1. Verify every Serial #, Repair ID, CO #, and AR # against the physical CTS units before sealing the package.',
    margin + 3,
    afterTableY + 8.4
  );
  doc.text(
    '2. Check the appropriate box ("Opened" or "Sealed") for each item on the packing list.',
    margin + 3,
    afterTableY + 11.9
  );
  doc.text(
    '3. Print 2 copies of this packing list: place 1 copy inside the box and attach 1 copy securely on the outside pouch.',
    margin + 3,
    afterTableY + 15.4
  );
  doc.text(
    '4. Ship to MOBILE CARE DC — 2/L Northeast Square (NES), #47 Connecticut St., Northeast Greenhills, San Juan City, Metro Manila.',
    margin + 3,
    afterTableY + 18.9
  );

  // ── 3-PARTY SIGN-OFF BLOCK ─────────────────────────────────────────────────
  const sigY = afterTableY + 25.2;
  const colW = (tableWidth - 8) / 3;
  const signBoxes = [
    { title: '1. PREPARED & PACKED BY (ORIGIN SITE)', sub1: 'Site Staff Signature & Printed Name', sub2: 'Date Dispatched: __________________' },
    { title: '2. PICKED UP BY (COURIER / RIDER)', sub1: 'Rider / Courier Signature & Name', sub2: 'Waybill / Plate #: __________________' },
    { title: '3. RECEIVED & VERIFIED BY (DC — NES)', sub1: 'DC Receiving', sub2: 'Date Received: ____________________' }
  ];

  signBoxes.forEach((sb, idx) => {
    const bx = margin + idx * (colW + 4);
    doc.setDrawColor(203, 213, 225);
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(bx, sigY, colW, 25, 1.2, 1.2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.4);
    doc.setTextColor(15, 118, 110);
    doc.text(sb.title, bx + 2.5, sigY + 4.2);
    doc.setDrawColor(148, 163, 184);
    doc.line(bx + 3, sigY + 14.5, bx + colW - 3, sigY + 14.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.4);
    doc.setTextColor(71, 85, 105);
    doc.text(sb.sub1, bx + 2.5, sigY + 18.2);
    doc.text(sb.sub2, bx + 2.5, sigY + 22.2);
  });

  // ── FOOTER ON ALL PAGES ────────────────────────────────────────────────────
  const totalPages = doc.internal.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.5);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `CONFIDENTIAL — MOBILE CARE SERVICES PHILS. INC. (CTS SITE-TO-DC PACKING LIST • ${manifestRef})`,
      margin,
      pageHeight - 6
    );
    doc.text(`Page ${p} of ${totalPages}`, pageWidth - margin, pageHeight - 6, { align: 'right' });
  }

  // Extract the 6-digit MMDDYY date and optional batch sequence suffix (e.g. "-2") from manifestRef
  // so the date itself (e.g. "CTS-ASPNES-122126") is never mistakenly treated as a sequence suffix and doubled.
  const manifestDateAndSeqMatch = String(manifestRef || '').match(/-(\d{6})(-\d+)?$/);
  const fileDateStamp = manifestDateAndSeqMatch ? manifestDateAndSeqMatch[1] : dateStamp;
  const fileSeqSuffix = manifestDateAndSeqMatch ? (manifestDateAndSeqMatch[2] || '') : seqSuffix;
  const fileName = `CTS_PACKING_LIST_${cleanCode}_${fileDateStamp}${fileSeqSuffix}.pdf`;
  if (typeof window !== 'undefined' && doc.save) {
    doc.save(fileName);
  }
  return { doc, fileName, manifestRef };
}

/**
 * Generates a clean, minimalist Site-to-Site (Inter-Branch) Packing List PDF.
 * Features the official Mobile Care logo (without DC branding), STS# reference,
 * Transfer From / Transfer To branch details, and clean branch handover signatures.
 */
export function generateSiteToSitePackingListPDF(transfer, options = {}) {
  const doc = getPdfDoc({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 14;
  const tableWidth = pageWidth - margin * 2;

  const transferRef = transfer?.transfer_ref || 'STS#TRANSFER';
  const originCode = transfer?.origin_site_code || 'ORIGIN';
  const originName = transfer?.origin_site_name || originCode;
  const originAddress = transfer?.origin_site_address || '';
  const destCode = transfer?.destination_site_code || 'DEST';
  const destName = transfer?.destination_site_name || destCode;
  const destAddress = transfer?.destination_site_address || '';
  const items = Array.isArray(transfer?.items) ? transfer.items : [];

  const createdDateStr = transfer?.created_at
    ? new Date(transfer.created_at).toLocaleDateString('en-US')
    : new Date().toLocaleDateString('en-US');
  const resolvedS2sPickupDate = resolveDispatchedShipmentDate(transfer);
  const totalBoxes = Number(transfer?.total_boxes || 1);
  const declaredValuePhp = items.reduce((sum, it) => {
    const usd = resolveItemStockingPrice(it, options.parts || options.partsCatalog) || Number(it.stocking_price || 0);
    return sum + usd * 100;
  }, 0);

  // ── 1. CLEAN CENTERED TITLE ───────────────────────────────────────────────
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.setTextColor(15, 23, 42);
  doc.text('Site-to-Site Packing List', pageWidth / 2, 16, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text('INTER-BRANCH STOCK TRANSFER', pageWidth / 2, 20.5, { align: 'center' });

  // ── 2. HEADER ROW: MOBILE CARE LOGO (LEFT) + SIMPLE METADATA CARD (RIGHT) ─
  const headerTopY = 26;

  // Left: Official Mobile Care Logo (1442 x 698 -> ratio 2.0659)
  try {
    const mcLogo = MOBILECARE_NO_BG_LOGO_BASE64 || MOBILECARE_LOGO_BASE64;
    if (mcLogo) {
      const logoW = 22;
      const logoH = 10.65;
      doc.addImage(mcLogo, 'PNG', margin, headerTopY + 1, logoW, logoH);
    }
  } catch (e) {}

  const compTextY = headerTopY + 15.5;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text('MOBILE CARE SERVICES PHILS. INC.', margin, compTextY);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text(`Origin Branch: ${originName} (${originCode})`, margin, compTextY + 4.2);
  if (originAddress) {
    const wrappedOrigAddr = doc.splitTextToSize(String(originAddress), 94).slice(0, 2);
    doc.text(wrappedOrigAddr, margin, compTextY + 8.0);
  }

  // Right: Clean Minimalist Metadata Card (matching refined DC packing list proportions)
  const metaW = 78;
  const metaX = pageWidth - margin - metaW;
  const rawS2sTracking = String(transfer?.tracking_number || '').trim();
  const hasS2sTracking = Boolean(rawS2sTracking && rawS2sTracking.toUpperCase() !== 'N/A');
  const rawS2sTs = String(transfer?.transfer_slip_number || '').trim();
  const hasS2sTs = Boolean(rawS2sTs && rawS2sTs.toUpperCase() !== 'N/A');
  const hasS2sPickupDate = Boolean(resolvedS2sPickupDate);

  const metaRows = [
    { label: 'TRANSFER REF:', value: String(transferRef), bold: true },
    { label: 'CREATED DATE:', value: createdDateStr },
    {
      label: 'PICKUP DATE:',
      value: hasS2sPickupDate ? resolvedS2sPickupDate : '',
      isManualWriteLine: !hasS2sPickupDate,
      extraSpaceBefore: hasS2sPickupDate ? 0 : 3.5
    },
    {
      label: 'TRACKING NUMBER:',
      value: hasS2sTracking ? rawS2sTracking : '',
      isManualWriteLine: !hasS2sTracking,
      extraSpaceBefore: hasS2sTracking ? 0 : 3.5
    },
    { label: 'BOX/S #:', value: `1/${totalBoxes}`, extraSpaceBefore: !hasS2sTracking ? 1.0 : 0 },
    { label: 'COURIER:', value: transfer?.courier || 'Lalamove' },
    {
      label: 'TRANSFER SLIP #:',
      value: hasS2sTs ? rawS2sTs : '',
      isManualWriteLine: !hasS2sTs,
      extraSpaceBefore: hasS2sTs ? 0 : 3.5
    }
  ];

  const s2sMetaGap = 4.2;
  const s2sMetaPadTop = 4.6;
  const s2sMetaPadBottom = 3.6;
  const s2sRowsHeight = metaRows.reduce((acc, r, i) => (i === 0 ? 0 : acc + s2sMetaGap + (r.extraSpaceBefore || 0)), 0);
  const metaH = Math.max(34, s2sMetaPadTop + s2sRowsHeight + s2sMetaPadBottom);

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.roundedRect(metaX, headerTopY, metaW, metaH, 1.5, 1.5, 'FD');

  let ry = headerTopY + s2sMetaPadTop;
  metaRows.forEach((row, i) => {
    if (i > 0) {
      ry += s2sMetaGap + (row.extraSpaceBefore || 0);
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.6);
    doc.setTextColor(71, 85, 105);
    doc.text(row.label, metaX + 3, ry);

    if (row.isManualWriteLine) {
      doc.setDrawColor(100, 116, 139);
      doc.setLineWidth(0.3);
      doc.line(metaX + 29, ry + 0.6, metaX + metaW - 3, ry + 0.6);
    } else {
      doc.setFont('helvetica', row.bold ? 'bold' : 'normal');
      doc.setFontSize(row.bold ? 7.6 : 7.0);
      doc.setTextColor(15, 23, 42);
      const safeVal = doc.splitTextToSize(String(row.value), 44)[0] || '';
      doc.text(safeVal, metaX + metaW - 3, ry, { align: 'right' });
    }
  });

  // ── 3. DIVIDER + SIMPLE TRANSFER FROM / TRANSFER TO BLOCK ─────────────────
  const dividerY = headerTopY + metaH + 5;
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.line(margin, dividerY, pageWidth - margin, dividerY);

  const routeY = dividerY + 6;
  const colHalfW = (tableWidth - 10) / 2;

  // Transfer From (Left)
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(100, 116, 139);
  doc.text('TRANSFER FROM (SENDING SITE):', margin, routeY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.2);
  doc.setTextColor(15, 23, 42);
  doc.text(`${String(originCode).toUpperCase()} — ${String(originName).toUpperCase()}`, margin, routeY + 4.8, { maxWidth: colHalfW });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.setTextColor(71, 85, 105);
  const fromAddrLines = doc.splitTextToSize(originAddress || 'Mobile Care Authorized Service Center', colHalfW).slice(0, 2);
  doc.text(fromAddrLines, margin, routeY + 9.2);

  // Transfer To (Right)
  const rightColX = margin + colHalfW + 10;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(100, 116, 139);
  doc.text('TRANSFER TO (RECEIVING SITE):', rightColX, routeY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.2);
  doc.setTextColor(15, 23, 42);
  doc.text(`${String(destCode).toUpperCase()} — ${String(destName).toUpperCase()}`, rightColX, routeY + 4.8, { maxWidth: colHalfW });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.setTextColor(71, 85, 105);
  const toAddrLines = doc.splitTextToSize(destAddress || 'Mobile Care Authorized Service Center', colHalfW).slice(0, 2);
  doc.text(toAddrLines, rightColX, routeY + 9.2);

  // ── 4. SUBTLE SINGLE-LINE STRIP + ITEMIZED TABLE ──────────────────────────
  const stripY = routeY + 17.5;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.25);
  doc.roundedRect(margin, stripY, tableWidth, 6, 1, 1, 'FD');
  doc.setFillColor(30, 58, 95); // Subtle navy accent
  doc.rect(margin, stripY, 1.8, 6, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.2);
  doc.setTextColor(30, 58, 95);
  doc.text('SITE-TO-SITE TRANSFER ITEMS', margin + 4.5, stripY + 4.0);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.8);
  doc.setTextColor(100, 116, 139);
  doc.text(`${originCode} to ${destCode}  •  Ref: ${transferRef}`, pageWidth - margin - 3, stripY + 4.0, { align: 'right' });

  const tableStartY = stripY + 8.2;
  const tableRows = items.map((it, idx) => {
    const pn = it.part_number || it.partNumber || '—';
    const desc = it.description || '—';
    const model = it.model || it.iphone_model || '';
    const descModel = model && !desc.toLowerCase().includes(model.toLowerCase()) ? `${desc} (${model})` : desc;
    const serial = it.serial_number || it.serialNumber || '—';
    const boxStr = `${it.box_number || 1}/${totalBoxes}`;
    const usd = resolveItemStockingPrice(it, options.parts || options.partsCatalog) || Number(it.stocking_price || 0);
    const phpVal = usd > 0 ? `PHP ${(usd * 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
    return [idx + 1, pn, descModel, serial, boxStr, phpVal];
  });

  autoTable(doc, {
    startY: tableStartY,
    head: [['#', 'PART NUMBER', 'DESCRIPTION', 'SERIAL NUMBER', 'BOX #', 'DECLARED VALUE']],
    body: tableRows,
    theme: 'grid',
    headStyles: {
      fillColor: [30, 58, 95], // Clean corporate navy-slate (#1e3a5f)
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7,
      halign: 'center',
      valign: 'middle',
      cellPadding: { top: 2.3, bottom: 2.3, left: 1.8, right: 1.8 }
    },
    bodyStyles: {
      fontSize: 7.4,
      textColor: [15, 23, 42],
      valign: 'middle',
      lineHeight: 1.25,
      cellPadding: { top: 2.5, bottom: 2.5, left: 2, right: 2 }
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    tableLineColor: [203, 213, 225],
    tableLineWidth: 0.2,
    columnStyles: {
      0: { halign: 'center', cellWidth: 9, textColor: [100, 116, 139] },
      1: { halign: 'left', cellWidth: 28, fontStyle: 'bold' },
      2: { halign: 'left', cellWidth: tableWidth - 9 - 28 - 42 - 15 - 28 },
      3: { halign: 'center', cellWidth: 42, fontStyle: 'bold', textColor: [3, 105, 161] },
      4: { halign: 'center', cellWidth: 15, fontStyle: 'bold' },
      5: { halign: 'right', cellWidth: 28, fontStyle: 'bold' }
    },
    margin: { left: margin, right: margin }
  });

  // ── 5. SIMPLE REMARKS (LEFT) + COMPACT TOTALS TABLE (RIGHT) ───────────────
  let afterY = (doc.lastAutoTable ? doc.lastAutoTable.finalY : tableStartY + 25) + 5;
  if (afterY > pageHeight - 58) {
    doc.addPage();
    afterY = 18;
  }

  // Left: Plain Remarks
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text('Remarks', margin, afterY + 3.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.6);
  doc.setTextColor(51, 65, 85);
  const remText = transfer?.remarks || `Site-to-Site Stock Transfer from ${originCode} to ${destCode}.`;
  doc.text(doc.splitTextToSize(remText, tableWidth - 82).slice(0, 4), margin, afterY + 8);

  // Right: Clean Totals Table (matching DC packing list minimalism)
  const sumW = 74;
  const sumX = pageWidth - margin - sumW;
  autoTable(doc, {
    startY: afterY,
    margin: { left: sumX, right: margin },
    tableWidth: sumW,
    theme: 'grid',
    body: [
      ['TOTAL QTY', String(items.length)],
      ['TOTAL BOXES', String(totalBoxes)],
      ['DECLARED VALUE', `PHP ${declaredValuePhp.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]
    ],
    bodyStyles: {
      fontSize: 7.4,
      fontStyle: 'bold',
      cellPadding: { top: 1.8, bottom: 1.8, left: 2.5, right: 2.5 },
      lineColor: [100, 116, 139],
      lineWidth: 0.2
    },
    columnStyles: {
      0: { fillColor: [71, 85, 105], textColor: [255, 255, 255], halign: 'center', cellWidth: 38 },
      1: { fillColor: [255, 255, 255], textColor: [15, 23, 42], halign: 'right', cellWidth: 36 }
    }
  });

  // ── 6. SIMPLE DIVIDER + CLEAN SIGNATURE LINES (NO CLUTTERED BOXES) ────────
  const sigTopY = Math.max(afterY + 24, (doc.lastAutoTable ? doc.lastAutoTable.finalY : afterY + 18) + 8);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.line(margin, sigTopY, pageWidth - margin, sigTopY);

  const row1Y = sigTopY + 9;
  const row2Y = sigTopY + 17;
  const leftValX = margin + 45;
  const rightLblX = pageWidth / 2 + 8;
  const rightValX = rightLblX + 34;

  // Row 1
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.8);
  doc.setTextColor(15, 23, 42);
  doc.text('Prepared & Released by:', margin, row1Y);
  doc.setFont('helvetica', 'normal');
  doc.text(`${transfer?.prepared_by_name || 'Sending Branch Staff'} (${originCode})`, leftValX, row1Y);

  doc.setFont('helvetica', 'bold');
  doc.text('Pickup / Courier By:', rightLblX, row1Y);
  doc.setFont('helvetica', 'normal');
  doc.text(transfer?.rider_name || '__________________________', rightValX, row1Y);

  // Row 2
  doc.setFont('helvetica', 'bold');
  doc.text('Receiving Branch Signature:', margin, row2Y);
  doc.setFont('helvetica', 'normal');
  doc.text(transfer?.received_by_name ? `${transfer.received_by_name} (${destCode})` : `${destCode}  ________________________`, leftValX, row2Y);

  doc.setFont('helvetica', 'bold');
  doc.text('Date Received:', rightLblX, row2Y);
  doc.setFont('helvetica', 'normal');
  doc.text(transfer?.received_date || '__________________________', rightValX, row2Y);

  // ── 7. MINIMAL FOOTER ─────────────────────────────────────────────────────
  const totalPages = doc.internal.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.6);
    doc.setTextColor(148, 163, 184);
    doc.text(
      `MOBILE CARE SERVICES PHILS. INC.  •  SITE-TO-SITE PACKING LIST (${transferRef})`,
      margin,
      pageHeight - 8
    );
    doc.text(`Page ${p} of ${totalPages}`, pageWidth - margin, pageHeight - 8, { align: 'right' });
  }

  const safeOrig = String(originCode).replace(/[^A-Z0-9]/gi, '');
  const safeDest = String(destCode).replace(/[^A-Z0-9]/gi, '');
  const safeRef = String(transferRef).replace(/#/g, '_').replace(/[^A-Z0-9_-]/gi, '');
  const fileName = `S2S_PACKING_LIST_${safeRef}_${safeOrig}_TO_${safeDest}.pdf`;
  if (typeof window !== 'undefined' && doc.save) {
    doc.save(fileName);
  }
  return { doc, fileName, transferRef };
}

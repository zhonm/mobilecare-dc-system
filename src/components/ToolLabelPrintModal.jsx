import { useMemo } from 'react';
import { X, Printer, QrCode } from 'lucide-react';
import { encodeQrCode } from '../utils/barcodeGenerator';

function escapeHtml(val = '') {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getToolLabelFields(asset) {
  const partNumber = String(asset.part_number || '').trim();
  const description = String(asset.description || '').trim().toUpperCase();
  const assetTag = String(asset.asset_tag || asset.serial_number || '').trim() || 'MDC-TOOL';
  // QR encodes the primary system asset tag (matches Search & Scan-Out directly)
  const qrValue = assetTag;
  return { partNumber, description, assetTag, qrValue };
}

function buildCompactQrSvgString(rawText, sizeAttr = '16mm') {
  const qr = encodeQrCode(rawText);
  const qz = 1; // Tight quiet zone to match compact 17mm x 17mm peel-and-stick QR cell
  const viewSize = qr.size + qz * 2;
  const rects = [];

  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (qr.matrix[r][c]) {
        rects.push(`<rect x="${c + qz}" y="${r + qz}" width="1" height="1" fill="#000000" />`);
      }
    }
  }

  const safeLabel = escapeHtml(`QR ${qr.text}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${sizeAttr}" height="${sizeAttr}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="${safeLabel}" style="display:block;margin:0 auto;background:#ffffff;"><rect x="0" y="0" width="${viewSize}" height="${viewSize}" fill="#ffffff" />${rects.join('')}</svg>`;
}

function AssetLabelRow({ asset }) {
  const { partNumber, description, assetTag, qrValue } = getToolLabelFields(asset);
  const qr = useMemo(() => encodeQrCode(qrValue), [qrValue]);
  const qz = 1;
  const qrViewSize = qr.size + qz * 2;

  return (
    <tr style={{ height: '64px', pageBreakInside: 'avoid' }}>
      <td
        style={{
          width: '214px',
          height: '64px',
          border: '1px solid #000000',
          padding: '5px 8px',
          verticalAlign: 'middle',
          background: '#ffffff',
          fontFamily: 'Arial, Helvetica, sans-serif',
          fontSize: '9.5px',
          lineHeight: 1.28,
          color: '#111111',
          wordBreak: 'break-word'
        }}
      >
        {partNumber && <div>{partNumber}</div>}
        {description && <div>{description}</div>}
        <div>{assetTag}</div>
      </td>
      <td
        style={{
          width: '64px',
          height: '64px',
          border: '1px solid #000000',
          padding: '2px',
          textAlign: 'center',
          verticalAlign: 'middle',
          background: '#ffffff'
        }}
      >
        <svg
          width="60"
          height="60"
          viewBox={`0 0 ${qrViewSize} ${qrViewSize}`}
          shapeRendering="crispEdges"
          role="img"
          aria-label={`QR Code ${qrValue}`}
          style={{ display: 'block', margin: '0 auto', background: '#ffffff' }}
        >
          <rect x="0" y="0" width={qrViewSize} height={qrViewSize} fill="#ffffff" />
          {qr.matrix.map((row, r) =>
            row.map((on, c) =>
              on ? (
                <rect
                  key={`${r}-${c}`}
                  x={c + qz}
                  y={r + qz}
                  width="1"
                  height="1"
                  fill="#000000"
                />
              ) : null
            )
          )}
        </svg>
      </td>
    </tr>
  );
}

export default function ToolLabelPrintModal({ assets = [], onClose }) {
  if (!assets || assets.length === 0) return null;

  const handlePrint = () => {
    const win = window.open('', '_blank', 'width=900,height=700');
    if (!win) {
      window.print();
      return;
    }

    const rowsHtml = assets
      .map((asset) => {
        const { partNumber, description, assetTag, qrValue } = getToolLabelFields(asset);
        const qrSvg = buildCompactQrSvgString(qrValue, '16mm');

        return `
          <tr class="label-row">
            <td class="label-text">
              ${partNumber ? `<div>${escapeHtml(partNumber)}</div>` : ''}
              ${description ? `<div>${escapeHtml(description)}</div>` : ''}
              <div>${escapeHtml(assetTag)}</div>
            </td>
            <td class="label-qr">${qrSvg}</td>
          </tr>`;
      })
      .join('');

    win.document.write(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Tool QR Asset Labels (${assets.length})</title>
    <style>
      @page {
        size: portrait;
        margin: 10mm 12mm;
      }
      * {
        box-sizing: border-box;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      body {
        margin: 0;
        padding: 10mm 12mm;
        background: #ffffff;
        font-family: Arial, Helvetica, sans-serif;
      }
      .label-strip {
        border-collapse: collapse;
        width: 72mm;
        table-layout: fixed;
      }
      .label-row {
        height: 17mm;
        break-inside: avoid;
        page-break-inside: avoid;
      }
      .label-text {
        width: 55mm;
        height: 17mm;
        border: 0.75pt solid #000000;
        padding: 1.4mm 2mm;
        vertical-align: middle;
        font-family: Arial, Helvetica, sans-serif;
        font-size: 7.2pt;
        line-height: 1.25;
        color: #111111;
        word-break: break-word;
      }
      .label-qr {
        width: 17mm;
        height: 17mm;
        border: 0.75pt solid #000000;
        padding: 0.5mm;
        text-align: center;
        vertical-align: middle;
      }
      @media print {
        body {
          padding: 0;
        }
      }
    </style>
  </head>
  <body>
    <table class="label-strip">
      <tbody>${rowsHtml}</tbody>
    </table>
    <script>
      window.addEventListener('load', function () {
        setTimeout(function () { window.print(); }, 150);
      });
    </script>
  </body>
</html>`);
    win.document.close();
  };

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="modal-content" style={{ maxWidth: '460px', width: '95%' }}>
        <div className="modal-header" style={{ background: '#0f172a' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <QrCode size={18} color="#38bdf8" />
            <div>
              <h3 style={{ color: '#fff', fontSize: '16px', margin: 0 }}>
                Tool QR Asset Labels ({assets.length})
              </h3>
              <p style={{ color: '#94a3b8', fontSize: '12px', margin: 0 }}>
                Compact 72mm × 17mm peel-and-stick QR labels (16 per sheet strip)
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ padding: '18px', maxHeight: '65vh', overflowY: 'auto', display: 'flex', justifyContent: 'center', background: '#f8fafc' }}>
          <table
            style={{
              borderCollapse: 'collapse',
              width: '278px',
              tableLayout: 'fixed',
              background: '#ffffff',
              boxShadow: '0 2px 8px rgba(15, 23, 42, 0.08)'
            }}
          >
            <tbody>
              {assets.map(asset => (
                <AssetLabelRow key={asset.id || asset.asset_tag} asset={asset} />
              ))}
            </tbody>
          </table>
        </div>

        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', padding: '12px 18px', background: '#f8fafc', borderTop: '1px solid #e2e8f0' }}>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
          <button type="button" className="btn btn-primary" onClick={handlePrint} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <Printer size={15} />
            <span>Print Label Sheet</span>
          </button>
        </div>
      </div>
    </div>
  );
}

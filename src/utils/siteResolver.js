/**
 * Resolves a branch sheet name or site code to the system site object from seedData / context.
 * Gracefully handles naming discrepancies (e.g., 'ASP LIMA' -> 'ASP LIM', 'APP ILO' -> 'ASP ILO').
 * Kept in a zero-dependency module so AppContext/useInventory does not eagerly pull in ExcelJS/XLSX.
 */
export function resolveSiteFromSheetOrCode(sheetNameOrCode, sites = []) {
  if (!sheetNameOrCode) return null;
  const raw = String(sheetNameOrCode).trim();
  const clean = raw.toUpperCase().replace(/\s+/g, ' ');
  const norm = clean.replace(/[^A-Z0-9]/g, '');

  // Prefer an exact configured site code. APP ILO and ASP ILO are separate
  // branches; applying the legacy APPILO alias first merges their inventory.
  let match = sites.find(s => s.code?.toUpperCase() === clean);
  if (match) return match;

  // Alias maps for known sheet names in multi-branch workbooks
  if (norm === 'ASPLIMA' || norm === 'LIMA') {
    const lim = sites.find(s => s.code === 'ASP LIM');
    if (lim) return lim;
  }
  if (norm === 'APPILO' || norm === 'ASPILO' || norm === 'ILOILO') {
    const ilo = sites.find(s => s.code === 'ASP ILO');
    if (ilo) return ilo;
  }
  if (norm === 'ASPGL5' || norm === 'ASPGLS' || norm === 'GL5' || norm === 'GLS') {
    const gl5 = sites.find(s => s.code === 'ASP GL5' || s.code === 'ASP GLS');
    if (gl5) return gl5;
  }
  if (norm === 'ASPCOT' || norm === 'COT' || norm === 'CBO' || norm === 'COTABATO') {
    const cot = sites.find(s => s.code === 'ASP COT');
    if (cot) return cot;
  }

  // Exact match on site code
  match = sites.find(s => s.code?.toUpperCase() === clean);
  if (match) return match;

  // Normalized alphanumeric code match
  match = sites.find(s => s.code?.replace(/[^A-Z0-9]/g, '').toUpperCase() === norm);
  if (match) return match;

  // Match by site name
  match = sites.find(s => s.name?.toUpperCase().includes(clean));
  if (match) return match;

  return null;
}

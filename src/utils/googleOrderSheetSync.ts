// Google Sheets order sync utility
// Pulls orders from the LIQ, TOT, DRY and Molasses tabs of the configured
// orders spreadsheet and produces ready-to-insert Order records.
//
// Skip rules (per requirements):
//   1. Row is cancelled — detected via a "STATUS" / "CANCELLED" column on the
//      row whose value contains "cancel", or equals "x" / "cxl" / "void".
//      (The user's sheet uses red-fill + strikethrough to mark cancellations,
//      but CSV export strips that formatting. The agreed workaround is to add
//      a Status column we can read in plain CSV.)
//   2. Row is invoiced — column BV ("INVOICE #") contains a non-empty
//      invoice number. Invoiced orders live in the Invoice table, not Orders.
//   3. BOL number already exists in the orders table.
//   4. PO number already exists in the orders table.
//
// Endpoints used:
//   https://docs.google.com/spreadsheets/d/{ORDER_SHEET_ID}/gviz/tq?tqx=out:csv&sheet={NAME}
// The sheet must be either "Anyone with link can view" or published to the
// web — the endpoint above honours the former for CORS-friendly fetches.

import type { Order, OrderLineItem, Customer, SKU, QAProduct, Carrier, Invoice, Shipment, Transfer, LotCode } from '../types';
import { itasNamesOf } from './customerItas';
import { parseCSV } from './googleSheetsSync';
import { poKey } from './poNumber';
import { bolKeyOf, invoiceBolKeys, invoiceSheetBol, nextUniqueBol } from './invoiceBol';
import { cleanLotCode, lotKey } from './lotCode';
import { shipmentIdentityKey } from './shipmentDedupe';

// Workbook containing the order tabs to import.
export const ORDER_SHEET_ID = '1prdn1bw4roP-JamzaAhIVtZ7irw9ABWkjm2y0bm_NtM';

// Tabs to read. Molasses uses a different column layout than LIQ/TOT/DRY.
export const ORDER_TABS = ['LIQ', 'TOT', 'DRY', 'Molasses'] as const;
type OrderTab = typeof ORDER_TABS[number];

// LIQ / TOT / DRY share the same A-T column layout (0-indexed):
//   A=0 WEEK, B=1 LOADING DATE, C=2 LOADING DAY, D=3 DELIVERY DATE,
//   E=4 DELIVERY DAY, F=5 CUSTOMER, G=6 LOCATION (ship-to),
//   H=7 PURCHASE ORDER, I=8 PRODUCT, J=9 CARRIER, K=10 TRAILER,
//   L=11 BILL OF LADING, M=12 ORDERED QTY (MT), N=13 SCALED QTY (DRY/WET, MT),
//   ..., S=18 INVOICE (sales-invoice id, always populated upstream)
// BV is the 74th column (0-indexed 73). It carries the "INVOICE #" set when
// the order has been invoiced — that's our "invoiced" marker, not column S.
const COL_BV_INDEX = 73;

/** Single-order cap: 200 MT / 200,000 kg; anything larger is
 *  almost certainly a unit mix-up in the sheet (e.g. kg pasted into the MT
 *  column) and gets surfaced in the preview's Skipped list. */
export const MAX_ORDER_MT = 200;

/** A transfer quantity in MT. Transfer sheet cells sometimes hold KG (e.g.
 *  24000 for a 24 MT truck); no plant transfer is 1,000 MT or more, so a value
 *  that large is read as KG and converted. */
export function transferQtyMt(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, ''));
  if (!Number.isFinite(n)) return 0;
  return n >= 1000 ? Math.round(n) / 1000 : n;
}

// Molasses tab column layout (0-indexed):
//   A=0 WEEK, B=1 BOL DATE, C=2 DAY, D=3 CLIENT, E=4 PO NUMBER,
//   F=5 Litres, G=6 QTY Shipped (MT), H=7 BRIX, I=8 QUANTITY (DRY BASIS),
//   J=9 Lot#, K=10 TRUCKING COMPANY, L=11 PAPS, M=12 TRAILER

export interface ParsedOrderRow {
  tab: string;
  rowIdx: number; // 1-based
  bolNumber: string;
  poNumber: string;
  customerName: string;
  shipToName: string;
  productRaw: string;
  carrierName: string;
  shipmentDate: string; // ISO YYYY-MM-DD
  deliveryDate: string; // ISO YYYY-MM-DD
  /** Ordered quantity in metric tonnes */
  quantityMT: number;
  /** Scaled (weighed) quantity in MT — the "Scaled QTY (MT)" column, when mapped. */
  scaledQtyMt?: number;
  invoiceNumber: string;
  status: string;
  /** Contract number from the sheet (column W on LIQ/TOT/DRY, N on Molasses) */
  contractNumber: string;
  /** Split / sub-shipment number from the sheet (column R on LIQ/TOT/DRY) */
  splitNumber: string;
  /** Price per metric tonne (used when building Invoices). */
  pricePerMt: number;
  /** Bay / dock value (used when building Shipments). */
  bay: string;
  /** Appointment time slot (used when building Shipments). */
  appointmentTime: string;
  /** Origin location (used when building Transfers). */
  fromLocation: string;
  /** Destination location (used when building Transfers). */
  toLocation: string;
  /** Transfer number from the sheet (used when building Transfers). */
  transferNumber: string;
  /** Lot code (used when building Transfers). */
  lotCode: string;
  /** PAPS number — cross-border customs pre-arrival ref (orders + invoices). */
  papsNo: string;
  /** Customs entry number (orders + invoices). */
  customsEntryNo: string;
  /** Reversals — credit/reversal reference or amount (invoices). */
  reversals: string;
  /** Transfer-sync extras — remaining transfer-table columns. */
  brix: string;
  silo: string;
  trailerNo: string;
  portOfEntry: string;
  htsCode: string;
  countryOfOrigin: string;
  /** Lot-code testing-log extras (Sync Lot Codes). date=shipmentDate, lot#=lotCode.
   *  Optional so the other (legacy) ParsedOrderRow builders don't need updating —
   *  only parseConfiguredTab populates them and only the lot-code converter reads them. */
  tankNumber?: string;
  sugarType?: string;
  ph?: string;
  color?: string;
  temperature?: string;
  invert?: string;
  ash?: string;
  moisture?: string;
  flavourOdourOk?: string;
  testerName?: string;
  notes?: string;
  weeklyVerification?: string;
  category?: string;
  customerPo?: string;
  /** Granulated loading-log extras (Sync Lot Codes). Customer name reuses
   *  `customerName` above; these carry the granulated-only columns. */
  qtyMt?: string;
  exitTime?: string;
  loadedFrom?: string;
  sugarUsed?: string;
  colorConfirmedCoa?: string;
  moistureConfirmedCoa?: string;
  sucrose?: string;
  foreignMaterial?: string;
  sievingResults?: string;
  initials?: string;
  // Additional loading-log extras (carrier/trailer reuse carrierName/trailerNo).
  arrivalTime?: string;
  loaderName?: string;
  tempLoadingBay?: string;
  atmosphericTemp?: string;
  sugarLumpsGrams?: string;
}

export interface OrderSyncResult {
  newOrders: Order[];
  /** Existing orders patched with previously-missing info (Price/MT, contract,
   *  carrier, dates, etc.) when a sheet row matches their BOL or PO. */
  updatedOrders?: Order[];
  skipped: Array<{ tab: string; bolNumber: string; poNumber: string; reason: string }>;
  errors: Array<{ tab: string; rowIdx: number; message: string }>;
}

/* ------------------------------------------------------------------ */
/* Sheet fetching                                                      */
/* ------------------------------------------------------------------ */

export async function fetchOrderTabCSV(tabName: string): Promise<string> {
  const url = `https://docs.google.com/spreadsheets/d/${ORDER_SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tabName)}`;
  const res = await fetch(url, { method: 'GET' });
  if (!res.ok) {
    throw new Error(
      `Failed to fetch tab "${tabName}": HTTP ${res.status}. The sheet may not be publicly viewable — set sharing to "Anyone with the link can view".`,
    );
  }
  return await res.text();
}

/* ------------------------------------------------------------------ */
/* Date normalisation — handles "Jan 1, 2026" and "Dec 30, 1899"      */
/* ------------------------------------------------------------------ */

const MONTH_INDEX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Parse a sheet date cell to ISO "YYYY-MM-DD". A Google Sheets CSV export emits
 * the date in whatever shape the cell's locale/format produces, so we accept the
 * several forms seen across the order/invoice/transfer/lot-code sheets:
 *   • "Jan 1, 2026" / "January 1 2026"      (month-first text)
 *   • "1 Jan 2026" / "29 January 2026"      (day-first text)   ← Granulated tab
 *   • "2026-01-27" (optionally with a time)  (ISO)             ← Liquid tab
 *   • "2026/01/27"                           (ISO, slashes)
 *   • "1/29/2026" / "01/29/26"               (numeric M/D/Y; D/M/Y when day>12)
 * Returns '' on failure. The Sheets epoch "Dec 30, 1899" (any pre-1900 year) is
 * treated as no date.
 */
function parseSheetDate(s: string): string {
  if (!s) return '';
  const trimmed = s.trim();
  if (!trimmed) return '';

  const build = (year: number, month1: number, day: number): string => {
    if (!Number.isFinite(year) || !Number.isFinite(month1) || !Number.isFinite(day)) return '';
    if (year < 1900) return '';                    // Sheets date epoch → no date
    if (month1 < 1 || month1 > 12) return '';
    if (day < 1 || day > 31) return '';
    return `${year}-${String(month1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  };

  // ISO — "2026-01-27" or "2026/01/27" (ignore any trailing time component).
  let m = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$/);
  if (m) return build(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));

  // Month-first text — "Jan 1, 2026" / "January 1 2026".
  m = trimmed.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) {
    const month = MONTH_INDEX[m[1].slice(0, 3).toLowerCase()];
    if (month !== undefined) return build(parseInt(m[3], 10), month + 1, parseInt(m[2], 10));
  }

  // Day-first text — "29 Jan 2026" / "1 January 2026".
  m = trimmed.match(/^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/);
  if (m) {
    const month = MONTH_INDEX[m[2].slice(0, 3).toLowerCase()];
    if (month !== undefined) return build(parseInt(m[3], 10), month + 1, parseInt(m[1], 10));
  }

  // Numeric slash — "1/29/2026" / "01/29/26". Assume M/D/Y (North American); if
  // the first field can't be a month but the second can, read it as D/M/Y.
  m = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    let year = parseInt(m[3], 10);
    if (year < 100) year += 2000;                  // 2-digit year → 20xx
    const swap = a > 12 && b <= 12;                 // looks like D/M/Y
    return build(year, swap ? b : a, swap ? a : b);
  }

  return '';
}

/* ------------------------------------------------------------------ */
/* Status + invoice helpers                                            */
/* ------------------------------------------------------------------ */

/** Find the index of a header cell whose label matches /status|cancel/i. */
function findStatusColumn(header: string[]): number {
  for (let i = 0; i < header.length; i++) {
    const h = (header[i] || '').trim().toLowerCase();
    if (!h) continue;
    if (h === 'status' || h === 'cancelled' || h === 'cancel' || h.includes('cancel')) return i;
  }
  return -1;
}

function isCancelledStatus(status: string): boolean {
  if (!status) return false;
  const s = status.toLowerCase().trim();
  if (!s) return false;
  if (s === 'x' || s === 'cxl' || s === 'void') return true;
  if (s.includes('cancel')) return true;
  return false;
}

/**
 * True if ANY cell in the row contains text that signals cancellation.
 * Matches: "cancel" / "cancelled" / "cancellation", "void", "cxl", "DNL"
 * (do-not-load), or a cell that is exactly "x" / "X" (case-insensitive).
 * Used as the CSV-path fallback when we can't read cell formatting.
 */
function rowHasCancelKeyword(row: string[]): boolean {
  for (const cell of row) {
    if (!cell) continue;
    const s = cell.trim();
    if (!s) continue;
    if (/cancel/i.test(s)) return true;
    if (/\bvoid\b/i.test(s)) return true;
    if (/\bcxl\b/i.test(s)) return true;
    if (/\bdnl\b/i.test(s)) return true;
    if (/^x$/i.test(s)) return true;
  }
  return false;
}

/** Is the BV value a real invoice id (e.g. "SI2600051")? Empty strings, "N/A", placeholder dashes don't count. */
function isInvoicedValue(bv: string): boolean {
  if (!bv) return false;
  const s = bv.trim();
  if (!s) return false;
  if (s === '-' || s.toUpperCase() === 'N/A' || s === '#N/A') return false;
  // Anything non-trivial in BV counts as invoiced.
  return s.length > 0;
}

/* ------------------------------------------------------------------ */
/* Tab parsing                                                         */
/* ------------------------------------------------------------------ */

function parseStandardOrderTab(rows: string[][], tab: string): ParsedOrderRow[] {
  if (rows.length < 2) return [];
  const header = rows[0];
  const statusCol = findStatusColumn(header);
  const cell = (row: string[], idx: number) => (row[idx] ?? '').trim();

  const out: ParsedOrderRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0) continue;

    const customer = cell(row, 5);   // F
    const shipTo = cell(row, 6);     // G
    const po = cell(row, 7);         // H
    const product = cell(row, 8);    // I
    const carrier = cell(row, 9);    // J
    const bol = cell(row, 11);       // L
    const qtyRaw = cell(row, 12);    // M (ordered MT)
    const shipDateRaw = cell(row, 1); // B
    const delivDateRaw = cell(row, 3); // D
    const contractRaw = cell(row, 22); // W = CONTRACT
    const splitRaw = cell(row, 17);    // R = SPLIT
    const priceRaw = cell(row, 23);    // X = PRICE PER MT
    const invoiceBV = cell(row, COL_BV_INDEX); // BV
    let status = statusCol >= 0 ? cell(row, statusCol) : '';

    // Empty / placeholder row — skip
    if (!customer && !bol && !po && !product) continue;
    // Sheet has many template rows with "BL Number" placeholder in column L.
    if (bol.toLowerCase() === 'bl number') continue;

    // Cancel-keyword anywhere in the row → mark status so isCancelledStatus()
    // skips the row downstream and the preview shows a clear reason.
    if (!status && rowHasCancelKeyword(row)) status = 'CANCELLED (keyword in row)';

    const shipmentDate = parseSheetDate(shipDateRaw);
    const deliveryDate = parseSheetDate(delivDateRaw) || shipmentDate;
    const qty = parseFloat(qtyRaw);

    out.push({
      tab,
      rowIdx: i + 1,
      bolNumber: bol,
      poNumber: po,
      customerName: customer,
      shipToName: shipTo,
      productRaw: product,
      carrierName: carrier,
      shipmentDate,
      deliveryDate,
      // NaN here when the cell was blank or non-numeric — the converter
      // skips those rows with a clear reason rather than importing qty 0.
      quantityMT: qty,
      invoiceNumber: invoiceBV,
      status,
      contractNumber: contractRaw,
      splitNumber: splitRaw,
      pricePerMt: (() => { const n = parseFloat(priceRaw); return Number.isFinite(n) ? n : 0; })(),
      bay: '',
      appointmentTime: '',
      fromLocation: '',
      toLocation: '',
      transferNumber: '',
      lotCode: '',
      papsNo: '',
      customsEntryNo: '',
      reversals: '',
      brix: '',
      silo: '',
      trailerNo: '',
      portOfEntry: '',
      htsCode: '',
      countryOfOrigin: '',
    });
  }
  return out;
}

function parseMolassesTab(rows: string[][]): ParsedOrderRow[] {
  if (rows.length < 2) return [];
  const header = rows[0];
  const statusCol = findStatusColumn(header);
  const cell = (row: string[], idx: number) => (row[idx] ?? '').trim();

  const out: ParsedOrderRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0) continue;

    const bolDateRaw = cell(row, 1);  // B BOL DATE
    const customer = cell(row, 3);    // D CLIENT
    const po = cell(row, 4);          // E PO NUMBER
    const qtyRaw = cell(row, 6);      // G QTY Shipped (MT)
    const lot = cell(row, 9);         // J Lot# — used as BOL when present
    const carrier = cell(row, 10);    // K Trucking Company
    const contractRaw = cell(row, 13); // N P CONTRACT
    let status = statusCol >= 0 ? cell(row, statusCol) : '';

    if (!customer && !po && !bolDateRaw) continue;
    // User asked us to skip transfers in the shipment sheet — same call here:
    // anything tagged TRANSFER- in the PO column is an internal transfer.
    if (po.toUpperCase().startsWith('TRANSFER')) continue;

    if (!status && rowHasCancelKeyword(row)) status = 'CANCELLED (keyword in row)';

    const shipmentDate = parseSheetDate(bolDateRaw);
    const qty = parseFloat(qtyRaw);

    out.push({
      tab: 'Molasses',
      rowIdx: i + 1,
      bolNumber: lot, // Use lot # as BOL surrogate
      poNumber: po,
      customerName: customer,
      shipToName: '',
      productRaw: 'Molasses',
      carrierName: carrier,
      shipmentDate,
      deliveryDate: shipmentDate,
      // NaN here when the cell was blank or non-numeric — the converter
      // skips those rows with a clear reason rather than importing qty 0.
      quantityMT: qty,
      invoiceNumber: '', // Molasses tab has no BV invoice column
      status,
      contractNumber: contractRaw,
      splitNumber: '', // Molasses tab has no split column
      pricePerMt: 0,
      bay: '',
      appointmentTime: '',
      fromLocation: '',
      toLocation: '',
      transferNumber: '',
      lotCode: lot, // Molasses lot # doubles as the transfer lot code
      papsNo: '',
      customsEntryNo: '',
      reversals: '',
      brix: '',
      silo: '',
      trailerNo: '',
      portOfEntry: '',
      htsCode: '',
      countryOfOrigin: '',
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Catalog resolution                                                  */
/* ------------------------------------------------------------------ */

export function resolveCustomer(raw: string, customers: Customer[]): string {
  if (!raw) return raw;
  // Strong normalization: lowercase AND strip every non-alphanumeric, so casing,
  // apostrophes, punctuation and spacing all collapse ("Chapman's", "CHAPMANS",
  // "chapmans inc" reduce toward one key). Always returns the customer's CANONICAL
  // (all-caps) name, so imported orders line up with the catalog. A plain lowercase
  // compare used to miss on any punctuation difference and store the raw scanned
  // name ("Chapmans"), which then didn't match "CHAPMANS" anywhere downstream.
  const norm = (s: string | undefined) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const n = norm(raw);
  if (!n) return raw;
  // 1. Exact normalized match on name / ITAS name / customer number.
  let m = customers.find(c => norm(c.name) === n || itasNamesOf(c).some(x => norm(x) === n) || norm(c.customerNumber) === n);
  if (m) return m.name;
  // 2. Prefix / containment on name or ITAS name (guard tiny strings so a 1-2 char
  //    token can't match everything).
  const contains = (a: string, b: string) => !!a && !!b && a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a) || a.includes(b) || b.includes(a));
  m = customers.find(c => contains(norm(c.name), n) || itasNamesOf(c).some(x => contains(norm(x), n)));
  return m ? m.name : raw;
}

/** The ONE customer a stored name belongs to, or null when the name is unknown
 *  or could be more than one customer. Exact match first (name, ITAS name or
 *  customer number, ignoring case, spacing and punctuation); otherwise a name that
 *  contains, or sits inside, exactly one customer's name or ITAS name ("WONDER" →
 *  WONDER BRANDS, "REIDS" → REIDS DAIRY). Stricter than resolveCustomer, which
 *  takes the first loose hit, because this one is used to rewrite saved records. */
export function resolveCustomerStrict(raw: string, customers: Customer[]): Customer | null {
  const norm = (s: string | undefined) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const n = norm(raw);
  if (n.length < 3) return null;
  const exact = customers.filter(c => norm(c.name) === n || itasNamesOf(c).some(x => norm(x) === n) || norm(c.customerNumber) === n);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const contains = (a: string, b: string) => a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a));
  const loose = customers.filter(c => contains(norm(c.name), n) || itasNamesOf(c).some(x => contains(norm(x), n)));
  return loose.length === 1 ? loose[0] : null;
}

export function resolveCarrier(raw: string, carriers: Carrier[]): string {
  if (!raw) return raw;
  const norm = raw.trim().toLowerCase();
  const exact = carriers.find(c => (c.name || '').trim().toLowerCase() === norm);
  if (exact) return exact.name;
  const loose = carriers.find(c => {
    const n = (c.name || '').trim().toLowerCase();
    return n && (n.includes(norm) || norm.includes(n));
  });
  return loose ? loose.name : raw;
}

/**
 * Strip dashes and spaces; upper-case. "GC-100" → "GC100", "LC 170" → "LC170".
 */
function normCode(s: string): string {
  return (s || '').replace(/[-\s]/g, '').toUpperCase();
}

/**
 * Recursively remove keys whose value is `undefined`. Firestore writes
 * reject documents containing `undefined`; we run this on every imported
 * order as a defensive last line so a future conditional that happens to
 * leave an undefined field doesn't break the whole sync.
 *
 * Preserves arrays, primitives, and null. Empty strings, 0, false stay.
 */
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(v => stripUndefined(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Strip trailing X (and any preceding dash/space) from a normalized code.
 * "LC100X" → "LC100", "LC170X" → "LC170", "GC100" → "GC100" (unchanged).
 * Only strips a SINGLE trailing X when the rest of the code still has digits,
 * so we never turn "X" or "AX" into a code that won't resolve sensibly.
 */
function stripTrailingX(code: string): string {
  const m = code.match(/^([A-Z]{2,3}\d+)X$/);
  return m ? m[1] : code;
}

/**
 * Build the list of candidate normalized codes to try, in priority order.
 *   "LC100X"  → ["LC100X", "LC100"]
 *   "GC-100"  → ["GC100"]
 *   "LC-170X" → ["LC170X", "LC170"]
 */
function buildCodeCandidates(raw: string): string[] {
  const c0 = normCode(raw);
  if (!c0) return [];
  const c1 = stripTrailingX(c0);
  return c1 !== c0 ? [c0, c1] : [c0];
}

/**
 * Lookup a QA product by candidate code. Matches QA.skuName (normalized)
 * and QA.productCode (normalized).
 *
 * Format hint semantics:
 *   - No hint: return the first match (legacy).
 *   - Hint given: STRICT. Only return a QA whose productFormat actually
 *     contains the hint substring (case-insensitive). If no QA has the
 *     expected format we return null so the caller treats the product as
 *     unmatched — silently returning a wrong-format variant (e.g. "20kg
 *     GC45" Bagged for a Bulk order) was the cause of B-prefix BOLs being
 *     imported as packaged products.
 */
function findQAByCode(
  code: string,
  qaProducts: QAProduct[],
  expectedFormat?: string,
): QAProduct | null {
  const matches: QAProduct[] = [];
  for (const q of qaProducts) {
    if (normCode(q.skuName) === code) matches.push(q);
    else if (q.productCode && normCode(q.productCode) === code) matches.push(q);
  }
  if (matches.length === 0) return null;
  if (!expectedFormat) return matches[0];
  const want = expectedFormat.toLowerCase();
  const preferred = matches.find(q => (q.productFormat || '').toLowerCase().includes(want));
  // Strict: never substitute a wrong-format variant when a format was asked
  // for. The caller will fall through to the SKU/raw-text path with the
  // unmatched flag visible in the preview.
  return preferred || null;
}

/**
 * Lookup a SKU by candidate code. Matches SKU.name (normalized).
 */
function findSKUByCode(code: string, skus: SKU[]): SKU | null {
  for (const s of skus) {
    if (normCode(s.name) === code) return s;
  }
  return null;
}

/**
 * Resolve a raw product string from the sheet into a QA product (preferred)
 * or SKU. QA is the source of truth for the product catalog; we fall back to
 * SKU only when no QA variant exists.
 *
 * Resolution order:
 *   1. Build code candidates from the raw text (e.g. "LC100X" → ["LC100X", "LC100"]).
 *      For each candidate, try QA.skuName / QA.productCode match, then SKU.name match.
 *   2. Translation rules from user spec:
 *        "Totes <n>" / "Bulk <n>" → GC<n>      (e.g. "Totes 100" → "GC100")
 *        "Liquid <n>"             → LC<n>      (e.g. "Liquid 350" → "LC350")
 *        "Molasses"               → "Molasses" (if catalog has it)
 *      Each translated candidate is checked against QA first, then SKU.
 *   3. Substring match against QA.skuName, then SKU.name (last resort).
 *   4. Fallback: keep raw text (caller treats as "unmatched").
 */
export function resolveProduct(
  raw: string,
  skus: SKU[],
  qaProducts: QAProduct[],
  expectedFormat?: string,
): { productName: string; productDisplayName?: string; productKey?: string } {
  if (!raw) return { productName: raw };
  const trimmed = raw.trim();
  const norm = trimmed.toLowerCase();

  // Helper: pick a QA child of a matched SKU. Strict on format hint —
  // returns null when none of the children match the requested format
  // (caller treats the product as unmatched rather than substituting a
  // wrong-format variant).
  const qaChildForSKU = (skuId: string): QAProduct | null => {
    const children = qaProducts.filter(q => q.skuId === skuId);
    if (children.length === 0) return null;
    if (!expectedFormat) return children[0];
    const want = expectedFormat.toLowerCase();
    return children.find(q => (q.productFormat || '').toLowerCase().includes(want)) || null;
  };

  // Helper: check a SKU's own productFormat against the hint (covers SKUs
  // that have no QA children).
  const skuMatchesFormat = (sku: SKU): boolean => {
    if (!expectedFormat) return true;
    const fmt = ((sku as any).productFormat || '').toString().toLowerCase();
    if (!fmt) return false;
    return fmt.includes(expectedFormat.toLowerCase());
  };

  // 1. Code-based candidates (covers "LC100X", "GC-100", "LC 170", etc).
  for (const cand of buildCodeCandidates(trimmed)) {
    const qa = findQAByCode(cand, qaProducts, expectedFormat);
    if (qa) {
      return { productName: qa.skuName, productDisplayName: qa.skuName, productKey: qa.id };
    }
    const sku = findSKUByCode(cand, skus);
    if (sku) {
      // Try a format-matching QA child first; if no child fits the format
      // and the SKU itself doesn't match the format, skip — the caller
      // continues with translation / substring / raw fallback.
      const qaChild = qaChildForSKU(sku.id);
      if (qaChild) {
        return { productName: qaChild.skuName, productDisplayName: qaChild.skuName, productKey: qaChild.id };
      }
      if (skuMatchesFormat(sku)) {
        return { productName: sku.name, productDisplayName: sku.name, productKey: sku.id };
      }
      // Wrong format — keep looking.
    }
  }

  // 2. Translation rules
  const translated: string[] = [];
  const totesBulk = /^(?:totes?|bulk)\s*(\d+)/i.exec(trimmed);
  if (totesBulk) translated.push(`GC${totesBulk[1]}`);
  const liquid = /^liquid\s*(\d+)/i.exec(trimmed);
  if (liquid) translated.push(`LC${liquid[1]}`);
  if (norm === 'molasses') translated.push('MOLASSES');

  for (const cand of translated) {
    const qa = findQAByCode(cand, qaProducts, expectedFormat);
    if (qa) {
      return { productName: qa.skuName, productDisplayName: qa.skuName, productKey: qa.id };
    }
    const sku = findSKUByCode(cand, skus);
    if (sku) {
      const qaChild = qaChildForSKU(sku.id);
      if (qaChild) {
        return { productName: qaChild.skuName, productDisplayName: qaChild.skuName, productKey: qaChild.id };
      }
      if (skuMatchesFormat(sku)) {
        return { productName: sku.name, productDisplayName: sku.name, productKey: sku.id };
      }
    }
  }
  // Molasses special case — match by name when no normalized code hit
  if (norm === 'molasses') {
    const qa = qaProducts.find(q => (q.skuName || '').trim().toLowerCase() === 'molasses');
    if (qa) {
      return { productName: qa.skuName, productDisplayName: qa.skuName, productKey: qa.id };
    }
    const sku = skus.find(s => (s.name || '').trim().toLowerCase() === 'molasses');
    if (sku) {
      const qaChild = qaChildForSKU(sku.id);
      if (qaChild) {
        return { productName: qaChild.skuName, productDisplayName: qaChild.skuName, productKey: qaChild.id };
      }
      if (skuMatchesFormat(sku)) {
        return { productName: sku.name, productDisplayName: sku.name, productKey: sku.id };
      }
    }
  }

  // 3. Substring match (loose) — QA first. Only consider QAs matching the
  // expected format when a hint is set.
  const qaLoose = qaProducts.find(q => {
    const sn = (q.skuName || '').trim().toLowerCase();
    if (!sn || !(sn.includes(norm) || norm.includes(sn))) return false;
    if (!expectedFormat) return true;
    return (q.productFormat || '').toLowerCase().includes(expectedFormat.toLowerCase());
  });
  if (qaLoose) {
    return { productName: qaLoose.skuName, productDisplayName: qaLoose.skuName, productKey: qaLoose.id };
  }
  const skuLoose = skus.find(s => {
    const sn = (s.name || '').trim().toLowerCase();
    if (!sn || !(sn.includes(norm) || norm.includes(sn))) return false;
    return skuMatchesFormat(s);
  });
  if (skuLoose) {
    const qaChild = qaChildForSKU(skuLoose.id);
    if (qaChild) {
      return { productName: qaChild.skuName, productDisplayName: qaChild.skuName, productKey: qaChild.id };
    }
    return { productName: skuLoose.name, productDisplayName: skuLoose.name, productKey: skuLoose.id };
  }

  // 4. Fallback — keep raw, but normalized (strip dashes/spaces). So
  // "GC-45" surfaces in the preview as "GC45" rather than "GC-45".
  const cleaned = trimmed.replace(/-/g, '').replace(/\s+/g, ' ').trim();
  return { productName: cleaned };
}

/**
 * Product name for a unitized (tote / bag) order row: the per-unit weight
 * prefixes the code, exactly as the catalog's short form renders it
 * ("{Net Weight}kg {Sugar}{C/B}{Color}" → "1000kg GC100"). Without it a tote
 * row was stored as the bare "GC100" — the BULK product — so it showed and
 * counted (forecast, sales) as bulk. Only a bare code is prefixed; a matched
 * catalog name or one already carrying a weight is returned unchanged.
 */
export function unitizedProductName(name: string, netWeightPerUnitKg: number): string {
  if (!name || !(netWeightPerUnitKg > 0)) return name;
  const n = name.trim();
  const totes = /^totes?\s*(\d+)$/i.exec(n);
  const code = totes ? `GC${totes[1]}` : n;
  if (!/^[A-Z]{2,6}\d+$/i.test(code)) return name;
  return `${netWeightPerUnitKg}kg ${code.toUpperCase()}`;
}

/**
 * Per-tab defaults: expected QA productFormat (used to disambiguate when
 * multiple QA variants share a code) and the per-unit weight in kg
 * (Totes are 1000 kg each by user spec; everything else is bulk/loose).
 */
function tabDefaults(tab: string): { expectedFormat?: string; netWeightPerUnitKg: number } {
  const t = (tab || '').toUpperCase();
  if (t === 'TOT') return { expectedFormat: 'Tote', netWeightPerUnitKg: 1000 };
  if (t === 'DRY') return { expectedFormat: 'Bulk', netWeightPerUnitKg: 0 };
  if (t === 'LIQ') return { expectedFormat: 'Liquid', netWeightPerUnitKg: 0 };
  if (t === 'MOLASSES') return { expectedFormat: 'Liquid', netWeightPerUnitKg: 0 };
  return { netWeightPerUnitKg: 0 };
}

/* ------------------------------------------------------------------ */
/* Row → Order conversion + dedupe                                     */
/* ------------------------------------------------------------------ */

export function parsedRowsToOrders(
  parsed: ParsedOrderRow[],
  existingOrders: Order[],
  customers: Customer[],
  skus: SKU[],
  qaProducts: QAProduct[],
  carriers: Carrier[],
): OrderSyncResult {
  const result: OrderSyncResult = { newOrders: [], skipped: [], errors: [] };

  const existingBOLs = new Set(
    existingOrders.map(o => (o.bolNumber || '').trim().toUpperCase()).filter(Boolean),
  );
  // PO keys are NUMERIC-value only (poKey), so "PO10115420"/"10115420"/"069000"
  // all collapse to one key and an order won't duplicate an existing/invoiced PO.
  const existingPOs = new Set(
    existingOrders.map(o => poKey(o.po)).filter(Boolean),
  );
  const addedBOLs = new Set<string>();
  const addedPOs = new Set<string>();

  for (const r of parsed) {
    try {
      // Skip cancelled
      if (isCancelledStatus(r.status)) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: 'Row marked cancelled (Status column)',
        });
        continue;
      }
      // Skip invoiced — only if BV column carries an invoice id
      if (isInvoicedValue(r.invoiceNumber)) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: `Already invoiced (${r.invoiceNumber.trim()})`,
        });
        continue;
      }
      // Require an explicit BOL number. Previously we accepted rows with
      // a PO but no BOL — those imported with bolNumber:'' and the app's
      // BOL backfill then assigned them sequential ids like P000019,
      // which surfaced as "phantom" orders the user couldn't find in the
      // source sheet. The BOL must come from the sheet.
      if (!r.bolNumber || !r.bolNumber.trim()) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: 'Row has no BOL number',
        });
        continue;
      }
      // Need a usable date — otherwise the row is just a template stub
      if (!r.shipmentDate) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: 'Row has no shipment date',
        });
        continue;
      }
      // Need a real ordered quantity. Blank cells, text like "TBD", and any
      // value <= 0 are skipped — we should never create a 0-MT order.
      if (!Number.isFinite(r.quantityMT) || r.quantityMT <= 0) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: 'Quantity is blank or not a positive number',
        });
        continue;
      }
      // A single order cannot exceed MAX_ORDER_MT (200 MT /
      // 200,000 kg). Larger values are almost always a unit mix-up in the
      // sheet (e.g. kg pasted into the MT column) and would import as
      // nonsensical multi-truckload orders.
      if (r.quantityMT > MAX_ORDER_MT) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: `Quantity ${r.quantityMT} MT exceeds the ${MAX_ORDER_MT} MT maximum per order`,
        });
        continue;
      }

      const bolU = r.bolNumber.trim().toUpperCase();
      const poU = poKey(r.poNumber);

      // Dedup against existing + in-batch additions
      if (bolU && (existingBOLs.has(bolU) || addedBOLs.has(bolU))) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: 'BOL already exists in orders table',
        });
        continue;
      }
      if (poU && (existingPOs.has(poU) || addedPOs.has(poU))) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: 'PO already exists in orders table',
        });
        continue;
      }

      // Resolve catalog refs
      const customerCanonical = resolveCustomer(r.customerName, customers);
      const defaults = tabDefaults(r.tab);
      // BOL-prefix override (see parsedRowsToOrdersConfigured): B=Bulk,
      // P=Bagged. Prevents a Bulk-prefixed BOL from resolving to a
      // packaged QA variant when the catalog has both.
      const bolPrefix = (r.bolNumber || '').trim().charAt(0).toUpperCase();
      let expectedFormat = defaults.expectedFormat;
      // A tote tab's rows are totes whatever the BOL prefix (Sherman's tote
      // BOLs start with "B" too) — the prefix only steers bulk/bag tabs.
      if (!(defaults.netWeightPerUnitKg > 0)) {
        if (bolPrefix === 'B') expectedFormat = 'Bulk';
        else if (bolPrefix === 'P') expectedFormat = 'Bagged';
      }
      const productRefs = resolveProduct(r.productRaw, skus, qaProducts, expectedFormat);
      const orderProductName = unitizedProductName(productRefs.productName, defaults.netWeightPerUnitKg);
      const carrierCanonical = resolveCarrier(r.carrierName, carriers);

      // Build line item.
      //
      // Sheet column M is ORDERED QTY (MT). For tote orders each tote is
      // 1,000 kg = 1 MT, so the MT figure equals the number of totes; we
      // store qty as units (number of totes) and netWeightPerUnit = 1000.
      // For bulk / liquid / molasses tabs we have no fixed per-unit weight,
      // so qty stays in MT and netWeightPerUnit is 0 (legacy behaviour).
      // App convention: OrderLineItem.totalWeight is stored in MT, and every
      // display site multiplies by 1000 to render kg. Storing kg here was a
      // bug that surfaced as 1000x weights (e.g. 30,000,000 kg shown for a
      // 30 MT order). Keep MT here; downstream code does the conversion.
      const totalWeightMT = r.quantityMT;
      const totalWeightKg = totalWeightMT * 1000; // for the tote-qty division below
      const isTote = defaults.netWeightPerUnitKg > 0;
      const qty = isTote
        ? Math.round(totalWeightKg / defaults.netWeightPerUnitKg) // number of totes
        : totalWeightMT;                                          // MT for bulk/liquid

      const lineItem: OrderLineItem = {
        id: `LI-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        productName: orderProductName,
        qty,
        contractNumber: r.contractNumber || '',
        netWeightPerUnit: defaults.netWeightPerUnitKg,
        totalWeight: totalWeightMT,
        unitAmount: 0,
        mtAmount: 0,
        lineAmount: 0,
        // Optional fields — omit when missing so Firestore doesn't choke
        // on undefined values.
        ...(productRefs.productDisplayName ? { productDisplayName: productRefs.productDisplayName } : {}),
        ...(productRefs.productKey ? { productKey: productRefs.productKey } : {}),
      };

      // Build the order WITHOUT undefined-valued optional fields. Firestore
      // rejects writes containing `undefined`; conditional spread ensures
      // empty optionals are omitted from the object entirely instead of
      // landing as undefined values.
      const newOrder: Order = {
        id: `ORD-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        bolNumber: r.bolNumber,
        customer: customerCanonical,
        product: productRefs.productDisplayName || orderProductName,
        po: r.poNumber,
        date: r.shipmentDate,
        shipmentDate: r.shipmentDate,
        deliveryDate: r.deliveryDate || '',
        status: 'Open',
        lineItems: [lineItem],
        amount: 0,
        ...(r.contractNumber ? { contractNumber: r.contractNumber } : {}),
        ...(r.splitNumber ? { splitNumber: r.splitNumber } : {}),
        ...(carrierCanonical ? { carrier: carrierCanonical } : {}),
      };

      result.newOrders.push(stripUndefined(newOrder));
      if (bolU) addedBOLs.add(bolU);
      if (poU) addedPOs.add(poU);
    } catch (err) {
      result.errors.push({
        tab: r.tab,
        rowIdx: r.rowIdx,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

/* ------------------------------------------------------------------ */
/* Top-level sync orchestrator                                         */
/* ------------------------------------------------------------------ */

export async function syncOrdersSheet(opts: {
  existingOrders: Order[];
  customers: Customer[];
  skus: SKU[];
  qaProducts: QAProduct[];
  carriers: Carrier[];
}): Promise<OrderSyncResult> {
  const allParsed: ParsedOrderRow[] = [];
  const fetchErrors: OrderSyncResult['errors'] = [];

  for (const tab of ORDER_TABS) {
    try {
      const csv = await fetchOrderTabCSV(tab);
      const rows = parseCSV(csv);
      const parsed = tab === 'Molasses' ? parseMolassesTab(rows) : parseStandardOrderTab(rows, tab);
      allParsed.push(...parsed);
    } catch (err) {
      fetchErrors.push({
        tab,
        rowIdx: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const result = parsedRowsToOrders(
    allParsed,
    opts.existingOrders,
    opts.customers,
    opts.skus,
    opts.qaProducts,
    opts.carriers,
  );
  result.errors.unshift(...fetchErrors);
  return result;
}

/* ====================================================================== */
/* Configurable importer — any sheet, any tab, any column layout          */
/* ====================================================================== */
/*
 * The functions above sync from a hardcoded sheet + tab list. The block
 * below makes the importer generic: callers supply a SheetImportConfig
 * describing which sheet to pull, which tabs to read, and how each tab's
 * columns map onto the canonical order fields. The matching/dedupe logic
 * (resolveCustomer / resolveProduct / resolveCarrier / parsedRowsToOrders)
 * is reused verbatim.
 *
 * The default Sucro Shipment-Log preset is exported as
 * DEFAULT_ORDER_IMPORT_CONFIG so callers can fall back to it.
 */

/** Per-field column index mapping. All fields except customer + bolNumber
 *  + quantityMT are optional; missing fields are treated as empty cells. */
export interface ColumnMap {
  customer?: number;
  shipTo?: number;
  poNumber?: number;
  product?: number;
  carrier?: number;
  bolNumber?: number;
  shipmentDate?: number;
  deliveryDate?: number;
  quantityMT?: number;
  /** Scaled QTY (MT) — written to Order.scaledQtyMt. */
  scaledQtyMt?: number;
  invoiceNumber?: number;
  status?: number;
  contractNumber?: number;
  splitNumber?: number;
  /** Price per MT — used by the invoice-sync path; multiplied by quantityMT
   *  to produce Invoice.amount. */
  pricePerMt?: number;
  /** Bay / dock — used by the shipment-sync path; written to Shipment.bay. */
  bay?: number;
  /** Appointment time — used by the shipment-sync path; written to Shipment.time. */
  appointmentTime?: number;
  /** Origin location — used by the transfer-sync path; written to Transfer.from. */
  fromLocation?: number;
  /** Destination location — used by the transfer-sync path; written to Transfer.to. */
  toLocation?: number;
  /** Transfer number — used by the transfer-sync path; written to Transfer.transferNumber. */
  transferNumber?: number;
  /** Lot code — used by the transfer-sync path; written to Transfer.lotCode. */
  lotCode?: number;
  /** PAPS number — cross-border customs pre-arrival ref (orders + invoices). */
  papsNo?: number;
  /** Customs entry number (orders + invoices). */
  customsEntryNo?: number;
  /** Reversals — credit/reversal reference or amount for an invoice. */
  reversals?: number;
  /** Transfer-sync extras — every remaining transfer-table column. */
  brix?: number;
  silo?: number;
  trailerNo?: number;
  portOfEntry?: number;
  htsCode?: number;
  countryOfOrigin?: number;
  /** Lot-code testing-log columns (Sync Lot Codes). Lot# maps to lotCode, Date to
   *  shipmentDate, BOL to bolNumber; these are the remaining lab-test columns. */
  tankNumber?: number;
  sugarType?: number;
  ph?: number;
  color?: number;
  temperature?: number;
  invert?: number;
  ash?: number;
  moisture?: number;
  flavourOdourOk?: number;
  testerName?: number;
  notes?: number;
  weeklyVerification?: number;
  category?: number;
  customerPo?: number;
  /** Granulated loading-log columns (Sync Lot Codes). "Customer" reuses the
   *  existing `customer` key; these are the remaining granulated-only columns. */
  qtyMt?: number;
  exitTime?: number;
  loadedFrom?: number;
  sugarUsed?: number;
  colorConfirmedCoa?: number;
  moistureConfirmedCoa?: number;
  sucrose?: number;
  foreignMaterial?: number;
  sievingResults?: number;
  initials?: number;
  // Additional loading-log columns (carrier/trailer reuse the `carrier`/`trailerNo`
  // keys above). arrivalTime + loaderName are Liquid; tempLoadingBay,
  // atmosphericTemp + sugarLumpsGrams are Granulated.
  arrivalTime?: number;
  loaderName?: number;
  tempLoadingBay?: number;
  atmosphericTemp?: number;
  sugarLumpsGrams?: number;
  /** Accounts Receivable columns (Receipt of Funds workbooks — see
   *  receivablesSync.ts). Currency reuses `currency`. */
  arCompany?: number;
  arTotalReceived?: number;
  arTotalApplied?: number;
  arInvoices?: number;
  arInCad?: number;
  arAmountApplied?: number;
  arCustomerNotes?: number;
  arDate?: number;
  arCi?: number;
  /** Contract-sheet columns (Sync Contracts — see contractSheetSync.ts).
   *  Customer, Contract # and Price reuse `customer` / `contractNumber` / `pricePerMt`. */
  originalQty?: number;
  adjustedQty?: number;
  contractStart?: number;
  contractEnd?: number;
  currency?: number;
  shippingTerms?: number;
  paymentTerms?: number;
}

export interface ConfiguredTab {
  tabName: string;
  columns: ColumnMap;
  /** 1-based row that holds the column titles (1, 2, or 3). Data starts on the
   *  row after it. Defaults to 1 when unset. */
  headerRow?: number;
  /** Hint for QA-format disambiguation (Tote, Bulk, Liquid, Molasses, ...). */
  expectedFormat?: string;
  /** Per-unit weight in kg; tab default for tote rows. 0 leaves qty in MT. */
  netWeightPerUnitKg?: number;
  /** If a product cell is blank, use this string instead (e.g. "Molasses"). */
  productFallback?: string;
  /** PO prefixes to skip (e.g. "TRANSFER" for the Molasses tab). */
  skipPoPrefixes?: string[];
  /**
   * Shipping origin (Location.name) for orders imported from this tab.
   * Stamped on Order.location; chosen from the app's Locations table in
   * the configurator UI. Separate from the per-row Ship-To column, which
   * carries the destination customer site.
   */
  defaultLocation?: string;
  /** Sugar type stamped on imported LOT CODES whose sheet has no Sugar Type
   *  column (e.g. a "Granulated Loads" tab). Falls back to inferring from the tab
   *  name. Lets synced lot codes appear under the Lot Code Testing Log filter. */
  defaultSugarType?: string;
}

export interface SheetImportConfig {
  /** Display name for the saved preset (e.g. "Sucro Shipment Log"). */
  name: string;
  /** Spreadsheet ID extracted from the URL. */
  sheetId: string;
  /** Tabs to import. */
  tabs: ConfiguredTab[];
  /** Read EVERY tab of the workbook (Accounts Receivable: one tab per day). The
   *  first configured tab is then only the column-mapping template. */
  allTabs?: boolean;
  /** Accounts Receivable: a Google Drive folder URL — every Google Sheet in it
   *  (the monthly Receipt of Funds workbooks) is read, every tab. */
  folderUrl?: string;
  /** Only Sheets whose name contains this (case-insensitive); empty = every Sheet.
   *  Unset = "Receipt of Funds". */
  folderNameFilter?: string;
}

/** Folder id from a Drive folder URL (…/drive/folders/<id>, …/u/0/folders/<id>) or a bare id. */
export function extractFolderId(url: string): string | null {
  const t = (url || '').trim();
  if (!t) return null;
  const m = t.match(/\/folders\/([a-zA-Z0-9_-]{10,})/) || t.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{15,}$/.test(t) ? t : null;
}

/** Every folder id in a block of text (several links, one per line / comma). */
export function extractFolderIds(text: string): string[] {
  const ids = (text || '').split(/[\s,]+/).map(extractFolderId).filter((x): x is string => !!x);
  return [...new Set(ids)];
}

/** The Google Sheets in a Drive folder, by name, via the service account (which
 *  must be able to see the folder). `serviceAccount` is the email to share with. */
export async function listFolderSpreadsheets(folderId: string): Promise<{ files: Array<{ id: string; name: string; path: string }>; folderName: string; serviceAccount: string }> {
  const params = new URLSearchParams({ folder: folderId });
  const headers: Record<string, string> = {};
  const accessKey = (import.meta as any).env?.VITE_APP_ACCESS_KEY;
  if (accessKey) headers['x-access-key'] = accessKey;
  let res: Response;
  try {
    res = await fetch(`/api/sheet-tab?${params.toString()}`, { headers });
  } catch (e) {
    throw new Error(`Couldn't list the Drive folder (${e instanceof Error ? e.message : String(e)}).`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !Array.isArray(body.files)) throw new Error(`Couldn't list the Drive folder: ${body?.error || `HTTP ${res.status}`}`);
  return {
    files: body.files.map((f: any) => ({ id: String(f.id), name: String(f.name || ''), path: String(f.path || f.name || '') })),
    folderName: String(body.folderName || ''),
    serviceAccount: String(body.serviceAccount || ''),
  };
}

/** Every visible tab of a workbook in one request (service account), as CSV.
 *  Waits and retries when Google's per-minute read quota is hit. */
export async function fetchWorkbookTabs(sheetId: string): Promise<Array<{ title: string; csv: string }>> {
  const params = new URLSearchParams({ sheetId, list: '1', all: '1' });
  const headers: Record<string, string> = {};
  const accessKey = (import.meta as any).env?.VITE_APP_ACCESS_KEY;
  if (accessKey) headers['x-access-key'] = accessKey;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`/api/sheet-tab?${params.toString()}`, { headers });
    } catch (e) {
      throw new Error(`Couldn't read the workbook (${e instanceof Error ? e.message : String(e)}).`);
    }
    if (res.status === 429 && attempt < 4) {
      await new Promise(r => setTimeout(r, 20000 * (attempt + 1)));
      continue;
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || !Array.isArray(body.tabs)) throw new Error(body?.error || `HTTP ${res.status}`);
    return body.tabs.map((t: any) => ({ title: String(t?.title || ''), csv: String(t?.csv || '') }));
  }
}

/** The workbook's tab names, in order (hidden tabs left out), via the
 *  service-account route. Throws when the sheet isn't shared with it. */
export async function listSheetTabs(sheetId: string): Promise<string[]> {
  const params = new URLSearchParams({ sheetId, list: '1' });
  const headers: Record<string, string> = {};
  const accessKey = (import.meta as any).env?.VITE_APP_ACCESS_KEY;
  if (accessKey) headers['x-access-key'] = accessKey;
  let res: Response;
  try {
    res = await fetch(`/api/sheet-tab?${params.toString()}`, { headers });
  } catch (e) {
    throw new Error(`Couldn't list the workbook's tabs (${e instanceof Error ? e.message : String(e)}). Add the tabs by name and untick "Import every tab".`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !Array.isArray(body.tabs)) {
    throw new Error(`Couldn't list the workbook's tabs: ${body?.error || `HTTP ${res.status}`}. Share the sheet with the service account, or add the tabs by name and untick "Import every tab".`);
  }
  return body.tabs.map((t: unknown) => String(t));
}

/** "0 → A, 1 → B, ..., 25 → Z, 26 → AA, 27 → AB, ..." */
export function columnLetter(idx: number): string {
  if (idx < 0) return '';
  let n = idx;
  let s = '';
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

/** Extract the spreadsheet ID from any Google Sheets URL form. */
export function extractSheetId(url: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  // Already an ID
  if (/^[a-zA-Z0-9_-]{20,}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

/** Fetch a tab's CSV from an arbitrary sheet (no hardcoded ID).
 *
 *  Tries the SERVICE-ACCOUNT route first (`/api/sheet-tab`), so a PRIVATE sheet
 *  shared only with the service account imports without "Anyone with the link".
 *  Falls back to the public gviz CSV URL for sheets that are link-viewable. */
export async function fetchTabFromSheet(sheetId: string, tabName: string): Promise<string> {
  let saError: string | null = null;
  // 1. Service-account-backed server route (works on a privately-shared sheet).
  try {
    const params = new URLSearchParams({ sheetId, tab: tabName });
    const headers: Record<string, string> = {};
    const accessKey = (import.meta as any).env?.VITE_APP_ACCESS_KEY;
    if (accessKey) headers['x-access-key'] = accessKey;
    const res = await fetch(`/api/sheet-tab?${params.toString()}`, { headers });
    if (res.ok) {
      const text = await res.text();
      if (text && text.trim()) return text;
    } else {
      const body = await res.json().catch(() => null);
      saError = body?.error || `service-account import failed (HTTP ${res.status}).`;
    }
  } catch (e) {
    // Network / endpoint-missing (e.g. local dev) — fall through to the public URL.
    saError = e instanceof Error ? e.message : String(e);
  }

  // 2. Fallback: public gviz CSV (only works when the sheet is link-viewable; a
  //    private sheet redirects to an HTML login page, which we must NOT treat as data).
  try {
    const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tabName)}`;
    const res = await fetch(url, { method: 'GET' });
    const ct = res.headers.get('content-type') || '';
    const text = res.ok ? await res.text() : '';
    if (text && !/^\s*</.test(text) && !ct.includes('text/html')) return text;
  } catch { /* handled below */ }

  // Both routes failed. Prefer the service-account message (that's the path set up
  // for a private sheet) over the generic public-sharing one.
  throw new Error(
    saError
      ? `Couldn't import tab "${tabName}". ${saError}`
      : `Failed to fetch tab "${tabName}". Share it with the service account email, or set the sheet to "Anyone with the link can view".`,
  );
}


/** Fetch the header row + first 5 sample rows of a tab for the column-mapping UI.
 *  Auto-detects WHICH row is the header: sheets often have a title/blank row 1
 *  with the real headers in row 2. We pick the earliest of the first few rows
 *  with the most non-empty cells (a title/blank row has few; the header row is
 *  fully populated; data rows that follow can't win because ties keep the earlier
 *  row), so a sheet whose headers live in row 2 maps correctly. */
export async function fetchTabPreview(
  sheetId: string,
  tabName: string,
  headerRow?: number,
): Promise<{ headers: string[]; sampleRows: string[][] }> {
  const csv = await fetchTabFromSheet(sheetId, tabName);
  const rows = parseCSV(csv);
  const nonEmpty = (r: string[]) => (r || []).reduce((n, c) => n + ((c || '').trim() ? 1 : 0), 0);
  let headerIdx: number;
  if (headerRow && headerRow >= 1) {
    // Explicit "Headers on Row N" from the configurator (1-based).
    headerIdx = Math.min(Math.floor(headerRow) - 1, Math.max(0, rows.length - 1));
  } else {
    headerIdx = 0;
    const scan = Math.min(rows.length, 4);
    for (let i = 1; i < scan; i++) {
      if (nonEmpty(rows[i]) > nonEmpty(rows[headerIdx])) headerIdx = i;
    }
  }
  const headers = rows[headerIdx] || [];
  const sampleRows = rows.slice(headerIdx + 1, headerIdx + 6);
  return { headers, sampleRows };
}

/**
 * Best-effort column auto-detection from header text. Returns a ColumnMap
 * where each field points at the first column whose header matches a known
 * keyword pattern, or undefined if nothing matches.
 *
 * Accepts ONE OR MORE header rows: some sheets put a title/blank in row 1 and
 * the real headers in row 2, so each field is matched against every provided
 * row and resolves to the first column that matches in ANY of them.
 */
export function autoDetectColumns(...headerRows: string[][]): ColumnMap {
  const rows = headerRows.filter(r => Array.isArray(r) && r.length > 0);
  const lowerRows = (rows.length ? rows : [[]]).map(r => r.map(h => (h || '').trim().toLowerCase()));
  const width = lowerRows.reduce((w, r) => Math.max(w, r.length), 0);
  const find = (test: (h: string) => boolean): number | undefined => {
    for (let c = 0; c < width; c++) {
      if (lowerRows.some(lr => lr[c] !== undefined && test(lr[c]))) return c;
    }
    return undefined;
  };
  return {
    customer: find(h => /^customer$|^client$/.test(h) || h === 'customer name'),
    shipTo: find(h => /ship[- ]?to/.test(h) || h === 'location' || h === 'destination'),
    poNumber: find(h => h === 'po' || h === 'po #' || h === 'po number' || /purchase order/.test(h)),
    product: find(h => h === 'product' || h === 'sku' || h === 'item'),
    carrier: find(h => /carrier|trucking/.test(h)),
    bolNumber: find(h => h === 'bol' || h === 'bol #' || h === 'bol number' || /bill of lading/.test(h) || /^bol date$/.test(h)),
    shipmentDate: find(h => /^load(?:ing)? date$|^ship(?:ment)? date$|^bol date$/.test(h)),
    deliveryDate: find(h => /^deliver(?:y)? date$/.test(h)),
    quantityMT: find(h => !/scaled/.test(h) && /^qty|quantity|^ordered qty|qty shipped/.test(h)),
    scaledQtyMt: find(h => /scaled/.test(h) && /qty|quantity|weight|mt/.test(h)),
    invoiceNumber: find(h => h === 'invoice #' || h === 'invoice no' || h === 'invoice number'),
    status: find(h => h === 'status' || /cancel/.test(h)),
    contractNumber: find(h => h === 'contract' || h === 'contract #' || h === 'contract number' || h === 'p contract'),
    splitNumber: find(h => h === 'split' || h === 'split #' || h === 'split number' || h === 'split no'),
    pricePerMt: find(h => /^price\s*(per\s*)?mt$|^price\/mt$|^unit price$/.test(h)),
    bay: find(h => h === 'bay' || h === 'dock' || h === 'bay #' || h === 'dock #'),
    appointmentTime: find(h => h === 'time' || h === 'appointment' || h === 'appt time' || h === 'appointment time'),
    fromLocation: find(h => h === 'from' || h === 'origin' || h === 'from location' || /^transfer from$|^ship from$/.test(h)),
    toLocation: find(h => h === 'to' || h === 'destination' || h === 'to location' || /^transfer to$|^ship to$/.test(h)),
    transferNumber: find(h => h === 'transfer' || h === 'transfer #' || h === 'transfer no' || h === 'transfer number' || h === 'transfer no.'),
    lotCode: find(h => h === 'lot' || h === 'lot #' || h === 'lot code' || h === 'lot no' || h === 'lot#'),
    papsNo: find(h => h === 'paps' || h === 'paps #' || h === 'paps no' || h === 'paps no.' || h === 'paps number'),
    customsEntryNo: find(h => /customs entry|entry no|entry number|entry #/.test(h) || h === 'customs entry' || h === 'customs no'),
    reversals: find(h => /reversal/.test(h)),
    brix: find(h => h === 'brix' || /brix/.test(h)),
    // Prefer a real "silo" header; fall back to a "tank" header (preserves the
    // pre-lot-code transfer behaviour where tank stood in for silo).
    silo: find(h => h === 'silo' || /silo/.test(h)) ?? find(h => /tank/.test(h)),
    trailerNo: find(h => h === 'trailer' || h === 'trailer #' || h === 'trailer no' || /trailer/.test(h)),
    portOfEntry: find(h => /port of entry|port/.test(h)),
    htsCode: find(h => /hts|harmonized|tariff/.test(h)),
    countryOfOrigin: find(h => /country of origin|country|origin country/.test(h)),
    // Lot-code testing-log columns.
    tankNumber: find(h => h === 'tank' || h === 'tank #' || h === 'tank no' || h === 'tank no.' || h === 'tank number' || /tank/.test(h)),
    sugarType: find(h => h === 'sugar type' || h === 'sugar' || h === 'type'),
    ph: find(h => h === 'ph' || h === 'p.h.' || h === 'p.h'),
    color: find(h => /colou?r/.test(h)),
    temperature: find(h => h === 'temp' || h === 'temp °c' || h === 'temp c' || /temperature/.test(h)),
    invert: find(h => /invert/.test(h)),
    ash: find(h => h === 'ash'),
    moisture: find(h => /moisture/.test(h)),
    flavourOdourOk: find(h => /flavou?r|odou?r/.test(h)),
    testerName: find(h => h === 'tester' || h === 'tester name' || h === 'tested by' || h === 'analyst' || h === 'technician'),
    notes: find(h => h === 'notes' || h === 'note' || h === 'comments' || h === 'remarks'),
    weeklyVerification: find(h => /weekly verif|weekly check|verification/.test(h)),
    category: find(h => h === 'category' || h === 'conv' || h === 'conv/org' || h === 'conventional/organic' || /conventional|organic/.test(h)),
    customerPo: find(h => h === 'customer po' || h === 'customer po #' || h === 'cust po' || h === 'po' || h === 'po #' || h === 'po number'),
    // Granulated loading-log columns. color/moisture above grab the plain column
    // first (earlier in the sheet), so the "…confirmed on COA %" variants below
    // only match their own headers.
    qtyMt: find(h => /^qty\s*mt$|^quantity\s*mt$|qty\s*\(mt\)|quantity\s*\(mt\)/.test(h)),
    exitTime: find(h => /exit\s*time|departure\s*time/.test(h)),
    loadedFrom: find(h => /loaded\s*from/.test(h)),
    sugarUsed: find(h => /sugar\s*used/.test(h)),
    colorConfirmedCoa: find(h => /colou?r.*coa|colou?r.*confirmed/.test(h)),
    moistureConfirmedCoa: find(h => /moisture.*coa|moisture.*confirmed/.test(h)),
    sucrose: find(h => /sucrose/.test(h)),
    foreignMaterial: find(h => /foreign\s*mate?rial/.test(h)),
    sievingResults: find(h => /sieving|sieve/.test(h)),
    initials: find(h => h === 'initials' || h === 'initial' || h === 'init'),
    // temperature above grabs the plain "Temperature" column first; the loading-bay
    // and atmospheric variants below only match their own more-specific headers.
    arrivalTime: find(h => /arrival\s*time/.test(h)),
    loaderName: find(h => /loader\s*name/.test(h) || h === 'loader'),
    tempLoadingBay: find(h => /loading\s*bay/.test(h)),
    atmosphericTemp: find(h => /atmospheric/.test(h)),
    sugarLumpsGrams: find(h => /sugar\s*lumps|lumps/.test(h)),
  };
}

/** Parse a tab using a caller-supplied column map. */
export function parseConfiguredTab(
  rows: string[][],
  tab: ConfiguredTab,
): ParsedOrderRow[] {
  // Data begins on the row AFTER the column titles. "Headers on Row N" (1-based)
  // → titles at index N-1, data starts at index N. Defaults to headers on row 1.
  const dataStart = Math.max(1, Math.floor(tab.headerRow || 1));
  if (rows.length <= dataStart) return [];
  const cm = tab.columns;
  const cell = (row: string[], idx: number | undefined): string =>
    idx === undefined || idx < 0 ? '' : (row[idx] ?? '').trim();

  const skipPrefixes = (tab.skipPoPrefixes || []).map(p => p.toUpperCase());

  const out: ParsedOrderRow[] = [];
  for (let i = dataStart; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0) continue;

    const customer = cell(row, cm.customer);
    const shipTo = cell(row, cm.shipTo);
    const po = cell(row, cm.poNumber);
    let product = cell(row, cm.product);
    const carrier = cell(row, cm.carrier);
    const bol = cell(row, cm.bolNumber);
    const qtyRaw = cell(row, cm.quantityMT);
    const shipDateRaw = cell(row, cm.shipmentDate);
    const delivDateRaw = cell(row, cm.deliveryDate);
    const invoiceVal = cell(row, cm.invoiceNumber);
    const contractRaw = cell(row, cm.contractNumber);
    const splitRaw = cell(row, cm.splitNumber);
    const priceRawC = cell(row, cm.pricePerMt);
    const bayRaw = cell(row, cm.bay);
    const apptTimeRaw = cell(row, cm.appointmentTime);
    const fromRaw = cell(row, cm.fromLocation);
    const toRaw = cell(row, cm.toLocation);
    const transferNoRaw = cell(row, cm.transferNumber);
    const lotRaw = cell(row, cm.lotCode);
    const papsRaw = cell(row, cm.papsNo);
    const scaledRaw = cell(row, cm.scaledQtyMt);
    const customsEntryRaw = cell(row, cm.customsEntryNo);
    const reversalsRaw = cell(row, cm.reversals);
    const brixRaw = cell(row, cm.brix);
    const siloRaw = cell(row, cm.silo);
    const trailerRaw = cell(row, cm.trailerNo);
    const portOfEntryRaw = cell(row, cm.portOfEntry);
    const htsCodeRaw = cell(row, cm.htsCode);
    const countryRaw = cell(row, cm.countryOfOrigin);
    const tankRaw = cell(row, cm.tankNumber);
    const sugarTypeRaw = cell(row, cm.sugarType);
    const phRaw = cell(row, cm.ph);
    const colorRaw = cell(row, cm.color);
    const temperatureRaw = cell(row, cm.temperature);
    const invertRaw = cell(row, cm.invert);
    const ashRaw = cell(row, cm.ash);
    const moistureRaw = cell(row, cm.moisture);
    const flavourOdourRaw = cell(row, cm.flavourOdourOk);
    const testerRaw = cell(row, cm.testerName);
    const notesRaw = cell(row, cm.notes);
    const weeklyVerificationRaw = cell(row, cm.weeklyVerification);
    const categoryRaw = cell(row, cm.category);
    const customerPoRaw = cell(row, cm.customerPo);
    const qtyMtRaw = cell(row, cm.qtyMt);
    const exitTimeRaw = cell(row, cm.exitTime);
    const loadedFromRaw = cell(row, cm.loadedFrom);
    const sugarUsedRaw = cell(row, cm.sugarUsed);
    const colorConfirmedCoaRaw = cell(row, cm.colorConfirmedCoa);
    const moistureConfirmedCoaRaw = cell(row, cm.moistureConfirmedCoa);
    const sucroseRaw = cell(row, cm.sucrose);
    const foreignMaterialRaw = cell(row, cm.foreignMaterial);
    const sievingResultsRaw = cell(row, cm.sievingResults);
    const initialsRaw = cell(row, cm.initials);
    const arrivalTimeRaw = cell(row, cm.arrivalTime);
    const loaderNameRaw = cell(row, cm.loaderName);
    const tempLoadingBayRaw = cell(row, cm.tempLoadingBay);
    const atmosphericTempRaw = cell(row, cm.atmosphericTemp);
    const sugarLumpsGramsRaw = cell(row, cm.sugarLumpsGrams);
    let status = cell(row, cm.status);

    // Empty / placeholder row — skip. Transfer rows may have no customer/BOL,
    // so from/to/transfer-number presence also counts as a non-empty row. A lot-
    // code row may carry only a lot number, a date or a tank. (Entity converters
    // still validate/skip rows that lack the fields they actually require.)
    if (!customer && !bol && !po && !product && !fromRaw && !toRaw && !transferNoRaw && !lotRaw && !shipDateRaw && !tankRaw) continue;
    if (bol.toLowerCase() === 'bl number') continue;
    if (skipPrefixes.some(p => po.toUpperCase().startsWith(p))) continue;

    // Cancel signal: any cell in the row containing "cancel", "void", "cxl",
    // "dnl", or just "x". The mapped Status column is checked first by
    // virtue of being read into `status` above.
    if (!status && rowHasCancelKeyword(row)) {
      status = 'CANCELLED (keyword in row)';
    }
    // The shipment log cancels a load by typing "cancelled" into its Ordered
    // Qty cell — honour that even when a Status column is mapped and non-empty.
    if (!isCancelledStatus(status) && /cancel|\bcxl\b|\bvoid\b/i.test(qtyRaw)) {
      status = 'CANCELLED (quantity cell)';
    }

    if (!product && tab.productFallback) product = tab.productFallback;

    const shipmentDate = parseSheetDate(shipDateRaw);
    const deliveryDate = parseSheetDate(delivDateRaw) || shipmentDate;
    const qty = parseFloat(qtyRaw);

    out.push({
      tab: tab.tabName,
      rowIdx: i + 1,
      bolNumber: bol,
      poNumber: po,
      customerName: customer,
      shipToName: shipTo,
      productRaw: product,
      carrierName: carrier,
      shipmentDate,
      deliveryDate,
      // NaN here when the cell was blank or non-numeric — the converter
      // skips those rows with a clear reason rather than importing qty 0.
      quantityMT: qty,
      scaledQtyMt: (() => { const n = parseFloat((scaledRaw || '').replace(/,/g, '')); return Number.isFinite(n) && n > 0 ? n : undefined; })(),
      invoiceNumber: invoiceVal,
      status,
      contractNumber: contractRaw,
      splitNumber: splitRaw,
      pricePerMt: (() => { const n = parseFloat(priceRawC); return Number.isFinite(n) ? n : 0; })(),
      bay: bayRaw,
      appointmentTime: apptTimeRaw,
      fromLocation: fromRaw,
      toLocation: toRaw,
      transferNumber: transferNoRaw,
      lotCode: lotRaw,
      papsNo: papsRaw,
      customsEntryNo: customsEntryRaw,
      reversals: reversalsRaw,
      brix: brixRaw,
      silo: siloRaw,
      trailerNo: trailerRaw,
      portOfEntry: portOfEntryRaw,
      htsCode: htsCodeRaw,
      countryOfOrigin: countryRaw,
      tankNumber: tankRaw,
      sugarType: sugarTypeRaw,
      ph: phRaw,
      color: colorRaw,
      temperature: temperatureRaw,
      invert: invertRaw,
      ash: ashRaw,
      moisture: moistureRaw,
      flavourOdourOk: flavourOdourRaw,
      testerName: testerRaw,
      notes: notesRaw,
      weeklyVerification: weeklyVerificationRaw,
      category: categoryRaw,
      customerPo: customerPoRaw,
      qtyMt: qtyMtRaw,
      exitTime: exitTimeRaw,
      loadedFrom: loadedFromRaw,
      sugarUsed: sugarUsedRaw,
      colorConfirmedCoa: colorConfirmedCoaRaw,
      moistureConfirmedCoa: moistureConfirmedCoaRaw,
      sucrose: sucroseRaw,
      foreignMaterial: foreignMaterialRaw,
      sievingResults: sievingResultsRaw,
      initials: initialsRaw,
      arrivalTime: arrivalTimeRaw,
      loaderName: loaderNameRaw,
      tempLoadingBay: tempLoadingBayRaw,
      atmosphericTemp: atmosphericTempRaw,
      sugarLumpsGrams: sugarLumpsGramsRaw,
    });
  }
  return out;
}

/**
 * Like parsedRowsToOrders but lets each ParsedOrderRow carry the tab's
 * expectedFormat + netWeightPerUnitKg override (looked up via tab name).
 * Falls back to tabDefaults() when the configured tab has no override —
 * preserves the LIQ/TOT/DRY/Molasses behaviour when those names are used.
 */
export function parsedRowsToOrdersConfigured(
  parsed: ParsedOrderRow[],
  configured: ConfiguredTab[],
  existingOrders: Order[],
  customers: Customer[],
  skus: SKU[],
  qaProducts: QAProduct[],
  carriers: Carrier[],
  existingInvoices: Invoice[] = [],
): OrderSyncResult {
  const tabByName = new Map<string, ConfiguredTab>();
  for (const t of configured) tabByName.set(t.tabName, t);
  // Monkey-patch resolveProduct + lineItem construction by re-implementing the
  // body of parsedRowsToOrders here so we can pick per-tab expectedFormat /
  // netWeightPerUnit. (Kept inline rather than refactoring the older function
  // to avoid disturbing the existing hardcoded sync.)
  const result: OrderSyncResult = { newOrders: [], updatedOrders: [], skipped: [], errors: [] };
  // Map existing orders by BOL and by PO so a matching row can UPDATE the order
  // (fill missing fields) instead of being skipped.
  const existingOrderByBol = new Map<string, Order>();
  const existingOrderByPo = new Map<string, Order>();
  for (const o of existingOrders) {
    const b = (o.bolNumber || '').trim().toUpperCase();
    const p = poKey(o.po); // NUMERIC-value PO key ("PO10115420" == "10115420")
    if (b && !existingOrderByBol.has(b)) existingOrderByBol.set(b, o);
    if (p && !existingOrderByPo.has(p)) existingOrderByPo.set(p, o);
  }
  const addedBOLs = new Set<string>();
  const addedPOs = new Set<string>();
  const updatedIds = new Set<string>();

  // BOLs / POs that have already been invoiced (excluding Cancelled / Credit) —
  // an invoiced BOL or PO can no longer be an order, so skip those rows.
  // An invoice renamed to a unique "<BOL>-N" still answers to its sheet BOL here.
  const billedInvoices = existingInvoices.filter(i => i.status !== 'Cancelled' && i.status !== 'Credit');
  const invoicedBols = new Set(billedInvoices.flatMap(invoiceBolKeys));
  const invoicedPos = new Set(billedInvoices.map(i => poKey(i.po)).filter(Boolean));

  // PO keys still carried by a LIVE (not cancelled) sheet row. A cancelled row
  // may only cancel an order by PO alone when no live row reuses that PO — a
  // load is sometimes cancelled and re-booked under the same PO with a new BOL,
  // and that re-booked order must not be cancelled.
  const livePos = new Set(parsed.filter(r => !isCancelledStatus(r.status)).map(r => poKey(r.poNumber)).filter(Boolean));

  // A BOL match only identifies the SAME shipment when the POs agree (or one
  // side has none). Orders sometimes carry a WRONG BOL that really belongs to
  // another customer's load (Nortera 117294-012 held Yaya's L5000999); a
  // BOL-only comparison then mis-reads that order as billed / as a different
  // shipment, and it can never be cancelled or corrected from the sheet.
  const poAgrees = (a: string | undefined, b: string | undefined) => {
    const ka = poKey(a); const kb = poKey(b);
    return !ka || !kb || ka === kb;
  };
  const invoicePosByBol = new Map<string, string[]>();
  for (const i of billedInvoices) {
    for (const b of invoiceBolKeys(i)) {
      const arr = invoicePosByBol.get(b); if (arr) arr.push(i.po || ''); else invoicePosByBol.set(b, [i.po || '']);
    }
  }
  const isOrderBilled = (o: Order): boolean => {
    const op = poKey(o.po);
    if (op && invoicedPos.has(op)) return true;
    const ob = (o.bolNumber || '').trim().toUpperCase();
    return !!ob && (invoicePosByBol.get(ob) || []).some(ip => poAgrees(ip, o.po));
  };

  for (const r of parsed) {
    try {
      if (isCancelledStatus(r.status)) {
        // The sheet cancelled this load. Skipping the row isn't enough: an order
        // already imported for it would stay live forever. Cancel that order —
        // matched by exact BOL, else by PO when no live row still uses the PO.
        // Never touches a Completed / already-Cancelled or invoiced order.
        const bolC = (r.bolNumber || '').trim().toUpperCase();
        const poC = poKey(r.poNumber);
        const byBolC = bolC ? existingOrderByBol.get(bolC) : undefined;
        const target = (byBolC && poAgrees(byBolC.po, r.poNumber) ? byBolC : undefined)
          || (poC && !livePos.has(poC) ? existingOrderByPo.get(poC) : undefined);
        if (target && !updatedIds.has(target.id) && !isOrderBilled(target)
            && target.status !== 'Cancelled' && target.status !== 'Completed') {
          // The sheet is authoritative for the BOL — take it as well.
          const sheetBol = (r.bolNumber || '').trim();
          const patch: Partial<Order> = { status: 'Cancelled' };
          if (sheetBol && sheetBol.toUpperCase() !== (target.bolNumber || '').trim().toUpperCase()) patch.bolNumber = sheetBol;
          result.updatedOrders!.push(stripUndefined({ ...target, ...patch }));
          updatedIds.add(target.id);
          continue;
        }
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Row marked cancelled (Status column)' });
        continue;
      }
      if (isInvoicedValue(r.invoiceNumber)) {
        // An invoiced row never creates or fills an order — BUT the sheet is still
        // authoritative for the BOL. When this PO already belongs to an order
        // whose BOL differs (e.g. an app-assigned BOL on an emailed order), carry
        // the sheet's BOL onto it. Otherwise the order keeps a BOL that matches
        // neither the sheet nor the invoice, and lingers in the Orders table
        // after it has been billed. Same PO-drives-BOL rule as the open-row path
        // below; deferred when the sheet BOL already identifies a DIFFERENT order.
        const bolI = (r.bolNumber || '').trim();
        const poI = poKey(r.poNumber);
        const byPo = poI ? existingOrderByPo.get(poI) : undefined;
        const byBol = bolI ? existingOrderByBol.get(bolI.toUpperCase()) : undefined;
        if (byPo && bolI && !updatedIds.has(byPo.id)
            && (byPo.bolNumber || '').trim().toUpperCase() !== bolI.toUpperCase()
            && (!byBol || byBol.id === byPo.id || !poAgrees(byBol.po, r.poNumber))) {
          const updated = stripUndefined({ ...byPo, bolNumber: bolI });
          result.updatedOrders!.push(updated);
          updatedIds.add(byPo.id);
          existingOrderByBol.set(bolI.toUpperCase(), updated);
          continue;
        }
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: `Already invoiced (${r.invoiceNumber.trim()})` });
        continue;
      }
      // Require an explicit BOL — see comment in parsedRowsToOrders. Empty
      // BOLs caused the app's backfill to assign phantom P0000XX numbers.
      if (!r.bolNumber || !r.bolNumber.trim()) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Row has no BOL number' });
        continue;
      }
      if (!r.shipmentDate) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Row has no shipment date' });
        continue;
      }
      // Skip blank / non-numeric / zero quantities — see parsedRowsToOrders.
      if (!Number.isFinite(r.quantityMT) || r.quantityMT <= 0) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Quantity is blank or not a positive number' });
        continue;
      }
      // One-truckload cap — see parsedRowsToOrders for rationale.
      if (r.quantityMT > MAX_ORDER_MT) {
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber,
          reason: `Quantity ${r.quantityMT} MT exceeds the ${MAX_ORDER_MT} MT maximum per order`,
        });
        continue;
      }
      const bolU = r.bolNumber.trim().toUpperCase();
      const poU = poKey(r.poNumber); // NUMERIC-value PO key

      // Already invoiced? An invoiced BOL/PO can no longer be an order — skip
      // (otherwise an order sync would re-create the order an invoice import removed).
      if ((bolU && invoicedBols.has(bolU)) || (poU && invoicedPos.has(poU))) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'BOL/PO already invoiced — no longer an order' });
        continue;
      }

      // Per-tab defaults: explicit overrides from config > built-in tabDefaults
      const explicit = tabByName.get(r.tab);
      const builtIn = tabDefaults(r.tab);
      const tabFormat = explicit?.expectedFormat ?? builtIn.expectedFormat;
      // BOL-prefix override: per the user's numbering scheme, a BOL that
      // starts with "B" is a Bulk order and "P" is Packaged (bagged). When
      // the prefix is one of those, force the format hint to the right
      // value so a Bulk BOL can never silently resolve to a packaged QA
      // (the GC45 / 20kg GC45 bug). The prefix takes precedence over the
      // tab-level hint when they disagree.
      const bolPrefix = (r.bolNumber || '').trim().charAt(0).toUpperCase();
      const netWeightPerUnitKg = explicit?.netWeightPerUnitKg ?? builtIn.netWeightPerUnitKg;
      let expectedFormat = tabFormat;
      // A tote tab's rows are totes whatever the BOL prefix (Sherman's tote
      // BOLs start with "B" too) — the prefix only steers bulk/bag tabs.
      if (!(netWeightPerUnitKg > 0)) {
        if (bolPrefix === 'B') expectedFormat = 'Bulk';
        else if (bolPrefix === 'P') expectedFormat = 'Bagged';
      }

      const customerCanonical = resolveCustomer(r.customerName, customers);
      const productRefs = resolveProduct(r.productRaw, skus, qaProducts, expectedFormat);
      // Tote rows carry the per-unit weight in the name ("1000kg GC100").
      const orderProductName = unitizedProductName(productRefs.productName, netWeightPerUnitKg);
      const carrierCanonical = resolveCarrier(r.carrierName, carriers);

      // totalWeight is stored in MT (the app's display convention multiplies
      // by 1000 to render kg). See the comment in parsedRowsToOrders.
      const totalWeightMT = r.quantityMT;
      const totalWeightKg = totalWeightMT * 1000; // for the tote-qty division
      const isTote = netWeightPerUnitKg > 0;
      const qty = isTote
        ? Math.round(totalWeightKg / netWeightPerUnitKg)
        : totalWeightMT;

      // Pricing from the sheet's Price/MT column. mtAmount is $/MT; lineAmount =
      // weight(MT) × $/MT; unitAmount = $/MT × per-unit weight(MT). When the
      // column is blank these stay 0 (so the orders table shows no price).
      const pricePerMt = Number.isFinite(r.pricePerMt) && r.pricePerMt > 0 ? r.pricePerMt : 0;
      const mtAmount = pricePerMt;
      const unitAmount = Math.round(mtAmount * (netWeightPerUnitKg / 1000) * 100) / 100;
      const lineAmount = Math.round(totalWeightMT * mtAmount * 100) / 100;

      // Resolve the sheet's ship-to text against this customer's saved
      // shipToLocations. Match on name (case-insensitive). When unmatched,
      // leave shipToLocationId blank — the orders table will show "—".
      const customerRec = customers.find(c => c.name === customerCanonical);
      let shipToLocationId: string | undefined;
      if (r.shipToName && customerRec?.shipToLocations?.length) {
        const want = r.shipToName.trim().toLowerCase();
        const match = customerRec.shipToLocations.find(l => (l.name || '').trim().toLowerCase() === want)
          || customerRec.shipToLocations.find(l => {
            const ln = (l.name || '').trim().toLowerCase();
            return ln && (ln.includes(want) || want.includes(ln));
          });
        if (match) shipToLocationId = match.id;
      }

      // Duplicate of a row we already imported as new in this same run → skip.
      if ((bolU && addedBOLs.has(bolU)) || (poU && addedPOs.has(poU))) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Duplicate of an order already imported in this run' });
        continue;
      }

      const blank = (v: unknown) => v === undefined || v === null || v === '';
      // Shared "fill in only the blank fields" patch — never overwrites a value.
      const fillBlanks = (o: Order): Partial<Order> => {
        const p: Partial<Order> = {};
        if (blank(o.contractNumber) && r.contractNumber) p.contractNumber = r.contractNumber;
        if (blank(o.carrier) && carrierCanonical) p.carrier = carrierCanonical;
        if (blank(o.shipmentDate) && r.shipmentDate) p.shipmentDate = r.shipmentDate;
        if (blank(o.deliveryDate) && r.deliveryDate) p.deliveryDate = r.deliveryDate;
        if (blank(o.location) && explicit?.defaultLocation) p.location = explicit.defaultLocation;
        if (blank(o.splitNumber) && r.splitNumber) p.splitNumber = r.splitNumber;
        if (blank(o.lotCode) && r.lotCode) p.lotCode = r.lotCode;
        if (blank(o.papsNo) && r.papsNo) p.papsNo = r.papsNo;
        if (blank(o.customsEntryNo) && r.customsEntryNo) p.customsEntryNo = r.customsEntryNo;
        if (blank(o.scaledQtyMt) && r.scaledQtyMt) p.scaledQtyMt = r.scaledQtyMt;
        if (blank(o.shipToLocationId) && shipToLocationId) p.shipToLocationId = shipToLocationId;
        return p;
      };
      // Price/MT backfill: when the order carries no amount yet, set each unpriced
      // line's $/MT from the sheet and recompute the order total.
      const addPriceBackfill = (o: Order, patch: Partial<Order>) => {
        if (pricePerMt > 0 && (!o.amount || o.amount === 0)) {
          let lineChanged = false;
          const newLineItems = (o.lineItems || []).map(li => {
            if (li.mtAmount && li.mtAmount > 0) return li; // already priced — leave it
            lineChanged = true;
            const tw = li.totalWeight || 0;
            return { ...li, mtAmount: pricePerMt, lineAmount: Math.round(tw * pricePerMt * 100) / 100 };
          });
          if (lineChanged) {
            patch.lineItems = newLineItems;
            patch.amount = Math.round(newLineItems.reduce((s, li) => s + (li.lineAmount || 0), 0) * 100) / 100;
          }
        }
      };

      const orderByBol = bolU ? (existingOrderByBol.get(bolU) || null) : null;
      const orderByPo = poU ? (existingOrderByPo.get(poU) || null) : null;

      // PO match drives the BOL: the customer PO is the stable reference and the
      // imported sheet is authoritative for BOL numbers, so when this PO already
      // belongs to an order, REPLACE that order's BOL with the imported one and
      // fill any blanks. Defer to an exact-BOL match only when the imported BOL
      // already identifies a DIFFERENT order (so a PO spanning several BOLs isn't
      // mis-assigned to the wrong shipment).
      // The sheet BOL is taken even when another order holds it under a
      // DIFFERENT PO (that order's BOL is the wrong one); we only defer to the
      // BOL match when it is the same PO split across several BOLs.
      if (orderByPo && (!orderByBol || orderByBol.id === orderByPo.id || !poAgrees(orderByBol.po, r.poNumber))) {
        if (updatedIds.has(orderByPo.id)) {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Existing order already updated earlier in this run' });
          continue;
        }
        const patch = fillBlanks(orderByPo);
        if (bolU && (orderByPo.bolNumber || '').trim().toUpperCase() !== bolU) patch.bolNumber = r.bolNumber.trim();
        addPriceBackfill(orderByPo, patch);
        if (Object.keys(patch).length > 0) {
          const updated = stripUndefined({ ...orderByPo, ...patch });
          result.updatedOrders!.push(updated);
          updatedIds.add(orderByPo.id);
          if (bolU) existingOrderByBol.set(bolU, updated); // keep map consistent for later rows
        } else {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Existing order already has all the available info' });
        }
        continue;
      }

      // Exact BOL match (a different order than the PO match, or no PO match) —
      // the unique shipment identifier; fill in only its blank fields.
      if (orderByBol && !poAgrees(orderByBol.po, r.poNumber)) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: `BOL is on order PO ${orderByBol.po} (different PO) — check the BOL in the sheet or the order` });
        continue;
      }
      if (orderByBol) {
        if (updatedIds.has(orderByBol.id)) {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Existing order already updated earlier in this run' });
          continue;
        }
        const patch = fillBlanks(orderByBol);
        addPriceBackfill(orderByBol, patch);
        if (Object.keys(patch).length > 0) {
          result.updatedOrders!.push(stripUndefined({ ...orderByBol, ...patch }));
          updatedIds.add(orderByBol.id);
        } else {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, poNumber: r.poNumber, reason: 'Existing order already has all the available info' });
        }
        continue;
      }

      const lineItem: OrderLineItem = {
        id: `LI-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        productName: orderProductName,
        qty,
        contractNumber: r.contractNumber || '',
        netWeightPerUnit: netWeightPerUnitKg,
        totalWeight: totalWeightMT,
        unitAmount,
        mtAmount,
        lineAmount,
        // Optional fields — omit when missing so Firestore doesn't choke
        // on undefined values.
        ...(productRefs.productDisplayName ? { productDisplayName: productRefs.productDisplayName } : {}),
        ...(productRefs.productKey ? { productKey: productRefs.productKey } : {}),
      };

      // Build the order WITHOUT undefined-valued optional fields. Firestore
      // rejects writes containing `undefined`; conditional spread keeps
      // empty optionals out of the document entirely.
      const newOrder: Order = {
        id: `ORD-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        bolNumber: r.bolNumber,
        customer: customerCanonical,
        product: productRefs.productDisplayName || orderProductName,
        po: r.poNumber,
        date: r.shipmentDate,
        shipmentDate: r.shipmentDate,
        deliveryDate: r.deliveryDate || '',
        status: 'Open',
        lineItems: [lineItem],
        amount: lineAmount,
        ...(r.contractNumber ? { contractNumber: r.contractNumber } : {}),
        ...(r.splitNumber ? { splitNumber: r.splitNumber } : {}),
        ...(carrierCanonical ? { carrier: carrierCanonical } : {}),
        ...(explicit?.defaultLocation ? { location: explicit.defaultLocation } : {}),
        ...(shipToLocationId ? { shipToLocationId } : {}),
        ...(r.papsNo ? { papsNo: r.papsNo } : {}),
        ...(r.customsEntryNo ? { customsEntryNo: r.customsEntryNo } : {}),
        ...(r.lotCode ? { lotCode: r.lotCode } : {}),
        ...(r.scaledQtyMt ? { scaledQtyMt: r.scaledQtyMt } : {}),
      };
      result.newOrders.push(stripUndefined(newOrder));
      if (bolU) addedBOLs.add(bolU);
      if (poU) addedPOs.add(poU);
    } catch (err) {
      result.errors.push({ tab: r.tab, rowIdx: r.rowIdx, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/**
 * Run a sync against an arbitrary sheet/config. Errors fetching individual
 * tabs are surfaced via the errors array — successful tabs still import.
 */
export async function syncOrdersFromConfig(
  config: SheetImportConfig,
  ctx: {
    existingOrders: Order[];
    customers: Customer[];
    skus: SKU[];
    qaProducts: QAProduct[];
    carriers: Carrier[];
    existingInvoices?: Invoice[];
  },
): Promise<OrderSyncResult> {
  const allParsed: ParsedOrderRow[] = [];
  const fetchErrors: OrderSyncResult['errors'] = [];

  for (const tab of config.tabs) {
    try {
      const csv = await fetchTabFromSheet(config.sheetId, tab.tabName);
      const rows = parseCSV(csv);
      allParsed.push(...parseConfiguredTab(rows, tab));
    } catch (err) {
      fetchErrors.push({
        tab: tab.tabName,
        rowIdx: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const result = parsedRowsToOrdersConfigured(
    allParsed,
    config.tabs,
    ctx.existingOrders,
    ctx.customers,
    ctx.skus,
    ctx.qaProducts,
    ctx.carriers,
    ctx.existingInvoices || [],
  );
  result.errors.unshift(...fetchErrors);
  return result;
}

/**
 * Default preset that reproduces the original hardcoded behaviour — same
 * sheet, same four tabs, same column indices. Saved as the built-in
 * preset so users can start from this and tweak.
 */
export const DEFAULT_ORDER_IMPORT_CONFIG: SheetImportConfig = {
  name: 'Sucro Shipment Log (default)',
  sheetId: ORDER_SHEET_ID,
  tabs: [
    {
      tabName: 'LIQ',
      expectedFormat: 'Liquid',
      netWeightPerUnitKg: 0,
      columns: { customer: 5, shipTo: 6, poNumber: 7, product: 8, carrier: 9, bolNumber: 11, quantityMT: 12, shipmentDate: 1, deliveryDate: 3, contractNumber: 22, splitNumber: 17, pricePerMt: 23, invoiceNumber: COL_BV_INDEX },
    },
    {
      tabName: 'TOT',
      expectedFormat: 'Tote',
      netWeightPerUnitKg: 1000,
      columns: { customer: 5, shipTo: 6, poNumber: 7, product: 8, carrier: 9, bolNumber: 11, quantityMT: 12, shipmentDate: 1, deliveryDate: 3, contractNumber: 22, splitNumber: 17, pricePerMt: 23, invoiceNumber: COL_BV_INDEX },
    },
    {
      tabName: 'DRY',
      expectedFormat: 'Bulk',
      netWeightPerUnitKg: 0,
      columns: { customer: 5, shipTo: 6, poNumber: 7, product: 8, carrier: 9, bolNumber: 11, quantityMT: 12, shipmentDate: 1, deliveryDate: 3, contractNumber: 22, splitNumber: 17, pricePerMt: 23, invoiceNumber: COL_BV_INDEX },
    },
    {
      tabName: 'Molasses',
      expectedFormat: 'Liquid',
      netWeightPerUnitKg: 0,
      productFallback: 'Molasses',
      skipPoPrefixes: ['TRANSFER'],
      columns: { customer: 3, poNumber: 4, carrier: 10, bolNumber: 9, quantityMT: 6, shipmentDate: 1, contractNumber: 13 },
    },
  ],
};

/** Canonical field list for the column-mapping UI (label + key). */
export const ORDER_FIELDS: Array<{ key: keyof ColumnMap; label: string; required?: boolean }> = [
  { key: 'customer', label: 'Customer', required: true },
  { key: 'shipTo', label: 'Ship To (customer site)' },
  { key: 'poNumber', label: 'PO Number' },
  { key: 'product', label: 'Product' },
  { key: 'carrier', label: 'Carrier' },
  { key: 'bolNumber', label: 'BOL Number', required: true },
  { key: 'shipmentDate', label: 'Shipment Date', required: true },
  { key: 'deliveryDate', label: 'Delivery Date' },
  { key: 'quantityMT', label: 'Quantity (MT)', required: true },
  { key: 'scaledQtyMt', label: 'Scaled QTY (MT)' },
  { key: 'contractNumber', label: 'Contract Number' },
  { key: 'splitNumber', label: 'Split Number' },
  { key: 'lotCode', label: 'Lot Code' },
  { key: 'pricePerMt', label: 'Price / MT (invoices)' },
  { key: 'reversals', label: 'Reversals (invoices)' },
  { key: 'bay', label: 'Bay / Dock (shipments)' },
  { key: 'trailerNo', label: 'Trailer # (shipments)' },
  { key: 'appointmentTime', label: 'Appointment Time (shipments)' },
  { key: 'invoiceNumber', label: 'Invoice Number' },
  { key: 'papsNo', label: 'PAPS No.' },
  { key: 'customsEntryNo', label: 'Customs Entry No.' },
  { key: 'status', label: 'Status / Cancellation' },
];

/* ====================================================================== */
/* Invoice sync — reuses the orders fetch + parse pipeline, builds Invoice */
/* records instead of Order records. Inverse rule: invoiced rows are the   */
/* IMPORTS here (orders sync skips them). Dedup is by invoiceNumber and    */
/* BOL. Imports DO link to an existing order by BOL when one exists, so    */
/* invoice line items inherit from the matching order.                    */
/* ====================================================================== */

/** A sync-imported invoice whose line items contradict the sheet's product
 *  (e.g. inherited from a mismatched order) — replaced with the sheet's product. */
export interface InvoiceProductCorrection {
  id: string;
  invoiceNumber: string;
  bolNumber: string;
  fromProduct: string;
  product: string;
  lineItems: OrderLineItem[];
  /** JSON of the invoice's lineItems when read — the fix applies only if unchanged since. */
  beforeLines: string;
}

/** An existing invoice whose QTY (MT) differs from the sheet's. The sheet wins,
 *  even over a value already on the invoice. */
export interface InvoiceQtyOverwrite {
  id: string;
  invoiceNumber: string;
  bolNumber: string;
  /** The invoice's quantity when read: the overwrite applies only if unchanged since. */
  fromQty: number;
  toQty: number;
  /** Set when the invoice's amount was price × the old quantity: it moves with it. */
  fromAmount?: number;
  toAmount?: number;
  /** Merged invoices (one load on several contracts): the sheet's QTY lands on
   *  ONE line; these are the new lines, applied only while the live lines still
   *  equal `beforeLines` (JSON). */
  lineItems?: OrderLineItem[];
  beforeLines?: string;
}

/** An existing invoice the sheet bills on SEVERAL rows — one load that needed
 *  more than one contract: the same invoice number and BOL, a row per split /
 *  contract, each with its own QTY (MT) and price. Its lines become one per row
 *  (QTY = their sum, amount = their amounts). Applied only while the live
 *  invoice still has the lines (`beforeLines`) and QTY (`fromQty`) read here. */
export interface InvoiceLineRebuild {
  id: string;
  invoiceNumber: string;
  bolNumber: string;
  customer: string;
  fromQty: number;
  toQty: number;
  fromAmount: number;
  toAmount: number;
  /** "S04766.E28 5.00 MT" per current line — what the preview shows as before. */
  fromLines: string[];
  lineItems: OrderLineItem[];
  beforeLines: string;
  /** Header contract / split lists ("A, B"). */
  contractNumber: string;
  splitNo: string;
  /** The one price every line shares, or null when they differ (the table then
   *  shows amount ÷ QTY). */
  pricePerMt: number | null;
}

/** An existing invoice whose PO differs (by numeric value) from the sheet's.
 *  Flagged only — the preview lets the user pick which to replace. */
export interface InvoicePoMismatch {
  id: string;
  invoiceNumber: string;
  bolNumber: string;
  customer: string;
  tab: string;
  /** The invoice's PO when read: a fix applies only if it is unchanged since. */
  appPo: string;
  sheetPo: string;
}

/** An existing invoice whose number the sheet doesn't list, though the sheet
 *  bills its BOL under other invoice number(s). Flagged only — the preview lets
 *  the user pick which to delete. */
export interface InvoiceNotInSheet {
  id: string;
  invoiceNumber: string;
  bolNumber: string;
  customer: string;
  date: string;
  po: string;
  qty: number;
  amount: number;
  /** The invoice number(s) the sheet lists for this BOL. */
  sheetInvoiceNumbers: string[];
  /** Per sheetInvoiceNumbers entry: is that invoice already in the app? */
  sheetNumbersInApp: boolean[];
}

export interface InvoiceSyncResult {
  newInvoices: Invoice[];
  /** Existing invoices that had missing fields backfilled from the sheet. */
  updatedInvoices: Invoice[];
  /** Sync-imported invoices whose product disagrees with the sheet. */
  productCorrections?: InvoiceProductCorrection[];
  /** Existing invoices whose QTY (MT) is replaced by the sheet's. */
  qtyOverwrites?: InvoiceQtyOverwrite[];
  /** Existing invoices the sheet bills on several rows (one load, several
   *  contracts) whose lines are rebuilt — a line per row. */
  lineRebuilds?: InvoiceLineRebuild[];
  /** Existing invoices whose PO differs from the sheet's (not changed unless picked). */
  poMismatches?: InvoicePoMismatch[];
  /** Existing invoices the sheet doesn't list though it bills their BOL (not deleted unless picked). */
  notInSheet?: InvoiceNotInSheet[];
  /** New invoices whose sheet BOL another invoice already holds — imported with a
   *  unique "<BOL>-N" (the sheet's kept in sourceBolNumber). */
  bolRenames?: Array<{ invoiceNumber: string; sheetBol: string; newBol: string }>;
  skipped: Array<{ tab: string; bolNumber: string; invoiceNumber: string; reason: string }>;
  errors: Array<{ tab: string; rowIdx: number; message: string }>;
}

export function parsedRowsToInvoicesConfigured(
  parsed: ParsedOrderRow[],
  configured: ConfiguredTab[],
  existingInvoices: Invoice[],
  existingOrders: Order[],
  customers: Customer[],
  skus: SKU[],
  qaProducts: QAProduct[],
  carriers: Carrier[],
): InvoiceSyncResult {
  const tabByName = new Map<string, ConfiguredTab>();
  for (const t of configured) tabByName.set(t.tabName, t);

  const result: InvoiceSyncResult = { newInvoices: [], updatedInvoices: [], productCorrections: [], qtyOverwrites: [], lineRebuilds: [], poMismatches: [], notInSheet: [], bolRenames: [], skipped: [], errors: [] };
  const poMismatchIds = new Set<string>();
  // Unique BOLs: a NEW invoice whose sheet BOL is already on an invoice (in the
  // app, or imported earlier in this run) gets "<BOL>-N". `suffixTaken` also
  // holds order BOLs so a suffix never lands on any existing BOL.
  const invoiceBolsHeld = new Set<string>(existingInvoices.map(i => bolKeyOf(i.bolNumber)).filter(Boolean));
  const suffixTaken = new Set<string>([...invoiceBolsHeld, ...existingOrders.map(o => bolKeyOf(o.bolNumber)).filter(Boolean)]);

  // Does a set of line items describe the SAME product as the sheet row? Lines
  // inherited from the order on the same BOL used to win unconditionally, so a
  // mismatched order (an LC100 row whose BOL order held GC100) stamped the wrong
  // product on the invoice. Compare catalog keys when both sides have them; else
  // compare sugar type (Liquid vs Granulated…), from the catalog or the code.
  const qaById = new Map(qaProducts.map(q => [q.id, q] as const));
  const skuById = new Map(skus.map(s => [s.id, s] as const));
  const sugarOfKey = (key?: string): string => {
    if (!key) return '';
    const q = qaById.get(key); const s = skuById.get(key) || (q ? skuById.get(q.skuId) : undefined);
    return ((q as any)?.sugarType || (s as any)?.sugarType || '').toString().trim().toLowerCase();
  };
  const sugarOfText = (raw?: string): string => {
    const t = (raw || '').replace(/^\s*\d[\d,.]*\s*kg\s+/i, ''); // "1000kg GC100" → "GC100"
    const v = t.toLowerCase();
    if (/\bmol/.test(v)) return 'molasses';
    if (/liquid/.test(v) || /^\s*l[a-z]?\d/i.test(t || '')) return 'liquid';
    if (/granulated/.test(v) || /^\s*g[a-z]?\d/i.test(t || '')) return 'granulated';
    return '';
  };
  // The sheet's product code fixes the GRADE: "GC45" is colour 45, "1000kg GC100"
  // colour 100 in 1,000 kg units. An order line for a different colour (or unit
  // weight) is a different product, even with the same sugar type — copying it
  // put GC100 lines on invoices the sheet records as GC45.
  const SHEET_CODE_RE = /^(?:(\d+(?:\.\d+)?)\s*kg\s+)?[A-Z]{2,6}?(\d+)$/i;
  const gradeAgrees = (lines: OrderLineItem[], raw: string): boolean => {
    const m = SHEET_CODE_RE.exec((raw || '').trim());
    if (!m) return true;
    const rec = (key?: string): any => (key ? (qaById.get(key) || skuById.get(key)) : undefined);
    const known = lines.map(li => rec(li.productKey)).filter(r => r && r.maxColor !== undefined && r.maxColor !== null && r.maxColor !== '');
    if (!known.length) return true; // no catalog grade on the order lines — can't tell
    return known.some(r => Number(r.maxColor) === Number(m[2])
      && (!m[1] || Number(r.netWeightKg ?? r.netWeight ?? 0) === Number(m[1])));
  };
  const linesMatchSheet = (lines: OrderLineItem[], refs: { productKey?: string }, raw: string): boolean => {
    if (!lines.length || !(raw || '').trim()) return true;
    const keys = lines.map(li => li.productKey).filter(Boolean) as string[];
    if (refs.productKey && keys.length === lines.length) return keys.includes(refs.productKey);
    if (!gradeAgrees(lines, raw)) return false;
    const want = sugarOfKey(refs.productKey) || sugarOfText(raw);
    if (!want) return true; // can't tell — trust the order
    const have = lines.map(li => sugarOfKey(li.productKey) || sugarOfText(li.productDisplayName) || sugarOfText(li.productName)).filter(Boolean);
    if (!have.length) return true;
    return have.some(h => h.includes(want) || want.includes(h));
  };

  // Invoice NUMBER is the unique key — the sheets reuse BOL numbers across
  // invoices, so we do NOT dedup on BOL. A row whose invoice number matches an
  // existing invoice backfills its blank fields (its BOL is never overwritten,
  // so a unique "<BOL>-N" the app gave it stays); otherwise it's a new invoice,
  // and one whose BOL is already in use is imported with the next "<BOL>-N".
  const existingInvoiceByNumber = new Map<string, Invoice>();
  for (const i of existingInvoices) {
    const n = (i.invoiceNumber || '').trim().toUpperCase();
    if (n && !existingInvoiceByNumber.has(n)) existingInvoiceByNumber.set(n, i);
  }
  // A merged invoice (one load billed on several contracts, folded into one)
  // answers to every number it absorbed — those rows update ITS lines instead
  // of re-importing as separate invoices.
  for (const i of existingInvoices) {
    for (const mn of i.mergedInvoiceNumbers || []) {
      const n = (mn || '').trim().toUpperCase();
      if (n && !existingInvoiceByNumber.has(n)) existingInvoiceByNumber.set(n, i);
    }
  }
  const mergedRowsSeen = new Set<string>();
  const mergedLineEdits = new Map<string, { inv: Invoice; lines: OrderLineItem[]; before: string }>();
  // Number-LESS existing invoices — e.g. those created in-app by Complete & Bill
  // BEFORE accounting typed an SI number into the sheet — keyed by BOL|numeric-PO
  // (the same key invoiceDedupKey uses; never BOL alone, so split invoices stay
  // distinct). When a sheet row's invoice number matches nothing numbered, we
  // still recognise it as that already-billed in-app invoice and backfill the SI
  // number onto it instead of minting a duplicate.
  // A BOL|numeric-PO may carry several number-less split invoices, so keep a LIST
  // and let each numbered row consume the first not-yet-updated one (below) — so
  // split 1's SI number lands on split 1 and split 2's on split 2.
  // BOL-keyed lookups use the SHEET's BOL (invoiceSheetBol), so an invoice the
  // app gave a unique "<BOL>-N" still matches its sheet rows exactly as before.
  const existingInvoiceByBolPo = new Map<string, Invoice[]>();
  for (const i of existingInvoices) {
    if ((i.invoiceNumber || '').trim()) continue;
    const bolU = bolKeyOf(invoiceSheetBol(i));
    const pk = poKey(i.po);
    if (!bolU || !pk) continue;
    const key = `${bolU}|${pk}`;
    const arr = existingInvoiceByBolPo.get(key); if (arr) arr.push(i); else existingInvoiceByBolPo.set(key, [i]);
  }
  const updatedInvoiceIds = new Set<string>(); // each existing invoice touched at most once per run
  const addedInvoiceNumbers = new Set<string>();
  // Every existing invoice on a BOL (numbered or not) — rows WITHOUT an invoice
  // number still carry PAPS / customs entry / lot / trailer / dates for the load.
  const existingInvoicesByBol = new Map<string, Invoice[]>();
  for (const i of existingInvoices) {
    const b = bolKeyOf(invoiceSheetBol(i));
    if (!b) continue;
    const arr = existingInvoicesByBol.get(b); if (arr) arr.push(i); else existingInvoicesByBol.set(b, [i]);
  }
  // Latest merged version of each updated invoice: several rows may fill
  // different fields of the same invoice in one run.
  const merged = new Map<string, Invoice>();

  // BOL → Order lookup for line-item inheritance
  const ordersByBol = new Map<string, Order>();
  for (const o of existingOrders) {
    if (o.bolNumber) ordersByBol.set(o.bolNumber.trim().toUpperCase(), o);
  }

  // Catalog product for a row (the BOL prefix hints the format; retried without).
  const resolveRowProduct = (row: ParsedOrderRow) => {
    const tabFormat = tabByName.get(row.tab)?.expectedFormat ?? tabDefaults(row.tab).expectedFormat;
    const prefix = (row.bolNumber || '').trim().charAt(0).toUpperCase();
    const fmt = prefix === 'B' ? 'Bulk' : prefix === 'P' ? 'Bagged' : prefix === 'L' ? 'Liquid' : prefix === 'T' ? 'Tote' : tabFormat;
    let refs = resolveProduct(row.productRaw, skus, qaProducts, fmt);
    if (!refs.productKey && fmt) {
      const loose = resolveProduct(row.productRaw, skus, qaProducts);
      if (loose.productKey) refs = loose;
    }
    return refs;
  };

  // ONE LOAD, SEVERAL CONTRACTS: the sheet bills it as several rows under the
  // same invoice number and BOL — a row per split / contract, each with its own
  // QTY (MT) and price. Those rows are ONE invoice with a line per row; reading
  // them one at a time kept only the first row (the rest were skipped as
  // "already read"), so the invoice showed one line, one contract and part of
  // the load. Rows repeating the same split + contract are copies, not lines.
  const rowUsable = (row: ParsedOrderRow) => !isCancelledStatus(row.status) && isInvoicedValue(row.invoiceNumber)
    && !!(row.bolNumber || '').trim() && !!row.shipmentDate
    && Number.isFinite(row.quantityMT) && row.quantityMT > 0 && row.quantityMT <= MAX_ORDER_MT;
  const multiRows = new Map<string, ParsedOrderRow[]>();
  {
    const byNumber = new Map<string, ParsedOrderRow[]>();
    for (const row of parsed) {
      if (!rowUsable(row)) continue;
      const n = row.invoiceNumber.trim().toUpperCase();
      const arr = byNumber.get(n); if (arr) arr.push(row); else byNumber.set(n, [row]);
    }
    for (const [n, rows] of byNumber) {
      if (rows.length < 2) continue;
      if (new Set(rows.map(x => bolKeyOf(x.bolNumber))).size !== 1) continue;
      const keys = rows.map(x => `${(x.splitNumber || '').trim().toUpperCase()}|${(x.contractNumber || '').trim().toUpperCase()}`);
      if (new Set(keys).size !== keys.length) continue;
      multiRows.set(n, rows);
    }
  }
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const uniqJoin = (vals: Array<string | undefined>) => [...new Set(vals.map(v => (v || '').trim()).filter(Boolean))].join(', ');
  /** A line per sheet row. A base line on the same split (or contract) whose
   *  product agrees with the row keeps its id and product; else the row's
   *  catalog product. QTY, contract, split and price always come from the row. */
  const buildRowLines = (rows: ParsedOrderRow[], bases: OrderLineItem[]): OrderLineItem[] => {
    const usedIds = new Set<string>();
    const usedIdx = new Set<number>();
    return rows.map((g, gi) => {
      const refs = resolveRowProduct(g);
      const cn = (g.contractNumber || '').trim();
      const split = (g.splitNumber || '').trim();
      const same = (a?: string, b?: string) => !!a && !!b && a.trim().toUpperCase() === b.trim().toUpperCase();
      const fits = (li: OrderLineItem, i: number) => !usedIdx.has(i) && !usedIds.has(li.id) && linesMatchSheet([li], refs, g.productRaw);
      let bi = bases.findIndex((li, i) => fits(li, i) && same(li.splitNo, split));
      if (bi < 0) bi = bases.findIndex((li, i) => fits(li, i) && !li.splitNo && same(li.contractNumber, cn));
      const base = bi >= 0 ? bases[bi] : undefined;
      if (base) { usedIdx.add(bi); usedIds.add(base.id); }
      const qty = r3(g.quantityMT);
      const w = base && base.netWeightPerUnit > 0 ? base.netWeightPerUnit : 1;
      const sheetPrice = Number.isFinite(g.pricePerMt) && g.pricePerMt > 0 ? g.pricePerMt : 0;
      const ppm = sheetPrice || Number(base?.mtAmount) || 0;
      const line: OrderLineItem = {
        ...(base || {}),
        id: base?.id || `LI-IMPORT-${Date.now()}-${gi}-${Math.random().toString(36).slice(2, 9)}`,
        productName: base?.productName || refs.productName,
        ...((base?.productDisplayName || refs.productDisplayName) ? { productDisplayName: base?.productDisplayName || refs.productDisplayName } : {}),
        ...((base?.productKey || refs.productKey) ? { productKey: base?.productKey || refs.productKey } : {}),
        qty: w === 1 ? qty : r3(qty / w),
        netWeightPerUnit: w,
        totalWeight: qty,
        contractNumber: cn || base?.contractNumber || '',
        ...(split ? { splitNo: split } : {}),
        unitAmount: r2(ppm * w),
        mtAmount: ppm,
        lineAmount: r2(ppm * qty),
      };
      return stripUndefined(line);
    });
  };
  /** Header totals for a line per row. A row with no price in the sheet
   *  ("UPDATE LIST") leaves the amount 0, as a single unpriced row does: the
   *  app then prices that line from its contract instead of showing a part sum. */
  const rowLinesHeader = (rows: ParsedOrderRow[], lines: OrderLineItem[]) => {
    const prices = new Set(lines.map(li => Number(li.mtAmount) || 0));
    const allPriced = lines.every(li => (Number(li.mtAmount) || 0) > 0);
    return {
      qty: r3(lines.reduce((s, li) => s + (Number(li.totalWeight) || 0), 0)),
      amount: allPriced ? r2(lines.reduce((s, li) => s + (Number(li.lineAmount) || 0), 0)) : 0,
      pricePerMt: allPriced && prices.size === 1 ? [...prices][0] : null,
      contractNumber: uniqJoin(rows.map(x => x.contractNumber)),
      splitNo: uniqJoin(rows.map(x => x.splitNumber)),
    };
  };
  /** Comparable form of a set of lines: contract, split, MT and amount. */
  const linesSig = (lines: OrderLineItem[]) => JSON.stringify(lines
    .map(li => [(li.contractNumber || '').trim().toUpperCase(), (li.splitNo || '').trim().toUpperCase(), r3(Number(li.totalWeight) || 0), r2(Number(li.lineAmount) || 0)])
    .sort((a, b) => String(a).localeCompare(String(b))));

  for (const r of parsed) {
    try {
      // 1. Cancelled row — skip
      if (isCancelledStatus(r.status)) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Row marked cancelled' });
        continue;
      }
      // 2. No invoice number (not billed in the sheet yet). Never creates an
      //    invoice (un-billed rows are orders), but the row's load details still
      //    fill BLANK fields on the invoices already in the app for that BOL
      //    (and PO, when both have one) — e.g. an invoice made with Complete &
      //    Bill whose PAPS / customs entry numbers live only in the sheet.
      if (!isInvoicedValue(r.invoiceNumber)) {
        const bolN = (r.bolNumber || '').trim().toUpperCase();
        const pkN = poKey(r.poNumber);
        // One invoice on the BOL → that's the load (a PO typo on the sheet doesn't
        // block it). Several (split invoices) → the PO picks which ones.
        const onBol = bolN ? (existingInvoicesByBol.get(bolN) || []) : [];
        const cands = onBol.length <= 1 ? onBol : onBol.filter(inv => !pkN || !poKey(inv.po) || poKey(inv.po) === pkN);
        if (!cands.length) {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Row has no invoice number (not yet billed) and no invoice with this BOL' });
          continue;
        }
        const carrierN = resolveCarrier(r.carrierName, carriers);
        const blankN = (v: unknown) => v === undefined || v === null || v === '';
        let touched = 0;
        for (const inv of cands) {
          const cur = merged.get(inv.id) || inv;
          const patch: Partial<Invoice> = {};
          if (blankN(cur.papsNo) && r.papsNo) patch.papsNo = r.papsNo;
          if (blankN(cur.customsEntryNo) && r.customsEntryNo) patch.customsEntryNo = r.customsEntryNo;
          if (blankN(cur.reversals) && r.reversals) patch.reversals = r.reversals;
          if (blankN(cur.lotCode) && r.lotCode) patch.lotCode = r.lotCode;
          if (blankN(cur.trailerNo) && r.trailerNo) patch.trailerNo = r.trailerNo;
          if (blankN(cur.carrier) && carrierN) patch.carrier = carrierN;
          if (blankN(cur.po) && r.poNumber) patch.po = r.poNumber;
          if (blankN(cur.contractNumber) && r.contractNumber) patch.contractNumber = r.contractNumber;
          if (blankN(cur.shipmentDate) && r.shipmentDate) patch.shipmentDate = r.shipmentDate;
          if (blankN(cur.deliveryDate) && r.deliveryDate) patch.deliveryDate = r.deliveryDate;
          if (Object.keys(patch).length) { merged.set(inv.id, stripUndefined({ ...cur, ...patch })); touched++; }
        }
        if (!touched) result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'No invoice number — the invoice(s) on this BOL already have these details' });
        continue;
      }
      // 3. Require BOL — invoices have to link back to a shipment
      if (!r.bolNumber || !r.bolNumber.trim()) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Row has no BOL number' });
        continue;
      }
      // 4. Need a usable date
      if (!r.shipmentDate) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Row has no shipment date' });
        continue;
      }
      // 5. Quantity sanity
      if (!Number.isFinite(r.quantityMT) || r.quantityMT <= 0) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Quantity is blank or not a positive number' });
        continue;
      }
      if (r.quantityMT > MAX_ORDER_MT) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: `Quantity ${r.quantityMT} MT exceeds the ${MAX_ORDER_MT} MT maximum` });
        continue;
      }

      const invU = r.invoiceNumber.trim().toUpperCase();
      const bolU = r.bolNumber.trim().toUpperCase();

      // Resolve catalog refs (same path as orders, so display matches). Computed
      // up-front because both the new-invoice and the backfill paths need them.
      const explicit = tabByName.get(r.tab);
      const builtIn = tabDefaults(r.tab);
      const tabFormat = explicit?.expectedFormat ?? builtIn.expectedFormat;
      const bolPrefix = r.bolNumber.trim().charAt(0).toUpperCase();
      let expectedFormat = tabFormat;
      if (bolPrefix === 'B') expectedFormat = 'Bulk';
      else if (bolPrefix === 'P') expectedFormat = 'Bagged';
      else if (bolPrefix === 'L') expectedFormat = 'Liquid';
      else if (bolPrefix === 'T') expectedFormat = 'Tote';

      const customerCanonical = resolveCustomer(r.customerName, customers);
      // The BOL-prefix format is a hint: if nothing matches with it, retry without.
      let productRefs = resolveProduct(r.productRaw, skus, qaProducts, expectedFormat);
      if (!productRefs.productKey && expectedFormat) {
        const loose = resolveProduct(r.productRaw, skus, qaProducts);
        if (loose.productKey) productRefs = loose;
      }
      const carrierCanonical = resolveCarrier(r.carrierName, carriers);

      // Pricing: amount = pricePerMt × quantityMT (qty is MT for bulk/liquid;
      // for totes the parsed quantityMT is the truckload size in MT, so the
      // same multiplication is correct).
      const pricePerMt = Number.isFinite(r.pricePerMt) ? r.pricePerMt : 0;
      const amount = Math.round(pricePerMt * r.quantityMT * 100) / 100;

      // Line items: inherit from a matching order (by BOL); otherwise build ONE
      // line from the resolved catalog product. A line-less invoice carried only
      // a bare product string ("GC350"), so tolling, forecasts and BOL numbering
      // had to guess its product group from the name; the line's productKey
      // pins it to the exact catalog record instead.
      const linkedOrder = ordersByBol.get(bolU);
      const builtLine: OrderLineItem | undefined = (productRefs.productKey || productRefs.productName) ? {
        id: `LI-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        productName: productRefs.productName,
        qty: r.quantityMT,
        contractNumber: r.contractNumber || '',
        netWeightPerUnit: 1,
        totalWeight: r.quantityMT,
        unitAmount: pricePerMt,
        mtAmount: pricePerMt,
        lineAmount: amount,
        ...(productRefs.productDisplayName ? { productDisplayName: productRefs.productDisplayName } : {}),
        ...(productRefs.productKey ? { productKey: productRefs.productKey } : {}),
      } : undefined;
      // Inherit the order's lines only when they agree with the sheet's product.
      const orderLinesOk = !!linkedOrder?.lineItems?.length && linesMatchSheet(linkedOrder.lineItems, productRefs, r.productRaw);
      const lineItems = orderLinesOk ? linkedOrder!.lineItems : (builtLine ? [builtLine] : undefined);

      // 6. Existing invoice (matched by invoice NUMBER only)? Backfill its BLANK
      //    fields from the sheet — never overwrite a value already present,
      //    EXCEPT QTY (MT): the sheet's quantity always wins.
      // Match by invoice NUMBER first; failing that, by BOL|numeric-PO against a
      // number-less in-app (Complete & Bill) invoice so its SI number is
      // backfilled here rather than a duplicate being created.
      const existingInv = existingInvoiceByNumber.get(invU)
        || (existingInvoiceByBolPo.get(`${(r.bolNumber || '').trim().toUpperCase()}|${poKey(r.poNumber)}`) || []).find(inv => !updatedInvoiceIds.has(inv.id))
        || null;
      if (existingInv && (existingInv.mergedInvoiceNumbers || []).length) {
        // Merged invoice: this row is ONE of its lines (matched by the number it
        // was billed under). Only that line's QTY (MT) follows the sheet — the
        // header totals are recomputed after the loop; header fields are never
        // backfilled from a single line's row.
        const seenKey = `${existingInv.id}|${invU}`;
        if (mergedRowsSeen.has(seenKey)) {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Invoice number already read earlier in this run' });
          continue;
        }
        mergedRowsSeen.add(seenKey);
        let st = mergedLineEdits.get(existingInv.id);
        if (!st) {
          st = { inv: existingInv, lines: [...(existingInv.lineItems || [])], before: JSON.stringify(existingInv.lineItems || []) };
          mergedLineEdits.set(existingInv.id, st);
        }
        const idxs = st.lines.map((li, i) => ((li.sourceInvoiceNumber || '').trim().toUpperCase() === invU ? i : -1)).filter(i => i >= 0);
        const sheetQty = Math.round(r.quantityMT * 1000) / 1000;
        const at2 = (n: number) => Math.round(n * 100) / 100;
        if (idxs.length === 1 && sheetQty > 0) {
          const li = st.lines[idxs[0]];
          const curW = Number(li.totalWeight) || 0;
          if (at2(curW) !== at2(sheetQty)) {
            const w = li.netWeightPerUnit > 0 ? li.netWeightPerUnit : 1;
            const ppm = Number(li.mtAmount) || 0;
            const amountFollows = ppm > 0 && Math.abs((Number(li.lineAmount) || 0) - Math.round(ppm * curW * 100) / 100) <= 0.01;
            st.lines[idxs[0]] = {
              ...li,
              totalWeight: sheetQty,
              qty: w === 1 ? sheetQty : Math.round((sheetQty / w) * 1000) / 1000,
              ...(amountFollows ? { lineAmount: Math.round(ppm * sheetQty * 100) / 100 } : {}),
            };
            continue;
          }
        }
        result.skipped.push({
          tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber,
          reason: idxs.length === 1
            ? `Merged into ${existingInv.invoiceNumber || 'another invoice'} — its line already matches the sheet`
            : `Merged into ${existingInv.invoiceNumber || 'another invoice'} — no single line billed as ${r.invoiceNumber}, QTY not updated`,
        });
        continue;
      }
      // One load on several contracts (several rows, one invoice number): its
      // FIRST row reads them all — a line each; the other rows add nothing more.
      const group = multiRows.get(invU);
      if (group && group[0] !== r) continue;
      if (existingInv) {
        if (updatedInvoiceIds.has(existingInv.id)) {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Existing invoice already updated earlier in this run' });
          continue;
        }
        const blank = (v: unknown) => v === undefined || v === null || v === '';
        const patch: Partial<Invoice> = {};
        // Compare against what earlier rows in this run already filled.
        const base = merged.get(existingInv.id) || existingInv;
        if (blank(base.po) && r.poNumber) patch.po = r.poNumber;
        // PO check: an invoice whose PO differs from the sheet's (by numeric
        // value) is FLAGGED, never silently changed — the preview lists it and
        // the user ticks the ones to replace with the sheet's PO.
        {
          const sheetPo = (r.poNumber || '').trim();
          const appPo = (base.po || '').trim();
          if (sheetPo && appPo && poKey(sheetPo) !== poKey(appPo) && !poMismatchIds.has(existingInv.id)) {
            poMismatchIds.add(existingInv.id);
            result.poMismatches!.push({
              id: existingInv.id,
              invoiceNumber: existingInv.invoiceNumber || r.invoiceNumber,
              bolNumber: existingInv.bolNumber,
              customer: existingInv.customer || '',
              tab: r.tab,
              appPo,
              sheetPo,
            });
          }
        }
        if (blank(base.invoiceNumber) && r.invoiceNumber) patch.invoiceNumber = r.invoiceNumber;
        // (Several rows: contract, split, price, QTY and lines come from the
        // line rebuild below, from every row — never from this one alone.)
        if (!group && blank(base.contractNumber) && r.contractNumber) patch.contractNumber = r.contractNumber;
        if (!group && blank(base.splitNo) && r.splitNumber) patch.splitNo = r.splitNumber;
        if (blank(base.carrier) && carrierCanonical) patch.carrier = carrierCanonical;
        if (blank(base.location) && explicit?.defaultLocation) patch.location = explicit.defaultLocation;
        if (blank(base.papsNo) && r.papsNo) patch.papsNo = r.papsNo;
        if (blank(base.customsEntryNo) && r.customsEntryNo) patch.customsEntryNo = r.customsEntryNo;
        if (blank(base.reversals) && r.reversals) patch.reversals = r.reversals;
        if (blank(base.lotCode) && r.lotCode) patch.lotCode = r.lotCode;
        if (blank(base.trailerNo) && r.trailerNo) patch.trailerNo = r.trailerNo;
        if (blank(base.shipmentDate) && r.shipmentDate) patch.shipmentDate = r.shipmentDate;
        if (blank(base.deliveryDate) && r.deliveryDate) patch.deliveryDate = r.deliveryDate;
        // Pricing backfill — price and amount filled independently, each only
        // when the existing invoice is missing it (never overwrites a value).
        if (!group && pricePerMt > 0 && blank(existingInv.pricePerMt)) patch.pricePerMt = pricePerMt;
        if (!group && (!existingInv.amount || existingInv.amount === 0)) {
          // Use the invoice's own $/MT when it has one, else the sheet's; × the
          // sheet's QTY (MT), which replaces the invoice's (below).
          const effPpm = (existingInv.pricePerMt && existingInv.pricePerMt > 0) ? existingInv.pricePerMt : pricePerMt;
          const computed = Math.round(effPpm * r.quantityMT * 100) / 100;
          if (computed > 0) patch.amount = computed;
        }
        // QTY (MT) — the sheet wins, even over a value already on the invoice.
        // Compared at two decimals (how QTY (MT) is shown): the sheet carries a
        // third decimal (19.071) on invoices stored as 19.07, and rewriting
        // those would only shift their amounts by cents. An amount that was
        // price × the old quantity is recomputed with it; an amount entered any
        // other way is left alone.
        let qtyOverwritten = false;
        {
          const sheetQty = Math.round(r.quantityMT * 1000) / 1000;
          const curQty = Number(base.qty) || 0;
          const at2 = (n: number) => Math.round(n * 100) / 100;
          if (!group && sheetQty > 0 && at2(curQty) !== at2(sheetQty)) {
            patch.qty = sheetQty;
            const ppm = Number(base.pricePerMt) || 0;
            const curAmt = Number(base.amount) || 0;
            const amountFollowsQty = ppm > 0 && curAmt > 0 && curQty > 0 && Math.abs(curAmt - Math.round(ppm * curQty * 100) / 100) <= 0.01;
            const toAmount = amountFollowsQty ? Math.round(ppm * sheetQty * 100) / 100 : undefined;
            if (toAmount != null) patch.amount = toAmount;
            result.qtyOverwrites!.push({
              id: existingInv.id,
              invoiceNumber: existingInv.invoiceNumber || r.invoiceNumber,
              bolNumber: existingInv.bolNumber,
              fromQty: curQty,
              toQty: sheetQty,
              ...(toAmount != null ? { fromAmount: curAmt, toAmount } : {}),
            });
            qtyOverwritten = true;
          }
        }
        // Line-item backfill from a matching order when the invoice has none.
        if (!group && (!existingInv.lineItems || existingInv.lineItems.length === 0) && lineItems && lineItems.length) {
          patch.lineItems = lineItems;
        }
        // Product correction — only for invoices this sync created (INV-IMPORT),
        // whose lines contradict the sheet's product. Never touches invoices
        // billed in the app.
        let corrected = false;
        if (!group && (existingInv.id || '').startsWith('INV-IMPORT-') && builtLine
          && existingInv.lineItems && existingInv.lineItems.length
          && !linesMatchSheet(existingInv.lineItems, productRefs, r.productRaw)) {
          const fixedLine: OrderLineItem = {
            ...builtLine,
            qty: existingInv.qty || builtLine.qty,
            totalWeight: existingInv.qty || builtLine.totalWeight,
          };
          result.productCorrections!.push({
            id: existingInv.id,
            invoiceNumber: existingInv.invoiceNumber || r.invoiceNumber,
            bolNumber: existingInv.bolNumber,
            fromProduct: existingInv.lineItems.map(li => li.productDisplayName || li.productName).join(', '),
            product: productRefs.productDisplayName || productRefs.productName,
            lineItems: [stripUndefined(fixedLine)],
            beforeLines: JSON.stringify(existingInv.lineItems),
          });
          corrected = true;
        }
        // Several rows: a line per row (keeping the invoice's own line, or the
        // order's, for a split or contract it already has). Offered only when the
        // lines, QTY or contract / split lists differ from the sheet's.
        let rebuilt = false;
        if (group) {
          const cur = existingInv.lineItems || [];
          const lines = buildRowLines(group, [...cur, ...(orderLinesOk ? linkedOrder!.lineItems : [])]);
          const h = rowLinesHeader(group, lines);
          const unchanged = linesSig(cur) === linesSig(lines)
            && r3(Number(existingInv.qty) || 0) === h.qty
            && (existingInv.contractNumber || '').trim() === h.contractNumber
            && (existingInv.splitNo || '').trim() === h.splitNo;
          if (!unchanged) {
            result.lineRebuilds!.push({
              id: existingInv.id,
              invoiceNumber: existingInv.invoiceNumber || r.invoiceNumber,
              bolNumber: existingInv.bolNumber,
              customer: existingInv.customer || '',
              fromQty: Number(existingInv.qty) || 0,
              toQty: h.qty,
              fromAmount: Number(existingInv.amount) || 0,
              toAmount: h.amount,
              fromLines: cur.map(li => `${(li.splitNo || li.contractNumber || '—').trim()} ${(Number(li.totalWeight) || 0).toFixed(2)} MT`),
              lineItems: lines,
              beforeLines: JSON.stringify(cur),
              contractNumber: h.contractNumber,
              splitNo: h.splitNo,
              pricePerMt: h.pricePerMt,
            });
            rebuilt = true;
          }
        }
        if (Object.keys(patch).length > 0 || qtyOverwritten) {
          merged.set(existingInv.id, stripUndefined({ ...base, ...patch }));
          updatedInvoiceIds.add(existingInv.id);
        } else if (corrected || rebuilt) {
          updatedInvoiceIds.add(existingInv.id);
        } else {
          result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Existing invoice already has all the available info' });
        }
        continue;
      }

      // 7. In-run dedup for NEW invoices — by invoice NUMBER only (BOLs may
      //    legitimately repeat across rows).
      if (addedInvoiceNumbers.has(invU)) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, invoiceNumber: r.invoiceNumber, reason: 'Invoice number already imported earlier in this run' });
        continue;
      }

      // Unique BOL: another invoice already holds this sheet BOL → "<BOL>-N".
      const sheetBol = r.bolNumber.trim();
      let bolNumber = sheetBol;
      if (invoiceBolsHeld.has(bolU)) {
        bolNumber = nextUniqueBol(sheetBol, suffixTaken);
        result.bolRenames!.push({ invoiceNumber: r.invoiceNumber, sheetBol, newBol: bolNumber });
      }
      invoiceBolsHeld.add(bolU);
      invoiceBolsHeld.add(bolKeyOf(bolNumber));
      suffixTaken.add(bolKeyOf(bolNumber));

      // Several rows (one load, several contracts): a line per row, totals summed.
      const groupLines = group ? buildRowLines(group, orderLinesOk ? linkedOrder!.lineItems : []) : undefined;
      const gh = group && groupLines ? rowLinesHeader(group, groupLines) : undefined;
      const newInvoice: Invoice = {
        id: `INV-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        invoiceNumber: r.invoiceNumber,
        bolNumber,
        ...(bolNumber !== sheetBol ? { sourceBolNumber: sheetBol } : {}),
        customer: customerCanonical,
        product: group
          ? uniqJoin(group.map(g => { const rf = resolveRowProduct(g); return rf.productDisplayName || rf.productName; }))
          : (productRefs.productDisplayName || productRefs.productName),
        po: r.poNumber,
        qty: gh ? gh.qty : r.quantityMT,
        carrier: carrierCanonical || '',
        amount: gh ? gh.amount : amount,
        shipmentId: linkedOrder?.id || '',
        date: r.shipmentDate,
        // The sheet's loading / delivery dates — shown as Shipment / Delivery Date.
        ...(r.shipmentDate ? { shipmentDate: r.shipmentDate } : {}),
        ...(r.deliveryDate ? { deliveryDate: r.deliveryDate } : {}),
        status: 'Open',
        ...(gh
          ? {
            ...(gh.pricePerMt != null ? { pricePerMt: gh.pricePerMt } : {}),
            ...(gh.splitNo ? { splitNo: gh.splitNo } : {}),
            ...(gh.contractNumber ? { contractNumber: gh.contractNumber } : {}),
            lineItems: groupLines,
          }
          : {
            ...(pricePerMt > 0 ? { pricePerMt } : {}),
            ...(r.splitNumber ? { splitNo: r.splitNumber } : {}),
            ...(r.contractNumber ? { contractNumber: r.contractNumber } : {}),
            ...(lineItems ? { lineItems } : {}),
          }),
        ...(explicit?.defaultLocation ? { location: explicit.defaultLocation } : {}),
        ...(r.papsNo ? { papsNo: r.papsNo } : {}),
        ...(r.customsEntryNo ? { customsEntryNo: r.customsEntryNo } : {}),
        ...(r.reversals ? { reversals: r.reversals } : {}),
        ...(r.lotCode ? { lotCode: r.lotCode } : {}),
        ...(r.trailerNo ? { trailerNo: r.trailerNo } : {}),
      };

      result.newInvoices.push(stripUndefined(newInvoice));
      addedInvoiceNumbers.add(invU);
    } catch (err) {
      result.errors.push({ tab: r.tab, rowIdx: r.rowIdx, message: err instanceof Error ? err.message : String(err) });
    }
  }
  // Merged invoices whose line quantities moved: new header totals, applied as a
  // QTY overwrite carrying the new lines (only while the live lines are unchanged).
  for (const st of mergedLineEdits.values()) {
    if (JSON.stringify(st.lines) === st.before) continue;
    const inv = st.inv;
    const toQty = Math.round(st.lines.reduce((s, li) => s + (Number(li.totalWeight) || 0), 0) * 1000) / 1000;
    const amountsKnown = st.lines.every(li => typeof li.lineAmount === 'number');
    const toAmount = amountsKnown ? Math.round(st.lines.reduce((s, li) => s + (li.lineAmount || 0), 0) * 100) / 100 : undefined;
    result.qtyOverwrites!.push({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber || '',
      bolNumber: inv.bolNumber,
      fromQty: Number(inv.qty) || 0,
      toQty,
      ...(toAmount != null ? { fromAmount: Number(inv.amount) || 0, toAmount } : {}),
      lineItems: st.lines,
      beforeLines: st.before,
    });
    merged.set(inv.id, stripUndefined({ ...inv, qty: toQty, ...(toAmount != null ? { amount: toAmount } : {}), lineItems: st.lines }));
  }
  result.updatedInvoices = [...merged.values()];

  // Invoices the sheet doesn't list: an app invoice whose BOL this sheet bills
  // under OTHER invoice number(s), while its own number appears nowhere in the
  // sheet — a phantom or stale copy (e.g. an invoice later renumbered in the
  // sheet). Invoices on BOLs this sheet doesn't carry belong to another sheet
  // and are never judged here; number-less invoices (awaiting an SI number) are
  // skipped too. Flagged only — the preview lets the user pick which to delete.
  const sheetNumbers = new Set<string>();
  const sheetNumbersByBol = new Map<string, Set<string>>();
  for (const r of parsed) {
    if (!isInvoicedValue(r.invoiceNumber)) continue;
    const n = r.invoiceNumber.trim().toUpperCase();
    sheetNumbers.add(n);
    const b = (r.bolNumber || '').trim().toUpperCase();
    if (!b) continue;
    const set = sheetNumbersByBol.get(b);
    if (set) set.add(n); else sheetNumbersByBol.set(b, new Set([n]));
  }
  for (const inv of existingInvoices) {
    const n = (inv.invoiceNumber || '').trim().toUpperCase();
    if (!n || sheetNumbers.has(n)) continue;
    // A merged invoice is listed when any number it absorbed is.
    if ((inv.mergedInvoiceNumbers || []).some(x => sheetNumbers.has((x || '').trim().toUpperCase()))) continue;
    const onBol = sheetNumbersByBol.get(bolKeyOf(invoiceSheetBol(inv)));
    if (!onBol || !onBol.size) continue;
    const sheetInvoiceNumbers = [...onBol];
    result.notInSheet!.push({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      bolNumber: inv.bolNumber,
      customer: inv.customer || '',
      date: inv.date || '',
      po: inv.po || '',
      qty: Number(inv.qty) || 0,
      amount: Number(inv.amount) || 0,
      sheetInvoiceNumbers,
      sheetNumbersInApp: sheetInvoiceNumbers.map(x => existingInvoiceByNumber.has(x)),
    });
  }
  return result;
}

/** Run an invoice sync against any sheet/config. Same fetch + parse path as
 *  orders; the difference is the row-to-record conversion. */
export async function syncInvoicesFromConfig(
  config: SheetImportConfig,
  ctx: {
    existingInvoices: Invoice[];
    existingOrders: Order[];
    customers: Customer[];
    skus: SKU[];
    qaProducts: QAProduct[];
    carriers: Carrier[];
  },
): Promise<InvoiceSyncResult> {
  const allParsed: ParsedOrderRow[] = [];
  const fetchErrors: InvoiceSyncResult['errors'] = [];

  for (const tab of config.tabs) {
    try {
      const csv = await fetchTabFromSheet(config.sheetId, tab.tabName);
      const rows = parseCSV(csv);
      allParsed.push(...parseConfiguredTab(rows, tab));
    } catch (err) {
      fetchErrors.push({
        tab: tab.tabName,
        rowIdx: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const result = parsedRowsToInvoicesConfigured(
    allParsed, config.tabs,
    ctx.existingInvoices, ctx.existingOrders, ctx.customers, ctx.skus, ctx.qaProducts, ctx.carriers,
  );
  result.errors.unshift(...fetchErrors);
  return result;
}

/** Default preset for the invoice importer — same sheet/tabs as the orders
 *  default, but kept as a separate config so users can save invoice-specific
 *  presets independently of order-import presets. */
export const DEFAULT_INVOICE_IMPORT_CONFIG: SheetImportConfig = {
  ...DEFAULT_ORDER_IMPORT_CONFIG,
  name: 'Sucro Invoices (default)',
};

/* ====================================================================== */
/* Shipment sync — same fetch + parse pipeline, builds Shipment records   */
/* instead of Order / Invoice. Tabular sheet layout: one shipment per row. */
/* ====================================================================== */

export interface ShipmentSyncResult {
  newShipments: Shipment[];
  skipped: Array<{ tab: string; bolNumber: string; reason: string }>;
  errors: Array<{ tab: string; rowIdx: number; message: string }>;
}

/** ISO week number from a YYYY-MM-DD string. */
function isoWeekFromDate(dateISO: string): number {
  const d = new Date(dateISO + 'T00:00:00Z');
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const diff = target.getTime() - firstThursday.getTime();
  return 1 + Math.round(diff / (7 * 24 * 60 * 60 * 1000));
}

const SHORT_DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function parsedRowsToShipmentsConfigured(
  parsed: ParsedOrderRow[],
  configured: ConfiguredTab[],
  existingShipments: Shipment[],
  customers: Customer[],
  skus: SKU[],
  qaProducts: QAProduct[],
  carriers: Carrier[],
): ShipmentSyncResult {
  const tabByName = new Map<string, ConfiguredTab>();
  for (const t of configured) tabByName.set(t.tabName, t);

  const result: ShipmentSyncResult = { newShipments: [], skipped: [], errors: [] };

  // Dedup: one row per load — a BOL on a date (shipmentIdentityKey) that already
  // has a shipment is skipped, whatever its time/bay now say (the Sherman sync
  // normalizes times and remaps bays, so a slot-based key re-created rows).
  // The old exact-slot key still covers rows whose BOL can't be an identity.
  const shipmentKey = (s: { bol?: string; date?: string; time?: string; bay?: string }) =>
    `${(s.bol || '').trim().toUpperCase()}|${s.date || ''}|${s.time || ''}|${s.bay || ''}`;
  const existingKeys = new Set(existingShipments.map(s => shipmentKey(s)));
  const existingIdentity = new Set(existingShipments.map(s => shipmentIdentityKey(s)).filter(Boolean));
  const addedKeys = new Set<string>();

  for (const r of parsed) {
    try {
      if (isCancelledStatus(r.status)) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, reason: 'Row marked cancelled' });
        continue;
      }
      if (!r.bolNumber || !r.bolNumber.trim()) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, reason: 'Row has no BOL number' });
        continue;
      }
      if (!r.shipmentDate) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, reason: 'Row has no shipment date' });
        continue;
      }

      const explicit = tabByName.get(r.tab);
      const tabFormat = explicit?.expectedFormat;
      const bolPrefix = r.bolNumber.trim().charAt(0).toUpperCase();
      let expectedFormat = tabFormat;
      if (bolPrefix === 'B') expectedFormat = 'Bulk';
      else if (bolPrefix === 'P') expectedFormat = 'Bagged';

      const customerCanonical = resolveCustomer(r.customerName, customers);
      const productRefs = resolveProduct(r.productRaw, skus, qaProducts, expectedFormat);
      const carrierCanonical = resolveCarrier(r.carrierName, carriers);

      const dateISO = r.shipmentDate;
      const week = `Week ${isoWeekFromDate(dateISO)}`;
      const d = new Date(dateISO + 'T00:00:00Z');
      const day = SHORT_DAY[d.getUTCDay()];

      const candidateKey = shipmentKey({
        bol: r.bolNumber, date: dateISO, time: r.appointmentTime, bay: r.bay,
      });
      if (existingKeys.has(candidateKey) || addedKeys.has(candidateKey)) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, reason: 'Shipment already scheduled for this BOL/date/time/bay' });
        continue;
      }
      const ident = shipmentIdentityKey({ bol: r.bolNumber, date: dateISO });
      if (ident && existingIdentity.has(ident)) {
        result.skipped.push({ tab: r.tab, bolNumber: r.bolNumber, reason: `Already scheduled — this BOL already has a shipment on ${dateISO}` });
        continue;
      }

      const newShipment: Shipment = {
        id: `SHIP-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        week,
        date: dateISO,
        day,
        time: r.appointmentTime || '',
        bay: r.bay || '',
        customer: customerCanonical,
        product: productRefs.productDisplayName || productRefs.productName,
        po: r.poNumber,
        bol: r.bolNumber,
        qty: r.quantityMT,
        carrier: carrierCanonical || '',
        arrive: '',
        start: '',
        out: '',
        status: 'Scheduled',
        ...(r.contractNumber ? { contractNumber: r.contractNumber } : {}),
        ...(r.trailerNo ? { trailerNo: r.trailerNo } : {}),
        ...(explicit?.defaultLocation ? { location: explicit.defaultLocation } : {}),
      } as Shipment;

      result.newShipments.push(stripUndefined(newShipment));
      addedKeys.add(candidateKey);
      if (ident) existingIdentity.add(ident);
    } catch (err) {
      result.errors.push({ tab: r.tab, rowIdx: r.rowIdx, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/** Run a shipment sync against any sheet/config. Same fetch + parse path as
 *  orders + invoices; the difference is the row-to-record conversion. */
export async function syncShipmentsFromConfig(
  config: SheetImportConfig,
  ctx: {
    existingShipments: Shipment[];
    customers: Customer[];
    skus: SKU[];
    qaProducts: QAProduct[];
    carriers: Carrier[];
  },
): Promise<ShipmentSyncResult> {
  const allParsed: ParsedOrderRow[] = [];
  const fetchErrors: ShipmentSyncResult['errors'] = [];

  for (const tab of config.tabs) {
    try {
      const csv = await fetchTabFromSheet(config.sheetId, tab.tabName);
      const rows = parseCSV(csv);
      allParsed.push(...parseConfiguredTab(rows, tab));
    } catch (err) {
      fetchErrors.push({
        tab: tab.tabName,
        rowIdx: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const result = parsedRowsToShipmentsConfigured(
    allParsed, config.tabs,
    ctx.existingShipments, ctx.customers, ctx.skus, ctx.qaProducts, ctx.carriers,
  );
  result.errors.unshift(...fetchErrors);
  return result;
}

/** Default shipment-sync preset — tabular layout starter. Users can clone,
 *  point at their sheet, save their own preset under a different name. */
export const DEFAULT_SHIPMENT_IMPORT_CONFIG: SheetImportConfig = {
  name: 'Shipments (tabular template)',
  sheetId: '',
  tabs: [
    {
      tabName: 'Sheet1',
      columns: {
        // Indices left blank — click "Fetch Headers" then "Auto-detect Columns"
        // in the modal to populate them from a real sheet.
      },
    },
  ],
};

/* ====================================================================== */
/* Shipment SCHEDULE grid sync — a WIDE "schedule" sheet, different shape  */
/* from the one-row-per-shipment sync above:                              */
/*   • Row 1 holds BAY names, merged across each bay's column span.        */
/*   • Row 2 holds the per-bay field headers (CUSTOMER/CLIENT, PRODUCT,    */
/*     PO, BOL #, QTY, CARRIER, ARRIVE, START, OUT, + the bay's own        */
/*     WEEK/DATE/DAY/TIME).                                                */
/*   • The leftmost WEEK/DATE/DAY/TIME are the row's slot (used as a       */
/*     fallback when a bay has no date of its own, e.g. DRY DOCKS).        */
/*   • Each sheet TAB is a location.                                       */
/* One shipment is produced per (row × bay that has a customer). Dates have */
/* no year in the sheet, so the caller supplies one.                       */
/* ====================================================================== */

export interface ShipmentScheduleTab {
  tabName: string;   // sheet tab to import
  location: string;  // target location label stamped on every shipment from this tab
}
export interface ShipmentScheduleConfig {
  name: string;
  sheetId: string;
  year: number;      // calendar year stamped on the sheet's month/day dates
  tabs: ShipmentScheduleTab[];
}

const SCHED_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Parse a "MMM D" / "MMM DD" schedule date (no year) into ISO using `year`. */
function parseScheduleDate(raw: string, year: number): string {
  const s = (raw || '').trim();
  const m = s.match(/^([A-Za-z]{3,})\.?\s+(\d{1,2})$/);
  if (!m) return '';
  const mi = SCHED_MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  const day = parseInt(m[2], 10);
  if (mi < 0 || !day || day > 31) return '';
  return `${year}-${String(mi + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Carry the previous non-empty value forward across blanks — expands the
 *  merged-cell bay names (the value lands only in the merge's top-left cell). */
function carryForward(row: string[]): string[] {
  const out: string[] = [];
  let last = '';
  for (let c = 0; c < row.length; c++) {
    const v = (row[c] || '').trim();
    if (v) last = v;
    out[c] = last;
  }
  return out;
}

/** Parse one schedule-grid tab into Shipment records. */
export function parseShipmentScheduleGrid(
  grid: string[][],
  opts: { tabName: string; location: string; year: number },
  ctx: { existingShipments: Shipment[]; customers: Customer[]; skus: SKU[]; qaProducts: QAProduct[]; carriers: Carrier[] },
): ShipmentSyncResult {
  const result: ShipmentSyncResult = { newShipments: [], skipped: [], errors: [] };
  if (!grid || grid.length < 3) return result;

  const isField = (cell: string, ...names: string[]) => {
    const h = (cell || '').trim().toLowerCase();
    return names.includes(h);
  };
  // Field-header row = first of the top 4 rows that has a customer + a product
  // column. The bay/group names live in the row directly above it.
  let fieldRowIdx = -1;
  for (let r = 0; r < Math.min(grid.length, 4); r++) {
    const row = grid[r] || [];
    if (row.some(c => isField(c, 'customer', 'client')) && row.some(c => isField(c, 'product'))) { fieldRowIdx = r; break; }
  }
  if (fieldRowIdx < 1) {
    result.errors.push({ tab: opts.tabName, rowIdx: 0, message: 'Could not find the field-header row (expected CUSTOMER/CLIENT + PRODUCT in row 2, with bays in row 1).' });
    return result;
  }
  const fieldRow = (grid[fieldRowIdx] || []).map(c => (c || '').trim());
  const groupRow = carryForward(grid[fieldRowIdx - 1] || []);
  const width = Math.max(fieldRow.length, groupRow.length);

  // group name -> { lowercased field name -> column index }
  const groups = new Map<string, Record<string, number>>();
  for (let c = 0; c < width; c++) {
    const g = (groupRow[c] || '').trim();
    const f = (fieldRow[c] || '').trim().toLowerCase();
    if (!g || !f) continue;
    if (!groups.has(g)) groups.set(g, {});
    const map = groups.get(g)!;
    if (!(f in map)) map[f] = c; // first occurrence wins
  }

  type Bay = { name: string; cust: number; bol: number; product?: number; po?: number; qty?: number; carrier?: number; arrive?: number; start?: number; out?: number; date?: number; time?: number };
  const bays: Bay[] = [];
  for (const [name, map] of groups) {
    const cust = map['customer'] ?? map['client'];
    const bol = map['bol #'] ?? map['bol'] ?? map['bol number'];
    if (cust === undefined || bol === undefined) continue; // summary group, not a bay
    bays.push({
      name, cust, bol,
      product: map['product'], po: map['po'], qty: map['qty'], carrier: map['carrier'],
      arrive: map['arrive'], start: map['start'], out: map['out'],
      date: map['date'], time: map['time'],
    });
  }
  if (bays.length === 0) {
    result.errors.push({ tab: opts.tabName, rowIdx: 0, message: 'No shipment bays found — a bay needs CUSTOMER/CLIENT and BOL columns.' });
    return result;
  }

  // Leftmost row-slot DATE/TIME (no group above them) — fallback for bays
  // (e.g. DRY DOCKS) that don't carry their own date/time.
  let rowDateCol: number | undefined, rowTimeCol: number | undefined;
  for (let c = 0; c < width; c++) {
    if ((groupRow[c] || '').trim()) continue;
    const f = (fieldRow[c] || '').trim().toLowerCase();
    if (f === 'date' && rowDateCol === undefined) rowDateCol = c;
    else if (f === 'time' && rowTimeCol === undefined) rowTimeCol = c;
  }

  const cell = (row: string[], idx: number | undefined) => idx === undefined ? '' : (row[idx] ?? '').trim();
  const key = (s: { bol?: string; date?: string; time?: string; bay?: string; location?: string; customer?: string; po?: string }) =>
    `${(s.location || '').toUpperCase()}|${(s.bay || '').toUpperCase()}|${s.date || ''}|${s.time || ''}|${(s.bol || '').toUpperCase()}|${(s.customer || '').toUpperCase()}|${(s.po || '').toUpperCase()}`;
  const existingKeys = new Set(ctx.existingShipments.map(s => key(s as any)));
  // One row per load: a BOL that already has a shipment on that date is skipped
  // even when its slot/bay/customer text differs (the full key above compares
  // raw sheet text — "7:00" vs "07:00", sheet bay names vs app bays — which is
  // how a re-run re-created ~2,300 rows the CSV import already held).
  const existingIdentity = new Set(ctx.existingShipments.map(s => shipmentIdentityKey(s)).filter(Boolean));
  const addedKeys = new Set<string>();

  for (let r = fieldRowIdx + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    if (row.length === 0) continue;
    for (const bay of bays) {
      try {
        const customerRaw = cell(row, bay.cust);
        if (!customerRaw) continue; // bay empty this slot
        // Repeated header row (printable schedules repeat the header block) —
        // skip silently so the preview isn't flooded with bogus "bad date" skips.
        const cl = customerRaw.toLowerCase();
        if (cl === 'customer' || cl === 'client' || cl === 'product') continue;
        const rawDate = cell(row, bay.date) || cell(row, rowDateCol);
        const dateISO = parseScheduleDate(rawDate, opts.year);
        if (!dateISO) {
          result.skipped.push({ tab: opts.tabName, bolNumber: cell(row, bay.bol), reason: `Unparseable date "${rawDate}" — ${customerRaw} @ ${bay.name}` });
          continue;
        }
        const time = cell(row, bay.time) || cell(row, rowTimeCol);
        const bol = cell(row, bay.bol);
        const po = cell(row, bay.po);
        const customer = resolveCustomer(customerRaw, ctx.customers) || customerRaw;
        const productRaw = cell(row, bay.product);
        const productRefs = resolveProduct(productRaw, ctx.skus, ctx.qaProducts, undefined);
        const carrier = resolveCarrier(cell(row, bay.carrier), ctx.carriers) || cell(row, bay.carrier);
        const dObj = new Date(dateISO + 'T00:00:00Z');

        const k = key({ bol, date: dateISO, time, bay: bay.name, location: opts.location, customer, po });
        if (existingKeys.has(k) || addedKeys.has(k)) {
          result.skipped.push({ tab: opts.tabName, bolNumber: bol, reason: `Already scheduled — ${bay.name} ${dateISO} ${time}` });
          continue;
        }
        const ident = shipmentIdentityKey({ bol, date: dateISO });
        if (ident && existingIdentity.has(ident)) {
          result.skipped.push({ tab: opts.tabName, bolNumber: bol, reason: `Already scheduled — this BOL already has a shipment on ${dateISO}` });
          continue;
        }

        const newShipment: Shipment = stripUndefined({
          id: `SHIP-SCHED-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
          week: `Week ${isoWeekFromDate(dateISO)}`,
          date: dateISO,
          day: SHORT_DAY[dObj.getUTCDay()],
          time: time || '',
          bay: bay.name,
          customer,
          product: productRefs.productDisplayName || productRefs.productName || productRaw,
          po,
          bol,
          qty: parseFloat(cell(row, bay.qty)) || 0,
          carrier: carrier || '',
          arrive: cell(row, bay.arrive),
          start: cell(row, bay.start),
          out: cell(row, bay.out),
          status: 'Scheduled',
          location: opts.location,
        } as Shipment);
        result.newShipments.push(newShipment);
        addedKeys.add(k);
        if (ident) existingIdentity.add(ident);
      } catch (err) {
        result.errors.push({ tab: opts.tabName, rowIdx: r + 1, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return result;
}

/** Run a schedule-grid sync: fetch each tab's raw grid, parse, accumulate.
 *  Later tabs dedup against shipments produced by earlier tabs in the run. */
export async function syncShipmentScheduleFromConfig(
  config: ShipmentScheduleConfig,
  ctx: { existingShipments: Shipment[]; customers: Customer[]; skus: SKU[]; qaProducts: QAProduct[]; carriers: Carrier[] },
): Promise<ShipmentSyncResult> {
  const result: ShipmentSyncResult = { newShipments: [], skipped: [], errors: [] };
  let runningExisting = [...ctx.existingShipments];
  for (const tab of config.tabs) {
    if (!tab.tabName.trim()) continue;
    try {
      const grid = parseCSV(await fetchTabFromSheet(config.sheetId, tab.tabName));
      const r = parseShipmentScheduleGrid(
        grid,
        { tabName: tab.tabName, location: (tab.location || tab.tabName).trim(), year: config.year },
        { ...ctx, existingShipments: runningExisting },
      );
      result.newShipments.push(...r.newShipments);
      result.skipped.push(...r.skipped);
      result.errors.push(...r.errors);
      runningExisting = runningExisting.concat(r.newShipments);
    } catch (err) {
      result.errors.push({ tab: tab.tabName, rowIdx: 0, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

export const DEFAULT_SHIPMENT_SCHEDULE_CONFIG: ShipmentScheduleConfig = {
  name: 'Shipment Schedule', sheetId: '', year: 0, tabs: [{ tabName: '', location: '' }],
};

/* ====================================================================== */
/* Transfer sync — same fetch + parse pipeline, builds Transfer records.  */
/* Tabular sheet layout: one inventory transfer per row. Unlike orders,   */
/* transfers move between two of OUR locations (from → to) rather than to */
/* a customer, so the column map uses From/To instead of Customer/Ship-To.*/
/* ====================================================================== */

export interface TransferSyncResult {
  newTransfers: Transfer[];
  /** Existing transfers whose empty/missing fields were filled from the sheet
   *  (matched by transfer number). Each is the full merged record; the caller
   *  replaces its existing transfer of the same id. */
  updatedTransfers: Transfer[];
  skipped: Array<{ tab: string; transferNumber: string; reason: string }>;
  errors: Array<{ tab: string; rowIdx: number; message: string }>;
  /** Rows on the transfer sheet that are really CUSTOMER shipments (customer-
   *  style PO reference, or an invoice number) — routed to the orders / invoices
   *  importers instead. Their BOLs are AUTO_BOL_PREFIX placeholders that the app
   *  replaces with real auto-assigned BOL numbers before applying. */
  rerouted?: { orders: OrderSyncResult; invoices: InvoiceSyncResult };
}

/** Placeholder BOL stamped on transfer-sheet rows rerouted to orders/invoices;
 *  the app swaps it for a real product-group BOL (generateBOLNumber) on apply. */
export const AUTO_BOL_PREFIX = '__AUTOBOL__';
export const isAutoBolPlaceholder = (bol?: string) => (bol || '').startsWith(AUTO_BOL_PREFIX);

/** True for an INTERNAL transfer reference — two or more letter groups joined by
 *  hyphens (SHER-GRAN-WTC-4, SHER-REFBB-SL-160, SHER-REFMEXBB-WS-161). Anything
 *  else on the BOL/PO column (e.g. 4582349502, PO-12345) is a customer's PO,
 *  meaning the row is a regular customer shipment, not a transfer. */
export function isTransferReference(ref?: string): boolean {
  return /^[A-Z]{2,}-[A-Z]{2,}(?:-[A-Z0-9]+)*$/i.test((ref || '').trim());
}

/** Classify one transfer-sheet row. Invoice number present → customer INVOICE;
 *  customer-style reference → customer ORDER; otherwise a real transfer. The
 *  reference is the row's PO/BOL column (a purely numeric Transfer Number is
 *  treated the same way, in case the sheet's BOL column was mapped there). */
function classifyTransferRow(r: ParsedOrderRow): { kind: 'transfer' | 'order' | 'invoice'; ref: string } {
  const tn = (r.transferNumber || '').trim();
  const ref = ((r.poNumber || '').trim() || (r.bolNumber || '').trim() || (/^\d{6,}$/.test(tn) ? tn : ''));
  // An internal-transfer reference (SHER-GRAN-WTC-…) is ALWAYS a transfer —
  // internal transfers belong only in the Transfers table, never as invoices,
  // even when the sheet row carries an invoice number.
  if (isTransferReference(ref)) return { kind: 'transfer', ref };
  if (isInvoicedValue(r.invoiceNumber)) return { kind: 'invoice', ref };
  if (ref) return { kind: 'order', ref };
  return { kind: 'transfer', ref };
}

export function parsedRowsToTransfersConfigured(
  parsed: ParsedOrderRow[],
  configured: ConfiguredTab[],
  existingTransfers: Transfer[],
  skus: SKU[],
  qaProducts: QAProduct[],
  carriers: Carrier[],
): TransferSyncResult {
  const tabByName = new Map<string, ConfiguredTab>();
  for (const t of configured) tabByName.set(t.tabName, t);

  const result: TransferSyncResult = { newTransfers: [], updatedTransfers: [], skipped: [], errors: [] };

  // Dedup: rows that carry a transfer number are keyed on it; rows without one
  // fall back to a composite of from|to|product|date|po so re-running the sync
  // doesn't duplicate the same movement.
  const existingByNum = new Map<string, Transfer>();
  for (const t of existingTransfers) {
    const k = (t.transferNumber || '').trim().toUpperCase();
    if (k && !existingByNum.has(k)) existingByNum.set(k, t);
  }
  // Also index by the internal transfer REFERENCE (the sheet's BOL, stored in
  // po — e.g. SHER-GRAN-WTC-6). A transfer created by hand in the app gets a
  // TRF-… number, so matching on transfer number alone never recognised it and
  // the sync imported the same railcar a second time.
  for (const t of existingTransfers) {
    const ref = (t.po || '').trim().toUpperCase();
    if (ref && isTransferReference(ref) && !existingByNum.has(ref)) existingByNum.set(ref, t);
  }
  const existingNums = new Set(existingByNum.keys());
  // Track which existing transfers we've already updated this run (and hold the
  // running merged copy so several sheet rows can each fill different gaps).
  const updatedByNum = new Map<string, Transfer>();
  // Transfers ADDED this run, by number. A later row with the same transfer
  // number must merge into the just-added transfer — the old code sent it to
  // existingByNum (where it isn't), spread `undefined` into an id-less garbage
  // record, and each extra row of a multi-row transfer became junk instead of
  // gap-fill. Holds the SAME object pushed into result.newTransfers, so in-place
  // gap-filling updates the result directly.
  const addedByNum = new Map<string, Transfer>();
  const compositeKey = (t: { from: string; to: string; product: string; date: string; po: string }) =>
    `${t.from.toUpperCase()}|${t.to.toUpperCase()}|${t.product.toUpperCase()}|${t.date}|${t.po.toUpperCase()}`;
  const existingComposites = new Set(
    existingTransfers.map(t => compositeKey({
      from: t.from || '', to: t.to || '', product: t.product || '', date: t.shipmentDate || '', po: t.po || '',
    })),
  );
  const addedComposites = new Set<string>();

  // Sequential fallback number for rows that don't supply one. Continues past
  // the existing transfer count so generated numbers don't collide.
  let genSeq = existingTransfers.length + 1;
  const year = new Date().getFullYear();

  for (const r of parsed) {
    try {
      if (isCancelledStatus(r.status)) {
        result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: 'Row marked cancelled' });
        continue;
      }
      // Origin: the row's From column, else the tab's configured default
      // location (the same origin stamped on orders imported from this tab).
      const from = (r.fromLocation || '').trim() || (tabByName.get(r.tab)?.defaultLocation || '').trim();
      const to = (r.toLocation || '').trim();
      if (!from || !to) {
        result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: !from ? 'Row is missing a From location (and the tab has no default location)' : 'Row is missing a To location' });
        continue;
      }
      if (!r.shipmentDate) {
        result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: 'Row has no shipment date' });
        continue;
      }
      if (!Number.isFinite(r.quantityMT) || r.quantityMT <= 0) {
        result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: 'Amount is blank or not a positive number' });
        continue;
      }
      // No per-transfer MT cap: rail transfers routinely exceed one truckload
      // (the MAX_ORDER_MT rule applies to customer orders only).

      const refU = (r.poNumber || '').trim().toUpperCase();
      const numU = ((r.transferNumber || '').trim() || (isTransferReference(refU) ? refU : '')).toUpperCase();
      // A sheet row numbered by transfer number may still be a railcar already
      // entered by hand under its reference — merge into that record instead.
      const refMatch = !existingByNum.has(numU) && refU && isTransferReference(refU) ? existingByNum.get(refU) : undefined;
      if (refMatch && numU) { existingByNum.set(numU, refMatch); existingNums.add(numU); }

      // Per-tab defaults: explicit config > built-in tabDefaults — same as the
      // orders path. The format hint steers resolveProduct to the right QA
      // variant (e.g. Tote → "1000kg GC100" instead of the bulk GC100).
      const explicit = tabByName.get(r.tab);
      const builtIn = tabDefaults(r.tab);
      const expectedFormat = explicit?.expectedFormat ?? builtIn.expectedFormat;
      const netWeightPerUnitKg = explicit?.netWeightPerUnitKg ?? builtIn.netWeightPerUnitKg;
      const productRefs = resolveProduct(r.productRaw, skus, qaProducts, expectedFormat);
      const carrierCanonical = resolveCarrier(r.carrierName, carriers);
      // Stored product name carries the per-unit weight prefix for unitized
      // tabs ("GC100" → "1000kg GC100") unless the resolved catalog name
      // already starts with a kg weight.
      let storedProduct = productRefs.productDisplayName || productRefs.productName;
      if (netWeightPerUnitKg > 0 && storedProduct && !/^\d+(\.\d+)?\s*kg\b/i.test(storedProduct)) {
        storedProduct = `${netWeightPerUnitKg}kg ${storedProduct}`;
      }

      // Fields carried from this sheet row (used to build a new transfer OR to
      // fill an existing one's gaps).
      // A transfer carries EXACTLY ONE lot code. Sheet cells sometimes hold a
      // whole list (multi-line or comma-separated lots for the load) — keep only
      // the FIRST, cleaned; never store the joined list on the transfer.
      const firstLot = (raw?: string): string => {
        const first = (raw || '').split(/[\n,;]+/).map(s => s.trim()).find(Boolean) || '';
        return cleanLotCode(first);
      };
      const fields: Partial<Transfer> = {
        from,
        to,
        shipmentDate: r.shipmentDate,
        arrivalDate: r.deliveryDate || r.shipmentDate,
        carrier: carrierCanonical || '',
        product: storedProduct,
        amount: transferQtyMt(r.quantityMT),
        po: r.poNumber || undefined,
        lotCode: firstLot(r.lotCode) || undefined,
        contractNumber: r.contractNumber || undefined,
        splitNumber: r.splitNumber || undefined,
        papsNo: r.papsNo || undefined,
        customsEntryNo: r.customsEntryNo || undefined,
        customer: r.customerName || undefined,
        brix: r.brix || undefined,
        silo: r.silo || undefined,
        trailerNo: r.trailerNo || undefined,
        portOfEntry: r.portOfEntry || undefined,
        htsCode: r.htsCode || undefined,
        countryOfOrigin: r.countryOfOrigin || undefined,
      };
      const isEmpty = (v: any) => v === undefined || v === null || v === '' || (typeof v === 'number' && v === 0);

      // A later row for a transfer ADDED earlier this run: gap-fill it in place
      // (same object as in result.newTransfers). The transfer keeps ONE lot code
      // — the first row's — because fill-empty never overwrites a set field.
      if (numU && addedByNum.has(numU)) {
        const added = addedByNum.get(numU)! as any;
        for (const [k, v] of Object.entries(fields)) {
          if (isEmpty(added[k]) && !isEmpty(v)) added[k] = v;
        }
        continue;
      }
      // An existing transfer with the same number is UPDATED — only its
      // empty/missing fields are filled from the sheet; populated fields stay.
      if (numU && (existingNums.has(numU) || updatedByNum.has(numU))) {
        const base = updatedByNum.get(numU) || existingByNum.get(numU);
        if (!base) { // number seen but no record to merge into (defensive)
          result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: 'Duplicate transfer number in the sheet' });
          continue;
        }
        const merged: any = { ...base };
        let changed = false;
        for (const [k, v] of Object.entries(fields)) {
          if (isEmpty((merged as any)[k]) && !isEmpty(v)) { merged[k] = v; changed = true; }
        }
        if (changed) updatedByNum.set(numU, merged as Transfer);
        else result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: 'Transfer already exists with no missing fields to fill' });
        continue;
      }

      // IMPORTANT: use the SAME product value that gets stored on the transfer
      // (storedProduct, incl. any kg prefix) so the composite matches
      // existingComposites, which is built from t.product. Diverging here let
      // numberless transfers re-import as duplicates on every sync run.
      const comp = compositeKey({ from, to, product: storedProduct, date: r.shipmentDate, po: r.poNumber });
      if (!numU && (existingComposites.has(comp) || addedComposites.has(comp))) {
        result.skipped.push({ tab: r.tab, transferNumber: r.transferNumber, reason: 'An identical transfer already exists (same from/to/product/date/PO)' });
        continue;
      }

      const transferNumber = numU
        ? r.transferNumber.trim()
        : `TRF-${year}-${String(genSeq++).padStart(3, '0')}`;

      const newTransfer: Transfer = {
        id: `TRF-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        transferNumber,
        from,
        to,
        shipmentDate: r.shipmentDate,
        arrivalDate: r.deliveryDate || r.shipmentDate,
        carrier: carrierCanonical || '',
        product: storedProduct,
        amount: transferQtyMt(r.quantityMT),
        status: 'Pending',
        ...fields,
        // status is authoritative for a NEW transfer; fields doesn't carry it.
      };
      newTransfer.status = 'Pending';

      const added = stripUndefined(newTransfer) as Transfer;
      result.newTransfers.push(added);
      if (numU) addedByNum.set(numU, added); // later same-number rows gap-fill this
      addedComposites.add(comp);
    } catch (err) {
      result.errors.push({ tab: r.tab, rowIdx: r.rowIdx, message: err instanceof Error ? err.message : String(err) });
    }
  }
  result.updatedTransfers = Array.from(updatedByNum.values()).map(t => stripUndefined(t) as Transfer);
  return result;
}

/** Run a transfer sync against any sheet/config. Same fetch + parse path as
 *  orders / invoices / shipments; the difference is the row-to-record build. */
export async function syncTransfersFromConfig(
  config: SheetImportConfig,
  ctx: {
    existingTransfers: Transfer[];
    skus: SKU[];
    qaProducts: QAProduct[];
    carriers: Carrier[];
    existingOrders?: Order[];
    existingInvoices?: Invoice[];
    customers?: Customer[];
  },
): Promise<TransferSyncResult> {
  const allParsed: ParsedOrderRow[] = [];
  const fetchErrors: TransferSyncResult['errors'] = [];

  for (const tab of config.tabs) {
    try {
      const csv = await fetchTabFromSheet(config.sheetId, tab.tabName);
      const rows = parseCSV(csv);
      allParsed.push(...parseConfiguredTab(rows, tab));
    } catch (err) {
      fetchErrors.push({
        tab: tab.tabName,
        rowIdx: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Split the sheet: real transfers vs customer shipments that were entered on
  // the transfer sheet. A customer row's BOL/PO column is the CUSTOMER'S PO, and
  // its BOL is auto-assigned by the app (placeholder here, real number on apply).
  const transferRows: ParsedOrderRow[] = [];
  const orderRows: ParsedOrderRow[] = [];
  const invoiceRows: ParsedOrderRow[] = [];
  const fromByPlaceholder = new Map<string, string>();
  let autoSeq = 0;
  for (const r of allParsed) {
    const { kind, ref } = classifyTransferRow(r);
    if (kind === 'transfer') { transferRows.push(r); continue; }
    const placeholder = `${AUTO_BOL_PREFIX}${++autoSeq}`;
    const from = (r.fromLocation || '').trim() || (config.tabs.find(t => t.tabName === r.tab)?.defaultLocation || '').trim();
    fromByPlaceholder.set(placeholder, from);
    const routed: ParsedOrderRow = {
      ...r,
      poNumber: ref || r.poNumber,
      bolNumber: placeholder,
      shipToName: r.shipToName || r.toLocation || '',
    };
    (kind === 'invoice' ? invoiceRows : orderRows).push(routed);
  }

  const result = parsedRowsToTransfersConfigured(
    transferRows, config.tabs,
    ctx.existingTransfers, ctx.skus, ctx.qaProducts, ctx.carriers,
  );
  result.errors.unshift(...fetchErrors);

  if (orderRows.length || invoiceRows.length) {
    const existingOrders = ctx.existingOrders || [];
    const existingInvoices = ctx.existingInvoices || [];
    const customers = ctx.customers || [];
    const orders = parsedRowsToOrdersConfigured(orderRows, config.tabs, existingOrders, customers, ctx.skus, ctx.qaProducts, ctx.carriers, existingInvoices);
    const invoices = parsedRowsToInvoicesConfigured(invoiceRows, config.tabs, existingInvoices, existingOrders, customers, ctx.skus, ctx.qaProducts, ctx.carriers);
    // Origin = the transfer row's From location (the tab default otherwise).
    const withOrigin = <T extends { bolNumber?: string; location?: string }>(rec: T): T => {
      const from = fromByPlaceholder.get(rec.bolNumber || '');
      return from && !(rec.location || '').trim() ? { ...rec, location: from } : rec;
    };
    orders.newOrders = orders.newOrders.map(withOrigin);
    invoices.newInvoices = invoices.newInvoices.map(withOrigin);
    // An UPDATE (matched by PO / invoice number) must never adopt a placeholder
    // BOL — restore the existing record's real BOL.
    const ordById = new Map(existingOrders.map(o => [o.id, o]));
    orders.updatedOrders = (orders.updatedOrders || []).map(o =>
      isAutoBolPlaceholder(o.bolNumber) ? { ...o, bolNumber: ordById.get(o.id)?.bolNumber || '' } : o);
    const invById = new Map(existingInvoices.map(i => [i.id, i]));
    invoices.updatedInvoices = invoices.updatedInvoices.map(i =>
      isAutoBolPlaceholder(i.bolNumber) ? { ...i, bolNumber: invById.get(i.id)?.bolNumber || '' } : i);
    result.rerouted = { orders, invoices };
  }
  return result;
}

/** Default transfer-sync preset — tabular layout starter. Users clone it,
 *  point at their sheet, then "Fetch Headers" + "Auto-detect Columns". */
export const DEFAULT_TRANSFER_IMPORT_CONFIG: SheetImportConfig = {
  name: 'Transfers (tabular template)',
  sheetId: '',
  tabs: [
    {
      tabName: 'Sheet1',
      columns: {
        // Indices left blank — map them in the configurator from a real sheet.
      },
    },
  ],
};

/** Canonical field list for the transfer column-mapping UI (label + key).
 *  Reuses generic ColumnMap keys (product, carrier, quantityMT, etc.) plus the
 *  transfer-specific fromLocation / toLocation / transferNumber / lotCode. */
export const TRANSFER_FIELDS: Array<{ key: keyof ColumnMap; label: string; required?: boolean }> = [
  { key: 'transferNumber', label: 'Transfer Number' },
  { key: 'fromLocation', label: 'From (origin)', required: true },
  { key: 'toLocation', label: 'To (destination)', required: true },
  { key: 'product', label: 'Product' },
  { key: 'customer', label: 'Customer' },
  { key: 'quantityMT', label: 'Amount (MT)', required: true },
  { key: 'carrier', label: 'Carrier' },
  { key: 'shipmentDate', label: 'Shipment Date', required: true },
  { key: 'deliveryDate', label: 'Arrival Date' },
  { key: 'poNumber', label: 'PO Number' },
  { key: 'invoiceNumber', label: 'Invoice Number' },
  { key: 'contractNumber', label: 'Contract #' },
  { key: 'splitNumber', label: 'Split #' },
  { key: 'lotCode', label: 'Lot Code' },
  { key: 'countryOfOrigin', label: 'Country of Origin' },
  { key: 'brix', label: 'Brix' },
  { key: 'silo', label: 'Silo' },
  { key: 'trailerNo', label: 'Trailer #' },
  { key: 'papsNo', label: 'PAPS #' },
  { key: 'customsEntryNo', label: 'Customs Entry #' },
  { key: 'portOfEntry', label: 'Port of Entry' },
  { key: 'htsCode', label: 'HTS Code' },
  { key: 'status', label: 'Status / Cancellation' },
];

// ─────────────────────────────────────────────────────────────────────────────
// Lot Codes (Lot Code Testing Log) sync — mirrors the transfer path. Maps a lab
// testing-log sheet to LotCode records (Lot# → lotCode column, Date →
// shipmentDate). No product resolution needed — the log stores raw test values.
// ─────────────────────────────────────────────────────────────────────────────

export interface LotCodeSyncResult {
  newLotCodes: LotCode[];
  /** Existing lot codes whose empty fields were filled from the sheet (matched by
   *  lot number). Each is the full merged record; the caller replaces by id. */
  updatedLotCodes: LotCode[];
  skipped: Array<{ tab: string; lotNumber: string; reason: string }>;
  errors: Array<{ tab: string; rowIdx: number; message: string }>;
}

/** Day-of-year (001-366) from an ISO date, for LotCode.julianDate. */
function julianDayOfYear(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const d = new Date(iso + 'T12:00:00');
  if (isNaN(d.getTime())) return '';
  const start = new Date(d.getFullYear(), 0, 0);
  return String(Math.floor((d.getTime() - start.getTime()) / 86400000)).padStart(3, '0');
}

export function parsedRowsToLotCodesConfigured(
  parsed: ParsedOrderRow[],
  existingLotCodes: LotCode[],
  /** Per-tab default sugar type, keyed by tab name — stamped on rows whose sheet
   *  has no (mapped) Sugar Type column, so imports appear under the right filter. */
  tabDefaultSugarType?: Map<string, string>,
): LotCodeSyncResult {
  const result: LotCodeSyncResult = { newLotCodes: [], updatedLotCodes: [], skipped: [], errors: [] };
  const norm = (s?: string) => (s || '').trim();
  const category = (v: string): LotCode['category'] => {
    const s = v.trim().toLowerCase();
    if (s.startsWith('org')) return 'Organic';
    if (s.startsWith('con')) return 'Conventional';
    return '';
  };
  const silo = (v: string): LotCode['silo'] => {
    const s = v.trim().toLowerCase();
    if (s.startsWith('e')) return 'East';
    if (s.startsWith('w')) return 'West';
    if (s.startsWith('n')) return 'North';
    if (s.startsWith('s')) return 'South';
    return '';
  };
  const yesNo = (v: string): LotCode['flavourOdourOk'] => {
    const s = v.trim().toLowerCase();
    if (['y', 'yes', 'ok', 'pass', 'true', '1'].includes(s)) return 'Yes';
    if (['n', 'no', 'fail', 'false', '0'].includes(s)) return 'No';
    return '';
  };

  const existingByLot = new Map<string, LotCode>();
  for (const lc of existingLotCodes) {
    const k = lotKey(lc.lotNumber);
    if (k && !existingByLot.has(k)) existingByLot.set(k, lc);
  }
  const existingLots = new Set(existingByLot.keys());
  const updatedByLot = new Map<string, LotCode>();
  // Lots CREATED earlier in this same import, keyed by lot number, so a later row
  // with the same (new) lot number fills the already-pushed record in place rather
  // than producing an id-less phantom update.
  const newByLot = new Map<string, LotCode>();

  const compositeKey = (bol: string, date: string, tank: string) =>
    `${bol.toUpperCase()}|${date}|${tank.toUpperCase()}`;
  const existingComposites = new Set(
    existingLotCodes.map(lc => compositeKey(lc.bolNumber || '', lc.date || '', lc.tankNumber || '')),
  );
  const addedComposites = new Set<string>();

  for (const r of parsed) {
    try {
      if (isCancelledStatus(r.status)) {
        result.skipped.push({ tab: r.tab, lotNumber: r.lotCode || '', reason: 'Row marked cancelled' });
        continue;
      }
      // Structured HS- lot codes never contain internal spaces; strip any a sheet
      // cell carried in (e.g. "HS-L00C26222- S3"). Dedup below keys on BOL|date|tank,
      // so this doesn't affect matching.
      const lotNumber = cleanLotCode(norm(r.lotCode));
      const date = norm(r.shipmentDate);
      const bol = norm(r.bolNumber);
      const tank = norm(r.tankNumber);
      if (!lotNumber && !date && !bol) {
        result.skipped.push({ tab: r.tab, lotNumber, reason: 'Row has no lot number, date or BOL' });
        continue;
      }

      // Fields carried from this sheet row (build a new lot OR fill an existing one's gaps).
      const fields: Partial<LotCode> = {
        lotNumber: lotNumber || undefined,
        tankNumber: tank || undefined,
        date: date || undefined,
        julianDate: date ? (julianDayOfYear(date) || undefined) : undefined,
        category: category(norm(r.category)) || undefined,
        silo: silo(norm(r.silo)) || undefined,
        brix: norm(r.brix) || undefined,
        ph: norm(r.ph) || undefined,
        color: norm(r.color) || undefined,
        temperature: norm(r.temperature) || undefined,
        invert: norm(r.invert) || undefined,
        ash: norm(r.ash) || undefined,
        moisture: norm(r.moisture) || undefined,
        flavourOdourOk: yesNo(norm(r.flavourOdourOk)) || undefined,
        testerName: norm(r.testerName) || undefined,
        notes: norm(r.notes) || undefined,
        weeklyVerification: norm(r.weeklyVerification) || undefined,
        sugarType: norm(r.sugarType) || tabDefaultSugarType?.get(r.tab) || undefined,
        countryOfOrigin: norm(r.countryOfOrigin) || undefined,
        bolNumber: bol || undefined,
        customerPo: norm(r.customerPo) || undefined,
        // Loading-log fields (customer/BOL also filled by the invoice/order backfill).
        customerName: norm(r.customerName) || undefined,
        qtyMt: norm(r.qtyMt) || undefined,
        exitTime: norm(r.exitTime) || undefined,
        arrivalTime: norm(r.arrivalTime) || undefined,
        carrierName: norm(r.carrierName) || undefined,
        trailerNumber: norm(r.trailerNo) || undefined,
        loaderName: norm(r.loaderName) || undefined,
        loadedFrom: norm(r.loadedFrom) || undefined,
        sugarUsed: norm(r.sugarUsed) || undefined,
        tempLoadingBay: norm(r.tempLoadingBay) || undefined,
        atmosphericTemp: norm(r.atmosphericTemp) || undefined,
        colorConfirmedCoa: norm(r.colorConfirmedCoa) || undefined,
        moistureConfirmedCoa: norm(r.moistureConfirmedCoa) || undefined,
        sucrose: norm(r.sucrose) || undefined,
        foreignMaterial: norm(r.foreignMaterial) || undefined,
        sievingResults: norm(r.sievingResults) || undefined,
        sugarLumpsGrams: norm(r.sugarLumpsGrams) || undefined,
        initials: norm(r.initials) || undefined,
      };
      const isEmpty = (v: any) => v === undefined || v === null || v === '';

      const lotU = lotKey(lotNumber); // must match how existingByLot/newByLot are keyed
      // A lot number created earlier in THIS import: fill the pending new record's
      // empty fields in place (it's already in newLotCodes, keeping its id/createdAt).
      const pendingNew = lotU ? newByLot.get(lotU) : undefined;
      if (pendingNew) {
        for (const [k, v] of Object.entries(fields)) {
          if (isEmpty((pendingNew as any)[k]) && !isEmpty(v)) (pendingNew as any)[k] = v;
        }
        continue;
      }
      // Existing lot with the same number → fill only its empty fields.
      if (lotU && (existingLots.has(lotU) || updatedByLot.has(lotU))) {
        const base = updatedByLot.get(lotU) || existingByLot.get(lotU);
        if (base) {
          const merged: any = { ...base };
          let changed = false;
          for (const [k, v] of Object.entries(fields)) {
            if (isEmpty((merged as any)[k]) && !isEmpty(v)) { merged[k] = v; changed = true; }
          }
          if (changed) updatedByLot.set(lotU, merged as LotCode);
          else result.skipped.push({ tab: r.tab, lotNumber, reason: 'Lot code already exists with no missing fields to fill' });
          continue;
        }
      }

      // Numberless rows dedup on BOL|date|tank so re-runs don't duplicate. Also
      // match a date-LESS variant against EXISTING records: a numberless row
      // imported before dates parsed holds a blank date, so once parseSheetDate
      // starts resolving that cell the full key would no longer match its prior
      // record and the row would duplicate — the date-less check re-links it.
      const comp = compositeKey(bol, date, tank);
      const compNoDate = compositeKey(bol, '', tank);
      if (!lotU && (existingComposites.has(comp) || addedComposites.has(comp) ||
                    (date !== '' && existingComposites.has(compNoDate)))) {
        result.skipped.push({ tab: r.tab, lotNumber, reason: 'An identical lot row already exists (same BOL/date/tank)' });
        continue;
      }

      const newLot: LotCode = {
        id: `LOT-IMPORT-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        lotNumber, tankNumber: '', date, julianDate: date ? julianDayOfYear(date) : '',
        category: '', productGroup: '', silo: '', brix: '', ph: '', color: '', temperature: '',
        invert: '', ash: '', moisture: '', flavourOdourOk: '', testerId: '', testerName: '',
        notes: '', weeklyVerification: '', sugarType: '', countryOfOrigin: '', bolNumber: '',
        customerPo: '', createdAt: new Date().toISOString(),
        ...fields,
      };
      const stripped = stripUndefined(newLot) as LotCode;
      result.newLotCodes.push(stripped);
      if (lotU) { existingLots.add(lotU); newByLot.set(lotU, stripped); }
      addedComposites.add(comp);
    } catch (err) {
      result.errors.push({ tab: r.tab, rowIdx: r.rowIdx, message: err instanceof Error ? err.message : String(err) });
    }
  }
  result.updatedLotCodes = Array.from(updatedByLot.values()).map(lc => stripUndefined(lc) as LotCode);
  return result;
}

/** Collapse duplicate lot-code records into ONE per lot, merging their data
 *  (fill blanks only — the canonical/first record's non-empty values are kept)
 *  and dropping the extras. This is the QA analog of the orders/invoices
 *  "no duplicate PO/BOL, fill missing info" merge, run on every lot-code sync so
 *  pre-existing duplicates are cleaned up, not just prevented.
 *
 *  Two records are the SAME lot when they share a non-blank lot number, OR — when
 *  that wouldn't fuse two clearly-different lots — the same non-blank BOL|date|tank
 *  (so a load first imported number-less by BOL and later WITH a lot number
 *  collapses into one). A composite match is rejected when both records carry a
 *  DIFFERENT non-blank lot number, so two genuine lots on one BOL stay separate.
 *
 *  Returns the deduped list (canonical order preserved) plus the ids removed. */
export function collapseLotCodeDuplicates(lotCodes: LotCode[]): { merged: LotCode[]; removedIds: string[] } {
  const normLot = (s?: string) => lotKey(s);
  const compOf = (lc: LotCode) => {
    const bol = (lc.bolNumber || '').trim().toUpperCase();
    if (!bol) return '';
    return `${bol}|${(lc.date || '').trim()}|${(lc.tankNumber || '').trim().toUpperCase()}`;
  };
  const isEmpty = (v: any) => v === undefined || v === null || v === '';
  const fillInto = (target: LotCode, src: LotCode) => {
    for (const k of Object.keys(src) as (keyof LotCode)[]) {
      if (k === 'id' || k === 'createdAt') continue;
      if (isEmpty((target as any)[k]) && !isEmpty((src as any)[k])) (target as any)[k] = (src as any)[k];
    }
  };
  const canon: LotCode[] = [];
  const byLot = new Map<string, number>();   // lot number → index in canon
  const byComp = new Map<string, number>();  // BOL|date|tank → index in canon
  const removedIds: string[] = [];
  for (const lc of lotCodes) {
    const lotU = normLot(lc.lotNumber);
    const comp = compOf(lc);
    let idx = lotU && byLot.has(lotU) ? byLot.get(lotU)! : -1;
    if (idx < 0 && comp && byComp.has(comp)) {
      const cand = byComp.get(comp)!;
      const candLot = normLot(canon[cand].lotNumber);
      // Only fuse via BOL when the lots don't conflict (one is blank or they match).
      if (!candLot || !lotU || candLot === lotU) idx = cand;
    }
    if (idx >= 0) {
      fillInto(canon[idx], lc);
      // Register any keys the merge just learned so later rows still link here.
      const mLot = normLot(canon[idx].lotNumber);
      if (mLot && !byLot.has(mLot)) byLot.set(mLot, idx);
      const mComp = compOf(canon[idx]);
      if (mComp && !byComp.has(mComp)) byComp.set(mComp, idx);
      removedIds.push(lc.id);
    } else {
      const copy = { ...lc };
      const i = canon.push(copy) - 1;
      if (lotU) byLot.set(lotU, i);
      if (comp) byComp.set(comp, i);
    }
  }
  return { merged: canon, removedIds };
}

/** Run a lot-code sync against any sheet/config. Same fetch + parse path as the
 *  other entities; only the row-to-record build differs. */
export async function syncLotCodesFromConfig(
  config: SheetImportConfig,
  ctx: { existingLotCodes: LotCode[] },
): Promise<LotCodeSyncResult> {
  const allParsed: ParsedOrderRow[] = [];
  const fetchErrors: LotCodeSyncResult['errors'] = [];
  // Per-tab default sugar type: the tab's explicit setting, else inferred from the
  // tab NAME (e.g. "Granulated Loads 2026" → Granulated). Stamped on rows whose
  // sheet has no Sugar Type column so imports match the Lot Code Testing Log filter.
  const tabDefaultSugarType = new Map<string, string>();
  for (const tab of config.tabs) {
    const explicit = (tab.defaultSugarType || '').trim();
    const st = explicit || inferSugarTypeFromName(tab.tabName);
    if (st) tabDefaultSugarType.set(tab.tabName, st);
  }
  for (const tab of config.tabs) {
    try {
      const csv = await fetchTabFromSheet(config.sheetId, tab.tabName);
      const rows = parseCSV(csv);
      allParsed.push(...parseConfiguredTab(rows, tab));
    } catch (err) {
      fetchErrors.push({ tab: tab.tabName, rowIdx: 0, message: err instanceof Error ? err.message : String(err) });
    }
  }
  const result = parsedRowsToLotCodesConfigured(allParsed, ctx.existingLotCodes, tabDefaultSugarType);
  result.errors.unshift(...fetchErrors);
  return result;
}

/** Guess a sugar type from a sheet/tab name (case-insensitive substring). Returns
 *  '' when nothing recognizable is present. Used as the fallback default so a
 *  "Granulated Loads" / "Liquid Loads" tab stamps its rows without extra config. */
export function inferSugarTypeFromName(name: string): string {
  const s = (name || '').toLowerCase();
  if (s.includes('granulat')) return 'Granulated';
  if (s.includes('liquid')) return 'Liquid';
  if (s.includes('molasses')) return 'Molasses';
  if (s.includes('icing')) return 'Icing';
  if (s.includes('brown')) return 'Brown';
  if (s.includes('yellow')) return 'Yellow';
  return '';
}

/** Default lot-code-sync preset — blank tabular starter. */
export const DEFAULT_LOTCODE_IMPORT_CONFIG: SheetImportConfig = {
  name: 'Lot Codes (tabular template)',
  sheetId: '',
  tabs: [{ tabName: 'Sheet1', columns: {} }],
};

/** Canonical field list for the lot-code column-mapping UI (label + key). */
export const LOTCODE_FIELDS: Array<{ key: keyof ColumnMap; label: string; required?: boolean }> = [
  { key: 'lotCode', label: 'Lot #', required: true },
  { key: 'shipmentDate', label: 'Date', required: true },
  { key: 'bolNumber', label: 'BOL #' },
  { key: 'customer', label: 'Customer' },
  { key: 'customerPo', label: 'PO #' },
  { key: 'qtyMt', label: 'QTY MT' },
  { key: 'arrivalTime', label: 'Arrival Time' },
  { key: 'exitTime', label: 'Exit Time' },
  { key: 'carrier', label: 'Carrier Name' },
  { key: 'trailerNo', label: 'Trailer #' },
  { key: 'loaderName', label: 'Loader Name' },
  { key: 'tankNumber', label: 'Tank #' },
  { key: 'sugarType', label: 'Sugar Type' },
  { key: 'loadedFrom', label: 'Loaded From' },
  { key: 'sugarUsed', label: 'Sugar Used' },
  { key: 'brix', label: 'Brix' },
  { key: 'ph', label: 'PH' },
  { key: 'temperature', label: 'Temperature °C' },
  { key: 'tempLoadingBay', label: 'Temperature at Loading Bay °C' },
  { key: 'atmosphericTemp', label: 'Atmospheric Temperature °C' },
  { key: 'color', label: 'Color ICUMSA' },
  { key: 'colorConfirmedCoa', label: 'Color Confirmed on COA %' },
  { key: 'invert', label: 'Invert %' },
  { key: 'moisture', label: 'Moisture %' },
  { key: 'moistureConfirmedCoa', label: 'Moisture Confirmed on COA %' },
  { key: 'ash', label: 'Ash %' },
  { key: 'sucrose', label: 'Sucrose %' },
  { key: 'foreignMaterial', label: 'Foreign Material Identified Y/N' },
  { key: 'sievingResults', label: 'Sieving Results' },
  { key: 'sugarLumpsGrams', label: 'Sugar Lumps (grams)' },
  { key: 'flavourOdourOk', label: 'Flavour/Odour OK' },
  { key: 'initials', label: 'Initials' },
  { key: 'testerName', label: 'Tester' },
  { key: 'category', label: 'Conv./Organic' },
  { key: 'silo', label: 'Silo' },
  { key: 'countryOfOrigin', label: 'Country of Origin' },
  { key: 'notes', label: 'Note' },
  { key: 'weeklyVerification', label: 'Weekly Verification' },
  { key: 'status', label: 'Status / Cancellation' },
];

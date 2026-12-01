// Demurrage invoice clean-up — shared by the PO-inbox import, "Scan Demurrage"
// and the one-time repair of stored rows, so all three agree.
//
// The AI reading carrier invoices / detention slips got several fields wrong:
//   • the carrier's OWN invoice number as the PO (PO == invoice #), or a date
//     read as an invoice/PO number ("2024-06-03");
//   • a PO or a carrier pro number in the BOL field — every Sucro BOL starts
//     with letters (B600491, L5001043, JVBK50281, PYXD0027067), so an all-digit
//     BOL never is one;
//   • the wrong YEAR on invoice / shipment dates (2076, 2016, 2022 …);
//   • HOURS where a dollar amount belongs, or $0 on slips that only list the
//     billable hours ("Billable Detention Time: 6.25", "Bill 1hr").
// Customer / location / shipment date are filled (blanks only) from the order,
// invoice or shipment-schedule row the PO or BOL points at, and an hours-only
// slip is priced at the carrier's hourly charge (Carriers table) when one is set.
//
// A cleaned row is stamped (cleanupV) so the stored-row repair runs once per row
// and never second-guesses a value an operator typed afterwards; only the
// hours × rate pricing keeps applying (priceDemurrage), e.g. once a carrier's
// hourly charge is entered.

import type { Carrier, DemurrageInvoice } from '../types';
import { poKey } from './poNumber';

/** Bump to re-run the clean-up over stored rows after changing the rules. */
export const DEMURRAGE_CLEANUP_V = 1;

export interface DemurrageMatchSource {
  po?: string;
  bolNumber?: string;
  customer?: string;
  location?: string;
  shipmentDate?: string;
  date?: string;
}

export interface DemurrageIndex {
  byPo: Map<string, DemurrageMatchSource>;
  byBol: Map<string, DemurrageMatchSource>;
}

/** PO (numeric key) / BOL lookups; the first row wins, like Array.find. */
export function indexDemurrageSources(rows: DemurrageMatchSource[]): DemurrageIndex {
  const byPo = new Map<string, DemurrageMatchSource>();
  const byBol = new Map<string, DemurrageMatchSource>();
  for (const r of rows) {
    const pk = (r.po || '').trim() ? poKey(r.po) : '';
    if (pk && !byPo.has(pk)) byPo.set(pk, r);
    const bk = (r.bolNumber || '').trim().toUpperCase();
    if (bk && !byBol.has(bk)) byBol.set(bk, r);
  }
  return { byPo, byBol };
}

export interface DemurrageContext {
  orders: DemurrageIndex;
  invoices: DemurrageIndex;
  shipments: DemurrageIndex;   // schedule rows
  carriers: Carrier[];
  /** ISO date the invoice arrived (email received / scan / created) — the year anchor. */
  refDate: string;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_LIKE_RE = /^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})$/;
const round2 = (n: number) => Math.round(n * 100) / 100;
const dayNum = (iso: string) => {
  const m = ISO_RE.exec(iso);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN;
};

/** A demurrage date more than ~6 months from when the invoice arrived has the
 *  wrong year: move it to the arrival year (or the year before, when that would
 *  land well after the arrival). Non-ISO values are left alone. */
export function fixDemurrageYear(date: string | undefined, refDate: string): string | undefined {
  if (!date) return date;
  const m = ISO_RE.exec(date.trim());
  const ref = dayNum(refDate);
  if (!m || !Number.isFinite(ref)) return date;
  const d = dayNum(date.trim());
  if (Math.abs(d - ref) <= 200) return date;
  const refYear = +refDate.slice(0, 4);
  let cand = `${refYear}-${m[2]}-${m[3]}`;
  if (!Number.isFinite(dayNum(cand))) return date;
  if (dayNum(cand) - ref > 45) cand = `${refYear - 1}-${m[2]}-${m[3]}`;
  return cand;
}

/** Billable hours written in a description, for $0 slips. */
export function hoursFromText(text: string | undefined): number | undefined {
  const t = (text || '').replace(/(\d),(\d)/g, '$1.$2');
  if (!t.trim()) return undefined;
  const num = '(\\d+(?:\\.\\d+)?|\\.\\d+)';
  const patterns = [
    new RegExp(`billable\\s+(?:detention|demurrage|wait(?:ing)?)?\\s*time\\s*[:=]?\\s*${num}`, 'i'),
    new RegExp(`\\bbill(?:ed)?\\s+${num}\\s*(?:hours?|hrs?|h)\\b`, 'i'),
    new RegExp(`${num}\\s*(?:hours?|hrs?|h)\\b`, 'i'),
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (m) {
      const n = parseFloat(m[1]);
      if (Number.isFinite(n) && n > 0 && n <= 72) return n;
    }
  }
  return undefined;
}

/** The carrier's hourly demurrage charge from the Carriers table: a "Per hour"
 *  charge named like demurrage / detention / wait / delay / layover, else its
 *  only per-hour charge. */
export function carrierHourlyCharge(carriers: Carrier[], carrierName: string | undefined): { name: string; amount: number } | undefined {
  const n = (carrierName || '').trim().toLowerCase();
  if (!n) return undefined;
  const c = carriers.find(x => (x.name || '').trim().toLowerCase() === n);
  const hourly = (c?.charges || []).filter(ch => ch.basis === 'Per hour' && Number(ch.amount) > 0);
  const pick = hourly.find(ch => /demurrage|detention|wait|delay|layover/i.test(ch.name || '')) || (hourly.length === 1 ? hourly[0] : undefined);
  return pick ? { name: pick.name || 'hourly charge', amount: Number(pick.amount) } : undefined;
}

/** Price a $0 row that has billable hours: the hourly rate printed on the
 *  invoice, else the carrier's hourly charge. Returns the row unchanged when
 *  it already has an amount or no rate is known. */
export function priceDemurrage(d: DemurrageInvoice, carriers: Carrier[]): DemurrageInvoice {
  if (Number(d.amount) > 0 || !(Number(d.hours) > 0)) return d;
  const printed = Number(d.hourlyRate) > 0 ? { name: 'rate on invoice', amount: Number(d.hourlyRate) } : undefined;
  const rate = printed || carrierHourlyCharge(carriers, d.carrier);
  if (!rate) return d;
  return {
    ...d,
    amount: round2(Number(d.hours) * rate.amount),
    amountBasis: `${d.hours} h × $${rate.amount.toFixed(2)}/h (${rate.name})`,
  };
}

export function normalizeDemurrage(input: DemurrageInvoice, ctx: DemurrageContext): DemurrageInvoice {
  let d: DemurrageInvoice = { ...input };
  d.invoiceNumber = (d.invoiceNumber || '').trim();
  d.po = (d.po || '').trim();
  d.bolNumber = (d.bolNumber || '').trim();

  // References: dates are never numbers; the carrier's invoice # is not the PO.
  if (DATE_LIKE_RE.test(d.invoiceNumber)) d.invoiceNumber = '';
  if (DATE_LIKE_RE.test(d.po)) d.po = '';
  if (DATE_LIKE_RE.test(d.bolNumber)) d.bolNumber = '';
  if (d.po && d.invoiceNumber && d.po.toLowerCase() === d.invoiceNumber.toLowerCase()) d.po = '';

  const knownPo = (ref: string) => {
    const k = ref ? poKey(ref) : '';
    return !!k && (ctx.orders.byPo.has(k) || ctx.invoices.byPo.has(k) || ctx.shipments.byPo.has(k));
  };
  // BOL: every Sucro BOL has letters. An all-digit "BOL" is a PO (moved when the
  // PO is blank and it matches a real one) or a carrier pro number (dropped).
  if (d.bolNumber && (!/[A-Z]/i.test(d.bolNumber) || (d.po && poKey(d.bolNumber) === poKey(d.po)))) {
    if (!d.po && knownPo(d.bolNumber)) d.po = d.bolNumber;
    d.bolNumber = '';
  }

  // Dates: fix impossible years against when the invoice arrived.
  const ref = ctx.refDate || new Date().toISOString().slice(0, 10);
  d.shipmentDate = fixDemurrageYear(d.shipmentDate, ref) || undefined;
  d.invoiceDate = fixDemurrageYear(d.invoiceDate, ref) || undefined;
  // An invoice can't predate its shipment: a year-corrected invoice date that
  // still does was misread beyond repair — leave it blank for the operator.
  if (d.invoiceDate !== input.invoiceDate && d.invoiceDate && d.shipmentDate
    && dayNum(d.invoiceDate) < dayNum(d.shipmentDate) - 3) d.invoiceDate = undefined;

  // Fill blank customer / location / shipment date / BOL from what the PO or
  // BOL points at: the order, else the invoice, else the schedule row.
  const pk = d.po ? poKey(d.po) : '';
  const bolU = d.bolNumber.toUpperCase();
  const find = (ix: DemurrageIndex) => (pk ? ix.byPo.get(pk) : undefined) || (bolU ? ix.byBol.get(bolU) : undefined);
  const match = find(ctx.orders) || find(ctx.invoices) || find(ctx.shipments);
  if (match) {
    if (!(d.customer || '').trim() && (match.customer || '').trim()) d.customer = (match.customer || '').trim();
    if (!(d.location || '').trim() && (match.location || '').trim()) d.location = (match.location || '').trim();
    const shipDate = (match.shipmentDate || match.date || '').trim();
    if (!d.shipmentDate && ISO_RE.test(shipDate)) d.shipmentDate = shipDate;
    const mb = (match.bolNumber || '').trim();
    if (!d.bolNumber && mb && /[A-Z]/i.test(mb)) d.bolNumber = mb;
  }

  // Hours vs dollars. A tiny "amount" with no currency on a row without hours is
  // the hours figure; a $0 row takes its hours from the description.
  const amount = Number(d.amount) || 0;
  if (d.hours === undefined && amount > 0 && amount <= 12 && !d.currency && !d.amountBasis) {
    d.hours = amount;
    d.amount = 0;
  }
  if (d.hours === undefined && !(Number(d.amount) > 0)) {
    const h = hoursFromText(d.description);
    if (h !== undefined) d.hours = h;
  }
  d = priceDemurrage(d, ctx.carriers);

  for (const k of ['hours', 'hourlyRate', 'netAmount', 'amountBasis', 'invoiceDate', 'shipmentDate'] as const) {
    if (d[k] === undefined || d[k] === '') delete d[k];
  }
  d.cleanupV = DEMURRAGE_CLEANUP_V;
  return d;
}

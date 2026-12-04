import type { Invoice, OrderLineItem } from '../types';
import { poKey } from './poNumber';

/**
 * Unique invoice BOLs.
 *
 * BOL numbers are assigned internally, so the import sheets reuse them across
 * invoices by mistake (two customers' loads on one BOL, a re-bill on the old
 * BOL, …). Invoice and PO numbers can't change, but the BOL can. When several
 * invoices share a BOL, one keeps it and every other gets "<BOL>-2", "-3", …
 * with the sheet's BOL kept in `sourceBolNumber`.
 *
 * Exception: invoices sharing the BOL AND the PO (and customer) are ONE load
 * billed on several contracts — those are merged into one invoice instead
 * (buildMergedInvoice, below).
 *
 * The rename has to survive every future sync. The invoice sync matches
 * invoices by invoice NUMBER and never overwrites a BOL. Its BOL-based lookups
 * (number-less invoices, un-billed rows, "Not in the Sheet", billed-order
 * checks) read `invoiceSheetBol`, so a renamed invoice behaves exactly as it
 * did before the rename. New sheet invoices that land on a BOL another invoice
 * holds get the next suffix at import time.
 *
 * Suffixed BOLs can never collide with a plant BOL: those are a letter + digits
 * (no hyphen), and `bolSequenceNumber` ignores "<prefix><digits>-<n>", so the
 * app's own BOL numbering is unaffected.
 */

export const bolKeyOf = (bol?: string | null): string => (bol || '').trim().toUpperCase();

/** The BOL the import sheet records for this invoice: the sheet's original when
 *  the app renamed it for uniqueness, else its own BOL. */
export const invoiceSheetBol = (inv: Pick<Invoice, 'bolNumber' | 'sourceBolNumber'>): string =>
  ((inv.sourceBolNumber || '').trim() || (inv.bolNumber || '').trim());

/** Upper-cased keys an invoice answers to: its own BOL and, when renamed, the sheet's. */
export const invoiceBolKeys = (inv: Pick<Invoice, 'bolNumber' | 'sourceBolNumber'>): string[] => {
  const own = bolKeyOf(inv.bolNumber);
  const src = bolKeyOf(inv.sourceBolNumber);
  return src && src !== own ? [own, src].filter(Boolean) : (own ? [own] : []);
};

/** Do two invoices describe the SAME load? They share the BOL (their own or the
 *  sheet's), the split number, or the same date AND quantity. Used to tell a
 *  real duplicate PO from a coincidental one: customers reuse PO numbers
 *  (another customer's PO, a blanket PO across loads), so a shared PO — even
 *  with the same customer — is not a duplicate on its own. */
export function invoicesShareLoad(a: Invoice, b: Invoice): boolean {
  const kb = invoiceBolKeys(b);
  if (invoiceBolKeys(a).some(k => kb.includes(k))) return true;
  const sa = (a.splitNo || '').trim().toUpperCase();
  if (sa && sa === (b.splitNo || '').trim().toUpperCase()) return true;
  const da = (a.date || '').trim().slice(0, 10);
  const qa = Math.round((Number(a.qty) || 0) * 100);
  return !!da && da === (b.date || '').trim().slice(0, 10) && qa > 0 && qa === Math.round((Number(b.qty) || 0) * 100);
}

/** First "<base>-N" (N ≥ 2) not in `taken` (upper-cased keys). Reserves it in `taken`. */
export function nextUniqueBol(base: string, taken: Set<string>): string {
  const b = (base || '').trim();
  for (let n = 2; ; n++) {
    const candidate = `${b}-${n}`;
    const key = candidate.toUpperCase();
    if (!taken.has(key)) { taken.add(key); return candidate; }
  }
}


// ── Merging one load billed on several contracts ─────────────────────────────
// An order that needs several contracts to make up its volume ships as ONE
// load (one BOL, one PO) but the sheet bills each contract under its own
// invoice number. Those invoices are merged into one: the lowest invoice number
// is the merged invoice's number, the others stay on it (mergedInvoiceNumbers)
// and each becomes a line carrying its contract, split, price and quantity
// (line.sourceInvoiceNumber = the number it was billed under). Syncs map every
// one of those numbers to the merged invoice and update that line's quantity.

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const uniqList = (vals: Array<string | undefined | null>): string[] => {
  const seen = new Set<string>(); const out: string[] = [];
  for (const v of vals) {
    for (const part of String(v || '').split(',')) {
      const t = part.trim();
      if (t && !seen.has(t.toUpperCase())) { seen.add(t.toUpperCase()); out.push(t); }
    }
  }
  return out;
};
const dropUndefined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const byInvoiceNumber = (a: Invoice, b: Invoice) =>
  (a.invoiceNumber || '~').localeCompare(b.invoiceNumber || '~', undefined, { numeric: true }) || a.id.localeCompare(b.id);
const invoiceAmountOf = (inv: Invoice): number => {
  if ((Number(inv.amount) || 0) > 0) return Number(inv.amount);
  const lines = inv.lineItems || [];
  const fromLines = lines.reduce((s, li) => s + (Number(li.lineAmount) || 0), 0);
  if (fromLines > 0) return fromLines;
  return (Number(inv.pricePerMt) || 0) * (Number(inv.qty) || 0);
};

/** Key for invoices that are one load: same BOL, same PO (numeric value) and
 *  same customer. '' when there's no BOL or PO to go on. */
export const sameLoadKey = (inv: Invoice): string => {
  const b = bolKeyOf(inv.bolNumber); const p = poKey(inv.po);
  return b && p ? `${b}|${p}|${custKey(inv.customer)}` : '';
};

/** The one invoice several same-load invoices become: the lowest invoice
 *  number's record (id kept), one line per invoice, totals summed. An input
 *  that is itself merged contributes its lines and numbers as they are. */
export function buildMergedInvoice(members: Invoice[]): Invoice {
  const sorted = [...members].sort(byInvoiceNumber);
  const primary = sorted[0];
  const lines: OrderLineItem[] = [];
  for (const m of sorted) {
    const own = m.lineItems || [];
    if ((m.mergedInvoiceNumbers || []).length) { lines.push(...own); continue; }
    if (own.length > 1) {
      // A multi-product invoice: keep its lines, tagged with its number.
      lines.push(...own.map(li => dropUndefined({
        ...li,
        contractNumber: li.contractNumber || m.contractNumber || '',
        splitNo: li.splitNo || m.splitNo || undefined,
        sourceInvoiceNumber: m.invoiceNumber || undefined,
      })));
      continue;
    }
    const first = own[0];
    const mt = Number(m.qty) || 0;
    const amount = invoiceAmountOf(m);
    const ppm = (Number(m.pricePerMt) || 0) > 0 ? Number(m.pricePerMt) : (mt > 0 ? amount / mt : 0);
    const w = first && first.netWeightPerUnit > 0 ? first.netWeightPerUnit : 1;
    lines.push(dropUndefined({
      id: `LI-MERGE-${m.id}`,
      productName: first?.productName || m.product || '',
      productDisplayName: first?.productDisplayName || undefined,
      productKey: first?.productKey || undefined,
      qty: w === 1 ? mt : r3(mt / w),
      contractNumber: m.contractNumber || first?.contractNumber || '',
      netWeightPerUnit: w,
      totalWeight: mt,
      unitAmount: r2(ppm * w),
      mtAmount: ppm,
      lineAmount: r2(amount),
      splitNo: m.splitNo || undefined,
      sourceInvoiceNumber: m.invoiceNumber || undefined,
    }));
  }
  const primaryNo = (primary.invoiceNumber || '').trim().toUpperCase();
  const otherNumbers = uniqList([
    ...(primary.mergedInvoiceNumbers || []),
    ...sorted.slice(1).flatMap(m => [m.invoiceNumber, ...(m.mergedInvoiceNumbers || [])]),
  ]).filter(n => n.toUpperCase() !== primaryNo);
  const statuses = uniqList(sorted.map(m => m.status));
  const firstOf = <K extends keyof Invoice>(k: K): Invoice[K] | undefined =>
    sorted.map(m => m[k]).find(v => v !== undefined && v !== null && String(v).trim() !== '');
  const joined = (k: 'lotCode' | 'trailerNo' | 'papsNo' | 'customsEntryNo' | 'reversals') => uniqList(sorted.map(m => m[k])).join(', ') || undefined;
  return dropUndefined({
    ...primary,
    mergedInvoiceNumbers: otherNumbers,
    product: uniqList(lines.map(li => li.productDisplayName || li.productName)).join(', ') || primary.product,
    contractNumber: uniqList(lines.map(li => li.contractNumber)).join(', ') || primary.contractNumber,
    splitNo: uniqList(lines.map(li => li.splitNo)).join(', ') || primary.splitNo,
    qty: r3(lines.reduce((s, li) => s + (Number(li.totalWeight) || 0), 0)),
    amount: r2(lines.reduce((s, li) => s + (Number(li.lineAmount) || 0), 0)),
    // No single price for several contracts — the table derives Σ amount ÷ Σ MT.
    pricePerMt: undefined,
    lineItems: lines,
    status: statuses.length === 1 ? statuses[0] : (statuses.includes('Open') ? 'Open' : primary.status),
    carrier: firstOf('carrier') || '',
    location: firstOf('location'),
    shipmentDate: firstOf('shipmentDate'),
    deliveryDate: firstOf('deliveryDate'),
    shippingTerms: firstOf('shippingTerms'),
    currency: firstOf('currency'),
    lotCode: joined('lotCode'),
    trailerNo: joined('trailerNo'),
    papsNo: joined('papsNo'),
    customsEntryNo: joined('customsEntryNo'),
    reversals: joined('reversals'),
  });
}

// ── Planning the fix ─────────────────────────────────────────────────────────

export interface MergeUnit {
  /** sameLoadKey of its invoices. */
  key: string;
  /** The invoices folded together, lowest invoice number first. */
  members: Invoice[];
  /** The merged record as it would be saved. */
  merged: Invoice;
  /** Unticked by the user: its invoices are treated as separate loads. */
  skipped: boolean;
}

export interface DuplicateBolRow {
  /** The invoice — for a merge, the merged record. */
  invoice: Invoice;
  /** null for the invoice that keeps the BOL. */
  newBol: string | null;
  merge?: MergeUnit;
}

export interface DuplicateBolGroup {
  /** The shared BOL, as the invoices carry it. */
  bol: string;
  keeperId: string;
  /** Why the keeper was picked (or "your pick"). */
  keeperReason: string;
  /** Keeper first, then the invoices being renamed in suffix order. */
  rows: DuplicateBolRow[];
  /** Same-load sets on this BOL (ticked or not). */
  merges: MergeUnit[];
}

/** A record (order / scheduled shipment) that carries a BOL — used to tell which
 *  invoice the BOL really belongs to. */
export interface BolHolder { bol?: string; po?: string; customer?: string }

const custKey = (s?: string) => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const sameCustomer = (a?: string, b?: string) => {
  const x = custKey(a); const y = custKey(b);
  return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x));
};
const isoOf = (d?: string) => {
  const s = (d || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const t = Date.parse(s);
  return Number.isNaN(t) ? '9999-99-99' : new Date(t).toISOString().slice(0, 10);
};

/**
 * Plan the fix for every set of invoices sharing a BOL.
 *
 * 1. Invoices on the BOL with the same PO and customer are one load billed on
 *    several contracts → merged into one invoice (unless `mergeSkip` has the
 *    set's key — then they count as separate loads).
 * 2. If more than one invoice (a merged one counts once) is still on the BOL,
 *    one keeps it and the others get "<BOL>-2", "-3", … Which one keeps it:
 *      a. the one whose PO matches an order / scheduled shipment on that BOL;
 *      b. else the one whose customer matches it;
 *      c. else the earliest invoice date (the BOL was first used for that load);
 *      d. ties → the lower invoice number.
 *    `keeperOverride` (shared BOL key → invoice id) replaces that choice.
 *    Suffixes go in date order, skipping any BOL already on an invoice, order
 *    or shipment (`otherBols`).
 */
export function planDuplicateBolFix(
  invoices: Invoice[],
  holders: BolHolder[],
  otherBols: string[] = [],
  keeperOverride: Record<string, string> = {},
  mergeSkip: Set<string> = new Set(),
): DuplicateBolGroup[] {
  const byBol = new Map<string, Invoice[]>();
  for (const inv of invoices) {
    const k = bolKeyOf(inv.bolNumber);
    if (!k) continue;
    const arr = byBol.get(k);
    if (arr) arr.push(inv); else byBol.set(k, [inv]);
  }
  const holdersByBol = new Map<string, BolHolder[]>();
  for (const h of holders) {
    const k = bolKeyOf(h.bol);
    if (!k) continue;
    const arr = holdersByBol.get(k);
    if (arr) arr.push(h); else holdersByBol.set(k, [h]);
  }
  const taken = new Set<string>([
    ...invoices.map(i => bolKeyOf(i.bolNumber)),
    ...otherBols.map(bolKeyOf),
  ].filter(Boolean));

  const groups: DuplicateBolGroup[] = [];
  for (const [key, arr] of byBol) {
    if (arr.length < 2) continue;

    // 1. Same-load sets → merges.
    const byLoad = new Map<string, Invoice[]>();
    for (const inv of arr) {
      const lk = sameLoadKey(inv);
      if (!lk) continue;
      const l = byLoad.get(lk);
      if (l) l.push(inv); else byLoad.set(lk, [inv]);
    }
    const merges: MergeUnit[] = [...byLoad.entries()]
      .filter(([, members]) => members.length > 1)
      .map(([lk, members]) => {
        const sortedMembers = [...members].sort(byInvoiceNumber);
        return { key: lk, members: sortedMembers, merged: buildMergedInvoice(sortedMembers), skipped: mergeSkip.has(lk) };
      });
    const mergedAway = new Set<string>();
    const unitMerge = new Map<string, MergeUnit>();
    for (const m of merges) {
      if (m.skipped) continue;
      for (const x of m.members) mergedAway.add(x.id);
      unitMerge.set(m.merged.id, m);
    }
    const units: Invoice[] = [
      ...merges.filter(m => !m.skipped).map(m => m.merged),
      ...arr.filter(i => !mergedAway.has(i.id)),
    ];

    // 2. One BOL per remaining invoice.
    const hs = holdersByBol.get(key) || [];
    const poMatch = (inv: Invoice) => {
      const p = poKey(inv.po);
      return !!p && hs.some(h => poKey(h.po) === p);
    };
    const custMatch = (inv: Invoice) => hs.some(h => sameCustomer(h.customer, inv.customer));
    const byDate = (a: Invoice, b: Invoice) =>
      isoOf(a.date).localeCompare(isoOf(b.date)) || byInvoiceNumber(a, b);
    const ranked = [...units].sort((a, b) =>
      (Number(poMatch(b)) - Number(poMatch(a)))
      || (Number(custMatch(b)) - Number(custMatch(a)))
      || byDate(a, b));
    const override = keeperOverride[key];
    const keeper = (override && units.find(i => i.id === override)) || ranked[0];
    const keeperReason = units.length === 1 ? 'one load — merged'
      : keeper.id === override && override !== ranked[0].id ? 'your pick'
      : poMatch(keeper) ? 'its PO matches the order / shipment on this BOL'
      : custMatch(keeper) ? 'same customer as the order / shipment on this BOL'
      : 'billed first';
    const others = units.filter(i => i.id !== keeper.id).sort(byDate);
    const base = (keeper.bolNumber || '').trim();
    groups.push({
      bol: base,
      keeperId: keeper.id,
      keeperReason,
      merges,
      rows: [
        { invoice: keeper, newBol: null, merge: unitMerge.get(keeper.id) },
        ...others.map(invoice => ({ invoice, newBol: nextUniqueBol(base, taken), merge: unitMerge.get(invoice.id) })),
      ],
    });
  }
  // Newest set first, like the invoice table's Duplicates view.
  const newest = (g: DuplicateBolGroup) => g.rows.reduce((m, r) => { const d = isoOf(r.invoice.date); return d !== '9999-99-99' && d > m ? d : m; }, '');
  return groups.sort((a, b) => newest(b).localeCompare(newest(a)) || a.bol.localeCompare(b.bol));
}

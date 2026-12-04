import type { Invoice } from '../types';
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

/** First "<base>-N" (N ≥ 2) not in `taken` (upper-cased keys). Reserves it in `taken`. */
export function nextUniqueBol(base: string, taken: Set<string>): string {
  const b = (base || '').trim();
  for (let n = 2; ; n++) {
    const candidate = `${b}-${n}`;
    const key = candidate.toUpperCase();
    if (!taken.has(key)) { taken.add(key); return candidate; }
  }
}

export interface DuplicateBolRow {
  invoice: Invoice;
  /** null for the invoice that keeps the BOL. */
  newBol: string | null;
}

export interface DuplicateBolGroup {
  /** The shared BOL, as the invoices carry it. */
  bol: string;
  keeperId: string;
  /** Why the keeper was picked (or "your pick"). */
  keeperReason: string;
  /** Keeper first, then the invoices being renamed in suffix order. */
  rows: DuplicateBolRow[];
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
 * Plan unique BOLs for every set of invoices sharing a BOL.
 *
 * Which invoice keeps the BOL, in order:
 *  1. the one whose PO matches an order / scheduled shipment on that BOL;
 *  2. else the one whose customer matches it;
 *  3. else the earliest invoice date (the BOL was first used for that load);
 *  4. ties → the lower invoice number.
 * `keeperOverride` (shared BOL key → invoice id) replaces that choice.
 *
 * Every other invoice gets "<BOL>-2", "-3", … in date order, skipping any BOL
 * already on an invoice, order or shipment (`otherBols`).
 */
export function planDuplicateBolFix(
  invoices: Invoice[],
  holders: BolHolder[],
  otherBols: string[] = [],
  keeperOverride: Record<string, string> = {},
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
    const hs = holdersByBol.get(key) || [];
    const poMatch = (inv: Invoice) => {
      const p = poKey(inv.po);
      return !!p && hs.some(h => poKey(h.po) === p);
    };
    const custMatch = (inv: Invoice) => hs.some(h => sameCustomer(h.customer, inv.customer));
    const byDate = (a: Invoice, b: Invoice) =>
      isoOf(a.date).localeCompare(isoOf(b.date))
      || (a.invoiceNumber || '').localeCompare(b.invoiceNumber || '', undefined, { numeric: true })
      || a.id.localeCompare(b.id);
    const ranked = [...arr].sort((a, b) =>
      (Number(poMatch(b)) - Number(poMatch(a)))
      || (Number(custMatch(b)) - Number(custMatch(a)))
      || byDate(a, b));
    const override = keeperOverride[key];
    const keeper = (override && arr.find(i => i.id === override)) || ranked[0];
    const keeperReason = keeper.id === override && override !== ranked[0].id ? 'your pick'
      : poMatch(keeper) ? 'its PO matches the order / shipment on this BOL'
      : custMatch(keeper) ? 'same customer as the order / shipment on this BOL'
      : 'billed first';
    const others = arr.filter(i => i.id !== keeper.id).sort(byDate);
    const base = (keeper.bolNumber || '').trim();
    groups.push({
      bol: base,
      keeperId: keeper.id,
      keeperReason,
      rows: [
        { invoice: keeper, newBol: null },
        ...others.map(invoice => ({ invoice, newBol: nextUniqueBol(base, taken) })),
      ],
    });
  }
  // Newest set first, like the invoice table's Duplicates view.
  const newest = (g: DuplicateBolGroup) => g.rows.reduce((m, r) => { const d = isoOf(r.invoice.date); return d !== '9999-99-99' && d > m ? d : m; }, '');
  return groups.sort((a, b) => newest(b).localeCompare(newest(a)) || a.bol.localeCompare(b.bol));
}

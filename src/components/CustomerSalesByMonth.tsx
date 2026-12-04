import { Fragment, useMemo, useState } from 'react';
import { itasNamesOf } from '../utils/customerItas';
import { bolKeyOf, invoiceBolKeys } from '../utils/invoiceBol';
import type { Customer, Invoice, Order, OrderLineItem } from '../types';

// "Invoiced Sales by Product (MT)" — product × month matrix for one customer and
// one calendar year. Shared by the customer card's Sales tab and the Sales
// Reports customer view so both render exactly the same table.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmt = (v: number, d = 1) => v ? v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const norm = (s?: string) => (s || '').trim().toLowerCase();
/** Normalized names (name + ITAS name) of one customer or several. */
const namesOf = (c: Customer | Customer[]) =>
  new Set((Array.isArray(c) ? c : [c]).flatMap(x => [norm(x.name), ...itasNamesOf(x).map(norm)]).filter(Boolean));

export type MatrixRow = { name: string; values: number[]; /** Breakdown rows shown indented under this one (not added to the totals again). */ sub?: { name: string; values: number[] }[] };

/** Product × month matrix with row and column totals. Rows may carry `sub`
 *  rows (e.g. a ship-to's products), shown indented beneath them. */
export const MonthMatrix = ({ rows, months, empty, shade, label = 'Product' }: { rows: MatrixRow[]; months: string[]; empty: string; shade?: (i: number) => boolean; label?: string }) => {
  const colTotals = months.map((_, i) => rows.reduce((s, r) => s + r.values[i], 0));
  const grand = colTotals.reduce((a, b) => a + b, 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs border-collapse">
        <thead>
          <tr className="bg-gray-50">
            <th className="sticky left-0 z-10 bg-gray-50 text-left px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 min-w-[140px]">{label}</th>
            {months.map((m, i) => <th key={i} className={`text-center px-2 py-2 text-[10px] uppercase tracking-widest font-bold border border-gray-200 min-w-[64px] ${shade?.(i) ? 'bg-gray-100 text-gray-500' : 'opacity-60'}`}>{m}{shade && <div className="text-[8px] font-normal normal-case tracking-normal">{shade(i) ? 'actual' : 'forecast'}</div>}</th>)}
            <th className="text-center px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 min-w-[80px]">Total (MT)</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <Fragment key={r.name}>
              <tr className={`border-b border-gray-200 hover:bg-gray-50 ${r.sub?.length ? 'bg-gray-50/60' : ''}`}>
                <td className={`sticky left-0 z-10 px-3 py-1.5 border border-gray-200 ${r.sub?.length ? 'bg-gray-50 font-bold' : 'bg-white font-medium'}`}>{r.name}</td>
                {r.values.map((v, i) => <td key={i} className={`px-2 py-1.5 text-center border border-gray-200 font-mono ${r.sub?.length ? 'font-bold' : ''} ${shade?.(i) ? 'bg-gray-100 text-gray-600' : ''}`}>{fmt(v)}</td>)}
                <td className="px-3 py-1.5 text-center font-mono font-bold border border-gray-200">{fmt(r.values.reduce((a, b) => a + b, 0))}</td>
              </tr>
              {(r.sub || []).map(sr => (
                <tr key={`${r.name}::${sr.name}`} className="border-b border-gray-200 hover:bg-gray-50 text-gray-600">
                  <td className="sticky left-0 z-10 bg-white pl-7 pr-3 py-1 border border-gray-200">{sr.name}</td>
                  {sr.values.map((v, i) => <td key={i} className={`px-2 py-1 text-center border border-gray-200 font-mono ${shade?.(i) ? 'bg-gray-100' : ''}`}>{fmt(v)}</td>)}
                  <td className="px-3 py-1 text-center font-mono border border-gray-200">{fmt(sr.values.reduce((a, b) => a + b, 0))}</td>
                </tr>
              ))}
            </Fragment>
          ))}
          {rows.length === 0 && <tr><td colSpan={months.length + 2} className="px-4 py-8 text-center text-gray-400">{empty}</td></tr>}
          {rows.length > 0 && (
            <tr className="bg-gray-50 font-bold">
              <td className="sticky left-0 z-10 bg-gray-50 px-3 py-2 border border-gray-200 text-[10px] uppercase tracking-widest">Total</td>
              {colTotals.map((v, i) => <td key={i} className="px-2 py-2 text-center border border-gray-200 font-mono">{fmt(v)}</td>)}
              <td className="px-3 py-2 text-center border border-gray-200 font-mono">{fmt(grand)}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
};

/** Calendar years with invoiced sales for the customer, newest first (always
 *  includes the current year). */
export function customerSalesYears(customer: Customer | Customer[], invoices: Invoice[]): number[] {
  const names = namesOf(customer);
  const ys = new Set<number>();
  for (const i of invoices) {
    if (i.status === 'Cancelled' || !names.has(norm(i.customer))) continue;
    const y = parseInt((i.date || '').slice(0, 4)); if (y > 1990) ys.add(y);
  }
  ys.add(new Date().getFullYear());
  return Array.from(ys).sort((a, b) => b - a);
}

/** The invoice table's line resolver (App.tsx lineItemToShortform): a line's
 *  catalog link (productKey) first, so a line stored as "Bulk" / a display name
 *  shows the product it really is — never a text guess. */
export type InvoiceLineLabel = (li: { productKey?: string; productDisplayName?: string; productName: string }) => string;

/** Products an invoice was invoiced for, with MT — EXACTLY as the invoice table
 *  names them: each line through the table's line resolver, the invoice's own
 *  product only when it has no lines. Mixed loads split the MT by line weight. */
export function invoiceProductsMt(inv: Invoice, label: (name?: string) => string, lineLabel?: InvoiceLineLabel): { product: string; mt: number; line?: OrderLineItem }[] {
  const lines = (inv.lineItems || []).filter(li => li.productKey || (li as any).productDisplayName || li.productName);
  const nameOf = (li: any) => (lineLabel ? (lineLabel(li) || '').trim() : '') || label(li.productDisplayName || li.productName);
  const totalW = lines.reduce((s, li) => s + (Number((li as any).totalWeight) || 0), 0);
  if (lines.length > 1 && totalW > 0) {
    return lines.map(li => ({ product: nameOf(li), mt: (inv.qty || 0) * (Number((li as any).totalWeight) || 0) / totalW, line: li }));
  }
  if (lines.length) return [{ product: nameOf(lines[0]), mt: inv.qty || 0, line: lines[0] }];
  return [{ product: label(inv.product), mt: inv.qty || 0 }];
}

/** Product group of one invoice line (or of the invoice's own product when it
 *  has no lines) — supplied by the page, which has the catalog. */
export type ProductGroupOf = (line: OrderLineItem | undefined, inv: Invoice) => string;

export interface SalesRowOptions {
  /** Rows per product (default) or per product group. */
  groupBy?: 'product' | 'productGroup';
  productGroupOf?: ProductGroupOf;
  /** Ship-to of an invoice: rows become ship-to locations, each with its
   *  products (or product groups) beneath it. */
  shipToOf?: (inv: Invoice) => string;
}

export const NO_SHIP_TO = 'Ship-to not recorded';

/** The invoice's ship-to: its order's (matched by BOL) Ship-To location among
 *  the customer's locations; a customer with only one location → that one. */
export function makeShipToOf(customer: Customer | Customer[], orders: Order[]): (inv: Invoice) => string {
  const members = Array.isArray(customer) ? customer : [customer];
  const locs = members.flatMap(c => c.shipToLocations || []);
  const byBol = new Map<string, Order>();
  for (const o of orders) {
    if (o.status === 'Cancelled') continue;
    const k = bolKeyOf(o.bolNumber);
    if (k && !byBol.has(k)) byBol.set(k, o);
  }
  const labelOf = (l: { name?: string; locationCode?: string; city?: string; province?: string }) => {
    const place = [l.city, l.province].filter(Boolean).join(', ');
    return `${(l.name || l.locationCode || 'Ship-to').trim()}${place ? ` — ${place}` : ''}`;
  };
  return (inv: Invoice) => {
    const o = invoiceBolKeys(inv).map(k => byBol.get(k)).find(Boolean);
    const loc = o?.shipToLocationId ? locs.find(l => l.id === o.shipToLocationId) : undefined;
    if (loc) return labelOf(loc);
    if (locs.length === 1) return labelOf(locs[0]);
    return NO_SHIP_TO;
  };
}

/** Product × month rows (12 values, MT) for one customer and calendar year —
 *  the data behind the table. Exported so the PDF report prints the same numbers. */
export function customerSalesRows(customer: Customer | Customer[], invoices: Invoice[], label: (name?: string) => string, year: number, lineLabel?: InvoiceLineLabel, opts: SalesRowOptions = {}): MatrixRow[] {
  const names = namesOf(customer);
  const invoiceProductMt = (inv: Invoice) => invoiceProductsMt(inv, label, lineLabel);
  const byGroup = opts.groupBy === 'productGroup' && !!opts.productGroupOf;
  // key → (row name → 12 monthly MT); one level, or ship-to → product.
  const top = new Map<string, number[]>();
  const sub = new Map<string, Map<string, number[]>>();
  const add = (m: Map<string, number[]>, k: string, mo: number, mt: number) => {
    const v = m.get(k) || new Array(12).fill(0);
    v[mo] += mt; m.set(k, v);
  };
  for (const inv of invoices) {
    if (inv.status === 'Cancelled' || !names.has(norm(inv.customer))) continue;
    if (parseInt((inv.date || '').slice(0, 4)) !== year) continue;
    const mo = parseInt((inv.date || '').slice(5, 7)) - 1;
    if (mo < 0 || mo > 11) continue;
    const shipTo = opts.shipToOf ? (opts.shipToOf(inv) || NO_SHIP_TO) : '';
    for (const { product, mt, line } of invoiceProductMt(inv)) {
      const rowName = byGroup ? ((opts.productGroupOf!(line, inv) || '').trim() || '(no product group)') : product;
      if (opts.shipToOf) {
        add(top, shipTo, mo, mt);
        const m = sub.get(shipTo) || new Map<string, number[]>();
        add(m, rowName, mo, mt); sub.set(shipTo, m);
      } else {
        add(top, rowName, mo, mt);
      }
    }
  }
  const sortRows = <T extends { name: string }>(rows: T[]) => rows.sort((a, b) => {
    // "Ship-to not recorded" / "(no product group)" last.
    const la = a.name === NO_SHIP_TO || a.name.startsWith('('), lb = b.name === NO_SHIP_TO || b.name.startsWith('(');
    return la !== lb ? (la ? 1 : -1) : a.name.localeCompare(b.name);
  });
  return sortRows(Array.from(top.entries()).map(([name, values]) => ({
    name, values,
    ...(opts.shipToOf ? { sub: sortRows(Array.from((sub.get(name) || new Map<string, number[]>()).entries()).map(([n, v]) => ({ name: n, values: v }))) } : {}),
  })));
}

export default function CustomerSalesByMonth({ customer, invoices, label, lineLabel, year, years, onYearChange, groupBy = 'product', productGroupOf, orders }: {
  /** One customer, or every member of a customer group. */
  customer: Customer | Customer[];
  invoices: Invoice[];
  /** Product short-form resolver. */
  label: (name?: string) => string;
  /** The invoice table's line resolver — names lines exactly as that table does. */
  lineLabel?: InvoiceLineLabel;
  year: number;
  /** Year options; defaults to the years this customer has sales in. */
  years?: number[];
  onYearChange: (y: number) => void;
  /** Rows per product (default) or per product group (needs productGroupOf). */
  groupBy?: 'product' | 'productGroup';
  productGroupOf?: ProductGroupOf;
  /** Orders — when given, a "By Ship-To" toggle shows the sales per ship-to
   *  location (each invoice's ship-to comes from its order, matched by BOL). */
  orders?: Order[];
}) {
  const [byShipTo, setByShipTo] = useState(false);
  const byGroup = groupBy === 'productGroup' && !!productGroupOf;
  const yearOptions = useMemo(() => {
    const ys = new Set(years && years.length ? years : customerSalesYears(customer, invoices));
    ys.add(year);
    return Array.from(ys).sort((a, b) => b - a);
  }, [years, customer, invoices, year]);

  const shipToOf = useMemo(() => (byShipTo && orders ? makeShipToOf(customer, orders) : undefined), [byShipTo, orders, customer]);
  const rows = useMemo(
    () => customerSalesRows(customer, invoices, label, year, lineLabel, { groupBy, productGroupOf, shipToOf }),
    [customer, invoices, label, year, lineLabel, groupBy, productGroupOf, shipToOf],
  );
  const what = byGroup ? 'Product Group' : 'Product';

  return (
    <div className="bg-white border border-[#141414] p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-[11px] uppercase font-bold tracking-widest">Invoiced Sales by {shipToOf ? `Ship-To & ${what}` : what} (MT)</div>
        <div className="flex items-center gap-2">
          <label className="text-[10px] uppercase font-bold tracking-widest opacity-60">Year</label>
          <select value={year} onChange={e => onYearChange(parseInt(e.target.value))} className="px-3 py-1.5 border border-[#141414] bg-white text-xs focus:outline-none">
            {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
          </select>
          {orders && (
            <>
              <label className="text-[10px] uppercase font-bold tracking-widest opacity-60 ml-2" htmlFor="sales-by-ship-to">By Ship-To</label>
              <button
                id="sales-by-ship-to"
                type="button"
                role="switch"
                aria-checked={byShipTo}
                onClick={() => setByShipTo(v => !v)}
                title={byShipTo ? 'Show sales per product' : 'Show sales per ship-to location (from each invoice\'s order)'}
                className={`w-10 h-5 rounded-full relative transition-colors ${byShipTo ? 'bg-[#141414]' : 'bg-slate-300'}`}
              >
                <div className={`absolute top-1 w-3 h-3 bg-white rounded-full transition-all ${byShipTo ? 'left-6' : 'left-1'}`} />
              </button>
            </>
          )}
        </div>
      </div>
      <MonthMatrix rows={rows} months={MONTHS} label={shipToOf ? `Ship-To / ${what}` : what} empty={`No invoiced sales in ${year}.`} />
      {shipToOf && rows.some(r => r.name === NO_SHIP_TO) && (
        <div className="text-[10px] opacity-60">"{NO_SHIP_TO}": the invoice's order (matched by BOL) has no Ship-To location, or no order was found.</div>
      )}
    </div>
  );
}

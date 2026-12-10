import React, { useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { AccountReceivable, Invoice } from '../types';
import { fmtN } from '../utils/fmt';
import { invoiceRefKey, looksLikeInvoiceRef, receiptCiCode } from '../utils/receivablesSync';

// Customer card → AR tab: the payments the Accounts Receivable receipts made
// against THIS customer's invoices (receipts carry the bank / ERP short name,
// so they're tied to the customer through the invoice numbers they pay), by
// year — year to date for the current one — plus what's still open.

interface Props {
  /** The customer's invoices (the card's own list). */
  invoices: Invoice[];
  receivables: AccountReceivable[];
  /** The status the Invoices table shows (Sent / Outstanding worked out). */
  statusOf: (inv: Invoice) => string;
  currencyOf?: (inv: Invoice) => string;
  onOpenReceipt?: (arId: string) => void;
  /** The customer's credit limits, in their default currency. */
  creditLimit?: number;
  insuredCreditLimit?: number;
  /** The customer's default currency (the limits' currency); CAD when not set. */
  currency?: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const money = (n: number) => `$${fmtN(n, 2)}`;
const dayNum = (s?: string) => {
  const m = (s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN;
};

/** Summary-card amounts: whole dollars, one line per currency, the code small
 *  in front — so a figure always fits its card (exact cents are in the tables). */
const StatMoney = ({ m }: { m: Map<string, number> }) => {
  const rows = [...m.entries()].filter(([, v]) => Math.abs(v) >= 0.005);
  if (!rows.length) return <>—</>;
  return (
    <>
      {rows.map(([c, v]) => (
        <div key={c} className="whitespace-nowrap">
          {c && <span className="text-[10px] font-bold opacity-50 mr-1 align-middle">{c}</span>}
          ${Math.round(v).toLocaleString()}
        </div>
      ))}
    </>
  );
};

const Stat = ({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) => (
  <div className="border border-[#141414] bg-white p-3 min-w-0">
    <div className="text-[10px] uppercase tracking-widest font-bold opacity-50 truncate" title={label}>{label}</div>
    <div className="text-base font-bold font-mono mt-1 leading-snug break-words">{value}</div>
    {sub && <div className="text-[10px] opacity-50 mt-0.5">{sub}</div>}
  </div>
);

/** One credit-limit line: limit, balance, room left and a used bar. */
const CreditRow = ({ label, limit, balance, cur }: { label: string; limit?: number; balance: number; cur: string }) => {
  const has = typeof limit === 'number' && limit > 0;
  const pct = has ? (balance / (limit as number)) * 100 : 0;
  const over = has && balance > (limit as number);
  const bar = over ? 'bg-red-600' : pct >= 80 ? 'bg-amber-500' : 'bg-emerald-600';
  const amt = (n: number) => `${cur ? `${cur} ` : ''}$${Math.round(n).toLocaleString()}`;
  return (
    <div className="grid grid-cols-12 items-center gap-3 px-4 py-3">
      <div className="col-span-12 md:col-span-2 text-[10px] uppercase tracking-widest font-bold opacity-60">{label}</div>
      {has ? (
        <>
          <div className="col-span-4 md:col-span-2 min-w-0">
            <div className="text-[9px] uppercase font-bold opacity-40">Limit</div>
            <div className="font-mono text-sm font-bold whitespace-nowrap">{amt(limit as number)}</div>
          </div>
          <div className="col-span-4 md:col-span-2 min-w-0">
            <div className="text-[9px] uppercase font-bold opacity-40">Open balance</div>
            <div className="font-mono text-sm font-bold whitespace-nowrap">{amt(balance)}</div>
          </div>
          <div className="col-span-4 md:col-span-2 min-w-0">
            <div className="text-[9px] uppercase font-bold opacity-40">{over ? 'Over limit by' : 'Available'}</div>
            <div className={`font-mono text-sm font-bold whitespace-nowrap ${over ? 'text-red-700' : 'text-emerald-700'}`}>{amt(Math.abs((limit as number) - balance))}</div>
          </div>
          <div className="col-span-12 md:col-span-4">
            <div className="flex justify-between text-[10px] mb-1">
              <span className="opacity-50 uppercase font-bold">Used</span>
              <span className={`font-mono font-bold ${over ? 'text-red-700' : pct >= 80 ? 'text-amber-700' : ''}`}>{pct.toFixed(0)}%</span>
            </div>
            <div className="h-2 bg-[#141414]/10 overflow-hidden">
              <div className={`h-full ${bar}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
            </div>
          </div>
        </>
      ) : (
        <div className="col-span-12 md:col-span-10 text-xs opacity-50">No limit set — add it with Edit Customer. Open balance {amt(balance)}.</div>
      )}
    </div>
  );
};

export default function CustomerReceivablesTab({ invoices, receivables, statusOf, currencyOf, onOpenReceipt, creditLimit, insuredCreditLimit, currency }: Props) {
  const today = new Date().toISOString().slice(0, 10);
  // The limits' currency: the customer's default, CAD when none is set (as Edit
  // Customer labels it) — so no amount here is ever shown without a currency.
  const limitCur = (currency || '').trim().toUpperCase() || 'CAD';
  const invCur = (inv?: Invoice) => (inv && currencyOf?.(inv)) || limitCur;
  /** A receipt's currency: its own, else the invoice it paid. */
  const receiptCur = (p: { r: AccountReceivable; invs: Invoice[] }) => (p.r.currency || '').trim() || invCur(p.invs[0]);
  const thisYear = +today.slice(0, 4);

  // Invoice number (and merged numbers) → the customer's invoice.
  const invByKey = useMemo(() => {
    const m = new Map<string, Invoice>();
    for (const inv of invoices) {
      for (const k of [inv.invoiceNumber, ...(inv.mergedInvoiceNumbers || [])].map(invoiceRefKey).filter(Boolean)) if (!m.has(k)) m.set(k, inv);
    }
    return m;
  }, [invoices]);

  // Every receipt line that paid one of the customer's invoices.
  const payments = useMemo(() => {
    const out: Array<{ r: AccountReceivable; applied: number; invs: Invoice[] }> = [];
    for (const r of receivables) {
      let applied = 0;
      const invs: Invoice[] = [];
      for (const l of r.lines || []) {
        if (!looksLikeInvoiceRef(l.ref)) continue;
        const inv = invByKey.get(invoiceRefKey(l.ref));
        if (!inv) continue;
        applied += l.amountApplied || 0;
        if (!invs.includes(inv)) invs.push(inv);
      }
      if (invs.length) out.push({ r, applied: Math.round(applied * 100) / 100, invs });
    }
    return out.sort((a, b) => (b.r.date || '').localeCompare(a.r.date || ''));
  }, [receivables, invByKey]);

  const years = useMemo(() => {
    const ys = new Set<number>([thisYear]);
    for (const p of payments) { const y = +(p.r.date || '').slice(0, 4); if (y) ys.add(y); }
    return [...ys].sort((a, b) => b - a);
  }, [payments, thisYear]);
  const [year, setYear] = useState(thisYear);
  const isYtd = year === thisYear;

  const inYear = payments.filter(p => +(p.r.date || '').slice(0, 4) === year && (!isYtd || (p.r.date || '') <= today));
  const totalByCur = new Map<string, number>();
  const monthly = MONTHS.map(() => ({ byCur: new Map<string, number>(), receipts: 0, invoices: new Set<string>() }));
  const paidInvoices = new Set<string>();
  let daysSum = 0, daysN = 0;
  for (const p of inYear) {
    const cur = receiptCur(p);
    totalByCur.set(cur, (totalByCur.get(cur) || 0) + p.applied);
    const mo = +(p.r.date || '').slice(5, 7) - 1;
    if (mo >= 0 && mo < 12) {
      const row = monthly[mo];
      row.byCur.set(cur, (row.byCur.get(cur) || 0) + p.applied);
      row.receipts++;
      p.invs.forEach(i => row.invoices.add(i.id));
    }
    for (const inv of p.invs) {
      paidInvoices.add(inv.id);
      const d = dayNum(p.r.date) - dayNum(inv.date);
      if (Number.isFinite(d) && d >= 0) { daysSum += d; daysN++; }
    }
  }

  // Open now: invoices showing Sent / Outstanding (not year-bound), less any
  // part-payments the receipts already applied to them.
  const appliedByInv = new Map<string, number>();
  for (const r of receivables) {
    for (const l of r.lines || []) {
      if (!looksLikeInvoiceRef(l.ref)) continue;
      const inv = invByKey.get(invoiceRefKey(l.ref));
      if (inv) appliedByInv.set(inv.id, (appliedByInv.get(inv.id) || 0) + (l.amountApplied || 0));
    }
  }
  const openByCur = new Map<string, number>(), overdueByCur = new Map<string, number>();
  let openN = 0, overdueN = 0;
  for (const inv of invoices) {
    const st = statusOf(inv);
    if (st !== 'Sent' && st !== 'Outstanding') continue;
    const cur = invCur(inv);
    const due = Math.max(0, (inv.amount || 0) - (appliedByInv.get(inv.id) || 0));
    openN++;
    openByCur.set(cur, (openByCur.get(cur) || 0) + due);
    if (st === 'Outstanding') { overdueN++; overdueByCur.set(cur, (overdueByCur.get(cur) || 0) + due); }
  }
  // Credit: only the open balance in the limits' currency is compared; other
  // currencies are listed, never added in.
  const creditBalance = openByCur.get(limitCur) || 0;
  const otherCurOpen = [...openByCur.entries()].filter(([c, v]) => c !== limitCur && Math.abs(v) >= 0.005);

  const lastMonth = isYtd ? +today.slice(5, 7) : 12;
  // Currencies paid in this year (the customer's default first) — a column each.
  const yearCurrencies = [...totalByCur.keys()].sort((a, b) =>
    (a === limitCur ? -1 : b === limitCur ? 1 : a.localeCompare(b)));
  const selectCls = 'px-3 py-1.5 border border-[#141414] bg-white text-xs focus:outline-none';

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3 flex-wrap">
        <h4 className="text-xs font-bold uppercase tracking-widest">{isYtd ? `Payments year to date · ${year}` : `Payments · ${year}`}</h4>
        <select value={year} onChange={(e) => setYear(+e.target.value)} className={selectCls}>
          {years.map(y => <option key={y} value={y}>{y === thisYear ? `${y} (YTD)` : y}</option>)}
        </select>
        <span className="text-[10px] opacity-50">From the Accounts Receivable receipts that paid this customer's invoices.</span>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Stat label={isYtd ? 'Paid YTD' : 'Paid'} value={<StatMoney m={totalByCur} />} />
        <Stat label="Receipts" value={String(inYear.length)} />
        <Stat label="Invoices Paid" value={String(paidInvoices.size)} />
        <Stat label="Avg Days to Pay" value={daysN ? String(Math.round(daysSum / daysN)) : '—'} sub="receipt date − invoice date" />
        <Stat label="Open" value={<StatMoney m={openByCur} />} sub={`Sent + Outstanding · ${openN} invoice${openN === 1 ? '' : 's'}`} />
        <Stat label="Overdue" value={<StatMoney m={overdueByCur} />} sub={`Outstanding · ${overdueN} invoice${overdueN === 1 ? '' : 's'}`} />
      </div>

      {/* Credit limits vs the open balance */}
      <div className="bg-white border border-[#141414]">
        <div className="bg-[#141414] text-[#E4E3E0] px-3 py-2 text-[10px] uppercase font-bold tracking-widest flex justify-between gap-3 flex-wrap">
          <span>Credit Limit vs Open Balance</span>
          <span className="opacity-60 normal-case tracking-normal font-normal">Open = Sent + Outstanding invoices, less part-payments</span>
        </div>
        <div className="divide-y divide-[#141414]/10">
          <CreditRow label="Internal" limit={creditLimit} balance={creditBalance} cur={limitCur} />
          <CreditRow label="Insured" limit={insuredCreditLimit} balance={creditBalance} cur={limitCur} />
        </div>
        {otherCurOpen.length > 0 && (
          <div className="px-4 py-2 border-t border-[#141414]/10 text-[10px] opacity-60">
            Not compared (other currency): {otherCurOpen.map(([c, v]) => `${c} $${Math.round(v).toLocaleString()}`).join(' · ')}
          </div>
        )}
      </div>

      {payments.length === 0 ? (
        <div className="bg-white border border-[#141414] p-6 text-center text-xs opacity-60">
          No receipts on the Accounts Receivable page pay this customer's invoices yet. Run Sync Receivables there to import them.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-5 gap-5">
          {/* By month — one Paid column per currency, so each figure sits on one line */}
          <div className="xl:col-span-3 bg-white border border-[#141414] overflow-x-auto">
            <div className="bg-[#141414] text-[#E4E3E0] px-3 py-2 text-[10px] uppercase font-bold tracking-widest">By Month</div>
            <table className="std-table w-full text-xs border-collapse">
              <thead>
                <tr className="text-[10px] uppercase opacity-60 border-b border-[#141414]/20">
                  <th className="p-2 text-left">Month</th>
                  {yearCurrencies.map(c => <th key={c} className="p-2 text-right whitespace-nowrap">Paid{c ? ` (${c})` : ''}</th>)}
                  <th className="p-2 text-right">Receipts</th><th className="p-2 text-right">Invoices</th>
                </tr>
              </thead>
              <tbody>
                {monthly.slice(0, lastMonth).map((m, i) => (
                  <tr key={i} className={`border-b border-[#141414]/10 ${m.receipts ? '' : 'opacity-40'}`}>
                    <td className="p-2">{MONTHS[i]}</td>
                    {yearCurrencies.map(c => {
                      const v = m.byCur.get(c) || 0;
                      return <td key={c} className="p-2 text-right font-mono whitespace-nowrap">{Math.abs(v) >= 0.005 ? money(v) : '—'}</td>;
                    })}
                    <td className="p-2 text-right font-mono">{m.receipts || '—'}</td>
                    <td className="p-2 text-right font-mono">{m.invoices.size || '—'}</td>
                  </tr>
                ))}
                <tr className="font-bold">
                  <td className="p-2">{isYtd ? 'YTD' : 'Total'}</td>
                  {yearCurrencies.map(c => <td key={c} className="p-2 text-right font-mono whitespace-nowrap">{money(totalByCur.get(c) || 0)}</td>)}
                  <td className="p-2 text-right font-mono">{inYear.length}</td>
                  <td className="p-2 text-right font-mono">{paidInvoices.size}</td>
                </tr>
              </tbody>
            </table>
          </div>

          {/* Receipts */}
          <div className="xl:col-span-2 bg-white border border-[#141414] overflow-x-auto">
            <div className="bg-[#141414] text-[#E4E3E0] px-3 py-2 text-[10px] uppercase font-bold tracking-widest">Receipts ({inYear.length})</div>
            {inYear.length === 0 ? (
              <div className="p-4 text-xs opacity-60">No receipts in {year}.</div>
            ) : (
              <table className="std-table w-full text-xs border-collapse">
                <thead>
                  <tr className="text-[10px] uppercase opacity-60 border-b border-[#141414]/20">
                    <th className="p-2 text-left">Date</th><th className="p-2 text-left">Receipt</th><th className="p-2 text-right">Paid</th>
                  </tr>
                </thead>
                <tbody>
                  {inYear.map(p => (
                    <tr key={p.r.id} className="border-b border-[#141414]/10 align-top">
                      <td className="p-2 whitespace-nowrap">{p.r.date}</td>
                      <td className="p-2 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onOpenReceipt?.(p.r.id)}
                          className="group inline-flex items-center gap-1 font-mono font-bold text-blue-800 hover:underline"
                          title={`Open on the Accounts Receivable page · ${p.r.customer}`}
                        >
                          {receiptCiCode(p.r.ci) || p.r.ci || 'Receipt'}
                          <ExternalLink size={10} className="opacity-40 group-hover:opacity-100" />
                        </button>
                      </td>
                      <td className="p-2 text-right font-mono whitespace-nowrap">{receiptCur(p)} {money(p.applied)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

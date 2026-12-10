import React, { useMemo, useState } from 'react';
import CustomerContractsTable, { isContractActive } from './CustomerContractsTable';
import CustomerSalesByMonth, { MonthMatrix, invoiceProductsMt, type InvoiceLineLabel } from './CustomerSalesByMonth';
import { X, Pencil, Building2, FileText, BarChart3, TrendingUp, Receipt, ExternalLink, Trash2, FileSignature, Handshake, Plus, DollarSign } from 'lucide-react';
import { Customer, Contract, Invoice, Order, CustomerForecast, FiscalYear, Person, CustomerGroup, SavedQuote, Agreement, AccountReceivable } from '../types';
import CustomerReceivablesTab from './CustomerReceivablesTab';
import { agreementCap, agreementContractedVolume, agreementIsForCustomer, contractsUnderAgreement, mergedAwayContractNumbers } from '../utils/agreements';
import { fmtN } from '../utils/fmt';
import SavedQuoteBreakdown from './SavedQuoteBreakdown';
import { itasNamesOf, itasNamesLabel } from '../utils/customerItas';

type Tab = 'details' | 'contracts' | 'agreements' | 'sales' | 'ar' | 'forecast' | 'quotes';

interface Props {
  customer: Customer;
  contracts: Contract[];
  invoices: Invoice[];
  orders: Order[];
  customerForecasts: CustomerForecast[];
  fiscalYears: FiscalYear[];
  people: Person[];
  customerGroups: CustomerGroup[];
  /** Every customer — finds an older agreement's customer group. */
  customers?: Customer[];
  /** Contracts as agreements count them (withAutoAgreements) — the Agreements tab. */
  agreementContracts?: Contract[];
  contractStats: Map<string, { taken: number; onOrder: number; outstanding: number }>;
  toShortform: (name: string | undefined) => string;
  /** The invoice table's line resolver — sales name products exactly as that table does. */
  lineItemToShortform?: InvoiceLineLabel;
  onEdit: () => void;
  onOpenContract: (c: Contract) => void;
  /** Every agreement (the card shows this customer's). */
  agreements?: Agreement[];
  /** Open an agreement on the Agreements page (its edit menu). */
  onOpenAgreement?: (a: Agreement) => void;
  /** Start a new agreement for this customer. */
  onNewAgreement?: () => void;
  onDeleteQuote: (quoteId: string) => void;
  /** Open the Customer Quote page pre-filled from this quote. */
  onBookContract?: (quote: SavedQuote) => void;
  /** Accounts Receivable receipts — the AR tab's payments. */
  receivables?: AccountReceivable[];
  /** The status the Invoices table shows (Sent / Outstanding worked out). */
  invoiceStatusOf?: (inv: Invoice) => string;
  invoiceCurrencyOf?: (inv: Invoice) => string;
  /** Open a receipt on the Accounts Receivable page. */
  onOpenReceipt?: (arId: string) => void;
  onClose: () => void;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmt = (v: number, d = 1) => v ? v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const norm = (s?: string) => (s || '').trim().toLowerCase();
const fmtDate = (s?: string) => {
  if (!s) return '—';
  const d = new Date(s.length === 10 ? `${s}T12:00:00` : s);
  return isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

const Field = ({ label, value }: { label: string; value?: React.ReactNode }) => (
  <div>
    <div className="text-[10px] uppercase tracking-widest font-bold opacity-50 mb-0.5">{label}</div>
    <div className="text-sm">{value || <span className="opacity-40">—</span>}</div>
  </div>
);

const Stat = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
  <div className="border border-[#141414] bg-white p-3">
    <div className="text-[10px] uppercase tracking-widest font-bold opacity-50">{label}</div>
    <div className="text-xl font-bold font-mono mt-1">{value}</div>
    {sub && <div className="text-[10px] opacity-50 mt-0.5">{sub}</div>}
  </div>
);

export default function CustomerSummaryModal({ customer, contracts, invoices, orders, customerForecasts, fiscalYears, people, customerGroups, customers = [], agreementContracts, contractStats, toShortform, lineItemToShortform, onEdit, onOpenContract, agreements = [], onOpenAgreement, onNewAgreement, onDeleteQuote, onBookContract, receivables = [], invoiceStatusOf, invoiceCurrencyOf, onOpenReceipt, onClose }: Props) {
  const [tab, setTab] = useState<Tab>('details');
  const [openQuoteId, setOpenQuoteId] = useState<string | null>(null);
  const names = useMemo(() => new Set([norm(customer.name), ...itasNamesOf(customer).map(norm)].filter(Boolean)), [customer]);
  const label = (n?: string) => (toShortform(n) || n || '(unknown)').trim();

  // ── Invoices for this customer (non-cancelled) ──
  const custInvoices = useMemo(() => invoices.filter(i => i.status !== 'Cancelled' && names.has(norm(i.customer))), [invoices, names]);

  // Products as the invoice table names them (lines by catalog link); mixed
  // loads split the MT by line weight.
  const invoiceProductMt = (inv: Invoice): { product: string; mt: number }[] => invoiceProductsMt(inv, label, lineItemToShortform);

  // ── Sales tab ──
  const [salesYear, setSalesYear] = useState<number>(new Date().getFullYear());

  // ── Contracts tab ──
  const custContracts = useMemo(() => contracts
    .filter(c => c.customerNumber === customer.id || (customer.customerNumber && c.customerNumber === customer.customerNumber) || names.has(norm(c.customerName)) || (c.allowedCustomerIds || []).includes(customer.id))
    .sort((a, b) => (b.startDate || '').localeCompare(a.startDate || '')), [contracts, customer, names]);
  // Only Active contracts are listed (the Active flag alone); inactive ones are hidden.
  const activeContracts = useMemo(() => custContracts.filter(c => isContractActive(c)), [custContracts]);
  const today = new Date().toISOString().slice(0, 10);
  const statOf = (c: Contract) => {
    const s = contractStats.get(c.id);
    const taken = s?.taken ?? c.volumeTaken ?? 0;
    const onOrder = s?.onOrder ?? 0;
    return { taken, onOrder, outstanding: s?.outstanding ?? Math.max(0, (c.contractVolume || 0) - taken - onOrder) };
  };
  const contractSummary = useMemo(() => {
    const active = activeContracts;
    const sum = (f: (c: Contract) => number) => active.reduce((s, c) => s + f(c), 0);
    const yr = new Date().getFullYear();
    const ytd = custInvoices.filter(i => (i.date || '').startsWith(String(yr))).reduce((s, i) => s + (i.qty || 0), 0);
    const lastYr = custInvoices.filter(i => (i.date || '').startsWith(String(yr - 1))).reduce((s, i) => s + (i.qty || 0), 0);
    const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 1);
    const ttm = custInvoices.filter(i => i.date && new Date(i.date) >= cutoff).reduce((s, i) => s + (i.qty || 0), 0);
    const openOrders = orders.filter(o => names.has(norm(o.customer)) && o.status !== 'Cancelled' && o.status !== 'Completed');
    return {
      activeCount: active.length, volume: sum(c => c.contractVolume || 0), taken: sum(c => statOf(c).taken),
      onOrder: sum(c => statOf(c).onOrder), outstanding: sum(c => statOf(c).outstanding), ytd, lastYr, ttm, yr,
      openOrderMt: openOrders.reduce((s, o) => s + (o.lineItems || []).reduce((a, li) => a + (Number(li.totalWeight) || 0), 0), 0), openOrderCount: openOrders.length,
    };
  }, [activeContracts, custInvoices, orders, names, contractStats]);

  // ── Forecast tab ──
  const custForecasts = useMemo(() => customerForecasts.filter(f => f.type !== 'Budget' && (f.customerId === customer.id || names.has(norm(f.customerName)))), [customerForecasts, customer, names]);
  const forecastYears = useMemo(() => fiscalYears
    .filter(fy => (fy.endDate || '') >= today || custForecasts.some(f => f.fiscalYearId === fy.id && fy.endDate >= today))
    .sort((a, b) => (a.startDate || '').localeCompare(b.startDate || '')), [fiscalYears, custForecasts, today]);
  const [fyId, setFyId] = useState<string>('');
  const fy = forecastYears.find(f => f.id === fyId) || forecastYears[0];
  const fyMonths = useMemo(() => {
    if (!fy) return MONTHS;
    if (fy.periods?.length === 12) return fy.periods.map(p => { const d = new Date(`${p.startDate}T12:00:00`); return isNaN(d.getTime()) ? p.name : `${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`; });
    const start = new Date(`${fy.startDate}T12:00:00`);
    return MONTHS.map((_, i) => MONTHS[(start.getMonth() + i) % 12]);
  }, [fy]);
  const forecastRows = useMemo(() => {
    if (!fy) return [];
    const m = new Map<string, number[]>();
    // Past fiscal months show ACTUAL invoiced sales; current/future months show forecast.
    const periodBounds = (fy.periods || []).slice(0, 12).map(p => ({ start: p.startDate, end: p.endDate }));
    const isPast = (i: number) => !!periodBounds[i] && periodBounds[i].end < today;
    const periodOf = (d: string) => periodBounds.findIndex(b => d >= b.start && d <= b.end);
    for (const inv of custInvoices) {
      const d = (inv.date || '').slice(0, 10);
      const idx = periodOf(d);
      if (idx < 0 || !isPast(idx)) continue;
      const loc = inv.location || customer.defaultLocation || '';
      for (const { product, mt } of invoiceProductMt(inv)) {
        const name = `${product}${loc ? ` · ${loc}` : ''}`;
        const v = m.get(name) || new Array(12).fill(0);
        v[idx] += mt; m.set(name, v);
      }
    }
    for (const f of custForecasts.filter(x => x.fiscalYearId === fy.id)) {
      const weekly = f.viewMode === 'Weekly';
      for (const line of f.lines || []) {
        const name = `${label(line.productName)}${line.location ? ` · ${line.location}` : ''}`;
        const v = m.get(name) || new Array(12).fill(0);
        for (const e of line.entries || []) {
          const idx = weekly ? Math.min(11, Math.floor(e.periodIndex * 12 / 52)) : e.periodIndex;
          if (idx >= 0 && idx < 12 && !isPast(idx)) v[idx] += e.value || 0;
        }
        m.set(name, v);
      }
    }
    return Array.from(m.entries()).filter(([, v]) => v.some(x => x)).map(([name, values]) => ({ name, values })).sort((a, b) => a.name.localeCompare(b.name));
  }, [custForecasts, custInvoices, fy, today, customer]);

  // ── Agreements tab ── this customer's agreements and the contracts under each.
  const custAgreements = useMemo(() => {
    const agrContracts = agreementContracts || contracts;
    const mergedAway = mergedAwayContractNumbers(agrContracts);
    return agreements
      .filter(a => agreementIsForCustomer(a, customer, undefined, customers))
      .sort((a, b) => (a.active === false ? 1 : 0) - (b.active === false ? 1 : 0) || (b.startDate || '').localeCompare(a.startDate || ''))
      .map(a => {
        const contracted = agreementContractedVolume(a.id, agrContracts, mergedAway);
        const cap = agreementCap(a);
        return { a, contracted, remaining: (a.originalVolume || 0) - contracted, left: cap > 0 ? cap - contracted : null, booked: contractsUnderAgreement(a.id, agrContracts) };
      });
  }, [agreements, contracts, agreementContracts, customer, customers]);
  const agreementSummary = useMemo(() => {
    const active = custAgreements.filter(x => x.a.active !== false);
    const sum = (f: (x: typeof active[number]) => number) => active.reduce((s, x) => s + f(x), 0);
    return { activeCount: active.length, original: sum(x => x.a.originalVolume || 0), contracted: sum(x => x.contracted), remaining: sum(x => x.remaining) };
  }, [custAgreements]);

  const salesperson = people.find(p => p.id === customer.salespersonId);
  const group = customerGroups.find(g => g.id === customer.customerGroupId);
  const corpAddress = [customer.address, [customer.city, customer.province].filter(Boolean).join(', '), customer.postalCode].filter(Boolean);

  const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: 'details', label: 'Customer Details', icon: <Building2 size={13} /> },
    { id: 'contracts', label: `Contracts (${activeContracts.length})`, icon: <FileText size={13} /> },
    { id: 'agreements', label: `Agreements (${custAgreements.length})`, icon: <Handshake size={13} /> },
    { id: 'sales', label: 'Sales Data', icon: <BarChart3 size={13} /> },
    { id: 'ar', label: 'AR', icon: <DollarSign size={13} /> },
    { id: 'forecast', label: 'Forecast', icon: <TrendingUp size={13} /> },
    { id: 'quotes', label: `Quotes (${customer.savedQuotes?.length || 0})`, icon: <Receipt size={13} /> },
  ];
  const selectCls = 'px-3 py-1.5 border border-[#141414] bg-white text-xs focus:outline-none';

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4 bg-[#141414]/80 backdrop-blur-md" onClick={onClose}>
      <div className="bg-[#E4E3E0] border border-[#141414] shadow-[12px_12px_0px_0px_rgba(20,20,20,1)] w-full max-w-[95vw] xl:max-w-7xl h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="bg-[#141414] text-[#E4E3E0] px-5 py-4 flex justify-between items-start shrink-0">
          <div>
            <div className="text-[10px] uppercase tracking-widest opacity-60">Customer Summary · {customer.customerNumber || customer.id}</div>
            <h3 className="text-lg font-bold mt-0.5">{customer.name}</h3>
            <div className="text-[11px] opacity-60 mt-0.5">{[customer.defaultLocation, salesperson?.name, group?.name].filter(Boolean).join(' · ')}</div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onEdit} className="flex items-center gap-1.5 px-3 py-1.5 border border-[#E4E3E0]/40 text-[10px] uppercase font-bold tracking-widest hover:bg-white/10"><Pencil size={12} /> Edit Customer</button>
            <button onClick={onClose} className="p-1 hover:bg-white/20" title="Close"><X size={18} /></button>
          </div>
        </div>
        {/* Tabs */}
        <div className="flex border-b border-[#141414] bg-white shrink-0 overflow-x-auto">
          {TABS.map(t => (
            <button key={t.id} onClick={() => setTab(t.id)}
              className={`flex items-center gap-1.5 px-5 py-3 text-[11px] uppercase font-bold tracking-widest border-r border-[#141414]/20 whitespace-nowrap transition-colors ${tab === t.id ? 'bg-[#141414] text-[#E4E3E0]' : 'hover:bg-gray-100 opacity-70'}`}>
              {t.icon}{t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-auto p-5 space-y-5">
          {tab === 'details' && (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div className="bg-white border border-[#141414] p-4 space-y-3">
                  <div className="text-[11px] uppercase font-bold tracking-widest border-b border-[#141414]/10 pb-2">General</div>
                  <div className="grid grid-cols-2 gap-4">
                    <Field label="Customer Name" value={customer.name} />
                    <Field label="Customer #" value={customer.customerNumber} />
                    <Field label={itasNamesOf(customer).length > 1 ? 'ITAS Names' : 'ITAS Name'} value={itasNamesLabel(customer)} />
                    <Field label="Customer Group" value={group?.name} />
                    <Field label="Default Location" value={customer.defaultLocation} />
                    <Field label="Salesperson" value={salesperson ? <>{salesperson.name}{salesperson.email && <div className="text-[11px] opacity-60">{salesperson.email}</div>}</> : undefined} />
                    <Field label="Default Margin" value={customer.defaultMargin ? `${customer.defaultMargin} CAD/MT` : undefined} />
                    <Field label="Payment Terms" value={customer.defaultPaymentTerms} />
                    <Field label="Internal Credit Limit" value={typeof customer.creditLimit === 'number' ? `${customer.defaultCurrency ? customer.defaultCurrency + ' ' : ''}$${customer.creditLimit.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : undefined} />
                    <Field label="Insured Credit Limit" value={typeof customer.insuredCreditLimit === 'number' ? `${customer.defaultCurrency ? customer.defaultCurrency + ' ' : ''}$${customer.insuredCreditLimit.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : undefined} />
                    <Field label="Default Currency" value={customer.defaultCurrency} />
                    <Field label="Default Carrier" value={customer.defaultCarrierCode} />
                    <Field label="CHEP Account #" value={customer.chepAccountNumber} />
                  </div>
                </div>
                <div className="space-y-5">
                  <div className="bg-white border border-[#141414] p-4 space-y-3">
                    <div className="text-[11px] uppercase font-bold tracking-widest border-b border-[#141414]/10 pb-2">Corporate Address</div>
                    {corpAddress.length ? <div className="text-sm leading-relaxed">{corpAddress.map((l, i) => <div key={i}>{l}</div>)}</div> : <div className="text-xs opacity-40 italic">No address on file.</div>}
                  </div>
                  <div className="bg-white border border-[#141414] p-4 space-y-3">
                    <div className="text-[11px] uppercase font-bold tracking-widest border-b border-[#141414]/10 pb-2">Contacts</div>
                    <div className="grid grid-cols-2 gap-4">
                      <Field label="Contact Email" value={customer.contactEmail} />
                      <Field label="Phone" value={customer.contactPhone} />
                      <Field label="Sales Contact" value={customer.salesContactEmail} />
                      <Field label="Customer Service" value={customer.customerServiceEmail} />
                      <Field label="QA / COA" value={customer.qaContractEmail} />
                    </div>
                  </div>
                </div>
              </div>
              <div className="bg-white border border-[#141414] p-4">
                <div className="text-[11px] uppercase font-bold tracking-widest border-b border-[#141414]/10 pb-2 mb-3">Ship-To Locations ({customer.shipToLocations?.length || 0})</div>
                {customer.shipToLocations?.length ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                    {customer.shipToLocations.map(l => (
                      <div key={l.id} className="border border-[#141414]/20 p-3 bg-[#F9F9F8]">
                        <div className="flex justify-between items-start gap-2">
                          <div className="font-bold text-sm">{l.name}</div>
                          {l.locationCode && <span className="text-[9px] font-mono px-1.5 py-0.5 border border-[#141414]/30">{l.locationCode}</span>}
                        </div>
                        <div className="text-xs opacity-70 mt-1 leading-relaxed">
                          {[l.addressLine1, l.addressLine2, [l.city, l.province].filter(Boolean).join(', '), [l.postalCode, l.country].filter(Boolean).join(' ')].filter(Boolean).map((x, i) => <div key={i}>{x}</div>)}
                        </div>
                        {(l.phone || l.customerServiceEmail || l.coaEmail) && (
                          <div className="text-[11px] opacity-60 mt-2 space-y-0.5">
                            {l.phone && <div>☎ {l.phone}</div>}
                            {l.customerServiceEmail && <div>CS: {l.customerServiceEmail}</div>}
                            {l.coaEmail && <div>COA: {l.coaEmail}</div>}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : <div className="text-xs opacity-40 italic">No ship-to locations.</div>}
              </div>
              {customer.notes && (
                <div className="bg-white border border-[#141414] p-4">
                  <div className="text-[11px] uppercase font-bold tracking-widest border-b border-[#141414]/10 pb-2 mb-2">Notes</div>
                  <div className="text-sm whitespace-pre-wrap">{customer.notes}</div>
                </div>
              )}
            </>
          )}

          {tab === 'contracts' && (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <Stat label="Active Contracts" value={String(contractSummary.activeCount)} sub={custContracts.length > activeContracts.length ? `${custContracts.length - activeContracts.length} inactive hidden` : undefined} />
                <Stat label="Contracted Volume" value={`${fmt(contractSummary.volume)} MT`} sub="active contracts" />
                <Stat label="Volume Taken" value={`${fmt(contractSummary.taken)} MT`} sub={contractSummary.volume ? `${Math.round(contractSummary.taken / contractSummary.volume * 100)}% of contracted` : undefined} />
                <Stat label="Contract Balance" value={`${fmt(contractSummary.outstanding)} MT`} sub={`${fmt(contractSummary.onOrder)} MT on order`} />
                <Stat label={`${contractSummary.yr} Sales YTD`} value={`${fmt(contractSummary.ytd)} MT`} />
                <Stat label={`${contractSummary.yr - 1} Sales`} value={`${fmt(contractSummary.lastYr)} MT`} />
                <Stat label="Trailing 12 Months" value={`${fmt(contractSummary.ttm)} MT`} />
                <Stat label="Open Orders" value={String(contractSummary.openOrderCount)} sub={`${fmt(contractSummary.openOrderMt)} MT not yet billed`} />
              </div>
              <CustomerContractsTable
                rows={activeContracts.map(c => ({ contract: c, ...statOf(c) }))}
                emptyMessage="No active contracts for this customer."
                label={label}
                onOpenContract={onOpenContract}
              />
            </>
          )}

          {tab === 'agreements' && (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <Stat label="Active Agreements" value={String(agreementSummary.activeCount)} sub={`${custAgreements.length} total on file`} />
                <Stat label="Original Volume" value={`${fmt(agreementSummary.original)} MT`} sub="active agreements" />
                <Stat label="Volume Contracted" value={`${fmt(agreementSummary.contracted)} MT`} sub={agreementSummary.original ? `${Math.round(agreementSummary.contracted / agreementSummary.original * 100)}% of original` : undefined} />
                <Stat label="Volume Remaining" value={`${fmt(agreementSummary.remaining)} MT`} sub="still to contract" />
              </div>
              <div className="bg-white border border-[#141414]">
                <div className="px-4 py-2.5 border-b border-[#141414]/10 flex items-center justify-between">
                  <div className="text-[11px] uppercase font-bold tracking-widest">Agreements</div>
                  {onNewAgreement && (
                    <button onClick={onNewAgreement} className="flex items-center gap-1.5 px-3 py-1.5 bg-[#141414] text-[#E4E3E0] text-[10px] uppercase font-bold tracking-widest hover:bg-[#333]">
                      <Plus size={12} /> Add Agreement
                    </button>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-gray-50 text-[10px] uppercase tracking-widest">
                        {['Agreement No.', 'Start', 'End', 'Margin (CAD/MT)', 'Ocean Freight (USD/MT)', 'Original (MT)', 'Min / Max (MT)', 'Contracted (MT)', 'Remaining (MT)', 'Products & Differentials', 'Contracts', 'Status'].map(h => (
                          <th key={h} className={`px-3 py-2 font-bold opacity-60 border-b border-gray-200 whitespace-nowrap ${/MT\)$/.test(h) ? 'text-right' : 'text-left'}`}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {custAgreements.length === 0 && (
                        <tr><td colSpan={12} className="px-4 py-8 text-center text-gray-400">No agreements for this customer.</td></tr>
                      )}
                      {custAgreements.map(({ a, contracted, remaining, left, booked }) => (
                        <tr key={a.id} className={`border-b border-gray-200 hover:bg-gray-50 align-top ${a.active === false ? 'opacity-50' : ''} ${onOpenAgreement ? 'cursor-pointer' : ''}`} onClick={() => onOpenAgreement?.(a)} title={onOpenAgreement ? 'Open this agreement' : undefined}>
                          <td className="px-3 py-2 font-bold font-mono whitespace-nowrap">{a.agreementNumber || '—'}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{fmtDate(a.startDate)}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{fmtDate(a.endDate)}</td>
                          <td className="px-3 py-2 text-right font-mono">{a.marginCadMt ? `$${fmtN(a.marginCadMt, 2)}` : '—'}</td>
                          <td className="px-3 py-2 text-right font-mono">{a.oceanFreightUsdMt ? `$${fmtN(a.oceanFreightUsdMt, 2)}` : '—'}</td>
                          <td className="px-3 py-2 text-right font-mono">{fmt(a.originalVolume || 0)}</td>
                          <td className="px-3 py-2 text-right font-mono whitespace-nowrap">{a.minVolume ? fmt(a.minVolume) : '—'} / {a.maxVolume ? fmt(a.maxVolume) : '—'}</td>
                          <td className="px-3 py-2 text-right font-mono font-bold">{fmt(contracted)}</td>
                          <td className={`px-3 py-2 text-right font-mono font-bold ${remaining < 0 ? 'text-red-700' : ''}`} title={left !== null ? `${fmtN(left, 2)} MT left to book (${a.maxVolume ? 'Maximum' : 'Original'} Volume)` : undefined}>{fmt(remaining)}</td>
                          <td className="px-3 py-2">
                            {(a.products || []).length ? (a.products || []).map(p => (
                              <div key={p.id} className="whitespace-nowrap">{label(p.productDisplayName || p.productName)} <span className="font-mono opacity-60">{(p.differentialCadMt || 0) < 0 ? '−' : '+'}${fmtN(Math.abs(p.differentialCadMt || 0), 2)}</span></div>
                            )) : <span className="opacity-40">—</span>}
                          </td>
                          <td className="px-3 py-2">
                            {booked.length ? (
                              <div className="flex flex-wrap gap-1">
                                {booked.map(c => (
                                  <button key={c.id} onClick={(e) => { e.stopPropagation(); onOpenContract(contracts.find(x => x.id === c.id) || c); }}
                                    className={`font-mono text-[10px] px-1.5 py-0.5 border border-[#141414]/30 hover:bg-[#141414] hover:text-[#E4E3E0] ${c.active === false ? 'opacity-50' : ''}`}
                                    title={`${c.contractNumber}: ${fmtN(c.contractVolume || 0, 2)} MT${c.active === false ? ' (inactive)' : ''}${c.agreementAuto ? ' — included automatically (customer group)' : ''} — open contract`}>
                                    {c.contractNumber || '—'}
                                  </button>
                                ))}
                              </div>
                            ) : <span className="opacity-40">None</span>}
                          </td>
                          <td className="px-3 py-2">
                            <span className={`px-2 py-0.5 text-[10px] font-bold uppercase ${a.active !== false ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>{a.active !== false ? 'Active' : 'Inactive'}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {tab === 'sales' && (
            <CustomerSalesByMonth customer={customer} invoices={invoices} label={label} lineLabel={lineItemToShortform} year={salesYear} onYearChange={setSalesYear} orders={orders} />
          )}

          {tab === 'ar' && (
            <CustomerReceivablesTab
              invoices={custInvoices}
              receivables={receivables}
              statusOf={invoiceStatusOf || (i => i.status || '')}
              currencyOf={invoiceCurrencyOf}
              onOpenReceipt={onOpenReceipt}
              creditLimit={customer.creditLimit}
              insuredCreditLimit={customer.insuredCreditLimit}
              currency={customer.defaultCurrency}
            />
          )}

          {tab === 'quotes' && (
            <div className="bg-white border border-[#141414] overflow-x-auto">
              <table className="std-table w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-[#141414] text-[#E4E3E0] text-[10px] uppercase tracking-widest">
                    {['Saved', 'By', 'Product', 'Origin', 'Destination / Terms', 'Volume (MT)', 'Raw (USD/CWT)', 'FX', 'Margin (CAD/MT)', 'Price / MT', 'Total Value', 'Period', ''].map(h => <th key={h} className="p-2 text-left whitespace-nowrap">{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {(customer.savedQuotes || []).map(q => (
                    <React.Fragment key={q.id}>
                    <tr className="border-b border-gray-200 hover:bg-gray-50 cursor-pointer" onClick={() => setOpenQuoteId(id => (id === q.id ? null : q.id))} title="Click for the full price breakdown">
                      <td className="p-2 whitespace-nowrap">{fmtDate(q.savedAt)}<div className="text-[9px] opacity-50">{new Date(q.savedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</div></td>
                      <td className="p-2">{q.savedBy || '—'}</td>
                      <td className="p-2 font-bold">{q.product}</td>
                      <td className="p-2">{q.origin || '—'}</td>
                      <td className="p-2">{q.isDelivered ? (q.destination || 'Delivered') : 'FCA'}{q.shippingTerms && <div className="text-[9px] opacity-50">{q.shippingTerms}</div>}</td>
                      <td className="p-2 font-mono text-right">{fmt(q.volumeMt || 0)}</td>
                      <td className="p-2 font-mono text-right">{q.rawPriceUsdCwt != null ? fmtN(q.rawPriceUsdCwt, 2) : '—'}</td>
                      <td className="p-2 font-mono text-right">{q.fxRate != null ? fmtN(q.fxRate, 4) : '—'}</td>
                      <td className="p-2 font-mono text-right">{q.marginCadMt != null ? fmtN(q.marginCadMt, 2) : '—'}</td>
                      <td className="p-2 font-mono text-right font-bold whitespace-nowrap">{q.currency} {fmtN((q.finalPriceMt || 0), 2)}</td>
                      <td className="p-2 font-mono text-right whitespace-nowrap">{q.currency} {(q.totalValue || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                      <td className="p-2 whitespace-nowrap">{q.startDate || q.endDate ? `${fmtDate(q.startDate)} – ${fmtDate(q.endDate)}` : '—'}</td>
                      <td className="p-2">
                        <div className="flex items-center gap-1 justify-end">
                          {onBookContract && (
                            <button
                              onClick={(e) => { e.stopPropagation(); onBookContract(q); }}
                              className="px-2 py-1 bg-[#141414] text-[#E4E3E0] text-[10px] font-bold uppercase tracking-wider flex items-center gap-1 whitespace-nowrap hover:bg-[#333]"
                              title="Open the Customer Quote page filled in from this quote (live #11 and FX) to create the contract"
                            >
                              <FileSignature size={11} /> Book Contract
                            </button>
                          )}
                          <button onClick={(e) => { e.stopPropagation(); if (window.confirm('Delete this saved quote?')) onDeleteQuote(q.id); }} className="p-1 hover:bg-red-500 hover:text-white" title="Delete quote"><Trash2 size={12} /></button>
                        </div>
                      </td>
                    </tr>
                    {openQuoteId === q.id && (
                      <tr><td colSpan={13} className="p-0"><SavedQuoteBreakdown q={q} /></td></tr>
                    )}
                    </React.Fragment>
                  ))}
                  {!(customer.savedQuotes || []).length && <tr><td colSpan={13} className="p-8 text-center text-gray-400">No saved quotes. Use Save Quote on the Customer Quote page to add one.</td></tr>}
                </tbody>
              </table>
            </div>
          )}

          {tab === 'forecast' && (
            <div className="bg-white border border-[#141414] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-[11px] uppercase font-bold tracking-widest">Sales + Forecast by Product (MT)</div>
                <div className="text-[10px] opacity-50 w-full -mt-2 order-last">Past months show actual invoiced sales (shaded); current and future months show forecast.</div>
                <div className="flex items-center gap-2">
                  <label className="text-[10px] uppercase font-bold tracking-widest opacity-60">Fiscal Year</label>
                  <select value={fy?.id || ''} onChange={e => setFyId(e.target.value)} className={selectCls}>
                    {forecastYears.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                    {forecastYears.length === 0 && <option value="">No current fiscal years</option>}
                  </select>
                </div>
              </div>
              <MonthMatrix rows={forecastRows} months={fyMonths} shade={(i) => !!fy?.periods?.[i] && fy.periods[i].endDate < today} empty={fy ? `No forecast entered for ${fy.name}.` : 'No current or future fiscal years set up.'} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

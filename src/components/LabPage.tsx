import React, { useState, useMemo, useRef, useContext, useCallback, useDeferredValue, memo } from 'react';
import { LotCode, SugarType, Person, ProductGroup, Shipment, Transfer, Customer, Carrier, SKU } from '../types';
import { Plus, X, Trash2, Search, Upload, Download, FlaskConical, ShieldAlert, FileText, ChevronDown, ChevronUp, SlidersHorizontal, RotateCcw, ArrowUp, ArrowDown } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import PageBanner from './PageBanner';
import { PageToolbar, ToolbarSelect } from './PageShell';
import type { SheetSpec } from '../utils/exportExcel';
import { samePoNumber } from '../utils/poNumber';

/** BOL / PO / transfer reference compared without spaces or case. */
const normRef = (v?: string) => (v || '').replace(/\s+/g, '').toUpperCase();
/** A plain numeric PO ("12345", "PO# 012345") — 4+ digits and no other letters.
 *  Only these may match by numeric value; reference codes such as transfer
 *  numbers ("SHER-GRAN-WTC-4") must match exactly, since reducing them to their
 *  digits ("4") links unrelated shipments. */
const isNumericPo = (v?: string) => {
  const t = (v || '').trim().replace(/^P\.?O\.?\s*#?\s*[-:]?\s*/i, '');
  return !!t && !/[A-Za-z]/.test(t) && t.replace(/\D/g, '').length >= 4;
};
const poMatches = (a?: string, b?: string): boolean => {
  const na = normRef(a); const nb = normRef(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return isNumericPo(a) && isNumericPo(b) && samePoNumber(a, b);
};
import { cleanLotCode, sameLotCode } from '../utils/lotCode';
import { ColumnOrderContext, ColumnVisibilityContext } from './DataTable';

interface LabPageProps {
  lotCodes: LotCode[];
  sugarTypes: SugarType[];
  people: Person[];
  productGroups: ProductGroup[];
  customers: Customer[];
  carriers: Carrier[];
  skus: SKU[];
  shipments: Shipment[];
  transfers: Transfer[];
  onUpdateLotCodes: (lotCodes: LotCode[]) => void;
  onUpdateShipments: (shipments: Shipment[]) => void;
  /** Opens the shared Google-Sheets sync modal in lot-code mode. */
  onSyncLotCodes?: () => void;
  /** Unified BOL/PO resolver: fills a lot code's blank display cells (BOL,
   *  Customer, Trailer) from the same PO/BOL's order/invoice/shipment record.
   *  Display-only — never mutates or persists. */
  resolveLot?: (lc: LotCode) => { bolNumber?: string; customerName?: string; trailerNumber?: string };
  /** Opens the shared COA PDF preview for this lot code (same viewer the
   *  invoice table uses). */
  onPreviewCoa?: (lc: LotCode) => void;
  /** Render a stored product name as its compact shortform code (e.g. "LC100"). */
  productToShortform?: (name?: string) => string;
}

const EMPTY_FORM = {
  lotNumber: '', tankNumber: '', date: '', julianDate: '',
  category: '' as 'Conventional' | 'Organic' | '',
  productGroup: '', silo: '' as 'East' | 'West' | 'North' | 'South' | '', loadNumber: '',
  railcar: false,
  brix: '', ph: '', color: '', temperature: '',
  invert: '', ash: '', moisture: '', flavourOdourOk: '' as 'Yes' | 'No' | '',
  testerId: '', testerName: '', notes: '',
  weeklyVerification: '', sugarType: '', countryOfOrigin: '',
  bolNumber: '', customerPo: '',
  // Loading-log fields (Liquid + Granulated).
  customerName: '', qtyMt: '', exitTime: '',
  arrivalTime: '', carrierName: '', trailerNumber: '', loaderName: '',
  loadedFrom: '', sugarUsed: '', tempLoadingBay: '', atmosphericTemp: '',
  colorConfirmedCoa: '', moistureConfirmedCoa: '', sucrose: '',
  foreignMaterial: '', sievingResults: '', sugarLumpsGrams: '', initials: '',
};

// Initials from a person's name, e.g. "Jane A. Smith" → "JAS" (used for the
// lot-code Initials picker, since Person has no initials field).
function initialsOf(name: string): string {
  return (name || '').trim().split(/\s+/).filter(Boolean).map(w => w[0]).join('').toUpperCase().slice(0, 4);
}

// Get Julian day of the year (1-366) from a date string YYYY-MM-DD
function getJulianDay(dateStr: string): string {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'T12:00:00');
  const start = new Date(d.getFullYear(), 0, 0);
  const diff = d.getTime() - start.getTime();
  const oneDay = 1000 * 60 * 60 * 24;
  const day = Math.floor(diff / oneDay);
  return String(day).padStart(3, '0');
}

// Generate lot code: HS-[Type][Group][Conv/Org][YY][JJJ]-[Silo][loadNumber]
// A railcar load replaces [Group] with "RC".
function generateLotCode(form: typeof EMPTY_FORM): string {
  const plant = 'HS';
  const sugarTypeMap: Record<string, string> = {
    'Granulated': 'R', 'Liquid': 'L', 'Molasses': 'M',
    'Icing': 'I', 'Brown': 'B', 'Yellow': 'Y',
  };
  const sugarCode = sugarTypeMap[form.sugarType] || '?';
  const pg = form.productGroup.toLowerCase();
  let pgCode = '00';
  if (form.railcar) {
    pgCode = 'RC';
  } else if (pg.includes('tote')) {
    pgCode = '10';
  } else if (pg.includes('pack') || pg.includes('bag')) {
    pgCode = '50';
  }
  const catCode = form.category === 'Organic' ? 'B' : form.category === 'Conventional' ? 'C' : '?';
  let yy = '??';
  if (form.date) { yy = form.date.slice(2, 4); }
  const jjj = form.julianDate || '???';
  const siloCode = form.silo === 'East' ? 'E' : form.silo === 'West' ? 'W' : form.silo === 'North' ? 'N' : form.silo === 'South' ? 'S' : '';
  const load = (form.loadNumber || '').replace(/\s+/g, '');
  return cleanLotCode(`${plant}-${sugarCode}${pgCode}${catCode}${yy}${jjj}-${siloCode}${load}`);
}

// Inverse of generateLotCode: decode sugar type, product-group code, category,
// silo and load number from a HS-{sugar}{pg2}{cat}{yy}{jjj}-{silo}{load} lot
// number. Returns {} when the string doesn't match the canonical format. The
// sugar char (pos 0) and category char (pos 3) are read positionally, so a
// 'B' is unambiguous (Brown sugar vs. organic category). productGroup is
// returned as the raw pgCode ('00'/'10'/'50') for the caller to map to an
// actual group name, since 00 (bulk) has no single reverse mapping.
function parseLotCode(lot: string): {
  sugarType?: string;
  pgCode?: string;
  category?: 'Conventional' | 'Organic' | '';
  silo?: 'East' | 'West' | 'North' | 'South' | '';
  loadNumber?: string;
} {
  // Strip ALL whitespace first so a stray internal space ("HS-L00C26222- S3")
  // still parses, and make the pre-silo dash optional to accept the legacy
  // no-dash form ("HS-L00C26222S").
  const s = (lot || '').replace(/\s+/g, '').toUpperCase();
  const m = s.match(/^HS-([RLMIBY])(\d{2}|RC)([BC])(\d{2})(\d{3})-?([EWNS]?)(\d*)$/);
  if (!m) return {};
  const sugarMap: Record<string, string> = { R: 'Granulated', L: 'Liquid', M: 'Molasses', I: 'Icing', B: 'Brown', Y: 'Yellow' };
  const siloMap: Record<string, 'East' | 'West' | 'North' | 'South'> = { E: 'East', W: 'West', N: 'North', S: 'South' };
  return {
    sugarType: sugarMap[m[1]],
    pgCode: m[2],
    category: m[3] === 'B' ? 'Organic' : m[3] === 'C' ? 'Conventional' : '',
    silo: siloMap[m[6]] || '',
    loadNumber: m[7] || undefined,
  };
}

// ISO-8601 week number (Monday-based) from a YYYY-MM-DD date — mirrors the
// Shipment Schedule so lot codes group into the same week buckets.
function getWeekNumber(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const target = new Date(date.valueOf());
  const dayNum = (date.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNum + 3);
  const jan4 = new Date(target.getFullYear(), 0, 4);
  const jan4DayNum = (jan4.getDay() + 6) % 7;
  const week1Monday = new Date(jan4.valueOf());
  week1Monday.setDate(jan4.getDate() - jan4DayNum);
  const diffMs = target.getTime() - week1Monday.getTime();
  return 1 + Math.round(diffMs / (7 * 24 * 60 * 60 * 1000));
}

const MONTH_IDX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

// Normalize any date shape the lot-code data carries (ISO "2026-01-27", day-first
// "29 Jan 2026", month-first "Jan 29, 2026", numeric M/D/Y) to ISO YYYY-MM-DD.
// Returns '' when unparseable.
function toIsoDate(raw?: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const build = (y: number, mo1: number, d: number): string => {
    if (!Number.isFinite(y) || !Number.isFinite(mo1) || !Number.isFinite(d)) return '';
    if (y < 1900 || mo1 < 1 || mo1 > 12 || d < 1 || d > 31) return '';
    return `${y}-${String(mo1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$/);
  if (m) return build(+m[1], +m[2], +m[3]);
  m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) { const mo = MONTH_IDX[m[1].slice(0, 3).toLowerCase()]; if (mo !== undefined) return build(+m[3], mo + 1, +m[2]); }
  m = s.match(/^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/);
  if (m) { const mo = MONTH_IDX[m[2].slice(0, 3).toLowerCase()]; if (mo !== undefined) return build(+m[3], mo + 1, +m[1]); }
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) { const a = +m[1], b = +m[2]; let y = +m[3]; if (y < 100) y += 2000; const swap = a > 12 && b <= 12; return build(y, swap ? b : a, swap ? a : b); }
  return '';
}

// Uniform display date — ISO when parseable, else the raw value unchanged.
function formatDisplayDate(raw?: string): string {
  return toIsoDate(raw) || (raw || '');
}

// ISO week-YEAR of a YYYY-MM-DD date — the year of that ISO week's Thursday, which
// diverges from the calendar year across the Dec/Jan boundary. Keying weeks off
// THIS (not the calendar year) keeps every date in an ISO week under one bucket.
function isoWeekYear(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const target = new Date(date.valueOf());
  target.setDate(target.getDate() - ((date.getDay() + 6) % 7) + 3); // move to this week's Thursday
  return target.getFullYear();
}

// Week bucket key for a date, e.g. "2026-W28"; '' when unparseable. Uses the ISO
// week-year so a week spanning New Year isn't split into two buckets.
function weekKeyOf(raw?: string): string {
  const iso = toIsoDate(raw);
  if (!iso) return '';
  return `${isoWeekYear(iso)}-W${String(getWeekNumber(iso)).padStart(2, '0')}`;
}

/** Rows the shipment / transfer picker draws at once. Shipments run to thousands,
 *  and drawing every one on each keystroke made the search lag badly: only the
 *  matches nearest today are drawn, and "Show more" extends the list. */
const PICKER_PAGE = 100;

/** Sort key, nearest today first: today's loads, then yesterday's and tomorrow's,
 *  and so on outward (on a tie the earlier, already-loaded day wins). The lab links
 *  a lot to the load in front of it, so newest-first would bury today under next
 *  week's scheduled loads, most with no BOL yet. Undated rows sink to the end. */
const pickerDateRank = (raw: string | undefined, todayMs: number): number => {
  const iso = toIsoDate(raw);
  const d = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(d)) return Number.POSITIVE_INFINITY;
  return Math.abs(d - todayMs) + (d > todayMs ? 1 : 0);
};

/** The same array object while its items are unchanged. App passes the shipments
 *  as a fresh [...hamilton, ...vancouver] on every render, which would otherwise
 *  rebuild the picker's search index on every app update. */
function useSameArray<T>(arr: T[]): T[] {
  const ref = useRef(arr);
  const prev = ref.current;
  if (prev !== arr && (prev.length !== arr.length || arr.some((x, i) => x !== prev[i]))) ref.current = arr;
  return ref.current;
}

const statusChip = (status: string | undefined, kind: 'shipment' | 'transfer') => {
  const st = (status || '').toLowerCase();
  const cls = st === 'completed' ? 'bg-green-100 text-green-700'
    : (kind === 'shipment' && st === 'in progress') || (kind === 'transfer' && st === 'in transit') ? 'bg-yellow-100 text-yellow-700'
    : kind === 'shipment' && st === 'confirmed' ? 'bg-emerald-100 text-emerald-700'
    : 'bg-slate-100 text-slate-700';
  return <span className={`px-1.5 py-0.5 text-[9px] font-bold uppercase ${cls}`}>{status || '—'}</span>;
};

type ShipmentTransferPickerProps = {
  shipments: Shipment[];
  transfers: Transfer[];
  shortProd: (name?: string) => string;
  onSelectShipment: (s: Shipment) => void;
  onSelectTransfer: (t: Transfer) => void;
  onClose: () => void;
};

/** "Search Shipments & Transfers" window on the lot-code form. Its search box has
 *  its own state, so typing re-renders only this window, not the whole Lab page;
 *  each row's search text and short product name are built once per data change. */
const ShipmentTransferPicker = memo(function ShipmentTransferPicker({ shipments, transfers, shortProd, onSelectShipment, onSelectTransfer, onClose }: ShipmentTransferPickerProps) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<'shipments' | 'transfers'>('shipments');
  const [limit, setLimit] = useState(PICKER_PAGE);
  // Filtering trails the typing, so each keystroke paints straight away.
  const deferredQuery = useDeferredValue(query);
  const q = deferredQuery.trim().toLowerCase();
  const stale = query !== deferredQuery;

  // Short product names are cached per product name: the resolver is costly and a
  // handful of products repeat across thousands of loads.
  const shortCache = useMemo(() => new Map<string, string>(), [shortProd]);
  const shortOf = (name?: string): string => {
    const k = name || '';
    let v = shortCache.get(k);
    if (v === undefined) { v = shortProd(name); shortCache.set(k, v); }
    return v;
  };
  // Midnight UTC of the local calendar day, matching Date.parse('YYYY-MM-DD').
  const todayMs = useMemo(() => { const n = new Date(); return Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()); }, []);
  const lc = (vals: (string | number | undefined)[]) => vals.map(v => (v == null ? '' : String(v)).toLowerCase()).join('\u0001');

  const shipmentIndex = useMemo(() => shipments
    .map(s => { const short = shortOf(s.product); return { s, short, rank: pickerDateRank(s.date, todayMs), text: lc([s.bol, s.po, s.customer, s.product, short, s.carrier, s.date, s.status]) }; })
    .sort((a, b) => a.rank - b.rank),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [shipments, shortCache, todayMs]);
  const transferIndex = useMemo(() => transfers
    .map(t => { const short = shortOf(t.product); return { t, short, rank: pickerDateRank(t.shipmentDate, todayMs), text: lc([t.transferNumber, t.from, t.to, t.product, short, t.carrier, t.shipmentDate, t.lotCode, t.status, t.po]) }; })
    .sort((a, b) => a.rank - b.rank),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [transfers, shortCache, todayMs]);

  const shipmentMatches = useMemo(() => (q ? shipmentIndex.filter(r => r.text.includes(q)) : shipmentIndex), [shipmentIndex, q]);
  const transferMatches = useMemo(() => (q ? transferIndex.filter(r => r.text.includes(q)) : transferIndex), [transferIndex, q]);
  const total = tab === 'shipments' ? shipmentMatches.length : transferMatches.length;

  const tabBtn = (key: 'shipments' | 'transfers', label: string) => (
    <button
      onClick={() => { setTab(key); setLimit(PICKER_PAGE); }}
      className={`flex-1 px-4 py-2.5 text-xs font-bold uppercase tracking-widest transition-colors ${tab === key ? 'bg-[#141414] text-[#E4E3E0]' : 'bg-[#F5F5F5] text-[#141414] hover:bg-[#E4E3E0]'}`}
    >{label}</button>
  );
  const th = (label: string, last = false) => <th className={`p-3${last ? '' : ' border-r border-[#141414]/10'}`}>{label}</th>;
  const td = 'p-3 text-xs border-r border-[#141414]/10';
  const selectBtn = (onClick: () => void) => (
    <td className="p-3 text-xs">
      <button
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        className="px-3 py-1.5 bg-blue-600 text-white text-[10px] font-bold uppercase hover:bg-blue-700 transition-colors"
      >Select</button>
    </td>
  );

  return (
    <div className="fixed inset-0 z-[400] flex items-center-safe justify-center p-6 bg-[#141414]/60 overflow-y-auto">
      <motion.div
        initial={{ scale: 0.9, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.9, opacity: 0 }}
        className="bg-white border border-[#141414] shadow-[12px_12px_0px_0px_rgba(20,20,20,1)] max-w-4xl w-full overflow-hidden max-h-[85vh] flex flex-col"
      >
        <div className="bg-[#141414] text-[#E4E3E0] p-4 flex justify-between items-center shrink-0">
          <h3 className="text-xs font-bold uppercase tracking-widest">Search Shipments & Transfers</h3>
          <button onClick={onClose} className="hover:opacity-70"><X size={18} /></button>
        </div>
        {/* Tabs */}
        <div className="flex border-b border-[#141414]/10 shrink-0">
          {tabBtn('shipments', `Shipments (${shipmentMatches.length})`)}
          {tabBtn('transfers', `Transfers (${transferMatches.length})`)}
        </div>
        <div className="p-4 border-b border-[#141414]/10 shrink-0">
          <div className="flex items-center gap-2 bg-[#F5F5F5] border border-[#141414] px-3 py-2">
            <Search size={14} className="opacity-40" />
            <input
              type="text"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setLimit(PICKER_PAGE); }}
              className="flex-1 bg-transparent text-sm focus:outline-none"
              placeholder={tab === 'shipments' ? 'Search by BOL, PO, customer, product, carrier, date, status...' : 'Search by transfer #, from, to, product, carrier, date...'}
              autoFocus
            />
            {query && (
              <button onClick={() => { setQuery(''); setLimit(PICKER_PAGE); }} className="opacity-40 hover:opacity-100"><X size={14} /></button>
            )}
          </div>
        </div>
        <div className={`flex-1 overflow-y-auto transition-opacity ${stale ? 'opacity-60' : ''}`}>
          {tab === 'shipments' ? (
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0">
              <tr className="bg-[#F5F5F5] text-[#141414] text-[10px] uppercase tracking-widest border-b border-[#141414]">
                {th('BOL #')}{th('PO #')}{th('Customer')}{th('Product')}{th('Date')}{th('Carrier')}{th('Status')}{th('Select', true)}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#141414]/10">
              {shipmentMatches.length === 0 ? (
                <tr><td colSpan={8} className="p-8 text-center text-xs opacity-50">No shipments match your search.</td></tr>
              ) : shipmentMatches.slice(0, limit).map(({ s, short }) => (
                <tr key={s.id} className="hover:bg-blue-50 cursor-pointer" onClick={() => onSelectShipment(s)}>
                  <td className={`${td} font-mono font-bold`}>{s.bol || '—'}</td>
                  <td className={`${td} font-mono`}>{s.po || '—'}</td>
                  <td className={td}>{s.customer || '—'}</td>
                  <td className={td}>{short}</td>
                  <td className={td}>{s.date || '—'}</td>
                  <td className={td}>{s.carrier || '—'}</td>
                  <td className={td}>{statusChip(s.status, 'shipment')}</td>
                  {selectBtn(() => onSelectShipment(s))}
                </tr>
              ))}
            </tbody>
          </table>
          ) : (
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0">
              <tr className="bg-[#F5F5F5] text-[#141414] text-[10px] uppercase tracking-widest border-b border-[#141414]">
                {th('Transfer #')}{th('From')}{th('To')}{th('Product')}{th('Amount (MT)')}{th('Date')}{th('Status')}{th('Select', true)}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#141414]/10">
              {transferMatches.length === 0 ? (
                <tr><td colSpan={8} className="p-8 text-center text-xs opacity-50">No transfers match your search.</td></tr>
              ) : transferMatches.slice(0, limit).map(({ t, short }) => (
                <tr key={t.id} className="hover:bg-blue-50 cursor-pointer" onClick={() => onSelectTransfer(t)}>
                  <td className={`${td} font-mono font-bold`}>{t.transferNumber || '—'}</td>
                  <td className={td}>{t.from || '—'}</td>
                  <td className={td}>{t.to || '—'}</td>
                  <td className={td}>{short}</td>
                  <td className={`${td} font-bold`}>{t.amount || '—'}</td>
                  <td className={td}>{t.shipmentDate || '—'}</td>
                  <td className={td}>{statusChip(t.status, 'transfer')}</td>
                  {selectBtn(() => onSelectTransfer(t))}
                </tr>
              ))}
            </tbody>
          </table>
          )}
          {total > limit && (
            <div className="p-3 flex items-center justify-center gap-3 text-xs border-t border-[#141414]/10 bg-[#F5F5F5]">
              <span className="opacity-60">Showing the {limit} nearest today of {total}. Type to narrow the list, or</span>
              <button
                onClick={() => setLimit(l => l + PICKER_PAGE * 2)}
                className="px-3 py-1 border border-[#141414] text-[10px] font-bold uppercase hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors"
              >Show more</button>
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
});

export default function LabPage({ lotCodes, sugarTypes, people, productGroups, customers, carriers, skus, shipments, transfers, onUpdateLotCodes, onUpdateShipments, onSyncLotCodes, resolveLot, onPreviewCoa, productToShortform }: LabPageProps) {
  // Compact product display: shortform when the resolver is provided and matches.
  const shortProd = (name?: string) => (productToShortform ? productToShortform(name) : '') || name || '—';
  const [filterSugarType, setFilterSugarType] = useState('Granulated');
  const [search, setSearch] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [editingLot, setEditingLot] = useState<LotCode | null>(null);
  const [clearAllConfirm, setClearAllConfirm] = useState(false);
  const [formData, setFormData] = useState({ ...EMPTY_FORM });
  const [showShipmentPicker, setShowShipmentPicker] = useState(false);
  // Which week sections are open. Current week is open by default (a `collapse-<key>`
  // entry marks it as user-collapsed); other weeks open only when their key is present.
  const [expandedWeeks, setExpandedWeeks] = useState<Set<string>>(new Set());
  const csvInputRef = useRef<HTMLInputElement>(null);

  const qaPeople = people.filter(p => p.department === 'QA');
  // Operations + QA staff — the pool for the Loader Name / Initials pickers.
  const opsQaPeople = people.filter(p => p.department === 'operations' || p.department === 'QA');
  // Distinct initials from that pool (keep a person's name for the tooltip).
  const initialsOptions = Array.from(new Map(
    opsQaPeople.map(p => [initialsOf(p.name), p.name] as [string, string]).filter(([i]) => i),
  ).entries());
  const customerNames = Array.from(new Set(customers.map(c => (c.name || '').trim()).filter(Boolean))).sort();
  const carrierNames = Array.from(new Set(carriers.map(c => (c.name || '').trim()).filter(Boolean))).sort();
  // Map a lot-number product-group code to an actual product group name.
  // Product group for a lot code, taken from the PRODUCT on its corresponding
  // shipment. The shipment is matched by lot number, then BOL, then PO; its
  // product name is resolved to a catalog SKU whose productGroup is returned.
  // Returns '' when no shipment is linked (or its product can't be resolved).
  const productGroupFromShipment = (lc: LotCode): string => {
    const lotU = (lc.lotNumber || '').replace(/\s+/g, '').toUpperCase();
    const bolU = (lc.bolNumber || '').trim().toUpperCase();
    const po = (lc.customerPo || '').trim();
    const match = shipments.find(s => {
      const lots = (s.lotNumbers && s.lotNumbers.length ? s.lotNumbers : (s.lotNumber ? [s.lotNumber] : []))
        .map(l => (l || '').replace(/\s+/g, '').toUpperCase());
      if (lotU && lots.includes(lotU)) return true;
      if (bolU && normRef(s.bol) === normRef(bolU)) return true;
      if (po && poMatches(s.po, po)) return true;
      return false;
    });
    if (!match) return '';
    const prod = (match.product || '').trim();
    if (!prod) return '';
    // A shipment product may be a comma-joined list — try the whole string, then
    // each part — and resolve it to a catalog SKU to read its product group.
    const candidates = [prod, ...prod.split(',').map(p => p.trim())].filter(Boolean);
    for (const c of candidates) {
      const sku = skus.find(s => (s.name || '').trim().toLowerCase() === c.toLowerCase());
      if (sku?.productGroup) return sku.productGroup;
    }
    return '';
  };

  // Map a lot-code product-group code (00/10/50) to an actual configured product
  // group NAME (the <select> is keyed on names). 00 is bulk vs liquid, decided by
  // the sugar type encoded in the same lot code. Falls back to sensible defaults
  // when no matching group is configured.
  const productGroupFromLotCode = (pgCode?: string, sugarType?: string): string => {
    if (!pgCode || pgCode === 'RC') return '';
    const byKw = (kw: string) => productGroups.find(g => (g.name || '').toLowerCase().includes(kw))?.name || '';
    if (pgCode === '10') return byKw('tote') || 'Tote';
    if (pgCode === '50') return byKw('bag') || byKw('pack') || 'Bagged';
    if ((sugarType || '').toLowerCase() === 'liquid') return byKw('liquid') || 'Liquid';
    return byKw('bulk') || 'Bulk';
  };

  // The LOT NUMBER's type letter (HS-[R/L/M/I/B/Y]…) is authoritative — sheet
  // imports stamp the tab's default sugar type onto every row, so a molasses
  // lot (HS-M…) imported through the granulated log carries sugarType
  // 'Granulated' and used to appear under the wrong filter. Decode the lot
  // number first; fall back to the stored field only when it doesn't parse.
  const effectiveSugarType = (lc: LotCode): string =>
    parseLotCode(lc.lotNumber).sugarType || lc.sugarType || '';
  const bySugar = filterSugarType
    ? lotCodes.filter(lc => effectiveSugarType(lc) === filterSugarType)
    : lotCodes;
  const searchQ = search.trim().toLowerCase();
  const filtered = !searchQ ? bySugar : bySugar.filter(lc => {
    // Match the lot's own text fields first (cheap)...
    const own = [
      lc.lotNumber, lc.bolNumber, lc.customerPo, lc.customerName, lc.trailerNumber,
      lc.countryOfOrigin, lc.tankNumber, lc.sugarType, lc.productGroup, lc.carrierName,
      lc.notes, toIsoDate(lc.date),
    ];
    if (own.some(f => (f || '').toString().toLowerCase().includes(searchQ))) return true;
    // ...then the resolver-filled BOL / Customer / Trailer (only if own fields miss),
    // so a search matches the same values shown in the table.
    const r = resolveLot?.(lc);
    return !!r && [r.bolNumber, r.customerName, r.trailerNumber].some(f => (f || '').toString().toLowerCase().includes(searchQ));
  });

  const handleSelectTransfer = (t: Transfer) => {
    // The transfer number links it (its booked shipment carries it as the BOL);
    // the PO field takes the transfer's own PO — never its lot code.
    setFormData({ ...formData, bolNumber: t.transferNumber || '', customerPo: t.po || '' });
    setShowShipmentPicker(false);
  };

  // Stable props for the memoized picker: it reads the latest handlers through a
  // ref, so the window doesn't re-render whenever the Lab page does.
  const pickerLatest = useRef({ shortProd, handleSelectShipment: (_s: Shipment) => {}, handleSelectTransfer });
  const pickerShortProd = useCallback((name?: string) => pickerLatest.current.shortProd(name), []);
  const pickerSelectShipment = useCallback((sh: Shipment) => pickerLatest.current.handleSelectShipment(sh), []);
  const pickerSelectTransfer = useCallback((t: Transfer) => pickerLatest.current.handleSelectTransfer(t), []);
  const pickerClose = useCallback(() => setShowShipmentPicker(false), []);
  const pickerShipments = useSameArray(shipments);

  // CSV Import
  const handleCsvImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      // Strip UTF-8 BOM, normalise line endings
      const text = (ev.target?.result as string || '')
        .replace(/^﻿/, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
      if (!text) return;

      // Auto-detect delimiter from the first non-empty line
      const firstLine = text.split('\n').find(l => l.trim()) || '';
      const tabs   = (firstLine.match(/\t/g)  || []).length;
      const semis  = (firstLine.match(/;/g)   || []).length;
      const commas = (firstLine.match(/,/g)   || []).length;
      const delim  = tabs > commas && tabs > semis ? '\t'
                   : semis > commas ? ';'
                   : ',';

      // RFC 4180-compliant parser for comma-delimited; plain split for others
      const parseLine = (line: string): string[] => {
        if (delim !== ',') {
          return line.split(delim).map(v => v.trim().replace(/^"|"$/g, ''));
        }
        const fields: string[] = [];
        let i = 0;
        while (i <= line.length) {
          if (i === line.length) { fields.push(''); break; }
          if (line[i] === '"') {
            let value = '';
            i++;
            while (i < line.length) {
              if (line[i] === '"' && line[i + 1] === '"') { value += '"'; i += 2; }
              else if (line[i] === '"') { i++; break; }
              else { value += line[i++]; }
            }
            fields.push(value.trim());
            if (i < line.length && line[i] === ',') i++;
          } else {
            const end = line.indexOf(',', i);
            if (end === -1) { fields.push(line.slice(i).trim()); break; }
            fields.push(line.slice(i, end).trim());
            i = end + 1;
          }
        }
        return fields;
      };

      // Keywords used to identify a header row vs a title/data row
      const HEADER_KEYS = new Set([
        'lot','lotnumber','lotcode','lotno','lotnum',
        'date','brix','ph','color','colour',
        'tanknumber','tank','tankno',
        'sugartype','sugar',
        'temperature','temp','tempc',
        'invert','tester','testername',
        'notes','weeklyverification',
        'category','productgroup','silo',
        'bolnumber','bol','customerpo','countryoforigin',
      ]);
      const isHeaderRow = (cells: string[]) =>
        cells.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, '')).filter(h => HEADER_KEYS.has(h)).length >= 3;

      const lines = text.split('\n').filter(l => l.trim());
      if (lines.length < 2) { alert('File is empty or has only one row.'); return; }

      // Find the actual header row (first within 8 rows matching ≥3 known column keywords)
      let headerRowIdx = 0;
      for (let r = 0; r < Math.min(lines.length, 8); r++) {
        if (isHeaderRow(parseLine(lines[r]))) { headerRowIdx = r; break; }
      }

      // currentHeaders switches whenever a new header row appears mid-file
      // (handles CSVs with multiple table sections that have different column layouts)
      let currentHeaders = parseLine(lines[headerRowIdx]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
      const newLots: LotCode[] = [];
      let skipped = 0;

      for (let i = headerRowIdx + 1; i < lines.length; i++) {
        const vals = parseLine(lines[i]);
        if (isHeaderRow(vals)) {
          // New section with different columns — adopt its headers
          currentHeaders = vals.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
          continue;
        }
        const row: Record<string, string> = {};
        currentHeaders.forEach((h, idx) => { row[h] = vals[idx] || ''; });

        const lotNumber = cleanLotCode(row['lotnumber'] || row['lotcode'] || row['lot'] || row['lotno'] || row['lotnum'] || '');
        const date      = row['date'] || '';
        if (!lotNumber && !date) { skipped++; continue; } // blank/filler row

        newLots.push({
          id: `LOT-${Date.now()}-${Math.random().toString(36).substr(2, 6)}-${i}`,
          lotNumber,
          tankNumber:         row['tanknumber'] || row['tank'] || row['tankno'] || '',
          date,
          julianDate:         row['juliandate'] || (date ? getJulianDay(date) : ''),
          category:           (row['category'] === 'Organic' ? 'Organic' : row['category'] === 'Conventional' ? 'Conventional' : '') as LotCode['category'],
          productGroup:       row['productgroup'] || '',
          silo:               (/^e/i.test(row['silo'] || '') ? 'East' : /^w/i.test(row['silo'] || '') ? 'West' : /^n/i.test(row['silo'] || '') ? 'North' : /^s/i.test(row['silo'] || '') ? 'South' : '') as LotCode['silo'],
          brix:               row['brix'] || '',
          ph:                 row['ph'] || '',
          color:              row['color'] || row['colour'] || '',
          temperature:        row['temperature'] || row['temp'] || row['tempc'] || '',
          invert:             row['invert'] || '',
          ash:                row['ash'] || '',
          moisture:           row['moisture'] || '',
          flavourOdourOk:     (row['flavourodourok'] === 'Yes' ? 'Yes' : row['flavourodourok'] === 'No' ? 'No' : '') as LotCode['flavourOdourOk'],
          testerId:           row['testerid'] || '',
          testerName:         row['testername'] || row['tester'] || '',
          notes:              row['notes'] || '',
          weeklyVerification: row['weeklyverification'] || '',
          sugarType:          row['sugartype'] || '',
          countryOfOrigin:    row['countryoforigin'] || row['origin'] || '',
          bolNumber:          row['bolnumber'] || row['bol'] || '',
          customerPo:         row['customerpo'] || row['po'] || '',
          createdAt:          new Date().toISOString(),
        });
      }

      // --- Diagnostic alert (always shown so column mapping is visible) ---
      const firstImported = newLots[0];
      const diagLines = [
        `Delimiter detected: ${delim === '\t' ? 'TAB' : delim === ';' ? 'SEMICOLON' : 'COMMA'}`,
        `Header row found at line ${headerRowIdx + 1}`,
        `Columns mapped (first section): ${currentHeaders.filter(Boolean).join(' | ')}`,
        '',
        newLots.length > 0
          ? `✓ ${newLots.length} lot code${newLots.length > 1 ? 's' : ''} imported${skipped ? `, ${skipped} rows skipped` : ''}`
          : `✗ No lot codes imported${skipped ? ` (${skipped} rows skipped)` : ''}`,
        '',
        firstImported
          ? `First row: LotNumber="${firstImported.lotNumber}" | Tank="${firstImported.tankNumber}" | Date="${firstImported.date}" | Sugar="${firstImported.sugarType}"`
          : '(no data rows found)',
      ];
      if (newLots.length > 0) onUpdateLotCodes([...lotCodes, ...newLots]);
      alert(diagLines.join('\n'));
    };
    reader.readAsText(file);
    if (csvInputRef.current) csvInputRef.current.value = '';
  };

  const handleDownloadTemplate = () => {
    const headers = [
      'LotNumber','Date','SugarType','Category','ProductGroup','Silo',
      'CountryOfOrigin','TankNumber','Brix','PH','Color','Temperature',
      'Invert','Ash','Moisture','FlavourOdourOk','TesterName',
      'WeeklyVerification','Notes','BOLNumber','CustomerPO'
    ];
    const csvContent = headers.join(',') + '\n';
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'lot_code_template.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const updateForm = (patch: Partial<typeof EMPTY_FORM>) => {
    const next = { ...formData, ...patch };
    if ('date' in patch && patch.date) {
      next.julianDate = getJulianDay(patch.date);
    }
    next.lotNumber = generateLotCode(next);
    setFormData(next);
  };

  const openAdd = () => {
    setFormData({ ...EMPTY_FORM });
    setIsAdding(true);
  };

  const openEdit = (lc: LotCode) => {
    // Auto-fill Conv./Organic, Product Group, Silo and Load # from the lot NUMBER
    // when the record's own fields are blank — imported lots carry the info only
    // in the encoded lot number (HS-{sugar}{pg}{cat}{yy}{jjj}-{silo}{load}).
    const parsed = parseLotCode(lc.lotNumber);
    setFormData({
      lotNumber: cleanLotCode(lc.lotNumber), tankNumber: lc.tankNumber,
      date: lc.date || '', julianDate: lc.julianDate || '',
      // Conv./Organic, Silo, Load # and Product Group are auto-derived from the
      // encoded lot number when the record's own fields are blank. Product Group
      // prefers the corresponding shipment's product (most specific), then the
      // lot-code group segment (00=bulk/liquid, 10=tote, 50=bag).
      category: lc.category || parsed.category || '', productGroup: lc.productGroup || productGroupFromShipment(lc) || productGroupFromLotCode(parsed.pgCode, parsed.sugarType) || '',
      silo: lc.silo || parsed.silo || '', loadNumber: lc.loadNumber || parsed.loadNumber || '',
      railcar: !!lc.railcar || parsed.pgCode === 'RC',
      brix: lc.brix, ph: lc.ph, color: lc.color, temperature: lc.temperature,
      invert: lc.invert, ash: lc.ash || '', moisture: lc.moisture || '', flavourOdourOk: lc.flavourOdourOk,
      testerId: lc.testerId, testerName: lc.testerName,
      notes: lc.notes, weeklyVerification: lc.weeklyVerification, sugarType: lc.sugarType, countryOfOrigin: lc.countryOfOrigin || '',
      bolNumber: lc.bolNumber || '', customerPo: lc.customerPo || '',
      customerName: lc.customerName || '', qtyMt: lc.qtyMt || '', exitTime: lc.exitTime || '',
      arrivalTime: lc.arrivalTime || '', carrierName: lc.carrierName || '',
      trailerNumber: lc.trailerNumber || '', loaderName: lc.loaderName || '',
      loadedFrom: lc.loadedFrom || '', sugarUsed: lc.sugarUsed || '',
      tempLoadingBay: lc.tempLoadingBay || '', atmosphericTemp: lc.atmosphericTemp || '',
      colorConfirmedCoa: lc.colorConfirmedCoa || '', moistureConfirmedCoa: lc.moistureConfirmedCoa || '',
      sucrose: lc.sucrose || '', foreignMaterial: lc.foreignMaterial || '', sievingResults: lc.sievingResults || '',
      sugarLumpsGrams: lc.sugarLumpsGrams || '', initials: lc.initials || '',
    });
    setEditingLot(lc);
  };

  /** The shipment a BOL / PO links to — BOL (or transfer number) first, then PO. */
  const findLinkedShipment = (bol?: string, po?: string): Shipment | undefined => {
    const b = normRef(bol);
    return (b ? shipments.find(s => normRef(s.bol) === b) : undefined)
      || ((po || '').trim() ? shipments.find(s => poMatches(s.po, po)) : undefined);
  };
  /** A transfer referenced by its transfer number in the BOL or PO field. */
  const findLinkedTransfer = (bol?: string, po?: string): Transfer | undefined => {
    const refs = [normRef(bol), normRef(po)].filter(Boolean);
    return refs.length ? transfers.find(t => refs.includes(normRef(t.transferNumber))) : undefined;
  };

  // Auto-assign lot code to shipment when BOL/PO is filled
  const autoAssignToShipment = (lotNum: string, bolNumber: string, customerPo: string, countryOfOrigin: string) => {
    if (!bolNumber && !customerPo) return;
    // Find matching shipment by BOL or PO
    const match = findLinkedShipment(bolNumber, customerPo);
    if (match) {
      const currentLotNums = match.lotNumbers || (match.lotNumber ? [match.lotNumber] : []);
      // Whitespace-insensitive membership — a cleaned lot must not be appended a
      // second time alongside a legacy spaced copy of the same lot.
      if (!currentLotNums.some(l => sameLotCode(l, lotNum))) {
        const updatedLotNums = [...currentLotNums, lotNum];
        // Also update origin of goods from lot code country of origin
        const existingOrigins = match.originOfGoods ? match.originOfGoods.split(', ').filter(Boolean) : [];
        if (countryOfOrigin && !existingOrigins.includes(countryOfOrigin)) {
          existingOrigins.push(countryOfOrigin);
        }
        const updatedShipments = shipments.map(s =>
          s.id === match.id
            ? { ...s, lotNumbers: updatedLotNums, lotNumber: updatedLotNums[0] || '', originOfGoods: existingOrigins.join(', ') }
            : s
        );
        onUpdateShipments(updatedShipments);
      }
    }
  };

  const handleSave = () => {
    if (editingLot) {
      const updated = { ...editingLot, ...formData };
      onUpdateLotCodes(lotCodes.map(lc => lc.id === editingLot.id ? updated : lc));
      autoAssignToShipment(updated.lotNumber, updated.bolNumber, updated.customerPo, updated.countryOfOrigin);
      setEditingLot(null);
    } else {
      const newLot: LotCode = {
        ...formData,
        id: `LOT-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        createdAt: new Date().toISOString(),
      } as LotCode;
      onUpdateLotCodes([...lotCodes, newLot]);
      autoAssignToShipment(newLot.lotNumber, newLot.bolNumber, newLot.customerPo, newLot.countryOfOrigin);
      setIsAdding(false);
    }
  };

  const handleDelete = (id: string) => {
    onUpdateLotCodes(lotCodes.filter(lc => lc.id !== id));
  };

  const handleSelectShipment = (s: Shipment) => {
    setFormData({ ...formData, bolNumber: s.bol || '', customerPo: s.po || '' });
    setShowShipmentPicker(false);
  };
  pickerLatest.current = { shortProd, handleSelectShipment, handleSelectTransfer };

  const isOpen = isAdding || !!editingLot;
  const modalTitle = editingLot ? 'Edit Lot Code' : 'Add New Lot Code';

  const labExportSheets = (): SheetSpec[] => [{
    sheetName: 'Lot Code Testing Log',
    title: 'Hamilton Lab — Lot Code Testing Log',
    subtitle: `Generated ${new Date().toLocaleDateString()} | ${lotCodes.length} lot codes`,
    columns: [
      { header: 'Lot #', key: 'lotNumber' },
      { header: 'Date', key: 'date' },
      { header: 'BOL #', key: 'bolNumber' },
      { header: 'Tank #', key: 'tankNumber' },
      { header: 'Sugar Type', key: 'sugarType' },
      { header: 'Brix', key: 'brix', format: 'number' },
      { header: 'PH', key: 'ph', format: 'number' },
      { header: 'Color', key: 'color' },
      { header: 'Temp °C', key: 'temperature', format: 'number' },
      { header: 'Invert', key: 'invert' },
      { header: 'Flavour/Odour OK', key: 'flavourOdourOk' },
      { header: 'Tester', key: 'testerName' },
      { header: 'Notes', key: 'notes' },
      { header: 'Weekly Verification', key: 'weeklyVerification' },
    ],
    rows: filtered as any[],
  }];

  // Cell renderers used by both sugar-type column sets: '—' for empty values, and
  // a truncated note with a hover title.
  const dash = (v?: string) => v || '—';
  // QTY MT is filled from the invoice's Quantity (MT): shown to two decimals like
  // the invoice table. A non-numeric entry is shown as typed.
  const qtyMtCell = (v?: string | number) => {
    const raw = v == null ? '' : String(v).trim();
    if (!raw) return '—';
    const n = Number(raw.replace(/,/g, ''));
    return Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : raw;
  };
  const noteCell = (v?: string) => <span title={v} className="block max-w-[150px] truncate">{v || '—'}</span>;

  // The rendered column set for the selected sugar type. The Date column shows a
  // NORMALIZED date (toIsoDate) so every row reads the same format regardless of
  // how it was entered/imported. BOL # is added (not on the sheets) for linking.
  type LotCol = { key: string; label: string; render?: (lc: LotCode) => React.ReactNode; mono?: boolean; bold?: boolean; widthClass?: string };
  const columns: LotCol[] = filterSugarType === 'Granulated' ? [
    { key: 'date', label: 'Date', render: (lc) => dash(formatDisplayDate(lc.date)) },
    { key: 'customerPo', label: 'PO #', mono: true, render: (lc) => dash(lc.customerPo) },
    { key: 'bolNumber', label: 'BOL #', mono: true, render: (lc) => dash(lc.bolNumber || resolveLot?.(lc).bolNumber) },
    { key: 'customerName', label: 'Customer', render: (lc) => dash(lc.customerName || resolveLot?.(lc).customerName) },
    { key: 'qtyMt', label: 'QTY MT', render: (lc) => qtyMtCell(lc.qtyMt) },
    { key: 'exitTime', label: 'Exit Time', render: (lc) => dash(lc.exitTime) },
    { key: 'lotNumber', label: 'Lot #', mono: true, bold: true, widthClass: 'min-w-[120px]' },
    { key: 'loadedFrom', label: 'Loaded From', render: (lc) => dash(lc.loadedFrom) },
    { key: 'sugarUsed', label: 'Sugar Used', render: (lc) => dash(lc.sugarUsed) },
    { key: 'temperature', label: 'Temperature °C', render: (lc) => dash(lc.temperature) },
    { key: 'tempLoadingBay', label: 'Temperature at Loading Bay °C', render: (lc) => dash(lc.tempLoadingBay) },
    { key: 'atmosphericTemp', label: 'Atmospheric Temperature °C', render: (lc) => dash(lc.atmosphericTemp) },
    { key: 'moisture', label: 'Moisture %', render: (lc) => dash(lc.moisture) },
    { key: 'color', label: 'Color ICUMSA', render: (lc) => dash(lc.color) },
    { key: 'colorConfirmedCoa', label: 'Color Confirmed on COA %', render: (lc) => dash(lc.colorConfirmedCoa) },
    { key: 'invert', label: 'Invert %', render: (lc) => dash(lc.invert) },
    { key: 'moistureConfirmedCoa', label: 'Moisture Confirmed on COA %', render: (lc) => dash(lc.moistureConfirmedCoa) },
    { key: 'ash', label: 'Ash %', render: (lc) => dash(lc.ash) },
    { key: 'sucrose', label: 'Sucrose %', render: (lc) => dash(lc.sucrose) },
    { key: 'foreignMaterial', label: 'Foreign Material Identified Y/N', render: (lc) => dash(lc.foreignMaterial) },
    { key: 'initials', label: 'Initials', render: (lc) => dash(lc.initials) },
    { key: 'notes', label: 'Note', render: (lc) => noteCell(lc.notes) },
    { key: 'sievingResults', label: 'Sieving Results', render: (lc) => dash(lc.sievingResults) },
    { key: 'sugarLumpsGrams', label: 'Sugar Lumps (grams)', render: (lc) => dash(lc.sugarLumpsGrams) },
    { key: 'weeklyVerification', label: 'Weekly Verification', render: (lc) => dash(lc.weeklyVerification) },
  ] : [
    { key: 'date', label: 'Date', render: (lc) => dash(formatDisplayDate(lc.date)) },
    { key: 'customerName', label: 'Customer', render: (lc) => dash(lc.customerName || resolveLot?.(lc).customerName) },
    { key: 'customerPo', label: 'PO #', mono: true, render: (lc) => dash(lc.customerPo) },
    { key: 'bolNumber', label: 'BOL #', mono: true, render: (lc) => dash(lc.bolNumber || resolveLot?.(lc).bolNumber) },
    { key: 'qtyMt', label: 'QTY MT', render: (lc) => qtyMtCell(lc.qtyMt) },
    { key: 'arrivalTime', label: 'Arrival Time', render: (lc) => dash(lc.arrivalTime) },
    { key: 'exitTime', label: 'Exit Time', render: (lc) => dash(lc.exitTime) },
    { key: 'carrierName', label: 'Carrier Name', render: (lc) => dash(lc.carrierName) },
    { key: 'trailerNumber', label: 'Trailer #', render: (lc) => dash(lc.trailerNumber || resolveLot?.(lc).trailerNumber) },
    { key: 'loaderName', label: 'Loader Name', render: (lc) => dash(lc.loaderName) },
    { key: 'lotNumber', label: 'Lot #', mono: true, bold: true, widthClass: 'min-w-[120px]' },
    { key: 'tankNumber', label: 'Tank #', render: (lc) => dash(lc.tankNumber) },
    { key: 'brix', label: 'Brix', render: (lc) => dash(lc.brix) },
    { key: 'ph', label: 'PH', render: (lc) => dash(lc.ph) },
    { key: 'colorConfirmedCoa', label: 'Color Confirmed on COA %', render: (lc) => dash(lc.colorConfirmedCoa) },
    { key: 'color', label: 'Color ICUMSA', render: (lc) => dash(lc.color) },
    { key: 'temperature', label: 'Temperature °C', render: (lc) => dash(lc.temperature) },
    { key: 'invert', label: 'Invert', render: (lc) => dash(lc.invert) },
    { key: 'flavourOdourOk', label: 'Flavour/Odour OK', render: (lc) => dash(lc.flavourOdourOk) },
    { key: 'initials', label: 'Initials', render: (lc) => dash(lc.initials) },
    { key: 'notes', label: 'Note', render: (lc) => noteCell(lc.notes) },
    { key: 'weeklyVerification', label: 'Weekly Verification', render: (lc) => dash(lc.weeklyVerification) },
  ];

  // ── Column hide / reorder ────────────────────────────────────────────────
  // Persisted through the app-provided Firestore-synced stores (same mechanism
  // DataTable uses) with a localStorage fallback, keyed per sugar-type layout
  // (the Granulated and Liquid logs have different column sets).
  const colOrderStore = useContext(ColumnOrderContext);
  const colVisStore = useContext(ColumnVisibilityContext);
  const colTableKey = `labLotCodes:${filterSugarType === 'Granulated' ? 'granulated' : 'liquid'}`;
  const readLocalList = (prefix: string): string[] => {
    try {
      const raw = window.localStorage.getItem(prefix + colTableKey);
      const p = raw ? JSON.parse(raw) : [];
      return Array.isArray(p) ? p.filter((x: unknown): x is string => typeof x === 'string') : [];
    } catch { return []; }
  };
  // Local mirror so the table updates instantly even on the localStorage path.
  const [colPrefsBump, setColPrefsBump] = useState(0);
  const savedOrder = colOrderStore?.get(colTableKey) ?? readLocalList('dt-colorder:');
  const hiddenKeys = colVisStore?.get(colTableKey) ?? readLocalList('dt-colhidden:');
  const saveOrder = (keys: string[]) => {
    if (colOrderStore) colOrderStore.set(colTableKey, keys);
    else { try { window.localStorage.setItem('dt-colorder:' + colTableKey, JSON.stringify(keys)); } catch { /* ignore */ } }
    setColPrefsBump(b => b + 1);
  };
  const saveHidden = (keys: string[]) => {
    if (colVisStore) colVisStore.set(colTableKey, keys);
    else { try { window.localStorage.setItem('dt-colhidden:' + colTableKey, JSON.stringify(keys)); } catch { /* ignore */ } }
    setColPrefsBump(b => b + 1);
  };
  // Reconcile the saved order against the live column set: saved keys that still
  // exist first (in saved order), then any new columns in their natural spot.
  const orderedColumns = useMemo(() => {
    const byKey = new Map(columns.map(c => [c.key, c]));
    const out: LotCol[] = [];
    for (const k of savedOrder) { const c = byKey.get(k); if (c) { out.push(c); byKey.delete(k); } }
    for (const c of columns) if (byKey.has(c.key)) out.push(c);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterSugarType, savedOrder.join('|'), colPrefsBump]);
  const hiddenSet = new Set(hiddenKeys);
  const visibleColumns = orderedColumns.filter(c => !hiddenSet.has(c.key));
  const moveColumn = (key: string, dir: -1 | 1) => {
    const keys = orderedColumns.map(c => c.key);
    const i = keys.indexOf(key);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= keys.length) return;
    [keys[i], keys[j]] = [keys[j], keys[i]];
    saveOrder(keys);
  };
  const toggleColumn = (key: string) => {
    const next = hiddenSet.has(key) ? hiddenKeys.filter(k => k !== key) : [...hiddenKeys, key];
    // Never allow hiding EVERY column.
    if (next.length >= orderedColumns.length) return;
    saveHidden(next);
  };
  const [showColumnsMenu, setShowColumnsMenu] = useState(false);

  // Group the filtered lot codes into ISO weeks (newest first), like the Shipment
  // Schedule. Unparseable-date rows fall into an "undated" bucket at the bottom.
  const now = new Date();
  const currentIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const currentWeekKey = `${isoWeekYear(currentIso)}-W${String(getWeekNumber(currentIso)).padStart(2, '0')}`;
  const byWeek = new Map<string, LotCode[]>();
  for (const lc of filtered) {
    const wk = weekKeyOf(lc.date) || 'undated';
    (byWeek.get(wk) || byWeek.set(wk, []).get(wk)!).push(lc);
  }
  if (!searchQ && !byWeek.has(currentWeekKey)) byWeek.set(currentWeekKey, []); // always show the current week (except while searching)
  const weekKeys = Array.from(byWeek.keys()).sort((a, b) => {
    if (a === 'undated') return 1;
    if (b === 'undated') return -1;
    return b.localeCompare(a); // newest week first
  });
  // While searching, force every week open so matches in otherwise-collapsed
  // weeks are visible (empty weeks are hidden below, so no clutter).
  const isWeekExpanded = (key: string) => searchQ ? true : (key === currentWeekKey ? !expandedWeeks.has(`collapse-${key}`) : expandedWeeks.has(key));
  const toggleWeek = (key: string) => {
    setExpandedWeeks(prev => {
      const next = new Set(prev);
      const k = key === currentWeekKey ? `collapse-${key}` : key;
      if (next.has(k)) next.delete(k); else next.add(k);
      return next;
    });
  };
  const weekLabel = (key: string) => {
    if (key === 'undated') return 'Undated';
    const [y, w] = key.split('-W');
    return `Week ${parseInt(w, 10)} · ${y}`;
  };

  return (
    <div>
      <PageBanner
        icon={<FlaskConical size={18} />}
        title="Hamilton Lab"
        count={filtered.length}
        exportSheets={labExportSheets}
        exportFileName="Hamilton_Lab"
      >
        <input ref={csvInputRef} type="file" accept=".csv" onChange={handleCsvImport} className="hidden" />
        <button
          onClick={handleDownloadTemplate}
          className="px-4 py-2 text-[#E4E3E0] text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-white/10 transition-colors whitespace-nowrap"
        >
          <Download size={12} /> Template
        </button>
        <button
          onClick={() => csvInputRef.current?.click()}
          className="px-4 py-2 text-[#E4E3E0] text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-white/10 transition-colors whitespace-nowrap"
        >
          <Upload size={12} /> Import CSV
        </button>
        {onSyncLotCodes && (
          <button
            onClick={onSyncLotCodes}
            className="px-4 py-2 text-[#E4E3E0] text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-white/10 transition-colors whitespace-nowrap"
          >
            <FileText size={12} /> Sync Lot Codes
          </button>
        )}
        <button
          onClick={openAdd}
          className="px-4 py-2 bg-white/10 text-[#E4E3E0] text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-white/20 transition-colors whitespace-nowrap"
        >
          <Plus size={12} /> + Add Lot Code
        </button>
        <button
          onClick={() => setClearAllConfirm(true)}
          className="px-4 py-2 text-red-400 text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-red-500/20 transition-colors whitespace-nowrap"
        >
          <ShieldAlert size={12} /> Clear All
        </button>
      </PageBanner>
      <PageToolbar
        search={{ value: search, onChange: setSearch, placeholder: 'Search lot #, BOL, PO, customer, trailer…' }}
        filters={<ToolbarSelect label="Sugar Type" value={filterSugarType} onChange={setFilterSugarType} options={sugarTypes.map(st => ({ value: st.name, label: st.name }))} />}
        toolbarRight={<>
          {/* Column show/hide + reorder — persisted per sugar-type layout. */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowColumnsMenu(v => !v)}
              className="flex items-center gap-1.5 px-3 py-2 bg-white border border-[#141414] text-[10px] font-bold uppercase hover:bg-[#F5F5F5] transition-colors whitespace-nowrap"
              title="Show, hide and reorder columns"
            >
              <SlidersHorizontal size={12} /> Columns{hiddenKeys.length ? ` (${hiddenKeys.length} hidden)` : ''}
            </button>
            {showColumnsMenu && (
              <>
                {/* click-away backdrop */}
                <div className="fixed inset-0 z-[90]" onClick={() => setShowColumnsMenu(false)} />
                <div className="absolute right-0 top-full mt-1 z-[100] w-80 max-h-[420px] overflow-y-auto bg-white text-[#141414] border border-[#141414] shadow-[6px_6px_0px_0px_rgba(20,20,20,1)]">
                  <div className="sticky top-0 bg-[#141414] text-[#E4E3E0] px-3 py-2 flex items-center justify-between">
                    <span className="text-[10px] font-bold uppercase tracking-widest">Columns — {filterSugarType === 'Granulated' ? 'Granulated' : 'Liquid'} log</span>
                    <button
                      type="button"
                      onClick={() => { saveOrder([]); saveHidden([]); }}
                      className="flex items-center gap-1 text-[9px] font-bold uppercase opacity-70 hover:opacity-100"
                      title="Reset to the default order with every column shown"
                    >
                      <RotateCcw size={11} /> Reset
                    </button>
                  </div>
                  <div className="divide-y divide-[#141414]/10">
                    {orderedColumns.map((c, idx) => (
                      <div key={c.key} className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-[#F9F9F9]">
                        <input
                          type="checkbox"
                          checked={!hiddenSet.has(c.key)}
                          onChange={() => toggleColumn(c.key)}
                          className="w-3.5 h-3.5 cursor-pointer shrink-0"
                          title={hiddenSet.has(c.key) ? 'Show column' : 'Hide column'}
                        />
                        <span className={`flex-1 truncate ${hiddenSet.has(c.key) ? 'opacity-40 line-through' : ''}`}>{c.label}</span>
                        <button type="button" disabled={idx === 0} onClick={() => moveColumn(c.key, -1)} className="p-0.5 disabled:opacity-20 hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors" title="Move left"><ArrowUp size={12} /></button>
                        <button type="button" disabled={idx === orderedColumns.length - 1} onClick={() => moveColumn(c.key, 1)} className="p-0.5 disabled:opacity-20 hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors" title="Move right"><ArrowDown size={12} /></button>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </>}
      />
    <div className="p-6 space-y-4">

      {/* Lot Code Testing Log — grouped into ISO weeks (newest first) with
          expandable sections, mirroring the Shipment Schedule. The current week is
          green and expanded by default. Row click opens the edit modal. */}
      <div className="space-y-2">
        {weekKeys.map((key) => {
          const rows = (byWeek.get(key) || []).slice().sort((a, b) =>
            (toIsoDate(b.date) || '').localeCompare(toIsoDate(a.date) || '') ||
            (a.lotNumber || '').localeCompare(b.lotNumber || ''));
          const isCurrent = key === currentWeekKey;
          const expanded = isWeekExpanded(key);
          return (
            <div key={key} className={`bg-white border-2 overflow-hidden ${isCurrent ? 'border-emerald-500 shadow-[2px_2px_0px_0px_rgba(16,185,129,0.6)]' : 'border-[#141414] shadow-[2px_2px_0px_0px_rgba(20,20,20,1)]'}`}>
              <button
                onClick={() => toggleWeek(key)}
                className={`w-full px-3 py-2 flex justify-between items-center transition-colors ${isCurrent ? 'bg-emerald-600 text-white hover:bg-emerald-700' : 'bg-[#141414] text-[#E4E3E0] hover:bg-opacity-90'}`}
              >
                <span className="text-[10px] font-bold uppercase tracking-widest">
                  {weekLabel(key)}{isCurrent ? ' (Current Week)' : ''}
                  <span className="opacity-60 font-mono normal-case ml-2">· {rows.length}</span>
                </span>
                {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              <AnimatePresence initial={false}>
                {expanded && (
                  <motion.div initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} className="overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="bg-[#F5F5F5] text-[#141414] text-[10px] uppercase tracking-widest border-b border-[#141414]">
                            {onPreviewCoa && <th className="p-3 border-r border-[#141414]/10 w-12">COA</th>}
                            {visibleColumns.map((c) => (
                              <th key={c.key} className={`p-3 border-r border-[#141414]/10 ${c.widthClass || ''}`}>{c.label}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#141414]/10">
                          {rows.length === 0 ? (
                            <tr>
                              <td colSpan={visibleColumns.length + (onPreviewCoa ? 1 : 0)} className="p-6 text-center text-xs opacity-50 italic">No lot codes this week.</td>
                            </tr>
                          ) : rows.map((lc) => (
                            <tr key={lc.id} onClick={() => openEdit(lc)} className="hover:bg-[#F9F9F9] transition-colors cursor-pointer">
                              {onPreviewCoa && (
                                <td className="p-3 border-r border-[#141414]/10" onClick={(e) => e.stopPropagation()}>
                                  <button
                                    type="button"
                                    onClick={() => onPreviewCoa(lc)}
                                    className="p-1 text-blue-700 hover:bg-blue-600 hover:text-white transition-colors"
                                    title="Preview Certificate of Analysis for this lot"
                                  >
                                    <FileText size={13} />
                                  </button>
                                </td>
                              )}
                              {visibleColumns.map((c) => (
                                <td key={c.key} className={`p-3 text-xs border-r border-[#141414]/10 ${c.mono ? 'font-mono' : ''} ${c.bold ? 'font-bold' : ''}`}>
                                  {c.render ? c.render(lc) : ((lc as any)[c.key] ?? '—')}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          );
        })}
      </div>

      {/* Add / Edit Lot Code Modal */}
      <AnimatePresence>
        {isOpen && (
          <div className="fixed inset-0 z-[200] flex items-center-safe justify-center p-6 bg-[#141414]/40 backdrop-blur-sm overflow-y-auto">
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              className="bg-white border border-[#141414] shadow-[12px_12px_0px_0px_rgba(20,20,20,1)] max-w-2xl w-full overflow-hidden max-h-[90vh] overflow-y-auto"
            >
              <div className="bg-[#141414] text-[#E4E3E0] p-4 flex justify-between items-center">
                <h3 className="text-xs font-bold uppercase tracking-widest">{modalTitle}</h3>
                <button onClick={() => { setIsAdding(false); setEditingLot(null); }} className="hover:opacity-70"><X size={18} /></button>
              </div>
              <div className="p-6 space-y-4">
                {/* Auto-generated Lot Code preview */}
                <div className="bg-[#F5F5F5] border border-[#141414]/20 p-3 flex items-center justify-between">
                  <div>
                    <div className="text-[10px] uppercase font-bold opacity-50 mb-0.5">Generated Lot Code</div>
                    <div className="text-sm font-mono font-bold">{formData.lotNumber || '—'}</div>
                  </div>
                  <div className="text-[9px] opacity-40 text-right">HS-[Type][Group][Conv/Org][YY][JJJ]-[Silo][Load#]</div>
                </div>

                {/* BOL Number & Customer PO with Search button */}
                <div className="bg-blue-50 border border-blue-200 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] uppercase font-bold text-blue-800">Shipment Link</span>
                    <button
                      onClick={() => setShowShipmentPicker(true)}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-[10px] font-bold uppercase hover:bg-blue-700 transition-colors"
                    >
                      <Search size={11} /> Search Shipments / Transfers
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <label className="text-[10px] uppercase font-bold opacity-50">BOL Number</label>
                      <input type="text" value={formData.bolNumber}
                        onChange={(e) => setFormData({ ...formData, bolNumber: e.target.value })}
                        className="w-full bg-white border border-blue-300 p-2 text-sm focus:outline-none focus:border-blue-500" placeholder="e.g. BOL-12345" />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[10px] uppercase font-bold opacity-50">Customer PO #</label>
                      <input type="text" value={formData.customerPo}
                        onChange={(e) => setFormData({ ...formData, customerPo: e.target.value })}
                        className="w-full bg-white border border-blue-300 p-2 text-sm focus:outline-none focus:border-blue-500" placeholder="e.g. PO-67890" />
                    </div>
                  </div>
                  {(formData.bolNumber || formData.customerPo) && (() => {
                    const matched = findLinkedShipment(formData.bolNumber, formData.customerPo);
                    const matchedTransfer = matched ? undefined : findLinkedTransfer(formData.bolNumber, formData.customerPo);
                    if (matchedTransfer) return (
                      <div className="text-[10px] text-blue-700 bg-blue-100 border border-blue-200 px-2 py-1.5 flex items-center gap-2">
                        <span className="font-bold">Matched transfer:</span>
                        <span className="font-mono">{matchedTransfer.transferNumber}</span>
                        <span className="opacity-50">|</span>
                        <span>{matchedTransfer.from} → {matchedTransfer.to}</span>
                        <span className="opacity-50">|</span>
                        <span>{matchedTransfer.product}</span>
                        <span className="opacity-50">|</span>
                        <span>{matchedTransfer.shipmentDate}</span>
                      </div>
                    );
                    return matched ? (
                      <div className="text-[10px] text-blue-700 bg-blue-100 border border-blue-200 px-2 py-1.5 flex items-center gap-2">
                        <span className="font-bold">Matched:</span>
                        <span>{matched.customer}</span>
                        <span className="opacity-50">|</span>
                        <span>{matched.product}</span>
                        <span className="opacity-50">|</span>
                        <span className="font-mono">{matched.bol}</span>
                        <span className="opacity-50">|</span>
                        <span>{matched.date}</span>
                      </div>
                    ) : (
                      <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 px-2 py-1.5">
                        No matching shipment found — lot code will be saved but not auto-assigned
                      </div>
                    );
                  })()}
                </div>

                {/* Date row — stays at top in 3 cols */}
                <div className="grid grid-cols-3 gap-4">
                  <div className="space-y-1">
                    <label className="text-[10px] uppercase font-bold opacity-50">Date</label>
                    <input type="date" value={formData.date}
                      onChange={(e) => updateForm({ date: e.target.value })}
                      className="w-full bg-[#F5F5F5] border border-[#141414] p-2 text-sm focus:outline-none" />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] uppercase font-bold opacity-50">Julian Date</label>
                    <div className="bg-[#F5F5F5] border border-[#141414]/20 p-2 text-sm font-mono font-bold">{formData.julianDate || '—'}</div>
                    <p className="text-[9px] opacity-40">Auto-calculated from date</p>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[10px] uppercase font-bold opacity-50">Sugar Type</label>
                    <select value={formData.sugarType}
                      onChange={(e) => updateForm({ sugarType: e.target.value })}
                      className="w-full bg-[#F5F5F5] border border-[#141414] p-2 text-sm focus:outline-none">
                      <option value="">— Select —</option>
                      {sugarTypes.map(st => <option key={st.id} value={st.name}>{st.name}</option>)}
                    </select>
                  </div>
                </div>

                {/* Two-column table layout for remaining fields */}
                <table className="w-full border-collapse border border-[#141414]/20">
                  <thead>
                    <tr className="bg-[#F5F5F5] text-[10px] uppercase tracking-widest font-bold border-b border-[#141414]/20">
                      <th className="p-2 text-left border-r border-[#141414]/10 w-1/4">Field</th>
                      <th className="p-2 text-left border-r border-[#141414]/10 w-1/4">Value</th>
                      <th className="p-2 text-left border-r border-[#141414]/10 w-1/4">Field</th>
                      <th className="p-2 text-left w-1/4">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Conventional / Organic</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <select value={formData.category} onChange={(e) => updateForm({ category: e.target.value as 'Conventional' | 'Organic' | '' })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none">
                          <option value="">— Select —</option>
                          <option value="Conventional">Conventional</option>
                          <option value="Organic">Organic</option>
                        </select>
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Product Group</td>
                      <td className="p-1.5">
                        <select value={formData.productGroup} onChange={(e) => updateForm({ productGroup: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none">
                          <option value="">— Select —</option>
                          {productGroups.map(pg => <option key={pg.id} value={pg.name}>{pg.name}</option>)}
                        </select>
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Silo</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <select value={formData.silo} onChange={(e) => updateForm({ silo: e.target.value as 'East' | 'West' | 'North' | 'South' | '' })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none">
                          <option value="">— Select —</option>
                          <option value="East">East</option>
                          <option value="West">West</option>
                          <option value="North">North</option>
                          <option value="South">South</option>
                        </select>
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Load #</td>
                      <td className="p-1.5">
                        <input type="text" value={formData.loadNumber} onChange={(e) => updateForm({ loadNumber: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 1" />
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Country of Origin</td>
                      <td className="p-1.5">
                        <input type="text" value={formData.countryOfOrigin} onChange={(e) => updateForm({ countryOfOrigin: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. Brazil" />
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-l border-r border-[#141414]/10">Railcar</td>
                      <td className="p-1.5">
                        <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
                          <input type="checkbox" checked={!!formData.railcar} onChange={(e) => updateForm({ railcar: e.target.checked })}
                            className="w-4 h-4 accent-[#141414]" />
                          <span className="opacity-60">Use "RC" in place of group</span>
                        </label>
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Tank #</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <input type="text" value={formData.tankNumber} onChange={(e) => setFormData({ ...formData, tankNumber: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="Enter tank number" />
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Brix</td>
                      <td className="p-1.5">
                        <input type="text" value={formData.brix} onChange={(e) => setFormData({ ...formData, brix: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 99.9" />
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">PH</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <input type="text" value={formData.ph} onChange={(e) => setFormData({ ...formData, ph: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 7.0" />
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Color</td>
                      <td className="p-1.5">
                        <input type="text" value={formData.color} onChange={(e) => setFormData({ ...formData, color: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 45" />
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Temperature °C</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <input type="text" value={formData.temperature} onChange={(e) => setFormData({ ...formData, temperature: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 25" />
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Invert</td>
                      <td className="p-1.5">
                        <input type="text" value={formData.invert} onChange={(e) => setFormData({ ...formData, invert: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 0.04" />
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Ash</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <input type="text" value={formData.ash} onChange={(e) => setFormData({ ...formData, ash: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 0.02" />
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Moisture</td>
                      <td className="p-1.5">
                        <input type="text" value={formData.moisture} onChange={(e) => setFormData({ ...formData, moisture: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="e.g. 0.03" />
                      </td>
                    </tr>
                    <tr className="border-b border-[#141414]/10">
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Flavour/Odour OK</td>
                      <td className="p-1.5 border-r border-[#141414]/10">
                        <select value={formData.flavourOdourOk} onChange={(e) => setFormData({ ...formData, flavourOdourOk: e.target.value as 'Yes' | 'No' | '' })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none">
                          <option value="">— Select —</option>
                          <option value="Yes">Yes</option>
                          <option value="No">No</option>
                        </select>
                      </td>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Tester</td>
                      <td className="p-1.5">
                        <select value={formData.testerId}
                          onChange={(e) => { const person = people.find(p => p.id === e.target.value); setFormData({ ...formData, testerId: e.target.value, testerName: person?.name || '' }); }}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none">
                          <option value="">— Select Tester —</option>
                          {qaPeople.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                      </td>
                    </tr>
                    <tr>
                      <td className="p-2 text-[10px] uppercase font-bold opacity-60 border-r border-[#141414]/10">Weekly Verification</td>
                      <td className="p-1.5" colSpan={3}>
                        <input type="text" value={formData.weeklyVerification} onChange={(e) => setFormData({ ...formData, weeklyVerification: e.target.value })}
                          className="w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none" placeholder="Verification notes" />
                      </td>
                    </tr>
                  </tbody>
                </table>
                {/* Loading-log fields — the extra columns from the Liquid Loads /
                    Granulated Loads sheets, surfaced by sugar type. These feed the
                    matching sugar-type table column set. */}
                {(() => {
                  const liquidFields: [string, string][] = [
                    ['customerName', 'Customer'], ['qtyMt', 'QTY MT'],
                    ['arrivalTime', 'Arrival Time'], ['exitTime', 'Exit Time'],
                    ['carrierName', 'Carrier Name'], ['trailerNumber', 'Trailer #'],
                    ['loaderName', 'Loader Name'], ['colorConfirmedCoa', 'Color Confirmed on COA %'],
                    ['initials', 'Initials'],
                  ];
                  const granulatedFields: [string, string][] = [
                    ['customerName', 'Customer'], ['qtyMt', 'QTY MT'], ['exitTime', 'Exit Time'],
                    ['loadedFrom', 'Loaded From'], ['sugarUsed', 'Sugar Used'],
                    ['tempLoadingBay', 'Temperature at Loading Bay °C'],
                    ['atmosphericTemp', 'Atmospheric Temperature °C'],
                    ['colorConfirmedCoa', 'Color Confirmed on COA %'],
                    ['moistureConfirmedCoa', 'Moisture Confirmed on COA %'],
                    ['sucrose', 'Sucrose %'], ['foreignMaterial', 'Foreign Material Identified Y/N'],
                    ['sievingResults', 'Sieving Results'], ['sugarLumpsGrams', 'Sugar Lumps (grams)'],
                    ['initials', 'Initials'],
                  ];
                  const isGranulated = formData.sugarType === 'Granulated';
                  const fields = isGranulated ? granulatedFields : liquidFields;
                  return (
                    <div className="border border-[#141414]/20 p-3 space-y-3">
                      <div className="text-[10px] uppercase font-bold opacity-60">{isGranulated ? 'Granulated' : 'Liquid'} Loading Log</div>
                      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                        {fields.map(([key, label]) => {
                          const val = ((formData as any)[key] || '') as string;
                          const set = (v: string) => setFormData({ ...formData, [key]: v });
                          const cls = "w-full bg-[#F5F5F5] border border-[#141414] p-1.5 text-sm focus:outline-none";
                          // Keep a stored value that isn't in the current option list
                          // selectable (imported names/carriers no longer on record).
                          const fallback = (list: string[]) => val && !list.includes(val) ? <option value={val}>{val}</option> : null;
                          let control: React.ReactNode;
                          if (key === 'customerName') {
                            control = (
                              <select value={val} onChange={(e) => set(e.target.value)} className={cls}>
                                <option value="">— Select Customer —</option>
                                {customerNames.map(n => <option key={n} value={n}>{n}</option>)}
                                {fallback(customerNames)}
                              </select>
                            );
                          } else if (key === 'carrierName') {
                            control = (
                              <select value={val} onChange={(e) => set(e.target.value)} className={cls}>
                                <option value="">— Select Carrier —</option>
                                {carrierNames.map(n => <option key={n} value={n}>{n}</option>)}
                                {fallback(carrierNames)}
                              </select>
                            );
                          } else if (key === 'arrivalTime' || key === 'exitTime') {
                            control = <input type="time" value={val} onChange={(e) => set(e.target.value)} className={cls} />;
                          } else if (key === 'loaderName') {
                            const names = opsQaPeople.map(p => p.name);
                            control = (
                              <select value={val} onChange={(e) => set(e.target.value)} className={cls}>
                                <option value="">— Select Loader —</option>
                                {names.map(n => <option key={n} value={n}>{n}</option>)}
                                {fallback(names)}
                              </select>
                            );
                          } else if (key === 'initials') {
                            control = (
                              <select value={val} onChange={(e) => set(e.target.value)} className={cls}>
                                <option value="">— Select —</option>
                                {initialsOptions.map(([ini, name]) => <option key={ini} value={ini}>{ini} — {name}</option>)}
                                {val && !initialsOptions.some(([ini]) => ini === val) ? <option value={val}>{val}</option> : null}
                              </select>
                            );
                          } else {
                            control = <input type="text" value={val} onChange={(e) => set(e.target.value)} className={cls} />;
                          }
                          return (
                            <div key={key} className="space-y-1">
                              <label className="text-[10px] uppercase font-bold opacity-50">{label}</label>
                              {control}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                <div className="space-y-1">
                  <label className="text-[10px] uppercase font-bold opacity-50">Notes</label>
                  <textarea value={formData.notes} onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-2 text-sm focus:outline-none min-h-[80px] resize-y" placeholder="Additional notes..." />
                </div>
                <div className="flex gap-4 pt-4">
                  {editingLot && (
                    <button
                      onClick={() => {
                        if (!editingLot) return;
                        if (window.confirm(`Delete lot code "${editingLot.lotNumber}"? This cannot be undone.`)) {
                          handleDelete(editingLot.id);
                          setEditingLot(null);
                        }
                      }}
                      className="px-6 py-4 border border-red-500 text-red-600 font-bold text-xs uppercase flex items-center gap-2 hover:bg-red-500 hover:text-white transition-colors"
                    >
                      <Trash2 size={14} /> Delete
                    </button>
                  )}
                  <button onClick={handleSave} disabled={!formData.lotNumber || formData.lotNumber.includes('?')}
                    className="flex-1 py-4 bg-[#141414] text-[#E4E3E0] font-bold text-xs uppercase hover:bg-opacity-80 transition-colors disabled:opacity-50">
                    {editingLot ? 'Save Changes' : 'Add Lot Code'}
                  </button>
                  <button onClick={() => { setIsAdding(false); setEditingLot(null); }}
                    className="flex-1 py-4 border border-[#141414] font-bold text-xs uppercase hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors">
                    Cancel
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Shipment Search Picker Modal */}
      <AnimatePresence>
        {showShipmentPicker && (
          <ShipmentTransferPicker
            shipments={pickerShipments}
            transfers={transfers}
            shortProd={pickerShortProd}
            onSelectShipment={pickerSelectShipment}
            onSelectTransfer={pickerSelectTransfer}
            onClose={pickerClose}
          />
        )}
      </AnimatePresence>

      {/* Clear All Confirmation */}
      <AnimatePresence>
        {clearAllConfirm && (
          <div className="fixed inset-0 z-[300] flex items-center-safe justify-center p-6 bg-[#141414]/60 backdrop-blur-sm overflow-y-auto">
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              className="bg-white border border-[#141414] shadow-[12px_12px_0px_0px_rgba(20,20,20,1)] max-w-sm w-full overflow-hidden"
            >
              <div className="bg-red-600 text-white p-4 flex items-center gap-3">
                <ShieldAlert size={20} />
                <h3 className="text-xs font-bold uppercase tracking-widest">Clear All Lot Codes</h3>
              </div>
              <div className="p-6 space-y-4">
                <p className="text-sm">This will permanently delete all <span className="font-bold">{lotCodes.length}</span> lot code records. This cannot be undone.</p>
                <div className="flex gap-4">
                  <button
                    onClick={() => { onUpdateLotCodes([]); setClearAllConfirm(false); }}
                    className="flex-1 py-3 bg-red-600 text-white text-xs font-bold uppercase hover:bg-red-700 transition-colors"
                  >
                    Yes, Delete All
                  </button>
                  <button
                    onClick={() => setClearAllConfirm(false)}
                    className="flex-1 py-3 border border-[#141414] text-xs font-bold uppercase hover:bg-[#F5F5F5] transition-colors"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
    </div>
  );
}

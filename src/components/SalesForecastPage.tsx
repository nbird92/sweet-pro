import React, { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { itasNamesOf } from '../utils/customerItas';
import { isQaProductActive } from '../utils/productActive';
import {
  X,
  Edit2,
  Trash2,
  Eraser,
  Plus,
  ChevronDown,
  Save,
  Lock,
  Eye,
  BarChart3,
  Search,
  ArrowUpDown,
  TrendingUp,
  Download,
  Upload,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import PageBanner from './PageBanner';
import DataTable from './DataTable';
import type { SheetSpec } from '../utils/exportExcel';
import type {
  FiscalYear,
  FiscalPeriod,
  Customer,
  CustomerForecast,
  CustomerForecastLine,
  ForecastEntry,
  QAProduct,
  SKU,
  Location,
  Invoice,
  Order,
  Shipment,
  TollingFee,
} from '../types';

// ─── Props ──────────────────────────────────────────────────────────────────

interface SalesForecastPageProps {
  fiscalYears: FiscalYear[];
  customers: Customer[];
  customerForecasts: CustomerForecast[];
  onUpdateCustomerForecasts: (forecasts: CustomerForecast[]) => void;
  qaProducts: QAProduct[];
  skus: SKU[];
  locations: Location[];
  invoices: Invoice[];
  orders: Order[];
  shipments: Shipment[];
  tollingFees: TollingFee[];
  /** Renders a catalog product name as its SHORT form via the app's naming-formula
   *  engine (App.tsx owns it, along with the formulas/sugarTypes/productGroups it
   *  needs). Without this the product tables can only print the raw stored string,
   *  which is the long "Product Description", not the short code shown elsewhere. */
  productToShortform?: (name: string | undefined) => string;
  /** The app's FULL product resolver (App.tsx resolveProduct): resolves any name
   *  form — shortform codes ("GC100", "LC325X"), long descriptions, naming-formula
   *  renderings — to the catalog SKU/QA record. Required for real matching here:
   *  raw SKU names are just the format ("Bulk"/"Bag"/"Tote"), so name equality
   *  alone can never identify a product. */
  resolveCatalogProduct?: (name: string) => { sku: SKU | null; qa: QAProduct | null };
  /** The app's line-item resolver (App.tsx lineItemToShortform): a line's
   *  productKey / exact dropdown label -> that specific QA product's shortform. */
  lineItemToShortform?: (item: { productKey?: string; productDisplayName?: string; productName: string }) => string;
  /** 'sales' (default) shows the customer forecast, tolling and period views;
   *  'production' shows the product forecast, product-group rollup and
   *  packaging material requirements (the Production Forecast page). */
  view?: 'sales' | 'production';
}

// ─── Constants ──────────────────────────────────────────────────────────────

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const WEEK_LABELS = Array.from({ length: 52 }, (_, i) => `Wk ${i + 1}`);

const TODAY = new Date();
const TODAY_ISO = TODAY.toISOString().slice(0, 10);

// ─── Helpers ────────────────────────────────────────────────────────────────

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Return the fiscal period index (0-11) that contains a given date string (YYYY-MM-DD). */
function periodIndexForDate(dateStr: string, periods: FiscalPeriod[]): number {
  for (const p of periods) {
    if (dateStr >= p.startDate && dateStr <= p.endDate) {
      return p.periodNumber - 1;
    }
  }
  return -1;
}

/** Return the week index (0-51) of a date within a fiscal year. */
function weekIndexForDate(dateStr: string, fyStart: string): number {
  const d = new Date(dateStr);
  const start = new Date(fyStart);
  const diff = d.getTime() - start.getTime();
  const week = Math.floor(diff / (7 * 24 * 60 * 60 * 1000));
  return Math.max(0, Math.min(51, week));
}

/** Check whether a fiscal period has ended (i.e. its endDate is before today). */
function isPeriodPast(period: FiscalPeriod): boolean {
  return period.endDate < TODAY_ISO;
}

/** Check whether a week (by index) has passed within a fiscal year. */
function isWeekPast(weekIndex: number, fyStart: string): boolean {
  const start = new Date(fyStart);
  const weekEnd = new Date(start.getTime() + (weekIndex + 1) * 7 * 24 * 60 * 60 * 1000);
  return weekEnd < TODAY;
}

/** Determine if budget is locked for an entire fiscal year. */
function isBudgetLockedForYear(fy: FiscalYear): boolean {
  return fy.budgetLockDate <= TODAY_ISO;
}

/** Determine if budget is locked for a specific period (checks quarter-level lock). */
function isBudgetLockedForPeriod(periodIndex: number, fy: FiscalYear): boolean {
  if (isBudgetLockedForYear(fy)) return true;
  // Determine which quarter this period belongs to
  const period = fy.periods[periodIndex];
  if (!period) return false;
  for (const q of fy.quarters) {
    if (period.startDate >= q.startDate && period.endDate <= q.endDate) {
      return q.budgetLockDate <= TODAY_ISO;
    }
  }
  return false;
}

/** Determine if budget is locked for a specific week index. */
function isBudgetLockedForWeek(weekIndex: number, fy: FiscalYear): boolean {
  if (isBudgetLockedForYear(fy)) return true;
  const start = new Date(fy.startDate);
  const weekStart = new Date(start.getTime() + weekIndex * 7 * 24 * 60 * 60 * 1000);
  const weekStartISO = weekStart.toISOString().slice(0, 10);
  for (const q of fy.quarters) {
    if (weekStartISO >= q.startDate && weekStartISO <= q.endDate) {
      return q.budgetLockDate <= TODAY_ISO;
    }
  }
  return false;
}

// ─── Component ──────────────────────────────────────────────────────────────

export default function SalesForecastPage({
  fiscalYears,
  customers,
  customerForecasts,
  onUpdateCustomerForecasts,
  qaProducts,
  skus,
  locations,
  invoices,
  orders,
  shipments,
  resolveCatalogProduct,
  lineItemToShortform,
  tollingFees,
  productToShortform,
  view = 'sales',
}: SalesForecastPageProps) {
  const isProduction = view === 'production';
  // ── Top Controls ────────────────────────────────────────────────────────
  const [selectedFiscalYearId, setSelectedFiscalYearId] = useState<string>(
    fiscalYears.length > 0 ? fiscalYears[0].id : ''
  );
  const [forecastType, setForecastType] = useState<'Forecast' | 'Budget'>('Forecast');
  const [timeFrame, setTimeFrame] = useState<'Annual' | 'Quarterly' | 'Monthly'>('Annual');
  const [timeFrameQuarter, setTimeFrameQuarter] = useState(0); // 0-3
  const [timeFrameMonth, setTimeFrameMonth] = useState(0);     // 0-11

  // ── Search & Sort ───────────────────────────────────────────────────────
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerSort, setCustomerSort] = useState<{ key: string; dir: 'asc' | 'desc' }>({ key: '', dir: 'asc' });
  const [productSearch, setProductSearch] = useState('');
  const [productSort, setProductSort] = useState<{ key: string; dir: 'asc' | 'desc' }>({ key: '', dir: 'asc' });

  const toggleCustomerSort = (key: string) => {
    setCustomerSort(prev => prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });
  };
  const toggleProductSort = (key: string) => {
    setProductSort(prev => prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });
  };

  // ── Modals ──────────────────────────────────────────────────────────────
  const [customerModalOpen, setCustomerModalOpen] = useState(false);
  const [editingCustomerId, setEditingCustomerId] = useState<string | null>(null);
  const [productViewModalOpen, setProductViewModalOpen] = useState(false);
  const [viewingProduct, setViewingProduct] = useState<{ productName: string; location: string } | null>(null);
  const [viewingMaterial, setViewingMaterial] = useState<{ key: string; materialName: string; unit: string } | null>(null);
  const [productViewMode, setProductViewMode] = useState<'Monthly' | 'Weekly'>('Monthly');

  // ── Modal state for customer forecast editing ───────────────────────────
  const [modalViewMode, setModalViewMode] = useState<'Monthly' | 'Weekly'>('Monthly');
  const [modalLines, setModalLines] = useState<CustomerForecastLine[]>([]);
  // Units shown / edited: MT volume, or Margin / MT (CAD).
  const [modalUnits, setModalUnits] = useState<'MT' | 'Margin'>('MT');
  const [tableUnits, setTableUnits] = useState<'MT' | 'Margin'>('MT');
  const [addProductDropdownOpen, setAddProductDropdownOpen] = useState(false);
  const [addProductSearch, setAddProductSearch] = useState('');
  const [addProductLocation, setAddProductLocation] = useState('');
  // Year switcher inside the editor: lines as loaded (to detect unsaved edits)
  // and the customer to reopen once the newly picked fiscal year is active.
  const modalLoadedLinesRef = useRef<string>('[]');
  const [reopenCustomerId, setReopenCustomerId] = useState<string | null>(null);

  // ── Period aggregation view state ────────────────────────────────────────
  const [periodAggregateMode, setPeriodAggregateMode] = useState<'Customer' | 'Product'>('Customer');
  const [periodViewMode, setPeriodViewMode] = useState<'Monthly' | 'Weekly'>('Monthly');

  const selectedFY = useMemo(
    () => fiscalYears.find((fy) => fy.id === selectedFiscalYearId) ?? null,
    [fiscalYears, selectedFiscalYearId]
  );

  const typeLabel = forecastType === 'Forecast' ? 'Forecast' : 'Budget';

  // ── Build forecasts for all customers (merging existing + empty) ────────
  const mergedForecasts = useMemo(() => {
    if (!selectedFY) return [];
    return customers.map((cust) => {
      const existing = customerForecasts.find(
        (cf) =>
          cf.customerId === cust.id &&
          cf.fiscalYearId === selectedFY.id &&
          cf.type === forecastType
      );
      if (existing) return existing;
      // Create empty placeholder
      return {
        id: generateId('CF'),
        customerId: cust.id,
        customerNumber: cust.customerNumber ?? '',
        customerName: cust.name,
        location: cust.defaultLocation,
        fiscalYearId: selectedFY.id,
        type: forecastType,
        viewMode: 'Monthly' as const,
        lines: [] as CustomerForecastLine[],
        annualForecast: 0,
      } satisfies CustomerForecast;
    });
  }, [customers, customerForecasts, selectedFY, forecastType]);

  // ── Actuals computation ─────────────────────────────────────────────────

  /** Resolve a location string (display name, id, or location code) to the
   *  canonical location DISPLAY name. Deliberately NO prefix matching — a bare
   *  "Hamilton" is NOT folded into "Hamilton (Ferguson)" or "Hamilton (Sherman)",
   *  which would attribute volume to the wrong plant. Falls back to the trimmed
   *  input when no location record matches. */
  const resolveLocName = useCallback(
    (loc?: string): string => {
      const raw = (loc || '').trim();
      if (!raw) return '';
      const n = raw.toLowerCase();
      const found =
        locations.find((l) => l.name === raw) ||
        locations.find((l) => l.id === raw) ||
        locations.find((l) => (l.locationCode || '').trim().toLowerCase() === n) ||
        locations.find((l) => (l.name || '').trim().toLowerCase() === n);
      return found?.name ?? raw;
    },
    [locations]
  );

  /** Canonical lowercase location KEY so an invoice's location and a forecast
   *  line's location compare equal regardless of stored form. */
  const locCanon = useCallback(
    (loc?: string) => resolveLocName(loc).trim().toLowerCase(),
    [resolveLocName]
  );

  // ── Catalog resolution ──────────────────────────────────────────────────
  // The product tables used to gate on byte-exact SKU.name membership, which
  // silently dropped (a) every QA-only product — liquids are frequently QA-only,
  // which is why Liquid never appeared — and (b) anything differing only by case
  // or stray whitespace. Resolve against BOTH catalogs, case/whitespace-tolerant.
  const catalogIndex = useMemo(() => {
    const norm = (s?: string) => (s || '').trim().toLowerCase();
    const bySku = new Map<string, SKU>();
    const byQa = new Map<string, QAProduct>();
    for (const s of skus) if (s.name) bySku.set(norm(s.name), s);
    for (const q of qaProducts) if (q.skuName) byQa.set(norm(q.skuName), q);
    // SHORTFORM index: forecast lines frequently store the short code ("LC325",
    // "GC100") rather than the catalog's stored name, and the exact-name lookup
    // alone silently dropped every such line from the product tables (which is
    // why only literally-named products like MOL / 1000kg GC100 appeared).
    const byShortSku = new Map<string, SKU>();
    const byShortQa = new Map<string, QAProduct>();
    if (productToShortform) {
      for (const s of skus) {
        const sf = norm(productToShortform(s.name));
        if (sf && sf !== norm(s.name) && !byShortSku.has(sf)) byShortSku.set(sf, s);
      }
      for (const q of qaProducts) {
        const sf = norm(productToShortform(q.skuName));
        if (sf && sf !== norm(q.skuName) && !byShortQa.has(sf)) byShortQa.set(sf, q);
      }
    }
    return { norm, bySku, byQa, byShortSku, byShortQa };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skus, qaProducts, productToShortform]);

  // Memoized per-name resolution cache — resolveCatalogProduct walks naming
  // formulas, so each unique name resolves once per catalog change.
  const resolveCache = useMemo(
    () => new Map<string, { sku: SKU | null; qa: QAProduct | null } | null>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [skus, qaProducts, resolveCatalogProduct]
  );
  const catalogEntry = useCallback(
    (productName: string): { sku: SKU | null; qa: QAProduct | null } | null => {
      const n = catalogIndex.norm(productName);
      if (!n) return null;
      const hit = resolveCache.get(n);
      if (hit !== undefined) return hit;
      let out: { sku: SKU | null; qa: QAProduct | null } | null = null;
      // The app's full resolver FIRST — it disambiguates properly (SKU names are
      // format-only, so the exact-name maps below collide on "Bulk"/"Tote").
      if (resolveCatalogProduct) {
        const r = resolveCatalogProduct(productName);
        if (r && (r.sku || r.qa)) out = { sku: r.sku || null, qa: r.qa || null };
      }
      if (!out) {
        const sku = catalogIndex.bySku.get(n) || catalogIndex.byShortSku.get(n) || null;
        const qa = catalogIndex.byQa.get(n) || catalogIndex.byShortQa.get(n) || null;
        if (sku || qa) out = { sku, qa };
      }
      resolveCache.set(n, out);
      return out;
    },
    [catalogIndex, resolveCache, resolveCatalogProduct]
  );

  /** Canonical product identity for a raw product name: resolve to the catalog
   *  SKU/QA name so naming variants ("GC45", "GC 45", differing case or stray
   *  whitespace) that refer to the same product collapse to ONE identity. Names
   *  with no catalog match keep their own trimmed form. Used as the product
   *  dimension of BOTH the actuals key and the auto-populate dedup key, so a
   *  product's forecast row and its historical actuals always land on one row
   *  instead of splitting into a separate row per name spelling. */
  const canonProduct = useCallback(
    (name?: string): string => {
      const raw = (name || '').trim();
      if (!raw) return '';
      const hit = catalogEntry(raw);
      if (!hit) return raw;
      // Canonical identity is the SHORTFORM ("GC100", "LC325") — unique per real
      // product. Raw SKU/QA names are format-only ("Bulk"/"Tote"), so using them
      // here collapsed every bulk product into one identity.
      const sf = productToShortform ? (productToShortform(raw) || '').trim() : '';
      return sf || hit.sku?.name || hit.qa?.skuName || raw;
    },
    [catalogEntry, productToShortform]
  );

  /** Canonical customer key — trims and lowercases so an invoice's customer string
   *  and a customer record's name compare equal despite stray case/whitespace,
   *  keeping actuals attributed to (and forecasts rebuilt for) the right customer. */
  const custKey = useCallback((name?: string) => (name || '').trim().toLowerCase(), []);

  /** True only for invoices that represent a REAL purchase the customer kept.
   *  Cancelled, Credit/return, Void, Draft, Proforma and Refund invoices are NOT
   *  products the customer actually bought — counting them is exactly what seeded
   *  phantom rows into the forecast — so both the actuals overlay and Auto-Populate
   *  ignore them. Also honours the business's short cancel tokens (x / cxl / dnl),
   *  matching the app's own cancel vocabulary (see googleOrderSheetSync). */
  const isCountableInvoice = useCallback((inv: Invoice) => {
    const s = (inv.status || '').trim().toLowerCase();
    if (s === 'x' || s === 'cxl' || s === 'dnl') return false;
    return !/cancel|credit|void|draft|proforma|refund|return/.test(s);
  }, []);

  /** True for shipments that actually moved product — a Cancelled/Void shipment is
   *  not a real sale and must not seed a forecast row. */
  const isCountableShipment = useCallback((s: Shipment) => {
    const st = (s.status || '').trim().toLowerCase();
    if (st === 'x' || st === 'cxl' || st === 'dnl') return false;
    return !/cancel|void/.test(st);
  }, []);

  /** A location that exists in the catalog and is explicitly inactive. Used to
   *  block ADDING a new forecast line at a closed plant. Historical rows already
   *  stored at an inactive plant still render — this only gates new manual adds.
   *  Fails open on a blank/unrecognised location. */
  const isInactiveLoc = useCallback(
    (loc?: string) => {
      const n = (loc || '').trim().toLowerCase();
      if (!n) return false;
      return locations.some(
        (l) =>
          l.active === false &&
          ((l.name || '').trim().toLowerCase() === n || (l.locationCode || '').trim().toLowerCase() === n)
      );
    },
    [locations]
  );

  /** The location an invoice line's actuals belong to. Mirrors EXACTLY how an
   *  auto-generated forecast line is located (see the historical-basis builder):
   *  the invoice's own location, then the product's catalog location, then the
   *  customer's default — so an invoice's actual lands under the SAME location
   *  key as the forecast row it should fill. */
  const actualsLocation = (customerName: string, productName: string, invLocation?: string): string => {
    if (invLocation && invLocation.trim()) return invLocation;
    // Resolve the catalog/default fallback through catalogEntry (the app's real
    // resolver) — identical to how the auto-populate line builder locates a
    // blank-location row — so the actuals key and the forecast row land on the
    // same location when the source transaction carried none. (Almost every
    // invoice stores NO location, so this fallback is the common path.)
    const hit = catalogEntry(productName);
    const cust = customers.find((c) => custKey(c.name) === custKey(customerName));
    return hit?.qa?.location || hit?.sku?.location || cust?.defaultLocation || '';
  };

  /** Add an invoice's actual MT to `map` under
   *  `${customer}|${productName}|${locationKey}|${idx}`.
   *  Emits one entry PER LINE ITEM when the invoice has them: forecast lines are
   *  keyed on the individual product name, but Invoice.product is a COMMA-JOINED
   *  display string for any multi-product order — so keying the actuals on it
   *  meant the lookup never matched and the grid showed zero actuals against a
   *  real forecast. Falls back to the headline product for legacy/imported
   *  invoices that carry no line items.
   *
   *  The location dimension is REQUIRED: a customer can forecast the same product
   *  at several plants (e.g. Hamilton Ferguson AND Hamilton Sherman). Without it,
   *  every location row for that product showed the SAME actuals — the identical
   *  sales appeared under both plants, which is physically impossible. */
  /** The REAL product name of a transaction line item. Catalog SKU/QA names are
   *  format-only ("Bulk", "Bag", "Tote") and shared by many products — the
   *  molasses SKU is literally named "Bulk" — so resolving the bare productName
   *  picked whichever "Bulk" record came first (MOL) and planted phantom molasses
   *  sales/forecasts on customers who never bought any. Lines record the actual
   *  pick as productDisplayName (e.g. "Conventional Bulk Granulated 100") with
   *  productKey (the QA id); prefer those. A bare format word with nothing better
   *  returns '' — it is unidentifiable, and guessing invents a product. */
  const lineProductName = (li: { productName?: string; productDisplayName?: string; productKey?: string }): string => {
    const name = (li.productName || '').trim();
    const disp = (li.productDisplayName || '').trim();
    const formatOnly = (s: string) => /^(bulk|bag|bags|bagged|tote|totes|liquid|packaged)$/i.test(s);
    // PRECISE first: the line's own product id (QA id), then its exact
    // dropdown label → that specific QA product's shortform. Resolving the
    // display NAME goes through the catalog SKU, and variants that share a SKU
    // (bulk liquid LC100 / LC325) collapsed onto whichever QA came first —
    // Chapmans' "Conventional Bulk Liquid Sucrose 100" lines landed on LC325.
    // productName '' keeps the resolver from falling back to a free-text guess.
    if (lineItemToShortform && (li.productKey || disp)) {
      const sf = (lineItemToShortform({ productKey: li.productKey, productDisplayName: disp || undefined, productName: '' }) || '').trim();
      if (sf && !formatOnly(sf)) return sf;
    }
    if (disp && !formatOnly(disp)) return disp;
    if (name && !formatOnly(name)) return name;
    if (li.productKey) {
      const qa = qaProducts.find(q => q.id === li.productKey);
      const sku = qa ? skus.find(s => s.id === qa.skuId) : skus.find(s => s.id === li.productKey);
      const longForm = ((qa as any)?.productLongForm || (sku as any)?.productLongForm || '').trim();
      if (longForm && !formatOnly(longForm)) return longForm;
    }
    return '';
  };

  const addInvoiceActuals = (map: Map<string, number>, inv: Invoice, idx: number) => {
    if (inv.lineItems?.length) {
      for (const li of inv.lineItems) {
        const pn = lineProductName(li);
        if (!pn || !(li.totalWeight > 0)) continue; // ignore zero/negative/unidentifiable lines
        const loc = locCanon(actualsLocation(inv.customer, pn, inv.location));
        const k = `${custKey(inv.customer)}|${canonProduct(pn)}|${loc}|${idx}`;
        map.set(k, (map.get(k) ?? 0) + li.totalWeight);
      }
    } else if (inv.qty > 0 && inv.product && !inv.product.includes(',')) {
      // Only a SINGLE product name. inv.product on a mixed load is a comma-joined
      // display string ("GC100, LC170") that is not a real product — keying
      // historical actuals under it invents a phantom the customer never bought
      // and hides the real per-product history. Such invoices are counted only
      // through their line items above.
      const loc = locCanon(actualsLocation(inv.customer, inv.product, inv.location));
      const k = `${custKey(inv.customer)}|${canonProduct(inv.product)}|${loc}|${idx}`;
      map.set(k, (map.get(k) ?? 0) + inv.qty);
    }
  };

  /** Build a map: `${customerName}|${productName}|${locationKey}|${periodIndex}` -> actual MT */
  const actualsMap = useMemo(() => {
    if (!selectedFY) return new Map<string, number>();
    const map = new Map<string, number>();
    for (const inv of invoices) {
      if (!isCountableInvoice(inv)) continue;
      const invDate = inv.date;
      if (!invDate) continue;
      if (invDate < selectedFY.startDate || invDate > selectedFY.endDate) continue;
      const pIdx = periodIndexForDate(invDate, selectedFY.periods);
      if (pIdx < 0) continue;
      addInvoiceActuals(map, inv, pIdx);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoices, selectedFY, locCanon, canonProduct, custKey, isCountableInvoice, qaProducts, skus, customers]);

  /** The current fiscal month's index (0-11) in the selected FY, or -1. */
  const currentPeriodIdx = useMemo(() => {
    if (!selectedFY) return -1;
    return selectedFY.periods.findIndex(p => TODAY_ISO >= p.startDate && TODAY_ISO <= p.endDate);
  }, [selectedFY]);

  /** Current fiscal month's days: total, and how many are left AFTER today
   *  (today counts as done — its invoices are in Sales MTD). The remaining
   *  forecast is the month's forecast × fractionLeft (pro rata). */
  const currentMonthDaySplit = useMemo(() => {
    const p = selectedFY && currentPeriodIdx >= 0 ? selectedFY.periods[currentPeriodIdx] : undefined;
    if (!p) return { totalDays: 0, daysLeft: 0, fractionLeft: 0 };
    const day = (iso: string) => Math.round(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000);
    const totalDays = day(p.endDate) - day(p.startDate) + 1;
    const daysLeft = Math.max(0, day(p.endDate) - day(TODAY_ISO));
    return { totalDays, daysLeft, fractionLeft: totalDays > 0 ? daysLeft / totalDays : 0 };
  }, [selectedFY, currentPeriodIdx]);

  /** Open ORDERS (not cancelled, not yet invoiced) shipping in the current
   *  fiscal month: `${customer}|${product}|${location}` -> MT. Shown as the
   *  current month's Orders column in the forecast editor. */
  const currentMonthOrdersMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!selectedFY || currentPeriodIdx < 0) return map;
    const period = selectedFY.periods[currentPeriodIdx];
    const invoicedBols = new Set(invoices
      .filter(i => i.status !== 'Cancelled' && i.status !== 'Credit')
      .map(i => (i.bolNumber || '').trim().toUpperCase()).filter(Boolean));
    for (const o of orders) {
      if (!o.customer) continue;
      const st = (o.status || '').trim().toLowerCase();
      if (st === 'x' || st === 'cxl' || st === 'dnl' || /cancel|void/.test(st)) continue;
      const bol = (o.bolNumber || '').trim().toUpperCase();
      if (bol && invoicedBols.has(bol)) continue;
      const d = o.shipmentDate || o.date;
      if (!d || d < period.startDate || d > period.endDate) continue;
      for (const li of o.lineItems || []) {
        const pn = lineProductName(li);
        if (!pn || !(li.totalWeight > 0)) continue;
        const loc = locCanon(actualsLocation(o.customer, pn, o.location));
        const k = `${custKey(o.customer)}|${canonProduct(pn)}|${loc}`;
        map.set(k, (map.get(k) ?? 0) + li.totalWeight);
      }
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders, invoices, selectedFY, currentPeriodIdx, locCanon, canonProduct, custKey, qaProducts, skus, customers]);

  /** Same for weekly */
  const weeklyActualsMap = useMemo(() => {
    if (!selectedFY) return new Map<string, number>();
    const map = new Map<string, number>();
    for (const inv of invoices) {
      if (!isCountableInvoice(inv)) continue;
      const invDate = inv.date;
      if (!invDate) continue;
      if (invDate < selectedFY.startDate || invDate > selectedFY.endDate) continue;
      const wIdx = weekIndexForDate(invDate, selectedFY.startDate);
      addInvoiceActuals(map, inv, wIdx);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoices, selectedFY, locCanon, canonProduct, custKey, isCountableInvoice, qaProducts, skus, customers]);

  /** Product group for a forecast line — falls back to the QA record so QA-only
   *  products land in their real group instead of 'Ungrouped'. */
  const groupOf = useCallback(
    (productName: string): string => {
      const hit = catalogEntry(productName);
      if (!hit) return 'Ungrouped';
      const qa = hit.qa || (hit.sku ? qaProducts.find(q => q.skuId === hit.sku!.id) : null) || null;
      return qa?.productGroup || hit.sku?.productGroup || 'Ungrouped';
    },
    [catalogEntry, qaProducts]
  );

  /** Short-form product name for display, matching every other page. */
  const displayProduct = useCallback(
    (name: string) => (productToShortform ? productToShortform(name) : name) || name,
    [productToShortform]
  );

  // ── Product Forecast Table data ─────────────────────────────────────────
  // FORWARD-LOOKING ONLY: a forecast is future demand, so entries in periods
  // that have already elapsed (whose values the grid replaces with actuals) do
  // not count. Only the current period onward is summed.
  const futurePeriodFrom = useCallback((isWeekly: boolean): number => {
    if (!selectedFY) return 0;
    if (TODAY_ISO < selectedFY.startDate) return 0;                       // whole FY is ahead
    if (TODAY_ISO > selectedFY.endDate) return Number.MAX_SAFE_INTEGER;   // whole FY is history
    const idx = isWeekly ? weekIndexForDate(TODAY_ISO, selectedFY.startDate) : periodIndexForDate(TODAY_ISO, selectedFY.periods);
    return idx < 0 ? 0 : idx;
  }, [selectedFY]);

  const productForecastRows = useMemo(() => {
    const map = new Map<string, { productName: string; location: string; annual: number }>();
    for (const cf of mergedForecasts) {
      const fromIdx = futurePeriodFrom((cf.viewMode || 'Monthly') === 'Weekly');
      for (const line of cf.lines) {
        // Include anything resolvable in EITHER catalog (SKU or QA product).
        if (!catalogEntry(line.productName)) continue;
        // Future forecasts never include volume at a closed plant.
        if (isInactiveLoc(line.location)) continue;
        // Canonical (shortform) identity so name variants merge onto one row.
        const cName = canonProduct(line.productName);
        const key = `${cName}|${line.location}`;
        const existing = map.get(key);
        const lineTotal = line.entries.reduce((s, e) => s + (e.periodIndex >= fromIdx ? e.value : 0), 0);
        if (existing) {
          existing.annual += lineTotal;
        } else {
          map.set(key, { productName: cName, location: line.location, annual: lineTotal });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.productName.localeCompare(b.productName));
  }, [mergedForecasts, catalogEntry, canonProduct, isInactiveLoc, futurePeriodFrom]);

  // ── Forecast by Product Group (rollup of the product rows) ──────────────
  // Rolls up by group AND location: the rollup used to key on group alone, which
  // collapsed Sherman, Ferguson and Vancouver into a single undifferentiated number.
  const productGroupForecastRows = useMemo(() => {
    const map = new Map<string, {
      group: string; location: string; annual: number; products: Map<string, number>;
    }>();
    for (const row of productForecastRows) {
      const g = groupOf(row.productName) || 'Ungrouped';
      const key = `${g}|${row.location}`;
      const cur = map.get(key) || { group: g, location: row.location, annual: 0, products: new Map<string, number>() };
      cur.annual += row.annual;
      cur.products.set(row.productName, (cur.products.get(row.productName) || 0) + row.annual);
      map.set(key, cur);
    }
    return Array.from(map.values())
      .map(g => ({
        group: g.group,
        location: g.location,
        annual: g.annual,
        products: Array.from(g.products.entries()).map(([productName, annual]) => ({ productName, annual })).sort((a, b) => b.annual - a.annual),
      }))
      .sort((a, b) => b.annual - a.annual);
  }, [productForecastRows, groupOf]);

  // ── Tolling Forecast: forecast MT × the tolling fee for its product group +
  //    location (+ tax), for the selected fiscal year. Projects future tolling
  //    revenue from the customer forecasts. Aggregated by product group + location
  //    (the granularity tolling fees are set at). ──────────────────────────────
  const tollingForecastRows = useMemo(() => {
    const norm = (s?: string) => (s || '').trim().toLowerCase();
    // EXACT group+location match ONLY — a group-only fallback used to invent
    // tolling rows for combos that have no fee configured (e.g. Refined Totes
    // at Vancouver (Pacific Blends)). No fee in the Tolling Fees table means
    // the volume is NOT tolled here and must not appear in the forecast.
    const feeFor = (group?: string, location?: string): TollingFee | undefined =>
      tollingFees.find(t => norm(t.productGroup) === norm(group) && norm(t.location) === norm(location));
    const map = new Map<string, { group: string; location: string; mt: number; fee: TollingFee }>();
    for (const cf of mergedForecasts) {
      const fromIdx = futurePeriodFrom((cf.viewMode || 'Monthly') === 'Weekly');
      for (const line of cf.lines) {
        const hit = catalogEntry(line.productName);
        if (!hit) continue;
        if (isInactiveLoc(line.location)) continue; // no tolling forecast at closed plants
        // Fee resolution, in order:
        //   1. the product's own group at the line's location;
        //   2. via the BOM: the product's linked BULK SUGAR's group — first at
        //      the line's location, then at the bulk sugar's own plant (a
        //      packaged tote is tolled as the bulk granulated it's made from).
        // No matching fee anywhere → the line is excluded entirely.
        const g = groupOf(line.productName);
        const qa = hit.qa || (hit.sku ? qaProducts.find(q => q.skuId === hit.sku!.id) : null);
        const bulkParent = qa?.bulkSugarQaId ? qaProducts.find(p => p.id === qa.bulkSugarQaId) : undefined;
        const candidates: Array<{ g: string; loc: string }> = [
          { g, loc: line.location },
          ...(bulkParent ? [
            { g: bulkParent.productGroup, loc: line.location },
            ...(bulkParent.location ? [{ g: bulkParent.productGroup, loc: bulkParent.location }] : []),
          ] : []),
        ];
        let fee: TollingFee | undefined; let feeG = g; let feeLoc = line.location;
        for (const c of candidates) {
          const f = feeFor(c.g, c.loc);
          if (f) { fee = f; feeG = c.g; feeLoc = c.loc; break; }
        }
        if (!fee) continue;
        const key = `${norm(feeG)}|${norm(feeLoc)}`;
        // Forward-looking only — elapsed periods are history, not forecast.
        const mt = line.entries.reduce((s, e) => s + (e.periodIndex >= fromIdx ? e.value : 0), 0);
        const cur = map.get(key) || { group: fee.productGroup, location: fee.location, mt: 0, fee };
        cur.mt += mt;
        map.set(key, cur);
      }
    }
    return Array.from(map.values()).map(r => {
      const rate = r.fee.amountPerMt || 0;
      const taxRate = r.fee.taxRate || 0;
      const net = r.mt * rate;
      const tax = net * (taxRate / 100);
      return { group: r.group, location: r.location, mt: r.mt, rate, net, tax, total: net + tax, currency: r.fee.currency || '' };
    }).sort((a, b) => b.total - a.total);
  }, [mergedForecasts, skus, qaProducts, tollingFees, catalogEntry, groupOf, isInactiveLoc, futurePeriodFrom]);

  // ── Packaging material needs from forecast (BOM × forecast units) ──────────
  // For each forecast product, convert forecast MT → selling units via the QA
  // product's net weight, then multiply each Bill-of-Materials line's per-unit
  // quantity (grossed up by its shrinkage %). Aggregated by material.
  // Resolve a forecast product to the QA product carrying its Bill of Materials.
  const bomQaFor = useCallback((productName: string): QAProduct | null => {
    const row = { productName };
      // Resolve the forecast product (a shortform like "GC20B") through the app's
      // catalog resolver; raw QA names are format-only ("Bag"/"Tote"), so name
      // matching never found the BOM. Fall back to any BOM-bearing QA product
      // that shares the same shortform.
      const pn = (row.productName || '').trim().toLowerCase();
      const hit = catalogEntry(row.productName);
      const sfOf = (q: QAProduct) => (q.productCode && hit?.sku?.productCode && q.productCode === hit.sku.productCode) || (!!hit?.sku && q.skuId === hit.sku.id) ? pn : '';
      const qa = (hit?.qa && (hit.qa.billOfMaterials || []).length ? hit.qa : null)
        || qaProducts.find(q => (q.billOfMaterials || []).length && (q.id === hit?.qa?.id || sfOf(q) === pn))
        || hit?.qa || null;
    return qa;
  }, [catalogEntry, qaProducts]);

  const packagingNeeds = useMemo(() => {
    const map = new Map<string, { materialName: string; materialCode: string; category: string; unit: string; supplier: string; qty: number }>();
    let skippedNoWeight = 0;
    for (const row of productForecastRows) {
      const qa = bomQaFor(row.productName);
      const bom = qa?.billOfMaterials || [];
      const netKg = qa?.netWeightKg || 0;
      if (!bom.length) continue;
      if (netKg <= 0) { skippedNoWeight++; continue; }
      const units = (row.annual * 1000) / netKg; // forecast MT → kg → selling units
      for (const item of bom) {
        const per = (item.quantity || 0) * (1 + (item.shrinkage || 0) / 100);
        if (per <= 0) continue;
        const key = `${(item.materialName || '').trim().toLowerCase()}|${(item.unit || '').trim().toLowerCase()}`;
        const cur = map.get(key) || { materialName: item.materialName || '(unnamed)', materialCode: item.materialCode || '', category: item.category || '', unit: item.unit || '', supplier: item.supplier || '', qty: 0 };
        cur.qty += units * per;
        map.set(key, cur);
      }
    }
    return { rows: Array.from(map.values()).sort((a, b) => b.qty - a.qty), skippedNoWeight };
  }, [productForecastRows, bomQaFor]);

  // ── Packaging material view modal data (per product, per period) ──
  const materialViewData = useMemo(() => {
    if (!viewingMaterial || !selectedFY) return [] as { customerName: string; values: number[] }[];
    const count = productViewMode === 'Monthly' ? 12 : 52;
    const byProduct = new Map<string, number[]>();
    for (const cf of mergedForecasts) {
      const lineWeekly = (cf.viewMode || 'Monthly') === 'Weekly';
      for (const line of cf.lines) {
        if (isInactiveLoc(line.location)) continue;
        const qa = bomQaFor(line.productName);
        const netKg = qa?.netWeightKg || 0;
        if (!qa || netKg <= 0) continue;
        const per = (qa.billOfMaterials || [])
          .filter(it => `${(it.materialName || '').trim().toLowerCase()}|${(it.unit || '').trim().toLowerCase()}` === viewingMaterial.key)
          .reduce((t, it) => t + (it.quantity || 0) * (1 + (it.shrinkage || 0) / 100), 0);
        if (per <= 0) continue;
        const label = `${canonProduct(line.productName)} (${line.location})`;
        const values = byProduct.get(label) || new Array(count).fill(0) as number[];
        for (const e of line.entries) {
          // Map the line's own period grid onto the selected view.
          let idx = e.periodIndex;
          if (lineWeekly && count === 12) idx = Math.min(11, Math.floor(e.periodIndex * 12 / 52));
          else if (!lineWeekly && count === 52) {
            const q = (e.value * 1000 / netKg) * per * 12 / 52;
            for (let w = Math.floor(e.periodIndex * 52 / 12); w < Math.floor((e.periodIndex + 1) * 52 / 12); w++) values[w] += q;
            continue;
          }
          if (idx >= 0 && idx < count) values[idx] += (e.value * 1000 / netKg) * per;
        }
        byProduct.set(label, values);
      }
    }
    return Array.from(byProduct.entries()).map(([customerName, values]) => ({ customerName, values })).sort((a, b) => a.customerName.localeCompare(b.customerName));
  }, [viewingMaterial, selectedFY, productViewMode, mergedForecasts, isInactiveLoc, bomQaFor, canonProduct]);

  // ── Product view modal data ─────────────────────────────────────────────
  const productViewData = useMemo(() => {
    if (!viewingProduct || !selectedFY) return [] as { customerName: string; values: number[] }[];
    const count = productViewMode === 'Monthly' ? 12 : 52;
    const rows: { customerName: string; values: number[] }[] = [];
    for (const cf of mergedForecasts) {
      for (const line of cf.lines) {
        if (line.productName === viewingProduct.productName && line.location === viewingProduct.location) {
          const values = new Array(count).fill(0) as number[];
          for (const e of line.entries) {
            if (e.periodIndex >= 0 && e.periodIndex < count) {
              values[e.periodIndex] += e.value;
            }
          }
          rows.push({ customerName: cf.customerName, values });
        }
      }
    }
    return rows;
  }, [viewingProduct, mergedForecasts, selectedFY, productViewMode]);

  // ── Period aggregation view data ────────────────────────────────────────
  const periodAggregateData = useMemo(() => {
    if (!selectedFY) return [];
    const count = periodViewMode === 'Monthly' ? 12 : 52;

    if (periodAggregateMode === 'Customer') {
      // Aggregate by customer: sum all their product lines per period
      return mergedForecasts.map(cf => {
        const values = new Array(count).fill(0) as number[];
        for (const line of cf.lines) {
          for (const entry of line.entries) {
            if (entry.periodIndex >= 0 && entry.periodIndex < count) {
              values[entry.periodIndex] += entry.value;
            }
          }
        }
        const total = values.reduce((s, v) => s + v, 0);
        return { name: cf.customerName, values, total };
      });
    } else {
      // Aggregate by product: sum across all customers for each product.
      // Resolve line names through catalogEntry (exact OR shortform) so
      // shortform-named lines aren't silently dropped; skip closed plants.
      const productMap = new Map<string, number[]>();

      for (const cf of mergedForecasts) {
        for (const line of cf.lines) {
          const hit = catalogEntry(line.productName);
          if (!hit) continue;
          if (isInactiveLoc(line.location)) continue;
          const cname = hit.sku?.name || hit.qa?.skuName || line.productName;
          let values = productMap.get(cname);
          if (!values) { values = new Array(count).fill(0) as number[]; productMap.set(cname, values); }
          for (const entry of line.entries) {
            if (entry.periodIndex >= 0 && entry.periodIndex < count) {
              values[entry.periodIndex] += entry.value;
            }
          }
        }
      }

      return Array.from(productMap.entries())
        .map(([name, values]) => ({
          name,
          values,
          total: values.reduce((s, v) => s + v, 0)
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
  }, [mergedForecasts, periodAggregateMode, periodViewMode, selectedFY, skus, catalogEntry, isInactiveLoc]);

  // ── Handlers ────────────────────────────────────────────────────────────

  /** Merge forecast lines that refer to the SAME product+location (after
   *  canonicalisation) into a single line, summing their per-period entries. Two
   *  lines for one product+plant are a data error — Add Product added a second, or
   *  an earlier auto-populate left a variant-named twin — and collapsing them is
   *  what guarantees exactly one row per product+location. Keeps the first line's
   *  id and product label; returns fresh clones so callers can seed edit state. */
  const dedupeLines = useCallback(
    (lines: CustomerForecastLine[]): CustomerForecastLine[] => {
      const byKey = new Map<string, CustomerForecastLine>();
      const order: string[] = [];
      for (const line of lines) {
        const key = `${canonProduct(line.productName)}||${locCanon(line.location)}`;
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, { ...line, entries: line.entries.map((e) => ({ ...e })) });
          order.push(key);
        } else {
          const merged = new Map<number, number>();
          for (const e of existing.entries) merged.set(e.periodIndex, (merged.get(e.periodIndex) ?? 0) + e.value);
          for (const e of line.entries) merged.set(e.periodIndex, (merged.get(e.periodIndex) ?? 0) + e.value);
          existing.entries = [...merged.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([periodIndex, value]) => ({ periodIndex, value }));
          // Keep the first row's margins; fill gaps from the duplicate.
          const mm = new Map<number, number>((existing.marginEntries || []).map((e) => [e.periodIndex, e.value]));
          for (const e of line.marginEntries || []) if (!mm.has(e.periodIndex)) mm.set(e.periodIndex, e.value);
          if (mm.size) existing.marginEntries = [...mm.entries()].sort((a, b) => a[0] - b[0]).map(([periodIndex, value]) => ({ periodIndex, value }));
        }
      }
      return order.map((k) => byKey.get(k)!);
    },
    [canonProduct, locCanon]
  );

  const openCustomerModal = useCallback(
    (customerId: string) => {
      const cf = mergedForecasts.find((f) => f.customerId === customerId);
      if (!cf) return;
      setEditingCustomerId(customerId);
      setModalViewMode(cf.viewMode || 'Monthly');
      // Collapse any pre-existing duplicate rows the moment the modal opens, so the
      // operator sees one row per product+location even for legacy data.
      const lines = dedupeLines(cf.lines);
      // Surface ALL historical sales — including at inactive locations: any
      // product+location this customer invoiced in the fiscal year that has no
      // forecast row yet gets an empty line, so its actual cells render in the
      // grid instead of the history being invisible.
      if (selectedFY) {
        const covered = new Set(lines.map((l) => `${canonProduct(l.productName)}||${locCanon(l.location)}`));
        for (const inv of invoices) {
          if (!isCountableInvoice(inv)) continue;
          if (custKey(inv.customer) !== custKey(cf.customerName)) continue;
          if (!inv.date || inv.date < selectedFY.startDate || inv.date > selectedFY.endDate) continue;
          const items = inv.lineItems?.length
            ? inv.lineItems.filter((li) => li.totalWeight > 0).map((li) => lineProductName(li)).filter(Boolean)
            : (inv.qty > 0 && inv.product && !inv.product.includes(',') ? [inv.product] : []);
          for (const productName of items) {
            // Guard against fuzzy misresolution: a generic line name must not
            // seed a molasses row unless it actually says so.
            if (canonProduct(productName).toUpperCase() === 'MOL' && !/\bmol/i.test(productName)) continue;
            const location = actualsLocation(inv.customer, productName, inv.location);
            const key = `${canonProduct(productName)}||${locCanon(location)}`;
            if (covered.has(key)) continue;
            covered.add(key);
            lines.push({ id: generateId('CFL'), productName, location, entries: [] });
          }
        }
      }
      setModalLines(lines);
      modalLoadedLinesRef.current = JSON.stringify(lines);
      setCustomerModalOpen(true);
    },
    [mergedForecasts, dedupeLines, selectedFY, invoices, isCountableInvoice, custKey, canonProduct, locCanon, actualsLocation]
  );

  // Year dropdown in the editor: switch the page's fiscal year, then reopen the
  // SAME customer once that year's forecasts are active. Unsaved edits to the
  // current year are confirmed first (switching discards them).
  const switchModalYear = (fyId: string) => {
    if (!editingCustomerId || fyId === selectedFiscalYearId) return;
    if (JSON.stringify(modalLines) !== modalLoadedLinesRef.current
      && !confirm(`Discard unsaved ${typeLabel.toLowerCase()} changes for ${selectedFY?.name || 'this year'}?`)) return;
    setReopenCustomerId(editingCustomerId);
    setSelectedFiscalYearId(fyId);
  };
  useEffect(() => {
    if (!reopenCustomerId || selectedFY?.id !== selectedFiscalYearId) return;
    openCustomerModal(reopenCustomerId);
    setReopenCustomerId(null);
  }, [reopenCustomerId, selectedFY, selectedFiscalYearId, openCustomerModal]);

  const handleDeleteForecast = useCallback(
    (customerId: string) => {
      if (!confirm(`Delete all ${typeLabel.toLowerCase()} data for this customer?`)) return;
      const updated = customerForecasts.filter(
        (cf) =>
          !(cf.customerId === customerId && cf.fiscalYearId === selectedFiscalYearId && cf.type === forecastType)
      );
      onUpdateCustomerForecasts(updated);
    },
    [customerForecasts, selectedFiscalYearId, forecastType, typeLabel, onUpdateCustomerForecasts]
  );

  /** Clear Forecast — empties every product row for the customer being edited but
   *  KEEPS the forecast record (unlike Delete). A quick way to wipe phantom/stale
   *  rows and start fresh. Persists immediately and clears the open editor. */
  const handleClearForecast = useCallback(() => {
    if (!editingCustomerId || !selectedFY) return;
    if (!confirm(`Clear all ${typeLabel.toLowerCase()} product rows for this customer? The customer stays, but every product line is removed.`)) return;
    const cust = customers.find((c) => c.id === editingCustomerId);
    const idx = customerForecasts.findIndex(
      (cf) => cf.customerId === editingCustomerId && cf.fiscalYearId === selectedFY.id && cf.type === forecastType
    );
    const cleared: CustomerForecast = {
      id: idx >= 0 ? customerForecasts[idx].id : generateId('CF'),
      customerId: editingCustomerId,
      customerNumber: cust?.customerNumber ?? '',
      customerName: cust?.name ?? '',
      location: cust?.defaultLocation ?? '',
      fiscalYearId: selectedFY.id,
      type: forecastType,
      viewMode: modalViewMode,
      lines: [],
      annualForecast: 0,
    };
    const updated = [...customerForecasts];
    if (idx >= 0) updated[idx] = cleared; else updated.push(cleared);
    onUpdateCustomerForecasts(updated);
    setModalLines([]);
  }, [editingCustomerId, selectedFY, customers, customerForecasts, forecastType, typeLabel, modalViewMode, onUpdateCustomerForecasts]);

  const handleSaveCustomerForecast = useCallback(() => {
    if (!editingCustomerId || !selectedFY) return;
    const cust = customers.find((c) => c.id === editingCustomerId);
    if (!cust) return;

    // Collapse duplicate product+location rows on the way out too, so a manual
    // edit session can never persist two rows for the same product+plant.
    const savedLines = dedupeLines(modalLines);
    const annualForecast = savedLines.reduce(
      (sum, line) => sum + line.entries.reduce((s, e) => s + e.value, 0),
      0
    );

    const newForecast: CustomerForecast = {
      id: customerForecasts.find(
        (cf) =>
          cf.customerId === editingCustomerId &&
          cf.fiscalYearId === selectedFY.id &&
          cf.type === forecastType
      )?.id ?? generateId('CF'),
      customerId: editingCustomerId,
      customerNumber: cust.customerNumber ?? '',
      customerName: cust.name,
      location: cust.defaultLocation,
      fiscalYearId: selectedFY.id,
      type: forecastType,
      viewMode: modalViewMode,
      lines: savedLines,
      annualForecast,
    };

    // Replace or add
    const idx = customerForecasts.findIndex(
      (cf) =>
        cf.customerId === editingCustomerId &&
        cf.fiscalYearId === selectedFY.id &&
        cf.type === forecastType
    );
    const updated = [...customerForecasts];
    if (idx >= 0) {
      updated[idx] = newForecast;
    } else {
      updated.push(newForecast);
    }
    onUpdateCustomerForecasts(updated);
    setCustomerModalOpen(false);
    setEditingCustomerId(null);
  }, [
    editingCustomerId,
    selectedFY,
    customers,
    customerForecasts,
    forecastType,
    modalViewMode,
    modalLines,
    dedupeLines,
    onUpdateCustomerForecasts,
  ]);

  const handleAddProductLine = useCallback(
    (productName: string, location: string) => {
      // A new forecast line cannot be created at a closed plant.
      if (isInactiveLoc(location)) return;
      const key = `${canonProduct(productName)}||${locCanon(location)}`;
      setModalLines((prev) => {
        // Don't add a second row for a product+location that's already present —
        // that is exactly the duplicate the customer complained about.
        if (prev.some((l) => `${canonProduct(l.productName)}||${locCanon(l.location)}` === key)) {
          return prev;
        }
        return [...prev, { id: generateId('CFL'), productName, location, entries: [] }];
      });
      setAddProductDropdownOpen(false);
      setAddProductSearch('');
      setAddProductLocation('');
    },
    [canonProduct, locCanon, isInactiveLoc]
  );

  /** Which fiscal PERIOD (month, 0-11) a week index (0-51) falls in. */
  const weekMonthIdx = useCallback((w: number): number => {
    if (!selectedFY) return -1;
    const start = new Date(selectedFY.startDate);
    const d = new Date(start.getTime() + w * 7 * 24 * 60 * 60 * 1000);
    return periodIndexForDate(d.toISOString().slice(0, 10), selectedFY.periods);
  }, [selectedFY]);

  /** Switch the modal's Monthly ⇄ Weekly view, CONVERTING the entered values so
   *  the other granularity isn't blank: each month's forecast divides evenly
   *  across its weeks, and weekly values sum back into their month. */
  const switchModalViewMode = useCallback((mode: 'Monthly' | 'Weekly') => {
    setModalViewMode((prevMode) => {
      if (mode === prevMode) return prevMode;
      setModalLines((prev) => prev.map((line) => {
        if (mode === 'Weekly') {
          const weeksByMonth: number[][] = Array.from({ length: 12 }, () => []);
          for (let w = 0; w < 52; w++) {
            const m = weekMonthIdx(w);
            if (m >= 0 && m < 12) weeksByMonth[m].push(w);
          }
          const entries: ForecastEntry[] = [];
          for (let m = 0; m < 12; m++) {
            const v = line.entries.find((e) => e.periodIndex === m)?.value ?? 0;
            const wks = weeksByMonth[m];
            if (!v || !wks.length) continue;
            const per = Math.round((v / wks.length) * 100) / 100;
            wks.forEach((w) => entries.push({ periodIndex: w, value: per }));
          }
          // Margin / MT carries over unchanged to each week of its month.
          const marginEntries: ForecastEntry[] = [];
          for (let m = 0; m < 12; m++) {
            const mv = line.marginEntries?.find((e) => e.periodIndex === m)?.value;
            if (mv == null) continue;
            weeksByMonth[m].forEach((w) => marginEntries.push({ periodIndex: w, value: mv }));
          }
          return { ...line, entries, marginEntries };
        }
        const totals = new Array(12).fill(0) as number[];
        for (const e of line.entries) {
          const m = weekMonthIdx(e.periodIndex);
          if (m >= 0 && m < 12) totals[m] += e.value || 0;
        }
        const entries: ForecastEntry[] = totals
          .map((v, m) => ({ periodIndex: m, value: Math.round(v * 100) / 100 }))
          .filter((e) => e.value !== 0);
        // Weeks → month margin: volume-weighted average (plain average when the
        // weeks carry no volume).
        const mSum = new Array(12).fill(0) as number[], mVol = new Array(12).fill(0) as number[], mCnt = new Array(12).fill(0) as number[], mRaw = new Array(12).fill(0) as number[];
        for (const e of line.marginEntries || []) {
          const m = weekMonthIdx(e.periodIndex);
          if (m < 0 || m >= 12) continue;
          const vol = line.entries.find((x) => x.periodIndex === e.periodIndex)?.value || 0;
          mSum[m] += e.value * vol; mVol[m] += vol; mRaw[m] += e.value; mCnt[m] += 1;
        }
        const marginEntries: ForecastEntry[] = [];
        for (let m = 0; m < 12; m++) {
          if (!mCnt[m]) continue;
          marginEntries.push({ periodIndex: m, value: Math.round((mVol[m] > 0 ? mSum[m] / mVol[m] : mRaw[m] / mCnt[m]) * 100) / 100 });
        }
        return { ...line, entries, marginEntries };
      }));
      return mode;
    });
  }, [weekMonthIdx]);

  const handleRemoveProductLine = useCallback((lineId: string) => {
    setModalLines((prev) => prev.filter((l) => l.id !== lineId));
  }, []);

  /** Margin / MT (CAD) for one period of a line (blank = no margin). */
  const handleMarginChange = useCallback((lineId: string, periodIndex: number, raw: string) => {
    const v = raw === '' ? null : Math.round((parseFloat(raw) || 0) * 100) / 100;
    setModalLines((prev) => prev.map((line) => {
      if (line.id !== lineId) return line;
      const rest = (line.marginEntries || []).filter((e) => e.periodIndex !== periodIndex);
      return { ...line, marginEntries: v === null ? rest : [...rest, { periodIndex, value: v }] };
    }));
  }, []);

  const handleCellChange = useCallback(
    (lineId: string, periodIndex: number, value: number) => {
      // Forecasts are whole, non-negative MT — round and clamp (min="0" only guards
      // the spinner, not a typed/pasted negative).
      const v = Math.max(0, Math.round(value) || 0);
      setModalLines((prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return line;
          const existing = line.entries.find((e) => e.periodIndex === periodIndex);
          let newEntries: ForecastEntry[];
          if (existing) {
            newEntries = line.entries.map((e) =>
              e.periodIndex === periodIndex ? { ...e, value: v } : e
            );
          } else {
            newEntries = [...line.entries, { periodIndex, value: v }];
          }
          return { ...line, entries: newEntries };
        })
      );
    },
    []
  );

  // ── Auto-populate forecasts from invoices, orders, and shipments ────────

  const handleAutoPopulate = useCallback(() => {
    if (!selectedFY) return;

    // Historical basis: a FIXED trailing 12-month window. The divisor used to be
    // "the number of distinct months anywhere in the dataset", a single global
    // number shared by every customer/product pair — so a customer who bought once
    // had that one purchase smeared across the whole history span, producing a tiny
    // non-zero forecast for a product they effectively don't buy. A fixed window
    // with a fixed divisor makes the number mean "average MT per month over the
    // last year", and drops anything with no recent sales entirely.
    const LOOKBACK_MONTHS = 12;
    const now = new Date();
    const windowEnd = now.toISOString().slice(0, 10);
    const windowStart = new Date(Date.UTC(
      now.getUTCFullYear() - 1, now.getUTCMonth(), now.getUTCDate(),
    )).toISOString().slice(0, 10);
    const inWindow = (d?: string) => !!d && d >= windowStart && d <= windowEnd;

    // custKey -> compositeKey(canonProduct + locCanon) -> aggregate. Product
    // identity and location are BOTH canonicalised, so a customer's purchases of
    // the same real product+plant collapse to ONE aggregate however the product
    // name was spelled or the location was recorded — that is what stops the same
    // product appearing as several near-duplicate rows in the customer's forecast.
    type Agg = { productName: string; location: string; qty: number };
    const salesMap = new Map<string, Map<string, Agg>>();
    const addToMap = (customerName: string, productName: string, location: string, qty: number) => {
      if (!customerName || !productName || !qty) return;
      const ck = custKey(customerName);
      if (!ck) return;
      if (!salesMap.has(ck)) salesMap.set(ck, new Map());
      const prodMap = salesMap.get(ck)!;
      const cName = canonProduct(productName);
      // Blank location → same catalog/default fallback the order book uses, so a
      // product's history and its open orders always land on ONE row.
      location = location || actualsLocation(customerName, productName, '');
      const key = `${cName}||${locCanon(location)}`;
      const cur = prodMap.get(key);
      if (cur) cur.qty += qty;
      else prodMap.set(key, { productName: cName, location: resolveLocName(location), qty });
    };

    // 1. Invoices — the billed record, and authoritative. Prefer the per-line
    //    breakdown: inv.product is a COMMA-JOINED display string on a mixed load,
    //    which never matches a catalog product name.
    const invoicedBols = new Set<string>();
    for (const inv of invoices) {
      if (!inv.customer || !inWindow(inv.date)) continue;
      // Register the BOL for EVERY in-window invoice — even a cancelled/credit one —
      // BEFORE the countability check, so a cancelled invoice still suppresses its
      // matching shipment below (otherwise the cancelled volume leaks back in via
      // the shipment path).
      const bol = (inv.bolNumber || '').trim();
      if (bol) invoicedBols.add(bol);
      // Only REAL purchases seed a forecast: a Cancelled or Credit/return invoice is
      // not something the customer bought, and counting it is exactly the phantom-
      // product bug being fixed here.
      if (!isCountableInvoice(inv)) continue;
      if (inv.lineItems?.length) {
        for (const li of inv.lineItems) {
          const pn = lineProductName(li);
          if (pn && li.totalWeight && li.totalWeight > 0) {
            addToMap(inv.customer, pn, inv.location || '', li.totalWeight);
          }
        }
      } else if (inv.qty && inv.qty > 0 && inv.product && !inv.product.includes(',')) {
        // Skip comma-joined mixed-load product strings — they are not real
        // products, so seeding a forecast line from one creates a phantom
        // product the customer never actually bought. Line-item invoices above
        // already carry the real per-product breakdown.
        addToMap(inv.customer, inv.product, inv.location || '', inv.qty);
      }
    }

    // 2. ORDERS whose BOL was never invoiced — the confirmed order book (real
    //    products the customer actually ordered). Invoices stay authoritative
    //    for billed history; an order whose BOL already appears on an invoice is
    //    skipped so nothing double-counts. Cancelled orders never seed a row.
    //    Shipments are deliberately NOT ingested: scheduler rows carry
    //    placeholder products ('Bulk', pre-booked slots) that seeded forecast
    //    lines for products the customer never bought.
    //    Two roles:
    //      • PAST-dated (in the trailing window) → part of the run-rate baseline,
    //        like invoices.
    //      • CURRENT/FUTURE-dated inside the selected FY → the ORDER BOOK: firm
    //        demand for that specific month. A month's forecast is never below
    //        what is already on order for it, and a product the customer has only
    //        just started ordering gets a line from its orders alone.
    //    Invoiced BOLs are checked against ALL invoices (not just the window), so
    //    an order already billed is never counted twice.
    for (const inv of invoices) { const b = (inv.bolNumber || '').trim(); if (b) invoicedBols.add(b); }
    type BookAgg = { productName: string; location: string; byMonth: number[] };
    const orderBook = new Map<string, Map<string, BookAgg>>();
    const currentPeriodIdx = TODAY_ISO < selectedFY.startDate ? 0
      : TODAY_ISO > selectedFY.endDate ? 12
      : Math.max(0, periodIndexForDate(TODAY_ISO, selectedFY.periods));
    for (const o of orders) {
      if (!o.customer) continue;
      const oDate = o.shipmentDate || o.date;
      if (!oDate) continue;
      const st = (o.status || '').trim().toLowerCase();
      if (st === 'x' || st === 'cxl' || st === 'dnl' || /cancel|void/.test(st)) continue;
      const bol = (o.bolNumber || '').trim();
      if (bol && invoicedBols.has(bol)) continue;
      const fyIdx = oDate >= selectedFY.startDate && oDate <= selectedFY.endDate
        ? periodIndexForDate(oDate, selectedFY.periods) : -1;
      const isBook = fyIdx >= 0 && fyIdx >= currentPeriodIdx;
      const isBaseline = inWindow(oDate) && !isBook;
      if (!isBook && !isBaseline) continue;
      // Orders carry their real per-product weights on line items; an order
      // without any has no weight to seed.
      for (const li of o.lineItems || []) {
        const pn = lineProductName(li);
        if (!pn || !(li.totalWeight > 0)) continue;
        if (isBaseline) { addToMap(o.customer, pn, o.location || '', li.totalWeight); continue; }
        const ck = custKey(o.customer);
        if (!ck) continue;
        const cName = canonProduct(pn);
        const oLoc = o.location || actualsLocation(o.customer, pn, '');
        const key = `${cName}||${locCanon(oLoc)}`;
        if (!orderBook.has(ck)) orderBook.set(ck, new Map());
        const book = orderBook.get(ck)!;
        let agg = book.get(key);
        if (!agg) { agg = { productName: cName, location: resolveLocName(oLoc), byMonth: new Array(12).fill(0) }; book.set(key, agg); }
        agg.byMonth[fyIdx] += li.totalWeight;
      }
    }

    const numMonths = LOOKBACK_MONTHS;

    // HISTORY pairs from the SELECTED FISCAL YEAR's invoices — every
    // customer|product|location invoiced in the year, ANY location (inactive
    // plants included). Pairs outside the 12-month averaging window (or too
    // small to earn a forecast) still get a ZERO-value row, so all invoiced
    // history in the year displays in the grid's past periods.
    const fyPairs = new Map<string, Map<string, { productName: string; location: string }>>();
    for (const inv of invoices) {
      if (!inv.customer || !isCountableInvoice(inv)) continue;
      const d = inv.date;
      if (!d || d < selectedFY.startDate || d > selectedFY.endDate) continue;
      const push = (rawProduct: string) => {
        const ck = custKey(inv.customer);
        if (!ck) return;
        const cName = canonProduct(rawProduct);
        if (!cName) return;
        // Same location resolution the actuals overlay uses, so the zero row
        // lands exactly where the actuals key will look for it.
        const loc = resolveLocName(actualsLocation(inv.customer, rawProduct, inv.location));
        const key = `${cName}||${locCanon(loc)}`;
        if (!fyPairs.has(ck)) fyPairs.set(ck, new Map());
        if (!fyPairs.get(ck)!.has(key)) fyPairs.get(ck)!.set(key, { productName: cName, location: loc });
      };
      if (inv.lineItems?.length) {
        for (const li of inv.lineItems) { const pn = lineProductName(li); if (pn && li.totalWeight > 0) push(pn); }
      } else if (inv.qty > 0 && inv.product && !inv.product.includes(',')) {
        push(inv.product);
      }
    }

    // Build forecast entries for each customer. This is an AUTHORITATIVE rebuild:
    // for every customer with recent purchases we REPLACE their forecast with
    // exactly the products they actually bought (one row per product+location), so
    // stale/phantom rows from earlier runs cannot survive. Customers with NO
    // qualifying purchases are left untouched — we have nothing to source for them,
    // so we must not wipe a manually-entered forecast.
    const updatedForecasts = [...customerForecasts];

    for (const cust of customers) {
      const prodMap = new Map(salesMap.get(custKey(cust.name)) || new Map<string, { productName: string; location: string; qty: number }>());
      const book = orderBook.get(custKey(cust.name)) || new Map<string, BookAgg>();
      // A product the customer has ONLY on the order book (no trailing history)
      // still earns a line — seeded with zero baseline, filled from its orders.
      for (const [k, b] of book) if (!prodMap.has(k)) prodMap.set(k, { productName: b.productName, location: b.location, qty: 0 });
      const historyPairs = fyPairs.get(custKey(cust.name));
      if (prodMap.size === 0 && !(historyPairs && historyPairs.size > 0)) continue;

      const existingIdx = updatedForecasts.findIndex(
        (cf) => cf.customerId === cust.id && cf.fiscalYearId === selectedFY.id && cf.type === forecastType
      );

      const lines: CustomerForecastLine[] = [];

      for (const [pairKey, { productName, location, qty }] of prodMap) {
        const booked = book.get(pairKey)?.byMonth;
        const monthlyAvg = qty / numMonths;
        // Forecasts are whole MT — round the monthly average to the nearest integer.
        const rounded = Math.round(monthlyAvg);

        // Location resolved from the transaction; product catalog is only the
        // fallback when the source row carried no location. Resolve through
        // catalogEntry — productName is a canonical shortform here, which never
        // equals a raw skuName/SKU.name (those are format-only, e.g. 'Bulk').
        const hit = catalogEntry(productName);
        const prodLocation = location || resolveLocName(hit?.qa?.location || hit?.sku?.location || cust.defaultLocation);
        // A closed plant gets NO future forecast — but its HISTORY must still
        // display, and the grid can only show actuals inside a row. So the row
        // is kept with all-zero forecast values: past periods render the real
        // invoiced actuals, future periods forecast nothing, and the product /
        // group / tolling tables already exclude inactive locations.
        const inactive = isInactiveLoc(prodLocation);
        // A pair whose monthly average rounds to 0 has no meaningful recent
        // demand — emit no line at all rather than a row of zeros (unless the
        // row exists purely to carry inactive-location history).
        const hasBook = !!booked && booked.some(v => v > 0);
        if (rounded <= 0 && !inactive && !hasBook) continue;
        const perMonth = inactive ? 0 : rounded;

        // Run-rate baseline per month, raised to the firm order book wherever
        // orders on hand already exceed it (never lowered — the baseline still
        // covers demand not yet ordered). Closed plants forecast nothing.
        const entries: ForecastEntry[] = [];
        for (let m = 0; m < 12; m++) {
          const onOrder = !inactive && booked ? Math.round(booked[m]) : 0;
          entries.push({ periodIndex: m, value: Math.max(perMonth, onOrder) });
        }

        lines.push({
          id: generateId('CFL'),
          productName,
          location: prodLocation,
          entries,
        });
      }

      // Zero-value rows for every in-FY invoiced pair not already covered by a
      // forecast line — so the grid shows ALL of the year's invoiced history
      // (inactive plants included) even when the pair earned no forward forecast.
      if (historyPairs) {
        const have = new Set(lines.map(l => `${canonProduct(l.productName)}||${locCanon(l.location)}`));
        for (const p of historyPairs.values()) {
          const k = `${p.productName}||${locCanon(p.location)}`;
          if (have.has(k)) continue;
          have.add(k);
          lines.push({
            id: generateId('CFL'),
            productName: p.productName,
            location: p.location,
            entries: Array.from({ length: 12 }, (_, m) => ({ periodIndex: m, value: 0 })),
          });
        }
      }

      // Collapse any rows that resolved to the SAME product+location — e.g. a
      // blank-location transaction whose catalog fallback lands on the same plant
      // as an explicit-location one. dedupeLines sums their per-period values, so
      // the merged row carries the correct combined average and the customer-table
      // annual (which reads actuals once per row) can't double-count.
      const finalLines = dedupeLines(lines);
      const annualTotal = finalLines.reduce(
        (sum, l) => sum + l.entries.reduce((s, e) => s + e.value, 0),
        0
      );

      // Nothing bought worth a line AND no existing forecast to clean up: don't
      // manufacture an empty record. (If a forecast DOES exist we still fall
      // through and overwrite it with the empty set, clearing stale phantoms.)
      if (finalLines.length === 0 && existingIdx < 0) continue;

      const forecast: CustomerForecast = {
        id: existingIdx >= 0 ? updatedForecasts[existingIdx].id : generateId('CF'),
        customerId: cust.id,
        customerNumber: cust.customerNumber ?? '',
        customerName: cust.name,
        // Creation-time DEFAULT only — not authoritative. A customer can forecast
        // at several sites, so the table derives its Location cell from lines[]
        // (see rowLocations); this scalar is just the fallback for a line-less row.
        location: cust.defaultLocation,
        fiscalYearId: selectedFY.id,
        type: forecastType,
        // Auto-populate ALWAYS emits 12 monthly cells, so the record must be
        // Monthly — preserving a prior 'Weekly' label here would mislabel the data.
        viewMode: 'Monthly',
        lines: finalLines,
        annualForecast: Math.round(annualTotal * 10) / 10,
      };

      if (existingIdx >= 0) {
        updatedForecasts[existingIdx] = forecast;
      } else {
        updatedForecasts.push(forecast);
      }
    }

    onUpdateCustomerForecasts(updatedForecasts);
  }, [selectedFY, customers, customerForecasts, forecastType, invoices, orders, qaProducts, skus, canonProduct, custKey, locCanon, resolveLocName, dedupeLines, isCountableInvoice, isInactiveLoc, onUpdateCustomerForecasts]);

  // ── Available products for adding ───────────────────────────────────────
  // Feeds the "Add Product" picker. Includes every catalog product PLUS every
  // product+location combo that appears in historical invoices/shipments, so
  // anything a customer actually bought can be added even when it is not in the
  // SKU/QA catalog. INACTIVE locations are excluded — a NEW forecast line can only
  // be created at an active plant (historical rows already stored at a closed
  // plant still render; this only gates new manual adds). De-duplicated by
  // canonical product + location.
  const availableProducts = useMemo(() => {
    const prods: { name: string; location: string }[] = [];
    const seen = new Set<string>();
    const keyOf = (name: string, location: string) => `${name.trim().toLowerCase()}||${locCanon(location)}`;
    // Products whose Active box is unticked (product card) can't be added —
    // matched by product + location, unless an active product has the same pair.
    const activeKeys = new Set<string>();
    const inactiveKeys = new Set<string>();
    for (const qp of qaProducts) {
      const linkedSku = skus.find((s) => s.id === qp.skuId);
      const n = canonProduct(qp.skuName || linkedSku?.name);
      if (!n) continue;
      (isQaProductActive(qp) ? activeKeys : inactiveKeys).add(keyOf(n, resolveLocName(qp.location || linkedSku?.location || '')));
    }
    const add = (rawName?: string, rawLoc?: string) => {
      const name = canonProduct(rawName);
      if (!name) return;
      const location = resolveLocName(rawLoc);
      if (isInactiveLoc(location)) return; // can't add a forecast at a closed plant
      const key = keyOf(name, location);
      if (inactiveKeys.has(key) && !activeKeys.has(key)) return; // inactive product
      if (seen.has(key)) return;
      seen.add(key);
      prods.push({ name, location });
    };
    // Catalog — QA products (fall back to the linked SKU's name/location so a
    // QA row that stores only skuId still resolves a display name) …
    for (const qp of qaProducts) {
      const linkedSku = skus.find((s) => s.id === qp.skuId);
      add(qp.skuName || linkedSku?.name, qp.location || linkedSku?.location || '');
    }
    // … and every SKU.
    for (const s of skus) add(s.name, s.location);
    // History — every product+location a customer has actually bought (skip the
    // comma-joined mixed-load strings, which are not real products).
    for (const inv of invoices) {
      if (inv.lineItems?.length) {
        for (const li of inv.lineItems) { const pn = lineProductName(li); if (pn) add(pn, inv.location || ''); }
      } else if (inv.product && !inv.product.includes(',')) {
        add(inv.product, inv.location || '');
      }
    }
    for (const o of orders) {
      for (const li of o.lineItems || []) { const pn = lineProductName(li); if (pn) add(pn, o.location || ''); }
    }
    return prods.sort((a, b) => a.name.localeCompare(b.name) || a.location.localeCompare(b.location));
  }, [qaProducts, skus, invoices, orders, canonProduct, resolveLocName, locCanon, isInactiveLoc]);

  const filteredAvailableProducts = useMemo(() => {
    let filtered = availableProducts;
    if (addProductSearch) {
      const q = addProductSearch.toLowerCase();
      filtered = filtered.filter((p) => p.name.toLowerCase().includes(q));
    }
    if (addProductLocation) {
      filtered = filtered.filter((p) => p.location === addProductLocation);
    }
    return filtered;
  }, [availableProducts, addProductSearch, addProductLocation]);

  // ── Check budget lock for entire view ───────────────────────────────────
  const isBudgetFullyLocked = forecastType === 'Budget' && selectedFY ? isBudgetLockedForYear(selectedFY) : false;

  // ── Determine if a cell is editable ─────────────────────────────────────
  const isCellEditable = useCallback(
    (periodIndex: number, isWeekly: boolean): boolean => {
      if (!selectedFY) return false;
      // Past periods -> actuals, not editable
      if (isWeekly) {
        if (isWeekPast(periodIndex, selectedFY.startDate)) return false;
      } else {
        const period = selectedFY.periods[periodIndex];
        if (period && isPeriodPast(period)) return false;
      }
      // Budget lock check
      if (forecastType === 'Budget') {
        if (isWeekly) {
          if (isBudgetLockedForWeek(periodIndex, selectedFY)) return false;
        } else {
          if (isBudgetLockedForPeriod(periodIndex, selectedFY)) return false;
        }
      }
      return true;
    },
    [selectedFY, forecastType]
  );

  // ── Get actual or forecast value for a cell ─────────────────────────────
  const getCellValue = useCallback(
    (
      customerName: string,
      productName: string,
      location: string,
      periodIndex: number,
      isWeekly: boolean,
      forecastValue: number
    ): { value: number; isActual: boolean; mtdSales?: number; ordersMt?: number; remainingForecast?: number } => {
      if (!selectedFY) return { value: forecastValue, isActual: false };
      const isPast = isWeekly
        ? isWeekPast(periodIndex, selectedFY.startDate)
        : selectedFY.periods[periodIndex]
        ? isPeriodPast(selectedFY.periods[periodIndex])
        : false;

      if (isPast) {
        const map = isWeekly ? weeklyActualsMap : actualsMap;
        // Location is part of the key so a product forecast at two plants shows
        // each plant's OWN actuals — not the same sales mirrored under both.
        // Customer + product are canonicalised the same way the map is built so a
        // name-spelling variant on the forecast line still finds its actuals.
        const key = `${custKey(customerName)}|${canonProduct(productName)}|${locCanon(location)}|${periodIndex}`;
        const actual = map.get(key) ?? 0;
        return { value: actual, isActual: true };
      }
      // CURRENT month (monthly view) = Sales MTD (invoiced so far in the
      // period) + Orders (open, shipping this period, not yet invoiced) +
      // the PRO-RATA remaining forecast: the month's forecast × days left
      // after today ÷ days in the period.
      const p = !isWeekly ? selectedFY.periods[periodIndex] : undefined;
      if (p && TODAY_ISO >= p.startDate && TODAY_ISO <= p.endDate) {
        const base = `${custKey(customerName)}|${canonProduct(productName)}|${locCanon(location)}`;
        const mtd = actualsMap.get(`${base}|${periodIndex}`) ?? 0;
        const ordersMt = currentMonthOrdersMap.get(base) ?? 0;
        const remaining = forecastValue * currentMonthDaySplit.fractionLeft;
        // Split reported so the editor can show Sales MTD | Orders | Remaining
        // and the Sales/Forecast table columns classify each part correctly.
        return { value: mtd + ordersMt + remaining, isActual: false, mtdSales: mtd, ordersMt, remainingForecast: remaining };
      }
      return { value: forecastValue, isActual: false };
    },
    [selectedFY, actualsMap, weeklyActualsMap, locCanon, canonProduct, custKey, currentMonthOrdersMap, currentMonthDaySplit]
  );

  // ── Location name lookup ────────────────────────────────────────────────
  // Exact name, then id, then locationCode, then a trimmed/case-insensitive name.
  // Deliberately NO prefix matching: this is a multi-site business, so a bare
  // "Hamilton" must NOT be silently folded into "Hamilton (Sherman)" or
  // "Hamilton (Ferguson)" — that would attribute volume to the wrong plant.
  const locationName = useCallback(
    (loc: string) => {
      if (!loc) return '';
      const n = loc.trim().toLowerCase();
      const found = locations.find((l) => l.name === loc)
        || locations.find((l) => l.id === loc)
        || locations.find((l) => (l.locationCode || '').trim().toLowerCase() === n)
        || locations.find((l) => (l.name || '').trim().toLowerCase() === n);
      return found?.name ?? loc;
    },
    [locations]
  );

  // A customer can forecast at SEVERAL sites, so the row's location set is derived
  // from the forecast LINES. cf.location is only a creation-time default and stops
  // being meaningful the moment lines exist — reading it is why Ferguson rows
  // rendered (and searched, and sorted) as plain "Hamilton".
  const rowLocations = useCallback(
    (cf: CustomerForecast): string[] => {
      const set = [...new Set(cf.lines.map((l) => l.location).filter(Boolean))];
      return set.length ? set.sort() : (cf.location ? [cf.location] : []);
    },
    []
  );

  const rowLocationLabel = useCallback(
    (cf: CustomerForecast) => rowLocations(cf).map(locationName).join(', ') || '—',
    [rowLocations, locationName]
  );

  // ── Annual totals with actuals incorporated ─────────────────────────────
  // Split into invoiced actuals (past periods) and remaining forecast (current
  // + future periods): `sales` + `forecast` = the year total.
  // ── Time frame (customer table) ─────────────────────────────────────────
  // Annual = the whole fiscal year; Quarterly / Monthly scope the Sales,
  // Orders and Forecast columns to the picked fiscal quarter / month.
  const timeFrameMonths = useMemo((): Set<number> | null => {
    if (!selectedFY || timeFrame === 'Annual') return null;
    if (timeFrame === 'Monthly') return new Set([timeFrameMonth]);
    const q = selectedFY.quarters.find(x => x.quarterNumber === timeFrameQuarter + 1);
    const idxs = q
      ? selectedFY.periods.map((p, i) => (p.startDate >= q.startDate && p.endDate <= q.endDate ? i : -1)).filter(i => i >= 0)
      : [];
    return new Set(idxs.length ? idxs : [timeFrameQuarter * 3, timeFrameQuarter * 3 + 1, timeFrameQuarter * 3 + 2]);
  }, [selectedFY, timeFrame, timeFrameQuarter, timeFrameMonth]);
  /** Inclusive date range of the selected time frame (null = no limit). */
  const timeFrameRange = useMemo((): { start: string; end: string } | null => {
    if (!selectedFY || !timeFrameMonths) return null;
    const ps = [...timeFrameMonths].map(i => selectedFY.periods[i]).filter(Boolean);
    if (!ps.length) return null;
    return {
      start: ps.reduce((m, p) => (p.startDate < m ? p.startDate : m), ps[0].startDate),
      end: ps.reduce((m, p) => (p.endDate > m ? p.endDate : m), ps[0].endDate),
    };
  }, [selectedFY, timeFrameMonths]);

  const getSalesAndForecast = useCallback(
    (cf: CustomerForecast): { sales: number; forecast: number } => {
      if (!selectedFY) return { sales: 0, forecast: cf.annualForecast };
      let sales = 0;
      let forecast = 0;
      if (timeFrame === 'Monthly') {
        // Monthly view: the month's ENTIRE forecast (every week of it on a
        // weekly forecast, past weeks included) — never a pro-rata share for
        // the days or weeks left — beside the month's invoiced sales (month to
        // date for the current month). Orders show in their own column.
        const weekly = cf.viewMode === 'Weekly';
        const count = weekly ? 52 : 12;
        for (const line of cf.lines) {
          for (let i = 0; i < count; i++) {
            if ((weekly ? weekMonthIdx(i) : i) !== timeFrameMonth) continue;
            forecast += line.entries.find((e) => e.periodIndex === i)?.value ?? 0;
          }
          sales += actualsMap.get(`${custKey(cf.customerName)}|${canonProduct(line.productName)}|${locCanon(line.location)}|${timeFrameMonth}`) ?? 0;
        }
        return { sales, forecast };
      }
      for (const line of cf.lines) {
        const weekly = cf.viewMode === 'Weekly';
        const count = weekly ? 52 : 12;
        for (let i = 0; i < count; i++) {
          if (timeFrameMonths && !timeFrameMonths.has(weekly ? weekMonthIdx(i) : i)) continue;
          const entry = line.entries.find((e) => e.periodIndex === i);
          const forecastVal = entry?.value ?? 0;
          const res = getCellValue(cf.customerName, line.productName, line.location, i, cf.viewMode === 'Weekly', forecastVal);
          if (res.isActual) sales += res.value;
          else if (res.mtdSales !== undefined) {
            // Current month: MTD invoiced sales count as SALES, only the
            // remaining weeks' forecast share stays under forecast.
            sales += res.mtdSales;
            forecast += (res.remainingForecast ?? 0) + (res.ordersMt ?? 0);
          } else forecast += res.value;
        }
      }
      return { sales, forecast };
    },
    [selectedFY, getCellValue, timeFrameMonths, weekMonthIdx, timeFrame, timeFrameMonth, actualsMap, custKey, canonProduct, locCanon]
  );
  const getAnnualWithActuals = useCallback(
    (cf: CustomerForecast): number => {
      const { sales, forecast } = getSalesAndForecast(cf);
      return sales + forecast;
    },
    [getSalesAndForecast]
  );

  /** Margin view of a customer: volume (MT) in the time frame, the margin
   *  entered on it (CAD), and the volume-weighted average Margin / MT. */
  const getMarginStats = useCallback(
    (cf: CustomerForecast): { volume: number; marginVolume: number; totalMargin: number; avg: number | null } => {
      let volume = 0, marginVolume = 0, totalMargin = 0, raw = 0, n = 0;
      if (!selectedFY) return { volume, marginVolume, totalMargin, avg: null };
      const weekly = cf.viewMode === 'Weekly';
      const count = weekly ? 52 : 12;
      for (const line of cf.lines) {
        for (let i = 0; i < count; i++) {
          if (timeFrameMonths && !timeFrameMonths.has(weekly ? weekMonthIdx(i) : i)) continue;
          const fv = line.entries.find((e) => e.periodIndex === i)?.value ?? 0;
          const mt = getCellValue(cf.customerName, line.productName, line.location, i, weekly, fv).value;
          volume += mt;
          const mv = line.marginEntries?.find((e) => e.periodIndex === i)?.value;
          if (mv == null) continue;
          raw += mv; n += 1;
          if (mt > 0) { marginVolume += mt; totalMargin += mt * mv; }
        }
      }
      return { volume, marginVolume, totalMargin, avg: marginVolume > 0 ? totalMargin / marginVolume : (n ? raw / n : null) };
    },
    [selectedFY, getCellValue, timeFrameMonths, weekMonthIdx]
  );

  // ── Orders on hand (not yet invoiced) per customer ──────────────────────
  // The live order book: confirmed orders still in the Orders table whose BOL
  // hasn't been invoiced. Cancelled orders never count.
  const ordersOnHandByCustomer = useMemo(() => {
    const invoicedBols = new Set(invoices.map((i) => (i.bolNumber || '').trim()).filter(Boolean));
    const map = new Map<string, number>();
    for (const o of orders) {
      if (!o.customer) continue;
      const st = (o.status || '').trim().toLowerCase();
      if (st === 'x' || st === 'cxl' || st === 'dnl' || /cancel|void/.test(st)) continue;
      const bol = (o.bolNumber || '').trim();
      if (bol && invoicedBols.has(bol)) continue;
      if (timeFrameRange) {
        const d = o.shipmentDate || o.date;
        if (!d || d < timeFrameRange.start || d > timeFrameRange.end) continue;
      }
      let mt = 0;
      for (const li of o.lineItems || []) {
        if (li.productName && li.totalWeight > 0) mt += li.totalWeight;
      }
      if (mt > 0) {
        const ck = custKey(o.customer);
        map.set(ck, (map.get(ck) ?? 0) + mt);
      }
    }
    return map;
  }, [orders, invoices, custKey, timeFrameRange]);
  const ordersOnHandFor = useCallback(
    (cf: CustomerForecast): number => ordersOnHandByCustomer.get(custKey(cf.customerName)) ?? 0,
    [ordersOnHandByCustomer, custKey]
  );
  /** The customer table's last column. Annual / Quarterly: Sales + the
   *  forecast still to come. Monthly: the Forecast column holds the month's
   *  whole forecast, so adding it to Sales would double-count — the column is
   *  Sales + Orders there (what's sold or booked against that forecast). */
  const getRowTotal = useCallback(
    (cf: CustomerForecast): number => (timeFrame === 'Monthly'
      ? getSalesAndForecast(cf).sales + ordersOnHandFor(cf)
      : getAnnualWithActuals(cf)),
    [timeFrame, getSalesAndForecast, ordersOnHandFor, getAnnualWithActuals]
  );

  // ── Sorted & filtered customer forecasts ────────────────────────────────
  const sortedCustomerForecasts = useMemo(() => {
    // Only customers with forecast DATA are listed — deleting a customer's
    // forecast removes their row. Use the picker above the table to start a
    // forecast for any other customer.
    let list = mergedForecasts.filter(cf => cf.lines.length > 0);
    // Search filter
    if (customerSearch.trim()) {
      const q = customerSearch.toLowerCase();
      list = list.filter(cf =>
        (cf.customerNumber || '').toLowerCase().includes(q) ||
        cf.customerName.toLowerCase().includes(q) ||
        // Search the DERIVED locations too — searching "Ferguson" used to return
        // nothing because cf.location only ever held the customer's default site.
        // (|| '' guard: defaultLocation is typed required but the add-customer
        // form and the CSV importer can both leave it empty.)
        (cf.location || '').toLowerCase().includes(q) ||
        rowLocations(cf).some(l => locationName(l).toLowerCase().includes(q))
      );
    }
    // Sort
    if (customerSort.key) {
      list = [...list].sort((a, b) => {
        let va: string | number = '';
        let vb: string | number = '';
        switch (customerSort.key) {
          case 'customerNumber': va = a.customerNumber || ''; vb = b.customerNumber || ''; break;
          case 'customerName': va = a.customerName; vb = b.customerName; break;
          // Sort on the same derived label the cell renders, so the column can't
          // sort under one location while displaying another.
          case 'location': va = rowLocationLabel(a); vb = rowLocationLabel(b); break;
          case 'annual': va = getRowTotal(a); vb = getRowTotal(b); break;
        }
        if (typeof va === 'number' && typeof vb === 'number') {
          return customerSort.dir === 'asc' ? va - vb : vb - va;
        }
        const cmp = String(va).localeCompare(String(vb));
        return customerSort.dir === 'asc' ? cmp : -cmp;
      });
    }
    return list;
  }, [mergedForecasts, customerSearch, customerSort, getRowTotal, rowLocations, rowLocationLabel, locationName]);

  // ── Sorted & filtered product forecasts ────────────────────────────────
  const sortedProductForecasts = useMemo(() => {
    let list = productForecastRows;
    if (productSearch.trim()) {
      const q = productSearch.toLowerCase();
      list = list.filter(r =>
        r.productName.toLowerCase().includes(q) ||
        r.location.toLowerCase().includes(q)
      );
    }
    if (productSort.key) {
      list = [...list].sort((a, b) => {
        let va: string | number = '';
        let vb: string | number = '';
        switch (productSort.key) {
          case 'productName': va = a.productName; vb = b.productName; break;
          case 'location': va = a.location; vb = b.location; break;
          case 'annual': va = a.annual; vb = b.annual; break;
        }
        if (typeof va === 'number' && typeof vb === 'number') {
          return productSort.dir === 'asc' ? va - vb : vb - va;
        }
        const cmp = String(va).localeCompare(String(vb));
        return productSort.dir === 'asc' ? cmp : -cmp;
      });
    }
    return list;
  }, [productForecastRows, productSearch, productSort]);

  // ── Sort indicator helper ──────────────────────────────────────────────
  const SortHeader = ({ label, sortKey, current, onToggle }: { label: string; sortKey: string; current: { key: string; dir: 'asc' | 'desc' }; onToggle: (k: string) => void }) => (
    <button onClick={() => onToggle(sortKey)} className="flex items-center gap-1 hover:opacity-80 transition-opacity">
      <span>{label}</span>
      <ArrowUpDown size={10} className={current.key === sortKey ? 'opacity-100' : 'opacity-30'} />
      {current.key === sortKey && <span className="text-[8px]">{current.dir === 'asc' ? '▲' : '▼'}</span>}
    </button>
  );

  // ─── Render ───────────────────────────────────────────────────────────

  if (fiscalYears.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-gray-500">
        No fiscal years configured. Please add a fiscal year in settings to use the Sales {typeLabel} page.
      </div>
    );
  }

  const editingCf = editingCustomerId
    ? mergedForecasts.find((f) => f.customerId === editingCustomerId)
    : null;

  const modalColumnCount = modalViewMode === 'Monthly' ? 12 : 52;
  const modalHeaders = modalViewMode === 'Monthly' ? MONTH_NAMES : WEEK_LABELS;
  // The current month (monthly MT view) splits into four cells: Forecast (the
  // complete month, editable) | Sales MTD | Orders | Remaining (pro-rata share
  // of the forecast for the days left). The month counts as Sales MTD +
  // Orders + Remaining in the line Total and the Total row.
  const currentMonthCol = modalViewMode === 'Monthly' ? currentPeriodIdx : -1;
  const splitIdx: number = modalUnits === 'Margin' ? -1 : currentMonthCol;

  /** A line's Margin / MT (CAD) per month (null = none). Weekly forecasts
   *  roll up to a volume-weighted month average (plain average without volume). */
  const monthlyMarginsOf = (cf: CustomerForecast, line: CustomerForecastLine): (number | null)[] => {
    const weekly = (cf.viewMode || 'Monthly') === 'Weekly';
    if (!weekly) {
      const out: (number | null)[] = new Array(12).fill(null);
      for (const e of line.marginEntries || []) if (e.periodIndex >= 0 && e.periodIndex < 12) out[e.periodIndex] = e.value;
      return out;
    }
    const sum = new Array(12).fill(0) as number[], vol = new Array(12).fill(0) as number[], raw = new Array(12).fill(0) as number[], n = new Array(12).fill(0) as number[];
    for (const e of line.marginEntries || []) {
      const m = weekMonthIdx(e.periodIndex);
      if (m < 0 || m >= 12) continue;
      const v = line.entries.find((x) => x.periodIndex === e.periodIndex)?.value || 0;
      sum[m] += e.value * v; vol[m] += v; raw[m] += e.value; n[m] += 1;
    }
    return sum.map((_, m) => (n[m] ? Math.round((vol[m] > 0 ? sum[m] / vol[m] : raw[m] / n[m]) * 100) / 100 : null));
  };
  const MARGIN_COLS = MONTH_NAMES.map((m) => `${m} Margin/MT (CAD)`);

  // ── CSV template download + import (annual forecast by customer/product/month) ──
  const importFileRef = useRef<HTMLInputElement>(null);
  const downloadForecastTemplate = () => {
    const esc = (v: string | number) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const rows: string[] = [['Customer', 'Product', 'Location', ...MONTH_NAMES, ...MARGIN_COLS].join(',')];
    for (const cf of mergedForecasts) {
      if (!cf.lines.length) { rows.push([esc(cf.customerName), '', '', ...Array(24).fill('')].join(',')); continue; }
      const weekly = (cf.viewMode || 'Monthly') === 'Weekly';
      for (const line of cf.lines) {
        const monthly = new Array(12).fill(0) as number[];
        for (const e of line.entries) {
          const m = weekly ? weekMonthIdx(e.periodIndex) : e.periodIndex;
          if (m >= 0 && m < 12) monthly[m] += e.value || 0;
        }
        rows.push([
          esc(cf.customerName), esc(displayProduct(line.productName)), esc(locationName(line.location)),
          ...monthly.map(v => (v ? Math.round(v * 100) / 100 : '')),
          ...monthlyMarginsOf(cf, line).map(v => (v != null ? v : '')),
        ].join(','));
      }
    }
    const blob = new Blob([rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${typeLabel}_Template_${(selectedFY?.name || 'FY').replace(/[^a-zA-Z0-9]/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  /** Minimal CSV parser with quoted-field support. */
  const parseCsv = (text: string): string[][] => {
    const out: string[][] = [];
    let row: string[] = []; let cur = ''; let inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
        else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); out.push(row); row = []; cur = '';
      } else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); out.push(row); }
    return out;
  };
  const handleImportForecastCsv = async (file: File) => {
    if (!selectedFY) return;
    const rows = parseCsv(await file.text()).filter(r => r.some(c => (c || '').trim()));
    if (rows.length < 2) { alert('The file has no data rows — download the template to see the expected layout.'); return; }
    const header = rows[0].map(h => (h || '').trim().toLowerCase());
    const cCust = header.indexOf('customer');
    const cProd = header.indexOf('product');
    const cLoc = header.indexOf('location');
    const monthCols = MONTH_NAMES.map(m => header.indexOf(m.toLowerCase()));
    // Optional Margin/MT (CAD) columns — "Jan Margin/MT (CAD)" (also "Jan Margin").
    const marginCols = MONTH_NAMES.map(m => header.findIndex(h => h.startsWith(`${m.toLowerCase()} margin`)));
    if (cCust < 0 || cProd < 0 || monthCols.some(i => i < 0)) {
      alert('Header must be: Customer, Product, Location, Jan … Dec (optionally followed by Jan … Dec Margin/MT (CAD)) — download the template to get it exactly right.');
      return;
    }
    const custByKey = new Map<string, Customer>();
    for (const c of customers) {
      for (const k of [custKey(c.name), ...itasNamesOf(c).map(custKey), (c.customerNumber || '').trim().toLowerCase()]) {
        if (k && !custByKey.has(k)) custByKey.set(k, c);
      }
    }
    const errors: string[] = [];
    const parsed = new Map<string, { cust: Customer; lines: CustomerForecastLine[] }>();
    rows.slice(1).forEach((r, i) => {
      const rowNo = i + 2;
      const custName = (r[cCust] || '').trim();
      if (!custName) return;
      const cust = custByKey.get(custKey(custName)) || custByKey.get(custName.toLowerCase());
      if (!cust) { errors.push(`Row ${rowNo}: unknown customer "${custName}"`); return; }
      const prod = (r[cProd] || '').trim();
      const entries: ForecastEntry[] = [];
      monthCols.forEach((col, m) => { const v = parseFloat(r[col]); if (isFinite(v) && v > 0) entries.push({ periodIndex: m, value: v }); });
      const marginEntries: ForecastEntry[] = [];
      marginCols.forEach((col, m) => {
        if (col < 0) return;
        const raw = (r[col] || '').replace(/[$,\s]/g, '');
        if (raw === '') return;
        const v = parseFloat(raw);
        if (isFinite(v)) marginEntries.push({ periodIndex: m, value: Math.round(v * 100) / 100 });
      });
      if (!prod) { if (entries.length) errors.push(`Row ${rowNo}: monthly values but no product — skipped`); return; }
      if (!catalogEntry(prod)) { errors.push(`Row ${rowNo}: unknown product "${prod}"`); return; }
      const loc = cLoc >= 0 ? (r[cLoc] || '').trim() : '';
      let g = parsed.get(cust.id);
      if (!g) { g = { cust, lines: [] }; parsed.set(cust.id, g); }
      g.lines.push({ id: generateId('CFL'), productName: prod, location: loc, entries, ...(marginEntries.length ? { marginEntries } : {}) });
    });
    if (!parsed.size) { alert('No importable rows found.' + (errors.length ? `\n\n${errors.slice(0, 15).join('\n')}` : '')); return; }
    // REPLACE each imported customer's lines for the selected FY/type (the
    // template is a full round-trip of that customer's forecast). Customers not
    // in the file are untouched.
    const updated = [...customerForecasts];
    for (const { cust, lines } of parsed.values()) {
      const dLines = dedupeLines(lines);
      const annual = dLines.reduce((s, l) => s + l.entries.reduce((a, e) => a + e.value, 0), 0);
      const idx = updated.findIndex(cf => cf.customerId === cust.id && cf.fiscalYearId === selectedFY.id && cf.type === forecastType);
      const base: CustomerForecast = idx >= 0 ? updated[idx] : {
        id: generateId('CF'), customerId: cust.id, customerNumber: cust.customerNumber ?? '',
        customerName: cust.name ?? '', location: cust.defaultLocation ?? '',
        fiscalYearId: selectedFY.id, type: forecastType, viewMode: 'Monthly', lines: [], annualForecast: 0,
      };
      const next: CustomerForecast = { ...base, viewMode: 'Monthly', lines: dLines, annualForecast: annual };
      if (idx >= 0) updated[idx] = next; else updated.push(next);
    }
    onUpdateCustomerForecasts(updated);
    alert(`Imported ${parsed.size} customer ${typeLabel.toLowerCase()}${parsed.size === 1 ? '' : 's'} into ${selectedFY.name}.`
      + (errors.length ? `\n\nSkipped ${errors.length} row(s):\n${errors.slice(0, 15).join('\n')}${errors.length > 15 ? '\n…' : ''}` : ''));
  };

  /** Sales + Forecast matrix for export: per customer (or product@location),
   *  per period, the BLENDED value — past periods use invoiced actuals, the
   *  current month blends MTD sales with the remaining forecast, future
   *  periods use forecast (all via getCellValue). Each forecast's stored
   *  granularity is converted to the requested one (months divide evenly
   *  across their weeks; weeks sum into their month). */
  const buildSalesForecastMatrix = (wantWeekly: boolean, by: 'Customer' | 'Product') => {
    const count = wantWeekly ? 52 : 12;
    const weeksByMonth: number[][] = Array.from({ length: 12 }, () => []);
    for (let w = 0; w < 52; w++) {
      const m = weekMonthIdx(w);
      if (m >= 0 && m < 12) weeksByMonth[m].push(w);
    }
    const map = new Map<string, number[]>();
    for (const cf of mergedForecasts) {
      const cfWeekly = (cf.viewMode || 'Monthly') === 'Weekly';
      for (const line of cf.lines) {
        const fv = new Array(count).fill(0) as number[];
        if (cfWeekly === wantWeekly) {
          for (const e of line.entries) if (e.periodIndex >= 0 && e.periodIndex < count) fv[e.periodIndex] += e.value;
        } else if (!cfWeekly && wantWeekly) {
          for (const e of line.entries) {
            const wks = weeksByMonth[e.periodIndex] || [];
            if (wks.length) { const per = e.value / wks.length; wks.forEach((w) => { fv[w] += per; }); }
          }
        } else {
          for (const e of line.entries) {
            const m = weekMonthIdx(e.periodIndex);
            if (m >= 0 && m < 12) fv[m] += e.value;
          }
        }
        const key = by === 'Customer' ? cf.customerName : `${displayProduct(line.productName)} @ ${locationName(line.location)}`;
        let arr = map.get(key);
        if (!arr) { arr = new Array(count).fill(0) as number[]; map.set(key, arr); }
        for (let i = 0; i < count; i++) {
          arr[i] += getCellValue(cf.customerName, line.productName, line.location, i, wantWeekly, fv[i]).value;
        }
      }
    }
    return [...map.entries()]
      .map(([name, values]) => ({ name, values, total: values.reduce((s, v) => s + v, 0) }))
      .filter((r) => r.total !== 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  const salesForecastMatrixSheet = (sheetName: string, by: 'Customer' | 'Product', wantWeekly: boolean): SheetSpec => {
    const labels = wantWeekly ? WEEK_LABELS : MONTH_NAMES;
    const rows = buildSalesForecastMatrix(wantWeekly, by);
    return {
      sheetName,
      title: `Sales + ${typeLabel} (MT) by ${by} — ${selectedFY?.name || ''} (${wantWeekly ? 'Weekly' : 'Monthly'})`,
      subtitle: `Past periods = invoiced actuals; current month = MTD sales + remaining ${typeLabel.toLowerCase()} | ${rows.length} rows`,
      columns: [
        { header: by === 'Customer' ? 'Customer' : 'Product @ Location', key: 'name' },
        ...labels.map((label, i) => ({ header: label, key: `p${i}`, format: 'number' as const })),
        { header: 'Total (MT)', key: 'total', format: 'number' as const },
      ],
      rows: rows.map((r) => ({ name: r.name, total: r.total, ...Object.fromEntries(r.values.map((v, i) => [`p${i}`, v])) })),
    };
  };

  const forecastExportSheets = (): SheetSpec[] => [
    {
      sheetName: 'Customer Forecasts',
      title: `Customer Forecasts — ${selectedFY?.name || ''} (${forecastType})`,
      subtitle: `Generated ${new Date().toLocaleDateString()} | ${mergedForecasts.length} customers`,
      columns: [
        { header: 'Customer', key: 'customerName' },
        { header: 'View Mode', key: 'viewMode' },
        { header: '# Product Lines', key: 'lineCount', format: 'integer' },
        { header: 'Annual Total (MT)', key: 'annual', format: 'number' },
        { header: 'Avg Margin/MT (CAD)', key: 'avgMargin', format: 'currency' },
        { header: 'Total Margin (CAD)', key: 'totalMargin', format: 'currency' },
      ],
      rows: mergedForecasts.map(cf => {
        const st = getMarginStats(cf);
        return {
          customerName: cf.customerName,
          viewMode: cf.viewMode || 'Monthly',
          lineCount: cf.lines.length,
          annual: cf.lines.reduce((s, l) => s + l.entries.reduce((s2, e) => s2 + e.value, 0), 0),
          avgMargin: st.avg != null ? Math.round(st.avg * 100) / 100 : '',
          totalMargin: st.totalMargin ? Math.round(st.totalMargin * 100) / 100 : '',
        };
      }),
    },
    {
      sheetName: 'Margin per MT',
      title: `${typeLabel} Margin / MT (CAD) — ${selectedFY?.name || ''}`,
      subtitle: 'Margin per MT entered on each customer product line, by month (weekly forecasts averaged by volume)',
      columns: [
        { header: 'Customer', key: 'customer' },
        { header: 'Product', key: 'product' },
        { header: 'Location', key: 'location' },
        ...MONTH_NAMES.map((m, i) => ({ header: `${m} (CAD/MT)`, key: `m${i}`, format: 'currency' as const })),
        { header: 'Avg Margin/MT (CAD)', key: 'avg', format: 'currency' as const },
      ],
      rows: mergedForecasts.flatMap(cf => cf.lines
        .map(line => ({ line, margins: monthlyMarginsOf(cf, line) }))
        .filter(({ margins }) => margins.some(v => v != null))
        .map(({ line, margins }) => {
          const st = getMarginStats({ ...cf, lines: [line] });
          return {
            customer: cf.customerName, product: displayProduct(line.productName), location: locationName(line.location),
            ...Object.fromEntries(margins.map((v, i) => [`m${i}`, v ?? ''])),
            avg: st.avg != null ? Math.round(st.avg * 100) / 100 : '',
          };
        })),
    },
    {
      sheetName: 'Product Forecasts',
      title: `Product Forecasts — ${selectedFY?.name || ''} (${forecastType})`,
      subtitle: `${productForecastRows.length} product/location combinations`,
      columns: [
        { header: 'Product', key: 'productName' },
        { header: 'Location', key: 'location' },
        { header: 'Annual Total (MT)', key: 'annual', format: 'number' },
      ],
      rows: productForecastRows.map(r => ({ ...r, productName: displayProduct(r.productName), location: locationName(r.location) })),
    },
    {
      sheetName: 'By Product Group',
      title: `${typeLabel} by Product Group — ${selectedFY?.name || ''}`,
      subtitle: `${productGroupForecastRows.length} group/location rollups`,
      columns: [
        { header: 'Product Group', key: 'group' },
        { header: 'Product', key: 'product' },
        { header: 'Location', key: 'location' },
        { header: 'Annual (MT)', key: 'annual', format: 'number' },
      ],
      rows: productGroupForecastRows.flatMap(g => [
        { group: g.group, product: '(group total)', location: locationName(g.location), annual: g.annual },
        ...g.products.map(p => ({ group: g.group, product: displayProduct(p.productName), location: locationName(g.location), annual: p.annual })),
      ]),
    },
    {
      sheetName: 'Tolling Forecast',
      title: `Tolling Forecast — ${selectedFY?.name || ''}`,
      subtitle: `Forecast MT × tolling fee (+ tax) | ${tollingForecastRows.length} rows`,
      columns: [
        { header: 'Product Group', key: 'group' },
        { header: 'Location', key: 'locationLabel' },
        { header: 'Forecast (MT)', key: 'mt', format: 'number' },
        { header: 'Fee / MT', key: 'rate', format: 'number' },
        { header: 'Net Amount', key: 'net', format: 'number' },
        { header: 'Tax', key: 'tax', format: 'number' },
        { header: 'Total Tolling', key: 'total', format: 'number' },
        { header: 'Currency', key: 'currency' },
      ],
      rows: tollingForecastRows.map(r => ({ ...r, locationLabel: locationName(r.location) })),
    },
    {
      sheetName: 'Packaging Materials',
      title: `Packaging Material Requirements — ${selectedFY?.name || ''}`,
      subtitle: `Forecast units × Bill of Materials (+ shrinkage) | ${packagingNeeds.rows.length} materials`,
      columns: [
        { header: 'Material', key: 'materialName' },
        { header: 'Code', key: 'materialCode' },
        { header: 'Category', key: 'category' },
        { header: 'Supplier', key: 'supplier' },
        { header: 'Required Qty', key: 'qty', format: 'integer' },
        { header: 'Unit', key: 'unit' },
      ],
      rows: packagingNeeds.rows,
    },
    {
      sheetName: 'By Period',
      title: `${typeLabel} by Period — ${selectedFY?.name || ''} (by ${periodAggregateMode}, ${periodViewMode})`,
      subtitle: `${periodAggregateData.length} ${periodAggregateMode.toLowerCase()} rows`,
      columns: [
        { header: periodAggregateMode, key: 'name' },
        ...(periodViewMode === 'Weekly' ? WEEK_LABELS : MONTH_NAMES).map((label, i) => ({ header: label, key: `p${i}`, format: 'number' as const })),
        { header: 'Total (MT)', key: 'total', format: 'number' },
      ],
      rows: periodAggregateData.map(r => ({
        name: periodAggregateMode === 'Product' ? displayProduct(r.name) : r.name,
        total: r.total,
        ...Object.fromEntries(r.values.map((v, i) => [`p${i}`, v])),
      })),
    },
    salesForecastMatrixSheet('Product S+F Monthly', 'Product', false),
    salesForecastMatrixSheet('Product S+F Weekly', 'Product', true),
    salesForecastMatrixSheet('Customer S+F Monthly', 'Customer', false),
    salesForecastMatrixSheet('Customer S+F Weekly', 'Customer', true),
  ];
  return (
    <div>
      <PageBanner
        icon={<TrendingUp size={18} />}
        title={isProduction ? 'Production Forecast' : 'Sales Forecast & Budget'}
        count={isProduction ? sortedProductForecasts.length : mergedForecasts.length}
        exportSheets={forecastExportSheets}
        exportFileName={isProduction ? 'Production_Forecast' : 'Sales_Forecast'}
      />
    <div className="p-6 space-y-6">
      {/* ── Top Controls ──────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-4">
        {/* Fiscal Year */}
        <div className="relative">
          <label className="text-[10px] uppercase font-bold tracking-widest opacity-60 block mb-1">
            Fiscal Year
          </label>
          <div className="relative">
            <select
              value={selectedFiscalYearId}
              onChange={(e) => setSelectedFiscalYearId(e.target.value)}
              className="appearance-none w-48 px-3 py-2 pr-8 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
            >
              {fiscalYears.map((fy) => (
                <option key={fy.id} value={fy.id}>
                  {fy.name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>

        {/* Time Frame — scopes the customer table to a quarter / month */}
        <div className="relative">
          <label className="text-[10px] uppercase font-bold tracking-widest opacity-60 block mb-1">
            Time Frame
          </label>
          <div className="flex gap-2">
            <div className="relative">
              <select
                value={timeFrame}
                onChange={(e) => {
                  const tf = e.target.value as 'Annual' | 'Quarterly' | 'Monthly';
                  // Default the period picker to the current fiscal month/quarter.
                  if (selectedFY && currentPeriodIdx >= 0) {
                    setTimeFrameMonth(currentPeriodIdx);
                    const p = selectedFY.periods[currentPeriodIdx];
                    const q = selectedFY.quarters.find(x => p.startDate >= x.startDate && p.endDate <= x.endDate);
                    setTimeFrameQuarter(q ? q.quarterNumber - 1 : Math.floor(currentPeriodIdx / 3));
                  }
                  setTimeFrame(tf);
                }}
                className="appearance-none w-36 px-3 py-2 pr-8 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
              >
                <option value="Annual">Annual</option>
                <option value="Quarterly">Quarterly</option>
                <option value="Monthly">Monthly</option>
              </select>
              <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
            {timeFrame === 'Quarterly' && (
              <div className="relative">
                <select
                  value={timeFrameQuarter}
                  onChange={(e) => setTimeFrameQuarter(Number(e.target.value))}
                  className="appearance-none w-24 px-3 py-2 pr-8 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
                >
                  {[0, 1, 2, 3].map(q => (
                    <option key={q} value={q}>{selectedFY?.quarters.find(x => x.quarterNumber === q + 1)?.name || `Q${q + 1}`}</option>
                  ))}
                </select>
                <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            )}
            {timeFrame === 'Monthly' && (
              <div className="relative">
                <select
                  value={timeFrameMonth}
                  onChange={(e) => setTimeFrameMonth(Number(e.target.value))}
                  className="appearance-none w-40 px-3 py-2 pr-8 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
                >
                  {(selectedFY?.periods.length ? selectedFY.periods : Array.from({ length: 12 }, (_, i) => ({ name: `Period ${i + 1}` }))).map((p, i) => (
                    <option key={i} value={i}>{p.name}</option>
                  ))}
                </select>
                <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            )}
          </div>
        </div>

        {/* Type Toggle */}
        <div className="relative">
          <label className="text-[10px] uppercase font-bold tracking-widest opacity-60 block mb-1">
            Type
          </label>
          <div className="relative">
            <select
              value={forecastType}
              onChange={(e) => setForecastType(e.target.value as 'Forecast' | 'Budget')}
              className="appearance-none w-40 px-3 py-2 pr-8 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
            >
              <option value="Forecast">Forecast</option>
              <option value="Budget">Budget</option>
            </select>
            <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>

        {/* Units — the customer table in MT, or Margin / MT (CAD) */}
        <div className="relative">
          <label className="text-[10px] uppercase font-bold tracking-widest opacity-60 block mb-1">
            Units
          </label>
          <div className="relative">
            <select
              value={tableUnits}
              onChange={(e) => setTableUnits(e.target.value as 'MT' | 'Margin')}
              className="appearance-none w-44 px-3 py-2 pr-8 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
            >
              <option value="MT">MT</option>
              <option value="Margin">Margin/MT (CAD)</option>
            </select>
            <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>

        {isBudgetFullyLocked && (
          <div className="flex items-center gap-1 text-xs text-red-600 mt-5">
            <Lock size={14} />
            <span className="uppercase tracking-widest font-bold">Budget Locked</span>
          </div>
        )}

        {/* Auto-Populate + Clear All + CSV template/import */}
        {!isProduction && (
        <div className="mt-5 ml-auto flex items-center gap-2">
          <input
            ref={importFileRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) handleImportForecastCsv(f); }}
          />
          <button
            onClick={downloadForecastTemplate}
            className="flex items-center gap-1.5 px-4 py-2 border border-[#141414] text-xs font-bold uppercase tracking-widest hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors"
            title={`Download a CSV template (Customer, Product, Location, Jan–Dec) pre-filled with the current ${typeLabel.toLowerCase()} data`}
          >
            <Download size={14} />
            Template
          </button>
          <button
            onClick={() => importFileRef.current?.click()}
            className="flex items-center gap-1.5 px-4 py-2 border border-[#141414] text-xs font-bold uppercase tracking-widest hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors"
            title={`Import an annual ${typeLabel.toLowerCase()} by customer / product / month from the CSV template (replaces each imported customer's ${typeLabel.toLowerCase()})`}
          >
            <Upload size={14} />
            Import CSV
          </button>
          <button
            onClick={() => {
              if (!selectedFY) return;
              if (!confirm(`Delete ALL ${typeLabel.toLowerCase()} data for EVERY customer in ${selectedFY.name}? This clears the slate — use Auto-Populate afterwards to rebuild from invoices and orders.`)) return;
              onUpdateCustomerForecasts(customerForecasts.filter(
                (cf) => !(cf.fiscalYearId === selectedFY.id && cf.type === forecastType)
              ));
            }}
            className="flex items-center gap-1.5 px-4 py-2 border border-red-500 text-red-600 text-xs font-bold uppercase tracking-widest hover:bg-red-500 hover:text-white transition-colors"
            title={`Delete every customer's ${typeLabel.toLowerCase()} for this fiscal year to start fresh`}
          >
            <Eraser size={14} />
            Clear All {typeLabel}s
          </button>
          <button
            onClick={handleAutoPopulate}
            className="flex items-center gap-1.5 px-4 py-2 bg-[#141414] text-[#E4E3E0] text-xs font-bold uppercase tracking-widest hover:bg-[#2a2a2a] transition-colors shadow-[2px_2px_0px_0px_rgba(20,20,20,0.3)]"
            title="Auto-populate forecast from invoiced sales and un-invoiced orders using monthly averages × 12"
          >
            <BarChart3 size={14} />
            Auto-Populate {typeLabel}
          </button>
        </div>
        )}
      </div>

      {/* ── Customer Forecast — standardized DataTable. Row click opens the
          forecast-entry modal; the Edit/Delete Actions column is gone (Delete
          now lives in that modal's header). The customer search box is kept
          above the table. ── */}
      {!isProduction && (
      <div className="space-y-2">
        <div className="flex items-center gap-2 bg-white border border-[#141414] px-3 py-2">
          <Search size={12} className="opacity-50" />
          <input
            type="text"
            value={customerSearch}
            onChange={(e) => setCustomerSearch(e.target.value)}
            placeholder="Search customers..."
            className="flex-1 bg-transparent text-xs focus:outline-none placeholder:opacity-40"
          />
          {customerSearch && <button onClick={() => setCustomerSearch('')} className="opacity-50 hover:opacity-100"><X size={12} /></button>}
          {/* Start a forecast for a customer not yet in the table (only customers
              WITH forecast data are listed as rows). */}
          <select
            value=""
            onChange={(e) => { if (e.target.value) openCustomerModal(e.target.value); }}
            className="bg-white border border-[#141414] px-2 py-1 text-xs outline-none max-w-[240px]"
            title="Open the forecast editor for a customer without any forecast yet"
          >
            <option value="">+ Add customer forecast…</option>
            {mergedForecasts
              .filter(cf => cf.lines.length === 0)
              .sort((a, b) => a.customerName.localeCompare(b.customerName))
              .map(cf => <option key={cf.customerId} value={cf.customerId}>{cf.customerName}</option>)}
          </select>
        </div>
        <DataTable<CustomerForecast>
          title={`Customer ${typeLabel}${tableUnits === 'Margin' ? ' — Margin/MT (CAD)' : ''}`}
          storageKey={tableUnits === 'Margin' ? 'customer-forecast-margin' : undefined}
          columns={tableUnits === 'Margin' ? [
            { key: 'customerNumber', label: 'Customer No.', mono: true, render: (cf) => cf.customerNumber || '—' },
            { key: 'customerName', label: 'Customer Name', bold: true },
            { key: 'location', label: 'Location', render: (cf) => rowLocationLabel(cf), sortValue: (cf) => rowLocationLabel(cf) },
            {
              key: 'volume', label: `Sales + ${typeLabel} (MT)`, align: 'right', mono: true,
              sortValue: (cf) => getMarginStats(cf).volume,
              render: (cf) => getMarginStats(cf).volume.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
            },
            {
              key: 'avgMargin', label: 'Avg Margin/MT (CAD)', align: 'right', mono: true, bold: true,
              sortValue: (cf) => getMarginStats(cf).avg ?? -1,
              render: (cf) => { const a = getMarginStats(cf).avg; return a != null ? `$${a.toFixed(2)}` : '—'; },
            },
            {
              key: 'totalMargin', label: 'Total Margin (CAD)', align: 'right', mono: true,
              sortValue: (cf) => getMarginStats(cf).totalMargin,
              render: (cf) => { const t = getMarginStats(cf).totalMargin; return t ? `$${Math.round(t).toLocaleString()}` : '—'; },
            },
          ] : [
            { key: 'customerNumber', label: 'Customer No.', mono: true, render: (cf) => cf.customerNumber || '—' },
            { key: 'customerName', label: 'Customer Name', bold: true },
            // All of the customer's forecast sites, not just their default one.
            { key: 'location', label: 'Location', render: (cf) => rowLocationLabel(cf), sortValue: (cf) => rowLocationLabel(cf) },
            {
              key: 'sales', label: 'Sales (MT)', align: 'right', mono: true,
              sortValue: (cf) => getSalesAndForecast(cf).sales,
              render: (cf) => getSalesAndForecast(cf).sales.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
            },
            {
              key: 'orders', label: 'Orders (MT)', align: 'right', mono: true,
              sortValue: (cf) => ordersOnHandFor(cf),
              render: (cf) => ordersOnHandFor(cf).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
            },
            {
              key: 'forecast', label: `${typeLabel} (MT)`, align: 'right', mono: true,
              sortValue: (cf) => getSalesAndForecast(cf).forecast,
              render: (cf) => getSalesAndForecast(cf).forecast.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
            },
            {
              key: 'annual', label: timeFrame === 'Monthly' ? 'Sales + Orders (MT)' : `Sales + ${typeLabel} Total (MT)`, align: 'right', mono: true, bold: true,
              sortValue: (cf) => getRowTotal(cf),
              render: (cf) => getRowTotal(cf).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
            },
            {
              key: 'delete', label: 'Actions', sortable: false, align: 'right',
              render: (cf) => (
                <button
                  onClick={(e) => { e.stopPropagation(); handleDeleteForecast(cf.customerId); }}
                  className="p-1.5 text-red-500 hover:bg-red-50 transition-colors"
                  title={`Delete this customer's ${typeLabel.toLowerCase()}`}
                >
                  <Trash2 size={13} />
                </button>
              ),
            },
          ]}
          rows={sortedCustomerForecasts}
          footerCells={sortedCustomerForecasts.length > 0 && tableUnits === 'Margin' ? (() => {
            let volume = 0, mv = 0, tm = 0;
            for (const cf of sortedCustomerForecasts) { const st = getMarginStats(cf); volume += st.volume; mv += st.marginVolume; tm += st.totalMargin; }
            return {
              customerNumber: 'Total',
              customerName: `${sortedCustomerForecasts.length} customer${sortedCustomerForecasts.length === 1 ? '' : 's'}`,
              volume: volume.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
              avgMargin: mv > 0 ? `$${(tm / mv).toFixed(2)}` : '—',
              totalMargin: tm ? `$${Math.round(tm).toLocaleString()}` : '—',
            };
          })() : sortedCustomerForecasts.length > 0 ? (() => {
            const fmt = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
            let sales = 0, orders = 0, forecast = 0;
            for (const cf of sortedCustomerForecasts) {
              const sf = getSalesAndForecast(cf);
              sales += sf.sales; forecast += sf.forecast; orders += ordersOnHandFor(cf);
            }
            return {
              customerNumber: 'Total',
              customerName: `${sortedCustomerForecasts.length} customer${sortedCustomerForecasts.length === 1 ? '' : 's'}`,
              sales: fmt(sales),
              orders: fmt(orders),
              forecast: fmt(forecast),
              annual: fmt(timeFrame === 'Monthly' ? sales + orders : sales + forecast),
            };
          })() : undefined}
          getRowKey={(cf) => cf.customerId}
          onRowClick={(cf) => openCustomerModal(cf.customerId)}
          emptyMessage="No customers found."
        />
      </div>
      )}

      {/* ── Product Forecast Table ────────────────────────────────────────── */}
      {isProduction && (
      <div>
        <div className="bg-[#141414] text-[#E4E3E0] px-4 py-3 flex items-center justify-between">
          <h2 className="text-xs font-bold uppercase tracking-widest">
            Product {typeLabel}
          </h2>
          <div className="flex items-center gap-2 bg-[#2a2a2a] border border-[#E4E3E0]/20 px-3 py-1.5">
            <Search size={12} className="opacity-50" />
            <input
              type="text"
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
              placeholder="Search products..."
              className="bg-transparent text-[#E4E3E0] text-xs focus:outline-none w-48 placeholder:text-[#E4E3E0]/40"
            />
            {productSearch && <button onClick={() => setProductSearch('')} className="opacity-50 hover:opacity-100"><X size={12} /></button>}
          </div>
        </div>
        <div className="overflow-x-auto border border-[#141414] border-t-0 shadow-[4px_4px_0px_0px_rgba(20,20,20,1)]">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 border-b border-[#141414]">
                <th className="text-left px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60">
                  <SortHeader label="Product Name" sortKey="productName" current={productSort} onToggle={toggleProductSort} />
                </th>
                <th className="text-left px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60">
                  <SortHeader label="Location" sortKey="location" current={productSort} onToggle={toggleProductSort} />
                </th>
                <th className="text-right px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60">
                  <div className="flex justify-end"><SortHeader label={`Annual ${typeLabel} (MT)`} sortKey="annual" current={productSort} onToggle={toggleProductSort} /></div>
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedProductForecasts.map((row) => (
                <tr
                  key={`${row.productName}|${row.location}`}
                  className="border-b border-gray-200 hover:bg-gray-50 cursor-pointer transition-colors"
                  onClick={() => {
                    setViewingProduct({ productName: row.productName, location: row.location });
                    setProductViewMode('Monthly');
                    setProductViewModalOpen(true);
                  }}
                >
                  <td className="px-4 py-2 font-medium">{displayProduct(row.productName)}</td>
                  <td className="px-4 py-2">{locationName(row.location)}</td>
                  <td className="px-4 py-2 text-right font-mono">
                    {row.annual.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                  </td>
                </tr>
              ))}
              {sortedProductForecasts.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-4 py-8 text-center text-gray-400">
                    No product {typeLabel.toLowerCase()} data yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* ── Forecast by Product Group ─────────────────────────────────────── */}
      {isProduction && (
      <div>
        <div className="bg-[#141414] text-[#E4E3E0] px-4 py-3 flex items-center justify-between">
          <h2 className="text-xs font-bold uppercase tracking-widest">
            {typeLabel} by Product Group
          </h2>
        </div>
        <div className="overflow-x-auto border border-[#141414] border-t-0 shadow-[4px_4px_0px_0px_rgba(20,20,20,1)]">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 border-b border-[#141414]">
                <th className="text-left px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60">Product Group / Product</th>
                <th className="text-left px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60">Location</th>
                <th className="text-right px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60">Annual {typeLabel} (MT)</th>
              </tr>
            </thead>
            <tbody>
              {productGroupForecastRows.flatMap((g) => [
                <tr key={`${g.group}|${g.location}`} className="border-b border-[#141414]/20 bg-[#F5F5F5] font-bold">
                  <td className="px-4 py-2 uppercase tracking-wide">{g.group}</td>
                  <td className="px-4 py-2">{locationName(g.location)}</td>
                  <td className="px-4 py-2 text-right font-mono">{g.annual.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                </tr>,
                ...g.products.map((p) => (
                  <tr key={`${g.group}|${g.location}|${p.productName}`} className="border-b border-gray-200 hover:bg-gray-50">
                    <td className="px-4 py-1.5 pl-8 opacity-80">{displayProduct(p.productName)}</td>
                    <td className="px-4 py-1.5 opacity-80">{locationName(g.location)}</td>
                    <td className="px-4 py-1.5 text-right font-mono opacity-80">{p.annual.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                  </tr>
                )),
              ])}
              {productGroupForecastRows.length === 0 && (
                <tr><td colSpan={3} className="px-4 py-8 text-center text-gray-400">No product {typeLabel.toLowerCase()} data yet.</td></tr>
              )}
              {productGroupForecastRows.length > 0 && (
                <tr className="bg-[#141414] text-[#E4E3E0] font-black">
                  <td className="px-4 py-2 uppercase tracking-widest">Total</td>
                  <td className="px-4 py-2" />
                  <td className="px-4 py-2 text-right font-mono">{productGroupForecastRows.reduce((s, g) => s + g.annual, 0).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* ── Tolling Forecast ──────────────────────────────────────────────── */}
      {!isProduction && (
      <div>
        <div className="bg-[#141414] text-[#E4E3E0] px-4 py-3 flex items-center justify-between">
          <h2 className="text-xs font-bold uppercase tracking-widest">Tolling Forecast</h2>
          <span className="text-[10px] uppercase tracking-widest opacity-60">Forecast MT × tolling fee (+ tax)</span>
        </div>
        <div className="overflow-x-auto border border-[#141414] border-t-0 shadow-[4px_4px_0px_0px_rgba(20,20,20,1)]">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 border-b border-[#141414] text-[10px] uppercase tracking-widest font-bold opacity-60">
                <th className="text-left px-4 py-2">Product Group</th>
                <th className="text-left px-4 py-2">Location</th>
                <th className="text-right px-4 py-2">Forecast (MT)</th>
                <th className="text-right px-4 py-2">Fee / MT</th>
                <th className="text-right px-4 py-2">Net Amount</th>
                <th className="text-right px-4 py-2">Tax</th>
                <th className="text-right px-4 py-2">Total Tolling</th>
                <th className="text-left px-4 py-2">Currency</th>
              </tr>
            </thead>
            <tbody>
              {tollingForecastRows.map((r) => (
                <tr key={`${r.group}|${r.location}`} className="border-b border-gray-200 hover:bg-gray-50">
                  <td className="px-4 py-2 font-medium">{r.group}</td>
                  <td className="px-4 py-2">{locationName(r.location)}</td>
                  <td className="px-4 py-2 text-right font-mono">{r.mt.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                  <td className="px-4 py-2 text-right font-mono">{r.rate ? r.rate.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'}</td>
                  <td className="px-4 py-2 text-right font-mono">{r.net.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  <td className="px-4 py-2 text-right font-mono">{r.tax.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  <td className="px-4 py-2 text-right font-mono font-bold">{r.total.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  <td className="px-4 py-2">{r.currency || '—'}</td>
                </tr>
              ))}
              {tollingForecastRows.length === 0 && (
                <tr><td colSpan={8} className="px-4 py-8 text-center text-gray-400">No forecast volume to toll yet.</td></tr>
              )}
              {tollingForecastRows.length > 0 && (() => {
                const currs = Array.from(new Set(tollingForecastRows.map(r => r.currency).filter(Boolean)));
                const cur = currs.length === 1 ? ` ${currs[0]}` : '';
                const f2 = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                return (
                  <tr className="bg-[#141414] text-[#E4E3E0] font-black">
                    <td className="px-4 py-2 uppercase tracking-widest" colSpan={2}>Total</td>
                    <td className="px-4 py-2 text-right font-mono">{tollingForecastRows.reduce((s, r) => s + r.mt, 0).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                    <td className="px-4 py-2"></td>
                    <td className="px-4 py-2 text-right font-mono">{f2(tollingForecastRows.reduce((s, r) => s + r.net, 0))}{cur}</td>
                    <td className="px-4 py-2 text-right font-mono">{f2(tollingForecastRows.reduce((s, r) => s + r.tax, 0))}{cur}</td>
                    <td className="px-4 py-2 text-right font-mono">{f2(tollingForecastRows.reduce((s, r) => s + r.total, 0))}{cur}</td>
                    <td className="px-4 py-2"></td>
                  </tr>
                );
              })()}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* ── Packaging Material Requirements (from forecast BOM) ───────────── */}
      {isProduction && (
      <div>
        <div className="bg-[#141414] text-[#E4E3E0] px-4 py-3 flex items-center justify-between">
          <h2 className="text-xs font-bold uppercase tracking-widest">Packaging Material Requirements</h2>
          <span className="text-[10px] uppercase tracking-widest opacity-60">Forecast units × Bill of Materials (+ shrinkage)</span>
        </div>
        <div className="overflow-x-auto border border-[#141414] border-t-0 shadow-[4px_4px_0px_0px_rgba(20,20,20,1)]">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 border-b border-[#141414] text-[10px] uppercase tracking-widest font-bold opacity-60">
                <th className="text-left px-4 py-2">Material</th>
                <th className="text-left px-4 py-2">Code</th>
                <th className="text-left px-4 py-2">Category</th>
                <th className="text-left px-4 py-2">Supplier</th>
                <th className="text-right px-4 py-2">Required Qty</th>
                <th className="text-left px-4 py-2">Unit</th>
              </tr>
            </thead>
            <tbody>
              {packagingNeeds.rows.map((m) => (
                <tr key={`${m.materialName}|${m.unit}`} onClick={() => { setViewingMaterial({ key: `${(m.materialName || '').trim().toLowerCase()}|${(m.unit || '').trim().toLowerCase()}`, materialName: m.materialName, unit: m.unit }); setProductViewMode('Monthly'); }} className="border-b border-gray-200 hover:bg-gray-50 cursor-pointer">
                  <td className="px-4 py-2 font-medium">{m.materialName}</td>
                  <td className="px-4 py-2 font-mono">{m.materialCode || '—'}</td>
                  <td className="px-4 py-2">{m.category || '—'}</td>
                  <td className="px-4 py-2">{m.supplier || '—'}</td>
                  <td className="px-4 py-2 text-right font-mono font-bold">{m.qty.toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                  <td className="px-4 py-2">{m.unit || '—'}</td>
                </tr>
              ))}
              {packagingNeeds.rows.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">No Bill-of-Materials packaging linked to forecast products yet. Add a BOM (and net weight) on QA products to see requirements here.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {packagingNeeds.skippedNoWeight > 0 && (
          <p className="text-[10px] opacity-50 italic mt-1">{packagingNeeds.skippedNoWeight} forecast product(s) have a BOM but no net weight set, so they can't be converted to units — set net weight on those QA products to include them.</p>
        )}
      </div>
      )}

      {/* ── Forecast by Period View ───────────────────────────────────────── */}
      {!isProduction && (
      <div>
        <div className="bg-[#141414] text-[#E4E3E0] px-4 py-3 flex items-center justify-between">
          <h2 className="text-xs font-bold uppercase tracking-widest">
            {typeLabel} by Period
          </h2>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <label className="text-[10px] uppercase font-bold opacity-60">Aggregate by:</label>
              <select
                value={periodAggregateMode}
                onChange={(e) => setPeriodAggregateMode(e.target.value as 'Customer' | 'Product')}
                className="bg-[#2a2a2a] border border-[#E4E3E0]/20 text-[#E4E3E0] text-xs px-2 py-1 focus:outline-none"
              >
                <option value="Customer">Customer</option>
                <option value="Product">Product</option>
              </select>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-[10px] uppercase font-bold opacity-60">View:</label>
              <select
                value={periodViewMode}
                onChange={(e) => setPeriodViewMode(e.target.value as 'Monthly' | 'Weekly')}
                className="bg-[#2a2a2a] border border-[#E4E3E0]/20 text-[#E4E3E0] text-xs px-2 py-1 focus:outline-none"
              >
                <option value="Monthly">Monthly</option>
                <option value="Weekly">Weekly</option>
              </select>
            </div>
          </div>
        </div>
        <div className="overflow-x-auto border border-[#141414] border-t-0 shadow-[4px_4px_0px_0px_rgba(20,20,20,1)]">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 border-b border-[#141414]">
                <th className="text-left px-4 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 min-w-[150px]">
                  {periodAggregateMode}
                </th>
                {(periodViewMode === 'Monthly' ? MONTH_NAMES : WEEK_LABELS).map((label, idx) => {
                  const isPast = periodViewMode === 'Monthly'
                    ? selectedFY && idx < selectedFY.periods.length && isPeriodPast(selectedFY.periods[idx])
                    : selectedFY && isWeekPast(idx, selectedFY.startDate);
                  return (
                    <th
                      key={idx}
                      className={`text-right px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 min-w-[70px] ${
                        isPast ? 'bg-gray-100' : ''
                      }`}
                    >
                      {label}
                    </th>
                  );
                })}
                <th className="text-right px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 min-w-[80px]">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {periodAggregateData.map((row) => {
                const periodTotals = new Array(periodViewMode === 'Monthly' ? 12 : 52).fill(0) as number[];
                return (
                  <tr key={row.name} className="border-b border-gray-200 hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-2 font-medium">{row.name}</td>
                    {row.values.map((value, idx) => {
                      const isPast = periodViewMode === 'Monthly'
                        ? selectedFY && idx < selectedFY.periods.length && isPeriodPast(selectedFY.periods[idx])
                        : selectedFY && isWeekPast(idx, selectedFY.startDate);
                      periodTotals[idx] += value;
                      return (
                        <td
                          key={idx}
                          className={`text-right px-3 py-2 font-mono text-[11px] ${
                            isPast ? 'bg-gray-100 text-gray-500' : ''
                          }`}
                        >
                          {value > 0 ? value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—'}
                        </td>
                      );
                    })}
                    <td className="px-3 py-2 text-right font-mono font-bold text-[11px]">
                      {row.total.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                    </td>
                  </tr>
                );
              })}
              {periodAggregateData.length === 0 && (
                <tr>
                  <td colSpan={periodViewMode === 'Monthly' ? 13 : 53} className="px-4 py-8 text-center text-gray-400">
                    No {periodAggregateMode.toLowerCase()} {typeLabel.toLowerCase()} data yet.
                  </td>
                </tr>
              )}
              {/* Totals row */}
              {periodAggregateData.length > 0 && (
                <tr className="bg-gray-50 border-t-2 border-[#141414] font-bold">
                  <td className="px-4 py-2">Totals</td>
                  {(() => {
                    const totals = new Array(periodViewMode === 'Monthly' ? 12 : 52).fill(0) as number[];
                    for (const row of periodAggregateData) {
                      row.values.forEach((v, i) => {
                        totals[i] += v;
                      });
                    }
                    return totals.map((total, idx) => {
                      const isPast = periodViewMode === 'Monthly'
                        ? selectedFY && idx < selectedFY.periods.length && isPeriodPast(selectedFY.periods[idx])
                        : selectedFY && isWeekPast(idx, selectedFY.startDate);
                      return (
                        <td
                          key={idx}
                          className={`text-right px-3 py-2 font-mono text-[11px] ${
                            isPast ? 'bg-gray-100 text-gray-500' : ''
                          }`}
                        >
                          {total > 0 ? total.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—'}
                        </td>
                      );
                    });
                  })()}
                  <td className="px-3 py-2 text-right font-mono text-[11px]">
                    {periodAggregateData.reduce((s, r) => s + r.total, 0).toLocaleString(undefined, {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 1
                    })}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* ── Customer Forecast Modal ───────────────────────────────────────── */}
      <AnimatePresence>
        {customerModalOpen && editingCf && selectedFY && (
          <div
            className="fixed inset-0 z-[200] flex items-center-safe justify-center p-4 bg-[#141414]/80 backdrop-blur-md overflow-y-auto"
          >
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              className="bg-white border border-[#141414] shadow-[12px_12px_0px_0px_rgba(20,20,20,1)] w-full max-w-[95vw] max-h-[90vh] overflow-hidden flex flex-col"
              onClick={(e: React.MouseEvent) => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div className="bg-[#141414] text-[#E4E3E0] p-4 flex justify-between items-center shrink-0">
                <h3 className="text-xs font-bold uppercase tracking-widest">
                  {editingCf.lines.length > 0 ? 'Edit' : 'Add'} Customer {typeLabel} &mdash;{' '}
                  {editingCf.customerName}
                  {selectedFY?.name ? <span className="opacity-60"> &middot; {selectedFY.name}</span> : ''}
                </h3>
                <div className="flex items-center gap-1">
                  {/* Clear empties the product rows but keeps the customer's
                      forecast record; Delete removes the record entirely. */}
                  {modalLines.length > 0 && (
                    <button
                      onClick={handleClearForecast}
                      className="px-3 py-1 border border-amber-400 text-amber-300 text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-amber-500 hover:text-white transition-colors"
                      title={`Clear all ${typeLabel.toLowerCase()} rows for this customer`}
                    >
                      <Eraser size={12} /> Clear Forecast
                    </button>
                  )}
                  {/* Delete moved here from the table's old Actions column. */}
                  {editingCf.lines.length > 0 && (
                    <button
                      onClick={() => {
                        handleDeleteForecast(editingCf.customerId);
                        setCustomerModalOpen(false);
                        setEditingCustomerId(null);
                      }}
                      className="px-3 py-1 border border-red-400 text-red-300 text-[10px] font-bold uppercase flex items-center gap-1.5 hover:bg-red-500 hover:text-white transition-colors"
                      title={`Delete ${typeLabel}`}
                    >
                      <Trash2 size={12} /> Delete
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setCustomerModalOpen(false);
                      setEditingCustomerId(null);
                    }}
                    className="p-1 hover:bg-white/20 transition-colors"
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>

              {/* Modal Toolbar */}
              <div className="flex flex-wrap items-center gap-4 px-4 py-3 border-b border-gray-200 shrink-0">
                {/* View Mode Toggle */}
                <div className="flex items-center gap-2">
                  <label className="text-[10px] uppercase font-bold tracking-widest opacity-60">
                    View
                  </label>
                  <div className="relative">
                    <select
                      value={modalViewMode}
                      onChange={(e) => switchModalViewMode(e.target.value as 'Monthly' | 'Weekly')}
                      className="appearance-none px-3 py-1.5 pr-7 border border-[#141414] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#141414]"
                    >
                      <option value="Monthly">Monthly</option>
                      <option value="Weekly">Weekly</option>
                    </select>
                    <ChevronDown
                      size={12}
                      className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                    />
                  </div>
                </div>

                {/* Year — view this customer's forecast for another fiscal year */}
                <div className="flex items-center gap-2">
                  <label className="text-[10px] uppercase font-bold tracking-widest opacity-60">
                    Year
                  </label>
                  <div className="relative">
                    <select
                      value={selectedFiscalYearId}
                      onChange={(e) => switchModalYear(e.target.value)}
                      className="appearance-none px-3 py-1.5 pr-7 border border-[#141414] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#141414]"
                    >
                      {fiscalYears.map((fy) => (
                        <option key={fy.id} value={fy.id}>
                          {fy.name}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      size={12}
                      className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                    />
                  </div>
                </div>

                {/* Units — edit MT volumes or Margin / MT (CAD) */}
                <div className="flex items-center gap-2">
                  <label className="text-[10px] uppercase font-bold tracking-widest opacity-60">
                    Units
                  </label>
                  <div className="relative">
                    <select
                      value={modalUnits}
                      onChange={(e) => setModalUnits(e.target.value as 'MT' | 'Margin')}
                      className="appearance-none px-3 py-1.5 pr-7 border border-[#141414] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#141414]"
                    >
                      <option value="MT">MT</option>
                      <option value="Margin">Margin/MT (CAD)</option>
                    </select>
                    <ChevronDown
                      size={12}
                      className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                    />
                  </div>
                </div>

                {/* Budget lock indicator */}
                {forecastType === 'Budget' && isBudgetLockedForYear(selectedFY) && (
                  <div className="flex items-center gap-1 text-xs text-red-600">
                    <Lock size={12} />
                    <span className="uppercase tracking-widest font-bold text-[10px]">Locked</span>
                  </div>
                )}

                {/* Add Product */}
                <div className="relative ml-auto">
                  <button
                    onClick={() => setAddProductDropdownOpen(!addProductDropdownOpen)}
                    className="flex items-center gap-1 px-3 py-1.5 bg-[#141414] text-[#E4E3E0] text-xs font-bold uppercase tracking-widest hover:bg-[#2a2a2a] transition-colors"
                  >
                    <Plus size={12} />
                    Add Product
                  </button>

                  {addProductDropdownOpen && (
                    <div className="absolute right-0 top-full mt-1 z-50 bg-white border border-[#141414] shadow-[4px_4px_0px_0px_rgba(20,20,20,1)] w-72">
                      <div className="p-3 space-y-2">
                        <input
                          type="text"
                          value={addProductSearch}
                          onChange={(e) => setAddProductSearch(e.target.value)}
                          placeholder="Search products..."
                          className="w-full px-3 py-1.5 border border-[#141414] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#141414]"
                        />
                        <div className="relative">
                          <select
                            value={addProductLocation}
                            onChange={(e) => setAddProductLocation(e.target.value)}
                            className="appearance-none w-full px-3 py-1.5 pr-7 border border-[#141414] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#141414]"
                          >
                            <option value="">All Locations</option>
                            {/* Active sites only — a NEW forecast line cannot be
                                created at a closed plant. */}
                            {locations.filter((loc) => loc.active !== false).map((loc) => (
                              <option key={loc.id} value={loc.name}>
                                {loc.name}
                              </option>
                            ))}
                          </select>
                          <ChevronDown
                            size={12}
                            className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                          />
                        </div>
                      </div>
                      <div className="max-h-48 overflow-y-auto border-t border-gray-200">
                        {filteredAvailableProducts.length === 0 && (
                          <div className="px-3 py-4 text-center text-xs text-gray-400">
                            No products found.
                          </div>
                        )}
                        {filteredAvailableProducts.map((p) => (
                          <button
                            key={`${p.name}|${p.location}`}
                            onClick={() => handleAddProductLine(p.name, p.location)}
                            className="w-full text-left px-3 py-2 text-xs hover:bg-gray-100 border-b border-gray-100 transition-colors"
                          >
                            <span className="font-medium">{productToShortform?.(p.name) || p.name}</span>
                            <span className="ml-2 text-gray-400">{p.location}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Modal Table */}
              <div className="flex-1 overflow-auto p-4">
                {modalLines.length === 0 ? (
                  <div className="text-center py-12 text-sm text-gray-400">
                    No products added yet. Click &quot;Add Product&quot; to begin.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-gray-50">
                          <th rowSpan={splitIdx >= 0 ? 2 : 1} className="sticky left-0 z-10 bg-gray-50 text-left px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 min-w-[180px]">
                            Product
                          </th>
                          {modalHeaders.map((h, i) => {
                            if (i === splitIdx) {
                              return (
                                <th key={i} colSpan={4} className="text-center px-2 py-1.5 text-[10px] uppercase tracking-widest font-bold border border-gray-200 bg-emerald-50 text-emerald-900">
                                  {h} <span className="normal-case tracking-normal font-normal opacity-70">(current month · {currentMonthDaySplit.daysLeft} of {currentMonthDaySplit.totalDays} days left)</span>
                                </th>
                              );
                            }
                            const editable = isCellEditable(i, modalViewMode === 'Weekly');
                            const locked =
                              forecastType === 'Budget' &&
                              (modalViewMode === 'Weekly'
                                ? isBudgetLockedForWeek(i, selectedFY)
                                : isBudgetLockedForPeriod(i, selectedFY));
                            return (
                              <th
                                key={i}
                                rowSpan={splitIdx >= 0 ? 2 : 1}
                                className={`text-center px-2 py-2 text-[10px] uppercase tracking-widest font-bold border border-gray-200 min-w-[72px] ${
                                  !editable ? 'bg-gray-100 text-gray-500' : 'opacity-60'
                                }`}
                              >
                                <div className="flex items-center-safe justify-center gap-0.5">
                                  {h}
                                  {locked && <Lock size={8} className="text-red-500" />}
                                </div>
                                {i === currentMonthCol && <div className="text-[8px] normal-case tracking-normal font-normal text-emerald-700">current month</div>}
                              </th>
                            );
                          })}
                          <th rowSpan={splitIdx >= 0 ? 2 : 1} className="text-center px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 min-w-[80px]"
                            title={splitIdx >= 0 ? 'Past months = invoiced sales; current month = Sales MTD + Orders + Remaining; future months = forecast' : undefined}>
                            Total
                          </th>
                          <th rowSpan={splitIdx >= 0 ? 2 : 1} className="text-center px-2 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 w-10">
                            {/* Delete column */}
                          </th>
                        </tr>
                        {splitIdx >= 0 && (
                          <tr className="bg-emerald-50 text-emerald-900">
                            <th className="text-center px-2 py-1 text-[9px] uppercase tracking-widest font-bold border border-gray-200 min-w-[72px]" title="The complete forecast for this month (not added to the Total; only its remaining pro-rata share is)">Forecast</th>
                            <th className="text-center px-2 py-1 text-[9px] uppercase tracking-widest font-bold border border-gray-200 min-w-[64px]" title="Invoiced so far this month">Sales MTD</th>
                            <th className="text-center px-2 py-1 text-[9px] uppercase tracking-widest font-bold border border-gray-200 min-w-[64px]" title="Open orders shipping this month, not yet invoiced">Orders</th>
                            <th className="text-center px-2 py-1 text-[9px] uppercase tracking-widest font-bold border border-gray-200 min-w-[64px]" title={`Pro-rata forecast for the rest of the month: forecast × ${currentMonthDaySplit.daysLeft} ÷ ${currentMonthDaySplit.totalDays} days`}>Remaining</th>
                          </tr>
                        )}
                      </thead>
                      <tbody>
                        {modalLines.map((line) => {
                          const lineTotal = (() => {
                            let sum = 0;
                            for (let i = 0; i < modalColumnCount; i++) {
                              const entry = line.entries.find((e) => e.periodIndex === i);
                              const fv = entry?.value ?? 0;
                              const { value } = getCellValue(
                                editingCf.customerName,
                                line.productName,
                                line.location,
                                i,
                                modalViewMode === 'Weekly',
                                fv
                              );
                              sum += value;
                            }
                            return sum;
                          })();

                          return (
                            <tr key={line.id} className="border-b border-gray-200">
                              <td className="sticky left-0 z-10 bg-white px-3 py-1.5 font-medium border border-gray-200">
                                <div>{productToShortform?.(line.productName) || line.productName}</div>
                                <div className="text-[10px] text-gray-400">{line.location}</div>
                              </td>
                              {Array.from({ length: modalColumnCount }, (_, i) => {
                                const entry = line.entries.find((e) => e.periodIndex === i);
                                const forecastVal = entry?.value ?? 0;
                                const { value: cellVal, isActual, mtdSales, ordersMt, remainingForecast } = getCellValue(
                                  editingCf.customerName,
                                  line.productName,
                                  line.location,
                                  i,
                                  modalViewMode === 'Weekly',
                                  forecastVal
                                );
                                const editable = isCellEditable(i, modalViewMode === 'Weekly');
                                const f1 = (v: number) => (v > 0 ? v.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—');
                                // Margin / MT mode — every month / week takes a margin
                                // (past ones too, for the record), except locked budget periods.
                                if (modalUnits === 'Margin') {
                                  const mv = line.marginEntries?.find((e) => e.periodIndex === i)?.value;
                                  const lockedM = forecastType === 'Budget' && (modalViewMode === 'Weekly' ? isBudgetLockedForWeek(i, selectedFY) : isBudgetLockedForPeriod(i, selectedFY));
                                  return (
                                    <td key={i} className={`px-1 py-1 border border-gray-200 text-center ${lockedM ? 'bg-gray-100 text-gray-500' : 'bg-violet-50/40'}`}
                                      title={cellVal > 0 ? `${cellVal.toLocaleString(undefined, { maximumFractionDigits: 1 })} MT` : 'No volume this period'}>
                                      {lockedM ? (
                                        <span className="text-xs">{mv != null ? `$${mv.toFixed(2)}` : '—'}</span>
                                      ) : (
                                        <input type="number" step="0.01" value={mv ?? ''} placeholder="$"
                                          onChange={(e) => handleMarginChange(line.id, i, e.target.value)}
                                          className="w-full px-1 py-0.5 text-center text-xs border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-[#141414]" />
                                      )}
                                    </td>
                                  );
                                }
                                // CURRENT month → four cells: Forecast (the complete
                                // month, the editable figure), Sales MTD (invoiced so
                                // far), Orders (open, not yet invoiced) and Remaining
                                // (pro-rata forecast for the days left). Sales MTD +
                                // Orders + Remaining is the month's figure in the line
                                // Total and the Total row.
                                if (i === splitIdx) {
                                  return (
                                    <React.Fragment key={i}>
                                      <td className={`px-1 py-1 border border-gray-200 text-center ${editable ? '' : 'bg-gray-100 text-gray-500'}`}>
                                        {editable ? (
                                          <input
                                            type="number"
                                            step="1"
                                            min="0"
                                            value={forecastVal || ''}
                                            onChange={(e) => handleCellChange(line.id, i, parseFloat(e.target.value) || 0)}
                                            title="Complete forecast for this month"
                                            className="w-full px-1 py-0.5 text-center text-xs border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-[#141414]"
                                          />
                                        ) : (
                                          <span className="text-xs">{forecastVal > 0 ? forecastVal.toLocaleString() : '—'}</span>
                                        )}
                                      </td>
                                      <td className="px-1 py-1 border border-gray-200 text-center bg-emerald-50/60 font-mono text-xs" title="Invoiced so far this month">{f1(mtdSales || 0)}</td>
                                      <td className="px-1 py-1 border border-gray-200 text-center bg-emerald-50/60 font-mono text-xs" title="Open orders shipping this month, not yet invoiced">{f1(ordersMt || 0)}</td>
                                      <td className="px-1 py-1 border border-gray-200 text-center bg-emerald-50/60 font-mono text-xs" title={`Forecast × ${currentMonthDaySplit.daysLeft} ÷ ${currentMonthDaySplit.totalDays} days left`}>{f1(remainingForecast || 0)}</td>
                                    </React.Fragment>
                                  );
                                }

                                return (
                                  <td
                                    key={i}
                                    className={`px-1 py-1 border border-gray-200 text-center ${
                                      isActual || !editable
                                        ? 'bg-gray-100 text-gray-500'
                                        : ''
                                    }`}
                                  >
                                    {editable && !isActual ? (
                                      <input
                                        type="number"
                                        step="1"
                                        min="0"
                                        value={forecastVal || ''}
                                        onChange={(e) =>
                                          handleCellChange(
                                            line.id,
                                            i,
                                            parseFloat(e.target.value) || 0
                                          )
                                        }
                                        className="w-full px-1 py-0.5 text-center text-xs border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-[#141414]"
                                      />
                                    ) : (
                                      <span className="text-xs">
                                        {/* Actual (past) cells keep their real MT precision;
                                            forecast cells are whole numbers. */}
                                        {cellVal > 0
                                          ? cellVal.toLocaleString(undefined, {
                                              minimumFractionDigits: isActual ? 1 : 0,
                                              maximumFractionDigits: isActual ? 1 : 0,
                                            })
                                          : '—'}
                                      </span>
                                    )}
                                  </td>
                                );
                              })}
                              <td className="px-3 py-1.5 text-center font-mono font-bold border border-gray-200">
                                {modalUnits === 'Margin' ? (() => {
                                  // Volume-weighted average margin across the year.
                                  let w = 0, vol = 0, raw = 0, n = 0;
                                  for (const e of line.marginEntries || []) {
                                    const fv = line.entries.find((x) => x.periodIndex === e.periodIndex)?.value ?? 0;
                                    const mt = getCellValue(editingCf.customerName, line.productName, line.location, e.periodIndex, modalViewMode === 'Weekly', fv).value;
                                    w += e.value * mt; vol += mt; raw += e.value; n += 1;
                                  }
                                  if (!n) return '—';
                                  return `$${(vol > 0 ? w / vol : raw / n).toFixed(2)}`;
                                })() : lineTotal.toLocaleString(undefined, {
                                  minimumFractionDigits: 1,
                                  maximumFractionDigits: 1,
                                })}
                              </td>
                              <td className="px-2 py-1.5 text-center border border-gray-200">
                                <button
                                  onClick={() => handleRemoveProductLine(line.id)}
                                  className="p-0.5 hover:bg-red-100 text-red-500 transition-colors"
                                  title="Remove product"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                        {/* ── Total row: per-period sum across every product line
                            (actuals for past periods, forecast forward) ── */}
                        {modalLines.length > 0 && (() => {
                          const periodTotals = Array.from({ length: modalColumnCount }, (_, i) =>
                            modalLines.reduce((sum, line) => {
                              const fv = line.entries.find((e) => e.periodIndex === i)?.value ?? 0;
                              const { value } = getCellValue(
                                editingCf.customerName,
                                line.productName,
                                line.location,
                                i,
                                modalViewMode === 'Weekly',
                                fv
                              );
                              return sum + value;
                            }, 0)
                          );
                          const grand = periodTotals.reduce((s, v) => s + v, 0);
                          const fmt1 = (v: number) => v.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
                          const splitTotals = { month: 0, sales: 0, orders: 0, remaining: 0 };
                          if (splitIdx >= 0) {
                            for (const line of modalLines) {
                              const fv = line.entries.find((e) => e.periodIndex === splitIdx)?.value ?? 0;
                              const r = getCellValue(editingCf.customerName, line.productName, line.location, splitIdx, false, fv);
                              splitTotals.month += fv;
                              splitTotals.sales += r.mtdSales || 0;
                              splitTotals.orders += r.ordersMt || 0;
                              splitTotals.remaining += r.remainingForecast || 0;
                            }
                          }
                          if (modalUnits === 'Margin') {
                            const per = Array.from({ length: modalColumnCount }, () => ({ w: 0, vol: 0, raw: 0, n: 0 }));
                            for (const line of modalLines) {
                              for (const e of line.marginEntries || []) {
                                if (e.periodIndex < 0 || e.periodIndex >= modalColumnCount) continue;
                                const fv = line.entries.find((x) => x.periodIndex === e.periodIndex)?.value ?? 0;
                                const mt = getCellValue(editingCf.customerName, line.productName, line.location, e.periodIndex, modalViewMode === 'Weekly', fv).value;
                                const c = per[e.periodIndex];
                                c.w += e.value * mt; c.vol += mt; c.raw += e.value; c.n += 1;
                              }
                            }
                            const avg = (c: { w: number; vol: number; raw: number; n: number }) => (c.n ? (c.vol > 0 ? c.w / c.vol : c.raw / c.n) : null);
                            const all = per.reduce((a, c) => ({ w: a.w + c.w, vol: a.vol + c.vol, raw: a.raw + c.raw, n: a.n + c.n }), { w: 0, vol: 0, raw: 0, n: 0 });
                            const ga = avg(all);
                            return (
                              <tr className="bg-[#141414] text-[#E4E3E0] font-black">
                                <td className="sticky left-0 z-10 bg-[#141414] px-3 py-1.5 uppercase tracking-widest border border-[#141414]">Avg Margin/MT</td>
                                {per.map((c, i) => { const a = avg(c); return <td key={i} className="px-1 py-1.5 text-center font-mono text-xs border border-[#141414]/50">{a != null ? `$${a.toFixed(2)}` : '—'}</td>; })}
                                <td className="px-3 py-1.5 text-center font-mono border border-[#141414]/50">{ga != null ? `$${ga.toFixed(2)}` : '—'}</td>
                                <td className="border border-[#141414]/50" />
                              </tr>
                            );
                          }
                          return (
                            <tr className="bg-[#141414] text-[#E4E3E0] font-black">
                              <td className="sticky left-0 z-10 bg-[#141414] px-3 py-1.5 uppercase tracking-widest border border-[#141414]">Total</td>
                              {periodTotals.map((v, i) => i === splitIdx ? (
                                <React.Fragment key={i}>
                                  <td className="px-1 py-1.5 text-center font-mono text-xs border border-[#141414]/50 opacity-60" title="Complete month forecast (not added to the Total)">{splitTotals.month > 0 ? fmt1(splitTotals.month) : '—'}</td>
                                  <td className="px-1 py-1.5 text-center font-mono text-xs border border-[#141414]/50">{splitTotals.sales > 0 ? fmt1(splitTotals.sales) : '—'}</td>
                                  <td className="px-1 py-1.5 text-center font-mono text-xs border border-[#141414]/50">{splitTotals.orders > 0 ? fmt1(splitTotals.orders) : '—'}</td>
                                  <td className="px-1 py-1.5 text-center font-mono text-xs border border-[#141414]/50">{splitTotals.remaining > 0 ? fmt1(splitTotals.remaining) : '—'}</td>
                                </React.Fragment>
                              ) : (
                                <td key={i} className="px-1 py-1.5 text-center font-mono text-xs border border-[#141414]/50">
                                  {v > 0 ? fmt1(v) : '—'}
                                </td>
                              ))}
                              <td className="px-3 py-1.5 text-center font-mono border border-[#141414]/50">{fmt1(grand)}</td>
                              <td className="border border-[#141414]/50" />
                            </tr>
                          );
                        })()}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Modal Footer */}
              <div className="flex items-center justify-between px-4 py-3 border-t border-gray-200 bg-gray-50 shrink-0">
                <div className="text-xs">
                  <span className="text-[10px] uppercase tracking-widest font-bold opacity-60 mr-2">
                    Annual {typeLabel}:
                  </span>
                  <span className="font-mono font-bold">
                    {modalLines
                      .reduce((sum, line) => {
                        let lineSum = 0;
                        for (let i = 0; i < modalColumnCount; i++) {
                          const entry = line.entries.find((e) => e.periodIndex === i);
                          const fv = entry?.value ?? 0;
                          const { value } = getCellValue(
                            editingCf.customerName,
                            line.productName,
                            line.location,
                            i,
                            modalViewMode === 'Weekly',
                            fv
                          );
                          lineSum += value;
                        }
                        return sum + lineSum;
                      }, 0)
                      .toLocaleString(undefined, {
                        minimumFractionDigits: 1,
                        maximumFractionDigits: 1,
                      })}{' '}
                    MT
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      setCustomerModalOpen(false);
                      setEditingCustomerId(null);
                    }}
                    className="px-4 py-2 border border-[#141414] text-xs font-bold uppercase tracking-widest hover:bg-gray-100 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleSaveCustomerForecast}
                    className="flex items-center gap-1 px-4 py-2 bg-[#141414] text-[#E4E3E0] text-xs font-bold uppercase tracking-widest hover:bg-[#2a2a2a] transition-colors"
                  >
                    <Save size={12} />
                    Save
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ── Product View Modal (read-only) ────────────────────────────────── */}
      <AnimatePresence>
        {((productViewModalOpen && viewingProduct) || viewingMaterial) && selectedFY && (() => { const viewRows = viewingMaterial ? materialViewData : productViewData; return (
          <div
            className="fixed inset-0 z-[200] flex items-center-safe justify-center p-4 bg-[#141414]/80 backdrop-blur-md overflow-y-auto"
          >
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              className="bg-white border border-[#141414] shadow-[12px_12px_0px_0px_rgba(20,20,20,1)] w-full max-w-[95vw] max-h-[90vh] overflow-hidden flex flex-col"
              onClick={(e: React.MouseEvent) => e.stopPropagation()}
            >
              {/* Header */}
              <div className="bg-[#141414] text-[#E4E3E0] p-4 flex justify-between items-center shrink-0">
                <h3 className="text-xs font-bold uppercase tracking-widest">
                  <Eye size={14} className="inline mr-2" />
                  {viewingMaterial ? <>Packaging {typeLabel} &mdash; {viewingMaterial.materialName}{viewingMaterial.unit ? ` (${viewingMaterial.unit})` : ''}</> : <>Product {typeLabel} &mdash; {viewingProduct!.productName} ({viewingProduct!.location})</>}
                </h3>
                <button
                  onClick={() => {
                    setProductViewModalOpen(false);
                    setViewingProduct(null);
                    setViewingMaterial(null);
                  }}
                  className="p-1 hover:bg-white/20 transition-colors"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Toolbar */}
              <div className="flex items-center gap-4 px-4 py-3 border-b border-gray-200 shrink-0">
                <label className="text-[10px] uppercase font-bold tracking-widest opacity-60">
                  View
                </label>
                <div className="relative">
                  <select
                    value={productViewMode}
                    onChange={(e) => setProductViewMode(e.target.value as 'Monthly' | 'Weekly')}
                    className="appearance-none px-3 py-1.5 pr-7 border border-[#141414] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#141414]"
                  >
                    <option value="Monthly">Monthly</option>
                    <option value="Weekly">Weekly</option>
                  </select>
                  <ChevronDown
                    size={12}
                    className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                  />
                </div>
              </div>

              {/* Table */}
              <div className="flex-1 overflow-auto p-4">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-gray-50">
                        <th className="sticky left-0 z-10 bg-gray-50 text-left px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 min-w-[180px]">
                          {viewingMaterial ? 'Product' : 'Customer'}
                        </th>
                        {(productViewMode === 'Monthly' ? MONTH_NAMES : WEEK_LABELS).map(
                          (h, i) => {
                            const isPast =
                              productViewMode === 'Weekly'
                                ? isWeekPast(i, selectedFY.startDate)
                                : selectedFY.periods[i]
                                ? isPeriodPast(selectedFY.periods[i])
                                : false;
                            return (
                              <th
                                key={i}
                                className={`text-center px-2 py-2 text-[10px] uppercase tracking-widest font-bold border border-gray-200 min-w-[72px] ${
                                  isPast ? 'bg-gray-100 text-gray-500' : 'opacity-60'
                                }`}
                              >
                                {h}
                              </th>
                            );
                          }
                        )}
                        <th className="text-center px-3 py-2 text-[10px] uppercase tracking-widest font-bold opacity-60 border border-gray-200 min-w-[80px]">
                          Total
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {viewRows.map((row, idx) => {
                        const total = row.values.reduce((s, v) => s + v, 0);
                        return (
                          <tr key={idx} className="border-b border-gray-200">
                            <td className="sticky left-0 z-10 bg-white px-3 py-1.5 font-medium border border-gray-200">
                              {row.customerName}
                            </td>
                            {row.values.map((v, i) => {
                              const isPast =
                                productViewMode === 'Weekly'
                                  ? isWeekPast(i, selectedFY.startDate)
                                  : selectedFY.periods[i]
                                  ? isPeriodPast(selectedFY.periods[i])
                                  : false;
                              return (
                                <td
                                  key={i}
                                  className={`px-2 py-1.5 text-center border border-gray-200 ${
                                    isPast ? 'bg-gray-100 text-gray-500' : ''
                                  }`}
                                >
                                  {v > 0
                                    ? v.toLocaleString(undefined, {
                                        minimumFractionDigits: 1,
                                        maximumFractionDigits: 1,
                                      })
                                    : '—'}
                                </td>
                              );
                            })}
                            <td className="px-3 py-1.5 text-center font-mono font-bold border border-gray-200">
                              {total.toLocaleString(undefined, {
                                minimumFractionDigits: 1,
                                maximumFractionDigits: 1,
                              })}
                            </td>
                          </tr>
                        );
                      })}
                      {viewRows.length === 0 && (
                        <tr>
                          <td
                            colSpan={(productViewMode === 'Monthly' ? 12 : 52) + 2}
                            className="px-4 py-8 text-center text-gray-400"
                          >
                            No {typeLabel.toLowerCase()} data for this {viewingMaterial ? 'material' : 'product'}.
                          </td>
                        </tr>
                      )}
                      {/* Totals Row */}
                      {viewRows.length > 0 && (
                        <tr className="bg-gray-50 font-bold">
                          <td className="sticky left-0 z-10 bg-gray-50 px-3 py-2 border border-gray-200 text-[10px] uppercase tracking-widest">
                            Total
                          </td>
                          {Array.from(
                            { length: productViewMode === 'Monthly' ? 12 : 52 },
                            (_, i) => {
                              const colTotal = viewRows.reduce(
                                (s, row) => s + row.values[i],
                                0
                              );
                              return (
                                <td
                                  key={i}
                                  className="px-2 py-2 text-center border border-gray-200 font-mono"
                                >
                                  {colTotal > 0
                                    ? colTotal.toLocaleString(undefined, {
                                        minimumFractionDigits: 1,
                                        maximumFractionDigits: 1,
                                      })
                                    : '—'}
                                </td>
                              );
                            }
                          )}
                          <td className="px-3 py-2 text-center border border-gray-200 font-mono">
                            {viewRows
                              .reduce(
                                (s, row) => s + row.values.reduce((a, v) => a + v, 0),
                                0
                              )
                              .toLocaleString(undefined, {
                                minimumFractionDigits: 1,
                                maximumFractionDigits: 1,
                              })}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </motion.div>
          </div>
        ); })()}
      </AnimatePresence>
    </div>
    </div>
  );
}

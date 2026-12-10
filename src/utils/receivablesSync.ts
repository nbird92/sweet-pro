// Accounts Receivable: import of the "Receipt of Funds" workbooks and matching
// of the payments to invoices.
//
// Workbook layout (one tab per day, e.g. "2753 12-01-2025"): a letter header
// (batch number, bank contact, "Dear Sirs, …"), then a header row
//   Company | Currency | Total Amount Received | Total Amount Applied | Invoices |
//   IN CAD | Amount applied | Customer & Notes | Date | (CI, untitled)
// then one BLOCK of rows per payment: the first row carries the company,
// currency, totals, first invoice + amount, customer, date and "VM - CI…"; the
// rows under it (company blank) carry more invoices / fee lines with their
// amounts, the bank account and "NO REF" notes, and "Match - CI…" notes. Totals
// ("Total USD", "Total Sucro Can Sourcing LLC BNY", …) end the receipts.

import type { AccountReceivable, Invoice, ReceivableLine } from '../types';
import { parseCSV } from './googleSheetsSync';
import { extractFolderId, fetchTabFromSheet, listFolderSpreadsheets, listSheetTabs, stripUndefined, type ColumnMap, type ConfiguredTab, type SheetImportConfig } from './googleOrderSheetSync';

export const RECEIVABLE_FIELDS: Array<{ key: keyof ColumnMap; label: string; required?: boolean }> = [
  { key: 'arCompany', label: 'Company', required: true },
  { key: 'currency', label: 'Currency' },
  { key: 'arTotalReceived', label: 'Total Amount Received', required: true },
  { key: 'arTotalApplied', label: 'Total Amount Applied' },
  { key: 'arInvoices', label: 'Invoices', required: true },
  { key: 'arInCad', label: 'IN CAD' },
  { key: 'arAmountApplied', label: 'Amount applied' },
  { key: 'arCustomerNotes', label: 'Customer & Notes' },
  { key: 'arDate', label: 'Date' },
  { key: 'arCi', label: 'CI' },
];

/** Columns A–J, as the Receipt of Funds tabs lay them out. */
export const DEFAULT_RECEIVABLE_COLUMNS: ColumnMap = {
  arCompany: 0, currency: 1, arTotalReceived: 2, arTotalApplied: 3, arInvoices: 4,
  arInCad: 5, arAmountApplied: 6, arCustomerNotes: 7, arDate: 8, arCi: 9,
};

export const DEFAULT_RECEIVABLE_IMPORT_CONFIG: SheetImportConfig = {
  name: 'Receipt of Funds',
  sheetId: '1GauCi4VZiO3OiPoDWsF7DV7Uxa-wz_3Dp6b7cwLTf8o',
  allTabs: true,
  tabs: [{ tabName: '2753 12-01-2025', columns: { ...DEFAULT_RECEIVABLE_COLUMNS } }],
};

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9&]+/g, ' ').trim();

/** Header text → column, for the configurator's Auto-detect and for tabs read
 *  with "Import every tab" (each tab's own header row). */
export function autoDetectReceivableColumns(headers: string[]): ColumnMap {
  const find = (re: RegExp) => { const i = headers.findIndex(h => re.test(norm(h))); return i >= 0 ? i : undefined; };
  const m: ColumnMap = {
    arCompany: find(/^company/),
    currency: find(/^currency/),
    arTotalReceived: find(/received/),
    arTotalApplied: find(/^total (amount )?applied/),
    arInvoices: find(/^invoices?\b/),
    arInCad: find(/^in cad/),
    arAmountApplied: find(/^amount applied/),
    arCustomerNotes: find(/^customer/),
    arDate: find(/^date\b/),
    arCi: find(/^ci\b/),
  };
  // The CI column has no title on the sheet — it's the one right after Date.
  if (m.arCi === undefined && m.arDate !== undefined && !String(headers[m.arDate + 1] ?? '').trim()) m.arCi = m.arDate + 1;
  return m;
}

/** 0-based index of the "Company … Invoices" header row, or -1. */
export function findReceivablesHeaderRow(rows: string[][]): number {
  const limit = Math.min(rows.length, 60);
  for (let i = 0; i < limit; i++) {
    const cells = (rows[i] || []).map(norm);
    if (cells.includes('company') && cells.some(c => c.startsWith('invoice'))) return i;
  }
  return -1;
}

/** "$10,158.16", "-$1,629.72", "($25.00)", 10158.16 → number; blank / text → undefined. */
export function parseMoney(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  let s = String(v ?? '').trim();
  if (!s) return undefined;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1).trim(); }
  s = s.replace(/^(USD|CAD|MXN|EUR|GBP)\s*/i, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  s = s.replace(/[$,\s]/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (!/^\d*\.?\d+$/.test(s)) return undefined;
  const n = parseFloat(s);
  return neg ? -n : n;
}

const pad2 = (n: string | number) => String(n).padStart(2, '0');

/** "11/28/2025" (M/D/Y), "2025-11-28", a sheet serial → ISO date ('' when blank). */
export function parseReceivableDate(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  let m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (m) { let y = parseInt(m[3], 10); if (y < 100) y += 2000; return `${y}-${pad2(m[1])}-${pad2(m[2])}`; }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(parseFloat(s)) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
}

/** Batch number and date from a tab name like "2753 12-01-2025". */
function tabInfo(tabName: string): { batch?: string; date?: string } {
  const b = tabName.match(/^\s*(\d{3,6})\b/);
  const d = tabName.match(/(\d{1,2})-(\d{1,2})-(\d{4})/);
  return { batch: b?.[1], date: d ? `${d[3]}-${pad2(d[1])}-${pad2(d[2])}` : undefined };
}

/** Invoice-number key: upper-case letters and digits only. */
export const invoiceRefKey = (s?: string) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** An Invoices cell that names an invoice (SI2516042, CI2501713, CSDN2500144,
 *  DN2400269, CN2500173) rather than a fee / interest / "On account" line. */
export const looksLikeInvoiceRef = (s?: string) => /^[A-Z]{1,6}\d{5,}[A-Z0-9]*$/.test(invoiceRefKey(s));

/** The receipt's CI number ("VM - CI2504904" → "CI2504904"), or ''. */
export function receiptCiCode(ci?: string): string {
  const m = String(ci || '').match(/CI\s*-?\s*(\d{5,})/i);
  return m ? `CI${m[1]}` : '';
}

function hashKey(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36).toUpperCase();
}

/** Record id: the CI number, else a hash of company + date + amount + first invoice. */
export function receivableId(r: Pick<AccountReceivable, 'ci' | 'company' | 'date' | 'totalReceived' | 'lines'>): string {
  const ci = receiptCiCode(r.ci);
  if (ci) return `AR-${ci}`;
  return `AR-X${hashKey([r.company, r.date, r.totalReceived, r.lines[0]?.ref || ''].join('|'))}`;
}

type Draft = {
  company: string; currency: string; received?: number; applied?: number; difference?: number;
  lines: ReceivableLine[]; customer: string; notes: string[]; date: string; ci: string; ciNotes: string[];
};

const definedOnly = (m: ColumnMap): ColumnMap => {
  const out: ColumnMap = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === 'number' && v >= 0) (out as any)[k] = v;
  return out;
};

/** Every receipt on one tab. `preferDetected` (tabs read by "Import every tab")
 *  takes each tab's own header positions over the template's mapping. */
export function parseReceivablesTab(
  rows: string[][],
  tab: Pick<ConfiguredTab, 'tabName' | 'columns' | 'headerRow'>,
  sheetId: string,
  preferDetected = false,
): { records: AccountReceivable[]; reason?: string } {
  const h = tab.headerRow && tab.headerRow >= 1 ? tab.headerRow - 1 : findReceivablesHeaderRow(rows);
  if (h < 0 || h >= rows.length) return { records: [], reason: 'no "Company … Invoices" header row' };
  const detected = definedOnly(autoDetectReceivableColumns(rows[h] || []));
  const configured = definedOnly(tab.columns || {});
  const map: ColumnMap = preferDetected ? { ...configured, ...detected } : { ...detected, ...configured };
  if (map.arCompany === undefined || map.arInvoices === undefined) return { records: [], reason: 'Company / Invoices columns not found' };
  const cell = (r: string[], k: keyof ColumnMap) => { const i = map[k]; return typeof i === 'number' && i >= 0 ? String(r[i] ?? '').trim() : ''; };

  const info = tabInfo(tab.tabName);
  let batch = info.batch;
  if (!batch) {
    for (let i = 0; i < h && !batch; i++) for (const c of rows[i] || []) { if (/^\d{3,6}$/.test(String(c).trim())) { batch = String(c).trim(); break; } }
  }

  const out: AccountReceivable[] = [];
  let cur: Draft | null = null;
  const lineOf = (inv: string, inCad: string, amtRaw: string): ReceivableLine => {
    const amt = parseMoney(amtRaw);
    return stripUndefined({ ref: inv, inCad: inCad || undefined, amountApplied: amt });
  };
  const flush = () => {
    if (!cur) return;
    const d = cur;
    cur = null;
    const rec: AccountReceivable = {
      id: '',
      company: d.company,
      currency: d.currency.toUpperCase(),
      totalReceived: d.received ?? 0,
      totalApplied: d.applied ?? 0,
      ...(d.difference ? { unapplied: d.difference } : {}),
      lines: d.lines,
      customer: d.customer,
      ...(d.notes.length ? { notes: d.notes } : {}),
      date: parseReceivableDate(d.date) || info.date || '',
      ci: d.ci,
      ...(d.ciNotes.length ? { ciNotes: d.ciNotes } : {}),
      ...(batch ? { batch } : {}),
      sourceSheetId: sheetId,
      sourceTab: tab.tabName,
    };
    rec.id = receivableId(rec);
    out.push(rec);
  };

  for (let r = h + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const company = cell(row, 'arCompany');
    const currency = cell(row, 'currency');
    // "Total USD", "Total Sucro Can Sourcing LLC BNY" … — the receipts are over.
    if (/^total\b/i.test(company) || /^total\b/i.test(currency)) { flush(); break; }
    const received = parseMoney(cell(row, 'arTotalReceived'));
    const applied = parseMoney(cell(row, 'arTotalApplied'));
    const inv = cell(row, 'arInvoices');
    const inCad = cell(row, 'arInCad');
    const amtRaw = cell(row, 'arAmountApplied');
    const note = cell(row, 'arCustomerNotes');
    const date = cell(row, 'arDate');
    const ci = cell(row, 'arCi');
    if (company) {
      // A receipt starts on a row with a company AND an amount; other text in
      // the Company column (currency lists, scribbles) is not a receipt.
      if (received === undefined && applied === undefined) { flush(); continue; }
      flush();
      cur = { company, currency, received, applied, lines: [], customer: note, notes: [], date, ci, ciNotes: [] };
      if (inv || inCad || amtRaw) cur.lines.push(lineOf(inv, inCad, amtRaw));
      continue;
    }
    if (!cur) continue;
    // A row with a received figure but no company is a summary under the receipts.
    if (received !== undefined) { flush(); continue; }
    if (applied !== undefined && cur.difference === undefined) cur.difference = applied;
    if (inv || inCad || amtRaw) cur.lines.push(lineOf(inv, inCad, amtRaw));
    if (note) cur.notes.push(note);
    if (ci) cur.ciNotes.push(ci);
  }
  flush();
  return { records: out };
}

/** Header row + sample rows of a tab for the configurator (finds the
 *  "Company" header row when none is chosen; the first tab when no name). */
export async function fetchReceivablesPreview(sheetId: string, tabName: string, headerRow?: number): Promise<{ headers: string[]; sampleRows: string[][] }> {
  let name = (tabName || '').trim();
  if (!name) name = (await listSheetTabs(sheetId))[0] || '';
  if (!name) throw new Error('This workbook has no tabs to read.');
  const rows = parseCSV(await fetchTabFromSheet(sheetId, name));
  const h = headerRow && headerRow >= 1 ? headerRow - 1 : findReceivablesHeaderRow(rows);
  if (h < 0) throw new Error(`No "Company … Invoices" header row found on tab "${name}". Pick the header row by number.`);
  return { headers: rows[h] || [], sampleRows: rows.slice(h + 1, h + 9) };
}

export interface ReceivableSyncResult {
  /** Workbooks read (more than one when importing a Drive folder). */
  workbooks: string[];
  newRecords: AccountReceivable[];
  updatedRecords: AccountReceivable[];
  unchanged: number;
  tabsRead: Array<{ tab: string; receipts: number }>;
  tabsSkipped: Array<{ tab: string; reason: string }>;
  errors: string[];
}

const comparable = (r: AccountReceivable) => {
  const { importedAt: _a, importedBy: _b, updatedAt: _c, sourceTab: _d, sourceSheetId: _e, ...rest } = r;
  return JSON.stringify(rest);
};

/** Reads the configured tabs (or every tab, or every workbook in a Drive
 *  folder) and diffs them against the stored receipts. */
export async function syncReceivablesFromConfig(
  cfg: SheetImportConfig,
  opts: { existing: AccountReceivable[]; who?: string; onProgress?: (done: number, total: number) => void },
): Promise<ReceivableSyncResult> {
  const template: ConfiguredTab = cfg.tabs[0] || { tabName: '', columns: { ...DEFAULT_RECEIVABLE_COLUMNS } };
  type ToRead = { sheetId: string; book: string; tab: ConfiguredTab; preferDetected: boolean };
  let toRead: ToRead[] = [];
  const errors: string[] = [];
  const folderId = extractFolderId(cfg.folderUrl || '');
  let workbooks: string[];
  if (folderId) {
    // Every Google Sheet in the folder, every tab (tabs without a Company header are skipped).
    const { files, serviceAccount } = await listFolderSpreadsheets(folderId);
    if (!files.length) {
      throw new Error(`No Google Sheets found in that Drive folder. Share the folder with ${serviceAccount || 'the service account'} as a Viewer (Excel files must be saved as Google Sheets), then try again.`);
    }
    workbooks = files.map(f => f.name);
    const lists = await Promise.all(files.map(f => listSheetTabs(f.id).then(names => ({ f, names }), (e: unknown) => {
      errors.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
      return { f, names: [] as string[] };
    })));
    for (const { f, names } of lists) {
      for (const n of names) toRead.push({ sheetId: f.id, book: f.name, tab: { ...template, tabName: n, headerRow: undefined }, preferDetected: true });
    }
  } else if (cfg.allTabs) {
    workbooks = [cfg.sheetId];
    const names = await listSheetTabs(cfg.sheetId);
    toRead = names.map(n => {
      const own = cfg.tabs.find(t => t.tabName === n);
      return own
        ? { sheetId: cfg.sheetId, book: '', tab: own, preferDetected: false }
        : { sheetId: cfg.sheetId, book: '', tab: { ...template, tabName: n, headerRow: undefined }, preferDetected: true };
    });
  } else {
    workbooks = [cfg.sheetId];
    toRead = cfg.tabs.filter(t => (t.tabName || '').trim()).map(t => ({ sheetId: cfg.sheetId, book: '', tab: t, preferDetected: false }));
  }
  const label = (t: ToRead) => (t.book ? `${t.book} › ${t.tab.tabName}` : t.tab.tabName);

  const tabsRead: ReceivableSyncResult['tabsRead'] = [];
  const tabsSkipped: ReceivableSyncResult['tabsSkipped'] = [];
  const parsed: Array<AccountReceivable[]> = new Array(toRead.length);
  // A few tabs at a time — a month is ~22 daily tabs.
  let next = 0, done = 0;
  opts.onProgress?.(0, toRead.length);
  const worker = async () => {
    while (next < toRead.length) {
      const i = next++;
      const t = toRead[i];
      try {
        const rows = parseCSV(await fetchTabFromSheet(t.sheetId, t.tab.tabName));
        const res = parseReceivablesTab(rows, t.tab, t.sheetId, t.preferDetected);
        parsed[i] = res.records;
        if (res.reason) tabsSkipped.push({ tab: label(t), reason: res.reason });
        else if (!res.records.length) tabsSkipped.push({ tab: label(t), reason: 'no receipts' });
        else tabsRead.push({ tab: label(t), receipts: res.records.length });
      } catch (e) {
        parsed[i] = [];
        errors.push(`${label(t)}: ${e instanceof Error ? e.message : String(e)}`);
      }
      opts.onProgress?.(++done, toRead.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, toRead.length) }, worker));
  const order = new Map(toRead.map((t, i) => [label(t), i] as const));
  tabsRead.sort((a, b) => (order.get(a.tab) ?? 0) - (order.get(b.tab) ?? 0));

  // The same receipt on two tabs (carried over a weekend) is one record — the later tab wins.
  const byId = new Map<string, AccountReceivable>();
  for (const list of parsed) for (const r of list || []) byId.set(r.id, r);

  const existingById = new Map(opts.existing.map(r => [r.id, r] as const));
  const now = new Date().toISOString();
  const newRecords: AccountReceivable[] = [];
  const updatedRecords: AccountReceivable[] = [];
  let unchanged = 0;
  for (const r of byId.values()) {
    const prev = existingById.get(r.id);
    if (!prev) { newRecords.push(stripUndefined({ ...r, importedAt: now, importedBy: opts.who })); continue; }
    if (comparable({ ...prev, id: r.id }) === comparable(r)) { unchanged++; continue; }
    updatedRecords.push(stripUndefined({ ...r, importedAt: prev.importedAt || now, importedBy: prev.importedBy || opts.who, updatedAt: now }));
  }
  return { workbooks, newRecords, updatedRecords, unchanged, tabsRead, tabsSkipped, errors };
}

// ── Matching payments to invoices ─────────────────────────────────────────

export interface InvoicePaymentReceipt { arId: string; ci: string; date: string; amount: number; currency: string; customer: string }
export interface InvoicePayment { applied: number; receipts: InvoicePaymentReceipt[] }

/** Invoice number → what the receipts applied to it. */
export function buildReceivablePaymentIndex(records: AccountReceivable[]): Map<string, InvoicePayment> {
  const idx = new Map<string, InvoicePayment>();
  for (const r of records) {
    for (const ln of r.lines || []) {
      if (!looksLikeInvoiceRef(ln.ref)) continue;
      const key = invoiceRefKey(ln.ref);
      const amt = Number(ln.amountApplied) || 0;
      const e = idx.get(key) || { applied: 0, receipts: [] };
      e.applied += amt;
      e.receipts.push({ arId: r.id, ci: receiptCiCode(r.ci) || r.ci, date: r.date, amount: amt, currency: r.currency, customer: r.customer });
      idx.set(key, e);
    }
  }
  return idx;
}

/** The numbers an invoice answers to (its own + any merged into it). */
export function invoiceNumberKeys(inv: Pick<Invoice, 'invoiceNumber' | 'mergedInvoiceNumbers'>): string[] {
  return [inv.invoiceNumber, ...(inv.mergedInvoiceNumbers || [])].map(invoiceRefKey).filter(Boolean);
}

export type InvoicePaidState = 'paid' | 'partial';

/** Paid when what was applied covers the invoice amount (to within $1 or 0.5%);
 *  partial when something was applied but less. Invoices with no amount count as
 *  paid once anything is applied. */
export function invoicePaidState(invoiceAmount: number, applied: number): InvoicePaidState | null {
  const a = Math.abs(Number(invoiceAmount) || 0);
  const p = Math.abs(Number(applied) || 0);
  if (p < 0.005) return null;
  if (a < 0.005) return 'paid';
  return p >= a - Math.max(1, a * 0.005) ? 'paid' : 'partial';
}

/** An invoice's payments: everything applied to any of its numbers. */
export function invoicePayment(inv: Pick<Invoice, 'invoiceNumber' | 'mergedInvoiceNumbers' | 'amount'>, index: Map<string, InvoicePayment>): (InvoicePayment & { state: InvoicePaidState | null }) | null {
  const keys = invoiceNumberKeys(inv);
  if (!keys.length) return null;
  let applied = 0;
  const receipts: InvoicePaymentReceipt[] = [];
  for (const k of new Set(keys)) {
    const e = index.get(k);
    if (!e) continue;
    applied += e.applied;
    receipts.push(...e.receipts);
  }
  if (!receipts.length) return null;
  return { applied, receipts, state: invoicePaidState(inv.amount, applied) };
}

export const INVOICE_STATUS_OPTIONS = ['Sent', 'Paid', 'Outstanding', 'Cancelled'] as const;

/** Invoices the receipts fully pay that aren't marked Paid yet (Cancelled and
 *  Credit invoices are left alone). */
export function invoicesToMarkPaid(invoices: Invoice[], records: AccountReceivable[]): Invoice[] {
  const idx = buildReceivablePaymentIndex(records);
  if (!idx.size) return [];
  return invoices.filter(inv => {
    const st = (inv.status || '').trim().toLowerCase();
    if (st === 'paid' || st === 'cancelled' || st === 'credit') return false;
    return invoicePayment(inv, idx)?.state === 'paid';
  });
}

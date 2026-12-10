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
import { extractFolderIds, fetchTabFromSheet, fetchWorkbookTabs, listFolderSpreadsheets, listSheetTabs, stripUndefined, type ColumnMap, type ConfiguredTab, type SheetImportConfig } from './googleOrderSheetSync';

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
  // The year folders (month folders › Receipt of Funds workbooks): 2025, 2026.
  folderUrl: 'https://drive.google.com/drive/folders/12tEkp-n9REUU4xoIk2J0fCrCmi8OXy68\nhttps://drive.google.com/drive/folders/1yNfbd1AMUC9P21U1Gn8bdOGS9BErsB-A',
  folderNameFilter: 'Receipt of Funds',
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

/** "11/28/2025" (M/D/Y), "2025-11-28", a sheet serial → ISO date ('' when blank
 *  or not a real date). Year typos ("20225", "0225", "226", "09/172025") are
 *  repaired against `refYear` (the tab's year): 20YY from the last two digits
 *  when that is within a year of it, else the tab's year. */
export function parseReceivableDate(raw: string, refYear?: number): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const ok = (y: number, mo: number, d: number) =>
    y >= 2000 && y <= 2099 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? `${y}-${pad2(mo)}-${pad2(d)}` : '';
  const fixYear = (ys: string): number => {
    const y = parseInt(ys, 10);
    if (ys.length === 4 && y >= 2000 && y <= 2099) return y;
    if (ys.length === 2) return 2000 + y;
    const yy = 2000 + (parseInt(ys.slice(-2), 10) || 0);
    if (refYear && Math.abs(yy - refYear) <= 1) return yy;
    return refYear || (ys.length === 4 ? y : NaN);
  };
  let m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,5})$/);
  if (m) return ok(fixYear(m[3]), +m[1], +m[2]);
  m = s.match(/^(\d{1,2})[/\-.](\d{2})(\d{4})$/); // "09/172025"
  if (m) return ok(fixYear(m[3]), +m[1], +m[2]);
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ok(+m[1], +m[2], +m[3]);
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(parseFloat(s)) * 86400000);
    return ok(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  if (!/[a-z]/i.test(s)) return '';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : ok(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/** A receipt date checked against its tab's date: funds are logged within days,
 *  so a date more than a week after the tab or four months before it is a typo.
 *  Tries the tab's year (and the year before), then day/month swapped, else
 *  the tab's date. */
export function saneReceiptDate(iso: string, tabIso?: string): string {
  if (!tabIso) return iso;
  if (!iso) return tabIso;
  const day = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
  const t = day(tabIso);
  const ok = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && day(s) - t <= 7 && t - day(s) <= 120;
  if (ok(iso)) return iso;
  const ty = +tabIso.slice(0, 4), mo = iso.slice(5, 7), d = iso.slice(8, 10);
  const valid = (y: number, m: string, dd: string) => +m >= 1 && +m <= 12 && +dd >= 1 && +dd <= 31 ? `${y}-${m}-${dd}` : '';
  for (const c of [valid(ty, mo, d), valid(ty - 1, mo, d), valid(ty, d, mo), valid(ty - 1, d, mo)]) if (c && ok(c)) return c;
  return tabIso;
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

/** The receipt's CI number ("VM - CI2504904" → "CI2504904", "VP - CVI2501321"
 *  → "CVI2501321", "VM -C2600746" → "CI2600746"), or ''. */
export function receiptCiCode(ci?: string): string {
  const m = String(ci || '').match(/(?:^|[^A-Z])(CVI|CI|C)\s*-?\s*(\d{5,})/i);
  if (!m) return '';
  const p = m[1].toUpperCase();
  return `${p === 'C' ? 'CI' : p}${m[2]}`;
}

/** Short code for the receiving company: "Sucro Can Sourcing LLC" → "SCS",
 *  "Sucro Trading SRL" → "ST". CI numbers repeat between companies, so the
 *  record id carries it. */
export function receivableCompanyCode(company?: string): string {
  const skip = new Set(['LLC', 'SRL', 'INC', 'LTD', 'CORP', 'CO', 'SA', 'DE', 'CV', 'THE', 'BNY']);
  const words = String(company || '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').split(/\s+/).filter(w => w && !skip.has(w));
  return words.map(w => w[0]).join('').slice(0, 6) || 'X';
}

function hashKey(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36).toUpperCase();
}

/** Record id: company code + CI number (AR-SCS-CI2500890), else a hash of the
 *  receipt's company, currency, date, amount, customer and first invoice. */
export function receivableId(r: Pick<AccountReceivable, 'ci' | 'company' | 'currency' | 'date' | 'totalReceived' | 'customer' | 'lines'>): string {
  const co = receivableCompanyCode(r.company);
  const ci = receiptCiCode(r.ci);
  if (ci) return `AR-${co}-${ci}`;
  return `AR-${co}-X${hashKey([r.company, r.currency, r.date, r.totalReceived, r.customer, r.lines[0]?.ref || ''].join('|'))}`;
}

/** Currency code: accents and stray characters removed ("ÚSD" → "USD"). */
export const normalizeReceivableCurrency = (s?: string) =>
  String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z]/g, '');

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
    // The daily template's blank rows (company + currency, nothing else).
    if (!d.lines.length && !d.received) return;
    const rec: AccountReceivable = {
      id: '',
      company: d.company,
      currency: normalizeReceivableCurrency(d.currency),
      totalReceived: d.received ?? 0,
      totalApplied: d.applied ?? 0,
      ...(d.difference ? { unapplied: d.difference } : {}),
      lines: d.lines,
      customer: d.customer,
      ...(d.notes.length ? { notes: d.notes } : {}),
      date: saneReceiptDate(parseReceivableDate(d.date, info.date ? parseInt(info.date.slice(0, 4), 10) : undefined), info.date) || '',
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
  /** Stored records this import replaces: saved under an older id format (now
   *  re-saved under the new id) or blank template rows from an earlier import. */
  staleIds: string[];
}

/** Short stable key from what tells two receipts apart (customer, amount, date). */
const receiptContentKey = (r: AccountReceivable) =>
  hashKey([r.customer, r.totalReceived, r.date, r.currency, r.lines[0]?.ref || ''].join('|')).slice(0, 5);

const comparable = (r: AccountReceivable) => {
  const { importedAt: _a, importedBy: _b, updatedAt: _c, sourceTab: _d, sourceSheetId: _e, ...rest } = r;
  return JSON.stringify(rest);
};

/** Reads the configured tabs (or every tab, or every workbook in a Drive
 *  folder) and diffs them against the stored receipts. */
export async function syncReceivablesFromConfig(
  cfg: SheetImportConfig,
  opts: { existing: AccountReceivable[]; who?: string; onProgress?: (done: number, total: number, unit: 'tabs' | 'workbooks') => void },
): Promise<ReceivableSyncResult> {
  const template: ConfiguredTab = cfg.tabs[0] || { tabName: '', columns: { ...DEFAULT_RECEIVABLE_COLUMNS } };
  const errors: string[] = [];
  const tabsRead: ReceivableSyncResult['tabsRead'] = [];
  const tabsSkipped: ReceivableSyncResult['tabsSkipped'] = [];
  // Results in reading order: one list per tab.
  const parsed: Array<{ order: number; records: AccountReceivable[] }> = [];
  const labelOrder = new Map<string, number>();
  const take = (order: number, label: string, rows: string[][], tab: ConfiguredTab, sheetId: string, preferDetected: boolean) => {
    const res = parseReceivablesTab(rows, tab, sheetId, preferDetected);
    parsed.push({ order, records: res.records });
    labelOrder.set(label, order);
    if (res.reason) tabsSkipped.push({ tab: label, reason: res.reason });
    else if (!res.records.length) tabsSkipped.push({ tab: label, reason: 'no receipts' });
    else tabsRead.push({ tab: label, receipts: res.records.length });
  };
  const runPool = async (n: number, size: number, job: (i: number) => Promise<void>) => {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(size, n) }, async () => {
      while (next < n) { const i = next++; await job(i); }
    }));
  };

  const folderIds = extractFolderIds(cfg.folderUrl || '');
  let workbooks: string[];
  if (folderIds.length || cfg.allTabs) {
    // Whole workbooks, every tab in one request each (tabs without a Company
    // header — templates, summaries — are skipped).
    let books: Array<{ sheetId: string; book: string; own: boolean }>;
    if (folderIds.length) {
      // Each folder (e.g. one per year) and its month folders. A folder that
      // can't be opened is reported; the others are still read.
      const files: Array<{ id: string; name: string; path: string }> = [];
      const seen = new Set<string>();
      let serviceAccount = '';
      for (const id of folderIds) {
        try {
          const res = await listFolderSpreadsheets(id);
          serviceAccount = res.serviceAccount || serviceAccount;
          for (const f of res.files) {
            if (seen.has(f.id)) continue;
            seen.add(f.id);
            files.push({ ...f, path: res.folderName ? `${res.folderName} › ${f.path}` : f.path });
          }
        } catch (e) {
          errors.push(`Folder ${folderIds.length > 1 ? folderIds.indexOf(id) + 1 : ''}: ${e instanceof Error ? e.message : String(e)}`.replace('Folder :', 'Folder:'));
        }
      }
      if (!files.length) {
        if (errors.length) throw new Error(errors.join('\n'));
        throw new Error(`No Google Sheets found in ${folderIds.length > 1 ? 'those Drive folders' : 'that Drive folder'} or their subfolders. Share ${folderIds.length > 1 ? 'them' : 'it'} with ${serviceAccount || 'the service account'} as a Viewer (Excel files must be saved as Google Sheets), then try again.`);
      }
      const filter = (cfg.folderNameFilter ?? 'Receipt of Funds').trim().toLowerCase();
      // Templates ("FORMAT Receipt of Funds 202X") hold sample rows, not receipts.
      const isTemplate = (n: string) => /\bformat\b|\btemplate\b|20[0-9]?x\b/i.test(n);
      const picked = (filter ? files.filter(f => f.name.toLowerCase().includes(filter)) : files).filter(f => !isTemplate(f.name));
      if (!picked.length) {
        throw new Error(`None of the ${files.length} Google Sheets in that folder has "${cfg.folderNameFilter ?? 'Receipt of Funds'}" in its name. Change the file-name filter, or clear it to read every Sheet.`);
      }
      books = picked.map(f => ({ sheetId: f.id, book: f.path || f.name, own: false }));
    } else {
      books = [{ sheetId: cfg.sheetId, book: '', own: true }];
    }
    workbooks = books.map(b => b.book || b.sheetId);
    let done = 0;
    opts.onProgress?.(0, books.length, 'workbooks');
    // Two workbooks at a time keeps under Google's per-minute read quota.
    await runPool(books.length, 2, async (bi) => {
      const b = books[bi];
      try {
        const tabs = await fetchWorkbookTabs(b.sheetId);
        tabs.forEach((t, ti) => {
          const own = b.own ? cfg.tabs.find(c => c.tabName === t.title) : undefined;
          const tab = own || { ...template, tabName: t.title, headerRow: undefined };
          take(bi * 1000 + ti, b.book ? `${b.book} › ${t.title}` : t.title, parseCSV(t.csv), tab, b.sheetId, !own);
        });
      } catch (e) {
        errors.push(`${b.book || 'Workbook'}: ${e instanceof Error ? e.message : String(e)}`);
      }
      opts.onProgress?.(++done, books.length, 'workbooks');
    });
  } else {
    workbooks = [cfg.sheetId];
    const tabs = cfg.tabs.filter(t => (t.tabName || '').trim());
    let done = 0;
    opts.onProgress?.(0, tabs.length, 'tabs');
    await runPool(tabs.length, 4, async (i) => {
      const t = tabs[i];
      try {
        take(i, t.tabName, parseCSV(await fetchTabFromSheet(cfg.sheetId, t.tabName)), t, cfg.sheetId, false);
      } catch (e) {
        errors.push(`${t.tabName}: ${e instanceof Error ? e.message : String(e)}`);
      }
      opts.onProgress?.(++done, tabs.length, 'tabs');
    });
  }
  // Reads finish out of order — put the results back in workbook/tab order.
  parsed.sort((a, b) => a.order - b.order);
  tabsRead.sort((a, b) => (labelOrder.get(a.tab) ?? 0) - (labelOrder.get(b.tab) ?? 0));

  // The same receipt on two tabs is one record. Two DIFFERENT receipts with the
  // same CI (a CI typed twice, or the VM / VP series overlapping) are both
  // kept: each gets a short content suffix on its id.
  const groups = new Map<string, AccountReceivable[]>();
  for (const p of parsed) {
    for (const r of p.records) {
      const g = groups.get(r.id) || [];
      if (!g.some(x => comparable(x) === comparable(r))) g.push(r);
      groups.set(r.id, g);
    }
  }
  const byId = new Map<string, AccountReceivable>();
  const splitIds = new Set<string>();
  for (const [id, g] of groups) {
    if (g.length === 1) { byId.set(id, g[0]); continue; }
    splitIds.add(id);
    for (const r of g) {
      let nid = `${id}-${receiptContentKey(r)}`;
      for (let k = 2; byId.has(nid); k++) nid = `${id}-${receiptContentKey(r)}-${k}`;
      byId.set(nid, { ...r, id: nid });
    }
  }

  // Stored records by id; ones saved under an older id format are matched by
  // the id they'd get now (and replaced), blank rows from an earlier import go.
  const existingById = new Map<string, AccountReceivable>();
  const rekeyed = new Set<string>();
  const staleIds: string[] = [];
  for (const r of opts.existing) {
    if (!(r.lines || []).length && !r.totalReceived) { staleIds.push(r.id); continue; }
    // Stored under an id that two different receipts now share → replaced by the suffixed ones.
    if (splitIds.has(r.id)) { staleIds.push(r.id); continue; }
    // Current format (incl. suffixed ids of a shared CI): matched as-is.
    if (byId.has(r.id)) { existingById.set(r.id, r); continue; }
    const nid = receivableId(r);
    if (nid === r.id) { existingById.set(r.id, r); continue; }
    if (byId.has(nid)) { staleIds.push(r.id); rekeyed.add(nid); if (!existingById.has(nid)) existingById.set(nid, { ...r, id: nid }); }
  }
  const now = new Date().toISOString();
  const newRecords: AccountReceivable[] = [];
  const updatedRecords: AccountReceivable[] = [];
  let unchanged = 0;
  for (const r of byId.values()) {
    const prev = existingById.get(r.id);
    if (!prev) { newRecords.push(stripUndefined({ ...r, importedAt: now, importedBy: opts.who })); continue; }
    if (!rekeyed.has(r.id) && comparable({ ...prev, id: r.id }) === comparable(r)) { unchanged++; continue; }
    updatedRecords.push(stripUndefined({ ...r, importedAt: prev.importedAt || now, importedBy: prev.importedBy || opts.who, updatedAt: now }));
  }
  return { workbooks, newRecords, updatedRecords, unchanged, tabsRead, tabsSkipped, errors, staleIds };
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

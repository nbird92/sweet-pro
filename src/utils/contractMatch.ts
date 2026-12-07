// Contract ↔ invoice/order matching, and the derived contract volumes.
//
// These live here rather than inside App.tsx so the Contracts table and the
// Reports page compute Volume Taken from ONE implementation. They used to
// disagree: the Contracts table recomputed the figure from invoices while the
// customer report read the persisted Contract.volumeTaken field, which drifts
// whenever invoices are added or removed without touching the contract row.

import type { Invoice, Order, OrderLineItem } from '../types';

/** Strip the trailing numeric suffix from a split number to get its parent
 *  contract number. "S03399.B29" → "S03399.B", "S04280.G01" → "S04280.G".
 *  Input with no trailing digits is returned unchanged. */
export function contractNumberFromSplit(split: string | undefined | null): string {
  if (!split) return '';
  return String(split).replace(/\d+$/, '');
}

/** True when a record's own contractNumber, or its split's parent contract,
 *  is the given contract. (Callers may layer line-item matches on top.) */
export function matchesContractByNumberOrSplit(
  target: string | undefined,
  split: string | undefined,
  contractNumber: string,
): boolean {
  if (!contractNumber) return false;
  if (target && target === contractNumber) return true;
  if (split && contractNumberFromSplit(split) === contractNumber) return true;
  return false;
}

/** Decide whether an invoice belongs to a contract. Invoices reference the
 *  contract three ways, any of which counts:
 *    1. contractNumber — may be a comma-joined list ("A, B"), so split it,
 *    2. splitNo whose contract prefix (digits stripped) is the contract number,
 *    3. a line item's contractNumber (also possibly comma-joined). */
export function invoiceMatchesContract(inv: Invoice, contractNumber: string): boolean {
  if (!contractNumber) return false;
  return invoiceContractQtys(inv).has(contractNumber);
}

const listParts = (s: string | undefined) => (s || '').split(',').map(x => x.trim()).filter(Boolean);
const splitParents = (s: string | undefined) => listParts(s).map(contractNumberFromSplit).filter(Boolean);

/** A merged invoice: one load billed on several contracts, folded into one
 *  invoice whose lines each carry their own contract / split and quantity. */
export const isMergedInvoice = (inv: Pick<Invoice, 'mergedInvoiceNumbers'>): boolean =>
  !!(inv.mergedInvoiceNumbers && inv.mergedInvoiceNumbers.length);

/** The contract(s) a line is billed on: its own contract number(s), else its
 *  split's parent. (A split parent "S04766.E" next to a contract "S04766.E00"
 *  is the same contract spelled two ways, so it never counts as a second one.) */
const lineContracts = (li: { contractNumber?: string; splitNo?: string }): string[] => {
  const own = listParts(li.contractNumber);
  return own.length ? own : splitParents(li.splitNo);
};

/** Does this invoice bill its lines on DIFFERENT contracts? (One load that
 *  needed several contracts: a line per contract, each with its own MT.) */
export function isMultiContractInvoice(inv: Pick<Invoice, 'lineItems' | 'mergedInvoiceNumbers'>): boolean {
  const lines = inv.lineItems || [];
  if (!lines.length) return false;
  if (isMergedInvoice(inv)) return true;
  return new Set(lines.flatMap(lineContracts)).size >= 2;
}

/** Lines on several contracts: the contract(s) each line's weight and amount
 *  go to. A line's own contract(s), plus its split's parent spelling (so a
 *  contract stored either way matches); a line with no contract goes to the one
 *  header contract no line names (none when that's ambiguous). */
function multiContractLineTargets(inv: Invoice): Array<{ li: OrderLineItem; cns: string[] }> {
  const lines = inv.lineItems || [];
  const named = new Set<string>(lines.flatMap(lineContracts));
  const rest = [...new Set([...listParts(inv.contractNumber), ...splitParents(inv.splitNo)])].filter(cn => !named.has(cn));
  return lines.map(li => {
    const own = lineContracts(li);
    if (!own.length) return { li, cns: rest.length === 1 ? rest : [] };
    return { li, cns: [...new Set<string>([...own, ...splitParents(li.splitNo)])] };
  });
}

/** The MT an invoice takes from each contract it names.
 *  - Lines on DIFFERENT contracts (a merged invoice, or one invoice billed on
 *    several contracts): each contract gets only the weight of ITS lines — the
 *    header names every contract, but the load's total belongs to none alone.
 *  - Any other invoice: every contract it names (header contract list, split
 *    parent(s), line contracts) gets the invoice's whole qty — as before. */
export function invoiceContractQtys(inv: Invoice): Map<string, number> {
  const out = new Map<string, number>();
  if (isMultiContractInvoice(inv)) {
    for (const { li, cns } of multiContractLineTargets(inv)) {
      for (const cn of cns) out.set(cn, (out.get(cn) || 0) + (Number(li.totalWeight) || 0));
    }
    return out;
  }
  const cns = new Set<string>([...listParts(inv.contractNumber), ...splitParents(inv.splitNo)]);
  for (const li of inv.lineItems || []) for (const p of listParts(li.contractNumber)) cns.add(p);
  for (const cn of cns) out.set(cn, inv.qty || 0);
  return out;
}

/** MT this invoice takes from one contract (0 when it doesn't name it). */
export function invoiceQtyForContract(inv: Invoice, contractNumber: string): number {
  return invoiceContractQtys(inv).get(contractNumber) || 0;
}

/** The invoice amount that belongs to one contract: `wholeAmount` (the caller's
 *  effective amount) for a single-contract invoice; for lines on several
 *  contracts, only the amounts of the lines billed on it. 0 when the invoice
 *  doesn't name the contract. */
export function invoiceAmountForContract(inv: Invoice, contractNumber: string, wholeAmount: number): number {
  if (!contractNumber) return 0;
  if (!isMultiContractInvoice(inv)) return invoiceContractQtys(inv).has(contractNumber) ? wholeAmount : 0;
  return invoiceLinesForContract(inv, contractNumber).reduce((s, li) => s + (Number(li.lineAmount) || 0), 0);
}

/** The lines billed on one contract: for lines on several contracts, only that
 *  contract's; otherwise every line (when the invoice names the contract). */
export function invoiceLinesForContract(inv: Invoice, contractNumber: string): OrderLineItem[] {
  if (!contractNumber) return [];
  if (!isMultiContractInvoice(inv)) return invoiceContractQtys(inv).has(contractNumber) ? (inv.lineItems || []) : [];
  return multiContractLineTargets(inv).filter(t => t.cns.includes(contractNumber)).map(t => t.li);
}

/** Has the invoice been reversed? A reversal cancels the invoice; the invoice
 *  keeps its row and carries the reversal in its Reversals field. Any value
 *  counts except blank, a zero amount ("0", "$0.00") or a placeholder dash. */
export function invoiceIsReversed(inv: Pick<Invoice, 'reversals'>): boolean {
  const t = String(inv.reversals ?? '').trim();
  if (!t || /^[-–—]+$/.test(t)) return false;
  if (/^[-+$\s\d.,()]+$/.test(t)) {
    const n = Number(t.replace(/[$,\s()+]/g, ''));
    if (Number.isFinite(n) && n === 0) return false;
  }
  return true;
}

/** Does the invoice take volume off its contract(s)? Not when it's cancelled
 *  or reversed (a reversal returns the volume to the contract). */
export const invoiceTakesContractVolume = (inv: Pick<Invoice, 'status' | 'reversals'>): boolean =>
  inv.status !== 'Cancelled' && !invoiceIsReversed(inv);

/** Volume Taken (MT) for a contract — computed from INVOICES, never from the
 *  persisted Contract.volumeTaken. Summing invoices means a billed split that
 *  carries only a splitNo (e.g. "S03399.B29") still counts against its parent
 *  contract. Cancelled and reversed invoices are excluded. */
export function computeVolumeTaken(contractNumber: string, invoices: Invoice[]): number {
  if (!contractNumber) return 0;
  return invoices
    .filter(invoiceTakesContractVolume)
    .reduce((sum, inv) => sum + invoiceQtyForContract(inv, contractNumber), 0);
}

/** Volume on Order (MT): orders matching the contract that are not yet
 *  invoiced. Prefers the line items naming this contract, falling back to the
 *  whole order when the match came from the order's own number/split. */
export function computeVolumeOnOrder(
  contractNumber: string,
  orders: Order[],
  invoices: Invoice[],
): number {
  if (!contractNumber) return 0;
  // Own BOL and the sheet's (a renamed "<BOL>-N" invoice still bills that order).
  const invoicedBols = new Set(invoices.filter(inv => inv.bolNumber).flatMap(inv => [inv.bolNumber, inv.sourceBolNumber || ''].map(b => b.trim().toUpperCase()).filter(Boolean)));
  const ordersOnContract = orders.filter(o => {
    if (o.status === 'Cancelled') return false;
    if (matchesContractByNumberOrSplit(o.contractNumber, o.splitNumber, contractNumber)) return true;
    if ((o.lineItems || []).some(li => li.contractNumber === contractNumber)) return true;
    return false;
  });
  const sumOrderWeight = (o: Order) => {
    const matchingLines = (o.lineItems || []).filter(li => li.contractNumber === contractNumber);
    if (matchingLines.length > 0) {
      return matchingLines.reduce((s, li) => s + (li.totalWeight || 0), 0);
    }
    return (o.lineItems || []).reduce((s, li) => s + (li.totalWeight || 0), 0);
  };
  return ordersOnContract
    .filter(o => !(o.bolNumber && invoicedBols.has(o.bolNumber.trim().toUpperCase())))
    .reduce((sum, o) => sum + sumOrderWeight(o), 0);
}

// ── Temporary contract numbers ──────────────────────────────────────────────
// Final contract numbers come from ITAS and are typed in later; until then a
// newly booked contract carries a temporary number "TMP-00001", "TMP-00002"…
export const TEMP_CONTRACT_PREFIX = 'TMP-';
export function isTempContractNumber(cn: string | undefined | null): boolean {
  return /^TMP-\d+$/i.test(String(cn || '').trim());
}
/** The next free temporary number, given every contract number in use. */
export function nextTempContractNumber(existing: Array<string | undefined | null>): string {
  let max = 0;
  for (const cn of existing) {
    const m = /^TMP-(\d+)$/i.exec(String(cn || '').trim());
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `${TEMP_CONTRACT_PREFIX}${String(max + 1).padStart(5, '0')}`;
}

// Contract ↔ invoice/order matching, and the derived contract volumes.
//
// These live here rather than inside App.tsx so the Contracts table and the
// Reports page compute Volume Taken from ONE implementation. They used to
// disagree: the Contracts table recomputed the figure from invoices while the
// customer report read the persisted Contract.volumeTaken field, which drifts
// whenever invoices are added or removed without touching the contract row.

import type { Invoice, Order } from '../types';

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

/** The MT an invoice takes from each contract it names.
 *  - A merged invoice: each contract gets only the weight of ITS lines (the
 *    header names every contract, but the load's total belongs to none alone).
 *  - Any other invoice: every contract it names (header contract list, split
 *    parent(s), line contracts) gets the invoice's whole qty — as before. */
export function invoiceContractQtys(inv: Invoice): Map<string, number> {
  const out = new Map<string, number>();
  if (isMergedInvoice(inv) && (inv.lineItems || []).length) {
    for (const li of inv.lineItems || []) {
      const cns = new Set<string>([...listParts(li.contractNumber), ...splitParents(li.splitNo)]);
      for (const cn of cns) out.set(cn, (out.get(cn) || 0) + (li.totalWeight || 0));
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

/** Volume Taken (MT) for a contract — computed from INVOICES, never from the
 *  persisted Contract.volumeTaken. Summing invoices means a billed split that
 *  carries only a splitNo (e.g. "S03399.B29") still counts against its parent
 *  contract. Cancelled invoices are excluded. */
export function computeVolumeTaken(contractNumber: string, invoices: Invoice[]): number {
  if (!contractNumber) return 0;
  return invoices
    .filter(inv => inv.status !== 'Cancelled')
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
  const invoicedBols = new Set(invoices.filter(inv => inv.bolNumber).map(inv => inv.bolNumber));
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
    .filter(o => !(o.bolNumber && invoicedBols.has(o.bolNumber)))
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

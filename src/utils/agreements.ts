// Agreements — over-arching customer agreements that contracts are booked
// under. One place for the volumes the Agreements table shows and the cap every
// path that adds or changes contract volume must respect (Customer Quote →
// Create Contract, Edit Contract, and the Merge / Transfer / Increase tools).

import type { Agreement, Contract, Customer } from '../types';

const mt = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });

/** Contracts booked under the agreement — every status (merged-away ones too;
 *  see agreementContractedVolume for which count). */
export function contractsUnderAgreement(agreementId: string, contracts: Contract[]): Contract[] {
  if (!agreementId) return [];
  return contracts.filter(c => c.agreementId === agreementId);
}

/** Contracts merged into another, by contract number → the contract(s) now
 *  carrying their volume (whose mergedFrom names them; a chain of merges lists
 *  every step). The Merge tool keeps the originals, inactive, with their
 *  volume — the merged contract carries the total. */
export type MergeCarriers = Map<string, Contract[]>;
export function mergedAwayContractNumbers(contracts: Contract[]): MergeCarriers {
  const out: MergeCarriers = new Map();
  for (const c of contracts) {
    const own = (c.contractNumber || '').trim();
    for (const n of c.mergedFrom || []) {
      const t = (n || '').trim();
      if (!t || t === own) continue;
      const by = out.get(t);
      if (by) by.push(c); else out.set(t, [c]);
    }
  }
  return out;
}

/** The contract carrying this one's volume on the SAME agreement (it was
 *  merged into a contract booked under that agreement), if any. */
export function agreementMergeCarrier(c: Contract, carriers: MergeCarriers): Contract | undefined {
  if (!c.agreementId) return undefined;
  return (carriers.get((c.contractNumber || '').trim()) || []).find(m => m.agreementId === c.agreementId);
}

/** Does the contract's volume count toward the agreement it's booked under?
 *  Always — its agreement number books it there — unless it was merged into a
 *  contract under the same agreement, which already carries its volume. (A
 *  contract merged into one OUTSIDE the agreement still counts: otherwise its
 *  volume would belong to no agreement at all.) */
export function contractCountsTowardAgreement(c: Contract, carriers: MergeCarriers): boolean {
  return !!c.agreementId && !agreementMergeCarrier(c, carriers);
}

/** Volume Contracted (MT): the volumes of the contracts booked under the
 *  agreement, active or inactive (an inactive contract still used the volume
 *  when it was booked) — except one merged into another contract under the
 *  same agreement, whose volume that contract already carries. */
export function agreementContractedVolume(agreementId: string, contracts: Contract[], carriers: MergeCarriers = mergedAwayContractNumbers(contracts)): number {
  if (!agreementId) return 0;
  return contracts.reduce((s, c) => s + (c.agreementId === agreementId && contractCountsTowardAgreement(c, carriers) ? (Number(c.contractVolume) || 0) : 0), 0);
}

/** The most MT contracts may book under the agreement: Max Volume, else the
 *  Original Volume. 0 = no limit (neither is set). */
export function agreementCap(a: Pick<Agreement, 'maxVolume' | 'originalVolume'>): number {
  const max = Number(a.maxVolume) || 0;
  return max > 0 ? max : (Number(a.originalVolume) || 0);
}

/** Why a change to the contracts can't be saved: every agreement it pushes past
 *  its cap. A change that leaves an agreement's total where it was, or lowers
 *  it, never blocks (so an agreement already over its cap can still be edited
 *  down, and an unrelated edit to one of its contracts still saves). */
export function agreementCapViolations(agreements: Agreement[], before: Contract[], after: Contract[]): string[] {
  const out: string[] = [];
  const mergedBefore = mergedAwayContractNumbers(before);
  const mergedAfter = mergedAwayContractNumbers(after);
  for (const a of agreements) {
    const cap = agreementCap(a);
    if (!(cap > 0)) continue;
    const was = agreementContractedVolume(a.id, before, mergedBefore);
    const now = agreementContractedVolume(a.id, after, mergedAfter);
    if (now > cap + 1e-6 && now > was + 1e-6) {
      const limit = (Number(a.maxVolume) || 0) > 0 ? 'Max Volume' : 'Original Volume';
      out.push(`Agreement ${a.agreementNumber || '(no number)'}${a.customerName ? ` (${a.customerName})` : ''} allows ${mt(cap)} MT (its ${limit}). Its contracts would total ${mt(now)} MT, which is ${mt(now - cap)} MT over.`);
    }
  }
  return out;
}

/** Does the agreement belong to this customer? Matched by id, then by name. */
export function agreementIsForCustomer(a: Agreement, customer: Pick<Customer, 'id' | 'name'> | undefined, customerName?: string): boolean {
  if (customer && a.customerId && a.customerId === customer.id) return true;
  const name = (customer?.name || customerName || '').trim().toLowerCase();
  return !!name && (a.customerName || '').trim().toLowerCase() === name;
}

export const AGREEMENT_PREFIX = 'AGR-';
/** The next free agreement number (AGR-00001, AGR-00002…), given every number in use. */
export function nextAgreementNumber(existing: Array<string | undefined | null>): string {
  let max = 0;
  for (const n of existing) {
    const m = /^AGR-(\d+)$/i.exec(String(n || '').trim());
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `${AGREEMENT_PREFIX}${String(max + 1).padStart(5, '0')}`;
}

/** Yield / Loss on a new agreement, and on any agreement saved before it had one. */
export const DEFAULT_AGREEMENT_YIELD_LOSS = 1.08;
/** The agreement's Yield / Loss multiplier (the default when none is set). */
export function agreementYieldLoss(a: Pick<Agreement, 'yieldLoss'>): number {
  const n = Number(a.yieldLoss);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_AGREEMENT_YIELD_LOSS;
}

/** The date an agreement was created (ISO yyyy-mm-dd, local): its createdAt,
 *  else the timestamp in its AGR-<ms> id. '' when neither is known. */
export function agreementCreatedDate(a: Pick<Agreement, 'id' | 'createdAt'>): string {
  const local = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const at = new Date(a.createdAt || '');
  if (a.createdAt && !isNaN(at.getTime())) return local(at);
  const ms = /^AGR-(\d{13})$/.exec(a.id || '');
  return ms ? local(new Date(Number(ms[1]))) : '';
}

/** The payment terms every Payment Terms menu offers (agreement, quote,
 *  contract, customer, vendor). Add a term here and every menu has it. */
export const PAYMENT_TERMS_OPTIONS = ['Net 15', 'Net 30', 'Net 45', 'Net 90', 'Net 120', '2% / Net 15'] as const;

/** A customer's default payment terms as the menus spell them ("30" → "Net 30"). */
export function normalizePaymentTerms(v?: string | null): string {
  const t = String(v ?? '').trim();
  return /^\d+$/.test(t) ? `Net ${t}` : t;
}

/** A booked period kept inside its agreement's Start–End (ISO yyyy-mm-dd): a
 *  date that is blank or outside the agreement's period becomes the agreement's
 *  (an end before the start too). A period already inside is left alone. */
export function periodInsideAgreement(
  a: Pick<Agreement, 'startDate' | 'endDate'>,
  start: string,
  end: string,
): { start: string; end: string } {
  const aS = (a.startDate || '').slice(0, 10), aE = (a.endDate || '').slice(0, 10);
  const inside = (d: string) => !!d && (!aS || d >= aS) && (!aE || d <= aE);
  const s = !inside(start) && aS ? aS : start;
  const e = (!inside(end) || (!!s && !!end && end < s)) && aE ? aE : end;
  return { start: s, end: e };
}

// Contract price from the contract's OWN pricing fields — never live market
// data. Same formula as the Customer Quote (App.tsx `calculations`), so a
// contract re-prices exactly the way it was quoted:
//
//   Bulk Base  = ((Raws USD/MT + Ocean Freight) × Yield × FX + Margin CAD)
//                × (1 + Sugar Loss %)  + Supply Chain
//   Final      = Bulk Base + Delivered Freight + Export Duty + Pallet Charge
//                + Custom Charge, × 1.02 when Payment Terms are "2% / Net 15"
//
// Everything is worked in CAD/MT and shown in the contract currency. Delivered
// freight, export duty, pallet charge and supply chain are stored in the
// contract currency (as the quote saves them); the custom charge (e.g.
// BonSucro) is always CAD/MT.

import type { Contract, CustomCharge } from '../types';

/** A contract's custom charges: its list, else the single charge saved before
 *  lists existed (customChargeCadMt / customChargeLabel). */
export function contractCustomCharges(c: Partial<Contract>): CustomCharge[] {
  if (Array.isArray(c.customCharges)) return c.customCharges;
  const amt = Number(c.customChargeCadMt) || 0;
  const label = (c.customChargeLabel || '').trim();
  return amt || label ? [{ id: 'CC-legacy', label, amountCadMt: amt }] : [];
}

/** Every custom charge added up (CAD/MT). */
export function customChargesTotalCad(c: Partial<Contract>): number {
  return contractCustomCharges(c).reduce((s, x) => s + (Number(x.amountCadMt) || 0), 0);
}

/** "BonSucro $5.00, Other $2.00" ('' when none). */
export function customChargesText(c: Partial<Contract>): string {
  return contractCustomCharges(c)
    .filter(x => Number(x.amountCadMt) || (x.label || '').trim())
    .map(x => `${(x.label || '').trim() || 'Charge'} $${(Number(x.amountCadMt) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
    .join(', ');
}

export const DEFAULT_YIELD_LOSS = 1.08; // the Customer Quote's default

export interface ContractPriceCalc {
  /** True when every required input is filled in. */
  complete: boolean;
  /** Labels of the required inputs that are blank. */
  missing: string[];
  /** Per MT, contract currency, rounded to cents. Undefined when incomplete. */
  bulkBase?: number;
  final?: number;
  yieldUsed: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const isSet = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

export function calcContractPrice(c: Partial<Contract>): ContractPriceCalc {
  const yieldUsed = isSet(c.yieldLossMultiplier) && (c.yieldLossMultiplier as number) > 0 ? (c.yieldLossMultiplier as number) : DEFAULT_YIELD_LOSS;
  const missing: string[] = [];
  if (!(isSet(c.rawPriceUsdMt) && (c.rawPriceUsdMt as number) > 0)) missing.push('Raws (USD/cwt)');
  if (!(isSet(c.fxRate) && (c.fxRate as number) > 0)) missing.push('FX Rate');
  // Blank ≠ 0 here: older contracts never stored these, and treating blank as 0
  // would silently re-price them ~CAD 200/MT lower on the next save.
  if (!isSet(c.oceanFreightUsdMt)) missing.push('Ocean Freight (USD/MT)');
  if (!isSet(c.margin)) missing.push('Margin (CAD/MT)');
  if (missing.length) return { complete: false, missing, yieldUsed };

  const fx = c.fxRate as number;
  const isUsd = (c.currency || '').toUpperCase() === 'USD';
  const toCad = (v?: number) => (isSet(v) ? (isUsd ? (v as number) * fx : (v as number)) : 0);
  const fromCad = (v: number) => (isUsd ? v / fx : v);

  const refinedCad = ((c.rawPriceUsdMt as number) + (c.oceanFreightUsdMt as number)) * yieldUsed * fx + (c.margin as number);
  const bulkBaseCad = refinedCad * (1 + (c.sugarLossPct || 0) / 100) + toCad(c.supplyChainCostMt);
  let finalCad = bulkBaseCad + toCad(c.deliveredFreight) + toCad(c.exportDuty) + toCad(c.palletCharge)
    + customChargesTotalCad(c);
  if ((c.paymentTerms || '').trim() === '2% / Net 15') finalCad *= 1.02;
  return { complete: true, missing: [], bulkBase: r2(fromCad(bulkBaseCad)), final: r2(fromCad(finalCad)), yieldUsed };
}

/** The custom charges' total (CAD/MT) in the contract's currency: CAD as
 *  entered, ÷ FX on a USD contract. null when a USD contract has no FX rate. */
export function customChargeInCurrency(c: Partial<Contract>): number | null {
  const cad = customChargesTotalCad(c);
  if (!cad) return 0;
  if ((c.currency || '').toUpperCase() !== 'USD') return cad;
  const fx = Number(c.fxRate) || 0;
  return fx > 0 ? cad / fx : null;
}

/** Final Price when the build-up is incomplete (the stored price is kept):
 *  the stored price moved by the change in the custom charge (× 1.02 on
 *  2% / Net 15), so a charge still reaches the price. null when the charge
 *  changed on a USD contract with no FX rate to convert it. */
export function storedPriceWithCharge(edited: Partial<Contract>, before?: Partial<Contract>): number | null {
  const stored = Number(edited.finalPrice) || 0;
  const now = customChargeInCurrency(edited);
  const was = before ? customChargeInCurrency(before) : 0;
  if (now === null || was === null) {
    return Math.abs(customChargesTotalCad(edited) - (before ? customChargesTotalCad(before) : 0)) < 1e-9 ? stored : null;
  }
  if (Math.abs(now - was) < 1e-9) return stored;
  const uplift = (edited.paymentTerms || '').trim() === '2% / Net 15' ? 1.02 : 1;
  return r2(stored + (now - was) * uplift);
}

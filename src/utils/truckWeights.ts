// Truck weights off the scale ticket (Shipment.grossWeight / tareWeight).
// They are stored exactly as entered or imported. A value under 1,000 can only
// be tonnes, because a truck never weighs less than 1 t, so it is read as tonnes;
// anything else is read as kg.

/** A recorded truck weight in kg (0 when nothing was recorded). */
export const weightKg = (v?: number): number => (typeof v === 'number' && v > 0 ? (v < 1000 ? v * 1000 : v) : 0);

/** Scaled Qty (MT) from the truck weights: Gross − Tare, rounded to two
 *  decimals. Undefined unless BOTH weights are recorded and Gross > Tare. */
export function scaledMtFromWeights(gross?: number, tare?: number): number | undefined {
  const g = weightKg(gross), t = weightKg(tare);
  if (!(g > 0 && t > 0 && g > t)) return undefined;
  return Math.round(((g - t) / 1000) * 100) / 100;
}

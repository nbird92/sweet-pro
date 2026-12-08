import type { QAProduct } from '../types';

/** A catalog product is active unless its Active box (product card → Product
 *  Details) was unticked — `active === false`. Products saved before the box
 *  existed have no value and count as active. */
export const isQaProductActive = (q?: Pick<QAProduct, 'active'> | null): boolean => !q || q.active !== false;

/** SKU ids whose every paired QA product is inactive. A SKU with no QA product,
 *  or with at least one active one, stays active. */
export function inactiveSkuIds(qaProducts: ReadonlyArray<Pick<QAProduct, 'skuId' | 'active'>>): Set<string> {
  const paired = new Set<string>();
  const anyActive = new Set<string>();
  for (const q of qaProducts) {
    if (!q.skuId) continue;
    paired.add(q.skuId);
    if (isQaProductActive(q)) anyActive.add(q.skuId);
  }
  return new Set([...paired].filter(id => !anyActive.has(id)));
}

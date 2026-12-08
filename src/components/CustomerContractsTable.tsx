import { useState } from 'react';
import { ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';
import type { Contract } from '../types';
import { fmtN } from '../utils/fmt';

// The customer contracts table — shared by the customer card's Contracts tab and
// the Sales Reports customer view so both render exactly the same table.

export interface CustomerContractRow {
  contract: Contract;
  taken: number;
  onOrder: number;
  outstanding: number;
}

const fmt = (v: number, d = 1) => v ? v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const fmtDate = (s?: string) => {
  if (!s) return '—';
  const d = new Date(s.length === 10 ? `${s}T12:00:00` : s);
  return isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

/** A contract is Active or Inactive by its Active flag alone — dates and
 *  volume never change it (there is no "closed" state). */
export const isContractActive = (c: Pick<Contract, 'active'>) => c.active !== false;

export default function CustomerContractsTable({ rows, label, onOpenContract, emptyMessage = 'No contracts for this customer.' }: {
  rows: CustomerContractRow[];
  /** Product short-form resolver (falls back to the raw name). */
  label: (name?: string) => string;
  /** Row click — opens the contract. Omit for a read-only table. */
  onOpenContract?: (c: Contract) => void;
  emptyMessage?: string;
}) {
  // Click a header to sort by it, again to flip; rows start in the order given.
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(null);
  const onSort = (key: string) => setSort(prev => (prev?.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  const productText = (c: Contract) => (c.contractLines?.length ? c.contractLines.map(l => label(l.productName)) : [label(c.skuName)]).join(', ');
  const valueOf = (r: CustomerContractRow, key: string): string | number => {
    const c = r.contract;
    switch (key) {
      case 'contractNumber': return c.contractNumber || '';
      case 'status': return isContractActive(c) ? 'Active' : 'Inactive';
      case 'product': return productText(c);
      case 'origin': return c.origin || '';
      case 'term': return c.startDate || '';
      case 'price': return c.finalPrice || 0;
      case 'volume': return c.contractVolume || 0;
      case 'taken': return r.taken;
      case 'onOrder': return r.onOrder;
      case 'balance': return r.outstanding;
      case 'progress': return c.contractVolume ? r.taken / c.contractVolume : 0;
      default: return '';
    }
  };
  const shown = !sort ? rows : rows.slice().sort((a, b) => {
    const va = valueOf(a, sort.key), vb = valueOf(b, sort.key);
    const blankA = va === '', blankB = vb === '';
    if (blankA || blankB) return blankA === blankB ? 0 : blankA ? 1 : -1; // blanks last
    const cmp = typeof va === 'number' && typeof vb === 'number'
      ? va - vb
      : String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' });
    return sort.dir === 'asc' ? cmp : -cmp;
  });
  const COLS: Array<[string, string, boolean]> = [
    ['contractNumber', 'Contract #', false], ['status', 'Status', false], ['product', 'Product', false], ['origin', 'Origin', false],
    ['term', 'Term', false], ['price', 'Price', false], ['volume', 'Volume (MT)', true], ['taken', 'Taken', true],
    ['onOrder', 'On Order', true], ['balance', 'Balance', true], ['progress', 'Progress', false],
  ];
  return (
    <div className="bg-white border border-[#141414] overflow-x-auto">
      <table className="std-table w-full text-xs border-collapse">
        <thead>
          <tr className="bg-[#141414] text-[#E4E3E0] text-[10px] uppercase tracking-widest">
            {COLS.map(([key, h, right]) => {
              const on = sort?.key === key;
              return (
                <th key={key} onClick={() => onSort(key)} title={`Sort by ${h}`} className={`p-2 whitespace-nowrap cursor-pointer select-none hover:bg-white/10 transition-colors ${right ? 'text-right' : 'text-left'}`}>
                  <span className={`inline-flex items-center gap-1 ${right ? 'flex-row-reverse' : ''}`}>
                    {h}
                    {on ? (sort!.dir === 'asc' ? <ChevronUp size={11} /> : <ChevronDown size={11} />) : <ChevronDown size={11} className="opacity-30" />}
                  </span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {shown.map(({ contract: c, taken, onOrder, outstanding }) => {
            const act = isContractActive(c);
            const pct = c.contractVolume ? Math.min(100, (taken / c.contractVolume) * 100) : 0;
            const pctOrd = c.contractVolume ? Math.min(100 - pct, (onOrder / c.contractVolume) * 100) : 0;
            return (
              <tr
                key={c.id}
                onClick={onOpenContract ? () => onOpenContract(c) : undefined}
                title={onOpenContract ? 'Open this contract on the Contracts page' : undefined}
                className={`border-b border-gray-200 hover:bg-amber-50 group ${onOpenContract ? 'cursor-pointer' : ''} ${act ? '' : 'opacity-50'}`}
              >
                <td className={`p-2 font-mono font-bold whitespace-nowrap ${onOpenContract ? 'text-blue-700 underline decoration-dotted underline-offset-2 group-hover:decoration-solid' : ''}`}>
                  {c.contractNumber || '(no number)'} {onOpenContract && <ExternalLink size={10} className="inline opacity-50" />}
                </td>
                <td className="p-2"><span className={`px-2 py-0.5 text-[9px] font-bold uppercase border ${act ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-gray-50 text-gray-500 border-gray-200'}`}>{act ? 'Active' : 'Inactive'}</span></td>
                <td className="p-2">{productText(c)}</td>
                <td className="p-2">{c.origin || '—'}</td>
                <td className="p-2 whitespace-nowrap">{fmtDate(c.startDate)} – {fmtDate(c.endDate)}</td>
                <td className="p-2 font-mono whitespace-nowrap">{c.finalPrice ? `${c.currency || ''} ${fmtN(c.finalPrice, 2)}` : '—'}</td>
                <td className="p-2 font-mono text-right">{fmt(c.contractVolume || 0)}</td>
                <td className="p-2 font-mono text-right">{fmt(taken)}</td>
                <td className="p-2 font-mono text-right">{fmt(onOrder)}</td>
                <td className="p-2 font-mono text-right font-bold">{fmt(outstanding)}</td>
                <td className="p-2 min-w-[120px]">
                  <div className="h-2 bg-gray-200 flex"><div className="bg-[#141414]" style={{ width: `${pct}%` }} /><div className="bg-amber-400" style={{ width: `${pctOrd}%` }} /></div>
                  <div className="text-[9px] opacity-50 mt-0.5">{Math.round(pct)}% taken</div>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && <tr><td colSpan={11} className="p-8 text-center text-gray-400">{emptyMessage}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Scenario definitions + runners shared by tests/capture-golden.ts (records the legacy board-backed
 * output) and the migration tests (replays the same scenarios on both index sources).
 */
import { mock } from 'node:test';
import { applyPayment } from '../../src/services/paymentAllocation';
import { applySupplierPayment, calculateSupplierPayment } from '../../src/services/supplierPaymentAllocation';
import { buildPaymentStatement } from '../../src/services/paymentStatement';
import { COLS, CbsFake, World, fullCbs, install, restore, type Category, type WorldItem, type WorldSub } from './world';

const { sub } = COLS;

/** Frozen clock: the PDF uses "today" for the open-balance projection. */
export const FROZEN_NOW = new Date('2026-12-13T12:00:00Z');

// ─── Customer ────────────────────────────────────────────────────────────────

export type Mutate = (w: World) => void;

export interface CustomerScenario {
  name: string;
  /** Key in golden-board.json when the scenario was renamed after the golden data was captured. */
  goldenKey?: string;
  category?: Category;
  amount: number | string | null;
  amountBeforeVat?: number;
  vat: number | string | null;
  receiptDate: string;
  indexDate?: string;
  contract: { rate: number; baseIndex?: number | string | null; baseIndexDate?: string; resolvedBaseIndex?: number | string | null };
  items: WorldItem[];
  prior?: Record<string, WorldSub[]>;
}

const ITEMS_2: WorldItem[] = [
  { id: '1', name: '1 First', principal: 100000, due: '2025-11-01' },
  { id: '2', name: '2 Second', principal: 50000, due: '2026-02-01' },
];

export const CUSTOMER_SCENARIOS: CustomerScenario[] = [
  { name: 'before-15th (day 14 -> month-2)', amount: 60000, vat: 0, receiptDate: '2026-03-14', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  { name: 'on-15th (day 15 -> month-1)', amount: 60000, vat: 0, receiptDate: '2026-03-15', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  { name: 'year rollover (Jan 10 -> Nov prev year)', amount: 60000, vat: 0, receiptDate: '2026-01-10', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  { name: 'year rollover (Feb 15 -> Jan)', amount: 60000, vat: 0, receiptDate: '2026-02-15', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  { name: 'index date override (date_mm2bcmy6)', amount: 60000, vat: 0, receiptDate: '2026-05-20', indexDate: '2026-02-03', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  { name: 'base index date beats numeric base', amount: 60000, vat: 0, receiptDate: '2026-04-02', contract: { rate: 8, baseIndex: 90, baseIndexDate: '2024-06-20' }, items: ITEMS_2 },
  { name: 'base index date on the 15th boundary', amount: 60000, vat: 0, receiptDate: '2025-12-14', contract: { rate: 8, baseIndexDate: '2025-01-15' }, items: ITEMS_2 },
  { name: 'unpublished target period falls back to newest published', amount: 60000, vat: 0, receiptDate: '2026-12-20', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  { name: 'not index-linked (X): no index retrieved, index columns left empty', goldenKey: 'not index-linked (X): current index still recorded, indexation 0', amount: 60000, vat: 0, receiptDate: '2026-04-20', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2.map((i) => ({ ...i, indexLinked: 'X' as const })) },
  { name: 'split across items + VAT + overpayment', amount: 236000, amountBeforeVat: 200000, vat: 18, receiptDate: '2026-04-20', contract: { rate: 8, baseIndex: 130 }, items: ITEMS_2 },
  {
    name: 'second payment on top of a prior subitem',
    amount: 30000,
    vat: 0,
    receiptDate: '2026-06-20',
    contract: { rate: 8, baseIndex: 130 },
    items: ITEMS_2,
    prior: {
      '1': [
        {
          name: 'Mar 20, 2026',
          created_at: '2026-03-20T00:00:00.000Z',
          cols: { [sub.remainingPrincipal]: '40000', [sub.remainingInterest]: '500', [sub.remainingIndexLinkage]: '300' },
        },
      ],
    },
  },
  { name: 'registration payment needs no index', category: 'רישום זכויות', amount: 30000, vat: 0, receiptDate: '2026-04-20', contract: { rate: 8 }, items: ITEMS_2.map((i) => ({ ...i, category: 'רישום זכויות' as const })) },
];

export function buildCustomerWorld(sc: CustomerScenario, cbs: CbsFake = fullCbs()): World {
  const w = new World();
  w.actual = {
    amount: sc.amount,
    amountBeforeVat: sc.amountBeforeVat,
    vat: sc.vat,
    receiptDate: sc.receiptDate,
    indexDate: sc.indexDate,
    category: sc.category ?? 'דירה',
  };
  w.contract = { ...sc.contract }; // the world mutates it (persisted base index) — never share scenario objects
  w.items = sc.items.map((i) => ({ ...i, category: i.category ?? sc.category ?? 'דירה' }));
  for (const [k, v] of Object.entries(sc.prior ?? {})) w.subitemsByParent.set(k, v.map((s) => ({ ...s, category: s.category ?? sc.category ?? 'דירה' })));
  w.cbs = cbs;
  return w;
}

export interface Observed {
  result: unknown;
  created: Array<{ parentId: string; name: string; columnValues: Record<string, unknown> }>;
  statuses: unknown[];
  supplierUpdates: unknown[];
}

function observe(w: World, result: unknown): Observed {
  return { result, created: w.created, statuses: w.statusUpdates, supplierUpdates: w.supplierUpdates };
}

export async function withWorld<T>(w: World, fn: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  install(w);
  try {
    return await fn();
  } finally {
    restore();
    mock.timers.reset();
  }
}

export async function runCustomer(sc: CustomerScenario, cbs?: CbsFake, mutate?: Mutate) {
  const w = buildCustomerWorld(sc, cbs);
  mutate?.(w);
  const result = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  return { w, out: observe(w, result) };
}

// ─── Supplier ────────────────────────────────────────────────────────────────

export interface SupplierScenario {
  name: string;
  goldenKey?: string;
  actual: number;
  contractualPayment: number;
  remainingToPay: number | null;
  paymentDate: string | null;
  indexedFlag: 'V' | 'X';
  type: string | null;
  baseDate: string | null;
  contractLink?: string | null;
}

export const T_CONSTRUCTION = 'מדד תשומות הבניה';
export const T_CPI = 'מדד המחירים לצרכן';

export const SUPPLIER_APPLY_SCENARIOS: SupplierScenario[] = [
  { name: 'construction, dated settlement', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2026-04-10', indexedFlag: 'V', type: T_CONSTRUCTION, baseDate: '2024-03-20' },
  { name: 'construction, payment on the 15th', actual: 50000, contractualPayment: 200000, remainingToPay: 150000, paymentDate: '2026-04-15', indexedFlag: 'V', type: T_CONSTRUCTION, baseDate: '2024-03-14' },
  { name: 'CPI same base era', actual: 40000, contractualPayment: 120000, remainingToPay: null, paymentDate: '2026-05-16', indexedFlag: 'V', type: T_CPI, baseDate: '2025-06-20' },
  { name: 'construction, payment dated two months ago (not latest)', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2026-10-05', indexedFlag: 'V', type: T_CONSTRUCTION, baseDate: '2024-03-20' },
  { name: 'construction, unpublished period falls back', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2026-12-20', indexedFlag: 'V', type: T_CONSTRUCTION, baseDate: '2024-03-20' },
  { name: 'indexation switched off (X): no CBS request, index columns left empty', goldenKey: 'indexation switched off (X) still records indices', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2026-04-10', indexedFlag: 'X', type: T_CONSTRUCTION, baseDate: '2024-03-20' },
  { name: 'unknown indexation type with indexation on fails before any subitem', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2026-04-10', indexedFlag: 'V', type: 'מדד לא מוכר', baseDate: '2024-03-20' },
];

export const SUPPLIER_CALC_SCENARIOS: SupplierScenario[] = [
  { name: 'calc construction (latest vs base date)', actual: 0, contractualPayment: 200000, remainingToPay: null, paymentDate: null, indexedFlag: 'V', type: T_CONSTRUCTION, baseDate: '2024-03-20' },
  { name: 'calc CPI same era (latest vs base date)', actual: 0, contractualPayment: 120000, remainingToPay: null, paymentDate: null, indexedFlag: 'V', type: T_CPI, baseDate: '2025-06-20' },
  { name: 'calc without indexation', actual: 0, contractualPayment: 90000, remainingToPay: null, paymentDate: null, indexedFlag: 'X', type: T_CONSTRUCTION, baseDate: '2024-03-20' },
];

export function buildSupplierWorld(sc: SupplierScenario, cbs: CbsFake = fullCbs()): World {
  const w = new World();
  w.supplier = {
    contractLink: sc.contractLink === undefined ? '501' : sc.contractLink,
    actual: sc.actual,
    contractualPayment: sc.contractualPayment,
    remainingToPay: sc.remainingToPay,
    paymentDate: sc.paymentDate,
    indexedFlag: sc.indexedFlag,
    contract: { type: sc.type, baseDate: sc.baseDate },
  };
  w.cbs = cbs;
  return w;
}

export async function runSupplierApply(sc: SupplierScenario, cbs?: CbsFake, mutate?: Mutate) {
  const w = buildSupplierWorld(sc, cbs);
  mutate?.(w);
  const result = await withWorld(w, () => applySupplierPayment({ supplierPaymentItemId: '700' }));
  return { w, out: observe(w, result) };
}

export async function runSupplierCalc(sc: SupplierScenario, cbs?: CbsFake, mutate?: Mutate) {
  const w = buildSupplierWorld(sc, cbs);
  mutate?.(w);
  const result = await withWorld(w, () => calculateSupplierPayment({ supplierPaymentItemId: '700' }));
  return { w, out: observe(w, result) };
}

// ─── PDF ─────────────────────────────────────────────────────────────────────

export interface PdfScenario {
  name: string;
  contract: { rate: number; baseIndex?: number | string | null; baseIndexDate?: string; resolvedBaseIndex?: number | string | null };
  items: WorldItem[];
  subs: Record<string, WorldSub[]>;
}

const paidSub = (name: string, created: string, principal: number, indexation: number, idx: number, chg: number): WorldSub => ({
  name,
  created_at: created,
  cols: {
    [sub.remainingPrincipal]: '0',
    [sub.remainingInterest]: '0',
    [sub.remainingIndexLinkage]: '0',
    [sub.splitPaymentAfterVat]: String(Math.round((principal + indexation) * 1.18 * 100) / 100),
    [sub.principalPayment]: String(principal),
    [sub.indexLinkage]: String(indexation),
    [sub.interest]: '0',
    [sub.currentIndexValue]: String(idx),
    [sub.indexChangePercent]: String(chg),
    [sub.vatPercent]: '18',
  },
});

const PDF_ITEMS: WorldItem[] = [
  { id: '1', name: '1 First', principal: 95000, due: '2025-06-01', principalInclVat: 112100, statusLabel: 'הושלם' },
  { id: '2', name: '2 Second', principal: 80000, due: '2025-10-01', principalInclVat: 94400, statusLabel: 'חלקי' },
  { id: '3', name: '3 Third', principal: 60000, due: '2026-06-01', principalInclVat: 70800, statusLabel: null },
  { id: '4', name: '4 Registration', principal: 10000, due: '2026-09-01', category: 'רישום זכויות', principalInclVat: 11800, statusLabel: null },
];

const PDF_SUBS: Record<string, WorldSub[]> = {
  '1': [paidSub('Jun 10, 2025', '2025-06-10T00:00:00.000Z', 95000, 4000, 141.25, 4.2)],
  '2': [
    {
      name: 'Nov 20, 2025',
      created_at: '2025-11-20T00:00:00.000Z',
      cols: {
        [sub.remainingPrincipal]: '30000',
        [sub.remainingInterest]: '0',
        [sub.remainingIndexLinkage]: '0',
        [sub.splitPaymentAfterVat]: '60180',
        [sub.principalPayment]: '50000',
        [sub.indexLinkage]: '1000',
        [sub.interest]: '0',
        [sub.currentIndexValue]: '141.8',
        [sub.indexChangePercent]: '1.3',
        [sub.vatPercent]: '18',
      },
    },
  ],
};

export const PDF_SCENARIOS: PdfScenario[] = [
  { name: 'base index by date', contract: { rate: 8, baseIndex: 90, baseIndexDate: '2024-06-20' }, items: PDF_ITEMS, subs: PDF_SUBS },
  { name: 'numeric base index only', contract: { rate: 8, baseIndex: 130.5 }, items: PDF_ITEMS, subs: PDF_SUBS },
];

export function buildPdfWorld(sc: PdfScenario, cbs: CbsFake = fullCbs()): World {
  const w = new World();
  w.contract = { ...sc.contract }; // the world mutates it (persisted base index) — never share scenario objects
  w.items = sc.items.map((i) => ({ ...i }));
  for (const [k, v] of Object.entries(sc.subs)) w.subitemsByParent.set(k, v.map((s) => ({ ...s })));
  w.cbs = cbs;
  return w;
}

export async function runPdf(sc: PdfScenario, cbs?: CbsFake, mutate?: Mutate) {
  const w = buildPdfWorld(sc, cbs);
  mutate?.(w);
  const result = await withWorld(w, () => buildPaymentStatement('77'));
  return { w, result };
}

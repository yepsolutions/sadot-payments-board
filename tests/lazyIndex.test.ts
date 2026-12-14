/**
 * Offline tests: CBS is queried only when an index-linked payment that actually takes part in the
 * allocation (or a statement line that needs fresh data) requires it. Non-indexed payments, registration
 * payments and statements without such lines make zero CBS requests and leave index columns empty.
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  CUSTOMER_SCENARIOS,
  PDF_SCENARIOS,
  SUPPLIER_APPLY_SCENARIOS,
  buildCustomerWorld,
  runCustomer,
  runPdf,
  runSupplierApply,
  withWorld,
  type CustomerScenario,
  type PdfScenario,
} from './helpers/scenarios';
import { COLS, fullCbs } from './helpers/world';
import { applyPayment } from '../src/services/paymentAllocation';
import * as config from '../src/config/config';

const { sub } = COLS;
const CUR = 'numeric_mm2b6jvk';
const BASE_COL = 'numeric_mm2b58jt';
const CONSTRUCTION = 200010;

type R = { success: boolean; subitemsCreated: number; error?: string };
const res = (o: { result: unknown }) => o.result as R;

const down = (w: { cbs: ReturnType<typeof fullCbs> }) => w.cbs.faults.set(CONSTRUCTION, 'http500');
const hasIndexColumns = (cv: Record<string, unknown>) => CUR in cv || BASE_COL in cv;

const MIXED: CustomerScenario = {
  name: 'mixed',
  amount: 60000,
  vat: 0,
  receiptDate: '2026-03-14', // → index period 01-2026 (140.5)
  contract: { rate: 8, baseIndex: 130 },
  items: [
    { id: '1', name: '1 First', principal: 30000, due: '2025-11-01', indexLinked: 'X' },
    { id: '2', name: '2 Second', principal: 50000, due: '2026-02-01', indexLinked: 'V' },
  ],
};

// ─── Customer: non-indexed and registration payments ─────────────────────────────────────────

test('non-index-linked (X) payment: zero CBS requests, both index columns left empty', async () => {
  const sc: CustomerScenario = { ...MIXED, items: MIXED.items.map((i) => ({ ...i, indexLinked: 'X' as const })) };
  const { w, out } = await runCustomer(sc);
  assert.equal(res(out).success, true);
  assert.equal(w.cbs.requests.length, 0);
  assert.ok(w.created.length >= 1);
  for (const c of w.created) {
    assert.equal(hasIndexColumns(c.columnValues), false);
    assert.equal(c.columnValues[sub.indexChangePercent], '0'); // unchanged: 0 for non-indexed
  }
});

test('non-index-linked (X) payment settles even when CBS is unavailable and no base index is configured', async () => {
  const sc: CustomerScenario = { ...MIXED, contract: { rate: 8 }, items: MIXED.items.map((i) => ({ ...i, indexLinked: 'X' as const })) };
  const { w, out } = await runCustomer(sc, undefined, down);
  assert.equal(res(out).success, true);
  assert.equal(w.cbs.requests.length, 0);
});

test('X payments keep every other column identical to the indexed run (financials unaffected)', async () => {
  const asX: CustomerScenario = { ...MIXED, items: MIXED.items.map((i) => ({ ...i, indexLinked: 'X' as const })) };
  const { w } = await runCustomer(asX);
  const first = w.created[0].columnValues;
  assert.equal(first[sub.interest] !== undefined && first[sub.indexLinkage] === '0', true);
  assert.equal(first[sub.principalPayment], '30000');
});

test('registration payment makes zero CBS requests', async () => {
  const sc = CUSTOMER_SCENARIOS.find((s) => s.category === 'רישום זכויות')!;
  const { w, out } = await runCustomer(sc);
  assert.equal(res(out).success, true);
  assert.equal(w.cbs.requests.length, 0);
});

// ─── Customer: mixed indexed / non-indexed allocation, lazy retrieval ────────────────────────

test('mixed X then V: indices are fetched once, only the indexed subitem stores them', async () => {
  const { w, out } = await runCustomer(MIXED);
  assert.equal(res(out).success, true);
  assert.equal(res(out).subitemsCreated, 2);
  assert.equal(w.cbs.requests.length, 1);
  assert.equal(hasIndexColumns(w.created[0].columnValues), false); // X line
  assert.equal(w.created[1].columnValues[CUR], '140.5'); // V line: 01-2026
  assert.equal(w.created[1].columnValues[BASE_COL], '130');
});

test('mixed V then X: one request; the X subitem stays empty', async () => {
  const sc: CustomerScenario = { ...MIXED, items: [{ ...MIXED.items[1], id: '1', due: '2025-11-01', principal: 30000 }, { ...MIXED.items[0], id: '2', due: '2026-02-01', principal: 50000 }] };
  const { w, out } = await runCustomer(sc);
  assert.equal(res(out).success, true);
  assert.equal(w.cbs.requests.length, 1);
  assert.equal(w.created[0].columnValues[CUR], '140.5');
  assert.equal(hasIndexColumns(w.created[1].columnValues), false);
});

test('no CBS retrieval when the receipt is used up before reaching the indexed payment', async () => {
  const sc: CustomerScenario = { ...MIXED, amount: 20000, items: [{ ...MIXED.items[0], principal: 100000 }, MIXED.items[1]] };
  const { w, out } = await runCustomer(sc, undefined, down);
  assert.equal(res(out).success, true);
  assert.equal(res(out).subitemsCreated, 1);
  assert.equal(w.cbs.requests.length, 0, 'the indexed payment is never reached → never fetched');
});

test('an already settled indexed payment that is skipped does not trigger CBS', async () => {
  const sc: CustomerScenario = {
    ...MIXED,
    amount: 20000,
    items: [{ ...MIXED.items[1], id: '1', principal: 30000, due: '2025-11-01' }, { ...MIXED.items[0], id: '2', principal: 50000, due: '2026-02-01' }],
    prior: {
      '1': [{ name: 'Jan 5, 2026', created_at: '2026-01-05T00:00:00.000Z', cols: { [sub.remainingPrincipal]: '0', [sub.remainingInterest]: '0', [sub.remainingIndexLinkage]: '0' } }],
    },
  };
  const { w, out } = await runCustomer(sc, undefined, down);
  assert.equal(res(out).success, true);
  assert.deepEqual(w.created.map((c) => c.parentId), ['2']);
  assert.equal(w.cbs.requests.length, 0);
});

test('mixed settlement: required index unavailable → nothing at all is written', async () => {
  const { w, out } = await runCustomer(MIXED, undefined, down);
  const r = res(out);
  assert.equal(r.success, false);
  assert.equal(r.subitemsCreated, 0);
  assert.match(String(r.error), /Required index unavailable/);
  assert.equal(w.created.length, 0, 'the non-indexed line is not settled either (no partial execution)');
  assert.equal(w.statusUpdates.length, 0);
  assert.equal(w.writeCount, 0);
  assert.equal(w.logs.filter((l) => l.includes('INDEX_RESOLUTION_FAILED')).length, 1);
});

test('mixed settlement: a missing base index stops it before any write', async () => {
  const { w, out } = await runCustomer({ ...MIXED, contract: { rate: 8 } });
  assert.equal(res(out).success, false);
  assert.equal(w.writeCount, 0);
});

test('indexed payment stores the values it used: current index, base index (numeric and by date)', async () => {
  const numeric = await runCustomer(CUSTOMER_SCENARIOS[0]);
  assert.equal(numeric.out.created[0].columnValues[CUR], '140.5');
  assert.equal(numeric.out.created[0].columnValues[BASE_COL], '130');
  const dated = await runCustomer({ ...CUSTOMER_SCENARIOS[0], contract: { rate: 8, baseIndexDate: '2024-06-20' } });
  assert.equal(dated.out.created[0].columnValues[BASE_COL], '130.7');
  assert.equal(dated.w.cbs.requests.length, 1);
});

// ─── Empty index columns are safe for later settlements, balances and the PDF ────────────────

test('a settlement after an X settlement (empty index columns) works, also if the line becomes indexed', async () => {
  const first: CustomerScenario = { ...MIXED, amount: 20000, items: [{ ...MIXED.items[0], principal: 100000 }] };
  const w = buildCustomerWorld(first);
  const r1 = (await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }))) as R;
  assert.equal(r1.success, true);
  assert.equal(hasIndexColumns(w.created[0].columnValues), false);

  // second receipt on the same line, still X: the opening balance comes from the first subitem's remaining columns
  w.actual.amount = 30000;
  const r2 = (await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }))) as R;
  assert.equal(r2.success, true);
  assert.equal(w.created[1].columnValues[sub.remainingPrincipalBeforePayment], w.created[0].columnValues[sub.remainingPrincipal]);
  assert.equal(w.created[1].columnValues[sub.remainingInterestBeforePayment] !== undefined, true);
  assert.equal(hasIndexColumns(w.created[1].columnValues), false);

  // the line is switched to indexed: the third settlement starts from the same balances and stores indices
  w.items[0].indexLinked = 'V';
  w.actual.amount = 10000;
  const r3 = (await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }))) as R;
  assert.equal(r3.success, true);
  assert.equal(w.created[2].columnValues[sub.remainingPrincipalBeforePayment], w.created[1].columnValues[sub.remainingPrincipal]);
  assert.equal(w.created[2].columnValues[CUR], '140.5');
  assert.equal(w.created[2].columnValues[BASE_COL], '130');
  assert.equal(w.cbs.requests.length, 1, 'only the indexed settlement queried CBS');
});

const xSub = (name: string, created: string, remaining: string) => ({
  name,
  created_at: created,
  cols: {
    [sub.remainingPrincipal]: remaining,
    [sub.remainingInterest]: '0',
    [sub.remainingIndexLinkage]: '0',
    [sub.splitPaymentAfterVat]: '23600',
    [sub.principalPayment]: '20000',
    [sub.indexLinkage]: '0',
    [sub.interest]: '0',
    [sub.vatPercent]: '18',
    // no currentIndexValue / indexChangePercent: left empty by a non-indexed settlement
  },
});

test('PDF of non-indexed lines with empty index columns: zero CBS requests, no index shown', async () => {
  const sc: PdfScenario = {
    name: 'x only',
    contract: { rate: 8, baseIndex: 130.5, baseIndexDate: '2024-06-20' },
    items: [
      { id: '1', name: '1 First', principal: 50000, due: '2025-10-01', indexLinked: 'X', principalInclVat: 59000, statusLabel: 'חלקי' },
      { id: '2', name: '2 Second', principal: 40000, due: '2026-06-01', indexLinked: 'X', principalInclVat: 47200, statusLabel: null },
    ],
    subs: { '1': [xSub('Nov 20, 2025', '2025-11-20T00:00:00.000Z', '30000')] },
  };
  const { w, result } = await runPdf(sc, undefined, down);
  assert.equal(result.success, true);
  assert.equal(w.cbs.requests.length, 0);
  const row = result.data!.rows[0];
  assert.equal(row.receipts[0].indexValue, null);
  assert.equal(row.receipts[0].indexMonth, null);
  assert.equal(row.receipts[row.receipts.length - 1].indexValue, null); // next-payment sub-row
  assert.equal(result.data!.header.baseIndex, null); // no indexed line → base index not resolved
  assert.equal(result.data!.summary.totalPrincipalPaid, 23600);
});

test('PDF of a line that became indexed after a non-indexed settlement: base index fills in for the missing stored value', async () => {
  const sc: PdfScenario = {
    name: 'flipped',
    contract: { rate: 8, baseIndex: 130.5 },
    items: [{ id: '1', name: '1 First', principal: 50000, due: '2025-10-01', indexLinked: 'V', principalInclVat: 59000, statusLabel: 'חלקי' }],
    subs: { '1': [xSub('Nov 20, 2025', '2025-11-20T00:00:00.000Z', '30000')] },
  };
  const { w, result } = await runPdf(sc);
  assert.equal(result.success, true);
  assert.equal(w.cbs.requests.length, 1);
  const last = result.data!.rows[0].receipts[result.data!.rows[0].receipts.length - 1];
  assert.equal(last.indexValue, 144.8); // today's index (10-2026)
  assert.equal(last.indexChangePercent, Math.round((144.8 / 130.5 - 1) * 100 * 100) / 100); // from the base index
});

test('PDF: paid indexed lines with stored values need no CBS when no line can accrue indexation', async () => {
  const sc: PdfScenario = { ...PDF_SCENARIOS[1], items: [PDF_SCENARIOS[1].items[0]], subs: { '1': PDF_SCENARIOS[1].subs['1'] } };
  const { w, result } = await runPdf(sc, undefined, down);
  assert.equal(result.success, true);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(result.data!.rows[0].receipts[0].indexValue, 141.25);
  assert.equal(result.data!.rows[0].receipts[0].indexMonth, 'אפריל 2025'); // month label from the date, no request
});

// ─── Supplier ────────────────────────────────────────────────────────────────────────────────

test('supplier: indexed settlement makes exactly one request; non-indexed makes none', async () => {
  const indexed = await runSupplierApply(SUPPLIER_APPLY_SCENARIOS[0]);
  assert.equal(indexed.w.cbs.requests.length, 1);
  assert.equal(indexed.w.created[0].columnValues.numeric_mm2sarw5, '140.78');
  assert.equal(indexed.w.created[0].columnValues.numeric_mm2sdepm, '129.9');
  const plainPay = await runSupplierApply(SUPPLIER_APPLY_SCENARIOS.find((s) => s.name.startsWith('indexation switched off'))!);
  assert.equal(plainPay.w.cbs.requests.length, 0);
});

// ─── No runtime dependency on the retired Indices board ─────────────────────────────────────

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test('no active code depends on the old Indices board', () => {
  const root = join(__dirname, '..');
  const files = [...walk(join(root, 'src')), ...walk(join(root, 'scripts')), join(root, 'package.json'), join(root, '.mondaycoderc')];
  const forbidden = ['5092654858', 'INDEX_BOARD', 'INDEX_SOURCE', 'indexBoard', 'get-index', 'fill-construction-index', 'getIndexSource', 'numeric_mm14kv1j'];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const word of forbidden) assert.equal(text.includes(word), false, `${f} still mentions ${word}`);
  }
  assert.equal(existsSync(join(root, 'src', 'services', 'indexBoard.ts')), false);
  assert.equal('INDEX_BOARD' in config, false);
});

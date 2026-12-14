/**
 * Offline tests: the resolved base index persisted on the contract (numeric_mma0ssdh) and the actual index
 * period stored on settlement subitems (text_mma1dp0r). monday + CBS are in-memory fakes. Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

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
import type { World, WorldSub } from './helpers/world';
import { COLS } from './helpers/world';
import { applyPayment } from '../src/services/paymentAllocation';

const { sub } = COLS;
const RB = 'numeric_mma0ssdh';
const PERIOD = 'text_mma1dp0r';
const CUR = 'numeric_mm2b6jvk';
const BASE_COL = 'numeric_mm2b58jt';
const CONSTRUCTION = 200010;

type R = { success: boolean; subitemsCreated: number; error?: string };
const res = (o: { result: unknown }) => o.result as R;
const BASE: CustomerScenario = CUSTOMER_SCENARIOS[0]; // 2026-03-14 → 01-2026 (140.5), numeric base 130, 2 indexed items
const SPLIT = CUSTOMER_SCENARIOS.find((s) => s.name.startsWith('split across'))!; // two indexed subitems
const UNPUBLISHED = CUSTOMER_SCENARIOS.find((s) => s.name.startsWith('unpublished'))!; // 2026-12-20: requested 11-2026

const run = (w: World) => withWorld(w, () => applyPayment({ actualPaymentItemId: '900' })) as Promise<R>;
const lines = (w: World, tag: string) => w.logs.filter((l) => l.includes(tag));
const parseLine = (l: string) => {
  assert.ok(!l.includes('\n'));
  return JSON.parse(l.slice(l.indexOf('{'))) as Record<string, unknown>;
};

// ─── Persisting the resolved base index ──────────────────────────────────────────────────────

test('first indexed settlement with an empty persisted base: persisted once, exact value, right board/column', async () => {
  const { w, out } = await runCustomer({ ...BASE, contract: { rate: 8, baseIndex: 130.456 } });
  assert.equal((out.result as R).success, true);
  assert.equal(w.contractWrites.length, 1);
  assert.deepStrictEqual(w.contractWrites[0], { itemId: '77', boardId: '5092167972', values: { [RB]: '130.456' } }); // no rounding
  assert.equal(out.created[0].columnValues[BASE_COL], '130.46'); // subitem column keeps its existing 2-decimal rounding
});

test('the persisted value follows the existing precedence: base date beats the numeric base', async () => {
  const { w } = await runCustomer({ ...BASE, contract: { rate: 8, baseIndex: 90, baseIndexDate: '2024-06-20' } });
  assert.equal(w.contractWrites.length, 1);
  assert.equal(w.contractWrites[0].values[RB], '130.7'); // 05-2024 from CBS
});

test('an explicit numeric base of 100 is resolved and persisted like any other valid value', async () => {
  const { w, out } = await runCustomer({ ...BASE, contract: { rate: 8, baseIndex: 100 } });
  assert.equal(out.created[0].columnValues[BASE_COL], '100');
  assert.equal(w.contractWrites[0].values[RB], '100');
});

test('subsequent settlements reuse the stored base: no base-date lookup, no re-read, no overwrite', async () => {
  const sc: CustomerScenario = { ...BASE, contract: { rate: 8, baseIndexDate: '2024-06-20' } };
  const w = buildCustomerWorld(sc);
  assert.equal((await run(w)).success, true);
  assert.equal(w.contractWrites.length, 1);
  assert.equal(w.contract.resolvedBaseIndex, '130.7');

  // the configured base date is changed to one CBS cannot resolve: the stored value is still what is used
  w.contract.baseIndexDate = '2011-07-20';
  w.actual.amount = 10000;
  const rechecks = w.opCounts.GetContractBaseIndex;
  const r2 = await run(w);
  assert.equal(r2.success, true);
  assert.equal(w.created[w.created.length - 1].columnValues[BASE_COL], '130.7');
  assert.equal(w.contractWrites.length, 1, 'never overwritten');
  assert.equal(w.opCounts.GetContractBaseIndex, rechecks, 'no conflict re-read when the base was already stored');
  assert.equal(w.cbs.requestsFor(CONSTRUCTION), 2, 'one CBS request per settlement, for the current index only');
});

test('a valid persisted base takes precedence over the base date and the numeric base (no CBS base lookup)', async () => {
  const sc: CustomerScenario = { ...BASE, contract: { rate: 8, baseIndex: 130, baseIndexDate: '2011-07-20', resolvedBaseIndex: 125.5 } };
  const { w, out } = await runCustomer(sc);
  assert.equal((out.result as R).success, true); // the unresolvable base date is never looked at
  assert.equal(out.created[0].columnValues[BASE_COL], '125.5');
  assert.equal(out.created[0].columnValues[CUR], '140.5'); // current index still comes from CBS for the payment date
  assert.equal(w.contractWrites.length, 0);
  assert.equal(w.opCounts.GetContractBaseIndex ?? 0, 0);
  assert.equal(w.cbs.requests.length, 1);
});

test('a persisted base of exactly 100 is valid', async () => {
  const { out } = await runCustomer({ ...BASE, contract: { rate: 8, baseIndex: 130, resolvedBaseIndex: 100 } });
  assert.equal(out.created[0].columnValues[BASE_COL], '100');
});

test('an intentionally changed persisted base is used by the next settlement', async () => {
  const w = buildCustomerWorld({ ...BASE, contract: { rate: 8, baseIndex: 130, resolvedBaseIndex: 125.5 } });
  await run(w);
  w.contract.resolvedBaseIndex = 128; // manual change
  w.actual.amount = 10000;
  await run(w);
  assert.equal(w.created[w.created.length - 1].columnValues[BASE_COL], '128');
  assert.equal(w.contractWrites.length, 0);
});

test('invalid persisted values stop an indexed settlement (never replaced); non-indexed and registration are unaffected', async () => {
  for (const bad of ['0', '-5', 'abc']) {
    const { w, out } = await runCustomer({ ...BASE, contract: { rate: 8, baseIndex: 130, resolvedBaseIndex: bad } });
    const r = out.result as R;
    assert.equal(r.success, false, bad);
    assert.match(String(r.error), /Required index unavailable/);
    assert.equal(w.writeCount, 0);
    assert.equal(w.contract.resolvedBaseIndex, bad, 'the stored value is left untouched');
    const log = parseLine(lines(w, 'INDEX_RESOLUTION_FAILED')[0]);
    assert.equal(log.missing, 'base');
    assert.match(String(log.reason), /numeric_mma0ssdh/);
  }
  const xItems = BASE.items.map((i) => ({ ...i, indexLinked: 'X' as const }));
  const x = await runCustomer({ ...BASE, items: xItems, contract: { rate: 8, resolvedBaseIndex: 'abc' } });
  assert.equal((x.out.result as R).success, true);
  const reg = CUSTOMER_SCENARIOS.find((s) => s.category === 'רישום זכויות')!;
  const r = await runCustomer({ ...reg, contract: { rate: 0, resolvedBaseIndex: 'abc' } });
  assert.equal((r.out.result as R).success, true);
});

// ─── Never persisted when it must not be ─────────────────────────────────────────────────────

test('nothing is persisted for non-indexed, registration or supplier payments', async () => {
  const xItems = BASE.items.map((i) => ({ ...i, indexLinked: 'X' as const }));
  const x = await runCustomer({ ...BASE, items: xItems });
  assert.equal(x.w.contractWrites.length, 0);
  assert.equal(x.w.opCounts.GetContractBaseIndex ?? 0, 0);
  assert.equal(x.w.cbs.requests.length, 0);
  const reg = await runCustomer(CUSTOMER_SCENARIOS.find((s) => s.category === 'רישום זכויות')!);
  assert.equal(reg.w.contractWrites.length, 0);
  assert.equal(reg.w.cbs.requests.length, 0);
  const sup = await runSupplierApply(SUPPLIER_APPLY_SCENARIOS[0]);
  assert.equal(sup.w.contractWrites.length, 0);
});

test('nothing is persisted when index retrieval fails, or when no indexed line takes part in the settlement', async () => {
  const failed = await runCustomer(BASE, undefined, (w) => w.cbs.faults.set(CONSTRUCTION, 'http500'));
  assert.equal((failed.out.result as R).success, false);
  assert.equal(failed.w.writeCount, 0);

  const unresolvableDate = await runCustomer({ ...BASE, contract: { rate: 8, baseIndexDate: '2011-07-20' } });
  assert.equal((unresolvableDate.out.result as R).success, false);
  assert.equal(unresolvableDate.w.contractWrites.length, 0);

  // the only indexed line is already settled → skipped; the receipt goes to the non-indexed line
  const sc: CustomerScenario = {
    ...BASE,
    amount: 20000,
    items: [
      { id: '1', name: '1 First', principal: 30000, due: '2025-11-01', indexLinked: 'V' },
      { id: '2', name: '2 Second', principal: 50000, due: '2026-02-01', indexLinked: 'X' },
    ],
    prior: { '1': [{ name: 'Jan 5, 2026', created_at: '2026-01-05T00:00:00.000Z', cols: { [sub.remainingPrincipal]: '0', [sub.remainingInterest]: '0', [sub.remainingIndexLinkage]: '0' } }] },
  };
  const skipped = await runCustomer(sc);
  assert.equal((skipped.out.result as R).success, true);
  assert.equal(skipped.w.contractWrites.length, 0);
  assert.equal(skipped.w.cbs.requests.length, 0);
});

test('a failing subitem creation persists nothing', async () => {
  const w = buildCustomerWorld(BASE);
  w.failOps.add('CreateSubitem');
  await assert.rejects(() => run(w), /simulated monday failure/);
  assert.equal(w.contractWrites.length, 0);
  assert.equal(w.contract.resolvedBaseIndex, undefined);
});

test('mixed X then V: the base is persisted once, right after the first INDEXED subitem', async () => {
  const sc: CustomerScenario = {
    ...BASE,
    amount: 60000,
    items: [
      { id: '1', name: '1 First', principal: 30000, due: '2025-11-01', indexLinked: 'X' },
      { id: '2', name: '2 Second', principal: 50000, due: '2026-02-01', indexLinked: 'V' },
    ],
  };
  const { w } = await runCustomer(sc);
  assert.equal(w.contractWrites.length, 1);
  const seq = w.opSequence.filter((o) => ['CreateSubitem', 'PersistContractBaseIndex', 'UpdateContractualPaymentStatus'].includes(o));
  assert.deepStrictEqual(seq, ['CreateSubitem', 'UpdateContractualPaymentStatus', 'CreateSubitem', 'PersistContractBaseIndex', 'UpdateContractualPaymentStatus']);
  assert.equal(w.cbs.requests.length, 1);
});

test('several indexed subitems in one settlement persist the base only once', async () => {
  const { w, out } = await runCustomer(SPLIT);
  assert.equal(out.created.length, 2);
  assert.equal(w.contractWrites.length, 1);
});

// ─── Persist failure, conflicts, concurrency ─────────────────────────────────────────────────

test('persist failure after the subitem exists: settlement stays successful, BASE_INDEX_PERSIST_FAILED logged, retried later', async () => {
  const w = buildCustomerWorld(BASE);
  w.failOps.add('PersistContractBaseIndex');
  const r1 = await run(w);
  assert.equal(r1.success, true);
  assert.equal(w.created.length, 1);
  assert.equal(w.statusUpdates.length, 1, 'the settlement completed normally');
  assert.equal(w.contractWrites.length, 0);
  const log = lines(w, 'BASE_INDEX_PERSIST_FAILED');
  assert.equal(log.length, 1);
  assert.deepStrictEqual(Object.keys(parseLine(log[0])), ['operation', 'contractItemId', 'actualPaymentItemId', 'resolvedBaseIndex', 'storedBaseIndex', 'reason']);
  assert.equal(parseLine(log[0]).resolvedBaseIndex, 130);
  assert.match(w.logs.join('\n'), /BASE_INDEX_PERSIST_FAILED/);

  // the next indexed settlement resolves again and persists
  w.failOps.clear();
  w.actual.amount = 10000;
  assert.equal((await run(w)).success, true);
  assert.equal(w.contractWrites.length, 1);
  assert.equal(w.contract.resolvedBaseIndex, '130');
});

test('pre-write conflict: a different base stored concurrently aborts before any financial write', async () => {
  const w = buildCustomerWorld(BASE);
  w.onBaseIndexRecheck = () => {
    w.contract.resolvedBaseIndex = '131';
  };
  const r = await run(w);
  assert.equal(r.success, false);
  assert.equal(r.subitemsCreated, 0);
  assert.match(String(r.error), /Base index conflict/);
  assert.equal(w.writeCount, 0);
  assert.equal(w.contract.resolvedBaseIndex, '131', 'the concurrent value is never overwritten');
  const log = lines(w, 'BASE_INDEX_CONFLICT');
  assert.equal(log.length, 1);
  const f = parseLine(log[0]);
  assert.equal(f.resolvedBaseIndex, 130);
  assert.equal(f.storedBaseIndex, 131);
});

test('pre-write conflict: an invalid value that appears concurrently also aborts', async () => {
  const w = buildCustomerWorld(BASE);
  w.onBaseIndexRecheck = () => {
    w.contract.resolvedBaseIndex = 'abc';
  };
  const r = await run(w);
  assert.equal(r.success, false);
  assert.equal(w.writeCount, 0);
  assert.equal(lines(w, 'BASE_INDEX_CONFLICT').length, 1);
});

test('a concurrent writer that stored the same value: settlement proceeds and nothing is written to the contract', async () => {
  const w = buildCustomerWorld(BASE);
  w.onBaseIndexRecheck = () => {
    w.contract.resolvedBaseIndex = '130';
  };
  const r = await run(w);
  assert.equal(r.success, true);
  assert.equal(w.created.length, 1);
  assert.equal(w.contractWrites.length, 0);
  assert.equal(lines(w, 'BASE_INDEX_CONFLICT').length, 0);
});

test('two overlapping first settlements never leave different values (deterministic resolution)', async () => {
  const w = buildCustomerWorld({ ...BASE, contract: { rate: 8, baseIndexDate: '2024-06-20' } });
  const both = await withWorld(w, () => Promise.all([applyPayment({ actualPaymentItemId: '900' }), applyPayment({ actualPaymentItemId: '900' })]));
  assert.ok((both as R[]).every((r) => r.success));
  assert.ok(w.contractWrites.length >= 1 && w.contractWrites.length <= 2);
  assert.ok(w.contractWrites.every((c) => c.values[RB] === '130.7'), 'every write carries the same value');
  assert.equal(w.contract.resolvedBaseIndex, '130.7');
});

test('documented limitation: monday has no compare-and-set, so a write landing between the re-read and the write is overwritten', async () => {
  const w = buildCustomerWorld(BASE);
  const handle = w.handleMonday.bind(w);
  w.handleMonday = (body) => {
    if (/mutation\s+CreateSubitem\b/.test(body.query)) w.contract.resolvedBaseIndex = '131'; // after the pre-write check
    return handle(body);
  };
  const r = await run(w);
  assert.equal(r.success, true);
  assert.equal(w.contract.resolvedBaseIndex, '130', 'last write wins inside that window (milliseconds; equal values in practice)');
  assert.equal(lines(w, 'BASE_INDEX_CONFLICT').length, 0);
});

// ─── monday request counts ───────────────────────────────────────────────────────────────────

test('monday request counts: +2 on the first indexed settlement (re-read + write), +0 afterwards, +0 for the period column', async () => {
  const empty = buildCustomerWorld(BASE);
  await run(empty);
  const stored = buildCustomerWorld({ ...BASE, contract: { rate: 8, baseIndex: 130, resolvedBaseIndex: 130 } });
  await run(stored);
  assert.equal(empty.mondayRequests - stored.mondayRequests, 2);
  assert.equal(empty.opCounts.GetContractBaseIndex, 1);
  assert.equal(empty.opCounts.PersistContractBaseIndex, 1);
  assert.equal(stored.opCounts.GetContractBaseIndex ?? 0, 0);
  assert.equal(stored.opCounts.PersistContractBaseIndex ?? 0, 0);
  assert.equal(empty.opCounts.GetContract, 1, 'the persisted column is read with the existing contract query');
});

// ─── Actual index period stored on the subitem ───────────────────────────────────────────────

test('the actual resolved period is stored with the current index (MM-YYYY)', async () => {
  const { out } = await runCustomer(BASE);
  assert.equal(out.created[0].columnValues[PERIOD], '01-2026');
  assert.equal(out.created[0].columnValues[CUR], '140.5');
});

test('unpublished requested period: the stored period is the one actually used, not the requested one', async () => {
  const { out } = await runCustomer(UNPUBLISHED); // receipt 2026-12-20 → requested 11-2026, unpublished
  assert.equal(out.created[0].columnValues[PERIOD], '10-2026');
  assert.equal(out.created[0].columnValues[CUR], '144.8');
});

test('index override date: the period reflects the override', async () => {
  const sc = CUSTOMER_SCENARIOS.find((s) => s.name.startsWith('index date override'))!;
  const { out } = await runCustomer(sc);
  assert.equal(out.created[0].columnValues[PERIOD], '12-2025');
});

test('no period for non-indexed or registration payments; supplier subitems are unchanged', async () => {
  const xItems = BASE.items.map((i) => ({ ...i, indexLinked: 'X' as const }));
  const x = await runCustomer({ ...BASE, items: xItems });
  for (const c of x.out.created) assert.equal(PERIOD in c.columnValues, false);
  const reg = await runCustomer(CUSTOMER_SCENARIOS.find((s) => s.category === 'רישום זכויות')!);
  for (const c of reg.out.created) assert.equal(PERIOD in c.columnValues, false);
  const sup = await runSupplierApply(SUPPLIER_APPLY_SCENARIOS[0]);
  assert.equal(PERIOD in sup.out.created[0].columnValues, false);
});

test('the period adds no request: one create_subitem per subitem, one CBS request', async () => {
  const { w } = await runCustomer(SPLIT);
  assert.equal(w.opCounts.CreateSubitem, 2);
  assert.equal(w.cbs.requests.length, 1);
});

// ─── PDF ─────────────────────────────────────────────────────────────────────────────────────

const paidOnly = (contract: PdfScenario['contract'], subOverride?: (s: WorldSub) => WorldSub): PdfScenario => ({
  ...PDF_SCENARIOS[1],
  contract,
  items: [PDF_SCENARIOS[1].items[0]],
  subs: { '1': PDF_SCENARIOS[1].subs['1'].map((s) => (subOverride ? subOverride(s) : s)) },
});

test('PDF uses the persisted base: no CBS request for the header base, nothing written', async () => {
  const sc = paidOnly({ rate: 8, baseIndex: 90, baseIndexDate: '2024-06-20', resolvedBaseIndex: 125.5 });
  const { w, result } = await runPdf(sc, undefined, (world) => world.cbs.faults.set(CONSTRUCTION, 'http500'));
  assert.equal(result.success, true);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(result.data!.header.baseIndex, 125.5);
  assert.equal(result.data!.header.baseIndexPeriod, '05-2024', 'label derived from the configured base date, no request');
  assert.equal(w.contractWrites.length, 0);
});

test('PDF with an empty persisted column keeps the existing behavior and never populates it', async () => {
  const sc = paidOnly({ rate: 8, baseIndex: 90, baseIndexDate: '2024-06-20' });
  const { w, result } = await runPdf(sc);
  assert.equal(result.success, true);
  assert.equal(result.data!.header.baseIndex, 130.7); // resolved from CBS
  assert.equal(w.cbs.requests.length, 1);
  assert.equal(w.contractWrites.length, 0);
  assert.equal(w.contract.resolvedBaseIndex, undefined);
});

test('PDF calculations use the persisted base (same result as a numeric base of that value); only today\'s index is fetched', async () => {
  const persisted = await runPdf({ ...PDF_SCENARIOS[0], contract: { rate: 8, baseIndex: 90, baseIndexDate: '2024-06-20', resolvedBaseIndex: 125.5 } });
  const numeric = await runPdf({ ...PDF_SCENARIOS[0], contract: { rate: 8, baseIndex: 125.5 } });
  assert.equal(persisted.result.success, true);
  assert.deepStrictEqual(persisted.result.data!.rows, numeric.result.data!.rows);
  assert.deepStrictEqual(persisted.result.data!.summary, numeric.result.data!.summary);
  assert.equal(persisted.w.cbs.requests.length, 1, "today's index only");
  assert.equal(persisted.w.contractWrites.length, 0);
});

test('PDF with an invalid persisted base fails clearly when a base is needed, but not otherwise', async () => {
  const bad = await runPdf({ ...PDF_SCENARIOS[1], contract: { rate: 8, baseIndex: 130.5, resolvedBaseIndex: 'abc' } });
  assert.equal(bad.result.success, false);
  assert.match(String(bad.result.error), /Required index unavailable/);
  assert.match(bad.w.logs.join('\n'), /numeric_mma0ssdh/);
  const registrationOnly: PdfScenario = {
    name: 'registration only',
    contract: { rate: 0, resolvedBaseIndex: 'abc' },
    items: [{ id: '4', name: '4 Registration', principal: 10000, due: '2026-09-01', category: 'רישום זכויות', principalInclVat: 11800, statusLabel: null }],
    subs: {},
  };
  assert.equal((await runPdf(registrationOnly)).result.success, true);
});

test('PDF shows the stored index period (even when it differs from the date-derived month); no CBS request', async () => {
  // receipt "Jun 10, 2025" would derive 04-2025; the settlement actually used 03-2025
  const sc = paidOnly({ rate: 8, baseIndex: 130.5 }, (s) => ({ ...s, cols: { ...s.cols, [PERIOD]: '03-2025' } }));
  const { w, result } = await runPdf(sc, undefined, (world) => world.cbs.faults.set(CONSTRUCTION, 'http500'));
  assert.equal(result.success, true);
  assert.equal(result.data!.rows[0].receipts[0].indexMonth, 'מרץ 2025');
  assert.equal(result.data!.rows[0].receipts[0].indexValue, 141.25); // stored value unchanged
  assert.equal(w.cbs.requests.length, 0);
});

test('PDF historical subitems without a stored period keep the date-derived label (limitation) — still no CBS request', async () => {
  const sc = paidOnly({ rate: 8, baseIndex: 130.5 });
  const { w, result } = await runPdf(sc, undefined, (world) => world.cbs.faults.set(CONSTRUCTION, 'http500'));
  assert.equal(result.data!.rows[0].receipts[0].indexMonth, 'אפריל 2025'); // derived from 2025-06-10; may differ from the
  assert.equal(w.cbs.requests.length, 0); // period actually used if that month was unpublished at settlement
});

test('PDF: no label when neither a stored period nor a valid current index value exists; invalid stored text is ignored', async () => {
  const noValue = paidOnly({ rate: 8, baseIndex: 130.5 }, (s) => {
    const cols = { ...s.cols };
    delete cols[sub.currentIndexValue];
    return { ...s, cols };
  });
  const a = await runPdf(noValue);
  assert.equal(a.result.data!.rows[0].receipts[0].indexMonth, null);
  assert.equal(a.result.data!.rows[0].receipts[0].indexValue, null);

  const garbage = paidOnly({ rate: 8, baseIndex: 130.5 }, (s) => ({ ...s, cols: { ...s.cols, [PERIOD]: 'not a period' } }));
  const b = await runPdf(garbage);
  assert.equal(b.result.data!.rows[0].receipts[0].indexMonth, 'אפריל 2025'); // falls back to the derived label
});

test('PDF: non-indexed lines and registration rows never show an index label', async () => {
  const xOnly: PdfScenario = {
    ...PDF_SCENARIOS[1],
    items: [{ ...PDF_SCENARIOS[1].items[0], indexLinked: 'X' }],
    subs: { '1': PDF_SCENARIOS[1].subs['1'].map((s) => { const cols = { ...s.cols }; delete cols[sub.currentIndexValue]; return { ...s, cols }; }) },
  };
  const { result, w } = await runPdf(xOnly);
  assert.equal(result.data!.rows[0].receipts[0].indexMonth, null);
  assert.equal(w.cbs.requests.length, 0);
});

/**
 * Offline tests: a required base/current index that is missing, invalid or unavailable must never
 * produce a financial result (no implicit 100, no silent substitution), must be logged as a single
 * INDEX_RESOLUTION_FAILED line, and must not block operations that do not need the index.
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CUSTOMER_SCENARIOS,
  PDF_SCENARIOS,
  SUPPLIER_APPLY_SCENARIOS,
  SUPPLIER_CALC_SCENARIOS,
  runCustomer,
  runPdf,
  runSupplierApply,
  runSupplierCalc,
  type CustomerScenario,
  type PdfScenario,
} from './helpers/scenarios';
import type { World } from './helpers/world';

type CustomerResult = { success: boolean; subitemsCreated: number; error?: string };

const LOG_KEYS = ['operation', 'contractItemId', 'actualPaymentItemId', 'indexType', 'seriesId', 'requestedDate', 'indexPeriod', 'missing', 'reason'];
type FailureLog = Record<string, unknown>;

/** All INDEX_RESOLUTION_FAILED lines, parsed. Each must be one physical line with the fixed key set. */
function failureLogs(w: World): FailureLog[] {
  return w.logs
    .filter((l) => l.includes('INDEX_RESOLUTION_FAILED'))
    .map((l) => {
      assert.ok(!l.includes('\n'), 'single-line log');
      const parsed = JSON.parse(l.slice(l.indexOf('{'))) as FailureLog;
      assert.deepStrictEqual(Object.keys(parsed), LOG_KEYS);
      return parsed;
    });
}
const oneLog = (w: World): FailureLog => {
  const logs = failureLogs(w);
  assert.equal(logs.length, 1, `exactly one INDEX_RESOLUTION_FAILED line, got ${logs.length}`);
  return logs[0];
};

const BASE: CustomerScenario = CUSTOMER_SCENARIOS[0]; // receipt 2026-03-14, numeric base 130, two index-linked items
const withContract = (contract: CustomerScenario['contract'], extra: Partial<CustomerScenario> = {}): CustomerScenario => ({
  ...BASE,
  name: 'validation',
  contract,
  ...extra,
});

function assertCustomerStopped(r: CustomerResult, w: World) {
  assert.equal(r.success, false);
  assert.equal(r.subitemsCreated, 0);
  assert.match(String(r.error), /Required index unavailable/);
  assert.equal(w.created.length, 0, 'no settlement subitem');
  assert.equal(w.statusUpdates.length, 0, 'no status write');
  assert.equal(w.writeCount, 0, 'no financial write of any kind');
}
const result = (o: { result: unknown }) => o.result as CustomerResult;

// ─── Customer: base index configuration ──────────────────────────────────────────────────────

test('customer: neither a numeric base nor a base date → no implicit 100, nothing written', async () => {
  for (const baseIndex of [undefined, null, '']) {
    const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex: baseIndex as number | undefined }));
    assertCustomerStopped(result(out), w);
    const log = oneLog(w);
    assert.equal(log.operation, 'applyPayment');
    assert.equal(log.actualPaymentItemId, '900');
    assert.equal(log.contractItemId, 77);
    assert.equal(log.missing, 'base');
    assert.match(String(log.reason), /neither a base index date nor a numeric base index/);
  }
});

test('customer: invalid numeric base (0, negative, non-numeric) is rejected, not replaced by 100', async () => {
  for (const baseIndex of ['0', '-5', 'abc', '0.0']) {
    const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex }));
    assertCustomerStopped(result(out), w);
    const log = oneLog(w);
    assert.equal(log.missing, 'base');
    assert.match(String(log.reason), /not a positive number/, baseIndex);
  }
});

test('customer: an explicitly configured base index of 100 is valid', async () => {
  for (const baseIndex of [100, '100', 100.0]) {
    const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex }));
    assert.equal(result(out).success, true);
    assert.equal(w.created[0].columnValues.numeric_mm2b58jt, '100');
    assert.equal(failureLogs(w).length, 0);
  }
});

test('customer: base index DATE takes precedence — even over an invalid numeric base', async () => {
  const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex: 'abc', baseIndexDate: '2024-06-20' }));
  assert.equal(result(out).success, true);
  assert.equal(w.created[0].columnValues.numeric_mm2b58jt, '130.7'); // 05-2024
  assert.equal(failureLogs(w).length, 0);
});

test('customer: a base index date that cannot be resolved never falls back to the numeric base', async () => {
  const baseIndexDate = '2011-07-20'; // CBS has no 2011-base value before 2011-08
  const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex: 130, baseIndexDate }));
  assertCustomerStopped(result(out), w);
  const log = oneLog(w);
  assert.equal(log.missing, 'base');
  assert.equal(log.requestedDate, baseIndexDate);
  assert.equal(log.indexType, 'CONSTRUCTION_INPUT');
  assert.equal(log.seriesId, 200010);
  assert.equal(log.indexPeriod, '06-2011');
});

test('customer: contract not found → base index cannot be determined, nothing written', async () => {
  const { w, out } = await runCustomer(BASE, undefined, (world) => {
    const handle = world.handleMonday.bind(world);
    world.handleMonday = (body) => (/query\s+GetContract\b/.test(body.query) ? new Response(JSON.stringify({ data: { items: [] } })) : handle(body));
  });
  assertCustomerStopped(result(out), w);
  assert.equal(oneLog(w).missing, 'base');
});

// ─── Customer: current index ─────────────────────────────────────────────────────────────────

test('customer: missing current index (no index for the payment period) → stops, one log line', async () => {
  const receiptDate = '2011-04-10';
  const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex: 130 }, { receiptDate }));
  assertCustomerStopped(result(out), w);
  const log = oneLog(w);
  assert.equal(log.missing, 'current');
  assert.equal(log.requestedDate, receiptDate);
  assert.equal(log.indexType, 'CONSTRUCTION_INPUT');
  assert.equal(log.seriesId, 200010);
  assert.equal(log.indexPeriod, '02-2011');
});

test('customer: the index-date override is the date reported when its index is missing', async () => {
  const indexDate = '2011-04-10';
  const { w, out } = await runCustomer(withContract({ rate: 8, baseIndex: 130 }, { indexDate }));
  assertCustomerStopped(result(out), w);
  assert.equal(oneLog(w).requestedDate, indexDate);
});

// ─── Operations that do not require an index are not blocked ─────────────────────────────────

test('registration payment needs no index: no base, no CBS data, still applied', async () => {
  const sc = CUSTOMER_SCENARIOS.find((s) => s.category === 'רישום זכויות')!;
  const { w, out } = await runCustomer({ ...sc, contract: { rate: 0 } }, undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal(result(out).success, true);
  assert.equal(w.created.length, 1);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(failureLogs(w).length, 0);
});

test('non-index-linked (X) apartment payment needs neither index: no base configured, CBS down, still applied', async () => {
  const items = BASE.items.map((i) => ({ ...i, indexLinked: 'X' as const }));
  const { w, out } = await runCustomer(withContract({ rate: 8 }, { items }), undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal(result(out).success, true);
  assert.ok(w.created.length >= 1);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(failureLogs(w).length, 0);
  for (const c of w.created) {
    assert.equal('numeric_mm2b6jvk' in c.columnValues, false, 'current index column left empty');
    assert.equal('numeric_mm2b58jt' in c.columnValues, false, 'base index column left empty');
  }
});

test('supplier settlement without indexation is not blocked and makes no CBS request', async () => {
  const sc = SUPPLIER_APPLY_SCENARIOS.find((s) => s.name.startsWith('indexation switched off'))!;
  const { w, out } = await runSupplierApply(sc, undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal((out.result as { success: boolean }).success, true);
  assert.equal(w.created.length, 1);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal('numeric_mm2sarw5' in w.created[0].columnValues, false);
  assert.equal('numeric_mm2sdepm' in w.created[0].columnValues, false);
  assert.equal(failureLogs(w).length, 0);
});

test('supplier settlement without indexation does not even need a linked contract', async () => {
  const sc = { ...SUPPLIER_APPLY_SCENARIOS.find((s) => s.name.startsWith('indexation switched off'))!, contractLink: null };
  const { w, out } = await runSupplierApply(sc);
  assert.equal((out.result as { success: boolean }).success, true);
  assert.equal(w.cbs.requests.length, 0);
});

test('supplier calculation without indexation is not blocked and makes no CBS request', async () => {
  const sc = SUPPLIER_CALC_SCENARIOS.find((s) => s.name.includes('without indexation'))!;
  const { w, out } = await runSupplierCalc(sc, undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal((out.result as { success: boolean }).success, true);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(failureLogs(w).length, 0);
});

test('PDF: registration-only contract needs no index at all', async () => {
  const sc: PdfScenario = {
    name: 'registration only',
    contract: { rate: 0 },
    items: [{ id: '4', name: '4 Registration', principal: 10000, due: '2026-09-01', category: 'רישום זכויות', principalInclVat: 11800, statusLabel: null }],
    subs: {},
  };
  const { w, result: r } = await runPdf(sc, undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal(r.success, true);
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(failureLogs(w).length, 0);
});

test('PDF: a fully paid contract without any base index configured still renders (header base blank)', async () => {
  const sc: PdfScenario = { ...PDF_SCENARIOS[1], contract: { rate: 8 }, items: [PDF_SCENARIOS[1].items[0]], subs: { '1': PDF_SCENARIOS[1].subs['1'] } };
  const { w, result: r } = await runPdf(sc);
  assert.equal(r.success, true);
  assert.equal(r.data!.header.baseIndex, null);
  assert.equal(r.data!.rows[0].receipts[0].indexValue, 141.25); // stored value untouched
  assert.equal(w.cbs.requests.length, 0);
  assert.equal(failureLogs(w).length, 0);
});

// ─── PDF: required index missing ─────────────────────────────────────────────────────────────

test('PDF: a line that can accrue indexation but has no base index fails the statement', async () => {
  const sc: PdfScenario = { ...PDF_SCENARIOS[1], contract: { rate: 8 } };
  const { w, result: r } = await runPdf(sc);
  assert.equal(r.success, false);
  assert.match(String(r.error), /Required index unavailable/);
  const log = oneLog(w);
  assert.equal(log.operation, 'buildPaymentStatement');
  assert.equal(log.contractItemId, '77');
  assert.equal(log.missing, 'base');
});

test('PDF: invalid numeric base on a line that needs it fails the statement', async () => {
  const sc: PdfScenario = { ...PDF_SCENARIOS[1], contract: { rate: 8, baseIndex: '0' } };
  const { result: r } = await runPdf(sc);
  assert.equal(r.success, false);
});

test('PDF: an unresolvable contract base index date fails the statement (no numeric fallback)', async () => {
  const sc: PdfScenario = { ...PDF_SCENARIOS[1], contract: { rate: 8, baseIndex: 130.5, baseIndexDate: '2011-07-20' } };
  const { w, result: r } = await runPdf(sc);
  assert.equal(r.success, false);
  assert.equal(oneLog(w).missing, 'base');
});

test("PDF: missing today's index fails the statement when a line needs it", async () => {
  const { w, result: r } = await runPdf(PDF_SCENARIOS[1], undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal(r.success, false);
  assert.equal(oneLog(w).missing, 'current'); // base is numeric; today's index (whole CBS series) is unavailable
});

// ─── Supplier: required index unavailable ────────────────────────────────────────────────────

const applySc = SUPPLIER_APPLY_SCENARIOS[0]; // construction, paid 2026-04-10, base 2024-03-20
const early = '2011-03-10'; // before the 2011-base series starts

function assertSupplierStopped(w: World) {
  assert.equal(w.created.length, 0, 'no settlement subitem');
  assert.ok(w.supplierUpdates.length >= 1);
  assert.ok(w.supplierUpdates.every((u) => JSON.stringify(u.values).includes('כשל')), 'only the existing failure status is written');
}

test('supplier settlement: unresolvable base index date → failure status, no subitem, base logged', async () => {
  const { w, out } = await runSupplierApply({ ...applySc, baseDate: early });
  assert.equal((out.result as { success: boolean }).success, false);
  assertSupplierStopped(w);
  const log = oneLog(w);
  assert.equal(log.operation, 'applySupplierPayment');
  assert.equal(log.actualPaymentItemId, '700');
  assert.equal(log.contractItemId, 501);
  assert.equal(log.indexType, 'CONSTRUCTION_INPUT');
  assert.equal(log.seriesId, 200010);
  assert.equal(log.requestedDate, early);
  assert.equal(log.missing, 'base');
});

test('supplier settlement: unresolvable payment-date index → current logged', async () => {
  const { w, out } = await runSupplierApply({ ...applySc, paymentDate: early });
  assert.equal((out.result as { success: boolean }).success, false);
  assertSupplierStopped(w);
  const log = oneLog(w);
  assert.equal(log.missing, 'current');
  assert.equal(log.requestedDate, early);
});

test('supplier settlement: missing contract base date or index type with indexation on', async () => {
  for (const patch of [{ baseDate: null }, { type: null }]) {
    const { w, out } = await runSupplierApply({ ...applySc, ...patch });
    assert.equal((out.result as { success: boolean }).success, false);
    assertSupplierStopped(w);
    assert.equal(oneLog(w).missing, 'base');
  }
});

test('supplier settlement: no linked contract with indexation on', async () => {
  const { w, out } = await runSupplierApply({ ...applySc, contractLink: null });
  assert.equal((out.result as { success: boolean }).success, false);
  assertSupplierStopped(w);
  assert.equal(oneLog(w).missing, 'both');
});

test('supplier calculation: unresolvable base date → failure, no amount written, base logged', async () => {
  const sc = { ...SUPPLIER_CALC_SCENARIOS[0], baseDate: early };
  const { w, out } = await runSupplierCalc(sc);
  assert.equal((out.result as { success: boolean }).success, false);
  assert.ok(w.supplierUpdates.every((u) => !('numeric_mm2v52mz' in u.values)));
  assert.ok(w.supplierUpdates.every((u) => JSON.stringify(u.values).includes('כשל')));
  const log = oneLog(w);
  assert.equal(log.operation, 'calculateSupplierPayment');
  assert.equal(log.missing, 'base');
  assert.equal(log.requestedDate, early);
});

test('supplier calculation: no latest index at all → logged with the contract', async () => {
  const { w, out } = await runSupplierCalc(SUPPLIER_CALC_SCENARIOS[0], undefined, (world) => world.cbs.faults.set(200010, 'emptyMonth'));
  assert.equal((out.result as { success: boolean }).success, false);
  const log = oneLog(w);
  assert.ok(['current', 'both'].includes(String(log.missing)), String(log.missing));
  assert.equal(log.contractItemId, 501);
});

test('supplier calculation: missing contract index type / base date', async () => {
  for (const patch of [{ baseDate: null }, { type: 'מדד לא מוכר' }]) {
    const { w, out } = await runSupplierCalc({ ...SUPPLIER_CALC_SCENARIOS[0], ...patch });
    assert.equal((out.result as { success: boolean }).success, false);
    assert.equal(oneLog(w).missing, 'base');
  }
});

// ─── Invalid published values and series-level failures ──────────────────────────────────────

test('customer: an invalid (zero / negative) published value is rejected, not used', async () => {
  const unpublished = CUSTOMER_SCENARIOS.find((s) => s.name.startsWith('unpublished'))!; // resolves to the newest month
  for (const bad of [0, -1]) {
    const { w, out } = await runCustomer(unpublished, undefined, (world) => {
      const rec = world.cbs.series.get(200010)!.records[0];
      rec.prevBase!.find((b) => b.baseDesc === '2011 יולי')!.value = bad;
    });
    assertCustomerStopped(result(out), w);
    const log = oneLog(w);
    assert.match(String(log.reason), /invalid value/);
    assert.equal(log.missing, 'current');
    assert.equal(log.indexPeriod, '11-2026');
  }
});

test('supplier: an invalid published CPI value stops the settlement', async () => {
  const sc = SUPPLIER_APPLY_SCENARIOS[2]; // CPI
  const { w, out } = await runSupplierApply(sc, undefined, (world) => {
    for (const r of world.cbs.series.get(120010)!.records) r.currBase.value = 0;
  });
  assert.equal((out.result as { success: boolean }).success, false);
  assert.equal(w.created.length, 0);
  const log = oneLog(w);
  assert.equal(log.indexType, 'CPI');
  assert.equal(log.seriesId, 120010);
});

test('a series-level CBS failure is reported as both indices missing, with the series id', async () => {
  const { w, out } = await runSupplierApply(applySc, undefined, (world) => world.cbs.faults.set(200010, 'http500'));
  assert.equal((out.result as { success: boolean }).success, false);
  const log = oneLog(w);
  assert.equal(log.missing, 'both');
  assert.equal(log.seriesId, 200010);
  assert.equal(log.indexType, 'CONSTRUCTION_INPUT');
  assert.match(String(log.reason), /CBS|series/);
});

test('log line shape: single line, fixed keys, prefixed with INDEX_RESOLUTION_FAILED', async () => {
  const { w } = await runCustomer(withContract({ rate: 8 }));
  const raw = w.logs.filter((l) => l.includes('INDEX_RESOLUTION_FAILED'));
  assert.equal(raw.length, 1);
  assert.match(raw[0], /^\[warn\] INDEX_RESOLUTION_FAILED \{.*\}$/);
  assert.ok(!raw[0].includes('\n'));
  assert.deepStrictEqual(failureLogs(w)[0], {
    operation: 'applyPayment',
    contractItemId: 77,
    actualPaymentItemId: '900',
    indexType: 'CONSTRUCTION_INPUT',
    seriesId: 200010,
    requestedDate: null,
    indexPeriod: null,
    missing: 'base',
    reason: 'The contract has neither a base index date nor a numeric base index',
  });
});

test('successful operations never emit INDEX_RESOLUTION_FAILED', async () => {
  const { w, out } = await runCustomer(BASE);
  assert.equal(result(out).success, true);
  assert.equal(failureLogs(w).length, 0);
});

/**
 * Offline regression tests for CBS-backed index retrieval (the only runtime index source).
 * monday and the public CBS price API are in-memory fakes behind globalThis.fetch — no network,
 * no .env, no credentials. Run: npm test
 *
 * Golden data (tests/fixtures/golden-board.json) was captured from the original monday-Indices-board
 * implementation BEFORE the migration. Everything that does not depend on the charge calculation (index values and
 * periods, late days, VAT, statuses, parents, ids, names, registration lines, supplier flows) must still equal it
 * exactly. The charge columns (interest, indexation, principal paid, remaining principal) are intentionally NOT taken
 * from it any more: since the unified extraction (charges on the nominal principal settled) they are verified against
 * an independent exact-rational oracle (tests/helpers/oracle.ts), scenario by scenario.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CUSTOMER_SCENARIOS,
  PDF_SCENARIOS,
  SUPPLIER_APPLY_SCENARIOS,
  SUPPLIER_CALC_SCENARIOS,
  T_CONSTRUCTION,
  T_CPI,
  runCustomer,
  runPdf,
  runSupplierApply,
  runSupplierCalc,
  type CustomerScenario,
  type SupplierScenario,
} from './helpers/scenarios';
import { COLS, World, fullCbs, install, loadFixture, restore, type CbsFault } from './helpers/world';
import { Fr, centsOf, devCents, oracleLateDays, spec } from './helpers/oracle';
import { roundingToleranceCents } from '../src/services/paymentAllocation';
import { CBS_INDEX_CODES, CbsSeriesError, fetchIndexSeries } from '../src/services/cbsApi';
import { IndexUnavailableError, createIndexResolver, getIndexPeriodForPaymentDate } from '../src/services/indexResolver';

const golden = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'golden-board.json'), 'utf8')) as Record<string, any>;
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

const CONSTRUCTION = CBS_INDEX_CODES.CONSTRUCTION_INPUT;
const CPI = CBS_INDEX_CODES.CONSUMER_PRICE;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The golden data predates the index-period column (text_mma1dp0r). Financial parity is checked without it;
 * the stored period itself is asserted in tests/persistedBase.test.ts.
 */
function stripPeriod<T extends { created?: Array<{ columnValues: Record<string, unknown> }> }>(out: T): T {
  for (const c of out.created ?? []) delete c.columnValues['text_mma1dp0r'];
  return out;
}

/** Golden output, minus index columns that are intentionally no longer written for non-indexed settlements. */
function goldenWithout(key: string, columns: string[]): unknown {
  const g = plain(golden[key]);
  for (const c of g.created) for (const col of columns) delete c.columnValues[col];
  return g;
}

// ─── 1. Financial parity with the golden data captured before the migration ──────────────────

const { sub } = COLS;

/** The six columns whose VALUES follow the charge calculation (everything else is compared with the golden data). */
const CHARGE_COLS = [
  sub.remainingInterestBeforePayment,
  sub.remainingIndexationBeforePayment,
  sub.interest,
  sub.indexLinkage,
  sub.principalPayment,
  sub.remainingPrincipal,
];

function withoutChargeCols<T extends { created: Array<{ columnValues: Record<string, unknown> }> }>(out: T): T {
  for (const c of out.created) for (const col of CHARGE_COLS) delete c.columnValues[col];
  return out;
}

/**
 * Verifies the charge columns of every created subitem against the exact oracle. The inputs of each line come from the
 * scenario and from the golden data (late days, index values, principal before) — never from the code under test.
 */
function assertChargesMatchOracle(sc: CustomerScenario, g: any, actual: any): void {
  if (sc.category === 'רישום זכויות') {
    for (const [k, c] of actual.created.entries()) for (const col of CHARGE_COLS) assert.equal(c.columnValues[col], g.created[k].columnValues[col], `registration ${col}`);
    return;
  }
  let left = Math.round((sc.amountBeforeVat ?? Number(sc.amount)) * 100);
  actual.created.forEach((c: any, k: number) => {
    const cv = c.columnValues as Record<string, string>;
    const gv = g.created[k].columnValues as Record<string, string>;
    const item = sc.items.find((i) => i.id === c.parentId)!;
    const priorSubs = sc.prior?.[item.id] ?? [];
    const last = priorSubs.at(-1)?.cols;
    const P = centsOf(gv[sub.remainingPrincipalBeforePayment]);
    const I0 = centsOf(last?.[sub.remainingInterest] ?? 0);
    const X0 = centsOf(last?.[sub.remainingIndexLinkage] ?? 0);

    const lateDays = interestLateDays(item, sc);
    assert.equal(Number(gv[sub.interestLateDays]), lateDays, 'late days (cliff) agree with the independent rule');
    const rho = item.interestCharge === 'X' ? Fr.of(0) : Fr.of(sc.contract.rate).div(Fr.of(100)).div(Fr.of(365)).mul(Fr.of(lateDays));
    const mu =
      item.indexLinked === 'X'
        ? Fr.of(0)
        : Fr.of(gv[sub.currentIndexValue]).sub(Fr.of(gv[sub.indexationBaseIndex])).div(Fr.of(gv[sub.indexationBaseIndex])).max(Fr.of(0));
    const tol = roundingToleranceCents(priorSubs.length);
    const o = spec({ moneyCents: left, principalCents: P, priorInterestCents: I0, priorIndexationCents: X0, rho, mu, toleranceCents: tol });

    const interestPaid = centsOf(cv[sub.interest]);
    const indexationPaid = centsOf(cv[sub.indexLinkage]);
    const principalPaid = centsOf(cv[sub.principalPayment]);
    const used = interestPaid + indexationPaid + principalPaid;
    const slack = o.settlesAll ? tol : 0;

    assert.ok(used <= left, 'never more than received');
    if (!o.settlesAll) assert.equal(used, left, 'a partial settlement allocates every cent');
    assert.equal(principalPaid === P, o.settlesAll, 'settled exactly when the oracle says so');
    assert.ok(principalPaid <= P);
    assert.ok(devCents(interestPaid, o.interest) <= 0.5 + 1e-6 + slack, `interest paid (${sc.name} #${k})`);
    assert.ok(devCents(indexationPaid, o.indexation) <= 0.5 + 1e-6 + slack, `indexation paid (${sc.name} #${k})`);
    assert.ok(devCents(principalPaid, o.principal) <= 1 + 1e-6 + slack, `principal paid (${sc.name} #${k})`);
    assert.ok(devCents(centsOf(cv[sub.remainingInterestBeforePayment]), Fr.cents(I0).add(o.newInterest)) <= 0.5 + 1e-6 + slack, 'interest before payment');
    assert.ok(devCents(centsOf(cv[sub.remainingIndexationBeforePayment]), Fr.cents(X0).add(o.newIndexation)) <= 0.5 + 1e-6 + slack, 'indexation before payment');
    assert.equal(centsOf(cv[sub.remainingPrincipal]), P - principalPaid, 'remaining principal = principal before − principal paid');
    left -= used;
  });
}

/**
 * Hand-derived exact results (receipt 60,000 / 30,000; contract rate 8%; golden index values and late days):
 *  - before-15th: ρ = 0.08/365 × 133, μ = (cur − 130)/130 = 0.0807692… → new interest 1,575.826…, indexation 4,366.219…,
 *    principal 54,057.954…  → rounded 1,575.83 / 4,366.22 / 54,057.95, remaining 100,000 − 54,057.95 = 45,942.05
 *  - prior subitem (principal 40,000, interest 500, indexation 300 outstanding): the 800 goes first, the other 29,200
 *    settle principal 25,306.343… with new interest 1,281.263…, indexation 2,612.393… → paid 1,781.26 / 2,912.39 and
 *    principal 25,306.35 (the remainder of the money; 0.007 above the exact value), remaining 14,693.65
 */
const PINNED_CHARGES: Record<string, string[]> = {
  'before-15th (day 14 -> month-2)': ['1575.83', '4366.22', '54057.95', '45942.05'],
  'second payment on top of a prior subitem': ['1781.26', '2912.39', '25306.35', '14693.65'],
};

function interestLateDays(item: { due: string }, sc: CustomerScenario): number {
  return oracleLateDays(item.due, sc.receiptDate);
}

for (const sc of CUSTOMER_SCENARIOS) {
  test(`customer settlement: ${sc.name}`, async () => {
    const { out } = await runCustomer(sc);
    const key = `customer: ${sc.goldenKey ?? sc.name}`;
    const g = plain(golden[key]);
    const expected = sc.goldenKey ? goldenWithout(key, ['numeric_mm2b6jvk', 'numeric_mm2b58jt']) : g;
    const actual = stripPeriod(plain(out));
    // 1. everything that does not depend on the charge calculation equals the golden data
    assert.deepStrictEqual(withoutChargeCols(plain(actual) as any), withoutChargeCols(plain(expected) as any));
    // 2. the charge columns equal the independent oracle
    assertChargesMatchOracle(sc, g, stripPeriod(plain(out)));
    // 3. exact pins for two scenarios, derived by hand with exact fractions (see the comments), as a precision anchor
    const pin = PINNED_CHARGES[sc.name];
    if (pin) {
      const cv = out.created[0].columnValues as Record<string, string>;
      assert.deepEqual(
        [cv[sub.interest], cv[sub.indexLinkage], cv[sub.principalPayment], cv[sub.remainingPrincipal]],
        pin
      );
    }
  });
}
for (const sc of SUPPLIER_APPLY_SCENARIOS) {
  test(`golden supplier settlement: ${sc.name}`, async () => {
    const { out } = await runSupplierApply(sc);
    const key = `supplier-apply: ${sc.goldenKey ?? sc.name}`;
    const expected = sc.goldenKey ? goldenWithout(key, ['numeric_mm2sarw5', 'numeric_mm2sdepm']) : golden[key];
    assert.deepStrictEqual(plain(out), expected);
  });
}
for (const sc of SUPPLIER_CALC_SCENARIOS) {
  test(`golden supplier calculation: ${sc.name}`, async () => {
    const { out } = await runSupplierCalc(sc);
    assert.deepStrictEqual(plain(out), golden[`supplier-calc: ${sc.name}`]);
  });
}
/** Fields of the next-payment-due row that follow the payoff calculation (checked against the oracle below). */
function withoutPayoffFields(r: any): any {
  const x = plain(r);
  delete x.data.summary.currentRemainingBalance;
  for (const row of x.data.rows) {
    if (row.visualStatus !== 'due') continue;
    delete row.currentBalance;
    for (const rc of row.receipts) {
      if (!rc.isRemainder) continue;
      for (const f of ['receiptAmount', 'indexationPaid', 'indexChangePercent', 'indexationAmount', 'interestPaid']) delete rc[f];
    }
  }
  return x;
}

for (const sc of PDF_SCENARIOS) {
  test(`PDF statement: ${sc.name}`, async () => {
    const { result } = await runPdf(sc);
    const g = golden[`pdf: ${sc.name}`];
    // Receipt dates: the golden file was captured on a UTC+2 machine and holds the day-early values the old parser
    // produced there (e.g. 2025-06-09 for the subitem "Jun 10, 2025"). The correct value is the calendar day written
    // in the subitem name, in every server timezone — assert that, then compare the rest.
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const isoOfName = (n: string) => { const [mon, d, y] = n.replace(',', '').split(' '); return `${y}-${String(MONTHS.indexOf(mon) + 1).padStart(2, '0')}-${d.padStart(2, '0')}`; };
    (result.data as any).rows.forEach((row: any) => {
      const item = sc.items.find((i) => i.name === row.milestoneDescription)!;
      const paid = row.receipts.filter((r: any) => !r.isRemainder && r.receiptDate !== null);
      paid.forEach((r: any, k: number) => assert.equal(r.receiptDate, isoOfName(sc.subs[item.id][k].name), `receipt date of ${item.name}`));
    });
    const noReceiptDates = (x: any) => { for (const row of x.data.rows) for (const r of row.receipts) if (!r.isRemainder) delete r.receiptDate; return x; };

    // historical rows, header, stored receipt values, future rows: unchanged
    assert.deepStrictEqual(noReceiptDates(withoutPayoffFields(result)), noReceiptDates(withoutPayoffFields(g)));

    // next-due row: payoff of the remaining nominal principal today, from the exact oracle
    const dueIdx = g.data.rows.findIndex((r: any) => r.visualStatus === 'due');
    const dueGolden = g.data.rows[dueIdx];
    const dueNew = (result.data as any).rows[dueIdx];
    const item = sc.items.find((i) => i.name === dueGolden.milestoneDescription)!;
    const last = sc.subs[item.id].at(-1)!.cols;
    const P = centsOf(last[sub.remainingPrincipal]);
    const today = g.data.header.generationDate as string;
    const rho = Fr.of(sc.contract.rate).div(Fr.of(100)).div(Fr.of(365)).mul(Fr.of(oracleLateDays(item.due, today)));
    const remainder = dueGolden.receipts.find((r: any) => r.isRemainder);
    const cur = Fr.of(String(remainder.indexValue));
    const base = Fr.of(String(g.data.header.baseIndex));
    const mu = cur.sub(base).div(base).max(Fr.of(0));
    const o = spec({ moneyCents: 100_000_000_000, principalCents: P, rho, mu });
    const vat = Fr.of(String(last[sub.vatPercent])).div(Fr.of(100)).add(Fr.of(1));
    const gross = (x: Fr) => x.mul(vat);
    const newRem = dueNew.receipts.find((r: any) => r.isRemainder);

    assert.ok(devCents(centsOf(newRem.interestPaid), gross(o.newInterest)) <= 1.5, 'interest due');
    assert.ok(devCents(centsOf(newRem.indexationPaid), gross(o.newIndexation)) <= 1.5, 'indexation due');
    assert.ok(devCents(centsOf(dueNew.currentBalance), gross(Fr.cents(P).add(o.newInterest).add(o.newIndexation))) <= 2.5, 'payoff');
    assert.equal(newRem.indexChangePercent, Math.round(mu.num() * 10000) / 100, 'index change is measured from the contract base index');
    assert.equal(dueNew.currentBalance, newRem.receiptAmount);
    // the statement total moved by exactly the change of the due row
    const delta = centsOf(dueNew.currentBalance) - centsOf(dueGolden.currentBalance);
    assert.equal(centsOf((result.data as any).summary.currentRemainingBalance) - centsOf(g.data.summary.currentRemainingBalance), delta);
  });
}

// ─── 2. Date → index period rule and construction values ────────────────────────────────────

test('date → index period rule: 14th/15th boundary and year rollover', () => {
  const table: Array<[string, string]> = [
    ['2026-03-14', '01-2026'],
    ['2026-03-15', '02-2026'],
    ['2026-03-16', '02-2026'],
    ['2026-01-14', '11-2025'],
    ['2026-01-15', '12-2025'],
    ['2026-02-01', '12-2025'],
    ['2026-02-15', '01-2026'],
    ['2025-12-31', '11-2025'],
    ['2026-12-20', '11-2026'],
  ];
  for (const [date, want] of table) assert.equal(getIndexPeriodForPaymentDate(date), want, date);
});

test('construction: resolver values equal the recorded CBS data (2011 base, 2-decimals) for every day 2011-10..2026-12', async () => {
  const fixture = loadFixture('cbs-200010-construction');
  const byPeriod = new Map(fixture.records.map((r) => [`${String(r.month).padStart(2, '0')}-${r.year}`, r]));
  const newest = fixture.records[0];
  const w = new World();
  w.cbs = fullCbs();
  install(w);
  try {
    const resolver = createIndexResolver();
    let checked = 0;
    for (let t = Date.UTC(2011, 9, 1); t <= Date.UTC(2026, 11, 31); t += 86_400_000) {
      const date = new Date(t).toISOString().slice(0, 10);
      // independent oracle for the period rule (previous month from the 15th, two months earlier before it)
      const [y, m, d] = date.split('-').map(Number);
      const back = d < 15 ? 2 : 1;
      const idx = y * 12 + (m - 1) - back;
      const period = `${String((idx % 12) + 1).padStart(2, '0')}-${Math.floor(idx / 12)}`;
      const rec = byPeriod.get(period) ?? newest; // unpublished → newest published
      const base = rec.prevBase?.find((b) => b.baseDesc === '2011 יולי') ?? (rec.currBase.baseDesc === '2011 יולי' ? rec.currBase : undefined);
      const got = await resolver.getConstructionIndexForDate(date);
      assert.deepStrictEqual(got, { value: round2(base!.value), period: `${String(rec.month).padStart(2, '0')}-${rec.year}` }, date);
      checked++;
    }
    assert.ok(checked > 5000);
    assert.equal(w.cbs.requests.length, 1, 'one CBS request serves the whole grid');
  } finally {
    restore();
  }
});

// ─── 3. Official CBS calculator cross-check (period selection + chaining) ───────────────────
// Reference values were read from the public CBS indexation calculator
// (GET /index/data/calculator/{code}?value=1000&date=…&toDate=…) on 2026-12-13.
// The calculator treats the 15th itself as "before publication"; our (approved, unchanged) rule treats it
// as "on/after", so no case below uses a day-15 date.

const CALCULATOR: Array<{ label: string; type: string; base: string; pay: string; toValue: number; baseIdx: number }> = [
  { label: 'CPI single rebase (2022→2024 base)', type: T_CPI, base: '2024-06-20', pay: '2026-10-05', toValue: 1060.96, baseIdx: 107.1 },
  { label: 'CPI two rebases', type: T_CPI, base: '2022-10-20', pay: '2026-08-20', toValue: 1117.17, baseIdx: 107.0 },
  { label: 'CPI four rebases', type: T_CPI, base: '2018-03-20', pay: '2026-08-20', toValue: 1210.95, baseIdx: 100.0 },
  { label: 'CPI two rebases (Feb base date)', type: T_CPI, base: '2023-02-10', pay: '2026-10-05', toValue: 1114.2, baseIdx: 108.0 },
  { label: 'CPI same base era', type: T_CPI, base: '2025-06-20', pay: '2026-05-16', toValue: 1022.37, baseIdx: 102.8 },
  { label: 'construction (2025 rebase of the series)', type: T_CONSTRUCTION, base: '2024-03-20', pay: '2026-10-05', toValue: 1109.39, baseIdx: 129.9 },
  { label: 'construction same era', type: T_CONSTRUCTION, base: '2024-03-20', pay: '2026-04-10', toValue: 1083.76, baseIdx: 129.9 },
  { label: 'construction base date before 2020', type: T_CONSTRUCTION, base: '2014-06-20', pay: '2026-04-10', toValue: 1328.12, baseIdx: 106.0 },
  { label: 'construction base date in 2012', type: T_CONSTRUCTION, base: '2012-02-20', pay: '2026-10-05', toValue: 1425.41, baseIdx: 101.1 },
];

for (const c of CALCULATOR) {
  test(`CBS calculator cross-check: ${c.label}`, async () => {
    const sc: SupplierScenario = {
      name: c.label,
      actual: 50000,
      contractualPayment: 200000,
      remainingToPay: null,
      paymentDate: c.pay,
      indexedFlag: 'V',
      type: c.type,
      baseDate: c.base,
    };
    const { w, out } = await runSupplierApply(sc);
    assert.equal((out.result as { success: boolean }).success, true);
    const cv = w.created[0].columnValues;
    const base = Number(cv.numeric_mm2sdepm);
    const current = Number(cv.numeric_mm2sarw5);
    assert.equal(base, c.baseIdx, "base index equals the calculator's index for the selected period");
    // our index values are rounded to 2 decimals (existing rule) and the calculator rounds its own chaining
    // coefficient → allow 0.01% (0.1 per 1000) of rounding noise, nothing more
    assert.ok(Math.abs((1000 * current) / base - c.toValue) <= 0.1, `${(1000 * current) / base} vs ${c.toValue}`);
    assert.equal(w.cbs.requests.length, 1);
  });
}

test('CPI across a rebase: legacy mixed-base ratio is wrong, same-base ratio is right', async () => {
  const sc: SupplierScenario = { name: 'x', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2026-10-05', indexedFlag: 'V', type: T_CPI, baseDate: '2024-06-20' };
  const { w } = await runSupplierApply(sc);
  const cv = w.created[0].columnValues;
  // 2026-08 is published on base 2024 (105.8) but expressed on the base-date month's base (2022): 105.8 × 1.074
  assert.equal(cv.numeric_mm2sarw5, '113.63');
  assert.equal(cv.numeric_mm2sdepm, '107.1');
  assert.equal(cv.numeric_mm2ks9zk, String(round2(50000 * (113.63 / 107.1 - 1)))); // supplier indexed-payment column
  assert.ok(105.8 / 107.1 < 1, 'a mixed-base comparison would have produced no indexation at all');
});

test('CPI: a payment index older than the base era cannot be compared and is refused', async () => {
  const sc: SupplierScenario = { name: 'x', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2023-05-10', indexedFlag: 'V', type: T_CPI, baseDate: '2026-06-20' };
  const { w, out } = await runSupplierApply(sc);
  assert.equal((out.result as { success: boolean }).success, false);
  assert.match(String((out.result as { error: string }).error), /one base/);
  assert.equal(w.created.length, 0);
});

test('CPI: payment older than the base date within one era is still comparable', async () => {
  const sc: SupplierScenario = { name: 'x', actual: 50000, contractualPayment: 200000, remainingToPay: null, paymentDate: '2025-03-10', indexedFlag: 'V', type: T_CPI, baseDate: '2025-08-20' };
  const { w, out } = await runSupplierApply(sc);
  assert.equal((out.result as { success: boolean }).success, true);
  assert.equal(w.created.length, 1);
});

test('supplier calculation uses the latest published index, settlement uses the payment date', async () => {
  const calc = await runSupplierCalc(SUPPLIER_CALC_SCENARIOS[0]);
  const settle = await runSupplierApply({ ...SUPPLIER_APPLY_SCENARIOS[3] }); // paid 2026-10-05 → period 08-2026
  assert.equal(settle.w.created[0].columnValues.numeric_mm2sarw5, '144.11'); // 08-2026, not the latest (10-2026 = 144.8)
  assert.ok((calc.out.result as { indexedPayment: number }).indexedPayment > 0);
  assert.match(JSON.stringify(plain(calc.w.supplierUpdates)), /numeric_mm2v52mz/);
});

test('supplier index type selects the series: construction and CPI each request only their own', async () => {
  const cons = await runSupplierApply(SUPPLIER_APPLY_SCENARIOS[0]);
  assert.equal(cons.w.cbs.requestsFor(CONSTRUCTION), 1);
  assert.equal(cons.w.cbs.requestsFor(CPI), 0);
  const cpi = await runSupplierApply(SUPPLIER_APPLY_SCENARIOS[2]);
  assert.equal(cpi.w.cbs.requestsFor(CPI), 1);
  assert.equal(cpi.w.cbs.requestsFor(CONSTRUCTION), 0);
});

// ─── 4. Historical support, base selection ──────────────────────────────────────────────────

const base0 = (sc: Partial<CustomerScenario>): CustomerScenario => ({
  ...CUSTOMER_SCENARIOS[0],
  name: 'custom',
  ...sc,
});

test('customer: base index date before 2020 resolves on base 2011 יולי', async () => {
  const sc = base0({ contract: { rate: 8, baseIndex: 130, baseIndexDate: '2014-06-20' }, receiptDate: '2026-04-10' });
  const { out } = await runCustomer(sc);
  const cv = out.created[0].columnValues;
  assert.equal(cv.numeric_mm2b58jt, '106'); // 05-2014
  assert.equal(cv.numeric_mm2b6jvk, '140.78'); // 02-2026
});

test('customer: base index date before the 2011 base exists is refused, not synthesised', async () => {
  for (const baseIndexDate of ['2011-07-20', '2011-05-10']) {
    const sc = base0({ contract: { rate: 8, baseIndex: 130, baseIndexDate } });
    const { w, out } = await runCustomer(sc);
    const r = out.result as { success: boolean; error: string };
    assert.equal(r.success, false, baseIndexDate);
    assert.match(r.error, /Required index unavailable/);
    assert.equal(w.writeCount, 0);
  }
});

test('customer: explicit numeric base index needs no CBS lookup for the base', async () => {
  const { w, out } = await runCustomer(CUSTOMER_SCENARIOS[0]);
  assert.equal(out.created[0].columnValues.numeric_mm2b58jt, '130');
  assert.equal(w.cbs.requests.length, 1, 'only the payment-date index is fetched');
});

test('customer: a base index DATE that cannot be resolved never falls back to the numeric base', async () => {
  const sc = base0({ contract: { rate: 8, baseIndex: 130, baseIndexDate: '2024-06-20' } });
  const { w, out } = await runCustomer(sc, undefined, (world) => world.cbs.faults.set(CONSTRUCTION, 'http500'));
  assert.equal((out.result as { success: boolean }).success, false);
  assert.equal(w.writeCount, 0);
});

test('customer: index date override is honoured', async () => {
  const sc = CUSTOMER_SCENARIOS.find((s) => s.name.startsWith('index date override'))!;
  const { out } = await runCustomer(sc);
  assert.equal(out.created[0].columnValues.numeric_mm2b6jvk, '140.36'); // 12-2025, not the receipt-date period
});

// ─── 5. CBS failures: never mistaken for an unpublished month, zero financial writes ───────

const FAULTS: CbsFault[] = ['http500', 'network', 'badJson', 'emptyMonth', 'zeroTotal', 'wrongCode', 'truncated', 'gap', 'missingBaseNewest', 'noPaging', 'duplicate'];
const UNPUBLISHED = CUSTOMER_SCENARIOS.find((s) => s.name.startsWith('unpublished'))!; // would legitimately fall back

for (const fault of FAULTS) {
  test(`customer settlement stops with no writes when CBS is ${fault}`, async () => {
    const { w, out } = await runCustomer(UNPUBLISHED, undefined, (world) => world.cbs.faults.set(CONSTRUCTION, fault));
    const r = out.result as { success: boolean; subitemsCreated: number; error: string };
    assert.equal(r.success, false);
    assert.equal(r.subitemsCreated, 0);
    assert.match(r.error, /Required index unavailable/);
    assert.equal(w.writeCount, 0, 'no subitem and no status write');
  });

  test(`supplier settlement (indexation on) stops before the subitem when CBS is ${fault}`, async () => {
    const sc = SUPPLIER_APPLY_SCENARIOS.find((s) => s.name.includes('unpublished'))!;
    const { w, out } = await runSupplierApply(sc, undefined, (world) => world.cbs.faults.set(CONSTRUCTION, fault));
    assert.equal((out.result as { success: boolean }).success, false);
    assert.equal(w.created.length, 0);
    // only the existing failure status ('כשל') is written
    assert.ok(w.supplierUpdates.length >= 1 && w.supplierUpdates.every((u) => JSON.stringify(u.values).includes('כשל')));
  });

  test(`supplier calculation fails (no amount written) when CBS is ${fault}`, async () => {
    const { w, out } = await runSupplierCalc(SUPPLIER_CALC_SCENARIOS[0], undefined, (world) => world.cbs.faults.set(CONSTRUCTION, fault));
    assert.equal((out.result as { success: boolean }).success, false);
    assert.ok(w.supplierUpdates.every((u) => !('numeric_mm2v52mz' in u.values)));
  });
}

test('CBS page 2 failing is a failure, not a shorter series', async () => {
  const cbs = fullCbs();
  cbs.pageCap = 100;
  cbs.faults.set(CONSTRUCTION, 'page2Fails');
  const { w, out } = await runCustomer(UNPUBLISHED, cbs);
  assert.equal((out.result as { success: boolean }).success, false);
  assert.equal(w.writeCount, 0);
});

test('a transient CBS 5xx is retried once; the result then equals the output of an undisturbed run', async () => {
  const cbs = fullCbs();
  let first = true;
  const real = cbs.handle.bind(cbs);
  cbs.handle = (url: string) => {
    if (first) {
      first = false;
      cbs.requests.push(url);
      return new Response('boom', { status: 503 });
    }
    return real(url);
  };
  const { out } = await runCustomer(CUSTOMER_SCENARIOS[0], cbs);
  const clean = await runCustomer(CUSTOMER_SCENARIOS[0]);
  assert.deepStrictEqual(plain(out), plain(clean.out));
  assert.equal(cbs.requests.length, 2);
});

test('pagination: a server page-size cap is followed to the end and gives the same result', async () => {
  const cbs = fullCbs();
  cbs.pageCap = 100;
  const { w, out } = await runCustomer(CUSTOMER_SCENARIOS[0], cbs);
  const clean = await runCustomer(CUSTOMER_SCENARIOS[0]);
  assert.deepStrictEqual(plain(out), plain(clean.out));
  assert.equal(w.cbs.requestsFor(CONSTRUCTION), 2);
});

test('fetchIndexSeries validates series id, paging, count and continuity', async () => {
  const expectFault = async (fault: CbsFault, re: RegExp) => {
    const w = new World();
    w.cbs = fullCbs();
    w.cbs.faults.set(CONSTRUCTION, fault);
    install(w);
    try {
      await assert.rejects(() => fetchIndexSeries(CONSTRUCTION), (e: unknown) => e instanceof CbsSeriesError && re.test(e.message));
    } finally {
      restore();
    }
  };
  await expectFault('wrongCode', /instead of/);
  await expectFault('truncated', /incomplete/);
  await expectFault('gap', /consecutive/);
  await expectFault('duplicate', /consecutive|incomplete/);
  await expectFault('noPaging', /paging/);
  await expectFault('emptyMonth', /no data/);
  await expectFault('badJson', /non-JSON/);
  await expectFault('http500', /request failed/);

  const w = new World();
  w.cbs = fullCbs();
  install(w);
  try {
    const s = await fetchIndexSeries(CPI);
    assert.equal(s.records[0].period, '10-2026');
    assert.equal(s.records.length, 130);
  } finally {
    restore();
  }
});

test('unpublished months fall back to the newest published; periods inside the series must exist', async () => {
  const w = new World();
  w.cbs = fullCbs();
  install(w);
  try {
    const r = createIndexResolver();
    assert.deepStrictEqual(await r.getConstructionIndexForDate('2026-12-20'), { value: 144.8, period: '10-2026' }); // 11-2026 unpublished
    assert.deepStrictEqual(await r.getConstructionIndexForDate('2027-06-01'), { value: 144.8, period: '10-2026' });
    assert.equal((await r.getConstructionIndexForDate('2026-12-14')).period, '10-2026');
    await assert.rejects(() => r.getConstructionIndexForDate('2011-06-20'), IndexUnavailableError); // 05-2011 has no 2011 base
    await assert.rejects(() => r.getConstructionIndexForDate('2011-04-01'), /starts at/);
  } finally {
    restore();
  }
});

// ─── 6. Request counts (indexed settlements and statements) ─────────────────────────────────

test('customer settlement: one CBS request for current + base lookups across all items', async () => {
  const sc = base0({ contract: { rate: 8, baseIndexDate: '2024-06-20' }, amount: 236000, amountBeforeVat: 200000, vat: 18 });
  const { w } = await runCustomer(sc);
  assert.equal(w.created.length, 2);
  assert.equal(w.cbs.requests.length, 1);
});

test('PDF: one CBS request for the whole statement, however many receipts', async () => {
  const one = await runPdf(PDF_SCENARIOS[0]);
  assert.equal(one.w.cbs.requests.length, 1);
  const many = {
    ...PDF_SCENARIOS[0],
    subs: {
      ...PDF_SCENARIOS[0].subs,
      '1': Array.from({ length: 8 }, (_, i) => ({
        ...PDF_SCENARIOS[0].subs['1'][0],
        name: `Jan ${10 + i}, 2025`,
        created_at: `2025-01-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`,
      })),
    },
  };
  const m = await runPdf(many);
  assert.equal(m.w.cbs.requests.length, 1);
});

test('PDF: stored settlement values are shown as recorded (no recalculation of paid lines)', async () => {
  const { result } = await runPdf(PDF_SCENARIOS[0]);
  const row1 = result.data!.rows[0];
  assert.equal(row1.receipts[0].indexValue, 141.25); // stored on the subitem, not re-fetched
  assert.equal(row1.currentBalance, 0);
});

test('PDF fails when a required index (contract base date / next-payment row) cannot be retrieved', async () => {
  for (const sc of PDF_SCENARIOS) {
    const { result } = await runPdf(sc, undefined, (w) => w.cbs.faults.set(CONSTRUCTION, 'http500'));
    assert.equal(result.success, false, sc.name);
    assert.match(String(result.error), /Required index unavailable/);
  }
});

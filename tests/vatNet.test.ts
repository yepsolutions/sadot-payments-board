/**
 * Offline tests: VAT net calculation for the customer payment boards.
 *  - shared VAT utility (both directions, missing / invalid / explicit zero, per-board direction configuration)
 *  - actual payment settlement: net always derived from the typed amount and the VAT rate
 *  - contractual settlement and PDF: one shared derivation (`resolveContractualAmounts`), historical fallback
 *  - switching a board's direction / input column switches every consumer consistently
 * monday + CBS are in-memory fakes; no network, no credentials. Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CUSTOMER_SCENARIOS,
  PDF_SCENARIOS,
  buildCustomerWorld,
  buildPdfWorld,
  runCustomer,
  runPdf,
  withWorld,
  type CustomerScenario,
  type PdfScenario,
} from './helpers/scenarios';
import { COLS, type WorldItem } from './helpers/world';
import { applyPayment } from '../src/services/paymentAllocation';
import { ACTUAL_PAYMENTS, CONTRACTUAL_PAYMENTS, VAT_BOARDS, type VatBoardConfig } from '../src/config/config';
import { buildPaymentStatement } from '../src/services/paymentStatement';
import { deriveVatAmounts, grossToNet, netToGross, parseNumberCell, parseVatRateCell } from '../src/services/vat';

const { sub } = COLS;

const CI = CONTRACTUAL_PAYMENTS.items;
const NET_A = 'numeric_mm2bfks3'; // deleted-to-be column: the backend must never request it
const NET_C = CI.legacyPrincipalBeforeVat; // numeric_mm2bhrm1 (historical fallback only)

// ─── Scenario helpers (principal only: no index, no interest → no CBS needed) ─────────────────────────────────

const flat = (id: string, name: string, extra: Partial<WorldItem> = {}): WorldItem => ({
  id,
  name,
  principal: 100000,
  due: '2026-03-01',
  indexLinked: 'X',
  interestCharge: 'X',
  ...extra,
});

function scenario(over: Partial<CustomerScenario> & Pick<CustomerScenario, 'amount' | 'vat'>): CustomerScenario {
  return {
    name: 'vat',
    receiptDate: '2026-03-01',
    contract: { rate: 0 },
    items: [flat('1', '1 Only')],
    ...over,
  };
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Shared VAT utility
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════

test('VAT utility: gross → net at 0%, 17%, 18% with fraction and percent representations', () => {
  assert.equal(grossToNet(118000, 18), 100000);
  assert.equal(grossToNet(118000, 0.18), 100000);
  assert.equal(grossToNet(117000, 17), 100000);
  assert.equal(grossToNet(117000, 0.17), 100000);
  assert.equal(grossToNet(5000, 0), 5000);
});

test('VAT utility: net → gross at 0%, 17%, 18% with fraction and percent representations', () => {
  assert.equal(netToGross(100000, 18), 118000);
  assert.equal(netToGross(100000, 0.18), 118000);
  assert.equal(netToGross(100000, 17), 117000);
  assert.equal(netToGross(100000, 0.17), 117000);
  assert.equal(netToGross(5000, 0), 5000);
});

test('VAT utility: rounding to 2 decimals in both directions', () => {
  assert.equal(grossToNet(1000, 17), 854.7); // 854.7008…
  assert.equal(grossToNet(100, 18), 84.75); // 84.7457…
  assert.equal(grossToNet(0.01, 18), 0.01);
  assert.equal(netToGross(854.7, 17), 1000); // 999.999…
  assert.equal(netToGross(84.75, 18), 100.01); // 100.005 → 100.01
  assert.equal(grossToNet(-117000, 17), -100000); // credits keep their sign
});

test('VAT utility: deriveVatAmounts follows the configured direction; the typed side is returned exactly', () => {
  assert.deepEqual(deriveVatAmounts('grossToNet', 118000, 18), { net: 100000, gross: 118000 });
  assert.deepEqual(deriveVatAmounts('netToGross', 100000, 18), { net: 100000, gross: 118000 });
  assert.deepEqual(deriveVatAmounts('grossToNet', 5000, 0), { net: 5000, gross: 5000 }); // explicit zero
  assert.deepEqual(deriveVatAmounts('netToGross', 5000, 0), { net: 5000, gross: 5000 });
  // No VAT rate: only the typed side is known — nothing is guessed.
  assert.deepEqual(deriveVatAmounts('grossToNet', 118000, null), { net: null, gross: 118000 });
  assert.deepEqual(deriveVatAmounts('netToGross', 100000, null), { net: 100000, gross: null });
  assert.deepEqual(deriveVatAmounts('grossToNet', 1000.456, 17), { net: 855.09, gross: 1000.456 });
});

test('VAT utility: missing / invalid / explicit zero are distinguished', () => {
  assert.deepEqual(parseVatRateCell(null), { state: 'missing' });
  assert.deepEqual(parseVatRateCell(''), { state: 'missing' });
  assert.deepEqual(parseVatRateCell('null'), { state: 'missing' });
  assert.deepEqual(parseVatRateCell('""'), { state: 'missing' });
  assert.deepEqual(parseVatRateCell('"0"'), { state: 'ok', value: 0 }); // explicit zero is valid
  assert.deepEqual(parseVatRateCell('0'), { state: 'ok', value: 0 });
  assert.deepEqual(parseVatRateCell('"18"'), { state: 'ok', value: 18 });
  assert.deepEqual(parseVatRateCell('"0.18"'), { state: 'ok', value: 0.18 });
  assert.equal(parseVatRateCell('"-1"').state, 'invalid'); // negative rate
  assert.equal(parseVatRateCell('"abc"').state, 'invalid');
  assert.equal(parseNumberCell('"-117000"').state, 'ok'); // amounts may be negative (credits)
  assert.equal(parseNumberCell('"1,000"').state, 'invalid');
});

test('VAT config: both boards currently use gross → net; mapping is centralized in VAT_BOARDS', () => {
  assert.deepEqual(VAT_BOARDS.actual, { direction: 'grossToNet', inputColumn: 'numeric_mm0tyhpc', rateColumn: 'numeric_mm2bnnc8' });
  assert.deepEqual(VAT_BOARDS.contractual, { direction: 'grossToNet', inputColumn: 'numeric_mm0tv8dx', rateColumn: 'numeric_mma1q64q' });
  // The contractual VAT column is on the parent board; the settlement subitem VAT column is a different, unchanged column.
  assert.equal(CONTRACTUAL_PAYMENTS.subitems.vatPercent, 'numeric_mm2bkbnx');
  assert.notEqual(VAT_BOARDS.contractual.rateColumn, CONTRACTUAL_PAYMENTS.subitems.vatPercent);
  // The old/Formula net columns are not part of the configuration of either board.
  assert.equal(JSON.stringify(VAT_BOARDS).includes('mm2bfks3'), false);
  assert.equal(JSON.stringify(VAT_BOARDS).includes('mm2bhrm1'), false);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Actual payment settlement
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════

test('settlement: net is calculated from gross and VAT (0%, 17%, 18%, fraction and percent)', async () => {
  for (const [gross, vat, expectedNet] of [
    [100000, 0, 100000],
    [117000, 17, 100000],
    [117000, 0.17, 100000],
    [118000, 18, 100000],
    [118000, '0.18', 100000],
  ] as const) {
    const { out } = await runCustomer(scenario({ amount: gross, vat }));
    assert.equal((out.result as any).success, true, `gross ${gross} vat ${vat}`);
    const cv = out.created[0].columnValues;
    assert.equal(cv[sub.actualReceipt], String(expectedNet), `gross ${gross} vat ${vat}`);
    assert.equal(cv[sub.principalPayment], String(expectedNet));
    assert.equal(cv[sub.remainingPrincipal], '0');
    assert.equal(cv[sub.originalActualReceiptTotal], String(gross)); // the original gross total is kept as is
  }
});

test('settlement: the unsafe fallback is gone — a gross-only receipt is NOT allocated as pre-VAT', async () => {
  const { out } = await runCustomer(scenario({ amount: 118000, vat: 18, items: [flat('1', '1 Only', { principal: 200000 })] }));
  const cv = out.created[0].columnValues;
  assert.equal(cv[sub.actualReceipt], '100000'); // not 118000
  assert.equal(cv[sub.remainingPrincipal], '100000');
  assert.equal(cv[sub.splitPaymentAfterVat], '118000'); // net × 1.18 = the entered gross
});

test('settlement: a stale/wrong stored net (numeric_mm2bfks3) is never used', async () => {
  const { out } = await runCustomer(scenario({ amount: 118000, vat: 18, amountBeforeVat: 7 }));
  assert.equal(out.created[0].columnValues[sub.actualReceipt], '100000');
});

test('settlement: the stored net column is not even requested from monday', async () => {
  const w = buildCustomerWorld(scenario({ amount: 118000, vat: 18 }));
  const queries: string[] = [];
  const inner = w.fetchImpl;
  w.fetchImpl = async (url, init) => {
    queries.push(String(JSON.parse(String(init?.body ?? '{}')).query ?? ''));
    return inner(url, init);
  };
  await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  assert.equal(queries.filter((q) => q.includes('GetActualPayment')).every((q) => !q.includes(NET_A)), true);
});

test('settlement: needs no pre-populated net column and no extra monday operation', async () => {
  const { w, out } = await runCustomer(scenario({ amount: 118000, vat: 18 }));
  assert.equal((out.result as any).success, true);
  // Exactly the settlement operations: nothing that reads/writes a calculated amount on the parent items.
  assert.deepEqual(Object.keys(w.opCounts).sort(), ['CreateSubitem', 'GetActualPayment', 'GetContract', 'GetContractualItems', 'GetSubitems', 'UpdateContractualPaymentStatus']);
});

test('settlement: explicit VAT 0 is valid; blank VAT fails before any write', async () => {
  const zero = await runCustomer(scenario({ amount: 100000, vat: 0 }));
  assert.equal((zero.out.result as any).success, true);

  const { w, out } = await runCustomer(scenario({ amount: 118000, vat: null }));
  const r = out.result as { success: boolean; error?: string };
  assert.equal(r.success, false);
  assert.match(r.error ?? '', /Missing VAT percentage \(numeric_mm2bnnc8\)/);
  assert.equal(w.writeCount, 0);
});

test('settlement: missing / invalid / zero / negative gross and invalid VAT fail clearly with no writes', async () => {
  const cases: Array<[CustomerScenario, RegExp]> = [
    [scenario({ amount: null, vat: 18 }), /Missing receipt amount \(numeric_mm0tyhpc\)/],
    [scenario({ amount: 'abc', vat: 18 }), /Invalid receipt amount/],
    [scenario({ amount: 0, vat: 18 }), /Invalid receipt amount/],
    [scenario({ amount: -118000, vat: 18 }), /Invalid receipt amount/],
    [scenario({ amount: 118000, vat: 'abc' }), /Invalid VAT percentage/],
    [scenario({ amount: 118000, vat: -18 }), /Invalid VAT percentage/],
  ];
  for (const [sc, re] of cases) {
    const { w, out } = await runCustomer(sc);
    const r = out.result as { success: boolean; error?: string; subitemsCreated: number };
    assert.equal(r.success, false);
    assert.match(r.error ?? '', re);
    assert.equal(r.subitemsCreated, 0);
    assert.equal(w.writeCount, 0, `no writes for ${JSON.stringify([sc.amount, sc.vat])}`);
    assert.equal(w.opCounts['GetContractualItems'] ?? 0, 0, 'fails before reading the schedule');
  }
});

test('settlement: gross changed before settlement is what gets allocated; VAT change likewise', async () => {
  const first = await runCustomer(scenario({ amount: 118000, vat: 18, items: [flat('1', '1 Only', { principal: 500000 })] }));
  assert.equal(first.out.created[0].columnValues[sub.actualReceipt], '100000');
  const edited = await runCustomer(scenario({ amount: 236000, vat: 18, items: [flat('1', '1 Only', { principal: 500000 })] }));
  assert.equal(edited.out.created[0].columnValues[sub.actualReceipt], '200000');
  const vatChanged = await runCustomer(scenario({ amount: 118000, vat: 0, items: [flat('1', '1 Only', { principal: 500000 })] }));
  assert.equal(vatChanged.out.created[0].columnValues[sub.actualReceipt], '118000');
});

test('settlement: overpayment is computed from the calculated net (VAT-inclusive excess)', async () => {
  // gross 1,534 at 18% = net 1,300; principal 1,000 → excess net 300 → 354 including VAT.
  const { out } = await runCustomer(scenario({ amount: 1534, vat: 18, items: [flat('1', '1 Only', { principal: 1000 })] }));
  const cv = out.created[0].columnValues;
  assert.equal(cv[sub.principalPayment], '1000');
  assert.equal(cv['numeric_mma01yxr'], '354');
  assert.equal(cv[sub.remainingPrincipal], '0');
});

test('settlement: existing golden scenarios are unaffected (net equals gross ÷ (1 + VAT) in every one)', () => {
  for (const sc of CUSTOMER_SCENARIOS) {
    const gross = Number(sc.amount);
    const vat = Number(sc.vat);
    const net = sc.amountBeforeVat ?? gross;
    assert.equal(grossToNet(gross, vat), net, sc.name);
  }
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Contractual payment settlement
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════

test('contractual: existing lines without the VAT rate keep their stored net principal', async () => {
  const { out } = await runCustomer(
    scenario({ amount: 59000, vat: 18, items: [flat('1', '1 Only', { principal: 100000, gross: 999999 })] }) // gross present but no rate
  );
  const cv = out.created[0].columnValues;
  assert.equal(cv[sub.actualReceipt], '50000');
  assert.equal(cv[sub.remainingPrincipal], '50000'); // 100,000 (stored), not derived from the gross cell
});

test('contractual: unsettled line with an explicit rate derives the net principal from gross (no sync needed)', async () => {
  // The stored net is stale (999): the calculated 100,000 is used and the mismatch is logged.
  const { w, out } = await runCustomer(
    scenario({ amount: 59000, vat: 18, items: [flat('1', '1 Only', { principal: 999, gross: 117000, vat: 17 })] })
  );
  const cv = out.created[0].columnValues;
  assert.equal(cv[sub.remainingPrincipalBeforePayment], '100000');
  assert.equal(cv[sub.remainingPrincipal], '50000');
  assert.equal(w.logs.some((l) => l.includes('VAT_NET_MISMATCH')), true);
});

test('contractual: line VAT 17% and receipt VAT 18% — 117,000 gross schedule is settled by a 118,000 gross receipt', async () => {
  const { out } = await runCustomer(
    scenario({ amount: 118000, vat: 18, items: [flat('1', '1 Only', { principal: 100000, gross: 117000, vat: 17 })] })
  );
  const cv = out.created[0].columnValues;
  assert.equal(cv[sub.remainingPrincipalBeforePayment], '100000'); // original net principal untouched by the 18%
  assert.equal(cv[sub.principalPayment], '100000');
  assert.equal(cv[sub.remainingPrincipal], '0');
  assert.equal(cv[sub.vatPercent], '18'); // settlement VAT comes from the Actual Payment
  assert.equal(cv[sub.splitPaymentAfterVat], '118000');
  assert.equal(cv['numeric_mma01yxr'], undefined); // exact settlement: no overpayment
  assert.deepEqual(out.statuses, [{ itemId: '1', status: 'הושלם' }]);
});

test('contractual: explicit rate 0 is valid (net = gross); blank rate means legacy', async () => {
  const zero = await runCustomer(scenario({ amount: 5000, vat: 0, items: [flat('1', '1 Only', { principal: 1, gross: 5000, vat: 0 })] }));
  assert.equal(zero.out.created[0].columnValues[sub.remainingPrincipalBeforePayment], '5000');
});

test('contractual: negative gross (credit) is supported', async () => {
  const { out } = await runCustomer(
    scenario({ amount: 118000, vat: 18, items: [flat('1', '1 Credit', { principal: 0, gross: -11700, vat: 17, due: '2026-01-01' }), flat('2', '2 Main', { gross: 117000, vat: 17 })] })
  );
  assert.equal(out.created[0].columnValues[sub.remainingPrincipalBeforePayment], '-10000');
});

test('contractual: invalid required inputs fail clearly (never treated as 0) and write nothing', async () => {
  const cases: Array<[Partial<WorldItem>, RegExp]> = [
    [{ gross: null, vat: 17 }, /amount including VAT \(numeric_mm0tv8dx\) is missing/],
    [{ gross: 'abc', vat: 17 }, /invalid amount \(numeric_mm0tv8dx\)/],
    [{ gross: 117000, vat: -1 }, /invalid VAT percentage \(numeric_mma1q64q\)/],
    [{ principalCell: null }, /no principal/],
    [{ principalCell: JSON.stringify('xyz') }, /invalid legacy principal before VAT/],
  ];
  for (const [item, re] of cases) {
    const { w, out } = await runCustomer(scenario({ amount: 118000, vat: 18, items: [flat('1', '1 Only', item)] }));
    const r = out.result as { success: boolean; error?: string };
    assert.equal(r.success, false);
    assert.match(r.error ?? '', re);
    assert.equal(w.writeCount, 0);
  }
});

test('contractual: a legitimate explicit stored 0 principal is not an error', async () => {
  const { out } = await runCustomer(scenario({ amount: 118000, vat: 18, items: [flat('1', '1 Zero', { principal: 0, due: '2026-01-01' }), flat('2', '2 Main')] }));
  assert.equal((out.result as any).success, true);
});

test('contractual: a partially settled line keeps its balances — changed gross/VAT or invalid inputs are ignored', async () => {
  const prior = {
    '1': [
      {
        name: 'Feb 1, 2026',
        created_at: '2026-02-01T00:00:00.000Z',
        cols: { [sub.remainingPrincipal]: '40000', [sub.remainingInterest]: '0', [sub.remainingIndexLinkage]: '0' },
      },
    ],
  };
  for (const item of [
    { gross: 999, vat: 18 }, // gross and rate edited after the partial settlement
    { gross: 'abc', vat: -5 }, // even invalid values: the line is settled, its balance comes from the subitem
    { gross: null, vat: 17 },
  ] as Array<Partial<WorldItem>>) {
    const { out } = await runCustomer(
      scenario({ amount: 23600, vat: 18, prior, items: [flat('1', '1 Only', { principal: 100000, ...item })] })
    );
    assert.equal((out.result as any).success, true);
    const cv = out.created[0].columnValues;
    assert.equal(cv[sub.remainingPrincipalBeforePayment], '40000');
    assert.equal(cv[sub.remainingPrincipal], '20000');
  }
});

test('contractual: a fully settled line is skipped even when its inputs are now invalid', async () => {
  const prior = {
    '1': [
      { name: 'Feb 1, 2026', created_at: '2026-02-01T00:00:00.000Z', cols: { [sub.remainingPrincipal]: '0', [sub.remainingInterest]: '0', [sub.remainingIndexLinkage]: '0' } },
    ],
  };
  const { w, out } = await runCustomer(
    scenario({ amount: 118000, vat: 18, prior, items: [flat('1', '1 Done', { gross: 'abc', vat: 17, due: '2026-01-01' }), flat('2', '2 Next')] })
  );
  assert.equal((out.result as any).success, true);
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0].parentId, '2');
  assert.equal(w.writeCount > 0, true);
});

test('contractual: lines after the money runs out are not evaluated', async () => {
  const { out } = await runCustomer(
    scenario({ amount: 118000, vat: 18, items: [flat('1', '1 First'), flat('2', '2 Broken', { gross: 'abc', vat: 17, due: '2026-06-01' })] })
  );
  assert.equal((out.result as any).success, true);
  assert.equal(out.created.length, 1);
});

test('contractual: historical lines (no VAT rate, no gross) remain fully compatible and the PDF still reads the stored net', async () => {
  const { out } = await runCustomer(scenario({ amount: 59000, vat: 18, items: [flat('1', '1 Old', { principal: 80000 })] }));
  assert.equal(out.created[0].columnValues[sub.remainingPrincipalBeforePayment], '80000');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// PDF: same derivation as settlement; historical presentation preserved; no new failures for valid history
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════

const flatPdf = (id: string, name: string, due: string, extra: Partial<WorldItem> = {}): WorldItem => ({
  id,
  name,
  principal: 100000,
  due,
  indexLinked: 'X',
  interestCharge: 'X',
  statusLabel: null,
  ...extra,
});

function pdfScenario(items: WorldItem[], subs: PdfScenario['subs'] = {}): PdfScenario {
  return { name: 'vat pdf', contract: { rate: 0 }, items, subs };
}

type StatementData = { rows: Array<{ milestoneDescription: string; principalIncludingVat: number | null; currentBalance: number | null; visualStatus: string }> };
const rowsOf = (r: { result: { success: boolean; data?: unknown } }): StatementData['rows'] => (r.result.data as StatementData).rows;

test('PDF: historical line (gross + legacy net, no VAT rate) keeps its exact presentation', async () => {
  const r = await runPdf(pdfScenario([flatPdf('1', '1 First', '2026-09-01', { principal: 100000, gross: 117000 })]));
  assert.equal(r.result.success, true);
  const [row] = rowsOf(r);
  assert.equal(row.principalIncludingVat, 117000); // gross as typed
  assert.equal(row.currentBalance, 117000); // 100,000 legacy net × the VAT inferred from the pair (1.17)
});

test('PDF regression fix: a historical line with nothing configured (blank net, no rate) no longer fails — shown as before', async () => {
  const r = await runPdf(pdfScenario([flatPdf('1', '1 Placeholder', '2026-09-01', { principalCell: null })]));
  assert.equal(r.result.success, true);
  assert.equal(rowsOf(r).length, 1);
  assert.equal(rowsOf(r)[0].principalIncludingVat, null); // zero principal → fully-paid row with no gross, exactly as before the VAT work
});

test('PDF: a line with a configured VAT rate derives its amounts from the shared utility (line rate used exactly)', async () => {
  const r = await runPdf(pdfScenario([flatPdf('1', '1 New', '2026-09-01', { principal: 999, gross: 117000, vat: 17 })]));
  assert.equal(r.result.success, true);
  const [row] = rowsOf(r);
  assert.equal(row.principalIncludingVat, 117000);
  assert.equal(row.currentBalance, 117000); // net 100,000 (derived; the stale legacy 999 is ignored) × 1.17
});

test('PDF: an unsettled line with an invalid required input fails clearly (no guessed amount)', async () => {
  const r = await runPdf(pdfScenario([flatPdf('1', '1 Bad', '2026-09-01', { gross: null, vat: 17 })]));
  assert.equal(r.result.success, false);
  assert.match((r.result as any).error, /amount including VAT \(numeric_mm0tv8dx\) is missing/);
});

test('PDF: settled lines never fail because of their (now invalid) VAT inputs', async () => {
  const subs = {
    '1': [
      {
        name: 'Feb 1, 2026',
        created_at: '2026-02-01T00:00:00.000Z',
        cols: {
          [sub.remainingPrincipal]: '0', [sub.remainingInterest]: '0', [sub.remainingIndexLinkage]: '0',
          [sub.splitPaymentAfterVat]: '117000', [sub.principalPayment]: '100000', [sub.indexLinkage]: '0',
          [sub.interest]: '0', [sub.vatPercent]: '17',
        },
      },
    ],
  };
  for (const item of [{ gross: 'abc', vat: -1 }, { gross: null, vat: 17 }, { principalCell: null }] as Array<Partial<WorldItem>>) {
    const r = await runPdf(pdfScenario([flatPdf('1', '1 Done', '2026-01-01', item)], subs));
    assert.equal(r.result.success, true, JSON.stringify(item));
  }
});

test('PDF and settlement agree: the same line yields the same net principal in both', async () => {
  const item = { gross: 117000, vat: 17, principal: 1 } as Partial<WorldItem>;
  const settled = await runCustomer(scenario({ amount: 59000, vat: 18, items: [flat('1', '1 Only', item)] }));
  assert.equal(settled.out.created[0].columnValues[sub.remainingPrincipalBeforePayment], '100000');
  const pdf = await runPdf(pdfScenario([flatPdf('1', '1 Only', '2026-09-01', item)]));
  assert.equal(rowsOf(pdf)[0].currentBalance, 117000); // 100,000 × 1.17
});

test('PDF request counts are unchanged by the VAT derivation (same operations as before)', async () => {
  const r = await runPdf(pdfScenario([flatPdf('1', '1 First', '2026-09-01', { gross: 117000, vat: 17 })]));
  assert.equal(r.w.opCounts['GetContractualExtras'], 1);
  assert.equal(r.w.opCounts['GetContractualItems'] > 0, true);
  assert.equal(Object.keys(r.w.opCounts).some((k) => /Vat|Sync/i.test(k)), false);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Direction switch: configuration only — settlement and PDF follow consistently
// ═════════════════════════════════════════════════════════════════════════════════════════════════════════════

async function withDirection<T>(board: 'actual' | 'contractual', over: Partial<VatBoardConfig>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...VAT_BOARDS[board] };
  Object.assign(VAT_BOARDS[board], over);
  try {
    return await fn();
  } finally {
    Object.assign(VAT_BOARDS[board], saved);
  }
}

test('direction switch (contractual → net-to-gross): typed value is the NET; settlement and PDF both follow', async () => {
  // Only the configuration changes: direction + input column (here the former net column).
  await withDirection('contractual', { direction: 'netToGross', inputColumn: NET_C }, async () => {
    const item = { gross: 100000, vat: 17, principal: 5 } as Partial<WorldItem>; // `gross` here = the typed amount (net)

    const settled = await runCustomer(scenario({ amount: 59000, vat: 18, items: [flat('1', '1 Only', item)] }));
    const cv = settled.out.created[0].columnValues;
    assert.equal(cv[sub.remainingPrincipalBeforePayment], '100000'); // the typed net is the principal as is
    assert.equal(cv[sub.vatPercent], '18'); // settlement VAT still comes from the receipt

    const pdf = await runPdf(pdfScenario([flatPdf('1', '1 Only', '2026-09-01', item)]));
    const [row] = rowsOf(pdf);
    assert.equal(row.principalIncludingVat, 117000); // gross derived from the typed net by the same utility
    assert.equal(row.currentBalance, 117000);
  });
});

test('direction switch (contractual): a net-input line without a VAT rate still settles; gross is simply unknown', async () => {
  await withDirection('contractual', { direction: 'netToGross', inputColumn: NET_C }, async () => {
    const { out } = await runCustomer(scenario({ amount: 59000, vat: 18, items: [flat('1', '1 Only', { gross: 100000 })] }));
    assert.equal(out.created[0].columnValues[sub.remainingPrincipalBeforePayment], '100000');
  });
});

test('direction switch (actual → net-to-gross): the typed net is allocated; the gross is derived for the receipt total', async () => {
  await withDirection('actual', { direction: 'netToGross', inputColumn: NET_A }, async () => {
    // The world emits the typed amount under whichever column VAT_BOARDS.actual.inputColumn names.
    const { out } = await runCustomer(scenario({ amount: 100000, vat: 18, items: [flat('1', '1 Only', { principal: 150000 })] }));
    const cv = out.created[0].columnValues;
    assert.equal(cv[sub.actualReceipt], '100000');
    assert.equal(cv[sub.originalActualReceiptTotal], '118000');
  });
});

test('direction switch: restoring the configuration restores gross → net (no state leaks between tests)', async () => {
  const { out } = await runCustomer(scenario({ amount: 118000, vat: 18 }));
  assert.equal(out.created[0].columnValues[sub.actualReceipt], '100000');
});

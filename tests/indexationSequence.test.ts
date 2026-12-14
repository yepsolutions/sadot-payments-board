/**
 * Consecutive partial receipts of one contractual payment under the unified extraction (charges accrue on the
 * NOMINAL principal actually settled; the denominator is always the contract base index — no roll-forward).
 *
 * Scenario (production regression report): net principal 10,000; base index 133.2; current index 144.8 (period
 * 10-2026); receipts of net 10,000 and then 500 on the same payment date 2026-12-14; interest disabled.
 * Expected values were derived with exact rational arithmetic (oracle) before being written here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CbsFake, COLS, World } from './helpers/world';
import { withWorld } from './helpers/scenarios';
import { Fr, centsOf, devCents, spec } from './helpers/oracle';
import { applyPayment } from '../src/services/paymentAllocation';

const { sub } = COLS;

/**
 * For comparison only — the results of the previous calculation (charges on the receipt, commit 771248d):
 * 870.87 then 43.54, remaining principal 414.41, i.e. indexation charged again on indexation.
 */
const SUPERSEDED_771248D_SECOND_RECEIPT_INDEXATION = '43.54';

function world(opts: { persistedBase?: number } = {}): World {
  const w = new World();
  w.actual = { amount: 10000, amountBeforeVat: undefined, vat: 0, receiptDate: '2026-12-14', indexDate: undefined, category: 'דירה' };
  w.contract = { rate: 0, baseIndex: 133.2, ...(opts.persistedBase !== undefined ? { resolvedBaseIndex: opts.persistedBase } : {}) };
  w.items = [{ id: '1', name: '1 Payment', principal: 10000, due: '2026-01-10', indexLinked: 'V', interestCharge: 'X' }];
  w.cbs = new CbsFake().add({
    code: 200010,
    name: 'construction input',
    records: [{ year: 2026, month: 10, currBase: { baseDesc: '2011 יולי', value: 144.8 }, prevBase: null }],
  });
  return w;
}

async function settle(w: World, receipt: number, date?: string) {
  w.actual.amount = receipt;
  if (date) w.actual.receiptDate = date;
  const before = w.created.length;
  const res = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  assert.equal(res.success, true);
  const cv = w.created[before].columnValues as Record<string, string>;
  return {
    openingPrincipal: cv[sub.remainingPrincipalBeforePayment],
    indexation: cv[sub.indexLinkage],
    principalPaid: cv[sub.principalPayment],
    remainingPrincipal: cv[sub.remainingPrincipal],
    remainingIndexation: cv[sub.remainingIndexLinkage],
    indexBase: cv[sub.indexationBaseIndex],
    indexCurrent: cv[sub.currentIndexValue],
    indexChangePercent: cv[sub.indexChangePercent],
  };
}

const MU = Fr.of('11.6').div(Fr.of('133.2')); // (144.8 − 133.2) / 133.2, exact

test('two receipts on the same date: each receipt is split by extraction; total indexation is not charged twice', async () => {
  const w = world();
  const first = await settle(w, 10000);
  const second = await settle(w, 500);

  // 10,000 / (1 + μ) = 9,198.895 principal, indexation 801.105 → 801.10 (principal is the remainder: 9,198.90)
  assert.deepEqual(
    [first.openingPrincipal, first.indexation, first.principalPaid, first.remainingPrincipal, first.remainingIndexation],
    ['10000', '801.1', '9198.9', '801.1', '0']
  );
  // 500 / (1 + μ) = 459.94 principal, indexation 40.055 → 40.06
  assert.deepEqual(
    [second.openingPrincipal, second.indexation, second.principalPaid, second.remainingPrincipal, second.remainingIndexation],
    ['801.1', '40.06', '459.94', '341.16', '0']
  );
  assert.notEqual(second.indexation, SUPERSEDED_771248D_SECOND_RECEIPT_INDEXATION);

  // independent exact check of both receipts
  const o1 = spec({ moneyCents: 1000000, principalCents: 1000000, rho: Fr.of(0), mu: MU });
  const o2 = spec({ moneyCents: 50000, principalCents: 80110, rho: Fr.of(0), mu: MU, toleranceCents: 3 });
  assert.ok(devCents(centsOf(first.indexation), o1.newIndexation) <= 0.5 + 1e-6);
  assert.ok(devCents(centsOf(second.indexation), o2.newIndexation) <= 0.5 + 1e-6);
  assert.ok(devCents(centsOf(second.principalPaid), o2.principal) <= 1 + 1e-6);

  // the denominator is the contract base index in BOTH receipts (no roll-forward to the previous receipt's index)
  assert.equal(second.indexBase, '133.2');
  assert.equal(second.indexCurrent, '144.8');
  assert.equal(second.indexChangePercent, '8.71');
});

test('the remaining 341.16 is worth 370.87 today; together the receipts equal the indexed principal (10,000 × 144.8 / 133.2)', async () => {
  const w = world();
  await settle(w, 10000);
  await settle(w, 500);
  const payoff = Fr.cents(34116).mul(Fr.of(1).add(MU)); // exact payoff of the remainder
  assert.equal(Math.round(payoff.num() * 100) / 100, 370.87);
  const third = await settle(w, 370.87);
  assert.deepEqual([third.remainingPrincipal, third.remainingIndexation], ['0', '0']);
  assert.deepEqual(w.statusUpdates.at(-1), { itemId: '1', status: 'הושלם' });
  // 10,000 + 500 + 370.87 = 10,870.87 = 10,000 × 1.0870870…
  assert.equal(Math.round((10000 + 500 + 370.87) * 100) / 100, 10870.87);
});

test('a payment of 10,000 + 870.87 (the full indexed amount, in two receipts) closes the line exactly — it did not before', async () => {
  const w = world();
  await settle(w, 10000);
  const second = await settle(w, 870.87);
  assert.deepEqual([second.principalPaid, second.remainingPrincipal, second.remainingIndexation], ['801.1', '0', '0']);
  assert.equal(second.indexation, '69.77'); // 801.10 × 0.0870870… = 69.7655 (settled; within the reconciliation tolerance)
  assert.deepEqual(w.statusUpdates.at(-1), { itemId: '1', status: 'הושלם' });
});

test('the persisted base index (numeric_mma0ssdh) does not change the result — it is only the contract base', async () => {
  const withoutPersisted = world();
  const a = [await settle(withoutPersisted, 10000), await settle(withoutPersisted, 500)];
  const withPersisted = world({ persistedBase: 133.2 });
  const b = [await settle(withPersisted, 10000), await settle(withPersisted, 500)];
  assert.deepEqual(a, b);
  assert.equal(withPersisted.contractWrites.length, 0, 'an already persisted base index is never rewritten');
  assert.equal(withoutPersisted.contractWrites.length, 1, 'an empty column is filled once, with the resolved base');
});

test('a later receipt in a newer index period converts at its own index, still against the contract base', async () => {
  const w = world();
  w.cbs = new CbsFake().add({
    code: 200010,
    name: 'construction input',
    records: [
      { year: 2026, month: 11, currBase: { baseDesc: '2011 יולי', value: 150.0 }, prevBase: null },
      { year: 2026, month: 10, currBase: { baseDesc: '2011 יולי', value: 144.8 }, prevBase: null },
    ],
  });
  await settle(w, 10000); // 2026-12-14 → period 10-2026
  const second = await settle(w, 500, '2027-01-20'); // → period 12-2026 unpublished → newest published 11-2026 = 150.0
  assert.equal(second.indexBase, '133.2');
  assert.equal(second.indexCurrent, '150');
  const mu2 = Fr.of('150').sub(Fr.of('133.2')).div(Fr.of('133.2'));
  const o = spec({ moneyCents: 50000, principalCents: 80110, rho: Fr.of(0), mu: mu2, toleranceCents: 3 });
  assert.ok(devCents(centsOf(second.indexation), o.newIndexation) <= 0.5 + 1e-6);
  assert.ok(devCents(centsOf(second.principalPaid), o.principal) <= 1 + 1e-6);
});

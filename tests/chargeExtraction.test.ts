/**
 * Offline tests of the unified interest + indexation extraction (charges accrue on the NOMINAL principal actually
 * settled). Expected values come from an independent exact-rational oracle (tests/helpers/oracle.ts) and from
 * hand-derived examples verified against it in the same test — never from regenerated snapshots.
 * monday + CBS are in-memory fakes. Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Fr, centsOf, devCents, oracleLateDays, spec } from './helpers/oracle';
import { COLS, World, fullCbs } from './helpers/world';
import { buildCustomerWorld, runCustomer, runPdf, withWorld, type CustomerScenario, type PdfScenario } from './helpers/scenarios';
import {
  allocatePayment,
  applyPayment,
  extractCharges,
  roundingToleranceCents,
  ROUNDING_TOLERANCE_MAX_CENTS,
} from '../src/services/paymentAllocation';
import { buildPaymentStatement } from '../src/services/paymentStatement';
import { createIndexResolver } from '../src/services/indexResolver';

const { sub } = COLS;
const e = (cents: number) => cents / 100;

/** production chain for ONE line: extractCharges + allocatePayment (what computeBalances + allocation do) */
function line(input: { money: number; principal: number; priorI?: number; priorX?: number; rho: number; mu: number; prev?: number }) {
  const ch = extractCharges({
    money: input.money,
    remainingPrincipal: input.principal,
    priorInterest: input.priorI ?? 0,
    priorIndexation: input.priorX ?? 0,
    rho: input.rho,
    mu: input.mu,
    toleranceCents: roundingToleranceCents(input.prev ?? 0),
  });
  const alloc = allocatePayment(input.money, {
    principal: input.principal,
    interest: Math.round(((input.priorI ?? 0) + ch.interest) * 100) / 100,
    indexation: Math.round(((input.priorX ?? 0) + ch.indexation) * 100) / 100,
  });
  return { ch, alloc };
}

/** the oracle's exact answer for the same inputs */
const exact = (input: { money: number; principal: number; priorI?: number; priorX?: number; rho: number; mu: number; prev?: number }) =>
  spec({
    moneyCents: Math.round(input.money * 100),
    principalCents: Math.round(input.principal * 100),
    priorInterestCents: Math.round((input.priorI ?? 0) * 100),
    priorIndexationCents: Math.round((input.priorX ?? 0) * 100),
    rho: Fr.of(input.rho),
    mu: Fr.of(input.mu),
    toleranceCents: roundingToleranceCents(input.prev ?? 0),
  });

// ─── 1. Hand-derived examples, each verified against the oracle ─────────────────────────────────────────────

test('client example: 100,000 nominal, +10% index, 5% interest factor, net receipt 60,000', () => {
  const r = line({ money: 60000, principal: 100000, rho: 0.05, mu: 0.1 });
  // 60,000 / 1.15 = 52,173.913… → principal 52,173.91, indexation 5,217.39, interest 2,608.70 (sum 60,000.00)
  assert.deepEqual(
    [r.alloc.principalPaid, r.alloc.indexationPaid, r.alloc.interestPaid, r.alloc.remainingPrincipal],
    [52173.91, 5217.39, 2608.7, 47826.09]
  );
  assert.equal(Math.round((r.alloc.principalPaid + r.alloc.indexationPaid + r.alloc.interestPaid) * 100), 6000000);
  const o = exact({ money: 60000, principal: 100000, rho: 0.05, mu: 0.1 });
  // independent exact solution: 60,000 × 0.10 / 1.15 = 5,217.3913…, 60,000 × 0.05 / 1.15 = 2,608.6956…
  assert.ok(devCents(centsOf(r.alloc.indexationPaid), o.newIndexation) <= 0.5 + 1e-6);
  assert.ok(devCents(centsOf(r.alloc.interestPaid), o.newInterest) <= 0.5 + 1e-6);
  assert.ok(devCents(centsOf(r.alloc.principalPaid), o.principal) <= 1 + 1e-6);
  assert.equal(o.settlesAll, false);
});

test('index only, interest only, both, neither', () => {
  assert.deepEqual(
    [line({ money: 60000, principal: 100000, rho: 0, mu: 0.1 }).alloc].map((a) => [a.interestPaid, a.indexationPaid, a.principalPaid, a.remainingPrincipal])[0],
    [0, 5454.55, 54545.45, 45454.55]
  );
  assert.deepEqual(
    [line({ money: 52500, principal: 100000, rho: 0.05, mu: 0 }).alloc].map((a) => [a.interestPaid, a.indexationPaid, a.principalPaid, a.remainingPrincipal])[0],
    [2500, 0, 50000, 50000]
  );
  assert.deepEqual(
    [line({ money: 60000, principal: 100000, rho: 0, mu: 0 }).alloc].map((a) => [a.interestPaid, a.indexationPaid, a.principalPaid, a.remainingPrincipal])[0],
    [0, 0, 60000, 40000]
  );
});

test('payoff: paying exactly what remains closes the line; the surplus is unallocated', () => {
  const first = line({ money: 60000, principal: 100000, rho: 0.05, mu: 0.1 });
  // payoff of the remaining 47,826.09 at the same conditions: 47,826.09 × 1.15 = 55,000.00 — total 115,000 = 100,000 × 1.15
  const second = line({ money: 55000, principal: first.alloc.remainingPrincipal, rho: 0.05, mu: 0.1, prev: 1 });
  assert.equal(second.alloc.remainingPrincipal, 0);
  assert.equal(second.ch.settlesAll, true);
  const surplus = line({ money: 130000, principal: 100000, rho: 0.05, mu: 0.1 });
  assert.deepEqual([surplus.alloc.interestPaid, surplus.alloc.indexationPaid, surplus.alloc.principalPaid], [5000, 10000, 100000]);
  assert.equal(130000 - surplus.alloc.amountUsed, 15000);
});

test('previous outstanding charges are paid first; only the rest settles principal', () => {
  const r = line({ money: 60000, principal: 100000, priorI: 1000, priorX: 500, rho: 0.05, mu: 0.1 });
  // M = 58,500 → principal 50,869.57…, new interest 2,543.48, new indexation 5,086.96
  assert.equal(r.ch.interest, 2543.48);
  assert.equal(r.ch.indexation, 5086.96);
  assert.equal(r.alloc.interestPaid, 3543.48);
  assert.equal(r.alloc.indexationPaid, 5586.96);
  assert.equal(r.alloc.principalPaid, 50869.56);
  assert.equal(r.alloc.interestPaid + r.alloc.indexationPaid + r.alloc.principalPaid, 60000);
});

test('a receipt that settles no principal creates no new charges', () => {
  const r = line({ money: 1200, principal: 100000, priorI: 1000, priorX: 500, rho: 0.05, mu: 0.1 });
  assert.deepEqual([r.ch.interest, r.ch.indexation], [0, 0]);
  assert.deepEqual([r.alloc.interestPaid, r.alloc.indexationPaid, r.alloc.principalPaid], [1000, 200, 0]);
  assert.equal(r.alloc.remainingIndexation, 300);
  const exactlyPrior = line({ money: 1500, principal: 100000, priorI: 1000, priorX: 500, rho: 0.05, mu: 0.1 });
  assert.deepEqual([exactlyPrior.ch.interest, exactlyPrior.ch.indexation, exactlyPrior.alloc.principalPaid], [0, 0, 0]);
});

test('no principal remaining (or a credit): no new charges', () => {
  for (const principal of [0, -500]) {
    const r = extractCharges({ money: 1000, remainingPrincipal: principal, priorInterest: 0, priorIndexation: 0, rho: 0.05, mu: 0.1 });
    assert.deepEqual([r.interest, r.indexation, r.settlesAll], [0, 0, false]);
  }
});

test('index below the contract base: indexation floor 0, principal = money after interest', () => {
  const r = line({ money: 30000, principal: 100000, rho: 0.05, mu: 0 });
  assert.equal(r.alloc.indexationPaid, 0);
  assert.equal(r.alloc.interestPaid, 1428.57);
  assert.equal(r.alloc.principalPaid, 28571.43);
});

// ─── 2. Rounding policy ─────────────────────────────────────────────────────────────────────────────────────

test('rounding: a shortfall within the tolerance settles the line, taken from the new charges (never principal)', () => {
  // After 60,000 at +10% the remaining principal is 45,454.55; its payoff is 45,454.55 + 4,545.46 = 50,000.01.
  const first = line({ money: 60000, principal: 100000, rho: 0, mu: 0.1 });
  assert.equal(first.alloc.remainingPrincipal, 45454.55);
  const second = line({ money: 50000, principal: 45454.55, rho: 0, mu: 0.1, prev: 1 });
  assert.equal(second.ch.settlesAll, true);
  assert.equal(second.ch.reconciledCents, 1);
  assert.deepEqual([second.alloc.principalPaid, second.alloc.indexationPaid, second.alloc.remainingPrincipal], [45454.55, 4545.45, 0]);
});

test('rounding: no tolerance without charges (a missing cent of pure principal is genuine) and none beyond the allowance', () => {
  const noCharges = extractCharges({ money: 99999.99, remainingPrincipal: 100000, priorInterest: 0, priorIndexation: 0, rho: 0, mu: 0 });
  assert.equal(noCharges.settlesAll, false);
  // payoff 115,000.00; tolerance 2 cents: 114,999.98 settles, 114,999.97 does not
  const within = extractCharges({ money: 114999.98, remainingPrincipal: 100000, priorInterest: 0, priorIndexation: 0, rho: 0.05, mu: 0.1, toleranceCents: 2 });
  const beyond = extractCharges({ money: 114999.97, remainingPrincipal: 100000, priorInterest: 0, priorIndexation: 0, rho: 0.05, mu: 0.1, toleranceCents: 2 });
  assert.equal(within.settlesAll, true);
  assert.equal(within.reconciledCents, 2);
  assert.equal(beyond.settlesAll, false);
});

test('rounding: the tolerance grows 1 cent per earlier receipt of the line and is capped', () => {
  assert.deepEqual([0, 1, 5, 20, 23, 24, 100].map(roundingToleranceCents), [2, 3, 7, 22, 25, 25, 25]);
  assert.equal(ROUNDING_TOLERANCE_MAX_CENTS, 25);
});

test('rounding: the shortfall is bounded by the new charges — nothing is taken from principal, no charge goes negative', () => {
  // tiny charges (1 cent in total) with the largest possible tolerance: a 24-cent shortfall must NOT settle the line
  const tiny = { remainingPrincipal: 100000, priorInterest: 0, priorIndexation: 0, rho: 0.0000001, mu: 0, toleranceCents: 25 };
  const payoff = 100000.01; // 100,000 + round(100,000 × 1e-7) = 0.01
  const exactPayoff = extractCharges({ ...tiny, money: payoff });
  assert.deepEqual([exactPayoff.settlesAll, exactPayoff.interest, exactPayoff.indexation], [true, 0.01, 0]);
  const oneShort = extractCharges({ ...tiny, money: 100000 }); // 1 cent short = exactly the new charge → settles, charge becomes 0
  assert.deepEqual([oneShort.settlesAll, oneShort.interest, oneShort.indexation, oneShort.reconciledCents], [true, 0, 0, 1]);
  const belowPrincipal = extractCharges({ ...tiny, money: 99999.99 }); // would need principal to be waived → partial
  assert.equal(belowPrincipal.settlesAll, false);
  const r = line({ money: 99999.8, principal: 100000, rho: 0.0000001, mu: 0, prev: 50 });
  assert.equal(r.ch.settlesAll, false);
  assert.ok(r.alloc.remainingPrincipal > 0, 'the line is NOT completed');
});

test('rounding: shortfall larger than the indexation comes from indexation first, then interest; never beyond the charges', () => {
  // P = 100,000, ρ = 5% (5,000), μ = 0.00002 (2 cents): payoff 105,000.02; tolerance 25 but only 5,000.02 is absorbable
  const base = { remainingPrincipal: 100000, priorInterest: 0, priorIndexation: 0, rho: 0.05, mu: 0.0000002, toleranceCents: 25 };
  const r = extractCharges({ ...base, money: 105000.02 - 0.2 }); // 20 cents short: indexation (2c) is used up, interest absorbs 18c
  assert.equal(r.settlesAll, true);
  assert.deepEqual([r.indexation, r.interest, r.reconciledCents], [0, 4999.82, 20]);
  const alloc = allocatePayment(105000.02 - 0.2, { principal: 100000, interest: r.interest, indexation: r.indexation });
  assert.deepEqual([alloc.remainingPrincipal, alloc.remainingInterest, alloc.remainingIndexation], [0, 0, 0]);
  assert.equal(Math.round(alloc.amountUsed * 100), Math.round((105000.02 - 0.2) * 100), 'conservation');
});

test('random tiny/odd factors with any tolerance: settling never needs less than the principal, charges never negative', () => {
  for (let t = 0; t < 40000; t++) {
    const principal = money(0.01, 50000);
    const rho = pick([0, 0, 1e-9, 1e-7, 1e-6, 0.0001, 0.02]);
    const mu = pick([0, 0, 1e-9, 1e-7, 1e-6, 0.0001, 0.02]);
    const tol = Math.floor(rnd() * 26);
    const priorI = rnd() < 0.2 ? money(0, 50) : 0;
    const priorX = rnd() < 0.2 ? money(0, 50) : 0;
    // half of the cases land within 30 cents of the payoff, where the tolerance decides
    const payoffApprox = principal * (1 + rho + mu) + priorI + priorX;
    const m = rnd() < 0.5 ? Math.max(0.01, Math.round((payoffApprox - 0.3 + rnd() * 0.6) * 100) / 100) : money(0.01, payoffApprox + 1);
    const ch = extractCharges({ money: m, remainingPrincipal: principal, priorInterest: priorI, priorIndexation: priorX, rho, mu, toleranceCents: tol });
    assert.ok(ch.interest >= 0 && ch.indexation >= 0, 'no negative charge');
    if (ch.settlesAll) {
      const forPrincipal = Math.round(m * 100) - Math.round(priorI * 100) - Math.round(priorX * 100);
      assert.ok(forPrincipal >= Math.round(principal * 100), 'a settled line always has the whole principal covered');
      assert.ok(ch.reconciledCents <= tol);
    }
    const alloc = allocatePayment(m, { principal, interest: priorI + ch.interest, indexation: priorX + ch.indexation });
    if (ch.settlesAll) assert.equal(alloc.remainingPrincipal, 0);
    else assert.ok(alloc.remainingPrincipal > 0 || alloc.principalPaid >= principal, 'completion follows principal');
  }
});

// ─── 3. Properties against the exact oracle ─────────────────────────────────────────────────────────────────

let seed = 20260101;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const money = (lo: number, hi: number) => Math.round((lo + rnd() * (hi - lo)) * 100) / 100;
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];

test('random single receipts: conservation is exact and every amount is within the rounding allowance of the exact solution', () => {
  let checked = 0;
  for (let t = 0; t < 30000; t++) {
    const principal = money(1, 2_000_000);
    const rho = pick([0, 0, 0.01, 0.03, 0.05, 0.0731]);
    const mu = pick([0, 0, 0.02, 0.087087, 0.1, 0.2]);
    const priorI = rnd() < 0.25 ? money(0, 500) : 0;
    const priorX = rnd() < 0.25 ? money(0, 500) : 0;
    const prev = Math.floor(rnd() * 8);
    const input = { money: money(0.01, principal * (1 + rho + mu) * 1.2 + priorI + priorX + 10), principal, priorI, priorX, rho, mu, prev };
    const o = exact(input);
    const { ch, alloc } = line(input);

    // exact conservation on the production numbers: nothing created, nothing lost
    const used = centsOf(alloc.interestPaid) + centsOf(alloc.indexationPaid) + centsOf(alloc.principalPaid);
    const unallocated = Math.round(input.money * 100) - used;
    assert.ok(unallocated >= 0, 'never allocates more than received');
    assert.ok(alloc.principalPaid <= principal + 1e-9, 'never settles more principal than remains');
    assert.ok(alloc.interestPaid >= 0 && alloc.indexationPaid >= 0 && alloc.principalPaid >= 0);
    if (!ch.settlesAll) assert.equal(unallocated, 0, 'a partial settlement allocates every cent received');
    assert.equal(alloc.remainingPrincipal, Math.round((principal - alloc.principalPaid) * 100) / 100);

    // skip the instant where "partial" and "settles all" are decided by sub-cent rounding of the payoff
    const gap = o.moneyForPrincipal.sub(Fr.cents(0)).sub(o.payoff.sub(Fr.of(priorI)).sub(Fr.of(priorX)).sub(Fr.cents(input.prev + 2)));
    if (Math.abs(gap.num()) < 0.03) continue;
    assert.equal(ch.settlesAll, o.settlesAll, JSON.stringify(input));

    const newInterestPaid = centsOf(alloc.interestPaid) - Math.min(Math.round(input.money * 100), Math.round(priorI * 100));
    const priorXPaidCents = Math.min(
      Math.round(input.money * 100) - Math.min(Math.round(input.money * 100), Math.round(priorI * 100)),
      Math.round(priorX * 100)
    );
    const newIndexationPaid = centsOf(alloc.indexationPaid) - priorXPaidCents;
    const slack = o.settlesAll ? input.prev + 2 + 1 : 0; // reconciled shortfall allowance when a line is settled
    assert.ok(devCents(newInterestPaid, o.newInterest) <= 0.5 + 1e-6 + slack, `interest ${JSON.stringify(input)}`);
    assert.ok(devCents(newIndexationPaid, o.newIndexation) <= 0.5 + 1e-6 + slack, `indexation ${JSON.stringify(input)}`);
    assert.ok(devCents(centsOf(alloc.principalPaid), o.principal) <= 1.0 + 1e-6 + slack, `principal ${JSON.stringify(input)}`);
    checked++;
  }
  assert.ok(checked > 25000);
});

test('payoff closure: receiving exactly the payoff (previous charges + principal × (1 + ρ + μ)) always settles the line', () => {
  for (let t = 0; t < 30000; t++) {
    const principal = money(1, 2_000_000);
    const rho = pick([0, 0.01, 0.05, 0.0731]);
    const mu = pick([0, 0.02, 0.087087, 0.1, 0.2]);
    const priorI = rnd() < 0.2 ? money(0, 500) : 0;
    const priorX = rnd() < 0.2 ? money(0, 500) : 0;
    // production-rounded payoff as the PDF computes it
    const charges = extractCharges({ money: 1e12, remainingPrincipal: principal, priorInterest: priorI, priorIndexation: priorX, rho, mu });
    const payoff = Math.round((priorI + priorX + principal + charges.interest + charges.indexation) * 100) / 100;
    const r = line({ money: payoff, principal, priorI, priorX, rho, mu });
    assert.equal(r.alloc.remainingPrincipal, 0);
    assert.equal(r.alloc.remainingInterest, 0);
    assert.equal(r.alloc.remainingIndexation, 0);
    assert.equal(centsOf(payoff) - centsOf(r.alloc.amountUsed), 0, 'the whole payoff is allocated');
  }
});

test('receipt sequences of any length: paying the payoff in n parts never leaves a residual and never creates money', () => {
  for (const n of [2, 3, 5, 10, 20, 50]) {
    for (let t = 0; t < 1500; t++) {
      const principal = money(100, 2_000_000);
      const rho = pick([0, 0.01, 0.05, 0.0731]);
      const mu = pick([0, 0.02, 0.087087, 0.1, 0.2]);
      if (rho + mu === 0) continue;
      const total = Math.round(principal * 100) + Math.round(principal * rho * 100 + 1e-9) + Math.round(principal * mu * 100 + 1e-9);
      const cuts = Array.from({ length: n - 1 }, () => Math.floor(rnd() * total)).sort((a, b) => a - b);
      const parts: number[] = [];
      let last = 0;
      for (const c of [...cuts, total]) {
        parts.push(c - last);
        last = c;
      }
      let remP = principal, remI = 0, remX = 0, received = 0, allocated = 0, k = 0;
      for (const part of parts) {
        if (part <= 0) continue;
        const r = line({ money: e(part), principal: remP, priorI: remI, priorX: remX, rho, mu, prev: k });
        received += part;
        allocated += centsOf(r.alloc.amountUsed);
        assert.ok(centsOf(r.alloc.amountUsed) <= part, 'never allocates more than received');
        remP = r.alloc.remainingPrincipal;
        remI = r.alloc.remainingInterest;
        remX = r.alloc.remainingIndexation;
        k++;
      }
      assert.ok(allocated <= received);
      assert.equal(Math.round((remP + remI + remX) * 100), 0, `n=${n}: residual ${remP + remI + remX}`);
    }
  }
});

test('splitting a receipt under identical conditions does not change the total payable (cent rounding only)', () => {
  for (const parts of [[30000, 30000], [20000, 20000, 20000], Array(10).fill(6000)]) {
    let remP = 100000, remI = 0, remX = 0, interest = 0, indexation = 0, k = 0;
    for (const part of parts) {
      const r = line({ money: part, principal: remP, priorI: remI, priorX: remX, rho: 0.05, mu: 0.1, prev: k++ });
      interest += r.alloc.interestPaid;
      indexation += r.alloc.indexationPaid;
      remP = r.alloc.remainingPrincipal;
    }
    const single = line({ money: 60000, principal: 100000, rho: 0.05, mu: 0.1 });
    // total charges and remaining principal equal the single receipt's, within one cent per receipt
    assert.ok(Math.abs(interest - single.alloc.interestPaid) <= 0.01 * parts.length);
    assert.ok(Math.abs(indexation - single.alloc.indexationPaid) <= 0.01 * parts.length);
    assert.ok(Math.abs(remP - single.alloc.remainingPrincipal) <= 0.01 * parts.length);
  }
});

// ─── 4. Settlement through applyPayment (monday + CBS fakes) ─────────────────────────────────────────────────

const noIndex = (id: string, name: string, due: string, principal: number, extra: Record<string, unknown> = {}) => ({
  id, name, principal, due, indexLinked: 'X' as const, interestCharge: 'V' as const, ...extra,
});

function interestScenario(over: Partial<CustomerScenario>): CustomerScenario {
  return {
    name: 'interest',
    amount: 0,
    vat: 0,
    receiptDate: '2026-03-01',
    contract: { rate: 10 }, // 10% a year
    items: [noIndex('1', '1 Only', '2026-03-01', 100000)],
    ...over,
  };
}

const addDays = (iso: string, days: number) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + days)).toISOString().slice(0, 10);

test('grace period cliff: 6 and 7 days late → no interest; 8, 9, 10 days late → ALL days are charged', async () => {
  const due = '2026-03-01';
  for (const [days, expectedDays] of [[6, 0], [7, 0], [8, 8], [9, 9], [10, 10]] as const) {
    assert.equal(oracleLateDays(due, addDays(due, days)), expectedDays);
    const { out } = await runCustomer(interestScenario({ amount: 200000, receiptDate: addDays(due, days) })); // settles everything
    const cv = out.created[0].columnValues;
    const expectedInterest = Math.round(100000 * (0.1 / 365) * expectedDays * 100) / 100; // exact: principal × rate/365 × days
    assert.equal(cv[sub.interestLateDays], String(expectedDays), `day ${days}`);
    assert.equal(Number(cv[sub.interest]), expectedInterest, `day ${days}`);
    assert.equal(cv[sub.remainingPrincipal], '0');
  }
});

test('grace period cliff for a PARTIAL receipt: charges accrue on the principal settled, all days counted from day 8', async () => {
  const due = '2026-03-01';
  for (const [days, lateDays] of [[7, 0], [8, 8], [10, 10]] as const) {
    const { out } = await runCustomer(interestScenario({ amount: 52500, receiptDate: addDays(due, days) }));
    const cv = out.created[0].columnValues;
    const rho = Fr.of(0.1).div(Fr.of(365)).mul(Fr.of(lateDays)); // exact ρ
    const o = spec({ moneyCents: 5250000, principalCents: 10000000, rho, mu: Fr.of(0), toleranceCents: 2 });
    assert.equal(cv[sub.interestLateDays], String(lateDays));
    assert.ok(devCents(centsOf(cv[sub.interest]), o.interest) <= 0.5 + 1e-6, `interest day ${days}`);
    assert.ok(devCents(centsOf(cv[sub.principalPayment]), o.principal) <= 1 + 1e-6, `principal day ${days}`);
    assert.equal(centsOf(cv[sub.interest]) + centsOf(cv[sub.principalPayment]), 5250000, 'every cent is allocated');
  }
});

test('PDF payoff on the boundary days 6–10 equals the settlement of that amount (same shared calculation)', async () => {
  // The PDF is generated "today" (2026-12-13 in the fake clock); the line fell due 6..10 days earlier.
  for (const days of [6, 7, 8, 9, 10]) {
    const due = addDays('2026-12-13', -days);
    const pdfScenario: PdfScenario = {
      name: 'grace',
      contract: { rate: 10 },
      items: [{ ...noIndex('1', '1 Only', due, 100000), statusLabel: null }],
      subs: {},
    };
    const { w, result } = await runPdf(pdfScenario);
    assert.equal(result.success, true);
    const payoff = result.data!.rows[0].currentBalance!;
    const lateDays = oracleLateDays(due, '2026-12-13');
    assert.equal(payoff, Math.round((100000 + 100000 * (0.1 / 365) * lateDays) * 100) / 100, `PDF payoff day ${days}`);

    // the same world: a receipt of exactly the PDF payoff, dated like the PDF, closes the line
    w.actual = { amount: payoff, amountBeforeVat: undefined, vat: 0, receiptDate: '2026-12-13', indexDate: undefined, category: 'דירה' };
    const res = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
    assert.equal(res.success, true);
    const cv = w.created[0].columnValues;
    assert.equal(cv[sub.remainingPrincipal], '0');
    assert.equal(cv[sub.remainingInterest], '0');
    assert.deepEqual(w.statusUpdates, [{ itemId: '1', status: 'הושלם' }]);
  }
});

test('PDF payoff with an index, interest and a prior partial receipt: a receipt of exactly that amount closes the line', async () => {
  const sc: CustomerScenario = {
    name: 'payoff',
    amount: 60000,
    vat: 0,
    receiptDate: '2026-06-20',
    contract: { rate: 8, baseIndex: 130 },
    items: [{ id: '1', name: '1 First', principal: 100000, due: '2026-01-10' }],
  };
  const w = buildCustomerWorld(sc, fullCbs());
  const first = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  assert.equal(first.success, true);
  const c1 = w.created[0].columnValues;
  assert.equal(c1[sub.remainingInterest], '0');
  assert.ok(Number(c1[sub.remainingPrincipal]) > 0);

  // PDF "today" = 2026-12-13: a different date/index than the first receipt
  const pdf = await withWorld(w, () => buildPaymentStatement('77'));
  assert.equal(pdf.success, true);
  const dueRow = pdf.data!.rows[0];
  const payoff = dueRow.currentBalance!;
  assert.ok(payoff > Number(c1[sub.remainingPrincipal]));

  // exact payoff settles it (receipt dated "today", so the same late days and index period)
  w.actual.amount = payoff;
  w.actual.receiptDate = '2026-12-13';
  const created = w.created.length;
  const res = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  assert.equal(res.success, true);
  const cv = w.created[created].columnValues;
  assert.equal(cv[sub.remainingPrincipal], '0');
  assert.equal(cv[sub.remainingInterest], '0');
  assert.equal(cv[sub.remainingIndexLinkage], '0');
  assert.deepEqual(w.statusUpdates.at(-1), { itemId: '1', status: 'הושלם' });
  assert.equal(cv['numeric_mma01yxr'], undefined, 'no overpayment when paying exactly the payoff');
});

test('two lines: the surplus of a settled line flows to the next; every cent is conserved', async () => {
  const sc: CustomerScenario = {
    name: 'two lines',
    amount: 150000,
    vat: 0,
    receiptDate: '2026-06-20',
    contract: { rate: 8, baseIndex: 130 },
    items: [
      { id: '1', name: '1 First', principal: 100000, due: '2026-01-10' },
      { id: '2', name: '2 Second', principal: 100000, due: '2026-03-10' },
    ],
  };
  const { out } = await runCustomer(sc, fullCbs());
  assert.equal(out.created.length, 2);
  const used = out.created.map((c) => centsOf(c.columnValues[sub.interest]) + centsOf(c.columnValues[sub.indexLinkage]) + centsOf(c.columnValues[sub.principalPayment]));
  assert.equal(used[0] + used[1], 15000000);
  assert.equal(out.created[0].columnValues[sub.remainingPrincipal], '0');
  assert.deepEqual(out.statuses, [{ itemId: '1', status: 'הושלם' }, { itemId: '2', status: 'חלקי' }]);
  // line 2 is settled with the money line 1 left, each line with its own late days
  const second = out.created[1].columnValues;
  const o = spec({
    moneyCents: 15000000 - used[0],
    principalCents: 10000000,
    rho: Fr.of(0.08).div(Fr.of(365)).mul(Fr.of(oracleLateDays('2026-03-10', '2026-06-20'))),
    mu: Fr.of(Number(second[sub.indexationBaseIndex]) > 0 ? (Number(second[sub.currentIndexValue]) - Number(second[sub.indexationBaseIndex])) / Number(second[sub.indexationBaseIndex]) : 0),
    toleranceCents: 2,
  });
  assert.ok(devCents(centsOf(second[sub.interest]), o.interest) <= 1.5);
  assert.ok(devCents(centsOf(second[sub.principalPayment]), o.principal) <= 2);
});

test('VAT: the receipt net (gross ÷ (1 + VAT)) is what settles principal and accrues charges; after-VAT columns follow', async () => {
  // gross 129,800 at 18% = net 110,000; one line, +10% index, no interest: M = 110,000 → principal 100,000, indexation 10,000 (settled)
  const sc: CustomerScenario = {
    name: 'vat',
    amount: 129800,
    vat: 18,
    receiptDate: '2026-12-10',
    contract: { rate: 0, baseIndex: 100 },
    items: [{ id: '1', name: '1 Only', principal: 200000, due: '2026-12-10', interestCharge: 'X' }],
  };
  const w = buildCustomerWorld(sc, new World().cbs);
  w.cbs = fullCbs();
  const currentIndex = (await withWorld(w, async () => createIndexResolver().getConstructionIndexForDate('2026-12-10', 'current'))).value;
  const mu = (currentIndex - 100) / 100;
  const res = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  assert.equal(res.success, true);
  const cv = w.created[0].columnValues;
  const o = spec({ moneyCents: 11000000, principalCents: 20000000, rho: Fr.of(0), mu: Fr.of(mu) });
  assert.ok(devCents(centsOf(cv[sub.indexLinkage]), o.indexation) <= 0.5 + 1e-6);
  assert.ok(devCents(centsOf(cv[sub.principalPayment]), o.principal) <= 1 + 1e-6);
  assert.equal(centsOf(cv[sub.actualReceipt]), 11000000, 'pre-VAT amount allocated = the net receipt');
  assert.equal(centsOf(cv[sub.splitPaymentAfterVat]), 12980000, 'after-VAT presentation = net × 1.18');
});

// ─── 5. Conservation across net and gross (VAT, several lines, overpayments) ─────────────────────────────────

test('conservation with VAT: every net cent received is allocated or reported as overpayment; gross columns stay within rounding', async () => {
  const OVERPAY = 'numeric_mma01yxr';
  for (const net of [150000, 180000, 300000]) {
    const gross = Math.round(net * 1.18 * 100) / 100;
    const sc: CustomerScenario = {
      name: 'vat conservation',
      amount: gross,
      vat: 18,
      receiptDate: '2026-06-20',
      contract: { rate: 8, baseIndex: 130 },
      items: [
        { id: '1', name: '1 First', principal: 100000, due: '2026-01-10' },
        { id: '2', name: '2 Second', principal: 100000, due: '2026-03-10' },
      ],
    };
    const { out } = await runCustomer(sc, fullCbs());
    assert.equal((out.result as { success: boolean }).success, true);
    const subs = out.created.map((c) => c.columnValues);
    const usedNet = subs.reduce((a, cv) => a + centsOf(cv[sub.interest]) + centsOf(cv[sub.indexLinkage]) + centsOf(cv[sub.principalPayment]), 0);
    const overGross = centsOf(subs.at(-1)![OVERPAY] ?? 0);
    const overNet = Math.round((overGross / 1.18)); // the stored overpayment is net surplus × 1.18, rounded
    // net: nothing created, nothing lost (the overpayment is the whole unallocated remainder)
    assert.ok(Math.abs(usedNet + overNet - net * 100) <= 1, `net ${net}: used ${usedNet} + overpayment ${overNet}`);
    // each line's pre-VAT amount equals its allocated parts; its after-VAT presentation is that amount × 1.18
    for (const cv of subs) {
      const used = centsOf(cv[sub.interest]) + centsOf(cv[sub.indexLinkage]) + centsOf(cv[sub.principalPayment]);
      assert.equal(centsOf(cv[sub.actualReceipt]), used);
      assert.ok(Math.abs(centsOf(cv[sub.splitPaymentAfterVat]) - Math.round(used * 1.18)) <= 1);
    }
    // gross: the after-VAT parts add up to the gross receipt within the per-line presentation rounding
    const grossParts = subs.reduce((a, cv) => a + centsOf(cv[sub.splitPaymentAfterVat]), 0) + overGross;
    assert.ok(Math.abs(grossParts - Math.round(gross * 100)) <= subs.length + 2, `gross ${gross}: parts ${grossParts}`);
    if (net === 300000) assert.ok(overGross > 0, 'the third case really has an overpayment');
  }
});

test('PDF payoff with VAT: a gross receipt equal to the PDF payoff (same date, index, rate, VAT) closes the line', async () => {
  for (const vat of [17, 18]) {
    const sc: CustomerScenario = {
      name: 'vat payoff',
      amount: Math.round(60000 * (1 + vat / 100) * 100) / 100,
      vat,
      receiptDate: '2026-06-20',
      contract: { rate: 8, baseIndex: 130 },
      items: [{ id: '1', name: '1 First', principal: 100000, due: '2026-01-10' }],
    };
    const w = buildCustomerWorld(sc, fullCbs());
    assert.equal((await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }))).success, true);

    const pdf = await withWorld(w, () => buildPaymentStatement('77'));
    const payoffGross = pdf.data!.rows[0].currentBalance!; // after VAT, as printed on the statement
    w.actual.amount = payoffGross; // the customer pays exactly the printed amount
    w.actual.receiptDate = '2026-12-13'; // the PDF date
    const before = w.created.length;
    assert.equal((await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }))).success, true);
    const cv = w.created[before].columnValues;
    assert.deepEqual([cv[sub.remainingPrincipal], cv[sub.remainingInterest], cv[sub.remainingIndexLinkage]], ['0', '0', '0'], `vat ${vat}`);
    assert.deepEqual(w.statusUpdates.at(-1), { itemId: '1', status: 'הושלם' });
    assert.equal(cv['numeric_mma01yxr'], undefined, 'no overpayment: the payoff is matched exactly');
  }
});

test('PDF payoff and settlement run the same function: a settlement receiving unbounded money reproduces the PDF row', async () => {
  const sc: CustomerScenario = {
    name: 'same logic',
    amount: 60000,
    vat: 0,
    receiptDate: '2026-06-20',
    contract: { rate: 8, baseIndex: 130 },
    items: [{ id: '1', name: '1 First', principal: 100000, due: '2026-01-10' }],
  };
  const w = buildCustomerWorld(sc, fullCbs());
  await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  const pdf = await withWorld(w, () => buildPaymentStatement('77'));
  const rem = pdf.data!.rows[0].receipts.find((r) => r.isRemainder)!;
  // settle with 10× the payoff: the line is cleared with exactly the charges the PDF printed
  w.actual.amount = pdf.data!.rows[0].currentBalance! * 10;
  w.actual.receiptDate = '2026-12-13';
  const before = w.created.length;
  await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
  const cv = w.created[before].columnValues;
  assert.equal(Number(cv[sub.interest]), rem.interestPaid);
  assert.equal(Number(cv[sub.indexLinkage]), rem.indexationPaid);
  assert.equal(Number(cv[sub.remainingPrincipalBeforePayment]) + Number(cv[sub.interest]) + Number(cv[sub.indexLinkage]), pdf.data!.rows[0].currentBalance);
});

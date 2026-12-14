/**
 * Offline tests for the informational overpayment column (numeric_mma01yxr).
 * Monday is replaced by a stateful in-memory fake behind globalThis.fetch — no network, no .env.
 * Run: npm test
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.MONDAY_API_TOKEN = 'offline-test-token'; // dummy; fetch is faked below

import { applyPayment, createSubitemPayload, vatGrossMultiplier } from '../src/services/paymentAllocation';
import { ACTUAL_PAYMENTS, CONTRACTUAL_PAYMENTS, CONTRACTS_BOARD } from '../src/config/config';

const OVERPAY_COL = 'numeric_mma01yxr';
const sub = CONTRACTUAL_PAYMENTS.subitems;
const items = CONTRACTUAL_PAYMENTS.items;
const ap = ACTUAL_PAYMENTS.columns;

type FakeItem = { id: string; name: string; principal: number; due: string };
type FakeSub = { name: string; created_at: string; cols: Record<string, string> };
type Created = { parentId: string; columnValues: Record<string, unknown> };

let contractualItems: FakeItem[] = [];
let subitemsByParent: Map<string, FakeSub[]>;
let created: Created[];
let statusUpdates: Array<{ itemId: string; status: string }>;
let requestCount: number;
let actualPayment: { amount: number; vat: number };
let clock: number;
let contract = { rate: 10, baseIndex: 100, currentIndex: 110 };
let category: 'דירה' | 'רישום זכויות';

const realFetch = globalThis.fetch;
const origWarn = console.warn;
const origLog = console.log;

function grossOf(p: { amount: number; vat: number }): number {
  return Math.round(p.amount * vatGrossMultiplier(p.vat) * 100) / 100;
}

function respond(data: unknown): Response {
  return new Response(JSON.stringify({ data }), { status: 200 });
}

function fakeMonday(body: { query: string; variables?: Record<string, any> }): Response {
  const { query, variables = {} } = body;
  requestCount++;

  if (query.includes('GetActualPayment')) {
    return respond({
      items: [
        {
          id: '900',
          name: 'Receipt 900',
          column_values: [
            // `actualPayment.amount` in this suite is the NET (pre-VAT) amount being allocated. The board holds the
            // gross (the user input), so the fake grosses it up; the settlement must derive the net again itself.
            { id: ap.receiptAmount, value: JSON.stringify(String(grossOf(actualPayment))), type: 'numbers' },
            // A deliberately stale calculated net: it must never be used by the settlement.
            { id: 'numeric_mm2bfks3', value: JSON.stringify(String(actualPayment.amount + 999)), type: 'numbers' },
            { id: ap.receiptDate, value: JSON.stringify({ date: '2026-03-01' }), type: 'date' },
            { id: ap.contracts, value: null, type: 'board_relation', linked_item_ids: ['77'] },
            { id: ap.paymentCategory, value: null, type: 'status', label: category },
            { id: ap.vatPercent, value: JSON.stringify(String(actualPayment.vat)), type: 'numbers' },
          ],
        },
      ],
    });
  }

  if (query.includes('GetContractualItems')) {
    return respond({
      boards: [
        {
          items_page: {
            cursor: null,
            items: contractualItems.map((i) => ({
              id: i.id,
              name: i.name,
              column_values: [
                { id: items.contractLink, value: null, linked_item_ids: ['77'] },
                { id: items.contractualDueDate, value: JSON.stringify({ date: i.due }) },
                { id: items.indexLinkedStatus, value: null, label: category === 'דירה' ? 'V' : 'X' },
                { id: items.interestChargeStatus, value: null, label: category === 'דירה' ? 'V' : 'X' },
                { id: items.paymentCategory, value: null, label: category },
                { id: items.legacyPrincipalBeforeVat, value: JSON.stringify(String(i.principal)) },
              ],
            })),
          },
        },
      ],
    });
  }

  if (query.includes('GetSubitems')) {
    const subs = subitemsByParent.get(String(variables.parentId)) ?? [];
    return respond({
      items: [
        {
          subitems: subs.map((s) => ({
            name: s.name,
            created_at: s.created_at,
            column_values: [
              { id: sub.remainingPrincipal, value: JSON.stringify(s.cols[sub.remainingPrincipal]) },
              { id: sub.remainingInterest, value: JSON.stringify(s.cols[sub.remainingInterest]) },
              { id: sub.remainingIndexLinkage, value: JSON.stringify(s.cols[sub.remainingIndexLinkage]) },
              { id: sub.paymentCategory, value: null, label: category },
            ],
          })),
        },
      ],
    });
  }

  if (query.includes('GetContract')) {
    return respond({
      items: [
        {
          id: '77',
          column_values: [
            { id: CONTRACTS_BOARD.columns.interestRatePercent, value: JSON.stringify(String(contract.rate)) },
            { id: CONTRACTS_BOARD.columns.baseIndex, value: JSON.stringify(String(contract.baseIndex)) },
          ],
        },
      ],
    });
  }

  // Persisting the resolved base index on the contract (first indexed settlement): column empty, write accepted.
  if (query.includes('GetContractBaseIndex')) {
    return respond({ items: [{ column_values: [{ id: CONTRACTS_BOARD.columns.resolvedBaseIndex, value: null }] }] });
  }
  if (query.includes('PersistContractBaseIndex')) {
    return respond({ change_multiple_column_values: { id: '77' } });
  }

  if (query.includes('CreateSubitem')) {
    const parentId = String(variables.parentId);
    const columnValues = JSON.parse(variables.columnValues as string) as Record<string, unknown>;
    created.push({ parentId, columnValues });
    const list = subitemsByParent.get(parentId) ?? [];
    list.push({
      name: String(variables.itemName),
      created_at: new Date(Date.UTC(2026, 2, 1, 0, 0, ++clock)).toISOString(),
      cols: {
        [sub.remainingPrincipal]: String(columnValues[sub.remainingPrincipal]),
        [sub.remainingInterest]: String(columnValues[sub.remainingInterest]),
        [sub.remainingIndexLinkage]: String(columnValues[sub.remainingIndexLinkage]),
      },
    });
    subitemsByParent.set(parentId, list);
    return respond({ create_subitem: { id: `sub-${created.length}` } });
  }

  if (query.includes('UpdateContractualPaymentStatus')) {
    const cv = JSON.parse(variables.columnValues as string);
    statusUpdates.push({ itemId: String(variables.itemId), status: cv[items.paymentStatus].label });
    return respond({ change_multiple_column_values: { id: String(variables.itemId) } });
  }

  throw new Error(`Unexpected monday query in offline test: ${query.slice(0, 80)}`);
}

beforeEach(() => {
  contractualItems = [];
  subitemsByParent = new Map();
  created = [];
  statusUpdates = [];
  requestCount = 0;
  clock = 0;
  category = 'רישום זכויות';
  actualPayment = { amount: 0, vat: 0 };
  console.warn = () => {};
  console.log = () => {};
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    // The public CBS price API, serving the single index month (01-2026) these scenarios use.
    if (String(url).includes('api.cbs.gov.il')) {
      return new Response(
        JSON.stringify({
          month: [
            {
              code: 200010,
              name: 'construction',
              date: [{ year: 2026, month: 1, currBase: { baseDesc: '2011 יולי', value: contract.currentIndex }, prevBase: null }],
            },
          ],
          paging: { total_items: 1, page_size: 1000, current_page: 1, last_page: 1 },
        }),
        { status: 200 }
      );
    }
    return fakeMonday(JSON.parse(String(init?.body)));
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = origWarn;
  console.log = origLog;
});

const item = (id: string, name: string, principal: number, due: string): FakeItem => ({ id, name, principal, due });

test('full settlement with overpayment: written (VAT-inclusive) on the single subitem; balance stays 0', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1300, vat: 18 };

  const res = await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(res.success, true);
  assert.equal(res.subitemsCreated, 1);
  const cv = created[0].columnValues;
  assert.equal(cv[sub.principalPayment], '1000');
  assert.equal(cv[sub.remainingPrincipal], '0'); // closing principal is 0, not negative
  assert.equal(cv[OVERPAY_COL], '354'); // (1300 - 1000) * 1.18
  assert.deepEqual(statusUpdates, [{ itemId: '1', status: 'הושלם' }]);
});

test('VAT conversion: fraction (0.18) and percent (18) both gross up; zero VAT leaves the amount as is', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1100, vat: 0.18 };
  await applyPayment({ actualPaymentItemId: '900' });
  assert.equal(created[0].columnValues[OVERPAY_COL], '118'); // 100 * 1.18

  created = [];
  subitemsByParent = new Map();
  actualPayment = { amount: 1100, vat: 0 };
  await applyPayment({ actualPaymentItemId: '900' });
  assert.equal(created[0].columnValues[OVERPAY_COL], '100');
});

test('exact settlement: column is absent (not 0)', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1000, vat: 18 };

  await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(created.length, 1);
  assert.equal(OVERPAY_COL in created[0].columnValues, false);
  assert.equal(created[0].columnValues[sub.remainingPrincipal], '0');
  assert.deepEqual(statusUpdates, [{ itemId: '1', status: 'הושלם' }]);
});

test('partial settlement: column is absent and status stays partial', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 400, vat: 18 };

  await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(OVERPAY_COL in created[0].columnValues, false);
  assert.equal(created[0].columnValues[sub.remainingPrincipal], '600');
  assert.deepEqual(statusUpdates, [{ itemId: '1', status: 'חלקי' }]);
});

test('allocation across several items: overpayment only on the final subitem of this receipt', async () => {
  contractualItems = [
    item('1', '1 First', 500, '2026-01-10'),
    item('2', '2 Second', 300, '2026-02-10'),
    item('3', '3 Third', 200, '2026-03-10'),
  ];
  actualPayment = { amount: 1100, vat: 0 };

  const res = await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(res.subitemsCreated, 3);
  assert.deepEqual(created.map((c) => c.parentId), ['1', '2', '3']);
  assert.equal(OVERPAY_COL in created[0].columnValues, false);
  assert.equal(OVERPAY_COL in created[1].columnValues, false);
  assert.equal(created[2].columnValues[OVERPAY_COL], '100');
  for (const c of created) assert.equal(c.columnValues[sub.remainingPrincipal], '0');
});

test('allocation across several items, ends mid-way: no overpayment, later items untouched', async () => {
  contractualItems = [
    item('1', '1 First', 500, '2026-01-10'),
    item('2', '2 Second', 300, '2026-02-10'),
    item('3', '3 Third', 200, '2026-03-10'),
  ];
  actualPayment = { amount: 600, vat: 18 };

  const res = await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(res.subitemsCreated, 2);
  assert.equal(created.every((c) => !(OVERPAY_COL in c.columnValues)), true);
  assert.equal(created[1].columnValues[sub.remainingPrincipal], '200');
  assert.deepEqual(statusUpdates.map((s) => s.status), ['הושלם', 'חלקי']);
});

test('early termination with an outstanding balance: no overpayment even when later items stay open', async () => {
  // Money runs out before the last item is reached: the loop ends with open balances, nothing unallocated.
  contractualItems = [item('1', '1 First', 800, '2026-01-10'), item('2', '2 Second', 800, '2026-02-10')];
  actualPayment = { amount: 800, vat: 18 };

  await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(created.length, 1);
  assert.equal(OVERPAY_COL in created[0].columnValues, false);
  assert.equal(subitemsByParent.has('2'), false);
});

test('receipt after full settlement: no subitem, no status change, existing subitems untouched (log only)', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1000, vat: 0 };
  await applyPayment({ actualPaymentItemId: '900' });
  assert.equal(created.length, 1);
  const subsBefore = JSON.stringify(subitemsByParent.get('1'));

  // Second receipt: everything is already settled.
  created = [];
  statusUpdates = [];
  actualPayment = { amount: 250, vat: 18 };
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args); };

  const res = await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(res.success, true);
  assert.equal(res.subitemsCreated, 0);
  assert.equal(created.length, 0);
  assert.equal(statusUpdates.length, 0);
  assert.equal(JSON.stringify(subitemsByParent.get('1')), subsBefore);
  const logged = warnings.find((w) => w[1] === 'Payment amount exceeded all contractual items');
  assert.ok(logged, 'overpayment must still be logged');
  assert.equal((logged![2] as any).unallocated, 250);
  assert.equal((logged![2] as any).recordedOnSubitem, false);
});

test('a later receipt never builds on a stored overpayment: balances come only from the remaining* columns', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1300, vat: 18 };
  await applyPayment({ actualPaymentItemId: '900' });
  assert.equal(created[0].columnValues[OVERPAY_COL], '354');

  // The fake monday only returns the three remaining* columns for subitems; if the backend queried
  // the overpayment column the request below would reveal it.
  const seen: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    seen.push(String(JSON.parse(String(init?.body)).query));
    return inner(url as string, init);
  }) as typeof fetch;
  created = [];
  actualPayment = { amount: 50, vat: 0 };
  await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(seen.some((q) => q.includes(OVERPAY_COL)), false);
});

test('no additional API calls: request count is identical with and without an overpayment', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1000, vat: 0 };
  await applyPayment({ actualPaymentItemId: '900' });
  const exact = requestCount;

  requestCount = 0;
  subitemsByParent = new Map();
  actualPayment = { amount: 1500, vat: 18 };
  await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(requestCount, exact);
});

test('createSubitemPayload: column only when overpayment > 0', () => {
  const allocation = {
    principalPaid: 100, interestPaid: 0, indexationPaid: 0,
    remainingPrincipal: 0, remainingInterest: 0, remainingIndexation: 0, amountUsed: 100,
  };
  const before = {
    remainingPrincipalBefore: 100, remainingInterestBefore: 0, remainingIndexationBefore: 0,
    interestLateDays: 0, indexChangePercent: 0, currentIndexValue: 0, indexationBaseIndex: 0, currentIndexPeriod: null,
  };
  const args = ['2026-03-01', allocation, before, 'n', '1', 100, false, 'דירה', 0] as const;

  assert.equal(OVERPAY_COL in createSubitemPayload(...args).columnValues, false);
  assert.equal(OVERPAY_COL in createSubitemPayload(...args, 0).columnValues, false);
  assert.equal(createSubitemPayload(...args, 12.5).columnValues[OVERPAY_COL], '12.5');
});

// ─── Regular apartment payments (interest + indexation) ──────────────────────
// Payment 2026-03-01 vs due 2026-01-10 → 50 late days (past the 7-day grace); a day <15 uses index period 01-2026.
// Principal 1,000 at 10%/yr: interest = 1000 × (0.10 / 365) × 50 = 13.70; indexation = 1000 × (110/100 − 1) = 100.
// Fully settling the item therefore takes 1,113.70 pre-VAT.

test('apartment: full settlement with interest and indexation records the exact VAT-inclusive excess', async () => {
  category = 'דירה';
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1300, vat: 18 };

  const res = await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(res.subitemsCreated, 1);
  const cv = created[0].columnValues;
  assert.equal(cv[sub.interestLateDays], '50');
  assert.equal(cv[sub.interest], '13.7');
  assert.equal(cv[sub.indexLinkage], '100');
  assert.equal(cv[sub.principalPayment], '1000');
  assert.equal(cv[sub.remainingPrincipal], '0');
  assert.equal(cv[sub.remainingInterest], '0');
  assert.equal(cv[sub.remainingIndexLinkage], '0');
  // excess pre-VAT = 1300 − (13.70 + 100 + 1000) = 186.30; × 1.18 = 219.834 → 219.83
  assert.equal(cv[OVERPAY_COL], '219.83');
  assert.deepEqual(statusUpdates, [{ itemId: '1', status: 'הושלם' }]);
});

test('apartment: exact settlement including interest and indexation records no overpayment', async () => {
  category = 'דירה';
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  // VAT 0: 1,113.70 has no exact gross at 18% in cents (1,314.17 / 1.18 = 1,113.71), so the exactness is tested at 0%.
  actualPayment = { amount: 1113.7, vat: 0 };

  await applyPayment({ actualPaymentItemId: '900' });

  const cv = created[0].columnValues;
  assert.equal(cv[sub.remainingPrincipal], '0');
  assert.equal(OVERPAY_COL in cv, false);
  assert.deepEqual(statusUpdates, [{ itemId: '1', status: 'הושלם' }]);
});

test('apartment: payment that does not cover interest + indexation + principal records no overpayment', async () => {
  category = 'דירה';
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1100, vat: 0 };

  await applyPayment({ actualPaymentItemId: '900' });

  const cv = created[0].columnValues;
  assert.equal(OVERPAY_COL in cv, false);
  // Charges accrue on the nominal principal actually settled: ρ = 0.10/365 × 50 days = 0.0136986, μ = 0.10,
  // M = 1,100 → principal = 1,100 / 1.1136986 = 987.70, interest 13.53, indexation 98.77 (independent hand derivation;
  // the old "interest 13.70 and indexation 100 first on the whole principal" left 13.70 instead).
  assert.equal(cv[sub.interest], '13.53');
  assert.equal(cv[sub.indexLinkage], '98.77');
  assert.equal(cv[sub.principalPayment], '987.7');
  assert.equal(cv[sub.remainingPrincipal], '12.3');
  assert.deepEqual(statusUpdates, [{ itemId: '1', status: 'חלקי' }]);
});

test('apartment: across several items, excess only on the final subitem', async () => {
  category = 'דירה';
  contractualItems = [item('1', '1 First', 500, '2026-01-10'), item('2', '2 Second', 500, '2026-01-10')];
  actualPayment = { amount: 2000, vat: 0 };

  const res = await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(res.subitemsCreated, 2);
  assert.equal(OVERPAY_COL in created[0].columnValues, false);
  const paidSecond = ['interest', 'indexLinkage', 'principalPayment']
    .map((k) => Number(created[1].columnValues[(sub as Record<string, string>)[k]]))
    .reduce((a, b) => a + b, 0);
  const paidFirst = ['interest', 'indexLinkage', 'principalPayment']
    .map((k) => Number(created[0].columnValues[(sub as Record<string, string>)[k]]))
    .reduce((a, b) => a + b, 0);
  const expected = Math.round((2000 - paidFirst - paidSecond) * 100) / 100;
  assert.ok(expected > 0);
  assert.equal(created[1].columnValues[OVERPAY_COL], String(expected));
});

// ─── Diagnostics log ─────────────────────────────────────────────────────────

function captureDiagnostics(): { lines: string[] } {
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    const text = args.map(String).join(' ');
    if (text.includes('OVERPAYMENT_DIAGNOSTICS')) lines.push(text);
  };
  return { lines };
}

function parseDiagnostics(line: string): Record<string, unknown> {
  const json = line.slice(line.indexOf('OVERPAYMENT_DIAGNOSTICS ') + 'OVERPAYMENT_DIAGNOSTICS '.length);
  assert.equal(json.includes('\n'), false, 'must be a single line');
  return JSON.parse(json);
}

test('diagnostics: one single-line JSON log with all fields when an overpayment is recorded', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1300, vat: 18 };
  const { lines } = captureDiagnostics();

  await applyPayment({ actualPaymentItemId: '900' });

  assert.equal(lines.length, 1);
  assert.deepEqual(parseDiagnostics(lines[0]), {
    actualPaymentItemId: '900',
    originalReceiptAmountInclVat: 1534, // gross of the 1,300 net at 18%
    receiptAmountBeforeVat: 1300,
    vatPercent: 18,
    totalAllocatedBeforeVat: 1000,
    remainingToAllocate: 300,
    stoppedWithOpenItems: false,
    pendingSubitems: 1,
    finalAllocationStatus: 'הושלם',
    finalRemainingPrincipal: 0,
    finalRemainingInterest: 0,
    finalRemainingIndexation: 0,
    overpaymentAfterVat: 354,
    overpaymentIncludedInPayload: true,
  });
  assert.equal(created[0].columnValues[OVERPAY_COL], '354');
});

test('diagnostics: logged even without an overpayment, and when nothing is allocated', async () => {
  contractualItems = [item('1', '1 Payment', 1000, '2026-01-10')];
  actualPayment = { amount: 1000, vat: 0 };
  let cap = captureDiagnostics();
  await applyPayment({ actualPaymentItemId: '900' });
  assert.equal(cap.lines.length, 1);
  let d = parseDiagnostics(cap.lines[0]);
  assert.equal(d.remainingToAllocate, 0);
  assert.equal(d.overpaymentAfterVat, 0);
  assert.equal(d.overpaymentIncludedInPayload, false);

  // Receipt after full settlement: no pending subitem.
  actualPayment = { amount: 250, vat: 18 };
  cap = captureDiagnostics();
  await applyPayment({ actualPaymentItemId: '900' });
  d = parseDiagnostics(cap.lines[0]);
  assert.equal(d.pendingSubitems, 0);
  assert.equal(d.finalAllocationStatus, null);
  assert.equal(d.finalRemainingPrincipal, null);
  assert.equal(d.remainingToAllocate, 250);
  assert.equal(d.overpaymentAfterVat, 0);
  assert.equal(d.overpaymentIncludedInPayload, false);
});

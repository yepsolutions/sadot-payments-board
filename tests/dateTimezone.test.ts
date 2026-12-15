/**
 * Calendar dates and the index-period rule must not depend on the server's timezone.
 * Each case runs under several timezones (set in-process via process.env.TZ and ALWAYS restored), with expected
 * values computed from the date digits only — never with the Date object. Covers: subitem names (written by the
 * settlement), their reading by the PDF, PDF date formatting, index-period selection (financial) and late days.
 * monday + CBS are in-memory fakes. Run: npm test
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { CbsFake, World } from './helpers/world';
import { withWorld } from './helpers/scenarios';
import { applyPayment } from '../src/services/paymentAllocation';
import { buildPaymentStatement } from '../src/services/paymentStatement';
import { createIndexResolver, getIndexPeriodForPaymentDate } from '../src/services/indexResolver';
import { formatDateHe } from '../src/services/pdfStatementFormatters';

const ORIGINAL_TZ = process.env.TZ;
after(() => restoreTz());

function restoreTz(): void {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
}

/** UTC, ahead of UTC (winter/summer offsets), far ahead, behind UTC, far behind. */
const ZONES = ['UTC', 'Asia/Jerusalem', 'Pacific/Auckland', 'Pacific/Kiritimati', 'America/New_York', 'Pacific/Pago_Pago'];

async function inEachZone(fn: (tz: string) => void | Promise<void>): Promise<void> {
  try {
    for (const tz of ZONES) {
      process.env.TZ = tz;
      await fn(tz);
    }
  } finally {
    restoreTz();
  }
}

// ─── expected values from the digits only ─────────────────────────────────────────────────────────────────────
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const HE_MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const parts = (iso: string) => ({ y: +iso.slice(0, 4), m: +iso.slice(5, 7), d: +iso.slice(8, 10) });
const nameOf = (iso: string) => { const { y, m, d } = parts(iso); return `${MON[m - 1]} ${d}, ${y}`; };
const heOf = (iso: string) => { const { y, m, d } = parts(iso); return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`; };
/** The 15th rule on digits: before the 15th → two months back, otherwise one month back. */
const periodOf = (iso: string) => {
  const { y, m, d } = parts(iso);
  let tm = d < 15 ? m - 2 : m - 1, ty = y;
  while (tm < 1) { tm += 12; ty--; }
  return `${String(tm).padStart(2, '0')}-${ty}`;
};
const heLabelOf = (period: string) => `${HE_MONTHS[+period.slice(0, 2) - 1]} ${period.slice(3)}`;

function allDays2026(): string[] {
  const out: string[] = [];
  const dim = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  for (let m = 1; m <= 12; m++) for (let d = 1; d <= dim[m - 1]; d++) out.push(`2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  return out;
}

// ─── pure functions: every day of 2026 in every zone ──────────────────────────────────────────────────────────

test('getIndexPeriodForPaymentDate: the 15th rule is independent of the server timezone (every day of 2026)', async () => {
  await inEachZone((tz) => {
    for (const d of allDays2026()) assert.equal(getIndexPeriodForPaymentDate(d), periodOf(d), `${tz} ${d}`);
  });
});

test('formatDateHe: an ISO date prints its own calendar day in every timezone (every day of 2026)', async () => {
  await inEachZone((tz) => {
    for (const d of allDays2026()) assert.equal(formatDateHe(d), heOf(d), `${tz} ${d}`);
  });
});

test('formatDateHe: other supported inputs are unchanged (dd/mm/yyyy passes through, text is --, blank is --)', async () => {
  await inEachZone(() => {
    assert.equal(formatDateHe('14/12/2025'), '14/12/2025');
    assert.equal(formatDateHe(''), '--');
    assert.equal(formatDateHe(null), '--');
    assert.equal(formatDateHe('not a date'), '--');
  });
});

// ─── settlement → subitem name → PDF, in every zone ───────────────────────────────────────────────────────────

/** boundary days: 14th/15th in winter and summer, year end, DST changes in Israel and New York, month starts */
const SAMPLE_DAYS = [
  '2026-03-08', '2026-03-14', '2026-03-15', '2026-03-27', '2026-04-14', '2026-04-15', '2026-07-14', '2026-07-15',
  '2026-10-25', '2026-11-01', '2026-11-14', '2026-11-15', '2026-12-01', '2026-12-14', '2026-12-15', '2026-12-31',
];

function worldFor(receiptDate: string): World {
  const w = new World();
  w.actual = { amount: 1000, amountBeforeVat: undefined, vat: 0, receiptDate, indexDate: undefined, category: 'דירה' };
  w.contract = { rate: 10, baseIndex: 100 };
  w.items = [{ id: '1', name: '1 P', principal: 100000, due: '2026-01-10', indexLinked: 'V', interestCharge: 'V' }];
  const records = [];
  for (let i = 24; i >= 1; i--) {
    const y = 2025 + Math.floor((i - 1) / 12), m = ((i - 1) % 12) + 1;
    records.push({ year: y, month: m, currBase: { baseDesc: '2011 יולי', value: 100 + i }, prevBase: null });
  }
  w.cbs = new CbsFake().add({ code: 200010, name: 'construction input', records });
  return w;
}
/** the (unique) index value the fake publishes for a period MM-YYYY */
const indexValueOf = (period: string) => 100 + ((+period.slice(3) - 2025) * 12 + +period.slice(0, 2));

test('settlement + PDF in every timezone: subitem name, index period (financial), PDF receipt date and labels', async () => {
  await inEachZone(async (tz) => {
    for (const day of SAMPLE_DAYS) {
      const w = worldFor(day);
      const res = await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
      assert.equal(res.success, true, `${tz} ${day}`);
      const cv = w.created[0].columnValues as Record<string, string>;

      // written name keeps the calendar day
      assert.equal(w.created[0].name, nameOf(day), `${tz} ${day}: subitem name`);
      // index period selection (financial): stored period AND the index value used
      assert.equal(cv['text_mma1dp0r'], periodOf(day), `${tz} ${day}: stored period`);
      assert.equal(Number(cv['numeric_mm2b6jvk']), indexValueOf(periodOf(day)), `${tz} ${day}: index value used`);

      // historical subitem (recorded before the stored-period column): the PDF falls back to the date-derived label
      for (const list of w.subitemsByParent.values()) for (const s of list) delete s.cols['text_mma1dp0r'];
      const pdf = await withWorld(w, () => buildPaymentStatement('77'));
      assert.equal(pdf.success, true, `${tz} ${day}`);
      const receipt = pdf.data!.rows[0].receipts[0];
      assert.equal(receipt.receiptDate, day, `${tz} ${day}: PDF receipt date`);
      assert.equal(formatDateHe(receipt.receiptDate), heOf(day), `${tz} ${day}: PDF date as printed`);
      assert.equal(receipt.indexMonth, heLabelOf(periodOf(day)), `${tz} ${day}: fallback index-month label`);
    }
  });
});

test('PDF reads historical subitem names in every supported form without a timezone shift', async () => {
  await inEachZone(async (tz) => {
    for (const [name, iso] of [
      ['Mar 5, 2026', '2026-03-05'], // the form the settlement writes
      ['Dec 14, 2026', '2026-12-14'],
      ['  Dec 14, 2026  ', '2026-12-14'], // surrounding blanks
      ['March 5, 2026', '2026-03-05'], // long month name
      ['2026-03-05', '2026-03-05'], // an ISO name typed by hand
    ] as const) {
      const w = worldFor('2026-03-05');
      await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
      for (const list of w.subitemsByParent.values()) for (const s of list) s.name = name;
      const pdf = await withWorld(w, () => buildPaymentStatement('77'));
      assert.equal(pdf.data!.rows[0].receipts[0].receiptDate, iso, `${tz} "${name}"`);
    }
  });
});

// ─── CBS fallback to the latest published period: unchanged, in every timezone ─────────────────────────────────

/** Series 01-2025 … `lastPublished` (YYYY-MM), contiguous like the real API; value = 100 + month number since 2025-01. */
function seriesUpTo(lastPublished: string): CbsFake {
  const last = (+lastPublished.slice(0, 4) - 2025) * 12 + +lastPublished.slice(5, 7);
  const records = [];
  for (let i = last; i >= 1; i--) {
    records.push({ year: 2025 + Math.floor((i - 1) / 12), month: ((i - 1) % 12) + 1, currBase: { baseDesc: '2011 יולי', value: 100 + i }, prevBase: null });
  }
  return new CbsFake().add({ code: 200010, name: 'construction input', records });
}

test('unpublished period: the latest published period at or before it is used, with no lookback limit — in every timezone', async () => {
  // [receipt date, newest published month, expected requested period, expected period actually resolved]
  const cases: Array<[string, string, string, string]> = [
    ['2026-12-15', '2026-10', '11-2026', '10-2026'], // November not published on Dec 15 → October (the reported case)
    ['2026-12-14', '2026-10', '10-2026', '10-2026'], // exists
    ['2026-12-15', '2026-11', '11-2026', '11-2026'], // November published → November
    ['2027-03-20', '2026-10', '02-2027', '10-2026'], // four months unpublished → still October (no maximum gap)
    ['2026-12-15', '2026-12', '11-2026', '11-2026'], // a LATER period is published: never used, November is exact
    ['2026-07-15', '2026-04', '06-2026', '04-2026'], // summer date
  ];
  await inEachZone(async (tz) => {
    for (const [day, newest, requested, resolved] of cases) {
      assert.equal(periodOf(day), requested);
      // 1. the resolver itself
      const w = worldFor(day);
      w.cbs = seriesUpTo(newest);
      const r = await withWorld(w, async () => createIndexResolver().getConstructionIndexForDate(day, 'current'));
      assert.equal(r.period, resolved, `${tz} ${day} (newest ${newest}): resolved period`);
      assert.equal(r.value, indexValueOf(resolved), `${tz} ${day}: resolved value`);
      // 2. a real settlement stores exactly that period and uses exactly that index value
      const w2 = worldFor(day);
      w2.cbs = seriesUpTo(newest);
      const res = await withWorld(w2, () => applyPayment({ actualPaymentItemId: '900' }));
      assert.equal(res.success, true, `${tz} ${day}`);
      const cv = w2.created[0].columnValues as Record<string, string>;
      assert.equal(cv['text_mma1dp0r'], resolved, `${tz} ${day}: stored period`);
      assert.equal(Number(cv['numeric_mm2b6jvk']), indexValueOf(resolved), `${tz} ${day}: index used`);
    }
  });
});

test('a requested period older than the start of the published series is still refused (no invented index)', async () => {
  await inEachZone(async (tz) => {
    const w = worldFor('2025-02-20'); // requests 01-2025 … series starts 01-2025 → exists
    w.cbs = seriesUpTo('2026-10');
    const ok = await withWorld(w, async () => createIndexResolver().getConstructionIndexForDate('2025-02-20', 'current'));
    assert.equal(ok.period, '01-2025', tz); // 20 Feb → January, the first published month
    await assert.rejects(
      withWorld(w, async () => createIndexResolver().getConstructionIndexForDate('2025-02-10', 'current')), // requests 12-2024
      /index/i,
      `${tz}: before the series start`
    );
  });
});

// ─── guards: things that must NOT depend on the timezone and must not change ────────────────────────────────────

test('guard: late days (7-day grace cliff) are identical in every timezone, also across DST changes', async () => {
  const cases: Array<[string, string, string]> = [
    ['2026-03-20', '2026-03-26', '0'], // 6 days
    ['2026-03-20', '2026-03-27', '0'], // 7 days (Israel spring-forward day)
    ['2026-03-20', '2026-03-28', '8'], // 8 days: all days charged
    ['2026-10-19', '2026-10-27', '8'], // across Israel's autumn change
    ['2026-10-26', '2026-11-04', '9'], // across New York's autumn change
    ['2026-03-01', '2026-03-11', '10'],
  ];
  await inEachZone(async (tz) => {
    for (const [due, paid, days] of cases) {
      const w = worldFor(paid);
      w.items[0].due = due;
      await withWorld(w, () => applyPayment({ actualPaymentItemId: '900' }));
      assert.equal((w.created[0].columnValues as Record<string, string>)['numeric_mm1snkkb'], days, `${tz} ${due}→${paid}`);
    }
  });
});

test('guard: the timezone is restored after the zone loop', async () => {
  await inEachZone(() => undefined);
  assert.equal(process.env.TZ, ORIGINAL_TZ);
});

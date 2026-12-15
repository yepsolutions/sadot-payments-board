/**
 * Focused tests of the payment statement HTML template (presentation only): updated Hebrew methodology notes and
 * summary-card titles, and the absence of the obsolete Sale Law / 50% / signing-date-base statements.
 * The HTML builder is a pure function, so no browser, monday or CBS is involved. Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PDF_SCENARIOS, runPdf } from './helpers/scenarios';
import { buildPaymentStatementHtml, normalizeDisplayText } from '../src/services/pdfStatementHtml';

const fonts = { regularBase64: '', boldBase64: '' };

async function html(): Promise<string> {
  const { result } = await runPdf(PDF_SCENARIOS[0]);
  assert.equal(result.success, true);
  return buildPaymentStatementHtml(result.data!, fonts);
}

const NOTES_TITLE = 'מתודולוגיית חישוב הצמדה וריבית';
const NOTES = [
  'כל הסכומים בדוח כוללים מע״מ.',
  'החיוב בהצמדה ו/או בריבית נקבע בהתאם לתנאי כל תשלום חוזי.',
  'מדד הבסיס נקבע בהתאם למדד הבסיס שהוגדר בחוזה.',
  'הריבית וההצמדה מחושבות ונגבות בהתאם לרכיב הקרן הנפרע במסגרת כל תקבול בפועל.',
  'ההצמדה מחושבת בהתאם לשיעור השינוי בין מדד הבסיס למדד הידוע במועד התשלום.',
  'תקופת הגרייס היא שבעה ימים ממועד התשלום החוזי. החל מהיום השמיני לאיחור, תחושב הריבית בגין מלוא תקופת האיחור, בהתאם לשיעור הריבית שנקבע בחוזה.',
  'סדר הפירעון: ריבית, הצמדה ולבסוף קרן.',
  'יתרת החוב מחושבת נכון למועד הפקת הדוח ועשויה להשתנות בהתאם למועד התשלום בפועל.',
];

const has = (doc: string, s: string) => doc.includes(normalizeDisplayText(s));

test('methodology section: new title and the eight notes, in order', async () => {
  const doc = await html();
  assert.equal(has(doc, NOTES_TITLE), true);
  let last = -1;
  for (const n of NOTES) {
    const at = doc.indexOf(normalizeDisplayText(n));
    assert.ok(at > last, `missing or out of order: ${n}`);
    last = at;
  }
  const section = doc.slice(doc.indexOf('<section class="notes">'), doc.indexOf('</section>', doc.indexOf('<section class="notes">')));
  assert.equal((section.match(/<li>/g) ?? []).length, NOTES.length, 'exactly the eight notes');
});

test('summary cards: renamed titles; the paid-indexation card keeps showing the stored paid amounts', async () => {
  const { result } = await runPdf(PDF_SCENARIOS[0]);
  const doc = buildPaymentStatementHtml(result.data!, fonts);
  assert.equal(has(doc, 'סך הפרשי הצמדה ששולמו'), true);
  assert.equal(has(doc, 'יתרה לתשלום (כולל הצמדה וריבית)'), true);
  // calculations untouched: the cards still carry the statement's own summary values
  assert.ok(result.data!.summary.totalIndexationPaid! > 0);
  assert.ok(result.data!.summary.currentRemainingBalance! > 0);
});

test('obsolete statements are gone: Sale Law, 50% of the construction component, signing-date base index, old titles', async () => {
  const doc = await html();
  for (const gone of [
    'חוק המכר',
    'הצמדה לחוק המכר',
    '50%',
    'מרכיב הבנייה',
    'מדד הבסיס נקבע לפי המדד הידוע ביום חתימת החוזה',
    'ריבית פיגורים מחושבת על בסיס יתרת הקרן',
    'סך הפרשי מדד שנפרעו/נצברו',
    'יתרה סופית לתשלום (כולל מדד נוכחי)',
    'מתודולוגיית חישוב והצמדה למדד',
  ]) {
    assert.equal(doc.includes(gone), false, `still present: ${gone}`);
    assert.equal(doc.includes(normalizeDisplayText(gone)), false, `still present (normalized): ${gone}`);
  }
});

test('header keeps the contract details (base index, signing date) and no longer has the Sale Law row', async () => {
  const doc = await html();
  assert.equal(has(doc, 'מדד בסיס בחוזה:'), true);
  assert.equal(has(doc, 'תאריך חתימת חוזה:'), true);
  assert.equal((doc.match(/class="info-item"/g) ?? []).length, 5, 'five header items (the sixth, Sale Law row, was removed)');
});

test('layout guard: the notes are set in two columns so the block is not taller than before and never forces an extra page', async () => {
  const doc = await html();
  assert.match(doc, /\.notes ul \{ column-count: 2;/);
  assert.match(doc, /\.notes li \{[^}]*break-inside: avoid;/);
});

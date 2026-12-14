/**
 * Offline test world: a stateful in-memory fake of monday + the public CBS price API,
 * installed behind globalThis.fetch. No network, no .env, no credentials.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACTUAL_PAYMENTS,
  APARTMENTS_BOARD,
  CONTRACTS_BOARD,
  CONTRACTUAL_PAYMENTS,
  PDF_CONTRACTS_BOARD,
  VAT_BOARDS,
} from '../../src/config/config';

process.env.MONDAY_API_TOKEN = 'offline-test-token'; // dummy; fetch is faked

export const CONSTRUCTION_GROUP = 'מדד תשומות הבניה';
export const CPI_GROUP = 'מדד המחירים לצרכן';

// ─── CBS fixtures + fake ─────────────────────────────────────────────────────

export interface CbsRecord {
  year: number;
  month: number;
  percent?: number;
  percentYear?: number;
  monthDesc?: string;
  currBase: { baseDesc: string; value: number };
  prevBase: Array<{ coeff?: number; baseDesc: string; value: number }> | null;
}
export interface CbsSeriesData {
  code: number;
  name: string;
  /** newest first, like the real API */
  records: CbsRecord[];
}

export function loadFixture(file: 'cbs-200010-construction' | 'cbs-120010-cpi'): CbsSeriesData {
  const raw = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', `${file}.json`), 'utf8'));
  return raw as CbsSeriesData;
}

export type CbsFault =
  | 'http500'
  | 'network'
  | 'badJson'
  | 'emptyMonth'
  | 'zeroTotal'
  | 'wrongCode'
  | 'truncated'
  | 'gap'
  | 'missingBaseNewest'
  | 'page2Fails'
  | 'noPaging'
  | 'duplicate';

export class CbsFake {
  series = new Map<number, CbsSeriesData>();
  faults = new Map<number, CbsFault>();
  /** simulate a server page-size cap (client must paginate) */
  pageCap = Number.POSITIVE_INFINITY;
  requests: string[] = [];

  add(data: CbsSeriesData): this {
    this.series.set(data.code, data);
    return this;
  }
  requestsFor(code: number): number {
    return this.requests.filter((u) => new URL(u).searchParams.get('id') === String(code)).length;
  }

  handle(url: string): Response {
    this.requests.push(url);
    const u = new URL(url);
    const id = Number(u.searchParams.get('id'));
    const page = Number(u.searchParams.get('Page') ?? '1');
    const requested = Number(u.searchParams.get('PageSize') ?? '100');
    const coef = u.searchParams.get('coef') === 'true';
    const fault = this.faults.get(id);
    const data = this.series.get(id);

    if (fault === 'http500') return new Response('boom', { status: 500 });
    if (fault === 'network') throw new TypeError('fetch failed');
    if (fault === 'badJson') return new Response('<!DOCTYPE html><html>Oops</html>', { status: 200 });
    if (!data) {
      return json({ month: null, quarter: null, paging: { total_items: 0, page_size: requested, current_page: 1, last_page: 0 } });
    }
    if (fault === 'emptyMonth') {
      return json({ month: null, quarter: null, paging: { total_items: 0, page_size: requested, current_page: 1, last_page: 0 } });
    }

    let recs = data.records.map((r) => ({ ...r, prevBase: coef ? r.prevBase : null }));
    if (fault === 'gap') recs = recs.filter((_, i) => i !== 10);
    if (fault === 'duplicate') recs = [recs[0], ...recs];
    if (fault === 'missingBaseNewest') {
      recs[0] = {
        ...recs[0],
        prevBase: (recs[0].prevBase ?? []).filter((b) => b.baseDesc !== '2011 יולי'),
        currBase: recs[0].currBase.baseDesc === '2011 יולי' ? { baseDesc: 'other', value: 1 } : recs[0].currBase,
      };
    }
    const total = recs.length;
    const size = Math.min(requested, this.pageCap);
    const lastPage = Math.max(1, Math.ceil(total / size));
    if (fault === 'page2Fails' && page >= 2) return new Response('boom', { status: 500 });
    let slice = recs.slice((page - 1) * size, page * size);
    if (fault === 'truncated' && page === lastPage) slice = slice.slice(0, Math.max(0, slice.length - 5));

    const body: Record<string, unknown> = {
      month: [{ code: fault === 'wrongCode' ? id + 1 : data.code, name: data.name, date: slice }],
      quarter: null,
    };
    if (fault !== 'noPaging') {
      body.paging = { total_items: fault === 'zeroTotal' ? 0 : total, page_size: size, current_page: page, last_page: lastPage };
    }
    return json(body);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

// ─── World state ─────────────────────────────────────────────────────────────

const sub = CONTRACTUAL_PAYMENTS.subitems;
const citems = CONTRACTUAL_PAYMENTS.items;
const ap = ACTUAL_PAYMENTS.columns;

export type Category = 'דירה' | 'רישום זכויות';

export interface WorldItem {
  id: string;
  name: string;
  principal: number;
  /** Raw stored-net cell override: null = blank cell, string = raw cell text. Default: `principal`. */
  principalCell?: string | null;
  /** Contractual VAT inputs (numeric_mm0tv8dx gross, numeric_mma1q64q rate); undefined/null = blank cells. */
  gross?: number | string | null;
  vat?: number | string | null;
  due: string;
  category?: Category;
  indexLinked?: 'V' | 'X';
  interestCharge?: 'V' | 'X';
  /** PDF extras */
  principalInclVat?: number | null;
  statusLabel?: string | null;
}
export interface WorldSub {
  name: string;
  created_at: string;
  category?: Category;
  cols: Record<string, string>;
}

export interface SupplierWorld {
  contractLink: string | null;
  actual: number;
  contractualPayment: number;
  remainingToPay: number | null;
  paymentDate: string | null;
  indexedFlag: 'V' | 'X';
  contract: { type: string | null; baseDate: string | null };
}

export class World {
  // customer
  actual = {
    /** Gross receipt amount (numeric_mm0tyhpc): number | raw string | null (blank cell) */
    amount: 0 as number | string | null,
    /** Stored (possibly stale) calculated net — the settlement must ignore it */
    amountBeforeVat: undefined as number | undefined,
    /** VAT percentage (numeric_mm2bnnc8): number | raw string | null (blank cell) */
    vat: 0 as number | string | null,
    receiptDate: '2026-03-01',
    indexDate: undefined as string | undefined,
    category: 'דירה' as Category,
  };
  /** baseIndex: number | raw string | null (cleared column); undefined = column not returned */
  contract: {
    rate: number;
    baseIndex?: number | string | null;
    baseIndexDate?: string;
    /** numeric_mma0ssdh — persisted resolved base index (number | raw string | null = cleared; undefined = absent) */
    resolvedBaseIndex?: number | string | null;
  } = { rate: 0 };
  items: WorldItem[] = [];
  subitemsByParent = new Map<string, WorldSub[]>();
  // PDF
  pdf = { project: 'Project X', contractNumber: 'C-77', apartmentName: 'Apt 12', price: '₪1,000,000' };
  // supplier
  supplier: SupplierWorld = {
    contractLink: '501',
    actual: 0,
    contractualPayment: 0,
    remainingToPay: null,
    paymentDate: null,
    indexedFlag: 'V',
    contract: { type: null, baseDate: null },
  };
  // CBS
  cbs = new CbsFake();
  // observed
  created: Array<{ parentId: string; name: string; columnValues: Record<string, unknown> }> = [];
  statusUpdates: Array<Record<string, unknown>> = [];
  supplierUpdates: Array<{ kind: 'source' | 'calc'; boardId: string; values: Record<string, unknown> }> = [];
  mondayRequests = 0;
  /** monday operation name → request count */
  opCounts: Record<string, number> = {};
  /** monday operation names in call order */
  opSequence: string[] = [];
  /** Contract base-index writes (PersistContractBaseIndex) */
  contractWrites: Array<{ itemId: string; boardId: string; values: Record<string, unknown> }> = [];
  /** Operations that fail with a monday API error (e.g. 'CreateSubitem', 'PersistContractBaseIndex') */
  failOps = new Set<string>();
  /** Called right before the pre-write base-index re-read answers (simulates a concurrent writer) */
  onBaseIndexRecheck?: () => void;
  /** console output captured while the world is installed */
  logs: string[] = [];
  private clock = 0;

  /** All monday writes observed (subitems, status updates, supplier updates). */
  get writeCount(): number {
    return this.created.length + this.statusUpdates.length + this.supplierUpdates.length + this.contractWrites.length;
  }

  private respond(data: unknown): Response {
    return json({ data });
  }

  handleMonday(body: { query: string; variables?: Record<string, any> }): Response {
    const { query, variables = {} } = body;
    this.mondayRequests++;
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
    this.opCounts[op] = (this.opCounts[op] ?? 0) + 1;
    this.opSequence.push(op);
    if (this.failOps.has(op)) return json({ errors: [{ message: `simulated monday failure in ${op}` }] });

    switch (op) {
      case 'GetActualPayment': {
        const a = this.actual;
        const cvs: any[] = [
          // A deleted/stale net column on the board: the backend must neither request nor use it.
          ...(a.amountBeforeVat !== undefined ? [{ id: 'numeric_mm2bfks3', value: JSON.stringify(String(a.amountBeforeVat)), type: 'numbers' }] : []),
          { id: VAT_BOARDS.actual.inputColumn, value: a.amount === null ? null : JSON.stringify(String(a.amount)), type: 'numbers' },
          { id: ap.receiptDate, value: JSON.stringify({ date: a.receiptDate }), type: 'date' },
          { id: ap.contracts, value: null, type: 'board_relation', linked_item_ids: ['77'] },
          { id: ap.paymentCategory, value: null, type: 'status', label: a.category },
          { id: VAT_BOARDS.actual.rateColumn, value: a.vat === null ? null : JSON.stringify(String(a.vat)), type: 'numbers' },
        ];
        if (a.indexDate) cvs.push({ id: ap.indexPaymentDate, value: JSON.stringify({ date: a.indexDate }), type: 'date' });
        return this.respond({ items: [{ id: '900', name: 'Receipt 900', column_values: cvs }] });
      }
      case 'GetContractualItems':
        return this.respond({
          boards: [
            {
              items_page: {
                cursor: null,
                items: this.items.map((i) => ({
                  id: i.id,
                  name: i.name,
                  column_values: [
                    { id: citems.contractLink, value: null, linked_item_ids: ['77'] },
                    { id: citems.contractualDueDate, value: JSON.stringify({ date: i.due }) },
                    { id: citems.indexLinkedStatus, value: null, label: i.indexLinked ?? 'V' },
                    { id: citems.interestChargeStatus, value: null, label: i.interestCharge ?? 'V' },
                    { id: citems.paymentCategory, value: null, label: i.category ?? 'דירה' },
                    {
                      id: citems.legacyPrincipalBeforeVat,
                      value: i.principalCell !== undefined ? i.principalCell : JSON.stringify(String(i.principal)),
                    },
                    // PDF scenarios describe the gross principal as `principalInclVat`.
                    { id: VAT_BOARDS.contractual.inputColumn, value: (i.gross ?? i.principalInclVat) == null ? null : JSON.stringify(String(i.gross ?? i.principalInclVat)) },
                    { id: VAT_BOARDS.contractual.rateColumn, value: i.vat == null ? null : JSON.stringify(String(i.vat)) },
                  ],
                })),
              },
            },
          ],
        });
      case 'GetSubitems': {
        const subs = this.subitemsByParent.get(String(variables.parentId)) ?? [];
        return this.respond({
          items: [
            {
              subitems: subs.map((s) => ({
                name: s.name,
                created_at: s.created_at,
                column_values: [
                  { id: sub.remainingPrincipal, value: JSON.stringify(s.cols[sub.remainingPrincipal] ?? '0') },
                  { id: sub.remainingInterest, value: JSON.stringify(s.cols[sub.remainingInterest] ?? '0') },
                  { id: sub.remainingIndexLinkage, value: JSON.stringify(s.cols[sub.remainingIndexLinkage] ?? '0') },
                  { id: sub.paymentCategory, value: null, label: s.category ?? this.actual.category },
                ],
              })),
            },
          ],
        });
      }
      case 'GetContract': {
        const c = this.contract;
        const cvs: any[] = [{ id: CONTRACTS_BOARD.columns.interestRatePercent, value: JSON.stringify(String(c.rate)) }];
        if (c.baseIndex !== undefined) {
          cvs.push({ id: CONTRACTS_BOARD.columns.baseIndex, value: c.baseIndex === null ? null : JSON.stringify(String(c.baseIndex)) });
        }
        if (c.baseIndexDate) {
          cvs.push({ id: CONTRACTS_BOARD.columns.baseIndexDate, value: JSON.stringify({ date: c.baseIndexDate }) });
        }
        if (c.resolvedBaseIndex !== undefined) {
          cvs.push({ id: CONTRACTS_BOARD.columns.resolvedBaseIndex, value: c.resolvedBaseIndex === null ? null : JSON.stringify(String(c.resolvedBaseIndex)) });
        }
        return this.respond({ items: [{ id: '77', column_values: cvs }] });
      }
      case 'GetContractBaseIndex': {
        this.onBaseIndexRecheck?.();
        const v = this.contract.resolvedBaseIndex;
        return this.respond({
          items: [{ column_values: [{ id: CONTRACTS_BOARD.columns.resolvedBaseIndex, value: v == null ? null : JSON.stringify(String(v)) }] }],
        });
      }
      case 'PersistContractBaseIndex': {
        const values = JSON.parse(variables.columnValues as string) as Record<string, unknown>;
        this.contractWrites.push({ itemId: String(variables.itemId), boardId: String(variables.boardId), values });
        this.contract.resolvedBaseIndex = values[CONTRACTS_BOARD.columns.resolvedBaseIndex] as string;
        return this.respond({ change_multiple_column_values: { id: String(variables.itemId) } });
      }
      case 'CreateSubitem': {
        const parentId = String(variables.parentId);
        const columnValues = JSON.parse(variables.columnValues as string) as Record<string, unknown>;
        this.created.push({ parentId, name: String(variables.itemName), columnValues });
        const list = this.subitemsByParent.get(parentId) ?? [];
        list.push({
          name: String(variables.itemName),
          created_at: new Date(Date.UTC(2026, 2, 1, 0, 0, ++this.clock)).toISOString(),
          category: this.actual.category,
          cols: {
            [sub.remainingPrincipal]: String(columnValues[sub.remainingPrincipal]),
            [sub.remainingInterest]: String(columnValues[sub.remainingInterest]),
            [sub.remainingIndexLinkage]: String(columnValues[sub.remainingIndexLinkage]),
          },
        });
        this.subitemsByParent.set(parentId, list);
        return this.respond({ create_subitem: { id: `sub-${this.created.length}` } });
      }
      case 'UpdateContractualPaymentStatus': {
        const cv = JSON.parse(variables.columnValues as string);
        this.statusUpdates.push({ itemId: String(variables.itemId), status: cv[citems.paymentStatus].label });
        return this.respond({ change_multiple_column_values: { id: String(variables.itemId) } });
      }
      // supplier
      case 'GetSupplierPaymentItem': {
        const s = this.supplier;
        const cvs: any[] = [
          { id: 'board_relation_mm113h6t', type: 'board_relation', value: null, linked_item_ids: s.contractLink ? [s.contractLink] : [] },
          { id: 'numeric_mm2krmyr', type: 'numbers', value: JSON.stringify(String(s.actual)) },
          { id: 'formula_mm1t1c7q', type: 'formula', value: null, display_value: String(s.contractualPayment) },
          { id: 'numeric_mm2sqmg9', type: 'numbers', value: s.remainingToPay == null ? null : JSON.stringify(String(s.remainingToPay)) },
          { id: 'color_mm2eknww', type: 'status', value: null, label: s.indexedFlag, index: 1 },
        ];
        if (s.paymentDate) cvs.push({ id: 'date_mm2kxjbz', type: 'date', value: JSON.stringify({ date: s.paymentDate }) });
        return this.respond({ items: [{ id: '700', column_values: cvs }] });
      }
      case 'GetSupplierContract': {
        const c = this.supplier.contract;
        const cvs: any[] = [];
        cvs.push({ id: 'color_mm2sntzp', value: null, text: c.type ?? '', label: c.type ?? '' });
        if (c.baseDate) cvs.push({ id: 'date_mm2sqkz6', value: JSON.stringify({ date: c.baseDate }) });
        return this.respond({ items: [{ id: '501', column_values: cvs }] });
      }
      case 'UpdateSupplierItem':
      case 'UpdateSupplierCalculation':
        this.supplierUpdates.push({
          kind: op === 'UpdateSupplierItem' ? 'source' : 'calc',
          boardId: String(variables.boardId),
          values: JSON.parse(variables.columnValues as string),
        });
        return this.respond({ change_multiple_column_values: { id: String(variables.itemId) } });
      // PDF
      case 'GetContractHeader': {
        const c = PDF_CONTRACTS_BOARD.columns;
        return this.respond({
          items: [
            {
              id: '77',
              name: 'Contract 77',
              column_values: [
                { id: c.project, value: null, text: this.pdf.project },
                { id: c.signingDate, value: null, text: '2024-05-20', date: '2024-05-20' },
                { id: c.apartmentRelation, value: null, linked_item_ids: ['88'] },
                { id: c.totalContractAmount, value: null, text: this.pdf.price, display_value: this.pdf.price },
                { id: c.contractNumber, value: null, text: this.pdf.contractNumber },
              ],
            },
          ],
        });
      }
      case 'GetApartment':
        return this.respond({
          items: [
            {
              id: '88',
              name: this.pdf.apartmentName,
              column_values: [
                { id: APARTMENTS_BOARD.columns.buildingRelation, value: null, linked_item_ids: [] },
                { id: APARTMENTS_BOARD.columns.originalApartmentPrice, value: null, text: this.pdf.price, display_value: this.pdf.price },
              ],
            },
          ],
        });
      case 'GetContractualExtras': {
        const it = this.items.find((i) => i.id === String(variables.itemId));
        return this.respond({
          items: [
            {
              column_values: [
                { id: citems.paymentStatus, value: null, label: it?.statusLabel ?? null },
              ],
            },
          ],
        });
      }
      case 'GetPaymentSubitems': {
        const subs = this.subitemsByParent.get(String(variables.parentId)) ?? [];
        const ids = [
          sub.splitPaymentAfterVat,
          sub.principalPayment,
          sub.indexLinkage,
          sub.interest,
          sub.currentIndexValue,
          sub.currentIndexPeriod,
          sub.indexChangePercent,
          sub.vatPercent,
        ];
        return this.respond({
          items: [
            {
              subitems: subs.map((s) => ({
                name: s.name,
                created_at: s.created_at,
                column_values: [
                  ...ids.filter((id) => s.cols[id] !== undefined).map((id) => ({ id, value: JSON.stringify(s.cols[id]) })),
                  { id: sub.paymentCategory, value: null, label: s.category ?? 'דירה' },
                ],
              })),
            },
          ],
        });
      }
      default:
        throw new Error(`Unexpected monday operation in offline test: ${op || query.slice(0, 80)}`);
    }
  }

  fetchImpl = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    if (u.includes('api.cbs.gov.il')) return this.cbs.handle(u);
    return this.handleMonday(JSON.parse(String(init?.body)));
  };
}

// ─── Install / restore ───────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
const origWarn = console.warn;
const origLog = console.log;
const origInfo = console.info;

export function install(world: World): void {
  globalThis.fetch = world.fetchImpl as typeof fetch;
  const capture = (...a: unknown[]) => {
    world.logs.push(a.map(String).join(' '));
  };
  console.warn = capture;
  console.log = capture;
  console.info = capture;
}

export function restore(): void {
  globalThis.fetch = realFetch;
  console.warn = origWarn;
  console.log = origLog;
  console.info = origInfo;
}

/** Fully populated CBS fake (both series from the recorded public fixtures). */
export function fullCbs(): CbsFake {
  return new CbsFake().add(loadFixture('cbs-200010-construction')).add(loadFixture('cbs-120010-cpi'));
}

export const COLS = { sub, citems, ap };

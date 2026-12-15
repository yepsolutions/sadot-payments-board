/**
 * Shared index retrieval: reads the CBS price series directly (one validated full-series request per
 * series per resolver, i.e. per execution).
 *
 * Rules (unchanged):
 *  - the date → index-period rule (published on the 15th for the previous month),
 *  - "most recent available index at or before the target period" for genuinely unpublished months,
 *  - the Construction Input Index on base 2011 יולי with 2-decimal rounding.
 *
 * New safety rules:
 *  - a failed / truncated / inconsistent CBS response throws IndexUnavailableError — it is never
 *    mistaken for an unpublished month and never replaced by a made-up value;
 *  - the base index and the payment index are always expressed on the SAME base (CPI is rebased by
 *    CBS every two years; older bases stay available through CBS's official `prevBase` values).
 */

import { logger } from '../logger';
import {
  BASE_2011_JULY,
  CBS_INDEX_CODES,
  fetchIndexSeries,
  roundTo2,
  valueOnBase,
  type CbsSeries,
  type CbsSeriesRecord,
} from './cbsApi';

export type IndexSeriesKey = 'CONSTRUCTION_INPUT' | 'CPI';

/** Structured context for an index failure (used by INDEX_RESOLUTION_FAILED). */
export interface IndexFailureDetails {
  indexType?: string | null;
  seriesId?: number | null;
  requestedDate?: string | null;
  /** Target index period (MM-YYYY) derived from the requested date */
  indexPeriod?: string | null;
  /** Which required value is missing: the base index, the current/payment index, or both */
  missing?: 'base' | 'current' | 'both';
  reason?: string;
}

export class IndexUnavailableError extends Error {
  details: IndexFailureDetails;
  constructor(message: string, options?: { cause?: unknown; details?: IndexFailureDetails }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'IndexUnavailableError';
    this.details = { reason: message, ...options?.details };
  }
}

/** Index unavailable for the Construction Input Index (the customer series), without a resolver involved. */
export function constructionIndexUnavailable(
  missing: 'base' | 'current',
  requestedDate: string | null,
  reason: string
): IndexUnavailableError {
  return new IndexUnavailableError(reason, {
    details: {
      indexType: 'CONSTRUCTION_INPUT',
      seriesId: CBS_INDEX_CODES.CONSTRUCTION_INPUT,
      requestedDate,
      indexPeriod: requestedDate ? getIndexPeriodForPaymentDate(requestedDate) : null,
      missing,
      reason,
    },
  });
}

export interface IndexFailureLogContext {
  /** e.g. applyPayment, calculateSupplierPayment, applySupplierPayment, buildPaymentStatement */
  operation: string;
  contractItemId?: string | number | null;
  /** Customer actual-payment item, or the supplier payment item for supplier flows */
  actualPaymentItemId?: string | null;
  details?: IndexFailureDetails;
}

/**
 * One structured, single-line log per failed index resolution, always prefixed INDEX_RESOLUTION_FAILED:
 *   INDEX_RESOLUTION_FAILED {"operation":…,"contractItemId":…,"actualPaymentItemId":…,
 *     "indexType":…,"seriesId":…,"requestedDate":…,"indexPeriod":…,"missing":…,"reason":…}
 * Missing values are null. Details come from the IndexUnavailableError when one is given.
 */
export function logIndexResolutionFailed(ctx: IndexFailureLogContext, err?: unknown): void {
  const d: IndexFailureDetails = {
    ...(err instanceof IndexUnavailableError ? err.details : {}),
    ...ctx.details,
  };
  const reason = d.reason ?? (err instanceof Error ? err.message : err !== undefined ? String(err) : 'unknown');
  const line = {
    operation: ctx.operation,
    contractItemId: ctx.contractItemId ?? null,
    actualPaymentItemId: ctx.actualPaymentItemId ?? null,
    indexType: d.indexType ?? null,
    seriesId: d.seriesId ?? null,
    requestedDate: d.requestedDate ?? null,
    indexPeriod: d.indexPeriod ?? null,
    missing: d.missing ?? null,
    reason: reason.replace(/\s+/g, ' ').trim(),
  };
  logger.warn(`INDEX_RESOLUTION_FAILED ${JSON.stringify(line)}`);
}

export interface ResolvedIndex {
  value: number;
  /** MM-YYYY of the index month actually used */
  period: string;
}

/** Supplier contract "indexation type" (color_mm2sntzp label) → CBS series. */
export const INDEX_SERIES_BY_TYPE: Record<string, IndexSeriesKey> = {
  'מדד המחירים לצרכן': 'CPI',
  'מדד תשומות הבניה': 'CONSTRUCTION_INPUT',
};

const SERIES_ID: Record<IndexSeriesKey, number> = {
  CONSTRUCTION_INPUT: CBS_INDEX_CODES.CONSTRUCTION_INPUT,
  CPI: CBS_INDEX_CODES.CONSUMER_PRICE,
};

// ─── Date → index period (unchanged rule) ────────────────────────────────────────────────────

/**
 * Index is published every month on the 15th for the previous month.
 * - If payment date is before the 15th: use index of two months earlier.
 * - If payment date is on or after the 15th: use index of previous month.
 * Returns period as "MM-YYYY".
 */
export function getIndexPeriodForPaymentDate(paymentDate: string): string {
  // paymentDate is "YYYY-MM-DD" (UTC midnight): read it with UTC getters so the calendar day never depends on the
  // server's timezone (local getters would shift the 15th to the 14th west of UTC).
  const d = new Date(paymentDate);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1; // 1-12
  const day = d.getUTCDate();

  let targetMonth: number;
  let targetYear: number;

  if (day < 15) {
    targetMonth = month - 2;
    targetYear = year;
  } else {
    targetMonth = month - 1;
    targetYear = year;
  }

  while (targetMonth < 1) {
    targetMonth += 12;
    targetYear--;
  }

  return `${String(targetMonth).padStart(2, '0')}-${targetYear}`;
}

/** Convert "MM-YYYY" to "YYYY-MM" for chronological comparison */
function getPeriodSortKey(period: string): string {
  const [mm, yyyy] = period.split('-');
  return `${yyyy}-${mm}`;
}

// ─── Resolver ────────────────────────────────────────────────────────────────

export interface IndexResolver {
  /** Construction Input Index (base 2011 יולי) applicable to a payment date. */
  getConstructionIndexForDate(date: string, role?: 'base' | 'current'): Promise<ResolvedIndex>;
  /**
   * Payment index + base index expressed on the same base.
   * `current` is a payment date, or 'latest' for the newest published month.
   * Base: Construction → 2011 יולי. CPI → the base of the base-date month; the payment index is
   * converted onto it with CBS's own linking values (identical to the stored value when both months
   * share a base era).
   */
  getComparablePair(
    series: IndexSeriesKey,
    current: { date: string } | 'latest',
    baseDate: string
  ): Promise<{ current: ResolvedIndex; base: ResolvedIndex }>;
}

interface Selected {
  record: CbsSeriesRecord;
  usedFallback: boolean;
}

function monthNumber(period: string): number {
  const [mm, yyyy] = period.split('-');
  return Number(yyyy) * 12 + Number(mm);
}

/**
 * Pick the record for a target period. Because the validated series is consecutive, a target that is
 * newer than the newest record is genuinely unpublished (→ newest published, as before); a target
 * inside the series must exist exactly; a target before the series start is unavailable.
 */
function selectRecord(series: CbsSeries, targetPeriod: string): Selected {
  const newest = series.records[0];
  const oldest = series.records[series.records.length - 1];
  if (getPeriodSortKey(targetPeriod) > getPeriodSortKey(newest.period)) {
    return { record: newest, usedFallback: true };
  }
  if (getPeriodSortKey(targetPeriod) < getPeriodSortKey(oldest.period)) {
    throw new IndexUnavailableError(
      `CBS series ${series.seriesId} starts at ${oldest.period}; no index for ${targetPeriod}`
    );
  }
  const record = series.records[monthNumber(newest.period) - monthNumber(targetPeriod)];
  if (!record || record.period !== targetPeriod) {
    throw new IndexUnavailableError(`CBS series ${series.seriesId} is missing the published period ${targetPeriod}`);
  }
  return { record, usedFallback: false };
}

function onBase(series: CbsSeries, record: CbsSeriesRecord, baseDesc: string): ResolvedIndex {
  const raw = valueOnBase(record, baseDesc);
  if (raw === null) {
    throw new IndexUnavailableError(
      `CBS series ${series.seriesId} has no value for ${record.period} on base "${baseDesc}"`
    );
  }
  const value = roundTo2(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new IndexUnavailableError(
      `CBS series ${series.seriesId} has an invalid value (${raw}) for ${record.period} on base "${baseDesc}"`
    );
  }
  return { value, period: record.period };
}

/** Attach the failing lookup's context to an error raised while resolving it. */
function withDetails(err: unknown, ctx: IndexFailureDetails): IndexUnavailableError {
  if (err instanceof IndexUnavailableError) {
    err.details = { ...err.details, ...ctx, reason: err.details.reason ?? err.message };
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  return new IndexUnavailableError(message, { cause: err, details: { ...ctx, reason: message } });
}

export function createIndexResolver(
  loader: (seriesId: number) => Promise<CbsSeries> = fetchIndexSeries
): IndexResolver {
  const cache = new Map<number, Promise<CbsSeries>>();

  const load = (key: IndexSeriesKey): Promise<CbsSeries> => {
    const id = SERIES_ID[key];
    let p = cache.get(id);
    if (!p) {
      p = loader(id).catch((err: unknown) => {
        throw err instanceof IndexUnavailableError
          ? err
          : new IndexUnavailableError(
              `Could not retrieve a complete CBS index series ${id}: ${err instanceof Error ? err.message : String(err)}`,
              { cause: err }
            );
      });
      cache.set(id, p);
    }
    return p;
  };

  return {
    async getConstructionIndexForDate(date: string, role: 'base' | 'current' = 'current'): Promise<ResolvedIndex> {
      const targetPeriod = getIndexPeriodForPaymentDate(date);
      const ctx: IndexFailureDetails = {
        indexType: 'CONSTRUCTION_INPUT',
        seriesId: SERIES_ID.CONSTRUCTION_INPUT,
        requestedDate: date,
        indexPeriod: targetPeriod,
        missing: role,
      };
      try {
        const series = await load('CONSTRUCTION_INPUT');
        const { record, usedFallback } = selectRecord(series, targetPeriod);
        const resolved = onBase(series, record, BASE_2011_JULY);
        logger.info('Index from CBS', { series: 'CONSTRUCTION_INPUT', sourceDate: date, targetPeriod, usedPeriod: resolved.period, value: resolved.value, usedFallback });
        return resolved;
      } catch (err) {
        throw withDetails(err, ctx);
      }
    },

    async getComparablePair(series, current, baseDate) {
      const baseTarget = getIndexPeriodForPaymentDate(baseDate);
      const currentDate = current === 'latest' ? null : current.date;
      const common = { indexType: series, seriesId: SERIES_ID[series] };
      const baseCtx: IndexFailureDetails = { ...common, requestedDate: baseDate, indexPeriod: baseTarget, missing: 'base' };
      const currentCtx: IndexFailureDetails = {
        ...common,
        requestedDate: currentDate,
        indexPeriod: currentDate ? getIndexPeriodForPaymentDate(currentDate) : null,
        missing: 'current',
      };

      let data: CbsSeries;
      try {
        data = await load(series);
      } catch (err) {
        throw withDetails(err, { ...common, requestedDate: baseDate, indexPeriod: baseTarget, missing: 'both' });
      }

      let base: Selected;
      let baseDesc: string;
      let baseIndex: ResolvedIndex;
      try {
        base = selectRecord(data, baseTarget);
        baseDesc = series === 'CONSTRUCTION_INPUT' ? BASE_2011_JULY : base.record.currBase.baseDesc;
        baseIndex = onBase(data, base.record, baseDesc);
      } catch (err) {
        throw withDetails(err, baseCtx);
      }

      let currentSel: Selected;
      let currentIndex: ResolvedIndex;
      try {
        currentSel =
          current === 'latest'
            ? { record: data.records[0], usedFallback: false }
            : selectRecord(data, getIndexPeriodForPaymentDate(current.date));
        currentIndex = onBase(data, currentSel.record, baseDesc);
      } catch (err) {
        if (err instanceof IndexUnavailableError) {
          throw withDetails(
            new IndexUnavailableError(
              `${err.message}; the payment index cannot be compared with the base index (${baseIndex.period}) on one base`,
              { cause: err }
            ),
            currentCtx
          );
        }
        throw withDetails(err, currentCtx);
      }
      logger.info('Comparable indices from CBS', {
        series,
        baseDesc,
        baseDate,
        basePeriod: baseIndex.period,
        baseValue: baseIndex.value,
        paymentSource: current === 'latest' ? 'latest' : current.date,
        paymentPeriod: currentIndex.period,
        paymentValue: currentIndex.value,
        baseUsedFallback: base.usedFallback,
        paymentUsedFallback: currentSel.usedFallback,
      });
      return { current: currentIndex, base: baseIndex };
    },
  };
}

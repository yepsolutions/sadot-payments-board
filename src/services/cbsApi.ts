/**
 * Israeli CBS (Central Bureau of Statistics) API client for price indices.
 * Retrieves the complete, validated monthly series of the Construction Input Price Index (200010)
 * and the Consumer Price Index (120010).
 *
 * CBS API: https://api.cbs.gov.il/index/
 * User-Agent header is mandatory for CBS requests.
 */

import { logger } from '../logger';

const CBS_BASE = process.env.CBS_API_BASE ?? 'https://api.cbs.gov.il';
const USER_AGENT = 'PaymentsBoard/1.0 (https://github.com)';

export function roundTo2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** CBS index codes from catalog tree */
export const CBS_INDEX_CODES = {
  /** מדד מחירי תשומה בבנייה למגורים - כללי */
  CONSTRUCTION_INPUT: 200010,
  /** מדד המחירים לצרכן - כללי */
  CONSUMER_PRICE: 120010,
} as const;

/** The Construction Input Index is always used on base 2011 יולי (≈140), NOT base 2025 יולי (≈101). */
export const BASE_2011_JULY = '2011 יולי';

// ─── Validated full-series retrieval ─────────────────────────────────────────
// Uses the `coef=true` price endpoint (which also lists the values on older bases). A failed, truncated
// or inconsistent response throws CbsSeriesError, so callers can tell "CBS did not answer properly"
// apart from "that month is not published yet".

export interface CbsSeriesRecord {
  year: number;
  month: number;
  /** "MM-YYYY" */
  period: string;
  currBase: { baseDesc: string; value: number };
  prevBase: Array<{ baseDesc: string; value: number }>;
}

export interface CbsSeries {
  seriesId: number;
  /** Newest first, one record per consecutive month (validated). */
  records: CbsSeriesRecord[];
}

export class CbsSeriesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CbsSeriesError';
  }
}

const SERIES_PAGE_SIZE = 1000;
const SERIES_MAX_PAGES = 50;
const SERIES_TIMEOUT_MS = 30000;
const SERIES_ATTEMPTS = 2;

/**
 * Value of a record on a given base:
 * `prevBase` entry first, then `currBase` when it is that base. Null when CBS does not provide it.
 */
export function valueOnBase(record: CbsSeriesRecord, baseDesc: string): number | null {
  const fromPrev = record.prevBase.find((b) => b.baseDesc === baseDesc);
  if (fromPrev) return fromPrev.value;
  return record.currBase.baseDesc === baseDesc ? record.currBase.value : null;
}

async function fetchSeriesPage(seriesId: number, page: number): Promise<Record<string, unknown>> {
  const url = `${CBS_BASE}/index/data/price?id=${seriesId}&format=json&download=false&coef=true&Page=${page}&PageSize=${SERIES_PAGE_SIZE}`;
  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= SERIES_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(SERIES_TIMEOUT_MS),
      });
      if (res.status >= 500) {
        lastError = `HTTP ${res.status}`;
        continue; // transient — retry
      }
      if (!res.ok) throw new CbsSeriesError(`CBS HTTP ${res.status} for series ${seriesId}`);
      const text = await res.text();
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new CbsSeriesError(`CBS returned a non-JSON response for series ${seriesId}`);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new CbsSeriesError(`CBS returned an unexpected payload for series ${seriesId}`);
      }
      return data as Record<string, unknown>;
    } catch (err) {
      if (err instanceof CbsSeriesError) throw err;
      lastError = err instanceof Error ? err.message : String(err); // network / timeout — retry
    }
  }
  throw new CbsSeriesError(`CBS request failed for series ${seriesId} (page ${page}): ${lastError}`);
}

function parseSeriesRecord(seriesId: number, raw: unknown): CbsSeriesRecord {
  const d = raw as Record<string, unknown> | null;
  const year = d?.year;
  const month = d?.month;
  const curr = d?.currBase as { baseDesc?: unknown; value?: unknown } | undefined;
  if (
    typeof year !== 'number' || !Number.isInteger(year) ||
    typeof month !== 'number' || !Number.isInteger(month) || month < 1 || month > 12 ||
    typeof curr?.baseDesc !== 'string' || !curr.baseDesc ||
    typeof curr.value !== 'number' || !Number.isFinite(curr.value)
  ) {
    throw new CbsSeriesError(`CBS series ${seriesId} contains an invalid record`);
  }
  const prevRaw = Array.isArray(d?.prevBase) ? (d?.prevBase as Array<{ baseDesc?: unknown; value?: unknown }>) : [];
  const prevBase = prevRaw
    .filter((b) => typeof b?.baseDesc === 'string' && typeof b.value === 'number' && Number.isFinite(b.value))
    .map((b) => ({ baseDesc: b.baseDesc as string, value: b.value as number }));
  return {
    year,
    month,
    period: `${String(month).padStart(2, '0')}-${year}`,
    currBase: { baseDesc: curr.baseDesc, value: curr.value },
    prevBase,
  };
}

/**
 * Fetch the complete monthly series (all pages) and validate it: right series id, every page read,
 * record count equal to `paging.total_items`, consecutive months without gaps or duplicates.
 */
export async function fetchIndexSeries(seriesId: number): Promise<CbsSeries> {
  const records: CbsSeriesRecord[] = [];
  let totalItems = -1;
  let lastPage = 1;
  let page = 1;

  do {
    const data = await fetchSeriesPage(seriesId, page);
    const block = (data.month as Array<Record<string, unknown>> | null | undefined)?.[0];
    const paging = data.paging as { total_items?: unknown; last_page?: unknown } | undefined;
    if (!block || !Array.isArray(block.date)) {
      throw new CbsSeriesError(`CBS returned no data for series ${seriesId}`);
    }
    if (Number(block.code) !== seriesId) {
      throw new CbsSeriesError(`CBS returned series ${String(block.code)} instead of ${seriesId}`);
    }
    if (!Number.isInteger(paging?.total_items) || !Number.isInteger(paging?.last_page)) {
      throw new CbsSeriesError(`CBS response for series ${seriesId} has no usable paging information`);
    }
    if (page === 1) {
      totalItems = paging!.total_items as number;
      lastPage = paging!.last_page as number;
    } else if (paging!.total_items !== totalItems) {
      throw new CbsSeriesError(`CBS series ${seriesId} changed while it was being read`);
    }
    for (const raw of block.date) records.push(parseSeriesRecord(seriesId, raw));
    page++;
  } while (page <= lastPage && page <= SERIES_MAX_PAGES);

  if (page <= lastPage) throw new CbsSeriesError(`CBS series ${seriesId} has too many pages`);
  if (totalItems <= 0 || records.length !== totalItems) {
    throw new CbsSeriesError(
      `CBS series ${seriesId} is incomplete: received ${records.length} of ${totalItems} records`
    );
  }
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1].year * 12 + records[i - 1].month;
    const cur = records[i].year * 12 + records[i].month;
    if (cur !== prev - 1) {
      throw new CbsSeriesError(
        `CBS series ${seriesId} is not a consecutive monthly series (${records[i - 1].period} followed by ${records[i].period})`
      );
    }
  }

  logger.info('CBS index series fetched', {
    seriesId,
    records: records.length,
    newest: records[0].period,
    oldest: records[records.length - 1].period,
  });
  return { seriesId, records };
}

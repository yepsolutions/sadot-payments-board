/**
 * Payment allocation logic: allocates actual payments across contractual payment items
 * in order: Interest → Indexation → Principal.
 *
 * דירה vs רישום זכויות: actual payment status must match contractual line status; balances are
 * tracked per category (subitems filtered by payment category). Registration lines have no
 * interest or indexation. Negative principal = discount / credit; positive receipts can absorb credit.
 *
 * Interest and indexation (apartment only) accrue on the NOMINAL principal a receipt actually settles (see
 * `extractCharges`): previously outstanding interest and indexation are paid first; the money left settles principal p
 * with new interest p·ρ and new indexation p·μ, i.e. p = money / (1 + ρ + μ), where ρ = rate/365 × late days (7-day
 * grace cliff) and μ = max(Current_Index/Base_Index − 1, 0). Base_Index is always the contract base index; it does
 * not roll forward between subitems.
 */

import { mondayQuery } from './mondayApi';
import { logger } from '../logger';
import { resolveVxStatus } from './mondayVxStatus';
import {
  ACTUAL_PAYMENTS,
  CONTRACTUAL_PAYMENTS,
  CONTRACTS_BOARD,
  VAT_BOARDS,
} from '../config/config';
import {
  createIndexResolver,
  IndexUnavailableError,
  constructionIndexUnavailable,
  logIndexResolutionFailed,
  type IndexResolver,
} from './indexResolver';
import {
  parseNumberCell,
  parseVatRateCell,
  vatGrossMultiplier,
  deriveVatAmounts,
  VatInputError,
  type ParsedNumber,
} from './vat';

export { vatGrossMultiplier };

// ─── Types ───────────────────────────────────────────────────────────────────

/** Apartment vs registration-of-rights; streams are isolated (same as separate contracts). */
export type PaymentCategory = 'דירה' | 'רישום זכויות';

export interface ActualPaymentItem {
  id: string;
  name: string;
  receiptAmount: number;
  /**
   * Pre-VAT receipt amount, ALWAYS calculated here with `deriveVatAmounts` from the configured input amount and the
   * VAT percentage (`VAT_BOARDS.actual`). No stored/Formula net column is read. 0 when inputs are invalid.
   */
  receiptAmountBeforeVat: number;
  /** Set when the gross amount or the VAT percentage is missing/invalid — the settlement must fail before any write. */
  inputIssue: string | null;
  receiptDate: string | null;
  /**
   * Optional `date_mm2bcmy6`. When set, used instead of receiptDate for index lookup,
   * interest/late-day calculation, and subitem display date (receiptDate ignored for allocation).
   */
  indexPaymentDate: string | null;
  linkedContractIds: number[];
  /** From actual payment board status; defaults to דירה when unset. */
  paymentCategory: PaymentCategory;
  /** % מע"מ from the actual payment (`numeric_mm2bnnc8`): the VAT rate applied during settlement. 0 only when explicitly 0. */
  vatPercent: number;
}

export interface ContractualPaymentItem {
  id: string;
  name: string;
  /** Tie-breaker when contractual due dates match (leading digits from item name). */
  paymentOrder: number;
  /**
   * Parsed (never defaulted) VAT-related cells of the line. Use `resolveContractualAmounts` to get the net/gross —
   * never read these directly. `legacyNet` is the historical `numeric_mm2bhrm1` fallback (to be deleted).
   */
  vatInputs: { input: ParsedNumber; rate: ParsedNumber; legacyNet: ParsedNumber };
  contractualDueDate: string | null;
  /** "V" = index-linked, "X" = not index-linked (indexation always 0). Default "V" when unset. */
  indexLinkedStatus: "V" | "X";
  /** "V" = late-days/interest as usual, "X" = no late-days/interest on this item. */
  interestChargeStatus: "V" | "X";
  /** דירה | רישום זכויות — must match actual payment to allocate. */
  paymentCategory: PaymentCategory;
}

export interface RemainingBalances {
  principal: number;
  interest: number;
  indexation: number;
}

export interface AllocationResult {
  principalPaid: number;
  interestPaid: number;
  indexationPaid: number;
  remainingPrincipal: number;
  remainingInterest: number;
  remainingIndexation: number;
  amountUsed: number;
}

export interface BalancesBeforePayment {
  remainingPrincipalBefore: number;
  remainingInterestBefore: number;
  remainingIndexationBefore: number;
  /** Days used as late-day multiplier in interest (0 if within grace or no due date). */
  interestLateDays: number;
  /** (Current index / previous index − 1) × 100; 0 if not index-linked. */
  indexChangePercent: number;
  /**
   * Index for payment date (same as Current_Index in indexation formula).
   * Null when no index was needed (not index-linked, or the line is already settled): the subitem column stays empty.
   */
  currentIndexValue: number | null;
  /** Previous index in the ratio (contract base). Null when no index was needed — column stays empty. */
  indexationBaseIndex: number | null;
  /** Actual CBS period (MM-YYYY) behind currentIndexValue (may be earlier than requested if unpublished). Null with it. */
  currentIndexPeriod: string | null;
}

export interface SubitemPayload {
  name: string;
  columnValues: Record<string, unknown>;
}

// ─── Rounding helper ─────────────────────────────────────────────────────────

const ROUND = 2;

function round(value: number): number {
  return Math.round(value * 10 ** ROUND) / 10 ** ROUND;
}

/** Format date for subitem name: "Mar 1, 2026" */
function formatDateForDisplay(dateStr: string): string {
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // dateStr is "YYYY-MM-DD" (UTC midnight): UTC getters keep the calendar day in every server timezone.
  const month = months[d.getUTCMonth()];
  const day = d.getUTCDate();
  const year = d.getUTCFullYear();
  return `${month} ${day}, ${year}`;
}

/** Parse linked item IDs from board relation column value (handles various API formats) */
function parsePaymentCategoryLabel(cv: {
  label?: string | null;
  text?: string | null;
  value?: string | null;
}): PaymentCategory {
  const fromGraphql = (cv.label ?? cv.text ?? '').toString().trim();
  if (fromGraphql === 'רישום זכויות') return 'רישום זכויות';
  if (fromGraphql === 'דירה') return 'דירה';
  try {
    const parsed = JSON.parse(cv.value || '{}');
    const label = (parsed.label ?? parsed.text ?? '').toString().trim();
    if (label === 'רישום זכויות') return 'רישום זכויות';
    if (label === 'דירה') return 'דירה';
  } catch {
    /* ignore */
  }
  return 'דירה';
}

/** Subitem status column may omit label on legacy rows — treat as דירה only. */
function parseSubitemPaymentCategoryValue(cv: {
  label?: string | null;
  value?: string | null;
}): PaymentCategory | null {
  const fromGraphql = (cv.label ?? '').toString().trim();
  if (fromGraphql === 'רישום זכויות' || fromGraphql === 'דירה') {
    return fromGraphql === 'רישום זכויות' ? 'רישום זכויות' : 'דירה';
  }
  try {
    const parsed = JSON.parse(cv.value || '{}');
    const label = (parsed.label ?? parsed.text ?? '').toString().trim();
    if (label === 'רישום זכויות') return 'רישום זכויות';
    if (label === 'דירה') return 'דירה';
  } catch {
    /* ignore */
  }
  return null;
}

function subitemCategoryMatches(parsed: PaymentCategory | null, expected: PaymentCategory): boolean {
  if (parsed === null) return expected === 'דירה';
  return parsed === expected;
}

function parseBoardRelationIds(value: string | null | undefined): number[] {
  if (!value?.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    const ids = parsed.linkedPulseIds ?? parsed.item_ids ?? parsed.linked_item_ids ?? [];
    return (Array.isArray(ids) ? ids : [])
      .map((x: { linkedPulseId?: number | string } | number | string) => {
        if (typeof x === 'number') return x;
        if (typeof x === 'string') return parseInt(x, 10);
        return typeof x.linkedPulseId === 'number' ? x.linkedPulseId : parseInt(String(x.linkedPulseId ?? ''), 10);
      })
      .filter((id): id is number => !isNaN(id));
  } catch {
    return [];
  }
}

// ─── Fetch actual payment item ──────────────────────────────────────────────

export async function fetchActualPaymentItem(
  itemId: string
): Promise<ActualPaymentItem | null> {
  const query = `
    query GetActualPayment($itemId: ID!) {
      items(ids: [$itemId]) {
        id
        name
        column_values(ids: ["${VAT_BOARDS.actual.inputColumn}", "${ACTUAL_PAYMENTS.columns.receiptDate}", "${ACTUAL_PAYMENTS.columns.indexPaymentDate}", "${ACTUAL_PAYMENTS.columns.contracts}", "${ACTUAL_PAYMENTS.columns.contractId}", "${ACTUAL_PAYMENTS.columns.paymentCategory}", "${VAT_BOARDS.actual.rateColumn}"]) {
          id
          value
          type
          ... on BoardRelationValue {
            linked_item_ids
          }
          ... on StatusValue {
            label
          }
        }
      }
    }
  `;

  type ColumnValue = {
    id: string;
    value?: string | null;
    type: string;
    linked_item_ids?: string[];
    label?: string | null;
  };
  const data = await mondayQuery<{ items: Array<{ id: string; name: string; column_values: ColumnValue[] }> }>(query, { itemId: parseInt(itemId, 10) });

  const item = data.items?.[0];
  if (!item) {
    logger.warn('Actual payment item not found', { itemId });
    return null;
  }

  let inputCell: ParsedNumber = { state: 'missing' };
  let vatCell: ParsedNumber = { state: 'missing' };
  let receiptDate: string | null = null;
  let indexPaymentDate: string | null = null;
  let linkedContractIds: number[] = [];
  let contractIdText: string | null = null;
  let paymentCategory: PaymentCategory = 'דירה';

  for (const cv of item.column_values) {
    if (cv.id === VAT_BOARDS.actual.inputColumn) {
      inputCell = parseNumberCell(cv.value);
    } else if (cv.id === ACTUAL_PAYMENTS.columns.receiptDate) {
      try {
        const parsed = JSON.parse(cv.value || '{}');
        receiptDate = parsed.date ?? null;
      } catch {
        receiptDate = cv.value || null;
      }
    } else if (cv.id === ACTUAL_PAYMENTS.columns.indexPaymentDate) {
      try {
        const parsed = JSON.parse(cv.value || '{}');
        indexPaymentDate = parsed.date ? String(parsed.date).slice(0, 10) : null;
      } catch {
        indexPaymentDate = typeof cv.value === 'string' && cv.value.trim() ? cv.value.slice(0, 10) : null;
      }
    } else if (cv.id === ACTUAL_PAYMENTS.columns.contracts) {
      // API 2025-04+ returns value: null for board_relation; use linked_item_ids instead
      const ids = (cv as ColumnValue).linked_item_ids;
      if (ids?.length) {
        linkedContractIds = ids.map((id) => parseInt(id, 10)).filter((id) => !isNaN(id));
      } else {
        linkedContractIds = parseBoardRelationIds(cv.value ?? null);
      }
    } else if (cv.id === ACTUAL_PAYMENTS.columns.contractId) {
      try {
        const parsed = JSON.parse(cv.value || '{}');
        contractIdText = parsed.text ?? parsed.value ?? (typeof cv.value === 'string' ? cv.value : null);
      } catch {
        contractIdText = typeof cv.value === 'string' ? cv.value : null;
      }
      if (contractIdText && typeof contractIdText !== 'string') contractIdText = String(contractIdText);
    } else if (cv.id === ACTUAL_PAYMENTS.columns.paymentCategory) {
      paymentCategory = parsePaymentCategoryLabel(cv);
    } else if (cv.id === VAT_BOARDS.actual.rateColumn) {
      vatCell = parseVatRateCell(cv.value);
    }
  }

  // Fallback: if board relation is empty but contractId text column has a value, use it
  if (linkedContractIds.length === 0 && contractIdText?.trim()) {
    const parsed = parseInt(contractIdText.trim(), 10);
    if (!isNaN(parsed)) linkedContractIds = [parsed];
  }

  // Net is derived here (deriveVatAmounts, direction from VAT_BOARDS.actual) from the amount the user typed and the
  // VAT rate — independent of any display Formula column. A missing/invalid amount or VAT rate is never guessed.
  const cfg = VAT_BOARDS.actual;
  let inputIssue: string | null = null;
  if (inputCell.state !== 'ok' || inputCell.value <= 0) {
    inputIssue =
      inputCell.state === 'missing'
        ? `Missing receipt amount (${cfg.inputColumn})`
        : `Invalid receipt amount (${cfg.inputColumn}): ${inputCell.state === 'invalid' ? `"${inputCell.raw}"` : 'must be greater than 0'}`;
  } else if (vatCell.state === 'missing') {
    inputIssue = `Missing VAT percentage (${cfg.rateColumn}) — enter 0 for no VAT`;
  } else if (vatCell.state === 'invalid') {
    inputIssue = `Invalid VAT percentage (${cfg.rateColumn}): "${vatCell.raw}"`;
  }
  if (inputIssue) {
    logger.warn('VAT_INPUT_INVALID', { operation: 'applyPayment', actualPaymentItemId: itemId, reason: inputIssue });
  }
  const vatPercent = vatCell.state === 'ok' ? vatCell.value : 0;
  const derived =
    !inputIssue && inputCell.state === 'ok' ? deriveVatAmounts(cfg.direction, inputCell.value, vatPercent) : { net: 0, gross: 0 };
  const receiptAmount = derived.gross ?? 0;
  const netAmount = derived.net ?? 0;

  return {
    id: item.id,
    name: item.name ?? '',
    receiptAmount: round(receiptAmount),
    receiptAmountBeforeVat: round(netAmount),
    inputIssue,
    receiptDate,
    indexPaymentDate,
    linkedContractIds,
    paymentCategory,
    vatPercent: round(vatPercent),
  };
}

// ─── Extract contract ID ────────────────────────────────────────────────────

export function extractContractId(actualPayment: ActualPaymentItem): number | null {
  const id = actualPayment.linkedContractIds?.[0] ?? null;
  if (!id) {
    logger.warn('No linked contract on actual payment item', { itemId: actualPayment.id });
  }
  return id;
}

// ─── Find matching contractual payment items ─────────────────────────────────
// Note: Board relation columns are not supported in items_page_by_column_values,
// so we fetch items and filter by contract link in code.

export async function findMatchingContractualItems(
  contractId: number,
  paymentCategory: PaymentCategory
): Promise<ContractualPaymentItem[]> {
  type ContractualColumnValue = {
    id: string;
    value?: string | null;
    text?: string | null;
    label?: string | null;
    index?: number | null;
    linked_item_ids?: string[];
  };
  const allItems: Array<{ id: string; name: string; column_values: ContractualColumnValue[] }> = [];
  let cursor: string | null = null;

  const columnIds = [
    CONTRACTUAL_PAYMENTS.items.contractLink,
    CONTRACTUAL_PAYMENTS.items.contractualDueDate,
    CONTRACTUAL_PAYMENTS.items.indexLinkedStatus,
    CONTRACTUAL_PAYMENTS.items.interestChargeStatus,
    CONTRACTUAL_PAYMENTS.items.paymentCategory,
    VAT_BOARDS.contractual.inputColumn,
    VAT_BOARDS.contractual.rateColumn,
    CONTRACTUAL_PAYMENTS.items.legacyPrincipalBeforeVat,
  ].join('", "');

  do {
    const query: string = cursor
      ? `
        query GetContractualItemsNext($cursor: String!) {
          next_items_page(cursor: $cursor, limit: 500) {
            cursor
            items {
                id
                name
                column_values(ids: ["${columnIds}"]) {
                id
                value
                text
                ... on BoardRelationValue {
                  linked_item_ids
                }
                ... on StatusValue {
                  label
                  index
                }
              }
            }
          }
        }
      `
      : `
        query GetContractualItems($boardId: ID!) {
          boards(ids: [$boardId]) {
            items_page(limit: 500) {
              cursor
            items {
                id
                name
                column_values(ids: ["${columnIds}"]) {
                id
                value
                text
                ... on BoardRelationValue {
                  linked_item_ids
                }
                ... on StatusValue {
                  label
                  index
                }
              }
            }
            }
          }
        }
      `;

    type PageResult = { cursor: string | null; items: typeof allItems };
    let page: PageResult | undefined;
    if (cursor) {
      const data: { next_items_page: PageResult } = await mondayQuery(query, { cursor });
      page = data.next_items_page;
    } else {
      const data: { boards: Array<{ items_page: PageResult }> } = await mondayQuery(query, { boardId: CONTRACTUAL_PAYMENTS.boardId });
      page = data.boards?.[0]?.items_page;
    }
    cursor = page?.cursor ?? null;
    allItems.push(...(page?.items ?? []));
  } while (cursor);

  const items = allItems.filter((item) => {
    const cv = item.column_values.find((c) => c.id === CONTRACTUAL_PAYMENTS.items.contractLink);
    if (!cv) return false;
    // API 2025-04+ returns value: null for board_relation; use linked_item_ids instead
    const ids = cv.linked_item_ids;
    if (ids?.length) {
      const linked = ids.map((id) => parseInt(id, 10)).filter((id) => !isNaN(id));
      return linked.includes(contractId);
    }
    if (!cv.value) return false;
    try {
      const parsed = JSON.parse(cv.value);
      const parsedIds = parsed.linkedPulseIds ?? parsed.item_ids ?? [];
      const linked = Array.isArray(parsedIds)
        ? parsedIds.map((x: { linkedPulseId?: number } | number) =>
            typeof x === 'number' ? x : x.linkedPulseId
          ).filter((id): id is number => typeof id === 'number')
        : [];
      return linked.includes(contractId);
    } catch {
      return false;
    }
  });

  if (items.length === 0) {
    logger.warn('No contractual payment items found for contract', { contractId });
    return [];
  }

  /** Parse payment order from item name — used as tie-breaker when due dates match. */
  function parsePaymentOrder(name: string): number {
    const match = name?.trim().match(/^(\d+)/);
    return match ? parseInt(match[1], 10) : 999;
  }

  /** Earliest due date first (`date_mm0t3zcj`); missing/invalid dates last. */
  function sortKeyDueDate(iso: string | null): number {
    if (!iso?.trim()) return Number.POSITIVE_INFINITY;
    const t = new Date(iso).getTime();
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
  }

  const contractual: ContractualPaymentItem[] = [];
  for (const item of items) {
    let contractualDueDate: string | null = null;
    let rowPaymentCategory: PaymentCategory = 'דירה';
    let indexLinkedCv: ContractualColumnValue | undefined;
    let interestChargeCv: ContractualColumnValue | undefined;
    const vatInputs: ContractualPaymentItem['vatInputs'] = {
      input: { state: 'missing' },
      rate: { state: 'missing' },
      legacyNet: { state: 'missing' },
    };

    for (const cv of item.column_values) {
      if (cv.id === VAT_BOARDS.contractual.inputColumn) vatInputs.input = parseNumberCell(cv.value);
      else if (cv.id === VAT_BOARDS.contractual.rateColumn) vatInputs.rate = parseVatRateCell(cv.value);
      else if (cv.id === CONTRACTUAL_PAYMENTS.items.legacyPrincipalBeforeVat) vatInputs.legacyNet = parseNumberCell(cv.value);
      try {
        const parsed = JSON.parse(cv.value || '{}');
        if (cv.id === CONTRACTUAL_PAYMENTS.items.contractualDueDate) {
          contractualDueDate = parsed.date ?? null;
        } else if (cv.id === CONTRACTUAL_PAYMENTS.items.paymentCategory) {
          rowPaymentCategory = parsePaymentCategoryLabel(cv as ContractualColumnValue);
        } else if (cv.id === CONTRACTUAL_PAYMENTS.items.indexLinkedStatus) {
          indexLinkedCv = cv as ContractualColumnValue;
        } else if (cv.id === CONTRACTUAL_PAYMENTS.items.interestChargeStatus) {
          interestChargeCv = cv as ContractualColumnValue;
        }
      } catch {
        if (cv.id === CONTRACTUAL_PAYMENTS.items.contractualDueDate) {
          contractualDueDate = cv.value ?? null;
        } else if (cv.id === CONTRACTUAL_PAYMENTS.items.paymentCategory) {
          rowPaymentCategory = parsePaymentCategoryLabel(cv as ContractualColumnValue);
        } else if (cv.id === CONTRACTUAL_PAYMENTS.items.indexLinkedStatus) {
          indexLinkedCv = cv as ContractualColumnValue;
        } else if (cv.id === CONTRACTUAL_PAYMENTS.items.interestChargeStatus) {
          interestChargeCv = cv as ContractualColumnValue;
        }
      }
    }

    const [indexLinkedStatus, interestChargeStatus] = await Promise.all([
      resolveVxStatus(
        indexLinkedCv,
        CONTRACTUAL_PAYMENTS.boardId,
        CONTRACTUAL_PAYMENTS.items.indexLinkedStatus
      ),
      resolveVxStatus(
        interestChargeCv,
        CONTRACTUAL_PAYMENTS.boardId,
        CONTRACTUAL_PAYMENTS.items.interestChargeStatus
      ),
    ]);

    const paymentOrder = parsePaymentOrder(item.name ?? '');

    contractual.push({
      id: item.id,
      name: item.name ?? '',
      paymentOrder,
      vatInputs,
      contractualDueDate,
      indexLinkedStatus,
      interestChargeStatus,
      paymentCategory: rowPaymentCategory,
    });
  }

  const filtered = contractual.filter((c) => c.paymentCategory === paymentCategory);

  filtered.sort((a, b) => {
    const da = sortKeyDueDate(a.contractualDueDate);
    const db = sortKeyDueDate(b.contractualDueDate);
    if (da !== db) return da - db;
    return a.paymentOrder - b.paymentOrder;
  });

  return filtered;
}

// ─── Fetch contract details (interest rate, base index) ──────────────────────

export interface ContractDetails {
  interestRatePercent: number;
  /** Contract base index DATE (takes precedence over the numeric base). Resolved from CBS only when needed. */
  baseIndexDate: string | null;
  /** Explicitly configured, valid numeric base index (> 0). Null when absent or invalid. Never defaulted. */
  numericBaseIndex: number | null;
  /** Why no usable base index is configured (only meaningful when baseIndexDate is null). */
  baseIndexIssue: string | null;
  /** Persisted resolved base index (numeric_mma0ssdh). Valid value takes precedence over everything else. */
  persistedBaseIndex: number | null;
  /** Set when the persisted column holds a non-empty but invalid value (fails when a base index is required). */
  persistedBaseIndexIssue: string | null;
}

type ConfiguredBaseIndex =
  | { state: 'missing' }
  | { state: 'invalid'; raw: string }
  | { state: 'ok'; value: number };

/** Numeric base index column: absent/blank = not configured; must otherwise be a finite number > 0. */
function parseConfiguredBaseIndex(raw: string | null | undefined): ConfiguredBaseIndex {
  if (raw == null || raw.trim() === '') return { state: 'missing' };
  let v: unknown = raw;
  try {
    const parsed = JSON.parse(raw);
    v = parsed !== null && typeof parsed === 'object' ? (parsed as { value?: unknown }).value : parsed;
  } catch {
    // not JSON — use the raw text
  }
  if (v == null || (typeof v === 'string' && v.trim() === '')) return { state: 'missing' };
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  return Number.isFinite(n) && n > 0 ? { state: 'ok', value: n } : { state: 'invalid', raw: String(v) };
}

function persistedIssue(p: ConfiguredBaseIndex): string | null {
  return p.state === 'invalid'
    ? `The contract's resolved base index (${CONTRACTS_BOARD.columns.resolvedBaseIndex}) "${p.raw}" is not a positive number`
    : null;
}

/** Reads the contract's interest rate and base-index configuration from monday. Makes no CBS request. */
export async function fetchContractDetails(contractId: number): Promise<ContractDetails | null> {
  const irCol = CONTRACTS_BOARD.columns.interestRatePercent;
  const biCol = CONTRACTS_BOARD.columns.baseIndex;
  const bidCol = CONTRACTS_BOARD.columns.baseIndexDate;
  const rbCol = CONTRACTS_BOARD.columns.resolvedBaseIndex;

  const query = `
    query GetContract($itemId: ID!) {
      items(ids: [$itemId]) {
        id
        column_values(ids: ["${irCol}", "${biCol}", "${bidCol}", "${rbCol}"]) {
          id
          value
        }
      }
    }
  `;

  const data = await mondayQuery<{ items: Array<{ column_values: Array<{ id: string; value: string }> }> }>(query, {
    itemId: contractId,
  });

  const item = data.items?.[0];
  if (!item) {
    logger.warn('Contract not found', { contractId });
    return null;
  }

  let interestRatePercent = 0;
  let numericBase: ConfiguredBaseIndex = { state: 'missing' };
  let persistedBase: ConfiguredBaseIndex = { state: 'missing' };
  let baseIndexDateIso: string | null = null;

  for (const cv of item.column_values) {
    if (cv.id === biCol) {
      numericBase = parseConfiguredBaseIndex(cv.value);
      continue;
    }
    if (cv.id === rbCol) {
      persistedBase = parseConfiguredBaseIndex(cv.value);
      continue;
    }
    try {
      const parsed = JSON.parse(cv.value || '{}');
      if (cv.id === irCol) {
        const val = parseFloat(parsed.value ?? parsed) || 0;
        interestRatePercent = val;
      } else if (cv.id === bidCol && parsed.date) {
        baseIndexDateIso = String(parsed.date).slice(0, 10);
      }
    } catch {
      if (cv.id === irCol) {
        const val = parseFloat(cv.value ?? '') || 0;
        interestRatePercent = val;
      }
    }
  }

  const baseIndexIssue =
    baseIndexDateIso || numericBase.state === 'ok'
      ? null
      : numericBase.state === 'invalid'
        ? `The contract base index "${numericBase.raw}" is not a positive number and no base index date is set`
        : 'The contract has neither a base index date nor a numeric base index';

  return {
    interestRatePercent,
    baseIndexDate: baseIndexDateIso,
    numericBaseIndex: numericBase.state === 'ok' ? numericBase.value : null,
    baseIndexIssue,
    persistedBaseIndex: persistedBase.state === 'ok' ? persistedBase.value : null,
    persistedBaseIndexIssue: persistedIssue(persistedBase),
  };
}

/**
 * The contract base index, only when it is actually needed. Precedence:
 *  1. the persisted resolved base index (numeric_mma0ssdh) — used as-is, no CBS request; an invalid value stops
 *     the operation (never silently replaced);
 *  2. the base index date (resolved from CBS — a failure stops the operation, no numeric fallback);
 *  3. the explicitly configured numeric base (no CBS request).
 * Never defaulted. `source` tells the caller whether the value is new and should be persisted.
 */
export async function resolveBaseIndex(
  details: ContractDetails | null,
  resolver: IndexResolver
): Promise<{ value: number; period: string | null; source: 'persisted' | 'date' | 'numeric' }> {
  if (!details) {
    throw constructionIndexUnavailable('base', null, 'Contract not found: its base index cannot be determined');
  }
  if (details.persistedBaseIndexIssue) {
    throw constructionIndexUnavailable('base', null, details.persistedBaseIndexIssue);
  }
  if (details.persistedBaseIndex !== null) {
    return { value: details.persistedBaseIndex, period: null, source: 'persisted' };
  }
  if (details.baseIndexDate) {
    const r = await resolver.getConstructionIndexForDate(details.baseIndexDate, 'base');
    return { value: r.value, period: r.period, source: 'date' };
  }
  if (details.numericBaseIndex !== null) return { value: details.numericBaseIndex, period: null, source: 'numeric' };
  throw constructionIndexUnavailable('base', null, details.baseIndexIssue ?? 'The contract base index is not available');
}

export interface IndexValues {
  currentIndex: number;
  currentIndexPeriod: string;
  baseIndex: number;
  baseIndexPeriod: string | null;
  baseIndexSource: 'persisted' | 'date' | 'numeric';
}

/** Lazily resolves the base + current index; the first call fetches (at most one CBS series request), later calls reuse. */
export type IndexValuesProvider = () => Promise<IndexValues>;

export function createIndexValuesProvider(options: {
  contractDetails: ContractDetails | null;
  /** Effective index date: payment date / index override (settlement) or today (statement). */
  paymentDate: string;
  resolver: IndexResolver;
}): IndexValuesProvider {
  let cached: Promise<IndexValues> | null = null;
  return () =>
    (cached ??= (async () => {
      const base = await resolveBaseIndex(options.contractDetails, options.resolver);
      const current = await options.resolver.getConstructionIndexForDate(options.paymentDate, 'current');
      return {
        currentIndex: current.value,
        currentIndexPeriod: current.period,
        baseIndex: base.value,
        baseIndexPeriod: base.period,
        baseIndexSource: base.source,
      };
    })());
}

// ─── Get previous subitem (the one before the next we create) ────────────────

interface PreviousSubitemBalances {
  remainingPrincipal: number;
  remainingInterest: number;
  remainingIndexation: number;
  /** Number of earlier settlement subitems of this line (sizes the rounding-reconciliation tolerance). */
  previousReceiptCount: number;
}

export interface ContractualAmounts {
  /** Original net (pre-VAT) principal — what settlement allocates against. May be negative (credit). */
  net: number;
  /** Amount including VAT for display, or null when it cannot be derived. */
  gross: number | null;
  /** The line's own explicitly configured VAT rate (0 is valid), or null when none is configured. */
  rate: number | null;
  source: 'derived' | 'legacy-net';
}

/**
 * - 'settlement': strict. Used when a receipt is applied. Missing/invalid required inputs throw `VatInputError`.
 * - 'statement': PDF for a line with no receipts yet. Strict for lines that use the new inputs, but a historical
 *   line with nothing configured at all keeps its previous presentation (principal 0).
 * - 'settled': the line already has settlement subitems (balances come from them). Never throws: the amounts are
 *   best effort and only used for display (credit flag, VAT-rate display).
 */
export type ContractualAmountsMode = 'settlement' | 'statement' | 'settled';

/**
 * The single place that derives the net/gross principal of a contractual line, for settlement AND the PDF.
 *
 * - The line has an explicit VAT rate (0 is valid): amounts come from `deriveVatAmounts` with the direction and
 *   input column configured in `VAT_BOARDS.contractual`. A differing legacy net (stale) is only logged.
 * - No VAT rate configured (existing lines) and a legacy net exists: HISTORICAL FALLBACK — the old stored net
 *   (`legacyPrincipalBeforeVat`, to be deleted) is used exactly as it is.
 * - Anything else required but missing/invalid: fails (never treated as 0), per `mode`.
 *
 * Settled lines never need an original principal for balances (they come from the previous subitem), so a later
 * VAT-rate or amount edit cannot alter existing balances.
 */
export function resolveContractualAmounts(item: ContractualPaymentItem, mode: ContractualAmountsMode): ContractualAmounts {
  const cfg = VAT_BOARDS.contractual;
  const { input, rate, legacyNet } = item.vatInputs;
  const label = `Contractual payment "${item.name}" (item ${item.id})`;
  const legacyValue = legacyNet.state === 'ok' ? round(legacyNet.value) : null;
  const rateValue = rate.state === 'ok' ? rate.value : null;
  const inputValue = input.state === 'ok' ? input.value : null;

  const fail = (reason: string): ContractualAmounts => {
    if (mode === 'settled') {
      // Display-only best effort for a line that is already settled: never a new failure for a valid history.
      const d = inputValue !== null ? deriveVatAmounts(cfg.direction, inputValue, rateValue) : { net: null, gross: null };
      return { net: d.net ?? legacyValue ?? 0, gross: d.gross, rate: rateValue, source: d.net !== null ? 'derived' : 'legacy-net' };
    }
    logger.warn('VAT_INPUT_INVALID', { operation: mode === 'settlement' ? 'applyPayment' : 'buildPaymentStatement', contractualItemId: item.id, reason });
    throw new VatInputError(`${label}: ${reason}`);
  };

  if (rate.state === 'invalid') return fail(`invalid VAT percentage (${cfg.rateColumn}) "${rate.raw}"`);

  if (inputValue !== null) {
    const d = deriveVatAmounts(cfg.direction, inputValue, rateValue);
    if (d.net !== null) {
      if (legacyValue !== null && Math.abs(legacyValue - d.net) > 0.01) {
        logger.warn('VAT_NET_MISMATCH', {
          contractualItemId: item.id,
          legacyNet: legacyValue,
          calculatedNet: d.net,
          note: 'the legacy stored net differs; the value derived from the input amount is used',
        });
      }
      return { net: d.net, gross: d.gross, rate: rateValue, source: 'derived' };
    }
    // The input needs a VAT rate to derive the net and none is configured → historical line.
  } else if (input.state === 'invalid') {
    return fail(`invalid amount (${cfg.inputColumn}) "${input.raw}"`);
  } else if (rateValue !== null && cfg.direction === 'grossToNet') {
    return fail(`VAT percentage is set but the amount including VAT (${cfg.inputColumn}) is missing`);
  } else if (rateValue !== null) {
    return fail(`VAT percentage is set but the amount before VAT (${cfg.inputColumn}) is missing`);
  }

  // No VAT rate configured → existing line: historical fallback to the stored net.
  if (legacyValue !== null) {
    return { net: legacyValue, gross: cfg.direction === 'grossToNet' ? inputValue : null, rate: null, source: 'legacy-net' };
  }
  if (legacyNet.state === 'invalid') return fail(`invalid legacy principal before VAT (${CONTRACTUAL_PAYMENTS.items.legacyPrincipalBeforeVat}) "${legacyNet.raw}"`);
  if (mode === 'statement') {
    // Historical presentation: a line with nothing configured has always been shown with principal 0.
    return { net: 0, gross: inputValue, rate: null, source: 'legacy-net' };
  }
  return fail(`no principal: ${cfg.inputColumn}/${CONTRACTUAL_PAYMENTS.items.legacyPrincipalBeforeVat} are empty and no VAT percentage (${cfg.rateColumn}) is set`);
}

export async function getPreviousSubitemBalances(
  parentItemId: string,
  /** Original net principal, or a resolver called ONLY when the line has no previous subitem (i.e. is unsettled). */
  parentOriginalPrincipalOrResolver: number | (() => number),
  paymentCategory: PaymentCategory
): Promise<PreviousSubitemBalances> {
  const parentOriginalPrincipal =
    typeof parentOriginalPrincipalOrResolver === 'number' ? parentOriginalPrincipalOrResolver : 0;
  const sub = CONTRACTUAL_PAYMENTS.subitems;
  const query = `
    query GetSubitems($parentId: ID!) {
      items(ids: [$parentId]) {
        subitems {
          name
          column_values(ids: ["${sub.remainingPrincipal}", "${sub.remainingInterest}", "${sub.remainingIndexLinkage}", "${sub.paymentCategory}"]) {
            id
            value
            ... on StatusValue {
              label
            }
          }
          created_at
        }
      }
    }
  `;

  const data = await mondayQuery<{
    items: Array<{
      subitems: Array<{
        name: string;
        column_values: Array<{ id: string; value: string; label?: string | null }>;
        created_at: string;
      }>;
    }>;
  }>(query, { parentId: parentItemId });

  const rawSubitems = data.items?.[0]?.subitems ?? [];

  const matching = rawSubitems.filter((s) => {
    const catCv = s.column_values.find((c) => c.id === sub.paymentCategory);
    const parsed = catCv ? parseSubitemPaymentCategoryValue(catCv) : null;
    return subitemCategoryMatches(parsed, paymentCategory);
  });

  if (matching.length === 0) {
    return {
      remainingPrincipal:
        typeof parentOriginalPrincipalOrResolver === 'number'
          ? parentOriginalPrincipalOrResolver
          : parentOriginalPrincipalOrResolver(),
      remainingInterest: 0,
      remainingIndexation: 0,
      previousReceiptCount: 0,
    };
  }

  const latest = matching.sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  )[0];

  let remainingPrincipal = parentOriginalPrincipal;
  let remainingInterest = 0;
  let remainingIndexation = 0;

  for (const cv of latest.column_values) {
    try {
      const parsed = JSON.parse(cv.value || '{}');
      const val = round(parseFloat(parsed.value ?? parsed) || 0);
      if (cv.id === sub.remainingPrincipal) remainingPrincipal = val;
      else if (cv.id === sub.remainingInterest) remainingInterest = val;
      else if (cv.id === sub.remainingIndexLinkage) remainingIndexation = val;
    } catch {
      const val = round(parseFloat(cv.value) || 0);
      if (cv.id === sub.remainingPrincipal) remainingPrincipal = val;
      else if (cv.id === sub.remainingInterest) remainingInterest = val;
      else if (cv.id === sub.remainingIndexLinkage) remainingIndexation = val;
    }
  }

  return {
    remainingPrincipal,
    remainingInterest,
    remainingIndexation,
    previousReceiptCount: matching.length,
  };
}

// ─── Charges accrued on the nominal principal actually settled ────────────────
//
// Both new charges are calculated on the NOMINAL principal that a receipt actually settles — never on the receipt
// itself (which already contains the charges) and never on an indexed principal:
//
//   interest   = principal settled × ρ      ρ = annual rate / 365 × late days (0 within the 7-day grace period; beyond it all days count)
//   indexation = principal settled × μ      μ = max(current index / contract base index − 1, 0)
//   receipt    = principal settled × (1 + ρ + μ)   →   principal settled = receipt / (1 + ρ + μ)
//
// Previously outstanding interest and indexation are always paid first; only the money left after them settles
// principal and accrues new charges. A receipt that settles no principal creates no new charge. Splitting a
// payment into several receipts under identical conditions therefore does not change the total payable (apart from
// the documented cent rounding).

// ─── Compute interest (7-day grace) ───────────────────────────────────────────
const GRACE_DAYS = 7;

/** Calendar days from due date used in the interest formula (after grace); never negative. */
function computeInterestLateDays(
  interestBaseAmount: number,
  contractualDueDate: string | null,
  paymentDate: string
): number {
  if (!contractualDueDate || interestBaseAmount <= 0) return 0;

  const due = new Date(contractualDueDate);
  const paid = new Date(paymentDate);
  const diffMs = paid.getTime() - due.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays <= GRACE_DAYS) return 0;

  return diffDays;
}

/**
 * Rounding policy (all amounts in integer cents; one deterministic half-up rule):
 *  - each new charge is rounded ONCE from its exact closed form; the principal settled is the remainder of the
 *    money, so every cent received is allocated (conservation) and principal can never exceed what remains;
 *  - when the money reaches the payoff of the remaining principal within a small tolerance, the line is settled
 *    and the shortfall (a rounding difference) is taken from the NEW charges — indexation first, then interest —
 *    and logged. It is never taken from principal and never exceeds the new charges, so no charge goes negative;
 *  - the tolerance is 2 cents plus 1 cent per earlier receipt of the line (each earlier receipt can add at most one
 *    cent of rounding noise), capped; a bigger shortfall stays outstanding as genuine debt.
 */
export const ROUNDING_TOLERANCE_BASE_CENTS = 2;
export const ROUNDING_TOLERANCE_MAX_CENTS = 25;

export function roundingToleranceCents(previousReceipts: number): number {
  return Math.min(ROUNDING_TOLERANCE_BASE_CENTS + Math.max(previousReceipts, 0), ROUNDING_TOLERANCE_MAX_CENTS);
}

const toCents = (euros: number): number => Math.round(euros * 100);
/** Half-up; the epsilon only guards binary-float ties such as 0.285 × 100. */
const roundHalfUpCents = (value: number): number => Math.floor(value + 0.5 + 1e-9);

export interface ExtractedCharges {
  /** NEW interest accrued by this receipt (euros), to be added to the previously outstanding interest. */
  interest: number;
  /** NEW indexation accrued by this receipt (euros), to be added to the previously outstanding indexation. */
  indexation: number;
  /** True when the money covers the whole remaining principal plus its charges (rounding tolerance included). */
  settlesAll: boolean;
  /** Cents of rounding shortfall absorbed from the new charges when settling (0 otherwise). */
  reconciledCents: number;
}

/** The money of a payoff request (PDF): large enough to cover any line, small enough for exact cent arithmetic. */
export const PAYOFF_MONEY = 1e12;

/**
 * New interest and indexation caused by `money` being received against a line whose remaining NOMINAL principal is
 * `remainingPrincipal`. `rho` / `mu` are the interest and index factors of this receipt (see above).
 * Pure function — the allocation itself (interest → indexation → principal) is done by `allocatePayment`.
 */
export function extractCharges(input: {
  money: number;
  remainingPrincipal: number;
  priorInterest: number;
  priorIndexation: number;
  rho: number;
  mu: number;
  toleranceCents?: number;
}): ExtractedCharges {
  const none: ExtractedCharges = { interest: 0, indexation: 0, settlesAll: false, reconciledCents: 0 };
  const principal = toCents(input.remainingPrincipal);
  // Previously outstanding charges are paid first; only what is left can settle principal.
  const money = Math.max(toCents(input.money) - toCents(input.priorInterest) - toCents(input.priorIndexation), 0);
  if (principal <= 0 || money <= 0) return none;

  const rho = Math.max(input.rho, 0);
  const mu = Math.max(input.mu, 0);
  const fullInterest = roundHalfUpCents(principal * rho);
  const fullIndexation = roundHalfUpCents(principal * mu);
  const payoff = principal + fullInterest + fullIndexation;
  // A rounding shortfall can only be absorbed by the NEW charges — never by principal — so it is limited to what
  // those charges amount to (0 when the line accrues none). This also keeps both charges non-negative.
  const absorbable = Math.min(input.toleranceCents ?? ROUNDING_TOLERANCE_BASE_CENTS, fullInterest + fullIndexation);

  if (money >= payoff - absorbable) {
    let shortfall = Math.max(payoff - money, 0);
    let indexation = fullIndexation;
    let interest = fullInterest;
    const fromIndexation = Math.min(shortfall, indexation);
    indexation -= fromIndexation;
    shortfall -= fromIndexation;
    interest -= shortfall;
    return {
      interest: interest / 100,
      indexation: indexation / 100,
      settlesAll: true,
      reconciledCents: Math.max(payoff - money, 0),
    };
  }

  const sigma = 1 + rho + mu;
  let interest = roundHalfUpCents((money * rho) / sigma);
  let indexation = roundHalfUpCents((money * mu) / sigma);
  const excess = interest + indexation - money; // only possible for a few cents of money with large factors
  if (excess > 0) {
    const fromIndexation = Math.min(excess, indexation);
    indexation -= fromIndexation;
    interest -= excess - fromIndexation;
  }
  return { interest: interest / 100, indexation: indexation / 100, settlesAll: false, reconciledCents: 0 };
}

// ─── Compute balances before payment ─────────────────────────────────────────

export async function computeBalancesBeforePayment(
  parentItemId: string,
  contractualItem: ContractualPaymentItem,
  /** Effective date for index / subitem name (may use index override column on actual payment). */
  paymentDate: string,
  /** Actual receipt date (`date_mm0tny6b`) for late-days vs contractual due — not the index override. */
  receiptDateForLateDays: string,
  /** Money (pre-VAT) available to this contractual item; PAYOFF_MONEY asks for the payoff (PDF). */
  actualPaymentAmountForThisItem: number,
  contractDetails: ContractDetails | null,
  /** Called only when this line actually needs the indices (index-linked and not already settled). */
  getIndexValues: IndexValuesProvider,
  /** Original net principal of an unsettled line (called only when the line has no previous subitem). */
  resolvePrincipal: (item: ContractualPaymentItem) => number = (item) => resolveContractualAmounts(item, 'settlement').net
): Promise<{ balances: BalancesBeforePayment; remaining: RemainingBalances }> {
  const previous = await getPreviousSubitemBalances(
    parentItemId,
    () => resolvePrincipal(contractualItem),
    contractualItem.paymentCategory
  );

  const remainingPrincipalBefore = previous.remainingPrincipal;

  /** רישום זכויות: no interest, no indexation; separate balance stream from apartment. */
  if (contractualItem.paymentCategory === 'רישום זכויות') {
    const balances: BalancesBeforePayment = {
      remainingPrincipalBefore,
      remainingInterestBefore: 0,
      remainingIndexationBefore: 0,
      interestLateDays: 0,
      indexChangePercent: 0,
      currentIndexValue: 0,
      indexationBaseIndex: 0,
      currentIndexPeriod: null,
    };
    const remaining: RemainingBalances = {
      principal: remainingPrincipalBefore,
      interest: 0,
      indexation: 0,
    };
    return { balances, remaining };
  }

  const interestRatePercent = contractDetails?.interestRatePercent ?? 0;

  // Gate for the lazy index retrieval only (a line with nothing left to settle needs no index).
  const paymentBaseAmount = round(
    Math.min(
      Math.max(actualPaymentAmountForThisItem, 0),
      Math.max(remainingPrincipalBefore, 0)
    )
  );

  // Indices are retrieved lazily: only index-linked (V) lines need them, and a line that is already
  // settled (nothing to allocate — the settlement loop skips it) needs none. A missing/unavailable index
  // throws (IndexUnavailableError) before anything is written; it is never defaulted.
  const indexLinked = contractualItem.indexLinkedStatus !== 'X';
  const alreadySettled =
    paymentBaseAmount === 0 &&
    round(remainingPrincipalBefore + previous.remainingInterest + previous.remainingIndexation) === 0;
  const indexValues: IndexValues | null = indexLinked && !alreadySettled ? await getIndexValues() : null;
  const currentIndex = indexValues?.currentIndex ?? null;
  const previousIndex = indexValues?.baseIndex ?? null;

  // Interest factor ρ: annual rate / 365 × late days (0 within the grace period or when interest is off).
  const interestLateDays = contractualItem.interestChargeStatus === "X"
    ? 0
    : computeInterestLateDays(
      paymentBaseAmount,
      contractualItem.contractualDueDate,
      receiptDateForLateDays
    );
  const rho = (interestRatePercent / 100 / 365) * interestLateDays;

  // Index factor μ: index increase over the contract base index; never negative (floor 0).
  const hasIndex = currentIndex !== null && previousIndex !== null && previousIndex > 0;
  const mu = hasIndex ? Math.max((currentIndex - previousIndex) / previousIndex, 0) : 0;
  const indexChangePercent = hasIndex ? round((currentIndex / previousIndex - 1) * 100) : 0;

  const charges = extractCharges({
    money: actualPaymentAmountForThisItem,
    remainingPrincipal: remainingPrincipalBefore,
    priorInterest: previous.remainingInterest,
    priorIndexation: previous.remainingIndexation,
    rho,
    mu,
    toleranceCents: roundingToleranceCents(previous.previousReceiptCount),
  });
  if (charges.reconciledCents > 0) {
    logger.warn('ROUNDING_RECONCILED', {
      contractualItemId: contractualItem.id,
      shortfallCents: charges.reconciledCents,
      toleranceCents: roundingToleranceCents(previous.previousReceiptCount),
      note: 'a rounding shortfall was absorbed from the new charges to settle the line',
    });
  }
  logger.info('Charges on settled principal', {
    contractualItemId: contractualItem.id,
    lateDays: interestLateDays,
    rho,
    mu,
    newInterest: charges.interest,
    newIndexation: charges.indexation,
    settlesAll: charges.settlesAll,
  });
  const remainingInterestBefore = round(previous.remainingInterest + charges.interest);
  const remainingIndexationBefore = round(previous.remainingIndexation + charges.indexation);

  const balances: BalancesBeforePayment = {
    remainingPrincipalBefore,
    remainingInterestBefore,
    remainingIndexationBefore,
    interestLateDays,
    indexChangePercent,
    currentIndexValue: currentIndex,
    indexationBaseIndex: previousIndex,
    currentIndexPeriod: indexValues?.currentIndexPeriod ?? null,
  };

  const remaining: RemainingBalances = {
    principal: remainingPrincipalBefore,
    interest: remainingInterestBefore,
    indexation: remainingIndexationBefore,
  };

  return { balances, remaining };
}

// ─── Allocate payment amount by priority (interest → indexation → principal) ─

export function allocatePayment(
  amount: number,
  initialBalances: RemainingBalances
): AllocationResult {
  let remaining = round(amount);
  const { interest, indexation } = initialBalances;
  const principal = initialBalances.principal;

  let interestPaid = 0;
  if (interest > 0) {
    interestPaid = round(Math.min(remaining, interest));
    remaining = round(remaining - interestPaid);
  }

  let indexationPaid = 0;
  if (indexation > 0) {
    indexationPaid = round(Math.min(remaining, indexation));
    remaining = round(remaining - indexationPaid);
  }

  let principalPaid = 0;
  if (principal > 0) {
    principalPaid = round(Math.min(remaining, principal));
    remaining = round(remaining - principalPaid);
  } else if (principal < 0) {
    const credit = -principal;
    const absorb = round(Math.min(remaining, credit));
    principalPaid = absorb;
    remaining = round(remaining - absorb);
  }

  const remainingPrincipal =
    principal > 0
      ? round(principal - principalPaid)
      : principal < 0
        ? round(principal + principalPaid)
        : round(principal);
  const remainingInterest = round(interest - interestPaid);
  const remainingIndexation = round(indexation - indexationPaid);

  const amountUsed = round(interestPaid + indexationPaid + principalPaid);

  return {
    principalPaid,
    interestPaid,
    indexationPaid,
    remainingPrincipal,
    remainingInterest,
    remainingIndexation,
    amountUsed,
  };
}

// ─── Create subitem payload ──────────────────────────────────────────────────

export function createSubitemPayload(
  paymentDate: string,
  allocation: AllocationResult,
  balancesBefore: BalancesBeforePayment,
  actualPaymentName: string,
  actualPaymentItemId: string,
  /** Same as actual payment board receipt (numeric_mm0tyhpc); repeated on each subitem when split */
  originalActualReceiptTotal: number,
  isPartOfSplitPayment: boolean,
  paymentCategory: PaymentCategory,
  /** % מע"מ from actual payment — copied to subitem and used for יתרת תשלום אחרי מע"מ */
  vatPercent: number,
  /** Informational only (VAT-inclusive). Written only when > 0; never read back by settlement. */
  overpaymentAfterVat = 0
): SubitemPayload {
  const sub = CONTRACTUAL_PAYMENTS.subitems;
  /** Pre-VAT amounts actually allocated in this subitem (same as mm1bkqds + mm19panw + mm1srrt5). */
  const paidThisLinePreVat =
    allocation.interestPaid + allocation.indexationPaid + allocation.principalPaid;
  const remainingPaymentAfterVat = round(paidThisLinePreVat * vatGrossMultiplier(vatPercent));
  const splitPaymentAfterVat = round(paidThisLinePreVat * vatGrossMultiplier(vatPercent));
  // Monday API: numerics/text as plain strings; status/color needs a JSON object in the outer column_values .
  const columnValues: Record<string, unknown> = {
    [sub.actualPaymentName]: actualPaymentName || '',
    [sub.actualPaymentItemId]: actualPaymentItemId || '',
    [sub.paymentCategory]: { label: paymentCategory },
    [sub.originalActualReceiptTotal]: String(round(originalActualReceiptTotal)),
    [sub.actualReceipt]: String(round(paidThisLinePreVat)),
    [sub.splitPaymentAfterVat]: String(splitPaymentAfterVat),
    [sub.remainingPrincipalBeforePayment]: String(balancesBefore.remainingPrincipalBefore),
    [sub.remainingInterestBeforePayment]: String(balancesBefore.remainingInterestBefore),
    [sub.remainingIndexationBeforePayment]: String(balancesBefore.remainingIndexationBefore),
    [sub.interest]: String(allocation.interestPaid),
    [sub.indexLinkage]: String(allocation.indexationPaid),
    [sub.principalPayment]: String(allocation.principalPaid),
    [sub.interestLateDays]: String(balancesBefore.interestLateDays),
    [sub.indexChangePercent]: String(balancesBefore.indexChangePercent),
    [sub.remainingInterest]: String(allocation.remainingInterest),
    [sub.remainingIndexLinkage]: String(allocation.remainingIndexation),
    [sub.remainingPrincipal]: String(allocation.remainingPrincipal),
    [sub.vatPercent]: String(round(vatPercent)),
    [sub.remainingPaymentAfterVat]: String(remainingPaymentAfterVat),
  };
  // Index columns are written only when an index was actually used; otherwise they stay empty (never invented).
  if (balancesBefore.currentIndexValue !== null) {
    columnValues[sub.currentIndexValue] = String(round(balancesBefore.currentIndexValue));
  }
  if (balancesBefore.indexationBaseIndex !== null) {
    columnValues[sub.indexationBaseIndex] = String(round(balancesBefore.indexationBaseIndex));
  }
  // The index period actually used (MM-YYYY, from the resolver — may be earlier than the requested one).
  if (balancesBefore.currentIndexValue !== null && balancesBefore.currentIndexPeriod !== null) {
    columnValues[sub.currentIndexPeriod] = balancesBefore.currentIndexPeriod;
  }
  if (overpaymentAfterVat > 0) {
    columnValues[sub.overpaymentAfterVat] = String(overpaymentAfterVat);
  }
  if (isPartOfSplitPayment) {
    // Status index 1 = "כן" on this column; must be an object, not a stringified blob (create_subitem stringifies column_values once).
    columnValues[sub.splitPaymentIndicator] = { index: 1 };
  }
  return {
    name: formatDateForDisplay(paymentDate),
    columnValues,
  };
}

// ─── Create subitem via API ──────────────────────────────────────────────────

export async function createSubitem(
  parentItemId: string,
  payload: SubitemPayload
): Promise<string> {
  const columnValuesJson = JSON.stringify(payload.columnValues);

  const mutation = `
    mutation CreateSubitem($parentId: ID!, $itemName: String!, $columnValues: JSON!) {
      create_subitem(
        parent_item_id: $parentId,
        item_name: $itemName,
        column_values: $columnValues
      ) {
        id
      }
    }
  `;

  const data = await mondayQuery<{ create_subitem: { id: string } }>(mutation, {
    parentId: parseInt(parentItemId, 10),
    itemName: payload.name,
    columnValues: columnValuesJson,
  });

  const id = data.create_subitem?.id;
  if (!id) {
    throw new Error('Failed to create subitem: no ID returned');
  }

  return id;
}

type ContractualPaymentStatusLabel = 'הושלם' | 'חלקי';

/** After a payment is applied: fully closed when all remaining buckets are 0, else partial. */
export function contractualPaymentStatusFromAllocation(
  allocation: AllocationResult
): ContractualPaymentStatusLabel {
  const totalRemaining = round(
    allocation.remainingPrincipal +
      allocation.remainingInterest +
      allocation.remainingIndexation
  );
  return totalRemaining === 0 ? 'הושלם' : 'חלקי';
}

async function updateContractualPaymentStatus(
  itemId: string,
  statusLabel: ContractualPaymentStatusLabel
): Promise<void> {
  const mutation = `
    mutation UpdateContractualPaymentStatus($itemId: ID!, $boardId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(
        item_id: $itemId,
        board_id: $boardId,
        column_values: $columnValues
      ) {
        id
      }
    }
  `;

  const columnValues = JSON.stringify({
    [CONTRACTUAL_PAYMENTS.items.paymentStatus]: { label: statusLabel },
  });

  await mondayQuery(mutation, {
    itemId: parseInt(itemId, 10),
    boardId: parseInt(CONTRACTUAL_PAYMENTS.boardId, 10),
    columnValues,
  });
}

// ─── Persisting the resolved base index on the contract ──────────────────────

/** A settlement line that actually used an index (apartment, index-linked, not skipped). */
function usedIndex(p: { contractualItem: ContractualPaymentItem; balances: BalancesBeforePayment }): boolean {
  return (
    p.contractualItem.paymentCategory !== 'רישום זכויות' &&
    p.balances.indexationBaseIndex !== null &&
    p.balances.currentIndexValue !== null
  );
}

/** Re-reads the persisted base index column (used by the pre-write conflict check). */
async function fetchPersistedBaseIndex(contractId: number): Promise<ConfiguredBaseIndex> {
  const col = CONTRACTS_BOARD.columns.resolvedBaseIndex;
  const query = `
    query GetContractBaseIndex($itemId: ID!) {
      items(ids: [$itemId]) {
        column_values(ids: ["${col}"]) {
          id
          value
        }
      }
    }
  `;
  const data = await mondayQuery<{ items: Array<{ column_values: Array<{ id: string; value: string | null }> }> }>(query, {
    itemId: contractId,
  });
  const cv = data.items?.[0]?.column_values?.find((c) => c.id === col);
  return parseConfiguredBaseIndex(cv?.value);
}

/** Writes the exact resolved base index to the contract (numeric_mma0ssdh). Never rounds. */
async function persistContractBaseIndex(contractId: number, baseIndex: number): Promise<void> {
  const mutation = `
    mutation PersistContractBaseIndex($itemId: ID!, $boardId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(item_id: $itemId, board_id: $boardId, column_values: $columnValues) {
        id
      }
    }
  `;
  await mondayQuery(mutation, {
    itemId: contractId,
    boardId: parseInt(CONTRACTS_BOARD.boardId, 10),
    columnValues: JSON.stringify({ [CONTRACTS_BOARD.columns.resolvedBaseIndex]: String(baseIndex) }),
  });
}

/** One structured single-line log, e.g. BASE_INDEX_CONFLICT {"operation":…}. */
function logBaseIndexEvent(
  event: 'BASE_INDEX_CONFLICT' | 'BASE_INDEX_PERSIST_FAILED',
  fields: {
    contractItemId: number;
    actualPaymentItemId: string;
    resolvedBaseIndex: number;
    storedBaseIndex?: string | number | null;
    reason: string;
  }
): void {
  logger.warn(
    `${event} ${JSON.stringify({
      operation: 'applyPayment',
      contractItemId: fields.contractItemId,
      actualPaymentItemId: fields.actualPaymentItemId,
      resolvedBaseIndex: fields.resolvedBaseIndex,
      storedBaseIndex: fields.storedBaseIndex ?? null,
      reason: fields.reason.replace(/\s+/g, ' ').trim(),
    })}`
  );
}

// ─── Main orchestration: apply payment from webhook ──────────────────────────

export interface ApplyPaymentInput {
  actualPaymentItemId: string;
}

export interface ApplyPaymentResult {
  success: boolean;
  subitemsCreated: number;
  error?: string;
}

export async function applyPayment(input: ApplyPaymentInput): Promise<ApplyPaymentResult> {
  const { actualPaymentItemId } = input;
  const actualPayment = await fetchActualPaymentItem(actualPaymentItemId);
  if (!actualPayment) {
    return { success: false, subitemsCreated: 0, error: 'Actual payment item not found' };
  }

  if (actualPayment.inputIssue) {
    return { success: false, subitemsCreated: 0, error: actualPayment.inputIssue };
  }

  if (!actualPayment.receiptAmountBeforeVat || actualPayment.receiptAmountBeforeVat <= 0) {
    return { success: false, subitemsCreated: 0, error: 'Invalid or missing pre-VAT receipt amount' };
  }

  const contractId = extractContractId(actualPayment);
  if (contractId === null) {
    return { success: false, subitemsCreated: 0, error: 'No linked contract on actual payment item' };
  }

  const contractualItems = await findMatchingContractualItems(contractId, actualPayment.paymentCategory);
  if (contractualItems.length === 0) {
    return { success: false, subitemsCreated: 0, error: 'No matching contractual payment items found' };
  }

  /** Effective date for index and subitem name: optional index override, else receipt date. */
  const paymentDate =
    actualPayment.indexPaymentDate?.trim() ||
    actualPayment.receiptDate ||
    new Date().toISOString().slice(0, 10);

  /** Late days: always contractual `date_mm0t3zcj` vs actual `date_mm0tny6b` only (not index override). */
  const receiptDateForLateDays =
    actualPayment.receiptDate?.trim() ||
    paymentDate;

  const isRegistrationPayment = actualPayment.paymentCategory === 'רישום זכויות';

  // No index is fetched up front. The indices are resolved lazily (and once — the resolver reuses the CBS
  // series), only when an index-linked contractual payment that actually takes part in the allocation needs them.
  const indexResolver = createIndexResolver();
  const contractDetails = isRegistrationPayment ? null : await fetchContractDetails(contractId);
  const getIndexValues = createIndexValuesProvider({ contractDetails, paymentDate, resolver: indexResolver });

  let remainingToAllocate = round(actualPayment.receiptAmountBeforeVat);

  type PendingSubitem = {
    parentItemId: string;
    contractualItem: ContractualPaymentItem;
    allocation: AllocationResult;
    balances: BalancesBeforePayment;
  };
  const pending: PendingSubitem[] = [];
  /** True when the loop stopped on an unsuccessful allocation while items may still be open. */
  let stoppedWithOpenItems = false;

  // Every allocation (and every index it needs) is computed before the first write, so an index failure
  // leaves nothing partially settled.
  try {
    for (const item of contractualItems) {
      if (remainingToAllocate <= 0) break;

      const { balances, remaining } = await computeBalancesBeforePayment(
        item.id,
        item,
        paymentDate,
        receiptDateForLateDays,
        remainingToAllocate,
        contractDetails,
        getIndexValues
      );

      const totalRemaining = round(remaining.principal + remaining.interest + remaining.indexation);

      if (totalRemaining === 0) continue;
      if (totalRemaining < 0 && remainingToAllocate <= 0) continue;

      const allocation = allocatePayment(remainingToAllocate, remaining);
      if (allocation.amountUsed <= 0) {
        stoppedWithOpenItems = true;
        break;
      }

      pending.push({
        parentItemId: item.id,
        contractualItem: item,
        allocation,
        balances,
      });

      remainingToAllocate = round(remainingToAllocate - allocation.amountUsed);
    }
  } catch (err) {
    // A required index is missing/invalid/unavailable — stop before any subitem or status write.
    if (err instanceof IndexUnavailableError) {
      logIndexResolutionFailed({ operation: 'applyPayment', contractItemId: contractId, actualPaymentItemId }, err);
      return { success: false, subitemsCreated: 0, error: `Required index unavailable: ${err.message}` };
    }
    // A required VAT amount/rate is missing or invalid — nothing has been written yet.
    if (err instanceof VatInputError) {
      return { success: false, subitemsCreated: 0, error: err.message };
    }
    throw err;
  }

  // First indexed settlement with an empty persisted base index: the freshly resolved value will be persisted
  // after the first indexed subitem exists. Pre-write conflict check (monday has no atomic compare-and-set):
  // re-read the column once; a concurrently stored value that differs aborts the settlement before any write.
  let baseIndexToPersist: number | null = null;
  if (pending.some(usedIndex)) {
    const resolved = await getIndexValues(); // memoized by the loop above — no new request
    if (resolved.baseIndexSource !== 'persisted') {
      const stored = await fetchPersistedBaseIndex(contractId);
      if (stored.state === 'missing') {
        baseIndexToPersist = resolved.baseIndex;
      } else if (!(stored.state === 'ok' && stored.value === resolved.baseIndex)) {
        const storedValue = stored.state === 'ok' ? stored.value : stored.raw;
        const reason =
          stored.state === 'ok'
            ? 'The contract base index was changed by another settlement while this one was being calculated; retry'
            : 'The contract resolved base index column now holds an invalid value';
        logBaseIndexEvent('BASE_INDEX_CONFLICT', {
          contractItemId: contractId,
          actualPaymentItemId,
          resolvedBaseIndex: resolved.baseIndex,
          storedBaseIndex: storedValue,
          reason,
        });
        return { success: false, subitemsCreated: 0, error: `Base index conflict: ${reason}` };
      }
      // stored value already equals the resolved one (a concurrent settlement wrote the same value): nothing to persist
    }
  }

  const paymentSplitAcrossMultiple = pending.length > 1;
  let subitemsCreated = 0;

  // Overpayment (informational, VAT-inclusive): only when the loop ran out of items (not an early
  // break) and the last subitem created for this receipt closes its item. Reuses remainingToAllocate.
  const lastPending = pending[pending.length - 1];
  const overpaymentAfterVat =
    !stoppedWithOpenItems &&
    remainingToAllocate > 0 &&
    lastPending !== undefined &&
    contractualPaymentStatusFromAllocation(lastPending.allocation) === 'הושלם'
      ? round(remainingToAllocate * vatGrossMultiplier(actualPayment.vatPercent))
      : 0;

  // Diagnostics only (no effect on calculations or payloads): single-line JSON for easy CLI retrieval.
  logger.info(
    `OVERPAYMENT_DIAGNOSTICS ${JSON.stringify({
      actualPaymentItemId,
      originalReceiptAmountInclVat: actualPayment.receiptAmount,
      receiptAmountBeforeVat: actualPayment.receiptAmountBeforeVat,
      vatPercent: actualPayment.vatPercent,
      totalAllocatedBeforeVat: round(pending.reduce((sum, p) => sum + p.allocation.amountUsed, 0)),
      remainingToAllocate,
      stoppedWithOpenItems,
      pendingSubitems: pending.length,
      finalAllocationStatus: lastPending
        ? contractualPaymentStatusFromAllocation(lastPending.allocation)
        : null,
      finalRemainingPrincipal: lastPending?.allocation.remainingPrincipal ?? null,
      finalRemainingInterest: lastPending?.allocation.remainingInterest ?? null,
      finalRemainingIndexation: lastPending?.allocation.remainingIndexation ?? null,
      overpaymentAfterVat,
      overpaymentIncludedInPayload: overpaymentAfterVat > 0 && lastPending !== undefined,
    })}`
  );

  for (const p of pending) {
    const payload = createSubitemPayload(
      paymentDate,
      p.allocation,
      p.balances,
      actualPayment.name,
      actualPayment.id,
      actualPayment.receiptAmount,
      paymentSplitAcrossMultiple,
      actualPayment.paymentCategory,
      actualPayment.vatPercent,
      p === lastPending ? overpaymentAfterVat : 0
    );

    await createSubitem(p.parentItemId, payload);
    subitemsCreated++;

    // The settlement subitem exists: persist the resolved base index once. A failure here never fails or
    // reverses the settlement; the next indexed settlement re-resolves and persists again.
    if (baseIndexToPersist !== null && usedIndex(p)) {
      const value = baseIndexToPersist;
      baseIndexToPersist = null;
      try {
        await persistContractBaseIndex(contractId, value);
      } catch (err) {
        logBaseIndexEvent('BASE_INDEX_PERSIST_FAILED', {
          contractItemId: contractId,
          actualPaymentItemId,
          resolvedBaseIndex: value,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const statusLabel = contractualPaymentStatusFromAllocation(p.allocation);
    await updateContractualPaymentStatus(p.parentItemId, statusLabel);

    if (
      (p.contractualItem.paymentCategory === 'רישום זכויות' ||
        p.contractualItem.indexLinkedStatus === 'X') &&
      p.allocation.interestPaid === 0 &&
      p.allocation.indexationPaid === 0
    ) {
      logger.info('Payment applied (no interest, no indexation)', { itemId: actualPaymentItemId, paymentDate });
    }
  }

  if (remainingToAllocate > 0) {
    logger.warn('Payment amount exceeded all contractual items', {
      actualPaymentItemId,
      unallocated: remainingToAllocate,
      overpaymentAfterVat,
      recordedOnSubitem: overpaymentAfterVat > 0,
    });
  }

  return { success: true, subitemsCreated };
}

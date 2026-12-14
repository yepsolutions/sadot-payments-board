/**
 * Shared VAT utilities for the customer payment boards (Actual Payments and Contractual Payments).
 *
 * - Parsing distinguishes missing / invalid / valid. An explicit 0 is a valid VAT rate; nothing is ever defaulted.
 * - The VAT cell may hold a fraction (0.18) or a percent (18); normalization is `vatGrossMultiplier` (unchanged).
 * - `deriveVatAmounts` is the single conversion used by settlement, the PDF and every other consumer. The direction
 *   per board is configured in `VAT_BOARDS` (config.ts).
 */

import type { VatDirection } from '../config/config';

export type { VatDirection };

const ROUND = 2;

export function roundMoney(value: number): number {
  return Math.round(value * 10 ** ROUND) / 10 ** ROUND;
}

/**
 * Gross = net × (1 + rate). Board may store VAT as a fraction (0.18) or as percent (18).
 * (Moved here unchanged from paymentAllocation.ts, which re-exports it.)
 */
export function vatGrossMultiplier(vatRate: number): number {
  const v = Number.isFinite(vatRate) ? vatRate : 0;
  if (v === 0) return 1;
  if (Math.abs(v) < 1) return 1 + v;
  return 1 + v / 100;
}

export type ParsedNumber =
  | { state: 'missing' }
  | { state: 'invalid'; raw: string }
  | { state: 'ok'; value: number };

/** monday numeric cell (`value` is JSON like "1000", or the raw text): blank = missing; otherwise must be finite. */
export function parseNumberCell(raw: string | null | undefined): ParsedNumber {
  if (raw == null || raw.trim() === '' || raw.trim() === 'null') return { state: 'missing' };
  let v: unknown = raw;
  try {
    const parsed = JSON.parse(raw);
    v = parsed !== null && typeof parsed === 'object' ? (parsed as { value?: unknown }).value : parsed;
  } catch {
    // not JSON — use the raw text
  }
  if (v == null || (typeof v === 'string' && v.trim() === '')) return { state: 'missing' };
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  return Number.isFinite(n) ? { state: 'ok', value: n } : { state: 'invalid', raw: String(v) };
}

/** A VAT rate is a number ≥ 0. Zero is an explicit, valid "no VAT" rate; blank is missing; negative is invalid. */
export function parseVatRateCell(raw: string | null | undefined): ParsedNumber {
  const p = parseNumberCell(raw);
  if (p.state === 'ok' && p.value < 0) return { state: 'invalid', raw: String(p.value) };
  return p;
}

/** gross → net: round(gross / (1 + rate), 2). */
export function grossToNet(gross: number, vatRate: number): number {
  return roundMoney(gross / vatGrossMultiplier(vatRate));
}

/** net → gross: round(net × (1 + rate), 2). */
export function netToGross(net: number, vatRate: number): number {
  return roundMoney(net * vatGrossMultiplier(vatRate));
}

export interface VatAmounts {
  /** Amount before VAT, or null when it cannot be derived (grossToNet without a VAT rate). */
  net: number | null;
  /** Amount including VAT, or null when it cannot be derived (netToGross without a VAT rate). */
  gross: number | null;
}

/**
 * The single net/gross derivation. The user-entered side is returned exactly as typed; the other side is
 * calculated (rounded to 2 decimals) from the VAT rate. `vatRate` null = not available.
 */
export function deriveVatAmounts(direction: VatDirection, input: number, vatRate: number | null): VatAmounts {
  if (direction === 'grossToNet') {
    return { net: vatRate === null ? null : grossToNet(input, vatRate), gross: input };
  }
  return { net: input, gross: vatRate === null ? null : netToGross(input, vatRate) };
}

/** Thrown when a required VAT amount/rate is missing or invalid (before any financial write). */
export class VatInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VatInputError';
  }
}

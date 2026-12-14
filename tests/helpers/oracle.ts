/**
 * Independent reference ("oracle") for the settlement mathematics, deliberately written WITHOUT the production
 * code: exact rational arithmetic (BigInt fractions), no floating point, no rounding. It states the specification:
 *
 *   • previously outstanding interest, then indexation, are paid first from the money received;
 *   • the money left, M, settles principal p and accrues new charges on that nominal principal:
 *         p·(1 + ρ + μ) = M,   new interest = p·ρ,   new indexation = p·μ        (partial settlement)
 *   • when M covers the whole remaining principal with its charges, the line is settled:
 *         p = remaining principal, interest = P·ρ, indexation = P·μ, the surplus is unallocated;
 *   • ρ = rate/100/365 × late days (cliff: 0 up to 7 days late, all days beyond), μ = max(cur/base − 1, 0).
 *
 * Tests compare the production output (rounded to cents) with this exact solution within the documented rounding
 * allowance, and check the exact conservation identities on the production numbers themselves.
 */

const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
};

export class Fr {
  readonly n: bigint;
  readonly d: bigint;
  constructor(n: bigint, d: bigint = 1n) {
    if (d === 0n) throw new Error('division by zero');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n, d) || 1n;
    this.n = n / g;
    this.d = d / g;
  }
  /** Exact value of a decimal given as a number with at most 6 decimals (money, rates, index values). */
  static of(x: number | string): Fr {
    const s = typeof x === 'number' ? x.toFixed(6) : x.trim();
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
    if (!m) throw new Error(`not a decimal: ${s}`);
    const frac = m[3] ?? '';
    const n = BigInt(m[2] + frac) * (m[1] ? -1n : 1n);
    return new Fr(n, 10n ** BigInt(frac.length));
  }
  static cents(c: number): Fr {
    return new Fr(BigInt(c), 100n);
  }
  add(o: Fr): Fr { return new Fr(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o: Fr): Fr { return new Fr(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o: Fr): Fr { return new Fr(this.n * o.n, this.d * o.d); }
  div(o: Fr): Fr { return new Fr(this.n * o.d, this.d * o.n); }
  cmp(o: Fr): number { const l = this.n * o.d, r = o.n * this.d; return l < r ? -1 : l > r ? 1 : 0; }
  lt(o: Fr) { return this.cmp(o) < 0; }
  gte(o: Fr) { return this.cmp(o) >= 0; }
  abs(): Fr { return new Fr(this.n < 0n ? -this.n : this.n, this.d); }
  min(o: Fr): Fr { return this.cmp(o) <= 0 ? this : o; }
  max(o: Fr): Fr { return this.cmp(o) >= 0 ? this : o; }
  /** value in euros as a (lossy) number — for messages only */
  num(): number { return Number(this.n) / Number(this.d); }
}

export const ZERO = new Fr(0n);
export const ONE = new Fr(1n);

/** Whole calendar days between two ISO dates (UTC), independent of the production helper. */
export function daysBetween(fromIso: string, toIso: string): number {
  const f = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10));
  const t = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10));
  return Math.round((t - f) / 86_400_000);
}

/** Interest-bearing days: cliff — nothing within the 7-day grace period, ALL days once it is exceeded. */
export function oracleLateDays(dueIso: string | null, paidIso: string): number {
  if (!dueIso) return 0;
  const diff = daysBetween(dueIso, paidIso);
  return diff <= 7 ? 0 : diff;
}

export interface SpecInput {
  /** money reaching the line (cents) */
  moneyCents: number;
  /** remaining NOMINAL principal (cents) */
  principalCents: number;
  priorInterestCents?: number;
  priorIndexationCents?: number;
  rho: Fr;
  mu: Fr;
  /** rounding reconciliation tolerance (cents) */
  toleranceCents?: number;
}

export interface SpecResult {
  /** exact interest paid in total (previously outstanding + new) */
  interest: Fr;
  indexation: Fr;
  principal: Fr;
  unallocated: Fr;
  newInterest: Fr;
  newIndexation: Fr;
  /** the line is settled (partial vs full) */
  settlesAll: boolean;
  /** exact amount that settles the whole line (previous charges + principal·(1+ρ+μ)) */
  payoff: Fr;
  /** exact money left for principal and new charges after the previous charges */
  moneyForPrincipal: Fr;
}

export function spec(i: SpecInput): SpecResult {
  const R = Fr.cents(i.moneyCents);
  const P = Fr.cents(i.principalCents);
  const I0 = Fr.cents(i.priorInterestCents ?? 0);
  const X0 = Fr.cents(i.priorIndexationCents ?? 0);
  const priorIPaid = R.min(I0);
  const priorXPaid = R.sub(priorIPaid).min(X0);
  const M = R.sub(priorIPaid).sub(priorXPaid);
  const sigma = ONE.add(i.rho).add(i.mu);
  const payoffNew = P.mul(sigma);
  const tol = Fr.cents(i.toleranceCents ?? 2);
  const payoff = I0.add(X0).add(payoffNew);

  const hasPrincipal = P.cmp(ZERO) > 0 && M.cmp(ZERO) > 0;
  let p = ZERO, ni = ZERO, nx = ZERO, settlesAll = false;
  if (hasPrincipal) {
    if (M.gte(payoffNew.sub(tol))) {
      settlesAll = true;
      p = P;
      ni = P.mul(i.rho);
      nx = P.mul(i.mu);
    } else {
      p = M.div(sigma);
      ni = p.mul(i.rho);
      nx = p.mul(i.mu);
    }
  }
  const used = priorIPaid.add(priorXPaid).add(ni).add(nx).add(p);
  return {
    interest: priorIPaid.add(ni),
    indexation: priorXPaid.add(nx),
    principal: p,
    unallocated: R.sub(used).max(ZERO),
    newInterest: ni,
    newIndexation: nx,
    settlesAll,
    payoff,
    moneyForPrincipal: M,
  };
}

/** cents in a monday column string like "52173.91" */
export const centsOf = (v: unknown): number => Math.round(Number(String(v ?? '0')) * 100);

/** |actual − exact| in cents (exact fractional) */
export function devCents(actualCents: number, exact: Fr): number {
  return exact.mul(new Fr(100n)).sub(new Fr(BigInt(actualCents))).abs().num();
}

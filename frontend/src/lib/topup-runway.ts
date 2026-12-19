/**
 * Runway arithmetic for topping up a stream (#1635).
 *
 * Amounts are computed in stroops (7 decimals, the Stellar token standard) with
 * bigint, so a preset is the exact deposit the stream needs for that many days:
 * `ratePerSecond × 86,400 × days`, with no float rounding.
 */

export const TOKEN_DECIMALS = 7;
const STROOPS_PER_TOKEN = 10n ** BigInt(TOKEN_DECIMALS);
export const SECONDS_PER_DAY = 86_400;

/** The runway presets offered in the top-up modal, in days. */
export const RUNWAY_PRESET_DAYS = [7, 30, 90] as const;

/** A token amount (as the UI holds it) in whole stroops, or null if unusable. */
export function toStroops(amount: number): bigint | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  // The dashboard derives token amounts as `stroops / 1e7`, so rounding back
  // to the nearest stroop recovers the on-chain value.
  return BigInt(Math.round(amount * Number(STROOPS_PER_TOKEN)));
}

/** Format stroops as a plain decimal token string, without trailing zeros. */
export function formatStroops(stroops: bigint): string {
  const whole = stroops / STROOPS_PER_TOKEN;
  const fraction = (stroops % STROOPS_PER_TOKEN).toString().padStart(TOKEN_DECIMALS, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * The exact deposit that extends a stream paying `ratePerSecond` tokens per
 * second by `days`, as a decimal string, or null when the rate is unknown.
 */
export function runwayAmount(ratePerSecond: number, days: number): string | null {
  const rate = toStroops(ratePerSecond);
  if (rate === null || !Number.isInteger(days) || days <= 0) return null;
  return formatStroops(rate * BigInt(SECONDS_PER_DAY) * BigInt(days));
}

export interface RunwayStream {
  deposited: number;
  withdrawn: number;
  ratePerSecond: number;
  /** Unix seconds when the stream was last settled (created or withdrawn from). */
  lastUpdateTime: number;
}

/**
 * When the stream will run out of funds if `added` tokens are deposited now,
 * in unix seconds, or null when it cannot be projected (unknown rate).
 *
 * The unstreamed balance at `lastUpdateTime` is `deposited − withdrawn`, which
 * runs out `balance / rate` seconds later. A stream that has already run dry is
 * extended from `now`, not from the past.
 */
export function projectedEndTime(stream: RunwayStream, added: number, nowSeconds: number): number | null {
  const rate = toStroops(stream.ratePerSecond);
  if (rate === null) return null;
  const balance = BigInt(Math.round((stream.deposited - stream.withdrawn) * Number(STROOPS_PER_TOKEN)));
  const extra = toStroops(added) ?? 0n;
  const currentEnd = BigInt(Math.trunc(stream.lastUpdateTime)) + (balance > 0n ? balance / rate : 0n);
  const from = currentEnd > BigInt(Math.trunc(nowSeconds)) ? currentEnd : BigInt(Math.trunc(nowSeconds));
  return Number(from + extra / rate);
}

/** A unix-seconds time as "Mar 5, 2027, 14:30 UTC". */
export function formatEndDate(unixSeconds: number): string {
  return `${new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    hourCycle: "h23",
    timeZone: "UTC",
  }).format(new Date(unixSeconds * 1000))} UTC`;
}

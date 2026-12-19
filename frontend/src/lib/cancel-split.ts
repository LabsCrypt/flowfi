/**
 * How a cancellation divides a stream's deposit (#1639): what the recipient
 * keeps (already withdrawn plus vested-but-unclaimed) versus what returns to
 * the sender.
 *
 * Mirrors the contract's `calculate_claimable` for linear streams: accrual
 * runs from `lastUpdateTime` to now (or to `pausedAt` for a paused stream) at
 * `ratePerSecond`, capped at the unwithdrawn balance. Amounts are handled in
 * stroops (7 decimals) with bigint, so percentages never come out NaN or past
 * 100%. Without a rate the split falls back to what has been withdrawn.
 */

const STROOPS = 10_000_000;

export interface CancelSplitInput {
  deposited: number;
  withdrawn: number;
  ratePerSecond?: number;
  /** Unix seconds of the last settlement (creation or withdrawal). */
  lastUpdateTime?: number;
  /** Unix seconds the stream was paused at, if it is paused. */
  pausedAt?: number | null;
}

export interface CancelSplit {
  /** Tokens the recipient ends up with (withdrawn + vested now). */
  streamed: number;
  /** Tokens returned to the sender. */
  refunded: number;
  /** Shares of the deposit in tenths of a percent; they sum to 1000. */
  streamedTenths: number;
  refundedTenths: number;
}

const toStroops = (amount: number): bigint =>
  Number.isFinite(amount) && amount > 0 ? BigInt(Math.round(amount * STROOPS)) : 0n;

const fromStroops = (stroops: bigint): number => Number(stroops) / STROOPS;

/** The split, or null when there is no deposit to divide. */
export function computeCancelSplit(input: CancelSplitInput, nowSeconds: number): CancelSplit | null {
  const deposited = toStroops(input.deposited);
  if (deposited === 0n) return null;

  const withdrawn = toStroops(input.withdrawn) > deposited ? deposited : toStroops(input.withdrawn);
  let accrued = 0n;
  const rate = toStroops(input.ratePerSecond ?? 0);
  if (rate > 0n && input.lastUpdateTime !== undefined && Number.isFinite(input.lastUpdateTime)) {
    const until = input.pausedAt ?? nowSeconds;
    const elapsed = Math.max(0, Math.floor(until) - Math.floor(input.lastUpdateTime));
    accrued = rate * BigInt(elapsed);
    const unwithdrawn = deposited - withdrawn;
    if (accrued > unwithdrawn) accrued = unwithdrawn;
  }

  const streamed = withdrawn + accrued;
  const refunded = deposited - streamed;

  // Round half up to tenths of a percent, but never show 0.0% for a non-zero
  // share or 100.0% while something is still on the other side.
  let streamedTenths = Number((streamed * 2000n + deposited) / (deposited * 2n));
  if (streamed > 0n && streamedTenths === 0) streamedTenths = 1;
  if (refunded > 0n && streamedTenths === 1000) streamedTenths = 999;

  return {
    streamed: fromStroops(streamed),
    refunded: fromStroops(refunded),
    streamedTenths,
    refundedTenths: 1000 - streamedTenths,
  };
}

/** Tenths of a percent as "64.5%". */
export const formatTenths = (tenths: number): string => `${(tenths / 10).toFixed(1)}%`;

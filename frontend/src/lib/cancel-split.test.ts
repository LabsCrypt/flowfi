import { describe, expect, it } from "vitest";
import { computeCancelSplit, formatTenths } from "./cancel-split";

const NOW = 2_000;

describe("computeCancelSplit (#1639)", () => {
  it("splits withdrawn-only streams by what was withdrawn", () => {
    expect(computeCancelSplit({ deposited: 1000, withdrawn: 645 }, NOW)).toEqual({
      streamed: 645,
      refunded: 355,
      streamedTenths: 645,
      refundedTenths: 355,
    });
  });

  it("adds what vested since the last withdrawal", () => {
    // 200 withdrawn, then 1/s for 300s since t=1700.
    const split = computeCancelSplit(
      { deposited: 1000, withdrawn: 200, ratePerSecond: 1, lastUpdateTime: 1_700 },
      NOW,
    )!;

    expect(split.streamed).toBe(500);
    expect(split.refunded).toBe(500);
    expect(formatTenths(split.streamedTenths)).toBe("50.0%");
  });

  it("stops accruing at pausedAt for a paused stream", () => {
    const split = computeCancelSplit(
      { deposited: 1000, withdrawn: 0, ratePerSecond: 1, lastUpdateTime: 1_000, pausedAt: 1_100 },
      NOW,
    )!;

    expect(split.streamed).toBe(100);
  });

  it("shows 0% streamed for a fresh stream without NaN", () => {
    const split = computeCancelSplit({ deposited: 1000, withdrawn: 0, ratePerSecond: 1, lastUpdateTime: NOW }, NOW)!;

    expect(split).toEqual({ streamed: 0, refunded: 1000, streamedTenths: 0, refundedTenths: 1000 });
    expect(`${formatTenths(split.streamedTenths)} / ${formatTenths(split.refundedTenths)}`).toBe("0.0% / 100.0%");
  });

  it("caps at 100% streamed without overflowing", () => {
    const split = computeCancelSplit(
      { deposited: 1000, withdrawn: 900, ratePerSecond: 5, lastUpdateTime: 0 },
      NOW,
    )!;

    expect(split).toEqual({ streamed: 1000, refunded: 0, streamedTenths: 1000, refundedTenths: 0 });
  });

  it("clamps a withdrawn amount above the deposit", () => {
    expect(computeCancelSplit({ deposited: 100, withdrawn: 150 }, NOW)?.streamedTenths).toBe(1000);
  });

  it("never rounds a non-zero share to 0.0% or the other side to 100.0%", () => {
    expect(computeCancelSplit({ deposited: 1_000_000, withdrawn: 1 }, NOW)?.streamedTenths).toBe(1);
    expect(computeCancelSplit({ deposited: 1_000_000, withdrawn: 999_999 }, NOW)?.streamedTenths).toBe(999);
  });

  it("rounds to one decimal and the two shares always sum to 100.0%", () => {
    const split = computeCancelSplit({ deposited: 3, withdrawn: 1 }, NOW)!;

    expect(formatTenths(split.streamedTenths)).toBe("33.3%");
    expect(formatTenths(split.refundedTenths)).toBe("66.7%");
    expect(split.streamedTenths + split.refundedTenths).toBe(1000);
  });

  it("ignores timing it cannot use", () => {
    expect(computeCancelSplit({ deposited: 10, withdrawn: 5, ratePerSecond: 1 }, NOW)?.streamed).toBe(5);
    expect(
      computeCancelSplit({ deposited: 10, withdrawn: 5, ratePerSecond: 1, lastUpdateTime: NOW + 50 }, NOW)?.streamed,
    ).toBe(5);
  });

  it.each([[0], [-5], [Number.NaN]])("returns null when the deposit is %d", (deposited) => {
    expect(computeCancelSplit({ deposited, withdrawn: 0 }, NOW)).toBeNull();
  });
});

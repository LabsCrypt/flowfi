import { describe, expect, it } from "vitest";
import {
  formatEndDate,
  formatStroops,
  projectedEndTime,
  runwayAmount,
  toStroops,
} from "./topup-runway";

describe("runwayAmount (#1635)", () => {
  it.each([
    // 0.0001157 tokens/s is 10 tokens a day.
    [0.0001157, 7, "69.97536"],
    [0.0001157, 30, "299.8944"],
    [0.0001157, 90, "899.6832"],
    [1, 7, "604800"],
    [0.5, 30, "1296000"],
    // One stroop per second, the smallest rate.
    [0.0000001, 7, "0.06048"],
  ])("rate %d for %d days needs %s", (rate, days, expected) => {
    expect(runwayAmount(rate, days)).toBe(expected);
  });

  it("is exact where float multiplication is not", () => {
    // In floats, 0.7 * 86400 * 7 is 423359.99999999994.
    expect(0.7 * 86_400 * 7).not.toBe(423_360);
    expect(runwayAmount(0.7, 7)).toBe("423360");
    expect(runwayAmount(0.0000003, 90)).toBe("2.3328");
  });

  it.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY]])("is null for rate %d", (rate) => {
    expect(runwayAmount(rate, 7)).toBeNull();
  });

  it("is null for a non-positive or fractional day count", () => {
    expect(runwayAmount(1, 0)).toBeNull();
    expect(runwayAmount(1, 1.5)).toBeNull();
  });
});

describe("stroop helpers", () => {
  it("round-trips the dashboard's stroops / 1e7 values", () => {
    expect(toStroops(1234567 / 1e7)).toBe(1234567n);
    expect(formatStroops(1234567n)).toBe("0.1234567");
    expect(formatStroops(10_000_000n)).toBe("1");
    expect(formatStroops(15_000_000n)).toBe("1.5");
  });
});

describe("projectedEndTime", () => {
  const stream = { deposited: 1000, withdrawn: 200, ratePerSecond: 1, lastUpdateTime: 1_000 };

  it("adds the top-up's runway to the current end", () => {
    // 800 left at 1/s from t=1000 ends at 1800; 100 more ends at 1900.
    expect(projectedEndTime(stream, 0, 1_500)).toBe(1_800);
    expect(projectedEndTime(stream, 100, 1_500)).toBe(1_900);
  });

  it("extends a stream that already ran dry from now, not from the past", () => {
    expect(projectedEndTime(stream, 100, 5_000)).toBe(5_100);
  });

  it("is null without a usable rate", () => {
    expect(projectedEndTime({ ...stream, ratePerSecond: 0 }, 100, 1_500)).toBeNull();
  });
});

describe("formatEndDate", () => {
  it("formats in UTC regardless of the machine time zone", () => {
    expect(formatEndDate(Date.UTC(2027, 2, 5, 14, 30) / 1000)).toBe("Mar 5, 2027, 14:30 UTC");
    expect(formatEndDate(Date.UTC(2027, 2, 5, 0, 5) / 1000)).toBe("Mar 5, 2027, 00:05 UTC");
  });
});

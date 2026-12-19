import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import {
  generateSampleCSV,
  MAX_MEMO_BYTES,
  parseBatchCSV,
  SAMPLE_CSV_FILENAME,
  validateEntry,
} from "@/lib/csv-parser";

describe("sample CSV template (#1637)", () => {
  const sample = generateSampleCSV();
  const [header, ...rows] = sample.trim().split("\n");

  it("downloads as flowfi-batch-template.csv", () => {
    expect(SAMPLE_CSV_FILENAME).toBe("flowfi-batch-template.csv");
  });

  it("has every column the parser reads, and two example rows", () => {
    expect(header).toBe("recipient,amount,duration_seconds,cliff_seconds,memo");
    expect(rows).toHaveLength(2);
  });

  it("passes the parser's validation without a single error when re-uploaded", () => {
    const result = parseBatchCSV(sample);

    expect(result.totalRows).toBe(2);
    expect(result.validRows).toBe(2);
    expect(result.invalidRows).toBe(0);
    expect(result.entries.flatMap((entry) => entry.errors)).toEqual([]);
    // 1500 + 2200.5 tokens, in 7-decimal base units.
    expect(result.totalGrossAmount).toBe(37_005_000_000n);
  });

  it("shows example values for recipient, amount, duration, cliff and memo", () => {
    const [first, second] = parseBatchCSV(sample).entries;

    expect(first).toMatchObject({ amount: "1500.00", durationSeconds: "2592000", cliffSeconds: "0", memo: "March payroll" });
    expect(second).toMatchObject({ amount: "2200.5", durationSeconds: "7776000", cliffSeconds: "604800", memo: "Contractor Q2" });
  });

  it("uses recipients with valid checksums, so they also work on-chain", () => {
    for (const entry of parseBatchCSV(sample).entries) {
      expect(StrKey.isValidEd25519PublicKey(entry.recipient)).toBe(true);
    }
  });
});

describe("memo column", () => {
  const base = { id: 1, recipient: "GBTL47RTFR5EKMZSXWOQU735WBK7LRPPDIDK3JTNTCZZ7NUBBRDTVSK2", amount: "1", durationSeconds: "60", cliffSeconds: "0" };

  it("is optional: files without it parse as before", () => {
    const result = parseBatchCSV(`recipient,amount,duration_seconds\n${base.recipient},1,60\n`);

    expect(result.validRows).toBe(1);
    expect(result.entries[0]!.memo).toBeUndefined();
  });

  it("is matched case-insensitively and trimmed", () => {
    const result = parseBatchCSV(`recipient,amount,duration_seconds, MEMO \n${base.recipient},1,60,  hello  \n`);

    expect(result.entries[0]!.memo).toBe("hello");
  });

  it(`accepts up to ${MAX_MEMO_BYTES} bytes and rejects more, counting UTF-8 bytes`, () => {
    expect(validateEntry({ ...base, memo: "a".repeat(MAX_MEMO_BYTES) })).toEqual([]);
    expect(validateEntry({ ...base, memo: "a".repeat(MAX_MEMO_BYTES + 1) })).toContainEqual({
      field: "memo",
      message: `Memo must be at most ${MAX_MEMO_BYTES} bytes`,
    });
    // 10 characters, but 30 bytes.
    expect(validateEntry({ ...base, memo: "€".repeat(10) })).toContainEqual(
      expect.objectContaining({ field: "memo" }),
    );
  });
});

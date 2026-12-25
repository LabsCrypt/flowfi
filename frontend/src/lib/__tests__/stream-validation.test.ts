/**
 * stream-validation.test.ts
 *
 * Shared test suite for stream-creation validation logic.
 * This verifies the acceptance criteria from the audit issue:
 *   "All three entry points enforce identical validation rules,
 *    verified by a shared test suite run against each."
 *
 * The tests exercise the canonical `validateStreamForm` function that
 * is now the single source of truth for all three entry points:
 *   1. StreamCreationWizard (modal)
 *   2. CreateStreamContent (full-page)
 *   3. DashboardView inline settings form
 */

import { describe, it, expect } from "vitest";
import {
  validateStreamForm,
  validateRecipient,
  validateToken,
  validateAmount,
  validateDuration,
  getSpendableBalance,
  isSelfRecipient,
  SELF_RECIPIENT_ERROR,
  XLM_BASE_RESERVE,
  type StreamFormData,
} from "@/lib/stream-validation";

// ─── Test data ────────────────────────────────────────────────────────────────

// Valid 56-char Stellar public key (Ed25519 StrKey with a correct checksum)
const VALID_KEY = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR7";
// Same key with a tampered final character -> checksum mismatch
const INVALID_KEY_CHECKSUM = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR8";
// Muxed account address (MED25519) which the stream contract does not support
const MUXED_KEY =
  "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK";
const INVALID_KEY_MESSAGE =
  "Invalid Stellar public key (must start with 'G' and be 56 characters)";
const INVALID_KEY_SHORT = "GABCDEFGH";
const INVALID_KEY_LOWERCASE = "gg32xlqszxfby6w3fndrbaunn4uxga3p3m6dlku5bu3rq2ufbvserb5k";
const INVALID_KEY_WRONG_PREFIX = "SG32XLQSZXFBY6W3FNDRBAUNN4UXGA3P3M6DLKU5BU3RQ2UFBVSERB5K";

const VALID_FORM: StreamFormData = {
  recipient: VALID_KEY,
  token: "USDC",
  amount: "100",
  duration: "30",
  durationUnit: "days",
};

// ─── validateRecipient ────────────────────────────────────────────────────────

describe("validateRecipient", () => {
  it("accepts a valid Stellar public key", () => {
    expect(validateRecipient(VALID_KEY)).toBeNull();
  });

  it("accepts a key with leading/trailing whitespace", () => {
    expect(validateRecipient(`  ${VALID_KEY}  `)).toBeNull();
  });

  it("rejects an empty string", () => {
    expect(validateRecipient("")).toBe("Recipient address is required");
  });

  it("rejects whitespace-only string", () => {
    expect(validateRecipient("   ")).toBe("Recipient address is required");
  });

  it("rejects a short key", () => {
    expect(validateRecipient(INVALID_KEY_SHORT)).toBe(
      INVALID_KEY_MESSAGE,
    );
  });

  it("rejects a lowercase key", () => {
    expect(validateRecipient(INVALID_KEY_LOWERCASE)).toBe(
      INVALID_KEY_MESSAGE,
    );
  });

  it("rejects a key with wrong prefix (secret key)", () => {
    expect(validateRecipient(INVALID_KEY_WRONG_PREFIX)).toBe(
      INVALID_KEY_MESSAGE,
    );
  });

  it("rejects an arbitrary string", () => {
    expect(validateRecipient("not-a-key")).toBe(
      INVALID_KEY_MESSAGE,
    );
  });

  it("rejects a key with an invalid checksum", () => {
    expect(validateRecipient(INVALID_KEY_CHECKSUM)).toBe(INVALID_KEY_MESSAGE);
  });

  it("rejects a muxed account address (M...)", () => {
    expect(validateRecipient(MUXED_KEY)).toBe(INVALID_KEY_MESSAGE);
  });

  it("accepts a valid key padded with mixed whitespace", () => {
    expect(validateRecipient(`\n\t ${VALID_KEY} \t`)).toBeNull();
  });
});

// ─── validateToken ────────────────────────────────────────────────────────────

describe("validateToken", () => {
  it("accepts USDC", () => {
    expect(validateToken("USDC")).toBeNull();
  });

  it("accepts XLM", () => {
    expect(validateToken("XLM")).toBeNull();
  });

  it("rejects empty string", () => {
    expect(validateToken("")).toBe("Please select a token");
  });

  it("rejects whitespace-only string", () => {
    expect(validateToken("   ")).toBe("Please select a token");
  });
});

// ─── validateAmount ───────────────────────────────────────────────────────────

describe("validateAmount", () => {
  it("accepts a valid positive integer", () => {
    expect(validateAmount("100")).toBeNull();
  });

  it("accepts a valid decimal", () => {
    expect(validateAmount("0.5")).toBeNull();
  });

  it("accepts maximum precision (7 decimal places)", () => {
    expect(validateAmount("1.1234567")).toBeNull();
  });

  it("rejects empty string", () => {
    expect(validateAmount("")).toBe("Amount is required");
  });

  it("rejects zero", () => {
    expect(validateAmount("0")).toBe("Amount must be a positive number");
  });

  it("rejects negative amount", () => {
    expect(validateAmount("-5")).not.toBeNull();
  });

  it("rejects non-numeric input", () => {
    expect(validateAmount("abc")).not.toBeNull();
  });

  it("rejects too many decimal places (>7)", () => {
    expect(validateAmount("1.12345678")).toBe(
      "Amount exceeds maximum precision (7 decimal places)",
    );
  });

  // ── Wallet balance checks ───────────────────────────────────────────────

  it("passes when amount is within wallet balance", () => {
    expect(validateAmount("50", "100")).toBeNull();
  });

  it("passes when amount equals wallet balance exactly", () => {
    expect(validateAmount("100", "100")).toBeNull();
  });

  it("rejects when amount exceeds wallet balance", () => {
    expect(validateAmount("200", "100")).toBe(
      "Amount exceeds wallet balance",
    );
  });

  it("skips balance check when walletBalance is null", () => {
    expect(validateAmount("999999", null)).toBeNull();
  });

  it("skips balance check when walletBalance is undefined", () => {
    expect(validateAmount("999999", undefined)).toBeNull();
  });
});

// ─── XLM base reserve / spendable balance ─────────────────────────────────────

describe("getSpendableBalance", () => {
  it("subtracts the base reserve from XLM balances", () => {
    expect(getSpendableBalance("100", "XLM")).toBe(100 - XLM_BASE_RESERVE);
  });

  it("does not subtract a reserve from non-XLM tokens", () => {
    expect(getSpendableBalance("100", "USDC")).toBe(100);
    expect(getSpendableBalance("100")).toBe(100);
  });

  it("never returns a negative spendable balance", () => {
    expect(getSpendableBalance("0.5", "XLM")).toBe(0);
  });

  it("returns null when no usable balance is known", () => {
    expect(getSpendableBalance(null, "XLM")).toBeNull();
    expect(getSpendableBalance(undefined, "USDC")).toBeNull();
    expect(getSpendableBalance("", "XLM")).toBeNull();
    expect(getSpendableBalance("not-a-number", "XLM")).toBeNull();
  });
});

describe("validateAmount with XLM reserve", () => {
  it("rejects an XLM amount that would dip into the base reserve", () => {
    // 100 XLM balance, 1 XLM kept in reserve -> 99 spendable
    expect(validateAmount("99", "100", "XLM")).toBeNull();
    expect(validateAmount("99.5", "100", "XLM")).toBe(
      "Amount exceeds wallet balance",
    );
  });

  it("still allows the full balance for non-XLM tokens", () => {
    expect(validateAmount("100", "100", "USDC")).toBeNull();
  });

  it("applies the reserve check through validateStreamForm step 4", () => {
    const errors = validateStreamForm(
      { ...VALID_FORM, token: "XLM", amount: "99.5" },
      { step: 4, walletBalance: "100" },
    );
    expect(errors.amount).toBe("Amount exceeds wallet balance");
  });
});

// ─── validateDuration ─────────────────────────────────────────────────────────

describe("validateDuration", () => {
  it("accepts a positive integer", () => {
    expect(validateDuration("30")).toBeNull();
  });

  it("accepts a decimal", () => {
    expect(validateDuration("0.5")).toBeNull();
  });

  it("rejects empty string", () => {
    expect(validateDuration("")).toBe("Duration is required");
  });

  it("rejects zero", () => {
    expect(validateDuration("0")).toBe(
      "Duration must be a positive number",
    );
  });

  it("rejects negative number", () => {
    expect(validateDuration("-10")).toBe(
      "Duration must be a positive number",
    );
  });

  it("rejects non-numeric string", () => {
    expect(validateDuration("abc")).toBe(
      "Duration must be a positive number",
    );
  });
});

// ─── validateStreamForm (composite) ───────────────────────────────────────────

describe("validateStreamForm", () => {
  describe("full-form mode (no step)", () => {
    it("returns no errors for a fully valid form", () => {
      expect(validateStreamForm(VALID_FORM)).toEqual({});
    });

    it("returns errors for every invalid field at once", () => {
      const badForm: StreamFormData = {
        recipient: "",
        token: "",
        amount: "",
        duration: "",
        durationUnit: "days",
      };
      const errors = validateStreamForm(badForm);
      expect(errors.recipient).toBeDefined();
      expect(errors.token).toBeDefined();
      expect(errors.amount).toBeDefined();
      expect(errors.duration).toBeDefined();
    });

    it("validates recipient format", () => {
      const errors = validateStreamForm({
        ...VALID_FORM,
        recipient: "not-valid",
      });
      expect(errors.recipient).toBe(INVALID_KEY_MESSAGE);
    });

    it("checks wallet balance when provided", () => {
      const errors = validateStreamForm(
        { ...VALID_FORM, amount: "1000" },
        { walletBalance: "500" },
      );
      expect(errors.amount).toBe("Amount exceeds wallet balance");
    });
  });

  describe("step mode (wizard)", () => {
    it("step 1 (template): no field validation", () => {
      const badForm: StreamFormData = {
        recipient: "",
        token: "",
        amount: "",
        duration: "",
        durationUnit: "days",
      };
      expect(validateStreamForm(badForm, { step: 1 })).toEqual({});
    });

    it("step 2 (recipient): only validates recipient", () => {
      const errors = validateStreamForm(
        { ...VALID_FORM, recipient: "" },
        { step: 2 },
      );
      expect(errors.recipient).toBeDefined();
      expect(errors.amount).toBeUndefined();
      expect(errors.token).toBeUndefined();
      expect(errors.duration).toBeUndefined();
    });

    it("step 3 (token): only validates token", () => {
      const errors = validateStreamForm(
        { ...VALID_FORM, token: "" },
        { step: 3 },
      );
      expect(errors.token).toBeDefined();
      expect(errors.recipient).toBeUndefined();
    });

    it("step 4 (amount): validates amount and balance", () => {
      const errors = validateStreamForm(
        { ...VALID_FORM, amount: "1000" },
        { step: 4, walletBalance: "500" },
      );
      expect(errors.amount).toBe("Amount exceeds wallet balance");
      expect(errors.recipient).toBeUndefined();
    });

    it("step 5 (duration): only validates duration", () => {
      const errors = validateStreamForm(
        { ...VALID_FORM, duration: "" },
        { step: 5 },
      );
      expect(errors.duration).toBeDefined();
      expect(errors.amount).toBeUndefined();
    });
  });

  // ─── Acceptance criteria: identical rules across entry points ───────────

  describe("acceptance criteria: consistent validation across entry points", () => {
    /**
     * Scenario: All three entry points must reject an invalid recipient.
     * Before this fix, create-stream-content.tsx did NOT check recipient
     * format on form submission.
     */
    it("rejects invalid recipient format (Functional Edge Case #3)", () => {
      const data: StreamFormData = {
        ...VALID_FORM,
        recipient: "invalid-address",
      };
      // Full-form mode (page + dashboard)
      expect(validateStreamForm(data).recipient).toBe(
        INVALID_KEY_MESSAGE,
      );
      // Step mode (wizard step 2)
      expect(validateStreamForm(data, { step: 2 }).recipient).toBe(
        INVALID_KEY_MESSAGE,
      );
    });

    /**
     * Scenario: All three entry points must reject amounts exceeding
     * wallet balance. Before this fix, only the wizard checked balance.
     */
    it("rejects amount exceeding wallet balance (consistency gap)", () => {
      const data: StreamFormData = { ...VALID_FORM, amount: "5000" };
      const opts = { walletBalance: "1000" };
      // Full-form mode
      expect(validateStreamForm(data, opts).amount).toBe(
        "Amount exceeds wallet balance",
      );
      // Step mode
      expect(validateStreamForm(data, { step: 4, ...opts }).amount).toBe(
        "Amount exceeds wallet balance",
      );
    });

    /**
     * Scenario: All three entry points must reject amounts with too many
     * decimal places.
     */
    it("rejects excessive precision uniformly", () => {
      const data: StreamFormData = {
        ...VALID_FORM,
        amount: "1.12345678",
      };
      expect(validateStreamForm(data).amount).toBe(
        "Amount exceeds maximum precision (7 decimal places)",
      );
    });
  });
});

// ─── Self-recipient (#1632) ───────────────────────────────────────────────────

describe("recipient equal to the connected sender (#1632)", () => {
  const SENDER = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";

  it("has the documented message", () => {
    expect(SELF_RECIPIENT_ERROR).toBe(
      "Recipient address cannot be the same as your connected sender wallet",
    );
  });

  it.each([
    ["exact", SENDER],
    ["padded with whitespace", `  ${SENDER}\t`],
    ["lower case", SENDER.toLowerCase()],
    ["mixed case with whitespace", ` ${SENDER.slice(0, 20).toLowerCase()}${SENDER.slice(20)} `],
  ])("rejects the sender's own key (%s)", (_label, recipient) => {
    expect(isSelfRecipient(recipient, SENDER)).toBe(true);
    expect(validateRecipient(recipient, SENDER)).toBe(SELF_RECIPIENT_ERROR);
  });

  it("matches a sender address that itself has stray whitespace", () => {
    expect(validateRecipient(SENDER, `  ${SENDER} `)).toBe(SELF_RECIPIENT_ERROR);
  });

  it("accepts a different valid key", () => {
    expect(isSelfRecipient(VALID_KEY, SENDER)).toBe(false);
    expect(validateRecipient(VALID_KEY, SENDER)).toBeNull();
  });

  it.each([[undefined], [null], [""], ["   "]])("skips the check when no wallet is connected (%j)", (sender) => {
    expect(isSelfRecipient(SENDER, sender)).toBe(false);
    expect(validateRecipient(SENDER, sender)).toBeNull();
  });

  it("still reports an empty recipient as required", () => {
    expect(validateRecipient("  ", SENDER)).toBe("Recipient address is required");
  });

  it("applies in validateStreamForm for step 2 and in flat mode, not for other steps", () => {
    const form = { ...VALID_FORM, recipient: SENDER };

    expect(validateStreamForm(form, { step: 2, senderAddress: SENDER })).toEqual({
      recipient: SELF_RECIPIENT_ERROR,
    });
    expect(validateStreamForm(form, { senderAddress: SENDER }).recipient).toBe(SELF_RECIPIENT_ERROR);
    expect(validateStreamForm(form, { step: 3, senderAddress: SENDER })).toEqual({});
    expect(validateStreamForm(form, { step: 2 })).toEqual({});
  });
});

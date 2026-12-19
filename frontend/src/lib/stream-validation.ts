/**
 * stream-validation.ts
 *
 * Canonical validation logic for stream creation.
 * Every entry point (wizard modal, full-page form, dashboard inline form)
 * MUST call these functions to enforce identical rules.
 *
 * Issue: Three divergent implementations had inconsistent validation —
 * only two of three checked recipient format, only one checked wallet balance.
 * This module closes those gaps.
 */

import { hasValidPrecision, validateAmountInput } from "@/utils/amount";
import { isValidStellarPublicKey } from "@/lib/stellar";

// ─── Types ────────────────────────────────────────────────────────────────────

export type DurationUnit =
  | "seconds"
  | "minutes"
  | "hours"
  | "days"
  | "weeks"
  | "months";

/**
 * Minimum XLM that must stay in the wallet to cover Stellar base reserves.
 * The native token balance reported by the XLM SAC includes funds that are
 * locked as reserves, so they must be subtracted before offering a "Max".
 */
export const XLM_BASE_RESERVE = 1;

export interface StreamFormData {
  recipient: string;
  token: string;
  amount: string;
  duration: string;
  durationUnit: DurationUnit;
  descriptionTag?: string;
  /**
   * Optional free-text note attached to the stream transaction.
   *
   * The schedule step edits it and caps it at 28 UTF-8 bytes, the Stellar memo
   * limit; it is not otherwise validated.
   */
  memo?: string;
}

/**
 * Return the amount of a token the wallet can actually spend.
 *
 * For XLM the Stellar base reserve is subtracted so a "Max" deposit never
 * leaves the account below the minimum balance. Other tokens are returned
 * as-is. Returns `null` when no usable balance is known.
 */
export function getSpendableBalance(
  walletBalance: string | null | undefined,
  token?: string | null,
): number | null {
  if (walletBalance === null || walletBalance === undefined || walletBalance === "") {
    return null;
  }
  const parsed = parseFloat(walletBalance);
  if (isNaN(parsed)) return null;
  if ((token ?? "").toUpperCase() === "XLM") {
    return Math.max(parsed - XLM_BASE_RESERVE, 0);
  }
  return parsed;
}

export type StreamFormErrors = Partial<Record<keyof StreamFormData, string>>;

export interface ValidationOptions {
  /**
   * When provided, only validate the fields relevant to the given wizard step:
   *   1 = Template (no field validation)
   *   2 = Recipient
   *   3 = Token
   *   4 = Amount
   *   5 = Schedule / Duration
   *
   * When omitted, validate ALL fields at once (flat-form mode).
   */
  step?: number;
  /** Display-formatted wallet balance for the selected token (e.g. "1000.5") */
  walletBalance?: string | null;
  /** The connected wallet's public key: a stream may not pay its own sender. */
  senderAddress?: string | null;
}

// ─── Individual field validators ──────────────────────────────────────────────

export const SELF_RECIPIENT_ERROR =
  "Recipient address cannot be the same as your connected sender wallet";

/**
 * True when `recipient` is the connected sender's own address. Compared after
 * trimming and case-insensitively, so a pasted key with stray whitespace or
 * the wrong case is still caught (#1632).
 */
export function isSelfRecipient(
  recipient: string,
  senderAddress?: string | null,
): boolean {
  const sender = senderAddress?.trim();
  if (!sender) return false;
  return recipient.trim().toUpperCase() === sender.toUpperCase();
}

export function validateRecipient(
  recipient: string,
  senderAddress?: string | null,
): string | null {
  const trimmed = recipient.trim();
  if (!trimmed) {
    return "Recipient address is required";
  }
  // Checked before the format so a lower-cased copy of the sender's own key
  // reports the actual problem rather than "invalid key".
  if (isSelfRecipient(trimmed, senderAddress)) {
    return SELF_RECIPIENT_ERROR;
  }
  if (!isValidStellarPublicKey(trimmed)) {
    return "Invalid Stellar public key (must start with 'G' and be 56 characters)";
  }
  return null;
}

export function validateToken(token: string): string | null {
  if (!token || !token.trim()) {
    return "Please select a token";
  }
  return null;
}

export function validateAmount(
  amount: string,
  walletBalance?: string | null,
  token?: string | null,
): string | null {
  const trimmed = amount.trim();
  if (!trimmed) {
    return "Amount is required";
  }

  const parsed = parseFloat(trimmed);
  if (isNaN(parsed) || parsed <= 0) {
    return "Amount must be a positive number";
  }

  if (!hasValidPrecision(trimmed, 7)) {
    return "Amount exceeds maximum precision (7 decimal places)";
  }

  // Use the richer validateAmountInput for extra safety
  const deepCheck = validateAmountInput(trimmed, 7);
  if (deepCheck) {
    return deepCheck;
  }

  // Wallet balance check — applied uniformly across all entry points.
  // XLM reserves are subtracted so users cannot deposit funds that are
  // locked as the account's minimum balance.
  const available = getSpendableBalance(walletBalance, token);
  if (available !== null && parsed > available) {
    return "Amount exceeds wallet balance";
  }

  return null;
}

export function validateDuration(duration: string): string | null {
  const trimmed = duration.trim();
  if (!trimmed) {
    return "Duration is required";
  }
  const parsed = parseFloat(trimmed);
  if (isNaN(parsed) || parsed <= 0) {
    return "Duration must be a positive number";
  }
  return null;
}

// ─── Composite validator ──────────────────────────────────────────────────────

/**
 * Validate stream form fields.
 *
 * In **step mode** (`options.step` is set) only the fields for the given wizard
 * step are checked.  In **flat mode** (no step) every field is validated.
 *
 * @returns An object of field→error entries.  Empty object = valid.
 */
export function validateStreamForm(
  data: StreamFormData,
  options: ValidationOptions = {},
): StreamFormErrors {
  const { step, walletBalance, senderAddress } = options;
  const errors: StreamFormErrors = {};

  const shouldValidate = (
    fieldStep: number,
  ): boolean => (step === undefined || step === fieldStep);

  // Step 1 = Template selection — no field validation required
  // Step 2 = Recipient
  if (shouldValidate(2)) {
    const recipientError = validateRecipient(data.recipient, senderAddress);
    if (recipientError) errors.recipient = recipientError;
  }

  // Step 3 = Token
  if (shouldValidate(3)) {
    const tokenError = validateToken(data.token);
    if (tokenError) errors.token = tokenError;
  }

  // Step 4 = Amount
  if (shouldValidate(4)) {
    const amountError = validateAmount(data.amount, walletBalance, data.token);
    if (amountError) errors.amount = amountError;
  }

  // Step 5 = Duration / Schedule
  if (shouldValidate(5)) {
    const durationError = validateDuration(data.duration);
    if (durationError) errors.duration = durationError;
  }

  return errors;
}

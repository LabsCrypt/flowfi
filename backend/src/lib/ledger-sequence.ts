/**
 * Strict parsing of a ledger sequence number from untrusted input (request
 * bodies, query strings).
 *
 * Stellar ledger sequences are uint32, so a valid value is a whole number from
 * 0 to 4_294_967_295. `Number(x)` alone is too lenient for an admin operation
 * that rewinds the indexer: it turns `null`, `""`, `false` and `[]` into 0,
 * `true` into 1, `"0x10"` into 16 and `"1e3"` into 1000, and an integer past
 * 2^53 into a rounded neighbour. This accepts only a JSON integer or a string
 * of decimal digits, within range.
 */

/** The largest ledger sequence Stellar can represent (uint32). */
export const MAX_LEDGER_SEQUENCE = 4_294_967_295;

/** Returns the ledger sequence, or `null` if `value` is not a valid one. */
export function parseLedgerSequence(value: unknown): number | null {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    // Digits only: no sign, whitespace, decimal point, exponent or hex prefix.
    // Long digit strings fall out of range below rather than being rounded.
    if (value.length > String(MAX_LEDGER_SEQUENCE).length) return null;
    parsed = Number(value);
  } else {
    return null;
  }

  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_LEDGER_SEQUENCE) return null;
  return parsed;
}

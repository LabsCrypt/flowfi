import { describe, expect, it } from 'vitest';
import { MAX_LEDGER_SEQUENCE, parseLedgerSequence } from '../src/lib/ledger-sequence.js';

describe('parseLedgerSequence (#1726)', () => {
  it.each([
    [0, 0],
    [1, 1],
    [500, 500],
    [MAX_LEDGER_SEQUENCE, MAX_LEDGER_SEQUENCE],
    ['0', 0],
    ['123', 123],
    ['007', 7],
    ['4294967295', MAX_LEDGER_SEQUENCE],
  ])('accepts %j as %d', (input, expected) => {
    expect(parseLedgerSequence(input)).toBe(expected);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['negative', -1],
    ['negative zero string', '-0'],
    ['fractional', 12.34],
    ['fractional string', '12.5'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe integer', 2 ** 53 + 2],
    ['one past uint32', MAX_LEDGER_SEQUENCE + 1],
    ['one past uint32 as a string', '4294967296'],
    ['empty string', ''],
    ['whitespace', '  '],
    ['padded digits', ' 12 '],
    ['signed digits', '+12'],
    ['hex', '0x10'],
    ['exponent', '1e3'],
    ['words', 'not-a-number'],
    ['boolean true', true],
    ['boolean false', false],
    ['array', [5]],
    ['object', { ledger: 5 }],
    ['bigint', 5n],
  ])('rejects %s', (_label, input) => {
    expect(parseLedgerSequence(input)).toBeNull();
  });
});

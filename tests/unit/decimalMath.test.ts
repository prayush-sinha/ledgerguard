import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.js';
import {
  Decimal,
  formatAmount4,
  isZeroSum,
  parseNonNegativeAmount,
  parsePositiveAmount,
  sumAmounts,
} from '../../src/utils/decimal.js';

describe('decimalMath utilities', () => {
  it('computes exact decimal arithmetic without IEEE-754 drift (0.1 + 0.2)', () => {
    const result = new Decimal('0.1').plus('0.2');
    expect(result.toString()).toBe('0.3');
    expect(formatAmount4(result)).toBe('0.3000');
  });

  it('rounds using ROUND_HALF_UP when formatting to 4 decimals', () => {
    expect(formatAmount4(new Decimal('10.12345'))).toBe('10.1235');
    expect(formatAmount4(new Decimal('10.12344'))).toBe('10.1234');
    expect(formatAmount4('1250.5')).toBe('1250.5000');
  });

  describe('parsePositiveAmount', () => {
    it.each([
      ['0.0001', '0.0001'],
      ['100', '100.0000'],
      ['1250.5', '1250.5000'],
      ['9999999999999999.9999', '9999999999999999.9999'],
      ['00042.125', '42.1250'],
      [42.25, '42.2500'],
    ])('accepts valid positive amount %s', (input, expected) => {
      const parsed = parsePositiveAmount(input);
      expect(formatAmount4(parsed)).toBe(expected);
    });

    it.each<unknown>([
      '0',
      '0.0000',
      0,
      '-1',
      '-0.0001',
      -10.5,
      '1.12345',
      '0.00001',
      '10000000000000000',
      '10000000000000000.0000',
      '1e5',
      '+10',
      '',
      '   ',
      'abc',
      NaN,
      Infinity,
      -Infinity,
      null,
      undefined,
      {},
      [],
    ])('rejects invalid or non-positive input %p', (input) => {
      try {
        parsePositiveAmount(input);
        expect.fail(`Expected parsePositiveAmount(${String(input)}) to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        const appErr = err as AppError;
        expect(appErr.statusCode).toBe(400);
        expect(appErr.code).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('parseNonNegativeAmount', () => {
    it.each([
      ['0', '0.0000'],
      ['0.0', '0.0000'],
      ['0.0000', '0.0000'],
      [0, '0.0000'],
      ['1000.1234', '1000.1234'],
      ['9999999999999999.9999', '9999999999999999.9999'],
    ])('accepts valid non-negative amount %s', (input, expected) => {
      expect(formatAmount4(parseNonNegativeAmount(input))).toBe(expected);
    });

    it.each<unknown>([
      '-0.0001',
      '-100',
      -1,
      '1.12345',
      '10000000000000000',
      'not-a-number',
      NaN,
      Infinity,
      null,
    ])('rejects negative or invalid input %p', (input) => {
      try {
        parseNonNegativeAmount(input);
        expect.fail(`Expected parseNonNegativeAmount(${String(input)}) to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).code).toBe('VALIDATION_ERROR');
      }
    });
  });

  it('computes sumAmounts and isZeroSum accurately', () => {
    expect(formatAmount4(sumAmounts(['0.1', '0.2', '0.3']))).toBe('0.6000');
    expect(isZeroSum(['0.1', '0.2'], ['0.3000'])).toBe(true);
    expect(isZeroSum(['100.0000', '25.5555'], ['125.5555'])).toBe(true);
    expect(isZeroSum(['100.0000'], ['99.9999'])).toBe(false);
    expect(isZeroSum([], [])).toBe(true);
  });
});

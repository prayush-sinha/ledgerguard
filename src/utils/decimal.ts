import { Decimal } from 'decimal.js';
import { AppError } from '../errors.js';

Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

export { Decimal };

const AMOUNT_PATTERN = /^\d+(\.\d{1,4})?$/;
const MAX_INTEGER_DIGITS = 16;

function normalizeNumericInput(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!AMOUNT_PATTERN.test(trimmed)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Amount must be a non-negative decimal string with up to 4 decimal places',
        { raw },
      );
    }
    return trimmed;
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Amount must be a finite number', { raw });
    }
    const asString = String(raw);
    if (!AMOUNT_PATTERN.test(asString)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Amount must be a non-negative number with up to 4 decimal places',
        { raw },
      );
    }
    return asString;
  }

  throw new AppError(400, 'VALIDATION_ERROR', 'Amount must be a decimal string or number', {
    type: typeof raw,
  });
}

function assertFitsNumeric20_4(normalized: string): Decimal {
  const [rawInt] = normalized.split('.');
  const significantInt = rawInt.replace(/^0+(?=\d)/, '');
  if (significantInt.length > MAX_INTEGER_DIGITS) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Amount exceeds maximum precision of ${MAX_INTEGER_DIGITS} integer digits`,
      { amount: normalized },
    );
  }
  return new Decimal(normalized);
}

export function parsePositiveAmount(raw: unknown): Decimal {
  const normalized = normalizeNumericInput(raw);
  const parsed = assertFitsNumeric20_4(normalized);
  if (!parsed.gt(0)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Amount must be strictly greater than zero', {
      amount: normalized,
    });
  }
  return parsed;
}

export function parseNonNegativeAmount(raw: unknown): Decimal {
  const normalized = normalizeNumericInput(raw);
  const parsed = assertFitsNumeric20_4(normalized);
  if (parsed.lt(0)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Amount cannot be negative', {
      amount: normalized,
    });
  }
  return parsed;
}

export function formatAmount4(value: Decimal | string | number): string {
  return new Decimal(value).toFixed(4);
}

export function toDecimal(value: Decimal | string | number): Decimal {
  return new Decimal(value);
}

export function sumAmounts(values: ReadonlyArray<Decimal | string | number>): Decimal {
  let total = new Decimal(0);
  for (const val of values) {
    total = total.plus(new Decimal(val));
  }
  return total;
}

export function isZeroSum(
  debits: ReadonlyArray<Decimal | string | number>,
  credits: ReadonlyArray<Decimal | string | number>,
): boolean {
  return sumAmounts(debits).eq(sumAmounts(credits));
}

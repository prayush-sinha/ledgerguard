import crypto from 'node:crypto';
import { formatAmount4 } from './decimal.js';

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      if (record[key] !== undefined) {
        out[key] = canonicalizeJson(record[key]);
      }
    }
    return out;
  }
  return value;
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJson(value));
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export interface TransferHashInput {
  fromAccountId: string;
  toAccountId: string;
  amount: string | number;
  currency: string;
  description?: string | null;
}

export function computeTransferRequestHash(input: TransferHashInput): string {
  return sha256Hex(
    canonicalStringify({
      endpoint: 'POST /api/transfers',
      payload: {
        amount: formatAmount4(input.amount),
        currency: input.currency,
        description: input.description ?? null,
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
      },
    }),
  );
}

export interface ReverseHashInput {
  transactionId: string;
  reason?: string | null;
}

export function computeReverseRequestHash(input: ReverseHashInput): string {
  return sha256Hex(
    canonicalStringify({
      endpoint: 'POST /api/transfers/:id/reverse',
      payload: {
        reason: input.reason ?? null,
        transactionId: input.transactionId,
      },
    }),
  );
}

export function hmacSha256Hex(secret: string, rawBody: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

export function signWebhookPayload(secret: string, rawBody: string): string {
  return `sha256=${hmacSha256Hex(secret, rawBody)}`;
}

const HEX_64_RE = /^[0-9a-f]{64}$/i;

export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: unknown,
): boolean {
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const actualHex = signatureHeader.slice('sha256='.length);
  if (!HEX_64_RE.test(actualHex)) {
    return false;
  }
  const expectedHex = hmacSha256Hex(secret, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(actualHex.toLowerCase(), 'hex');
  if (expectedBuf.length !== actualBuf.length || expectedBuf.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

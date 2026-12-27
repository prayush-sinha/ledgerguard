import { describe, expect, it } from 'vitest';
import {
  canonicalStringify,
  computeReverseRequestHash,
  computeTransferRequestHash,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../../src/utils/hash.js';

describe('canonical hashing & webhook HMAC signature', () => {
  it('produces identical canonical JSON regardless of object key order', () => {
    const a = canonicalStringify({
      b: 2,
      a: { z: true, m: [3, 1, 2], a: 'hello' },
      omitted: undefined,
    });
    const b = canonicalStringify({
      a: { a: 'hello', m: [3, 1, 2], z: true },
      b: 2,
    });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"a":"hello","m":[3,1,2],"z":true},"b":2}');
  });

  it('normalizes transfer amount formatting in request hash ("1250.5" == "1250.5000")', () => {
    const base = {
      fromAccountId: '11111111-1111-4111-8111-111111111111',
      toAccountId: '22222222-2222-4222-8222-222222222222',
      currency: 'INR',
    };

    const h1 = computeTransferRequestHash({ ...base, amount: '1250.5' });
    const h2 = computeTransferRequestHash({ ...base, amount: '1250.5000', description: null });
    const h3 = computeTransferRequestHash({ ...base, amount: 1250.5, description: undefined });
    const hDiffAmount = computeTransferRequestHash({ ...base, amount: '1250.5001' });
    const hDiffDesc = computeTransferRequestHash({ ...base, amount: '1250.5', description: 'rent' });

    expect(h1).toBe(h2);
    expect(h1).toBe(h3);
    expect(h1).not.toBe(hDiffAmount);
    expect(h1).not.toBe(hDiffDesc);
  });

  it('scopes request hashes by endpoint and normalizes reversal reason', () => {
    const txId = '33333333-3333-4333-8333-333333333333';
    const r1 = computeReverseRequestHash({ transactionId: txId });
    const r2 = computeReverseRequestHash({ transactionId: txId, reason: null });
    const r3 = computeReverseRequestHash({ transactionId: txId, reason: 'duplicate charge' });

    expect(r1).toBe(r2);
    expect(r1).not.toBe(r3);

    const t1 = computeTransferRequestHash({
      fromAccountId: txId,
      toAccountId: txId,
      amount: '10.0000',
      currency: 'INR',
    });
    expect(r1).not.toBe(t1);
  });

  describe('signWebhookPayload & verifyWebhookSignature', () => {
    const secret = 'super-secret-key';
    const rawBody = JSON.stringify({ eventId: '1', type: 'payment.posted', amount: '50.0000' });

    it('accepts valid signature and uppercase hex variant', () => {
      const sig = signWebhookPayload(secret, rawBody);
      expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(verifyWebhookSignature(secret, rawBody, sig)).toBe(true);

      const upperSig = `sha256=${sig.slice('sha256='.length).toUpperCase()}`;
      expect(verifyWebhookSignature(secret, rawBody, upperSig)).toBe(true);
    });

    it('rejects wrong secret or modified body', () => {
      const sig = signWebhookPayload(secret, rawBody);
      expect(verifyWebhookSignature('wrong-secret', rawBody, sig)).toBe(false);
      expect(verifyWebhookSignature(secret, `${rawBody} `, sig)).toBe(false);
    });

    it.each<unknown>([
      undefined,
      null,
      '',
      123,
      'deadbeef',
      signWebhookPayload(secret, rawBody).slice('sha256='.length),
      'sha256=deadbeef',
      `sha256=${'a'.repeat(63)}`,
      `sha256=${'a'.repeat(65)}`,
      `sha256=${'g'.repeat(64)}`,
      `md5=${'a'.repeat(64)}`,
    ])('returns false without throwing for malformed signature %p', (badSig) => {
      expect(() => verifyWebhookSignature(secret, rawBody, badSig)).not.toThrow();
      expect(verifyWebhookSignature(secret, rawBody, badSig)).toBe(false);
    });
  });
});

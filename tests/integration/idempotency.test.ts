import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeTransferRequestHash } from '../../src/utils/hash.js';
import { createTestContext, type TestContext } from '../helpers/testContext.js';

interface AccountCreateBody {
  account: { id: string; balance: string };
  fundingTransaction: { id: string; txType?: string; tx_type?: string } | null;
}

interface TransferSuccessBody {
  transaction: { id: string; status: string; amount: string };
  entries: Array<{ id: string | number; direction: string; amount: string }>;
  outboxEventId: string;
}

interface ReverseSuccessBody {
  reversalTransaction: { id: string; txType?: string; tx_type?: string; status: string };
  originalTransaction: { id: string; status: string };
  entries: Array<{ id: string | number; direction: string; amount: string }>;
  outboxEventId: string;
}

interface ErrorBody {
  error: { code: string; message: string };
}

describe('idempotency & reversal integration tests', () => {
  let ctx: TestContext;
  let aliceId: string;
  let bobId: string;
  let aliceFundingTxId: string;

  beforeEach(async () => {
    ctx = await createTestContext();

    const aRes = await ctx.request<AccountCreateBody>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Alice', currency: 'INR', initialBalance: '2000.0000' }),
    });
    const bRes = await ctx.request<AccountCreateBody>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Bob', currency: 'INR', initialBalance: '100.0000' }),
    });

    aliceId = aRes.body.account.id;
    bobId = bRes.body.account.id;
    aliceFundingTxId = aRes.body.fundingTransaction!.id;
  });

  afterEach(async () => {
    await ctx?.close();
  });

  it('prevents double-spend under a concurrent duplicate retry storm and replays identically', async () => {
    const key = 'storm-key-1';
    const payload = {
      fromAccountId: aliceId,
      toAccountId: bobId,
      amount: '250.0000',
      currency: 'INR',
      description: 'storm payment',
    };

    const storm = await Promise.all(
      Array.from({ length: 10 }, () =>
        ctx.request<TransferSuccessBody | ErrorBody>('/api/transfers', {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          body: JSON.stringify(payload),
        }),
      ),
    );

    const successes = storm.filter((r) => r.status === 201);
    const inFlightConflicts = storm.filter(
      (r) =>
        r.status === 409 && (r.body as ErrorBody).error?.code === 'REQUEST_IN_FLIGHT_RETRY_LATER',
    );
    expect(successes.length).toBeGreaterThanOrEqual(1);
    expect(successes.length + inFlightConflicts.length).toBe(10);

    const txCount = await ctx.db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM transactions WHERE tx_type = 'TRANSFER'",
    );
    expect(txCount.rows[0].count).toBe('1');

    const replay = await ctx.request<TransferSuccessBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(payload),
    });

    expect(replay.status).toBe(201);
    expect(replay.headers.get('x-idempotent-replay')).toBe('true');
    expect(replay.body.transaction.id).toBe(
      (successes[0].body as TransferSuccessBody).transaction.id,
    );
  });

  it('treats "1250.5" and "1250.5000" as canonical hash matches while rejecting mismatched payloads', async () => {
    const key = 'canonical-key-1';
    const first = await ctx.request<TransferSuccessBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '1250.5',
        currency: 'INR',
      }),
    });
    expect(first.status).toBe(201);

    const equivalentReplay = await ctx.request<TransferSuccessBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify({
        toAccountId: bobId,
        currency: 'INR',
        amount: '1250.5000',
        fromAccountId: aliceId,
      }),
    });
    expect(equivalentReplay.status).toBe(201);
    expect(equivalentReplay.headers.get('x-idempotent-replay')).toBe('true');
    expect(equivalentReplay.body.transaction.id).toBe(first.body.transaction.id);

    const mismatch = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '1250.51',
        currency: 'INR',
      }),
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe('IDEMPOTENCY_KEY_REUSE_MISMATCH');
  });

  it('validates Idempotency-Key header presence and length bounds', async () => {
    const missing = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '10.0000',
        currency: 'INR',
      }),
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const tooLong = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'k'.repeat(256) },
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '10.0000',
        currency: 'INR',
      }),
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
  });

  it('caches deterministic 4xx (INSUFFICIENT_FUNDS) responses on replay', async () => {
    const key = 'insufficient-cached-key';
    const payload = {
      fromAccountId: aliceId,
      toAccountId: bobId,
      amount: '99999.0000',
      currency: 'INR',
    };

    const first = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(422);
    expect(first.body.error.code).toBe('INSUFFICIENT_FUNDS');

    // Even if Alice is later funded, replaying the SAME key returns the cached deterministic 422
    await ctx.request(`/api/accounts/${aliceId}/fund`, {
      method: 'POST',
      body: JSON.stringify({ amount: '100000.0000' }),
    });

    const replay = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(payload),
    });
    expect(replay.status).toBe(422);
    expect(replay.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(replay.headers.get('x-idempotent-replay')).toBe('true');
  });

  it('recovers an expired IN_PROGRESS lease once locked_until <= NOW()', async () => {
    const key = 'expired-lease-key';
    const payload = {
      fromAccountId: aliceId,
      toAccountId: bobId,
      amount: '55.0000',
      currency: 'INR',
      description: 'lease recovery',
    };

    const hash = computeTransferRequestHash(payload);
    await ctx.db.query(
      `INSERT INTO idempotency_keys (key, request_hash, status, locked_until)
       VALUES ($1, $2, 'IN_PROGRESS', NOW() + INTERVAL '30 seconds')`,
      [key, hash],
    );

    // Active lease must reject with 409 REQUEST_IN_FLIGHT_RETRY_LATER
    const activeConflict = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(payload),
    });
    expect(activeConflict.status).toBe(409);
    expect(activeConflict.body.error.code).toBe('REQUEST_IN_FLIGHT_RETRY_LATER');

    // Expire the lease and verify seamless recovery
    await ctx.db.query(
      "UPDATE idempotency_keys SET locked_until = NOW() - INTERVAL '1 second' WHERE key = $1",
      [key],
    );

    const recovered = await ctx.request<TransferSuccessBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(payload),
    });
    expect(recovered.status).toBe(201);
    expect(recovered.body.transaction.amount).toBe('55.0000');
  });

  it('enforces reversal idempotency, ALREADY_REVERSED, and REVERSAL_NOT_ALLOWED on FUNDING/REVERSAL', async () => {
    const transferRes = await ctx.request<TransferSuccessBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'tx-to-reverse' },
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '150.0000',
        currency: 'INR',
      }),
    });
    expect(transferRes.status).toBe(201);
    const txId = transferRes.body.transaction.id;

    // Reverse with Idempotency-Key
    const rev1 = await ctx.request<ReverseSuccessBody>(`/api/transfers/${txId}/reverse`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'reverse-key-1' },
      body: JSON.stringify({ reason: 'customer requested refund' }),
    });
    expect(rev1.status).toBe(201);
    expect(rev1.body.originalTransaction.status).toBe('REVERSED');
    expect(rev1.body.reversalTransaction.status).toBe('POSTED');
    const reversalTxId = rev1.body.reversalTransaction.id;

    // Replay same reversal key
    const revReplay = await ctx.request<ReverseSuccessBody>(`/api/transfers/${txId}/reverse`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'reverse-key-1' },
      body: JSON.stringify({ reason: 'customer requested refund' }),
    });
    expect(revReplay.status).toBe(201);
    expect(revReplay.headers.get('x-idempotent-replay')).toBe('true');
    expect(revReplay.body.reversalTransaction.id).toBe(reversalTxId);

    // Same reversal key with mismatched reason -> 409 IDEMPOTENCY_KEY_REUSE_MISMATCH
    const revMismatch = await ctx.request<ErrorBody>(`/api/transfers/${txId}/reverse`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'reverse-key-1' },
      body: JSON.stringify({ reason: 'different reason' }),
    });
    expect(revMismatch.status).toBe(409);
    expect(revMismatch.body.error.code).toBe('IDEMPOTENCY_KEY_REUSE_MISMATCH');

    // New reversal key on already reversed tx -> 409 ALREADY_REVERSED
    const revAgain = await ctx.request<ErrorBody>(`/api/transfers/${txId}/reverse`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'reverse-key-2' },
      body: JSON.stringify({ reason: 'second attempt' }),
    });
    expect(revAgain.status).toBe(409);
    expect(revAgain.body.error.code).toBe('ALREADY_REVERSED');

    // Reversing a FUNDING transaction -> 409 REVERSAL_NOT_ALLOWED
    const revFunding = await ctx.request<ErrorBody>(
      `/api/transfers/${aliceFundingTxId}/reverse`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'reverse-funding-key' },
        body: JSON.stringify({ reason: 'cannot reverse funding' }),
      },
    );
    expect(revFunding.status).toBe(409);
    expect(revFunding.body.error.code).toBe('REVERSAL_NOT_ALLOWED');

    // Reversing a REVERSAL transaction -> 409 REVERSAL_NOT_ALLOWED
    const revReversal = await ctx.request<ErrorBody>(`/api/transfers/${reversalTxId}/reverse`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'reverse-reversal-key' },
      body: JSON.stringify({ reason: 'cannot reverse reversal' }),
    });
    expect(revReversal.status).toBe(409);
    expect(revReversal.body.error.code).toBe('REVERSAL_NOT_ALLOWED');
  });
});

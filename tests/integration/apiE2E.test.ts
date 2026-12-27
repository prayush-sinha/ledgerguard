import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../helpers/testContext.js';

interface AccountDto {
  id: string;
  ownerName: string;
  accountType: 'USER' | 'SYSTEM_TREASURY';
  currency: string;
  balance: string;
}

interface TransactionDto {
  id: string;
  txType: 'TRANSFER' | 'FUNDING' | 'REVERSAL';
  status: 'POSTED' | 'DISPUTED' | 'REVERSED';
  currency: string;
  amount: string;
}

interface ErrorBody {
  error: { code: string; message: string };
}

describe('full HTTP API end-to-end flows', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(async () => {
    await ctx?.close();
  });

  it('creates accounts with 0 vs non-zero initialBalance and blocks SYSTEM_TREASURY operations', async () => {
    const zeroAcct = await ctx.request<{
      account: AccountDto;
      fundingTransaction: TransactionDto | null;
    }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Zero User', currency: 'INR', initialBalance: '0' }),
    });
    expect(zeroAcct.status).toBe(201);
    expect(zeroAcct.body.account.balance).toBe('0.0000');
    expect(zeroAcct.body.fundingTransaction).toBeNull();

    const fundedAcct = await ctx.request<{
      account: AccountDto;
      fundingTransaction: TransactionDto | null;
    }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Funded User', currency: 'INR', initialBalance: '1000.0000' }),
    });
    expect(fundedAcct.status).toBe(201);
    expect(fundedAcct.body.account.balance).toBe('1000.0000');
    expect(fundedAcct.body.fundingTransaction).not.toBeNull();
    expect(fundedAcct.body.fundingTransaction!.txType).toBe('FUNDING');

    const defaultList = await ctx.request<{ accounts: AccountDto[] }>('/api/accounts');
    expect(defaultList.status).toBe(200);
    expect(defaultList.body.accounts.every((a) => a.accountType === 'USER')).toBe(true);

    const withSystem = await ctx.request<{ accounts: AccountDto[] }>(
      '/api/accounts?includeSystem=true',
    );
    expect(withSystem.status).toBe(200);
    const treasury = withSystem.body.accounts.find((a) => a.accountType === 'SYSTEM_TREASURY');
    expect(treasury).toBeDefined();

    // Direct manual funding of SYSTEM_TREASURY is forbidden (403)
    const fundTreasury = await ctx.request<ErrorBody>(`/api/accounts/${treasury!.id}/fund`, {
      method: 'POST',
      body: JSON.stringify({ amount: '100.0000' }),
    });
    expect(fundTreasury.status).toBe(403);
    expect(fundTreasury.body.error.code).toBe('SYSTEM_ACCOUNT_OPERATION_FORBIDDEN');

    // Transfer involving SYSTEM_TREASURY is forbidden (403)
    const transferFromTreasury = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'treasury-transfer-block' },
      body: JSON.stringify({
        fromAccountId: treasury!.id,
        toAccountId: zeroAcct.body.account.id,
        amount: '50.0000',
        currency: 'INR',
      }),
    });
    expect(transferFromTreasury.status).toBe(403);
    expect(transferFromTreasury.body.error.code).toBe('SYSTEM_ACCOUNT_OPERATION_FORBIDDEN');
  });

  it('paginates account statements with keyset cursor without duplicates or gaps', async () => {
    const aRes = await ctx.request<{ account: AccountDto }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Payer', currency: 'INR', initialBalance: '1000.0000' }),
    });
    const bRes = await ctx.request<{ account: AccountDto }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Receiver', currency: 'INR', initialBalance: '0' }),
    });
    const payerId = aRes.body.account.id;
    const receiverId = bRes.body.account.id;

    for (let i = 1; i <= 4; i++) {
      const t = await ctx.request('/api/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': `stmt-tx-${i}` },
        body: JSON.stringify({
          fromAccountId: payerId,
          toAccountId: receiverId,
          amount: `${i * 10}.0000`,
          currency: 'INR',
        }),
      });
      expect(t.status).toBe(201);
    }

    // Payer has 1 FUNDING + 4 TRANSFER entries = 5 total
    const page1 = await ctx.request<{
      entries: Array<{ id: string }>;
      nextCursor: string | null;
    }>(`/api/accounts/${payerId}/statement?limit=2`);
    expect(page1.status).toBe(200);
    expect(page1.body.entries).toHaveLength(2);
    expect(page1.body.nextCursor).not.toBeNull();

    const page2 = await ctx.request<{
      entries: Array<{ id: string }>;
      nextCursor: string | null;
    }>(`/api/accounts/${payerId}/statement?limit=2&cursor=${page1.body.nextCursor}`);
    expect(page2.status).toBe(200);
    expect(page2.body.entries).toHaveLength(2);
    expect(page2.body.nextCursor).not.toBeNull();

    const page3 = await ctx.request<{
      entries: Array<{ id: string }>;
      nextCursor: string | null;
    }>(`/api/accounts/${payerId}/statement?limit=2&cursor=${page2.body.nextCursor}`);
    expect(page3.status).toBe(200);
    expect(page3.body.entries).toHaveLength(1);
    expect(page3.body.nextCursor).toBeNull();

    const allIds = [
      ...page1.body.entries.map((e) => e.id),
      ...page2.body.entries.map((e) => e.id),
      ...page3.body.entries.map((e) => e.id),
    ];
    expect(new Set(allIds).size).toBe(5);
  });

  it('executes full transfer -> dispute analyze -> deny -> re-dispute -> reverse lifecycle', async () => {
    const aRes = await ctx.request<{
      account: AccountDto;
      fundingTransaction: TransactionDto;
    }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Alice', currency: 'INR', initialBalance: '500.0000' }),
    });
    const bRes = await ctx.request<{ account: AccountDto }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Bob', currency: 'INR', initialBalance: '0' }),
    });

    const txRes = await ctx.request<{ transaction: TransactionDto }>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'e2e-dispute-tx' },
      body: JSON.stringify({
        fromAccountId: aRes.body.account.id,
        toAccountId: bRes.body.account.id,
        amount: '125.0000',
        currency: 'INR',
      }),
    });
    expect(txRes.status).toBe(201);
    const txId = txRes.body.transaction.id;

    // 1. Analyze dispute -> POSTED becomes DISPUTED
    const analyze1 = await ctx.request<{
      transaction: TransactionDto;
      analysis: { source: string; risk_score: number };
    }>(`/api/disputes/${txId}/analyze`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'Did not authorize this transfer' }),
    });
    expect(analyze1.status).toBe(200);
    expect(analyze1.body.transaction.status).toBe('DISPUTED');
    expect(analyze1.body.analysis.source).toBe('deterministic_fallback');

    // 2. Deny dispute -> DISPUTED becomes POSTED
    const deny = await ctx.request<{ transaction: TransactionDto }>(
      `/api/disputes/${txId}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({ action: 'DENY' }),
      },
    );
    expect(deny.status).toBe(200);
    expect(deny.body.transaction.status).toBe('POSTED');

    // Denying an already POSTED transaction -> 409 INVALID_STATE_TRANSITION
    const denyAgain = await ctx.request<ErrorBody>(`/api/disputes/${txId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ action: 'DENY' }),
    });
    expect(denyAgain.status).toBe(409);
    expect(denyAgain.body.error.code).toBe('INVALID_STATE_TRANSITION');

    // 3. Re-dispute -> POSTED becomes DISPUTED
    const analyze2 = await ctx.request<{ transaction: TransactionDto }>(
      `/api/disputes/${txId}/analyze`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: 'Escalating dispute with new evidence' }),
      },
    );
    expect(analyze2.status).toBe(200);
    expect(analyze2.body.transaction.status).toBe('DISPUTED');

    // 4. Reverse disputed transaction -> DISPUTED becomes REVERSED
    const reverse = await ctx.request<{ originalTransaction: TransactionDto }>(
      `/api/transfers/${txId}/reverse`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'e2e-reverse-disputed' },
        body: JSON.stringify({ reason: 'Approved dispute refund' }),
      },
    );
    expect(reverse.status).toBe(201);
    expect(reverse.body.originalTransaction.status).toBe('REVERSED');

    // 5. Cannot dispute a REVERSED transaction
    const analyzeReversed = await ctx.request<ErrorBody>(`/api/disputes/${txId}/analyze`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'Trying after reversal' }),
    });
    expect(analyzeReversed.status).toBe(409);
    expect(analyzeReversed.body.error.code).toBe('CANNOT_DISPUTE_REVERSED_TX');

    // 6. Cannot dispute a FUNDING transaction
    const analyzeFunding = await ctx.request<ErrorBody>(
      `/api/disputes/${aRes.body.fundingTransaction.id}/analyze`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: 'Disputing funding' }),
      },
    );
    expect(analyzeFunding.status).toBe(409);
    expect(analyzeFunding.body.error.code).toBe('DISPUTE_NOT_ALLOWED');
  });

  it('rejects invalid UUIDs, query params, self-transfers, currency mismatches, malformed JSON, and unknown API routes', async () => {
    const badUuid1 = await ctx.request<ErrorBody>('/api/accounts/not-a-uuid/statement');
    expect(badUuid1.status).toBe(400);
    expect(badUuid1.body.error.code).toBe('VALIDATION_ERROR');

    const badUuid2 = await ctx.request<ErrorBody>('/api/transfers/not-a-uuid/reverse', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'bad-uuid-rev' },
      body: JSON.stringify({}),
    });
    expect(badUuid2.status).toBe(400);
    expect(badUuid2.body.error.code).toBe('VALIDATION_ERROR');

    const badUuid3 = await ctx.request<ErrorBody>('/api/disputes/not-a-uuid/analyze', {
      method: 'POST',
      body: JSON.stringify({ reason: 'invalid id' }),
    });
    expect(badUuid3.status).toBe(400);
    expect(badUuid3.body.error.code).toBe('VALIDATION_ERROR');

    const badOutboxId = await ctx.request<ErrorBody>('/api/outbox/abc/retry', { method: 'POST' });
    expect(badOutboxId.status).toBe(400);
    expect(badOutboxId.body.error.code).toBe('VALIDATION_ERROR');

    const aRes = await ctx.request<{ account: AccountDto }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'INR User', currency: 'INR', initialBalance: '100.0000' }),
    });
    const uRes = await ctx.request<{ account: AccountDto }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'USD User', currency: 'USD', initialBalance: '100.0000' }),
    });
    const inrId = aRes.body.account.id;
    const usdId = uRes.body.account.id;

    const badLimit = await ctx.request<ErrorBody>(`/api/accounts/${inrId}/statement?limit=101`);
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.error.code).toBe('VALIDATION_ERROR');

    const badCursor = await ctx.request<ErrorBody>(`/api/accounts/${inrId}/statement?cursor=0`);
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe('VALIDATION_ERROR');

    const selfTransfer = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'self-transfer-key' },
      body: JSON.stringify({
        fromAccountId: inrId,
        toAccountId: inrId,
        amount: '10.0000',
        currency: 'INR',
      }),
    });
    expect(selfTransfer.status).toBe(400);
    expect(selfTransfer.body.error.code).toBe('SELF_TRANSFER_FORBIDDEN');

    const currencyMismatch = await ctx.request<ErrorBody>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'currency-mismatch-key' },
      body: JSON.stringify({
        fromAccountId: inrId,
        toAccountId: usdId,
        amount: '10.0000',
        currency: 'INR',
      }),
    });
    expect(currencyMismatch.status).toBe(422);
    expect(currencyMismatch.body.error.code).toBe('CURRENCY_MISMATCH');

    const invalidJson = await ctx.request<ErrorBody>('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.error.code).toBe('INVALID_JSON');

    const routeNotFound = await ctx.request<ErrorBody>('/api/unknown/endpoint');
    expect(routeNotFound.status).toBe(404);
    expect(routeNotFound.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('serves /api/health, / Ops Console HTML, and /api/architecture/graph', async () => {
    const health = await ctx.request<{ status: string; dbMode: string; timestamp: string }>(
      '/api/health',
    );
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.dbMode).toBe('pglite');

    const html = await ctx.request<string>('/');
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(html.rawText.toLowerCase()).toContain('ledgerguard');

    const graph = await ctx.request<{
      communities: unknown[];
      godNodes: unknown[];
      nodes: unknown[];
      edges: unknown[];
    }>('/api/architecture/graph');
    expect(graph.status).toBe(200);
    expect(Array.isArray(graph.body.communities)).toBe(true);
    expect(Array.isArray(graph.body.godNodes)).toBe(true);
    expect(Array.isArray(graph.body.nodes)).toBe(true);
    expect(Array.isArray(graph.body.edges)).toBe(true);
    expect(graph.body.nodes.length).toBeGreaterThan(0);
    expect(graph.body.edges.length).toBeGreaterThan(0);
  });
});

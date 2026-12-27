import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Decimal } from '../../src/utils/decimal.js';
import { createTestContext, type TestContext } from '../helpers/testContext.js';

interface AccountResponse {
  account: { id: string; balance: string; currency: string };
}

interface AccountsListResponse {
  accounts: Array<{ id: string; balance: string; currency: string }>;
}

interface InvariantsResponse {
  zeroSumBalanced: boolean;
  ledgerMatchesAccountBalances: boolean;
  negativeUserAccounts: number;
  unbalancedTransactions: number;
  currencyMismatches: number;
  totalUserBalanceByCurrency: Record<string, string>;
  systemTreasuryBalanceByCurrency: Record<string, string>;
}

describe('50-way concurrent bidirectional transfer stress test', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(async () => {
    await ctx?.close();
  });

  it('executes 50 simultaneous A<->B transfers with zero deadlocks, zero 500s, and exact conservation', async () => {
    const createA = await ctx.request<AccountResponse>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Alice', currency: 'INR', initialBalance: '1000.0000' }),
    });
    const createB = await ctx.request<AccountResponse>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Bob', currency: 'INR', initialBalance: '1000.0000' }),
    });

    expect(createA.status).toBe(201);
    expect(createB.status).toBe(201);

    const accountA = createA.body.account.id;
    const accountB = createB.body.account.id;

    const requests = Array.from({ length: 50 }, (_, index) => {
      const aToB = index % 2 === 0;
      return ctx.request('/api/transfers', {
        method: 'POST',
        headers: {
          'Idempotency-Key': `stress-${index}-${aToB ? 'ab' : 'ba'}`,
        },
        body: JSON.stringify({
          fromAccountId: aToB ? accountA : accountB,
          toAccountId: aToB ? accountB : accountA,
          amount: aToB ? '12.3450' : '7.6550',
          currency: 'INR',
          description: `Concurrent transfer #${index}`,
        }),
      });
    });

    const responses = await Promise.all(requests);

    for (const res of responses) {
      expect(res.status).toBe(201);
      expect(res.rawText).not.toContain('40P01');
    }

    const accountsRes = await ctx.request<AccountsListResponse>('/api/accounts');
    expect(accountsRes.status).toBe(200);

    const aFinal = accountsRes.body.accounts.find((a) => a.id === accountA);
    const bFinal = accountsRes.body.accounts.find((a) => a.id === accountB);
    expect(aFinal).toBeDefined();
    expect(bFinal).toBeDefined();

    const balA = new Decimal(aFinal!.balance);
    const balB = new Decimal(bFinal!.balance);
    expect(balA.gte(0)).toBe(true);
    expect(balB.gte(0)).toBe(true);
    expect(balA.toFixed(4)).toBe('882.7500');
    expect(balB.toFixed(4)).toBe('1117.2500');
    expect(balA.plus(balB).toFixed(4)).toBe('2000.0000');

    const invariantsRes = await ctx.request<InvariantsResponse>('/api/metrics/invariants');
    expect(invariantsRes.status).toBe(200);
    expect(invariantsRes.body.zeroSumBalanced).toBe(true);
    expect(invariantsRes.body.ledgerMatchesAccountBalances).toBe(true);
    expect(invariantsRes.body.negativeUserAccounts).toBe(0);
    expect(invariantsRes.body.unbalancedTransactions).toBe(0);
    expect(invariantsRes.body.currencyMismatches).toBe(0);
    expect(invariantsRes.body.totalUserBalanceByCurrency.INR).toBe('2000.0000');
    expect(invariantsRes.body.systemTreasuryBalanceByCurrency.INR).toBe('-2000.0000');
  });
});

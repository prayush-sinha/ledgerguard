import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createTestContext, type TestContext } from '../helpers/testContext.js';

interface ErrorBody {
  error: {
    code: string;
    message: string;
  };
}

describe('Gate 2 challenger regression tests', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(async () => {
    await ctx?.close();
  });

  it('loadConfig preserves PORT=0 for ephemeral OS port binding instead of falling back to 3000', () => {
    const cfg = loadConfig({ PORT: '0' });
    expect(cfg.port).toBe(0);
  });

  it('rejects BIGINT-overflowing cursor and outbox id params with 400 VALIDATION_ERROR instead of 500 INTERNAL_ERROR', async () => {
    const acctRes = await ctx.request<{ account: { id: string } }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Cursor Boundary', currency: 'INR', initialBalance: '10.00' }),
    });
    expect(acctRes.status).toBe(201);
    const accountId = acctRes.body.account.id;

    const overflowInt = '99999999999999999999999';

    const stmtRes = await ctx.request<ErrorBody>(
      `/api/accounts/${accountId}/statement?cursor=${overflowInt}`,
    );
    expect(stmtRes.status).toBe(400);
    expect(stmtRes.body.error.code).toBe('VALIDATION_ERROR');

    const retryRes = await ctx.request<ErrorBody>(`/api/outbox/${overflowInt}/retry`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(400);
    expect(retryRes.body.error.code).toBe('VALIDATION_ERROR');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signWebhookPayload } from '../../src/utils/hash.js';
import { createTestContext, type TestContext } from '../helpers/testContext.js';

interface OutboxListBody {
  events: Array<{
    id: string;
    aggregateId?: string;
    eventType?: string;
    status: string;
    attempts: number;
    lastError?: string | null;
  }>;
  counts: { pending: number; delivered: number; deadLetter: number };
}

interface ProcessResultBody {
  processed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

interface ReceiverEventsBody {
  mode: { failNextCount: number; alwaysFail: boolean; statusCode: number };
  deliveries: Array<{ eventId: string; validSignature: boolean }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('transactional outbox, HMAC verification & DLQ lifecycle', () => {
  let ctx: TestContext;
  let aliceId: string;
  let bobId: string;

  beforeEach(async () => {
    ctx = await createTestContext({
      outboxBaseBackoffMs: 2,
      jitterEnabled: false,
      webhookSecret: 'outbox-test-secret',
    });

    const aRes = await ctx.request<{ account: { id: string } }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Alice', currency: 'INR', initialBalance: '1000.0000' }),
    });
    const bRes = await ctx.request<{ account: { id: string } }>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ ownerName: 'Bob', currency: 'INR', initialBalance: '0' }),
    });
    aliceId = aRes.body.account.id;
    bobId = bRes.body.account.id;
  });

  afterEach(async () => {
    await ctx?.close();
  });

  it('commits outbox events atomically with transfers (not FUNDING or failed 422) and delivers signed webhooks', async () => {
    // FUNDING creates 0 outbox events
    await ctx.request(`/api/accounts/${aliceId}/fund`, {
      method: 'POST',
      body: JSON.stringify({ amount: '100.0000' }),
    });

    // Failed 422 INSUFFICIENT_FUNDS transfer creates 0 outbox events
    const failedTransfer = await ctx.request('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'outbox-fail-tx' },
      body: JSON.stringify({
        fromAccountId: bobId,
        toAccountId: aliceId,
        amount: '50.0000',
        currency: 'INR',
      }),
    });
    expect(failedTransfer.status).toBe(422);

    let outbox = await ctx.request<OutboxListBody>('/api/outbox');
    expect(outbox.body.events).toHaveLength(0);

    // Successful transfer creates 1 PENDING outbox event
    const okTransfer = await ctx.request<{ outboxEventId: string }>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'outbox-ok-tx' },
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '75.0000',
        currency: 'INR',
      }),
    });
    expect(okTransfer.status).toBe(201);

    outbox = await ctx.request<OutboxListBody>('/api/outbox');
    expect(outbox.body.events).toHaveLength(1);
    expect(outbox.body.events[0].status).toBe('PENDING');
    expect(outbox.body.counts.pending).toBe(1);

    const processed = await ctx.request<ProcessResultBody>('/api/outbox/process', {
      method: 'POST',
    });
    expect(processed.status).toBe(200);
    expect(processed.body.delivered).toBe(1);

    const outboxAfter = await ctx.request<OutboxListBody>('/api/outbox');
    expect(outboxAfter.body.events[0].status).toBe('DELIVERED');
    expect(outboxAfter.body.counts.delivered).toBe(1);

    const receiverEvents = await ctx.request<ReceiverEventsBody>('/api/demo-receiver/events');
    expect(receiverEvents.status).toBe(200);
    expect(receiverEvents.body.deliveries.length).toBeGreaterThanOrEqual(1);
  });

  it('returns 401 INVALID_WEBHOOK_SIGNATURE for missing, bad, or wrong-length signatures on /api/demo-receiver', async () => {
    const rawBody = JSON.stringify({ eventId: 'evt-1', eventType: 'payment.posted' });

    const missing = await ctx.request<{ error: { code: string } }>('/api/demo-receiver', {
      method: 'POST',
      headers: { 'X-Outbox-Event-Id': '1' },
      body: rawBody,
    });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const badSecretSig = signWebhookPayload('wrong-secret', rawBody);
    const badSigRes = await ctx.request<{ error: { code: string } }>('/api/demo-receiver', {
      method: 'POST',
      headers: {
        'X-Outbox-Event-Id': '2',
        'X-LedgerGuard-Signature': badSecretSig,
      },
      body: rawBody,
    });
    expect(badSigRes.status).toBe(401);
    expect(badSigRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const wrongLenRes = await ctx.request<{ error: { code: string } }>('/api/demo-receiver', {
      method: 'POST',
      headers: {
        'X-Outbox-Event-Id': '3',
        'X-LedgerGuard-Signature': 'sha256=deadbeef',
      },
      body: rawBody,
    });
    expect(wrongLenRes.status).toBe(401);
    expect(wrongLenRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const validSig = signWebhookPayload('outbox-test-secret', rawBody);
    const validRes = await ctx.request<{ received: boolean }>('/api/demo-receiver', {
      method: 'POST',
      headers: {
        'X-Outbox-Event-Id': '4',
        'X-LedgerGuard-Signature': validSig,
      },
      body: rawBody,
    });
    expect(validRes.status).toBe(200);
    expect(validRes.body.received).toBe(true);
  });

  it('moves event to DEAD_LETTER after 5 failed attempts and recovers on manual retry', async () => {
    const modeFail = await ctx.request('/api/demo-receiver/mode', {
      method: 'POST',
      body: JSON.stringify({ alwaysFail: true, statusCode: 500 }),
    });
    expect(modeFail.status).toBe(200);

    const tx = await ctx.request<{ outboxEventId: string }>('/api/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'dlq-test-tx' },
      body: JSON.stringify({
        fromAccountId: aliceId,
        toAccountId: bobId,
        amount: '40.0000',
        currency: 'INR',
      }),
    });
    expect(tx.status).toBe(201);
    const outboxId = tx.body.outboxEventId;

    // 5 failed delivery attempts with backoff [2, 8, 32, 128] ms
    const waitMs = [15, 25, 50, 150];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await ctx.request<ProcessResultBody>('/api/outbox/process', {
        method: 'POST',
      });
      expect(res.status).toBe(200);
      if (attempt < 5) {
        expect(res.body.retried).toBe(1);
        await sleep(waitMs[attempt - 1]);
      } else {
        expect(res.body.deadLettered).toBe(1);
      }
    }

    const dlqList = await ctx.request<OutboxListBody>('/api/outbox?status=DEAD_LETTER');
    expect(dlqList.status).toBe(200);
    expect(dlqList.body.events).toHaveLength(1);
    expect(dlqList.body.events[0].id).toBe(String(outboxId));
    expect(dlqList.body.events[0].attempts).toBe(5);
    expect(dlqList.body.events[0].status).toBe('DEAD_LETTER');

    // Recover demo receiver and manually retry the dead-lettered event
    await ctx.request('/api/demo-receiver/mode', {
      method: 'POST',
      body: JSON.stringify({ alwaysFail: false, failNextCount: 0, statusCode: 500 }),
    });

    const retryRes = await ctx.request<{ event: { status: string; attempts: number } }>(
      `/api/outbox/${outboxId}/retry`,
      { method: 'POST' },
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.event.status).toBe('PENDING');
    expect(retryRes.body.event.attempts).toBe(0);

    const processDelivered = await ctx.request<ProcessResultBody>('/api/outbox/process', {
      method: 'POST',
    });
    expect(processDelivered.status).toBe(200);
    expect(processDelivered.body.delivered).toBe(1);

    // Retrying an already DELIVERED event is rejected
    const retryDelivered = await ctx.request<{ error: { code: string } }>(
      `/api/outbox/${outboxId}/retry`,
      { method: 'POST' },
    );
    expect(retryDelivered.status).toBe(409);
    expect(retryDelivered.body.error.code).toBe('INVALID_STATE_TRANSITION');
  });
});

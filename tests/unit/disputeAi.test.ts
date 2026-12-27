import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDbClient, runMigrations } from '../../src/db/client.js';
import type { DbClient } from '../../src/db/types.js';
import { AppError } from '../../src/errors.js';
import {
  DisputeAiService,
  DisputeAnalysisSchema,
  scoreDeterministicDispute,
} from '../../src/services/disputeAiService.js';

type AnthropicClientOption = NonNullable<
  ConstructorParameters<typeof DisputeAiService>[0]['anthropicClient']
>;

describe('AI dispute triage & deterministic fallback', () => {
  describe('DisputeAnalysisSchema', () => {
    it('accepts valid structured dispute analysis output', () => {
      const parsed = DisputeAnalysisSchema.parse({
        risk_score: 72,
        risk_level: 'HIGH',
        recommended_action: 'AUTO_APPROVE_REFUND',
        evidence_factors: [
          'Account is less than 24 hours old',
          'Transfer amount is 6.4x historical average',
        ],
        customer_explanation:
          'This dispute has been flagged for expedited review based on unusual account velocity.',
      });

      expect(parsed.risk_score).toBe(72);
      expect(parsed.risk_level).toBe('HIGH');
      expect(parsed.recommended_action).toBe('AUTO_APPROVE_REFUND');
    });

    it.each([
      {
        name: 'risk_score < 0',
        data: {
          risk_score: -1,
          risk_level: 'LOW',
          recommended_action: 'DENY_DISPUTE',
          evidence_factors: ['Low velocity'],
          customer_explanation: 'Normal pattern',
        },
      },
      {
        name: 'risk_score > 100',
        data: {
          risk_score: 101,
          risk_level: 'HIGH',
          recommended_action: 'AUTO_APPROVE_REFUND',
          evidence_factors: ['High velocity'],
          customer_explanation: 'High risk',
        },
      },
      {
        name: 'non-integer risk_score',
        data: {
          risk_score: 45.5,
          risk_level: 'MEDIUM',
          recommended_action: 'HOLD_FOR_MANUAL_REVIEW',
          evidence_factors: ['Moderate velocity'],
          customer_explanation: 'Manual review',
        },
      },
      {
        name: 'empty evidence_factors',
        data: {
          risk_score: 15,
          risk_level: 'LOW',
          recommended_action: 'DENY_DISPUTE',
          evidence_factors: [],
          customer_explanation: 'Normal pattern',
        },
      },
      {
        name: 'more than 5 evidence_factors',
        data: {
          risk_score: 50,
          risk_level: 'MEDIUM',
          recommended_action: 'HOLD_FOR_MANUAL_REVIEW',
          evidence_factors: ['1', '2', '3', '4', '5', '6'],
          customer_explanation: 'Too many factors',
        },
      },
      {
        name: 'customer_explanation exceeds 400 chars',
        data: {
          risk_score: 50,
          risk_level: 'MEDIUM',
          recommended_action: 'HOLD_FOR_MANUAL_REVIEW',
          evidence_factors: ['Factor 1'],
          customer_explanation: 'x'.repeat(401),
        },
      },
      {
        name: 'invalid recommended_action',
        data: {
          risk_score: 50,
          risk_level: 'MEDIUM',
          recommended_action: 'IGNORE',
          evidence_factors: ['Factor 1'],
          customer_explanation: 'Invalid action',
        },
      },
    ])('rejects invalid schema payload ($name)', ({ data }) => {
      const result = DisputeAnalysisSchema.safeParse(data);
      expect(result.success).toBe(false);
    });
  });

  describe('scoreDeterministicDispute', () => {
    it('scores low, medium, and high velocity scenarios monotonically with valid schema', () => {
      const low = scoreDeterministicDispute({
        amount: '50.0000',
        accountAgeHours: 720,
        txCount24h: 1,
        volume24h: '50.0000',
        historicalAvgAmount: '60.0000',
        amountToAvgRatio: 0.8333,
        repeatedCounterpartyCount: 0,
        priorDisputeOrReversalCount: 0,
        disputeReason: 'Accidental duplicate click on invoice',
      });

      const medium = scoreDeterministicDispute({
        amount: '450.0000',
        accountAgeHours: 48,
        txCount24h: 4,
        volume24h: '900.0000',
        historicalAvgAmount: '150.0000',
        amountToAvgRatio: 3,
        repeatedCounterpartyCount: 2,
        priorDisputeOrReversalCount: 1,
        disputeReason: 'Merchant charged twice for same order',
      });

      const high = scoreDeterministicDispute({
        amount: '5000.0000',
        accountAgeHours: 2,
        txCount24h: 12,
        volume24h: '18000.0000',
        historicalAvgAmount: '250.0000',
        amountToAvgRatio: 20,
        repeatedCounterpartyCount: 5,
        priorDisputeOrReversalCount: 3,
        disputeReason: 'Unauthorized account takeover fraud transfer',
      });

      expect(DisputeAnalysisSchema.safeParse(low).success).toBe(true);
      expect(DisputeAnalysisSchema.safeParse(medium).success).toBe(true);
      expect(DisputeAnalysisSchema.safeParse(high).success).toBe(true);

      expect(low.risk_level).toBe('LOW');
      expect(high.risk_level).toBe('HIGH');
      expect(low.risk_score).toBeLessThan(medium.risk_score);
      expect(medium.risk_score).toBeLessThan(high.risk_score);
    });

    it('handles zero historical average (amountToAvgRatio = 1) safely', () => {
      const result = scoreDeterministicDispute({
        amount: '100.0000',
        accountAgeHours: 1,
        txCount24h: 1,
        volume24h: '100.0000',
        historicalAvgAmount: '0.0000',
        amountToAvgRatio: 1,
        repeatedCounterpartyCount: 0,
        priorDisputeOrReversalCount: 0,
        disputeReason: 'First transfer never recognized by recipient',
      });

      expect(DisputeAnalysisSchema.safeParse(result).success).toBe(true);
      expect(Number.isFinite(result.risk_score)).toBe(true);
    });
  });

  describe('DisputeAiService.analyzeDispute', () => {
    let db: DbClient;
    let payerId: string;
    let payeeId: string;
    let transferTxId: string;

    beforeEach(async () => {
      db = createDbClient({ pgliteDataDir: 'memory://' });
      await runMigrations(db);

      const pRes = await db.query<{ id: string }>(
        `INSERT INTO accounts (owner_name, account_type, currency, balance)
         VALUES ('Payer', 'USER', 'INR', 800.0000) RETURNING id`,
      );
      const rRes = await db.query<{ id: string }>(
        `INSERT INTO accounts (owner_name, account_type, currency, balance)
         VALUES ('Payee', 'USER', 'INR', 200.0000) RETURNING id`,
      );
      payerId = pRes.rows[0].id;
      payeeId = rRes.rows[0].id;

      transferTxId = crypto.randomUUID();
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount, description)
           VALUES ($1, $2, 'TRANSFER', 'POSTED', 'INR', 200.0000, 'test payment')`,
          [transferTxId, `tx:${transferTxId}`],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'DEBIT', 200.0000)`,
          [transferTxId, payerId],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'CREDIT', 200.0000)`,
          [transferTxId, payeeId],
        );
        await client.query('COMMIT');
      } finally {
        await client.release();
      }
    });

    afterEach(async () => {
      await db?.close();
    });

    it('uses deterministic_fallback when ANTHROPIC_API_KEY is empty and sets amountToAvgRatio=1 on first tx', async () => {
      const service = new DisputeAiService({ db, anthropicApiKey: '' });
      const result = await service.analyzeDispute(transferTxId, 'Unauthorized charge on my account');

      expect(result.transaction.status).toBe('DISPUTED');
      expect(result.analysis.source).toBe('deterministic_fallback');
      expect(DisputeAnalysisSchema.safeParse(result.analysis).success).toBe(true);
      expect(result.signals.historicalAvgAmount).toBe('0.0000');
      expect(result.signals.amountToAvgRatio).toBe(1);
    });

    it('returns source="claude" when mocked Claude responds with valid JSON', async () => {
      const mockClient = {
        messages: {
          create: async () => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  risk_score: 88,
                  risk_level: 'HIGH',
                  recommended_action: 'AUTO_APPROVE_REFUND',
                  evidence_factors: ['Sudden high-value transfer on new account'],
                  customer_explanation: 'Flagged for immediate refund review.',
                }),
              },
            ],
          }),
        },
      } as unknown as AnthropicClientOption;

      const service = new DisputeAiService({
        db,
        anthropicApiKey: 'sk-ant-test',
        anthropicClient: mockClient,
      });

      const result = await service.analyzeDispute(transferTxId, 'Fraudulent transaction');
      expect(result.analysis.source).toBe('claude');
      expect(result.analysis.risk_score).toBe(88);
      expect(result.analysis.risk_level).toBe('HIGH');
      expect(result.analysis.recommended_action).toBe('AUTO_APPROVE_REFUND');
      expect(result.transaction.status).toBe('DISPUTED');
    });

    it('falls back seamlessly to deterministic_fallback on malformed Claude JSON', async () => {
      const mockClient = {
        messages: {
          create: async () => ({
            content: [{ type: 'text', text: '{not valid json at all' }],
          }),
        },
      } as unknown as AnthropicClientOption;

      const service = new DisputeAiService({
        db,
        anthropicApiKey: 'sk-ant-test',
        anthropicClient: mockClient,
      });

      const result = await service.analyzeDispute(transferTxId, 'Duplicate debit suspected');
      expect(result.analysis.source).toBe('deterministic_fallback');
      expect(DisputeAnalysisSchema.safeParse(result.analysis).success).toBe(true);
      expect(result.transaction.status).toBe('DISPUTED');
    });

    it('falls back seamlessly to deterministic_fallback when Claude throws an error', async () => {
      const mockClient = {
        messages: {
          create: async () => {
            throw new Error('Anthropic API timeout');
          },
        },
      } as unknown as AnthropicClientOption;

      const service = new DisputeAiService({
        db,
        anthropicApiKey: 'sk-ant-test',
        anthropicClient: mockClient,
      });

      const result = await service.analyzeDispute(transferTxId, 'Service never delivered');
      expect(result.analysis.source).toBe('deterministic_fallback');
      expect(DisputeAnalysisSchema.safeParse(result.analysis).success).toBe(true);
    });

    it('rejects with 409 CANNOT_DISPUTE_REVERSED_TX if transaction is reversed mid-AI-call', async () => {
      const mockClient = {
        messages: {
          create: async () => {
            await db.query("UPDATE transactions SET status = 'REVERSED' WHERE id = $1", [
              transferTxId,
            ]);
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    risk_score: 40,
                    risk_level: 'MEDIUM',
                    recommended_action: 'HOLD_FOR_MANUAL_REVIEW',
                    evidence_factors: ['Concurrent reversal test'],
                    customer_explanation: 'Should not persist.',
                  }),
                },
              ],
            };
          },
        },
      } as unknown as AnthropicClientOption;

      const service = new DisputeAiService({
        db,
        anthropicApiKey: 'sk-ant-test',
        anthropicClient: mockClient,
      });

      try {
        await service.analyzeDispute(transferTxId, 'Concurrent reversal race');
        expect.fail('Expected 409 CANNOT_DISPUTE_REVERSED_TX');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        const appErr = err as AppError;
        expect(appErr.statusCode).toBe(409);
        expect(appErr.code).toBe('CANNOT_DISPUTE_REVERSED_TX');
      }

      const txRow = await db.query<{ status: string }>(
        'SELECT status FROM transactions WHERE id = $1',
        [transferTxId],
      );
      expect(txRow.rows[0].status).toBe('REVERSED');

      const analysesCount = await db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM dispute_analyses WHERE transaction_id = $1',
        [transferTxId],
      );
      expect(analysesCount.rows[0].count).toBe('0');
    });
  });
});

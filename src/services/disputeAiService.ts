import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { AppError } from '../errors.js';
import type {
  DbClient,
  DisputeAnalysisSource,
  LedgerEntryRow,
  TransactionRow,
} from '../db/types.js';
import { Decimal, formatAmount4 } from '../utils/decimal.js';
import { toTransactionDto, type TransactionDto } from './ledgerService.js';

export const DisputeAnalysisSchema = z.object({
  risk_score: z.number().int().min(0).max(100),
  risk_level: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  recommended_action: z.enum(['AUTO_APPROVE_REFUND', 'HOLD_FOR_MANUAL_REVIEW', 'DENY_DISPUTE']),
  evidence_factors: z.array(z.string().min(1)).min(1).max(5),
  customer_explanation: z.string().min(1).max(400),
});

export type DisputeAnalysis = z.infer<typeof DisputeAnalysisSchema>;

export interface DisputeSignals {
  amount: string;
  accountAgeHours: number;
  txCount24h: number;
  volume24h: string;
  historicalAvgAmount: string;
  amountToAvgRatio: number;
  repeatedCounterpartyCount: number;
  priorDisputeOrReversalCount: number;
  disputeReason: string;
}

export interface DisputeAnalysisResultDto {
  transaction: TransactionDto;
  analysis: DisputeAnalysis & {
    id: string;
    source: DisputeAnalysisSource;
    createdAt: string;
  };
  signals: DisputeSignals;
}

export interface AnthropicMessagesClient {
  messages: {
    create(
      body: {
        model: string;
        max_tokens: number;
        system?: string;
        messages: Array<{ role: 'user' | 'assistant'; content: string }>;
      },
      options?: { signal?: AbortSignal },
    ): Promise<{ content: Array<{ type: string; text?: string }> }>;
  };
}

export interface DisputeAiServiceOptions {
  db: DbClient;
  anthropicApiKey?: string;
  anthropicClient?: AnthropicMessagesClient | null;
  model?: string;
}

export function scoreDeterministicDispute(signals: DisputeSignals): DisputeAnalysis {
  let score = 15;
  const factors: string[] = [];

  if (signals.accountAgeHours < 24) {
    score += 20;
    factors.push(`New payer account age (${signals.accountAgeHours.toFixed(1)}h < 24h)`);
  }

  if (signals.txCount24h >= 5) {
    score += 15;
    factors.push(`Elevated 24h debit velocity (${signals.txCount24h} transfers)`);
  }

  if (signals.amountToAvgRatio >= 3) {
    score += 20;
    factors.push(`Amount is ${signals.amountToAvgRatio}x above payer historical average`);
  } else if (signals.amountToAvgRatio >= 1.5) {
    score += 10;
    factors.push(`Amount is ${signals.amountToAvgRatio}x payer historical average`);
  }

  if (signals.priorDisputeOrReversalCount >= 1) {
    score += 15;
    factors.push(
      `Account has ${signals.priorDisputeOrReversalCount} prior disputed or reversed transfer(s)`,
    );
  }

  const reason = signals.disputeReason.toLowerCase();
  if (/(unauthori[sz]ed|fraud|hacked|stolen|phishing|scam|compromis)/.test(reason)) {
    score += 25;
    factors.push('Dispute narrative alleges unauthorized or fraudulent account activity');
  } else if (/(duplicate|charged twice|double)/.test(reason) && signals.repeatedCounterpartyCount >= 2) {
    score += 10;
    factors.push(
      `Repeated counterparty transfers (${signals.repeatedCounterpartyCount}x) align with duplicate billing claim`,
    );
  } else if (/(changed mind|regret|cancel|mistake|accidental)/.test(reason)) {
    score -= 5;
    factors.push('Dispute narrative indicates user-initiated error or buyer remorse');
  }

  if (factors.length === 0) {
    factors.push(
      `Transfer amount (${signals.amount}) and 24h velocity (${signals.txCount24h}) fall within normal baseline`,
    );
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  const risk_level: DisputeAnalysis['risk_level'] =
    clampedScore >= 70 ? 'HIGH' : clampedScore >= 35 ? 'MEDIUM' : 'LOW';

  let recommended_action: DisputeAnalysis['recommended_action'];
  if (clampedScore >= 75 && signals.priorDisputeOrReversalCount < 3) {
    recommended_action = 'AUTO_APPROVE_REFUND';
  } else if (clampedScore >= 35) {
    recommended_action = 'HOLD_FOR_MANUAL_REVIEW';
  } else {
    recommended_action = 'DENY_DISPUTE';
  }

  const explanationMap: Record<DisputeAnalysis['recommended_action'], string> = {
    AUTO_APPROVE_REFUND:
      'High-confidence anomaly signals match your dispute claim; this transaction is eligible for immediate refund reversal.',
    HOLD_FOR_MANUAL_REVIEW:
      'Mixed account velocity and historical pattern signals require brief specialist review before final resolution.',
    DENY_DISPUTE:
      'Transaction activity matches established account behavior with no anomalous velocity indicators.',
  };

  return DisputeAnalysisSchema.parse({
    risk_score: clampedScore,
    risk_level,
    recommended_action,
    evidence_factors: factors.slice(0, 5),
    customer_explanation: explanationMap[recommended_action].slice(0, 400),
  });
}

function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fencedMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;
  return JSON.parse(candidate);
}

function toIsoString(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString();
  }
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

export class DisputeAiService {
  private readonly db: DbClient;
  private readonly client: AnthropicMessagesClient | null;
  private readonly model: string;

  constructor(options: DisputeAiServiceOptions) {
    this.db = options.db;
    this.model = options.model ?? 'claude-sonnet-4-20250514';

    if (options.anthropicClient !== undefined) {
      this.client = options.anthropicClient;
    } else if (options.anthropicApiKey && options.anthropicApiKey.trim().length > 0) {
      this.client = new Anthropic({
        apiKey: options.anthropicApiKey.trim(),
      }) as unknown as AnthropicMessagesClient;
    } else {
      this.client = null;
    }
  }

  private async extractSignalsAndCheckEligibility(
    transactionId: string,
    reason: string,
  ): Promise<DisputeSignals> {
    const txRes = await this.db.query<TransactionRow>(
      `SELECT id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at
       FROM transactions
       WHERE id = $1`,
      [transactionId],
    );

    const tx = txRes.rows[0];
    if (!tx) {
      throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found', {
        transactionId,
      });
    }

    if (tx.tx_type !== 'TRANSFER') {
      throw new AppError(
        409,
        'DISPUTE_NOT_ALLOWED',
        'Only TRANSFER transactions can be disputed',
        { transactionId, txType: tx.tx_type },
      );
    }

    if (tx.status === 'REVERSED') {
      throw new AppError(
        409,
        'CANNOT_DISPUTE_REVERSED_TX',
        'Cannot dispute a transaction that has already been reversed',
        { transactionId },
      );
    }

    const entriesRes = await this.db.query<LedgerEntryRow>(
      `SELECT id, transaction_id, account_id, direction, amount, created_at
       FROM ledger_entries
       WHERE transaction_id = $1`,
      [transactionId],
    );

    const debitEntry = entriesRes.rows.find((e) => e.direction === 'DEBIT');
    const creditEntry = entriesRes.rows.find((e) => e.direction === 'CREDIT');
    if (!debitEntry || !creditEntry) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Transfer is missing paired ledger entries', {
        transactionId,
      });
    }

    const payerAccountId = debitEntry.account_id;
    const payeeAccountId = creditEntry.account_id;

    const [acctRes, vel24hRes, histAvgRes, repeatRes, priorDisputeRes] = await Promise.all([
      this.db.query<{ created_at: Date | string }>(
        `SELECT created_at FROM accounts WHERE id = $1`,
        [payerAccountId],
      ),
      this.db.query<{ cnt: number; vol: string }>(
        `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(le.amount), 0)::text AS vol
         FROM ledger_entries le
         JOIN transactions t ON t.id = le.transaction_id
         WHERE le.account_id = $1
           AND le.direction = 'DEBIT'
           AND t.tx_type = 'TRANSFER'
           AND t.created_at >= NOW() - INTERVAL '24 hours'`,
        [payerAccountId],
      ),
      this.db.query<{ avg_amt: string }>(
        `SELECT COALESCE(AVG(le.amount), 0)::text AS avg_amt
         FROM ledger_entries le
         JOIN transactions t ON t.id = le.transaction_id
         WHERE le.account_id = $1
           AND le.direction = 'DEBIT'
           AND t.tx_type = 'TRANSFER'
           AND t.id <> $2`,
        [payerAccountId, transactionId],
      ),
      this.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM ledger_entries d
         JOIN ledger_entries c ON c.transaction_id = d.transaction_id
         JOIN transactions t ON t.id = d.transaction_id
         WHERE d.account_id = $1
           AND d.direction = 'DEBIT'
           AND c.account_id = $2
           AND c.direction = 'CREDIT'
           AND t.tx_type = 'TRANSFER'`,
        [payerAccountId, payeeAccountId],
      ),
      this.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM ledger_entries le
         JOIN transactions t ON t.id = le.transaction_id
         WHERE le.account_id = $1
           AND le.direction = 'DEBIT'
           AND t.tx_type = 'TRANSFER'
           AND t.id <> $2
           AND t.status IN ('DISPUTED', 'REVERSED')`,
        [payerAccountId, transactionId],
      ),
    ]);

    const acctCreatedAt = acctRes.rows[0]?.created_at;
    const ageMs = acctCreatedAt ? Date.now() - new Date(acctCreatedAt).getTime() : 0;
    const accountAgeHours = Number(Math.max(0, ageMs / 3_600_000).toFixed(2));

    const amountStr = formatAmount4(tx.amount);
    const historicalAvgAmount = formatAmount4(histAvgRes.rows[0]?.avg_amt ?? '0');
    const amountToAvgRatio =
      historicalAvgAmount === '0.0000'
        ? 1
        : Number(new Decimal(amountStr).div(new Decimal(historicalAvgAmount)).toFixed(4));

    return {
      amount: amountStr,
      accountAgeHours,
      txCount24h: Number(vel24hRes.rows[0]?.cnt ?? 0),
      volume24h: formatAmount4(vel24hRes.rows[0]?.vol ?? '0'),
      historicalAvgAmount,
      amountToAvgRatio,
      repeatedCounterpartyCount: Number(repeatRes.rows[0]?.cnt ?? 0),
      priorDisputeOrReversalCount: Number(priorDisputeRes.rows[0]?.cnt ?? 0),
      disputeReason: reason,
    };
  }

  private async evaluateSignals(signals: DisputeSignals): Promise<{
    analysis: DisputeAnalysis;
    source: DisputeAnalysisSource;
  }> {
    if (!this.client) {
      return {
        analysis: scoreDeterministicDispute(signals),
        source: 'deterministic_fallback',
      };
    }

    try {
      const response = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: 512,
          system:
            'You are a payments fraud & dispute triage analyst. Return ONLY a strict JSON object matching { risk_score: int 0..100, risk_level: "LOW"|"MEDIUM"|"HIGH", recommended_action: "AUTO_APPROVE_REFUND"|"HOLD_FOR_MANUAL_REVIEW"|"DENY_DISPUTE", evidence_factors: string[1..5], customer_explanation: string <= 400 chars }. No markdown or prose.',
          messages: [
            {
              role: 'user',
              content: JSON.stringify({ signals }),
            },
          ],
        },
        { signal: AbortSignal.timeout(8000) },
      );

      const textBlock = response.content.find((b) => b.type === 'text' && typeof b.text === 'string');
      if (!textBlock?.text) {
        throw new Error('Empty response from Claude');
      }

      const rawJson = extractJsonObject(textBlock.text);
      const parsed = DisputeAnalysisSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new Error('Claude output failed DisputeAnalysisSchema validation');
      }

      return {
        analysis: parsed.data,
        source: 'claude',
      };
    } catch {
      return {
        analysis: scoreDeterministicDispute(signals),
        source: 'deterministic_fallback',
      };
    }
  }

  public async analyzeDispute(
    transactionIdOrInput: string | { transactionId: string; reason: string },
    maybeReason?: string,
  ): Promise<DisputeAnalysisResultDto> {
    const transactionId =
      typeof transactionIdOrInput === 'string'
        ? transactionIdOrInput
        : transactionIdOrInput.transactionId;
    const rawReason =
      typeof transactionIdOrInput === 'string'
        ? (maybeReason ?? '')
        : transactionIdOrInput.reason;
    const reason = rawReason.trim();
    const signals = await this.extractSignalsAndCheckEligibility(transactionId, reason);
    const { analysis, source } = await this.evaluateSignals(signals);

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      const lockedRes = await client.query<TransactionRow>(
        `SELECT id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at
         FROM transactions
         WHERE id = $1
         FOR UPDATE`,
        [transactionId],
      );

      let currentTx = lockedRes.rows[0];
      if (!currentTx) {
        throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found', {
          transactionId,
        });
      }

      if (currentTx.tx_type !== 'TRANSFER') {
        throw new AppError(
          409,
          'DISPUTE_NOT_ALLOWED',
          'Only TRANSFER transactions can be disputed',
          { transactionId, txType: currentTx.tx_type },
        );
      }

      if (currentTx.status === 'REVERSED') {
        throw new AppError(
          409,
          'CANNOT_DISPUTE_REVERSED_TX',
          'Cannot dispute a transaction that has already been reversed',
          { transactionId },
        );
      }

      if (currentTx.status === 'POSTED') {
        const updatedRes = await client.query<TransactionRow>(
          `UPDATE transactions
           SET status = 'DISPUTED'
           WHERE id = $1 AND status = 'POSTED'
           RETURNING id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at`,
          [transactionId],
        );
        if (updatedRes.rows[0]) {
          currentTx = updatedRes.rows[0];
        }
      }

      const insertRes = await client.query<{ id: string; created_at: Date | string }>(
        `INSERT INTO dispute_analyses (
           transaction_id, reason, risk_score, risk_level, recommended_action,
           evidence_factors, customer_explanation, signals, source
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9)
         RETURNING id, created_at`,
        [
          transactionId,
          reason,
          analysis.risk_score,
          analysis.risk_level,
          analysis.recommended_action,
          JSON.stringify(analysis.evidence_factors),
          analysis.customer_explanation,
          JSON.stringify(signals),
          source,
        ],
      );

      await client.query('COMMIT');

      const inserted = insertRes.rows[0];
      return {
        transaction: toTransactionDto(currentTx),
        analysis: {
          id: inserted.id,
          ...analysis,
          source,
          createdAt: toIsoString(inserted.created_at),
        },
        signals,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }
}

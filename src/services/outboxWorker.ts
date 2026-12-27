import { AppError } from '../errors.js';
import type { DbClient, OutboxEventRow, OutboxStatus } from '../db/types.js';
import { signWebhookPayload } from '../utils/hash.js';

const MAX_ATTEMPTS = 5;
const BACKOFF_MULTIPLIERS = [1, 4, 16, 64] as const;

export interface OutboxEventDto {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  nextRetryAt: string;
  deliveredAt: string | null;
  createdAt: string;
}

export interface OutboxCountsDto {
  pending: number;
  delivered: number;
  deadLetter: number;
}

export interface ProcessOutboxResult {
  processed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface OutboxWorkerOptions {
  db: DbClient;
  webhookSecret: string;
  webhookTargetUrl: string;
  baseBackoffMs?: number;
  webhookTimeoutMs?: number;
  jitterEnabled?: boolean;
  fetchFn?: FetchLike;
}

function toIsoString(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString();
  }
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

export function toOutboxEventDto(row: OutboxEventRow): OutboxEventDto {
  return {
    id: String(row.id),
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: row.payload,
    status: row.status,
    attempts: Number(row.attempts),
    lastError: row.last_error,
    nextRetryAt: toIsoString(row.next_retry_at),
    deliveredAt: row.delivered_at ? toIsoString(row.delivered_at) : null,
    createdAt: toIsoString(row.created_at),
  };
}

export class OutboxWorker {
  private readonly db: DbClient;
  private readonly webhookSecret: string;
  private webhookTargetUrl: string;
  private readonly baseBackoffMs: number;
  private readonly webhookTimeoutMs: number;
  private readonly jitterEnabled: boolean;
  private readonly fetchFn: FetchLike;

  constructor(options: OutboxWorkerOptions) {
    this.db = options.db;
    this.webhookSecret = options.webhookSecret;
    this.webhookTargetUrl = options.webhookTargetUrl;
    this.baseBackoffMs = options.baseBackoffMs ?? 2000;
    this.webhookTimeoutMs = options.webhookTimeoutMs ?? 5000;
    this.jitterEnabled = options.jitterEnabled ?? true;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  public setTargetUrl(url: string): void {
    this.webhookTargetUrl = url.trim();
  }

  public getTargetUrl(): string {
    return this.webhookTargetUrl;
  }

  private async claimBatch(limit = 10): Promise<OutboxEventRow[]> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<OutboxEventRow>(
        `UPDATE outbox_events
         SET next_retry_at = NOW() + INTERVAL '60 seconds'
         WHERE id IN (
           SELECT id
           FROM outbox_events
           WHERE status = 'PENDING'
             AND next_retry_at <= NOW()
           ORDER BY id ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id, aggregate_id, event_type, payload, status, attempts, last_error, next_retry_at, delivered_at, created_at`,
        [limit],
      );
      await client.query('COMMIT');
      return [...res.rows].sort((a, b) => Number(a.id) - Number(b.id));
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }

  private computeDelayMs(attemptNumber: number): number {
    const idx = Math.min(Math.max(0, attemptNumber - 1), BACKOFF_MULTIPLIERS.length - 1);
    const base = BACKOFF_MULTIPLIERS[idx] * this.baseBackoffMs;
    if (!this.jitterEnabled) {
      return base;
    }
    return base + Math.floor(Math.random() * base * 0.15);
  }

  public async processOnce(limit = 10): Promise<ProcessOutboxResult> {
    const claimed = await this.claimBatch(limit);
    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const event of claimed) {
      const eventId = String(event.id);
      const rawBody =
        typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload);
      const signature = signWebhookPayload(this.webhookSecret, rawBody);

      let success = false;
      let errorMessage = '';

      if (!this.webhookTargetUrl) {
        errorMessage = 'Webhook target URL is not configured';
      } else {
        try {
          const response = await this.fetchFn(this.webhookTargetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-LedgerGuard-Signature': signature,
              'X-Outbox-Event-Id': eventId,
            },
            body: rawBody,
            signal: AbortSignal.timeout(this.webhookTimeoutMs),
          });

          if (response.ok) {
            success = true;
          } else {
            const snippet = (await response.text().catch(() => '')).slice(0, 200);
            errorMessage = `HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`;
          }
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }
      }

      if (success) {
        const ackRes = await this.db.query<{ id: string | number }>(
          `UPDATE outbox_events
           SET status = 'DELIVERED',
               attempts = attempts + 1,
               last_error = NULL,
               delivered_at = NOW()
           WHERE id = $1 AND status = 'PENDING'
           RETURNING id`,
          [eventId],
        );
        if (ackRes.rows.length > 0) {
          delivered++;
        }
      } else {
        const nextAttempts = Number(event.attempts) + 1;
        const truncatedError = errorMessage.slice(0, 500) || 'Delivery failed';

        if (nextAttempts >= MAX_ATTEMPTS) {
          const dlqRes = await this.db.query<{ id: string | number }>(
            `UPDATE outbox_events
             SET status = 'DEAD_LETTER',
                 attempts = $2,
                 last_error = $3
             WHERE id = $1 AND status = 'PENDING'
             RETURNING id`,
            [eventId, nextAttempts, truncatedError],
          );
          if (dlqRes.rows.length > 0) {
            deadLettered++;
          }
        } else {
          const delaySeconds = this.computeDelayMs(nextAttempts) / 1000;
          const retryRes = await this.db.query<{ id: string | number }>(
            `UPDATE outbox_events
             SET attempts = $2,
                 last_error = $3,
                 next_retry_at = NOW() + make_interval(secs => $4::double precision)
             WHERE id = $1 AND status = 'PENDING'
             RETURNING id`,
            [eventId, nextAttempts, truncatedError, delaySeconds],
          );
          if (retryRes.rows.length > 0) {
            retried++;
          }
        }
      }
    }

    return {
      processed: claimed.length,
      delivered,
      retried,
      deadLettered,
    };
  }

  public async listOutbox(options?: {
    status?: OutboxStatus;
    limit?: number;
  }): Promise<{ events: OutboxEventDto[]; counts: OutboxCountsDto }> {
    const limit = options?.limit ?? 50;

    const [eventsRes, countsRes] = await Promise.all([
      options?.status
        ? this.db.query<OutboxEventRow>(
            `SELECT id, aggregate_id, event_type, payload, status, attempts, last_error, next_retry_at, delivered_at, created_at
             FROM outbox_events
             WHERE status = $1
             ORDER BY id DESC
             LIMIT $2`,
            [options.status, limit],
          )
        : this.db.query<OutboxEventRow>(
            `SELECT id, aggregate_id, event_type, payload, status, attempts, last_error, next_retry_at, delivered_at, created_at
             FROM outbox_events
             ORDER BY id DESC
             LIMIT $1`,
            [limit],
          ),
      this.db.query<{ status: OutboxStatus; cnt: number }>(
        `SELECT status, COUNT(*)::int AS cnt
         FROM outbox_events
         GROUP BY status`,
      ),
    ]);

    const counts: OutboxCountsDto = {
      pending: 0,
      delivered: 0,
      deadLetter: 0,
    };
    for (const row of countsRes.rows) {
      if (row.status === 'PENDING') counts.pending = Number(row.cnt);
      else if (row.status === 'DELIVERED') counts.delivered = Number(row.cnt);
      else if (row.status === 'DEAD_LETTER') counts.deadLetter = Number(row.cnt);
    }

    return {
      events: eventsRes.rows.map(toOutboxEventDto),
      counts,
    };
  }

  public async retryDeadLetter(id: string | number): Promise<OutboxEventDto> {
    const eventId = String(id);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      const existingRes = await client.query<OutboxEventRow>(
        `SELECT id, aggregate_id, event_type, payload, status, attempts, last_error, next_retry_at, delivered_at, created_at
         FROM outbox_events
         WHERE id = $1
         FOR UPDATE`,
        [eventId],
      );

      const existing = existingRes.rows[0];
      if (!existing) {
        throw new AppError(404, 'OUTBOX_EVENT_NOT_FOUND', 'Outbox event not found', {
          id: eventId,
        });
      }

      if (existing.status !== 'DEAD_LETTER') {
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          `Outbox event #${eventId} is in status ${existing.status}; only DEAD_LETTER events can be retried`,
          { id: eventId, status: existing.status },
        );
      }

      const updatedRes = await client.query<OutboxEventRow>(
        `UPDATE outbox_events
         SET status = 'PENDING',
             attempts = 0,
             last_error = NULL,
             next_retry_at = NOW()
         WHERE id = $1 AND status = 'DEAD_LETTER'
         RETURNING id, aggregate_id, event_type, payload, status, attempts, last_error, next_retry_at, delivered_at, created_at`,
        [eventId],
      );

      await client.query('COMMIT');
      return toOutboxEventDto(updatedRes.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }
}

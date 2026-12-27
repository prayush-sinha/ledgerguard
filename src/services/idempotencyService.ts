import { AppError } from '../errors.js';
import type { DbClient, IdempotencyStatus, PoolClientLike } from '../db/types.js';

export interface ClaimIdempotencyInput {
  key: string;
  requestHash: string;
  leaseSeconds?: number;
}

export type ClaimIdempotencyResult =
  | { action: 'CLAIMED' }
  | { action: 'REPLAY'; responseCode: number; responseBody: unknown };

export interface CompleteIdempotencyInput {
  key: string;
  responseCode: number;
  responseBody: unknown;
}

interface IdempotencyLookupRow {
  key: string;
  request_hash: string;
  status: IdempotencyStatus;
  response_code: number | null;
  response_body: unknown;
  is_locked: boolean;
}

export async function claimIdempotencyKey(
  db: DbClient,
  input: ClaimIdempotencyInput,
): Promise<ClaimIdempotencyResult> {
  const leaseSeconds = input.leaseSeconds ?? 30;

  const insertRes = await db.query<{ key: string }>(
    `INSERT INTO idempotency_keys (key, request_hash, status, locked_until)
     VALUES ($1, $2, 'IN_PROGRESS', NOW() + make_interval(secs => $3::double precision))
     ON CONFLICT (key) DO NOTHING
     RETURNING key`,
    [input.key, input.requestHash, leaseSeconds],
  );

  if (insertRes.rows.length > 0) {
    return { action: 'CLAIMED' };
  }

  const existingRes = await db.query<IdempotencyLookupRow>(
    `SELECT key, request_hash, status, response_code, response_body, (locked_until > NOW()) AS is_locked
     FROM idempotency_keys
     WHERE key = $1`,
    [input.key],
  );

  const existing = existingRes.rows[0];
  if (!existing) {
    throw new AppError(
      409,
      'REQUEST_IN_FLIGHT_RETRY_LATER',
      'Idempotency key state is changing; please retry shortly',
      { key: input.key },
    );
  }

  if (existing.request_hash !== input.requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_KEY_REUSE_MISMATCH',
      'Idempotency-Key was already used with a different request payload',
      { key: input.key },
    );
  }

  if (existing.status === 'COMPLETED') {
    return {
      action: 'REPLAY',
      responseCode: existing.response_code ?? 200,
      responseBody: existing.response_body,
    };
  }

  if (existing.status === 'IN_PROGRESS' && existing.is_locked) {
    throw new AppError(
      409,
      'REQUEST_IN_FLIGHT_RETRY_LATER',
      'A request with this Idempotency-Key is currently in progress',
      { key: input.key },
    );
  }

  const reclaimRes = await db.query<{ key: string }>(
    `UPDATE idempotency_keys
     SET status = 'IN_PROGRESS',
         locked_until = NOW() + make_interval(secs => $3::double precision),
         updated_at = NOW()
     WHERE key = $1
       AND request_hash = $2
       AND (status = 'FAILED' OR (status = 'IN_PROGRESS' AND locked_until <= NOW()))
     RETURNING key`,
    [input.key, input.requestHash, leaseSeconds],
  );

  if (reclaimRes.rows.length === 0) {
    throw new AppError(
      409,
      'REQUEST_IN_FLIGHT_RETRY_LATER',
      'A request with this Idempotency-Key is currently in progress',
      { key: input.key },
    );
  }

  return { action: 'CLAIMED' };
}

export async function completeIdempotencyInTx(
  client: PoolClientLike,
  input: CompleteIdempotencyInput,
): Promise<void> {
  await client.query(
    `UPDATE idempotency_keys
     SET status = 'COMPLETED',
         response_code = $2,
         response_body = $3::jsonb,
         updated_at = NOW()
     WHERE key = $1`,
    [input.key, input.responseCode, JSON.stringify(input.responseBody)],
  );
}

export async function persistIdempotentError(
  db: DbClient,
  input: CompleteIdempotencyInput,
): Promise<void> {
  await db.query(
    `UPDATE idempotency_keys
     SET status = 'COMPLETED',
         response_code = $2,
         response_body = $3::jsonb,
         updated_at = NOW()
     WHERE key = $1`,
    [input.key, input.responseCode, JSON.stringify(input.responseBody)],
  );
}

export async function failIdempotencyKey(db: DbClient, key: string): Promise<void> {
  try {
    await db.query(
      `UPDATE idempotency_keys
       SET status = 'FAILED',
           updated_at = NOW()
       WHERE key = $1 AND status = 'IN_PROGRESS'`,
      [key],
    );
  } catch {
    // Best-effort cleanup so original error is never masked.
  }
}

export class IdempotencyService {
  constructor(private readonly db: DbClient) {}

  public claim(input: ClaimIdempotencyInput): Promise<ClaimIdempotencyResult> {
    return claimIdempotencyKey(this.db, input);
  }

  public completeInTx(client: PoolClientLike, input: CompleteIdempotencyInput): Promise<void> {
    return completeIdempotencyInTx(client, input);
  }

  public persistError(input: CompleteIdempotencyInput): Promise<void> {
    return persistIdempotentError(this.db, input);
  }

  public fail(key: string): Promise<void> {
    return failIdempotencyKey(this.db, key);
  }
}

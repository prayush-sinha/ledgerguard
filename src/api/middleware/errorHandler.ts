import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AppError, isAppError } from '../../errors.js';

export interface RawBodyRequest extends Request {
  rawBody?: string;
}

const UUID_SCHEMA = z.string().uuid();
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const MAX_PG_BIGINT = 9223372036854775807n;

export function parseWithZod<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
        code: issue.code,
      })),
    });
  }
  return result.data;
}

export function parseUuidParam(raw: unknown, fieldName = 'id'): string {
  const val = String(raw ?? '').trim();
  const parsed = UUID_SCHEMA.safeParse(val);
  if (!parsed.success) {
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} must be a valid UUID`, {
      field: fieldName,
      value: val,
    });
  }
  return parsed.data;
}

export function parsePositiveIntParam(raw: unknown, fieldName = 'id'): string {
  const val = String(raw ?? '').trim();
  if (!POSITIVE_INT_RE.test(val) || BigInt(val) > MAX_PG_BIGINT) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must be a positive 64-bit integer`,
      {
        field: fieldName,
        value: val,
      },
    );
  }
  return val;
}

export function parseLimitQuery(raw: unknown, defaultLimit = 50): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultLimit;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'limit must be an integer between 1 and 100', {
      field: 'limit',
      value: str,
    });
  }
  const num = Number.parseInt(str, 10);
  if (num < 1 || num > 100) {
    throw new AppError(400, 'VALIDATION_ERROR', 'limit must be an integer between 1 and 100', {
      field: 'limit',
      value: num,
    });
  }
  return num;
}

export function extractIdempotencyKey(req: Request): string {
  const raw = req.get('Idempotency-Key');
  if (raw === undefined) {
    throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header cannot be empty');
  }
  if (trimmed.length > 255) {
    throw new AppError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key header must be at most 255 characters',
    );
  }
  return trimmed;
}

export function apiNotFoundHandler(req: Request, res: Response): void {
  res.status(404).json(
    new AppError(404, 'ROUTE_NOT_FOUND', `API route not found: ${req.method} ${req.originalUrl}`).toJSON(),
  );
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json(
      new AppError(400, 'INVALID_JSON', 'Malformed JSON request body').toJSON(),
    );
    return;
  }

  if (isAppError(err)) {
    res.status(err.statusCode).json(err.toJSON());
    return;
  }

  if (err instanceof z.ZodError) {
    res.status(400).json(
      new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', {
        issues: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code,
        })),
      }).toJSON(),
    );
    return;
  }

  res.status(500).json(
    new AppError(500, 'INTERNAL_ERROR', 'An unexpected internal error occurred').toJSON(),
  );
}

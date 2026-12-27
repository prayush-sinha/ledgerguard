import { Router } from 'express';
import { z } from 'zod';
import type { LedgerService } from '../../services/ledgerService.js';
import {
  extractIdempotencyKey,
  parseLimitQuery,
  parseUuidParam,
  parseWithZod,
} from '../middleware/errorHandler.js';

const TransferBodySchema = z.object({
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
  amount: z.union([z.string(), z.number()]),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, 'currency must be a 3-letter uppercase ISO-4217 code'),
  description: z.string().trim().max(500).optional(),
});

const ReverseBodySchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .optional();

const TxStatusSchema = z.enum(['POSTED', 'DISPUTED', 'REVERSED']);

export function createTransfersRouter(ledgerService: LedgerService): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const idempotencyKey = extractIdempotencyKey(req);
    const body = parseWithZod(TransferBodySchema, req.body);

    const result = await ledgerService.executeTransfer({
      idempotencyKey,
      fromAccountId: body.fromAccountId,
      toAccountId: body.toAccountId,
      amount: body.amount,
      currency: body.currency,
      description: body.description,
    });

    if (result.replayed) {
      res.setHeader('X-Idempotent-Replay', 'true');
    }
    res.status(result.statusCode).json(result.body);
  });

  router.get('/', async (req, res) => {
    const limit = parseLimitQuery(req.query.limit, 50);
    const rawStatus = req.query.status;
    const status =
      rawStatus !== undefined && String(rawStatus).trim() !== ''
        ? parseWithZod(TxStatusSchema, String(rawStatus).trim())
        : undefined;

    const transactions = await ledgerService.listTransactions({ limit, status });
    res.status(200).json({ transactions });
  });

  router.post('/:id/reverse', async (req, res) => {
    const transactionId = parseUuidParam(req.params.id, 'id');
    const idempotencyKey = extractIdempotencyKey(req);
    const body = parseWithZod(ReverseBodySchema, req.body ?? {});

    const result = await ledgerService.reverseTransfer({
      transactionId,
      idempotencyKey,
      reason: body?.reason,
    });

    if (result.replayed) {
      res.setHeader('X-Idempotent-Replay', 'true');
    }
    res.status(result.statusCode).json(result.body);
  });

  return router;
}

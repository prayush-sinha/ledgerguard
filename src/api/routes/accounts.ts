import { Router } from 'express';
import { z } from 'zod';
import type { LedgerService } from '../../services/ledgerService.js';
import {
  parseLimitQuery,
  parsePositiveIntParam,
  parseUuidParam,
  parseWithZod,
} from '../middleware/errorHandler.js';

const CreateAccountSchema = z.object({
  ownerName: z.string().trim().min(1).max(120),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, 'currency must be a 3-letter uppercase ISO-4217 code')
    .optional(),
  initialBalance: z.union([z.string(), z.number()]).optional(),
});

const FundAccountSchema = z.object({
  amount: z.union([z.string(), z.number()]),
  description: z.string().trim().max(500).optional(),
});

export function createAccountsRouter(ledgerService: LedgerService): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const body = parseWithZod(CreateAccountSchema, req.body);
    const result = await ledgerService.createAccount({
      ownerName: body.ownerName,
      currency: body.currency,
      initialBalance: body.initialBalance,
    });
    res.status(201).json(result);
  });

  router.get('/', async (req, res) => {
    const includeSystem = String(req.query.includeSystem ?? '').toLowerCase() === 'true';
    const accounts = await ledgerService.listAccounts({ includeSystem });
    res.status(200).json({ accounts });
  });

  router.post('/:id/fund', async (req, res) => {
    const accountId = parseUuidParam(req.params.id, 'id');
    const body = parseWithZod(FundAccountSchema, req.body);
    const result = await ledgerService.fundAccount({
      accountId,
      amount: body.amount,
      description: body.description,
    });
    res.status(201).json(result);
  });

  router.get('/:id/statement', async (req, res) => {
    const accountId = parseUuidParam(req.params.id, 'id');
    const limit = parseLimitQuery(req.query.limit, 50);
    const rawCursor = req.query.cursor;
    const cursor =
      rawCursor !== undefined && String(rawCursor).trim() !== ''
        ? parsePositiveIntParam(rawCursor, 'cursor')
        : undefined;

    const result = await ledgerService.getAccountStatement({
      accountId,
      limit,
      cursor,
    });
    res.status(200).json(result);
  });

  return router;
}

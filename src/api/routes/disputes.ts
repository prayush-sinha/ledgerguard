import { Router } from 'express';
import { z } from 'zod';
import type { DisputeAiService } from '../../services/disputeAiService.js';
import type { LedgerService } from '../../services/ledgerService.js';
import { parseUuidParam, parseWithZod } from '../middleware/errorHandler.js';

const AnalyzeDisputeSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

const ResolveDisputeSchema = z.object({
  action: z.enum(['DENY']),
});

export function createDisputesRouter(
  disputeAiService: DisputeAiService,
  ledgerService: LedgerService,
): Router {
  const router = Router();

  router.post('/:txId/analyze', async (req, res) => {
    const transactionId = parseUuidParam(req.params.txId, 'txId');
    const body = parseWithZod(AnalyzeDisputeSchema, req.body);
    const result = await disputeAiService.analyzeDispute({
      transactionId,
      reason: body.reason,
    });
    res.status(200).json(result);
  });

  router.post('/:txId/resolve', async (req, res) => {
    const transactionId = parseUuidParam(req.params.txId, 'txId');
    const body = parseWithZod(ResolveDisputeSchema, req.body);
    const transaction = await ledgerService.resolveDispute({
      transactionId,
      action: body.action,
    });
    res.status(200).json({ transaction });
  });

  return router;
}

import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import type { OutboxWorker } from '../../services/outboxWorker.js';
import { verifyWebhookSignature } from '../../utils/hash.js';
import {
  parseLimitQuery,
  parsePositiveIntParam,
  parseWithZod,
  type RawBodyRequest,
} from '../middleware/errorHandler.js';

export interface ReceiverMode {
  failNextCount: number;
  alwaysFail: boolean;
  statusCode: number;
}

export interface ReceivedWebhookDto {
  eventId: string;
  eventType: string;
  signatureValid: boolean;
  validSignature: boolean;
  duplicate: boolean;
  payload: unknown;
  receivedAt: string;
}

export class DemoWebhookReceiver {
  private mode: ReceiverMode = {
    failNextCount: 0,
    alwaysFail: false,
    statusCode: 200,
  };

  private readonly deliveries: ReceivedWebhookDto[] = [];
  private readonly seenEventIds = new Set<string>();
  private readonly maxDeliveries = 200;
  private readonly maxSeenIds = 1000;

  public getMode(): ReceiverMode {
    return { ...this.mode };
  }

  public setMode(update: Partial<ReceiverMode>): ReceiverMode {
    if (update.failNextCount !== undefined) {
      this.mode.failNextCount = update.failNextCount;
    }
    if (update.alwaysFail !== undefined) {
      this.mode.alwaysFail = update.alwaysFail;
    }
    if (update.statusCode !== undefined) {
      this.mode.statusCode = update.statusCode;
    }
    return this.getMode();
  }

  public getDeliveries(): ReceivedWebhookDto[] {
    return [...this.deliveries];
  }

  public reset(): void {
    this.mode = { failNextCount: 0, alwaysFail: false, statusCode: 200 };
    this.deliveries.length = 0;
    this.seenEventIds.clear();
  }

  public handleIncoming(params: {
    rawBody: string;
    parsedBody: unknown;
    signatureHeader: unknown;
    eventIdHeader: unknown;
    webhookSecret: string;
  }): { statusCode: number; body: Record<string, unknown> } {
    const valid = verifyWebhookSignature(
      params.webhookSecret,
      params.rawBody,
      params.signatureHeader,
    );

    if (!valid) {
      throw new AppError(
        401,
        'INVALID_WEBHOOK_SIGNATURE',
        'Missing or invalid X-LedgerGuard-Signature header',
      );
    }

    if (this.mode.alwaysFail) {
      const failStatus = this.mode.statusCode >= 400 ? this.mode.statusCode : 500;
      return {
        statusCode: failStatus,
        body: {
          received: false,
          simulatedFailure: true,
          reason: 'Demo receiver configured in alwaysFail mode',
        },
      };
    }

    if (this.mode.failNextCount > 0) {
      this.mode.failNextCount -= 1;
      const failStatus = this.mode.statusCode >= 400 ? this.mode.statusCode : 503;
      return {
        statusCode: failStatus,
        body: {
          received: false,
          simulatedFailure: true,
          remainingFailures: this.mode.failNextCount,
        },
      };
    }

    const bodyRecord =
      params.parsedBody !== null && typeof params.parsedBody === 'object'
        ? (params.parsedBody as Record<string, unknown>)
        : {};

    const eventId =
      typeof params.eventIdHeader === 'string' && params.eventIdHeader.trim().length > 0
        ? params.eventIdHeader.trim()
        : String(bodyRecord.id ?? bodyRecord.transactionId ?? 'unknown');

    const duplicate = this.seenEventIds.has(eventId);
    if (!duplicate) {
      if (this.seenEventIds.size >= this.maxSeenIds) {
        const oldest = this.seenEventIds.values().next().value;
        if (oldest !== undefined) {
          this.seenEventIds.delete(oldest);
        }
      }
      this.seenEventIds.add(eventId);
    }

    const eventType = String(bodyRecord.eventType ?? bodyRecord.event_type ?? 'webhook');
    this.deliveries.unshift({
      eventId,
      eventType,
      signatureValid: true,
      validSignature: true,
      duplicate,
      payload: params.parsedBody,
      receivedAt: new Date().toISOString(),
    });
    if (this.deliveries.length > this.maxDeliveries) {
      this.deliveries.length = this.maxDeliveries;
    }

    return {
      statusCode: 200,
      body: {
        received: true,
        eventId,
        duplicate,
      },
    };
  }
}

const OutboxStatusSchema = z.enum(['PENDING', 'DELIVERED', 'DEAD_LETTER']);

const ReceiverModeSchema = z.object({
  failNextCount: z.number().int().min(0).max(1000).optional(),
  alwaysFail: z.boolean().optional(),
  statusCode: z.number().int().min(200).max(599).optional(),
});

export function createOutboxRouter(outboxWorker: OutboxWorker): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const limit = parseLimitQuery(req.query.limit, 50);
    const rawStatus = req.query.status;
    const status =
      rawStatus !== undefined && String(rawStatus).trim() !== ''
        ? parseWithZod(OutboxStatusSchema, String(rawStatus).trim())
        : undefined;

    const result = await outboxWorker.listOutbox({ status, limit });
    res.status(200).json(result);
  });

  router.post('/process', async (_req, res) => {
    const result = await outboxWorker.processOnce();
    res.status(200).json(result);
  });

  router.post('/:id/retry', async (req, res) => {
    const id = parsePositiveIntParam(req.params.id, 'id');
    const event = await outboxWorker.retryDeadLetter(id);
    res.status(200).json({ event });
  });

  return router;
}

export function createDemoReceiverRouter(
  receiver: DemoWebhookReceiver,
  webhookSecret: string,
): Router {
  const router = Router();

  router.post('/', (req, res) => {
    const rawReq = req as RawBodyRequest;
    const rawBody =
      rawReq.rawBody !== undefined
        ? rawReq.rawBody
        : req.body !== undefined && Object.keys(req.body as object).length > 0
          ? JSON.stringify(req.body)
          : '';

    const outcome = receiver.handleIncoming({
      rawBody,
      parsedBody: req.body,
      signatureHeader: req.get('X-LedgerGuard-Signature'),
      eventIdHeader: req.get('X-Outbox-Event-Id'),
      webhookSecret,
    });

    res.status(outcome.statusCode).json(outcome.body);
  });

  router.get('/events', (_req, res) => {
    res.status(200).json({
      mode: receiver.getMode(),
      deliveries: receiver.getDeliveries(),
    });
  });

  router.post('/mode', (req, res) => {
    const body = parseWithZod(ReceiverModeSchema, req.body);
    const mode = receiver.setMode(body);
    res.status(200).json({ mode });
  });

  return router;
}

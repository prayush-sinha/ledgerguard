import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import { loadConfig, type AppConfig } from './config.js';
import { createDbClient } from './db/client.js';
import type { DbClient } from './db/types.js';
import {
  apiNotFoundHandler,
  errorHandler,
  type RawBodyRequest,
} from './api/middleware/errorHandler.js';
import { createAccountsRouter } from './api/routes/accounts.js';
import { createDisputesRouter } from './api/routes/disputes.js';
import { createSystemRouter } from './api/routes/system.js';
import { createTransfersRouter } from './api/routes/transfers.js';
import {
  createDemoReceiverRouter,
  createOutboxRouter,
  DemoWebhookReceiver,
} from './api/routes/webhooks.js';
import { DisputeAiService } from './services/disputeAiService.js';
import { LedgerService } from './services/ledgerService.js';
import { OutboxWorker } from './services/outboxWorker.js';

export interface CreateAppOptions {
  db?: DbClient;
  config?: Partial<AppConfig>;
  outboxWorker?: OutboxWorker;
  disputeAiService?: DisputeAiService;
}

export interface AppContext {
  app: Express;
  db: DbClient;
  config: AppConfig;
  ledgerService: LedgerService;
  outboxWorker: OutboxWorker;
  disputeAiService: DisputeAiService;
  demoReceiver: DemoWebhookReceiver;
}

function resolvePublicDir(): string {
  const besideDistOrSrc = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'public',
  );
  if (existsSync(path.join(besideDistOrSrc, 'index.html'))) {
    return besideDistOrSrc;
  }
  return path.resolve(process.cwd(), 'public');
}

export function createApp(options: CreateAppOptions = {}): AppContext {
  const baseConfig = loadConfig();
  const config: AppConfig = {
    ...baseConfig,
    ...options.config,
  };

  const db =
    options.db ??
    createDbClient({
      databaseUrl: config.databaseUrl,
      pgliteDataDir: config.pgliteDataDir,
    });

  const ledgerService = new LedgerService(db);
  const outboxWorker =
    options.outboxWorker ??
    new OutboxWorker({
      db,
      webhookSecret: config.webhookSecret,
      webhookTargetUrl: config.webhookTargetUrl,
      baseBackoffMs: config.outboxBaseBackoffMs,
      webhookTimeoutMs: config.webhookTimeoutMs,
    });

  const disputeAiService =
    options.disputeAiService ??
    new DisputeAiService({
      db,
      anthropicApiKey: config.anthropicApiKey,
    });

  const demoReceiver = new DemoWebhookReceiver();

  const app = express();
  app.disable('x-powered-by');

  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf.toString('utf8');
      },
    }),
  );

  const publicDir = resolvePublicDir();
  if (existsSync(publicDir)) {
    app.use(express.static(publicDir));
  }

  app.use('/api/accounts', createAccountsRouter(ledgerService));
  app.use('/api/transfers', createTransfersRouter(ledgerService));
  app.use('/api/disputes', createDisputesRouter(disputeAiService, ledgerService));
  app.use('/api/outbox', createOutboxRouter(outboxWorker));
  app.use('/api/demo-receiver', createDemoReceiverRouter(demoReceiver, config.webhookSecret));
  app.use('/api', createSystemRouter(db, ledgerService));

  app.use('/api', apiNotFoundHandler);
  app.use(errorHandler);

  return {
    app,
    db,
    config,
    ledgerService,
    outboxWorker,
    disputeAiService,
    demoReceiver,
  };
}

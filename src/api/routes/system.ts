import { Router } from 'express';
import type { DbClient } from '../../db/types.js';
import type { LedgerService } from '../../services/ledgerService.js';

export interface ArchitectureGraphDto {
  communities: Array<{ id: string; label: string }>;
  godNodes: string[];
  nodes: Array<{
    id: string;
    label: string;
    community: string;
    filePath: string;
    summary: string;
    isGodNode: boolean;
  }>;
  edges: Array<{
    source: string;
    target: string;
    relation: 'CALLS' | 'LOCKS' | 'ENFORCES' | 'EMITS' | 'FALLBACKS_TO';
  }>;
}

const ARCHITECTURE_GRAPH: ArchitectureGraphDto = {
  communities: [
    { id: 'C1', label: 'C1: API Edge & Middleware' },
    { id: 'C2', label: 'C2: Core Ledger & Idempotency' },
    { id: 'C3', label: 'C3: Async Outbox & Receiver' },
    { id: 'C4', label: 'C4: AI Dispute Triage' },
    { id: 'C5', label: 'C5: PostgreSQL / PGlite Invariants' },
    { id: 'C6', label: 'C6: Ops Console UI' },
  ],
  godNodes: [
    'db_client',
    'db_triggers',
    'ledger_service',
    'idempotency_service',
    'outbox_worker',
  ],
  nodes: [
    {
      id: 'app_factory',
      label: 'Express 5 App',
      community: 'C1',
      filePath: 'src/app.ts',
      summary: 'Express 5 app factory capturing rawBody for HMAC verification and wiring routes.',
      isGodNode: false,
    },
    {
      id: 'error_handler',
      label: 'Error & Zod Guard',
      community: 'C1',
      filePath: 'src/api/middleware/errorHandler.ts',
      summary: 'Uniform JSON error envelope handling SyntaxError (400), AppError, Zod v4, and API 404.',
      isGodNode: false,
    },
    {
      id: 'api_routes',
      label: 'REST Route Handlers',
      community: 'C1',
      filePath: 'src/api/routes/*.ts',
      summary: 'Boundary validation for accounts, transfers, reversals, disputes, outbox, and metrics.',
      isGodNode: false,
    },
    {
      id: 'ledger_service',
      label: 'LedgerService',
      community: 'C2',
      filePath: 'src/services/ledgerService.ts',
      summary: 'Orchestrates SYSTEM_TREASURY funding, ordered FOR UPDATE transfers, reversals, and invariants.',
      isGodNode: true,
    },
    {
      id: 'idempotency_service',
      label: 'IdempotencyService',
      community: 'C2',
      filePath: 'src/services/idempotencyService.ts',
      summary: '30s lease claims, canonical SHA-256 mismatch detection, and deterministic 4xx replay caching.',
      isGodNode: true,
    },
    {
      id: 'decimal_hash',
      label: 'Decimal & Crypto Utils',
      community: 'C2',
      filePath: 'src/utils/decimal.ts, src/utils/hash.ts',
      summary: 'Exact NUMERIC(20,4) decimal.js math, canonical request hashing, and HMAC-SHA256 helpers.',
      isGodNode: false,
    },
    {
      id: 'outbox_worker',
      label: 'OutboxWorker',
      community: 'C3',
      filePath: 'src/services/outboxWorker.ts',
      summary: 'Claims due events with FOR UPDATE SKIP LOCKED and dispatches HMAC webhooks outside DB locks.',
      isGodNode: true,
    },
    {
      id: 'demo_receiver',
      label: 'Demo Webhook Receiver',
      community: 'C3',
      filePath: 'src/api/routes/webhooks.ts',
      summary: 'Verifies X-LedgerGuard-Signature via crypto.timingSafeEqual and simulates failure/DLQ modes.',
      isGodNode: false,
    },
    {
      id: 'dispute_ai',
      label: 'DisputeAiService',
      community: 'C4',
      filePath: 'src/services/disputeAiService.ts',
      summary: 'Extracts SQL velocity signals, calls Claude API outside DB locks, and persists DISPUTED state.',
      isGodNode: false,
    },
    {
      id: 'deterministic_scorer',
      label: 'Deterministic Scorer',
      community: 'C4',
      filePath: 'src/services/disputeAiService.ts',
      summary: 'Zero-dependency Zod-validated rule engine when ANTHROPIC_API_KEY is absent or fails.',
      isGodNode: false,
    },
    {
      id: 'db_client',
      label: 'Dual DbClient',
      community: 'C5',
      filePath: 'src/db/client.ts',
      summary: 'Single abstraction bridging PGlite (FIFO mutex + 25P02 guard) and PostgreSQL 16 pg.Pool.',
      isGodNode: true,
    },
    {
      id: 'db_schema',
      label: '0001_init.sql',
      community: 'C5',
      filePath: 'src/db/migrations/0001_init.sql',
      summary: 'Core relational schema with CHECK constraints, partial treasury index, and outbox indexes.',
      isGodNode: false,
    },
    {
      id: 'db_triggers',
      label: '0002_triggers.sql',
      community: 'C5',
      filePath: 'src/db/migrations/0002_triggers.sql',
      summary: 'PL/pgSQL append-only immutability, currency parity, state machine, and deferred balance triggers.',
      isGodNode: true,
    },
    {
      id: 'ops_console',
      label: 'Ops Console UI',
      community: 'C6',
      filePath: 'public/index.html, public/app.js',
      summary: 'Zero-build XSS-safe Ops Console with race simulator, retry storm, DLQ, AI triage, and graph view.',
      isGodNode: false,
    },
  ],
  edges: [
    { source: 'ops_console', target: 'app_factory', relation: 'CALLS' },
    { source: 'app_factory', target: 'api_routes', relation: 'CALLS' },
    { source: 'app_factory', target: 'error_handler', relation: 'ENFORCES' },
    { source: 'api_routes', target: 'ledger_service', relation: 'CALLS' },
    { source: 'api_routes', target: 'idempotency_service', relation: 'CALLS' },
    { source: 'api_routes', target: 'dispute_ai', relation: 'CALLS' },
    { source: 'api_routes', target: 'outbox_worker', relation: 'CALLS' },
    { source: 'ledger_service', target: 'decimal_hash', relation: 'CALLS' },
    { source: 'idempotency_service', target: 'decimal_hash', relation: 'CALLS' },
    { source: 'ledger_service', target: 'db_client', relation: 'LOCKS' },
    { source: 'ledger_service', target: 'outbox_worker', relation: 'EMITS' },
    { source: 'outbox_worker', target: 'db_client', relation: 'LOCKS' },
    { source: 'outbox_worker', target: 'demo_receiver', relation: 'EMITS' },
    { source: 'demo_receiver', target: 'decimal_hash', relation: 'ENFORCES' },
    { source: 'dispute_ai', target: 'db_client', relation: 'CALLS' },
    { source: 'dispute_ai', target: 'deterministic_scorer', relation: 'FALLBACKS_TO' },
    { source: 'dispute_ai', target: 'db_triggers', relation: 'LOCKS' },
    { source: 'db_client', target: 'db_schema', relation: 'ENFORCES' },
    { source: 'db_triggers', target: 'db_schema', relation: 'ENFORCES' },
  ],
};

export function createSystemRouter(db: DbClient, ledgerService: LedgerService): Router {
  const router = Router();

  router.get('/health', async (_req, res) => {
    await db.query('SELECT 1 AS ok');
    res.status(200).json({
      status: 'ok',
      dbMode: db.mode,
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/metrics/invariants', async (_req, res) => {
    const metrics = await ledgerService.getInvariantMetrics();
    res.status(200).json(metrics);
  });

  router.get('/architecture/graph', (_req, res) => {
    res.status(200).json(ARCHITECTURE_GRAPH);
  });

  return router;
}

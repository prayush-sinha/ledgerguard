import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, type AppConfig } from '../../src/config.js';
import { createDbClient, runMigrations } from '../../src/db/client.js';
import type { DbClient } from '../../src/db/types.js';
import { createApp } from '../../src/app.js';
import { OutboxWorker } from '../../src/services/outboxWorker.js';
import { DisputeAiService } from '../../src/services/disputeAiService.js';

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
  rawText: string;
}

export interface TestContextOptions {
  webhookSecret?: string;
  webhookTargetUrl?: string;
  outboxBaseBackoffMs?: number;
  webhookTimeoutMs?: number;
  jitterEnabled?: boolean;
  fetchFn?: typeof fetch;
  anthropicApiKey?: string;
  anthropicClient?: ConstructorParameters<typeof DisputeAiService>[0]['anthropicClient'];
}

export async function requestJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
): Promise<HttpResponse<T>> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers,
  });

  const rawText = await res.text();
  let body: unknown = null;
  if (rawText.length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      body = rawText;
    }
  }

  return {
    status: res.status,
    headers: res.headers,
    body: body as T,
    rawText,
  };
}

export async function createTestContext(options: TestContextOptions = {}) {
  const db: DbClient = createDbClient({ pgliteDataDir: 'memory://' });
  await runMigrations(db);

  const server = http.createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const baseConfig = loadConfig({});
  const config: AppConfig = {
    ...baseConfig,
    port: address.port,
    databaseUrl: '',
    pgliteDataDir: 'memory://',
    webhookSecret: options.webhookSecret ?? 'test-webhook-secret-123456',
    webhookTargetUrl: options.webhookTargetUrl ?? `${baseUrl}/api/demo-receiver`,
    anthropicApiKey: options.anthropicApiKey ?? '',
    outboxBaseBackoffMs: options.outboxBaseBackoffMs ?? 10,
    webhookTimeoutMs: options.webhookTimeoutMs ?? 5000,
  };

  const outboxWorker = new OutboxWorker({
    db,
    webhookSecret: config.webhookSecret,
    webhookTargetUrl: config.webhookTargetUrl,
    baseBackoffMs: config.outboxBaseBackoffMs,
    webhookTimeoutMs: config.webhookTimeoutMs,
    jitterEnabled: options.jitterEnabled ?? false,
    fetchFn: options.fetchFn,
  });

  const disputeAiService = new DisputeAiService({
    db,
    anthropicApiKey: config.anthropicApiKey,
    anthropicClient: options.anthropicClient,
  });

  const created = createApp({
    db,
    config,
    outboxWorker,
    disputeAiService,
  });

  server.on('request', created.app);

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await db.close();
  }

  return {
    ...created,
    db,
    config,
    server,
    baseUrl,
    request: <T = Record<string, unknown>>(path: string, init?: RequestInit) =>
      requestJson<T>(baseUrl, path, init),
    close,
  };
}

export type TestContext = Awaited<ReturnType<typeof createTestContext>>;

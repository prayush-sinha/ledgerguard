export interface AppConfig {
  port: number;
  databaseUrl: string;
  pgliteDataDir: string;
  webhookSecret: string;
  webhookTargetUrl: string;
  anthropicApiKey: string;
  outboxBaseBackoffMs: number;
  webhookTimeoutMs: number;
}

function parseIntWithDefault(
  raw: string | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: parseIntWithDefault(env.PORT, 3000, 0, 65535),
    databaseUrl: (env.DATABASE_URL ?? '').trim(),
    pgliteDataDir: (env.PGLITE_DATA_DIR ?? './data/pglite').trim() || './data/pglite',
    webhookSecret: (env.WEBHOOK_SECRET ?? 'ledgerguard-demo-secret').trim() || 'ledgerguard-demo-secret',
    webhookTargetUrl: (env.WEBHOOK_TARGET_URL ?? '').trim(),
    anthropicApiKey: (env.ANTHROPIC_API_KEY ?? '').trim(),
    outboxBaseBackoffMs: parseIntWithDefault(env.OUTBOX_BASE_BACKOFF_MS, 2000, 1),
    webhookTimeoutMs: parseIntWithDefault(env.WEBHOOK_TIMEOUT_MS, 5000, 100),
  };
}

import type { Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type AppContext } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import { createDbClient, runMigrations } from './db/client.js';

export interface RunningServer {
  server: Server;
  port: number;
  context: AppContext;
  close: () => Promise<void>;
}

export async function startServer(
  configOverrides?: Partial<AppConfig>,
): Promise<RunningServer> {
  const baseConfig = loadConfig();
  const config: AppConfig = {
    ...baseConfig,
    ...configOverrides,
  };

  const db = createDbClient({
    databaseUrl: config.databaseUrl,
    pgliteDataDir: config.pgliteDataDir,
  });

  await runMigrations(db);
  const context = createApp({ db, config });

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = context.app.listen(config.port, () => resolve(srv));
    srv.on('error', reject);
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr !== null ? addr.port : config.port;

  if (!context.outboxWorker.getTargetUrl()) {
    context.outboxWorker.setTargetUrl(`http://127.0.0.1:${boundPort}/api/demo-receiver`);
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await db.close();
  };

  return {
    server,
    port: boundPort,
    context,
    close,
  };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  startServer()
    .then((running) => {
      console.log(
        `LedgerGuard listening on http://127.0.0.1:${running.port} (dbMode=${running.context.db.mode})`,
      );

      const shutdown = async (signal: string) => {
        console.log(`Received ${signal}; shutting down LedgerGuard...`);
        await running.close();
        process.exit(0);
      };

      process.once('SIGINT', () => {
        void shutdown('SIGINT');
      });
      process.once('SIGTERM', () => {
        void shutdown('SIGTERM');
      });
    })
    .catch((err) => {
      console.error('Failed to start LedgerGuard server:', err);
      process.exit(1);
    });
}

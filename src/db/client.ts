import { existsSync, mkdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { DbClient, DbClientOptions, PoolClientLike, QueryResult } from './types.js';

const { Pool } = pg;

class AsyncMutex {
  private locked = false;
  private readonly waiters: Array<() => void> = [];

  public acquire(): Promise<() => void> {
    return new Promise<() => void>((resolve) => {
      const grant = () => {
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          const next = this.waiters.shift();
          if (next) {
            next();
          } else {
            this.locked = false;
          }
        });
      };

      if (!this.locked) {
        this.locked = true;
        grant();
      } else {
        this.waiters.push(grant);
      }
    });
  }
}

function stripLeadingComments(sql: string): string {
  return sql
    .replace(/^(?:\s|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)*/g, '')
    .trimStart();
}

function isTxStart(sql: string): boolean {
  const cleaned = stripLeadingComments(sql);
  return /^(?:BEGIN|START\s+TRANSACTION)\b/i.test(cleaned);
}

function isTxEnd(sql: string): boolean {
  const cleaned = stripLeadingComments(sql);
  return /^(?:COMMIT|END|ROLLBACK)(?!\s+TO\b)/i.test(cleaned);
}

function createPgliteDbClient(dataDir: string): DbClient {
  if (dataDir !== 'memory://' && !dataDir.startsWith('idb://')) {
    mkdirSync(dataDir, { recursive: true });
  }

  const pglite = new PGlite(dataDir);
  const mutex = new AsyncMutex();

  return {
    mode: 'pglite',

    async query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<QueryResult<T>> {
      const release = await mutex.acquire();
      try {
        await pglite.waitReady;
        const res = await pglite.query<T>(sql, params);
        return {
          rows: res.rows,
          rowCount: res.affectedRows ?? res.rows.length,
        };
      } finally {
        release();
      }
    },

    async connect(): Promise<PoolClientLike> {
      const releaseMutex = await mutex.acquire();
      let inTransaction = false;
      let isReleased = false;

      return {
        async query<T = Record<string, unknown>>(
          sql: string,
          params?: unknown[],
        ): Promise<QueryResult<T>> {
          if (isReleased) {
            throw new Error('Cannot execute query on a released DbClient connection');
          }
          await pglite.waitReady;
          const res = await pglite.query<T>(sql, params);
          if (isTxStart(sql)) {
            inTransaction = true;
          } else if (isTxEnd(sql)) {
            inTransaction = false;
          }
          return {
            rows: res.rows,
            rowCount: res.affectedRows ?? res.rows.length,
          };
        },

        async release(): Promise<void> {
          if (isReleased) return;
          isReleased = true;
          try {
            if (inTransaction) {
              inTransaction = false;
              await pglite.query('ROLLBACK').catch(() => {});
            }
          } finally {
            releaseMutex();
          }
        },
      };
    },

    async exec(sql: string): Promise<void> {
      const release = await mutex.acquire();
      try {
        await pglite.waitReady;
        await pglite.exec(sql);
      } catch (err) {
        await pglite.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        release();
      }
    },

    async close(): Promise<void> {
      const release = await mutex.acquire();
      try {
        await pglite.waitReady;
        await pglite.close();
      } finally {
        release();
      }
    },
  };
}

function createPostgresDbClient(databaseUrl: string): DbClient {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 20,
    connectionTimeoutMillis: 5000,
  });

  return {
    mode: 'postgres',

    async query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<QueryResult<T>> {
      const res = await pool.query(sql, params);
      return {
        rows: res.rows as T[],
        rowCount: res.rowCount,
      };
    },

    async connect(): Promise<PoolClientLike> {
      const client = await pool.connect();
      let inTransaction = false;
      let isReleased = false;

      return {
        async query<T = Record<string, unknown>>(
          sql: string,
          params?: unknown[],
        ): Promise<QueryResult<T>> {
          if (isReleased) {
            throw new Error('Cannot execute query on a released DbClient connection');
          }
          const res = await client.query(sql, params);
          if (isTxStart(sql)) {
            inTransaction = true;
          } else if (isTxEnd(sql)) {
            inTransaction = false;
          }
          return {
            rows: res.rows as T[],
            rowCount: res.rowCount,
          };
        },

        async release(): Promise<void> {
          if (isReleased) return;
          isReleased = true;
          try {
            if (inTransaction) {
              inTransaction = false;
              await client.query('ROLLBACK').catch(() => {});
            }
          } finally {
            client.release();
          }
        },
      };
    },

    async exec(sql: string): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query(sql);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export function createDbClient(options?: DbClientOptions): DbClient {
  const databaseUrl = (options?.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (databaseUrl.length > 0) {
    return createPostgresDbClient(databaseUrl);
  }
  const pgliteDataDir =
    (options?.pgliteDataDir ?? process.env.PGLITE_DATA_DIR ?? './data/pglite').trim() ||
    './data/pglite';
  return createPgliteDbClient(pgliteDataDir);
}

function resolveMigrationsDir(): string {
  const besideModule = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
  if (existsSync(path.join(besideModule, '0001_init.sql'))) {
    return besideModule;
  }

  const fromSrc = path.resolve(process.cwd(), 'src', 'db', 'migrations');
  if (existsSync(path.join(fromSrc, '0001_init.sql'))) {
    return fromSrc;
  }

  throw new Error(
    `Unable to locate SQL migrations directory (checked ${besideModule} and ${fromSrc})`,
  );
}

export async function runMigrations(db: DbClient): Promise<string[]> {
  await db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());',
  );

  const migrationsDir = resolveMigrationsDir();
  const files = (await fs.readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const appliedRes = await db.query<{ filename: string }>(
    'SELECT filename FROM schema_migrations',
  );
  const applied = new Set(appliedRes.rows.map((row) => row.filename));

  const newlyApplied: string[] = [];
  for (const filename of files) {
    if (applied.has(filename)) {
      continue;
    }
    const sql = await fs.readFile(path.join(migrationsDir, filename), 'utf8');
    const escapedFilename = filename.replace(/'/g, "''");
    const wrappedSql = [
      'BEGIN;',
      sql,
      `INSERT INTO schema_migrations (filename) VALUES ('${escapedFilename}') ON CONFLICT (filename) DO NOTHING;`,
      'COMMIT;',
    ].join('\n');

    await db.exec(wrappedSql);
    newlyApplied.push(filename);
  }

  return newlyApplied;
}

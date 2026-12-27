import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDbClient, runMigrations } from '../../src/db/client.js';
import type { DbClient } from '../../src/db/types.js';

describe('database immutability triggers & DbClient 25P02 safety', () => {
  let db: DbClient;
  let aliceId: string;
  let bobId: string;
  let usdAccountId: string;
  let postedTxId: string;
  let ledgerEntryId: string;

  beforeEach(async () => {
    db = createDbClient({ pgliteDataDir: 'memory://' });
    await runMigrations(db);

    const aliceRes = await db.query<{ id: string }>(
      `INSERT INTO accounts (owner_name, account_type, currency, balance)
       VALUES ('Alice', 'USER', 'INR', 500.0000)
       RETURNING id`,
    );
    const bobRes = await db.query<{ id: string }>(
      `INSERT INTO accounts (owner_name, account_type, currency, balance)
       VALUES ('Bob', 'USER', 'INR', 200.0000)
       RETURNING id`,
    );
    const usdRes = await db.query<{ id: string }>(
      `INSERT INTO accounts (owner_name, account_type, currency, balance)
       VALUES ('Charlie', 'USER', 'USD', 300.0000)
       RETURNING id`,
    );

    aliceId = aliceRes.rows[0].id;
    bobId = bobRes.rows[0].id;
    usdAccountId = usdRes.rows[0].id;

    postedTxId = crypto.randomUUID();
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount, description)
         VALUES ($1, $2, 'TRANSFER', 'POSTED', 'INR', 100.0000, 'seed transfer')`,
        [postedTxId, `seed:${postedTxId}`],
      );
      const debitRes = await client.query<{ id: string | number }>(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
         VALUES ($1, $2, 'DEBIT', 100.0000)
         RETURNING id`,
        [postedTxId, aliceId],
      );
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
         VALUES ($1, $2, 'CREDIT', 100.0000)`,
        [postedTxId, bobId],
      );
      await client.query('COMMIT');
      ledgerEntryId = String(debitRes.rows[0].id);
    } finally {
      await client.release();
    }
  });

  afterEach(async () => {
    await db?.close();
  });

  it('forbids UPDATE, DELETE, and TRUNCATE on ledger_entries', async () => {
    await expect(
      db.query('UPDATE ledger_entries SET amount = 999.0000 WHERE id = $1', [ledgerEntryId]),
    ).rejects.toThrow(/append-only/i);

    await expect(
      db.query('DELETE FROM ledger_entries WHERE id = $1', [ledgerEntryId]),
    ).rejects.toThrow(/append-only/i);

    await expect(db.query('TRUNCATE ledger_entries')).rejects.toThrow(/cannot be truncated/i);
  });

  it('forbids DELETE, immutable column updates, and illegal status transitions on transactions', async () => {
    await expect(db.query('DELETE FROM transactions WHERE id = $1', [postedTxId])).rejects.toThrow(
      /immutable|cannot delete/i,
    );

    await expect(
      db.query('UPDATE transactions SET amount = 250.0000 WHERE id = $1', [postedTxId]),
    ).rejects.toThrow(/immutable columns/i);

    await expect(
      db.query("UPDATE transactions SET currency = 'USD' WHERE id = $1", [postedTxId]),
    ).rejects.toThrow(/immutable columns/i);

    await expect(
      db.query("UPDATE transactions SET tx_type = 'FUNDING' WHERE id = $1", [postedTxId]),
    ).rejects.toThrow(/immutable columns/i);

    await expect(
      db.query("UPDATE transactions SET idempotency_key = 'tampered' WHERE id = $1", [postedTxId]),
    ).rejects.toThrow(/immutable columns/i);

    // Valid transitions: POSTED -> DISPUTED -> POSTED -> REVERSED
    await db.query("UPDATE transactions SET status = 'DISPUTED' WHERE id = $1", [postedTxId]);
    await db.query("UPDATE transactions SET status = 'POSTED' WHERE id = $1", [postedTxId]);
    await db.query("UPDATE transactions SET status = 'REVERSED' WHERE id = $1", [postedTxId]);

    // Terminal state: REVERSED -> POSTED / DISPUTED must fail
    await expect(
      db.query("UPDATE transactions SET status = 'POSTED' WHERE id = $1", [postedTxId]),
    ).rejects.toThrow(/REVERSED is terminal/i);

    await expect(
      db.query("UPDATE transactions SET status = 'DISPUTED' WHERE id = $1", [postedTxId]),
    ).rejects.toThrow(/REVERSED is terminal/i);
  });

  it('rejects negative USER balances while allowing negative SYSTEM_TREASURY balances', async () => {
    await expect(
      db.query('UPDATE accounts SET balance = -0.0001 WHERE id = $1', [aliceId]),
    ).rejects.toThrow(/chk_user_balance_non_negative/i);

    const treasuryRes = await db.query<{ id: string }>(
      `INSERT INTO accounts (owner_name, account_type, currency, balance)
       VALUES ('SYSTEM_TREASURY_INR', 'SYSTEM_TREASURY', 'INR', -500.0000)
       RETURNING id`,
    );
    expect(treasuryRes.rows[0].id).toBeTruthy();

    await expect(
      db.query(
        `INSERT INTO accounts (owner_name, account_type, currency, balance)
         VALUES ('DUP_TREASURY_INR', 'SYSTEM_TREASURY', 'INR', 0)`,
      ),
    ).rejects.toThrow(/unique|idx_accounts_system_treasury_currency/i);
  });

  it('enforces currency match trigger while preserving 23503 foreign_key_violation', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await expect(
        client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'DEBIT', 10.0000)`,
          [postedTxId, usdAccountId],
        ),
      ).rejects.toThrow(/currency mismatch/i);
    } finally {
      await client.release();
    }

    const missingAccountId = crypto.randomUUID();
    try {
      await db.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
         VALUES ($1, $2, 'DEBIT', 10.0000)`,
        [postedTxId, missingAccountId],
      );
      expect.fail('Expected foreign key violation 23503');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('23503');
    }
  });

  it('rejects unbalanced transactions on COMMIT via deferred constraint triggers', async () => {
    // 1. Transaction with zero ledger entries
    const emptyTxId = crypto.randomUUID();
    {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount)
           VALUES ($1, $2, 'TRANSFER', 'POSTED', 'INR', 50.0000)`,
          [emptyTxId, `empty:${emptyTxId}`],
        );
        await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced transaction/i);
      } finally {
        await client.release();
      }
    }

    // 2. Transaction with only DEBIT and no CREDIT
    const oneLegTxId = crypto.randomUUID();
    {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount)
           VALUES ($1, $2, 'TRANSFER', 'POSTED', 'INR', 50.0000)`,
          [oneLegTxId, `oneleg:${oneLegTxId}`],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'DEBIT', 50.0000)`,
          [oneLegTxId, aliceId],
        );
        await expect(client.query('COMMIT')).rejects.toThrow(/at least 1 DEBIT and 1 CREDIT/i);
      } finally {
        await client.release();
      }
    }

    // 3. Transaction with DEBIT != CREDIT
    const mismatchLegTxId = crypto.randomUUID();
    {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount)
           VALUES ($1, $2, 'TRANSFER', 'POSTED', 'INR', 50.0000)`,
          [mismatchLegTxId, `mismatch:${mismatchLegTxId}`],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'DEBIT', 50.0000)`,
          [mismatchLegTxId, aliceId],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'CREDIT', 49.0000)`,
          [mismatchLegTxId, bobId],
        );
        await expect(client.query('COMMIT')).rejects.toThrow(/DEBIT sum .* <> CREDIT sum/i);
      } finally {
        await client.release();
      }
    }

    // 4. Transaction with DEBIT == CREDIT != transactions.amount
    const wrongTotalTxId = crypto.randomUUID();
    {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount)
           VALUES ($1, $2, 'TRANSFER', 'POSTED', 'INR', 100.0000)`,
          [wrongTotalTxId, `wrongtotal:${wrongTotalTxId}`],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'DEBIT', 50.0000)`,
          [wrongTotalTxId, aliceId],
        );
        await client.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
           VALUES ($1, $2, 'CREDIT', 50.0000)`,
          [wrongTotalTxId, bobId],
        );
        await expect(client.query('COMMIT')).rejects.toThrow(/DEBIT sum .* <> transaction amount/i);
      } finally {
        await client.release();
      }
    }
  });

  it('recovers cleanly from aborted transactions (25P02) on release()', async () => {
    const client = await db.connect();
    await client.query('BEGIN');
    await expect(client.query('SELECT * FROM table_that_does_not_exist')).rejects.toThrow();

    // Release without explicit ROLLBACK; DbClient must clean up aborted session
    await client.release();
    // Idempotent second release should not throw
    await client.release();

    const health = await db.query<{ ok: number }>('SELECT 1 AS ok');
    expect(health.rows[0].ok).toBe(1);
  });
});

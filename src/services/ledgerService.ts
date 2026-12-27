import crypto from 'node:crypto';
import { AppError, isAppError } from '../errors.js';
import type {
  AccountRow,
  AccountType,
  DbClient,
  LedgerDirection,
  LedgerEntryRow,
  PoolClientLike,
  TransactionRow,
  TransactionStatus,
  TransactionType,
} from '../db/types.js';
import {
  Decimal,
  formatAmount4,
  parseNonNegativeAmount,
  parsePositiveAmount,
} from '../utils/decimal.js';
import { computeReverseRequestHash, computeTransferRequestHash } from '../utils/hash.js';
import {
  claimIdempotencyKey,
  completeIdempotencyInTx,
  failIdempotencyKey,
  persistIdempotentError,
} from './idempotencyService.js';

export interface AccountDto {
  id: string;
  ownerName: string;
  accountType: AccountType;
  currency: string;
  balance: string;
  createdAt: string;
}

export interface TransactionDto {
  id: string;
  idempotencyKey: string;
  txType: TransactionType;
  status: TransactionStatus;
  currency: string;
  amount: string;
  description: string | null;
  reversedTransactionId: string | null;
  createdAt: string;
}

export interface LedgerEntryDto {
  id: string;
  transactionId: string;
  accountId: string;
  direction: LedgerDirection;
  amount: string;
  createdAt: string;
}

export interface StatementEntryDto extends LedgerEntryDto {
  txType: TransactionType;
  status: TransactionStatus;
  currency: string;
  description: string | null;
}

export interface CreateAccountInput {
  ownerName: string;
  currency?: string;
  initialBalance?: string | number;
}

export interface FundAccountInput {
  accountId: string;
  amount: string | number;
  description?: string;
}

export interface GetAccountStatementInput {
  accountId: string;
  limit?: number;
  cursor?: string;
}

export interface ExecuteTransferInput {
  idempotencyKey: string;
  fromAccountId: string;
  toAccountId: string;
  amount: string | number;
  currency: string;
  description?: string;
}

export interface TransferResultDto {
  transaction: TransactionDto;
  entries: LedgerEntryDto[];
  outboxEventId: string;
}

export interface ReverseTransferInput {
  transactionId: string;
  idempotencyKey: string;
  reason?: string;
}

export interface ReversalResultDto {
  reversalTransaction: TransactionDto;
  originalTransaction: TransactionDto;
  entries: LedgerEntryDto[];
  outboxEventId: string;
}

export interface IdempotentExecutionResult<T> {
  replayed: boolean;
  statusCode: number;
  body: T;
}

export interface InvariantMetricsDto {
  zeroSumBalanced: boolean;
  ledgerMatchesAccountBalances: boolean;
  negativeUserAccounts: number;
  unbalancedTransactions: number;
  currencyMismatches: number;
  totalUserBalanceByCurrency: Record<string, string>;
  systemTreasuryBalanceByCurrency: Record<string, string>;
  counts: {
    accounts: number;
    transactions: number;
    ledgerEntries: number;
    outboxPending: number;
    outboxDelivered: number;
    outboxDeadLetter: number;
  };
}

function toIsoString(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString();
  }
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

export function toAccountDto(row: AccountRow): AccountDto {
  return {
    id: row.id,
    ownerName: row.owner_name,
    accountType: row.account_type,
    currency: row.currency,
    balance: formatAmount4(row.balance),
    createdAt: toIsoString(row.created_at),
  };
}

export function toTransactionDto(row: TransactionRow): TransactionDto {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    txType: row.tx_type,
    status: row.status,
    currency: row.currency,
    amount: formatAmount4(row.amount),
    description: row.description,
    reversedTransactionId: row.reversed_transaction_id,
    createdAt: toIsoString(row.created_at),
  };
}

export function toLedgerEntryDto(row: LedgerEntryRow): LedgerEntryDto {
  return {
    id: String(row.id),
    transactionId: row.transaction_id,
    accountId: row.account_id,
    direction: row.direction,
    amount: formatAmount4(row.amount),
    createdAt: toIsoString(row.created_at),
  };
}

interface StatementJoinRow extends LedgerEntryRow {
  tx_type: TransactionType;
  status: TransactionStatus;
  currency: string;
  description: string | null;
}

export class LedgerService {
  constructor(private readonly db: DbClient) {}

  private async postFundingInTx(
    client: PoolClientLike,
    params: {
      accountId: string;
      currency: string;
      amount: Decimal;
      description: string | null;
    },
  ): Promise<{ account: AccountDto; transaction: TransactionDto }> {
    const treasuryName = `SYSTEM_TREASURY_${params.currency}`;
    await client.query(
      `INSERT INTO accounts (owner_name, account_type, currency, balance)
       VALUES ($1, 'SYSTEM_TREASURY', $2, 0)
       ON CONFLICT (currency) WHERE account_type = 'SYSTEM_TREASURY' DO NOTHING`,
      [treasuryName, params.currency],
    );

    const treasuryLookup = await client.query<{ id: string }>(
      `SELECT id FROM accounts WHERE account_type = 'SYSTEM_TREASURY' AND currency = $1`,
      [params.currency],
    );

    const treasuryId = treasuryLookup.rows[0]?.id;
    if (!treasuryId) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to provision system treasury account', {
        currency: params.currency,
      });
    }

    if (treasuryId === params.accountId) {
      throw new AppError(
        403,
        'SYSTEM_ACCOUNT_OPERATION_FORBIDDEN',
        'Cannot manually fund a SYSTEM_TREASURY account',
      );
    }

    const sortedIds = [treasuryId, params.accountId].sort();
    const lockedRes = await client.query<AccountRow>(
      `SELECT id, owner_name, account_type, currency, balance, created_at
       FROM accounts
       WHERE id IN ($1, $2)
       ORDER BY id ASC
       FOR UPDATE`,
      sortedIds,
    );

    const treasuryRow = lockedRes.rows.find((r) => r.id === treasuryId);
    const userRow = lockedRes.rows.find((r) => r.id === params.accountId);

    if (!userRow) {
      throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Target account not found', {
        accountId: params.accountId,
      });
    }
    if (userRow.account_type !== 'USER') {
      throw new AppError(
        403,
        'SYSTEM_ACCOUNT_OPERATION_FORBIDDEN',
        'Cannot manually fund a SYSTEM_TREASURY account',
      );
    }
    if (!treasuryRow) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Locked system treasury account missing');
    }

    const amountStr = formatAmount4(params.amount);
    const nextTreasuryBalance = formatAmount4(new Decimal(treasuryRow.balance).minus(params.amount));
    const nextUserBalance = formatAmount4(new Decimal(userRow.balance).plus(params.amount));

    const txId = crypto.randomUUID();
    const syntheticIdemKey = `funding:${txId}`;

    const txInsert = await client.query<TransactionRow>(
      `INSERT INTO transactions (id, idempotency_key, tx_type, status, currency, amount, description)
       VALUES ($1, $2, 'FUNDING', 'POSTED', $3, $4, $5)
       RETURNING id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at`,
      [txId, syntheticIdemKey, params.currency, amountStr, params.description],
    );

    await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
       VALUES ($1, $2, 'DEBIT', $4), ($1, $3, 'CREDIT', $4)`,
      [txId, treasuryId, params.accountId, amountStr],
    );

    let updatedUserRow = userRow;
    for (const row of lockedRes.rows) {
      const nextBal = row.id === treasuryId ? nextTreasuryBalance : nextUserBalance;
      const upd = await client.query<AccountRow>(
        `UPDATE accounts
         SET balance = $2
         WHERE id = $1
         RETURNING id, owner_name, account_type, currency, balance, created_at`,
        [row.id, nextBal],
      );
      if (row.id === params.accountId && upd.rows[0]) {
        updatedUserRow = upd.rows[0];
      }
    }

    return {
      account: toAccountDto(updatedUserRow),
      transaction: toTransactionDto(txInsert.rows[0]),
    };
  }

  public async createAccount(
    input: CreateAccountInput,
  ): Promise<{ account: AccountDto; fundingTransaction: TransactionDto | null }> {
    const currency = (input.currency ?? 'INR').toUpperCase();
    const initialDecimal =
      input.initialBalance === undefined || input.initialBalance === ''
        ? new Decimal(0)
        : parseNonNegativeAmount(input.initialBalance);

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const insertRes = await client.query<AccountRow>(
        `INSERT INTO accounts (owner_name, account_type, currency, balance)
         VALUES ($1, 'USER', $2, 0)
         RETURNING id, owner_name, account_type, currency, balance, created_at`,
        [input.ownerName, currency],
      );

      let account = toAccountDto(insertRes.rows[0]);
      let fundingTransaction: TransactionDto | null = null;

      if (initialDecimal.gt(0)) {
        const funded = await this.postFundingInTx(client, {
          accountId: account.id,
          currency,
          amount: initialDecimal,
          description: 'Initial account funding',
        });
        account = funded.account;
        fundingTransaction = funded.transaction;
      }

      await client.query('COMMIT');
      return { account, fundingTransaction };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }

  public async listAccounts(options?: { includeSystem?: boolean }): Promise<AccountDto[]> {
    const includeSystem = options?.includeSystem ?? false;
    const res = includeSystem
      ? await this.db.query<AccountRow>(
          `SELECT id, owner_name, account_type, currency, balance, created_at
           FROM accounts
           ORDER BY created_at ASC, id ASC`,
        )
      : await this.db.query<AccountRow>(
          `SELECT id, owner_name, account_type, currency, balance, created_at
           FROM accounts
           WHERE account_type = 'USER'
           ORDER BY created_at ASC, id ASC`,
        );

    return res.rows.map(toAccountDto);
  }

  public async fundAccount(
    input: FundAccountInput,
  ): Promise<{ account: AccountDto; transaction: TransactionDto }> {
    const amountDecimal = parsePositiveAmount(input.amount);
    const description = input.description?.trim() ? input.description.trim() : 'Treasury funding';

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      const targetLookup = await client.query<{
        id: string;
        account_type: AccountType;
        currency: string;
      }>(`SELECT id, account_type, currency FROM accounts WHERE id = $1`, [input.accountId]);

      const target = targetLookup.rows[0];
      if (!target) {
        throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Target account not found', {
          accountId: input.accountId,
        });
      }
      if (target.account_type === 'SYSTEM_TREASURY') {
        throw new AppError(
          403,
          'SYSTEM_ACCOUNT_OPERATION_FORBIDDEN',
          'Cannot manually fund a SYSTEM_TREASURY account',
        );
      }

      const funded = await this.postFundingInTx(client, {
        accountId: target.id,
        currency: target.currency,
        amount: amountDecimal,
        description,
      });

      await client.query('COMMIT');
      return funded;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }

  public async getAccountStatement(input: GetAccountStatementInput): Promise<{
    account: AccountDto;
    entries: StatementEntryDto[];
    nextCursor: string | null;
  }> {
    const limit = input.limit ?? 50;

    const acctRes = await this.db.query<AccountRow>(
      `SELECT id, owner_name, account_type, currency, balance, created_at
       FROM accounts
       WHERE id = $1`,
      [input.accountId],
    );
    const acctRow = acctRes.rows[0];
    if (!acctRow) {
      throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Account not found', {
        accountId: input.accountId,
      });
    }

    const fetchLimit = limit + 1;
    const rowsRes = input.cursor
      ? await this.db.query<StatementJoinRow>(
          `SELECT le.id, le.transaction_id, le.account_id, le.direction, le.amount, le.created_at,
                  t.tx_type, t.status, t.currency, t.description
           FROM ledger_entries le
           JOIN transactions t ON t.id = le.transaction_id
           WHERE le.account_id = $1 AND le.id < $2
           ORDER BY le.id DESC
           LIMIT $3`,
          [input.accountId, input.cursor, fetchLimit],
        )
      : await this.db.query<StatementJoinRow>(
          `SELECT le.id, le.transaction_id, le.account_id, le.direction, le.amount, le.created_at,
                  t.tx_type, t.status, t.currency, t.description
           FROM ledger_entries le
           JOIN transactions t ON t.id = le.transaction_id
           WHERE le.account_id = $1
           ORDER BY le.id DESC
           LIMIT $2`,
          [input.accountId, fetchLimit],
        );

    const hasMore = rowsRes.rows.length > limit;
    const sliced = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;

    const entries: StatementEntryDto[] = sliced.map((r) => ({
      ...toLedgerEntryDto(r),
      txType: r.tx_type,
      status: r.status,
      currency: r.currency,
      description: r.description,
    }));

    const nextCursor = hasMore && entries.length > 0 ? entries[entries.length - 1].id : null;

    return {
      account: toAccountDto(acctRow),
      entries,
      nextCursor,
    };
  }

  public async executeTransfer(
    input: ExecuteTransferInput,
  ): Promise<IdempotentExecutionResult<TransferResultDto>> {
    if (input.fromAccountId === input.toAccountId) {
      throw new AppError(
        400,
        'SELF_TRANSFER_FORBIDDEN',
        'Source and destination accounts must be distinct',
      );
    }

    const amountDecimal = parsePositiveAmount(input.amount);
    const amountStr = formatAmount4(amountDecimal);
    const currency = input.currency.toUpperCase();
    const description = input.description?.trim() ? input.description.trim() : null;

    const requestHash = computeTransferRequestHash({
      fromAccountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      amount: amountStr,
      currency,
      description,
    });

    const claim = await claimIdempotencyKey(this.db, {
      key: input.idempotencyKey,
      requestHash,
    });

    if (claim.action === 'REPLAY') {
      return {
        replayed: true,
        statusCode: claim.responseCode,
        body: claim.responseBody as TransferResultDto,
      };
    }

    let capturedError: unknown = null;
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      const sortedIds = [input.fromAccountId, input.toAccountId].sort();
      const lockedRes = await client.query<AccountRow>(
        `SELECT id, owner_name, account_type, currency, balance, created_at
         FROM accounts
         WHERE id IN ($1, $2)
         ORDER BY id ASC
         FOR UPDATE`,
        sortedIds,
      );

      const fromAcct = lockedRes.rows.find((r) => r.id === input.fromAccountId);
      const toAcct = lockedRes.rows.find((r) => r.id === input.toAccountId);

      if (!fromAcct || !toAcct) {
        throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'One or both accounts were not found', {
          fromAccountId: input.fromAccountId,
          toAccountId: input.toAccountId,
        });
      }

      if (fromAcct.account_type !== 'USER' || toAcct.account_type !== 'USER') {
        throw new AppError(
          403,
          'SYSTEM_ACCOUNT_OPERATION_FORBIDDEN',
          'SYSTEM_TREASURY accounts cannot participate in user transfers',
        );
      }

      if (fromAcct.currency !== currency || toAcct.currency !== currency) {
        throw new AppError(
          422,
          'CURRENCY_MISMATCH',
          'Transfer currency must match both source and destination account currencies',
          {
            currency,
            fromCurrency: fromAcct.currency,
            toCurrency: toAcct.currency,
          },
        );
      }

      const fromBalance = new Decimal(fromAcct.balance);
      const toBalance = new Decimal(toAcct.balance);

      if (fromBalance.lt(amountDecimal)) {
        throw new AppError(422, 'INSUFFICIENT_FUNDS', 'Source account has insufficient funds', {
          accountId: input.fromAccountId,
          balance: formatAmount4(fromBalance),
          requested: amountStr,
        });
      }

      const nextFromBalance = formatAmount4(fromBalance.minus(amountDecimal));
      const nextToBalance = formatAmount4(toBalance.plus(amountDecimal));

      const txInsert = await client.query<TransactionRow>(
        `INSERT INTO transactions (idempotency_key, tx_type, status, currency, amount, description)
         VALUES ($1, 'TRANSFER', 'POSTED', $2, $3, $4)
         RETURNING id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at`,
        [input.idempotencyKey, currency, amountStr, description],
      );
      const txDto = toTransactionDto(txInsert.rows[0]);

      const entriesInsert = await client.query<LedgerEntryRow>(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
         VALUES ($1, $2, 'DEBIT', $4), ($1, $3, 'CREDIT', $4)
         RETURNING id, transaction_id, account_id, direction, amount, created_at`,
        [txDto.id, input.fromAccountId, input.toAccountId, amountStr],
      );
      const entryDtos = entriesInsert.rows.map(toLedgerEntryDto);

      for (const row of lockedRes.rows) {
        const nextBalance = row.id === input.fromAccountId ? nextFromBalance : nextToBalance;
        await client.query(`UPDATE accounts SET balance = $2 WHERE id = $1`, [row.id, nextBalance]);
      }

      const outboxPayload = {
        eventType: 'payment.posted',
        transactionId: txDto.id,
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
        amount: amountStr,
        currency,
        description: txDto.description,
        occurredAt: txDto.createdAt,
      };

      const outboxInsert = await client.query<{ id: string | number }>(
        `INSERT INTO outbox_events (aggregate_id, event_type, payload)
         VALUES ($1, 'payment.posted', $2::jsonb)
         RETURNING id`,
        [txDto.id, JSON.stringify(outboxPayload)],
      );

      const responseBody: TransferResultDto = {
        transaction: txDto,
        entries: entryDtos,
        outboxEventId: String(outboxInsert.rows[0].id),
      };

      await completeIdempotencyInTx(client, {
        key: input.idempotencyKey,
        responseCode: 201,
        responseBody,
      });

      await client.query('COMMIT');
      return {
        replayed: false,
        statusCode: 201,
        body: responseBody,
      };
    } catch (err) {
      capturedError = err;
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      await client.release();
    }

    if (isAppError(capturedError) && capturedError.statusCode >= 400 && capturedError.statusCode < 500) {
      await persistIdempotentError(this.db, {
        key: input.idempotencyKey,
        responseCode: capturedError.statusCode,
        responseBody: capturedError.toJSON(),
      });
    } else {
      await failIdempotencyKey(this.db, input.idempotencyKey);
    }

    throw capturedError;
  }

  public async listTransactions(options?: {
    limit?: number;
    status?: TransactionStatus;
  }): Promise<TransactionDto[]> {
    const limit = options?.limit ?? 50;
    const res = options?.status
      ? await this.db.query<TransactionRow>(
          `SELECT id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at
           FROM transactions
           WHERE status = $1
           ORDER BY created_at DESC, id DESC
           LIMIT $2`,
          [options.status, limit],
        )
      : await this.db.query<TransactionRow>(
          `SELECT id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at
           FROM transactions
           ORDER BY created_at DESC, id DESC
           LIMIT $1`,
          [limit],
        );

    return res.rows.map(toTransactionDto);
  }

  public async reverseTransfer(
    input: ReverseTransferInput,
  ): Promise<IdempotentExecutionResult<ReversalResultDto>> {
    const reason = input.reason?.trim() ? input.reason.trim() : null;
    const requestHash = computeReverseRequestHash({
      transactionId: input.transactionId,
      reason,
    });

    const claim = await claimIdempotencyKey(this.db, {
      key: input.idempotencyKey,
      requestHash,
    });

    if (claim.action === 'REPLAY') {
      return {
        replayed: true,
        statusCode: claim.responseCode,
        body: claim.responseBody as ReversalResultDto,
      };
    }

    let capturedError: unknown = null;
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      const origRes = await client.query<TransactionRow>(
        `SELECT id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at
         FROM transactions
         WHERE id = $1
         FOR UPDATE`,
        [input.transactionId],
      );

      const original = origRes.rows[0];
      if (!original) {
        throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found', {
          transactionId: input.transactionId,
        });
      }

      if (original.tx_type !== 'TRANSFER') {
        throw new AppError(
          409,
          'REVERSAL_NOT_ALLOWED',
          'Only TRANSFER transactions can be reversed',
          { transactionId: input.transactionId, txType: original.tx_type },
        );
      }

      if (original.status === 'REVERSED') {
        throw new AppError(
          409,
          'ALREADY_REVERSED',
          'Transaction has already been reversed',
          { transactionId: input.transactionId },
        );
      }

      const origEntriesRes = await client.query<LedgerEntryRow>(
        `SELECT id, transaction_id, account_id, direction, amount, created_at
         FROM ledger_entries
         WHERE transaction_id = $1`,
        [original.id],
      );

      const debitEntry = origEntriesRes.rows.find((e) => e.direction === 'DEBIT');
      const creditEntry = origEntriesRes.rows.find((e) => e.direction === 'CREDIT');
      if (!debitEntry || !creditEntry) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Original transfer is missing ledger entries', {
          transactionId: original.id,
        });
      }

      const fromAccountId = debitEntry.account_id;
      const toAccountId = creditEntry.account_id;

      const sortedIds = [fromAccountId, toAccountId].sort();
      const lockedAccounts = await client.query<AccountRow>(
        `SELECT id, owner_name, account_type, currency, balance, created_at
         FROM accounts
         WHERE id IN ($1, $2)
         ORDER BY id ASC
         FOR UPDATE`,
        sortedIds,
      );

      const payerAcct = lockedAccounts.rows.find((a) => a.id === fromAccountId);
      const payeeAcct = lockedAccounts.rows.find((a) => a.id === toAccountId);
      if (!payerAcct || !payeeAcct) {
        throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Transfer accounts no longer exist');
      }

      const amountDecimal = new Decimal(original.amount);
      const amountStr = formatAmount4(amountDecimal);
      const payeeBalance = new Decimal(payeeAcct.balance);
      const payerBalance = new Decimal(payerAcct.balance);

      if (payeeBalance.lt(amountDecimal)) {
        throw new AppError(
          422,
          'INSUFFICIENT_FUNDS',
          'Payee account has insufficient balance to fund reversal',
          {
            accountId: toAccountId,
            balance: formatAmount4(payeeBalance),
            requested: amountStr,
          },
        );
      }

      const reversalDesc = reason ?? `Reversal of transaction ${original.id}`;
      const revTxRes = await client.query<TransactionRow>(
        `INSERT INTO transactions (idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id)
         VALUES ($1, 'REVERSAL', 'POSTED', $2, $3, $4, $5)
         RETURNING id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at`,
        [input.idempotencyKey, original.currency, amountStr, reversalDesc, original.id],
      );
      const reversalTxDto = toTransactionDto(revTxRes.rows[0]);

      const updatedOrigRes = await client.query<TransactionRow>(
        `UPDATE transactions
         SET status = 'REVERSED'
         WHERE id = $1
         RETURNING id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at`,
        [original.id],
      );
      const originalTxDto = toTransactionDto(updatedOrigRes.rows[0]);

      const revEntriesRes = await client.query<LedgerEntryRow>(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
         VALUES ($1, $2, 'DEBIT', $4), ($1, $3, 'CREDIT', $4)
         RETURNING id, transaction_id, account_id, direction, amount, created_at`,
        [reversalTxDto.id, toAccountId, fromAccountId, amountStr],
      );
      const entryDtos = revEntriesRes.rows.map(toLedgerEntryDto);

      const nextPayeeBalance = formatAmount4(payeeBalance.minus(amountDecimal));
      const nextPayerBalance = formatAmount4(payerBalance.plus(amountDecimal));

      for (const row of lockedAccounts.rows) {
        const nextBalance = row.id === toAccountId ? nextPayeeBalance : nextPayerBalance;
        await client.query(`UPDATE accounts SET balance = $2 WHERE id = $1`, [row.id, nextBalance]);
      }

      const outboxPayload = {
        eventType: 'payment.reversed',
        reversalTransactionId: reversalTxDto.id,
        originalTransactionId: originalTxDto.id,
        fromAccountId: toAccountId,
        toAccountId: fromAccountId,
        amount: amountStr,
        currency: original.currency,
        reason,
        occurredAt: reversalTxDto.createdAt,
      };

      const outboxInsert = await client.query<{ id: string | number }>(
        `INSERT INTO outbox_events (aggregate_id, event_type, payload)
         VALUES ($1, 'payment.reversed', $2::jsonb)
         RETURNING id`,
        [reversalTxDto.id, JSON.stringify(outboxPayload)],
      );

      const responseBody: ReversalResultDto = {
        reversalTransaction: reversalTxDto,
        originalTransaction: originalTxDto,
        entries: entryDtos,
        outboxEventId: String(outboxInsert.rows[0].id),
      };

      await completeIdempotencyInTx(client, {
        key: input.idempotencyKey,
        responseCode: 201,
        responseBody,
      });

      await client.query('COMMIT');
      return {
        replayed: false,
        statusCode: 201,
        body: responseBody,
      };
    } catch (err) {
      capturedError = err;
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      await client.release();
    }

    if (isAppError(capturedError) && capturedError.statusCode >= 400 && capturedError.statusCode < 500) {
      await persistIdempotentError(this.db, {
        key: input.idempotencyKey,
        responseCode: capturedError.statusCode,
        responseBody: capturedError.toJSON(),
      });
    } else {
      await failIdempotencyKey(this.db, input.idempotencyKey);
    }

    throw capturedError;
  }

  public async resolveDispute(input: {
    transactionId: string;
    action: 'DENY';
  }): Promise<TransactionDto> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      const txRes = await client.query<TransactionRow>(
        `SELECT id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at
         FROM transactions
         WHERE id = $1
         FOR UPDATE`,
        [input.transactionId],
      );

      const tx = txRes.rows[0];
      if (!tx) {
        throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found', {
          transactionId: input.transactionId,
        });
      }

      if (tx.status !== 'DISPUTED') {
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          `Cannot resolve dispute from status ${tx.status}; expected DISPUTED`,
          { transactionId: input.transactionId, currentStatus: tx.status },
        );
      }

      const updated = await client.query<TransactionRow>(
        `UPDATE transactions
         SET status = 'POSTED'
         WHERE id = $1 AND status = 'DISPUTED'
         RETURNING id, idempotency_key, tx_type, status, currency, amount, description, reversed_transaction_id, created_at`,
        [input.transactionId],
      );

      await client.query('COMMIT');
      return toTransactionDto(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }

  public async getInvariantMetrics(): Promise<InvariantMetricsDto> {
    const [
      negRes,
      unbalRes,
      currRes,
      reconRes,
      ledgerZeroRes,
      acctSumsRes,
      acctCountRes,
      txCountRes,
      entryCountRes,
      outboxCountsRes,
    ] = await Promise.all([
      this.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM accounts WHERE account_type = 'USER' AND balance < 0`,
      ),
      this.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM transactions t
         LEFT JOIN ledger_entries le ON le.transaction_id = t.id
         GROUP BY t.id, t.amount
         HAVING COUNT(le.id) FILTER (WHERE le.direction = 'DEBIT') < 1
             OR COUNT(le.id) FILTER (WHERE le.direction = 'CREDIT') < 1
             OR COALESCE(SUM(le.amount) FILTER (WHERE le.direction = 'DEBIT'), 0) <> COALESCE(SUM(le.amount) FILTER (WHERE le.direction = 'CREDIT'), 0)
             OR COALESCE(SUM(le.amount) FILTER (WHERE le.direction = 'DEBIT'), 0) <> t.amount`,
      ),
      this.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM ledger_entries le
         JOIN accounts a ON a.id = le.account_id
         JOIN transactions t ON t.id = le.transaction_id
         WHERE a.currency <> t.currency`,
      ),
      this.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM accounts a
         WHERE a.balance <> COALESCE((
           SELECT SUM(CASE WHEN le.direction = 'CREDIT' THEN le.amount ELSE -le.amount END)
           FROM ledger_entries le
           WHERE le.account_id = a.id
         ), 0)`,
      ),
      this.db.query<{ net: string }>(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END), 0)::text AS net
         FROM ledger_entries`,
      ),
      this.db.query<{ currency: string; account_type: AccountType; total: string }>(
        `SELECT currency, account_type, COALESCE(SUM(balance), 0)::text AS total
         FROM accounts
         GROUP BY currency, account_type`,
      ),
      this.db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM accounts`),
      this.db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM transactions`),
      this.db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM ledger_entries`),
      this.db.query<{ status: string; cnt: number }>(
        `SELECT status, COUNT(*)::int AS cnt FROM outbox_events GROUP BY status`,
      ),
    ]);

    const totalUserBalanceByCurrency: Record<string, string> = {};
    const systemTreasuryBalanceByCurrency: Record<string, string> = {};

    for (const row of acctSumsRes.rows) {
      const formatted = formatAmount4(row.total);
      if (row.account_type === 'USER') {
        totalUserBalanceByCurrency[row.currency] = formatted;
      } else {
        systemTreasuryBalanceByCurrency[row.currency] = formatted;
      }
    }

    const allCurrencies = new Set([
      ...Object.keys(totalUserBalanceByCurrency),
      ...Object.keys(systemTreasuryBalanceByCurrency),
    ]);
    let allCurrenciesSumZero = true;
    for (const ccy of allCurrencies) {
      const userBal = new Decimal(totalUserBalanceByCurrency[ccy] ?? '0');
      const sysBal = new Decimal(systemTreasuryBalanceByCurrency[ccy] ?? '0');
      if (!userBal.plus(sysBal).eq(0)) {
        allCurrenciesSumZero = false;
      }
    }

    const unbalancedTransactions = unbalRes.rows.length;
    const negativeUserAccounts = Number(negRes.rows[0]?.cnt ?? 0);
    const currencyMismatches = Number(currRes.rows[0]?.cnt ?? 0);
    const mismatchedAccountBalances = Number(reconRes.rows[0]?.cnt ?? 0);
    const globalLedgerNet = new Decimal(ledgerZeroRes.rows[0]?.net ?? '0');

    const zeroSumBalanced =
      unbalancedTransactions === 0 && globalLedgerNet.eq(0) && allCurrenciesSumZero;

    let outboxPending = 0;
    let outboxDelivered = 0;
    let outboxDeadLetter = 0;
    for (const row of outboxCountsRes.rows) {
      if (row.status === 'PENDING') outboxPending = Number(row.cnt);
      else if (row.status === 'DELIVERED') outboxDelivered = Number(row.cnt);
      else if (row.status === 'DEAD_LETTER') outboxDeadLetter = Number(row.cnt);
    }

    return {
      zeroSumBalanced,
      ledgerMatchesAccountBalances: mismatchedAccountBalances === 0,
      negativeUserAccounts,
      unbalancedTransactions,
      currencyMismatches,
      totalUserBalanceByCurrency,
      systemTreasuryBalanceByCurrency,
      counts: {
        accounts: Number(acctCountRes.rows[0]?.cnt ?? 0),
        transactions: Number(txCountRes.rows[0]?.cnt ?? 0),
        ledgerEntries: Number(entryCountRes.rows[0]?.cnt ?? 0),
        outboxPending,
        outboxDelivered,
        outboxDeadLetter,
      },
    };
  }
}

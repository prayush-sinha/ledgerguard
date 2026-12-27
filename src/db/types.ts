export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface PoolClientLike {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  release(): Promise<void> | void;
}

export interface DbClient {
  readonly mode: 'pglite' | 'postgres';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  connect(): Promise<PoolClientLike>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export interface DbClientOptions {
  databaseUrl?: string;
  pgliteDataDir?: string;
}

export type AccountType = 'USER' | 'SYSTEM_TREASURY';
export type TransactionType = 'TRANSFER' | 'FUNDING' | 'REVERSAL';
export type TransactionStatus = 'POSTED' | 'REVERSED' | 'DISPUTED';
export type LedgerDirection = 'DEBIT' | 'CREDIT';
export type IdempotencyStatus = 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
export type OutboxStatus = 'PENDING' | 'DELIVERED' | 'DEAD_LETTER';
export type DisputeRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';
export type DisputeRecommendedAction =
  | 'AUTO_APPROVE_REFUND'
  | 'HOLD_FOR_MANUAL_REVIEW'
  | 'DENY_DISPUTE';
export type DisputeAnalysisSource = 'claude' | 'deterministic_fallback';

export interface AccountRow {
  id: string;
  owner_name: string;
  account_type: AccountType;
  currency: string;
  balance: string;
  created_at: Date | string;
}

export interface TransactionRow {
  id: string;
  idempotency_key: string;
  tx_type: TransactionType;
  status: TransactionStatus;
  currency: string;
  amount: string;
  description: string | null;
  reversed_transaction_id: string | null;
  created_at: Date | string;
}

export interface LedgerEntryRow {
  id: string | number;
  transaction_id: string;
  account_id: string;
  direction: LedgerDirection;
  amount: string;
  created_at: Date | string;
}

export interface IdempotencyKeyRow {
  key: string;
  request_hash: string;
  status: IdempotencyStatus;
  response_code: number | null;
  response_body: unknown;
  locked_until: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface OutboxEventRow {
  id: string | number;
  aggregate_id: string;
  event_type: string;
  payload: unknown;
  status: OutboxStatus;
  attempts: number;
  last_error: string | null;
  next_retry_at: Date | string;
  delivered_at: Date | string | null;
  created_at: Date | string;
}

export interface DisputeAnalysisRow {
  id: string;
  transaction_id: string;
  reason: string;
  risk_score: number;
  risk_level: DisputeRiskLevel;
  recommended_action: DisputeRecommendedAction;
  evidence_factors: string[];
  customer_explanation: string;
  signals: Record<string, unknown>;
  source: DisputeAnalysisSource;
  created_at: Date | string;
}

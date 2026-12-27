CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_name   TEXT NOT NULL,
    account_type TEXT NOT NULL DEFAULT 'USER' CHECK (account_type IN ('USER', 'SYSTEM_TREASURY')),
    currency     CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
    balance      NUMERIC(20, 4) NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_user_balance_non_negative CHECK (account_type = 'SYSTEM_TREASURY' OR balance >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_system_treasury_currency
    ON accounts (currency) WHERE account_type = 'SYSTEM_TREASURY';

CREATE TABLE IF NOT EXISTS transactions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key         TEXT UNIQUE NOT NULL,
    tx_type                 TEXT NOT NULL DEFAULT 'TRANSFER' CHECK (tx_type IN ('TRANSFER', 'FUNDING', 'REVERSAL')),
    status                  TEXT NOT NULL CHECK (status IN ('POSTED', 'REVERSED', 'DISPUTED')),
    currency                CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    amount                  NUMERIC(20, 4) NOT NULL CHECK (amount > 0),
    description             TEXT,
    reversed_transaction_id UUID UNIQUE REFERENCES transactions(id),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_reversal_reference CHECK ((tx_type = 'REVERSAL') = (reversed_transaction_id IS NOT NULL)),
    CONSTRAINT chk_reversal_not_self CHECK (reversed_transaction_id <> id)
);

CREATE TABLE IF NOT EXISTS ledger_entries (
    id             BIGSERIAL PRIMARY KEY,
    transaction_id UUID NOT NULL REFERENCES transactions(id),
    account_id     UUID NOT NULL REFERENCES accounts(id),
    direction      TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount         NUMERIC(20, 4) NOT NULL CHECK (amount > 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_account_created
    ON ledger_entries (account_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_ledger_tx_id
    ON ledger_entries (transaction_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    key           TEXT PRIMARY KEY,
    request_hash  TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
    response_code INTEGER,
    response_body JSONB,
    locked_until  TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 seconds'),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
    id            BIGSERIAL PRIMARY KEY,
    aggregate_id  UUID NOT NULL,
    event_type    TEXT NOT NULL,
    payload       JSONB NOT NULL,
    status        TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD_LETTER')),
    attempts      INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    delivered_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
    ON outbox_events (next_retry_at ASC, id ASC) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS dispute_analyses (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id       UUID NOT NULL REFERENCES transactions(id),
    reason               TEXT NOT NULL,
    risk_score           INTEGER NOT NULL CHECK (risk_score >= 0 AND risk_score <= 100),
    risk_level           TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH')),
    recommended_action   TEXT NOT NULL CHECK (recommended_action IN ('AUTO_APPROVE_REFUND', 'HOLD_FOR_MANUAL_REVIEW', 'DENY_DISPUTE')),
    evidence_factors     JSONB NOT NULL,
    customer_explanation TEXT NOT NULL,
    signals              JSONB NOT NULL,
    source               TEXT NOT NULL CHECK (source IN ('claude', 'deterministic_fallback')),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_disputes_tx_created
    ON dispute_analyses (transaction_id, created_at DESC);

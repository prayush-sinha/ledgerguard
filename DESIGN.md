# LedgerGuard — High-Level & Low-Level Design (`DESIGN.md`)

**Scope:** Idempotent double-entry payment ledger, `SYSTEM_TREASURY` funding, deadlock-free transfer & reversal engine, transactional outbox webhook worker, and AI dispute-triage service.  
**Runtime Stack:** Node.js 24, TypeScript (`NodeNext` ESM), Express 5, PostgreSQL 16 (`pg.Pool` when `DATABASE_URL` is set) / `@electric-sql/pglite` (embedded PostgreSQL WASM default), `decimal.js`, Zod v4, `@anthropic-ai/sdk`, Vitest.

---

## 1. Goals & Non-Goals

### Goals
* **Zero lost or fabricated money:** Every committed transaction (`FUNDING`, `TRANSFER`, `REVERSAL`) is balanced (`SUM(DEBIT) == SUM(CREDIT) == transactions.amount`), stored in exact `NUMERIC(20, 4)`, and append-only.
* **Strict double-entry funding:** `USER` accounts obey `balance >= 0`; funds enter the ledger solely through balanced `FUNDING` double-entry transactions against a per-currency `SYSTEM_TREASURY` contra-account, keeping global `SUM(accounts.balance) == 0.0000` per currency.
* **Safe retries:** Duplicate `POST /api/transfers` and `POST /api/transfers/:id/reverse` calls carrying the same `Idempotency-Key` never apply a double debit/credit, even under concurrent retry storms or process crashes.
* **Deadlock-free concurrency:** Simultaneous bidirectional (`A -> B` and `B -> A`) and cyclic transfers acquire row locks in strict lexicographic UUID order (`ORDER BY id ASC FOR UPDATE`), eliminating circular wait.
* **Reliable async notifications:** Outgoing merchant webhooks are committed atomically in `outbox_events` and delivered outside DB locks via `FOR UPDATE SKIP LOCKED`, HMAC-SHA256 signing, exponential backoff, and Dead-Letter Queue (DLQ) visibility.
* **Graceful AI degradation:** Dispute triage computes deterministic SQL velocity signals before any external call and degrades seamlessly to a deterministic rule-based scorer when `ANTHROPIC_API_KEY` is absent or Claude fails/times out.

### Non-Goals (v1)
* Multi-currency FX conversion inside a single transaction (transfers require matching 3-letter ISO currencies).
* Multi-region active-active sharding (single PostgreSQL primary or embedded PGlite instance).
* External card-network / UPI rails (modeled via `SYSTEM_TREASURY` contra-accounts and the built-in HMAC-verified demo webhook receiver).

---

## 2. System Architecture

```mermaid
flowchart LR
    UI["Zero-Build Ops Console\n(public/index.html + app.js)"] -->|"REST JSON + Idempotency-Key"| API["Express 5 REST API\n(src/app.ts)"]
    API --> VAL["Zod v4 Validation &\nCanonical SHA-256 Hash"]
    VAL --> IDEM["Idempotency Service\n(30s Lease + 4xx Cache)"]
    IDEM --> LEDGER["Ledger Service\n(Ordered SELECT FOR UPDATE)"]
    LEDGER --> DB["Dual DbClient\n(PGlite Mutex / pg.Pool)"]
    DB --> PG[("PostgreSQL Engine\naccounts · transactions · ledger_entries\nidempotency_keys · outbox_events · dispute_analyses")]
    PG -.->|"Triggers: Immutable, Currency,\nDeferred Zero-Sum, State Machine"| PG
    PG --> WORKER["Outbox Worker\n(FOR UPDATE SKIP LOCKED)"]
    WORKER -->|"HMAC-SHA256 + Exp Backoff\nOutside DB Locks"| MERCH["Merchant Webhook Receiver\n(POST /api/demo-receiver)"]
    PG --> AI["AI Dispute Triage Service\n(SQL Velocity + Claude + Fallback)"]
    AI --> UI
```

---

## 3. Core Financial Invariants

| # | Invariant | Enforcement Layer |
| :-: | :--- | :--- |
| **1** | `accounts.balance >= 0` for all `USER` accounts; `SYSTEM_TREASURY` acts as the sole contra-account | `chk_user_balance_non_negative`, `idx_accounts_system_treasury_currency`, `decimal.js` checks (`422 INSUFFICIENT_FUNDS`, `403 SYSTEM_ACCOUNT_OPERATION_FORBIDDEN`) |
| **2** | `amount > 0` and max 4 decimal places; zero IEEE-754 floats | `decimal.js` (`ROUND_HALF_UP`, <= 16 integer digits, <= 4 decimals), `NUMERIC(20, 4)`, `CHECK (amount > 0)` |
| **3** | `ledger_entries` is strictly append-only (no `UPDATE`, `DELETE`, `TRUNCATE`) | PL/pgSQL triggers `trg_ledger_immutable` & `trg_ledger_no_truncate` |
| **4** | Every committed transaction has `>= 1 DEBIT`, `>= 1 CREDIT`, `SUM(DEBIT) == SUM(CREDIT) == transactions.amount` | Deferred constraint triggers `trg_ledger_balanced_entry` & `trg_ledger_balanced_tx` (`DEFERRABLE INITIALLY DEFERRED`) |
| **5** | Every ledger entry's account currency matches its parent transaction currency | PL/pgSQL trigger `trg_ledger_currency_match` (preserving `23503` FK errors when IDs do not exist) |
| **6** | Corrections happen only via compensating reversal transactions (at most once per original `TRANSFER`) | `transactions.reversed_transaction_id UNIQUE`, `chk_reversal_reference`, `chk_reversal_not_self`, `trg_transactions_transition` |
| **7** | Zero deadlocks across concurrent conflicting transfers and reversals | Lexicographic `ORDER BY id ASC FOR UPDATE`; reversals lock `transactions(id)` then `accounts(id ASC)` |
| **8** | Zero dual-write loss between DB commit and webhook delivery | `outbox_events` inserted in the exact same `BEGIN ... COMMIT` block as `ledger_entries` |

> **Why balances are updated explicitly rather than by a ledger trigger:** Updating `accounts.balance` from an `AFTER INSERT ON ledger_entries` trigger would acquire row locks in journal insert order, recreating `A -> B` vs `B -> A` deadlocks. Acquiring sorted locks first in `ledgerService.ts` keeps lock acquisition strictly ordered and explicit.

---

## 4. Dual `DbClient` Architecture (`src/db/client.ts`)

LedgerGuard exposes a unified `DbClient` / `PoolClientLike` interface backed by two interchangeable drivers:

1. **Embedded `@electric-sql/pglite` (Default when `DATABASE_URL` is empty):**
   * Runs real PostgreSQL 16 SQL, PL/pgSQL triggers, `DEFERRABLE INITIALLY DEFERRED` constraint triggers, and `FOR UPDATE SKIP LOCKED` in-process with zero external setup (`memory://` in tests or `./data/pglite` for local persistence).
   * Because PGlite operates over a single WASM PostgreSQL connection, `DbClient` coordinates `query()`, `exec()`, and `connect()` with a **FIFO async mutex**.
   * **Aborted-Transaction (`25P02`) Guard:** `connect()` tracks `inTransaction` across `BEGIN`/`COMMIT`/`ROLLBACK`. If a query throws inside an open transaction and the caller releases the connection without rolling back, `release()` executes a best-effort `ROLLBACK` *before* releasing the mutex so subsequent callers never inherit an aborted `25P02` session.
2. **PostgreSQL 16 `pg.Pool` (Activated when `DATABASE_URL` is non-empty):**
   * Uses `pg.Pool({ max: 20, connectionTimeoutMillis: 5000 })` for true multi-session parallel row-lock contention (`ORDER BY id ASC FOR UPDATE`) in production or CI against live PostgreSQL.

---

## 5. Deadlock-Free Concurrency Proof

Let a transfer involve two distinct user accounts $u, v \in \text{UUID}$ with $u \neq v$:

1. Define a strict total order $\prec$ on UUIDs (standard lexicographic ASCII ascending).
2. Every transfer acquires locks in one atomic statement before reading balances or writing rows:
   ```sql
   SELECT id, owner_name, account_type, currency, balance, created_at
   FROM accounts
   WHERE id IN ($1, $2)
   ORDER BY id ASC
   FOR UPDATE;
   ```
3. Assume for contradiction that a deadlock wait-for cycle exists: $T_1 \to T_2 \to \dots \to T_k \to T_1$. Then $T_i$ holds a lock on account $a_i$ and waits for account $a_{i+1}$, implying $a_1 \prec a_2 \prec \dots \prec a_k \prec a_1$, which violates irreflexivity of a strict total order.
4. **Reversal Lock Hierarchy:** Reversals always lock `transactions(id) FOR UPDATE` first, read the original `ledger_entries` account IDs, and then lock `accounts` via `ORDER BY id ASC FOR UPDATE`. Transfers never lock `transactions` rows first, so `transactions -> accounts` forms an acyclic lock DAG.
5. **Critical Section Discipline:** Zero HTTP calls, webhook sends, or AI API requests ever execute inside `BEGIN ... COMMIT`.

---

## 6. Idempotency, Reversal & Outbox Protocols (LLD)

### Idempotency Lifecycle (`POST /api/transfers`, `POST /api/transfers/:id/reverse`)
1. Extract and validate non-empty `Idempotency-Key` (`1..255` chars after trim).
2. Compute canonical SHA-256 `request_hash` over recursively key-sorted `{ endpoint, payload }` with amounts formatted via `Decimal.toFixed(4)`.
3. Claim via `INSERT INTO idempotency_keys (key, request_hash, status, locked_until) VALUES ($1, $2, 'IN_PROGRESS', NOW() + INTERVAL '30 seconds') ON CONFLICT (key) DO NOTHING`.
4. On conflict:
   * `request_hash` differs -> `409 IDEMPOTENCY_KEY_REUSE_MISMATCH`.
   * `status = 'COMPLETED'` -> replay stored `response_code` and `response_body` with `X-Idempotent-Replay: true`.
   * `status = 'IN_PROGRESS'` and `locked_until > NOW()` -> `409 REQUEST_IN_FLIGHT_RETRY_LATER`.
   * `status = 'FAILED'` or expired `locked_until <= NOW()` -> conditional atomic `UPDATE ... RETURNING key` reclaims the lease (0 rows -> `409 REQUEST_IN_FLIGHT_RETRY_LATER`).
5. **Outcome Persistence:**
   * `201 Created`: `idempotency_keys` is marked `COMPLETED` inside the *same* `BEGIN ... COMMIT` as the transfer/reversal.
   * Deterministic `4xx` domain rejection (`ACCOUNT_NOT_FOUND`, `SYSTEM_ACCOUNT_OPERATION_FORBIDDEN`, `CURRENCY_MISMATCH`, `INSUFFICIENT_FUNDS`, `ALREADY_REVERSED`, `REVERSAL_NOT_ALLOWED`): `ROLLBACK` the ledger transaction, then persist `COMPLETED` with the `4xx` code/body so replays return the identical error.
   * Unexpected `5xx` error: `ROLLBACK` and best-effort mark `FAILED` so retries can recover immediately.

### Transaction State Machine
```mermaid
stateDiagram-v2
    [*] --> POSTED : Atomic transfer / funding commit
    POSTED --> DISPUTED : Dispute analysis opened
    DISPUTED --> POSTED : Dispute denied (POST /api/disputes/:txId/resolve)
    POSTED --> REVERSED : Compensating reversal posted
    DISPUTED --> REVERSED : Refund approved via reversal
    REVERSED --> [*]
```

### Outbox Delivery Contract (`outboxWorker.ts`)
1. **Claim (short tx):** `UPDATE outbox_events SET next_retry_at = NOW() + INTERVAL '60 seconds' WHERE id IN (SELECT id FROM outbox_events WHERE status = 'PENDING' AND next_retry_at <= NOW() ORDER BY id ASC LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING ...`
2. **Dispatch (no DB lock held):** HTTP `POST` with `AbortSignal.timeout(webhookTimeoutMs)` (default `5000` ms), `X-LedgerGuard-Signature: sha256=<HMAC-SHA256>`, and `X-Outbox-Event-Id: <id>`.
3. **Acknowledge (`WHERE id = $1 AND status = 'PENDING'`):**
   * `2xx` -> `status = 'DELIVERED'`, `delivered_at = NOW()`.
   * Failure with `attempts + 1 < 5` -> exponential backoff `[1, 4, 16, 64] * outboxBaseBackoffMs` (`2s, 8s, 32s, 128s` at default `2000` ms).
   * Failure on 5th attempt -> `status = 'DEAD_LETTER'`, inspectable and manually re-queueable via `POST /api/outbox/:id/retry`.

---

## 7. AI Dispute Triage (`disputeAiService.ts`)

1. **Eligibility & Signals (Read-only SQL):** Rejects missing tx (`404`), non-`TRANSFER` tx (`409 DISPUTE_NOT_ALLOWED`), and `REVERSED` tx (`409 CANNOT_DISPUTE_REVERSED_TX`). Computes payer (`DEBIT`) signals: `amount`, `accountAgeHours`, `txCount24h`, `volume24h`, `historicalAvgAmount`, `amountToAvgRatio`, `repeatedCounterpartyCount`, `priorDisputeOrReversalCount`, `disputeReason`.
2. **Model Invocation (Outside DB Locks):** Calls `@anthropic-ai/sdk` with `AbortSignal.timeout(8000)` when `ANTHROPIC_API_KEY` is configured and validates response against `DisputeAnalysisSchema` (Zod). Falls back cleanly to `scoreDeterministicDispute(signals)` (`source: 'deterministic_fallback'`) whenever offline, timed out, or malformed.
3. **Concurrent-Safe Persistence:** Locks the transaction row (`SELECT * FROM transactions WHERE id = $1 FOR UPDATE`), re-verifies `status !== 'REVERSED'`, transitions `POSTED -> DISPUTED` if needed, and inserts an audit row in `dispute_analyses`.

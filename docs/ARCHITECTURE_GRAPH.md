# LedgerGuard — Architectural Knowledge Graph (`/graphify`)

This document captures LedgerGuard's structural knowledge graph natively: architectural communities, high-centrality god nodes, typed dependency/enforcement edges, and end-to-end invariant traceability across the API, domain services, PostgreSQL/PGlite schema, and verification suite.

---

## 1. System Topology & Communities

```mermaid
flowchart TB
    subgraph C1["Community 1: API Edge & Middleware"]
        APP["src/app.ts\nExpress 5 App Factory"]
        ERR["src/api/middleware/errorHandler.ts\nJSON + SyntaxError + 404"]
        R_ACC["src/api/routes/accounts.ts"]
        R_TX["src/api/routes/transfers.ts"]
        R_DSP["src/api/routes/disputes.ts"]
        R_WH["src/api/routes/webhooks.ts"]
        R_SYS["src/api/routes/system.ts"]
    end

    subgraph C2["Community 2: Core Ledger & Idempotency"]
        LEDGER["src/services/ledgerService.ts\n[GOD NODE]"]
        IDEM["src/services/idempotencyService.ts\n[GOD NODE]"]
        DEC["src/utils/decimal.ts\nExact NUMERIC(20,4)"]
        HASH["src/utils/hash.ts\nCanonical SHA-256 + HMAC"]
    end

    subgraph C3["Community 3: Async Outbox & Receiver"]
        OUTBOX["src/services/outboxWorker.ts\n[GOD NODE]"]
        RECV["POST /api/demo-receiver\ntimingSafeEqual HMAC"]
    end

    subgraph C4["Community 4: AI Dispute Triage"]
        AI["src/services/disputeAiService.ts\nZod + Claude + Rule Fallback"]
        SDK["@anthropic-ai/sdk"]
    end

    subgraph C5["Community 5: PostgreSQL / PGlite Invariant Layer"]
        DB["src/db/client.ts\nDual DbClient + FIFO Mutex\n[GOD NODE]"]
        M1["0001_init.sql\nTables & CHECK Constraints"]
        M2["0002_triggers.sql\nPL/pgSQL Triggers\n[GOD NODE]"]
    end

    subgraph C6["Community 6: Ops Console UI"]
        UI["public/index.html + app.js\nZero-build Ops Console"]
    end

    UI -->|CALLS| APP
    APP -->|ROUTES| R_ACC & R_TX & R_DSP & R_WH & R_SYS
    APP -->|GUARDED_BY| ERR

    R_ACC -->|CALLS| LEDGER
    R_TX -->|CALLS| LEDGER & IDEM
    R_DSP -->|CALLS| AI & LEDGER
    R_WH -->|CALLS| OUTBOX & RECV
    R_SYS -->|READS| DB

    LEDGER -->|USES| DEC & DB
    IDEM -->|USES| HASH & DB
    OUTBOX -->|USES| HASH & DB
    OUTBOX -->|DELIVERS_HTTP| RECV
    AI -->|READS_SIGNALS| DB
    AI -->|CALLS_OPTIONAL| SDK

    DB -->|APPLIES| M1 & M2
    M2 -->|ENFORCES_ON| M1
```

---

## 2. Communities & God Nodes

| Community | Modules | Role |
| :--- | :--- | :--- |
| **C1: API Edge** | `src/app.ts`, `src/server.ts`, `src/api/middleware/errorHandler.ts`, `src/api/routes/*.ts` | Boundary validation (Zod v4), `Idempotency-Key` extraction, raw-body capture for HMAC verification, uniform JSON error envelope. |
| **C2: Core Ledger & Idempotency** | `src/services/ledgerService.ts`, `src/services/idempotencyService.ts`, `src/utils/decimal.ts`, `src/utils/hash.ts` | Ordered `FOR UPDATE` locking, balanced double-entry posting, `SYSTEM_TREASURY` funding, compensating reversals, 30s lease idempotency. |
| **C3: Async Outbox** | `src/services/outboxWorker.ts`, `src/api/routes/webhooks.ts` | `FOR UPDATE SKIP LOCKED` claim lease, out-of-lock HTTP dispatch, exponential backoff, `DEAD_LETTER` escalation, HMAC receiver. |
| **C4: AI Dispute Triage** | `src/services/disputeAiService.ts` | Read-only SQL velocity feature extraction, Claude API call outside locks, Zod schema enforcement, deterministic fallback scorer. |
| **C5: Persistence & Invariants** | `src/db/client.ts`, `src/db/types.ts`, `src/db/migrations/0001_init.sql`, `0002_triggers.sql` | Dual `@electric-sql/pglite` / `pg.Pool` adapter, FIFO mutex + `25P02` cleanup, CHECK constraints, PL/pgSQL immutability & deferred balance triggers. |
| **C6: Ops Console** | `public/index.html`, `public/styles.css`, `public/app.js` | Interactive showcase: transfers, 50-way race simulator, retry storm simulator, outbox/DLQ inspector, AI triage, live invariants & graph explorer. |

### Identified God Nodes (Highest Structural Centrality)
1. **`src/db/client.ts` (`DbClient`)** — Single abstraction bridging embedded PGlite (with FIFO mutex + `25P02` rollback guard) and PostgreSQL 16 `pg.Pool`; depended on by every service and test.
2. **`src/db/migrations/0002_triggers.sql`** — Database-level safety net enforcing append-only immutability, currency parity, state-machine legality, and deferred zero-sum balance checks regardless of caller.
3. **`src/services/ledgerService.ts`** — Central orchestrator of `SYSTEM_TREASURY` funding, ordered `FOR UPDATE` transfers, compensating reversals, dispute resolution, and `outbox_events` emission.
4. **`src/services/idempotencyService.ts`** — Gatekeeper preventing double charges across concurrent retries, stale crashed workers, payload mismatches, and deterministic `4xx` replays.
5. **`src/services/outboxWorker.ts`** — Decouples ACID ledger commits from unreliable downstream HTTP endpoints using `FOR UPDATE SKIP LOCKED` and exponential backoff.

---

## 3. Typed Cross-Module Edges

| Source Node | Edge | Target Node | Confidence | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/transfers` | `CALLS` | `idempotencyService.claimOrReplay` | `EXTRACTED` | Claims `IN_PROGRESS` key with 30s `locked_until` before ledger tx. |
| `idempotencyService` | `HASHES_WITH` | `hash.computeTransferRequestHash` | `EXTRACTED` | Canonical key-sorted JSON over `{ endpoint, payload }` with `toFixed(4)` amount. |
| `ledgerService.transfer` | `LOCKS_ASC` | `accounts (ORDER BY id ASC FOR UPDATE)` | `EXTRACTED` | Total UUID order prevents circular wait across bidirectional transfers. |
| `ledgerService.transfer` | `EMITS_ATOMICALLY` | `outbox_events (payment.posted)` | `EXTRACTED` | Outbox insert commits in the same ACID transaction as `ledger_entries`. |
| `ledgerService.reverse` | `LOCKS_HIERARCHY` | `transactions(id) -> accounts(id ASC)` | `EXTRACTED` | Consistent lock hierarchy prevents reversal/transfer deadlocks. |
| `ledgerService.fund` | `PROVISIONS_LAZILY` | `accounts (SYSTEM_TREASURY)` | `EXTRACTED` | Partial unique index `idx_accounts_system_treasury_currency` keeps funding zero-sum. |
| `0002_triggers.sql` | `DEFERS_CHECK` | `assert_transaction_balanced` | `EXTRACTED` | `DEFERRABLE INITIALLY DEFERRED` verifies `SUM(DEBIT) == SUM(CREDIT) == tx.amount` at `COMMIT`. |
| `outboxWorker.processBatch` | `CLAIMS_WITH` | `FOR UPDATE SKIP LOCKED` | `EXTRACTED` | 60s `next_retry_at` claim lease runs without holding locks during HTTP `fetch`. |
| `outboxWorker.dispatch` | `SIGNS_WITH` | `hash.signWebhookPayload` | `EXTRACTED` | `X-LedgerGuard-Signature: sha256=<hex>` verified via `crypto.timingSafeEqual`. |
| `disputeAiService.analyze` | `FALLBACKS_TO` | `scoreDeterministicDispute` | `EXTRACTED` | Offline/timeout/malformed LLM responses degrade deterministically with `DisputeAnalysisSchema`. |
| `disputeAiService.analyze` | `GUARDS_CONCURRENT_REVERSAL` | `transactions WHERE id = $1 FOR UPDATE` | `EXTRACTED` | Re-checks `status !== 'REVERSED'` after AI call before marking `DISPUTED`. |

---

## 4. Eight-Invariant Traceability Matrix

| # | Financial Invariant | SQL / DB Enforcement | Service / App Enforcement | API & Audit Surface |
| :-: | :--- | :--- | :--- | :--- |
| **1** | Non-negative `USER` balances | `chk_user_balance_non_negative` | `ledgerService` `Decimal` balance check (`422 INSUFFICIENT_FUNDS`) | `GET /api/metrics/invariants` (`negativeUserAccounts === 0`) |
| **2** | Exact decimal precision (`NUMERIC(20,4)`) | `NUMERIC(20,4)` + `CHECK (amount > 0)` | `src/utils/decimal.ts` (`Decimal.ROUND_HALF_UP`, <= 4 decimals) | Rejects floats/invalid decimals with `400 VALIDATION_ERROR` |
| **3** | Append-only `ledger_entries` | `trg_ledger_immutable` + `trg_ledger_no_truncate` | No `UPDATE`/`DELETE` queries exist in services | Integration test `immutability.test.ts` |
| **4** | Zero-sum balanced transactions | `trg_ledger_balanced_entry` & `trg_ledger_balanced_tx` (`DEFERRABLE INITIALLY DEFERRED`) | Explicit paired `DEBIT` + `CREDIT` inserts per tx | `GET /api/metrics/invariants` (`zeroSumBalanced`, `unbalancedTransactions === 0`) |
| **5** | Currency parity | `trg_ledger_currency_match` | `ledgerService` validates `422 CURRENCY_MISMATCH` | `currencyMismatches === 0` in invariant audit |
| **6** | Compensating reversals & state machine | `reversed_transaction_id UNIQUE` + `chk_reversal_reference` + `trg_transactions_transition` | `ledgerService.reverseTransfer` & `resolveDispute` | `POST /api/transfers/:id/reverse`, `POST /api/disputes/:txId/resolve` |
| **7** | Deadlock-free concurrency | Row-level `FOR UPDATE` locks | Lexicographic `ORDER BY id ASC FOR UPDATE` | `tests/integration/concurrency.test.ts` (50-way bidirectional) |
| **8** | Zero dual-write webhook loss | `outbox_events` in same tx as `ledger_entries` | `outboxWorker` (`SKIP LOCKED`, `AND status = 'PENDING'` ack guard) | `GET /api/outbox`, `POST /api/outbox/process`, `POST /api/outbox/:id/retry` |

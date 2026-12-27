# LedgerGuard — Approach Comparison & Selected Showcase Strategy

**Workspace:** `ledgergaurd`  
**References Audited:**
1. **Case Study:** `03_PayPal_LedgerGuard_Case_Study.md` (*Case Study & Engineering Blueprint: LedgerGuard*)
2. **Existing Design Plan:** `gemini-code-1798302842686.md` (*LedgerGuard — High-Level & Low-Level Design (`DESIGN.md`)*)
3. **Repository Baseline:** Clean slate containing only the two specification documents (`node v24.19.0`, `npm 11.17.0`, no Docker or external PostgreSQL daemon required)

---

## 1. Side-by-Side Comparison: Case Study vs. Design Plan vs. Implemented Showcase

| Dimension | Case Study (`03_PayPal_LedgerGuard_Case_Study.md`) | Design Plan (`gemini-code-1798302842686.md`) | Selected Approach (Implemented Showcase) |
| :--- | :--- | :--- | :--- |
| **App & UI Stack** | Express or Next.js + React Ops Console; optional `pino` + Prometheus `/metrics` | Express REST API + React Ops Console | **Express 5 + TypeScript** REST API + **zero-build static HTML/CSS/vanilla JS Ops Console** (`public/`) served directly by Express |
| **Database & Driver** | PostgreSQL 16 + Drizzle or Prisma ORM + Docker Compose | PostgreSQL 16 + `pg.Pool({ max: 20 })` + raw SQL | **Raw parameterized SQL** via dual `DbClient` adapter: **`@electric-sql/pglite`** (embedded PostgreSQL WASM, zero-config default) + **`pg.Pool`** automatically when `DATABASE_URL` is set |
| **Financial Invariants** | Basic `trg_ledger_immutable` (`BEFORE UPDATE OR DELETE`), `CHECK (balance >= 0)`, `NUMERIC(20,4)` | 8 invariants: `trg_ledger_immutable`, `trg_ledger_no_truncate`, `DEFERRABLE INITIALLY DEFERRED` `trg_ledger_balanced`, `trg_ledger_currency_match`, `trg_transactions_transition`, `reversed_transaction_id UNIQUE`, explicit ordered `FOR UPDATE`, atomic outbox | **All 8 invariants from `DESIGN.md`**, plus a `SYSTEM_TREASURY` contra-account (`CHECK (account_type = 'SYSTEM_TREASURY' OR balance >= 0)`) so initial account funding is itself a balanced double-entry transaction (`SUM(DEBIT) == SUM(CREDIT)`) |
| **Idempotency** | `idempotency_keys` (`IN_PROGRESS` / `COMPLETED` / `FAILED`), SHA-256 hash, `X-Idempotent-Replay: true` | Adds **30s `locked_until` crash lease recovery**, canonical `Decimal.toFixed(4)` SHA-256 hash, and **`4xx` deterministic error caching** | **Full `DESIGN.md` contract**, scoping canonical hash over `{ endpoint, payload }` so cross-endpoint key reuse also returns `409 IDEMPOTENCY_KEY_REUSE_MISMATCH` |
| **Reversals & Disputes** | `REVERSED`/`DISPUTED` statuses in schema; reversal endpoint omitted from route list | Explicit `POST /api/transfers/:id/reverse` (flipped entries + `reversed_transaction_id`) and `POST /api/disputes/:txId/analyze` | **Both endpoints implemented** + `POST /api/disputes/:txId/resolve` (`DENY` returning `DISPUTED -> POSTED`) + persisted `dispute_analyses` audit table |
| **Outbox & Webhooks** | `FOR UPDATE SKIP LOCKED`, HMAC-SHA256, `2s/8s/32s` backoff, 5 attempts -> `DEAD_LETTER` | Adds 60s claim lease (`next_retry_at`), `X-Outbox-Event-Id`, `2s/8s/32s/128s` backoff, `delivered_at`, `last_error` | **Full `DESIGN.md` contract** + configurable `OUTBOX_BASE_BACKOFF_MS` (defaults to `2000`), `POST /api/outbox/process`, `POST /api/outbox/:id/retry`, and interactive `demo-receiver` failure simulator |
| **AI Dispute Triage** | `@anthropic-ai/sdk` + Zod `DisputeAnalysisSchema` + deterministic rule fallback | Same: SQL velocity metrics before AI call, never inside DB lock, Zod validation + deterministic fallback | **Exact `DisputeAnalysisSchema` contract** using `@anthropic-ai/sdk` when `ANTHROPIC_API_KEY` is present and deterministic rule-based scorer fallback offline/in CI |
| **Deployment / CI** | Dockerfile, `docker-compose.yml`, GitHub Actions CI, Vercel + Neon | Single PostgreSQL 16 primary | **Zero-external-dependency runnable showcase** (`npm install && npm test && npm start`); `DATABASE_URL` preserves drop-in PostgreSQL 16 / Neon portability |

---

## 2. Key Engineering Trade-Offs & Decisions

### 2.1 Minimalist Raw SQL vs. ORM + Next.js (`/ponytail`)
The Case Study suggested Next.js + Drizzle/Prisma + Docker Compose, whereas `gemini-code-1798302842686.md` intentionally drops the ORM so row-lock ordering (`ORDER BY id ASC FOR UPDATE`), `FOR UPDATE SKIP LOCKED`, and `DEFERRABLE INITIALLY DEFERRED` constraint triggers remain transparent in SQL. Adopting that minimalist approach removes ORM abstraction leaks and eliminates frontend build tooling in favor of a single TypeScript Express 5 service plus a clean static Ops Console in `public/`.

### 2.2 Double-Entry Purity with `SYSTEM_TREASURY`
Neither original specification defined how money enters a fresh `USER` account while simultaneously honoring `balance >= 0` and `SUM(DEBIT) == SUM(CREDIT)`. LedgerGuard introduces `account_type IN ('USER', 'SYSTEM_TREASURY')` with:
* `CHECK (account_type = 'SYSTEM_TREASURY' OR balance >= 0)`
* Partial unique index `idx_accounts_system_treasury_currency` ensuring one contra-account per currency.
* `POST /api/accounts` (with `initialBalance > 0`) and `POST /api/accounts/:id/fund` execute balanced `FUNDING` double-entry transactions (`DEBIT SYSTEM_TREASURY`, `CREDIT USER`), preserving strict zero-sum conservation (`SUM(accounts.balance) === 0.0000` per currency).

### 2.3 Concurrency Honesty: PGlite vs. PostgreSQL 16 (`/gravitas`)
`@electric-sql/pglite` executes real PostgreSQL 16 SQL, PL/pgSQL triggers, and deferred constraints inside a single in-process WASM connection. To prevent concurrent `Promise.all` operations from interleaving on one session, `src/db/client.ts` wraps `PGlite` in a FIFO async mutex with an aborted-transaction (`25P02`) `ROLLBACK` guard on `release()`. When `DATABASE_URL` is configured, `pg.Pool({ max: 20 })` activates automatically to exercise true multi-connection PostgreSQL row-lock contention (`ORDER BY id ASC FOR UPDATE`) across parallel sessions.

### 2.4 Workflow Alignment (`/graphify`, `/ponytail`, `/gravitas`)
* **`/graphify`:** Native architectural knowledge graph in `docs/ARCHITECTURE_GRAPH.md` and live `GET /api/architecture/graph`, tracing every invariant from HTTP route through service logic to SQL trigger.
* **`/ponytail`:** Lean, first-principles implementation with zero dead abstractions—only Express 5, `pg` / `pglite`, `decimal.js`, `zod`, and `@anthropic-ai/sdk`.
* **`/gravitas`:** Evidence-backed verification across unit tests, database trigger proofs, 50-way concurrent transfer stress runs, idempotency retry storms, outbox DLQ transitions, and live API E2E checks.

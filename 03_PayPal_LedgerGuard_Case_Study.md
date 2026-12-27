# Case Study & Engineering Blueprint: LedgerGuard
## Idempotent Double-Entry Payment Ledger & AI Dispute Engine — Tailored for PayPal (SWE)

**Target Role:** Software Engineer (PayPal, Bengaluru · Job ID `274924248126`)  
**Target Stack:** TypeScript, Node.js, Express / Next.js, React, PostgreSQL 16, Drizzle / Prisma ORM, `decimal.js`, Claude API (`@anthropic-ai/sdk`), Docker Compose, Vitest, GitHub Actions  
**Bonus Dual-Target Option:** Add `pino` trace logs + Prometheus `/metrics` (from AgentWatch) to cover **both PayPal AND Cisco** with one flagship project.  
**Build Window:** 6 Days  

---

## 1. Executive Case Study & Why This Wins PayPal

### The Real-World Engineering Problem
Payment systems fail catastrophically when built like ordinary CRUD apps: floating-point math leaks pennies, network retries trigger **double charges**, concurrent transfers cause **race conditions or deadlocks**, and webhook notifications get dropped if a server crashes right after committing a payment.

**LedgerGuard** is a fintech-grade payment ledger engineered around real payments invariants: **immutable double-entry accounting** in PostgreSQL (`SUM(debits) == SUM(credits)`), **`Idempotency-Key` middleware** preventing duplicate charges under retry storms, **deadlock-free ordered row locking (`SELECT ... FOR UPDATE`)**, a **transactional outbox** for guaranteed webhook delivery, and a **Claude AI Dispute & Anomaly Triage Engine** wrapped in a clean React Ops Console.

### JD Skill-to-Feature Alignment Matrix

| PayPal JD Keyword | How LedgerGuard Proves It |
| :--- | :--- |
| `hld` / `lld` / `design patterns` | Dedicated `DESIGN.md` covering state machine, Double-Entry, Idempotency, and Transactional Outbox patterns |
| `distributed systems` | Idempotent retries, ordered pessimistic locking (deadlock prevention), transactional outbox + webhook backoff |
| `sql` / `relational databases` | PostgreSQL `NUMERIC(20,4)`, immutability triggers, check constraints, serializable/row-locked transfers |
| `rest apis` / `node.js` / `react` | Full-stack TypeScript/Node.js REST API + React/Next.js Ops Console |
| `claude` / `ai` | Claude API (`@anthropic-ai/sdk`) dispute & velocity-anomaly triage with structured risk factors + fallback |
| `unit testing` / `integration testing` | Vitest suite including **50-concurrent-transfer race-condition & duplicate-retry stress tests** on live Postgres |
| `ci/cd` / `debugging` | GitHub Actions CI spinning up PostgreSQL 16 to run migrations, tests, typecheck, lint, and `npm audit` |

### Target Headline Metrics (For Your README & Interviews)
* **Accounting Integrity:** 100% balance conservation across **50 simultaneous conflicting transfers** (zero negative balances, zero deadlocks, zero lost updates)
* **Idempotency:** 100% duplicate suppression under concurrent retry storms (`Idempotency-Key` with payload-hash mismatch detection returning `409 Conflict`)
* **Delivery Guarantee:** At-least-once signed webhook delivery via Transactional Outbox with exponential backoff and Dead-Letter inspection

---

## 2. System Architecture

```mermaid
flowchart LR
    UI["React / Next.js Ops Console\n(Transfers, Retry Sim, Disputes)"] --> API["Payments REST API\n(Node.js + TypeScript)"]
    API --> IDEM["Idempotency Middleware\n(Idempotency-Key + Payload Hash)"]
    IDEM --> TX["Atomic Transfer Service\n(Ordered SELECT FOR UPDATE)"]
    TX --> DB[("PostgreSQL 16\naccounts, transactions,\nledger_entries, outbox_events")]
    DB -->|Immutability Triggers| DB
    DB --> WORKER["Outbox Webhook Worker\n(HMAC Signed + Exp Backoff)"]
    WORKER --> MERCH["Merchant Webhook Receiver\n(Demo Endpoint)"]
    DB --> AI["Claude Dispute & Anomaly Engine\n(@anthropic-ai/sdk + Zod)"]
    AI --> UI
```

---

## 3. Repository Structure & Tech Stack

```text
ledgerguard/
├── DESIGN.md                        # Crisp 1-page HLD/LLD: invariants, lock ordering, state machine
├── src/
│   ├── db/
│   │   ├── schema.ts                # Drizzle/Prisma schema: accounts, transactions, ledger_entries, idempotency_keys, outbox_events
│   │   └── migrations/
│   │       ├── 0001_init.sql
│   │       └── 0002_ledger_immutable_trigger.sql
│   ├── services/
│   │   ├── ledgerService.ts         # Atomic double-entry transfer + ordered FOR UPDATE lock
│   │   ├── idempotencyService.ts    # Key locking, payload-hash check, response caching
│   │   ├── outboxWorker.ts          # Polls pending outbox events (SKIP LOCKED), signs & sends webhooks
│   │   └── disputeAiService.ts      # Claude API anomaly/dispute triage + deterministic rule fallback
│   ├── api/
│   │   ├── routes/
│   │   │   ├── accounts.ts          # POST /api/accounts, GET /api/accounts/:id/statement
│   │   │   ├── transfers.ts         # POST /api/transfers (requires Idempotency-Key)
│   │   │   ├── disputes.ts          # POST /api/disputes/:txId/analyze
│   │   │   └── webhooks.ts          # GET /api/outbox, POST /api/demo-receiver
│   │   └── middleware/
│   │       ├── idempotency.ts
│   │       └── errorHandler.ts
│   └── app/                         # Next.js / React Ops Console (Transfer Sim, Stress Test Runner, Ledger View, AI Triage)
├── tests/
│   ├── unit/
│   │   ├── decimalMath.test.ts      # Exact currency rounding, zero-sum validation
│   │   └── disputeAi.test.ts        # Claude schema validation & fallback behavior
│   └── integration/
│       ├── concurrency.test.ts      # 50 parallel A->B & B->A transfers: asserts 0 deadlocks & exact balance sum
│       ├── idempotency.test.ts      # Simultaneous duplicate keys + mismatched payload -> 409
│       ├── immutability.test.ts     # Verifies DB trigger rejects UPDATE/DELETE on ledger_entries
│       └── outbox.test.ts           # Outbox atomicity + retry backoff + DLQ
├── Dockerfile
├── docker-compose.yml               # app + postgres:16 (+ optional prometheus/grafana)
├── .github/workflows/ci.yml
└── README.md
```

---

## 4. Database Schema & Core Financial Invariants

```sql
CREATE TABLE accounts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_name      TEXT NOT NULL,
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    balance         NUMERIC(20, 4) NOT NULL DEFAULT 0 CHECK (balance >= 0),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE transactions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key TEXT UNIQUE NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('POSTED', 'REVERSED', 'DISPUTED')),
    currency        CHAR(3) NOT NULL,
    amount          NUMERIC(20, 4) NOT NULL CHECK (amount > 0),
    description     TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only double-entry journal: every transaction creates 1 DEBIT and 1 CREDIT row
CREATE TABLE ledger_entries (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  UUID NOT NULL REFERENCES transactions(id),
    account_id      UUID NOT NULL REFERENCES accounts(id),
    direction       TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount          NUMERIC(20, 4) NOT NULL CHECK (amount > 0),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE idempotency_keys (
    key             TEXT PRIMARY KEY,
    request_hash    TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
    response_code   INTEGER,
    response_body   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE outbox_events (
    id              BIGSERIAL PRIMARY KEY,
    aggregate_id    UUID NOT NULL,
    event_type      TEXT NOT NULL,
    payload         JSONB NOT NULL,
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD_LETTER')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_retry_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutability Trigger: strictly forbid UPDATE or DELETE on ledger_entries
CREATE OR REPLACE FUNCTION prevent_ledger_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entries is append-only; post a reversal transaction instead';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_immutable
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
```

### Deadlock-Free Concurrency Protocol (`ledgerService.ts`)
When transferring from `fromAccountId` → `toAccountId`:
1. Reject if `fromAccountId === toAccountId` or `amount <= 0`.
2. Open a single PostgreSQL transaction (`BEGIN`).
3. **Sort the two UUIDs lexicographically** (`[firstId, secondId] = [fromId, toId].sort()`) and lock rows in deterministic order:
   ```sql
   SELECT id, balance, currency FROM accounts WHERE id IN ($1, $2) ORDER BY id ASC FOR UPDATE;
   ```
   *(Because every transaction acquires locks in the exact same ascending `id` order, circular wait is mathematically impossible → **zero deadlocks** even when A→B and B→A fire simultaneously!)*
4. Verify `currency` matches and `from.balance >= amount` using `decimal.js`.
5. Insert `transactions` row, insert **both** `DEBIT` and `CREDIT` rows into `ledger_entries`, update `accounts.balance`, and insert a `payment.posted` row into `outbox_events`—all inside the **same ACID commit**.

---

## 5. Idempotency & Outbox Contracts

### `POST /api/transfers`
* **Required Header:** `Idempotency-Key: <uuid>`
* **Request Body:** `{ "fromAccountId": "...", "toAccountId": "...", "amount": "1250.50", "currency": "INR", "description": "Order #491" }`
* **Idempotency Matrix:**
  * New key → Insert `IN_PROGRESS`, execute transfer, store `COMPLETED` + response JSON, return `201 Created`.
  * Existing `COMPLETED` key + **same** SHA-256 request hash → Return cached response with `X-Idempotent-Replay: true` (no second debit!).
  * Existing key + **different** request hash → Return `409 Conflict` (`IDEMPOTENCY_KEY_REUSE_MISMATCH`).
  * Existing `IN_PROGRESS` key (concurrent duplicate) → Return `409 Conflict` (`REQUEST_IN_FLIGHT_RETRY_LATER`).

### Transactional Outbox Worker (`outboxWorker.ts`)
* Polls with `SELECT ... FROM outbox_events WHERE status = 'PENDING' AND next_retry_at <= NOW() ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED` so multiple workers never double-send.
* Signs outgoing webhook with `HMAC-SHA256`, retries with exponential backoff (`2s, 8s, 32s`), and moves permanently failing deliveries to `DEAD_LETTER` after 5 attempts.

---

## 6. Claude Dispute & Anomaly Triage Engine (`disputeAiService.ts`)

When a user flags a transaction or clicks **"Analyze Risk"** in the Ops Console:
1. Query deterministic signals from PostgreSQL: account age, 24-hour transfer velocity, amount vs. account historical average, repeated counterparty count, and reversal history.
2. Send **only structured metrics + dispute reason** to Claude (`@anthropic-ai/sdk`) enforcing a Zod schema:
   ```ts
   const DisputeAnalysisSchema = z.object({
     risk_score: z.number().int().min(0).max(100),
     risk_level: z.enum(["LOW", "MEDIUM", "HIGH"]),
     recommended_action: z.enum(["AUTO_APPROVE_REFUND", "HOLD_FOR_MANUAL_REVIEW", "DENY_DISPUTE"]),
     evidence_factors: z.array(z.string()).min(1).max(5),
     customer_explanation: z.string().max(400),
   });
   ```
3. If Claude API is unavailable, run a deterministic rule-based risk scorer so the endpoint remains 100% functional in offline demos and CI.

---

## 7. 6-Day Step-by-Step Build Plan

| Day | Focus | Concrete Tasks | Definition of Done |
| :---: | :--- | :--- | :--- |
| **Day 1** | HLD/LLD & Setup | Write `DESIGN.md` (architecture, lock ordering proof, state machine); scaffold Node/TS/Next.js + Postgres 16 in `docker-compose.yml` | Migrations apply cleanly; `trg_ledger_immutable` rejects UPDATE/DELETE |
| **Day 2** | Double-Entry Core | Implement `accounts` & `ledgerService.ts` with `decimal.js`, ordered `SELECT FOR UPDATE`, and double-entry postings | Unit + single-transfer integration tests pass; `SUM(debits) == SUM(credits)` invariant verified |
| **Day 3** | Idempotency & Outbox | Implement `Idempotency-Key` middleware (hash check, replay header, in-flight lock) + `outboxWorker.ts` (`SKIP LOCKED`, HMAC webhooks, backoff, DLQ) | Retry storm returns identical receipt; failed receiver triggers backoff → DLQ |
| **Day 4** | Concurrency Stress Tests | Write `concurrency.test.ts` firing **50 parallel bidirectional transfers** (`A→B` and `B→A`) + duplicate retry bursts against live Postgres | 100% of runs complete with **0 deadlocks**, **0 negative balances**, and exact conservation of total system balance |
| **Day 5** | Claude Triage, UI & CI | Build `disputeAiService.ts`, React Ops Console (interactive transfer + "Simulate Race Condition" + "Simulate Duplicate Retry" buttons + AI triage panel), and GitHub Actions CI | CI runs live Postgres 16 + full test suite green |
| **Day 6** | Live Deploy & Outreach | Deploy on Vercel + Neon; finalize `README.md` with HLD diagram + stress-test logs; record 90-sec demo | Ready to attach to PayPal application & LinkedIn DMs |

---

## 8. Resume Bullets, Interview Prep & Outreach

### Ready Resume Bullets (After Building)
* Architected **LedgerGuard**, a fintech-grade **double-entry payment ledger** in **TypeScript, Node.js, React, and PostgreSQL 16** with `decimal.js` exact arithmetic, append-only DB immutability triggers, and deadlock-free ordered row locking (`SELECT ... FOR UPDATE`).
* Engineered **`Idempotency-Key` middleware** and a **Transactional Outbox** webhook engine (`SKIP LOCKED`, HMAC signing, exponential backoff), verified under **50-concurrent-transfer race-condition stress tests** in **GitHub Actions CI/CD** alongside a **Claude API dispute-triage engine**.

### Top 4 PayPal Interview Questions You Can Now Ace
1. *"How do you prevent double-charging when a mobile client retries a timed-out payment?"* → Walk through your `Idempotency-Key` table, SHA-256 payload hash check, and `IN_PROGRESS` handling.
2. *"How do you prevent deadlocks when User A pays User B at the exact same millisecond User B pays User A?"* → Walk through lexicographically ordered `SELECT ... FOR UPDATE`.
3. *"Why use a Transactional Outbox instead of calling the webhook right after `COMMIT`?"* → Explain dual-write failure (process crash between DB commit and HTTP call) vs. atomic outbox commit + `SKIP LOCKED` worker.
4. *"Why append-only double-entry instead of just updating a `balance` column?"* → Auditability, reconciliation (`SUM(debits) == SUM(credits)`), and clean dispute reversals.

### LinkedIn DM Template (PayPal Bengaluru)
> Hi [Name], I'm a 2027 B.Tech CSE student who just applied for the **Software Engineer** role in Bengaluru (Job ID `274924248126`). Because I love payments engineering, I built **LedgerGuard**—an idempotent double-entry payment ledger in Node.js/TypeScript/PostgreSQL with deadlock-free row locking (proven under 50-way concurrency tests), a transactional outbox webhook worker, and a Claude API dispute-triage console: [Live / GitHub Link]. Would love any feedback or referral consideration!

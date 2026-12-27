# LedgerGuard

**Idempotent Double-Entry Payment Ledger, Transactional Outbox & AI Dispute Triage Showcase**

LedgerGuard is a fintech-grade payment ledger engineered around strict accounting and distributed-systems invariants: append-only double-entry bookkeeping in `NUMERIC(20, 4)`, `Idempotency-Key` protection with crash-lease recovery and payload-mismatch rejection, deadlock-free lexicographically ordered `SELECT ... FOR UPDATE` row locking, an atomic Transactional Outbox webhook dispatcher, and a Claude AI dispute-triage engine with deterministic rule fallback—all paired with a zero-build Ops Console.

---

## Quickstart (Zero External Dependencies)

LedgerGuard runs out-of-the-box on **Node.js 24+** using embedded PostgreSQL (`@electric-sql/pglite`), with zero Docker or external database installation required, and switches automatically to **`pg.Pool`** when `DATABASE_URL` is provided.

```bash
npm install
npm test
npm start
```

Open **`http://localhost:3000`** in your browser to launch the interactive **LedgerGuard Ops Console**.

### Available Scripts

| Command | Purpose |
| :--- | :--- |
| `npm install` | Install dependencies |
| `npm run typecheck` | Run strict TypeScript check across `src/` and `tests/` (`tsc --noEmit`) |
| `npm run build` | Compile production JS output to `dist/` (`tsc -p tsconfig.build.json`) |
| `npm test` | Run the full Vitest unit + integration verification suite |
| `npm start` | Start the Express 5 API server + Ops Console (`tsx src/server.ts`) |
| `npm run dev` | Start in watch mode (`tsx watch src/server.ts`) |

---

## Approach Comparison Summary (R1)

Before writing code, the repository's original blueprints (`03_PayPal_LedgerGuard_Case_Study.md` and `gemini-code-1798302842686.md`) were audited against workspace constraints. Full analysis lives in [`docs/APPROACH_COMPARISON.md`](docs/APPROACH_COMPARISON.md):

* **Raw Parameterized SQL over ORM:** Adopted `gemini-code-1798302842686.md`'s raw SQL approach over Drizzle/Prisma so `ORDER BY id ASC FOR UPDATE`, `FOR UPDATE SKIP LOCKED`, and `DEFERRABLE INITIALLY DEFERRED` constraint triggers remain explicit and verifiable.
* **All 8 Financial Invariants + `SYSTEM_TREASURY` Funding:** Extended the design with a per-currency `SYSTEM_TREASURY` contra-account (`CHECK (account_type = 'SYSTEM_TREASURY' OR balance >= 0)`) so account creation/funding executes as a balanced `FUNDING` double-entry transaction (`SUM(accounts.balance) === 0.0000` per currency).
* **Zero-Build Ops Console:** Replaced a heavy Next.js compilation pipeline with Express 5 serving a self-contained HTML5/CSS3/vanilla JS console (`public/`) with live simulators for 50-way race conditions, retry storms, DLQ/HMAC inspection, AI dispute triage, and architectural graph exploration.

---

## System Architecture

```mermaid
flowchart LR
    UI["Ops Console UI\n(public/)"] --> API["Express 5 REST API\n(src/app.ts)"]
    API --> IDEM["Idempotency Guard\n(30s Lease + SHA-256 Hash)"]
    IDEM --> LEDGER["Ledger Service\n(Ordered FOR UPDATE)"]
    LEDGER --> DB["Dual DbClient\n(PGlite Mutex / pg.Pool)"]
    DB --> PG[("PostgreSQL Engine\n8 Triggers & Check Constraints")]
    PG --> OUTBOX["Outbox Worker\n(SKIP LOCKED + Exp Backoff)"]
    OUTBOX -->|"HMAC-SHA256"| RECV["Demo Webhook Receiver\n(POST /api/demo-receiver)"]
    PG --> AI["AI Dispute Triage\n(Claude + Deterministic Fallback)"]
```

---

## Engineering Methodology Alignment

* **`/graphify` — Native Knowledge Graph:** [`docs/ARCHITECTURE_GRAPH.md`](docs/ARCHITECTURE_GRAPH.md) and live `GET /api/architecture/graph` map communities, high-centrality god nodes, typed dependency/enforcement edges, and an end-to-end 8-invariant traceability matrix.
* **`/ponytail` — Minimalist Craft:** No ORM magic, no message-broker sprawl, no frontend bundler—every dependency (`express`, `pg`, `@electric-sql/pglite`, `decimal.js`, `zod`, `@anthropic-ai/sdk`) directly serves a core payment invariant.
* **`/gravitas` — Evidence-Backed Verification:** Real PL/pgSQL trigger enforcement tests, 50-way bidirectional concurrency tests, retry-storm mismatch tests, exponential backoff -> DLQ -> manual replay tests, and Zod-validated AI fallback checks.

---

## REST API Surface

| Method & Endpoint | Description |
| :--- | :--- |
| `POST /api/accounts` | Create `USER` account (optional `initialBalance` posts a balanced `FUNDING` tx from `SYSTEM_TREASURY`) |
| `GET /api/accounts` | List accounts (`?includeSystem=true` includes treasury contra-accounts) |
| `POST /api/accounts/:id/fund` | Post a balanced `FUNDING` credit from `SYSTEM_TREASURY_<currency>` |
| `GET /api/accounts/:id/statement` | Paginated ledger statement (`?limit=50&cursor=<id>`) |
| `POST /api/transfers` | Idempotent atomic double-entry transfer (`Idempotency-Key` required) |
| `GET /api/transfers` | List transactions (`?limit=50&status=POSTED\|DISPUTED\|REVERSED`) |
| `POST /api/transfers/:id/reverse` | Idempotent compensating reversal (`Idempotency-Key` required) |
| `POST /api/disputes/:txId/analyze` | Compute SQL velocity metrics + Claude / deterministic risk triage |
| `POST /api/disputes/:txId/resolve` | Resolve `DISPUTED` transaction (`{ action: "DENY" }` -> `POSTED`) |
| `GET /api/outbox` | Inspect outbox queue (`?status=PENDING\|DELIVERED\|DEAD_LETTER`) & counts |
| `POST /api/outbox/process` | Claim and dispatch due `PENDING` outbox events |
| `POST /api/outbox/:id/retry` | Re-queue a `DEAD_LETTER` event back to `PENDING` |
| `POST /api/demo-receiver` | HMAC-SHA256 verified webhook receiver (`X-LedgerGuard-Signature`) |
| `GET /api/demo-receiver/events` | Inspect delivered webhooks and active failure-simulator mode |
| `POST /api/demo-receiver/mode` | Configure simulated downstream failures (`failNextCount`, `alwaysFail`, `statusCode`) |
| `GET /api/health` | Service health & active database mode (`pglite` or `postgres`) |
| `GET /api/metrics/invariants` | Live SQL audit across all accounts, ledger entries, and outbox counts |
| `GET /api/architecture/graph` | JSON architectural knowledge graph for the Ops Console explorer |

---

## Configuration (`.env.example`)

```env
PORT=3000
DATABASE_URL=
PGLITE_DATA_DIR=./data/pglite
WEBHOOK_SECRET=ledgerguard-demo-secret
WEBHOOK_TARGET_URL=
ANTHROPIC_API_KEY=
OUTBOX_BASE_BACKOFF_MS=2000
WEBHOOK_TIMEOUT_MS=5000
```

---

## Honest Concurrency Note: PGlite vs. PostgreSQL 16

`@electric-sql/pglite` runs a real PostgreSQL 16 engine in WebAssembly inside the Node.js process, faithfully enforcing every `CHECK` constraint, PL/pgSQL immutability trigger, `DEFERRABLE INITIALLY DEFERRED` balance check, and `FOR UPDATE SKIP LOCKED` query locally with zero external setup. However, because PGlite exposes a single embedded WASM session, `src/db/client.ts` serializes concurrent `connect()` calls through a FIFO async mutex (with a `25P02` aborted-transaction `ROLLBACK` guard on `release()`).

* **Under PGlite (`DATABASE_URL` unset):** Concurrent 50-way transfer tests prove API-level concurrency, lexicographic `ORDER BY id ASC FOR UPDATE` lock queries, zero-sum balance conservation, idempotency race handling, and all DB triggers cleanly in-process.
* **Under PostgreSQL 16 (`DATABASE_URL` set):** `pg.Pool({ max: 20 })` activates automatically so true multi-session parallel row-lock contention (`40P01` deadlock avoidance) is exercised directly across independent PostgreSQL server connections.

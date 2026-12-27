# Phase 3: Modular Production Backend & Hardened Frontend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the monolithic `backend/index.js` with modular TypeScript services (durable BullMQ worker, Postgres `settlements` deduplication keyed by `canonical_id`, decoupled hot fee-payer, isolated non-admin-key `adminApp`, split capability-token/admin SSE, reconciler, hourly MBR pruner, Pino redaction, Prometheus metrics) and upgrade the React frontend with real SSE pipeline events, `Intl.NumberFormat` minor-unit display, and `@txnlab/use-wallet-react` direct governance signing.

**Architecture:** Express 5 API (`app.ts`) + standalone/in-process BullMQ worker (`worker.ts`) connected by Redis (`BullMQ` + `algopay:order-events` Pub/Sub) and Postgres (`orders` + `settlements`). `adminApp.ts` binds separately to `127.0.0.1` / private VPC on `ADMIN_PORT=5001` with zero on-chain admin keys. Operator governance runs exclusively from the browser via `@txnlab/use-wallet-react` + `AlgoPayOracleV2Client`.

**Tech Stack:** TypeScript 5.x, Express 5, `zod`, `pino`, `prom-client`, `bullmq`, `ioredis`, `pg`, `vitest`, `supertest`, React 19, Vite 8, `@txnlab/use-wallet-react`, `@perawallet/connect`, `@blockshake/defly-connect`, `@algorandfoundation/algokit-utils` v9, `@algopayoracle/oracle-sdk` v2.

**Spec:** `docs/superpowers/specs/2026-12-26-algopay-v2-overhaul-design.md`

## Global Constraints
- `NODE_ENV=production` MUST fail fast unless **both** `REDIS_URL` and `DATABASE_URL` are set, `ALGO_APP_ID` is set, `FEE_PAYER_MNEMONIC` is set, `SSE_TOKEN_SECRET` is set, `ALLOWED_ORIGINS` is set, and `DEMO_MODE !== "true"`.
- BullMQ custom `jobId` MUST be `settle_${sha256Hex(canonical_id)}` (never contains `:`).
- `POST /create-order` accepts `amount_minor` (rejects bare `amount`), locks `action` + `metadata_hash` in `OrderStore` and gateway `notes`, and mints a short-lived HMAC `sse_token`.
- Zero server-side `admin_address` private keys; remove `POST /admin/oracle/add` and `POST /admin/oracle/remove` from backend completely.
- `GET /orders/:orderId/events?token=<hmac>` emits ONLY sanitized state events for that single `order_id`; `GET /admin/events` lives exclusively on `adminApp` (`:5001`) behind mTLS or session auth.
- `GET /dashboard/transactions` queries Postgres `settlements` primarily (not Indexer note scans).
- Pino redacts `req.headers['x-admin-key']`, `req.headers.authorization`, `*.mnemonic`, `*.keySecret`, `*.webhookSecret`, `*.privateKey`, `*.seed`.

## Review Focus
- Simultaneous `POST /verify-payment` and `POST /webhook/razorpay` hits for the same `canonical_id` — Postgres `ON CONFLICT (canonical_id) DO NOTHING` must coalesce both onto ONE BullMQ job (`settle_<sha256>`) and return HTTP `202` (or `200` if already confirmed) to the second caller without throwing `ReplayError`.
- Worker crashes immediately after on-chain confirmation before updating Postgres — retry catches `"payment already processed"`, checks `check_payment` / ARC-28 log scan, and reconciles DB row to `confirmed` instead of marking `dead_letter`.
- Client tampers with `action` or `metadata_hash` in `POST /verify-payment` — backend ignores request body values and uses the server-bound values from `OrderStore.consume(order_id)`.
- Unauthenticated caller opens `GET /orders/order_123/events?token=<wrong-or-order_456-token>` — rejected with HTTP `401`; SSE client count over cap returns HTTP `503`.
- Mobile user (< 800px) opens `DashboardPage` Governance tab and triggers `add_oracle` via wallet — mobile tab bar works, zero `VITE_ADMIN_KEY` exists in bundle, and signing fires only from explicit button click (never `useEffect`).

---

### Task 1: Backend TypeScript Scaffold, Zod Env Config, Pino Redaction, Metrics, and Postgres Migrations

**Files:**
- Create: `backend/tsconfig.json`
- Create: `backend/src/config/env.ts`
- Create: `backend/src/telemetry/logger.ts`
- Create: `backend/src/telemetry/metrics.ts`
- Create: `backend/src/db/pool.ts`
- Create: `backend/src/db/migrations/001_init.sql`
- Create: `backend/src/db/settlementRepo.ts`
- Modify: `backend/package.json`
- Test: `backend/test/env.test.ts`, `backend/test/settlementRepo.test.ts`

**Interfaces:**
- Consumes: Phase 2 `@algopayoracle/oracle-sdk` v2.
- Produces:
  - `loadEnv(raw?: NodeJS.ProcessEnv): AppEnv` (fail-fast zod validation for prod requirements)
  - `createRedactedLogger(component: string)` + `requestContextMiddleware` (single `requestId` + `X-Request-Id` header)
  - `metricsRegistry` + `/metrics` handler (counters/histograms: `algopay_webhooks_total`, `algopay_settlements_total`, `algopay_settlement_duration_ms`, `algopay_dedupe_hits_total`, `algopay_mbr_headroom_microalgo`, `algopay_sse_clients`)
  - `settlementRepo`: `insertIdempotent(input) -> { inserted: boolean; row: SettlementRow }`, `updateStatus(canonicalId, patch)`, `findByCanonicalId(canonicalId)`, `listRecent(filters)`, `findPrunableLocks(nowSec, limit)`.

- [ ] **Step 1: Write failing tests for env fail-fast, log redaction, and `settlementRepo` idempotency**

Assert:
- `NODE_ENV=production` missing `REDIS_URL`, `DATABASE_URL`, `ALGO_APP_ID`, `FEE_PAYER_MNEMONIC`, or `SSE_TOKEN_SECRET`, or with `DEMO_MODE=true`, throws validation error listing missing keys.
- Logger strips/redacts `mnemonic`, `keySecret`, `webhookSecret`, `privateKey`, `authorization`, `x-admin-key` to `"[REDACTED]"`.
- Concurrent `Promise.all([repo.insertIdempotent(ev), repo.insertIdempotent(ev)])` yields exactly one `{ inserted: true }` and one `{ inserted: false }` with identical `canonical_id`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx --workspace=algopay-oracle-backend vitest run test/env.test.ts test/settlementRepo.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `env.ts`, `logger.ts`, `metrics.ts`, `001_init.sql`, `pool.ts`, and `settlementRepo.ts`**

Create `settlements` table per Spec §5.7 (adding `lock_hash BYTEA NOT NULL`, `prunable_after BIGINT`, and `pruned_at TIMESTAMPTZ` with partial index `WHERE status = 'confirmed' AND pruned_at IS NULL` so `mbrKeeper` queries cheaply!) plus `orders` table for `PostgresOrderStore`.

- [ ] **Step 4: Run tests**

Run: `npx --workspace=algopay-oracle-backend vitest run test/env.test.ts test/settlementRepo.test.ts`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- backend/tsconfig.json backend/package.json backend/src/config/ backend/src/telemetry/ backend/src/db/ backend/test/
git commit -m "feat(backend): add TS scaffold, strict env config, Pino redaction, metrics, and Postgres ledger"
```

---

### Task 2: Signer Service, BullMQ Settlement Queue/Worker, Crash Recovery, Reconciler & MBR Keeper

**Files:**
- Create: `backend/src/services/signerService.ts`
- Create: `backend/src/queue/settlementQueue.ts`
- Create: `backend/src/queue/settlementWorker.ts`
- Create: `backend/src/services/eventBus.ts` (Redis Pub/Sub `algopay:order-events`)
- Create: `backend/src/services/reconciler.ts`
- Create: `backend/src/services/mbrKeeper.ts`
- Create: `backend/src/worker.ts` (standalone prod entrypoint)
- Test: `backend/test/settlementWorker.test.ts`, `backend/test/mbrKeeper.test.ts`

**Interfaces:**
- Consumes: Task 1 `settlementRepo`, `logger`, `metrics`; Phase 2 `AlgoPayClient`, `OracleSigner`s.
- Produces:
  - `toBullMqJobId(canonicalId: string): string` → `` `settle_${sha256Hex(canonicalId)}` `` (no `:`)
  - `enqueueSettlement(row: SettlementRow): Promise<{ jobId: string }>`
  - `startSettlementWorker(opts)` — loads policy (60 s cached), selects Falcon-1024 (`0x02`) vs Hybrid (`0x04`) when `amount_minor >= policy.hybrid_threshold_minor`, signs fresh APC-2 UTC credential immediately before submit, simulates, submits via decoupled `FEE_PAYER_MNEMONIC`, records `tx_id`/`apc2_json`/`prunable_after`, publishes safe order event to Redis Pub/Sub.
  - `runReconciliationOnce()` (5-min cron polling Razorpay/Stripe for missed webhooks)
  - `runMbrPruneOnce()` (hourly cron calling permissionless `pruneExpiredLocks()` in chunks + emitting `algopay_mbr_headroom_microalgo` gauge / low-balance warning `< 0.5 ALGO`).

- [ ] **Step 1: Write failing tests for `jobId` sanitization, dual-delivery dedupe, worker crash recovery, and MBR keeper**

Assert:
- `toBullMqJobId("razorpay:pay_123")` matches `/^settle_[0-9a-f]{64}$/` and contains no `:`; `"a:b_c"` != `"a_b:c"`.
- Worker signs fresh `timestamp` at execution time (not enqueue time) so retry after 10 min still passes freshness.
- Worker selects `HybridOracleSigner` when `amount_minor >= policy.hybrid_threshold_minor`, else `FalconOracleSigner`.
- On simulated/returned `"payment already processed"`, worker calls `reconcileExistingOnChain()` and marks row `confirmed` (not `dead_letter`) if confirmed on-chain.
- `runMbrPruneOnce()` skips locks where `now <= prunable_after` and marks DB `pruned_at` only for hashes deleted on-chain.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx --workspace=algopay-oracle-backend vitest run test/settlementWorker.test.ts test/mbrKeeper.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement signerService, queue, worker, eventBus, reconciler, and mbrKeeper**

Configure BullMQ exponential backoff (e.g., 5 attempts, 2 s base delay) + Dead Letter Queue retention on terminal failures (treat deterministic policy rejections like `policy disabled` / `insufficient payment amount` as non-retryable `UnrecoverableError`). Ensure `worker.ts` shuts down gracefully on `SIGTERM`/`SIGINT`.

- [ ] **Step 4: Run tests**

Run: `npx --workspace=algopay-oracle-backend vitest run test/settlementWorker.test.ts test/mbrKeeper.test.ts`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- backend/src/services/ backend/src/queue/ backend/src/worker.ts backend/test/
git commit -m "feat(backend): add BullMQ settlement worker, crash recovery, reconciler, and MBR keeper"
```

---

### Task 3: Public `app.ts` & Isolated Operational `adminApp.ts` (Split SSE + Zero Server Admin Keys)

**Files:**
- Create: `backend/src/middleware/rawBody.ts` (applied ONLY to `/webhook/*` routes!)
- Create: `backend/src/middleware/sseAuth.ts` (HMAC capability tokens for `/orders/:orderId/events` + client caps)
- Create: `backend/src/app.ts`
- Create: `backend/src/adminApp.ts`
- Create: `backend/src/server.ts`
- Test: `backend/test/app.test.ts`, `backend/test/adminApp.test.ts`, `backend/test/sse.test.ts`

**Interfaces:**
- Consumes: Tasks 1–2 (`env`, `settlementRepo`, `enqueueSettlement`, `eventBus`, `runMbrPruneOnce`, `runReconciliationOnce`), Phase 2 adapters & `ProofVerifier`.
- Produces:
  - Public routes (`PORT=5000`):
    - `GET /health/live`, `GET /health/ready` (checks algod `lastRound`, Redis ping, Postgres `SELECT 1`, fee-payer balance > 2 ALGO, contract MBR headroom > 0.5 ALGO)
    - `POST /create-order` (accepts `amount_minor`, `currency`, `action`, `metadata_hash?`; returns `{ provider, order_id, amount_minor, currency, key_id, sse_token }`)
    - `POST /verify-payment` (consumes `OrderStore` atomically; ignores client `action`/`amount_minor`/`metadata_hash`; inserts idempotently + enqueues; returns `202` or `200` if already confirmed)
    - `POST /webhook/:provider` (raw body HMAC check < 50 ms → `insertIdempotent` → `enqueueSettlement` → `200 OK` immediately!)
    - `GET /orders/:orderId/status` (requires `sse_token` or order bearer)
    - `GET /orders/:orderId/events?token=<hmac>` (capability-token SSE, capped 200 global / 3 per IP, sanitized pipeline events only)
    - `GET /verify-proof/:txId` (delegates to `ProofVerifier.verifyOnChain()`)
    - `POST /dashboard/verify-offchain`
    - `GET /dashboard/stats` (includes `explorer_base`, `genesis_hash`, `active_oracle_count`, `paused`, `immutable`)
    - `GET /dashboard/transactions` (reads Postgres `settlements` with pagination & filters)
  - Isolated operational routes (`adminApp.ts` on `127.0.0.1` / private VPC `ADMIN_PORT=5001`, mTLS or short-lived session auth):
    - `GET /admin/status`, `GET /admin/events` (global Pino-redacted SSE), `POST /admin/locks/prune`, `POST /admin/reconcile/trigger`, `GET /admin/oracle/check`, `GET /admin/policy/check`, `GET /metrics`.
    - **No** `/admin/oracle/add`, `/admin/oracle/remove`, `/admin/policy/set`, or `/admin/pause` signing routes.

- [ ] **Step 1: Write failing HTTP & SSE integration tests**

Include:
- `POST /create-order` rejects bare `amount` without `amount_minor` (`400`) and returns `sse_token` + `order_id`.
- Simultaneous `POST /verify-payment` + `POST /webhook/razorpay` for same `canonical_id` calls `enqueueSettlement` **once** and returns `202` deduplicated payload to the second hit.
- `POST /verify-payment` with tampered `action: "admin"` uses stored `action: "unlock"`.
- `GET /orders/o1/events?token=<token_for_o2>` returns `401`; exceeding per-IP cap returns `503`.
- `publicApp` returns `404` for `/admin/*` and `/metrics`.
- `adminApp` returns `404` for `/admin/oracle/add` and `/admin/oracle/remove`.
- `POST /webhook/razorpay` responds `200` without awaiting block confirmation.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx --workspace=algopay-oracle-backend vitest run test/app.test.ts test/adminApp.test.ts test/sse.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `rawBody.ts`, `sseAuth.ts`, `app.ts`, `adminApp.ts`, and `server.ts`**

Ensure `server.ts` runs worker in-process only when `RUN_EMBEDDED_WORKER=true` (default `true` in dev, `false` in prod where `worker.ts` runs separately).

- [ ] **Step 4: Run all backend tests and build**

Run: `npm run build --workspace=algopay-oracle-backend; npx --workspace=algopay-oracle-backend vitest run`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- backend/src/middleware/ backend/src/app.ts backend/src/adminApp.ts backend/src/server.ts backend/test/
git commit -m "feat(backend): split public app and isolated operational adminApp with capability SSE"
```

---

### Task 4: Frontend v2 — Real SSE Pipeline, APC-2 Badges, Minor-Unit Display & Wallet Governance

**Files:**
- Create: `frontend/src/lib/wallet.tsx` (`WalletProvider` with Pera/Defly/Lute via `@txnlab/use-wallet-react`)
- Create: `frontend/src/components/WalletGovernancePanel.jsx` (or `.tsx`)
- Create: `frontend/src/lib/format.js` (`formatMinorAmount`, `schemeBadge`)
- Modify: `frontend/package.json`
- Modify: `frontend/src/main.jsx`
- Modify: `frontend/src/pages/DemoPage.jsx`
- Modify: `frontend/src/pages/DashboardPage.jsx`
- Modify: `frontend/src/pages/LandingPage.jsx`

**Interfaces:**
- Consumes: Task 3 backend API (`amount_minor`, `sse_token`, `GET /orders/:orderId/events?token=...`, `stats.explorer_base`, `stats.app_id`, `stats.network`) + Phase 2 `AlgoPayOracleV2Client` + `@algopayoracle/oracle-sdk/verify`.
- Produces: Zero-`VITE_ADMIN_KEY` React app where `DemoPage` streams genuine worker events, `DashboardPage` shows APC-2 scheme badges + exact minor-unit amounts + dynamic Explorer URLs, and operators sign governance txns (`add_oracle`, `revoke_oracle`, `delete_revoked_oracle`, `set_policy`, `set_paused`, `propose_admin`, `accept_admin`, `lock_immutable`, `withdraw_excess_mbr`) directly from their wallet.

- [ ] **Step 1: Add `@txnlab/use-wallet-react`, `@perawallet/connect`, `@blockshake/defly-connect`, `@algorandfoundation/algokit-utils` v9, and `@algopayoracle/oracle-sdk` workspace dep**

Wire `WalletProvider` matching backend's configured network (`localnet` | `testnet` | `mainnet`). Check `isReady` before rendering wallet state.

- [ ] **Step 2: Update `DemoPage.jsx` to consume real capability-token SSE**

Remove all fake `await delay(...)` pipeline simulation steps. Call `POST /create-order` with `{ amount_minor: 10000, currency: "INR", action }`, open `new EventSource(`${API}/orders/${order_id}/events?token=${sse_token}`)` to drive `PIPE` steps (`queued` → `signing` → `simulated` → `submitting` → `confirmed` / `failed`), and display APC-2 credential summary (scheme badge, key ID prefix, no raw note dump).

- [ ] **Step 3: Update `DashboardPage.jsx` and `LandingPage.jsx`**

- Render APC-2 scheme badges (`Falcon-1024 PQ`, `Hybrid Ed25519+Falcon`, `BLS12-381 Quorum`, `Ed25519 Legacy`) and exact minor-unit currency strings via `formatMinorAmount(amount_minor, currency)`.
- Replace `OracleTab` server-key form with `WalletGovernancePanel`: calls `algorand.setSigner(activeAddress, transactionSigner)` and `algorand.client.getTypedAppClientById(AlgoPayOracleV2Client, { appId, defaultSender: activeAddress })` ONLY inside explicit button click handlers (never in `useEffect`). Include exact MBR display before `add_oracle` (~0.743 ALGO for Falcon-1024, ~0.756 ALGO for Hybrid) and `withdraw_excess_mbr` safety-buffer preview.
- Update `LogsTab` to connect to operator-supplied admin stream URL + session token (no unauthenticated public log stream).
- Update `LandingPage.jsx` copy and code snippets to APC-2 / v2.0 (`amount_minor`, `OracleSigner`, `@algopayoracle/oracle-sdk`).

- [ ] **Step 4: Build, lint, and verify zero secret/legacy references**

Run: `npm run lint --workspace=frontend; npm run build --workspace=frontend; Select-String -Path 'frontend/dist/assets/*.js' -Pattern 'VITE_ADMIN_KEY|x-admin-key|@algopay/oracle-sdk'`
Expected: Lint and build succeed; `Select-String` returns **0 matches**.

- [ ] **Step 5: Commit**

```bash
git add -- frontend/
git commit -m "feat(frontend): wire real capability SSE, APC-2 minor-unit UI, and use-wallet governance"
```

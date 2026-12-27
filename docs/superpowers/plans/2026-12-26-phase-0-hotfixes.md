# Phase 0: Immediate v1.1.x Hotfixes & Workspace Hygiene Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix all live v1.1.x bugs, eliminate the `VITE_ADMIN_KEY` leak, wire `backend/` to local `sdk/` via npm workspaces, and leave the repo green on local Node `24.18.0` with zero Python/`puyapy`/AlgoKit dependencies.

**Architecture:** Surgical fixes on existing CommonJS `sdk/`, Express 4 `backend/`, and React 19 `frontend/` plus a root npm-workspaces `package.json` and `.gitignore` hygiene. Keeps existing Jest suites in `sdk/` and `backend/` without migrating languages or frameworks yet.

**Tech Stack:** Node.js `24.18.0`, npm workspaces, Jest 30, Supertest 7, Vite 8, ESLint 10, `algosdk` `^3.5.2` (bumped to `^3.9.0` in Phase 2).

**Spec:** `docs/superpowers/specs/2026-12-26-algopay-v2-overhaul-design.md`

## Global Constraints
- Must run 100% locally on Node `24.18.0` with zero Python, `puyapy`, AlgoKit, Redis, or Postgres requirements.
- Do **not** delete existing untracked `*.zip` archives (`backend/backend.zip`, `contracts/contracts.zip`, `frontend/frontend.zip`, `sdk/sdk.zip`) — ignore via `.gitignore` only.
- Keep `InMemoryOrderStore` working in dev/test; keep existing v1.1 contract ABI untouched (`AlgoPayOracle.py` is replaced only in Phase 1).
- Never commit `.env` files, mnemonics, or admin keys.
- Run `git config --global --add safe.directory 'E:/Projects/RESUME/AlgoPay Oracle'` before git commits.

## Review Focus
- `RazorpayAdapter.parseWebhook()` receives a signature signed with `webhookSecret` while `keySecret` is a different string — must accept `webhookSecret` and reject `keySecret`.
- `RazorpayAdapter.parseWebhook()` receives non-hex garbage in `X-Razorpay-Signature` (e.g., `"zzzz"`) — must return `null` without throwing.
- `AlgoPayClient._submitProof()` mutates `suggestedParams` — verify every call in the 3×`nop` + `verify_payment` group gets its own cloned params object with fee = `max(minFee, 1000)` (total `4,000 µALGO`, NOT `32,000 µALGO`).
- `POST /create-order` against real `RazorpayAdapter.createOrder()` return shape `{ order_id, amount, currency, key_id }` — must return HTTP 200 with `order_id`, NOT HTTP 502.
- `DashboardPage` renders cleanly when `stats === null` (must show `"—"`, never `"undefined…"`), and `DemoPage` displays `result.error` when backend returns `{ success: false, error: "..." }`.

---

### Task 1: Repo Hygiene, Git Safe Directory, and npm Workspaces

**Files:**
- Create: `package.json`
- Modify: `.gitignore`
- Modify: `backend/package.json`

**Interfaces:**
- Consumes: Existing `sdk/package.json` (`@algopayoracle/oracle-sdk`), `backend/package.json`, `frontend/package.json`.
- Produces: Root npm workspace linking `backend/` directly to local `sdk/` (`"@algopayoracle/oracle-sdk": "*"`), plus clean `.gitignore`.

- [ ] **Step 1: Register git safe directory and inspect current status**

Run: `git config --global --add safe.directory 'E:/Projects/RESUME/AlgoPay Oracle'; git status --short`
Expected: Command succeeds without "dubious ownership"; shows the 4 untracked `*.zip` files.

- [ ] **Step 2: Update root `.gitignore` to ignore `*.zip`, env files, build artifacts, and coverage**

Add `*.zip`, `node_modules/`, `dist/`, `coverage/`, `.env`, `.env.local`, `*.log` (preserving existing entries). Confirm the 4 existing `*.zip` files remain untouched on disk.

- [ ] **Step 3: Create root `package.json` with npm workspaces and update `backend/package.json`**

Root `package.json`: `"private": true`, `"workspaces": ["sdk", "backend", "frontend"]`, scripts `"test"`, `"test:sdk"`, `"test:backend"`, `"build:frontend"`, `"lint:frontend"`.
In `backend/package.json`: change `"@algopayoracle/oracle-sdk": "^1.0.6"` to `"@algopayoracle/oracle-sdk": "*"` (workspace link) and run `npm install` at repo root.

- [ ] **Step 4: Verify workspace link and baseline test status**

Run: `node -e "console.log(require.resolve('@algopayoracle/oracle-sdk', { paths: ['./backend'] }))"`
Expected: Resolves to `E:\Projects\RESUME\AlgoPay Oracle\sdk\src\index.js` (NOT `backend/node_modules/@algopayoracle/oracle-sdk`).

- [ ] **Step 5: Commit**

```bash
git add -- .gitignore package.json package-lock.json backend/package.json
git commit -m "chore: configure npm workspaces and ignore zip archives"
```

---

### Task 2: SDK v1.1.x Fee, Signer, Adapter, and APC-1 Validation Hotfixes

**Files:**
- Modify: `sdk/src/AlgoPayClient.js`
- Modify: `sdk/src/OracleSigner.js`
- Modify: `sdk/src/ProofVerifier.js`
- Modify: `sdk/src/apc1.js`
- Modify: `sdk/src/networks.js`
- Modify: `sdk/src/adapters/razorpay.js`
- Modify: `sdk/src/adapters/stripe.js`
- Modify: `sdk/src/index.d.ts`
- Test: `sdk/test/algopayclient.test.js`, `sdk/test/adapter.test.js`, `sdk/test/verifier.test.js`, `sdk/test/apc1.test.js`, `sdk/test/signer.test.js`

**Interfaces:**
- Consumes: Existing CommonJS SDK exports.
- Produces:
  - `RazorpayAdapter({ keySecret, webhookSecret?, keyId?, orderStore?, defaultAction? })` — `parseWebhook()` verifies HMAC using `this.webhookSecret || this.keySecret` (emitting a deprecation warning once if `webhookSecret` omitted) and rejects non-hex signatures cleanly.
  - `StripeAdapter.parseWebhook()` returns `null` on invalid signature (matching `index.d.ts` never-throw contract; logs reason via optional `onAuthError` callback).
  - `AlgoPayClient._submitProof()` clones `params` per txn with `fee = Math.max(Number(params.minFee ?? 1000), 1000)` (`4,000 µALGO` total for 3×`nop` + `verify_payment`).
  - `ProofVerifier.verifyOffchain()` requires `app_id`, forbids `canonical_id === payment_id` when `provider !== "unknown"`, handles `Uint8Array` notes in `verifyTxn()`, and supports `ignoreExpiry: true`.
  - `validateAPC1Structure()` checks `app_id` (integer ≥ 0 or `null`).
  - `NETWORKS` defaults to `*.4160.nodely.dev`.

- [ ] **Step 1: Write failing tests covering all SDK hotfixes**

Add assertions for:
- `algopayclient.test.js`: capture `suggestedParams.fee` on every `atc.addMethodCall()` call; assert each equals `1000` (not `8000`) and each is a distinct object reference.
- `adapter.test.js`:
  - `RazorpayAdapter` constructed with distinct `keySecret` vs `webhookSecret`: webhook signed with `webhookSecret` passes; webhook signed with `keySecret` returns `null`; non-hex `"zzzz"` signature returns `null` without throwing.
  - `StripeAdapter.parseWebhook()` with invalid signature returns `null` instead of throwing.
- `verifier.test.js`:
  - Missing `app_id` returns `{ valid: false, reason: /app_id/ }`.
  - `provider: "razorpay"` with `canonical_id: "pay_1"` (missing `"razorpay:"` prefix) returns `{ valid: false }`.
  - `verifyTxn()` decodes `Uint8Array` `txn.note` (algosdk v3 shape) AND `ignoreExpiry: true` allows an old proof.
- `apc1.test.js`: missing `app_id` or string `app_id` fails `validateAPC1Structure()`.
- `signer.test.js`: `OracleSigner.verifyOffchain()` returns `false` when `app_id` is omitted/undefined (no silent `|| 0` fallback when verifying signed non-zero `app_id`).

- [ ] **Step 2: Run SDK tests to verify new assertions fail**

Run: `npm test --workspace=@algopayoracle/oracle-sdk`
Expected: FAIL on the newly added assertions.

- [ ] **Step 3: Implement minimal hotfixes in `sdk/src/*`**

- `AlgoPayClient.js`: clone `{ ...params, flatFee: true, fee: minFee }` per txn in `_submitProof()` and `_oracleAdminCall()`; handle `Uint8Array` in `getTotalVerified()` / `getOracleCount()` keys if needed.
- `OracleSigner.js`: remove `proof.app_id || 0` silent fallback in `verifyOffchain()` (check `proof.app_id == null` → return `false`); validate `provider` contains no `:` when building `canonical_id`.
- `ProofVerifier.js`: add `"app_id"` to `required`; remove `&& proof.canonical_id !== proof.payment_id` bypass; support `opts.ignoreExpiry`; decode `Uint8Array` or base64 string `txn.note` via helper.
- `apc1.js`: validate `cred.app_id === null || (Number.isInteger(cred.app_id) && cred.app_id >= 0)`.
- `networks.js`: switch `testnet`/`mainnet` defaults to `*.4160.nodely.dev`.
- `adapters/razorpay.js`: add `webhookSecret` option (fallback to `keySecret` only with warning so v1.1 callers stay backward compatible; reject non-`/^[0-9a-f]+$/i` or odd-length signatures).
- `adapters/stripe.js`: return `null` on `constructEvent()` failure instead of throwing `ProviderAuthError` (update `index.d.ts` with `webhookSecret?`).

- [ ] **Step 4: Run SDK tests and lint**

Run: `npm test --workspace=@algopayoracle/oracle-sdk; npm run lint --workspace=@algopayoracle/oracle-sdk`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- sdk/
git commit -m "fix(sdk): fix 8x fee bug, webhookSecret, app_id validation, and algosdk v3 note handling"
```

---

### Task 3: Backend Live Bug Fixes (`order_id`, `requestId`, `rawBody`, `lastRound`, SSE Cap, Dead Code)

**Files:**
- Modify: `backend/index.js`
- Modify: `backend/.env.example`
- Modify: `backend/test/setup.js`
- Modify: `backend/test/order.test.js`
- Modify: `backend/test/webhook.test.js`
- Modify: `backend/test/verify.test.js`

**Interfaces:**
- Consumes: Task 2 local `@algopayoracle/oracle-sdk` workspace package.
- Produces: Fixed `publicApp` where `/create-order` consumes `order.order_id`, `/health` handles `status.lastRound ?? status["last-round"]`, `/dashboard/transactions` handles v3 camelCase + `Uint8Array` notes, `rawBody` parses only on POST/PUT/PATCH webhook/JSON routes, single `req.requestId`, SSE client cap (`MAX_SSE_CLIENTS = 50`) + redacted broadcast payload, and collision-free demo IDs (`crypto.randomUUID()`).

- [ ] **Step 1: Fix mocks and add failing backend regression tests**

- `backend/test/order.test.js`: change `createOrder` mock from `{ id: "order_MOCK_123", amount: 50000, currency: "INR" }` to the real SDK return shape `{ order_id: "order_MOCK_123", amount: 500, currency: "INR", key_id: "rzp_test_123" }`.
- `backend/test/setup.js`: add `RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret"`; return `lastRound: 10000n` (algosdk v3 shape) from mocked `algod.status()`.
- `backend/test/webhook.test.js`: sign valid test webhook with `RAZORPAY_WEBHOOK_SECRET`; add test verifying signature made with `RAZORPAY_KEY_SECRET` returns `401`.
- `backend/test/health.test.js`: verify `/health` returns `round: 10000` with v3 `lastRound: 10000n`.
- Add test in `backend/test/order.test.js` verifying `req.requestId` stays identical across middleware (response header `x-request-id` matches).

- [ ] **Step 2: Run backend tests to verify failures**

Run: `npm test --workspace=algopay-oracle-backend`
Expected: FAIL on `order_id` (`502` instead of `200`), `lastRound` (`null`/`NaN`), and webhook secret mismatch.

- [ ] **Step 3: Apply fixes in `backend/index.js` and `backend/.env.example`**

- Pass `webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET` into `new RazorpayAdapter(...)` (require it in production when Razorpay is configured).
- Fix `order.id` → `order.order_id` in `/create-order`.
- Remove duplicate `req.log = log.child(...)` overwrite; echo `res.setHeader("X-Request-Id", req.requestId)` from `requestLogger`.
- Restrict `rawBody` buffer capture to routes with request bodies (skip `GET`/`HEAD`/`OPTIONS`).
- Read `status.lastRound ?? status["last-round"]` in `/health` and `t.confirmedRound ?? t["confirmed-round"]` / `t.roundTime ?? t["round-time"]` + `Uint8Array`-safe note decoding in `/dashboard/transactions`.
- Replace `demo_${Date.now()}` with `demo_${crypto.randomUUID()}`.
- Add `MAX_SSE_CLIENTS = 50` (return `503` when exceeded), redact `mnemonic`/`keySecret`/`webhookSecret`/`privateKey`/`x-admin-key` keys before `broadcastLog()`.
- Remove unreachable `ADMIN_API_KEY` check inside `listen()`.
- Add `explorer_base: explorerBase` to `/dashboard/stats`.
- Document `RAZORPAY_WEBHOOK_SECRET` in `backend/.env.example`.

- [ ] **Step 4: Run backend tests**

Run: `npm test --workspace=algopay-oracle-backend`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- backend/
git commit -m "fix(backend): fix order_id 502, webhookSecret, requestId overwrite, v3 fields, and SSE cap"
```

---

### Task 4: Frontend Security, Copy, CSS, and Mobile Hotfixes

**Files:**
- Create: `frontend/src/styles/global.css`
- Modify: `frontend/src/main.jsx`
- Modify: `frontend/src/App.jsx`
- Modify: `frontend/src/pages/DemoPage.jsx`
- Modify: `frontend/src/pages/DashboardPage.jsx`
- Modify: `frontend/src/pages/LandingPage.jsx`

**Interfaces:**
- Consumes: Task 3 backend responses (`result.error`, `stats.explorer_base`, `stats.network`).
- Produces: Built frontend bundle with zero `VITE_ADMIN_KEY` references, accurate `@algopayoracle/oracle-sdk` copy, dynamic currency formatting (`Intl.NumberFormat`), dynamic explorer URLs, mobile tab switcher, and clean global stylesheet.

- [ ] **Step 1: Move injected `<style>` out of `App.jsx` into `frontend/src/styles/global.css` and fix `main.jsx`**

Deduplicate `.nav-link` and `.hide-on-mobile` rules; import `./styles/global.css` in `main.jsx`; replace stale `BrowserRouter` comment with accurate hash-routing note.

- [ ] **Step 2: Fix `DemoPage.jsx` and `LandingPage.jsx`**

- `DemoPage.jsx`: change `result.message` → `result.error || result.message`; add `className="demo-split"` to the split grid container; replace hardcoded `"AlgoNode TestNet"` with dynamic network label from `/dashboard/stats` (fallback `"TestNet"`).
- `LandingPage.jsx`: fix `@algopay/oracle-sdk` → `@algopayoracle/oracle-sdk` in `SDK_LINES` and `FEATURES`; replace bare `<>` inside `ArchFlow` `.map()` with `<Fragment key={n.label}>`.

- [ ] **Step 3: Fix `DashboardPage.jsx` (`VITE_ADMIN_KEY` removal, formatting, explorer URLs, mobile nav)**

- Delete `import.meta.env.VITE_ADMIN_KEY` completely; replace the static env-var input guidance in `OracleTab` with a runtime-only password input held solely in React state (`useState("")`) and cleared on unmount (temporary bridge until Phase 3 wallet signing removes server admin endpoints).
- Fix `stats?.pubkey_base64 ? stats.pubkey_base64.slice(0, 28) + "…" : "—"` (no `"undefined…"`).
- Add a local `formatFiat(amount, currency)` helper using `Intl.NumberFormat` and replace all hardcoded `₹` prefixes in `TxnsTab` and `ExplorerTab`.
- Derive Explorer Lora URLs from `stats?.explorer_base || "https://lora.algokit.io/testnet"`.
- Show `"Proof Valid — Verified Offline"` vs `"Proof Valid — On-chain Verified"` based on `isJsonProof`.
- Fix `@algopay/oracle-sdk` → `@algopayoracle/oracle-sdk` in `SDK_SNIPPETS` and install card.
- Add a compact horizontal tab bar shown below `800px` so mobile users can switch tabs.

- [ ] **Step 4: Build, lint, and verify zero secret/package leaks in `frontend/dist`**

Run: `npm run lint --workspace=frontend; npm run build --workspace=frontend; Select-String -Path 'frontend/dist/assets/*.js' -Pattern 'VITE_ADMIN_KEY|@algopay/oracle-sdk'`
Expected: Lint and build succeed; `Select-String` returns **0 matches**.

- [ ] **Step 5: Commit**

```bash
git add -- frontend/
git commit -m "fix(frontend): remove VITE_ADMIN_KEY, fix DemoPage error/grid, copy, currency, and mobile nav"
```

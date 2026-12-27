# AlgoPay Oracle v2.0 Overhaul — Umbrella Architecture Design Spec

**Date:** 2026-12-26  
**Status:** Approved (builder check resolved)  
**Target Repo:** `e:\Projects\RESUME\AlgoPay Oracle` (`@algopayoracle/oracle-sdk`, `algopay-oracle-backend`, `frontend`, `contracts`)  
**Companion Milestone Plans:**
1. `docs/superpowers/plans/2026-12-26-phase-0-hotfixes.md`
2. `docs/superpowers/plans/2026-12-26-phase-1-contract-v2.md`
3. `docs/superpowers/plans/2026-12-26-phase-2-sdk-v2.md`
4. `docs/superpowers/plans/2026-12-26-phase-3-backend-frontend.md`
5. `docs/superpowers/plans/2026-12-26-phase-4-quorum-2027-pq.md`

---

## 1. Intent and Why

AlgoPay Oracle converts Web2 fiat payments (UPI, Razorpay, Stripe, PayU, PhonePe, generic HMAC webhooks, and HTTP 402 / x402 settlements) into portable, cryptographically signed payment credentials verified directly by Algorand smart contracts.

The v1.1 codebase has live functional bugs (502 on every real Razorpay order creation, 8× fee overpayment, broken historical proof verification, `VITE_ADMIN_KEY` leaked into the frontend bundle, wrong npm package name in docs/UI) and structural security weaknesses (un-delimited signing buffer enabling boundary collisions, missing `genesis_hash` binding, 64-byte box-key overflow on valid 256-char `payment_id`s, unbounded MBR bleed, currency-blind minimum amount, unrotatable creator admin, 32-byte-only Ed25519 oracle keys).

AlgoPay Oracle v2.0 fixes every live bug immediately in v1.1.x (Phase 0), then upgrades the protocol to the **algorithm-agile, post-quantum-ready APC-2 standard** across a newly deployed smart contract (`AlgoPayOracleV2`), TypeScript SDK, modular durable backend, and hardened React frontend (Phases 1–4).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Ship all live v1.1.x hotfixes immediately on local Node `24.18.0` before requiring Python/`puyapy`/AlgoKit setup.
- Introduce **APC-2**: length-prefixed, `genesis_hash`-bound, `app_id`-bound, `scheme_id`-bound, minor-unit-exact, metadata-committed payment credentials supporting Ed25519 (`0x01`), Falcon-1024 (`0x02`, new default), Hybrid Ed25519+Falcon-1024 (`0x04`), BLS12-381 `t`-of-`n` quorum (`0x03`, Phase 4), and reserved slots for ML-DSA-65 (`0x05`) and Falcon-512 (`0x06`, post-Jan-2027 AVM).
- Fit all single-call verification inputs comfortably inside AVM limits (2,048 B total app args, 1,024 B logs, 1,024 B `txn.note`, 64 B box keys, 2,048 B I/O per box ref).
- Eliminate permanent MBR bleed via policy-configurable `min_lock_retention_secs` + permissionless `prune_expired_locks`, optional grouped MBR funding, exact MBR query helpers, and admin-only `withdraw_excess_mbr`.
- Migrate `@algopayoracle/oracle-sdk` to strict TypeScript (dual ESM+CJS + browser `/verify` subpath) with generated ARC-56 typed client (`@algorandfoundation/algokit-utils` v9 stable + `algosdk` `^3.9.0`) and Nodely multi-CDN failover.
- Replace the monolithic `backend/index.js` with modular TypeScript services using durable BullMQ + Redis settlement, Postgres idempotent ledger keyed by `canonical_id`, decoupled hot fee-payer wallet, isolated `adminApp`, Pino redaction, unified `requestId`, and split SSE streams (public capability-token per-order stream + admin-only global log stream).
- Remove `VITE_ADMIN_KEY` and all server-side admin signing keys from backend/frontend; execute all governance mutations directly from an off-server wallet/multisig via `@txnlab/use-wallet-react`.

### Non-Goals
- Replacing existing fiat rails (UPI, Razorpay, Stripe) or building merchant checkout UIs beyond the reference demo.
- Performing an in-place state migration of the v1.1 contract (`AlgoPayOracleV2` deploys as a fresh `app_id`; v1.1 stays untouched as read-only legacy).
- Shipping live ML-DSA-65 (`0x05`) or Falcon-512 (`0x06`) verification before the Jan 2027 Algorand consensus upgrade publishes final opcodes and limits.
- Supporting 4-character crypto ticker symbols (`ALGO`, `USDC`) inside APC-2's fixed 3-byte ASCII ISO-4217 `currency` field (deferred to a future `asset_id` extension).
- Deleting existing untracked `*.zip` files in the repo (`.gitignore` prevents committing them).
- Implementing ZK proof circuits or full Nitro Enclave Falcon HSM provisioning in v2.0 (only the 32-byte `metadata_hash` commitment hook and pluggable `OracleSigner` interface are shipped).

### Anti-Goals (Would Make This a Failure Even If Tests Pass)
- Placing full Falcon-1024 or Hybrid signatures or full APC-2 JSON in `txn.note` (overflows 1,024 B consensus limit).
- Allowing any proof from a revoked oracle to pass by trusting a backdated `timestamp < revoked_at`.
- Allowing `ProofVerifier.verifyOnChain()` to trust `txn.note` or accept non-`PaymentVerifiedV2` events (legacy v1 lookup lives only in a separate opt-in `verifyLegacyV1Txn()` helper).
- Silently falling back to `InMemoryOrderStore`, `DEMO_MODE=true`, or single-store mode when `NODE_ENV=production` (both `REDIS_URL` and `DATABASE_URL` are mandatory in prod).
- Allowing an explicit disabled `(currency, action)` policy box (`enabled = False`) to fall back to the `"*"` wildcard policy.
- Allowing concurrent checkout (`/verify-payment`) and webhook (`/webhook/razorpay`) hits for the same `canonical_id` to enqueue duplicate Algorand submissions or trigger `ReplayError`.
- Storing `admin_address` private keys or `ADMIN_API_KEY` on the frontend or inside public backend handlers.

---

## 3. Verified Dec 2026 Platform Constraints & Host Environment

| Constraint | Exact Value / Fact (Verified Dec 26, 2026) | Impact |
|---|---|---|
| AVM `txn.note` max | **1,024 bytes** | Falcon-1024 base64 (~1,708 B) and Hybrid base64 (~1,792 B) **overflow**. `note` holds ≤200 B optional header only (or omitted). |
| AVM `logs` max | **32 calls, 1,024 bytes total per app call** | `PaymentVerifiedV2` + ABI return log capped at ~309 B max (30% of limit). |
| AVM app call args max | **16 args, 2,048 bytes total** | Key-ID indirection keeps Falcon-1024 and Hybrid (`0x04`, max 1,637 B) well inside 2,048 B. **ML-DSA-65 (`0x05`, 3,309 B sig) exceeds 2,048 B** and requires chunked staging in Phase 4. |
| AVM box limits | **64 B key, 32,768 B value, 2,048 B I/O per box ref** | `sha256`-keyed boxes are 34–37 B. Hybrid pubkey record (1,849 B) fits in 1 box ref. |
| AVM `MaxAppTotalTxnReferences` | **8 combined refs** (legacy) / **16 entries** (`txn.Access`, v12+) | `verify_payment` needs **4 box refs** (oracle, replay lock, exact policy, wildcard policy) — fits legacy 8. |
| AVM `Global.genesis_hash` | Native **32 B** opcode since **AVM v10** | Eliminates storing `genesis_hash` in global state (saves 50,000 µALGO MBR). |
| `falcon_verify` (`0x85`) | Live since **AVM v12** (consensus v41). Reported ~1,700 opcodes. | Exact cost & encoding framing (1,232 vs 1,280 vs compressed) and any TEAL v14 variant immediate **must be verified via installed `puyapy` + `simulate` in Phase 1**. |
| Algorand v5.0.0 PQ fees | Native Falcon-1024-authorized outer txn min fee = **3,000 µALGO** (Ed25519 = **1,000 µALGO**) | Fee pooling logic in SDK must inspect sender auth type (`1,000` for decoupled Ed25519 fee-payer, `3,000` if sender is Falcon-1024). |
| FNet late-Dec 2026 preview | 9 native signing methods (Falcon-512, ML-DSA-44/65/87, etc.); hybrid multisig stretch goal Jan 2027 / Q1 2027 fallback | Reserve `0x05` / `0x06` scheme IDs now; do not ship live opcodes until final Jan 2027 `go-algorand` release. |
| Nodely / AlgoNode RPC | `*.algonode.cloud` legacy-active (not retired); `*.4160.nodely.dev` primary. **Dec 15, 2026 free tier:** 256k NWU/day, **5 NWU/s for backend/bot**, 10 concurrent, +50 ms latency. MainNet time-travel paid **Jan 2, 2027**. | Failover order: `*.4160.nodely.dev` → `*.algonode.xyz` → `*.algonode.network`; cache policies 60 s and read dashboard txns from Postgres. |
| JS/TS SDK versions | `algosdk` **`3.9.0`**; `@algorandfoundation/algokit-utils` **v9.x stable** (`10.0.0-beta` exists) | Pin `algosdk ^3.9.0` and `@algorandfoundation/algokit-utils ^9.x` (user decision: stable v9). |
| Python contract toolchain | `algorand-python` `4.0.0` / `puyapy` `5.10.x` (repo currently compiled with `puya 5.8.1`, `#pragma version 11`) | Current Windows host has Node **`24.18.0`** + `npm`, **no real Python / `puyapy` / `algokit` CLI** (Windows Store stub only). Phase 1 Task 0 installs/verifies it (or uses Docker/WSL). |
| x402 CAIP-2 mismatch | `@x402/avm` 2.20.0+ uses 32-char CAIP-2 ref; Python `x402-avm` 2.0.2 uses full base64 genesis hash | Always import `ALGORAND_TESTNET_CAIP2` / `ALGORAND_MAINNET_CAIP2` or register `"algorand:*"`; never hardcode CAIP-2 strings. |
| Git repo ownership | `git` reports dubious ownership on `E:/Projects/RESUME/AlgoPay Oracle` | Phase 0 Task 0 runs `git config --global --add safe.directory 'E:/Projects/RESUME/AlgoPay Oracle'`. |

---

## 4. Approaches Considered & Approved Decisions

| Approach | Description | Trade-offs | Decision |
|---|---|---|---|
| **A. Big-bang single PR** | Rewrite contract, SDK, backend, and frontend together before shipping any fix. | Keeps live 502, 8× fee, and `VITE_ADMIN_KEY` bugs unpatched for weeks; impossible to review/bisect cleanly. | Rejected |
| **B. 1 umbrella spec + 5 separate milestone plans (Phases 0–4)** | Lock cross-layer contracts/bytes/MBR once in this spec; execute 5 independently testable, shippable milestone plans starting with Phase 0 on local Node 24. | Slight doc overhead, but zero blocked work today, crystal-clear interfaces between layers, and every phase leaves the repo green. | **Selected** |
| **C. Hotfixes only (stay on v1.1 / Ed25519)** | Fix bugs, skip APC-2 / Falcon-1024 / BullMQ / TS rewrite. | Misses PQ readiness, leaves 3×`nop` group overhead, no per-currency policies, no MBR reclamation, no durable webhook queue. | Rejected |

**Approved Defaults & Builder-Check Resolutions:**
1. **SDK base:** `@algorandfoundation/algokit-utils` **v9.x stable** (avoid v10 beta lock-in).
2. **Production persistence:** **Both** `REDIS_URL` and `DATABASE_URL` are mandatory when `NODE_ENV=production` (fail fast otherwise). `InMemoryOrderStore` is dev/test-only.
3. **APC-1 compatibility:** `AlgoPayOracleV2` deploys as a **fresh `app_id`** (no in-place migration). `ProofVerifier.verifyOffchain()` retains read-only APC-1 verification; historical v1 on-chain lookups live in a separate opt-in `ProofVerifier.verifyLegacyV1Txn()` helper (never mixed into `verifyOnChain()`).
4. **Repo hygiene:** Ignore `*.zip` via `.gitignore`; do **not** delete existing zip files.
5. **Replay-lock retention (User Decision A1):** Policy-configurable `min_lock_retention_secs` (e.g., `259200` s = 72 h for real rails, `60` s for demo/testnet) — blocks delayed oracle re-signing while reclaiming MBR (~0.0193 ALGO/lock).
6. **Missing `PaymentPolicy` behavior (User Decision A2):** Per-currency wildcard fallback (`action = "*"` → `b"p:" + currency[3] + sha256(b"*")[32]`) ONLY when the exact `(currency, action)` box does **not** exist. An explicit exact box with `enabled = False` rejects unconditionally (no fallback).
7. **Production `admin_address` custody (User Decision A3):** Off-server wallet / multisig signed via `@txnlab/use-wallet-react`. Remove server-side `add_oracle`/`revoke_oracle`/`set_policy`/`set_paused`/`withdraw_excess_mbr` endpoints from backend; `prune_expired_locks` stays **permissionless** (reclaimed MBR remains inside the contract account).
8. **Decoupled fee-payer vs. signing key:** Outer-txn fee-payer/submitter uses an ordinary Ed25519 hot account (`1,000 µALGO` base fee; compromise cannot forge proofs), completely separate from the oracle signing key (`ORACLE_SIGNER_*` env/file/KMS envelope).
9. **Breaking `amount_minor` + server-bound order metadata:** Rename HTTP/SDK payment field `amount` → `amount_minor` in v2 (reject bare `amount` to prevent silent 100× bugs) and lock `action` + `metadata_hash` inside `OrderStore` and gateway order `notes` at `/create-order`. Remove hardcoded static `MIN_AMOUNT = 100` from v2 validation (enforced by on-chain `PaymentPolicy`).
10. **SSE split & worker topology:** Split SSE into (a) public capability-token-scoped per-order stream (`GET /orders/:orderId/events?token=<hmac>`) for `DemoPage` and (b) admin-only global log stream (`GET /admin/events`). Bridge worker pipeline events over Redis Pub/Sub so the BullMQ worker runs in-process in dev or as a standalone process (`worker.ts`) in prod.
11. **Dashboard txns source & anchor mode:** `GET /dashboard/transactions` queries Postgres `settlements` primarily (immune to Nodely 5 NWU/s limit and Jan 2, 2027 paid time-travel), with optional Indexer ARC-28 backfill. Remove anchor mode from v2 `verifyAndCommit()` (`ALGO_APP_ID` mandatory in v2).
12. **Adapters scope:** Ship `RazorpayAdapter`, `StripeAdapter`, `PayUAdapter`, `PhonePeAdapter`, `GenericHmacAdapter`, and `X402Adapter` (ISO-4217 settlement currency in APC-2; uses `ALGORAND_TESTNET_CAIP2` / `ALGORAND_MAINNET_CAIP2` constants or `"algorand:*"` glob).

---

## 5. Mandatory Design Decisions & Cross-Layer Contracts

### 5.1 Repository Layout & Workspace Coupling
Add a root `package.json` with npm workspaces (`["sdk", "backend", "frontend"]`) in Phase 0 so `backend/` consumes local `@algopayoracle/oracle-sdk` instead of pulling `^1.0.6` from npm. Add root `.gitignore` rules for `*.zip`, `.env`, `dist/`, and `coverage/`. Leave existing `*.zip` files untouched on disk.

### 5.2 APC-2 Canonical Digest & Validation Rules

**Canonical ID & input rules (`validate.ts` & on-chain):**
- `provider`: lowercase regex `/^[a-z0-9_-]{1,32}$/` (forbids `:`). `"unknown"` permitted only in explicit local dev/demo flows.
- `payment_id`: non-empty UTF-8 string with no ASCII control chars (`0x00–0x1f`, `0x7f`), max 95 UTF-8 bytes when paired with max-length provider.
- `canonical_id`: `provider !== "unknown" ? `${provider}:${payment_id}` : payment_id`, **hard-capped at `128` UTF-8 bytes** (`Buffer.byteLength(canonical_id, "utf8") <= 128` in SDK AND `assert canonical_id.native.bytes.length <= UInt64(128)` on-chain).
- `action`: non-empty UTF-8 string, max `64` UTF-8 bytes (exact `"*"` reserved for wildcard `PaymentPolicy` box only — rejected as a `verify_payment()` payment action!).
- `currency`: 3-char uppercase ASCII ISO-4217 matching `/^[A-Z]{3}$/`.
- `amount_minor`: positive safe integer in exact currency minor units (`10050` for ₹100.50 INR / `$100.50` USD; `500` for ¥500 JPY; `1234` for 1.234 KWD). Reject bare `amount` in v2 APIs.
- `metadata_hash`: fixed **32 bytes** (defaults to 32 zero bytes when omitted).

**`APC2_DIGEST` (exact 32-byte SHA-256 over length-prefixed, domain-separated frame):**
```text
APC2_DIGEST = SHA256(
  "AlgoPay:APC2:"             // 13 B ASCII literal
  || genesis_hash             // 32 B raw (Global.genesis_hash on-chain)
  || app_id                   //  8 B uint64 big-endian
  || scheme_id                //  1 B uint8
  || uint16be(len(canonical_id_utf8)) || canonical_id_utf8   // <= 130 B
  || uint16be(len(action_utf8))       || action_utf8         // <=  66 B
  || currency_ascii           //  3 B uppercase ASCII
  || amount_minor             //  8 B uint64 big-endian
  || timestamp                //  8 B uint64 big-endian (exact UTC seconds, NO -30s backdate)
  || expires_at               //  8 B uint64 big-endian (timestamp + ttl_secs)
  || metadata_hash            // 32 B SHA-256 commitment
)
```
No `MX` prefix. Every scheme signs the exact 32-byte `APC2_DIGEST`.

**Scheme Registry (`scheme_id: uint8`):**

| `scheme_id` | Name | Pubkey Bytes | Sig Bytes | Bitmask (`1 << (scheme_id - 1)`) | Status |
|---|---|---:|---:|---:|---|
| `0x01` | Ed25519 (legacy) | 32 | 64 | `0x01` | Phase 1 |
| `0x02` | Falcon-1024 (FN-DSA, **default**) | 1,793 | ~1,232–1,280 (exact wire framing verified in Phase 1 Task 0/1) | `0x02` | Phase 1 |
| `0x03` | BLS12-381 Quorum (`t`-of-`n`) | 96 (G2) / oracle | 48 (G1 agg) | `0x04` | Phase 4 |
| `0x04` | Hybrid Ed25519 + Falcon-1024 | 1,825 (`ed[32] \|\| falcon[1793]`) | ~1,296–1,344 (`ed[64] \|\| falcon_sig`) | `0x08` | Phase 1 |
| `0x05` | ML-DSA-65 (FIPS 204) | 1,952 | 3,309 (**>2,048 B app args — chunked staging required**) | `0x10` | Reserved (post-Jan 2027) |
| `0x06` | Falcon-512 | 897 | ~666 | `0x20` | Reserved (post-Jan 2027) |

**Key-ID Indirection:**
`oracle_key_id = SHA512_256("AlgoPay:Key:" || scheme_id[1] || pubkey)` (always 32 bytes).

**Hybrid (`0x04`) Max App-Call Argument Size Proof:**
- 4 B selector + 130 B `canonical_id` + 66 B `action` + 3 B `currency` + 8 B `amount_minor` + 8 B `timestamp` + 8 B `expires_at` + 32 B `metadata_hash` + 32 B `oracle_key_id` + (2 + 64 + 1,280) B `signature` = **1,637 bytes** (**411 B headroom** below 2,048 B). Total args = 10 (≤ 16).

**`txn.note` & `txn.logs` Limits:**
- Never place full Falcon-1024 (~1,708 B b64) or Hybrid (~1,792 B b64) signatures or full APC-2 JSON in `txn.note`.
- Optional `txn.note` header MUST be `< 200` bytes (UTF-8 JSON): `{"v":2,"s":<scheme_id>,"k":"<b64url(key_id[0..16])>","r":"<b64url(sha256(canonical_id)[0..16])>"}` (~80 B). Clients MAY omit `txn.note`.
- ARC-28 `PaymentVerifiedV2` event emitted via `arc4.emit`:
  ```python
  class PaymentVerifiedV2(arc4.Struct):
      canonical_id:   arc4.String           # <= 128 B (+2 len +2 offset)
      action:         arc4.String           # <=  64 B (+2 len +2 offset)
      currency:       arc4.StaticBytes[3]   #   3 B
      amount_minor:   arc4.UInt64           #   8 B
      timestamp:      arc4.UInt64           #   8 B
      expires_at:     arc4.UInt64           #   8 B
      scheme_id:      arc4.UInt8            #   1 B
      oracle_key_id:  arc4.StaticBytes[32]  #  32 B
      metadata_hash:  arc4.StaticBytes[32]  #  32 B
      signer_bitmask: arc4.UInt64           #   8 B (0 for single-oracle/hybrid; popcount>=t for BLS)
  ```
  Max event log size: `4 + 130 + 66 + 4 + 3 + 8 + 8 + 8 + 1 + 32 + 32 + 8` = **304 B** (+ 5 B ABI return log = **309 B**, 30% of 1,024 B cap).
- Contract reads `oracle.scheme_id` from the oracle registry box (never trusts a caller-supplied `scheme_id`), computes `APC2_DIGEST` with `oracle.scheme_id`, checks `(policy.allowed_scheme_mask & (1 << (oracle.scheme_id - 1))) != 0`, and if `policy.hybrid_threshold_minor > 0 && amount_minor >= policy.hybrid_threshold_minor`, requires `oracle.scheme_id == SCHEME_HYBRID` (or `SCHEME_BLS_QUORUM` in Phase 4).

**APC-2 JSON Credential Schema (off-chain / API / DB artifact — NOT placed in `txn.note`):**
```json
{
  "apc": "2",
  "scheme_id": 2,
  "oracle_key_id": "<base64 32B>",
  "provider": "razorpay",
  "payment_id": "pay_N1X8y3m9Z2vA",
  "canonical_id": "razorpay:pay_N1X8y3m9Z2vA",
  "action": "unlock",
  "currency": "INR",
  "amount_minor": 10050,
  "timestamp": 1766758000,
  "expires_at": 1766758300,
  "metadata_hash": "<base64 32B>",
  "chain": "algorand",
  "network": "testnet",
  "genesis_hash": "<base64 32B>",
  "app_id": 482910482,
  "signature": "<base64>",
  "signer_bitmask": "0"
}
```
(`signer_bitmask` is a decimal string to preserve full 64-bit precision in JS/JSON.)

### 5.3 Strict Revocation, Timestamps & Replay-Lock Retention
- Oracle statuses: `ORACLE_ACTIVE = 1`, `ORACLE_REVOKED = 2`.
- **On-chain:** `verify_payment` asserts `oracle.status == ORACLE_ACTIVE`. ALL submissions from non-`ACTIVE` oracles are rejected unconditionally — `timestamp < revoked_at` is **never** accepted.
- `revoked_at` is audit metadata only; `delete_revoked_oracle(oracle_key_id)` requires `oracle.status == ORACLE_REVOKED` (and `Global.latest_timestamp >= revoked_at + REVOCATION_AUDIT_SECS` unless `paused == 1`; default `REVOCATION_AUDIT_SECS = 300`).
- **Signing:** `OracleSigner` signs exact UTC seconds (`Math.floor(Date.now() / 1000)`) with **zero** backdating. Default `ttlSecs = 300`, explicit `expires_at = timestamp + ttlSecs`.
- **On-chain timestamp checks (underflow-safe):**
  - `CLOCK_SKEW_SECS = 30`
  - `GRACE_BUFFER_SECS = 60`
  - If `timestamp > Global.latest_timestamp`: assert `timestamp - Global.latest_timestamp <= CLOCK_SKEW_SECS`
  - Assert `expires_at > timestamp`
  - Assert `expires_at - timestamp <= policy.max_ttl_secs`
  - Assert `Global.latest_timestamp <= expires_at`
- **Replay-lock retention & pruning:**
  - `prunable_after = max(expires_at + GRACE_BUFFER_SECS, Global.latest_timestamp + policy.min_lock_retention_secs)` (stored as 8 B `UInt64` in `b"r:" + sha256(canonical_id)[32]`).
  - `prune_expired_locks(lock_hashes: DynamicArray[StaticBytes[32]])` is **permissionless**: for each hash, if the box exists and `Global.latest_timestamp > prunable_after`, delete the box (reclaimed MBR stays inside the contract account). Returns count of deleted boxes. Silently skips non-existent or not-yet-prunable boxes? **Decision:** skip non-existent / still-locked entries without reverting the whole batch so concurrent keepers do not grief each other (emit/return deleted count).
- **Historical verification (`ProofVerifier.verifyOnChain`):** Checks `txType === "appl"`, `applicationId === expectedAppId`, `genesisHash === expectedGenesisHash` (resolved from `opts.expectedGenesisHash` or network config), `confirmedRound > 0`, and decoded ARC-28 `PaymentVerifiedV2` event in `txn.logs` (asserting `roundTime <= event.expires_at` and optional `expectedKeyId` / `expectedAction` / `expectedCurrency` / `minAmountMinor` filters). **Never** reads `txn.note` for verification validity. Legacy v1 txns use the separate `ProofVerifier.verifyLegacyV1Txn(txId, { expectedAppId, ... })`.

### 5.4 Box Topologies & Exact MBR Math

Formula: `MBR = 2,500 + 400 × (key_len + value_len)` µALGO.

| Box Prefix & Key | Key Len | Value Struct & Max Len | Exact MBR (µALGO / ALGO) |
|---|---:|---|---|
| `b"o:" + oracle_key_id[32]` (`0x01` Ed25519) | 34 B | `OracleRecord` (24 B header + 32 B = 56 B) | **38,500 µALGO** (0.0385 ALGO) |
| `b"o:" + oracle_key_id[32]` (`0x02` Falcon-1024) | 34 B | `OracleRecord` (24 B header + 1,793 B = 1,817 B) | **742,900 µALGO** (~0.743 ALGO) |
| `b"o:" + oracle_key_id[32]` (`0x03` BLS12-381 G2) | 34 B | `OracleRecord` (24 B header + 96 B = 120 B) | **64,100 µALGO** (0.0641 ALGO) |
| `b"o:" + oracle_key_id[32]` (`0x04` Hybrid) | 34 B | `OracleRecord` (24 B header + 1,825 B = 1,849 B) | **755,700 µALGO** (~0.756 ALGO) |
| `b"r:" + sha256(canonical_id)[32]` | 34 B | `prunable_after: UInt64` (8 B) | **19,300 µALGO** (~0.0193 ALGO) |
| `b"p:" + currency[3] + sha256(action)[32]` | 37 B | `PaymentPolicy` (fixed **42 B**) | **34,100 µALGO** (~0.0341 ALGO) |

*(`OracleRecord` ARC-4 header = `scheme_id` 1 + `status` 1 + `bls_index` 2 + `added_at` 8 + `revoked_at` 8 + `DynamicBytes` offset 2 + `DynamicBytes` length 2 = **24 B**. `PaymentPolicy` = `min_amount_minor` 8 + `max_amount_minor` 8 + `max_ttl_secs` 8 + `min_lock_retention_secs` 8 + `allowed_scheme_mask` 1 + `hybrid_threshold_minor` 8 + `enabled` 1 = **42 B**.)*

**MBR Float Sizing Example:** At 1,000 tx/day with 72h (`259,200` s) `min_lock_retention_secs`, steady-state lock MBR ≈ `3,000 × 19,300` µALGO = **57.9 ALGO** floating inside the contract account (recycled continuously as `prune_expired_locks` runs hourly). TestNet/demo wildcard policies can use `min_lock_retention_secs = 60` for near-zero float.

**Policy Resolution Order (`verify_payment`):**
1. Reject `action == "*"` unconditionally (`"wildcard action reserved"`).
2. Check exact box `b"p:" + currency[3] + sha256(action)[32]`.
3. If exact box exists: use it (if `enabled == False`, **abort** — do NOT fall back to wildcard!).
4. If exact box does not exist: check wildcard box `b"p:" + currency[3] + sha256(b"*")[32]`.
5. If wildcard box missing or `enabled == False`: abort (`"policy not found"` / `"policy disabled"`).

**MBR Funding & Treasury Controls:**
- **Optional grouped MBR funding:** `add_oracle`, `set_policy`, and `verify_payment` remain single-ABI-call methods. If a caller prepends a `Payment` transaction immediately preceding the app call (`Txn.group_index > 0` and `gtxn[idx - 1].type == Payment` and `gtxn[idx - 1].receiver == Global.current_application_address`), the contract helper asserts `rekey_to == zero_address` and `close_remainder_to == zero_address`. Algorand consensus enforces total MBR sufficiency natively at group end. Readonly helpers `get_oracle_mbr(scheme_id)`, `get_policy_mbr()`, and `get_lock_mbr()` return exact µALGO values so SDK clients auto-prepend the delta payment when contract headroom is insufficient.
- **Guarded treasury withdrawal:** `withdraw_excess_mbr(receiver: arc4.Address, amount: arc4.UInt64)`:
  - Admin-only (`Txn.sender == self.admin_address.value`).
  - Constant `SAFETY_BUFFER_MICROALGO = 100_000` (0.1 ALGO).
  - Asserts `amount > 0` and `app_addr.balance >= app_addr.min_balance + SAFETY_BUFFER_MICROALGO + amount`.
  - Emits inner `itxn.Payment(receiver=receiver.native, amount=amount.native, fee=0, close_remainder_to=Global.zero_address, rekey_to=Global.zero_address)`.

### 5.5 Governance & Upgrade Guardrails
Global state slots (6 uint64 + 2 bytes = **371,000 µALGO** creator MBR; `Global.genesis_hash` read natively):
- `total_verified: UInt64`
- `oracle_count: UInt64` (total boxes including revoked)
- `active_oracle_count: UInt64` (ACTIVE only)
- `paused: UInt64` (`0` live, `1` paused)
- `immutable: UInt64` (`0` mutable, `1` permanently locked — MainNet mode)
- `quorum_threshold: UInt64` (`0` disabled until Phase 4)
- `admin_address: Bytes` (32 B account bytes)
- `pending_admin: Bytes` (32 B zero address when unset)

Lifecycle methods:
- `create()`: sets `admin_address = Txn.sender`, `pending_admin = zero_address`, `paused = 0`, `immutable = 0`, all counters `0`.
- `propose_admin(new_admin)` / `accept_admin()` / `cancel_admin_transfer()`: two-step handoff; `new_admin != zero_address`.
- `set_paused(paused: Bool)`: admin-only circuit breaker.
- `lock_immutable()`: admin-only irreversible MainNet lock (`immutable = 1`).
- `update_application()` (`allow_actions=["UpdateApplication"]`): requires `Txn.sender == admin_address`, `immutable == 0`, AND `paused == 1`.
- `delete_application()` (`allow_actions=["DeleteApplication"]`): requires `Txn.sender == admin_address`, `immutable == 0`, `paused == 1`, AND `active_oracle_count == 0`.
- `clear_state_program`: returns `True` (no local state).

### 5.6 Opcode Budgets & Fee Pooling
- Replace external 3×`nop()` group padding with `ensure_budget(budget, fee_source=OpUpFeeSource.GroupCredit)`. Delete `nop()` from the public ABI.
- **Initial budget targets (calibrated via `simulate` in Phase 1):**
  - `SCHEME_ED25519 (0x01)`: `ensure_budget(2200)` → ~3 inner OpUp txns
  - `SCHEME_FALCON1024 (0x02)`: `ensure_budget(2000)` → ~2 inner OpUp txns
  - `SCHEME_HYBRID (0x04)`: `ensure_budget(4000)` → ~5 inner OpUp txns
  - `SCHEME_BLS_QUORUM (0x03)`: `ensure_budget(4500)` → ~6 inner OpUp txns (Phase 4)
- **Fee calculation:** `outerFee = senderBaseFee + (opUpCount * minFee)`, where `senderBaseFee = 3_000n` if the submitter account uses native Falcon-1024 auth, else `max(minFee, 1_000n)`. Because the production submitter is decoupled to an Ed25519 hot fee-payer wallet, `senderBaseFee` is `1,000 µALGO` in normal operation. Never reuse a single mutated `params` object across group transactions.

### 5.7 Checkout vs. Webhook Deduplication & Order Binding
Postgres `settlements` table:
```sql
CREATE TABLE settlements (
  canonical_id    TEXT PRIMARY KEY,
  provider        TEXT NOT NULL,
  payment_id      TEXT NOT NULL,
  order_id        TEXT,
  amount_minor    BIGINT NOT NULL CHECK (amount_minor > 0),
  currency        CHAR(3) NOT NULL,
  action          TEXT NOT NULL,
  metadata_hash   BYTEA NOT NULL CHECK (octet_length(metadata_hash) = 32),
  scheme_id       SMALLINT,
  status          TEXT NOT NULL CHECK (status IN ('queued','signing','submitting','confirmed','failed','dead_letter')),
  tx_id           TEXT,
  apc2_json       JSONB,
  error_code      TEXT,
  attempts        INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at    TIMESTAMPTZ
);
```
- **Server-bound order metadata:** `POST /create-order` accepts `{ amount_minor, currency, action, metadata_hash? }`, stores them in `OrderStore` (and attaches `action` / `metadata_hash` inside gateway order `notes`), and returns `{ provider, order_id, amount_minor, currency, key_id, sse_token }`. `POST /verify-payment` reads `amount_minor`, `currency`, `action`, and `metadata_hash` strictly from `OrderStore.consume(order_id)` — never from client input.
- **Deduplication:** Both `POST /verify-payment` and `POST /webhook/:provider` run `INSERT INTO settlements (...) VALUES (...) ON CONFLICT (canonical_id) DO NOTHING RETURNING *`.
  - Inserted → enqueue BullMQ job with collision-free sanitized **`jobId = settle_${sha256Hex(canonical_id)}`** (BullMQ forbids `:` in custom IDs!).
  - Conflict → query existing row: return HTTP `200` `{ success: true, deduplicated: true, canonical_id, status, txId, apc2, explorerUrl }` if `confirmed`, else HTTP `202` `{ accepted: true, deduplicated: true, canonical_id, status, jobId }`.
- **Crash recovery:** If the worker receives on-chain `"payment already processed"`, look up the confirmed tx (via Indexer ARC-28 `PaymentVerifiedV2` log scan for `canonical_id` / `check_payment`) before failing so DB converges to `confirmed`.

### 5.8 Key Custody & SSE Architecture
- **Key separation:**
  - `FEE_PAYER_MNEMONIC` (Ed25519 hot wallet): pays fees & optional MBR top-ups; cannot sign `APC2_DIGEST`.
  - `ORACLE_SIGNER_KIND` (`falcon_local` | `hybrid_local` | `kms_ed25519` | `envelope_falcon` | `local_mnemonic` dev-only): holds signing key material separately, zeroes buffers after signing.
  - `admin_address` (off-server Pera/Defly/Lute/Falcon wallet or multisig): NEVER held on backend or frontend env vars.
- **Split SSE:**
  - Public `GET /orders/:orderId/events?token=<hmac>`: short-lived HMAC-SHA256 capability token minted at `/create-order` (bound to `order_id` + expiry); emits ONLY sanitized pipeline state transitions (`queued`, `signing`, `simulated`, `submitting`, `confirmed`, `failed`) for that single `order_id`. Client count capped (e.g., max 200 global, 3 per IP).
  - Admin `GET /admin/events`: mounted on isolated `adminApp` (`ADMIN_PORT=5001`, loopback/VPC), protected by mTLS or short-lived session token; streams Pino-redacted developer logs.
  - Worker publishes events to Redis Pub/Sub channel `algopay:order-events` so API and worker can run in separate processes.

---

## 6. Architecture & Data Flow

```text
  [Operator Wallet (Pera/Defly/Falcon)] ──direct signed txns──► [AlgoPayOracleV2 (AVM v12+)]
                                                                       ▲
  [Merchant Frontend] ──/create-order──► [Public API (app.ts)]         │ (single app call,
         │                ◄─sse_token─►   │  ├─ OrderStore (Redis/PG)  │  <=200B note header,
         │                                │  └─ settlements (PG PK)    │  ARC-28 log <=309B,
  [Razorpay/Stripe/PayU/                  ▼                            │  ensure_budget)
   PhonePe/x402] ──webhook/callback──► [BullMQ (jobId=settle_<sha256>)]│
                                          │                            │
                                          ▼                            │
                                  [Settlement Worker] ─────────────────┘
                                   (policy cache 60s -> sign APC-2 UTC ->
                                    simulate -> submit via Fee-Payer -> Pub/Sub)
                                          │
                                          ▼
  [Isolated adminApp (:5001)] ◄── [Reconciler (5m)] + [MBR Keeper (1h): prune_expired_locks()]
```

---

## 7. What's Left to the Builder (Explicitly Tunable Decisions)
1. **Exact Falcon-1024 byte framing & `op.falcon_verify` stub signature** against installed `puyapy` 5.10.x / `algorand-python` 4.x and `go-algorand` test vectors (compressed vs 1,232 vs 1,280 B).
2. **Exact `ensure_budget()` values** per scheme measured via `algod.simulate()`.
3. **Exact JS/WASM Falcon-1024 package** for browser/Node signing & verification (verify audit status, Node 24 + Vite compatibility, and exact AVM wire compatibility in Phase 2 Task 0 before committing to a dependency).
4. **Exact `REVOCATION_AUDIT_SECS`** before `delete_revoked_oracle` (default `300` s, bypassed when `paused == 1`).
5. **Admin HTTP auth mechanism on `adminApp.ts`**: mTLS vs short-lived OIDC/JWT + HttpOnly cookie (only protects `/admin/status`, `/admin/events`, `/admin/locks/prune`, `/admin/reconcile/trigger` — no on-chain admin keys live on server).
6. **Backend SQL layer:** lightweight `pg` + versioned SQL migrations (recommended) vs Drizzle.
7. **TS test runner:** Vitest (recommended for Phases 2–3); keep existing Jest for Phase 0 hotfixes.
8. **HTTP framework:** keep Express 4 in Phase 0; upgrade to Express 5 in Phase 3.
9. **Default seeded `hybrid_threshold_minor` values** per currency at deploy (e.g., INR `10_000_000` paise = ₹1,00,000; USD `100_000` cents = `$1,000`).

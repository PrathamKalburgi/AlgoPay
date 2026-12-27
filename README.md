# AlgoPay v2.1 — Payment-to-Fulfillment Evidence & Safe Recovery

> Off-chain-first, cryptographically verifiable payment-to-fulfillment evidence and safe recovery for agentic commerce — with optional post-quantum Algorand anchoring.

**Every payment attempt, settlement fact, resource delivery, and remedy chains into one tamper-evident receipt trail.**

[Live App](https://algopay-oracle.vercel.app) · [Simulated Recovery Demo](https://algopay-oracle.vercel.app/#/demo) · [Dashboard & Explorer](https://algopay-oracle.vercel.app/#/dashboard) · [TestNet Anchor `#782200127`](https://lora.algokit.io/testnet/application/782200127) · [API Health](https://algopay-oracle.onrender.com/health/ready) · [SDK `v2.1.0` Release](https://github.com/PrathamKalburgi/AlgoPay-Oracle/releases/tag/v2.1)

---

## Why AlgoPay Pivoted to Evidence & Safe Recovery

Modern payment protocols (like x402 `settlement_pending`, Razorpay, and Stripe) already handle retries and settlement broadcasts — the unsolved gap happens **after** payment submission:

- Did the payment actually settle, or did the HTTP response drop mid-flight?
- Did the agent actually receive the paid resource (`DELIVERED` vs `DELIVERY_UNCONFIRMED`)?
- How do you retry safely with **zero duplicate charges**?
- How do you record `MANUAL_REVIEW`, refunds, and remedies without mutating or forging history?

**AlgoPay v2.1** works **100% off-chain by default** (no Algorand wallet, ALGO funding, or smart contract required to adopt) and keeps **Algorand on-chain attestation** (`AlgoPayOracleV2`, Falcon-1024, ARC-28 `PaymentVerifiedV2`) as an **optional terminal anchoring layer** for high-value or compliance-grade proofs.

---

## Live Deployment (Algorand TestNet)

| Component | Target |
|---|---|
| **Frontend (Vercel)** | https://algopay-oracle.vercel.app *(UI anchor toggle defaults to **OFF** — off-chain-first)* |
| **Backend + Recovery Workers (Render)** | https://algopay-oracle.onrender.com (`/health/live`, `/health/ready`, `/cases`, `/demo/simulate`) |
| **Optional Terminal Anchor (`AlgoPayOracleV2`)** | [`#782200127`](https://lora.algokit.io/testnet/application/782200127) · AVM v12 · ARC-56 · `{ ints: 8, bytes: 2 }` · Falcon-1024 PQ (`ALGOPAY_ANCHOR_ENABLED=true` on Render for live demo toggle) |
| **Data Layer** | PostgreSQL 18 (append-only evidence, hash-chained receipts, transactional outbox) + Valkey/Redis (`noeviction`, BullMQ + SSE wake-ups) |

---

## Interface Preview

### Architecture Flow (`v2.1`)

![AlgoPay v2.1 Architecture](docs/images/architecture-v2.1.png)

### Hero — Off-Chain Evidence & Safe Recovery

![AlgoPay v2.1 Hero](docs/images/hero-landing.png)

### Cryptographic Agility (Post-Quantum Default)

![Cryptographic Agility](docs/images/crypto-agility-v2.jpg)

### Simulated Payment-to-Fulfillment Demo (`/#/demo`)

![Simulated Recovery Demo](docs/images/live-demo-v2.1.png)

> Interactive **Flow A** (dropped-response recovery with zero second charge), **Flow B** (`MANUAL_REVIEW` + signed off-chain `REFUND_CONFIRMED` remedy + live cross-context rejection check), **Happy Path**, **Tamper Test**, optional `#782200127` anchor toggle, and **`EvidenceBundle` JSON** export.

### Oracle Dashboard & 3-Axis Recovery Cases (`/#/dashboard`)

![Oracle Dashboard](docs/images/dashboard-v2.1.png)

### Verification Explorer

![Verification Explorer](docs/images/verification-explorer-v2.png)

> Verify 52-char Algorand TXIDs (ARC-28 `PaymentVerifiedV2` logs only), `APC-2` credentials, standalone `StatusReceipt` records, or full **`EvidenceBundle` JSON** offline in the browser.

### Direct Wallet Governance (Zero Server Admin Keys)

![Direct Wallet Governance](docs/images/wallet-governance.png)

> Deploy fresh `AlgoPayOracleV2` contracts, fund MBR float, manage oracle keys, update policies (BLS bit `0x04` excluded), transfer admin, or lock immutability directly from Pera, Defly, or Lute.

---

## Core Design Invariants

### 1. Three Orthogonal State Axes (Never Overloaded)

| Axis | States | Guarantee |
|---|---|---|
| **`PaymentState`** *(External rail truth)* | `PREPARED` → `SUBMITTED` → `SETTLEMENT_PENDING` \| `UNKNOWN` → `RECONCILING` → `SETTLED` \| `FAILED` \| `MANUAL_REVIEW` *(+ append-only compensating projections: `REFUND_PENDING`, `PARTIALLY_REFUNDED`, `REFUNDED`, `DISPUTED`, `REVERSED`)* | Pre-submit failure (`FAILED`) is distinct from post-submit uncertainty (`UNKNOWN` / `SETTLEMENT_PENDING`). Timeout **never** initiates a second payment. |
| **`FulfillmentState`** *(Resource delivery truth)* | `NOT_STARTED` → `IN_PROGRESS` → `DELIVERY_UNCONFIRMED` → `DELIVERED` \| `FAILED` \| `REMEDY_REQUIRED` \| `REMEDIED` | A settled payment whose response dropped becomes `DELIVERY_UNCONFIRMED` for safe idempotent replay or remedy without re-charging. |
| **`AttestationState`** *(Optional Algorand anchor)* | `SKIPPED_OFFCHAIN_ONLY` \| `NOT_REQUESTED` → `QUEUED` → `SUBMITTED` → `CONFIRMED` \| `FAILED` | Only enters `QUEUED` when anchoring is enabled **and** `PaymentState === SETTLED`. Intermediate states never touch Algorand. |

### 2. Strict Domain Separation (`StatusReceipt` ≠ `APC-2`)

- **Lifecycle receipts** use canonical length-prefixed binary preimage domain **`"AlgoPay:StatusReceipt:v1:"`** (`sdk/src/statusReceipt.ts`) chaining `sequence` (`1..N`), `previous_receipt_hash`, `payment_terms_fingerprint`, `merchant_metadata_hash`, `source_evidence_hash`, all 3 state axes, `scheme_id` (`1 | 2 | 4`), and `oracle_key_id`.
- **Terminal payment credentials (`APC-2`)** keep domain **`"AlgoPay:APC2:"`** unchanged (`contracts/v2/crypto.py` & `sdk/src/apc2.ts`).
- A signed `UNKNOWN`, `SETTLEMENT_PENDING`, `DELIVERY_UNCONFIRMED`, `MANUAL_REVIEW`, or `REFUND_CONFIRMED` receipt **always fails** `ProofVerifier.verifyOffchain()`.

### 3. Compensating Actions Guardrail

- Actions matching `refund`, `reversal`, `chargeback`, `remedy` (or prefixed `refund:`, `reversal:`, `chargeback:`, `remedy:`) are **rejected by default** in both `ProofVerifier.verifyOffchain()` and `ProofVerifier.verifyOnChain()` unless `{ allowCompensating: true }` is explicitly passed.
- Refunds and remedies live exclusively as signed off-chain `SettlementStatusReceipt` records appended to the case's hash chain — original `SETTLED` receipts and any on-chain `tx_id` stay immutable.

### 4. Transactional Outbox & Separate Workers

- Every state transition commits atomically inside **one Postgres transaction**: validate transition → append `evidence_events` → sign & insert `status_receipts` → update `payment_cases` → insert `outbox_jobs`.
- **`outboxPublisher`** uses a **2-phase lease** (`FOR UPDATE SKIP LOCKED` → bump `next_attempt_at` → commit/release → publish to BullMQ outside DB tx) so Redis downtime never loses committed evidence.
- **`reconciliationWorker`** handles `reconcile-payment` and `reconcile-fulfillment` ONLY (read-only lookup, exponential backoff → `MANUAL_REVIEW`, never triggers a second payment).
- **`settlementWorker`** handles `attest-settlement` ONLY (signs terminal `APC-2` and submits `PaymentVerifiedV2` to `#782200127` when anchoring is enabled).
- **`GET /cases/:caseId/events`** replays durably from Postgres via `Last-Event-ID` / `?afterSequence=`.

---

## Install & Use `@algopayoracle/oracle-sdk` v2.1.0

> **Distribution note:** During an npmjs.com 72-hour security cooldown, install directly from the GitHub Release tarball (OIDC Trusted Publishing workflow is pre-wired at `.github/workflows/publish-sdk.yml` for npmjs.com activation):

```bash
npm install https://github.com/PrathamKalburgi/AlgoPay-Oracle/releases/download/v2.1/algopayoracle-oracle-sdk-2.1.0.tgz
```

### Off-Chain-First `StatusReceipt` & Evidence Verification (Zero Wallet/RPC Needed)

```ts
import {
  FalconOracleSigner,
  computePaymentTermsFingerprint,
  signStatusReceipt,
  verifyEvidenceBundle,
  ProofVerifier,
} from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSeed(seedBytes);
const termsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/x402/resource/market-report",
  amount_minor: 10000,
  currency: "INR",
});

// Sign a hash-chained lifecycle receipt (off-chain, zero ALGO cost)
const r1 = await signStatusReceipt(signer, {
  receipt_id: "rcpt_01",
  case_id: "case_01",
  canonical_id: "x402:pay_01",
  sequence: 1,
  event_type: "DELIVERY_UNCONFIRMED",
  payment_state: "SETTLED",
  fulfillment_state: "DELIVERY_UNCONFIRMED",
  attestation_state: "SKIPPED_OFFCHAIN_ONLY",
  observed_at: Math.floor(Date.now() / 1000),
  source: "resource_server",
  source_event_id: "srv_drop_01",
  payment_terms_fingerprint: termsFp,
  merchant_metadata_hash: "0".repeat(64),
  source_evidence_hash: evidenceHashHex,
  previous_receipt_hash: "0".repeat(64),
});

// Cross-context guarantee: status receipts ALWAYS fail as APC-2 payment credentials
const verifier = new ProofVerifier({ network: "testnet" });
const asApc2 = verifier.verifyOffchain(r1 as never, {
  expectedOraclePublicKey: signer.publicKey,
});
// asApc2.valid === false
```

### Verify an Exported `EvidenceBundle` via CLI

```bash
npx algopay verify-bundle algopay-evidence-case_01.json
# Optional: also verify terminal Algorand txId against TestNet Indexer
npx algopay verify-bundle algopay-evidence-case_01.json --on-chain --expected-app-id 782200127
```

Browser-only verifiers can import `@algopayoracle/oracle-sdk/verify` (zero `node:*` or `algosdk` imports).

---

## API Surface

| Endpoint | Purpose |
|---|---|
| `POST /demo/simulate` | Simulate **Flow A** (`dropped_response`), **Flow B** (`manual_review`), or `happy_path` (optional `anchoring_enabled`, defaults `false`) |
| `POST /demo/simulate/:caseId/retry` | Idempotent retry with same key (zero second payment) |
| `POST /demo/simulate/:caseId/remedy` | Append signed off-chain `REFUND_CONFIRMED` / `REMEDIED` receipt + real `ProofVerifier` rejection check |
| `POST /x402/resource/:slug` | Paid x402 resource middleware (`Idempotency-Key`, never issues a second `402`) |
| `GET /cases` / `GET /cases/:caseId` | List & inspect 3-axis case projections |
| `GET /cases/:caseId/evidence` | Export self-contained `EvidenceBundle` JSON |
| `GET /cases/:caseId/events` | Durable cursor-based SSE replay (`Last-Event-ID` / `?afterSequence=`) |
| `POST /cases/:caseId/remedy` | Append signed off-chain compensating/remedy receipt |
| `GET /health/live` / `GET /health/ready` | Liveness & readiness probes (skips Algorand checks when `ALGOPAY_ANCHOR_ENABLED=false`) |

Existing v2.0 endpoints (`/create-order`, `/verify-payment`, `/webhook/*`, `/dashboard/*`, `/verify`) remain fully operational.

---

## Optional Algorand Terminal Anchoring (`AlgoPayOracleV2`)

| `scheme_id` | Scheme | Public Key | Box MBR (`µALGO`) | Status |
|---:|---|---:|---:|---|
| `1` | Ed25519 Legacy | `32 B` | `38,500` (`0.0385 ALGO`) | Supported classical fallback |
| `2` | **Falcon-1024 PQ** *(default)* | `1,793 B` | `742,900` (`0.7429 ALGO`) | Active on TestNet `#782200127` |
| `3` | BLS12-381 Quorum (G2) | `96 B` | `64,100` (`0.0641 ALGO`) | *Deferred — excluded from active policy masks (`0x04`)* |
| `4` | Hybrid Ed25519+Falcon | `1,825 B` | `755,700` (`0.7557 ALGO`) | Active above `hybrid_threshold_minor` |

- **Policy box:** `34,100 µALGO` (`0.0341 ALGO`) · **Replay-lock box:** `19,300 µALGO` (`0.0193 ALGO`, reclaimable via permissionless `prune_expired_locks`) · **Creator MBR:** `628,000 µALGO` (`0.6280 ALGO`, `extra_program_pages = 2`).
- **`ALGOPAY_ANCHOR_ENABLED=false` by default** in SDK and backend. Set `ALGOPAY_ANCHOR_ENABLED=true` + `ALGO_APP_ID=782200127` + `FEE_PAYER_MNEMONIC` to enable optional terminal anchoring.

---

## Repository Structure

```text
AlgoPay-Oracle/
├── sdk/                # @algopayoracle/oracle-sdk v2.1.0 (statusReceipt, ProofVerifier, x402, CLI)
├── backend/            # Express 5 + Postgres outbox + reconciliationWorker + settlementWorker + SSE
├── frontend/           # React 19 + Lusion template + simulated demo + 3-axis dashboard + wallet governance
├── contracts/          # PuyaPy AlgoPayOracleV2 (AVM v12, ARC-56) + LocalNet & TestNet #782200127 smoke tests
├── oracle-node/        # Deferred standalone mTLS BLS12-381 G1 signer
├── .github/workflows/  # publish-sdk.yml (npm OIDC Trusted Publishing, zero NPM_TOKEN)
└── docs/               # Architecture specs, ADRs, runbooks, Lusion design brief, live screenshots
```

## Local Development

```bash
npm install
npm run build --workspace=@algopayoracle/oracle-sdk && npm run test:sdk
npm run build --workspace=algopay-oracle-backend && npm run test:backend
npm run lint:frontend && npm run build:frontend

# Contract TestNet smoke test (read-only against #782200127)
contracts/.venv/Scripts/python.exe -m pytest contracts/tests/test_falcon_e2e_localnet.py contracts/tests/test_testnet_smoke.py -v
```

## Documentation

- [Umbrella v2.0 Architecture Spec](docs/superpowers/specs/2026-12-26-algopay-v2-overhaul-design.md)
- [MainNet PQ Admin Migration Runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [ADR 001: 2027 ML-DSA-65 Chunked Staging](docs/adr/001-2027-mldsa-chunked-staging.md)
- [Lusion Frontend Design Brief](docs/design/lusion-design-brief.md)

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.

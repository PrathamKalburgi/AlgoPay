# AlgoPay v2.1 — Payment Evidence & Safe Recovery

> Track what happens to a payment after it's submitted — settlement, resource delivery, retries, and refunds — as a signed, tamper-evident receipt trail. Works off-chain by default, with optional Algorand anchoring.

AlgoPay records every step of a payment as a hash-chained receipt (`StatusReceipt`). If an HTTP response drops, a payment times out, or a refund happens later, you can prove what occurred and retry safely without charging the buyer twice. You do **not** need an Algorand wallet, ALGO funds, or a smart contract to use it.

[Live App](https://algopay-oracle.vercel.app) · [Simulated Recovery Demo](https://algopay-oracle.vercel.app/#/demo) · [Dashboard & Explorer](https://algopay-oracle.vercel.app/#/dashboard) · [TestNet Anchor `#782200127`](https://lora.algokit.io/testnet/application/782200127) · [API Health](https://algopay-oracle.onrender.com/health/ready) · [SDK `v2.1.0` Release](https://github.com/PrathamKalburgi/AlgoPay-Oracle/releases/tag/v2.1)

For the design rationale behind this model, see **[Why AlgoPay Tracks Evidence & Safe Recovery](docs/why-evidence-and-recovery.md)**.

---

## How a Payment Flows

1. **Start & record:** A payment attempt is saved in PostgreSQL with a signed lifecycle receipt (`sequence = 1`).
2. **Track three separate states:** Money settlement (`PaymentState`), resource delivery (`FulfillmentState`), and optional Algorand anchoring (`AttestationState`) are tracked independently so a dropped response never looks like a failed payment.
3. **Recover without double-charging:** If a response drops or times out, read-only reconciliation checks the real status with exponential backoff and escalates to `MANUAL_REVIEW` if needed. Retries reuse the same idempotency key and never trigger a second charge.
4. **Export or optionally anchor:** Download a self-contained `EvidenceBundle` JSON to verify offline anywhere. If anchoring is enabled (`ALGOPAY_ANCHOR_ENABLED=true`) and the payment reaches `SETTLED`, a final `APC-2` credential is submitted to Algorand (`AlgoPayOracleV2`, `#782200127`).

---

## Live Deployment (Algorand TestNet)

| Component | Target |
|---|---|
| **Frontend (Vercel)** | https://algopay-oracle.vercel.app *(anchor toggle defaults to **OFF**)* |
| **Backend & Workers (Render)** | https://algopay-oracle.onrender.com (`/health/live`, `/health/ready`, `/cases`, `/demo/simulate`) |
| **Optional Terminal Anchor (`AlgoPayOracleV2`)** | [`#782200127`](https://lora.algokit.io/testnet/application/782200127) · AVM v12 · ARC-56 · `{ ints: 8, bytes: 2 }` · Falcon-1024 PQ (`ALGOPAY_ANCHOR_ENABLED=true` on Render for the live demo toggle) |
| **Data Layer** | PostgreSQL 18 (append-only evidence, hash-chained receipts, transactional outbox) + Valkey/Redis (`noeviction`, BullMQ + SSE wake-ups) |

---

## Interface Preview

### Architecture Flow (`v2.1`)

![AlgoPay v2.1 Architecture](docs/images/architecture-v2.1.png)

### Hero — Off-Chain Evidence & Safe Recovery

![AlgoPay v2.1 Hero](docs/images/hero-landing.png)

### Signing Schemes (Post-Quantum Default)

![Cryptographic Agility](docs/images/crypto-agility-v2.jpg)

### Simulated Payment-to-Fulfillment Demo (`/#/demo`)

![Simulated Recovery Demo](docs/images/live-demo-v2.1.png)

> Try **Flow A** (dropped-response recovery with zero second charge), **Flow B** (`MANUAL_REVIEW` + signed off-chain `REFUND_CONFIRMED` remedy + live cross-context rejection check), **Happy Path**, **Tamper Test**, optional `#782200127` anchor toggle, and **`EvidenceBundle` JSON** export.

### Dashboard & 3-State Cases (`/#/dashboard`)

![Oracle Dashboard](docs/images/dashboard-v2.1.png)

### Verification Explorer

![Verification Explorer](docs/images/verification-explorer-v2.png)

> Verify 52-char Algorand TXIDs (ARC-28 `PaymentVerifiedV2` logs only), `APC-2` credentials, standalone `StatusReceipt` records, or full **`EvidenceBundle` JSON** offline in the browser.

### Direct Wallet Governance (No Server Admin Keys)

![Direct Wallet Governance](docs/images/wallet-governance.png)

> Deploy fresh `AlgoPayOracleV2` contracts, fund MBR float, manage oracle keys, update policies (BLS bit `0x04` excluded), transfer admin, or lock immutability directly from Pera, Defly, or Lute.

---

## Core Rules at a Glance

### 1. Three Independent State Tracks

| Track | States | Rule |
|---|---|---|
| **`PaymentState`** *(money)* | `PREPARED` → `SUBMITTED` → `SETTLEMENT_PENDING` \| `UNKNOWN` → `RECONCILING` → `SETTLED` \| `FAILED` \| `MANUAL_REVIEW` *(+ append-only compensating projections: `REFUND_PENDING`, `PARTIALLY_REFUNDED`, `REFUNDED`, `DISPUTED`, `REVERSED`)* | Pre-submit failure (`FAILED`) is separate from post-submit uncertainty (`UNKNOWN` / `SETTLEMENT_PENDING`). Timeouts **never** start a second payment. |
| **`FulfillmentState`** *(delivery)* | `NOT_STARTED` → `IN_PROGRESS` → `DELIVERY_UNCONFIRMED` → `DELIVERED` \| `FAILED` \| `REMEDY_REQUIRED` \| `REMEDIED` | If a payment settles but the response drops, it becomes `DELIVERY_UNCONFIRMED` so you can replay or remedy without charging again. |
| **`AttestationState`** *(optional Algorand anchor)* | `SKIPPED_OFFCHAIN_ONLY` \| `NOT_REQUESTED` → `QUEUED` → `SUBMITTED` → `CONFIRMED` \| `FAILED` | Only enters `QUEUED` when anchoring is enabled **and** `PaymentState === SETTLED`. Intermediate states never touch Algorand. |

### 2. Separate Formats (`StatusReceipt` ≠ `APC-2`)

- **Lifecycle receipts** use prefix **`"AlgoPay:StatusReceipt:v1:"`** (`sdk/src/statusReceipt.ts`) and chain `sequence` (`1..N`), `previous_receipt_hash`, `payment_terms_fingerprint`, `merchant_metadata_hash`, `source_evidence_hash`, all 3 state tracks, `scheme_id` (`1 | 2 | 4`), and `oracle_key_id`.
- **Final payment proofs (`APC-2`)** use prefix **`"AlgoPay:APC2:"`** (`contracts/v2/crypto.py` & `sdk/src/apc2.ts`).
- A signed `UNKNOWN`, `SETTLEMENT_PENDING`, `DELIVERY_UNCONFIRMED`, `MANUAL_REVIEW`, or `REFUND_CONFIRMED` receipt **always fails** `ProofVerifier.verifyOffchain()`.

### 3. Refunds & Remedies Guardrail

- Actions matching `refund`, `reversal`, `chargeback`, `remedy` (or prefixed `refund:`, `reversal:`, `chargeback:`, `remedy:`) are **rejected by default** in both `ProofVerifier.verifyOffchain()` and `ProofVerifier.verifyOnChain()` unless `{ allowCompensating: true }` is explicitly passed.
- Refunds and remedies are appended as signed off-chain `StatusReceipt` entries — original `SETTLED` receipts and any on-chain `tx_id` stay unchanged.

### 4. Atomic Writes & Separate Workers

- Every state change runs in **one Postgres transaction**: validate transition → append `evidence_events` → sign & insert `status_receipts` → update `payment_cases` → insert `outbox_jobs`.
- **`outboxPublisher`** uses a 2-phase lease (`FOR UPDATE SKIP LOCKED` → bump `next_attempt_at` → commit/release → publish to BullMQ outside DB tx) so Redis downtime never loses committed evidence.
- **`reconciliationWorker`** handles `reconcile-payment` and `reconcile-fulfillment` only (read-only lookup, exponential backoff → `MANUAL_REVIEW`, never sends a second payment).
- **`settlementWorker`** handles `attest-settlement` only (signs terminal `APC-2` and submits `PaymentVerifiedV2` to `#782200127` when anchoring is enabled).
- **`GET /cases/:caseId/events`** replays stored events from Postgres via `Last-Event-ID` / `?afterSequence=`.

---

## Install & Use `@algopayoracle/oracle-sdk` v2.1.0

```bash
npm install https://github.com/PrathamKalburgi/AlgoPay-Oracle/releases/download/v2.1/algopayoracle-oracle-sdk-2.1.0.tgz
```

### Sign & Verify Receipts Off-Chain (No Wallet or RPC Needed)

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

// Status receipts NEVER pass as APC-2 final payment proofs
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

## API Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /demo/simulate` | Simulate **Flow A** (`dropped_response`), **Flow B** (`manual_review`), or `happy_path` (optional `anchoring_enabled`, defaults `false`) |
| `POST /demo/simulate/:caseId/retry` | Idempotent retry with the same key (zero second payment) |
| `POST /demo/simulate/:caseId/remedy` | Append signed off-chain `REFUND_CONFIRMED` / `REMEDIED` receipt + live `ProofVerifier` rejection check |
| `POST /x402/resource/:slug` | Paid x402 resource middleware (`Idempotency-Key`, never returns a second `402`) |
| `GET /cases` / `GET /cases/:caseId` | List & inspect 3-state case projections |
| `GET /cases/:caseId/evidence` | Export self-contained `EvidenceBundle` JSON |
| `GET /cases/:caseId/events` | Durable cursor-based SSE replay (`Last-Event-ID` / `?afterSequence=`) |
| `POST /cases/:caseId/remedy` | Append signed off-chain compensating/remedy receipt |
| `GET /health/live` / `GET /health/ready` | Liveness & readiness probes (skips Algorand checks when `ALGOPAY_ANCHOR_ENABLED=false`) |

Existing v2.0 endpoints (`/create-order`, `/verify-payment`, `/webhook/*`, `/dashboard/*`, `/verify`) remain active.

---

## Optional Algorand Anchoring (`AlgoPayOracleV2`)

Anchoring is **off by default** (`ALGOPAY_ANCHOR_ENABLED=false`). To enable final on-chain proofs, set `ALGOPAY_ANCHOR_ENABLED=true`, `ALGO_APP_ID=782200127`, and `FEE_PAYER_MNEMONIC`.

| `scheme_id` | Scheme | Public Key | Box MBR (`µALGO`) | Status |
|---:|---|---:|---:|---|
| `1` | Ed25519 Legacy | `32 B` | `38,500` (`0.0385 ALGO`) | Supported classical fallback |
| `2` | **Falcon-1024 PQ** *(default)* | `1,793 B` | `742,900` (`0.7429 ALGO`) | Active on TestNet `#782200127` |
| `3` | BLS12-381 Quorum (G2) | `96 B` | `64,100` (`0.0641 ALGO`) | *Deferred — excluded from active policy masks (`0x04`)* |
| `4` | Hybrid Ed25519+Falcon | `1,825 B` | `755,700` (`0.7557 ALGO`) | Active above `hybrid_threshold_minor` |

- **Policy box:** `34,100 µALGO` (`0.0341 ALGO`) · **Replay-lock box:** `19,300 µALGO` (`0.0193 ALGO`, reclaimable via permissionless `prune_expired_locks`) · **Creator MBR:** `628,000 µALGO` (`0.6280 ALGO`, `extra_program_pages = 2`).

---

## Repository Structure

```text
AlgoPay-Oracle/
├── sdk/                # @algopayoracle/oracle-sdk v2.1.0 (statusReceipt, ProofVerifier, x402, CLI)
├── backend/            # Express 5 + Postgres outbox + reconciliationWorker + settlementWorker + SSE
├── frontend/           # React 19 + simulated demo + 3-state dashboard + wallet governance
├── contracts/          # PuyaPy AlgoPayOracleV2 (AVM v12, ARC-56) + LocalNet & TestNet #782200127 smoke tests
├── oracle-node/        # Deferred standalone mTLS BLS12-381 G1 signer
├── .github/workflows/  # publish-sdk.yml (npm release workflow)
└── docs/               # Design rationale, ADRs, runbooks, design brief, screenshots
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

- [Why AlgoPay Tracks Evidence & Safe Recovery](docs/why-evidence-and-recovery.md)
- [MainNet PQ Admin Migration Runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [ADR 001: 2027 ML-DSA-65 Chunked Staging](docs/adr/001-2027-mldsa-chunked-staging.md)
- [Lusion Frontend Design Brief](docs/design/lusion-design-brief.md)

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.

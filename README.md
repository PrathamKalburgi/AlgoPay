# AlgoPay

> Algorand-based payment attestation and recovery for x402 and paid APIs, using Falcon-1024 signatures and independently verifiable lifecycle evidence.

AlgoPay is a blockchain-backed payment attestation layer for agentic commerce. It connects external payment evidence with fulfillment outcomes through cryptographically signed receipts and Algorand-anchored proofs. It doesn't replace payment providers or x402 facilitators; it makes their payment outcomes independently verifiable and provides a durable evidence trail when transactions or deliveries go wrong.

> **Trust model:** On-chain proofs prove that an authorized oracle committed an assertion at a confirmed round — not that off-chain fiat or resource delivery moved independently.

## 4-Layer Architecture

| Layer | Responsibility |
|---|---|
| **1. Payment provider / x402 facilitator** | Payment execution and authoritative settlement evidence. |
| **2. AlgoPay backend** | Reconciliation, retries, fulfillment tracking, and transactional outbox durability. |
| **3. Signed off-chain status receipts (`AlgoPay:StatusReceipt:v1:`)** | Intermediate/transient lifecycle events (`PREPARED`, `PENDING`, `UNKNOWN`, `RECONCILING`, delivery attempts). |
| **4. Algorand (`AlgoPayOracleV2` + Falcon-1024)** | Primary publicly verifiable finality, oracle key governance, scheme policies, and replay protection. |

[Try the Live Demo](https://algopay-oracle.vercel.app/#/demo) · [Open the Dashboard](https://algopay-oracle.vercel.app/#/dashboard) · [Live App](https://algopay-oracle.vercel.app) · [API Health](https://algopay-oracle.onrender.com/health/ready) · [SDK Download](https://github.com/PrathamKalburgi/AlgoPay/releases/tag/v2.2)

---

## What It Solves

Normal payment webhooks only tell you "a payment succeeded." They break down in the messy real world:

- **Dropped response:** the buyer paid, the HTTP response vanished, and retrying risks charging them twice.
- **Unconfirmed delivery:** money moved, but nobody can prove the API or file actually arrived.
- **Refunds mixed with receipts:** a refund or reversal looks dangerously close to a "payment valid" proof if formats aren't separated.

AlgoPay fixes all three by writing every step into an **append-only chain of signed receipts** (`StatusReceipt`).

---

## See It in Action

### 1. Simulate a Dropped Payment (`/#/demo`)

![Simulated Payment Recovery Demo](docs/images/live-demo-v2.2.png)

No wallet or payment card needed. Run **Flow A** to watch a payment succeed, drop its HTTP response (`DELIVERY_UNCONFIRMED`), and recover safely on retry with **1 total charge**. Run **Flow B** to trigger `MANUAL_REVIEW` and issue a signed `REFUND_CONFIRMED` receipt — then click **Tamper Test** to flip one byte and watch verification catch it immediately.

### 2. Inspect Every Case in Three Separate Tracks (`/#/dashboard`)

![Oracle Dashboard](docs/images/dashboard-v2.2.png)

Every case tracks money, delivery, and Algorand anchoring separately so one failure never hides another.

### 3. Verify Any Proof in the Browser

![Verification Explorer](docs/images/verification-explorer-v2.png)

Paste a full exported `EvidenceBundle` JSON, a standalone `StatusReceipt`, an `APC-2` payment proof, or a 52-character Algorand transaction ID. *(Note: the browser Explorer validates SHA-256 digest framing, chain links, and snapshots locally; run `npx algopay verify-bundle --expected-pubkey <key>` for full cryptographic Falcon-1024/Ed25519 signature verification.)*

### How It Fits Together

![AlgoPay Architecture](docs/images/architecture-v2.2.png)

### Hero & Wallet Governance Views

![AlgoPay Hero](docs/images/hero-v2.2.png)

![Signing Schemes](docs/images/crypto-agility-v2.2.png)

![Wallet Governance](docs/images/wallet-governance.png)

> Algorand contract management runs directly from Pera, Defly, or Lute — no admin private keys live on the server.

---

## How It Works

1. **Record the payment attempt** with a unique `Idempotency-Key` and a fingerprint of the price/request terms.
2. **Track three independent states:**
   - **`PaymentState`** — did the money settle? (`PREPARED` → `SUBMITTED` → `SETTLEMENT_PENDING` / `UNKNOWN` → `RECONCILING` → `SETTLED` / `FAILED` / `MANUAL_REVIEW`, plus refunds/disputes)
   - **`FulfillmentState`** — did the buyer receive what they paid for? (`NOT_STARTED` → `IN_PROGRESS` → `DELIVERY_UNCONFIRMED` → `DELIVERED` / `FAILED` / `REMEDY_REQUIRED` / `REMEDIED`)
   - **`AttestationState`** — was it anchored on Algorand? (`NOT_REQUESTED` → `QUEUED` → `SUBMITTED` → `CONFIRMED` / `FAILED` by default, or `SKIPPED_OFFCHAIN_ONLY` in dev/sandbox override)
3. **Retry safely:** a timeout or dropped response never starts a second payment. A background `reconciliationWorker` checks the real status with read-only lookups and escalates unresolved cases to `MANUAL_REVIEW`.
4. **Keep proofs honest:**
   - Lifecycle receipts (`"AlgoPay:StatusReceipt:v1:"`) are strictly separated from final payment proofs (`"AlgoPay:APC2:"`). A `PENDING`, `UNKNOWN`, or `REFUND_CONFIRMED` receipt **never** verifies as a valid payment proof.
   - Refunds, reversals, chargebacks, and remedies are rejected by default by `ProofVerifier` unless the caller explicitly sets `allowCompensating: true`.
   - Every state change, signed receipt, and background job is written in one Postgres transaction (using a `FOR UPDATE SKIP LOCKED` outbox) so temporary Redis outages never drop evidence.
5. **Export & verify anywhere:** `GET /cases/:caseId/evidence` returns a self-contained `EvidenceBundle` JSON you can verify offline with the SDK or CLI.

---

## Quickstart

### Install the SDK

```bash
npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.2/algopayoracle-oracle-sdk-2.2.0.tgz
```

### Sign & Verify Intermediate Receipts Off-Chain

```ts
import {
  FalconOracleSigner,
  computePaymentTermsFingerprint,
  signStatusReceipt,
  ProofVerifier,
} from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSeed(seedBytes);
const termsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/x402/resource/market-report",
  amount_minor: 10000,
  currency: "INR",
});

// 1. Sign a lifecycle receipt off-chain (no wallet, no gas)
const receipt = await signStatusReceipt(signer, {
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

// 2. Safety check: a lifecycle receipt never passes as a final APC-2 payment proof
const verifier = new ProofVerifier({ network: "testnet" });
const check = verifier.verifyOffchain(receipt as never, {
  expectedOraclePublicKey: signer.publicKey,
});
// check.valid === false
```

### Verify an Exported Evidence Bundle from the CLI

```bash
npx algopay verify-bundle algopay-evidence-case_01.json --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX>

# Also verify the Algorand terminal proof on TestNet
npx algopay verify-bundle algopay-evidence-case_01.json --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX> --on-chain --expected-app-id 782200127
```

Browser apps can import `@algopayoracle/oracle-sdk/verify` (no Node built-ins or `algosdk` required).

---

## API Overview

| Endpoint | What It Does |
|---|---|
| `POST /demo/simulate` | Simulate a dropped response (`dropped_response`), `manual_review`, or `happy_path` |
| `POST /demo/simulate/:caseId/retry` | Retry with the same idempotency key (zero duplicate charge) |
| `POST /demo/simulate/:caseId/remedy` | Append a signed off-chain refund/remedy receipt and run the cross-context check |
| `POST /x402/resource/:slug` | Paid x402 resource middleware that never issues a second `402` for the same key |
| `GET /cases` · `GET /cases/:caseId` | List and inspect payment cases |
| `GET /cases/:caseId/evidence` | Download a self-contained `EvidenceBundle` JSON |
| `GET /cases/:caseId/events` | Stream case updates via SSE with cursor replay (`Last-Event-ID` / `?afterSequence=`) |
| `POST /cases/:caseId/remedy` | Record a signed off-chain refund or remedy |
| `GET /health/live` · `GET /health/ready` | Service health checks |

Payment webhook and verification routes (`/create-order`, `/verify-payment`, `/webhook/*`, `/dashboard/*`, `/verify`) are also built in for Razorpay, Stripe, and custom HMAC providers.

---

## Live Deployment

- **Frontend:** https://algopay-oracle.vercel.app *(Algorand anchoring ON by default with dev/sandbox skip override)*
- **Backend API:** https://algopay-oracle.onrender.com
- **Algorand TestNet Anchor:** [`#782200127`](https://lora.algokit.io/testnet/application/782200127) (`AlgoPayOracleV2`, AVM v12, ARC-56, Falcon-1024)

### Algorand Anchoring (`AlgoPayOracleV2`)

Anchoring is **ON by default whenever `ALGO_APP_ID` is set**. Set `ALGOPAY_ANCHOR_ENABLED=false` explicitly as a dev/sandbox override. On TestNet, `AlgoPayOracleV2` (`#782200127`) provides primary publicly verifiable finality, oracle key governance, scheme policies, and replay protection.

| `scheme_id` | Scheme | Public Key | Box MBR | Status |
|---:|---|---:|---:|---|
| `1` | Ed25519 | `32 B` | `0.0385 ALGO` | Supported fallback |
| `2` | **Falcon-1024** *(default)* | `1,793 B` | `0.7429 ALGO` | Active on TestNet `#782200127` |
| `3` | BLS12-381 Quorum | `96 B` | `0.0641 ALGO` | Deferred (excluded from active policy masks) |
| `4` | Hybrid Ed25519 + Falcon | `1,825 B` | `0.7557 ALGO` | Active above policy threshold |

Policy boxes cost `0.0341 ALGO` and replay-lock boxes cost `0.0193 ALGO` (reclaimable via `prune_expired_locks`).

---

## Run Locally

```bash
npm install
npm run build --workspace=@algopayoracle/oracle-sdk && npm run test:sdk
npm run build --workspace=algopay-oracle-backend && npm run test:backend
npm run lint:frontend && npm run build:frontend
```

Read-only TestNet smoke test against app `#782200127`:

```bash
contracts/.venv/Scripts/python.exe -m pytest contracts/tests/test_testnet_smoke.py -v
```

## Project Layout

```text
sdk/          # TypeScript SDK (StatusReceipt, ProofVerifier, x402, payment adapters, CLI)
backend/      # Express 5 API, Postgres transactional outbox, reconciliation & settlement workers
frontend/     # React 19 app, simulated recovery demo, 3-state dashboard, wallet governance
contracts/    # PuyaPy AlgoPayOracleV2 smart contract (AVM v12, ARC-56) + tests
oracle-node/  # Standalone mTLS BLS12-381 signer node (deferred)
docs/         # Design notes, ADRs, runbooks, screenshots
```

## Docs

- [Why AlgoPay is built this way](docs/why-evidence-and-recovery.md)
- [MainNet PQ Admin Migration Runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [ADR 001: 2027 ML-DSA-65 Chunked Staging](docs/adr/001-2027-mldsa-chunked-staging.md)
- [Frontend Design Brief](docs/design/lusion-design-brief.md)

## License

MIT — see [LICENSE](LICENSE).

# AlgoPay Oracle v2.0

> Convert real-world fiat payments into post-quantum, cryptographically verifiable on-chain credentials on Algorand.

**The contract never trusts backend databases. It only evaluates cryptographic proofs.**

[Live App](https://algopay-oracle.vercel.app) · [Live Demo](https://algopay-oracle.vercel.app/#/demo) · [TestNet Dashboard](https://algopay-oracle.vercel.app/#/dashboard) · [TestNet App `#782200127`](https://lora.algokit.io/testnet/application/782200127) · [API Health](https://algopay-oracle.onrender.com/health/ready) · [npm SDK](https://www.npmjs.com/package/@algopayoracle/oracle-sdk)

---

## Live Deployment (Algorand TestNet)

| Component | Target |
|---|---|
| **Smart Contract (`AlgoPayOracleV2`)** | [`#782200127`](https://lora.algokit.io/testnet/application/782200127) · AVM v12 · ARC-56 · `{ ints: 8, bytes: 2 }` · `4,302 B` approval |
| **Default Signing Scheme** | **Scheme `2` — Falcon-1024 PQ** (`1,793 B` public key, deterministic compressed signatures) |
| **Frontend (Vercel)** | https://algopay-oracle.vercel.app |
| **Backend + Embedded Worker (Render)** | https://algopay-oracle.onrender.com (`/health/live`, `/health/ready`, `/dashboard/stats`) |
| **Data Layer** | PostgreSQL 18 (durable settlement ledger) + Valkey / Redis (`noeviction`, BullMQ + Pub/Sub SSE) |

---

## Interface Preview

### Hero — Live Settlement Stage

![AlgoPay Oracle v2.0 Hero](docs/images/hero-landing.png)

> Fiat payments into post-quantum on-chain proofs with live TestNet telemetry (`#782200127`, `ACTIVE ORACLES: 1`).

### Cryptographic Agility

![Cryptographic Agility](docs/images/crypto-agility-v2.jpg)

> Built-in multi-scheme support: Falcon-1024 default, Hybrid Ed25519+Falcon-1024 for high-value thresholds, BLS12-381 `t`-of-`n` quorum, and staged 2027 ML-DSA-65 roadmap.

### Live Settlement Demo (`/#/demo`)

![Live Settlement Demo](docs/images/live-demo.png)

> Dual-pane consumer checkout paired with an obsidian capability-token SSE infrastructure stream.

### Oracle Dashboard (`/#/dashboard`)

![Oracle Dashboard](docs/images/dashboard-v2.png)

> Real-time settlement ledger, contract flags (`Paused: NO · Immutable: NO`), active registry count, and provider filters.

### Verification Explorer

![Verification Explorer](docs/images/verification-explorer-v2.png)

> Verify 52-char Algorand transaction IDs exclusively against ARC-28 `PaymentVerifiedV2` logs (never `txn.note`), or verify APC-2 / legacy APC-1 JSON offline in the browser.

### Direct Wallet Governance (Zero Server Admin Keys)

![Direct Wallet Governance](docs/images/wallet-governance.png)

> Deploy fresh `AlgoPayOracleV2` contracts, fund MBR float, manage oracle keys, update policies, transfer admin, or lock immutability directly from Pera, Defly, or Lute via `@txnlab/use-wallet-react`.

---

## Why v2.0?

AlgoPay Oracle v1.1 proved fiat-to-Algorand attestation with Ed25519 (`APC-1`). **v2.0** is a full overhaul built for post-quantum security, multi-scheme agility, operational safety, and zero server-side admin custody:

- **Post-Quantum by Default (`APC-2`):** Native AVM v12 `falcon_verify` (`scheme_id = 2`) with `1,793 B` public keys, plus Hybrid Ed25519+Falcon-1024 (`scheme_id = 4`) for high-value policies, BLS12-381 `t`-of-`n` quorum (`scheme_id = 3`), and a gated 2027 ML-DSA-65 staging contract.
- **No `txn.note` Overflow:** Falcon-1024 and Hybrid signatures exceed Algorand's 1,024 B note limit. `verifyOnChain()` reads exclusively from ARC-28 `PaymentVerifiedV2` `txn.logs`, verifying `applicationId`, `genesisHash`, `confirmedRound > 0`, and `roundTime <= expires_at`. `txn.note` carries at most a compact `<200 B` header.
- **Zero Server Admin Custody:** Server-side `ADMIN_API_KEY` endpoints and `VITE_ADMIN_KEY` are removed. All contract governance (`add_oracle`, `revoke_oracle`, `set_policy`, `set_paused`, `propose_admin`/`accept_admin`, `lock_immutable`, `withdraw_excess_mbr`) executes directly from wallets (Pera, Defly, Lute, KMD) or multisig.
- **Decoupled Hot Fee-Payer:** The backend submits transactions using an ordinary Ed25519 hot fee-payer wallet (`1,000 µALGO` base fee; `3,000 µALGO` if PQ-authorized outer txn) that cannot forge oracle signatures or alter governance state.
- **Dual-Delivery Race Deduplication:** Checkout `/verify-payment` and webhook `/webhook/*` hits coalesce safely on a single Postgres `settlements` row keyed by `canonical_id` (`ON CONFLICT DO NOTHING`) and sanitized BullMQ job IDs (`settle_${sha256Hex(canonical_id)}`).
- **Explicit Policy & Replay Controls:** On-chain `PaymentPolicy` boxes enforce amount bounds, scheme masks, Hybrid thresholds, TTL caps, and configurable replay-lock retention (`min_lock_retention_secs`). Permissionless `prune_expired_locks` reclaims expired lock MBR.
- **Strict Revocation & Clean Timestamps:** Non-`ACTIVE` oracles are rejected unconditionally (never trusting backdated `timestamp < revoked_at`). Signers use exact UTC seconds validated against `policy.max_ttl_secs` and `CLOCK_SKEW_SECS = 30`.

---

## Architecture Flow

![Architecture](docs/images/architecture-v2.png)

```
Payment Provider Webhook / Checkout
        │  (server-authoritative OrderStore, HMAC timing-safe check)
        ▼
Express 5 API  ──►  Postgres settlements (ON CONFLICT DO NOTHING)
        │              └─► BullMQ Queue (Valkey/Redis, noeviction)
        ▼
Settlement Worker  ──►  Falcon-1024 / Hybrid OracleSigner (APC-2)
        │  (decoupled Ed25519 hot fee-payer, OpUp + auto MBR delta)
        ▼
AlgoPayOracleV2 (AVM v12, ARC-56)
        ├─► Policy box check (exact currency+action, fallback "*")
        ├─► Active oracle registry check (rejects revoked/missing)
        ├─► Native crypto verify (falcon_verify / ed25519verify_bare)
        ├─► Replay-lock box write (canonical_id, prunable_after)
        └─► ARC-28 PaymentVerifiedV2 event log
```

---

## APC-2 Signature Schemes & Box MBR Math

| `scheme_id` | Scheme | Public Key | Box MBR (`µALGO`) | Notes |
|---:|---|---:|---:|---|
| `1` | Ed25519 Legacy | `32 B` | `38,500` (`0.0385 ALGO`) | Classical fallback |
| `2` | **Falcon-1024 PQ** *(default)* | `1,793 B` | `742,900` (`0.7429 ALGO`) | Native AVM v12 `falcon_verify` |
| `3` | BLS12-381 Quorum (G2)* | `96 B` | `64,100` (`0.0641 ALGO`) | `t`-of-`n` aggregate via `oracle-node/` |
| `4` | Hybrid Ed25519+Falcon | `1,825 B` | `755,700` (`0.7557 ALGO`) | Mandatory above `hybrid_threshold_minor` |

- **Policy box:** `34,100 µALGO` (`0.0341 ALGO`)
- **Replay-lock box:** `19,300 µALGO` (`0.0193 ALGO`, reclaimable via permissionless `prune_expired_locks`)
- **Contract creator MBR (`{ ints: 8, bytes: 2 }`, `extra_program_pages = 2`):** `628,000 µALGO` (`0.6280 ALGO`)
- **Treasury safety buffer (`withdraw_excess_mbr`):** always retains `min_balance + 100,000 µALGO` (`0.1 ALGO`)

> *\*Pre-MainNet note for BLS12-381 (`scheme_id = 3`):* TestNet/MainNet activation requires converting compressed `96 B`/`48 B` points to AVM v12's uncompressed `192 B`/`96 B` affine format, confirming `ec_map_to` SSWU parity against `@noble/curves`, and calibrating `ensure_budget` via live `algod.simulate()`.

### Canonical Payload & Guardrails

- `canonical_id` (`provider:payment_id`) capped at **128 UTF-8 bytes** (keeps Hybrid app args well under AVM's 2,048 B limit).
- Contract upgrade (`UpdateApplication`) requires `admin && !immutable && paused`; deletion additionally requires `active_oracle_count == 0`.
- `lock_immutable()` permanently disables both upgrade and deletion.
- Read-only **APC-1** verification remains isolated in `ProofVerifier.verifyLegacyV1Txn()` and `verifyOffchain()`.

---

## Repository Structure

```text
AlgoPay-Oracle/
├── contracts/          # PuyaPy (algorand-python 4.0, AVM v12) AlgoPayOracleV2 + tests
│   └── v2/             # AlgoPayOracleV2.py, compiled .teal/.bin, .arc56.json, staging_mldsa.py
├── sdk/                # @algopayoracle/oracle-sdk v2.0 (strict TS, dual ESM+CJS+DTS)
│   ├── src/signers/    # Falcon, Hybrid, KMS Ed25519, BLS Quorum, LocalMnemonic
│   ├── src/adapters/   # Razorpay, Stripe, PayU, PhonePe, GenericHmac, optional X402
│   ├── src/stores/     # Atomic Redis (Lua), Postgres (RETURNING), dev InMemory
│   └── src/verify.ts   # Zero-Node browser verification bundle
├── backend/            # Express 5 API + BullMQ worker + isolated adminApp (:5001)
├── oracle-node/        # Standalone mTLS BLS12-381 G1 partial-signer node
├── frontend/           # React 19 + Vite + @txnlab/use-wallet-react dashboard & demo
└── docs/               # Architecture specs, milestone plans, runbooks, ADRs, screenshots
```

---

## SDK Quickstart (`@algopayoracle/oracle-sdk` v2.0)

```bash
npm install @algopayoracle/oracle-sdk algosdk @algorandfoundation/algokit-utils
```

```ts
import algosdk from "algosdk";
import {
  AlgoPayClient,
  FalconOracleSigner,
  ProofVerifier,
} from "@algopayoracle/oracle-sdk";

// 1. Falcon-1024 oracle signer (deterministic 48-byte seed)
const signer = FalconOracleSigner.fromSeed(seedBytes);

// 2. Decoupled Ed25519 hot fee-payer (cannot forge APC-2 proofs)
const feeAccount = algosdk.mnemonicToSecretKey(process.env.FEE_PAYER_MNEMONIC!);

const client = new AlgoPayClient({
  signer,
  feePayer: {
    addr: feeAccount.addr.toString(),
    transactionSigner: algosdk.makeBasicAccountTransactionSigner(feeAccount),
  },
  network: "testnet",
  appId: 782200127,
});

// 3. Sign & commit APC-2 credential on-chain
const result = await client.verifyAndCommit({
  provider: "razorpay",
  payment_id: "pay_N1X8y3m9Z2vA",
  amount_minor: 10000, // ₹100.00 in paise
  currency: "INR",
  action: "unlock",
});

// 4. Independent on-chain verification (ARC-28 logs only, ignores txn.note)
const verifier = new ProofVerifier({ network: "testnet" });
const check = await verifier.verifyOnChain(result.txId, {
  expectedAppId: 782200127,
});
```

Browser-only verifiers can import `@algopayoracle/oracle-sdk/verify` (zero `node:*` imports, ~24 KB ESM).

---

## Local Development

```bash
# Install workspace dependencies (Node >= 20, tested on Node 24)
npm install

# Build & test SDK
npm run build --workspace=@algopayoracle/oracle-sdk
npm run test:sdk

# Build & test Backend (includes 001_init.sql migration copy)
npm run build --workspace=algopay-oracle-backend
npm run test:backend

# Lint & build Frontend
npm run lint:frontend
npm run build:frontend
```

### Smart Contract Tests (`contracts/`)

```bash
cd contracts
# Python 3.12+ with algorand-python 4.0 / puyapy 5.10 / pytest
pytest tests/
```

### Production Environment Variables (Backend)

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `production` (fails fast if `REDIS_URL`, `DATABASE_URL`, or secrets are missing) |
| `ALGO_NETWORK` | `testnet` or `mainnet` |
| `ALGO_APP_ID` | Deployed `AlgoPayOracleV2` App ID (e.g. `782200127` on TestNet) |
| `DATABASE_URL` | PostgreSQL connection string (`001_init.sql` auto-migrates on startup) |
| `REDIS_URL` | Redis / Valkey URL (`maxmemory-policy noeviction` required for BullMQ) |
| `FEE_PAYER_MNEMONIC` | Decoupled Ed25519 hot fee-payer wallet (`> 2 ALGO` for `/health/ready`) |
| `ORACLE_SIGNER_KIND` | `falcon_local`, `hybrid_local`, `envelope_falcon`, or `kms_ed25519` |
| `ORACLE_FALCON_SEED_HEX` | 48-byte hex seed for deterministic Falcon-1024 signing |
| `SSE_TOKEN_SECRET` | Secret signing capability tokens for `/events` SSE streams |
| `ALLOWED_ORIGINS` | Comma-separated frontend origins allowed by CORS |
| `RUN_EMBEDDED_WORKER` | `true` to run BullMQ worker inside the API process, or `false` for split worker |
| `DEMO_MODE` | Must be `false` in production |

Optional provider webhook credentials: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET`, `PAYU_MERCHANT_KEY`, `PAYU_SALT`, `PHONEPE_SALT_KEY`, `PHONEPE_SALT_INDEX`, `GENERIC_HMAC_SECRET`.

---

## Documentation

- [Umbrella v2.0 Architecture Spec](docs/superpowers/specs/2026-12-26-algopay-v2-overhaul-design.md)
- [MainNet PQ Admin Migration Runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [ADR 001: 2027 ML-DSA-65 Chunked Staging](docs/adr/001-2027-mldsa-chunked-staging.md)
- [Lusion Frontend Design Brief](docs/design/lusion-design-brief.md)

---

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.

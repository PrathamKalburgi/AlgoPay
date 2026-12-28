# AlgoPay

**Payments in. Verifiable authorizations out.**

Developer infrastructure connecting external payment systems (**Razorpay**, **Stripe**, and **x402**) to **Algorand-enforced applications**.

```
External payment  →  Source-specific verification  →  Scoped authorization (APC-2)  →  Algorand enforcement
```

AlgoPay does not replace Razorpay, Stripe, or x402 facilitators. It turns verified payment evidence from external rails into cryptographically signed, beneficiary-bound authorizations that Algorand smart contracts can enforce independently.

**Live Links:** [Developer Platform & Console](https://algopay-oracle.vercel.app/) · [Backend API](https://algopay-oracle.onrender.com/health/live) · [TestNet Oracle `#782200127`](https://testnet.explorer.perawallet.app/application/782200127) · [TestNet `EntitlementPass` `#782329563`](https://testnet.explorer.perawallet.app/application/782329563)

---

## Flagship Example: `Razorpay → AlgoPay → APC-2 → EntitlementPass`

Rather than trusting a private webhook database flag, AlgoPay commits the payment scope into a fixed-layout binary `AuthorizationContextV1` digest (`"AlgoPay:AuthContext:v1:"`) placed in `APC-2 metadata_hash` — **requiring zero ABI changes on TestNet `#782200127`**.

The consuming reference contract [`examples/entitlement-pass/contracts/EntitlementPass.py`](examples/entitlement-pass/contracts/EntitlementPass.py) (compiled PuyaPy + ARC-56 artifacts included):

1. Accepts an atomic 2-transaction group `[gtxn[0]: #782200127.verify_payment, gtxn[1]: EntitlementPass.claim_entitlement]` (gasless-relayer compatible).
2. Asserts `oracle_txn_index < Txn.group_index` and verifies the exact 4-byte ARC-28 `PaymentVerifiedV2` selector (`0x0e78889e`) on `gtxn[oracle_txn_index].logs(0)` (never `last_log`).
3. Reconstructs the exact `AuthorizationContextV1` binary preimage using `Global.current_application_id.id` and raw 32-byte `beneficiary` pubkey bytes, asserting `sha256(preimage) == log.metadata_hash`.
4. Stores a single-use, non-transferable entitlement box (`0.0517 ALGO` MBR) where `redeem()` enforces `Txn.sender == box.beneficiary` and `revoke()` is admin/revoker-only for fiat refunds or chargebacks.

---

## Integration Readiness

| Integration | SDK Adapter | Backend Integration | TestNet Verified | Production Verified |
| :--- | :--- | :--- | :--- | :--- |
| **Razorpay** | Available (`webhook HMAC`, `createOrder`, `getPaymentStatus`) | Wired (requires keys) | Pending live E2E | Not verified |
| **x402 Protocol** | Available (`X402FacilitatorClient` `/verify` + `/settle`) | Opt-in `/x402/v2/resource/:slug` | Mock-HTTP tested | Not verified |
| **Stripe** | Available (`webhook HMAC`, `getPaymentStatus`) | Wired (requires keys) | Not verified | Not verified |
| **Custom Adapter** | Available (`GenericHmacAdapter`) | User-configured | User-verified | User-verified |

---

## Quickstart

### Install SDK (`v2.3.0`)

```bash
npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.3/algopayoracle-oracle-sdk-2.3.0.tgz
```

### Run Bundled ESM Example

```bash
node sdk/examples/quickstart.js
```

### Verify an Exported Evidence Bundle (Fail-Closed)

```bash
npx algopay verify-bundle evidence.json \
  --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX> \
  --on-chain --expected-app-id 782200127
```

Browser apps can import `@algopayoracle/oracle-sdk/verify`. Verification fails closed unless `expectedOraclePublicKey` / `--expected-pubkey` is pinned (pass `--allow-untrusted-self-key` strictly for local debugging).

---

## Trust Model

| Guarantee | `AlgoPayOracleV2` (`#782200127`) | Consuming Algorand App |
| :--- | :--- | :--- |
| Signature (Ed25519 / Falcon-1024 / Hybrid), oracle status & expiry | **Enforced on-chain** | Checks atomic oracle call succeeded |
| Currency, amount bounds & scheme policy | **Enforced on-chain** | Asserts minimum required |
| Global replay protection (`r:` box) | **Enforced on-chain** | Single-use entitlement box |
| `target_app_id` (audience) & `beneficiary` | Opaque 32-byte `metadata_hash` | **Must recompute & assert hash** |
| Non-transferable / revocable entitlement | Not handled by oracle | **Enforced via app box + `revoke()`** |

> Algorand proves an authorized oracle committed an assertion at a confirmed round — not that an off-chain bank transfer occurred independently. On-chain key governance does not make a single oracle signer decentralized.

---

## What Changed in `v2.3`

- **Scoped Authorizations:** Fixed-layout binary `AuthorizationContextV1` (`sdk/src/authContext.ts`) + domain-separated `StatusReceipt` v2 (`AlgoPay:StatusReceipt:v2:`, v1 remains read-only verifiable).
- **Flagship Contract Example:** `EntitlementPass.py` (compiled ARC-56/TEAL) + Python/TypeScript binary hash parity test.
- **Real Adapters & x402:** Capability-based `StatusLookupAdapter` (`RazorpayAdapter.getPaymentStatus`, `StripeAdapter.getPaymentStatus`), real `X402FacilitatorClient` (`/verify` + `/settle`), and `DEMO_MODE=false` route gating in production.
- **Security & Ops Hardening:** Fail-closed `verifyEvidenceBundle` & CLI, `app.set("trust proxy", 1)`, CORS wildcard preview support, `schema_migrations` advisory lock, single `OutboxPublisher`, `confirmed`→`dead_letter` guard, redacted URL/secret logging, and GitHub Actions CI.
- **Developer Platform UI:** Redesigned frontend with `Docs`, `Integrations`, `API Reference`, `Examples`, `Sandbox`, and application-centric `Dashboard` Console.

---

## Local Verification (No Docker / LocalNet Required)

```bash
npm run build
npm run test:sdk
npm run test:backend
npm run lint:frontend
node sdk/examples/quickstart.js

# Cross-language AuthorizationContextV1 parity + read-only TestNet #782200127 smoke
contracts/.venv/Scripts/python.exe -m pytest \
  examples/entitlement-pass/tests/test_auth_context_parity.py \
  contracts/tests/test_testnet_smoke.py -v
```

---

## Documentation

- [Flagship `EntitlementPass` Example](examples/entitlement-pass/README.md)
- [Design Rationale & Evolution (`v1.1` → `v2.x`)](docs/why-evidence-and-recovery.md)
- [MainNet PQ Admin Migration Runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [2027 ML-DSA Staging ADR](docs/adr/001-2027-mldsa-chunked-staging.md)

## License

[MIT](LICENSE)

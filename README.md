# AlgoPay

**Turn successful payments into on-chain permissions.**

Connect **Razorpay**, **Stripe**, or **x402** to your **Algorand** application. AlgoPay verifies the payment and creates a signed authorization your smart contract can check before granting access or executing an action.

```
External Payment  →  AlgoPay Verification  →  Scoped APC-2 Authorization  →  Algorand Enforcement
```

Keep your existing checkout, payment provider, or facilitator. AlgoPay handles cryptographic attestation, lifecycle evidence, and safe verification so your Algorand contracts never have to trust a private webhook flag.

[Developer Console & Docs](https://algopay-oracle.vercel.app/) · [Live API](https://algopay-oracle.onrender.com/health/live) · [TestNet Oracle `#782200127`](https://testnet.explorer.perawallet.app/application/782200127) · [TestNet `EntitlementPass` `#782329563`](https://testnet.explorer.perawallet.app/application/782329563)

---

## Why AlgoPay?

- **Scoped, not generic:** Every proof binds the target Algorand app ID, beneficiary address, action, currency, exact integer amount, and source provenance inside a compact binary digest (`AuthorizationContextV1`).
- **Enforced on-chain:** Your smart contract validates the oracle event in an atomic group, preventing cross-app reuse, wrong-beneficiary claims, and double redemption.
- **Provider-extensible:** Plug in Razorpay, Stripe, x402 facilitators, or your own HMAC webhook adapter with one consistent verification model.
- **Post-quantum ready:** Supports Falcon-1024 (default), Hybrid Ed25519 + Falcon-1024, and Ed25519 on-chain with direct wallet-based key governance (Pera, Defly, Lute).
- **Durable evidence trail:** Tracks payment, fulfillment, and attestation states independently with append-only, hash-chained `StatusReceipt` records and transactional outbox delivery.

---

## Quickstart

### 1. Install the SDK

```bash
npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.3/algopayoracle-oracle-sdk-2.3.0.tgz
```

### 2. Run the Standalone Example

```bash
node sdk/examples/quickstart.js
```

### 3. Verify an Evidence Bundle

```bash
npx algopay verify-bundle evidence.json \
  --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX> \
  --on-chain --expected-app-id 782200127
```

Browser apps can import the lightweight verifier subpath: `@algopayoracle/oracle-sdk/verify`.

---

## Live on Algorand TestNet

| Contract | App ID | Role |
| :--- | :--- | :--- |
| **`AlgoPayOracleV2`** | [`#782200127`](https://testnet.explorer.perawallet.app/application/782200127) | Oracle registry, scheme policies, global replay locks & ARC-28 `PaymentVerifiedV2` events |
| **`EntitlementPass`** | [`#782329563`](https://testnet.explorer.perawallet.app/application/782329563) | Reference consuming contract enforcing beneficiary-bound, single-use, revocable entitlements |

The live TestNet end-to-end flow demonstrates gasless relayer claiming, beneficiary-only redemption, replay protection, and revocation:

```bash
node examples/entitlement-pass/scripts/deploy_and_verify_testnet.mjs
```

---

## Supported Integrations

| Integration | Capabilities | Package |
| :--- | :--- | :--- |
| **Razorpay** | HMAC webhooks, order creation, read-only status lookup | `@algopayoracle/oracle-sdk/adapters` |
| **x402 Protocol** | Facilitator `/verify` & `/settle`, `settlement_pending` handling | `@algopayoracle/oracle-sdk/adapters/x402` |
| **Stripe** | `Stripe-Signature` webhooks, read-only PaymentIntent lookup | `@algopayoracle/oracle-sdk/adapters` |
| **Custom** | Extensible `GenericHmacAdapter` | `@algopayoracle/oracle-sdk/adapters` |

> Live deployments are currently on Algorand **TestNet** (developer preview). Check provider integration details in the [Developer Platform](https://algopay-oracle.vercel.app/#/integrations).

---

## Architecture & Trust Model

- **External Payment Source** executes and settles the payment.
- **AlgoPay** verifies source evidence, tracks lifecycle receipts, and signs a scoped `APC-2` credential.
- **`AlgoPayOracleV2`** enforces signature validity, oracle status, policy limits, expiry, and global replay protection on-chain.
- **Your Algorand App** reconstructs `AuthorizationContextV1` to enforce `target_app_id`, `beneficiary`, and entitlement rules (single-use, non-transferable, revocable).

On-chain proofs verify that an authorized oracle committed a signed assertion at a confirmed round.

---

## Run Locally

```bash
npm run build
npm run test:sdk
npm run test:backend
npm run lint:frontend

# Cross-language AuthorizationContextV1 parity + read-only TestNet smoke
contracts/.venv/Scripts/python.exe -m pytest \
  examples/entitlement-pass/tests/test_auth_context_parity.py \
  contracts/tests/test_testnet_smoke.py -v
```

---

## Documentation

- [Flagship `EntitlementPass` Example & TestNet Proofs](examples/entitlement-pass/README.md)
- [Design Rationale & Evolution](docs/why-evidence-and-recovery.md)
- [MainNet Migration Runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [2027 ML-DSA Staging ADR](docs/adr/001-2027-mldsa-chunked-staging.md)

## License

[MIT](LICENSE)

# Why AlgoPay Tracks Evidence & Safe Recovery

AlgoPay v2.2 is built around a simple problem: **payment APIs tell you when a payment starts, not always what happened afterward.**

This document explains how AlgoPay combines **Algorand-backed terminal finality** (`AlgoPayOracleV2` + Falcon-1024) with **signed off-chain lifecycle receipts** (`AlgoPay:StatusReceipt:v1:`) for safe recovery and complete evidence trails.

For setup, SDK usage, and live links, see the main [README](../README.md).

---

## 1. The problem after a payment is submitted

Payment rails like x402 (`settlement_pending`), Razorpay, and Stripe already handle checkout forms, retries, and broadcasts. Where software — especially AI agents calling paid APIs — still breaks is the messy window **right after** a payment is submitted:

- Did the payment actually settle, or did the HTTP response drop mid-flight?
- Did the buyer or agent actually receive the paid resource (`DELIVERED` vs `DELIVERY_UNCONFIRMED`)?
- If you retry a timed-out request, how do you be sure you don't charge the user twice?
- When something ends in `MANUAL_REVIEW`, a refund, or a dispute, how do you log that fix without overwriting the original record?

Without a clear, tamper-evident trail connecting **payment**, **delivery**, and **remedy**, apps end up guessing, double-charging, or mutating database rows by hand.

---

## 2. How AlgoPay evolved (v1.1 → v2.0 → v2.2)

| Version | Main focus | What changed and why |
|---|---|---|
| **v1.1** | Initial fiat-to-Algorand oracle (`APC-1`, Ed25519) | Required putting every payment proof on Algorand. Limited to Ed25519 keys, un-delimited signing buffers without `genesis_hash` binding, fixed-size box keys, unrotatable creator admin custody, and currency-blind minimum amounts. |
| **v2.0** | Hardened, post-quantum on-chain oracle (`APC-2`, `AlgoPayOracleV2`) | Fixed the v1.1 bugs and introduced length-prefixed, `genesis_hash`-bound `APC-2` credentials with Falcon-1024 as the default scheme (`scheme_id = 2`), Hybrid Ed25519+Falcon-1024 (`scheme_id = 4`), ARC-28 `PaymentVerifiedV2` log verification (instead of `txn.note`), direct wallet governance (zero server admin keys), a decoupled Ed25519 hot fee-payer, per-currency policy boxes, reclaimable replay-lock MBR, and BullMQ + Postgres deduplication. |
| **v2.2** *(current)* | Algorand-backed attestation & safe recovery (`StatusReceipt` + Falcon-1024 finality) | Keeps everything from v2.0's `AlgoPayOracleV2` and `APC-2` layers, and adds a complete lifecycle evidence trail (`evidence_events`, hash-chained `status_receipts`, transactional outbox, read-only reconciliation workers, and `EvidenceBundle` exports). Algorand anchoring is **on by default whenever `ALGO_APP_ID` is set** (`ALGOPAY_ANCHOR_ENABLED=false` is an explicit dev/sandbox override). |

---

## 3. Why a 4-layer model (off-chain lifecycle + Algorand finality)?

Putting every intermediate payment state on a blockchain adds cost and latency without improving recovery:

- **Intermediate states stay off-chain:** States like `PREPARED`, `UNKNOWN`, `SETTLEMENT_PENDING`, `RECONCILING`, `DELIVERY_UNCONFIRMED`, and `MANUAL_REVIEW` are operational facts while a case is still moving. They are recorded as signed `AlgoPay:StatusReceipt:v1:` receipts in PostgreSQL.
- **No lost events during outages:** Every transition writes its evidence event, signed receipt, updated case projection, and outbox job inside a single PostgreSQL transaction. A Redis outage pauses queue delivery without losing committed evidence.
- **Algorand provides publicly verifiable finality:** When a payment reaches `SETTLED`, AlgoPay anchors the terminal Falcon-1024 `APC-2` proof on `AlgoPayOracleV2` (`#782200127`) by default whenever `ALGO_APP_ID` is set. Set `ALGOPAY_ANCHOR_ENABLED=false` only as an explicit dev/sandbox override.
- **Honest trust model:** On-chain proofs prove that an authorized oracle committed an assertion at a confirmed round — not that off-chain fiat or resource delivery moved independently.

---

## 4. Why three separate state tracks?

A single `status` column breaks down the moment money and delivery disagree. For example, a payment can succeed while the HTTP response carrying the paid report drops on the wire.

AlgoPay splits every case into three independent axes:

1. **`PaymentState`** — *What happened to the money?* Separates pre-submit failures (`FAILED`) from post-submit uncertainty (`UNKNOWN`, `SETTLEMENT_PENDING`), so a timeout never triggers a second charge.
2. **`FulfillmentState`** — *Did the buyer or agent receive the resource?* Tracks `DELIVERY_UNCONFIRMED` separately from `SETTLED`, allowing safe idempotent replay or a remedy without re-charging.
3. **`AttestationState`** — *Was the finished payment anchored on Algorand?* Defaults to `NOT_REQUESTED` → `QUEUED` whenever `ALGO_APP_ID` is set (`SKIPPED_OFFCHAIN_ONLY` only when `ALGOPAY_ANCHOR_ENABLED=false` is explicitly set in dev/sandbox).

Keeping these tracks separate lets reconciliation workers do read-only lookups with exponential backoff (escalating to `MANUAL_REVIEW` when needed) while never accidentally sending a second payment.

---

## 5. Why `StatusReceipt` and `APC-2` are kept strictly separate

If an intermediate status update used the same signing format as a final payment proof, a bug or attacker could try to pass a `PENDING`, `UNKNOWN`, or `REFUNDED` receipt as proof that a payment succeeded.

AlgoPay enforces hard cryptographic domain separation:

- **Lifecycle receipts (`StatusReceipt`)** are signed under prefix `"AlgoPay:StatusReceipt:v1:"` (`sdk/src/statusReceipt.ts`). They chain `sequence` (`1..N`), `previous_receipt_hash`, `payment_terms_fingerprint`, `merchant_metadata_hash`, `source_evidence_hash`, all three state axes, `scheme_id` (`1`, `2`, or `4`), and `oracle_key_id`. They never embed an `APC-2` credential.
- **Terminal payment credentials (`APC-2`)** keep prefix `"AlgoPay:APC2:"` (`contracts/v2/crypto.py` and `sdk/src/apc2.ts`).

Because the domains never overlap, passing a signed `UNKNOWN`, `SETTLEMENT_PENDING`, `DELIVERY_UNCONFIRMED`, `MANUAL_REVIEW`, or `REFUND_CONFIRMED` receipt to `ProofVerifier.verifyOffchain()` **always fails**.

---

## 6. Why refunds and remedies stay off-chain and guarded

Real payments get refunded, reversed, disputed, or manually remedied after settlement. Deleting or editing the original `SETTLED` receipt would break the audit trail.

- **Append-only history:** Original `SETTLED` receipts and any on-chain Algorand `tx_id` stay untouched. Refunds and remedies are appended as new signed off-chain `StatusReceipt` entries on the same hash chain.
- **Rejected by default:** In both `ProofVerifier.verifyOffchain()` and `ProofVerifier.verifyOnChain()`, any action matching `refund`, `reversal`, `chargeback`, or `remedy` (or prefixed with `refund:`, `reversal:`, `chargeback:`, `remedy:`) is **rejected unless `{ allowCompensating: true }` is explicitly passed**. This prevents a refund credential from ever being accepted as a normal payment proof by mistake.

---

## 7. Why BLS12-381 quorum is deferred

This repository includes code for BLS12-381 `t`-of-`n` quorum signing (`scheme_id = 3` in `contracts/v2/` and the standalone mTLS signer in `oracle-node/`). However, it is **deferred** for active use:

- Active on-chain policy masks exclude the BLS bit (`0x04`, which corresponds to `scheme_id = 3` — note that `scheme_id = 4` is Hybrid Ed25519+Falcon-1024).
- `StatusReceipt` explicitly rejects `scheme_id = 3` and accepts `1` (Ed25519), `2` (Falcon-1024), and `4` (Hybrid Ed25519+Falcon-1024).

Keeping single-oracle Falcon-1024, Ed25519, and Hybrid active lets teams adopt evidence tracking and safe recovery without running a separate multi-node mTLS quorum infrastructure. Post-quantum upgrades planned for Algorand's 2027 consensus release (ML-DSA-65 `0x05` and Falcon-512 `0x06`) are also staged separately — see [ADR 001: 2027 ML-DSA-65 Chunked Staging](adr/001-2027-mldsa-chunked-staging.md).

---

## Related Documentation

- [Main README](../README.md)
- [MainNet PQ Admin Migration Runbook](runbooks/mainnet-pq-admin-migration.md)
- [ADR 001: 2027 ML-DSA-65 Chunked Staging](adr/001-2027-mldsa-chunked-staging.md)
- [Lusion Frontend Design Brief](design/lusion-design-brief.md)

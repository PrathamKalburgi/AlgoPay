# EntitlementPass — Flagship End-to-End Developer Example

Demonstrates how a consuming Algorand application enforces a **beneficiary-bound,
single-use, non-transferable, revocable entitlement** backed by an upstream
`AlgoPayOracleV2` (`#782200127` on TestNet — **unchanged, zero ABI breaks**).

## Atomic Group Flow

1. Off-chain payment (Razorpay webhook/API or x402 facilitator `/verify` + `/settle`)
   produces a `PaymentProvenance` object and computes `auth_context_hash` using
   the fixed-layout binary `AuthorizationContextV1` preimage (`sdk/src/authContext.ts`).
2. The oracle signs an `APC-2` credential with `metadata_hash = auth_context_hash`.
3. Submit an atomic 2-transaction group (gasless relayer supported):
   - `gtxn[0]`: `AlgoPayOracleV2.verify_payment(...)` (`#782200127`)
   - `gtxn[1]`: `EntitlementPass.claim_entitlement(oracle_txn_index=0, ...)`
4. `EntitlementPass` verifies:
   - `oracle_txn_index < Txn.group_index`
   - `gtxn[0].logs(0)[0:4] == 0x0e78889e` (exact ARC-28 `PaymentVerifiedV2` selector — never `last_log`)
   - `sha256(Option A AuthorizationContextV1 preimage) == log.metadata_hash`
   - `box_key = sha256(canonical_id)` does not already exist (single-claim)
5. `redeem(canonical_id)` enforces `Txn.sender == box.beneficiary` and marks `REDEEMED (2)`.
6. `revoke(canonical_id, reason_hash)` is admin/revoker-only and marks `REVOKED (3)`
   when a fiat refund/chargeback occurs.

## Build Contract with PuyaPy

```powershell
& "contracts\.venv\Scripts\puyapy.exe" examples\entitlement-pass\contracts\EntitlementPass.py --out-dir examples\entitlement-pass\contracts\build
```

> **Note:** Each entitlement box (`b"t:" + sha256(canonical_id)`, 89 bytes value) costs
> `2,500 + 400 * (34 + 89) = 51,700 microALGO` (`0.0517 ALGO`) MBR. Fund the deployed
> `EntitlementPass` app account before claiming passes.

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

## Live TestNet Deployment & Verified Atomic-Group E2E

- **Oracle App ID:** `#782200127` (unchanged)
- **`EntitlementPass` App ID:** [`#782329563`](https://testnet.explorer.perawallet.app/application/782329563) (`SUQ6KSNAQNTSVEBGO5MSVG4EB5PFF4G4EX43KC5HS3IPTLAN6ECNCEK3KY`)
- **Deploy TxID:** `QPHPRENEOUDKJ7F63FUHMI4HO6N24MIUY26OCXGROWUEFD3IEGZQ`
- **Atomic Group #1 (gasless relayer ≠ beneficiary):**
  - `gtxn[0]` (`#782200127.verify_payment`, Falcon-1024): `3NKDZZULQEPYGRFMEDGY5DVYB6W2AMIMCAKOZA542IIMFD33KFBQ`
  - `gtxn[1]` (`#782329563.claim_entitlement`, round `70650268`): `6IHRDCA6X62LROHJ2OIEXO2OS4FTHQEK3Q3UR6ROG6A2LOVJUS6A` (`ACTIVE = 1`)
  - Wrong-beneficiary `redeem()`: rejected on-chain
  - Beneficiary `redeem()`: `SFD3RTXAAJ5YM3H7F4E4SNYIVEPO5Y3XR375CDOFPQW4J43I2OKA` (`REDEEMED = 2`)
  - Double-redeem: rejected on-chain
- **Atomic Group #2 & Revocation:**
  - `gtxn[0]` (`#782200127.verify_payment`): `BL2WFRJZE2DXJGSCIFEPUDX2G45XNLGDNROJMX4HDOBWA27RBCHA`
  - `gtxn[1]` (`#782329563.claim_entitlement`): `C2FW5FTNSKXYFMDJ6EJUGNYLF6Y4NM6VFJAHPA2KBPVEVZ77EDJQ`
  - `revoke()`: `4PTHS5BDCL5UOT2XBKBB3KLWUL4Y64YV3GXTZJMNNYMQW5ZZ4CZA` (`REVOKED = 3`)
  - Post-revoke `redeem()`: rejected on-chain

Reproduce via `node examples/entitlement-pass/scripts/deploy_and_verify_testnet.mjs` (uses local TestNet secrets and a synthetic payment ID; does not call live Razorpay/Stripe APIs).

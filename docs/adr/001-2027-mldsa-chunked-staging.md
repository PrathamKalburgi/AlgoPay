# ADR 001: 2027 Post-Quantum Activation Gate — Chunked ML-DSA-65 (`0x05`) & Falcon-512 (`0x06`)

- **Status:** Proposed / Gated (**do NOT deploy** on MainNet)
- **Date:** 2026-12-27
- **Activation Gate:** Final **Jan 2027** `go-algorand` consensus release (FNet -> BetaNet -> MainNet)

## Context

Algorand's late-Dec 2026 FNet preview introduces post-quantum signature candidates including **ML-DSA-65** (FIPS 204, reserved `scheme_id = 0x05`) and **Falcon-512** (reserved `scheme_id = 0x06`). However, final opcode names, variant immediates, opcode costs, and any `MaxAppArgsSize` changes are **not yet locked on MainNet**.

Current AVM v12 limits constrain how each scheme fits into `AlgoPayOracleV2`:

| Scheme | `scheme_id` | Pubkey Size | Sig Size | Fits in `2,048 B` `MaxAppArgsSize`? | Strategy |
|---|---:|---:|---:|---|---|
| **ML-DSA-65** | `0x05` | `1,952 B` | **`3,309 B`** | **No** (exceeds `2,048 B`!) | 2-chunk atomic-group box staging |
| **Falcon-512** | `0x06` | **`897 B`** | **`~666 B`** (<= `752 B` max) | **Yes** (`293 + 752 = 1,045 B`) | Single-call `verify_payment()` (no staging!) |

## Decision

1. **Keep live `AlgoPayOracleV2.py` closed to `0x05` and `0x06`:**
   - `ENABLE_2027_PQ_PREVIEW = False` in `contracts/v2/staging_mldsa.py`.
   - `staging_mldsa.py` is **isolated** from `AlgoPayOracleV2.py` and **do NOT deploy** it to MainNet before the Jan 2027 consensus upgrade activates.
2. **ML-DSA-65 (`0x05`) 2-chunk atomic staging design:**
   - Split the `3,309 B` signature into:
     - Chunk 0: `1,700 B` (well under `2,048 B` including ABI selector + `32 B` `canonical_id_hash`)
     - Chunk 1: `1,609 B` (`1,700 + 1,609 = 3,309 B`)
   - Temporary box key: `b"s:" + sha256(Txn.sender || sha256(canonical_id))` (`34 B` key).
     - Binding to `Txn.sender` prevents cross-sender hijacking or overwriting another caller's staged chunks.
   - Temporary box MBR: `2,500 + 400 * (34 + 3,309) = 1,339,700 µALGO` (~`1.34 ALGO`).
   - Atomic release: `verify_staged_payment` and `abort_staged_payment` delete the staging box immediately (`net 0 MBR delta` within the atomic transaction group on success or abort).
   - Reject out-of-order chunk 1 (`"chunk 0 required"`), duplicate chunk 0 (`"chunk 0 already staged"`), wrong chunk sizes, and incomplete signatures.
3. **Falcon-512 (`0x06`) single-call path:**
   - With `897 B` pubkey (oracle box MBR `2,500 + 400 * (34 + 24 + 897) = 384,500 µALGO`) and `~666 B` typical signature (`<= 752 B` max), total `verify_payment` app-call args stay under `1,045 B` (`> 1,000 B` headroom below `2,048 B`). No staging required.

## Consequences & Jan 2027 Pre-Activation Checklist

Before flipping `ENABLE_2027_PQ_PREVIEW = True` or merging `0x05`/`0x06` into `AlgoPayOracleV2`:
- [ ] Record final Jan 2027 `go-algorand` release tag & commit SHA.
- [ ] Confirm exact `mldsa_verify` opcode signature, parameter order, and opcode cost (replace length-only preview check in `verify_staged_payment`).
- [ ] Confirm exact `falcon_verify` variant immediate for Falcon-512 (`897 B` pk) vs Falcon-1024 (`1,793 B` pk).
- [ ] Confirm whether `MaxAppArgsSize` remains `2,048 B` (if increased to `>= 4,096 B`, ML-DSA-65 can skip staging).
- [ ] Run full FNet/BetaNet `algod.simulate()` calibration for `ensure_budget()` and update SDK `SCHEME_ID` active matrix.
- [ ] Complete external security audit sign-off before MainNet deployment.

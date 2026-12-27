# MainNet Post-Quantum Admin Migration & Immutability Runbook

**Target Contract:** `AlgoPayOracleV2` (AVM v12+, ARC-56, schema `{ints: 8, bytes: 2}`, creator MBR `428,000 µALGO`)  
**Fee Rule (Algorand v5.0.0+):** Native Falcon-1024 (`pqsig`) outer transactions require **`3,000 µALGO`** minimum fee (ordinary Ed25519 hot fee-payer wallet stays `1,000 µALGO`).

> **WARNING:** `lock_immutable()` is **irreversible**. Never execute it until every step below is verified on TestNet AND external audit sign-off is archived.

## Pre-Flight Blockers (Must Clear Before MainNet BLS Quorum Enablement)
1. **Live-AVM BLS12-381 encoding & budget calibration:** Locked Phase 4 ABI passes Zcash/IETF compressed points (`96 B` G2 pubkey, `48 B` G1 sig, `64,100 µALGO` oracle box MBR), whereas AVM v12 `ec_add` / `ec_pairing_check` expect uncompressed affine points (`192 B` G2, `96 B` G1). On live LocalNet/TestNet (`test_localnet_integration.py`), either add an on-chain decompression witness check (`y^2 = x^3 + 4(1+u)` + sign bit) or store `192 B` uncompressed G2 keys (`102,500 µALGO` MBR), verify `ec_map_to` SSWU parity with `@noble/curves/bls12-381`, and calibrate `BUDGET_BLS_QUORUM` via `algod.simulate()`.
2. **External security audit sign-off:** Confirm **Trail of Bits** (or approved external auditor) report has zero open Critical/High findings against the exact deployed `approval.bin` SHA-256 hash.
3. **Bytecode verification:** Confirm `AlgoPayOracleV2.approval.teal` starts with `#pragma version 12`, contains `falcon_verify`, `ed25519verify_bare`, `ec_add`, `ec_map_to`, `ec_pairing_check`, and `AlgoPayOracleV2.approval.bin` is `<= 8,192 B`.

## Step-by-Step MainNet Cutover Checklist

### 1. Deploy Fresh `AlgoPayOracleV2`
- Deploy from a clean ceremony deployer account holding creator MBR (`428,000 µALGO` for `{ints: 8, bytes: 2}`) + initial box MBR float.
- Record `APP_ID`, `GENESIS_HASH`, and `approval.bin` SHA-256 in deployment manifest.
- Verify read-only getters immediately: `is_paused() == false`, `is_immutable() == false`, `get_quorum_threshold() == 0`, `get_active_bls_count() == 0`.
- Remember: `v1.1` remains untouched as read-only legacy (no in-place migration).

### 2. Seed Per-Currency Payment Policies
- For each production currency (`INR`, `USD`, etc.), call `set_policy(currency, "*", policy)` (`34,100 µALGO` MBR/box) with:
  - `min_lock_retention_secs = 259200` (72 hours — blocks delayed oracle re-signing while reclaiming replay-lock MBR). TestNet/demo policies may use `60`.
  - `max_ttl_secs = 300` (5 min default).
  - `allowed_scheme_mask`: enable Falcon-1024 (`0x02`), Hybrid (`0x08`), and BLS quorum (`0x04`) only after Pre-Flight Blocker #1 clears; disable legacy Ed25519 (`0x01`) for high-value actions.
  - `hybrid_threshold_minor`: e.g., `10_000_000` paise (`₹1,00,000`) for `INR`, `100_000` cents (`$1,000`) for `USD`.
- Confirm explicit disabled exact policies do **not** fall back to `"*"`.

### 3. Fund Contract MBR Float
- Replay-lock box MBR = `19,300 µALGO` (`b"r:" + sha256(canonical_id)[32]`).
- Worked sizing example: at 1,000 tx/day with `min_lock_retention_secs = 259200` (72 h), steady-state float is `3,000 * 19,300 = 57,900,000 µALGO` (`57.9 ALGO`), recycled hourly by the permissionless `prune_expired_locks` keeper.
- Keep `SAFETY_BUFFER_MICROALGO = 100,000` (`0.1 ALGO`) untouched (enforced by `withdraw_excess_mbr`).

### 4. Register Oracles (3–5 BLS Quorum + Falcon-1024 / Hybrid Fallback)
- Register 3–5 independent BLS12-381 oracle operators via `add_bls_oracle(pubkey_g2, bls_index, pop_sig_g1)` (`64,100 µALGO`/box with current 96 B layout; PoP signed over `SHA256("AlgoPay:BLS-PoP:" || genesis_hash || uint64be(app_id) || pubkey_g2)`).
  - Use distinct `bls_index` values in `0..63`; verify `get_active_bls_count()`.
  - Remember: revoking a BLS oracle keeps its `bls_index` bit occupied in `bls_occupied_mask` until `delete_revoked_oracle` runs after the `300 s` audit window (or while paused).
- Call `set_quorum_threshold(3)` (for 3-of-5) — confirm `get_quorum_threshold() == 3`.
- Register fallback Falcon-1024 (`742,900 µALGO` MBR) and Hybrid Ed25519+Falcon-1024 (`755,700 µALGO` MBR) oracle keys via `add_oracle`.
- Verify decoupled backend `FEE_PAYER_MNEMONIC` is a separate Ed25519 hot wallet (`1,000 µALGO` base fee) with zero oracle-signing or admin privileges.

### 5. Two-Step Admin Handoff to Native Falcon-1024 / Hybrid Multisig
1. Current deployer calls `propose_admin(falcon_or_hybrid_multisig_addr)`.
2. Verify `pending_admin` matches the target hardware/multisig address byte-for-byte.
3. Run fee & state rehearsal check:
   ```powershell
   contracts/.venv/Scripts/python.exe contracts/scripts/verify_admin_rekey.py --app-id <APP_ID> --is-falcon-admin --fee-microalgo 3000
   ```
4. Target native Falcon-1024 admin calls `accept_admin()` with outer fee **`>= 3,000 µALGO`** (1,000 µALGO fails under Algorand v5.0.0).
5. Confirm old deployer wallet is rejected (`"only admin"`).

### 6. Circuit-Breaker Rehearsal
- Signed by the new native Falcon-1024 admin (outer fee **`3,000 µALGO`** each):
  1. Call `set_paused(true)` -> confirm `is_paused() == true` and `verify_payment` / `verify_quorum_payment` reject with `"contract paused"`.
  2. Call `set_paused(false)` -> confirm `is_paused() == false` and live verification resumes.

### 7. Final Audit Verification & `lock_immutable()`
- Archive Trail of Bits / external audit sign-off alongside `approval.bin` SHA-256, `APP_ID`, oracle key IDs, and `admin_address`.
- Confirm zero test/demo oracle keys or `60 s` retention policies remain active on MainNet.
- New native Falcon-1024 admin calls `lock_immutable()` (outer fee **`3,000 µALGO`**).
- Confirm `is_immutable() == true` and that both `update_application()` and `delete_application()` fail permanently with `"contract is immutable"`.

## Rollback / Incident Response
- **Before `lock_immutable()`:** `set_paused(true)` -> revoke compromised oracle or deploy patched bytecode via `update_application()` -> `set_paused(false)`.
- **After `lock_immutable()`:** `set_paused(true)` freezes verification immediately (`3,000 µALGO` Falcon admin fee); revoke compromised oracle(s) (paused bypasses threshold floor and `300 s` audit window); register replacement keys; `set_paused(false)`.
- **Hot fee-payer compromise:** Rotate `FEE_PAYER_MNEMONIC` immediately; attacker cannot forge APC-2 proofs or execute governance calls.

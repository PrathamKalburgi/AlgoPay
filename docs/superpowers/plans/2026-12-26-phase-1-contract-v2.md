# Phase 1: APC-2 Spec & `AlgoPayOracleV2` Smart Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build, simulate, test, and compile `AlgoPayOracleV2` (`algopy` / PuyaPy, AVM v12+, ARC-56) implementing APC-2 digest verification for Ed25519 (`0x01`), Falcon-1024 (`0x02`), and Hybrid (`0x04`) with key-ID box indirection, `min_lock_retention_secs`, wildcard policy fallback, strict revocation, `ensure_budget`, MBR controls, and guarded upgrades.

**Architecture:** Fresh contract deployment (`AlgoPayOracleV2.py`) leaving v1.1 `AlgoPayOracle.py` untouched as legacy. Uses `Global.genesis_hash` natively, SHA-256 length-prefixed `APC2_DIGEST`, `b"o:"`/`b"r:"`/`b"p:"` namespaced boxes, permissionless `prune_expired_locks`, and off-server two-step `admin_address` governance.

**Tech Stack:** Python `>=3.12`, `algorand-python` `^4.0.0`, `puyapy` `^5.10.0`, AlgoKit CLI, `algokit-utils` (Python) + `pytest`, Docker/LocalNet (or `algorand-python-testing`).

**Spec:** `docs/superpowers/specs/2026-12-26-algopay-v2-overhaul-design.md`

## Global Constraints
- Box MBR formula: `2,500 + 400 × (key_len + value_len)` µALGO (`0x01`: 38,500; `0x02`: 742,900; `0x03`: 64,100; `0x04`: 755,700; `b"r:"`: 19,300; `b"p:"`: 34,100).
- `canonical_id` ≤ **128 UTF-8 bytes**; `action` ≤ **64 UTF-8 bytes** (exact `"*"` reserved for wildcard policy box only, rejected in `verify_payment`).
- `oracle.status != ORACLE_ACTIVE (1)` rejects unconditionally — NEVER check `timestamp < revoked_at`.
- `CLOCK_SKEW_SECS = 30`, `GRACE_BUFFER_SECS = 60`, `SAFETY_BUFFER_MICROALGO = 100_000`.
- `PaymentVerifiedV2` log + ABI return log must stay ≤ **1,024 bytes** (max ~309 B).
- `UpdateApplication` requires `sender == admin_address && immutable == 0 && paused == 1`; `DeleteApplication` additionally requires `active_oracle_count == 0`.
- Every inner txn sets `fee=0` and `rekey_to=zero_address`, `close_remainder_to=zero_address` (payments); `ensure_budget` uses `OpUpFeeSource.GroupCredit`.
- All mutable ARC-4 values copied with `.copy()` before storage write.
- Delete `nop()` from public ABI.

## Review Focus
- Compromised oracle key revoked at `t = 1000` submits a proof backdated to `t = 950` (`expires_at = 1250`) — must REJECT (`"oracle not active"`).
- Exact policy `(INR, "mint")` exists with `enabled = False`, while wildcard `(INR, "*")` exists with `enabled = True` — must REJECT (`"policy disabled"`), never fall back to wildcard.
- Caller submits a `verify_payment` call with `action = "*"` — must REJECT (`"wildcard action reserved"`).
- Caller passes `canonical_id = "razorpay:pay_1"` + `action = "mint"` signature with `canonical_id = "razorpay:pay_1m"` + `action = "int"` — length-prefixed `APC2_DIGEST` must produce distinct digests and REJECT.
- `prune_expired_locks([still_locked_hash, missing_hash, expired_hash])` — must delete ONLY `expired_hash`, skip the others without aborting, and return `1`.

---

### Task 0: Install Python / `puyapy` / AlgoKit Toolchain & Verify `falcon_verify`

**Files:**
- Create: `contracts/pyproject.toml`
- Create: `contracts/tests/test_toolchain_smoke.py`

**Interfaces:**
- Consumes: Host OS (Windows 10/11 or WSL2 / Docker).
- Produces: Working `python >= 3.12`, `puyapy`, `algorand-python`, `algokit`, and verified `op.falcon_verify` signature/encoding framing + `ensure_budget` import path.

- [ ] **Step 1: Install Python 3.12+, `algorand-python`, `puyapy`, `pytest`, `algokit-utils`, and AlgoKit CLI**

Ensure the Windows Store `python.exe` stub is bypassed (install Python 3.12+ or use WSL2/Docker), create `contracts/.venv`, and install `algorand-python>=4.0.0`, `puyapy>=5.10.0`, `pytest`, `algokit-utils>=4.2.3`, `algorand-python-testing`. Install `algokit` CLI and verify Docker is available for LocalNet.

- [ ] **Step 2: Pin `contracts/pyproject.toml` and verify `op.falcon_verify` + TEAL target**

Inspect installed `algopy.op.falcon_verify` stub and `ensure_budget` / `OpUpFeeSource` signatures. Record exact Falcon-1024 wire encoding (compressed vs 1,232 vs 1,280 B) and TEAL pragma target (`>=12`) in a comment header in `contracts/v2/constants.py` (created in Task 1).

- [ ] **Step 3: Verify compiler and LocalNet boot**

Run: `contracts/.venv/Scripts/puyapy --version; algokit --version`
Expected: `puyapy` `5.10.x` (or latest 5.x) and `algokit` version printed cleanly.

- [ ] **Step 4: Run `test_toolchain_smoke.py` verifying a tiny `falcon_verify` test vector compiles**

Run: `contracts/.venv/Scripts/pytest contracts/tests/test_toolchain_smoke.py -v`
Expected: PASS (confirms exact Falcon-1024 byte framing matches `go-algorand` AVM verifier).

- [ ] **Step 5: Commit**

```bash
git add -- contracts/pyproject.toml contracts/tests/test_toolchain_smoke.py
git commit -m "chore(contracts): set up PuyaPy toolchain and verify falcon_verify framing"
```

---

### Task 1: Constants, ARC-4 Structs, `APC2_DIGEST`, and Key-ID Helpers

**Files:**
- Create: `contracts/v2/constants.py`
- Create: `contracts/v2/types.py`
- Create: `contracts/v2/crypto.py`
- Test: `contracts/tests/test_apc2_crypto.py`

**Interfaces:**
- Consumes: Task 0 verified `op.falcon_verify` stub and Falcon-1024 wire length constants.
- Produces:
  - Constants: `SCHEME_ED25519 = 1`, `SCHEME_FALCON1024 = 2`, `SCHEME_BLS_QUORUM = 3`, `SCHEME_HYBRID = 4`, `ORACLE_ACTIVE = 1`, `ORACLE_REVOKED = 2`, `CLOCK_SKEW_SECS = 30`, `GRACE_BUFFER_SECS = 60`, `REVOCATION_AUDIT_SECS = 300`, `SAFETY_BUFFER_MICROALGO = 100_000`, `MAX_CANONICAL_ID_BYTES = 128`, `MAX_ACTION_BYTES = 64`, box prefixes `b"o:"`, `b"r:"`, `b"p:"`.
  - Structs: `OracleRecord`, `PaymentPolicy`, `PaymentVerifiedV2`.
  - Subroutines: `compute_key_id(scheme_id: UInt64, pubkey: Bytes) -> Bytes`, `build_apc2_digest(genesis_hash, app_id, scheme_id, canonical_id, action, currency, amount_minor, timestamp, expires_at, metadata_hash) -> Bytes`, `verify_scheme_signature(scheme_id, digest, pubkey, signature) -> bool`, `scheme_bit(scheme_id) -> UInt64`, `calc_oracle_mbr_bytes(pubkey_len: UInt64) -> UInt64`, `budget_for_scheme(scheme_id: UInt64) -> UInt64`.

- [ ] **Step 1: Write failing unit tests for `APC2_DIGEST`, `key_id`, boundary collision, and MBR math**

Assert:
- `build_apc2_digest("razorpay:pay_1", "mint", ...)` != `build_apc2_digest("razorpay:pay_1m", "int", ...)`.
- Changing `genesis_hash`, `app_id`, `scheme_id`, or `metadata_hash` changes digest.
- `compute_key_id(scheme_id, pubkey)` matches Python `hashlib.new("sha512_256", b"AlgoPay:Key:" + bytes([scheme_id]) + pubkey).digest()`.
- `calc_oracle_mbr_bytes` returns exact `38_500` (Ed25519 32 B), `742_900` (Falcon 1,793 B), `64_100` (BLS 96 B), `755_700` (Hybrid 1,825 B).
- `verify_scheme_signature` passes valid Ed25519, Falcon-1024, and Hybrid (`ed_sig[64] || falcon_sig`) vectors and rejects single-leg corruption in Hybrid.

- [ ] **Step 2: Run tests to verify failure**

Run: `contracts/.venv/Scripts/pytest contracts/tests/test_apc2_crypto.py -v`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `constants.py`, `types.py`, and `crypto.py`**

Implement `build_apc2_digest` using exact length-prefixed SHA-256 layout from Spec §5.2 (`op.sha256`, `op.itob` 8 B BE, `op.extract(op.itob(n), 6, 2)` 2 B BE lengths). Implement `OracleRecord` (24 B header + `arc4.DynamicBytes`), `PaymentPolicy` (fixed 42 B), and `PaymentVerifiedV2` (≤304 B). Use `op.sha512_256` for `compute_key_id`.

- [ ] **Step 4: Run tests to verify pass**

Run: `contracts/.venv/Scripts/pytest contracts/tests/test_apc2_crypto.py -v`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- contracts/v2/constants.py contracts/v2/types.py contracts/v2/crypto.py contracts/tests/test_apc2_crypto.py
git commit -m "feat(contracts): add APC-2 digest, key-id derivation, structs, and scheme verifiers"
```

---

### Task 2: Governance, Oracle Registry, Policies, and MBR Controls (`AlgoPayOracleV2.py`)

**Files:**
- Create: `contracts/v2/AlgoPayOracleV2.py`
- Test: `contracts/tests/test_governance_and_registry.py`

**Interfaces:**
- Consumes: Task 1 `constants.py`, `types.py`, `crypto.py`.
- Produces ABI methods:
  - `create() -> void`
  - `propose_admin(new_admin: arc4.Address) -> void`, `accept_admin() -> void`, `cancel_admin_transfer() -> void`
  - `set_paused(paused: arc4.Bool) -> void`, `lock_immutable() -> void`
  - `update_application() -> void` (`UpdateApplication`), `delete_application() -> void` (`DeleteApplication`)
  - `add_oracle(scheme_id: arc4.UInt8, pubkey: arc4.DynamicBytes) -> arc4.StaticBytes[32]`
  - `revoke_oracle(oracle_key_id: arc4.StaticBytes[32]) -> void`
  - `delete_revoked_oracle(oracle_key_id: arc4.StaticBytes[32]) -> void`
  - `set_policy(currency: arc4.StaticBytes[3], action: arc4.String, policy: PaymentPolicy) -> void`
  - `get_policy(currency: arc4.StaticBytes[3], action: arc4.String) -> PaymentPolicy` (readonly, applies exact-then-wildcard rule)
  - `get_oracle_mbr(scheme_id: arc4.UInt8) -> arc4.UInt64` (readonly), `get_policy_mbr() -> arc4.UInt64` (readonly), `get_lock_mbr() -> arc4.UInt64` (readonly)
  - `withdraw_excess_mbr(receiver: arc4.Address, amount: arc4.UInt64) -> void`
  - `is_oracle_active(oracle_key_id: arc4.StaticBytes[32]) -> arc4.Bool` (readonly)

- [ ] **Step 1: Write failing tests for governance, oracle lifecycle, policies, and MBR guards**

Assert:
- Non-admin rejected on every privileged method; two-step `propose_admin` + `accept_admin` transfers authority cleanly; `new_admin == zero_address` rejected.
- `update_application` fails when unpaused; succeeds when `paused == 1 && immutable == 0`; fails permanently after `lock_immutable()`.
- `delete_application` fails if `active_oracle_count > 0` even when paused; succeeds when `paused == 1 && immutable == 0 && active_oracle_count == 0`.
- `add_oracle` rejects duplicate `oracle_key_id`, rejects wrong pubkey lengths, rejects `0x05`/`0x06`, accepts optional preceding `Payment` txn (rejects if that payment has non-zero `rekey_to`/`close_remainder_to`).
- `revoke_oracle` sets `status = ORACLE_REVOKED`, `revoked_at = Global.latest_timestamp`, decrements `active_oracle_count`; `delete_revoked_oracle` enforces `REVOCATION_AUDIT_SECS` unless `paused == 1`.
- `set_policy` enforces `max_amount_minor >= min_amount_minor` (or `0` = unbounded), `max_ttl_secs > 0`, valid 3 uppercase ASCII currency bytes, `action.bytes.length <= 64`, returns MBR `34_100`.
- `withdraw_excess_mbr` rejects if `app.balance < app.min_balance + 100_000 + amount`; succeeds with `fee=0` inner payment otherwise.

- [ ] **Step 2: Run tests to verify failure**

Run: `contracts/.venv/Scripts/pytest contracts/tests/test_governance_and_registry.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `AlgoPayOracleV2.py` state, governance, registry, policy, and MBR methods**

Use `@subroutine def validate_optional_mbr_payment() -> None` checking `Txn.group_index > 0` and preceding `Payment` targeting `Global.current_application_address`. Use `.copy()` when saving `OracleRecord` and `PaymentPolicy` structs.

- [ ] **Step 4: Run tests to verify pass**

Run: `contracts/.venv/Scripts/pytest contracts/tests/test_governance_and_registry.py -v`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add -- contracts/v2/AlgoPayOracleV2.py contracts/tests/test_governance_and_registry.py
git commit -m "feat(contracts): implement v2 governance, oracle registry, policy boxes, and MBR controls"
```

---

### Task 3: `verify_payment`, `prune_expired_locks`, Calibration & LocalNet Integration Tests

**Files:**
- Modify: `contracts/v2/AlgoPayOracleV2.py`
- Test: `contracts/tests/test_verify_and_prune.py`
- Test: `contracts/tests/test_localnet_integration.py`

**Interfaces:**
- Consumes: Tasks 1–2 contract state, helpers, and structs.
- Produces:
  - `verify_payment(canonical_id: arc4.String, action: arc4.String, currency: arc4.StaticBytes[3], amount_minor: arc4.UInt64, timestamp: arc4.UInt64, expires_at: arc4.UInt64, metadata_hash: arc4.StaticBytes[32], oracle_key_id: arc4.StaticBytes[32], signature: arc4.DynamicBytes) -> arc4.Bool`
  - `prune_expired_locks(lock_hashes: arc4.DynamicArray[arc4.StaticBytes[32]]) -> arc4.UInt64`
  - `check_payment(lock_hash: arc4.StaticBytes[32]) -> arc4.Bool` (readonly)
  - `get_stats() -> arc4.UInt64` (readonly), `get_oracle_count() -> arc4.UInt64` (readonly), `get_active_oracle_count() -> arc4.UInt64` (readonly)
  - Compiled `contracts/v2/AlgoPayOracleV2.arc56.json`, `.approval.teal`, `.clear.teal`.

- [ ] **Step 1: Write failing tests covering verification, revocation, policy fallback, pruning, and 128-byte limits**

Include all 5 Review Focus cases explicitly:
1. Backdated proof from revoked oracle (`timestamp < revoked_at`) rejects unconditionally.
2. Disabled exact policy `(INR, "mint")` rejects even when `(INR, "*")` is enabled.
3. `action = "*"` rejects with `"wildcard action reserved"`.
4. Boundary collision pair rejects.
5. `prune_expired_locks([locked, missing, expired])` deletes only `expired`, returns `1`, reclaims `19,300 µALGO` MBR.
Plus: `canonical_id` of 128 B succeeds on Hybrid (`0x04`) and 129 B rejects; `amount_minor >= hybrid_threshold_minor` rejects Falcon-1024 (`0x02`) and accepts Hybrid (`0x04`); `paused == 1` rejects `verify_payment`; `timestamp > latest_timestamp + 30` rejects; `expires_at - timestamp > policy.max_ttl_secs` rejects; `latest_timestamp > expires_at` rejects; `min_lock_retention_secs` keeps box locked past `expires_at + 60` until `prunable_after`.

- [ ] **Step 2: Run unit tests to verify failure**

Run: `contracts/.venv/Scripts/pytest contracts/tests/test_verify_and_prune.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `verify_payment`, `prune_expired_locks`, and read-only helpers**

Order checks in `verify_payment`: `paused == 0` → `canonical_id` ≤ 128 B, `action` ≤ 64 B, `action != "*"` → validate optional preceding MBR payment → lookup oracle box, assert `status == ORACLE_ACTIVE` → `ensure_budget(budget_for_scheme(oracle.scheme_id), fee_source=OpUpFeeSource.GroupCredit)` → policy resolution (exact, else wildcard ONLY if exact absent; assert `enabled`) → `amount_minor` min/max → `allowed_scheme_mask` & `hybrid_threshold_minor` → underflow-safe timestamp & TTL checks → replay lock box `b"r:" + sha256(canonical_id)` absent → compute `APC2_DIGEST` with `Global.genesis_hash`, `Global.current_application_id.id`, `oracle.scheme_id` → `verify_scheme_signature` → write `prunable_after` to lock box → increment `total_verified` → emit `PaymentVerifiedV2` with `signer_bitmask = 0`.

- [ ] **Step 4: Compile ARC-56 artifact, run unit tests + LocalNet simulation & opcode calibration**

Run: `contracts/.venv/Scripts/puyapy contracts/v2/AlgoPayOracleV2.py --out-dir contracts/v2; contracts/.venv/Scripts/pytest contracts/tests/test_verify_and_prune.py contracts/tests/test_localnet_integration.py -v`
Record actual `simulate()` opcode budgets for `0x01`, `0x02`, and `0x04`, adjust `budget_for_scheme()` if needed so each scheme passes with minimal OpUp txns, verify `PaymentVerifiedV2` + return log ≤ 309 B, and verify `AlgoPayOracleV2.arc56.json` exists with NO `nop` method. Also run Trail of Bits 11-pattern review / `tealer` if installed.

- [ ] **Step 5: Commit**

```bash
git add -- contracts/v2/ contracts/tests/
git commit -m "feat(contracts): complete AlgoPayOracleV2 with APC-2, policies, pruning, and ARC-56 build"
```

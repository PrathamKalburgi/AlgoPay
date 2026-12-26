"""Protocol constants for AlgoPay Oracle v2.0 (APC-2).

Verified against installed toolchain (`algorand-python==4.0.0`, `puyapy==5.10.1`):
- `algopy.op.falcon_verify(data, sig, pubkey) -> bool`
  - TEAL opcode: `falcon_verify` (opcode 133 / 0x85, cost: 1,700)
  - Signature encoding: deterministic FALCON-1024 **compressed-format**, variable
    length, maximum **1,423 bytes** (not fixed 1,232 or 1,280 B)
  - Pubkey encoding: **1,793 bytes**
  - Minimum AVM version: **12** (MUST compile with `--target-avm-version 12`;
    puyapy's default target is 11)
- Hybrid (`0x04`) worst-case app-call args size:
  4 (selector) + 130 (canonical_id) + 66 (action) + 3 (currency) + 8 (amount_minor)
  + 8 (timestamp) + 8 (expires_at) + 32 (metadata_hash) + 32 (oracle_key_id)
  + 2 (sig len) + 64 (Ed25519 sig) + 1,423 (max Falcon-1024 compressed sig)
  = **1,780 bytes** (268 bytes headroom below the 2,048-byte AVM limit).
- `arc4.StaticBytes` does NOT exist in `algorand-python==4.0.0`; fixed-byte ARC-4
  fields use `arc4.StaticArray[arc4.Byte, Literal[N]]` (`byte[N]` on the wire).
"""

# ── Scheme Registry (scheme_id: uint8) ────────────────────────────────────────
SCHEME_ED25519 = 1       # 0x01: legacy Ed25519 (32 B pk, 64 B sig)
SCHEME_FALCON1024 = 2    # 0x02: Falcon-1024 / FN-DSA default (1,793 B pk, <=1,423 B sig)
SCHEME_BLS_QUORUM = 3    # 0x03: BLS12-381 t-of-n quorum (Phase 4; 96 B G2 pk, 48 B G1 agg)
SCHEME_HYBRID = 4        # 0x04: Hybrid Ed25519 + Falcon-1024 (1,825 B pk, <=1,487 B sig)
# 0x05 (ML-DSA-65) and 0x06 (Falcon-512) are reserved post-Jan-2027 slots.

ED25519_PUBKEY_BYTES = 32
ED25519_SIG_BYTES = 64
FALCON1024_PUBKEY_BYTES = 1793
FALCON1024_MAX_SIG_BYTES = 1423
BLS_G2_PUBKEY_BYTES = 96
BLS_G1_SIG_BYTES = 48
HYBRID_PUBKEY_BYTES = ED25519_PUBKEY_BYTES + FALCON1024_PUBKEY_BYTES      # 1,825 B
HYBRID_MAX_SIG_BYTES = ED25519_SIG_BYTES + FALCON1024_MAX_SIG_BYTES        # 1,487 B

# ── Oracle Statuses ───────────────────────────────────────────────────────────
ORACLE_ACTIVE = 1
ORACLE_REVOKED = 2

# ── Timing, Safety, and Input Caps ────────────────────────────────────────────
CLOCK_SKEW_SECS = 30
GRACE_BUFFER_SECS = 60
REVOCATION_AUDIT_SECS = 300
SAFETY_BUFFER_MICROALGO = 100_000
MAX_CANONICAL_ID_BYTES = 128
MAX_ACTION_BYTES = 64
CURRENCY_BYTES = 3

# ── Box Storage Prefixes & MBR Math (2,500 + 400 * (key_len + value_len)) ─────
BOX_BASE_MBR = 2_500
BOX_BYTE_MBR = 400

ORACLE_BOX_PREFIX = b"o:"
LOCK_BOX_PREFIX = b"r:"
POLICY_BOX_PREFIX = b"p:"

ORACLE_KEY_LEN = 2 + 32               # b"o:" + oracle_key_id[32] = 34 B
ORACLE_RECORD_HEADER_BYTES = 24       # 1 + 1 + 2 + 8 + 8 + 2 (offset) + 2 (len) = 24 B
LOCK_KEY_LEN = 2 + 32                 # b"r:" + sha256(canonical_id)[32] = 34 B
LOCK_VALUE_LEN = 8                    # prunable_after: UInt64 = 8 B
POLICY_KEY_LEN = 2 + 3 + 32           # b"p:" + currency[3] + sha256(action)[32] = 37 B
POLICY_VALUE_LEN = 42                 # 8 + 8 + 8 + 8 + 1 + 8 + 1 = 42 B

LOCK_MBR_MICROALGO = BOX_BASE_MBR + BOX_BYTE_MBR * (LOCK_KEY_LEN + LOCK_VALUE_LEN)         # 19,300
POLICY_MBR_MICROALGO = BOX_BASE_MBR + BOX_BYTE_MBR * (POLICY_KEY_LEN + POLICY_VALUE_LEN)   # 34,100

# ── Domain Separation Literals ────────────────────────────────────────────────
KEY_ID_DOMAIN = b"AlgoPay:Key:"       # 12 B ASCII
APC2_DOMAIN = b"AlgoPay:APC2:"        # 13 B ASCII
WILDCARD_ACTION = b"*"                # Reserved exclusively for wildcard policy box

# ── Initial Opcode Budget Targets (OpUpFeeSource.GroupCredit) ─────────────────
BUDGET_ED25519 = 2_200
BUDGET_FALCON1024 = 2_000
BUDGET_HYBRID = 4_000
BUDGET_BLS_QUORUM = 4_500

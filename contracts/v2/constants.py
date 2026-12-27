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
BLS_POP_DOMAIN = b"AlgoPay:BLS-PoP:"  # 16 B ASCII
BLS_DST_POP = b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_POP_"  # 43 B RFC 9380 DST
WILDCARD_ACTION = b"*"                # Reserved exclusively for wildcard policy box

# ── BLS12-381 Quorum Constants ────────────────────────────────────────────────
BLS_MAX_SIGNERS = 64
BLS_G1_UNCOMPRESSED_BYTES = 96
BLS_G2_UNCOMPRESSED_BYTES = 192
BLS_COMPRESSED_G1_INFINITY = b"\xc0" + b"\x00" * 47
BLS_COMPRESSED_G2_INFINITY = b"\xc0" + b"\x00" * 95
# Base field modulus p (48 B big-endian)
BLS12_381_P_BYTES = (
    b"\x1a\x01\x11\xea\x39\x7f\xe6\x9a\x4b\x1b\xa7\xb6\x43\x4b\xac\xd7"
    b"\x64\x77\x4b\x84\xf3\x85\x12\xbf\x67\x30\xd2\xa0\xf6\xb0\xf6\x24"
    b"\x1e\xab\xff\xfe\xb1\x53\xff\xff\xb9\xfe\xff\xff\xff\xff\xaa\xab"
)
# Verified negated BLS12-381 G2 generator -G2 in uncompressed Fp2 affine encoding:
# X0 (48 B) || X1 (48 B) || (-Y0 mod p) (48 B) || (-Y1 mod p) (48 B) = 192 B.
BLS12_381_NEG_G2_GENERATOR_UNCOMPRESSED = (
    b"\x02\x4a\xa2\xb2\xf0\x8f\x0a\x91\x26\x08\x05\x27\x2d\xc5\x10\x51"
    b"\xc6\xe4\x7a\xd4\xfa\x40\x3b\x02\xb4\x51\x0b\x64\x7a\xe3\xd1\x77"
    b"\x0b\xac\x03\x26\xa8\x05\xbb\xef\xd4\x80\x56\xc8\xc1\x21\xbd\xb8"
    b"\x13\xe0\x2b\x60\x52\x71\x9f\x60\x7d\xac\xd3\xa0\x88\x27\x4f\x65"
    b"\x59\x6b\xd0\xd0\x99\x20\xb6\x1a\xb5\xda\x61\xbb\xdc\x7f\x50\x49"
    b"\x33\x4c\xf1\x12\x13\x94\x5d\x57\xe5\xac\x7d\x05\x5d\x04\x2b\x7e"
    b"\x0d\x1b\x3c\xc2\xc7\x02\x78\x88\xbe\x51\xd9\xef\x69\x1d\x77\xbc"
    b"\xb6\x79\xaf\xda\x66\xc7\x3f\x17\xf9\xee\x38\x37\xa5\x50\x24\xf7"
    b"\x8c\x71\x36\x32\x75\xa7\x5d\x75\xd8\x6b\xab\x79\xf7\x47\x82\xaa"
    b"\x13\xfa\x4d\x4a\x0a\xd8\xb1\xce\x18\x6e\xd5\x06\x17\x89\x21\x3d"
    b"\x99\x39\x23\x06\x6d\xdd\xaf\x10\x40\xbc\x3f\xf5\x9f\x82\x5c\x78"
    b"\xdf\x74\xf2\xd7\x54\x67\xe2\x5e\x0f\x55\xf8\xa0\x0f\xa0\x30\xed"
)

# ── Opcode Budget Targets (OpUpFeeSource.GroupCredit) ─────────────────────────
BUDGET_ED25519 = 2_200
BUDGET_FALCON1024 = 2_000
BUDGET_HYBRID = 4_000
# BLS12-381 2-pair ec_pairing_check (~33,000) + 2x ec_map_to (~3,900) + ec_add (~290/signer)
# MUST be calibrated via algod.simulate() on LocalNet before MainNet activation.
BUDGET_BLS_QUORUM = 38_000

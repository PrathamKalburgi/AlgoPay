"""APC-2 cryptographic helpers, key-ID derivation, scheme verification, BLS12-381, and MBR/budget math."""

from algopy import BigUInt, Bytes, UInt64, op, subroutine

from .constants import (
    APC2_DOMAIN,
    BLS12_381_NEG_G2_GENERATOR_UNCOMPRESSED,
    BLS12_381_P_BYTES,
    BLS_COMPRESSED_G1_INFINITY,
    BLS_COMPRESSED_G2_INFINITY,
    BLS_DST_POP,
    BLS_G1_SIG_BYTES,
    BLS_G2_PUBKEY_BYTES,
    BLS_POP_DOMAIN,
    BOX_BASE_MBR,
    BOX_BYTE_MBR,
    BUDGET_BLS_QUORUM,
    BUDGET_ED25519,
    BUDGET_FALCON1024,
    BUDGET_HYBRID,
    CURRENCY_BYTES,
    ED25519_PUBKEY_BYTES,
    ED25519_SIG_BYTES,
    FALCON1024_MAX_SIG_BYTES,
    FALCON1024_PUBKEY_BYTES,
    HYBRID_MAX_SIG_BYTES,
    HYBRID_PUBKEY_BYTES,
    KEY_ID_DOMAIN,
    MAX_ACTION_BYTES,
    MAX_CANONICAL_ID_BYTES,
    ORACLE_KEY_LEN,
    ORACLE_RECORD_HEADER_BYTES,
    SCHEME_BLS_QUORUM,
    SCHEME_ED25519,
    SCHEME_FALCON1024,
    SCHEME_HYBRID,
)


@subroutine
def compute_key_id(scheme_id: UInt64, pubkey: Bytes) -> Bytes:
    """Derive 32-byte key ID: SHA512_256("AlgoPay:Key:" || scheme_id[1] || pubkey)."""
    scheme_byte = op.extract(op.itob(scheme_id), 7, 1)
    return op.sha512_256(Bytes(KEY_ID_DOMAIN) + scheme_byte + pubkey)


@subroutine
def build_apc2_digest(
    genesis_hash: Bytes,
    app_id: UInt64,
    scheme_id: UInt64,
    canonical_id: Bytes,
    action: Bytes,
    currency: Bytes,
    amount_minor: UInt64,
    timestamp: UInt64,
    expires_at: UInt64,
    metadata_hash: Bytes,
) -> Bytes:
    """Compute domain-separated, length-prefixed 32-byte APC-2 SHA-256 digest (Spec §5.2)."""
    assert genesis_hash.length == UInt64(32), "genesis_hash must be 32 bytes"
    assert currency.length == UInt64(CURRENCY_BYTES), "currency must be 3 bytes"
    assert metadata_hash.length == UInt64(32), "metadata_hash must be 32 bytes"
    assert canonical_id.length <= UInt64(MAX_CANONICAL_ID_BYTES), "canonical_id too long"
    assert action.length <= UInt64(MAX_ACTION_BYTES), "action too long"

    scheme_byte = op.extract(op.itob(scheme_id), 7, 1)
    canon_len = op.extract(op.itob(canonical_id.length), 6, 2)
    action_len = op.extract(op.itob(action.length), 6, 2)

    frame = (
        Bytes(APC2_DOMAIN)
        + genesis_hash
        + op.itob(app_id)
        + scheme_byte
        + canon_len
        + canonical_id
        + action_len
        + action
        + currency
        + op.itob(amount_minor)
        + op.itob(timestamp)
        + op.itob(expires_at)
        + metadata_hash
    )
    return op.sha256(frame)


@subroutine
def build_bls_pop_digest(genesis_hash: Bytes, app_id: UInt64, pubkey_g2: Bytes) -> Bytes:
    """Compute BLS Proof-of-Possession digest bound to genesis_hash, app_id, and pubkey_g2."""
    assert genesis_hash.length == UInt64(32), "genesis_hash must be 32 bytes"
    assert pubkey_g2.length == UInt64(BLS_G2_PUBKEY_BYTES), "invalid BLS G2 pubkey length"
    return op.sha256(Bytes(BLS_POP_DOMAIN) + genesis_hash + op.itob(app_id) + pubkey_g2)


@subroutine
def is_bls_g1_infinity(sig_g1: Bytes) -> bool:
    """Reject point-at-infinity encodings for BLS12-381 G1 signatures."""
    return (
        sig_g1 == Bytes(BLS_COMPRESSED_G1_INFINITY)
        or sig_g1 == op.bzero(UInt64(BLS_G1_SIG_BYTES))
        or sig_g1 == op.bzero(UInt64(96))
    )


@subroutine
def is_bls_g2_infinity(pubkey_g2: Bytes) -> bool:
    """Reject point-at-infinity encodings for BLS12-381 G2 public keys."""
    return (
        pubkey_g2 == Bytes(BLS_COMPRESSED_G2_INFINITY)
        or pubkey_g2 == op.bzero(UInt64(BLS_G2_PUBKEY_BYTES))
        or pubkey_g2 == op.bzero(UInt64(192))
    )


@subroutine
def _pad_48(raw: Bytes) -> Bytes:
    if raw.length >= UInt64(48):
        return op.extract(raw, raw.length - UInt64(48), 48)
    return op.bzero(UInt64(48) - raw.length) + raw


@subroutine
def bls_expand_message_xmd_128(msg: Bytes) -> Bytes:
    """RFC 9380 Section 5.3.1 expand_message_xmd (SHA-256, len=128) with BLS_DST_POP."""
    dst = Bytes(BLS_DST_POP)
    dst_prime = dst + op.extract(op.itob(dst.length), 7, 1)
    # z_pad (64 B) || msg || I2OSP(128, 2) || I2OSP(0, 1) || DST_prime
    b0 = op.sha256(op.bzero(UInt64(64)) + msg + Bytes.from_hex("008000") + dst_prime)
    b1 = op.sha256(b0 + Bytes.from_hex("01") + dst_prime)
    b2 = op.sha256((b0 ^ b1) + Bytes.from_hex("02") + dst_prime)
    b3 = op.sha256((b0 ^ b2) + Bytes.from_hex("03") + dst_prime)
    b4 = op.sha256((b0 ^ b3) + Bytes.from_hex("04") + dst_prime)
    return b1 + b2 + b3 + b4


@subroutine
def bls_hash_to_g1(msg: Bytes) -> Bytes:
    """Map msg to BLS12-381 G1 using RFC 9380 expand_message_xmd + AVM ec_map_to/ec_add.

    NOTE (Live-AVM Calibration): verify ec_map_to SSWU isogeny & cofactor-clearing parity
    against @noble/curves/bls12-381 on live LocalNet before MainNet activation.
    """
    uniform = bls_expand_message_xmd_128(msg)
    p = BigUInt.from_bytes(Bytes(BLS12_381_P_BYTES))
    u0 = _pad_48((BigUInt.from_bytes(op.extract(uniform, 0, 64)) % p).bytes)
    u1 = _pad_48((BigUInt.from_bytes(op.extract(uniform, 64, 64)) % p).bytes)
    q0 = op.EllipticCurve.map_to(op.EC.BLS12_381g1, u0)
    q1 = op.EllipticCurve.map_to(op.EC.BLS12_381g1, u1)
    return op.EllipticCurve.add(op.EC.BLS12_381g1, q0, q1)


@subroutine
def verify_bls_signature(msg_digest: Bytes, pubkey_g2: Bytes, sig_g1: Bytes) -> bool:
    """Verify BLS12-381 signature: e(sig_g1, -G2) * e(H(msg_digest), pubkey_g2) == 1.

    NOTE (Live-AVM Encoding Calibration): Locked Phase 4 cross-layer ABI stores and passes
    IETF compressed BLS12-381 points (96 B G2, 48 B G1; 64,100 µALGO oracle box MBR), whereas
    AVM v12 `ec_add` / `ec_pairing_check` expect uncompressed affine points (192 B G2, 96 B G1).
    Before enabling BLS quorum on MainNet, verify on live LocalNet whether to add an on-chain
    decompression witness (`y^2 = x^3 + 4(1+u)` + sign bit) or store 192 B uncompressed G2 keys.
    """
    if is_bls_g1_infinity(sig_g1) or is_bls_g2_infinity(pubkey_g2):
        return False
    h_g1 = bls_hash_to_g1(msg_digest)
    g1_points = sig_g1 + h_g1
    g2_points = Bytes(BLS12_381_NEG_G2_GENERATOR_UNCOMPRESSED) + pubkey_g2
    return op.EllipticCurve.pairing_check(op.EC.BLS12_381g1, g1_points, g2_points)


@subroutine
def verify_scheme_signature(
    scheme_id: UInt64,
    digest: Bytes,
    pubkey: Bytes,
    signature: Bytes,
) -> bool:
    """Verify a single-oracle signature over the 32-byte APC2_DIGEST according to scheme_id."""
    if scheme_id == UInt64(SCHEME_ED25519):
        if pubkey.length != UInt64(ED25519_PUBKEY_BYTES):
            return False
        if signature.length != UInt64(ED25519_SIG_BYTES):
            return False
        return op.ed25519verify_bare(digest, signature, pubkey)

    if scheme_id == UInt64(SCHEME_FALCON1024):
        if pubkey.length != UInt64(FALCON1024_PUBKEY_BYTES):
            return False
        if signature.length == UInt64(0) or signature.length > UInt64(FALCON1024_MAX_SIG_BYTES):
            return False
        return op.falcon_verify(digest, signature, pubkey)

    if scheme_id == UInt64(SCHEME_HYBRID):
        if pubkey.length != UInt64(HYBRID_PUBKEY_BYTES):
            return False
        if (
            signature.length <= UInt64(ED25519_SIG_BYTES)
            or signature.length > UInt64(HYBRID_MAX_SIG_BYTES)
        ):
            return False
        ed_pk = op.extract(pubkey, 0, ED25519_PUBKEY_BYTES)
        falcon_pk = op.extract(pubkey, ED25519_PUBKEY_BYTES, FALCON1024_PUBKEY_BYTES)
        ed_sig = op.extract(signature, 0, ED25519_SIG_BYTES)
        falcon_sig = op.extract(
            signature,
            UInt64(ED25519_SIG_BYTES),
            signature.length - UInt64(ED25519_SIG_BYTES),
        )
        return op.ed25519verify_bare(digest, ed_sig, ed_pk) and op.falcon_verify(
            digest, falcon_sig, falcon_pk
        )

    return False


@subroutine
def scheme_bit(scheme_id: UInt64) -> UInt64:
    """Return allowed_scheme_mask bit (1 << (scheme_id - 1))."""
    assert scheme_id >= UInt64(1) and scheme_id <= UInt64(64), "invalid scheme_id"
    return UInt64(1) << (scheme_id - UInt64(1))


@subroutine
def calc_oracle_mbr_bytes(pubkey_len: UInt64) -> UInt64:
    """Exact box MBR (µALGO) for `b"o:" + oracle_key_id[32]` storing OracleRecord."""
    return UInt64(BOX_BASE_MBR) + UInt64(BOX_BYTE_MBR) * (
        UInt64(ORACLE_KEY_LEN) + UInt64(ORACLE_RECORD_HEADER_BYTES) + pubkey_len
    )


@subroutine
def budget_for_scheme(scheme_id: UInt64) -> UInt64:
    """Target opcode budget passed to ensure_budget(fee_source=OpUpFeeSource.GroupCredit)."""
    if scheme_id == UInt64(SCHEME_ED25519):
        return UInt64(BUDGET_ED25519)
    if scheme_id == UInt64(SCHEME_FALCON1024):
        return UInt64(BUDGET_FALCON1024)
    if scheme_id == UInt64(SCHEME_HYBRID):
        return UInt64(BUDGET_HYBRID)
    if scheme_id == UInt64(SCHEME_BLS_QUORUM):
        return UInt64(BUDGET_BLS_QUORUM)
    assert False, "unsupported scheme"

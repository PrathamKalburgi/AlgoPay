"""APC-2 cryptographic helpers, key-ID derivation, scheme verification, and MBR/budget math."""

from algopy import Bytes, UInt64, op, subroutine

from .constants import (
    APC2_DOMAIN,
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
def verify_scheme_signature(
    scheme_id: UInt64,
    digest: Bytes,
    pubkey: Bytes,
    signature: Bytes,
) -> bool:
    """Verify a signature over the 32-byte APC2_DIGEST according to scheme_id."""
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

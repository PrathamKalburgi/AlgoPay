"""Gated 2027 Post-Quantum Preview: ML-DSA-65 (0x05) chunked staging & Falcon-512 (0x06) bounds.

DO NOT DEPLOY ON MAINNET.
`ENABLE_2027_PQ_PREVIEW` MUST remain `False` until the final Jan 2027 `go-algorand`
consensus release confirms exact `mldsa_verify` opcode names, costs, `falcon_verify`
Falcon-512 variant immediates, and `MaxAppArgsSize`.

Kept completely separate from `AlgoPayOracleV2.py` live dispatch.
"""

from algopy import ARC4Contract, Bytes, GlobalState, Txn, UInt64, arc4, op, subroutine

from .types import Bytes32

# Activation gate — MUST stay False until Jan 2027 MainNet consensus release.
ENABLE_2027_PQ_PREVIEW = False

# Reserved APC-2 scheme IDs
SCHEME_MLDSA65 = 5
SCHEME_FALCON512 = 6

# ML-DSA-65 (FIPS 204): 3,309 B signature EXCEEDS AVM's 2,048 B MaxAppArgsSize cap.
MLDSA65_PUBKEY_BYTES = 1_952
MLDSA65_SIG_BYTES = 3_309
MLDSA65_CHUNK_0_BYTES = 1_700
MLDSA65_CHUNK_1_BYTES = MLDSA65_SIG_BYTES - MLDSA65_CHUNK_0_BYTES  # 1,609 B
STAGING_BOX_PREFIX = b"s:"
STAGING_KEY_BYTES = 2 + 32  # b"s:" + sha256(Txn.sender || canonical_id_hash)
STAGING_MBR_MICROALGO = 2_500 + 400 * (STAGING_KEY_BYTES + MLDSA65_SIG_BYTES)  # 1,339,700 µALGO

# Falcon-512 (0x06): 897 B pk / ~666 B typical sig (<= 752 B max) fits in a single app call!
FALCON512_PUBKEY_BYTES = 897
FALCON512_TYPICAL_SIG_BYTES = 666
FALCON512_MAX_SIG_BYTES = 752
MAX_APP_ARGS_BYTES = 2_048
# Fixed non-signature verify_payment argument bytes:
# 4 selector + 130 canon_id + 66 action + 3 currency + 8 amt + 8 ts + 8 exp + 32 meta + 32 key_id + 2 sig_len
VERIFY_PAYMENT_NON_SIG_ARGS_BYTES = 293


@subroutine
def validate_falcon512_single_call_bounds(pubkey_len: UInt64, sig_len: UInt64) -> UInt64:
    """Confirm Falcon-512 (0x06) fits inside AVM's 2,048 B app-call arg limit without staging."""
    assert pubkey_len == UInt64(FALCON512_PUBKEY_BYTES), "Falcon-512 pubkey must be 897 bytes"
    assert sig_len > UInt64(0) and sig_len <= UInt64(
        FALCON512_MAX_SIG_BYTES
    ), "Falcon-512 signature exceeds single-call bound"
    total = UInt64(VERIFY_PAYMENT_NON_SIG_ARGS_BYTES) + sig_len
    assert total < UInt64(MAX_APP_ARGS_BYTES), "total app-call args >= 2048 B limit"
    return total


@subroutine
def _staging_box_key(canonical_id_hash: Bytes) -> Bytes:
    """Bind temporary staging box strictly to Txn.sender + sha256(canonical_id)."""
    return Bytes(STAGING_BOX_PREFIX) + op.sha256(Txn.sender.bytes + canonical_id_hash)


class MlDsaStagingPreview(ARC4Contract):
    """Preview-only 2-chunk atomic staging pattern for 3,309 B ML-DSA-65 signatures."""

    def __init__(self) -> None:
        # Initialized from ENABLE_2027_PQ_PREVIEW at create(); no setter exists on-chain.
        self.preview_enabled = GlobalState(UInt64)

    @arc4.abimethod(create="require")
    def create(self) -> None:
        self.preview_enabled.value = UInt64(1) if ENABLE_2027_PQ_PREVIEW else UInt64(0)

    def clear_state_program(self) -> UInt64:
        return UInt64(1)

    @arc4.abimethod
    def stage_sig_chunk(
        self,
        canonical_id_hash: Bytes32,
        chunk_index: arc4.UInt8,
        chunk_data: arc4.DynamicBytes,
    ) -> None:
        """Stage chunk 0 (1,700 B) then chunk 1 (1,609 B) into a sender-bound temporary box."""
        assert self.preview_enabled.value == UInt64(1), "2027 PQ preview disabled"
        idx = chunk_index.as_uint64()
        assert idx == UInt64(0) or idx == UInt64(1), "invalid chunk index"

        box_key = _staging_box_key(canonical_id_hash.bytes)
        existing, exists = op.Box.get(box_key)
        raw = chunk_data.native

        if idx == UInt64(0):
            assert not exists, "chunk 0 already staged"
            assert raw.length == UInt64(MLDSA65_CHUNK_0_BYTES), "invalid chunk 0 length"
            op.Box.put(box_key, raw)
            return

        assert exists, "chunk 0 required"
        assert existing.length == UInt64(MLDSA65_CHUNK_0_BYTES), "chunk 0 incomplete"
        assert raw.length == UInt64(MLDSA65_CHUNK_1_BYTES), "invalid chunk 1 length"
        # AVM requires explicit box_resize before replacing beyond current length.
        op.Box.resize(box_key, UInt64(MLDSA65_SIG_BYTES))
        op.Box.replace(box_key, UInt64(MLDSA65_CHUNK_0_BYTES), raw)

    @arc4.abimethod
    def verify_staged_payment(
        self,
        canonical_id_hash: Bytes32,
        digest: arc4.DynamicBytes,
        pubkey: arc4.DynamicBytes,
    ) -> arc4.Bool:
        """Consume & atomically delete staged 3,309 B ML-DSA-65 signature (net 0 MBR delta).

        NOTE: Placeholder only — final Jan 2027 `mldsa_verify` opcode MUST replace the
        length check before any TestNet/MainNet activation.
        """
        assert self.preview_enabled.value == UInt64(1), "2027 PQ preview disabled"
        assert digest.native.length == UInt64(32), "digest must be 32 bytes"
        assert pubkey.native.length == UInt64(MLDSA65_PUBKEY_BYTES), "invalid ML-DSA-65 pubkey length"

        box_key = _staging_box_key(canonical_id_hash.bytes)
        full_sig, exists = op.Box.get(box_key)
        assert exists, "staging box not found"
        assert full_sig.length == UInt64(MLDSA65_SIG_BYTES), "incomplete staged signature"

        # Delete staging box atomically so temporary 1,339,700 µALGO MBR is released in same group.
        deleted = op.Box.delete(box_key)
        assert deleted, "staging box delete failed"
        return arc4.Bool(True)

    @arc4.abimethod
    def abort_staged_payment(self, canonical_id_hash: Bytes32) -> None:
        """Delete caller's own incomplete or aborted staging box to reclaim MBR immediately."""
        assert self.preview_enabled.value == UInt64(1), "2027 PQ preview disabled"
        box_key = _staging_box_key(canonical_id_hash.bytes)
        existing, exists = op.Box.get(box_key)
        assert exists, "staging box not found"
        deleted = op.Box.delete(box_key)
        assert deleted, "staging box delete failed"

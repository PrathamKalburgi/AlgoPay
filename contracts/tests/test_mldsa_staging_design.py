"""TDD tests for gated 2027 Falcon-512 (0x06) and chunked ML-DSA-65 (0x05) staging."""

from __future__ import annotations

import hashlib
import subprocess
import sys
from pathlib import Path

import pytest
from algopy import Bytes, UInt64, arc4
from algopy_testing import algopy_testing_context

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = CONTRACTS_ROOT.parent
PUYAPY = CONTRACTS_ROOT / ".venv" / "Scripts" / "puyapy.exe"
ADR_PATH = REPO_ROOT / "docs" / "adr" / "001-2027-mldsa-chunked-staging.md"


def _staging_key(sender_bytes: bytes, canonical_id: bytes) -> bytes:
    canon_hash = hashlib.sha256(canonical_id).digest()
    return b"s:" + hashlib.sha256(sender_bytes + canon_hash).digest()


def test_preview_gate_closed_by_default() -> None:
    from v2 import staging_mldsa
    from v2.types import Bytes32

    assert staging_mldsa.ENABLE_2027_PQ_PREVIEW is False

    with algopy_testing_context():
        contract = staging_mldsa.MlDsaStagingPreview()
        contract.create()
        canon_hash = Bytes32.from_bytes(
            hashlib.sha256(b"razorpay:mldsa_1").digest()
        )
        with pytest.raises(AssertionError, match="2027 PQ preview disabled"):
            contract.stage_sig_chunk(
                canon_hash,
                arc4.UInt8(0),
                arc4.DynamicBytes(b"\x01" * staging_mldsa.MLDSA65_CHUNK_0_BYTES),
            )
        with pytest.raises(AssertionError, match="2027 PQ preview disabled"):
            contract.verify_staged_payment(
                canon_hash,
                arc4.DynamicBytes(b"\x02" * 32),
                arc4.DynamicBytes(b"\x03" * staging_mldsa.MLDSA65_PUBKEY_BYTES),
            )
        with pytest.raises(AssertionError, match="2027 PQ preview disabled"):
            contract.abort_staged_payment(canon_hash)


def test_chunked_staging_atomic_delete_and_sender_binding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from v2 import staging_mldsa
    from v2.types import Bytes32

    monkeypatch.setattr(staging_mldsa, "ENABLE_2027_PQ_PREVIEW", True)

    with algopy_testing_context() as ctx:
        alice = ctx.default_sender
        mallory = ctx.any.account()
        contract = staging_mldsa.MlDsaStagingPreview()
        contract.create()
        app = ctx.ledger.get_app(contract)

        cid = b"razorpay:pay_mldsa_001"
        canon_hash_raw = hashlib.sha256(cid).digest()
        canon_hash = Bytes32.from_bytes(canon_hash_raw)
        chunk0 = b"\xaa" * staging_mldsa.MLDSA65_CHUNK_0_BYTES
        chunk1 = b"\xbb" * staging_mldsa.MLDSA65_CHUNK_1_BYTES
        assert len(chunk0) + len(chunk1) == staging_mldsa.MLDSA65_SIG_BYTES == 3_309

        # Chunk 1 before Chunk 0 rejected
        with pytest.raises(AssertionError, match="chunk 0 required"):
            contract.stage_sig_chunk(canon_hash, arc4.UInt8(1), arc4.DynamicBytes(chunk1))

        # Invalid chunk index rejected
        with pytest.raises(AssertionError, match="invalid chunk index"):
            contract.stage_sig_chunk(canon_hash, arc4.UInt8(2), arc4.DynamicBytes(b"\x01"))

        # Alice stages chunk 0 and chunk 1
        contract.stage_sig_chunk(canon_hash, arc4.UInt8(0), arc4.DynamicBytes(chunk0))
        alice_key = Bytes(_staging_key(alice.bytes.value, cid))
        assert len(_as_bytes(ctx.ledger.get_box(contract, alice_key))) == len(chunk0)

        # Duplicate chunk 0 rejected
        with pytest.raises(AssertionError, match="chunk 0 already staged"):
            contract.stage_sig_chunk(canon_hash, arc4.UInt8(0), arc4.DynamicBytes(chunk0))

        # Cross-sender hijack: Mallory cannot append chunk 1, verify, or abort Alice's box
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=mallory)]):
            with pytest.raises(AssertionError, match="chunk 0 required"):
                contract.stage_sig_chunk(canon_hash, arc4.UInt8(1), arc4.DynamicBytes(chunk1))
            with pytest.raises(AssertionError, match="staging box not found"):
                contract.verify_staged_payment(
                    canon_hash,
                    arc4.DynamicBytes(b"\x01" * 32),
                    arc4.DynamicBytes(b"\x02" * staging_mldsa.MLDSA65_PUBKEY_BYTES),
                )
            with pytest.raises(AssertionError, match="staging box not found"):
                contract.abort_staged_payment(canon_hash)

        # Wrong chunk 1 size rejected
        with pytest.raises(AssertionError, match="invalid chunk 1 length"):
            contract.stage_sig_chunk(canon_hash, arc4.UInt8(1), arc4.DynamicBytes(b"\xbb" * 100))

        # Alice stages chunk 1 -> box contains full 3,309 B signature
        contract.stage_sig_chunk(canon_hash, arc4.UInt8(1), arc4.DynamicBytes(chunk1))
        assert _as_bytes(ctx.ledger.get_box(contract, alice_key)) == chunk0 + chunk1

        # Verify deletes staging box atomically (0 residual staging boxes!)
        ok = contract.verify_staged_payment(
            canon_hash,
            arc4.DynamicBytes(b"\x01" * 32),
            arc4.DynamicBytes(b"\x02" * staging_mldsa.MLDSA65_PUBKEY_BYTES),
        )
        assert ok == arc4.Bool(True)
        assert not _as_bytes(ctx.ledger.get_box(contract, alice_key))

        # Abort path also deletes staging box cleanly
        cid2 = b"razorpay:pay_mldsa_abort"
        ch2 = Bytes32.from_bytes(hashlib.sha256(cid2).digest())
        contract.stage_sig_chunk(ch2, arc4.UInt8(0), arc4.DynamicBytes(chunk0))
        abort_key = Bytes(_staging_key(alice.bytes.value, cid2))
        assert len(_as_bytes(ctx.ledger.get_box(contract, abort_key))) == len(chunk0)
        contract.abort_staged_payment(ch2)
        assert not _as_bytes(ctx.ledger.get_box(contract, abort_key))


def _as_bytes(val: Bytes | bytes) -> bytes:
    return val.value if isinstance(val, Bytes) else bytes(val)


def test_falcon512_single_call_bounds_without_staging() -> None:
    from v2.staging_mldsa import (
        FALCON512_MAX_SIG_BYTES,
        FALCON512_PUBKEY_BYTES,
        FALCON512_TYPICAL_SIG_BYTES,
        MAX_APP_ARGS_BYTES,
        validate_falcon512_single_call_bounds,
    )

    with algopy_testing_context():
        assert FALCON512_PUBKEY_BYTES == 897
        assert FALCON512_TYPICAL_SIG_BYTES == 666
        # Worst-case verify_payment arg sum with Falcon-512 stays far below 2,048 B (no staging!)
        total = validate_falcon512_single_call_bounds(
            UInt64(FALCON512_PUBKEY_BYTES), UInt64(FALCON512_MAX_SIG_BYTES)
        )
        assert total < UInt64(MAX_APP_ARGS_BYTES)

        with pytest.raises(AssertionError, match="897"):
            validate_falcon512_single_call_bounds(UInt64(896), UInt64(FALCON512_TYPICAL_SIG_BYTES))
        with pytest.raises(AssertionError, match="exceeds"):
            validate_falcon512_single_call_bounds(
                UInt64(FALCON512_PUBKEY_BYTES), UInt64(FALCON512_MAX_SIG_BYTES + 1)
            )


def test_compile_staging_mldsa_avm12_and_adr_present(tmp_path: Path) -> None:
    assert ADR_PATH.exists(), f"missing ADR: {ADR_PATH}"
    adr = ADR_PATH.read_text(encoding="utf-8")
    for required in ("Jan 2027", "do NOT deploy", "3,309", "2,048", "897", "666", "ENABLE_2027_PQ_PREVIEW"):
        assert required in adr, f"ADR missing required text: {required}"

    out = tmp_path / "out"
    puyapy_bin = PUYAPY if PUYAPY.exists() else Path(sys.executable).parent / "puyapy"
    res = subprocess.run(
        [
            str(puyapy_bin),
            str(CONTRACTS_ROOT / "v2" / "staging_mldsa.py"),
            "--target-avm-version",
            "12",
            "--output-bytecode",
            "--out-dir",
            str(out),
        ],
        capture_output=True,
        text=True,
        cwd=CONTRACTS_ROOT,
        check=False,
    )
    assert res.returncode == 0, f"puyapy failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    artifact_dir = out / "contracts" / "v2"
    if not artifact_dir.exists():
        artifact_dir = out
    teal = (artifact_dir / "MlDsaStagingPreview.approval.teal").read_text(encoding="utf-8")
    assert teal.startswith("#pragma version 12")

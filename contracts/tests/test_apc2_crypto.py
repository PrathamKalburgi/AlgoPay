"""Unit tests for APC-2 constants, ARC-4 structs, digest framing, key IDs, MBR math, and scheme verifiers."""

from __future__ import annotations

import hashlib
import struct
import subprocess
import sys
from pathlib import Path

import nacl.signing
import pytest
from algopy import Bytes, UInt64, arc4, op
from algopy_testing import algopy_testing_context

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
PUYAPY = CONTRACTS_ROOT / ".venv" / "Scripts" / "puyapy.exe"


def _ref_key_id(scheme_id: int, pubkey: bytes) -> bytes:
    return hashlib.new("sha512_256", b"AlgoPay:Key:" + bytes([scheme_id]) + pubkey).digest()


def _ref_apc2_digest(
    genesis_hash: bytes,
    app_id: int,
    scheme_id: int,
    canonical_id: bytes,
    action: bytes,
    currency: bytes,
    amount_minor: int,
    timestamp: int,
    expires_at: int,
    metadata_hash: bytes,
) -> bytes:
    frame = (
        b"AlgoPay:APC2:"
        + genesis_hash
        + struct.pack(">Q", app_id)
        + bytes([scheme_id])
        + struct.pack(">H", len(canonical_id))
        + canonical_id
        + struct.pack(">H", len(action))
        + action
        + currency
        + struct.pack(">Q", amount_minor)
        + struct.pack(">Q", timestamp)
        + struct.pack(">Q", expires_at)
        + metadata_hash
    )
    return hashlib.sha256(frame).digest()


def _mock_falcon_sig(digest: bytes, pubkey: bytes) -> bytes:
    """Deterministic test double for AVM falcon_verify (compressed sig <= 1423 B)."""
    tag = hashlib.sha256(b"MOCK-FALCON1024:" + pubkey + digest).digest()
    return tag + b"\x5a" * 1248  # 1,280 bytes total (<= 1,423 B max)


def _as_raw(val: Bytes | bytes) -> bytes:
    return val.value if isinstance(val, Bytes) else bytes(val)


def _install_mock_falcon(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake_falcon_verify(data: Bytes | bytes, sig: Bytes | bytes, pk: Bytes | bytes, /) -> bool:
        d = _as_raw(data)
        s = _as_raw(sig)
        p = _as_raw(pk)
        if len(p) != 1793 or not (1 <= len(s) <= 1423):
            return False
        return s == _mock_falcon_sig(d, p)

    monkeypatch.setattr(op, "falcon_verify", fake_falcon_verify)


def test_key_id_matches_reference_sha512_256() -> None:
    from v2.constants import SCHEME_ED25519, SCHEME_FALCON1024, SCHEME_HYBRID
    from v2.crypto import compute_key_id

    ed_pk = b"\x01" * 32
    falcon_pk = b"\x02" * 1793
    hybrid_pk = ed_pk + falcon_pk

    with algopy_testing_context():
        assert compute_key_id(UInt64(SCHEME_ED25519), Bytes(ed_pk)).value == _ref_key_id(
            SCHEME_ED25519, ed_pk
        )
        assert compute_key_id(UInt64(SCHEME_FALCON1024), Bytes(falcon_pk)).value == _ref_key_id(
            SCHEME_FALCON1024, falcon_pk
        )
        assert compute_key_id(UInt64(SCHEME_HYBRID), Bytes(hybrid_pk)).value == _ref_key_id(
            SCHEME_HYBRID, hybrid_pk
        )
        # Same pubkey bytes under different scheme_id must produce distinct key IDs
        assert compute_key_id(UInt64(SCHEME_ED25519), Bytes(ed_pk)) != compute_key_id(
            UInt64(SCHEME_FALCON1024), Bytes(ed_pk)
        )


def test_apc2_digest_matches_reference_and_prevents_boundary_collision() -> None:
    from v2.constants import SCHEME_FALCON1024, SCHEME_HYBRID
    from v2.crypto import build_apc2_digest

    gh = b"\xaa" * 32
    meta = b"\xbb" * 32
    with algopy_testing_context():
        d1 = build_apc2_digest(
            Bytes(gh),
            UInt64(482910482),
            UInt64(SCHEME_FALCON1024),
            Bytes(b"razorpay:pay_1"),
            Bytes(b"mint"),
            Bytes(b"INR"),
            UInt64(10050),
            UInt64(1766758000),
            UInt64(1766758300),
            Bytes(meta),
        )
        expected = _ref_apc2_digest(
            gh,
            482910482,
            SCHEME_FALCON1024,
            b"razorpay:pay_1",
            b"mint",
            b"INR",
            10050,
            1766758000,
            1766758300,
            meta,
        )
        assert d1.value == expected

        # Boundary collision pair: ("razorpay:pay_1", "mint") vs ("razorpay:pay_1m", "int")
        d_collided = build_apc2_digest(
            Bytes(gh),
            UInt64(482910482),
            UInt64(SCHEME_FALCON1024),
            Bytes(b"razorpay:pay_1m"),
            Bytes(b"int"),
            Bytes(b"INR"),
            UInt64(10050),
            UInt64(1766758000),
            UInt64(1766758300),
            Bytes(meta),
        )
        assert d1 != d_collided

        # Changing genesis_hash, app_id, scheme_id, or metadata_hash changes digest
        assert d1 != build_apc2_digest(
            Bytes(b"\xcc" * 32),
            UInt64(482910482),
            UInt64(SCHEME_FALCON1024),
            Bytes(b"razorpay:pay_1"),
            Bytes(b"mint"),
            Bytes(b"INR"),
            UInt64(10050),
            UInt64(1766758000),
            UInt64(1766758300),
            Bytes(meta),
        )
        assert d1 != build_apc2_digest(
            Bytes(gh),
            UInt64(999),
            UInt64(SCHEME_FALCON1024),
            Bytes(b"razorpay:pay_1"),
            Bytes(b"mint"),
            Bytes(b"INR"),
            UInt64(10050),
            UInt64(1766758000),
            UInt64(1766758300),
            Bytes(meta),
        )
        assert d1 != build_apc2_digest(
            Bytes(gh),
            UInt64(482910482),
            UInt64(SCHEME_HYBRID),
            Bytes(b"razorpay:pay_1"),
            Bytes(b"mint"),
            Bytes(b"INR"),
            UInt64(10050),
            UInt64(1766758000),
            UInt64(1766758300),
            Bytes(meta),
        )
        assert d1 != build_apc2_digest(
            Bytes(gh),
            UInt64(482910482),
            UInt64(SCHEME_FALCON1024),
            Bytes(b"razorpay:pay_1"),
            Bytes(b"mint"),
            Bytes(b"INR"),
            UInt64(10050),
            UInt64(1766758000),
            UInt64(1766758300),
            Bytes(b"\x00" * 32),
        )


def test_mbr_math_and_exact_arc4_struct_sizes() -> None:
    from v2.constants import (
        BLS_G2_PUBKEY_BYTES,
        BOX_BASE_MBR,
        BOX_BYTE_MBR,
        ED25519_PUBKEY_BYTES,
        FALCON1024_PUBKEY_BYTES,
        HYBRID_PUBKEY_BYTES,
        LOCK_KEY_LEN,
        LOCK_MBR_MICROALGO,
        ORACLE_ACTIVE,
        POLICY_KEY_LEN,
        POLICY_MBR_MICROALGO,
        SCHEME_ED25519,
        SCHEME_FALCON1024,
        SCHEME_HYBRID,
    )
    from v2.crypto import calc_oracle_mbr_bytes
    from v2.types import Bytes3, Bytes32, OracleRecord, PaymentPolicy, PaymentVerifiedV2

    with algopy_testing_context():
        assert calc_oracle_mbr_bytes(UInt64(ED25519_PUBKEY_BYTES)) == UInt64(38_500)
        assert calc_oracle_mbr_bytes(UInt64(FALCON1024_PUBKEY_BYTES)) == UInt64(742_900)
        assert calc_oracle_mbr_bytes(UInt64(BLS_G2_PUBKEY_BYTES)) == UInt64(64_100)
        assert calc_oracle_mbr_bytes(UInt64(HYBRID_PUBKEY_BYTES)) == UInt64(755_700)

        for scheme, pk_len, expected_mbr in [
            (SCHEME_ED25519, 32, 38_500),
            (SCHEME_FALCON1024, 1793, 742_900),
            (3, 96, 64_100),
            (SCHEME_HYBRID, 1825, 755_700),
        ]:
            rec = OracleRecord(
                scheme_id=arc4.UInt8(scheme),
                status=arc4.UInt8(ORACLE_ACTIVE),
                bls_index=arc4.UInt16(0),
                added_at=arc4.UInt64(100),
                revoked_at=arc4.UInt64(0),
                pubkey=arc4.DynamicBytes(b"\x11" * pk_len),
            )
            assert len(rec.bytes) == 24 + pk_len
            assert BOX_BASE_MBR + BOX_BYTE_MBR * (34 + len(rec.bytes)) == expected_mbr

        policy = PaymentPolicy(
            min_amount_minor=arc4.UInt64(100),
            max_amount_minor=arc4.UInt64(0),
            max_ttl_secs=arc4.UInt64(300),
            min_lock_retention_secs=arc4.UInt64(60),
            allowed_scheme_mask=arc4.UInt8(0x0F),
            hybrid_threshold_minor=arc4.UInt64(10_000_000),
            enabled=arc4.Bool(True),
        )
        assert len(policy.bytes) == 42
        assert BOX_BASE_MBR + BOX_BYTE_MBR * (POLICY_KEY_LEN + len(policy.bytes)) == 34_100
        assert POLICY_MBR_MICROALGO == 34_100
        assert BOX_BASE_MBR + BOX_BYTE_MBR * (LOCK_KEY_LEN + 8) == 19_300
        assert LOCK_MBR_MICROALGO == 19_300

        evt = PaymentVerifiedV2(
            canonical_id=arc4.String("a" * 128),
            action=arc4.String("b" * 64),
            currency=Bytes3.from_bytes(b"INR"),
            amount_minor=arc4.UInt64(10050),
            timestamp=arc4.UInt64(1766758000),
            expires_at=arc4.UInt64(1766758300),
            scheme_id=arc4.UInt8(SCHEME_HYBRID),
            oracle_key_id=Bytes32.from_bytes(b"\x01" * 32),
            metadata_hash=Bytes32.from_bytes(b"\x02" * 32),
            signer_bitmask=arc4.UInt64(0),
        )
        # 4 B ARC-28 selector + 300 B struct encoding = 304 B (+ 5 B ABI return = 309 B <= 1,024 B)
        assert len(evt.bytes) == 300
        assert 4 + len(evt.bytes) == 304


def test_scheme_bit_and_budgets() -> None:
    from v2.constants import (
        BUDGET_BLS_QUORUM,
        BUDGET_ED25519,
        BUDGET_FALCON1024,
        BUDGET_HYBRID,
        SCHEME_BLS_QUORUM,
        SCHEME_ED25519,
        SCHEME_FALCON1024,
        SCHEME_HYBRID,
    )
    from v2.crypto import budget_for_scheme, scheme_bit

    with algopy_testing_context():
        assert scheme_bit(UInt64(SCHEME_ED25519)) == UInt64(0x01)
        assert scheme_bit(UInt64(SCHEME_FALCON1024)) == UInt64(0x02)
        assert scheme_bit(UInt64(SCHEME_BLS_QUORUM)) == UInt64(0x04)
        assert scheme_bit(UInt64(SCHEME_HYBRID)) == UInt64(0x08)

        assert budget_for_scheme(UInt64(SCHEME_ED25519)) == UInt64(BUDGET_ED25519)
        assert budget_for_scheme(UInt64(SCHEME_FALCON1024)) == UInt64(BUDGET_FALCON1024)
        assert budget_for_scheme(UInt64(SCHEME_HYBRID)) == UInt64(BUDGET_HYBRID)
        assert budget_for_scheme(UInt64(SCHEME_BLS_QUORUM)) == UInt64(BUDGET_BLS_QUORUM)

        with pytest.raises(AssertionError, match="unsupported scheme"):
            budget_for_scheme(UInt64(5))


def test_verify_scheme_signature_ed25519_falcon_and_hybrid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from v2.constants import SCHEME_ED25519, SCHEME_FALCON1024, SCHEME_HYBRID
    from v2.crypto import verify_scheme_signature

    _install_mock_falcon(monkeypatch)

    sk = nacl.signing.SigningKey(b"\x42" * 32)
    ed_pk = bytes(sk.verify_key)
    digest = hashlib.sha256(b"test-apc2-digest").digest()
    ed_sig = sk.sign(digest).signature

    falcon_pk = b"\x07" * 1793
    falcon_sig = _mock_falcon_sig(digest, falcon_pk)

    hybrid_pk = ed_pk + falcon_pk
    hybrid_sig = ed_sig + falcon_sig

    with algopy_testing_context():
        # Ed25519 valid & corrupted
        assert verify_scheme_signature(
            UInt64(SCHEME_ED25519), Bytes(digest), Bytes(ed_pk), Bytes(ed_sig)
        )
        bad_ed_sig = bytearray(ed_sig)
        bad_ed_sig[0] ^= 0xFF
        assert not verify_scheme_signature(
            UInt64(SCHEME_ED25519), Bytes(digest), Bytes(ed_pk), Bytes(bytes(bad_ed_sig))
        )
        assert not verify_scheme_signature(
            UInt64(SCHEME_ED25519), Bytes(digest), Bytes(ed_pk), Bytes(ed_sig[:63])
        )

        # Falcon-1024 valid, corrupted, and oversized (>1423 B)
        assert verify_scheme_signature(
            UInt64(SCHEME_FALCON1024), Bytes(digest), Bytes(falcon_pk), Bytes(falcon_sig)
        )
        bad_falcon_sig = bytearray(falcon_sig)
        bad_falcon_sig[0] ^= 0xFF
        assert not verify_scheme_signature(
            UInt64(SCHEME_FALCON1024), Bytes(digest), Bytes(falcon_pk), Bytes(bytes(bad_falcon_sig))
        )
        assert not verify_scheme_signature(
            UInt64(SCHEME_FALCON1024), Bytes(digest), Bytes(falcon_pk), Bytes(b"\x00" * 1424)
        )

        # Hybrid valid & single-leg corruption
        assert verify_scheme_signature(
            UInt64(SCHEME_HYBRID), Bytes(digest), Bytes(hybrid_pk), Bytes(hybrid_sig)
        )
        assert not verify_scheme_signature(
            UInt64(SCHEME_HYBRID),
            Bytes(digest),
            Bytes(hybrid_pk),
            Bytes(bytes(bad_ed_sig) + falcon_sig),
        )
        assert not verify_scheme_signature(
            UInt64(SCHEME_HYBRID),
            Bytes(digest),
            Bytes(hybrid_pk),
            Bytes(ed_sig + bytes(bad_falcon_sig)),
        )
        assert not verify_scheme_signature(
            UInt64(SCHEME_HYBRID),
            Bytes(digest),
            Bytes(hybrid_pk),
            Bytes(ed_sig + b"\x00" * 1424),
        )

        # Reserved schemes rejected
        assert not verify_scheme_signature(
            UInt64(5), Bytes(digest), Bytes(ed_pk), Bytes(ed_sig)
        )
        assert not verify_scheme_signature(
            UInt64(6), Bytes(digest), Bytes(ed_pk), Bytes(ed_sig)
        )


def test_puyapy_compiles_v2_crypto_module(tmp_path: Path) -> None:
    import os

    harness = tmp_path / "crypto_harness.py"
    harness.write_text(
        """
from algopy import ARC4Contract, Bytes, Global, UInt64, arc4
from v2.crypto import build_apc2_digest, calc_oracle_mbr_bytes, compute_key_id, scheme_bit, verify_scheme_signature
from v2.types import Bytes3, Bytes32, OracleRecord, PaymentPolicy, PaymentVerifiedV2

class CryptoHarness(ARC4Contract):
    @arc4.abimethod
    def check(
        self,
        scheme_id: arc4.UInt8,
        pk: arc4.DynamicBytes,
        sig: arc4.DynamicBytes,
        canonical_id: arc4.String,
        action: arc4.String,
        currency: Bytes3,
        amount_minor: arc4.UInt64,
        timestamp: arc4.UInt64,
        expires_at: arc4.UInt64,
        metadata_hash: Bytes32,
    ) -> arc4.Bool:
        key_id = compute_key_id(scheme_id.native, pk.native)
        digest = build_apc2_digest(
            Global.genesis_hash,
            Global.current_application_id.id,
            scheme_id.native,
            canonical_id.native.bytes,
            action.native.bytes,
            currency.bytes,
            amount_minor.native,
            timestamp.native,
            expires_at.native,
            metadata_hash.bytes,
        )
        mbr = calc_oracle_mbr_bytes(pk.native.length)
        bit = scheme_bit(scheme_id.native)
        assert mbr > UInt64(0) and bit > UInt64(0)
        ok = verify_scheme_signature(scheme_id.native, digest, pk.native, sig.native)
        arc4.emit(
            PaymentVerifiedV2(
                canonical_id=canonical_id,
                action=action,
                currency=currency,
                amount_minor=amount_minor,
                timestamp=timestamp,
                expires_at=expires_at,
                scheme_id=scheme_id,
                oracle_key_id=Bytes32.from_bytes(key_id),
                metadata_hash=metadata_hash,
                signer_bitmask=arc4.UInt64(0),
            )
        )
        return arc4.Bool(ok)
""",
        encoding="utf-8",
    )
    out = tmp_path / "out"
    puyapy_bin = PUYAPY if PUYAPY.exists() else Path(sys.executable).parent / "puyapy"
    env = {**os.environ, "PYTHONPATH": str(CONTRACTS_ROOT)}
    res = subprocess.run(
        [
            str(puyapy_bin),
            str(harness),
            "--target-avm-version",
            "12",
            "--out-dir",
            str(out),
        ],
        capture_output=True,
        text=True,
        env=env,
        cwd=CONTRACTS_ROOT,
        check=False,
    )
    assert res.returncode == 0, f"puyapy failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    teal = (out / "CryptoHarness.approval.teal").read_text(encoding="utf-8")
    assert teal.startswith("#pragma version 12")
    assert "falcon_verify" in teal
    assert "ed25519verify_bare" in teal
    assert "global GenesisHash" in teal

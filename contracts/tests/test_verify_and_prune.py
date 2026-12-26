"""Unit tests for AlgoPayOracleV2 verify_payment, prune_expired_locks, read-only helpers, and cross-lang vectors."""

from __future__ import annotations

import hashlib
import json
import struct
import subprocess
import sys
from pathlib import Path

import nacl.signing
import pytest
from algopy import Bytes, UInt64, arc4, op
from algopy_testing import algopy_testing_context

from v2.constants import (
    CLOCK_SKEW_SECS,
    ED25519_PUBKEY_BYTES,
    FALCON1024_PUBKEY_BYTES,
    GRACE_BUFFER_SECS,
    LOCK_BOX_PREFIX,
    MAX_CANONICAL_ID_BYTES,
    SCHEME_ED25519,
    SCHEME_FALCON1024,
    SCHEME_HYBRID,
)
from v2.types import Bytes3, Bytes32, PaymentPolicy, PaymentVerifiedV2

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
PUYAPY = CONTRACTS_ROOT / ".venv" / "Scripts" / "puyapy.exe"
VECTORS_PATH = Path(__file__).resolve().parent / "apc2_vectors.json"


def _mock_falcon_sig(digest: bytes, pubkey: bytes, *, length: int = 1280) -> bytes:
    tag = hashlib.sha256(b"MOCK-FALCON1024:" + pubkey + digest).digest()
    assert 32 <= length <= 1423
    return tag + b"\x5a" * (length - 32)


def _as_raw(val: Bytes | bytes) -> bytes:
    return val.value if isinstance(val, Bytes) else bytes(val)


def _install_mock_falcon(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake_falcon_verify(data: Bytes | bytes, sig: Bytes | bytes, pk: Bytes | bytes, /) -> bool:
        d = _as_raw(data)
        s = _as_raw(sig)
        p = _as_raw(pk)
        if len(p) != FALCON1024_PUBKEY_BYTES or not (32 <= len(s) <= 1423):
            return False
        return s == _mock_falcon_sig(d, p, length=len(s))

    monkeypatch.setattr(op, "falcon_verify", fake_falcon_verify)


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


def _make_policy(
    *,
    min_amount_minor: int = 100,
    max_amount_minor: int = 0,
    max_ttl_secs: int = 300,
    min_lock_retention_secs: int = 60,
    allowed_scheme_mask: int = 0x0F,
    hybrid_threshold_minor: int = 10_000_000,
    enabled: bool = True,
) -> PaymentPolicy:
    return PaymentPolicy(
        min_amount_minor=arc4.UInt64(min_amount_minor),
        max_amount_minor=arc4.UInt64(max_amount_minor),
        max_ttl_secs=arc4.UInt64(max_ttl_secs),
        min_lock_retention_secs=arc4.UInt64(min_lock_retention_secs),
        allowed_scheme_mask=arc4.UInt8(allowed_scheme_mask),
        hybrid_threshold_minor=arc4.UInt64(hybrid_threshold_minor),
        enabled=arc4.Bool(enabled),
    )


def _sign_ed(sk: nacl.signing.SigningKey, digest: bytes) -> bytes:
    return sk.sign(digest).signature


def _setup_contract_and_oracles(ctx):
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    genesis_hash = b"\xde" * 32
    ctx.ledger.patch_global_fields(latest_timestamp=1_000, genesis_hash=Bytes(genesis_hash))
    contract = AlgoPayOracleV2()
    contract.create()
    app = ctx.ledger.get_app(contract)

    sk = nacl.signing.SigningKey(b"\x42" * 32)
    ed_pk = bytes(sk.verify_key)
    fal_pk = b"\x07" * FALCON1024_PUBKEY_BYTES
    hyb_pk = ed_pk + fal_pk

    ed_id = contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(ed_pk))
    fal_id = contract.add_oracle(arc4.UInt8(SCHEME_FALCON1024), arc4.DynamicBytes(fal_pk))
    hyb_id = contract.add_oracle(arc4.UInt8(SCHEME_HYBRID), arc4.DynamicBytes(hyb_pk))

    return contract, app, genesis_hash, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id


def test_review_focus_revoked_oracle_backdated_proof_rejected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_mock_falcon(monkeypatch)
    with algopy_testing_context() as ctx:
        contract, app, gh, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id = (
            _setup_contract_and_oracles(ctx)
        )
        contract.set_policy(Bytes3.from_bytes(b"INR"), arc4.String("*"), _make_policy())

        # Revoke at t = 1000
        contract.revoke_oracle(ed_id)

        # Proof backdated to t = 950 (before revoked_at = 1000), expires_at = 1250
        meta = b"\x00" * 32
        digest = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:pay_backdated", b"unlock", b"INR", 10050, 950, 1250, meta
        )
        sig = _sign_ed(sk, digest)

        with pytest.raises(AssertionError, match="oracle not active"):
            contract.verify_payment(
                arc4.String("razorpay:pay_backdated"),
                arc4.String("unlock"),
                Bytes3.from_bytes(b"INR"),
                arc4.UInt64(10050),
                arc4.UInt64(950),
                arc4.UInt64(1250),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(sig),
            )


def test_review_focus_disabled_exact_policy_never_falls_back_to_wildcard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_mock_falcon(monkeypatch)
    with algopy_testing_context() as ctx:
        contract, app, gh, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id = (
            _setup_contract_and_oracles(ctx)
        )
        inr = Bytes3.from_bytes(b"INR")
        contract.set_policy(inr, arc4.String("*"), _make_policy(enabled=True))
        contract.set_policy(inr, arc4.String("mint"), _make_policy(enabled=False))

        meta = b"\x00" * 32
        digest = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:pay_mint_1", b"mint", b"INR", 10050, 1000, 1300, meta
        )
        sig = _sign_ed(sk, digest)

        with pytest.raises(AssertionError, match="policy disabled"):
            contract.verify_payment(
                arc4.String("razorpay:pay_mint_1"),
                arc4.String("mint"),
                inr,
                arc4.UInt64(10050),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(sig),
            )


def test_review_focus_wildcard_action_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_mock_falcon(monkeypatch)
    with algopy_testing_context() as ctx:
        contract, app, gh, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id = (
            _setup_contract_and_oracles(ctx)
        )
        inr = Bytes3.from_bytes(b"INR")
        contract.set_policy(inr, arc4.String("*"), _make_policy(enabled=True))

        meta = b"\x00" * 32
        digest = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:pay_wild", b"*", b"INR", 10050, 1000, 1300, meta
        )
        sig = _sign_ed(sk, digest)

        with pytest.raises(AssertionError, match="wildcard action reserved"):
            contract.verify_payment(
                arc4.String("razorpay:pay_wild"),
                arc4.String("*"),
                inr,
                arc4.UInt64(10050),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(sig),
            )


def test_review_focus_boundary_collision_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_mock_falcon(monkeypatch)
    with algopy_testing_context() as ctx:
        contract, app, gh, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id = (
            _setup_contract_and_oracles(ctx)
        )
        inr = Bytes3.from_bytes(b"INR")
        contract.set_policy(inr, arc4.String("*"), _make_policy(enabled=True))

        meta = b"\x11" * 32
        # Signed for ("razorpay:pay_1m", "int")
        digest_signed = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:pay_1m", b"int", b"INR", 10050, 1000, 1300, meta
        )
        sig = _sign_ed(sk, digest_signed)

        # Submitted as ("razorpay:pay_1", "mint") -> distinct digest -> reject
        with pytest.raises(AssertionError, match="invalid oracle signature"):
            contract.verify_payment(
                arc4.String("razorpay:pay_1"),
                arc4.String("mint"),
                inr,
                arc4.UInt64(10050),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(sig),
            )


def test_review_focus_prune_expired_locks_mixed_batch_and_retention(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_mock_falcon(monkeypatch)
    with algopy_testing_context() as ctx:
        contract, app, gh, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id = (
            _setup_contract_and_oracles(ctx)
        )
        inr = Bytes3.from_bytes(b"INR")
        stranger = ctx.any.account()

        # Short retention policy (60 s) -> prunable_after = max(exp+60, now+60) = exp+60 = 1160
        contract.set_policy(
            inr,
            arc4.String("short"),
            _make_policy(min_lock_retention_secs=60, max_ttl_secs=300),
        )
        # Long retention policy (72 h) -> prunable_after = max(exp+60, now+259200) = 260200
        contract.set_policy(
            inr,
            arc4.String("long"),
            _make_policy(min_lock_retention_secs=259_200, max_ttl_secs=300),
        )

        meta = b"\x00" * 32
        d_short = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:short", b"short", b"INR", 500, 1000, 1100, meta
        )
        d_long = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:long", b"long", b"INR", 500, 1000, 1100, meta
        )

        contract.verify_payment(
            arc4.String("razorpay:short"),
            arc4.String("short"),
            inr,
            arc4.UInt64(500),
            arc4.UInt64(1000),
            arc4.UInt64(1100),
            Bytes32.from_bytes(meta),
            ed_id,
            arc4.DynamicBytes(_sign_ed(sk, d_short)),
        )
        contract.verify_payment(
            arc4.String("razorpay:long"),
            arc4.String("long"),
            inr,
            arc4.UInt64(500),
            arc4.UInt64(1000),
            arc4.UInt64(1100),
            Bytes32.from_bytes(meta),
            ed_id,
            arc4.DynamicBytes(_sign_ed(sk, d_long)),
        )

        short_hash = hashlib.sha256(b"razorpay:short").digest()
        long_hash = hashlib.sha256(b"razorpay:long").digest()
        missing_hash = hashlib.sha256(b"razorpay:missing").digest()

        assert contract.check_payment(Bytes32.from_bytes(short_hash)) == arc4.Bool(True)
        assert contract.check_payment(Bytes32.from_bytes(long_hash)) == arc4.Bool(True)
        assert contract.check_payment(Bytes32.from_bytes(missing_hash)) == arc4.Bool(False)

        # At exact prunable_after = 1100 + GRACE_BUFFER_SECS (1160): still locked (strict >)
        ctx.ledger.patch_global_fields(latest_timestamp=1100 + GRACE_BUFFER_SECS)
        batch = arc4.DynamicArray[Bytes32](
            Bytes32.from_bytes(long_hash),
            Bytes32.from_bytes(missing_hash),
            Bytes32.from_bytes(short_hash),
        )
        assert contract.prune_expired_locks(batch) == arc4.UInt64(0)

        # At 1161: permissionless stranger prunes ONLY expired short_hash, returns 1
        ctx.ledger.patch_global_fields(latest_timestamp=1100 + GRACE_BUFFER_SECS + 1)
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            deleted = contract.prune_expired_locks(batch)
        assert deleted == arc4.UInt64(1)
        assert contract.check_payment(Bytes32.from_bytes(short_hash)) == arc4.Bool(False)
        assert contract.check_payment(Bytes32.from_bytes(long_hash)) == arc4.Bool(True)

        # Verify stored long lock value is exact prunable_after = 1000 + 259200
        long_raw = ctx.ledger.get_box(contract, Bytes(LOCK_BOX_PREFIX) + Bytes(long_hash))
        assert struct.unpack(">Q", _as_raw(long_raw))[0] == 1000 + 259_200


def test_verify_payment_limits_thresholds_timestamps_replay_and_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_mock_falcon(monkeypatch)
    with algopy_testing_context() as ctx:
        contract, app, gh, sk, ed_pk, ed_id, fal_pk, fal_id, hyb_pk, hyb_id = (
            _setup_contract_and_oracles(ctx)
        )
        inr = Bytes3.from_bytes(b"INR")
        contract.set_policy(
            inr,
            arc4.String("*"),
            _make_policy(
                min_amount_minor=100,
                max_amount_minor=20_000_000,
                max_ttl_secs=300,
                min_lock_retention_secs=60,
                allowed_scheme_mask=0x0F,
                hybrid_threshold_minor=10_000_000,
                enabled=True,
            ),
        )
        meta = b"\xab" * 32

        # 128 B canonical_id succeeds on Hybrid (0x04) with max-length 1,423 B Falcon compressed sig
        canon_128 = ("razorpay:" + "x" * (MAX_CANONICAL_ID_BYTES - 9)).encode("utf-8")
        assert len(canon_128) == 128
        d_hyb = _ref_apc2_digest(
            gh, app.id, SCHEME_HYBRID, canon_128, b"a" * 64, b"INR", 10_000_000, 1000, 1300, meta
        )
        hyb_sig = _sign_ed(sk, d_hyb) + _mock_falcon_sig(d_hyb, fal_pk, length=1423)
        ok = contract.verify_payment(
            arc4.String(canon_128.decode("utf-8")),
            arc4.String("a" * 64),
            inr,
            arc4.UInt64(10_000_000),
            arc4.UInt64(1000),
            arc4.UInt64(1300),
            Bytes32.from_bytes(meta),
            hyb_id,
            arc4.DynamicBytes(hyb_sig),
        )
        assert ok == arc4.Bool(True)
        # Verify emitted ARC-28 PaymentVerifiedV2 event immediately (before subsequent calls overwrite last_group)
        assert ctx.txn.last_group.active_txn.num_logs >= UInt64(1)
        hyb_event_log = _as_raw(ctx.txn.last_group.active_txn.logs(0))
        assert len(hyb_event_log) <= 304
        expected_prefix = hashlib.new(
            "sha512_256",
            b"PaymentVerifiedV2(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)",
        ).digest()[:4]
        assert hyb_event_log[:4] == expected_prefix
        decoded_hyb = PaymentVerifiedV2.from_bytes(hyb_event_log[4:])
        assert decoded_hyb.signer_bitmask == arc4.UInt64(0)
        assert decoded_hyb.scheme_id == arc4.UInt8(SCHEME_HYBRID)
        assert decoded_hyb.oracle_key_id == hyb_id

        assert contract.get_stats() == arc4.UInt64(1)
        assert contract.get_oracle_count() == arc4.UInt64(3)
        assert contract.get_active_oracle_count() == arc4.UInt64(3)

        # Replay rejected
        with pytest.raises(AssertionError, match="already processed"):
            contract.verify_payment(
                arc4.String(canon_128.decode("utf-8")),
                arc4.String("a" * 64),
                inr,
                arc4.UInt64(10_000_000),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                hyb_id,
                arc4.DynamicBytes(hyb_sig),
            )

        # 129 B canonical_id rejected
        with pytest.raises(AssertionError, match="canonical_id too long"):
            contract.verify_payment(
                arc4.String("x" * 129),
                arc4.String("ok"),
                inr,
                arc4.UInt64(500),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                fal_id,
                arc4.DynamicBytes(b"\x00" * 64),
            )

        # amount_minor >= hybrid_threshold_minor rejects Falcon-1024 (0x02)
        d_fal_hi = _ref_apc2_digest(
            gh, app.id, SCHEME_FALCON1024, b"razorpay:hi", b"unlock", b"INR", 10_000_000, 1000, 1300, meta
        )
        with pytest.raises(AssertionError, match="hybrid or quorum"):
            contract.verify_payment(
                arc4.String("razorpay:hi"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(10_000_000),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                fal_id,
                arc4.DynamicBytes(_mock_falcon_sig(d_fal_hi, fal_pk)),
            )

        # amount_minor just below hybrid threshold succeeds on Falcon-1024 (0x02)
        d_fal_ok = _ref_apc2_digest(
            gh, app.id, SCHEME_FALCON1024, b"razorpay:ok_fal", b"unlock", b"INR", 9_999_999, 1000, 1300, meta
        )
        assert contract.verify_payment(
            arc4.String("razorpay:ok_fal"),
            arc4.String("unlock"),
            inr,
            arc4.UInt64(9_999_999),
            arc4.UInt64(1000),
            arc4.UInt64(1300),
            Bytes32.from_bytes(meta),
            fal_id,
            arc4.DynamicBytes(_mock_falcon_sig(d_fal_ok, fal_pk)),
        ) == arc4.Bool(True)
        # Inspect emitted ARC-28 PaymentVerifiedV2 event log for Falcon-1024
        event_log = _as_raw(ctx.txn.last_group.active_txn.logs(0))
        assert len(event_log) <= 304
        assert event_log[:4] == expected_prefix
        decoded = PaymentVerifiedV2.from_bytes(event_log[4:])
        assert decoded.signer_bitmask == arc4.UInt64(0)
        assert decoded.scheme_id == arc4.UInt8(SCHEME_FALCON1024)
        assert decoded.oracle_key_id == fal_id

        # amount bounds
        with pytest.raises(AssertionError, match="below minimum"):
            contract.verify_payment(
                arc4.String("razorpay:low"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(99),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                fal_id,
                arc4.DynamicBytes(_mock_falcon_sig(d_fal_ok, fal_pk)),
            )
        with pytest.raises(AssertionError, match="above maximum"):
            contract.verify_payment(
                arc4.String("razorpay:over"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(20_000_001),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                hyb_id,
                arc4.DynamicBytes(hyb_sig),
            )

        # Scheme mask enforcement
        contract.set_policy(
            Bytes3.from_bytes(b"USD"),
            arc4.String("*"),
            _make_policy(allowed_scheme_mask=0x02),  # Falcon-1024 only
        )
        with pytest.raises(AssertionError, match="scheme not allowed"):
            contract.verify_payment(
                arc4.String("stripe:ch_1"),
                arc4.String("unlock"),
                Bytes3.from_bytes(b"USD"),
                arc4.UInt64(500),
                arc4.UInt64(1000),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(_sign_ed(sk, d_fal_ok)),
            )

        # Timestamp future skew > 30 s rejected; exact +30 s accepted
        with pytest.raises(AssertionError, match="future"):
            contract.verify_payment(
                arc4.String("razorpay:fut"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(500),
                arc4.UInt64(1000 + CLOCK_SKEW_SECS + 1),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(b"\x00" * 64),
            )
        ts_skew = 1000 + CLOCK_SKEW_SECS
        d_skew = _ref_apc2_digest(
            gh, app.id, SCHEME_ED25519, b"razorpay:skew", b"unlock", b"INR", 500, ts_skew, ts_skew + 300, meta
        )
        assert contract.verify_payment(
            arc4.String("razorpay:skew"),
            arc4.String("unlock"),
            inr,
            arc4.UInt64(500),
            arc4.UInt64(ts_skew),
            arc4.UInt64(ts_skew + 300),
            Bytes32.from_bytes(meta),
            ed_id,
            arc4.DynamicBytes(_sign_ed(sk, d_skew)),
        ) == arc4.Bool(True)

        # TTL > max_ttl_secs rejected
        with pytest.raises(AssertionError, match="ttl exceeds"):
            contract.verify_payment(
                arc4.String("razorpay:ttl"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(500),
                arc4.UInt64(1000),
                arc4.UInt64(1301),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(b"\x00" * 64),
            )

        # Expired (latest_timestamp > expires_at) rejected
        ctx.ledger.patch_global_fields(latest_timestamp=1301)
        with pytest.raises(AssertionError, match="proof expired"):
            contract.verify_payment(
                arc4.String("razorpay:exp"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(500),
                arc4.UInt64(1100),
                arc4.UInt64(1300),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(b"\x00" * 64),
            )

        # Paused blocks verify_payment
        contract.set_paused(arc4.Bool(True))
        with pytest.raises(AssertionError, match="contract paused"):
            contract.verify_payment(
                arc4.String("razorpay:paused"),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(500),
                arc4.UInt64(1301),
                arc4.UInt64(1601),
                Bytes32.from_bytes(meta),
                ed_id,
                arc4.DynamicBytes(b"\x00" * 64),
            )


def test_cross_language_apc2_vectors_match_onchain_digest_and_key_id() -> None:
    from v2.crypto import build_apc2_digest, compute_key_id

    vectors = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
    with algopy_testing_context():
        for vec in vectors["vectors"]:
            gh = bytes.fromhex(vec["genesis_hash_hex"])
            meta = bytes.fromhex(vec["metadata_hash_hex"])
            pk = bytes.fromhex(vec["pubkey_hex"])
            digest = build_apc2_digest(
                Bytes(gh),
                UInt64(vec["app_id"]),
                UInt64(vec["scheme_id"]),
                Bytes(vec["canonical_id"].encode("utf-8")),
                Bytes(vec["action"].encode("utf-8")),
                Bytes(vec["currency"].encode("ascii")),
                UInt64(vec["amount_minor"]),
                UInt64(vec["timestamp"]),
                UInt64(vec["expires_at"]),
                Bytes(meta),
            )
            key_id = compute_key_id(UInt64(vec["scheme_id"]), Bytes(pk))
            assert digest.value.hex() == vec["apc2_digest_hex"]
            assert key_id.value.hex() == vec["oracle_key_id_hex"]


def test_compile_algopay_oracle_v2_arc56_and_teal(tmp_path: Path) -> None:
    out = tmp_path / "out"
    puyapy_bin = PUYAPY if PUYAPY.exists() else Path(sys.executable).parent / "puyapy"
    res = subprocess.run(
        [
            str(puyapy_bin),
            str(CONTRACTS_ROOT / "v2" / "AlgoPayOracleV2.py"),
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
    teal = (artifact_dir / "AlgoPayOracleV2.approval.teal").read_text(encoding="utf-8")
    assert teal.startswith("#pragma version 12")
    assert "falcon_verify" in teal
    assert "ed25519verify_bare" in teal
    assert "global GenesisHash" in teal

    approval_bin = (artifact_dir / "AlgoPayOracleV2.approval.bin").read_bytes()
    assert len(approval_bin) <= 8192

    arc56 = json.loads((artifact_dir / "AlgoPayOracleV2.arc56.json").read_text(encoding="utf-8"))
    method_names = {m["name"] for m in arc56["methods"]}
    assert "nop" not in method_names
    assert "verify_payment" in method_names
    assert "prune_expired_locks" in method_names
    assert "add_oracle" in method_names
    assert "revoke_oracle" in method_names
    assert "delete_revoked_oracle" in method_names
    assert "set_policy" in method_names
    assert "get_policy" in method_names
    assert "withdraw_excess_mbr" in method_names

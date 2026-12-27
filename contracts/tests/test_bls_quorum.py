"""TDD unit + compile tests for AlgoPayOracleV2 BLS12-381 t-of-n quorum verification.

Note: `algorand-python-testing==1.1.0` does not emulate `op.EllipticCurve` natively,
so these unit tests install a **non-vacuous bilinear-pairing mock** over the real
BLS12-381 scalar-field order `r`. Every point in the mock tracks its exact scalar
(or field element) so:
- `add(BLS12_381g2, P, Q)` enforces true group addition mod `r`.
- `map_to(BLS12_381g1, fp)` maps the exact RFC 9380 `Fp` element into G1.
- `pairing_check(BLS12_381g1, A, B)` enforces `sum(a_i * b_i) % r == 0`, with the
  real negated BLS12-381 G2 generator constant mapped to `-1 % r`.
- Rogue-key attacks, wrong digests, missing/extra/corrupted bits, or swapped PoP
  signatures all fail mathematically.

A separate compile test runs `puyapy --target-avm-version 12` and asserts the real
`ec_pairing_check`, `ec_add`, and `ec_map_to` opcodes appear in TEAL and that
`approval.bin <= 8,192 B`.
"""

from __future__ import annotations

import hashlib
import json
import struct
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

import pytest
from algopy import Bytes, UInt64, arc4, op
from algopy_testing import algopy_testing_context

from v2.constants import (
    BLS12_381_NEG_G2_GENERATOR_UNCOMPRESSED,
    BLS12_381_P_BYTES,
    BLS_DST_POP,
    BLS_G1_SIG_BYTES,
    BLS_G2_PUBKEY_BYTES,
    BLS_POP_DOMAIN,
    CLOCK_SKEW_SECS,
    ED25519_PUBKEY_BYTES,
    GRACE_BUFFER_SECS,
    LOCK_BOX_PREFIX,
    ORACLE_ACTIVE,
    ORACLE_BOX_PREFIX,
    REVOCATION_AUDIT_SECS,
    SCHEME_BLS_QUORUM,
    SCHEME_ED25519,
)
from v2.types import Bytes3, Bytes32, OracleRecord, PaymentPolicy, PaymentVerifiedV2

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
PUYAPY = CONTRACTS_ROOT / ".venv" / "Scripts" / "puyapy.exe"

# Real BLS12-381 scalar subgroup order r
BLS_R = 0x73EDA753299D7D483339D80809A1D80553BDA402FFFE5BFEFFFFFFFF00000001
BLS_P = int.from_bytes(BLS12_381_P_BYTES, "big")


def _as_raw(val: Bytes | bytes) -> bytes:
    return val.value if isinstance(val, Bytes) else bytes(val)


def _ref_expand_message_xmd(msg: bytes, dst: bytes, len_in_bytes: int = 128) -> bytes:
    """RFC 9380 Section 5.3.1 expand_message_xmd using SHA-256."""
    b_in_bytes = 32
    s_in_bytes = 64
    ell = (len_in_bytes + b_in_bytes - 1) // b_in_bytes
    assert ell <= 255 and len(dst) <= 255
    dst_prime = dst + bytes([len(dst)])
    z_pad = b"\x00" * s_in_bytes
    l_i_b_str = len_in_bytes.to_bytes(2, "big")
    msg_prime = z_pad + msg + l_i_b_str + b"\x00" + dst_prime
    b0 = hashlib.sha256(msg_prime).digest()
    b_vals = [hashlib.sha256(b0 + bytes([1]) + dst_prime).digest()]
    for i in range(2, ell + 1):
        xor_prev = bytes(x ^ y for x, y in zip(b0, b_vals[-1]))
        b_vals.append(hashlib.sha256(xor_prev + bytes([i]) + dst_prime).digest())
    return b"".join(b_vals)[:len_in_bytes]


def _ref_hash_to_g1_scalar(msg: bytes) -> int:
    uniform = _ref_expand_message_xmd(msg, BLS_DST_POP, 128)
    u0 = int.from_bytes(uniform[:64], "big") % BLS_P
    u1 = int.from_bytes(uniform[64:128], "big") % BLS_P
    # Mirror two independent map_to calls added together in G1.
    s0 = int.from_bytes(hashlib.sha256(b"MAP_G1:" + u0.to_bytes(48, "big")).digest(), "big") % BLS_R
    s1 = int.from_bytes(hashlib.sha256(b"MAP_G1:" + u1.to_bytes(48, "big")).digest(), "big") % BLS_R
    return (s0 + s1) % BLS_R


def _ref_pop_digest(genesis_hash: bytes, app_id: int, pubkey_g2: bytes) -> bytes:
    return hashlib.sha256(
        BLS_POP_DOMAIN + genesis_hash + struct.pack(">Q", app_id) + pubkey_g2
    ).digest()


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


def _ref_key_id(scheme_id: int, pubkey: bytes) -> bytes:
    return hashlib.new("sha512_256", b"AlgoPay:Key:" + bytes([scheme_id]) + pubkey).digest()


def _make_policy(
    *,
    min_amount_minor: int = 100,
    max_amount_minor: int = 0,
    max_ttl_secs: int = 300,
    min_lock_retention_secs: int = 60,
    allowed_scheme_mask: int = 0x0F,
    hybrid_threshold_minor: int = 0,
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


@dataclass
class MockBlsCurves:
    """Bilinear pairing algebra emulator over Z_r for non-vacuous unit tests."""

    g1_points: dict[bytes, int] = field(default_factory=dict)
    g2_points: dict[bytes, int] = field(default_factory=dict)

    def __post_init__(self) -> None:
        # Real negated G2 generator constant maps to -1 mod r.
        self.g2_points[BLS12_381_NEG_G2_GENERATOR_UNCOMPRESSED] = (-1) % BLS_R
        # Point at infinity encodings map to 0.
        self.g1_points[b"\x00" * 48] = 0
        self.g1_points[b"\xc0" + b"\x00" * 47] = 0
        self.g1_points[b"\x00" * 96] = 0
        self.g2_points[b"\x00" * 96] = 0
        self.g2_points[b"\xc0" + b"\x00" * 95] = 0
        self.g2_points[b"\x00" * 192] = 0

    def keygen(self, secret_seed: bytes) -> tuple[int, bytes]:
        sk = (int.from_bytes(hashlib.sha256(secret_seed).digest(), "big") % (BLS_R - 1)) + 1
        pk = self.register_g2_scalar(sk, tag=b"PK:" + secret_seed)
        return sk, pk

    def register_g2_scalar(self, scalar: int, *, tag: bytes) -> bytes:
        pt = hashlib.sha256(b"G2:" + tag).digest() + hashlib.sha256(b"G2B:" + tag).digest() + hashlib.sha256(b"G2C:" + tag).digest()
        assert len(pt) == BLS_G2_PUBKEY_BYTES
        self.g2_points[pt] = scalar % BLS_R
        return pt

    def sign_g1(self, sk: int, msg: bytes) -> bytes:
        h_scalar = _ref_hash_to_g1_scalar(msg)
        sig_scalar = (sk * h_scalar) % BLS_R
        sig = self._encode_g1(sig_scalar)
        return sig

    def aggregate_g1(self, sigs: list[bytes]) -> bytes:
        acc = 0
        for s in sigs:
            acc = (acc + self.g1_points[s]) % BLS_R
        return self._encode_g1(acc)

    def _encode_g1(self, scalar: int) -> bytes:
        s = scalar % BLS_R
        # Deterministic 48 B encoding unique per scalar
        enc = hashlib.sha256(b"G1A:" + s.to_bytes(32, "big")).digest() + hashlib.sha256(b"G1B:" + s.to_bytes(32, "big")).digest()[:16]
        assert len(enc) == BLS_G1_SIG_BYTES
        self.g1_points[enc] = s
        return enc

    def _encode_g2(self, scalar: int) -> bytes:
        s = scalar % BLS_R
        enc = (
            hashlib.sha256(b"G2SUM0:" + s.to_bytes(32, "big")).digest()
            + hashlib.sha256(b"G2SUM1:" + s.to_bytes(32, "big")).digest()
            + hashlib.sha256(b"G2SUM2:" + s.to_bytes(32, "big")).digest()
        )
        assert len(enc) == BLS_G2_PUBKEY_BYTES
        self.g2_points[enc] = s
        return enc

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        curves = self

        class FakeEllipticCurve:
            @staticmethod
            def add(g: op.EC, a: Bytes | bytes, b: Bytes | bytes, /) -> Bytes:
                ra, rb = _as_raw(a), _as_raw(b)
                if g == op.EC.BLS12_381g1:
                    if ra not in curves.g1_points or rb not in curves.g1_points:
                        raise AssertionError("invalid G1 point")
                    return Bytes(curves._encode_g1(curves.g1_points[ra] + curves.g1_points[rb]))
                if g == op.EC.BLS12_381g2:
                    if ra not in curves.g2_points or rb not in curves.g2_points:
                        raise AssertionError("invalid G2 point")
                    return Bytes(curves._encode_g2(curves.g2_points[ra] + curves.g2_points[rb]))
                raise AssertionError(f"unsupported curve {g}")

            @staticmethod
            def map_to(g: op.EC, a: Bytes | bytes, /) -> Bytes:
                if g != op.EC.BLS12_381g1:
                    raise AssertionError(f"unexpected map_to curve {g}")
                raw = _as_raw(a)
                assert len(raw) == 48 and int.from_bytes(raw, "big") < BLS_P
                scalar = int.from_bytes(hashlib.sha256(b"MAP_G1:" + raw).digest(), "big") % BLS_R
                return Bytes(curves._encode_g1(scalar))

            @staticmethod
            def pairing_check(g: op.EC, a: Bytes | bytes, b: Bytes | bytes, /) -> bool:
                assert g == op.EC.BLS12_381g1
                ra, rb = _as_raw(a), _as_raw(b)
                # Two pairs in our contract: sig_g1 (48B) || h_g1 (48B), neg_g2 (192B) || pk_g2 (96B)
                # Accept either compressed (48/96) or uncompressed (96/192) chunks for flexibility.
                assert len(ra) in (96, 192), f"unexpected G1 pairing buffer len {len(ra)}"
                assert len(rb) in (192, 288, 384), f"unexpected G2 pairing buffer len {len(rb)}"
                sig_len = 48 if len(ra) == 96 else 96
                a0, a1 = ra[:sig_len], ra[sig_len:]
                b0 = rb[:192]
                b1 = rb[192:]
                if a0 not in curves.g1_points or a1 not in curves.g1_points:
                    raise AssertionError("invalid G1 pairing point")
                if b0 not in curves.g2_points or b1 not in curves.g2_points:
                    raise AssertionError("invalid G2 pairing point")
                prod = (
                    curves.g1_points[a0] * curves.g2_points[b0]
                    + curves.g1_points[a1] * curves.g2_points[b1]
                ) % BLS_R
                return prod == 0

        monkeypatch.setattr(op, "EllipticCurve", FakeEllipticCurve)


def _bytes96(raw: bytes) -> arc4.StaticArray[arc4.Byte, object]:
    from v2.types import Bytes96

    return Bytes96.from_bytes(raw)


def _bytes48(raw: bytes) -> arc4.StaticArray[arc4.Byte, object]:
    from v2.types import Bytes48

    return Bytes48.from_bytes(raw)


def test_expand_message_xmd_matches_rfc9380() -> None:
    from v2.crypto import bls_expand_message_xmd_128

    msg = b"AlgoPay-RFC9380-test-message"
    with algopy_testing_context():
        got = bls_expand_message_xmd_128(Bytes(msg))
        assert got.value == _ref_expand_message_xmd(msg, BLS_DST_POP, 128)


def test_schema_getters_and_add_bls_oracle_pop_and_rogue_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    curves = MockBlsCurves()
    curves.install(monkeypatch)

    with algopy_testing_context() as ctx:
        gh = b"\xaa" * 32
        ctx.ledger.patch_global_fields(latest_timestamp=1_000, genesis_hash=Bytes(gh))
        contract = AlgoPayOracleV2()
        contract.create()
        app = ctx.ledger.get_app(contract)
        stranger = ctx.any.account()

        # New initial global state & readonly getters
        assert contract.bls_occupied_mask.value == UInt64(0)
        assert contract.active_bls_count.value == UInt64(0)
        assert contract.is_paused() == arc4.Bool(False)
        assert contract.is_immutable() == arc4.Bool(False)
        assert contract.get_quorum_threshold() == arc4.UInt64(0)
        assert contract.get_active_bls_count() == arc4.UInt64(0)

        sk0, pk0 = curves.keygen(b"oracle-0")
        pop0 = curves.sign_g1(sk0, _ref_pop_digest(gh, app.id, pk0))

        # Direct add_oracle(SCHEME_BLS_QUORUM) must be rejected so PoP cannot be bypassed.
        with pytest.raises(AssertionError, match="add_bls_oracle"):
            contract.add_oracle(arc4.UInt8(SCHEME_BLS_QUORUM), arc4.DynamicBytes(pk0))

        # Non-admin rejected
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.add_bls_oracle(_bytes96(pk0), arc4.UInt16(0), _bytes48(pop0))

        # Out-of-range bls_index rejected
        with pytest.raises(AssertionError, match="bls_index"):
            contract.add_bls_oracle(_bytes96(pk0), arc4.UInt16(64), _bytes48(pop0))

        # Infinity pubkey and infinity PoP rejected
        inf_g2 = b"\xc0" + b"\x00" * 95
        inf_g1 = b"\xc0" + b"\x00" * 47
        with pytest.raises(AssertionError, match="infinity"):
            contract.add_bls_oracle(_bytes96(inf_g2), arc4.UInt16(0), _bytes48(pop0))
        with pytest.raises(AssertionError, match="infinity"):
            contract.add_bls_oracle(_bytes96(pk0), arc4.UInt16(0), _bytes48(inf_g1))

        # Rogue-key attack: pk_evil = G2 - pk0 with invalid PoP (attacker lacks sk_evil = 1 - sk0)
        pk_evil = curves.register_g2_scalar((1 - sk0) % BLS_R, tag=b"rogue")
        fake_pop = curves.sign_g1(sk0, _ref_pop_digest(gh, app.id, pk_evil))
        with pytest.raises(AssertionError, match="invalid BLS PoP"):
            contract.add_bls_oracle(_bytes96(pk_evil), arc4.UInt16(1), _bytes48(fake_pop))

        # Wrong-domain PoP (signing pk0 without genesis/app domain) rejected
        wrong_domain_pop = curves.sign_g1(sk0, pk0)
        with pytest.raises(AssertionError, match="invalid BLS PoP"):
            contract.add_bls_oracle(_bytes96(pk0), arc4.UInt16(0), _bytes48(wrong_domain_pop))

        # Valid registration stores OracleRecord(scheme_id=3, bls_index=0, pubkey=96B)
        key0 = contract.add_bls_oracle(_bytes96(pk0), arc4.UInt16(0), _bytes48(pop0))
        assert key0.bytes.value == _ref_key_id(SCHEME_BLS_QUORUM, pk0)
        assert contract.oracle_count.value == UInt64(1)
        assert contract.active_oracle_count.value == UInt64(1)
        assert contract.active_bls_count.value == UInt64(1)
        assert contract.get_active_bls_count() == arc4.UInt64(1)
        assert contract.bls_occupied_mask.value == UInt64(1)

        raw_box = ctx.ledger.get_box(contract, Bytes(ORACLE_BOX_PREFIX) + key0.bytes)
        rec = OracleRecord.from_bytes(raw_box)
        assert rec.scheme_id.as_uint64() == UInt64(SCHEME_BLS_QUORUM)
        assert rec.status.as_uint64() == UInt64(ORACLE_ACTIVE)
        assert rec.bls_index.as_uint64() == UInt64(0)
        assert len(raw_box) == 24 + BLS_G2_PUBKEY_BYTES  # 120 B -> 64,100 uALGO MBR

        # Occupied index rejected even with a different key
        sk1, pk1 = curves.keygen(b"oracle-1")
        pop1 = curves.sign_g1(sk1, _ref_pop_digest(gh, app.id, pk1))
        with pytest.raises(AssertionError, match="occupied"):
            contract.add_bls_oracle(_bytes96(pk1), arc4.UInt16(0), _bytes48(pop1))

        # Threshold validation and revoke/delete occupied mask lifecycle
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.set_quorum_threshold(arc4.UInt64(1))
        with pytest.raises(AssertionError, match="exceeds"):
            contract.set_quorum_threshold(arc4.UInt64(2))

        contract.set_quorum_threshold(arc4.UInt64(1))
        assert contract.get_quorum_threshold() == arc4.UInt64(1)

        # Unpaused revoke cannot drop active_bls_count below quorum_threshold
        with pytest.raises(AssertionError, match="quorum threshold"):
            contract.revoke_oracle(key0)

        # Lower threshold to 0, revoke keeps bit 0 occupied until delete_revoked_oracle
        contract.set_quorum_threshold(arc4.UInt64(0))
        contract.revoke_oracle(key0)
        assert contract.active_bls_count.value == UInt64(0)
        assert contract.bls_occupied_mask.value == UInt64(1)

        with pytest.raises(AssertionError, match="occupied"):
            contract.add_bls_oracle(_bytes96(pk1), arc4.UInt16(0), _bytes48(pop1))

        ctx.ledger.patch_global_fields(latest_timestamp=1_000 + REVOCATION_AUDIT_SECS)
        contract.delete_revoked_oracle(key0)
        assert contract.bls_occupied_mask.value == UInt64(0)

        # Now index 0 can be reused!
        contract.add_bls_oracle(_bytes96(pk1), arc4.UInt16(0), _bytes48(pop1))
        assert contract.bls_occupied_mask.value == UInt64(1)
        assert contract.active_bls_count.value == UInt64(1)

        # Paused allows emergency revoke below threshold
        contract.set_quorum_threshold(arc4.UInt64(1))
        contract.set_paused(arc4.Bool(True))
        assert contract.is_paused() == arc4.Bool(True)
        contract.revoke_oracle(Bytes32.from_bytes(_ref_key_id(SCHEME_BLS_QUORUM, pk1)))
        assert contract.active_bls_count.value == UInt64(0)

        contract.lock_immutable()
        assert contract.is_immutable() == arc4.Bool(True)


def test_verify_quorum_payment_3_of_5_high_bits_and_rejections(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    curves = MockBlsCurves()
    curves.install(monkeypatch)

    with algopy_testing_context() as ctx:
        gh = b"\xbb" * 32
        ctx.ledger.patch_global_fields(latest_timestamp=2_000, genesis_hash=Bytes(gh))
        contract = AlgoPayOracleV2()
        contract.create()
        app = ctx.ledger.get_app(contract)

        # Register 5 BLS oracles including high bit indices 40 and 63 (> 31 bits!)
        indices = [0, 2, 7, 40, 63]
        oracles: list[tuple[int, int, bytes, Bytes32]] = []
        for idx in indices:
            sk, pk = curves.keygen(f"quorum-{idx}".encode())
            pop = curves.sign_g1(sk, _ref_pop_digest(gh, app.id, pk))
            kid = contract.add_bls_oracle(_bytes96(pk), arc4.UInt16(idx), _bytes48(pop))
            oracles.append((idx, sk, pk, kid))

        # Also add an Ed25519 oracle to test scheme mismatch rejection
        ed_pk = b"\x11" * ED25519_PUBKEY_BYTES
        ed_kid = contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(ed_pk))

        inr = Bytes3.from_bytes(b"INR")
        contract.set_policy(
            inr,
            arc4.String("*"),
            _make_policy(
                min_amount_minor=100,
                max_amount_minor=5_000_000,
                max_ttl_secs=300,
                min_lock_retention_secs=120,
                allowed_scheme_mask=0x04,  # BLS quorum only
                hybrid_threshold_minor=1_000_000,
            ),
        )

        meta = b"\x33" * 32
        cid = "razorpay:pay_bls_001"
        digest = _ref_apc2_digest(
            gh, app.id, SCHEME_BLS_QUORUM, cid.encode(), b"unlock", b"INR", 2_500_000, 2_000, 2_300, meta
        )

        # Signers: indices 2, 40, 63
        chosen = [oracles[1], oracles[3], oracles[4]]
        bitmask = sum(1 << o[0] for o in chosen)
        assert bitmask > (1 << 32)
        agg_sig = curves.aggregate_g1([curves.sign_g1(o[1], digest) for o in chosen])
        key_ids = arc4.DynamicArray[Bytes32](*[o[3].copy() for o in chosen])

        # quorum_threshold == 0 rejected
        with pytest.raises(AssertionError, match="quorum disabled"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        contract.set_quorum_threshold(arc4.UInt64(3))

        # 2-of-3 when threshold == 3 rejected
        two = chosen[:2]
        two_mask = sum(1 << o[0] for o in two)
        two_sig = curves.aggregate_g1([curves.sign_g1(o[1], digest) for o in two])
        with pytest.raises(AssertionError, match="below quorum threshold"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(two_mask),
                _bytes48(two_sig),
                arc4.DynamicArray[Bytes32](*[o[3].copy() for o in two]),
            )

        # Extra bit set in signer_bitmask rejected (seen_mask != signer_bitmask)
        with pytest.raises(AssertionError, match="bitmask mismatch"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask | (1 << 0)),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        # Duplicate signer rejected
        dup_ids = arc4.DynamicArray[Bytes32](chosen[0][3].copy(), chosen[0][3].copy(), chosen[2][3].copy())
        with pytest.raises(AssertionError, match="duplicate signer"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                dup_ids,
            )

        # Non-BLS signer rejected
        bad_scheme_ids = arc4.DynamicArray[Bytes32](ed_kid.copy(), chosen[1][3].copy(), chosen[2][3].copy())
        with pytest.raises(AssertionError, match="not BLS"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                bad_scheme_ids,
            )

        # Corrupted aggregate sig rejected
        bad_sig = curves.aggregate_g1([curves.sign_g1(o[1], b"wrong") for o in chosen])
        with pytest.raises(AssertionError, match="invalid BLS quorum signature"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(bad_sig),
                key_ids.copy(),
            )

        # Wildcard action rejected
        with pytest.raises(AssertionError, match="wildcard"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("*"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        # Preceding MBR payment with bad rekey_to rejected
        attacker = ctx.any.account()
        bad_pay = ctx.any.txn.payment(receiver=app.address, amount=19_300, rekey_to=attacker)
        app_call = ctx.any.txn.application_call(app_id=app)
        with ctx.txn.create_group([bad_pay, app_call], active_txn_index=1):
            with pytest.raises(AssertionError, match="rekey_to"):
                contract.verify_quorum_payment(
                    arc4.String(cid),
                    arc4.String("unlock"),
                    inr,
                    arc4.UInt64(2_500_000),
                    arc4.UInt64(2_000),
                    arc4.UInt64(2_300),
                    Bytes32.from_bytes(meta),
                    arc4.UInt64(bitmask),
                    _bytes48(agg_sig),
                    key_ids.copy(),
                )

        # Exact disabled policy blocks without falling back to wildcard
        contract.set_policy(inr, arc4.String("blocked"), _make_policy(enabled=False))
        with pytest.raises(AssertionError, match="policy disabled"):
            contract.verify_quorum_payment(
                arc4.String("razorpay:blocked"),
                arc4.String("blocked"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        # Scheme mask disallowing 0x04 rejected
        usd = Bytes3.from_bytes(b"USD")
        contract.set_policy(usd, arc4.String("*"), _make_policy(allowed_scheme_mask=0x02))
        with pytest.raises(AssertionError, match="scheme not allowed"):
            contract.verify_quorum_payment(
                arc4.String("stripe:ch_bls"),
                arc4.String("unlock"),
                usd,
                arc4.UInt64(500),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        # Timestamp future skew > 30s rejected
        with pytest.raises(AssertionError, match="future"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000 + CLOCK_SKEW_SECS + 1),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        # Valid 3-of-5 quorum payment succeeds!
        ok = contract.verify_quorum_payment(
            arc4.String(cid),
            arc4.String("unlock"),
            inr,
            arc4.UInt64(2_500_000),
            arc4.UInt64(2_000),
            arc4.UInt64(2_300),
            Bytes32.from_bytes(meta),
            arc4.UInt64(bitmask),
            _bytes48(agg_sig),
            key_ids.copy(),
        )
        assert ok == arc4.Bool(True)
        assert contract.total_verified.value == UInt64(1)

        # Replay lock created with exact prunable_after = max(exp+60, now+120) = 2360
        lock_key = Bytes(LOCK_BOX_PREFIX) + Bytes(hashlib.sha256(cid.encode()).digest())
        lock_raw = _as_raw(ctx.ledger.get_box(contract, lock_key))
        assert struct.unpack(">Q", lock_raw)[0] == 2_300 + GRACE_BUFFER_SECS

        # PaymentVerifiedV2 event emitted with scheme_id=3, zero oracle_key_id, exact 64-bit bitmask
        assert ctx.txn.last_group.active_txn.num_logs >= UInt64(1)
        last_log = _as_raw(ctx.txn.last_group.active_txn.logs(0))
        expected_prefix = hashlib.new(
            "sha512_256",
            b"PaymentVerifiedV2(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)",
        ).digest()[:4]
        assert last_log[:4] == expected_prefix
        evt = PaymentVerifiedV2.from_bytes(last_log[4:])
        assert evt.scheme_id == arc4.UInt8(SCHEME_BLS_QUORUM)
        assert _as_raw(evt.oracle_key_id.bytes) == b"\x00" * 32
        assert evt.signer_bitmask.as_uint64() == UInt64(bitmask)
        assert evt.amount_minor.as_uint64() == UInt64(2_500_000)

        # Replay rejected
        with pytest.raises(AssertionError, match="already processed"):
            contract.verify_quorum_payment(
                arc4.String(cid),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(agg_sig),
                key_ids.copy(),
            )

        # Revoking one signer (allowed: 5-1=4 >= 3) causes any signature naming it to fail
        contract.revoke_oracle(chosen[0][3])
        cid2 = "razorpay:pay_bls_revoked"
        d2 = _ref_apc2_digest(
            gh, app.id, SCHEME_BLS_QUORUM, cid2.encode(), b"unlock", b"INR", 2_500_000, 2_000, 2_300, meta
        )
        sig2 = curves.aggregate_g1([curves.sign_g1(o[1], d2) for o in chosen])
        with pytest.raises(AssertionError, match="oracle not active"):
            contract.verify_quorum_payment(
                arc4.String(cid2),
                arc4.String("unlock"),
                inr,
                arc4.UInt64(2_500_000),
                arc4.UInt64(2_000),
                arc4.UInt64(2_300),
                Bytes32.from_bytes(meta),
                arc4.UInt64(bitmask),
                _bytes48(sig2),
                key_ids.copy(),
            )


def test_compile_v2_with_bls_opcodes_and_size_budget(tmp_path: Path) -> None:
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
    assert "ec_pairing_check" in teal
    assert "ec_add" in teal
    assert "ec_map_to" in teal
    assert "falcon_verify" in teal
    assert "ed25519verify_bare" in teal

    approval_bin = (artifact_dir / "AlgoPayOracleV2.approval.bin").read_bytes()
    assert len(approval_bin) <= 8192, f"approval.bin too large: {len(approval_bin)} bytes"

    arc56 = json.loads((artifact_dir / "AlgoPayOracleV2.arc56.json").read_text(encoding="utf-8"))
    method_names = {m["name"] for m in arc56["methods"]}
    for required in (
        "add_bls_oracle",
        "set_quorum_threshold",
        "verify_quorum_payment",
        "is_paused",
        "is_immutable",
        "get_quorum_threshold",
        "get_active_bls_count",
    ):
        assert required in method_names, f"missing ARC-56 method {required}"

    # Verify schema matches {ints: 8, bytes: 2}
    schema = arc56["state"]["schema"]["global"]
    assert schema == {"ints": 8, "bytes": 2}

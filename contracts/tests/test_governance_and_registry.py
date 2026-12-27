"""Unit tests for AlgoPayOracleV2 governance, oracle registry, policy boxes, and MBR controls."""

from __future__ import annotations

import hashlib

import pytest
from algopy import Bytes, OnCompleteAction, UInt64, arc4
from algopy_testing import algopy_testing_context

from v2.constants import (
    BLS_G2_PUBKEY_BYTES,
    ED25519_PUBKEY_BYTES,
    FALCON1024_PUBKEY_BYTES,
    HYBRID_PUBKEY_BYTES,
    LOCK_MBR_MICROALGO,
    ORACLE_ACTIVE,
    ORACLE_BOX_PREFIX,
    ORACLE_REVOKED,
    POLICY_BOX_PREFIX,
    POLICY_MBR_MICROALGO,
    REVOCATION_AUDIT_SECS,
    SAFETY_BUFFER_MICROALGO,
    SCHEME_BLS_QUORUM,
    SCHEME_ED25519,
    SCHEME_FALCON1024,
    SCHEME_HYBRID,
)
from v2.types import Bytes3, Bytes32, OracleRecord, PaymentPolicy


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


def _ref_key_id(scheme_id: int, pubkey: bytes) -> bytes:
    return hashlib.new("sha512_256", b"AlgoPay:Key:" + bytes([scheme_id]) + pubkey).digest()


def test_create_and_two_step_admin_transfer() -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        admin = ctx.default_sender
        new_admin = ctx.any.account()
        stranger = ctx.any.account()

        contract = AlgoPayOracleV2()
        contract.create()

        assert contract.admin_address.value == admin.bytes
        assert contract.pending_admin.value == Bytes(b"\x00" * 32)
        assert contract.paused.value == UInt64(0)
        assert contract.immutable.value == UInt64(0)
        assert contract.total_verified.value == UInt64(0)
        assert contract.oracle_count.value == UInt64(0)
        assert contract.active_oracle_count.value == UInt64(0)

        app = ctx.ledger.get_app(contract)

        # Reject zero address
        with pytest.raises(AssertionError, match="zero address"):
            contract.propose_admin(arc4.Address(b"\x00" * 32))

        # Reject non-admin
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.propose_admin(arc4.Address(new_admin))

        # Propose and cancel
        contract.propose_admin(arc4.Address(new_admin))
        assert contract.pending_admin.value == new_admin.bytes
        contract.cancel_admin_transfer()
        assert contract.pending_admin.value == Bytes(b"\x00" * 32)

        # Propose and reject accept by stranger
        contract.propose_admin(arc4.Address(new_admin))
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only pending admin"):
                contract.accept_admin()

        # Accept by pending admin
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=new_admin)]):
            contract.accept_admin()

        assert contract.admin_address.value == new_admin.bytes
        assert contract.pending_admin.value == Bytes(b"\x00" * 32)

        # Old admin no longer authorized
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=admin)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.set_paused(arc4.Bool(True))


def test_update_delete_and_immutable_lock() -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        stranger = ctx.any.account()
        contract = AlgoPayOracleV2()
        contract.create()

        app = ctx.ledger.get_app(contract)

        # Non-admin rejected on privileged lifecycle methods
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.set_paused(arc4.Bool(True))
            with pytest.raises(AssertionError, match="only admin"):
                contract.lock_immutable()
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    sender=stranger,
                    on_completion=OnCompleteAction.UpdateApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="only admin"):
                contract.update_application()
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    sender=stranger,
                    on_completion=OnCompleteAction.DeleteApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="only admin"):
                contract.delete_application()

        # Cannot update or delete while unpaused
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.UpdateApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="paused"):
                contract.update_application()
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.DeleteApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="paused"):
                contract.delete_application()

        # Pause allows update
        contract.set_paused(arc4.Bool(True))
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.UpdateApplication,
                )
            ]
        ):
            contract.update_application()

        # Active oracle blocks delete even when paused
        pk = b"\x01" * ED25519_PUBKEY_BYTES
        key_id = contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(pk))
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.DeleteApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="active oracles"):
                contract.delete_application()

        # Revoking active oracle unblocks delete when paused & mutable
        contract.revoke_oracle(key_id)
        assert contract.active_oracle_count.value == UInt64(0)
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.DeleteApplication,
                )
            ]
        ):
            contract.delete_application()

        # Immutable lock permanently blocks update and delete
        contract.lock_immutable()
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.UpdateApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="immutable"):
                contract.update_application()
        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    on_completion=OnCompleteAction.DeleteApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="immutable"):
                contract.delete_application()


def test_oracle_lifecycle_and_revocation_audit_window() -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        ctx.ledger.patch_global_fields(latest_timestamp=1_000)
        stranger = ctx.any.account()
        contract = AlgoPayOracleV2()
        contract.create()

        # MBR getters
        assert contract.get_oracle_mbr(arc4.UInt8(SCHEME_ED25519)) == arc4.UInt64(38_500)
        assert contract.get_oracle_mbr(arc4.UInt8(SCHEME_FALCON1024)) == arc4.UInt64(742_900)
        assert contract.get_oracle_mbr(arc4.UInt8(SCHEME_BLS_QUORUM)) == arc4.UInt64(64_100)
        assert contract.get_oracle_mbr(arc4.UInt8(SCHEME_HYBRID)) == arc4.UInt64(755_700)
        assert contract.get_policy_mbr() == arc4.UInt64(POLICY_MBR_MICROALGO)
        assert contract.get_lock_mbr() == arc4.UInt64(LOCK_MBR_MICROALGO)

        # Reject reserved schemes 0x05 / 0x06 and invalid 0x00
        for bad_scheme in (0, 5, 6, 9):
            with pytest.raises(AssertionError, match="unsupported scheme"):
                contract.add_oracle(arc4.UInt8(bad_scheme), arc4.DynamicBytes(b"\x01" * 32))
            with pytest.raises(AssertionError, match="unsupported scheme"):
                contract.get_oracle_mbr(arc4.UInt8(bad_scheme))

        # Reject wrong pubkey lengths
        with pytest.raises(AssertionError, match="invalid pubkey length"):
            contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(b"\x01" * 31))
        with pytest.raises(AssertionError, match="invalid pubkey length"):
            contract.add_oracle(
                arc4.UInt8(SCHEME_FALCON1024), arc4.DynamicBytes(b"\x02" * 1792)
            )
        with pytest.raises(AssertionError, match="invalid pubkey length"):
            contract.add_oracle(
                arc4.UInt8(SCHEME_HYBRID), arc4.DynamicBytes(b"\x03" * 1824)
            )

        app = ctx.ledger.get_app(contract)
        # Non-admin rejected
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(b"\x01" * 32))

        # Valid add for Ed25519, Falcon-1024, Hybrid; BLS requires add_bls_oracle (PoP)
        ed_pk = b"\x11" * ED25519_PUBKEY_BYTES
        fal_pk = b"\x22" * FALCON1024_PUBKEY_BYTES
        bls_pk = b"\x33" * BLS_G2_PUBKEY_BYTES
        hyb_pk = b"\x44" * HYBRID_PUBKEY_BYTES

        ed_id = contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(ed_pk))
        assert ed_id.bytes.value == _ref_key_id(SCHEME_ED25519, ed_pk)
        contract.add_oracle(arc4.UInt8(SCHEME_FALCON1024), arc4.DynamicBytes(fal_pk))
        with pytest.raises(AssertionError, match="add_bls_oracle"):
            contract.add_oracle(arc4.UInt8(SCHEME_BLS_QUORUM), arc4.DynamicBytes(bls_pk))
        contract.add_oracle(arc4.UInt8(SCHEME_HYBRID), arc4.DynamicBytes(hyb_pk))

        assert contract.oracle_count.value == UInt64(3)
        assert contract.active_oracle_count.value == UInt64(3)
        assert contract.is_oracle_active(ed_id) == arc4.Bool(True)

        # Duplicate rejected
        with pytest.raises(AssertionError, match="already exists"):
            contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(ed_pk))

        # Cannot delete active oracle
        with pytest.raises(AssertionError, match="revoked"):
            contract.delete_revoked_oracle(ed_id)

        # Revoke Ed25519 oracle
        contract.revoke_oracle(ed_id)
        assert contract.oracle_count.value == UInt64(3)
        assert contract.active_oracle_count.value == UInt64(2)
        assert contract.is_oracle_active(ed_id) == arc4.Bool(False)

        raw = ctx.ledger.get_box(contract, Bytes(ORACLE_BOX_PREFIX) + ed_id.bytes)
        rec = OracleRecord.from_bytes(raw)
        assert rec.status.as_uint64() == UInt64(ORACLE_REVOKED)
        assert rec.revoked_at.as_uint64() == UInt64(1_000)

        # Cannot revoke twice
        with pytest.raises(AssertionError, match="already revoked"):
            contract.revoke_oracle(ed_id)

        # Delete blocked during audit window when unpaused
        ctx.ledger.patch_global_fields(latest_timestamp=1_000 + REVOCATION_AUDIT_SECS - 1)
        with pytest.raises(AssertionError, match="audit window"):
            contract.delete_revoked_oracle(ed_id)

        # Delete allowed once audit window elapses
        ctx.ledger.patch_global_fields(latest_timestamp=1_000 + REVOCATION_AUDIT_SECS)
        contract.delete_revoked_oracle(ed_id)
        assert contract.oracle_count.value == UInt64(2)
        assert contract.active_oracle_count.value == UInt64(2)

        # Pause bypasses revocation audit window for emergency purge
        fal_id = Bytes32.from_bytes(_ref_key_id(SCHEME_FALCON1024, fal_pk))
        contract.revoke_oracle(fal_id)
        contract.set_paused(arc4.Bool(True))
        contract.delete_revoked_oracle(fal_id)
        assert contract.oracle_count.value == UInt64(1)


def test_optional_mbr_payment_validation() -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        contract = AlgoPayOracleV2()
        contract.create()
        app = ctx.ledger.get_app(contract)
        app_addr = app.address
        attacker = ctx.any.account()

        # Valid preceding Payment to app with zero rekey_to/close_remainder_to
        good_pay = ctx.any.txn.payment(
            receiver=app_addr,
            amount=38_500,
            rekey_to=ctx.default_sender.__class__(),
            close_remainder_to=ctx.default_sender.__class__(),
        )
        good_call = ctx.any.txn.application_call(app_id=app)
        with ctx.txn.create_group([good_pay, good_call], active_txn_index=1):
            pk = b"\x55" * ED25519_PUBKEY_BYTES
            contract.add_oracle(arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(pk))

        # Preceding Payment with non-zero rekey_to must fail
        bad_rekey_pay = ctx.any.txn.payment(
            receiver=app_addr,
            amount=38_500,
            rekey_to=attacker,
        )
        bad_call = ctx.any.txn.application_call(app_id=app)
        with ctx.txn.create_group([bad_rekey_pay, bad_call], active_txn_index=1):
            with pytest.raises(AssertionError, match="rekey_to"):
                contract.add_oracle(
                    arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(b"\x66" * ED25519_PUBKEY_BYTES)
                )

        # Preceding Payment with non-zero close_remainder_to must fail
        bad_close_pay = ctx.any.txn.payment(
            receiver=app_addr,
            amount=38_500,
            close_remainder_to=attacker,
        )
        bad_call2 = ctx.any.txn.application_call(app_id=app)
        with ctx.txn.create_group([bad_close_pay, bad_call2], active_txn_index=1):
            with pytest.raises(AssertionError, match="close_remainder_to"):
                contract.add_oracle(
                    arc4.UInt8(SCHEME_ED25519), arc4.DynamicBytes(b"\x77" * ED25519_PUBKEY_BYTES)
                )


def test_policy_validation_and_exact_then_wildcard_resolution() -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        stranger = ctx.any.account()
        contract = AlgoPayOracleV2()
        contract.create()

        inr = Bytes3.from_bytes(b"INR")

        app = ctx.ledger.get_app(contract)
        # Non-admin rejected
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.set_policy(inr, arc4.String("*"), _make_policy())

        # Invalid currency (lowercase / digits)
        with pytest.raises(AssertionError, match="uppercase ASCII"):
            contract.set_policy(Bytes3.from_bytes(b"inr"), arc4.String("*"), _make_policy())
        with pytest.raises(AssertionError, match="uppercase ASCII"):
            contract.set_policy(Bytes3.from_bytes(b"IN1"), arc4.String("*"), _make_policy())

        # Invalid action lengths
        with pytest.raises(AssertionError, match="empty"):
            contract.set_policy(inr, arc4.String(""), _make_policy())
        with pytest.raises(AssertionError, match="too long"):
            contract.set_policy(inr, arc4.String("x" * 65), _make_policy())

        # Invalid TTL and amount bounds
        with pytest.raises(AssertionError, match="max_ttl_secs"):
            contract.set_policy(inr, arc4.String("*"), _make_policy(max_ttl_secs=0))
        with pytest.raises(AssertionError, match="max_amount_minor"):
            contract.set_policy(
                inr,
                arc4.String("*"),
                _make_policy(min_amount_minor=500, max_amount_minor=499),
            )

        # Missing policy fails
        with pytest.raises(AssertionError, match="policy not found"):
            contract.get_policy(inr, arc4.String("unlock"))

        # Wildcard policy applies when exact absent
        wild = _make_policy(min_amount_minor=100, max_amount_minor=0, enabled=True)
        contract.set_policy(inr, arc4.String("*"), wild)
        resolved = contract.get_policy(inr, arc4.String("unlock"))
        assert resolved.bytes == wild.bytes

        # Exact disabled policy overrides wildcard (no fallback!)
        exact_disabled = _make_policy(min_amount_minor=1000, max_amount_minor=5000, enabled=False)
        contract.set_policy(inr, arc4.String("mint"), exact_disabled)
        mint_policy = contract.get_policy(inr, arc4.String("mint"))
        assert mint_policy.enabled == arc4.Bool(False)
        assert mint_policy.min_amount_minor == arc4.UInt64(1000)

        # Verify raw policy box key format `b"p:" + currency[3] + sha256(action)[32]`
        expected_key = Bytes(POLICY_BOX_PREFIX) + Bytes(b"INR") + Bytes(hashlib.sha256(b"mint").digest())
        raw = ctx.ledger.get_box(contract, expected_key)
        assert raw == exact_disabled.bytes


def test_withdraw_excess_mbr_guards_and_inner_payment() -> None:
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        stranger = ctx.any.account()
        treasury = ctx.any.account()
        contract = AlgoPayOracleV2()
        contract.create()
        app_account = ctx.ledger.get_app(contract).address

        # Set app balance to min_balance + SAFETY_BUFFER_MICROALGO + 250_000
        min_bal = 100_000
        excess = 250_000
        ctx.ledger.update_account(
            app_account,
            balance=min_bal + SAFETY_BUFFER_MICROALGO + excess,
            min_balance=min_bal,
        )

        app = ctx.ledger.get_app(contract)
        # Non-admin rejected
        with ctx.txn.create_group([ctx.any.txn.application_call(app_id=app, sender=stranger)]):
            with pytest.raises(AssertionError, match="only admin"):
                contract.withdraw_excess_mbr(arc4.Address(treasury), arc4.UInt64(1))

        # Zero amount and zero receiver rejected
        with pytest.raises(AssertionError, match="positive"):
            contract.withdraw_excess_mbr(arc4.Address(treasury), arc4.UInt64(0))
        with pytest.raises(AssertionError, match="zero address"):
            contract.withdraw_excess_mbr(arc4.Address(b"\x00" * 32), arc4.UInt64(10))

        # Withdrawing 1 µALGO over excess rejected (preserves safety buffer)
        with pytest.raises(AssertionError, match="insufficient excess mbr"):
            contract.withdraw_excess_mbr(arc4.Address(treasury), arc4.UInt64(excess + 1))

        # Withdrawing exact excess succeeds via fee=0 inner Payment
        contract.withdraw_excess_mbr(arc4.Address(treasury), arc4.UInt64(excess))
        last_itxn = ctx.txn.last_group.last_itxn.payment
        assert last_itxn.receiver == treasury
        assert last_itxn.amount == UInt64(excess)
        assert last_itxn.fee == UInt64(0)
        assert last_itxn.close_remainder_to.bytes == Bytes(b"\x00" * 32)
        assert last_itxn.rekey_to.bytes == Bytes(b"\x00" * 32)

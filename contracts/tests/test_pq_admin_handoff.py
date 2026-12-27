"""TDD rehearsal tests for native Falcon-1024 admin handoff & MainNet runbook."""

from __future__ import annotations

from pathlib import Path

import pytest
from algopy import OnCompleteAction, UInt64, arc4
from algopy_testing import algopy_testing_context

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
RUNBOOK_PATH = REPO_ROOT / "docs" / "runbooks" / "mainnet-pq-admin-migration.md"


def test_falcon_1024_admin_fee_calculation_v5() -> None:
    from scripts.verify_admin_rekey import (
        ED25519_MIN_FEE_MICROALGO,
        FALCON_1024_MIN_FEE_MICROALGO,
        assert_sufficient_admin_fee,
        calculate_admin_txn_fee,
    )

    assert ED25519_MIN_FEE_MICROALGO == 1_000
    assert FALCON_1024_MIN_FEE_MICROALGO == 3_000

    assert calculate_admin_txn_fee(is_falcon_admin=False, min_fee=1_000, op_up_count=0) == 1_000
    assert calculate_admin_txn_fee(is_falcon_admin=True, min_fee=1_000, op_up_count=0) == 3_000
    assert calculate_admin_txn_fee(is_falcon_admin=True, min_fee=1_000, op_up_count=2) == 5_000

    # Rejects 1,000 µALGO fee for native Falcon-1024 admin account (v5.0.0 rule)
    with pytest.raises(ValueError, match="3,000"):
        assert_sufficient_admin_fee(is_falcon_admin=True, fee_microalgo=1_000)

    # Accepts 3,000 µALGO for Falcon-1024 and 1,000 µALGO for Ed25519
    assert_sufficient_admin_fee(is_falcon_admin=True, fee_microalgo=3_000)
    assert_sufficient_admin_fee(is_falcon_admin=False, fee_microalgo=1_000)


def test_native_falcon_admin_handoff_pause_and_immutable_rehearsal() -> None:
    from scripts.verify_admin_rekey import rehearse_admin_action_fee
    from v2.AlgoPayOracleV2 import AlgoPayOracleV2

    with algopy_testing_context() as ctx:
        initial_admin = ctx.default_sender
        falcon_admin = ctx.any.account()

        contract = AlgoPayOracleV2()
        contract.create()
        app = ctx.ledger.get_app(contract)

        # Step 1: initial Ed25519 admin proposes native Falcon-1024 admin
        contract.propose_admin(arc4.Address(falcon_admin))
        assert contract.pending_admin.value == falcon_admin.bytes

        # Step 2: accept_admin with 1,000 µALGO fee fails v5.0.0 Falcon fee gate
        with pytest.raises(ValueError, match="3,000"):
            rehearse_admin_action_fee(
                is_falcon_admin=True,
                fee_microalgo=1_000,
                action_name="accept_admin",
            )

        # Step 3: accept_admin with 3,000 µALGO fee succeeds
        rehearse_admin_action_fee(
            is_falcon_admin=True,
            fee_microalgo=3_000,
            action_name="accept_admin",
        )
        with ctx.txn.create_group(
            [ctx.any.txn.application_call(app_id=app, sender=falcon_admin, fee=3_000)]
        ):
            contract.accept_admin()
        assert contract.admin_address.value == falcon_admin.bytes

        # Old Ed25519 admin is locked out
        with ctx.txn.create_group(
            [ctx.any.txn.application_call(app_id=app, sender=initial_admin, fee=1_000)]
        ):
            with pytest.raises(AssertionError, match="only admin"):
                contract.set_paused(arc4.Bool(True))

        # Step 4: rehearse set_paused(True) / set_paused(False) with 3,000 µALGO fee
        with pytest.raises(ValueError, match="3,000"):
            rehearse_admin_action_fee(
                is_falcon_admin=True,
                fee_microalgo=1_000,
                action_name="set_paused",
            )
        rehearse_admin_action_fee(
            is_falcon_admin=True,
            fee_microalgo=3_000,
            action_name="set_paused",
        )
        with ctx.txn.create_group(
            [ctx.any.txn.application_call(app_id=app, sender=falcon_admin, fee=3_000)]
        ):
            contract.set_paused(arc4.Bool(True))
        assert contract.is_paused() == arc4.Bool(True)

        with ctx.txn.create_group(
            [ctx.any.txn.application_call(app_id=app, sender=falcon_admin, fee=3_000)]
        ):
            contract.set_paused(arc4.Bool(False))
        assert contract.is_paused() == arc4.Bool(False)

        # Step 5: lock_immutable() permanently blocks update_application and delete_application
        with ctx.txn.create_group(
            [ctx.any.txn.application_call(app_id=app, sender=falcon_admin, fee=3_000)]
        ):
            contract.set_paused(arc4.Bool(True))
        with ctx.txn.create_group(
            [ctx.any.txn.application_call(app_id=app, sender=falcon_admin, fee=3_000)]
        ):
            contract.lock_immutable()
        assert contract.is_immutable() == arc4.Bool(True)
        assert contract.immutable.value == UInt64(1)

        with ctx.txn.create_group(
            [
                ctx.any.txn.application_call(
                    app_id=app,
                    sender=falcon_admin,
                    fee=3_000,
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
                    sender=falcon_admin,
                    fee=3_000,
                    on_completion=OnCompleteAction.DeleteApplication,
                )
            ]
        ):
            with pytest.raises(AssertionError, match="immutable"):
                contract.delete_application()


def test_mainnet_pq_admin_runbook_contents() -> None:
    assert RUNBOOK_PATH.exists(), f"missing runbook: {RUNBOOK_PATH}"
    text = RUNBOOK_PATH.read_text(encoding="utf-8")
    for required in (
        "3,000",
        "428,000",
        "259200",
        "min_lock_retention_secs",
        "propose_admin",
        "accept_admin",
        "set_paused",
        "lock_immutable",
        "add_bls_oracle",
        "Trail of Bits",
    ):
        assert required in text, f"runbook missing required guidance: {required}"

"""Native Falcon-1024 admin handoff fee validator & TestNet/LocalNet inspection script.

Enforces Algorand v5.0.0 PQ fee rules:
- Standard Ed25519 outer transaction minimum fee: 1,000 µALGO
- Native Falcon-1024 (`pqsig`) outer transaction minimum fee: 3,000 µALGO
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from typing import Any

ED25519_MIN_FEE_MICROALGO = 1_000
FALCON_1024_MIN_FEE_MICROALGO = 3_000


def calculate_admin_txn_fee(
    *,
    is_falcon_admin: bool,
    min_fee: int = ED25519_MIN_FEE_MICROALGO,
    op_up_count: int = 0,
) -> int:
    """Compute exact outer transaction fee (µALGO) for an admin governance call."""
    if min_fee < 0:
        raise ValueError("min_fee must be non-negative")
    if op_up_count < 0:
        raise ValueError("op_up_count must be non-negative")
    sender_base = (
        max(min_fee, FALCON_1024_MIN_FEE_MICROALGO)
        if is_falcon_admin
        else max(min_fee, ED25519_MIN_FEE_MICROALGO)
    )
    return sender_base + (op_up_count * max(min_fee, ED25519_MIN_FEE_MICROALGO))


def assert_sufficient_admin_fee(
    *,
    is_falcon_admin: bool,
    fee_microalgo: int,
    min_fee: int = ED25519_MIN_FEE_MICROALGO,
    op_up_count: int = 0,
) -> None:
    """Fail fast if a governance transaction fee violates Algorand v5.0.0 rules."""
    required = calculate_admin_txn_fee(
        is_falcon_admin=is_falcon_admin,
        min_fee=min_fee,
        op_up_count=op_up_count,
    )
    if fee_microalgo < required:
        label = "native Falcon-1024" if is_falcon_admin else "Ed25519"
        raise ValueError(
            f"Insufficient fee for {label} admin txn: got {fee_microalgo:,} µALGO, "
            f"require at least {required:,} µALGO (Algorand v5.0.0 rule)."
        )


def rehearse_admin_action_fee(
    *,
    is_falcon_admin: bool,
    fee_microalgo: int,
    action_name: str,
    op_up_count: int = 0,
) -> int:
    """Validate outer fee before submitting or simulating a governance action."""
    if not action_name.strip():
        raise ValueError("action_name must be non-empty")
    assert_sufficient_admin_fee(
        is_falcon_admin=is_falcon_admin,
        fee_microalgo=fee_microalgo,
        op_up_count=op_up_count,
    )
    return calculate_admin_txn_fee(
        is_falcon_admin=is_falcon_admin,
        op_up_count=op_up_count,
    )


def _decode_global_state(app_info: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    params = app_info.get("params", {})
    for entry in params.get("global-state", []):
        key = base64.b64decode(entry["key"]).decode("utf-8", errors="replace")
        val = entry.get("value", {})
        if val.get("type") == 2:
            out[key] = int(val.get("uint", 0))
        else:
            out[key] = val.get("bytes", "")
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify AlgoPayOracleV2 admin handoff state and v5.0.0 Falcon-1024 fee requirements."
    )
    parser.add_argument("--algod-url", default="https://testnet-api.4160.nodely.dev")
    parser.add_argument("--algod-token", default="")
    parser.add_argument("--app-id", type=int, required=True)
    parser.add_argument("--is-falcon-admin", action="store_true")
    parser.add_argument("--fee-microalgo", type=int, default=FALCON_1024_MIN_FEE_MICROALGO)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    required_fee = rehearse_admin_action_fee(
        is_falcon_admin=args.is_falcon_admin,
        fee_microalgo=args.fee_microalgo,
        action_name="verify_admin_rekey",
    )

    summary: dict[str, Any] = {
        "app_id": args.app_id,
        "is_falcon_admin": args.is_falcon_admin,
        "fee_microalgo": args.fee_microalgo,
        "required_min_fee_microalgo": required_fee,
        "dry_run": args.dry_run,
    }

    if not args.dry_run:
        from algosdk.v2client import algod

        client = algod.AlgodClient(args.algod_token, args.algod_url)
        info = client.application_info(args.app_id)
        summary["global_state"] = _decode_global_state(info)

    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

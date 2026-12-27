"""Automated read-only (+ optional funded) TestNet smoke tests for AlgoPayOracleV2.

Defaults hit live Nodely TestNet against deployed AlgoPayOracleV2 app `782200127`:
- `TESTNET_ALGOD_URL` (default: `https://testnet-api.4160.nodely.dev`)
- `TESTNET_INDEXER_URL` (default: `https://testnet-idx.4160.nodely.dev`)
- `TESTNET_APP_ID` (default: `782200127`)

Optional funded write/confirm/poll/verify path is disabled by default and guarded behind:
- `TESTNET_SMOKE_FUNDED=1`
- `TESTNET_FUNDED_MNEMONIC` (or `FEE_PAYER_MNEMONIC`) — never hardcoded or printed
- `TESTNET_FALCON_PRIVATE_KEY_B64` — never hardcoded or printed
- `TESTNET_FALCON_PUBLIC_KEY_B64`
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import shutil
import struct
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from algosdk import account, logic, mnemonic, transaction
from algosdk.abi import ABIType, Contract
from algosdk.atomic_transaction_composer import (
    AccountTransactionSigner,
    AtomicTransactionComposer,
    TransactionWithSigner,
)
from algosdk.transaction import wait_for_confirmation
from algosdk.v2client import algod, indexer

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = CONTRACTS_ROOT.parent
ARC56_PATH = CONTRACTS_ROOT / "v2" / "AlgoPayOracleV2.arc56.json"

DEFAULT_ALGOD_URL = "https://testnet-api.4160.nodely.dev"
DEFAULT_INDEXER_URL = "https://testnet-idx.4160.nodely.dev"
DEFAULT_APP_ID = 782200127

SCHEME_FALCON1024 = 2
ORACLE_ACTIVE = 1
FALCON1024_PUBKEY_BYTES = 1_793
FALCON1024_MAX_SIG_BYTES = 1_423
BLS_SCHEME_MASK_BIT = 0x04
FALCON_SCHEME_MASK_BIT = 0x02

BOX_BASE_MBR = 2_500
BOX_BYTE_MBR = 400
APP_BASE_MBR = 100_000
FALCON_ORACLE_MBR = 742_900
POLICY_MBR = 34_100
LOCK_MBR = 19_300
EXPECTED_CORE_MBR = APP_BASE_MBR + FALCON_ORACLE_MBR + POLICY_MBR  # 877,000 µALGO
SAFETY_BUFFER_MICROALGO = 100_000
VERIFY_FALCON_FLAT_FEE = 5_000

APC2_DOMAIN = b"AlgoPay:APC2:"
KEY_ID_DOMAIN = b"AlgoPay:Key:"
PAYMENT_VERIFIED_V2_SIG = (
    "PaymentVerifiedV2(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)"
)
PAYMENT_VERIFIED_V2_PREFIX = hashlib.new(
    "sha512_256", PAYMENT_VERIFIED_V2_SIG.encode("ascii")
).digest()[:4]
PAYMENT_VERIFIED_V2_ABI = ABIType.from_string(
    "(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)"
)


def _algod_url() -> str:
    return os.getenv("TESTNET_ALGOD_URL", DEFAULT_ALGOD_URL).rstrip("/")


def _indexer_url() -> str:
    return os.getenv("TESTNET_INDEXER_URL", DEFAULT_INDEXER_URL).rstrip("/")


def _app_id() -> int:
    return int(os.getenv("TESTNET_APP_ID", str(DEFAULT_APP_ID)))


def _get_json(url: str, timeout: float = 15.0) -> dict[str, Any]:
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read())


def _decode_global_state(params: dict[str, Any]) -> dict[str, int | bytes]:
    state: dict[str, int | bytes] = {}
    for entry in params.get("global-state", []):
        key = base64.b64decode(entry["key"]).decode("utf-8", errors="replace")
        val = entry["value"]
        if val["type"] == 2:
            state[key] = int(val["uint"])
        else:
            state[key] = base64.b64decode(val["bytes"])
    return state


def _fetch_all_boxes(algod_base: str, app_id: int) -> list[tuple[bytes, bytes]]:
    listing = _get_json(f"{algod_base}/v2/applications/{app_id}/boxes")
    out: list[tuple[bytes, bytes]] = []
    for box_meta in listing.get("boxes", []):
        name_b64 = box_meta["name"]
        raw_name = base64.b64decode(name_b64)
        encoded = "b64:" + urllib.parse.quote(name_b64, safe="")
        box_val = _get_json(f"{algod_base}/v2/applications/{app_id}/box?name={encoded}")
        raw_val = base64.b64decode(box_val["value"])
        out.append((raw_name, raw_val))
    return out


def _compute_key_id(scheme_id: int, pubkey: bytes) -> bytes:
    return hashlib.new("sha512_256", KEY_ID_DOMAIN + bytes([scheme_id]) + pubkey).digest()


def _build_apc2_digest(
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
        APC2_DOMAIN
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


def _decode_payment_verified_v2_log(logs: list[str]) -> dict[str, Any]:
    for raw_b64 in logs:
        raw = base64.b64decode(raw_b64)
        if len(raw) >= 4 and raw[:4] == PAYMENT_VERIFIED_V2_PREFIX:
            decoded = PAYMENT_VERIFIED_V2_ABI.decode(raw[4:])
            return {
                "canonical_id": decoded[0],
                "action": decoded[1],
                "currency": bytes(decoded[2]),
                "amount_minor": int(decoded[3]),
                "timestamp": int(decoded[4]),
                "expires_at": int(decoded[5]),
                "scheme_id": int(decoded[6]),
                "oracle_key_id": bytes(decoded[7]),
                "metadata_hash": bytes(decoded[8]),
                "signer_bitmask": int(decoded[9]),
            }
    raise AssertionError("ARC-28 PaymentVerifiedV2 event log not found")


def _falcon_sign_compressed(private_key_b64: str, digest: bytes) -> bytes:
    node_bin = shutil.which("node")
    if node_bin is None:
        pytest.fail("Node.js required when TESTNET_SMOKE_FUNDED=1")
    override = os.getenv("FALCON_NODE_MODULE")
    local_mod = REPO_ROOT / "node_modules" / "falcon-1024"
    module_ref = override or (str(local_mod) if local_mod.exists() else "falcon-1024")
    script = (
        "import { createRequire } from 'node:module';"
        "import { readFileSync } from 'node:fs';"
        "const req = createRequire(import.meta.url);"
        "const input = JSON.parse(readFileSync(0, 'utf8'));"
        "const falcon = req(input.moduleRef);"
        "const sk = Buffer.from(input.privateKeyB64, 'base64');"
        "const msg = Buffer.from(input.digestB64, 'base64');"
        "const sig = falcon.signCompressed(sk, msg);"
        "process.stdout.write(JSON.stringify({ signatureB64: Buffer.from(sig).toString('base64') }));"
    )
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        input=json.dumps(
            {
                "moduleRef": module_ref,
                "privateKeyB64": private_key_b64,
                "digestB64": base64.b64encode(digest).decode("ascii"),
            }
        ),
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"falcon-1024 signing helper failed: {proc.stderr.strip()}")
    sig = base64.b64decode(json.loads(proc.stdout)["signatureB64"])
    assert 0 < len(sig) <= FALCON1024_MAX_SIG_BYTES
    return sig


def _load_arc4_contract() -> Contract:
    arc56 = json.loads(ARC56_PATH.read_text(encoding="utf-8"))
    arc4_spec = {
        "name": arc56["name"],
        "methods": [
            {"name": m["name"], "args": m["args"], "returns": m["returns"]}
            for m in arc56["methods"]
        ],
    }
    return Contract.from_json(json.dumps(arc4_spec))


def test_testnet_app_global_state_and_schema() -> None:
    app_id = _app_id()
    algod_app = _get_json(f"{_algod_url()}/v2/applications/{app_id}")
    params = algod_app["params"]

    assert params["global-state-schema"] == {"num-uint": 8, "num-byte-slice": 2}
    assert params["local-state-schema"] == {"num-uint": 0, "num-byte-slice": 0}

    state = _decode_global_state(params)
    assert state["paused"] == 0
    assert state["immutable"] == 0
    assert int(state["active_oracle_count"]) >= 1
    assert int(state["oracle_count"]) >= int(state["active_oracle_count"])
    assert state["quorum_threshold"] == 0
    assert state["active_bls_count"] == 0

    # Confirm Indexer agrees on app schema and liveness.
    idx_resp = _get_json(f"{_indexer_url()}/v2/applications/{app_id}")
    idx_params = idx_resp["application"]["params"]
    assert idx_params["global-state-schema"] == {"num-uint": 8, "num-byte-slice": 2}
    assert idx_params["local-state-schema"] == {"num-uint": 0, "num-byte-slice": 0}


def test_testnet_live_boxes_falcon_oracle_and_inr_policy() -> None:
    app_id = _app_id()
    boxes = _fetch_all_boxes(_algod_url(), app_id)
    assert len(boxes) >= 2

    falcon_oracle_found = False
    for name, val in boxes:
        if name.startswith(b"o:") and len(name) == 34:
            key_id = name[2:]
            scheme_id, status, _bls_idx, _added, _revoked, pk_off, pk_len = struct.unpack(
                ">BBHQQHH", val[:24]
            )
            if scheme_id == SCHEME_FALCON1024:
                assert status == ORACLE_ACTIVE
                assert pk_off == 22
                assert pk_len == FALCON1024_PUBKEY_BYTES
                assert len(val) == 24 + FALCON1024_PUBKEY_BYTES
                pubkey = val[24:]
                assert _compute_key_id(SCHEME_FALCON1024, pubkey) == key_id
                falcon_oracle_found = True

    assert falcon_oracle_found, f"No active Falcon-1024 oracle box found on app {app_id}"

    expected_policy_key = b"p:" + b"INR" + hashlib.sha256(b"*").digest()
    policy_map = dict(boxes)
    assert expected_policy_key in policy_map, f"Missing INR/* wildcard policy box on app {app_id}"

    raw_policy = policy_map[expected_policy_key]
    assert len(raw_policy) == 42
    (
        min_amount_minor,
        max_amount_minor,
        max_ttl_secs,
        _min_lock_retention_secs,
        allowed_scheme_mask,
        _hybrid_threshold_minor,
        enabled_byte,
    ) = struct.unpack(">QQQQBQB", raw_policy)

    assert enabled_byte == 0x80, f"INR/* policy is not enabled (byte={enabled_byte:#x})"
    assert (allowed_scheme_mask & BLS_SCHEME_MASK_BIT) == 0, (
        f"BLS bit 0x04 must be excluded on live INR/* policy (mask={allowed_scheme_mask})"
    )
    assert (allowed_scheme_mask & FALCON_SCHEME_MASK_BIT) != 0, (
        f"Falcon-1024 bit 0x02 must be enabled on live INR/* policy (mask={allowed_scheme_mask})"
    )
    assert max_ttl_secs > 0
    if max_amount_minor != 0:
        assert max_amount_minor >= min_amount_minor


def test_testnet_app_mbr_math() -> None:
    app_id = _app_id()
    app_addr = logic.get_application_address(app_id)
    acct = _get_json(f"{_algod_url()}/v2/accounts/{app_addr}")
    boxes = _fetch_all_boxes(_algod_url(), app_id)

    computed_boxes_mbr = sum(
        BOX_BASE_MBR + BOX_BYTE_MBR * (len(name) + len(val)) for name, val in boxes
    )
    expected_min_balance = APP_BASE_MBR + computed_boxes_mbr

    assert acct["min-balance"] == expected_min_balance
    assert acct["min-balance"] >= EXPECTED_CORE_MBR
    assert acct["amount"] >= acct["min-balance"]

    # Check exact base breakdown (0.1 base + 0.7429 Falcon + 0.0341 policy = 0.8770 ALGO)
    if len(boxes) == 2:
        assert acct["min-balance"] == EXPECTED_CORE_MBR
    else:
        non_lock_boxes = [(n, v) for n, v in boxes if not n.startswith(b"r:")]
        lock_boxes = [(n, v) for n, v in boxes if n.startswith(b"r:")]
        assert len(non_lock_boxes) == 2
        for name, val in lock_boxes:
            assert BOX_BASE_MBR + BOX_BYTE_MBR * (len(name) + len(val)) == LOCK_MBR
        assert acct["min-balance"] == EXPECTED_CORE_MBR + len(lock_boxes) * LOCK_MBR


def test_testnet_funded_verify_and_indexer_event() -> None:
    """Optional live write/confirm/poll/verify path guarded by TESTNET_SMOKE_FUNDED=1."""
    if os.getenv("TESTNET_SMOKE_FUNDED") != "1":
        pytest.skip("Set TESTNET_SMOKE_FUNDED=1 with env creds to run funded TestNet verify")

    payer_mnemonic = os.getenv("TESTNET_FUNDED_MNEMONIC") or os.getenv("FEE_PAYER_MNEMONIC")
    falcon_sk_b64 = os.getenv("TESTNET_FALCON_PRIVATE_KEY_B64")
    falcon_pk_b64 = os.getenv("TESTNET_FALCON_PUBLIC_KEY_B64")
    missing = [
        name
        for name, val in (
            ("TESTNET_FUNDED_MNEMONIC/FEE_PAYER_MNEMONIC", payer_mnemonic),
            ("TESTNET_FALCON_PRIVATE_KEY_B64", falcon_sk_b64),
            ("TESTNET_FALCON_PUBLIC_KEY_B64", falcon_pk_b64),
        )
        if not val
    ]
    if missing:
        pytest.fail(f"TESTNET_SMOKE_FUNDED=1 requires env vars: {', '.join(missing)}")

    assert payer_mnemonic is not None
    assert falcon_sk_b64 is not None
    assert falcon_pk_b64 is not None

    app_id = _app_id()
    app_addr = logic.get_application_address(app_id)
    algod_client = algod.AlgodClient("", _algod_url())
    indexer_client = indexer.IndexerClient("", _indexer_url())
    contract = _load_arc4_contract()

    payer_sk = mnemonic.to_private_key(payer_mnemonic)
    payer_addr = account.address_from_private_key(payer_sk)
    signer = AccountTransactionSigner(payer_sk)

    falcon_pk = base64.b64decode(falcon_pk_b64)
    assert len(falcon_pk) == FALCON1024_PUBKEY_BYTES
    oracle_key_id = _compute_key_id(SCHEME_FALCON1024, falcon_pk)

    sp = algod_client.suggested_params()
    genesis_hash = base64.b64decode(sp.gh)
    now_ts = int(time.time())
    exp_ts = now_ts + 300
    canonical_id = f"smoke:{now_ts}:{secrets.token_hex(4)}"
    action = "smoke"
    currency = b"INR"
    amount_minor = 100
    metadata_hash = hashlib.sha256(b'{"source":"testnet-smoke"}').digest()

    digest = _build_apc2_digest(
        genesis_hash=genesis_hash,
        app_id=app_id,
        scheme_id=SCHEME_FALCON1024,
        canonical_id=canonical_id.encode("utf-8"),
        action=action.encode("utf-8"),
        currency=currency,
        amount_minor=amount_minor,
        timestamp=now_ts,
        expires_at=exp_ts,
        metadata_hash=metadata_hash,
    )
    fal_sig = _falcon_sign_compressed(falcon_sk_b64, digest)

    acct = algod_client.account_info(app_addr)
    atc = AtomicTransactionComposer()
    if acct["amount"] - acct["min-balance"] < LOCK_MBR + SAFETY_BUFFER_MICROALGO:
        mbr_pay = transaction.PaymentTxn(
            sender=payer_addr,
            sp=sp,
            receiver=app_addr,
            amt=LOCK_MBR,
            close_remainder_to=None,
            rekey_to=None,
        )
        atc.add_transaction(TransactionWithSigner(mbr_pay, signer))

    verify_sp = algod_client.suggested_params()
    verify_sp.flat_fee = True
    verify_sp.fee = VERIFY_FALCON_FLAT_FEE

    boxes = [
        (app_id, b"o:" + oracle_key_id),
        (app_id, b"p:" + currency + hashlib.sha256(action.encode("utf-8")).digest()),
        (app_id, b"p:" + currency + hashlib.sha256(b"*").digest()),
        (app_id, b"r:" + hashlib.sha256(canonical_id.encode("utf-8")).digest()),
    ]
    atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("verify_payment"),
        sender=payer_addr,
        sp=verify_sp,
        signer=signer,
        method_args=[
            canonical_id,
            action,
            currency,
            amount_minor,
            now_ts,
            exp_ts,
            metadata_hash,
            oracle_key_id,
            fal_sig,
        ],
        boxes=boxes,
    )
    result = atc.execute(algod_client, 6)
    verify_txid = result.tx_ids[-1]
    wait_for_confirmation(algod_client, verify_txid, 6)

    # Event-driven round polling against Indexer (no fixed sleep).
    idx_txn: dict[str, Any] | None = None
    for _ in range(12):
        try:
            resp = indexer_client.transaction(verify_txid)
            if isinstance(resp, dict) and "transaction" in resp:
                idx_txn = resp["transaction"]
                break
        except Exception:
            pass
        last_round = algod_client.status()["last-round"]
        algod_client.status_after_block(last_round + 1)

    assert idx_txn is not None, f"Indexer did not index tx {verify_txid} within 12 rounds"
    evt = _decode_payment_verified_v2_log(idx_txn.get("logs", []))
    assert evt == {
        "canonical_id": canonical_id,
        "action": action,
        "currency": currency,
        "amount_minor": amount_minor,
        "timestamp": now_ts,
        "expires_at": exp_ts,
        "scheme_id": SCHEME_FALCON1024,
        "oracle_key_id": oracle_key_id,
        "metadata_hash": metadata_hash,
        "signer_bitmask": 0,
    }

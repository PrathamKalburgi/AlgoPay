"""LocalNet end-to-end tests for AlgoPayOracleV2 using real unmocked `falcon_verify`.

Uses compiled artifacts from `contracts/v2/`:
- `AlgoPayOracleV2.approval.bin`
- `AlgoPayOracleV2.clear.bin`
- `AlgoPayOracleV2.arc56.json`

Environment variables (all optional):
- `ALGOD_URL` (default: `http://localhost:4001`)
- `ALGOD_TOKEN` (default: LocalNet `"a" * 64`)
- `INDEXER_URL` (default: `http://localhost:8980`)
- `INDEXER_TOKEN` (default: `""`)
- `KMD_URL` (default: `http://localhost:4002`)
- `KMD_TOKEN` (default: LocalNet `"a" * 64`)
- `KMD_WALLET_NAME` (default: `unencrypted-default-wallet`)
- `KMD_WALLET_PASSWORD` (default: `""`)
- `LOCALNET_FUNDED_MNEMONIC` (optional override for LocalNet deployer/payer; never printed)
- `FALCON_NODE_MODULE` (optional path to `falcon-1024` npm package)

Skips cleanly when LocalNet is unavailable (e.g., Windows host without Docker).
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
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from algosdk import account, kmd, logic, mnemonic, transaction
from algosdk.abi import ABIType, Contract
from algosdk.atomic_transaction_composer import (
    AccountTransactionSigner,
    AtomicTransactionComposer,
)
from algosdk.transaction import OnComplete, StateSchema, wait_for_confirmation
from algosdk.v2client import algod, indexer

pytestmark = pytest.mark.localnet

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = CONTRACTS_ROOT.parent
V2_DIR = CONTRACTS_ROOT / "v2"
APPROVAL_BIN = V2_DIR / "AlgoPayOracleV2.approval.bin"
CLEAR_BIN = V2_DIR / "AlgoPayOracleV2.clear.bin"
ARC56_PATH = V2_DIR / "AlgoPayOracleV2.arc56.json"

DEFAULT_ALGOD_URL = "http://localhost:4001"
DEFAULT_ALGOD_TOKEN = "a" * 64
DEFAULT_INDEXER_URL = "http://localhost:8980"
DEFAULT_INDEXER_TOKEN = ""
DEFAULT_KMD_URL = "http://localhost:4002"
DEFAULT_KMD_TOKEN = "a" * 64
DEFAULT_KMD_WALLET = "unencrypted-default-wallet"

SCHEME_FALCON1024 = 2
ORACLE_ACTIVE = 1
FALCON1024_PUBKEY_BYTES = 1_793
FALCON1024_MAX_SIG_BYTES = 1_423
POLICY_MASK_FALCON_AND_HYBRID = 0x02 | 0x08  # 10 (explicitly excludes BLS bit 0x04)

APP_BASE_MBR = 100_000
FALCON_ORACLE_MBR = 742_900
POLICY_MBR = 34_100
LOCK_MBR = 19_300
SAFETY_BUFFER_MICROALGO = 100_000

GRACE_BUFFER_SECS = 60
VERIFY_FALCON_FLAT_FEE = 5_000  # 1,000 outer + up to 4,000 GroupCredit op-up pool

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
    return os.getenv("ALGOD_URL", DEFAULT_ALGOD_URL).rstrip("/")


def _algod_token() -> str:
    return os.getenv("ALGOD_TOKEN", DEFAULT_ALGOD_TOKEN)


def _indexer_url() -> str:
    return os.getenv("INDEXER_URL", DEFAULT_INDEXER_URL).rstrip("/")


def _indexer_token() -> str:
    return os.getenv("INDEXER_TOKEN", DEFAULT_INDEXER_TOKEN)


def _is_algod_reachable(url: str, token: str, timeout: float = 1.5) -> bool:
    req = urllib.request.Request(
        f"{url}/v2/status",
        headers={"X-Algo-API-Token": token} if token else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


def _require_localnet() -> tuple[algod.AlgodClient, indexer.IndexerClient]:
    a_url = _algod_url()
    a_tok = _algod_token()
    if not _is_algod_reachable(a_url, a_tok):
        pytest.skip(f"LocalNet algod not reachable at {a_url}")
    algod_client = algod.AlgodClient(a_tok, a_url)
    indexer_client = indexer.IndexerClient(_indexer_token(), _indexer_url())
    return algod_client, indexer_client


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


def _resolve_falcon_node_module() -> str:
    override = os.getenv("FALCON_NODE_MODULE")
    if override:
        return override
    local_mod = REPO_ROOT / "node_modules" / "falcon-1024"
    if local_mod.exists():
        return str(local_mod)
    return "falcon-1024"


def _run_falcon_node(payload: dict[str, Any]) -> dict[str, Any]:
    """Run real `falcon-1024` WASM/C backend via Node stdin JSON (never CLI secret args)."""
    node_bin = shutil.which("node")
    if node_bin is None:
        pytest.skip("Node.js not available for real Falcon-1024 keygen/signing")
    module_ref = _resolve_falcon_node_module()
    script = (
        "import { createRequire } from 'node:module';"
        "import { readFileSync } from 'node:fs';"
        "const req = createRequire(import.meta.url);"
        "const input = JSON.parse(readFileSync(0, 'utf8'));"
        "const falcon = req(input.moduleRef);"
        "if (input.op === 'keygen') {"
        "  const kp = falcon.generateKey();"
        "  process.stdout.write(JSON.stringify({"
        "    publicKeyB64: Buffer.from(kp.publicKey).toString('base64'),"
        "    privateKeyB64: Buffer.from(kp.privateKey).toString('base64'),"
        "  }));"
        "} else if (input.op === 'sign') {"
        "  const sk = Buffer.from(input.privateKeyB64, 'base64');"
        "  const msg = Buffer.from(input.digestB64, 'base64');"
        "  const sig = falcon.signCompressed(sk, msg);"
        "  process.stdout.write(JSON.stringify({"
        "    signatureB64: Buffer.from(sig).toString('base64'),"
        "  }));"
        "} else { throw new Error('unknown op'); }"
    )
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        input=json.dumps({**payload, "moduleRef": module_ref}),
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"falcon-1024 Node helper failed: {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def _falcon_generate_keypair() -> tuple[bytes, bytes]:
    res = _run_falcon_node({"op": "keygen"})
    pk = base64.b64decode(res["publicKeyB64"])
    sk = base64.b64decode(res["privateKeyB64"])
    assert len(pk) == FALCON1024_PUBKEY_BYTES
    return pk, sk


def _falcon_sign_compressed(private_key: bytes, digest: bytes) -> bytes:
    assert len(digest) == 32
    res = _run_falcon_node(
        {
            "op": "sign",
            "privateKeyB64": base64.b64encode(private_key).decode("ascii"),
            "digestB64": base64.b64encode(digest).decode("ascii"),
        }
    )
    sig = base64.b64decode(res["signatureB64"])
    assert 0 < len(sig) <= FALCON1024_MAX_SIG_BYTES
    return sig


def _get_localnet_signer(algod_client: algod.AlgodClient) -> tuple[str, AccountTransactionSigner]:
    env_mn = os.getenv("LOCALNET_FUNDED_MNEMONIC")
    if env_mn:
        sk = mnemonic.to_private_key(env_mn)
        return account.address_from_private_key(sk), AccountTransactionSigner(sk)

    kmd_url = os.getenv("KMD_URL", DEFAULT_KMD_URL).rstrip("/")
    kmd_tok = os.getenv("KMD_TOKEN", DEFAULT_KMD_TOKEN)
    wallet_name = os.getenv("KMD_WALLET_NAME", DEFAULT_KMD_WALLET)
    wallet_pw = os.getenv("KMD_WALLET_PASSWORD", "")

    kmd_client = kmd.KMDClient(kmd_tok, kmd_url)
    wallets = kmd_client.list_wallets()
    wallet_id = next((w["id"] for w in wallets if w["name"] == wallet_name), None)
    if wallet_id is None:
        pytest.skip(f"LocalNet KMD wallet {wallet_name!r} not found")

    handle = kmd_client.init_wallet_handle(wallet_id, wallet_pw)
    try:
        addresses = kmd_client.list_keys(handle)
        funded_addr = None
        for addr in addresses:
            info = algod_client.account_info(addr)
            if info.get("amount", 0) >= 10_000_000:
                funded_addr = addr
                break
        if funded_addr is None:
            pytest.skip("No funded account (>= 10 ALGO) in LocalNet KMD wallet")
        sk = kmd_client.export_key(handle, wallet_pw, funded_addr)
        return funded_addr, AccountTransactionSigner(sk)
    finally:
        kmd_client.release_wallet_handle(handle)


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


def _wait_indexer_txn(
    algod_client: algod.AlgodClient,
    indexer_client: indexer.IndexerClient,
    txid: str,
    max_rounds: int = 8,
) -> dict[str, Any] | None:
    """Poll Indexer bounded by algod rounds (zero blind fixed sleep)."""
    for _ in range(max_rounds):
        try:
            resp = indexer_client.transaction(txid)
            if isinstance(resp, dict) and "transaction" in resp:
                return resp["transaction"]
        except Exception:
            pass
        status = algod_client.status()
        algod_client.status_after_block(status["last-round"] + 1)
    return None


def _deploy_fresh_app(
    algod_client: algod.AlgodClient,
    contract: Contract,
    sender: str,
    signer: AccountTransactionSigner,
) -> tuple[int, str]:
    approval = APPROVAL_BIN.read_bytes()
    clear = CLEAR_BIN.read_bytes()
    sp = algod_client.suggested_params()
    atc = AtomicTransactionComposer()
    atc.add_method_call(
        app_id=0,
        method=contract.get_method_by_name("create"),
        sender=sender,
        sp=sp,
        signer=signer,
        on_complete=OnComplete.NoOpOC,
        approval_program=approval,
        clear_program=clear,
        global_schema=StateSchema(num_uints=8, num_byte_slices=2),
        local_schema=StateSchema(num_uints=0, num_byte_slices=0),
    )
    res = atc.execute(algod_client, 4)
    txn_info = algod_client.pending_transaction_info(res.tx_ids[0])
    app_id = int(txn_info["application-index"])
    return app_id, logic.get_application_address(app_id)


def _latest_block_timestamp(algod_client: algod.AlgodClient) -> int:
    last_round = algod_client.status()["last-round"]
    block = algod_client.block_info(last_round)
    return int(block["block"]["ts"])


def test_falcon_1024_e2e_verify_replay_lock_and_mbr_localnet() -> None:
    """Deploy AlgoPayOracleV2 on LocalNet and exercise real unmocked falcon_verify."""
    assert APPROVAL_BIN.exists(), f"missing compiled approval bytecode: {APPROVAL_BIN}"
    assert CLEAR_BIN.exists(), f"missing compiled clear bytecode: {CLEAR_BIN}"
    assert ARC56_PATH.exists(), f"missing ARC-56 spec: {ARC56_PATH}"

    algod_client, indexer_client = _require_localnet()
    contract = _load_arc4_contract()
    sender, signer = _get_localnet_signer(algod_client)
    fal_pk, fal_sk = _falcon_generate_keypair()

    # 1. Deploy fresh app (global schema {ints: 8, bytes: 2})
    app_id, app_addr = _deploy_fresh_app(algod_client, contract, sender, signer)
    sp = algod_client.suggested_params()
    genesis_hash = base64.b64decode(sp.gh)

    # 2. Fund MBR float (Falcon oracle + policy + replay lock + safety buffer)
    mbr_float = FALCON_ORACLE_MBR + POLICY_MBR + LOCK_MBR + SAFETY_BUFFER_MICROALGO
    pay_txn = transaction.PaymentTxn(sender, sp, app_addr, mbr_float)
    signed_pay = signer.sign_transactions([pay_txn], [0])[0]
    pay_txid = algod_client.send_transaction(signed_pay)
    wait_for_confirmation(algod_client, pay_txid, 4)

    acct_before_boxes = algod_client.account_info(app_addr)
    assert acct_before_boxes["min-balance"] == APP_BASE_MBR

    # 3. Register Falcon-1024 oracle (0x02, 1,793 B pubkey) & verify exact 742,900 µALGO MBR delta
    expected_key_id = _compute_key_id(SCHEME_FALCON1024, fal_pk)
    oracle_box_key = b"o:" + expected_key_id

    atc = AtomicTransactionComposer()
    atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("add_oracle"),
        sender=sender,
        sp=algod_client.suggested_params(),
        signer=signer,
        method_args=[SCHEME_FALCON1024, fal_pk],
        boxes=[(app_id, oracle_box_key)],
    )
    add_res = atc.execute(algod_client, 4)
    assert bytes(add_res.abi_results[0].return_value) == expected_key_id

    acct_after_oracle = algod_client.account_info(app_addr)
    assert acct_after_oracle["min-balance"] - acct_before_boxes["min-balance"] == FALCON_ORACLE_MBR

    # Verify on-chain MBR getters match constants
    mbr_atc = AtomicTransactionComposer()
    mbr_sp = algod_client.suggested_params()
    mbr_atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("get_oracle_mbr"),
        sender=sender,
        sp=mbr_sp,
        signer=signer,
        method_args=[SCHEME_FALCON1024],
    )
    mbr_atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("get_policy_mbr"),
        sender=sender,
        sp=mbr_sp,
        signer=signer,
    )
    mbr_atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("get_lock_mbr"),
        sender=sender,
        sp=mbr_sp,
        signer=signer,
    )
    sim = mbr_atc.simulate(algod_client)
    assert int(sim.abi_results[0].return_value) == FALCON_ORACLE_MBR
    assert int(sim.abi_results[1].return_value) == POLICY_MBR
    assert int(sim.abi_results[2].return_value) == LOCK_MBR

    # 4. Set wildcard INR/* policy with BLS bit (0x04) excluded: mask = 0x02 | 0x08 = 10
    wildcard_policy_key = b"p:" + b"INR" + hashlib.sha256(b"*").digest()
    assert (POLICY_MASK_FALCON_AND_HYBRID & 0x04) == 0
    assert POLICY_MASK_FALCON_AND_HYBRID == 10

    policy_tuple = [
        100,  # min_amount_minor
        100_000_000,  # max_amount_minor
        600,  # max_ttl_secs
        1,  # min_lock_retention_secs (short for LocalNet prune check)
        POLICY_MASK_FALCON_AND_HYBRID,  # allowed_scheme_mask = 10
        10_000_000,  # hybrid_threshold_minor
        True,  # enabled
    ]
    pol_atc = AtomicTransactionComposer()
    pol_atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("set_policy"),
        sender=sender,
        sp=algod_client.suggested_params(),
        signer=signer,
        method_args=[b"INR", "*", policy_tuple],
        boxes=[(app_id, wildcard_policy_key)],
    )
    pol_atc.execute(algod_client, 4)

    acct_after_policy = algod_client.account_info(app_addr)
    assert acct_after_policy["min-balance"] - acct_after_oracle["min-balance"] == POLICY_MBR

    # 5. Sign & submit real Falcon-1024 verify_payment
    now_ts = _latest_block_timestamp(algod_client)
    exp_ts = now_ts + 60  # safe headroom for Node signing + HTTP submit + confirm (max_ttl_secs=600)
    canonical_id = f"localnet:fal_{secrets.token_hex(6)}"
    action = "unlock"
    currency = b"INR"
    amount_minor = 10_050
    metadata_hash = hashlib.sha256(b'{"order":"localnet-e2e"}').digest()
    lock_hash = hashlib.sha256(canonical_id.encode("utf-8")).digest()
    lock_box_key = b"r:" + lock_hash
    action_policy_key = b"p:" + currency + hashlib.sha256(action.encode("utf-8")).digest()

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
    fal_sig = _falcon_sign_compressed(fal_sk, digest)

    verify_sp = algod_client.suggested_params()
    verify_sp.flat_fee = True
    verify_sp.fee = VERIFY_FALCON_FLAT_FEE

    verify_boxes = [
        (app_id, oracle_box_key),
        (app_id, action_policy_key),
        (app_id, wildcard_policy_key),
        (app_id, lock_box_key),
    ]
    verify_args = [
        canonical_id,
        action,
        currency,
        amount_minor,
        now_ts,
        exp_ts,
        metadata_hash,
        expected_key_id,
        fal_sig,
    ]
    v_atc = AtomicTransactionComposer()
    v_atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("verify_payment"),
        sender=sender,
        sp=verify_sp,
        signer=signer,
        method_args=verify_args,
        boxes=verify_boxes,
    )
    v_res = v_atc.execute(algod_client, 4)
    assert v_res.abi_results[0].return_value is True

    # 6. Decode ARC-28 PaymentVerifiedV2 log from confirmed txn (and Indexer if reachable)
    v_txid = v_res.tx_ids[0]
    pending = algod_client.pending_transaction_info(v_txid)
    evt = _decode_payment_verified_v2_log(pending.get("logs", []))
    assert evt == {
        "canonical_id": canonical_id,
        "action": action,
        "currency": currency,
        "amount_minor": amount_minor,
        "timestamp": now_ts,
        "expires_at": exp_ts,
        "scheme_id": SCHEME_FALCON1024,
        "oracle_key_id": expected_key_id,
        "metadata_hash": metadata_hash,
        "signer_bitmask": 0,
    }

    if _is_algod_reachable(_indexer_url(), _indexer_token()):
        idx_txn = _wait_indexer_txn(algod_client, indexer_client, v_txid)
        if idx_txn is not None:
            idx_evt = _decode_payment_verified_v2_log(idx_txn.get("logs", []))
            assert idx_evt == evt

    # 7. Verify per-payment replay-lock MBR delta is exact 19,300 µALGO
    acct_after_verify = algod_client.account_info(app_addr)
    assert acct_after_verify["min-balance"] - acct_after_policy["min-balance"] == LOCK_MBR
    lock_box = algod_client.application_box_by_name(app_id, lock_box_key)
    stored_prunable_after = struct.unpack(">Q", base64.b64decode(lock_box["value"]))[0]
    assert stored_prunable_after == exp_ts + GRACE_BUFFER_SECS

    # 8. Confirm duplicate canonical_id is rejected by replay lock
    dup_sp = algod_client.suggested_params()
    dup_sp.flat_fee = True
    dup_sp.fee = VERIFY_FALCON_FLAT_FEE
    dup_atc = AtomicTransactionComposer()
    dup_atc.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("verify_payment"),
        sender=sender,
        sp=dup_sp,
        signer=signer,
        method_args=verify_args,
        boxes=verify_boxes,
    )
    with pytest.raises(Exception, match="already processed"):
        dup_atc.execute(algod_client, 4)

    # 9. Verify replay lock cannot be pruned early, then reclaim exact 19,300 µALGO after expiry
    prune_early = AtomicTransactionComposer()
    prune_early.add_method_call(
        app_id=app_id,
        method=contract.get_method_by_name("prune_expired_locks"),
        sender=sender,
        sp=algod_client.suggested_params(),
        signer=signer,
        method_args=[[lock_hash]],
        boxes=[(app_id, lock_box_key)],
    )
    assert int(prune_early.execute(algod_client, 4).abi_results[0].return_value) == 0

    orig_offset = 0
    advanced = False
    try:
        offset_info = algod_client.get_timestamp_offset()
        orig_offset = int(offset_info.get("offset", 0))
        bump = (stored_prunable_after - _latest_block_timestamp(algod_client)) + 5
        if bump > 0:
            algod_client.set_timestamp_offset(orig_offset + bump)
            advanced = True
        # Submit a 0-ALGO self-payment to advance a block at the new dev timestamp.
        tick_txn = transaction.PaymentTxn(sender, algod_client.suggested_params(), sender, 0)
        tick_txid = algod_client.send_transaction(signer.sign_transactions([tick_txn], [0])[0])
        wait_for_confirmation(algod_client, tick_txid, 4)

        prune_atc = AtomicTransactionComposer()
        prune_atc.add_method_call(
            app_id=app_id,
            method=contract.get_method_by_name("prune_expired_locks"),
            sender=sender,
            sp=algod_client.suggested_params(),
            signer=signer,
            method_args=[[lock_hash]],
            boxes=[(app_id, lock_box_key)],
        )
        pruned_count = int(prune_atc.execute(algod_client, 4).abi_results[0].return_value)
        assert pruned_count == 1

        acct_after_prune = algod_client.account_info(app_addr)
        assert acct_after_verify["min-balance"] - acct_after_prune["min-balance"] == LOCK_MBR
        assert acct_after_prune["min-balance"] == (
            APP_BASE_MBR + FALCON_ORACLE_MBR + POLICY_MBR
        )
    finally:
        if advanced:
            algod_client.set_timestamp_offset(orig_offset)

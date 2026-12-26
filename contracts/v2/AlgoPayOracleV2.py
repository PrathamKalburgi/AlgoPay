"""AlgoPay Oracle v2.0 smart contract (APC-2, AVM v12+, ARC-56).

Fresh contract deployment leaving v1.1 `contracts/AlgoPayOracle.py` untouched.
Compile with:
    puyapy contracts/v2/AlgoPayOracleV2.py --target-avm-version 12 --out-dir contracts/v2
"""

from algopy import (
    ARC4Contract,
    Bytes,
    Global,
    GlobalState,
    TransactionType,
    Txn,
    UInt64,
    arc4,
    gtxn,
    itxn,
    op,
    subroutine,
    urange,
)

from .constants import (
    BLS_G2_PUBKEY_BYTES,
    CURRENCY_BYTES,
    ED25519_PUBKEY_BYTES,
    FALCON1024_PUBKEY_BYTES,
    HYBRID_PUBKEY_BYTES,
    LOCK_MBR_MICROALGO,
    MAX_ACTION_BYTES,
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
    WILDCARD_ACTION,
)
from .crypto import calc_oracle_mbr_bytes, compute_key_id
from .types import Bytes3, Bytes32, OracleRecord, PaymentPolicy


@subroutine
def validate_optional_mbr_payment() -> None:
    """If immediately preceded by a Payment to this app, guard rekey_to and close_remainder_to."""
    if Txn.group_index > UInt64(0):
        prev_idx = Txn.group_index - UInt64(1)
        prev = gtxn.Transaction(prev_idx)
        if prev.type == TransactionType.Payment:
            pay = gtxn.PaymentTransaction(prev_idx)
            if pay.receiver == Global.current_application_address:
                assert pay.rekey_to == Global.zero_address, "mbr payment rekey_to must be zero"
                assert (
                    pay.close_remainder_to == Global.zero_address
                ), "mbr payment close_remainder_to must be zero"


@subroutine
def _validate_currency(currency: Bytes) -> None:
    assert currency.length == UInt64(CURRENCY_BYTES), "currency must be 3 bytes"
    for i in urange(CURRENCY_BYTES):
        b = op.getbyte(currency, i)
        assert b >= UInt64(65) and b <= UInt64(90), "currency must be uppercase ASCII"


@subroutine
def _expected_pubkey_len(scheme_id: UInt64) -> UInt64:
    if scheme_id == UInt64(SCHEME_ED25519):
        return UInt64(ED25519_PUBKEY_BYTES)
    if scheme_id == UInt64(SCHEME_FALCON1024):
        return UInt64(FALCON1024_PUBKEY_BYTES)
    if scheme_id == UInt64(SCHEME_BLS_QUORUM):
        # Storage slot reserved for Phase 4 BLS12-381 G2 pubkeys; verification stays closed until Phase 4.
        return UInt64(BLS_G2_PUBKEY_BYTES)
    if scheme_id == UInt64(SCHEME_HYBRID):
        return UInt64(HYBRID_PUBKEY_BYTES)
    assert False, "unsupported scheme"


@subroutine
def _oracle_box_key(oracle_key_id: Bytes) -> Bytes:
    return Bytes(ORACLE_BOX_PREFIX) + oracle_key_id


@subroutine
def _policy_box_key(currency: Bytes, action: Bytes) -> Bytes:
    return Bytes(POLICY_BOX_PREFIX) + currency + op.sha256(action)


@subroutine
def _resolve_policy(currency: Bytes, action: Bytes) -> PaymentPolicy:
    """Resolve exact (currency, action) policy, falling back to '*' ONLY when exact is absent."""
    exact_key = _policy_box_key(currency, action)
    raw, exists = op.Box.get(exact_key)
    if exists:
        return PaymentPolicy.from_bytes(raw)

    wildcard_key = _policy_box_key(currency, Bytes(WILDCARD_ACTION))
    w_raw, w_exists = op.Box.get(wildcard_key)
    assert w_exists, "policy not found"
    return PaymentPolicy.from_bytes(w_raw)


class AlgoPayOracleV2(ARC4Contract):
    """APC-2 algorithm-agile payment verification oracle (AVM v12+, ARC-56)."""

    def __init__(self) -> None:
        self.total_verified = GlobalState(UInt64)
        self.oracle_count = GlobalState(UInt64)
        self.active_oracle_count = GlobalState(UInt64)
        self.paused = GlobalState(UInt64)
        self.immutable = GlobalState(UInt64)
        self.quorum_threshold = GlobalState(UInt64)
        self.admin_address = GlobalState(Bytes)
        self.pending_admin = GlobalState(Bytes)

    @subroutine
    def _assert_admin(self) -> None:
        assert Txn.sender.bytes == self.admin_address.value, "only admin"

    # ── Lifecycle & Governance ────────────────────────────────────────────────
    @arc4.abimethod(create="require")
    def create(self) -> None:
        self.total_verified.value = UInt64(0)
        self.oracle_count.value = UInt64(0)
        self.active_oracle_count.value = UInt64(0)
        self.paused.value = UInt64(0)
        self.immutable.value = UInt64(0)
        self.quorum_threshold.value = UInt64(0)
        self.admin_address.value = Txn.sender.bytes
        self.pending_admin.value = Global.zero_address.bytes

    def clear_state_program(self) -> UInt64:
        return UInt64(1)

    @arc4.abimethod
    def propose_admin(self, new_admin: arc4.Address) -> None:
        self._assert_admin()
        assert new_admin.native != Global.zero_address, "new_admin cannot be zero address"
        self.pending_admin.value = new_admin.bytes

    @arc4.abimethod
    def accept_admin(self) -> None:
        assert self.pending_admin.value != Global.zero_address.bytes, "no pending admin"
        assert Txn.sender.bytes == self.pending_admin.value, "only pending admin"
        self.admin_address.value = Txn.sender.bytes
        self.pending_admin.value = Global.zero_address.bytes

    @arc4.abimethod
    def cancel_admin_transfer(self) -> None:
        self._assert_admin()
        self.pending_admin.value = Global.zero_address.bytes

    @arc4.abimethod
    def set_paused(self, paused: arc4.Bool) -> None:
        self._assert_admin()
        self.paused.value = UInt64(1) if paused.native else UInt64(0)

    @arc4.abimethod
    def lock_immutable(self) -> None:
        self._assert_admin()
        self.immutable.value = UInt64(1)

    @arc4.abimethod(allow_actions=["UpdateApplication"])
    def update_application(self) -> None:
        self._assert_admin()
        assert self.immutable.value == UInt64(0), "contract is immutable"
        assert self.paused.value == UInt64(1), "contract must be paused"

    @arc4.abimethod(allow_actions=["DeleteApplication"])
    def delete_application(self) -> None:
        self._assert_admin()
        assert self.immutable.value == UInt64(0), "contract is immutable"
        assert self.paused.value == UInt64(1), "contract must be paused"
        assert self.active_oracle_count.value == UInt64(0), "active oracles remain"

    # ── Oracle Registry ───────────────────────────────────────────────────────
    @arc4.abimethod
    def add_oracle(self, scheme_id: arc4.UInt8, pubkey: arc4.DynamicBytes) -> Bytes32:
        self._assert_admin()
        validate_optional_mbr_payment()

        expected_len = _expected_pubkey_len(scheme_id.as_uint64())
        assert pubkey.native.length == expected_len, "invalid pubkey length"

        key_id = compute_key_id(scheme_id.as_uint64(), pubkey.native)
        box_key = _oracle_box_key(key_id)
        existing_val, exists = op.Box.get(box_key)
        assert not exists, "oracle already exists"

        rec = OracleRecord(
            scheme_id=scheme_id,
            status=arc4.UInt8(ORACLE_ACTIVE),
            bls_index=arc4.UInt16(0),
            added_at=arc4.UInt64(Global.latest_timestamp),
            revoked_at=arc4.UInt64(0),
            pubkey=pubkey.copy(),
        )
        op.Box.put(box_key, rec.copy().bytes)
        self.oracle_count.value += UInt64(1)
        self.active_oracle_count.value += UInt64(1)
        return Bytes32.from_bytes(key_id)

    @arc4.abimethod
    def revoke_oracle(self, oracle_key_id: Bytes32) -> None:
        self._assert_admin()
        box_key = _oracle_box_key(oracle_key_id.bytes)
        raw, exists = op.Box.get(box_key)
        assert exists, "oracle not found"

        rec = OracleRecord.from_bytes(raw)
        assert rec.status.as_uint64() == UInt64(ORACLE_ACTIVE), "oracle already revoked"

        updated = OracleRecord(
            scheme_id=rec.scheme_id,
            status=arc4.UInt8(ORACLE_REVOKED),
            bls_index=rec.bls_index,
            added_at=rec.added_at,
            revoked_at=arc4.UInt64(Global.latest_timestamp),
            pubkey=rec.pubkey.copy(),
        )
        op.Box.put(box_key, updated.copy().bytes)
        self.active_oracle_count.value -= UInt64(1)

    @arc4.abimethod
    def delete_revoked_oracle(self, oracle_key_id: Bytes32) -> None:
        self._assert_admin()
        box_key = _oracle_box_key(oracle_key_id.bytes)
        raw, exists = op.Box.get(box_key)
        assert exists, "oracle not found"

        rec = OracleRecord.from_bytes(raw)
        assert rec.status.as_uint64() == UInt64(ORACLE_REVOKED), "oracle must be revoked first"

        if self.paused.value == UInt64(0):
            assert Global.latest_timestamp >= rec.revoked_at.native + UInt64(
                REVOCATION_AUDIT_SECS
            ), "revocation audit window active"

        deleted = op.Box.delete(box_key)
        assert deleted, "oracle delete failed"
        self.oracle_count.value -= UInt64(1)

    @arc4.abimethod(readonly=True)
    def is_oracle_active(self, oracle_key_id: Bytes32) -> arc4.Bool:
        box_key = _oracle_box_key(oracle_key_id.bytes)
        raw, exists = op.Box.get(box_key)
        if not exists:
            return arc4.Bool(False)
        rec = OracleRecord.from_bytes(raw)
        return arc4.Bool(rec.status.as_uint64() == UInt64(ORACLE_ACTIVE))

    # ── Policies ──────────────────────────────────────────────────────────────
    @arc4.abimethod
    def set_policy(
        self,
        currency: Bytes3,
        action: arc4.String,
        policy: PaymentPolicy,
    ) -> None:
        self._assert_admin()
        validate_optional_mbr_payment()
        _validate_currency(currency.bytes)

        action_bytes = action.native.bytes
        assert action_bytes.length > UInt64(0), "action cannot be empty"
        assert action_bytes.length <= UInt64(MAX_ACTION_BYTES), "action too long"
        assert policy.max_ttl_secs.as_uint64() > UInt64(0), "max_ttl_secs must be positive"
        if policy.max_amount_minor.as_uint64() != UInt64(0):
            assert (
                policy.max_amount_minor.as_uint64() >= policy.min_amount_minor.as_uint64()
            ), "max_amount_minor < min_amount_minor"

        op.Box.put(_policy_box_key(currency.bytes, action_bytes), policy.copy().bytes)

    @arc4.abimethod(readonly=True)
    def get_policy(self, currency: Bytes3, action: arc4.String) -> PaymentPolicy:
        return _resolve_policy(currency.bytes, action.native.bytes)

    # ── MBR Helpers & Treasury Guard ──────────────────────────────────────────
    @arc4.abimethod(readonly=True)
    def get_oracle_mbr(self, scheme_id: arc4.UInt8) -> arc4.UInt64:
        return arc4.UInt64(calc_oracle_mbr_bytes(_expected_pubkey_len(scheme_id.as_uint64())))

    @arc4.abimethod(readonly=True)
    def get_policy_mbr(self) -> arc4.UInt64:
        return arc4.UInt64(POLICY_MBR_MICROALGO)

    @arc4.abimethod(readonly=True)
    def get_lock_mbr(self) -> arc4.UInt64:
        return arc4.UInt64(LOCK_MBR_MICROALGO)

    @arc4.abimethod
    def withdraw_excess_mbr(self, receiver: arc4.Address, amount: arc4.UInt64) -> None:
        self._assert_admin()
        assert amount.as_uint64() > UInt64(0), "amount must be positive"
        assert receiver.native != Global.zero_address, "receiver cannot be zero address"

        bal, bal_ok = op.AcctParamsGet.acct_balance(Global.current_application_address)
        min_bal, min_ok = op.AcctParamsGet.acct_min_balance(Global.current_application_address)
        assert bal_ok and min_ok, "app account params unavailable"

        reserved = min_bal + UInt64(SAFETY_BUFFER_MICROALGO)
        assert bal >= reserved, "insufficient excess mbr"
        assert amount.as_uint64() <= bal - reserved, "insufficient excess mbr"

        itxn.Payment(
            receiver=receiver.native,
            amount=amount.as_uint64(),
            fee=0,
            close_remainder_to=Global.zero_address,
            rekey_to=Global.zero_address,
        ).submit()

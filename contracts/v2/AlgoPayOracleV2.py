"""AlgoPay Oracle v2.0 smart contract (APC-2, AVM v12+, ARC-56).

Fresh contract deployment leaving v1.1 `contracts/AlgoPayOracle.py` untouched.
Global state schema: `{ints: 8, bytes: 2}` (creator MBR = `428,000 µALGO`).
Deploy fresh on MainNet before calling `lock_immutable()`.
Compile with:
    puyapy contracts/v2/AlgoPayOracleV2.py --target-avm-version 12 --out-dir contracts/v2
"""

from algopy import (
    ARC4Contract,
    Bytes,
    Global,
    GlobalState,
    OpUpFeeSource,
    TransactionType,
    Txn,
    UInt64,
    arc4,
    ensure_budget,
    gtxn,
    itxn,
    op,
    subroutine,
    urange,
)

from .constants import (
    BLS_G2_PUBKEY_BYTES,
    BLS_MAX_SIGNERS,
    CLOCK_SKEW_SECS,
    CURRENCY_BYTES,
    ED25519_PUBKEY_BYTES,
    FALCON1024_PUBKEY_BYTES,
    GRACE_BUFFER_SECS,
    HYBRID_PUBKEY_BYTES,
    LOCK_BOX_PREFIX,
    LOCK_MBR_MICROALGO,
    MAX_ACTION_BYTES,
    MAX_CANONICAL_ID_BYTES,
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
from .crypto import (
    budget_for_scheme,
    build_apc2_digest,
    build_bls_pop_digest,
    calc_oracle_mbr_bytes,
    compute_key_id,
    is_bls_g1_infinity,
    is_bls_g2_infinity,
    scheme_bit,
    verify_bls_signature,
    verify_scheme_signature,
)
from .types import Bytes3, Bytes32, Bytes48, Bytes96, OracleRecord, PaymentPolicy, PaymentVerifiedV2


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
        self.bls_occupied_mask = GlobalState(UInt64)
        self.active_bls_count = GlobalState(UInt64)
        self.admin_address = GlobalState(Bytes)
        self.pending_admin = GlobalState(Bytes)

    @subroutine
    def _assert_admin(self) -> None:
        assert Txn.sender.bytes == self.admin_address.value, "only admin"

    @subroutine
    def _enforce_policy_and_time(
        self,
        currency: Bytes,
        action_bytes: Bytes,
        scheme_id: UInt64,
        amt: UInt64,
        ts: UInt64,
        exp: UInt64,
        now: UInt64,
    ) -> UInt64:
        """Apply exact-then-wildcard policy resolution, scheme/amount/TTL checks, and return prunable_after."""
        policy = _resolve_policy(currency, action_bytes)
        assert policy.enabled.native, "policy disabled"

        assert amt >= policy.min_amount_minor.as_uint64(), "amount below minimum"
        max_amt = policy.max_amount_minor.as_uint64()
        if max_amt != UInt64(0):
            assert amt <= max_amt, "amount above maximum"

        mask = policy.allowed_scheme_mask.as_uint64()
        assert (mask & scheme_bit(scheme_id)) != UInt64(0), "scheme not allowed"
        threshold = policy.hybrid_threshold_minor.as_uint64()
        if threshold > UInt64(0) and amt >= threshold:
            assert (
                scheme_id == UInt64(SCHEME_HYBRID) or scheme_id == UInt64(SCHEME_BLS_QUORUM)
            ), "hybrid or quorum scheme required"

        if ts > now:
            assert ts - now <= UInt64(CLOCK_SKEW_SECS), "timestamp too far in future"
        assert exp > ts, "expires_at must exceed timestamp"
        assert exp - ts <= policy.max_ttl_secs.as_uint64(), "ttl exceeds policy max"
        assert now <= exp, "proof expired"

        exp_grace = exp + UInt64(GRACE_BUFFER_SECS)
        min_retain = now + policy.min_lock_retention_secs.as_uint64()
        return exp_grace if exp_grace >= min_retain else min_retain

    # ── Lifecycle & Governance ────────────────────────────────────────────────
    @arc4.abimethod(create="require")
    def create(self) -> None:
        self.total_verified.value = UInt64(0)
        self.oracle_count.value = UInt64(0)
        self.active_oracle_count.value = UInt64(0)
        self.paused.value = UInt64(0)
        self.immutable.value = UInt64(0)
        self.quorum_threshold.value = UInt64(0)
        self.bls_occupied_mask.value = UInt64(0)
        self.active_bls_count.value = UInt64(0)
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

        sid = scheme_id.as_uint64()
        assert sid != UInt64(SCHEME_BLS_QUORUM), "use add_bls_oracle for BLS"
        expected_len = _expected_pubkey_len(sid)
        assert pubkey.native.length == expected_len, "invalid pubkey length"

        key_id = compute_key_id(sid, pubkey.native)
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
    def set_quorum_threshold(self, threshold: arc4.UInt64) -> None:
        self._assert_admin()
        assert (
            threshold.as_uint64() <= self.active_bls_count.value
        ), "threshold exceeds active BLS oracles"
        self.quorum_threshold.value = threshold.as_uint64()

    @arc4.abimethod
    def add_bls_oracle(
        self,
        pubkey_g2: Bytes96,
        bls_index: arc4.UInt16,
        pop_sig_g1: Bytes48,
    ) -> Bytes32:
        """Register a BLS12-381 G2 oracle after verifying Proof-of-Possession (prevents rogue keys)."""
        self._assert_admin()
        validate_optional_mbr_payment()

        idx = bls_index.as_uint64()
        assert idx < UInt64(BLS_MAX_SIGNERS), "bls_index out of range"
        bit = UInt64(1) << idx
        assert (self.bls_occupied_mask.value & bit) == UInt64(0), "bls_index already occupied"

        assert not is_bls_g2_infinity(pubkey_g2.bytes), "pubkey_g2 cannot be infinity"
        assert not is_bls_g1_infinity(pop_sig_g1.bytes), "pop_sig_g1 cannot be infinity"

        ensure_budget(budget_for_scheme(UInt64(SCHEME_BLS_QUORUM)), fee_source=OpUpFeeSource.GroupCredit)

        key_id = compute_key_id(UInt64(SCHEME_BLS_QUORUM), pubkey_g2.bytes)
        box_key = _oracle_box_key(key_id)
        existing_val, exists = op.Box.get(box_key)
        assert not exists, "oracle already exists"

        pop_digest = build_bls_pop_digest(
            Global.genesis_hash,
            Global.current_application_id.id,
            pubkey_g2.bytes,
        )
        assert verify_bls_signature(pop_digest, pubkey_g2.bytes, pop_sig_g1.bytes), "invalid BLS PoP"

        rec = OracleRecord(
            scheme_id=arc4.UInt8(SCHEME_BLS_QUORUM),
            status=arc4.UInt8(ORACLE_ACTIVE),
            bls_index=bls_index,
            added_at=arc4.UInt64(Global.latest_timestamp),
            revoked_at=arc4.UInt64(0),
            pubkey=arc4.DynamicBytes(pubkey_g2.bytes),
        )
        op.Box.put(box_key, rec.copy().bytes)
        self.bls_occupied_mask.value = self.bls_occupied_mask.value | bit
        self.oracle_count.value += UInt64(1)
        self.active_oracle_count.value += UInt64(1)
        self.active_bls_count.value += UInt64(1)
        return Bytes32.from_bytes(key_id)

    @arc4.abimethod
    def revoke_oracle(self, oracle_key_id: Bytes32) -> None:
        self._assert_admin()
        box_key = _oracle_box_key(oracle_key_id.bytes)
        raw, exists = op.Box.get(box_key)
        assert exists, "oracle not found"

        rec = OracleRecord.from_bytes(raw)
        assert rec.status.as_uint64() == UInt64(ORACLE_ACTIVE), "oracle already revoked"

        if rec.scheme_id.as_uint64() == UInt64(SCHEME_BLS_QUORUM):
            if self.paused.value == UInt64(0):
                assert (
                    self.active_bls_count.value > self.quorum_threshold.value
                ), "would drop below quorum threshold"
            assert self.active_bls_count.value > UInt64(0), "active_bls_count underflow"
            self.active_bls_count.value -= UInt64(1)
            # Intentionally keep bls_index bit set in bls_occupied_mask until delete_revoked_oracle.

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
            assert Global.latest_timestamp >= rec.revoked_at.as_uint64() + UInt64(
                REVOCATION_AUDIT_SECS
            ), "revocation audit window active"

        deleted = op.Box.delete(box_key)
        assert deleted, "oracle delete failed"
        if rec.scheme_id.as_uint64() == UInt64(SCHEME_BLS_QUORUM):
            idx = rec.bls_index.as_uint64()
            assert idx < UInt64(BLS_MAX_SIGNERS), "invalid bls_index"
            self.bls_occupied_mask.value = self.bls_occupied_mask.value & (~(UInt64(1) << idx))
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

    # ── APC-2 Verification & Replay-Lock Pruning ──────────────────────────────
    @arc4.abimethod
    def verify_payment(
        self,
        canonical_id: arc4.String,
        action: arc4.String,
        currency: Bytes3,
        amount_minor: arc4.UInt64,
        timestamp: arc4.UInt64,
        expires_at: arc4.UInt64,
        metadata_hash: Bytes32,
        oracle_key_id: Bytes32,
        signature: arc4.DynamicBytes,
    ) -> arc4.Bool:
        """Verify an APC-2 oracle-signed payment credential and lock replay box."""
        assert self.paused.value == UInt64(0), "contract paused"

        canon_bytes = canonical_id.native.bytes
        assert canon_bytes.length > UInt64(0), "canonical_id cannot be empty"
        assert canon_bytes.length <= UInt64(MAX_CANONICAL_ID_BYTES), "canonical_id too long"

        action_bytes = action.native.bytes
        assert action_bytes.length > UInt64(0), "action cannot be empty"
        assert action_bytes.length <= UInt64(MAX_ACTION_BYTES), "action too long"
        assert action_bytes != Bytes(WILDCARD_ACTION), "wildcard action reserved"

        validate_optional_mbr_payment()

        oracle_raw, oracle_exists = op.Box.get(_oracle_box_key(oracle_key_id.bytes))
        assert oracle_exists, "oracle not found"
        oracle = OracleRecord.from_bytes(oracle_raw)
        # Strict revocation: never accept proofs from non-ACTIVE oracles, even if backdated.
        assert oracle.status.as_uint64() == UInt64(ORACLE_ACTIVE), "oracle not active"

        scheme_id = oracle.scheme_id.as_uint64()
        ensure_budget(budget_for_scheme(scheme_id), fee_source=OpUpFeeSource.GroupCredit)

        amt = amount_minor.as_uint64()
        ts = timestamp.as_uint64()
        exp = expires_at.as_uint64()
        now = Global.latest_timestamp
        prunable_after = self._enforce_policy_and_time(
            currency.bytes,
            action_bytes,
            scheme_id,
            amt,
            ts,
            exp,
            now,
        )

        lock_hash = op.sha256(canon_bytes)
        lock_key = Bytes(LOCK_BOX_PREFIX) + lock_hash
        existing_lock, already_processed = op.Box.get(lock_key)
        assert not already_processed, "payment already processed"

        digest = build_apc2_digest(
            Global.genesis_hash,
            Global.current_application_id.id,
            scheme_id,
            canon_bytes,
            action_bytes,
            currency.bytes,
            amt,
            ts,
            exp,
            metadata_hash.bytes,
        )
        sig_ok = verify_scheme_signature(
            scheme_id,
            digest,
            oracle.pubkey.native,
            signature.native,
        )
        assert sig_ok, "invalid oracle signature"

        op.Box.put(lock_key, op.itob(prunable_after))

        self.total_verified.value += UInt64(1)

        arc4.emit(
            PaymentVerifiedV2(
                canonical_id=canonical_id,
                action=action,
                currency=currency.copy(),
                amount_minor=amount_minor,
                timestamp=timestamp,
                expires_at=expires_at,
                scheme_id=oracle.scheme_id,
                oracle_key_id=oracle_key_id.copy(),
                metadata_hash=metadata_hash.copy(),
                signer_bitmask=arc4.UInt64(0),
            )
        )
        return arc4.Bool(True)

    @arc4.abimethod
    def verify_quorum_payment(
        self,
        canonical_id: arc4.String,
        action: arc4.String,
        currency: Bytes3,
        amount_minor: arc4.UInt64,
        timestamp: arc4.UInt64,
        expires_at: arc4.UInt64,
        metadata_hash: Bytes32,
        signer_bitmask: arc4.UInt64,
        agg_sig_g1: Bytes48,
        signer_key_ids: arc4.DynamicArray[Bytes32],
    ) -> arc4.Bool:
        """Verify a t-of-n BLS12-381 aggregate quorum APC-2 credential and lock replay box."""
        assert self.paused.value == UInt64(0), "contract paused"
        threshold = self.quorum_threshold.value
        assert threshold > UInt64(0), "quorum disabled"

        canon_bytes = canonical_id.native.bytes
        assert canon_bytes.length > UInt64(0), "canonical_id cannot be empty"
        assert canon_bytes.length <= UInt64(MAX_CANONICAL_ID_BYTES), "canonical_id too long"

        action_bytes = action.native.bytes
        assert action_bytes.length > UInt64(0), "action cannot be empty"
        assert action_bytes.length <= UInt64(MAX_ACTION_BYTES), "action too long"
        assert action_bytes != Bytes(WILDCARD_ACTION), "wildcard action reserved"

        validate_optional_mbr_payment()

        mask = signer_bitmask.as_uint64()
        assert mask != UInt64(0), "empty signer_bitmask"
        signer_count = signer_key_ids.length
        assert signer_count >= threshold, "below quorum threshold"
        assert signer_count <= UInt64(BLS_MAX_SIGNERS), "too many signers"
        assert not is_bls_g1_infinity(agg_sig_g1.bytes), "agg_sig_g1 cannot be infinity"

        ensure_budget(budget_for_scheme(UInt64(SCHEME_BLS_QUORUM)), fee_source=OpUpFeeSource.GroupCredit)

        amt = amount_minor.as_uint64()
        ts = timestamp.as_uint64()
        exp = expires_at.as_uint64()
        now = Global.latest_timestamp
        prunable_after = self._enforce_policy_and_time(
            currency.bytes,
            action_bytes,
            UInt64(SCHEME_BLS_QUORUM),
            amt,
            ts,
            exp,
            now,
        )

        lock_hash = op.sha256(canon_bytes)
        lock_key = Bytes(LOCK_BOX_PREFIX) + lock_hash
        existing_lock, already_processed = op.Box.get(lock_key)
        assert not already_processed, "payment already processed"

        seen_mask = UInt64(0)
        agg_pk = Bytes(b"")
        for i in urange(signer_count):
            kid = signer_key_ids[i].copy()
            oracle_raw, oracle_exists = op.Box.get(_oracle_box_key(kid.bytes))
            assert oracle_exists, "oracle not found"
            rec = OracleRecord.from_bytes(oracle_raw)
            assert rec.status.as_uint64() == UInt64(ORACLE_ACTIVE), "oracle not active"
            assert rec.scheme_id.as_uint64() == UInt64(SCHEME_BLS_QUORUM), "signer is not BLS oracle"

            idx = rec.bls_index.as_uint64()
            assert idx < UInt64(BLS_MAX_SIGNERS), "invalid bls_index"
            bit = UInt64(1) << idx
            assert (mask & bit) != UInt64(0), "signer bit not set in bitmask"
            assert (seen_mask & bit) == UInt64(0), "duplicate signer"
            seen_mask = seen_mask | bit

            if i == UInt64(0):
                agg_pk = rec.pubkey.native
            else:
                agg_pk = op.EllipticCurve.add(op.EC.BLS12_381g2, agg_pk, rec.pubkey.native)

        assert seen_mask == mask, "signer_bitmask mismatch"
        assert not is_bls_g2_infinity(agg_pk), "aggregated pubkey is infinity"

        digest = build_apc2_digest(
            Global.genesis_hash,
            Global.current_application_id.id,
            UInt64(SCHEME_BLS_QUORUM),
            canon_bytes,
            action_bytes,
            currency.bytes,
            amt,
            ts,
            exp,
            metadata_hash.bytes,
        )
        assert verify_bls_signature(
            digest, agg_pk, agg_sig_g1.bytes
        ), "invalid BLS quorum signature"

        op.Box.put(lock_key, op.itob(prunable_after))
        self.total_verified.value += UInt64(1)

        arc4.emit(
            PaymentVerifiedV2(
                canonical_id=canonical_id,
                action=action,
                currency=currency.copy(),
                amount_minor=amount_minor,
                timestamp=timestamp,
                expires_at=expires_at,
                scheme_id=arc4.UInt8(SCHEME_BLS_QUORUM),
                oracle_key_id=Bytes32.from_bytes(op.bzero(UInt64(32))),
                metadata_hash=metadata_hash.copy(),
                signer_bitmask=signer_bitmask,
            )
        )
        return arc4.Bool(True)

    @arc4.abimethod
    def prune_expired_locks(self, lock_hashes: arc4.DynamicArray[Bytes32]) -> arc4.UInt64:
        """Permissionless keeper method: delete expired replay-lock boxes and return count."""
        deleted = UInt64(0)
        now = Global.latest_timestamp
        for i in urange(lock_hashes.length):
            lock_hash = lock_hashes[i].copy()
            lock_key = Bytes(LOCK_BOX_PREFIX) + lock_hash.bytes
            raw, exists = op.Box.get(lock_key)
            if exists:
                prunable_after = op.btoi(raw)
                if now > prunable_after:
                    if op.Box.delete(lock_key):
                        deleted += UInt64(1)
        return arc4.UInt64(deleted)

    # ── Read-Only Helpers ─────────────────────────────────────────────────────
    @arc4.abimethod(readonly=True)
    def check_payment(self, lock_hash: Bytes32) -> arc4.Bool:
        raw, exists = op.Box.get(Bytes(LOCK_BOX_PREFIX) + lock_hash.bytes)
        return arc4.Bool(exists)

    @arc4.abimethod(readonly=True)
    def get_stats(self) -> arc4.UInt64:
        return arc4.UInt64(self.total_verified.value)

    @arc4.abimethod(readonly=True)
    def get_oracle_count(self) -> arc4.UInt64:
        return arc4.UInt64(self.oracle_count.value)

    @arc4.abimethod(readonly=True)
    def get_active_oracle_count(self) -> arc4.UInt64:
        return arc4.UInt64(self.active_oracle_count.value)

    @arc4.abimethod(readonly=True)
    def is_paused(self) -> arc4.Bool:
        return arc4.Bool(self.paused.value != UInt64(0))

    @arc4.abimethod(readonly=True)
    def is_immutable(self) -> arc4.Bool:
        return arc4.Bool(self.immutable.value != UInt64(0))

    @arc4.abimethod(readonly=True)
    def get_quorum_threshold(self) -> arc4.UInt64:
        return arc4.UInt64(self.quorum_threshold.value)

    @arc4.abimethod(readonly=True)
    def get_active_bls_count(self) -> arc4.UInt64:
        return arc4.UInt64(self.active_bls_count.value)

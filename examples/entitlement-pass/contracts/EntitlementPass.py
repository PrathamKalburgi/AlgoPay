"""AlgoPay Flagship Reference Contract: EntitlementPass (PuyaPy / AVM).

Consumes ARC-28 `PaymentVerifiedV2` logs emitted by an upstream `AlgoPayOracleV2`
application (e.g. TestNet App ID 782200127 — untouched, zero ABI changes) in the
same atomic transaction group.

Security invariants enforced on-chain:
  1. `oracle_txn_index < Txn.group_index` (must precede claim in atomic group).
  2. Verifies exact 4-byte ARC-28 `PaymentVerifiedV2` event selector (`0x0e78889e`)
     on `gtxn[oracle_txn_index].logs(0)` (NEVER reads `last_log`, which is the ABI return).
  3. Reconstructs the Option A `AuthorizationContextV1` fixed-layout binary preimage
     using raw 8-byte BE `target_app_id = Global.current_application_id.id` and raw
     32-byte `beneficiary` pubkey bytes, and asserts `sha256(preimage) == log.metadata_hash`.
  4. Gasless-relayer compatible on `claim_entitlement()` (any sender may submit;
     the entitlement box is strictly bound to `beneficiary`), while `redeem()`
     enforces `Txn.sender == box.beneficiary`.
  5. Single-use, non-transferable, admin/revoker-revocable entitlement box
     (`b"t:" + sha256(canonical_id)`, 89-byte fixed ARC-4 layout).
"""

from typing import Literal, TypeAlias

from algopy import (
    Account,
    ARC4Contract,
    BoxMap,
    Bytes,
    Global,
    OnCompleteAction,
    Txn,
    UInt64,
    arc4,
    gtxn,
    op,
    subroutine,
)

Bytes3: TypeAlias = arc4.StaticArray[arc4.Byte, Literal[3]]
Bytes32: TypeAlias = arc4.StaticArray[arc4.Byte, Literal[32]]

AUTH_CONTEXT_DOMAIN = b"AlgoPay:AuthContext:v1:"
PAYMENT_VERIFIED_V2_SELECTOR = b"\x0e\x78\x88\x9e"

STATUS_ACTIVE = 1
STATUS_REDEEMED = 2
STATUS_REVOKED = 3


class EntitlementRecord(arc4.Struct):
    """Fixed 89-byte non-transferable entitlement record."""

    beneficiary: arc4.Address
    amount_minor: arc4.UInt64
    status: arc4.UInt64
    issued_at: arc4.UInt64
    expires_at: arc4.UInt64
    reason_hash: Bytes32


@subroutine
def _encode_len16(data: Bytes) -> Bytes:
    return op.extract(op.itob(data.length), 6, 2) + data


@subroutine
def _extract_arc4_string(log_bytes: Bytes, rel_offset_pos: UInt64) -> Bytes:
    """Extract UTF-8 bytes of a dynamic ARC-4 string from a tuple log (body starts at index 4)."""
    rel_off = op.btoi(op.extract(log_bytes, rel_offset_pos, 2))
    abs_pos = UInt64(4) + rel_off
    str_len = op.btoi(op.extract(log_bytes, abs_pos, 2))
    return op.extract(log_bytes, abs_pos + UInt64(2), str_len)


class EntitlementPass(ARC4Contract):
    def __init__(self) -> None:
        self.admin = Account()
        self.revoker = Account()
        self.oracle_app_id = UInt64(0)
        self.genesis_hash = Bytes()
        self.application_id = Bytes()
        self.required_action = Bytes()
        self.required_currency = Bytes()
        self.min_amount_minor = UInt64(0)
        self.entitlements = BoxMap(Bytes, EntitlementRecord, key_prefix=b"t:")

    @arc4.abimethod(create="require")
    def create(
        self,
        oracle_app_id: arc4.UInt64,
        genesis_hash: Bytes32,
        application_id: arc4.String,
        required_action: arc4.String,
        required_currency: Bytes3,
        min_amount_minor: arc4.UInt64,
        revoker: arc4.Address,
    ) -> None:
        assert oracle_app_id.as_uint64() > UInt64(0), "oracle_app_id must be positive"
        self.admin = Txn.sender
        self.revoker = revoker.native
        self.oracle_app_id = oracle_app_id.as_uint64()
        self.genesis_hash = genesis_hash.bytes
        self.application_id = application_id.native.bytes
        self.required_action = required_action.native.bytes
        self.required_currency = required_currency.bytes
        self.min_amount_minor = min_amount_minor.as_uint64()

    @arc4.abimethod
    def claim_entitlement(
        self,
        oracle_txn_index: arc4.UInt64,
        beneficiary: arc4.Address,
        canonical_id: arc4.String,
        amount_minor: arc4.UInt64,
        issued_at: arc4.UInt64,
        expires_at: arc4.UInt64,
        payment_terms_fingerprint: Bytes32,
        merchant_metadata_hash: Bytes32,
        provenance_hash: Bytes32,
    ) -> None:
        """Claim a single-use non-transferable entitlement bound to `beneficiary`.

        Any gasless relayer may submit this transaction; `Txn.sender` is NOT restricted
        because `beneficiary` is cryptographically bound via `auth_context_hash` and
        enforced on `redeem()`.
        """
        idx = oracle_txn_index.as_uint64()
        # Refinement #1: oracle verification txn must strictly precede this call in the group.
        assert idx < Txn.group_index, "oracle_txn_index must precede claim_entitlement"

        oracle_txn = gtxn.ApplicationCallTransaction(idx)
        assert oracle_txn.app_id.id == self.oracle_app_id, "unexpected oracle app_id"
        assert oracle_txn.on_completion == OnCompleteAction.NoOp, "oracle txn must be NoOp"

        # Refinement #1: check exact 4-byte ARC-28 selector on logs(0) — NEVER last_log.
        assert oracle_txn.num_logs > UInt64(0), "oracle txn emitted no logs"
        log0 = oracle_txn.logs(UInt64(0))
        assert log0.length >= UInt64(108), "PaymentVerifiedV2 log too short"
        assert op.extract(log0, 0, 4) == PAYMENT_VERIFIED_V2_SELECTOR, "unexpected ARC-28 event selector"

        # Parse fixed-head fields (tuple body starts at byte 4).
        log_currency = op.extract(log0, 8, 3)
        log_amount_minor = op.btoi(op.extract(log0, 11, 8))
        log_timestamp = op.btoi(op.extract(log0, 19, 8))
        log_expires_at = op.btoi(op.extract(log0, 27, 8))
        log_metadata_hash = op.extract(log0, 68, 32)
        log_canonical_id = _extract_arc4_string(log0, UInt64(4))
        log_action = _extract_arc4_string(log0, UInt64(6))

        cid_bytes = canonical_id.native.bytes
        amt = amount_minor.as_uint64()
        ts = issued_at.as_uint64()
        exp = expires_at.as_uint64()

        assert log_canonical_id == cid_bytes, "canonical_id mismatch"
        assert log_action == self.required_action, "action mismatch"
        assert log_currency == self.required_currency, "currency mismatch"
        assert log_amount_minor == amt, "amount_minor mismatch"
        assert amt >= self.min_amount_minor, "amount below entitlement minimum"
        assert log_timestamp == ts, "issued_at mismatch"
        assert log_expires_at == exp, "expires_at mismatch"
        assert beneficiary.bytes != op.bzero(32), "beneficiary cannot be zero address"

        # Reconstruct exact Option A AuthorizationContextV1 binary preimage.
        preimage = (
            Bytes(AUTH_CONTEXT_DOMAIN)
            + op.itob(self.oracle_app_id)
            + self.genesis_hash
            + op.itob(Global.current_application_id.id)
            + beneficiary.bytes
            + _encode_len16(self.application_id)
            + _encode_len16(self.required_action)
            + self.required_currency
            + op.itob(amt)
            + _encode_len16(cid_bytes)
            + payment_terms_fingerprint.bytes
            + merchant_metadata_hash.bytes
            + provenance_hash.bytes
            + op.itob(ts)
            + op.itob(exp)
        )
        expected_hash = op.sha256(preimage)
        assert log_metadata_hash == expected_hash, "AuthorizationContextV1 metadata_hash mismatch"

        box_key = op.sha256(cid_bytes)
        assert box_key not in self.entitlements, "entitlement already claimed"

        self.entitlements[box_key] = EntitlementRecord(
            beneficiary=beneficiary,
            amount_minor=amount_minor,
            status=arc4.UInt64(STATUS_ACTIVE),
            issued_at=issued_at,
            expires_at=expires_at,
            reason_hash=Bytes32.from_bytes(op.bzero(32)),
        )

    @arc4.abimethod
    def redeem(self, canonical_id: arc4.String) -> None:
        """Redeem an active entitlement. Strictly requires `Txn.sender == box.beneficiary`."""
        box_key = op.sha256(canonical_id.native.bytes)
        assert box_key in self.entitlements, "entitlement not found"
        rec = self.entitlements[box_key].copy()
        assert Txn.sender == rec.beneficiary.native, "only beneficiary may redeem"
        assert rec.status.as_uint64() == STATUS_ACTIVE, "entitlement is not active"
        assert Global.latest_timestamp <= rec.expires_at.as_uint64(), "entitlement expired"
        rec.status = arc4.UInt64(STATUS_REDEEMED)
        self.entitlements[box_key] = rec.copy()

    @arc4.abimethod
    def revoke(
        self,
        canonical_id: arc4.String,
        reason_hash: Bytes32,
    ) -> None:
        """Admin/revoker-only revocation (e.g. after fiat refund/chargeback)."""
        assert (
            Txn.sender == self.admin or Txn.sender == self.revoker
        ), "only admin or revoker may revoke"
        box_key = op.sha256(canonical_id.native.bytes)
        assert box_key in self.entitlements, "entitlement not found"
        rec = self.entitlements[box_key].copy()
        assert rec.status.as_uint64() != STATUS_REVOKED, "entitlement already revoked"
        rec.status = arc4.UInt64(STATUS_REVOKED)
        rec.reason_hash = reason_hash.copy()
        self.entitlements[box_key] = rec.copy()

    @arc4.abimethod(readonly=True)
    def get_entitlement(self, canonical_id: arc4.String) -> EntitlementRecord:
        box_key = op.sha256(canonical_id.native.bytes)
        assert box_key in self.entitlements, "entitlement not found"
        return self.entitlements[box_key].copy()

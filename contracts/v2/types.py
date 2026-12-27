"""ARC-4 struct definitions for AlgoPay Oracle v2.0."""

from typing import Literal, TypeAlias

from algopy import arc4

Bytes3: TypeAlias = arc4.StaticArray[arc4.Byte, Literal[3]]
Bytes32: TypeAlias = arc4.StaticArray[arc4.Byte, Literal[32]]
Bytes48: TypeAlias = arc4.StaticArray[arc4.Byte, Literal[48]]
Bytes96: TypeAlias = arc4.StaticArray[arc4.Byte, Literal[96]]


class OracleRecord(arc4.Struct):
    """Registered oracle entry stored at `b"o:" + oracle_key_id[32]`.

    ARC-4 encoded layout:
      1 B scheme_id + 1 B status + 2 B bls_index + 8 B added_at + 8 B revoked_at
      + 2 B pubkey offset + 2 B pubkey length + len(pubkey) bytes
      = 24 B header + len(pubkey).
    """

    scheme_id: arc4.UInt8
    status: arc4.UInt8
    bls_index: arc4.UInt16
    added_at: arc4.UInt64
    revoked_at: arc4.UInt64
    pubkey: arc4.DynamicBytes


class PaymentPolicy(arc4.Struct):
    """Per-(currency, action) verification policy stored at `b"p:" + currency[3] + sha256(action)[32]`.

    Fixed ARC-4 encoded size: 42 bytes (8 + 8 + 8 + 8 + 1 + 8 + 1).
    """

    min_amount_minor: arc4.UInt64
    max_amount_minor: arc4.UInt64  # 0 = unbounded
    max_ttl_secs: arc4.UInt64
    min_lock_retention_secs: arc4.UInt64
    allowed_scheme_mask: arc4.UInt8
    hybrid_threshold_minor: arc4.UInt64  # 0 = disabled; >= threshold requires hybrid or BLS quorum
    enabled: arc4.Bool


class PaymentVerifiedV2(arc4.Struct):
    """ARC-28 event emitted on every successful APC-2 payment verification (max 304 B w/ prefix)."""

    canonical_id: arc4.String
    action: arc4.String
    currency: Bytes3
    amount_minor: arc4.UInt64
    timestamp: arc4.UInt64
    expires_at: arc4.UInt64
    scheme_id: arc4.UInt8
    oracle_key_id: Bytes32
    metadata_hash: Bytes32
    signer_bitmask: arc4.UInt64

"""Cross-language byte-parity check: Python EntitlementPass preimage == TypeScript SDK authContext.ts."""

import hashlib
import struct
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def _len16(b: bytes) -> bytes:
    return struct.pack(">H", len(b)) + b


def build_python_preimage(
    *,
    oracle_app_id: int,
    genesis_hash: bytes,
    target_app_id: int,
    beneficiary: bytes,
    application_id: str,
    action: str,
    currency: str,
    amount_minor: int,
    canonical_id: str,
    payment_terms_fingerprint: bytes,
    merchant_metadata_hash: bytes,
    provenance_hash: bytes,
    issued_at: int,
    expires_at: int,
) -> bytes:
    return (
        b"AlgoPay:AuthContext:v1:"
        + struct.pack(">Q", oracle_app_id)
        + genesis_hash
        + struct.pack(">Q", target_app_id)
        + beneficiary
        + _len16(application_id.encode("utf-8"))
        + _len16(action.encode("utf-8"))
        + currency.encode("ascii")
        + struct.pack(">Q", amount_minor)
        + _len16(canonical_id.encode("utf-8"))
        + payment_terms_fingerprint
        + merchant_metadata_hash
        + provenance_hash
        + struct.pack(">Q", issued_at)
        + struct.pack(">Q", expires_at)
    )


def test_python_and_ts_auth_context_hash_match() -> None:
    gh = bytes([0xAB]) * 32
    ben = bytes([0xCD]) * 32
    terms = bytes([0x11]) * 32
    meta = bytes([0x22]) * 32
    prov = bytes([0x33]) * 32

    py_hash = hashlib.sha256(
        build_python_preimage(
            oracle_app_id=782200127,
            genesis_hash=gh,
            target_app_id=782200999,
            beneficiary=ben,
            application_id="app:782200999",
            action="pass:access",
            currency="INR",
            amount_minor=5000,
            canonical_id="razorpay:pay_parity_1",
            payment_terms_fingerprint=terms,
            merchant_metadata_hash=meta,
            provenance_hash=prov,
            issued_at=1735000000,
            expires_at=1735000600,
        )
    ).hexdigest()

    js_script = f"""
import {{ hashAuthorizationContextHex }} from "./sdk/dist/verify.js";
const hex = hashAuthorizationContextHex({{
  oracle_app_id: 782200127,
  genesis_hash: "{gh.hex()}",
  target_app_id: 782200999,
  beneficiary: "{ben.hex()}",
  application_id: "app:782200999",
  action: "pass:access",
  currency: "INR",
  amount_minor: 5000,
  canonical_id: "razorpay:pay_parity_1",
  payment_terms_fingerprint: "{terms.hex()}",
  merchant_metadata_hash: "{meta.hex()}",
  provenance_hash: "{prov.hex()}",
  issued_at: 1735000000,
  expires_at: 1735000600,
}});
console.log(hex);
"""
    res = subprocess.run(
        ["node", "--input-type=module", "-e", js_script],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    assert res.stdout.strip() == py_hash

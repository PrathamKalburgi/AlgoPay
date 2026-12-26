"""Toolchain smoke test: verifies PuyaPy compiles AVM v12 falcon_verify + ensure_budget."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
PUYAPY = CONTRACTS_ROOT / ".venv" / "Scripts" / "puyapy.exe"

SMOKE_CONTRACT = """
from algopy import ARC4Contract, Bytes, Global, OpUpFeeSource, arc4, ensure_budget, op


class FalconSmoke(ARC4Contract):
    @arc4.abimethod
    def check(
        self,
        msg: arc4.DynamicBytes,
        sig: arc4.DynamicBytes,
        pk: arc4.DynamicBytes,
    ) -> arc4.Bool:
        ensure_budget(2000, fee_source=OpUpFeeSource.GroupCredit)
        gh: Bytes = Global.genesis_hash
        return arc4.Bool(op.falcon_verify(op.sha256(gh + msg.native), sig.native, pk.native))
"""


def test_puyapy_compiles_avm12_falcon_verify(tmp_path: Path) -> None:
    src = tmp_path / "falcon_smoke.py"
    out = tmp_path / "out"
    src.write_text(SMOKE_CONTRACT, encoding="utf-8")

    puyapy_bin = PUYAPY if PUYAPY.exists() else Path(sys.executable).parent / "puyapy"
    res = subprocess.run(
        [str(puyapy_bin), str(src), "--target-avm-version", "12", "--out-dir", str(out)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, f"puyapy failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"

    teal = (out / "FalconSmoke.approval.teal").read_text(encoding="utf-8")
    assert teal.startswith("#pragma version 12")
    assert "falcon_verify" in teal
    assert "global GenesisHash" in teal
    assert (out / "FalconSmoke.arc56.json").exists()

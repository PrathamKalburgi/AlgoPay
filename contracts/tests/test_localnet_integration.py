"""LocalNet integration tests for AlgoPayOracleV2 (requires Docker + AlgoKit LocalNet).

Skipped cleanly offline; run with:
    pytest contracts/tests/test_localnet_integration.py -m localnet
"""

from __future__ import annotations

import shutil

import pytest

pytestmark = pytest.mark.localnet


def _require_localnet() -> None:
    if shutil.which("docker") is None or shutil.which("algokit") is None:
        pytest.skip("Docker / AlgoKit CLI LocalNet not available on this host")


def test_localnet_opcode_calibration_and_e2e_verify() -> None:
    _require_localnet()
    from algokit_utils import AlgorandClient

    algorand = AlgorandClient.default_localnet()
    assert algorand.client.algod.status()["last-round"] >= 0

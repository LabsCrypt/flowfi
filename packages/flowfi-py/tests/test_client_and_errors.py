from __future__ import annotations

import re
import sys
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock


def _install_stellar_sdk_stub() -> None:
    if "stellar_sdk" in sys.modules:
        return
    sdk = types.ModuleType("stellar_sdk")
    sdk.SorobanServer = MagicMock()
    sdk.TransactionBuilder = MagicMock()
    sdk.Keypair = MagicMock()
    sdk.Address = MagicMock()
    sdk.Network = MagicMock()
    sdk.scval = SimpleNamespace(to_native=lambda v: v, to_int128=lambda n: n, to_string=lambda s: s)
    sdk.xdr = SimpleNamespace(SCVal=type("SCVal", (), {"from_xdr": staticmethod(lambda s: s)}))
    sys.modules["stellar_sdk"] = sdk
    sys.modules["stellar_sdk.keypair"] = SimpleNamespace(Keypair=sdk.Keypair)
    if "pydantic" not in sys.modules:
        pyd = types.ModuleType("pydantic")
        pyd.BaseModel = object
        pyd.Field = lambda *a, **kw: None
        pyd.validator = lambda *a, **kw: (lambda fn: fn)
        sys.modules["pydantic"] = pyd


_install_stellar_sdk_stub()

PKG_SRC = Path(__file__).resolve().parents[1] / "src"
if str(PKG_SRC) not in sys.path:
    sys.path.insert(0, str(PKG_SRC))

from flowfi.client import FlowFiClient  # noqa: E402
from flowfi.errors import FlowFiConfigError, KNOWN_CONTRACT_ERRORS  # noqa: E402


class TestFlowFiPy(unittest.TestCase):
    def test_known_contract_errors_match_stream_error_rs(self) -> None:
        errors_rs = Path(__file__).resolve().parents[3] / "contracts" / "stream_contract" / "src" / "errors.rs"
        text = errors_rs.read_text(encoding="utf-8")
        expected = {int(code): name for name, code in re.findall(r"^\s+([A-Z][A-Za-z0-9]+)\s*=\s*(\d+),", text, re.MULTILINE)}
        self.assertEqual(len(expected), 50)
        self.assertEqual(KNOWN_CONTRACT_ERRORS, expected)

    def test_client_has_no_hardcoded_secret_and_requires_signer_for_writes(self) -> None:
        client_src = (PKG_SRC / "flowfi" / "client.py").read_text(encoding="utf-8")
        self.assertNotIn("SGBDFN3Y", client_src)
        client = FlowFiClient("https://soroban-testnet.stellar.org", "CTEST", network="testnet", signer=None, server=MagicMock())
        self.assertIsNone(client.signer)
        with self.assertRaises(FlowFiConfigError):
            client.withdraw("1")

    def test_client_methods_assemble_submit_poll_and_decode(self) -> None:
        server = MagicMock()
        prepared = MagicMock()
        prepared.to_xdr.return_value = "UNSIGNED_XDR"
        server.prepare_transaction.return_value = prepared
        server.send_transaction.return_value = SimpleNamespace(status="PENDING", hash="tx-hash-1")
        server.get_transaction.return_value = SimpleNamespace(status="SUCCESS", return_value=42)
        server.simulate_transaction.return_value = SimpleNamespace(error=None, results=[SimpleNamespace(xdr=900)])

        signer = MagicMock()
        signer.sign.return_value = "SIGNED_XDR"

        client = FlowFiClient(
            "https://soroban-testnet.stellar.org",
            "CTEST",
            network="testnet",
            signer=signer,
            server=server,
            poll_interval_secs=0.0,
        )

        # Patch StreamBuilder inside flowfi.client to avoid full stellar_sdk TransactionBuilder
        import flowfi.client as client_mod
        orig_builder = client_mod.StreamBuilder
        fake_builder = MagicMock()
        fake_builder.create_stream.return_value = fake_builder
        fake_builder.get_claimable_amount.return_value = fake_builder
        fake_builder.withdraw.return_value = fake_builder
        fake_builder.top_up_stream.return_value = fake_builder
        fake_builder.cancel_stream.return_value = fake_builder
        fake_builder.close_stream.return_value = fake_builder
        fake_builder.build.return_value = MagicMock()
        client_mod.StreamBuilder = MagicMock(return_value=fake_builder)
        try:
            self.assertEqual(client.create_stream("GRECIP", "CTOKEN", 1000, 60), {"stream_id": "42", "transaction_hash": "tx-hash-1"})
            self.assertEqual(client.get_claimable_amount("42"), {"stream_id": "42", "amount": "900"})
            self.assertEqual(client.withdraw("42"), {"stream_id": "42", "withdrawn": "42", "transaction_hash": "tx-hash-1"})
            self.assertEqual(client.top_up_stream("42", 500), {"stream_id": "42", "topped_up": "500", "transaction_hash": "tx-hash-1"})
            self.assertEqual(client.cancel_stream("42"), {"cancelled": "42", "transaction_hash": "tx-hash-1"})
            self.assertEqual(client.close_stream("42"), {"closed": "42", "transaction_hash": "tx-hash-1"})
        finally:
            client_mod.StreamBuilder = orig_builder


if __name__ == "__main__":
    unittest.main()

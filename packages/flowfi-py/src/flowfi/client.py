from __future__ import annotations

import time
from typing import Any

from stellar_sdk import SorobanServer, scval, xdr

from flowfi.builder import StreamBuilder
from flowfi.errors import (
    FlowFiConfigError,
    FlowFiContractError,
    FlowFiNetworkError,
    FlowFiPollRetryExhausted,
    FlowFiSimulationError,
)
from flowfi.networks import NETWORK_PASSPHRASES
from flowfi.signers import SignerProtocol


class FlowFiClient:
    """Synchronous FlowFi client for Soroban contract interaction."""

    def __init__(
        self,
        rpc_url: str,
        contract_id: str,
        network: str = "public",
        signer: SignerProtocol | None = None,
        *,
        server: Any | None = None,
        poll_interval_secs: float = 1.0,
        poll_timeout_secs: float = 30.0,
    ) -> None:
        if not rpc_url or not contract_id:
            raise FlowFiConfigError("rpc_url and contract_id are required")
        if network in NETWORK_PASSPHRASES:
            self._network_passphrase = NETWORK_PASSPHRASES[network]
        else:
            self._network_passphrase = network
        self.rpc_url = rpc_url
        self.contract_id = contract_id
        self.signer = signer
        self._server = server if server is not None else SorobanServer(rpc_url)
        self._poll_interval_secs = poll_interval_secs
        self._poll_timeout_secs = poll_timeout_secs

    def _require_signer(self) -> SignerProtocol:
        if self.signer is None:
            raise FlowFiConfigError("A signer is required for write operations")
        return self.signer

    @staticmethod
    def _decode_scval(raw: Any) -> Any:
        if raw is None:
            return None
        if isinstance(raw, str):
            return scval.to_native(xdr.SCVal.from_xdr(raw))
        if isinstance(raw, xdr.SCVal):
            return scval.to_native(raw)
        return raw

    def _simulate_read(self, builder: StreamBuilder) -> Any:
        tx = builder.build()
        try:
            sim = self._server.simulate_transaction(tx)
        except Exception as exc:  # noqa: BLE001
            raise FlowFiSimulationError(f"Simulation failed: {exc}") from exc

        error = getattr(sim, "error", None)
        if error:
            raise FlowFiSimulationError(f"Simulation returned error: {error}")

        results = getattr(sim, "results", None) or []
        if not results:
            return None
        return self._decode_scval(getattr(results[0], "xdr", None))

    def _submit_and_poll(self, builder: StreamBuilder) -> tuple[str, Any]:
        signer = self._require_signer()
        tx = builder.build()
        try:
            prepared = self._server.prepare_transaction(tx)
        except Exception as exc:  # noqa: BLE001
            raise FlowFiSimulationError(f"Transaction preparation failed: {exc}") from exc

        signed_xdr = signer.sign(prepared.to_xdr())
        try:
            sent = self._server.send_transaction(signed_xdr)
        except Exception as exc:  # noqa: BLE001
            raise FlowFiNetworkError(f"Failed to send transaction: {exc}") from exc

        status = getattr(sent, "status", None)
        tx_hash = getattr(sent, "hash", None)
        if status == "ERROR":
            raise FlowFiContractError(0, f"Transaction rejected: {getattr(sent, 'error_result_xdr', status)}")
        if not tx_hash:
            raise FlowFiNetworkError("send_transaction returned no transaction hash")

        deadline = time.monotonic() + self._poll_timeout_secs
        while True:
            tx_resp = self._server.get_transaction(tx_hash)
            tx_status = getattr(tx_resp, "status", None)
            if tx_status == "SUCCESS":
                ret = self._decode_scval(getattr(tx_resp, "return_value", None))
                return tx_hash, ret
            if tx_status == "FAILED":
                raise FlowFiContractError(0, f"Transaction {tx_hash} failed on-chain")
            if time.monotonic() >= deadline:
                raise FlowFiPollRetryExhausted(f"Timed out waiting for transaction {tx_hash}")
            time.sleep(self._poll_interval_secs)

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def create_stream(
        self,
        recipient: str,
        token: str,
        amount: int,
        duration: int,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Create a new payment stream and return its decoded on-chain stream ID."""
        signer = self._require_signer()
        builder = StreamBuilder(self.contract_id, self.rpc_url, self._network_passphrase, signer).create_stream(
            recipient=recipient, token=token, amount=amount, duration=duration
        )
        tx_hash, stream_id = self._submit_and_poll(builder)
        return {"stream_id": str(stream_id), "transaction_hash": tx_hash}

    def get_claimable_amount(self, stream_id: str) -> dict[str, Any]:
        """Query the claimable amount for a given stream via RPC simulation."""
        builder = StreamBuilder(self.contract_id, self.rpc_url, self._network_passphrase, self.signer).get_claimable_amount(
            stream_id=stream_id
        )
        amount = self._simulate_read(builder)
        return {"stream_id": str(stream_id), "amount": str(0 if amount is None else amount)}

    def withdraw(self, stream_id: str) -> dict[str, Any]:
        """Withdraw claimable funds from a stream."""
        signer = self._require_signer()
        builder = StreamBuilder(self.contract_id, self.rpc_url, self._network_passphrase, signer).withdraw(
            stream_id=stream_id
        )
        tx_hash, withdrawn = self._submit_and_poll(builder)
        return {"stream_id": str(stream_id), "withdrawn": str(0 if withdrawn is None else withdrawn), "transaction_hash": tx_hash}

    def top_up_stream(self, stream_id: str, amount: int) -> dict[str, Any]:
        """Top up a stream with additional funds."""
        signer = self._require_signer()
        builder = StreamBuilder(self.contract_id, self.rpc_url, self._network_passphrase, signer).top_up_stream(
            stream_id=stream_id, amount=amount
        )
        tx_hash, _ = self._submit_and_poll(builder)
        return {"stream_id": str(stream_id), "topped_up": str(amount), "transaction_hash": tx_hash}

    def cancel_stream(self, stream_id: str) -> dict[str, Any]:
        """Cancel a stream and refund remaining funds."""
        signer = self._require_signer()
        builder = StreamBuilder(self.contract_id, self.rpc_url, self._network_passphrase, signer).cancel_stream(
            stream_id=stream_id
        )
        tx_hash, _ = self._submit_and_poll(builder)
        return {"cancelled": str(stream_id), "transaction_hash": tx_hash}

    def close_stream(self, stream_id: str) -> dict[str, Any]:
        """Close a stream and return residual funds."""
        signer = self._require_signer()
        builder = StreamBuilder(self.contract_id, self.rpc_url, self._network_passphrase, signer).close_stream(
            stream_id=stream_id
        )
        tx_hash, _ = self._submit_and_poll(builder)
        return {"closed": str(stream_id), "transaction_hash": tx_hash}


class AsyncFlowFiClient:
    """Asynchronous FlowFi client wrapping :class:`FlowFiClient` in an executor."""

    def __init__(
        self,
        rpc_url: str,
        contract_id: str,
        network: str = "public",
        signer: SignerProtocol | None = None,
    ) -> None:
        self._client = FlowFiClient(rpc_url, contract_id, network, signer)

    async def create_stream(
        self,
        recipient: str,
        token: str,
        amount: int,
        duration: int,
        **kwargs: Any,
    ) -> dict[str, Any]:
        import asyncio

        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            None,
            lambda: self._client.create_stream(recipient, token, amount, duration, **kwargs),
        )

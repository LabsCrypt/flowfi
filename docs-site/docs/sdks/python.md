---
title: Python SDK
---

# Python SDK (`flowfi-py`)

The Python SDK lives in [`packages/flowfi-py`](https://github.com/LabsCrypt/flowfi/tree/main/packages/flowfi-py).
Its distribution name is `flowfi-py` and its import name is `flowfi`. It is not
published to PyPI yet, so install it from a checkout:

```bash
pip install ./packages/flowfi-py
```

```python
from flowfi import FlowFiClient, KeypairSigner

client = FlowFiClient(
    rpc_url="https://soroban-testnet.stellar.org",
    contract_id="C...STREAM_CONTRACT",
    network="testnet",          # "public" (default), "testnet", "futurenet" or a passphrase
    signer=KeypairSigner("S..."),
)

claimable = client.get_claimable_amount(stream_id="1")
withdrawal = client.withdraw(stream_id="1")
```

`FlowFiClient` exposes `create_stream`, `get_claimable_amount`, `withdraw`,
`top_up_stream`, `cancel_stream` and `close_stream`. `AsyncFlowFiClient` offers
the same methods as coroutines, and `StreamBuilder` builds the underlying
transactions directly. Each call builds the contract invocation and simulates
it against the RPC; `create_stream` also signs the envelope with the configured
signer and returns it as `envelope_xdr`. Results are plain `dict`s, and amounts
are integer stroops (`int`). Simulation failures raise `FlowFiSimulationError`;
all SDK errors, including `FlowFiContractError` (which carries the numeric
`StreamError` code), subclass `FlowFiError`.

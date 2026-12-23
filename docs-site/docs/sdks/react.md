---
title: React (`@flowfi/react`)
---

# React (`@flowfi/react`)

Hooks and components for dashboards built on FlowFi.

```tsx
import { FlowFiProvider, useClaimableBalance, useStream } from "@flowfi/react";

function App() {
  return (
    <FlowFiProvider
      rpcUrl="https://soroban-testnet.stellar.org"
      contractId="C...STREAM_CONTRACT"
      networkPassphrase="Test SDF Network ; September 2015"
    >
      <StreamCard streamId="1" />
    </FlowFiProvider>
  );
}

function StreamCard({ streamId }: { streamId: string }) {
  // Reads GET <endpoint>/:streamId from the FlowFi backend (default "/api/v1/streams").
  const { stream, isLoading, error } = useStream(streamId, "http://localhost:3001/v1/streams");
  const { claimable } = useClaimableBalance(stream, { intervalMs: 250 });

  if (isLoading) return <p>Loading…</p>;
  if (error || !stream) return <p>Stream not found</p>;
  return (
    <div>
      <h3>Stream #{streamId}</h3>
      <p>{claimable.toFixed(4)} claimable</p>
    </div>
  );
}
```

`useClaimableBalance(stream, { intervalMs, enabled })` computes the claimable
amount locally from the stream's rate and timestamps and re-renders every
`intervalMs` (100 ms by default); it returns `claimable` in whole-token units and
`claimableRaw` as a base-unit integer string. `useStream` returns
`{ stream, isLoading, error, refetch }`. Call `refetch` or combine it with the
[SSE feed](/backend/streams-sse) (`GET /v1/events/subscribe`) to pick up on-chain
changes. The package also exports `useCreateStream`, `useBatchWithdraw`,
`useStreamRunway`, `ClaimableTicker`, `StreamRunwayProgress` and
`StreamActionModal`.

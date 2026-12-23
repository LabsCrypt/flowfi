/**
 * Issue #2005: per-event failures must update the counters the health/admin
 * endpoints read, and a hung RPC endpoint must not stall a poll cycle forever.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rpc } from '@stellar/stellar-sdk';

const mocks = vi.hoisted(() => ({
  prisma: {
    indexerState: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    indexerDeadLetterEvent: { upsert: vi.fn() },
  },
  indexerService: {
    quarantineEvent: vi.fn().mockResolvedValue(undefined),
    publishIndexerLag: vi.fn(),
  },
}));

vi.mock('../src/lib/prisma.js', () => ({
  default: mocks.prisma,
  prisma: mocks.prisma,
}));

vi.mock('../src/services/indexerService.js', () => mocks.indexerService);

vi.mock('../src/services/sse.service.js', () => ({
  sseService: { broadcastToStream: vi.fn(), broadcastToUser: vi.fn() },
}));

vi.mock('../src/services/webhook.service.js', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/logger.js')>();
  return {
    ...actual,
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

import { SorobanEventWorker } from '../src/workers/soroban-event-worker.js';

function makeEvent(id: string): rpc.Api.EventResponse {
  return {
    id,
    type: 'contract',
    ledger: 100,
    ledgerClosedAt: '2024-01-01T00:00:00Z',
    txHash: `tx-${id}`,
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    topic: [{ sym: { toString: () => 'admin_transferred' } } as any],
    value: { type: 'scvMap', map: [] } as any,
  };
}

describe('SorobanEventWorker failure tracking (#2005)', () => {
  const previousTimeout = process.env.SOROBAN_RPC_TIMEOUT_MS;
  const previousContractId = process.env.STREAM_CONTRACT_ID;
  let worker: SorobanEventWorker;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.STREAM_CONTRACT_ID;
    delete process.env.SOROBAN_RPC_TIMEOUT_MS;
    worker = new SorobanEventWorker();
    mocks.prisma.indexerState.findUnique.mockResolvedValue({
      id: 'singleton',
      lastLedger: 100,
      lastCursor: 'cursor-100',
      updatedAt: new Date(),
    });
    mocks.prisma.indexerState.upsert.mockResolvedValue({});
  });

  afterEach(() => {
    if (previousTimeout === undefined) delete process.env.SOROBAN_RPC_TIMEOUT_MS;
    else process.env.SOROBAN_RPC_TIMEOUT_MS = previousTimeout;
    if (previousContractId === undefined) delete process.env.STREAM_CONTRACT_ID;
    else process.env.STREAM_CONTRACT_ID = previousContractId;
  });

  it('counts a failed event, stamps lastErrorAt and quarantines it', async () => {
    vi.spyOn((worker as any).server, 'getEvents').mockResolvedValue({
      events: [makeEvent('failed-1')],
    });
    vi.spyOn(worker, 'processEvent').mockRejectedValue(new Error('boom'));

    await (worker as any).fetchAndProcessEvents();

    const counters = worker.getEventCounters();
    expect(counters.eventsProcessed).toBe(0);
    expect(counters.eventsFailed).toBe(1);
    expect(counters.lastErrorAt).not.toBeNull();
    expect(mocks.indexerService.quarantineEvent).toHaveBeenCalledTimes(1);
  });

  it('marks the indexer degraded after repeated failures', async () => {
    vi.spyOn((worker as any).server, 'getEvents').mockResolvedValue({
      events: [makeEvent('failed-1'), makeEvent('failed-2'), makeEvent('failed-3')],
    });
    vi.spyOn(worker, 'processEvent').mockRejectedValue(new Error('boom'));

    await (worker as any).fetchAndProcessEvents();

    const counters = worker.getEventCounters();
    expect(counters.eventsFailed).toBe(3);
    expect(counters.degraded).toBe(true);
  });

  it('bounds a hung getEvents call with the configured RPC timeout', async () => {
    process.env.SOROBAN_RPC_TIMEOUT_MS = '20';
    const timedOutWorker = new SorobanEventWorker();
    const getEvents = vi
      .spyOn((timedOutWorker as any).server, 'getEvents')
      .mockImplementation(() => new Promise(() => undefined));

    await expect((timedOutWorker as any).fetchAndProcessEvents()).rejects.toThrow(
      /timed out/,
    );
    expect(getEvents).toHaveBeenCalledTimes(1);
  });
});

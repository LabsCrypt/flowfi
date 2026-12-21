import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  indexerDrain: vi.fn(),
  runwayDrain: vi.fn(),
  idempotencyDrain: vi.fn(),
  notificationDrain: vi.fn(),
  notificationStop: vi.fn(),
}));

vi.mock('../src/workers/soroban-event-worker.js', () => ({
  sorobanEventWorker: {
    start: vi.fn(),
    stop: vi.fn(),
    waitForDrain: mocks.indexerDrain,
  },
}));

vi.mock('../src/workers/notification-bot.worker.js', () => ({
  notificationBotWorker: {
    start: vi.fn(),
    stop: vi.fn(),
  },
}));

vi.mock('../src/workers/stream-runway-worker.js', () => ({
  startStreamRunwayWorker: vi.fn(() => 123),
  waitForStreamRunwayWorkerDrain: mocks.runwayDrain,
}));

vi.mock('../src/workers/idempotency-prune-worker.js', () => ({
  startIdempotencyPruneWorker: vi.fn(() => 456),
  waitForIdempotencyPruneWorkerDrain: mocks.idempotencyDrain,
}));

vi.mock('../src/workers/notification-bot.worker.js', () => ({
  notificationBotWorker: {
    stop: mocks.notificationStop,
    waitForDrain: mocks.notificationDrain,
  },
}));

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

import {
  startWorkers,
  stopWorkers,
  waitForWorkersDrain,
} from '../src/workers/index.js';
import { sorobanEventWorker } from '../src/workers/soroban-event-worker.js';

describe('Workers Index', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should start workers', async () => {
    await startWorkers();
    expect(sorobanEventWorker.start).toHaveBeenCalled();
    expect(notificationBotWorker.start).toHaveBeenCalledTimes(1);
  });

  it('should stop workers', () => {
    stopWorkers();
    expect(sorobanEventWorker.stop).toHaveBeenCalled();
    expect(mocks.notificationStop).toHaveBeenCalled();
  });

  it('drains the indexer and every non-indexer worker (#1999)', async () => {
    for (const drain of [
      mocks.indexerDrain,
      mocks.runwayDrain,
      mocks.idempotencyDrain,
      mocks.notificationDrain,
    ]) {
      drain.mockResolvedValue(undefined);
    }

    await waitForWorkersDrain();

    expect(mocks.indexerDrain).toHaveBeenCalledTimes(1);
    expect(mocks.runwayDrain).toHaveBeenCalledTimes(1);
    expect(mocks.idempotencyDrain).toHaveBeenCalledTimes(1);
    expect(mocks.notificationDrain).toHaveBeenCalledTimes(1);
  });

  it('waits for a slow non-indexer worker rather than returning early', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.indexerDrain.mockResolvedValue(undefined);
    mocks.runwayDrain.mockResolvedValue(undefined);
    mocks.idempotencyDrain.mockReturnValue(slow);
    mocks.notificationDrain.mockResolvedValue(undefined);

    let settled = false;
    const draining = waitForWorkersDrain().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release();
    await draining;
    expect(settled).toBe(true);
  });
});

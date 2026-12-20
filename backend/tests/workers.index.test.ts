import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startWorkers, stopWorkers } from '../src/workers/index.js';
import { sorobanEventWorker } from '../src/workers/soroban-event-worker.js';
import { notificationBotWorker } from '../src/workers/notification-bot.worker.js';

vi.mock('../src/workers/soroban-event-worker.js', () => ({
  sorobanEventWorker: {
    start: vi.fn(),
    stop: vi.fn(),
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
}));

vi.mock('../src/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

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
    expect(notificationBotWorker.stop).toHaveBeenCalledTimes(1);
  });
});

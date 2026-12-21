import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { prismaMock, dispatchMock, loggerMock } = vi.hoisted(() => ({
  prismaMock: { stream: { findMany: vi.fn() } },
  dispatchMock: vi.fn(),
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/lib/prisma.js', () => ({ prisma: prismaMock, default: prismaMock }));
vi.mock('../src/services/notification.service.js', () => ({
  notificationService: { dispatch: dispatchMock },
}));
vi.mock('../src/logger.js', () => ({ default: loggerMock }));

import {
  MAX_WARNED_ENTRIES,
  NotificationBotWorker,
} from '../src/workers/notification-bot.worker.js';

const NOW_MS = Date.UTC(2026, 0, 1);
const NOW_S = BigInt(Math.floor(NOW_MS / 1000));

function stream(id: number, endOffsetSeconds = 3600) {
  return {
    streamId: BigInt(id),
    sender: `GSENDER${id}`,
    endTime: NOW_S + BigInt(endOffsetSeconds),
  };
}

describe('NotificationBotWorker (Issue #2007)', () => {
  let worker: NotificationBotWorker;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    prismaMock.stream.findMany.mockResolvedValue([]);
    dispatchMock.mockResolvedValue(undefined);
    worker = new NotificationBotWorker();
  });

  afterEach(() => {
    worker.stop();
    vi.useRealTimers();
  });

  describe('lifecycle', () => {
    it('polls on the interval after start() and stops after stop()', async () => {
      worker.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(1);

      worker.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(1);
    });

    it('is idempotent: a second start() does not create a second timer', async () => {
      worker.start();
      worker.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(1);
    });

    it('unrefs its timer so it never keeps the process alive', () => {
      const unref = vi.fn();
      const spy = vi
        .spyOn(globalThis, 'setInterval')
        .mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);
      vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
      worker.start();
      expect(unref).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('logs poll failures instead of swallowing them', async () => {
      const failure = new Error('db down');
      prismaMock.stream.findMany.mockRejectedValueOnce(failure);
      worker.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(loggerMock.error).toHaveBeenCalledWith(
        '[NotificationBot] runway warning poll failed:',
        failure,
      );
    });

    it('does not start an overlapping poll while one is still running', async () => {
      let release!: () => void;
      prismaMock.stream.findMany.mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve([]))),
      );
      worker.start();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(1);

      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(2);
    });
  });

  describe('pollRunwayWarnings', () => {
    it('orders by streamId and pages with a streamId cursor', async () => {
      const page1 = Array.from({ length: 200 }, (_, i) => stream(i + 1));
      prismaMock.stream.findMany.mockResolvedValueOnce(page1).mockResolvedValueOnce([stream(201)]);

      await worker.pollRunwayWarnings();

      const [first, second] = prismaMock.stream.findMany.mock.calls.map((c) => c[0]);
      expect(first).toMatchObject({ orderBy: { streamId: 'asc' }, take: 200 });
      expect(first.cursor).toBeUndefined();
      expect(second).toMatchObject({
        orderBy: { streamId: 'asc' },
        cursor: { streamId: 200n },
        skip: 1,
      });
      expect(dispatchMock).toHaveBeenCalledTimes(201);
    });

    it('warns each stream once across polls', async () => {
      prismaMock.stream.findMany.mockResolvedValue([stream(1)]);
      await worker.pollRunwayWarnings();
      await worker.pollRunwayWarnings();
      expect(dispatchMock).toHaveBeenCalledTimes(1);
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RUNWAY_WARNING', address: 'GSENDER1' }),
      );
    });

    it('logs a failed dispatch, keeps going, and retries it next poll', async () => {
      prismaMock.stream.findMany.mockResolvedValue([stream(1), stream(2)]);
      dispatchMock.mockRejectedValueOnce(new Error('push lookup failed'));

      await worker.pollRunwayWarnings();
      expect(dispatchMock).toHaveBeenCalledTimes(2);
      expect(loggerMock.error).toHaveBeenCalledTimes(1);
      expect(worker.warnedCount).toBe(1);

      await worker.pollRunwayWarnings();
      expect(dispatchMock).toHaveBeenCalledTimes(3); // only stream 1 retried
      expect(worker.warnedCount).toBe(2);
    });

    it('prunes warnings once the stream end time has passed', async () => {
      prismaMock.stream.findMany.mockResolvedValueOnce([stream(1, 600)]);
      await worker.pollRunwayWarnings();
      expect(worker.warnedCount).toBe(1);

      vi.setSystemTime(NOW_MS + 601_000);
      prismaMock.stream.findMany.mockResolvedValueOnce([]);
      await worker.pollRunwayWarnings();
      expect(worker.warnedCount).toBe(0);
    });

    it(`never remembers more than ${MAX_WARNED_ENTRIES} warnings`, async () => {
      const total = MAX_WARNED_ENTRIES + 5;
      const all = Array.from({ length: total }, (_, i) => stream(i + 1));
      prismaMock.stream.findMany.mockImplementation(async (args: any) => {
        const start = args.cursor ? Number(args.cursor.streamId) : 0;
        return all.slice(start, start + args.take);
      });

      await worker.pollRunwayWarnings();

      expect(dispatchMock).toHaveBeenCalledTimes(total);
      expect(worker.warnedCount).toBe(MAX_WARNED_ENTRIES);
    });
  });
});

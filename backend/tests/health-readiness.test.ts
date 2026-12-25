import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

/**
 * Degraded readiness responses from GET /health (#1724): which dependency
 * failures turn the response into a 503, which only mark the body degraded,
 * the exact boundaries, and the body contract in each case.
 */

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    $queryRaw: vi.fn(),
    indexerState: { findUnique: vi.fn() },
  },
}));

vi.mock('../src/lib/prisma.js', () => ({ prisma: prismaMock, default: prismaMock }));

vi.mock('../src/workers/soroban-event-worker.js', () => ({
  sorobanEventWorker: { getEventCounters: vi.fn() },
  SorobanEventWorker: vi.fn(),
}));

vi.mock('../src/lib/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/redis.js')>()),
  getPublisher: vi.fn(() => null),
}));

vi.mock('../src/services/sorobanService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/sorobanService.js')>()),
  checkRpcHealth: vi.fn(async () => true),
  getLatestLedger: vi.fn(async () => 0),
}));

vi.mock('../src/lib/metrics.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/metrics.js')>()),
  setIndexerLedgers: vi.fn(),
}));

import type { Redis } from 'ioredis';
import app from '../src/app.js';
import logger from '../src/logger.js';
import { setIndexerLedgers } from '../src/lib/metrics.js';
import { getPublisher } from '../src/lib/redis.js';
import { checkRpcHealth, getLatestLedger } from '../src/services/sorobanService.js';
import { sorobanEventWorker } from '../src/workers/soroban-event-worker.js';

// A whole second, so lag in seconds is exact.
const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);
const CONTRACT = 'CSOME_CONTRACT_ADDRESS';

const healthyCounters = { eventsProcessed: 10, eventsFailed: 0, lastErrorAt: null, degraded: false };
const failingCounters = { eventsProcessed: 4, eventsFailed: 6, lastErrorAt: new Date(NOW - 1_000).toISOString(), degraded: true };

/** An indexer state row last updated `lagSeconds` before NOW. */
const stateRow = (lagSeconds: number, lastLedger = 1_000) => ({
  id: 'singleton',
  lastLedger,
  updatedAt: new Date(NOW - lagSeconds * 1000),
});

function mockRedis(ping: () => Promise<string>, status = 'ready') {
  const client = { status, ping: vi.fn(ping) };
  vi.mocked(getPublisher).mockReturnValue(client as unknown as Redis);
  return client;
}

const getHealth = () => request(app).get('/health');

describe('GET /health degraded readiness (#1724)', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('STREAM_CONTRACT_ID', CONTRACT);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.mocked(getPublisher).mockReturnValue(null);
    vi.mocked(checkRpcHealth).mockResolvedValue(true);
    vi.mocked(getLatestLedger).mockResolvedValue(1_000);
    vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValue(healthyCounters);
    prismaMock.$queryRaw.mockResolvedValue([{ '?column?': 1n }]);
    prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(0));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('indexer lag boundary', () => {
    it.each([
      [0, 200, 'ok'],
      [59, 200, 'ok'],
      [60, 200, 'ok'],
      [61, 503, 'degraded'],
      [3_600, 503, 'degraded'],
    ])('lag of %ds answers %d with indexer %s', async (lag, httpStatus, indexerStatus) => {
      prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(lag));

      const res = await getHealth();

      expect(res.status).toBe(httpStatus);
      expect(res.body.indexerLag).toBe(lag);
      expect(res.body.checks.indexer).toEqual({ status: indexerStatus, enabled: true, lagSeconds: lag });
      expect(res.body.status).toBe(httpStatus === 200 ? 'ok' : 'degraded');
    });

    it('never reports negative lag for a state row stamped in the future', async () => {
      prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(-30));

      const res = await getHealth();

      expect(res.status).toBe(200);
      expect(res.body.indexerLag).toBe(0);
    });
  });

  describe('indexer signals while the indexer is disabled', () => {
    it('stays 200 "ok" with a stale state row and a failure spike', async () => {
      vi.stubEnv('STREAM_CONTRACT_ID', '');
      prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(3_600));
      vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValue(failingCounters);

      const res = await getHealth();

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.checks.indexer).toEqual({ status: 'disabled', enabled: false, lagSeconds: 3_600 });
      // The counters are still reported for observability.
      expect(res.body.indexerDegraded).toBe(true);
      expect(res.body.eventsFailed).toBe(6);
    });

    it('does not ask the network for its latest ledger', async () => {
      vi.stubEnv('STREAM_CONTRACT_ID', '');

      const res = await getHealth();

      expect(getLatestLedger).not.toHaveBeenCalled();
      expect(res.body.indexerLedgerLag).toBeNull();
    });
  });

  describe('indexer dependency failures', () => {
    it('treats a failing state lookup like a cold start: 200 with no lag', async () => {
      prismaMock.indexerState.findUnique.mockRejectedValue(new Error('relation "IndexerState" does not exist'));

      const res = await getHealth();

      expect(res.status).toBe(200);
      expect(res.body.indexerLag).toBeNull();
      expect(res.body.checks.indexer).toEqual({ status: 'ok', enabled: true, lagSeconds: null });
      expect(JSON.stringify(res.body)).not.toContain('relation');
    });

    it('returns 503 on a failure spike even with zero lag', async () => {
      vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValue(failingCounters);

      const res = await getHealth();

      expect(res.status).toBe(503);
      expect(res.body.indexerLag).toBe(0);
      expect(res.body.checks.indexer.status).toBe('degraded');
      expect(res.body).toMatchObject({ indexerDegraded: true, eventsProcessed: 4, eventsFailed: 6, lastErrorAt: NOW - 1_000 });
    });

    it('returns 503 once when lag and failures are both degraded', async () => {
      prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(120));
      vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValue(failingCounters);

      const res = await getHealth();

      expect(res.status).toBe(503);
      expect(res.body.checks.indexer.status).toBe('degraded');
    });
  });

  describe('ledger lag', () => {
    it.each([
      ['behind the network', 990, 1_000, 10],
      ['caught up', 1_000, 1_000, 0],
      ['ahead of a stale network answer', 1_005, 1_000, 0],
    ])('is the ledger gap when %s', async (_label, lastLedger, networkLedger, expected) => {
      prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(5, lastLedger));
      vi.mocked(getLatestLedger).mockResolvedValue(networkLedger);

      const res = await getHealth();

      expect(res.body.indexerLedgerLag).toBe(expected);
      expect(setIndexerLedgers).toHaveBeenCalledWith(lastLedger, networkLedger);
    });

    it('counts from ledger 0 when there is no state row yet', async () => {
      prismaMock.indexerState.findUnique.mockResolvedValue(null);

      const res = await getHealth();

      expect(res.body.indexerLedgerLag).toBe(1_000);
      expect(setIndexerLedgers).toHaveBeenCalledWith(0, 1_000);
    });

    it('is null, without failing readiness, when the network tip is unavailable', async () => {
      vi.mocked(getLatestLedger).mockRejectedValue(new Error('rpc unreachable'));

      const res = await getHealth();

      expect(res.status).toBe(200);
      expect(res.body.indexerLedgerLag).toBeNull();
      expect(setIndexerLedgers).toHaveBeenCalledWith(1_000, 0);
    });
  });

  describe('optional dependencies', () => {
    it.each([['returns false', async () => false], ['rejects', async () => { throw new Error('boom'); }]])(
      'reports Soroban RPC down but stays 200 "ok" when its check %s',
      async (_label, impl) => {
        vi.mocked(checkRpcHealth).mockImplementation(impl);

        const res = await getHealth();

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('ok');
        expect(res.body.checks.sorobanRpc).toEqual({ status: 'down' });
      },
    );

    it.each(['connecting', 'reconnecting', 'end'])(
      'reports a configured Redis client in state "%s" as unavailable without pinging it',
      async (clientStatus) => {
        vi.stubEnv('REDIS_URL', 'redis://redis.internal:6379');
        const client = mockRedis(async () => 'PONG', clientStatus);

        const res = await getHealth();

        expect(client.ping).not.toHaveBeenCalled();
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('degraded');
        expect(res.body.redis).toBe('unavailable');
      },
    );

    it('returns 503 when Redis is down and the indexer is stale: Redis never masks a real failure', async () => {
      vi.stubEnv('REDIS_URL', 'redis://redis.internal:6379');
      mockRedis(async () => {
        throw new Error('Connection is closed.');
      });
      prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(90));

      const res = await getHealth();

      expect(res.status).toBe(503);
      expect(res.body.redis).toBe('unavailable');
      expect(res.body.checks.indexer.status).toBe('degraded');
    });
  });

  it('keeps the documented body contract on a 503', async () => {
    vi.stubEnv('REDIS_URL', 'redis://redis.internal:6379');
    mockRedis(async () => {
      throw new Error('ECONNREFUSED 10.0.0.5:6379');
    });
    prismaMock.$queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED postgresql://user:s3cret@db'));
    prismaMock.indexerState.findUnique.mockResolvedValue(stateRow(120, 900));
    vi.mocked(checkRpcHealth).mockResolvedValue(false);

    const res = await getHealth();

    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      status: 'degraded',
      db: 'disconnected',
      redis: 'unavailable',
      indexerEnabled: true,
      indexerLag: 120,
      indexerLedgerLag: 100,
      eventsProcessed: 10,
      eventsFailed: 0,
      lastErrorAt: null,
      indexerDegraded: false,
      uptime: expect.any(Number),
      checks: {
        database: { status: 'down' },
        indexer: { status: 'degraded', enabled: true, lagSeconds: 120 },
        redis: { status: 'unavailable' },
        sorobanRpc: { status: 'down' },
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|s3cret|10\.0\.0\.5/);
  });

  it('logs a database recovery once after an outage', async () => {
    // The route remembers the last status per component across requests, so
    // start from a known healthy probe before watching the logs.
    await getHealth();
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');

    prismaMock.$queryRaw.mockRejectedValue(new Error('down'));
    expect((await getHealth()).status).toBe(503);
    prismaMock.$queryRaw.mockResolvedValue([{ '?column?': 1n }]);
    expect((await getHealth()).status).toBe(200);
    await getHealth();

    const messages = (spy: typeof warn) => spy.mock.calls.map((call) => String(call[0]));
    expect(messages(warn).filter((m) => m === '[Health] database check failing')).toHaveLength(1);
    expect(messages(info).filter((m) => m === '[Health] database recovered')).toHaveLength(1);
  });
});

describe('GET /health HEALTHCHECK_TIMEOUT_MS boundaries (#1724)', () => {
  const never = <T>() => new Promise<T>(() => undefined);

  /** GET /health while stepping a fake setTimeout clock; returns the simulated time taken. */
  async function timedHealth() {
    let done = false;
    const pending = request(app)
      .get('/health')
      .then((res) => {
        done = true;
        return res;
      });
    let elapsedMs = 0;
    while (!done) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (done) break;
      await vi.advanceTimersByTimeAsync(10);
      elapsedMs += 10;
      if (elapsedMs > 5_000) throw new Error('/health did not respond within 5 s of simulated time');
    }
    return { res: await pending, elapsedMs };
  }

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('STREAM_CONTRACT_ID', '');
    vi.mocked(getPublisher).mockReturnValue(null);
    vi.mocked(checkRpcHealth).mockResolvedValue(true);
    vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValue(healthyCounters);
    prismaMock.indexerState.findUnique.mockResolvedValue(null);
    // The database never answers, so the response time is the probe timeout.
    prismaMock.$queryRaw.mockImplementation(never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['0', '-250', 'abc', '1.5', ''])('falls back to 800 ms for an invalid value %j', async (value) => {
    vi.stubEnv('HEALTHCHECK_TIMEOUT_MS', value);

    const { res, elapsedMs } = await timedHealth();

    expect(elapsedMs).toBeGreaterThanOrEqual(800);
    expect(elapsedMs).toBeLessThan(900);
    expect(res.status).toBe(503);
    expect(res.body.checks.database.status).toBe('timeout');
  });

  it('accepts the smallest valid value, 1 ms', async () => {
    vi.stubEnv('HEALTHCHECK_TIMEOUT_MS', '1');

    const { res, elapsedMs } = await timedHealth();

    expect(elapsedMs).toBeLessThan(100);
    expect(res.body.checks.database.status).toBe('timeout');
  });
});

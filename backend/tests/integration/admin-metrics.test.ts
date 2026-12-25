/**
 * Integration tests for GET /v1/admin/metrics.
 *
 * Mocks the Prisma client, SSE service, and Redis-backed cache so the
 * endpoint can be exercised in CI without a database. Admin auth is
 * bypassed by stubbing the middleware to a no-op.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// vi.mock calls are hoisted, so any references must come from vi.hoisted().
const mocks = vi.hoisted(() => {
  return {
    sseService: {
      broadcastToStream: vi.fn(),
      broadcastToUser: vi.fn(),
      addClient: vi.fn(),
      removeClient: vi.fn(),
      getClientCount: vi.fn().mockReturnValue(7),
      getActiveIpCount: vi.fn().mockReturnValue(2),
      getPerIpPeakConnections: vi.fn().mockReturnValue(3),
      getMaxConnections: vi.fn().mockReturnValue(10000),
      checkCapacity: vi.fn().mockReturnValue({ allowed: true }),
      isShuttingDown: vi.fn().mockReturnValue(false),
      initRedisSubscription: vi.fn().mockResolvedValue(undefined),
    },
    cache: {
      get: vi.fn().mockReturnValue(null),
      set: vi.fn(),
      del: vi.fn(),
      getMetadata: vi.fn(),
      getStats: vi.fn().mockReturnValue({
        hits: 0,
        misses: 0,
        hitRate: 0,
        itemCount: 0,
      }),
      cleanup: vi.fn(),
    },
    prisma: {
      stream: {
        count: vi.fn(),
        findMany: vi.fn(),
      },
      streamEvent: {
        count: vi.fn(),
        findMany: vi.fn(),
      },
      indexerState: {
        findUnique: vi.fn(),
      },
      $queryRaw: vi.fn(),
      $disconnect: vi.fn(),
    },
    pool: {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
    },
  };
});

// The admin limiter allows 30 requests a minute per IP, and this file sends
// more than that from one IP, so later tests would get 429s instead of the
// behaviour they assert. Its limits are covered in admin-rate-limiter.test.ts.
vi.mock('../../src/middleware/admin-rate-limiter.middleware.js', () => ({
  adminRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('../../src/services/sse.service.js', () => ({
  sseService: mocks.sseService,
  SSEService: vi.fn(() => mocks.sseService),
}));

vi.mock('../../src/lib/redis.js', () => ({
  cache: mocks.cache,
  isRedisAvailable: vi.fn().mockReturnValue(false),
  getPublisher: vi.fn().mockReturnValue(null),
  getSubscriber: vi.fn().mockReturnValue(null),
  connectRedis: vi.fn().mockResolvedValue(undefined),
  disconnectRedis: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/lib/prisma.js', () => ({
  default: mocks.prisma,
  prisma: mocks.prisma,
  pool: mocks.pool,
}));

vi.mock('../../src/middleware/auth.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/middleware/auth.js')>(
    '../../src/middleware/auth.js',
  );
  return actual;
});

vi.mock('../../src/services/indexerService.js', () => ({
  getIndexerStatus: vi.fn().mockResolvedValue({}),
  resetIndexer: vi.fn().mockResolvedValue(undefined),
  replayFromLedger: vi.fn().mockResolvedValue(undefined),
  previewReset: vi.fn().mockResolvedValue({}),
  previewReplay: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../src/workers/soroban-event-worker.js', () => ({
  sorobanEventWorker: {
    getEventCounters: vi.fn().mockReturnValue({
      eventsProcessed: 0,
      eventsFailed: 0,
      lastErrorAt: null,
      degraded: false,
    }),
  },
  SorobanEventWorker: vi.fn(),
}));

// ─── Import app and auth after mocks are registered ──────────────────────────

import app from '../../src/app.js';
import { sorobanEventWorker } from '../../src/workers/soroban-event-worker.js';
import { signJwt } from '../../src/middleware/auth.js';
import {
  getIndexerStatus,
  resetIndexer,
  replayFromLedger,
  previewReset,
  previewReplay,
} from '../../src/services/indexerService.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ADMIN_PUBLIC_KEY = 'GADMIN12345678901234567890123456789012345678901234567890';
const NON_ADMIN_PUBLIC_KEY = 'GUSER12345678901234567890123456789012345678901234567890';

function createToken(publicKey: string = ADMIN_PUBLIC_KEY): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    sub: publicKey,
    iat: now,
    exp: now + 3600,
    iss: 'flowfi-api',
    aud: 'flowfi-api',
  });
}

function setupCounts({
  total = 10,
  active = 6,
  paused = 1,
  cancelled = 2,
  completed = 1,
}: Partial<Record<'total' | 'active' | 'paused' | 'cancelled' | 'completed', number>> = {}) {
  // Order in admin.routes.ts: active -> paused -> total -> cancelled -> completed.
  mocks.prisma.stream.count
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(paused)
    .mockResolvedValueOnce(total)
    .mockResolvedValueOnce(cancelled)
    .mockResolvedValueOnce(completed);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GET /v1/events/stats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ADMIN_PUBLIC_KEY = ADMIN_PUBLIC_KEY;
  });

  it('enforces requireAdmin (401 without token, 403 with non-admin token)', async () => {
    const noTokenRes = await request(app).get('/v1/events/stats');
    expect(noTokenRes.status).toBe(401);

    const nonAdminRes = await request(app)
      .get('/v1/events/stats')
      .set('Authorization', `Bearer ${createToken(NON_ADMIN_PUBLIC_KEY)}`);
    expect(nonAdminRes.status).toBe(403);

    const adminRes = await request(app)
      .get('/v1/events/stats')
      .set('Authorization', `Bearer ${createToken()}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body).toMatchObject({
      activeConnections: expect.any(Number),
      activeIps: expect.any(Number),
      perIpPeakConnections: expect.any(Number),
      maxConnections: expect.any(Number),
      timestamp: expect.any(String),
    });
  });
});

describe('GET /v1/admin/metrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ADMIN_PUBLIC_KEY = ADMIN_PUBLIC_KEY;
    mocks.cache.get.mockReturnValue(null);
    mocks.prisma.streamEvent.count.mockResolvedValue(0);
    mocks.prisma.indexerState.findUnique.mockResolvedValue(null);
    // The three aggregations (fees all-time, fees last 24h, withdrawn volume)
    // run as raw SQL aggregates; default to empty results so tests that don't
    // care about them see zeroed metrics.
    mocks.prisma.$queryRaw.mockResolvedValue([]);
  });

  it('returns the snake_case summary required by the public contract', async () => {
    setupCounts({ total: 12, active: 7, paused: 2, cancelled: 2, completed: 1 });
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([
        { token: 'XLM', total: '300' },
        { token: 'USDC', total: '450' },
      ])
      .mockResolvedValueOnce([{ token: 'XLM', total: '120' }])
      .mockResolvedValueOnce([{ total: '2000' }]);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total_streams: 12,
      active_streams: 7,
      paused_streams: 2,
      completed_streams: 1,
      cancelled_streams: 2,
      total_volume_streamed: '2000',
    });
  });

  it('preserves precision for very large i128 withdrawn sums', async () => {
    setupCounts();
    // Two values whose sum overflows JS safe-integer range — must round-trip
    // as the exact string (summed in Postgres via numeric).
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: '18014398509481986' }]);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.total_volume_streamed).toBe('18014398509481986');
  });

  it('aggregates fees by token from SQL GROUP BY results (all-time and last 24h)', async () => {
    setupCounts();
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([
        { token: 'XLM', total: '1000000000' },
        { token: 'USDC', total: '250000000' },
        { token: 'unknown', total: '5' },
      ])
      .mockResolvedValueOnce([{ token: 'XLM', total: '75000000' }])
      .mockResolvedValueOnce([{ total: '0' }]);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.fees).toEqual({
      totalFeesCollectedByToken: {
        XLM: '1000000000',
        USDC: '250000000',
        unknown: '5',
      },
      feesLast24h: { XLM: '75000000' },
    });
  });

  it('computes volume/fee metrics via a constant number of aggregate queries (no row-by-row fetching)', async () => {
    setupCounts();
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: '42' }]);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    // Exactly three aggregate queries (fees all-time, fees last 24h, volume)
    // regardless of how many rows exist — sub-linear, constant round-trips.
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(3);
    expect(mocks.prisma.stream.findMany).not.toHaveBeenCalled();
    expect(mocks.prisma.streamEvent.findMany).not.toHaveBeenCalled();
  });

  it('caches the response for 60 seconds', async () => {
    setupCounts({ total: 4, active: 4 });

    const first = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);
    expect(first.status).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');

    expect(mocks.cache.set).toHaveBeenCalledTimes(1);
    expect(mocks.cache.set).toHaveBeenCalledWith(
      'admin:metrics',
      expect.objectContaining({ total_streams: 4 }),
      60,
    );
  });

  it('serves a cached response without re-querying the database', async () => {
    const cachedPayload = {
      total_streams: 99,
      active_streams: 50,
      paused_streams: 5,
      completed_streams: 30,
      cancelled_streams: 14,
      total_volume_streamed: '123456789',
      indexer: {
        lastLedger: 10,
        lagSeconds: 1,
        lastUpdated: null,
        eventsProcessed: 0,
        eventsFailed: 0,
        lastErrorAt: null,
        degraded: false,
      },
    };
    mocks.cache.get.mockReturnValueOnce(cachedPayload);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('HIT');
    expect(res.body).toMatchObject(cachedPayload);
    expect(mocks.prisma.stream.count).not.toHaveBeenCalled();
    expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('exposes indexer event-processing counters and degraded signal (#844)', async () => {
    setupCounts();
    vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValueOnce({
      eventsProcessed: 40,
      eventsFailed: 12,
      lastErrorAt: '2026-07-27T08:00:00.000Z',
      degraded: true,
    });

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.indexer).toMatchObject({
      eventsProcessed: 40,
      eventsFailed: 12,
      lastErrorAt: '2026-07-27T08:00:00.000Z',
      degraded: true,
    });
  });

  it('merges live indexer counters into a cached metrics response', async () => {
    mocks.cache.get.mockReturnValueOnce({
      total_streams: 1,
      indexer: {
        lastLedger: 5,
        lagSeconds: 2,
        lastUpdated: null,
        eventsProcessed: 0,
        eventsFailed: 0,
        lastErrorAt: null,
        degraded: false,
      },
    });
    vi.mocked(sorobanEventWorker.getEventCounters).mockReturnValueOnce({
      eventsProcessed: 9,
      eventsFailed: 3,
      lastErrorAt: '2026-07-27T09:00:00.000Z',
      degraded: true,
    });

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('HIT');
    expect(res.body.indexer).toMatchObject({
      lastLedger: 5,
      eventsProcessed: 9,
      eventsFailed: 3,
      lastErrorAt: '2026-07-27T09:00:00.000Z',
      degraded: true,
    });
  });

  it('includes a calculatedAt timestamp in valid ISO 8601 format (#1240)', async () => {
    setupCounts({ total: 5, active: 3 });
    mocks.cache.getMetadata.mockReturnValue({
      createdAt: '2026-08-01T00:00:00.000Z',
      expiresAt: '2026-08-01T00:01:00.000Z',
    });

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(typeof res.body.calculatedAt).toBe('string');
    expect(res.body.calculatedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(Date.parse(res.body.calculatedAt)).not.toBeNaN();
    // Reflects when the aggregation ran, not when the response was serialized.
    expect(res.body.calculatedAt).toBe('2026-08-01T00:00:00.000Z');
    expect(res.body.calculatedAt).not.toBe(new Date().toISOString());
  });

  it('keeps calculatedAt stable across responses served from the same cache entry (#1240)', async () => {
    const cachedPayload = {
      total_streams: 99,
      active_streams: 50,
      paused_streams: 5,
      completed_streams: 30,
      cancelled_streams: 14,
      total_volume_streamed: '123456789',
      indexer: {
        lastLedger: 10,
        lagSeconds: 1,
        lastUpdated: null,
        eventsProcessed: 0,
        eventsFailed: 0,
        lastErrorAt: null,
        degraded: false,
      },
    };
    const aggregationTime = '2026-08-01T00:00:00.000Z';
    mocks.cache.get.mockReturnValue(cachedPayload);
    mocks.cache.getMetadata.mockReturnValue({
      createdAt: aggregationTime,
      expiresAt: '2026-08-01T00:01:00.000Z',
    });

    const first = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);
    const second = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers['x-cache']).toBe('HIT');
    expect(second.headers['x-cache']).toBe('HIT');
    // Both requests served from the same cache entry: calculatedAt must equal
    // the aggregation time and must NOT drift to "now" on each call.
    expect(first.body.calculatedAt).toBe(aggregationTime);
    expect(second.body.calculatedAt).toBe(aggregationTime);
    expect(second.body.calculatedAt).toEqual(first.body.calculatedAt);
    expect(second.body.calculatedAt).not.toBe(new Date().toISOString());
  });
});

describe('GET /v1/admin/indexer/status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ADMIN_PUBLIC_KEY = ADMIN_PUBLIC_KEY;
  });

  it('enforces requireAdmin (401 without token, 403 with non-admin token)', async () => {
    const noTokenRes = await request(app).get('/v1/admin/indexer/status');
    expect(noTokenRes.status).toBe(401);

    const nonAdminRes = await request(app)
      .get('/v1/admin/indexer/status')
      .set('Authorization', `Bearer ${createToken(NON_ADMIN_PUBLIC_KEY)}`);
    expect(nonAdminRes.status).toBe(403);
    expect(nonAdminRes.body.error.code).toBe('FORBIDDEN');
  });

  it('returns status 200 with indexer status data for admin', async () => {
    const mockStatus = {
      lastLedger: 12345,
      lastCursor: 'cursor_abc',
      updatedAt: '2026-08-08T00:00:00.000Z',
      lagSeconds: 12,
    };
    vi.mocked(getIndexerStatus).mockResolvedValueOnce(mockStatus as any);

    const res = await request(app)
      .get('/v1/admin/indexer/status')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(mockStatus);
    expect(getIndexerStatus).toHaveBeenCalledTimes(1);
  });

  it('returns status 500 if getIndexerStatus throws', async () => {
    vi.mocked(getIndexerStatus).mockRejectedValueOnce(new Error('DB failure'));

    const res = await request(app)
      .get('/v1/admin/indexer/status')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to fetch indexer status', requestId: expect.any(String) } });
  });
});

const RESET_LEDGER_ERROR = 'ledger must be a non-negative integer no greater than 4294967295';

describe('POST /v1/admin/indexer/reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ADMIN_PUBLIC_KEY = ADMIN_PUBLIC_KEY;
    vi.mocked(resetIndexer).mockResolvedValue(undefined);
  });

  it('enforces requireAdmin (401 without token, 403 with non-admin token)', async () => {
    const noTokenRes = await request(app)
      .post('/v1/admin/indexer/reset')
      .send({ ledger: 100 });
    expect(noTokenRes.status).toBe(401);

    const nonAdminRes = await request(app)
      .post('/v1/admin/indexer/reset')
      .set('Authorization', `Bearer ${createToken(NON_ADMIN_PUBLIC_KEY)}`)
      .send({ ledger: 100 });
    expect(nonAdminRes.status).toBe(403);
  });

  it('returns 400 when ledger is missing, negative, or non-integer', async () => {
    const cases = [
      {},
      { ledger: -1 },
      { ledger: -100 },
      { ledger: 12.34 },
      { ledger: 'not-a-number' },
    ];

    for (const body of cases) {
      const res = await request(app)
        .post('/v1/admin/indexer/reset')
        .set('Authorization', `Bearer ${createToken()}`)
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: { code: 'BAD_REQUEST', message: RESET_LEDGER_ERROR, requestId: expect.any(String) } });
    }

    expect(resetIndexer).not.toHaveBeenCalled();
  });

  // #1726: values that Number() would coerce into some other ledger.
  it.each([
    ['null', { ledger: null }],
    ['an empty string', { ledger: '' }],
    ['a boolean', { ledger: true }],
    ['an array', { ledger: [5] }],
    ['an object', { ledger: { value: 5 } }],
    ['a hex string', { ledger: '0x10' }],
    ['an exponent string', { ledger: '1e3' }],
    ['a padded string', { ledger: ' 12 ' }],
    ['a signed string', { ledger: '+5' }],
    ['a fractional string', { ledger: '12.0' }],
    ['an unsafe integer', { ledger: 2 ** 53 + 2 }],
    ['a value above uint32', { ledger: 4_294_967_296 }],
    ['a digit string above uint32', { ledger: '4294967296' }],
    ['a very long digit string', { ledger: '9'.repeat(40) }],
    ['Infinity sent as a string', { ledger: 'Infinity' }],
  ])('rejects %s with 400 and never resets or previews', async (_label, body) => {
    const res = await request(app)
      .post('/v1/admin/indexer/reset')
      .set('Authorization', `Bearer ${createToken()}`)
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'BAD_REQUEST', message: RESET_LEDGER_ERROR });
    expect(resetIndexer).not.toHaveBeenCalled();
    expect(previewReset).not.toHaveBeenCalled();
  });

  it('rejects an invalid ledger on a dry run too', async () => {
    const res = await request(app)
      .post('/v1/admin/indexer/reset?dryRun=true')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ ledger: -1 });

    expect(res.status).toBe(400);
    expect(previewReset).not.toHaveBeenCalled();
  });

  it('accepts the uint32 boundaries', async () => {
    for (const ledger of [0, 4_294_967_295, '4294967295']) {
      const res = await request(app)
        .post('/v1/admin/indexer/reset')
        .set('Authorization', `Bearer ${createToken()}`)
        .send({ ledger });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, lastLedger: Number(ledger) });
    }
    expect(resetIndexer).toHaveBeenLastCalledWith(4_294_967_295);
  });

  it('returns 500 with the error envelope when the dry-run preview fails', async () => {
    vi.mocked(previewReset).mockRejectedValueOnce(new Error('database unavailable'));

    const res = await request(app)
      .post('/v1/admin/indexer/reset?dryRun=true')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ ledger: 10 });

    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'Reset failed' });
    expect(resetIndexer).not.toHaveBeenCalled();
  });

  it('returns 200 and calls resetIndexer with parsed ledger for valid requests', async () => {
    const validCases = [
      { body: { ledger: 500 }, expected: 500 },
      { body: { ledger: 0 }, expected: 0 },
      { body: { ledger: '123' }, expected: 123 },
    ];

    for (const { body, expected } of validCases) {
      const res = await request(app)
        .post('/v1/admin/indexer/reset')
        .set('Authorization', `Bearer ${createToken()}`)
        .send(body);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, lastLedger: expected });
      expect(resetIndexer).toHaveBeenCalledWith(expected);
    }
  });

  it('returns 500 when resetIndexer throws an error', async () => {
    vi.mocked(resetIndexer).mockRejectedValueOnce(new Error('Reset operation failed'));

    const res = await request(app)
      .post('/v1/admin/indexer/reset')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ ledger: 100 });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Reset failed', requestId: expect.any(String) } });
  });

  it('returns a dry-run preview without calling resetIndexer when dryRun=true', async () => {
    const preview = {
      currentLastLedger: 1000,
      currentLastCursor: 'cursor_xyz',
      targetLastLedger: 500,
    };
    vi.mocked(previewReset).mockResolvedValueOnce(preview);

    const res = await request(app)
      .post('/v1/admin/indexer/reset?dryRun=true')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ ledger: 500 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dryRun: true, preview });
    expect(previewReset).toHaveBeenCalledWith(500);
    expect(resetIndexer).not.toHaveBeenCalled();
  });

  it('treats non-true dryRun values as a real reset', async () => {
    const res = await request(app)
      .post('/v1/admin/indexer/reset?dryRun=false')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ ledger: 300 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, lastLedger: 300 });
    expect(resetIndexer).toHaveBeenCalledWith(300);
    expect(previewReset).not.toHaveBeenCalled();
  });

  it('returns 500 when previewReset throws for a dry-run request', async () => {
    vi.mocked(previewReset).mockRejectedValueOnce(new Error('Preview failed'));

    const res = await request(app)
      .post('/v1/admin/indexer/reset?dryRun=true')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ ledger: 500 });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Reset failed', requestId: expect.any(String) } });
    expect(resetIndexer).not.toHaveBeenCalled();
  });
});

describe('POST /v1/admin/indexer/replay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ADMIN_PUBLIC_KEY = ADMIN_PUBLIC_KEY;
    vi.mocked(replayFromLedger).mockResolvedValue(undefined as any);
  });

  it('enforces requireAdmin (401 without token, 403 with non-admin token)', async () => {
    const noTokenRes = await request(app).post('/v1/admin/indexer/replay?from_ledger=100');
    expect(noTokenRes.status).toBe(401);

    const nonAdminRes = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=100')
      .set('Authorization', `Bearer ${createToken(NON_ADMIN_PUBLIC_KEY)}`);
    expect(nonAdminRes.status).toBe(403);
  });

  it('returns 400 when from_ledger query parameter is missing, negative, or non-integer', async () => {
    const queryUrls = [
      '/v1/admin/indexer/replay',
      '/v1/admin/indexer/replay?from_ledger=-1',
      '/v1/admin/indexer/replay?from_ledger=-50',
      '/v1/admin/indexer/replay?from_ledger=3.14',
      '/v1/admin/indexer/replay?from_ledger=invalid',
    ];

    for (const url of queryUrls) {
      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${createToken()}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: { code: 'BAD_REQUEST', message: 'from_ledger must be a non-negative integer', requestId: expect.any(String) } });
    }

    expect(replayFromLedger).not.toHaveBeenCalled();
  });

  it('returns 202 and calls replayFromLedger with parsed from_ledger for valid requests', async () => {
    const validCases = [
      { url: '/v1/admin/indexer/replay?from_ledger=200', expected: 200 },
      { url: '/v1/admin/indexer/replay?from_ledger=0', expected: 0 },
    ];

    for (const { url, expected } of validCases) {
      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${createToken()}`);

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ ok: true, replayingFrom: expected });
      expect(replayFromLedger).toHaveBeenCalledWith(expected);
    }
  });

  it('returns 500 when replayFromLedger throws an error', async () => {
    vi.mocked(replayFromLedger).mockRejectedValueOnce(new Error('Replay operation failed'));

    const res = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=200')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Replay failed', requestId: expect.any(String) } });
  });

  it('returns a dry-run preview without triggering a replay when dryRun=true', async () => {
    const preview = {
      fromLedger: 200,
      currentLastLedger: 1000,
      currentLastCursor: 'cursor_xyz',
      eventCount: 42,
      minLedgerInReplayRange: 210,
      maxLedgerInReplayRange: 999,
    };
    vi.mocked(previewReplay).mockResolvedValueOnce(preview);

    const res = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=200&dryRun=true')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dryRun: true, preview });
    expect(previewReplay).toHaveBeenCalledWith(200);
    expect(replayFromLedger).not.toHaveBeenCalled();
  });

  it('treats non-true dryRun values as a real replay', async () => {
    const res = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=200&dryRun=false')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, replayingFrom: 200 });
    expect(replayFromLedger).toHaveBeenCalledWith(200);
    expect(previewReplay).not.toHaveBeenCalled();
  });

  it('returns 500 when previewReplay throws for a dry-run request', async () => {
    vi.mocked(previewReplay).mockRejectedValueOnce(new Error('Preview failed'));

    const res = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=200&dryRun=true')
      .set('Authorization', `Bearer ${createToken()}`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Replay failed', requestId: expect.any(String) } });
    expect(replayFromLedger).not.toHaveBeenCalled();
  });
});


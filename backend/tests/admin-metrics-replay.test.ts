/**
 * Focused route tests for admin metrics aggregation edge cases (#1725)
 * and admin replay authorization & audit output (#1727).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import * as StellarSdk from '@stellar/stellar-sdk';
import Transport from 'winston-transport';

const mocks = vi.hoisted(() => ({
  sseService: {
    broadcastToStream: vi.fn(),
    broadcastToUser: vi.fn(),
    addClient: vi.fn(),
    removeClient: vi.fn(),
    getClientCount: vi.fn().mockReturnValue(0),
    getActiveIpCount: vi.fn().mockReturnValue(0),
    getPerIpPeakConnections: vi.fn().mockReturnValue(0),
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
    getStats: vi.fn().mockReturnValue({ hits: 0, misses: 0, hitRate: 0, itemCount: 0 }),
    cleanup: vi.fn(),
  },
  prisma: {
    stream: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
    streamEvent: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
    indexerState: { findUnique: vi.fn().mockResolvedValue(null) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $disconnect: vi.fn().mockResolvedValue(undefined),
  },
  pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
  replayFromLedger: vi.fn().mockResolvedValue('replay-req-123'),
  previewReplay: vi.fn().mockResolvedValue({ fromLedger: 100, estimatedEvents: 5 }),
}));

vi.mock('../src/services/sse.service.js', () => ({
  sseService: mocks.sseService,
  SSEService: vi.fn(() => mocks.sseService),
}));

vi.mock('../src/lib/redis.js', () => ({
  cache: mocks.cache,
  isRedisAvailable: vi.fn().mockReturnValue(false),
  getPublisher: vi.fn().mockReturnValue(null),
  getSubscriber: vi.fn().mockReturnValue(null),
  connectRedis: vi.fn().mockResolvedValue(undefined),
  disconnectRedis: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/lib/prisma.js', () => ({
  default: mocks.prisma,
  prisma: mocks.prisma,
  pool: mocks.pool,
}));

vi.mock('../src/lib/pg-pool.js', () => ({
  getPoolMetrics: vi.fn().mockReturnValue({ totalCount: 0, idleCount: 0, waitingCount: 0 }),
}));

vi.mock('../src/services/indexerService.js', () => ({
  getIndexerStatus: vi.fn().mockResolvedValue({}),
  resetIndexer: vi.fn().mockResolvedValue(undefined),
  replayFromLedger: mocks.replayFromLedger,
  previewReset: vi.fn().mockResolvedValue({}),
  previewReplay: mocks.previewReplay,
}));

vi.mock('../src/workers/soroban-event-worker.js', () => ({
  sorobanEventWorker: {
    getEventCounters: vi.fn().mockReturnValue({
      eventsProcessed: 0,
      eventsFailed: 0,
      lastErrorAt: null,
      degraded: false,
    }),
    runExclusive: vi.fn((fn: () => unknown) => fn()),
  },
  SorobanEventWorker: vi.fn(),
}));

import app from '../src/app.js';
import logger from '../src/logger.js';
import { signJwt } from '../src/middleware/auth.js';

function createToken(publicKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    sub: publicKey,
    iat: now,
    exp: now + 3600,
    iss: 'flowfi-api',
    aud: 'flowfi-api',
  });
}

class MemoryTransport extends Transport {
  entries: Array<Record<string, unknown>> = [];
  log(info: Record<string, unknown>, cb: () => void) {
    this.entries.push(info);
    cb();
  }
}

describe('Admin metrics aggregation edge cases (#1725) & replay auth/audit (#1727)', () => {
  const adminKey = StellarSdk.Keypair.random().publicKey();
  const userKey = StellarSdk.Keypair.random().publicKey();
  let origAdminPublicKey: string | undefined;
  let origJwtSecret: string | undefined;
  let transport: MemoryTransport;

  beforeEach(() => {
    vi.clearAllMocks();
    origAdminPublicKey = process.env.ADMIN_PUBLIC_KEY;
    origJwtSecret = process.env.JWT_SECRET;
    process.env.ADMIN_PUBLIC_KEY = adminKey;
    process.env.JWT_SECRET = 'test-secret-for-admin-tests-at-least-32-chars';
    mocks.cache.get.mockReturnValue(null);
    transport = new MemoryTransport();
    logger.add(transport);
  });

  afterEach(() => {
    logger.remove(transport);
    process.env.ADMIN_PUBLIC_KEY = origAdminPublicKey;
    process.env.JWT_SECRET = origJwtSecret;
  });

  it('handles empty datasets in GET /v1/admin/metrics', async () => {
    mocks.prisma.stream.count.mockResolvedValue(0);
    mocks.prisma.streamEvent.count.mockResolvedValue(0);
    mocks.prisma.indexerState.findUnique.mockResolvedValue(null);
    mocks.prisma.$queryRaw.mockResolvedValue([]);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken(adminKey)}`);

    expect(res.status).toBe(200);
    expect(res.body.total_streams).toBe(0);
    expect(res.body.total_volume_streamed).toBe('0');
    expect(res.body.fees.totalFeesCollectedByToken).toEqual({});
    expect(res.body.fees.feesLast24h).toEqual({});
  });

  it('aggregates mixed tokens, unknown fallback metadata, and bigint totals in GET /v1/admin/metrics', async () => {
    mocks.prisma.stream.count.mockResolvedValue(4);
    mocks.prisma.streamEvent.count.mockResolvedValue(2);
    mocks.prisma.indexerState.findUnique.mockResolvedValue({ lastLedger: 500, updatedAt: new Date() });
    mocks.prisma.$queryRaw
      .mockResolvedValueOnce([
        { token: 'USDC', total: '123456789012345678901234' },
        { token: 'unknown', total: '500' },
      ])
      .mockResolvedValueOnce([{ token: 'XLM', total: '9000000' }])
      .mockResolvedValueOnce([{ total: '999999999999999999999999999' }]);

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken(adminKey)}`);

    expect(res.status).toBe(200);
    expect(res.body.total_volume_streamed).toBe('999999999999999999999999999');
    expect(res.body.fees.totalFeesCollectedByToken).toEqual({
      USDC: '123456789012345678901234',
      unknown: '500',
    });
    expect(res.body.fees.feesLast24h).toEqual({ XLM: '9000000' });
  });

  it('returns 500 when metrics database query fails', async () => {
    mocks.prisma.stream.count.mockRejectedValueOnce(new Error('db down'));

    const res = await request(app)
      .get('/v1/admin/metrics')
      .set('Authorization', `Bearer ${createToken(adminKey)}`);

    expect(res.status).toBe(500);
  });

  it('enforces auth, validates from_ledger, supports dryRun, and emits audit log on POST /v1/admin/indexer/replay', async () => {
    const noAuth = await request(app).post('/v1/admin/indexer/replay?from_ledger=10');
    expect(noAuth.status).toBe(401);

    const nonAdmin = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=10')
      .set('Authorization', `Bearer ${createToken(userKey)}`);
    expect(nonAdmin.status).toBe(403);

    const badLedger = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=-1')
      .set('Authorization', `Bearer ${createToken(adminKey)}`);
    expect(badLedger.status).toBe(400);

    const dry = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=100&dryRun=true')
      .set('Authorization', `Bearer ${createToken(adminKey)}`);
    expect(dry.status).toBe(200);
    expect(dry.body).toEqual({ dryRun: true, preview: { fromLedger: 100, estimatedEvents: 5 } });

    const real = await request(app)
      .post('/v1/admin/indexer/replay?from_ledger=100')
      .set('Authorization', `Bearer ${createToken(adminKey)}`);
    expect(real.status).toBe(202);
    expect(real.body).toMatchObject({ ok: true, replayingFrom: 100, requestId: 'replay-req-123' });

    const auditEntry = transport.entries.find((e) => (e.audit as { action?: string } | undefined)?.action === 'indexer.replay');
    expect(auditEntry).toBeDefined();
    expect(auditEntry!.audit).toMatchObject({
      action: 'indexer.replay',
      actor: adminKey,
      params: expect.objectContaining({ fromLedger: 100, replayRequestId: 'replay-req-123' }),
    });
  });
});

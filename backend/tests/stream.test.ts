import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// Preserve the module's real exports (issueChallenge, verifyChallenge,
// verifyJwt) — auth.routes wires them up at app construction — while stubbing
// only the middleware so requests bypass JWT verification.
vi.mock('../src/middleware/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/auth.js')>();
  return {
    ...actual,
    requireAuth: (req: any, _res: any, next: any) => {
      req.user = { publicKey: 'GTEST_USER_PUBLIC_KEY' };
      next();
    },
    requireAdmin: (_req: any, res: any, _next: any) => {
      res.status(403).json({ error: 'Forbidden' });
    },
  };
});

vi.mock('../src/middleware/stream-rate-limiter.middleware.js', () => ({
  streamCreationRateLimiter: (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../src/services/sorobanService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/sorobanService.js')>()),
  getStreamFromChain: vi.fn().mockResolvedValue({
    streamId: 1n,
    sender: 'GTEST_USER_PUBLIC_KEY',
    recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
    tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
    ratePerSecond: '100',
    depositedAmount: '86400',
    withdrawnAmount: '0',
    startTime: 1700000000,
    isActive: true,
  }),
}));

import app from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';

/** A format-valid Stellar account id, so summary address validation lets tests through. */
const stellarAddress = (seed: string) =>
  `G${seed.toUpperCase().replace(/[^A-Z2-7]/g, 'A').padEnd(55, 'A').slice(0, 55)}`;

// Mock Prisma so tests don't require a real DB connection
vi.mock('../src/lib/prisma.js', () => ({
  withReplicaFallback: (query: (client: any) => unknown) => Promise.resolve(query(prisma)),
  default: {
    stream: {
      upsert: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1n }]),
    $disconnect: vi.fn(),
  },
  prisma: {
    stream: {
      upsert: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1n }]),
    $disconnect: vi.fn(),
  },
}));


describe('POST /v1/streams', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return 201 when stream is created successfully', async () => {
    const mockStream = {
      id: 'uuid-123',
      streamId: 1,
      sender: 'GTEST_USER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: '100',
      depositedAmount: '86400',
      withdrawnAmount: '0',
      startTime: 1700000000n,
      lastUpdateTime: 1700000000n,
      isPaused: false,
      pausedAt: null,
      totalPausedDuration: 0,
      isActive: true,
      endTime: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    (prisma.stream.upsert as ReturnType<typeof vi.fn>).mockResolvedValue(mockStream);

    const validData = {
      streamId: '1',
      sender: 'GTEST_USER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: '100',
      depositedAmount: '86400',
      startTime: '1700000000',
    };

    const response = await request(app)
      .post('/v1/streams')
      .send(validData)
      .set('Accept', 'application/json');

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      streamId: 1,
      sender: validData.sender,
      recipient: validData.recipient,
    });
  });

  it('should return 400 for malformed numeric fields', async () => {
    const invalidData = {
      streamId: '2',
      sender: 'GTEST_USER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: 'not-a-number',
      depositedAmount: 'also-not-a-number',
      startTime: '1700000000',
    };

    const response = await request(app)
      .post('/v1/streams')
      .send(invalidData)
      .set('Accept', 'application/json');

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('error');
    expect(prisma.stream.upsert).not.toHaveBeenCalled();
  });

  it('should return 400 when depositedAmount exceeds i128 max (#1532)', async () => {
    const invalidData = {
      streamId: '2',
      sender: 'GTEST_USER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: '100',
      depositedAmount: '170141183460469231731687303715884105728',
      startTime: '1700000000',
    };

    const response = await request(app)
      .post('/v1/streams')
      .send(invalidData)
      .set('Accept', 'application/json');

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain('depositedAmount');
    expect(prisma.stream.upsert).not.toHaveBeenCalled();
  });

  it('should return 400 when a required numeric field is missing', async () => {
    const invalidData = {
      streamId: '2',
      sender: 'GTEST_USER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: '100',
      startTime: '1700000000',
    };

    const response = await request(app)
      .post('/v1/streams')
      .send(invalidData)
      .set('Accept', 'application/json');

    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('error');
    expect(prisma.stream.upsert).not.toHaveBeenCalled();
  });

  it('should return 403 when an authenticated non-owner attempts to reactivate a stream via upsert', async () => {
    const validData = {
      streamId: '2',
      sender: 'GDIFFERENT_SENDER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: '100',
      depositedAmount: '86400',
      startTime: '1700000000',
    };

    const response = await request(app)
      .post('/v1/streams')
      .send(validData)
      .set('Accept', 'application/json');

    expect(response.status).toBe(403);
    expect(response.body.error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'sender must match the authenticated wallet',
    });
    expect(prisma.stream.upsert).not.toHaveBeenCalled();
  });

  it('should return 500 when stream creation fails (DB error)', async () => {
    (prisma.stream.upsert as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('DB connection failed')
    );

    const validData = {
      streamId: '2',
      sender: 'GTEST_USER_PUBLIC_KEY',
      recipient: 'GDEF456ABC789GHI012JKL345MNO678PQR901STU234VWX567YZA123BCD',
      tokenAddress: 'CBCD789EFG012HIJ345KLM678NOP901QRS234TUV567WXY890ZAB123CDE',
      ratePerSecond: '100',
      depositedAmount: '86400',
      startTime: '1700000000',
    };

    const response = await request(app)
      .post('/v1/streams')
      .send(validData)
      .set('Accept', 'application/json');

    expect(response.status).toBe(500);
    expect(response.body).toHaveProperty('error');
  });

});

describe('GET /v1/streams', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return 200 with list of streams', async () => {
    (prisma.stream.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.stream.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    const response = await request(app)
      .get('/v1/streams')
      .set('Accept', 'application/json');

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('data');
    expect(Array.isArray(response.body.data)).toBe(true);
  });
});

describe('GET /v1/users/:address/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns all-zero summary for addresses with no streams', async () => {
    vi.mocked(prisma.stream.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const address = stellarAddress('ZERO');
    const response = await request(app).get(`/v1/users/${address}/summary`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      address,
      totalStreamsCreated: 0,
      totalStreamedOut: '0',
      totalStreamedIn: '0',
      currentClaimable: '0',
      activeOutgoingCount: 0,
      activeIncomingCount: 0,
    });
  });

  it('returns accurate outgoing/incoming aggregates and claimable sum', async () => {
    vi.mocked(prisma.stream.findMany)
      .mockResolvedValueOnce([
        {
          id: '1',
          createdAt: new Date(),
          updatedAt: new Date(),
          streamId: 1n,
          sender: 'GSENDER',
          recipient: 'GRECIPIENT',
          tokenAddress: 'TOKEN',
          ratePerSecond: '10',
          depositedAmount: '100',
          withdrawnAmount: '30',
          startTime: 1000n,
          lastUpdateTime: 2000n,
          isPaused: false,
      endTime: null,
      pausedAt: null,
      totalPausedDuration: 0,
      isActive: true
        },
        {
          id: '2',
          createdAt: new Date(),
          updatedAt: new Date(),
          streamId: 2n,
          sender: 'GSENDER2',
          recipient: 'GRECIPIENT2',
          tokenAddress: 'TOKEN2',
          ratePerSecond: '20',
          depositedAmount: '200',
          withdrawnAmount: '20',
          startTime: 1000n,
          lastUpdateTime: 2000n,
          isPaused: false,
      endTime: null,
      pausedAt: null,
      totalPausedDuration: 0,
      isActive: false
        },
      ])
      .mockResolvedValueOnce([
        {
          id: '3',
          createdAt: new Date(),
          updatedAt: new Date(),
          streamId: 11n,
          sender: 'GSENDER3',
          recipient: 'GRECIPIENT3',
          tokenAddress: 'TOKEN3',
          ratePerSecond: '10',
          depositedAmount: '1000',
          withdrawnAmount: '100',
          startTime: 1000n,
          lastUpdateTime: 0n,
          isPaused: false,
      endTime: null,
      pausedAt: null,
      totalPausedDuration: 0,
      isActive: true,
        },
        {
          id: '4',
          createdAt: new Date(),
          updatedAt: new Date(),
          streamId: 12n,
          sender: 'GSENDER4',
          recipient: 'GRECIPIENT4',
          tokenAddress: 'TOKEN4',
          ratePerSecond: '5',
          depositedAmount: '500',
          withdrawnAmount: '0',
          startTime: 1000n,
          lastUpdateTime: 0n,
          isPaused: false,
      endTime: null,
      pausedAt: null,
      totalPausedDuration: 0,
      isActive: false,
        },
      ]);

    const address = stellarAddress('ACCURATE');
    const response = await request(app).get(`/v1/users/${address}/summary`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      address,
      totalStreamsCreated: 2,
      totalStreamedOut: '50',
      totalStreamedIn: '100',
      currentClaimable: '900',
      activeOutgoingCount: 1,
      activeIncomingCount: 1,
    });
  });

  it('caches summary results for repeated requests within TTL', async () => {
    vi.mocked(prisma.stream.findMany)
      .mockResolvedValueOnce([{
        id: '5',
        createdAt: new Date(),
        updatedAt: new Date(),
        streamId: 13n,
        sender: 'GSENDER5',
        recipient: 'GRECIPIENT5',
        tokenAddress: 'TOKEN5',
        ratePerSecond: '1',
        depositedAmount: '100',
        withdrawnAmount: '1',
        startTime: 1000n,
        lastUpdateTime: 2000n,
        isPaused: false,
      endTime: null,
      pausedAt: null,
      totalPausedDuration: 0,
      isActive: true
      }])
      .mockResolvedValueOnce([]);

    const address = stellarAddress('CACHE');

    const first = await request(app).get(`/v1/users/${address}/summary`);
    const second = await request(app).get(`/v1/users/${address}/summary`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(prisma.stream.findMany).toHaveBeenCalledTimes(2);
  });

  it('rejects an invalid address with the standard error envelope (Issue #2004)', async () => {
    const response = await request(app).get('/v1/users/NOT_A_KEY/summary');

    expect(response.status).toBe(400);
    expect(response.body.error).toMatchObject({
      code: 'INVALID_ADDRESS',
      message: 'Invalid Stellar address',
    });
    expect(prisma.stream.findMany).not.toHaveBeenCalled();
  });
});

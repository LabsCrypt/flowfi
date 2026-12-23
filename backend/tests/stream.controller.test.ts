import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createStream, listStreams, getStream, getStreamEvents, getStreamClaimableAmount, getStreamSnapshot, getUserStreamSummary, pauseStream, resumeStream, MAX_USER_STREAMS, EMBEDDED_EVENTS_LIMIT } from '../src/controllers/stream.controller.js';
import { prisma } from '../src/lib/prisma.js';
import { claimableAmountService, calculateHistoricalStreamSnapshot, StreamSnapshotHistoryError } from '../src/services/claimable.service.js';
import * as sorobanService from '../src/services/sorobanService.js';
import type { Request, Response } from 'express';

vi.mock('../src/lib/prisma.js', () => ({
  withReplicaFallback: (query: (client: any) => unknown) => Promise.resolve(query(prisma)),
  prisma: {
    stream: {
      upsert: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    streamEvent: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
    },
  },
}));

vi.mock("../src/services/claimable.service.js", () => ({
  claimableAmountService: {
    getClaimableAmount: vi.fn(),
  },
  calculateHistoricalStreamSnapshot: vi.fn(),
  StreamSnapshotHistoryError: class extends Error {},
}));

vi.mock("../src/services/sorobanService.js", () => ({
  isStale: vi.fn(),
  getStreamFromChain: vi.fn(),
  pauseStream: vi.fn(),
  resumeStream: vi.fn(),
}));

vi.mock("../src/logger.js", () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

type TestRequest = {
  body: Record<string, unknown>;
  query: Record<string, unknown>;
  params: Record<string, unknown>;
  user?: { publicKey?: string };
};

/** A format-valid Stellar account id, so summary address validation lets tests through. */
const stellarAddress = (seed: string) =>
  `G${seed.toUpperCase().replace(/[^A-Z2-7]/g, "A").padEnd(55, "A").slice(0, 55)}`;

describe("Stream Controller", () => {
  let req: TestRequest;
  let res: Partial<Response>;

  beforeEach(() => {
    vi.clearAllMocks();
    (sorobanService.isStale as any).mockReturnValue(false);
    (sorobanService.getStreamFromChain as any).mockResolvedValue(null);
    req = {
      body: {
        streamId: "123",
        sender: "GSENDER",
        recipient: "GRECIPIENT",
        tokenAddress: "T1",
        ratePerSecond: "10",
        depositedAmount: "1000",
        startTime: "1622505600",
      },
      query: {},
      params: {},
      user: {
        publicKey: "GSENDER",
      },
    };
    // Authenticated caller matches body.sender by default (Issue #809).
    (req as any).user = { publicKey: 'GSENDER' };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createStream', () => {
    it('should create a stream successfully', async () => {
      (prisma.stream.findUnique as any).mockResolvedValue(null);
      (sorobanService.getStreamFromChain as any).mockResolvedValue({
        streamId: 123n,
        sender: 'GSENDER',
        recipient: 'GRECIPIENT',
        tokenAddress: 'T1',
        ratePerSecond: '10',
        depositedAmount: '1000',
        withdrawnAmount: '0',
        startTime: 1622505600,
        isActive: true,
      });
      (prisma.stream.upsert as any).mockResolvedValue({ streamId: 123 });

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(prisma.stream.upsert).toHaveBeenCalled();
    });

    it('rejects reactivation of a cancelled stream (#2002)', async () => {
      (prisma.stream.findUnique as any).mockResolvedValue(null);
      (sorobanService.getStreamFromChain as any).mockResolvedValue({
        streamId: 123n,
        sender: 'GSENDER',
        recipient: 'GRECIPIENT',
        tokenAddress: 'T1',
        ratePerSecond: '10',
        depositedAmount: '1000',
        withdrawnAmount: '0',
        startTime: 1622505600,
        isActive: true,
      });
      (prisma.streamEvent.findFirst as any).mockResolvedValue({ id: 'event-1' });

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
      (prisma.streamEvent.findFirst as any).mockResolvedValue(undefined);
    });

    it('rejects a stream id that is not confirmed on-chain', async () => {
      (sorobanService.getStreamFromChain as any).mockResolvedValue(null);

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
    });

    it('should return 401 when the request is unauthenticated', async () => {
      (req as any).user = undefined;

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
    });

    it('should return 403 when the caller is not the body sender (Issue #809)', async () => {
      (req as any).user = { publicKey: 'GATTACKER' };

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
    });

    it('should reject 400 when sender is missing (Issue #809)', async () => {
      delete req.body.sender;
      (req as any).user = { publicKey: 'GSENDER' };

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
    });

    it('should return 403 and not reactivate a cancelled stream owned by another wallet (Issue #809)', async () => {
      // A victim previously created (and cancelled) this stream.
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        sender: 'GVICTIM',
        isActive: false,
      });
      // Attacker authenticates as themselves and sets sender to their own key,
      // trying to hijack the victim's streamId.
      req.body.sender = 'GATTACKER';
      (req as any).user = { publicKey: 'GATTACKER' };

      await createStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
    });

    it('should return 400 for invalid streamId', async () => {
      req.body.streamId = 'abc';
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("should return 400 when a required numeric field is missing", async () => {
      delete req.body.depositedAmount;
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 with a validation error for non-numeric ratePerSecond', async () => {
      req.body.ratePerSecond = 'abc';
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining('ratePerSecond') }),
        })
      );
    });

    it('should return 400 with a validation error for non-numeric depositedAmount', async () => {
      req.body.depositedAmount = 'xyz';
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining('depositedAmount') }),
        })
      );
    });

    it('should return 400, not 500, when ratePerSecond is missing', async () => {
      delete req.body.ratePerSecond;
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining('ratePerSecond') }),
        })
      );
    });

    it('should return 400 when depositedAmount exceeds i128 max (#1532)', async () => {
      req.body.depositedAmount = '170141183460469231731687303715884105728';
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(prisma.stream.findUnique).not.toHaveBeenCalled();
      expect(prisma.stream.upsert).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining('depositedAmount') }),
        })
      );
    });

    it('should return 400, not 500, when depositedAmount is missing', async () => {
      delete req.body.depositedAmount;
      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining('depositedAmount') }),
        })
      );
    });
  });

  describe("listStreams", () => {
    it("should list streams with pagination", async () => {
      req.query = {
        address: "GD2XP6FNWL6IWULVMPNA2RV2T7GLCJHK3RH75GBCY7TSVIWDITJN4FXJ",
        limit: "10",
        offset: "0",
      };
      (prisma.stream.findMany as any).mockResolvedValue([]);
      (prisma.stream.count as any).mockResolvedValue(0);

      await listStreams(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ total: 0 }),
      );
    });
  });

  describe("getStream", () => {
    it("should return 404 if stream not found", async () => {
      req.params = { streamId: "999" };
      (prisma.stream.findUnique as any).mockResolvedValue(null);

      await getStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it("should return stream if found", async () => {
      req.params = { streamId: "123" };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        updatedAt: new Date(),
      });

      await getStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ streamId: 123 }));
      expect(prisma.stream.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            events: { orderBy: { timestamp: 'desc' }, take: EMBEDDED_EVENTS_LIMIT },
          }),
        }),
      );
    });

    it("limits embedded events to EMBEDDED_EVENTS_LIMIT (20) when stream has many events", async () => {
      req.params = { streamId: "123" };
      const manyEvents = Array.from({ length: 35 }, (_, i) => ({
        id: `evt-${i}`,
        streamId: 123,
        eventType: "TOPPED_UP",
        timestamp: 1622505600 + i,
      }));
      (prisma.stream.findUnique as any).mockImplementation(({ include }: any) => {
        const take = include?.events?.take ?? manyEvents.length;
        return Promise.resolve({
          streamId: 123,
          updatedAt: new Date(),
          events: manyEvents.slice(0, take),
        });
      });

      await getStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(prisma.stream.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            events: { orderBy: { timestamp: 'desc' }, take: 20 },
          }),
        }),
      );
      const data = (res.json as any).mock.calls[0][0];
      expect(data.events).toHaveLength(20);
    });
  });

  describe('getStreamEvents', () => {
    it('should paginate stream events ordered by timestamp desc', async () => {
      req.params = { streamId: '123' };
      req.query = { limit: '10', offset: '0' };
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await getStreamEvents(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(prisma.streamEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { streamId: 123n },
          orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
          take: 10,
          skip: 0,
        }),
      );
    });

    it('returns 400 for a malformed cursor instead of a 500 (Issue #2004)', async () => {
      req.params = { streamId: '123' };
      req.query = { cursor: 'has spaces And a tab\t' };

      await getStreamEvents(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: 'INVALID_CURSOR', message: 'Invalid cursor parameter' },
      });
      expect(prisma.streamEvent.findMany).not.toHaveBeenCalled();
    });

    it('returns 400 when the cursor cannot be resolved (Issue #2004)', async () => {
      req.params = { streamId: '123' };
      req.query = { cursor: 'evt-deleted' };
      (prisma.streamEvent.findMany as any).mockRejectedValue(
        new Error('Record to update not found.'),
      );

      await getStreamEvents(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: 'INVALID_CURSOR', message: 'Invalid cursor parameter' },
      });
    });
  });

  describe("getStreamClaimableAmount", () => {
    it("should return claimable amount", async () => {
      req.params = { streamId: "123" };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        updatedAt: new Date(),
      });
      (claimableAmountService.getClaimableAmount as any).mockReturnValue({
        claimableAmount: "100",
      });

      await getStreamClaimableAmount(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ claimableAmount: "100" }),
      );
    });
  });

  describe('getStreamSnapshot', () => {
    it('validates the timestamp before querying stream history', async () => {
      req.params = { streamId: '123' };
      req.query = { timestamp: '12.5' };

      await getStreamSnapshot(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(prisma.stream.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['negative', '-1'],
      ['fractional', '12.5'],
      ['unsafe integer', '9007199254740992'],
    ])('returns the public 400 error for a %s timestamp', async (_label, timestamp) => {
      req.params = { streamId: '123' };
      req.query = timestamp === undefined ? {} : { timestamp };

      await getStreamSnapshot(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_TIMESTAMP',
          message: expect.stringContaining('timestamp must be'),
        },
      });
      expect(prisma.stream.findUnique).not.toHaveBeenCalled();
    });

    it('loads only events through the requested timestamp and returns the replayed snapshot', async () => {
      const events = [{ eventType: 'CREATED', amount: '1000', timestamp: 100n, metadata: null, ledgerSequence: 1 }];
      const snapshot = {
        streamId: '123', timestamp: 150, depositedAmount: '1000', withdrawnAmount: '0',
        claimableAmount: '500', unvestedAmount: '500', statusAtTimestamp: 'ACTIVE',
      };
      req.params = { streamId: '123' };
      req.query = { timestamp: '150' };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123n, ratePerSecond: '10', startTime: 100n, events,
      });
      (calculateHistoricalStreamSnapshot as any).mockReturnValue(snapshot);

      await getStreamSnapshot(req as Request, res as Response);

      expect(prisma.stream.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { streamId: 123n },
        select: expect.objectContaining({
          events: expect.objectContaining({
            where: { timestamp: { lte: 150n } },
            orderBy: [{ timestamp: 'asc' }, { ledgerSequence: 'asc' }],
          }),
        }),
      }));
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(snapshot);
    });

    it('accepts the exact event timestamp and preserves the historical boundary filter', async () => {
      req.params = { streamId: '123' };
      req.query = { timestamp: '150' };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123n,
        ratePerSecond: '10',
        startTime: 100n,
        events: [
          { eventType: 'CREATED', amount: '1000', timestamp: 100n, metadata: null, ledgerSequence: 1 },
          { eventType: 'WITHDRAWN', amount: '100', timestamp: 150n, metadata: null, ledgerSequence: 2 },
        ],
      });
      (calculateHistoricalStreamSnapshot as any).mockReturnValue({ statusAtTimestamp: 'ACTIVE' });

      await getStreamSnapshot(req as Request, res as Response);

      expect(prisma.stream.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        select: expect.objectContaining({
          events: expect.objectContaining({ where: { timestamp: { lte: 150n } } }),
        }),
      }));
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ statusAtTimestamp: 'ACTIVE' });
    });

    it('accepts the largest safe timestamp without numeric truncation', async () => {
      req.params = { streamId: '123' };
      req.query = { timestamp: String(Number.MAX_SAFE_INTEGER) };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123n,
        ratePerSecond: '10',
        startTime: 100n,
        events: [],
      });
      (calculateHistoricalStreamSnapshot as any).mockReturnValue({ timestamp: Number.MAX_SAFE_INTEGER });

      await getStreamSnapshot(req as Request, res as Response);

      expect(prisma.stream.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        select: expect.objectContaining({
          events: expect.objectContaining({
            where: { timestamp: { lte: BigInt(Number.MAX_SAFE_INTEGER) } },
          }),
        }),
      }));
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ timestamp: Number.MAX_SAFE_INTEGER });
    });

    it('returns 409 HISTORY_UNAVAILABLE when required history is absent', async () => {
      req.params = { streamId: '123' };
      req.query = { timestamp: '150' };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123n,
        ratePerSecond: '10',
        startTime: 100n,
        events: [],
      });
      (calculateHistoricalStreamSnapshot as any).mockImplementation(() => {
        throw new StreamSnapshotHistoryError('Stream creation event is missing');
      });

      await getStreamSnapshot(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: 'HISTORY_UNAVAILABLE',
          message: 'Stream creation event is missing',
        },
      });
    });

    it('returns 404 for an unknown stream and 500 for a history dependency failure', async () => {
      req.params = { streamId: '123' };
      req.query = { timestamp: '150' };
      (prisma.stream.findUnique as any).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('database unavailable'));

      await getStreamSnapshot(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: 'NOT_FOUND', message: 'Stream not found' },
      });

      res.status = vi.fn().mockReturnThis();
      res.json = vi.fn().mockReturnThis();
      await getStreamSnapshot(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'A technical error occurred. Please try again later.',
        },
      });
    });
  });
  describe("getUserStreamSummary", () => {
    it("should return 400 when address is missing", async () => {
      req.params = {} as any;

      await getUserStreamSummary(req as any, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("rejects a malformed address before querying (Issue #2004)", async () => {
      req.params = { address: "NOT_A_STELLAR_ADDRESS" };

      await getUserStreamSummary(req as any, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: "INVALID_ADDRESS",
          message: "Invalid Stellar address",
        },
      });
      expect(prisma.stream.findMany).not.toHaveBeenCalled();
    });

    it("should cap outgoing and incoming streams to MAX_USER_STREAMS (Issue #1246)", async () => {
      req.params = { address: stellarAddress("USER1") };

      // Simulate a wallet with more streams than the cap
      const manyStreams = Array.from({ length: MAX_USER_STREAMS + 100 }, (_, i) => ({
        streamId: i,
        ratePerSecond: "10",
        depositedAmount: "1000",
        withdrawnAmount: "500",
        startTime: BigInt(1000 + i),
        lastUpdateTime: BigInt(2000 + i),
        isActive: true,
        isPaused: false,
        pausedAt: null,
        totalPausedDuration: null,
        updatedAt: new Date(),
      }));

      // findMany is called twice (outgoing + incoming), each returns at most MAX_USER_STREAMS
      const cappedStreams = manyStreams.slice(0, MAX_USER_STREAMS);
      (prisma.stream.findMany as any)
        .mockResolvedValueOnce(cappedStreams)  // outgoing
        .mockResolvedValueOnce(cappedStreams); // incoming

      (claimableAmountService.getClaimableAmount as any).mockReturnValue({
        claimableAmount: "0",
      });

      await getUserStreamSummary(req as any, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
      const body = (res.json as any).mock.calls[0][0];
      // The response should reflect only the capped result set
      expect(body.totalStreamsCreated).toBe(MAX_USER_STREAMS);
      // Both findMany calls should have received take: MAX_USER_STREAMS
      const findManyCalls = (prisma.stream.findMany as any).mock.calls;
      for (const call of findManyCalls) {
        expect(call[0].take).toBe(MAX_USER_STREAMS);
      }
    });

    it("should not set truncated flag when under the cap (Issue #1246)", async () => {
      req.params = { address: stellarAddress("USER_NO_TRUNC") };

      const fewStreams = Array.from({ length: 5 }, (_, i) => ({
        streamId: i,
        ratePerSecond: "10",
        depositedAmount: "1000",
        withdrawnAmount: "500",
        startTime: BigInt(1000 + i),
        lastUpdateTime: BigInt(2000 + i),
        isActive: true,
        isPaused: false,
        pausedAt: null,
        totalPausedDuration: null,
        updatedAt: new Date(),
      }));

      (prisma.stream.findMany as any)
        .mockResolvedValueOnce(fewStreams)
        .mockResolvedValueOnce(fewStreams);

      (claimableAmountService.getClaimableAmount as any).mockReturnValue({
        claimableAmount: "0",
      });

      await getUserStreamSummary(req as any, res as Response);

      const body = (res.json as any).mock.calls[0][0];
      expect(body.truncated).toBeUndefined();
    });

    it("should set truncated=true when either direction hits the cap (Issue #1246)", async () => {
      req.params = { address: stellarAddress("USER_TRUNC") };

      const atCap = Array.from({ length: MAX_USER_STREAMS }, (_, i) => ({
        streamId: i,
        ratePerSecond: "10",
        depositedAmount: "1000",
        withdrawnAmount: "0",
        startTime: BigInt(1000 + i),
        lastUpdateTime: BigInt(2000 + i),
        isActive: true,
        isPaused: false,
        pausedAt: null,
        totalPausedDuration: null,
        updatedAt: new Date(),
      }));
      const empty: any[] = [];

      // Outgoing hits cap, incoming is empty
      (prisma.stream.findMany as any)
        .mockResolvedValueOnce(atCap)
        .mockResolvedValueOnce(empty);

      (claimableAmountService.getClaimableAmount as any).mockReturnValue({
        claimableAmount: "0",
      });

      await getUserStreamSummary(req as any, res as Response);

      const body = (res.json as any).mock.calls[0][0];
      expect(body.truncated).toBe(true);
    });

    it('serves cache hits, expires summaries, and reloads after the TTL', async () => {
      const address = stellarAddress('SUMMARY_CACHE_TTL');
      req.params = { address };
      const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
      (prisma.stream.findMany as any).mockResolvedValue([]);

      await getUserStreamSummary(req as any, res as Response);
      expect(prisma.stream.findMany).toHaveBeenCalledTimes(2);

      res.status = vi.fn().mockReturnThis();
      res.json = vi.fn().mockReturnThis();
      await getUserStreamSummary(req as any, res as Response);
      expect(prisma.stream.findMany).toHaveBeenCalledTimes(2);

      now.mockReturnValue(40_001);
      res.status = vi.fn().mockReturnThis();
      res.json = vi.fn().mockReturnThis();
      await getUserStreamSummary(req as any, res as Response);
      expect(prisma.stream.findMany).toHaveBeenCalledTimes(4);
    });

    it('returns 500 with the public error contract when a summary dependency fails', async () => {
      req.params = { address: stellarAddress('SUMMARY_DEPENDENCY_FAILURE') };
      (prisma.stream.findMany as any).mockRejectedValue(new Error('database unavailable'));

      await getUserStreamSummary(req as any, res as Response);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'A technical error occurred. Please try again later.',
        },
      });
    });

    it('invalidates cached sender and recipient summaries after stream creation', async () => {
      const sender = stellarAddress('SENDER');
      const recipient = stellarAddress('RECIPIENT');
      req.params = { address: sender };
      req.body.sender = sender;
      req.body.recipient = recipient;
      (req as any).user = { publicKey: sender };
      (prisma.stream.findMany as any).mockResolvedValue([]);
      await getUserStreamSummary(req as any, res as Response);
      expect(prisma.stream.findMany).toHaveBeenCalledTimes(2);

      (prisma.stream.findUnique as any).mockResolvedValue(null);
      (sorobanService.getStreamFromChain as any).mockResolvedValue({
        streamId: 123n,
        sender,
        recipient,
        tokenAddress: 'T1',
        ratePerSecond: '10',
        depositedAmount: '1000',
        withdrawnAmount: '0',
        startTime: 1622505600,
        isActive: true,
      });
      (prisma.stream.upsert as any).mockResolvedValue({ streamId: 123n });

      await createStream(req as Request, res as Response);
      expect(res.status).toHaveBeenCalledWith(201);

      res.status = vi.fn().mockReturnThis();
      res.json = vi.fn().mockReturnThis();
      await getUserStreamSummary(req as any, res as Response);
      expect(prisma.stream.findMany).toHaveBeenCalledTimes(4);

      req.params = { address: recipient };
      res.status = vi.fn().mockReturnThis();
      res.json = vi.fn().mockReturnThis();
      await getUserStreamSummary(req as any, res as Response);
      expect(prisma.stream.findMany).toHaveBeenCalledTimes(6);
    });
  });

  describe("pauseStream", () => {
    it("should pause stream", async () => {
      req.params = { streamId: "123" };
      req.body = { secret: "S123" };
      (req as any).user = { publicKey: "GUSER1" };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        sender: "GUSER1",
        isPaused: false,
        isActive: true,
      });
      (sorobanService.pauseStream as any).mockResolvedValue({
        txHash: "tx123",
      });
      (prisma.stream.update as any).mockResolvedValue({
        streamId: 123,
        isPaused: true,
      });

      await pauseStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe("resumeStream", () => {
    it("should resume stream", async () => {
      req.params = { streamId: "123" };
      req.body = { secret: "S123" };
      (req as any).user = { publicKey: "GUSER1" };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        sender: "GUSER1",
        isPaused: true,
        isActive: true,
        pausedAt: Math.floor(Date.now() / 1000),
      });
      (sorobanService.resumeStream as any).mockResolvedValue({
        txHash: "tx123",
      });
      (prisma.stream.update as any).mockResolvedValue({
        streamId: 123,
        isPaused: false,
      });

      await resumeStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('rejects an inactive stream before simulating resume (Issue #2003)', async () => {
      req.params = { streamId: '123' };
      (req as any).user = { publicKey: 'GUSER1' };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        sender: 'GUSER1',
        isPaused: true,
        isActive: false,
      });

      await resumeStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: 'CONFLICT',
          message: 'Cannot resume an inactive stream',
        },
      });
      expect(sorobanService.resumeStream).not.toHaveBeenCalled();
    });

    it('rejects an already-active stream before simulating resume (Issue #2003)', async () => {
      req.params = { streamId: '123' };
      (req as any).user = { publicKey: 'GUSER1' };
      (prisma.stream.findUnique as any).mockResolvedValue({
        streamId: 123,
        sender: 'GUSER1',
        isPaused: false,
        isActive: true,
      });

      await resumeStream(req as Request, res as Response);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          code: 'CONFLICT',
          message: 'Stream is already active and not paused',
        },
      });
      expect(sorobanService.resumeStream).not.toHaveBeenCalled();
    });
  });
});

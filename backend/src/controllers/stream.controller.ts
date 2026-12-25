import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "../generated/prisma/index.js";
import { prisma, withReplicaFallback } from "../lib/prisma.js";
import logger from "../logger.js";
import { claimableAmountService, calculateHistoricalStreamSnapshot, StreamSnapshotHistoryError } from "../services/claimable.service.js";
import {
  getStreamFromChain,
  getClaimableFromChain,
  isStale,
  topUpStream,
  pauseStream as sorobanPauseStream,
  resumeStream as sorobanResumeStream,
} from "../services/sorobanService.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { parseStreamId } from "../lib/stream-id.js";
import { applyTopUpOnce } from "../services/top-up-writer.js";
import { createStreamSchema, parsePagination } from "../validators/stream.validator.js";
import { STELLAR_PUBLIC_KEY_REGEX } from "../validators/user.validator.js";
import {
  DEFAULT_EVENTS_PAGE_SIZE,
  MAX_EVENTS_PAGE_SIZE,
} from "../repositories/streamEvent.repository.js";
import { findStreams } from "../repositories/stream.repository.js";
import { ApiError, fromPrismaError, sendApiError } from "../lib/api-error.js";
import {
  getUserStreamSummaryCache,
  invalidateUserStreamSummaryCache,
  pruneUserStreamSummaryCache,
  setUserStreamSummaryCache,
  type UserStreamSummary,
} from "../services/user-summary-cache.js";
import { MAX_USER_STREAMS } from '../lib/query-limits.js';

const DEFAULT_STREAM_PAGE_SIZE = 20;
const MAX_STREAM_PAGE_SIZE = 100;

/**
 * Hard cap on embedded events returned with a stream in GET /v1/streams/:streamId.
 * Prevents memory amplification and unbounded payload sizes when a stream accumulates
 * many events. Callers requiring full event history should query the paginated
 * GET /v1/streams/:streamId/events endpoint.
 */
export const EMBEDDED_EVENTS_LIMIT = 20;

/**
 * Hard cap on the number of streams fetched per user in the summary endpoint.
 * Prevents unbounded DB queries when a wallet has thousands of streams.
 * Users who exceed this cap receive a truncated summary (counts and totals
 * reflect only the most recent streams) plus a `truncated` flag so the
 * frontend can offer a pagination or export fallback.
 */
export { MAX_USER_STREAMS };

/** Upper bound for an opaque event-id cursor, so a bogus value cannot reach Prisma. */
const MAX_CURSOR_LENGTH = 200;

function isValidEventCursor(cursor: string): boolean {
  return (
    cursor.length > 0 &&
    cursor.length <= MAX_CURSOR_LENGTH &&
    /^[^\s]+$/.test(cursor)
  );
}

/**
 * A cursor can name an event that no longer exists (pruned/replayed) or fail
 * Prisma's validation. Both are caller errors, not server faults — previously
 * they fell through to the generic 500 branch.
 */
function isEventCursorError(error: unknown): boolean {
  const mapped = fromPrismaError(error);
  if (
    mapped?.code === "RESOURCE_NOT_FOUND" ||
    mapped?.code === "VALIDATION_ERROR"
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /record\s+.*not found|invalid\s+.*findmany|cursor.*(?:invalid|not found)/i.test(
    message,
  );
}

function sumStringI128(values: string[]): string {
  let total = 0n;
  for (const value of values) {
    try {
      total += BigInt(value);
    } catch {
      logger.warn(`[UserSummary] Skipping invalid i128 value: ${value}`);
    }
  }
  return total.toString();
}

/**
 * Create a stream projection only after its state has been confirmed on-chain.
 * The API accepts the stream id as a lookup key; all persisted values come from
 * Soroban so callers cannot inject a fabricated stream into listings.
 */
export const createStream = async (req: Request, res: Response) => {
  try {
    const callerPublicKey = (req as AuthenticatedRequest).user?.publicKey;
    if (!callerPublicKey) {
      return sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required');
    }

    const parsed = createStreamSchema.safeParse(req.body);
    if (!parsed.success) {
      const message = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
        .join('; ');
      return sendApiError(res, 400, 'INVALID_REQUEST', message);
    }

    const {
      streamId: parsedStreamId,
      sender,
      recipient,
      tokenAddress,
      ratePerSecond,
      depositedAmount,
      startTime: parsedStartTime,
    } = parsed.data;

    // Issue #809: the authenticated wallet may only create/modify streams it owns.
    // Without this, any logged-in wallet could POST an arbitrary `sender` and have
    // it persisted, or flip another owner's cancelled stream back to active.
    if (sender !== callerPublicKey) {
      return sendApiError(res, 403, 'FORBIDDEN', 'sender must match the authenticated wallet');
    }

    const parsedRatePerSecond = BigInt(ratePerSecond);
    const parsedDepositedAmount = BigInt(depositedAmount);

    if (parsedRatePerSecond <= 0n) {
      return sendApiError(res, 400, 'INVALID_RATE', 'Invalid ratePerSecond: must be greater than zero');
    }

    if (parsedDepositedAmount <= 0n) {
      return sendApiError(res, 400, 'INVALID_DEPOSITED_AMOUNT', 'Invalid depositedAmount: must be greater than zero');
    }

    const existing = await prisma.stream.findUnique({ where: { streamId: parsedStreamId } });
    if (existing && existing.sender !== callerPublicKey) {
      return sendApiError(res, 403, 'FORBIDDEN', 'Cannot modify a stream owned by another wallet');
    }

    // Issue #2002: a cancelled stream is terminal. The upsert below always
    // sets isActive: true, so reactivating it here would silently undo a
    // cancellation. Check the event log before touching the row.
    const cancellation = await prisma.streamEvent.findFirst({
      where: { streamId: parsedStreamId, eventType: 'CANCELLED' },
      select: { id: true },
    });
    if (cancellation) {
      return sendApiError(res, 409, 'STREAM_CANCELLED', 'Cancelled streams cannot be reactivated');
    }

    const chainStream = await getStreamFromChain(parsedStreamId);
    if (!chainStream) {
      return sendApiError(
        res,
        409,
        "STREAM_NOT_CONFIRMED",
        "Stream has not been confirmed on-chain",
        { hint: "Submit the stream creation transaction and retry after confirmation." },
      );
    }

    if (
      chainStream.sender !== sender ||
      chainStream.recipient !== recipient ||
      chainStream.tokenAddress !== tokenAddress ||
      chainStream.ratePerSecond !== parsedRatePerSecond.toString() ||
      chainStream.depositedAmount !== parsedDepositedAmount.toString() ||
      chainStream.startTime !== parsedStartTime
    ) {
      return sendApiError(
        res,
        409,
        "STREAM_STATE_MISMATCH",
        "Stream request does not match on-chain state",
      );
    }

    const endTime =
      BigInt(parsedStartTime) + (parsedDepositedAmount / parsedRatePerSecond);

    // Issue #809: never let the upsert update branch touch a stream owned by a
    // different wallet. The caller is already proven to equal `sender` above, so
    // reject any existing row whose sender differs — this blocks reactivating or
    // overwriting someone else's (e.g. cancelled) stream.
    const stream = await prisma.stream.upsert({
      where: { streamId: parsedStreamId },
      update: {
        isActive: true,
        lastUpdateTime: BigInt(Math.floor(Date.now() / 1000)),
      },
      create: {
        streamId: parsedStreamId,
        sender: chainStream.sender,
        recipient: chainStream.recipient,
        tokenAddress: chainStream.tokenAddress,
        ratePerSecond: chainStream.ratePerSecond,
        depositedAmount: chainStream.depositedAmount,
        withdrawnAmount: "0",
        startTime: BigInt(chainStream.startTime),
        endTime,
        lastUpdateTime: BigInt(chainStream.startTime),
      },
    });

    invalidateUserStreamSummaryCache(sender, recipient);
    return res.status(201).json(JSON.parse(JSON.stringify(stream, (_key, value) => typeof value === "bigint" ? value.toString() : value)));
  } catch (error) {
    if (
      error instanceof RangeError ||
      error instanceof SyntaxError ||
      error instanceof TypeError
    ) {
      logger.error("Numeric parsing error in createStream:", error);
      return sendApiError(res, 400, 'INVALID_NUMERIC_VALUES', 'Invalid numeric values in request body');
    }
    logger.error("Error creating/upserting stream:", error);
    return sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'A technical error occurred. Please try again later.');
  }
};

/**
 * List streams by sender, recipient, status, token with sorting and pagination
 */
export const listStreams = async (req: Request, res: Response) => {
  try {
    const {
      sender,
      recipient,
      status,
      token,
      sort = "createdAt",
      order = "desc",
    } = req.query;

    // Validate status parameter
    if (typeof status === "string") {
      const validStatuses = ["active", "cancelled", "completed", "paused"];
      if (!validStatuses.includes(status)) {
        return sendApiError(res, 400, "INVALID_STATUS", `status must be one of: ${validStatuses.join(", ")}`);
      }
    }

    // Validate sort field
    const validSortFields = [
      "createdAt",
      "startTime",
      "lastUpdateTime",
      "depositedAmount",
      "endTime",
    ];
    const sortField = validSortFields.includes(
      typeof sort === "string" ? sort : "createdAt",
    )
      ? (sort as
          | "createdAt"
          | "startTime"
          | "lastUpdateTime"
          | "depositedAmount"
          | "endTime")
      : "createdAt";

    // Validate and parse pagination parameters (issue #1644): non-numeric,
    // negative or zero values are a 400 rather than a silent default.
    const pagination = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: DEFAULT_STREAM_PAGE_SIZE,
      maxLimit: MAX_STREAM_PAGE_SIZE,
    });
    if (!pagination.ok) {
      return sendApiError(res, 400, "INVALID_PAGINATION", pagination.message);
    }
    const { limit: parsedLimit, offset: parsedOffset } = pagination;

    const params: import("../repositories/stream.repository.js").FindStreamsParams = {
      limit: parsedLimit,
      offset: parsedOffset,
      sortField,
      sortOrder: order === "asc" ? "asc" : "desc",
    };
    if (typeof sender === "string") params.sender = sender;
    if (typeof recipient === "string") params.recipient = recipient;
    if (typeof token === "string") params.tokenAddress = token;
    if (typeof status === "string") {
      params.status = status as 'active' | 'cancelled' | 'completed' | 'paused';
    }

    const result = await findStreams(params);

    return res.status(200).json({
      data: result.streams,
      total: result.total,
      hasMore: result.hasMore,
      limit: parsedLimit,
      offset: parsedOffset,
    });
  } catch (error) {
    logger.error("Error listing streams:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

/**
 * Get a single stream by ID.
 * Embedded events are limited to the most recent 20 (EMBEDDED_EVENTS_LIMIT)
 * to prevent memory amplification. For full event history, use
 * GET /v1/streams/:streamId/events.
 */
export const getStream = async (req: Request, res: Response) => {
  try {
    const streamIdParam = Array.isArray(req.params.streamId)
      ? req.params.streamId[0]
      : req.params.streamId;
    const parsedStreamId = parseStreamId(streamIdParam);
    if (parsedStreamId === null) {
      return sendApiError(res, 400, "INVALID_STREAM_ID", "Invalid streamId parameter");
    }

    const stream = await withReplicaFallback((client) => client.stream.findUnique({
      where: { streamId: parsedStreamId },
      include: {
        senderUser: true,
        recipientUser: true,
        events: {
          orderBy: { timestamp: "desc" },
          take: EMBEDDED_EVENTS_LIMIT,
        },
      },
    }));

    if (!stream) {
      // Fallback: try live RPC
      const chainStream = await getStreamFromChain(parsedStreamId);
      if (!chainStream) {
        return sendApiError(res, 404, "NOT_FOUND", "Stream not found");
      }
      return res.status(200).json({ ...chainStream, source: "chain" });
    }

    // If DB data is stale, attempt live RPC fallback
    if (isStale(stream.updatedAt)) {
      const chainStream = await getStreamFromChain(parsedStreamId);
      if (chainStream) {
        return res
          .status(200)
          .json({ ...stream, ...chainStream, source: "chain" });
      }
    }

    return res.status(200).json(stream);
  } catch (error) {
    logger.error("Error fetching stream:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

/**
 * List events for a stream (paginated)
 */
export const getStreamEvents = async (req: Request, res: Response) => {
  try {
    const streamIdParam = Array.isArray(req.params.streamId)
      ? req.params.streamId[0]
      : req.params.streamId;
    const parsedStreamId = parseStreamId(streamIdParam);
    if (parsedStreamId === null) {
      return sendApiError(res, 400, "INVALID_STREAM_ID", "Invalid streamId parameter");
    }

    const cursor =
      typeof req.query["cursor"] === "string" ? req.query["cursor"] : undefined;
    if (cursor && !isValidEventCursor(cursor)) {
      return sendApiError(res, 400, "INVALID_CURSOR", "Invalid cursor parameter");
    }
    const order =
      req.query["order"] === "asc" ? ("asc" as const) : ("desc" as const);
    const eventType =
      typeof req.query["eventType"] === "string"
        ? req.query["eventType"]
        : undefined;

    const pagination = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: DEFAULT_EVENTS_PAGE_SIZE,
      maxLimit: MAX_EVENTS_PAGE_SIZE,
    });
    if (!pagination.ok) {
      return sendApiError(res, 400, "INVALID_PAGINATION", pagination.message);
    }
    const limit = pagination.limit;
    const offset = pagination.offset;

    const whereClause: Prisma.StreamEventWhereInput = {
      streamId: parsedStreamId,
    };
    if (eventType) {
      const validEventTypes = [
        "CREATED",
        "TOPPED_UP",
        "WITHDRAWN",
        "CANCELLED",
        "COMPLETED",
        "PAUSED",
        "RESUMED",
        "FEE_COLLECTED",
        "FEE_CONFIG_UPDATED",
        "ADMIN_TRANSFERRED",
      ];
      if (!validEventTypes.includes(eventType)) {
        return sendApiError(res, 400, "INVALID_EVENT_TYPE", `eventType must be one of: ${validEventTypes.join(", ")}`);
      }
      whereClause.eventType = eventType;
    }

    let events: Awaited<ReturnType<typeof prisma.streamEvent.findMany>>;
    let total: Awaited<ReturnType<typeof prisma.streamEvent.count>>;
    try {
      [events, total] = await withReplicaFallback((client) => Promise.all([
        client.streamEvent.findMany({
          where: whereClause,
          // `timestamp` is not unique (events in the same block/ledger can
          // share a timestamp), so it can't be the sole sort key for cursor
          // pagination. Add `id` as a unique tiebreaker so ordering (and
          // therefore cursor pagination) is stable across pages.
          orderBy: [{ timestamp: order }, { id: order }],
          take: limit,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : { skip: offset }),
        }),
        client.streamEvent.count({ where: whereClause }),
      ]));
    } catch (error) {
      if (cursor && isEventCursorError(error)) {
        logger.warn("Invalid stream event cursor:", error);
        return sendApiError(res, 400, "INVALID_CURSOR", "Invalid cursor parameter");
      }
      throw error;
    }

    const hasMore = cursor
      ? events.length === limit
      : offset + events.length < total;

    return res.status(200).json({ data: events, total, hasMore });
  } catch (error) {
    logger.error("Error fetching stream events:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

/**
 * Get actionable claimable amount for a stream (no direct RPC call).
 */
export const getStreamClaimableAmount = async (req: Request, res: Response) => {
  try {
    const streamIdParam = Array.isArray(req.params.streamId)
      ? req.params.streamId[0]
      : req.params.streamId;
    const parsedStreamId = parseStreamId(streamIdParam);
    if (parsedStreamId === null) {
      return sendApiError(res, 400, "INVALID_STREAM_ID", "Invalid streamId parameter");
    }

    const atQuery = req.query.at as string | undefined;
    let requestedAt: number | undefined;

    if (atQuery !== undefined) {
      requestedAt = Number.parseInt(atQuery, 10);
      if (!Number.isFinite(requestedAt) || requestedAt < 0) {
        return sendApiError(res, 400, "INVALID_QUERY_PARAMETER", "'at' must be a non-negative Unix timestamp in seconds");
      }
    }

    const stream = await withReplicaFallback((client) => client.stream.findUnique({
      where: { streamId: parsedStreamId },
      select: {
        streamId: true,
        tokenAddress: true,
        ratePerSecond: true,
        depositedAmount: true,
        withdrawnAmount: true,
        startTime: true,
        lastUpdateTime: true,
        isActive: true,
        isPaused: true,
        pausedAt: true,
        totalPausedDuration: true,
        updatedAt: true,
      },
    }));

    if (!stream) {
      // Fallback: try live RPC for claimable amount
      const chainClaimable = await getClaimableFromChain(parsedStreamId);
      if (chainClaimable !== null) {
        return res.status(200).json({
          streamId: parsedStreamId,
          claimableAmount: chainClaimable,
          actionable: BigInt(chainClaimable) > 0n,
          calculatedAt: Math.floor(Date.now() / 1000),
          cached: false,
          source: "chain",
        });
      }
      return sendApiError(res, 404, "NOT_FOUND", "Stream not found");
    }

    // If DB data is stale, use live RPC
    if (isStale(stream.updatedAt)) {
      const chainClaimable = await getClaimableFromChain(parsedStreamId);
      if (chainClaimable !== null) {
        return res.status(200).json({
          streamId: parsedStreamId,
          claimableAmount: chainClaimable,
          actionable: BigInt(chainClaimable) > 0n,
          calculatedAt: Math.floor(Date.now() / 1000),
          cached: false,
          source: "chain",
        });
      }
    }

    const result = claimableAmountService.getClaimableAmount(
      stream,
      requestedAt,
    );

    return res.status(200).json(result);
  } catch (error) {
    logger.error("Error calculating stream claimable amount:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

/** Return reconstructed balances and lifecycle status at a Unix timestamp. */
export const getStreamSnapshot = async (req: Request, res: Response) => {
  try {
    const streamIdParam = Array.isArray(req.params.streamId) ? req.params.streamId[0] : req.params.streamId;
    const streamId = parseStreamId(streamIdParam);
    if (streamId === null) return sendApiError(res, 400, 'INVALID_STREAM_ID', 'Invalid streamId parameter');

    const rawTimestamp = req.query.timestamp;
    if (typeof rawTimestamp !== 'string' || !/^\d+$/.test(rawTimestamp)) {
      return sendApiError(res, 400, 'INVALID_TIMESTAMP', 'timestamp must be a non-negative Unix timestamp in seconds');
    }
    const timestamp = Number(rawTimestamp);
    if (!Number.isSafeInteger(timestamp)) {
      return sendApiError(res, 400, 'INVALID_TIMESTAMP', 'timestamp must be a safe Unix timestamp in seconds');
    }

    const target = BigInt(timestamp);
    const stream = await prisma.stream.findUnique({
      where: { streamId },
      select: {
        streamId: true,
        ratePerSecond: true,
        startTime: true,
        events: {
          where: { timestamp: { lte: target } },
          orderBy: [{ timestamp: 'asc' }, { ledgerSequence: 'asc' }],
          select: { eventType: true, amount: true, timestamp: true, metadata: true, ledgerSequence: true },
        },
      },
    });
    if (!stream) return sendApiError(res, 404, 'NOT_FOUND', 'Stream not found');

    return res.status(200).json(calculateHistoricalStreamSnapshot(stream, stream.events, timestamp));
  } catch (error) {
    if (error instanceof StreamSnapshotHistoryError) {
      return sendApiError(res, 409, 'HISTORY_UNAVAILABLE', error.message);
    }
    logger.error('Error reconstructing historical stream snapshot:', error);
    return sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'A technical error occurred. Please try again later.');
  }
};
/**
 * Get user-level stream summary used by dashboard/profile cards.
 */
export const getUserStreamSummary = async (
  req: Request<{ address: string }>,
  res: Response,
) => {
  try {
    const address = Array.isArray(req.params.address)
      ? req.params.address[0]
      : (req.params.address ?? "").trim();
    if (!address) {
      return sendApiError(res, 400, "INVALID_ADDRESS", "Address is required");
    }
    if (!STELLAR_PUBLIC_KEY_REGEX.test(address)) {
      return sendApiError(res, 400, "INVALID_ADDRESS", "Invalid Stellar address");
    }

    const nowMs = Date.now();
    const cacheKey = address;
    const cached = getUserStreamSummaryCache(cacheKey, nowMs);
    if (cached) {
      return res.status(200).json(cached);
    }

    pruneUserStreamSummaryCache(nowMs);

    // Issue #1246: cap the number of streams fetched per direction to prevent
    // unbounded DB queries.  Power users with more than MAX_USER_STREAMS
    // streams receive a truncated summary (the `truncated` flag lets the
    // frontend offer a pagination/export fallback).
    const [outgoingStreams, incomingStreams] = await withReplicaFallback((client) => Promise.all([
      client.stream.findMany({
        where: { sender: address },
        orderBy: { startTime: "desc" },
        take: MAX_USER_STREAMS,
        select: {
          streamId: true,
          tokenAddress: true,
          ratePerSecond: true,
          depositedAmount: true,
          withdrawnAmount: true,
          startTime: true,
          lastUpdateTime: true,
          isActive: true,
          isPaused: true,
          pausedAt: true,
          totalPausedDuration: true,
          updatedAt: true,
        },
      }),
      client.stream.findMany({
        where: { recipient: address },
        orderBy: { startTime: "desc" },
        take: MAX_USER_STREAMS,
        select: {
          streamId: true,
          tokenAddress: true,
          ratePerSecond: true,
          depositedAmount: true,
          withdrawnAmount: true,
          startTime: true,
          lastUpdateTime: true,
          isActive: true,
          isPaused: true,
          pausedAt: true,
          totalPausedDuration: true,
          updatedAt: true,
        },
      }),
    ]));

    const calculatedAt = Math.floor(nowMs / 1000);

    let claimableInTotal = 0n;
    for (const stream of incomingStreams) {
      const claimable = claimableAmountService.getClaimableAmount(
        stream,
        calculatedAt,
      );
      claimableInTotal += BigInt(claimable.claimableAmount);
    }

    const totalStreamsCreated = outgoingStreams.length;
    const totalStreamedOut = sumStringI128(
      outgoingStreams.map((stream: any) => stream.withdrawnAmount),
    );
    const totalStreamedIn = sumStringI128(
      incomingStreams.map((stream: any) => stream.withdrawnAmount),
    );

    const activeOutgoingCount = outgoingStreams.filter(
      (stream: any) => stream.isActive,
    ).length;
    const activeIncomingCount = incomingStreams.filter(
      (stream: any) => stream.isActive,
    ).length;

    const truncated =
      outgoingStreams.length >= MAX_USER_STREAMS ||
      incomingStreams.length >= MAX_USER_STREAMS;

    const summary = {
      address,
      totalStreamsCreated,
      totalStreamedOut,
      totalStreamedIn,
      currentClaimable: claimableInTotal.toString(),
      activeOutgoingCount,
      activeIncomingCount,
      ...(truncated ? { truncated: true } : {}),
    } satisfies UserStreamSummary & { truncated?: boolean };

    setUserStreamSummaryCache(cacheKey, summary, nowMs);

    return res.status(200).json(summary);
  } catch (error) {
    logger.error("Error fetching user stream summary:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

const TOP_UP_AMOUNT_MAX_DIGITS = 30;

const topUpBodySchema = z.object({
  amount: z
    .string()
    .regex(/^\d+$/, "amount must be a positive integer string (XLM stroops)")
    .max(
      TOP_UP_AMOUNT_MAX_DIGITS,
      `amount must be at most ${TOP_UP_AMOUNT_MAX_DIGITS} digits long`,
    ),
});

/**
 * POST /v1/streams/:streamId/top-up
 * Adds tokens to a running stream. Only the stream sender may call this.
 */
export const topUpStreamHandler = async (req: Request, res: Response) => {
  const streamId = parseStreamId(
    Array.isArray(req.params.streamId)
      ? req.params.streamId[0]
      : req.params.streamId,
  );
  if (streamId === null) {
    return sendApiError(res, 400, "INVALID_STREAM_ID", "Invalid streamId");
  }

  const parsed = topUpBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return sendApiError(res, 400, "VALIDATION_ERROR", "Request validation failed", parsed.error.issues);
  }

  const amount = BigInt(parsed.data.amount);
  if (amount <= 0n) {
    return sendApiError(res, 400, "INVALID_AMOUNT", "amount must be a positive integer");
  }

  const callerAddress = (req as AuthenticatedRequest).user?.publicKey;
  if (!callerAddress) {
    return sendApiError(res, 401, "UNAUTHORIZED", "Authentication required");
  }

  try {
    const stream = await prisma.stream.findUnique({ where: { streamId } });
    if (!stream) {
      return sendApiError(res, 404, "NOT_FOUND", "Stream not found");
    }
    if (stream.sender !== callerAddress) {
      return sendApiError(res, 403, "FORBIDDEN", "Only the stream sender may top up this stream");
    }

    if (!stream.isActive) {
      return sendApiError(res, 409, "CONFLICT", "Cannot top up an inactive stream");
    }
    if (stream.isPaused) {
      return sendApiError(res, 409, "CONFLICT", "Cannot top up a paused stream");
    }

    let txHash: string;
    try {
      txHash = await topUpStream(streamId, amount, callerAddress);
    } catch (chainError) {
      // A failure here is the caller's transaction not landing: a reverted
      // contract call, a missing trustline, insufficient balance. Nothing was
      // written, so a 4xx is the honest answer.
      logger.error(`[topUp] stream=${streamId} on-chain call failed:`, chainError);
      return sendApiError(res, 400, "TOP_UP_FAILED", "Failed to top up stream on chain");
    }

    // #1848: the indexer's `handleStreamToppedUp` writes the same top-up from
    // the on-chain event, so this write is conditional on that event row not
    // existing yet and holds the stream's row lock while it decides. Exactly
    // one of the two writers moves `depositedAmount`, in either arrival order.
    const depositedAmount = await prisma.$transaction((tx) =>
      applyTopUpOnce(tx, { streamId, txHash, amount }),
    );

    invalidateUserStreamSummaryCache(stream.sender, stream.recipient);
    logger.info(`[topUp] stream=${streamId} amount=${amount} txHash=${txHash}`);
    return res
      .status(200)
      .json({ streamId, txHash, depositedAmount: depositedAmount.toString() });
  } catch (error) {
    // Reaching this catch means the top-up question is already settled — the
    // chain call either failed (handled above) or succeeded and this is the
    // bookkeeping. A database outage is not the client's error, so it must not
    // be reported as TOP_UP_FAILED: they would retry and pay twice. The
    // indexer reconciles the row from the confirmed event.
    logger.error(`[topUp] stream=${streamId} database update failed:`, error);
    if (error instanceof ApiError) {
      return sendApiError(res, error.statusCode, error.code, error.message, error.details);
    }
    const mapped = fromPrismaError(error);
    if (mapped) {
      return sendApiError(res, mapped.statusCode, mapped.code, mapped.message);
    }
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

/**
 * Dry-run a pause for the stream sender. Only the sender may pause their own
 * stream. Nothing is written to the database: `pause_stream` is authorized by
 * the sender's wallet, so the client has to sign and submit it, and the indexer
 * sets `isPaused` from the confirmed PAUSED event (issue #1847).
 */
export const pauseStream = async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;

    if (!authReq.user) {
      return sendApiError(res, 401, "UNAUTHORIZED", "Authentication required");
    }

    const streamIdParam = Array.isArray(req.params.streamId)
      ? req.params.streamId[0]
      : req.params.streamId;
    const parsedStreamId = parseStreamId(streamIdParam);
    if (parsedStreamId === null) {
      return sendApiError(res, 400, "INVALID_STREAM_ID", "Invalid streamId parameter");
    }

    // Fetch the stream from database
    const stream = await prisma.stream.findUnique({
      where: { streamId: parsedStreamId },
    });

    if (!stream) {
      return sendApiError(res, 404, "NOT_FOUND", "Stream not found");
    }

    // Verify the caller is the stream sender
    if (stream.sender !== authReq.user.publicKey) {
      return sendApiError(res, 403, "FORBIDDEN", "Only the stream sender can pause the stream");
    }

    // Check if stream is already paused
    if (stream.isPaused) {
      return sendApiError(res, 409, "CONFLICT", "Stream is already paused");
    }

    // Check if stream is still active
    if (!stream.isActive) {
      return sendApiError(res, 409, "CONFLICT", "Cannot pause an inactive stream");
    }

    try {
      // Call Soroban service to verify the pause operation would succeed
      await sorobanPauseStream(authReq.user.publicKey, parsedStreamId);

      logger.info(
        `Stream ${parsedStreamId} pause simulated by ${authReq.user.publicKey}`,
      );

      // `stream` is returned as read: the simulation cannot have changed it.
      return res.status(200).json({
        success: true,
        simulated: true,
        streamId: parsedStreamId,
        isPaused: stream.isPaused,
        stream,
        message:
          'Pause is available but was not submitted. Sign the simulated pause_stream transaction with the sender wallet.',
      });
    } catch (sorobanError) {
      logger.error(
        `Soroban pause failed for stream ${parsedStreamId}:`,
        sorobanError,
      );
      return sendApiError(res, 400, "PAUSE_FAILED", "Failed to pause stream on chain");
    }
  } catch (error) {
    logger.error("Error pausing stream:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

/**
 * Dry-run a resume for the stream sender. Only the sender may resume their own
 * stream. Nothing is written to the database — see `pauseStream`.
 */
export const resumeStream = async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;

    if (!authReq.user) {
      return sendApiError(res, 401, "UNAUTHORIZED", "Authentication required");
    }

    const streamIdParam = Array.isArray(req.params.streamId)
      ? req.params.streamId[0]
      : req.params.streamId;
    const parsedStreamId = parseStreamId(streamIdParam);
    if (parsedStreamId === null) {
      return sendApiError(res, 400, "INVALID_STREAM_ID", "Invalid streamId parameter");
    }

    // Fetch the stream from database
    const stream = await prisma.stream.findUnique({
      where: { streamId: parsedStreamId },
    });

    if (!stream) {
      return sendApiError(res, 404, "NOT_FOUND", "Stream not found");
    }

    // Verify the caller is the stream sender
    if (stream.sender !== authReq.user.publicKey) {
      return sendApiError(res, 403, "FORBIDDEN", "Only the stream sender can resume the stream");
    }

    // Mirror the contract's resume_stream guards before simulating: a cancelled
    // or fully drained stream stays inactive even while paused and cannot be
    // transitioned back to active by a resume.
    if (!stream.isActive) {
      return sendApiError(res, 409, "CONFLICT", "Cannot resume an inactive stream");
    }

    // An active stream that is not paused has already been resumed.
    if (!stream.isPaused) {
      return sendApiError(res, 409, "CONFLICT", "Stream is already active and not paused");
    }

    try {
      // Call Soroban service to verify the resume operation would succeed
      await sorobanResumeStream(authReq.user.publicKey, parsedStreamId);

      logger.info(
        `Stream ${parsedStreamId} resume simulated by ${authReq.user.publicKey}`,
      );

      // `stream` is returned as read: the simulation cannot have changed it.
      return res.status(200).json({
        success: true,
        simulated: true,
        streamId: parsedStreamId,
        isPaused: stream.isPaused,
        stream,
        message:
          'Resume is available but was not submitted. Sign the simulated resume_stream transaction with the sender wallet.',
      });
    } catch (sorobanError) {
      logger.error(
        `Soroban resume failed for stream ${parsedStreamId}:`,
        sorobanError,
      );
      return sendApiError(res, 400, "RESUME_FAILED", "Failed to resume stream on chain");
    }
  } catch (error) {
    logger.error("Error resuming stream:", error);
    return sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "A technical error occurred. Please try again later.");
  }
};

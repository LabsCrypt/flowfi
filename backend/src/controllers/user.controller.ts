import type { Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma.js";
import logger from "../logger.js";
import {
  registerUserSchema,
  STELLAR_PUBLIC_KEY_REGEX,
} from "../validators/user.validator.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import {
  DEFAULT_EVENTS_PAGE_SIZE,
  MAX_EVENTS_PAGE_SIZE,
  listEventsForWallet,
  parseEventTypeFilter,
} from "../repositories/streamEvent.repository.js";
import { parsePagination } from "../validators/stream.validator.js";
import * as exportService from "../services/export.service.js";
import { sendApiError } from "../lib/api-error.js";

/**
 * Public shape of a Stream, used when embedding streams inside a public
 * user response. Excludes nothing sensitive today, but is kept explicit
 * so newly added internal-only fields on the Stream model are not
 * leaked automatically.
 */
const publicStreamSelect = {
  id: true,
  streamId: true,
  sender: true,
  recipient: true,
  tokenAddress: true,
  ratePerSecond: true,
  depositedAmount: true,
  withdrawnAmount: true,
  startTime: true,
  lastUpdateTime: true,
  endTime: true,
  isActive: true,
  isPaused: true,
  pausedAt: true,
  totalPausedDuration: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Public shape of a User. Limits the response to fields that are safe to
 * expose to any caller, so internal-only fields added to the User model
 * later are excluded by default rather than leaked automatically.
 */
const publicUserSelect = {
  id: true,
  publicKey: true,
  createdAt: true,
  updatedAt: true,
  sentStreams: {
    take: 10,
    orderBy: { createdAt: "desc" as const },
    select: publicStreamSelect,
  },
  receivedStreams: {
    take: 10,
    orderBy: { createdAt: "desc" as const },
    select: publicStreamSelect,
  },
};

/**
 * Register a new wallet public key
 */
export const registerUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const validated = registerUserSchema.parse(req.body);
    const { publicKey } = validated;

    // Check if user already exists
    let user = await prisma.user.findUnique({
      where: { publicKey },
    });

    if (user) {
      return res.status(200).json(user);
    }

    // Create new user
    user = await prisma.user.create({
      data: { publicKey },
    });

    logger.info(`User registered: ${publicKey}`);
    return res.status(201).json(user);
  } catch (error) {
    return next(error);
  }
};

/**
 * Get user by public key
 */
export const getUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { publicKey } = req.params;
    if (typeof publicKey !== "string") {
      return sendApiError(res, 400, "INVALID_PUBLIC_KEY", "Invalid publicKey parameter");
    }
    if (!STELLAR_PUBLIC_KEY_REGEX.test(publicKey)) {
      return sendApiError(res, 400, "INVALID_PUBLIC_KEY", "Invalid Stellar public key format");
    }

    const user = await prisma.user.findUnique({
      where: { publicKey },
      select: publicUserSelect,
    });

    if (!user) {
      return sendApiError(res, 404, "NOT_FOUND", "User not found");
    }

    return res.status(200).json(user);
  } catch (error) {
    return next(error);
  }
};

/**
 * Get user events (history) - paginated list of stream events where the
 * given wallet was either the sender or recipient.
 *
 * Issue #1533: wallet history is private. The endpoint requires auth and the
 * `publicKey` path param must match the authenticated caller, mirroring
 * GET /v1/events.
 *
 * Query params:
 *   - type: optional comma-separated list of event types to filter by
 *     (e.g. "PAUSED,RESUMED"); unknown values are ignored, and a filter
 *     consisting entirely of unknown values is rejected with 400.
 *   - limit, offset, page: pagination (see repositories/streamEvent.repository.ts)
 *   - includeStream: set to "false" to omit the related `stream` object
 *     from each event (included by default, matching this endpoint's
 *     historical behavior).
 */
export const getUserEvents = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const callerPublicKey = (req as AuthenticatedRequest).user?.publicKey;
    if (!callerPublicKey) {
      return sendApiError(res, 401, "UNAUTHORIZED", "Authentication required");
    }

    const { publicKey } = req.params;
    if (typeof publicKey !== "string") {
      return sendApiError(res, 400, "INVALID_PUBLIC_KEY", "Invalid publicKey parameter");
    }
    if (!STELLAR_PUBLIC_KEY_REGEX.test(publicKey)) {
      return sendApiError(res, 400, "INVALID_PUBLIC_KEY", "Invalid Stellar public key format");
    }

    // Issue #1533: prevent unauthenticated/cross-wallet enumeration of a
    // wallet's stream history (same rule as GET /v1/events).
    if (publicKey !== callerPublicKey) {
      return sendApiError(
        res,
        403,
        "FORBIDDEN",
        "You can only view your own event history",
      );
    }

    const { requested, types } = parseEventTypeFilter(req.query["type"]);
    if (requested.length > 0 && types.length === 0) {
      return sendApiError(res, 400, "BAD_REQUEST", "No valid event types in `type` filter");
    }

    const pagination = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: DEFAULT_EVENTS_PAGE_SIZE,
      maxLimit: MAX_EVENTS_PAGE_SIZE,
    });
    if (!pagination.ok) {
      return sendApiError(res, 400, "BAD_REQUEST", pagination.message);
    }
    const { limit, offset } = pagination;

    // Preserve this endpoint's historical behavior of always embedding the
    // related stream, unless the caller opts out.
    const includeStream = req.query["includeStream"] !== "false";

    const result = await listEventsForWallet({
      address: publicKey,
      types,
      limit,
      offset,
      includeStream,
    });

    return res.status(200).json({
      data: result.events,
      total: result.total,
      hasMore: result.hasMore,
      limit: result.limit,
      offset: result.offset,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Get current authenticated user
 * Requires authMiddleware to be applied
 */
export const getCurrentUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const { publicKey } = authReq.user;

    // Try to get user from database
    const user = await prisma.user.findUnique({
      where: { publicKey },
      include: {
        sentStreams: {
          take: 10,
          orderBy: { createdAt: "desc" },
        },
        receivedStreams: {
          take: 10,
          orderBy: { createdAt: "desc" },
        },
      },
    });

    // If user doesn't exist in database, create in-memory user object
    if (!user) {
      logger.info(
        `User ${publicKey} authenticated but not in database, returning in-memory user`,
      );
      return res.status(200).json({
        publicKey,
        sentStreams: [],
        receivedStreams: [],
        inMemory: true,
      });
    }

    return res.status(200).json(user);
  } catch (error) {
    return next(error);
  }
};

/**
 * Export user transactions for accounting and tax purposes (Issue #1191)
 */
export const exportTransactions = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const addressParam = req.params.address;
    const address = Array.isArray(addressParam)
      ? addressParam[0]
      : addressParam;

    if (!address || !STELLAR_PUBLIC_KEY_REGEX.test(address)) {
      return sendApiError(res, 400, "INVALID_ADDRESS", "Invalid Stellar address");
    }

    const format = (req.query.format as string) || "csv";
    const direction =
      (req.query.direction as "incoming" | "outgoing" | "all") || "all";
    const startDate = req.query.startDate
      ? new Date(req.query.startDate as string)
      : null;
    const endDate = req.query.endDate
      ? new Date(req.query.endDate as string)
      : null;
    const tokenAddress = (req.query.tokenAddress as string | null) || null;

    if (!["csv", "json"].includes(format)) {
      return sendApiError(res, 400, "INVALID_FORMAT", "Invalid format. Must be csv or json");
    }

    if (!["incoming", "outgoing", "all"].includes(direction)) {
      return sendApiError(res, 400, "INVALID_DIRECTION", "Invalid direction. Must be incoming, outgoing, or all");
    }

    // Validate the complete range before calling either streaming exporter:
    // they write headers and a response prefix before querying the database.
    if (startDate && Number.isNaN(startDate.getTime())) {
      return sendApiError(res, 400, "INVALID_START_DATE", "startDate must be a valid date");
    }
    if (endDate && Number.isNaN(endDate.getTime())) {
      return sendApiError(res, 400, "INVALID_END_DATE", "endDate must be a valid date");
    }
    if (startDate && endDate && startDate.getTime() > endDate.getTime()) {
      return sendApiError(res, 400, "INVALID_DATE_RANGE", "startDate must be earlier than or equal to endDate");
    }

    const options: exportService.ExportOptions = {
      format: format as "csv" | "json",
      direction,
      startDate,
      endDate,
      tokenAddress,
    };

    if (format === "csv") {
      await exportService.streamTransactionCSV(address, options, res);
    } else {
      await exportService.streamTransactionJSON(address, options, res);
    }
  } catch (error) {
    logger.error("[Export] Error:", error);
    if (!res.headersSent) {
      return next(error);
    }
  }
};

// Resolver implementations for the GraphQL Stream schema.
//
// These are deliberately framework-agnostic: `schema.ts` wires them into Nexus
// fields, which keeps the data-access logic unit-testable on its own.

import type { Prisma } from "../../generated/prisma/index.js";
import type { GraphQLContext } from "../context.js";
import type { TokenMetadata } from "../dataloaders/index.js";
import { claimableAmountService } from "../../services/claimable.service.js";
import { MAX_USER_STREAMS } from "../../lib/query-limits.js";

/** Page size of `streams` when `first` is omitted. */
export const DEFAULT_STREAMS_PAGE_SIZE = 20;
/** Largest page `streams(first:)` returns; larger values are clamped to it (#1852). */
export const MAX_STREAMS_PAGE_SIZE = 100;

/**
 * The page size for a `streams(first:)` argument: the default when omitted,
 * clamped to `MAX_STREAMS_PAGE_SIZE` when larger. A negative value is an error:
 * Prisma reads a negative `take` as "from the end", which would page backwards.
 */
export function resolvePageSize(first: number | null | undefined): number {
  if (first === null || first === undefined) return DEFAULT_STREAMS_PAGE_SIZE;
  if (!Number.isInteger(first) || first < 0) {
    throw new Error(`Invalid 'first': must be an integer from 0 to ${MAX_STREAMS_PAGE_SIZE}.`);
  }
  return Math.min(first, MAX_STREAMS_PAGE_SIZE);
}

export interface StreamFilterInput {
  status?: string | null;
  tokenAddress?: string | null;
  sender?: string | null;
  recipient?: string | null;
}

export interface StreamsQueryArgs {
  first?: number | null;
  after?: string | null;
  filter?: StreamFilterInput | null;
}

export interface StreamConnection {
  edges: Array<{ node: unknown; cursor: string }>;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

/** Normalise Prisma's `bigint` values to the string form exposed by GraphQL. */
export function bigintToString(value: bigint | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toString();
}

function parseCursor(cursor: string | null | undefined): bigint | undefined {
  if (cursor === null || cursor === undefined || cursor === "") return undefined;
  try {
    return BigInt(cursor);
  } catch {
    return undefined;
  }
}

const MAX_U64 = 18446744073709551615n;

export async function resolveStream(
  ctx: GraphQLContext,
  streamId: number | string,
): Promise<unknown> {
  let id: bigint;
  try {
    id = BigInt(streamId);
  } catch {
    throw new Error(`Invalid stream identifier: ${streamId}`);
  }
  if (id < 0n || id > MAX_U64) {
    throw new Error(`Stream identifier out of supported range (0 to 2^64 - 1): ${streamId}`);
  }
  return ctx.loaders.stream.load(id);
}

export async function resolveStreams(
  ctx: GraphQLContext,
  args: StreamsQueryArgs,
): Promise<StreamConnection> {
  const take = resolvePageSize(args.first);
  const after = parseCursor(args.after);
  const filter = args.filter ?? {};

  const where: Prisma.StreamWhereInput = {};
  if (filter.status !== undefined && filter.status !== null) {
    const normalized = filter.status.toLowerCase().trim();
    switch (normalized) {
      case "active":
        where.isActive = true;
        where.isPaused = false;
        break;
      case "paused":
        where.isPaused = true;
        break;
      case "cancelled":
        where.isActive = false;
        where.events = { some: { eventType: "CANCELLED" } };
        break;
      case "completed":
        where.isActive = false;
        where.events = { some: { eventType: "COMPLETED" } };
        break;
      default:
        throw new Error(
          `Invalid status filter: '${filter.status}'. Supported statuses are 'active', 'paused', 'cancelled', 'completed'.`,
        );
    }
  }
  if (filter.tokenAddress) where.tokenAddress = filter.tokenAddress;
  if (filter.sender) where.sender = filter.sender;
  if (filter.recipient) where.recipient = filter.recipient;

  const rows = await ctx.prisma.stream.findMany({
    where,
    take: take + 1,
    orderBy: { streamId: "desc" },
    ...(after !== undefined ? { cursor: { streamId: after }, skip: 1 } : {}),
  });

  const hasNextPage = rows.length > take;
  const page = hasNextPage ? rows.slice(0, take) : rows;

  return {
    edges: page.map((node) => ({ node, cursor: node.streamId.toString() })),
    pageInfo: {
      hasNextPage,
      endCursor: page.length > 0 ? page[page.length - 1]!.streamId.toString() : null,
    },
  };
}

export interface AccountOverview {
  totalDeposited: string;
  totalWithdrawn: string;
  totalClaimable: string;
  activeStreams: number;
  /** True when either direction reached `MAX_USER_STREAMS` and was cut off. */
  truncated: boolean;
}

const OVERVIEW_SELECT = {
  streamId: true,
  recipient: true,
  tokenAddress: true,
  depositedAmount: true,
  withdrawnAmount: true,
  ratePerSecond: true,
  startTime: true,
  lastUpdateTime: true,
  isActive: true,
  isPaused: true,
  pausedAt: true,
  totalPausedDuration: true,
} as const;

export async function resolveAccountOverview(
  ctx: GraphQLContext,
  address: string,
): Promise<AccountOverview> {
  // Amounts are persisted as decimal strings (i128 precision), so Prisma's
  // numeric `_sum` aggregate cannot be used; sum them in BigInt here instead.
  //
  // Same cap as the REST summary (#1852): at most MAX_USER_STREAMS of the most
  // recent streams per direction. Self-directed streams appear in both lists
  // and are counted once.
  const [outgoing, incoming] = await Promise.all([
    ctx.prisma.stream.findMany({
      where: { sender: address },
      orderBy: { startTime: "desc" },
      take: MAX_USER_STREAMS,
      select: OVERVIEW_SELECT,
    }),
    ctx.prisma.stream.findMany({
      where: { recipient: address },
      orderBy: { startTime: "desc" },
      take: MAX_USER_STREAMS,
      select: OVERVIEW_SELECT,
    }),
  ]);
  const streams = [...new Map([...outgoing, ...incoming].map((s) => [s.streamId, s])).values()];
  const truncated = outgoing.length >= MAX_USER_STREAMS || incoming.length >= MAX_USER_STREAMS;

  let deposited = 0n;
  let withdrawn = 0n;
  let claimable = 0n;
  let activeStreams = 0;
  const now = Math.floor(Date.now() / 1000);
  for (const stream of streams) {
    deposited += BigInt(stream.depositedAmount);
    withdrawn += BigInt(stream.withdrawnAmount);
    if (stream.isActive) activeStreams++;
    if (stream.recipient === address) {
      claimable += BigInt(claimableAmountService.getClaimableAmount(stream, now).claimableAmount);
    }
  }

  return {
    totalDeposited: deposited.toString(),
    totalWithdrawn: withdrawn.toString(),
    totalClaimable: claimable.toString(),
    activeStreams,
    truncated,
  };
}

export async function resolveStreamEvents(
  ctx: GraphQLContext,
  streamId: bigint,
): Promise<unknown[]> {
  return ctx.loaders.eventsByStream.load(streamId);
}

export async function resolveStreamToken(
  ctx: GraphQLContext,
  tokenAddress: string,
): Promise<TokenMetadata | null> {
  return ctx.loaders.token.load(tokenAddress);
}

/**
 * Position receipts are minted on-chain (soulbound position NFTs). The backend
 * indexer does not persist them yet, so this resolver returns an empty list
 * rather than issuing an unbatched per-stream query.
 */
export async function resolveStreamPositions(): Promise<never[]> {
  return [];
}

// DataLoader batching helpers for GraphQL queries.
//
// Each loader collapses the N+1 lookups produced by nested fields into a single
// indexed SQL query per request (e.g. `WHERE streamId IN (...)`), then hands the
// results back to the caller in the exact order the keys were requested.

import DataLoader from "dataloader";
import type { PrismaClient, Stream, StreamEvent, TokenRegistry } from "../../generated/prisma/index.js";

export interface TokenMetadata {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  iconUrl: string | null;
}

export interface DataLoaders {
  stream: DataLoader<bigint, Stream | null>;
  eventsByStream: DataLoader<bigint, StreamEvent[]>;
  token: DataLoader<string, TokenMetadata | null>;
}

/**
 * Batch stream lookups into a single SQL `WHERE streamId IN (...)` query.
 */
export async function batchStreamsByIds(
  prisma: PrismaClient,
  streamIds: readonly bigint[],
): Promise<(Stream | null)[]> {
  const rows = await prisma.stream.findMany({
    where: { streamId: { in: [...streamIds] } },
  });
  const byId = new Map<bigint, Stream>(rows.map((row) => [row.streamId, row]));
  return streamIds.map((id) => byId.get(id) ?? null);
}

/**
 * Most events returned for one stream by `Stream.events`: the most recent
 * ones, newest first. The full history is available from the REST events
 * endpoint, which paginates.
 */
export const MAX_EVENTS_PER_STREAM = 100;

const EVENT_ORDER = [{ timestamp: "desc" as const }, { id: "asc" as const }];

/**
 * Group the most recent events (at most `MAX_EVENTS_PER_STREAM` each) for
 * multiple streams, preserving the requested key order (#1852).
 *
 * The common case is one indexed query bounded at `MAX_EVENTS_PER_STREAM` rows
 * per key. If that bound is hit, one busy stream may have used up rows another
 * stream was owed, so each stream left short is re-read on its own (also
 * bounded). Every stream gets exactly its newest events, up to the cap, and no
 * query is unbounded.
 */
export async function batchEventsByStreamIds(
  prisma: PrismaClient,
  streamIds: readonly bigint[],
): Promise<StreamEvent[][]> {
  const keys = [...new Set(streamIds)];
  const budget = MAX_EVENTS_PER_STREAM * keys.length;
  const rows = await prisma.streamEvent.findMany({
    where: { streamId: { in: keys } },
    orderBy: EVENT_ORDER,
    take: budget,
  });

  const byStream = new Map<bigint, StreamEvent[]>();
  for (const row of rows) {
    const bucket = byStream.get(row.streamId);
    if (!bucket) {
      byStream.set(row.streamId, [row]);
    } else if (bucket.length < MAX_EVENTS_PER_STREAM) {
      bucket.push(row);
    }
  }

  if (rows.length >= budget) {
    const short = keys.filter((id) => (byStream.get(id)?.length ?? 0) < MAX_EVENTS_PER_STREAM);
    const refetched = await Promise.all(
      short.map((id) =>
        prisma.streamEvent.findMany({
          where: { streamId: id },
          orderBy: EVENT_ORDER,
          take: MAX_EVENTS_PER_STREAM,
        }),
      ),
    );
    short.forEach((id, index) => byStream.set(id, refetched[index]!));
  }

  return streamIds.map((id) => byStream.get(id) ?? []);
}

/**
 * Resolve token metadata for many contract addresses in one query.
 */
export async function batchTokensByAddresses(
  prisma: PrismaClient,
  addresses: readonly string[],
): Promise<(TokenMetadata | null)[]> {
  const rows = await prisma.tokenRegistry.findMany({
    where: { contractAddress: { in: [...addresses] } },
  });
  const byAddress = new Map<string, TokenRegistry>(rows.map((row) => [row.contractAddress, row]));
  return addresses.map((address) => {
    const row = byAddress.get(address);
    return row
      ? {
          address: row.contractAddress,
          symbol: row.symbol,
          name: row.name,
          decimals: row.decimals,
          iconUrl: row.iconUrl,
        }
      : null;
  });
}

/**
 * Create a per-request set of DataLoaders bound to the given Prisma client.
 */
export function createDataLoaders(prisma: PrismaClient): DataLoaders {
  return {
    stream: new DataLoader<bigint, Stream | null>((ids) => batchStreamsByIds(prisma, ids)),
    eventsByStream: new DataLoader<bigint, StreamEvent[]>((ids) =>
      batchEventsByStreamIds(prisma, ids),
    ),
    token: new DataLoader<string, TokenMetadata | null>((addresses) =>
      batchTokensByAddresses(prisma, addresses),
    ),
  };
}

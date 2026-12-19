import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    stream: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    streamEvent: {
      findMany: vi.fn(),
    },
    tokenRegistry: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: prismaMock,
  default: prismaMock,
}));

vi.mock("../src/lib/redis.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/redis.js")>()),
  getPublisher: vi.fn(() => null),
}));

vi.mock("../src/workers/soroban-event-worker.js", () => ({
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

vi.mock("../src/services/sorobanService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/sorobanService.js")>()),
  checkRpcHealth: vi.fn(async () => true),
  getLatestLedger: vi.fn(async () => 0),
}));

import app from "../src/app.js";
import { parse } from "graphql/index.js";
import { schema } from "../src/graphql/schema.js";
import { batchEventsByStreamIds, MAX_EVENTS_PER_STREAM } from "../src/graphql/dataloaders/index.js";
import {
  MAX_QUERY_COST,
  MAX_QUERY_DEPTH,
  measureOperation,
  selectOperation,
} from "../src/graphql/query-cost.js";
import { MAX_STREAMS_PAGE_SIZE, resolvePageSize } from "../src/graphql/resolvers/stream.resolver.js";
import { MAX_USER_STREAMS } from "../src/lib/query-limits.js";

/** GraphQL query limits on the public endpoint (#1852). */

const ADDRESS = "GABCDEF1234567890ABCDEF1234567890ABCDEF12345678";

const post = (query: string, variables?: Record<string, unknown>) =>
  request(app).post("/graphql").send({ query, variables });

function streamRow(id: number, overrides: Record<string, unknown> = {}) {
  return {
    streamId: BigInt(id),
    sender: "G-OTHER",
    recipient: ADDRESS,
    tokenAddress: "TOKEN_A",
    depositedAmount: "1000",
    withdrawnAmount: "0",
    ratePerSecond: "1",
    startTime: 1n,
    lastUpdateTime: 1n,
    isActive: false,
    isPaused: false,
    pausedAt: null,
    totalPausedDuration: 0,
    ...overrides,
  };
}

function eventRow(streamId: bigint, n: number) {
  return {
    id: `${streamId}-${n}`,
    streamId,
    eventType: "WITHDRAWN",
    amount: "1",
    transactionHash: `tx-${streamId}-${n}`,
    ledgerSequence: n,
    timestamp: BigInt(1_000_000 - n),
    metadata: null,
    createdAt: new Date(0),
  };
}

const cost = (query: string, variables?: Record<string, unknown>) => {
  const document = parse(query);
  return measureOperation(schema, document, selectOperation(document)!, variables);
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.stream.findMany.mockResolvedValue([]);
  prismaMock.streamEvent.findMany.mockResolvedValue([]);
  prismaMock.tokenRegistry.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("streams(first:) is clamped", () => {
  it.each([
    [undefined, 20],
    [null, 20],
    [0, 0],
    [1, 1],
    [MAX_STREAMS_PAGE_SIZE, MAX_STREAMS_PAGE_SIZE],
    [MAX_STREAMS_PAGE_SIZE + 1, MAX_STREAMS_PAGE_SIZE],
    [1_000_000, MAX_STREAMS_PAGE_SIZE],
  ])("resolvePageSize(%s) is %d", (first, expected) => {
    expect(resolvePageSize(first as number | null | undefined)).toBe(expected);
  });

  it("asks the database for at most one page plus one row", async () => {
    const response = await post("{ streams(first: 1000000) { edges { node { id } } pageInfo { hasNextPage } } }");

    expect(response.body.errors).toBeUndefined();
    expect(prismaMock.stream.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: MAX_STREAMS_PAGE_SIZE + 1 }),
    );
  });

  it("applies the clamp to a variable too", async () => {
    await post("query ($n: Int) { streams(first: $n) { edges { cursor } } }", { n: 5_000 });

    expect(prismaMock.stream.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: MAX_STREAMS_PAGE_SIZE + 1 }),
    );
  });

  it("rejects a negative first instead of paging backwards", async () => {
    const response = await post("{ streams(first: -5) { edges { cursor } } }");

    expect(response.body.errors[0].message).toMatch(/Invalid 'first'/);
    expect(prismaMock.stream.findMany).not.toHaveBeenCalled();
  });
});

describe("Stream.events is bounded", () => {
  it("asks for at most MAX_EVENTS_PER_STREAM rows per stream, newest first", async () => {
    await batchEventsByStreamIds(prismaMock as never, [1n, 2n, 3n]);

    expect(prismaMock.streamEvent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.streamEvent.findMany).toHaveBeenCalledWith({
      where: { streamId: { in: [1n, 2n, 3n] } },
      orderBy: [{ timestamp: "desc" }, { id: "asc" }],
      take: 3 * MAX_EVENTS_PER_STREAM,
    });
  });

  it("caps each stream and keeps the requested key order", async () => {
    const busy = Array.from({ length: MAX_EVENTS_PER_STREAM + 20 }, (_, n) => eventRow(2n, n));
    prismaMock.streamEvent.findMany.mockResolvedValueOnce([...busy, eventRow(1n, 0)]);

    const [first, second, third] = await batchEventsByStreamIds(prismaMock as never, [1n, 2n, 3n]);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(MAX_EVENTS_PER_STREAM);
    expect(second![0]!.id).toBe("2-0");
    expect(third).toEqual([]);
  });

  it("re-reads, bounded, a stream that a busier one crowded out of the batch", async () => {
    // Stream 2 alone fills the whole budget of 2 * cap, so stream 1 got nothing.
    const flood = Array.from({ length: 2 * MAX_EVENTS_PER_STREAM }, (_, n) => eventRow(2n, n));
    prismaMock.streamEvent.findMany
      .mockResolvedValueOnce(flood)
      .mockResolvedValueOnce([eventRow(1n, 0), eventRow(1n, 1)]);

    const [first, second] = await batchEventsByStreamIds(prismaMock as never, [1n, 2n]);

    expect(prismaMock.streamEvent.findMany).toHaveBeenNthCalledWith(2, {
      where: { streamId: 1n },
      orderBy: [{ timestamp: "desc" }, { id: "asc" }],
      take: MAX_EVENTS_PER_STREAM,
    });
    expect(prismaMock.streamEvent.findMany).toHaveBeenCalledTimes(2);
    expect(first!.map((event) => event.id)).toEqual(["1-0", "1-1"]);
    expect(second).toHaveLength(MAX_EVENTS_PER_STREAM);
  });

  it("returns the same events for a stream requested twice", async () => {
    prismaMock.streamEvent.findMany.mockResolvedValueOnce([eventRow(7n, 0)]);

    const [a, b] = await batchEventsByStreamIds(prismaMock as never, [7n, 7n]);

    expect(prismaMock.streamEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { streamId: { in: [7n] } }, take: MAX_EVENTS_PER_STREAM }),
    );
    expect(a).toEqual(b);
  });
});

describe("accountOverview respects MAX_USER_STREAMS", () => {
  const query = `{ accountOverview(address: "${ADDRESS}") { totalDeposited activeStreams truncated } }`;

  it("caps each direction at MAX_USER_STREAMS, most recent first", async () => {
    const response = await post(query);

    expect(response.body.errors).toBeUndefined();
    expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(2);
    for (const where of [{ sender: ADDRESS }, { recipient: ADDRESS }]) {
      expect(prismaMock.stream.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where, orderBy: { startTime: "desc" }, take: MAX_USER_STREAMS }),
      );
    }
    expect(response.body.data.accountOverview.truncated).toBe(false);
  });

  it("flags a truncated overview when a direction hits the cap", async () => {
    const full = Array.from({ length: MAX_USER_STREAMS }, (_, n) => streamRow(n + 1));
    prismaMock.stream.findMany.mockImplementation(async ({ where }: { where: { recipient?: string } }) =>
      where.recipient ? full : [],
    );

    const response = await post(query);

    expect(response.body.data.accountOverview).toEqual({
      totalDeposited: String(1000 * MAX_USER_STREAMS),
      activeStreams: 0,
      truncated: true,
    });
  });

  it("counts a self-directed stream once although both queries return it", async () => {
    prismaMock.stream.findMany.mockResolvedValue([streamRow(1, { sender: ADDRESS })]);

    const response = await post(query);

    expect(response.body.data.accountOverview.totalDeposited).toBe("1000");
  });
});

describe("depth and cost limits", () => {
  it("measures a page of streams with events by its page size and the events cap", () => {
    expect(cost("{ streams(first: 2) { edges { node { events { id } } } } }")).toEqual({
      depth: 5,
      // streams + 2 * (edges + node + events + cap * id)
      cost: 1 + 2 * (3 + MAX_EVENTS_PER_STREAM),
    });
  });

  it("expands fragments and counts every alias", () => {
    const single = cost("{ streams(first: 10) { edges { node { id sender } } } }").cost;
    const viaFragments = cost(`
      { a: streams(first: 10) { ...Page } b: streams(first: 10) { ...Page } }
      fragment Page on StreamConnection { edges { node { ... on Stream { id sender } } } }
    `).cost;

    expect(viaFragments).toBe(2 * single);
  });

  it("runs an ordinary dashboard query", async () => {
    const response = await post(
      "{ streams(first: 20) { edges { node { id streamId sender token { symbol } events { id eventType amount timestamp } } } pageInfo { hasNextPage endCursor } } }",
    );

    expect(response.body.errors).toBeUndefined();
  });

  it("rejects the abusive query from the issue once it is aliased, before touching the database", async () => {
    const page = "streams(first: 1000000) { edges { node { events { id } } } }";
    const response = await post(`{ a: ${page} b: ${page} c: ${page} }`);

    expect(response.status).toBe(200);
    expect(response.body.data).toBeUndefined();
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors[0]).toMatchObject({
      message: expect.stringContaining(`exceeds the maximum of ${MAX_QUERY_COST}`),
      extensions: { code: "QUERY_TOO_COMPLEX", limit: MAX_QUERY_COST, actual: expect.any(Number) },
    });
    expect(prismaMock.stream.findMany).not.toHaveBeenCalled();
    expect(prismaMock.streamEvent.findMany).not.toHaveBeenCalled();
  });

  it("rejects a full page with every event field", async () => {
    const response = await post(
      "{ streams(first: 100) { edges { node { id events { id streamId eventType amount transactionHash ledgerSequence timestamp } } } } }",
    );

    expect(response.body.errors[0].extensions.code).toBe("QUERY_TOO_COMPLEX");
  });

  it("uses variables when pricing a query", async () => {
    const query =
      "query ($n: Int) { streams(first: $n) { edges { node { id events { id streamId eventType amount transactionHash ledgerSequence timestamp } } } } }";

    expect((await post(query, { n: 100 })).body.errors[0].extensions.code).toBe("QUERY_TOO_COMPLEX");
    expect((await post(query, { n: 10 })).body.errors).toBeUndefined();
  });

  it("measures depth through fragments, skips introspection, and flags anything past the limit", async () => {
    // Today's schema cannot nest past 5 levels; the limit guards future fields.
    const viaFragment = "{ streams { edges { node { ...F } } } } fragment F on Stream { token { address } events { id } }";
    expect(cost(viaFragment).depth).toBe(5);

    const introspection = "{ __schema { types { fields { type { name } } } } }";
    expect(cost(introspection)).toEqual({ depth: 1, cost: 1 });

    const { checkQueryLimits } = await import("../src/graphql/query-cost.js");
    expect(checkQueryLimits({ depth: MAX_QUERY_DEPTH + 1, cost: 1 })).toMatchObject({
      code: "QUERY_TOO_DEEP",
      limit: MAX_QUERY_DEPTH,
      actual: MAX_QUERY_DEPTH + 1,
    });
    expect(checkQueryLimits({ depth: MAX_QUERY_DEPTH, cost: MAX_QUERY_COST })).toBeNull();
  });

  it("still reports parse and validation errors as GraphQL errors", async () => {
    const parseError = await post("{ streams(");
    const unknownField = await post("{ nope }");

    expect(parseError.status).toBe(200);
    expect(parseError.body.errors[0].message).toMatch(/Syntax Error/);
    expect(unknownField.body.errors[0].message).toMatch(/Cannot query field "nope"/);
  });
});

describe("introspection", () => {
  const query = "{ __schema { queryType { name } } }";

  it("is available outside production", async () => {
    const response = await post(query);

    expect(response.body.data.__schema.queryType.name).toBe("Query");
  });

  it("is disabled in production", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const response = await post(query);

    expect(response.body.data).toBeUndefined();
    expect(response.body.errors[0].message).toMatch(/introspection/i);
  });

  it("can be re-enabled in production with GRAPHQL_INTROSPECTION=true", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("GRAPHQL_INTROSPECTION", "true");

    const response = await post(query);

    expect(response.body.data.__schema.queryType.name).toBe("Query");
  });
});

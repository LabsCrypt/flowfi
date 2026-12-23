import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  formatAmount,
  getProtocolFeeForEvent,
  mapEventToTransaction,
  transactionToCSVRow,
  streamTransactionCSV,
  streamTransactionJSON,
} from "../src/services/export.service.js";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    stream: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: prismaMock,
  default: prismaMock,
}));

describe("Export Service - Issues #1700 & #1701", () => {
  const userAddress = "GUSER1234567890ABCDEF1234567890ABCDEF1234567890";
  const counterparty = "GPARTY1234567890ABCDEF1234567890ABCDEF1234567890";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("CSV formula injection", () => {
    const baseRecord = {
      timestamp: "2024-01-01T00:00:00.000Z",
      streamId: "1",
      transactionHash: "hash",
      eventType: "WITHDRAWN",
      direction: "outgoing",
      counterpartyAddress: "GCOUNTERPARTY",
      tokenContract: "CTOKEN",
      grossAmountStroops: "100",
      grossAmountFormatted: "0.0000100",
      protocolFeeDeducted: "0",
      netAmount: "0.0000100",
    };

    it.each(["=", "+", "-", "@", "\t", "\r"])("neutralizes a leading %j", (prefix) => {
      const row = transactionToCSVRow({ ...baseRecord, timestamp: `${prefix}1+1` });
      expect(row.startsWith(`"'${prefix}1+1"`)).toBe(prefix === "\r");
      if (prefix !== "\r") expect(row.startsWith(`'${prefix}1+1,`)).toBe(true);
    });
  });

  describe("Issue #1700: Use indexed protocol fees in accounting exports", () => {
    it("reports zero fee on withdrawals and preserves exact net amount (no fabricated 0.5% fee)", () => {
      const withdrawalEvent = {
        eventType: "WITHDRAWN",
        amount: "10000000", // 1 token (7 decimals)
        transactionHash: "tx_withdrawn_1",
        timestamp: 1700000000n,
      };

      const stream = {
        streamId: 42n,
        sender: counterparty,
        recipient: userAddress,
        tokenAddress: "CDK...",
        events: [withdrawalEvent],
      };

      const fee = getProtocolFeeForEvent(withdrawalEvent, stream);
      expect(fee).toBe("0");

      const tx = mapEventToTransaction(withdrawalEvent, stream, userAddress);
      expect(tx.protocolFeeDeducted).toBe("0");
      expect(tx.grossAmountStroops).toBe("10000000");
      expect(tx.grossAmountFormatted).toBe("1.0000000");
      expect(tx.netAmount).toBe("1.0000000");
    });

    it("derives nonzero fee on stream creation from indexed FEE_COLLECTED event", () => {
      const createEvent = {
        eventType: "CREATED",
        amount: "10000000",
        transactionHash: "tx_create_1",
        timestamp: 1700000000n,
      };

      const feeEvent = {
        eventType: "FEE_COLLECTED",
        amount: "200000", // 0.02 token fee
        transactionHash: "tx_create_1",
        timestamp: 1700000000n,
      };

      const stream = {
        streamId: 42n,
        sender: userAddress,
        recipient: counterparty,
        tokenAddress: "CDK...",
        events: [createEvent, feeEvent],
      };

      const fee = getProtocolFeeForEvent(createEvent, stream);
      expect(fee).toBe("200000");

      const tx = mapEventToTransaction(createEvent, stream, userAddress);
      expect(tx.protocolFeeDeducted).toBe("200000");
      expect(tx.grossAmountFormatted).toBe("1.0000000");
      expect(tx.netAmount).toBe("0.9800000"); // 10000000 - 200000 = 9800000
    });

    it("derives fee from metadata if indexed FEE_COLLECTED event is not in stream events", () => {
      const topUpEvent = {
        eventType: "TOPPED_UP",
        amount: "5000000",
        transactionHash: "tx_topup_1",
        timestamp: 1700000100n,
        metadata: JSON.stringify({ feeAmount: "50000" }),
      };

      const stream = {
        streamId: 42n,
        sender: userAddress,
        recipient: counterparty,
        tokenAddress: "CDK...",
        events: [topUpEvent],
      };

      const fee = getProtocolFeeForEvent(topUpEvent, stream);
      expect(fee).toBe("50000");

      const tx = mapEventToTransaction(topUpEvent, stream, userAddress);
      expect(tx.protocolFeeDeducted).toBe("50000");
      expect(tx.netAmount).toBe("0.4950000");
    });
  });

  describe("Issue #1701: Terminate accounting export responses after streaming errors", () => {
    function createMockResponse() {
      const res: any = {
        headersSent: false,
        statusCode: 200,
        headers: {},
        writtenChunks: [] as string[],
        ended: false,
        destroyed: false,
        destroyError: null as any,
        setHeader: vi.fn((key: string, val: string) => {
          res.headers[key] = val;
        }),
        status: vi.fn((code: number) => {
          res.statusCode = code;
          return res;
        }),
        json: vi.fn((data: any) => {
          res.jsonData = data;
          res.ended = true;
          return res;
        }),
        write: vi.fn((chunk: string) => {
          res.headersSent = true;
          res.writtenChunks.push(chunk);
          return true;
        }),
        end: vi.fn(() => {
          res.ended = true;
        }),
        destroy: vi.fn((err?: any) => {
          res.destroyed = true;
          res.destroyError = err;
        }),
      };
      return res;
    }

    it("terminates CSV export with res.destroy when database fails after headersSent", async () => {
      const mockRes = createMockResponse();

      // In the loop, findMany throws an error
      prismaMock.stream.findMany.mockRejectedValueOnce(new Error("Database connection dropped mid-stream"));

      await streamTransactionCSV(userAddress, { format: "csv", direction: "all" }, mockRes);

      expect(mockRes.headersSent).toBe(true); // res.write(CSV_HEADERS) happened
      expect(mockRes.destroyed).toBe(true);
      expect(mockRes.destroyError?.message).toBe("Database connection dropped mid-stream");
      expect(mockRes.setHeader).not.toHaveBeenCalledWith("Transfer-Encoding", "chunked");
    });

    it("terminates JSON export with res.destroy when database fails after headersSent", async () => {
      const mockRes = createMockResponse();

      prismaMock.stream.findMany.mockRejectedValueOnce(new Error("Database error mid-json"));

      await streamTransactionJSON(userAddress, { format: "json", direction: "all" }, mockRes);

      expect(mockRes.headersSent).toBe(true); // res.write('{"transactions":[') happened
      expect(mockRes.destroyed).toBe(true);
      expect(mockRes.destroyError?.message).toBe("Database error mid-json");
      expect(mockRes.setHeader).not.toHaveBeenCalledWith("Transfer-Encoding", "chunked");
    });

    it("handles fallback to res.end() if res.destroy is unavailable", async () => {
      const mockRes = createMockResponse();
      delete mockRes.destroy;

      prismaMock.stream.findMany.mockRejectedValueOnce(new Error("DB error"));

      await streamTransactionCSV(userAddress, { format: "csv", direction: "all" }, mockRes);

      expect(mockRes.headersSent).toBe(true);
      expect(mockRes.ended).toBe(true);
    });
  });

  describe("Issue #2009: formatAmount", () => {
    it.each([
      ["-5000000", 7, "-0.5000000"],
      ["5000000", 7, "0.5000000"],
      ["-10000000", 7, "-1.0000000"],
      ["-12345678901", 7, "-1234.5678901"],
      ["0", 7, "0.0000000"],
      ["-1", 7, "-0.0000001"],
      ["42", 0, "42"],
      ["-42", 0, "-42"],
      // 10 ** 30 is not exactly representable as a Number; BigInt keeps it exact.
      ["1000000000000000000000000000000", 30, "1.000000000000000000000000000000"],
    ])("formatAmount(%j, %d) === %j", (stroops, decimals, expected) => {
      expect(formatAmount(stroops, decimals)).toBe(expected);
    });

    it("rejects invalid decimals", () => {
      expect(() => formatAmount("1", -1)).toThrow(RangeError);
      expect(() => formatAmount("1", 1.5)).toThrow(RangeError);
    });
  });

  describe("Issue #2009: deterministic pagination, backpressure and disconnects", () => {
    /** An EventEmitter-backed response so drain/close behave like a real socket. */
    function createStreamingResponse(writeReturns: () => boolean = () => true) {
      const res: any = new EventEmitter();
      Object.assign(res, {
        headersSent: false,
        destroyed: false,
        chunks: [] as string[],
        setHeader: vi.fn(),
        status: vi.fn(() => res),
        json: vi.fn(() => res),
        write: vi.fn((chunk: string) => {
          res.headersSent = true;
          res.chunks.push(chunk);
          return writeReturns();
        }),
        end: vi.fn(),
        destroy: vi.fn(),
      });
      return res;
    }

    function makeStreams(count: number, offset = 0) {
      const createdAt = new Date("2024-01-01T00:00:00.000Z"); // identical for every stream
      return Array.from({ length: count }, (_, i) => {
        const n = offset + i;
        return {
          id: `stream-${String(n).padStart(4, "0")}`,
          streamId: BigInt(n),
          sender: userAddress,
          recipient: counterparty,
          tokenAddress: "CTOKEN",
          createdAt,
          events: [
            {
              eventType: "CREATED",
              amount: "10000000",
              transactionHash: `tx-${n}`,
              timestamp: 1700000000n,
            },
          ],
        };
      });
    }

    it.each([
      ["CSV", streamTransactionCSV],
      ["JSON", streamTransactionJSON],
    ] as const)("%s export orders by (createdAt, id) and pages with an id cursor", async (_kind, fn) => {
      const page1 = makeStreams(100);
      const page2 = makeStreams(3, 100);
      prismaMock.stream.findMany.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
      const res = createStreamingResponse();

      await fn(userAddress, { format: "csv", direction: "all" }, res);

      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(2);
      const [first, second] = prismaMock.stream.findMany.mock.calls.map((c: any[]) => c[0]);
      expect(first.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
      expect(first.cursor).toBeUndefined();
      expect(second.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
      expect(second).toMatchObject({ skip: 1, cursor: { id: "stream-0099" } });
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it("writes every row exactly once across pages with identical createdAt", async () => {
      prismaMock.stream.findMany
        .mockResolvedValueOnce(makeStreams(100))
        .mockResolvedValueOnce(makeStreams(5, 100));
      const res = createStreamingResponse();

      await streamTransactionJSON(userAddress, { format: "json", direction: "all" }, res);

      const body = JSON.parse(res.chunks.join(""));
      expect(body.metadata.totalRecords).toBe(105);
      const hashes = body.transactions.map((t: any) => t.transactionHash);
      expect(new Set(hashes).size).toBe(105);
    });

    it("waits for drain when res.write returns false", async () => {
      prismaMock.stream.findMany.mockResolvedValueOnce(makeStreams(2));
      let full = true;
      const res = createStreamingResponse(() => !full);

      const done = streamTransactionCSV(userAddress, { format: "csv", direction: "all" }, res);
      await new Promise((r) => setImmediate(r));

      // Only the header has been written; the export is parked on drain.
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(prismaMock.stream.findMany).not.toHaveBeenCalled();

      full = false;
      res.emit("drain");
      await done;

      expect(res.write).toHaveBeenCalledTimes(3); // header + 2 rows
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(res.listenerCount("drain")).toBe(0);
      expect(res.listenerCount("close")).toBe(0);
    });

    it("stops querying and does not end the response when the client disconnects", async () => {
      const res = createStreamingResponse();
      prismaMock.stream.findMany.mockImplementationOnce(async () => {
        res.emit("close"); // client goes away while the first page is loading
        return makeStreams(100);
      });

      await streamTransactionCSV(userAddress, { format: "csv", direction: "all" }, res);

      expect(prismaMock.stream.findMany).toHaveBeenCalledTimes(1);
      expect(res.write).toHaveBeenCalledTimes(1); // header only
      expect(res.end).not.toHaveBeenCalled();
      expect(res.listenerCount("close")).toBe(0);
    });

    it("unblocks a pending drain wait when the client disconnects", async () => {
      prismaMock.stream.findMany.mockResolvedValueOnce(makeStreams(2));
      const res = createStreamingResponse(() => false);

      const done = streamTransactionJSON(userAddress, { format: "json", direction: "all" }, res);
      await new Promise((r) => setImmediate(r));
      res.emit("close");
      await done;

      expect(prismaMock.stream.findMany).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    });
  });
});

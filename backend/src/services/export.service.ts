/**
 * Transaction Export Service for Tax & Accounting (Issue #1191)
 * Generates CSV/JSON exports for bookkeeping and tax filings
 */
import type { Response } from "express";
import { prisma } from "../lib/prisma.js";
import logger from "../logger.js";
import { sendApiError } from "../lib/api-error.js";

export interface ExportOptions {
  format: "csv" | "json";
  direction: "incoming" | "outgoing" | "all";
  startDate?: Date | null;
  endDate?: Date | null;
  tokenAddress?: string | null;
}

export interface TransactionRecord {
  timestamp: string;
  streamId: string;
  transactionHash: string;
  eventType: string;
  direction: "OUTGOING" | "INCOMING";
  counterpartyAddress: string;
  tokenContract: string;
  grossAmountStroops: string;
  grossAmountFormatted: string;
  protocolFeeDeducted: string;
  netAmount: string;
}

const CSV_HEADERS = [
  "Timestamp (UTC)",
  "Stream ID",
  "Transaction Hash",
  "Event Type",
  "Direction",
  "Counterparty Address",
  "Token Contract",
  "Gross Amount (Stroops)",
  "Gross Amount (Formatted)",
  "Protocol Fee Deducted",
  "Net Amount",
].join(",");

/**
 * Format amount from stroops (i128) to human-readable decimal
 * Assumes 7 decimals for Stellar tokens
 *
 * Uses BigInt arithmetic end-to-end (`10n ** BigInt(decimals)`) so large
 * `decimals` values never lose precision through a Number, and formats the
 * sign once in front of the absolute value so negatives render as
 * `-0.5000000` rather than `0.-5000000`.
 */
export function formatAmount(stroops: string, decimals = 7): string {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new RangeError(`decimals must be a non-negative integer, got ${decimals}`);
  }
  const amount = BigInt(stroops);
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const divisor = 10n ** BigInt(decimals);
  const wholePart = absolute / divisor;
  const fractionalPart = absolute % divisor;
  const sign = negative ? "-" : "";

  if (decimals === 0) return `${sign}${wholePart}`;
  return `${sign}${wholePart}.${fractionalPart.toString().padStart(decimals, "0")}`;
}

/**
 * Extract protocol fee for an event from indexed events or metadata.
 * Fees are charged on create/top-up and indexed via FEE_COLLECTED events.
 * No arbitrary withdrawal fees are fabricated.
 */
export function getProtocolFeeForEvent(event: any, stream: any): string {
  // If the event itself is FEE_COLLECTED
  if (event.eventType === "FEE_COLLECTED") {
    return event.amount || "0";
  }

  // Check if there is an indexed FEE_COLLECTED event associated with this transaction
  if (stream?.events && Array.isArray(stream.events)) {
    const feeEvent = stream.events.find(
      (e: any) =>
        e.eventType === "FEE_COLLECTED" &&
        e.transactionHash === event.transactionHash,
    );
    if (feeEvent && feeEvent.amount) {
      return feeEvent.amount;
    }
  }

  // Check event metadata for embedded fee information if present
  if (event.metadata) {
    try {
      const meta = typeof event.metadata === "string" ? JSON.parse(event.metadata) : event.metadata;
      if (meta?.feeAmount || meta?.fee_amount || meta?.protocolFee) {
        return (meta.feeAmount || meta.fee_amount || meta.protocolFee).toString();
      }
    } catch {
      // ignore metadata parse error
    }
  }

  return "0";
}

/**
 * Convert database records to transaction export format
 */
export function mapEventToTransaction(
  event: any,
  stream: any,
  userAddress: string,
): TransactionRecord {
  const isOutgoing = stream.sender === userAddress;
  const direction = isOutgoing ? "OUTGOING" : "INCOMING";
  const counterparty = isOutgoing ? stream.recipient : stream.sender;

  const grossAmount = event.amount || "0";
  const protocolFee = getProtocolFeeForEvent(event, stream);
  
  // Calculate net amount:
  // For outgoing create/top-up or fee-bearing transactions, gross is input and fee is deducted.
  // For incoming/withdrawals without fee, netAmount equals grossAmount.
  let netAmountVal = BigInt(grossAmount);
  const feeVal = BigInt(protocolFee);
  if (netAmountVal >= feeVal) {
    netAmountVal -= feeVal;
  } else {
    netAmountVal = 0n;
  }
  const netAmount = netAmountVal.toString();

  return {
    timestamp: new Date(Number(event.timestamp) * 1000).toISOString(),
    streamId: stream.streamId.toString(),
    transactionHash: event.transactionHash,
    eventType: event.eventType,
    direction,
    counterpartyAddress: counterparty,
    tokenContract: stream.tokenAddress,
    grossAmountStroops: grossAmount,
    grossAmountFormatted: formatAmount(grossAmount),
    protocolFeeDeducted: protocolFee,
    netAmount: formatAmount(netAmount),
  };
}

/**
 * Convert transaction record to CSV row
 */
export function transactionToCSVRow(record: TransactionRecord): string {
  const escapeCSV = (value: string): string => {
    const safeValue = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    if (
      safeValue.includes(",") ||
      safeValue.includes('"') ||
      safeValue.includes("\n") ||
      safeValue.includes("\r")
    ) {
      return `"${safeValue.replace(/"/g, '""')}"`;
    }
    return safeValue;
  };

  return [
    escapeCSV(record.timestamp),
    escapeCSV(record.streamId),
    escapeCSV(record.transactionHash),
    escapeCSV(record.eventType),
    escapeCSV(record.direction),
    escapeCSV(record.counterpartyAddress),
    escapeCSV(record.tokenContract),
    escapeCSV(record.grossAmountStroops),
    escapeCSV(record.grossAmountFormatted),
    escapeCSV(record.protocolFeeDeducted),
    escapeCSV(record.netAmount),
  ].join(",");
}

const EXPORT_BATCH_SIZE = 100;

/**
 * Page through the user's streams with stable keyset pagination.
 *
 * `createdAt` alone is not unique, so two streams created in the same
 * millisecond could be skipped or repeated across a page boundary. Ordering by
 * `(createdAt, id)` gives a total order that matches the `{ id }` cursor.
 */
async function* iterateStreamBatches(userAddress: string, options: ExportOptions) {
  const { direction, startDate, endDate, tokenAddress } = options;

  const where: any = { OR: [] };
  if (direction === "outgoing" || direction === "all") {
    where.OR.push({ sender: userAddress });
  }
  if (direction === "incoming" || direction === "all") {
    where.OR.push({ recipient: userAddress });
  }
  if (tokenAddress) {
    where.tokenAddress = tokenAddress;
  }

  const eventsWhere =
    startDate || endDate
      ? {
          timestamp: {
            ...(startDate ? { gte: BigInt(Math.floor(startDate.getTime() / 1000)) } : {}),
            ...(endDate ? { lte: BigInt(Math.floor(endDate.getTime() / 1000)) } : {}),
          },
        }
      : {};

  let cursor: string | undefined;
  while (true) {
    const streams = await prisma.stream.findMany({
      where,
      take: EXPORT_BATCH_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: {
        events: {
          where: eventsWhere,
          orderBy: { timestamp: "asc" },
        },
      },
    });

    if (streams.length === 0) return;
    yield streams;

    cursor = streams[streams.length - 1]!.id;
    if (streams.length < EXPORT_BATCH_SIZE) return;
  }
}

/**
 * Wraps `res.write` so the export honours backpressure and stops when the
 * client goes away.
 *
 * - When `res.write()` returns false the socket buffer is full; we wait for
 *   `drain` (or `close`) before producing more rows, instead of buffering the
 *   whole export in memory.
 * - When the client disconnects (`close` before we finished), `write()`
 *   resolves to false so the caller stops querying the database.
 */
function createExportWriter(res: Response) {
  let closed = false;
  const onClose = () => {
    closed = true;
  };
  res.on?.("close", onClose);

  const isClosed = () => closed || res.destroyed === true;

  return {
    isClosed,
    async write(chunk: string): Promise<boolean> {
      if (isClosed()) return false;
      if (res.write(chunk)) return true;

      await new Promise<void>((resolve) => {
        const done = () => {
          res.off?.("drain", done);
          res.off?.("close", done);
          resolve();
        };
        res.once("drain", done);
        res.once("close", done);
      });
      return !isClosed();
    },
    dispose() {
      res.off?.("close", onClose);
    },
  };
}

function handleExportError(kind: "CSV" | "JSON", error: unknown, res: Response): void {
  logger.error(`[Export] ${kind} streaming error:`, error);
  if (!res.headersSent) {
    sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "Export failed");
  } else if (typeof res.destroy === "function") {
    res.destroy(error as Error);
  } else {
    res.end();
  }
}

/**
 * Stream transaction export as CSV
 */
export async function streamTransactionCSV(
  userAddress: string,
  options: ExportOptions,
  res: Response,
): Promise<void> {
  const filename = `flowfi-statement-${userAddress}-${new Date().toISOString().split("T")[0]}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  const writer = createExportWriter(res);
  let processedCount = 0;

  try {
    if (!(await writer.write(CSV_HEADERS + "\n"))) return abortOnDisconnect("CSV", userAddress, processedCount);

    for await (const streams of iterateStreamBatches(userAddress, options)) {
      for (const stream of streams) {
        for (const event of stream.events) {
          const row = transactionToCSVRow(mapEventToTransaction(event, stream, userAddress));
          if (!(await writer.write(row + "\n"))) {
            return abortOnDisconnect("CSV", userAddress, processedCount);
          }
          processedCount++;
        }
      }
      if (writer.isClosed()) return abortOnDisconnect("CSV", userAddress, processedCount);
    }

    res.end();
    logger.info(
      `[Export] CSV export complete: ${processedCount} transactions for ${userAddress}`,
    );
  } catch (error) {
    handleExportError("CSV", error, res);
  } finally {
    writer.dispose();
  }
}

/**
 * Stream transaction export as JSON
 */
export async function streamTransactionJSON(
  userAddress: string,
  options: ExportOptions,
  res: Response,
): Promise<void> {
  const filename = `flowfi-statement-${userAddress}-${new Date().toISOString().split("T")[0]}.json`;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  const writer = createExportWriter(res);
  let processedCount = 0;

  try {
    if (!(await writer.write('{"transactions":['))) {
      return abortOnDisconnect("JSON", userAddress, processedCount);
    }

    for await (const streams of iterateStreamBatches(userAddress, options)) {
      for (const stream of streams) {
        for (const event of stream.events) {
          const transaction = mapEventToTransaction(event, stream, userAddress);
          const chunk = (processedCount === 0 ? "" : ",") + JSON.stringify(transaction);
          if (!(await writer.write(chunk))) {
            return abortOnDisconnect("JSON", userAddress, processedCount);
          }
          processedCount++;
        }
      }
      if (writer.isClosed()) return abortOnDisconnect("JSON", userAddress, processedCount);
    }

    // Close JSON array and add metadata
    const footer = `],"metadata":{"totalRecords":${processedCount},"exportedAt":"${new Date().toISOString()}","userAddress":"${userAddress}"}}`;
    if (!(await writer.write(footer))) return abortOnDisconnect("JSON", userAddress, processedCount);
    res.end();

    logger.info(
      `[Export] JSON export complete: ${processedCount} transactions for ${userAddress}`,
    );
  } catch (error) {
    handleExportError("JSON", error, res);
  } finally {
    writer.dispose();
  }
}

function abortOnDisconnect(kind: "CSV" | "JSON", userAddress: string, processedCount: number): void {
  logger.info(
    `[Export] ${kind} export aborted: client disconnected after ${processedCount} transactions for ${userAddress}`,
  );
}

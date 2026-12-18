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
 */
export function formatAmount(stroops: string, decimals = 7): string {
  const amount = BigInt(stroops);
  const divisor = BigInt(10 ** decimals);
  const wholePart = amount / divisor;
  const fractionalPart = amount % divisor;

  return `${wholePart}.${fractionalPart.toString().padStart(decimals, "0")}`;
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

/**
 * Stream transaction export as CSV
 */
export async function streamTransactionCSV(
  userAddress: string,
  options: ExportOptions,
  res: Response,
): Promise<void> {
  const { direction, startDate, endDate, tokenAddress } = options;

  // Build where clause
  const where: any = {
    OR: [],
  };

  if (direction === "outgoing" || direction === "all") {
    where.OR.push({ sender: userAddress });
  }
  if (direction === "incoming" || direction === "all") {
    where.OR.push({ recipient: userAddress });
  }

  if (tokenAddress) {
    where.tokenAddress = tokenAddress;
  }

  // Set response headers
  const filename = `flowfi-statement-${userAddress}-${new Date().toISOString().split("T")[0]}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  // Write CSV header
  res.write(CSV_HEADERS + "\n");

  try {
    // Stream data in batches using cursor pagination
    const BATCH_SIZE = 100;
    let cursor: string | undefined;
    let processedCount = 0;

    while (true) {
      const streams = await prisma.stream.findMany({
        where,
        take: BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: { createdAt: "asc" },
        include: {
          events: {
            where: {
              ...(startDate || endDate
                ? {
                    timestamp: {
                      ...(startDate
                        ? {
                            gte: BigInt(Math.floor(startDate.getTime() / 1000)),
                          }
                        : {}),
                      ...(endDate
                        ? { lte: BigInt(Math.floor(endDate.getTime() / 1000)) }
                        : {}),
                    },
                  }
                : {}),
            },
            orderBy: { timestamp: "asc" },
          },
        },
      });

      if (streams.length === 0) break;

      for (const stream of streams) {
        for (const event of stream.events) {
          const transaction = mapEventToTransaction(event, stream, userAddress);
          const row = transactionToCSVRow(transaction);
          res.write(row + "\n");
          processedCount++;
        }
      }

      const lastStream = streams[streams.length - 1];
      if (lastStream) {
        cursor = lastStream.id;
      }

      if (streams.length < BATCH_SIZE) break;
    }

    res.end();
    logger.info(
      `[Export] CSV export complete: ${processedCount} transactions for ${userAddress}`,
    );
  } catch (error) {
    logger.error("[Export] CSV streaming error:", error);
    if (!res.headersSent) {
      sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "Export failed");
    } else {
      if (typeof res.destroy === "function") {
        res.destroy(error as Error);
      } else {
        res.end();
      }
    }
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
  const { direction, startDate, endDate, tokenAddress } = options;

  // Build where clause
  const where: any = {
    OR: [],
  };

  if (direction === "outgoing" || direction === "all") {
    where.OR.push({ sender: userAddress });
  }
  if (direction === "incoming" || direction === "all") {
    where.OR.push({ recipient: userAddress });
  }

  if (tokenAddress) {
    where.tokenAddress = tokenAddress;
  }

  // Set response headers
  const filename = `flowfi-statement-${userAddress}-${new Date().toISOString().split("T")[0]}.json`;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  // Start JSON array
  res.write('{"transactions":[');

  try {
    const BATCH_SIZE = 100;
    let cursor: string | undefined;
    let processedCount = 0;
    let isFirst = true;

    while (true) {
      const streams = await prisma.stream.findMany({
        where,
        take: BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: { createdAt: "asc" },
        include: {
          events: {
            where: {
              ...(startDate || endDate
                ? {
                    timestamp: {
                      ...(startDate
                        ? {
                            gte: BigInt(Math.floor(startDate.getTime() / 1000)),
                          }
                        : {}),
                      ...(endDate
                        ? { lte: BigInt(Math.floor(endDate.getTime() / 1000)) }
                        : {}),
                    },
                  }
                : {}),
            },
            orderBy: { timestamp: "asc" },
          },
        },
      });

      if (streams.length === 0) break;

      for (const stream of streams) {
        for (const event of stream.events) {
          const transaction = mapEventToTransaction(event, stream, userAddress);

          if (!isFirst) {
            res.write(",");
          }
          res.write(JSON.stringify(transaction));
          isFirst = false;
          processedCount++;
        }
      }

      const lastStream = streams[streams.length - 1];
      if (lastStream) {
        cursor = lastStream.id;
      }

      if (streams.length < BATCH_SIZE) break;
    }

    // Close JSON array and add metadata
    res.write(
      `],"metadata":{"totalRecords":${processedCount},"exportedAt":"${new Date().toISOString()}","userAddress":"${userAddress}"}}`,
    );
    res.end();

    logger.info(
      `[Export] JSON export complete: ${processedCount} transactions for ${userAddress}`,
    );
  } catch (error) {
    logger.error("[Export] JSON streaming error:", error);
    if (!res.headersSent) {
      sendApiError(res, 500, "INTERNAL_SERVER_ERROR", "Export failed");
    } else {
      if (typeof res.destroy === "function") {
        res.destroy(error as Error);
      } else {
        res.end();
      }
    }
  }
}

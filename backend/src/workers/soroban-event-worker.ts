import { randomUUID } from "crypto";
import { rpc, xdr, StrKey } from "@stellar/stellar-sdk";
import { prisma } from "../lib/prisma.js";
import { INDEXER_STATE_ID, ensureIndexerState } from "../lib/indexer-state.js";
import { sseService } from "../services/sse.service.js";
import { dispatchWebhookEvent } from "../services/webhook.service.js";
import { sentinelService } from "../services/sentinel.service.js";
import { publishIndexerLag, quarantineEvent } from "../services/indexerService.js";
import { applyToppedUpEvent } from "../services/top-up-writer.js";
import { invalidateUserStreamSummaryCache } from "../services/user-summary-cache.js";
import {
  indexerEventsProcessedTotal,
  indexerPollsTotal,
  recordRpcRequest,
} from "../lib/metrics.js";
import { withSpan } from "../lib/tracing.js";
import { withTimeout } from "../lib/with-timeout.js";
import logger, { requestContext } from "../logger.js";
import { Prisma } from "../generated/prisma/index.js";
import "../lib/stream-id.js";
import {
  computeStateRootHash,
  recordCheckpoint,
  verifyAndRecover,
  type LedgerHeader,
} from "../services/checkpoint.service.js";

// ─── Config ──────────────────────────────────────────────────────────────────

/** Ledger rollbacks above this ceiling are escalated to dead-letter triage. */
const REORG_ALERT_THRESHOLD_DEFAULT = 5;

/** Bound on every outbound RPC call so a hung node cannot stall the poll loop. */
const RPC_TIMEOUT_MS_DEFAULT = 10_000;
// ─── XDR Decoding Helpers ────────────────────────────────────────────────────

/** Use the ledger close time, not worker processing time, for historical state changes. */
export function getEventLedgerTimestamp(event: Pick<rpc.Api.EventResponse, 'ledgerClosedAt'>): number {
  const ledgerTimestamp = Number(event.ledgerClosedAt);
  return Number.isSafeInteger(ledgerTimestamp) && ledgerTimestamp >= 0
    ? ledgerTimestamp
    : Math.floor(Date.now() / 1000);
}
/** Decode an ScVal symbol to a string. */
export function decodeSymbol(val: xdr.ScVal): string {
  return (val as xdr.ScValSymbol).sym.toString();
}

/**
 * Decode an ScVal U64 to a JavaScript bigint.
 * `xdr.UInt64` extends Long; `.toString()` gives the decimal representation.
 */
export function decodeU64(val: xdr.ScVal): bigint {
  return BigInt((val as xdr.ScValU64).u64.toString());
}

/** Decode an ScVal U32 to a JavaScript number. */
export function decodeU32(val: xdr.ScVal): number {
  return (val as xdr.ScValU32).u32;
}

/**
 * Decode an ScVal I128 to a decimal string suitable for DB storage.
 * I128 in XDR is split into hi (signed Int64) and lo (unsigned Uint64).
 * Full value = hi * 2^64 + lo.
 */
export function decodeI128(val: xdr.ScVal): string {
  const parts = (val as xdr.ScValI128).i128;
  const hi = BigInt.asIntN(64, BigInt(parts.hi.toString()));
  const lo = BigInt.asUintN(64, BigInt(parts.lo.toString()));
  return ((hi << 64n) | lo).toString();
}

/**
 * Decode an ScVal Address to a Stellar public key (G...) or contract (C...)
 * string.
 */
export function decodeAddress(val: xdr.ScVal): string {
  const addr = (val as xdr.ScValAddress).address;
  if (addr.type === 'scAddressTypeAccount') {
    return StrKey.encodeEd25519PublicKey((addr.accountId as xdr.PublicKeyEd25519).ed25519.value);
  }
  // addr.contractId is a Hash (Opaque[]); cast to Uint8Array for encodeContract
  const hash = (addr as xdr.ScAddressContract).contractId;
  return StrKey.encodeContract(Buffer.from(hash.value as unknown as Uint8Array));
}

/**
 * Decode an ScVal Map (a `#[contracttype]` struct) into a plain object keyed
 * by field name with raw ScVal values for further decoding.
 */
export function decodeMap(val: xdr.ScVal): Record<string, xdr.ScVal> {
  const result: Record<string, xdr.ScVal> = {};
  const entries = (val as xdr.ScValMap).map;
  if (!entries) return result;
  for (const entry of entries) {
    result[(entry.key as xdr.ScValSymbol).sym.toString()] = entry.val;
  }
  return result;
}

// ─── Event-processing counters / degraded signal ─────────────────────────────

/** Sliding window used to decide whether recent failures count as a "spike". */
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
/** Need at least this many attempts in the window before marking degraded. */
const MIN_SAMPLES_FOR_DEGRADED = 3;
/** Degraded when recent failure rate is at or above this threshold. */
const FAILURE_RATE_THRESHOLD = 0.5;

export interface IndexerEventCounters {
  eventsProcessed: number;
  eventsFailed: number;
  lastErrorAt: string | null;
  /** True when recent failure rate indicates a spike (not just lifetime totals). */
  degraded: boolean;
}

// ─── Worker Class ─────────────────────────────────────────────────────────────

export class SorobanEventWorker {
  private readonly contractId: string;
  private readonly server: rpc.Server;
  private readonly pollIntervalMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly startLedger: number;
  /** Ledger rollbacks larger than this are escalated to dead-letter triage. */
  private readonly reorgAlertThreshold: number;

  private isRunning = false;
  private pollTimer: NodeJS.Timeout | undefined;
  /**
   * In-flight fetch/process work from either the scheduler or `triggerPoll`.
   * `waitForDrain()` awaits this so graceful shutdown covers replay batches too.
   */
  private activeBatch: Promise<void> | null = null;
  /** Promise chain that serializes all `fetchAndProcessEvents` invocations. */
  private batchMutex: Promise<void> = Promise.resolve();

  /** Lifetime count of events that processed without throwing. */
  private eventsProcessed = 0;
  /** Lifetime count of events that threw during processing. */
  private eventsFailed = 0;
  /** Timestamp of the most recent per-event processing failure. */
  private lastErrorAt: Date | null = null;
  /** Recent attempt outcomes for sliding-window spike detection. */
  private recentOutcomes: { ok: boolean; at: number }[] = [];

  constructor() {
    this.contractId = process.env.STREAM_CONTRACT_ID ?? "";
    const rpcUrl =
      process.env.SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org";
    this.server = new rpc.Server(rpcUrl, { allowHttp: true });
    this.pollIntervalMs = parseInt(
      process.env.INDEXER_POLL_INTERVAL_MS ?? "5000",
      10,
    );
    const rpcTimeoutMs = Number(
      process.env.SOROBAN_RPC_TIMEOUT_MS ?? RPC_TIMEOUT_MS_DEFAULT,
    );
    this.rpcTimeoutMs =
      Number.isFinite(rpcTimeoutMs) && rpcTimeoutMs > 0
        ? rpcTimeoutMs
        : RPC_TIMEOUT_MS_DEFAULT;
    this.startLedger = parseInt(process.env.INDEXER_START_LEDGER ?? "0", 10);
    this.reorgAlertThreshold = parseInt(
      process.env.INDEXER_REORG_ALERT_THRESHOLD ??
        String(REORG_ALERT_THRESHOLD_DEFAULT),
      10,
    );
  }

  /**
   * Snapshot of event-processing counters for /health and admin metrics.
   * `degraded` is true when ≥50% of attempts in the last 5 minutes failed
   * (with at least 3 samples), so a broken indexer fails the health check
   * even when lag stays low because `updatedAt` is bumped every poll.
   */
  getEventCounters(): IndexerEventCounters {
    return {
      eventsProcessed: this.eventsProcessed,
      eventsFailed: this.eventsFailed,
      lastErrorAt: this.lastErrorAt?.toISOString() ?? null,
      degraded: this.isFailureSpike(),
    };
  }

  /** @internal Reset counters — used by unit tests. */
  resetEventCounters(): void {
    this.eventsProcessed = 0;
    this.eventsFailed = 0;
    this.lastErrorAt = null;
    this.recentOutcomes = [];
  }

  private recordOutcome(ok: boolean): void {
    const now = Date.now();
    this.recentOutcomes.push({ ok, at: now });
    const cutoff = now - FAILURE_WINDOW_MS;
    this.recentOutcomes = this.recentOutcomes.filter((o) => o.at >= cutoff);
  }

  private isFailureSpike(): boolean {
    const cutoff = Date.now() - FAILURE_WINDOW_MS;
    const recent = this.recentOutcomes.filter((o) => o.at >= cutoff);
    if (recent.length < MIN_SAMPLES_FOR_DEGRADED) return false;
    const failed = recent.filter((o) => !o.ok).length;
    return failed / recent.length >= FAILURE_RATE_THRESHOLD;
  }

  /**
   * Start the polling worker. If `STREAM_CONTRACT_ID` is not configured the
   * worker logs a warning and exits gracefully instead of throwing.
   */
  async start(): Promise<void> {
    if (!this.contractId) {
      logger.warn(
        "[SorobanWorker] STREAM_CONTRACT_ID is not set — event indexing disabled.",
      );
      return;
    }

    this.isRunning = true;
    logger.info("[SorobanWorker] Starting Soroban event indexer…");
    await this.poll();
  }

  /** Stop the worker gracefully. */
  stop(): void {
    this.isRunning = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    logger.info("[SorobanWorker] Stopped.");
  }

  /** Wait for the currently-running poll/replay batch to finish (no-op if idle). */
  async waitForDrain(): Promise<void> {
    if (this.activeBatch) await this.activeBatch;
  }

  /**
   * Trigger an immediate poll cycle (used for replay and manual updates).
   * Serialized with the scheduled poll via `runExclusive` so two cursor writes
   * cannot overlap and regress `lastCursor` (#843).
   *
   * @param customRequestId Optional correlation ID to bind logs to a specific request/replay.
   * @returns The correlation requestId associated with this poll batch.
   */
  async triggerPoll(customRequestId?: string): Promise<string> {
    if (!this.isRunning) {
      return (
        customRequestId ||
        requestContext?.getStore?.()?.requestId ||
        randomUUID()
      );
    }

    const requestId =
      customRequestId ||
      requestContext?.getStore?.()?.requestId ||
      randomUUID();

    try {
      await this.runExclusive(() => {
        const runBatch = () => this.fetchAndProcessEvents();
        return requestContext && typeof requestContext.run === "function"
          ? requestContext.run({ requestId }, runBatch)
          : runBatch();
      });
    } catch (err) {
      logger.error("[SorobanWorker] Manual poll error:", err);
    }

    return requestId;
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  /**
   * Run `fn` exclusively with any other poll/replay batch.
   * Registers the work on `activeBatch` so `waitForDrain` awaits replays too.
   *
   * Public so that admin reset/replay paths can acquire the same lock,
   * preventing a concurrent poll from overwriting the reset cursor (#1221).
   */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.batchMutex.then(fn);
    // Keep the mutex chain alive even when a batch rejects.
    const gate = run.then(
      () => undefined,
      () => undefined,
    );
    this.batchMutex = gate;
    this.activeBatch = gate;
    // Clear only if nothing newer registered on activeBatch after this gate.
    void gate.then(() => {
      if (this.activeBatch === gate) {
        this.activeBatch = null;
      }
    });
    return run;
  }

  private scheduleNext(): void {
    if (!this.isRunning) return;
    this.pollTimer = setTimeout(() => this.poll(), this.pollIntervalMs);
  }

  private async ensureSystemStream(
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const systemUser =
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    await tx.user.upsert({
      where: { publicKey: systemUser },
      create: { publicKey: systemUser },
      update: {},
    });
    await tx.stream.upsert({
      where: { streamId: 0n },
      create: {
        streamId: 0n,
        sender: systemUser,
        recipient: systemUser,
        tokenAddress:
          "CDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHF",
        ratePerSecond: "0",
        depositedAmount: "0",
        withdrawnAmount: "0",
        startTime: 0,
        lastUpdateTime: 0,
        endTime: 0,
        isActive: false,
      },
      update: {},
    });
  }

  private async poll(): Promise<void> {
    try {
      const requestId = randomUUID();
      await this.runExclusive(() => {
        const execute = () =>
          this.fetchAndProcessEvents().catch((err) => {
            logger.error("[SorobanWorker] Unhandled error during poll:", err);
          });
        return requestContext && typeof requestContext.run === "function"
          ? requestContext.run({ requestId }, execute)
          : execute();
      });
    } finally {
      this.scheduleNext();
    }
  }

  /**
   * Fetch a batch of events from the Soroban RPC starting from the last known
   * cursor (or start ledger on first run) and process each one in order.
   */
  private async fetchAndProcessEvents(): Promise<void> {
    return withSpan(
      "indexer.poll",
      { "indexer.contract_id": this.contractId },
      async () => this.runPollCycle(),
    );
  }

  /** Checkpointing only makes sense once an event contract is configured. */
  private get checkpointsEnabled(): boolean {
    return this.contractId.length > 0;
  }

  /**
   * Canonical header for one ledger, or null when the RPC node cannot serve it
   * (pruned from retention, node desynced, transient error). Public so the
   * operator recovery path in `indexerService` can reuse it.
   */
  async fetchLedgerHeader(sequence: number): Promise<LedgerHeader | null> {
    const headers = await this.fetchLedgerHeaders(sequence, sequence);
    return headers.get(sequence) ?? null;
  }

  /**
   * Fetch canonical headers for an inclusive ledger range.
   *
   * `parentHash` is derived from the previous ledger in the same response so
   * consecutive checkpoints can be linked without decoding ledger-header XDR.
   */
  private async fetchLedgerHeaders(
    startLedger: number,
    endLedger: number,
  ): Promise<Map<number, LedgerHeader>> {
    const headers = new Map<number, LedgerHeader>();
    if (endLedger < startLedger) return headers;

    const PAGE_SIZE = 100;
    let next = Math.max(0, startLedger);
    while (next <= endLedger) {
      const limit = Math.min(PAGE_SIZE, endLedger - next + 1);
      const response = await withTimeout(
        this.server.getLedgers({
          startLedger: next,
          pagination: { limit },
        }),
        this.rpcTimeoutMs,
        "soroban getLedgers",
      );
      const ledgers = response.ledgers ?? [];
      for (const info of ledgers) {
        headers.set(info.sequence, {
          sequence: info.sequence,
          hash: info.hash,
          parentHash: extractParentLedgerHash(info),
        });
      }
      const last = ledgers[ledgers.length - 1];
      if (!last || last.sequence < next) break;
      next = last.sequence + 1;
    }
    return headers;
  }

  /** Record a checkpoint for every ledger that produced events this cycle. */
  private async recordLedgerCheckpoints(
    processed: Map<
      number,
      Array<{ ledgerSequence: number; transactionHash: string; eventType: string }>
    >,
  ): Promise<void> {
    if (processed.size === 0) return;

    const ledgers = [...processed.keys()].sort((a, b) => a - b);
    const min = ledgers[0]!;
    const max = ledgers[ledgers.length - 1]!;

    let headers: Map<number, LedgerHeader>;
    try {
      // Include one ledger below the window so the oldest checkpoint can still
      // record a canonical parent hash.
      headers = await this.fetchLedgerHeaders(Math.max(0, min - 1), max);
    } catch (err) {
      logger.warn("[SorobanWorker] Unable to fetch ledger headers for checkpoints:", err);
      return;
    }

    for (const ledger of ledgers) {
      const header = headers.get(ledger);
      if (!header) continue;
      const events = processed.get(ledger)!;
      const parentHash = header.parentHash || headers.get(ledger - 1)?.hash || '';
      try {
        await recordCheckpoint({
          sequence: ledger,
          hash: header.hash,
          parentHash,
          eventsCount: events.length,
          stateRootHash: computeStateRootHash(events),
        });
      } catch (err) {
        logger.warn(`[SorobanWorker] Failed to record ledger checkpoint ${ledger}:`, err);
      }
    }
  }

  private async runPollCycle(): Promise<void> {
    // Ensure an IndexerState row exists on first run.
    let state = await ensureIndexerState(this.startLedger);

    // Pre-ingestion verification (issue #1468): before advancing the cursor,
    // re-prove that the ledgers already checkpointed are still part of the
    // canonical chain. A hash mismatch means an RPC failover served us a stale
    // fork, so recover rolls every mutation above the last canonical ledger
    // back before any new ledger is ingested.
    if (this.checkpointsEnabled) {
      try {
        const recovery = await verifyAndRecover(
          (sequence) => this.fetchLedgerHeader(sequence),
          { alertThreshold: this.reorgAlertThreshold },
        );
        if (recovery.detected) {
          logger.warn(
            `[SorobanWorker] Reorg recovered: rolled back above ledger ` +
              `${recovery.rollback?.safeLedger}; re-ingesting from there.`,
          );
          state = await ensureIndexerState(this.startLedger);
        }
      } catch (err) {
        // A failure to verify is not a reorg: keep indexing forward rather than
        // halting the pipeline on a transient RPC/DB error.
        logger.error("[SorobanWorker] Ledger checkpoint verification failed:", err);
      }
    }

    const baseFilter = {
      filters: [
        {
          type: "contract" as const,
          contractIds: [this.contractId],
        },
      ],
      limit: 100,
    } satisfies Omit<
      Parameters<rpc.Server["getEvents"]>[0],
      "startLedger" | "cursor"
    >;

    // Prefer cursor-based pagination after the first poll so we never
    // re-process events.
    const params: Parameters<rpc.Server["getEvents"]>[0] = state.lastCursor
      ? { ...baseFilter, cursor: state.lastCursor }
      : { ...baseFilter, startLedger: state.lastLedger || this.startLedger };

    const rpcStart = Date.now();
    let response: Awaited<ReturnType<rpc.Server["getEvents"]>>;
    try {
      response = await withTimeout(
        this.server.getEvents(params),
        this.rpcTimeoutMs,
        "soroban getEvents",
      );
      recordRpcRequest("getEvents", (Date.now() - rpcStart) / 1000, "success");
    } catch (err) {
      recordRpcRequest("getEvents", (Date.now() - rpcStart) / 1000, "error");
      indexerPollsTotal.inc({ outcome: "rpc_error" });
      throw err;
    }

    // The network tip is reported alongside every batch, so lag is observable
    // even on cycles that return no events.
    const networkLedger = response.latestLedger ?? 0;

    if (response.events.length === 0) {
      indexerPollsTotal.inc({ outcome: "empty" });
      publishIndexerLag(state.lastLedger, networkLedger);
      return;
    }

    let lastCursor: string | null = state.lastCursor;
    let lastLedger: number = state.lastLedger;
    let sawSuccess = false;
    // Progress is tracked in the RPC's original (ledger, event id) order, not
    // in the processing order below: `sortedEvents` hoists stream_created to
    // the front, so "the event processed last" is not "the latest event" and
    // using it would move the cursor backwards (or erratically) (#2006).
    const rpcOrder = new Map(response.events.map((event, index) => [event, index]));
    let furthestSuccess: { ledger: number; index: number; id: string } | null = null;
    // Successfully processed events grouped by ledger, for checkpointing.
    const processedByLedger = new Map<
      number,
      Array<{ ledgerSequence: number; transactionHash: string; eventType: string }>
    >();

    // Sort events so that 'stream_created' events are processed first in the batch.
    // This ensures that subsequent events (like 'fee_collected') that depend on
    // the stream existing in the DB can find it.
    const sortedEvents = [...response.events].sort((a, b) => {
      const aType = a.topic[0] ? decodeSymbol(a.topic[0]) : "";
      const bType = b.topic[0] ? decodeSymbol(b.topic[0]) : "";
      if (aType === "stream_created" && bType !== "stream_created") return -1;
      if (bType === "stream_created" && aType !== "stream_created") return 1;
      return 0;
    });

    for (const event of sortedEvents) {
      // Only process events from successful contract calls.
      if (!event.inSuccessfulContractCall) continue;

      const eventType = event.topic[0] ? decodeSymbol(event.topic[0]) : "unknown";

      try {
        await this.processEvent(event);
        this.eventsProcessed += 1;
        this.recordOutcome(true);
        sawSuccess = true;
        const ledgerEvents = processedByLedger.get(event.ledger) ?? [];
        ledgerEvents.push({
          ledgerSequence: event.ledger,
          transactionHash: event.txHash,
          eventType,
        });
        processedByLedger.set(event.ledger, ledgerEvents);
        // Remember the furthest successfully processed event in RPC order.
        // This keeps a single malformed event from pinning the entire batch forever.
        const index = rpcOrder.get(event) ?? -1;
        if (
          furthestSuccess === null ||
          event.ledger > furthestSuccess.ledger ||
          (event.ledger === furthestSuccess.ledger && index > furthestSuccess.index)
        ) {
          furthestSuccess = { ledger: event.ledger, index, id: event.id };
        }
        indexerEventsProcessedTotal.inc({ eventType, result: "processed" });
      } catch (err) {
        this.eventsFailed += 1;
        this.lastErrorAt = new Date();
        this.recordOutcome(false);
        indexerEventsProcessedTotal.inc({ eventType, result: "quarantined" });
        logger.error(
          `[SorobanWorker] Failed to process event ${event.id}:`,
          err,
        );
        // Quarantine rather than retry inline: a payload the handler cannot
        // parse would otherwise be re-fetched every cycle and block everything
        // queued behind it. Operators replay it via the admin dead-letter API.
        await quarantineEvent(event, err);
        // Continue processing subsequent events rather than halting.
      }
    }

    if (furthestSuccess !== null) {
      lastCursor = furthestSuccess.id;
      // Never move the persisted ledger backwards within a cycle.
      lastLedger = Math.max(state.lastLedger, furthestSuccess.ledger);
    }

    // If we successfully processed any events in the batch, advance to the last
    // successful event so a single poison-pill failure cannot freeze the cursor.
    const finalCursor = sawSuccess
      ? ((response as any).latestCursor || lastCursor)
      : lastCursor;

    // Persist a hash-signed checkpoint per ingested ledger. Best-effort: a
    // checkpoint write failure must not stall the cursor.
    if (this.checkpointsEnabled) {
      await this.recordLedgerCheckpoints(processedByLedger);
    }

    await prisma.indexerState.upsert({
      where: { id: INDEXER_STATE_ID },
      create: {
        id: INDEXER_STATE_ID,
        lastLedger,
        lastCursor: finalCursor,
      },
      update: { lastLedger, lastCursor: finalCursor },
    });

    indexerPollsTotal.inc({ outcome: "processed" });
    publishIndexerLag(lastLedger, networkLedger);

    logger.info(
      `[SorobanWorker] Processed ${response.events.length} event(s) — latest ledger: ${lastLedger}`,
    );
  }

  /**
   * Dispatch a single contract event to the appropriate handler based on the
   * first topic symbol.
   */
  public async processEvent(event: rpc.Api.EventResponse): Promise<void> {
    if (!event.topic || event.topic.length < 1) return;

    const topic0: xdr.ScVal | undefined = event.topic[0];
    if (!topic0) return;

    const eventName = decodeSymbol(topic0);

    if (
      eventName === "fee_config_updated" ||
      eventName === "admin_transferred"
    ) {
      if (eventName === "fee_config_updated") {
        await this.handleFeeConfigUpdated(event);
      } else {
        await this.handleAdminTransferred(event);
      }
      return;
    }

    if (event.topic.length < 2) return;
    const topic1: xdr.ScVal | undefined = event.topic[1];
    if (!topic1) return;

    switch (eventName) {
      case "stream_created":
        await this.handleStreamCreated(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "stream_topped_up":
        await this.handleStreamToppedUp(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "tokens_withdrawn":
        await this.handleTokensWithdrawn(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "stream_paused":
        await this.handleStreamPaused(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "stream_resumed":
        await this.handleStreamResumed(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "stream_cancelled":
        await this.handleStreamCancelled(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "stream_completed":
        await this.handleStreamCompleted(event, topic1);
        invalidateUserStreamSummaryCache();
        break;
      case "fee_collected":
        await this.handleFeeCollected(event, topic1);
        break;
      default:
        // Unrecognised event — ignore silently.
        break;
    }
  }


  /**
   * Publish a stream event to SSE and, in the same breath, to webhook
   * subscribers (#1854).
   *
   * The webhook dispatcher existed and was never called: users could create
   * subscriptions and the test ping worked, while no production event ever
   * reached them. Routing both fan-outs through here means a new event type
   * cannot be added to one and forgotten in the other.
   *
   * The webhook leg is awaited but never throws: a subscription pointing at a
   * dead endpoint must not turn a processed chain event into a retry, and the
   * delivery record it writes is what surfaces the failure.
   */
  private async publishStreamEvent(
    streamId: bigint,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    sseService.broadcastToStream(String(streamId), eventType, payload);

    try {
      const stream = await prisma.stream.findUnique({
        where: { streamId },
        select: { sender: true, recipient: true },
      });
      if (!stream) return;

      const addresses = [stream.recipient, stream.sender].filter(Boolean);
      await dispatchWebhookEvent(eventType, payload, addresses);
    } catch (error) {
      logger.error(
        `[Webhook] dispatch failed for ${eventType} #${streamId}:`,
        error,
      );
    }
  }

  private async handleFeeConfigUpdated(
    event: rpc.Api.EventResponse,
  ): Promise<void> {
    const body = decodeMap(event.value);

    if (
      !body["admin"] ||
      !body["old_treasury"] ||
      !body["new_treasury"] ||
      body["old_fee_rate_bps"] === undefined ||
      body["new_fee_rate_bps"] === undefined
    ) {
      throw new Error("FeeConfigUpdated: missing body fields");
    }

    const admin = decodeAddress(body["admin"]);
    const oldTreasury = decodeAddress(body["old_treasury"]);
    const newTreasury = decodeAddress(body["new_treasury"]);
    const oldFeeRateBps = decodeU32(body["old_fee_rate_bps"]);
    const newFeeRateBps = decodeU32(body["new_fee_rate_bps"]);
    const timestamp = Math.floor(Date.now() / 1000);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.ensureSystemStream(tx);

      await tx.streamEvent.upsert({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "FEE_CONFIG_UPDATED",
          },
        },
        create: {
          streamId: 0n,
          eventType: "FEE_CONFIG_UPDATED",
          transactionHash: event.txHash,
          ledgerSequence: event.ledger,
          timestamp,
          metadata: JSON.stringify({
            admin,
            old_treasury: oldTreasury,
            new_treasury: newTreasury,
            old_fee_rate_bps: oldFeeRateBps,
            new_fee_rate_bps: newFeeRateBps,
          }),
        },
        update: {
          ledgerSequence: event.ledger,
          timestamp,
        },
      });
    });

    sseService.broadcastToAdmin("stream.fee_config_updated", {
      admin,
      oldTreasury,
      newTreasury,
      oldFeeRateBps,
      newFeeRateBps,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }

  private async handleAdminTransferred(
    event: rpc.Api.EventResponse,
  ): Promise<void> {
    const body = decodeMap(event.value);

    if (!body["previous_admin"] || !body["new_admin"]) {
      throw new Error("AdminTransferred: missing body fields");
    }

    const previousAdmin = decodeAddress(body["previous_admin"]);
    const newAdmin = decodeAddress(body["new_admin"]);
    const timestamp = Math.floor(Date.now() / 1000);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.ensureSystemStream(tx);

      await tx.streamEvent.upsert({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "ADMIN_TRANSFERRED",
          },
        },
        create: {
          streamId: 0n,
          eventType: "ADMIN_TRANSFERRED",
          transactionHash: event.txHash,
          ledgerSequence: event.ledger,
          timestamp,
          metadata: JSON.stringify({
            previous_admin: previousAdmin,
            new_admin: newAdmin,
            transactionHash: event.txHash,
          }),
        },
        update: {
          ledgerSequence: event.ledger,
          timestamp,
        },
      });
    });

    sseService.broadcastToAdmin("stream.admin_transferred", {
      previousAdmin,
      newAdmin,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }

  // ─── Event Handlers ────────────────────────────────────────────────────────

  private async handleStreamCreated(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (
      !body["sender"] ||
      !body["recipient"] ||
      !body["token_address"] ||
      !body["rate_per_second"] ||
      !body["deposited_amount"] ||
      !body["start_time"]
    ) {
      throw new Error(`StreamCreated #${streamId}: missing body fields`);
    }

    const sender = decodeAddress(body["sender"]);
    const recipient = decodeAddress(body["recipient"]);
    const tokenAddress = decodeAddress(body["token_address"]);
    const ratePerSecond = decodeI128(body["rate_per_second"]);
    const depositedAmount = decodeI128(body["deposited_amount"]);
    const startTime = BigInt(decodeU64(body["start_time"]));

    const ratePerSecondBigInt = BigInt(ratePerSecond);
    const endTime =
      ratePerSecondBigInt === 0n
        ? null
        : startTime + BigInt(depositedAmount) / ratePerSecondBigInt;

    // Runway is how long the deposit lasts at the current rate; a zero rate
    // never depletes. Feeds the sentinel's zero-runway flood heuristic.
    const runwaySeconds =
      ratePerSecondBigInt > 0n
        ? Number(BigInt(depositedAmount) / ratePerSecondBigInt)
        : Number.POSITIVE_INFINITY;

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.user.upsert({
        where: { publicKey: sender },
        create: { publicKey: sender },
        update: {},
      });
      await tx.user.upsert({
        where: { publicKey: recipient },
        create: { publicKey: recipient },
        update: {},
      });

      await tx.stream.upsert({
        where: { streamId },
        create: {
          streamId,
          sender,
          recipient,
          tokenAddress,
          ratePerSecond,
          depositedAmount,
          withdrawnAmount: "0",
          startTime,
          endTime,
          lastUpdateTime: startTime,
          isActive: true,
        },
        update: {
          tokenAddress,
          ratePerSecond,
          depositedAmount,
          startTime,
          endTime,
          lastUpdateTime: startTime,
          isActive: true,
        },
      });

      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "CREATED",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Duplicate StreamEvent skipped: txHash=${event.txHash} type=CREATED`,
        );
      } else {
        await tx.streamEvent.upsert({
          where: {
            transactionHash_eventType: {
              transactionHash: event.txHash,
              eventType: "CREATED",
            },
          },
          create: {
            streamId,
            eventType: "CREATED",
            amount: depositedAmount,
            transactionHash: event.txHash,
            ledgerSequence: event.ledger,
            timestamp: startTime,
            metadata: JSON.stringify({ tokenAddress, ratePerSecond }),
          },
          update: {
            ledgerSequence: event.ledger,
            timestamp: startTime,
          },
        });
      }
    });

    await this.publishStreamEvent(streamId, "stream.created", {
      streamId,
      sender,
      recipient,
      tokenAddress,
      ratePerSecond,
      depositedAmount,
      startTime,
      transactionHash: event.txHash,
      ledger: event.ledger,
    });

    // Sentinel anomaly detection (#1469) is best-effort: an analysis failure
    // must never quarantine a well-formed on-chain event.
    try {
      await sentinelService.recordStreamCreation({
        sender,
        token: tokenAddress,
        streamId: String(streamId),
        runwaySeconds,
        ledger: event.ledger,
      });
    } catch (error) {
      logger.warn(
        `[SorobanWorker] Sentinel stream-creation analysis failed for #${streamId}:`,
        error,
      );
    }
  }

  private async handleStreamToppedUp(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["amount"] || !body["new_deposited_amount"]) {
      throw new Error(`StreamToppedUp #${streamId}: missing body fields`);
    }

    const amount = decodeI128(body["amount"]);
    const newDepositedAmount = decodeI128(body["new_deposited_amount"]);
    const timestamp = Math.floor(Date.now() / 1000);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) =>
      applyToppedUpEvent(tx, {
        streamId,
        txHash: event.txHash,
        amount,
        newDepositedAmount,
        ledgerSequence: event.ledger,
        timestamp,
      }),
    );

    await this.publishStreamEvent(streamId, "stream.topped_up", {
      streamId,
      amount,
      newDepositedAmount,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }

  private async handleTokensWithdrawn(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["recipient"] || !body["amount"] || !body["timestamp"]) {
      throw new Error(`TokensWithdrawn #${streamId}: missing body fields`);
    }

    const recipient = decodeAddress(body["recipient"]);
    const amount = decodeI128(body["amount"]);
    const timestamp = Number(decodeU64(body["timestamp"]));

    // Captured inside the transaction so the sentinel can weigh this
    // withdrawal against the stream's total deposit once it commits.
    let streamDeposited: string | undefined;
    let streamToken: string | undefined;

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Check for a duplicate BEFORE mutating any Stream fields so that a
      // replayed event never double-increments withdrawnAmount.
      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "WITHDRAWN",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Duplicate StreamEvent skipped: txHash=${event.txHash} type=WITHDRAWN`,
        );
        return;
      }

      const stream = await tx.stream.findUniqueOrThrow({
        where: { streamId },
        select: {
          withdrawnAmount: true,
          depositedAmount: true,
          tokenAddress: true,
        },
      });
      streamDeposited = stream.depositedAmount;
      streamToken = stream.tokenAddress;

      const newWithdrawnAmount = (
        BigInt(stream.withdrawnAmount) + BigInt(amount)
      ).toString();

      await tx.stream.update({
        where: { streamId },
        data: {
          withdrawnAmount: newWithdrawnAmount,
          lastUpdateTime: timestamp,
        },
      });

      await tx.streamEvent.upsert({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "WITHDRAWN",
          },
        },
        create: {
          streamId,
          eventType: "WITHDRAWN",
          amount,
          transactionHash: event.txHash,
          ledgerSequence: event.ledger,
          timestamp,
          metadata: JSON.stringify({ recipient }),
        },
        update: {
          ledgerSequence: event.ledger,
          timestamp,
        },
      });
    });

    await this.publishStreamEvent(streamId, "stream.withdrawn", {
      streamId,
      recipient,
      amount,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });

    // Feed the drain sentinel (#1469). Best-effort: analysis must not
    // quarantine a valid withdrawal event.
    try {
      await sentinelService.recordWithdrawal({
        address: recipient,
        token: streamToken ?? "unknown",
        amount,
        streamId: String(streamId),
        ledger: event.ledger,
        txHash: event.txHash,
        ...(streamDeposited !== undefined ? { streamDeposited } : {}),
      });
    } catch (error) {
      logger.warn(
        `[SorobanWorker] Sentinel withdrawal analysis failed for #${streamId}:`,
        error,
      );
    }
  }

  private async handleStreamCancelled(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["amount_withdrawn"] || !body["refunded_amount"]) {
      throw new Error(`StreamCancelled #${streamId}: missing body fields`);
    }

    const amountWithdrawn = decodeI128(body["amount_withdrawn"]);
    const refundedAmount = decodeI128(body["refunded_amount"]);
    const timestamp = getEventLedgerTimestamp(event);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.stream.update({
        where: { streamId },
        data: {
          isActive: false,
          withdrawnAmount: amountWithdrawn,
          lastUpdateTime: timestamp,
        },
      });

      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "CANCELLED",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Reconciling existing StreamEvent: txHash=${event.txHash} type=CANCELLED`,
        );
      }
      await tx.streamEvent.upsert({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "CANCELLED",
          },
        },
        create: {
          streamId,
          eventType: "CANCELLED",
          amount: refundedAmount,
          transactionHash: event.txHash,
          ledgerSequence: event.ledger,
          timestamp,
          metadata: JSON.stringify({ amountWithdrawn, refundedAmount }),
        },
        // When an API-cancelled stream already wrote a provisional CANCELLED
        // event (issue #1219), replace the provisional fields with the
        // authoritative ledger details from the indexed on-chain event.
        update: {
          ledgerSequence: event.ledger,
          timestamp,
          amount: refundedAmount,
          metadata: JSON.stringify({ amountWithdrawn, refundedAmount }),
        },
      });
    });

    await this.publishStreamEvent(streamId, "stream.cancelled", {
      streamId,
      refundedAmount,
      amountWithdrawn,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }

  private async handleStreamCompleted(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["recipient"] || !body["total_withdrawn"]) {
      throw new Error(`StreamCompleted #${streamId}: missing body fields`);
    }

    const recipient = decodeAddress(body["recipient"]);
    const totalWithdrawn = decodeI128(body["total_withdrawn"]);
    const timestamp = getEventLedgerTimestamp(event);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.stream.update({
        where: { streamId },
        data: {
          isActive: false,
          withdrawnAmount: totalWithdrawn,
          lastUpdateTime: timestamp,
        },
      });

      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "COMPLETED",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Duplicate StreamEvent skipped: txHash=${event.txHash} type=COMPLETED`,
        );
      } else {
        await tx.streamEvent.upsert({
          where: {
            transactionHash_eventType: {
              transactionHash: event.txHash,
              eventType: "COMPLETED",
            },
          },
          create: {
            streamId,
            eventType: "COMPLETED",
            amount: totalWithdrawn,
            transactionHash: event.txHash,
            ledgerSequence: event.ledger,
            timestamp,
            metadata: JSON.stringify({ recipient }),
          },
          update: {
            ledgerSequence: event.ledger,
            timestamp,
          },
        });
      }
    });

    await this.publishStreamEvent(streamId, "stream.completed", {
      streamId,
      recipient,
      totalWithdrawn,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }

  private async handleFeeCollected(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["treasury"] || !body["fee_amount"] || !body["token"]) {
      throw new Error(`FeeCollected #${streamId}: missing body fields`);
    }

    const treasury = decodeAddress(body["treasury"]);
    const feeAmount = decodeI128(body["fee_amount"]);
    const token = decodeAddress(body["token"]);
    const timestamp = Math.floor(Date.now() / 1000);

    // The dedup check and the write must be atomic: as two separate top-level
    // `prisma` calls they interleave when the same txHash is delivered twice
    // (RPC retry, replay, concurrent poll cycles), both checks see no row, and
    // the unique index on (transactionHash, eventType) rejects the second
    // insert — surfacing as a 500 on the fee-event path. Matches the pattern
    // every other handler in this file already uses (issue #1239).
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "FEE_COLLECTED",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Duplicate StreamEvent skipped: txHash=${event.txHash} type=FEE_COLLECTED`,
        );
      } else {
        await tx.streamEvent.upsert({
          where: {
            transactionHash_eventType: {
              transactionHash: event.txHash,
              eventType: "FEE_COLLECTED",
            },
          },
          create: {
            streamId,
            eventType: "FEE_COLLECTED",
            amount: feeAmount,
            transactionHash: event.txHash,
            ledgerSequence: event.ledger,
            timestamp,
            metadata: JSON.stringify({ treasury, token }),
          },
          update: {},
        });
      }
    });

    // Broadcast to admin channel for treasury reporting
    sseService.broadcastToAdmin("stream.fee_collected", {
      streamId,
      treasury,
      feeAmount,
      token,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }
  private async handleStreamPaused(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["sender"] || !body["paused_at"]) {
      throw new Error(`StreamPaused #${streamId}: missing body fields`);
    }

    const sender = decodeAddress(body["sender"]);
    const pausedAt = Number(decodeU64(body["paused_at"]));
    const timestamp = getEventLedgerTimestamp(event);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.stream.update({
        where: { streamId },
        data: {
          isPaused: true,
          pausedAt,
          lastUpdateTime: timestamp,
        },
      });

      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "PAUSED",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Duplicate StreamEvent skipped: txHash=${event.txHash} type=PAUSED`,
        );
      } else {
        await tx.streamEvent.upsert({
          where: {
            transactionHash_eventType: {
              transactionHash: event.txHash,
              eventType: "PAUSED",
            },
          },
          create: {
            streamId,
            eventType: "PAUSED",
            transactionHash: event.txHash,
            ledgerSequence: event.ledger,
            timestamp,
            metadata: JSON.stringify({ sender, pausedAt }),
          },
          update: {
            ledgerSequence: event.ledger,
            timestamp,
          },
        });
      }
    });

    await this.publishStreamEvent(streamId, "stream.paused", {
      streamId,
      sender,
      pausedAt,
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }

  private async handleStreamResumed(
    event: rpc.Api.EventResponse,
    streamIdTopic: xdr.ScVal,
  ): Promise<void> {
    const streamId = decodeU64(streamIdTopic);
    const body = decodeMap(event.value);

    if (!body["sender"] || !body["new_end_time"]) {
      throw new Error(`StreamResumed #${streamId}: missing body fields`);
    }

    const sender = decodeAddress(body["sender"]);
    const newEndTime = decodeU64(body["new_end_time"]);
    const timestamp = getEventLedgerTimestamp(event);

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Get current stream to calculate paused duration
      const currentStream = await tx.stream.findUniqueOrThrow({
        where: { streamId },
        select: { pausedAt: true, totalPausedDuration: true },
      });

      const additionalPausedDuration = currentStream.pausedAt
        ? timestamp - Number(currentStream.pausedAt)
        : 0;

      const newTotalPausedDuration =
        currentStream.totalPausedDuration + additionalPausedDuration;

      await tx.stream.update({
        where: { streamId },
        data: {
          isPaused: false,
          pausedAt: null,
          endTime: newEndTime,
          totalPausedDuration: newTotalPausedDuration,
          lastUpdateTime: timestamp,
        },
      });

      const existingEvent = await tx.streamEvent.findUnique({
        where: {
          transactionHash_eventType: {
            transactionHash: event.txHash,
            eventType: "RESUMED",
          },
        },
        select: { id: true },
      });
      if (existingEvent) {
        logger.warn(
          `[SorobanWorker] Duplicate StreamEvent skipped: txHash=${event.txHash} type=RESUMED`,
        );
      } else {
        await tx.streamEvent.upsert({
          where: {
            transactionHash_eventType: {
              transactionHash: event.txHash,
              eventType: "RESUMED",
            },
          },
          create: {
            streamId,
            eventType: "RESUMED",
            transactionHash: event.txHash,
            ledgerSequence: event.ledger,
            timestamp,
            metadata: JSON.stringify({
              sender,
              newEndTime: newEndTime.toString(),
              pausedDuration: additionalPausedDuration,
              totalPausedDuration: newTotalPausedDuration,
            }),
          },
          update: {
            ledgerSequence: event.ledger,
            timestamp,
          },
        });
      }
    });

    await this.publishStreamEvent(streamId, "stream.resumed", {
      streamId,
      sender,
      newEndTime: newEndTime.toString(),
      transactionHash: event.txHash,
      ledger: event.ledger,
      timestamp,
    });
  }
}

/**
 * Extract the canonical parent hash from a ledger header response.
 *
 * The SDK exposes the header as a parsed `LedgerHeaderHistoryEntry`; its
 * `previousLedgerHash()` accessor is the canonical link to the ledger before
 * it. Returns '' when the shape is unexpected so checkpointing never aborts on
 * a cosmetic decode issue.
 */
function extractParentLedgerHash(info: rpc.Api.LedgerResponse): string {
  try {
    const entry = info.headerXdr as unknown as {
      header?: { previousLedgerHash?: () => Buffer | Uint8Array };
    };
    const previous = entry?.header?.previousLedgerHash?.();
    if (previous) return Buffer.from(previous).toString('hex');
  } catch {
    // Fall through to the empty hash.
  }
  return '';
}

export const sorobanEventWorker = new SorobanEventWorker();

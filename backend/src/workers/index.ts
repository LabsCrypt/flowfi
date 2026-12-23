/**
 * Workers registry
 *
 * Exports a single `startWorkers` function that is called from the main server
 * entry-point after the database connection is confirmed healthy, plus the
 * matching stop/drain pair used by graceful shutdown (issue #1999).
 */

import { sorobanEventWorker } from "./soroban-event-worker.js";
import {
  startStreamRunwayWorker,
  waitForStreamRunwayWorkerDrain,
} from "./stream-runway-worker.js";
import {
  startIdempotencyPruneWorker,
  waitForIdempotencyPruneWorkerDrain,
} from "./idempotency-prune-worker.js";
import { notificationBotWorker } from "./notification-bot.worker.js";
import logger from "../logger.js";

let runwayWorkerTimer: NodeJS.Timeout | null = null;
let idempotencyPruneWorkerTimer: NodeJS.Timeout | null = null;

export async function startWorkers(): Promise<void> {
  logger.info("[Workers] Starting background workers...");
  await sorobanEventWorker.start();

  // Start stream runway alert worker (Issue #1190)
  runwayWorkerTimer = startStreamRunwayWorker();

  // Start idempotency key retention worker (Issue #1495)
  idempotencyPruneWorkerTimer = startIdempotencyPruneWorker();

  // Start push/Telegram/Discord runway notifications (Issue #2007). This is a
  // different delivery channel from the SSE/webhook alerts sent by the stream
  // runway worker above, so the two do not duplicate each other.
  notificationBotWorker.start();
}

export function stopWorkers(): void {
  sorobanEventWorker.stop();
  notificationBotWorker.stop();

  if (runwayWorkerTimer) {
    clearInterval(runwayWorkerTimer);
    runwayWorkerTimer = null;
    logger.info("[Workers] Stream runway worker stopped");
  }

  if (idempotencyPruneWorkerTimer) {
    clearInterval(idempotencyPruneWorkerTimer);
    idempotencyPruneWorkerTimer = null;
    logger.info("[Workers] Idempotency prune worker stopped");
  }
}

/**
 * Await every worker's in-flight work, not just the indexer's. Timers must be
 * stopped first (`stopWorkers`) so no new work is scheduled while draining.
 */
export async function waitForWorkersDrain(): Promise<void> {
  await Promise.all([
    sorobanEventWorker.waitForDrain(),
    waitForStreamRunwayWorkerDrain(),
    waitForIdempotencyPruneWorkerDrain(),
    notificationBotWorker.waitForDrain(),
  ]);
}

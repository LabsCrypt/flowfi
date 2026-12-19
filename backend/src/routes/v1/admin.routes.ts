import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { adminRateLimiter } from '../../middleware/admin-rate-limiter.middleware.js';
import {
  getIndexerStatus,
  resetIndexer,
  replayFromLedger,
  previewReset,
  previewReplay,
} from '../../services/indexerService.js';
import {
  acknowledgeSentinelAlertHandler,
  discardDeadLetterHandler,
  listDeadLetterHandler,
  listSentinelAlertsHandler,
  replayAllDeadLetterHandler,
  replayDeadLetterHandler,
} from '../../controllers/admin.controller.js';

import { prisma, pool } from '../../lib/prisma.js';
import { getPoolMetrics } from '../../lib/pg-pool.js';
import { INDEXER_STATE_ID } from '../../lib/indexer-state.js';
import { sseService } from '../../services/sse.service.js';
import { cache } from '../../lib/redis.js';
import logger, { auditLog } from '../../logger.js';
import type { AuthenticatedRequest } from '../../types/auth.types.js';
import { sorobanEventWorker } from '../../workers/soroban-event-worker.js';
import { sendApiError } from '../../lib/api-error.js';
import { MAX_LEDGER_SEQUENCE, parseLedgerSequence } from '../../lib/ledger-sequence.js';

const router = Router();

// All admin routes require admin JWT
router.use(requireAdmin);
router.use(adminRateLimiter);

/**
 * @openapi
 * /v1/admin/metrics:
 *   get:
 *     tags: [Admin]
 *     summary: Protocol health metrics
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200:
 *         description: Protocol health metrics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total_streams:
 *                   type: integer
 *                 active_streams:
 *                   type: integer
 *                 paused_streams:
 *                   type: integer
 *                 completed_streams:
 *                   type: integer
 *                 cancelled_streams:
 *                   type: integer
 *                 total_volume_streamed:
 *                   type: string
 *                   description: Sum of withdrawn amounts (i128 as string)
 *                 streams:
 *                   type: object
 *                   properties:
 *                     active: { type: integer }
 *                     paused: { type: integer }
 *                     total: { type: integer }
 *                     byStatus:
 *                       type: object
 *                       additionalProperties: { type: integer }
 *                 events:
 *                   type: object
 *                   properties:
 *                     last24h: { type: integer }
 *                 fees:
 *                   type: object
 *                   properties:
 *                     totalFeesCollectedByToken:
 *                       type: object
 *                       additionalProperties: { type: string }
 *                     feesLast24h:
 *                       type: object
 *                       additionalProperties: { type: string }
 *                 sse:
 *                   type: object
 *                   properties:
 *                     activeConnections: { type: integer }
 *                 indexer:
 *                   type: object
 *                   properties:
 *                     lastLedger: { type: integer }
 *                     lagSeconds: { type: integer, nullable: true }
 *                     lastUpdated: { type: string, format: date-time, nullable: true }
 *                     eventsProcessed: { type: integer }
 *                     eventsFailed: { type: integer }
 *                     lastErrorAt: { type: string, nullable: true }
 *                     degraded: { type: boolean }
 *                 cache:
 *                   type: object
 *                   additionalProperties: true
 *                 pgPool:
 *                   type: object
 *                   additionalProperties: true
 *                 uptime:
 *                   type: number
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 calculatedAt:
 *                   type: string
 *                   format: date-time
 *       401:
 *         description: Unauthorized - missing or invalid authentication token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Forbidden - admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
const ADMIN_METRICS_CACHE_KEY = 'admin:metrics';
const ADMIN_METRICS_CACHE_TTL_SECONDS = 60;

async function buildAdminMetrics() {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [
    activeCount,
    pausedCount,
    totalCount,
    cancelledCount,
    completedCount,
    eventsLast24h,
    indexerState,
    feeRows,
    feesLast24hRows,
    withdrawnVolume,
  ] = await Promise.all([
    prisma.stream.count({ where: { isActive: true } }),
    prisma.stream.count({ where: { isPaused: true } }),
    prisma.stream.count(),
    prisma.stream.count({
      where: { isActive: false, events: { some: { eventType: 'CANCELLED' } } },
    }),
    prisma.stream.count({
      where: { isActive: false, events: { some: { eventType: 'COMPLETED' } } },
    }),
    prisma.streamEvent.count({ where: { createdAt: { gte: since24h } } }),
    prisma.indexerState.findUnique({ where: { id: INDEXER_STATE_ID } }),
    // Fee totals are aggregated in Postgres (GROUP BY token) instead of
    // shipping every FEE_COLLECTED row to Node and summing in a JS loop.
    // Keeps the endpoint a constant number of round-trips regardless of how
    // many historical events exist (issue #1245).
    prisma.$queryRaw<Array<{ token: string; total: string }>>`
      SELECT
        COALESCE(NULLIF(metadata::json ->> 'token', ''), 'unknown') AS token,
        SUM(CAST(amount AS numeric))::text AS total
      FROM "StreamEvent"
      WHERE "eventType" = 'FEE_COLLECTED'
      GROUP BY 1
    `,
    prisma.$queryRaw<Array<{ token: string; total: string }>>`
      SELECT
        COALESCE(NULLIF(metadata::json ->> 'token', ''), 'unknown') AS token,
        SUM(CAST(amount AS numeric))::text AS total
      FROM "StreamEvent"
      WHERE "eventType" = 'FEE_COLLECTED' AND "createdAt" >= ${since24h}
      GROUP BY 1
    `,
    // Total volume streamed is summed in Postgres via numeric (arbitrary
    // precision) to preserve i128 values exactly, instead of pulling every
    // stream row into Node (issue #1245).
    prisma.$queryRaw<Array<{ total: string }>>`
      SELECT COALESCE(SUM(CAST("withdrawnAmount" AS numeric)), 0)::text AS total
      FROM "Stream"
    `,
  ]);

  // Aggregate fees by token (SQL already grouped these; just map rows to keys)
  const totalFeesCollectedByToken: Record<string, string> = {};
  for (const row of feeRows) {
    totalFeesCollectedByToken[row.token] = row.total;
  }

  const feesLast24hByToken: Record<string, string> = {};
  for (const row of feesLast24hRows) {
    feesLast24hByToken[row.token] = row.total;
  }

  // Total volume streamed (sum of withdrawn amounts) as a string to preserve i128 precision.
  const totalVolumeStreamed = withdrawnVolume[0]?.total ?? '0';

  const nowSec = Math.floor(Date.now() / 1000);
  const lagSeconds = indexerState
    ? nowSec - Math.floor(indexerState.updatedAt.getTime() / 1000)
    : null;

  const eventCounters = sorobanEventWorker.getEventCounters();

  return {
    // Snake_case summary requested by issue #426. Exposed at the top level so
    // operators (and future dashboards) can read aggregate counts without
    // walking the nested protocol-health tree below.
    total_streams: totalCount,
    active_streams: activeCount,
    paused_streams: pausedCount,
    completed_streams: completedCount,
    cancelled_streams: cancelledCount,
    total_volume_streamed: totalVolumeStreamed.toString(),

    streams: {
      active: activeCount,
      paused: pausedCount,
      total: totalCount,
      byStatus: {
        active: activeCount,
        paused: pausedCount,
        cancelled: cancelledCount,
        completed: completedCount,
      },
    },
    events: { last24h: eventsLast24h },
    fees: {
      totalFeesCollectedByToken,
      feesLast24h: feesLast24hByToken,
    },
    sse: { activeConnections: sseService.getClientCount() },
    cache: cache.getStats(),
    pgPool: getPoolMetrics(pool),
    indexer: {
      lastLedger: indexerState?.lastLedger ?? 0,
      lagSeconds,
      lastUpdated: indexerState?.updatedAt ?? null,
      eventsProcessed: eventCounters.eventsProcessed,
      eventsFailed: eventCounters.eventsFailed,
      lastErrorAt: eventCounters.lastErrorAt,
      degraded: eventCounters.degraded,
    },
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  };
}

/** Merge live in-memory indexer counters so a cache HIT still reflects spikes. */
function withLiveIndexerCounters<
  T extends { indexer: Record<string, unknown> },
>(payload: T): T {
  const counters = sorobanEventWorker.getEventCounters();
  return {
    ...payload,
    indexer: {
      ...payload.indexer,
      eventsProcessed: counters.eventsProcessed,
      eventsFailed: counters.eventsFailed,
      lastErrorAt: counters.lastErrorAt,
      degraded: counters.degraded,
    },
  };
}

/**
 * Attach a `calculatedAt` timestamp reflecting when the underlying aggregation
 * actually ran (i.e. when the metrics payload was stored in the cache), not
 * when this HTTP response is serialized. On a cache HIT this stays stable
 * across requests served from the same cache entry (Issue #1240).
 */
function withCalculatedAt<T extends object>(
  payload: T,
): T & { calculatedAt: string } {
  const createdAt = cache.getMetadata(ADMIN_METRICS_CACHE_KEY)?.createdAt;
  return {
    ...payload,
    calculatedAt: createdAt ?? new Date().toISOString(),
  };
}

router.get('/metrics', async (_req: Request, res: Response) => {
  try {
    const cached = cache.get<Awaited<ReturnType<typeof buildAdminMetrics>>>(
      ADMIN_METRICS_CACHE_KEY,
    );
    if (cached) {
      res.set('X-Cache', 'HIT');
      res.json(withLiveIndexerCounters(withCalculatedAt(cached)));
      return;
    }

    const payload = await buildAdminMetrics();
    cache.set(ADMIN_METRICS_CACHE_KEY, payload, ADMIN_METRICS_CACHE_TTL_SECONDS);
    res.set('X-Cache', 'MISS');
    res.json(withCalculatedAt(payload));
  } catch (err) {
    logger.error('Error fetching admin metrics:', err);
    sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'Internal server error');
  }
});

/**
 * @openapi
 * /v1/admin/indexer/status:
 *   get:
 *     tags: [Admin]
 *     summary: Get indexer status
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200:
 *         description: Indexer status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       401:
 *         description: Unauthorized - missing or invalid authentication token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Forbidden - admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/indexer/status', async (req: Request, res: Response) => {
  try {
    const status = await getIndexerStatus();
    res.json(status);
  } catch (err) {
    sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'Failed to fetch indexer status');
  }
});

/**
 * @openapi
 * /v1/admin/indexer/reset:
 *   post:
 *     tags: [Admin]
 *     summary: Reset indexer lastProcessedLedger (supports dry-run preview)
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: dryRun
 *         schema:
 *           type: boolean
 *           default: false
 *         description: If true, return the projected reset scope without mutating state.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ledger]
 *             properties:
 *               ledger:
 *                 type: integer
 *                 minimum: 0
 *                 maximum: 4294967295
 *                 description: Ledger sequence (uint32). A string of decimal digits is also accepted.
 *     responses:
 *       200:
 *         description: Reset successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok: { type: boolean, example: true }
 *                 lastLedger: { type: integer }
 *       400:
 *         description: Invalid ledger value
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized - missing or invalid authentication token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Forbidden - admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/indexer/reset', async (req: Request, res: Response) => {
  // Strict: a JSON integer or a digit string within uint32 (#1726). A missing,
  // fractional, negative, unsafe or coercible value (null, true, "", "0x10")
  // is a 400, never a reset to some other ledger.
  const ledger = parseLedgerSequence(req.body?.ledger);
  if (ledger === null) {
    sendApiError(
      res,
      400,
      'BAD_REQUEST',
      `ledger must be a non-negative integer no greater than ${MAX_LEDGER_SEQUENCE}`,
    );
    return;
  }

  const dryRun = req.query.dryRun === 'true';

  try {
    if (dryRun) {
      const preview = await previewReset(ledger);
      res.json({ dryRun: true, preview });
      return;
    }
    await resetIndexer(ledger);
    auditLog('indexer.reset', (req as AuthenticatedRequest).user.publicKey, { ledger });
    res.json({ ok: true, lastLedger: ledger });
  } catch (err) {
    sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'Reset failed');
  }
});

/**
 * @openapi
 * /v1/admin/indexer/replay:
 *   post:
 *     tags: [Admin]
 *     summary: Replay events from a given ledger (supports dry-run preview)
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: from_ledger
 *         required: true
 *         schema:
 *           type: integer
 *       - in: query
 *         name: dryRun
 *         schema:
 *           type: boolean
 *           default: false
 *         description: If true, return the projected replay scope without mutating state.
 *     responses:
 *       200:
 *         description: Dry-run preview of the replay scope
 *       202:
 *         description: Replay started
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok: { type: boolean, example: true }
 *                 replayingFrom: { type: integer }
 *                 requestId: { type: string }
 *       400:
 *         description: Invalid from_ledger value
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized - missing or invalid authentication token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Forbidden - admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/indexer/replay', async (req: Request, res: Response) => {
  const fromLedger = Number(req.query.from_ledger);
  if (!Number.isInteger(fromLedger) || fromLedger < 0) {
    sendApiError(res, 400, 'BAD_REQUEST', 'from_ledger must be a non-negative integer');
    return;
  }

  const dryRun = req.query.dryRun === 'true';

  try {
    if (dryRun) {
      const preview = await previewReplay(fromLedger);
      res.json({ dryRun: true, preview });
      return;
    }
    const requestId = await replayFromLedger(fromLedger);
    auditLog('indexer.replay', (req as AuthenticatedRequest).user.publicKey, {
      fromLedger,
      replayRequestId: requestId,
    });
    res.status(202).json({ ok: true, replayingFrom: fromLedger, requestId });
  } catch (err) {
    sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'Replay failed');
  }
});

// ─── Dead-letter quarantine ───────────────────────────────────────────────────
//
// Events the indexer could not process are quarantined instead of retried
// inline, so one malformed payload cannot stall the worker cursor. These routes
// are the operator interface to that table: inspect, replay, or discard.
//
// `requireAdmin` is applied router-wide above, so every route here requires an
// admin JWT and answers 401/403 to unauthenticated callers.

/**
 * @openapi
 * /v1/admin/indexer/dead-letter:
 *   get:
 *     tags: [Admin]
 *     summary: List quarantined indexer events
 *     description: |
 *       Paginated, filterable view of Soroban events the indexer failed to
 *       process. Each entry carries the raw payload and the most recent error,
 *       with `attempts` recording how many times processing has been tried.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
 *       - in: query
 *         name: ledgerSequence
 *         schema: { type: integer }
 *         description: Return only events from this ledger
 *       - in: query
 *         name: startDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: eventType
 *         schema: { type: string, example: stream_created }
 *     responses:
 *       200:
 *         description: Paginated dead-letter records
 *       400:
 *         description: Invalid query parameters
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden - admin access required
 */
router.get('/indexer/dead-letter', listDeadLetterHandler);

/**
 * @openapi
 * /v1/admin/indexer/dead-letter/replay-all:
 *   post:
 *     tags: [Admin]
 *     summary: Replay every pending dead-letter event
 *     description: |
 *       Replays all pending records sequentially, oldest ledger first, so events
 *       for the same stream apply in their original order.
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200:
 *         description: Per-record replay outcomes plus an aggregate summary
 */
router.post('/indexer/dead-letter/replay-all', replayAllDeadLetterHandler);

/**
 * @openapi
 * /v1/admin/indexer/dead-letter/{id}/replay:
 *   post:
 *     tags: [Admin]
 *     summary: Replay a single quarantined event
 *     description: |
 *       Re-injects the payload through the indexer pipeline. On success the
 *       dead-letter row is deleted and the corresponding Stream / StreamEvent
 *       records are created; on failure `attempts` is incremented and
 *       `lastAttemptAt` / `errorMessage` are refreshed.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Event replayed and removed from the dead-letter table
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden - admin access required
 *       404:
 *         description: Dead-letter event not found
 *       422:
 *         description: Replay ran but failed, or the payload is undecodable
 */
router.post('/indexer/dead-letter/:id/replay', replayDeadLetterHandler);

/**
 * @openapi
 * /v1/admin/indexer/dead-letter/{id}:
 *   delete:
 *     tags: [Admin]
 *     summary: Permanently discard a quarantined event
 *     description: |
 *       Deletes an unrecoverable record. The discard is written to the
 *       application log with the acting admin key so the loss of an on-chain
 *       event remains auditable.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Record discarded
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden - admin access required
 *       404:
 *         description: Dead-letter event not found
 */
router.delete('/indexer/dead-letter/:id', discardDeadLetterHandler);

// ─── Sentinel anomaly detection (Issue #1469) ─────────────────────────────────
//
// The real-time drain sentinel records anomalies as the indexer processes
// withdrawals and stream creations. These endpoints are the responder
// interface: current threat score, flagged addresses and incident history.
// `requireAdmin` (applied router-wide above) guards every one of them.

/**
 * @openapi
 * /v1/admin/sentinel/alerts:
 *   get:
 *     tags: [Admin]
 *     summary: List sentinel anomalies, threat score, and flagged addresses
 *     description: |
 *       Returns the real-time anomaly dashboard backing the drain sentinel:
 *       the aggregate 0-100 threat score, the addresses implicated in recent
 *       anomalies, and the incident history (newest first). Filter by
 *       `severity`, `address`, or page with `limit`.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: severity
 *         schema: { type: string, enum: [LOW, MEDIUM, HIGH, CRITICAL] }
 *       - in: query
 *         name: address
 *         schema: { type: string }
 *         description: Stellar public key to filter incidents by
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 200, default: 50 }
 *     responses:
 *       200:
 *         description: Sentinel dashboard snapshot
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 threatScore:
 *                   type: object
 *                   properties:
 *                     score: { type: integer, example: 75 }
 *                     level: { type: string, enum: [NONE, LOW, MEDIUM, HIGH, CRITICAL] }
 *                     incidentCount: { type: integer }
 *                     bySeverity: { type: object, additionalProperties: { type: integer } }
 *                     windowMinutes: { type: integer }
 *                 flaggedAddresses:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       address: { type: string }
 *                       threatScore: { type: integer }
 *                       incidentCount: { type: integer }
 *                       highestSeverity: { type: string }
 *                       lastIncidentAt: { type: string, format: date-time }
 *                 incidents:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/SentinelIncident' }
 *                 count: { type: integer }
 *                 generatedAt: { type: string, format: date-time }
 *       400:
 *         description: Invalid severity filter
 *       401:
 *         description: Unauthorized - missing or invalid authentication token
 *       403:
 *         description: Forbidden - admin access required
 */
router.get('/sentinel/alerts', listSentinelAlertsHandler);

/**
 * @openapi
 * /v1/admin/sentinel/alerts/{id}/acknowledge:
 *   post:
 *     tags: [Admin]
 *     summary: Acknowledge a sentinel incident
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Incident acknowledged
 *       404:
 *         description: Incident not found
 */
router.post('/sentinel/alerts/:id/acknowledge', acknowledgeSentinelAlertHandler);

export default router;
// Environment must be loaded before *any* other module is evaluated: several
// of them read process.env at import time (issue #1998).
import "./config/dotenv.js";

// OpenTelemetry must be initialised before any instrumented module is loaded —
// the auto-instrumentations patch http/express/pg at require time.
import "./lib/otel.js";

import app from "./app.js";
import { loadEnv } from "./config/env.js";
import logger from "./logger.js";
import {
  startWorkers,
  stopWorkers,
} from "./workers/index.js";
import { sseService } from "./services/sse.service.js";
import {
  connectRedis,
  disconnectRedis,
} from "./lib/redis.js";
import { rpcPool } from "./lib/rpc-pool.js";
import {
  createShutdown,
  startServer,
  type MigrationRecord,
} from "./server-lifecycle.js";

// Fail fast on missing/invalid DATABASE_URL, PORT, NODE_ENV, SOROBAN_RPC_URL
// before any connection is attempted (issue #1646).
const env = loadEnv();

const SHUTDOWN_TIMEOUT_MS = 30_000;

// Startup and shutdown live in ./server-lifecycle.ts so each failure path is
// unit-tested (#1722, #1723); this file only wires the real dependencies.
void startServer({
  logger,
  exit: (code) => process.exit(code),
  port: env.port,
  connectDatabase: async () => {
    const { prisma } = await import("./lib/prisma.js");
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
  },
  readMigrations: async () => {
    const { prisma } = await import("./lib/prisma.js");
    return prisma.$queryRaw<MigrationRecord[]>`
      SELECT migration_name, finished_at, rolled_back_at
      FROM "_prisma_migrations"
      ORDER BY started_at`;
  },
  // Graceful fallback to single-instance mode when Redis is absent.
  connectRedis,
  initRealtime: () => sseService.initRedisSubscription(),
  listen: (port) =>
    new Promise((resolve, reject) => {
      const server = app.listen(port);
      server.once("error", reject);
      server.once("listening", () => {
        server.off("error", reject);
        logger.info(
          `API Documentation available at http://localhost:${port}/api-docs`,
        );
        logger.info(
          `Prometheus metrics available at http://localhost:${port}/metrics`,
        );
        resolve(server);
      });
    }),
  startWorkers,
  cleanupAfterFailedStartup: async () => {
    stopWorkers();
    await disconnectRedis();
    const { prisma } = await import("./lib/prisma.js");
    await prisma.$disconnect();
  },
}).then((server) => {
  if (!server) return;

  const shutdown = createShutdown({
    logger,
    exit: (code) => process.exit(code),
    server,
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    notifyClients: () => sseService.sendReconnectToAll(),
    stopWorkers,
    stopHealthProbes: () => rpcPool.stopHealthProbes(),
    waitForIndexerDrain: async () => {
      const { sorobanEventWorker } = await import(
        "./workers/soroban-event-worker.js"
      );
      await sorobanEventWorker.waitForDrain();
    },
    disconnectRedis,
    disconnectDatabase: async () => {
      const { prisma } = await import("./lib/prisma.js");
      await prisma.$disconnect();
    },
    // Drain the pg pool so idle clients are closed cleanly and no dangling
    // connections are left for Postgres to reap via server-side keepalives.
    drainPgPool: async (timeoutMs) => {
      const { pool } = await import("./lib/prisma.js");
      const { drainPgPool } = await import("./lib/pg-pool.js");
      await drainPgPool(pool, { timeoutMs });
    },
  });

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
});

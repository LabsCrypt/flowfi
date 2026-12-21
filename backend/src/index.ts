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
  waitForWorkersDrain,
} from "./workers/index.js";
import { sseService } from "./services/sse.service.js";
import {
  connectRedis,
  disconnectRedis,
  stopMemoryCacheSweep,
} from "./lib/redis.js";
import { rpcPool } from "./lib/rpc-pool.js";
import { gracefulShutdown } from "./lib/shutdown.js";

// Fail fast on missing/invalid DATABASE_URL, PORT, NODE_ENV, SOROBAN_RPC_URL
// before any connection is attempted (issue #1646).
const env = loadEnv();

const SHUTDOWN_TIMEOUT_MS = 30_000;

const startServer = async () => {
  try {
    const { prisma } = await import("./lib/prisma.js");
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
    logger.info("Database connection established successfully");

    // Connect Redis (graceful fallback to single-instance mode when absent)
    await connectRedis();
    await sseService.initRedisSubscription();

    const port = env.port;
    const server = app.listen(port, () => {
      logger.info(`Server started on port ${port}`);
      logger.info(
        `API Documentation available at http://localhost:${port}/api-docs`,
      );
      logger.info(
        `Prometheus metrics available at http://localhost:${port}/metrics`,
      );
    });

    await startWorkers();

    const shutdown = (signal: string) => {
      void gracefulShutdown(signal, {
        server,
        notifyReconnect: () => sseService.sendReconnectToAll(),
        closeSseClients: () => sseService.closeAllClients(),
        stopWorkers,
        drainWorkers: waitForWorkersDrain,
        stopCacheSweep: stopMemoryCacheSweep,
        stopHealthProbes: () => rpcPool.stopHealthProbes(),
        disconnectRedis,
        disconnectDatabase: async () => {
          const { prisma: db } = await import("./lib/prisma.js");
          await db.$disconnect();
          logger.info("Database connection closed.");
        },
        // Bound the wait so a wedged query cannot hang teardown.
        drainPgPool: async () => {
          const { pool } = await import("./lib/prisma.js");
          const { drainPgPool } = await import("./lib/pg-pool.js");
          await drainPgPool(pool, { timeoutMs: SHUTDOWN_TIMEOUT_MS });
        },
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      }).then(
        (exitCode) => process.exit(exitCode),
        (err) => {
          logger.error("Unhandled error during shutdown:", err);
          process.exit(1);
        },
      );
    };

    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    logger.error(
      "Failed to start server due to database connection error:",
      error,
    );
    process.exit(1);
  }
};

startServer();

/**
 * Graceful shutdown orchestration (issue #1999).
 *
 * The previous sequence called `server.close()` without awaiting it, left the
 * in-memory cache sweep running, and only drained the indexer worker. Every
 * step that can hold the process open is now awaited (with a hard timeout)
 * before connections and resources are torn down.
 */
import type { Server } from 'node:http';
import logger from '../logger.js';
import { withTimeout } from './with-timeout.js';

export interface ShutdownDeps {
  server: Server;
  notifyReconnect: () => void;
  closeSseClients: () => void;
  stopWorkers: () => void;
  drainWorkers: () => Promise<void>;
  stopCacheSweep: () => void;
  stopHealthProbes: () => void;
  disconnectRedis: () => Promise<void>;
  disconnectDatabase: () => Promise<void>;
  drainPgPool: () => Promise<void>;
  timeoutMs?: number;
}

/**
 * Stop accepting connections and resolve only once the server has really
 * closed. Idle keep-alive sockets are released explicitly: `close()` alone
 * waits for them to time out, which can hang shutdown indefinitely.
 */
export function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((err?: Error) => {
      if (err) reject(err);
      else resolve();
    });
    server.closeIdleConnections?.();
  });
}

/**
 * Run the full shutdown sequence, returning the exit code rather than calling
 * `process.exit` so the caller (and tests) stay in control of the process.
 */
export async function gracefulShutdown(
  signal: string,
  deps: ShutdownDeps,
): Promise<number> {
  const timeoutMs = deps.timeoutMs ?? 30_000;
  let exitCode = 0;

  const step = async (label: string, operation: () => void | Promise<void>): Promise<void> => {
    try {
      await operation();
    } catch (err) {
      logger.warn(`Shutdown step "${label}" failed:`, err);
      exitCode = 1;
    }
  };

  logger.info(`Received ${signal}. Shutting down gracefully...`);

  // 1. Tell SSE clients to reconnect, then actually end their responses so
  //    `server.close()` can finish instead of waiting on long-lived streams.
  await step('SSE reconnect notification', deps.notifyReconnect);
  await step('SSE client close', deps.closeSseClients);

  // 2. Stop accepting new HTTP connections and wait for in-flight responses.
  await step('HTTP server close', () =>
    withTimeout(closeHttpServer(deps.server), timeoutMs, 'HTTP server close'),
  );

  // 3. Cancel every periodic source of work: workers, cache sweep and probes.
  deps.stopWorkers();
  deps.stopCacheSweep();
  deps.stopHealthProbes();

  // 4. Drain work that was already running when the timers were cancelled.
  await step('worker drain', () => withTimeout(deps.drainWorkers(), timeoutMs, 'worker drain'));

  // 5. Release external resources, even if an earlier step failed.
  await step('redis disconnect', deps.disconnectRedis);
  await step('database disconnect', deps.disconnectDatabase);
  await step('pg pool drain', () => withTimeout(deps.drainPgPool(), timeoutMs, 'pg pool drain'));

  logger.info(`Graceful shutdown complete (exit code ${exitCode}).`);
  return exitCode;
}

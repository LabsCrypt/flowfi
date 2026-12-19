import type { Server } from "node:http";

/**
 * Process lifecycle of the API server: startup, graceful shutdown, and how
 * each failure is logged and reflected in the exit code.
 *
 * Everything with a side effect is injected, so `index.ts` wires the real
 * dependencies and the tests (`tests/server-lifecycle.test.ts`) drive every
 * path, including a hung dependency, without a database or a real process exit.
 */

export interface LifecycleLogger {
  info(message: string, ...meta: unknown[]): void;
  warn(message: string, ...meta: unknown[]): void;
  error(message: string, ...meta: unknown[]): void;
}

/** A row of Prisma's `_prisma_migrations` bookkeeping table. */
export interface MigrationRecord {
  migration_name: string;
  finished_at: Date | string | null;
  rolled_back_at: Date | string | null;
}

export interface StartupDeps {
  logger: LifecycleLogger;
  /** Ends the process. `process.exit` in production. */
  exit: (code: number) => void;
  port: number;
  /** `$connect` plus a `SELECT 1` round trip. */
  connectDatabase: () => Promise<void>;
  /**
   * Reads `_prisma_migrations`. May reject when the table does not exist (a
   * database created with `prisma db push`), which is reported but not fatal.
   */
  readMigrations: () => Promise<MigrationRecord[]>;
  connectRedis: () => Promise<void>;
  initRealtime: () => Promise<void>;
  /** Starts listening; resolves once the port is bound, rejects on a listen error. */
  listen: (port: number) => Promise<Server>;
  startWorkers: () => Promise<void>;
  /** Best-effort cleanup after a failed startup. Errors here are logged, never thrown. */
  cleanupAfterFailedStartup?: () => Promise<void>;
  /** Bound on each startup step. Defaults to {@link DEFAULT_STARTUP_STEP_TIMEOUT_MS}. */
  stepTimeoutMs?: number;
}

export interface ShutdownDeps {
  logger: LifecycleLogger;
  exit: (code: number) => void;
  server: Server;
  /** Tells SSE clients to reconnect elsewhere. */
  notifyClients: () => void;
  stopWorkers: () => void;
  stopHealthProbes: () => void;
  /** Resolves once the in-flight indexer batch has finished. */
  waitForIndexerDrain: () => Promise<void>;
  disconnectRedis: () => Promise<void>;
  disconnectDatabase: () => Promise<void>;
  drainPgPool: (timeoutMs: number) => Promise<void>;
  /** Bound on the HTTP drain and the indexer drain. Defaults to {@link DEFAULT_SHUTDOWN_TIMEOUT_MS}. */
  timeoutMs?: number;
}

export const DEFAULT_STARTUP_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

/** Thrown when a startup or shutdown step does not settle in time. */
export class StepTimeoutError extends Error {
  constructor(
    readonly step: string,
    readonly timeoutMs: number,
  ) {
    super(`${step} timed out after ${timeoutMs}ms`);
    this.name = "StepTimeoutError";
  }
}

/** Thrown when `_prisma_migrations` records a migration that started but never finished. */
export class FailedMigrationError extends Error {
  constructor(readonly migrations: string[]) {
    super(
      `Database has failed migration(s): ${migrations.join(", ")}. ` +
        "Resolve them (prisma migrate resolve) before starting the server.",
    );
    this.name = "FailedMigrationError";
  }
}

/** Runs `work`, rejecting with a {@link StepTimeoutError} if it takes longer than `timeoutMs`. */
export async function withTimeout<T>(step: string, timeoutMs: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StepTimeoutError(step, timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Names of migrations that started but neither finished nor were rolled back. */
export function failedMigrations(records: MigrationRecord[]): string[] {
  return records
    .filter((record) => record.finished_at === null && record.rolled_back_at === null)
    .map((record) => record.migration_name);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Starts the server: database, migration state, Redis, realtime, HTTP, then
 * workers, each bounded by `stepTimeoutMs`.
 *
 * On any failure it logs which step failed and why ("Startup failed during
 * database connection: ..."), runs the best-effort cleanup, and exits with
 * code 1, so the process never lingers half-started. Resolves with the bound
 * server on success.
 */
export async function startServer(deps: StartupDeps): Promise<Server | undefined> {
  const timeoutMs = deps.stepTimeoutMs ?? DEFAULT_STARTUP_STEP_TIMEOUT_MS;
  let step = "database connection";
  const run = <T>(name: string, work: () => Promise<T>) => {
    step = name;
    return withTimeout(name, timeoutMs, work);
  };

  try {
    await run("database connection", deps.connectDatabase);
    deps.logger.info("Database connection established successfully");

    await run("migration check", async () => {
      let records: MigrationRecord[];
      try {
        records = await deps.readMigrations();
      } catch (error) {
        // No bookkeeping table: the schema was pushed rather than migrated
        // (local mock sandbox). Nothing to judge, so say so and carry on.
        deps.logger.warn(`Could not read migration history; skipping the migration check: ${messageOf(error)}`);
        return;
      }
      const failed = failedMigrations(records);
      if (failed.length > 0) throw new FailedMigrationError(failed);
    });

    await run("Redis connection", deps.connectRedis);
    await run("realtime subscription", deps.initRealtime);
    const server = await run(`HTTP listen on port ${deps.port}`, () => deps.listen(deps.port));
    deps.logger.info(`Server started on port ${deps.port}`);
    await run("worker startup", deps.startWorkers);
    return server;
  } catch (error) {
    deps.logger.error(`Startup failed during ${step}: ${messageOf(error)}`, error);
    if (deps.cleanupAfterFailedStartup) {
      try {
        await withTimeout("startup cleanup", timeoutMs, deps.cleanupAfterFailedStartup);
      } catch (cleanupError) {
        deps.logger.warn(`Cleanup after failed startup did not complete: ${messageOf(cleanupError)}`);
      }
    }
    deps.exit(1);
    return undefined;
  }
}

/**
 * Stops accepting connections and waits for in-flight requests to finish. Idle
 * keep-alive sockets are closed at once; anything still open after `timeoutMs`
 * (an SSE client that never reconnected, a stuck request) is cut off, and the
 * returned promise rejects so shutdown can report it.
 */
export function closeHttpServer(server: Server, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.closeAllConnections?.();
      reject(new StepTimeoutError("HTTP drain", timeoutMs));
    }, timeoutMs);

    server.close((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // ERR_SERVER_NOT_RUNNING means it was already closed: nothing to drain.
      if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
    server.closeIdleConnections?.();
  });
}

/**
 * Builds the signal handler. The returned function is idempotent: a second
 * signal while shutting down returns the same promise instead of starting a
 * second teardown.
 *
 * Order: tell SSE clients to reconnect, stop accepting connections and let
 * in-flight requests finish, stop workers and probes, wait for the indexer
 * batch, then disconnect Redis, Prisma and the pg pool. Every step runs even
 * if an earlier one failed; any failure or timeout makes the exit code 1.
 */
export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  let running: Promise<void> | null = null;

  const teardown = async (signal: string) => {
    deps.logger.info(`Received ${signal}. Shutting down gracefully...`);
    let exitCode = 0;
    const attempt = async (step: string, work: () => Promise<void> | void) => {
      try {
        await work();
      } catch (error) {
        deps.logger.warn(`Shutdown step "${step}" failed: ${messageOf(error)}`, error);
        exitCode = 1;
      }
    };

    await attempt("notify SSE clients", deps.notifyClients);
    await attempt("close HTTP server", () => closeHttpServer(deps.server, timeoutMs));
    await attempt("stop workers", deps.stopWorkers);
    await attempt("stop health probes", deps.stopHealthProbes);
    await attempt("drain indexer", async () => {
      await withTimeout("Indexer drain", timeoutMs, deps.waitForIndexerDrain);
      deps.logger.info("Indexer drained successfully.");
    });
    await attempt("disconnect Redis", deps.disconnectRedis);
    await attempt("disconnect database", async () => {
      await deps.disconnectDatabase();
      deps.logger.info("Database connection closed.");
    });
    await attempt("drain pg pool", () => deps.drainPgPool(timeoutMs));

    deps.logger.info(`Shutdown complete (exit code ${exitCode}).`);
    deps.exit(exitCode);
  };

  return (signal: string) => {
    if (running) {
      deps.logger.warn(`Received ${signal} while already shutting down; waiting for the current shutdown.`);
      return running;
    }
    running = teardown(signal);
    return running;
  };
}

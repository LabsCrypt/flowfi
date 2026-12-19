import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeHttpServer,
  createShutdown,
  failedMigrations,
  startServer,
  StepTimeoutError,
  withTimeout,
  type ShutdownDeps,
  type StartupDeps,
} from '../src/server-lifecycle.js';

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** Resolves after `ms`; used to model a slow dependency or request. */
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Never settles; models a hung dependency. */
const hang = () => new Promise<never>(() => {});

/** An HTTP server on an ephemeral port whose `/slow` handler takes `slowMs`. */
async function listeningServer(slowMs = 200): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => res.end('done'), slowMs);
      return;
    }
    if (req.url === '/stuck') return; // never answers
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/** GETs `path`; resolves with status and body, or rejects on a connection error. */
function get(server: Server, path: string): Promise<{ status: number; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const openServers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const server of openServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function startupDeps(overrides: Partial<StartupDeps> = {}) {
  const calls: string[] = [];
  const track =
    (name: string, impl: () => Promise<unknown> = async () => {}) =>
    async () => {
      calls.push(name);
      await impl();
    };
  const deps: StartupDeps = {
    logger: logger(),
    exit: vi.fn(),
    port: 0,
    connectDatabase: track('connectDatabase'),
    readMigrations: vi.fn(async () => {
      calls.push('readMigrations');
      return [{ migration_name: '0001_init', finished_at: new Date(), rolled_back_at: null }];
    }),
    connectRedis: track('connectRedis'),
    initRealtime: track('initRealtime'),
    listen: vi.fn(async () => {
      calls.push('listen');
      const server = await listeningServer();
      openServers.push(server);
      return server;
    }),
    startWorkers: track('startWorkers'),
    cleanupAfterFailedStartup: vi.fn(async () => {
      calls.push('cleanup');
    }),
    stepTimeoutMs: 1_000,
    ...overrides,
  };
  return { deps, calls };
}

describe('startServer (#1723)', () => {
  it('runs every step in order and resolves with the bound server', async () => {
    const { deps, calls } = startupDeps();

    const server = await startServer(deps);

    expect(server?.listening).toBe(true);
    expect(calls).toEqual([
      'connectDatabase',
      'readMigrations',
      'connectRedis',
      'initRealtime',
      'listen',
      'startWorkers',
    ]);
    expect(deps.exit).not.toHaveBeenCalled();
    expect(deps.logger.info).toHaveBeenCalledWith('Server started on port 0');
  });

  it('exits 1 and names the step when the database connection fails', async () => {
    const { deps, calls } = startupDeps({
      connectDatabase: async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:5432');
      },
    });

    await expect(startServer(deps)).resolves.toBeUndefined();

    expect(deps.logger.error).toHaveBeenCalledWith(
      'Startup failed during database connection: ECONNREFUSED 127.0.0.1:5432',
      expect.any(Error),
    );
    expect(calls).toEqual(['cleanup']);
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('exits 1 when a step hangs past the startup timeout, naming the step', async () => {
    vi.useFakeTimers();
    const { deps } = startupDeps({ connectRedis: hang, stepTimeoutMs: 5_000 });

    const starting = startServer(deps);
    await vi.advanceTimersByTimeAsync(5_000);
    await starting;

    expect(deps.logger.error).toHaveBeenCalledWith(
      'Startup failed during Redis connection: Redis connection timed out after 5000ms',
      expect.any(StepTimeoutError),
    );
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not time out a step that finishes just inside the bound', async () => {
    vi.useFakeTimers();
    const { deps } = startupDeps({ connectDatabase: () => delay(4_999), stepTimeoutMs: 5_000 });

    const starting = startServer(deps);
    await vi.advanceTimersByTimeAsync(4_999);
    vi.useRealTimers();
    await starting;

    expect(deps.exit).not.toHaveBeenCalled();
  });

  it('refuses to start on a failed migration and lists it', async () => {
    const { deps, calls } = startupDeps({
      readMigrations: async () => [
        { migration_name: '0001_init', finished_at: new Date(), rolled_back_at: null },
        { migration_name: '0002_add_fees', finished_at: null, rolled_back_at: null },
      ],
    });

    await startServer(deps);

    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Startup failed during migration check: Database has failed migration\(s\): 0002_add_fees\./),
      expect.objectContaining({ name: 'FailedMigrationError', migrations: ['0002_add_fees'] }),
    );
    expect(calls).not.toContain('listen');
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('treats a rolled-back migration as resolved', async () => {
    const { deps } = startupDeps({
      readMigrations: async () => [
        { migration_name: '0002_add_fees', finished_at: null, rolled_back_at: new Date() },
      ],
    });

    await startServer(deps);

    expect(deps.exit).not.toHaveBeenCalled();
  });

  it('warns and continues when there is no migration history (schema pushed, not migrated)', async () => {
    const { deps } = startupDeps({
      readMigrations: async () => {
        throw new Error('relation "_prisma_migrations" does not exist');
      },
    });

    const server = await startServer(deps);

    expect(server).toBeDefined();
    expect(deps.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('skipping the migration check: relation "_prisma_migrations" does not exist'),
    );
    expect(deps.exit).not.toHaveBeenCalled();
  });

  it('reports a port already in use as a listen failure', async () => {
    const taken = await listeningServer();
    openServers.push(taken);
    const { port } = taken.address() as AddressInfo;
    const { deps } = startupDeps({
      port,
      listen: (listenPort) =>
        new Promise((resolve, reject) => {
          const server = createServer();
          server.once('error', reject);
          server.listen(listenPort, '127.0.0.1', () => resolve(server));
        }),
    });

    await startServer(deps);

    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^Startup failed during HTTP listen on port ${port}: .*EADDRINUSE`)),
      expect.anything(),
    );
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('still exits 1 when the cleanup after a failed startup fails too', async () => {
    const { deps } = startupDeps({
      startWorkers: async () => {
        throw new Error('worker registry unavailable');
      },
      cleanupAfterFailedStartup: async () => {
        throw new Error('redis already gone');
      },
    });

    await startServer(deps);

    expect(deps.logger.warn).toHaveBeenCalledWith(
      'Cleanup after failed startup did not complete: redis already gone',
    );
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

function shutdownDeps(server: Server, overrides: Partial<ShutdownDeps> = {}) {
  const calls: string[] = [];
  const deps: ShutdownDeps = {
    logger: logger(),
    exit: vi.fn(),
    server,
    notifyClients: vi.fn(() => void calls.push('notifyClients')),
    stopWorkers: vi.fn(() => void calls.push('stopWorkers')),
    stopHealthProbes: vi.fn(() => void calls.push('stopHealthProbes')),
    waitForIndexerDrain: vi.fn(async () => void calls.push('waitForIndexerDrain')),
    disconnectRedis: vi.fn(async () => void calls.push('disconnectRedis')),
    disconnectDatabase: vi.fn(async () => void calls.push('disconnectDatabase')),
    drainPgPool: vi.fn(async () => void calls.push('drainPgPool')),
    timeoutMs: 2_000,
    ...overrides,
  };
  return { deps, calls };
}

describe('graceful shutdown (#1722)', () => {
  it('lets an in-flight request finish before disconnecting dependencies and exiting 0', async () => {
    const server = await listeningServer(300);
    const { deps, calls } = shutdownDeps(server, {
      stopWorkers: vi.fn(() => {
        calls.push(`stopWorkers(listening=${server.listening})`);
      }),
    });

    const inFlight = get(server, '/slow');
    await delay(50); // the request is now being handled
    const shutdown = createShutdown(deps)('SIGTERM');

    await expect(inFlight).resolves.toEqual({ status: 200, body: 'done' });
    await shutdown;

    expect(calls).toEqual([
      'notifyClients',
      'stopWorkers(listening=false)',
      'stopHealthProbes',
      'waitForIndexerDrain',
      'disconnectRedis',
      'disconnectDatabase',
      'drainPgPool',
    ]);
    expect(deps.logger.info).toHaveBeenCalledWith('Received SIGTERM. Shutting down gracefully...');
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('refuses new connections once shutdown has started', async () => {
    const server = await listeningServer(300);
    const { deps } = shutdownDeps(server);
    const inFlight = get(server, '/slow');
    await delay(50);

    const shutdown = createShutdown(deps)('SIGTERM');
    await expect(get(server, '/')).rejects.toThrow(/ECONNREFUSED/);

    await inFlight;
    await shutdown;
  });

  it('runs one shutdown for repeated signals', async () => {
    const server = await listeningServer();
    const { deps } = shutdownDeps(server);
    const shutdown = createShutdown(deps);

    const first = shutdown('SIGTERM');
    const second = shutdown('SIGINT');

    expect(second).toBe(first);
    await first;
    expect(deps.disconnectDatabase).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'Received SIGINT while already shutting down; waiting for the current shutdown.',
    );
  });

  it('cuts off a request that outlives the drain timeout and exits 1', async () => {
    const server = await listeningServer();
    const { deps } = shutdownDeps(server, { timeoutMs: 200 });
    const stuck = get(server, '/stuck').catch((error: Error) => error);
    await delay(50);

    await createShutdown(deps)('SIGTERM');

    expect(await stuck).toBeInstanceOf(Error); // socket hang up
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'Shutdown step "close HTTP server" failed: HTTP drain timed out after 200ms',
      expect.any(StepTimeoutError),
    );
    expect(deps.disconnectDatabase).toHaveBeenCalled();
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('exits 1 when the indexer does not drain in time, after still closing everything', async () => {
    const server = await listeningServer();
    const { deps, calls } = shutdownDeps(server, { timeoutMs: 100, waitForIndexerDrain: hang });

    await createShutdown(deps)('SIGTERM');

    expect(deps.logger.warn).toHaveBeenCalledWith(
      'Shutdown step "drain indexer" failed: Indexer drain timed out after 100ms',
      expect.any(StepTimeoutError),
    );
    expect(calls).toEqual(expect.arrayContaining(['disconnectRedis', 'disconnectDatabase', 'drainPgPool']));
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('keeps going and exits 1 when a disconnect fails', async () => {
    const server = await listeningServer();
    const { deps, calls } = shutdownDeps(server, {
      disconnectRedis: vi.fn(async () => {
        throw new Error('Connection is closed.');
      }),
    });

    await createShutdown(deps)('SIGINT');

    expect(deps.logger.warn).toHaveBeenCalledWith(
      'Shutdown step "disconnect Redis" failed: Connection is closed.',
      expect.any(Error),
    );
    expect(calls).toContain('disconnectDatabase');
    expect(calls).toContain('drainPgPool');
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('passes its timeout to the pg pool drain', async () => {
    const server = await listeningServer();
    const { deps } = shutdownDeps(server, { timeoutMs: 1_234 });

    await createShutdown(deps)('SIGTERM');

    expect(deps.drainPgPool).toHaveBeenCalledWith(1_234);
  });
});

describe('lifecycle helpers', () => {
  it('closeHttpServer resolves for a server that is already closed', async () => {
    const server = await listeningServer();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await expect(closeHttpServer(server, 100)).resolves.toBeUndefined();
  });

  it('withTimeout passes a result through and clears its timer', async () => {
    vi.useFakeTimers();
    await expect(withTimeout('step', 1_000, async () => 42)).resolves.toBe(42);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('failedMigrations ignores finished and rolled-back rows', () => {
    expect(
      failedMigrations([
        { migration_name: 'a', finished_at: '2026-01-01', rolled_back_at: null },
        { migration_name: 'b', finished_at: null, rolled_back_at: '2026-01-02' },
        { migration_name: 'c', finished_at: null, rolled_back_at: null },
      ]),
    ).toEqual(['c']);
  });
});

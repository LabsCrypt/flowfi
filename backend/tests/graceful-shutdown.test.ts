/**
 * Issue #1999: graceful shutdown must await the HTTP server close, stop every
 * periodic source of work, drain all workers and still release resources.
 */
import type { Server } from 'node:http';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { closeHttpServer, gracefulShutdown, type ShutdownDeps } from '../src/lib/shutdown.js';

function mockServer() {
  let callback: ((err?: Error) => void) | undefined;
  const server = {
    close: vi.fn((cb: (err?: Error) => void) => {
      callback = cb;
    }),
    closeIdleConnections: vi.fn(),
  } as unknown as Server;
  return { server, finish: (err?: Error) => callback?.(err) };
}

function immediateServer(): Server {
  return {
    close: vi.fn((cb?: (err?: Error) => void) => cb?.()),
    closeIdleConnections: vi.fn(),
  } as unknown as Server;
}

function makeDeps(overrides: Partial<ShutdownDeps> = {}): ShutdownDeps & { events: string[] } {
  const events: string[] = [];
  const deps: ShutdownDeps & { events: string[] } = {
    events,
    server: immediateServer(),
    notifyReconnect: () => events.push('notify'),
    closeSseClients: () => events.push('close-sse'),
    stopWorkers: () => events.push('stop-workers'),
    drainWorkers: async () => {
      events.push('drain-workers');
    },
    stopCacheSweep: () => events.push('stop-sweep'),
    stopHealthProbes: () => events.push('stop-probes'),
    disconnectRedis: async () => {
      events.push('redis');
    },
    disconnectDatabase: async () => {
      events.push('database');
    },
    drainPgPool: async () => {
      events.push('pg');
    },
    ...overrides,
  };
  return deps;
}

describe('closeHttpServer', () => {
  it('closes idle connections and only resolves when the callback fires', async () => {
    const { server, finish } = mockServer();
    let resolved = false;
    const closing = closeHttpServer(server).then(() => {
      resolved = true;
    });

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(resolved).toBe(false);

    finish();
    await closing;
    expect(resolved).toBe(true);
  });

  it('propagates a close error', async () => {
    const { server, finish } = mockServer();
    const closing = closeHttpServer(server);
    finish(new Error('not running'));
    await expect(closing).rejects.toThrow('not running');
  });
});

describe('gracefulShutdown (#1999)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs every step in order and returns a zero exit code on success', async () => {
    const deps = makeDeps();
    const code = await gracefulShutdown('SIGTERM', deps);

    expect(code).toBe(0);
    expect(deps.events).toEqual([
      'notify',
      'close-sse',
      'stop-workers',
      'stop-sweep',
      'stop-probes',
      'drain-workers',
      'redis',
      'database',
      'pg',
    ]);
  });

  it('awaits the server close before cancelling timers or draining workers', async () => {
    let finishClose: () => void = () => undefined;
    const server = mockServer().server;
    vi.mocked(server.close).mockImplementation(((cb: (err?: Error) => void) => {
      finishClose = () => cb();
      return server;
    }) as Server['close']);
    const deps = makeDeps({ server });

    const shuttingDown = gracefulShutdown('SIGINT', deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.events).toEqual(['notify', 'close-sse']);
    finishClose();

    await shuttingDown;
    expect(deps.events).toContain('drain-workers');
    expect(deps.events.indexOf('close-sse')).toBeLessThan(
      deps.events.indexOf('drain-workers'),
    );
  });

  it('bounds a hung server close but still tears down resources', async () => {
    const deps = makeDeps({
      server: {
        close: vi.fn(),
        closeIdleConnections: vi.fn(),
      } as unknown as Server,
      timeoutMs: 10,
    });

    const code = await gracefulShutdown('SIGTERM', deps);

    expect(code).toBe(1);
    expect(deps.events).toContain('drain-workers');
    expect(deps.events).toContain('database');
    expect(deps.events).toContain('pg');
  });

  it('reports a failed drain with exit code 1 without skipping disconnect steps', async () => {
    const deps = makeDeps({
      drainWorkers: async () => {
        throw new Error('drain failed');
      },
    });

    const code = await gracefulShutdown('SIGTERM', deps);

    expect(code).toBe(1);
    expect(deps.events).toEqual(expect.arrayContaining(['redis', 'database', 'pg']));
  });
});

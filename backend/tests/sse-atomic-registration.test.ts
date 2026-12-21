/**
 * Issue #2000: the subscribe controller used to check capacity before an
 * `await` and register afterwards, so a burst could exceed every cap, and a
 * response that died during the await leaked into the client map. Registration
 * is now a single synchronous operation inside SSEService.
 */
import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';

vi.mock('../src/lib/redis.js', () => ({
  isRedisAvailable: vi.fn(() => false),
  getPublisher: vi.fn(() => null),
  getSubscriber: vi.fn(() => null),
  cache: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
  connectRedis: vi.fn(),
  disconnectRedis: vi.fn(),
}));

import { SSEService } from '../src/services/sse.service.js';

interface MockResponse extends Response {
  emitter: EventEmitter;
  destroyed: boolean;
}

function mockResponse(): MockResponse {
  const emitter = new EventEmitter();
  const res = {
    emitter,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    socket: { writableLength: 0 },
    write: vi.fn(() => true),
    once: emitter.once.bind(emitter),
    on: emitter.on.bind(emitter),
    end: vi.fn(),
  };
  return res as unknown as MockResponse;
}

describe('SSE atomic client registration (#2000)', () => {
  let service: SSEService;

  beforeEach(() => {
    service = new SSEService();
  });

  afterEach(() => {
    service.stopHeartbeat();
    delete process.env.MAX_SSE_CONNECTIONS;
  });

  it('does not exceed the global cap when every request checked capacity first', () => {
    process.env.MAX_SSE_CONNECTIONS = '3';
    service = new SSEService();
    const responses = Array.from({ length: 6 }, () => mockResponse());

    // Reproduce the old TOCTOU window: all of them observe a free slot.
    for (let i = 0; i < responses.length; i += 1) {
      expect(service.checkCapacity(`10.0.0.${i}`).allowed).toBe(true);
    }
    const results = responses.map((res, i) =>
      service.addClient(`c${i}`, res, [], `10.0.0.${i}`),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(3);
    expect(results.filter((r) => !r.allowed)).toHaveLength(3);
    expect(service.getClientCount()).toBe(3);
  });

  it('rejects a response that died before registration instead of leaking it', () => {
    const dead = mockResponse();
    dead.destroyed = true;

    const result = service.addClient('dead', dead, [], '10.1.0.1');

    expect(result.allowed).toBe(false);
    expect(service.getClientCount()).toBe(0);
    expect(service.isHeartbeatRunning()).toBe(false);
  });

  it('reclaims slots held by dead clients when capacity is full', () => {
    process.env.MAX_SSE_CONNECTIONS = '2';
    service = new SSEService();
    const first = mockResponse();
    const second = mockResponse();
    service.addClient('c0', first, [], '10.2.0.1');
    service.addClient('c1', second, [], '10.2.0.2');

    first.destroyed = true; // socket vanished without a close event
    const replacement = mockResponse();
    const result = service.addClient('c2', replacement, [], '10.2.0.3');

    expect(result.allowed).toBe(true);
    expect(service.getClientCount()).toBe(2);
    expect(first.end).toHaveBeenCalledTimes(1);
  });

  it('reclaims dead clients even when the capacity check that triggered it was per-IP', () => {
    const dead = mockResponse();
    for (let i = 0; i < 5; i += 1) {
      service.addClient(`c${i}`, i === 0 ? dead : mockResponse(), [], '10.3.0.1');
    }
    dead.writableEnded = true;

    expect(service.pruneDeadClients()).toBe(1);
    expect(service.getClientCount()).toBe(4);
    expect(service.checkCapacity('10.3.0.1').allowed).toBe(true);
  });

  it('enforces the per-IP cap atomically across a burst', () => {
    const results = Array.from({ length: 8 }, (_, i) =>
      service.addClient(`c${i}`, mockResponse(), [], '10.4.0.1'),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(service.getClientCount()).toBe(5);
  });

  it('enforces the per-user cap atomically across IPs', () => {
    const results = Array.from({ length: 12 }, (_, i) =>
      service.addClient(
        `c${i}`,
        mockResponse(),
        [],
        `10.5.${i}.1`,
        'GUSER',
      ),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(service.getUserConnectionCount('GUSER')).toBe(10);
  });

  it('closes and removes every client on shutdown', () => {
    const a = mockResponse();
    const b = mockResponse();
    service.addClient('a', a, [], '10.6.0.1');
    service.addClient('b', b, [], '10.6.0.2');

    service.closeAllClients();

    expect(a.end).toHaveBeenCalledTimes(1);
    expect(b.end).toHaveBeenCalledTimes(1);
    expect(service.getClientCount()).toBe(0);
    expect(service.isHeartbeatRunning()).toBe(false);
  });

  it('frees a slot when the controller cleans up a failed header write', () => {
    const res = mockResponse();
    service.addClient('c0', res, [], '10.7.0.1');

    service.closeClient('c0', 'head-write-failure');

    expect(service.getClientCount()).toBe(0);
    expect(service.checkCapacity('10.7.0.1').allowed).toBe(true);
  });
});

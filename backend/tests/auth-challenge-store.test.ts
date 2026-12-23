/**
 * Challenge storage for wallet sign-in (#1991).
 *
 * Challenges must be shared through Redis when it is available (so any
 * instance can verify a challenge another one issued) and bounded in memory
 * when it is not. issueChallenge must report the exact expiresAt it stored.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import type { Request, Response } from 'express';

const redisState = vi.hoisted(() => ({
  available: false,
  store: new Map<string, string>(),
  client: {
    set: vi.fn(),
    get: vi.fn(),
    del: vi.fn(),
  },
}));

vi.mock('../src/lib/redis.js', () => ({
  isRedisAvailable: () => redisState.available,
  getRedisClient: () => (redisState.available ? redisState.client : null),
}));

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status: vi.fn(function (this: typeof res, code: number) {
      this.statusCode = code;
      return this;
    }),
    json: vi.fn(function (this: typeof res, body: unknown) {
      this.body = body;
      return this;
    }),
  };
  return res;
}

function reqWith(body: unknown): Request {
  return { body } as Request;
}

async function loadAuth() {
  vi.resetModules();
  return import('../src/middleware/auth.js');
}

describe('auth challenge store (#1991)', () => {
  beforeEach(() => {
    redisState.available = false;
    redisState.store.clear();
    redisState.client.set.mockReset().mockImplementation(async (key: string, value: string) => {
      redisState.store.set(key, value);
      return 'OK';
    });
    redisState.client.get.mockReset().mockImplementation(async (key: string) => redisState.store.get(key) ?? null);
    redisState.client.del.mockReset().mockImplementation(async (key: string) => {
      redisState.store.delete(key);
      return 1;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('returns exactly the expiresAt that was stored', async () => {
    const auth = await loadAuth();
    auth.__authChallengeTestUtils.challenges.clear();
    const publicKey = StellarSdk.Keypair.random().publicKey();

    // Advance the clock on every read: before the fix, the stored value and
    // the response came from two separate Date.now() calls and diverged.
    let now = 1_700_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (now += 7));

    const res = mockRes();
    await auth.issueChallenge(reqWith({ publicKey }), res as unknown as Response);
    spy.mockRestore();

    const body = res.body as { nonce: string; expiresAt: number };
    const stored = auth.__authChallengeTestUtils.challenges.get(publicKey);
    expect(stored).toEqual({ nonce: body.nonce, expiresAt: body.expiresAt });
  });

  it('stores challenges in Redis with a 60s TTL when Redis is available', async () => {
    redisState.available = true;
    const auth = await loadAuth();
    auth.__authChallengeTestUtils.challenges.clear();
    const publicKey = StellarSdk.Keypair.random().publicKey();

    const res = mockRes();
    await auth.issueChallenge(reqWith({ publicKey }), res as unknown as Response);
    const body = res.body as { nonce: string; expiresAt: number };

    expect(redisState.client.set).toHaveBeenCalledWith(
      `auth:challenge:${publicKey}`,
      JSON.stringify({ nonce: body.nonce, expiresAt: body.expiresAt }),
      'EX',
      60,
    );
    // Not duplicated in process memory.
    expect(auth.__authChallengeTestUtils.challenges.has(publicKey)).toBe(false);
  });

  it('lets a second instance read a challenge issued by the first via Redis', async () => {
    redisState.available = true;
    const instanceA = await loadAuth();
    const publicKey = StellarSdk.Keypair.random().publicKey();
    const res = mockRes();
    await instanceA.issueChallenge(reqWith({ publicKey }), res as unknown as Response);
    const body = res.body as { nonce: string; expiresAt: number };

    // A fresh module instance has its own empty in-memory Map, like a
    // separate backend process.
    const instanceB = await loadAuth();
    expect(instanceB.__authChallengeTestUtils.challenges.size).toBe(0);
    await expect(instanceB.__authChallengeTestUtils.loadChallenge(publicKey)).resolves.toEqual({
      nonce: body.nonce,
      expiresAt: body.expiresAt,
    });
  });

  it('falls back to memory when the Redis write fails', async () => {
    redisState.available = true;
    redisState.client.set.mockRejectedValue(new Error('connection lost'));
    const auth = await loadAuth();
    auth.__authChallengeTestUtils.challenges.clear();
    const publicKey = StellarSdk.Keypair.random().publicKey();

    const res = mockRes();
    await auth.issueChallenge(reqWith({ publicKey }), res as unknown as Response);

    expect(res.statusCode).toBe(200);
    expect(auth.__authChallengeTestUtils.challenges.has(publicKey)).toBe(true);
  });

  it('caps the in-memory store when Redis is unavailable', async () => {
    vi.stubEnv('AUTH_CHALLENGE_MAX_ENTRIES', '5');
    const auth = await loadAuth();
    auth.__authChallengeTestUtils.challenges.clear();

    const keys = Array.from({ length: 12 }, () => StellarSdk.Keypair.random().publicKey());
    for (const publicKey of keys) {
      await auth.issueChallenge(reqWith({ publicKey }), mockRes() as unknown as Response);
    }

    const { challenges } = auth.__authChallengeTestUtils;
    expect(challenges.size).toBe(5);
    // The oldest entries are the ones evicted.
    expect([...challenges.keys()]).toEqual(keys.slice(-5));
  });

  it('evicts expired entries before live ones when the cap is reached', async () => {
    vi.stubEnv('AUTH_CHALLENGE_MAX_ENTRIES', '2');
    const auth = await loadAuth();
    const { challenges } = auth.__authChallengeTestUtils;
    challenges.clear();

    const expired = StellarSdk.Keypair.random().publicKey();
    const live = StellarSdk.Keypair.random().publicKey();
    challenges.set(expired, { nonce: 'a', expiresAt: Date.now() - 1 });
    challenges.set(live, { nonce: 'b', expiresAt: Date.now() + 60_000 });

    const fresh = StellarSdk.Keypair.random().publicKey();
    await auth.issueChallenge(reqWith({ publicKey: fresh }), mockRes() as unknown as Response);

    expect(challenges.has(expired)).toBe(false);
    expect(challenges.has(live)).toBe(true);
    expect(challenges.has(fresh)).toBe(true);
  });

  it('rejects a non-string publicKey with 400', async () => {
    const auth = await loadAuth();
    const res = mockRes();
    await auth.issueChallenge(reqWith({ publicKey: ['G'] }), res as unknown as Response);
    expect(res.statusCode).toBe(400);
  });

  it('rejects non-string verify fields with 400', async () => {
    const auth = await loadAuth();
    const res = mockRes();
    await auth.verifyChallenge(
      reqWith({ publicKey: { a: 1 }, signedTransaction: 'x' }),
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(400);
  });
});

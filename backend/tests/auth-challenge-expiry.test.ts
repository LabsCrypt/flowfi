import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import * as StellarSdk from '@stellar/stellar-sdk';
import app from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import {
  __authChallengeTestUtils,
  CHALLENGE_TTL_MS,
  isChallengeExpired,
  verifyJwt,
} from '../src/middleware/auth.js';

/**
 * Expired and replayed authentication challenges (#1728). Signatures are real
 * (no Keypair.verify mock): each test signs the challenge transaction with the
 * wallet's key for the network the server checks against (Testnet here).
 */

// Mocking prisma for any downstream dependency
vi.mock('../src/lib/prisma.js', () => ({
  withReplicaFallback: (query: (client: any) => unknown) => Promise.resolve(query(prisma)),
  default: {
    stream: { findMany: vi.fn(() => Promise.resolve([])) },
    streamEvent: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    $queryRaw: vi.fn(() => Promise.resolve([{ '?column?': 1n }])),
    $disconnect: vi.fn(() => Promise.resolve()),
  },
  prisma: {
    stream: { findMany: vi.fn(() => Promise.resolve([])) },
    streamEvent: {
      findMany: vi.fn(() => Promise.resolve([])),
      count: vi.fn(() => Promise.resolve(0)),
    },
    $queryRaw: vi.fn(() => Promise.resolve([{ '?column?': 1n }])),
    $disconnect: vi.fn(() => Promise.resolve()),
  },
}));

// Mock sseService so SSE subscribe endpoints resolve immediately (addClient ends the response)
vi.mock('../src/services/sse.service.js', () => ({
  sseService: {
    isShuttingDown: vi.fn(() => false),
    checkCapacity: vi.fn(() => ({ allowed: true })),
    addClient: vi.fn((_id: string, res: any, _subs: string[], _ip: string) => {
      res.end();
    }),
    removeClient: vi.fn(),
    getClientCount: vi.fn(() => 0),
    getActiveIpCount: vi.fn(() => 0),
    getPerIpPeakConnections: vi.fn(() => 0),
    getMaxConnections: vi.fn(() => 10000),
    broadcastToStream: vi.fn(),
    broadcastToUser: vi.fn(),
    initRedisSubscription: vi.fn(() => Promise.resolve()),
  },
  SSEService: vi.fn(),
}));

// Mock redis so SSE service doesn't try to connect
vi.mock('../src/lib/redis.js', () => ({
  cache: {
    get: vi.fn(() => null),
    set: vi.fn(),
    del: vi.fn(),
    getStats: vi.fn(() => ({ hits: 0, misses: 0, hitRate: 0, itemCount: 0 })),
    cleanup: vi.fn(),
  },
  isRedisAvailable: vi.fn(() => false),
  getPublisher: vi.fn(() => null),
  getSubscriber: vi.fn(() => null),
  connectRedis: vi.fn(() => Promise.resolve()),
  disconnectRedis: vi.fn(() => Promise.resolve()),
}));


const { challenges, sweepExpiredChallenges } = __authChallengeTestUtils;

/** A transaction from `keypair` carrying `nonce` in a manage_data op, signed for `network`. */
function signChallenge(
  keypair: StellarSdk.Keypair,
  nonce: string,
  network: string = StellarSdk.Networks.TESTNET,
): string {
  const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(keypair.publicKey(), '0'), {
    fee: '100',
    networkPassphrase: network,
  })
    .addOperation(StellarSdk.Operation.manageData({ name: 'auth', value: Buffer.from(nonce, 'hex') }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  return tx.toXDR();
}

async function issue(keypair: StellarSdk.Keypair) {
  const res = await request(app).post('/v1/auth/challenge').send({ publicKey: keypair.publicKey() });
  expect(res.status).toBe(200);
  return res.body as { nonce: string; expiresAt: number };
}

const verify = (keypair: StellarSdk.Keypair, signedTransaction: string) =>
  request(app).post('/v1/auth/verify').send({ publicKey: keypair.publicKey(), signedTransaction });

const NOW = 1_800_000_000_000;

describe('authentication challenge expiry and replay (#1728)', () => {
  beforeEach(() => {
    challenges.clear();
    // Only Date is faked: supertest needs real timers for its sockets.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    challenges.clear();
  });

  it('reports the expiry it enforces: issue time plus the TTL', async () => {
    const keypair = StellarSdk.Keypair.random();

    const { expiresAt } = await issue(keypair);

    expect(expiresAt).toBe(NOW + CHALLENGE_TTL_MS);
    expect(challenges.get(keypair.publicKey())?.expiresAt).toBe(expiresAt);
  });

  it('accepts a signed challenge one millisecond before it expires', async () => {
    const keypair = StellarSdk.Keypair.random();
    const { nonce } = await issue(keypair);

    vi.setSystemTime(NOW + CHALLENGE_TTL_MS - 1);
    const res = await verify(keypair, signChallenge(keypair, nonce));

    expect(res.status).toBe(200);
    expect(verifyJwt(res.body.token)?.publicKey).toBe(keypair.publicKey());
  });

  it.each([
    ['at the moment it expires', 0],
    ['one millisecond after', 1],
    ['long after', 10 * 60_000],
  ])('rejects a correctly signed challenge %s, and forgets it', async (_label, lateBy) => {
    const keypair = StellarSdk.Keypair.random();
    const { nonce } = await issue(keypair);

    vi.setSystemTime(NOW + CHALLENGE_TTL_MS + lateBy);
    const res = await verify(keypair, signChallenge(keypair, nonce));

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Challenge expired or not found', requestId: expect.any(String) },
    });
    expect(res.body.token).toBeUndefined();
    expect(challenges.has(keypair.publicKey())).toBe(false);
  });

  it('rejects a replay of a transaction that already earned a token', async () => {
    const keypair = StellarSdk.Keypair.random();
    const { nonce } = await issue(keypair);
    const signed = signChallenge(keypair, nonce);

    const first = await verify(keypair, signed);
    const replay = await verify(keypair, signed);

    expect(first.status).toBe(200);
    expect(replay.status).toBe(401);
    expect(replay.body.error.message).toBe('Challenge expired or not found');
  });

  it('rejects the old nonce once a new challenge was issued, and accepts the new one', async () => {
    const keypair = StellarSdk.Keypair.random();
    const { nonce: oldNonce } = await issue(keypair);
    const { nonce: newNonce } = await issue(keypair);

    const stale = await verify(keypair, signChallenge(keypair, oldNonce));
    expect(stale.status).toBe(401);
    expect(stale.body.error.message).toBe('Invalid challenge nonce in transaction');

    const fresh = await verify(keypair, signChallenge(keypair, newNonce));
    expect(fresh.status).toBe(200);
  });

  it("does not let one wallet's challenge authenticate another", async () => {
    const victim = StellarSdk.Keypair.random();
    const attacker = StellarSdk.Keypair.random();
    const { nonce } = await issue(victim);

    // The attacker signs the victim's nonce with their own key...
    const res = await verify(victim, signChallenge(attacker, nonce));

    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Transaction source does not match publicKey');
    // ...and the victim's challenge is still there for the victim to use.
    expect(challenges.has(victim.publicKey())).toBe(true);
  });

  it('rejects a challenge signed for another network', async () => {
    const keypair = StellarSdk.Keypair.random();
    const { nonce } = await issue(keypair);

    const res = await verify(keypair, signChallenge(keypair, nonce, StellarSdk.Networks.PUBLIC));

    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Invalid signature');
  });

  it('rejects malformed XDR with the documented error and keeps the challenge', async () => {
    const keypair = StellarSdk.Keypair.random();
    await issue(keypair);

    const res = await verify(keypair, 'not-xdr');

    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Invalid signed transaction');
    expect(challenges.has(keypair.publicKey())).toBe(true);
  });

  it('sweeps and verifies with the same boundary', () => {
    const atBoundary = { nonce: 'a', expiresAt: NOW };
    const justInside = { nonce: 'b', expiresAt: NOW + 1 };
    challenges.set('GATBOUNDARY', atBoundary);
    challenges.set('GJUSTINSIDE', justInside);

    expect(isChallengeExpired(atBoundary, NOW)).toBe(true);
    expect(isChallengeExpired(justInside, NOW)).toBe(false);
    expect(sweepExpiredChallenges(NOW)).toBe(1);
    expect([...challenges.keys()]).toEqual(['GJUSTINSIDE']);
  });

  it('keeps the prisma mock untouched (no database access during auth)', () => {
    expect(vi.mocked(prisma.stream.findMany)).not.toHaveBeenCalled();
  });
});

import type { Request, Response, NextFunction } from 'express';
import * as crypto from 'crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import type { AuthenticatedRequest } from '../types/auth.types.js';
import logger, { auditLog } from '../logger.js';
import { sendApiError } from '../lib/api-error.js';
import { getRedisClient, isRedisAvailable } from '../lib/redis.js';

const isProduction = process.env.NODE_ENV === 'production';
const rawJwtSecret = process.env.JWT_SECRET;

let JWT_SECRET: string;

if (isProduction) {
  if (!rawJwtSecret) {
    throw new Error('JWT_SECRET environment variable is required in production');
  }
  if (Buffer.from(rawJwtSecret).length < 32) {
    throw new Error('JWT_SECRET must be at least 32 bytes long in production');
  }
  JWT_SECRET = rawJwtSecret;
} else {
  if (!rawJwtSecret) {
    logger.warn('[Auth] JWT_SECRET not set — using random secret; tokens will NOT survive server restart');
    JWT_SECRET = crypto.randomBytes(32).toString('hex');
  } else {
    if (Buffer.from(rawJwtSecret).length < 32) {
      logger.warn('[Auth] JWT_SECRET is less than 32 bytes long; consider using a stronger secret');
    }
    JWT_SECRET = rawJwtSecret;
  }
}

const JWT_EXPIRY_SECONDS = 3600; // 1 hour max per spec

const JWT_ISSUER = process.env.JWT_ISSUER || 'flowfi-api';
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'flowfi-api';

const STELLAR_NETWORK =
  process.env.STELLAR_NETWORK === 'mainnet'
    ? StellarSdk.Networks.PUBLIC
    : StellarSdk.Networks.TESTNET;

// ─── Challenge store ────────────────────────────────────────────────────────
//
// Challenges live in Redis when it is available so that a challenge issued by
// one backend instance can be verified by another (#1991). When Redis is not
// configured or unreachable they fall back to a process-local Map that is
// capped in size, so a flood of POST /v1/auth/challenge cannot grow memory
// without bound between sweeps.

type StoredChallenge = { nonce: string; expiresAt: number };

/** How long a client has to sign and return a challenge. */
export const CHALLENGE_TTL_MS = 60_000; // 60s to sign
const CHALLENGE_TTL_SECONDS = CHALLENGE_TTL_MS / 1000;
const CHALLENGE_KEY_PREFIX = 'auth:challenge:';
const DEFAULT_MAX_IN_MEMORY_CHALLENGES = 10_000;

/**
 * A challenge is usable until, but not at, its `expiresAt` (milliseconds).
 * The same rule decides the sweep and the verify check, so a challenge the
 * sweep would keep is never refused, and vice versa (#1728).
 */
export const isChallengeExpired = (challenge: { expiresAt: number }, now = Date.now()): boolean =>
  now >= challenge.expiresAt;

function resolveMaxInMemoryChallenges(): number {
  const parsed = Number(process.env.AUTH_CHALLENGE_MAX_ENTRIES);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_IN_MEMORY_CHALLENGES;
}

// In-memory fallback store: publicKey -> { nonce, expiresAt }
const challenges = new Map<string, StoredChallenge>();
const DEFAULT_CHALLENGE_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
let challengeSweepTimer: NodeJS.Timeout | undefined;

function resolveChallengeSweepIntervalMs(): number {
  const raw = process.env.AUTH_CHALLENGE_SWEEP_INTERVAL_MS;
  if (!raw) return DEFAULT_CHALLENGE_SWEEP_INTERVAL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CHALLENGE_SWEEP_INTERVAL_MS;
}

export function sweepExpiredChallenges(now = Date.now()): number {
  let deleted = 0;
  for (const [publicKey, challenge] of challenges.entries()) {
    if (isChallengeExpired(challenge, now)) {
      challenges.delete(publicKey);
      deleted += 1;
    }
  }
  return deleted;
}

export function startChallengeSweep(intervalMs = resolveChallengeSweepIntervalMs()): void {
  if (challengeSweepTimer) return;
  challengeSweepTimer = setInterval(() => {
    sweepExpiredChallenges();
  }, intervalMs);
  challengeSweepTimer.unref?.();
}

/**
 * Inserts into the in-memory store while keeping it at or below its cap.
 * Expired entries go first; if the store is still full, the oldest-inserted
 * entries are evicted (Map iteration order is insertion order).
 */
function setInMemoryChallenge(publicKey: string, challenge: StoredChallenge): void {
  // Re-insert so the entry moves to the end of the insertion order.
  challenges.delete(publicKey);
  const max = resolveMaxInMemoryChallenges();
  if (challenges.size >= max) {
    sweepExpiredChallenges();
  }
  while (challenges.size >= max) {
    const oldest = challenges.keys().next().value;
    if (oldest === undefined) break;
    challenges.delete(oldest);
  }
  challenges.set(publicKey, challenge);
}

function redisForChallenges() {
  return isRedisAvailable() ? getRedisClient() : null;
}

async function storeChallenge(publicKey: string, challenge: StoredChallenge): Promise<void> {
  const redis = redisForChallenges();
  if (redis) {
    try {
      await redis.set(
        `${CHALLENGE_KEY_PREFIX}${publicKey}`,
        JSON.stringify(challenge),
        'EX',
        CHALLENGE_TTL_SECONDS,
      );
      return;
    } catch (err) {
      logger.warn('[Auth] Redis challenge write failed; falling back to memory', err);
    }
  }
  setInMemoryChallenge(publicKey, challenge);
}

function parseStoredChallenge(raw: string | null): StoredChallenge | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredChallenge>;
    if (typeof parsed.nonce === 'string' && typeof parsed.expiresAt === 'number') {
      return { nonce: parsed.nonce, expiresAt: parsed.expiresAt };
    }
  } catch {
    // fall through
  }
  return null;
}

async function loadChallenge(publicKey: string): Promise<StoredChallenge | null> {
  const redis = redisForChallenges();
  if (redis) {
    try {
      const fromRedis = parseStoredChallenge(
        await redis.get(`${CHALLENGE_KEY_PREFIX}${publicKey}`),
      );
      if (fromRedis) return fromRedis;
    } catch (err) {
      logger.warn('[Auth] Redis challenge read failed; falling back to memory', err);
    }
  }
  // Also consult memory: a challenge may have been written there while Redis
  // was briefly unavailable.
  return challenges.get(publicKey) ?? null;
}

async function deleteChallenge(publicKey: string): Promise<void> {
  challenges.delete(publicKey);
  const redis = redisForChallenges();
  if (redis) {
    try {
      await redis.del(`${CHALLENGE_KEY_PREFIX}${publicKey}`);
    } catch (err) {
      logger.warn('[Auth] Redis challenge delete failed', err);
    }
  }
}

export function stopChallengeSweep(): void {
  if (!challengeSweepTimer) return;
  clearInterval(challengeSweepTimer);
  challengeSweepTimer = undefined;
}

startChallengeSweep();

// ─── Minimal JWT (no external dep) ──────────────────────────────────────────

function b64url(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf) : buf;
  return b.toString('base64url');
}

export function signJwt(payload: object): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${b64url(sig)}`;
}

export function verifyJwt(token: string): { publicKey: string } | null {
  try {
    const [header, body, sig] = token.split('.');
    if (!header || !body || !sig) return null;

    // Compute the expected signature and re-encode it as base64url so we can
    // compare strings directly, rather than decoding the provided signature
    // to bytes first. Decoding base64url to bytes silently discards the
    // unused trailing bits of the final character (a 32-byte digest only
    // uses 4 of the 6 bits in its last base64 character), which means a
    // tampered last character can decode to the *same* bytes as the
    // original and slip past a byte-level comparison undetected.
    const expected = crypto
      .createHmac('sha256', JWT_SECRET)
      .update(`${header}.${body}`)
      .digest();
    const expectedSig = b64url(expected);

    const providedSigBuf = Buffer.from(sig);
    const expectedSigBuf = Buffer.from(expectedSig);

    // Use timingSafeEqual to prevent timing attacks. Lengths are checked
    // first since timingSafeEqual throws on mismatched buffer lengths.
    if (
      providedSigBuf.length !== expectedSigBuf.length ||
      !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)
    ) {
      return null;
    }

    // Verify the header (#1990): only HS256 JWTs are accepted, so a token
    // that declares another algorithm (e.g. "none") is refused outright even
    // though the HMAC above already passed.
    const parsedHeader = JSON.parse(Buffer.from(header, 'base64url').toString());
    if (
      !parsedHeader ||
      typeof parsedHeader !== 'object' ||
      parsedHeader.alg !== 'HS256' ||
      parsedHeader.typ !== 'JWT'
    ) {
      return null;
    }

    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload || typeof payload !== 'object') {
      return null;
    }

    // Verify expiration: `exp` must be a finite number, not a string or other
    // type that would coerce in the comparison below.
    if (
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      payload.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }

    // The subject is the wallet address every downstream check trusts.
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      return null;
    }

    // Verify issuer and audience
    if (payload.iss !== JWT_ISSUER || payload.aud !== JWT_AUDIENCE) {
      return null;
    }

    return { publicKey: payload.sub };
  } catch {
    return null;
  }
}

// ─── Challenge / Verify handlers ────────────────────────────────────────────

export async function issueChallenge(req: Request, res: Response): Promise<void> {
  const { publicKey } = (req.body ?? {}) as { publicKey?: unknown };
  if (typeof publicKey !== 'string' || !StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    sendApiError(res, 400, 'BAD_REQUEST', 'Invalid publicKey');
    return;
  }
  const nonce = crypto.randomBytes(32).toString('hex');
  // Computed once so the response reports exactly what was stored (#1991, #1728).
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  await storeChallenge(publicKey, { nonce, expiresAt });
  res.json({ nonce, expiresAt });
}

export const __authChallengeTestUtils = {
  challenges,
  loadChallenge,
  startChallengeSweep,
  stopChallengeSweep,
  sweepExpiredChallenges,
};

export async function verifyChallenge(req: Request, res: Response): Promise<void> {
  const { publicKey, signedTransaction } = (req.body ?? {}) as {
    publicKey?: unknown;
    signedTransaction?: unknown;
  };

  if (
    typeof publicKey !== 'string' ||
    publicKey.length === 0 ||
    typeof signedTransaction !== 'string' ||
    signedTransaction.length === 0
  ) {
    sendApiError(res, 400, 'BAD_REQUEST', 'publicKey and signedTransaction required');
    return;
  }

  const challenge = await loadChallenge(publicKey);
  if (!challenge || isChallengeExpired(challenge)) {
    if (challenge) await deleteChallenge(publicKey);
    sendApiError(res, 401, 'UNAUTHORIZED', 'Challenge expired or not found');
    return;
  }

  try {
    const tx = StellarSdk.TransactionBuilder.fromXDR(
      signedTransaction,
      STELLAR_NETWORK,
    ) as StellarSdk.Transaction;

    if (tx.source !== publicKey) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Transaction source does not match publicKey');
      return;
    }

    // Verify the manage_data op contains our nonce
    const op = tx.operations[0] as StellarSdk.Operation.ManageData | undefined;
    if (!op || op.type !== 'manageData' || Buffer.from(op.value ?? new Uint8Array()).toString('hex') !== challenge.nonce) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Invalid challenge nonce in transaction');
      return;
    }

    const keypair = StellarSdk.Keypair.fromPublicKey(publicKey);
    const txHash = tx.hash();
    const valid = tx.signatures.some((s) => {
      try { return keypair.verify(txHash, s.signature); } catch { return false; }
    });

    if (!valid) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Invalid signature');
      return;
    }

    // Single use: the same signed transaction cannot be replayed for a second token.
    await deleteChallenge(publicKey);
    auditLog('auth.verify', publicKey);

    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: publicKey, iat: now, exp: now + JWT_EXPIRY_SECONDS, iss: JWT_ISSUER, aud: JWT_AUDIENCE });
    res.json({ token, expiresIn: JWT_EXPIRY_SECONDS });
  } catch (err) {
    logger.error('[Auth] verifyChallenge error:', err);
    sendApiError(res, 401, 'UNAUTHORIZED', 'Invalid signed transaction');
  }
}

// ─── Auth middleware ─────────────────────────────────────────────────────────

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Missing Bearer token');
    return;
  }
  const payload = verifyJwt(header.slice(7));
  if (!payload) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Invalid or expired token');
    return;
  }
  (req as AuthenticatedRequest).user = { publicKey: payload.publicKey };
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    const user = (req as AuthenticatedRequest).user;
    const adminKey = process.env.ADMIN_PUBLIC_KEY;
    if (!adminKey) {
      auditLog('admin.access_denied', user.publicKey, { reason: 'admin_key_unset' });
      sendApiError(res, 403, 'FORBIDDEN', 'Admin access required');
      return;
    }
    if (user.publicKey !== adminKey) {
      auditLog('admin.access_denied', user.publicKey, { reason: 'not_admin' });
      sendApiError(res, 403, 'FORBIDDEN', 'Admin access required');
      return;
    }
    auditLog('admin.access_granted', user.publicKey);
    next();
  });
}

import type { Request, Response, NextFunction } from 'express';
import * as crypto from 'crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import type { AuthenticatedRequest } from '../types/auth.types.js';
import logger, { auditLog } from '../logger.js';
import { sendApiError } from '../lib/api-error.js';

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

/** How long a client has to sign and return a challenge. */
export const CHALLENGE_TTL_MS = 60_000;

/**
 * A challenge is usable until, but not at, its `expiresAt` (milliseconds).
 * The same rule decides the sweep and the verify check, so a challenge the
 * sweep would keep is never refused, and vice versa (#1728).
 */
export const isChallengeExpired = (challenge: { expiresAt: number }, now = Date.now()): boolean =>
  now >= challenge.expiresAt;

// In-memory challenge store: publicKey -> { nonce, expiresAt }. One live
// challenge per key: issuing a new one replaces (and so invalidates) the old.
const challenges = new Map<string, { nonce: string; expiresAt: number }>();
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

    // Verify expiration
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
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

export function issueChallenge(req: Request, res: Response): void {
  const { publicKey } = req.body as { publicKey?: string };
  if (!publicKey || !StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    sendApiError(res, 400, 'BAD_REQUEST', 'Invalid publicKey');
    return;
  }
  const nonce = crypto.randomBytes(32).toString('hex');
  // One timestamp for both, so the expiry the client is told is the one enforced.
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  challenges.set(publicKey, { nonce, expiresAt });
  res.json({ nonce, expiresAt });
}

export const __authChallengeTestUtils = {
  challenges,
  startChallengeSweep,
  stopChallengeSweep,
  sweepExpiredChallenges,
};

export function verifyChallenge(req: Request, res: Response): void {
  const { publicKey, signedTransaction } = req.body as {
    publicKey?: string;
    signedTransaction?: string;
  };

  if (!publicKey || !signedTransaction) {
    sendApiError(res, 400, 'BAD_REQUEST', 'publicKey and signedTransaction required');
    return;
  }

  const challenge = challenges.get(publicKey);
  if (!challenge || isChallengeExpired(challenge)) {
    // Drop an expired challenge now rather than at the next sweep.
    if (challenge) challenges.delete(publicKey);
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
    challenges.delete(publicKey);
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

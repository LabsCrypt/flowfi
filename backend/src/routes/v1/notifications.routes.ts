import { Router, type Response } from 'express';
import { z } from 'zod';
import { notificationService } from '../../services/notification.service.js';
import { ApiError, sendApiError } from '../../lib/api-error.js';
import { requireAuth } from '../../middleware/auth.js';
import { notificationRateLimiter } from '../../middleware/rate-limiter.middleware.js';
import type { AuthenticatedRequest } from '../../types/auth.types.js';

/**
 * Notification channel routes.
 *
 * Every route here acts on a wallet's notification settings, so every route
 * requires the wallet's own session (#1855). Before this, `/link-code` took
 * `req.body.address` from the body and returned the verification code in the
 * response, so anyone could mint a code for anyone's wallet, read the code out
 * of their own HTTP response, and attach their own Telegram chat to a stranger's
 * stream notifications. `linkTelegram`, `setDiscordWebhook` and the web-push
 * endpoints trusted the body the same way.
 *
 * The address is now the authenticated one; a body that names a different
 * address is refused rather than silently ignored, so a client that sends one
 * by mistake learns about it.
 */
export const notificationsRouter = Router();

// Throttle before the auth/authorization work below runs, so a flood is cheap
// to reject (CodeQL js/missing-rate-limiting, #1931).
notificationsRouter.use(notificationRateLimiter);

// ─── Request body schemas (#1993) ───────────────────────────────────────────
//
// Every body is parsed before it reaches the service, so a missing or
// wrongly-typed field is a 400 with the reason rather than a Prisma error or a
// value of the wrong type stored in the database. `address` stays optional on
// every schema: it is never used as the target, only compared against the
// session by `claimedAddress`.

const optionalAddress = z.string().optional();
const nonEmpty = (field: string, max: number) =>
  z
    .string({ message: `${field} is required and must be a string` })
    .trim()
    .min(1, `${field} must not be empty`)
    .max(max, `${field} must be at most ${max} characters`);

export const subscribeBodySchema = z.object({
  address: optionalAddress,
  endpoint: nonEmpty('endpoint', 2048),
  keys: z.object(
    {
      p256dh: nonEmpty('keys.p256dh', 512),
      auth: nonEmpty('keys.auth', 512),
    },
    { message: 'keys is required and must be an object' },
  ),
  userAgent: z.string().max(512).optional(),
});

export const unsubscribeBodySchema = z.object({
  address: optionalAddress,
  endpoint: nonEmpty('endpoint', 2048),
});

export const telegramLinkBodySchema = z.object({
  address: optionalAddress,
  code: nonEmpty('code', 64),
  // Telegram chat ids are integers; accept them as a number or a string and
  // store the string form the schema column expects.
  chatId: z
    .union([nonEmpty('chatId', 64), z.number().int()], {
      message: 'chatId is required and must be a string or an integer',
    })
    .transform((value) => String(value)),
});

export const discordBodySchema = z.object({
  address: optionalAddress,
  webhookUrl: nonEmpty('webhookUrl', 2048),
});

/** Parses `req.body`; on failure answers 400 and returns null. */
function parseBody<T extends z.ZodTypeAny>(
  schema: T,
  body: unknown,
  res: Response,
): z.infer<T> | null {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => issue.message)
      .join('; ');
    sendApiError(res, 400, 'VALIDATION_ERROR', message, parsed.error.issues);
    return null;
  }
  return parsed.data;
}

/** Answers a service failure, keeping the status of an `ApiError`. */
function sendServiceError(res: Response, err: unknown): void {
  if (err instanceof ApiError) {
    sendApiError(res, err.statusCode, err.code, err.message);
    return;
  }
  sendApiError(res, 400, 'BAD_REQUEST', err instanceof Error ? err.message : 'Bad request');
}

function sessionAddress(req: AuthenticatedRequest): string | null {
  const address = req.user?.publicKey;
  return typeof address === 'string' && address.length > 0 ? address : null;
}

/** 401 when the session has no wallet, 403 when it names a different one. */
function claimedAddress(req: AuthenticatedRequest, res: Response): string | null {
  const session = sessionAddress(req);
  if (!session) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required');
    return null;
  }

  const claimed = req.body?.address;
  if (typeof claimed === 'string' && claimed !== session) {
    sendApiError(res, 403, 'FORBIDDEN', 'Address does not match the authenticated wallet');
    return null;
  }

  return session;
}

notificationsRouter.post('/subscribe', requireAuth, async (req, res) => {
  const address = claimedAddress(req as AuthenticatedRequest, res);
  if (!address) return;
  const body = parseBody(subscribeBodySchema, req.body, res);
  if (!body) return;
  try {
    const result = await notificationService.subscribeWebPush({
      address,
      endpoint: body.endpoint,
      keys: body.keys,
      userAgent: body.userAgent,
    });
    res.status(201).json(result);
  } catch (err) {
    sendServiceError(res, err);
  }
});

notificationsRouter.post('/unsubscribe', requireAuth, async (req, res) => {
  const address = claimedAddress(req as AuthenticatedRequest, res);
  if (!address) return;
  const body = parseBody(unsubscribeBodySchema, req.body, res);
  if (!body) return;
  try {
    await notificationService.unsubscribeWebPush(address, body.endpoint);
    res.json({ ok: true });
  } catch (err) {
    sendServiceError(res, err);
  }
});

notificationsRouter.post('/link-code', requireAuth, async (req, res) => {
  const address = claimedAddress(req as AuthenticatedRequest, res);
  if (!address) return;
  try {
    const result = await notificationService.generateLinkCode(address);
    // The code goes to the operator's own channel, never back to the caller
    // (#1855): returning it made the second factor meaningless, because the
    // same request could attach a chat it controlled.
    res.status(201).json({ address: result.address, expiresAt: result.expiresAt });
  } catch (err) {
    sendServiceError(res, err);
  }
});

notificationsRouter.post('/telegram/link', requireAuth, async (req, res) => {
  // The code must belong to the signed-in wallet (#1993): without this, a
  // code minted for one wallet could be redeemed from another session.
  const address = claimedAddress(req as AuthenticatedRequest, res);
  if (!address) return;
  const body = parseBody(telegramLinkBodySchema, req.body, res);
  if (!body) return;
  try {
    const result = await notificationService.linkTelegram(body.code, body.chatId, address);
    res.json(result);
  } catch (err) {
    sendServiceError(res, err);
  }
});

notificationsRouter.post('/discord', requireAuth, async (req, res) => {
  const address = claimedAddress(req as AuthenticatedRequest, res);
  if (!address) return;
  const body = parseBody(discordBodySchema, req.body, res);
  if (!body) return;
  try {
    const result = await notificationService.setDiscordWebhook(address, body.webhookUrl);
    res.json(result);
  } catch (err) {
    sendServiceError(res, err);
  }
});

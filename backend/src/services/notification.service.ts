import crypto from 'crypto';
import { prisma } from '../lib/prisma.js';
import logger from '../logger.js';
import { ApiError } from '../lib/api-error.js';
// eslint-disable-next-line @typescript-eslint/no-var-requires
import webpush from 'web-push';

export type StreamEventType =
  | 'STREAM_CREATED'
  | 'CLIFF_REACHED'
  | 'RUNWAY_WARNING'
  | 'TOKENS_CLAIMED';

export interface StreamEvent {
  type: StreamEventType;
  address: string;
  title: string;
  body: string;
  url?: string;
  data?: Record<string, unknown>;
}

const TELEGRAM_API = 'https://api.telegram.org';

function endpointOwnedElsewhere(): ApiError {
  return new ApiError(
    409,
    'CONFLICT',
    'This push endpoint is already registered to another wallet',
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Rejects anything that is not an https:// endpoint with both push keys. */
function assertValidPushSubscription(input: {
  endpoint: unknown;
  keys?: unknown;
}): void {
  let url: URL | null = null;
  if (typeof input.endpoint === 'string') {
    try {
      url = new URL(input.endpoint);
    } catch {
      url = null;
    }
  }
  if (!url || url.protocol !== 'https:') {
    throw new ApiError(400, 'BAD_REQUEST', 'endpoint must be a valid https:// URL');
  }

  const keys = input.keys as { p256dh?: unknown; auth?: unknown } | undefined;
  if (!keys || !isNonEmptyString(keys.p256dh) || !isNonEmptyString(keys.auth)) {
    throw new ApiError(
      400,
      'BAD_REQUEST',
      'keys.p256dh and keys.auth must be non-empty strings',
    );
  }
}

export class NotificationService {
  private vapidReady = false;

  constructor() {
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    const subject = process.env.VAPID_SUBJECT ?? 'mailto:alerts@flowfi.app';
    if (publicKey && privateKey) {
      webpush.setVapidDetails(subject, publicKey, privateKey);
      this.vapidReady = true;
    }
  }

  async subscribeWebPush(input: {
    address: string;
    endpoint: string;
    keys: { p256dh: string; auth: string };
    userAgent?: string | undefined;
  }) {
    assertValidPushSubscription(input);

    const fields = {
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: input.userAgent ?? null,
    };

    // An endpoint is globally unique, so it can belong to one wallet only.
    // Upserting on `endpoint` alone used to rewrite `address`, which let any
    // authenticated wallet that learned a victim's endpoint take over (and
    // silence) the victim's push notifications (#1992). The existing record is
    // now only updated when it already belongs to the caller.
    const existing = await prisma.pushSubscription.findUnique({
      where: { endpoint: input.endpoint },
    });

    if (existing) {
      if (existing.address !== input.address) {
        throw endpointOwnedElsewhere();
      }
      // Scoped to the caller's address so a concurrent ownership change can
      // never be overwritten.
      const { count } = await prisma.pushSubscription.updateMany({
        where: { endpoint: input.endpoint, address: input.address },
        data: fields,
      });
      if (count !== 1) throw endpointOwnedElsewhere();
      return { ...existing, ...fields };
    }

    try {
      return await prisma.pushSubscription.create({
        data: { address: input.address, endpoint: input.endpoint, ...fields },
      });
    } catch (err) {
      // Another wallet registered the endpoint between our read and insert.
      if ((err as { code?: unknown })?.code === 'P2002') {
        throw endpointOwnedElsewhere();
      }
      throw err;
    }
  }

  async unsubscribeWebPush(address: string, endpoint: string) {
    return prisma.pushSubscription.deleteMany({ where: { address, endpoint } });
  }

  async generateLinkCode(address: string) {
    // A verification code is a bearer secret: whoever guesses it can attach a
    // chat to the wallet. Math.random() is a non-cryptographic PRNG whose
    // stream is reproducible from a handful of outputs, and 6 base-36
    // characters is ~31 bits (#1855). 5 CSPRNG bytes give 10 hex characters
    // that cannot be predicted from earlier codes.
    const code = crypto.randomBytes(5).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    return prisma.linkCode.create({ data: { code, address, expiresAt } });
  }

  /**
   * Attaches a Telegram chat to the wallet that owns `code`.
   *
   * `expectedAddress` is the authenticated wallet: a code minted for another
   * wallet is refused (#1993). Consuming the code is a single conditional
   * update, so two concurrent calls with the same code cannot both succeed:
   * only the one whose update matched `usedAt: null` goes on to link the chat.
   */
  async linkTelegram(code: string, chatId: string, expectedAddress: string) {
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.linkCode.updateMany({
        where: {
          code,
          address: expectedAddress,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });
      // One message for every failure, so the endpoint does not reveal
      // whether a code exists for some other wallet.
      if (count !== 1) {
        throw new ApiError(400, 'BAD_REQUEST', 'Link code is invalid or expired');
      }
      return tx.notificationChannel.upsert({
        where: { address: expectedAddress },
        update: { telegramChatId: chatId },
        create: { address: expectedAddress, telegramChatId: chatId },
      });
    });
  }

  async setDiscordWebhook(address: string, webhookUrl: string) {
    if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(webhookUrl)) {
      throw new Error('Invalid Discord webhook URL');
    }
    return prisma.notificationChannel.upsert({
      where: { address },
      update: { discordWebhook: webhookUrl },
      create: { address, discordWebhook: webhookUrl },
    });
  }

  async dispatch(event: StreamEvent): Promise<void> {
    const [subs, channel] = await Promise.all([
      prisma.pushSubscription.findMany({ where: { address: event.address } }),
      prisma.notificationChannel.findUnique({ where: { address: event.address } }),
    ]);

    const tasks: Array<Promise<unknown>> = [];
    for (const sub of subs) tasks.push(this.sendWebPush(sub, event));
    if (channel?.telegramChatId) tasks.push(this.sendTelegram(channel.telegramChatId, event));
    if (channel?.discordWebhook) tasks.push(this.sendDiscord(channel.discordWebhook, event));

    await Promise.allSettled(tasks);
  }

  private async sendWebPush(
    sub: { endpoint: string; p256dh: string; auth: string },
    event: StreamEvent,
  ) {
    if (!this.vapidReady) return;
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({
          title: event.title,
          body: event.body,
          url: event.url ?? '/',
          event: event.type,
          tag: `flowfi-${event.type.toLowerCase()}`,
        }),
      );
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode;
      if (statusCode === 404 || statusCode === 410) {
        await prisma.pushSubscription.deleteMany({ where: { endpoint: sub.endpoint } });
      }
    }
  }

  private async sendTelegram(chatId: string, event: StreamEvent) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return;
    try {
      const response = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `*${event.title}*\n${event.body}`,
          parse_mode: 'Markdown',
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        logger.warn('[Notification] Telegram delivery failed', {
          status: response.status,
        });
      }
    } catch (error) {
      logger.warn('[Notification] Telegram delivery failed', { error });
    }
  }

  private async sendDiscord(webhookUrl: string, event: StreamEvent) {
    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [{
            title: event.title,
            description: event.body,
            color: event.type === 'RUNWAY_WARNING' ? 0xf59e0b : 0x6366f1,
            timestamp: new Date().toISOString(),
          }],
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        logger.warn('[Notification] Discord delivery failed', {
          status: response.status,
        });
      }
    } catch (error) {
      logger.warn('[Notification] Discord delivery failed', { error });
    }
  }
}

export const notificationService = new NotificationService();

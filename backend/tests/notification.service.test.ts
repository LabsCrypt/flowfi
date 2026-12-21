import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { prismaMock, webpushMock } = vi.hoisted(() => ({
  prismaMock: {
    pushSubscription: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    notificationChannel: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    linkCode: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    // Interactive transactions run the callback against the same mock, so
    // the tests can assert on the calls made inside it.
    $transaction: vi.fn(),
  },
  webpushMock: {
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(),
  },
}));

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../src/lib/prisma.js', () => ({
  prisma: prismaMock,
}));

vi.mock('../src/logger.js', () => ({
  default: loggerMock,
}));

vi.mock('web-push', () => ({
  default: webpushMock,
}));

import {
  NotificationService,
  type StreamEvent,
} from '../src/services/notification.service.js';

describe('NotificationService', () => {
  const fetchMock = vi.fn();
  const originalEnv = { ...process.env };

  const sampleEvent: StreamEvent = {
    type: 'STREAM_CREATED',
    address: 'GUSER123',
    title: 'Stream Created',
    body: 'A new stream of 100 XLM was created.',
    url: '/streams/1',
  };

  const samplePushSub = {
    endpoint: 'https://push.example.com/endpoint/1',
    p256dh: 'test-p256dh-key',
    auth: 'test-auth-key',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    prismaMock.$transaction.mockImplementation(
      async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock),
    );
    process.env = {
      ...originalEnv,
      VAPID_PUBLIC_KEY: 'test-vapid-public-key',
      VAPID_PRIVATE_KEY: 'test-vapid-private-key',
      VAPID_SUBJECT: 'mailto:test@flowfi.app',
      TELEGRAM_BOT_TOKEN: 'test-telegram-token',
    };
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    webpushMock.sendNotification.mockResolvedValue({ statusCode: 201 });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('dispatch - failure isolation', () => {
    it('times out webhook requests and logs non-OK responses', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue({
        address: 'GUSER123',
        telegramChatId: '12345678',
        discordWebhook: 'https://discord.com/api/webhooks/123/abc',
      });
      fetchMock.mockResolvedValue(new Response(null, { status: 503 }));

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [, options] of fetchMock.mock.calls) {
        expect(options).toEqual(expect.objectContaining({
          signal: expect.any(AbortSignal),
        }));
      }
      expect(loggerMock.warn).toHaveBeenCalledWith(
        '[Notification] Telegram delivery failed',
        { status: 503 },
      );
      expect(loggerMock.warn).toHaveBeenCalledWith(
        '[Notification] Discord delivery failed',
        { status: 503 },
      );
    });

    it('attempts Telegram and Discord even when WebPush delivery fails', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue({
        address: 'GUSER123',
        telegramChatId: '12345678',
        discordWebhook: 'https://discord.com/api/webhooks/123/abc',
      });

      // Push rejects
      webpushMock.sendNotification.mockRejectedValue(new Error('Push service unavailable'));

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(webpushMock.sendNotification).toHaveBeenCalledTimes(1);

      // Verify Telegram was still attempted
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest-telegram-token/sendMessage',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('Stream Created'),
        }),
      );

      // Verify Discord was still attempted
      expect(fetchMock).toHaveBeenCalledWith(
        'https://discord.com/api/webhooks/123/abc',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('Stream Created'),
        }),
      );
    });

    it('attempts Push and Discord even when Telegram delivery fails', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue({
        address: 'GUSER123',
        telegramChatId: '12345678',
        discordWebhook: 'https://discord.com/api/webhooks/123/abc',
      });

      // Telegram fetch rejects
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes('telegram')) {
          throw new Error('Telegram network error');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(webpushMock.sendNotification).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://discord.com/api/webhooks/123/abc',
        expect.anything(),
      );
    });

    it('attempts Push and Telegram even when Discord delivery fails', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue({
        address: 'GUSER123',
        telegramChatId: '12345678',
        discordWebhook: 'https://discord.com/api/webhooks/123/abc',
      });

      // Discord fetch rejects
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes('discord')) {
          throw new Error('Discord rate limit / error');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(webpushMock.sendNotification).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest-telegram-token/sendMessage',
        expect.anything(),
      );
    });

    it('delivers to remaining push subscriptions when one subscription fails', async () => {
      const sub1 = { ...samplePushSub, endpoint: 'https://push.example.com/sub1' };
      const sub2 = { ...samplePushSub, endpoint: 'https://push.example.com/sub2' };

      prismaMock.pushSubscription.findMany.mockResolvedValue([sub1, sub2]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue(null);

      webpushMock.sendNotification
        .mockRejectedValueOnce(new Error('Sub 1 network failure'))
        .mockResolvedValueOnce({ statusCode: 201 });

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(webpushMock.sendNotification).toHaveBeenCalledTimes(2);
      expect(webpushMock.sendNotification).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: sub1.endpoint }),
        expect.any(String),
      );
      expect(webpushMock.sendNotification).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: sub2.endpoint }),
        expect.any(String),
      );
    });
  });

  describe('dispatch - expired subscriptions (404 and 410) and transient failures', () => {
    it('deletes expired push subscription when service returns HTTP 404', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue(null);
      prismaMock.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });

      const error404 = new Error('Not Found');
      (error404 as unknown as { statusCode: number }).statusCode = 404;
      webpushMock.sendNotification.mockRejectedValue(error404);

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(prismaMock.pushSubscription.deleteMany).toHaveBeenCalledWith({
        where: { endpoint: samplePushSub.endpoint },
      });
    });

    it('deletes expired push subscription when service returns HTTP 410 (Gone)', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue(null);
      prismaMock.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });

      const error410 = new Error('Gone');
      (error410 as unknown as { statusCode: number }).statusCode = 410;
      webpushMock.sendNotification.mockRejectedValue(error410);

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(prismaMock.pushSubscription.deleteMany).toHaveBeenCalledWith({
        where: { endpoint: samplePushSub.endpoint },
      });
    });

    it('retains push subscription on transient failures (e.g. 500, 503, ETIMEDOUT)', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue(null);

      const error500 = new Error('Internal Server Error');
      (error500 as unknown as { statusCode: number }).statusCode = 500;
      webpushMock.sendNotification.mockRejectedValue(error500);

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(prismaMock.pushSubscription.deleteMany).not.toHaveBeenCalled();
    });

    it('retains push subscription on network errors without statusCode', async () => {
      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue(null);

      webpushMock.sendNotification.mockRejectedValue(new Error('Connection reset by peer'));

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      expect(prismaMock.pushSubscription.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('VAPID configuration handling', () => {
    it('configures webpush when VAPID keys are present', () => {
      new NotificationService();

      expect(webpushMock.setVapidDetails).toHaveBeenCalledWith(
        'mailto:test@flowfi.app',
        'test-vapid-public-key',
        'test-vapid-private-key',
      );
    });

    it('prevents push delivery when VAPID configuration is absent', async () => {
      delete process.env.VAPID_PUBLIC_KEY;
      delete process.env.VAPID_PRIVATE_KEY;

      prismaMock.pushSubscription.findMany.mockResolvedValue([samplePushSub]);
      prismaMock.notificationChannel.findUnique.mockResolvedValue({
        address: 'GUSER123',
        telegramChatId: '12345678',
      });

      const service = new NotificationService();
      await service.dispatch(sampleEvent);

      // Push delivery skipped due to absent VAPID configuration
      expect(webpushMock.sendNotification).not.toHaveBeenCalled();

      // Telegram delivery should still proceed
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest-telegram-token/sendMessage',
        expect.anything(),
      );
    });
  });

  describe('subscription and link management helpers', () => {
    const subscribeInput = {
      address: 'GUSER123',
      endpoint: 'https://push.example.com/endpoint',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
      userAgent: 'Mozilla/5.0',
    };

    it('creates a new web push subscription for an unregistered endpoint', async () => {
      prismaMock.pushSubscription.findUnique.mockResolvedValue(null);
      prismaMock.pushSubscription.create.mockResolvedValue({ id: 'sub-1' });

      const service = new NotificationService();
      await service.subscribeWebPush(subscribeInput);

      expect(prismaMock.pushSubscription.create).toHaveBeenCalledWith({
        data: {
          address: 'GUSER123',
          endpoint: 'https://push.example.com/endpoint',
          p256dh: 'p256dh-key',
          auth: 'auth-key',
          userAgent: 'Mozilla/5.0',
        },
      });
      expect(prismaMock.pushSubscription.upsert).not.toHaveBeenCalled();
    });

    it('refreshes keys when the endpoint already belongs to the caller', async () => {
      prismaMock.pushSubscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        address: 'GUSER123',
        endpoint: 'https://push.example.com/endpoint',
        p256dh: 'old',
        auth: 'old',
        userAgent: null,
      });
      prismaMock.pushSubscription.updateMany.mockResolvedValue({ count: 1 });

      const service = new NotificationService();
      const result = await service.subscribeWebPush(subscribeInput);

      expect(prismaMock.pushSubscription.updateMany).toHaveBeenCalledWith({
        where: { endpoint: 'https://push.example.com/endpoint', address: 'GUSER123' },
        data: { p256dh: 'p256dh-key', auth: 'auth-key', userAgent: 'Mozilla/5.0' },
      });
      expect(result).toEqual(expect.objectContaining({ address: 'GUSER123', p256dh: 'p256dh-key' }));
      expect(prismaMock.pushSubscription.create).not.toHaveBeenCalled();
    });

    // #1992: a wallet that learns another wallet's endpoint must not be able
    // to re-point it at itself.
    it('rejects an endpoint owned by another wallet without mutating it', async () => {
      prismaMock.pushSubscription.findUnique.mockResolvedValue({
        id: 'sub-victim',
        address: 'GVICTIM',
        endpoint: 'https://push.example.com/endpoint',
        p256dh: 'victim-p256dh',
        auth: 'victim-auth',
        userAgent: null,
      });

      const service = new NotificationService();
      await expect(
        service.subscribeWebPush({ ...subscribeInput, address: 'GATTACKER' }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });

      expect(prismaMock.pushSubscription.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.pushSubscription.upsert).not.toHaveBeenCalled();
      expect(prismaMock.pushSubscription.create).not.toHaveBeenCalled();
      expect(prismaMock.pushSubscription.deleteMany).not.toHaveBeenCalled();
    });

    it('rejects when ownership changes between the read and the update', async () => {
      prismaMock.pushSubscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        address: 'GUSER123',
        endpoint: 'https://push.example.com/endpoint',
      });
      prismaMock.pushSubscription.updateMany.mockResolvedValue({ count: 0 });

      const service = new NotificationService();
      await expect(service.subscribeWebPush(subscribeInput)).rejects.toMatchObject({
        statusCode: 409,
      });
    });

    it('maps a concurrent insert of the same endpoint to 409', async () => {
      prismaMock.pushSubscription.findUnique.mockResolvedValue(null);
      prismaMock.pushSubscription.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );

      const service = new NotificationService();
      await expect(service.subscribeWebPush(subscribeInput)).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONFLICT',
      });
    });

    it.each([
      ['http endpoint', { endpoint: 'http://push.example.com/endpoint' }],
      ['non-URL endpoint', { endpoint: 'not a url' }],
      ['javascript: endpoint', { endpoint: 'javascript:alert(1)' }],
      ['missing endpoint', { endpoint: undefined }],
      ['empty p256dh', { keys: { p256dh: '', auth: 'auth-key' } }],
      ['blank auth', { keys: { p256dh: 'p256dh-key', auth: '   ' } }],
      ['non-string auth', { keys: { p256dh: 'p256dh-key', auth: 123 } }],
      ['missing keys', { keys: undefined }],
    ])('rejects a subscription with %s before touching the database', async (_label, patch) => {
      const service = new NotificationService();
      await expect(
        service.subscribeWebPush({ ...subscribeInput, ...patch } as never),
      ).rejects.toMatchObject({ statusCode: 400, code: 'BAD_REQUEST' });

      expect(prismaMock.pushSubscription.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.pushSubscription.create).not.toHaveBeenCalled();
    });

    it('unsubscribes web push endpoint', async () => {
      prismaMock.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });

      const service = new NotificationService();
      await service.unsubscribeWebPush('GUSER123', 'https://push.example.com/endpoint');

      expect(prismaMock.pushSubscription.deleteMany).toHaveBeenCalledWith({
        where: { address: 'GUSER123', endpoint: 'https://push.example.com/endpoint' },
      });
    });

    it('generates a valid link code', async () => {
      prismaMock.linkCode.create.mockImplementation(async ({ data }) => ({
        id: 'lc-1',
        ...data,
      }));

      const service = new NotificationService();
      const result = await service.generateLinkCode('GUSER123');

      expect(result).toHaveProperty('code');
      expect(result.address).toBe('GUSER123');
      expect(prismaMock.linkCode.create).toHaveBeenCalledTimes(1);

      // #1855: the code must come from a CSPRNG, not Math.random(). Ten
      // uppercase hex characters: enough entropy that it cannot be predicted
      // from previously issued codes, and cheap to type.
      expect(result.code).toMatch(/^[0-9A-F]{10}$/);

      // Two codes for the same wallet must differ.
      prismaMock.linkCode.create.mockImplementation(async ({ data }) => ({
        id: 'lc-2',
        ...data,
      }));
      const second = await service.generateLinkCode('GUSER123');
      expect(second.code).not.toBe(result.code);
    });

    it('links telegram when the code is valid and owned by the caller', async () => {
      prismaMock.linkCode.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.notificationChannel.upsert.mockResolvedValue({});

      const service = new NotificationService();
      await service.linkTelegram('VALID1', 'chat_999', 'GUSER123');

      // #1993: consumption is one conditional update scoped to the caller's
      // wallet, unused codes and unexpired codes, inside a transaction.
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.linkCode.updateMany).toHaveBeenCalledWith({
        where: {
          code: 'VALID1',
          address: 'GUSER123',
          usedAt: null,
          expiresAt: { gt: expect.any(Date) },
        },
        data: { usedAt: expect.any(Date) },
      });
      expect(prismaMock.linkCode.update).not.toHaveBeenCalled();
      expect(prismaMock.notificationChannel.upsert).toHaveBeenCalledWith({
        where: { address: 'GUSER123' },
        update: { telegramChatId: 'chat_999' },
        create: { address: 'GUSER123', telegramChatId: 'chat_999' },
      });
    });

    it('rejects linking telegram when the code is invalid, used, expired or another wallet\'s', async () => {
      // Each of those cases matches no row in the conditional update.
      prismaMock.linkCode.updateMany.mockResolvedValue({ count: 0 });

      const service = new NotificationService();
      await expect(service.linkTelegram('EXPIRED', 'chat_999', 'GUSER123')).rejects.toMatchObject({
        statusCode: 400,
        message: 'Link code is invalid or expired',
      });
      expect(prismaMock.notificationChannel.upsert).not.toHaveBeenCalled();
    });

    it('lets only one of several concurrent calls with the same code succeed', async () => {
      // Emulate the database: the first update to match `usedAt: null` wins
      // and marks the code used; every later one matches nothing.
      let used = false;
      prismaMock.linkCode.updateMany.mockImplementation(async () => {
        await Promise.resolve();
        if (used) return { count: 0 };
        used = true;
        return { count: 1 };
      });
      prismaMock.notificationChannel.upsert.mockResolvedValue({});

      const service = new NotificationService();
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          service.linkTelegram('RACE01', `chat_${i}`, 'GUSER123'),
        ),
      );

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(4);
      expect(prismaMock.notificationChannel.upsert).toHaveBeenCalledTimes(1);
    });

    it('sets discord webhook for valid url', async () => {
      prismaMock.notificationChannel.upsert.mockResolvedValue({});

      const service = new NotificationService();
      await service.setDiscordWebhook(
        'GUSER123',
        'https://discord.com/api/webhooks/12345/abcdef',
      );

      expect(prismaMock.notificationChannel.upsert).toHaveBeenCalledWith({
        where: { address: 'GUSER123' },
        update: { discordWebhook: 'https://discord.com/api/webhooks/12345/abcdef' },
        create: { address: 'GUSER123', discordWebhook: 'https://discord.com/api/webhooks/12345/abcdef' },
      });
    });

    it('rejects invalid discord webhook url', async () => {
      const service = new NotificationService();
      await expect(
        service.setDiscordWebhook('GUSER123', 'https://malicious.example.com/webhook'),
      ).rejects.toThrow('Invalid Discord webhook URL');
    });
  });
});

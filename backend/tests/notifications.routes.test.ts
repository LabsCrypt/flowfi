/**
 * Route-level tests for /v1/notifications (#1993).
 *
 * The service is mocked so these tests pin down what the router itself does:
 * request bodies are validated with Zod, every error uses the shared
 * `{ error: { code, message } }` envelope, and /telegram/link passes the
 * session wallet to the service so a code minted for another wallet is refused.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const serviceMock = vi.hoisted(() => ({
  subscribeWebPush: vi.fn(),
  unsubscribeWebPush: vi.fn(),
  generateLinkCode: vi.fn(),
  linkTelegram: vi.fn(),
  setDiscordWebhook: vi.fn(),
}));

vi.mock('../src/services/notification.service.js', () => ({
  notificationService: serviceMock,
}));

vi.mock('../src/lib/prisma.js', () => ({ prisma: {} }));

import { signJwt } from '../src/middleware/auth.js';
import { ApiError } from '../src/lib/api-error.js';
import { notificationsRouter } from '../src/routes/v1/notifications.routes.js';

const WALLET = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const OTHER_WALLET = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/v1/notifications', notificationsRouter);
  return app;
}

function tokenFor(address: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({ sub: address, iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'flowfi-api' });
}

const auth = (address = WALLET) => ({ Authorization: `Bearer ${tokenFor(address)}` });

const validSubscription = {
  endpoint: 'https://push.example.com/endpoint/1',
  keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
};

describe('notifications routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('POST /telegram/link', () => {
    it('passes the authenticated wallet to linkTelegram', async () => {
      serviceMock.linkTelegram.mockResolvedValue({ address: WALLET, telegramChatId: '42' });

      const res = await request(makeApp())
        .post('/v1/notifications/telegram/link')
        .set(auth())
        .send({ code: 'ABCDEF1234', chatId: 42 });

      expect(res.status).toBe(200);
      // The numeric chat id is normalised to the string the column stores.
      expect(serviceMock.linkTelegram).toHaveBeenCalledWith('ABCDEF1234', '42', WALLET);
    });

    it('rejects a code that belongs to another wallet', async () => {
      // The service scopes consumption to the session wallet, so another
      // wallet's code matches nothing and fails like any invalid code.
      serviceMock.linkTelegram.mockRejectedValue(
        new ApiError(400, 'BAD_REQUEST', 'Link code is invalid or expired'),
      );

      const res = await request(makeApp())
        .post('/v1/notifications/telegram/link')
        .set(auth(OTHER_WALLET))
        .send({ code: 'ABCDEF1234', chatId: '42' });

      expect(res.status).toBe(400);
      expect(res.body.error).toEqual(
        expect.objectContaining({ code: 'BAD_REQUEST', message: 'Link code is invalid or expired' }),
      );
      expect(serviceMock.linkTelegram).toHaveBeenCalledWith('ABCDEF1234', '42', OTHER_WALLET);
    });

    it('refuses a body address that differs from the session', async () => {
      const res = await request(makeApp())
        .post('/v1/notifications/telegram/link')
        .set(auth())
        .send({ address: OTHER_WALLET, code: 'ABCDEF1234', chatId: '42' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(serviceMock.linkTelegram).not.toHaveBeenCalled();
    });

    it.each([
      ['missing code', { chatId: '42' }],
      ['empty code', { code: '', chatId: '42' }],
      ['non-string code', { code: 123, chatId: '42' }],
      ['missing chatId', { code: 'ABCDEF1234' }],
      ['fractional chatId', { code: 'ABCDEF1234', chatId: 1.5 }],
      ['object chatId', { code: 'ABCDEF1234', chatId: { id: 1 } }],
    ])('returns 400 VALIDATION_ERROR for %s', async (_label, body) => {
      const res = await request(makeApp())
        .post('/v1/notifications/telegram/link')
        .set(auth())
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(serviceMock.linkTelegram).not.toHaveBeenCalled();
    });

    it('requires authentication', async () => {
      const res = await request(makeApp())
        .post('/v1/notifications/telegram/link')
        .send({ code: 'ABCDEF1234', chatId: '42' });

      expect(res.status).toBe(401);
      expect(serviceMock.linkTelegram).not.toHaveBeenCalled();
    });
  });

  describe('POST /subscribe', () => {
    it('forwards only validated fields and the session address', async () => {
      serviceMock.subscribeWebPush.mockResolvedValue({ id: 'sub-1' });

      const res = await request(makeApp())
        .post('/v1/notifications/subscribe')
        .set(auth())
        .send({ ...validSubscription, extra: 'ignored' });

      expect(res.status).toBe(201);
      expect(serviceMock.subscribeWebPush).toHaveBeenCalledWith({
        address: WALLET,
        endpoint: validSubscription.endpoint,
        keys: validSubscription.keys,
        userAgent: undefined,
      });
    });

    it('returns 409 in the error envelope when the endpoint belongs to another wallet', async () => {
      serviceMock.subscribeWebPush.mockRejectedValue(
        new ApiError(409, 'CONFLICT', 'This push endpoint is already registered to another wallet'),
      );

      const res = await request(makeApp())
        .post('/v1/notifications/subscribe')
        .set(auth())
        .send(validSubscription);

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CONFLICT');
    });

    it.each([
      ['missing endpoint', { keys: validSubscription.keys }],
      ['missing keys', { endpoint: validSubscription.endpoint }],
      ['empty p256dh', { ...validSubscription, keys: { p256dh: '', auth: 'a' } }],
      ['non-string auth', { ...validSubscription, keys: { p256dh: 'p', auth: 1 } }],
    ])('returns 400 VALIDATION_ERROR for %s', async (_label, body) => {
      const res = await request(makeApp())
        .post('/v1/notifications/subscribe')
        .set(auth())
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(serviceMock.subscribeWebPush).not.toHaveBeenCalled();
    });
  });

  describe('POST /unsubscribe', () => {
    it('validates the endpoint', async () => {
      const res = await request(makeApp())
        .post('/v1/notifications/unsubscribe')
        .set(auth())
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(serviceMock.unsubscribeWebPush).not.toHaveBeenCalled();
    });

    it('unsubscribes the session wallet', async () => {
      serviceMock.unsubscribeWebPush.mockResolvedValue({ count: 1 });

      const res = await request(makeApp())
        .post('/v1/notifications/unsubscribe')
        .set(auth())
        .send({ endpoint: validSubscription.endpoint });

      expect(res.status).toBe(200);
      expect(serviceMock.unsubscribeWebPush).toHaveBeenCalledWith(WALLET, validSubscription.endpoint);
    });
  });

  describe('POST /discord', () => {
    it('validates the webhook url', async () => {
      const res = await request(makeApp())
        .post('/v1/notifications/discord')
        .set(auth())
        .send({ webhookUrl: 42 });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(serviceMock.setDiscordWebhook).not.toHaveBeenCalled();
    });
  });

  describe('claimedAddress error envelope', () => {
    it('answers an address mismatch with the shared envelope', async () => {
      const res = await request(makeApp())
        .post('/v1/notifications/discord')
        .set(auth())
        .send({ address: OTHER_WALLET, webhookUrl: 'https://discord.com/api/webhooks/1/a' });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: expect.objectContaining({
          code: 'FORBIDDEN',
          message: 'Address does not match the authenticated wallet',
        }),
      });
    });
  });
});

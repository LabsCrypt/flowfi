import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import request from 'supertest';

/**
 * Credentialed CORS (#1721): a configured origin sending cookies or an
 * Authorization header gets its own origin echoed back with
 * Access-Control-Allow-Credentials, never a wildcard; a disallowed origin gets
 * a 403 with neither header, before any route runs; and a broken origin list
 * stops the app from loading instead of opening it up.
 *
 * The policy is resolved when the app module is evaluated, so each case resets
 * the module registry and re-imports the app with a fresh environment.
 */
const ENV_KEYS = ['NODE_ENV', 'FRONTEND_URL', 'CORS_ALLOWED_ORIGINS', 'CORS_MAX_AGE_SECONDS', 'JWT_SECRET'] as const;
type CorsTestEnv = { [K in (typeof ENV_KEYS)[number]]?: string | undefined };

const FRONTEND = 'https://app.flowfi.xyz';
const ADMIN = 'https://admin.flowfi.xyz';
const EVIL = 'https://evil.example';
// auth.ts refuses to load in production without a 32+ byte secret.
const JWT_SECRET = 'cors-test-secret-that-is-at-least-32-bytes-long';

async function loadApp(env: CorsTestEnv): Promise<Express> {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
  vi.resetModules();
  const { default: freshApp } = await import('../src/app.js');
  return freshApp;
}

const loadProductionApp = (env: CorsTestEnv = {}) =>
  loadApp({ NODE_ENV: 'production', JWT_SECRET, FRONTEND_URL: FRONTEND, ...env });

/** The comma-separated tokens of a header such as Vary, lower-cased. */
const tokens = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);

describe('credentialed CORS (#1721)', () => {
  const savedEnv: CorsTestEnv = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    vi.restoreAllMocks();
  });

  describe('a configured origin', () => {
    it('gets its exact origin and Allow-Credentials on a request carrying cookies', async () => {
      const app = await loadProductionApp();

      const response = await request(app)
        .get('/')
        .set('Origin', FRONTEND)
        .set('Cookie', 'session=abc123');

      expect(response.status).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe(FRONTEND);
      expect(response.headers['access-control-allow-origin']).not.toBe('*');
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(tokens(response.headers.vary)).toContain('origin');
    });

    it('gets the same headers on a request carrying an Authorization header', async () => {
      const app = await loadProductionApp();

      const response = await request(app)
        .get('/')
        .set('Origin', FRONTEND)
        .set('Authorization', 'Bearer not-a-real-token');

      expect(response.headers['access-control-allow-origin']).toBe(FRONTEND);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
    });

    it('passes a credentialed preflight for an authenticated POST', async () => {
      const app = await loadProductionApp();

      const response = await request(app)
        .options('/v1/streams')
        .set('Origin', FRONTEND)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type');

      expect(response.status).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe(FRONTEND);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(tokens(response.headers['access-control-allow-headers'])).toEqual(
        expect.arrayContaining(['authorization', 'content-type']),
      );
      expect(tokens(response.headers['access-control-allow-methods'])).toContain('post');
    });

    it('echoes each of several configured origins only to itself', async () => {
      const app = await loadProductionApp({ CORS_ALLOWED_ORIGINS: ADMIN });

      const fromFrontend = await request(app).get('/').set('Origin', FRONTEND).set('Cookie', 'session=a');
      const fromAdmin = await request(app).get('/').set('Origin', ADMIN).set('Cookie', 'session=b');

      expect(fromFrontend.headers['access-control-allow-origin']).toBe(FRONTEND);
      expect(fromAdmin.headers['access-control-allow-origin']).toBe(ADMIN);
      // Vary: Origin stops a shared cache serving one origin's grant to the other.
      expect(tokens(fromFrontend.headers.vary)).toContain('origin');
      expect(tokens(fromAdmin.headers.vary)).toContain('origin');
    });

    it('also allows credentials for the default origin in development', async () => {
      const app = await loadApp({ NODE_ENV: 'development' });

      const response = await request(app)
        .get('/')
        .set('Origin', 'http://localhost:3000')
        .set('Cookie', 'session=dev');

      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000');
      expect(response.headers['access-control-allow-credentials']).toBe('true');
    });
  });

  describe('a disallowed origin', () => {
    it('gets a 403 error envelope with no Allow-Origin or Allow-Credentials, cookies or not', async () => {
      const app = await loadProductionApp();

      const response = await request(app)
        .get('/')
        .set('Origin', EVIL)
        .set('Cookie', 'session=stolen');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        error: { code: 'FORBIDDEN', message: 'CORS origin not allowed', requestId: expect.any(String) },
      });
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('is rejected before routing: an unknown path is a 403, not a 404', async () => {
      const app = await loadProductionApp();

      const response = await request(app)
        .post('/v1/does-not-exist')
        .set('Origin', EVIL)
        .set('Authorization', 'Bearer not-a-real-token')
        .send({});

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    });

    it('gets no credentialed grant on a preflight either', async () => {
      const app = await loadProductionApp();

      const response = await request(app)
        .options('/v1/streams')
        .set('Origin', EVIL)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization');

      expect(response.status).toBe(403);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
      expect(response.headers['access-control-allow-headers']).toBeUndefined();
    });

    it('logs the rejected origin, truncated to 256 characters', async () => {
      const app = await loadProductionApp();
      const { default: logger } = await import('../src/logger.js');
      const warn = vi.spyOn(logger, 'warn');
      const longOrigin = `https://${'a'.repeat(300)}.example`;

      await request(app).get('/').set('Origin', longOrigin);

      expect(warn).toHaveBeenCalledWith(
        'CORS origin rejected',
        expect.objectContaining({ origin: longOrigin.slice(0, 256), method: 'GET', path: '/' }),
      );
    });
  });

  describe('a broken origin list', () => {
    it('stops the production app from loading when no origin is configured', async () => {
      await expect(loadProductionApp({ FRONTEND_URL: undefined })).rejects.toThrow();
    });

    it('stops the production app from loading when an origin is invalid', async () => {
      await expect(loadProductionApp({ FRONTEND_URL: `${FRONTEND},not-a-url` })).rejects.toThrow();
    });

    it('rejects an origin with embedded credentials instead of trusting it', async () => {
      await expect(
        loadProductionApp({ FRONTEND_URL: 'https://user:pass@app.flowfi.xyz' }),
      ).rejects.toThrow();
    });
  });
});

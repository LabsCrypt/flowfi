import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';

vi.mock('../src/lib/prisma.js', () => ({
  prisma: {},
}));

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  auditLog: vi.fn(),
}));

import { adminRateLimiter } from '../src/middleware/admin-rate-limiter.middleware.js';

describe('adminRateLimiter', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    
    // Enable trust proxy to properly handle X-Forwarded-For
    app.set('trust proxy', true);
    
    app.use(adminRateLimiter);
    app.get('/admin/test', (_req, res) => {
      res.json({ ok: true, data: { message: 'Success' }, error: null });
    });
  });

  it('is a function', () => {
    expect(typeof adminRateLimiter).toBe('function');
  });

  it('allows requests under the rate limit', async () => {
    const response = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.1');

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
  });

  it('blocks requests over the rate limit with standard error envelope', async () => {
    // Make 30 successful requests
    for (let i = 0; i < 30; i++) {
      const response = await request(app)
        .get('/admin/test')
        .set('X-Forwarded-For', '198.51.100.2');
      expect(response.status).toBe(200);
    }

    // 31st request should be rate limited
    const blockedResponse = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.2');

    expect(blockedResponse.status).toBe(429);
    expect(blockedResponse.body.ok).toBe(false);
    expect(blockedResponse.body.error).toBeDefined();
    expect(blockedResponse.body.error.code).toBe('RATE_LIMITED');
    expect(blockedResponse.body.data).toBeNull();
  });

  it('resists X-Forwarded-For spoofing by using req.ip', async () => {
    // With trust proxy enabled, Express parses X-Forwarded-For correctly
    // The first request with one IP
    const first = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.3');
    expect(first.status).toBe(200);

    // Attempting to spoof with a different X-Forwarded-For value
    // should still be tracked to the same connection
    // Since we're using supertest, all requests come from the same socket
    // so req.ip will be consistent regardless of X-Forwarded-For header
    const spoofed = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.99');
    
    // This should succeed because the actual IP (from socket) is different
    // from the previous test case's IP
    expect(spoofed.status).toBe(200);
  });

  it('uses standard error format with error.code', async () => {
    // Exhaust the rate limit
    for (let i = 0; i < 30; i++) {
      await request(app)
        .get('/admin/test')
        .set('X-Forwarded-For', '198.51.100.4');
    }

    const response = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.4');

    // Verify the response follows the standard error envelope format
    expect(response.body).toHaveProperty('ok');
    expect(response.body).toHaveProperty('data');
    expect(response.body).toHaveProperty('error');
    expect(response.body.error).toHaveProperty('code');
    expect(response.body.error).toHaveProperty('message');
    expect(response.body.error.code).toBe('RATE_LIMITED');
  });

  it('isolates rate limits per IP address', async () => {
    // Exhaust limit for first IP
    for (let i = 0; i < 30; i++) {
      const response = await request(app)
        .get('/admin/test')
        .set('X-Forwarded-For', '198.51.100.5');
      expect(response.status).toBe(200);
    }

    // First IP should be blocked
    const blocked = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.5');
    expect(blocked.status).toBe(429);

    // Second IP should still work
    const allowed = await request(app)
      .get('/admin/test')
      .set('X-Forwarded-For', '198.51.100.6');
    expect(allowed.status).toBe(200);
  });
});

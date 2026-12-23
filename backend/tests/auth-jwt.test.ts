import { describe, it, expect, vi, beforeEach } from 'vitest';

describe('JWT helpers', () => {
  const JWT_SECRET = 'test-jwt-secret';
  let signJwt: (payload: object) => string;
  let verifyJwt: (token: string) => { publicKey: string } | null;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', JWT_SECRET);

    const auth = await import('../src/middleware/auth.js');
    signJwt = auth.signJwt;
    verifyJwt = auth.verifyJwt;
  });

  it('round-trips through verifyJwt', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'flowfi-api' });

    expect(verifyJwt(token)).toEqual({ publicKey: 'GTESTPUBLICKEY123' });
  });

  it('returns null for a tampered header', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'flowfi-api' });
    const parts = token.split('.') as [string, string, string];
    parts[0] = parts[0].slice(0, -1) + (parts[0].slice(-1) === 'A' ? 'B' : 'A');

    expect(verifyJwt(parts.join('.'))).toBeNull();
  });

  it('returns null for a tampered body', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'flowfi-api' });
    const parts = token.split('.') as [string, string, string];
    parts[1] = parts[1].slice(0, -1) + (parts[1].slice(-1) === 'A' ? 'B' : 'A');

    expect(verifyJwt(parts.join('.'))).toBeNull();
  });

  it('returns null for a tampered signature', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'flowfi-api' });
    const parts = token.split('.') as [string, string, string];
    // Replace the signature with invalid data to ensure verification fails
    parts[2] = 'invalid-signature-data-1234567890abcdef';

    expect(verifyJwt(parts.join('.'))).toBeNull();
  });

  it('returns null for an expired token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now - 3600, exp: now - 1, iss: 'flowfi-api', aud: 'flowfi-api' });

    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null for a token with wrong audience', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'wrong-audience' });

    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null for a token with wrong issuer', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'wrong-issuer', aud: 'flowfi-api' });

    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null for a malformed token missing dots', async () => {
    expect(verifyJwt('abc.def')).toBeNull();
  });

  it('returns null for an entirely fabricated string', async () => {
    expect(verifyJwt('totally.fake.token')).toBeNull();
  });

  // ─── #1990: header, exp and sub validation ────────────────────────────────

  /** Signs an arbitrary header + payload with the test secret. */
  async function signRaw(header: unknown, payload: unknown): Promise<string> {
    const crypto = await import('crypto');
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${b}`).digest('base64url');
    return `${h}.${b}.${sig}`;
  }

  function validPayload(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return { sub: 'GTESTPUBLICKEY123', iat: now, exp: now + 3600, iss: 'flowfi-api', aud: 'flowfi-api', ...overrides };
  }

  it('accepts a correctly signed token with a valid HS256 header', async () => {
    const token = await signRaw({ alg: 'HS256', typ: 'JWT' }, validPayload());
    expect(verifyJwt(token)).toEqual({ publicKey: 'GTESTPUBLICKEY123' });
  });

  it.each([
    ['alg none', { alg: 'none', typ: 'JWT' }],
    ['alg HS512', { alg: 'HS512', typ: 'JWT' }],
    ['alg RS256', { alg: 'RS256', typ: 'JWT' }],
    ['missing alg', { typ: 'JWT' }],
    ['wrong typ', { alg: 'HS256', typ: 'JWS' }],
    ['missing typ', { alg: 'HS256' }],
    ['non-object header', 'HS256'],
    ['null header', null],
  ])('returns null for a validly signed token with %s', async (_label, header) => {
    const token = await signRaw(header, validPayload());
    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null when the header is not JSON', async () => {
    const crypto = await import('crypto');
    const h = Buffer.from('not-json').toString('base64url');
    const b = Buffer.from(JSON.stringify(validPayload())).toString('base64url');
    const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${b}`).digest('base64url');
    expect(verifyJwt(`${h}.${b}.${sig}`)).toBeNull();
  });

  it.each([
    ['a numeric string', String(Math.floor(Date.now() / 1000) + 3600)],
    ['an array', [Math.floor(Date.now() / 1000) + 3600]],
    ['true', true],
    ['null', null],
    ['an object', { value: 1 }],
  ])('returns null when exp is %s', async (_label, exp) => {
    const token = await signRaw({ alg: 'HS256', typ: 'JWT' }, validPayload({ exp }));
    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null when exp is missing', async () => {
    const payload = validPayload();
    delete (payload as Record<string, unknown>).exp;
    const token = await signRaw({ alg: 'HS256', typ: 'JWT' }, payload);
    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null when sub is missing', async () => {
    const payload = validPayload();
    delete (payload as Record<string, unknown>).sub;
    const token = await signRaw({ alg: 'HS256', typ: 'JWT' }, payload);
    expect(verifyJwt(token)).toBeNull();
  });

  it.each([
    ['an empty string', ''],
    ['a number', 12345],
    ['an object', { key: 'GTESTPUBLICKEY123' }],
    ['an array', ['GTESTPUBLICKEY123']],
    ['null', null],
  ])('returns null when sub is %s', async (_label, sub) => {
    const token = await signRaw({ alg: 'HS256', typ: 'JWT' }, validPayload({ sub }));
    expect(verifyJwt(token)).toBeNull();
  });

  it('returns null when the payload is not an object', async () => {
    const token = await signRaw({ alg: 'HS256', typ: 'JWT' }, 'GTESTPUBLICKEY123');
    expect(verifyJwt(token)).toBeNull();
  });
});

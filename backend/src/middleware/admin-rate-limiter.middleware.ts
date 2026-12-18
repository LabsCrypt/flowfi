import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { setupTestEnv } from './helpers/env';

setupTestEnv();

type Mw = typeof import('../src/middlewares/idempotency.middleware');
type Policy = typeof import('../src/middlewares/idempotency-policy');
type Rec = import('../src/middlewares/idempotency.middleware').IdempotencyRecord;

const err = (status: number, code: string) => ({ status, body: { ok: false, data: null, error: { code, message: code } } });

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

test('temporary errors release the key, final errors are replayed', async () => {
  const { replayDecision } = await import('../src/middlewares/idempotency-policy');
  const decide = (status: number, code: string, route = '/traces/:id/unlock', method = 'POST') =>
    replayDecision({ method, route, status, body: err(status, code).body });

  // Not indexed yet, claim running, rate limited, client gone: retry with the same key.
  assert.equal(decide(402, 'PAYMENT_NOT_FOUND'), 'release');
  assert.equal(decide(409, 'PAYMENT_CLAIM_IN_PROGRESS'), 'release');
  assert.equal(decide(429, 'LLM_RATE_LIMITED', '/markets/generate'), 'release');
  assert.equal(decide(499, 'CLIENT_ABORTED'), 'release');
  assert.equal(decide(202, 'COPY_TRADE_PENDING', '/trade/copy'), 'release');
  // Same as UPSTREAM_SATURATED (503): all "busy" signals behave alike.
  assert.equal(decide(503, 'UPSTREAM_SATURATED'), 'release');

  // Final answers.
  assert.equal(decide(403, 'TRACE_LOCKED'), 'replay');
  assert.equal(decide(402, 'PAYMENT_INSUFFICIENT'), 'replay');
  assert.equal(decide(409, 'PAYMENT_ALREADY_USED'), 'replay');
  assert.equal(decide(400, 'VALIDATION_ERROR'), 'replay');

  // Successes carry no error body.
  assert.equal(replayDecision({ method: 'POST', route: '/trade/copy', status: 201, body: { ok: true, data: {}, error: null } }), 'replay');
});

test('route overrides apply to one route only, whatever the API prefix', async () => {
  const { replayDecision } = await import('../src/middlewares/idempotency-policy');
  const body = err(422, 'NO_USABLE_SIGNALS').body;
  assert.equal(replayDecision({ method: 'POST', route: '/api/v1/markets/generate', status: 422, body }), 'release');
  assert.equal(replayDecision({ method: 'POST', route: '/traces/verify', status: 422, body }), 'replay');
  assert.equal(replayDecision({ method: 'GET', route: '/markets/generate', status: 422, body }), 'replay');
});

test('an unclassified code is released only for temporary statuses', async () => {
  const { replayDecision } = await import('../src/middlewares/idempotency-policy');
  const decide = (status: number) => replayDecision({ method: 'POST', route: '/x', status, body: err(status, 'NOT_A_REAL_CODE').body });
  assert.equal(decide(429), 'release');
  assert.equal(decide(422), 'replay');
});

test('every code is classified exactly once', async () => {
  const { RETRYABLE_CODES, TERMINAL_CODES, ROUTE_OVERRIDES } = await import('../src/middlewares/idempotency-policy');
  const both = [...RETRYABLE_CODES].filter((c) => TERMINAL_CODES.has(c));
  assert.deepEqual(both, []);
  for (const [route, codes] of Object.entries(ROUTE_OVERRIDES)) {
    for (const code of Object.keys(codes)) {
      assert.ok(RETRYABLE_CODES.has(code) || TERMINAL_CODES.has(code), `${route}: override for unclassified code ${code}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Through the middleware
// ---------------------------------------------------------------------------

function memoryStore() {
  const rows = new Map<string, Rec & { k: string }>();
  const k = (s: { scope: string; method: string; route: string; key: string }) => `${s.scope}|${s.method}|${s.route}|${s.key}`;
  const store: import('../src/middlewares/idempotency.middleware').IdempotencyStore = {
    async claim(s, row) {
      if ([...rows.values()].some((r) => r.k === k(s))) return null;
      rows.set(row.id, { k: k(s), id: row.id, fingerprint: row.fingerprint, status: 'IN_PROGRESS', lockedUntil: row.lockedUntil, expiresAt: row.expiresAt, responseCode: null, responseBody: null, responseHeaders: null });
      return row.id;
    },
    async find(s) { return [...rows.values()].find((r) => r.k === k(s)) ?? null; },
    async takeOver() { return false; },
    async complete(id, code, body, headers) {
      const r = rows.get(id);
      if (r) Object.assign(r, { status: 'COMPLETED', responseCode: code, responseBody: JSON.parse(JSON.stringify(body)), responseHeaders: headers });
    },
    async release(id) { rows.delete(id); },
    async purgeExpired() { return 0; },
  };
  return { store, rows };
}

async function guardedApp(mw: Mw, respond: (n: number) => { status: number; body: unknown }) {
  const { default: express } = await import('express');
  const app = express();
  app.use(express.json());
  let calls = 0;
  app.post('/traces/:id/unlock', mw.idempotent(), (_req, res) => {
    calls++;
    const { status, body } = respond(calls);
    res.status(status).json(body);
  });
  return { app, calls: () => calls };
}

async function serve(app: any, fn: (base: string) => Promise<void>) {
  const server = app.listen(0);
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { server.close(); }
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const unlock = (base: string) =>
  fetch(`${base}/traces/42/unlock`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'k1' }, body: '{}' });

test('PAYMENT_NOT_FOUND: the same key succeeds once the payment is indexed', async () => {
  const mw = await import('../src/middlewares/idempotency.middleware');
  const { store, rows } = memoryStore();
  const prev = mw.setIdempotencyStore(store);
  try {
    const { app, calls } = await guardedApp(mw, (n) =>
      n === 1 ? err(402, 'PAYMENT_NOT_FOUND') : { status: 200, body: { ok: true, data: { unlocked: true }, error: null } });
    await serve(app, async (base) => {
      assert.equal((await unlock(base)).status, 402);
      await settle();
      assert.equal(rows.size, 0, 'key must be released');

      const retry = await unlock(base);
      assert.equal(retry.status, 200);
      assert.equal(retry.headers.get('idempotent-replayed'), null);
      assert.equal(calls(), 2);
      await settle();

      const again = await unlock(base);
      assert.equal(again.headers.get('idempotent-replayed'), 'true');
      assert.equal(calls(), 2, 'the success is now replayed, not re-run');
    });
  } finally { mw.setIdempotencyStore(prev); }
});

test('a terminal error is still replayed', async () => {
  const mw = await import('../src/middlewares/idempotency.middleware');
  const prev = mw.setIdempotencyStore(memoryStore().store);
  try {
    const { app, calls } = await guardedApp(mw, () => err(409, 'PAYMENT_ALREADY_USED'));
    await serve(app, async (base) => {
      await unlock(base);
      await settle();
      const again = await unlock(base);
      assert.equal(again.status, 409);
      assert.equal(again.headers.get('idempotent-replayed'), 'true');
      assert.equal(calls(), 1);
    });
  } finally { mw.setIdempotencyStore(prev); }
});

// ---------------------------------------------------------------------------
// Coverage: every code a guarded route can emit has a decision
// ---------------------------------------------------------------------------

const SRC = path.resolve(process.cwd(), 'src');

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(candidate)) return candidate;
  return null;
}

/** Every source file a module can reach through relative imports. */
function importClosure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
      const target = resolveImport(file, m[1]);
      if (target) stack.push(target);
    }
  }
  return seen;
}

/** Controller modules whose handlers sit behind `idempotent(...)` in src/routes. */
function guardedControllers(): { controllers: Set<string>; handlers: string[] } {
  const controllers = new Set<string>();
  const handlers: string[] = [];
  const routesDir = path.join(SRC, 'routes');
  for (const name of fs.readdirSync(routesDir).filter((f) => f.endsWith('.ts'))) {
    const file = path.join(routesDir, name);
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n').filter((l) => l.includes('idempotent('))) {
      const handler = /,\s*([A-Za-z0-9_]+)\s*\)\s*;?\s*$/.exec(line)?.[1];
      assert.ok(handler, `cannot find the handler of: ${line.trim()}`);
      handlers.push(handler);
      const imp = new RegExp(`import\\s*\\{[^}]*\\b${handler}\\b[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`).exec(text);
      const target = imp && resolveImport(file, imp[1]);
      assert.ok(target, `${name}: no import found for handler ${handler}`);
      controllers.add(target);
    }
  }
  return { controllers, handlers };
}

/** Error codes thrown or sent anywhere in the given files. */
function emittedCodes(files: Iterable<string>): Map<string, string> {
  const SNAKE = "['\"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['\"`]";
  const patterns = [
    // new AppError(404, 'X'), sendError(res, 409, 'X'), fail('X'), new ExitError('X'), copyTradeError('X')
    new RegExp(`(?:AppError|sendError|[A-Za-z]*(?:Error|Err|fail|Fail)[A-Za-z]*)\\(\\s*(?:res\\s*,\\s*)?(?:\\d{3}\\s*,\\s*)?${SNAKE}`, 'g'),
    // class FooError extends AppError { constructor() { super(409, 'X', ...) } }
    new RegExp(`super\\(\\s*\\d{3}\\s*,\\s*${SNAKE}`, 'g'),
  ];
  const found = new Map<string, string>();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const re of patterns) for (const m of text.matchAll(re)) if (!found.has(m[1])) found.set(m[1], path.relative(SRC, file));
  }
  return found;
}

test('the scan sees the guarded routes from the issue', () => {
  const { handlers } = guardedControllers();
  for (const expected of ['unlockTrace', 'setSpendingAllowance', 'verifyTrace', 'initiateCopyTrade', 'confirmCopyTrade',
    'triggerMarketGeneration', 'reserve', 'commit', 'release', 'runRiskPortfolio']) {
    assert.ok(handlers.includes(expected), `${expected} is no longer found behind idempotent()`);
  }
});

test('every error code a guarded route can emit is classified as terminal or retryable', async () => {
  const policy: Policy = await import('../src/middlewares/idempotency-policy');
  const { controllers } = guardedControllers();
  const emitted = emittedCodes(importClosure([...controllers]));
  assert.ok(emitted.size > 50, `scan looks broken: only ${emitted.size} codes found`);
  // These are what the issue describes; the scan must at least see them.
  for (const code of ['PAYMENT_NOT_FOUND', 'PAYMENT_CLAIM_IN_PROGRESS', 'LLM_RATE_LIMITED', 'UPSTREAM_SATURATED']) {
    assert.ok(emitted.has(code), `scan did not find ${code}`);
  }
  const missing = [...emitted]
    .filter(([code]) => !policy.RETRYABLE_CODES.has(code) && !policy.TERMINAL_CODES.has(code))
    .map(([code, file]) => `${code} (${file})`);
  assert.deepEqual(missing, [], 'classify these in src/middlewares/idempotency-policy.ts: RETRYABLE_CODES (temporary) or TERMINAL_CODES (final)');
});

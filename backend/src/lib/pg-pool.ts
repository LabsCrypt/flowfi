import pg from 'pg';
import logger from '../logger.js';
import {
  dbPoolConnections,
  dbPoolMaxConnections,
  dbQueryDuration,
  registerDbPoolStatsProvider,
} from './metrics.js';

import { describe, it, expect } from 'vitest'
import { CID } from 'multiformats/cid'
import { sha256 } from 'multiformats/hashes/sha2'
import * as raw from 'multiformats/codecs/raw'
import * as dagPb from '@ipld/dag-pb'
import { CarWriter } from '@ipld/car'
import { verifyCarStream } from './verifyCid'

const enc = (s: string) => new TextEncoder().encode(s)
type Block = { cid: CID; bytes: Uint8Array }

async function rawBlock(s: string): Promise<Block> {
  const bytes = enc(s)
  return { cid: CID.createV1(raw.code, await sha256.digest(bytes)), bytes }
}
async function parentBlock(children: Block[]): Promise<Block> {
  const bytes = dagPb.encode({ Links: children.map((c) => ({ Hash: c.cid, Name: '', Tsize: c.bytes.length })) })
  return { cid: CID.createV1(dagPb.code, await sha256.digest(bytes)), bytes }
}
async function* makeCar(root: CID, blocks: Block[]): AsyncGenerator<Uint8Array> {
  const { writer, out } = CarWriter.create([root])
  const chunks: Uint8Array[] = []
  const done = (async () => { for await (const c of out) chunks.push(c) })()
  for (const b of blocks) await writer.put(b)
  await writer.close(); await done
  yield* chunks
}

describe('verifyCarStream', () => {
  it('accepts a valid single block', async () => {
    const a = await rawBlock('hello')
    expect(await verifyCarStream(a.cid, makeCar(a.cid, [a]))).toMatchObject({ ok: true, blocks: 1 })
  })
  it('accepts a valid multi-block DAG', async () => {
    const a = await rawBlock('a'), b = await rawBlock('b'), p = await parentBlock([a, b])
    expect(await verifyCarStream(p.cid, makeCar(p.cid, [p, a, b]))).toMatchObject({ ok: true, blocks: 3 })
  })
  it('detects substituted content under the right CID', async () => {
    const a = await rawBlock('hello')
    const evil = { cid: a.cid, bytes: enc('HELLO') }
    expect(await verifyCarStream(a.cid, makeCar(a.cid, [evil]))).toMatchObject({ ok: false, reason: 'hash_mismatch' })
  })
  it('detects a corrupted child block', async () => {
    const a = await rawBlock('a'), b = await rawBlock('b'), p = await parentBlock([a, b])
    const bad = { cid: b.cid, bytes: enc('x') }
    expect(await verifyCarStream(p.cid, makeCar(p.cid, [p, a, bad]))).toMatchObject({ ok: false, reason: 'hash_mismatch' })
  })
  it('detects missing blocks', async () => {
    const a = await rawBlock('a'), b = await rawBlock('b'), p = await parentBlock([a, b])
    expect(await verifyCarStream(p.cid, makeCar(p.cid, [p, a]))).toMatchObject({ ok: false, reason: 'missing_blocks' })
  })
  it('rejects a CAR whose root is a different CID', async () => {
    const a = await rawBlock('a'), b = await rawBlock('b')
    expect(await verifyCarStream(a.cid, makeCar(b.cid, [b]))).toMatchObject({ ok: false, reason: 'invalid_car' })
  })
  it('enforces the size cap', async () => {
    const a = await rawBlock('hello')
    expect(await verifyCarStream(a.cid, makeCar(a.cid, [a]), { maxBytes: 2 })).toMatchObject({ ok: false, reason: 'too_large' })
  })
  it('reports garbage input as invalid_car, not a crash', async () => {
    const a = await rawBlock('a')
    async function* junk() { yield enc('not a car') }
    expect((await verifyCarStream(a.cid, junk())).ok).toBe(false)
  })
})

const parsePositiveIntegerEnv = (name: string, defaultValue: number): number => {
  const rawValue = process.env[name];

  if (!rawValue) return defaultValue;

  const parsedValue = Number.parseInt(rawValue, 10);

  return Number.isInteger(parsedValue) && parsedValue > 0 ? parsedValue : defaultValue;
};

export const createPgPoolConfig = (overrides?: Partial<pg.PoolConfig>): pg.PoolConfig => ({
  connectionString: process.env.DATABASE_URL,
  max: parsePositiveIntegerEnv('PG_POOL_MAX', 20),
  idleTimeoutMillis: parsePositiveIntegerEnv('PG_IDLE_TIMEOUT_MS', 10_000),
  connectionTimeoutMillis: parsePositiveIntegerEnv('PG_CONNECTION_TIMEOUT_MS', 2_000),
  statement_timeout: parsePositiveIntegerEnv('PG_STATEMENT_TIMEOUT_MS', 30_000),
  ...overrides,
});

/**
 * Snapshot of the pool counts, in the shape the admin API and the Prometheus
 * gauges consume.
 *
 * `waitingCount` is the number to alert on: a non-zero value means callers are
 * queued for a connection, which surfaces as request latency long before the
 * pool would be considered "full".
 */
export interface PoolMetrics {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}

export function getPoolMetrics(pool: pg.Pool): PoolMetrics {
  return {
    totalCount: pool.totalCount ?? 0,
    idleCount: pool.idleCount ?? 0,
    waitingCount: pool.waitingCount ?? 0,
  };
}

/**
 * Publish the legacy labelled `flowfi_db_pool_connections{state=…}` gauge.
 *
 * The three per-state gauges (`flowfi_db_pool_*_connections`) are sampled at
 * scrape time instead; this helper keeps the older aggregate series populated
 * for dashboards/alerts that were built against it before the split.
 */
export function publishPoolMetrics(pool: pg.Pool): void {
  const { totalCount, idleCount, waitingCount } = getPoolMetrics(pool);
  dbPoolConnections.set({ state: 'total' }, totalCount);
  dbPoolConnections.set({ state: 'idle' }, idleCount);
  dbPoolConnections.set({ state: 'waiting' }, waitingCount);
  dbPoolMaxConnections.set(pool.options?.max ?? 0);
}


/**
 * Reduce a SQL statement to a low-cardinality operation label.
 *
 * Raw SQL would be a terrible Prometheus label (one series per query, ever), so
 * statements are bucketed by verb and target table.
 */
export function labelForQuery(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const verb = /^([a-z]+)/i.exec(normalized)?.[1]?.toUpperCase() ?? 'OTHER';

  const target =
    /(?:\bfrom\b|\binto\b|\bupdate\b|\btable\b)\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(
      normalized,
    )?.[1] ?? '';

  return target ? `${verb}:${target}` : verb;
}

/**
 * Time every query issued through the pool.
 *
 * Prisma's driver-adapter setup does not emit query events, so the pool is the
 * only reliable measurement point — and it captures queue wait time as well as
 * execution, which is what an operator needs to attribute latency to.
 */
export function instrumentPoolQueryTiming(pool: pg.Pool): void {
  const original = pool.query?.bind(pool) as
    | ((...args: unknown[]) => unknown)
    | undefined;
  if (typeof original !== 'function') return;

  pool.query = ((...args: unknown[]) => {
    const startedAt = process.hrtime.bigint();
    const operation = labelForQuery(
      typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string })?.text ?? ''),
    );

    const record = () => {
      dbQueryDuration.observe({ operation }, Number(process.hrtime.bigint() - startedAt) / 1e9);
    };

    let result: unknown;
    try {
      result = original(...args);
    } catch (err) {
      record();
      throw err;
    }

    if (result && typeof (result as Promise<unknown>).then === 'function') {
      return (result as Promise<unknown>).then(
        (value) => {
          record();
          return value;
        },
        (err: unknown) => {
          record();
          throw err;
        },
      );
    }

    record();
    return result;
  }) as typeof pool.query;
}

const POOL_METRICS_INTERVAL_MS = Number(
  process.env.PG_POOL_METRICS_INTERVAL_MS ?? 5_000,
);

export const createPgPool = (overrides?: Partial<pg.PoolConfig>): pg.Pool => {
  const pool = new pg.Pool(createPgPoolConfig(overrides));

  instrumentPoolQueryTiming(pool);

  // Scrape-time sampling: the dedicated pool gauges read the live counts via
  // the registered provider on every `/metrics` request, so the scrape always
  // reflects the pool at that instant (no stale interval-sampled values).
  registerDbPoolStatsProvider(() => {
    const { totalCount, idleCount, waitingCount } = getPoolMetrics(pool);
    return { total: totalCount, idle: idleCount, waiting: waitingCount };
  });

  // `totalCount`/`idleCount`/`waitingCount` are mutated only by pg itself, so a
  // low-frequency sampler keeps the legacy labelled gauge fresh without adding
  // per-query overhead. `unref` keeps the timer from holding the process open.
  const sampler = setInterval(() => publishPoolMetrics(pool), POOL_METRICS_INTERVAL_MS);
  sampler.unref?.();

  publishPoolMetrics(pool);

  return pool;
};

export interface DrainPgPoolOptions {
  /**
   * Maximum time to wait for in-flight queries to flush before giving up.
   * Defaults to `PG_POOL_DRAIN_TIMEOUT_MS`, falling back to 30s so a wedged
   * query can never hold container teardown open indefinitely.
   */
  timeoutMs?: number;
}

/**
 * Gracefully drain a pg pool during process shutdown (SIGTERM/SIGINT).
 *
 * `pool.end()` closes every idle client immediately and waits for clients with
 * in-flight queries to finish before closing them, which prevents abruptly
 * killed containers from leaving dangling connections for Postgres to reap via
 * server-side keepalives. The wait is bounded: on timeout the promise rejects
 * and callers should still force-exit so the process cannot hang.
 *
 * Rejects (rather than swallowing) when `pool.end()` itself fails or the
 * timeout elapses, so shutdown exit codes can reflect the failure.
 */
export async function drainPgPool(pool: pg.Pool, options: DrainPgPoolOptions = {}): Promise<void> {
  const timeoutMs =
    options.timeoutMs ?? parsePositiveIntegerEnv('PG_POOL_DRAIN_TIMEOUT_MS', 30_000);

  logger.info('Draining database pool...');

  await Promise.race([
    pool.end(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`pg pool drain timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);

  logger.info('Database pool drained.');
}

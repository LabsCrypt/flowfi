/**
 * Issue #1998: `.env` has to be loaded before any module reads process.env at
 * import time. A dotenv.config() in the entry point's body runs too late, so
 * the bootstrap now lives in a module imported first.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
}));

vi.mock('dotenv', () => ({
  default: { config: mocks.config },
}));

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

describe('environment preload (#1998)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('loads .env as soon as the preload module is imported', async () => {
    await import('../src/config/dotenv.js');

    expect(mocks.config).toHaveBeenCalledTimes(1);
  });

  it('imports the preload before otel and app in the entry point', () => {
    const entry = source('../src/index.ts');
    const preload = entry.indexOf('./config/dotenv.js');
    const otel = entry.indexOf('./lib/otel.js');
    const app = entry.indexOf('./app.js');

    expect(preload).toBeGreaterThan(-1);
    expect(preload).toBeLessThan(otel);
    expect(preload).toBeLessThan(app);
    // The late, body-level call must be gone.
    expect(entry).not.toMatch(/^\s*dotenv\.config\(\);/m);
  });

  it('imports the preload from otel as well, for direct consumers', () => {
    expect(source('../src/lib/otel.ts')).toContain("import '../config/dotenv.js'");
  });
});

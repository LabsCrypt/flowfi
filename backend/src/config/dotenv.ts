/**
 * Earliest-possible `.env` bootstrap (issue #1998).
 *
 * Static ESM imports are evaluated in source order, but a `dotenv.config()`
 * in the *body* of the entry point only runs after every imported module has
 * already executed its top-level code. Several modules read `process.env` at
 * load time (Redis URL, CORS options, SSE limits, telemetry), so the env has
 * to be populated by a module imported before all of them.
 *
 * Import this module first in `src/index.ts` (and in `src/lib/otel.ts`, which
 * can also be imported on its own) to make that guarantee hold.
 */
import dotenv from 'dotenv';

dotenv.config();

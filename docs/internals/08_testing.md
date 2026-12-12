# Testing and Performance

## Test database isolation

- Standard tests run against `zeke_desktop_test` on the local Postgres 18 container
  (`127.0.0.1:54320`), created and migrated automatically by
  `packages/db/src/prepareTestDatabase.ts` (query-plan `EXPLAIN` tests use their own dedicated
  migrated database via `atPlanDatabase`).
- Tests **never** touch the development database `zeke_desktop` (`refuseDevelopmentDatabase` in
  `@zeke/db/testing` enforces this).
- Every git worktree on a machine shares `zeke_desktop_test`. If two worktrees run `pnpm check`
  concurrently with different Drizzle migrations, `prepareTestDatabase` drops and remakes the test
  DB on alternate runs — re-running after the other finishes recovers cleanly.

## Rules that keep `pnpm check` fast

Slowness is a bug. If a test suite or command drags, find and fix the bottleneck instead of raising
global timeouts.

1. **Shared module graph (`isolate: false`):** `apps/server`, `packages/db`, and `packages/shared`
   run Vitest with `isolate: false` for speed. **Never** mock modules, stub globals, or mutate
   `process.env` in those suites, and always restore every spy after its test. (`apps/desktop` keeps
   isolation because renderer modules hold state and tests mock modules.)
2. **One Postgres pool per route test:** Route tests use `makeSignInServer` with
   `makeScopedDatabaseForTests` / `makeScopedAuthDatabaseForTests` so one pool serves the test file
   instead of opening thousands of per-request Postgres connections.
3. **Query plan tests (`EXPLAIN`):** Run inside `atPlanDatabase` (a dedicated migrated DB) and call
   `analyzePlanDatabase` first. Never `ANALYZE` or `REINDEX` the shared `zeke_desktop_test` DB, and
   seed enough rows that the asserted index wins decisively rather than by a random-ID tie.
4. **Bulk inserts in tests:** Helpers like `insertMessagesForTests` compute per-channel starting
   state once in a `MATERIALIZED` CTE — never in a per-row correlated subquery that degrades to full
   table scans on small stats.
5. **Parallel contention timeouts:** Under `pnpm check`, Turborepo runs all packages' tests in
   parallel (jsdom workers beside Postgres tests). Give genuinely heavy multi-round race tests
   explicit room (`timeout * 3`) instead of flaky 10s defaults.

## Specialized checks

- **`pnpm --filter @zeke/desktop electron-check`:** Runs cache tests inside the real Electron Node
  binary plus `scripts/electron-check.mjs` (proving `node:sqlite` and global `WebSocket` `headers`
  work in Electron's main process, and that a SIGTERM quit still exits while `before-quit` holds
  for a doc save; runs under `xvfb-run` in CI).
- **`pnpm --filter @zeke/desktop cache-benchmark`:** Benchmarks SQLite cache queries on a 1M-message
  dataset (`--messages`, `--channels`, `--huge`). Run after changing cache SQL or indexes.
- **`pnpm --filter @zeke/server live:check`:** Verifies live Durable Object WebSockets, hibernation,
  and heartbeats against `pnpm alchemy dev` ([docs/operations/live-check.md](../operations/live-check.md)).
- **`pnpm --filter @zeke/db exec drizzle-kit check`:** Verifies Drizzle migration snapshot integrity.

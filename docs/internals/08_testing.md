# Testing and Performance

## Test database isolation

- Standard tests run against `zeke_desktop_test` on the local Postgres 18 container
  (`127.0.0.1:54320`), created and migrated automatically by
  `packages/db/src/prepareTestDatabase.ts` with `synchronous_commit = off` (query-plan `EXPLAIN`
  tests reuse one migrated per-worker database via `atPlanDatabase`, truncated between tests; tests
  that mutate schema/constraints use `atDisposablePlanDatabase`).
- Tests **never** touch the development database `zeke_desktop` (`refuseDevelopmentDatabase` in
  `@zeke/db/testing` enforces this).
- Every git worktree on a machine shares `zeke_desktop_test`. If two worktrees run `pnpm check`
  concurrently with different Drizzle migrations, `prepareTestDatabase` drops and remakes the test
  DB on alternate runs — re-running after the other finishes recovers cleanly.

## Rules that keep `pnpm check` fast

Slowness is a bug. If a test suite or command drags, find and fix the bottleneck instead of raising
global timeouts.

1. **Shared module graph (`isolate: false`):** `apps/server`, `packages/db`, `packages/shared`,
   `packages/doc-sync`, `apps/mobile`, and `apps/desktop`'s `node` project run Vitest with
   `isolate: false` for speed. **Never** mock modules, stub globals, or mutate `process.env` in
   those suites, and always restore every spy after its test. (`apps/desktop`'s `isolated` project
   isolates renderer `.test.tsx` files and the explicit `isolatedNodeTests` list, as does
   `apps/mobile`'s for the board page's tests; `packages/doc-format` keeps isolation so its jsdom
   file does not leak DOM globals into Node tests; `packages/doc-editor` and `packages/board-editor`
   run in jsdom.)
2. **One Postgres pool per route test:** Route tests use `makeSignInServer` with
   `makeScopedDatabaseForTests` / `makeScopedAuthDatabaseForTests` so one pool serves the test file
   instead of opening thousands of per-request Postgres connections.
3. **Mobile tests run on Node with real SQLite:** `apps/mobile` unit tests import only plain
   TypeScript (`src/lib`, `src/state`) — never React Native — run `cacheDb.ts` against `node:sqlite`
   so real SQL and migrations are tested, and build `virtual:doc-editor-html` lazily on demand.
4. **Query plan tests (`EXPLAIN`):** Run inside `atPlanDatabase` (a dedicated migrated DB) and call
   `analyzePlanDatabase` first. Never `ANALYZE` or `REINDEX` the shared `zeke_desktop_test` DB, and
   seed enough rows that the asserted index wins decisively rather than by a random-ID tie.
5. **Bulk inserts in tests:** Helpers like `insertMessagesForTests` compute per-channel starting
   state once in a `MATERIALIZED` CTE — never in a per-row correlated subquery that degrades to full
   table scans on small stats.
6. **Parallel contention timeouts:** Under `pnpm check`, Turborepo runs all packages' tests in
   parallel (jsdom workers beside Postgres tests). Give genuinely heavy multi-round race tests
   explicit room (`timeout * 3`) instead of flaky 10s defaults.
7. **No wall-clock expiration dates:** Never hardcode a calendar date (such as `"2026-12-31"`,
   `"2030-01-01"`, or `"2099-01-01"`) for a test value compared against the live clock (`Date.now()`,
   `new Date()`, `todayInputValue()`, or Postgres `now()`). Compute relative dates from `now`, or
   freeze `Date` in an isolated suite (`vi.useFakeTimers({ toFake: ["Date"] })`). CI's
   `test-future-clock` job runs non-DB tests with `scripts/test-future-clock.mjs` (+100 years) to
   catch regressions on the PR.

## Specialized checks

- **`pnpm --filter @zeke/desktop electron-check`:** Runs `Cache` and `StudioStore` SQLite tests
  inside the real Electron Node binary plus `scripts/electron-check.mjs` — proving `node:sqlite`,
  global `WebSocket` `headers`, Electron `net.WebSocket` binary doc sync, `webContents.copyImageAt`
  for GIF/WebP clipboard writes, SIGTERM exit while `before-quit` holds for a doc save, and (with
  `--require-built` in CI) the emitted `out/main/` bundles (`runner`, `studioSheetsWorker` +
  IronCalc WASM, `studioIndexWorker`). Runs under `xvfb-run` in CI.
- **`pnpm --filter @zeke/desktop cache-benchmark`:** Benchmarks SQLite cache queries on a 1M-message
  dataset (`--messages`, `--channels`, `--huge`). Run after changing cache SQL or indexes.
- **`pnpm --filter @zeke/server live:check`:** Verifies live Durable Object WebSockets, hibernation,
  and heartbeats against `pnpm alchemy dev` ([docs/operations/live-check.md](../operations/live-check.md)).
- **`pnpm --filter @zeke/db exec drizzle-kit check`:** Verifies Drizzle migration snapshot integrity.

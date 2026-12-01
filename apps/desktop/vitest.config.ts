import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// At least two workers. Vitest's default, one fewer than the CPUs, is one
// on CI's two-CPU runner, where this package's tests are the longest task
// of `pnpm test` and the database packages' tests finish well before them:
// one worker left the second CPU idle for minutes.
//
// Not `isolate: false`, as the server and database packages have: here
// modules keep state across files (formatters built in the time zone a
// file stubs, the message bar's store, the recent emoji), and test files
// mock modules, so files failed by the order they ran in.
//
// 15 seconds a test, not Vitest's 5: on CI's two CPUs these tests share the
// machine with the server and database packages', and a heavy one (uploads
// of several 8 MiB files) ran past 5 seconds there while taking about one
// alone. A test that needs longer than this has slowed down: cut its time.
export default defineConfig({
  test: { maxWorkers: Math.max(2, availableParallelism() - 1), testTimeout: 15_000 },
});

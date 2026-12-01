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
export default defineConfig({
  test: { maxWorkers: Math.max(2, availableParallelism() - 1) },
});

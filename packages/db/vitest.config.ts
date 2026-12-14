import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The test files of a worker share one module graph (`isolate: false`), so
// each file no longer imports Effect, Drizzle and the rest afresh: about a
// third of this package's test CPU. It holds because no test here mocks a
// module or stubs a global or an environment variable, and every spy is
// restored after its test; see AGENTS.md's Commands.
//
// At most four workers: `pnpm test` runs this package's tests beside the
// other database package's, on one local Postgres, and nine workers each
// overloaded it until race tests timed out.
//
// A test that names no timeout gets the package's `timeout` (10 seconds,
// `test/testDatabase.ts`), not Vitest's 5: beside the server's and the
// desktop's tests, a short test of many round trips took over 5.
//
// The global setup creates and migrates the test database
// (`src/prepareTestDatabase.ts`); no test uses the development database.
export default defineConfig({
  test: {
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["./test/setup.ts"],
    isolate: false,
    maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
    testTimeout: 10_000,
  },
});

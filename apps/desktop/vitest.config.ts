import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Node test files that use `vi.mock`, `vi.stubEnv`, `vi.stubGlobal`, or `TZ`
// stay isolated; the other ~150 Node files share one module graph per worker
// (`isolate: false`), avoiding repeated Effect/SQLite/@zeke/shared cold loads.
const isolatedNodeTests = [
  "test/Drafts.test.ts",
  "test/StudioBoardPermissions.test.ts",
  "test/StudioProviderEnv.test.ts",
  "test/formattingWork.test.ts",
  "test/messageFileLists.test.ts",
  "test/messageGroups.test.ts",
  "test/missionControlSensors.test.ts",
  "test/privateFile.test.ts",
  "test/quarantine.test.ts",
  "test/queueFiles.test.ts",
  "test/relativeTime.test.ts",
  "test/threadWords.test.ts",
  "test/windowDrafts.test.ts",
];

// Under `scripts/test-future-clock.mjs`, JS `Date.now()` is shifted +100 years
// while OS filesystem `stat.mtimeMs` stays real, so crash-sweeper tests that
// compare the two cannot run under a JS-only clock shift.
const futureClockExcluded =
  process.env["ZEKE_TEST_FUTURE_CLOCK"] === "1" ? ["test/MessageFiles.test.ts"] : [];

// At least two workers. Vitest's default, one fewer than the CPUs, is one
// on CI's two-CPU runner, where this package's tests are the longest task
// of `pnpm test` and the database packages' tests finish well before them:
// one worker left the second CPU idle for minutes.
//
// Renderer `.test.tsx` files stay `isolate: true` because renderer modules
// keep state across files (formatters built in a stubbed time zone, the
// message bar's store, recent emoji) and test helpers install DOM shims and
// stub `window.zeke`.
export default defineConfig({
  test: {
    maxWorkers: Math.min(6, Math.max(2, availableParallelism() - 1)),
    testTimeout: 15_000,
    projects: [
      {
        test: {
          name: "node",
          include: ["test/**/*.test.ts"],
          exclude: [...isolatedNodeTests, ...futureClockExcluded],
          isolate: false,
        },
      },
      {
        test: {
          name: "isolated",
          include: ["test/**/*.test.tsx", ...isolatedNodeTests],
          isolate: true,
        },
      },
    ],
  },
});

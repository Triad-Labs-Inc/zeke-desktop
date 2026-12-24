import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Node test files that use `vi.mock`, `vi.stubEnv`, `vi.stubGlobal`, or `TZ`
// stay isolated; the other ~150 Node files share one module graph per worker
// (`isolate: false`), avoiding repeated Effect/SQLite/@zeke/shared cold loads.
const isolatedNodeTests = [
  "test/StudioBoardPermissions.test.ts",
  "test/StudioProviderEnv.test.ts",
  "test/formattingWork.test.ts",
  "test/messageFileLists.test.ts",
  "test/messageGroups.test.ts",
  "test/privateFile.test.ts",
  "test/quarantine.test.ts",
  "test/queueFiles.test.ts",
  "test/relativeTime.test.ts",
  "test/threadWords.test.ts",
];

// Renderer `.test.tsx` files that use `vi.mock`, `vi.stubGlobal`, `vi.stubEnv`,
// `TZ`, fake timers / `Date.now` stubs, `Object.defineProperty` on DOM/global
// prototypes, or mutate shared module stores stay isolated; the remaining clean
// renderer tests share one jsdom + React module graph per worker (`isolate: false`).
const isolatedRendererTests = [
  "test/StudioBoardUi.test.tsx",
  "test/StudioDiffAndPrUi.test.tsx",
  "test/StudioFilesAndPreviewUi.test.tsx",
  "test/StudioOnboardingUi.test.tsx",
  "test/StudioPrivateDocUi.test.tsx",
  "test/StudioRendererStore.test.tsx",
  "test/StudioSheetsGridUi.test.tsx",
  "test/StudioSlidesEditorUi.test.tsx",
  "test/StudioUi.test.tsx",
  "test/customEmojiWindow.test.tsx",
  "test/directMessages.test.tsx",
  "test/docComments.test.tsx",
  "test/inboxView.test.tsx",
  "test/linkPreviews.test.tsx",
  "test/live.test.tsx",
  "test/messageDeletes.test.tsx",
  "test/messageEdits.test.tsx",
  "test/messageFilesWindow.test.tsx",
  "test/messageReactions.test.tsx",
  "test/messages.test.tsx",
  "test/quickSwitcherModal.test.tsx",
  "test/spaceBoardUi.test.tsx",
  "test/spaceSheetsUi.test.tsx",
  "test/threadPanel.test.tsx",
  "test/unreadMarks.test.tsx",
];

// At least two workers. Vitest's default, one fewer than the CPUs, is one
// on CI's two-CPU runner, where this package's tests are the longest task
// of `pnpm test` and the database packages' tests finish well before them:
// one worker left the second CPU idle for minutes.
export default defineConfig({
  test: {
    maxWorkers: Math.min(6, Math.max(2, availableParallelism() - 1)),
    testTimeout: 15_000,
    projects: [
      {
        test: {
          name: "node",
          include: ["test/**/*.test.ts"],
          exclude: isolatedNodeTests,
          isolate: false,
        },
      },
      {
        test: {
          name: "renderer",
          include: ["test/**/*.test.tsx"],
          exclude: isolatedRendererTests,
          environment: "jsdom",
          setupFiles: ["./test/rendererSetup.tsx"],
          isolate: false,
        },
      },
      {
        test: {
          name: "isolated",
          include: [...isolatedRendererTests, ...isolatedNodeTests],
          isolate: true,
        },
      },
    ],
  },
});

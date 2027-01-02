// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioProject, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import type { StudioChatDiffSummary, StudioChatFileDiff } from "@zeke/shared/studioDiff";
import { parseUnifiedDiff } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus } from "@zeke/shared/studioPrLoop";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioChatPage,
  StudioChatSummary,
  StudioSnapshot,
  StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const payments: StudioProject = {
  projectId: "p-payments",
  name: "Payments Launch",
  tintIndex: 0,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
};

const repo: StudioProjectCodebase = {
  codebaseId: "cb-zeke",
  projectId: payments.projectId,
  name: "zeke-desktop",
  rootPath: "/Users/ada/workspace/zeke-desktop",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: "/Users/ada/workspace/zeke-desktop/.git",
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: now,
  createdAt: now,
  updatedAt: now,
};

const codingThread: StudioChat = {
  chatId: "c-fix",
  title: "Fix sidebar scroll jump",
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: payments.projectId,
  codebaseId: repo.codebaseId,
  executionMode: "worktree",
  worktreePath: "/studio/worktrees/c-fix/cb-zeke",
  worktreeBranch: "feat/fix-sidebar-scroll-jump",
  status: "active",
  workDir: "/studio/chats/c-fix/work",
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const notesThread: StudioChat = {
  ...codingThread,
  chatId: "c-notes",
  title: "Launch notes",
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
};

const summaryOf = (chat: StudioChat): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

const pageOf = (chat: StudioChat): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages: [],
  runs: [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
});

const diffSummary: StudioChatDiffSummary = {
  hasGitRepo: true,
  workingFolder: "/studio/worktrees/c-fix/cb-zeke",
  branch: "feat/fix-sidebar-scroll-jump",
  baseBranch: "main",
  totalAdditions: 7,
  totalDeletions: 2,
  files: [
    {
      path: "src/sidebar.tsx",
      oldPath: null,
      status: "modified",
      additions: 4,
      deletions: 2,
      binary: false,
      staged: false,
      unstaged: true,
    },
    {
      path: "docs/scroll notes.md",
      oldPath: null,
      status: "untracked",
      additions: 3,
      deletions: 0,
      binary: false,
      staged: false,
      unstaged: true,
    },
  ],
  truncated: false,
  clean: false,
  inspectedAt: now,
};

const sidebarPatch = [
  "--- a/src/sidebar.tsx",
  "+++ b/src/sidebar.tsx",
  "@@ -10,4 +10,6 @@ function Sidebar() {",
  "   const list = useRef(null);",
  "-  list.scrollTop = 0;",
  "-  return list;",
  "+  keepAnchor(list);",
  "+  return list;",
  "+  // stable",
  "+  // done",
  "   }",
  "",
].join("\n");

const fileDiffFor = (filePath: string): StudioChatFileDiff => {
  const patch = filePath === "src/sidebar.tsx" ? sidebarPatch : "@@ -0,0 +1,3 @@\n+a\n+b\n+c\n";
  const file = diffSummary.files.find((entry) => entry.path === filePath)!;
  return {
    path: filePath,
    oldPath: null,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    binary: false,
    truncated: false,
    patch,
    hunks: parseUnifiedDiff(patch).hunks,
  };
};

const prStatus = (overrides: Partial<StudioChatPrStatus> = {}): StudioChatPrStatus => ({
  available: true,
  unavailableReason: null,
  branch: "feat/fix-sidebar-scroll-jump",
  baseBranch: "main",
  hasUncommittedChanges: true,
  aheadCount: 0,
  behindCount: 0,
  hasUpstream: true,
  pr: {
    number: 7,
    title: "Fix sidebar scroll jump",
    url: "https://github.com/example/zeke/pull/7",
    state: "open",
    isDraft: false,
    headSha: "abc1234def",
    mergeable: "MERGEABLE",
    checks: [
      { name: "check", status: "passed", url: "https://ci/1" },
      { name: "typecheck", status: "failed", url: "https://ci/2" },
    ],
    comments: [
      {
        id: "c1",
        author: "greptile-apps[bot]",
        path: "src/sidebar.tsx",
        line: 12,
        body: "keepAnchor can run before layout.",
        url: null,
        createdAt: now,
      },
    ],
  },
  ...overrides,
});

const snapshot = (): StudioSnapshot => ({
  ...emptyStudioSnapshot(scopeA),
  scopeRevision: 1,
  projects: [payments],
  codebases: [repo],
  chats: [summaryOf(codingThread), summaryOf(notesThread)],
});

const mountStudio = async (handlers: Partial<StudioZekeApi> = {}) => {
  const zeke = stubZeke({
    studioSnapshot: snapshot(),
    studioHandlers: {
      getStudioChatPage: (chatId) =>
        Promise.resolve({
          ok: true,
          data: pageOf(chatId === codingThread.chatId ? codingThread : notesThread),
        }),
      getStudioChatDiffSummary: () => Promise.resolve({ ok: true, data: diffSummary }),
      getStudioChatFileDiff: (request) =>
        Promise.resolve({ ok: true, data: fileDiffFor(request.filePath) }),
      ...handlers,
    },
  });
  const user = userEvent.setup();
  render(
    <div className="flex h-[700px] w-[1200px]">
      <StudioSidebar />
      <StudioPage />
    </div>,
  );
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return { zeke, user };
};

const calls = (
  zeke: { studioCalls: ReadonlyArray<{ name: string; args: ReadonlyArray<unknown> }> },
  name: string,
) => zeke.studioCalls.filter((call) => call.name === name);

describe("Diff viewer", () => {
  it("opens from the header pill, lazily reads each file, switches Unified and Split, and expands", async () => {
    const { zeke, user } = await mountStudio();
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));

    const pill = await screen.findByRole("button", { name: /Review 2 changed files/u });
    expect(pill.textContent).toContain("+7");
    expect(pill.textContent).toContain("−2");
    expect(screen.getByRole("button", { name: "Review diff →" })).toBeTruthy();
    // The sidebar row shows the thread's counts too.
    expect(screen.getByText(/7 added and 2 removed lines/u)).toBeTruthy();

    await user.click(pill);
    const pane = await screen.findByRole("complementary", { name: "Changed files" });
    const strip = within(pane).getByRole("group", { name: "Changed files" });
    const newFile = within(strip).getByRole("button", { name: /scroll notes\.md/u });
    expect(within(newFile).getByText("New")).toBeTruthy();
    expect(
      within(strip)
        .getByRole("button", { name: /sidebar\.tsx/u })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    const table = await within(pane).findByRole("table", { name: "Changes in src/sidebar.tsx" });
    expect(table.getAttribute("data-diff-mode")).toBe("unified");
    expect(table.querySelectorAll('[data-diff-line="add"]')).toHaveLength(4);
    expect(table.querySelectorAll('[data-diff-line="del"]')).toHaveLength(2);
    expect(calls(zeke, "getStudioChatFileDiff")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Showing →" })).toBeTruthy();
    expect(within(pane).getByText("Own copy · feat/fix-sidebar-scroll-jump")).toBeTruthy();

    await user.click(within(pane).getByRole("radio", { name: "Split" }));
    const split = within(pane).getByRole("table", { name: "Changes in src/sidebar.tsx" });
    expect(split.getAttribute("data-diff-mode")).toBe("split");
    expect(split.querySelectorAll('[data-diff-side="old"]').length).toBeGreaterThan(0);

    await user.click(newFile);
    await within(pane).findByRole("table", { name: "Changes in docs/scroll notes.md" });
    expect(calls(zeke, "getStudioChatFileDiff").at(-1)?.args[0]).toMatchObject({
      chatId: codingThread.chatId,
      filePath: "docs/scroll notes.md",
    });

    await user.click(within(pane).getByRole("button", { name: "Expand preview" }));
    expect(pane.getAttribute("data-preview-expanded")).toBe("true");
    await user.click(within(pane).getByRole("button", { name: "Back to thread" }));
    expect(pane.getAttribute("data-preview-expanded")).toBeNull();

    await user.click(within(pane).getByRole("button", { name: "Close changed files" }));
    expect(screen.queryByRole("complementary", { name: "Changed files" })).toBeNull();
  });

  it("shows no Git or PR chrome for a project-only thread and never asks for its diff", async () => {
    const { zeke } = await mountStudio();
    await act(() => studioStore.getState().actions.selectChat(notesThread.chatId));
    await screen.findByRole("textbox", { name: "Message Studio" });
    expect(screen.queryByRole("button", { name: /changed file/u })).toBeNull();
    expect(screen.queryByRole("button", { name: "Commit & PR" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Review diff →" })).toBeNull();
    expect(
      calls(zeke, "getStudioChatDiffSummary").filter((call) =>
        JSON.stringify(call.args).includes(notesThread.chatId),
      ),
    ).toEqual([]);
  });
});

describe("Commit & PR panel", () => {
  it.each([
    [
      "Zeke left out of a commit",
      { leftOut: [".env"], addedByHook: [] },
      /^Committed without \.env/,
    ],
    [
      "a Git hook put into a commit",
      { leftOut: [".env"], addedByHook: [".env"] },
      /^This commit holds \.env.*Git hooks added it.*won't push/,
    ],
    [
      "it couldn't check for after a commit",
      { leftOut: [], addedByHook: null },
      /^Committed, but Zeke couldn't check/,
    ],
  ])("says which private files %s", async (_name, files, words) => {
    const { user } = await mountStudio({
      getStudioChatPrStatus: () => Promise.resolve({ ok: true, data: prStatus() }),
      commitStudioChatChanges: () =>
        Promise.resolve({
          ok: true,
          data: { sha: "abc1234", branch: "feat/scroll", ...files },
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    await user.type(await within(panel).findByRole("textbox", { name: "Commit message" }), "Fix");
    await user.click(within(panel).getByRole("button", { name: "Commit" }));
    expect((await within(panel).findByText(words)).getAttribute("role")).toBe("status");
  });

  it("commits, then merges only after the explicit confirmation with the head it showed", async () => {
    const { zeke, user } = await mountStudio({
      getStudioChatPrStatus: () => Promise.resolve({ ok: true, data: prStatus() }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    await within(panel).findByText("Commit changes");
    expect(screen.getByRole("button", { name: /PR #7 · Open/u })).toBeTruthy();

    await user.type(
      within(panel).getByRole("textbox", { name: "Commit message" }),
      "Keep the anchor",
    );
    await user.click(within(panel).getByRole("button", { name: "Commit" }));
    await waitFor(() =>
      expect(calls(zeke, "commitStudioChatChanges")[0]?.args[0]).toMatchObject({
        chatId: codingThread.chatId,
        message: "Keep the anchor",
      }),
    );

    expect(within(panel).getByText("typecheck")).toBeTruthy();
    expect(within(panel).getByText("keepAnchor can run before layout.")).toBeTruthy();

    await user.click(within(panel).getByRole("button", { name: "Merge PR" }));
    expect(calls(zeke, "mergeStudioChatPr")).toEqual([]);
    const confirm = within(panel).getByRole("group", { name: "Confirm merge" });
    expect(within(confirm).getByText("Merge PR #7 into main?")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(within(panel).queryByRole("group", { name: "Confirm merge" })).toBeNull();
    expect(calls(zeke, "mergeStudioChatPr")).toEqual([]);

    await user.click(within(panel).getByRole("button", { name: "Merge PR" }));
    const again = within(panel).getByRole("group", { name: "Confirm merge" });
    await user.click(within(again).getByRole("radio", { name: "Rebase" }));
    await user.click(within(again).getByRole("button", { name: "Confirm merge" }));
    await waitFor(() =>
      expect(calls(zeke, "mergeStudioChatPr")[0]?.args[0]).toMatchObject({
        chatId: codingThread.chatId,
        prNumber: 7,
        expectedHeadSha: "abc1234def",
        method: "rebase",
        confirmed: true,
      }),
    );
  });

  it("puts a follow-up for the failing checks and review comments in the message box", async () => {
    const { user } = await mountStudio({
      getStudioChatPrStatus: () => Promise.resolve({ ok: true, data: prStatus() }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    await user.click(await within(panel).findByRole("button", { name: "Address feedback" }));
    await screen.findByDisplayValue(/Please address the feedback on PR #7\./u);
    // What others wrote stands in it as quotes.
    const quotes = [...document.querySelectorAll("[data-studio-quote]")].map(
      ({ textContent }) => textContent,
    );
    expect(quotes[0]).toBe("typecheck");
    expect(quotes[1]).toContain("greptile-apps[bot] on src/sidebar.tsx:12");
    expect(screen.queryByRole("complementary", { name: "Commit and PR" })).toBeNull();
  });

  it("without GitHub CLI still pushes, and explains what PRs need", async () => {
    const { zeke, user } = await mountStudio({
      getStudioChatPrStatus: () =>
        Promise.resolve({
          ok: true,
          data: prStatus({
            available: false,
            unavailableReason: "no_gh",
            hasUncommittedChanges: false,
            aheadCount: 2,
            pr: null,
          }),
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    expect(
      await within(panel).findByText(
        "Install and sign in to GitHub CLI (gh auth login) to open and track PRs here.",
      ),
    ).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "Open PR" })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Push branch" }));
    await waitFor(() => expect(calls(zeke, "pushStudioChatBranch")).toHaveLength(1));
  });

  it("opens a PR with a title, body, and draft choice", async () => {
    const { zeke, user } = await mountStudio({
      getStudioChatPrStatus: () =>
        Promise.resolve({
          ok: true,
          data: prStatus({ hasUncommittedChanges: false, aheadCount: 1, pr: null }),
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    const title = await within(panel).findByRole<HTMLInputElement>("textbox", { name: "PR title" });
    expect(title.value).toBe("Fix sidebar scroll jump");
    await user.type(
      within(panel).getByRole("textbox", { name: "PR description" }),
      "Keeps the anchor.",
    );
    await user.click(within(panel).getByRole("switch"));
    await user.click(within(panel).getByRole("button", { name: "Open PR" }));
    await waitFor(() =>
      expect(calls(zeke, "createStudioChatPr")[0]?.args[0]).toMatchObject({
        chatId: codingThread.chatId,
        title: "Fix sidebar scroll jump",
        body: "Keeps the anchor.",
        baseBranch: "main",
        draft: true,
      }),
    );
  });

  it("keeps an action error visible after the follow-up status refresh succeeds", async () => {
    const { user } = await mountStudio({
      getStudioChatPrStatus: () => Promise.resolve({ ok: true, data: prStatus() }),
      mergeStudioChatPr: () =>
        Promise.resolve({
          ok: false,
          error: "invalid_state",
          message: "New commits were pushed to this PR since you checked.",
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    await user.click(await within(panel).findByRole("button", { name: "Merge PR" }));
    const confirm = within(panel).getByRole("group", { name: "Confirm merge" });
    await user.click(within(confirm).getByRole("button", { name: "Confirm merge" }));
    expect(
      await within(panel).findByText("New commits were pushed to this PR since you checked."),
    ).toBeTruthy();
  });

  it("shows a stacked PR's actual base branch and cancels confirmation when headSha changes", async () => {
    let headSha = "abc1234def";
    const { user } = await mountStudio({
      getStudioChatPrStatus: () =>
        Promise.resolve({
          ok: true,
          data: prStatus({
            baseBranch: "main",
            pr: {
              ...prStatus().pr!,
              baseBranch: "feat/parent-stack",
              headSha,
            },
          }),
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await user.click(await screen.findByRole("button", { name: "Commit & PR" }));
    const panel = await screen.findByRole("complementary", { name: "Commit and PR" });
    await user.click(await within(panel).findByRole("button", { name: "Merge PR" }));
    const confirm = within(panel).getByRole("group", { name: "Confirm merge" });
    expect(within(confirm).getByText("Merge PR #7 into feat/parent-stack?")).toBeTruthy();

    // New commit lands on GitHub and user refreshes: confirmation must close rather than silently confirming the new SHA.
    headSha = "9998887fff";
    await user.click(within(panel).getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(within(panel).queryByRole("group", { name: "Confirm merge" })).toBeNull(),
    );
  });

  it("shows a retry error state in the diff pane when reading changes fails", async () => {
    await mountStudio({
      getStudioChatDiffSummary: () =>
        Promise.resolve({
          ok: false,
          error: "internal_error",
          message: "Could not inspect this checkout.",
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    act(() => {
      studioStore.getState().actions.openDiffPane(codingThread.chatId);
    });
    const pane = await screen.findByRole("complementary", { name: "Changed files" });
    expect(await within(pane).findByText("Could not inspect this checkout.")).toBeTruthy();
    expect(within(pane).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("does not overlap slow PR status polls and applies responses taking longer than 30s", async () => {
    const pendingReads: Array<(value: { ok: true; data: StudioChatPrStatus }) => void> = [];
    let statusReadCount = 0;
    const { zeke } = await mountStudio({
      getStudioChatPrStatus: () => {
        statusReadCount += 1;
        if (statusReadCount === 1) {
          return Promise.resolve({ ok: true, data: prStatus() });
        }
        return new Promise((resolve) => {
          pendingReads.push(resolve);
        });
      },
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    vi.useFakeTimers();
    try {
      act(() => {
        studioStore.getState().actions.openPrPanel(codingThread.chatId);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(calls(zeke, "getStudioChatPrStatus")).toHaveLength(1);

      // Advance 30s to trigger the first background poll, which stays in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(calls(zeke, "getStudioChatPrStatus")).toHaveLength(2);
      expect(pendingReads).toHaveLength(1);

      // Advance another 60s while poll #2 is still in flight: no overlapping poll should start.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(calls(zeke, "getStudioChatPrStatus")).toHaveLength(2);

      // Multiple focus refreshes while poll #2 is still in flight share the in-flight read
      // and coalesce into a single follow-up read once poll #2 finishes.
      act(() => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(calls(zeke, "getStudioChatPrStatus")).toHaveLength(2);

      // When the slow read finally resolves, its updated PR checks still land in the store,
      // and exactly one coalesced follow-up read starts sequentially.
      const resolveFirstSlow = pendingReads.shift()!;
      await act(async () => {
        resolveFirstSlow({
          ok: true,
          data: prStatus({
            pr: {
              ...prStatus().pr!,
              checks: [
                { name: "check", status: "passed", url: "https://ci/1" },
                { name: "typecheck", status: "passed", url: "https://ci/2" },
              ],
            },
          }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        studioStore
          .getState()
          .prStatuses[codingThread.chatId]?.pr?.checks.every((check) => check.status === "passed"),
      ).toBe(true);
      expect(calls(zeke, "getStudioChatPrStatus")).toHaveLength(3);
      expect(pendingReads).toHaveLength(1);

      // When the coalesced follow-up finishes, its newer headSha reaches the store.
      const resolveFollowUp = pendingReads.shift()!;
      await act(async () => {
        resolveFollowUp({
          ok: true,
          data: prStatus({
            pr: {
              ...prStatus().pr!,
              headSha: "newsha999",
              checks: [
                { name: "check", status: "passed", url: "https://ci/1" },
                { name: "typecheck", status: "passed", url: "https://ci/2" },
              ],
            },
          }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(studioStore.getState().prStatuses[codingThread.chatId]?.pr?.headSha).toBe("newsha999");

      // Next poll schedules 30s after the chain finished.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(calls(zeke, "getStudioChatPrStatus")).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioChat,
  StudioMessage,
  StudioProject,
  StudioProjectCodebase,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { worktreeChangesSummary } from "../src/renderer/components/studio/studio-delete-chat-dialog.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioChatPage,
  StudioChatSummary,
  StudioChatWorktreeInfo,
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
const later = (seconds: number) => new Date(Date.parse(now) + seconds * 1_000).toISOString();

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

const fixThread: StudioChat = {
  chatId: "c-fix",
  title: "Fix sidebar scroll jump",
  titleSource: "auto",
  projectId: payments.projectId,
  codebaseId: repo.codebaseId,
  executionMode: "worktree",
  worktreePath: "/studio/worktrees/c-fix",
  worktreeBranch: "feat/fix-sidebar-scroll-jump",
  status: "active",
  workDir: "/studio/chats/c-fix/work",
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const summaryOf = (chat: StudioChat): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

const makeRun = (runId: string, status: StudioRun["status"], createdAt: string): StudioRun => ({
  runId,
  chatId: fixThread.chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: null,
  clientRequestId: `req-${runId}`,
  requestHash: "hash",
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt,
  startedAt: status === "queued" ? null : createdAt,
  finishedAt: null,
  suspendedAt: null,
});

const userMessage = (runId: string, content: string): StudioMessage => ({
  messageId: `u-${runId}`,
  chatId: fixThread.chatId,
  runId,
  role: "user",
  content,
  attachments: [],
  finalized: true,
  createdAt: now,
  updatedAt: now,
});

const pageOf = (overrides: Partial<StudioChatPage>): StudioChatPage => ({
  scope: scopeA,
  chatId: fixThread.chatId,
  chatRevision: 1,
  chat: fixThread,
  messages: [],
  runs: [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
  ...overrides,
});

const mountStudio = async (snapshot: StudioSnapshot, handlers: Partial<StudioZekeApi> = {}) => {
  const zeke = stubZeke({ studioSnapshot: snapshot, studioHandlers: handlers });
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

const baseSnapshot = (overrides: Partial<StudioSnapshot> = {}): StudioSnapshot => ({
  ...emptyStudioSnapshot(scopeA),
  scopeRevision: 1,
  projects: [payments],
  codebases: [repo],
  chats: [summaryOf(fixThread)],
  ...overrides,
});

describe("Composer: queue while a task runs", () => {
  it("keeps the box open, lists queued messages with Cancel, and queues the next one", async () => {
    const running = makeRun("run-1", "running", later(1));
    const queued = makeRun("run-2", "queued", later(2));
    const { zeke, user } = await mountStudio(baseSnapshot({ activeRuns: [queued, running] }), {
      getStudioChatPage: () =>
        Promise.resolve({
          ok: true,
          data: pageOf({
            messages: [
              userMessage("run-1", "Fix the scroll jump"),
              userMessage("run-2", "Also   update the\nheader copy"),
            ],
            runs: [running, queued],
          }),
        }),
    });

    await act(() => studioStore.getState().actions.selectChat(fixThread.chatId));

    const strip = await screen.findByRole("region", { name: "Queued next" });
    expect(within(strip).getByText("Queued next")).toBeTruthy();
    expect(within(strip).getByText("Also update the header copy")).toBeTruthy();
    // The running task is not listed as queued.
    expect(within(strip).queryByText("Fix the scroll jump")).toBeNull();

    // The box stays open while the task runs, with Stop and Queue side by side.
    const box = screen.getByRole("textbox", { name: "Message Studio" });
    expect(box.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Stop task" })).toBeTruthy();
    const queueButton = screen.getByRole("button", { name: "Queue message" });
    expect(queueButton.textContent).toContain("Queue");
    expect(queueButton.hasAttribute("disabled")).toBe(true);

    await user.click(
      within(strip).getByRole("button", {
        name: "Cancel queued message: Also update the header copy",
      }),
    );
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "cancelStudioRun")?.args[0]).toMatchObject({
        runId: "run-2",
      }),
    );

    await user.type(box, "And the footer");
    expect(queueButton.hasAttribute("disabled")).toBe(false);
    await user.click(queueButton);
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "startStudioRun")?.args[0]).toMatchObject({
        chatId: fixThread.chatId,
        prompt: "And the footer",
      }),
    );
  });

  it("keeps the running task as Stop target when a queued run shares the same timestamp", async () => {
    const sameTime = later(5);
    const queued = makeRun("run-a-queued", "queued", sameTime);
    const running = makeRun("run-z-running", "running", sameTime);
    const { zeke, user } = await mountStudio(baseSnapshot({ activeRuns: [queued, running] }), {
      getStudioChatPage: () =>
        Promise.resolve({
          ok: true,
          data: pageOf({
            messages: [
              userMessage("run-z-running", "Currently running"),
              userMessage("run-a-queued", "Queued behind it"),
            ],
            runs: [queued, running],
          }),
        }),
    });

    await act(() => studioStore.getState().actions.selectChat(fixThread.chatId));

    const strip = await screen.findByRole("region", { name: "Queued next" });
    expect(within(strip).getByText("Queued behind it")).toBeTruthy();
    expect(within(strip).queryByText("Currently running")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Stop task" }));
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "cancelStudioRun")?.args[0]).toMatchObject({
        runId: "run-z-running",
      }),
    );
  });
});

const openDelete = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    await screen.findByRole("button", { name: "Actions for Fix sidebar scroll jump" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  return screen.findByRole("alertdialog", { name: "Delete “Fix sidebar scroll jump”?" });
};

describe("Delete thread: worktree safety", () => {
  const worktreeInfo: StudioChatWorktreeInfo = {
    hasWorktree: true,
    codebaseName: "zeke-desktop",
    branch: "feat/fix-sidebar-scroll-jump",
    worktreePath: "/studio/worktrees/c-fix",
    modifiedCount: 3,
    unpushedCount: 2,
    hasClonedRepository: false,
  };

  it("keeps the branch and worktree by default, and says what is uncommitted or unpushed", async () => {
    const { zeke, user } = await mountStudio(baseSnapshot(), {
      inspectStudioChatWorktree: () => Promise.resolve({ ok: true, data: worktreeInfo }),
    });
    const dialog = await openDelete(user);

    expect(
      await within(dialog).findByText(
        "This worktree has 3 uncommitted changes and 2 unpushed commits.",
      ),
    ).toBeTruthy();
    const keep = within(dialog).getByRole("radio", {
      name: /Delete thread only — keep branch & worktree on disk/,
    });
    expect(keep.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByText("Safest")).toBeTruthy();
    expect(
      within(dialog)
        .getByRole("radio", { name: /Delete thread and remove local worktree folder/ })
        .getAttribute("aria-checked"),
    ).toBe("false");

    await user.click(within(dialog).getByRole("button", { name: "Inspect changes in Finder" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "revealStudioChatFolder")?.args[0],
      ).toMatchObject({ chatId: fixThread.chatId }),
    );

    await user.click(within(dialog).getByRole("button", { name: "Delete thread" }));
    await waitFor(() => {
      const call = zeke.studioCalls.find((c) => c.name === "deleteStudioChat");
      expect(call?.args[0]).toBe(fixThread.chatId);
      expect(call?.args[2]).toEqual({ removeWorktree: false });
    });
  });

  it("removes the worktree folder only when that is chosen", async () => {
    const { zeke, user } = await mountStudio(baseSnapshot(), {
      inspectStudioChatWorktree: () =>
        Promise.resolve({
          ok: true,
          data: { ...worktreeInfo, modifiedCount: 0, unpushedCount: 0 },
        }),
    });
    const dialog = await openDelete(user);
    // A clean worktree shows no warning.
    await within(dialog).findByRole("radio", { name: /remove local worktree folder/ });
    expect(within(dialog).queryByRole("status")).toBeNull();

    await user.click(within(dialog).getByRole("radio", { name: /remove local worktree folder/ }));
    await user.click(within(dialog).getByRole("button", { name: "Delete thread" }));
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "deleteStudioChat")?.args[2]).toEqual({
        removeWorktree: true,
      }),
    );
  });

  it("warns that a cloned repository in the working folder has no library copy", async () => {
    const { user } = await mountStudio(baseSnapshot(), {
      inspectStudioChatWorktree: () =>
        Promise.resolve({
          ok: true,
          data: {
            ...worktreeInfo,
            modifiedCount: 0,
            unpushedCount: 0,
            hasClonedRepository: true,
          },
        }),
    });
    const dialog = await openDelete(user);
    expect((await within(dialog).findByRole("status")).textContent).toContain("cloned repository");
  });

  it("words what a worktree still holds", () => {
    const base = { ...worktreeInfo, modifiedCount: 0, unpushedCount: 0 };
    expect(worktreeChangesSummary(base)).toBeNull();
    expect(worktreeChangesSummary({ ...base, modifiedCount: 1 })).toBe("1 uncommitted change");
    expect(worktreeChangesSummary({ ...base, unpushedCount: 4 })).toBe("4 unpushed commits");
  });
});

describe("Coding thread header", () => {
  it("copies the branch and opens the worktree in Terminal or an editor", async () => {
    const { zeke, user } = await mountStudio(baseSnapshot(), {
      getStudioChatPage: () => Promise.resolve({ ok: true, data: pageOf({}) }),
    });
    // After `userEvent.setup()`, which puts its own clipboard in place.
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await act(() => studioStore.getState().actions.selectChat(fixThread.chatId));

    await user.click(
      await screen.findByRole("button", {
        name: "Copy branch name feat/fix-sidebar-scroll-jump",
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("feat/fix-sidebar-scroll-jump"));

    await user.click(screen.getByRole("button", { name: "Open in Terminal" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "openStudioChatInTerminal")?.args[0],
      ).toMatchObject({ chatId: fixThread.chatId }),
    );
    await user.click(screen.getByRole("button", { name: "Open in editor" }));
    await waitFor(() =>
      expect(zeke.studioCalls.some((c) => c.name === "openStudioChatInEditor")).toBe(true),
    );
  });
});

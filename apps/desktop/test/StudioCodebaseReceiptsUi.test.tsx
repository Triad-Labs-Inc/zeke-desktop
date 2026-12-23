// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioChat,
  StudioLibraryFile,
  StudioMessage,
  StudioProject,
  StudioProjectCodebase,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeleteChatDialog } from "../src/renderer/components/studio/studio-delete-chat-dialog.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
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

const openDive: StudioProject = {
  projectId: "p-opendive",
  name: "OpenDive",
  tintIndex: 0,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
};

const studioLab: StudioProject = {
  projectId: "p-lab",
  name: "Studio Lab",
  tintIndex: 2,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
};

const makeChat = (
  chatId: string,
  title: string,
  overrides: Partial<StudioChat> = {},
): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  projectId: openDive.projectId,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: `/studio/chats/${chatId}/work`,
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  ...overrides,
});

const summaryOf = (chat: StudioChat): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

const makeRun = (chatId: string, runId: string): StudioRun => ({
  runId,
  chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: null,
  clientRequestId: `req-${runId}`,
  requestHash: "hash",
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "full_access" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "completed",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: now,
  startedAt: now,
  finishedAt: now,
  suspendedAt: null,
});

const makeMessage = (
  chatId: string,
  messageId: string,
  role: "user" | "assistant",
  content: string,
  runId: string,
): StudioMessage => ({
  messageId,
  chatId,
  runId,
  role,
  content,
  finalized: true,
  attachments: [],
  createdAt: now,
  updatedAt: now,
});

const makeFile = (fileId: string, displayName: string, chatId: string): StudioLibraryFile => ({
  fileId,
  projectId: openDive.projectId,
  sourceChatId: chatId,
  sourceChatTitle: "Build landing page",
  origin: "generated",
  displayName,
  relativePath: `outputs/${displayName}`,
  storagePath: `/studio/library/${fileId}/current/${displayName}`,
  originalPath: `/studio/library/${fileId}/original/${displayName}`,
  mimeType: "text/markdown",
  sizeBytes: 256,
  latestVersionId: "ver-1",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

const mountPage = async ({
  snapshot,
  pages,
  handlers,
}: {
  readonly snapshot: StudioSnapshot;
  readonly pages?: Readonly<Record<string, StudioChatPage>>;
  readonly handlers?: Partial<StudioZekeApi>;
}) => {
  const zeke = stubZeke({
    studioSnapshot: snapshot,
    studioHandlers: {
      ...(pages !== undefined
        ? {
            getStudioChatPage: async (chatId) => {
              const page = pages[chatId];
              return page !== undefined
                ? { ok: true as const, data: page }
                : { ok: false as const, error: "not_found" as const, message: "Chat not found." };
            },
          }
        : {}),
      ...handlers,
    },
  });
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return zeke;
};

describe("In-stream codebase receipt card", () => {
  it("renders under the exact turn that created/cloned the codebase and wires all menu actions", async () => {
    const user = userEvent.setup();
    const chat = makeChat("c-clone", "Clone OpenDive website");
    const run1 = makeRun(chat.chatId, "r-1");
    const run2 = makeRun(chat.chatId, "r-2");
    const clonedRepo: StudioProjectCodebase = {
      codebaseId: "cb-web",
      projectId: openDive.projectId,
      name: "opendive-web",
      rootPath: "/studio/codebases/opendive-web",
      origin: "cloned",
      isGitRepo: true,
      hasRemote: true,
      defaultBranch: "main",
      gitCommonDir: "/studio/codebases/opendive-web/.git",
      defaultMode: "worktree",
      sourceChatId: chat.chatId,
      sourceRunId: run1.runId,
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [
        makeMessage(chat.chatId, "m-1", "user", "Clone opendive-web", run1.runId),
        makeMessage(chat.chatId, "m-2", "assistant", "Cloned the repo.", run1.runId),
        makeMessage(chat.chatId, "m-3", "user", "Thanks!", run2.runId),
        makeMessage(chat.chatId, "m-4", "assistant", "Anytime.", run2.runId),
      ],
      runs: [run1, run2],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [],
      filesByRun: {},
    };

    const zeke = await mountPage({
      snapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive, studioLab],
        codebases: [clonedRepo],
        chats: [summaryOf(chat)],
      },
      pages: { [chat.chatId]: page },
    });

    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    // Receipt appears once (under turn 1, not turn 2) with project destination subtitle.
    const receipts = await screen.findAllByRole("list", { name: "Codebases from this turn" });
    expect(receipts).toHaveLength(1);
    expect(within(receipts[0]!).getByText("opendive-web")).toBeTruthy();
    expect(within(receipts[0]!).getByText("Added to OpenDive codebases")).toBeTruthy();

    // Clicking the card reveals the folder in Finder.
    await user.click(screen.getByRole("button", { name: "Open opendive-web folder" }));
    await waitFor(() => {
      expect(
        zeke.studioCalls.find((c) => c.name === "revealStudioCodebaseFolder")?.args[0],
      ).toMatchObject({ codebaseId: clonedRepo.codebaseId });
    });

    // `⋯` menu: Open in Terminal.
    await user.click(screen.getByRole("button", { name: "Actions for opendive-web" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open in Terminal" }));
    await waitFor(() => {
      expect(
        zeke.studioCalls.find((c) => c.name === "openStudioCodebaseInTerminal")?.args[0],
      ).toMatchObject({ codebaseId: clonedRepo.codebaseId });
    });

    // `⋯` menu: Move to project -> Personal updates subtitle live.
    await user.click(screen.getByRole("button", { name: "Actions for opendive-web" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to project" }));
    await user.click(await screen.findByRole("menuitem", { name: "Personal (No project)" }));
    await waitFor(() => {
      expect(screen.getByText("Added to Personal codebases")).toBeTruthy();
    });

    // `⋯` menu: Start coding thread targets the codebase in Personal (since it was moved).
    await user.click(screen.getByRole("button", { name: "Actions for opendive-web" }));
    await user.click(await screen.findByRole("menuitem", { name: "Start coding thread" }));
    expect(studioStore.getState().selectedChatId).toBeNull();
    expect(studioStore.getState().newChatCodebaseId).toBe(clonedRepo.codebaseId);
    expect(studioStore.getState().newChatExecutionMode).toBe("worktree");
    expect(studioStore.getState().newChatProjectId).toBeNull();

    // Switch back to the chat and test `Remove…` opening StudioRemoveCodebaseDialog.
    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });
    await user.click(await screen.findByRole("button", { name: "Actions for opendive-web" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Remove .opendive-web.\?/)).toBeTruthy();
    expect(within(dialog).getByText(clonedRepo.rootPath)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => {
      expect(screen.queryByRole("list", { name: "Codebases from this turn" })).toBeNull();
    });
  });
});

describe("Thread files drawer — Codebases used & Files count", () => {
  it("lists Codebases used in the drawer while keeping Files · N strictly counting real files only", async () => {
    const user = userEvent.setup();
    const boundRepo: StudioProjectCodebase = {
      codebaseId: "cb-bound",
      projectId: openDive.projectId,
      name: "opendive-app",
      rootPath: "/Users/ada/code/opendive-app",
      origin: "attached",
      isGitRepo: true,
      hasRemote: true,
      defaultBranch: "main",
      gitCommonDir: "/Users/ada/code/opendive-app/.git",
      defaultMode: "worktree",
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const chat = makeChat("c-drawer", "Build landing page", {
      codebaseId: boundRepo.codebaseId,
      executionMode: "worktree",
      worktreeBranch: "feat/landing",
      worktreePath: "/studio/worktrees/c-drawer/cb-bound",
    });
    const run = makeRun(chat.chatId, "r-drawer");
    const createdRepo: StudioProjectCodebase = {
      codebaseId: "cb-created",
      projectId: null,
      name: "landing-demo",
      rootPath: "/studio/codebases/landing-demo",
      origin: "created",
      isGitRepo: false,
      hasRemote: false,
      defaultBranch: null,
      gitCommonDir: null,
      defaultMode: "folder",
      sourceChatId: chat.chatId,
      sourceRunId: run.runId,
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: "2026-01-01T00:01:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
    };
    const outputFile = makeFile("f-spec", "Spec.md", chat.chatId);

    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [
        makeMessage(chat.chatId, "m-1", "user", "Write spec and scaffold demo", run.runId),
        makeMessage(chat.chatId, "m-2", "assistant", "Done.", run.runId),
      ],
      runs: [run],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [outputFile],
      filesByRun: { [run.runId]: [outputFile] },
    };

    const zeke = await mountPage({
      snapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive],
        codebases: [boundRepo, createdRepo],
        chats: [summaryOf(chat)],
      },
      pages: { [chat.chatId]: page },
    });

    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    // R5: Files button counts ONLY the 1 real file, NOT the 2 codebases!
    const filesButton = await screen.findByRole("button", { name: "Thread files (1)" });
    expect(filesButton.textContent).toContain("Files · 1");

    await user.click(filesButton);
    const drawer = await screen.findByRole("complementary", { name: "Thread files" });
    const codebasesSection = within(drawer).getByRole("region", { name: "Codebases used" });
    expect(within(codebasesSection).getByText("Codebases used · 2")).toBeTruthy();
    expect(within(codebasesSection).getByText("opendive-app")).toBeTruthy();
    expect(within(codebasesSection).getByText("OpenDive · main")).toBeTruthy();
    expect(within(codebasesSection).getByText("landing-demo")).toBeTruthy();
    expect(within(codebasesSection).getByText("Personal")).toBeTruthy();

    await user.click(
      within(codebasesSection).getByRole("button", { name: "Open landing-demo folder" }),
    );
    await waitFor(() => {
      expect(
        zeke.studioCalls.find((c) => c.name === "revealStudioCodebaseFolder")?.args[0],
      ).toMatchObject({ codebaseId: createdRepo.codebaseId });
    });

    await user.click(
      within(codebasesSection).getByRole("button", { name: "New thread in landing-demo" }),
    );
    expect(studioStore.getState().newChatCodebaseId).toBe(createdRepo.codebaseId);
    expect(studioStore.getState().newChatExecutionMode).toBe("folder");
  });

  it("hides the Files · N header button when a thread has codebases but zero real files", async () => {
    const chat = makeChat("c-no-files", "Just a repo");
    const run = makeRun(chat.chatId, "r-1");
    const createdRepo: StudioProjectCodebase = {
      codebaseId: "cb-only",
      projectId: openDive.projectId,
      name: "just-a-repo",
      rootPath: "/studio/codebases/just-a-repo",
      origin: "created",
      isGitRepo: true,
      hasRemote: false,
      defaultBranch: "main",
      gitCommonDir: "/studio/codebases/just-a-repo/.git",
      defaultMode: "worktree",
      sourceChatId: chat.chatId,
      sourceRunId: run.runId,
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [
        makeMessage(chat.chatId, "m-1", "user", "Init repo", run.runId),
        makeMessage(chat.chatId, "m-2", "assistant", "Initialized.", run.runId),
      ],
      runs: [run],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [],
      filesByRun: {},
    };

    await mountPage({
      snapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive],
        codebases: [createdRepo],
        chats: [summaryOf(chat)],
      },
      pages: { [chat.chatId]: page },
    });

    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    await screen.findByText("just-a-repo");
    expect(screen.queryByRole("button", { name: /Thread files/ })).toBeNull();
  });
});

describe("Progressive Git disclosure", () => {
  it("hides Commit & PR for local-only Git repos (hasRemote: false) while still showing local changed files once edits exist", async () => {
    const localGitRepo: StudioProjectCodebase = {
      codebaseId: "cb-local-git",
      projectId: openDive.projectId,
      name: "local-app",
      rootPath: "/studio/codebases/local-app",
      origin: "created",
      isGitRepo: true,
      hasRemote: false,
      defaultBranch: "main",
      gitCommonDir: "/studio/codebases/local-app/.git",
      defaultMode: "worktree",
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const chat = makeChat("c-local-git", "Add button", {
      codebaseId: localGitRepo.codebaseId,
      executionMode: "worktree",
      worktreeBranch: "feat/add-button",
      worktreePath: "/studio/worktrees/c-local-git/cb-local-git",
    });

    let currentDiff: StudioChatDiffSummary = {
      hasGitRepo: true,
      hasRemote: false,
      workingFolder: "/studio/worktrees/c-local-git/cb-local-git",
      branch: "feat/add-button",
      baseBranch: "main",
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      countsPartial: false,
      inspectedAt: now,
    };

    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [],
      runs: [],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [],
      filesByRun: {},
    };

    await mountPage({
      snapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive],
        codebases: [localGitRepo],
        chats: [summaryOf(chat)],
      },
      pages: { [chat.chatId]: page },
      handlers: {
        getStudioChatDiffSummary: async () => ({ ok: true as const, data: currentDiff }),
      },
    });

    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    // Terminal button shows, but neither `changed files` nor `Commit & PR` appears when clean + no remote.
    await screen.findByRole("button", { name: "Open in Terminal" });
    expect(screen.queryByRole("button", { name: "Commit & PR" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Review \d+ changed/ })).toBeNull();

    // Once files change, the local changed-files pill appears, while Commit & PR stays hidden!
    currentDiff = {
      ...currentDiff,
      clean: false,
      files: [
        {
          path: "src/button.tsx",
          oldPath: null,
          status: "modified",
          additions: 12,
          deletions: 3,
          binary: false,
          staged: false,
          unstaged: true,
        },
      ],
      totalAdditions: 12,
      totalDeletions: 3,
    };
    await act(async () => {
      await studioStore.getState().actions.refreshDiffSummary(chat.chatId);
    });

    expect(
      await screen.findByRole("button", { name: /Review 1 changed file, 12 added and 3 removed/ }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Commit & PR" })).toBeNull();

    // Once the user adds a remote in Terminal and diff summary refreshes, Commit & PR appears!
    currentDiff = { ...currentDiff, hasRemote: true };
    await act(async () => {
      await studioStore.getState().actions.refreshDiffSummary(chat.chatId);
    });
    expect(await screen.findByRole("button", { name: "Commit & PR" })).toBeTruthy();
  });

  it("keeps Commit & PR accessible for migrated attached repos whose saved hasRemote defaulted to false", async () => {
    const migratedRepo: StudioProjectCodebase = {
      codebaseId: "cb-migrated",
      projectId: openDive.projectId,
      name: "legacy-repo",
      rootPath: "/Users/ada/workspace/legacy-repo",
      origin: "attached",
      isGitRepo: true,
      hasRemote: false,
      defaultBranch: "main",
      gitCommonDir: "/Users/ada/workspace/legacy-repo/.git",
      defaultMode: "worktree",
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const chat = makeChat("c-migrated", "Fix bug", {
      codebaseId: migratedRepo.codebaseId,
      executionMode: "worktree",
      worktreeBranch: "feat/fix-bug",
      worktreePath: "/studio/worktrees/c-migrated/cb-migrated",
    });
    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [],
      runs: [],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [],
      filesByRun: {},
    };
    let liveHasRemote = true;
    await mountPage({
      snapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive],
        codebases: [migratedRepo],
        chats: [summaryOf(chat)],
      },
      pages: { [chat.chatId]: page },
      handlers: {
        getStudioChatDiffSummary: async () => ({
          ok: true as const,
          data: {
            hasGitRepo: true,
            hasRemote: liveHasRemote,
            workingFolder: chat.worktreePath,
            branch: chat.worktreeBranch,
            baseBranch: "main",
            clean: true,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
            truncated: false,
            countsPartial: false,
            inspectedAt: now,
          },
        }),
      },
    });

    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    // Live git probe sees the remote, so Commit & PR stays visible despite stale saved `hasRemote: false`.
    expect(await screen.findByRole("button", { name: "Commit & PR" })).toBeTruthy();

    // If the live probe later reports no remote, Commit & PR hides.
    liveHasRemote = false;
    await act(async () => {
      await studioStore.getState().actions.refreshDiffSummary(chat.chatId);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Commit & PR" })).toBeNull();
    });
  });

  it("keeps general threads with auto-added codebases free of branch, worktree, diff, and PR header chrome", async () => {
    const chat = makeChat("c-general", "Build a quick prototype", {
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
    });
    const run = makeRun(chat.chatId, "r-gen");
    const autoRepo: StudioProjectCodebase = {
      codebaseId: "cb-auto",
      projectId: null,
      name: "proto-app",
      rootPath: "/studio/codebases/proto-app",
      origin: "cloned",
      isGitRepo: true,
      hasRemote: true,
      defaultBranch: "main",
      gitCommonDir: "/studio/codebases/proto-app/.git",
      defaultMode: "worktree",
      sourceChatId: chat.chatId,
      sourceRunId: run.runId,
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [
        makeMessage(chat.chatId, "m-1", "user", "Clone proto-app", run.runId),
        makeMessage(chat.chatId, "m-2", "assistant", "Done.", run.runId),
      ],
      runs: [run],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [],
      filesByRun: {},
    };

    await mountPage({
      snapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [],
        codebases: [autoRepo],
        chats: [summaryOf(chat)],
      },
      pages: { [chat.chatId]: page },
    });

    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    await screen.findByText("proto-app");
    expect(screen.queryByRole("button", { name: "Commit & PR" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in Terminal" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Copy branch name/ })).toBeNull();
  });
});

describe("Calmer delete-chat dialog for threads with managed codebases", () => {
  it("reassures that promoted project codebases stay safe without showing an amber clone warning", async () => {
    const chat = makeChat("c-del-proj", "Clone website");
    const managedRepo: StudioProjectCodebase = {
      codebaseId: "cb-del-1",
      projectId: openDive.projectId,
      name: "opendive-site",
      rootPath: "/studio/codebases/opendive-site",
      origin: "cloned",
      isGitRepo: true,
      hasRemote: true,
      defaultBranch: "main",
      gitCommonDir: "/studio/codebases/opendive-site/.git",
      defaultMode: "worktree",
      sourceChatId: chat.chatId,
      sourceRunId: "r-1",
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive],
        codebases: [managedRepo],
        chats: [summaryOf(chat)],
      },
      studioHandlers: {
        inspectStudioChatWorktree: async () => ({
          ok: true as const,
          data: {
            hasWorktree: false,
            worktreeCount: 0,
            worktreePath: null,
            hasClonedRepository: false,
            branch: null,
            codebaseName: null,
            modifiedCount: 0,
            unpushedCount: 0,
          },
        }),
      },
    });
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));

    render(
      <StudioDeleteChatDialog
        open
        onOpenChange={() => undefined}
        chat={{ chatId: chat.chatId, title: chat.title }}
        onDelete={async () => undefined}
      />,
    );

    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText("“opendive-site” stays safe in OpenDive codebases."),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/working folder has a cloned repository/)).toBeNull();
  });

  it("shows Personal reassurance for Personal managed codebases and keeps amber warning only for unpromoted clones", async () => {
    const chat = makeChat("c-del-personal", "Scratch prototype", { projectId: null });
    const managedPersonal: StudioProjectCodebase = {
      codebaseId: "cb-del-2",
      projectId: null,
      name: "scratch-app",
      rootPath: "/studio/codebases/scratch-app",
      origin: "created",
      isGitRepo: false,
      hasRemote: false,
      defaultBranch: null,
      gitCommonDir: null,
      defaultMode: "folder",
      sourceChatId: chat.chatId,
      sourceRunId: "r-1",
      setupCommand: null,
      setupApprovedAt: null,
      trustedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [openDive],
        codebases: [managedPersonal],
        chats: [summaryOf(chat)],
      },
      studioHandlers: {
        inspectStudioChatWorktree: async () => ({
          ok: true as const,
          data: {
            hasWorktree: false,
            worktreeCount: 0,
            worktreePath: null,
            hasClonedRepository: true,
            branch: null,
            codebaseName: null,
            modifiedCount: 0,
            unpushedCount: 0,
          },
        }),
      },
    });
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));

    render(
      <StudioDeleteChatDialog
        open
        onOpenChange={() => undefined}
        chat={{ chatId: chat.chatId, title: chat.title }}
        onDelete={async () => undefined}
      />,
    );

    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText("“scratch-app” stays safe in your Personal codebases."),
    ).toBeTruthy();
    expect(await within(dialog).findByText(/working folder has a cloned repository/)).toBeTruthy();
  });
});

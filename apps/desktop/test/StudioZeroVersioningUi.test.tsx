// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioChat,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioProject,
  StudioProjectCodebase,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilePreviewShell } from "../src/renderer/components/file-preview/file-preview-shell.tsx";
import { StudioFileCard } from "../src/renderer/components/studio/studio-file-card.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioChatPage,
  StudioChatSummary,
  StudioSnapshot,
  StudioTurnSnapshotSummary,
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
const revisionPattern = /\bv\d+\b/u;

const board: StudioProject = {
  projectId: "p-board",
  name: "Board Prep",
  tintIndex: 1,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
};

const repo: StudioProjectCodebase = {
  codebaseId: "cb-shop",
  projectId: board.projectId,
  name: "shop",
  rootPath: "/Users/ada/workspace/shop",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: "/Users/ada/workspace/shop/.git",
  defaultMode: "main",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: now,
  createdAt: now,
  updatedAt: now,
};

const thread = (overrides: Partial<StudioChat>): StudioChat => ({
  chatId: "c-code",
  title: "Fix the cart",
  titleSource: "auto",
  projectId: board.projectId,
  codebaseId: repo.codebaseId,
  executionMode: "main",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: "/studio/chats/c-code/work",
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  ...overrides,
});
const codingThread = thread({});
const notesThread = thread({
  chatId: "c-notes",
  title: "Launch notes",
  codebaseId: null,
  executionMode: "project_only",
});

const deck: StudioLibraryFile = {
  fileId: "file-deck",
  sourceChatId: null,
  projectId: board.projectId,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "q3-board-deck.slides.json",
  storagePath: "library/file-deck/current/q3-board-deck.slides.json",
  originalPath: null,
  displayName: "Q3 Board Deck.slides.json",
  mimeType: "application/json",
  sizeBytes: 4096,
  latestVersionId: "file-deck-v7",
  createdAt: now,
  updatedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
  deletedAt: null,
};

const versionsOf = (fileId: string): ReadonlyArray<StudioLibraryFileVersion> =>
  [7, 6, 1].map((n) => ({
    versionId: `${fileId}-v${n}`,
    fileId,
    versionNumber: n,
    runId: null,
    snapshotPath: `library/${fileId}/versions/v${n}.json`,
    sha256: `sha-${n}`,
    sizeBytes: 4096,
    pinned: n === 1,
    createdAt: now,
  }));

const runOf = (runId: string, chatId: string): StudioRun => ({
  runId,
  chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
  clientRequestId: `req-${runId}`,
  requestHash: `hash-${runId}`,
  target: {
    providerInstanceId: "claude-code:local",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised" },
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

const pageOf = (chat: StudioChat, run: StudioRun): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages: [
    {
      messageId: `a-${run.runId}`,
      chatId: chat.chatId,
      runId: run.runId,
      role: "assistant",
      content: "Fixed the cart total.",
      attachments: [],
      finalized: true,
      createdAt: now,
      updatedAt: now,
    },
  ],
  runs: [run],
  approvals: [],
  activities: {},
  handoffReceipts: {},
});

const summaryOf = (chat: StudioChat): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

const diffSummary = (files: number): StudioChatDiffSummary => ({
  hasGitRepo: true,
  workingFolder: repo.rootPath,
  branch: "main",
  baseBranch: "main",
  totalAdditions: files,
  totalDeletions: 0,
  files: Array.from({ length: files }, (_, index) => ({
    path: `src/cart-${index}.ts`,
    oldPath: null,
    status: "modified" as const,
    additions: 1,
    deletions: 0,
    binary: false,
    staged: false,
    unstaged: true,
  })),
  truncated: false,
  clean: files === 0,
  inspectedAt: now,
});

const snapshot = (): StudioSnapshot => ({
  ...emptyStudioSnapshot(scopeA),
  scopeRevision: 1,
  projects: [board],
  codebases: [repo],
  chats: [summaryOf(codingThread), summaryOf(notesThread)],
  libraryFiles: [deck],
});

const mountStudio = async (handlers: Partial<StudioZekeApi> = {}) => {
  const zeke = stubZeke({
    studioSnapshot: snapshot(),
    studioHandlers: {
      listStudioLibraryFileVersions: (request) =>
        Promise.resolve({ ok: true, data: versionsOf(request.fileId) }),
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

describe("Studio shows no v1/v2 versioning", () => {
  it("shows a file's title, kind and quiet updated time on a card, with no version badge or history menu", async () => {
    const user = userEvent.setup();
    render(
      <StudioFileCard
        file={deck}
        versions={versionsOf(deck.fileId)}
        projects={[board]}
        onPreview={() => undefined}
        onOpenExternal={async () => undefined}
        onReveal={async () => undefined}
        onSaveCopy={async () => undefined}
        onStartNewChatWithFile={async () => undefined}
        onOpenSourceChat={() => undefined}
        onLoadVersions={async () => versionsOf(deck.fileId)}
        onRestoreVersion={async () => undefined}
      />,
    );
    const card = screen.getByRole("article", { name: "File: Q3 Board Deck" });
    expect(card.textContent).toContain("Slides");
    expect(card.textContent).toContain("Updated 18 minutes ago");
    expect(card.textContent).not.toMatch(revisionPattern);
    expect(card.textContent).not.toContain(".slides.json");
    expect(card.textContent).not.toContain("KB");
    await user.click(within(card).getByRole("button", { name: "Actions for Q3 Board Deck" }));
    expect(await screen.findByRole("menuitem", { name: "Open in app" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Version history" })).toBeNull();
    expect(screen.queryByText(/^Versions/u)).toBeNull();
  });

  it("shows no versions in All files or on Project home", async () => {
    const { user } = await mountStudio();
    await user.click(screen.getByRole("button", { name: /^All files/i }));
    const list = await screen.findByRole("list", { name: "Private files list" });
    const row = within(list).getByRole("article", { name: "File: Q3 Board Deck" });
    expect(row.textContent).not.toMatch(revisionPattern);
    expect(row.textContent).toContain("Updated");

    act(() => studioStore.getState().actions.openProjectHome(board.projectId));
    const homeRow = await screen.findByRole("article", { name: "File: Q3 Board Deck" });
    expect(homeRow.textContent).not.toMatch(revisionPattern);
    expect(document.body.textContent ?? "").not.toMatch(/Version history/u);
  });

  it("gives the preview header no revision number, picker or restore button", () => {
    render(
      <FilePreviewShell
        source={{
          id: "file-notes",
          displayName: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: 12,
          activeVersionNumber: 7,
          sourceChat: null,
          loaded: {
            status: "ready",
            versionId: "v-7",
            bytes: new TextEncoder().encode("# Notes"),
            sizeBytes: 7,
            mimeType: "text/markdown",
          },
        }}
        actions={{ onClose: () => undefined }}
        busy={false}
      />,
    );
    const header = screen.getByRole("heading", { name: "notes.md" }).closest("header")!;
    expect(header.textContent).not.toMatch(revisionPattern);
    expect(within(header).queryByRole("button", { name: /Version history/u })).toBeNull();
    expect(within(header).queryByRole("button", { name: /^Restore/u })).toBeNull();
    expect(header.textContent).not.toContain("Read-only version");
  });
});

describe("Undo turn", () => {
  it("offers Undo turn on a Git-backed coding turn that changed files, asks first over later edits, and refreshes the changes after", async () => {
    const run = runOf("run-1", codingThread.chatId);
    let restored = false;
    let undoCalls = 0;
    const { zeke, user } = await mountStudio({
      getStudioChatPage: () => Promise.resolve({ ok: true, data: pageOf(codingThread, run) }),
      getStudioChatDiffSummary: () =>
        Promise.resolve({ ok: true, data: diffSummary(restored ? 0 : 2) }),
      listStudioChatTurnSnapshots: () =>
        Promise.resolve({
          ok: true,
          data: [
            {
              runId: run.runId,
              changedFiles: true,
              restored,
              restoredAt: restored ? now : null,
            } satisfies StudioTurnSnapshotSummary,
          ],
        }),
      undoStudioChatTurn: (request) => {
        undoCalls += 1;
        if (request.confirmed !== true) {
          return Promise.resolve({
            ok: true,
            data: { restored: false, needsConfirmation: true, changedFilesCount: 2 },
          });
        }
        restored = true;
        return Promise.resolve({
          ok: true,
          data: { restored: true, needsConfirmation: false, changedFilesCount: 0 },
        });
      },
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));

    const turn = await screen.findByRole("article", { name: "Studio response" });
    const undo = await within(turn).findByRole("button", { name: "Undo turn" });
    await user.click(undo);
    const confirm = await within(turn).findByRole("group", { name: "Confirm undo turn" });
    expect(confirm.textContent).toContain("2 files changed after this turn");
    expect(calls(zeke, "undoStudioChatTurn")[0]?.args[0]).toMatchObject({
      chatId: codingThread.chatId,
      runId: run.runId,
      expectedScope: scopeA,
    });
    expect(calls(zeke, "undoStudioChatTurn")[0]?.args[0]).not.toHaveProperty("confirmed");

    const diffReadsBefore = calls(zeke, "getStudioChatDiffSummary").length;
    await user.click(within(confirm).getByRole("button", { name: "Undo anyway" }));
    await waitFor(() => expect(undoCalls).toBe(2));
    expect(calls(zeke, "undoStudioChatTurn")[1]?.args[0]).toMatchObject({ confirmed: true });
    expect(await within(turn).findByText("Undone")).toBeTruthy();
    expect(within(turn).queryByRole("button", { name: "Undo turn" })).toBeNull();
    await waitFor(() =>
      expect(calls(zeke, "getStudioChatDiffSummary").length).toBeGreaterThan(diffReadsBefore),
    );
  });

  it("keeps the changes when the person says so", async () => {
    const run = runOf("run-2", codingThread.chatId);
    const { zeke, user } = await mountStudio({
      getStudioChatPage: () => Promise.resolve({ ok: true, data: pageOf(codingThread, run) }),
      getStudioChatDiffSummary: () => Promise.resolve({ ok: true, data: diffSummary(1) }),
      listStudioChatTurnSnapshots: () =>
        Promise.resolve({
          ok: true,
          data: [{ runId: run.runId, changedFiles: true, restored: false, restoredAt: null }],
        }),
      undoStudioChatTurn: () =>
        Promise.resolve({
          ok: true,
          data: { restored: false, needsConfirmation: true, changedFilesCount: 1 },
        }),
    });
    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    const turn = await screen.findByRole("article", { name: "Studio response" });
    await user.click(await within(turn).findByRole("button", { name: "Undo turn" }));
    const confirm = await within(turn).findByRole("group", { name: "Confirm undo turn" });
    expect(confirm.textContent).toContain("1 file changed after this turn");
    await user.click(within(confirm).getByRole("button", { name: "Keep changes" }));
    expect(within(turn).getByRole("button", { name: "Undo turn" })).toBeTruthy();
    expect(calls(zeke, "undoStudioChatTurn")).toHaveLength(1);
  });

  it("never offers Undo turn on a project-only thread or a turn that changed nothing", async () => {
    const notesRun = runOf("run-notes", notesThread.chatId);
    const { zeke } = await mountStudio({
      getStudioChatPage: (chatId) =>
        Promise.resolve({
          ok: true,
          data:
            chatId === notesThread.chatId
              ? pageOf(notesThread, notesRun)
              : pageOf(codingThread, runOf("run-quiet", codingThread.chatId)),
        }),
      getStudioChatDiffSummary: () => Promise.resolve({ ok: true, data: diffSummary(0) }),
      listStudioChatTurnSnapshots: (request) =>
        Promise.resolve({
          ok: true,
          data:
            request.chatId === notesThread.chatId
              ? [{ runId: notesRun.runId, changedFiles: true, restored: false, restoredAt: null }]
              : [{ runId: "run-quiet", changedFiles: false, restored: false, restoredAt: null }],
        }),
    });

    await act(() => studioStore.getState().actions.selectChat(notesThread.chatId));
    const notesTurn = await screen.findByRole("article", { name: "Studio response" });
    expect(within(notesTurn).getByText("Fixed the cart total.")).toBeTruthy();
    expect(within(notesTurn).queryByRole("button", { name: "Undo turn" })).toBeNull();
    // A project-only thread never asks Main about Git at all.
    expect(
      calls(zeke, "listStudioChatTurnSnapshots").some((call) =>
        JSON.stringify(call.args[0]).includes(notesThread.chatId),
      ),
    ).toBe(false);

    await act(() => studioStore.getState().actions.selectChat(codingThread.chatId));
    await waitFor(() =>
      expect(calls(zeke, "listStudioChatTurnSnapshots").length).toBeGreaterThan(0),
    );
    const quietTurn = await screen.findByRole("article", { name: "Studio response" });
    expect(within(quietTurn).queryByRole("button", { name: "Undo turn" })).toBeNull();
  });
});

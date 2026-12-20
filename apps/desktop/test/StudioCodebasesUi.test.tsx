// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioProject, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioChangedEvent,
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

const makeProject = (projectId: string, name: string): StudioProject => ({
  projectId,
  name,
  tintIndex: 0,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
});

const makeChat = (chatId: string, title: string, overrides: Partial<StudioChat>): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  projectId: null,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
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

const payments = makeProject("p-payments", "Payments Launch");
const board = makeProject("p-board", "Q3 Board Prep");
const repo: StudioProjectCodebase = {
  codebaseId: "cb-zeke",
  projectId: payments.projectId,
  name: "zeke-desktop",
  rootPath: "/Users/ada/workspace/zeke-desktop",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: "/Users/ada/workspace/zeke-desktop/.git",
  defaultMode: "worktree",
  setupCommand: "pnpm install --frozen-lockfile",
  setupApprovedAt: now,
  trustedAt: now,
  createdAt: now,
  updatedAt: now,
};
const fixThread = makeChat("c-fix", "Fix sidebar scroll jump", {
  projectId: payments.projectId,
  codebaseId: repo.codebaseId,
  executionMode: "worktree",
});
const deckThread = makeChat("c-deck", "Launch readiness deck", { projectId: payments.projectId });
const memoThread = makeChat("c-memo", "Board memo", { projectId: board.projectId });

const snapshotWith = (overrides: Partial<StudioSnapshot> = {}): StudioSnapshot => ({
  ...emptyStudioSnapshot(scopeA),
  scopeRevision: 1,
  projects: [payments, board],
  codebases: [repo],
  chats: [summaryOf(fixThread), summaryOf(deckThread), summaryOf(memoThread)],
  ...overrides,
});

const mountStudio = async (
  snapshot: StudioSnapshot = snapshotWith(),
  handlers: Partial<StudioZekeApi> = {},
) => {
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

const scopePatch = (
  baseRevision: number,
  patches: StudioChangedEvent["patches"],
): StudioChangedEvent => ({
  accountId: scopeA.accountId,
  workspaceId: scopeA.workspaceId,
  stream: "scope",
  baseRevision,
  nextRevision: baseRevision + 1,
  patches,
});

describe("Project Home: codebases and folders", () => {
  it("keeps a project with no folders calm: only Add folder, no Git words", async () => {
    await mountStudio();
    act(() => studioStore.getState().actions.openProjectHome(board.projectId));
    expect(await screen.findByRole("button", { name: "Add folder" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Codebases and folders" })).toBeNull();
    expect(screen.queryByText(/Git/)).toBeNull();
    expect(screen.queryByText(/worktree/i)).toBeNull();
  });

  it("lists attached codebases and starts a thread bound to one", async () => {
    const { zeke, user } = await mountStudio();
    act(() => studioStore.getState().actions.openProjectHome(payments.projectId));
    const section = await screen.findByRole("region", { name: "Codebases and folders" });
    expect(within(section).getByText("zeke-desktop")).toBeTruthy();
    expect(within(section).getByText("Git · main")).toBeTruthy();
    expect(within(section).getByText("Setup approved")).toBeTruthy();
    expect(within(section).getByText(repo.rootPath)).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Add codebase" })).toBeTruthy();

    await user.click(within(section).getByRole("button", { name: "New thread in zeke-desktop" }));
    const state = studioStore.getState();
    expect(state.newChatProjectId).toBe(payments.projectId);
    expect(state.newChatCodebaseId).toBe(repo.codebaseId);
    expect(state.newChatExecutionMode).toBe("worktree");

    await user.type(
      await screen.findByRole("textbox", { name: "Message Studio" }),
      "Fix the scroll jump{Enter}",
    );
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "createStudioChat")?.args[0]).toMatchObject({
        projectId: payments.projectId,
        codebaseId: repo.codebaseId,
        executionMode: "worktree",
      }),
    );
  });

  it("picks a folder, shows what Git found, and attaches it after Trust & attach", async () => {
    const { zeke, user } = await mountStudio(snapshotWith({ codebases: [] }), {
      pickStudioCodebaseFolder: () =>
        Promise.resolve({
          ok: true,
          data: {
            name: "checkout-api",
            rootPath: "/Users/ada/workspace/checkout-api",
            isGitRepo: true,
            defaultBranch: "main",
            gitCommonDir: "/Users/ada/workspace/checkout-api/.git",
          },
        }),
    });
    act(() => studioStore.getState().actions.openProjectHome(payments.projectId));
    await user.click(await screen.findByRole("button", { name: "Add folder" }));

    const drawer = await screen.findByRole("dialog", { name: "Attach codebase" });
    const folderBox = within(drawer).getByRole("region", { name: "Folder on this computer" });
    expect(within(folderBox).getByText("checkout-api")).toBeTruthy();
    expect(within(drawer).getByText(/Git repository detected/).textContent).toContain(
      "default branch main",
    );
    expect(
      within(drawer)
        .getByRole("radio", { name: /Isolated worktree/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(drawer).getByText("Trust & safety boundary")).toBeTruthy();

    await user.click(within(drawer).getByRole("radio", { name: /Main folder/ }));
    await user.type(
      within(drawer).getByRole("textbox", { name: "Worktree setup command" }),
      "pnpm install --frozen-lockfile",
    );
    await user.click(within(drawer).getByRole("button", { name: "Trust & attach" }));

    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "attachStudioProjectCodebase")?.args[0],
      ).toMatchObject({
        projectId: payments.projectId,
        rootPath: "/Users/ada/workspace/checkout-api",
        defaultMode: "main",
        setupCommand: "pnpm install --frozen-lockfile",
        setupApproved: true,
        trustConfirmed: true,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Attach codebase" })).toBeNull(),
    );
    const section = await screen.findByRole("region", { name: "Codebases and folders" });
    expect(within(section).getByText("checkout-api")).toBeTruthy();
  });

  it("shows a refusal in the drawer and stays open", async () => {
    const { user } = await mountStudio(snapshotWith({ codebases: [] }), {
      pickStudioCodebaseFolder: () =>
        Promise.resolve({
          ok: true,
          data: {
            name: "notes",
            rootPath: "/Users/ada/notes",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          },
        }),
      attachStudioProjectCodebase: () =>
        Promise.resolve({
          ok: false,
          error: "invalid_request",
          message: "That folder is already attached to this project.",
        }),
    });
    act(() => studioStore.getState().actions.openProjectHome(payments.projectId));
    await user.click(await screen.findByRole("button", { name: "Add folder" }));
    const drawer = await screen.findByRole("dialog", { name: "Attach codebase" });
    // A plain folder has no Git choices or setup command.
    expect(within(drawer).queryByRole("radio")).toBeNull();
    expect(within(drawer).queryByRole("textbox", { name: "Worktree setup command" })).toBeNull();
    await user.click(within(drawer).getByRole("button", { name: "Trust & attach" }));
    expect((await within(drawer).findByRole("alert")).textContent).toBe(
      "That folder is already attached to this project.",
    );
  });

  it("configures and detaches an attached codebase", async () => {
    const { zeke, user } = await mountStudio();
    act(() => studioStore.getState().actions.openProjectHome(payments.projectId));
    const section = await screen.findByRole("region", { name: "Codebases and folders" });
    await user.click(within(section).getByRole("button", { name: "Configure" }));
    const drawer = await screen.findByRole("dialog", { name: "zeke-desktop" });
    expect(
      within(drawer).getByRole<HTMLInputElement>("textbox", { name: "Worktree setup command" })
        .value,
    ).toBe("pnpm install --frozen-lockfile");
    await user.click(within(drawer).getByRole("button", { name: "Detach" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "detachStudioProjectCodebase")?.args[0],
      ).toMatchObject({ codebaseId: repo.codebaseId }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Add folder" })).toBeTruthy());
  });
});

describe("Composer: codebase selector", () => {
  it("is hidden outside a project and in a project without folders", async () => {
    await mountStudio();
    act(() => studioStore.getState().actions.startNewChat(null));
    await screen.findByRole("textbox", { name: "Message Studio" });
    expect(screen.queryByRole("button", { name: /^Thread codebase/ })).toBeNull();

    await act(async () => {
      await studioStore.getState().actions.selectChat(memoThread.chatId);
    });
    expect(screen.queryByRole("button", { name: /^Thread codebase/ })).toBeNull();
  });

  it("shows the thread's codebase and mode, and switches to Project only", async () => {
    const { zeke, user } = await mountStudio();
    await act(async () => {
      await studioStore.getState().actions.selectChat(fixThread.chatId);
    });
    const pill = await screen.findByRole("button", { name: "Thread codebase: zeke-desktop" });
    expect(screen.getByRole("button", { name: "Thread works in: Worktree" })).toBeTruthy();

    await user.click(pill);
    const popover = await screen.findByRole("dialog", { name: /^Thread codebase/ });
    expect(within(popover).getByText("Git · Isolated worktree")).toBeTruthy();
    expect(within(popover).getByText("Docs, Slides & Sheets · managed folder only")).toBeTruthy();
    await user.click(within(popover).getByRole("button", { name: /Project only \(no codebase\)/ }));

    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "setStudioChatExecutionTarget")?.args[0],
      ).toMatchObject({
        chatId: fixThread.chatId,
        codebaseId: null,
        executionMode: "project_only",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Thread codebase: Project only" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Thread works in/ })).toBeNull();
  });

  it("switches a Git thread to Main folder", async () => {
    const { zeke, user } = await mountStudio();
    await act(async () => {
      await studioStore.getState().actions.selectChat(fixThread.chatId);
    });
    await user.click(await screen.findByRole("button", { name: "Thread works in: Worktree" }));
    const popover = await screen.findByRole("dialog", { name: /^Thread works in/ });
    await user.click(within(popover).getByRole("button", { name: "Main folder" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "setStudioChatExecutionTarget")?.args[0],
      ).toMatchObject({ codebaseId: repo.codebaseId, executionMode: "main" }),
    );
  });
});

describe("Sidebar: repo counts and thread captions", () => {
  it("adds quiet captions only in projects with folders attached", async () => {
    await mountStudio();
    expect(screen.getByText("1 repo")).toBeTruthy();
    const paymentsThreads = screen.getByRole("list", { name: "Payments Launch threads" });
    expect(within(paymentsThreads).getByText("zeke-desktop · worktree")).toBeTruthy();
    expect(within(paymentsThreads).getByText("Project only")).toBeTruthy();
    const boardThreads = screen.getByRole("list", { name: "Q3 Board Prep threads" });
    expect(within(boardThreads).queryByText("Project only")).toBeNull();
  });

  it("drops a detached codebase from the new-thread draft", async () => {
    await mountStudio();
    act(() =>
      studioStore.getState().actions.startNewChat(payments.projectId, {
        codebaseId: repo.codebaseId,
        executionMode: "main",
      }),
    );
    act(() =>
      studioStore.getState().actions.applyChangedEvent(
        scopePatch(1, [
          {
            kind: "project_codebase_deleted",
            codebaseId: repo.codebaseId,
            projectId: payments.projectId,
          },
        ]),
      ),
    );
    const state = studioStore.getState();
    expect(state.codebases).toEqual([]);
    expect(state.newChatCodebaseId).toBeNull();
    expect(state.newChatExecutionMode).toBe("project_only");
    await waitFor(() => expect(screen.queryByText("1 repo")).toBeNull());
  });
});

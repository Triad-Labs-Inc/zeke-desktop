// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioProject, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { studioWorktreeBoundMessage, topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSettings } from "../src/renderer/components/studio-settings.tsx";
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
  ...topLevelStudioChatPlace,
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

  it("keeps the drawer when a project's first folder is attached but Always isn't saved", async () => {
    const { zeke, user } = await mountStudio(snapshotWith({ codebases: [] }), {
      pickStudioCodebaseFolder: () =>
        Promise.resolve({
          ok: true,
          data: {
            name: repo.name,
            rootPath: repo.rootPath,
            isGitRepo: true,
            defaultBranch: "main",
            gitCommonDir: repo.gitCommonDir,
          },
        }),
      findStudioPrivateFiles: () =>
        Promise.resolve({
          ok: true,
          data: { source: "env_files", files: [".env"], refused: [], isComplete: true },
        }),
      attachStudioProjectCodebase: () =>
        Promise.resolve({ ok: true, data: { ...repo, projectId: payments.projectId } }),
      updateStudioSettings: () =>
        Promise.resolve({ ok: false, error: "storage_error", message: "The disk is full." }),
    });
    act(() => studioStore.getState().actions.openProjectHome(payments.projectId));
    await user.click(await screen.findByRole("button", { name: "Add folder" }));
    const drawer = await screen.findByRole("dialog", { name: "Attach codebase" });
    await user.click(
      await within(drawer).findByRole("checkbox", { name: "Always do this for repos I link" }),
    );
    await user.click(within(drawer).getByRole("button", { name: "Trust & attach" }));
    expect(await within(drawer).findByText(/is attached, but Zeke couldn't save/)).toBeTruthy();
    // The page behind it lists the folder by now.
    expect(studioStore.getState().codebases).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      zeke.studioCalls.filter((call) => call.name === "attachStudioProjectCodebase"),
    ).toHaveLength(1);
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
    // Where threads work is no choice: always their own worktree.
    expect(within(drawer).queryByRole("radio")).toBeNull();
    expect(within(drawer).queryByText(/Main folder/)).toBeNull();
    expect(within(drawer).getByText(/Each new thread works in its own copy/)).toBeTruthy();
    expect(within(drawer).getByRole("region", { name: "What you’re allowing" })).toBeTruthy();
    // Nothing private in that folder, so nothing is asked.
    expect(within(drawer).queryByText(/private files/i)).toBeNull();

    await user.type(
      within(drawer).getByRole("textbox", { name: "Setup command" }),
      "pnpm install --frozen-lockfile",
    );
    await user.click(within(drawer).getByRole("button", { name: "Trust & attach" }));

    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "attachStudioProjectCodebase")?.args[0],
      ).toMatchObject({
        projectId: payments.projectId,
        rootPath: "/Users/ada/workspace/checkout-api",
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
    // A plain folder has no worktrees or setup command.
    expect(within(drawer).queryByText(/Each new thread works/)).toBeNull();
    expect(within(drawer).queryByRole("textbox", { name: "Setup command" })).toBeNull();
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
      within(drawer).getByRole<HTMLInputElement>("textbox", { name: "Setup command" }).value,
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

/** The line under the message box. */
const footerText = () => screen.getByText("Private to you").parentElement!.textContent;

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
    // Under the message box, only where the thread belongs and who sees it.
    expect(footerText()).toBe(`${board.name}Private to you`);
  });

  it("says nothing of where a thread works, nor lets that change, until it is known", async () => {
    const personalRepo = { ...repo, codebaseId: "cb-personal", projectId: null, name: "freefall" };
    let answerPage: (page: Awaited<ReturnType<StudioZekeApi["getStudioChatPage"]>>) => void;
    const { zeke } = await mountStudio(snapshotWith({ codebases: [repo, personalRepo] }), {
      getStudioChatPage: () =>
        new Promise((resolve) => {
          answerPage = resolve;
        }),
    });
    act(() => studioStore.getState().actions.startNewChat(null));
    expect(footerText()).toBe("Personal·No repoPrivate to you");

    // A thread the snapshot doesn't hold: it may be any project's.
    let opened: Promise<unknown> = Promise.resolve();
    act(() => {
      opened = Promise.resolve(studioStore.getState().actions.selectChat("chat-elsewhere"));
    });
    expect(footerText()).toBe("Private to you");
    await act(async () => {
      answerPage({ ok: false, error: "storage_error", message: "Could not open this thread." });
      await opened;
    });
    expect(studioStore.getState().chatErrors["chat-elsewhere"]).toBe("Could not open this thread.");
    expect(footerText()).toBe("Private to you");
    expect(screen.queryByRole("button", { name: /^Thread codebase/ })).toBeNull();
    expect(zeke.studioCalls.map((call) => call.name)).not.toContain("setStudioChatExecutionTarget");
  });

  it("says nothing of where a new thread works before Studio has loaded", () => {
    stubZeke({ studioHandlers: { getStudioSnapshot: () => new Promise(() => undefined) } });
    render(<StudioPage />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    expect(footerText()).toBe("Private to you");
  });

  it("shows the thread's codebase and mode, and switches to No repo", async () => {
    const { zeke, user } = await mountStudio();
    await act(async () => {
      await studioStore.getState().actions.selectChat(fixThread.chatId);
    });
    const pill = await screen.findByRole("button", { name: "Thread codebase: zeke-desktop" });
    expect(screen.getByText("Thread works in:").parentElement?.textContent).toBe(
      "Thread works in: Own copy",
    );
    expect(screen.queryByRole("button", { name: /^Thread works in/ })).toBeNull();

    await user.click(pill);
    const popover = await screen.findByRole("dialog", { name: /^Thread codebase/ });
    expect(within(popover).getByText("Git · Own copy")).toBeTruthy();
    expect(within(popover).getByText("Docs, Slides & Sheets · reads project repos")).toBeTruthy();
    await user.click(within(popover).getByRole("button", { name: /^No repo/ }));

    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "setStudioChatExecutionTarget")?.args[0],
      ).toMatchObject({
        chatId: fixThread.chatId,
        codebaseId: null,
        executionMode: "project_only",
      }),
    );
    expect(await screen.findByRole("button", { name: "Thread codebase: No repo" })).toBeTruthy();
    expect(screen.queryByText("Thread works in:")).toBeNull();
  });

  it("shows the codebase as fixed once the thread has its worktree", async () => {
    const bound: StudioChat = {
      ...fixThread,
      worktreePath: "/studio/worktrees/c-fix/cb-zeke",
      worktreeBranch: "feat/fix-sidebar-scroll-jump",
    };
    const { user } = await mountStudio(snapshotWith({ chats: [summaryOf(bound)] }));
    await act(async () => {
      await studioStore.getState().actions.selectChat(bound.chatId);
    });
    const pill = await screen.findByRole("button", { name: "Thread codebase: zeke-desktop" });
    act(() => pill.focus());
    expect(await screen.findByText(studioWorktreeBoundMessage)).toBeTruthy();
    await user.click(pill);
    expect(screen.queryByRole("dialog", { name: /^Thread codebase/ })).toBeNull();
    expect(screen.getByTitle("feat/fix-sidebar-scroll-jump").textContent).toBe(
      "feat/fix-sidebar-scroll-jump",
    );

    await user.click(screen.getByRole("button", { name: `Actions for ${bound.title}` }));
    const move = await screen.findByRole("menuitem", { name: "Move to project" });
    expect(move.getAttribute("aria-disabled")).toBe("true");
    expect(within(move).getByText(studioWorktreeBoundMessage)).toBeTruthy();
  });

  it("leaves an older thread in its main folder when its codebase is picked again", async () => {
    const older: StudioChat = { ...fixThread, executionMode: "main" };
    const { zeke, user } = await mountStudio(snapshotWith({ chats: [summaryOf(older)] }));
    await act(async () => {
      await studioStore.getState().actions.selectChat(older.chatId);
    });
    expect((await screen.findByText("Thread works in:")).parentElement?.textContent).toBe(
      "Thread works in: Main folder",
    );
    await user.click(screen.getByRole("button", { name: "Thread codebase: zeke-desktop" }));
    const popover = await screen.findByRole("dialog", { name: /^Thread codebase/ });
    await user.click(within(popover).getByRole("button", { name: /zeke-desktop/ }));
    expect(zeke.studioCalls.some((c) => c.name === "setStudioChatExecutionTarget")).toBe(false);
  });
});

describe("Delete thread: work its worktree holds", () => {
  const worktreeInfo = {
    hasWorktree: true,
    codebaseName: repo.name,
    branch: "feat/fix",
    worktreePath: "/studio/worktrees/c-fix/cb-zeke",
    modifiedCount: 0,
    unpushedCount: 0,
    hasBranchlessCommits: false,
    couldNotCheck: false,
    hasClonedRepository: false,
  };

  it.each([
    [
      "warns when Git couldn't check",
      { couldNotCheck: true },
      "Zeke couldn't check for uncommitted changes or unpushed commits. Look in the folder before removing it.",
    ],
    [
      "warns about commits on no branch",
      { unpushedCount: 2, hasBranchlessCommits: true },
      "This worktree has 2 unpushed commits. Some commits aren't on any branch, so removing the folder loses them.",
    ],
  ])("%s", async (_name, found, warning) => {
    const { user } = await mountStudio(snapshotWith(), {
      inspectStudioChatWorktree: () =>
        Promise.resolve({ ok: true, data: { ...worktreeInfo, ...found } }),
    });
    await user.click(screen.getByRole("button", { name: `Actions for ${fixThread.title}` }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText(warning)).toBeTruthy();
  });
});

describe("Sidebar: repo counts and thread captions", () => {
  it("adds quiet captions only in projects with folders attached", async () => {
    await mountStudio();
    expect(screen.getByText("1 repo")).toBeTruthy();
    const paymentsThreads = screen.getByRole("list", { name: "Payments Launch threads" });
    expect(within(paymentsThreads).getByText("zeke-desktop · worktree")).toBeTruthy();
    expect(within(paymentsThreads).getByText("No repo")).toBeTruthy();
    const boardThreads = screen.getByRole("list", { name: "Q3 Board Prep threads" });
    expect(within(boardThreads).queryByText("No repo")).toBeNull();
  });

  it("drops a detached codebase from the new-thread draft", async () => {
    await mountStudio();
    act(() =>
      studioStore.getState().actions.startNewChat(payments.projectId, {
        codebaseId: repo.codebaseId,
        executionMode: "worktree",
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

describe("Codebases view, conditional sidebar tab, safe removal, and Settings › Studio", () => {
  it("hides the Codebases sidebar tab when there are no codebases", async () => {
    await mountStudio(snapshotWith({ codebases: [] }));
    expect(screen.queryByRole("button", { name: /^Codebases/ })).toBeNull();
  });

  it("shows Personal + Managed codebases in Codebases view with safe Remove to Trash confirmation", async () => {
    const personalManaged: StudioProjectCodebase = {
      ...repo,
      codebaseId: "cb-freefall",
      projectId: null,
      name: "freefall",
      rootPath: "/Users/ada/Code/freefall",
      origin: "cloned",
      hasRemote: true,
      setupCommand: null,
      setupApprovedAt: null,
    };

    const { zeke, user } = await mountStudio(snapshotWith({ codebases: [personalManaged, repo] }), {
      inspectStudioCodebaseRemoval: async (req) => ({
        ok: true,
        data: {
          codebaseId: req.codebaseId,
          name: "freefall",
          rootPath: "/Users/ada/Code/freefall",
          origin: "cloned",
          isGitRepo: true,
          folderExists: true,
          modifiedCount: 2,
          unpushedCount: 1,
          activeRunCount: 0,
          linkedWorktreeCount: 0,
        },
      }),
    });

    const codebasesNav = await screen.findByRole("button", { name: /Codebases.*2/ });
    await user.click(codebasesNav);

    const personalSection = await screen.findByRole("region", { name: "Personal codebases" });
    expect(within(personalSection).getByText("freefall")).toBeTruthy();
    expect(within(personalSection).getByText("Cloned by Studio")).toBeTruthy();

    // Open Remove dialog for the managed codebase -> shows exact path, Inspect in Finder, and dirty warning.
    await user.click(within(personalSection).getByRole("button", { name: "Actions for freefall" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove…" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/\/Users\/ada\/Code\/freefall/)).toBeTruthy();
    expect(
      await within(dialog).findByText(/2 uncommitted changes and 1 unpushed commit/),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Inspect in Finder" }));
    expect(
      zeke.studioCalls.find((c) => c.name === "revealStudioCodebaseFolder")?.args[0],
    ).toMatchObject({ codebaseId: "cb-freefall" });

    await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "removeStudioManagedCodebase")?.args[0],
      ).toMatchObject({ codebaseId: "cb-freefall" }),
    );
  });

  it("renders Codebases & Storage below existing Settings › Studio controls", async () => {
    const user = userEvent.setup();
    const { studioCalls } = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        codebases: [],
        settings: {
          titleModel: "auto",
          codebaseStorage: { kind: "studio" },
          autoManageClonedRepos: true,
          autoManageCreatedProjects: true,
        },
      },
      studioHandlers: {
        pickStudioCodebaseStorageFolder: async () => ({
          ok: true,
          data: { rootPath: "/Users/ada/Code" },
        }),
        getStudioCodebaseStorageUsage: async () => ({
          ok: true,
          data: {
            defaultPath: "/Users/ada/.zeke/studio/codebases",
            managedCount: 2,
            totalBytes: 5_000_000,
            byCodebaseId: {},
          },
        }),
      },
    });
    studioStore.getState().actions.setScope(scopeA);
    await studioStore.getState().actions.loadSnapshot();

    render(<StudioSettings />);

    // Existing settings stay in place.
    expect(screen.getByText("Thread titles")).toBeTruthy();
    expect(screen.getByText("Default permissions")).toBeTruthy();

    // New Codebases & storage card renders below with disk usage and toggles.
    const storageSection = screen.getByRole("region", { name: "Codebases and storage" });
    expect(
      await within(storageSection).findByText(/2 managed codebases · 5(?:\.0)? MB/),
    ).toBeTruthy();

    await user.click(within(storageSection).getByRole("button", { name: "Choose folder…" }));
    await waitFor(() =>
      expect(studioCalls.find((c) => c.name === "updateStudioSettings")?.args[0]).toMatchObject({
        codebaseStorage: { kind: "custom", rootPath: "/Users/ada/Code" },
      }),
    );

    const clonedSwitch = within(storageSection).getByRole("switch", {
      name: "Auto-manage cloned repositories",
    });
    await user.click(clonedSwitch);
    await waitFor(() =>
      expect(
        studioCalls.filter((c) => c.name === "updateStudioSettings").map((c) => c.args[0]),
      ).toContainEqual(expect.objectContaining({ autoManageClonedRepos: false })),
    );
  });

  it("supports picking and starting a new thread in a Personal codebase", async () => {
    const personalRepo: StudioProjectCodebase = {
      ...repo,
      codebaseId: "cb-personal",
      projectId: null,
      name: "freefall",
      rootPath: "/Users/ada/Code/freefall",
      origin: "cloned",
      hasRemote: true,
      defaultMode: "worktree",
      setupCommand: null,
      setupApprovedAt: null,
    };

    const { zeke, user } = await mountStudio(snapshotWith({ codebases: [personalRepo] }), {
      createStudioChat: async (req) => ({
        ok: true,
        data: {
          ...fixThread,
          chatId: "chat-personal-new",
          title: "New conversation",
          projectId: req?.projectId ?? null,
          codebaseId: req?.codebaseId ?? null,
          executionMode: req?.executionMode ?? "project_only",
        },
      }),
    });

    // Start a new Personal thread with the Personal codebase selected.
    act(() =>
      studioStore.getState().actions.startNewChat(null, {
        codebaseId: personalRepo.codebaseId,
        executionMode: personalRepo.defaultMode,
      }),
    );

    const pickerTrigger = await screen.findByRole("button", { name: "Thread codebase: freefall" });
    await user.click(pickerTrigger);
    const popover = await screen.findByRole("dialog", { name: /^Thread codebase/ });
    expect(within(popover).getByText("Thread codebase · Personal")).toBeTruthy();
    expect(within(popover).getByRole("button", { name: /^No repo/ })).toBeTruthy();
    await user.click(pickerTrigger);

    // Sending creates a Personal chat bound to the Personal codebase.
    const composer = screen.getByLabelText("Message Studio");
    await user.type(composer, "Inspect README");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "createStudioChat")?.args[0]).toMatchObject({
        projectId: null,
        codebaseId: personalRepo.codebaseId,
        executionMode: "worktree",
      }),
    );
  });

  it("shows an error fallback in Settings › Studio when managed storage usage fails to load", async () => {
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        codebases: [],
      },
      studioHandlers: {
        getStudioCodebaseStorageUsage: async () => ({
          ok: false,
          error: "storage_error",
          message: "Could not read folder.",
        }),
      },
    });
    studioStore.getState().actions.setScope(scopeA);
    await studioStore.getState().actions.loadSnapshot();

    render(<StudioSettings />);
    const storageSection = screen.getByRole("region", { name: "Codebases and storage" });
    expect(await within(storageSection).findByText("Could not calculate storage")).toBeTruthy();
  });

  it("blocks Move to Trash in Remove dialog when linked worktrees exist", async () => {
    const personalManaged: StudioProjectCodebase = {
      ...repo,
      codebaseId: "cb-linked",
      projectId: null,
      name: "freefall",
      rootPath: "/Users/ada/Code/freefall",
      origin: "cloned",
      hasRemote: true,
      setupCommand: null,
      setupApprovedAt: null,
    };

    const { user } = await mountStudio(snapshotWith({ codebases: [personalManaged] }), {
      inspectStudioCodebaseRemoval: async (req) => ({
        ok: true,
        data: {
          codebaseId: req.codebaseId,
          name: "freefall",
          rootPath: "/Users/ada/Code/freefall",
          origin: "cloned",
          isGitRepo: true,
          folderExists: true,
          modifiedCount: 1,
          unpushedCount: 0,
          activeRunCount: 0,
          linkedWorktreeCount: 2,
        },
      }),
    });

    await user.click(await screen.findByRole("button", { name: /Codebases/ }));
    const personalSection = await screen.findByRole("region", { name: "Personal codebases" });
    await user.click(within(personalSection).getByRole("button", { name: "Actions for freefall" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove…" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText(/2 linked worktrees/)).toBeTruthy();
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Move to Trash" }).disabled,
    ).toBe(true);
  });
});

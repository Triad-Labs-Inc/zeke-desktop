// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioChat,
  StudioLibraryFile,
  StudioProject,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { StudioSettings } from "../src/renderer/components/studio-settings.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioChatSummary, StudioSnapshot } from "../src/studioIpc.ts";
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

const makeProject = (projectId: string, name: string, tintIndex = 0): StudioProject => ({
  projectId,
  name,
  tintIndex,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
});

const makeChat = (chatId: string, title: string, projectId: string | null = null): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  projectId,
  codebaseId: null,
  executionMode: "project_only" as const,
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

const summaryOf = (chat: StudioChat): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

const makeFile = (fileId: string, name: string, projectId: string | null): StudioLibraryFile => ({
  fileId,
  sourceChatId: null,
  projectId,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: name,
  storagePath: `library/${fileId}/current/${name}`,
  originalPath: null,
  displayName: name,
  mimeType: "text/markdown",
  sizeBytes: 10,
  latestVersionId: `${fileId}-v1`,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

const board = makeProject("p-board", "Q3 Board Prep", 2);
const hiring = makeProject("p-hiring", "Hiring", 4);
const revenue = makeChat("c-revenue", "Executive revenue summary", board.projectId);
const offsite = makeChat("c-offsite", "Offsite agenda");

const snapshotWith = (overrides: Partial<StudioSnapshot> = {}): StudioSnapshot => ({
  ...emptyStudioSnapshot(scopeA),
  scopeRevision: 1,
  projects: [board, hiring],
  chats: [summaryOf(revenue), summaryOf(offsite)],
  libraryFiles: [makeFile("f-memo", "board-memo.md", board.projectId)],
  ...overrides,
});

const mountStudio = async (snapshot: StudioSnapshot = snapshotWith()) => {
  const zeke = stubZeke({ studioSnapshot: snapshot });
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

const sidebarSwitcher = () => screen.getByRole("button", { name: /^Project:/ });

describe("Studio sidebar: All projects and a single project", () => {
  it("morphs between the All projects tree and one project's view with its home", async () => {
    const { zeke, user } = await mountStudio();

    // All projects: project groups with their threads, then quick threads.
    expect(sidebarSwitcher().textContent).toContain("All projects");
    expect(screen.getByRole("button", { name: /^All files/ })).toBeTruthy();
    const boardThreads = screen.getByRole("list", { name: "Q3 Board Prep threads" });
    expect(
      within(boardThreads).getByRole("button", { name: "Executive revenue summary" }),
    ).toBeTruthy();
    const quick = screen.getByRole("list", { name: "Recent Studio conversations" });
    expect(within(quick).getByRole("button", { name: "Offsite agenda" })).toBeTruthy();

    // A group collapses and opens again.
    await user.click(screen.getByRole("button", { name: "Hide Q3 Board Prep threads" }));
    expect(screen.queryByRole("list", { name: "Q3 Board Prep threads" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show Q3 Board Prep threads" }));

    // The switcher lists All projects with its thread count, each project with its files.
    await user.click(sidebarSwitcher());
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /All projects/ }).textContent).toContain("2");
    expect(within(menu).getByRole("menuitem", { name: /Q3 Board Prep/ }).textContent).toContain(
      "1 file",
    );
    expect(within(menu).getByRole("menuitem", { name: /Hiring/ }).textContent).toContain("0 files");
    await user.click(within(menu).getByRole("menuitem", { name: /Q3 Board Prep/ }));

    // One project: Threads | Files, Project home, and its home in the page.
    await waitFor(() => expect(sidebarSwitcher().textContent).toContain("Q3 Board Prep"));
    expect(screen.getByRole("radiogroup", { name: "Project view" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Project home" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(screen.queryByRole("button", { name: /^All files/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Offsite agenda" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Q3 Board Prep");
    expect(screen.getByText("Instructions apply to every thread in this project.")).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Project files" })).getByText("board-memo.md"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Recent threads" })).getByText(
        "Executive revenue summary",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message Studio" })).toBeTruthy();

    // Instructions save through updateStudioProject.
    const instructions = screen.getByRole("textbox", { name: "Project instructions" });
    await user.type(instructions, "Use the board's numbers.");
    await user.click(screen.getByRole("button", { name: "Save instructions" }));
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "updateStudioProject")?.args[0]).toMatchObject(
        { projectId: board.projectId, instructions: "Use the board's numbers." },
      ),
    );

    // Files pane lists the project's files.
    await user.click(screen.getByRole("radio", { name: "Files" }));
    expect(
      within(screen.getByRole("list", { name: "Q3 Board Prep files" })).getByRole("button", {
        name: "board-memo.md",
      }),
    ).toBeTruthy();

    // Back to All projects.
    await user.click(sidebarSwitcher());
    await user.click(await screen.findByRole("menuitem", { name: /All projects/ }));
    await waitFor(() => expect(sidebarSwitcher().textContent).toContain("All projects"));
    expect(screen.getByRole("button", { name: "Offsite agenda" })).toBeTruthy();
  });

  it("starts a new thread in the selected project from its home", async () => {
    const { zeke, user } = await mountStudio();
    act(() => studioStore.getState().actions.selectProject(board.projectId));
    const box = await screen.findByRole("textbox", { name: "Message Studio" });
    await user.type(box, "Draft the memo{Enter}");
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "createStudioChat")?.args[0]).toMatchObject({
        projectId: board.projectId,
      }),
    );
  });

  it("creates a project from the New project dialog and opens its home", async () => {
    const { zeke, user } = await mountStudio(snapshotWith({ projects: [], chats: [] }));
    await user.click(screen.getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Launch plan");
    await user.click(within(dialog).getByRole("radio", { name: "Colour 4" }));
    await user.click(within(dialog).getByRole("button", { name: "Create project" }));
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "createStudioProject")?.args[0]).toMatchObject(
        { name: "Launch plan", tintIndex: 3 },
      ),
    );
    await waitFor(() => expect(sidebarSwitcher().textContent).toContain("Launch plan"));
    expect(studioStore.getState().activeView).toBe("project");
  });
});

describe("Studio thread menu and breadcrumb", () => {
  it("renames, settles, moves, and deletes a thread from its ··· menu", async () => {
    const { zeke, user } = await mountStudio();

    await user.click(screen.getByRole("button", { name: "Actions for Offsite agenda" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const field = await screen.findByRole("textbox", { name: "Rename Offsite agenda" });
    await user.clear(field);
    await user.type(field, "Spring offsite{Enter}");
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "renameStudioChat")?.args[0]).toMatchObject({
        chatId: offsite.chatId,
        title: "Spring offsite",
      }),
    );
    expect(await screen.findByRole("button", { name: "Spring offsite" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Actions for Spring offsite" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to project" }));
    await user.click(await screen.findByRole("menuitem", { name: "Hiring" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "moveStudioChatToProject")?.args[0],
      ).toMatchObject({ chatId: offsite.chatId, projectId: hiring.projectId }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Hiring threads" })).getByRole("button", {
          name: "Spring offsite",
        }),
      ).toBeTruthy(),
    );

    await user.click(screen.getByRole("button", { name: "Actions for Executive revenue summary" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settle" }));
    await waitFor(() =>
      expect(zeke.studioCalls.some((c) => c.name === "archiveStudioChat")).toBe(true),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Executive revenue summary" })).toBeNull(),
    );

    await user.click(screen.getByRole("button", { name: "Actions for Spring offsite" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Move “Spring offsite” to Trash?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() =>
      expect(zeke.studioCalls.some((c) => c.name === "deleteStudioChat")).toBe(true),
    );
  });

  it("shows a project breadcrumb and renames the thread in place, Escape keeping it", async () => {
    const { zeke, user } = await mountStudio();
    await user.click(screen.getByRole("button", { name: "Executive revenue summary" }));

    const heading = await screen.findByRole("heading", { level: 1 });
    expect(heading.textContent).toContain("Q3 Board Prep");
    expect(heading.textContent).toContain("Executive revenue summary");

    // Escape cancels.
    await user.click(within(heading).getByRole("button", { name: "Executive revenue summary" }));
    const field = await screen.findByRole("textbox", { name: "Rename Executive revenue summary" });
    await user.type(field, " draft{Escape}");
    expect(zeke.studioCalls.some((c) => c.name === "renameStudioChat")).toBe(false);

    // Enter commits.
    await user.click(
      within(screen.getByRole("heading", { level: 1 })).getByRole("button", {
        name: "Executive revenue summary",
      }),
    );
    const again = await screen.findByRole("textbox", { name: "Rename Executive revenue summary" });
    await user.clear(again);
    await user.type(again, "Board revenue{Enter}");
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "renameStudioChat")?.args[0]).toMatchObject({
        chatId: revenue.chatId,
        title: "Board revenue",
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Board revenue"),
    );

    // The project segment opens the project's home.
    await user.click(
      within(screen.getByRole("heading", { level: 1 })).getByRole("button", {
        name: "Q3 Board Prep",
      }),
    );
    await waitFor(() => expect(studioStore.getState().activeView).toBe("project"));
  });
});

describe("Studio Settled drawer", () => {
  it("lists settled threads, searches them, reopens one, and deletes another", async () => {
    const settledA = { ...makeChat("c-old-1", "Q2 retro"), status: "archived" as const };
    const settledB = { ...makeChat("c-old-2", "Vendor shortlist"), status: "archived" as const };
    const zeke = stubZeke({
      studioSnapshot: snapshotWith({ archivedChatCount: 2 }),
      studioHandlers: {
        listArchivedStudioChats: () => Promise.resolve({ ok: true, data: [settledA, settledB] }),
      },
    });
    const user = userEvent.setup();
    render(
      <div className="flex">
        <StudioSidebar />
        <StudioPage />
      </div>,
    );
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    const settledRow = await screen.findByRole("button", { name: /^Settled/ });
    await waitFor(() => expect(settledRow.textContent).toContain("2"));
    await user.click(settledRow);

    const drawer = await screen.findByRole("region", { name: "Settled threads" });
    await within(drawer).findByText("Q2 retro");
    expect(within(drawer).getByText("Vendor shortlist")).toBeTruthy();

    await user.type(
      within(drawer).getByRole("searchbox", { name: "Search settled threads" }),
      "vendor",
    );
    expect(within(drawer).queryByText("Q2 retro")).toBeNull();
    await user.clear(within(drawer).getByRole("searchbox", { name: "Search settled threads" }));

    await user.click(within(drawer).getByRole("button", { name: "Reopen Q2 retro" }));
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "reopenStudioChat")?.args[0]).toBe("c-old-1"),
    );
    await waitFor(() => expect(within(drawer).queryByText("Q2 retro")).toBeNull());

    await user.click(within(drawer).getByRole("button", { name: "Delete Vendor shortlist" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Move “Vendor shortlist” to Trash?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() =>
      expect(zeke.studioCalls.find((c) => c.name === "deleteStudioChat")?.args[0]).toBe("c-old-2"),
    );
    await waitFor(() => expect(within(drawer).queryByText("Vendor shortlist")).toBeNull());

    // Back to the active list; the count follows Main's patch.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ kind: "archived_count_changed", archivedChatCount: 0 }],
      });
    });
    await user.click(within(drawer).getByRole("button", { name: "Active" }));
    expect(screen.queryByRole("region", { name: "Settled threads" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Settled/ }).textContent).toContain("0");
  });
});

describe("Settings › Studio", () => {
  const claudeReady: RunnerProviderCapability = {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "2.1.400",
    minimumVersion: null,
    configDir: null,
    models: ["claude-sonnet-4-6", "claude-haiku-4-5"],
    authCommand: null,
    installCommand: null,
    detail: "Ready",
  };

  const mountSettings = async () => {
    const zeke = stubZeke({ studioSnapshot: snapshotWith({ capabilities: [claudeReady] }) });
    const user = userEvent.setup();
    render(<StudioSettings />);
    act(() => studioStore.getState().actions.setScope(scopeA));
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    return { zeke, user };
  };

  it("names the resolved title model, never 'Cheapest', and switches to Off", async () => {
    const { zeke, user } = await mountSettings();
    expect(screen.getByText("Thread titles")).toBeTruthy();
    expect(
      screen.getByText(
        "Claude threads are titled automatically after the first reply. Other threads keep their first message as the title. Manual renames are always kept.",
      ),
    ).toBeTruthy();
    const trigger = await screen.findByRole("button", { name: "Thread titles" });
    await waitFor(() => expect(trigger.textContent).toContain("Claude Haiku 4.5"));
    expect(document.body.textContent).not.toMatch(/cheapest/i);
    expect(trigger.textContent).not.toMatch(/auto/i);

    await user.click(trigger);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /^Claude Sonnet 4\.6/ })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /^Claude Haiku 4\.5/ })).toBeTruthy();
    expect(menu.textContent).not.toMatch(/cheapest/i);
    await user.click(within(menu).getByRole("menuitem", { name: "Off — use first message" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "updateStudioSettings")?.args[0],
      ).toMatchObject({ titleModel: "off" }),
    );
    await waitFor(() => expect(trigger.textContent).toContain("Off — use first message"));

    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /^Claude Sonnet 4\.6/ }));
    await waitFor(() => expect(trigger.textContent).toContain("Claude Sonnet 4.6"));
    expect(studioStore.getState().studioSettings.titleModel).toEqual({
      provider: "claude-code",
      model: "claude-sonnet-4-6",
    });
  });

  it("mirrors the sticky default permissions, confirming Full access once", async () => {
    const { user } = await mountSettings();
    const group = screen.getByRole("group", { name: "Permissions" });
    await user.click(within(group).getByRole("button", { name: "Allow edits" }));
    expect(studioStore.getState().defaultPermissionMode).toBe("allow_edits");
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");

    await user.click(within(group).getByRole("button", { name: "Full access" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Enable Full access?" });
    await user.click(within(confirm).getByRole("button", { name: "Enable Full access" }));
    await waitFor(() => expect(studioStore.getState().defaultPermissionMode).toBe("full_access"));
    expect(studioStore.getState().fullAccessAcknowledged).toBe(true);

    await user.click(within(group).getByRole("button", { name: "Supervised" }));
    await user.click(within(group).getByRole("button", { name: "Full access" }));
    expect(screen.queryByRole("alertdialog", { name: "Enable Full access?" })).toBeNull();
    expect(studioStore.getState().defaultPermissionMode).toBe("full_access");
  });
});

const scopePatch = (
  baseRevision: number,
  patches: Parameters<
    ReturnType<typeof studioStore.getState>["actions"]["applyChangedEvent"]
  >[0]["patches"],
) => ({
  accountId: scopeA.accountId,
  workspaceId: scopeA.workspaceId,
  stream: "scope" as const,
  baseRevision,
  nextRevision: baseRevision + 1,
  patches,
});

describe("Studio store: projects and Settled edge cases", () => {
  it("starts Project home from the sticky default, not the open chat's Full access", async () => {
    await mountStudio();
    const stickyDefault = studioStore.getState().selectedPermissionMode;
    expect(stickyDefault).not.toBe("full_access");
    act(() => {
      studioStore.setState({
        selectedChatId: revenue.chatId,
        selectedPermissionMode: "full_access",
      });
    });
    act(() => studioStore.getState().actions.openProjectHome(board.projectId));
    const state = studioStore.getState();
    expect(state.selectedChatId).toBeNull();
    expect(state.newChatProjectId).toBe(board.projectId);
    expect(state.selectedPermissionMode).toBe(stickyDefault);
  });

  it("clears a new thread's project and the selected project once Main archives them", async () => {
    await mountStudio();
    act(() => {
      studioStore.getState().actions.selectProject(board.projectId);
      studioStore.getState().actions.setSidebarPane("files");
      studioStore.getState().actions.startNewChat(hiring.projectId);
    });
    expect(studioStore.getState().newChatProjectId).toBe(hiring.projectId);

    act(() => {
      studioStore
        .getState()
        .actions.applyChangedEvent(
          scopePatch(1, [{ kind: "project_upserted", project: { ...hiring, archivedAt: now } }]),
        );
    });
    let state = studioStore.getState();
    expect(state.newChatProjectId).toBeNull();
    expect(state.selectedProjectId).toBe(board.projectId);
    expect(state.sidebarPane).toBe("files");

    act(() => {
      studioStore
        .getState()
        .actions.applyChangedEvent(
          scopePatch(2, [{ kind: "project_upserted", project: { ...board, archivedAt: now } }]),
        );
    });
    state = studioStore.getState();
    expect(state.selectedProjectId).toBeNull();
    expect(state.sidebarPane).toBe("threads");
  });

  it("keeps a settled thread listed when deleting it fails", async () => {
    const settled = { ...makeChat("c-old-1", "Q2 retro"), status: "archived" as const };
    stubZeke({
      studioSnapshot: snapshotWith({ archivedChatCount: 1 }),
      studioHandlers: {
        listArchivedStudioChats: () => Promise.resolve({ ok: true, data: [settled] }),
        deleteStudioChat: () =>
          Promise.resolve({
            ok: false,
            error: "invalid_state",
            message: "This thread is still working.",
          }),
      },
    });
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    await act(() => studioStore.getState().actions.openSettled());
    expect(studioStore.getState().settledChats?.map((chat) => chat.chatId)).toEqual(["c-old-1"]);

    await act(() => studioStore.getState().actions.deleteSettledChat("c-old-1"));
    const state = studioStore.getState();
    expect(state.settledChats?.map((chat) => chat.chatId)).toEqual(["c-old-1"]);
    expect(state.actionError).toBe("This thread is still working.");
  });
});

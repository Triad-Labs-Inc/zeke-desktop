// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioProjectCodebase, StudioScope } from "@zeke/shared";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { resetStudioThreadStopForTests } from "../src/renderer/lib/studioThreadStop.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioThreadFoldsForTests } from "../src/renderer/lib/studioThreadFolds.ts";
import {
  openStudioThreadsPane,
  resetStudioThreadsPaneForTests,
} from "../src/renderer/lib/studioThreadsPane.ts";
import type { StudioSnapshot } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import {
  asksPerson,
  completed,
  fakeRun,
  type FakeThread,
  fakeThread,
  minuteOf,
  running,
} from "./studioThreadFixtures.ts";

/** The Threads pane beside a thread: when it shows, its rows, the keyboard, and live changes. */

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioThreadFoldsForTests();
  resetStudioThreadsPaneForTests();
  resetStudioThreadStopForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };

const site: StudioProjectCodebase = {
  codebaseId: "cb-site",
  projectId: null,
  name: "example-site",
  rootPath: "/w/example-site",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: "/w/example-site/.git",
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: minuteOf(0),
  createdAt: minuteOf(0),
  updatedAt: minuteOf(0),
};

const inSite = {
  chat: {
    codebaseId: site.codebaseId,
    executionMode: "worktree",
    worktreePath: "/wt/page",
    worktreeBranch: "feat/page",
  },
} as const;

const diff: StudioChatDiffSummary = {
  hasGitRepo: true,
  workingFolder: "/wt/page",
  branch: "feat/page",
  baseBranch: "main",
  totalAdditions: 212,
  totalDeletions: 18,
  files: [
    {
      path: "src/page.tsx",
      oldPath: null,
      status: "modified",
      additions: 212,
      deletions: 18,
      binary: false,
      staged: false,
      unstaged: true,
    },
  ],
  truncated: false,
  clean: false,
  inspectedAt: minuteOf(0),
};

const plan: ReadonlyArray<FakeThread> = [
  { id: "Launch plan", ...completed },
  { id: "Landing page", parent: "Launch plan", started: 1, ...completed, ...inSite },
  { id: "Code review", parent: "Landing page", root: "Launch plan", started: 2, ...running },
  { id: "Access check", parent: "Landing page", root: "Launch plan", started: 3, ...running },
  { id: "Audience", parent: "Launch plan", started: 4, ...running },
  { id: "Name ideas", parent: "Launch plan", started: 5, changed: 6, ...completed },
  { id: "Date check", parent: "Launch plan", started: 6, changed: 9, ...completed },
  { id: "Pricing", ...completed },
];

const mount = async (
  threads: ReadonlyArray<FakeThread> = plan,
  overrides: Partial<StudioSnapshot> = {},
  changes: StudioChatDiffSummary = diff,
) => {
  const chats = threads.map(fakeThread);
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      codebases: [site],
      chats,
      activeRuns: threads
        .filter((thread) => thread.activeRunStatus != null)
        .map((thread) => fakeRun(thread.id, thread.activeRunStatus ?? undefined)),
      ...overrides,
    },
    studioHandlers: {
      getStudioChatPage: (chatId) => {
        const chat = chats.find((summary) => summary.chat.chatId === chatId)?.chat;
        if (chat === undefined) throw new Error(`No thread ${chatId}`);
        return Promise.resolve({
          ok: true,
          data: {
            scope,
            chatId,
            chatRevision: 1,
            chat,
            messages: [],
            runs: [],
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        });
      },
      getStudioChatDiffSummary: () => Promise.resolve({ ok: true, data: changes }),
      getStudioChatFileDiff: () => new Promise(() => undefined),
    },
  });
  const user = userEvent.setup();
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return { zeke, user };
};

const go = (chatId: string | null) => act(() => studioStore.getState().actions.selectChat(chatId));

const show = async (
  chatId: string,
  threads?: ReadonlyArray<FakeThread>,
  changes?: StudioChatDiffSummary,
) => {
  const mounted = await mount(threads, {}, changes);
  await go(chatId);
  act(openStudioThreadsPane);
  return mounted;
};

const change = (id: string, to: Partial<FakeThread>, threads = plan) =>
  act(() => {
    const thread = threads.find((entry) => entry.id === id);
    if (thread === undefined) throw new Error(`No thread ${id}`);
    const next = fakeThread({ ...thread, activeRunStatus: null, ...to });
    studioStore.setState((state) => ({
      chats: state.chats.map((summary) => (summary.chat.chatId === id ? next : summary)),
    }));
  });

const button = () => screen.queryByRole("button", { name: /^Threads(,|$)/ });
const tree = () => screen.queryByRole("tree", { name: "Threads in Launch plan" });
const items = () => within(screen.getByRole("tree")).getAllByRole("treeitem");
const item = (name: string | RegExp) => screen.getByRole("treeitem", { name });
const titleOf = (row: Element | null | undefined) => row?.getAttribute("aria-label")?.split(",")[0];
const titles = () => items().map(titleOf);
const treeScroller = () => {
  const scroller = tree()?.parentElement;
  if (scroller == null) throw new Error("No list");
  return scroller;
};
const here = () => items().filter((row) => row.getAttribute("aria-current") === "page");
const focused = () => titleOf(document.activeElement);
/** The rows with a ring that turns. */
const turning = () =>
  items()
    .filter((row) => row.querySelector("[data-studio-thread-working]") !== null)
    .map(titleOf);
const steps = (row: Element) => row.querySelectorAll("[data-studio-tree-step]").length;

describe("when the pane shows", () => {
  it("opens and closes from the header of a thread with others in its tree only", async () => {
    const { user } = await mount();
    await go("Pricing");
    expect(button()).toBeNull();
    await go("Launch plan");
    const threads = screen.getByRole("button", { name: "Threads, 3 working" });
    expect(threads.getAttribute("aria-pressed")).toBe("false");
    await user.click(threads);
    expect(tree()).toBeTruthy();
    expect(threads.getAttribute("aria-pressed")).toBe("true");
    await user.click(threads);
    expect(tree()).toBeNull();
  });

  it("closes with its button and with Escape, and gives the focus back", async () => {
    const { user } = await show("Launch plan");
    await user.click(screen.getByRole("button", { name: "Close threads" }));
    expect(tree()).toBeNull();
    expect(document.activeElement).toBe(button());
    act(openStudioThreadsPane);
    act(() => item(/^Audience/).focus());
    await user.keyboard("{Escape}");
    expect(tree()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("is remembered apart for coding threads and for others", async () => {
    await show("Launch plan");
    await go("Pricing");
    expect(tree()).toBeNull();
    await go("Audience");
    expect(tree()).toBeTruthy();
    await go("Landing page");
    expect(tree()).toBeNull();
    await go("Audience");
    expect(tree()).toBeTruthy();
  });

  it("goes when the tree has one thread left, and comes back with the next", async () => {
    const pair: ReadonlyArray<FakeThread> = [
      { id: "Launch plan" },
      { id: "Audience", parent: "Launch plan", ...running },
    ];
    await show("Launch plan", pair);
    const all = studioStore.getState().chats;
    act(() => studioStore.setState({ chats: all.slice(0, 1) }));
    expect(tree()).toBeNull();
    expect(button()).toBeNull();
    act(() => studioStore.setState({ chats: all }));
    expect(tree()).toBeTruthy();
  });

  it("gives its place to a file's list and takes it back", async () => {
    await show("Launch plan");
    act(() => studioStore.getState().actions.openFilesDrawer("Launch plan"));
    expect(tree()).toBeNull();
    act(openStudioThreadsPane);
    expect(tree()).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Thread files" })).toBeNull();
  });
});

/** Lays the page out at this width, as its panes measure it. */
const layOut = (width: number) => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly report: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void;
      constructor(report: typeof this.report) {
        this.report = report;
      }
      observe() {
        this.report([{ contentRect: { width } }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
};

describe("too narrow for both", () => {
  it("closes for a thread opened from anywhere, of either kind, and can be opened there", async () => {
    layOut(500);
    await show("Launch plan");
    expect(tree()).toBeTruthy();
    await go("Audience");
    expect(tree()).toBeNull();
    act(openStudioThreadsPane);
    expect(tree()).toBeTruthy();
    // By way of a thread that has no tree, or remembers the pane apart.
    await go("Pricing");
    await go("Audience");
    expect(tree()).toBeNull();
    act(openStudioThreadsPane);
    await go("Landing page");
    await go("Audience");
    expect(tree()).toBeNull();
  });

  it("closes also when the room went while no pane showed", async () => {
    layOut(1200);
    await show("Launch plan");
    await go("Pricing");
    layOut(500);
    await go("Audience");
    expect(tree()).toBeNull();
  });

  it("makes way for the thread a row opens, with the focus on the button", async () => {
    layOut(500);
    const { user } = await show("Launch plan");
    act(() => item(/^Landing page/).focus());
    await user.keyboard("{Enter}");
    expect(studioStore.getState().selectedChatId).toBe("Landing page");
    expect(tree()).toBeNull();
    expect(document.activeElement).toBe(button());
  });
});

const changesTab = () => screen.findByRole("tab", { name: /^Changes/ });
/** The file whose changes show, and how. */
const shownChange = () => [
  screen.getByRole("button", { pressed: true, name: /page\.tsx|notes\.md/ }).title,
  screen.getByRole("radio", { checked: true }).textContent,
];

describe("beside Changes in a coding thread", () => {
  it("is a tab in the same pane, which keeps the focus and its width", async () => {
    layOut(1200);
    const { user } = await show("Landing page");
    const pane = screen.getByRole("complementary", { name: "Threads" });
    expect(pane.style.width).toBe("420px");
    const changes = await screen.findByRole("tab", { name: /^Changes\s*\+212\s*−18$/ });
    expect(screen.getByRole("tab", { name: /^Threads/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await user.click(changes);
    expect(screen.getByRole("complementary", { name: "Changed files" })).toBe(pane);
    expect(tree()).toBeNull();
    expect(screen.getByRole("group", { name: "Changed files" })).toBeTruthy();
    expect(document.activeElement).toBe(changes);
    expect(pane.style.width).toBe("420px");
    await user.keyboard("{ArrowRight}");
    expect(tree()).toBeTruthy();
    expect(focused()).toBeUndefined();
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: /^Threads/ }));
  });

  it("closes as one pane from either tab", async () => {
    const { user } = await show("Landing page");
    await user.click(await screen.findByRole("tab", { name: /^Changes/ }));
    await user.click(screen.getByRole("button", { name: "Close changed files" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("closes from the bar above the message box too", async () => {
    const { user } = await show("Landing page");
    await user.click(await screen.findByRole("tab", { name: /^Changes/ }));
    await user.click(screen.getByRole("button", { name: "Showing →" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("brings the tree back where it was scrolled to", async () => {
    const { user } = await show("Landing page");
    treeScroller().scrollTop = 80;
    fireEvent.scroll(treeScroller());
    await user.click(await screen.findByRole("tab", { name: /^Changes/ }));
    await user.click(screen.getByRole("tab", { name: /^Threads/ }));
    expect(treeScroller().scrollTop).toBe(80);
    // Closed and opened, it starts at the open thread.
    await user.keyboard("{Escape}");
    act(openStudioThreadsPane);
    expect(treeScroller().scrollTop).toBe(0);
  });

  it("comes back to the file and the layout the person was on, in that thread only", async () => {
    const file = diff.files[0]!;
    const notes = { ...file, path: "docs/notes.md", additions: 0, deletions: 0 };
    const threads = [
      ...plan,
      { id: "Footer", parent: "Launch plan", started: 7, ...completed, ...inSite },
    ];
    const { user } = await show("Landing page", threads, { ...diff, files: [file, notes] });
    await user.click(await changesTab());
    expect(shownChange()).toEqual(["src/page.tsx", "Unified"]);
    await user.click(screen.getByRole("button", { name: /notes\.md/ }));
    await user.click(screen.getByRole("radio", { name: "Split" }));
    await user.click(screen.getByRole("tab", { name: /^Threads/ }));
    await user.click(await changesTab());
    expect(shownChange()).toEqual(["docs/notes.md", "Split"]);

    await user.click(screen.getByRole("tab", { name: /^Threads/ }));
    await go("Footer");
    await user.click(await changesTab());
    expect(shownChange()).toEqual(["src/page.tsx", "Unified"]);

    // Closed and opened, it starts at the first file.
    await user.click(screen.getByRole("button", { name: /notes\.md/ }));
    await user.click(screen.getByRole("button", { name: "Close changed files" }));
    act(openStudioThreadsPane);
    await user.click(await changesTab());
    expect(shownChange()).toEqual(["src/page.tsx", "Unified"]);
  });

  it("keeps the changes of a thread without a tree as they were", async () => {
    await mount([{ id: "Alone", ...completed, ...inSite }]);
    await go("Alone");
    act(() => studioStore.getState().actions.openDiffPane("Alone"));
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("heading", { name: "Changed files" })).toBeTruthy();
  });
});

describe("the tree", () => {
  it("shows every thread of it, wherever the open one is", async () => {
    await show("Code review");
    expect(titles()).toEqual([
      "Launch plan",
      "Landing page",
      "Code review",
      "Access check",
      "Audience",
      "2 done",
    ]);
    expect(here().map(titleOf)).toEqual(["Code review"]);
    expect(item(/^Launch plan/).textContent).toContain("Main thread");
    expect(item(/^Landing page/).textContent).toContain("Waiting for 2 threads · example-site");
    expect(item(/^Code review/).textContent).toContain("You are here");
    expect(screen.getByRole("complementary", { name: "Threads" }).textContent).toContain(
      "3 working",
    );
  });

  it("turns a ring only for a thread at work itself, not for one that waits for those inside", async () => {
    await show("Launch plan");
    expect(turning()).toEqual(["Code review", "Access check", "Audience"]);
    change("Landing page", running);
    expect(turning()).toEqual(["Landing page", "Code review", "Access check", "Audience"]);
    change("Landing page", completed);
    expect(turning()).toEqual(["Code review", "Access check", "Audience"]);
  });

  it("opens a row's thread and stays, whatever kind of thread it is", async () => {
    const { user } = await show("Launch plan");
    const page = item(/^Landing page/);
    await user.click(page);
    expect(studioStore.getState().selectedChatId).toBe("Landing page");
    // The very same row, now marked, under the tabs of a coding thread.
    expect(item(/^Landing page/)).toBe(page);
    expect(here()).toEqual([page]);
    expect(document.activeElement).toBe(page);
    await user.click(item(/^Audience/));
    expect(here().map(titleOf)).toEqual(["Audience"]);
  });

  it("stops stepping in after three levels, and says the level in other ways", async () => {
    const chain = Array.from({ length: 6 }, (_, index) => ({
      id: `Step ${index}`,
      root: index === 0 ? null : "Step 0",
      ...(index === 0 ? {} : { parent: `Step ${index - 1}` }),
      ...running,
    }));
    await show("Step 0", chain);
    expect(items().map(steps)).toEqual([0, 1, 2, 3, 3, 3]);
    expect(items().map((row) => row.getAttribute("aria-level"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
    expect(item(/^Step 3/).textContent).not.toContain("under");
    expect(item(/^Step 5/).textContent).toContain("under Step 4");
    expect(item(/^Step 5, .*under Step 4$/)).toBeTruthy();
  });

  it.each([
    ["asks the person", asksPerson, "Needs an answer", "1 question to answer"],
    [
      "needs an approval",
      { activeRunStatus: "waiting_approval", pendingApprovalCount: 1 },
      "Needs approval",
      "1 pending approval",
    ],
    ["was interrupted", { lastRunStatus: "interrupted" }, "Interrupted", "interrupted"],
    ["failed", { lastRunStatus: "failed" }, "Failed", "failed"],
  ] satisfies ReadonlyArray<readonly [string, Partial<FakeThread>, string, string]>)(
    "marks the one thread that %s, and says so at the top",
    async (_, state, words, spoken) => {
      await show("Launch plan");
      change("Code review", state);
      // Said once, whatever the row says beside its title.
      const row = item(new RegExp(`^Code review, ${spoken}(,|$)`));
      expect(row.textContent).toContain(words);
      expect(item(/^Landing page/).textContent).not.toContain(words);
      const pane = screen.getByRole("complementary", { name: "Threads" });
      expect(pane.querySelector("p")?.textContent).toMatch(/^1 .* · 2 working$/);
    },
  );

  it("opens finished ones in place, apart from the sidebar's", async () => {
    const { user } = await show("Launch plan");
    const line = item("2 done, threads inside Launch plan");
    await user.click(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect(titles().slice(5)).toEqual(["2 done", "Date check", "Name ideas"]);
    expect(item(/^Date check, done/)).toBeTruthy();
  });
});

const pressStop = () => fireEvent.click(screen.getByRole("button", { name: "Stop Audience" }));
const stopAll = () => screen.queryByRole("button", { name: "Stop all threads in Launch plan" });

const limitOn = (provider: "claude-code" | "codex") =>
  ({ kind: "limit", provider, until: null }) as const;

describe("an AI account that is out of usage", () => {
  it("gives way in a narrow pane, with nothing after it", async () => {
    const queued = { activeRunStatus: "queued", lastRunStatus: "queued" } as const;
    const lastTarget = {
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised" },
    } as const;
    await show("Launch plan", [
      { id: "Launch plan", ...running },
      { id: "Audience", parent: "Launch plan", started: 1, ...queued, chat: { lastTarget } },
      { id: "Name ideas", parent: "Launch plan", started: 2, ...queued, chat: { lastTarget } },
    ]);
    const until = new Date(Date.now() + 3 * 86_400_000).toISOString();
    act(() => {
      studioStore.setState({
        runWaits: {
          "run-Audience": { ...limitOn("claude-code"), until },
          "run-Name ideas": "slot",
        },
      });
    });
    const words = within(item(/^Audience/)).getByTitle(/^Waiting for Claude until /);
    expect(words.parentElement?.className).not.toContain("shrink-0");
    expect(words.parentElement?.nextElementSibling).toBeNull();
    const short = within(item(/^Name ideas/)).getByTitle("Waiting for a free slot");
    expect(short.parentElement?.nextElementSibling).not.toBeNull();
  });

  it("is named in the rows of the threads that wait for it, the main one's too", async () => {
    const queued = { activeRunStatus: "queued", lastRunStatus: "queued" } as const;
    const threads: ReadonlyArray<FakeThread> = [
      { id: "Launch plan", ...queued },
      { id: "Audience", parent: "Launch plan", started: 1, ...queued },
      { id: "Name ideas", parent: "Launch plan", started: 2, ...running },
    ];
    await show("Launch plan", threads);
    act(() => {
      studioStore.setState({
        runWaits: { "run-Launch plan": limitOn("claude-code"), "run-Audience": limitOn("codex") },
      });
    });
    expect(item(/^Launch plan/).textContent).toContain("Waiting for Claude");
    expect(item(/^Audience/).textContent).toContain("Waiting for Codex");
    expect(item(/^Audience/).getAttribute("aria-label")).toContain("waiting for codex");
    act(() => studioStore.setState({ runWaits: { "run-Launch plan": limitOn("codex") } }));
    expect(item(/^Launch plan/).textContent).toContain("Waiting for Codex");
    expect(item(/^Audience/).textContent).not.toContain("Waiting for Codex");
  });
});

describe("stopping", () => {
  it("stops the thread of the one row with everything inside it, without opening it", async () => {
    const { zeke, user } = await show("Launch plan");
    await user.click(screen.getByRole("button", { name: "Stop Audience" }));
    // Its own work is done, but not that of the two inside it.
    await user.click(screen.getByRole("button", { name: "Stop 2 threads inside Landing page" }));
    const stopped = zeke.studioCalls.filter((call) => call.name === "stopStudioThread");
    // The task the row shows is named, so that one that takes its place is left alone.
    expect(stopped.map(({ args }) => args[0])).toEqual([
      {
        chatId: "Audience",
        seen: { runId: "run-Audience", withInside: false },
        expectedScope: scope,
      },
      { chatId: "Landing page", expectedScope: scope },
    ]);
    expect(studioStore.getState().selectedChatId).toBe("Launch plan");
  });

  it("takes two quick presses for one, so what goes next is not stopped as well", async () => {
    const { zeke } = await show("Launch plan");
    const stops = () => zeke.studioCalls.filter((call) => call.name === "stopStudioThread").length;
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    pressStop();
    // The next task in its queue is up by now.
    act(() =>
      studioStore.setState((state) => ({
        activeRuns: state.activeRuns.map((run) =>
          run.chatId === "Audience" ? { ...run, runId: "run-next" } : run,
        ),
      })),
    );
    now.mockReturnValue(10_300);
    pressStop();
    expect(stops()).toBe(1);
    now.mockReturnValue(10_600);
    pressStop();
    expect(stops()).toBe(2);
  });

  it("is offered only where something can be stopped", async () => {
    await show("Launch plan");
    expect(screen.queryByRole("button", { name: /^Stop .*Name ideas/ })).toBeNull();
    change("Audience", { activeRunStatus: "cancelling" });
    expect(screen.queryByRole("button", { name: "Stop Audience" })).toBeNull();
    expect(item(/^Audience/).textContent).toContain("Stopping…");
  });

  it("names no task when it stops all of them, and with a row's, what is inside", async () => {
    const { zeke, user } = await show(
      "Launch plan",
      plan.map((thread) =>
        ["Launch plan", "Landing page"].includes(thread.id) ? { ...thread, ...running } : thread,
      ),
    );
    await user.click(
      screen.getByRole("button", { name: "Stop Landing page and 2 threads inside" }),
    );
    await user.click(stopAll()!);
    const stopped = zeke.studioCalls.filter((call) => call.name === "stopStudioThread");
    expect(stopped.map(({ args }) => args[0])).toEqual([
      {
        chatId: "Landing page",
        seen: { runId: "run-Landing page", withInside: true },
        expectedScope: scope,
      },
      { chatId: "Launch plan", isForAll: true, expectedScope: scope },
    ]);
  });

  it("stops the whole tree from any thread in it, and keeps the keyboard there", async () => {
    const { zeke, user } = await show("Code review");
    act(() => stopAll()?.focus());
    await user.keyboard("{Enter}");
    const stopped = zeke.studioCalls.filter((call) => call.name === "stopStudioThread");
    expect(stopped.map(({ args }) => args[0])).toMatchObject([{ chatId: "Launch plan" }]);
    expect(document.activeElement).toBe(stopAll());
    for (const id of ["Code review", "Access check"]) {
      change(id, { lastRunStatus: "cancelled" });
    }
    // One thread is still at work, and then only waits for an approval.
    change("Audience", { activeRunStatus: "waiting_approval", pendingApprovalCount: 1 });
    expect(stopAll()).not.toBeNull();
    change("Audience", { lastRunStatus: "cancelled" });
    expect(stopAll()).toBeNull();
    expect(focused()).toBe("Code review");
    await user.keyboard("{Enter}");
    expect(studioStore.getState().selectedChatId).toBe("Code review");
  });

  it("opens nothing for the second of two quick presses on a row's Stop", async () => {
    const { user } = await show("Launch plan");
    act(() => screen.getByRole("button", { name: "Stop Audience" }).focus());
    await user.keyboard("{Enter}");
    change("Audience", { activeRunStatus: "cancelling" });
    expect(focused()).toBe("Audience");
    await user.keyboard("{Enter}");
    expect(studioStore.getState().selectedChatId).toBe("Launch plan");
  });

  it("offers Stop all beside the tree only, not beside the changes", async () => {
    const { user } = await show("Landing page");
    expect(stopAll()).not.toBeNull();
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    expect(stopAll()).toBeNull();
  });
});

describe("the keyboard", () => {
  it("has one tab stop, at the open thread, and walks the tree with arrow keys", async () => {
    const { user } = await show("Landing page");
    const stops = items().filter((row) => row.getAttribute("tabindex") === "0");
    expect(stops.map(titleOf)).toEqual(["Landing page"]);
    act(() => item(/^Landing page/).focus());
    await user.keyboard("{ArrowRight}");
    expect(focused()).toBe("Code review");
    await user.keyboard("{ArrowRight}{ArrowDown}");
    expect(focused()).toBe("Access check");
    await user.keyboard("{ArrowLeft}");
    expect(focused()).toBe("Landing page");
    await user.keyboard("{ArrowLeft}");
    expect(focused()).toBe("Launch plan");
    await user.keyboard("{End}");
    expect(focused()).toBe("2 done");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(focused()).toBe("Date check");
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    expect(items()).toHaveLength(6);
    await user.keyboard("{Home}{ArrowDown}{ArrowDown}{Enter}");
    expect(studioStore.getState().selectedChatId).toBe("Code review");
    expect(focused()).toBe("Code review");
    // From a row, Tab reaches its Stop.
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop Code review" }));
  });
});

describe("live changes", () => {
  it("move the focus to what hides its row, or to the thread it was in", async () => {
    await show("Launch plan");
    act(() => item(/^Audience/).focus());
    change("Audience", { ...completed, changed: 20 });
    expect(focused()).toBe("3 done");
    act(() => item(/^Code review/).focus());
    act(() =>
      studioStore.setState((state) => ({
        chats: state.chats.filter((summary) => summary.chat.chatId !== "Code review"),
      })),
    );
    expect(focused()).toBe("Landing page");
  });

  it("keep the same row and focus when its parent goes, and a new one starts above", async () => {
    await show("Launch plan");
    const review = item(/^Code review/);
    act(() => review.focus());
    act(() =>
      studioStore.setState((state) => ({
        chats: [
          ...state.chats.filter((summary) => summary.chat.chatId !== "Landing page"),
          fakeThread({ id: "First", parent: "Launch plan", started: 0, ...running }),
        ],
      })),
    );
    expect(titles().slice(0, 3)).toEqual(["Launch plan", "First", "Code review"]);
    expect(item(/^Code review/)).toBe(review);
    expect(review.getAttribute("aria-level")).toBe("2");
    expect(document.activeElement).toBe(review);
  });

  it("scroll to the open thread when it changes, and not with news of a thread", async () => {
    await show("Launch plan");
    const scroller = tree()?.parentElement;
    if (scroller == null) throw new Error("No list");
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 400, 200));
    vi.spyOn(item(/^Audience/), "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 350, 400, 52),
    );
    await go("Audience");
    expect(scroller.scrollTop).toBe(102);
    change("Code review", asksPerson);
    expect(scroller.scrollTop).toBe(102);
  });

  it("redraw one row of hundreds for one update, however deep", async () => {
    const many: ReadonlyArray<FakeThread> = [
      { id: "Launch plan" },
      ...Array.from({ length: 400 }, (_, index) => ({
        id: `T${index}`,
        parent: index < 10 ? "Launch plan" : `T${index - 10}`,
        root: "Launch plan",
        started: index,
        ...running,
      })),
    ];
    await show("Launch plan", many);
    expect(items()).toHaveLength(401);
    const redrawn = new Set<string>();
    const watcher = new MutationObserver((records) => {
      for (const { target } of records) {
        const element = target instanceof Element ? target : target.parentElement;
        redrawn.add(titleOf(element?.closest('[role="treeitem"]')) ?? "elsewhere");
      }
    });
    const list = tree();
    if (list === null) throw new Error("No tree");
    // A row reads its thread's model from this each time it is drawn.
    const drawn = new Set<string>();
    act(() =>
      studioStore.setState((state) => ({
        chats: state.chats.map((summary) => {
          const chat = { ...summary.chat };
          Object.defineProperty(chat, "lastTarget", {
            enumerable: true,
            get: () => {
              drawn.add(chat.chatId);
              return null;
            },
          });
          return { ...summary, chat };
        }),
      })),
    );
    expect(drawn).toContain("T200");
    drawn.clear();
    watcher.observe(list, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    change("T395", { activeRunStatus: "cancelling", lastRunStatus: "running" }, many);
    await act(() => Promise.resolve());
    watcher.disconnect();
    expect([...redrawn]).toEqual(["T395"]);
    // The one that changed is a plain object again; the message box reads the open one's.
    expect([...drawn].filter((id) => id !== "Launch plan")).toEqual([]);
  });

  it("tick only on the rows of threads at work themselves", async () => {
    await show("Launch plan", [
      ...plan.map((thread) =>
        thread.id === "Access check"
          ? { ...thread, activeRunStatus: "cancelling" as const }
          : thread,
      ),
      { id: "Next", parent: "Launch plan", activeRunStatus: "queued" },
      {
        id: "Asks",
        parent: "Launch plan",
        activeRunStatus: "waiting_approval",
        pendingApprovalCount: 1,
      },
    ]);
    const ticking = [...document.querySelectorAll("[role=treeitem] [data-studio-elapsed]")].map(
      (timer) => titleOf(timer.closest("[role=treeitem]")),
    );
    expect(ticking).toEqual(["Code review", "Access check", "Audience"]);
  });
});

const menu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Actions for this thread" }));
  return (await screen.findAllByRole("menuitem")).map((each) => each.textContent);
};

describe("the page header's menu", () => {
  it("moves a thread too deep for the sidebar out, and back under the one that started it", async () => {
    const { zeke, user } = await mount();
    const moved = () =>
      zeke.studioCalls.filter(({ name }) => name === "moveStudioThread").map(({ args }) => args[0]);
    await go("Launch plan");
    expect(await menu(user)).toEqual(["Copy ID"]);
    await user.keyboard("{Escape}");

    await go("Code review");
    expect(await menu(user)).toEqual([
      "Copy ID",
      "Make it a separate threadIt no longer reports back.",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Make it a separate thread" }));
    expect(moved()).toMatchObject([{ chatId: "Code review", parentChatId: null }]);

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    change("Code review", {
      startedInChatId: "Landing page",
      chat: { parentChatId: null, rootChatId: null },
    });
    expect(await menu(user)).toEqual([
      "Copy ID",
      "Move under Landing pageIt reports back there when it’s done.",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Move under Landing page" }));
    expect(moved().at(-1)).toMatchObject({ chatId: "Code review", parentChatId: "Landing page" });
  });
});

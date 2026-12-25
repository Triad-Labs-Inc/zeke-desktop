// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  RunnerProviderCapability,
  StudioActivityItem,
  StudioLibraryFile,
  StudioMessage,
  StudioProjectCodebase,
  StudioRun,
  StudioScope,
  StudioThreadMessage,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { resetStudioStartedThreadsForTests } from "../src/renderer/lib/studioStartedThreads.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioThreadFoldsForTests } from "../src/renderer/lib/studioThreadFolds.ts";
import {
  openStudioThreadsPane,
  resetStudioThreadsPaneForTests,
} from "../src/renderer/lib/studioThreadsPane.ts";
import {
  studioChatStream,
  type StudioChatPage,
  type StudioChatSummary,
  type StudioPatch,
  type StudioSnapshot,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";
import {
  asksPerson,
  completed,
  fakeRun,
  type FakeThread,
  fakeThread,
  minuteOf,
  running,
} from "./studioThreadFixtures.ts";

/**
 * Threads inside a thread as its conversation shows them: the card where they
 * were started, the report that comes back, and the task at the top of one.
 */

installDialogShims();

/** The minute it is in the made-up day. */
const nowMinute = 20;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(minuteOf(nowMinute)) });
});

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioStartedThreadsForTests();
  resetStudioThreadFoldsForTests();
  resetStudioThreadsPaneForTests();
  window.localStorage.clear();
  vi.useRealTimers();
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

const capability = (
  provider: RunnerProviderCapability["provider"],
  model: string,
  label: string,
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: "/bin/agent",
  version: "1.0.0",
  minimumVersion: null,
  configDir: null,
  models: [model],
  modelInfos: [
    {
      id: model,
      label,
      description: null,
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["medium", "high"],
      options: [],
    },
  ],
  authCommand: null,
  installCommand: null,
  detail: null,
});

const capabilities = [
  capability("claude-code", "opus", "Opus"),
  capability("codex", "astra", "Astra"),
];

const targetOf = (provider: "claude-code" | "codex"): StudioRun["target"] => ({
  providerInstanceId: `${provider}:default`,
  provider,
  model: provider === "codex" ? "astra" : "opus",
  options: { permissionMode: "supervised", reasoningEffort: "high" },
});

const byRun = (runId: string, chat: FakeThread["chat"] = {}) => ({
  createdBy: "agent" as const,
  spawnedByRunId: runId,
  lastTarget: targetOf("claude-code"),
  ...chat,
});

const inSite = {
  codebaseId: site.codebaseId,
  executionMode: "worktree",
  worktreePath: "/wt/page",
  worktreeBranch: "feat/page",
} as const;

const landing: FakeThread = {
  id: "Landing page",
  parent: "Launch plan",
  started: 1,
  ...running,
  chat: byRun("run-start", inSite),
};
const audience: FakeThread = {
  id: "Audience",
  parent: "Launch plan",
  started: 2,
  ...running,
  chat: byRun("run-start", { lastTarget: targetOf("codex") }),
};
const plan: ReadonlyArray<FakeThread> = [
  { id: "Launch plan", ...completed },
  landing,
  audience,
  { id: "Pricing", ...completed },
];

const runOf = (runId: string, chatId: string, extra: Partial<StudioRun> = {}): StudioRun => ({
  ...fakeRun(chatId, "completed"),
  runId,
  origin: "studio",
  target: targetOf("claude-code"),
  assistantMessageId: `reply-${runId}`,
  finishedAt: minuteOf(3),
  ...extra,
});

const messageOf = (
  run: StudioRun,
  role: StudioMessage["role"],
  content: string,
  extra: Partial<StudioMessage> = {},
): StudioMessage => ({
  messageId: `${role === "user" ? "asked" : "reply"}-${run.runId}`,
  chatId: run.chatId,
  runId: run.runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: minuteOf(0),
  updatedAt: minuteOf(0),
  ...extra,
});

const stepOf = (id: string, extra: Partial<StudioActivityItem> = {}): StudioActivityItem => ({
  id,
  kind: "tool",
  title: `Step ${id}`,
  detail: null,
  status: "completed",
  startedAt: minuteOf(1),
  finishedAt: minuteOf(1),
  contentOffset: 0,
  ...extra,
});

const startOf = (chatId: string, title = chatId): StudioActivityItem =>
  stepOf(`start-${chatId}`, { title: `Started “${title}”`, startedThread: { chatId, title } });

const startRun = runOf("run-start", "Launch plan");
const launchPage: Partial<StudioChatPage> = {
  messages: [
    messageOf(startRun, "user", "Build it, and look into the audience"),
    messageOf(startRun, "assistant", "Both are under way."),
  ],
  runs: [startRun],
  activities: { "run-start": [startOf("Landing page"), startOf("Audience")] },
};

const mailOf = (
  kind: StudioThreadMessage["kind"],
  from: string | null,
  to: string,
  body: string,
  extra: Partial<StudioThreadMessage> = {},
): StudioThreadMessage => ({
  id: `${kind}-${from}-${to}`,
  fromChatId: from,
  fromLabel: from ?? "Launch plan",
  fromRunId: null,
  toChatId: to,
  kind,
  body,
  payload: null,
  inReplyTo: null,
  state: "delivered",
  createdAt: minuteOf(4),
  deliveredRunId: "run-read",
  deliveredAt: minuteOf(4),
  ...extra,
});

interface Setup {
  readonly threads?: ReadonlyArray<FakeThread>;
  readonly pages?: Readonly<Record<string, Partial<StudioChatPage>>>;
  readonly snapshot?: Partial<StudioSnapshot>;
  /** The settled threads, as Main has them now. */
  readonly settled?: () => ReadonlyArray<StudioChatSummary["chat"]>;
}

const zekeWith = ({
  threads = plan,
  pages = { "Launch plan": launchPage },
  snapshot = {},
  settled = () => [],
}: Setup): Parameters<typeof stubZeke>[0] => {
  const chats = threads.map(fakeThread);
  return {
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      codebases: [site],
      capabilities,
      chats,
      activeRuns: chats
        .filter(({ activeRunStatus }) => activeRunStatus !== null)
        .map(({ chat }) => ({ ...fakeRun(chat.chatId), startedAt: minuteOf(nowMinute - 2) })),
      ...snapshot,
    },
    studioHandlers: {
      getStudioChatPage: (chatId) => {
        const chat = [...chats.map((summary) => summary.chat), ...settled()].find(
          (entry) => entry.chatId === chatId,
        );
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
            ...pages[chatId],
          },
        });
      },
      listArchivedStudioChats: () => Promise.resolve({ ok: true, data: settled() }),
      getStudioChatDiffSummary: () => new Promise(() => undefined),
    },
  };
};

const go = (chatId: string) => act(() => studioStore.getState().actions.selectChat(chatId));

const show = async (chatId: string, setup: Setup = {}) => {
  const zeke = stubZeke(zekeWith(setup));
  const user = userEvent.setup();
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await go(chatId);
  return { zeke, user };
};

let revision = 1;
beforeEach(() => {
  revision = 1;
});
/** What Main sends when something in the list changed. */
const push = (...patches: ReadonlyArray<StudioPatch>) =>
  act(async () => {
    studioStore.getState().actions.applyChangedEvent({
      ...scope,
      stream: "scope",
      baseRevision: revision,
      nextRevision: ++revision,
      patches,
    });
  });
const upsert = (thread: FakeThread): StudioPatch => ({
  kind: "chat_upserted",
  summary: fakeThread(thread),
});

const card = () => screen.getByRole("list", { name: "Threads started here" });
const row = (chatId: string): HTMLElement => {
  const found = card().querySelector<HTMLElement>(
    `[data-studio-started-thread="${CSS.escape(chatId)}"]`,
  );
  if (found === null) throw new Error(`No row for ${chatId}`);
  return found;
};
const rowTexts = () =>
  within(card())
    .getAllByRole("listitem")
    .map((item) => item.textContent);
const tree = () => screen.queryByRole("tree", { name: "Threads in Launch plan" });
/** The threads Main was asked to stop, each with everything inside it. */
const stoppedIn = ({ studioCalls }: Awaited<ReturnType<typeof show>>["zeke"]) =>
  studioCalls.flatMap(({ name, args: [request] }) =>
    name === "stopStudioThread" &&
    typeof request === "object" &&
    request !== null &&
    "chatId" in request
      ? [request.chatId]
      : [],
  );
const openChatId = () => studioStore.getState().selectedChatId;

describe("the card of the threads a turn started", () => {
  it("has a row for each, in place of the steps that started them", async () => {
    await show("Launch plan");
    expect(rowTexts()).toEqual([
      "Landing pageOpus High · Own copy of example-siteWorking, 2 minStopOpen",
      "AudienceCodex, Astra HighWorking, 2 minStopOpen",
    ]);
    expect(screen.queryByText(/Started “/)).toBeNull();
    // The steps are not counted either.
    expect(screen.queryByText(/step/)).toBeNull();
    const reply = screen.getByText("Both are under way.");
    expect(card().compareDocumentPosition(reply)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("is there after a restart with no step to tell of them, and only in its own turn", async () => {
    const other = runOf("run-other", "Launch plan");
    await show("Launch plan", {
      pages: {
        "Launch plan": {
          ...launchPage,
          messages: [
            ...(launchPage.messages ?? []),
            messageOf(other, "user", "Thanks"),
            messageOf(other, "assistant", "Any time."),
          ],
          runs: [startRun, other],
          activities: {},
        },
      },
    });
    expect(screen.getAllByRole("list", { name: "Threads started here" })).toHaveLength(1);
    expect(rowTexts()).toHaveLength(2);
  });

  it("keeps a call that was refused as a step", async () => {
    await show("Launch plan", {
      threads: [{ id: "Launch plan", ...completed }],
      pages: {
        "Launch plan": {
          ...launchPage,
          activities: {
            "run-start": [stepOf("no", { title: "Tried to start a thread", status: "failed" })],
          },
        },
      },
    });
    expect(screen.queryByRole("list", { name: "Threads started here" })).toBeNull();
    expect(screen.getByRole("button", { name: /1 step/ })).toBeTruthy();
  });

  it("follows a thread through its states, its name and its end", async () => {
    await show("Launch plan");
    const says = (words: string) => expect(row("Landing page").textContent).toContain(words);
    const rest = { ...landing, activeRunStatus: null };
    await push(upsert({ ...landing, activeRunStatus: "cancelling" }));
    says("Stopping…");
    // Only an agent at work has a time beside it.
    expect(row("Landing page").textContent).not.toContain("min");
    expect(within(row("Landing page")).queryByRole("button", { name: /^Stop/ })).toBeNull();
    await push(upsert({ ...landing, activeRunStatus: "queued", lastRunStatus: "queued" }));
    says("QueuedStop");
    await push(
      upsert({ ...landing, activeRunStatus: "waiting_approval", pendingApprovalCount: 1 }),
    );
    says("Needs approvalStop");
    await push(upsert({ ...rest, ...asksPerson }));
    says("Needs an answer");
    await push(upsert({ ...rest, lastRunStatus: "failed" }));
    says("Failed");
    await push(upsert({ ...rest, lastRunStatus: "cancelled" }));
    says("Stopped");
    await push(upsert({ ...rest, lastRunStatus: "interrupted" }));
    says("Interrupted");
    await push(
      upsert({
        ...rest,
        ...completed,
        workedMs: 14.4 * 60_000,
        chat: { ...landing.chat, title: "Spring page" },
      }),
    );
    expect(row("Landing page").textContent).toBe(
      "Spring pageOpus High · Own copy of example-siteDone in 14 minOpen",
    );
    expect(row("Audience").textContent).toContain("Working, 2 min");
  });

  it("says the same as the store of a thread that waits for the ones inside it", async () => {
    await show("Launch plan", {
      threads: [
        ...plan.filter(({ id }) => id !== "Landing page"),
        { ...landing, activeRunStatus: null, ...completed },
        { id: "Review", parent: "Landing page", root: "Launch plan", started: 3, ...running },
        { id: "Check", parent: "Landing page", root: "Launch plan", started: 4, ...asksPerson },
      ],
    });
    expect(row("Landing page").textContent).toContain(
      "1 needs an answer inside · 1 working inside",
    );
    expect(row("Landing page").textContent).not.toContain("Done");
  });

  it("tells a settled thread, with the way back, from a deleted one", async () => {
    const settled: Array<StudioChatSummary["chat"]> = [];
    const { zeke, user } = await show("Launch plan", { settled: () => settled });
    const { chat } = fakeThread({
      ...landing,
      chat: { ...landing.chat, title: "Spring page", status: "archived" },
    });
    settled.push(chat);
    await push(
      { kind: "chat_deleted", chatId: "Landing page", detachLibraryFiles: false },
      { kind: "archived_count_changed", archivedChatCount: 1 },
    );
    await waitFor(() => expect(row("Landing page").textContent).toBe("Spring pageSettledReopen"));

    await push({ kind: "chat_deleted", chatId: "Audience", detachLibraryFiles: true });
    await waitFor(() => expect(row("Audience").textContent).toBe("AudienceDeleted"));
    // One read of the settled threads was enough for both.
    expect(zeke.studioCalls.filter(({ name }) => name === "listArchivedStudioChats").length).toBe(
      1,
    );

    await user.click(within(card()).getByRole("button", { name: "Reopen Spring page" }));
    expect(zeke.studioCalls.some(({ name }) => name === "reopenStudioChat")).toBe(true);
    await push(upsert({ ...landing, activeRunStatus: null, ...completed }));
    expect(row("Landing page").textContent).toContain("Done");
  });

  it("stops one thread and keeps the keyboard in its row", async () => {
    const { zeke, user } = await show("Launch plan");
    const stop = within(row("Audience")).getByRole("button", { name: "Stop Audience" });
    act(() => stop.focus());
    await user.keyboard("{Enter}");
    expect(stoppedIn(zeke)).toEqual(["Audience"]);
    await push(upsert({ ...audience, activeRunStatus: "cancelling" }));
    expect(document.activeElement).toBe(
      within(row("Audience")).getByRole("button", { name: "Open Audience" }),
    );
  });

  it("stops a thread that only waits for the ones at work inside it", async () => {
    const { zeke, user } = await show("Launch plan", {
      threads: [
        { id: "Launch plan", ...completed },
        { ...landing, activeRunStatus: null, ...completed },
        { id: "Review", parent: "Landing page", root: "Launch plan", started: 3, ...running },
        {
          id: "Check",
          parent: "Landing page",
          root: "Launch plan",
          started: 4,
          activeRunStatus: "queued",
          lastRunStatus: "queued",
        },
      ],
    });
    expect(row("Landing page").textContent).toContain("1 working insideStop");
    await user.click(
      within(card()).getByRole("button", { name: "Stop 2 threads inside Landing page" }),
    );
    expect(stoppedIn(zeke)).toEqual(["Landing page"]);
  });

  it("opens a thread with the Threads pane as it was: open or closed", async () => {
    const { user } = await show("Launch plan");
    await user.click(screen.getByRole("button", { name: "Open Landing page" }));
    expect(openChatId()).toBe("Landing page");
    expect(tree()).toBeNull();
    await go("Launch plan");
    act(openStudioThreadsPane);
    // The pane is remembered apart for coding threads, and still comes along.
    await user.click(within(card()).getByRole("button", { name: "Open Landing page" }));
    expect(openChatId()).toBe("Landing page");
    expect(tree()).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to Launch plan" }));
    expect(openChatId()).toBe("Launch plan");
    expect(tree()).not.toBeNull();
  });
});

describe("a long conversation with many cards", () => {
  it("redraws nothing while text streams, and one row when one thread changes", async () => {
    const turns = Array.from({ length: 40 }, (_, turn) => runOf(`run-${turn}`, "Launch plan"));
    const threads: ReadonlyArray<FakeThread> = turns.flatMap(({ runId }, turn) =>
      ["a", "b"].map((letter) => ({
        id: `${turn}${letter}`,
        parent: "Launch plan",
        started: turn,
        ...running,
        chat: byRun(runId),
      })),
    );
    const last = runOf("run-last", "Launch plan", { status: "running", finishedAt: null });
    await show("Launch plan", {
      threads: [{ id: "Launch plan", ...running }, ...threads],
      pages: {
        "Launch plan": {
          messages: [
            ...turns.map((run) => messageOf(run, "assistant", `Turn ${run.runId}`)),
            messageOf(last, "assistant", "Writing", { finalized: false }),
          ],
          runs: [...turns, last],
          activities: {},
        },
      },
    });
    expect(screen.getAllByRole("list", { name: "Threads started here" })).toHaveLength(40);

    // A row reads its thread's model from this each time it is drawn.
    const drawn: Array<string> = [];
    act(() =>
      studioStore.setState((state) => ({
        chats: state.chats.map((summary) => {
          const chat = { ...summary.chat };
          const { chatId, lastTarget } = chat;
          Object.defineProperty(chat, "lastTarget", {
            enumerable: true,
            get: () => {
              drawn.push(chatId);
              return lastTarget;
            },
          });
          return { ...summary, chat };
        }),
      })),
    );
    expect(drawn).toContain("7a");
    const drawnRows = () => drawn.filter((id) => id !== "Launch plan");
    drawn.length = 0;

    let chatRevision = 1;
    for (const delta of [" one", " two", " three"]) {
      act(() =>
        studioStore.getState().actions.applyChangedEvent({
          ...scope,
          stream: studioChatStream("Launch plan"),
          baseRevision: chatRevision,
          nextRevision: ++chatRevision,
          patches: [
            {
              kind: "text_delta",
              chatId: "Launch plan",
              runId: "run-last",
              messageId: "reply-run-last",
              delta,
              createdAt: minuteOf(5),
            },
          ],
        }),
      );
    }
    await screen.findByText(/Writing one two three/);
    expect(drawnRows()).toEqual([]);

    const seen = new Set<string>();
    const watcher = new MutationObserver((records) => {
      for (const { target } of records) {
        const element = target instanceof Element ? target : target.parentElement;
        seen.add(
          element
            ?.closest("[data-studio-started-thread]")
            ?.getAttribute("data-studio-started-thread") ?? "elsewhere",
        );
      }
    });
    for (const list of screen.getAllByRole("list", { name: "Threads started here" })) {
      watcher.observe(list, { subtree: true, childList: true, characterData: true });
    }
    const changing = threads.find(({ id }) => id === "7b");
    if (changing === undefined) throw new Error("No thread 7b");
    await push(upsert({ ...changing, activeRunStatus: null, ...asksPerson }));
    watcher.disconnect();
    expect([...seen]).toEqual(["7b"]);
    // The one that changed is a plain object again.
    expect(drawnRows()).toEqual([]);
  });
});

const readRun = runOf("run-read", "Launch plan", { origin: "delegation" });
const withReports = (
  reports: ReadonlyArray<StudioThreadMessage>,
): Readonly<Record<string, Partial<StudioChatPage>>> => ({
  "Launch plan": {
    messages: [
      messageOf(readRun, "user", ""),
      messageOf(readRun, "assistant", "The landing page is ready."),
    ],
    runs: [readRun],
    threadMessagesByRun: { "run-read": reports },
  },
});
const fileOf = (fileId: string, sourceChatId: string): StudioLibraryFile => ({
  fileId,
  sourceChatId,
  projectId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: `${fileId}.md`,
  storagePath: `files/${fileId}.md`,
  originalPath: null,
  displayName: `${fileId}.md`,
  mimeType: "text/markdown",
  sizeBytes: 10,
  latestVersionId: null,
  createdAt: minuteOf(3),
  updatedAt: minuteOf(3),
  deletedAt: null,
});

describe("a report from a thread inside", () => {
  it("names its thread and its branch, and leads to the changes", async () => {
    const { user } = await show("Launch plan", {
      pages: withReports([
        mailOf("report", "Landing page", "Launch plan", "The page is up.", {
          fromLabel: "Old name",
        }),
      ]),
    });
    const report = screen.getByRole("listitem", { name: "Report from Landing page" });
    expect(report.textContent).toBe(
      "Landing pageReport by its agent · feat/page in example-siteReview changesThe page is up.",
    );
    // Above the reply that is this thread's own.
    expect(report.compareDocumentPosition(screen.getByText("The landing page is ready."))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    await user.click(
      within(report).getByRole("button", { name: "Review changes of Landing page" }),
    );
    expect(openChatId()).toBe("Landing page");
    expect(studioStore.getState().diffPane?.chatId).toBe("Landing page");
    await go("Launch plan");
    await user.click(
      within(screen.getByRole("listitem", { name: "Report from Landing page" })).getByRole(
        "button",
        { name: "Landing page" },
      ),
    );
    expect(openChatId()).toBe("Landing page");
  });

  it("leads to the files of a thread without a repo", async () => {
    const { user } = await show("Launch plan", {
      snapshot: {
        libraryFiles: [fileOf("notes", "Audience"), fileOf("other", "Pricing")],
      },
      pages: withReports([mailOf("report", "Audience", "Launch plan", "Small teams.")]),
    });
    const report = screen.getByRole("listitem", { name: "Report from Audience" });
    expect(report.textContent).toContain("Report by its agent · 1 file");
    await user.click(within(report).getByRole("button", { name: "Show file of Audience" }));
    expect(openChatId()).toBe("Audience");
    expect(studioStore.getState().filesDrawerChatId).toBe("Audience");
  });

  it.each([
    ["failed", "Failed before it was done"],
    ["stopped", "Stopped before it was done"],
    ["settled", "Settled before it was done"],
    ["deleted", "Deleted before it was done"],
  ] as const)("says first that its work %s", async (outcome, words) => {
    await show("Launch plan", {
      pages: withReports([
        mailOf("report", "Audience", "Launch plan", "Half of it.", {
          payload: { outcome, branch: null, more: null },
        }),
      ]),
    });
    expect(screen.getByRole("listitem", { name: "Report from Audience" }).textContent).toContain(
      `${words} · Report by its agent`,
    );
  });

  it("has the branch it told of, and says where a long answer goes on", async () => {
    const { user } = await show("Launch plan", {
      pages: withReports([
        mailOf("report", "Landing page", "Launch plan", "The first part.", {
          payload: {
            outcome: "finished",
            branch: "feat/told",
            more: { from: 2, offset: 6000 },
          },
        }),
      ]),
    });
    const report = screen.getByRole("listitem", { name: "Report from Landing page" });
    expect(report.textContent).toContain("feat/told in example-site");
    const rest = within(report).getByText(/The rest of its answer is in/).parentElement;
    if (rest === null) throw new Error("No line about the rest");
    await user.click(within(rest).getByRole("button", { name: "Landing page" }));
    expect(openChatId()).toBe("Landing page");
  });

  it("never shows one that was held back", async () => {
    await show("Launch plan", {
      pages: withReports([
        mailOf("report", "Audience", "Launch plan", "Held back.", { state: "cancelled" }),
      ]),
    });
    expect(screen.queryByText("Held back.")).toBeNull();
    expect(screen.queryByRole("list", { name: "Messages from other threads" })).toBeNull();
  });

  it("still stands once its thread was deleted, with nowhere to lead", async () => {
    await show("Launch plan", {
      pages: withReports([
        mailOf("report", null, "Launch plan", "Done.", { fromLabel: "Name ideas" }),
      ]),
    });
    const report = screen.getByRole("listitem", { name: "Report from Name ideas" });
    expect(report.textContent).toBe("Name ideasReport by its agentDone.");
    expect(within(report).queryAllByRole("button")).toEqual([]);
  });
});

const briefBody = "Build the page.\n\nThen [read the notes](https://example.com/notes).";
const taskPage = (brief: Partial<StudioThreadMessage> = {}): Partial<StudioChatPage> => {
  const first = runOf("run-first", "Landing page", { origin: "delegation" });
  const task = mailOf("brief", "Launch plan", "Landing page", briefBody, brief);
  return {
    brief: task,
    messages: [messageOf(first, "user", ""), messageOf(first, "assistant", "The page is up.")],
    runs: [first],
    threadMessagesByRun: { "run-first": [task] },
  };
};

describe("inside a thread another one started", () => {
  it("starts with its task, told as the agent's and shown once", async () => {
    await show("Landing page", { pages: { "Landing page": taskPage({ fromLabel: "Old name" }) } });
    const task = screen.getByRole("region", { name: "Task from Launch plan" });
    expect(task.textContent).toContain("Task from Launch plan · Written by its agent");
    expect(screen.getAllByText("Build the page.")).toHaveLength(1);
    expect(screen.queryByRole("list", { name: "Messages from other threads" })).toBeNull();
    expect(task.compareDocumentPosition(screen.getByText("The page is up."))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("shows it once also when a second try was the one to read it", async () => {
    const task = taskPage();
    const failed = runOf("run-failed", "Landing page", { origin: "delegation", status: "failed" });
    await show("Landing page", {
      pages: {
        "Landing page": {
          ...task,
          messages: [messageOf(failed, "user", ""), ...(task.messages ?? [])],
          runs: [failed, ...(task.runs ?? [])],
        },
      },
    });
    expect(screen.getAllByText("Build the page.")).toHaveLength(1);
  });

  it("shows the task before the agent has read it, or done anything", async () => {
    const waiting = runOf("run-first", "Landing page", {
      origin: "delegation",
      status: "queued",
      startedAt: null,
      finishedAt: null,
    });
    await show("Landing page", {
      pages: {
        "Landing page": {
          ...taskPage(),
          messages: [messageOf(waiting, "user", "")],
          runs: [waiting],
          threadMessagesByRun: {},
        },
        Audience: { brief: mailOf("brief", "Launch plan", "Audience", "Look into it.") },
      },
    });
    expect(screen.getByText("Build the page.")).toBeTruthy();
    expect(screen.queryByText("Messages from other threads are waiting.")).toBeNull();
    await go("Audience");
    expect(screen.getByRole("region", { name: "Task from Launch plan" }).textContent).toContain(
      "Look into it.",
    );
  });

  it("goes to the thread above by its name now, and to none once that is gone", async () => {
    const { user } = await show("Review", {
      threads: [
        ...plan,
        { id: "Review", parent: "Landing page", root: "Launch plan", started: 3, ...running },
      ],
    });
    const back = screen.getByRole("button", { name: "Back to Landing page" });
    await push(upsert({ ...landing, chat: { ...landing.chat, title: "Spring page" } }));
    expect(back.textContent).toBe("Spring page");
    await user.click(back);
    expect(openChatId()).toBe("Landing page");
    expect(screen.getByRole("button", { name: "Back to Launch plan" })).toBeTruthy();
    await push(
      { kind: "chat_deleted", chatId: "Launch plan", detachLibraryFiles: true },
      upsert({ ...landing, chat: { ...landing.chat, parentChatId: null, rootChatId: null } }),
    );
    expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  });
});

const heightOf = (height: number) =>
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(height);
const folded = () => document.querySelector("[data-studio-folded]");

describe("a long task", () => {
  it("is folded until asked for, and a link in it that gets the focus opens it", async () => {
    heightOf(900);
    const { user } = await show("Landing page", { pages: { "Landing page": taskPage() } });
    expect(folded()?.textContent).toContain("Then read the notes");
    const more = screen.getByRole("button", { name: "Show all of the task" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await user.click(more);
    expect(folded()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show less of the task" }));
    expect(folded()).not.toBeNull();
    const task = screen.getByRole("region", { name: "Task from Launch plan" });
    const link = task.querySelector<HTMLElement>("[data-studio-folded] :is(a, button)");
    if (link === null) throw new Error("No link in the task");
    act(() => link.focus());
    expect(folded()).toBeNull();
  });

  it("is not folded for a line or two, nor while the page is hidden", async () => {
    const height = heightOf(170);
    await show("Landing page", { pages: { "Landing page": taskPage() } });
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
    height.mockReturnValue(0);
    await go("Launch plan");
    await go("Landing page");
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
  });
});

/** A channel to come from, for Studio is then a stop with one before it. */
const homeChannels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: scope.workspaceId,
    status: "loaded",
    channels: [
      {
        id: "c-general",
        name: "general",
        visibility: "public",
        isGeneral: true,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: null,
      },
    ],
    selectedChannelId: "c-general",
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

describe("the app's Back and Forward in Studio", () => {
  it("walk the threads visited, skip one that is gone, then leave Studio", async () => {
    stubZeke({
      ...zekeWith({}),
      channels: homeChannels,
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: {
        ...emptyWorkspaces,
        accounts: [
          {
            accountId: adaAccount.id,
            status: "loaded",
            workspaces: [{ id: scope.workspaceId, name: "Engine", role: "owner" }],
          },
        ],
        selected: { accountId: adaAccount.id, workspaceId: scope.workspaceId },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Studio" }));
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    await go("Launch plan");
    await user.click(await screen.findByRole("button", { name: "Open Landing page" }));
    await go("Audience");
    const back = screen.getByRole("button", { name: "Go back" });
    const forward = screen.getByRole("button", { name: "Go forward" });

    await user.click(back);
    expect(openChatId()).toBe("Landing page");
    await user.click(back);
    expect(openChatId()).toBe("Launch plan");
    await user.keyboard("{Control>}]{/Control}");
    expect(openChatId()).toBe("Landing page");
    await push({ kind: "chat_deleted", chatId: "Audience", detachLibraryFiles: true });
    await user.click(back);
    expect(openChatId()).toBe("Launch plan");
    // Only "Landing page" is left ahead.
    await user.click(forward);
    expect(openChatId()).toBe("Landing page");
    expect(forward.getAttribute("aria-disabled")).toBe("true");
    await user.click(back);
    await user.click(back);
    await waitFor(() => expect(studioStore.getState().visible).toBe(false));
    // Back in Studio, its threads are still ahead.
    await user.click(forward);
    await waitFor(() => expect(studioStore.getState().visible).toBe(true));
    expect(openChatId()).toBe("Launch plan");
    await user.click(forward);
    expect(openChatId()).toBe("Landing page");
  });
});

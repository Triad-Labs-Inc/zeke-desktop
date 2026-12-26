// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  RunnerProviderCapability,
  StudioActivityItem,
  StudioChat,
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
import { resetStudioConversationPlacesForTests } from "../src/renderer/lib/studioConversationPlace.ts";
import { resetStudioQuestionFocusForTests } from "../src/renderer/lib/studioQuestionFocus.ts";
import { resetStudioReportedChangesForTests } from "../src/renderer/lib/studioReportedChanges.ts";
import {
  resetStudioStartedThreadsForTests,
  studioStartedRows,
} from "../src/renderer/lib/studioStartedThreads.ts";
import {
  resetStudioThreadOpenForTests,
  stepIntoStudioThread,
} from "../src/renderer/lib/studioThreadOpen.ts";
import { resetStudioThreadStopForTests } from "../src/renderer/lib/studioThreadStop.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioThreadFoldsForTests } from "../src/renderer/lib/studioThreadFolds.ts";
import {
  openStudioThreadsPane,
  resetStudioThreadsPaneForTests,
} from "../src/renderer/lib/studioThreadsPane.ts";
import { checkGeneratedUi, saveGeneratedUi } from "@zeke/shared/generatedUi";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import {
  type StudioAnswer,
  studioChatStream,
  type StudioChatPage,
  type StudioChatSummary,
  type StudioPatch,
  type StudioSnapshot,
  type StudioZekeApi,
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
  pausedBetween,
  running,
} from "./studioThreadFixtures.ts";

/**
 * Threads inside a thread as its conversation shows them: the card where they
 * were started, the report that comes back, and the task at the top of one.
 */

// Counted, for a card that is drawn again though none of its rows are.
vi.mock("../src/renderer/lib/studioStartedThreads.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/renderer/lib/studioStartedThreads.ts")>();
  return {
    ...original,
    studioStartedRows: vi.fn<typeof original.studioStartedRows>(original.studioStartedRows),
  };
});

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
  resetStudioConversationPlacesForTests();
  resetStudioReportedChangesForTests();
  resetStudioThreadOpenForTests();
  resetStudioQuestionFocusForTests();
  resetStudioThreadFoldsForTests();
  resetStudioThreadsPaneForTests();
  resetStudioThreadStopForTests();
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
  readonly handlers?: Partial<StudioZekeApi>;
  /** The settled threads, as Main has them now. */
  readonly settled?: () => ReadonlyArray<StudioChatSummary["chat"]>;
}

const zekeWith = ({
  threads = plan,
  pages = { "Launch plan": launchPage },
  snapshot = {},
  settled = () => [],
  handlers = {},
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
      findStudioChat: (chatId) => {
        const known = [...settled(), ...chats.map(({ chat }) => chat)];
        const data = known.find((chat) => chat.chatId === chatId) ?? null;
        return Promise.resolve({ ok: true, data });
      },
      getStudioChatDiffSummary: () => new Promise(() => undefined),
      ...handlers,
    },
  };
};

/** Long enough for the next press not to count as the second of two quick ones. */
const pause = () => vi.setSystemTime(Date.now() + 1_000);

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

const settledOne = (thread: FakeThread) =>
  fakeThread({ ...thread, chat: { ...thread.chat, status: "archived" } }).chat;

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

  it("keeps a thread no step told of once it is settled, also after a restart", async () => {
    const chats = [settledOne(landing), settledOne(audience)];
    await show("Launch plan", {
      threads: plan.filter(({ id }) => id !== "Landing page"),
      pages: {
        "Launch plan": {
          ...launchPage,
          activities: {},
          settledThreadsByRun: { "run-start": ["Landing page"] },
        },
      },
      handlers: {
        findStudioChat: (chatId) =>
          Promise.resolve({ ok: true, data: chats.find((chat) => chat.chatId === chatId) ?? null }),
      },
    });
    await waitFor(() => expect(row("Landing page").textContent).toBe("Landing pageSettledReopen"));
    // This one is settled while the card shows.
    await push(
      { kind: "chat_deleted", chatId: "Audience", detachLibraryFiles: false },
      { kind: "archived_count_changed", archivedChatCount: 2 },
    );
    await waitFor(() => expect(row("Audience").textContent).toBe("AudienceSettledReopen"));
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
    const limit = { kind: "limit", provider: "claude-code", until: null } as const;
    await push(
      { kind: "run_upserted", run: fakeRun("Landing page", "queued") },
      { kind: "run_waits_changed", runWaits: { "run-Landing page": limit } },
    );
    says("Waiting for ClaudeStop");
    await push({ kind: "run_waits_changed", runWaits: {} });
    await push(
      upsert({ ...landing, activeRunStatus: "waiting_approval", pendingApprovalCount: 1 }),
    );
    says("Needs approvalStop");
    await push(upsert({ ...rest, ...asksPerson }));
    says("Needs an answer");
    // Its own part is over, but a message of its waits for "Keep going".
    await push(upsert({ ...rest, ...pausedBetween }));
    says("Paused");
    expect(row("Landing page").textContent).not.toContain("Done");
    await push(upsert({ ...rest, lastRunStatus: "failed" }));
    says("Failed");
    await push(upsert({ ...rest, lastRunStatus: "cancelled" }));
    says("Stopped");
    await push(upsert({ ...rest, lastRunStatus: "interrupted" }));
    says("Interrupted");
    // Mail that came for it since doesn't restart it.
    await push(
      upsert({
        ...rest,
        lastRunStatus: "interrupted",
        mail: { ...pausedBetween.mail, hasPending: true, hasPausedMessage: false },
      }),
    );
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

  it("counts what is inside a settled thread for the row above it, and stops it too", async () => {
    const { zeke, user } = await show("Launch plan", {
      threads: [
        { id: "Launch plan", ...completed },
        { ...landing, activeRunStatus: null, ...completed },
        {
          id: "Contrast",
          parent: "Review, settled",
          root: "Launch plan",
          started: 4,
          insideChatId: "Landing page",
          ...running,
        },
      ],
    });
    expect(row("Landing page").textContent).toContain("1 working inside");
    await user.click(screen.getByRole("button", { name: "Stop 1 thread inside Landing page" }));
    expect(stoppedIn(zeke)).toEqual(["Landing page"]);
  });

  it("tells a settled thread, with the way back, from a deleted one", async () => {
    const { chat } = fakeThread({
      ...landing,
      chat: { ...landing.chat, title: "Spring page", status: "archived" },
    });
    const { zeke, user } = await show("Launch plan", {
      handlers: {
        findStudioChat: (chatId) =>
          Promise.resolve({ ok: true, data: chatId === chat.chatId ? chat : null }),
        // The newest settled threads, which this one is not among.
        listArchivedStudioChats: () => Promise.resolve({ ok: true, data: [] }),
      },
    });
    await push(
      { kind: "chat_deleted", chatId: "Landing page", detachLibraryFiles: false },
      { kind: "archived_count_changed", archivedChatCount: 501 },
    );
    act(() => void studioStore.getState().actions.refreshSettled());
    await waitFor(() => expect(row("Landing page").textContent).toBe("Spring pageSettledReopen"));

    await push({ kind: "chat_deleted", chatId: "Audience", detachLibraryFiles: true });
    await waitFor(() => expect(row("Audience").textContent).toBe("AudienceDeleted"));
    // Asked for once, each by its ID.
    const asked = () =>
      zeke.studioCalls.flatMap(({ name, args }) => (name === "findStudioChat" ? [args[0]] : []));
    expect(asked()).toEqual(["Landing page", "Audience"]);

    // One that is deleted stays so. A settled one may be deleted later.
    await push({ kind: "archived_count_changed", archivedChatCount: 502 });
    expect(asked()).toEqual(["Landing page", "Audience", "Landing page"]);
    expect(row("Landing page").textContent).toBe("Spring pageSettledReopen");

    await user.click(within(card()).getByRole("button", { name: "Reopen Spring page" }));
    expect(zeke.studioCalls.some(({ name }) => name === "reopenStudioChat")).toBe(true);
    await push(upsert({ ...landing, activeRunStatus: null, ...completed }));
    expect(row("Landing page").textContent).toContain("Done");
    // Open took its place, and a second quick press on it is not meant for that.
    const open = within(row("Landing page")).getByRole("button", { name: "Open Landing page" });
    fireEvent.click(open);
    expect(openChatId()).toBe("Launch plan");
    pause();
    fireEvent.click(open);
    expect(openChatId()).toBe("Landing page");
  });

  it("calls no thread deleted until Main has said so, and asks again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { chat } = fakeThread(landing);
    let answer: StudioAnswer<StudioChat | null> = {
      ok: false,
      error: "storage_error",
      message: "No",
    };
    await show("Launch plan", {
      handlers: { findStudioChat: () => Promise.resolve(answer) },
    });
    await push({ kind: "chat_deleted", chatId: "Landing page", detachLibraryFiles: false });
    expect(row("Landing page").textContent).toBe("Landing page");
    // Still active, for Main: the window hears of it next.
    answer = { ok: true, data: chat };
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    expect(row("Landing page").textContent).toBe("Landing page");
    answer = { ok: true, data: { ...chat, status: "archived" } };
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(row("Landing page").textContent).toBe("Landing pageSettledReopen");
  });

  it("stops one thread, once however often Enter is pressed, and keeps the keyboard there", async () => {
    const { zeke, user } = await show("Launch plan");
    const stop = within(row("Audience")).getByRole("button", { name: "Stop Audience" });
    act(() => stop.focus());
    await user.keyboard("{Enter}");
    // The button is there until the thread is being stopped, and holds the focus until then.
    expect(document.activeElement).toBe(stop);
    await push(upsert({ ...audience, activeRunStatus: "cancelling" }));
    expect(document.activeElement).toBe(row("Audience"));
    await user.keyboard("{Enter}");
    expect(openChatId()).toBe("Launch plan");
    expect(stoppedIn(zeke)).toEqual(["Audience"]);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open Audience" }));
  });

  it("keeps the focus on Stop when the thread could not be stopped", async () => {
    const { user } = await show("Launch plan", {
      handlers: {
        stopStudioThread: () =>
          Promise.resolve({ ok: false, error: "storage_error", message: "Could not stop it." }),
      },
    });
    const stop = screen.getByRole("button", { name: "Stop Audience" });
    act(() => stop.focus());
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Could not stop it.")).toBeTruthy();
    expect(document.activeElement).toBe(stop);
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
          activeRunStatus: "waiting_approval",
          lastRunStatus: "waiting_approval",
          pendingApprovalCount: 1,
        },
      ],
    });
    expect(row("Landing page").textContent).toContain("1 working insideStopOpen");
    await user.click(
      within(card()).getByRole("button", { name: "Stop 2 threads inside Landing page" }),
    );
    expect(stoppedIn(zeke)).toEqual(["Landing page"]);
  });

  it("stops a thread that has no task and waits for the person, but no main thread", async () => {
    const waits = { activeRunStatus: null, lastRunStatus: "interrupted" } as const;
    const { zeke, user } = await show("Launch plan", {
      threads: [
        { id: "Launch plan", ...waits },
        { ...landing, ...waits },
        { ...audience, activeRunStatus: null, ...completed },
      ],
    });
    expect(screen.queryByRole("button", { name: "Stop Audience" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Stop Landing page" }));
    expect(stoppedIn(zeke)).toEqual(["Landing page"]);
    await push(upsert({ ...landing, activeRunStatus: null, ...completed }));
    act(openStudioThreadsPane);
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
  });

  it("offers to take in a thread that is on its own, and has no Stop for it", async () => {
    const { parent, ...own } = { ...landing, startedInChatId: "Launch plan" };
    const threads = [plan[0]!, own, audience];
    const { zeke, user } = await show("Launch plan", { threads });
    expect(rowTexts()).toEqual([
      "Landing pageOpus High · On its own · Own copy of example-siteWorking, 2 minMove under this threadOpen",
      "AudienceCodex, Astra HighWorking, 2 minStopOpen",
    ]);
    const move = within(row("Landing page")).getByRole("button", {
      name: "Move Landing page under this thread",
    });
    act(() => move.focus());
    await user.keyboard("{Enter}");
    expect(zeke.studioCalls.at(-1)).toMatchObject({
      name: "moveStudioThread",
      args: [{ chatId: "Landing page", parentChatId: parent, expectedScope: scope }],
    });
    await push(upsert(landing));
    expect(row("Landing page").textContent).toBe(
      "Landing pageOpus High · Own copy of example-siteWorking, 2 minStopOpen",
    );
    expect(document.activeElement).toBe(row("Landing page"));
    // The second half of a double-click finds Stop where Move was.
    const stop = within(row("Landing page")).getByRole("button", { name: /^Stop Landing page/ });
    await user.click(stop);
    expect(stoppedIn(zeke)).toEqual([]);
    pause();
    await user.click(stop);
    expect(stoppedIn(zeke)).toEqual(["Landing page"]);
  });

  it("says that a thread on its own is stopped", async () => {
    const { parent: _, ...own } = { ...landing, startedInChatId: "Launch plan" };
    const stopped = { activeRunStatus: null, lastRunStatus: "cancelled" } as const;
    await show("Launch plan", { threads: [plan[0]!, { ...own, ...stopped }, audience] });
    expect(rowTexts()[0]).toBe(
      "Landing pageOpus High · On its own · Own copy of example-siteStoppedMove under this threadOpen",
    );
  });

  it("offers no move under a thread that is settled", async () => {
    const { parent: _, ...own } = { ...landing, startedInChatId: "Launch plan" };
    await show("Launch plan", { threads: [plan[0]!, own] });
    expect(rowTexts().join()).toContain("Move under this thread");
    act(() => {
      studioStore.setState((state) => ({
        chats: state.chats.filter(({ chat }) => chat.chatId !== "Launch plan"),
      }));
    });
    expect(rowTexts()).toEqual([
      "Landing pageOpus High · On its own · Own copy of example-siteWorking, 2 minOpen",
      "AudienceDeleted",
    ]);
  });

  it("opens a thread with the Threads pane as it was: open or closed", async () => {
    const { user } = await show("Launch plan");
    await user.click(screen.getByRole("button", { name: "Open Landing page" }));
    expect(openChatId()).toBe("Landing page");
    expect(tree()).toBeNull();
    await go("Launch plan");
    act(openStudioThreadsPane);
    pause();
    // The pane is remembered apart for coding threads, and still comes along.
    await user.click(within(card()).getByRole("button", { name: "Open Landing page" }));
    expect(openChatId()).toBe("Landing page");
    expect(tree()).not.toBeNull();
    pause();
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

    vi.mocked(studioStartedRows).mockClear();
    let chatRevision = 1;
    for (const delta of [" one", " two", " three.\n\n"]) {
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
    expect(studioStartedRows).not.toHaveBeenCalled();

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

const changesAt = (minute: number, count: number): StudioChatDiffSummary => ({
  hasGitRepo: true,
  workingFolder: "/wt/page",
  branch: "feat/page",
  baseBranch: "main",
  totalAdditions: count,
  totalDeletions: 0,
  files: Array.from({ length: count }, (_, index) => ({
    path: `${index}.ts`,
    oldPath: null,
    status: "modified",
    additions: 1,
    deletions: 0,
    binary: false,
    staged: false,
    unstaged: true,
  })),
  truncated: false,
  clean: false,
  inspectedAt: minuteOf(minute),
});
const reportText = (thread = "Landing page") =>
  screen.getByRole("listitem", { name: `Report from ${thread}` }).textContent;
const reads = ({ studioCalls }: Awaited<ReturnType<typeof show>>["zeke"]) =>
  studioCalls.filter(({ name }) => name === "getStudioChatDiffSummary").length;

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
    pause();
    await user.click(
      within(screen.getByRole("listitem", { name: "Report from Landing page" })).getByRole(
        "button",
        { name: "Landing page" },
      ),
    );
    expect(openChatId()).toBe("Landing page");
  });

  it("counts the changed files once that is known to be newer than the report", async () => {
    const { zeke } = await show("Launch plan", {
      pages: withReports([mailOf("report", "Landing page", "Launch plan", "The page is up.")]),
    });
    act(() => studioStore.setState({ diffSummaries: { "Landing page": changesAt(4, 2) } }));
    expect(reportText()).not.toContain("changed");
    act(() => studioStore.setState({ diffSummaries: { "Landing page": changesAt(5, 6) } }));
    expect(reportText()).toContain("feat/page in example-site · 6 files changed");
    // It was here when the thread was opened: none of a long history is read again.
    expect(reads(zeke)).toBe(0);
  });

  it("reads the changes once when a report arrives", async () => {
    let read = 0;
    const { zeke } = await show("Launch plan", {
      handlers: {
        getStudioChatDiffSummary: () => {
          read += 1;
          return Promise.resolve({ ok: true, data: changesAt(nowMinute + 1, 6) });
        },
      },
      pages: {
        "Launch plan": {
          ...launchPage,
          messages: [...(launchPage.messages ?? []), messageOf(readRun, "user", "")],
          runs: [startRun, { ...readRun, status: "running", finishedAt: null }],
        },
      },
    });
    // The thread is over first, with its row in the card on screen, and its report follows.
    await push(upsert({ ...landing, activeRunStatus: null, ...completed }));
    expect(read).toBe(1);
    await act(async () =>
      studioStore.getState().actions.applyChangedEvent({
        ...scope,
        stream: studioChatStream("Launch plan"),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "thread_messages_taken",
            chatId: "Launch plan",
            runId: "run-read",
            messages: [
              mailOf("report", "Landing page", "Launch plan", "The page is up.", {
                createdAt: minuteOf(nowMinute),
                deliveredAt: minuteOf(nowMinute),
              }),
            ],
          },
        ],
      }),
    );
    expect(reportText()).toContain("6 files changed");
    expect(reads(zeke)).toBe(1);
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

  it("counts the files that are not among the newest the window lists", async () => {
    const { zeke } = await show("Launch plan", {
      handlers: {
        listStudioLibraryFiles: () =>
          Promise.resolve({
            ok: true,
            data: [fileOf("notes", "Audience"), fileOf("older", "Audience")],
          }),
      },
      snapshot: { libraryFiles: [fileOf("notes", "Audience")] },
      pages: withReports([mailOf("report", "Audience", "Launch plan", "Small teams.")]),
    });
    const report = screen.getByRole("listitem", { name: "Report from Audience" });
    await waitFor(() => expect(report.textContent).toContain("Report by its agent · 2 files"));
    expect(zeke.studioCalls.filter(({ name }) => name === "listStudioLibraryFiles")).toHaveLength(
      1,
    );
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
    const rest = within(report).getByText(/The rest of its answer is in/);
    await user.click(within(rest).getByRole("button", { name: "Landing page" }));
    expect(openChatId()).toBe("Landing page");
  });

  it("says first when only the end of a long answer is there", async () => {
    const more = { from: 2, offset: 0, isEnd: true };
    const payload = { outcome: "finished", branch: null, more };
    await show("Launch plan", {
      pages: withReports([
        mailOf("report", "Audience", "Launch plan", "All done.", { payload }),
        mailOf("report", null, "Launch plan", "Done too.", { fromLabel: "Name ideas", payload }),
      ]),
    });
    expect(reportText("Audience")).toContain(
      "This is the end of its answer. The beginning is in AudienceAll done.",
    );
    expect(reportText("Name ideas")).toContain(
      "This is the end of its answer. The beginning was deleted with the thread.Done too.",
    );
    expect(screen.queryByText(/The rest of its answer/)).toBeNull();
  });

  it("lets every line that names a thread go on to the next one, so none loses its name", async () => {
    const long = "A long look into who the page is for, and what they need from it";
    const more = { from: 2, offset: 0 };
    const named = { fromLabel: long };
    const reportWith = (id: string, left: object) =>
      mailOf("report", "Audience", "Launch plan", "Done.", {
        ...named,
        id,
        payload: { outcome: "finished", branch: null, more: left },
      });
    await show("Launch plan", {
      threads: [{ id: "Launch plan" }, { ...audience, chat: { ...audience.chat, title: long } }],
      pages: {
        "Launch plan": {
          ...withReports([
            reportWith("start", { ...more, isEnd: true }),
            reportWith("end", more),
            mailOf("message", "Audience", "Launch plan", "Hello.", named),
          ])["Launch plan"],
          brief: mailOf("brief", "Audience", "Launch plan", "Do it.", named),
        },
      },
    });
    const lines = [
      `This is the end of its answer. The beginning is in ${long}`,
      `The rest of its answer is in ${long}`,
      `Task from ${long} · Written by its agent`,
      `From thread “${long}” · Message by another agent`,
    ].map((words) => {
      const line = [...document.querySelectorAll("p")].find((p) => p.textContent === words);
      if (line === undefined) throw new Error(`No line “${words}”`);
      return line;
    });
    for (const line of lines) {
      expect(line.className).not.toMatch(/(^| )(flex|truncate|whitespace-pre)( |$)/u);
      const link = within(line).getByRole("button", { name: long });
      expect(link.className).toContain("whitespace-normal");
      expect(link.querySelector(".truncate")).toBeNull();
    }
    // A card's title is one line: the name ends in "…" at the card's edge, never cut off without it.
    const [report] = screen.getAllByRole("listitem", { name: `Report from ${long}` });
    if (report === undefined) throw new Error("No report");
    const [title] = within(report).getAllByRole("button", { name: long });
    expect(title?.className).toContain("max-w-full");
    expect(title?.querySelector(".truncate")).toBeTruthy();
  });

  it("does not say its agent wrote what Zeke says for one that wrote nothing", async () => {
    await show("Launch plan", {
      pages: withReports([
        mailOf("report", "Audience", "Launch plan", "This thread ended without writing a report.", {
          payload: { outcome: "failed", branch: null, more: null, wroteNothing: true },
        }),
      ]),
    });
    expect(screen.getByRole("listitem", { name: "Report from Audience" }).textContent).toBe(
      "AudienceFailed before it was doneOpenThis thread ended without writing a report.",
    );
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
const showStartedFor = (payload: unknown) =>
  show("Landing page", { pages: { "Landing page": taskPage({ payload }) } });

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

  it("says which of the person's words it was started for on its own", async () => {
    await showStartedFor({ start: {}, askedFor: "a brand new thread" });
    expect(screen.getByText("Because you wrote: “a brand new thread”")).toBeTruthy();
    cleanup();
    await showStartedFor({
      start: {},
      askedFor: "Separate",
      question: "Where should this thread go?",
    });
    expect(
      screen.getByText("Because you answered “Separate” to “Where should this thread go?”"),
    ).toBeTruthy();
    cleanup();
    await showStartedFor({ start: {} });
    expect(screen.queryByText(/^Because you/)).toBeNull();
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

describe("the way back from a thread whose own parent is settled", () => {
  it("leads to the thread it shows inside of, by the rule of the sidebar and the pane", async () => {
    const { user } = await show("Review", {
      threads: [
        ...plan,
        { id: "Review", parent: "Landing page", root: "Launch plan", started: 3, ...running },
      ],
    });
    expect(screen.getByRole("button", { name: "Back to Landing page" })).toBeTruthy();
    await push({ kind: "chat_deleted", chatId: "Landing page", detachLibraryFiles: false });
    act(openStudioThreadsPane);
    const inside = tree()?.querySelector('[aria-label^="Review"]');
    expect(inside?.getAttribute("aria-level")).toBe("2");
    await user.click(screen.getByRole("button", { name: "Back to Launch plan" }));
    expect(openChatId()).toBe("Launch plan");
    expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  });

  it("leads to one in between where Main says it is inside that", async () => {
    await show("Check", {
      threads: [
        ...plan,
        {
          id: "Check",
          parent: "Settled",
          root: "Launch plan",
          insideChatId: "Landing page",
          started: 4,
          ...running,
        },
      ],
    });
    expect(screen.getByRole("button", { name: "Back to Landing page" })).toBeTruthy();
  });
});

const heightOf = (height: number) =>
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(height);
const folded = () => document.querySelector("[data-studio-folded]");

const linkInTask = () => {
  const link = folded()?.querySelector<HTMLElement>(":is(a, button)");
  if (link == null) throw new Error("No link in the folded task");
  return link;
};
/** The browser decides which focus shows, and jsdom has no pointer to tell by. */
const focusShows = (shows: boolean) => {
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector) {
    return selector === ":focus-visible"
      ? shows
      : [...(this.parentNode ?? document).querySelectorAll(selector)].includes(this);
  });
};

describe("a long task", () => {
  it("is folded until asked for", async () => {
    heightOf(900);
    const { user } = await show("Landing page", { pages: { "Landing page": taskPage() } });
    expect(folded()?.textContent).toContain("Then read the notes");
    const more = screen.getByRole("button", { name: "Show all of the task" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await user.click(more);
    expect(folded()).toBeNull();
    // Another thread and back: it is as it was left.
    await go("Launch plan");
    await go("Landing page");
    expect(folded()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show less of the task" }));
    expect(folded()).not.toBeNull();
  });

  it("opens for a link in it that the keyboard goes to", async () => {
    heightOf(900);
    await show("Landing page", { pages: { "Landing page": taskPage() } });
    focusShows(true);
    act(() => linkInTask().focus());
    expect(folded()).toBeNull();
  });

  it("follows a link that is pressed, and stays folded under the pointer", async () => {
    heightOf(900);
    const { zeke } = await show("Landing page", { pages: { "Landing page": taskPage() } });
    focusShows(false);
    const link = linkInTask();
    fireEvent.pointerDown(link);
    fireEvent.mouseDown(link);
    act(() => link.focus());
    expect(folded()?.contains(link)).toBe(true);
    fireEvent.mouseUp(link);
    fireEvent.click(link);
    expect(
      zeke.messageCalls
        .filter(({ name }) => name === "openMessageLink")
        .map((call) => call.arguments),
    ).toEqual([["https://example.com/notes"]]);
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

const longMessagePage = (): Partial<StudioChatPage> => {
  const run = runOf("run-long", "Launch plan");
  return {
    messages: [
      messageOf(run, "user", "Compare the plans.\n\nThen say which one to drop."),
      messageOf(run, "assistant", "Drop the middle one."),
    ],
    runs: [run],
  };
};

describe("a long message of the person's", () => {
  it("is folded until asked for, and folds again", async () => {
    heightOf(900);
    const { user } = await show("Launch plan", { pages: { "Launch plan": longMessagePage() } });
    expect(folded()?.textContent).toContain("Then say which one to drop.");
    expect(folded()?.textContent).not.toContain("Drop the middle one.");
    await user.click(screen.getByRole("button", { name: "Show all of your message" }));
    expect(folded()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show less of your message" }));
    expect(folded()).not.toBeNull();
  });

  it("shows whole when folding would hide only a line or two", async () => {
    heightOf(10 * 23);
    await show("Launch plan", { pages: { "Launch plan": longMessagePage() } });
    expect(folded()).toBeNull();
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
  });
});

/** What is put on the clipboard from now on, by kind. */
const watchClipboard = () => {
  const held: Record<string, string> = {};
  // Not an arrow function: it is called with `new`.
  vi.stubGlobal("ClipboardItem", function ClipboardItem(data: Record<string, Blob>) {
    for (const [kind, blob] of Object.entries(data)) {
      void blob.text().then((text) => (held[kind] = text));
    }
  });
  const write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
  return { held, write };
};

describe("copying", () => {
  const first = "## The plan\n\nKeep **two** plans.";
  const reply = `${first}\n\n- Basic\n- Team`;
  const page = (extra: Partial<StudioMessage> = {}): Partial<StudioChatPage> => {
    const run = runOf("run-copy", "Launch plan");
    return {
      messages: [
        messageOf(run, "user", "Compare the plans.\nThen pick."),
        messageOf(run, "assistant", reply, extra),
      ],
      runs: [run],
      activities: {
        "run-copy": [stepOf("read", { title: "Read pricing.md", contentOffset: first.length })],
      },
      sentThreadMessages: [
        mailOf("message", "Launch plan", "Landing page", "Another thread's words.", {
          fromRunId: "run-copy",
        }),
      ],
    };
  };

  it("copies all of a folded message, as it was typed", async () => {
    heightOf(900);
    const { user } = await show("Launch plan", { pages: { "Launch plan": page() } });
    const { held } = watchClipboard();
    await user.click(screen.getByRole("button", { name: "Copy message" }));
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect(held["text/plain"]).toBe("Compare the plans.\nThen pick.");
    expect(held["text/html"]).toBe("<p>Compare the plans.<br>Then pick.</p>");
  });

  it("copies the agent's words of the whole turn, and no step or message to another thread", async () => {
    const { user } = await show("Launch plan", { pages: { "Launch plan": page() } });
    const { held } = watchClipboard();
    await user.click(screen.getByRole("button", { name: "Copy reply" }));
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect(held["text/plain"]).toBe(reply);
    expect(held["text/html"]).toBe(
      "<h2>The plan</h2><p>Keep <strong>two</strong> plans.</p><ul><li>Basic</li><li>Team</li></ul>",
    );
  });

  it("always shows the newest reply's button, and an older one's when it is reached", async () => {
    const [old, last] = [runOf("run-old", "Launch plan"), runOf("run-last", "Launch plan")];
    const replies = [messageOf(old, "assistant", "One."), messageOf(last, "assistant", "Two.")];
    await show("Launch plan", {
      pages: { "Launch plan": { messages: replies, runs: [old, last] } },
    });
    const buttons = screen.getAllByRole("button", { name: "Copy reply" });
    expect(buttons.map((button) => button.classList.contains("opacity-0"))).toEqual([true, false]);
  });

  it("offers no copy of a reply that is still being written", async () => {
    await show("Launch plan", { pages: { "Launch plan": page({ finalized: false }) } });
    expect(screen.queryByRole("button", { name: "Copy reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
  });

  it("says so when nothing could be copied", async () => {
    const { user } = await show("Launch plan", { pages: { "Launch plan": page() } });
    const { write } = watchClipboard();
    write.mockRejectedValue(new Error("no"));
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("no"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "Copy reply" }));
    expect(await screen.findByText("Couldn't copy")).toBeTruthy();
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

const viewport = () => document.querySelector<HTMLElement>("[data-studio-scroll-viewport]");
const parts = () => [...document.querySelectorAll<HTMLElement>("[data-studio-part]")];

/** A page of parts, each as high as said, that scrolls: jsdom lays nothing out. */
const layOut = (heights: { part: number; view: number }) => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const view = viewport();
    if (this === view) return new DOMRect(0, 0, 700, heights.view);
    const part = this.closest("[data-studio-part]");
    const index = parts().findIndex((each) => each === part);
    return view === null || index === -1
      ? new DOMRect()
      : new DOMRect(0, index * heights.part - view.scrollTop, 700, heights.part);
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(heights.view);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this === viewport() ? parts().length * heights.part : 900;
  });
  return {
    top: () => viewport()?.scrollTop ?? -1,
    scrollTo: (top: number) => {
      const view = viewport();
      if (view === null) throw new Error("No conversation");
      view.scrollTop = top;
      fireEvent.scroll(view);
    },
  };
};

/** What watches the size of something, told by hand of a new one. */
const watchSizes = () => {
  const watching = new Set<ResizeObserverCallback>();
  const observer: ResizeObserver = {
    observe: () => undefined,
    unobserve: () => undefined,
    disconnect: () => undefined,
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe() {
        watching.add(this.callback);
      }
      disconnect() {
        watching.delete(this.callback);
      }
    },
  );
  return {
    grow: (height: number) => {
      const entry: ResizeObserverEntry = {
        target: document.body,
        contentRect: new DOMRect(0, 0, 700, height),
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      };
      for (const callback of watching) callback([entry], observer);
    },
  };
};

describe("the end of the conversation", () => {
  it("is not followed when the person unfolds something near it", async () => {
    const { grow: tell } = watchSizes();
    const heights = { part: 500, view: 600 };
    const page = layOut(heights);
    const { user } = await show("Launch plan", {
      pages: withReports([mailOf("report", "Audience", "Launch plan", "Small teams.")]),
    });
    const grow = (part: number) => {
      heights.part = part;
      act(() => tell(part * 2));
    };
    grow(500);
    page.scrollTo(400);
    await user.click(screen.getByRole("button", { name: "Show all of the report from Audience" }));
    grow(1500);
    expect(page.top()).toBe(400);
    // Back at the end, it is followed again.
    page.scrollTo(2400);
    grow(1600);
    expect(page.top()).toBe(3200);
  });
});

describe("the place in a conversation", () => {
  const turns = Array.from({ length: 6 }, (_, turn) => runOf(`run-${turn}`, "Launch plan"));
  const longPage: Setup = {
    threads: [
      { id: "Launch plan", ...completed },
      { ...landing, chat: byRun("run-2", inSite) },
      { ...audience, chat: byRun("run-4") },
    ],
    pages: {
      "Launch plan": {
        messages: turns.map((run) => messageOf(run, "assistant", `Turn ${run.runId}`)),
        runs: turns,
        activities: {},
      },
      "Landing page": taskPage(),
    },
  };

  it("is kept on the way back, with the keyboard on what led away", async () => {
    const page = layOut({ part: 500, view: 600 });
    const { user } = await show("Launch plan", longPage);
    expect(page.top()).toBe(3000);
    page.scrollTo(1040);
    await user.click(screen.getByRole("button", { name: "Open Landing page" }));
    expect(openChatId()).toBe("Landing page");
    // A thread opens at its end, and the keyboard is on the way out of it.
    expect(page.top()).toBe(1500);
    const back = screen.getByRole("button", { name: "Back to Launch plan" });
    expect(document.activeElement).toBe(back);
    // The second of two quick presses on Open does not go straight back.
    await user.keyboard("{Enter}");
    expect(openChatId()).toBe("Landing page");
    pause();
    await user.keyboard("{Enter}");
    expect(openChatId()).toBe("Launch plan");
    expect(page.top()).toBe(1040);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open Landing page" }));
  });

  it("is the end when a thread is opened from the sidebar, or was left at its end", async () => {
    const page = layOut({ part: 500, view: 600 });
    const { user } = await show("Launch plan", longPage);
    page.scrollTo(1040);
    await go("Landing page");
    await go("Launch plan");
    expect(page.top()).toBe(3000);
    await user.click(screen.getByRole("button", { name: "Open Landing page" }));
    pause();
    await user.click(screen.getByRole("button", { name: "Back to Launch plan" }));
    expect(page.top()).toBe(3000);
  });

  it("leaves the keyboard where it is in use outside the conversation", async () => {
    layOut({ part: 500, view: 600 });
    await show("Launch plan", longPage);
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    vi.spyOn(outside, "matches").mockReturnValue(true);
    act(() => stepIntoStudioThread("Landing page"));
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("is the question of a thread that asks, however it was left", async () => {
    const check = checkGeneratedUi({ question: "Who first?", options: ["Teams", "Banks"] });
    if (!check.ok) throw new Error(check.errors.join());
    const asks = runOf("run-asks", "Audience");
    const question = mailOf("question", "Audience", "", "Who first?", {
      toChatId: null,
      fromRunId: asks.runId,
      payload: { ui: saveGeneratedUi(check.spec) },
      state: "pending",
      deliveredRunId: null,
      deliveredAt: null,
    });
    const sent = mailOf("message", "Audience", "Landing page", "Look at the form.", {
      fromRunId: asks.runId,
      toLabel: "Landing page",
    });
    const { user } = await show("Launch plan", {
      ...longPage,
      snapshot: { questionsForPerson: [question] },
      pages: {
        ...longPage.pages,
        Audience: {
          messages: [messageOf(asks, "assistant", "I need to know one thing.")],
          runs: [asks],
          activities: { [asks.runId]: [startOf("Landing page")] },
          sentThreadMessages: [sent],
          questions: [{ question, answer: null, closedBy: null }],
        },
      },
    });
    await user.click(screen.getByRole("button", { name: "Open Audience" }));
    const asked = await waitFor(() => {
      const found = document.querySelector("[data-studio-question]");
      if (found === null) throw new Error("No question");
      return found;
    });
    await waitFor(() => expect(document.activeElement).toBe(asked));
    // In the order of the turn: the threads it started, what it sent, what it asks.
    const order = [card(), screen.getByRole("list", { name: "Messages to other threads" }), asked];
    for (const [index, part] of order.slice(1).entries()) {
      expect(order[index]?.compareDocumentPosition(part)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });
});

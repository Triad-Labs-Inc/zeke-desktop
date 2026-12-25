// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioRun, StudioScope, StudioThreadMessage } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioSentWords } from "../src/renderer/lib/studioSentMail.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioThreadOpenForTests } from "../src/renderer/lib/studioThreadOpen.ts";
import {
  type StudioChatPage,
  studioChatStream,
  type StudioChatSummary,
  type StudioPatch,
  type StudioSnapshot,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";

/** Whether a press must wait for its box, as it does in the app. Most tests press at once. */
const place = vi.hoisted(() => ({ isWaitedFor: false }));
vi.mock("../src/renderer/lib/pressInPlace.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/lib/pressInPlace.ts")>();
  return {
    usePressInPlace: (box: Parameters<typeof actual.usePressInPlace>[0]) =>
      actual.usePressInPlace(box, place.isWaitedFor),
  };
});

installDialogShims();
afterEach(() => {
  cleanup();
  place.isWaitedFor = false;
  vi.restoreAllMocks();
  studioStore.getState().actions.resetForTests();
  resetStudioThreadOpenForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const makeChat = (chatId: string, title: string): StudioChat => ({
  ...topLevelStudioChatPlace,
  chatId,
  title,
  titleSource: "user",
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
});
const summaryOf = (
  chat: StudioChat,
  fields: Partial<StudioChatSummary> = {},
): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
  ...fields,
});
const plan = makeChat("chat-plan", "Launch plan");
const site = makeChat("chat-site", "Website refresh");

const run: StudioRun = {
  runId: "run-1",
  chatId: plan.chatId,
  userMessageId: "m-1",
  assistantMessageId: "m-2",
  clientRequestId: "request",
  requestHash: "hash",
  target: makeBaseTarget(),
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
};
const sent = (fields: Partial<StudioThreadMessage> = {}): StudioThreadMessage => ({
  id: "mail-1",
  fromChatId: plan.chatId,
  fromLabel: plan.title,
  fromRunId: run.runId,
  toChatId: site.chatId,
  kind: "message",
  body: "Please leave the welcome page alone.",
  payload: { askedFor: "Tell the website thread" },
  inReplyTo: null,
  state: "pending",
  createdAt: now,
  deliveredRunId: null,
  deliveredAt: null,
  ...fields,
});

const pageOf = (chat: StudioChat, fields: Partial<StudioChatPage>): StudioChatPage => ({
  scope,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages: [],
  runs: [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
  ...fields,
});
const said = (messageId: string, chatId: string, role: "user" | "assistant", content: string) => ({
  messageId,
  chatId,
  runId: run.runId,
  role,
  content,
  attachments: [],
  seq: role === "user" ? 0 : 1,
  finalized: true,
  createdAt: now,
  updatedAt: now,
});

const open = async (options: {
  readonly site?: Partial<StudioChatSummary>;
  readonly pages?: Readonly<Record<string, StudioChatPage>>;
  readonly paused?: number;
  /** What main answers instead of the usual snapshot. */
  readonly readSnapshot?: () => StudioSnapshot | undefined;
  /** Whether main finds what was pressed still so. */
  readonly decided?: () => boolean;
}) => {
  const pages = {
    [plan.chatId]: pageOf(plan, {
      messages: [
        said("m-1", plan.chatId, "user", "Tell the website thread"),
        said("m-2", plan.chatId, "assistant", "I told it."),
      ],
      runs: [run],
      sentThreadMessages: [sent(), sent({ id: "mail-old", fromRunId: "another-run", body: "Old" })],
    }),
    ...options.pages,
  };
  const snapshot = {
    ...emptyStudioSnapshot(scope),
    scopeRevision: 1,
    chats: [summaryOf(plan), summaryOf(site, options.site)],
    pausedTalks:
      options.paused === undefined
        ? []
        : [{ kind: "pair", threads: [plan, site], waiting: options.paused }],
  } satisfies StudioSnapshot;
  const zeke = stubZeke({
    studioHandlers: {
      decideStudioTalk: () =>
        Promise.resolve({ ok: true, data: { decided: options.decided?.() ?? true } }),
      getStudioSnapshot: () => Promise.resolve(options.readSnapshot?.() ?? snapshot),
      getStudioChatPage: (chatId) => {
        const data = pages[chatId];
        return Promise.resolve(
          data === undefined
            ? { ok: false, error: "not_found", message: "Gone" }
            : { ok: true, data },
        );
      },
    },
  });
  render(
    <div>
      <StudioSidebar />
      <StudioPage />
    </div>,
  );
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await screen.findAllByText("Launch plan");
  await act(() => studioStore.getState().actions.selectChat(plan.chatId));
  return zeke;
};
const patch = (stream: "scope" | "chat", revision: number, patches: ReadonlyArray<StudioPatch>) =>
  act(() =>
    studioStore.getState().actions.applyChangedEvent({
      ...scope,
      stream: stream === "scope" ? "scope" : studioChatStream(plan.chatId),
      baseRevision: revision,
      nextRevision: revision + 1,
      patches,
    }),
  );

describe("a message to another thread", () => {
  it("shows under the reply that sent it, follows what becomes of it, and opens the thread", async () => {
    await open({
      site: { activeRunStatus: "running" },
      pages: {
        [site.chatId]: pageOf(site, {
          messages: [{ ...said("m-3", site.chatId, "user", ""), runId: "run-2" }],
          runs: [{ ...run, runId: "run-2", chatId: site.chatId, origin: "delegation" }],
          threadMessagesByRun: {
            "run-2": [sent({ state: "delivered", deliveredRunId: "run-2" })],
          },
        }),
      },
    });
    const list = await screen.findByRole("list", { name: "Messages to other threads" });
    const [card, ...others] = within(list).getAllByRole("listitem");
    expect(others).toEqual([]);
    expect(card?.textContent).toContain("Sent to Website refresh");
    expect(card?.textContent).toContain("It's working now and will read this next");
    expect(card?.textContent).toContain("Please leave the welcome page alone.");
    expect(card?.textContent).toContain("Because you wrote: “Tell the website thread”");

    patch("chat", 1, [
      {
        kind: "thread_message_sent",
        chatId: plan.chatId,
        message: sent({ payload: { askedFor: "Yes", question: "Tell it?" } }),
      },
    ]);
    await waitFor(() => {
      expect(list.textContent).toContain("Because you answered “Yes” to “Tell it?”");
    });
    patch("chat", 2, [
      {
        kind: "thread_message_sent",
        chatId: plan.chatId,
        message: sent({ state: "cancelled", stateReason: "more_access" }),
      },
    ]);
    await waitFor(() => {
      expect(list.textContent).toContain("Message to Website refresh");
      expect(list.textContent).toContain("Not delivered: that thread has more access");
    });

    // Deleted meanwhile, it keeps its name and has nothing to open.
    patch("chat", 3, [
      {
        kind: "thread_message_sent",
        chatId: plan.chatId,
        message: sent({
          id: "mail-gone",
          toChatId: null,
          toLabel: "Old site",
          state: "cancelled",
          stateReason: "thread_deleted",
        }),
      },
    ]);
    const gone = await within(list).findByText("Old site");
    const goneCard = gone.closest("li")!;
    expect(goneCard.textContent).toContain("Message to Old site");
    expect(goneCard.textContent).toContain("Not delivered: that thread was deleted");
    expect(within(goneCard).queryByRole("button", { name: /^Open/u })).toBeNull();
    const user = userEvent.setup();
    await user.click(within(list).getByRole("button", { name: "Open Website refresh" }));
    const got = await screen.findByRole("list", { name: "Messages from other threads" });
    expect(got.textContent).toContain("From thread “Launch plan” · Message by another agent");
    expect(got.textContent).toContain("Because you wrote: “Tell the website thread”");
    // Two presses this quick would count as one.
    resetStudioThreadOpenForTests();
    await user.click(within(got).getByRole("button", { name: "Launch plan" }));
    expect(studioStore.getState().selectedChatId).toBe(plan.chatId);
  });

  it("stays with a run that was stopped before it said anything", async () => {
    const woken = {
      ...run,
      origin: "delegation" as const,
      status: "cancelled" as const,
      assistantMessageId: null,
    };
    const later = { ...run, runId: "run-2", userMessageId: "m-3", assistantMessageId: null };
    await open({
      pages: {
        [plan.chatId]: pageOf(plan, {
          messages: [
            said("m-1", plan.chatId, "user", ""),
            { ...said("m-3", plan.chatId, "user", "Go on"), runId: later.runId },
          ],
          runs: [woken, later],
          sentThreadMessages: [sent()],
        }),
      },
    });
    const list = await screen.findByRole("list", { name: "Messages to other threads" });
    expect(list.textContent).toContain("Sent to Website refresh");
  });

  it("says what it waits for", () => {
    const at = summaryOf(site);
    const words = (
      message: Partial<StudioThreadMessage>,
      receiver: StudioChatSummary | undefined = at,
      isHeld = false,
    ) => studioSentWords(sent(message), receiver, isHeld);
    expect(words({ state: "delivered" })).toBe("It has this now");
    expect(words({})).toBe("It will read this next");
    expect(words({}, at, true)).toContain("once you go on in that thread");
    expect(words({}, summaryOf(site, { hasInterruptedRun: true }))).toContain("once you go on");
    expect(studioSentWords(sent(), undefined, false)).toContain("settled");
    const gone = { toChatId: null, stateReason: "thread_deleted" } as const;
    expect(words({ ...gone, state: "cancelled" }, undefined)).toBe(
      "Not delivered: that thread was deleted",
    );
    expect(words({ ...gone, state: "delivered" }, undefined)).toContain("deleted since");
    expect(words({ stateReason: "paused" })).toContain("waits for you");
    // Stopped with its thread while it was paused: that is what became of it.
    expect(words({ state: "cancelled", stateReason: "paused" })).toContain("was stopped first");
    expect(words({ state: "cancelled", stateReason: "talk_stopped" })).toContain("you stopped");
  });
});

describe("two threads that went back and forth", () => {
  it("ask the person in both, until they say", async () => {
    const zeke = await open({
      paused: 2,
      pages: { [site.chatId]: pageOf(site, {}) },
    });
    const user = userEvent.setup();
    const notice = await screen.findByRole("region", { name: "Threads are waiting for you" });
    expect(notice.textContent).toContain(
      "These two threads have been going back and forth. Keep going?",
    );
    expect(notice.textContent).toContain("2 messages wait");
    expect(
      screen.getAllByRole("button", { name: /(Launch plan|Website refresh).*paused thread/u }),
    ).toHaveLength(2);
    await user.click(within(notice).getByRole("button", { name: "Website refresh" }));
    const there = await screen.findByRole("region", { name: "Threads are waiting for you" });
    expect(within(there).getByRole("button", { name: "Launch plan" })).toBeTruthy();

    await user.click(within(there).getByRole("button", { name: "Keep going" }));
    await user.click(within(there).getByRole("button", { name: "Stop" }));
    const chatIds = [plan.chatId, site.chatId];
    expect(
      zeke.studioCalls.filter(({ name }) => name === "decideStudioTalk").map(({ args }) => args[0]),
    ).toEqual([
      { kind: "pair", chatIds, decision: "keep_going", expectedScope: scope },
      { kind: "pair", chatIds, decision: "stop", expectedScope: scope },
    ]);
    patch("scope", 1, [{ kind: "paused_talks_changed", talks: [] }]);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Threads are waiting for you" })).toBeNull();
    });
  });

  it("take one press for one answer, however fast the next question is there", async () => {
    place.isWaitedFor = true;
    const realNow = performance.now.bind(performance);
    const setClockAhead = (ms: number) =>
      vi.spyOn(performance, "now").mockImplementation(() => realNow() + ms);
    const zeke = await open({ paused: 1 });
    const user = userEvent.setup();
    const press = async (name: string) =>
      user.click(
        within(
          await screen.findByRole("region", { name: "Threads are waiting for you" }),
        ).getByRole("button", { name }),
      );
    const decided = () => zeke.studioCalls.filter(({ name }) => name === "decideStudioTalk").length;
    setClockAhead(600);
    await press("Stop");
    expect(decided()).toBe(1);
    const next = { chatId: "chat-A", title: "A" };
    patch("scope", 1, [
      {
        kind: "paused_talks_changed",
        talks: [{ kind: "pair", threads: [plan, next], waiting: 1 }],
      },
    ]);
    await press("Stop");
    expect(decided()).toBe(1);
    setClockAhead(1200);
    await press("Stop");
    expect(decided()).toBe(2);
  });

  it("are decided by all it names, and say so when that had changed", async () => {
    let decided = false;
    const zeke = await open({ paused: 1, decided: () => decided });
    const threads = [plan, ...["A", "B"].map((name) => ({ chatId: `chat-${name}`, title: name }))];
    patch("scope", 1, [
      { kind: "paused_talks_changed", talks: [{ kind: "group", threads, waiting: 1 }] },
    ]);
    const user = userEvent.setup();
    const press = async () => user.click(await screen.findByRole("button", { name: "Keep going" }));
    const words = /changed just now, so nothing was decided/u;
    await press();
    expect(await screen.findByText(words)).toBeTruthy();
    expect(zeke.studioCalls.findLast(({ name }) => name === "decideStudioTalk")?.args[0]).toEqual({
      kind: "group",
      chatIds: [plan.chatId, "chat-A", "chat-B"],
      decision: "keep_going",
      expectedScope: scope,
    });
    decided = true;
    await press();
    await waitFor(() => {
      expect(screen.queryByText(words)).toBeNull();
    });
  });

  it("are still asked about when main could not read them", async () => {
    let unreadable: StudioSnapshot | undefined;
    await open({ paused: 1, readSnapshot: () => unreadable });
    const { pausedTalks, actions } = studioStore.getState();
    expect(pausedTalks).toHaveLength(1);
    unreadable = { ...emptyStudioSnapshot(scope), scopeRevision: 2, notice: "Unreadable" };
    await act(() => actions.loadSnapshot());
    expect(studioStore.getState().notice).toBe("Unreadable");
    expect(studioStore.getState().pausedTalks).toBe(pausedTalks);
  });

  it("have names that wrap, in a list that scrolls", async () => {
    await open({ paused: 1 });
    const notice = await screen.findByRole("region", { name: "Threads are waiting for you" });
    const link = within(notice).getByRole("button", { name: "Website refresh" });
    expect(link.className).toContain("whitespace-normal");
    expect(link.className).not.toContain("whitespace-nowrap");
    expect(link.firstElementChild?.tagName).toBe("BDI");
    expect(notice.parentElement?.className).toContain("max-h-40");
  });

  it("ask about a tree in its main thread, and about a group in each, by name", async () => {
    await open({ paused: 1 });
    const others = ["A", "B", "C", "D"].map((name) => ({ chatId: `chat-${name}`, title: name }));
    patch("scope", 1, [
      {
        kind: "paused_talks_changed",
        talks: [
          { kind: "tree", threads: [plan], waiting: 3 },
          { kind: "group", threads: [plan, ...others], waiting: 1 },
          { kind: "pair", threads: [site, others[0]!], waiting: 1 },
        ],
      },
    ]);
    const [tree, group, ...rest] = await screen.findAllByRole("region", {
      name: "Threads are waiting for you",
    });
    expect(rest).toEqual([]);
    expect(tree?.textContent).toContain("The threads inside this one have been going back");
    expect(tree?.textContent).toContain("3 messages wait");
    expect(group?.textContent).toContain(
      "These threads have been going back and forth. Keep going?",
    );
    expect(group?.textContent).toContain("This one and “A”, “B”, “C” and 1 more · 1 message waits");
  });

  it("ask about a tree in its open threads once its main thread is settled", async () => {
    const inside = { ...site, parentChatId: "chat-settled", rootChatId: "chat-settled" };
    await open({ paused: 1, pages: { [site.chatId]: pageOf(inside, {}) } });
    patch("scope", 1, [
      { kind: "chat_upserted", summary: summaryOf(inside) },
      {
        kind: "paused_talks_changed",
        talks: [{ kind: "tree", threads: [site, plan], waiting: 1 }],
      },
    ]);
    await act(() => studioStore.getState().actions.selectChat(site.chatId));
    const notice = await screen.findByRole("region", { name: "Threads are waiting for you" });
    expect(notice.textContent).toContain("These threads have been going back and forth.");
    expect(notice.textContent).toContain("This one and Launch plan");
  });
});

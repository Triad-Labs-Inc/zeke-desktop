// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioActivityItem,
  StudioApproval,
  StudioChat,
  StudioLibraryFile,
  StudioMessage,
  StudioRun,
  StudioScope,
  StudioThreadMessage,
} from "@zeke/shared";
import { checkGeneratedUi, saveGeneratedUi } from "@zeke/shared/generatedUi";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import type { StudioWorkspaceSend } from "@zeke/shared/studioWorkspaceSends";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioReplyPaceForTests } from "../src/renderer/lib/useStudioReplyPace.ts";
import { type StudioChatPage, studioChatStream, type StudioPatch } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";

/**
 * A thread's messages are drawn again only when something of their own changed
 * (`StudioTimelineMessage`). The first half counts what is drawn; the second
 * checks after every kind of change that a page kept on screen reads as one
 * drawn from nothing, so that no message is left showing what was.
 */

/** The runs whose turns, and whose finished bursts of steps, were drawn. */
const drawn = vi.hoisted(() => ({
  turns: [] as Array<string>,
  bursts: [] as Array<string>,
}));
vi.mock("../src/renderer/components/studio/studio-activity-and-plan.tsx", async (original) => {
  const actual =
    await original<
      typeof import("../src/renderer/components/studio/studio-activity-and-plan.tsx")
    >();
  return {
    ...actual,
    // Every turn draws one of these each time, and it is not memoized.
    StudioPlanCard: (props: Parameters<typeof actual.StudioPlanCard>[0]) => {
      drawn.turns.push(props.run.runId);
      return actual.StudioPlanCard(props);
    },
    StudioBurstReceipt: (props: Parameters<typeof actual.StudioBurstReceipt>[0]) => {
      drawn.bursts.push(props.items[0]?.id ?? props.run.runId);
      return actual.StudioBurstReceipt(props);
    },
  };
});

installDialogShims();

// The live timer counts from the clock, which must not move between two drawings.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:30.000Z") });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  studioStore.getState().actions.resetForTests();
  resetStudioReplyPaceForTests();
  document.documentElement.className = "";
  delete document.documentElement.dataset["font"];
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";
const chatId = "chat-1";

const chat: StudioChat = {
  ...topLevelStudioChatPlace,
  chatId,
  title: "Launch plan",
  titleSource: "user",
  projectId: null,
  codebaseId: "repo",
  executionMode: "main",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const runOf = (runId: string, more: Partial<StudioRun> = {}): StudioRun => ({
  runId,
  chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
  clientRequestId: runId,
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
  ...more,
});
const live = { status: "running", finishedAt: null } as const;

const asks = (runId: string, content = `Question ${runId}`): StudioMessage => ({
  messageId: `u-${runId}`,
  chatId,
  runId,
  role: "user",
  content,
  attachments: [],
  finalized: true,
  createdAt: now,
  updatedAt: now,
});
const replies = (runId: string, content = `Reply ${runId}.`, finalized = true): StudioMessage => ({
  ...asks(runId, content),
  messageId: `a-${runId}`,
  role: "assistant",
  finalized,
});
const step = (id: string, contentOffset = 0): StudioActivityItem => ({
  id,
  kind: "command",
  title: `Ran ${id}`,
  detail: null,
  status: "completed",
  startedAt: now,
  finishedAt: now,
  contentOffset,
});
/** A step that read more threads than are named in its line. */
const readsFive: StudioActivityItem = {
  ...step("reads", 7),
  otherThreads: {
    how: "read",
    threads: Array.from({ length: 5 }, (_, index) => ({
      chatId: `read-${index}`,
      title: `Other ${index}`,
    })),
  },
};
const approvalOf = (runId: string, more: Partial<StudioApproval> = {}): StudioApproval => ({
  approvalId: `approval-${runId}`,
  runId,
  chatId,
  kind: "command",
  title: "Run the tests",
  plainSummary: "Run the tests in this folder.",
  technicalDetails: null,
  targetPath: null,
  status: "pending",
  decision: null,
  decisionNote: null,
  requestedAt: now,
  decidedAt: null,
  settledAt: null,
  ...more,
});
const fileOf = (relativePath: string): StudioLibraryFile => ({
  fileId: `file-${relativePath}`,
  sourceChatId: chatId,
  projectId: null,
  sourceChatTitle: chat.title,
  origin: "generated",
  relativePath,
  storagePath: `library/${relativePath}`,
  originalPath: `library/original/${relativePath}`,
  displayName: relativePath,
  mimeType: "text/markdown",
  sizeBytes: 240,
  latestVersionId: "v1",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});
const mailOf = (id: string, more: Partial<StudioThreadMessage> = {}): StudioThreadMessage => ({
  id,
  fromChatId: chatId,
  fromLabel: chat.title,
  fromRunId: "r1",
  toChatId: "chat-2",
  kind: "message",
  body: `Mail ${id}`,
  payload: null,
  inReplyTo: null,
  state: "pending",
  createdAt: now,
  deliveredRunId: null,
  deliveredAt: null,
  ...more,
});

/** Turns r0, r1, …, each a message, a reply and a step. */
const finishedTurns = (count: number): Partial<StudioChatPage> => {
  const ids = Array.from({ length: count }, (_, index) => `r${index}`);
  return {
    runs: ids.map((id) => runOf(id)),
    messages: ids.flatMap((id) => [asks(id), replies(id)]),
    activities: Object.fromEntries(ids.map((id) => [id, [step(`step-${id}`)]])),
  };
};
/** The same with a turn at work after them. */
const withLiveTurn = (
  count: number,
  content = "Writing",
  steps: ReadonlyArray<StudioActivityItem> = [],
): Partial<StudioChatPage> => {
  const { runs = [], messages = [], activities = {} } = finishedTurns(count);
  return {
    runs: [...runs, runOf("live", live)],
    messages: [...messages, asks("live"), replies("live", content, false)],
    activities: { ...activities, live: steps },
  };
};

const openThread = async (fields: Partial<StudioChatPage>) => {
  const page: StudioChatPage = {
    scope,
    chatId,
    chatRevision: 1,
    chat,
    messages: [],
    runs: [],
    approvals: [],
    activities: {},
    handoffReceipts: {},
    ...fields,
  };
  stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      chats: [{ chat, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false }],
      codebases: [
        {
          codebaseId: "repo",
          projectId: null,
          name: "Site",
          rootPath: "/work/site",
          isGitRepo: true,
          defaultBranch: "main",
          gitCommonDir: null,
          defaultMode: "folder",
          setupCommand: null,
          setupApprovedAt: null,
          trustedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ],
    },
    studioHandlers: { getStudioChatPage: () => Promise.resolve({ ok: true, data: page }) },
  });
  const kept = render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => studioStore.getState().actions.selectChat(chatId));
  await waitFor(() => expect(kept.container.querySelector("[data-studio-part]")).not.toBeNull());
  drawn.turns.length = 0;
  drawn.bursts.length = 0;
  return kept.container;
};

/** One event of the open thread, as Main sends it. */
const send = (...patches: ReadonlyArray<StudioPatch>) => {
  const revision = studioStore.getState().chatRevisions[chatId] ?? 0;
  act(() =>
    studioStore.getState().actions.applyChangedEvent({
      ...scope,
      stream: studioChatStream(chatId),
      baseRevision: revision,
      nextRevision: revision + 1,
      patches,
    }),
  );
};
const delta = (text: string, runId = "live") => ({
  kind: "text_delta" as const,
  chatId,
  runId,
  messageId: `a-${runId}`,
  delta: text,
  createdAt: now,
});
const says = (message: StudioMessage): StudioPatch => ({ kind: "message_upserted", message });
const goes = (run: StudioRun): StudioPatch => ({ kind: "run_upserted", run });

/** What was drawn since the last time this was asked. */
const takeDrawn = () => ({
  turns: drawn.turns.splice(0),
  bursts: drawn.bursts.splice(0),
});

describe("what one more piece of a reply draws again", () => {
  it.each([10, 100])("one turn, under %i finished ones", async (count) => {
    await openThread(withLiveTurn(count));
    for (const text of [" one", " two", " three.\n\n"]) {
      send(delta(text));
      expect(takeDrawn().turns).toEqual(["live"]);
    }
    await screen.findByText("Writing one two three.");
  });

  it("one turn when a step or an approval comes in", async () => {
    await openThread({ ...withLiveTurn(20), approvals: [approvalOf("r3")] });
    send({ kind: "activity_appended", chatId, runId: "live", item: step("new") });
    expect(takeDrawn().turns).toEqual(["live"]);
    send({ kind: "approval_upserted", approval: approvalOf("live") });
    // Whoever else had one is looked at too, but no other turn.
    expect(new Set(takeDrawn().turns)).toEqual(new Set(["live", "r3"]));
  });

  it("none of the bursts of steps the turn already finished", async () => {
    const said = Array.from({ length: 30 }, (_, index) => `Part ${index}.\n\n`);
    const steps = said.map((_, index) =>
      step(`s${index}`, said.slice(0, index + 1).join("").length),
    );
    await openThread(withLiveTurn(1, `${said.join("")}Then`, steps));
    send(delta(" more"));
    expect(takeDrawn()).toEqual({ turns: ["live"], bursts: [] });
    // A step after new words starts a burst of its own, and the others stay as they are.
    send({ kind: "activity_appended", chatId, runId: "live", item: step("next", 100_000) });
    expect(takeDrawn()).toEqual({ turns: ["live"], bursts: [] });
    send({
      kind: "activity_appended",
      chatId,
      runId: "live",
      item: { ...step("s4", steps[4]?.contentOffset), status: "failed" },
    });
    expect(takeDrawn()).toEqual({ turns: ["live"], bursts: ["s4"] });
  });

  it("nothing of a thread that is not open", async () => {
    await openThread(withLiveTurn(5));
    act(() =>
      studioStore.setState((state) => {
        const page = state.chatPages[chatId];
        return page === undefined
          ? {}
          : {
              chatPages: { ...state.chatPages, other: { ...page, chatId: "other" } },
              chatRevisions: { ...state.chatRevisions, other: 1 },
            };
      }),
    );
    takeDrawn();
    act(() =>
      studioStore.getState().actions.applyChangedEvent({
        ...scope,
        stream: studioChatStream("other"),
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ ...delta(" elsewhere"), chatId: "other" }],
      }),
    );
    expect(studioStore.getState().chatPages["other"]?.messages.at(-1)?.content).toBe(
      "Writing elsewhere",
    );
    expect(takeDrawn().turns).toEqual([]);
  });
});

/** The conversation, line by line: every element with its attributes, and every text. */
const drawing = (container: HTMLElement): string => {
  const view = container.querySelector("[data-studio-scroll-viewport]");
  if (view === null) throw new Error("No conversation");
  const lines: Array<string> = [];
  const walker = document.createTreeWalker(view);
  for (let at = walker.nextNode(); at !== null; at = walker.nextNode()) {
    if (at instanceof Element) {
      const attributes = [...at.attributes]
        // React numbers the ids of every drawing anew.
        .filter(({ name }) => !["id", "aria-controls", "aria-describedby"].includes(name))
        .map(({ name, value }) => `${name}="${value}"`)
        .toSorted();
      lines.push([at.tagName, ...attributes].join(" "));
    } else {
      lines.push(at.textContent ?? "");
    }
  }
  return lines.join("\n");
};

/** The kept page must read as one drawn from nothing now. */
const expectFresh = (kept: HTMLElement) => {
  const fresh = render(<StudioPage />);
  const [before, after] = [drawing(kept), drawing(fresh.container)];
  fresh.unmount();
  expect(before).toBe(after);
};

/** One message or reply of the kept page. */
const part = (kept: HTMLElement, messageId: string) => {
  const found = kept.querySelector<HTMLElement>(`[data-studio-part="${messageId}"]`);
  if (found === null) throw new Error(`No ${messageId}`);
  return within(found);
};

describe("a kept page reads as a freshly drawn one", () => {
  it("when an approval comes in and is decided, also in an older turn", async () => {
    const kept = await openThread(withLiveTurn(3));
    for (const runId of ["live", "r1"]) {
      send({ kind: "approval_upserted", approval: approvalOf(runId) });
      const turn = part(kept, `a-${runId}`);
      expect(turn.getByRole("region", { name: "Approval: Run the tests" })).toBeDefined();
      const choices = turn.getAllByRole("button", { name: /Allow|Approve|Deny|Decline/ });
      expect(choices.length).toBeGreaterThan(1);
      expectFresh(kept);
      send({
        kind: "approval_upserted",
        approval: approvalOf(runId, {
          status: "settled",
          decision: "approved",
          decidedAt: now,
          settledAt: now,
        }),
      });
      expect(choices.filter(({ isConnected }) => isConnected)).toEqual([]);
      expectFresh(kept);
    }
  });

  it("when a question is asked and answered in the middle", async () => {
    const kept = await openThread(withLiveTurn(3));
    const check = checkGeneratedUi({ question: "Who first?", options: ["Small teams", "Banks"] });
    if (!check.ok) throw new Error(check.errors.join("\n"));
    const asked: StudioThreadQuestion = {
      question: mailOf("q1", {
        kind: "question",
        toChatId: null,
        payload: { ui: saveGeneratedUi(check.spec) },
      }),
      answer: null,
      closedBy: null,
    };
    send({ kind: "thread_question_changed", chatId, question: asked });
    const card = () => kept.querySelector("[data-studio-question]");
    await waitFor(() => expect(card()?.textContent).toContain("Banks"), { timeout: 10_000 });
    const places = [...kept.querySelectorAll<HTMLElement>("[data-studio-part]")];
    const names = places.map((each) => each.dataset["studioPart"]);
    expect(names.indexOf("questions r1")).toBe(names.indexOf("a-r1") + 1);
    send(delta(" on"));
    expect(card()).not.toBeNull();

    const answer = mailOf("answer", {
      kind: "answer",
      fromChatId: null,
      fromLabel: "",
      fromRunId: null,
      toChatId: chatId,
      body: "Banks",
      payload: { outcome: "words" },
      inReplyTo: "q1",
    });
    send({
      kind: "thread_question_changed",
      chatId,
      question: { ...asked, question: { ...asked.question, state: "delivered" }, answer },
    });
    // The run that reads it: its answer shows at the question, and not again as mail.
    send(goes(runOf("wake", { ...live, origin: "delegation" })), says(asks("wake", "")));
    expect(part(kept, "u-wake").getByText("Your answer is on its way.")).toBeDefined();
    send({ kind: "thread_messages_taken", chatId, runId: "wake", messages: [answer] });
    expect(part(kept, "u-wake").queryByText("Your answer is on its way.")).toBeNull();
    expect(part(kept, "u-wake").queryByRole("list")).toBeNull();
    expectFresh(kept);
  });

  it("when the provider or the model changes, and when the older run then counts for nothing", async () => {
    const kept = await openThread(finishedTurns(2));
    const codex = makeBaseTarget(undefined, "codex", "model-a");
    send(goes(runOf("r2", { target: codex })), says(asks("r2")), says(replies("r2")));
    expect(part(kept, "u-r2").getByRole("separator", { name: /model-a$/ })).toBeDefined();
    expectFresh(kept);
    send(
      goes(runOf("r3", { target: { ...codex, model: "model-b" } })),
      says(asks("r3")),
      says(replies("r3")),
    );
    expect(part(kept, "u-r3").getByText(/^Switched to .*model-a.*model-b/)).toBeDefined();
    expectFresh(kept);
    // An older run that turns out otherwise changes what a later message says.
    send(goes(runOf("r2", { target: { ...codex, model: "model-b" } })));
    expect(part(kept, "u-r3").queryByText(/^Switched to/)).toBeNull();
    expectFresh(kept);
  });

  it("when a handoff receipt, an undo or stopped messages are told of an older turn", async () => {
    const kept = await openThread(withLiveTurn(3));
    send({
      kind: "handoff_receipt_recorded",
      chatId,
      receipt: {
        receiptId: "receipt",
        runId: "r1",
        kind: "cross_provider_handoff",
        fromProvider: "codex",
        fromModel: "model-a",
        toProvider: "claude-code",
        toModel: "fake-model-v1",
        previousPermissionMode: "supervised",
        effectivePermissionMode: "supervised",
        permissionNarrowed: false,
        includedMessageCount: 4,
        omittedMessageCount: 0,
        truncatedMessageCount: 0,
        includedCharCount: 10,
        omittedDetails: [],
        createdAt: now,
      },
    });
    expect(part(kept, "u-r1").getByText(/4 messages transferred/)).toBeDefined();
    send({ kind: "thread_messages_stopped", chatId, runId: "r1", count: 2 });
    expect(part(kept, "a-r1").getByText("2 messages were not delivered.")).toBeDefined();
    expectFresh(kept);

    const snapshot = { runId: "r1", changedFiles: true, restored: false, restoredAt: null };
    act(() => studioStore.setState({ turnSnapshots: { [chatId]: { r1: snapshot } } }));
    expect(part(kept, "a-r1").getByRole("button", { name: /Undo/ })).toBeDefined();
    expectFresh(kept);
    act(() =>
      studioStore.setState({
        turnSnapshots: { [chatId]: { r1: { ...snapshot, restored: true, restoredAt: now } } },
      }),
    );
    expect(part(kept, "a-r1").getByText("Undone")).toBeDefined();
    expectFresh(kept);
  });

  it("when mail comes from other threads, and goes to them", async () => {
    const kept = await openThread(withLiveTurn(3));
    const from = mailOf("m1", { fromChatId: "chat-2", fromRunId: null, toChatId: chatId });
    send({ kind: "thread_messages_taken", chatId, runId: "r1", messages: [from] });
    expect(part(kept, "u-r1").getByText("Mail m1")).toBeDefined();
    expectFresh(kept);
    const to = mailOf("m2");
    send({ kind: "thread_message_sent", chatId, message: to });
    expect(part(kept, "a-r1").getByText("Mail m2")).toBeDefined();
    expect(kept.textContent?.split("Mail m2")).toHaveLength(2);
    expectFresh(kept);
    send({ kind: "thread_message_sent", chatId, message: { ...to, state: "cancelled" } });
    expect(part(kept, "a-r1").getByText(/^Message to/)).toBeDefined();
    expectFresh(kept);
  });

  it("when a message goes to a channel without asking, and only its own turn is drawn", async () => {
    const kept = await openThread(withLiveTurn(3));
    const sending: StudioWorkspaceSend = {
      id: "send",
      chatId,
      runId: "r1",
      status: "sending",
      isAsked: false,
      place: {
        kind: "channel",
        channelId: "c-launch",
        personId: null,
        name: "launch",
        people: 6,
        slackChannel: null,
        isExternal: false,
        companies: [],
        replyTo: null,
        alsoInChannel: false,
      },
      text: "We ship on Friday.",
      agent: "Claude Code",
      reasons: [],
      isUnsure: false,
      failure: null,
      messageId: null,
      createdAt: now,
      settledAt: null,
    };
    const rowText = () => part(kept, "a-r1").getByRole("list", { name: "Messages sent as you" });
    send({ kind: "workspace_send_changed", chatId, send: sending });
    expect(takeDrawn().turns).toEqual(["r1"]);
    expectFresh(kept);
    send({
      kind: "workspace_send_changed",
      chatId,
      send: { ...sending, status: "sent", messageId: "m1", settledAt: now },
    });
    expect(rowText().textContent).toMatch(/^Sent to # launch/);
    expectFresh(kept);
    takeDrawn();
    send(delta(" on"));
    expect(takeDrawn().turns).toEqual(["live"]);
  });

  it("when a file appears on an older turn, and a link to it starts to lead there", async () => {
    const kept = await openThread(withLiveTurn(3));
    send(says(replies("r0", "See [the notes](notes.md).")));
    const linkLooks = () => part(kept, "a-r0").getByText("the notes").outerHTML;
    const before = linkLooks();
    send({
      kind: "library_file_upserted",
      file: fileOf("notes.md"),
      runId: "r1",
    });
    expect(part(kept, "a-r1").getByRole("list", { name: "Files from this turn" })).toBeDefined();
    expect(linkLooks()).not.toBe(before);
    expectFresh(kept);
    send({
      kind: "library_file_upserted",
      file: { ...fileOf("notes.md"), deletedAt: now },
    });
    expect(part(kept, "a-r1").queryByRole("list", { name: "Files from this turn" })).toBeNull();
    expect(linkLooks()).toBe(before);
    expectFresh(kept);
  });

  it("when a new reply takes the newest one's place, each with its own words to copy", async () => {
    const user = userEvent.setup();
    const kept = await openThread(finishedTurns(3));
    const copyLooks = (runId: string) =>
      part(kept, `a-${runId}`).getByRole("button", { name: "Copy reply" }).className;
    const newest = copyLooks("r2");
    const older = copyLooks("r1");
    expect(newest).not.toBe(older);
    send(goes(runOf("r3")), says(asks("r3")), says(replies("r3", "The last word.")));
    expect(copyLooks("r3")).toBe(newest);
    expect(copyLooks("r2")).toBe(older);
    expectFresh(kept);

    send(says(replies("r1", "Said otherwise.")));
    await user.click(part(kept, "a-r1").getByRole("button", { name: "Copy reply" }));
    expect(await part(kept, "a-r1").findByText(/^Cop|^Couldn't/)).toBeDefined();
    expect(part(kept, "a-r1").getByText("Said otherwise.")).toBeDefined();
  });

  it("when a retry rewrites an old turn", async () => {
    const kept = await openThread(withLiveTurn(3));
    send(
      goes(runOf("r1", live)),
      says(asks("r1", "Asked again")),
      says(replies("r1", "Another reply.")),
    );
    expect(part(kept, "u-r1").getByText("Asked again")).toBeDefined();
    expect(part(kept, "a-r1").getByText("Another reply.")).toBeDefined();
    expect(part(kept, "a-r1").queryByText("Reply r1.")).toBeNull();
    expectFresh(kept);
    send(goes(runOf("r1")));
    expectFresh(kept);
  });

  it.each([
    ["failed", "The agent gave up."],
    ["interrupted", "Interrupted"],
    ["cancelled", "Task stopped."],
  ] as const)("when the turn at work ends as %s", async (status, words) => {
    const kept = await openThread(withLiveTurn(3, "Half a reply", [step("live-step", 12)]));
    send(
      says(replies("live", "Half a reply")),
      goes(runOf("live", { status, errorMessage: "The agent gave up." })),
    );
    expect(part(kept, "a-live").getAllByText(new RegExp(words)).length).toBeGreaterThan(0);
    expectFresh(kept);
  });

  it("with the list of threads it read still open, when more words come and when the turn ends", async () => {
    const user = userEvent.setup();
    const kept = await openThread(withLiveTurn(1, "Before.", [readsFive]));
    const turn = part(kept, "a-live");
    const button = turn.getByRole("button", { name: "5 threads" });
    await user.click(button);
    const expectOpen = () => {
      expect(turn.getByRole("button", { name: "5 threads" })).toBe(button);
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(button);
      expect(turn.getByText("Other 4")).toBeDefined();
    };
    expectOpen();
    // Once with new words after the steps, and once more when the turn is over.
    send(delta(" After.\n\n"));
    expect(kept.querySelector("[data-studio-active-burst]")).toBeNull();
    expectOpen();
    send(says(replies("live", "Before. After.")), goes(runOf("live")));
    expectOpen();
  });

  it("with that list open when the turn ends right after its steps", async () => {
    const user = userEvent.setup();
    const kept = await openThread(withLiveTurn(1, "Before.", [readsFive]));
    const button = part(kept, "a-live").getByRole("button", { name: "5 threads" });
    await user.click(button);
    send(says(replies("live", "Before.")), goes(runOf("live")));
    expect(kept.querySelector("[data-studio-active-burst]")).toBeNull();
    expect(button.isConnected).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(button);
  });

  it("when two turns end close together, before and after their first words", async () => {
    const { runs = [], messages = [], activities } = finishedTurns(2);
    const kept = await openThread({
      runs: [...runs, runOf("one", live), runOf("two", live)],
      messages: [...messages, asks("one"), asks("two")],
      ...(activities === undefined ? {} : { activities }),
    });
    expectFresh(kept);
    send(delta("First done.", "one"), delta("Second done.", "two"));
    send(says(replies("one", "First done.")), goes(runOf("one")));
    expectFresh(kept);
    send(says(replies("two", "Second done.")), goes(runOf("two")));
    expect(part(kept, "a-one").getByText("First done.")).toBeDefined();
    expect(part(kept, "a-two").getByText("Second done.")).toBeDefined();
    expect(part(kept, "u-one").queryByText(/Worked/)).toBeNull();
    expectFresh(kept);
  });

  it("in another theme and font, which only the stylesheets know of", async () => {
    const kept = await openThread(finishedTurns(3));
    const before = drawing(kept);
    act(() => {
      document.documentElement.classList.add("dark");
      document.documentElement.dataset["font"] = "opendyslexic";
    });
    expect(drawing(kept)).toBe(before);
    expectFresh(kept);
  });

  it("while Studio is busy, which only messages with files need to know", async () => {
    const page = finishedTurns(2);
    const withFile: StudioMessage = {
      ...asks("r0"),
      attachments: [
        {
          fileId: "f",
          name: "notes.md",
          relativePath: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: 3,
        },
      ],
    };
    const kept = await openThread({
      ...page,
      messages: (page.messages ?? []).map((message) =>
        message.messageId === "u-r0" ? withFile : message,
      ),
    });
    const start = () =>
      part(kept, "u-r0").getByRole<HTMLButtonElement>("button", { name: /^Start a new thread/ });
    expect(start().disabled).toBe(false);
    act(() => studioStore.setState({ busyAction: true }));
    expect(start().disabled).toBe(true);
    expectFresh(kept);
    act(() => studioStore.setState({ busyAction: false }));
    expect(start().disabled).toBe(false);
  });
});

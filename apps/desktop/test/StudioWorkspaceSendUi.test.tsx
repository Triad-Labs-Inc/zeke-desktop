// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioThreadMessage } from "@zeke/shared";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import {
  type StudioSendPlace,
  studioSendQuestion,
  studioSendQuestionPayload,
  type StudioWorkspaceSend,
} from "@zeke/shared/studioWorkspaceSends";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioQuestionCard } from "../src/renderer/components/studio/studio-question-card.tsx";
import { StudioSendOutcome } from "../src/renderer/components/studio/studio-workspace-send.tsx";
import { clearStudioPlaces, studioPlaces } from "../src/renderer/lib/studioPlaces.ts";
import { resetQuestionAnsweringForTests } from "../src/renderer/lib/studioQuestionAnswers.ts";
import { resetStudioQuestionFocusForTests } from "../src/renderer/lib/studioQuestionFocus.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  type StudioAnswerSendRequest,
  type StudioChatPage,
  studioChatStream,
  type StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

// The guard against a second press has its own tests; these press at once.
vi.mock("../src/renderer/lib/pressInPlace.ts", () => ({ usePressInPlace: () => undefined }));

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetQuestionAnsweringForTests();
  resetStudioQuestionFocusForTests();
  clearStudioPlaces();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

const scope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T10:24:00.000Z";

const launch: StudioSendPlace = {
  kind: "channel",
  channelId: "c-launch",
  personId: null,
  name: "launch",
  replyTo: null,
  alsoInChannel: false,
  people: 6,
  slackChannel: null,
  isExternal: false,
  companies: [],
};
const priya: StudioSendPlace = {
  ...launch,
  kind: "dm",
  channelId: "c-priya",
  personId: "priya",
  name: "Priya Raman",
  people: null,
};
const sendOf = (more: Partial<StudioWorkspaceSend> = {}): StudioWorkspaceSend => ({
  id: "s1",
  chatId: "main",
  runId: "r1",
  status: "waiting",
  isAsked: true,
  place: launch,
  text: "We ship on **Friday**.",
  agent: "Claude Code",
  reasons: [],
  isUnsure: false,
  failure: null,
  messageId: null,
  createdAt: now,
  settledAt: null,
  ...more,
});
const questionOf = (
  send: StudioWorkspaceSend,
  more: Partial<StudioThreadMessage> = {},
): StudioThreadMessage => ({
  id: send.id,
  fromChatId: "main",
  fromLabel: "Launch",
  fromRunId: send.runId,
  toChatId: null,
  kind: "question",
  body: `${studioSendQuestion(send.place)}\n\n${send.text}`,
  payload: studioSendQuestionPayload,
  inReplyTo: null,
  state: "pending",
  createdAt: now,
  deliveredRunId: null,
  deliveredAt: null,
  ...more,
});

const openCard = async (
  send: StudioWorkspaceSend,
  options: {
    readonly answer?: StudioZekeApi["answerStudioSend"];
    readonly entry?: Partial<StudioThreadQuestion>;
  } = {},
) => {
  const calls: Array<StudioAnswerSendRequest> = [];
  const page: StudioChatPage = {
    scope,
    chatId: "main",
    chatRevision: 1,
    chat: {
      chatId: "main",
      title: "Launch",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      parentChatId: null,
      rootChatId: null,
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
    },
    messages: [],
    runs: [],
    approvals: [],
    activities: {},
    handoffReceipts: {},
    workspaceSends: [send],
  };
  stubZeke({
    studioHandlers: {
      getStudioSnapshot: () =>
        Promise.resolve({
          ...emptyStudioSnapshot(scope),
          chats: [
            {
              chat: page.chat,
              activeRunStatus: null,
              pendingApprovalCount: 0,
              hasInterruptedRun: false,
            },
          ],
        }),
      getStudioChatPage: () => Promise.resolve({ ok: true, data: page }),
      answerStudioSend: (request) => {
        calls.push(request);
        return options.answer?.(request) ?? Promise.resolve({ ok: true, data: { send } });
      },
    },
  });
  const { actions } = studioStore.getState();
  act(() => {
    actions.setScope(scope);
    actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => actions.selectChat("main"));
  const entry = { question: questionOf(send), answer: null, closedBy: null, ...options.entry };
  const draw = () => render(<StudioQuestionCard entry={entry} />);
  const view = draw();
  return {
    calls,
    user: userEvent.setup(),
    container: view.container,
    unmount: view.unmount,
    draw,
  };
};

const button = (name: string) => screen.getByRole("button", { name });

describe("the card of a message an agent wants to send", () => {
  it("shows where it goes, who reads it and the message as it will look", async () => {
    const { container } = await openCard(sendOf());
    expect(screen.getByText("Waiting for your reply")).toBeTruthy();
    expect(screen.getByText("6 members")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Send this to # launch as you?" })).toBeTruthy();
    // Drawn as the message it becomes, not as its Markdown.
    expect(screen.getByText("Friday").tagName).toBe("STRONG");
    expect(container.querySelector("[data-sent-by-agent]")?.textContent).toBe(
      "Sent by Claude Code",
    );
    expect(container.innerHTML).not.toMatch(/border-l-/);
    expect(screen.getAllByRole("button").map(({ textContent }) => textContent)).toEqual([
      "Send",
      "Edit",
      "Decline",
    ]);
    expect(button("Decline").className).toBe(button("Edit").className);
  });

  it.each<[string, Partial<StudioWorkspaceSend>, ReadonlyArray<string>]>([
    [
      "people of another company",
      {
        place: { ...launch, name: "partners", isExternal: true, companies: ["Northwind"] },
        reasons: [{ kind: "external" }],
      },
      ["6 members and Northwind", "People at Northwind will see this."],
    ],
    [
      "everyone in the channel",
      { text: "<!channel> we ship", reasons: [{ kind: "everyone" }] },
      ["@channel", "This notifies everyone in the channel."],
    ],
    [
      "what was read in a private channel",
      {
        reasons: [
          { kind: "private_read", place: "channel", label: "# eng-leads", isThroughThread: false },
        ],
      },
      ["It read # eng-leads, a private channel, in this thread."],
    ],
    [
      "what was read in a direct message",
      {
        reasons: [
          { kind: "private_read", place: "dm", label: "DM with Priya", isThroughThread: false },
        ],
      },
      ["It read your DM with Priya in this thread."],
    ],
    [
      "what was read in an item of their own",
      {
        reasons: [{ kind: "private_read", place: "doc", label: "Budget", isThroughThread: false }],
      },
      ["It read Budget, in your Personal, in this thread."],
    ],
    [
      "what was read in their own notes",
      {
        reasons: [{ kind: "private_read", place: "dm", label: "notes", isThroughThread: false }],
      },
      ["It read your notes in this thread."],
    ],
    [
      "a channel linked to Slack",
      { place: { ...launch, slackChannel: "launch" } },
      ["6 members, and # launch in Slack"],
    ],
    ["a direct message", { place: priya }, ["Direct message", "Send this to Priya Raman as you?"]],
    [
      "a reply",
      { place: { ...launch, replyTo: { messageId: "m0", author: "Priya" } } },
      ["Reply to Priya in # launch as you?"],
    ],
    [
      "a reply that also shows in the channel",
      {
        place: { ...launch, replyTo: { messageId: "m0", author: "Priya" }, alsoInChannel: true },
      },
      ["This reply also shows in the channel."],
    ],
  ])("says so for %s", async (_what, more, texts) => {
    await openCard(sendOf(more));
    for (const text of texts) expect(screen.getByText(text)).toBeTruthy();
  });

  it("sends or declines exactly the message it shows", async () => {
    const { calls, user } = await openCard(sendOf());
    await user.click(button("Send"));
    expect(calls).toEqual([
      {
        sendId: "s1",
        action: { kind: "send", text: "We ship on **Friday**." },
        expectedScope: scope,
      },
    ]);
    // Off until main says what became of it.
    expect(button("Sending…").hasAttribute("disabled")).toBe(true);
    expect(button("Decline").hasAttribute("disabled")).toBe(true);
    cleanup();
    resetQuestionAnsweringForTests();
    const second = await openCard(sendOf());
    await second.user.click(button("Decline"));
    expect(second.calls.map(({ action }) => action)).toEqual([{ kind: "decline" }]);
  });

  it("lets the person change it, under the same agent's name, and keeps that when they leave", async () => {
    const { calls, user, unmount, draw } = await openCard(sendOf({ text: "Soon" }));
    await user.click(button("Edit"));
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(box.value).toBe("Soon");
    expect(document.activeElement).toBe(box);
    expect(screen.getByText(/It will still say/).textContent).toBe(
      "It will still say “Sent by Claude Code”.",
    );
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    await user.clear(box);
    expect(button("Send").hasAttribute("disabled")).toBe(true);
    await user.type(box, "On Friday");
    unmount();
    draw();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe(
      "On Friday",
    );
    await user.click(button("Send"));
    expect(calls.map(({ action }) => action)).toEqual([{ kind: "send", text: "On Friday" }]);
  });

  it("still says who reads it and that it may have been sent, while the person changes it", async () => {
    const partners = { ...launch, isExternal: true, companies: ["Northwind"] };
    const { user } = await openCard(sendOf({ place: partners, isUnsure: true }));
    await user.click(button("Edit"));
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
    expect(screen.getByText("6 members and Northwind")).toBeTruthy();
    expect(screen.getByText(/it may have been sent/)).toBeTruthy();
  });

  it("goes back to the agent's own text on Cancel", async () => {
    const { calls, user } = await openCard(sendOf({ text: "Soon" }));
    await user.click(button("Edit"));
    await user.type(screen.getByRole("textbox", { name: "Message" }), " enough");
    await user.click(button("Cancel"));
    expect(document.activeElement).toBe(button("Edit"));
    await user.click(button("Send"));
    expect(calls.map(({ action }) => action)).toEqual([{ kind: "send", text: "Soon" }]);
  });

  it("edits a mention by the person's name and sends it as a mention", async () => {
    studioPlaces.setState({
      places: [{ target: { kind: "person", id: "priya" }, title: "Priya Raman", detail: "Person" }],
    });
    const { calls, user } = await openCard(sendOf({ text: "Ask <@priya>" }));
    expect(screen.getByText("Priya Raman", { exact: false })).toBeTruthy();
    await user.click(button("Edit"));
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(box.value).toBe("Ask @Priya Raman");
    await user.type(box, " today");
    await user.click(button("Send"));
    expect(calls.map(({ action }) => action)).toEqual([
      { kind: "send", text: "Ask <@priya> today" },
    ]);
  });

  it("says why it was not sent, and can be pressed again", async () => {
    const { user } = await openCard(sendOf({ isUnsure: true }), {
      answer: () =>
        Promise.resolve({ ok: false, error: "invalid_state", message: "Zeke is offline." }),
    });
    expect(screen.getByText(/it may have been sent/)).toBeTruthy();
    await user.click(button("Send"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Zeke is offline."));
    expect(button("Send").hasAttribute("disabled")).toBe(false);
  });

  it("opens a link of the message through the app, never as a page of its own", async () => {
    const link = "https://zeke.test/workspaces/w/docs/d";
    const { user } = await openCard(sendOf({ text: `[Launch plan](${link})` }));
    const opened = vi.spyOn(window.zeke, "openMessageLink");
    await user.click(screen.getByRole("link", { name: "Launch plan" }));
    expect(opened).toHaveBeenCalledWith(link);
  });

  it("turns into one line once main tells what became of it", async () => {
    await openCard(sendOf());
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        ...scope,
        stream: studioChatStream("main"),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "workspace_send_changed",
            chatId: "main",
            send: sendOf({ status: "declined", settledAt: now }),
          },
        ],
      });
    });
    await waitFor(() => expect(screen.getByText("You declined it")).toBeTruthy());
    expect(screen.queryByText("Waiting for your reply")).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it.each([
    ["went_on", "Closed when you went on without answering"],
    ["stopped", "Closed when the thread was stopped"],
  ] as const)("can't be pressed once its question closed (%s)", async (closedBy, words) => {
    const send = sendOf();
    const { container } = await openCard(send, {
      entry: { question: questionOf(send, { state: "cancelled" }), closedBy },
    });
    expect(container.textContent).toBe(`Not sent to # launch${words}`);
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});

describe("what became of a message", () => {
  it("opens the one that was sent, where it was written", async () => {
    const openMessage = vi.fn<(opening: unknown) => void>();
    studioPlaces.setState({ openMessage });
    const place = { ...launch, replyTo: { messageId: "m0", author: "Priya" } };
    render(
      <StudioSendOutcome
        send={sendOf({ status: "sent", place, messageId: "m1", settledAt: now })}
      />,
    );
    const row = screen.getByText(/^Sent to/).closest("div")!;
    expect(row.textContent).toMatch(/^Sent to # launch.+Open$/);
    await userEvent.setup().click(within(row).getByRole("button", { name: /^Open/ }));
    expect(openMessage).toHaveBeenCalledWith({
      target: { channelId: "c-launch", messageId: "m1", parentMessageId: "m0" },
      isConversation: false,
    });
  });

  it.each<[Partial<StudioWorkspaceSend>, string]>([
    [{ status: "declined" }, "Not sent to # launchYou declined it"],
    [
      { status: "failed", failure: "You can’t post there." },
      "Couldn’t send to # launchYou can’t post there",
    ],
    [
      { status: "sending", isAsked: false },
      "May not have been sent to # launchZeke got no answer, so look there before sending it again",
    ],
  ])("says so in one line: %o", (more, words) => {
    const { container } = render(<StudioSendOutcome send={sendOf(more)} />);
    expect(container.textContent).toBe(words);
  });
});

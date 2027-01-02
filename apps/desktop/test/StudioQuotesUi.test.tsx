// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioLibraryFile, StudioScope } from "@zeke/shared";
import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import { studioMentionText } from "@zeke/shared/studioMentions";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { markdownHtml } from "../src/renderer/lib/markdownHtml.ts";
import { clearStudioPlaces, studioPlaces } from "../src/renderer/lib/studioPlaces.ts";
import { clearStudioQuoteBox, studioQuoteBox } from "../src/renderer/lib/studioQuoteBox.ts";
import { resetStudioPassageTriesForTests } from "../src/renderer/lib/studioPassageTries.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { ChannelEntry } from "../src/renderer/lib/useChannels.ts";
import type { StudioChatPage, StudioSendPassageRequest, StudioZekeApi } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";

/** Words of a reply quoted back in Studio's message box, or sent on to a channel. */

installDialogShims();
beforeEach(() => {
  // jsdom lays nothing out, so a range has no place.
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 100, 20);
  Range.prototype.getClientRects = () =>
    Object.assign([new DOMRect(0, 0, 100, 20)], { item: () => null });
});
afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  studioStore.getState().actions.resetForTests();
  clearStudioPlaces();
  clearStudioQuoteBox();
  resetStudioPassageTriesForTests();
  window.localStorage.clear();
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  vi.unstubAllGlobals();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const chatId = "00000000-0000-4000-8000-000000000001";
const then = new Date(Date.now() - 24 * 60 * 60_000).toISOString();

const chatWith = (fields: Partial<StudioChat> = {}): StudioChat => ({
  ...topLevelStudioChatPlace,
  chatId,
  title: "Support",
  titleSource: "user",
  projectId: null,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: makeBaseTarget(),
  createdAt: then,
  updatedAt: then,
  deletedAt: null,
  ...fields,
});

const messageOf = (messageId: string, runId: string, content: string, seq: number) => ({
  messageId,
  chatId,
  runId,
  role: messageId.startsWith("ask") ? ("user" as const) : ("assistant" as const),
  content,
  attachments: [],
  seq,
  finalized: true,
  createdAt: then,
  updatedAt: then,
});
const runOf = (runId: string, userMessageId: string, assistantMessageId: string) => ({
  runId,
  chatId,
  userMessageId,
  assistantMessageId,
  clientRequestId: runId,
  requestHash: runId,
  target: makeBaseTarget(),
  origin: "studio" as const,
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "completed" as const,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: then,
  startedAt: then,
  finishedAt: then,
  suspendedAt: null,
});
const pageWith = (chat: StudioChat, ask = "What came up?"): StudioChatPage => ({
  scope,
  chatId,
  chatRevision: 1,
  chat,
  messages: [
    messageOf("ask-1", "run-1", ask, 0),
    messageOf("reply-1", "run-1", "Nine people asked. **Six** had paid.\n\nNothing else.", 1),
    messageOf("ask-2", "run-2", "Why?", 2),
    messageOf("reply-2", "run-2", "The list starts empty.", 3),
  ],
  runs: [runOf("run-1", "ask-1", "reply-1"), runOf("run-2", "ask-2", "reply-2")],
  approvals: [],
  activities: {},
  handoffReceipts: {},
});

const design: ChannelEntry = {
  id: "00000000-0000-4000-8000-0000000000c1",
  name: "design",
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 28,
  conversation: null,
};

const open = async (
  options: {
    readonly chat?: Partial<StudioChat>;
    readonly ask?: string;
    readonly send?: StudioZekeApi["sendStudioPassage"];
  } = {},
) => {
  const chat = chatWith(options.chat);
  const isSettled = chat.status !== "active";
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      chats: isSettled
        ? []
        : [{ chat, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false }],
      archivedChatCount: isSettled ? 1 : 0,
      capabilities: [],
    },
    studioHandlers: {
      getStudioChatPage: () =>
        Promise.resolve({ ok: true, data: pageWith(chat, options.ask) } as const),
      ...(options.send === undefined ? {} : { sendStudioPassage: options.send }),
    },
  });
  studioPlaces.setState({
    sendSource: {
      viewerId: adaAccount.id,
      channels: [design],
      people: [{ userId: "devon", name: "Devon Brooks" }],
    },
  });
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => studioStore.getState().actions.selectChat(chatId));
  return zeke;
};

const textNodes = (root: Node): Array<Text> => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: Array<Text> = [];
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) found.push(walker.currentNode);
  }
  return found;
};
const replies = () => screen.getAllByRole("article", { name: "Studio response" });
/** Selects from the start of `from` to the end of `to`, as a drag over them does. */
const select = (from: string, to = from, root: Node = document.body) => {
  const nodes = textNodes(root);
  const first = nodes.find(({ data }) => data.includes(from))!;
  const last = nodes.findLast(({ data }) => data.includes(to))!;
  act(() => {
    const range = document.createRange();
    range.setStart(first, first.data.indexOf(from));
    range.setEnd(last, last.data.indexOf(to) + to.length);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
};
const bar = () => screen.queryByRole("toolbar", { name: "Selected words", hidden: true });
const press = (name: string) =>
  act(() => {
    fireEvent.click(within(bar()!).getByRole("button", { name, hidden: true }));
  });
const quote = (from: string, to?: string) => {
  select(from, to);
  press("Quote");
};
const link = (index: number) =>
  studioMentionText({ kind: "thread", id: chatId.replace(/1$/u, String(index)) }, "Plan")!;
const openDialog = () => {
  select("Nothing else.");
  press("Send to channel");
  return screen.getByRole("dialog", { name: "Send to channel" });
};
const texts = () => [
  ...document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label^="Message Studio"]'),
];
const draft = () => studioStore.getState().draftsByChat[chatId] ?? "";

describe("quoting a reply in Studio", () => {
  it("puts each passage where the caret is, with what is written under it", async () => {
    await open();
    const user = userEvent.setup();
    quote("Six", "had paid.");
    expect(document.activeElement).toBe(texts().at(-1));
    await user.keyboard("Who are they?");
    quote("The list starts empty.");
    await user.keyboard("Fix that");
    expect(draft()).toBe(
      "> Six had paid.\n\nWho are they?\n\n> The list starts empty.\n\nFix that",
    );
    expect(texts().map(({ value }) => value)).toEqual(["", "Who are they?", "Fix that"]);
    expect(bar()).toBeNull();
  });

  it("goes between two things already written", async () => {
    await open({ chat: { draftText: "" } });
    const user = userEvent.setup();
    await user.click(texts()[0]!);
    await user.keyboard("Before after");
    texts()[0]!.setSelectionRange(7, 7);
    quote("Nothing else.");
    expect(draft()).toBe("Before \n\n> Nothing else.\n\nafter");
  });

  it("goes under the code block the caret is in", async () => {
    await open({ chat: { draftText: "```\none\ntwo\n```" } });
    const field = texts()[0]!;
    field.focus();
    field.setSelectionRange(7, 7);
    quote("Nothing else.");
    expect(draft()).toBe("```\none\ntwo\n```\n\n> Nothing else.");
  });

  it("never takes the place of words that are still selected in the box", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(texts()[0]!);
    await user.keyboard("Keep this");
    texts()[0]!.setSelectionRange(0, 9);
    quote("Nothing else.");
    expect(draft()).toBe("Keep this\n\n> Nothing else.");
  });

  it("goes between two mentions, and both stay links", async () => {
    await open({ chat: { draftText: `See ${link(2)} and ${link(3)} now` } });
    const field = texts()[0]!;
    field.focus();
    field.setSelectionRange(field.value.indexOf(" and"), field.value.indexOf(" and"));
    quote("Nothing else.");
    expect(draft()).toBe(`See ${link(2)}\n\n> Nothing else.\n\n and ${link(3)} now`);
  });

  it("moves between its texts with the arrows", async () => {
    await open({ chat: { draftText: "Above\n\n> Six had paid.\n\nBelow" } });
    const user = userEvent.setup();
    const [above, below] = texts();
    below!.focus();
    below!.setSelectionRange(0, 0);
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(above);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(below);
  });

  it("removes only the quote, from its × and by Backspace under it", async () => {
    await open();
    const user = userEvent.setup();
    quote("Six", "had paid.");
    await user.keyboard("One");
    quote("Nothing else.");
    await user.keyboard("Two");
    await user.click(screen.getAllByRole("button", { name: "Remove quote" })[1]!);
    expect(draft()).toBe("> Six had paid.\n\nOne\nTwo");
    expect(texts().at(-1)!.selectionStart).toBe(4);
    texts().at(-1)!.setSelectionRange(0, 0);
    await user.keyboard("{Backspace}");
    expect(draft()).toBe("> Six had paid.\n\nOne\nTwo");
    await user.keyboard("{Backspace}");
    expect(draft()).toBe("One\nTwo");
    expect(texts()).toHaveLength(1);
  });

  it("leaves a `>` typed by hand as text while it is typed", async () => {
    await open();
    const user = userEvent.setup();
    await user.click(texts()[0]!);
    await user.keyboard("> mine");
    expect(texts().map(({ value }) => value)).toEqual(["> mine"]);
  });

  it("shows the quotes of a saved draft, and of what was sent, as blocks", async () => {
    await open({ chat: { draftText: "> Six had paid.\n\nWho?" }, ask: "> Old one\n\nAnd this" });
    expect(texts().map(({ value }) => value)).toEqual(["", "Who?"]);
    const blocks = [...document.querySelectorAll<HTMLElement>("[data-studio-quote]")];
    expect(blocks.map((block) => block.textContent)).toEqual(["Old one", "Six had paid."]);
    // The one in the message box can go back to where it was said, and out.
    expect(within(blocks[0]!).queryByRole("button")).toBeNull();
    // Copy message takes what is drawn as Markdown, and the quote is part of the message.
    const copied = document.querySelectorAll("[data-studio-copied] [data-markdown]");
    expect(markdownHtml(copied)).toContain("<blockquote>Old one</blockquote>");
  });

  it("keeps the focus once the message is sent", async () => {
    await open();
    const user = userEvent.setup();
    quote("Nothing else.");
    await user.keyboard("So?");
    act(() => studioStore.getState().actions.setDraft(chatId, ""));
    expect(texts()).toHaveLength(1);
    expect(document.activeElement).toBe(texts()[0]);
    expect(studioQuoteBox.getState().quotes).toEqual([]);
  });
});

describe("the bar over selected words", () => {
  it("is only for words of one reply", async () => {
    await open();
    select("What came up?");
    expect(bar()).toBeNull();
    select("Nothing else.", "The list");
    expect(bar()).toBeNull();
    select("Nine", "asked.");
    expect(bar()).not.toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(bar()).toBeNull();
  });

  it("takes the words of a link to a file, and none of the app's own", async () => {
    await open();
    act(() => {
      studioStore.setState((s) => {
        const page = s.chatPages[chatId]!;
        const messages = page.messages.map((each) =>
          each.messageId === "reply-1"
            ? {
                ...each,
                content: "See [report.xlsx](report.xlsx) first.\n\n```\ncode\n```\n\nEnd.",
              }
            : each,
        );
        const file: StudioLibraryFile = {
          fileId: "f-1",
          sourceChatId: chatId,
          projectId: null,
          sourceChatTitle: null,
          origin: "generated",
          relativePath: "report.xlsx",
          storagePath: "/files/report.xlsx",
          originalPath: null,
          displayName: "report.xlsx",
          mimeType: "application/vnd.ms-excel",
          sizeBytes: 1,
          latestVersionId: null,
          createdAt: then,
          updatedAt: then,
          deletedAt: null,
        };
        return {
          chatPages: { ...s.chatPages, [chatId]: { ...page, messages, libraryFiles: [file] } },
        };
      });
    });
    expect(within(replies()[0]!).getByRole("button", { name: "report.xlsx" })).toBeTruthy();
    quote("See", "End.");
    expect(draft()).toBe("> See report.xlsx first.\n> code\n> End.");
  });

  it("keeps the lines of a passage over two paragraphs", async () => {
    await open();
    quote("Six", "Nothing else.");
    expect(draft()).toBe("> Six had paid.\n> Nothing else.");
  });

  it("offers a quoted passage to be removed once the pointer is on it", async () => {
    await open();
    quote("Nothing else.");
    act(() => {
      fireEvent(
        replies()[0]!,
        new MouseEvent("pointermove", { bubbles: true, clientX: 5, clientY: 5 }),
      );
    });
    await waitFor(() => expect(bar()).not.toBeNull());
    press("Remove quote");
    expect(draft()).toBe("");
  });

  it("offers only to send from a settled thread", async () => {
    await open({ chat: { status: "archived" } });
    select("Nothing else.");
    await waitFor(() => expect(bar()).not.toBeNull());
    expect(
      within(bar()!).getByRole("button", { name: "Send to channel", hidden: true }),
    ).toBeTruthy();
    expect(within(bar()!).queryByRole("button", { name: "Quote", hidden: true })).toBeNull();
  });
});

describe("sending a passage to a channel", () => {
  const sent: StudioPassageSend = {
    id: "s-1",
    chatId,
    sourceMessageId: "reply-1",
    place: { kind: "channel", name: "design", channelId: design.id },
    messageId: "m-9",
    sentAt: then,
  };

  it("sends that passage alone, where the person picks, with their words", async () => {
    const zeke = await open({ send: () => Promise.resolve({ ok: true, data: { send: sent } }) });
    const user = userEvent.setup();
    const dialog = openDialog();
    expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(
      true,
    );
    await user.click(await within(dialog).findByRole("option", { name: /design/u }));
    expect(dialog.textContent).toContain("28 members will see this.");
    await user.type(within(dialog).getByRole("textbox", { name: "Message" }), "Look");
    await user.click(within(dialog).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const calls = zeke.studioCalls.filter(({ name }) => name === "sendStudioPassage");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]).toMatchObject({
      chatId,
      messageId: "reply-1",
      passage: "Nothing else.",
      words: "Look",
      to: { kind: "channel", channelId: design.id },
      placeName: "design",
      expectedScope: scope,
    });
    expect(draft()).toBe("");
  });

  it("stays open when it fails, and tries again as the same message", async () => {
    const ids: Array<string> = [];
    await open({
      send: ({ id }) => {
        ids.push(id);
        return Promise.resolve({
          ok: false,
          error: "invalid_state",
          message: "Couldn’t send it. Try again.",
        });
      },
    });
    const user = userEvent.setup();
    const dialog = openDialog();
    await user.type(within(dialog).getByRole("combobox"), "dev");
    await user.click(await within(dialog).findByRole("option", { name: /Devon/u }));
    const send = within(dialog).getByRole("button", { name: "Send" });
    await user.click(send);
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Try again.");
    await user.click(send);
    await waitFor(() => expect(ids).toHaveLength(2));
    expect(ids[0]).toBe(ids[1]);
  });

  it("sends the very same message again when the first may have arrived, also from a new dialog", async () => {
    const answers: Array<() => void> = [];
    const requests: Array<StudioSendPassageRequest> = [];
    await open({
      send: (request) => {
        requests.push(request);
        return new Promise((resolve) => {
          answers.push(() => resolve({ ok: false, error: "outcome_unknown", message: "" }));
        });
      },
    });
    const user = userEvent.setup();
    const first = openDialog();
    await user.click(await within(first).findByRole("option", { name: /design/u }));
    await user.type(within(first).getByRole("textbox", { name: "Message" }), "Look");
    await user.click(within(first).getByRole("button", { name: "Send" }));
    // Closing it now would hide what becomes of it.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeNull();
    await act(async () => answers[0]!());
    await waitFor(() => expect(first.textContent).toContain("it may have been sent"));
    await user.click(within(first).getByRole("button", { name: "Cancel" }));
    const second = openDialog();
    await user.click(await within(second).findByRole("option", { name: /design/u }));
    const words = within(second).getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect([words.value, words.readOnly]).toEqual(["Look", true]);
    await user.click(within(second).getByRole("button", { name: "Send" }));
    expect(requests.map(({ id }) => id)).toEqual([requests[0]!.id, requests[0]!.id]);
    expect(requests.map(({ mayHaveArrived }) => mayHaveArrived)).toEqual([false, true]);
  });

  it("keeps the message as it was when it is refused, and the first may still arrive", async () => {
    const answers = [
      { ok: false, error: "outcome_unknown", message: "" },
      { ok: false, error: "invalid_state", message: "That channel is archived." },
    ] as const;
    let asked = 0;
    await open({ send: () => Promise.resolve(answers[Math.min(asked++, 1)]!) });
    const user = userEvent.setup();
    const dialog = openDialog();
    await user.click(await within(dialog).findByRole("option", { name: /design/u }));
    await user.click(within(dialog).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(dialog.textContent).toContain("it may have been sent"));
    await user.click(within(dialog).getByRole("button", { name: "Send" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That channel is archived.",
    );
    const words = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(words.readOnly).toBe(true);
  });

  it("says when nothing matches", async () => {
    await open();
    const user = userEvent.setup();
    const dialog = openDialog();
    await user.type(within(dialog).getByRole("combobox"), "custmer");
    expect(dialog.textContent).toContain("No channel or person called “custmer”.");
  });

  it("shows under the reply where it went, and opens it there", async () => {
    await open();
    const openMessage = vi.fn<() => void>();
    act(() => {
      studioPlaces.setState({ openMessage });
      studioStore.setState((s) => ({
        chatPages: { ...s.chatPages, [chatId]: { ...s.chatPages[chatId]!, passageSends: [sent] } },
      }));
    });
    const list = within(replies()[0]!).getByRole("list", { name: "Passages you sent" });
    expect(list.textContent).toContain("Sent to # design");
    fireEvent.click(within(list).getByRole("button", { name: "Open the message in # design" }));
    expect(openMessage).toHaveBeenCalledWith({
      target: { channelId: design.id, messageId: "m-9", parentMessageId: null },
      isConversation: false,
    });
  });
});

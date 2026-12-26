// @vitest-environment jsdom
import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KeptDraft } from "../src/draftsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { layoutMessages } from "../src/renderer/lib/messageGroups.ts";
import {
  accounts,
  boxOf,
  channelsFor,
  compilersId,
  design,
  engineId,
  general,
  holds,
  like,
  linus,
  live,
  members,
  messagesFor,
  oneFileIn,
  openThread,
  plan,
  threadBox,
  updateReady,
  withLinus,
  workspacesFor,
} from "./draftsTestWindow.tsx";
import { adaAccount, graceAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * What is typed in a message box and not sent, in the window: where it is
 * kept, what it is never mixed up with, and what a restart asks.
 */

// Counted, for what a key costs: it runs whenever the message list is drawn.
vi.mock("../src/renderer/lib/messageGroups.ts", async (original) => {
  const real = await original<typeof import("../src/renderer/lib/messageGroups.ts")>();
  return { ...real, layoutMessages: vi.fn<typeof real.layoutMessages>(real.layoutMessages) };
});

installDialogShims();
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const start = (options: Parameters<typeof stubZeke>[0] = {}) =>
  stubZeke({
    view: accounts,
    workspaces: workspacesFor(),
    channels: channelsFor(),
    members,
    live,
    messages: messagesFor(),
    ...options,
  });

const restarts = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.updateCalls.filter(({ name }) => name === "installUpdate").length;

describe("text typed and not sent", () => {
  it("stays with its workspace, also for a channel of the same id in another", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "For the engine");
    const show = (workspaceId: string) =>
      act(() => {
        zeke.pushWorkspaces(workspacesFor(adaAccount.id, workspaceId));
        zeke.pushChannels(channelsFor(undefined, adaAccount.id, workspaceId));
        zeke.pushMessages(messagesFor(undefined, adaAccount.id, workspaceId));
      });
    show(compilersId);
    await holds(() => boxOf("#general"), "");
    show(engineId);
    await holds(() => boxOf("#general"), "For the engine");
    expect(zeke.messageCalls.filter(({ name }) => name === "sendMessage")).toEqual([]);
  });

  it("stays apart in a channel's box and in the box of a thread of it", async () => {
    const zeke = start({
      messages: messagesFor(undefined, undefined, undefined, { thread: openThread }),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "In the channel");
    await user.type(await threadBox(), "In the thread");
    act(() => zeke.pushMessages(messagesFor()));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /^Reply/ })).toBeNull());
    expect((await boxOf("#general")).value).toBe("In the channel");
    act(() =>
      zeke.pushMessages(messagesFor(undefined, undefined, undefined, { thread: openThread })),
    );
    await holds(threadBox, "In the thread");
  });

  it("keeps the people picked in it, so they are still mentioned after switching away and back", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    await like.type(box, "Ask @li");
    await screen.findByRole("listbox");
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("Ask @Linus Torvalds "));
    await user.type(box, "first");
    act(() => zeke.pushChannels(channelsFor(design)));
    await holds(() => boxOf("#design"), "");
    act(() => zeke.pushChannels(channelsFor()));
    const back = await boxOf("#general");
    expect(back.value).toBe("Ask @Linus Torvalds first");
    await user.click(back);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        zeke.messageCalls
          .filter(({ name }) => name === "sendMessage")
          .map((call) => call.arguments[3]),
      ).toEqual([`Ask <@${linus.userId}> first`]),
    );
  });

  it("is never mixed up with the edit of a message already sent", async () => {
    start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    await user.type(box, "A new message");
    await user.hover(document.querySelector(`[data-message-id="${plan.id}"]`)!);
    const bar = await screen.findByRole("toolbar", { name: "Message actions" });
    await user.click(within(bar).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: /Edit message/ }));
    const edit = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Edit message" });
    await user.type(edit, ", edited");
    expect(edit.value).toBe("The plan, edited");
    expect(box.value).toBe("A new message");
    await user.type(box, "!");
    expect(edit.value).toBe("The plan, edited");
    await user.click(
      within(edit.closest("[data-message-edit]")!).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());
    expect((await boxOf("#general")).value).toBe("A new message!");
  });
});

const keptDraft = (
  text: string,
  {
    channelId = design.id,
    minutesAgo = 5,
    ...place
  }: Partial<DraftPlaceFields> & {
    readonly minutesAgo?: number;
  } = {},
): KeptDraft => ({
  box: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId,
    parentMessageId: null,
    ...place,
  },
  draftId: crypto.randomUUID(),
  text,
  picked: [],
  changedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});
const generalBox = keptDraft("", { channelId: general.id }).box;
const draftsRow = () => screen.queryByRole("button", { name: /^Drafts/ });
const listed = async () =>
  within(await screen.findByRole("list", { name: "Drafts" }))
    .getAllByRole("listitem")
    .map((row) => row.textContent);

describe("a box with a draft", () => {
  it("shows what is on this computer's disk as the app opens, and after a message is sent stays empty", async () => {
    const zeke = start({ drafts: [keptDraft("From yesterday", { channelId: general.id })] });
    const user = userEvent.setup();
    render(<App />);
    await holds(() => boxOf("#general"), "From yesterday");
    await user.type(await boxOf("#general"), ", and today{Enter}");
    await holds(() => boxOf("#general"), "");
    // News of it that is older than the send, and another channel in between.
    act(() => zeke.pushChannels(channelsFor(design)));
    await holds(() => boxOf("#design"), "");
    act(() => zeke.pushChannels(channelsFor()));
    await holds(() => boxOf("#general"), "");
    expect(draftsRow()).toBeNull();
  });

  it("keeps a message that was not queued, and what was typed after it", async () => {
    const zeke = start({ sendOutcome: "queue-full" });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "Not taken{Enter}");
    await holds(() => boxOf("#general"), "Not taken");
    await waitFor(() => expect(zeke.drafts.keptCalls.at(-1)?.text).toBe("Not taken"));
  });

  it("is not changed by another device while someone types in it, and is once they left", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    await user.type(box, "Writing this");
    act(() =>
      zeke.drafts.pushDrafts(generalBox, {
        draftId: crypto.randomUUID(),
        text: "From the phone",
        picked: [],
        changedAt: new Date().toISOString(),
      }),
    );
    expect(box.value).toBe("Writing this");
    await user.type(box, " now");
    expect(box.value).toBe("Writing this now");
    // Left, the box's own words were told last, and win.
    act(() => zeke.pushChannels(channelsFor(design)));
    await holds(() => boxOf("#design"), "");
    expect(zeke.drafts.keptCalls.at(-1)).toMatchObject({ text: "Writing this now", isLeft: true });
    act(() =>
      zeke.drafts.pushDrafts(generalBox, {
        draftId: crypto.randomUUID(),
        text: "Later, from the phone",
        picked: [],
        changedAt: new Date().toISOString(),
      }),
    );
    act(() => zeke.pushChannels(channelsFor()));
    await holds(() => boxOf("#general"), "Later, from the phone");
  });

  it("stays empty when its draft was sent from another device just after the last key here", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "Sent from the phone");
    await waitFor(() => expect(zeke.drafts.keptCalls).toHaveLength(1));
    act(() => zeke.drafts.pushDrafts(generalBox, null));
    act(() => zeke.pushChannels(channelsFor(design)));
    await holds(() => boxOf("#design"), "");
    act(() => zeke.pushChannels(channelsFor()));
    await holds(() => boxOf("#general"), "");
    expect(zeke.drafts.keptCalls).toHaveLength(1);
  });

  it("empties on screen when its draft was sent from another device", async () => {
    const zeke = start({ drafts: [keptDraft("Half", { channelId: general.id })] });
    render(<App />);
    await holds(() => boxOf("#general"), "Half");
    act(() => zeke.drafts.pushDrafts(generalBox, null));
    await holds(() => boxOf("#general"), "");
    expect(zeke.drafts.keptCalls).toEqual([]);
  });

  it("goes with its account: another account's box of the same channel stays empty", async () => {
    const zeke = start({ drafts: [keptDraft("Ada's", { channelId: general.id })] });
    render(<App />);
    await holds(() => boxOf("#general"), "Ada's");
    act(() => {
      zeke.pushWorkspaces(workspacesFor(graceAccount.id));
      zeke.pushChannels(channelsFor(undefined, graceAccount.id));
      zeke.pushMessages(messagesFor(undefined, graceAccount.id));
    });
    await holds(() => boxOf("#general"), "");
    expect(draftsRow()).toBeNull();
  });

  it("draws no message again and calls nothing at a key", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    await user.type(box, "W");
    await waitFor(() => expect(zeke.drafts.keptCalls).toHaveLength(1));
    const drawn = vi.mocked(layoutMessages).mock.calls.length;
    expect(drawn).toBeGreaterThan(0);
    await like.type(box, "ithout a pause");
    expect(box.value).toBe("Without a pause");
    expect(zeke.drafts.keptCalls).toHaveLength(1);
    await waitFor(() => expect(zeke.drafts.keptCalls).toHaveLength(2));
    expect(zeke.drafts.keptCalls[1]?.text).toBe("Without a pause");
    expect(vi.mocked(layoutMessages).mock.calls).toHaveLength(drawn);
  });
});

describe("a message and the draft it was", () => {
  it("names the draft of the words on screen, also behind the question about @channel", async () => {
    const zeke = start({
      channels: channelsFor(undefined, undefined, undefined, {
        channels: [{ ...general, memberCount: 12 }],
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "@channel lunch?");
    await waitFor(() => expect(zeke.drafts.keptCalls).toHaveLength(1));
    const [mine] = zeke.drafts.keptCalls;
    await user.keyboard("{Enter}");
    const question = await screen.findByRole("alertdialog");
    act(() =>
      zeke.drafts.pushDrafts(generalBox, {
        draftId: crypto.randomUUID(),
        text: "Begun on the phone",
        picked: [],
        changedAt: new Date().toISOString(),
      }),
    );
    await user.click(within(question).getByRole("button", { name: "Send anyway" }));
    await waitFor(() => expect(zeke.sentDraftIds).toEqual([mine?.draftId]));
    expect(zeke.messageCalls.find(({ name }) => name === "sendMessage")?.arguments[3]).toContain(
      "lunch?",
    );
  });

  it("is on the disk before a message with files leaves the box", async () => {
    const zeke = start({ attachments: oneFileIn(general.id) });
    const user = userEvent.setup();
    render(<App />);
    await like.type(await boxOf("#general"), "The numbers");
    expect(zeke.drafts.keptCalls).toEqual([]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(zeke.sentDraftIds).toHaveLength(1));
    expect(zeke.drafts.keptCalls).toMatchObject([
      { text: "The numbers", draftId: zeke.sentDraftIds[0] },
    ]);
  });

  it("names it with files too", async () => {
    const zeke = start({ attachments: oneFileIn(general.id) });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "The numbers{Enter}");
    await waitFor(() => expect(zeke.sentDraftIds).toHaveLength(1));
    expect(zeke.sentDraftIds[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("mentions only who was picked: a name typed by hand stays words after a restart", async () => {
    const [byHand, picked] = [
      keptDraft("Ask @Linus Torvalds", { channelId: general.id }),
      { ...keptDraft("Ask @Linus Torvalds"), picked: [linus] },
    ];
    const zeke = start({ drafts: [byHand, picked] });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "{Enter}");
    act(() => {
      zeke.pushChannels(channelsFor(design));
      zeke.pushMessages(messagesFor(design));
    });
    await holds(() => boxOf("#design"), "Ask @Linus Torvalds");
    await user.type(await boxOf("#design"), "{Enter}");
    await waitFor(() =>
      expect(
        zeke.messageCalls
          .filter(({ name }) => name === "sendMessage")
          .map((call) => call.arguments[3]),
      ).toEqual(["Ask @Linus Torvalds", `Ask <@${linus.userId}>`]),
    );
    expect(zeke.sentDraftIds).toEqual([byHand.draftId, picked.draftId]);
  });
});

describe("Drafts in Home", () => {
  const some = [
    keptDraft("Pricing page\n\nlooks  good", { minutesAgo: 5 }),
    keptDraft("Thanks! Can you also", {
      channelId: withLinus.id,
      parentMessageId: "m-old",
      minutesAgo: 90,
    }),
    keptDraft("In a channel left", { channelId: "c-left" }),
    keptDraft("In another workspace", { workspaceId: compilersId }),
    keptDraft("Of another account", { accountId: graceAccount.id }),
  ];

  it("is there only while there are some, with its number, above Saved", async () => {
    const zeke = start();
    const user = userEvent.setup();
    render(<App />);
    const box = await boxOf("#general");
    expect(draftsRow()).toBeNull();
    // Nothing moves in the sidebar while a message is being written.
    await user.type(box, "Begun");
    await waitFor(() => expect(zeke.drafts.keptCalls).not.toHaveLength(0));
    expect(draftsRow()).toBeNull();
    act(() => zeke.pushChannels(channelsFor(design)));
    const row = await screen.findByRole("button", { name: "Drafts, 1" });
    const saved = screen.getByRole("button", { name: /^Saved/ });
    expect(row.compareDocumentPosition(saved)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    act(() => zeke.drafts.pushDrafts(generalBox, null));
    await waitFor(() => expect(draftsRow()).toBeNull());
  });

  it("lists this workspace's, newest first: where, when and the words on one line", async () => {
    start({ drafts: some, attachments: oneFileIn(design.id) });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Drafts, 2" }));
    screen.getByRole("heading", { name: "Drafts" });
    screen.getByText("Only you can see this");
    expect(await listed()).toEqual([
      "#design · 5 minutes ago · 1 filePricing page looks good",
      "LLinus Torvalds · reply in a thread · 1 hour agoThanks! Can you also",
    ]);
    expect(draftsRow()?.getAttribute("aria-current")).toBe("page");
  });

  it("says nothing of files that are gone after a restart", async () => {
    start({ drafts: some.slice(0, 1) });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Drafts, 1" }));
    expect(await listed()).toEqual(["#design · 5 minutes agoPricing page looks good"]);
  });

  it("opens the chat with the words in the box and the caret after them", async () => {
    const zeke = start({ drafts: some });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Drafts, 2" }));
    await user.click(await screen.findByRole("button", { name: /minutes ago.*Pricing page/ }));
    await waitFor(() => expect(zeke.drafts.openedDrafts).toEqual([some[0]?.box]));
    act(() => {
      zeke.pushChannels(channelsFor(design));
      zeke.pushMessages(messagesFor(design));
    });
    const box = await boxOf("#design");
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.value).toBe("Pricing page\n\nlooks  good");
    expect([box.selectionStart, box.selectionEnd]).toEqual([box.value.length, box.value.length]);
  });

  it("opens the thread of a thread's draft, its box focused, not the channel's", async () => {
    const zeke = start({
      drafts: [keptDraft("A reply", { channelId: general.id, parentMessageId: plan.id })],
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Drafts, 1" }));
    await user.click(await screen.findByRole("button", { name: /reply in a thread/ }));
    await waitFor(() => expect(zeke.drafts.openedDrafts).toHaveLength(1));
    act(() =>
      zeke.pushMessages(messagesFor(undefined, undefined, undefined, { thread: openThread })),
    );
    await holds(threadBox, "A reply");
    const box = await threadBox();
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe("A reply".length);
  });

  it("deletes at once with the bin, files too, and the focus goes to the next", async () => {
    const zeke = start({ drafts: some, attachments: oneFileIn(design.id) });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Drafts, 2" }));
    await user.click(await screen.findByRole("button", { name: /^Delete the draft in #design: / }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.drafts.deletedDrafts).toEqual([
      { box: some[0]?.box, draftId: some[0]?.draftId, text: some[0]?.text },
    ]);
    await waitFor(() =>
      expect(zeke.attachmentCalls.map(({ name }) => name)).toEqual(["removeAttachment"]),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /^Linus Torvalds.*Thanks/ }),
      ),
    );
    await user.click(screen.getByRole("button", { name: /^Delete the draft in Linus Torvalds: / }));
    await screen.findByText("No drafts");
    expect(draftsRow()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Drafts" }));
  });
});

const press = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole("button", { name: "Restart to update" }));

it("keeps the files of a draft that reads otherwise by the time its bin is pressed", async () => {
  const row = keptDraft("On the row");
  const zeke = start({ drafts: [row], attachments: oneFileIn(design.id) });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "Drafts, 1" }));
  const bin = await screen.findByRole("button", {
    name: "Delete the draft in #design: On the row",
  });
  // Changed on another device, and the window has not heard.
  zeke.drafts.keptDrafts.set(draftKeyOf(row.box), { ...row, text: "Newer words" });
  await user.click(bin);
  await screen.findByRole("button", { name: "Delete the draft in #design: Newer words" });
  expect(zeke.drafts.deletedDrafts).toHaveLength(1);
  expect(zeke.attachmentCalls).toEqual([]);
});

it("names each bin apart, also of two threads of one channel", async () => {
  const drafts = ["First", "Second"].map((text) =>
    keptDraft(text, { channelId: general.id, parentMessageId: `m-${text}` }),
  );
  start({ drafts });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "Drafts, 2" }));
  await screen.findByRole("list", { name: "Drafts" });
  const bins = screen.getAllByRole("button", { name: /^Delete the draft/ });
  expect(new Set(bins.map((bin) => bin.getAttribute("aria-label")))).toEqual(
    new Set(["Delete the draft in #general: First", "Delete the draft in #general: Second"]),
  );
});

it("shows no box to type in before the drafts were read", async () => {
  const zeke = start({ drafts: [keptDraft("From yesterday", { channelId: general.id })] });
  const all = await window.zeke.getDrafts();
  const read = Promise.withResolvers<void>();
  window.zeke.getDrafts = () => read.promise.then(() => all);
  render(<App />);
  await screen.findByText("The plan");
  expect(screen.queryByRole("textbox", { name: "Message #general" })).toBeNull();
  await act(async () => {
    read.resolve();
    await read.promise;
  });
  await holds(() => boxOf("#general"), "From yesterday");
  expect(zeke.drafts.keptCalls).toEqual([]);
});

describe("Restart to update", () => {
  it("restarts at once with text typed: it is told first, and is there after", async () => {
    const zeke = start({ updates: updateReady });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "Not sent");
    await press(user);
    await waitFor(() => expect(restarts(zeke)).toBe(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.drafts.keptCalls.at(-1)?.text).toBe("Not sent");
  });

  it("asks first with text the disk did not take", async () => {
    const zeke = start({
      updates: updateReady,
      answerKeep: ({ draftId }) => Promise.resolve({ onDisk: false, draftId }),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await boxOf("#general"), "On no disk");
    await press(user);
    const question = await screen.findByRole("alertdialog", { name: "Restart to update?" });
    within(question).getByText("Text you have typed but not sent will be lost.");
    expect(restarts(zeke)).toBe(0);
    await user.click(within(question).getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(restarts(zeke)).toBe(1));
  });

  it("asks first with files attached, which a restart loses", async () => {
    const zeke = start({ updates: updateReady, attachments: oneFileIn(design.id) });
    const user = userEvent.setup();
    render(<App />);
    await boxOf("#general");
    await press(user);
    const question = await screen.findByRole("alertdialog", { name: "Restart to update?" });
    within(question).getByText("Files you have attached but not sent will be lost.");
    await user.click(within(question).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(restarts(zeke)).toBe(0);
  });
});

it("tells of the words just typed when Zeke is about to close", async () => {
  const zeke = start();
  const user = userEvent.setup();
  render(<App />);
  await user.type(await boxOf("#general"), "Just typed");
  await act(async () => {
    await zeke.askToSaveStudioEdits();
  });
  expect(zeke.drafts.keptCalls.at(-1)).toMatchObject({ text: "Just typed", isLeft: true });
});

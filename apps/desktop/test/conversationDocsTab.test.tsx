// @vitest-environment jsdom
import type { ChannelsViewEncoded, MessagesViewEncoded, RevealMessageView } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  conversationDocsOf,
  docsForChannel,
  docsForDirectMessage,
  docsForNotesSpace,
  docsTabPlaceOf,
  notesAudience,
} from "../src/renderer/lib/conversationDocs.ts";
import {
  channelsView,
  engineDocs,
  engineId,
  general,
  installEditorShims,
  launch,
  oneAccount,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaAccount, emptyMessages, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type ChannelEncoded = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

type Person = NonNullable<ChannelEncoded["conversation"]>["people"][number];

const person = (userId: string, name: string): Person => ({
  userId,
  name,
  isYou: userId === adaAccount.id,
  isInWorkspace: true,
});
const ada = person(adaAccount.id, "Ada Lovelace");
const priya = person("u-priya", "Priya Raman");
const jonah = person("u-jonah", "Jonah Park");

const conversation = (
  id: string,
  people: ReadonlyArray<Person>,
  isNotes = false,
): ChannelEncoded => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: people.length,
  conversation: { people: [...people], isNotes, lastEntryAt: null },
});

const notes = conversation("d-notes", [ada], true);
const withPriya = conversation("d-priya", [ada, priya]);
const group = conversation("d-group", [ada, priya, jonah]);

const day = (date: number) => `2026-12-${String(date).padStart(2, "0")}T10:00:00.000Z`;

/** A doc of Priya's shared with Ada and #launch. */
const priyasDoc = fakeDoc("d-pricing", "Pricing page copy", {
  ownerId: priya.userId,
  ownerName: priya.name,
  isOwner: false,
  isShared: true,
  role: "edit",
  editedAt: day(4),
  sharedChannelIds: [launch.id],
  sharedChannels: [{ channelId: launch.id, name: "launch", role: "comment" }],
  sharedPeople: [{ userId: ada.userId, name: ada.name, role: "edit" }],
});
/** Ada's own doc shared with Priya and #launch. */
const board = fakeDoc("d-board", "January board update", {
  isShared: true,
  editedAt: day(10),
  sharedChannelIds: [launch.id],
  sharedChannels: [{ channelId: launch.id, name: "launch", role: "view" }],
  sharedPeople: [{ userId: priya.userId, name: priya.name, role: "edit" }],
});
/** Ada's own doc shared only with Jonah. */
const hiring = fakeDoc("d-hiring", "Hiring plan", {
  isShared: true,
  editedAt: day(3),
  sharedPeople: [{ userId: jonah.userId, name: jonah.name, role: "view" }],
});
const mine = fakeDoc("d-mine", "My notes", { editedAt: day(9) });
/** Jonah's doc that reaches Ada only through #launch. */
const jonahsDoc = fakeDoc("d-jonah", "Launch checklist", {
  ownerId: jonah.userId,
  ownerName: jonah.name,
  isOwner: false,
  isShared: true,
  role: "edit",
  editedAt: day(8),
  sharedChannelIds: [launch.id],
  sharedChannels: [{ channelId: launch.id, name: "launch", role: "edit" }],
});
const all = [hiring, priyasDoc, board, mine, jonahsDoc];

const titles = (rows: ReadonlyArray<{ readonly doc: { readonly title: string } }>) =>
  rows.map((row) => row.doc.title);

describe("what a Docs tab lists", () => {
  it("lists a channel's docs, newest change first, with the channel's own role", () => {
    const rows = docsForChannel(all, launch.id);
    expect(titles(rows)).toEqual(["January board update", "Launch checklist", "Pricing page copy"]);
    // Ada edits Priya's doc herself; the channel only comments.
    expect(rows.map((row) => row.audience)).toEqual([
      "#launch can view",
      "#launch can edit",
      "#launch can comment",
    ]);
  });

  it("lists in a one-to-one only what the two shared with each other directly", () => {
    const rows = docsForDirectMessage(all, ada.userId, priya);
    expect(titles(rows)).toEqual(["January board update", "Pricing page copy"]);
    expect(rows.map((row) => row.audience)).toEqual(["Priya Raman can edit", "You can edit"]);
    // Jonah's doc reaches Ada only through #launch: not in their one-to-one.
    expect(titles(docsForDirectMessage(all, ada.userId, jonah))).toEqual(["Hiring plan"]);
  });

  it("lists in the notes only the docs Ada made, Private then Shared", () => {
    const { privateRows, sharedRows } = docsForNotesSpace(all);
    expect(privateRows.map((row) => [row.doc.title, row.audience])).toEqual([
      ["My notes", "Only you"],
    ]);
    expect(sharedRows.map((row) => [row.doc.title, row.audience])).toEqual([
      ["January board update", "Priya, #launch"],
      ["Hiring plan", "Jonah"],
    ]);
  });

  it("names a long audience in a few words", () => {
    const people = ["Priya Raman", "Jonah Park", "Grace Hopper"].map((name, at) => ({
      userId: `u-${at}`,
      name,
      role: "view" as const,
    }));
    expect(notesAudience(fakeDoc("d", "d", { isShared: true, sharedPeople: people }))).toBe(
      "Priya, Jonah, Grace",
    );
    expect(
      notesAudience(
        fakeDoc("d", "d", {
          isShared: true,
          sharedPeople: people,
          sharedChannels: [{ channelId: launch.id, name: "launch", role: "view" }],
        }),
      ),
    ).toBe("Priya, Jonah and 2 others");
  });

  it("gives a channel or one-to-one a tab once something is shared there, the notes always", () => {
    const place = (channel: ChannelEncoded) => docsTabPlaceOf(channel, ada.userId);
    expect(conversationDocsOf(place(launch), all, ada.userId)?.count).toBe(3);
    expect(conversationDocsOf(place(general), all, ada.userId)).toBeNull();
    expect(conversationDocsOf(place(withPriya), all, ada.userId)?.count).toBe(2);
    expect(place(group)).toBeNull();
    expect(conversationDocsOf(place(notes), [], ada.userId)?.count).toBe(0);
    // "Share a doc" offers Ada's own docs not yet shared with the channel.
    const launchDocs = conversationDocsOf(place(launch), all, ada.userId);
    expect(launchDocs?.kind === "channel" ? launchDocs.shareable.map((doc) => doc.id) : []).toEqual(
      [hiring.id, mine.id],
    );
  });
});

const showChannel = (channels: ReadonlyArray<ChannelEncoded>, selectedChannelId: string) => {
  const view = channelsView(channels);
  return view.workspace === null
    ? view
    : { ...view, workspace: { ...view.workspace, selectedChannelId } };
};

describe("the Docs tab on a channel's page", () => {
  it("shows Messages and Docs, lists the docs, and does not mark the channel read", async () => {
    const zeke = stubZeke({
      selectsListedChannels: true,
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, launch], launch.id),
      docs: engineDocs(all),
    });
    const user = userEvent.setup();
    render(<App />);
    const tabs = await screen.findByRole("tablist");
    const docsTab = within(tabs).getByRole("tab", { name: "Docs (3)" });
    expect(within(tabs).getByRole("tab", { name: "Messages" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("channel"));

    await user.click(docsTab);
    expect(docsTab.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("other"));
    const panel = screen.getByRole("tabpanel", { name: "Docs" });
    expect(within(panel).getByText("3 docs shared with this channel")).toBeTruthy();
    const rows = within(panel).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("January board update"),
      expect.stringContaining("Launch checklist"),
      expect.stringContaining("Pricing page copy"),
    ]);
    expect(rows[1]?.textContent).toContain("Shared by Jonah Park");
    expect(rows[1]?.textContent).toContain("#launch can edit");
    expect(within(panel).getByRole("button", { name: "Share a doc" })).toBeTruthy();

    // Another channel starts on Messages, with no tab when nothing is shared there.
    await user.click(screen.getByRole("button", { name: "general" }));
    await waitFor(() => expect(screen.queryByRole("tablist")).toBeNull());
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("channel"));
  });

  it("shares one of Ada's docs with the channel from Share a doc", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, launch], launch.id),
      docs: engineDocs(all),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("tab", { name: "Docs (3)" }));
    await user.click(screen.getByRole("button", { name: "Share a doc" }));
    const popover = await screen.findByRole("dialog", { name: "Share with #launch" });
    await user.click(within(popover).getByRole("button", { name: "Hiring plan" }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "shareDoc")?.args).toEqual([
        adaAccount.id,
        "w-engine",
        hiring.id,
        { kind: "channel", channelId: launch.id },
        "view",
      ]),
    );
  });
});

type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

const launchMessage = (sequence: number): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: { userId: priya.userId, name: priya.name },
  isOwn: false,
  text: `Launch note ${sequence}`,
  sentAt: day(sequence),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
});

/** #launch's messages, loaded, with a message to bring into view or none. */
const launchMessages = (reveal?: RevealMessageView): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: launch.id,
    status: "loaded",
    messages: [1, 2, 3].map(launchMessage),
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: null,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
    ...(reveal === undefined ? {} : { reveal }),
  },
  notice: null,
});

describe("a message brought into view from the Docs tab", () => {
  it("shows Messages for each new ask, and Docs can be picked again after", async () => {
    // jsdom lays nothing out: the list counts as drawn once it has a height.
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    const scrolledTo: Array<string | undefined> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, launch], launch.id),
      docs: engineDocs(all),
      messages: launchMessages(),
    });
    const user = userEvent.setup();
    render(<App />);
    const docsTab = await screen.findByRole("tab", { name: "Docs (3)" });
    const messagesTab = screen.getByRole("tab", { name: "Messages" });
    const handled = () =>
      zeke.messageCalls
        .filter((call) => call.name === "revealHandled")
        .map((call) => call.arguments.at(-1));

    // A search result, an Inbox item or a notification in #launch itself.
    await user.click(docsTab);
    expect(screen.getByRole("tabpanel", { name: "Docs" })).toBeTruthy();
    act(() => zeke.pushMessages(launchMessages({ messageId: "m-2", id: 1 })));
    await waitFor(() => expect(messagesTab.getAttribute("aria-selected")).toBe("true"));
    expect(screen.queryByRole("tabpanel", { name: "Docs" })).toBeNull();
    expect(await screen.findByText("Launch note 2")).toBeTruthy();
    await waitFor(() => expect(scrolledTo).toEqual(["m-2"]));
    await waitFor(() => expect(handled()).toEqual([1]));

    // Docs again stays on Docs: the ask that was done does not pull it back.
    await user.click(docsTab);
    expect(docsTab.getAttribute("aria-selected")).toBe("true");
    act(() => zeke.pushMessages(launchMessages()));
    expect(docsTab.getAttribute("aria-selected")).toBe("true");

    // The same message asked for again is a new ask: Messages again.
    act(() => zeke.pushMessages(launchMessages({ messageId: "m-2", id: 2 })));
    await waitFor(() => expect(messagesTab.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(handled()).toEqual([1, 2]));
  });

  it("keeps Docs for a reply's ask, which shows in the thread panel", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, launch], launch.id),
      docs: engineDocs(all),
      messages: launchMessages(),
    });
    const user = userEvent.setup();
    render(<App />);
    const docsTab = await screen.findByRole("tab", { name: "Docs (3)" });
    await user.click(docsTab);
    act(() =>
      zeke.pushMessages(launchMessages({ messageId: "r-1", threadParentId: "m-1", id: 3 })),
    );
    expect(docsTab.getAttribute("aria-selected")).toBe("true");
  });
});

describe("the notes' Docs tab", () => {
  it("lists every doc Ada made, Private then Shared, and offers New doc", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, notes], notes.id),
      docs: engineDocs(all),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("tab", { name: "Docs (3)" }));
    const panel = screen.getByRole("tabpanel", { name: "Docs" });
    expect(within(panel).getByText("Every doc you made, private and shared")).toBeTruthy();
    expect(
      within(panel)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Private", "Shared"]);
    const rows = within(panel).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^My notes.*Only you$/),
      expect.stringMatching(/^January board update.*Priya, #launch$/),
      expect.stringMatching(/^Hiring plan.*Jonah$/),
    ]);
    await user.click(within(panel).getByRole("button", { name: "New doc" }));
    await waitFor(() => expect(zeke.docCalls.some((call) => call.name === "createDoc")).toBe(true));
  });

  it("says why New doc failed, and clears it on the next try", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, notes], notes.id),
      docs: engineDocs(all),
    });
    const failing = vi
      .spyOn(window.zeke, "createDoc")
      .mockResolvedValue({ status: "error", message: "Zeke could not reach the server." });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("tab", { name: "Docs (3)" }));
    const panel = screen.getByRole("tabpanel", { name: "Docs" });
    await user.click(within(panel).getByRole("button", { name: "New doc" }));
    expect((await within(panel).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    // Still the notes' Docs tab, not Docs.
    expect(screen.getByRole("tab", { name: "Docs (3)" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    // Back to Messages and Docs again: the line went with the tab.
    await user.click(screen.getByRole("tab", { name: "Messages" }));
    await user.click(screen.getByRole("tab", { name: "Docs (3)" }));
    expect(within(screen.getByRole("tabpanel", { name: "Docs" })).queryByRole("alert")).toBeNull();

    // A try that works clears the line and opens the new doc in Docs.
    await user.click(screen.getByRole("button", { name: "New doc" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    failing.mockRestore();
    await user.click(screen.getByRole("button", { name: "New doc" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(screen.queryByRole("tabpanel", { name: "Docs" })).toBeNull());
  });

  it("shows a calm line when Ada has made no doc", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, notes], notes.id),
      docs: engineDocs([priyasDoc]),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("tab", { name: "Docs" }));
    const panel = screen.getByRole("tabpanel", { name: "Docs" });
    expect(within(panel).getByText("No docs yet.")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "New doc" })).toBeTruthy();
  });
});

describe("a conversation's Docs tab", () => {
  it("shows in a one-to-one with a doc shared directly, never in a group", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, withPriya, group], withPriya.id),
      docs: engineDocs(all),
    });
    const { unmount } = render(<App />);
    await user.click(await screen.findByRole("tab", { name: "Docs (2)" }));
    expect(screen.getByText("2 docs shared with Priya Raman")).toBeTruthy();
    unmount();

    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: showChannel([general, withPriya, group], group.id),
      docs: engineDocs(all),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("tablist")).toBeNull();
  });
});

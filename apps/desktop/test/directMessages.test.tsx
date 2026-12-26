// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MembersViewEncoded,
  MessagesViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMembers,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  openBrowseChannels,
  openMembers,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

const workspacesAs = (role: WorkspaceRole = "member"): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type Candidates = NonNullable<WorkspaceChannels["candidates"]>;

const channel = (id: string, name: string): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
});

const general = channel("c-general", "general");
const design = channel("c-design", "design");

const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const alan = { userId: "u-alan", name: "Alan Turing" };
const linus = { userId: "u-linus", name: "Linus Torvalds" };

/** A conversation of Ada and `others`. */
const conversation = (
  id: string,
  others: ReadonlyArray<{ userId: string; name: string }>,
  left: ReadonlyArray<string> = [],
): ChannelEncoded => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: others.length + 1,
  conversation: {
    people: [ada, ...others].map((person) => ({
      ...person,
      isYou: person.userId === adaAccount.id,
      isInWorkspace: !left.includes(person.userId),
    })),
    isNotes: others.length === 0,
    lastEntryAt: null,
  },
});

const notes = conversation("d-notes", []);
const withGrace = conversation("d-grace", [grace]);
const group = conversation("d-group", [grace, alan]);

/** The channels view, with `selected` on screen. */
const channelsView = (
  selected: ChannelEncoded = general,
  extra: Partial<WorkspaceChannels> = {},
  notice: string | null = null,
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, notes, group, withGrace],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
    ...extra,
  },
  notice,
});

const candidate = (person: { userId: string; name: string }, role: WorkspaceRole = "member") => ({
  ...person,
  email: `${person.userId}@test.invalid`,
  role,
});

const loadedCandidates = (people = [grace, alan, linus]): Candidates => ({
  status: "loaded",
  people: people.map((person) => candidate(person)),
});

const live = (online: ReadonlyArray<string>): LiveViewEncoded => ({
  _tag: "LiveView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: online.map((userId) => ({ userId, presence: "online" as const })),
    othersOffline: false,
    typing: null,
  },
});

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
// The shell mounts once the main process has answered with the accounts.
const findSidebar = () => screen.findByRole("complementary", { name: "Workspace" });
const directMessages = () => within(sidebar()).getByRole("list", { name: "Direct messages" });
const header = () => within(screen.getByRole("main")).getByRole("banner");
/** A button in the page's header, once the page has drawn it. */
const headerButton = (name: string) =>
  waitFor(() => within(header()).getByRole("button", { name }));

/** A person as a channel's people list them. */
const person = (who: { userId: string; name: string }, role: WorkspaceRole, isYou = false) => ({
  ...who,
  email: `${who.userId}@test.invalid`,
  image: null,
  role,
  isYou,
});

/** The words of the buttons in the page's header. */
const headerButtons = () =>
  within(header())
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

/** The calls that added people to a conversation. */
const addCalls = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.channelCalls.filter((call) => call.name === "addConversationPeople");

describe("The sidebar's direct messages", () => {
  it("lists the notes first, then the conversations in order, and keeps them out of the channels", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      live: live([grace.userId]),
    });
    render(<App />);
    const list = await waitFor(directMessages);
    expect(
      within(list)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    ).toEqual([
      // "Ada You" to the eye; the whole name to screen readers.
      "AAdaYouAda Lovelace (you)",
      "GAGrace Hopper, Alan Turing, 3 people",
      "Hide conversation with Grace Hopper, Alan Turing",
      "GGrace Hopper, online",
      "Hide conversation with Grace Hopper",
    ]);
    // The one-to-one shows Grace's presence dot; the group its two avatars and,
    // for screen readers, its count.
    expect(within(list).getByRole("button", { name: "Grace Hopper, online" })).toBeTruthy();
    expect(
      within(list).getByRole("button", { name: "Grace Hopper, Alan Turing, 3 people" }),
    ).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Ada Lovelace (you)" })).toBeTruthy();
    const channels = within(sidebar()).getByRole("list", { name: "Channels" });
    expect(
      within(channels)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["#general", "#design"]);
  });

  it("keeps the focus in the list when hiding the only favorite takes its section too", async () => {
    const favorite = { ...withGrace, isFavorite: true };
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { channels: [general, design, notes, favorite] }),
      answerChannels: {
        hideConversation: channelsView(general, { channels: [general, design, notes] }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const favorites = await within(await findSidebar()).findByRole("region", { name: "Favorites" });
    await user.click(
      within(favorites).getByRole("button", { name: "Hide conversation with Grace Hopper" }),
    );
    await waitFor(() =>
      expect(within(sidebar()).queryByRole("region", { name: "Favorites" })).toBeNull(),
    );
    const pages = within(sidebar()).getByRole("navigation", { name: "Workspace pages" });
    expect(document.activeElement).toBe(within(pages).getByRole("button", { name: "Saved" }));
  });

  it("shows a conversation when it is picked", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      answerChannels: { selectChannel: channelsView(withGrace) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await within(await findSidebar()).findByRole("button", { name: "Grace Hopper" }),
    );
    expect(zeke.channelCalls).toEqual([
      { name: "selectChannel", arguments: [adaAccount.id, engineId, withGrace.id] },
    ]);
    expect(await screen.findByRole("heading", { level: 1, name: "Grace Hopper" })).toBeTruthy();
    expect(
      within(directMessages())
        .getByRole("button", { name: "Grace Hopper" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("keeps conversations out of Browse channels", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, {
        browse: { status: "loaded", channels: [design, withGrace, general] },
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openBrowseChannels(user);
    const list = within(page).getByRole("list", { name: "All channels" });
    // Only #general and #design: neither the notes, the group, nor the DM.
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list.textContent).not.toContain("Grace");
  });
});

/** Opens New message from the sidebar. */
const openNewMessage = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await within(await findSidebar()).findByRole("button", { name: "New message" }));
  return screen.findByRole("dialog", { name: "New message" });
};

describe("New message", () => {
  it("loads the people, filters them, and opens the conversation of those chosen", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      answerChannels: {
        loadConversationCandidates: channelsView(general, { candidates: loadedCandidates() }),
        startConversation: channelsView(group, { candidates: loadedCandidates() }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openBrowseChannels(user);
    const dialog = await openNewMessage(user);
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "loadConversationCandidates",
      arguments: [adaAccount.id, engineId],
    });
    const open = within(dialog).getByRole("button", { name: "Open" });
    expect(open.hasAttribute("disabled") || open.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    await user.type(within(dialog).getByRole("textbox", { name: "Find people" }), "tur");
    expect(
      within(dialog)
        .getAllByRole("checkbox")
        .map((box) => box.textContent),
    ).toHaveLength(1);
    await user.click(within(dialog).getByRole("checkbox", { name: /Alan Turing/ }));
    await user.clear(within(dialog).getByRole("textbox", { name: "Find people" }));
    await user.click(within(dialog).getByRole("checkbox", { name: /Grace Hopper/ }));
    expect(dialog.textContent).toContain("Chosen: Alan Turing and Grace Hopper");
    await user.click(within(dialog).getByRole("button", { name: "Open" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "startConversation",
      arguments: [adaAccount.id, engineId, [alan.userId, grace.userId]],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The conversation is on screen, even from Browse channels.
    expect(
      screen.getByRole("heading", { level: 1, name: "Grace Hopper, Alan Turing" }),
    ).toBeTruthy();
  });

  it("says it is loading, and offers Try again when the people could not load", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNewMessage(user);
    expect(within(dialog).getByRole("status").textContent).toBe(
      "Loading the people you can message…",
    );
    act(() =>
      zeke.pushChannels(
        channelsView(general, { candidates: { status: "unreachable", people: [] } }),
      ),
    );
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Zeke could not load the people you can message.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(zeke.channelCalls.at(-1)?.name).toBe("loadConversationCandidates");
  });

  it("lets at most eight others be chosen, and says why", async () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
      userId: `u-${index}`,
      name: `Person ${index}`,
    }));
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { candidates: loadedCandidates(many) }),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNewMessage(user);
    const boxes = within(dialog).getAllByRole("checkbox");
    for (const box of boxes.slice(0, 8)) {
      await user.click(box);
    }
    expect(within(dialog).getByRole("status").textContent).toBe(
      "A conversation holds at most 9 people, you included.",
    );
    const ninth = boxes[8]!;
    expect(ninth.getAttribute("aria-checked")).toBe("false");
    await user.click(ninth);
    expect(ninth.getAttribute("aria-checked")).toBe("false");
    // Unchoosing one makes room again.
    await user.click(boxes[0]!);
    expect(within(dialog).queryByRole("status")).toBeNull();
  });

  it("is reachable from the keyboard, and Escape gives focus back to its button", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { candidates: loadedCandidates([grace]) }),
    });
    const user = userEvent.setup();
    render(<App />);
    const trigger = await within(await findSidebar()).findByRole("button", { name: "New message" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "New message" });
    // jsdom moves no focus on Tab inside a top-layer dialog, so each
    // control is focused by hand and used from the keyboard.
    const box = within(dialog).getByRole("checkbox", { name: /Grace Hopper/ });
    act(() => box.focus());
    await user.keyboard(" ");
    expect(box.getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(zeke.channelCalls.map((call) => call.name)).toEqual(["loadConversationCandidates"]);
  });
});

describe("Message beside a person", () => {
  const membersView: MembersViewEncoded = {
    ...emptyMembers,
    workspace: {
      accountId: adaAccount.id,
      workspaceId: engineId,
      status: "loaded",
      members: [ada, grace, alan, linus].map((who) => ({
        ...person(who, who === alan ? "guest" : "member", who === ada),
        accessEndsAt: null,
        joinedAt: "2026-11-01T12:00:00.000Z",
        accessEnded: false,
      })),
      invites: null,
      createdInvite: null,
    },
  };

  it("on the Members page, loads who may be messaged and offers only them, never yourself", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      members: membersView,
      answerChannels: {
        // Alan is a guest who shares no channel with Ada: not offered.
        loadConversationCandidates: channelsView(general, {
          candidates: loadedCandidates([grace, linus]),
        }),
        startConversation: channelsView(withGrace, {
          candidates: loadedCandidates([grace, linus]),
        }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await openMembers(user);
    const message = await screen.findByRole("button", { name: "Message Grace Hopper" });
    expect(zeke.channelCalls[0]).toEqual({
      name: "loadConversationCandidates",
      arguments: [adaAccount.id, engineId],
    });
    expect(screen.getByRole("button", { name: "Message Linus Torvalds" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Message Alan Turing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Message Ada Lovelace" })).toBeNull();
    await user.click(message);
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "startConversation",
      arguments: [adaAccount.id, engineId, [grace.userId]],
    });
    // Settings goes, and the chat is on screen.
    expect(await screen.findByRole("heading", { level: 1, name: "Grace Hopper" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });

  it("on the Members page over DMs, Message lands in the chat there", async () => {
    const candidates = loadedCandidates([grace]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { candidates }),
      members: membersView,
      answerChannels: { startConversation: channelsView(withGrace, { candidates }) },
    });
    const user = userEvent.setup();
    render(<App />);
    const places = await screen.findByRole("navigation", { name: "Places" });
    const dms = within(places).getByRole("button", { name: "DMs" });
    await user.click(dms);
    const page = await openMembers(user);
    await user.click(await within(page).findByRole("button", { name: "Message Grace Hopper" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Grace Hopper" })).toBeTruthy();
    expect(dms.getAttribute("aria-current")).toBe("page");
  });

  it("does not leave the workspace switched to before the chat started", async () => {
    const candidates = loadedCandidates([grace]);
    const mill = { id: "w-mill", name: "The Mill", role: "member" } as const;
    const both: WorkspacesViewEncoded = {
      ...workspacesAs(),
      accounts: workspacesAs().accounts.map((account) => ({
        ...account,
        workspaces: [...account.workspaces, mill],
      })),
    };
    stubZeke({
      view: oneAccount,
      workspaces: both,
      channels: channelsView(general, { candidates }),
      members: membersView,
      answerWorkspaces: {
        selectWorkspace: {
          ...both,
          selected: { accountId: adaAccount.id, workspaceId: mill.id },
        },
      },
    });
    const started = Promise.withResolvers<ChannelsViewEncoded>();
    vi.spyOn(window.zeke, "startConversation").mockReturnValue(started.promise);
    const user = userEvent.setup();
    render(<App />);
    const page = await openMembers(user);
    await user.click(await within(page).findByRole("button", { name: "Message Grace Hopper" }));
    await user.click(screen.getByRole("button", { name: /^Switch workspace:/ }));
    await user.click(await screen.findByRole("option", { name: /^The Mill/ }));
    await screen.findByRole("button", { name: "Back to The Mill" });

    await act(async () => started.resolve(channelsView(withGrace, { candidates })));
    expect(screen.getByRole("main", { name: "Members" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to The Mill" })).toBeTruthy();
  });

  it("opens the chat although a search hides the person meanwhile", async () => {
    const candidates = loadedCandidates([grace]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { candidates }),
      members: membersView,
    });
    const started = Promise.withResolvers<ChannelsViewEncoded>();
    vi.spyOn(window.zeke, "startConversation").mockReturnValue(started.promise);
    const user = userEvent.setup();
    render(<App />);
    const page = await openMembers(user);
    await user.click(await within(page).findByRole("button", { name: "Message Grace Hopper" }));
    await user.type(within(page).getByRole("searchbox"), "nobody");
    expect(within(page).queryByRole("button", { name: "Message Grace Hopper" })).toBeNull();

    await act(async () => started.resolve(channelsView(withGrace, { candidates })));
    expect(
      await within(screen.getByRole("main")).findByRole("heading", { name: "Grace Hopper" }),
    ).toBeTruthy();
  });

  it("leaves a dialog opened before the chat started open, with what was filled in", async () => {
    const candidates = loadedCandidates([grace]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(general, { candidates }),
      members: {
        ...membersView,
        workspace: membersView.workspace && {
          ...membersView.workspace,
          members: membersView.workspace.members.map((member) =>
            member.isYou ? { ...member, role: "owner" } : member,
          ),
        },
      },
    });
    const started = Promise.withResolvers<ChannelsViewEncoded>();
    vi.spyOn(window.zeke, "startConversation").mockReturnValue(started.promise);
    const user = userEvent.setup();
    render(<App />);
    const page = await openMembers(user);
    await user.click(await within(page).findByRole("button", { name: "Message Grace Hopper" }));
    await user.click(within(page).getByRole("button", { name: "Set end date for Alan Turing" }));
    const dialog = await screen.findByRole("dialog", { name: "When access ends" });
    await user.type(within(dialog).getByLabelText("Last day"), "2030-01-31");

    await act(async () => started.resolve(channelsView(withGrace, { candidates })));
    expect(within(dialog).getByLabelText("Last day")).toHaveProperty("value", "2030-01-31");
    expect(screen.getByRole("dialog", { name: "When access ends" })).toBe(dialog);
  });

  it("leaves the section of Settings chosen before the chat started open", async () => {
    const candidates = loadedCandidates([grace]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { candidates }),
      members: membersView,
    });
    const started = Promise.withResolvers<ChannelsViewEncoded>();
    vi.spyOn(window.zeke, "startConversation").mockReturnValue(started.promise);
    const user = userEvent.setup();
    render(<App />);
    const page = await openMembers(user);
    await user.click(await within(page).findByRole("button", { name: "Message Grace Hopper" }));
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    await screen.findByRole("main", { name: "Notifications" });

    await act(async () => started.resolve(channelsView(withGrace, { candidates })));
    expect(screen.getByRole("main", { name: "Notifications" })).toBeTruthy();
  });

  it("stays on the Members page, which says why, when a chat could not start", async () => {
    const candidates = loadedCandidates([grace]);
    const problem = "Zeke could not reach the server. Check your connection, then try again.";
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(general, { candidates }),
      members: membersView,
      answerChannels: { startConversation: channelsView(general, { candidates }, problem) },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openMembers(user);
    await user.click(await within(page).findByRole("button", { name: "Message Grace Hopper" }));
    expect((await within(page).findByRole("alert")).textContent).toBe(problem);
  });

  it("in a channel's people, offers it only for people who may be messaged", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(design, {
        candidates: loadedCandidates([grace]),
        people: {
          channelId: design.id,
          status: "loaded",
          people: [person(ada, "member", true), person(grace, "member"), person(alan, "guest")],
        },
      }),
      members: membersView,
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    expect(within(dialog).getByRole("button", { name: "Message Grace Hopper" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Message Alan Turing" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Message Ada Lovelace" })).toBeNull();
    // The window had them already, so it did not load them again.
    expect(zeke.channelCalls.map((call) => call.name)).toEqual(["loadChannelPeople"]);
  });
});

describe("The conversation page", () => {
  it("names the notes by the person, with neither Add people nor Hide", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs(), channels: channelsView(notes) });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Ada Lovelace (you)" }),
    ).toBeTruthy();
    expect(headerButtons()).toEqual(["Add to favorites", "Search in Ada Lovelace (you)"]);
    expect(screen.getByRole("textbox", { name: "Write a note" })).toBeTruthy();
  });

  it("names a one-to-one by the other person, with their dot, Add people and Hide", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(withGrace),
      live: live([grace.userId]),
    });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Grace Hopper, online" }),
    ).toBeTruthy();
    expect(headerButtons()).toEqual([
      "Add to favorites",
      "Search in Grace Hopper",
      "Notifications",
      "Add people",
      "Hide",
    ]);
    expect(screen.getByRole("textbox", { name: "Message Grace Hopper" })).toBeTruthy();
  });

  it("names a group by the others, with how many people are in it, and no channel actions, only Notifications", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(group),
    });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Grace Hopper, Alan Turing" }),
    ).toBeTruthy();
    expect(header().textContent).toContain("3 people");
    expect(headerButtons()).toEqual([
      "Add to favorites",
      "Search in Grace Hopper, Alan Turing",
      "Notifications",
      "Add people",
      "Hide",
    ]);
    expect(header().textContent).not.toContain("#");
    expect(screen.getByRole("textbox", { name: "Message Grace Hopper, Alan Turing" })).toBeTruthy();
  });

  it("replaces the text box in a one-to-one whose other person left, but keeps its unsent messages", async () => {
    const leftGrace = conversation("d-grace", [grace], [grace.userId]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(leftGrace, { channels: [general, notes, leftGrace] }),
      messages: {
        ...emptyMessages,
        channel: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          channelId: leftGrace.id,
          status: "loaded",
          messages: [],
          hasOlder: false,
          olderStatus: "idle",
          unsent: [
            {
              clientMessageId: "q-1",
              text: "Are you still there?",
              status: "not-sent",
              problem: "Grace Hopper is no longer in this workspace.",
              canDelete: true,
              canTryAgain: true,
              authorName: "Ada Lovelace",
              reply: null,
            },
          ],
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
        },
      },
    });
    render(<App />);
    await waitFor(() =>
      expect(
        screen.getByText((_, element) =>
          element?.tagName === "P"
            ? element.textContent === "Grace Hopper is no longer in this workspace."
            : false,
        ),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Are you still there?")).toBeTruthy();
  });

  it("keeps the text box in a group where someone left", async () => {
    const leftGroup = conversation("d-group", [grace, alan], [alan.userId]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(leftGroup, { channels: [general, notes, leftGroup] }),
    });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Grace Hopper, Alan Turing" }),
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message Grace Hopper, Alan Turing" })).toBeTruthy();
    expect(screen.queryByText(/is no longer in this workspace/)).toBeNull();
  });

  it("hides a conversation after a short confirmation", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(withGrace),
      answerChannels: {
        hideConversation: channelsView(general, { channels: [general, design, notes, group] }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await headerButton("Hide"));
    const confirm = await screen.findByRole("alertdialog", { name: "Hide this conversation?" });
    expect(confirm.textContent).toContain("until someone sends a new message in it");
    await user.click(within(confirm).getByRole("button", { name: "Hide" }));
    expect(zeke.channelCalls).toEqual([
      { name: "hideConversation", arguments: [adaAccount.id, engineId, withGrace.id] },
    ]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "general" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
  });
});

/** Opens Add people from the header of the conversation on screen. */
const openAddPeople = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await headerButton("Add people"));
  return screen.findByRole("dialog", { name: "Add people" });
};

describe("Add people", () => {
  it("offers only those not in the conversation, and asks nothing when theirs exists", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(withGrace, { candidates: loadedCandidates() }),
      addPeopleOutcome: "opened",
      answerChannels: {
        addConversationPeople: channelsView(group, { candidates: loadedCandidates() }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openAddPeople(user);
    expect(zeke.channelCalls[0]?.name).toBe("loadConversationCandidates");
    expect(within(dialog).queryByRole("checkbox", { name: /Grace Hopper/ })).toBeNull();
    await user.click(within(dialog).getByRole("checkbox", { name: /Alan Turing/ }));
    await user.click(within(dialog).getByRole("button", { name: "Add people" }));
    expect(addCalls(zeke)).toEqual([
      {
        name: "addConversationPeople",
        arguments: [adaAccount.id, engineId, withGrace.id, [alan.userId], null],
      },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.queryByRole("radiogroup", { name: "Should they see the messages so far?" }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "Grace Hopper, Alan Turing" }),
    ).toBeTruthy();
  });

  it("asks about the history with neither answer chosen, then sends the one chosen", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(withGrace, { candidates: loadedCandidates() }),
      addPeopleOutcome: (history) => (history === null ? "needs-history-choice" : "opened"),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openAddPeople(user);
    await user.click(within(dialog).getByRole("checkbox", { name: /Linus Torvalds/ }));
    await user.click(within(dialog).getByRole("button", { name: "Add people" }));
    const question = await within(dialog).findByRole("radiogroup", {
      name: "Should they see the messages so far?",
    });
    const radios = within(question).getAllByRole("radio");
    // Exactly the two answers, in this order.
    expect(radios).toEqual([
      within(question).getByRole("radio", { name: /^Share all history/ }),
      within(question).getByRole("radio", { name: /^Start without history/ }),
    ]);
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    const confirm = within(dialog).getByRole("button", { name: "Add people" });
    expect(
      confirm.hasAttribute("disabled") || confirm.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    await user.click(within(question).getByRole("radio", { name: /Start without history/ }));
    await user.click(within(dialog).getByRole("button", { name: "Add people" }));
    expect(addCalls(zeke).map((call) => call.arguments.at(-1))).toEqual([null, "none"]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("stays open with the notice when the add is refused", async () => {
    const refused = "Linus Torvalds cannot be added to this conversation.";
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(withGrace, { candidates: loadedCandidates() }),
      addPeopleOutcome: "refused",
      answerChannels: {
        addConversationPeople: channelsView(withGrace, { candidates: loadedCandidates() }, refused),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openAddPeople(user);
    await user.click(within(dialog).getByRole("checkbox", { name: /Linus Torvalds/ }));
    await user.click(within(dialog).getByRole("button", { name: "Add people" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(refused);
    expect(screen.getByRole("dialog", { name: "Add people" })).toBeTruthy();
  });

  it("is reachable from the keyboard, and Escape gives focus back to its button", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(withGrace, { candidates: loadedCandidates() }),
      addPeopleOutcome: "needs-history-choice",
    });
    const user = userEvent.setup();
    render(<App />);
    const trigger = await headerButton("Add people");
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Add people" });
    // As for New message, each control is focused by hand.
    const box = within(dialog).getByRole("checkbox", { name: /Alan Turing/ });
    act(() => box.focus());
    await user.keyboard(" ");
    const add = within(dialog).getByRole("button", { name: "Add people" });
    act(() => add.focus());
    await user.keyboard("{Enter}");
    const question = await within(dialog).findByRole("radiogroup");
    const first = within(question).getByRole("radio", { name: /Share all history/ });
    act(() => first.focus());
    await user.keyboard(" ");
    expect(first.getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe("History lines", () => {
  type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];
  const entry = (
    sequence: number,
    author: { userId: string; name: string } | null,
    extra: Partial<MessageEncoded> = {},
  ): MessageEncoded => ({
    id: `m-${sequence}`,
    sequence,
    position: sequence,
    author,
    isOwn: author?.userId === adaAccount.id,
    text: `Message ${sequence}`,
    sentAt: new Date(now.getTime() - 3_600_000 + sequence * 60_000).toISOString(),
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
    ...extra,
  });
  const line = (
    sequence: number,
    author: { userId: string; name: string } | null,
    people: ReadonlyArray<{ userId: string; name: string }>,
    sharedHistory: boolean,
  ) => entry(sequence, author, { text: "", event: { people, sharedHistory } });

  const showing = (messages: ReadonlyArray<MessageEncoded>) => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(group),
      messages: {
        ...emptyMessages,
        channel: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          channelId: group.id,
          status: "loaded",
          messages: [...messages],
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
        },
      },
    });
    render(<App />);
    return screen.findByRole("region", { name: "Messages in Grace Hopper, Alan Turing" });
  };

  it("says who added whom and what became of the history, never as a person's message", async () => {
    const list = await showing([
      entry(1, grace),
      line(2, grace, [alan], true),
      line(3, ada, [linus, alan], false),
      line(4, null, [linus, grace, alan], true),
      entry(5, grace),
    ]);
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Message 1"),
      expect.stringMatching(/^Grace Hopper added Alan Turing and shared the history \d/),
      expect.stringMatching(
        /^You added Linus Torvalds and Alan Turing and started without history \d/,
      ),
      expect.stringMatching(
        /^Someone added Linus Torvalds, Grace Hopper and Alan Turing and shared the history \d/,
      ),
      expect.stringContaining("Message 5"),
    ]);
    // A history line has no avatar or name heading of its own.
    expect(rows[1]!.querySelector(".font-semibold")).toBeNull();
    // Grace's message after the lines starts a new group, with her name.
    expect(rows[4]!.textContent).toContain("Grace Hopper");
    expect(list.textContent).toContain("This is the start of your conversation with");
  });
});

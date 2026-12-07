// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MembersViewEncoded, MessagesViewEncoded, WorkspaceRole } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  type ChannelEncoded,
  channelsView,
  design,
  engineId,
  general,
  oneAccount,
  type PersonEncoded,
  plans,
  workspacesAs,
} from "./channelFixtures.tsx";
import {
  adaAccount,
  emptyMembers,
  emptyMessages,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const person = (
  userId: string,
  name: string,
  role: WorkspaceRole,
  extra: Partial<PersonEncoded> = {},
): PersonEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  isYou: false,
  ...extra,
});

const people = [
  person(adaAccount.id, "Ada Lovelace", "owner", { isYou: true }),
  person("u-grace", "Grace Hopper", "admin"),
  person("u-alan", "Alan Turing", "guest", { email: "alan@bletchley.co.uk" }),
  person("u-joan", "Joan Clarke", "guest", { email: "joan@gmail.com" }),
];

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: people.map((each) => ({
      ...each,
      isYou: each.isYou,
      accessEndsAt: null,
      joinedAt: "2026-11-01T12:00:00.000Z",
      accessEnded: false,
    })),
    invites: null,
    createdInvite: null,
  },
};

/** The channels view with `selected` on screen and its people loaded. */
const withPeople = (shown: ChannelEncoded) => {
  // The header's people button counts the channel's four people.
  const selected = { ...shown, memberCount: people.length };
  return channelsView(selected, {
    channels: [general, design, plans].map((each) => (each.id === selected.id ? selected : each)),
    people: { channelId: selected.id, status: "loaded", people },
  });
};

type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;

const parent: ChannelMessages["messages"][number] = {
  id: "m-1",
  sequence: 1,
  position: 1,
  author: { userId: adaAccount.id, name: "Ada Lovelace" },
  isOwn: true,
  text: "Shall we ship it?",
  sentAt: "2026-11-25T11:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: true,
  deleted: false,
  reactions: [],
};

const messagesOf = (
  channelId: string,
  thread: ChannelMessages["thread"] = null,
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId,
    status: "loaded",
    messages: [parent],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
  },
});

const openThread: ChannelMessages["thread"] = {
  parentMessageId: parent.id,
  parent,
  replies: [],
  status: "loaded",
  hasOlder: false,
  olderStatus: "idle",
  unsent: [],
  newAfterSequence: null,
  following: false,
};

const drawer = () => screen.queryByRole("complementary", { name: "Channel details" });
const findDrawer = () => screen.findByRole("complementary", { name: "Channel details" });
const titleButton = (name: string) =>
  within(screen.getByRole("heading", { level: 1 })).getByRole("button", { name });
const selectedTab = (container: HTMLElement) =>
  within(container)
    .getAllByRole("tab")
    .find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent;

const renderAs = async (
  role: WorkspaceRole,
  selected: ChannelEncoded,
  extra: Partial<Parameters<typeof stubZeke>[0]> = {},
) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    channels: withPeople(selected),
    members: membersView,
    messages: messagesOf(selected.id),
    ...extra,
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: selected.name });
  return { zeke, user };
};

/** The drawer open on its Members tab. */
const openMembers = async (role: WorkspaceRole, selected = design) => {
  const rendered = await renderAs(role, selected);
  await rendered.user.click(screen.getByRole("button", { name: "4 people" }));
  return { ...rendered, shown: await findDrawer() };
};
/** The rows of the Members tab's list. */
const rows = (shown: HTMLElement) =>
  within(within(shown).getByRole("list", { name: "People in this channel" })).getAllByRole(
    "listitem",
  );

/** The drawer open on its Settings tab. */
const openSettings = async (role: WorkspaceRole, selected: ChannelEncoded) => {
  const rendered = await renderAs(role, selected);
  await rendered.user.click(titleButton(selected.name));
  const shown = await findDrawer();
  await rendered.user.click(within(shown).getByRole("tab", { name: "Settings" }));
  return { ...rendered, shown };
};

describe("Opening the channel details drawer", () => {
  it("opens About from the title and Members from the people button, and toggles closed", async () => {
    const { zeke, user } = await renderAs("member", design);
    const title = titleButton("design");
    // The heading keeps the channel's name.
    expect(screen.getByRole("heading", { level: 1, name: "design" })).toBeTruthy();
    expect(title.getAttribute("aria-expanded")).toBe("false");
    await user.click(title);
    const shown = await findDrawer();
    expect(selectedTab(shown)).toBe("About");
    expect(title.getAttribute("aria-expanded")).toBe("true");
    expect(title.getAttribute("aria-controls")).toBe(shown.id);
    expect(zeke.channelCalls.map((call) => call.name)).toContain("loadChannelPeople");
    // The heading inside takes the focus.
    expect(document.activeElement?.textContent).toBe("Channel details");

    const pill = screen.getByRole("button", { name: "4 people" });
    await user.click(pill);
    expect(selectedTab(shown)).toBe("Members4 (4)");
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    expect(title.getAttribute("aria-expanded")).toBe("false");
    await user.click(pill);
    await waitFor(() => expect(drawer()).toBeNull());
  });

  it("is not offered in a direct message", async () => {
    const dm: ChannelEncoded = {
      id: "d-grace",
      name: "",
      visibility: "private",
      isGeneral: false,
      isInChannel: true,
      isCreator: false,
      memberCount: 2,
      conversation: {
        people: [
          { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
          { userId: "u-grace", name: "Grace Hopper", isYou: false, isInWorkspace: true },
        ],
        isNotes: false,
        lastEntryAt: null,
      },
    };
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(dm, { channels: [general, dm] }),
    });
    render(<App />);
    const heading = await screen.findByRole("heading", { level: 1 });
    expect(within(heading).queryByRole("button")).toBeNull();
  });

  it("takes the thread's place: opening it closes the thread, and a new thread closes it", async () => {
    const { zeke, user } = await renderAs("member", design, {
      messages: messagesOf(design.id, openThread),
    });
    expect(await screen.findByRole("textbox", { name: "Reply in thread" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "4 people" }));
    await findDrawer();
    expect(screen.queryByRole("textbox", { name: "Reply in thread" })).toBeNull();
    await waitFor(() =>
      expect(zeke.messageCalls.map((call) => call.name)).toContain("closeThread"),
    );
    // The drawer stays once the thread is closed.
    expect(drawer()).not.toBeNull();

    act(() => zeke.pushMessages(messagesOf(design.id, openThread)));
    await waitFor(() => expect(drawer()).toBeNull());
    expect(await screen.findByRole("textbox", { name: "Reply in thread" })).toBeTruthy();
  });

  it("closes with Escape and gives the focus back to what opened it", async () => {
    const { user } = await renderAs("member", design);
    const pill = screen.getByRole("button", { name: "4 people" });
    await user.click(pill);
    await findDrawer();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(drawer()).toBeNull());
    expect(document.activeElement).toBe(pill);

    await user.click(screen.getByRole("button", { name: "4 people" }));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Close channel details" }));
    await waitFor(() => expect(drawer()).toBeNull());
    expect(document.activeElement).toBe(pill);
  });

  it("closes when another channel is on screen", async () => {
    const { zeke, user } = await renderAs("member", design);
    await user.click(titleButton("design"));
    await findDrawer();
    act(() => zeke.pushChannels(withPeople(general)));
    await screen.findByRole("heading", { level: 1, name: "general" });
    expect(drawer()).toBeNull();
  });
});

describe("The drawer's Members tab", () => {
  it("shows each person's role and a guest's company, never a personal mail provider", async () => {
    const { shown } = await openMembers("owner");
    const [ada, grace, alan, joan] = rows(shown);
    expect(ada?.textContent).toContain("You");
    expect(ada?.querySelector("[data-role-badge]")?.textContent).toBe("Owner");
    expect(grace?.querySelector("[data-role-badge]")?.textContent).toBe("Admin");
    expect(alan?.querySelector("[data-role-badge]")?.textContent).toBe("Guest");
    expect(alan?.querySelector("[data-company]")?.textContent).toBe("bletchley.co.uk");
    expect(joan?.querySelector("[data-company]")).toBeNull();
    // Nobody's raw id shows.
    expect(shown.textContent).not.toContain("u-alan");
  });

  it("searches by name, email or role, and says when nobody matches", async () => {
    const { shown, user } = await openMembers("owner");
    const search = within(shown).getByRole("searchbox", { name: "Search people" });
    await user.type(search, "guest");
    expect(rows(shown).map((row) => row.textContent)).toEqual([
      expect.stringContaining("Alan Turing"),
      expect.stringContaining("Joan Clarke"),
    ]);
    await user.clear(search);
    await user.type(search, "bletchley");
    expect(rows(shown)).toHaveLength(1);
    await user.clear(search);
    await user.type(search, "nobody here");
    expect(within(shown).getByRole("status").textContent).toBe(
      "Nobody in this channel matches “nobody here”.",
    );
    expect(within(shown).queryByRole("list", { name: "People in this channel" })).toBeNull();
  });

  it("removes someone only after the confirmation, and keeps the drawer open on Escape", async () => {
    const { shown, user, zeke } = await openMembers("owner");
    await user.click(
      within(shown).getByRole("button", { name: "Remove Alan Turing from #design" }),
    );
    await screen.findByRole("alertdialog", { name: "Remove Alan Turing from #design?" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // Escape in the confirmation closes only the confirmation.
    expect(drawer()).not.toBeNull();
    expect(zeke.channelCalls.map((call) => call.name)).not.toContain("removeFromChannel");
    await user.click(
      within(shown).getByRole("button", { name: "Remove Alan Turing from #design" }),
    );
    const confirm = await screen.findByRole("alertdialog", {
      name: "Remove Alan Turing from #design?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Remove" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "removeFromChannel",
      arguments: [adaAccount.id, engineId, design.id, "u-alan"],
    });
  });

  it("offers no Add people or Remove in an archived channel", async () => {
    const archived = { ...design, archivedAt: "2026-12-01T10:00:00.000Z" };
    const { shown } = await openMembers("owner", archived);
    expect(within(shown).queryByRole("heading", { name: "Add people" })).toBeNull();
    expect(within(shown).getByRole("list", { name: "People in this channel" })).toBeTruthy();
  });
});

describe("The drawer's About tab", () => {
  const about = {
    ...design,
    description: "Where the drawings live.",
    createdAt: "2026-11-02T09:00:00.000Z",
    createdByName: "Ada Lovelace",
  };

  it("shows the description, visibility, Slack and who made the channel when", async () => {
    const synced = {
      ...about,
      slack: { channelName: "design-team", synced: true },
    } as ChannelEncoded;
    const { user } = await renderAs("member", synced);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    expect(shown.textContent).toContain("Where the drawings live.");
    expect(shown.textContent).toContain("Public");
    expect(shown.textContent).toContain("Synced with #design-team in Slack.");
    expect(shown.querySelector("[data-created]")?.textContent).toBe(
      "Created by Ada Lovelace on November 2, 2026.",
    );
  });

  it("names a creator who left plainly, and shows no Edit to someone who may not edit", async () => {
    const theirs = { ...about, isCreator: false, createdByName: null };
    const { user } = await renderAs("member", theirs);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    expect(shown.querySelector("[data-created]")?.textContent).toBe(
      "Created by someone no longer in this workspace on November 2, 2026.",
    );
    expect(within(shown).queryByRole("button", { name: "Edit description" })).toBeNull();
  });

  it("edits the description inline with a count, and saves it trimmed", async () => {
    const { user, zeke } = await renderAs("member", about);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    const box = within(shown).getByRole("textbox", { name: "Description" });
    expect(shown.textContent).toContain("24/250");
    await user.clear(box);
    await user.type(box, "  Sketches and specs  ");
    expect(shown.textContent).toContain("18/250");
    await user.click(within(shown).getByRole("button", { name: "Save" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "updateChannelDescription",
      arguments: [adaAccount.id, engineId, design.id, "Sketches and specs"],
    });
    await waitFor(() =>
      expect(within(shown).queryByRole("textbox", { name: "Description" })).toBeNull(),
    );
  });

  it("saves a blank description as none, and refuses one that is too long", async () => {
    const { user, zeke } = await renderAs("member", about);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    const box = within(shown).getByRole("textbox", { name: "Description" });
    await user.clear(box);
    await user.click(box);
    await user.paste("x".repeat(251));
    expect(within(shown).getByRole("alert").textContent).toBe(
      "A description can be up to 250 characters.",
    );
    // Off but focusable, so it keeps its place in the tab order.
    expect(within(shown).getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    await user.clear(box);
    await user.type(box, "   ");
    await user.click(within(shown).getByRole("button", { name: "Save" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "updateChannelDescription",
      arguments: [adaAccount.id, engineId, design.id, null],
    });
  });

  it("saves with ⌘↩, once, however often it is pressed while saving", async () => {
    const { user, zeke } = await renderAs("member", about);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    const box = within(shown).getByRole("textbox", { name: "Description" });
    await user.clear(box);
    await user.type(box, "Specs");
    await user.keyboard("{Meta>}{Enter}{Enter}{/Meta}");
    expect(
      zeke.channelCalls.filter((call) => call.name === "updateChannelDescription"),
    ).toHaveLength(1);
  });

  it("does not let an earlier Save close or clear a newer edit", async () => {
    const { user } = await renderAs("member", about);
    let finishFirstSave!: (view: ReturnType<typeof withPeople>) => void;
    vi.spyOn(window.zeke, "updateChannelDescription").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirstSave = resolve;
        }),
    );
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    const firstBox = within(shown).getByRole("textbox", { name: "Description" });
    await user.clear(firstBox);
    await user.type(firstBox, "First draft");
    await user.click(within(shown).getByRole("button", { name: "Save" }));
    await user.click(within(shown).getByRole("button", { name: "Cancel" }));
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    const secondBox = within(shown).getByRole("textbox", { name: "Description" });
    await user.clear(secondBox);
    await user.type(secondBox, "Newer draft");
    await act(async () => {
      finishFirstSave(withPeople({ ...about, description: "First draft" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(within(shown).getByRole("textbox", { name: "Description" })).toHaveProperty(
      "value",
      "Newer draft",
    );
  });

  it("drops an open edit when the channel is archived, so it never comes back", async () => {
    const { user, zeke } = await renderAs("member", about);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    await user.type(within(shown).getByRole("textbox", { name: "Description" }), " Draft.");
    act(() => zeke.pushChannels(withPeople({ ...about, archivedAt: "2026-12-01T10:00:00.000Z" })));
    await waitFor(() =>
      expect(within(shown).queryByRole("textbox", { name: "Description" })).toBeNull(),
    );
    act(() => zeke.pushChannels(withPeople(about)));
    await within(shown).findByRole("button", { name: "Edit description" });
    expect(within(shown).queryByRole("textbox", { name: "Description" })).toBeNull();
  });

  it("cancels the edit on Escape without closing the drawer", async () => {
    const { user, zeke } = await renderAs("member", about);
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    await user.click(within(shown).getByRole("button", { name: "Edit description" }));
    await user.type(within(shown).getByRole("textbox", { name: "Description" }), " More.");
    await user.keyboard("{Escape}");
    expect(within(shown).queryByRole("textbox", { name: "Description" })).toBeNull();
    expect(drawer()).not.toBeNull();
    expect(shown.textContent).toContain("Where the drawings live.");
    expect(zeke.channelCalls.map((call) => call.name)).not.toContain("updateChannelDescription");
  });
});

describe("The drawer's Settings tab", () => {
  it("sets the person's notifications for the channel", async () => {
    const { shown, user, zeke } = await openSettings("member", design);
    const group = within(shown).getByRole("radiogroup", { name: "Notify me about" });
    expect(
      within(group).getByRole("radio", { name: "My usual setting" }).getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(group).getByRole("radio", { name: "Mentions only" }));
    expect(zeke.channelNotifyCalls).toEqual([
      {
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelId: design.id,
        setting: "mentions",
      },
    ]);
  });

  it("archives the channel only after the confirmation", async () => {
    const { shown, user, zeke } = await openSettings("member", design);
    await user.click(within(shown).getByRole("button", { name: "Archive channel" }));
    let confirm = await screen.findByRole("alertdialog", { name: "Archive #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.channelCalls.map((call) => call.name)).not.toContain("setChannelArchived");
    await user.click(within(shown).getByRole("button", { name: "Archive channel" }));
    confirm = await screen.findByRole("alertdialog", { name: "Archive #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Archive channel" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "setChannelArchived",
      arguments: [adaAccount.id, engineId, design.id, true],
    });
  });

  it("renames and leaves through their own dialogs", async () => {
    const { shown, user } = await openSettings("member", design);
    await user.click(within(shown).getByRole("button", { name: "Rename channel" }));
    expect(await screen.findByRole("dialog", { name: "Rename channel" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(drawer()).not.toBeNull();
    await user.click(within(shown).getByRole("button", { name: "Leave channel" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave #design?" })).toBeTruthy();
  });

  it("offers neither archive nor rename in #general, and nothing but notifications to a member there", async () => {
    const { shown } = await openSettings("owner", general);
    expect(within(shown).queryByRole("button", { name: "Archive channel" })).toBeNull();
    expect(within(shown).queryByRole("button", { name: "Rename channel" })).toBeNull();
    expect(within(shown).queryByRole("button", { name: "Leave channel" })).toBeNull();
    expect(within(shown).getByRole("radiogroup", { name: "Notify me about" })).toBeTruthy();
  });

  it("keeps Archive off, saying why, while the channel syncs with Slack", async () => {
    const { shown, user, zeke } = await openSettings("member", {
      ...design,
      slack: { channelName: "design" },
    });
    const archive = within(shown).getByRole("button", { name: "Archive channel" });
    expect(archive.getAttribute("aria-disabled")).toBe("true");
    await user.hover(archive);
    expect(
      await screen.findByText("Stop syncing this channel with Slack before you archive it."),
    ).toBeTruthy();
    await user.click(archive);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.channelCalls.map((call) => call.name)).not.toContain("setChannelArchived");
  });

  it("offers a plain member no archive in a channel they did not make", async () => {
    const { shown } = await openSettings("member", { ...design, isCreator: false });
    expect(within(shown).queryByRole("button", { name: "Archive channel" })).toBeNull();
    expect(within(shown).getByRole("button", { name: "Leave channel" })).toBeTruthy();
  });
});

describe("An archived channel", () => {
  const archived = { ...design, archivedAt: "2026-12-01T10:00:00.000Z" };

  it("shows the archived bar in place of the text box, and Unarchive after a confirmation", async () => {
    const { user, zeke } = await renderAs("member", archived);
    const bar = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-archived-bar]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(bar.textContent).toContain("You are viewing archived #design");
    expect(screen.queryByRole("textbox", { name: "Message #design" })).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "Unarchive" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Unarchive #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Unarchive channel" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "setChannelArchived",
      arguments: [adaAccount.id, engineId, design.id, false],
    });
  });

  it("offers no Unarchive to a member who may not bring it back, and no description edit", async () => {
    const theirs = { ...archived, isCreator: false };
    const { user } = await renderAs("member", theirs);
    const bar = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-archived-bar]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(bar).queryByRole("button")).toBeNull();
    await user.click(titleButton("design"));
    const shown = await findDrawer();
    expect(within(shown).queryByRole("button", { name: "Edit description" })).toBeNull();
    expect(shown.textContent).toContain("It is read-only.");
  });

  it("lets an owner who is not in it bring a public channel back", async () => {
    const { user, zeke } = await renderAs("owner", {
      ...archived,
      isCreator: false,
      isInChannel: false,
    });
    const bar = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-archived-bar]");
      expect(found).not.toBeNull();
      return found!;
    });
    await user.click(within(bar).getByRole("button", { name: "Unarchive" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Unarchive #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Unarchive channel" }));
    expect(zeke.channelCalls.at(-1)?.name).toBe("setChannelArchived");
  });

  it("shows the text box again once the channel is unarchived", async () => {
    const { zeke } = await renderAs("member", archived);
    await waitFor(() => expect(document.querySelector("[data-archived-bar]")).not.toBeNull());
    act(() => zeke.pushChannels(withPeople(design)));
    expect(await screen.findByRole("textbox", { name: "Message #design" })).toBeTruthy();
    expect(document.querySelector("[data-archived-bar]")).toBeNull();
  });

  it("closes cleanly and focuses the heading when unarchiving removes the bar before the call settles", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user, zeke } = await renderAs("member", archived);
    let resolveArchive!: (view: ReturnType<typeof withPeople>) => void;
    window.zeke.setChannelArchived = () =>
      new Promise((resolve) => {
        resolveArchive = resolve;
      });
    const bar = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-archived-bar]");
      expect(found).not.toBeNull();
      return found!;
    });
    await user.click(within(bar).getByRole("button", { name: "Unarchive" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Unarchive #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Unarchive channel" }));
    // Real Channels.ts emits the updated channel before its reload finishes.
    const next = withPeople(design);
    act(() => zeke.pushChannels(next));
    await waitFor(() => expect(document.querySelector("[data-archived-bar]")).toBeNull());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        resolveArchive(next);
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(1100);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
    expect(warn.mock.calls.map((call) => String(call[0]))).not.toContainEqual(
      expect.stringContaining("[ui-sdk]"),
    );
  });

  it("emits no ui-sdk warning if an archive dialog unmounts before its call settles", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { shown, user, zeke } = await openSettings("member", design);
    let resolveArchive!: (view: ReturnType<typeof withPeople>) => void;
    window.zeke.setChannelArchived = () =>
      new Promise((resolve) => {
        resolveArchive = resolve;
      });
    await user.click(within(shown).getByRole("button", { name: "Archive channel" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Archive #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Archive channel" }));
    const next = withPeople(archived);
    act(() => zeke.pushChannels(next));
    await waitFor(() => expect(document.querySelector("[data-archived-bar]")).not.toBeNull());
    // Switching channels (for instance via a live update) unmounts the drawer
    // and its dialog while setChannelArchived is still settling.
    act(() => zeke.pushChannels(withPeople(general)));
    await waitFor(() => expect(drawer()).toBeNull());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        resolveArchive(next);
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(1100);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(warn.mock.calls.map((call) => String(call[0]))).not.toContainEqual(
      expect.stringContaining("[ui-sdk]"),
    );
  });
});

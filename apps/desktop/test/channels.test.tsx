// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channel,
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
  chooseChannelAction,
  emptyMembers,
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
  isYou = false,
): PersonEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  isYou,
});

const member = (userId: string, name: string, role: WorkspaceRole, accessEnded = false) => ({
  ...person(userId, name, role),
  accessEndsAt: accessEnded ? "2026-01-01T12:00:00.000Z" : null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded,
});

/** Everyone in the workspace, as the members view lists them. */
const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [
      member(adaAccount.id, "Ada Lovelace", "owner"),
      member("u-grace", "Grace Hopper", "member"),
      member("u-alan", "Alan Turing", "guest"),
      member("u-old", "Old Guest", "guest", true),
      member("u-mary", "Mary Somerville", "admin"),
    ],
    invites: null,
    createdInvite: null,
  },
};

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
// The shell mounts once the main process has answered with the accounts.
const findSidebar = () => screen.findByRole("complementary", { name: "Workspace" });
const channelList = () => within(sidebar()).getByRole("list", { name: "Channels" });

describe("The sidebar's channels", () => {
  it("lists the channels the person is in, marks private ones, and the one on screen", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    render(<App />);
    const list = await waitFor(channelList);
    const buttons = within(list).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "#general",
      "#design",
      "plans, private",
    ]);
    expect(within(list).getByRole("button", { name: "plans, private" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "general" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(
      within(list).getByRole("button", { name: "design" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("shows a channel when it is picked, and asks the main process to remember it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { selectChannel: channelsView(design) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await within(await findSidebar()).findByRole("button", { name: "Members" }));
    await user.click(within(channelList()).getByRole("button", { name: "design" }));
    expect(zeke.channelCalls).toEqual([
      // The Members page loads the people the person may message.
      { name: "loadConversationCandidates", arguments: [adaAccount.id, engineId] },
      { name: "selectChannel", arguments: [adaAccount.id, engineId, design.id] },
    ]);
    expect(await screen.findByRole("heading", { level: 1, name: "design" })).toBeTruthy();
    // No messages view about #design has come yet.
    expect(screen.getByText("Loading the messages…")).toBeTruthy();
    expect(
      within(channelList()).getByRole("button", { name: "design" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("says it is loading, and keeps the list with Try again when a load failed", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(null, { status: "loading", channels: [] }),
      answerChannels: { refreshChannels: channelsView() },
    });
    const user = userEvent.setup();
    render(<App />);
    expect(await within(await findSidebar()).findByText("Loading channels…")).toBeTruthy();
    act(() => zeke.pushChannels(channelsView(general, { status: "unreachable" })));
    expect(within(channelList()).getAllByRole("button")).toHaveLength(3);
    expect(within(sidebar()).getByText("Zeke could not load the channels.")).toBeTruthy();
    await user.click(within(sidebar()).getByRole("button", { name: "Try again" }));
    expect(zeke.channelCalls).toEqual([{ name: "refreshChannels", arguments: [] }]);
    await waitFor(() =>
      expect(within(sidebar()).queryByText("Zeke could not load the channels.")).toBeNull(),
    );
  });

  it("loads the list again when the window gets focus", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    render(<App />);
    await waitFor(channelList);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(zeke.channelCalls).toEqual([{ name: "refreshChannels", arguments: [] }]);
  });

  it("never shows another workspace's channels while the view catches up", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: {
        ...channelsView(),
        workspace: { ...channelsView().workspace!, workspaceId: "w-other" },
      },
    });
    render(<App />);
    expect(await within(await findSidebar()).findByText("Loading channels…")).toBeTruthy();
    expect(within(sidebar()).queryByRole("button", { name: "design" })).toBeNull();
  });

  it("shows an EXT badge with an External channel tooltip on shared channels and selects on click", async () => {
    const shared = channel("c-shared", "acme-design", {
      slack: { channelName: "acme-design", shared: true },
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(general, { channels: [general, shared] }),
      answerChannels: {
        selectChannel: channelsView(shared, { channels: [general, shared] }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const sharedList = await waitFor(() =>
      within(sidebar()).getByRole("list", { name: "Shared channels" }),
    );
    const row = within(sharedList).getByRole("button", {
      name: "acme-design, shared with another company, synced with Slack",
    });
    const chip = row.querySelector<HTMLElement>("[data-ext-chip]");
    expect(chip).not.toBeNull();
    expect(chip?.tagName).toBe("SPAN");
    expect(chip?.textContent).toBe("EXT");
    expect(chip?.getAttribute("type")).toBeNull();
    expect(chip?.getAttribute("tabindex")).toBeNull();
    expect(chip?.getAttribute("aria-hidden")).toBe("true");
    expect(chip?.className).toContain("h-4");
    expect(chip?.className).toContain("rounded-[4px]");
    expect(chip?.className).toContain("text-2xs");
    expect(chip?.className).toContain("leading-none");
    expect(chip?.className).toContain("text-pill-external-foreground");
    // No nested <button> inside the channel row button.
    expect(row.querySelector("button")).toBeNull();

    // Hovering the EXT chip shows the External channel tooltip.
    expect(screen.queryByRole("tooltip", { name: "External channel" })).toBeNull();
    await user.hover(chip!);
    const tooltip = await screen.findByRole("tooltip", { name: "External channel" });
    expect(tooltip.textContent).toBe("External channel");

    // Clicking the EXT chip still selects the channel cleanly.
    await user.click(chip!);
    expect(zeke.channelCalls).toEqual([
      { name: "selectChannel", arguments: [adaAccount.id, engineId, shared.id] },
    ]);
    expect(await screen.findByRole("heading", { level: 1, name: "acme-design" })).toBeTruthy();
  });
});

describe("The channel page", () => {
  it("tells a guest in no channel that nobody added them yet, with no Create or Browse", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("guest"),
      channels: channelsView(null, { channels: [] }),
    });
    render(<App />);
    expect(await screen.findByText("You have not been added to any channel yet.")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Analytical Engine" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create channel" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Browse channels/ })).toBeNull();
  });

  it("offers Browse to anyone else in no channel", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(null, { channels: [] }),
    });
    render(<App />);
    expect(await screen.findByText("You are not in any channel yet.")).toBeTruthy();
    expect(
      within(screen.getByRole("main")).getByRole("button", { name: "Browse channels" }),
    ).toBeTruthy();
  });

  it("shows the channels notice above the page", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(general, {}, "You are no longer in #plans, or it no longer exists."),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    expect(within(screen.getByRole("main")).getByRole("alert").textContent).toBe(
      "You are no longer in #plans, or it no longer exists.",
    );
  });

  it("leaves after the confirmation, and gives focus to the heading once the menu's button goes", async () => {
    const left = channelsView(general, { channels: [general, plans] });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      answerChannels: { leaveChannel: left },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "design" });
    const main = screen.getByRole("main");
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    expect(confirm.textContent).toContain("You can join it again from Browse channels.");
    await user.click(within(confirm).getByRole("button", { name: "Leave" }));
    expect(zeke.channelCalls).toEqual([
      { name: "leaveChannel", arguments: [adaAccount.id, engineId, design.id] },
    ]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const heading = await screen.findByRole("heading", { level: 1, name: "general" });
    // Nobody renames or leaves "general": the menu's button goes, so the heading takes the focus.
    expect(within(main).queryByRole("button", { name: "Channel actions" })).toBeNull();
    expect(document.activeElement).toBe(heading);
  });

  it("warns that leaving a private channel needs someone to add you back", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(plans),
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #plans?" });
    expect(confirm.textContent).toContain("You will need someone in it to add you back.");
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  });

  it("renames a channel with a name it shapes as people type", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Rename");
    const dialog = await screen.findByRole("dialog", { name: "Rename channel" });
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    expect(field instanceof HTMLInputElement && field.value).toBe("design");
    await user.clear(field);
    await user.type(field, "Art Room");
    expect(field instanceof HTMLInputElement && field.value).toBe("art-room");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.channelCalls).toEqual([
      { name: "renameChannel", arguments: [adaAccount.id, engineId, design.id, "art-room"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("The channel actions menu", () => {
  it("works from the keyboard, and gives focus back to its button", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
    });
    const user = userEvent.setup();
    render(<App />);
    const people = await screen.findByRole("button", { name: "3 people" });
    const actions = screen.getByRole("button", { name: "Channel actions" });
    people.focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Notifications" }));
    await user.tab();
    expect(document.activeElement).toBe(actions);

    // Escape closes the menu and puts focus back on its button.
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    expect(document.activeElement?.textContent).toBe("Rename");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(actions);

    // The arrows move between the items, and Enter chooses one.
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("menu");
    expect(document.activeElement?.textContent).toBe("Rename");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Leave channel");
    await user.keyboard("{ArrowUp}");
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Rename channel" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(actions);
  });

  it("gives focus back to its button after Leave's confirmation is cancelled", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Channel actions" }));
  });

  it("offers only what the person may do, and no menu when they may do neither", async () => {
    const user = userEvent.setup();
    // A member may leave a channel someone else created, but not rename it.
    const theirs = channel("c-theirs", "theirs");
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(theirs, { channels: [general, theirs] }),
    });
    const rendered = render(<App />);
    await user.click(await screen.findByRole("button", { name: "Channel actions" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Leave channel"]);
    rendered.unmount();

    // Nobody renames or leaves "general": no menu, only Notifications.
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    expect(await screen.findByRole("button", { name: "Notifications" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Channel actions" })).toBeNull();
  });
});

describe("A channel's people", () => {
  const people = [
    person(adaAccount.id, "Ada Lovelace", "owner", true),
    person("u-grace", "Grace Hopper", "member"),
    person("u-alan", "Alan Turing", "guest"),
  ];
  const withPeople = (selected: ChannelEncoded) =>
    channelsView(selected, { people: { channelId: selected.id, status: "loaded", people } });

  it("loads the people quietly when the channel opens, and shows them on the header button", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      members: membersView,
    });
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole("button", { name: "3 people" });
    await waitFor(() =>
      expect(zeke.quietPeopleLoads).toEqual([
        { accountId: adaAccount.id, workspaceId: engineId, channelId: design.id },
      ]),
    );
    // Until the people are there, the count stands alone beside an icon.
    expect(button.textContent).toBe("3");
    // The main process sends the view once they arrive.
    act(() => zeke.pushChannels(withPeople(design)));
    // Each person's initial, then the count; the button is still named by the count.
    expect(button.textContent).toBe("AGA3");
    expect(screen.getByRole("button", { name: "3 people" })).toBe(button);
    await user.click(button);
    expect(await screen.findByRole("complementary", { name: "Channel details" })).toBeTruthy();
  });

  it("shows nothing when the quiet load of the people fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      quietPeopleLoad: "fail",
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "3 people" });
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(zeke.quietPeopleLoads).toHaveLength(1);
    expect(within(screen.getByRole("main")).queryByRole("alert")).toBeNull();
    expect(button.textContent).toBe("3");
  });

  it("ignores people loaded for another channel", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design, {
        people: { channelId: plans.id, status: "loaded", people },
      }),
    });
    render(<App />);
    expect((await screen.findByRole("button", { name: "3 people" })).textContent).toBe("3");
  });

  it("loads the people and the workspace's members when it opens", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(design),
      members: membersView,
      answerChannels: { loadChannelPeople: withPeople(design) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    expect(zeke.channelCalls).toEqual([
      { name: "loadChannelPeople", arguments: [adaAccount.id, engineId, design.id] },
      // For "Message" beside each person, when the window has none yet.
      { name: "loadConversationCandidates", arguments: [adaAccount.id, engineId] },
    ]);
    expect(zeke.memberCalls).toEqual([{ name: "refreshMembers", arguments: [] }]);
    const list = await within(dialog).findByRole("list", { name: "People in this channel" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual([
      expect.stringContaining("Ada Lovelace"),
      expect.stringContaining("Grace Hopper"),
      expect.stringContaining("Alan Turing"),
    ]);
    expect(list.textContent).toContain("Guest");
  });

  it("adds someone who is not in the channel; an owner is offered guests, never expired ones", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [
            ...membersView.workspace!.members,
            member("u-linus", "Linus Torvalds", "guest"),
          ],
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    await user.click(within(dialog).getByRole("combobox", { name: "Person to add" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["Mary Somerville · Admin", "Linus Torvalds · Guest"]);
    await user.click(screen.getByRole("option", { name: "Linus Torvalds · Guest" }));
    await user.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "addToChannel",
      arguments: [adaAccount.id, engineId, design.id, "u-linus"],
    });
  });

  it("loads the workspace's members again when an add is refused", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: membersView,
      answerChannels: {
        addToChannel: channelsView(
          design,
          { people: { channelId: design.id, status: "loaded", people } },
          "That person is no longer in this workspace, or not in this channel.",
        ),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    await user.click(within(dialog).getByRole("combobox", { name: "Person to add" }));
    await user.click(await screen.findByRole("option", { name: "Mary Somerville · Admin" }));
    await user.click(within(dialog).getByRole("button", { name: "Add" }));
    // Once when the dialog opened, and again after the refusal.
    await waitFor(() =>
      expect(zeke.memberCalls).toEqual([
        { name: "refreshMembers", arguments: [] },
        { name: "refreshMembers", arguments: [] },
      ]),
    );
  });

  it("offers a member no guests to add", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: withPeople(design),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [
            ...membersView.workspace!.members,
            member("u-linus", "Linus Torvalds", "guest"),
          ],
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    await user.click(within(dialog).getByRole("combobox", { name: "Person to add" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["Mary Somerville · Admin"]);
    await user.keyboard("{Escape}");
  });

  it("still shows the people when the workspace's members cannot load", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: {
        ...membersView,
        workspace: { ...membersView.workspace!, status: "unreachable", members: [] },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    expect(within(dialog).getByRole("list", { name: "People in this channel" })).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Zeke could not load the people in this workspace, so you cannot add anyone right now.",
    );
  });

  it("removes someone only after the confirmation, and Cancel sends nothing", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: withPeople(design),
      members: membersView,
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "3 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    const remove = within(dialog).getByRole("button", { name: "Remove Grace Hopper from #design" });
    expect(within(dialog).queryByRole("button", { name: /Remove Ada Lovelace/ })).toBeNull();
    await user.click(remove);
    let confirm = await screen.findByRole("alertdialog", {
      name: "Remove Grace Hopper from #design?",
    });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.channelCalls.map((call) => call.name)).toEqual([
      "loadChannelPeople",
      "loadConversationCandidates",
    ]);

    await user.click(remove);
    confirm = await screen.findByRole("alertdialog", { name: "Remove Grace Hopper from #design?" });
    await user.click(within(confirm).getByRole("button", { name: "Remove" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "removeFromChannel",
      arguments: [adaAccount.id, engineId, design.id, "u-grace"],
    });
  });
});

/** The names of the buttons in `container`. */
const names = (container: HTMLElement) =>
  within(container)
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

/**
 * The header's buttons, and the items of its "Channel actions" menu when
 * it has one, which this opens and closes again.
 */
const headerActions = async (user: ReturnType<typeof userEvent.setup>, main: HTMLElement) => {
  const buttons = names(within(main).getByRole("banner"));
  if (!buttons.includes("Channel actions")) {
    return buttons;
  }
  await user.click(within(main).getByRole("button", { name: "Channel actions" }));
  const menu = await screen.findByRole("menu");
  const items = within(menu)
    .queryAllByRole("menuitem")
    .map((item) => item.textContent);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return [...buttons, ...items];
};

/**
 * The items of the Channels heading's "Add channels" menu, which this opens
 * and closes again: none when the heading has no such menu.
 */
const addChannelsItems = async (user: ReturnType<typeof userEvent.setup>) => {
  const heading = within(sidebar()).getByRole("region", { name: "Channels" });
  const add = within(heading).queryByRole("button", { name: "Add channels" });
  if (add === null) {
    return [];
  }
  await user.click(add);
  const menu = await screen.findByRole("menu");
  const items = within(menu)
    .queryAllByRole("menuitem")
    .map((item) => item.textContent);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return items;
};

/**
 * The buttons the person sees for `selected`, as `role`: in the sidebar's
 * Channels section, the channel header, and the channel details drawer's Members tab.
 */
const buttonsAs = async (role: WorkspaceRole, selected: ChannelEncoded) => {
  const people = [
    person(adaAccount.id, "Ada Lovelace", role, true),
    person("u-grace", "Grace Hopper", "member"),
    person("u-alan", "Alan Turing", "guest"),
  ];
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    channels: channelsView(selected, {
      channels: [general, selected],
      people: { channelId: selected.id, status: "loaded", people },
    }),
    members: membersView,
  });
  const user = userEvent.setup();
  const rendered = render(<App />);
  await screen.findByRole("heading", { level: 1, name: selected.name });
  await waitFor(channelList);
  const main = screen.getByRole("main");
  const inHeading = await addChannelsItems(user);
  const browseRow = within(sidebar()).queryByRole("button", { name: /^Browse channels/ });
  const inHeader = await headerActions(user, main);
  await user.click(within(main).getByRole("button", { name: "3 people" }));
  const dialog = await screen.findByRole("complementary", { name: "Channel details" });
  const inPeople = names(dialog);
  rendered.unmount();
  return {
    create: inHeading.includes("Create a channel"),
    browse: inHeading.includes("Browse channels") && browseRow !== null,
    rename: inHeader.includes("Rename"),
    leave: inHeader.includes("Leave channel"),
    removeGrace: inPeople.includes("Remove Grace Hopper from #" + selected.name),
    removeAlan: inPeople.includes("Remove Alan Turing from #" + selected.name),
    add: within(dialog).queryByRole("heading", { name: "Add people" }) !== null,
  };
};

describe("Which buttons show", () => {
  const theirs = channel("c-theirs", "theirs");
  const mine = channel("c-mine", "mine", { isCreator: true });

  it.each([
    // role, channel, create, browse, rename, leave, remove Grace (member), remove Alan (guest), add
    ["owner", general, true, true, false, false, false, true, true],
    ["owner", theirs, true, true, true, true, true, true, true],
    ["admin", general, true, true, false, false, false, true, true],
    ["admin", theirs, true, true, true, true, true, true, true],
    ["member", general, true, true, false, false, false, false, true],
    ["member", theirs, true, true, false, true, false, false, true],
    ["member", mine, true, true, true, true, true, true, true],
    ["guest", general, false, false, false, false, false, false, false],
    ["guest", theirs, false, false, false, true, false, false, false],
  ] as const)(
    "as %s in #%s",
    async (role, selected, create, browse, rename, leave, removeGrace, removeAlan, add) => {
      expect(await buttonsAs(role, selected)).toEqual({
        create,
        browse,
        rename,
        leave,
        removeGrace,
        removeAlan,
        add,
      });
    },
  );
});

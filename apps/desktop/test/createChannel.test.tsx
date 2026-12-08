// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspaceRole } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channel,
  channelsView,
  design,
  engineId,
  general,
  oneAccount,
  plans,
  slackView,
  workspacesAs,
} from "./channelFixtures.tsx";
import { adaAccount, installDialogShims, openCreateChannel, stubZeke } from "./fakeZeke.tsx";

/*
 * Create channel: one dialog from every way in, with a name shaped as
 * people type, an optional description, and Public or Private.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const findSidebar = () => screen.findByRole("complementary", { name: "Workspace" });

/** Opens Create channel as `role`, in a workspace connected to Slack or not. */
const createDialogFor = async (role: WorkspaceRole, connected: boolean) => {
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    channels: channelsView(),
    slack: slackView(connected),
  });
  const user = userEvent.setup();
  render(<App />);
  return openCreateChannel(user);
};

const created = channel("c-ideas", "big-ideas", { visibility: "private", isCreator: true });
const afterCreate = channelsView(created, { channels: [general, created, design, plans] });

describe("Create channel", () => {
  it("shapes the name as people type, and creates a private channel", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { createChannel: afterCreate },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await within(await findSidebar()).findByRole("button", { name: "Members" }));
    const dialog = await openCreateChannel(user);
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    await user.type(field, "Big Ideas");
    expect(field instanceof HTMLInputElement && field.value).toBe("big-ideas");
    expect(dialog.textContent).toContain("Lowercase letters, numbers, hyphens and underscores.");
    expect(dialog.textContent).toContain(
      "Anyone in the workspace can find and join it. This cannot be changed later.",
    );
    const choices = within(dialog).getByRole("radiogroup", { name: "Who can find it" });
    expect(
      within(choices)
        .getByRole("radio", { name: /Public/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(choices).getByRole("radio", { name: /Private/ }));
    expect(dialog.textContent).toContain(
      "Only people added to it can see it. This cannot be changed later.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(zeke.channelCalls).toEqual([
      { name: "loadConversationCandidates", arguments: [adaAccount.id, engineId] },
      { name: "createChannel", arguments: [adaAccount.id, engineId, "big-ideas", "private"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The new channel is shown, even from the members page.
    expect(screen.getByRole("heading", { level: 1, name: "big-ideas, private" })).toBeTruthy();
  });

  it("sends a description, trimmed, and counts its characters", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { createChannel: afterCreate },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreateChannel(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "big-ideas");
    const description = within(dialog).getByRole("textbox", { name: "Description (optional)" });
    expect(dialog.textContent).toContain("0/250");
    await user.type(description, "  Plans for later  ");
    expect(dialog.textContent).toContain("15/250");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "createChannel",
      arguments: [adaAccount.id, engineId, "big-ideas", "public", "Plans for later"],
    });
  });

  it("sends no description when only spaces were typed", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { createChannel: afterCreate },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreateChannel(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "big-ideas");
    await user.type(within(dialog).getByRole("textbox", { name: "Description (optional)" }), "   ");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "createChannel",
      arguments: [adaAccount.id, engineId, "big-ideas", "public"],
    });
  });

  it("says when a description is too long, and sends nothing", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreateChannel(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "big-ideas");
    const description = within(dialog).getByRole("textbox", { name: "Description (optional)" });
    await user.click(description);
    await user.paste("a".repeat(251));
    expect(dialog.textContent).toContain("251/250");
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "A description can be up to 250 characters.",
    );
    expect(description.getAttribute("aria-invalid")).toBe("true");
    const create = within(dialog).getByRole("button", { name: "Create" });
    expect(create.hasAttribute("disabled") || create.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    expect(zeke.channelCalls).toEqual([]);
  });

  it("starts empty and public each time it opens", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    let dialog = await openCreateChannel(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "ideas");
    await user.type(within(dialog).getByRole("textbox", { name: "Description (optional)" }), "x");
    await user.click(within(dialog).getByRole("radio", { name: /Private/ }));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    dialog = await openCreateChannel(user);
    expect(within(dialog).getByRole("textbox", { name: "Channel name" })).toHaveProperty(
      "value",
      "",
    );
    expect(within(dialog).getByRole("textbox", { name: "Description (optional)" })).toHaveProperty(
      "value",
      "",
    );
    expect(
      within(dialog)
        .getByRole("radio", { name: /Public/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("says what is wrong with a name before sending it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreateChannel(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "-ideas!");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "A channel name needs 1 to 80 lowercase letters, numbers, hyphens or underscores, and starts with a letter or number.",
    );
    expect(zeke.channelCalls).toEqual([]);
  });

  it("stays open with what was typed when the name is taken", async () => {
    const taken = "Another channel in this workspace already has this name.";
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: { createChannel: channelsView(general, {}, taken) },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openCreateChannel(user);
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    await user.type(field, "plans");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(taken);
    expect(screen.getByRole("dialog", { name: "Create channel" })).toBeTruthy();
    expect(field instanceof HTMLInputElement && field.value).toBe("plans");
  });

  describe("in a workspace connected to Slack", () => {
    it("says the channel stays in Zeke, and where an admin links it", async () => {
      const dialog = await createDialogFor("admin", true);
      expect(dialog.textContent).toContain(
        "This channel is only in Zeke. To sync it with a Slack channel, link it in Settings › Slack.",
      );
    });

    it("tells a member that an owner or admin can sync it", async () => {
      const dialog = await createDialogFor("member", true);
      expect(dialog.textContent).toContain(
        "This channel is only in Zeke. An owner or admin can sync it with a Slack channel.",
      );
      expect(dialog.textContent).not.toContain("Settings › Slack");
    });

    it("says nothing of Slack when the workspace is not connected", async () => {
      const dialog = await createDialogFor("owner", false);
      expect(dialog.textContent).not.toContain("Slack");
    });
  });
});

describe("The ways into Create channel and Browse channels", () => {
  it("are in the rail's Create or join menu, each opening its own", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Create or join" }));
    await user.click(await screen.findByRole("menuitem", { name: "Create a channel" }));
    expect(await screen.findByRole("dialog", { name: "Create channel" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Create or join" }));
    await user.click(await screen.findByRole("menuitem", { name: "Browse channels" }));
    expect(await screen.findByRole("main", { name: "Browse channels" })).toBeTruthy();
  });

  it("are in the sidebar's Add channels menu, Browse opening the page", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await within(await findSidebar()).findByRole("button", { name: "Add channels" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Browse channels" }));
    expect(await screen.findByRole("main", { name: "Browse channels" })).toBeTruthy();
  });

  it("open Create channel from the Browse channels page", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await within(await findSidebar()).findByRole("button", { name: /^Browse channels/ }),
    );
    const page = await screen.findByRole("main", { name: "Browse channels" });
    await user.click(within(page).getByRole("button", { name: "Create channel" }));
    expect(await screen.findByRole("dialog", { name: "Create channel" })).toBeTruthy();
  });

  it("creates a channel from DMs via the rail menu and navigates Home to show it", async () => {
    const shipRoom = channel("c-ship-room", "ship-room");
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      answerChannels: {
        createChannel: channelsView(shipRoom, { channels: [general, shipRoom] }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "DMs" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Direct messages" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Create or join" }));
    await user.click(await screen.findByRole("menuitem", { name: "Create a channel" }));
    const dialog = await screen.findByRole("dialog", { name: "Create channel" });
    await user.type(within(dialog).getByRole("textbox", { name: "Channel name" }), "ship-room");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("heading", { level: 1, name: "ship-room" })).toBeTruthy();
  });

  it("are none for a guest: no menu items, no sidebar row", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("guest"), channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await findSidebar();
    await within(sidebar).findByRole("list", { name: "Channels" });
    expect(within(sidebar).queryByRole("button", { name: "Add channels" })).toBeNull();
    expect(within(sidebar).queryByRole("button", { name: /^Browse channels/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create or join" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Create a channel" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Browse channels" })).toBeNull();
  });
});

// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessageRetentionEstimateAnswerEncoded,
  MessageRetentionSaveAnswerEncoded,
  MessagesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * "Keep messages" in the window: Settings › Messages' History group, the
 * confirmation a shorter choice asks first (its words with the estimate,
 * capped, still counting, and a save that failed), a channel's "Keep
 * messages" submenu, and the line at the top of a channel's history. The
 * fake main process records the calls.
 */

installDialogShims();

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "11111111-1111-4111-8111-111111111111";
const generalId = "22222222-2222-4222-8222-222222222222";
type Role = "owner" | "admin" | "member";
type Keep = "forever" | "2y" | "1y" | "6m" | "90d" | "30d" | "7d";

const workspacesAs = (role: Role, messageRetention?: Keep): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [
        {
          id: engineId,
          name: "Analytical Engine",
          role,
          ...(messageRetention === undefined ? {} : { messageRetention }),
        },
      ],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

const channelsWith = (retention?: { own: Keep | null; keep: Keep }): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [
      {
        id: generalId,
        name: "general",
        visibility: "public",
        isGeneral: true,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: null,
        ...(retention === undefined ? {} : { messageRetention: retention }),
      },
    ],
    selectedChannelId: generalId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const emptyGeneral: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: generalId,
    status: "loaded",
    messages: [],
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
};

const withOneMessage: MessagesViewEncoded = {
  ...emptyGeneral,
  channel: emptyGeneral.channel && {
    ...emptyGeneral.channel,
    messages: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        sequence: 1,
        position: 1,
        author: { userId: "u-grace", name: "Grace Hopper" },
        isOwn: false,
        text: "Hello",
        sentAt: "2026-11-25T11:00:00.000Z",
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
      },
    ],
  },
};

const renderApp = (
  options: {
    role?: Role;
    workspaceKeep?: Keep;
    channel?: { own: Keep | null; keep: Keep };
    estimate?: () => Promise<MessageRetentionEstimateAnswerEncoded>;
    save?: () => Promise<MessageRetentionSaveAnswerEncoded>;
    withMessage?: boolean;
  } = {},
) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(options.role ?? "owner", options.workspaceKeep),
    channels: channelsWith(options.channel),
    messages: options.withMessage === true ? withOneMessage : emptyGeneral,
    ...(options.estimate === undefined ? {} : { estimateRetention: options.estimate }),
    ...(options.save === undefined ? {} : { saveRetention: options.save }),
  });
  render(<App />);
  return zeke;
};

const openMessagesSettings = async (zeke: ReturnType<typeof renderApp>) => {
  await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
  act(() => zeke.pushOpenSettings("messages"));
  return screen.findByRole("main", { name: "Messages" });
};

const chooseInSelect = async (
  user: ReturnType<typeof userEvent.setup>,
  page: HTMLElement,
  name: string,
) => {
  await user.click(within(page).getByRole("combobox", { name: "Keep messages" }));
  await user.click(await screen.findByRole("option", { name }));
};

const estimateOf =
  (
    messages: number,
    files: number,
    bytes: number,
    capped = false,
  ): (() => Promise<MessageRetentionEstimateAnswerEncoded>) =>
  () =>
    Promise.resolve({ _tag: "MessageRetentionEstimate", messages, files, bytes, capped });

describe("Keep messages in Settings", () => {
  it("shows the workspace's choice, Forever by default, to an owner", async () => {
    const zeke = renderApp();
    const page = await openMessagesSettings(zeke);
    expect(within(page).getByRole("heading", { name: "History" })).toBeTruthy();
    const select = within(page).getByRole("combobox", { name: "Keep messages" });
    expect(select.textContent).toContain("Forever");
    expect(select.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      document.getElementById(select.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe(
      "Older messages and their files are deleted for everyone, in channels, direct messages and notes. A channel can choose its own. Slack keeps its copies.",
    );
  });

  it("keeps its choice while a shorter one asks, with no warning from React or the select", async () => {
    // History and Storage are siblings of one workspace: each needs a key
    // of its own. The select moves only with the server's answer, and says
    // so to UI SDK (`details.cancel()`) rather than leaving its value behind.
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    const zeke = renderApp({ estimate: estimateOf(1, 0, 0) });
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "90 days");
    const dialog = await screen.findByRole("alertdialog", { name: "Keep messages for 90 days?" });
    expect(within(page).getByRole("combobox", { name: "Keep messages" }).textContent).toContain(
      "Forever",
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    // UI SDK says a value left behind a second after the press.
    await act(() => new Promise((resolve) => setTimeout(resolve, 1100)));
    const said = [...error.mock.calls, ...warn.mock.calls].map((call) => String(call[0]));
    expect(said.filter((line) => /same key|\[ui-sdk\]/.test(line))).toEqual([]);
  });

  it("is not offered to someone who may not change it", async () => {
    // A member's section says so; the server decides in any case.
    const zeke = renderApp({ role: "member" });
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("messages"));
    await waitFor(() =>
      expect(screen.queryByRole("combobox", { name: "Keep messages" })).toBeNull(),
    );
  });

  it("saves a longer choice at once, with no confirmation", async () => {
    const zeke = renderApp({ workspaceKeep: "90d" });
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "1 year");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.retentionCalls).toEqual([
      { name: "setWorkspaceMessageRetention", workspaceId: engineId, keep: "1y" },
    ]);
  });

  it("asks first for a shorter choice, saying what will be deleted, then saves", async () => {
    const zeke = renderApp({ estimate: estimateOf(2400, 31, 1_200_000) });
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "90 days");
    const dialog = await screen.findByRole("alertdialog", { name: "Keep messages for 90 days?" });
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "About 2,400 messages and 31 files (1.2 MB) older than 90 days will be deleted for everyone in Analytical Engine, starting within the hour. This can't be undone.",
      ),
    );
    expect(dialog.textContent).toContain("Channels with their own setting keep it.");
    expect(zeke.retentionCalls).toEqual([
      { name: "estimateMessageRetention", workspaceId: engineId, channelId: null, keep: "90d" },
    ]);
    await user.click(within(dialog).getByRole("button", { name: "Delete older messages" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.retentionCalls.at(-1)).toEqual({
      name: "setWorkspaceMessageRetention",
      workspaceId: engineId,
      keep: "90d",
    });
  });

  it("says it without numbers while counting, and Cancel saves nothing", async () => {
    // The default estimate never answers.
    const zeke = renderApp();
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "7 days");
    const dialog = await screen.findByRole("alertdialog", { name: "Keep messages for 7 days?" });
    expect(within(dialog).getByRole("status").textContent).toBe("Counting…");
    // Nothing is confirmed while it counts.
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Delete older messages" })
        .disabled,
    ).toBe(true);
    expect(dialog.textContent).toContain(
      "Messages older than 7 days will be deleted for everyone in Analytical Engine",
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.retentionCalls.map((call) => call.name)).toEqual(["estimateMessageRetention"]);
  });

  it("says more than the cap when the estimate stopped counting, and nothing older yet", async () => {
    const zeke = renderApp({ estimate: estimateOf(100_000, 0, 0, true) });
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "30 days");
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "More than 100,000 messages and their files older than 30 days",
      ),
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("lets the choice go on once an estimate that failed says it without numbers", async () => {
    const zeke = renderApp({ estimate: () => Promise.reject(new Error("offline")) });
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "7 days");
    const dialog = await screen.findByRole("alertdialog", { name: "Keep messages for 7 days?" });
    const confirm = within(dialog).getByRole<HTMLButtonElement>("button", {
      name: "Delete older messages",
    });
    await waitFor(() => expect(within(dialog).queryByRole("status")).toBeNull());
    expect(confirm.disabled).toBe(false);
    expect(dialog.textContent).toContain(
      "Messages older than 7 days will be deleted for everyone in Analytical Engine",
    );
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.retentionCalls.at(-1)).toEqual({
      name: "setWorkspaceMessageRetention",
      workspaceId: engineId,
      keep: "7d",
    });
  });

  it("stays open saying why when the save failed", async () => {
    const zeke = renderApp({
      estimate: estimateOf(0, 0, 0),
      save: () =>
        Promise.resolve({
          _tag: "MessageRetentionSaveAnswer",
          saved: false,
          problem: "Zeke could not reach the server. Check your connection, then try again.",
        }),
    });
    const page = await openMessagesSettings(zeke);
    const user = userEvent.setup();
    await chooseInSelect(user, page, "6 months");
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "No messages in Analytical Engine are older than 6 months yet.",
      ),
    );
    await user.click(within(dialog).getByRole("button", { name: "Delete older messages" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server. Check your connection, then try again.",
    );
    expect(screen.getByRole("alertdialog")).toBe(dialog);
  });
});

const openSubmenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: "Channel actions" }));
  await user.click(await screen.findByRole("menuitem", { name: /Keep messages/ }));
  return screen.findAllByRole("menu").then((menus) => menus.at(-1)!);
};

describe("Keep messages in a channel's menu", () => {
  it("lists the workspace's setting and the choices, the current one checked", async () => {
    renderApp({ workspaceKeep: "1y", channel: { own: null, keep: "1y" } });
    const user = userEvent.setup();
    const submenu = await openSubmenu(user);
    const items = within(submenu).getAllByRole("menuitemradio");
    expect(items.map((item) => item.textContent)).toEqual([
      "Workspace setting· 1 year",
      "Forever",
      "2 years",
      "1 year",
      "6 months",
      "90 days",
      "30 days",
      "7 days",
    ]);
    expect(items[0]?.getAttribute("aria-checked")).toBe("true");
    // The footer is no item: the list is described by it, for a screen reader.
    const describedBy = submenu.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      "Owners and admins only. Shortening asks first.",
    );
  });

  it("saves a longer choice at once, and asks first for a shorter one", async () => {
    const zeke = renderApp({
      channel: { own: "30d", keep: "30d" },
      estimate: estimateOf(12, 0, 0),
    });
    const user = userEvent.setup();
    let submenu = await openSubmenu(user);
    // Following the workspace (Forever) keeps more: no confirmation.
    await user.click(within(submenu).getByRole("menuitemradio", { name: /Workspace setting/ }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.retentionCalls).toEqual([
      {
        name: "setChannelMessageRetention",
        workspaceId: engineId,
        channelId: generalId,
        keep: null,
      },
    ]);
    submenu = await openSubmenu(user);
    await user.click(within(submenu).getByRole("menuitemradio", { name: "7 days" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Keep messages in #general for 7 days?",
    });
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "About 12 messages older than 7 days will be deleted for everyone in #general",
      ),
    );
    await user.click(within(dialog).getByRole("button", { name: "Delete older messages" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.retentionCalls.slice(1)).toEqual([
      { name: "estimateMessageRetention", workspaceId: engineId, channelId: generalId, keep: "7d" },
      {
        name: "setChannelMessageRetention",
        workspaceId: engineId,
        channelId: generalId,
        keep: "7d",
      },
    ]);
  });

  it("follows a workspace change that arrives after its channel list", async () => {
    // The channel list said 30 days while the workspace kept 30 days.
    const zeke = renderApp({ workspaceKeep: "30d", channel: { own: null, keep: "30d" } });
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushWorkspaces(workspacesAs("owner", "1y")));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Channel actions" }));
    const trigger = await screen.findByRole("menuitem", { name: /Keep messages/ });
    expect(trigger.textContent).toContain("1 year");
    await user.click(trigger);
    const submenu = (await screen.findAllByRole("menu")).at(-1)!;
    expect(
      within(submenu).getByRole("menuitemradio", { name: /Workspace setting/ }).textContent,
    ).toBe("Workspace setting· 1 year");
    // Six months is shorter than the year it keeps now (though longer than
    // the 30 days its channel list said): it asks first.
    await user.click(within(submenu).getByRole("menuitemradio", { name: "6 months" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Keep messages in #general for 6 months?" }),
    ).toBeTruthy();
  });

  it("is not offered to a member", async () => {
    renderApp({ role: "member", channel: { own: null, keep: "forever" } });
    // A member in #general may do nothing else there: no menu at all.
    await screen.findByRole("button", { name: "Notifications" });
    expect(screen.queryByRole("button", { name: "Channel actions" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Keep messages/ })).toBeNull();
  });
});

describe("The line at the top of a channel's history", () => {
  it("says how long messages are kept, for everyone", async () => {
    renderApp({ role: "member", channel: { own: "30d", keep: "30d" }, withMessage: true });
    expect((await screen.findByText("Messages here are kept for 30 days")).tagName).toBe("P");
  });

  it("follows a workspace change that arrives after the channel list", async () => {
    const zeke = renderApp({
      role: "member",
      workspaceKeep: "30d",
      channel: { own: null, keep: "30d" },
      withMessage: true,
    });
    await screen.findByText("Messages here are kept for 30 days");
    act(() => zeke.pushWorkspaces(workspacesAs("member", "1y")));
    expect(await screen.findByText("Messages here are kept for 1 year")).toBeTruthy();
    act(() => zeke.pushWorkspaces(workspacesAs("member", "forever")));
    await waitFor(() => expect(screen.queryByText(/kept for/)).toBeNull());
  });

  it("says nothing for Forever", async () => {
    renderApp({ role: "member", channel: { own: null, keep: "forever" }, withMessage: true });
    await screen.findByText("Hello");
    expect(screen.queryByText(/kept for/)).toBeNull();
  });
});

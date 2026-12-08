// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  NotificationSettingsViewEncoded,
  UnreadViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  graceAccount,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * The notification settings in the window: Settings' Notifications
 * section, which the account menu opens, and the "Notify me about" group
 * of a channel's or a conversation's "…" menu. Checked through what a
 * screen reader gets.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

type Account = NotificationSettingsViewEncoded["accounts"][number];

const adaSettings = (extra: Partial<Account> = {}): NotificationSettingsViewEncoded => ({
  _tag: "NotificationSettingsView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      notifyAbout: "direct-and-mentions",
      showMessage: true,
      playSound: true,
      notifyReactions: true,
      pausedUntil: null,
      saving: false,
      notice: null,
      ...extra,
    },
  ],
});

/**
 * Opens Settings at Notifications from the account menu, and resolves to
 * the part of the section about `account`.
 */
async function openNotifications(
  user: ReturnType<typeof userEvent.setup>,
  account: { name: string; email: string } = adaAccount,
) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: "Notifications" }));
  const page = await screen.findByRole("main", { name: "Notifications" });
  return within(page).getByRole("region", { name: `For ${account.name} (${account.email})` });
}

describe("Settings' Notifications section", () => {
  it("opens from the account menu, says whose settings they are, and saves each change whole at once", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings(),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNotifications(user);
    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(sections).getByRole("button", { name: "Notifications" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.getByRole("main", { name: "Notifications" }).textContent).toContain(
      'These apply to every workspace on this account, on all your computers. A channel can have its own setting, from its "…" menu.',
    );
    const group = within(dialog).getByRole("radiogroup", { name: "Notify me about" });
    expect(
      within(group)
        .getByRole("radio", { name: "Direct messages and mentions" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    await user.click(within(group).getByRole("radio", { name: "All new messages" }));
    expect(zeke.notificationSettingsCalls).toEqual([
      {
        accountId: adaAccount.id,
        settings: {
          notifyAbout: "all",
          showMessage: true,
          playSound: true,
          notifyReactions: true,
          pausedUntil: null,
        },
      },
    ]);

    const show = within(dialog).getByRole("switch", {
      name: "Show the message in each notification",
    });
    expect(show.getAttribute("aria-describedby")).not.toBeNull();
    expect(dialog.textContent).toContain("Off: only who wrote and where.");
    await user.click(show);
    await user.click(within(dialog).getByRole("switch", { name: "Play a sound" }));
    expect(zeke.notificationSettingsCalls.slice(1)).toEqual([
      {
        accountId: adaAccount.id,
        settings: {
          notifyAbout: "all",
          showMessage: false,
          playSound: true,
          notifyReactions: true,
          pausedUntil: null,
        },
      },
      {
        accountId: adaAccount.id,
        settings: {
          notifyAbout: "all",
          showMessage: false,
          playSound: false,
          notifyReactions: true,
          pausedUntil: null,
        },
      },
    ]);
  });

  it("has Reactions to my messages after Play a sound, saved whole like the others", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings(),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNotifications(user);
    const switches = within(dialog).getAllByRole("switch");
    expect(switches).toHaveLength(3);
    const reactions = within(dialog).getByRole("switch", { name: "Reactions to my messages" });
    expect(switches[2]).toBe(reactions);
    expect(reactions.getAttribute("aria-checked")).toBe("true");
    const hint = document.getElementById(reactions.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe("A notification when someone reacts to a message you wrote.");
    await user.click(reactions);
    expect(zeke.notificationSettingsCalls).toEqual([
      {
        accountId: adaAccount.id,
        settings: {
          notifyAbout: "direct-and-mentions",
          showMessage: true,
          playSound: true,
          notifyReactions: false,
          pausedUntil: null,
        },
      },
    ]);
    // Off as the main process says: shown off, and turned on again whole.
    act(() => zeke.pushNotificationSettings(adaSettings({ notifyReactions: false })));
    await waitFor(() => expect(reactions.getAttribute("aria-checked")).toBe("false"));
    await user.click(reactions);
    expect(zeke.notificationSettingsCalls.at(-1)?.settings.notifyReactions).toBe(true);
  });

  it("offers no reactions switch before the settings have loaded", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings({ status: "loading" }),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNotifications(user);
    expect(within(dialog).queryByRole("switch", { name: "Reactions to my messages" })).toBeNull();
  });

  it("keeps every control enabled while a save is out, so the arrow keys walk the group", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings({
        saving: true,
        notice: "Zeke could not save your notification settings. Try again.",
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNotifications(user);
    const group = within(dialog).getByRole("radiogroup", { name: "Notify me about" });
    const sound = within(dialog).getByRole("switch", { name: "Play a sound" });
    expect(sound.getAttribute("aria-disabled")).not.toBe("true");
    expect(sound.hasAttribute("disabled")).toBe(false);
    // Each key press while saves are out still chooses and asks for a save;
    // the main process sends the newest after the one out.
    within(group).getByRole("radio", { name: "Direct messages and mentions" }).focus();
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{ArrowDown}");
    expect(zeke.notificationSettingsCalls.map((call) => call.settings.notifyAbout)).toEqual([
      "nothing",
      "all",
    ]);
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Zeke could not save your notification settings. Try again.",
    );
  });

  it("says so, with Try again, for an account the server could not be reached for", async () => {
    const zeke = stubZeke({
      view: { ...oneAccount, accounts: [{ ...adaAccount, status: "unreachable" }] },
      workspaces,
      notificationSettings: { _tag: "NotificationSettingsView", accounts: [] },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNotifications(user);
    expect(dialog.textContent).toContain("Zeke could not load your notification settings.");
    expect(within(dialog).queryByRole("status")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(zeke.notificationSettingsReloads).toEqual([adaAccount.id]));
  });

  it("says so while loading, and when the settings could not be loaded", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings({ status: "loading" }),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openNotifications(user);
    expect(within(dialog).getByRole("status").textContent).toContain("Loading");
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();

    zeke.pushNotificationSettings(adaSettings({ status: "unreachable" }));
    await waitFor(() =>
      expect(dialog.textContent).toContain("Zeke could not load your notification settings."),
    );
    expect(within(dialog).queryByRole("switch")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(zeke.notificationSettingsReloads).toEqual([adaAccount.id]));
  });
  it("has a part for each account not signed out, each saving for its own account", async () => {
    const signedOut = {
      id: "linus-id",
      name: "Linus Torvalds",
      email: "linus@test.invalid",
      status: "signed-out",
    } as const;
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, graceAccount, signedOut] },
      workspaces,
      notificationSettings: {
        _tag: "NotificationSettingsView",
        accounts: [
          ...adaSettings().accounts,
          { ...adaSettings().accounts[0]!, accountId: graceAccount.id, status: "unreachable" },
        ],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    // Opened from Settings itself: the section is one of its sections.
    act(() => zeke.pushOpenSettings("general"));
    const sections = await screen.findByRole("navigation", { name: "Settings sections" });
    await user.click(within(sections).getByRole("button", { name: "Notifications" }));
    const page = await screen.findByRole("main", { name: "Notifications" });
    // Each account's line is the heading of its part, at the level of a
    // group in a section, so heading navigation names the accounts; each
    // part's radio group is named by its own "Notify me about" heading.
    expect(
      within(page)
        .getAllByRole("heading", { level: 2 })
        .map((heading) => heading.textContent),
    ).toEqual(["For Ada Lovelace (ada@test.invalid)", "For Grace Hopper (grace@test.invalid)"]);
    const part = (account: { name: string; email: string }) =>
      within(page).getByRole("region", { name: `For ${account.name} (${account.email})` });
    const ada = part(adaAccount);
    const adaGroup = within(ada).getByRole("radiogroup", { name: "Notify me about" });
    expect(adaGroup.getAttribute("aria-label")).toBeNull();
    expect(document.getElementById(adaGroup.getAttribute("aria-labelledby") ?? "")?.tagName).toBe(
      "H3",
    );

    // Grace's settings could not be loaded: Try again asks for hers.
    expect(part(graceAccount).textContent).toContain(
      "Zeke could not load your notification settings.",
    );
    await user.click(within(part(graceAccount)).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(zeke.notificationSettingsReloads).toEqual([graceAccount.id]));

    // Loaded, each part saves for its own account.
    act(() =>
      zeke.pushNotificationSettings({
        _tag: "NotificationSettingsView",
        accounts: [
          ...adaSettings().accounts,
          { ...adaSettings().accounts[0]!, accountId: graceAccount.id, notifyAbout: "all" },
        ],
      }),
    );
    const graceSound = await within(part(graceAccount)).findByRole("switch", {
      name: "Play a sound",
    });
    await user.click(graceSound);
    await user.click(within(part(adaAccount)).getByRole("switch", { name: "Play a sound" }));
    expect(zeke.notificationSettingsCalls).toEqual([
      {
        accountId: graceAccount.id,
        settings: {
          notifyAbout: "all",
          showMessage: true,
          playSound: false,
          notifyReactions: true,
          pausedUntil: null,
        },
      },
      {
        accountId: adaAccount.id,
        settings: {
          notifyAbout: "direct-and-mentions",
          showMessage: true,
          playSound: false,
          notifyReactions: true,
          pausedUntil: null,
        },
      },
    ]);
    // The footnote is said once, under every part.
    expect(page.textContent?.split("These apply to every workspace").length).toBe(2);
  });

  it("is not in the account menu of an account that is signed out", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "signed-out" }] },
      workspaces,
      notificationSettings: adaSettings(),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    await screen.findByRole("menuitem", { name: "Settings" });
    expect(screen.queryByRole("menuitem", { name: "Notifications" })).toBeNull();
  });
});

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

const channel = (
  id: string,
  name: string,
  extra: Partial<ChannelEncoded> = {},
): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
  ...extra,
});

const general = channel("c-general", "general");
const lounge = channel("c-lounge", "lounge", { isInChannel: false, memberCount: 1 });

const conversationWith = (
  id: string,
  others: ReadonlyArray<{ userId: string; name: string }>,
): ChannelEncoded => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: others.length + 1,
  conversation: {
    people: [{ userId: adaAccount.id, name: "Ada Lovelace" }, ...others].map((person) => ({
      ...person,
      isYou: person.userId === adaAccount.id,
      isInWorkspace: true,
    })),
    isNotes: others.length === 0,
    lastEntryAt: null,
  },
});

const withGrace = conversationWith("d-grace", [{ userId: "u-grace", name: "Grace Hopper" }]);
const notes = conversationWith("d-notes", []);

const channelsView = (
  selected: ChannelEncoded,
  extra: Partial<WorkspaceChannels> = {},
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, notes, withGrace],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
    ...extra,
  },
});

const unreadWith = (
  notifySettings: UnreadViewEncoded["workspaces"][number]["notifySettings"],
): UnreadViewEncoded => ({
  _tag: "UnreadView",
  workspaces: [{ accountId: adaAccount.id, workspaceId: engineId, channels: [], notifySettings }],
  newLine: null,
});

describe("The channel's Notify me about", () => {
  it("shows the setting ticked for a member who may neither rename nor leave, and sets another", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView(general),
      unread: unreadWith([{ channelId: general.id, setting: "mentions" }]),
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "general" });
    await user.click(await screen.findByRole("button", { name: "Channel actions" }));
    const menu = await screen.findByRole("menu");
    const group = within(menu).getByRole("group", { name: "Notify me about" });
    const choices = within(group).getAllByRole("menuitemradio");
    expect(choices.map((choice) => choice.textContent)).toEqual([
      "My usual setting",
      "All new messages",
      "Mentions only",
      "Nothing (mute)",
    ]);
    expect(
      within(group)
        .getByRole("menuitemradio", { name: "Mentions only" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    await user.click(within(group).getByRole("menuitemradio", { name: "Nothing (mute)" }));
    expect(zeke.channelNotifyCalls).toEqual([
      {
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelId: general.id,
        setting: "nothing",
      },
    ]);
  });

  it("is not offered in a public channel the person only reads", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView(lounge, { viewedChannel: lounge }),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "lounge" });
    expect(screen.queryByRole("button", { name: "Channel actions" })).toBeNull();
  });

  it("is offered in a direct message without Mentions only, and not in the notes", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces, channels: channelsView(withGrace) });
    const user = userEvent.setup();
    const rendered = render(<App />);
    await user.click(await screen.findByRole("button", { name: "Conversation actions" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitemradio")
        .map((choice) => choice.textContent),
    ).toEqual(["My usual setting", "All new messages", "Nothing (mute)"]);
    expect(
      within(menu)
        .getByRole("menuitemradio", { name: "My usual setting" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(menu).getByRole("menuitemradio", { name: "All new messages" }));
    expect(zeke.channelNotifyCalls).toEqual([
      { accountId: adaAccount.id, workspaceId: engineId, channelId: withGrace.id, setting: "all" },
    ]);
    rendered.unmount();

    stubZeke({ view: oneAccount, workspaces, channels: channelsView(notes) });
    render(<App />);
    await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(screen.getByRole("main").textContent).toContain("Ada Lovelace"));
    expect(screen.queryByRole("button", { name: "Conversation actions" })).toBeNull();
  });
});

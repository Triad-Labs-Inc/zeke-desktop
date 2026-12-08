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
import { formatUntil } from "../src/renderer/lib/days.ts";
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
 * section, which the account menu opens, with its Pause notifications and
 * Channel overrides, and the "Notify me about" group of a channel's or a
 * conversation's Notifications menu. Checked through what a screen reader
 * gets.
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
      "These apply to every workspace on this account, on all your computers. A channel or direct message can have its own setting, from the Notifications button in its header.",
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
    await user.click(await screen.findByRole("button", { name: "Notifications: Mentions only" }));
    const menu = await screen.findByRole("menu", { name: "Notifications: Mentions only" });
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
    expect(screen.queryByRole("button", { name: /^Notifications/ })).toBeNull();
  });

  it("is offered in a direct message without Mentions only, and not in the notes", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces, channels: channelsView(withGrace) });
    const user = userEvent.setup();
    const rendered = render(<App />);
    await user.click(await screen.findByRole("button", { name: "Notifications" }));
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
    expect(screen.queryByRole("button", { name: /^Notifications/ })).toBeNull();
  });
});

describe("Pause notifications in Settings", () => {
  it("pauses for a preset, saving the settings whole with the pause's end", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces, notificationSettings: adaSettings() });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    expect(
      within(part).getByRole("heading", { level: 3, name: "Pause notifications" }),
    ).toBeTruthy();
    const presets = within(part).getByRole("group", { name: "Pause notifications" });
    expect(
      document.getElementById(presets.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("No notification shows or sounds until then. Unread badges stay.");
    expect(
      within(presets)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["30 min", "1 hour", "Until tomorrow"]);
    expect(within(part).queryByRole("button", { name: "Resume" })).toBeNull();
    const before = Date.now();
    await user.click(within(presets).getByRole("button", { name: "30 min" }));
    const after = Date.now();
    const saved = zeke.notificationSettingsCalls[0]!;
    expect({ ...saved.settings, pausedUntil: null }).toEqual({
      notifyAbout: "direct-and-mentions",
      showMessage: true,
      playSound: true,
      notifyReactions: true,
      pausedUntil: null,
    });
    const end = Date.parse(saved.settings.pausedUntil ?? "");
    expect(end).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(end).toBeLessThanOrEqual(after + 30 * 60_000);
    // The fake main process answers with the saved settings: now paused.
    expect(await within(part).findByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("while paused, says until when, and Resume ends the pause", async () => {
    const pausedUntil = new Date(Date.now() + 90 * 60_000).toISOString();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings({ pausedUntil }),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    expect(within(part).getByRole("status").textContent).toBe(
      `Paused until ${formatUntil(pausedUntil, Date.now())}`,
    );
    // Another preset still pauses again from now.
    expect(within(part).getByRole("button", { name: "1 hour" })).toBeTruthy();
    await user.click(within(part).getByRole("button", { name: "Resume" }));
    expect(zeke.notificationSettingsCalls.map((call) => call.settings.pausedUntil)).toEqual([null]);
    await waitFor(() => expect(within(part).queryByRole("button", { name: "Resume" })).toBeNull());
  });

  it("moves the focus to the first preset once Resume's pause has ended", async () => {
    const pausedUntil = new Date(Date.now() + 90 * 60_000).toISOString();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings({ pausedUntil }),
      // The main process answers later, with a push.
      answerSaveNotificationSettings: adaSettings({ pausedUntil }),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    await user.click(within(part).getByRole("button", { name: "Resume" }));
    expect(zeke.notificationSettingsCalls.map((call) => call.settings.pausedUntil)).toEqual([null]);
    act(() => zeke.pushNotificationSettings(adaSettings({ pausedUntil: null })));
    const presets = within(part).getByRole("group", { name: "Pause notifications" });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(presets).getByRole("button", { name: "30 min" })),
    );
    expect(within(part).queryByRole("button", { name: "Resume" })).toBeNull();
  });

  it("shows a pause that has ended as not paused", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings({
        pausedUntil: new Date(Date.now() - 60_000).toISOString(),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    expect(within(part).queryByRole("button", { name: "Resume" })).toBeNull();
    expect(part.textContent).not.toContain("Paused until");
    expect(within(part).getByRole("button", { name: "30 min" })).toBeTruthy();
  });
});

describe("Channel overrides in Settings", () => {
  const compilersId = "w-compilers";
  const twoWorkspaces: WorkspacesViewEncoded = {
    ...workspaces,
    accounts: [
      {
        accountId: adaAccount.id,
        status: "loaded",
        workspaces: [
          { id: engineId, name: "Analytical Engine", role: "member" },
          { id: compilersId, name: "Compilers", role: "member" },
        ],
      },
    ],
  };

  it("lists each channel and direct message with its own setting, and Reset puts it back", async () => {
    const plans = channel("c-plans", "plans", { visibility: "private" });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: twoWorkspaces,
      notificationSettings: adaSettings(),
      channels: channelsView(general, { channels: [general, plans, notes, withGrace] }),
      unread: {
        _tag: "UnreadView",
        workspaces: [
          {
            accountId: adaAccount.id,
            workspaceId: engineId,
            channels: [],
            notifySettings: [
              { channelId: withGrace.id, setting: "nothing" },
              { channelId: plans.id, setting: "mentions" },
              { channelId: general.id, setting: "all" },
            ],
          },
          {
            accountId: adaAccount.id,
            workspaceId: compilersId,
            channels: [],
            notifySettings: [
              { channelId: "c-elsewhere-1", setting: "nothing" },
              { channelId: "c-elsewhere-2", setting: "all" },
            ],
          },
        ],
        newLine: null,
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    const group = within(part).getByRole("region", { name: "Channel overrides" });
    const rows = within(group).getAllByRole("listitem");
    // Named from the workspace on screen, with its name, as the account has two.
    expect(rows.map((row) => row.textContent)).toEqual([
      "#general· Analytical EngineAll new messagesReset",
      "Grace Hopper· Analytical EngineNothing (mute)Reset",
      "plans, private· Analytical EngineMentions onlyReset",
    ]);
    // Another workspace's channels are not on screen: counted, never an id.
    expect(group.textContent).toContain("2 more in Compilers. Open that workspace to see them.");
    expect(group.textContent).not.toContain("c-elsewhere");

    await user.click(within(group).getByRole("button", { name: "Reset Grace Hopper" }));
    await user.click(within(group).getByRole("button", { name: "Reset #plans" }));
    expect(zeke.channelNotifyCalls).toEqual([
      {
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelId: withGrace.id,
        setting: "usual",
      },
      { accountId: adaAccount.id, workspaceId: engineId, channelId: plans.id, setting: "usual" },
    ]);
  });

  it("moves the focus to the next Reset once a row has gone, and to the heading after the last", async () => {
    const plans = channel("c-plans", "plans");
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings(),
      channels: channelsView(general, { channels: [general, plans, notes, withGrace] }),
      unread: unreadWith([
        { channelId: general.id, setting: "all" },
        { channelId: plans.id, setting: "mentions" },
      ]),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    const group = within(part).getByRole("region", { name: "Channel overrides" });

    // The first row goes: the row now in its place has the focus.
    await user.click(within(group).getByRole("button", { name: "Reset #general" }));
    act(() => zeke.pushUnread(unreadWith([{ channelId: plans.id, setting: "mentions" }])));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(group).getByRole("button", { name: "Reset #plans" }),
      ),
    );

    // The last row goes: the group's heading has it.
    await user.click(within(group).getByRole("button", { name: "Reset #plans" }));
    act(() => zeke.pushUnread(unreadWith([])));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(group).getByRole("heading", { level: 3, name: "Channel overrides" }),
      ),
    );
    expect(group.textContent).toContain("All channels are using your usual notification setting.");
  });

  it("moves the focus to the Reset before when the last of several rows goes", async () => {
    const plans = channel("c-plans", "plans");
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings(),
      channels: channelsView(general, { channels: [general, plans, notes, withGrace] }),
      unread: unreadWith([
        { channelId: general.id, setting: "all" },
        { channelId: plans.id, setting: "mentions" },
      ]),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    const group = within(part).getByRole("region", { name: "Channel overrides" });
    await user.click(within(group).getByRole("button", { name: "Reset #plans" }));
    act(() => zeke.pushUnread(unreadWith([{ channelId: general.id, setting: "all" }])));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(group).getByRole("button", { name: "Reset #general" }),
      ),
    );
  });

  it("asks to switch accounts for an account that is not the active one", async () => {
    const grace = { ...graceAccount, status: "signed-in" } as const;
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      // The workspaces view lists the active account's workspaces only.
      workspaces: { ...workspaces, activeAccountId: adaAccount.id },
      notificationSettings: {
        _tag: "NotificationSettingsView",
        accounts: [
          ...adaSettings().accounts,
          { ...adaSettings().accounts[0]!, accountId: grace.id },
        ],
      },
      channels: channelsView(general),
      unread: unreadWith([{ channelId: general.id, setting: "all" }]),
    });
    const user = userEvent.setup();
    render(<App />);
    const adaPart = await openNotifications(user);
    const page = screen.getByRole("main", { name: "Notifications" });
    const gracePart = within(page).getByRole("region", {
      name: `For ${grace.name} (${grace.email})`,
    });
    const adaGroup = within(adaPart).getByRole("region", { name: "Channel overrides" });
    expect(within(adaGroup).getByRole("button", { name: "Reset #general" })).toBeTruthy();
    const graceGroup = within(gracePart).getByRole("region", { name: "Channel overrides" });
    expect(graceGroup.textContent).toContain(
      "Switch to this account to see its channel overrides.",
    );
    expect(graceGroup.textContent).not.toContain("usual notification setting");
    expect(within(graceGroup).queryByRole("button", { name: /^Reset/ })).toBeNull();
  });

  it("says so calmly when every channel follows the usual setting", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings(),
      channels: channelsView(general),
      unread: unreadWith([]),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    const group = within(part).getByRole("region", { name: "Channel overrides" });
    expect(group.textContent).toContain("All channels are using your usual notification setting.");
    expect(within(group).queryByRole("button", { name: /^Reset/ })).toBeNull();
  });

  it("shows the channel failure notice when Reset does not stick, not an unrelated earlier one", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      notificationSettings: adaSettings(),
      channels: { ...channelsView(general), notice: "An unrelated workspace notice." },
      unread: unreadWith([{ channelId: general.id, setting: "nothing" }]),
    });
    const user = userEvent.setup();
    render(<App />);
    const part = await openNotifications(user);
    // An earlier notice from the workspace column does not show before Reset is tried.
    expect(within(part).queryByRole("alert")).toBeNull();
    const group = within(part).getByRole("region", { name: "Channel overrides" });
    await user.click(within(group).getByRole("button", { name: "Reset #general" }));
    act(() => {
      zeke.pushUnread(unreadWith([{ channelId: general.id, setting: "nothing" }]));
      zeke.pushChannels({
        ...channelsView(general),
        notice: "Zeke could not reach the server. Try again.",
      });
    });
    await waitFor(() =>
      expect(within(part).getByRole("alert").textContent).toBe(
        "Zeke could not reach the server. Try again.",
      ),
    );
  });
});

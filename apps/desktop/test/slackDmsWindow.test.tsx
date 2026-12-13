// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  SlackDmSyncState,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { SlackSettings } from "../src/renderer/components/slack-settings.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMembers,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";
const mayaId = "mayaUserId000000000000000000000m";
const dmMayaId = "20000000-0000-4000-8000-000000000001";
const dmExternalId = "20000000-0000-4000-8000-000000000002";
const dmGroupId = "20000000-0000-4000-8000-000000000003";

const oneAccount = { ...emptyView, accounts: [adaAccount] };

const testController = <View,>(view: View) => ({
  view,
  notice: null,
  act: async (run: () => Promise<unknown>) => {
    await run();
    return true;
  },
  actView: async (run: () => Promise<View>) => run(),
});

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Fernhill", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
type DmSyncView = NonNullable<NonNullable<SlackWorkspace["connection"]>["dmSync"]>;

const dmSyncOf = (state: SlackDmSyncState, overrides: Partial<DmSyncView> = {}): DmSyncView => ({
  state,
  revokedReason: null,
  hasScopes: true,
  discovering: false,
  totalConversations: 0,
  syncedConversations: 0,
  removingConversations: 0,
  ...overrides,
});

const slackConnected = (
  options: {
    readonly dmPolicyAllowed?: boolean;
    readonly dmPolicyCanChange?: boolean;
    readonly account?: "connected" | "revoked" | null;
    readonly dmSync?: DmSyncView;
    readonly workspace?: Partial<SlackWorkspace>;
  } = {},
): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        status: "connected",
        teamName: "Fernhill",
        connectedAt: "2026-12-02T10:00:00.000Z",
        connectedByName: "Ada",
        disconnectedBy: null,
        dmSync: {
          allowed: options.dmPolicyAllowed ?? true,
          ...(options.dmPolicyCanChange === true ? { canChange: true as const } : {}),
        },
      },
      account:
        options.account === null
          ? null
          : {
              status: options.account ?? "connected",
              revokedReason: options.account === "revoked" ? "slack" : null,
              connectedAt: "2026-12-02T10:00:00.000Z",
            },
      dmSync: options.dmSync ?? dmSyncOf("off"),
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "own",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    disconnectAccountRemoveCopies: false,
    autoSync: null,
    switchingAutoSync: false,
    autoSyncSwitchFailure: null,
    switchingDmPolicy: false,
    dmPolicyFailure: null,
    switchingDmSync: false,
    dmSyncFailure: null,
    switchingSharedChannels: false,
    sharedChannelsFailure: null,
    people: null,
    channels: null,
    ...options.workspace,
  },
  notice: null,
});

const openSlackSettings = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Workspace settings" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
};

describe("Settings › Slack direct messages UI", () => {
  it("shows workspace DM policy switch to owners/admins and lets them toggle it", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackConnected({ dmPolicyAllowed: true, dmPolicyCanChange: true }),
    });
    render(<App />);
    const main = await openSlackSettings(user);

    const policySwitch = within(main).getByRole("switch", {
      name: "Allow direct message sync",
    });
    expect(policySwitch.getAttribute("aria-checked")).toBe("true");
    const policyCard = within(main).getByRole("region", { name: "Allow direct message sync" });
    expect(policyCard.textContent).toContain(
      "Each member opts in separately; admins never read others' DMs.",
    );
    expect(policyCard.className).toContain("rounded-[10px]");
    await user.click(policySwitch);
    expect(zeke.slackCalls).toContainEqual({
      name: "setSlackDmPolicy",
      arguments: [adaAccount.id, engineId, false],
    });
  });

  it("hides the workspace DM policy switch from members and shows Just for you states", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmPolicyAllowed: false,
        dmPolicyCanChange: false,
        account: "connected",
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);

    expect(within(main).queryByRole("switch", { name: "Allow direct message sync" })).toBeNull();
    expect(main.textContent).toContain("Just for you");
    expect(main.textContent).toContain("Turned off for Fernhill by an admin.");
    const dmSwitch = within(main).getByRole("switch", { name: "Your direct messages" });
    expect(dmSwitch.getAttribute("aria-disabled")).toBe("true");
    expect(within(main).queryByText("Synced")).toBeNull();
  });

  it("shows a green Synced pill and the privacy line on the private DM card while it is on", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        account: "connected",
        dmSync: dmSyncOf("active", { totalConversations: 3, syncedConversations: 3 }),
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);

    const card = within(main).getByRole("region", { name: "Your direct messages" });
    expect(card.className).toContain("rounded-[10px]");
    expect(card.className).not.toMatch(/border-l-/);
    const pill = within(card).getByText("Synced");
    expect(pill.getAttribute("data-variant")).toBe("connected");
    expect(pill.querySelector("[data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "connected",
    );
    expect(card.textContent).toContain(
      "Synced with your own Slack token. Existing Zeke DMs merge by time; external Slack Connect DMs show their company name.",
    );
    expect(within(card).getByRole("switch", { name: "Your direct messages" })).toBeTruthy();
  });

  it("shows no Synced pill while an admin turned DM sync off, even with the person's sync active", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmPolicyAllowed: false,
        account: "connected",
        dmSync: dmSyncOf("active", { totalConversations: 3, syncedConversations: 3 }),
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);
    const card = within(main).getByRole("region", { name: "Your direct messages" });
    expect(card.textContent).toContain("Turned off for Fernhill by an admin.");
    expect(within(card).queryByText("Synced")).toBeNull();
    expect(card.textContent).not.toContain("Synced with your own Slack token.");
  });

  it("shows 'Connect your Slack account first.' without a switch when not connected", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({ account: null }),
    });
    render(<App />);
    const main = await openSlackSettings(user);

    expect(main.textContent).toContain("Connect your Slack account first.");
    expect(within(main).queryByRole("switch", { name: "Your direct messages" })).toBeNull();
  });

  it("opens opt-in dialog, requests DM scopes when missing, and starts sync when granted", async () => {
    const user = userEvent.setup();
    const zekeNoScopes = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmSync: dmSyncOf("off", { hasScopes: false }),
      }),
    });
    const { unmount } = render(<App />);
    const main = await openSlackSettings(user);

    await user.click(within(main).getByRole("switch", { name: "Your direct messages" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Bring your direct messages into Zeke?",
    });
    expect(dialog.textContent).toContain("Fernhill's admins can't read them");
    await user.click(within(dialog).getByRole("button", { name: "Bring them in" }));
    expect(zekeNoScopes.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, engineId, false, true],
    });
    unmount();

    const zekeWithScopes = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmSync: dmSyncOf("off", { hasScopes: true }),
      }),
    });
    render(<App />);
    const main2 = await openSlackSettings(user);
    await user.click(within(main2).getByRole("switch", { name: "Your direct messages" }));
    const dialog2 = await screen.findByRole("dialog", {
      name: "Bring your direct messages into Zeke?",
    });
    await user.click(within(dialog2).getByRole("button", { name: "Bring them in" }));
    expect(zekeWithScopes.slackCalls).toContainEqual({
      name: "startSlackDmSync",
      arguments: [adaAccount.id, engineId],
    });
  });

  it("shows clay progress bar while backfilling and stop dialog with unchecked copy removal", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmSync: dmSyncOf("active", {
          discovering: false,
          totalConversations: 120,
          syncedConversations: 34,
        }),
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);

    expect(main.textContent).toContain("Bringing them in · 34 of 120 conversations");
    // Still bringing them in: no Synced pill yet.
    const card = within(main).getByRole("region", { name: "Your direct messages" });
    expect(within(card).queryByText("Synced")).toBeNull();
    expect(
      within(main).getByRole("progressbar", { name: "Direct messages brought in so far" }),
    ).toBeTruthy();

    await user.click(within(main).getByRole("switch", { name: "Your direct messages" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Stop bringing your direct messages?",
    });
    const checkbox = within(dialog).getByRole("checkbox", {
      name: /Also remove the copies from Zeke/,
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    await user.click(checkbox);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "stopSlackDmSync",
      arguments: [adaAccount.id, engineId, true],
    });
  });

  it("shows revoked states and offers copy-removal checkbox when disconnecting own account with active DM sync", async () => {
    const user = userEvent.setup();
    const zekeRevoked = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmSync: dmSyncOf("revoked", { revokedReason: "permission", hasScopes: false }),
      }),
    });
    const { unmount } = render(<App />);
    const main = await openSlackSettings(user);

    expect(main.textContent).toContain("Slack took back the permission");
    await user.click(within(main).getByRole("button", { name: "Reconnect" }));
    expect(zekeRevoked.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, engineId, false, true],
    });
    unmount();

    const zekeDisconnect = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackConnected({
        dmSync: dmSyncOf("active", { totalConversations: 5, syncedConversations: 5 }),
      }),
    });
    render(<App />);
    const main2 = await openSlackSettings(user);
    expect(main2.textContent).toContain(
      "On. 5 conversations from Slack, only visible to the people in them.",
    );
    await user.click(within(main2).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Disconnect your Slack account?",
    });
    const checkbox = within(dialog).getByRole("checkbox", {
      name: /Also remove the copies from Zeke/,
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    await user.click(checkbox);
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(zekeDisconnect.slackCalls).toContainEqual({
      name: "disconnectOwnSlack",
      arguments: [adaAccount.id, engineId, true],
    });
  });

  it("resets personal DM prompt state across workspace switches and replays dmPolicyFailure / dmSyncFailure retries", async () => {
    const user = userEvent.setup();
    const otherWorkspaceId = "00000000-0000-4000-8000-000000000002";
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackConnected({
        dmPolicyAllowed: true,
        dmPolicyCanChange: true,
        dmSync: dmSyncOf("off", { hasScopes: false }),
      }),
    });
    const workspacesFor = (selectedWorkspaceId: string): WorkspacesViewEncoded => ({
      ...emptyWorkspaces,
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [
            { id: engineId, name: "Fernhill", role: "owner" },
            { id: otherWorkspaceId, name: "Northwind", role: "owner" },
          ],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: selectedWorkspaceId },
    });
    const fernhillSlack = slackConnected({
      dmPolicyAllowed: true,
      dmPolicyCanChange: true,
      dmSync: dmSyncOf("off", { hasScopes: false }),
      workspace: {
        dmPolicyFailure: {
          notice: "Zeke could not reach the server. Check your connection, then try again.",
          allow: false,
          canRetry: true,
        },
        dmSyncFailure: {
          notice: "Zeke could not reach the server. Check your connection, then try again.",
          action: "stop",
          removeCopies: true,
          canRetry: true,
        },
      },
    });
    const northwindSlackBase = slackConnected({
      dmPolicyAllowed: true,
      dmPolicyCanChange: true,
      dmSync: dmSyncOf("off", { hasScopes: false }),
    });
    const northwindSlack: SlackViewEncoded = {
      ...northwindSlackBase,
      workspace: { ...northwindSlackBase.workspace!, workspaceId: otherWorkspaceId },
    };
    const renderPage = (selectedWorkspaceId: string, slack: SlackViewEncoded) => (
      <SlackSettings
        slack={testController(slack)}
        workspaces={testController(workspacesFor(selectedWorkspaceId))}
        accounts={{
          view: oneAccount,
          notice: null,
          refresh: () => Promise.resolve(),
          act: () => Promise.resolve(undefined),
        }}
        members={testController(emptyMembers)}
        channels={testController(emptyChannels)}
      />
    );

    const { rerender } = render(renderPage(engineId, fernhillSlack));

    // Retry buttons replay both dmPolicyFailure and dmSyncFailure (including removeCopies).
    const retries = screen.getAllByRole("button", { name: "Try again" });
    expect(retries).toHaveLength(2);
    await user.click(retries[0]!);
    await user.click(retries[1]!);
    expect(zeke.slackCalls).toContainEqual({
      name: "setSlackDmPolicy",
      arguments: [adaAccount.id, engineId, false],
    });
    expect(zeke.slackCalls).toContainEqual({
      name: "stopSlackDmSync",
      arguments: [adaAccount.id, engineId, true],
    });

    // Confirming "Bring them in" without scopes shows "Reconnect Slack" on Fernhill.
    await user.click(screen.getByRole("switch", { name: "Your direct messages" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Bring your direct messages into Zeke?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Bring them in" }));
    expect(screen.getByRole("button", { name: "Reconnect Slack" })).toBeTruthy();

    // Switching directly to Northwind remounts PersonalDmSyncRow cleanly (switch shown, not Fernhill's Reconnect prompt).
    rerender(renderPage(otherWorkspaceId, northwindSlack));
    expect(screen.queryByRole("button", { name: "Reconnect Slack" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Your direct messages" })).toBeTruthy();
  });
});

const dmChannels = (selectedChannelId: string): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [
      {
        id: dmMayaId,
        name: "",
        visibility: "private",
        isGeneral: false,
        isInChannel: true,
        isCreator: false,
        memberCount: 2,
        conversation: {
          people: [
            { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
            { userId: mayaId, name: "Maya Chen", isYou: false, isInWorkspace: true },
          ],
          slack: {
            kind: "im",
            external: false,
            broughtInByUserId: adaAccount.id,
            broughtInByName: "Ada Lovelace",
            linkedAt: "2026-12-03T10:00:00.000Z",
          },
          isNotes: false,
          lastEntryAt: "2026-12-03T10:00:00.000Z",
        },
      },
      {
        id: dmExternalId,
        name: "",
        visibility: "private",
        isGeneral: false,
        isInChannel: true,
        isCreator: false,
        memberCount: 2,
        conversation: {
          people: [
            { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
          ],
          slackPeople: [
            { id: "sp-dana", name: "Dana Okafor", external: true, company: "Kestrel Freight" },
          ],
          slack: {
            kind: "im",
            external: true,
            broughtInByUserId: adaAccount.id,
            broughtInByName: "Ada Lovelace",
            linkedAt: "2026-12-03T10:00:00.000Z",
          },
          isNotes: false,
          lastEntryAt: "2026-12-03T10:00:00.000Z",
        },
      },
      {
        id: dmGroupId,
        name: "",
        visibility: "private",
        isGeneral: false,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: {
          people: [
            { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
            { userId: mayaId, name: "Maya Chen", isYou: false, isInWorkspace: true },
          ],
          slackPeople: [{ id: "sp-sam", name: "Sam Whitley", external: false, company: null }],
          slack: {
            kind: "mpim",
            external: false,
            broughtInByUserId: mayaId,
            broughtInByName: "Maya Chen",
            linkedAt: "2026-12-03T10:00:00.000Z",
          },
          isNotes: false,
          lastEntryAt: "2026-12-03T10:00:00.000Z",
        },
      },
    ],
    selectedChannelId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const messagesFor = (
  channelId: string,
  rows: NonNullable<MessagesViewEncoded["channel"]>["messages"],
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId,
    status: "loaded",
    messages: [...rows],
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
});

describe("Synced Slack DMs in sidebar, conversation header, history pill, composer & messages", () => {
  it("renders sidebar Slack marks, external company names, padlock history pill, Only in Zeke label, and Zeke-only composer hint", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: dmChannels(dmMayaId),
      slack: slackConnected({ account: null, dmSync: dmSyncOf("off", { hasScopes: false }) }),
      messages: messagesFor(dmMayaId, [
        {
          id: "m-1",
          sequence: 1,
          position: 1,
          author: { userId: mayaId, name: "Maya Chen" },
          isOwn: false,
          text: "Moving the venue call to 3pm.",
          sentAt: "2026-06-05T10:41:00.000Z",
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
          slackHistory: true,
          onlyInZeke: true,
        },
      ]),
    });
    render(<App />);

    // Sidebar lists Direct messages with Slack marks and Kestrel Freight external company name.
    const dmList = await screen.findByRole("list", { name: "Direct messages" });
    expect(dmList.textContent).toContain("Maya Chen");
    expect(dmList.textContent).toContain("Dana Okafor");
    expect(dmList.textContent).toContain("Kestrel Freight");
    expect(dmList.querySelectorAll("[data-slack-mark]").length).toBe(3);

    // Padlock DM history pill line at top of messages.
    const historyLine = await screen.findByText(/Your Slack messages with Maya since/);
    expect(historyLine.textContent).toContain("Only you and Maya can see them.");

    // "Only in Zeke" muted line under the Zeke-only message.
    expect(screen.getByText("Only in Zeke")).toBeTruthy();
    // A DM inside the same Slack workspace carries no EXT DM pill.
    expect(document.querySelector("[data-ext-dm]")).toBeNull();

    // Composer stays enabled (never locked) and shows Zeke-only hint with link to Settings › Slack.
    expect(screen.getByRole("textbox", { name: "Message Maya Chen" })).toBeTruthy();
    const connectLink = screen.getByRole("button", { name: "Connect your Slack" });
    await user.click(connectLink);
    expect(await screen.findByRole("main", { name: "Slack" })).toBeTruthy();
  });

  it("renders external Slack-only 1:1 with Slack tag, company name, and Slack-only composer hint", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: dmChannels(dmExternalId),
      slack: slackConnected({
        account: "connected",
        dmSync: dmSyncOf("active", { totalConversations: 3, syncedConversations: 3 }),
      }),
      messages: messagesFor(dmExternalId, [
        {
          id: "m-2",
          sequence: 1,
          position: 1,
          author: null,
          slackAuthor: {
            kind: "person",
            slackPersonId: "sp-dana",
            name: "Dana Okafor",
            company: "Kestrel Freight",
            hasPicture: false,
          },
          isOwn: false,
          text: "Confirming Tuesday delivery.",
          sentAt: "2026-12-03T10:15:00.000Z",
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
      ]),
    });
    render(<App />);

    const heading = await screen.findByRole("heading", { level: 1, name: /Dana Okafor/ });
    expect(heading.textContent).toContain("Dana Okafor");
    expect(heading.textContent).toContain("Kestrel Freight");
    expect(heading.textContent).toContain("Slack");
    expect(screen.getByText("Dana uses Slack only. Your replies reach Dana there.")).toBeTruthy();
    // The amber EXT DM pill beside the company name: letters for the eye,
    // words for screen readers, and no tooltip saying it twice.
    const ext = heading.parentElement!.querySelector<HTMLElement>("[data-ext-dm]");
    expect(ext).not.toBeNull();
    expect(ext!.getAttribute("data-variant")).toBe("external");
    expect(ext!.hasAttribute("title")).toBe(false);
    expect(ext!.querySelector("[aria-hidden=true]")?.textContent).toBe("EXT DM");
    expect(within(ext!).getByText("External Slack direct message").className).toContain("sr-only");
  });

  it("renders group DM people popover listing Zeke and Slack-only participants plus group history pill", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: dmChannels(dmGroupId),
      slack: slackConnected({
        account: "connected",
        dmSync: dmSyncOf("active", { totalConversations: 3, syncedConversations: 3 }),
      }),
      messages: messagesFor(dmGroupId, [
        {
          id: "m-3",
          sequence: 1,
          position: 1,
          author: { userId: mayaId, name: "Maya Chen" },
          isOwn: false,
          text: "Draft agenda is up.",
          sentAt: "2026-12-03T11:02:00.000Z",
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
      ]),
    });
    render(<App />);

    expect(
      await screen.findByText(
        /Maya brought this in from Slack on .*Only the three of you can see it\./,
      ),
    ).toBeTruthy();

    const peopleButton = screen.getByRole("button", { name: "3 people" });
    await user.click(peopleButton);
    const popover = await screen.findByRole("dialog", { name: "People in this conversation" });
    expect(popover.textContent).toContain("Ada Lovelace");
    expect(popover.textContent).toContain("Maya Chen");
    expect(popover.textContent).toContain("Sam Whitley");
    expect(popover.textContent).toContain("Slack");
  });

  it("never promises Slack delivery when connection state is unknown or disconnected for Slack-only contacts", async () => {
    // Unknown / unreachable Slack connection renders no delivery hint at all.
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: dmChannels(dmExternalId),
      slack: {
        ...slackConnected(),
        workspace: {
          ...slackConnected().workspace!,
          status: "loading",
          connection: null,
        },
      },
      messages: messagesFor(dmExternalId, []),
    });
    const { unmount } = render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Dana Okafor/ });
    expect(screen.queryByText(/Your replies reach Dana there/)).toBeNull();
    expect(screen.queryByText(/gets this in Zeke only/)).toBeNull();
    unmount();

    // Disconnected account on a Slack-only 1:1 tells the user Dana won't see it in Slack.
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: dmChannels(dmExternalId),
      slack: slackConnected({ account: null, dmSync: dmSyncOf("off", { hasScopes: false }) }),
      messages: messagesFor(dmExternalId, []),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Dana Okafor/ });
    expect(screen.getByText(/Dana won't see this in Slack\./)).toBeTruthy();
    expect(screen.queryByText(/Dana gets this in Zeke only/)).toBeNull();
  });

  it("shows inbound-only composer hint on one-sided all-Zeke DM and lets the syncer stop syncing from the header popover", async () => {
    const user = userEvent.setup();
    const channels = dmChannels(dmMayaId);
    const mayaDm = channels.workspace!.channels.find((c) => c.id === dmMayaId)!;
    const patchedChannels: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        channels: channels.workspace!.channels.map((c) =>
          c.id === dmMayaId
            ? {
                ...mayaDm,
                conversation: {
                  ...mayaDm.conversation!,
                  slack: {
                    ...mayaDm.conversation!.slack!,
                    outbound: false,
                    canStop: true,
                  },
                },
              }
            : c,
        ),
      },
    };
    const fake = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: patchedChannels,
      slack: slackConnected({ dmSync: dmSyncOf("active") }),
      messages: messagesFor(dmMayaId, []),
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });

    // Quiet inbound-only hint under the composer with inline Stop syncing button.
    expect(
      screen.getByText(
        /Replies stay in Zeke — Maya doesn't have Slack DM sync on\. Messages from Slack still arrive here\./,
      ),
    ).toBeTruthy();

    // Opening the header Slack mark popover shows Receiving from Slack + Stop syncing button.
    await user.click(screen.getByRole("button", { name: "Synced with Slack direct message" }));
    const popover = await screen.findByRole("dialog", { name: "Receiving from Slack" });
    expect(popover.textContent).toContain("Past messages stay in Zeke.");

    await user.click(screen.getByRole("button", { name: "Stop syncing with Slack" }));
    expect(fake.slackCalls.some((c) => c.name === "stopChannelSlackDmSync")).toBe(true);
    expect(fake.channelCalls.some((c) => c.name === "refreshChannels")).toBe(true);
  });

  it("shows muted Slack stopped mark with Resume Slack sync popover on a per-DM stopped conversation", async () => {
    const user = userEvent.setup();
    const channels = dmChannels(dmMayaId);
    const mayaDm = channels.workspace!.channels.find((c) => c.id === dmMayaId)!;
    const { slack: _removed, ...restConversation } = mayaDm.conversation!;
    const stoppedChannels: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        channels: channels.workspace!.channels.map((c) =>
          c.id === dmMayaId
            ? {
                ...mayaDm,
                conversation: {
                  ...restConversation,
                  slackStopped: true,
                },
              }
            : c,
        ),
      },
    };
    const fake = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: stoppedChannels,
      slack: slackConnected({ dmSync: dmSyncOf("active") }),
      messages: messagesFor(dmMayaId, []),
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });

    await user.click(
      screen.getByRole("button", { name: "Slack sync stopped for this direct message" }),
    );
    const popover = await screen.findByRole("dialog", {
      name: "Slack sync stopped",
    });
    expect(popover.textContent).toContain("Past messages stay in Zeke.");

    await user.click(screen.getByRole("button", { name: "Resume Slack sync" }));
    expect(fake.slackCalls.some((c) => c.name === "resumeChannelSlackDmSync")).toBe(true);
    expect(fake.channelCalls.some((c) => c.name === "refreshChannels")).toBe(true);
  });

  it("shows Resume syncing hint and surfaces errors when a viewer stopped a shared DM another teammate still syncs", async () => {
    const user = userEvent.setup();
    const channels = dmChannels(dmMayaId);
    const mayaDm = channels.workspace!.channels.find((c) => c.id === dmMayaId)!;
    const sharedStoppedChannels: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        channels: channels.workspace!.channels.map((c) =>
          c.id === dmMayaId
            ? {
                ...mayaDm,
                conversation: {
                  ...mayaDm.conversation!,
                  slack: {
                    ...mayaDm.conversation!.slack!,
                    outbound: false,
                  },
                  slackStopped: true,
                },
              }
            : c,
        ),
      },
    };
    const fake = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: sharedStoppedChannels,
      slack: slackConnected({ dmSync: dmSyncOf("active") }),
      messages: messagesFor(dmMayaId, []),
      resumeChannelSlackDmSync: async () => ({
        ok: false,
        notice: "Direct message sync is turned off for this workspace by an admin.",
      }),
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });
    expect(
      screen.getByText(/You stopped Slack sync for this DM\. Replies stay in Zeke\./),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Resume syncing" }));
    expect(fake.slackCalls.some((c) => c.name === "resumeChannelSlackDmSync")).toBe(true);
    expect(
      await screen.findByText("Direct message sync is turned off for this workspace by an admin."),
    ).toBeTruthy();
  });
});

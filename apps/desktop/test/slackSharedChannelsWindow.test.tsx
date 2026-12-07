// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  SlackSharedInvite,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  openCreateChannel,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";
const generalId = "20000000-0000-4000-8000-000000000001";
const sharedId = "20000000-0000-4000-8000-000000000002";

const oneAccount = { ...emptyView, accounts: [adaAccount] };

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
type ChannelEncoded = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

const slackViewOf = (
  options: {
    readonly sharedChannels?: {
      readonly enabled: boolean;
      readonly hasScopes: boolean;
      readonly canChange?: true;
    };
    readonly canApproveBot?: boolean;
    readonly botState?: "none" | "ready" | "revoked";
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
        connectedAt: "2026-12-05T10:00:00.000Z",
        connectedByName: "Ada",
        disconnectedBy: null,
        bot: { state: options.botState ?? "ready" },
        ...(options.canApproveBot === false ? {} : { canApproveBot: true as const }),
        ...(options.sharedChannels === undefined ? {} : { sharedChannels: options.sharedChannels }),
      },
      account: {
        status: "connected",
        revokedReason: null,
        connectedAt: "2026-12-05T10:00:00.000Z",
      },
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "workspace",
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

const channelsViewOf = (
  channels: ReadonlyArray<ChannelEncoded>,
  selectedChannelId: string | null = channels[0]?.id ?? null,
  notice: string | null = null,
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels,
    selectedChannelId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
  notice,
});

const generalChannel: ChannelEncoded = {
  id: generalId,
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
};

const sharedChannelOf = (sharedInvite?: SlackSharedInvite | null): ChannelEncoded => ({
  id: sharedId,
  name: "partner-acme",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: true,
  memberCount: 1,
  conversation: null,
  slack: {
    channelName: "partner-acme",
    synced: true,
    botPosts: true,
    ...(sharedInvite === undefined ? {} : { sharedInvite }),
  },
});

const openSlackSettings = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Workspace settings" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
};

describe("Settings › Slack shared channels UI", () => {
  it("triggers incremental OAuth when turned on without scopes and toggles directly when scopes are granted", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackViewOf({
        sharedChannels: { enabled: false, hasScopes: false, canChange: true },
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);

    const toggle = within(main).getByRole("switch", {
      name: "Shared channels (Slack Connect)",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(main.textContent).toContain("Requires a paid Slack plan.");
    expect(main.textContent).toContain("nobody else has to reconnect");

    // Turning on without scopes starts incremental workspace OAuth (`sharedChannels: true`).
    await user.click(toggle);
    expect(zeke.slackCalls).toContainEqual({
      name: "connectSlack",
      arguments: [adaAccount.id, engineId, true],
    });
    expect(zeke.slackCalls.some((call) => call.name === "setSlackSharedChannels")).toBe(false);

    // Waiting state shows WaitingForBrowser inside Shared channels only (not duplicated in Zeke Sync).
    act(() =>
      zeke.pushSlack(
        slackViewOf({
          sharedChannels: { enabled: false, hasScopes: false, canChange: true },
          workspace: {
            connecting: "waiting",
            connectingPurpose: "workspace",
            connectingSharedChannels: true,
          },
        }),
      ),
    );
    expect(within(main).getAllByLabelText("Paste code")).toHaveLength(1);
    const sharedSection = within(main).getByRole("region", {
      name: "Shared channels (Slack Connect)",
    });
    expect(within(sharedSection).getByLabelText("Paste code")).toBeTruthy();
    expect(within(sharedSection).queryByRole("button", { name: "Have a code?" })).toBeNull();

    // If Zeke restarts while approving in Slack (idle, still missing scopes),
    // "Have a code?" lets the admin paste the workspace approval code directly.
    act(() =>
      zeke.pushSlack(
        slackViewOf({
          sharedChannels: { enabled: false, hasScopes: false, canChange: true },
        }),
      ),
    );
    const haveCode = within(sharedSection).getByRole("button", { name: "Have a code?" });
    await user.click(haveCode);
    await user.type(
      within(sharedSection).getByRole("textbox", { name: "Code from Slack's page" }),
      "RestartedApprovalCode00000000000000000000001",
    );
    await user.click(within(sharedSection).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      arguments: ["RestartedApprovalCode00000000000000000000001", "workspace"],
    });

    // Once scopes are granted and enabled, "Have a code?" disappears and turning off calls setSlackSharedChannels directly.
    act(() =>
      zeke.pushSlack(
        slackViewOf({
          sharedChannels: { enabled: true, hasScopes: true, canChange: true },
        }),
      ),
    );
    expect(within(sharedSection).queryByRole("button", { name: "Have a code?" })).toBeNull();
    const toggleOn = within(main).getByRole("switch", {
      name: "Shared channels (Slack Connect)",
    });
    expect(toggleOn.getAttribute("aria-checked")).toBe("true");
    await user.click(toggleOn);
    expect(zeke.slackCalls).toContainEqual({
      name: "setSlackSharedChannels",
      arguments: [adaAccount.id, engineId, false],
    });
  });

  it("shows missing-scopes notice with Approve in Slack button and failure Try again, and hides toggle from members", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: slackViewOf({
        sharedChannels: { enabled: true, hasScopes: false, canChange: true },
        workspace: {
          sharedChannelsFailure: {
            notice: "Zeke could not reach the server. Try again.",
            enabled: false,
            canRetry: true,
          },
        },
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);
    const sharedSection = within(main).getByRole("region", {
      name: "Shared channels (Slack Connect)",
    });
    expect(sharedSection.textContent).toContain(
      "Zeke Sync needs shared-channel permissions in Slack",
    );
    // A warning-toned hairline box on the thread tint, never a stripe, with
    // the workspace switch still on above it.
    const recovery = within(sharedSection).getByRole("group", {
      name: "Zeke Sync needs shared-channel permissions in Slack",
    });
    expect(recovery.getAttribute("data-recovery")).toBe("warning");
    expect(recovery.hasAttribute("data-on-tint")).toBe(true);
    expect(recovery.className).toContain("rounded-[10px]");
    expect(recovery.className).toContain("bg-thread-tint");
    expect(recovery.className).not.toMatch(/border-l-/);
    expect(recovery.querySelector("h3 [data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "working",
    );
    expect(recovery.textContent).toContain("Requires a paid Slack plan");
    expect(within(recovery).getByRole("button", { name: "Have a code?" })).toBeTruthy();
    expect(
      within(sharedSection)
        .getByRole("switch", { name: "Shared channels (Slack Connect)" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(recovery).getByRole("button", { name: "Approve in Slack" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectSlack",
      arguments: [adaAccount.id, engineId, true],
    });
    await user.click(within(sharedSection).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "setSlackSharedChannels",
      arguments: [adaAccount.id, engineId, false],
    });

    cleanup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: slackViewOf({
        canApproveBot: false,
        sharedChannels: { enabled: true, hasScopes: true },
      }),
    });
    render(<App />);
    const memberMain = await openSlackSettings(user);
    expect(
      within(memberMain).queryByRole("switch", { name: "Shared channels (Slack Connect)" }),
    ).toBeNull();
  });
});

describe("New channel dialog Slack Connect shared channel flow", () => {
  it("offers 'Shared with another company' for admins when enabled with scopes, defaults to private, validates email, and submits", async () => {
    const user = userEvent.setup();
    const createdChannel = sharedChannelOf({
      recipientEmail: "partner@example.invalid",
      status: "pending",
      createdAt: "2026-12-05T12:00:00.000Z",
      resolvedAt: null,
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackViewOf({
        sharedChannels: { enabled: true, hasScopes: true, canChange: true },
      }),
      channels: channelsViewOf([generalChannel]),
      answerChannels: {
        createSharedChannel: channelsViewOf([generalChannel, createdChannel], createdChannel.id),
      },
    });
    render(<App />);
    const dialog = await openCreateChannel(user);

    // Visibility starts public and Zeke-only line is shown before selecting shared.
    const publicRadio = within(dialog).getByRole("radio", { name: /Public/ });
    const privateRadio = within(dialog).getByRole("radio", { name: /Private/ });
    expect(publicRadio.getAttribute("aria-checked")).toBe("true");
    expect(dialog.textContent).toContain("This channel is only in Zeke.");

    // Checking "Shared with another company" defaults visibility to Private and shows email input.
    const sharedCheckbox = within(dialog).getByRole("checkbox", {
      name: /Shared with another company/,
    });
    await user.click(sharedCheckbox);
    expect(privateRadio.getAttribute("aria-checked")).toBe("true");
    expect(dialog.textContent).not.toContain("This channel is only in Zeke.");

    await user.type(within(dialog).getByLabelText("Channel name"), "Partner Acme");
    const emailInput = within(dialog).getByLabelText("External person's email");
    await user.type(emailInput, "not-an-email");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    // Client-side email validation blocks submit and shows alert.
    expect(within(dialog).getByRole("alert").textContent).toContain("Enter a valid email address.");
    expect(zeke.channelCalls).toHaveLength(0);

    // Fixing email submits createSharedChannel and selects the newly created channel.
    await user.clear(emailInput);
    await user.type(emailInput, "  Partner@Example.Invalid ");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(zeke.channelCalls).toContainEqual({
      name: "createSharedChannel",
      arguments: [adaAccount.id, engineId, "partner-acme", "private", "partner@example.invalid"],
    });
    expect(screen.queryByRole("dialog", { name: "Create channel" })).toBeNull();
    expect(await screen.findByRole("heading", { level: 1, name: /partner-acme/ })).toBeTruthy();
    const banner = await screen.findByText(/Waiting for/);
    expect(banner.textContent).toContain(
      "Waiting for partner@example.invalid to accept the Slack Connect invite.",
    );
  });

  it("keeps the New channel dialog open and shows inline server errors on refusal", async () => {
    const user = userEvent.setup();
    const errorNotice = "Slack Connect shared channels require a paid Slack plan.";
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: slackViewOf({
        sharedChannels: { enabled: true, hasScopes: true, canChange: true },
      }),
      channels: channelsViewOf([generalChannel]),
      answerChannels: {
        createSharedChannel: channelsViewOf([generalChannel], generalId, errorNotice),
      },
    });
    render(<App />);
    const dialog = await openCreateChannel(user);

    await user.click(within(dialog).getByRole("checkbox", { name: /Shared with another company/ }));
    await user.type(within(dialog).getByLabelText("Channel name"), "partner-acme");
    await user.type(
      within(dialog).getByLabelText("External person's email"),
      "partner@example.invalid",
    );
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(screen.getByRole("dialog", { name: "Create channel" })).toBeTruthy();
    expect(within(dialog).getByText(errorNotice)).toBeTruthy();
  });

  it("lets admins switch a shared channel from Private to Public, resets on uncheck, and never silently downgrades mid-dialog", async () => {
    const user = userEvent.setup();
    const createdPublic = {
      ...sharedChannelOf({
        recipientEmail: "partner@example.invalid",
        status: "pending",
        createdAt: "2026-12-05T12:00:00.000Z",
        resolvedAt: null,
      }),
      visibility: "public" as const,
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackViewOf({
        sharedChannels: { enabled: true, hasScopes: true, canChange: true },
      }),
      channels: channelsViewOf([generalChannel]),
      answerChannels: {
        createSharedChannel: channelsViewOf([generalChannel, createdPublic], createdPublic.id),
      },
    });
    render(<App />);
    const dialog = await openCreateChannel(user);
    const publicRadio = within(dialog).getByRole("radio", { name: /Public/ });
    const privateRadio = within(dialog).getByRole("radio", { name: /Private/ });
    const sharedCheckbox = within(dialog).getByRole("checkbox", {
      name: /Shared with another company/,
    });

    // Check defaults to Private; unchecking resets to Public.
    await user.click(sharedCheckbox);
    expect(privateRadio.getAttribute("aria-checked")).toBe("true");
    await user.click(sharedCheckbox);
    expect(publicRadio.getAttribute("aria-checked")).toBe("true");

    // Re-check, switch explicitly back to Public, then flip shared channels off mid-dialog.
    await user.click(sharedCheckbox);
    expect(privateRadio.getAttribute("aria-checked")).toBe("true");
    await user.click(publicRadio);
    expect(publicRadio.getAttribute("aria-checked")).toBe("true");
    await user.type(within(dialog).getByLabelText("Channel name"), "partner-acme");
    await user.type(
      within(dialog).getByLabelText("External person's email"),
      "partner@example.invalid",
    );

    // A live Slack update turning shared channels off must not silently downgrade to createChannel.
    act(() =>
      zeke.pushSlack(
        slackViewOf({
          sharedChannels: { enabled: false, hasScopes: true, canChange: true },
        }),
      ),
    );
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(zeke.channelCalls).toContainEqual({
      name: "createSharedChannel",
      arguments: [adaAccount.id, engineId, "partner-acme", "public", "partner@example.invalid"],
    });
    expect(zeke.channelCalls.some((call) => call.name === "createChannel")).toBe(false);
  });

  it("hides 'Shared with another company' for members, when disabled, or when missing scopes", async () => {
    const user = userEvent.setup();

    for (const scenario of [
      {
        role: "member" as const,
        sharedChannels: { enabled: true, hasScopes: true },
      },
      {
        role: "owner" as const,
        sharedChannels: { enabled: false, hasScopes: true, canChange: true as const },
      },
      {
        role: "owner" as const,
        sharedChannels: { enabled: true, hasScopes: false, canChange: true as const },
      },
    ]) {
      cleanup();
      stubZeke({
        view: oneAccount,
        workspaces: workspacesAs(scenario.role),
        slack: slackViewOf({ sharedChannels: scenario.sharedChannels }),
        channels: channelsViewOf([generalChannel]),
      });
      render(<App />);
      const dialog = await openCreateChannel(user);
      expect(
        within(dialog).queryByRole("checkbox", { name: /Shared with another company/ }),
      ).toBeNull();
    }
  });
});

describe("Channel waiting, accepted, and declined Slack Connect banner", () => {
  it("shows waiting banner, clears automatically on accepted push, shows declined banner, and hides when absent", async () => {
    const pendingInvite: SlackSharedInvite = {
      recipientEmail: "partner@example.invalid",
      status: "pending",
      createdAt: "2026-12-05T12:00:00.000Z",
      resolvedAt: null,
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackViewOf({
        sharedChannels: { enabled: true, hasScopes: true, canChange: true },
      }),
      channels: channelsViewOf([sharedChannelOf(pendingInvite)], sharedId),
    });
    render(<App />);

    // Pending invite shows waiting banner.
    const pendingBanner = await screen.findByText(/Waiting for/);
    expect(pendingBanner.textContent).toContain(
      "Waiting for partner@example.invalid to accept the Slack Connect invite.",
    );

    // Accepted live update clears the banner automatically.
    act(() =>
      zeke.pushChannels(
        channelsViewOf(
          [
            sharedChannelOf({
              ...pendingInvite,
              status: "accepted",
              resolvedAt: "2026-12-05T12:05:00.000Z",
            }),
          ],
          sharedId,
        ),
      ),
    );
    expect(screen.queryByText(/Waiting for/)).toBeNull();
    expect(screen.queryByText(/Invite declined/)).toBeNull();

    // Declined update shows clear declined indicator.
    act(() =>
      zeke.pushChannels(
        channelsViewOf(
          [
            sharedChannelOf({
              ...pendingInvite,
              status: "declined",
              resolvedAt: "2026-12-05T12:06:00.000Z",
            }),
          ],
          sharedId,
        ),
      ),
    );
    expect(screen.getByText("Invite declined")).toBeTruthy();
    expect(
      screen.getByText(/partner@example.invalid declined the Slack Connect invite./),
    ).toBeTruthy();

    // Absent sharedInvite (e.g. privacy-gated guest or non-shared channel) shows nothing.
    act(() => zeke.pushChannels(channelsViewOf([sharedChannelOf(null)], sharedId)));
    expect(screen.queryByText(/Invite declined/)).toBeNull();
    expect(screen.queryByText(/Waiting for/)).toBeNull();
  });

  it("shows pending and declined sharedInvite lines in Settings › Slack › Channels tab", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackViewOf({
        sharedChannels: { enabled: true, hasScopes: true, canChange: true },
        workspace: {
          channels: {
            query: "",
            status: "loaded",
            channels: [
              {
                id: "sc-1",
                name: "partner-pending",
                isPrivate: true,
                isShared: true,
                isArchived: false,
                memberCount: 2,
                unlinkedReason: null,
                link: {
                  id: "link-1",
                  channel: { id: sharedId, name: "partner-pending", visibility: "private" },
                  attention: null,
                  sharedInvite: {
                    recipientEmail: "pending@example.invalid",
                    status: "pending",
                    createdAt: "2026-12-05T12:00:00.000Z",
                    resolvedAt: null,
                  },
                },
              },
              {
                id: "sc-2",
                name: "partner-declined",
                isPrivate: true,
                isShared: true,
                isArchived: false,
                memberCount: 1,
                unlinkedReason: null,
                link: {
                  id: "link-2",
                  channel: {
                    id: "20000000-0000-4000-8000-000000000003",
                    name: "partner-declined",
                    visibility: "private",
                  },
                  attention: null,
                  sharedInvite: {
                    recipientEmail: "declined@example.invalid",
                    status: "declined",
                    createdAt: "2026-12-05T12:00:00.000Z",
                    resolvedAt: "2026-12-05T12:10:00.000Z",
                  },
                },
              },
            ],
            hasMore: false,
            loadingMore: false,
            linking: [],
            outdated: [],
            refused: false,
            linkFailures: [],
          },
        },
      }),
    });
    render(<App />);
    const main = await openSlackSettings(user);
    expect(within(main).getByText("Waiting for pending@example.invalid to accept")).toBeTruthy();
    expect(within(main).getByText("Invite to declined@example.invalid declined")).toBeTruthy();
  });
});

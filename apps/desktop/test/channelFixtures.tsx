import type {
  ChannelsViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { adaAccount, emptyChannels, emptyView, emptyWorkspaces } from "./fakeZeke.tsx";

/**
 * The Analytical Engine's channels as the window tests of channels share
 * them: #general, #design (the person made it), and the private #plans.
 */

export const oneAccount = { ...emptyView, accounts: [adaAccount] };
export const engineId = "w-engine";

/** The Analytical Engine selected, with the person in it as `role`. */
export const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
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

export type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
export type ChannelEncoded = WorkspaceChannels["channels"][number];
export type PersonEncoded = NonNullable<WorkspaceChannels["people"]>["people"][number];

export const channel = (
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

export const general = channel("c-general", "general");
export const design = channel("c-design", "design", { isCreator: true });
export const plans = channel("c-plans", "plans", { visibility: "private", memberCount: 1 });

/** The channels view for the Analytical Engine, with `selected` on screen. */
export const channelsView = (
  selected: ChannelEncoded | null = general,
  extra: Partial<WorkspaceChannels> = {},
  notice: string | null = null,
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, plans],
    selectedChannelId: selected?.id ?? null,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
    ...extra,
  },
  notice,
});

/** The Analytical Engine connected to Slack, or not. */
export const slackView = (connected: boolean): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: connected
        ? {
            teamName: "Example Team",
            status: "connected",
            connectedByName: "Grace",
            connectedAt: "2026-11-20T10:00:00.000Z",
            disconnectedBy: null,
          }
        : null,
      account: null,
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
  },
  notice: null,
});

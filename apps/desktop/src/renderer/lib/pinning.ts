import { canPinMessage, canUnpinMessage } from "@zeke/shared/workspacePermissions";
import { isArchivedChannel } from "./channelDirectory.ts";
import type { ChannelEntry } from "./useChannels.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * Who may pin and unpin in `channel` (`canPinMessage`, `canUnpinMessage`:
 * whoever is in it while it is not archived; in a named channel the
 * workspace's owners and admins may also unpin), and what the menu calls
 * the place ("#design", or "conversation" for a direct message). The
 * server still decides.
 */
export const pinningOf = (entry: AccountWorkspace, channel: ChannelEntry) => {
  const isArchived = isArchivedChannel(channel);
  const kind = channel.conversation === null ? "channel" : "conversation";
  return {
    canPin: canPinMessage({ isInChannel: channel.isInChannel, isArchived }),
    canUnpin: canUnpinMessage({
      isInChannel: channel.isInChannel,
      isArchived,
      role: entry.workspace.role,
      kind,
    }),
    placeLabel: kind === "channel" ? `#${channel.name}` : "conversation",
  } as const;
};

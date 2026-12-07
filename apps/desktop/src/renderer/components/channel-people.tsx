import { UsersRoundIcon } from "lucide-react";
import { useEffect } from "react";
import {
  type ChannelEntry,
  type ChannelsController,
  channelsOf,
  peopleCount,
} from "../lib/useChannels.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { candidatesOf, loadCandidates } from "./conversations.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { AvatarGroup } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";

/** How many of the channel's people the header button shows. */
const headerAvatarCount = 4;

/**
 * The channel header's people button, which opens the channel details
 * drawer on its Members tab, or closes it when that tab is open
 * (`expanded`). It shows the first four of the channel's people as small
 * avatars and how many people are in it; its accessible name is the count
 * ("3 people"). It loads the people once when it appears, quietly
 * (`loadChannelPeopleQuietly`): until they are there, or when they cannot
 * be loaded (offline, say), it shows an icon and the count instead. The
 * page keys it by channel, so a new channel loads its own.
 */
export function ChannelPeopleButton({
  entry,
  channel,
  channels,
  expanded,
  controls,
  onToggle,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
  /** Whether the drawer is open on its Members tab. */
  expanded: boolean;
  /** The drawer's id, while it is open. */
  controls: string | undefined;
  onToggle: () => void;
}) {
  const people = channelsOf(channels, entry)?.people;
  const shownPeople =
    people?.channelId === channel.id ? people.people.slice(0, headerAvatarCount) : [];

  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const channelId = channel.id;
  useEffect(() => {
    // Not through `channels.act`: a call that fails would show a notice,
    // and this is only for the avatars. The main process sends the new
    // view when the people arrive.
    window.zeke
      .loadChannelPeopleQuietly(accountId, workspaceId, channelId)
      .catch((error: unknown) => console.error("Could not load the channel's people", error));
  }, [accountId, workspaceId, channelId]);

  return (
    <Button
      variant="ghost"
      aria-label={peopleCount(channel.memberCount)}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
    >
      {shownPeople.length === 0 ? (
        <UsersRoundIcon aria-hidden="true" />
      ) : (
        <AvatarGroup aria-hidden="true" className="-space-x-1.5">
          {shownPeople.map((person) => (
            <InitialAvatar
              key={person.userId}
              userId={person.userId}
              name={person.name}
              size="xs"
            />
          ))}
        </AvatarGroup>
      )}
      <span aria-hidden="true" className="text-muted-foreground">
        {channel.memberCount}
      </span>
    </Button>
  );
}

/**
 * What opening the channel details drawer loads: the channel's people and
 * the workspace's members again (those to add come from them), and the
 * people the person may message, if the window has none yet ("Message"
 * beside each person).
 */
export const loadChannelDetails = (
  entry: AccountWorkspace,
  channel: ChannelEntry,
  channels: ChannelsController,
  members: MembersController,
) => {
  void channels.act(() =>
    window.zeke.loadChannelPeople(entry.accountId, entry.workspace.id, channel.id),
  );
  void members.act(() => window.zeke.refreshMembers());
  if (candidatesOf(channels, entry) === null) {
    void loadCandidates(channels, entry);
  }
};

import {
  effectiveRetention,
  isRetentionChoice,
  type RetentionChoice,
  retentionChoices,
  retentionForever,
} from "@zeke/shared/messageRetention";
import { type ReactNode, useId } from "react";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { isShorterRetention, retentionChoiceWords } from "../lib/messageRetention.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import type { KeepMessagesRequest } from "./keep-messages-dialog.tsx";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * The "Keep messages" submenu of a channel's "…" menu (owners and admins:
 * `canChangeMessageRetention`; the server decides): see
 * {@link KeepMessagesChoices}, which the channel details drawer's Settings
 * tab shows in a menu of its own.
 */
export function KeepMessagesMenu({
  entry,
  channel,
  onAsk,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  onAsk: (request: KeepMessagesRequest) => void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        Keep messages
        <span className="ml-auto pl-4 text-xs/[18px] text-muted-foreground">
          {retentionChoiceWords(channelKeep(entry, channel))}
        </span>
      </DropdownMenuSubTrigger>
      <KeepMessagesChoices
        entry={entry}
        channel={channel}
        onAsk={onAsk}
        render={(footerId, children) => (
          <DropdownMenuSubContent className="w-56" aria-describedby={footerId}>
            {children}
          </DropdownMenuSubContent>
        )}
      />
    </DropdownMenuSub>
  );
}

/**
 * What the channel keeps now, worked out from the workspace's current
 * choice, never the channel's `keep`, which is as old as its channel list
 * (`channelKeepOf`).
 */
export const channelKeep = (entry: AccountWorkspace, channel: ChannelEntry) =>
  effectiveRetention(
    channel.messageRetention?.own ?? null,
    entry.workspace.messageRetention ?? retentionForever,
  );

/**
 * A channel's "Keep messages" choices, inside a menu's content that
 * `render` draws (given the id of the footer that describes it):
 * "Workspace setting" (the channel follows the workspace, which it
 * names), then the seven choices, the current one checked. A choice that
 * keeps messages for less time than the channel does now asks first
 * (`onAsk`, the confirmation outside the menu); a longer one saves at once.
 * The check moves with the channels' view the main process sends after
 * the server's answer, and a refusal shows as the channels' notice.
 */
export function KeepMessagesChoices({
  entry,
  channel,
  onAsk,
  render,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  onAsk: (request: KeepMessagesRequest) => void;
  render: (footerId: string, children: ReactNode) => ReactNode;
}) {
  const footerId = useId();
  const own = channel.messageRetention?.own ?? null;
  const workspaceKeep = entry.workspace.messageRetention ?? retentionForever;
  const keep = channelKeep(entry, channel);
  const following = "workspace";
  const save = (choice: RetentionChoice | null) =>
    window.zeke.setChannelMessageRetention(entry.accountId, entry.workspace.id, channel.id, choice);
  const choose = (value: string) => {
    const choice = value === following ? null : isRetentionChoice(value) ? value : undefined;
    if (choice === undefined || choice === own) {
      return;
    }
    const next = choice ?? workspaceKeep;
    if (isShorterRetention(keep, next)) {
      onAsk({
        accountId: entry.accountId,
        workspaceId: entry.workspace.id,
        channelId: channel.id,
        place: { workspaceName: entry.workspace.name, channelName: channel.name },
        keep: next,
        note: channel.slack?.channelName === undefined ? null : "Slack keeps its own copies.",
        save: () => save(choice),
      });
      return;
    }
    void save(choice).catch(() => undefined);
  };
  return render(
    footerId,
    <>
      <DropdownMenuRadioGroup value={own ?? following} onValueChange={choose}>
        <DropdownMenuRadioItem value={following} closeOnSelect>
          Workspace setting
          <span className="text-muted-foreground">· {retentionChoiceWords(workspaceKeep)}</span>
        </DropdownMenuRadioItem>
        <DropdownMenuSeparator />
        {retentionChoices.map((choice) => (
          <DropdownMenuRadioItem key={choice} value={choice} closeOnSelect>
            {retentionChoiceWords(choice)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      {/* The footer is no item, so the arrow keys never reach it: the list
          is described by it, which a screen reader reads with the list. */}
      <p id={footerId} className="px-2 py-1.5 text-xs/4 text-muted-foreground">
        Owners and admins only. Shortening asks first.
      </p>
    </>,
  );
}

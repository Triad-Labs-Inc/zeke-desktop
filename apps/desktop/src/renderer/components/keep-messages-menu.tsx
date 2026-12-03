import {
  isRetentionChoice,
  type RetentionChoice,
  retentionChoices,
  retentionForever,
} from "@zeke/shared/messageRetention";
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
 * `canChangeMessageRetention`; the server decides): "Workspace setting"
 * (the channel follows the workspace, which it names), then the seven
 * choices, the current one checked. A choice that keeps messages for less
 * time than the channel does now asks first (`onAsk`, the confirmation
 * outside the menu); a longer one saves at once. The check moves with the
 * channels' view the main process sends after the server's answer, and a
 * refusal shows as the channels' notice.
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
  const own = channel.messageRetention?.own ?? null;
  const keep = channel.messageRetention?.keep ?? retentionForever;
  const workspaceKeep = entry.workspace.messageRetention ?? retentionForever;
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
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        Keep messages
        <span className="ml-auto pl-4 text-xs/[18px] text-muted-foreground">
          {retentionChoiceWords(keep)}
        </span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-56">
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
        <p className="px-2 py-1.5 text-xs/4 text-muted-foreground">
          Owners and admins only. Shortening asks first.
        </p>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

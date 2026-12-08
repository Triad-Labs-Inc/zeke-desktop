import type { ChannelNotify, UnreadViewEncoded } from "@zeke/shared";
import {
  channelNotifyLabels,
  channelNotifyValues,
  isMutedSetting,
} from "@zeke/shared/notifySettings";
import { BellIcon, BellOffIcon } from "lucide-react";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { notifySettingIn, setChannelNotify } from "../lib/useUnread.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The header's "Notifications" button for a channel or conversation the
 * person is in, and its menu: the person's own setting there ("Notify me
 * about"), then "Notification preferences…", which opens Settings ›
 * Notifications once the menu has closed, so closing Settings gives the
 * focus back to this button. A conversation has no "Mentions only": its
 * messages are all to the person.
 *
 * The bell is crossed out while muted, and carries a small dot while the
 * channel has another setting of its own; the button's name says which
 * ("Notifications: Muted"). Choosing a setting keeps the menu open; the
 * main process shows it at once and puts it back, with the channels
 * notice, if the server refuses.
 */
export function ChannelNotifyButton({
  entry,
  kind,
  channel,
  unread,
  onOpenNotificationSettings,
}: {
  entry: AccountWorkspace;
  kind: "channel" | "conversation";
  channel: ChannelEntry;
  unread: UnreadViewEncoded | undefined;
  onOpenNotificationSettings?: (() => void) | undefined;
}) {
  const afterMenu = useAfterMenuClose();
  const workspace = { accountId: entry.accountId, workspaceId: entry.workspace.id };
  const setting = notifySettingIn(unread, workspace, channel.id);
  const muted = isMutedSetting(setting);
  const label =
    setting === "usual"
      ? "Notifications"
      : `Notifications: ${setting === "nothing" ? "Muted" : channelNotifyLabels[setting]}`;
  const choices = channelNotifyValues.filter(
    (choice) => kind === "channel" || choice !== "mentions",
  );
  return (
    <DropdownMenu
      onOpenChange={afterMenu.onOpenChange}
      onOpenChangeComplete={afterMenu.onOpenChangeComplete}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  ref={afterMenu.trigger}
                  variant="ghost"
                  size="icon"
                  aria-label={label}
                  data-notify-setting={setting}
                  className="relative text-muted-foreground"
                />
              }
            />
          }
        >
          {muted ? <BellOffIcon aria-hidden="true" /> : <BellIcon aria-hidden="true" />}
          {setting === "all" || setting === "mentions" ? (
            <span
              aria-hidden="true"
              data-notify-override=""
              className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-foreground/70"
            />
          ) : null}
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent className="w-56">
        <DropdownMenuRadioGroup<ChannelNotify>
          value={setting}
          onValueChange={(next) => setChannelNotify(workspace, channel.id, next)}
        >
          <DropdownMenuLabel>Notify me about</DropdownMenuLabel>
          {choices.map((choice) => (
            <DropdownMenuRadioItem key={choice} value={choice}>
              {channelNotifyLabels[choice]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {onOpenNotificationSettings === undefined ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => afterMenu.afterClose(onOpenNotificationSettings)}>
              Notification preferences…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The quiet "Muted" pill beside a muted channel's or conversation's
 * heading: after the heading, not in it, so the heading's name stays the
 * channel's.
 */
export function MutedPill() {
  return (
    <span
      data-muted-pill=""
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-border px-1.5 text-[11px]/[14px] font-medium text-muted-foreground [&_svg]:size-3"
    >
      <BellOffIcon aria-hidden="true" />
      Muted
    </span>
  );
}

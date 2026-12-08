import type { ChannelNotify, UnreadViewEncoded } from "@zeke/shared";
import { channelNotifyLabels, channelNotifyValues } from "@zeke/shared/notifySettings";
import { canJoinChannel } from "@zeke/shared/workspacePermissions";
import { EllipsisIcon, StarIcon } from "lucide-react";
import { Fragment, type ReactNode, type Ref, useImperativeHandle, useRef, useState } from "react";
import { leaveUnsentWarning, unsentCountOf } from "../lib/sendQueueLine.ts";
import type { ChannelEntry, ChannelsController } from "../lib/useChannels.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { notifySettingIn, setChannelNotify } from "../lib/useUnread.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type DialogOpener, RenameChannelDialog } from "./channels.tsx";
import { KeepMessagesDialog, type KeepMessagesRequest } from "./keep-messages-dialog.tsx";
import { KeepMessagesMenu } from "./keep-messages-menu.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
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
 * The header's "Channel actions" button and its menu: the person's own
 * notification setting ("Notify me about") for a channel they are in
 * (`notifiable`), then "Keep messages" for an owner or admin
 * (`retainable`, `KeepMessagesMenu`), then Rename and Leave channel, each only when the page
 * passes its channel (`renamable`, `leavable`), and no button at all when
 * none applies. For a conversation it is "Conversation actions", with the
 * setting alone and without "Mentions only". Choosing a setting keeps the
 * menu open; the main process shows it at once and puts it back, with the
 * channels notice, if the server refuses. Rename and Leave each open their
 * dialog, which is rendered here, outside the menu, so it stays open once
 * the menu closes. Closing a dialog gives focus back to the button, or to
 * `focusWhenGone` when the button has gone meanwhile.
 */
export function ChannelActions({
  entry,
  kind,
  notifiable,
  unread,
  renamable,
  retainable,
  leavable,
  channels,
  messages,
  focusWhenGone,
}: {
  entry: AccountWorkspace;
  kind: "channel" | "conversation";
  notifiable: ChannelEntry | undefined;
  unread: UnreadViewEncoded | undefined;
  renamable: ChannelEntry | undefined;
  retainable: ChannelEntry | undefined;
  leavable: ChannelEntry | undefined;
  channels: ChannelsController;
  messages: MessagesController;
  focusWhenGone: () => HTMLElement | null;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const rename = useRef<DialogOpener>(null);
  const leave = useRef<DialogOpener>(null);
  const [asking, setAsking] = useState<KeepMessagesRequest | null>(null);
  const focusAfterDialog = () => (trigger.current?.isConnected ? trigger.current : focusWhenGone());
  const label = kind === "conversation" ? "Conversation actions" : "Channel actions";
  const workspace = { accountId: entry.accountId, workspaceId: entry.workspace.id };
  // A conversation has no mentions to choose apart from its messages.
  const choices = channelNotifyValues.filter(
    (choice) => kind === "channel" || choice !== "mentions",
  );

  // The menu's sections, each only when something in it applies, with a
  // separator between neighbours.
  const sections: Array<{ key: string; items: ReactNode }> = [];
  if (notifiable !== undefined) {
    sections.push({
      key: "notify",
      items: (
        <DropdownMenuRadioGroup<ChannelNotify>
          value={notifySettingIn(unread, workspace, notifiable.id)}
          onValueChange={(setting) => setChannelNotify(workspace, notifiable.id, setting)}
        >
          <DropdownMenuLabel>Notify me about</DropdownMenuLabel>
          {choices.map((choice) => (
            <DropdownMenuRadioItem key={choice} value={choice}>
              {channelNotifyLabels[choice]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      ),
    });
  }
  if (retainable !== undefined) {
    sections.push({
      key: "keep",
      items: <KeepMessagesMenu entry={entry} channel={retainable} onAsk={setAsking} />,
    });
  }
  if (renamable !== undefined || leavable !== undefined) {
    sections.push({
      key: "channel",
      items: (
        <>
          {renamable === undefined ? null : (
            <DropdownMenuItem onSelect={() => rename.current?.open()}>Rename</DropdownMenuItem>
          )}
          {leavable === undefined ? null : (
            <DropdownMenuItem onSelect={() => leave.current?.open()}>
              Leave channel
            </DropdownMenuItem>
          )}
        </>
      ),
    });
  }

  return (
    <>
      {sections.length === 0 ? null : (
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={<Button ref={trigger} variant="ghost" size="icon" aria-label={label} />}
                />
              }
            >
              <EllipsisIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">{label}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent>
            {sections.map((section, index) => (
              <Fragment key={section.key}>
                {index === 0 ? null : <DropdownMenuSeparator />}
                {section.items}
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <RenameChannelDialog
        ref={rename}
        entry={entry}
        channel={renamable}
        channels={channels}
        finalFocus={focusAfterDialog}
      />
      <LeaveChannelDialog
        ref={leave}
        entry={entry}
        channel={leavable}
        channels={channels}
        messages={messages}
        finalFocus={focusAfterDialog}
      />
      <KeepMessagesDialog request={asking} onClose={() => setAsking(null)} />
    </>
  );
}

/**
 * The star after a channel's or conversation's name in its header: adds it
 * to the person's Favorites in the sidebar, or takes it out. The main
 * process shows the change at once and puts it back, with the channels
 * notice, if the server refuses. Only for one the person is in; the page
 * passes no `channel` otherwise (a public channel viewed without joining).
 */
export function FavoriteButton({
  entry,
  channel,
  channels,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry | undefined;
  channels: ChannelsController;
}) {
  if (channel === undefined) {
    return null;
  }
  const favorite = channel.isFavorite === true;
  const label = favorite ? "Remove from favorites" : "Add to favorites";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            className="size-7 shrink-0 text-muted-foreground [&_svg]:size-4"
            onClick={() =>
              channels.act(() =>
                window.zeke.setChannelFavorite(
                  entry.accountId,
                  entry.workspace.id,
                  channel.id,
                  !favorite,
                ),
              )
            }
          />
        }
      >
        <StarIcon aria-hidden="true" className={cn(favorite && "fill-clay text-clay")} />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Leave channel's confirmation, opened from the "Channel actions" menu
 * through `ref`, for a channel the person may leave; the page passes no
 * `channel` otherwise, as for `RenameChannelDialog`. The question names
 * the channel it was opened for. After leaving, the selection moves on,
 * usually to "general", which nobody leaves, so the menu's button may go;
 * closing puts focus on `finalFocus`.
 */
function LeaveChannelDialog({
  ref,
  entry,
  channel,
  channels,
  messages,
  finalFocus,
}: {
  ref: Ref<DialogOpener>;
  entry: AccountWorkspace;
  channel: ChannelEntry | undefined;
  channels: ChannelsController;
  messages: MessagesController;
  finalFocus: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ChannelEntry | undefined>(undefined);
  // Leaving deletes what the person wrote there and the server never saved.
  const unsent =
    target === undefined
      ? 0
      : unsentCountOf(messages.view?.unsentCounts, entry.accountId, entry.workspace.id, target.id);
  const warning = leaveUnsentWarning(
    unsent,
    messages.view?.uncheckedAccounts.includes(entry.accountId) ?? false,
  );

  const changeOpen = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    if (channel === undefined) {
      return;
    }
    setTarget(channel);
    setOpen(true);
  };

  useImperativeHandle(ref, () => ({ open: () => changeOpen(true) }));

  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave #{target?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {target !== undefined &&
            canJoinChannel({
              kind: "channel",
              role: entry.workspace.role,
              visibility: target.visibility,
            })
              ? "You can join it again from Browse channels."
              : "You will need someone in it to add you back."}
            {warning === null ? null : ` ${warning}`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={() =>
              target === undefined
                ? undefined
                : channels.act(() =>
                    window.zeke.leaveChannel(entry.accountId, entry.workspace.id, target.id),
                  )
            }
          >
            {warning === null ? "Leave" : "Leave anyway"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

import type { ChannelNotify, UnreadViewEncoded } from "@zeke/shared";
import { syncedChannelArchiveRefusal } from "@zeke/shared/workspacePermissions";
import { channelNotifyLabels, channelNotifyValues } from "@zeke/shared/notifySettings";
import { type ReactNode, useId, useRef, useState } from "react";
import type { ArchiveChoice } from "../lib/channelPageRules.ts";
import { retentionChoiceWords } from "../lib/messageRetention.ts";
import type { ChannelEntry, ChannelsController } from "../lib/useChannels.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { notifySettingIn, setChannelNotify } from "../lib/useUnread.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { ArchiveChannelDialog, type ArchiveChannelOpener } from "./archive-channel-dialog.tsx";
import { LeaveChannelDialog, type LeaveChannelOpener } from "./channel-actions.tsx";
import { type DialogOpener, RenameChannelDialog } from "./channels.tsx";
import { KeepMessagesDialog, type KeepMessagesRequest } from "./keep-messages-dialog.tsx";
import { channelKeep, KeepMessagesChoices } from "./keep-messages-menu.tsx";
import { Button } from "./ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { offTakesPointerClass } from "./ui/off-control.ts";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** What the person may do in the Settings tab, as the page worked it out. */
export interface ChannelSettingsAllowed {
  /** In the channel: their own notification setting there. */
  readonly notify: boolean;
  /** Owners and admins: the channel's own "Keep messages". */
  readonly retain: boolean;
  readonly rename: boolean;
  /** Archive or Unarchive, by what the channel is now, or Archive off until its Slack sync stops. */
  readonly archive: ArchiveChoice | null;
  readonly leave: boolean;
}

/**
 * The channel details drawer's Settings tab, each part only for those who
 * may (`allowed`): the person's own notification setting there, with a
 * way to Settings › Notifications; the channel's own "Keep messages"
 * (`KeepMessagesChoices`, which asks before shortening); Rename; Archive or
 * Unarchive, after a confirmation (Archive off, saying why, while the
 * channel syncs with Slack); and Leave, with Leave's confirmation
 * and its warning about unsent messages. The dialogs give the focus back
 * to the button that opened them, or to `focusWhenGone` once it is gone
 * (the person left, or the channel was archived).
 */
export function ChannelDetailsSettings({
  entry,
  channel,
  channels,
  messages,
  unread,
  allowed,
  onOpenNotificationSettings,
  focusWhenGone,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
  messages: MessagesController;
  unread: UnreadViewEncoded | undefined;
  allowed: ChannelSettingsAllowed;
  onOpenNotificationSettings?: (() => void) | undefined;
  focusWhenGone: () => HTMLElement | null;
}) {
  const rename = useRef<DialogOpener>(null);
  const leave = useRef<LeaveChannelOpener>(null);
  const archive = useRef<ArchiveChannelOpener>(null);
  // The button that opened a dialog, to give the focus back to.
  const opener = useRef<HTMLElement | null>(null);
  const [asking, setAsking] = useState<KeepMessagesRequest | null>(null);
  const focusAfterDialog = () =>
    opener.current?.isConnected === true ? opener.current : focusWhenGone();
  const remember = (event: { currentTarget: HTMLElement }) => {
    opener.current = event.currentTarget;
  };
  const nothing = !Object.values(allowed).some(Boolean);
  const archiveAction = allowed.archive === "stop-sync-first" ? null : allowed.archive;

  return (
    <div className="flex flex-col divide-y divide-border">
      {nothing ? (
        <p className="text-[13px]/5 text-muted-foreground">
          There is nothing here you can change in this channel.
        </p>
      ) : null}
      {allowed.notify ? (
        <NotifySection
          entry={entry}
          channel={channel}
          unread={unread}
          onOpenNotificationSettings={onOpenNotificationSettings}
        />
      ) : null}
      {allowed.retain ? (
        <SettingsSection
          title="Keep messages"
          description={`This channel keeps messages for ${retentionChoiceWords(channelKeep(entry, channel)).toLocaleLowerCase()}.`}
        >
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="outline" className="self-start" onClick={remember} />}
            >
              Change how long
            </DropdownMenuTrigger>
            <KeepMessagesChoices
              entry={entry}
              channel={channel}
              onAsk={setAsking}
              render={(footerId, children) => (
                <DropdownMenuContent className="w-56" aria-describedby={footerId}>
                  {children}
                </DropdownMenuContent>
              )}
            />
          </DropdownMenu>
        </SettingsSection>
      ) : null}
      {allowed.rename || allowed.archive !== null || allowed.leave ? (
        <SettingsSection title="Channel">
          <div className="flex flex-wrap gap-2">
            {allowed.rename ? (
              <Button
                variant="outline"
                onClick={(event) => {
                  remember(event);
                  rename.current?.open();
                }}
              >
                Rename channel
              </Button>
            ) : null}
            {allowed.archive === "stop-sync-first" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="outline"
                      disabled
                      focusableWhenDisabled
                      className={offTakesPointerClass}
                    />
                  }
                >
                  Archive channel
                </TooltipTrigger>
                <TooltipContent side="bottom">{syncedChannelArchiveRefusal}</TooltipContent>
              </Tooltip>
            ) : archiveAction !== null ? (
              <Button
                variant="outline"
                onClick={(event) => {
                  remember(event);
                  archive.current?.openFor(channel, archiveAction);
                }}
              >
                {archiveAction === "unarchive" ? "Unarchive channel" : "Archive channel"}
              </Button>
            ) : null}
            {allowed.leave ? (
              <Button
                variant="outline"
                className="text-destructive"
                onClick={(event) => {
                  remember(event);
                  leave.current?.openFor(channel);
                }}
              >
                Leave channel
              </Button>
            ) : null}
          </div>
        </SettingsSection>
      ) : null}
      <RenameChannelDialog
        ref={rename}
        entry={entry}
        channel={allowed.rename ? channel : undefined}
        channels={channels}
        finalFocus={focusAfterDialog}
      />
      <ArchiveChannelDialog
        ref={archive}
        entry={entry}
        channels={channels}
        finalFocus={focusAfterDialog}
      />
      <LeaveChannelDialog
        ref={leave}
        entry={entry}
        channels={channels}
        messages={messages}
        finalFocus={focusAfterDialog}
      />
      <KeepMessagesDialog request={asking} onClose={() => setAsking(null)} />
    </div>
  );
}

function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2 py-4 first:pt-0">
      <div className="flex flex-col gap-0.5">
        <h3 id={titleId} className="text-[13px]/5 font-medium">
          {title}
        </h3>
        {description === undefined ? null : (
          <p className="text-[13px]/5 text-muted-foreground">{description}</p>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * The person's own notification setting for the channel, as the header's
 * Notifications menu offers it: the main process shows a choice at once
 * and puts it back, with the channels notice, if the server refuses.
 */
function NotifySection({
  entry,
  channel,
  unread,
  onOpenNotificationSettings,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  unread: UnreadViewEncoded | undefined;
  onOpenNotificationSettings?: (() => void) | undefined;
}) {
  const workspace = { accountId: entry.accountId, workspaceId: entry.workspace.id };
  const setting = notifySettingIn(unread, workspace, channel.id);
  return (
    <SettingsSection title="Notifications">
      <RadioGroup
        aria-label="Notify me about"
        value={setting}
        onValueChange={(value) => {
          const chosen = channelNotifyValues.find((candidate) => candidate === value);
          if (chosen !== undefined && chosen !== setting) {
            setChannelNotify(workspace, channel.id, chosen satisfies ChannelNotify);
          }
        }}
      >
        {channelNotifyValues.map((value) => (
          <label key={value} className="flex items-center gap-2.5 text-[13px]/5">
            <RadioGroupItem value={value} />
            <span>{channelNotifyLabels[value]}</span>
          </label>
        ))}
      </RadioGroup>
      {onOpenNotificationSettings === undefined ? null : (
        <Button
          variant="link"
          size="inline"
          className="self-start text-[13px]/5"
          onClick={onOpenNotificationSettings}
        >
          Notification preferences in Settings
        </Button>
      )}
    </SettingsSection>
  );
}

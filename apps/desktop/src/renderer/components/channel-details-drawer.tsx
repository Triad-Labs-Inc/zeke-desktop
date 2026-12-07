import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { XIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import {
  type ChannelDetailsTab,
  channelDetailsTabs,
  channelDetailsTabTitles,
} from "../lib/channelDetails.ts";
import { isInsidePopup } from "../lib/modalDialog.ts";
import type { ChannelEntry, ChannelsController } from "../lib/useChannels.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { ChannelDetailsAbout, descriptionEditAttribute } from "./channel-details-about.tsx";
import { ChannelDetailsMembers } from "./channel-details-members.tsx";
import {
  ChannelDetailsSettings,
  type ChannelSettingsAllowed,
} from "./channel-details-settings.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The channel details drawer: 400 pixels on the right of the channel page,
 * in the same place and of the same width as an open thread's panel
 * (`thread-panel.tsx`), never beside one (the page shows one or the
 * other). Its header says "Channel details" and the channel, with Close;
 * under it three tabs: Members (`channel-details-members.tsx`), About
 * (`channel-details-about.tsx`) and Settings
 * (`channel-details-settings.tsx`). The page owns which tab is open, so
 * the header's buttons can open it on the tab they stand for.
 *
 * It takes the focus when it opens (its heading), and Escape closes it,
 * giving the focus back to whatever opened it, or `focusWhenClosed` when
 * that is gone. An Escape inside a popup opened from it (a dialog, a menu,
 * a list box) closes only that popup, and one inside the description's
 * edit box cancels only the edit. The page keys it by channel, so another
 * channel starts afresh.
 */
export function ChannelDetailsDrawer({
  id,
  entry,
  channel,
  channels,
  members,
  messages,
  live,
  unread,
  pages,
  tab,
  onTabChange,
  onClose,
  settingsAllowed,
  onOpenNotificationSettings,
  focusWhenClosed,
}: {
  /** For the header buttons' `aria-controls`. */
  id: string;
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
  members: MembersController;
  messages: MessagesController;
  live: LiveViewEncoded | undefined;
  unread: UnreadViewEncoded | undefined;
  pages: WorkspacePageController;
  tab: ChannelDetailsTab;
  onTabChange: (tab: ChannelDetailsTab) => void;
  onClose: () => void;
  settingsAllowed: ChannelSettingsAllowed;
  onOpenNotificationSettings?: (() => void) | undefined;
  focusWhenClosed: () => HTMLElement | null;
}) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // What had the focus when the drawer opened: the button that opened it.
  const [opener] = useState(() => document.activeElement);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const close = () => {
    if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
      opener.focus();
    } else {
      focusWhenClosed()?.focus();
    }
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // An Escape while an input method composes a word is the word's; one
    // inside a popup opened from the drawer is that popup's, wherever it
    // renders (`isInsidePopup`); one in the description's edit box is the
    // edit's (it cancels it), and one in the search box clears it first.
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      isInsidePopup(event.target) ||
      (event.target instanceof Element &&
        event.target.closest(`[${descriptionEditAttribute}]`) !== null)
    ) {
      return;
    }
    event.preventDefault();
    close();
  };

  const peopleCount = channel.memberCount;

  return (
    <aside
      id={id}
      // Focusable from code only: where the focus goes when what had it goes.
      tabIndex={-1}
      aria-labelledby={titleId}
      data-channel-details=""
      onKeyDown={onKeyDown}
      // The thread panel's width and edge (`thread-panel.tsx`): 400 pixels,
      // shrinking only when the window is narrower than its minimum; the
      // main list keeps its own minimum of 360 (`channel-page.tsx`).
      className="flex w-[400px] min-w-0 shrink flex-col border-l border-border bg-background outline-none"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
        <h2
          id={titleId}
          ref={heading}
          tabIndex={-1}
          className="font-display text-base/5 font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          Channel details
        </h2>
        <span className="min-w-0 flex-1 truncate text-[13px]/5 text-muted-foreground">
          #{channel.name}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close channel details"
                onClick={close}
              />
            }
          >
            <XIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom">Close</TooltipContent>
        </Tooltip>
      </header>
      <Tabs<ChannelDetailsTab>
        value={tab}
        onValueChange={(next) => {
          if (next !== null) onTabChange(next);
        }}
        className="min-h-0 flex-1 gap-0"
      >
        <TabsList
          aria-label="Channel details sections"
          className="shrink-0 border-b border-border px-4"
        >
          {channelDetailsTabs.map((value) => (
            <TabsTrigger key={value} value={value}>
              {channelDetailsTabTitles[value]}
              {value === "members" ? (
                <>
                  <span
                    aria-hidden="true"
                    className="text-[13px]/[18px] font-normal text-muted-foreground tabular-nums"
                  >
                    {peopleCount}
                  </span>
                  <span className="sr-only"> ({peopleCount})</span>
                </>
              ) : null}
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {/* About's description edit shows the notice under itself. */}
          {tab === "about" ? null : (
            <div className="mb-3 empty:hidden">
              <Notice text={channels.notice} />
            </div>
          )}
          <TabsContent value="members">
            <ChannelDetailsMembers
              entry={entry}
              channel={channel}
              channels={channels}
              members={members}
              live={live}
              pages={pages}
            />
          </TabsContent>
          <TabsContent value="about">
            <ChannelDetailsAbout entry={entry} channel={channel} channels={channels} />
          </TabsContent>
          <TabsContent value="settings">
            <ChannelDetailsSettings
              entry={entry}
              channel={channel}
              channels={channels}
              messages={messages}
              unread={unread}
              allowed={settingsAllowed}
              onOpenNotificationSettings={onOpenNotificationSettings}
              focusWhenGone={() => heading.current}
            />
          </TabsContent>
        </div>
      </Tabs>
    </aside>
  );
}

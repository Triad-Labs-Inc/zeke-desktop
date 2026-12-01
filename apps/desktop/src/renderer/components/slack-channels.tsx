import type { SlackLinkRequest } from "@zeke/shared";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { WorkspaceChannels } from "../lib/useChannels.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { ChannelsBody, type SlackChannelRow } from "./slack-channel-rows.tsx";
import { LinkDialog, StopSyncingDialog } from "./slack-link-dialog.tsx";

/** How long typing pauses before the search goes to the server. */
const searchPauseMillis = 250;

/**
 * Settings › Slack › Channels: the Slack channels Zeke read, which Zeke
 * channel each is linked to, and how that link is doing, for everyone but
 * guests. The main process holds the pages loaded for one search only
 * while this tab is on screen (it is told so on mount and unmount,
 * `reportSlackChannelsShown`); this asks for the first page whenever it
 * holds none and no request is out, and after a pause in typing (the
 * search box is the tabs row's, so `query` comes from there), and for the
 * next on Show more.
 *
 * An owner or admin turns a row's switch on to open the link dialog, and
 * off to confirm "Stop syncing" (`slack-link-dialog.tsx`); the switch
 * moves only once the server answered, and stays focusable meanwhile. A
 * link or an unlink that failed says so under its row, with Try again.
 * Members see the same list with the switches off-limits, described by
 * the line that says who manages them. The rows are
 * `slack-channel-rows.tsx`.
 */
export function SlackChannels({
  view,
  slack,
  zekeChannels,
  canManage,
  query,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  /** The person's own channels in this workspace, for "A channel that already exists". */
  zekeChannels: WorkspaceChannels | undefined;
  canManage: boolean;
  query: string;
}) {
  const tab = view.channels;
  const { accountId, workspaceId } = view;
  const [linking, setLinking] = useState<SlackChannelRow | undefined>(undefined);
  const [stopping, setStopping] = useState<SlackChannelRow | undefined>(undefined);
  const lastAsked = useRef<string | undefined>(tab === null ? undefined : tab.query);
  // The switch last pressed: the dialogs give it the focus back.
  const lastSwitch = useRef<HTMLElement | null>(null);
  const { act } = slack;
  const noChannels = tab === null;

  // The main process holds the Channels tab only while it is on screen.
  useEffect(() => {
    void act(() => window.zeke.reportSlackChannelsShown(accountId, workspaceId, true));
    return () => {
      window.zeke
        .reportSlackChannelsShown(accountId, workspaceId, false)
        .catch((error: unknown) => {
          console.error("Could not say the Slack Channels tab closed", error);
        });
    };
  }, [act, accountId, workspaceId]);

  // No channels held and no request out (the tab opened, or the main
  // process dropped them): ask at once for the search in the box. An ask
  // that cannot start yet (no session, the workspace not on screen) is kept
  // by the main process, which starts it once it can
  // (`startWantedChannelsLoad`); a failure shows with Try again instead.
  const askNow = useEffectEvent(() => {
    lastAsked.current = query;
    void act(() => window.zeke.searchSlackChannels(accountId, workspaceId, query));
  });
  useEffect(() => {
    if (noChannels) {
      askNow();
    }
  }, [noChannels]);

  // Each search after a pause in typing.
  useEffect(() => {
    if (noChannels || lastAsked.current === query) {
      return undefined;
    }
    const timer = setTimeout(() => {
      lastAsked.current = query;
      void act(() => window.zeke.searchSlackChannels(accountId, workspaceId, query));
    }, searchPauseMillis);
    return () => clearTimeout(timer);
  }, [noChannels, act, accountId, workspaceId, query]);

  const searchAgain = () => {
    lastAsked.current = query;
    void act(() => window.zeke.searchSlackChannels(accountId, workspaceId, query));
  };
  const sendAgain = (slackChannelId: string, request: SlackLinkRequest) =>
    void act(() =>
      request.kind === "link"
        ? window.zeke.linkSlackChannel(accountId, workspaceId, slackChannelId, request.target)
        : window.zeke.unlinkSlackChannel(accountId, workspaceId, slackChannelId, request.linkId),
    );

  return (
    <div className="flex flex-col gap-3.5">
      <ChannelsBody
        tab={tab}
        query={query}
        canManage={canManage}
        onSwitch={(row, on, element) => {
          lastSwitch.current = element;
          if (on) setLinking(row);
          else setStopping(row);
        }}
        onSendAgain={sendAgain}
        onTryAgain={searchAgain}
        onMore={() => void act(() => window.zeke.moreSlackChannels(accountId, workspaceId))}
      />
      <LinkDialog
        row={linking}
        view={view}
        slack={slack}
        zekeChannels={zekeChannels}
        finalFocus={() => lastSwitch.current}
        onClose={() => setLinking(undefined)}
      />
      <StopSyncingDialog
        row={stopping}
        view={view}
        slack={slack}
        finalFocus={() => lastSwitch.current}
        onClose={() => setStopping(undefined)}
      />
    </div>
  );
}

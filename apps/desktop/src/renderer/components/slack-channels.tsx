import type { SlackLinkRequest } from "@zeke/shared";
import { spacedChannelName } from "@zeke/shared/channelNames";
import { useRef, useState } from "react";
import type { WorkspaceChannels } from "../lib/useChannels.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { ChannelsBody, type SlackChannelRow } from "./slack-channel-rows.tsx";
import { type AutoSyncFailure, UndoAutoSyncDialog } from "./slack-auto-sync.tsx";
import { LinkDialog, StopSyncingDialog } from "./slack-link-dialog.tsx";

/**
 * Settings › Slack › Channels: the Slack channels Zeke read, which Zeke
 * channel each is linked to, and how that link is doing, for everyone but
 * guests. The main process holds the pages loaded for one search only
 * while this tab is on screen; this tab's loads are those of every paged
 * tab (`useSlackTabLoads`), with the next page on Show more.
 *
 * An owner or admin turns a row's switch on to open the link dialog, and
 * off to confirm "Stop syncing" (`slack-link-dialog.tsx`); the switch
 * moves only once the server answered, and stays focusable meanwhile. A
 * link or an unlink that failed says so under its row, with Try again
 * when sending it again can work. Members see the same list with the
 * switches off-limits, described by the line that says who manages them.
 * The rows are `slack-channel-rows.tsx`.
 *
 * A dialog follows its row as the tab reloads: when the row goes, or
 * someone else links it (or turns its link off) while the dialog is open,
 * the dialog closes and the tab says why (`dialogNotice`).
 *
 * With Zeke Sync approved (a server with `SLACK_BOT=on`), a linked row
 * also says where the bot stands, the step to do in Slack by hand when
 * Zeke could not add it, and "Add Zeke Sync" for an owner or admin the
 * server offers it to; an older server, or one with the bot off, says
 * none of it.
 *
 * A linked row says "Copying history · 62%" while its history is copied:
 * the channel list's copy of that, which the rooms update while it runs,
 * wins over the tab's own, as old as its last load.
 *
 * A row auto-sync linked says "New from Slack" for a week, and, for an
 * owner or admin while nobody wrote in it from Zeke (auto-sync's list,
 * which Settings holds for them, says `canUndo`), offers Undo, which asks
 * first (`UndoAutoSyncDialog`); one refused says why under the row.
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
  zekeChannels: WorkspaceChannels | undefined;
  canManage: boolean;
  query: string;
}) {
  // Only channels whose list entry says how their copy stands (`null`
  // for none); an entry that leaves it out (a server before it) says
  // nothing, and the tab's own answer stands.
  const copies = new Map(
    (zekeChannels?.channels ?? []).flatMap((channel) =>
      channel.slack !== undefined && channel.slack !== null && channel.slack.history !== undefined
        ? [[channel.id, channel.slack.history] as const]
        : [],
    ),
  );
  const tab = view.channels;
  const { accountId, workspaceId } = view;
  const [linking, setLinking] = useState<SlackChannelRow | undefined>(undefined);
  const [stopping, setStopping] = useState<SlackChannelRow | undefined>(undefined);
  const [dialogNotice, setDialogNotice] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<SlackChannelRow | null>(null);
  // The Undo last pressed: its dialog gives it the focus back while it is there.
  const lastUndo = useRef<HTMLElement | null>(null);
  // The switch last pressed: the dialogs give it the focus back.
  const lastSwitch = useRef<HTMLElement | null>(null);
  const { act } = slack;
  const { searchAgain } = useSlackTabLoads({
    slack,
    held: tab !== null,
    heldQuery: tab?.query,
    query,
    // A channel search is its text alone.
    filter: null,
    heldFilter: null,
    sameFilter: () => true,
    report: (shown) => window.zeke.reportSlackChannelsShown(accountId, workspaceId, shown),
    search: (asked) => window.zeke.searchSlackChannels(accountId, workspaceId, asked),
  });

  const rowOf = (id: string | undefined) =>
    id === undefined ? undefined : tab?.channels.find((row) => row.id === id);
  const sendAgain = (slackChannelId: string, request: SlackLinkRequest) =>
    void act(() =>
      request.kind === "link"
        ? window.zeke.linkSlackChannel(accountId, workspaceId, slackChannelId, request.target)
        : request.kind === "unlink"
          ? window.zeke.unlinkSlackChannel(accountId, workspaceId, slackChannelId, request.linkId)
          : window.zeke.addSlackBot(accountId, workspaceId, slackChannelId, request.linkId),
    );

  return (
    <div className="flex flex-col gap-3.5">
      <p role="status" className={dialogNotice === null ? "sr-only" : "text-[13px]/[18px]"}>
        {dialogNotice}
      </p>
      <ChannelsBody
        tab={tab}
        query={query}
        canManage={canManage}
        copies={copies}
        onSwitch={(row, on, element) => {
          lastSwitch.current = element;
          setDialogNotice(null);
          if (on) setLinking(row);
          else setStopping(row);
        }}
        onAddBot={(row, linkId) => sendAgain(row.id, { kind: "bot", linkId })}
        onSendAgain={sendAgain}
        onTryAgain={searchAgain}
        onMore={() => void act(() => window.zeke.moreSlackChannels(accountId, workspaceId))}
        autoSync={view.autoSync}
        onUndo={(row, element) => {
          lastUndo.current = element;
          setUndoing(row);
        }}
        onSendAutoSyncAgain={(slackChannelId, action: AutoSyncFailure["action"]) =>
          void act(() =>
            window.zeke.decideSlackAutoSync(accountId, workspaceId, slackChannelId, action),
          )
        }
      />
      <UndoAutoSyncDialog
        row={undoing}
        view={view}
        slack={slack}
        finalFocus={() =>
          lastUndo.current?.isConnected === true ? lastUndo.current : lastSwitch.current
        }
        onClose={() => setUndoing(null)}
      />
      <LinkDialog
        row={linking}
        current={rowOf(linking?.id)}
        view={view}
        slack={slack}
        finalFocus={() => lastSwitch.current}
        onClose={() => setLinking(undefined)}
        onGone={(name, linked) => {
          setLinking(undefined);
          setDialogNotice(
            linked
              ? `${spacedChannelName(name)} was linked by someone else meanwhile.`
              : `${spacedChannelName(name)} is no longer in the list.`,
          );
        }}
      />
      <StopSyncingDialog
        row={stopping}
        current={rowOf(stopping?.id)}
        view={view}
        slack={slack}
        finalFocus={() => lastSwitch.current}
        onClose={() => setStopping(undefined)}
        onGone={(name) => {
          setStopping(undefined);
          setDialogNotice(`The link of ${spacedChannelName(name)} was turned off meanwhile.`);
        }}
      />
    </div>
  );
}

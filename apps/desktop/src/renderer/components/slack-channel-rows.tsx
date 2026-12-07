import type { SlackHistory, SlackLinkRequest } from "@zeke/shared";
import type { SlackBotChannelState } from "@zeke/shared/slackBot";
import { spacedChannelName } from "@zeke/shared/channelNames";
import { slackLinkAttentionLines, slackUnlinkReasonLines } from "@zeke/shared/slackChannelLimits";
import { useId, useLayoutEffect, useRef } from "react";
import { isNewFromSlack, type UndoState, undoStateOf } from "../lib/slackAutoSync.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackWorkspace } from "../lib/useSlack.ts";
import { ChannelMark } from "./channels.tsx";
import { SlackCard } from "./slack-card.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { copyingHistoryLabel, stoppedHistoryLine, waitingHistoryLine } from "./slack-history.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Progress } from "./ui/progress.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Switch } from "./ui/switch.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

export type ChannelsTab = NonNullable<SlackWorkspace["channels"]>;
export type SlackChannelRow = ChannelsTab["channels"][number];
type LinkFailure = ChannelsTab["linkFailures"][number];
type AutoSyncView = NonNullable<SlackWorkspace["autoSync"]>;

/**
 * What the tab says when the server refused the channels for the person's
 * role (`refused`): the window owns the words, the view carries the fact.
 */
const notAllowedToSeeChannels = "Only owners, admins and members can see the channels from Slack.";

/**
 * The Channels tab's list (`slack-channels.tsx`): loading, failed with Try
 * again, empty, or the table, with Show more after it, which moves the
 * focus to the first new row once its page is in, as the Members and Apps tabs do.
 */
/**
 * A row's history copy, the freshest known: the channel list's, which the
 * rooms update while the copy runs, else the tab's own, as old as its load.
 */
const historyOfRow = (
  row: SlackChannelRow,
  copies: ReadonlyMap<string, SlackHistory | null>,
): SlackHistory | null => {
  const channelId = row.link?.channel?.id;
  const tabs = row.link?.history ?? null;
  // The channel list's answer wins whenever it has one, a `null` (no copy)
  // included, over the tab's older one.
  return channelId !== undefined && copies.has(channelId) ? (copies.get(channelId) ?? null) : tabs;
};

export function ChannelsBody({
  tab,
  query,
  canManage,
  copies,
  onSwitch,
  onAddBot,
  onSendAgain,
  onTryAgain,
  onMore,
  autoSync,
  onUndo,
  onRetryUndo,
}: {
  tab: ChannelsTab | null;
  query: string;
  canManage: boolean;
  /** Each Zeke channel's history copy, as the channel list says it. */
  copies: ReadonlyMap<string, SlackHistory | null>;
  onSwitch: (row: SlackChannelRow, on: boolean, element: HTMLElement | null) => void;
  /** "Add Zeke Sync" pressed on a row whose link offers it (`canAddBot`). */
  onAddBot: (row: SlackChannelRow, linkId: string) => void;
  onSendAgain: (slackChannelId: string, request: SlackLinkRequest) => void;
  onTryAgain: () => void;
  onMore: () => void;
  /** Auto-sync's list, held for an owner or admin: what Undo may do on each row. */
  autoSync: AutoSyncView | null;
  /** Undo pressed on a row auto-sync linked: its confirmation opens. */
  onUndo: (row: SlackChannelRow, element: HTMLElement) => void;
  /** Try again on an Undo that could not reach the server. */
  onRetryUndo: (slackChannelId: string) => void;
}) {
  const managedId = useId();
  const tableRef = useRef<HTMLTableElement>(null);
  // How many rows were shown when Show more was pressed: the first row
  // after them takes the focus once its page is in.
  const focusFrom = useRef<number | null>(null);
  const rowCount = tab?.channels.length ?? 0;
  const loadingMore = tab?.loadingMore ?? false;
  const announceUnreachable = useAnnouncedLine(tab?.status === "unreachable");
  useLayoutEffect(() => {
    const from = focusFrom.current;
    if (from === null) {
      return;
    }
    if (rowCount > from) {
      focusFrom.current = null;
      tableRef.current?.querySelectorAll<HTMLElement>("tbody tr[data-channel]")[from]?.focus();
    } else if (!loadingMore) {
      // The page failed or added none: the focus stays on Show more.
      focusFrom.current = null;
    }
  }, [rowCount, loadingMore]);

  if (tab === null || (tab.status === "loading" && tab.channels.length === 0)) {
    return (
      <p role="status" className="text-[13px]/[18px] text-muted-foreground">
        Loading channels…
      </p>
    );
  }
  if (tab.status === "unreachable" && tab.channels.length === 0) {
    return (
      <FailureLine
        text={
          tab.refused ? notAllowedToSeeChannels : "Zeke could not load the channels from Slack."
        }
        announce={announceUnreachable}
        onTryAgain={onTryAgain}
      />
    );
  }
  if (tab.channels.length === 0) {
    return (
      <p className="text-[13px]/[18px] text-muted-foreground">
        {query.trim() === ""
          ? "Zeke has not found any channels in Slack yet."
          : "No channel in Slack matches that."}
      </p>
    );
  }
  const failures = new Map(tab.linkFailures.map((failure) => [failure.slackChannelId, failure]));

  const shownIds = new Set(tab.channels.map((row) => row.id));
  // A failure whose row the reload took away says so above the list.
  const orphaned = tab.linkFailures.filter((failure) => !shownIds.has(failure.slackChannelId));
  return (
    <div className="flex flex-col gap-3">
      {canManage ? null : (
        <p id={managedId} className="text-[13px]/[18px] text-muted-foreground">
          Linked channels are managed by admins.
        </p>
      )}
      {tab.status === "unreachable" ? (
        <FailureLine
          text={
            tab.refused
              ? notAllowedToSeeChannels
              : "Zeke could not reach the server, so this may be out of date."
          }
          announce={announceUnreachable}
          onTryAgain={onTryAgain}
        />
      ) : null}
      {orphaned.map((failure) => (
        <OrphanedFailure key={failure.slackChannelId} failure={failure} />
      ))}
      <SlackCard as="div" data-slack-channels-list="" className="gap-0 overflow-hidden p-0">
        <Table ref={tableRef} className={cardTableClass}>
          <TableHeader className="bg-sidebar/60">
            <TableRow>
              <TableHead scope="col">Slack channel</TableHead>
              <TableHead scope="col" className="w-[190px]">
                In Zeke
              </TableHead>
              <TableHead scope="col" className="w-[200px]">
                Status
              </TableHead>
              <TableHead scope="col" className="w-12 text-right">
                Link
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tab.channels.map((row) => (
              <ChannelRows
                key={row.id}
                row={row}
                canManage={canManage}
                history={historyOfRow(row, copies)}
                managedId={canManage ? undefined : managedId}
                saving={tab.linking.includes(row.id)}
                outdated={tab.outdated.includes(row.id)}
                failure={failures.get(row.id)}
                onSwitch={onSwitch}
                onAddBot={onAddBot}
                onSendAgain={onSendAgain}
                undo={undoStateOf(autoSync, row.id)}
                onUndo={onUndo}
                onRetryUndo={onRetryUndo}
              />
            ))}
          </TableBody>
        </Table>
      </SlackCard>
      {tab.hasMore ? (
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            // Not `disabled` while the page loads: the button keeps the focus.
            aria-disabled={tab.loadingMore ? true : undefined}
            onClick={() => {
              if (tab.loadingMore) return;
              focusFrom.current = tab.channels.length;
              onMore();
            }}
          >
            Show more
          </Button>
          {tab.loadingMore ? (
            <p role="status" className="text-[13px]/[18px] text-muted-foreground">
              Loading more channels…
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The table inside its card: the first and last columns keep the card's
 * 16-pixel inset, and the header row is a little taller.
 */
const cardTableClass =
  "[&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4 [&_th]:h-9";

/** A channel's row, and under it, when its link or unlink failed, why, with Try again. */
function ChannelRows({
  row,
  canManage,
  history,
  managedId,
  saving,
  outdated,
  failure,
  onSwitch,
  onAddBot,
  onSendAgain,
  undo,
  onUndo,
  onRetryUndo,
}: {
  row: SlackChannelRow;
  canManage: boolean;
  /** Its link's history copy, the freshest known. */
  history: SlackHistory | null;
  /** The line that says admins manage the links, for a member's switch. */
  managedId: string | undefined;
  saving: boolean;
  /** Its link or unlink ended without the row as it is now: the switch may be out of date. */
  outdated: boolean;
  failure: LinkFailure | undefined;
  onSwitch: (row: SlackChannelRow, on: boolean, element: HTMLElement | null) => void;
  onAddBot: (row: SlackChannelRow, linkId: string) => void;
  onSendAgain: (slackChannelId: string, request: SlackLinkRequest) => void;
  /** Undo of this channel, if auto-sync linked it (`undoStateOf`). */
  undo: UndoState;
  onUndo: (row: SlackChannelRow, element: HTMLElement) => void;
  onRetryUndo: (slackChannelId: string) => void;
}) {
  const switchRef = useRef<HTMLButtonElement>(null);
  const undoFailure = undo.failure;
  const announceUndoFailure = useAnnouncedLine(undoFailure !== undefined);
  const newFromSlack = row.autoSync?.state === "synced" && isNewFromSlack(row.autoSync.at);
  const savingId = useId();
  const outdatedId = useId();
  const link = row.link;
  const offersUndo = canManage && link !== null && undo.canUndo;
  const announceFailure = useAnnouncedLine(failure !== undefined);
  const describedBy = [managedId, saving ? savingId : undefined, outdated ? outdatedId : undefined]
    .filter((id) => id !== undefined)
    .join(" ");
  return (
    <>
      <TableRow
        data-channel=""
        tabIndex={-1}
        className="h-[52px]"
        aria-busy={saving ? true : undefined}
      >
        <TableCell>
          <div className="flex min-w-0 items-center gap-2">
            <ChannelMark visibility={row.isPrivate ? "private" : "public"} />
            <span title={row.name} className="min-w-0 truncate text-sm/5 font-medium">
              {row.name}
            </span>
            {row.isPrivate ? <span className="sr-only">, private</span> : null}
            {row.isShared ? (
              <Badge variant="external">
                <span aria-hidden="true">EXT</span>
                <span className="sr-only">Shared with another company</span>
              </Badge>
            ) : null}
            {newFromSlack ? <Badge variant="tag">New from Slack</Badge> : null}
          </div>
        </TableCell>
        <TableCell>
          {link === null ? (
            <span className="text-sm/5 text-muted-foreground">
              <span aria-hidden="true">—</span>
              <span className="sr-only">Not in Zeke</span>
            </span>
          ) : link.channel === null ? (
            // A private channel the person is not in: not even that it is private.
            <span className="text-sm/5 text-muted-foreground">Linked</span>
          ) : (
            <span className="flex min-w-0 items-center gap-2">
              <ChannelMark visibility={link.channel.visibility} />
              <span title={link.channel.name} className="min-w-0 truncate text-sm/5">
                {link.channel.name}
              </span>
            </span>
          )}
        </TableCell>
        <TableCell>
          <LinkStatus
            channelName={row.name}
            link={link}
            history={history}
            unlinkedReason={canManage ? row.unlinkedReason : null}
          />
          {link?.sharedInvite?.status === "pending" ? (
            <div className="pl-3.5 text-xs/4 text-muted-foreground wrap-anywhere">
              Waiting for {link.sharedInvite.recipientEmail} to accept
            </div>
          ) : link?.sharedInvite?.status === "declined" ? (
            <div className="pl-3.5 text-xs/4 text-destructive wrap-anywhere">
              Invite to {link.sharedInvite.recipientEmail} declined
            </div>
          ) : null}
          {link?.bot === undefined ? null : (
            <BotStatus
              state={link.bot}
              channelName={row.name}
              canAdd={link.canAddBot === true}
              saving={saving}
              onAdd={() => onAddBot(row, link.id)}
            />
          )}
          {!offersUndo ? null : (
            <div className="pt-1 pl-3.5">
              <Button
                variant="outline"
                className="h-6 px-2 text-xs/4"
                aria-label={`Undo auto-sync: remove ${spacedChannelName(row.name)} from Zeke`}
                disabled={undo.busy}
                focusableWhenDisabled
                onClick={(event) => onUndo(row, event.currentTarget)}
              >
                Undo auto-sync
              </Button>
            </div>
          )}
        </TableCell>
        <TableCell className="text-right">
          {saving ? (
            // Said with the switch while its link saves: it does not move yet.
            <span id={savingId} className="sr-only">
              Saving…
            </span>
          ) : null}
          {outdated ? (
            // Said with the switch until the tab loads the row again.
            <span id={outdatedId} className="sr-only">
              Checking this link again…
            </span>
          ) : null}
          <Switch
            ref={switchRef}
            aria-label={`Link ${spacedChannelName(row.name)}`}
            aria-describedby={describedBy === "" ? undefined : describedBy}
            checked={link !== null}
            // Off-limits for a member, and while its link saves or is
            // outdated, it stays focusable: the focus the dialog gave back
            // to it stays.
            unavailable={!canManage || saving || outdated}
            onCheckedChange={(on) => onSwitch(row, on, switchRef.current)}
          />
        </TableCell>
      </TableRow>
      {failure === undefined ? null : (
        <TableRow className="border-t-0">
          <TableCell colSpan={4} className="pb-2">
            <FailureLine
              text={failure.notice}
              announce={announceFailure}
              onTryAgain={failure.canRetry ? () => onSendAgain(row.id, failure.request) : undefined}
            />
          </TableCell>
        </TableRow>
      )}
      {undoFailure === undefined ? null : (
        <TableRow className="border-t-0">
          <TableCell colSpan={4} className="pb-2">
            <FailureLine
              text={undoFailure.notice}
              announce={announceUndoFailure}
              onTryAgain={undoFailure.canRetry ? () => onRetryUndo(row.id) : undefined}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

/**
 * Where the Zeke Sync bot stands in a linked Slack channel, said only by a
 * server with `SLACK_BOT=on` whose bot is approved (`link.bot`), so
 * nothing here shows otherwise.
 */
export const slackBotStateLine = (state: SlackBotChannelState, channelName: string): string =>
  state === "add-by-hand"
    ? `Add @Zeke Sync to #${channelName} in Slack (/invite @Zeke Sync)`
    : slackBotStateLines[state];

/** The bot's states that need no channel name to say. */
const slackBotStateLines: Readonly<Record<Exclude<SlackBotChannelState, "add-by-hand">, string>> = {
  in: "Zeke Sync is in the channel.",
  adding: "Zeke Sync is not in the channel yet. Zeke is trying to add it.",
  removed: "Zeke Sync was removed in Slack.",
};

/**
 * Under a linked row's status: where the bot stands, and "Add Zeke Sync"
 * for an owner or admin the server offers it to (`canAddBot`), off while
 * the row saves.
 */
function BotStatus({
  state,
  channelName,
  canAdd,
  saving,
  onAdd,
}: {
  state: SlackBotChannelState;
  channelName: string;
  canAdd: boolean;
  saving: boolean;
  onAdd: () => void;
}) {
  return (
    <div className="flex flex-col items-start pl-3.5" data-slack-bot={state}>
      <span className="text-xs/4 text-muted-foreground">
        {slackBotStateLine(state, channelName)}
      </span>
      {canAdd ? (
        <Button
          variant="link"
          className="h-4 px-0 py-0 text-xs/4"
          disabled={saving}
          onClick={onAdd}
        >
          Add Zeke Sync
        </Button>
      ) : null}
    </div>
  );
}

/** A link's failure whose row is no longer in the list, with the row's name. */
function OrphanedFailure({ failure }: { failure: LinkFailure }) {
  const announce = useAnnouncedLine(true);
  return (
    <FailureLine
      text={`${spacedChannelName(failure.channelName)}: ${failure.notice}`}
      announce={announce}
    />
  );
}

/**
 * "Not linked" (with why, for an owner or admin, when Zeke turned the link
 * off), "Linked", "Copying history · 62%" while its history is copied
 * (with why it is paused, when it is), "Linked" with why its history
 * stopped copying, or "Needs attention" with why and what to do.
 */
function LinkStatus({
  channelName,
  link,
  history,
  unlinkedReason,
}: {
  channelName: string;
  link: SlackChannelRow["link"];
  history: SlackHistory | null;
  unlinkedReason: SlackChannelRow["unlinkedReason"];
}) {
  if (link === null) {
    if (unlinkedReason === null) {
      return <span className="text-[13px]/[18px] text-muted-foreground">Not linked</span>;
    }
    return (
      <div className="flex flex-col">
        <span className="text-[13px]/[18px] text-muted-foreground">Not linked</span>
        <span className="text-xs/4 text-muted-foreground">
          {slackUnlinkReasonLines[unlinkedReason]}
        </span>
      </div>
    );
  }
  if (link.attention !== null) {
    return (
      <div className="flex flex-col">
        <span className="flex">
          <Badge variant="danger">
            <StatusDot variant="attention" />
            Needs attention
          </Badge>
        </span>
        <span className="pl-3.5 text-xs/4 text-muted-foreground">
          {slackLinkAttentionLines[link.attention]}
        </span>
      </div>
    );
  }
  if (history?.state === "copying") {
    return (
      <div className="flex flex-col">
        <span className="flex items-center gap-[7px] text-[13px]/[18px] tabular-nums">
          <StatusDot variant="working" />
          {copyingHistoryLabel(history.percent)}
        </span>
        {/* The 180 days of history copied so far; the words above say it too. */}
        <div className="py-1 pl-3.5">
          <Progress
            tone="clay"
            className="max-w-[140px]"
            value={history.percent}
            aria-label={`History of ${spacedChannelName(channelName)} copied so far`}
          />
        </div>
        {history.waiting === undefined ? null : (
          <span className="pl-3.5 text-xs/4 text-muted-foreground">
            {waitingHistoryLine(history.waiting)}
          </span>
        )}
      </div>
    );
  }
  if (history?.state === "failed") {
    return (
      <div className="flex flex-col">
        <span className="flex items-center gap-[7px] text-[13px]/[18px]">
          <StatusDot variant="connected" />
          Linked
        </span>
        <span className="pl-3.5 text-xs/4 text-muted-foreground">
          {stoppedHistoryLine(history.failure)}
        </span>
      </div>
    );
  }
  return (
    <span className="flex items-center gap-[7px] text-[13px]/[18px]">
      <StatusDot variant="connected" />
      Linked
    </span>
  );
}

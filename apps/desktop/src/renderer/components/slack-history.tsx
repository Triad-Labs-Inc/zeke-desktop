import type { SlackHistory } from "@zeke/shared";
import { createContext, use } from "react";
import { windowLocale } from "../lib/days.ts";
import { WorkingSpinner } from "./onboarding-layout.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Progress } from "./ui/progress.tsx";

/**
 * Where a linked channel's copied Slack history starts: a line above the
 * oldest message the history copy wrote (`Message.slackHistory`), with a
 * pill that opens the copy's panel ("Synced with Slack # general", and
 * "Copying history · 62%" with its bar, or "History copied"). The main
 * list puts it above the first such message only, and only once nothing
 * older is left to load (`layoutMessages`), as its own list item: a copy
 * into a channel that had messages sits among them by time, and the line
 * is drawn once. No message row reads
 * the copy's progress: the line reads it from {@link SlackHistoryContext},
 * which the list fills from the channel's view (`ChannelView.slack`).
 */

/** The channel's Slack name and its history copy, for the line; `null` for a channel not linked. */
export const SlackHistoryContext = createContext<{
  readonly channelName: string;
  readonly history: SlackHistory | null;
} | null>(null);

const lineDayFormat = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "long" });
const lineDayWithYearFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "long",
  year: "numeric",
});

/** "5 June", or "5 June 2025" for another year than `now`'s. */
export const historyLineDay = (sentAt: string, now: Date = new Date()) => {
  const date = new Date(sentAt);
  return date.getFullYear() === now.getFullYear()
    ? lineDayFormat.format(date)
    : lineDayWithYearFormat.format(date);
};

/**
 * "Linked to Slack #general on 5 June", the line where a Slack channel was
 * linked to a channel that had messages (`SlackLinkedLine` in
 * `message-rows.tsx`): its Slack name then, and the day it was linked
 * (`sentAt`), in the person's locale, with the year when not `now`'s.
 * A channel auto-sync made and linked (`automatic`) says "Linked to Slack
 * #general automatically on 5 June".
 */
export const slackLinkedWords = (
  slackChannelName: string,
  sentAt: string,
  automatic = false,
  now: Date = new Date(),
) =>
  `Linked to Slack #${slackChannelName}${automatic ? " automatically" : ""} on ${historyLineDay(sentAt, now)}`;

/** "Copying history · 62%", the words of a copy still running. */
export const copyingHistoryLabel = (percent: number) => `Copying history · ${percent}%`;

/** Why a copy stopped before it was done, in words, from its `failure`. */
export const stoppedHistoryLine = (failure: SlackHistory["failure"]): string => {
  switch (failure) {
    case "now-private":
      return "History stopped copying: this channel became private in Slack.";
    case "unlinked":
      return "History stopped copying when the channel was unlinked. Link it again to go on.";
    case "slack-channel-closed":
      return "History stopped copying: the channel was deleted in Slack.";
    case "no-room":
      return "History could not be copied: this channel has been linked and unlinked too many times. Link the Slack channel to a new channel to copy its history.";
    case "bad-data":
      return "History stopped copying: Slack sent something Zeke could not store. Link the Slack channel to a new channel to copy its history.";
    default:
      return "History stopped copying. Link the Slack channel to a new channel to copy its history.";
  }
};

const waitingHistoryLines: Readonly<Record<NonNullable<SlackHistory["waiting"]>, string>> = {
  "rate-limited": "Paused, waiting for Slack. It continues by itself.",
  "no-reader":
    "Paused: nobody connected can read this channel in Slack. It continues once someone can.",
  archived: "Paused: the channel is archived in Slack. It continues if it is unarchived.",
  starting:
    "Starting: waiting to read the channel's newest message in Slack. It continues by itself.",
};

/** Why a copy still running is paused, in words, from its `waiting`: it goes on by itself. */
export const waitingHistoryLine = (waiting: NonNullable<SlackHistory["waiting"]>): string =>
  waitingHistoryLines[waiting];

/** "History paused · 62%", the words of a copy waiting on Slack or on someone. */
export const pausedHistoryLabel = (percent: number) => `History paused · ${percent}%`;

/**
 * In a linked channel's header while its Slack history is still copying:
 * "Copying history · 62%" with the working ring, or "History paused · 62%"
 * while it waits (why, in its tooltip). Nothing to press, and no live
 * region: each step of the copy is not worth announcing.
 */
export function SlackHistoryPill({ history }: { history: SlackHistory | null | undefined }) {
  if (history === null || history === undefined || history.state !== "copying") {
    return null;
  }
  // Starting is the copy getting going, not a pause.
  const waiting = history.waiting === "starting" ? undefined : history.waiting;
  return (
    <span
      data-slack-history-pill=""
      title={waiting === undefined ? undefined : waitingHistoryLine(waiting)}
      className="flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-onboarding-border bg-sidebar px-2.5 text-xs/4 whitespace-nowrap text-muted-foreground tabular-nums"
    >
      {waiting === undefined ? <WorkingSpinner /> : null}
      {waiting === undefined
        ? copyingHistoryLabel(history.percent)
        : pausedHistoryLabel(history.percent)}
    </span>
  );
}

/** The line above the oldest copied message: `sentAt` is when that message was sent. */
export function SlackHistoryLine({ sentAt }: { sentAt: string }) {
  const linked = use(SlackHistoryContext);
  const history = linked?.history ?? null;
  const day = historyLineDay(sentAt);
  return (
    <li className="flex items-center gap-3 pt-5 pb-1" data-slack-history-line="">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              // Uppercase in CSS only: the words, and the button's name, stay as written.
              className="h-[26px] gap-[7px] rounded-full border-onboarding-border bg-sidebar px-[11px] font-mono text-[11px]/4 font-medium tracking-[0.06em] text-muted-foreground uppercase"
            />
          }
        >
          <SlackMark className="size-[11px] text-slack-mark" />
          History from Slack, from {day}
        </PopoverTrigger>
        <PopoverContent
          aria-label="History from Slack"
          side="bottom"
          className="flex w-[340px] flex-col gap-2.5 rounded-[10px] px-4 py-3.5"
        >
          {linked === null ? (
            // The channel is no longer linked: what was copied stays.
            <p className="text-[13px]/[18px] font-semibold">Copied from Slack</p>
          ) : (
            <div className="flex flex-col gap-0.5">
              <p className="text-[13px]/[18px] font-semibold">
                Synced with Slack # {linked.channelName}
              </p>
              <p className="text-[13px]/[18px] text-muted-foreground">
                New messages arrive live. Older history is copied in the background.
              </p>
            </div>
          )}
          {/* Nothing about the copy once no link remains: what was copied stays. */}
          {linked === null || history === null ? null : history.state === "done" ? (
            <p className="text-xs/4 text-muted-foreground">History copied</p>
          ) : history.state === "failed" ? (
            <p className="text-xs/4 text-muted-foreground">{stoppedHistoryLine(history.failure)}</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Progress tone="clay" value={history.percent} aria-label="History copied so far" />
              <p className="text-xs/4 text-muted-foreground">
                {copyingHistoryLabel(history.percent)}
              </p>
              {history.waiting === undefined ? null : (
                <p className="text-xs/4 text-muted-foreground">
                  {waitingHistoryLine(history.waiting)}
                </p>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </li>
  );
}

import { LockIcon } from "lucide-react";
import { useCallback, useId, useState } from "react";
import type { SlackDmLinkActionResult } from "../../ipc.ts";
import type { ConversationEntry } from "../lib/conversations.ts";
import { conversationParticipants, isSyncedSlackDm, namesInWords } from "../lib/conversations.ts";
import type { SlackWorkspace } from "../lib/useSlack.ts";
import { historyLineDay } from "./slack-history.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * Synced Slack DM indicators inside a conversation:
 *
 * - {@link SlackDmHeaderMark}: small Slack mark beside a synced or per-DM
 *   stopped conversation's heading (interactive popover when the viewer can
 *   stop or resume sync, plain tooltip otherwise), plus an amber "EXT DM"
 *   pill for an external Slack Connect DM.
 * - {@link SlackDmHistoryLine}: padlock pill line between hairlines at the
 *   top of a synced DM's messages saying who brought it in, since/on when,
 *   and that only its participants can see it.
 * - {@link SlackDmComposerHint}: quiet hint under a synced DM's message box
 *   when replies stay in Zeke (not connected, DM sync off, per-DM stopped, or
 *   inbound-only all-Zeke DM) or when Slack-only participants are present.
 */

const firstNameOf = (name: string) => name.trim().split(/\s+/)[0] || name;

const numberWords: Readonly<Record<number, string>> = {
  3: "three",
  4: "four",
  5: "five",
  6: "six",
  7: "seven",
  8: "eight",
  9: "nine",
};

const groupCountWord = (count: number) => numberWords[count] ?? String(count);

/** Shared async state for per-DM stop/resume actions; notice automatically resets when `scopeKey` changes. */
function useDmSyncAction(scopeKey: string) {
  const [busy, setBusy] = useState(false);
  const [noticeState, setNoticeState] = useState<{
    readonly scopeKey: string;
    readonly text: string;
  } | null>(null);

  const notice =
    noticeState !== null && noticeState.scopeKey === scopeKey ? noticeState.text : null;
  const clearNotice = useCallback(() => setNoticeState(null), []);

  const run = useCallback(
    async (act: () => Promise<SlackDmLinkActionResult>): Promise<boolean> => {
      if (busy) return false;
      setBusy(true);
      setNoticeState(null);
      try {
        const result = await act();
        if (result.ok) {
          return true;
        }
        setNoticeState({ scopeKey, text: result.notice });
        return false;
      } catch {
        setNoticeState({ scopeKey, text: "Zeke could not do that. Try again." });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, scopeKey],
  );

  return { busy, notice, clearNotice, run };
}

export type SlackDmHeaderMode = "synced" | "inbound-only" | "stopped-shared" | "stopped";

const headerMarkCopy = (mode: SlackDmHeaderMode, external: boolean) => {
  switch (mode) {
    case "synced":
      return {
        ariaLabel: external
          ? "Synced with an external Slack direct message"
          : "Synced with Slack direct message",
        muted: false,
        title: external ? "Synced with external Slack DM" : "Synced with Slack",
        body: "Messages here mirror both ways with Slack.",
        actionLabel: "Stop syncing with Slack",
        busyLabel: "Stopping…",
        footnote: "Past messages stay in Zeke.",
      };
    case "inbound-only":
      return {
        ariaLabel: external
          ? "Synced with an external Slack direct message"
          : "Synced with Slack direct message",
        muted: false,
        title: "Receiving from Slack",
        body: "Messages from Slack still arrive here, but replies stay in Zeke until everyone turns on Slack DM sync.",
        actionLabel: "Stop syncing with Slack",
        busyLabel: "Stopping…",
        footnote: "Past messages stay in Zeke.",
      };
    case "stopped-shared":
      return {
        ariaLabel: "Slack sync stopped for you on this direct message",
        muted: true,
        title: "Slack sync stopped for you",
        body: "You stopped syncing this DM. Another person still syncs it from Slack.",
        actionLabel: "Resume Slack sync",
        busyLabel: "Resuming…",
        footnote: null,
      };
    default:
      return {
        ariaLabel: "Slack sync stopped for this direct message",
        muted: true,
        title: "Slack sync stopped",
        body: "Past messages stay in Zeke. New messages stay in Zeke until you resume syncing.",
        actionLabel: "Resume Slack sync",
        busyLabel: "Resuming…",
        footnote: null,
      };
  }
};

/**
 * Slack's small mark after a synced or per-DM-stopped conversation's heading,
 * plus the amber "EXT DM" pill for a Slack Connect external DM.
 */
export function SlackDmHeaderMark({
  mode,
  external,
  onAction,
}: {
  mode: SlackDmHeaderMode;
  external: boolean;
  onAction?: (() => Promise<SlackDmLinkActionResult>) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const { busy, notice, clearNotice, run } = useDmSyncAction(mode);
  const headingId = useId();
  const copy = headerMarkCopy(mode, external);

  const iconClass = copy.muted
    ? "size-5 shrink-0 p-0 text-slack-mark/50 hover:text-muted-foreground"
    : "size-5 shrink-0 p-0 text-slack-mark hover:text-muted-foreground";

  return (
    <>
      {onAction !== undefined ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) clearNotice();
          }}
        >
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label={copy.ariaLabel}
                className={iconClass}
              />
            }
          >
            <SlackMark className="size-[13px]" />
          </PopoverTrigger>
          <PopoverContent
            align="start"
            aria-labelledby={headingId}
            className="w-64 space-y-2.5 p-3 text-xs"
          >
            <div className="space-y-1">
              <p id={headingId} className="font-medium text-foreground">
                {copy.title}
              </p>
              <p className="leading-relaxed text-muted-foreground">{copy.body}</p>
            </div>
            {notice !== null ? (
              <p role="alert" className="text-destructive">
                {notice}
              </p>
            ) : null}
            <div className="space-y-1.5 pt-0.5">
              <Button
                variant="outline"
                className="h-7 w-full justify-center px-2.5 py-0 text-xs"
                disabled={busy}
                onClick={() => {
                  void run(onAction).then((ok) => {
                    if (ok) setOpen(false);
                  });
                }}
              >
                {busy ? copy.busyLabel : copy.actionLabel}
              </Button>
              {copy.footnote !== null ? (
                <p className="text-[11px] text-muted-foreground">{copy.footnote}</p>
              ) : null}
            </div>
          </PopoverContent>
        </Popover>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <PlainButton variant="ghost" aria-label={copy.ariaLabel} className={iconClass} />
            }
          >
            <SlackMark className="size-[13px]" />
          </TooltipTrigger>
          <TooltipContent side="bottom">{copy.ariaLabel}</TooltipContent>
        </Tooltip>
      )}
      {external ? (
        <Badge variant="external" data-ext-dm="" className="shrink-0">
          <span aria-hidden="true">EXT DM</span>
          <span className="sr-only">External Slack direct message</span>
        </Badge>
      ) : null}
    </>
  );
}

/**
 * The text inside the padlock pill line of a synced Slack DM, or `null`
 * for a plain Zeke conversation or the person's notes space.
 */
export function slackDmHistoryLineText(input: {
  readonly conversation: ConversationEntry;
  readonly viewerId: string;
  /** The earliest visible Slack-copied message's `sentAt`, if known and at the start of history. */
  readonly oldestSlackSentAt: string | null;
  readonly now?: Date;
}): string | null {
  const { conversation, viewerId, oldestSlackSentAt, now } = input;
  if (!isSyncedSlackDm(conversation)) {
    return null;
  }
  const { slack } = conversation.conversation;
  const { otherCount, otherZeke, otherSlack } = conversationParticipants(conversation, viewerId);
  if (otherCount > 1) {
    const bringer =
      slack.broughtInByUserId === viewerId
        ? "You"
        : slack.broughtInByName !== null
          ? firstNameOf(slack.broughtInByName)
          : "Someone";
    const linkedDay = historyLineDay(slack.linkedAt, now);
    return `${bringer} brought this in from Slack on ${linkedDay}. Only the ${groupCountWord(conversation.memberCount)} of you can see it.`;
  }
  const otherName = otherZeke?.name ?? otherSlack?.name;
  if (otherName === undefined) {
    return null;
  }
  const otherFirst = firstNameOf(otherName);
  const sinceDay = historyLineDay(oldestSlackSentAt ?? slack.linkedAt, now);
  if (slack.broughtInByUserId === viewerId || slack.broughtInByName === null) {
    return `Your Slack messages with ${otherFirst} since ${sinceDay}. Only you and ${otherFirst} can see them.`;
  }
  const bringerFirst = firstNameOf(slack.broughtInByName);
  return `${bringerFirst} brought in your Slack messages since ${sinceDay}. Only you and ${otherFirst} can see them.`;
}

/** Padlock pill line between hairlines at the top of a synced Slack DM. */
export function SlackDmHistoryLine({
  conversation,
  viewerId,
  oldestSlackSentAt,
}: {
  conversation: ConversationEntry;
  viewerId: string;
  oldestSlackSentAt: string | null;
}) {
  const text = slackDmHistoryLineText({ conversation, viewerId, oldestSlackSentAt });
  if (text === null) {
    return null;
  }
  return (
    <div
      data-slack-dm-history-line=""
      className="flex items-center gap-3 px-6 pt-3 pb-1 text-xs/4 text-muted-foreground"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <p className="inline-flex min-h-6 items-center gap-1.5 rounded-full border bg-background px-2.5 py-0.5 text-center text-xs/4 text-muted-foreground">
        <LockIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        <span>{text}</span>
      </p>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}

function DmHintWithAction({
  hintKind,
  text,
  actionLabel,
  busyLabel,
  busy,
  notice,
  onAction,
}: {
  hintKind: "stopped" | "inbound-only";
  text: string;
  actionLabel: string;
  busyLabel: string;
  busy: boolean;
  notice: string | null;
  onAction: (() => void) | undefined;
}) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p data-slack-dm-hint={hintKind} className="min-w-0 text-xs/[18px] text-muted-foreground">
        {text}
        {onAction === undefined ? null : (
          <>
            {" "}
            <Button
              variant="link"
              disabled={busy}
              className="h-auto p-0 text-xs/[18px] font-medium text-foreground underline decoration-1 [text-underline-position:from-font]"
              onClick={onAction}
            >
              {busy ? busyLabel : actionLabel}
            </Button>
          </>
        )}
      </p>
      {notice !== null ? (
        <p role="alert" className="text-xs/[18px] text-destructive">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Quiet hint under the message box of a synced Slack DM.
 */
export function SlackDmComposerHint({
  conversation,
  viewerId,
  slackView,
  onOpenSlackSettings,
  onStopSync,
  onResumeSync,
}: {
  conversation: ConversationEntry;
  viewerId: string;
  slackView: SlackWorkspace | undefined;
  onOpenSlackSettings: (() => void) | undefined;
  onStopSync?: (() => Promise<SlackDmLinkActionResult>) | undefined;
  onResumeSync?: (() => Promise<SlackDmLinkActionResult>) | undefined;
}) {
  const synced = isSyncedSlackDm(conversation);
  const outbound = synced ? conversation.conversation.slack.outbound !== false : true;
  const canStop = synced && conversation.conversation.slack.canStop === true;
  const stoppedForViewer = conversation.conversation.slackStopped === true;
  const { busy, notice, run } = useDmSyncAction(`${stoppedForViewer}:${outbound}`);

  if (!synced) {
    return null;
  }
  const connection = slackView?.connection ?? null;
  if (connection === null || connection.workspace?.status !== "connected") {
    return null;
  }
  const accountConnected = connection.account?.status === "connected";
  const dmSyncActive = connection.dmSync?.state === "active";
  const {
    others: otherZekeList,
    slackPeople: slackOnly,
    otherZeke,
  } = conversationParticipants(conversation, viewerId);

  if (stoppedForViewer) {
    return (
      <DmHintWithAction
        hintKind="stopped"
        text="You stopped Slack sync for this DM. Replies stay in Zeke."
        actionLabel="Resume syncing"
        busyLabel="Resuming…"
        busy={busy}
        notice={notice}
        onAction={onResumeSync === undefined ? undefined : () => void run(onResumeSync)}
      />
    );
  }

  if (!accountConnected || !dmSyncActive) {
    const linkLabel = accountConnected ? "Turn on Slack direct messages" : "Connect your Slack";
    const link =
      onOpenSlackSettings === undefined ? (
        <span className="font-medium text-foreground">{linkLabel}</span>
      ) : (
        <Button
          variant="link"
          className="h-auto p-0 text-xs/[18px] font-medium text-foreground underline decoration-1 [text-underline-position:from-font]"
          onClick={onOpenSlackSettings}
        >
          {linkLabel}
        </Button>
      );
    // All-Slack-only 1:1 or group: nobody else here reads Zeke, so don't claim they get it in Zeke.
    const allSlackOnly = otherZekeList.length === 0 && slackOnly.length > 0;
    const prefix = allSlackOnly
      ? `${namesInWords(slackOnly.map((person) => firstNameOf(person.name)))} won't see this in Slack.`
      : otherZeke !== undefined
        ? `${firstNameOf(otherZeke.name)} gets this in Zeke only.`
        : "People here get this in Zeke only.";
    return (
      <p data-slack-dm-hint="only-in-zeke" className="min-w-0 text-xs/[18px] text-muted-foreground">
        {prefix} {link} {allSlackOnly ? "to send it to Slack." : "to send it to Slack too."}
      </p>
    );
  }

  if (!outbound) {
    const lead =
      otherZeke !== undefined
        ? `Replies stay in Zeke — ${firstNameOf(otherZeke.name)} doesn't have Slack DM sync on. Messages from Slack still arrive here.`
        : "Replies stay in Zeke until everyone turns on Slack DM sync. Messages from Slack still arrive here.";
    return (
      <DmHintWithAction
        hintKind="inbound-only"
        text={lead}
        actionLabel="Stop syncing"
        busyLabel="Stopping…"
        busy={busy}
        notice={notice}
        onAction={!canStop || onStopSync === undefined ? undefined : () => void run(onStopSync)}
      />
    );
  }

  if (slackOnly.length > 0) {
    const firstNames = slackOnly.map((person) => firstNameOf(person.name));
    const single = firstNames.length === 1 ? firstNames[0] : undefined;
    const text =
      single !== undefined
        ? `${single} uses Slack only. Your replies reach ${single} there.`
        : `${namesInWords(firstNames)} use Slack only. Your replies reach them there.`;
    return (
      <p data-slack-dm-hint="slack-only" className="min-w-0 text-xs/[18px] text-muted-foreground">
        {text}
      </p>
    );
  }

  return null;
}

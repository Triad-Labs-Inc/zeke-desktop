import { LockIcon } from "lucide-react";
import { useId, useState } from "react";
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
 * - {@link SlackDmSyncedMark}: small grey Slack mark beside a synced DM's
 *   heading, with a plain-word tooltip, plus an amber "EXT DM" pill for an
 *   external Slack Connect DM.
 * - {@link SlackDmHistoryLine}: padlock pill line between hairlines at the
 *   top of a synced DM's messages saying who brought it in, since/on when,
 *   and that only its participants can see it.
 * - {@link SlackDmComposerHint}: quiet hint under a synced DM's message box
 *   when the viewer's replies stay in Zeke only (not connected / DM sync off)
 *   or when the conversation includes Slack-only participants and DM sync is
 *   confirmed active.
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

/**
 * Slack's small grey mark after a synced direct message's heading, and,
 * for a Slack Connect DM with someone at another company, the amber
 * "EXT DM" pill beside the company name the heading already shows.
 *
 * When the viewer can stop or resume syncing this DM, pressing the mark
 * opens a quiet popover with the current sync status and action; otherwise
 * it keeps its plain-word tooltip.
 */
export function SlackDmSyncedMark({
  external,
  outbound = true,
  canStop = false,
  canResume = false,
  onStopSync,
  onResumeSync,
}: {
  external: boolean;
  outbound?: boolean;
  canStop?: boolean;
  canResume?: boolean;
  onStopSync?: (() => Promise<SlackDmLinkActionResult>) | undefined;
  onResumeSync?: (() => Promise<SlackDmLinkActionResult>) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const headingId = useId();

  const label = external
    ? "Synced with an external Slack direct message"
    : "Synced with Slack direct message";
  const interactive =
    (canStop && onStopSync !== undefined) || (canResume && onResumeSync !== undefined);

  const runAction = async (act: () => Promise<SlackDmLinkActionResult>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await act();
      if (result.ok) {
        setOpen(false);
      } else {
        setNotice(result.notice);
      }
    } catch {
      setNotice("Zeke could not do that. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {interactive ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setNotice(null);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label={label}
                className="size-5 shrink-0 p-0 text-slack-mark hover:text-muted-foreground"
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
                {canResume
                  ? "Slack sync stopped for you"
                  : !outbound
                    ? "Receiving from Slack"
                    : external
                      ? "Synced with external Slack DM"
                      : "Synced with Slack"}
              </p>
              <p className="leading-relaxed text-muted-foreground">
                {canResume
                  ? "You stopped syncing this DM. Another person still syncs it from Slack."
                  : !outbound
                    ? "Messages from Slack still arrive here, but replies stay in Zeke until everyone turns on Slack DM sync."
                    : "Messages here mirror both ways with Slack."}
              </p>
            </div>
            {notice !== null ? (
              <p role="alert" className="text-destructive">
                {notice}
              </p>
            ) : null}
            {canStop && onStopSync !== undefined ? (
              <div className="space-y-1.5 pt-0.5">
                <Button
                  variant="outline"
                  className="h-7 w-full justify-center px-2.5 py-0 text-xs"
                  disabled={busy}
                  onClick={() => {
                    void runAction(onStopSync);
                  }}
                >
                  {busy ? "Stopping…" : "Stop syncing with Slack"}
                </Button>
                <p className="text-[11px] text-muted-foreground">Past messages stay in Zeke.</p>
              </div>
            ) : canResume && onResumeSync !== undefined ? (
              <div className="pt-0.5">
                <Button
                  variant="outline"
                  className="h-7 w-full justify-center px-2.5 py-0 text-xs"
                  disabled={busy}
                  onClick={() => {
                    void runAction(onResumeSync);
                  }}
                >
                  {busy ? "Resuming…" : "Resume Slack sync"}
                </Button>
              </div>
            ) : null}
          </PopoverContent>
        </Popover>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <PlainButton
                variant="ghost"
                aria-label={label}
                className="size-5 shrink-0 p-0 text-slack-mark hover:text-muted-foreground"
              />
            }
          >
            <SlackMark className="size-[13px]" />
          </TooltipTrigger>
          <TooltipContent side="bottom">{label}</TooltipContent>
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
 * Quiet muted Slack mark shown beside a DM whose Slack sync the viewer
 * personally stopped, offering a one-click "Resume Slack sync" popover.
 */
export function SlackDmStoppedMark({
  onResumeSync,
}: {
  onResumeSync: () => Promise<SlackDmLinkActionResult>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const headingId = useId();

  const resume = async () => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await onResumeSync();
      if (result.ok) {
        setOpen(false);
      } else {
        setNotice(result.notice);
      }
    } catch {
      setNotice("Zeke could not do that. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setNotice(null);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label="Slack sync stopped for this direct message"
            className="size-5 shrink-0 p-0 text-slack-mark/50 hover:text-muted-foreground"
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
            Slack sync stopped
          </p>
          <p className="leading-relaxed text-muted-foreground">
            Past messages stay in Zeke. New messages stay in Zeke until you resume syncing.
          </p>
        </div>
        {notice !== null ? (
          <p role="alert" className="text-destructive">
            {notice}
          </p>
        ) : null}
        <div className="pt-0.5">
          <Button
            variant="outline"
            className="h-7 w-full justify-center px-2.5 py-0 text-xs"
            disabled={busy}
            onClick={() => {
              void resume();
            }}
          >
            {busy ? "Resuming…" : "Resume Slack sync"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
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

/**
 * Quiet hint under the message box of a synced Slack DM:
 *
 * - While Slack connection state is unknown, unreachable, or disconnected
 *   at the workspace level, renders nothing so it never promises delivery.
 * - If the viewer's Slack account is not connected (or personal DM sync is
 *   not active), tells them replies stay in Zeke only (or won't reach
 *   Slack-only participants) and offers a link to Settings › Slack.
 * - Otherwise (DM sync confirmed active), if the conversation includes
 *   Slack-only participants, tells them replies reach those people in Slack.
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
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (!isSyncedSlackDm(conversation)) {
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
  const outbound = conversation.conversation.slack.outbound !== false;
  const canStop = conversation.conversation.slack.canStop === true;
  const stoppedForViewer = conversation.conversation.slackStopped === true;

  const runHintAction = (act: () => Promise<SlackDmLinkActionResult>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    void act()
      .then((result) => {
        if (!result.ok) {
          setNotice(result.notice);
        }
      })
      .catch(() => {
        setNotice("Zeke could not do that. Try again.");
      })
      .finally(() => {
        setBusy(false);
      });
  };

  if (stoppedForViewer) {
    const resumeLink =
      onResumeSync === undefined ? null : (
        <>
          {" "}
          <Button
            variant="link"
            disabled={busy}
            className="h-auto p-0 text-xs/[18px] font-medium text-foreground underline decoration-1 [text-underline-position:from-font]"
            onClick={() => runHintAction(onResumeSync)}
          >
            {busy ? "Resuming…" : "Resume syncing"}
          </Button>
        </>
      );
    return (
      <div className="min-w-0 space-y-0.5">
        <p data-slack-dm-hint="stopped" className="min-w-0 text-xs/[18px] text-muted-foreground">
          You stopped Slack sync for this DM. Replies stay in Zeke.{resumeLink}
        </p>
        {notice !== null ? (
          <p role="alert" className="text-xs/[18px] text-destructive">
            {notice}
          </p>
        ) : null}
      </div>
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
    const stopLink =
      !canStop || onStopSync === undefined ? null : (
        <>
          {" "}
          <Button
            variant="link"
            disabled={busy}
            className="h-auto p-0 text-xs/[18px] font-medium text-foreground underline decoration-1 [text-underline-position:from-font]"
            onClick={() => runHintAction(onStopSync)}
          >
            {busy ? "Stopping…" : "Stop syncing"}
          </Button>
        </>
      );
    return (
      <div className="min-w-0 space-y-0.5">
        <p
          data-slack-dm-hint="inbound-only"
          className="min-w-0 text-xs/[18px] text-muted-foreground"
        >
          {lead}
          {stopLink}
        </p>
        {notice !== null ? (
          <p role="alert" className="text-xs/[18px] text-destructive">
            {notice}
          </p>
        ) : null}
      </div>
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

import { LockIcon } from "lucide-react";
import type { ConversationEntry } from "../lib/conversations.ts";
import { conversationParticipants, isSyncedSlackDm, namesInWords } from "../lib/conversations.ts";
import type { SlackWorkspace } from "../lib/useSlack.ts";
import { historyLineDay } from "./slack-history.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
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
 * "EXT DM" pill beside the company name the heading already shows. The
 * pill's letters are for the eye; screen readers hear it in words.
 */
export function SlackDmSyncedMark({ external }: { external: boolean }) {
  const label = external
    ? "Synced with an external Slack direct message"
    : "Synced with Slack direct message";
  return (
    <>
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
}: {
  conversation: ConversationEntry;
  viewerId: string;
  slackView: SlackWorkspace | undefined;
  onOpenSlackSettings: (() => void) | undefined;
}) {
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

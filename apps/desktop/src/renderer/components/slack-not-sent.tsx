import { slackNotSentSentence, slackRetryHelps } from "@zeke/shared/slackNotSent";
import { useEffect, useId, useRef, useState } from "react";
import { shortWhen } from "../lib/messageGroups.ts";
import { PlainButton } from "./ui/button.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

/**
 * Where one of the person's writes stands with Slack, as a line: what did
 * not reach Slack, why, and Try again when it can help.
 *
 * - `not-sent`: `lead` ("Not sent to Slack.", "Not deleted in Slack.") and
 *   the reason's sentence, with Try again unless only a change in Slack
 *   would help (`slackRetryHelps`).
 * - `retrying`: the same, Try again off and pending, until a read of the
 *   message says how it went (the main process takes no second press);
 *   once Try again queued it again there is no reason any more, only the
 *   lead.
 * - `done`: `doneText` ("Sent to Slack.", "Deleted in Slack."), a quiet
 *   status that is announced; the focus, if it was on Try again, moves to
 *   it, so it is not lost when the button goes.
 *
 * Only the done line is a live region: the others are drawn as a channel
 * opens, and announcing each would read out a list of old failures.
 */
export type SlackLineState =
  | { readonly kind: "not-sent" | "retrying"; readonly reason: string | null }
  | { readonly kind: "done" };

export function SlackSyncLine({
  messageId,
  state,
  lead,
  doneText,
  onRetry,
}: {
  messageId: string;
  state: SlackLineState;
  lead: string;
  doneText: string;
  onRetry: (messageId: string) => Promise<unknown>;
}) {
  const reasonId = useId();
  const doneRef = useRef<HTMLParagraphElement>(null);
  // Whether Try again held the focus when the line last changed.
  const [focusWasOnRetry, setFocusWasOnRetry] = useState(false);
  useEffect(() => {
    if (state.kind === "done" && focusWasOnRetry) {
      doneRef.current?.focus();
    }
  }, [state.kind, focusWasOnRetry]);
  if (state.kind === "done") {
    return (
      <p
        ref={doneRef}
        role="status"
        tabIndex={-1}
        className="pt-0.5 text-xs/[18px] text-muted-foreground outline-none"
      >
        {doneText}
      </p>
    );
  }
  const retrying = state.kind === "retrying";
  return (
    // One calm band on the danger pill's tint, a 1px hairline all round
    // (never a coloured stripe), sized to what it says.
    <div className="pt-0.5">
      <div
        data-slack-line={state.kind}
        className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-[7px] border border-destructive/20 bg-pill-danger px-2.5 py-1"
      >
        <StatusDot variant="attention" />
        <p id={reasonId} className="min-w-0 text-xs/[18px] text-pill-danger-foreground">
          <span className="font-semibold">{lead}</span>
          {retrying && state.reason === null ? null : ` ${slackNotSentSentence(state.reason)}`}
        </p>
        {slackRetryHelps(state.reason) ? (
          // A plain button: off while the press is out, it keeps the focus
          // (`aria-disabled`), so the focus is never dropped on the page.
          <PlainButton
            variant="outline"
            className="px-2 py-0.5"
            aria-describedby={reasonId}
            disabled={retrying}
            onFocus={() => setFocusWasOnRetry(true)}
            onBlur={() => setFocusWasOnRetry(false)}
            onClick={() => void onRetry(messageId)}
          >
            {retrying ? "Trying again…" : "Try again"}
          </PlainButton>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Under a message the person wrote (or changed, or reacted to) in a
 * channel synced with Slack, when that did not reach Slack
 * (`MessageView.slackNotSent`, with its reason).
 */
export function SlackNotSentLine({
  messageId,
  state,
  onRetry,
}: {
  messageId: string;
  state: SlackLineState;
  onRetry: (messageId: string) => Promise<unknown>;
}) {
  return (
    <SlackSyncLine
      messageId={messageId}
      state={state}
      lead="Not sent to Slack."
      doneText="Sent to Slack."
      onRetry={onRetry}
    />
  );
}

/** A row of "Not deleted in Slack" (`ChannelMessagesView.slackNotDeleted`). */
export interface SlackNotDeletedRow {
  readonly messageId: string;
  readonly sentAt: string;
  readonly reason?: string | undefined;
  readonly done?: true | undefined;
}

/**
 * The person's messages deleted in Zeke whose delete did not reach Slack
 * (`ChannelMessagesView.slackNotDeleted`): a deleted message shows nowhere
 * else, so they are listed above the message box, each with the same line
 * as a message's, led by "Not deleted in Slack." and when it was sent.
 */
export function SlackNotDeletedList({
  rows,
  retrying,
  onRetry,
}: {
  rows: ReadonlyArray<SlackNotDeletedRow>;
  /** The messages whose Try again is out (`ChannelMessagesView.slackRetrying`). */
  retrying: ReadonlyArray<string>;
  onRetry: (messageId: string) => Promise<unknown>;
}) {
  // When the list came on screen, for "sent yesterday at 14:05".
  const [now] = useState(() => new Date());
  if (rows.length === 0) {
    return null;
  }
  return (
    <section aria-label="Not deleted in Slack" className="shrink-0 px-6 pb-2">
      <ul className="flex flex-col gap-1">
        {rows.map((row) => (
          <li key={row.messageId}>
            <SlackSyncLine
              messageId={row.messageId}
              state={
                row.done === true
                  ? { kind: "done" }
                  : {
                      kind: retrying.includes(row.messageId) ? "retrying" : "not-sent",
                      reason: row.reason ?? null,
                    }
              }
              lead={`Not deleted in Slack (sent ${shortWhen(row.sentAt, now)}).`}
              doneText={`Deleted in Slack (sent ${shortWhen(row.sentAt, now)}).`}
              onRetry={onRetry}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A row's Slack line as one plain string, so rows stay memoised on plain
 * values (`slackLineKeyOf`), and back.
 */
export const slackLineKeyOf = (
  message: {
    readonly id: string;
    readonly slackNotSent?: true;
    readonly slackNotSentReason?: string;
  },
  retrying: ReadonlySet<string>,
  sent: ReadonlySet<string>,
): string | null => {
  if (message.slackNotSent === true) {
    return `${retrying.has(message.id) ? "retrying" : "not-sent"}:${message.slackNotSentReason ?? ""}`;
  }
  // Queued again by Try again: on its way until a read says how it went.
  if (retrying.has(message.id)) {
    return "retrying:";
  }
  return sent.has(message.id) ? "done" : null;
};

export const slackLineOfKey = (key: string): SlackLineState => {
  if (key === "done") {
    return { kind: "done" };
  }
  const [kind = "not-sent", reason = ""] = key.split(/:(.*)/s);
  return {
    kind: kind === "retrying" ? "retrying" : "not-sent",
    reason: reason === "" ? null : reason,
  };
};

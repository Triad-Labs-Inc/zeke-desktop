import type { ChannelMessagesViewEncoded, MessageViewEncoded } from "@zeke/shared";
import { SmilePlusIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { MessageBarStore } from "../lib/messageBar.ts";
import {
  offersRetry,
  pickedReaction,
  quickReactionLabel,
  reactBlockedReason,
  reactionFailuresOf,
  reactionPillLabel,
  reactionProblemLine,
  reactionsOf,
  reactorsWords,
  type ShownReaction,
} from "../lib/messageReactions.ts";
import { useComposerChoicesContext } from "../lib/useComposerChoices.ts";
import type { MessageActions } from "../lib/useMessages.ts";
import { useRowsBlocked } from "../lib/rowsBlocked.ts";
import { cn } from "../lib/utils.ts";
import { EmojiPickerPanel, emojiPopoverClass } from "./composer-emoji.tsx";
import { barButtonClass } from "./message-actions.tsx";
import { Button } from "./ui/button.tsx";
import { createPopoverController, Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Toggle } from "./ui/toggle.tsx";
import { Toolbar, ToolbarButton, ToolbarSeparator } from "./ui/toolbar.tsx";
import { createTooltipController, Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * Reactions where a message is shown: the pills under its text, the
 * quick reactions and Add reaction in the bar over it, the list's one
 * emoji picker, and the line under a press that did not take. The rows
 * (`message-rows.tsx`) draw them; the rules are in
 * `lib/messageReactions.ts`. A press goes straight to the main process,
 * which shows it at once in the view (and takes it back if the server
 * refuses): the window keeps no reaction state.
 */

/** What opened the list's picker: the message, and whether from its bar. */
export interface ReactionPickerPayload {
  readonly messageId: string;
  /** From the bar over the message: its row keeps the bar while the picker is open. */
  readonly fromBar: boolean;
}

/** The list's one emoji picker, which every Add reaction of the list opens. */
export type ReactionPicker = ReturnType<typeof createPopoverController<ReactionPickerPayload>>;

type ReactionFailureViewEncoded = ChannelMessagesViewEncoded["reactionFailures"][number];

/**
 * What a list of messages gives its rows for reactions, as plain values
 * and calls that keep their identity, so the memoised rows render again
 * only when their own values change.
 */
export interface ListReacting {
  /**
   * Whether the person may react here: whoever may post (not someone only
   * viewing a public channel, nor a one-to-one whose other person left).
   * Without it, pills show but do not press, and nothing adds one.
   */
  readonly canReact: boolean;
  /** Why reacting is off now ("You are offline"), or `null`: the same reason as Edit's. */
  readonly blocked: string | null;
  /** The presses that did not take (`ChannelMessagesView.reactionFailures`). */
  readonly failures: ReadonlyArray<ReactionFailureViewEncoded>;
  readonly picker: ReactionPicker;
  /** A press: adds (`on`) or takes back the person's `emoji` on `messageId`. */
  readonly onReact: (messageId: string, emoji: string, on: boolean) => void;
  readonly onRetry: (messageId: string, emoji: string) => Promise<unknown>;
  readonly onDismiss: (messageId: string, emoji: string) => Promise<unknown>;
}

/**
 * What a list of messages needs for reactions: the rows'
 * {@link ListReacting}, whose picker the list draws once
 * ({@link ListReactionPicker}). A press calls `setReaction`, and, when it
 * adds a reaction, `rememberReaction`, which counts it toward the bar's
 * quick reactions; taking one back counts nothing.
 */
export function useListReacting({
  canReact,
  blocked,
  failures,
  actions,
}: {
  canReact: boolean;
  blocked: string | null;
  failures: ReadonlyArray<ReactionFailureViewEncoded>;
  actions: Pick<MessageActions, "setReaction" | "retryReaction" | "dismissReactionFailure">;
}): ListReacting {
  const [picker] = useState(() => createPopoverController<ReactionPickerPayload>());
  // The choices change with every reaction counted: read through a ref,
  // so `onReact` keeps its identity and no row renders again for them.
  const { rememberReaction } = useComposerChoicesContext();
  const remember = useRef(rememberReaction);
  useEffect(() => {
    remember.current = rememberReaction;
  }, [rememberReaction]);
  const { setReaction, retryReaction, dismissReactionFailure } = actions;
  const onReact = useCallback(
    (messageId: string, emoji: string, on: boolean) => {
      void setReaction(messageId, emoji, on);
      if (on) {
        remember.current(emoji);
      }
    },
    [setReaction],
  );
  return useMemo(
    () => ({
      canReact,
      blocked,
      failures,
      picker,
      onReact,
      onRetry: retryReaction,
      onDismiss: dismissReactionFailure,
    }),
    [canReact, blocked, failures, picker, onReact, retryReaction, dismissReactionFailure],
  );
}

/**
 * The emoji picker of a list of messages, one per list (as the delete
 * confirmation is), opened by the Add reaction of a row (under its pills,
 * or in the bar over it), which it is anchored to and gives the focus
 * back to. Its panel is the message box's (`EmojiPickerPanel`), whose
 * data loads when it first opens. A pick reacts with the emoji, or takes
 * the person's reaction back when they had it (`pickedReaction`). While
 * it is open from a row's bar, the row keeps the bar, as with its More
 * menu (`menuOpenChanged`).
 */
export function ListReactionPicker({
  reacting,
  rows,
  bar,
}: {
  reacting: ListReacting;
  /** The messages the list shows, which a payload names. */
  rows: ReadonlyArray<MessageViewEncoded>;
  bar: MessageBarStore;
}) {
  const { picker, onReact } = reacting;
  // The row whose bar this picker holds, if any.
  const held = useRef<string | null>(null);
  const hold = useCallback(
    (payload: ReactionPickerPayload | undefined) => {
      const next = payload?.fromBar === true ? payload.messageId : null;
      if (held.current === next) {
        return;
      }
      if (held.current !== null) {
        bar.menuOpenChanged(held.current, false);
      }
      held.current = next;
      if (next !== null) {
        bar.menuOpenChanged(next, true);
      }
    },
    [bar],
  );
  // A picker that goes with its list sends no close.
  useEffect(() => () => hold(undefined), [hold]);
  const pick = (messageId: string, picked: string) => {
    const message = rows.find((row) => row.id === messageId);
    const press = message === undefined ? null : pickedReaction(message.reactions, picked);
    picker.close();
    if (press !== null) {
      onReact(messageId, press.emoji, press.on);
    }
  };
  return (
    <Popover
      controller={picker}
      onOpenChange={(open) => hold(open ? picker.getPayload() : undefined)}
      onPayloadChange={(payload) => {
        if (picker.isOpen()) {
          hold(isPickerPayload(payload) ? payload : undefined);
        }
      }}
    >
      <PopoverContent<ReactionPickerPayload>
        // Named by its trigger, "Add reaction".
        side="top"
        align="start"
        // The search field, as in the message box's picker.
        initialFocus="[data-slot=emoji-picker-search] input"
        className={emojiPopoverClass}
      >
        {(state) =>
          // Mounted only while open: the search starts empty each time.
          state.open && state.payload !== undefined ? (
            <EmojiPickerPanel
              key={state.payload.messageId}
              recent={noRecent}
              onPick={(emoji) => {
                if (state.payload !== undefined) {
                  pick(state.payload.messageId, emoji);
                }
              }}
            />
          ) : null
        }
      </PopoverContent>
    </Popover>
  );
}

const noRecent: ReadonlyArray<string> = [];

/** Whether a payload the popover reports is one of this list's triggers'. */
const isPickerPayload = (value: unknown): value is ReactionPickerPayload =>
  typeof value === "object" &&
  value !== null &&
  "messageId" in value &&
  typeof value.messageId === "string" &&
  "fromBar" in value &&
  typeof value.fromBar === "boolean";

/**
 * Add reaction: a face with a plus, which opens the list's picker for
 * `messageId`. Under the pills, an outlined round 34-by-26 button; in the
 * bar, one of its 28-pixel buttons. Off, with the reason (`blocked`) in
 * its tooltip, which describes it to a screen reader; it stays focusable
 * (`focusableWhenDisabled`) so the reason can be reached.
 */
function AddReactionButton({
  messageId,
  fromBar,
  picker,
  blocked,
  className,
}: {
  messageId: string;
  fromBar: boolean;
  picker: ReactionPicker;
  blocked: string | null;
  className: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToolbarButton
            render={
              <PopoverTrigger
                controller={picker}
                payload={{ messageId, fromBar }}
                disabled={blocked !== null}
                focusableWhenDisabled
                render={
                  fromBar ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Add reaction"
                      className={className}
                    />
                  ) : (
                    <Button
                      variant="outline"
                      size="pill"
                      aria-label="Add reaction"
                      className={className}
                    />
                  )
                }
              />
            }
          />
        }
      >
        <SmilePlusIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="top">{blocked ?? "Add reaction"}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The reactions under a message: one pill per emoji, in order of first
 * use, wrapping, 6 pixels apart, then Add reaction. Only drawn for a
 * message with at least one reaction (the bar over the message adds the
 * first). A pill is a toggle (`aria-pressed`): pressed when the person
 * reacted with it, and a press adds theirs or takes it back. Pointing at
 * one, or focusing it, shows a dark tooltip with the emoji and who
 * reacted (`reactorsWords`), one tooltip for the row's pills.
 *
 * The row of pills is one toolbar: one tab stop after the text, the arrow
 * keys between its pills and Add reaction, so a message with many
 * reactions adds one stop, not twenty. Someone who may not react here
 * (`canReact` false) sees the pills, unpressable, and no Add reaction;
 * while reacting is off (the list's `RowsBlockedContext`) the pills are
 * off and the toolbar is described by the reason. At the most different emoji, Add reaction is
 * off with the reason; the pills still press.
 *
 * Its props are plain values: `reactionsKey` (`reactionsKeyOf`) is read
 * back here, so the memoised row compares one string.
 */
export function ReactionPills({
  messageId,
  reactionsKey,
  canReact,
  picker,
  onReact,
}: {
  messageId: string;
  reactionsKey: string;
  canReact: boolean;
  picker: ReactionPicker;
  onReact: (messageId: string, emoji: string, on: boolean) => void;
}) {
  const blocked = useRowsBlocked().react;
  const reactions = useMemo(() => reactionsOf(reactionsKey), [reactionsKey]);
  const [tooltip] = useState(() => createTooltipController<ShownReaction>());
  const reasonId = useId();
  const described = canReact && blocked !== null;
  return (
    // 6 pixels under the text, as the design has it.
    <div className="pt-1.5">
      <Toolbar
        aria-label="Reactions"
        aria-describedby={described ? reasonId : undefined}
        className="flex-wrap gap-1.5"
      >
        {reactions.map((reaction) => (
          <TooltipTrigger
            key={reaction.emoji}
            controller={tooltip}
            payload={reaction}
            render={
              <Toggle
                variant="pill"
                size="pill"
                pressed={reaction.reacted}
                disabled={!canReact || blocked !== null}
                aria-label={reactionPillLabel(reaction)}
                onPressedChange={(on) => onReact(messageId, reaction.emoji, on)}
                // Someone who only reads the channel sees the pills as
                // they are, not dimmed: nothing is wrong, they just do
                // not press.
                className={cn(!canReact && "data-disabled:opacity-100")}
              />
            }
          >
            <span aria-hidden="true" className="text-sm/[18px] font-normal">
              {reaction.emoji}
            </span>
            <span aria-hidden="true">{reaction.count}</span>
          </TooltipTrigger>
        ))}
        {canReact ? (
          <AddReactionButton
            messageId={messageId}
            fromBar={false}
            picker={picker}
            blocked={reactBlockedReason(reactions, null, blocked)}
            // Its focus outline inside its border, as a pill's: the row clips
            // what is drawn outside it (`content-visibility`).
            className="border-border bg-transparent text-muted-foreground focus-visible:-outline-offset-2 data-disabled:pointer-events-auto"
          />
        ) : null}
      </Toolbar>
      {described ? (
        <span id={reasonId} className="sr-only">
          {blocked}
        </span>
      ) : null}
      <Tooltip controller={tooltip}>
        <TooltipContent<ShownReaction>
          side="top"
          className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs/[18px]"
        >
          {(state) =>
            state.payload === undefined ? null : (
              <>
                <span className="text-sm/[18px]">{state.payload.emoji}</span>
                <span>{reactorsWords(state.payload)}</span>
              </>
            )
          }
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

/**
 * The reactions' part of the bar over a message, left to right: the three
 * quick reactions (`quickReactions`, the person's most used, from the
 * composer choices: only the bar reads them, and it mounts on one row),
 * each a toggle pressed when the person already reacted with it, so a
 * press then takes it back; a thin divider; Add reaction. Off with the
 * reason in each tooltip while reacting is off (the list's
 * `RowsBlockedContext`, read here as the quick reactions are); a quick
 * reaction the message does not carry yet, and Add reaction, are off too at the most
 * different emoji.
 */
export function BarReactions({
  messageId,
  reactionsKey,
  picker,
  onReact,
}: {
  messageId: string;
  reactionsKey: string | null;
  picker: ReactionPicker;
  onReact: (messageId: string, emoji: string, on: boolean) => void;
}) {
  const { quickReactions } = useComposerChoicesContext();
  const blocked = useRowsBlocked().react;
  const reactions = useMemo(() => reactionsOf(reactionsKey), [reactionsKey]);
  return (
    <>
      {quickReactions.map((emoji) => {
        const label = quickReactionLabel(emoji);
        const off = reactBlockedReason(reactions, emoji, blocked);
        const reacted = reactions.some((reaction) => reaction.emoji === emoji && reaction.reacted);
        return (
          <Tooltip key={emoji}>
            <TooltipTrigger
              render={
                <Toggle
                  variant="emoji"
                  size="icon"
                  pressed={reacted}
                  disabled={off !== null}
                  aria-label={label}
                  onPressedChange={(on) => onReact(messageId, emoji, on)}
                  className="data-disabled:pointer-events-auto"
                />
              }
            >
              <span aria-hidden="true">{emoji}</span>
            </TooltipTrigger>
            <TooltipContent side="top">{off === null ? label : `${label}. ${off}`}</TooltipContent>
          </Tooltip>
        );
      })}
      {/* 1 by 16, with the bar's 2-pixel gap on each side, as the design has it. */}
      <ToolbarSeparator className="mx-0 h-4" />
      <AddReactionButton
        messageId={messageId}
        fromBar
        picker={picker}
        blocked={reactBlockedReason(reactions, null, blocked)}
        className={cn(barButtonClass, "data-disabled:pointer-events-auto")}
      />
    </>
  );
}

/**
 * Under a message, one line per press of a reaction that did not take,
 * in the look of a failed edit's: the emoji and why ("Reaction not
 * added. You are offline."), Try again (`retryReaction`), and Dismiss,
 * which leaves the pill as the server has it. A message with too many
 * different emoji offers no Try again (`offersRetry`).
 */
export function ReactionFailureLines({
  messageId,
  failuresKey,
  onRetry,
  onDismiss,
}: {
  messageId: string;
  failuresKey: string;
  onRetry: (messageId: string, emoji: string) => Promise<unknown>;
  onDismiss: (messageId: string, emoji: string) => Promise<unknown>;
}) {
  const failures = useMemo(() => reactionFailuresOf(failuresKey), [failuresKey]);
  return failures.map((failure) => (
    <ReactionFailureLine
      key={failure.emoji}
      messageId={messageId}
      emoji={failure.emoji}
      line={reactionProblemLine(failure)}
      retry={offersRetry(failure.problem)}
      onRetry={onRetry}
      onDismiss={onDismiss}
    />
  ));
}

function ReactionFailureLine({
  messageId,
  emoji,
  line,
  retry,
  onRetry,
  onDismiss,
}: {
  messageId: string;
  emoji: string;
  line: string;
  retry: boolean;
  onRetry: (messageId: string, emoji: string) => Promise<unknown>;
  onDismiss: (messageId: string, emoji: string) => Promise<unknown>;
}) {
  const reasonId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <p id={reasonId} className="text-xs/[18px] text-destructive">
        <span className="text-sm/[18px]">{emoji}</span> {line}
      </p>
      {retry ? (
        <Button
          variant="outline"
          className="px-2 py-0.5"
          aria-describedby={reasonId}
          pendingAnnouncement="Trying again"
          onClick={() => onRetry(messageId, emoji)}
        >
          Try again
        </Button>
      ) : null}
      <Button
        variant="ghost"
        className="px-2 py-0.5"
        aria-describedby={reasonId}
        onClick={() => onDismiss(messageId, emoji)}
      >
        Dismiss
      </Button>
    </div>
  );
}

import type { ChannelMessagesViewEncoded, MessageViewEncoded } from "@zeke/shared";
import { SmilePlusIcon } from "lucide-react";
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { unknownCustomEmojiTip, useCustomEmojiSet } from "../lib/customEmoji.ts";
import { useEmojiNames } from "../lib/emojiNames.ts";
import { customEmojiNameOfReaction } from "@zeke/shared/customEmojiNames";
import { focusRowActions, type MessageBarStore } from "../lib/messageBar.ts";
import {
  focusAfterPillGone,
  pickedReaction,
  quickReactionLabel,
  reactBlockedReason,
  reactionFailuresOf,
  reactionPillLabel,
  reactionProblemLine,
  reactionsFromKey,
  reactionsFullReason,
  reactorsPieces,
  type ShownReaction,
} from "../lib/messageReactions.ts";
import { useComposerChoicesContext } from "../lib/useComposerChoices.ts";
import type { MessageActions } from "../lib/useMessages.ts";
import { useRowsBlocked } from "../lib/rowsBlocked.ts";
import { useAnnouncedLines } from "../lib/useAnnouncedLine.ts";
import { cn } from "../lib/utils.ts";
import { EmojiPickerPanel, emojiPopoverClass } from "./composer-emoji.tsx";
import { ReactionFace } from "./custom-emoji.tsx";
import { barButtonClass } from "./message-actions.tsx";
import { FailedChangeLine } from "./message-edit.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";
import { createPopoverController, Popover, PopoverContent } from "./ui/popover.tsx";
import { PlainToggle, Toggle } from "./ui/toggle.tsx";
import { ToolbarButton, ToolbarSeparator } from "./ui/toolbar.tsx";
import { createTooltipController, Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * Reactions where a message is shown: the pills under its text, the
 * quick reactions and Add reaction in the bar over it, the list's one
 * emoji picker and one tooltip, and the line under a press that did not
 * take. The rows (`message-rows.tsx`) draw them; the rules are in
 * `lib/messageReactions.ts`. A press goes straight to the main process,
 * which shows it at once in the view (and takes it back if the server
 * refuses): the window keeps no reaction state.
 *
 * A row of pills is plain toggles and a plain button: no tooltip, picker
 * trigger or connection state of its own, since a channel can show
 * hundreds. The list has one tooltip and one picker, which attach to the
 * pill or Add reaction in use ({@link ListReactionTooltip},
 * {@link ListReactionPicker}), as the bar mounts on one row
 * (`lib/messageBar.ts`). Whether reacting is off now (no connection) is
 * read where it is used, at that moment: a press, the one tooltip, and the
 * list's `data-reacting-blocked`, which dims the pills by CSS, so a
 * connection that drops renders no pill.
 */

/** What opened the list's picker: the message, whether from its bar, and the button. */
export interface ReactionPickerPayload {
  readonly messageId: string;
  /** From the bar over the message: its row keeps the bar while the picker is open. */
  readonly fromBar: boolean;
  /** The Add reaction pressed, which the picker sits against and gives the focus back to. */
  readonly opener: HTMLElement;
}

/** The list's one emoji picker, which every Add reaction of the list opens. */
export type ReactionPicker = ReturnType<typeof createPopoverController<ReactionPickerPayload>>;

/** What the list's one tooltip is about: a pill (its `emoji`), or Add reaction under the pills. */
interface ReactionTip {
  readonly messageId: string;
  readonly emoji: string | null;
}

type ReactionTipController = ReturnType<typeof createTooltipController<ReactionTip>>;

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
  /**
   * What the reactions say while they work, or `null`: where the person
   * writes through Zeke Sync, that their reactions stay in Zeke
   * (`slackBotReactionNote`). The picker's footer and the tooltips over
   * Add reaction and the pills show it.
   */
  readonly note: string | null;
  /** The presses that did not take (`ChannelMessagesView.reactionFailures`). */
  readonly failures: ReadonlyArray<ReactionFailureViewEncoded>;
  readonly picker: ReactionPicker;
  readonly tip: ReactionTipController;
  /**
   * A press: adds (`on`) or takes back the person's `emoji` on
   * `messageId`; nothing while reacting is off at that moment.
   */
  readonly onReact: (messageId: string, emoji: string, on: boolean) => void;
  /**
   * Add reaction pressed (`opener`): opens the list's picker for
   * `messageId` against it; nothing while reacting is off at that moment.
   */
  readonly onAddReaction: (messageId: string, fromBar: boolean, opener: HTMLElement) => void;
  readonly onRetry: (messageId: string, emoji: string) => Promise<unknown>;
  readonly onDismiss: (messageId: string, emoji: string) => Promise<unknown>;
}

/**
 * What a list of messages needs for reactions: the rows'
 * {@link ListReacting}, whose picker and tooltip the list draws once
 * ({@link ListReactionPicker}, {@link ListReactionTooltip}). A press calls
 * `setReaction`; the main process counts an add toward the bar's quick
 * reactions once the server took it.
 */
export function useListReacting({
  canReact,
  blocked,
  note = null,
  failures,
  actions,
}: {
  canReact: boolean;
  blocked: string | null;
  note?: string | null;
  failures: ReadonlyArray<ReactionFailureViewEncoded>;
  actions: Pick<MessageActions, "setReaction" | "retryReaction" | "dismissReactionFailure">;
}): ListReacting {
  const [picker] = useState(() => createPopoverController<ReactionPickerPayload>());
  const [tip] = useState(() => createTooltipController<ReactionTip>());
  const { setReaction, retryReaction, dismissReactionFailure } = actions;
  // Read at the moment of a press, so the calls keep their identity.
  const blockedNow = useRef(blocked);
  useLayoutEffect(() => {
    blockedNow.current = blocked;
  }, [blocked]);
  const onReact = useCallback(
    (messageId: string, emoji: string, on: boolean) => {
      if (blockedNow.current === null) {
        void setReaction(messageId, emoji, on);
      }
    },
    [setReaction],
  );
  const onAddReaction = useCallback(
    (messageId: string, fromBar: boolean, opener: HTMLElement) => {
      if (blockedNow.current === null) {
        tip.close();
        void picker.open({ payload: { messageId, fromBar, opener }, anchor: opener });
      }
    },
    [picker, tip],
  );
  return useMemo(
    () => ({
      canReact,
      blocked,
      note: canReact ? note : null,
      failures,
      picker,
      tip,
      onReact,
      onAddReaction,
      onRetry: retryReaction,
      onDismiss: dismissReactionFailure,
    }),
    [
      canReact,
      blocked,
      note,
      failures,
      picker,
      tip,
      onReact,
      onAddReaction,
      retryReaction,
      dismissReactionFailure,
    ],
  );
}

/**
 * The emoji picker of a list of messages, one per list (as the delete
 * confirmation is), opened by the Add reaction of a row (under its pills,
 * or in the bar over it), which it is anchored to and gives the focus
 * back to (or, when that is gone with the row of pills, the row's bar:
 * `focusRowActions`). Its panel is the message box's
 * (`EmojiPickerPanel`), whose data loads when it first opens, with the
 * same "Recently used": a pick that reacts counts as a use there too
 * (`rememberEmoji`), as a pick in the message box does. A pick reacts
 * with the emoji, or takes the person's reaction back when they had it
 * (`pickedReaction`). A new emoji on a message that reached the most
 * different ones while the picker was open keeps it open, saying why. While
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
  const { picker, onReact, note } = reacting;
  // Only this picker reads them: a change renders no row.
  const { recentEmoji, rememberEmoji } = useComposerChoicesContext();
  const [refusal, setRefusal] = useState<string | null>(null);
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
  // The Add reaction the picker is open from, which says it is expanded.
  const expanded = useRef<HTMLElement | null>(null);
  const expand = useCallback((opener: HTMLElement | null) => {
    expanded.current?.setAttribute("aria-expanded", "false");
    expanded.current = opener;
    opener?.setAttribute("aria-expanded", "true");
  }, []);
  // A picker that goes with its list sends no close.
  useEffect(
    () => () => {
      hold(undefined);
      expand(null);
    },
    [hold, expand],
  );
  const pick = (payload: ReactionPickerPayload, picked: string) => {
    const message = rows.find((row) => row.id === payload.messageId);
    const press = message === undefined ? null : pickedReaction(message.reactions, picked);
    if (press === "full") {
      setRefusal(reactionsFullReason);
      return;
    }
    picker.close();
    if (press !== null) {
      onReact(payload.messageId, press.emoji, press.on);
      // Only a pick that reacts is a use; one that takes back is not.
      if (press.on) {
        rememberEmoji(picked);
      }
    }
  };
  // Where the focus goes back: the Add reaction pressed, else, when it
  // went with the row of pills, the row's bar.
  const giveFocusBack = (payload: ReactionPickerPayload | undefined) => {
    queueMicrotask(() => {
      if (payload === undefined || !focusLost()) {
        return;
      }
      if (payload.opener.isConnected) {
        payload.opener.focus();
        return;
      }
      const row = document.querySelector(`[data-message-id="${CSS.escape(payload.messageId)}"]`);
      if (row !== null) {
        focusRowActions(row, "Add reaction");
      }
    });
  };
  return (
    <Popover
      controller={picker}
      onOpenChange={(open) => {
        const payload = picker.getPayload();
        hold(open ? payload : undefined);
        expand(open ? (payload?.opener ?? null) : null);
        setRefusal(null);
        if (!open) {
          giveFocusBack(payload);
        }
      }}
      onPayloadChange={(payload) => {
        if (picker.isOpen()) {
          const shown = isPickerPayload(payload) ? payload : undefined;
          hold(shown);
          expand(shown?.opener ?? null);
          setRefusal(null);
        }
      }}
    >
      <PopoverContent<ReactionPickerPayload>
        aria-label="Add reaction"
        side="top"
        align="start"
        // The search field, as in the message box's picker.
        initialFocus="[data-slot=emoji-picker-search] input"
        finalFocus={() => {
          const opener = picker.getPayload()?.opener;
          return opener?.isConnected === true ? opener : undefined;
        }}
        className={cn(emojiPopoverClass, "relative", note === null ? null : "flex flex-col")}
      >
        {(state) => {
          const { payload } = state;
          const panel =
            payload === undefined ? null : (
              <EmojiPickerPanel
                key={payload.messageId}
                recent={recentEmoji}
                onPick={(emoji) => pick(payload, emoji)}
              />
            );
          // Mounted only while open: the search starts empty each time.
          return state.open && payload !== undefined ? (
            <>
              {note === null ? (
                panel
              ) : (
                <>
                  <div className="min-h-0 flex-1">{panel}</div>
                  {/* Its footer: where the reactions go, read with the picker. */}
                  <p
                    data-reaction-note=""
                    className="shrink-0 border-t px-3 py-2 text-xs/[18px] text-muted-foreground"
                  >
                    {note}
                  </p>
                </>
              )}
              {refusal === null ? null : (
                <p
                  role="alert"
                  className="absolute inset-x-0 bottom-0 border-t bg-popover px-3 py-2 text-xs/[18px] text-muted-foreground"
                >
                  {refusal}.
                </p>
              )}
            </>
          ) : null;
        }}
      </PopoverContent>
    </Popover>
  );
}

/** Whether a payload the popover reports is one of this list's Add reaction's. */
const isPickerPayload = (value: unknown): value is ReactionPickerPayload =>
  typeof value === "object" &&
  value !== null &&
  "messageId" in value &&
  typeof value.messageId === "string" &&
  "fromBar" in value &&
  typeof value.fromBar === "boolean" &&
  "opener" in value &&
  value.opener instanceof HTMLElement;

/** What marks a pill (its emoji) or Add reaction under the pills (empty) for the list's tooltip. */
const tipAttribute = "data-reaction-tip";

/** How long the pointer rests on a pill before the tooltip opens, as UI SDK's tooltips wait. */
const tipDelayMillis = 600;

/**
 * The list's one tooltip for its rows of pills: over a pill, the emoji
 * and who reacted (`reactorsPieces`, each name isolated so a
 * right-to-left one keeps the order), and why reacting is off when it is;
 * over Add reaction under the pills, "Add reaction" or why it is off. It
 * opens when the pointer rests on one (at once while it is already open),
 * or when one gets keyboard focus, against that element, which it
 * describes (`aria-describedby`, set while it is open); it closes when the
 * pointer or the focus leaves it, on a press, and on Escape. Its words are
 * read from the list's messages as they are now (`rows`), so a reaction
 * arriving while it is open, or the person's own press, shows in it at
 * once. The list's element (`content`) listens for all its rows, as the
 * bar's store does.
 */
export function ListReactionTooltip({
  reacting,
  rows,
  content,
}: {
  reacting: ListReacting;
  rows: ReadonlyArray<MessageViewEncoded>;
  content: RefObject<HTMLElement | null>;
}) {
  const { tip, canReact, blocked, note } = reacting;
  const describedId = useId();
  useReactionTips(content, tip, describedId);
  return (
    <Tooltip controller={tip}>
      <TooltipContent<ReactionTip>
        side="top"
        className="flex max-w-64 items-center gap-2 rounded-md px-2.5 py-1.5 text-xs/[18px] [overflow-wrap:anywhere]"
      >
        {(state) => {
          const shown = state.payload;
          if (shown === undefined) {
            return null;
          }
          const message = rows.find((row) => row.id === shown.messageId);
          const reactions = message?.reactions ?? [];
          const off = canReact ? blocked : null;
          if (shown.emoji === null) {
            const reason = reactBlockedReason(reactions, null, off);
            return (
              <span id={describedId}>
                {reason ?? "Add reaction"}
                {reason !== null || note === null ? null : (
                  <span className="block text-background/70">{note}</span>
                )}
              </span>
            );
          }
          const reaction = reactions.find((one) => one.emoji === shown.emoji);
          return reaction === undefined ? null : (
            <>
              <span aria-hidden="true" className="text-sm/[18px]">
                <ReactionFace emoji={reaction.emoji} size="tip" />
              </span>
              <span id={describedId}>
                {reactorsPieces(reaction).map((piece, index) =>
                  piece.name ? <bdi key={index}>{piece.text}</bdi> : piece.text,
                )}
                <CustomReactionName emoji={reaction.emoji} />
                {off !== null ? (
                  <span className="block text-background/70">{off}</span>
                ) : note === null ? null : (
                  <span className="block text-background/70">{note}</span>
                )}
              </span>
            </>
          );
        }}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Opens and closes the list's one tooltip for the element under the
 * pointer or with the keyboard focus that carries {@link tipAttribute},
 * from listeners on the list's element (see {@link ListReactionTooltip}).
 */
function useReactionTips(
  content: RefObject<HTMLElement | null>,
  tip: ReactionTipController,
  describedId: string,
) {
  useEffect(() => {
    const list = content.current;
    if (list === null) {
      return undefined;
    }
    let anchor: HTMLElement | null = null;
    let waiting: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const targetOf = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>(`[${tipAttribute}]`) : null;
    const payloadOf = (target: HTMLElement): ReactionTip | null => {
      const messageId = target.closest<HTMLElement>("[data-message-id]")?.dataset["messageId"];
      if (messageId === undefined) {
        return null;
      }
      const emoji = target.getAttribute(tipAttribute) ?? "";
      return { messageId, emoji: emoji === "" ? null : emoji };
    };
    const cancelWait = () => {
      clearTimeout(timer);
      timer = undefined;
      waiting = null;
    };
    const show = (target: HTMLElement) => {
      cancelWait();
      const payload = payloadOf(target);
      if (payload === null || !target.isConnected) {
        return;
      }
      if (anchor !== null && anchor !== target) {
        anchor.removeAttribute("aria-describedby");
      }
      anchor = target;
      target.setAttribute("aria-describedby", describedId);
      void tip.open({ payload, anchor: target });
    };
    const hide = () => {
      cancelWait();
      if (anchor !== null) {
        anchor.removeAttribute("aria-describedby");
        anchor = null;
        tip.close();
      }
    };
    const onPointerOver = (event: PointerEvent) => {
      const target = targetOf(event.target);
      if (target === null || target === anchor || target === waiting) {
        return;
      }
      if (tip.isOpen()) {
        show(target);
        return;
      }
      cancelWait();
      waiting = target;
      timer = setTimeout(() => show(target), tipDelayMillis);
    };
    const onPointerOut = (event: PointerEvent) => {
      const target = targetOf(event.target);
      if (target === null) {
        return;
      }
      if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) {
        return;
      }
      if (target === waiting) {
        cancelWait();
      }
      if (target === anchor && document.activeElement !== target) {
        hide();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = targetOf(event.target);
      if (target !== null && hasKeyboardFocus(target)) {
        show(target);
      }
    };
    const onFocusOut = (event: FocusEvent) => {
      const target = targetOf(event.target);
      if (target !== null && target === anchor) {
        hide();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (targetOf(event.target) !== null) {
        hide();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && anchor !== null) {
        hide();
      }
    };
    // A pill that went (its last reaction taken back) leaves nothing to stand against.
    const watch = new MutationObserver(() => {
      if (anchor !== null && !anchor.isConnected) {
        hide();
      }
    });
    watch.observe(list, { childList: true, subtree: true });
    list.addEventListener("pointerover", onPointerOver);
    list.addEventListener("pointerout", onPointerOut);
    list.addEventListener("pointerdown", onPointerDown);
    list.addEventListener("focusin", onFocusIn);
    list.addEventListener("focusout", onFocusOut);
    list.addEventListener("keydown", onKeyDown);
    return () => {
      watch.disconnect();
      list.removeEventListener("pointerover", onPointerOver);
      list.removeEventListener("pointerout", onPointerOut);
      list.removeEventListener("pointerdown", onPointerDown);
      list.removeEventListener("focusin", onFocusIn);
      list.removeEventListener("focusout", onFocusOut);
      list.removeEventListener("keydown", onKeyDown);
      hide();
    };
  }, [content, tip, describedId]);
}

/** Whether `element` has the focus from the keyboard, as the browser decides it. */
const hasKeyboardFocus = (element: Element) => {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
};

/**
 * The reactions under a message: one pill per emoji, in order of first
 * use, wrapping, 6 pixels apart, then Add reaction. Only drawn for a
 * message with at least one reaction (the bar over the message adds the
 * first). A pill is a toggle (`aria-pressed`), named by its emoji's name
 * and count (`reactionPillLabel`, the emoji until the names load): pressed
 * when the person reacted with it, and a press adds theirs or takes it
 * back. The list's one tooltip says who reacted ({@link ListReactionTooltip}).
 *
 * The row of pills is one toolbar: one tab stop after the text, the arrow
 * keys between its pills and Add reaction, so a message with many
 * reactions adds one stop, not twenty. Someone who may not react here
 * (`canReact` false) sees the pills, unpressable, and no Add reaction.
 * While reacting is off (no connection) the list dims the pills by CSS and
 * a press does nothing, so a connection change renders none of this. At
 * the most different emoji, Add reaction is off with the reason; the
 * pills still press.
 *
 * Its props are plain values: `reactionsKey` (`reactionsKeyOf`) is read
 * back here, so the memoised row compares one string.
 */
export function ReactionPills({
  messageId,
  reactionsKey,
  canReact,
  onReact,
  onAddReaction,
}: {
  messageId: string;
  reactionsKey: string;
  canReact: boolean;
  onReact: (messageId: string, emoji: string, on: boolean) => void;
  onAddReaction: (messageId: string, fromBar: boolean, opener: HTMLElement) => void;
}) {
  const reactions = useMemo(() => reactionsFromKey(reactionsKey), [reactionsKey]);
  const names = useEmojiNames();
  const { wrapper, notePress } = useFocusAfterPillGone(reactions);
  const full = reactBlockedReason(reactions, null, null) !== null;
  const keys = useRowArrowKeys();
  return (
    // 6 pixels under the text, as the design has it.
    <div ref={wrapper} className="pt-1.5">
      <div
        ref={keys.row}
        role="toolbar"
        aria-label="Reactions"
        className="flex flex-wrap items-center gap-1.5"
        onKeyDown={keys.onKeyDown}
        onFocus={keys.onFocus}
      >
        {reactions.map((reaction) => (
          <PlainToggle
            key={reaction.emoji}
            variant="pill"
            size="pill"
            pressed={reaction.reacted}
            disabled={!canReact}
            aria-label={reactionPillLabel(reaction, names)}
            data-reaction-tip={reaction.emoji}
            onPressedChange={(on) => {
              notePress(reaction.emoji, on);
              onReact(messageId, reaction.emoji, on);
            }}
            // Someone who only reads the channel sees the pills as they
            // are, not dimmed: nothing is wrong, they just do not press.
            className={cn(!canReact && "data-disabled:opacity-100")}
          >
            <span aria-hidden="true" className="text-sm/[18px] font-normal">
              <ReactionFace emoji={reaction.emoji} />
            </span>
            <span aria-hidden="true">{reaction.count}</span>
          </PlainToggle>
        ))}
        {canReact ? (
          <button
            type="button"
            aria-label="Add reaction"
            aria-haspopup="dialog"
            aria-disabled={full ? true : undefined}
            data-disabled={full ? "" : undefined}
            data-reaction-tip=""
            onClick={(event) => {
              if (!full) {
                onAddReaction(messageId, false, event.currentTarget);
              }
            }}
            className={buttonVariants({ variant: "reaction", size: "pill" })}
          >
            <SmilePlusIcon aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The arrow keys of a row of pills, which is one tab stop (a toolbar):
 * the button with the focus last keeps `tabIndex` 0 and the others -1, so
 * Tab enters the row once and leaves it; Left and Right move between its
 * buttons (and round), Home and End to the first and the last. Kept in the
 * page's elements, not in React state, so a row renders nothing for it;
 * after each render the row makes sure one of its buttons is its tab
 * stop (the one that was is gone with its pill).
 */
function useRowArrowKeys() {
  const row = useRef<HTMLDivElement>(null);
  const stop = useRef<HTMLElement | null>(null);
  const buttonsOf = () => [...(row.current?.querySelectorAll<HTMLElement>("button") ?? [])];
  const makeStop = (next: HTMLElement | undefined) => {
    stop.current = next ?? null;
    for (const button of buttonsOf()) {
      button.tabIndex = button === next ? 0 : -1;
    }
  };
  useLayoutEffect(() => {
    const buttons = buttonsOf();
    const kept = stop.current;
    makeStop(kept !== null && buttons.includes(kept) ? kept : buttons[0]);
  });
  const onFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLButtonElement) {
      makeStop(event.target);
    }
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = buttonsOf();
    const at = buttons.findIndex((button) => button === event.target);
    if (at === -1) {
      return;
    }
    const next =
      event.key === "ArrowRight"
        ? (at + 1) % buttons.length
        : event.key === "ArrowLeft"
          ? (at - 1 + buttons.length) % buttons.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : null;
    if (next === null) {
      return;
    }
    event.preventDefault();
    buttons[next]?.focus();
  };
  return { row, onFocus, onKeyDown };
}
/**
 * Keeps the focus when the person's press, or anything else, takes a pill
 * or the whole row of pills away while the focus is in it: a pill keyed
 * by its emoji unmounts with the focus, which would drop it on the page's
 * body. A pill the person pressed that goes (their reaction was its last)
 * gives the focus to the next pill, else the previous one, else Add
 * reaction (`focusAfterPillGone`). When the row of pills goes with the
 * focus in it (the last reaction taken back, from a pill or from the
 * picker that Add reaction opened), the focus goes to the row's actions,
 * Add reaction in its bar (`focusRowActions`, which brings the bar through
 * its stand-in). Only while nothing else took the focus meanwhile.
 *
 * A press is noted until it settles: once its pill shows it (pressed as
 * asked) the pill stays, and the press is forgotten. The main process
 * answers a press with a view that shows it, and every later view does
 * too, so an earlier view never settles it. The focus leaving the row for
 * another element forgets it as well.
 */
function useFocusAfterPillGone(reactions: ReadonlyArray<ShownReaction>) {
  const wrapper = useRef<HTMLDivElement>(null);
  // The row's emoji as last drawn, and the pill pressed last with the row then.
  const shown = useRef(reactions.map((reaction) => reaction.emoji));
  const pressed = useRef<{
    readonly emoji: string;
    readonly on: boolean;
    readonly before: ReadonlyArray<string>;
  } | null>(null);
  const notePress = useCallback((emoji: string, on: boolean) => {
    pressed.current = { emoji, on, before: shown.current };
  }, []);
  useLayoutEffect(() => {
    const emojis = reactions.map((reaction) => reaction.emoji);
    shown.current = emojis;
    const press = pressed.current;
    if (press === null) {
      return;
    }
    const pill = reactions.find((reaction) => reaction.emoji === press.emoji);
    if (pill !== undefined) {
      if (pill.reacted === press.on) {
        // Settled, and the pill stays.
        pressed.current = null;
      }
      return;
    }
    pressed.current = null;
    if (focusLost()) {
      const target = focusAfterPillGone(press.before, emojis, press.emoji);
      wrapper.current?.querySelectorAll<HTMLElement>("button")[target ?? emojis.length]?.focus();
    }
  }, [reactions]);
  useEffect(() => {
    const element = wrapper.current;
    // The focus moving to another element outside the pills. Not a pill
    // unmounting with the focus: that leaves no element to move to.
    const forgetOnLeave = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && element?.contains(event.relatedTarget) !== true) {
        pressed.current = null;
      }
    };
    element?.addEventListener("focusout", forgetOnLeave);
    return () => element?.removeEventListener("focusout", forgetOnLeave);
  }, []);
  // A layout effect's clean-up runs while the row of pills is still in
  // the page, so it can tell whether the focus is about to go with it.
  useLayoutEffect(() => {
    const element = wrapper.current;
    const row = element?.closest("li");
    return () => {
      if (element?.contains(document.activeElement) !== true) {
        return;
      }
      // After the row of pills has gone and whatever comes next took the focus.
      queueMicrotask(() => {
        if (focusLost() && row?.isConnected === true) {
          focusRowActions(row, "Add reaction");
        }
      });
    };
  }, []);
  return { wrapper, notePress };
}

/** Whether the focus is nowhere: on the page's body, or on an element gone. */
const focusLost = () => {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
};

/**
 * The reactions' part of the bar over a message, left to right: the three
 * quick reactions, each a toggle pressed when the person already reacted
 * with it, so a press then takes it back; a thin divider; Add reaction.
 * The three are the person's most used (`quickReactions`, from the
 * composer choices), taken when the bar mounts on the row and kept until
 * it goes: a press changes the order the main process keeps, and a button
 * moving under the pointer would make the next click, or a double click,
 * add another emoji. The new order shows the next time the bar mounts.
 * Each is named by its emoji's name ("React with thumbs up"). Off with the
 * reason in each tooltip while reacting is off (the list's
 * `RowsBlockedContext`, read here, in the one bar mounted); a quick
 * reaction the message does not carry yet, and Add reaction, are off too
 * at the most different emoji.
 */
export function BarReactions({
  messageId,
  reactionsKey,
  onReact,
  onAddReaction,
}: {
  messageId: string;
  reactionsKey: string | null;
  onReact: (messageId: string, emoji: string, on: boolean) => void;
  onAddReaction: (messageId: string, fromBar: boolean, opener: HTMLElement) => void;
}) {
  const { quickReactions } = useComposerChoicesContext();
  // Taken once, when the bar mounts (see above).
  const [quick] = useState(quickReactions);
  const names = useEmojiNames();
  const { react: blocked, reactNote: note } = useRowsBlocked();
  const reactions = useMemo(() => reactionsFromKey(reactionsKey), [reactionsKey]);
  const addOff = reactBlockedReason(reactions, null, blocked);
  // A tooltip's words: why it is off, else where the reaction goes, if that is said.
  const tipOf = (label: string, off: string | null) =>
    off !== null ? `${label}. ${off}` : note === null ? label : `${label}. ${note}`;
  return (
    <>
      {quick.map((emoji) => {
        const label = quickReactionLabel(emoji, names);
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
                />
              }
            >
              <span aria-hidden="true">{emoji}</span>
            </TooltipTrigger>
            <TooltipContent side="top">{tipOf(label, off)}</TooltipContent>
          </Tooltip>
        );
      })}
      {/* 1 by 16, with the bar's 2-pixel gap on each side, as the design has it. */}
      <ToolbarSeparator className="mx-0 h-4" />
      <Tooltip>
        <TooltipTrigger
          render={
            <ToolbarButton
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Add reaction"
                  aria-haspopup="dialog"
                  disabled={addOff !== null}
                  focusableWhenDisabled
                  className={barButtonClass}
                  onClick={(event) => onAddReaction(messageId, true, event.currentTarget)}
                />
              }
            />
          }
        >
          <SmilePlusIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="top">
          {addOff ?? (note === null ? "Add reaction" : `Add reaction. ${note}`)}
        </TooltipContent>
      </Tooltip>
    </>
  );
}

/**
 * Under a message, one line per press of a reaction that did not take,
 * the failed edit's line (`FailedChangeLine`): the emoji and why
 * ("Reaction not added. You are offline."), Try again (`retryReaction`;
 * also when the message held the most different emoji, since someone may
 * have taken one back since), and Dismiss, which leaves the pill as the
 * server has it. A line is announced only when it appears on a row
 * already drawn (`useAnnouncedLines`), as the edit's is.
 */
export function ReactionFailureLines({
  messageId,
  failuresKey,
  onRetry,
  onDismiss,
}: {
  messageId: string;
  /** `null` while there is none: mounted with its row, so it knows which lines were there first. */
  failuresKey: string | null;
  onRetry: (messageId: string, emoji: string) => Promise<unknown>;
  onDismiss: (messageId: string, emoji: string) => Promise<unknown>;
}) {
  const failures = useMemo(
    () => (failuresKey === null ? [] : reactionFailuresOf(failuresKey)),
    [failuresKey],
  );
  const announced = useAnnouncedLines(failures.map((failure) => failure.emoji));
  return failures.map((failure) => (
    <FailedChangeLine
      key={failure.emoji}
      messageId={messageId}
      line={
        <>
          <span className="text-sm/[18px]">
            <ReactionFace emoji={failure.emoji} />
          </span>{" "}
          {reactionProblemLine(failure)}
        </>
      }
      announce={announced.has(failure.emoji)}
      retrying="Trying again"
      onRetry={() => onRetry(messageId, failure.emoji)}
      onCancel={() => onDismiss(messageId, failure.emoji)}
      cancelLabel="Dismiss"
      cancelling="Dismissing"
    />
  ));
}

/**
 * Under the people in a pill's tooltip, for a custom reaction: its name,
 * since an image has no name a reader already knows; or, when the
 * workspace has no emoji of that name (the face shows the name), that it
 * has none.
 */
function CustomReactionName({ emoji }: { emoji: string }) {
  const set = useCustomEmojiSet();
  const name = customEmojiNameOfReaction(emoji);
  if (name === null) {
    return null;
  }
  // A name the workspace lacks shows already, as the tooltip's face.
  return set.known && !set.byName.has(name) ? (
    <span className="block text-background/70">{unknownCustomEmojiTip}</span>
  ) : (
    <span className="block font-mono text-background/70">{emoji}</span>
  );
}

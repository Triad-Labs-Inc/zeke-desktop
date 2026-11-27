import type { UnsentMessageView } from "@zeke/shared";

/**
 * What the text box (`message-composer.tsx`) shows, as pure functions, so
 * every case is tested without React.
 *
 * From the moment a message is sent until it is saved or has failed, the
 * main process owns its text (the messages view's `unsent`). The box
 * follows what the main process holds with one rule, `decideComposer`,
 * which acts only when that changes:
 *
 * - Nothing held any more: the message was saved, however the main process
 *   learnt it (the send's answer, or a later load that found it). The box
 *   empties if it still shows the text that was held. An edit the person
 *   made since stays: it is a new message.
 * - A failed message: the box shows its text again if the box is empty,
 *   also when the box opens on a channel whose last send failed.
 *
 * A call that got no answer from the main process at all (`notAnswered`)
 * is not a save: the box keeps the text, editable, and the next Enter is
 * a new send.
 */

/** The text the main process holds for the channel, and what it is doing with it. */
export interface HeldText {
  readonly text: string | null;
  readonly status: UnsentMessageView["status"] | null;
}

const nothingHeld: HeldText = { text: null, status: null };

/** What the text box keeps between renders. */
export interface ComposerState {
  /** What the person typed, or what the rule put back. */
  readonly text: string;
  /**
   * The text this box handed to the main process, until the call answers.
   * It counts as held while sending: it covers the moment before the main
   * process's first view of the send arrives, so a second Enter then does
   * not send the text again, and it lets the rule see the send even when
   * the first view about the channel is the send's own answer.
   */
  readonly handedOver: string | null;
  /** What was held when the rule last looked: the rule acts only on a change. */
  readonly seen: HeldText;
}

/** A text box that opens holding `draft`, the channel's unsent draft. */
export function startComposer(draft: string): ComposerState {
  return { text: draft, handedOver: null, seen: nothingHeld };
}

/** The state once the person changed the text to `text`. */
export function typeText(state: ComposerState, text: string): ComposerState {
  return { ...state, text };
}

/** The state once the box handed `text` to the main process to send. */
export function handOver(state: ComposerState, text: string): ComposerState {
  return { ...state, handedOver: text };
}

/** The state once the main process answered the call that sent it. */
export function answered(state: ComposerState): ComposerState {
  return { ...state, handedOver: null };
}

/**
 * The state once the call that sent it got no answer from the main
 * process. Nothing says the message was sent, so the text must stay.
 * Forgetting what was seen as well as what was handed over keeps the rule
 * from reading the end of the hand-over as a save: with nothing held it
 * sees no change, and whatever the main process does hold (a failed or
 * sending message) it sees afresh.
 */
export function notAnswered(state: ComposerState): ComposerState {
  return { ...state, handedOver: null, seen: nothingHeld };
}

/** What the text box shows, and the state to keep for it. */
export interface ComposerDecision {
  /** The state to keep: the same object when nothing changed. */
  readonly state: ComposerState;
  /** The text in the box. */
  readonly shownText: string;
  /** The text the main process holds for the channel, if any. */
  readonly heldText: string | null;
  /** A send is under way: the box is read-only, and nothing else is sent. */
  readonly sending: boolean;
  /**
   * The failed message, while the box holds exactly its text: Try again,
   * Enter and Send send that message again (`retryUnsentMessage`). Changed
   * text is a new message, and this is `null`.
   */
  readonly failed: UnsentMessageView | null;
}

/**
 * Applies the rule (see the top of this file) to `state`, and says what
 * the box shows.
 *
 * `unsent` is what the main process holds unsent for this channel: the
 * messages view's `unsent`, or `undefined` while no view about this
 * channel has come, when nothing is known and the rule waits.
 */
export function decideComposer(
  state: ComposerState,
  unsent: UnsentMessageView | null | undefined,
): ComposerDecision {
  let held: HeldText | undefined;
  if (state.handedOver !== null) {
    held = { text: state.handedOver, status: "sending" };
  } else if (unsent !== undefined) {
    held = { text: unsent?.text ?? null, status: unsent?.status ?? null };
  }

  let next = state;
  if (held !== undefined && (held.text !== state.seen.text || held.status !== state.seen.status)) {
    next = { ...state, seen: held, text: textAfterChange(state.text, state.seen, held) };
  }

  const sending = held?.status === "sending";
  const heldText = held?.text ?? null;
  return {
    state: next,
    shownText: sending && heldText !== null ? heldText : next.text,
    heldText,
    sending,
    failed: unsent?.status === "failed" && unsent.text === next.text ? unsent : null,
  };
}

/** The box's text once what the main process holds changed from `before` to `now`. */
function textAfterChange(text: string, before: HeldText, now: HeldText): string {
  if (now.text === null) {
    // Saved: empty the box if it still shows that text.
    return before.text !== null && text === before.text ? "" : text;
  }
  if (now.status === "failed" && text === "") {
    return now.text;
  }
  return text;
}

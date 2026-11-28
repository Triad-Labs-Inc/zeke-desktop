import type { ChannelMessagesViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { maxUnsentPerAccount, maxUnsentPerChannel } from "@zeke/shared/unsentMessages";

/**
 * What the text box (`message-composer.tsx`) shows, as pure functions, so
 * every case is tested without React.
 *
 * Send hands the text to the main process, which puts it in the send queue
 * on this computer at once and answers; the message then shows in the list
 * as waiting, and goes by itself when the server can be reached. So:
 *
 * - From Send until the main process answers, the box shows the text
 *   read-only (`handedOver`), so a second Enter does not send it twice.
 * - When the answer shows the message queued (a new row with that text in
 *   the channel's `unsent`), the box empties. When the main process did
 *   not answer, or did not queue it (a cap was reached meanwhile), the
 *   text stays, editable: nothing says it will be sent.
 * - At a cap of the queue (`queueCap`), Send is off and the box says why.
 */

/** What the text box keeps between renders. */
export interface ComposerState {
  /** What the person typed. */
  readonly text: string;
  /** The text handed to the main process, until the call answers. */
  readonly handedOver: string | null;
}

/** A text box that opens holding `draft`, the channel's unsent draft. */
export function startComposer(draft: string): ComposerState {
  return { text: draft, handedOver: null };
}

/** The state once the person changed the text to `text`. */
export function typeText(state: ComposerState, text: string): ComposerState {
  return { ...state, text };
}

/** The state once the box handed `text` to the main process. */
export function handOver(state: ComposerState, text: string): ComposerState {
  return { ...state, handedOver: text };
}

/**
 * Whether the main process queued `sent`: its answer (`answer`, the
 * channel's view, `undefined` when it did not answer) holds an unsent
 * message with that text that was not there before the call (`before`,
 * the ids of the channel's unsent messages then).
 */
export function isQueued(
  sent: string,
  before: ReadonlyArray<string>,
  answer: ChannelMessagesViewEncoded | undefined,
): boolean {
  return (answer?.unsent ?? []).some(
    (row) => row.text === sent && !before.includes(row.clientMessageId),
  );
}

/**
 * The state once the call that sent the text answered: the box empties
 * when the message was queued, and keeps the text otherwise.
 */
export function answered(state: ComposerState, queued: boolean): ComposerState {
  return {
    text: queued && state.text === state.handedOver ? "" : state.text,
    handedOver: null,
  };
}

/** The text in the box: the handed-over text while the call is out. */
export function shownText(state: ComposerState): string {
  return state.handedOver ?? state.text;
}

/** Which cap of the queue stops the text box, if any, and how many messages it counts. */
export type QueueCap =
  | { readonly kind: "channel"; readonly count: number }
  | { readonly kind: "account"; readonly count: number };

/**
 * Whether the queue is at a cap for `channel` (the view of the channel on
 * screen): its own unsent messages, or all of its account's in `counts`.
 */
export function queueCap(
  channel: ChannelMessagesViewEncoded | undefined,
  counts: MessagesViewEncoded["unsentCounts"] | undefined,
): QueueCap | undefined {
  if (channel === undefined) {
    return undefined;
  }
  const ofAccount = (counts ?? [])
    .filter((count) => count.accountId === channel.accountId)
    .reduce((total, count) => total + count.waiting + count.notSent, 0);
  if (ofAccount >= maxUnsentPerAccount) {
    return { kind: "account", count: ofAccount };
  }
  if (channel.unsent.length >= maxUnsentPerChannel) {
    return { kind: "channel", count: channel.unsent.length };
  }
  return undefined;
}

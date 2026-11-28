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
 * - The main process answers what became of the message. When it says
 *   `queued`, the box empties and that channel's draft is cleared, even if
 *   the person has moved to another channel meanwhile. When it did not
 *   answer, or did not queue it (a cap was reached meanwhile), the text
 *   stays, editable: nothing says it will be sent. When the person wrote
 *   more in that channel meanwhile (after switching away and back), both
 *   stay ({@link withPutBack}).
 * - At a cap of the queue (the view's `queueFull`), Send is off and the
 *   box says why.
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
 * The state once the call that sent the text answered: the box empties
 * when the message was queued, and keeps the text otherwise.
 */
export function answered(state: ComposerState, queued: boolean): ComposerState {
  return {
    text: queued && state.text === state.handedOver ? "" : state.text,
    handedOver: null,
  };
}

/**
 * The channel's draft once a text the main process did not queue (`sent`)
 * is put back: before what was typed there since (`draft`), on a line of
 * its own, so neither is lost.
 */
export function withPutBack(sent: string, draft: string): string {
  return draft === "" ? sent : `${sent}\n${draft}`;
}

/** The text in the box: the handed-over text while the call is out. */
export function shownText(state: ComposerState): string {
  return state.handedOver ?? state.text;
}

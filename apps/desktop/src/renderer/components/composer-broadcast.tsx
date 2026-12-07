import { spacedChannelName } from "@zeke/shared/channelNames";
import type { RefObject } from "react";
import { hereForChannel } from "../lib/broadcastReplace.ts";
import { type NamedPerson, pickedStillIn } from "../lib/mentions.ts";
import type { TextEdits } from "../lib/useTextEdits.ts";

/**
 * The line inside the message box, under its text, while the question
 * before sending or saving would ask about `@channel` (`broadcastToAsk`,
 * `broadcast`): "@channel will notify all 8 people in # design.", with
 * "Use @here" (`writeHere`) while the box writes an `@channel` it can
 * change. The question itself still asks; this only says it ahead. A
 * hairline border on the thread band's tint, never a coloured stripe.
 */
export function BroadcastNotice({
  broadcast,
  peopleInChannel,
  channelName,
  canWriteHere,
  disabled,
  onUseHere,
}: {
  broadcast: "channel" | "here" | undefined;
  peopleInChannel: number;
  channelName: string;
  /** Whether "Use @here" can safely rewrite `@channel` without colliding with a picked name (`hereTextFor`). */
  canWriteHere: boolean;
  /** While a send is out, the text is read-only: the button is off. */
  disabled: boolean;
  onUseHere: () => void;
}) {
  if (broadcast !== "channel") {
    return null;
  }
  return (
    <div className="mx-3 mb-1.5 flex min-w-0 items-center justify-between gap-2.5 rounded-[7px] border border-mention/20 bg-thread-tint px-2.5 py-1.5">
      <p className="min-w-0 text-xs/[18px] text-mention">
        @channel will notify all {peopleInChannel} people in {spacedChannelName(channelName)}.
      </p>
      {canWriteHere ? (
        <button
          type="button"
          disabled={disabled}
          // Keeps the caret in the text while the press lands.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onUseHere}
          // Underlined on hover rather than tinted: the tint would lower the
          // text's contrast on the band in the dark theme.
          className="h-[22px] shrink-0 rounded-[5px] px-1.5 text-[11.5px]/[14px] font-semibold text-mention underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-mention/50 focus-visible:outline-none disabled:opacity-50 disabled:hover:no-underline"
        >
          Use @here
        </button>
      ) : null}
    </div>
  );
}

/**
 * "Use @here": writes each `@channel` the box would send as `<!channel>`
 * as `@here` (`hereForChannel`; never one in code), as one step of the
 * browser's undo (`useTextEdits`), so Cmd+Z brings `@channel` back, and
 * leaves the focus in the text.
 *
 * The browser's insert replaces the stretch from the first `@channel` to
 * the last, and a change there drops the picks of a repeated name inside
 * it (`picksAfterChange`). Only the broadcasts change, so every person
 * picked stays where they were, in the same order: `picks`, read before
 * the change, are set again for the new text (`setPicks`, which also
 * remembers them for a redo).
 */
export function writeHere({
  edits,
  textarea,
  picks,
  setPicks,
}: {
  edits: TextEdits;
  textarea: RefObject<HTMLTextAreaElement | null>;
  /** The draft's picks before the change. */
  picks: ReadonlyArray<NamedPerson>;
  setPicks: (text: string, picks: ReadonlyArray<NamedPerson>) => void;
}) {
  const current = edits.current();
  const next = current === undefined ? undefined : hereForChannel(current, picks);
  if (next !== undefined && edits.apply(next)) {
    setPicks(next.text, pickedStillIn(next.text, picks));
  }
  textarea.current?.focus();
}

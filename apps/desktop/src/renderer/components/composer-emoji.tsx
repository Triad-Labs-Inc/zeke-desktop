import { SmileIcon } from "lucide-react";
import { customEmojiNameOfReaction } from "@zeke/shared/customEmojiNames";
import { type RefObject, useCallback, useMemo, useState } from "react";
import { useCustomEmojiSet } from "../lib/customEmoji.ts";
import { loadEmojiData, withCustomEmoji } from "../lib/emojiData.ts";
import { CustomEmojiImage } from "./custom-emoji.tsx";
import { useEmojiNames } from "../lib/emojiNames.ts";
import { Button } from "./ui/button.tsx";
import {
  EmojiFaceContext,
  EmojiPicker,
  EmojiPickerContent,
  EmojiPickerFooter,
  EmojiPickerRecent,
  EmojiPickerSearch,
} from "./ui/emoji-picker.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The picker's panel, for a popover that is open: the search field
 * (focused on open), "Recently used" while nothing is searched
 * (`recent`, shown only once the emoji's names are loaded, each named by
 * it; a custom one only while the workspace has it), then the
 * workspace's own custom emoji as the first section, named after the
 * workspace (`withCustomEmoji`, searchable by every name, aliases
 * included), then every emoji by category, with the active one's name
 * under them. A click, or Enter on the one the arrow keys or the search
 * reached, picks it (`onPick`): a custom one as `:name:`. Its data loads
 * when it first mounts (`loadEmojiData`). The message box's emoji button
 * and the reactions' picker (`message-reactions.tsx`) both draw it, so
 * they stay the same. An animated custom emoji stands still until
 * pointed at (`EmojiFaceContext`).
 */
export function EmojiPickerPanel({
  recent,
  onPick,
}: {
  recent: ReadonlyArray<string>;
  onPick: (emoji: string) => void;
}) {
  const [search, setSearch] = useState("");
  const names = useEmojiNames();
  const custom = useCustomEmojiSet();
  const shownRecent = recent.flatMap((emoji) => {
    const customName = customEmojiNameOfReaction(emoji);
    if (customName !== null) {
      return custom.byName.has(customName) ? [{ emoji, name: emoji }] : [];
    }
    const name = names?.get(emoji);
    return name === undefined ? [] : [{ emoji, name }];
  });
  // Read when the picker mounts (it is mounted only while open), so it
  // holds the workspace's emoji of that moment.
  const resolveEmojiData = useMemo(
    () => () => loadEmojiData().then((data) => withCustomEmoji(data, custom)),
    [custom],
  );
  const face = useCallback(
    (emoji: string, active: boolean) => {
      const customName = customEmojiNameOfReaction(emoji);
      const shown = customName === null ? undefined : custom.byName.get(customName);
      return shown === undefined ? (
        emoji
      ) : (
        <CustomEmojiImage emoji={shown} still={!active} className="size-6" />
      );
    },
    [custom],
  );
  return (
    <EmojiFaceContext value={face}>
      <EmojiPicker
        columns={9}
        resolveEmojiData={resolveEmojiData}
        onEmojiSelect={({ emoji }) => onPick(emoji)}
        className="h-full w-full"
      >
        <EmojiPickerSearch
          aria-label="Search emoji"
          autoFocus
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {search === "" && shownRecent.length > 0 ? (
          <EmojiPickerRecent emojis={shownRecent} onPick={onPick} />
        ) : null}
        <EmojiPickerContent />
        <EmojiPickerFooter />
      </EmojiPicker>
    </EmojiFaceContext>
  );
}

/** The size of the picker's popover, wherever it opens. */
export const emojiPopoverClass = "h-90 w-79 overflow-hidden p-0";

/**
 * The message box's emoji button (`Smile`) and its picker
 * ({@link EmojiPickerPanel}), above the box (`anchor`). A pick inserts the
 * emoji at the caret (`onPick`); Escape or a press outside closes it and
 * puts the focus back in the text.
 */
export function EmojiButton({
  anchor,
  textarea,
  disabled,
  recent,
  onPick,
}: {
  anchor: HTMLElement | null;
  textarea: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean;
  recent: ReadonlyArray<string>;
  onPick: (emoji: string) => void;
}) {
  const [open, setOpen] = useState(false);

  const pick = (emoji: string) => {
    setOpen(false);
    onPick(emoji);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-row"
                  className="w-7 text-muted-foreground"
                  aria-label="Add an emoji"
                  disabled={disabled}
                />
              }
            />
          }
        >
          <SmileIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="top">Add an emoji</TooltipContent>
      </Tooltip>
      <PopoverContent
        // Named by its trigger, "Add an emoji".
        anchor={anchor}
        side="top"
        align="start"
        finalFocus={() => textarea.current}
        className={emojiPopoverClass}
      >
        {/* Mounted only while open: the search starts empty each time. */}
        {open ? <EmojiPickerPanel recent={recent} onPick={pick} /> : null}
      </PopoverContent>
    </Popover>
  );
}

import { SmileIcon } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { emojiNames, loadEmojiData } from "../lib/emojiData.ts";
import { Button } from "./ui/button.tsx";
import {
  EmojiPicker,
  EmojiPickerContent,
  EmojiPickerFooter,
  EmojiPickerRecent,
  EmojiPickerSearch,
} from "./ui/emoji-picker.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The name of every emoji the picker knows (`emojiNames`), once loaded: a
 * recently used one shows only if it is one of them, named by it.
 */
function useEmojiNames() {
  const [names, setNames] = useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    if (names !== null) {
      return undefined;
    }
    let active = true;
    loadEmojiData().then(
      (data) => {
        if (active) {
          setNames(emojiNames(data));
        }
      },
      (error: unknown) => console.error("Could not load the emoji", error),
    );
    return () => {
      active = false;
    };
  }, [names]);
  return names;
}

/**
 * The picker's panel, for a popover that is open: the search field
 * (focused on open), "Recently used" while nothing is searched
 * (`recent`, shown only once the emoji's names are loaded, each named by
 * it), then every emoji by category, with the active one's name under
 * them. A click, or Enter on the one the arrow keys or the search
 * reached, picks it (`onPick`). Its data loads when it first mounts
 * (`loadEmojiData`). The message box's emoji button and the reactions'
 * picker (`message-reactions.tsx`) both draw it, so they stay the same.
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
  const shownRecent = recent.flatMap((emoji) => {
    const name = names?.get(emoji);
    return name === undefined ? [] : [{ emoji, name }];
  });
  return (
    <EmojiPicker
      columns={9}
      resolveEmojiData={loadEmojiData}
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

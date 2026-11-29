import { SmileIcon } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { loadEmojiData } from "../lib/emojiData.ts";
import { Button } from "./ui/button.tsx";
import {
  EmojiPicker,
  EmojiPickerContent,
  EmojiPickerFooter,
  EmojiPickerSearch,
} from "./ui/emoji-picker.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** The emoji the picker knows, once loaded: a recently used one shows only if it is one of them. */
function useKnownEmoji(open: boolean) {
  const [known, setKnown] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!open || known !== null) {
      return undefined;
    }
    let active = true;
    loadEmojiData().then(
      (data) => {
        if (active) {
          setKnown(
            new Set(
              data.emojis.flatMap((emoji) => [emoji.emoji, ...Object.values(emoji.skins ?? {})]),
            ),
          );
        }
      },
      (error: unknown) => console.error("Could not load the emoji", error),
    );
    return () => {
      active = false;
    };
  }, [open, known]);
  return known;
}

const resolveEmojiData = () => loadEmojiData();

/**
 * The message box's emoji button (`Smile`) and its picker, above the box
 * (`anchor`): the search field (focused on open), "Recently used" while
 * nothing is searched (`recent`, kept per computer by the main process),
 * then every emoji by category. A click, or Enter on the one the arrow
 * keys or the search reached, inserts it at the caret (`onPick`); Escape
 * or a press outside closes it and puts the focus back in the text.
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
  const [search, setSearch] = useState("");
  const known = useKnownEmoji(open);
  const shownRecent = known === null ? [] : recent.filter((emoji) => known.has(emoji));

  const pick = (emoji: string) => {
    setOpen(false);
    setSearch("");
    onPick(emoji);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setSearch("");
        }
      }}
    >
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
        className="h-[360px] w-[316px] overflow-hidden p-0"
      >
        {open ? (
          <EmojiPicker
            columns={9}
            resolveEmojiData={resolveEmojiData}
            onEmojiSelect={({ emoji }) => pick(emoji)}
            className="h-full w-full"
          >
            <EmojiPickerSearch
              aria-label="Search emoji"
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search === "" && shownRecent.length > 0 ? (
              <div className="border-b px-1 pb-1">
                <p className="px-2 pt-2.5 pb-1.5 text-xs/4 font-medium text-muted-foreground">
                  Recently used
                </p>
                <div role="group" aria-label="Recently used" className="flex flex-wrap">
                  {shownRecent.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      aria-label={emoji}
                      className="flex size-8 items-center justify-center rounded-[6px] text-lg hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => pick(emoji)}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <EmojiPickerContent />
            <EmojiPickerFooter />
          </EmojiPicker>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

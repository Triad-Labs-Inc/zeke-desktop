import type { EmojiChoices } from "../lib/emojiSuggestions.ts";
import { CustomEmojiImage } from "./custom-emoji.tsx";
import { TriggerMenuItem } from "./ui/trigger-menu.tsx";

/**
 * The emoji a message box offers after `:` and two letters (the rules are
 * `lib/emojiSuggestions.ts`): the trigger menu's visible items, each its
 * image or character and `:name:`, as in the design's list. A custom
 * emoji moves unless the system reduces motion (`CustomEmojiImage`).
 * Goes in the composer's `TriggerMenuList` while the trigger is `:`.
 */
export function EmojiSuggestionItems({
  values,
  choices,
}: {
  /** The menu's visible items' values, in its order. */
  values: ReadonlyArray<unknown>;
  choices: EmojiChoices;
}) {
  return values.map((value) => {
    const choice = typeof value === "string" ? choices.byKey.get(value) : undefined;
    if (choice === undefined) {
      return null;
    }
    return (
      <TriggerMenuItem key={choice.key} value={choice.key} label={`:${choice.name}:`}>
        <span
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center text-[18px]/none"
        >
          {choice.custom === undefined ? (
            choice.character
          ) : (
            <CustomEmojiImage emoji={choice.custom} className="size-5" />
          )}
        </span>
        <span className="min-w-0 truncate font-mono">:{choice.name}:</span>
      </TriggerMenuItem>
    );
  });
}

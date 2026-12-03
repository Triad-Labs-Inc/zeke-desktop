import { type RefObject, useMemo } from "react";
import type { TriggerDefinition } from "../components/ui/trigger-menu.tsx";
import { useCustomEmojiSet } from "./customEmoji.ts";
import { useLoadedEmojiNames } from "./emojiNames.ts";
import {
  type EmojiChoices,
  emojiChoicesOf,
  emojiFilterFor,
  emojiTrigger,
} from "./emojiSuggestions.ts";

/**
 * A message box's two triggers for its one trigger menu: `@` for the
 * mention picker, and `:` for the emoji it offers (`emojiSuggestions.ts`):
 * every choice as the menu's data, narrowed by `emojiFilterFor`, which
 * reads the box (`textarea`) when asked, and picking one writes its text
 * and a space. The choices are the workspace's emoji and, once their names
 * have loaded (the box loads them on its first focus), the standard ones;
 * built when those change, never per key.
 */
export function useComposerTriggers(textarea: RefObject<HTMLTextAreaElement | null>): {
  readonly emojiChoices: EmojiChoices;
  readonly triggers: Array<TriggerDefinition<unknown>>;
} {
  const customEmoji = useCustomEmojiSet();
  const emojiNames = useLoadedEmojiNames();
  const emojiChoices = useMemo(
    () => emojiChoicesOf(customEmoji, emojiNames),
    [customEmoji, emojiNames],
  );
  const triggers = useMemo(
    (): Array<TriggerDefinition<unknown>> => [
      { char: "@", spaces: 3, maxLength: 64 },
      {
        ...emojiTrigger,
        items: emojiChoices.list.map((choice) => ({
          value: choice.key,
          label: `:${choice.name}:`,
        })),
        filter: emojiFilterFor(emojiChoices, textarea),
        insert: (item: { readonly value: unknown; readonly label: string }) => {
          const choice =
            typeof item.value === "string" ? emojiChoices.byKey.get(item.value) : undefined;
          return `${choice?.text ?? item.label} `;
        },
      },
    ],
    [emojiChoices, textarea],
  );
  return { emojiChoices, triggers };
}

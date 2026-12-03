import { type RefObject, useMemo, useState } from "react";
import type { TriggerDefinition, TriggerMenuController } from "../components/ui/trigger-menu.tsx";
import { useCustomEmojiSet } from "./customEmoji.ts";
import { loadEmojiNames, useLoadedEmojiNames } from "./emojiNames.ts";
import {
  choiceOf,
  type EmojiChoices,
  emojiChoicesOf,
  emojiFilterFor,
  emojiTrigger,
} from "./emojiSuggestions.ts";

/** What a message box's trigger menu takes from {@link useComposerTriggers}. */
export interface ComposerTriggers {
  /** The emoji `:` and two letters may offer, for the list to draw. */
  readonly emojiChoices: EmojiChoices;
  /** The menu's `triggers`. */
  readonly triggers: Array<TriggerDefinition<unknown>>;
  /** The menu's `onOpenChange`. */
  readonly onOpenChange: (open: boolean, details: { readonly trigger: string | null }) => void;
  /** The text box's `onFocus`: loads the standard emoji's names once. */
  readonly onFocus: () => void;
  /** The list's name: "Emoji" while it offers emoji, else "Mention". */
  readonly label: string;
}

/**
 * A message box's two triggers for its one trigger menu: `@` for the
 * mention picker, and `:` for the emoji it offers (`emojiSuggestions.ts`):
 * every choice as the menu's data, narrowed by `emojiFilterFor`, which
 * reads the menu's own match (`picker`) and, for code, the box's text
 * (`textarea`), when asked; picking one writes its text and a space. The
 * choices are the workspace's emoji and, once their names have loaded (on
 * the box's first focus, `onFocus`), the standard ones; built when those
 * change, never per key. `onMentionPickerOpen` runs when `@` opens it.
 */
export function useComposerTriggers({
  textarea,
  picker,
  onMentionPickerOpen,
}: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  picker: TriggerMenuController;
  onMentionPickerOpen: (() => void) | undefined;
}): ComposerTriggers {
  // Which trigger the menu opened for, for its list's name.
  const [openFor, setOpenFor] = useState<string | null>(null);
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
        filter: emojiFilterFor(
          emojiChoices,
          () => picker.getMatch(),
          () => textarea.current?.value ?? "",
        ),
        insert: (item) => `${choiceOf(emojiChoices, item.value)?.text ?? item.label} `,
      },
    ],
    [emojiChoices, picker, textarea],
  );
  return {
    emojiChoices,
    triggers,
    onOpenChange: (open, details) => {
      setOpenFor(open ? details.trigger : null);
      if (open && details.trigger === "@") {
        onMentionPickerOpen?.();
      }
    },
    onFocus: () => {
      loadEmojiNames().catch((error: unknown) => console.error("Could not load the emoji", error));
    },
    label: openFor === emojiTrigger.char ? "Emoji" : "Mention",
  };
}

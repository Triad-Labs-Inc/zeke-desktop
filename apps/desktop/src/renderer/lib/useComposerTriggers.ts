import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { ComposerMentions } from "../components/mention-picker.tsx";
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
import { writtenName } from "./mentions.ts";

/** Debounce before firing a server search for Slack-only mention candidates beyond the initial cap. */
const mentionSearchDebounceMillis = 150;

/** What a message box's trigger menu takes from {@link useComposerTriggers}. */
export interface ComposerTriggers {
  /** The emoji `:` and two letters may offer, for the list to draw. */
  readonly emojiChoices: EmojiChoices;
  /** The menu's `triggers`. */
  readonly triggers: Array<TriggerDefinition<unknown>>;
  /** The menu's `onOpenChange`. */
  readonly onOpenChange: (
    open: boolean,
    details: { readonly trigger: string | null; readonly reason?: string },
  ) => void;
  /** The menu's `onQueryChange`, triggering scoped Slack search when more people exist on the server. */
  readonly onQueryChange: (query: string, details: { readonly trigger: string }) => void;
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
  mentions,
}: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  picker: TriggerMenuController;
  mentions: ComposerMentions;
}): ComposerTriggers {
  const {
    candidates: mentionCandidates,
    onPickerOpen: onMentionPickerOpen,
    onSearchSlackPeople,
  } = mentions;
  // Which trigger the menu opened for, for its list's name.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSearchHandler = useRef<((query: string) => Promise<void>) | undefined>(undefined);
  const searchedQueries = useRef(new Set<string>());
  const pendingReopen = useRef(false);

  useEffect(
    () => () => {
      if (searchTimer.current !== null) {
        clearTimeout(searchTimer.current);
        searchTimer.current = null;
      }
      pendingReopen.current = false;
    },
    [],
  );

  // If typing `@query` temporarily closed the popup before a server search
  // brought matching Slack-only teammates, reopen once those candidates mount.
  useEffect(() => {
    if (!pendingReopen.current) {
      return;
    }
    const match = picker.getMatch();
    if (match?.trigger !== "@" || picker.isOpen()) {
      pendingReopen.current = false;
      return;
    }
    const query = match.query.trim().toLowerCase();
    const hasMatch =
      query === "" ||
      mentionCandidates.some((candidate) =>
        writtenName(candidate.name).toLowerCase().includes(query),
      );
    if (hasMatch) {
      pendingReopen.current = false;
      picker.setOpen(true);
    }
  }, [mentionCandidates, picker]);

  const clearPendingTimer = () => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
  };

  const cancelMentionSearch = () => {
    clearPendingTimer();
    pendingReopen.current = false;
    searchedQueries.current.clear();
  };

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
        if (picker.getMatch()?.query === "") {
          searchedQueries.current.clear();
        }
        onMentionPickerOpen?.();
      } else if (
        !open &&
        (details.reason !== "input-change" || picker.getMatch()?.trigger !== "@")
      ) {
        cancelMentionSearch();
      }
    },
    onQueryChange: (query, details) => {
      if (details.trigger !== "@" || onSearchSlackPeople === undefined) {
        return;
      }
      if (lastSearchHandler.current !== onSearchSlackPeople) {
        lastSearchHandler.current = onSearchSlackPeople;
        searchedQueries.current.clear();
      }
      const trimmed = query.trim().toLowerCase();
      if (trimmed === "") {
        clearPendingTimer();
        pendingReopen.current = false;
        return;
      }
      if (searchedQueries.current.has(trimmed)) {
        clearPendingTimer();
        return;
      }
      clearPendingTimer();
      const handler = onSearchSlackPeople;
      searchTimer.current = setTimeout(() => {
        searchTimer.current = null;
        if (picker.getMatch()?.trigger !== "@") {
          return;
        }
        searchedQueries.current.add(trimmed);
        pendingReopen.current = true;
        void handler(trimmed);
      }, mentionSearchDebounceMillis);
    },
    onFocus: () => {
      loadEmojiNames().catch((error: unknown) => console.error("Could not load the emoji", error));
    },
    label: openFor === emojiTrigger.char ? "Emoji" : "Mention",
  };
}

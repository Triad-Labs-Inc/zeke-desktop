import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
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
import {
  type MentionChoices,
  mentionChoicesOf,
  mentionTriggersOf,
  offeredMentions,
} from "./mentionOffers.ts";
import type { MentionCandidate } from "./mentions.ts";

/** Debounce before firing a server search for Slack-only mention candidates beyond the initial cap. */
const mentionSearchDebounceMillis = 150;

/** What a message box's trigger menu takes from {@link useComposerTriggers}. */
export interface ComposerTriggers {
  /** The people and broadcasts `@` may offer, for the list to draw. */
  readonly mentionChoices: MentionChoices;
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
  /** The menu's `onSelect`: hands a person picked after `@` to `onPick`, before their name is written. */
  readonly onSelect: (
    value: unknown,
    details: { readonly trigger: string; readonly match: { readonly start: number } },
  ) => void;
  /** The text box's `onFocus`: loads the standard emoji's names once. */
  readonly onFocus: () => void;
  /** The list's name: "Emoji" while it offers emoji, else "Mention". */
  readonly label: string;
}

/**
 * The person the arrow keys are on in the open picker, if any: what the menu
 * tells a screen reader, still that of the list on screen when it is asked
 * before the list draws again. The first row, highlighted until an arrow key
 * is pressed, is nobody's choice yet.
 */
const highlightedPersonIn = (textarea: HTMLTextAreaElement | null): string | undefined => {
  const row = textarea?.getAttribute("aria-activedescendant");
  return row == null ? undefined : document.getElementById(row)?.dataset["mentionId"];
};

/**
 * A message box's two triggers for its one trigger menu: `@` for the
 * people the mention picker offers (`mentionOffers.ts`), and `:` for the
 * emoji it offers (`emojiSuggestions.ts`):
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
  onPick,
}: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  picker: TriggerMenuController;
  mentions: ComposerMentions;
  /** `at`: where in the text the name is about to be written (its `@`). */
  onPick: (candidate: MentionCandidate, at: number) => void;
}): ComposerTriggers {
  const {
    candidates,
    inChannel,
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

  // In a store the triggers read (`mentionTriggersOf`) and the list is drawn
  // from, so what shows and what Enter takes are always the same people.
  const newestChoices = useMemo(
    () => mentionChoicesOf(candidates, inChannel),
    [candidates, inChannel],
  );
  const [choicesStore] = useState(() => createStore<MentionChoices>(() => newestChoices));
  useLayoutEffect(() => {
    if (choicesStore.getState() !== newestChoices) {
      const highlighted = highlightedPersonIn(textarea.current);
      choicesStore.setState(
        highlighted === undefined ? newestChoices : { ...newestChoices, highlighted },
        true,
      );
    }
  }, [choicesStore, newestChoices, textarea]);
  const mentionChoices = useStore(choicesStore);
  // Typing and closing take the arrow keys off whoever they were on.
  const forgetHighlighted = () => {
    const { highlighted, ...choices } = choicesStore.getState();
    if (highlighted !== undefined) {
      choicesStore.setState(choices, true);
    }
  };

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
    if (offeredMentions(mentionChoices, match.query).items.length > 0) {
      pendingReopen.current = false;
      picker.setOpen(true);
    }
  }, [mentionChoices, picker]);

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
      ...mentionTriggersOf(choicesStore.getState),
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
    [choicesStore, emojiChoices, picker, textarea],
  );
  return {
    mentionChoices,
    emojiChoices,
    triggers,
    onOpenChange: (open, details) => {
      setOpenFor(open ? details.trigger : null);
      if (!open) {
        forgetHighlighted();
      }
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
      forgetHighlighted();
      if (details.trigger !== "@") {
        return;
      }
      // Nobody to offer, so the picker will not open, which would load them.
      // A bare `@` always opens it, if only for a moment.
      if (
        query !== "" &&
        !picker.isOpen() &&
        offeredMentions(mentionChoices, query).items.length === 0
      ) {
        onMentionPickerOpen?.();
      }
      if (onSearchSlackPeople === undefined) {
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
    onSelect: (value, { trigger, match }) => {
      const person =
        trigger === "@" && typeof value === "string"
          ? choicesStore.getState().byId.get(value)
          : undefined;
      if (person !== undefined) {
        onPick(person, match.start);
      }
    },
    onFocus: () => {
      loadEmojiNames().catch((error: unknown) => console.error("Could not load the emoji", error));
    },
    label: openFor === emojiTrigger.char ? "Emoji" : "Mention",
  };
}

import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TriggerDefinition, TriggerMenuController } from "../components/ui/trigger-menu.tsx";
import { createTriggerMenuController } from "../components/ui/trigger-menu.tsx";
import {
  type ComposerChip,
  type NamedPerson,
  picksAfterChange,
  pickedStillIn,
  withPickAt,
} from "./mentions.ts";
import {
  type StudioMentionBox,
  studioBoxChips,
  studioBoxOf,
  studioDraftOf,
} from "./studioMentionBox.ts";
import {
  offeredStudioMentions,
  orderedStudioMentions,
  type StudioMentionChoice,
  studioMentionChoiceOf,
  studioMentionChoicesOf,
} from "./studioMentionChoices.ts";
import { studioStore } from "./studioStore.ts";
import { type ComposerChipsControls, useComposerChips } from "./useComposerChips.ts";
import type { DraftStore } from "./useMessageEditing.ts";
import { usePickHistory } from "./usePickHistory.ts";
import { useTextEdits } from "./useTextEdits.ts";

export interface StudioMentions {
  /** What the message box shows for the draft. */
  readonly text: string;
  readonly changeText: (text: string) => void;
  readonly chips: ReadonlyArray<ComposerChip>;
  /** The chips' keys and clipboard. */
  readonly controls: ComposerChipsControls;
  readonly menu: TriggerMenuController;
  readonly triggers: Array<TriggerDefinition<unknown>>;
  /** For the box's focus: reads what the list can offer and the window doesn't hold yet. */
  readonly readSettled: () => void;
  /** For the menu's `onSelect`, which comes before the name is written over the `@`. */
  readonly onSelect: (
    value: unknown,
    details: { readonly match: { readonly start: number } },
  ) => void;
}

type MentionItem = { readonly value: string; readonly label: string };

const itemOf = ({ key, name }: StudioMentionChoice): MentionItem => ({ value: key, label: name });

/** Everything `@` can name now, in its order: the same while nothing changed. */
let latest: {
  readonly choices: ReadonlyArray<StudioMentionChoice>;
  readonly openId: string | null;
  readonly ordered: ReadonlyArray<StudioMentionChoice>;
  readonly items: Array<MentionItem>;
} | null = null;
const mentionsNow = () => {
  const state = studioStore.getState();
  const choices = studioMentionChoicesOf(state);
  const openId = state.activeView === "chats" ? state.selectedChatId : null;
  if (latest?.choices !== choices || latest.openId !== openId) {
    const open =
      openId === null
        ? undefined
        : (state.chats.find(({ chat }) => chat.chatId === openId)?.chat ??
          state.chatPages[openId]?.chat);
    const ordered = orderedStudioMentions(choices, open ?? null);
    latest = { choices, openId, ordered, items: ordered.map(itemOf) };
  }
  return latest;
};

/**
 * The menu's triggers. It gets its choices as data, never from a function: it
 * waits for one, and meanwhile takes Enter for a choice of the text before.
 *
 * The menu keeps the data's order, and offers it whole while nothing is typed, so a bare `@` is a trigger of
 * its own, with only what it offers. The items are getters, read when the menu
 * opens and not each time a thread changes. `isInChip` says whether the `@` at a
 * place starts a mention that is there already, which is no query.
 */
const makeTriggers = (
  matchStart: () => number | undefined,
  isInChip: (at: number) => boolean,
): Array<TriggerDefinition<unknown>> => {
  let bare: Array<MentionItem> = [];
  let lastQuery: string | undefined;
  let lastStart: number | undefined;
  let lastOrdered: ReadonlyArray<StudioMentionChoice> | undefined;
  let offered: ReadonlySet<unknown> = new Set();
  return [
    {
      char: "@",
      maxLength: 0,
      get items() {
        const items = offeredStudioMentions(mentionsNow().ordered, "").map(itemOf);
        const isSame =
          bare.length === items.length &&
          bare.every(({ value }, index) => value === items[index]?.value);
        if (!isSame) bare = items;
        return bare;
      },
    },
    {
      char: "@",
      spaces: 5,
      maxLength: 64,
      pattern: /[^\s@]/u,
      get items() {
        return mentionsNow().items;
      },
      // Asked for every item at each key: the search runs once for them all.
      filter: ({ value }, query) => {
        const start = matchStart();
        const { ordered } = mentionsNow();
        if (query !== lastQuery || start !== lastStart || ordered !== lastOrdered) {
          lastQuery = query;
          lastStart = start;
          lastOrdered = ordered;
          const found =
            start === undefined || isInChip(start) ? [] : offeredStudioMentions(ordered, query);
          offered = new Set(found.map(({ key }) => key));
        }
        return offered.has(value);
      },
    },
  ];
};

const useMentionTriggers = (
  menu: TriggerMenuController,
  textarea: RefObject<HTMLTextAreaElement | null>,
  box: RefObject<StudioMentionBox>,
): Array<TriggerDefinition<unknown>> =>
  useMemo(
    () =>
      makeTriggers(
        () => menu.getMatch()?.start,
        (at) =>
          // The menu asks before the box has the new text, so by the text area's own.
          studioBoxChips(textarea.current?.value ?? "", box.current.picked).some(
            ({ start }) => start === at,
          ),
      ),
    [menu, textarea, box],
  );

/**
 * `@` in Studio's message box: which threads and projects it offers, and the
 * draft with what was picked in it. The list, its keys, the chips, undo and the
 * clipboard are those of the team's message box; only what is offered and how a
 * draft is saved are Studio's (`studioMentionChoices.ts`, `studioMentionBox.ts`).
 */
export function useStudioMentions({
  textarea,
  draftKey,
  draft,
  setDraft,
  isComposing,
}: {
  readonly textarea: RefObject<HTMLTextAreaElement | null>;
  readonly draftKey: string;
  readonly draft: string;
  readonly setDraft: (draft: string) => void;
  readonly isComposing: () => boolean;
}): StudioMentions {
  const [menu] = useState(createTriggerMenuController);
  // Kept here beside the draft: a pick whose name is about to be written, or that a letter
  // touches for now, is in no draft. Coming back to a thread reads its draft anew.
  const [kept, setKept] = useState(() => ({ draftKey, box: studioBoxOf(draft) }));
  let { box } = kept;
  if (kept.draftKey !== draftKey || box.draft !== draft) {
    box = studioBoxOf(draft);
    setKept({ draftKey, box });
  }
  const { text, picked } = box;
  // Picking and writing the name come one right after the other, before the next render.
  const boxNow = useRef(box);
  useLayoutEffect(() => {
    boxNow.current = box;
  }, [box]);
  const keep = (next: Partial<StudioMentionBox>) => {
    boxNow.current = { ...boxNow.current, ...next };
    setKept({ draftKey, box: boxNow.current });
  };

  const drafts: DraftStore = {
    draftOf: () => boxNow.current.text,
    pickedOf: () => boxNow.current.picked,
    setDraft: (_key, next) => keep({ text: next }),
    setPicked: (_key, next) => keep({ picked: next }),
  };
  const history = usePickHistory(textarea, drafts, draftKey);
  const save = (nextText: string, picks: ReadonlyArray<NamedPerson>) => {
    history.setPicks(nextText, picks);
    const next = studioDraftOf(nextText, picks);
    keep({ draft: next, text: nextText });
    setDraft(next);
  };
  const changeText = (next: string) => {
    const { text: before, picked: pickedBefore } = boxNow.current;
    const picks = history.picksFor(before, next, () =>
      picksAfterChange(
        before,
        next,
        pickedBefore,
        textarea.current?.value === next ? textarea.current.selectionEnd : undefined,
      ),
    );
    save(next, pickedStillIn(next, picks));
  };
  const edits = useTextEdits(textarea, changeText, isComposing);

  const chips = useMemo(() => studioBoxChips(text, picked), [text, picked]);
  const controls = useComposerChips({
    textarea,
    edits,
    chips,
    // Only a paste asks for them, and there may be thousands.
    get candidates() {
      return studioMentionChoicesOf(studioStore.getState()).map(({ key, name }) => ({
        userId: key,
        name,
      }));
    },
    pickedOf: () => boxNow.current.picked,
    setPicked: (picks) => save(boxNow.current.text, picks),
    isComposing,
    isPickerOpen: () => menu.isOpen(),
  });

  const triggers = useMentionTriggers(menu, textarea, boxNow);

  /** Settled threads come later than the rest, and join a list that is open by then. */
  const readSettled = () => {
    const { settledChats, archivedChatCount, snapshotLoaded, actions } = studioStore.getState();
    if (!snapshotLoaded || (settledChats?.length ?? 0) === archivedChatCount) return;
    void actions.refreshSettled().then(() => {
      const query = menu.getMatch()?.query ?? "";
      // Whoever moves through the list keeps the one they are at.
      const isMoving = textarea.current?.hasAttribute("aria-activedescendant") === true;
      if (
        query !== "" &&
        !isMoving &&
        offeredStudioMentions(mentionsNow().ordered, query).some(({ isSettled }) => isSettled)
      ) {
        // It takes its items only when it opens.
        menu.close();
        menu.setOpen(true);
      }
    });
  };

  return {
    text,
    changeText,
    chips,
    controls,
    menu,
    triggers,
    readSettled,
    onSelect: (value, { match }) => {
      const choice = studioMentionChoiceOf(studioStore.getState(), value);
      if (choice === undefined) return;
      const { text: before, picked: pickedBefore } = boxNow.current;
      const person = { userId: choice.key, name: choice.name };
      keep({ picked: withPickAt(before, match.start, pickedBefore, person) });
    },
  };
}

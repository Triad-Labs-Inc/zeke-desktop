import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { TriggerDefinition, TriggerMenuController } from "../components/ui/trigger-menu.tsx";
import { createTriggerMenuController } from "../components/ui/trigger-menu.tsx";
import { type ComposerChip, type NamedPerson, pickedStillIn } from "./mentions.ts";
import {
  type StudioMentionBox,
  studioBoxChips,
  studioBoxOf,
  studioDraftAround,
  studioDraftOf,
  studioPicksAfterChange,
  withStudioPickAt,
} from "./studioMentionBox.ts";
import {
  maxStudioMentionsOffered,
  offeredStudioMentions,
  type StudioMentionChoice,
  studioMentionChoiceOf,
  studioMentionChoicesOf,
} from "./studioMentionChoices.ts";
import { studioPlaces } from "./studioPlaces.ts";
import { studioStore } from "./studioStore.ts";
import { type ComposerChipsControls, useComposerChips } from "./useComposerChips.ts";
import type { DraftStore } from "./useMessageEditing.ts";
import { usePickHistory } from "./usePickHistory.ts";
import { useTextEdits } from "./useTextEdits.ts";

export interface StudioMentions {
  /** What the message box shows for the draft. */
  readonly text: string;
  readonly changeText: (text: string) => void;
  /** The draft before and after what is selected in the box, for something put in its place. */
  readonly draftAround: () => readonly [string, string];
  readonly chips: ReadonlyArray<ComposerChip>;
  /** The chips' keys and clipboard. */
  readonly controls: ComposerChipsControls;
  readonly menu: TriggerMenuController;
  readonly triggers: Array<TriggerDefinition<unknown>>;
  /** What the list's rows hold. A store, so the list is drawn again whenever they do. */
  readonly held: StoreApi<ReadonlyArray<StudioMentionChoice>>;
  /**
   * For the box's focus: reads what `@` offers and the window doesn't hold yet, which are the
   * settled threads, and people it could not read before.
   */
  readonly readMissing: () => void;
  /** For the menu's `onOpenChange`: `@` can be typed long after the box got the focus. */
  readonly onOpenChange: (open: boolean) => void;
  /** For the menu's `onSelect`, which comes before the name is written over the `@`. */
  readonly onSelect: (
    value: unknown,
    details: { readonly match: { readonly start: number } },
  ) => void;
}

const choicesNow = () => {
  const { chats, settledChats, projects } = studioStore.getState();
  return { chats, settledChats, projects, places: studioPlaces.getState().places };
};

const offeredNow = (query: string): ReadonlyArray<StudioMentionChoice> => {
  const state = studioStore.getState();
  const openId = state.activeView === "chats" ? state.selectedChatId : null;
  const open =
    openId === null
      ? undefined
      : (state.chats.find(({ chat }) => chat.chatId === openId)?.chat ??
        state.chatPages[openId]?.chat);
  return offeredStudioMentions(studioMentionChoicesOf(choicesNow()), query, open ?? null);
};

const rows = Array.from({ length: maxStudioMentionsOffered }, (_, row) => String(row));

/** What a value of the menu's items stands for: a row, or while nothing is typed a choice's own key. */
export const studioMentionIn = (
  held: ReadonlyArray<StudioMentionChoice>,
  value: unknown,
): StudioMentionChoice | undefined =>
  held[rows.indexOf(String(value))] ?? studioMentionChoiceOf(choicesNow(), value);

/**
 * What the menu is given: rows, and at each key what each of them holds. So an open
 * list changes only as somebody types, whatever threads do meanwhile.
 *
 * - Never items from a function: the menu waits before it asks one, and meanwhile
 *   takes Enter for a choice of the text before.
 * - It shows all its items while nothing is typed, so a bare `@` is a trigger of its
 *   own with only what it offers.
 * - `isInChip` says whether the `@` at a place starts a mention that is there
 *   already, which is no query.
 */
const makeMentionList = (
  matchStart: () => number | undefined,
  isInChip: (at: number) => boolean,
): Pick<StudioMentions, "triggers" | "held"> => {
  const held = createStore<ReadonlyArray<StudioMentionChoice>>(() => []);
  const insert = ({ value }: { readonly value: unknown }) =>
    `@${studioMentionIn(held.getState(), value)?.name ?? ""} `;
  return {
    held,
    triggers: [
      {
        char: "@",
        maxLength: 0,
        // By their own keys: these are held by the menu itself.
        get items() {
          return offeredNow("").map(({ key, name }) => ({ value: key, label: name }));
        },
        insert,
      },
      {
        char: "@",
        spaces: 5,
        maxLength: 64,
        pattern: /[^\s@]/u,
        // A new array each time, or the menu keeps what it showed for the same words elsewhere.
        get items() {
          return rows.map((row) => ({ value: row, label: "" }));
        },
        filter: ({ value }, query) => {
          // Asked for each row in turn, at each key.
          if (value === rows[0]) {
            const start = matchStart();
            held.setState(start === undefined || isInChip(start) ? [] : offeredNow(query), true);
          }
          return rows.indexOf(String(value)) < held.getState().length;
        },
        insert,
      },
    ],
  };
};

const useMentionList = (
  menu: TriggerMenuController,
  textarea: RefObject<HTMLTextAreaElement | null>,
  box: RefObject<StudioMentionBox>,
) =>
  useMemo(
    () =>
      makeMentionList(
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
 * `@` in Studio's message box: what it offers, and the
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
  const change = (next: string, caret?: number) => {
    const { text: before, picked: pickedBefore } = boxNow.current;
    const picks = history.picksFor(before, next, () =>
      studioPicksAfterChange(
        before,
        next,
        pickedBefore,
        caret ?? (textarea.current?.value === next ? textarea.current.selectionEnd : undefined),
      ),
    );
    save(next, pickedStillIn(next, picks));
  };
  const changeText = (next: string) => change(next);
  const edits = useTextEdits(textarea, change, isComposing);

  const chips = useMemo(() => studioBoxChips(text, picked), [text, picked]);
  const controls = useComposerChips({
    textarea,
    edits,
    chips,
    // Only a paste asks for them, and there may be thousands.
    get candidates() {
      return studioMentionChoicesOf(choicesNow()).map(({ key, name }) => ({
        userId: key,
        name,
      }));
    },
    pickedOf: () => boxNow.current.picked,
    setPicked: (picks) => save(boxNow.current.text, picks),
    pickAt: withStudioPickAt,
    isComposing,
    isPickerOpen: () => menu.isOpen(),
  });

  const { triggers, held } = useMentionList(menu, textarea, boxNow);

  // For how many settled threads they were last read, or are being read.
  const readFor = useRef<string | null>(null);
  const readSettled = useCallback(() => {
    const { snapshotLoaded, scopeGeneration, archivedChatCount, settledChats, actions } =
      studioStore.getState();
    const key = `${scopeGeneration}:${archivedChatCount}`;
    if (!snapshotLoaded || archivedChatCount === 0 || readFor.current === key) return;
    readFor.current = key;
    void actions.refreshSettled().then(() => {
      const isRead = studioStore.getState().settledChats !== settledChats;
      // The next focus tries again.
      if (!isRead && readFor.current === key) readFor.current = null;
    });
  }, []);
  useEffect(
    () =>
      studioStore.subscribe((s, before) => {
        const isFocused = document.activeElement === textarea.current;
        if (s.archivedChatCount !== before.archivedChatCount && isFocused && !menu.isOpen()) {
          readSettled();
        }
      }),
    [textarea, menu, readSettled],
  );

  return {
    text,
    changeText,
    draftAround: () => {
      const { text: now } = boxNow.current;
      const { selectionStart = now.length, selectionEnd = now.length } = textarea.current ?? {};
      return studioDraftAround(boxNow.current, selectionStart, selectionEnd);
    },
    chips,
    controls,
    menu,
    triggers,
    held,
    readMissing: () => {
      readSettled();
      studioPlaces.getState().retryPeople?.();
    },
    onOpenChange: (isOpen) => {
      if (isOpen) studioPlaces.getState().retryPeople?.();
    },
    onSelect: (value, { match }) => {
      const choice = studioMentionIn(held.getState(), value);
      if (choice === undefined) return;
      const { text: before, picked: pickedBefore } = boxNow.current;
      const person = { userId: choice.key, name: choice.name };
      keep({ picked: withStudioPickAt(before, match.start, pickedBefore, person) });
    },
  };
}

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
  /** For the menu's `onSelect`, which comes before the name is written over the `@`. */
  readonly onSelect: (
    value: unknown,
    details: { readonly match: { readonly start: number } },
  ) => void;
}

/** The list for what was typed after `@`, read from the store when it is asked for. */
const offer = (query: string) => {
  const state = studioStore.getState();
  const open =
    state.activeView === "chats" && state.selectedChatId !== null
      ? (state.chats.find(({ chat }) => chat.chatId === state.selectedChatId)?.chat ??
        state.chatPages[state.selectedChatId]?.chat ??
        null)
      : null;
  return offeredStudioMentions(studioMentionChoicesOf(state), query, open).map(({ key, name }) => ({
    value: key,
    label: name,
  }));
};

const triggers: Array<TriggerDefinition<unknown>> = [
  {
    char: "@",
    spaces: 5,
    maxLength: 64,
    pattern: /[^\s@]/u,
    items: (query) => {
      const { settledChats, archivedChatCount, actions } = studioStore.getState();
      const hasSettled = (settledChats?.length ?? 0) === archivedChatCount;
      const reading = hasSettled ? undefined : actions.refreshSettled();
      // Settled ones are offered only for a word of their title.
      return reading === undefined || query === ""
        ? offer(query)
        : reading.then(() => offer(query));
    },
  },
];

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
  const latest = useRef(box);
  useLayoutEffect(() => {
    latest.current = box;
  }, [box]);
  const keep = (next: Partial<StudioMentionBox>) => {
    latest.current = { ...latest.current, ...next };
    setKept({ draftKey, box: latest.current });
  };

  const drafts: DraftStore = {
    draftOf: () => latest.current.text,
    pickedOf: () => latest.current.picked,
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
    const { text: before, picked: pickedBefore } = latest.current;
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
    pickedOf: () => latest.current.picked,
    setPicked: (picks) => save(latest.current.text, picks),
    isComposing,
    isPickerOpen: () => menu.isOpen(),
  });

  return {
    text,
    changeText,
    chips,
    controls,
    menu,
    triggers,
    onSelect: (value, { match }) => {
      const choice = studioMentionChoiceOf(studioStore.getState(), value);
      if (choice === undefined) return;
      const { text: before, picked: pickedBefore } = latest.current;
      const person = { userId: choice.key, name: choice.name };
      keep({ picked: withPickAt(before, match.start, pickedBefore, person) });
    },
  };
}

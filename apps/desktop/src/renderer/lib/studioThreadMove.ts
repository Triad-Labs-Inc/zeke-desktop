import type { StudioChatSummary } from "../../studioIpc.ts";
import { studioThreadTitle } from "./studioProjects.ts";
import { studioStore } from "./studioStore.ts";
import { visitStudioThread } from "./studioThreadFolds.ts";
import { studioThreadForestOf } from "./studioThreadTree.ts";

/**
 * Moving a thread, which only the person does: out of the thread it is in, or
 * under the one whose agent started it. Everything inside it goes along.
 */

export interface StudioThreadMove {
  /** The thread it goes under; `null` for a separate one. */
  readonly to: string | null;
  readonly label: string;
  readonly description: string;
}

/** Where its menu can move a thread, or `null`. Under a thread that is settled is nowhere. */
export const studioThreadMoveOf = (
  { chat, startedInChatId }: StudioChatSummary,
  chats: ReadonlyArray<StudioChatSummary>,
): StudioThreadMove | null => {
  if (chat.parentChatId !== null) {
    return {
      to: null,
      label: "Make it a separate thread",
      description: "It no longer reports back.",
    };
  }
  const starter = chats.find((summary) => summary.chat.chatId === startedInChatId);
  return starter === undefined
    ? null
    : {
        to: starter.chat.chatId,
        label: `Move under ${studioThreadTitle(starter.chat)}`,
        description: "It reports back there when it\u2019s done.",
      };
};

const doublePressMillis = 500;
let moved: { readonly chatId: string; readonly at: number } | null = null;

/** Whether a press on a thread's Stop is the second of two on the Move whose place it took. */
export const isRightAfterStudioMove = (chatId: string): boolean =>
  moved?.chatId === chatId && Date.now() - moved.at < doublePressMillis;

export const moveStudioThread = async (chatId: string, to: string | null): Promise<void> => {
  moved = { chatId, at: Date.now() };
  await studioStore.getState().actions.moveThread(chatId, to);
  // So that it is seen where it went, unless the person folded that themselves.
  const mainId = studioThreadForestOf(studioStore.getState()).places.get(chatId)?.mainId;
  if (to !== null && mainId !== undefined && mainId !== chatId) visitStudioThread(mainId);
};

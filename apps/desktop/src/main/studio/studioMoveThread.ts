import type { StudioChat, StudioScope } from "@zeke/shared";
import {
  mayStudioThreadReach,
  type StudioThreadReach,
  studioThreadReach,
} from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import type { StudioAnswer } from "../../studioIpc.ts";
import {
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
  type ThreadInMove,
  type ThreadMove,
} from "./store/StudioStore.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";

/**
 * Moves a thread, with everything inside it, out to the top or under another one.
 * Only the person does: no agent has a tool for it, as it changes which Stop and
 * which limits hold a thread, and who hears of its work.
 *
 * A thread may do no more than the one above it, so one that may, or that holds one that
 * may, is refused rather than narrowed: it could be at work, and the person would lose
 * access they gave it without being told.
 */

export interface MoveThreadDeps {
  readonly store: StudioStoreService;
  readonly mailbox: Pick<StudioMailboxService, "threadMoved">;
  readonly isChatDeleting: (scope: StudioScope, chatId: string) => boolean;
  /** Shows the threads where they are now, in every open view. */
  readonly showMoved: (
    scope: StudioScope,
    chatIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, StudioStoreError>;
}

const titleOf = (chat: StudioChat): string => cleanThreadLabel(chat.title, "Untitled thread");
const refuse = (message: string): StudioAnswer<never> => ({
  ok: false,
  error: "invalid_state",
  message,
});

/** What each run of a thread now or next may do. One that never ran does what the person picks. */
const reachesOf = ({ chat, unfinished }: ThreadInMove): ReadonlyArray<StudioThreadReach> => [
  studioThreadReach(chat.access, chat.lastTarget?.options.permissionMode ?? "supervised"),
  // A run at work or in the queue keeps its own access, whatever was chosen since.
  ...unfinished.map((target) => studioThreadReach(chat.access, target.options.permissionMode)),
];

/** Why a thread can't go under another, or `null`. */
const whyNot = ({ threads, parent }: ThreadMove): string | null => {
  const [moved] = threads;
  if (moved === undefined) return null;
  const settled = [moved.chat, parent.chat].find(({ status }) => status !== "active");
  if (settled !== undefined) return `“${titleOf(settled)}” is settled. Reopen it first.`;
  const above = reachesOf(parent);
  const wide = threads.find((thread) =>
    reachesOf(thread).some((reach) => !above.every((each) => mayStudioThreadReach(each, reach))),
  );
  if (wide === undefined) return null;
  const [title, target] = [titleOf(moved.chat), titleOf(parent.chat)];
  return wide === moved
    ? `“${title}” has more access than “${target}”, so it can’t go under it. Give it less access first.`
    : `“${titleOf(wide.chat)}”, inside “${title}”, has more access than “${target}”, so “${title}” can’t go under it. Give “${titleOf(wide.chat)}” less access first.`;
};

export const makeMoveThread = ({ store, mailbox, isChatDeleting, showMoved }: MoveThreadDeps) => {
  const findThread = (scope: StudioScope, chatId: string) =>
    Effect.gen(function* () {
      const chat = yield* store.getChat(scope, chatId);
      return chat === undefined || chat.deletedAt !== null || isChatDeleting(scope, chatId)
        ? yield* new StudioNotFoundError({ entity: "chat", id: chatId })
        : chat;
    });

  return (
    scope: StudioScope,
    chatId: string,
    parentChatId: string | null,
  ): Effect.Effect<StudioAnswer<{ readonly moved: boolean }>, StudioStoreError> =>
    Effect.gen(function* () {
      const chat = yield* findThread(scope, chatId);
      if (parentChatId !== null) yield* findThread(scope, parentChatId);
      if (chat.parentChatId === parentChatId) return { ok: true, data: { moved: false } } as const;
      const moved = yield* store.reparentChat(scope, chatId, parentChatId, whyNot);
      if (moved.refused !== undefined) return refuse(moved.refused);
      yield* showMoved(
        scope,
        [moved.chat, ...moved.descendants].map((each) => each.chatId),
      );
      yield* mailbox.threadMoved(scope, chatId, chat.parentChatId, moved);
      return { ok: true, data: { moved: true } } as const;
      // Once it moved, whoever hears of it now must.
    }).pipe(Effect.uninterruptible);
};

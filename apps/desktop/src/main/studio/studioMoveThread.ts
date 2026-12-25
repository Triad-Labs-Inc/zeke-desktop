import {
  isTerminalRunStatus,
  type StudioChat,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { mayStudioThreadReach, studioThreadReach } from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import type { StudioAnswer } from "../../studioIpc.ts";
import {
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";

/**
 * Moves a thread, with everything inside it, out to the top or under another one.
 * Only the person does: no agent has a tool for it, as it changes which Stop and
 * which limits hold a thread, and who hears of its work.
 *
 * A thread may do no more than the one above it, so one that may is refused rather
 * than narrowed: it could be at work, or hold threads as wide as itself, and the
 * person would lose access they gave it without being told.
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

/** Why a thread can't go under another, or `null`. */
const whyNot = (
  chat: StudioChat,
  runs: ReadonlyArray<StudioRun>,
  parent: StudioChat,
): string | null => {
  const settled = [chat, parent].find(({ status }) => status !== "active");
  if (settled !== undefined) return `“${titleOf(settled)}” is settled. Reopen it first.`;
  // A run at work or in the queue keeps its own access, whatever was chosen since.
  const targets = [
    chat.lastTarget,
    ...runs.filter(({ status }) => !isTerminalRunStatus(status)).map(({ target }) => target),
  ];
  const reach = studioThreadReach(
    parent.access,
    parent.lastTarget?.options.permissionMode ?? "supervised",
  );
  // One that never ran has no target, and does what the person picks for it.
  return targets.every(
    (target) =>
      target === null ||
      mayStudioThreadReach(reach, studioThreadReach(chat.access, target.options.permissionMode)),
  )
    ? null
    : `“${titleOf(chat)}” has more access than “${titleOf(parent)}”, so it can’t go under it. Give it less access first.`;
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
      if (parentChatId !== null) {
        const parent = yield* findThread(scope, parentChatId);
        const reason = whyNot(chat, yield* store.listRuns(scope, chatId), parent);
        if (reason !== null) return refuse(reason);
      }
      if (chat.parentChatId === parentChatId) return { ok: true, data: { moved: false } } as const;
      const moved = yield* store.reparentChat(scope, chatId, parentChatId);
      yield* showMoved(
        scope,
        [moved.chat, ...moved.descendants].map((each) => each.chatId),
      );
      yield* mailbox.threadMoved(scope, chatId, chat.parentChatId, moved);
      return { ok: true, data: { moved: true } } as const;
      // Once it moved, whoever hears of it now must.
    }).pipe(Effect.uninterruptible);
};

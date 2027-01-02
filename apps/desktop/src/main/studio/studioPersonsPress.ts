import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type { StudioAnswer } from "../../studioIpc.ts";
import {
  StudioInvalidTransitionError,
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";

/**
 * What the buttons on a card have in common that shows the person what an agent wants to do in
 * the workspace (`studioWorkspaceSending.ts`, `studioSpaceEditing.ts`). The server is asked with
 * nothing locked, so what a press reads or writes happens under the scope's lock, once the scope
 * is known to be open and the card still to wait.
 */

export const keyOf = ({ accountId, workspaceId }: StudioScope, id: string) =>
  `${accountId}:${workspaceId}:${id}`;

/** Its thread was deleted, or it was settled or closed before. */
export const isOver = (
  error: StudioStoreError,
): error is StudioInvalidTransitionError | StudioNotFoundError =>
  error instanceof StudioInvalidTransitionError || error instanceof StudioNotFoundError;

export const fail = (
  error: "not_found" | "invalid_state" | "invalid_request" | "not_signed_in" | "outcome_unknown",
  message: string,
): StudioAnswer<never> => ({ ok: false, error, message });

export interface PersonsPressDeps {
  readonly store: Pick<StudioStoreService, "getChat">;
  readonly withScopeLock: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly isScopeOpen: (scope: StudioScope) => boolean;
  readonly isChatDeleting: (scope: StudioScope, chatId: string) => boolean;
}

/** What a card shows, as it is saved. */
interface Asked {
  readonly chatId: string;
  readonly status: string;
  readonly isAsked: boolean;
  /** Whether the person can still answer it. */
  readonly isOpen: boolean;
}

export const makePersonsPress = <Saved extends Asked>(
  deps: PersonsPressDeps,
  read: (scope: StudioScope, id: string) => Effect.Effect<Saved | undefined, StudioStoreError>,
  words: { readonly gone: string; readonly closed: string; readonly beingDone: string },
) => {
  const gone = fail("not_found", words.gone);
  const closed = fail("invalid_state", words.closed);
  const beingAnswered = new Set<string>();

  /** Does `work` under the scope's lock, or nothing (`undefined`) once the scope was closed. */
  const whileOpen = <A, E>(
    scope: StudioScope,
    work: Effect.Effect<A, E>,
  ): Effect.Effect<A | undefined, E> =>
    deps.withScopeLock(
      Effect.suspend((): Effect.Effect<A | undefined, E> =>
        deps.isScopeOpen(scope) ? work : Effect.undefined,
      ),
    );

  /** One that the person can still answer, or why not. */
  const findWaiting = (scope: StudioScope, id: string) =>
    Effect.gen(function* () {
      const saved = yield* read(scope, id);
      const chat = saved === undefined ? undefined : yield* deps.store.getChat(scope, saved.chatId);
      if (
        saved === undefined ||
        !saved.isAsked ||
        chat === undefined ||
        chat.deletedAt !== null ||
        deps.isChatDeleting(scope, chat.chatId)
      ) {
        return gone;
      }
      if (saved.status !== "waiting") {
        return fail("invalid_state", "You already decided this one.");
      }
      if (!saved.isOpen) return closed;
      if (chat.status !== "active") {
        return fail("invalid_state", "This thread is settled. Reopen it to answer.");
      }
      return { ok: true as const, data: saved };
    });

  /**
   * What the person pressed. One press at a time, and it reads what it is about only once it is
   * that one, or it would not know of a try before it. `work` holds no lock.
   */
  const press = <Answer>(
    scope: StudioScope,
    id: string,
    work: (waiting: Saved) => Effect.Effect<StudioAnswer<Answer>, StudioStoreError>,
  ): Effect.Effect<StudioAnswer<Answer>, StudioStoreError> =>
    Effect.suspend(() => {
      const key = keyOf(scope, id);
      if (beingAnswered.has(key)) return Effect.succeed(fail("invalid_state", words.beingDone));
      beingAnswered.add(key);
      return Effect.gen(function* () {
        const waiting = yield* whileOpen(scope, findWaiting(scope, id));
        if (waiting === undefined) return gone;
        return waiting.ok ? yield* work(waiting.data) : waiting;
      }).pipe(Effect.ensuring(Effect.sync(() => beingAnswered.delete(key))));
    });

  return { whileOpen, findWaiting, press, gone, closed };
};

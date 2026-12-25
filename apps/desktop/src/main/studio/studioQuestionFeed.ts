import type { StudioScope } from "@zeke/shared";
import { Effect, Semaphore } from "effect";
import type { StudioPatch } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Keeps the window's open questions as the store has them. A question opens,
 * moves from a thread to the person, and closes in many places, most of them
 * inside the transaction that ends a run. So nobody reports which: whoever may
 * have changed one calls `changed`, which compares and sends only the difference.
 */

export interface StudioQuestionFeed {
  /** Something may have opened, moved or closed a question. Cheap when nothing did. */
  readonly changed: (scope: StudioScope) => Effect.Effect<void>;
  /** Notes what the first snapshot of a scope just opened will hold. */
  readonly scopeOpened: (scope: StudioScope) => Effect.Effect<void>;
  readonly scopeClosed: (scope: StudioScope) => void;
}

interface KnownQuestion {
  readonly fromChatId: string | null;
  /** Who has it; `null` for the person. */
  readonly toChatId: string | null;
}

interface KnownScope {
  readonly questions: ReadonlyMap<string, KnownQuestion>;
  /** The versions kept for questions, with their files. One outlives its question's closing while that can be undone. */
  readonly keptVersions: ReadonlyMap<string, string>;
}

const isPersons = (known: KnownQuestion | undefined): boolean => known?.toChatId === null;

export const makeStudioQuestionFeed = (deps: {
  readonly store: Pick<
    StudioStoreService,
    "listOpenQuestions" | "listVersionsKeptForQuestions" | "getThreadQuestion"
  >;
  readonly projection: Pick<
    StudioProjection,
    "emitChatPatchesOrInvalidate" | "emitScopeInvalidated" | "emitScopePatches"
  >;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  /** No question needs a version of these files any more that one did, so it may go. */
  readonly onPicturesFreed: (
    scope: StudioScope,
    fileIds: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}): StudioQuestionFeed => {
  const { store, projection } = deps;
  const knownByScope = new Map<string, KnownScope>();
  // One comparison at a time, or two would send the same difference, or an older one last.
  const mutex = Semaphore.makeUnsafe(1);

  const read = (scope: StudioScope) =>
    Effect.gen(function* () {
      const open = yield* store.listOpenQuestions(scope);
      const now = new Map<string, KnownQuestion>(
        open.map((question) => [
          question.id,
          {
            fromChatId: question.fromChatId,
            toChatId: question.toChatId,
          },
        ]),
      );
      const keptVersions = yield* store.listVersionsKeptForQuestions(scope);
      return { open, now, keptVersions };
    });

  const locked = (scope: StudioScope, work: Effect.Effect<void, { readonly _tag: string }>) =>
    mutex.withPermits(1)(
      Effect.suspend(() => (deps.isScopeOpen(scopeKeyOf(scope)) ? work : Effect.void)).pipe(
        // The next change, or the next snapshot, puts the window right.
        Effect.catch((error) =>
          Effect.logError(`Studio could not read open questions: ${error["_tag"]}`),
        ),
      ),
    );

  return {
    changed: (scope) =>
      locked(
        scope,
        Effect.gen(function* () {
          const scopeKey = scopeKeyOf(scope);
          const known = knownByScope.get(scopeKey);
          const { open, now, keptVersions } = yield* read(scope);
          if (known === undefined) {
            // Nobody could read what the window was given, so it reads all of it again.
            knownByScope.set(scopeKey, { questions: now, keptVersions });
            yield* projection.emitScopeInvalidated(scope, "reconciled");
            return;
          }
          const before = known.questions;
          const opened = open.filter(
            ({ id, toChatId }) => toChatId === null && !isPersons(before.get(id)),
          );
          const closed = [...before]
            .filter(([id, question]) => isPersons(question) && !isPersons(now.get(id)))
            .map(([id]) => id);
          const patches: ReadonlyArray<StudioPatch> = [
            ...(opened.length === 0
              ? []
              : [{ kind: "questions_for_person" as const, questions: opened }]),
            ...(closed.length === 0
              ? []
              : [{ kind: "questions_closed" as const, questionIds: closed }]),
          ];
          yield* projection.emitScopePatches(scope, patches);
          const freed = [...known.keptVersions].flatMap(([versionId, fileId]) =>
            keptVersions.has(versionId) ? [] : [fileId],
          );
          yield* deps.onPicturesFreed(scope, [...new Set(freed)]);

          for (const [id, { fromChatId }] of new Map([...before, ...now])) {
            const isSame = before.has(id) && before.get(id)?.toChatId === now.get(id)?.toChatId;
            if (fromChatId === null || isSame) continue;
            const question = yield* store.getThreadQuestion(scope, id);
            // Gone with its thread.
            if (question === undefined) continue;
            yield* projection.emitChatPatchesOrInvalidate(scope, fromChatId, [
              { kind: "thread_question_changed", chatId: fromChatId, question },
            ]);
          }
          // Only now: what a failed read kept from the window is sent with the next change.
          knownByScope.set(scopeKey, { questions: now, keptVersions });
        }),
      ),

    scopeOpened: (scope) =>
      locked(
        scope,
        read(scope).pipe(
          Effect.map(
            ({ now, keptVersions }) =>
              void knownByScope.set(scopeKeyOf(scope), { questions: now, keptVersions }),
          ),
        ),
      ),

    scopeClosed: (scope) => {
      knownByScope.delete(scopeKeyOf(scope));
    },
  };
};

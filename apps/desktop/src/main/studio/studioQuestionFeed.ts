import type { StudioScope } from "@zeke/shared";
import { Effect, Semaphore } from "effect";
import type { StudioPatch } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Keeps the list of questions the person has as the store has it. A question
 * opens, moves from a thread to the person, and closes in many places, most of
 * them inside the transaction that ends a run. So nobody reports which: whoever
 * may have changed one calls `changed`, which compares and sends only the
 * difference. The thread that asked is told by the projection
 * (`sendChangedQuestions`), from what the database itself noted.
 */

export interface StudioQuestionFeed {
  /** Something may have opened, moved or closed a question. Cheap when nothing did. */
  readonly changed: (scope: StudioScope) => Effect.Effect<void>;
  /** Notes what the first snapshot of a scope just opened will hold. */
  readonly scopeOpened: (scope: StudioScope) => Effect.Effect<void>;
  readonly scopeClosed: (scope: StudioScope) => void;
}

export const makeStudioQuestionFeed = (deps: {
  readonly store: Pick<StudioStoreService, "listOpenQuestionsForPerson">;
  readonly projection: Pick<
    StudioProjection,
    "emitChangedThreadMail" | "emitScopeInvalidated" | "emitScopePatches"
  >;
  readonly isScopeOpen: (scopeKey: string) => boolean;
}): StudioQuestionFeed => {
  const { store, projection } = deps;
  /** The questions the person has, by scope, as the window was last told. */
  const knownByScope = new Map<string, ReadonlySet<string>>();
  // One comparison at a time, or two would send the same difference, or an older one last.
  const mutex = Semaphore.makeUnsafe(1);

  const read = (scope: StudioScope) =>
    Effect.gen(function* () {
      const scopeKey = scopeKeyOf(scope);
      const before = knownByScope.get(scopeKey);
      const open = yield* store.listOpenQuestionsForPerson(scope);
      const now = new Set(open.map(({ id }) => id));
      knownByScope.set(scopeKey, now);
      return before === undefined
        ? undefined
        : {
            opened: open.filter(({ id }) => !before.has(id)),
            closed: [...before].filter((id) => !now.has(id)),
          };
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
          const difference = yield* read(scope);
          if (difference === undefined) {
            // Nobody could read what the window was given, so it reads all of it again.
            yield* projection.emitScopeInvalidated(scope, "reconciled");
            yield* projection.emitChangedThreadMail(scope);
            return;
          }
          const { opened, closed } = difference;
          const patches: ReadonlyArray<StudioPatch> = [
            ...(opened.length === 0
              ? []
              : [{ kind: "questions_for_person" as const, questions: opened }]),
            ...(closed.length === 0
              ? []
              : [{ kind: "questions_closed" as const, questionIds: closed }]),
          ];
          // Another question may have changed, though the person has the same ones.
          yield* patches.length === 0
            ? projection.emitChangedThreadMail(scope)
            : projection.emitScopePatches(scope, patches);
        }),
      ),

    scopeOpened: (scope) => locked(scope, read(scope).pipe(Effect.asVoid)),

    scopeClosed: (scope) => {
      knownByScope.delete(scopeKeyOf(scope));
    },
  };
};

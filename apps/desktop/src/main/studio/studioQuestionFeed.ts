import type { StudioScope, StudioThreadMessage } from "@zeke/shared";
import { Effect } from "effect";
import type { StudioPatch } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Keeps the list of questions the person has as the store has it. A question
 * opens, moves from a thread to the person, and closes in many places, most of
 * them inside the transaction that ends a run. So nobody reports which: whoever
 * may have changed one calls `changed`, which compares with what the window has
 * and sends only the difference. A window that reads everything anew, as after the
 * runner went away, has what that gave it (`given`). The thread that asked is told by the projection
 * (`sendChangedQuestions`), from what the database itself noted.
 */

export interface StudioQuestionFeed {
  /** Something may have opened, moved or closed a question. Cheap when nothing did. */
  readonly changed: (scope: StudioScope) => Effect.Effect<void>;
  /** The window was given all of these with a snapshot, and no others. */
  readonly given: (scope: StudioScope, open: ReadonlyArray<StudioThreadMessage>) => void;
  /** Notes what the first snapshot of a scope just opened will hold. */
  readonly scopeOpened: (scope: StudioScope) => Effect.Effect<void>;
  readonly scopeClosed: (scope: StudioScope) => void;
}

export const makeStudioQuestionFeed = (deps: {
  readonly store: Pick<StudioStoreService, "listOpenQuestionsForPerson">;
  readonly projection: Pick<StudioProjection, "emitScopeChanges">;
}): StudioQuestionFeed => {
  const { store, projection } = deps;
  /** The questions the person has, by scope, as the window was last told. */
  const knownByScope = new Map<string, ReadonlySet<string>>();

  const given: StudioQuestionFeed["given"] = (scope, open) => {
    knownByScope.set(scopeKeyOf(scope), new Set(open.map(({ id }) => id)));
  };

  const read = (scope: StudioScope) =>
    store.listOpenQuestionsForPerson(scope).pipe(
      // The next change, or the next snapshot, puts the window right.
      Effect.catch((error) =>
        Effect.logError(`Studio could not read open questions: ${error["_tag"]}`).pipe(
          Effect.as(undefined),
        ),
      ),
    );

  return {
    changed: (scope) =>
      projection.emitScopeChanges(
        scope,
        read(scope).pipe(
          Effect.map((open): ReadonlyArray<StudioPatch> => {
            if (open === undefined) return [];
            const before = knownByScope.get(scopeKeyOf(scope)) ?? new Set<string>();
            given(scope, open);
            const now = new Set(open.map(({ id }) => id));
            const questions = open.filter(({ id }) => !before.has(id));
            const questionIds = [...before].filter((id) => !now.has(id));
            return [
              ...(questions.length === 0
                ? []
                : [{ kind: "questions_for_person" as const, questions }]),
              ...(questionIds.length === 0
                ? []
                : [{ kind: "questions_closed" as const, questionIds }]),
            ];
          }),
        ),
      ),

    given,

    scopeOpened: (scope) => read(scope).pipe(Effect.map((open) => given(scope, open ?? []))),

    scopeClosed: (scope) => {
      knownByScope.delete(scopeKeyOf(scope));
    },
  };
};

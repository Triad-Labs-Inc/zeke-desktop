import type { StudioScope, StudioThreadMessage } from "@zeke/shared";
import type { StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Keeps the window right about what agents sent to other threads: each message
 * in the thread that sent it, and which two threads wait for the person to say
 * whether to go on. Whoever may have changed either calls `changed`.
 */

export interface StudioTalkFeed {
  /** Something became of `messages`; any that no agent sent are passed over. */
  readonly changed: (
    scope: StudioScope,
    messages: ReadonlyArray<StudioThreadMessage>,
  ) => Effect.Effect<void>;
  /** The window acted on talks that are not so any more: it is told them again, the same or not. */
  readonly tellAgain: (scope: StudioScope) => Effect.Effect<void>;
  /** The window was given these with a snapshot. */
  readonly given: (scope: StudioScope, talks: ReadonlyArray<StudioPausedTalk>) => void;
  /** Notes what the first snapshot of a scope just opened will hold. */
  readonly scopeOpened: (scope: StudioScope) => Effect.Effect<void>;
  readonly scopeClosed: (scope: StudioScope) => void;
}

const keyOf = (talks: ReadonlyArray<StudioPausedTalk>): string => JSON.stringify(talks);
const noTalks = keyOf([]);
/** Not the key of any talks, so whatever they are is told. */
const unknownTalks = "";

export const makeStudioTalkFeed = (deps: {
  readonly store: Pick<StudioStoreService, "listPausedTalks">;
  readonly projection: Pick<StudioProjection, "emitChatPatchesOrInvalidate" | "emitScopeChanges">;
  readonly isScopeOpen: (scopeKey: string) => boolean;
}): StudioTalkFeed => {
  const { store, projection } = deps;
  /** The talks that wait, by scope, as the window was last told. */
  const shownByScope = new Map<string, string>();
  const given: StudioTalkFeed["given"] = (scope, talks) => {
    shownByScope.set(scopeKeyOf(scope), keyOf(talks));
  };

  const read = (scope: StudioScope) =>
    store.listPausedTalks(scope).pipe(
      // The next change, or the next snapshot, puts the window right.
      Effect.catch((error) =>
        Effect.logError(`Studio could not read paused threads: ${error["_tag"]}`).pipe(
          Effect.as(undefined),
        ),
      ),
    );

  const feed: StudioTalkFeed = {
    changed: (scope, messages) =>
      Effect.gen(function* () {
        const scopeKey = scopeKeyOf(scope);
        if (!deps.isScopeOpen(scopeKey)) return;
        for (const message of messages) {
          const { fromChatId, kind } = message;
          if (fromChatId === null || kind !== "message") continue;
          yield* projection.emitChatPatchesOrInvalidate(scope, fromChatId, [
            { kind: "thread_message_sent", chatId: fromChatId, message },
          ]);
        }
        yield* projection.emitScopeChanges(
          scope,
          read(scope).pipe(
            Effect.map((talks) => {
              const shown = shownByScope.get(scopeKey) ?? noTalks;
              if (talks === undefined || keyOf(talks) === shown) return [];
              given(scope, talks);
              return [{ kind: "paused_talks_changed", talks }];
            }),
          ),
        );
      }),

    tellAgain: (scope) =>
      Effect.suspend(() => {
        shownByScope.set(scopeKeyOf(scope), unknownTalks);
        return feed.changed(scope, []);
      }),

    given,

    scopeOpened: (scope) => read(scope).pipe(Effect.map((talks) => given(scope, talks ?? []))),

    scopeClosed: (scope) => {
      shownByScope.delete(scopeKeyOf(scope));
    },
  };
  return feed;
};

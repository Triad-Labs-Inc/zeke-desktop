import { isDroppedMessage, messageChangesMaxLimit, NotSignedIn } from "@zeke/shared";
import { Effect, Fiber, FiberMap, Ref, Result, type Scope } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import type { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { ServerApi } from "../ServerApi.ts";
import {
  cachedChangeStep,
  cachedChannelsBehind,
  cachedPassMovedForward,
  cachedPassSpacingMillis,
  endsCachedPass,
  pageBelowRun,
  reachedBy,
} from "./changeCatchUp.ts";
import { latestChangeOf, raiseLatestChange } from "./latestKnown.ts";
import type { makeLoadFailures } from "./loadFailures.ts";
import { isOnScreen, type MessagesState } from "./messagesState.ts";

/**
 * Background passes that catch up changes to cached channels not on screen
 * (`changeCatchUp.ts`), into the cache alone. Built inside `messagesCatchUp`.
 */
export const makeMessagesCachedChanges = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly scope: Scope.Scope;
  readonly coalesced: (name: string, work: Effect.Effect<void>) => Effect.Effect<void>;
  readonly loadFailed: ReturnType<typeof makeLoadFailures>["loadFailed"];
  readonly repairAfter: ReturnType<typeof makeLoadFailures>["repairAfter"];
  readonly sendingSession: (
    accountId: string,
    byPerson: boolean,
  ) => Effect.Effect<SignedInSession | undefined>;
  readonly noteSuccess: (accountId: string, token: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const {
      state,
      cache,
      server,
      scope,
      coalesced,
      loadFailed,
      repairAfter,
      sendingSession,
      noteSuccess,
    } = deps;

    // One timer per workspace for its next pass of cached changes; a timer
    // already set is left as it is, so notices meanwhile join that pass
    // (`catchUpCachedChangesAfter`).
    const cachedPassTimers = yield* FiberMap.make<string>();
    // The last channel each workspace's pass handled, where the next starts
    // (`cachedChannelsBehind`).
    const cachedPassResume = new Map<string, string>();

    /**
     * Stops the timers of the passes of cached changes, and forgets where
     * the passes resume, of the workspaces whose key (`accountId
     * workspaceId`) `isGone` says: an account signed out or removed, a
     * workspace gone. Each fiber is taken first and interrupted by itself,
     * never by key, so a timer set again meanwhile is not hit; not waited
     * for, since this runs inside another service's change.
     */
    const stopCachedPasses = (isGone: (key: string) => boolean) =>
      Effect.gen(function* () {
        for (const key of cachedPassResume.keys()) {
          if (isGone(key)) {
            cachedPassResume.delete(key);
          }
        }
        // Taken before any is interrupted, which takes it out of the map.
        const stopping: Array<Fiber.Fiber<unknown, unknown>> = [];
        for (const [key, fiber] of cachedPassTimers) {
          if (isGone(key)) {
            stopping.push(fiber);
          }
        }
        for (const fiber of stopping) {
          yield* Effect.forkIn(Fiber.interrupt(fiber), scope);
        }
      });

    /**
     * Catches the cached run of channel `key`, not on screen, up from the
     * changes it knows (`known`) to the latest heard of, page after page,
     * into the cache alone (`cachedChangeStep`). It stops once the channel
     * comes on screen (its own catch-up takes over), without a session it
     * may use, after a failure, or after a page that took it no further.
     * Returns whether the pass may go on to the next channel: not without a
     * session, nor after a failure that `endsCachedPass`.
     */
    const catchUpCachedChannel = (key: ChannelKey, known: number): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        let from = known;
        // The pages in a row that said more follow (`maxChangeCatchUpPages`),
        // but for pages of the Slack history copy's rows below the run.
        let pagesWithMore = 0;
        // The sequences the pages so far read deleted (`Cache.saveChanges`).
        const deleted = new Set<number>();
        for (;;) {
          const current = yield* Ref.get(state);
          const step = isOnScreen(current, key)
            ? undefined
            : cachedChangeStep(from, latestChangeOf(current, key), pagesWithMore);
          if (step === undefined) {
            return true;
          }
          if (step.kind === "drop") {
            yield* cache.emptyRun(key);
            return true;
          }
          const session = yield* sendingSession(key.accountId, false);
          if (session === undefined) {
            return false;
          }
          const load = { ...key, token: session.token };
          const channelSavesBefore = yield* cache.channelSaves(key.accountId, key.workspaceId);
          const answer = yield* server
            .listMessagesChangedAfter(session.token, key.workspaceId, key.channelId, {
              changedAfter: from,
              limit: messageChangesMaxLimit,
              positions: true,
            })
            .pipe(Effect.result);
          if (Result.isFailure(answer)) {
            // Nothing of the state is this load's: only what it found gone.
            yield* loadFailed(
              "Catching up changes to a saved channel",
              load,
              channelSavesBefore,
              answer.failure,
              (unchanged) => [undefined, unchanged] as const,
            );
            // `loadFailed` repairs only what a late answer found gone.
            if (answer.failure instanceof NotSignedIn) {
              yield* repairAfter(key, session.token, answer.failure);
            }
            return !endsCachedPass(answer.failure);
          }
          const reached = reachedBy(answer.success);
          // Read before the save, which may add the rows: the copy's rows below
          // the saved run do not count toward dropping it (`pageBelowRun`).
          const below = pageBelowRun(
            yield* cache.runSpanOf(key),
            key.channelId,
            answer.success.messages,
          );
          yield* cache.saveChanges(key, answer.success.messages, { from, reached }, deleted);
          // A page can end between a deleted reply and its parent's copy.
          for (const message of answer.success.messages) {
            if (message.channelId === key.channelId && isDroppedMessage(message)) {
              deleted.add(message.sequence);
            }
          }
          // Not told to the window: the number is not in the view.
          yield* Ref.update(state, (latest) =>
            raiseLatestChange(latest, key, answer.success.latestChange),
          );
          yield* noteSuccess(key.accountId, session.token);
          if (reached <= from) {
            return true;
          }
          if (!answer.success.hasMore) {
            pagesWithMore = 0;
          } else if (!below) {
            pagesWithMore += 1;
          }
          from = reached;
        }
      });

    /**
     * Catches up, into the cache alone, the changes of the cached channels
     * of a workspace that are not on screen (see `changeCatchUp.ts`): one
     * channel at a time, at most `maxCachedChannelsPerPass` a pass, in the
     * background, and at most one more pass asked while one runs. A pass
     * that left channels behind, that no failure ended and that moved a
     * channel forward (`cachedPassMovedForward`) starts the next
     * `cachedPassSpacingMillis` later, from after the last channel it
     * handled.
     */
    const catchUpCachedChanges = (accountId: string, workspaceId: string): Effect.Effect<void> =>
      coalesced(
        `cached changes ${accountId} ${workspaceId}`,
        Effect.gen(function* () {
          const resumeKey = `${accountId} ${workspaceId}`;
          const cached = yield* cache.changesKnownOfRuns(accountId, workspaceId);
          const behind = cachedChannelsBehind(
            yield* Ref.get(state),
            accountId,
            workspaceId,
            cached,
            cachedPassResume.get(resumeKey),
          );
          for (const { key, known } of behind.channels) {
            cachedPassResume.set(resumeKey, key.channelId);
            if (!(yield* catchUpCachedChannel(key, known))) {
              return;
            }
          }
          if (!behind.more) {
            return;
          }
          const after = yield* cache.changesKnownOfRuns(accountId, workspaceId);
          if (cachedPassMovedForward(behind.channels, after)) {
            yield* catchUpCachedChangesAfter(accountId, workspaceId, cachedPassSpacingMillis);
          }
        }),
      );

    /** Starts the workspace's pass of cached changes `millis` from now, unless one is set. */
    const catchUpCachedChangesAfter = (accountId: string, workspaceId: string, millis: number) =>
      FiberMap.run(
        cachedPassTimers,
        `${accountId} ${workspaceId}`,
        Effect.sleep(millis).pipe(Effect.andThen(catchUpCachedChanges(accountId, workspaceId))),
        { onlyIfMissing: true },
      ).pipe(Effect.asVoid);

    return {
      stopCachedPasses,
      catchUpCachedChanges,
      catchUpCachedChangesAfter,
    };
  });

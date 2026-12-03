import { NotSignedIn, type SlackReadsChecked, type UnreadView } from "@zeke/shared";
import {
  slackReadsFocusSpacingSeconds,
  slackReadsIntervalMinutes,
} from "@zeke/shared/slackReadMarks";
import { Clock, Context, Duration, Effect, Layer, Result, type Scope } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { makeCoalesced } from "../coalesced.ts";
import { RouteMissing, ServerApi, type WorkspaceCallFailure } from "../ServerApi.ts";
import { Unread } from "./Unread.ts";
import { workspaceKey } from "./unreadLists.ts";

/**
 * Reads from Slack: Slack never tells an app that someone read a channel
 * there, so the app asks. For each workspace in the rail with something
 * unread (`Unread`'s view, memory only), it asks the server
 * (`POST …/slack/account/reads`) to read the person's own cursor in Slack
 * for the linked channels that show unread for them and move their read
 * positions forward; the server picks the channels, at most
 * `slackReadsPerRun`, makes every Slack call with the stored token, and
 * tells the person's apps `ChannelRead` for each move. It asks:
 *
 * - once for each workspace when it first shows unread this run (at start,
 *   once the read state has loaded);
 * - when an app window gets focus, at most once a
 *   `slackReadsFocusSpacingSeconds` per workspace;
 * - every `slackReadsIntervalMinutes` while the app runs, under the same
 *   spacing.
 *
 * Only with a `signed-in` token, one request per workspace at a time
 * (`makeCoalesced`). Failures are quiet: no notice, a fixed log line; a
 * 401 asks `Accounts` to check the account. A server from before the
 * route (a 404 with no tag of ours, `RouteMissing`) stops the asks for the
 * rest of the run, since every account of a run is on one server; any
 * other failure waits for the next trigger. When the answer says a position moved, `Unread` asks for the
 * workspace's read state again, which covers a live connection that is
 * down.
 *
 * Nothing here logs a token or an id.
 */

/** Why an ask runs. */
export type SlackReadsTrigger = "first" | "focus" | "interval";

/** One workspace of one account. */
export interface SlackReadsTarget {
  readonly accountId: string;
  readonly workspaceId: string;
}

/**
 * The workspaces to ask about now: those of `view` with a channel unread
 * (or a mention), and for `first` only those never asked this run, for
 * `focus` and `interval` those never asked or last asked at least
 * {@link slackReadsFocusSpacingSeconds} before `nowMillis`.
 */
export const slackReadsTargets = (
  view: UnreadView,
  asked: ReadonlyMap<string, number>,
  nowMillis: number,
  trigger: SlackReadsTrigger,
): ReadonlyArray<SlackReadsTarget> =>
  view.workspaces
    .filter((workspace) => workspace.channels.length > 0)
    .filter((workspace) => {
      const last = asked.get(workspaceKey(workspace.accountId, workspace.workspaceId));
      if (last === undefined) {
        return true;
      }
      return trigger !== "first" && nowMillis - last >= slackReadsFocusSpacingSeconds * 1000;
    })
    .map(({ accountId, workspaceId }) => ({ accountId, workspaceId }));

/** What {@link makeSlackReads} needs; `SlackReads.layer` gives it the app's services. */
export interface SlackReadsDeps {
  readonly view: Effect.Effect<UnreadView>;
  /** The account's `signed-in` token, if it has one. */
  readonly tokenOf: (accountId: string) => Effect.Effect<string | undefined>;
  readonly ask: (
    token: string,
    workspaceId: string,
  ) => Effect.Effect<SlackReadsChecked, WorkspaceCallFailure | RouteMissing>;
  /** Asks for the workspace's read state again (`Unread.reloadCounts`). */
  readonly reload: (accountId: string, workspaceId: string) => Effect.Effect<void>;
  /** Asks `Accounts` to check the accounts again, after a 401. */
  readonly checkAccounts: Effect.Effect<void>;
}

/** Makes the asks; their requests run in `scope`. */
export const makeSlackReads = (deps: SlackReadsDeps) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const coalesced = yield* makeCoalesced(scope);
    /** When each workspace was last asked about, by `workspaceKey`, in milliseconds. */
    const asked = new Map<string, number>();
    /** Set once the server says it has no such route: nothing more is asked this run. */
    let stopped = false;

    const askOne = (target: SlackReadsTarget) =>
      Effect.gen(function* () {
        if (stopped) {
          return;
        }
        const token = yield* deps.tokenOf(target.accountId);
        if (token === undefined) {
          return;
        }
        const answer = yield* deps.ask(token, target.workspaceId).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          if (answer.failure instanceof RouteMissing) {
            yield* Effect.logInfo("The server does not read reads from Slack; not asked again.");
            stopped = true;
            return;
          }
          yield* Effect.logInfo(
            `Reading reads from Slack failed: ${describeFailure(answer.failure)}`,
          );
          if (answer.failure instanceof NotSignedIn) {
            yield* deps.checkAccounts;
          }
          return;
        }
        if (answer.success.moved > 0) {
          yield* deps.reload(target.accountId, target.workspaceId);
        }
      });

    /** Asks about every workspace the trigger says (`slackReadsTargets`). */
    const trigger = (why: SlackReadsTrigger): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (stopped) {
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        const targets = slackReadsTargets(yield* deps.view, asked, now, why);
        for (const target of targets) {
          const key = workspaceKey(target.accountId, target.workspaceId);
          asked.set(key, now);
          yield* coalesced(`slack reads ${key}`, askOne(target));
        }
      });

    return {
      trigger,
      /** For `index.ts`: an app window got or lost focus. */
      windowFocusChanged: (focused: boolean) => (focused ? trigger("focus") : Effect.void),
      /**
       * Starts the timer: every {@link slackReadsIntervalMinutes} it asks
       * about each workspace with unread not asked within the spacing,
       * until the scope `makeSlackReads` ran in closes.
       */
      startInterval: Effect.forkIn(
        Effect.forever(
          Effect.sleep(Duration.minutes(slackReadsIntervalMinutes)).pipe(
            Effect.andThen(trigger("interval")),
          ),
        ),
        scope,
      ).pipe(Effect.asVoid),
    };
  });

const makeSlackReadsService = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const unread = yield* Unread;
  const server = yield* ServerApi;
  const scope: Scope.Scope = yield* Effect.scope;
  const reads = yield* makeSlackReads({
    view: unread.view,
    tokenOf: (accountId) =>
      Effect.map(
        accounts.signedInSessions,
        (sessions) => sessions.find((session) => session.accountId === accountId)?.token,
      ),
    ask: (token, workspaceId) => server.readFromSlack(token, workspaceId),
    reload: (accountId, workspaceId) => unread.reloadCounts(accountId, workspaceId),
    checkAccounts: Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid),
  });
  // Runs inside `Unread`'s changes, so the work goes to its own fiber.
  yield* unread.follow(Effect.forkIn(reads.trigger("first"), scope).pipe(Effect.asVoid));
  yield* reads.startInterval;
  yield* reads.trigger("first");
  return SlackReads.of({ windowFocusChanged: reads.windowFocusChanged });
});

export class SlackReads extends Context.Service<
  SlackReads,
  {
    /**
     * For `index.ts`: whether one of the app's windows has focus, from
     * Electron's own window events; focus asks (at most once a minute per
     * workspace).
     */
    windowFocusChanged(focused: boolean): Effect.Effect<void>;
  }
>()("@zeke/desktop/SlackReads") {
  static readonly layer = Layer.effect(SlackReads, makeSlackReadsService);
}

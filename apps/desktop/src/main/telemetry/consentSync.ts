import { NotSignedIn } from "@zeke/shared";
import { undeliveredAccountIds, undeliveredChoice } from "@zeke/shared/analyticsConsent";
import { Duration, Effect, Queue, Result } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { activeAccountIdOf } from "../workspaces/workspaceLists.ts";
import { Telemetry } from "./Telemetry.ts";

/**
 * Keeps the diagnostics choice of the account in use in step with the
 * server, by the rules of `@zeke/shared/analyticsConsent`: a choice made
 * here is sent first, and otherwise the account's own is read once for each
 * session of it. A choice still to be sent for any other account signed in
 * here is sent too, and never changes which account diagnostics speak for.
 *
 * One loop does it all, one call at a time, so two choices always reach the
 * server in order. It wakes when the account in use or anyone's session
 * changes and when the person moves the switch; while any call failed, it
 * goes round again after a pause that grows. Nothing waits for it: a choice
 * already holds here when it is made.
 */

const firstPause = Duration.seconds(5);
const longestPause = Duration.minutes(10);

/** `again` after an answer, in case more changed meanwhile; `failed` for a call to make again later. */
type Outcome = "done" | "again" | "failed";

export const followAnalyticsConsent = Effect.gen(function* () {
  const telemetry = yield* Telemetry;
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const server = yield* ServerApi;
  const scope = yield* Effect.scope;

  if (!(yield* telemetry.view).available) {
    return;
  }

  /** The account in use, and the token of each account the server confirmed. */
  const current = Effect.gen(function* () {
    const accountId = activeAccountIdOf(yield* workspaces.view);
    const sessions = yield* accounts.signedInSessions;
    return {
      accountId,
      tokens: new Map(sessions.map((session) => [session.accountId, session.token])),
    };
  });

  const wake = yield* Queue.sliding<void>(1);
  const wakeUp = Effect.asVoid(Queue.offer(wake, undefined));
  let lastSeen = "";
  // Workspaces and accounts change often; only a change of who is signed in matters here.
  // Telemetry hears of it at once, not when the call in flight is over: a choice made
  // meanwhile must be the new account's.
  const wakeOnNewSession = Effect.gen(function* () {
    const { accountId, tokens } = yield* current;
    const signedIn = (yield* accounts.view).accounts
      .filter((account) => account.status !== "signed-out")
      .map((account) => account.id);
    const seen = JSON.stringify([accountId, [...tokens], signedIn]);
    if (seen !== lastSeen) {
      lastSeen = seen;
      yield* telemetry.accountsSignedIn(signedIn);
      yield* telemetry.accountActive(accountId);
      yield* wakeUp;
    }
  });

  /** The server answered for `accountId`, or could not; another may be in use by now. */
  const settled = (accountId: string) =>
    Effect.gen(function* () {
      yield* telemetry.accountActive((yield* current).accountId);
      yield* telemetry.accountSettled(accountId);
    });

  /** The token whose account's choice was read already. */
  let readWith: string | undefined;

  /** Reads an account's choice, or sends `waiting`, and logs a failure. */
  const ask = (token: string, waiting: boolean | undefined) =>
    (waiting === undefined
      ? server.analyticsPreference(token)
      : server.saveAnalyticsPreference(token, waiting)
    ).pipe(
      Effect.result,
      Effect.tap((answer) =>
        Result.isFailure(answer)
          ? Effect.logWarning(
              `Syncing the diagnostics setting failed: ${describeFailure(answer.failure)}`,
            )
          : Effect.void,
      ),
    );

  /** One step towards the server's choice and ours being the same, for the account in use. */
  const syncActive: Effect.Effect<Outcome> = Effect.gen(function* () {
    const { accountId, tokens } = yield* current;
    // An account never heard of is spoken for only after the server's answer,
    // or its failure, which leaves it off: the window holds its events until then.
    yield* telemetry.accountActive(accountId);
    const consent = yield* telemetry.consent;
    if (accountId === null || consent === undefined) {
      return "done";
    }
    const token = tokens.get(accountId);
    if (token === undefined) {
      yield* telemetry.accountSettled(accountId);
      return "done";
    }
    const waiting = undeliveredChoice(consent, accountId);
    if (waiting === undefined && readWith === token) {
      return "done";
    }
    const answer = yield* ask(token, waiting);
    if (Result.isFailure(answer)) {
      yield* settled(accountId);
      // A session that ended is `Accounts`' to deal with; a new one wakes this.
      return answer.failure instanceof NotSignedIn ? "done" : "failed";
    }
    readWith = token;
    yield* telemetry.heard(accountId, answer.success, waiting);
    yield* settled(accountId);
    return "again";
  });

  /**
   * Sends what waits for an account not in use. Who is signed in is read
   * again for each, since the call before it may have taken a while.
   */
  const deliver = (accountId: string): Effect.Effect<Outcome> =>
    Effect.gen(function* () {
      const now = yield* current;
      const token = now.tokens.get(accountId);
      const consent = yield* telemetry.consent;
      const waiting = consent === undefined ? undefined : undeliveredChoice(consent, accountId);
      // The account in use is `syncActive`'s. One without a session waits for it, which wakes this.
      if (accountId === now.accountId || token === undefined || waiting === undefined) {
        return "done";
      }
      const answer = yield* ask(token, waiting);
      if (Result.isFailure(answer)) {
        return answer.failure instanceof NotSignedIn ? "done" : "failed";
      }
      yield* telemetry.heard(accountId, answer.success, waiting);
      return "again";
    });

  /** Every account once: one whose call fails holds back no other. */
  const step: Effect.Effect<Outcome> = Effect.gen(function* () {
    const outcomes = [yield* syncActive];
    const consent = yield* telemetry.consent;
    for (const accountId of consent === undefined ? [] : undeliveredAccountIds(consent)) {
      outcomes.push(yield* deliver(accountId));
    }
    return outcomes.includes("failed") ? "failed" : outcomes.includes("again") ? "again" : "done";
  });

  const loop = Effect.gen(function* () {
    let pause = firstPause;
    for (;;) {
      const outcome = yield* step.pipe(
        // A fixed sentence, never the cause: it could hold an id or a token.
        Effect.catchCause(() =>
          Effect.logError("Syncing the diagnostics setting failed unexpectedly.").pipe(
            Effect.as("failed" as const),
          ),
        ),
      );
      if (outcome === "failed") {
        yield* Queue.take(wake).pipe(Effect.timeoutOption(pause));
        pause = Duration.min(Duration.times(pause, 2), longestPause);
        continue;
      }
      pause = firstPause;
      if (outcome === "done") {
        yield* Queue.take(wake);
      }
    }
  });

  yield* accounts.follow(wakeOnNewSession);
  yield* workspaces.follow(wakeOnNewSession);
  yield* telemetry.followChoices(wakeUp);
  yield* wakeOnNewSession;
  yield* Effect.forkIn(loop, scope);
});

import {
  claimSlackPeopleRead,
  type Database,
  type DatabaseError,
  knownSlackCompanyNames,
  listSlackReadTokens,
  pauseSlackPeopleRead,
  releaseSlackPeopleRead,
  saveSlackPeoplePage,
  type SlackPeopleLease,
  type SlackPersonInput,
  type SlackReadToken,
} from "@zeke/db";
import { Clock, Duration, Effect, Option, type Redacted, Result } from "effect";
import type { TimeoutError } from "effect/Cause";
import {
  type SlackApi,
  type SlackCallFailure,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";
import { grantsEmails } from "./slackOAuth.ts";
import { toPersonInput } from "./slackUsers.ts";

/**
 * Reads a connected workspace's people from Slack (`users.list`) into
 * `slack_people`, page by page, within a time budget. The steps and the
 * lease are `slackPeople.ts`'s in `@zeke/db`; this is the loop.
 *
 * - It calls Slack with a connected account of the workspace: whoever
 *   connected the workspace first, then the others, each call through
 *   `withToken` (the server's `withStoredToken`, as `Slack.withAccountToken`
 *   does), so a token that no longer decrypts or that Slack says is dead
 *   turns that account `revoked` and tells its room; the next account is
 *   tried. One that lacks `users:read` is skipped. With none left, the read
 *   waits for the next connect or Refresh. The accounts are read again
 *   before every page, so one whose member left or that was disconnected
 *   meanwhile is not used. A token without `users:read.email` reads no
 *   emails, and its pages keep the stored ones (`emailTold`).
 * - `users.list` is Tier 2 ("20+ per minute",
 *   https://docs.slack.dev/apis/web-api/rate-limits), so pages are
 *   {@link PeopleReadSettings.pageGap} apart, 200 people each, as its page
 *   recommends. Slack's `Retry-After` is waited out within the budget, or
 *   saved as the read's pause for the hourly sweep to go on after.
 * - Each page is saved with the next cursor in one transaction, so a read
 *   cut short (the budget, a deploy, a failure) goes on from there. A
 *   cursor Slack no longer takes (`invalid_cursor`) starts again from the
 *   first page.
 * - A person of another company gets their company's name from
 *   `team.info`, asked once per Slack team per run, and only for teams no
 *   person here has a name for yet. Whether Slack answers it for another
 *   company with a user token is not documented; a refusal leaves the name
 *   empty.
 *
 * Every failure is logged as a fixed sentence: never a token, a name, an
 * email or an id.
 */

export interface PeopleReadSettings {
  /** The pause between two pages. */
  readonly pageGap: Duration.Duration;
  /** The most people one page asks for. */
  readonly pageSize: number;
}

/** `users.list` is Tier 2: a page every 3 seconds stays under 20 a minute. */
export const defaultPeopleReadSettings: PeopleReadSettings = {
  pageGap: Duration.seconds(3),
  pageSize: 200,
};

/** The most other companies' names one page asks Slack for; the next read asks for the rest. */
const companyLookupsPerPage = 5;

/** How the read ended, for the caller to tell the workspace's room. */
export interface PeopleReadOutcome {
  /** The read went through every page: the count and the matches may have changed. */
  readonly ended: boolean;
}

const nothingDone: PeopleReadOutcome = { ended: false };

export interface PeopleReader {
  /**
   * Reads the workspace's people for at most `budget`, if its read is due
   * and free. Never fails: every failure is logged and the read stays due
   * where that makes sense.
   */
  readonly read: (
    workspaceId: string,
    budget: Duration.Duration,
  ) => Effect.Effect<PeopleReadOutcome>;
}

export const makePeopleReader = (deps: {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  /**
   * Runs `call` with a connected account's token: one that does not
   * decrypt, or that Slack says is dead, marks the account and fails with
   * `SlackTokenRevoked`.
   */
  readonly withToken: <A>(
    workspaceId: string,
    entry: SlackReadToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<A, SlackCallFailure>;
  readonly settings: PeopleReadSettings;
}): PeopleReader => {
  const { run, slackApi, settings } = deps;

  /** Gives the lease back, as well as it can: an expired lease frees the read anyway. */
  const release = (lease: SlackPeopleLease, stillDue: boolean) =>
    run(releaseSlackPeopleRead({ lease, stillDue })).pipe(Effect.ignore);

  /** Fills in other companies' names: from our rows, else `team.info`, a few teams a page. */
  const withCompanies = (
    lease: SlackPeopleLease,
    entry: SlackReadToken,
    people: ReadonlyArray<SlackPersonInput>,
    asked: Map<string, string | null>,
  ) =>
    Effect.gen(function* () {
      const teamIds = [
        ...new Set(
          people.flatMap((person) =>
            person.isExternal && person.slackTeamId !== null ? [person.slackTeamId] : [],
          ),
        ),
      ];
      if (teamIds.length === 0) {
        return people;
      }
      const known = yield* run(knownSlackCompanyNames({ workspaceId: lease.workspaceId, teamIds }));
      let lookups = 0;
      for (const teamId of teamIds) {
        if (known.has(teamId) || asked.has(teamId) || lookups >= companyLookupsPerPage) {
          continue;
        }
        lookups += 1;
        const name = yield* deps
          .withToken(lease.workspaceId, entry, (token) => slackApi.teamName(token, teamId))
          .pipe(Effect.catch(() => Effect.succeed(null)));
        asked.set(teamId, name);
      }
      return people.map((person) => {
        if (!person.isExternal || person.slackTeamId === null) return person;
        const name = known.get(person.slackTeamId) ?? asked.get(person.slackTeamId) ?? null;
        return name === null ? person : { ...person, companyName: name };
      });
    });

  const readLeased = (
    lease: SlackPeopleLease,
    deadline: number,
  ): Effect.Effect<PeopleReadOutcome, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const asked = new Map<string, string | null>();
      // The accounts this run gave up on (dead, refused, without the scope).
      const skipped = new Set<string>();
      let cursor = lease.cursor;
      while (true) {
        // Asked again before every page: a member who left, was removed or
        // disconnected since the last page is never called with again.
        const tokens = yield* run(listSlackReadTokens(lease.workspaceId));
        const entry = tokens.find((token) => !skipped.has(token.userId));
        if (entry === undefined) {
          yield* Effect.logWarning("No connected Slack account could read the people.");
          yield* release(lease, false);
          return nothingDone;
        }
        const answer = yield* deps
          .withToken(lease.workspaceId, entry, (token) =>
            slackApi.listUsers(token, { cursor, limit: settings.pageSize }),
          )
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          const failure = answer.failure;
          if (failure instanceof SlackRateLimited) {
            const now = yield* Clock.currentTimeMillis;
            if (now + failure.retryAfterSeconds * 1000 < deadline) {
              yield* Effect.sleep(Duration.seconds(failure.retryAfterSeconds));
              continue;
            }
            yield* run(pauseSlackPeopleRead({ lease, seconds: failure.retryAfterSeconds }));
            yield* Effect.logInfo("Reading Slack's people waits for Slack's rate limit.");
            return nothingDone;
          }
          if (failure instanceof SlackTokenRevoked) {
            // `withToken` marked the account; the next one reads.
            skipped.add(entry.userId);
            continue;
          }
          if (
            failure instanceof SlackRefused &&
            failure.code === "invalid_cursor" &&
            cursor !== null
          ) {
            cursor = null;
            continue;
          }
          if (
            failure instanceof SlackMissingScope ||
            failure instanceof SlackRefused ||
            failure instanceof SlackNotInChannel
          ) {
            skipped.add(entry.userId);
            continue;
          }
          if (failure instanceof SlackUnavailable) {
            yield* Effect.logWarning("Reading Slack's people failed: Slack was unavailable.");
          }
          yield* release(lease, true);
          return nothingDone;
        }
        const people = answer.success.members.flatMap((member) =>
          Option.toArray(toPersonInput(member, lease.teamId, grantsEmails(entry.scopes))),
        );
        const saved = yield* run(
          saveSlackPeoplePage({
            lease,
            people: yield* withCompanies(lease, entry, people, asked),
            nextCursor: answer.success.nextCursor,
          }),
        );
        if (!saved.saved || saved.ended) {
          return { ended: saved.ended };
        }
        cursor = answer.success.nextCursor;
        const now = yield* Clock.currentTimeMillis;
        if (now + Duration.toMillis(settings.pageGap) >= deadline) {
          yield* release(lease, true);
          return nothingDone;
        }
        yield* Effect.sleep(settings.pageGap);
      }
    });

  return {
    read: (workspaceId, budget) =>
      Effect.gen(function* () {
        const budgetMillis = Duration.toMillis(budget);
        const deadline = (yield* Clock.currentTimeMillis) + budgetMillis;
        // The lease outlives the budget a little, so a run that stops on
        // time never loses it; a run that dies frees it when it expires.
        const lease = yield* run(
          claimSlackPeopleRead({ workspaceId, seconds: Math.ceil(budgetMillis / 1000) + 30 }),
        );
        if (lease === undefined) {
          return nothingDone;
        }
        return yield* readLeased(lease, deadline).pipe(
          Effect.timeoutOrElse({
            duration: budget,
            orElse: () =>
              release(lease, true).pipe(
                Effect.andThen(Effect.logInfo("Reading Slack's people goes on later.")),
                Effect.as(nothingDone),
              ),
          }),
          Effect.catch(() =>
            release(lease, true).pipe(
              Effect.andThen(Effect.logWarning("Reading Slack's people failed: a query failed.")),
              Effect.as(nothingDone),
            ),
          ),
        );
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("Reading Slack's people failed: a query failed.").pipe(
            Effect.as(nothingDone),
          ),
        ),
      ),
  };
};

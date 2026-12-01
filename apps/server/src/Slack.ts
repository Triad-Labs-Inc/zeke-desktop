import {
  type Database,
  disconnectSlackWorkspace,
  findSlackConnectFinish,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  markSlackAppUninstalled,
  markSlackTokensRevoked,
  type SlackConnectionDetails,
  spendSlackConnectState,
  startSlackConnectAttempt,
  sweepSlackConnectAttempts,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type DesktopBuild,
  SlackAlreadyConnected,
  type SlackConnection,
  SlackConnectNotFound,
  type SlackConnectStarted,
  SlackNotSetUp,
  SlackTeamTaken,
  type StartSlackConnectRequest,
  WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, DateTime, Effect, Option, Redacted } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { makeSlackApi, type SlackCallFailure, slackFailureName } from "./slack/slackApi.ts";
import {
  generateOneTimeValue,
  hashOneTimeValue,
  slackAuthorizeUrl,
  slackRedirectUri,
} from "./slack/slackOAuth.ts";
import { isSlackSigned } from "./slack/slackSignature.ts";
import { decryptToken, encryptToken, importTokenKey } from "./slack/slackTokens.ts";
import { databaseFailures, runOn, workspacesUnavailable, writeFailures } from "./Workspaces.ts";

/**
 * What a server with the Slack app set up holds: the app's three secrets
 * and the token key's 32 bytes (`slackSetUp.ts` reads them).
 */
export interface SlackSetUp {
  readonly clientId: Redacted.Redacted;
  readonly clientSecret: Redacted.Redacted;
  readonly signingSecret: Redacted.Redacted;
  readonly tokenKeyBytes: Uint8Array;
}

/**
 * How Slack's return to the callback page ended, for the page to say:
 *
 * - `ready`: the connection is held; the page shows `finishCode` and opens
 *   the app of `desktopBuild`.
 * - `expired`: the state is unknown, spent or expired (or the attempt's
 *   person left meanwhile).
 * - `refused`: the person cancelled at Slack, or Slack refused the code.
 * - `unavailable`: Slack or the database could not be reached.
 * - `not-set-up`: this server has no Slack app.
 */
export type SlackCallbackOutcome =
  | { readonly kind: "ready"; readonly finishCode: string; readonly desktopBuild: DesktopBuild }
  | { readonly kind: "expired" | "refused" | "unavailable" | "not-set-up" };

const notSetUp = new SlackNotSetUp({ message: "Slack is not set up on this server." });

const connectNotFound = new SlackConnectNotFound({
  message: "This code does not work. Start connecting Slack again.",
});

const teamTaken = new SlackTeamTaken({
  message: "That Slack workspace is connected to another Zeke workspace.",
});

const alreadyConnected = new SlackAlreadyConnected({
  message: "This workspace is connected to another Slack workspace. Disconnect it first.",
});

const accountInUse = new WorkspaceActionNotAllowed({
  message: "That Slack account is already connected for another person in this workspace.",
});

/** The longest `state` or `code` the callback reads from the address; Slack's are far shorter. */
const callbackValueMaxLength = 1024;

/** The name shown when Slack named no workspace in either answer. */
const unnamedTeam = "Your Slack workspace";

/** The answer's shape from our rows. */
const toConnection = (available: boolean, details: SlackConnectionDetails): SlackConnection => ({
  _tag: "SlackConnection",
  available,
  workspace:
    details.workspace === null
      ? null
      : {
          ...details.workspace,
          connectedAt: DateTime.fromDateUnsafe(details.workspace.connectedAt),
        },
  account:
    details.account === null
      ? null
      : { ...details.account, connectedAt: DateTime.fromDateUnsafe(details.account.connectedAt) },
});

/** Logs a failed Slack call by its tag only (never a token, name or id). */
const logSlackFailure = (what: string, failure: SlackCallFailure) =>
  Effect.logWarning(`${what} failed at Slack: ${slackFailureName(failure)}.`);

/**
 * The Slack bridge's server side: a workspace's connection and the steps
 * that make and end it (`slackConnections.ts` in `@zeke/db` says the
 * rules), Slack's signed events, and the sweep. `Server.ts` picks the
 * implementation, and tests provide their own Slack (`test/fakeSlack.ts`).
 * Failed queries are logged by category only (`databaseFailures`), failed
 * Slack calls by tag.
 */
export class Slack extends Context.Service<
  Slack,
  {
    /** Whether this server has the Slack app set up. */
    readonly available: boolean;

    /** The workspace's connection and the member's own account. */
    readonly connection: (
      member: WorkspaceMember,
    ) => Effect.Effect<SlackConnection, WorkspacesUnavailable>;

    /**
     * Starts connecting: an owner or admin only. Answers Slack's authorize
     * address, with a new state whose hash only is stored.
     */
    readonly startConnect: (
      member: WorkspaceMember,
      request: StartSlackConnectRequest,
    ) => Effect.Effect<
      SlackConnectStarted,
      SlackNotSetUp | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Slack sent the browser back: spends the state, exchanges the code,
     * and holds the connection for the starter's finish. Never fails: the
     * outcome is for the page to say.
     */
    readonly completeCallback: (input: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
    }) => Effect.Effect<SlackCallbackOutcome>;

    /**
     * Finishes with the finish code, for the session's own person only,
     * still an owner or admin of the attempt's workspace. Answers which
     * workspace and its connection now.
     */
    readonly finish: (
      user: SignedInUser,
      code: string,
    ) => Effect.Effect<
      { readonly workspaceId: string; readonly connection: SlackConnection },
      | SlackNotSetUp
      | SlackConnectNotFound
      | SlackTeamTaken
      | SlackAlreadyConnected
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * Disconnects the workspace: an owner or admin only. Its tokens leave
     * our rows at once; `revokeTokens` ends them at Slack, for the route to
     * run in the background.
     */
    readonly disconnect: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      { readonly revokeTokens: Effect.Effect<void> },
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Whether a request to the events address is Slack's (`slackSignature.ts`). */
    readonly isSigned: (input: {
      readonly timestamp: string | undefined;
      readonly signature: string | undefined;
      readonly body: Uint8Array;
    }) => Effect.Effect<boolean>;

    /** Slack's `tokens_revoked`: answers the Zeke workspaces it changed. */
    readonly tokensRevoked: (
      teamId: string,
      slackUserIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

    /** Slack's `app_uninstalled`: answers the Zeke workspace it disconnected, if any. */
    readonly appUninstalled: (
      teamId: string,
    ) => Effect.Effect<string | undefined, WorkspacesUnavailable>;

    /** The hourly sweep of expired attempts. Logs a failure; never fails. */
    readonly sweep: Effect.Effect<void>;
  }
>()("@zeke/server/Slack") {
  /** For a server without a database: nothing is set up, and nothing can be read. */
  static readonly unavailable = Slack.of({
    available: false,
    connection: () => Effect.fail(workspacesUnavailable),
    startConnect: () => Effect.fail(notSetUp),
    completeCallback: () => Effect.succeed({ kind: "not-set-up" }),
    finish: () => Effect.fail(notSetUp),
    disconnect: () => Effect.fail(workspacesUnavailable),
    isSigned: () => Effect.succeed(false),
    tokensRevoked: () => Effect.fail(workspacesUnavailable),
    appUninstalled: () => Effect.fail(workspacesUnavailable),
    sweep: Effect.void,
  });

  /**
   * For a server with a database. `setUp` is `undefined` when the Slack
   * app's secrets are not set: the connection still reads (as not
   * available), and nobody can connect. `fetch` reaches Slack.
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    options: {
      readonly publicOrigin: string;
      readonly setUp: SlackSetUp | undefined;
      readonly fetch: typeof globalThis.fetch;
    },
  ) => {
    const run = runOn(database);
    const { setUp } = options;
    const slackApi = makeSlackApi(options.fetch);
    const redirectUri = slackRedirectUri(options.publicOrigin);
    let tokenKey: Promise<CryptoKey> | undefined;
    // Imported once, on first use: Web Crypto keys are made asynchronously.
    const keyOf = (bytes: Uint8Array) => Effect.promise(() => (tokenKey ??= importTokenKey(bytes)));

    const connection = (member: WorkspaceMember) =>
      run(findSlackConnection(member)).pipe(
        Effect.map((details) => toConnection(setUp !== undefined, details)),
        Effect.catchTags(databaseFailures),
      );

    /** Ends a token Zeke will not keep, at Slack, as well as it can. */
    const revokeQuietly = (token: Redacted.Redacted) =>
      slackApi
        .revoke(token)
        .pipe(Effect.catch((failure) => logSlackFailure("Revoking a Slack token", failure)));

    const completeCallback = (input: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
    }): Effect.Effect<SlackCallbackOutcome> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return { kind: "not-set-up" } as const;
        }
        const { state, code } = input;
        if (state === null || state === "" || state.length > callbackValueMaxLength) {
          return { kind: "expired" } as const;
        }
        const attempt = yield* run(spendSlackConnectState(yield* hashOneTimeValue(state)));
        if (attempt === undefined) {
          return { kind: "expired" } as const;
        }
        if (
          input.error !== null ||
          code === null ||
          code === "" ||
          code.length > callbackValueMaxLength
        ) {
          return { kind: "refused" } as const;
        }
        const grant = yield* slackApi.exchangeCode({
          code,
          redirectUri,
          clientId: setUp.clientId,
          clientSecret: setUp.clientSecret,
        });
        const who = yield* slackApi
          .testAuth(grant.token)
          .pipe(Effect.onError(() => revokeQuietly(grant.token)));
        if (who.teamId !== grant.teamId || who.slackUserId !== grant.slackUserId) {
          yield* revokeQuietly(grant.token);
          return { kind: "refused" } as const;
        }
        const owner = { workspaceId: attempt.workspaceId, userId: attempt.userId };
        const token = yield* encryptToken(
          yield* keyOf(setUp.tokenKeyBytes),
          Redacted.value(grant.token),
          owner,
        );
        const finishCode = yield* generateOneTimeValue;
        const held = yield* run(
          holdSlackConnectResult(attempt.attemptId, {
            slackTeamId: grant.teamId,
            slackTeamName: grant.teamName ?? who.teamName ?? unnamedTeam,
            slackUserId: grant.slackUserId,
            scopes: grant.scopes,
            token,
            finishCodeHash: yield* hashOneTimeValue(finishCode),
          }),
        );
        if (!held) {
          yield* revokeQuietly(grant.token);
          return { kind: "expired" } as const;
        }
        return { kind: "ready", finishCode, desktopBuild: attempt.desktopBuild } as const;
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`A Slack connection query failed: ${error.reason} failed`).pipe(
              Effect.as({ kind: "unavailable" } as const),
            ),
          TimeoutError: () =>
            Effect.logWarning("A Slack connection query failed: timed out").pipe(
              Effect.as({ kind: "unavailable" } as const),
            ),
          SlackUnavailable: (failure) =>
            logSlackFailure("Connecting Slack", failure).pipe(
              Effect.as({ kind: "unavailable" } as const),
            ),
          SlackRateLimited: (failure) =>
            logSlackFailure("Connecting Slack", failure).pipe(
              Effect.as({ kind: "unavailable" } as const),
            ),
          SlackRefused: (failure) =>
            logSlackFailure("Connecting Slack", failure).pipe(
              Effect.as({ kind: "refused" } as const),
            ),
          SlackTokenRevoked: (failure) =>
            logSlackFailure("Connecting Slack", failure).pipe(
              Effect.as({ kind: "refused" } as const),
            ),
          SlackMissingScope: (failure) =>
            logSlackFailure("Connecting Slack", failure).pipe(
              Effect.as({ kind: "refused" } as const),
            ),
          SlackNotInChannel: (failure) =>
            logSlackFailure("Connecting Slack", failure).pipe(
              Effect.as({ kind: "refused" } as const),
            ),
        }),
      );

    return Slack.of({
      available: setUp !== undefined,

      connection,

      startConnect: (member, request) =>
        Effect.gen(function* () {
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const state = yield* generateOneTimeValue;
          yield* run(
            startSlackConnectAttempt(member, {
              purpose: request.purpose,
              desktopBuild: request.desktopBuild,
              stateHash: yield* hashOneTimeValue(state),
            }),
          ).pipe(Effect.catchTags(writeFailures));
          return {
            _tag: "SlackConnectStarted" as const,
            authorizeUrl: slackAuthorizeUrl({
              clientId: Redacted.value(setUp.clientId),
              state,
              redirectUri,
            }),
          };
        }),

      completeCallback,

      finish: (user, code) =>
        Effect.gen(function* () {
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const codeHash = yield* hashOneTimeValue(code);
          const found = yield* run(findSlackConnectFinish(codeHash, user.id)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (found === undefined) {
            return yield* connectNotFound;
          }
          const member = yield* run(
            findWorkspaceMember({ workspaceId: found.workspaceId, userId: user.id }),
          ).pipe(
            Effect.catchTags({
              ...databaseFailures,
              NotAWorkspaceMember: () => Effect.fail(connectNotFound),
            }),
          );
          yield* run(finishSlackConnect(member, codeHash)).pipe(
            Effect.catchTags({
              ...writeFailures,
              // Removed meanwhile: the code no longer works for them.
              NotAWorkspaceMember: () => Effect.fail(connectNotFound),
              SlackFinishNotFound: () => Effect.fail(connectNotFound),
              SlackTeamInUse: () => Effect.fail(teamTaken),
              SlackWorkspaceOnOtherTeam: () => Effect.fail(alreadyConnected),
              SlackAccountInUse: () => Effect.fail(accountInUse),
            }),
          );
          return { workspaceId: member.workspaceId, connection: yield* connection(member) };
        }),

      disconnect: (member) =>
        Effect.gen(function* () {
          const removed = yield* run(disconnectSlackWorkspace(member)).pipe(
            Effect.catchTags(writeFailures),
          );
          if (setUp === undefined || removed.length === 0) {
            return { revokeTokens: Effect.void };
          }
          const revokeTokens = Effect.gen(function* () {
            const key = yield* keyOf(setUp.tokenKeyBytes);
            for (const entry of removed) {
              const owner = { workspaceId: member.workspaceId, userId: entry.userId };
              const token = yield* decryptToken(key, entry.token, owner).pipe(Effect.option);
              if (Option.isNone(token)) {
                yield* Effect.logWarning("A stored Slack token could not be read to revoke it.");
                continue;
              }
              yield* revokeQuietly(Redacted.make(token.value));
            }
          });
          return { revokeTokens };
        }),

      isSigned: ({ timestamp, signature, body }) =>
        setUp === undefined
          ? Effect.succeed(false)
          : Effect.gen(function* () {
              const nowSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
              return yield* isSlackSigned({
                signingSecret: Redacted.value(setUp.signingSecret),
                timestamp,
                signature,
                body,
                nowSeconds,
              });
            }),

      tokensRevoked: (teamId, slackUserIds) =>
        run(markSlackTokensRevoked({ teamId, slackUserIds })).pipe(
          Effect.catchTags(databaseFailures),
        ),

      appUninstalled: (teamId) =>
        run(markSlackAppUninstalled({ teamId })).pipe(Effect.catchTags(databaseFailures)),

      sweep: run(sweepSlackConnectAttempts()).pipe(
        Effect.flatMap((count) =>
          count === 0
            ? Effect.void
            : Effect.logInfo(`The Slack sweep removed ${count} expired attempts.`),
        ),
        Effect.catchTags(databaseFailures),
        Effect.catch(() => Effect.void),
      ),
    });
  };
}

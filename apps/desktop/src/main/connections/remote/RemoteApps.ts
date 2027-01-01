import type { ConnectionToolResponse } from "@zeke/shared";
import { connectionLimits } from "@zeke/shared/connectionRules";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { randomBytes, randomUUID } from "node:crypto";
import { SystemBrowser } from "../../accounts/Accounts.ts";
import {
  clientFor,
  codeFrom,
  findSignIn,
  problemOfSdk,
  signInFrom,
  signInPageOf,
} from "./mcpSdk.ts";
import { type AddressRules, systemResolve } from "./remoteAddress.ts";
import {
  makeRemoteCalls,
  type RemoteToolCall,
  type SignedInToolList,
  untilAborted,
} from "./remoteCalls.ts";
import { makeRemoteFetcher } from "./remoteFetch.ts";
import { makeRemoteTokens, type RemoteAppFailed, tryToRevoke } from "./remoteTokens.ts";
import { openSignInCallback } from "./signInCallback.ts";
import {
  type ConnectionRef,
  type RemoteSignIn,
  SignInKeeper,
  type SignInKeeperFailed,
} from "./SignInKeeper.ts";

/**
 * Apps at a web address: signing in to them in the browser, listing their
 * tools, calling one, and disconnecting. It decides nothing about who may call
 * what. Nothing here writes to a log, as almost everything it handles is either
 * a secret or the person's own content.
 */

export class RemoteSignInFailed extends Schema.TaggedError<
  RemoteSignInFailed,
  { readonly brand: unique symbol }
>()("RemoteSignInFailed", {
  reason: Schema.Literals([
    "unreachable",
    "address_refused",
    /** The app has no sign-in that Zeke can use safely. */
    "not_supported",
    /** Something answered, and it does not speak MCP. */
    "not_an_app",
    "registration_refused",
    "wrong_issuer",
    "declined",
    "timed_out",
    "refused",
    "browser_not_opened",
    /** The connection was disconnected, or signed in to again, meanwhile. */
    "replaced",
    "not_kept",
  ]),
}) {}

const signInFailed = (reason: RemoteSignInFailed["reason"]) => new RemoteSignInFailed({ reason });

const signInFailedFrom = (error: unknown): RemoteSignInFailed => {
  const problem = problemOfSdk(error);
  switch (problem) {
    case "stopped":
      return signInFailed("unreachable");
    case "grant_ended":
      return signInFailed("refused");
    case "too_large":
    case "unreadable":
      return signInFailed("not_supported");
    default:
      return signInFailed(problem);
  }
};

const step = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: signInFailedFrom });

/** Hears that an app's tools changed, to list them again. */
export class RemoteAppsListener extends Context.Service<
  RemoteAppsListener,
  { toolsChanged(connection: ConnectionRef): Effect.Effect<void> }
>()("@zeke/desktop/RemoteAppsListener") {}

export interface RemoteAppsSettings {
  readonly version: string;
  /** Where Zeke's own client document is published, once it is. */
  readonly clientMetadataUrl: string | null;
  /** For tests. */
  readonly rules?: AddressRules;
  readonly signInTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

export interface RemoteAppsService {
  /**
   * Finds how the app signs people in, opens that page in the browser and saves
   * the sign-in. Interrupt it to cancel. An app that asks for no sign-in is saved
   * as such, and no page opens.
   */
  readonly signIn: (request: {
    readonly connection: ConnectionRef;
    readonly serverUrl: string;
  }) => Effect.Effect<void, RemoteSignInFailed>;
  readonly listTools: (
    connection: ConnectionRef,
  ) => Effect.Effect<SignedInToolList, RemoteAppFailed>;
  /** Never fails: what went wrong is an answer for the agent. */
  readonly callTool: (call: RemoteToolCall) => Effect.Effect<ConnectionToolResponse>;
  /**
   * Stops all that is under way and deletes the sign-in. Then the app is told, in
   * the background, which changes nothing here if it fails.
   */
  readonly disconnect: (connection: ConnectionRef) => Effect.Effect<void, SignInKeeperFailed>;
  /**
   * Stops all that is under way, a sign-in too, and keeps the sign-in it has. The next use starts
   * afresh. With `keeping`, only what other sign-ins than that one began.
   */
  readonly stop: (connection: ConnectionRef, keeping?: string) => Effect.Effect<void>;
  /** Tells the app, in the background, to forget a sign-in that no connection has any more. */
  readonly revoke: (signIn: RemoteSignIn) => Effect.Effect<void>;
}

/** Room around a result of the largest size for what wraps it. */
const maxResponseBytes = connectionLimits.maxResultBytes + 64 * 1024;
/** Enough for a password and a second factor. */
const defaultSignInTimeoutMs = 5 * 60_000;
const defaultRequestTimeoutMs = 30_000;

const makeRemoteApps = (settings: RemoteAppsSettings) =>
  Effect.gen(function* () {
    const keeper = yield* SignInKeeper;
    const browser = yield* SystemBrowser;
    const listener = yield* RemoteAppsListener;
    const scope = yield* Effect.scope;
    const context = yield* Effect.context();
    const runFork = Effect.runForkWith(context);

    const fetcher = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeRemoteFetcher(
          settings.rules ?? { allowsLoopback: false, resolve: systemResolve },
          maxResponseBytes,
        ),
      ),
      ({ close }) => Effect.sync(close),
    );
    const tokens = yield* makeRemoteTokens(keeper, fetcher);
    const calls = makeRemoteCalls({
      keeper,
      fetcher,
      tokens,
      scope,
      version: settings.version,
      requestTimeoutMs: settings.requestTimeoutMs ?? defaultRequestTimeoutMs,
      runPromise: Effect.runPromiseWith(context),
      toolsChanged: (connection) => {
        runFork(Effect.forkIn(listener.toolsChanged(connection), scope));
      },
    });
    yield* Effect.addFinalizer(() => calls.endAll);

    const inBrowser = (serverUrl: string) =>
      Effect.gen(function* () {
        const found = yield* step((signal) =>
          findSignIn(fetcher, serverUrl, settings.version, signal),
        );
        if (found === null) {
          return null;
        }
        const state = randomBytes(32).toString("base64url");
        const callback = yield* openSignInCallback(state, () => signInFailed("not_supported"));
        const { redirectUrl } = callback;
        const client = yield* step((signal) =>
          clientFor(fetcher, found, redirectUrl, settings.clientMetadataUrl, signal),
        );
        const page = yield* step(() => signInPageOf(found, client, redirectUrl, state));
        yield* browser
          .open(page.url)
          .pipe(Effect.mapError(() => signInFailed("browser_not_opened")));
        const answer = yield* Effect.promise(() => callback.answer).pipe(
          Effect.timeoutOrElse({
            duration: settings.signInTimeoutMs ?? defaultSignInTimeoutMs,
            orElse: () => Effect.fail(signInFailed("timed_out")),
          }),
        );
        const code = yield* Effect.try({
          try: () => codeFrom(found, answer),
          catch: signInFailedFrom,
        });
        if (code === null) {
          return yield* signInFailed("declined");
        }
        const clock = yield* Clock.Clock;
        return yield* step((signal) =>
          signInFrom(
            fetcher,
            found,
            client,
            { code, codeVerifier: page.codeVerifier, redirectUrl, iss: answer.get("iss") },
            () => clock.currentTimeMillisUnsafe(),
            signal,
          ),
        );
      }).pipe(Effect.scoped);

    const signIn: RemoteAppsService["signIn"] = ({ connection, serverUrl }) =>
      Effect.gen(function* () {
        if (calls.isClosed(connection.connectionId)) {
          return yield* signInFailed("replaced");
        }
        const life = calls.lifeOf(connection.connectionId);
        const place = yield* tokens
          .placeFor(connection)
          .pipe(Effect.mapError(() => signInFailed("not_kept")));
        const oauth = yield* Effect.raceFirst(
          inBrowser(serverUrl),
          untilAborted(life).pipe(Effect.andThen(Effect.fail(signInFailed("replaced")))),
        );
        const signedIn: RemoteSignIn = { signInId: randomUUID(), serverUrl, oauth };
        // What still ran with the old sign-in ends, and the next call uses the new one.
        return yield* place.save(signedIn, life, calls.end(connection.connectionId)).pipe(
          Effect.catchTags({
            SignInReplaced: () => Effect.fail(signInFailed("replaced")),
            SignInKeeperFailed: () => Effect.fail(signInFailed("not_kept")),
          }),
          Effect.uninterruptible,
        );
      }).pipe(Effect.scoped);

    const disconnect: RemoteAppsService["disconnect"] = (connection) =>
      calls
        .whileClosed(connection.connectionId, tokens.clear(connection))
        .pipe(Effect.uninterruptible);

    return RemoteApps.of({
      signIn,
      listTools: calls.listTools,
      callTool: calls.callTool,
      disconnect,
      stop: ({ connectionId }, keeping) => calls.end(connectionId, keeping),
      revoke: ({ oauth }) => Effect.forkIn(tryToRevoke(fetcher, oauth), scope).pipe(Effect.asVoid),
    });
  });

export class RemoteApps extends Context.Service<RemoteApps, RemoteAppsService>()(
  "@zeke/desktop/RemoteApps",
) {
  static readonly layer = (settings: RemoteAppsSettings) =>
    Layer.effect(RemoteApps, makeRemoteApps(settings));
}

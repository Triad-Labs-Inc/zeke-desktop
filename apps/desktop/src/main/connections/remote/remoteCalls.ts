import type { ConnectionFailureCode, ConnectionToolResponse } from "@zeke/shared";
import {
  connectionLimits,
  type ConnectionToolGroup,
  mayRetryConnectionCall,
} from "@zeke/shared/connectionRules";
import { Effect, Option, Schema, type Scope } from "effect";
import { Buffer } from "node:buffer";
import {
  type ListedTool,
  type McpSession,
  openMcpSession,
  sendToolCall,
  statusOf,
  type ToolAnswer,
} from "./mcpSdk.ts";
import { RemoteRequestError } from "./remoteAddress.ts";
import {
  newProgress,
  type RemoteFetch,
  type RemoteFetcher,
  type RequestProgress,
} from "./remoteFetch.ts";
import { appFailed, RemoteAppFailed, type RemoteTokens } from "./remoteTokens.ts";
import { makeSharedWork } from "./sharedWork.ts";
import type { ConnectionRef, SignInKeeper } from "./SignInKeeper.ts";

/** A tool as the app describes it. Its hints about what it does are left out: nothing may go by them. */
export interface RemoteTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface RemoteToolList {
  /** What the app calls itself, fit to show, `null` when it gives no name. Anyone can claim any name. */
  readonly appName: string | null;
  readonly tools: ReadonlyArray<RemoteTool>;
  /** How many were left out: too long, or a name that was there already. */
  readonly leftOut: number;
}

export interface RemoteToolCall {
  readonly connection: ConnectionRef;
  readonly tool: string;
  /** As Zeke sorted it. Only a `read` tool is ever sent again after its answer was lost. */
  readonly group: ConnectionToolGroup;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const toolCallTimeoutMs = 5 * 60_000;
const maxPages = 100;

const failure = (error: ConnectionFailureCode, message: string): ConnectionToolResponse => ({
  ok: false,
  error,
  message,
});

const outcomeUnknown = failure(
  "outcome_unknown",
  "The app's answer never arrived. What you asked for may or may not have happened, so check before you try again.",
);

const stoppedBeforeSending = failure(
  "expired",
  "Nothing was done: the call was stopped before it was sent.",
);

const responseOfFailure = ({ reason }: RemoteAppFailed): ConnectionToolResponse => {
  switch (reason) {
    case "signed_out":
      return failure(
        "signed_out",
        "Nothing was done: this app is signed out. The person can sign in again in Settings.",
      );
    case "address_refused":
      return failure("not_allowed", "Nothing was done: Zeke does not connect to this address.");
    case "refused":
      return failure("not_allowed", "Nothing was done: the app refused the connection.");
    case "not_kept":
      return failure(
        "unavailable",
        "Nothing was done: this computer could not read or save the app's sign-in.",
      );
    default:
      return failure("unavailable", "Nothing was done: the app could not be reached.");
  }
};

const responseOfStatus = (status: number): ConnectionToolResponse => {
  const nothingDone = "Nothing was done: the app";
  switch (status) {
    case 400:
    case 422:
      return failure("invalid_payload", `${nothingDone} could not read the request.`);
    case 404:
      return failure("not_found", `${nothingDone} did not find what was asked for.`);
    case 413:
      return failure("limit_exceeded", `${nothingDone} found the request too large.`);
    case 429:
      return failure("limit_exceeded", `${nothingDone} asks for fewer requests. Try again later.`);
    default:
      return failure("not_allowed", `${nothingDone} refused the request.`);
  }
};

/** These say that the request was turned away. A 5xx or a timeout can come after the work was done. */
const saysNothingRan = (status: number) =>
  status === 307 || status === 308 || (status >= 400 && status < 500 && status !== 408);

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeResult = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.optional(Schema.Array(JsonObject)),
    structuredContent: Schema.optional(Schema.Unknown),
    isError: Schema.optional(Schema.Boolean),
  }),
);
const isJsonObject = Schema.is(JsonObject);

const responseOfAnswer = (answer: ToolAnswer): ConnectionToolResponse | undefined => {
  if (answer.kind === "none") {
    return undefined;
  }
  if (answer.kind === "error") {
    return { ok: true, content: [{ type: "text", text: answer.message }], isError: true };
  }
  return Option.match(decodeResult(answer.result), {
    onNone: () => undefined,
    onSome: ({ content = [], structuredContent, isError = false }) => ({
      ok: true,
      content,
      ...(isJsonObject(structuredContent) ? { structuredContent } : {}),
      isError,
    }),
  });
};

/** How one sending of a call ended. */
type Attempt =
  | { readonly kind: "answered"; readonly response: ConnectionToolResponse }
  /** Nothing ran. `isSessionOver`: a new session may do. */
  | {
      readonly kind: "not_run";
      readonly response: ConnectionToolResponse;
      readonly isSessionOver: boolean;
    }
  | { readonly kind: "lost" }
  | { readonly kind: "too_large" };

const failedFrom = (error: unknown): RemoteAppFailed => {
  if (error instanceof RemoteAppFailed) {
    return error;
  }
  if (error instanceof RemoteRequestError) {
    return appFailed(error.problem === "stopped" ? "unreachable" : error.problem);
  }
  const status = statusOf(error);
  return appFailed(status !== undefined && status < 500 ? "refused" : "unreachable");
};

const toolFrom = (listed: ListedTool): RemoteTool | undefined => {
  const { name, description = "", inputSchema } = listed;
  const title = (listed.title ?? "").trim();
  return name.length === 0 ||
    // Rules are kept by tool name in plain objects, where this one can't be a key.
    name === "__proto__" ||
    name.length > connectionLimits.maxToolNameLength ||
    // Never cut short: a change past the cut would go unnoticed.
    description.length > connectionLimits.maxToolDescriptionLength ||
    Buffer.byteLength(JSON.stringify(inputSchema)) > connectionLimits.maxToolSchemaBytes
    ? undefined
    : { name, title: (title === "" ? name : title).slice(0, 200), description, inputSchema };
};

const maxAppNameLength = 100;

const appNameFrom = (given: McpSession["appNames"]): string | null => {
  const names = given.map((name = "") => {
    // Format characters can hide text, or turn its direction.
    const shown = name
      .replace(/\p{Cf}/gu, "")
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim();
    return Array.from(shown).slice(0, maxAppNameLength).join("").trim();
  });
  return names.find((name) => name !== "") ?? null;
};

const readTools = async (session: McpSession, signal: AbortSignal): Promise<RemoteToolList> => {
  const tools = new Map<string, RemoteTool>();
  let count = 0;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const { tools: listed, nextCursor } = await session.listPage(cursor, signal);
    count += listed.length;
    if (count > connectionLimits.maxToolsPerConnection) {
      throw appFailed("too_many_tools");
    }
    for (const item of listed) {
      const tool = toolFrom(item);
      if (tool !== undefined && !tools.has(tool.name)) {
        tools.set(tool.name, tool);
      }
    }
    if (nextCursor === undefined || nextCursor === "") {
      return {
        appName: appNameFrom(session.appNames),
        tools: [...tools.values()],
        leftOut: count - tools.size,
      };
    }
    cursor = nextCursor;
  }
  throw appFailed("unreadable");
};

export const makeRemoteCalls = (options: {
  readonly keeper: SignInKeeper["Service"];
  readonly fetcher: RemoteFetcher;
  readonly tokens: RemoteTokens;
  readonly scope: Scope.Scope;
  readonly version: string;
  readonly requestTimeoutMs: number;
  readonly toolsChanged: (connection: ConnectionRef) => void;
  readonly runPromise: <A, E>(
    effect: Effect.Effect<A, E>,
    options: { readonly signal: AbortSignal },
  ) => Promise<A>;
}) => {
  const { keeper, fetcher, tokens, scope, runPromise } = options;
  const sessions = new Map<string, McpSession>();
  /** By life, so nobody gets the session of a sign-in that has ended. */
  const sharedOpening = makeSharedWork<McpSession, RemoteAppFailed>(scope);
  /** Aborted when a connection ends, which stops whatever is still on its way. */
  const lives = new Map<string, AbortController>();

  const lifeOf = (connectionId: string): AbortSignal => {
    const life = lives.get(connectionId) ?? new AbortController();
    lives.set(connectionId, life);
    return life.signal;
  };

  /** Those being disconnected, and how many times at once. */
  const closed = new Map<string, number>();
  const isClosed = (connectionId: string) => closed.has(connectionId);

  const forget = (connectionId: string, session: McpSession) => {
    if (sessions.get(connectionId) === session) {
      sessions.delete(connectionId);
    }
    void session.close().catch(() => {});
  };

  /** Stops every call and the session of a connection. The next use starts afresh. */
  const end = (connectionId: string) =>
    Effect.sync(() => {
      lives.get(connectionId)?.abort();
      lives.delete(connectionId);
      const session = sessions.get(connectionId);
      if (session !== undefined) {
        forget(connectionId, session);
      }
    });

  /** Ends a connection as `end` does, and lets nothing begin on it until `work` is over. */
  const whileClosed = <A, E>(connectionId: string, work: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        closed.set(connectionId, (closed.get(connectionId) ?? 0) + 1);
        return end(connectionId);
      }),
      () => work,
      () =>
        Effect.sync(() => {
          const others = (closed.get(connectionId) ?? 1) - 1;
          if (others === 0) {
            closed.delete(connectionId);
          } else {
            closed.set(connectionId, others);
          }
        }),
    );

  /** A renewal belongs to everyone, so it would begin, and go on, even for a call already stopped. */
  const tokenFrom = (token: Effect.Effect<string | null, RemoteAppFailed>, signal: AbortSignal) => {
    if (signal.aborted) {
      throw new RemoteRequestError("stopped");
    }
    return runPromise(token, { signal });
  };

  /**
   * Adds the token, to requests for the app's own origin alone. A 401 means that
   * the app did not look at the request, so it goes out once more with a new
   * token, and never a third time.
   */
  const signedFetch = (connection: ConnectionRef, serverUrl: string, life: AbortSignal) => {
    const app = { ...connection, serverUrl };
    let lastToken: string | null = null;

    const signalOf = (init: RequestInit) =>
      AbortSignal.any([life, ...(init.signal ? [init.signal] : [])]);

    const send = (
      token: string | null,
      address: string | URL,
      init: RequestInit,
      progress: RequestProgress,
    ) => {
      const url = new URL(address);
      if (url.origin !== new URL(serverUrl).origin) {
        throw new RemoteRequestError("address_refused");
      }
      const headers = new Headers(init.headers);
      if (token !== null) {
        headers.set("authorization", `Bearer ${token}`);
      }
      lastToken = token;
      return fetcher.fetch(url, { ...init, headers, signal: signalOf(init) }, progress);
    };

    const fetch: RemoteFetch = async (address, init = {}, progress = newProgress()) => {
      const signal = signalOf(init);
      const token = await tokenFrom(tokens.current(app), signal);
      const response = await send(token, address, init, progress);
      if (response.status !== 401) {
        return response;
      }
      progress.mayHaveRun = false;
      await response.body?.cancel();
      const newToken = await tokenFrom(tokens.afterRefusal(app, token), signal);
      const again = await send(newToken, address, init, progress);
      if (again.status !== 401) {
        return again;
      }
      progress.mayHaveRun = false;
      await again.body?.cancel();
      throw appFailed("signed_out");
    };
    /** With the token used last, whether or not it is still good. */
    const fetchBeside: RemoteFetch = async (address, init = {}, progress = newProgress()) =>
      send(lastToken, address, init, progress);
    return { fetch, fetchBeside };
  };

  const serverUrlOf = (connection: ConnectionRef) =>
    keeper.read(connection).pipe(
      Effect.mapError(() => appFailed("not_kept")),
      Effect.flatMap(({ signIn }) =>
        signIn === null ? Effect.fail(appFailed("signed_out")) : Effect.succeed(signIn.serverUrl),
      ),
    );

  /** For a caller that began in `life`: a later one is not theirs, and may be of a disconnect. */
  const sessionOf = (connection: ConnectionRef, life: AbortSignal) =>
    Effect.suspend(() => {
      const { connectionId } = connection;
      if (life.aborted) {
        return Effect.fail(appFailed("signed_out"));
      }
      const open = sessions.get(connectionId);
      if (open !== undefined) {
        return Effect.succeed(open);
      }
      return sharedOpening(
        life,
        Effect.gen(function* () {
          const serverUrl = yield* serverUrlOf(connection);
          const session = yield* Effect.tryPromise({
            try: (signal) =>
              openMcpSession({
                serverUrl,
                version: options.version,
                fetch: signedFetch(connection, serverUrl, life).fetch,
                onToolsChanged: () => {
                  // Whoever hears it lists the tools, which would open a session again.
                  if (!life.aborted) {
                    options.toolsChanged(connection);
                  }
                },
                requestTimeoutMs: options.requestTimeoutMs,
                signal: AbortSignal.any([signal, life]),
              }),
            catch: failedFrom,
          });
          if (life.aborted) {
            forget(connectionId, session);
            return yield* appFailed("signed_out");
          }
          sessions.set(connectionId, session);
          return session;
        }),
      );
    });

  const listTools = (connection: ConnectionRef): Effect.Effect<RemoteToolList, RemoteAppFailed> => {
    const { connectionId } = connection;
    return Effect.suspend(() => {
      if (isClosed(connectionId)) {
        return Effect.fail(appFailed("signed_out"));
      }
      const life = lifeOf(connectionId);
      const hadSession = sessions.has(connectionId);
      const attempt = Effect.gen(function* () {
        const session = yield* sessionOf(connection, life);
        return yield* Effect.tryPromise({
          try: (signal) => readTools(session, AbortSignal.any([signal, life])),
          catch: failedFrom,
        }).pipe(Effect.tapError(() => Effect.sync(() => forget(connectionId, session))));
      });
      return attempt.pipe(
        // The app may have ended a session that was idle. Listing changes nothing, so ask again.
        Effect.catchTag("RemoteAppFailed", (failed) =>
          hadSession &&
          !life.aborted &&
          (failed.reason === "refused" || failed.reason === "unreachable")
            ? attempt
            : Effect.fail(failed),
        ),
      );
    });
  };

  const attemptCall = async (
    call: RemoteToolCall,
    session: McpSession,
    life: AbortSignal,
    signal: AbortSignal,
  ): Promise<Attempt> => {
    const progress = newProgress();
    try {
      const response = responseOfAnswer(
        await sendToolCall({
          session,
          ...signedFetch(call.connection, session.serverUrl, life),
          tool: call.tool,
          arguments: call.arguments,
          progress,
          signal,
        }),
      );
      if (response !== undefined) {
        return { kind: "answered", response };
      }
    } catch (error) {
      const status = statusOf(error);
      if (status !== undefined && saysNothingRan(status)) {
        const isSessionOver = session.sessionId !== undefined && (status === 404 || status === 400);
        return {
          kind: "not_run",
          isSessionOver,
          response:
            isSessionOver && status === 404
              ? failure(
                  "unavailable",
                  "Nothing was done: the app had ended its session. Try again.",
                )
              : responseOfStatus(status),
        };
      }
      if (!progress.mayHaveRun) {
        return {
          kind: "not_run",
          isSessionOver: false,
          response: signal.aborted ? stoppedBeforeSending : responseOfFailure(failedFrom(error)),
        };
      }
    }
    if (progress.isTooLarge) {
      return { kind: "too_large" };
    }
    return progress.mayHaveRun
      ? { kind: "lost" }
      : {
          kind: "not_run",
          isSessionOver: false,
          response: stoppedBeforeSending,
        };
  };

  const callTool = (call: RemoteToolCall): Effect.Effect<ConnectionToolResponse> =>
    Effect.gen(function* () {
      if (Buffer.byteLength(JSON.stringify(call.arguments)) > connectionLimits.maxArgumentsBytes) {
        return failure("limit_exceeded", "Nothing was sent: the arguments are too large.");
      }
      if (isClosed(call.connection.connectionId)) {
        return responseOfFailure(appFailed("signed_out"));
      }
      const life = lifeOf(call.connection.connectionId);
      const stopped = AbortSignal.any([
        life,
        AbortSignal.timeout(call.timeoutMs ?? toolCallTimeoutMs),
        ...(call.signal === undefined ? [] : [call.signal]),
      ]);
      if (stopped.aborted) {
        return stoppedBeforeSending;
      }
      const attempt = Effect.gen(function* () {
        const session = yield* Effect.raceFirst(
          sessionOf(call.connection, life),
          untilAborted(stopped).pipe(Effect.andThen(Effect.fail(appFailed("unreachable")))),
        );
        const ended = yield* Effect.promise((signal) =>
          attemptCall(call, session, life, AbortSignal.any([signal, stopped])),
        );
        if (ended.kind === "not_run" && ended.isSessionOver) {
          forget(call.connection.connectionId, session);
        }
        return ended;
      }).pipe(
        Effect.catchTag("RemoteAppFailed", (failed) =>
          Effect.succeed<Attempt>({
            kind: "not_run",
            isSessionOver: false,
            response: stopped.aborted ? stoppedBeforeSending : responseOfFailure(failed),
          }),
        ),
      );

      const mayRetry = mayRetryConnectionCall(call.group);
      let ended = yield* attempt;
      const isWorthAnother =
        ended.kind === "lost" || (ended.kind === "not_run" && ended.isSessionOver);
      if (mayRetry && isWorthAnother && !stopped.aborted) {
        const again = yield* attempt;
        // That the second one never ran says nothing about the first.
        if (ended.kind !== "lost" || again.kind !== "not_run") {
          ended = again;
        }
      }
      if (ended.kind === "answered" || ended.kind === "not_run") {
        return ended.response;
      }
      if (ended.kind === "lost") {
        return outcomeUnknown;
      }
      return mayRetry
        ? failure("limit_exceeded", "The app's answer is too large. Ask for less at a time.")
        : failure(
            "outcome_unknown",
            "The app answered with more than Zeke can take. What you asked for may have happened, so check before you try again.",
          );
    });

  const endAll = Effect.suspend(() =>
    Effect.forEach(new Set([...lives.keys(), ...sessions.keys()]), end, { discard: true }),
  );

  return { listTools, callTool, end, endAll, whileClosed, isClosed, lifeOf };
};

export const untilAborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const stop = () => resume(Effect.void);
    if (signal.aborted) {
      stop();
      return Effect.void;
    }
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });

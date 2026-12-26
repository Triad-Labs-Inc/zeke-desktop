import {
  fileContentTypes,
  InvalidWorkspaceRequest,
  InviteCodeRequest,
  InviteNotFound,
  NotSignedIn,
  type RefusalTag,
  refusalStatuses,
} from "@zeke/shared";
import {
  fileKinds,
  type FileKind,
  type MediaKind,
  mediaContentTypes,
  mediaKinds,
} from "@zeke/shared/messageFileRules";
import { type Duration, Effect, Schema } from "effect";
import {
  fileNotReady,
  fileTypeBlocked,
  invalidRequest,
  isRefusalStatus,
  noSuchChannel,
  noSuchFile,
  noSuchInvite,
  noSuchWorkspace,
  notAllowedOrInvalid,
  refusalTagOf,
  storagePoolFull,
  tooManyFileWrites,
  tooManyOpenUploads,
  tooManyUploads,
  withSentence,
} from "../serverRefusals.ts";
import {
  type FileBody,
  RequestNotEncoded,
  type ServerApiOptions,
  ServerUnreachable,
  type WorkspaceCallFailure,
} from "./types.ts";
import { withDocKindsOnDocRoutes } from "./docKindsRoutes.ts";

/** How long one request may take before the server counts as unreachable. */
const requestTimeout = "15 seconds";

/**
 * How long a batch email invite send may take: up to 50 emails go out in
 * concurrent groups of 5 to PostHog, so allow more time than a single-write
 * request before timing out.
 */
export const emailInvitesTimeout = "60 seconds";

/**
 * How long a Slack file's download may take before its headers come: the
 * server reads Slack first, with a budget of its own of 20 seconds, then
 * waits for Slack's file host.
 */
export const slackFileHeadersTimeout = "45 seconds";

/**
 * How long one piece of a file may take: a piece is up to 8 MiB, which
 * takes about 70 seconds at 1 Mbit/s and over two minutes at half that. A
 * piece that takes longer counts as the server being unreachable, and its
 * upload waits and goes on by itself (see `attachments/attachmentLists.ts`).
 */
export const pieceTimeout = "5 minutes";

/**
 * How long completing an upload, or storing a preview, may take: the
 * server joins the pieces in its store before it answers.
 */
export const fileStepTimeout = "60 seconds";

/**
 * How long a call that sends a whole document may take (up to
 * `docMaxEncodedBytes`, in base64): the server starts the new document's
 * room from it before it answers.
 */
export const wholeDocumentTimeout = "60 seconds";

const encodeInviteCode = Schema.encodeEffect(InviteCodeRequest);

export interface RequestOptions {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly headers: Record<string, string>;
  /** JSON as text, or a file's raw bytes. */
  readonly body?: string | Uint8Array;
  /** How long the request may take; `requestTimeout` when not given. */
  readonly timeout?: Duration.Input;
  /**
   * Whether the body of a 400, 403, 404 or 409 is read too, to tell our
   * server's refusal from a proxy's page (see `failureFor`). Only the
   * routes of our own server's code need it, not Better Auth's.
   */
  readonly readRefusalBody?: boolean;
}

/**
 * A request with a JSON body. Better Auth's POST routes expect one, even an
 * empty one, and the workspace routes refuse any other content type.
 */
export const jsonRequest = (
  method: "POST" | "PATCH" | "PUT",
  body: string,
  headers: Record<string, string> = {},
): RequestOptions => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body,
});

/**
 * A request whose body is raw bytes, a piece of a file or a preview: the
 * server's CSRF rule for those routes is `content-type:
 * application/octet-stream` (see `fileRoutes.ts` on the server).
 */
export const bytesRequest = (
  bytes: Uint8Array,
  headers: Record<string, string>,
  timeout: Duration.Input,
): RequestOptions => ({
  method: "PUT",
  headers: { "content-type": "application/octet-stream", ...headers },
  body: bytes,
  timeout,
});

/**
 * A request without a body that still says `content-type: application/json`.
 * The server requires it on every route that changes something, the
 * body-less `DELETE` and leave routes included: it is its CSRF rule.
 */
export const bodylessJsonRequest = (
  method: "POST" | "PUT" | "DELETE",
  headers: Record<string, string>,
): RequestOptions => ({
  method,
  headers: { "content-type": "application/json", ...headers },
});

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const unexpectedAnswer = new ServerUnreachable({ reason: "unexpected-answer" });

/**
 * A JSON body from a request Schema; see `RequestNotEncoded` for one that
 * does not encode. The Schema's error is dropped, not kept: it can quote the
 * value, such as a message's text.
 */
export const encodeBody = <A>(encode: Effect.Effect<A, unknown>) =>
  encode.pipe(
    Effect.map((body) => JSON.stringify(body)),
    Effect.mapError(() => new RequestNotEncoded()),
  );

/**
 * The failure an answer of our server's routes stands for, after a 200 was
 * ruled out. Only 401 says the token is dead, by its status alone; every
 * other failure says nothing about it.
 *
 * A 400, 403, 404 or 409 is our server's refusal only when its body
 * carries the tag our server sends with that status, and the tag is one of
 * `refusals`, those the route can answer. Anything else, such as a
 * firewall's 403 or a proxy's 404 page, is an unexpected answer: acting on
 * it as a refusal would mark a message "Not sent" or forget a workspace
 * because of something that is not our server. Only the tag is read, the
 * window has its own sentences; except that a `WorkspaceActionNotAllowed`
 * keeps the sentence the server sent with it (`refusalSentence` in
 * `serverRefusals.ts`), since
 * the conversation rules each say why in words of their own.
 */
export const failureFor = <Refusal extends { readonly _tag: RefusalTag }>(
  status: number,
  body: unknown,
  refusals: ReadonlyArray<Refusal>,
): NotSignedIn | ServerUnreachable | Refusal => {
  switch (status) {
    case 401:
      return new NotSignedIn({ message: "Sign in to continue." });
    // The server, or a proxy in front of it, says to come back later: a
    // send keeps waiting for as long as it takes (see `sendQueue.ts`).
    // Only a 429 with the tag of a 429 refusal the call lists (a reaction's
    // `ReactingTooFast`, an upload start's `TooManyUploads`) is that
    // refusal: a proxy's 429 is not ours.
    case 429: {
      const tag = refusalTagOf(body);
      const tooFast = refusals.find(
        ({ _tag: candidateTag }) =>
          candidateTag === tag && refusalStatuses[candidateTag] === status,
      );
      return tooFast ?? new ServerUnreachable({ reason: "unavailable" });
    }
    case 502:
    case 503:
    case 504:
      return new ServerUnreachable({ reason: "unavailable" });
  }
  const tag = refusalTagOf(body);
  const refusal = refusals.find(
    ({ _tag: candidateTag }) => candidateTag === tag && refusalStatuses[candidateTag] === status,
  );
  return refusal ?? unexpectedAnswer;
};

/**
 * The kind a file's `content-type` names, exactly as the server writes it
 * from the kind it detected (`fileContentTypes`): one of the four image
 * types, `null` for `application/octet-stream`, `undefined` for anything
 * else, which no answer of our server holds.
 */
const kindOfContentType = (
  contentType: string | null,
): { readonly kind: FileKind | null; readonly media: MediaKind | null } | undefined => {
  const type = contentType?.split(";")[0]?.trim().toLowerCase();
  if (type === "application/octet-stream") {
    return { kind: null, media: null };
  }
  const kind = fileKinds.find((candidate) => fileContentTypes[candidate] === type);
  if (kind !== undefined) {
    return { kind, media: null };
  }
  const media = mediaKinds.find((candidate) => mediaContentTypes[candidate] === type);
  return media === undefined ? undefined : { kind: null, media };
};

/**
 * A `content-range` of bytes (`bytes <start>-<end>/<total>`) read
 * strictly, `undefined` for anything else (a `*` total included).
 */
const contentRangeOf = (header: string | null) => {
  const match = /^bytes (0|[1-9][0-9]{0,15})-(0|[1-9][0-9]{0,15})\/([1-9][0-9]{0,15})$/.exec(
    header?.trim() ?? "",
  );
  if (match === null) {
    return undefined;
  }
  const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return start <= end && end < total && Number.isSafeInteger(total)
    ? { start, end, total }
    : undefined;
};

/** What every file route can refuse with, besides a role and a bad request. */
export const fileRefusals = [
  noSuchWorkspace,
  noSuchChannel,
  noSuchFile,
  fileNotReady,
  tooManyUploads,
  tooManyOpenUploads,
  tooManyFileWrites,
  fileTypeBlocked,
  storagePoolFull,
];

export const makeServerApiTransport = ({ serverAddress, scheme, fetch }: ServerApiOptions) => {
  const origin = `${scheme}:/`;

  /**
   * Sends one request and, for a 200, reads its JSON body; with
   * `readRefusalBody`, also for a 400, 403, 404 or 409, to tell our
   * server's refusal from a proxy's page (`failureFor`). Every other
   * answer is decided by its status alone, so a body that stalls cannot
   * delay acting on a 401. The request and the body read are one promise
   * under one abort signal, so the timeout cancels both.
   */
  const send = (path: string, init: RequestOptions) =>
    Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* new ServerUnreachable({ reason: "no-server" });
      }
      const url = new URL(withDocKindsOnDocRoutes(path), serverAddress);
      return yield* Effect.tryPromise({
        try: async (signal): Promise<{ readonly status: number; readonly body: unknown }> => {
          const response = await fetch(url, {
            method: init.method,
            headers: { origin, accept: "application/json", ...init.headers },
            ...(init.body === undefined ? {} : { body: init.body }),
            credentials: "omit",
            // A redirect could carry the bearer token somewhere else.
            redirect: "error",
            signal,
          });
          const readBody =
            response.status === 200 ||
            (init.readRefusalBody === true && isRefusalStatus(response.status));
          if (!readBody) {
            // Not read, so let it go.
            response.body?.cancel().catch(() => {});
            return { status: response.status, body: undefined };
          }
          // A body that is not JSON is treated like no body.
          const body: unknown = await response.json().catch(() => undefined);
          return { status: response.status, body };
        },
        catch: () => new ServerUnreachable({ reason: "network" }),
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: init.timeout ?? requestTimeout,
        orElse: () => Effect.fail(new ServerUnreachable({ reason: "timeout" })),
      }),
    );

  /**
   * Sends a request to a route under `/api/workspaces` and decodes a 200's
   * body with `decode`. Any other answer fails as `failureFor` says, with
   * `refusals` (the 404s and 409 this route can answer) added to the 403
   * and 400 that every such route can.
   */
  const sendReadingRefusals = <A, Refusal extends { readonly _tag: RefusalTag } = never>(
    path: string,
    init: RequestOptions,
    refusals: ReadonlyArray<Refusal>,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
    /** What more a refusal's body says, read into the refusal (an emoji refusal's `reason`). */
    readDetails: <Failure>(failure: Failure, body: unknown) => Failure = (failure) => failure,
  ): Effect.Effect<A, WorkspaceCallFailure | Refusal> =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, { ...init, readRefusalBody: true });
      if (status !== 200) {
        return yield* Effect.fail(
          readDetails(
            withSentence(failureFor(status, body, [...notAllowedOrInvalid, ...refusals]), body),
            body,
          ),
        );
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

  /**
   * Starts a `GET` of a file's bytes at `path` and answers its headers,
   * leaving the body to the caller (see `FileBody`). A refusal's body is
   * read to tell our server's tag from a proxy's page, as
   * `sendReadingRefusals` does. The request has an abort controller of its
   * own, not the fiber's: the body outlives this call, and `cancel` or an
   * interruption before the headers stops it.
   */
  const openFileBody = <Refusal extends { readonly _tag: RefusalTag }>(
    path: string,
    token: string,
    refusals: ReadonlyArray<Refusal>,
    headersTimeout: Duration.Input = requestTimeout,
    /** What more a refusal's body says, read into the refusal (a Slack file's wait). */
    readRefusalDetails: (
      failure: NotSignedIn | ServerUnreachable | Refusal,
      body: unknown,
    ) => NotSignedIn | ServerUnreachable | Refusal = (failure) => failure,
    /** A single range of bytes to ask for, as a `range` header's value: a 206 is then taken too. */
    range?: string,
  ): Effect.Effect<FileBody, NotSignedIn | ServerUnreachable | Refusal> =>
    Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* new ServerUnreachable({ reason: "no-server" });
      }
      const url = new URL(withDocKindsOnDocRoutes(path), serverAddress);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const answer = yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(url, {
            method: "GET",
            // The bytes as they are, so the length is the file's.
            headers: {
              origin,
              accept: "*/*",
              "accept-encoding": "identity",
              ...(range === undefined ? {} : { range }),
              ...bearer(token),
            },
            credentials: "omit",
            // A redirect could carry the bearer token somewhere else.
            redirect: "error",
            signal: controller.signal,
          });
          if (
            (response.status === 200 || (range !== undefined && response.status === 206)) &&
            response.body !== null
          ) {
            return { status: response.status, response, body: undefined };
          }
          if (!isRefusalStatus(response.status)) {
            response.body?.cancel().catch(() => {});
            return { status: response.status, response: undefined, body: undefined };
          }
          const body: unknown = await response.json().catch(() => undefined);
          return { status: response.status, response: undefined, body };
        },
        catch: () => new ServerUnreachable({ reason: "network" }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: headersTimeout,
          orElse: () => Effect.fail(new ServerUnreachable({ reason: "timeout" })),
        }),
        Effect.onError(() => Effect.sync(cancel)),
      );
      const response = answer.response;
      const body = response?.body ?? null;
      if (response === undefined || body === null) {
        return yield* Effect.fail(
          readRefusalDetails(failureFor(answer.status, answer.body, refusals), answer.body),
        );
      }
      const typed = kindOfContentType(response.headers.get("content-type"));
      const length = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding");
      const exact = length !== null && /^(0|[1-9][0-9]{0,15})$/.test(length) ? Number(length) : NaN;
      // An encoded body is decoded on the way: its length is not the file's.
      const size =
        (encoding === null || encoding.trim().toLowerCase() === "identity") &&
        Number.isSafeInteger(exact)
          ? exact
          : undefined;
      // A 206 says which bytes it holds, and they are the body's whole length.
      const answeredRange =
        answer.status === 206 ? contentRangeOf(response.headers.get("content-range")) : undefined;
      if (
        typed === undefined ||
        (answer.status === 206 &&
          (answeredRange === undefined || size !== answeredRange.end - answeredRange.start + 1))
      ) {
        cancel();
        return yield* unexpectedAnswer;
      }
      return {
        kind: typed.kind,
        media: typed.media,
        size,
        ...(answeredRange === undefined ? {} : { range: answeredRange }),
        body: body as ReadableStream<Uint8Array>,
        cancel,
      } satisfies FileBody;
    });

  /**
   * Sends a request to a route under `/api/me`, which names no workspace,
   * and decodes a 200's body with `decode`. Any other answer fails as
   * `failureFor` says, with the one refusal these routes answer: a 400 for
   * a body they refuse (no role decides anything there).
   */
  const sendAccountRequest = <A>(
    path: string,
    init: RequestOptions,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ): Effect.Effect<A, NotSignedIn | InvalidWorkspaceRequest | ServerUnreachable> =>
    Effect.gen(function* () {
      const { status, body } = yield* send(path, { ...init, readRefusalBody: true });
      if (status !== 200) {
        return yield* failureFor(status, body, [invalidRequest]);
      }
      return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
    });

  /**
   * Sends an invite code request. A 404 `InviteNotFound` is the server's
   * one answer for a code that is unknown, expired, revoked or used up; a
   * 400 `InvalidWorkspaceRequest` means the code was not even a code, which
   * the invite page treats the same. Without those tags, either is an
   * unexpected answer (`failureFor`).
   */
  const sendForInviteCode = <A>(
    path: string,
    code: string,
    headers: Record<string, string>,
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ) =>
    Effect.gen(function* () {
      // A code that does not encode is not a code, which the server would
      // answer with a 400, so it fails the same way without being sent.
      const requestBody = yield* encodeInviteCode({ code }).pipe(
        Effect.mapError(() => new InviteNotFound({ message: "No such invite." })),
      );
      const { status, body } = yield* send(path, {
        ...jsonRequest("POST", JSON.stringify(requestBody), headers),
        readRefusalBody: true,
      });
      if (status === 200) {
        return yield* decode(body).pipe(Effect.mapError(() => unexpectedAnswer));
      }
      const failure = failureFor(status, body, [noSuchInvite, invalidRequest]);
      return yield* failure instanceof InvalidWorkspaceRequest ? noSuchInvite : failure;
    });

  return {
    send,
    sendReadingRefusals,
    openFileBody,
    sendAccountRequest,
    sendForInviteCode,
  };
};

export type ServerApiTransport = ReturnType<typeof makeServerApiTransport>;

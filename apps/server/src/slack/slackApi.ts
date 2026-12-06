import type { FileShareMessageEvent } from "@slack/types";
import { fileContentTypes, fileKinds } from "@zeke/shared/messageFileRules";
import { isSlackFileAddress } from "@zeke/shared/slackFiles";
import { slackPictureMaxBytes } from "@zeke/shared/slackPictures";
import { Duration, Effect, Option, Redacted, Schema } from "effect";
import { customEmojiMaxBytes } from "@zeke/shared/customEmojiNames";
import { workspaceIconKinds, workspaceIconMaxBytes } from "@zeke/shared/workspaceIcons";
import { readAtMost } from "../files/fileBodies.ts";
import {
  allowedBy,
  fetchPicture,
  followRedirects,
  type Picture,
  retryAfterSecondsOf,
  type PictureRules,
} from "../otherSiteFetch.ts";

/**
 * The one module that calls Slack's Web API (design decision 7): plain
 * `fetch`, no Slack client package, every answer decoded with a Schema.
 * Each method is one {@link callSlack}, which maps Slack's failures to the
 * tagged errors below; later layers add methods the same way. Tests hand
 * it the local stand-in for Slack (`test/fakeSlack.ts`) as `fetch`, never
 * the real one.
 *
 * Never log a token, a code, a name or an id from here: failures carry
 * Slack's error code at most, a fixed word from Slack's documents.
 */

/** Slack's Web API. */
export const slackApiBase = "https://slack.com/api/";

/** How long one call may take. */
const callTimeout = Duration.seconds(10);

/** Slack says the token no longer works: revoked, or its person or workspace is gone. */
export class SlackTokenRevoked extends Schema.TaggedError<
  SlackTokenRevoked,
  { readonly brand: unique symbol }
>()("SlackTokenRevoked", {}) {}

/** The token lacks a scope the method needs (an optional scope not granted). */
export class SlackMissingScope extends Schema.TaggedError<
  SlackMissingScope,
  { readonly brand: unique symbol }
>()("SlackMissingScope", {}) {}

/** The token's person cannot reach the channel: not in it, or it is gone. */
export class SlackNotInChannel extends Schema.TaggedError<
  SlackNotInChannel,
  { readonly brand: unique symbol }
>()("SlackNotInChannel", {}) {}

/**
 * Slack's rate limit for this method in this workspace: wait
 * `retryAfterSeconds` (Slack's `Retry-After`) before calling it again with
 * any token of the workspace (https://docs.slack.dev/apis/web-api/rate-limits).
 */
export class SlackRateLimited extends Schema.TaggedError<
  SlackRateLimited,
  { readonly brand: unique symbol }
>()("SlackRateLimited", { retryAfterSeconds: Schema.Int }) {}

/** Slack could not be reached or answered something unusable: no connection, a timeout, a 5xx. */
export class SlackUnavailable extends Schema.TaggedError<
  SlackUnavailable,
  { readonly brand: unique symbol }
>()("SlackUnavailable", {}) {}

/** Slack refused the call for another reason: `code` is Slack's error code. */
export class SlackRefused extends Schema.TaggedError<
  SlackRefused,
  { readonly brand: unique symbol }
>()("SlackRefused", { code: Schema.String }) {}

/**
 * A Slack picture Zeke will not serve: its address is not one of Slack's
 * picture hosts, it moved elsewhere, it is too large, it is not an image
 * of the four kinds, or the host did not answer. One failure for all: the
 * window shows the initial instead.
 */
export class SlackPictureRefused extends Schema.TaggedError<
  SlackPictureRefused,
  { readonly brand: unique symbol }
>()("SlackPictureRefused", {}) {}

/**
 * The hosts Slack serves people's and apps' pictures from, as its own
 * documents show them: `avatars.slack-edge.com`
 * (https://docs.slack.dev/reference/objects/user-object), `a.slack-edge.com`
 * (https://docs.slack.dev/reference/methods/users.list) and
 * `secure.gravatar.com` (https://docs.slack.dev/reference/events/user_change).
 * The server fetches a picture only from these, over `https`.
 */
export const slackPictureHosts: ReadonlySet<string> = new Set([
  "avatars.slack-edge.com",
  "a.slack-edge.com",
  "secure.gravatar.com",
]);

/** Whether `address` is an `https` address of one of {@link slackPictureHosts}. */
export const isSlackPictureAddress = (address: string) => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    slackPictureHosts.has(url.hostname)
  );
};

/**
 * How a Slack picture is fetched ({@link fetchPicture}): from
 * {@link slackPictureHosts} alone, at most two redirects, five seconds,
 * {@link slackPictureMaxBytes}, any of the four kinds.
 */
const slackPictureRules: PictureRules = {
  isAllowed: allowedBy(isSlackPictureAddress),
  kinds: fileKinds,
  maxBytes: slackPictureMaxBytes,
  redirects: 2,
  timeout: Duration.seconds(5),
};

/**
 * The host Slack serves custom emoji images from, as `emoji.list`'s own
 * example shows them (`https://emoji.slack-edge.com/T…/name/hash.png`,
 * https://docs.slack.dev/reference/methods/emoji.list). An import fetches
 * an emoji's image only from it, over `https`, with no token: the address
 * needs none. Any other address Slack gives is left out (`unsupported`).
 */
export const slackEmojiHosts: ReadonlySet<string> = new Set(["emoji.slack-edge.com"]);

/** Whether `address` is an `https` address of {@link slackEmojiHosts}, with no port or credentials. */
export const isSlackEmojiAddress = (address: string) => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    slackEmojiHosts.has(url.hostname)
  );
};

/**
 * A custom emoji's image an import does not take: `too-large`, it says or
 * holds more than `customEmojiMaxBytes`; `unsupported`, it moved off
 * Slack's emoji host or too many times; `failed`, no answer, or one that
 * is not the image; `rate-limited`, the host asked to wait
 * (`retryAfterSeconds`).
 */
export class SlackEmojiImageRefused extends Schema.TaggedError<
  SlackEmojiImageRefused,
  { readonly brand: unique symbol }
>()("SlackEmojiImageRefused", {
  reason: Schema.Literals(["too-large", "unsupported", "failed", "rate-limited"]),
  retryAfterSeconds: Schema.Number,
}) {}

/** How long one emoji image's fetch may take, its redirects included. */
const emojiImageTimeout = Duration.seconds(5);

/** At most this many redirects, each to {@link slackEmojiHosts}. */
const emojiImageRedirects = 2;

/**
 * A Slack file whose bytes Zeke will not read: its address is not one of
 * Slack's file hosts, it moved elsewhere or too many times, or the host
 * answered something other than the file. One failure for all: the file
 * stays in Slack.
 */
export class SlackFileRefused extends Schema.TaggedError<
  SlackFileRefused,
  { readonly brand: unique symbol }
>()("SlackFileRefused", {}) {}

/** The most redirects a file's bytes may take, each to one of Slack's file hosts. */
const fileRedirects = 3;

/** How long Slack's file host may take to start answering. */
const fileAnswerTimeout = Duration.seconds(30);

/** A Slack file's bytes as its host answers them: read by the caller, at most what it bounds. */
export interface SlackFileBody {
  readonly body: ReadableStream<Uint8Array>;
  /** The host's `content-length`, `null` when it gave none. */
  readonly length: number | null;
}

/**
 * Fetches a hosted Slack file's bytes (see {@link SlackApi.downloadFile}):
 * `https` on Slack's file hosts only (`isSlackFileAddress`), the token in
 * the `Authorization` header, redirects followed by hand at most
 * {@link fileRedirects} times and only to those hosts, so the token never
 * goes anywhere else (https://docs.slack.dev/messaging/working-with-files).
 * A `content-length` past `maxBytes` is refused before the body; the
 * caller still bounds what it reads, since a host may send more than it
 * says.
 */
const fetchSlackFile = (
  fetch: typeof globalThis.fetch,
  token: Redacted.Redacted,
  address: string,
  maxBytes: number,
): Effect.Effect<SlackFileBody, SlackFileRefused | SlackRateLimited | SlackUnavailable> =>
  Effect.gen(function* () {
    const answer = yield* Effect.tryPromise({
      try: async (signal) => {
        let url = address;
        for (let hop = 0; hop <= fileRedirects; hop += 1) {
          if (!isSlackFileAddress(url)) {
            return { kind: "refused" } as const;
          }
          const response = await fetch(url, {
            method: "GET",
            // The bytes as they are: a compressed answer's `content-length`
            // would not be the file's size.
            headers: {
              authorization: `Bearer ${Redacted.value(token)}`,
              "accept-encoding": "identity",
            },
            credentials: "omit",
            redirect: "manual",
            signal,
          });
          if (signal.aborted) {
            // Given up (a deadline ran out) just as the host answered: free
            // the connection, whose answer nobody will read.
            await response.body?.cancel().catch(() => {});
            return { kind: "refused" } as const;
          }
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            await response.body?.cancel().catch(() => {});
            if (location === null) {
              return { kind: "refused" } as const;
            }
            url = new URL(location, url).href;
            continue;
          }
          if (response.status === 429) {
            await response.body?.cancel().catch(() => {});
            return {
              kind: "rate-limited",
              retryAfter: response.headers.get("retry-after"),
            } as const;
          }
          if (response.status >= 500) {
            await response.body?.cancel().catch(() => {});
            return { kind: "unavailable" } as const;
          }
          if (response.status !== 200 || response.body === null) {
            await response.body?.cancel().catch(() => {});
            return { kind: "refused" } as const;
          }
          const header = response.headers.get("content-length");
          const length = header === null ? null : Number(header);
          if (length !== null && (!Number.isSafeInteger(length) || length > maxBytes)) {
            await response.body.cancel().catch(() => {});
            return { kind: "refused" } as const;
          }
          // Given up after this answer but before Effect took it: the
          // answer is dropped, so its body is cancelled here.
          const body = response.body;
          signal.addEventListener("abort", () => void body.cancel().catch(() => {}), {
            once: true,
          });
          return { kind: "body", body, length } as const;
        }
        return { kind: "refused" } as const;
      },
      catch: () => new SlackUnavailable(),
    }).pipe(
      Effect.timeoutOrElse({
        duration: fileAnswerTimeout,
        orElse: () => Effect.fail(new SlackUnavailable()),
      }),
    );
    switch (answer.kind) {
      case "body":
        return { body: answer.body, length: answer.length };
      case "rate-limited":
        return yield* new SlackRateLimited({
          retryAfterSeconds: retryAfterSecondsOf(answer.retryAfter),
        });
      case "unavailable":
        return yield* new SlackUnavailable();
      default:
        return yield* new SlackFileRefused();
    }
  });

/**
 * How long sending one file's bytes to Slack may take: 12 minutes, so a
 * file of Zeke's limit, 1 GiB, goes over a link of about 1.5 MiB/s. It
 * runs alone in a step of the history queue, whose consumer has 15
 * minutes of wall time, under the uploads' claim of 15 minutes
 * (`uploadsLeaseMinutes` in `@zeke/db`'s `slackOutbound.ts`): the step's
 * other calls (the upload address, the store's read, the record) fit in
 * the 3 minutes left. Slack's own limit is 1 GB, which this code reads as
 * decimal: a file between 1 GB and 1 GiB Slack refuses shows as
 * `file-refused`, as any file Slack refuses.
 */
const uploadTimeout = Duration.minutes(12);

/**
 * Sends a file's bytes to the upload address `files.getUploadURLExternal`
 * answered (https://docs.slack.dev/reference/methods/files.getUploadURLExternal):
 * a `POST` of the raw bytes, `https` on Slack's file hosts only, no
 * token (the address is the ticket), no redirect followed. A 200 means it
 * went; any other answer is Slack's refusal of the bytes. The body is
 * streamed through with its exact length (`FixedLengthStream` in a
 * Worker), never held whole.
 */
const sendSlackUpload = (
  fetch: typeof globalThis.fetch,
  address: string,
  body: ReadableStream<Uint8Array>,
  length: number,
): Effect.Effect<void, SlackRefused | SlackUnavailable> =>
  Effect.gen(function* () {
    if (!isSlackFileAddress(address)) {
      yield* Effect.promise(() => body.cancel().catch(() => {}));
      return yield* new SlackRefused({ code: "upload_url_refused" });
    }
    const status = yield* Effect.tryPromise({
      try: async (signal) => {
        const sized = exactLength(body, length);
        const response = await fetch(address, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: sized,
          credentials: "omit",
          redirect: "manual",
          signal,
          // Node's `fetch` (the tests') needs it for a streamed body.
          ...({ duplex: "half" } as Record<string, unknown>),
        });
        await response.body?.cancel().catch(() => {});
        return response.status;
      },
      catch: () => new SlackUnavailable(),
    }).pipe(
      Effect.timeoutOrElse({
        duration: uploadTimeout,
        orElse: () => Effect.fail(new SlackUnavailable()),
      }),
    );
    // A redirect is never followed: the address was not where the bytes go.
    return yield* status === 200
      ? Effect.void
      : status >= 500 || status === 429
        ? Effect.fail(new SlackUnavailable())
        : status >= 300 && status < 400
          ? Effect.fail(new SlackRefused({ code: "upload_url_refused" }))
          : Effect.fail(new SlackRefused({ code: "upload_refused" }));
  });

/**
 * `body` held to exactly `length` bytes, with that length known to the
 * Worker: a Worker's `fetch` then sends a `content-length`, and a
 * response streams with it (`FixedLengthStream`, a Workers global, which
 * errors when the body holds more or fewer bytes). Elsewhere (the tests'
 * Node) a plain transform that errors the same way: at the first byte
 * past `length`, or at the end when fewer came. Nothing is buffered.
 */
export const exactLength = (
  body: ReadableStream<Uint8Array>,
  length: number,
): ReadableStream<Uint8Array> => {
  const Fixed: unknown = Reflect.get(globalThis, "FixedLengthStream");
  if (isLengthStream(Fixed)) {
    return body.pipeThrough(new Fixed(length));
  }
  let received = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        received += chunk.byteLength;
        if (received > length) {
          controller.error(new Error("The body holds more bytes than its length."));
          return;
        }
        controller.enqueue(chunk);
      },
      flush: (controller) => {
        if (received !== length) {
          controller.error(new Error("The body holds fewer bytes than its length."));
        }
      },
    }),
  );
};

/** Whether `value` is the Workers' `FixedLengthStream`: a constructor. */
const isLengthStream = (
  value: unknown,
): value is new (length: number) => TransformStream<Uint8Array, Uint8Array> =>
  typeof value === "function";

export type SlackCallFailure =
  | SlackTokenRevoked
  | SlackMissingScope
  | SlackNotInChannel
  | SlackRateLimited
  | SlackUnavailable
  | SlackRefused;

/** A failure in a fixed word, for a log line: never its details. */
export const slackFailureName = (failure: SlackCallFailure) => {
  if (failure instanceof SlackTokenRevoked) return "token revoked";
  if (failure instanceof SlackMissingScope) return "missing scope";
  if (failure instanceof SlackNotInChannel) return "not in channel";
  if (failure instanceof SlackRateLimited) return "rate limited";
  if (failure instanceof SlackUnavailable) return "unavailable";
  return "refused";
};

const revokedCodes = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "not_authed",
  "token_expired",
]);

const notInChannelCodes = new Set(["not_in_channel", "channel_not_found"]);

/**
 * Codes Slack answers with HTTP 200 and `ok: false` for its own passing
 * trouble (the Errors tables of
 * https://docs.slack.dev/reference/methods/chat.postMessage and
 * https://docs.slack.dev/reference/methods/chat.update): Slack out of
 * reach, as an HTTP 5xx is. For `fatal_error` and `internal_error` Slack
 * warns that part of the call may have succeeded, so a post taken for out
 * of reach is `unknown` and looked for, never a refusal that forgets what
 * it sent.
 */
const unavailableCodes = new Set([
  "fatal_error",
  "internal_error",
  "service_unavailable",
  "request_timeout",
  "update_failed",
]);

/** The failure an `ok: false` answer's `error` code stands for. */
const failureOfCode = (code: string, retryAfter: string | null): SlackCallFailure => {
  if (revokedCodes.has(code)) return new SlackTokenRevoked();
  if (code === "missing_scope") return new SlackMissingScope();
  if (notInChannelCodes.has(code)) return new SlackNotInChannel();
  if (code === "ratelimited")
    return new SlackRateLimited({ retryAfterSeconds: retryAfterSecondsOf(retryAfter) });
  if (unavailableCodes.has(code)) return new SlackUnavailable();
  // Slack's codes are short lowercase words; anything else is not one.
  return new SlackRefused({ code: /^[a-z0-9_.]{1,64}$/.test(code) ? code : "unknown" });
};

const SlackFailureAnswer = Schema.Struct({ ok: Schema.Literal(false), error: Schema.String });
const decodeFailureAnswer = Schema.decodeUnknownOption(SlackFailureAnswer);

/** How a call proves who is calling: a user token, or the app's client id and secret. */
export type SlackCredentials =
  | { readonly kind: "token"; readonly token: Redacted.Redacted }
  | {
      readonly kind: "client";
      readonly clientId: Redacted.Redacted;
      readonly clientSecret: Redacted.Redacted;
    };

const authorizationOf = (credentials: SlackCredentials) =>
  credentials.kind === "token"
    ? `Bearer ${Redacted.value(credentials.token)}`
    : `Basic ${btoa(`${Redacted.value(credentials.clientId)}:${Redacted.value(credentials.clientSecret)}`)}`;

/**
 * Calls `method` with a form body, as every method layer 1 uses takes
 * one, and decodes an `ok: true` answer with `answer`. The token (or the
 * app's credentials, for `oauth.v2.access`, as Slack recommends) goes in
 * the `Authorization` header, never in the body or the address.
 *
 * - HTTP 429: {@link SlackRateLimited} with Slack's `Retry-After`.
 * - No answer, a timeout, a redirect, a 5xx, any other status or a body
 *   that is not JSON: {@link SlackUnavailable}.
 * - `ok: false`: the tagged error of its `error` code.
 * - `ok: true` that does not decode: {@link SlackUnavailable}.
 */
export const callSlack = <A>(
  fetch: typeof globalThis.fetch,
  method: string,
  credentials: SlackCredentials,
  form: Readonly<Record<string, string>>,
  answer: Schema.Decoder<A>,
): Effect.Effect<A, SlackCallFailure> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const reply = await fetch(`${slackApiBase}${method}`, {
          method: "POST",
          headers: {
            authorization: authorizationOf(credentials),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(form).toString(),
          // A redirect could carry the token elsewhere. Workers refuse
          // `redirect: "error"`, so a redirect is answered as unavailable.
          redirect: "manual",
          signal,
        });
        const body: unknown =
          reply.status === 200 ? await reply.json().catch(() => undefined) : undefined;
        if (reply.status !== 200) {
          await reply.body?.cancel().catch(() => {});
        }
        return { status: reply.status, retryAfter: reply.headers.get("retry-after"), body };
      },
      catch: () => new SlackUnavailable(),
    }).pipe(
      Effect.timeoutOrElse({
        duration: callTimeout,
        orElse: () => Effect.fail(new SlackUnavailable()),
      }),
    );
    if (response.status === 429) {
      return yield* new SlackRateLimited({
        retryAfterSeconds: retryAfterSecondsOf(response.retryAfter),
      });
    }
    if (response.status !== 200 || response.body === undefined) {
      return yield* new SlackUnavailable();
    }
    const failed = decodeFailureAnswer(response.body);
    if (Option.isSome(failed)) {
      return yield* failureOfCode(failed.value.error, response.retryAfter);
    }
    return yield* Schema.decodeUnknownEffect(answer)(response.body).pipe(
      Effect.mapError(() => new SlackUnavailable()),
    );
  });

const OAuthAccessAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  // The bot's grant, beside the person's, only when `scope=` asked for it
  // (https://docs.slack.dev/authentication/installing-with-oauth).
  // A `null` reads as absent.
  access_token: Schema.optional(Schema.NullOr(Schema.String)),
  token_type: Schema.optional(Schema.NullOr(Schema.String)),
  scope: Schema.optional(Schema.NullOr(Schema.String)),
  bot_user_id: Schema.optional(Schema.NullOr(Schema.String)),
  app_id: Schema.optional(Schema.NullOr(Schema.String)),
  refresh_token: Schema.optional(Schema.NullOr(Schema.String)),
  expires_in: Schema.optional(Schema.NullOr(Schema.Number)),
  // `null` for an install on a whole Enterprise organisation
  // (`is_enterprise_install`), which the manifest does not allow.
  team: Schema.NullOr(
    Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
  authed_user: Schema.Struct({
    id: Schema.String,
    scope: Schema.optional(Schema.String),
    access_token: Schema.String,
    token_type: Schema.optional(Schema.String),
    // Only with token rotation on, which Zeke refuses.
    refresh_token: Schema.optional(Schema.NullOr(Schema.String)),
    expires_in: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
});

/** A field Slack sent with a value: `null` and absent are the same. */
const isPresent = (value: unknown) => value !== undefined && value !== null;

const AuthTestAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  team: Schema.optional(Schema.String),
  team_id: Schema.String,
  user_id: Schema.String,
  // Only for a bot token.
  bot_id: Schema.optional(Schema.String),
});

/** `emoji.list`: each value is read on its own, so one Slack changed the shape of is skipped. */
const EmojiListAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  emoji: Schema.Record(Schema.String, Schema.Unknown),
});

/**
 * Fetches one emoji image (see `SlackApi.emojiImage`) through the one loop
 * of another site's fetch (`followRedirects`), its body read to the cap.
 */
const fetchEmojiImage = (
  fetch: typeof globalThis.fetch,
  address: string,
): Effect.Effect<Uint8Array, SlackEmojiImageRefused> =>
  followRedirects(fetch, address, {
    isAllowed: allowedBy(isSlackEmojiAddress),
    redirects: emojiImageRedirects,
    accept: fileKinds.map((kind) => fileContentTypes[kind]).join(", "),
    maxBytes: customEmojiMaxBytes,
  }).pipe(
    Effect.mapError(
      (refusal) =>
        new SlackEmojiImageRefused({
          reason: refusal.reason === "not-allowed" ? "unsupported" : refusal.reason,
          retryAfterSeconds: refusal.retryAfterSeconds ?? 0,
        }),
    ),
    Effect.flatMap(({ response }) =>
      response.body === null
        ? Effect.fail(new SlackEmojiImageRefused({ reason: "failed", retryAfterSeconds: 0 }))
        : readAtMost(response.body, customEmojiMaxBytes).pipe(
            Effect.flatMap((bytes) =>
              Option.isNone(bytes)
                ? Effect.fail(
                    new SlackEmojiImageRefused({ reason: "too-large", retryAfterSeconds: 0 }),
                  )
                : Effect.succeed(bytes.value),
            ),
          ),
    ),
    Effect.timeoutOrElse({
      duration: emojiImageTimeout,
      orElse: () =>
        Effect.fail(new SlackEmojiImageRefused({ reason: "failed", retryAfterSeconds: 0 })),
    }),
  );

const RevokeAnswer = Schema.Struct({ ok: Schema.Literal(true) });

/**
 * `users.list`: each member is decoded on its own later
 * (`slackUsers.ts`), so one Slack changed the shape of skips that person
 * only.
 */
const UsersListAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  members: Schema.Array(Schema.Unknown),
  response_metadata: Schema.optional(
    Schema.Struct({ next_cursor: Schema.optional(Schema.String) }),
  ),
});

/**
 * `conversations.list` and `users.conversations`: each channel is decoded
 * on its own later (`slackChannelsRead.ts`), so one Slack changed the
 * shape of skips that channel only.
 */
const ConversationsAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  channels: Schema.Array(Schema.Unknown),
  response_metadata: Schema.optional(
    Schema.Struct({ next_cursor: Schema.optional(Schema.String) }),
  ),
});

/** `conversations.history` with `limit=1`: only the newest message's `ts` is read. */
const HistoryAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  messages: Schema.Array(Schema.Struct({ ts: Schema.String })),
});

const UserInfoAnswer = Schema.Struct({ ok: Schema.Literal(true), user: Schema.Unknown });

const optionalText = Schema.optional(Schema.NullOr(Schema.String));

const BotInfoAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  bot: Schema.Struct({
    id: Schema.String,
    name: optionalText,
    app_id: optionalText,
    user_id: optionalText,
    deleted: Schema.optional(Schema.NullOr(Schema.Boolean)),
    icons: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ image_72: optionalText, image_48: optionalText, image_36: optionalText }),
      ),
    ),
  }),
});

const OneMessageAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  messages: Schema.Array(Schema.Unknown),
});

/** A page of messages with Slack's `has_more` and next cursor. */
const MessagesPageAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  messages: Schema.Array(Schema.Unknown),
  has_more: Schema.optional(Schema.Boolean),
  response_metadata: Schema.optional(
    Schema.Struct({ next_cursor: Schema.optional(Schema.String) }),
  ),
});

const PermalinkAnswer = Schema.Struct({ ok: Schema.Literal(true), permalink: Schema.String });

/** `chat.postMessage`'s answer: the posted message's `ts` (https://docs.slack.dev/reference/methods/chat.postMessage). */
const PostMessageAnswer = Schema.Struct({ ok: Schema.Literal(true), ts: Schema.String });

/** An answer of which only `ok` is read. */
const OkAnswer = Schema.Struct({ ok: Schema.Literal(true) });

/** `conversations.create`'s answer (https://docs.slack.dev/reference/methods/conversations.create). */
const CreateChannelAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  channel: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    is_private: Schema.optional(Schema.Boolean),
    created: Schema.optional(Schema.Unknown),
    creator: Schema.optional(Schema.Unknown),
  }),
});

/** `conversations.inviteShared`'s answer (https://docs.slack.dev/reference/methods/conversations.inviteShared). */
const InviteSharedAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  invite_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  is_legacy_shared_channel: Schema.optional(Schema.Boolean),
});

const ChannelInfoAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  channel: Schema.Struct({
    id: Schema.String,
    // Read loosely, as `conversations.list`'s objects are: what auto-sync
    // keeps of a channel Slack's `channel_created` named.
    name: Schema.optional(Schema.Unknown),
    user: Schema.optional(Schema.Unknown),
    created: Schema.optional(Schema.Unknown),
    creator: Schema.optional(Schema.Unknown),
    is_group: Schema.optional(Schema.Unknown),
    is_im: Schema.optional(Schema.Unknown),
    is_mpim: Schema.optional(Schema.Unknown),
    is_shared: Schema.optional(Schema.Unknown),
    is_org_shared: Schema.optional(Schema.Unknown),
    is_ext_shared: Schema.optional(Schema.Unknown),
    is_pending_ext_shared: Schema.optional(Schema.Unknown),
    is_private: Schema.optional(Schema.Boolean),
    is_archived: Schema.optional(Schema.Boolean),
    is_deleted: Schema.optional(Schema.Boolean),
    // Read loosely: anything but a string (a boolean) reads as not said.
    last_read: Schema.optional(Schema.Unknown),
    is_member: Schema.optional(Schema.Unknown),
  }),
});

/**
 * The fields of Slack's file object Zeke reads, named as `@slack/types`
 * names them (https://docs.slack.dev/reference/objects/file-object).
 */
type SlackFileObject = NonNullable<FileShareMessageEvent["files"]>[number];
type SlackFileFieldName = keyof SlackFileObject | "file_access";
export const slackFileFieldsRead = [
  "id",
  "name",
  "title",
  "size",
  "mode",
  "is_external",
  "url_private_download",
  "permalink",
  "thumb_480",
  "thumb_360",
  "shares",
  "channels",
  "groups",
  "file_access",
] as const satisfies ReadonlyArray<SlackFileFieldName>;

/** A file object as `files.info` answers it, with only {@link readFileFields}. */
const FileInfoAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  file: Schema.Struct({
    id: Schema.String,
    name: optionalText,
    title: optionalText,
    size: Schema.optional(Schema.NullOr(Schema.Number)),
    mode: optionalText,
    is_external: Schema.optional(Schema.NullOr(Schema.Boolean)),
    url_private_download: optionalText,
    permalink: optionalText,
    thumb_480: optionalText,
    thumb_360: optionalText,
    shares: Schema.optional(Schema.NullOr(Schema.Unknown)),
    channels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    groups: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    file_access: optionalText,
  }),
});

const UploadUrlAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  upload_url: Schema.String,
  file_id: Schema.String,
});

const TeamInfoAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  team: Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.String) }),
});

/**
 * `team.info`'s `team.icon` (https://docs.slack.dev/reference/methods/team.info):
 * the picture's addresses by size, and `image_default` when it is Slack's
 * own picture for a workspace that chose none. Every field is optional:
 * an answer without them means no picture.
 */
const TeamIconAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  team: Schema.Struct({
    icon: Schema.optional(
      Schema.Struct({
        image_default: Schema.optional(Schema.Boolean),
        image_230: Schema.optional(Schema.String),
        image_132: Schema.optional(Schema.String),
      }),
    ),
  }),
});

/**
 * How a Slack workspace's picture is fetched ({@link fetchPicture}): from
 * {@link slackPictureHosts} alone (`avatars.slack-edge.com` serves
 * workspace pictures), at most two redirects, ten seconds,
 * `workspaceIconMaxBytes`, a PNG, JPEG or WebP by its bytes.
 */
const slackTeamIconRules: PictureRules = {
  isAllowed: allowedBy(isSlackPictureAddress),
  kinds: workspaceIconKinds,
  maxBytes: workspaceIconMaxBytes,
  redirects: 2,
  timeout: Duration.seconds(10),
};

const ConversationMembersAnswer = Schema.Struct({
  ok: Schema.Literal(true),
  members: Schema.Array(Schema.String),
  response_metadata: Schema.optional(
    Schema.Struct({ next_cursor: Schema.optional(Schema.String) }),
  ),
});

/** What `oauth.v2.access` gave for a user-scope-only install. */
export interface SlackUserGrant {
  /**
   * `null` for an install on a whole Enterprise organisation, which names
   * no workspace (https://docs.slack.dev/authentication/installing-with-oauth):
   * Zeke refuses it and revokes the token.
   */
  readonly teamId: string | null;
  /** Not every answer names the team; `auth.test` does. */
  readonly teamName: string | null;
  readonly slackUserId: string;
  readonly scopes: string;
  readonly token: Redacted.Redacted;
  /** The person's token carries `refresh_token` or `expires_in` (token rotation is on). */
  readonly rotating: boolean;
  /**
   * The Zeke Sync bot's token, when Slack gave one (the top-level
   * `access_token` of `token_type` `bot`, asked with `scope=`), with its
   * Slack user (`bot_user_id`, when Slack said it), the app (`app_id`)
   * and its scopes. `rotating`: the grant carries `refresh_token` or
   * `expires_in` (token rotation is on), which Zeke refuses.
   */
  readonly bot?: {
    readonly token: Redacted.Redacted;
    readonly botUserId: string | null;
    readonly appId: string | null;
    readonly scopes: string;
    readonly rotating: boolean;
  };
}

/** The methods of Slack's Web API that Zeke calls, over one `fetch`. */
export interface SlackApi {
  /**
   * A person's or an app's Slack picture at `address`, as Slack gave it in
   * `users.info`, `users.list` or `bots.info`: an image of at most
   * `slackPictureMaxBytes`, PNG, JPEG, GIF or WebP by its first bytes,
   * fetched only from {@link slackPictureHosts}. Not a Web API call, and no
   * token: Slack's picture addresses need none.
   */
  readonly picture: (address: string) => Effect.Effect<Picture, SlackPictureRefused>;
  /**
   * `emoji.list`: the Slack workspace's custom emoji, each name with its
   * image's address or `alias:<name>`. Tier 2, `emoji:read`
   * (https://docs.slack.dev/reference/methods/emoji.list). One answer, no
   * pages: the method takes no `limit` or `cursor` and its answer has no
   * `response_metadata.next_cursor` (checked against Slack's page on
   * 2026-12-03); if Slack ever adds them, the import must page through
   * them, resumable from its own state.
   */
  readonly listEmoji: (
    token: Redacted.Redacted,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: string; readonly value: string }>,
    SlackCallFailure
  >;
  /**
   * A custom emoji's image at `address`, as `emoji.list` gave it: only from
   * {@link slackEmojiHosts}, redirects followed by hand within them, at
   * most `customEmojiMaxBytes` (refused past them, never read whole), no
   * token. Its kind and size are the caller's to read from the bytes.
   */
  readonly emojiImage: (address: string) => Effect.Effect<Uint8Array, SlackEmojiImageRefused>;
  /**
   * `oauth.v2.access`: exchanges the code Slack sent the browser back with
   * for the person's user token, with the same `redirect_uri` the
   * authorize address named (https://docs.slack.dev/reference/methods/oauth.v2.access).
   */
  readonly exchangeCode: (input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: Redacted.Redacted;
    readonly clientSecret: Redacted.Redacted;
  }) => Effect.Effect<SlackUserGrant, SlackCallFailure>;
  /**
   * `auth.test`: whose token it is, and the Slack workspace's name
   * (https://docs.slack.dev/reference/methods/auth.test).
   */
  readonly testAuth: (token: Redacted.Redacted) => Effect.Effect<
    {
      readonly teamId: string;
      readonly teamName: string | null;
      readonly slackUserId: string;
      /** The bot's id, for a bot token. */
      readonly botId: string | null;
    },
    SlackCallFailure
  >;
  /** `auth.revoke`: ends the token at Slack (https://docs.slack.dev/reference/methods/auth.revoke). */
  readonly revoke: (token: Redacted.Redacted) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `users.list`: one page of the Slack workspace's people, deleted ones
   * included, and the next page's cursor (`null` after the last). Tier 2,
   * `users:read`; emails need `users:read.email`
   * (https://docs.slack.dev/reference/methods/users.list).
   */
  readonly listUsers: (
    token: Redacted.Redacted,
    page: { readonly cursor: string | null; readonly limit: number },
  ) => Effect.Effect<
    { readonly members: ReadonlyArray<unknown>; readonly nextCursor: string | null },
    SlackCallFailure
  >;
  /**
   * `team.info` with `team`: a Slack workspace's name, here another
   * company's, for its people in a shared channel. Tier 3, `team:read`
   * (https://docs.slack.dev/reference/methods/team.info).
   */
  readonly teamName: (
    token: Redacted.Redacted,
    teamId: string,
  ) => Effect.Effect<string | null, SlackCallFailure>;
  /**
   * `team.info` without `team`: the address of the token's own Slack
   * workspace's picture, its 230-pixel one or else its 132-pixel one, or
   * `null` when it has none or only Slack's default (`image_default`).
   * Tier 3, `team:read`.
   */
  readonly teamIconAddress: (
    token: Redacted.Redacted,
  ) => Effect.Effect<string | null, SlackCallFailure>;
  /**
   * A Slack workspace's picture at `address`, as `teamIconAddress` gave
   * it: only from {@link slackPictureHosts}, redirects followed by hand
   * within them, at most `workspaceIconMaxBytes`, a PNG, JPEG or WebP by
   * its bytes, no token.
   */
  readonly teamIconImage: (address: string) => Effect.Effect<Picture, SlackPictureRefused>;
  /**
   * `conversations.list` with `types=public_channel,private_channel` and
   * `exclude_archived=true`: one page of the public channels, and the
   * private ones the token's person is in, with `num_members`. Tier 2,
   * `channels:read` and `groups:read`
   * (https://docs.slack.dev/reference/methods/conversations.list).
   */
  readonly listChannels: (
    token: Redacted.Redacted,
    page: { readonly cursor: string | null; readonly limit: number },
  ) => Effect.Effect<SlackChannelsAnswer, SlackCallFailure>;
  /**
   * `users.conversations` with `types=public_channel,private_channel`:
   * one page of every channel the token's person is in, archived ones
   * included; Slack leaves out `num_members` and `is_member` here. Tier 3,
   * `channels:read` and `groups:read`
   * (https://docs.slack.dev/reference/methods/users.conversations).
   */
  readonly listOwnChannels: (
    token: Redacted.Redacted,
    page: { readonly cursor: string | null; readonly limit: number },
  ) => Effect.Effect<SlackChannelsAnswer, SlackCallFailure>;
  /**
   * `users.conversations` with `types=im,mpim&exclude_archived=true`: one
   * page of the token's person's own 1:1 and group DMs. Tier 3,
   * `im:read` and `mpim:read`. Never called with the bot's token.
   */
  readonly listOwnDms: (
    token: Redacted.Redacted,
    page: { readonly cursor: string | null; readonly limit: number },
  ) => Effect.Effect<SlackChannelsAnswer, SlackCallFailure>;
  /**
   * `conversations.members`: one page of Slack user IDs in a conversation
   * (used for `mpim` group DM participant resolution). Tier 4, `mpim:read`.
   */
  readonly listConversationMembers: (
    token: Redacted.Redacted,
    slackChannelId: string,
    page: { readonly cursor: string | null; readonly limit: number },
  ) => Effect.Effect<
    { readonly members: ReadonlyArray<string>; readonly nextCursor: string | null },
    SlackCallFailure
  >;
  /**
   * `conversations.history` with `limit=1`: the `ts` of the channel's
   * newest message, or `null` for an empty channel. Tier 3,
   * `channels:history` and `groups:history`; a user token reads every
   * public channel and the private ones its person is in
   * (https://docs.slack.dev/reference/methods/conversations.history).
   */
  readonly newestMessageTs: (
    token: Redacted.Redacted,
    slackChannelId: string,
  ) => Effect.Effect<string | null, SlackCallFailure>;
  /**
   * `users.info`: one person's user object, people of another company in
   * a shared channel included ("Use users.info to retrieve additional
   * information on cross-team user ID not found in users.list",
   * https://docs.slack.dev/apis/slack-connect). Tier 4, `users:read`
   * (https://docs.slack.dev/reference/methods/users.info).
   */
  readonly userInfo: (
    token: Redacted.Redacted,
    slackUserId: string,
  ) => Effect.Effect<unknown, SlackCallFailure>;
  /**
   * `bots.info` with `bot`: a bot's name, app, own user and icons. Tier 3,
   * `users:read` (https://docs.slack.dev/reference/methods/bots.info).
   */
  readonly botInfo: (
    token: Redacted.Redacted,
    botId: string,
  ) => Effect.Effect<SlackBot, SlackCallFailure>;
  /**
   * One message of a channel by its `ts`, as Slack's guide reads one:
   * `conversations.history` with `latest` the `ts`, `inclusive` and
   * `limit=1`; `null` when that is not the message (deleted, or a reply,
   * which only `conversations.replies` gives). With `threadTs`, the reply
   * from `conversations.replies` instead. Tier 3, `channels:history` and
   * `groups:history`
   * (https://docs.slack.dev/reference/methods/conversations.history,
   * https://docs.slack.dev/reference/methods/conversations.replies).
   */
  readonly messageAt: (
    token: Redacted.Redacted,
    input: { readonly slackChannelId: string; readonly ts: string; readonly threadTs?: string },
  ) => Effect.Effect<unknown, SlackCallFailure>;
  /**
   * `conversations.history` by time, for the history copy: the messages
   * of the main list at or before `latest` (`inclusive`) and after
   * `oldest`, newest first, at most `limit` (Slack recommends no more
   * than 200), and whether more are older. Tier 3 for internal and
   * Marketplace apps; a commercially distributed app outside the
   * Marketplace ("unlisted") gets one call a minute and at most 15
   * messages a call, whatever `limit` asks
   * (https://docs.slack.dev/reference/methods/conversations.history,
   * https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps).
   * The copy reads as many as Slack answers and waits out `Retry-After`.
   */
  readonly historyPage: (
    token: Redacted.Redacted,
    input: {
      readonly slackChannelId: string;
      readonly latest: string;
      readonly inclusive: boolean;
      readonly oldest: string;
      readonly limit: number;
    },
  ) => Effect.Effect<SlackMessagesPage, SlackCallFailure>;
  /**
   * `conversations.replies`: a thread's messages in order, after `oldest`
   * and before `latest` (both left out: `inclusive` would take both; no
   * `latest` reads to the thread's newest), at most `limit`, and the next
   * page's cursor. Tier 3, or for an unlisted app one call a minute and at
   * most 15 messages a call, as the history
   * (https://docs.slack.dev/reference/methods/conversations.replies,
   * https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps).
   */
  readonly repliesPage: (
    token: Redacted.Redacted,
    input: {
      readonly slackChannelId: string;
      readonly threadTs: string;
      readonly oldest: string;
      readonly latest: string | null;
      readonly limit: number;
      readonly cursor: string | null;
    },
  ) => Effect.Effect<SlackMessagesPage, SlackCallFailure>;
  /**
   * `chat.getPermalink`: a message's Slack address. No scope
   * (https://docs.slack.dev/reference/methods/chat.getPermalink).
   */
  readonly permalink: (
    token: Redacted.Redacted,
    input: { readonly slackChannelId: string; readonly ts: string },
  ) => Effect.Effect<string, SlackCallFailure>;
  /**
   * `conversations.info`: whether a channel is private and archived now,
   * and the token's person's read cursor there (`last_read`, "the
   * timestamp for the last message the calling user has read in this
   * channel", https://docs.slack.dev/reference/objects/conversation-object),
   * `null` when the answer does not carry it. Tier 3, `channels:read` and
   * `groups:read` (https://docs.slack.dev/reference/methods/conversations.info).
   */
  readonly channelInfo: (
    token: Redacted.Redacted,
    slackChannelId: string,
  ) => Effect.Effect<
    {
      readonly isPrivate: boolean;
      readonly isArchived: boolean;
      readonly isDeleted: boolean;
      readonly isIm: boolean;
      readonly isMpim: boolean;
      /** For a 1:1 `im`, the other participant's Slack user id (or self); `null` otherwise. */
      readonly imUserId: string | null;
      readonly lastRead: string | null;
      /** Whether the token's person is in the channel, or `null` when not said. */
      readonly isMember: boolean | null;
      /** Its name, `null` when not said. */
      readonly name: string | null;
      /** Shared with another company (`is_ext_shared`, `is_pending_ext_shared`, or DM `is_shared`/`is_org_shared`). */
      readonly isShared: boolean;
      /** Slack's `created` (whole seconds) and `creator`, `null` when not said. */
      readonly createdSeconds: number | null;
      readonly creatorSlackUserId: string | null;
    },
    SlackCallFailure
  >;
  /**
   * `conversations.mark`: moves the token's person's read cursor in the
   * channel to message `ts`. Tier 3, `channels:write` or `groups:write`;
   * "The associated user must be a member of the channel"
   * (https://docs.slack.dev/reference/methods/conversations.mark).
   */
  readonly markRead: (
    token: Redacted.Redacted,
    input: { readonly slackChannelId: string; readonly ts: string },
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `conversations.join` with the bot's token: the Zeke Sync bot joins a
   * public channel. Tier 3, the bot scope `channels:join`. Slack answers
   * `ok` with the warning `already_in_channel` when it is in already, so
   * that is a success too
   * (https://docs.slack.dev/reference/methods/conversations.join).
   */
  readonly joinChannel: (
    token: Redacted.Redacted,
    slackChannelId: string,
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `conversations.invite` with a person's token: they invite `slackUserId`
   * (the bot's Slack user) to a channel they are in. Tier 3, the user
   * scope `groups:write.invites` (or `groups:write`) for a private one.
   * Slack lists `already_in_channel` among its errors; it is a success
   * here: the bot is where it should be
   * (https://docs.slack.dev/reference/methods/conversations.invite).
   */
  readonly inviteToChannel: (
    token: Redacted.Redacted,
    input: { readonly slackChannelId: string; readonly slackUserId: string },
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `conversations.create`: creates a public or private Slack channel.
   * User token scopes: `channels:write` (public), `groups:write` (private).
   * Bot token scopes: `channels:manage` (public), `groups:write` (private)
   * (https://docs.slack.dev/reference/methods/conversations.create).
   */
  readonly createChannel: (
    token: Redacted.Redacted,
    input: { readonly name: string; readonly isPrivate: boolean },
  ) => Effect.Effect<
    {
      readonly slackChannelId: string;
      readonly name: string;
      readonly isPrivate: boolean;
      readonly createdSeconds: number | null;
      readonly creatorSlackUserId: string | null;
    },
    SlackCallFailure
  >;
  /**
   * `conversations.archive`: archives a Slack channel (used for best-effort
   * cleanup if creating a shared channel fails before the invite is sent).
   * `already_archived` is treated as success
   * (https://docs.slack.dev/reference/methods/conversations.archive).
   */
  readonly archiveChannel: (
    token: Redacted.Redacted,
    slackChannelId: string,
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `conversations.inviteShared`: sends a Slack Connect external channel
   * invitation to one email address. Bot-token-only (`xoxb-`) requiring
   * `conversations.connect:write`, with the bot already in the channel
   * (https://docs.slack.dev/reference/methods/conversations.inviteShared).
   */
  readonly inviteShared: (
    token: Redacted.Redacted,
    input: {
      readonly slackChannelId: string;
      readonly email: string;
      readonly externalLimited?: boolean;
    },
  ) => Effect.Effect<
    { readonly inviteId: string; readonly isLegacySharedChannel: boolean },
    SlackCallFailure
  >;
  /**
   * `chat.postMessage` as the token's own person, answering the message's
   * `ts`: `text` is mrkdwn already escaped (`zekeTextToSlack`), posted
   * with `parse=none` and `link_names=false` so Slack links nothing on its
   * own; a reply names its parent's `thread_ts`, and `replyBroadcast`
   * shows it in the channel too. `chat:write`, the special posting limit
   * of about one message a second per channel
   * (https://docs.slack.dev/reference/methods/chat.postMessage). With
   * the Zeke Sync bot's token, `as` names the author it posts for
   * (`username`, and `icon_url` when they have a picture; the bot's
   * `chat:write.customize`).
   */
  readonly postMessage: (
    token: Redacted.Redacted,
    input: {
      readonly slackChannelId: string;
      readonly text: string;
      readonly threadTs: string | null;
      readonly replyBroadcast: boolean;
      readonly as?: SlackPostIdentity;
    },
  ) => Effect.Effect<string, SlackCallFailure>;
  /**
   * `chat.update`: the token's own person's message `ts` gets `text`, as
   * for a post (`parse` and `link_names` sent, since an update otherwise
   * sets them to `client` and `none`). `chat:write`, Tier 3
   * (https://docs.slack.dev/reference/methods/chat.update).
   *
   * A message written in Slack with blocks or attachments: Slack removes
   * its blocks when an update sends `text` and no `blocks`, so the new text
   * is what Slack draws, as Zeke shows it; its attachments (link previews,
   * an app's cards) are kept, since an update without `attachments` keeps
   * them ("If you don't include attachments, the message's previous
   * attachments will be retained").
   */
  readonly updateMessage: (
    token: Redacted.Redacted,
    input: { readonly slackChannelId: string; readonly ts: string; readonly text: string },
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `chat.delete`: a message the token's person may delete in Slack.
   * `chat:write`, Tier 3 (https://docs.slack.dev/reference/methods/chat.delete).
   */
  readonly deleteMessage: (
    token: Redacted.Redacted,
    input: { readonly slackChannelId: string; readonly ts: string },
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `reactions.add` (`on`) or `reactions.remove`: the token's person's
   * reaction `name` (a standard Slack name, `slackNameOfEmoji`) on message
   * `ts`. `reactions:write`, Tier 3 and Tier 2
   * (https://docs.slack.dev/reference/methods/reactions.add,
   * https://docs.slack.dev/reference/methods/reactions.remove).
   */
  readonly setReaction: (
    token: Redacted.Redacted,
    input: {
      readonly slackChannelId: string;
      readonly ts: string;
      readonly name: string;
      readonly on: boolean;
    },
  ) => Effect.Effect<void, SlackCallFailure>;
  /**
   * `files.info`: one file's object, as the token's person may see it.
   * Tier 4, `files:read`
   * (https://docs.slack.dev/reference/methods/files.info).
   */
  readonly fileInfo: (
    token: Redacted.Redacted,
    slackFileId: string,
  ) => Effect.Effect<SlackFileInfo, SlackCallFailure>;
  /**
   * A hosted file's bytes at `address` (its `url_private_download` or a
   * thumbnail), with the token, only from Slack's file hosts (see
   * `fetchSlackFile`). Not a Web API call: `files:read`
   * (https://docs.slack.dev/messaging/working-with-files).
   */
  readonly downloadFile: (
    token: Redacted.Redacted,
    address: string,
    maxBytes: number,
  ) => Effect.Effect<SlackFileBody, SlackFileRefused | SlackRateLimited | SlackUnavailable>;
  /**
   * `files.getUploadURLExternal`: an address to send one file's bytes to,
   * and the file's Slack id. Tier 4, `files:write`
   * (https://docs.slack.dev/reference/methods/files.getUploadURLExternal).
   */
  readonly uploadUrl: (
    token: Redacted.Redacted,
    input: { readonly filename: string; readonly length: number },
  ) => Effect.Effect<
    { readonly uploadUrl: string; readonly slackFileId: string },
    SlackCallFailure
  >;
  /** Sends a file's bytes to an upload address (see `sendSlackUpload`). */
  readonly sendUpload: (
    address: string,
    body: ReadableStream<Uint8Array>,
    length: number,
  ) => Effect.Effect<void, SlackRefused | SlackUnavailable>;
  /**
   * `files.completeUploadExternal`: shares the uploaded files in one
   * message of the channel as the token's person, under `threadTs` for a
   * reply, with `initialComment` as its text (mrkdwn, already escaped).
   * Its answer names the files only, not the message. Tier 4, `files:write`
   * (https://docs.slack.dev/reference/methods/files.completeUploadExternal).
   * With the bot's token, `as` names the author, as for `postMessage`.
   */
  readonly completeUpload: (
    token: Redacted.Redacted,
    input: {
      readonly files: ReadonlyArray<{ readonly slackFileId: string; readonly title: string }>;
      readonly slackChannelId: string;
      readonly threadTs: string | null;
      readonly initialComment: string;
      readonly as?: SlackPostIdentity;
    },
  ) => Effect.Effect<void, SlackCallFailure>;
}

/**
 * Who a Zeke Sync bot post is shown as: the author's Zeke name, made safe
 * (`slackBotUsername`), and their picture's address, left out when they
 * have none (Slack then shows the app's icon). `chat.update` and
 * `chat.delete` take neither: a bot post is changed by the bot's token
 * alone (https://docs.slack.dev/reference/methods/chat.update).
 */
export interface SlackPostIdentity {
  readonly username: string;
  readonly iconUrl: string | null;
}

/** A bot post's identity as Slack's form fields. */
const identityFields = (as: SlackPostIdentity | undefined): Record<string, string> =>
  as === undefined
    ? {}
    : { username: as.username, ...(as.iconUrl === null ? {} : { icon_url: as.iconUrl }) };

/** A Slack file as `files.info` describes it: what the file copy and a post's mapping read. */
export interface SlackFileInfo {
  readonly id: string;
  readonly name: string | null;
  readonly size: number | null;
  /** `hosted`, `snippet`, `post`, `external`, `tombstone` and others; `null` when not said. */
  readonly mode: string | null;
  readonly isExternal: boolean;
  /** The address of its bytes, unchecked: the copy fetches it only on Slack's file hosts. */
  readonly downloadUrl: string | null;
  readonly permalink: string | null;
  /** A small picture of an image, unchecked, as `downloadUrl`. */
  readonly thumbnailUrl: string | null;
  /** The channels it is shared in, as `shares`, `channels` and `groups` name them. */
  readonly channelIds: ReadonlyArray<string>;
  /**
   * The `ts` of the message that shares it in each channel, when Slack's
   * `shares` names one (`shares.public` and `shares.private`, by channel).
   */
  readonly shareTs: ReadonlyMap<string, string>;
}

/** The channels and message `ts`es Slack's `shares` names, read loosely. */
const sharesOf = (shares: unknown) => {
  const channelIds: Array<string> = [];
  const shareTs = new Map<string, string>();
  if (typeof shares !== "object" || shares === null) {
    return { channelIds, shareTs };
  }
  for (const kind of ["public", "private"] as const) {
    const byChannel: unknown = Reflect.get(shares, kind);
    if (typeof byChannel !== "object" || byChannel === null) {
      continue;
    }
    for (const [channelId, entries] of Object.entries(byChannel)) {
      channelIds.push(channelId);
      const first: unknown = Array.isArray(entries) ? entries[0] : undefined;
      const ts: unknown =
        typeof first === "object" && first !== null ? Reflect.get(first, "ts") : undefined;
      if (typeof ts === "string") {
        shareTs.set(channelId, ts);
      }
    }
  }
  return { channelIds, shareTs };
};

/** A page of message objects, unchecked, with whether more follow and Slack's cursor for them. */
export interface SlackMessagesPage {
  readonly messages: ReadonlyArray<unknown>;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

const messagesPage = (answer: typeof MessagesPageAnswer.Type): SlackMessagesPage => {
  const next = answer.response_metadata?.next_cursor ?? "";
  return {
    messages: answer.messages,
    hasMore: answer.has_more === true || next !== "",
    nextCursor: next === "" ? null : next,
  };
};

/** One page of channels, and the next page's cursor (`null` after the last). */
/** A Slack app's bot, as `bots.info` describes it. */
export interface SlackBot {
  readonly botId: string;
  readonly appId: string | null;
  readonly slackUserId: string | null;
  readonly name: string | null;
  readonly imageUrl: string | null;
}

/** The `ts` of a message object Slack answered, or `undefined`. */
const tsOf = (message: unknown) =>
  typeof message === "object" &&
  message !== null &&
  "ts" in message &&
  typeof message.ts === "string"
    ? message.ts
    : undefined;

export interface SlackChannelsAnswer {
  readonly channels: ReadonlyArray<unknown>;
  readonly nextCursor: string | null;
}

const channelsPage = (answer: typeof ConversationsAnswer.Type): SlackChannelsAnswer => {
  const next = answer.response_metadata?.next_cursor ?? "";
  return { channels: answer.channels, nextCursor: next === "" ? null : next };
};

/** The page arguments of a cursored method. */
const pageForm = (page: { readonly cursor: string | null; readonly limit: number }) =>
  page.cursor === null
    ? { limit: String(page.limit) }
    : { limit: String(page.limit), cursor: page.cursor };

/** Slack's Web API over `fetch`: `globalThis.fetch` in the Worker, the stand-in in tests. */
export const makeSlackApi = (fetch: typeof globalThis.fetch): SlackApi => ({
  picture: (address) =>
    fetchPicture(fetch, address, slackPictureRules).pipe(
      Effect.mapError(() => new SlackPictureRefused()),
    ),
  exchangeCode: ({ code, redirectUri, clientId, clientSecret }) =>
    callSlack(
      fetch,
      "oauth.v2.access",
      { kind: "client", clientId, clientSecret },
      { code, redirect_uri: redirectUri },
      OAuthAccessAnswer,
    ).pipe(
      Effect.map((answer) => ({
        teamId: answer.team?.id ?? null,
        teamName: answer.team?.name ?? null,
        slackUserId: answer.authed_user.id,
        scopes: answer.authed_user.scope ?? "",
        token: Redacted.make(answer.authed_user.access_token),
        rotating:
          isPresent(answer.authed_user.refresh_token) || isPresent(answer.authed_user.expires_in),
        ...(answer.access_token === undefined ||
        answer.access_token === null ||
        answer.access_token === "" ||
        answer.token_type !== "bot"
          ? {}
          : {
              bot: {
                token: Redacted.make(answer.access_token),
                botUserId: answer.bot_user_id ?? null,
                appId: answer.app_id ?? null,
                scopes: answer.scope ?? "",
                rotating: isPresent(answer.refresh_token) || isPresent(answer.expires_in),
              },
            }),
      })),
    ),
  testAuth: (token) =>
    callSlack(fetch, "auth.test", { kind: "token", token }, {}, AuthTestAnswer).pipe(
      Effect.map((answer) => ({
        teamId: answer.team_id,
        teamName: answer.team ?? null,
        slackUserId: answer.user_id,
        botId: answer.bot_id ?? null,
      })),
    ),
  revoke: (token) =>
    callSlack(fetch, "auth.revoke", { kind: "token", token }, {}, RevokeAnswer).pipe(Effect.asVoid),
  listUsers: (token, page) =>
    callSlack(fetch, "users.list", { kind: "token", token }, pageForm(page), UsersListAnswer).pipe(
      Effect.map((answer) => {
        const next = answer.response_metadata?.next_cursor ?? "";
        return { members: answer.members, nextCursor: next === "" ? null : next };
      }),
    ),
  listEmoji: (token) =>
    callSlack(fetch, "emoji.list", { kind: "token", token }, {}, EmojiListAnswer).pipe(
      Effect.map((answer) =>
        Object.entries(answer.emoji).flatMap(([name, value]) =>
          typeof value === "string" ? [{ name, value }] : [],
        ),
      ),
    ),
  emojiImage: (address) => fetchEmojiImage(fetch, address),
  teamName: (token, teamId) =>
    callSlack(fetch, "team.info", { kind: "token", token }, { team: teamId }, TeamInfoAnswer).pipe(
      Effect.map((answer) => answer.team.name ?? null),
    ),
  teamIconAddress: (token) =>
    callSlack(fetch, "team.info", { kind: "token", token }, {}, TeamIconAnswer).pipe(
      Effect.map(({ team: { icon } }) =>
        icon === undefined || icon.image_default === true
          ? null
          : (icon.image_230 ?? icon.image_132 ?? null),
      ),
    ),
  teamIconImage: (address) =>
    fetchPicture(fetch, address, slackTeamIconRules).pipe(
      Effect.mapError(() => new SlackPictureRefused()),
    ),
  listChannels: (token, page) =>
    callSlack(
      fetch,
      "conversations.list",
      { kind: "token", token },
      { types: "public_channel,private_channel", exclude_archived: "true", ...pageForm(page) },
      ConversationsAnswer,
    ).pipe(Effect.map(channelsPage)),
  listOwnChannels: (token, page) =>
    callSlack(
      fetch,
      "users.conversations",
      { kind: "token", token },
      { types: "public_channel,private_channel", exclude_archived: "false", ...pageForm(page) },
      ConversationsAnswer,
    ).pipe(Effect.map(channelsPage)),
  listOwnDms: (token, page) =>
    callSlack(
      fetch,
      "users.conversations",
      { kind: "token", token },
      { types: "im,mpim", exclude_archived: "true", ...pageForm(page) },
      ConversationsAnswer,
    ).pipe(Effect.map(channelsPage)),
  listConversationMembers: (token, slackChannelId, page) =>
    callSlack(
      fetch,
      "conversations.members",
      { kind: "token", token },
      { channel: slackChannelId, ...pageForm(page) },
      ConversationMembersAnswer,
    ).pipe(
      Effect.map((answer) => {
        const next = answer.response_metadata?.next_cursor ?? "";
        return { members: answer.members, nextCursor: next === "" ? null : next };
      }),
    ),
  newestMessageTs: (token, slackChannelId) =>
    callSlack(
      fetch,
      "conversations.history",
      { kind: "token", token },
      { channel: slackChannelId, limit: "1" },
      HistoryAnswer,
    ).pipe(Effect.map((answer) => answer.messages[0]?.ts ?? null)),
  userInfo: (token, slackUserId) =>
    callSlack(
      fetch,
      "users.info",
      { kind: "token", token },
      { user: slackUserId },
      UserInfoAnswer,
    ).pipe(Effect.map((answer) => answer.user)),
  botInfo: (token, botId) =>
    callSlack(fetch, "bots.info", { kind: "token", token }, { bot: botId }, BotInfoAnswer).pipe(
      Effect.map(({ bot }) => ({
        botId: bot.id,
        appId: bot.app_id ?? null,
        slackUserId: bot.user_id ?? null,
        name: bot.name ?? null,
        imageUrl: bot.icons?.image_72 ?? bot.icons?.image_48 ?? bot.icons?.image_36 ?? null,
      })),
    ),
  messageAt: (token, { slackChannelId, ts, threadTs }) =>
    (threadTs === undefined
      ? callSlack(
          fetch,
          "conversations.history",
          { kind: "token", token },
          { channel: slackChannelId, latest: ts, inclusive: "true", limit: "1" },
          OneMessageAnswer,
        )
      : callSlack(
          fetch,
          "conversations.replies",
          { kind: "token", token },
          { channel: slackChannelId, ts: threadTs, oldest: ts, inclusive: "true", limit: "2" },
          OneMessageAnswer,
        )
    ).pipe(Effect.map((answer) => answer.messages.find((message) => tsOf(message) === ts) ?? null)),
  historyPage: (token, input) =>
    callSlack(
      fetch,
      "conversations.history",
      { kind: "token", token },
      {
        channel: input.slackChannelId,
        latest: input.latest,
        oldest: input.oldest,
        inclusive: input.inclusive ? "true" : "false",
        limit: String(input.limit),
      },
      MessagesPageAnswer,
    ).pipe(Effect.map(messagesPage)),
  repliesPage: (token, input) =>
    callSlack(
      fetch,
      "conversations.replies",
      { kind: "token", token },
      {
        channel: input.slackChannelId,
        ts: input.threadTs,
        oldest: input.oldest,
        ...(input.latest === null ? {} : { latest: input.latest }),
        inclusive: "false",
        limit: String(input.limit),
        ...(input.cursor === null ? {} : { cursor: input.cursor }),
      },
      MessagesPageAnswer,
    ).pipe(Effect.map(messagesPage)),
  permalink: (token, { slackChannelId, ts }) =>
    callSlack(
      fetch,
      "chat.getPermalink",
      { kind: "token", token },
      { channel: slackChannelId, message_ts: ts },
      PermalinkAnswer,
    ).pipe(Effect.map((answer) => answer.permalink)),
  channelInfo: (token, slackChannelId) =>
    callSlack(
      fetch,
      "conversations.info",
      { kind: "token", token },
      { channel: slackChannelId },
      ChannelInfoAnswer,
    ).pipe(
      Effect.map(({ channel }) => {
        const isIm = channel.is_im === true;
        const isMpim = channel.is_mpim === true;
        return {
          isPrivate: channel.is_private === true || channel.is_group === true || isIm || isMpim,
          isArchived: channel.is_archived ?? false,
          isDeleted: channel.is_deleted ?? false,
          isIm,
          isMpim,
          imUserId:
            isIm && typeof channel.user === "string" && channel.user !== "" ? channel.user : null,
          lastRead: typeof channel.last_read === "string" ? channel.last_read : null,
          isMember: typeof channel.is_member === "boolean" ? channel.is_member : null,
          name: typeof channel.name === "string" ? channel.name : null,
          isShared:
            channel.is_ext_shared === true ||
            channel.is_pending_ext_shared === true ||
            ((isIm || isMpim) && (channel.is_shared === true || channel.is_org_shared === true)),
          createdSeconds: typeof channel.created === "number" ? channel.created : null,
          creatorSlackUserId: typeof channel.creator === "string" ? channel.creator : null,
        };
      }),
    ),
  markRead: (token, input) =>
    callSlack(
      fetch,
      "conversations.mark",
      { kind: "token", token },
      { channel: input.slackChannelId, ts: input.ts },
      OkAnswer,
    ).pipe(Effect.asVoid),
  joinChannel: (token, slackChannelId) =>
    callSlack(
      fetch,
      "conversations.join",
      { kind: "token", token },
      { channel: slackChannelId },
      OkAnswer,
    ).pipe(Effect.asVoid),
  inviteToChannel: (token, input) =>
    callSlack(
      fetch,
      "conversations.invite",
      { kind: "token", token },
      { channel: input.slackChannelId, users: input.slackUserId },
      OkAnswer,
    ).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (failure) => failure instanceof SlackRefused && failure.code === "already_in_channel",
        () => Effect.void,
      ),
    ),
  createChannel: (token, input) =>
    callSlack(
      fetch,
      "conversations.create",
      { kind: "token", token },
      { name: input.name, is_private: input.isPrivate ? "true" : "false" },
      CreateChannelAnswer,
    ).pipe(
      Effect.map(({ channel }) => ({
        slackChannelId: channel.id,
        name: channel.name,
        isPrivate: channel.is_private ?? input.isPrivate,
        createdSeconds:
          typeof channel.created === "number" &&
          Number.isSafeInteger(channel.created) &&
          channel.created > 0 &&
          channel.created <= 32_503_680_000
            ? channel.created
            : null,
        creatorSlackUserId: typeof channel.creator === "string" ? channel.creator : null,
      })),
    ),
  archiveChannel: (token, slackChannelId) =>
    callSlack(
      fetch,
      "conversations.archive",
      { kind: "token", token },
      { channel: slackChannelId },
      OkAnswer,
    ).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (failure) => failure instanceof SlackRefused && failure.code === "already_archived",
        () => Effect.void,
      ),
    ),
  inviteShared: (token, input) =>
    callSlack(
      fetch,
      "conversations.inviteShared",
      { kind: "token", token },
      {
        channel: input.slackChannelId,
        emails: input.email,
        external_limited: input.externalLimited === false ? "false" : "true",
      },
      InviteSharedAnswer,
    ).pipe(
      Effect.map((answer) => ({
        inviteId: answer.invite_id,
        isLegacySharedChannel: answer.is_legacy_shared_channel === true,
      })),
    ),
  postMessage: (token, input) =>
    callSlack(
      fetch,
      "chat.postMessage",
      { kind: "token", token },
      {
        channel: input.slackChannelId,
        text: input.text,
        parse: "none",
        link_names: "false",
        ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }),
        ...(input.threadTs !== null && input.replyBroadcast ? { reply_broadcast: "true" } : {}),
        ...identityFields(input.as),
      },
      PostMessageAnswer,
    ).pipe(Effect.map((answer) => answer.ts)),
  updateMessage: (token, input) =>
    callSlack(
      fetch,
      "chat.update",
      { kind: "token", token },
      {
        channel: input.slackChannelId,
        ts: input.ts,
        text: input.text,
        parse: "none",
        link_names: "false",
      },
      OkAnswer,
    ).pipe(Effect.asVoid),
  deleteMessage: (token, input) =>
    callSlack(
      fetch,
      "chat.delete",
      { kind: "token", token },
      { channel: input.slackChannelId, ts: input.ts },
      OkAnswer,
    ).pipe(Effect.asVoid),
  setReaction: (token, input) =>
    callSlack(
      fetch,
      input.on ? "reactions.add" : "reactions.remove",
      { kind: "token", token },
      { channel: input.slackChannelId, timestamp: input.ts, name: input.name },
      OkAnswer,
    ).pipe(Effect.asVoid),
  fileInfo: (token, slackFileId) =>
    callSlack(
      fetch,
      "files.info",
      { kind: "token", token },
      { file: slackFileId },
      FileInfoAnswer,
    ).pipe(
      Effect.map(({ file }) => {
        const shared = sharesOf(file.shares);
        return {
          id: file.id,
          name: file.name ?? file.title ?? null,
          size: file.size ?? null,
          mode: file.file_access === "check_file_info" ? "file_access" : (file.mode ?? null),
          isExternal: file.is_external === true,
          downloadUrl: file.url_private_download ?? null,
          permalink: file.permalink ?? null,
          thumbnailUrl: file.thumb_480 ?? file.thumb_360 ?? null,
          channelIds: [
            ...new Set([...shared.channelIds, ...(file.channels ?? []), ...(file.groups ?? [])]),
          ],
          shareTs: shared.shareTs,
        };
      }),
    ),
  downloadFile: (token, address, maxBytes) => fetchSlackFile(fetch, token, address, maxBytes),
  uploadUrl: (token, input) =>
    callSlack(
      fetch,
      "files.getUploadURLExternal",
      { kind: "token", token },
      { filename: input.filename, length: String(input.length) },
      UploadUrlAnswer,
    ).pipe(Effect.map((answer) => ({ uploadUrl: answer.upload_url, slackFileId: answer.file_id }))),
  sendUpload: (address, body, length) => sendSlackUpload(fetch, address, body, length),
  completeUpload: (token, input) =>
    callSlack(
      fetch,
      "files.completeUploadExternal",
      { kind: "token", token },
      {
        files: JSON.stringify(
          input.files.map((file) => ({ id: file.slackFileId, title: file.title })),
        ),
        channel_id: input.slackChannelId,
        ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }),
        ...(input.initialComment === "" ? {} : { initial_comment: input.initialComment }),
        ...identityFields(input.as),
      },
      OkAnswer,
    ).pipe(Effect.asVoid),
});

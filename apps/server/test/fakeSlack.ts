import { Effect, Redacted } from "effect";
import { slackApiBase } from "../src/slack/slackApi.ts";
import { slackSignatureOf } from "../src/slack/slackSignature.ts";
import type { SlackSetUp } from "../src/Slack.ts";

/**
 * A local stand-in for Slack, for the server's tests: the Web API methods
 * Zeke calls, answered from memory with the shapes of Slack's documented
 * examples (invented teams, people and tokens), and Slack's signed event
 * callbacks. It is handed to the server as its `fetch`, so the real
 * `slackApi.ts` runs against it. Later layers add methods and events here.
 *
 * - `oauth.v2.access`: needs the app's client id and secret (HTTP Basic),
 *   a code from {@link FakeSlack.approve} not used yet, and the same
 *   `redirect_uri`. Answers like the docs' user-token example
 *   (https://docs.slack.dev/reference/methods/oauth.v2.access).
 * - `auth.test`, `auth.revoke`: by the bearer token; a revoked token is
 *   `token_revoked`.
 * - With a bot ({@link FakeSlack.approve}'s last argument, as `scope=`
 *   asks), the answer carries the team's one bot token too (the same one
 *   while it works), `token_type` `bot`, its scopes, `bot_user_id` and
 *   `app_id`, and `auth.test` with it answers the bot's user and
 *   `bot_id`; it can carry `refresh_token` and `expires_in`, as token
 *   rotation would.
 * - Approving again as a person whose token still works answers that same
 *   token, as Slack hands the same grant back with the scopes added
 *   (https://docs.slack.dev/authentication/installing-with-oauth#appending_scopes).
 * - `users.list`: the token's team's people ({@link FakeSlack.addUser}),
 *   deleted ones and apps included, in pages of `limit` with
 *   `response_metadata.next_cursor`, emails only for a token granted
 *   `users:read.email`, and `missing_scope` without `users:read`
 *   (https://docs.slack.dev/reference/methods/users.list). People of
 *   another team are listed too when {@link FakeSlack.addUser} says they
 *   share a channel with this one.
 * - `users.info`: one person by `user`, any team's
 *   (https://docs.slack.dev/reference/methods/users.info).
 * - `team.info`: a team's name by `team`, and its `icon` once a test
 *   set one ({@link FakeSlack.setTeamIcon})
 *   (https://docs.slack.dev/reference/methods/team.info).
 * - `conversations.list`: the token's team's public channels and the
 *   private ones its person is in ({@link FakeSlack.addChannel}), in pages,
 *   archived ones left out when asked, with `num_members` and `is_member`
 *   (https://docs.slack.dev/reference/methods/conversations.list).
 * - `users.conversations`: every channel the token's person is in,
 *   archived ones included, without `num_members` or `is_member`
 *   (https://docs.slack.dev/reference/methods/users.conversations).
 * - `conversations.info`: one channel the token's person can see, as
 *   `conversations.list` describes it, else `channel_not_found`
 *   (https://docs.slack.dev/reference/methods/conversations.info).
 * - `conversations.history` with `limit`: the newest messages of a
 *   public channel, or of a private one the person is in, else
 *   `channel_not_found`; a bot token reads only a channel its bot user is
 *   in, else `not_in_channel` (both listed among the method's errors)
 *   (https://docs.slack.dev/reference/methods/conversations.history).
 * - `chat.postMessage`, `chat.update`, `chat.delete`, `reactions.add` and
 *   `reactions.remove`, as the token's person, in a channel they are in
 *   (`not_in_channel` otherwise, `is_archived` for an archived one):
 *   a post answers a new `ts` and joins the channel's messages (a reply
 *   under its `thread_ts`, a `thread_broadcast` with `reply_broadcast`);
 *   `msg_too_long` past 4,000 characters; only the person's own message is
 *   updated (`cant_update_message`) or deleted (`cant_delete_message`,
 *   but anyone's by a person {@link FakeSlack.letDeleteAny} names),
 *   `message_not_found` for a `ts` it lacks; `already_reacted` and
 *   `no_reaction`. Every such call is kept, with its form, in
 *   {@link FakeSlack.written}
 *   (https://docs.slack.dev/reference/methods/chat.postMessage,
 *   https://docs.slack.dev/reference/methods/chat.update,
 *   https://docs.slack.dev/reference/methods/chat.delete,
 *   https://docs.slack.dev/reference/methods/reactions.add,
 *   https://docs.slack.dev/reference/methods/reactions.remove).
 * - Files (https://docs.slack.dev/messaging/working-with-files): a file a
 *   test adds ({@link FakeSlack.addFile}) is served at
 *   `https://files.slack.com/…/download/<name>` to a live token granted
 *   `files:read` (anything else is sent to a login page on another host,
 *   which Zeke must not follow), and described by `files.info`
 *   (https://docs.slack.dev/reference/methods/files.info) with its
 *   `shares` in the channels it is in. A file can say a size other than
 *   its bytes', be remote (`external`), redirect to another host, or
 *   carry a small picture (`thumb_480`). The upload steps
 *   `files.getUploadURLExternal`, a `POST` of the bytes to the address it
 *   gave, and `files.completeUploadExternal` share the uploaded files in
 *   one new message of the channel as the token's person, answering only
 *   the files, as the docs' example does
 *   (https://docs.slack.dev/reference/methods/files.getUploadURLExternal,
 *   https://docs.slack.dev/reference/methods/files.completeUploadExternal).
 *   Every request outside the Web API is kept, with the `Authorization`
 *   it carried ({@link FakeSlack.fileRequests}). A file can also stream a
 *   body a test makes as it is read, name another address for its bytes,
 *   or say another `content-type`; and any address on Slack's file hosts
 *   can be answered as a test says ({@link FakeSlack.answerFileAt}).
 *   Each Web API call's person is kept ({@link FakeSlack.callers}), and a
 *   test can mint a token for a bot of its own ({@link FakeSlack.issueToken}).
 * - `conversations.join` (the bot's `channels:join`, or a person's
 *   `channels:write`): the token's person joins a public channel
 *   (`method_not_supported_for_channel_type` for a private one,
 *   `is_archived`), answering the `already_in_channel` warning on `ok`
 *   when in already; `conversations.invite`, by a person in the channel
 *   (`not_in_channel` otherwise) with `groups:write.invites` or
 *   `groups:write` for a private one (`missing_scope` otherwise), adds one
 *   user, `already_in_channel` as an error when in already. Both keep the
 *   call in {@link FakeSlack.written}
 *   (https://docs.slack.dev/reference/methods/conversations.join,
 *   https://docs.slack.dev/reference/methods/conversations.invite).
 * - `conversations.mark`, as the token's person, in a channel they are in:
 *   `channels:write` (or `groups:write` for a private one), else
 *   `missing_scope`; it sets their read cursor, which `conversations.info`
 *   then answers as `last_read` to a member (`0000000000.000000` before
 *   any, or left out after {@link FakeSlack.omitLastRead}), and is kept in
 *   {@link FakeSlack.written}
 *   (https://docs.slack.dev/reference/methods/conversations.mark).
 * - A call can be made to do its work and then lose its answer (a 500,
 *   {@link FakeSlack.loseAnswerNext}).
 * - Any method can be made to answer `429` with `Retry-After`
 *   ({@link FakeSlack.rateLimitNext}, or its n-th call with
 *   {@link FakeSlack.rateLimitCall}), fail with a 500
 *   ({@link FakeSlack.failNext}), or refuse every call with an error code
 *   ({@link FakeSlack.refuseCalls}).
 */

/** Invented values only: no real Slack team, person or secret. */
export const fakeSlackApp = {
  clientId: "0000000000.0000000000001",
  clientSecret: "test-only-slack-client-secret",
  signingSecret: "test-only-slack-signing-secret",
  // 32 bytes of 0x2a, in base64.
  tokenKey: "KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio=",
} as const;

/** The setting the server takes for the stand-in's app. */
export const fakeSlackSetUp: SlackSetUp = {
  clientId: Redacted.make(fakeSlackApp.clientId),
  clientSecret: Redacted.make(fakeSlackApp.clientSecret),
  signingSecret: Redacted.make(fakeSlackApp.signingSecret),
  tokenKeyBytes: new Uint8Array(32).fill(0x2a),
  askReadMarks: true,
  botOn: false,
};

/** The bot's scopes the stand-in grants unless told otherwise. */
export const fakeBotScopes =
  "chat:write,chat:write.customize,channels:join,files:write,files:read,channels:read,groups:read,channels:history,groups:history,users:read";

/** The bot's scopes including incremental Slack Connect shared-channel scopes. */
export const fakeSharedBotScopes = `${fakeBotScopes},conversations.connect:write,conversations.connect:manage,channels:manage,groups:write`;

/** The stand-in's bot user of a team (Zeke Sync's), and the bot's id. */
export const fakeBotUserId = (teamId: string) => `U0BOT${teamId.slice(-6)}`;
export const fakeBotId = (teamId: string) => `B0BOT${teamId.slice(-6)}`;

/** The stand-in Slack app's id (Zeke Sync's), as its events and its bot posts carry it. */
export const fakeAppId = "A0000TEST1";

/**
 * Who a message posted with a token is from, as the stand-in stores it: a
 * person's `user`; for a bot token, the shape of a bot's post as Slack's
 * pages show it (`subtype` `bot_message`, `bot_id`, `app_id`, and with
 * `chat:write.customize` the `username` and `icons` asked for; no
 * `user`). How Slack really shapes a customized bot post is untried.
 */
const postedBy = (
  known: { readonly userId: string; readonly botId?: string },
  form: URLSearchParams,
): Record<string, unknown> => {
  if (known.botId === undefined) {
    return { user: known.userId };
  }
  const username = form.get("username");
  const iconUrl = form.get("icon_url");
  return {
    subtype: "bot_message",
    bot_id: known.botId,
    app_id: fakeAppId,
    ...(username === null ? {} : { username }),
    ...(iconUrl === null ? {} : { icons: { image_48: iconUrl } }),
  };
};

/** Whether `message` was posted with `known`'s token: its person, or its bot. */
const postedWith = (
  message: Record<string, unknown>,
  known: { readonly userId: string; readonly botId?: string },
) =>
  known.botId === undefined ? message["user"] === known.userId : message["bot_id"] === known.botId;

/**
 * A bot token asking for a name or a picture needs `chat:write.customize`
 * (https://docs.slack.dev/reference/methods/chat.postMessage).
 */
const customizeRefused = (
  known: { readonly scopes: ReadonlyArray<string>; readonly botId?: string },
  form: URLSearchParams,
) =>
  (form.has("username") || form.has("icon_url")) &&
  (known.botId === undefined || !known.scopes.includes("chat:write.customize"));

/** The scopes the stand-in grants unless told otherwise: everything Zeke asks for. */
export const fakeGrantedScopes =
  "channels:read,groups:read,channels:history,groups:history,chat:write,reactions:read,reactions:write,files:read,files:write,users:read,users:read.email,team:read,channels:write,groups:write";

/**
 * The stand-in's Slack teams. Each stand-in has teams of its own (the
 * ids end in a random part), since one Slack team connects to one Zeke
 * workspace at a time and test files run side by side.
 */
const makeFakeTeams = () => {
  const suffix = crypto.randomUUID().slice(0, 6).toUpperCase();
  return {
    test: { id: `T0TEST1${suffix}`, name: "Example Team" },
    other: { id: `T0TEST2${suffix}`, name: "Other Example" },
    partner: { id: `T0PART1${suffix}`, name: "Example Partner" },
  } as const;
};

export type FakeTeams = ReturnType<typeof makeFakeTeams>;

/** The stand-in's people who approve the app in the tests: Ada and Linus of the test team, Grace of another. */
const makeFakePeople = (teams: FakeTeams) =>
  ({
    ada: { id: "U0000ADA01", teamId: teams.test.id },
    linus: { id: "U0000LIN01", teamId: teams.test.id },
    grace: { id: "U0000GRA01", teamId: teams.other.id },
  }) as const;

/** The Slack ids of the people events name when a test does not care whose. */
const someoneId = "U0000ADA01";
const someoneElseId = "U0000LIN01";

interface PendingCode {
  readonly teamId: string;
  readonly userId: string;
  readonly redirectUri: string;
  /** The scopes granted, or `undefined` for those of {@link FakeSlack.grantScopes} at the exchange. */
  readonly scopes: string | undefined;
  /** The bot Slack installs too (`scope=` asked), and whether its grant rotates. */
  readonly bot: FakeBotApproval | undefined;
  used: boolean;
}

/** How {@link FakeSlack.approve} installs the bot: its scopes, rotating tokens, or no `bot_user_id`. */
export interface FakeBotApproval {
  readonly scopes?: string;
  readonly rotating?: boolean;
  readonly omitBotUserId?: boolean;
}

interface IssuedToken {
  readonly teamId: string;
  readonly userId: string;
  readonly scopes: ReadonlyArray<string>;
  /** The bot's id, for a bot token. */
  readonly botId?: string;
  revoked: boolean;
}

/** A person of the stand-in's Slack, as a test describes them. */
export interface FakeSlackUser {
  readonly id: string;
  readonly teamId: string;
  readonly realName: string;
  readonly displayName?: string;
  readonly email?: string;
  /**
   * The user object's `is_email_confirmed`
   * (https://docs.slack.dev/reference/objects/user-object): `true` unless
   * given; `null` leaves the field out.
   */
  readonly emailConfirmed?: boolean | null;
  readonly isBot?: boolean;
  readonly botId?: string;
  readonly appId?: string;
  readonly deleted?: boolean;
  /** For a person of another team: the team whose `users.list` lists them too. */
  readonly sharedWith?: string;
  /** Their picture's address (`image_48` and `image_72`); an unreachable one when left out. */
  readonly image?: string;
  /** A guest of the team: `multi` is `is_restricted`, `single` both flags. */
  readonly guest?: "multi" | "single";
  /** Invited to the team and not joined yet (`is_invited_user`, given only when `true`). */
  readonly invitedUser?: boolean;
}

/**
 * A user object in the shape of `users.list`'s documented example
 * (https://docs.slack.dev/reference/methods/users.list), with the email
 * only when `withEmail`.
 */
export const slackUserObject = (user: FakeSlackUser, withEmail = true) => ({
  id: user.id,
  team_id: user.teamId,
  name: user.realName.toLowerCase().replaceAll(" ", "."),
  deleted: user.deleted ?? false,
  color: "9f69e7",
  real_name: user.realName,
  tz: "Europe/London",
  tz_label: "Greenwich Mean Time",
  tz_offset: 0,
  profile: {
    avatar_hash: "ge3b51ca72de",
    real_name: user.realName,
    display_name: user.displayName ?? "",
    real_name_normalized: user.realName,
    display_name_normalized: user.displayName ?? "",
    ...(withEmail && user.email !== undefined ? { email: user.email } : {}),
    image_24: "https://avatars.example.invalid/24.png",
    image_48: user.image ?? "https://avatars.example.invalid/48.png",
    image_72: user.image ?? "https://avatars.example.invalid/72.png",
    image_192: "https://avatars.example.invalid/192.png",
    ...(user.botId === undefined ? {} : { bot_id: user.botId }),
    ...(user.appId === undefined ? {} : { api_app_id: user.appId }),
    team: user.teamId,
  },
  is_admin: false,
  is_owner: false,
  is_primary_owner: false,
  is_restricted: user.guest !== undefined,
  is_ultra_restricted: user.guest === "single",
  ...(user.invitedUser === true ? { is_invited_user: true } : {}),
  is_bot: user.isBot ?? false,
  ...(user.emailConfirmed === null ? {} : { is_email_confirmed: user.emailConfirmed ?? true }),
  updated: 1_700_000_000,
  is_app_user: false,
  has_2fa: false,
});

/** A channel of the stand-in's Slack, as a test describes it. */
/** A Slack app's bot, as `bots.info` answers it. */
export interface FakeSlackBot {
  readonly id: string;
  readonly appId: string;
  readonly name: string;
  readonly userId?: string;
}

/** A message object as Slack's history and events give it (https://docs.slack.dev/reference/events/message). */
export type FakeSlackMessage = Record<string, unknown> & { readonly ts: string };

export interface FakeSlackChannel {
  readonly id: string;
  readonly teamId: string;
  readonly name: string;
  /** `"channel"` (default), `"im"` (1:1 or self-DM), or `"mpim"` (group DM). */
  readonly kind?: "channel" | "im" | "mpim";
  readonly isPrivate?: boolean;
  /** Shared with another company (Slack Connect). */
  readonly isShared?: boolean;
  readonly isArchived?: boolean;
  /** Slack user ids of the people in it. */
  readonly members: ReadonlyArray<string>;
  /** Its messages' `ts`, oldest first. */
  readonly messages?: ReadonlyArray<string>;
  /** Slack's `created` (seconds) and `creator`; an old channel of Ada's when left out. */
  readonly created?: number;
  readonly creator?: string;
  /** Optional `latest.ts` / `updated` for DM activity ordering in `users.conversations`. */
  readonly latestTs?: string;
  readonly updated?: number;
  /** Omits `user` on `im` payloads so tests can exercise incomplete Slack IM responses. */
  readonly omitImUser?: boolean;
}

/**
 * A conversation object in the shape of `conversations.list`'s documented
 * example; `users.conversations` leaves out `num_members` and `is_member`.
 */
const channelObject = (
  channel: FakeSlackChannel,
  userId: string,
  full: boolean,
  lastRead?: string,
) => {
  const kind = channel.kind ?? "channel";
  const isPrivate = kind !== "channel" || (channel.isPrivate ?? false);
  const imOther =
    kind === "im" && channel.omitImUser !== true
      ? (channel.members.find((memberId) => memberId !== userId) ?? userId)
      : undefined;
  return {
    id: channel.id,
    name: channel.name,
    is_channel: kind === "channel" && !isPrivate,
    is_group: false,
    is_im: kind === "im",
    is_mpim: kind === "mpim",
    ...(imOther === undefined ? {} : { user: imOther }),
    created: channel.created ?? 1_449_252_889,
    creator: channel.creator ?? "U0000ADA01",
    is_archived: channel.isArchived ?? false,
    is_general: kind === "channel" && channel.name === "general",
    unlinked: 0,
    name_normalized: channel.name,
    is_shared: channel.isShared ?? false,
    is_ext_shared: channel.isShared ?? false,
    is_org_shared: false,
    pending_shared: [],
    is_pending_ext_shared: false,
    is_private: isPrivate,
    topic: { value: "", creator: "", last_set: 0 },
    purpose: { value: "", creator: "", last_set: 0 },
    previous_names: [],
    ...(channel.latestTs === undefined ? {} : { latest: { ts: channel.latestTs } }),
    ...(channel.updated === undefined ? {} : { updated: channel.updated }),
    ...(full
      ? { is_member: channel.members.includes(userId), num_members: channel.members.length }
      : {}),
    ...(lastRead === undefined ? {} : { last_read: lastRead }),
  };
};

/** A file of the stand-in's Slack, as a test describes it. */
export interface FakeSlackFile {
  readonly id: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  /** The size Slack says; the bytes' length when left out. */
  readonly size?: number;
  /** `hosted` unless given. */
  readonly mode?: string;
  /** A remote file: its address is another service's. */
  readonly isExternal?: boolean;
  /** The channels it is shared in, with the `ts` of the message that shares it. */
  readonly shares?: Readonly<Record<string, string>>;
  /** Its download address redirects to this one first. */
  readonly redirectTo?: string;
  /** Its small picture's bytes (`thumb_480`). */
  readonly thumb?: Uint8Array;
  /** The download answers more bytes than it holds (a host that lies). */
  readonly extraBytes?: number;
  /**
   * The download's `content-length`, whatever it sends (a proxy that
   * compressed the answer, or one that lies); none when left out.
   */
  readonly contentLength?: number;
  /** The download sends this many bytes, then goes silent until Zeke gives up. */
  readonly stallAfter?: number;
  /** The address `files.info` gives for its bytes, in place of the stand-in's own. */
  readonly downloadUrl?: string;
  /** Its bytes as a stream made afresh for each download, in place of `bytes`. */
  readonly body?: () => ReadableStream<Uint8Array>;
  /** The download's `content-type`; `application/octet-stream` unless given. */
  readonly contentType?: string;
}

/** The address the stand-in serves file `file`'s bytes at. */
export const fakeFileUrl = (file: { readonly id: string; readonly name: string }) =>
  `https://files.slack.com/files-pri/T0000TEST1-${file.id}/download/${encodeURIComponent(file.name)}`;

/** The address the stand-in serves file `file`'s small picture at. */
const fakeThumbUrl = (file: { readonly id: string }) =>
  `https://files.slack.com/files-tmb/T0000TEST1-${file.id}-0000/thumb_480.png`;

/**
 * File `file` as a message's `files` gives it (the docs' `file_share`
 * example's shape, https://docs.slack.dev/reference/events/message/file_share).
 */
export const slackFileObject = (file: FakeSlackFile) => ({
  id: file.id,
  created: 1_700_000_000,
  timestamp: 1_700_000_000,
  name: file.name,
  title: file.name,
  mimetype: "application/octet-stream",
  filetype: "binary",
  pretty_type: "Binary",
  user: "U0000ADA01",
  editable: false,
  size: file.size ?? file.bytes.length,
  mode: file.mode ?? "hosted",
  is_external: file.isExternal ?? false,
  external_type: "",
  is_public: false,
  public_url_shared: false,
  display_as_bot: false,
  username: "",
  url_private: file.isExternal === true ? "https://docs.example.invalid/file" : fakeFileUrl(file),
  ...(file.isExternal === true
    ? {}
    : { url_private_download: file.downloadUrl ?? fakeFileUrl(file) }),
  ...(file.thumb === undefined ? {} : { thumb_480: fakeThumbUrl(file) }),
  permalink: `https://example-team.slack.com/files/U0000ADA01/${file.id}/${encodeURIComponent(file.name)}`,
  has_rich_preview: false,
});

/** A reaction on a message of the stand-in, as `conversations.history` gives it. */
interface FakeReaction {
  readonly name: string;
  readonly users: ReadonlyArray<string>;
  readonly count: number;
}

/** The reactions a stand-in message holds, those of the right shape only. */
const fakeReactionsOf = (message: FakeSlackMessage): ReadonlyArray<FakeReaction> => {
  const held: unknown = message["reactions"];
  if (!Array.isArray(held)) {
    return [];
  }
  return held.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }
    const name: unknown = Reflect.get(entry, "name");
    const users: unknown = Reflect.get(entry, "users");
    return typeof name === "string" && Array.isArray(users)
      ? [
          {
            name,
            users: users.filter((user): user is string => typeof user === "string"),
            count: users.length,
          },
        ]
      : [];
  });
};

/** A page of `items` from a stand-in cursor, or `undefined` for a cursor it never gave. */
const pageOf = <T>(items: ReadonlyArray<T>, form: URLSearchParams) => {
  const cursor = form.get("cursor") ?? "";
  const start = cursor === "" ? 0 : Number(atob(cursor).replace("next:", ""));
  if (!Number.isInteger(start) || start < 0 || start > items.length) {
    return undefined;
  }
  const limit = Math.max(1, Number(form.get("limit") ?? "100"));
  return {
    page: items.slice(start, start + limit),
    next: start + limit < items.length ? btoa(`next:${start + limit}`) : "",
  };
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const bearerToken = (request: Request) => {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
};

export const makeFakeSlack = () => {
  const teams = makeFakeTeams();
  const people = makeFakePeople(teams);
  const teamName = (teamId: string) =>
    Object.values(teams).find((team) => team.id === teamId)?.name ?? "Unnamed";
  const codes = new Map<string, PendingCode>();
  const tokens = new Map<string, IssuedToken>();
  const calls: Array<string> = [];
  /** Each `conversations.replies` call's cursor, `null` for a first page. */
  const repliesCursors: Array<string | null> = [];
  /** Cursors carry the generation they were given in; `expireCursors` moves it on. */
  const cursorGeneration = { value: 0 };
  /**
   * The most messages a history or replies call answers, whatever `limit`
   * asks: 15 on Slack's slow tier for an unlisted app
   * (https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps).
   */
  const messagesPerCall = { value: Number.POSITIVE_INFINITY };
  const pictures = new Map<string, () => Response>();
  /** `team.info`'s `icon` by team id, as a test set it. */
  const teamIcons = new Map<string, Readonly<Record<string, unknown>>>();
  const files = new Map<string, FakeSlackFile>();
  /** Every request outside the Web API: its address, and whether it carried a token. */
  const fileRequests: Array<{
    readonly url: string;
    readonly withToken: boolean;
    /** The `Authorization` header it carried. */
    readonly authorization: string | null;
    readonly acceptEncoding: string | null;
  }> = [];
  /** Answers a test gives at addresses of Slack's file hosts, before anything else. */
  const fileAnswers = new Map<string, (request: Request) => Response | Promise<Response>>();
  /** Every Web API call's method and the person of its token, `null` for none or unknown. */
  const callers: Array<{ readonly method: string; readonly userId: string | null }> = [];
  /** Uploads started with `files.getUploadURLExternal`, by their address. */
  const uploads = new Map<
    string,
    {
      readonly id: string;
      readonly name: string;
      readonly length: number;
      /** An address that answers a redirect to this one. */
      readonly movedTo?: string;
      bytes?: Uint8Array;
    }
  >();
  /** Upload addresses whose `POST` answers this status instead of storing the bytes. */
  const uploadRefusals = new Set<string>();
  let refuseNextUpload = false;
  /** How the next upload address is given: on Slack's host (as Slack does), off it, or redirecting. */
  let nextUploadAddress: "slack" | "off-host" | "redirect" = "slack";
  let uploadsMade = 0;
  const picturesAsked: Array<string> = [];
  /** The Slack workspace's custom emoji, as `emoji.list` answers them: name → address or `alias:<name>`. */
  const emojiList = new Map<string, string>();
  const rateLimited = new Map<string, number>();
  const rateLimitedCalls = new Map<string, { readonly call: number; readonly seconds: number }>();
  const users: Array<FakeSlackUser> = [];
  const bots: Array<FakeSlackBot> = [];
  /** Full messages by channel, beside a channel's plain `messages` list of `ts`es. */
  const messagesOf = new Map<string, Array<FakeSlackMessage>>();
  const channels: Array<FakeSlackChannel> = [];
  let createdChannelCount = 0;
  let sharedInviteCount = 0;
  const sharedInvites: Array<{
    readonly inviteId: string;
    readonly channelId: string;
    readonly email: string;
    readonly externalLimited: boolean;
  }> = [];
  const failing = new Set<string>();
  const losing = new Set<string>();
  const refusing = new Map<string, string>();
  // People whose tokens Slack lets delete anyone's message (a Slack owner
  // or admin, as a workspace's settings may allow).
  const deletingAny = new Set<string>();
  /** Every write Zeke made as a person: the method, whose token, and the form sent. */
  const written: Array<{
    readonly method: string;
    readonly userId: string;
    readonly form: Readonly<Record<string, string>>;
  }> = [];
  /** Each person's read cursor by channel (`<user>:<channel>`), as `conversations.mark` sets it. */
  const readMarks = new Map<string, string>();
  /** Whether `conversations.info` leaves `last_read` out, as Slack may for a user token. */
  const lastReadOmitted = { value: false };
  /** A `last_read` every member is answered with in place of their own, when set. */
  const lastReadAnswer: { value: string | undefined } = { value: undefined };
  let posted = 0;
  let omitTeamName = false;
  let enterpriseInstall = false;
  let nullBotFields = false;
  let grantedScopes: string = fakeGrantedScopes;
  let issued = 0;
  const heldUntilNext = new Set<string>();
  const releases: Array<() => void> = [];
  /** The Slack user whose token made each `users.list` call, in order. */
  const listCallers: Array<string | null> = [];
  const afterCalls = new Map<
    string,
    { readonly call: number; readonly run: () => Promise<unknown> }
  >();

  const answer = async (method: string, request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text());
    switch (method) {
      case "oauth.v2.access": {
        const expected = `Basic ${btoa(`${fakeSlackApp.clientId}:${fakeSlackApp.clientSecret}`)}`;
        if (request.headers.get("authorization") !== expected) {
          return json({ ok: false, error: "invalid_client_id" });
        }
        const pending = codes.get(form.get("code") ?? "");
        if (pending === undefined || pending.used) {
          return json({ ok: false, error: "invalid_code" });
        }
        if (form.get("redirect_uri") !== pending.redirectUri) {
          return json({ ok: false, error: "bad_redirect_uri" });
        }
        pending.used = true;
        const scopes = pending.scopes ?? grantedScopes;
        // The same grant again while it works; an Enterprise install is a grant of its own.
        const sameGrant = enterpriseInstall
          ? undefined
          : [...tokens.entries()].find(
              ([, known]) =>
                !known.revoked &&
                known.teamId === pending.teamId &&
                known.userId === pending.userId,
            )?.[0];
        issued += sameGrant === undefined ? 1 : 0;
        const token = sameGrant ?? `fake-user-token-${issued}-${crypto.randomUUID()}`;
        tokens.set(token, {
          teamId: pending.teamId,
          userId: pending.userId,
          scopes: scopes.split(","),
          revoked: false,
        });
        // The team's one bot: the same token again while it works, as an
        // installation keeps one bot token.
        const bot = pending.bot;
        const botUserId = fakeBotUserId(pending.teamId);
        const botToken =
          bot === undefined
            ? undefined
            : ([...tokens.entries()].find(
                ([, known]) =>
                  !known.revoked && known.teamId === pending.teamId && known.botId !== undefined,
              )?.[0] ?? `fake-bot-token-${crypto.randomUUID()}`);
        if (bot !== undefined && botToken !== undefined) {
          tokens.set(botToken, {
            teamId: pending.teamId,
            userId: botUserId,
            scopes: (bot.scopes ?? fakeBotScopes).split(","),
            botId: fakeBotId(pending.teamId),
            revoked: false,
          });
        }
        return json({
          ok: true,
          app_id: "A0000TEST1",
          ...(bot === undefined || botToken === undefined
            ? nullBotFields
              ? {
                  access_token: null,
                  token_type: null,
                  scope: null,
                  bot_user_id: null,
                  refresh_token: null,
                  expires_in: null,
                }
              : {}
            : {
                access_token: botToken,
                token_type: "bot",
                scope: bot.scopes ?? fakeBotScopes,
                ...(bot.omitBotUserId === true ? {} : { bot_user_id: botUserId }),
                ...(bot.rotating === true
                  ? { refresh_token: "fake-refresh-token", expires_in: 43_200 }
                  : {}),
              }),
          authed_user: {
            id: pending.userId,
            scope: scopes,
            access_token: token,
            token_type: "user",
            ...(nullBotFields ? { refresh_token: null, expires_in: null } : {}),
          },
          ...(enterpriseInstall
            ? {
                team: null,
                enterprise: { id: "E0000TEST1", name: "Example Organisation" },
                is_enterprise_install: true,
              }
            : {
                team: omitTeamName
                  ? { id: pending.teamId }
                  : { id: pending.teamId, name: teamName(pending.teamId) },
                enterprise: null,
                is_enterprise_install: false,
              }),
        });
      }
      case "auth.test":
      case "auth.revoke": {
        const token = bearerToken(request);
        if (token === undefined) {
          return json({ ok: false, error: "not_authed" });
        }
        const known = tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        if (method === "auth.revoke") {
          known.revoked = true;
          return json({ ok: true, revoked: true });
        }
        return json({
          ok: true,
          url: "https://example-team.slack.com/",
          team: teamName(known.teamId),
          user: known.botId === undefined ? "ada" : "zeke_sync",
          team_id: known.teamId,
          user_id: known.userId,
          ...(known.botId === undefined ? {} : { bot_id: known.botId }),
        });
      }
      case "bots.info":
      case "chat.getPermalink": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        if (method === "chat.getPermalink") {
          const channel = form.get("channel") ?? "";
          const ts = form.get("message_ts") ?? "";
          return json({
            ok: true,
            channel,
            permalink: `https://example-team.slack.com/archives/${channel}/p${ts.replace(".", "")}`,
          });
        }
        if (!known.scopes.includes("users:read")) {
          return json({ ok: false, error: "missing_scope" });
        }
        const bot = bots.find((entry) => entry.id === form.get("bot"));
        return bot === undefined
          ? json({ ok: false, error: "bot_not_found" })
          : json({
              ok: true,
              bot: {
                id: bot.id,
                deleted: false,
                name: bot.name,
                updated: 1_449_272_004,
                app_id: bot.appId,
                ...(bot.userId === undefined ? {} : { user_id: bot.userId }),
                icons: {
                  image_36: "https://avatars.slack-edge.com/2026-01-01/bot_36.png",
                  image_48: "https://avatars.slack-edge.com/2026-01-01/bot_48.png",
                  image_72: "https://avatars.slack-edge.com/2026-01-01/bot_72.png",
                },
              },
            });
      }
      case "emoji.list": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        if (!known.scopes.includes("emoji:read")) {
          return json({ ok: false, error: "missing_scope" });
        }
        return json({ ok: true, emoji: Object.fromEntries(emojiList), cache_ts: "1700000000.000" });
      }
      case "users.list":
      case "users.info":
      case "team.info": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        if (method === "team.info") {
          if (!known.scopes.includes("team:read")) {
            return json({ ok: false, error: "missing_scope" });
          }
          const teamId = form.get("team") ?? known.teamId;
          const team = Object.values(teams).find((entry) => entry.id === teamId);
          return team === undefined
            ? json({ ok: false, error: "team_not_found" })
            : json({
                ok: true,
                team: {
                  id: team.id,
                  name: team.name,
                  domain: "example",
                  ...(teamIcons.has(team.id) ? { icon: teamIcons.get(team.id) } : {}),
                },
              });
        }
        if (!known.scopes.includes("users:read")) {
          return json({ ok: false, error: "missing_scope" });
        }
        const withEmail = known.scopes.includes("users:read.email");
        if (method === "users.info") {
          const user = users.find((entry) => entry.id === form.get("user"));
          return user === undefined
            ? json({ ok: false, error: "user_not_found" })
            : json({ ok: true, user: slackUserObject(user, withEmail) });
        }
        const listed = users.filter(
          (user) => user.teamId === known.teamId || user.sharedWith === known.teamId,
        );
        const cursor = form.get("cursor") ?? "";
        const start = cursor === "" ? 0 : Number(atob(cursor).replace("next:", ""));
        if (!Number.isInteger(start) || start < 0 || start > listed.length) {
          return json({ ok: false, error: "invalid_cursor" });
        }
        const limit = Math.max(1, Number(form.get("limit") ?? "1000"));
        const page = listed.slice(start, start + limit);
        const next = start + limit < listed.length ? btoa(`next:${start + limit}`) : "";
        return json({
          ok: true,
          members: page.map((user) => slackUserObject(user, withEmail)),
          cache_ts: 1_700_000_000,
          response_metadata: { next_cursor: next },
        });
      }
      case "conversations.list":
      case "users.conversations":
      case "conversations.members":
      case "conversations.info":
      case "conversations.history":
      case "conversations.replies": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const canSee = (channel: FakeSlackChannel) => {
          const kind = channel.kind ?? "channel";
          if (channel.teamId !== known.teamId) {
            return false;
          }
          if (kind !== "channel" || (channel.isPrivate ?? false)) {
            return channel.members.includes(known.userId);
          }
          return true;
        };
        if (method === "conversations.members") {
          const channel = channels.find((entry) => entry.id === form.get("channel"));
          if (channel === undefined || !canSee(channel)) {
            return json({ ok: false, error: "channel_not_found" });
          }
          const kind = channel.kind ?? "channel";
          const neededScope =
            kind === "im"
              ? "im:read"
              : kind === "mpim"
                ? "mpim:read"
                : channel.isPrivate === true
                  ? "groups:read"
                  : "channels:read";
          if (!known.scopes.includes(neededScope)) {
            return json({ ok: false, error: "missing_scope" });
          }
          const paged = pageOf(channel.members, form);
          if (paged === undefined) {
            return json({ ok: false, error: "invalid_cursor" });
          }
          return json({
            ok: true,
            members: paged.page,
            response_metadata: { next_cursor: paged.next },
          });
        }
        if (method === "conversations.info") {
          const channel = channels.find((entry) => entry.id === form.get("channel"));
          if (channel === undefined || !canSee(channel)) {
            return json({ ok: false, error: "channel_not_found" });
          }
          const kind = channel.kind ?? "channel";
          if (kind === "im") {
            if (!known.scopes.includes("im:read")) {
              return json({ ok: false, error: "missing_scope" });
            }
          } else if (kind === "mpim") {
            if (!known.scopes.includes("mpim:read")) {
              return json({ ok: false, error: "missing_scope" });
            }
          } else if (
            !known.scopes.includes("channels:read") ||
            !known.scopes.includes("groups:read")
          ) {
            return json({ ok: false, error: "missing_scope" });
          }
          return json({
            ok: true,
            channel: channelObject(
              channel,
              known.userId,
              true,
              // Slack gives `last_read` only to a member of the channel.
              lastReadOmitted.value || !channel.members.includes(known.userId)
                ? undefined
                : (lastReadAnswer.value ??
                    readMarks.get(`${known.userId}:${channel.id}`) ??
                    "0000000000.000000"),
            ),
          });
        }
        if (method === "conversations.history" || method === "conversations.replies") {
          const channel = channels.find((entry) => entry.id === form.get("channel"));
          if (channel === undefined || !canSee(channel)) {
            return json({ ok: false, error: "channel_not_found" });
          }
          const kind = channel.kind ?? "channel";
          const scope =
            kind === "im"
              ? "im:history"
              : kind === "mpim"
                ? "mpim:history"
                : channel.isPrivate === true
                  ? "groups:history"
                  : "channels:history";
          if (!known.scopes.includes(scope)) {
            return json({ ok: false, error: "missing_scope" });
          }
          // A bot reads only a channel it is in, public ones too.
          if (known.botId !== undefined && !channel.members.includes(known.userId)) {
            return json({ ok: false, error: "not_in_channel" });
          }
          const full = messagesOf.get(channel.id);
          if (full !== undefined) {
            const latest = form.get("latest");
            const oldest = form.get("oldest");
            const inclusive = form.get("inclusive") === "true";
            const limit = Math.min(
              messagesPerCall.value,
              Math.max(1, Number(form.get("limit") ?? "100")),
            );
            // `ts` may name any message of the thread: the thread is its parent's.
            const named = full.find((message) => message.ts === form.get("ts"));
            const thread = named?.["thread_ts"] ?? form.get("ts");
            // The main list holds a thread's parent and a reply also sent
            // to the channel; a thread holds its parent and every reply.
            const matching = full
              .filter((message) =>
                method === "conversations.replies"
                  ? message.ts === thread || message["thread_ts"] === thread
                  : message["thread_ts"] === undefined ||
                    message["thread_ts"] === message.ts ||
                    message["subtype"] === "thread_broadcast",
              )
              .filter((message) =>
                latest === null ? true : inclusive ? message.ts <= latest : message.ts < latest,
              )
              .filter((message) =>
                oldest === null ? true : inclusive ? message.ts >= oldest : message.ts > oldest,
              )
              .toSorted((a, b) =>
                method === "conversations.replies"
                  ? a.ts.localeCompare(b.ts)
                  : b.ts.localeCompare(a.ts),
              );
            // `conversations.replies` pages with a cursor, as documented
            // (https://docs.slack.dev/reference/methods/conversations.replies):
            // the next page goes on from where the cursor says, under the same
            // `oldest`; `conversations.history` here by time (`latest`).
            const cursor = form.get("cursor");
            if (method === "conversations.replies") {
              repliesCursors.push(cursor);
              // A cursor Slack no longer takes (one from before
              // `expireCursors`, or one it never gave).
              if (
                cursor !== null &&
                (!/^next:\d+@\d+$/.test(cursor) ||
                  Number(cursor.split("@")[1]) !== cursorGeneration.value)
              ) {
                return json({ ok: false, error: "invalid_cursor" });
              }
            }
            const offset =
              method === "conversations.replies" && cursor !== null && cursor.startsWith("next:")
                ? Number(cursor.slice("next:".length).split("@")[0])
                : 0;
            const chosen = matching.slice(offset, offset + limit);
            const more = matching.length > offset + limit;
            return json({
              ok: true,
              messages: chosen,
              has_more: more,
              pin_count: 0,
              ...(method === "conversations.replies"
                ? {
                    response_metadata: {
                      next_cursor: more ? `next:${offset + limit}@${cursorGeneration.value}` : "",
                    },
                  }
                : {}),
            });
          }
          const limit = Math.max(1, Number(form.get("limit") ?? "100"));
          const newest = (channel.messages ?? []).toReversed().slice(0, limit);
          return json({
            ok: true,
            messages: newest.map((ts) => ({
              type: "message",
              user: "U0000ADA01",
              text: "Hello",
              ts,
            })),
            has_more: (channel.messages ?? []).length > limit,
            pin_count: 0,
          });
        }
        const requestedTypes = new Set(
          (form.get("types") ?? "public_channel,private_channel")
            .split(",")
            .map((t) => t.trim())
            .filter((t) => t !== ""),
        );
        const typeScopeMap: Readonly<Record<string, string>> = {
          public_channel: "channels:read",
          private_channel: "groups:read",
          im: "im:read",
          mpim: "mpim:read",
        };
        for (const requestedType of requestedTypes) {
          const requiredScope = typeScopeMap[requestedType];
          if (requiredScope !== undefined && !known.scopes.includes(requiredScope)) {
            return json({ ok: false, error: "missing_scope" });
          }
        }
        const matchesType = (channel: FakeSlackChannel) => {
          const kind = channel.kind ?? "channel";
          if (kind === "im") {
            return requestedTypes.has("im");
          }
          if (kind === "mpim") {
            return requestedTypes.has("mpim");
          }
          return channel.isPrivate === true
            ? requestedTypes.has("private_channel")
            : requestedTypes.has("public_channel");
        };
        const listed =
          method === "conversations.list"
            ? channels.filter(
                (channel) =>
                  canSee(channel) &&
                  matchesType(channel) &&
                  !(form.get("exclude_archived") === "true" && channel.isArchived === true),
              )
            : channels.filter(
                (channel) =>
                  channel.teamId === known.teamId &&
                  channel.members.includes(known.userId) &&
                  matchesType(channel) &&
                  !(form.get("exclude_archived") === "true" && channel.isArchived === true),
              );
        const paged = pageOf(listed, form);
        if (paged === undefined) {
          return json({ ok: false, error: "invalid_cursor" });
        }
        return json({
          ok: true,
          channels: paged.page.map((channel) =>
            channelObject(channel, known.userId, method === "conversations.list"),
          ),
          response_metadata: { next_cursor: paged.next },
        });
      }
      case "conversations.mark": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const channel = channels.find((entry) => entry.id === form.get("channel"));
        const kind = channel?.kind ?? "channel";
        if (
          channel === undefined ||
          channel.teamId !== known.teamId ||
          ((kind !== "channel" || (channel.isPrivate ?? false)) &&
            !channel.members.includes(known.userId))
        ) {
          return json({ ok: false, error: "channel_not_found" });
        }
        const scope =
          kind === "im"
            ? "im:write"
            : kind === "mpim"
              ? "mpim:write"
              : channel.isPrivate === true
                ? "groups:write"
                : "channels:write";
        if (!known.scopes.includes(scope)) {
          return json({ ok: false, error: "missing_scope" });
        }
        if (!channel.members.includes(known.userId)) {
          return json({ ok: false, error: "not_in_channel" });
        }
        const ts = form.get("ts") ?? "";
        if (!/^\d+\.\d+$/.test(ts)) {
          return json({ ok: false, error: "invalid_timestamp" });
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        readMarks.set(`${known.userId}:${channel.id}`, ts);
        return json({ ok: true });
      }
      case "conversations.join":
      case "conversations.invite": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const index = channels.findIndex((entry) => entry.id === form.get("channel"));
        const channel = channels[index];
        const isPrivate = channel?.isPrivate ?? false;
        if (
          channel === undefined ||
          channel.teamId !== known.teamId ||
          (isPrivate && !channel.members.includes(known.userId))
        ) {
          return json({ ok: false, error: "channel_not_found" });
        }
        if (channel.isArchived === true) {
          return json({ ok: false, error: "is_archived" });
        }
        const joining = method === "conversations.join" ? known.userId : (form.get("users") ?? "");
        if (method === "conversations.join") {
          if (isPrivate) {
            return json({ ok: false, error: "method_not_supported_for_channel_type" });
          }
          const scope = known.botId === undefined ? "channels:write" : "channels:join";
          if (!known.scopes.includes(scope)) {
            return json({ ok: false, error: "missing_scope" });
          }
        } else {
          if (!channel.members.includes(known.userId)) {
            return json({ ok: false, error: "not_in_channel" });
          }
          const scopes = isPrivate
            ? ["groups:write.invites", "groups:write"]
            : ["channels:write.invites", "channels:write"];
          if (!scopes.some((scope) => known.scopes.includes(scope))) {
            return json({ ok: false, error: "missing_scope" });
          }
          if (joining === "" || joining.includes(",")) {
            return json({ ok: false, error: "user_not_found" });
          }
          if (channel.members.includes(joining)) {
            return json({ ok: false, error: "already_in_channel" });
          }
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        const already = channel.members.includes(joining);
        if (!already) {
          channels[index] = { ...channel, members: [...channel.members, joining] };
        }
        const object = channelObject(channels[index] ?? channel, joining, true);
        return json(
          already
            ? {
                ok: true,
                channel: object,
                warning: "already_in_channel",
                response_metadata: { warnings: ["already_in_channel"] },
              }
            : { ok: true, channel: object },
        );
      }
      case "conversations.create": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const isPrivate = form.get("is_private") === "true";
        const requiredScope =
          known.botId !== undefined
            ? isPrivate
              ? "groups:write"
              : "channels:manage"
            : isPrivate
              ? "groups:write"
              : "channels:write";
        if (!known.scopes.includes(requiredScope)) {
          return json({ ok: false, error: "missing_scope" });
        }
        const name = form.get("name") ?? "";
        if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name)) {
          return json({ ok: false, error: "invalid_name" });
        }
        if (channels.some((entry) => entry.teamId === known.teamId && entry.name === name)) {
          return json({ ok: false, error: "name_taken" });
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        createdChannelCount += 1;
        const id = `C0SH${String(createdChannelCount).padStart(6, "0")}`;
        const createdAt = Math.floor(Date.now() / 1000);
        const createdChannel: FakeSlackChannel = {
          id,
          teamId: known.teamId,
          name,
          isPrivate,
          isShared: false,
          isArchived: false,
          members: [known.userId],
          created: createdAt,
          creator: known.userId,
        };
        channels.push(createdChannel);
        return json({ ok: true, channel: channelObject(createdChannel, known.userId, true) });
      }
      case "conversations.archive": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const index = channels.findIndex((entry) => entry.id === form.get("channel"));
        const channel = channels[index];
        const isPrivate = channel?.isPrivate ?? false;
        if (
          channel === undefined ||
          channel.teamId !== known.teamId ||
          (isPrivate && !channel.members.includes(known.userId))
        ) {
          return json({ ok: false, error: "channel_not_found" });
        }
        const allowedScopes =
          known.botId !== undefined
            ? isPrivate
              ? ["groups:write"]
              : ["channels:manage", "channels:write"]
            : isPrivate
              ? ["groups:write"]
              : ["channels:write"];
        if (!allowedScopes.some((scope) => known.scopes.includes(scope))) {
          return json({ ok: false, error: "missing_scope" });
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        if (channel.isArchived === true) {
          return json({ ok: false, error: "already_archived" });
        }
        channels[index] = { ...channel, isArchived: true };
        return json({ ok: true });
      }
      case "conversations.inviteShared": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        if (known.botId === undefined) {
          return json({ ok: false, error: "not_allowed_token_type" });
        }
        if (!known.scopes.includes("conversations.connect:write")) {
          return json({ ok: false, error: "missing_scope" });
        }
        const index = channels.findIndex((entry) => entry.id === form.get("channel"));
        const channel = channels[index];
        if (channel === undefined || channel.teamId !== known.teamId) {
          return json({ ok: false, error: "channel_not_found" });
        }
        if (!channel.members.includes(known.userId)) {
          return json({ ok: false, error: "not_in_channel" });
        }
        if (channel.isArchived === true) {
          return json({ ok: false, error: "is_archived" });
        }
        const email = (form.get("emails") ?? "").trim();
        if (email === "") {
          return json({ ok: false, error: "restricted_action" });
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        sharedInviteCount += 1;
        const inviteId = `I0SH${String(sharedInviteCount).padStart(6, "0")}`;
        const externalLimited = form.get("external_limited") !== "false";
        sharedInvites.push({ inviteId, channelId: channel.id, email, externalLimited });
        channels[index] = { ...channel, isShared: true };
        return json({ ok: true, invite_id: inviteId, is_legacy_shared_channel: false });
      }
      case "chat.postMessage":
      case "chat.update":
      case "chat.delete":
      case "reactions.add":
      case "reactions.remove": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const scope = method.startsWith("chat.") ? "chat:write" : "reactions:write";
        if (!known.scopes.includes(scope)) {
          return json({ ok: false, error: "missing_scope" });
        }
        const channel = channels.find((entry) => entry.id === form.get("channel"));
        if (
          channel === undefined ||
          channel.teamId !== known.teamId ||
          ((channel.isPrivate ?? false) && !channel.members.includes(known.userId))
        ) {
          return json({ ok: false, error: "channel_not_found" });
        }
        if (!channel.members.includes(known.userId)) {
          return json({ ok: false, error: "not_in_channel" });
        }
        if (channel.isArchived === true) {
          return json({ ok: false, error: "is_archived" });
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        // A channel read from its plain list of `ts`es until now keeps them.
        const full: Array<FakeSlackMessage> =
          messagesOf.get(channel.id) ??
          (channel.messages ?? []).map((ts) => ({
            type: "message",
            user: "U0000ADA01",
            text: "Hello",
            ts,
          }));
        messagesOf.set(channel.id, full);
        const text = form.get("text") ?? "";
        if (method === "chat.postMessage") {
          if (text.length > 4000) {
            return json({ ok: false, error: "msg_too_long" });
          }
          if (customizeRefused(known, form)) {
            return json({ ok: false, error: "missing_scope" });
          }
          posted += 1;
          const ts = `${Math.floor(Date.now() / 1000)}.${String(posted).padStart(6, "0")}`;
          const threadTs = form.get("thread_ts");
          full.push({
            type: "message",
            ...postedBy(known, form),
            text,
            ts,
            ...(threadTs === null ? {} : { thread_ts: threadTs }),
            ...(threadTs !== null && form.get("reply_broadcast") === "true"
              ? { subtype: "thread_broadcast" }
              : {}),
          });
          return json({
            ok: true,
            channel: channel.id,
            ts,
            message: { type: "message", ...postedBy(known, form), text, ts },
          });
        }
        const target = full.find(
          (message) => message.ts === (form.get("ts") ?? form.get("timestamp")),
        );
        if (target === undefined) {
          return json({ ok: false, error: "message_not_found" });
        }
        const index = full.indexOf(target);
        if (method === "chat.update") {
          if (!postedWith(target, known)) {
            return json({ ok: false, error: "cant_update_message" });
          }
          if (text.length > 4000) {
            return json({ ok: false, error: "msg_too_long" });
          }
          posted += 1;
          full[index] = {
            ...target,
            text,
            edited: {
              user: known.userId,
              ts: `${Math.floor(Date.now() / 1000)}.${String(posted).padStart(6, "0")}`,
            },
          };
          return json({ ok: true, channel: channel.id, ts: target.ts, text });
        }
        if (method === "chat.delete") {
          if (!postedWith(target, known) && !deletingAny.has(known.userId)) {
            return json({ ok: false, error: "cant_delete_message" });
          }
          full.splice(index, 1);
          return json({ ok: true, channel: channel.id, ts: target.ts });
        }
        const name = form.get("name") ?? "";
        const reactions = fakeReactionsOf(target);
        const reaction = reactions.find((entry) => entry.name === name);
        const has = reaction?.users.includes(known.userId) === true;
        if (method === "reactions.add") {
          if (has) {
            return json({ ok: false, error: "already_reacted" });
          }
          const reactors = [...(reaction?.users ?? []), known.userId];
          full[index] = {
            ...target,
            reactions: [
              ...reactions.filter((entry) => entry.name !== name),
              { name, users: reactors, count: reactors.length },
            ],
          };
          return json({ ok: true });
        }
        if (!has) {
          return json({ ok: false, error: "no_reaction" });
        }
        const left = (reaction?.users ?? []).filter((user) => user !== known.userId);
        full[index] = {
          ...target,
          reactions: [
            ...reactions.filter((entry) => entry.name !== name),
            ...(left.length === 0 ? [] : [{ name, users: left, count: left.length }]),
          ],
        };
        return json({ ok: true });
      }
      case "files.info":
      case "files.getUploadURLExternal":
      case "files.completeUploadExternal": {
        const token = bearerToken(request);
        const known = token === undefined ? undefined : tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        const scope = method === "files.info" ? "files:read" : "files:write";
        if (!known.scopes.includes(scope)) {
          return json({ ok: false, error: "missing_scope" });
        }
        if (method === "files.info") {
          const file = files.get(form.get("file") ?? "");
          if (file === undefined) {
            return json({ ok: false, error: "file_not_found" });
          }
          // As Slack does: a private channel's share shows only to its members.
          const isPrivate = (channelId: string) =>
            channels.find((channel) => channel.id === channelId)?.isPrivate === true;
          const shares = Object.entries(file.shares ?? {}).filter(
            ([channelId]) =>
              !isPrivate(channelId) ||
              channels.find((channel) => channel.id === channelId)?.members.includes(known.userId),
          );
          const publicShares = shares.filter(([channelId]) => !isPrivate(channelId));
          const privateShares = shares.filter(([channelId]) => isPrivate(channelId));
          const byChannel = (list: typeof shares) =>
            Object.fromEntries(list.map(([channel, ts]) => [channel, [{ ts, reply_count: 0 }]]));
          return json({
            ok: true,
            file: {
              ...slackFileObject(file),
              shares: { public: byChannel(publicShares), private: byChannel(privateShares) },
              channels: publicShares.map(([channel]) => channel),
              groups: privateShares.map(([channel]) => channel),
            },
          });
        }
        if (method === "files.getUploadURLExternal") {
          const length = Number(form.get("length") ?? "0");
          const name = form.get("filename") ?? "";
          if (!Number.isInteger(length) || length < 1 || name === "") {
            return json({ ok: false, error: "missing_argument" });
          }
          uploadsMade += 1;
          const id = `F0UP${String(uploadsMade).padStart(6, "0")}`;
          const onSlack = `https://files.slack.com/upload/v1/fake${uploadsMade}`;
          const address =
            nextUploadAddress === "off-host"
              ? `https://files.example.invalid/upload/v1/fake${uploadsMade}`
              : nextUploadAddress === "redirect"
                ? `https://files.slack.com/upload/v1/moved${uploadsMade}`
                : onSlack;
          if (nextUploadAddress === "redirect") {
            uploads.set(address, { id, name, length, movedTo: onSlack });
          }
          nextUploadAddress = "slack";
          uploads.set(onSlack, { id, name, length });
          if (address !== onSlack && !uploads.has(address)) {
            uploads.set(address, { id, name, length });
          }
          written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
          return json({ ok: true, upload_url: address, file_id: id });
        }
        const listed: unknown = JSON.parse(form.get("files") ?? "[]");
        const wanted = Array.isArray(listed)
          ? listed.flatMap((entry: unknown) =>
              typeof entry === "object" &&
              entry !== null &&
              typeof Reflect.get(entry, "id") === "string"
                ? [String(Reflect.get(entry, "id"))]
                : [],
            )
          : [];
        const sent = wanted.map((id) => [...uploads.values()].find((upload) => upload.id === id));
        if (wanted.length === 0 || sent.some((upload) => upload?.bytes === undefined)) {
          return json({ ok: false, error: "file_not_found" });
        }
        const channel = channels.find((entry) => entry.id === form.get("channel_id"));
        if (channel === undefined || channel.teamId !== known.teamId) {
          return json({ ok: false, error: "channel_not_found" });
        }
        if (!channel.members.includes(known.userId)) {
          return json({ ok: false, error: "not_in_channel" });
        }
        if (customizeRefused(known, form)) {
          return json({ ok: false, error: "missing_scope" });
        }
        written.push({ method, userId: known.userId, form: Object.fromEntries(form) });
        posted += 1;
        const ts = `${Math.floor(Date.now() / 1000)}.${String(posted).padStart(6, "0")}`;
        const threadTs = form.get("thread_ts");
        const shared: Array<FakeSlackFile> = [];
        for (const upload of sent) {
          if (upload?.bytes === undefined) {
            continue;
          }
          const file: FakeSlackFile = {
            id: upload.id,
            name: upload.name,
            bytes: upload.bytes,
            shares: { [channel.id]: ts },
          };
          files.set(file.id, file);
          shared.push(file);
        }
        const full: Array<FakeSlackMessage> = messagesOf.get(channel.id) ?? [];
        messagesOf.set(channel.id, full);
        full.push({
          type: "message",
          subtype: "file_share",
          ...postedBy(known, form),
          // A bot's share keeps `file_share`, as Slack's file messages do (untried).
          ...(known.botId === undefined ? {} : { subtype: "file_share" }),
          text: form.get("initial_comment") ?? "",
          ts,
          upload: true,
          files: shared.map(slackFileObject),
          ...(threadTs === null ? {} : { thread_ts: threadTs }),
        });
        return json({
          ok: true,
          files: shared.map((file) => ({ id: file.id, title: file.name })),
        });
      }
      default:
        return json({ ok: false, error: "unknown_method" });
    }
  };

  /** Slack's file hosts: a file's bytes, its small picture, and the upload addresses. */
  const answerFileHost = async (request: Request): Promise<Response> => {
    const withToken = request.headers.get("authorization") !== null;
    fileRequests.push({
      url: request.url,
      withToken,
      authorization: request.headers.get("authorization"),
      acceptEncoding: request.headers.get("accept-encoding"),
    });
    const given = fileAnswers.get(request.url);
    if (given !== undefined) {
      return given(request);
    }
    const url = new URL(request.url);
    if (url.hostname !== "files.slack.com") {
      return new Response("not found", { status: 404 });
    }
    if (request.method === "POST") {
      const upload = uploads.get(request.url);
      if (upload === undefined) {
        return new Response("", { status: 404 });
      }
      if (upload.movedTo !== undefined) {
        await request.body?.cancel();
        return new Response("", { status: 307, headers: { location: upload.movedTo } });
      }
      if (refuseNextUpload || uploadRefusals.has(request.url)) {
        refuseNextUpload = false;
        await request.body?.cancel();
        return new Response("", { status: 400 });
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length !== upload.length) {
        return new Response("", { status: 400 });
      }
      upload.bytes = bytes;
      return new Response("OK", { status: 200 });
    }
    const token = bearerToken(request);
    const known = token === undefined ? undefined : tokens.get(token);
    if (known === undefined || known.revoked || !known.scopes.includes("files:read")) {
      // Not signed in: Slack's login page, on another host.
      return new Response("", {
        status: 302,
        headers: { location: "https://example-team.slack.com/?redir=%2Ffiles" },
      });
    }
    for (const file of files.values()) {
      if (request.url === fakeThumbUrl(file) && file.thumb !== undefined) {
        return new Response(new Blob([file.thumb.slice()]), { status: 200 });
      }
      if (request.url === fakeFileUrl(file)) {
        if (file.redirectTo !== undefined) {
          return new Response("", { status: 302, headers: { location: file.redirectTo } });
        }
        const bytes =
          file.extraBytes === undefined
            ? file.bytes
            : new Uint8Array([...file.bytes, ...new Uint8Array(file.extraBytes)]);
        const headers: Record<string, string> = {
          "content-type": file.contentType ?? "application/octet-stream",
        };
        if (file.body !== undefined) {
          return new Response(file.body(), { status: 200, headers });
        }
        if (file.contentLength !== undefined) {
          headers["content-length"] = String(file.contentLength);
        }
        if (file.stallAfter !== undefined) {
          const first = bytes.slice(0, file.stallAfter);
          // Sends the first bytes, then nothing until the reader cancels.
          const silent = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(first);
            },
          });
          return new Response(silent, { status: 200, headers });
        }
        return new Response(new Blob([bytes.slice()]), { status: 200, headers });
      }
    }
    return new Response("not found", { status: 404 });
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith(slackApiBase) && !pictures.has(request.url)) {
      const host = new URL(request.url).hostname;
      if (
        host === "files.slack.com" ||
        host.endsWith(".slack.com") ||
        host === "files.example.invalid"
      ) {
        return answerFileHost(request);
      }
    }
    if (!request.url.startsWith(slackApiBase)) {
      // Slack's picture hosts: what a test put there, else not found.
      picturesAsked.push(request.url);
      const picture = pictures.get(request.url);
      return picture === undefined ? new Response("", { status: 404 }) : picture();
    }
    const method = request.url.slice(slackApiBase.length);
    calls.push(method);
    const callerToken = bearerToken(request);
    callers.push({
      method,
      userId: callerToken === undefined ? null : (tokens.get(callerToken)?.userId ?? null),
    });
    // A call held until the next call of the same method arrives.
    for (const release of releases.splice(0)) {
      release();
    }
    if (heldUntilNext.delete(method)) {
      await new Promise<void>((resolve) => releases.push(resolve));
    }
    const numbered = rateLimitedCalls.get(method);
    if (
      numbered !== undefined &&
      calls.filter((call) => call === method).length === numbered.call
    ) {
      rateLimitedCalls.delete(method);
      return new Response("", {
        status: 429,
        headers: { "retry-after": String(numbered.seconds) },
      });
    }
    const retryAfter = rateLimited.get(method);
    if (retryAfter !== undefined) {
      rateLimited.delete(method);
      return new Response("", { status: 429, headers: { "retry-after": String(retryAfter) } });
    }
    if (failing.delete(method)) {
      return new Response("upstream failure", { status: 500 });
    }
    const refusal = refusing.get(method);
    if (refusal !== undefined) {
      return json({ ok: false, error: refusal });
    }
    if (method === "users.list") {
      const token = bearerToken(request);
      listCallers.push(token === undefined ? null : (tokens.get(token)?.userId ?? null));
    }
    const answered = await answer(method, request);
    if (losing.delete(method)) {
      // The work is done; the answer never arrives.
      return new Response("upstream failure", { status: 500 });
    }
    const after = afterCalls.get(method);
    if (after !== undefined && calls.filter((call) => call === method).length === after.call) {
      afterCalls.delete(method);
      await after.run();
    }
    return answered;
  };

  return {
    fetch,
    /** This stand-in's teams. */
    teams,
    /** This stand-in's people who approve the app. */
    people,
    /** Every method called, in order: names only. */
    calls,
    repliesCursors,
    /** Every `conversations.replies` cursor given so far stops working (`invalid_cursor`). */
    expireCursors: () => void (cursorGeneration.value += 1),
    /** History and replies calls answer at most `count` messages, as on Slack's slow tier. */
    capMessagesPerCall: (count: number) => void (messagesPerCall.value = count),
    /** Every write Zeke made as a person, in order: the method, whose token, the form sent. */
    written,
    /** A person's read cursor in a channel, as `conversations.mark` last set it. */
    readMarkOf: (userId: string, channelId: string) => readMarks.get(`${userId}:${channelId}`),
    /** `conversations.info` answers without `last_read` from now on. */
    omitLastRead: () => void (lastReadOmitted.value = true),
    /** `conversations.info` answers every member this `last_read`, whatever it is. */
    answerLastReadAs: (value: string) => void (lastReadAnswer.value = value),
    /** The person reads the channel in Slack itself, up to `ts`. */
    readInSlack: (userId: string, channelId: string, ts: string) =>
      void readMarks.set(`${userId}:${channelId}`, ts),
    /** A channel's messages as Slack holds them now (once anything was posted there). */
    messagesIn: (channelId: string): ReadonlyArray<FakeSlackMessage> =>
      messagesOf.get(channelId) ?? [],
    /** The next call of `method` does its work, then answers 500 as if its answer were lost. */
    loseAnswerNext: (method: string) => void losing.add(method),
    /** The Slack user whose token made each `users.list` call, in order. */
    listCallers,
    /**
     * Runs `run` once the `call`-th call of `method` (counting from 1, all
     * calls so far included) has its answer, before handing it back.
     */
    afterCall: (method: string, call: number, run: () => Promise<unknown>) =>
      void afterCalls.set(method, { call, run }),
    /** Every address outside the Web API asked for, in order: Slack's picture hosts. */
    picturesAsked,
    /** Adds a file to the stand-in's Slack (or replaces the one with that id). */
    addFile: (file: FakeSlackFile) => void files.set(file.id, file),
    /** Deletes file `slackFileId`: `files.info` answers `file_not_found`. */
    removeFile: (slackFileId: string) => void files.delete(slackFileId),
    /** Every request outside the Web API (file hosts and others): its address and the token it carried. */
    fileRequests,
    /** Every Web API call's method and its token's person, in order. */
    callers,
    /** The person a token was issued to, if it was. */
    ownerOf: (token: string) => tokens.get(token)?.userId,
    /** Answers `address` on Slack's file hosts with what `respond` makes, every time it is asked. */
    answerFileAt: (address: string, respond: (request: Request) => Response | Promise<Response>) =>
      void fileAnswers.set(address, respond),
    /** A new token of `userId` in the test team, granted `scopes` (comma-separated). */
    issueToken: (userId: string, scopes: string) => {
      const token = `fake-other-token-${crypto.randomUUID()}`;
      tokens.set(token, {
        teamId: teams.test.id,
        userId,
        scopes: scopes.split(","),
        revoked: false,
      });
      return token;
    },
    /** The bytes an upload sent, by the file's Slack id, once they arrived. */
    uploadedBytes: (slackFileId: string) =>
      [...uploads.values()].find((upload) => upload.id === slackFileId)?.bytes,
    /** The next `POST` of a file's bytes to an upload address answers 400. */
    refuseNextUpload: () => {
      refuseNextUpload = true;
    },
    /** The next `files.getUploadURLExternal` answers an address off Slack's hosts, or one that redirects. */
    answerNextUploadAddress: (kind: "off-host" | "redirect") => {
      nextUploadAddress = kind;
    },
    /** Answers `address` (a picture host's) with what `respond` makes, each time it is asked. */
    addPicture: (address: string, respond: () => Response) => {
      pictures.set(address, respond);
    },
    /** `team.info`'s `icon` for `teamId` from now on (`undefined`: none, as before). */
    setTeamIcon: (teamId: string, icon: Readonly<Record<string, unknown>> | undefined) => {
      if (icon === undefined) {
        teamIcons.delete(teamId);
      } else {
        teamIcons.set(teamId, icon);
      }
    },
    /**
     * The Slack workspace's custom emoji from now on, as `emoji.list`
     * answers (`name → address`, or `alias:<name>`); each address a test
     * serves with {@link addPicture}.
     */
    setEmoji: (entries: Readonly<Record<string, string>>) => {
      emojiList.clear();
      for (const [name, value] of Object.entries(entries)) {
        emojiList.set(name, value);
      }
    },

    /**
     * The person approves the app at Slack: answers the code Slack sends
     * the browser back with, for `redirectUri`, granting `scopes` (those of
     * {@link grantScopes} when left out).
     */
    approve: (
      person: { readonly id: string; readonly teamId: string },
      redirectUri: string,
      scopes?: string,
      bot?: FakeBotApproval,
    ) => {
      const code = `0000.${crypto.randomUUID()}`;
      codes.set(code, {
        teamId: person.teamId,
        userId: person.id,
        redirectUri,
        scopes,
        bot,
        used: false,
      });
      return code;
    },
    /** The live bot token of `teamId`, if Slack installed the bot there. */
    botTokenOf: (teamId: string) =>
      [...tokens.entries()].find(
        ([, known]) => !known.revoked && known.teamId === teamId && known.botId !== undefined,
      )?.[0],
    /** Adds a person to the stand-in's Slack (or replaces the one with that id). */
    addUser: (user: FakeSlackUser) => {
      const index = users.findIndex((entry) => entry.id === user.id);
      if (index === -1) {
        users.push(user);
      } else {
        users[index] = user;
      }
    },
    /** Adds a Slack app's bot, for `bots.info`. */
    addBot: (bot: FakeSlackBot) => void bots.push(bot),
    /**
     * Adds a whole message to a channel's history, for `conversations.history`
     * and `conversations.replies` (a channel with any is read from these).
     */
    addMessage: (channelId: string, message: FakeSlackMessage) => {
      const list = messagesOf.get(channelId) ?? [];
      messagesOf.set(channelId, [...list.filter((entry) => entry.ts !== message.ts), message]);
    },
    /** Adds a channel to the stand-in's Slack (or replaces the one with that id). */
    addChannel: (channel: FakeSlackChannel) => {
      const index = channels.findIndex((entry) => entry.id === channel.id);
      if (index === -1) {
        channels.push(channel);
      } else {
        channels[index] = channel;
      }
    },
    /** Changes a channel in place: its people, its name, archived, shared, its messages. */
    changeChannel: (id: string, change: Partial<FakeSlackChannel>) => {
      const index = channels.findIndex((entry) => entry.id === id);
      const channel = channels[index];
      if (channel !== undefined) {
        channels[index] = { ...channel, ...change };
      }
    },
    /** The Slack user ids in a channel now, as joins and invites leave them. */
    membersOf: (id: string) => channels.find((entry) => entry.id === id)?.members ?? [],
    /** One channel's current state in the stand-in, by id. */
    channelOf: (id: string) => channels.find((entry) => entry.id === id),
    /** Every channel currently in the stand-in. */
    allChannels: () => [...channels],
    /** Every `conversations.inviteShared` sent in this stand-in. */
    sharedInvites,
    /** Removes a channel, as deleting it in Slack would. */
    removeChannel: (id: string) => {
      const index = channels.findIndex((entry) => entry.id === id);
      if (index !== -1) {
        channels.splice(index, 1);
      }
    },
    /** The `call`-th call of `method` (counting from 1, all calls so far included) answers 429. */
    rateLimitCall: (method: string, call: number, seconds: number) =>
      void rateLimitedCalls.set(method, { call, seconds }),
    /** Revokes every token of a person at Slack, as their removing the app would. */
    revokePerson: (userId: string) => {
      for (const token of tokens.values()) {
        if (token.userId === userId) {
          token.revoked = true;
        }
      }
    },
    /** The tokens issued so far that Slack still accepts. */
    liveTokens: () =>
      [...tokens.entries()].filter(([, token]) => !token.revoked).map(([value]) => value),
    /** Every token issued so far, revoked or not. */
    issuedTokens: () => [...tokens.keys()],
    /** The next call of `method` answers 429 with `Retry-After: seconds`. */
    rateLimitNext: (method: string, seconds: number) => void rateLimited.set(method, seconds),
    /** The next call of `method` answers 500. */
    failNext: (method: string) => void failing.add(method),
    /** Slack lets person `userId`'s tokens delete anyone's message from now on, as an admin. */
    letDeleteAny: (userId: string) => void deletingAny.add(userId),
    /** Every call of `method` from now on answers `ok: false` with `error`; `null` stops. */
    refuseCalls: (method: string, error: string | null) =>
      void (error === null ? refusing.delete(method) : refusing.set(method, error)),
    /**
     * The next call of `method` is not answered until another call to
     * Slack arrives: one slow call that only a call made beside it ends.
     */
    holdNextUntilAnother: (method: string) => void heldUntilNext.add(method),
    /** Slack ends `token`, as when the person removes the app's access there. */
    revokeToken: (token: string) => {
      const known = tokens.get(token);
      if (known !== undefined) {
        known.revoked = true;
      }
    },
    /** The scopes `oauth.v2.access` says the person granted, from now on. */
    grantScopes: (scopes: string) => {
      grantedScopes = scopes;
    },
    /** `oauth.v2.access` answers with no team name from now on, as Sign in with Slack's example. */
    omitTeamNameInAccess: () => {
      omitTeamName = true;
    },
    /**
     * `oauth.v2.access` answers as for an install on a whole Enterprise
     * organisation from now on: `team` is `null`.
     */
    answerAsEnterpriseInstall: () => {
      enterpriseInstall = true;
    },
    /** A user-only `oauth.v2.access` answers the bot's fields as `null` from now on. */
    answerNullBotFields: () => {
      nullBotFields = true;
    },
  };
};

export type FakeSlack = ReturnType<typeof makeFakeSlack>;

/**
 * A request Slack would send to the events address with `body`, signed
 * with the stand-in's signing secret at `timestamp` (now, unless given).
 */
export const signedEventRequest = (
  body: unknown,
  options: { readonly timestamp?: number; readonly signingSecret?: string } = {},
) =>
  Effect.gen(function* () {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
    const signature = yield* slackSignatureOf(
      options.signingSecret ?? fakeSlackApp.signingSecret,
      timestamp,
      new TextEncoder().encode(text),
    );
    return {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body: text,
    } satisfies RequestInit;
  });

/** Event bodies in the shapes of Slack's documented examples, with invented ids. */
let lastEventTime = 1_700_000_000;

/** A dispatch time (`event_time`, seconds) later than every one before. */
const nextEventTime = () => {
  lastEventTime += 1;
  return lastEventTime;
};

let lastEventTs = 0;

/** An event's own `event_ts`, later than every one before. */
const nextEventTs = () => {
  lastEventTs += 1;
  return `1800000000.${String(lastEventTs).padStart(6, "0")}`;
};

export const slackEvents = {
  urlVerification: (challenge: string) => ({
    token: "Jhj5dZrVaK7ZwHHjRyZWjbDl",
    challenge,
    type: "url_verification",
  }),
  tokensRevoked: (
    teamId: string,
    userIds: ReadonlyArray<string>,
    botUserIds: ReadonlyArray<string> = [],
  ) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "tokens_revoked", tokens: { oauth: [...userIds], bot: [...botUserIds] } },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  appUninstalled: (teamId: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "app_uninstalled" },
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: someoneId, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  /** `file_deleted`, as Slack's page shows it (https://docs.slack.dev/reference/events/file_deleted). */
  fileDeleted: (teamId: string, slackFileId: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "file_deleted", file_id: slackFileId, event_ts: "1700000000.000004" },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  /** `file_unshared`, as Slack's page shows it (https://docs.slack.dev/reference/events/file_unshared). */
  fileUnshared: (teamId: string, slackFileId: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "file_unshared", file_id: slackFileId, file: { id: slackFileId } },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  userChange: (teamId: string, user: FakeSlackUser) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "user_change", user: slackUserObject(user), cache_ts: 1_700_000_000 },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  teamJoin: (teamId: string, user: FakeSlackUser) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "team_join", user: slackUserObject(user) },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  /**
   * A channel event (`channel_rename`, `member_left_channel`,
   * `channel_id_changed`, a `message` of an archive subtype…) with the
   * documented envelope, delivered through `userId`'s authorization.
   */
  channel: (teamId: string, event: Record<string, unknown>, userId: string = someoneId) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event,
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: userId, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    // Each later event dispatched a second later, as Slack's would be.
    event_time: nextEventTime(),
  }),
  /**
   * A `message` event of channel `channel` (https://docs.slack.dev/reference/events/message):
   * a person's message unless `message` says otherwise (`bot_id`,
   * `subtype`, `thread_ts`).
   */
  message: (teamId: string, channel: string, message: FakeSlackMessage) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: "message",
      channel,
      channel_type: "channel",
      event_ts: message.ts,
      ...message,
    },
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: someoneId, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: Number(message.ts.split(".")[0]),
  }),
  /** `message_changed` (https://docs.slack.dev/reference/events/message/message_changed). */
  messageChanged: (
    teamId: string,
    channel: string,
    message: FakeSlackMessage,
    at: string,
    previous?: FakeSlackMessage,
  ) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: "message",
      subtype: "message_changed",
      hidden: true,
      channel,
      ts: at,
      message: { type: "message", edited: { user: message["user"], ts: at }, ...message },
      ...(previous === undefined ? {} : { previous_message: { type: "message", ...previous } }),
    },
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: someoneId, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: Number(at.split(".")[0]),
  }),
  /** `message_deleted` (https://docs.slack.dev/reference/events/message/message_deleted). */
  messageDeleted: (teamId: string, channel: string, deletedTs: string, at: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: "message",
      subtype: "message_deleted",
      hidden: true,
      channel,
      ts: at,
      deleted_ts: deletedTs,
    },
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: someoneId, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: Number(at.split(".")[0]),
  }),
  /** `reaction_added` or `reaction_removed` (https://docs.slack.dev/reference/events/reaction_added). */
  reaction: (
    teamId: string,
    input: {
      readonly type: "reaction_added" | "reaction_removed";
      readonly user: string;
      readonly reaction: string;
      readonly channel: string;
      readonly ts: string;
      readonly itemUser?: string;
      /** The event's own `event_ts`; one later than every one before when left out. */
      readonly eventTs?: string;
    },
  ) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: input.type,
      user: input.user,
      reaction: input.reaction,
      ...(input.itemUser === undefined ? {} : { item_user: input.itemUser }),
      item: { type: "message", channel: input.channel, ts: input.ts, channel_type: "channel" },
      event_ts: input.eventTs ?? nextEventTs(),
    },
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: someoneId, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: 1_800_000_000,
  }),
  reactionAdded: (teamId: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: "reaction_added",
      user: someoneElseId,
      reaction: "thumbsup",
      item_user: someoneId,
      item: { type: "message", channel: "C0000GEN01", ts: "1360782400.498405" },
      event_ts: "1360782804.083113",
    },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  /** `shared_channel_invite_accepted` or `shared_channel_invite_declined` (top-level `event.channel`). */
  sharedChannelInvite: (
    teamId: string,
    input: {
      readonly type: "shared_channel_invite_accepted" | "shared_channel_invite_declined";
      readonly inviteId?: string;
      readonly channelId?: string;
      readonly approvalRequired?: boolean;
    },
  ) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: input.type,
      ...(input.type === "shared_channel_invite_accepted"
        ? { approval_required: input.approvalRequired ?? false }
        : {}),
      invite: input.inviteId === undefined ? {} : { id: input.inviteId },
      ...(input.channelId === undefined
        ? {}
        : {
            channel: {
              id: input.channelId,
              is_channel: false,
              is_private: true,
              name: "shared",
            },
          }),
    },
    type: "event_callback",
    authorizations: [
      {
        team_id: teamId,
        user_id: fakeBotUserId(teamId),
        is_bot: true,
        is_enterprise_install: false,
      },
    ],
    event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
    event_time: 1_800_000_100,
  }),
};

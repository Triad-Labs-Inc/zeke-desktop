import { Schema } from "effect";
import {
  customEmojiMaxBytes,
  customEmojiMaxSide,
  maxCustomEmoji,
  slackEmojiLeftOutNamed,
  slackEmojiSkipReasons,
} from "./customEmojiNames.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * A workspace's own custom emoji (Settings › Emoji), and the one-time
 * import of the connected Slack workspace's: what the server and the
 * desktop app exchange. The rules without Effect are
 * `customEmojiNames.ts` (names, limits, a custom reaction's form) and
 * `customEmojiImages.ts` (what an image may be); who may do what is
 * `canAddCustomEmoji`, `canRemoveCustomEmoji` and `canImportSlackEmoji` in
 * `workspacePermissions.ts`.
 *
 * - `GET workspaceEmojiPath` answers {@link CustomEmojiList} to every
 *   member, guests included (they read and react with them too), newest
 *   first.
 * - `POST workspaceEmojiPath?name=<name>` with the image's raw bytes and
 *   `content-type: application/octet-stream` (the CSRF rule of raw bytes,
 *   as a message file's piece) adds one: at most `customEmojiMaxBytes`, a
 *   PNG, JPEG, GIF or WebP by its bytes, at most `customEmojiMaxSide` a
 *   side. Answers {@link CustomEmojiAdded}. Everyone but guests.
 * - `DELETE workspaceEmojiItemPath` (with `content-type: application/json`
 *   and no body) removes one: the owner and admins any, the person who
 *   added it their own. Answers {@link CustomEmojiRemoved}; one already
 *   gone is the one {@link CustomEmojiNotFound}.
 * - `GET customEmojiImagePath` serves an emoji's image to every member. An
 *   emoji's id names one image for ever (a new image is a new emoji with a
 *   new id), so the answer may be kept a year (`immutable`); a removed one
 *   is the one 404.
 * - `GET workspaceEmojiImportPath` answers {@link SlackEmojiImport}: where
 *   the asker stands with Slack, and the last import.
 * - `POST workspaceEmojiImportPath` (JSON, `{}`) starts an import, owners
 *   and admins only, with their own connected Slack account, which needs
 *   Slack's `emoji:read` (an optional scope): without it the answer is
 *   {@link SlackEmojiScopeMissing}, whose sentence says who connects again
 *   and how (their own Slack account, with `emoji: true` on the connect
 *   request, `StartSlackConnectRequest`). It reads Slack's list once,
 *   then adds the emoji Zeke does not have in the background; pressing
 *   it again later adds only the new ones. One already running is
 *   answered as it is. Answers {@link SlackEmojiImport}.
 *
 * Every change (an emoji added, removed or imported) tells the
 * workspace's room `CustomEmojiChanged` (`Live.ts`): apps read the list
 * again. It notifies nobody.
 *
 * Messages and reactions keep an emoji's name, never its image: a custom
 * reaction is `:name:` (`reactionOf` in `reactionEmoji.ts`), and text
 * keeps `:name:` as written.
 */

/** `GET` the list, `POST` an emoji's bytes (`?name=`). */
export const workspaceEmojiPath = (workspaceId: string) => `${workspacePath(workspaceId)}/emoji`;

/** `POST workspaceEmojiPath` with the name in the query. */
export const workspaceEmojiAddPath = (workspaceId: string, name: string) =>
  `${workspaceEmojiPath(workspaceId)}?name=${encodeURIComponent(name)}`;

/** `DELETE` one emoji. */
export const workspaceEmojiItemPath = (workspaceId: string, emojiId: string) =>
  `${workspaceEmojiPath(workspaceId)}/${encodeURIComponent(emojiId)}`;

/** `GET` one emoji's image: the same bytes for ever. */
export const customEmojiImagePath = (workspaceId: string, emojiId: string) =>
  `${workspaceEmojiItemPath(workspaceId, emojiId)}/image`;

/** `GET` the import's state, `POST` to start one. */
export const workspaceEmojiImportPath = (workspaceId: string) =>
  `${workspaceEmojiPath(workspaceId)}/import`;

/** Where an emoji came from: added in Zeke, or imported from Slack. */
export const CustomEmojiSource = Schema.Literals(["zeke", "slack"]);

export type CustomEmojiSource = typeof CustomEmojiSource.Type;

/** One custom emoji of a workspace. */
export const CustomEmoji = Schema.Struct({
  /** Names its image for ever: `customEmojiImagePath`. */
  id: Schema.String,
  /** Without colons: written `:name:`. */
  name: Schema.String,
  /** Its other names (Slack's aliases), shown as "Also :name:". */
  aliases: Schema.Array(Schema.String),
  animated: Schema.Boolean,
  width: Schema.Int,
  height: Schema.Int,
  source: CustomEmojiSource,
  /**
   * Who added it in Zeke; `null` for one imported from Slack, an account
   * deleted since, or a guest asking (`canSeeCustomEmojiAdders`).
   */
  addedBy: Schema.NullOr(Schema.Struct({ userId: Schema.String, name: Schema.String })),
  addedAt: Schema.DateTimeUtcFromString,
  /** Whether the asker may remove it (`canRemoveCustomEmoji`). */
  canRemove: Schema.Boolean,
});

export type CustomEmoji = typeof CustomEmoji.Type;

/** `GET workspaceEmojiPath`: every emoji of the workspace, newest first. */
export const CustomEmojiList = Schema.TaggedStruct("CustomEmojiList", {
  emoji: Schema.Array(CustomEmoji),
  /** `maxCustomEmoji`. */
  limit: Schema.Int,
  /** Whether the asker may add one (`canAddCustomEmoji`). */
  canAdd: Schema.Boolean,
  /** Whether the asker may import from Slack (`canImportSlackEmoji`). */
  canImport: Schema.Boolean,
});

export type CustomEmojiList = typeof CustomEmojiList.Type;

/** `POST workspaceEmojiPath`: the emoji added. */
export const CustomEmojiAdded = Schema.TaggedStruct("CustomEmojiAdded", { emoji: CustomEmoji });

export type CustomEmojiAdded = typeof CustomEmojiAdded.Type;

/** `DELETE workspaceEmojiItemPath`: the emoji removed. */
export const CustomEmojiRemoved = Schema.TaggedStruct("CustomEmojiRemoved", {
  emojiId: Schema.String,
});

export type CustomEmojiRemoved = typeof CustomEmojiRemoved.Type;

/**
 * Why an emoji of Slack's was left out of an import: `clash`, its name is
 * one of the workspace's own emoji (Zeke's is kept); `name`, a name Zeke
 * does not take (`customEmojiNameProblem`: too long, other characters, a
 * standard emoji's); `too-large`, an image over `customEmojiMaxBytes`;
 * `unsupported`, not a PNG, JPEG, GIF or WebP, over `customEmojiMaxSide`
 * a side, or not on Slack's emoji host; `limit`, the workspace reached
 * `maxCustomEmoji`; `failed`, Slack's image could not be read (pressing
 * Import again tries it again).
 */
export const SlackEmojiSkipReason = Schema.Literals(slackEmojiSkipReasons);

export type SlackEmojiSkipReason = typeof SlackEmojiSkipReason.Type;

/** How many of each {@link SlackEmojiSkipReason}. */
export const SlackEmojiSkips = Schema.Struct({
  clash: Schema.Int,
  name: Schema.Int,
  tooLarge: Schema.Int,
  unsupported: Schema.Int,
  limit: Schema.Int,
  failed: Schema.Int,
});

export type SlackEmojiSkips = typeof SlackEmojiSkips.Type;

export { slackEmojiLeftOutNamed };

/** One import from Slack, running or done. */
export const SlackEmojiImportRun = Schema.Struct({
  state: Schema.Literals(["running", "done"]),
  /**
   * Slack's emoji this import looked at: those it adds or left out, never
   * those already in Zeke from an earlier import, nor aliases.
   */
  total: Schema.Int,
  added: Schema.Int,
  /** `added` plus every one left out so far, of `total`: the progress bar. */
  settled: Schema.Int,
  skipped: SlackEmojiSkips,
  /** The first {@link slackEmojiLeftOutNamed} left out, by name, in Slack's names. */
  leftOut: Schema.Array(Schema.Struct({ name: Schema.String, reason: SlackEmojiSkipReason })),
  startedAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export type SlackEmojiImportRun = typeof SlackEmojiImportRun.Type;

/**
 * Where the asker stands for an import: `not-set-up`, this server has no
 * Slack app; `not-connected`, the workspace is not connected to Slack;
 * `account-needed`, their own Slack account is not connected; `scope-needed`,
 * it is, without `emoji:read` (connect it again with `emoji: true`);
 * `ready`. Said to owners and admins only: anyone else gets `null`.
 */
export const SlackEmojiImportReadiness = Schema.Literals([
  "not-set-up",
  "not-connected",
  "account-needed",
  "scope-needed",
  "ready",
]);

export type SlackEmojiImportReadiness = typeof SlackEmojiImportReadiness.Type;

/** `GET` and `POST workspaceEmojiImportPath`. */
export const SlackEmojiImport = Schema.TaggedStruct("SlackEmojiImport", {
  canImport: Schema.Boolean,
  readiness: Schema.NullOr(SlackEmojiImportReadiness),
  /** The last import of the workspace, or `null` before the first. */
  run: Schema.NullOr(SlackEmojiImportRun),
});

export type SlackEmojiImport = typeof SlackEmojiImport.Type;

/** The one answer for an emoji that is not the workspace's (gone, never there, not an id). */
export class CustomEmojiNotFound extends Schema.TaggedError<
  CustomEmojiNotFound,
  { readonly brand: unique symbol }
>()("CustomEmojiNotFound", { message: Schema.String }) {}

/** The name is one of the workspace's emoji's names already (an alias counts). */
export class CustomEmojiNameTaken extends Schema.TaggedError<
  CustomEmojiNameTaken,
  { readonly brand: unique symbol }
>()("CustomEmojiNameTaken", { message: Schema.String }) {}

/** The workspace has `maxCustomEmoji` emoji already. */
export class CustomEmojiLimitReached extends Schema.TaggedError<
  CustomEmojiLimitReached,
  { readonly brand: unique symbol }
>()("CustomEmojiLimitReached", { message: Schema.String }) {}

/** The bytes are not an image an emoji may be (`customEmojiImageOf`'s problem). */
export class CustomEmojiImageRefused extends Schema.TaggedError<
  CustomEmojiImageRefused,
  { readonly brand: unique symbol }
>()("CustomEmojiImageRefused", {
  message: Schema.String,
  reason: Schema.Literals(["too-large", "not-an-image", "too-many-pixels"]),
}) {}

/**
 * The importing person's own Slack account cannot read the workspace's
 * emoji: `no-account`, it is not connected; `scope`, it was connected
 * without `emoji:read` (or Slack says so). The sentence says who connects
 * again and how.
 */
export class SlackEmojiScopeMissing extends Schema.TaggedError<
  SlackEmojiScopeMissing,
  { readonly brand: unique symbol }
>()("SlackEmojiScopeMissing", {
  message: Schema.String,
  reason: Schema.Literals(["no-account", "scope"]),
}) {}

/** Slack asked Zeke to wait before reading its emoji (`Retry-After`), or could not be reached. */
export class SlackEmojiTryLater extends Schema.TaggedError<
  SlackEmojiTryLater,
  { readonly brand: unique symbol }
>()("SlackEmojiTryLater", {
  message: Schema.String,
  retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/** The sentences of the refusals, written once. */
export const customEmojiSentences = {
  notFound: "This emoji is not in the workspace.",
  nameTaken: "Another emoji already has this name.",
  limitReached: `This workspace has ${maxCustomEmoji} emoji, the most it can have. Remove one first.`,
  tooLarge: `An emoji's image can be at most ${customEmojiMaxBytes / 1024} KB.`,
  notAnImage: "An emoji's image must be a PNG, JPEG, GIF or WebP.",
  tooManyPixels: `An emoji's image can be at most ${customEmojiMaxSide} by ${customEmojiMaxSide} pixels.`,
  noAccount:
    "Connect your own Slack account first (Settings › Slack › Your Slack account), then import again. Nobody else needs to connect.",
  scope:
    "Slack has not let Zeke read this workspace's emoji yet. Connect your own Slack account once more and allow it; nobody else needs to connect again.",
  tryLater: "Slack asked Zeke to wait a moment. Try again shortly.",
} as const;

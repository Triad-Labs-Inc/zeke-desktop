import { Schema } from "effect";
import { CustomEmoji, SlackEmojiImport } from "./CustomEmoji.ts";

/**
 * What the desktop window may know about the selected workspace's custom
 * emoji (Settings › Emoji, and every `:name:` in messages and reactions).
 * The main process sends it over IPC; like `MembersView`, it never carries
 * a token, an image or an address: the window shows an emoji's image
 * through the app's scheme (`customEmojiPictures.ts`), by its id.
 *
 * Every action needs the server, as an edit or a reaction does: nothing is
 * queued. A failure shows where it was taken: `addFailure` in the Add
 * emoji dialog, `removeFailure` in the confirmation of its emoji,
 * `importFailure` on the import's row; `notice` is for the rest.
 */

/**
 * Where the list stands: `loading` before its first answer for this
 * workspace, `loaded`, or `unreachable` (the last load failed, or the
 * account is not confirmed now; the list is the one loaded before, if any).
 */
export const CustomEmojiStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type CustomEmojiStatus = typeof CustomEmojiStatus.Type;

/** Why the last import start did not take, for the import's row. */
export const CustomEmojiImportFailure = Schema.Struct({
  /** A sentence for people. */
  sentence: Schema.String,
  /**
   * `scope`: the person's own Slack account was connected without leave to
   * read emoji, so the row offers "Connect your Slack account again";
   * `account`: their own Slack account is not connected; `other` for
   * anything else (offline, Slack asked to wait).
   */
  kind: Schema.Literals(["scope", "account", "other"]),
});

export type CustomEmojiImportFailure = typeof CustomEmojiImportFailure.Type;

/** The selected workspace's custom emoji. */
export const WorkspaceCustomEmojiView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  status: CustomEmojiStatus,
  /** Newest first, as the server answers them. Empty before the first answer. */
  emoji: Schema.Array(CustomEmoji),
  /** The most the workspace may have (`maxCustomEmoji`). */
  limit: Schema.Int,
  canAdd: Schema.Boolean,
  canImport: Schema.Boolean,
  /** The import's state, read while Settings › Emoji is shown; `null` before. */
  slackImport: Schema.NullOr(SlackEmojiImport),
  /** Whether an add is out. */
  adding: Schema.Boolean,
  /** Why the last add did not take, or `null`. */
  addFailure: Schema.NullOr(Schema.String),
  /** The emoji whose removal is out. */
  removing: Schema.Array(Schema.String),
  /** Why the last removal did not take, and of which emoji, or `null`. */
  removeFailure: Schema.NullOr(Schema.Struct({ emojiId: Schema.String, sentence: Schema.String })),
  /** Whether an import start is out. */
  startingImport: Schema.Boolean,
  importFailure: Schema.NullOr(CustomEmojiImportFailure),
});

export type WorkspaceCustomEmojiView = typeof WorkspaceCustomEmojiView.Type;

/** Everything the window needs about custom emoji; a fresh one after every change. */
export const CustomEmojiView = Schema.TaggedStruct("CustomEmojiView", {
  /** `null` when no workspace is selected. */
  workspace: Schema.NullOr(WorkspaceCustomEmojiView),
  notice: Schema.NullOr(Schema.String),
});

export type CustomEmojiView = typeof CustomEmojiView.Type;
export type CustomEmojiViewEncoded = typeof CustomEmojiView.Encoded;

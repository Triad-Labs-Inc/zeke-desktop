import {
  type CustomEmojiRow,
  type Database,
  failCustomEmojiStore,
  findCustomEmoji,
  findCustomEmojiImage,
  forgetCustomEmoji,
  listCustomEmoji,
  listRemovingCustomEmoji,
  markCustomEmojiStored,
  markStaleCustomEmojiRemoving,
  mayRemoveCustomEmoji,
  startCustomEmoji,
  startRemovingCustomEmoji,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type CustomEmoji as CustomEmojiView,
  CustomEmojiImageRefused,
  CustomEmojiLimitReached,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  customEmojiSentences,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { customEmojiImageOf } from "@zeke/shared/customEmojiImages";
import type { FileKind } from "@zeke/shared/messageFileRules";
import { canAddCustomEmoji, canImportSlackEmoji } from "@zeke/shared/workspacePermissions";
import { Context, DateTime, Effect, Option } from "effect";
import { customEmojiKey, type FileStore, storeMaxKeysPerRemove } from "./FileStore.ts";
import { databaseFailures, runOn, workspacesUnavailable, writeFailures } from "./Workspaces.ts";

/**
 * A workspace's own custom emoji, for the routes in `emojiRoutes.ts` after
 * `Workspaces.memberOf`, and their hourly sweep. The rules are
 * `@zeke/db`'s `customEmoji.ts`; the import from Slack is the Slack
 * service's (`slack/slackEmojiImport.ts`).
 *
 * The bytes go to the message files' store (`FileStore`) under
 * `customEmojiKey`, with the order of a message file's: the row first
 * (`storing`), then the bytes, then `ready`; a removal turns the row
 * `removing` (its names freed at once), deletes the bytes, then the row.
 * Anything a request leaves half done the sweep finishes.
 *
 * Nothing here logs a name, an id or a byte: failures are fixed sentences.
 */

/** A store that cannot be reached: the usual 503 body. */
export const emojiStoreUnavailable = new WorkspacesUnavailable({
  message: "Emoji cannot be stored or read right now. Try again in a moment.",
});

export const customEmojiNotFound = new CustomEmojiNotFound({
  message: customEmojiSentences.notFound,
});

const nameTaken = new CustomEmojiNameTaken({ message: customEmojiSentences.nameTaken });

const limitReached = new CustomEmojiLimitReached({ message: customEmojiSentences.limitReached });

/** The refusal of an image, by what is wrong with it. */
export const imageRefusalOf = (problem: "too-large" | "not-an-image" | "too-many-pixels") =>
  new CustomEmojiImageRefused({
    reason: problem,
    message:
      problem === "too-large"
        ? customEmojiSentences.tooLarge
        : problem === "not-an-image"
          ? customEmojiSentences.notAnImage
          : customEmojiSentences.tooManyPixels,
  });

/** One emoji as the window gets it, with whether the asker may remove it. */
export const toCustomEmojiView = (
  member: WorkspaceMember,
  row: CustomEmojiRow,
): CustomEmojiView => ({
  id: row.id,
  name: row.name,
  aliases: row.aliases,
  animated: row.animated,
  width: row.width,
  height: row.height,
  source: row.source,
  addedBy: row.addedBy,
  addedAt: DateTime.fromDateUnsafe(row.addedAt),
  canRemove: mayRemoveCustomEmoji(member.role, member.userId, row),
});

/** How many rows one run of the sweep looks at, for each of its two steps. */
const sweepBatch = 200;

export class CustomEmoji extends Context.Service<
  CustomEmoji,
  {
    /** The workspace's emoji, newest first, and what the asker may do. */
    readonly list: (member: WorkspaceMember) => Effect.Effect<
      {
        readonly emoji: ReadonlyArray<CustomEmojiView>;
        readonly canAdd: boolean;
        readonly canImport: boolean;
      },
      WorkspacesUnavailable
    >;

    /**
     * Adds an emoji named `name` (already checked by the name rule) from
     * `bytes`: its image is checked by its bytes alone first.
     */
    readonly add: (
      member: WorkspaceMember,
      name: string,
      bytes: Uint8Array,
    ) => Effect.Effect<
      CustomEmojiView,
      | CustomEmojiImageRefused
      | CustomEmojiNameTaken
      | CustomEmojiLimitReached
      | WorkspaceActionNotAllowed
      | WorkspaceNotFound
      | WorkspacesUnavailable
    >;

    /** Removes an emoji; answers its id. */
    readonly remove: (
      member: WorkspaceMember,
      emojiId: string,
    ) => Effect.Effect<
      string,
      CustomEmojiNotFound | WorkspaceActionNotAllowed | WorkspaceNotFound | WorkspacesUnavailable
    >;

    /** A ready emoji's image, streamed from the store, with its kind and size. */
    readonly image: (
      member: WorkspaceMember,
      emojiId: string,
    ) => Effect.Effect<
      {
        readonly kind: FileKind;
        readonly size: number;
        readonly body: ReadableStream<Uint8Array>;
      },
      CustomEmojiNotFound | WorkspacesUnavailable
    >;

    /**
     * The hourly sweep: rows left `storing` for a while turn `removing`,
     * and the bytes of rows `removing` are deleted, then the rows. Never
     * fails; a failure is logged as a fixed sentence and waits for the
     * next run.
     */
    readonly sweep: Effect.Effect<void>;
  }
>()("@zeke/server/CustomEmoji") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = CustomEmoji.of({
    list: () => Effect.fail(workspacesUnavailable),
    add: () => Effect.fail(workspacesUnavailable),
    remove: () => Effect.fail(workspacesUnavailable),
    image: () => Effect.fail(workspacesUnavailable),
    sweep: Effect.void,
  });

  /**
   * For a server with a database, over the message files' store.
   * `sweepOnly` keeps a test's sweep to its own workspaces.
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    store: FileStore["Service"],
    options: { readonly sweepOnly?: ReadonlyArray<string> } = {},
  ) => {
    const run = runOn(database);
    const only = options.sweepOnly === undefined ? {} : { onlyWorkspaceIds: options.sweepOnly };

    /** Deletes the bytes of rows `removing`, then the rows; leaves both for the sweep on a failure. */
    const finishRemovals = (rows: ReadonlyArray<{ emojiId: string; workspaceId: string }>) =>
      Effect.gen(function* () {
        for (let at = 0; at < rows.length; at += storeMaxKeysPerRemove) {
          const chunk = rows.slice(at, at + storeMaxKeysPerRemove);
          const removed = yield* store
            .remove(chunk.map((row) => customEmojiKey(row.workspaceId, row.emojiId)))
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (removed) {
            yield* run(forgetCustomEmoji(chunk.map((row) => row.emojiId))).pipe(Effect.ignore);
          }
        }
      });

    return CustomEmoji.of({
      list: (member) =>
        run(listCustomEmoji(member)).pipe(
          Effect.catchTags(databaseFailures),
          Effect.map((rows) => ({
            emoji: rows.map((row) => toCustomEmojiView(member, row)),
            canAdd: canAddCustomEmoji(member.role),
            canImport: canImportSlackEmoji(member.role),
          })),
        ),

      add: (member, name, bytes) =>
        Effect.gen(function* () {
          const image = customEmojiImageOf(bytes);
          if ("problem" in image) {
            return yield* imageRefusalOf(image.problem);
          }
          // The row first: nothing is ever stored without a row naming it.
          const emojiId = yield* run(startCustomEmoji(member, { name, image })).pipe(
            Effect.catchTags({
              ...writeFailures,
              CustomEmojiNameInUse: () => Effect.fail(nameTaken),
              CustomEmojiLimit: () => Effect.fail(limitReached),
            }),
          );
          const key = customEmojiKey(member.workspaceId, emojiId);
          const undo = run(failCustomEmojiStore(emojiId)).pipe(
            Effect.andThen(finishRemovals([{ emojiId, workspaceId: member.workspaceId }])),
            Effect.ignore,
          );
          yield* store.put(key, bytes).pipe(
            Effect.tapError(() => undo),
            Effect.catchTag("FileStoreUnavailable", () => Effect.fail(emojiStoreUnavailable)),
          );
          const stored = yield* run(markCustomEmojiStored(emojiId)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (!stored) {
            // The sweep took the row for one that stopped: no row names
            // these bytes now, so they go (the sweep deletes them too).
            yield* store.remove([key]).pipe(Effect.ignore);
            return yield* emojiStoreUnavailable;
          }
          const row = yield* run(findCustomEmoji(member, emojiId)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              // Removed in the moment since: answered as a passing failure.
              CustomEmojiGone: () => Effect.fail(emojiStoreUnavailable),
            }),
          );
          return toCustomEmojiView(member, row);
        }),

      remove: (member, emojiId) =>
        Effect.gen(function* () {
          const removed = yield* run(startRemovingCustomEmoji(member, emojiId)).pipe(
            Effect.catchTags({
              ...writeFailures,
              CustomEmojiGone: () => Effect.fail(customEmojiNotFound),
            }),
          );
          // The bytes now; a store that fails here is the sweep's to finish.
          yield* finishRemovals([{ emojiId: removed, workspaceId: member.workspaceId }]);
          return removed;
        }),

      image: (member, emojiId) =>
        Effect.gen(function* () {
          const found = yield* run(findCustomEmojiImage(member, emojiId)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              CustomEmojiGone: () => Effect.fail(customEmojiNotFound),
            }),
          );
          const body = yield* store
            .read(customEmojiKey(member.workspaceId, found.emojiId), undefined)
            .pipe(
              Effect.catchTag("FileStoreUnavailable", () => Effect.fail(emojiStoreUnavailable)),
            );
          if (Option.isNone(body)) {
            yield* Effect.logWarning("A custom emoji's row named bytes the store did not have.");
            return yield* customEmojiNotFound;
          }
          return { kind: found.kind, size: found.size, body: body.value };
        }),

      sweep: Effect.gen(function* () {
        yield* run(markStaleCustomEmojiRemoving({ limit: sweepBatch, ...only }));
        const removing = yield* run(listRemovingCustomEmoji({ limit: sweepBatch, ...only }));
        yield* finishRemovals(removing);
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("The custom emoji sweep failed; the next run goes on."),
        ),
      ),
    });
  };
}

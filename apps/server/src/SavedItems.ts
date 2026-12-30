import {
  type ChannelAccess,
  type ClaimedSavedReminder,
  claimDueSavedReminders,
  countDueSavedItems,
  type Database,
  deleteSavedItem,
  listSavedItems,
  releaseClaimedSavedReminder,
  type SavedItemDetails,
  type SavedItemPatch,
  type SavedItemsDue,
  type SavedItemsPage,
  type SavedItemsQuery,
  saveMessage,
  unsaveMessage,
  updateSavedItem,
  type WorkspaceMember,
} from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  MessageNotFound,
  SavedItemNotFound,
  savedItemNotFoundRefusal,
  savedReminderRefusals,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * "Save for later", for the routes in `savedItemRoutes.ts` after sign-in
 * and `Workspaces.memberOf` (and `Channels.accessForUser` for a message),
 * and for the reminder sweep (`savedReminderSweep.ts`). `Server.ts` picks
 * the implementation, and tests provide their own. A failed query is
 * logged only by its category, never with an id or any text.
 */

/** The one answer for a message that is not one the person may save here. */
const savedMessageNotFound = new MessageNotFound({
  message: "This message is not in this channel, or it was deleted.",
});

const itemNotFound = new SavedItemNotFound({ message: savedItemNotFoundRefusal });

const reminderRefused = (reason: "in-the-past" | "too-far") =>
  new InvalidWorkspaceRequest({ message: savedReminderRefusals[reason] });

const savedFailures = {
  ...databaseFailures,
  SavedItemNotFound: () => Effect.fail(itemNotFound),
  SavedReminderRefused: (refused: { readonly reason: "in-the-past" | "too-far" }) =>
    Effect.fail(reminderRefused(refused.reason)),
};

export class SavedItems extends Context.Service<
  SavedItems,
  {
    /** A page of the person's saved items of one status, with their counts. */
    readonly list: (
      member: WorkspaceMember,
      query: SavedItemsQuery,
    ) => Effect.Effect<SavedItemsPage, WorkspacesUnavailable>;
    /** How many of the person's `in_progress` items are due, and in progress. */
    readonly dueCount: (
      member: WorkspaceMember,
    ) => Effect.Effect<SavedItemsDue, WorkspacesUnavailable>;
    /** Saves the message for later, in progress, with an optional reminder. */
    readonly save: (
      access: ChannelAccess,
      messageId: string,
      remindAt: Date | null,
    ) => Effect.Effect<
      SavedItemDetails,
      MessageNotFound | SavedItemNotFound | InvalidWorkspaceRequest | WorkspacesUnavailable
    >;
    /** Unsaves the message: whether it was saved. */
    readonly unsave: (
      access: ChannelAccess,
      messageId: string,
    ) => Effect.Effect<boolean, WorkspacesUnavailable>;
    /** Changes one of the person's items. */
    readonly update: (
      member: WorkspaceMember,
      savedItemId: string,
      patch: SavedItemPatch,
    ) => Effect.Effect<
      SavedItemDetails,
      SavedItemNotFound | InvalidWorkspaceRequest | WorkspacesUnavailable
    >;
    /** Deletes one of the person's items. */
    readonly remove: (
      member: WorkspaceMember,
      savedItemId: string,
    ) => Effect.Effect<void, SavedItemNotFound | WorkspacesUnavailable>;
    /**
     * Claims at most `limit` due reminders (`claimDueSavedReminders` in
     * `@zeke/db`), for the reminder sweep.
     */
    readonly claimDue: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ClaimedSavedReminder>, WorkspacesUnavailable>;
    /** Releases a claim if push enqueueing failed so the next tick retries it. */
    readonly releaseClaim: (
      savedItemId: string,
      remindedAt: string,
    ) => Effect.Effect<void, WorkspacesUnavailable>;
  }
>()("@zeke/server/SavedItems") {
  /** For a server without a database: every call answers 503, and nothing is ever due. */
  static readonly unavailable = SavedItems.of({
    list: () => Effect.fail(workspacesUnavailable),
    dueCount: () => Effect.fail(workspacesUnavailable),
    save: () => Effect.fail(workspacesUnavailable),
    unsave: () => Effect.fail(workspacesUnavailable),
    update: () => Effect.fail(workspacesUnavailable),
    remove: () => Effect.fail(workspacesUnavailable),
    claimDue: () => Effect.succeed([]),
    releaseClaim: () => Effect.void,
  });

  /**
   * For a server with a database. `scope.onlyWorkspaceIds` keeps the
   * reminder claim to those workspaces, for tests, which share one database.
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    scope: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
  ) => {
    const run = runOn(database);
    return SavedItems.of({
      list: (member, query) =>
        run(listSavedItems(member, query)).pipe(Effect.catchTags(databaseFailures)),
      dueCount: (member) =>
        run(countDueSavedItems(member)).pipe(Effect.catchTags(databaseFailures)),
      save: (access, messageId, remindAt) =>
        run(saveMessage(access, messageId, { remindAt })).pipe(
          Effect.catchTags({
            ...savedFailures,
            SavedMessageNotFound: () => Effect.fail(savedMessageNotFound),
          }),
        ),
      unsave: (access, messageId) =>
        run(unsaveMessage(access, messageId)).pipe(Effect.catchTags(databaseFailures)),
      update: (member, savedItemId, patch) =>
        run(updateSavedItem(member, savedItemId, patch)).pipe(Effect.catchTags(savedFailures)),
      remove: (member, savedItemId) =>
        run(deleteSavedItem(member, savedItemId)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            SavedItemNotFound: () => Effect.fail(itemNotFound),
          }),
        ),
      claimDue: (limit) =>
        run(claimDueSavedReminders(limit, scope)).pipe(Effect.catchTags(databaseFailures)),
      releaseClaim: (savedItemId, remindedAt) =>
        run(releaseClaimedSavedReminder(savedItemId, remindedAt)).pipe(
          Effect.catchTags(databaseFailures),
        ),
    });
  };
}

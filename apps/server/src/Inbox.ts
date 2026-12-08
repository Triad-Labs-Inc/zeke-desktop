import {
  type ChannelAccess,
  countInboxUnread,
  type Database,
  type InboxItemMarked,
  type InboxItemToRead,
  type InboxPageDetails,
  type InboxQuery,
  listWorkspaceInbox,
  markAllInboxRead,
  markInboxItemRead,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type ChannelNotFound,
  MessageNotFound,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect } from "effect";
import { channelFailures } from "./Channels.ts";
import { databaseFailures, runOn, workspaceNotFound, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The one answer for an Inbox item that is not the person's in the channel
 * named (`InboxItemNotFound` in `@zeke/db`): the same body whatever the
 * reason, so nobody learns of a message they may not see.
 */
const inboxItemNotFound = new MessageNotFound({
  message: "This item is not in your Inbox in this channel.",
});

/**
 * The person's Inbox, for the routes in `inboxRoutes.ts` after sign-in and
 * `Workspaces.memberOf` (and `Channels.accessTo` for an item). `Server.ts`
 * picks the implementation, and tests provide their own. A failed query
 * is logged only by its category (`databaseFailures`).
 */
export class Inbox extends Context.Service<
  Inbox,
  {
    /**
     * A page of the person's Inbox across the workspace, newest activity
     * first (`listWorkspaceInbox` in `@zeke/db`), only of what they may
     * read now.
     */
    readonly list: (
      member: WorkspaceMember,
      input: InboxQuery,
    ) => Effect.Effect<InboxPageDetails, WorkspacesUnavailable>;

    /**
     * Marks one item read in the channel `access` names, and answers what
     * was marked. 404 {@link inboxItemNotFound} when the item is not the
     * person's there.
     */
    readonly markRead: (
      access: ChannelAccess,
      item: InboxItemToRead,
    ) => Effect.Effect<InboxItemMarked, ChannelNotFound | MessageNotFound | WorkspacesUnavailable>;

    /**
     * "Mark all as read": answers the time stored. A person no longer in
     * the workspace gets 404 `WorkspaceNotFound`.
     */
    readonly markAllRead: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      { readonly markedAllReadAt: Date },
      WorkspaceNotFound | WorkspacesUnavailable
    >;

    /** How many items of the person's whole Inbox are unread, up to `unreadCountCap`. */
    readonly unreadCount: (member: WorkspaceMember) => Effect.Effect<number, WorkspacesUnavailable>;
  }
>()("@zeke/server/Inbox") {
  /**
   * For a server without a database: every call answers 503. The routes
   * never get this far on such a server, since `Workspaces.memberOf`
   * answers first.
   */
  static readonly unavailable = Inbox.of({
    list: () => Effect.fail(workspacesUnavailable),
    markRead: () => Effect.fail(workspacesUnavailable),
    markAllRead: () => Effect.fail(workspacesUnavailable),
    unreadCount: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return Inbox.of({
      list: (member, input) =>
        run(listWorkspaceInbox(member, input)).pipe(Effect.catchTags(databaseFailures)),
      markRead: (access, item) =>
        run(markInboxItemRead(access, item)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NoChannelAccess: channelFailures.NoChannelAccess,
            InboxItemNotFound: () => Effect.fail(inboxItemNotFound),
          }),
        ),
      markAllRead: (member) =>
        run(markAllInboxRead(member)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            InboxMemberGone: () => Effect.fail(workspaceNotFound),
          }),
        ),
      unreadCount: (member) =>
        run(countInboxUnread(member)).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}

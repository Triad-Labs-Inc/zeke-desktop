import {
  type ChannelAccess,
  countInboxUnread,
  type Database,
  type DocAccess,
  type InboxItemMarked,
  type InboxItemToRead,
  type InboxPageDetails,
  type InboxAskedKinds,
  type InboxQuery,
  listWorkspaceInbox,
  markAllInboxRead,
  markDocCommentInboxItemRead,
  markDocPublicLinkInboxItemRead,
  markInboxItemRead,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type ChannelNotFound,
  DocCommentNotFound,
  DocNotFound,
  MessageNotFound,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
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
 * The one answer for a doc comment item that is not the person's on the
 * doc named: a viewer, a comment of another doc, or one that does not
 * concern them, so nobody learns of comments they may not see.
 */
const docCommentItemNotFound = new DocCommentNotFound({
  message: "This comment is not in your Inbox on this doc.",
});

/**
 * The one answer for a doc public link item that is not the person's: not
 * the doc's owner, a link that is off, or one they turned on themselves.
 */
const docPublicLinkItemNotFound = new DocNotFound({
  message: "This public link is not in your Inbox.",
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
     * Marks the doc comment item of `commentId` read on the doc `access`
     * names (`Docs.accessOf`), up to now. 404 {@link docCommentItemNotFound}
     * for a viewer, or a comment that is not the person's there.
     */
    readonly markDocCommentRead: (
      access: DocAccess,
      commentId: string,
    ) => Effect.Effect<{ readonly commentId: string }, DocCommentNotFound | WorkspacesUnavailable>;

    /**
     * Marks the doc public link item of the doc `access` names read, up to
     * now. 404 {@link docPublicLinkItemNotFound} for anyone but the doc's
     * owner, or a link that is not an item of theirs.
     */
    readonly markDocPublicLinkRead: (
      access: DocAccess,
    ) => Effect.Effect<{ readonly docId: string }, DocNotFound | WorkspacesUnavailable>;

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

    /**
     * How many items of the person's whole Inbox are unread, up to
     * `unreadCountCap`; doc comments only with `includeDocs`, doc public
     * links only with `includePublicDocLinks`, saved reminders only with
     * `includeSavedReminders`.
     */
    readonly unreadCount: (
      member: WorkspaceMember,
      kinds: InboxAskedKinds,
    ) => Effect.Effect<number, WorkspacesUnavailable>;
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
    markDocCommentRead: () => Effect.fail(workspacesUnavailable),
    markDocPublicLinkRead: () => Effect.fail(workspacesUnavailable),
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
      markDocCommentRead: (access, commentId) =>
        run(markDocCommentInboxItemRead(access, commentId)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            InboxItemNotFound: () => Effect.fail(docCommentItemNotFound),
          }),
        ),
      markDocPublicLinkRead: (access) =>
        run(markDocPublicLinkInboxItemRead(access)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            InboxItemNotFound: () => Effect.fail(docPublicLinkItemNotFound),
          }),
        ),
      markAllRead: (member) =>
        run(markAllInboxRead(member)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            InboxMemberGone: () => Effect.fail(workspaceNotFound),
          }),
        ),
      unreadCount: (member, kinds) =>
        run(countInboxUnread(member, kinds)).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}

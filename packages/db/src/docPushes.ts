import { canCommentWithDocRole, type DocKind } from "@zeke/shared/docRules";
import {
  type NotificationMentions,
  shouldNotifyForDocActivity,
} from "@zeke/shared/notificationRules";
import {
  defaultNotificationSettings,
  isNotificationsPaused,
  type NotifyAbout,
} from "@zeke/shared/notifySettings";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { docRoleColumns, roleFor } from "./docReads.ts";
import { type PushRecipient, readBadgesIfQuick, readDevices } from "./pushDevices.ts";
import {
  docCommentReplies,
  docComments,
  docPublicLinks,
  docs,
  notificationSettings,
  users,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * Who a doc's Inbox activity notifies on a phone: a new comment or reply
 * (`listPushRecipientsForDocComment`), and a public link someone else
 * turned on for the owner's doc (`readPushRecipientForDocPublicLink`).
 *
 * Like the reads of `pushDevices.ts` they act for nobody: the server's push
 * consumer calls them with ids its own routes queued after a committed
 * write, and they read the doc, the comment, every role, membership,
 * setting and device again. So a doc or comment deleted since, a link
 * turned off, someone who lost `comment` (a viewer never gets a comment's
 * push, as they never see comments), or a member whose access ended gets
 * nothing. A push about a doc goes only to a device whose app can open
 * the doc's kind (`push_devices.doc_kinds`), so an app that opens prose
 * docs only never hears of a deck or a workbook. The words are never
 * logged.
 */

/** What a doc comment's push says, and where its tap goes. Its text is never logged. */
export interface PushDocComment {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly docId: string;
  readonly docTitle: string;
  readonly commentId: string;
  /** The reply this push is of, or `null` for the comment itself. */
  readonly replyId: string | null;
  /** The comment's or the reply's author, and their name now. */
  readonly authorUserId: string;
  readonly authorName: string;
  readonly text: string;
  /** Who the text mentions, with their names now; `null` with none. */
  readonly mentions: NotificationMentions | null;
}

/** What a doc public link's push says. */
export interface PushDocPublicLink {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly docId: string;
  readonly docTitle: string;
  readonly enabledByName: string;
}

/** A person's settings as their row (or none) holds them, read now. */
interface SettingsRow {
  readonly notifyAbout: NotifyAbout | null;
  readonly showMessage: boolean | null;
  readonly playSound: boolean | null;
  readonly pausedUntil: Date | null;
}

const settingsColumns = {
  notifyAbout: notificationSettings.notifyAbout,
  showMessage: notificationSettings.showMessage,
  playSound: notificationSettings.playSound,
  pausedUntil: notificationSettings.pausedUntil,
};

const nowMsColumn = sql<number>`(extract(epoch from now()) * 1000)::float8`.mapWith(Number);

/** Whether `row`'s settings let doc activity notify at `nowMs` (`shouldNotifyForDocActivity`). */
const notifiesAt = (row: SettingsRow, nowMs: number) =>
  shouldNotifyForDocActivity({
    notifyAbout: row.notifyAbout ?? defaultNotificationSettings.notifyAbout,
    paused: isNotificationsPaused(
      row.pausedUntil === null ? null : row.pausedUntil.toISOString(),
      nowMs,
    ),
  });

/**
 * `people` (each read with their settings) as recipients with their
 * devices that can open a doc of `docKind`, and badges: someone with no
 * such device left now is left out.
 */
const recipientsOf = (
  people: ReadonlyArray<{ readonly userId: string; readonly mentioned: boolean } & SettingsRow>,
  docKind: DocKind,
) =>
  Effect.gen(function* () {
    const devices = yield* readDevices(
      people.map((person) => person.userId),
      docKind,
    );
    const withOwn = people.flatMap((person) => {
      const own = devices.get(person.userId) ?? [];
      return own.length === 0 ? [] : [{ person, own }];
    });
    const badges = yield* readBadgesIfQuick(withOwn.map(({ person }) => person.userId));
    return withOwn.map(({ person, own }): PushRecipient => ({
      userId: person.userId,
      mentionsRecipient: person.mentioned,
      showMessage: person.showMessage ?? defaultNotificationSettings.showMessage,
      playSound: person.playSound ?? defaultNotificationSettings.playSound,
      badgeCount: badges.get(person.userId) ?? null,
      devices: own,
    }));
  });

/**
 * Who a new doc comment (`replyId: null`) or reply notifies on a phone,
 * among `userIds` (the write's `inboxUserIds`): each still an active
 * member of the workspace with `comment` or `edit` on the doc now, never
 * its author, whose settings let doc activity notify
 * (`shouldNotifyForDocActivity`), with a device. `undefined` when the
 * doc, the comment or the reply is gone, or an id is not a uuid.
 */
export const listPushRecipientsForDocComment = (input: {
  readonly workspaceId: string;
  readonly docId: string;
  readonly commentId: string;
  readonly replyId: string | null;
  readonly userIds: ReadonlyArray<string>;
}): Effect.Effect<
  | { readonly comment: PushDocComment; readonly recipients: ReadonlyArray<PushRecipient> }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const ids = [input.workspaceId, input.docId, input.commentId];
    if (input.replyId !== null) ids.push(input.replyId);
    if (!ids.every((id) => uuidShape.test(id))) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [event] = yield* drizzle
      .select({
        ownerId: docs.ownerId,
        docKind: docs.kind,
        docTitle: docs.title,
        workspaceName: workspaces.name,
        commentAuthorId: docComments.authorId,
        commentBody: docComments.body,
        commentMentions: docComments.mentionedUserIds,
        replyAuthorId: docCommentReplies.authorId,
        replyBody: docCommentReplies.body,
        replyMentions: docCommentReplies.mentionedUserIds,
        nowMs: nowMsColumn,
      })
      .from(docComments)
      .innerJoin(
        docs,
        and(eq(docs.id, docComments.docId), eq(docs.workspaceId, docComments.workspaceId)),
      )
      .innerJoin(workspaces, eq(workspaces.id, docComments.workspaceId))
      .leftJoin(
        docCommentReplies,
        input.replyId === null
          ? sql`false`
          : and(
              eq(docCommentReplies.id, input.replyId),
              eq(docCommentReplies.commentId, docComments.id),
              eq(docCommentReplies.workspaceId, docComments.workspaceId),
            ),
      )
      .where(
        and(
          eq(docComments.id, input.commentId),
          eq(docComments.docId, input.docId),
          eq(docComments.workspaceId, input.workspaceId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (event === undefined || (input.replyId !== null && event.replyAuthorId === null)) {
      return undefined;
    }
    const isReply = input.replyId !== null;
    const authorUserId = isReply ? (event.replyAuthorId ?? "") : event.commentAuthorId;
    const text = isReply ? (event.replyBody ?? "") : event.commentBody;
    const mentionedUserIds = (isReply ? event.replyMentions : event.commentMentions) ?? [];
    const named = yield* namesOf([authorUserId, ...mentionedUserIds]);
    const comment: PushDocComment = {
      workspaceId: input.workspaceId,
      workspaceName: event.workspaceName,
      docId: input.docId,
      docTitle: event.docTitle,
      commentId: input.commentId,
      replyId: input.replyId,
      authorUserId,
      authorName: named.get(authorUserId) ?? "",
      text,
      mentions:
        mentionedUserIds.length === 0
          ? null
          : {
              people: mentionedUserIds.flatMap((userId) => {
                const name = named.get(userId);
                return name === undefined ? [] : [{ userId, name }];
              }),
              channel: false,
              here: false,
            },
    };
    const wanted = [...new Set(input.userIds)].filter((userId) => userId !== authorUserId);
    if (wanted.length === 0) {
      return { comment, recipients: [] };
    }
    const people = yield* drizzle
      .select({
        userId: workspaceMembers.userId,
        ...docRoleColumns(input.workspaceId, workspaceMembers.userId),
        ...settingsColumns,
      })
      .from(workspaceMembers)
      .innerJoin(
        docs,
        and(eq(docs.workspaceId, workspaceMembers.workspaceId), eq(docs.id, input.docId)),
      )
      .leftJoin(notificationSettings, eq(notificationSettings.userId, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, input.workspaceId),
          inArray(workspaceMembers.userId, wanted),
          activeMember,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const notified = people
      .filter((person) => {
        // A viewer never hears of comments: only `comment` or `edit` now.
        const role = roleFor(person);
        return role !== null && canCommentWithDocRole(role) && notifiesAt(person, event.nowMs);
      })
      .map((person) => ({ ...person, mentioned: mentionedUserIds.includes(person.userId) }));
    return { comment, recipients: yield* recipientsOf(notified, event.docKind) };
  }).pipe(Effect.withSpan("listPushRecipientsForDocComment"));

/** The names of `userIds` now, by id; an account gone has none. */
const namesOf = (userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const unique = [...new Set(userIds)].filter((userId) => userId !== "");
    if (unique.length === 0) {
      return new Map<string, string>();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, unique))
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(rows.map((row) => [row.id, row.name]));
  });

/**
 * Who the public link of doc `docId` notifies: its owner alone, while the
 * link is still on, was turned on by `enabledByUserId` (someone other than
 * the owner), the owner is still an active member, and their settings let
 * doc activity notify, with a device. `undefined` when nobody is.
 */
export const readPushRecipientForDocPublicLink = (input: {
  readonly workspaceId: string;
  readonly docId: string;
  readonly enabledByUserId: string;
}): Effect.Effect<
  { readonly link: PushDocPublicLink; readonly recipient: PushRecipient } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (![input.workspaceId, input.docId].every((id) => uuidShape.test(id))) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        ownerId: docs.ownerId,
        docKind: docs.kind,
        docTitle: docs.title,
        workspaceName: workspaces.name,
        enabledByName: users.name,
        nowMs: nowMsColumn,
        ...settingsColumns,
      })
      .from(docPublicLinks)
      .innerJoin(
        docs,
        and(eq(docs.id, docPublicLinks.docId), eq(docs.workspaceId, docPublicLinks.workspaceId)),
      )
      .innerJoin(workspaces, eq(workspaces.id, docs.workspaceId))
      .innerJoin(users, eq(users.id, docPublicLinks.enabledByUserId))
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, docs.workspaceId),
          eq(workspaceMembers.userId, docs.ownerId),
          activeMember,
        ),
      )
      .leftJoin(notificationSettings, eq(notificationSettings.userId, docs.ownerId))
      .where(
        and(
          eq(docPublicLinks.docId, input.docId),
          eq(docPublicLinks.workspaceId, input.workspaceId),
          eq(docPublicLinks.enabledByUserId, input.enabledByUserId),
          ne(docPublicLinks.enabledByUserId, docs.ownerId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || !notifiesAt(row, row.nowMs)) {
      return undefined;
    }
    const [recipient] = yield* recipientsOf(
      [{ ...row, userId: row.ownerId, mentioned: false }],
      row.docKind,
    );
    if (recipient === undefined) {
      return undefined;
    }
    return {
      link: {
        workspaceId: input.workspaceId,
        workspaceName: row.workspaceName,
        docId: input.docId,
        docTitle: row.docTitle,
        enabledByName: row.enabledByName,
      },
      recipient,
    };
  }).pipe(Effect.withSpan("readPushRecipientForDocPublicLink"));

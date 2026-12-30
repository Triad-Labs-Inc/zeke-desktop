import type {
  ArrangedFor,
  ChannelAccess,
  ChannelMessage,
  ChannelUnreadPosition,
  DeletedMessage,
  EditedMessage,
  PeopleAddedToConversation,
  SentMessage,
  WorkspaceMember,
} from "@zeke/db";
import type { WorkspacesUnavailable } from "@zeke/shared/Server";
import type { ChannelNotify } from "@zeke/shared/notifySettings";
import { Context, Effect, Option } from "effect";
import type { SignedInUser } from "./Auth.ts";
import type { RoomCommand, RoomNotesRead, RoomSentMessage } from "./live/roomProtocol.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import type { SlackChange } from "./Slack.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * What the routes tell a workspace's room after a write succeeds, so the
 * room can tell the connected apps. Each function here never fails and
 * returns without waiting: anything that needs a read (notes, a
 * membership, a list of workspaces) runs with the telling in the
 * background (`Rooms.inBackground`), so a committed write answers at once,
 * and a failure there is logged and never turns it into an error. A lost
 * notice heals by itself, since the change is saved and the app catches up
 * at its next notice, reload or check.
 *
 * Where a write changes what someone may hear (their channels, their role,
 * their membership), their routing notes are read again from Postgres,
 * after the write, with the time of that read, so the room can keep the
 * newest whatever order commands arrive in. The read decides: someone it
 * finds with a note gets that note, even if this write removed them (they
 * were invited back meanwhile); only someone it finds with none has their
 * connections closed. If that read fails, the room still tells them to
 * reload, and keeps the older note until their next check, at most
 * `liveCheckDeadlineSeconds`.
 */

/**
 * Runs `work` in the background with the three services it may use. Only
 * those, never the request's whole context: the work may run after the
 * request has answered, when what belonged to the request (its scope
 * above all) is closed.
 */
const inBackground = (work: Effect.Effect<void, never, Rooms | RoutingNotes | Workspaces>) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    const services = Context.make(Rooms, rooms).pipe(
      Context.add(RoutingNotes, yield* RoutingNotes),
      Context.add(Workspaces, yield* Workspaces),
    );
    yield* rooms.inBackground(Effect.provideContext(work, services));
  });

/**
 * The first entry of a conversation was saved: it is now in the routing
 * note of everyone who can reach it (`isRoutedTo` in `@zeke/db`), and in
 * their lists. Their notes are read again, with who they are, and all of
 * them are told their channels changed, in one `NotesRefreshed` that also
 * carries the message (`thenMessage`), which the room routes by the newer
 * notes. A notice may arrive twice by design (the app compares
 * sequences), and the second one matters: someone with the empty
 * conversation already on screen, whose note did not name it when the
 * first notice arrived, would otherwise miss the message, since reloading
 * the list does not read the messages of a selection that did not change.
 * It rides in the same command because two calls to the room can arrive
 * in either order, and one before the notes would miss them too.
 *
 * If the read fails (logged by the service), the conversation's people
 * (`peopleIds`, from its people key: the sender sees them all already)
 * are told to reload their list all the same, and find the message there;
 * the room keeps their older notes until their next check.
 */
const tellFirstEntry = (
  access: ChannelAccess,
  latest: { readonly sequence: number; readonly position: number | null },
  sent: RoomSentMessage | null,
  peopleIds: ReadonlyArray<string>,
) =>
  inBackground(
    Effect.gen(function* () {
      const read = yield* (yield* RoutingNotes).forChannel(access).pipe(Effect.option);
      yield* (yield* Rooms).tell(access.workspaceId, {
        kind: "NotesRefreshed",
        read: Option.getOrNull(read),
        channelsChangedFor: Option.isSome(read)
          ? read.value.notes.map((note) => note.userId)
          : peopleIds,
        inChannel: null,
        isPublic: false,
        membersChanged: false,
        thenMessage: {
          channelId: access.channelId,
          sequence: latest.sequence,
          position: latest.position,
          isPublic: false,
          sent,
        },
      });
    }),
  );

/** Whether `message` shows in the main list: not a plain reply. */
const isInMainList = (message: ChannelMessage) =>
  message.reply === null || message.reply.alsoInChannel;

/**
 * A message was saved: the channel's latest sequence, whether the channel
 * is public, and, from the saved message, who wrote it and whether it
 * shows in the main list, so an app can count it as unread without asking
 * for it, and who it counts as a mention for (`mentionRows`, never text). A conversation's first entry (sequence 1) also hands the room
 * its people's notes ({@link tellFirstEntry}); a retry answered with that
 * same saved message does it again, which is harmless.
 *
 * The notice's sequence is the channel's latest. For a new message that is
 * the message's own; a retry answered with a message saved earlier can be
 * behind it, and then the notice says nothing about who wrote the latest
 * one (`sent: null`): its own notice went out when it was saved, and the
 * app's next `channel-sequences` answer counts it in any case.
 */
export const tellMessageSent = (access: ChannelAccess, sent: SentMessage) =>
  Effect.gen(function* () {
    const sentMessage = yield* tellChannelMessage(access, sent);
    if (sent.conversationPeopleIds !== null && sent.message.sequence === 1) {
      yield* tellFirstEntry(
        access,
        { sequence: sent.latestSequence, position: sent.latestPosition },
        sentMessage,
        sent.conversationPeopleIds,
      );
    }
  });

/**
 * A doc card was posted ({@link tellMessageSent} for a card): the channel
 * advanced, but a card, like a history line, never counts as unread and
 * never notifies, so the notice says nothing of it (`sent: null`), as
 * {@link tellConversationPeopleAdded} does for its history lines. A card
 * that opened a one-to-one is its first entry, which hands the room its
 * people's notes.
 */
export const tellDocCardPosted = (access: ChannelAccess, posted: SentMessage) =>
  Effect.gen(function* () {
    const latest = { sequence: posted.latestSequence, position: posted.latestPosition };
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelMessage",
      channelId: access.channelId,
      ...latest,
      isPublic: access.visibility === "public",
      sent: null,
    });
    if (posted.conversationPeopleIds !== null && posted.message.sequence === 1) {
      yield* tellFirstEntry(access, latest, null, posted.conversationPeopleIds);
    }
  });

/**
 * Where a message was written, which is all a notice about it needs: a
 * `ChannelAccess` is one, and so is the place of a message from Slack
 * (`SlackWritePlace`), which no member wrote.
 */
export interface MessagePlace {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly visibility: "public" | "private";
}

/**
 * The `ChannelMessage` notice of a message saved in a channel: for
 * {@link tellMessageSent}, and alone for a message from Slack, which is
 * never a conversation's. Answers what it said of the message (`null` for
 * a retry answered behind the latest sequence, or a message deleted since).
 * A Slack-only author has no `authorUserId`, so every app counts it as
 * someone else's. Beside the latest sequence it carries the channel's
 * largest position, read with the write.
 */
export const tellChannelMessage = (place: MessagePlace, sent: SentMessage) =>
  Effect.gen(function* () {
    // A retry answered with a message deleted since says nothing of it either.
    const sentMessage: RoomSentMessage | null =
      sent.message.sequence === sent.latestSequence && sent.message.deletedAt === null
        ? {
            authorUserId: sent.message.author?.userId ?? null,
            inMainList: isInMainList(sent.message),
            ...(sent.message.reply === null ? {} : { isReply: true }),
            mentions: sent.mentionRows,
          }
        : null;
    yield* (yield* Rooms).tell(place.workspaceId, {
      kind: "ChannelMessage",
      channelId: place.channelId,
      sequence: sent.latestSequence,
      position: sent.latestPosition,
      isPublic: place.visibility === "public",
      sent: sentMessage,
    });
    return sentMessage;
  });

/**
 * A message was edited: the channel's latest change is now the edit's own
 * (`change`, taken under the channel's lock, so no later change can be
 * behind it), routed as a `ChannelMessage` of the channel is, never the
 * text. For an edit that newly made the message count as a mention for
 * someone (`mentionRows`), the notice says which message, its sequence,
 * who wrote it and whether it is in the main list, so an app notifies as
 * for a new message, and for whom; and whether the edit took a mention
 * away (`mentionsRemoved`), so an app asks for fresh counts.
 *
 * A same text (`changed: false`) tells only when it is the edit that last
 * changed the text tried again, recognised by its `editId`
 * (`tellsRoom`): then it tells the message's latest change again, with
 * who that change newly made it count for, as `editMessage` read it back,
 * as a send's retry tells its message again, since the first notice may
 * have been lost with the answer. A telling is not free: every app that
 * hears it with a mention change asks for its counts again, and an app
 * started since the first notice has no memory of having notified, so it
 * can notify the person mentioned again. So a same text without that id
 * tells nothing, and a message never edited tells nothing.
 */
export const tellMessageEdited = (access: MessagePlace, edited: EditedMessage) =>
  Effect.gen(function* () {
    const { message } = edited;
    if (!edited.tellsRoom || message.change === null) {
      return;
    }
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "MessagesChanged",
      channelId: access.channelId,
      change: message.change,
      isPublic: access.visibility === "public",
      mentioned:
        edited.mentionRows === null
          ? null
          : {
              messageId: message.id,
              sequence: message.sequence,
              authorUserId: message.author?.userId ?? null,
              inMainList: isInMainList(message),
              mentions: edited.mentionRows,
            },
      mentionsRemoved: edited.mentionsRemoved,
      countsChanged: false,
      deletedSequence: null,
      reacted: null,
    });
  });

/**
 * A reaction was added or taken back: the channel's latest change is now
 * the one the reaction took (`change`), routed as an edit's notice is; that
 * notice, which everyone in the channel hears, carries no mention, no
 * count and never an emoji or an id, and carries `reactionOnly`, so apps
 * read it a moment later. Called only when the request changed something.
 *
 * When the reaction was added (`added`) by someone other than the
 * message's author, the same command names the author, taken from the
 * message `setReaction` read back after its commit (never from the
 * request, and never read again here), with the emoji and who reacted
 * (`reacted`): the room tells the author alone, as `MessageReacted`, for a
 * notification. A message's author, id, sequence and place never change,
 * so that read names them whatever changed since the commit. Never for a
 * reaction taken back or an account that is gone (a history line takes no
 * reaction, and neither does a deleted message: the route refuses both
 * before this). The one condition the route could not decide is a delete
 * after the commit, which that read can already show: then nothing is
 * left to notify of. Whether the author wants to hear of it is their
 * app's to decide (their settings are there).
 *
 * What one reaction costs, in a channel of N people with the app open:
 * one call to the room before the write (`Rooms.admitReaction`), one
 * transaction (five statements under the channel lock, `setReaction` in
 * `@zeke/db`) and one read of the message after it, one call to the room
 * after it, and a notice to each of the N people's connections, plus, for
 * a reaction added to someone else's message, one more short notice to the
 * author's connections. Then every app with the channel on screen reads
 * its changes once (`changedAfter`), at a random moment 1 to 2 seconds
 * later, and every app holding it cached off screen once in its background
 * pass, 1 to 30 seconds later: about N reads, spread over those windows,
 * never all in the same instant. In a 500-person channel: about 500 reads
 * of one page of changes, spread over a second for those showing it.
 *
 * A burst costs much less than that per reaction: an app on screen reads
 * once per 1-to-2-second window whatever the number of notices in it
 * (20 reactions in four seconds: 3 reads per app, about 1,500 in a
 * 500-person channel where everyone shows it, not 10,000), and a
 * workspace's background pass takes the notices heard while it waits.
 * The writes and the notices still count one each per reaction, which is
 * why the room limits each member to `reactionToggleLimit` requests per
 * `reactionToggleWindowSeconds`.
 */
export const tellReactionChanged = (
  /** `userId`, who reacted: `null` for someone only in Slack, whom no author is told of. */
  access: MessagePlace & { readonly userId: string | null },
  change: number,
  reaction: {
    readonly emoji: string;
    readonly added: boolean;
    /** The message reacted to, as `setReaction` read it back after its commit. */
    readonly message: ChannelMessage;
  },
) =>
  Effect.gen(function* () {
    const { message } = reaction;
    const authorUserId = message.author?.userId;
    const reactorUserId = access.userId;
    const tellsAuthor =
      reaction.added &&
      reactorUserId !== null &&
      authorUserId !== undefined &&
      authorUserId !== access.userId &&
      message.deletedAt === null;
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "MessagesChanged",
      channelId: access.channelId,
      change,
      isPublic: access.visibility === "public",
      mentioned: null,
      mentionsRemoved: false,
      countsChanged: false,
      deletedSequence: null,
      reactionOnly: true,
      reacted: tellsAuthor
        ? {
            authorUserId,
            reactorUserId,
            messageId: message.id,
            sequence: message.sequence,
            emoji: reaction.emoji,
          }
        : null,
    });
  });

/**
 * A message was deleted: the channel's latest change is now the delete's
 * last (`change`; a reply's delete also stamps its parent), routed as an
 * edit's notice is, never any text or id. `countsChanged` when the message
 * showed in the main list or counted as a mention, so apps ask for fresh
 * unread and mention counts; `mentionsRemoved` when it counted as a
 * mention, which an app from before deleting already reads. With
 * `countsChanged` goes the deleted message's sequence (`deletedSequence`),
 * so an app whose read position is at or past it, whose counts it cannot
 * have been in, asks for nothing: a sequence names no person and holds no
 * text, and everyone who hears the channel reads its sequences anyway. The
 * author of a message an owner or admin deleted hears the same notice as
 * everyone.
 */
export const tellMessageDeleted = (
  access: MessagePlace,
  deleted: Pick<DeletedMessage, "change" | "countsChanged" | "mentionsRemoved" | "sequence">,
) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "MessagesChanged",
      channelId: access.channelId,
      change: deleted.change,
      isPublic: access.visibility === "public",
      mentioned: null,
      mentionsRemoved: deleted.mentionsRemoved,
      countsChanged: deleted.countsChanged,
      deletedSequence: deleted.countsChanged ? deleted.sequence : null,
      reacted: null,
    });
  });

/**
 * A batch of the "Keep messages" sweep turned old messages of a channel
 * into tombstones (`deleteExpiredMessages` in `@zeke/db`): one quiet
 * `MessagesChanged` for the batch, routed as a delete's, never an id.
 * `countsChanged` with the largest sequence it took from a count
 * (`deletedSequence`), so only apps whose read position is before it ask
 * for fresh counts; `mentionsRemoved` when one counted as a mention. It
 * names nobody (`mentioned: null`), so nobody is notified.
 */
export const tellRetentionDeleted = (
  place: MessagePlace,
  deleted: {
    readonly change: number;
    readonly countsChanged: boolean;
    readonly mentionsRemoved: boolean;
    readonly countedSequence: number | null;
  },
) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(place.workspaceId, {
      kind: "MessagesChanged",
      channelId: place.channelId,
      change: deleted.change,
      isPublic: place.visibility === "public",
      mentioned: null,
      mentionsRemoved: deleted.mentionsRemoved,
      countsChanged: deleted.countsChanged && deleted.countedSequence !== null,
      deletedSequence: deleted.countsChanged ? deleted.countedSequence : null,
      reacted: null,
    });
  });

/**
 * A Slack person's messages in a channel took their new match
 * (`rewriteSlackAuthors` in `@zeke/db`): the channel's latest change is
 * now `change`, routed as an edit's notice is, never an id or a name. With
 * `countsChanged`, since whose messages they are decides what counts as
 * unread for whom. One notice per channel per pass of the rewrite, however
 * many rows it changed there.
 */
export const tellAuthorsChanged = (place: MessagePlace, change: number) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(place.workspaceId, {
      kind: "MessagesChanged",
      channelId: place.channelId,
      change,
      isPublic: place.visibility === "public",
      mentioned: null,
      mentionsRemoved: false,
      countsChanged: true,
      deletedSequence: null,
      reacted: null,
    });
  });

/**
 * The history copy wrote replies after the boundary, posted before the
 * link, at the channel's next sequences (up to `sequence`, at `position`):
 * a `ChannelMessage` of the latest, with no facts of who wrote it or whom
 * it names (`sent: null`), so apps read the new messages and ask for their
 * counts, and nobody is notified.
 */
export const tellHistoryRepliesWritten = (
  place: MessagePlace,
  sequence: number,
  position: number | null,
) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(place.workspaceId, {
      kind: "ChannelMessage",
      channelId: place.channelId,
      sequence,
      position,
      isPublic: place.visibility === "public",
      sent: null,
    });
  });

/**
 * A link to an existing channel wrote its line (`reserveSlackHistory` in
 * `@zeke/db`) at the channel's latest sequence and largest position: a
 * `ChannelMessage` of it with no facts (`sent: null`), so an app that
 * pages by position reads the line, and nobody counts or is notified. An
 * app that pages by sequence reads nothing new there: the line is hidden
 * from it. In the background, as every telling is.
 */
export const tellSlackLinked = (
  place: MessagePlace,
  line: { readonly sequence: number; readonly position: number },
) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    yield* rooms.inBackground(
      rooms.tell(place.workspaceId, {
        kind: "ChannelMessage",
        channelId: place.channelId,
        sequence: line.sequence,
        position: line.position,
        isPublic: place.visibility === "public",
        sent: null,
      }),
    );
  });

/**
 * Whether what someone wrote reached Slack changed for a message (a job
 * to Slack failed, or Try again queued it again, `slack/slackOutbound.ts`):
 * the channel's latest change is now `change`, routed as an edit's notice
 * is, never an id. Only the writer's own read shows anything different
 * ("Not sent to Slack"); nothing counts differently.
 */
export const tellSlackSyncChanged = (place: MessagePlace, change: number) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(place.workspaceId, {
      kind: "MessagesChanged",
      channelId: place.channelId,
      change,
      isPublic: place.visibility === "public",
      mentioned: null,
      mentionsRemoved: false,
      countsChanged: false,
      deletedSequence: null,
      reacted: null,
    });
  });

/**
 * The room command of a quiet change of a message (the channel's latest
 * change is now `change`): routed as an edit's notice is, quiet as a
 * reaction's (`reactionOnly`): no count moves, nobody is notified, and
 * apps read it a moment later. A message's link previews changing is one
 * (`linkPreviews.ts` in `@zeke/db`): the author removed one or showed
 * them again, Slack's unfurls of a message from Slack changed, or the
 * server's own reads of its pages ended (`LinkPreviews.ts`).
 */
export const quietChange = (place: MessagePlace, change: number): RoomCommand => ({
  kind: "MessagesChanged",
  channelId: place.channelId,
  change,
  isPublic: place.visibility === "public",
  mentioned: null,
  mentionsRemoved: false,
  countsChanged: false,
  deletedSequence: null,
  reactionOnly: true,
  reacted: null,
});

/** A message's link previews changed: the room hears {@link quietChange}. */
export const tellLinkPreviewsChanged = (place: MessagePlace, change: number) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(place.workspaceId, quietChange(place, change));
  });

/**
 * A message was pinned or unpinned: when the write stamped it (`change`),
 * the channel's room hears {@link quietChange}, so every app reads the
 * message again with its `pinned` state, and `PinsChanged` with the
 * channel's new count, both routed to whoever hears the channel. Never a
 * name or any text. A write that changed nothing tells nobody.
 */
export const tellPinsChanged = (place: MessagePlace, change: number | null, pinnedCount: number) =>
  Effect.gen(function* () {
    if (change === null) {
      return;
    }
    const rooms = yield* Rooms;
    yield* rooms.tell(place.workspaceId, quietChange(place, change));
    yield* rooms.tell(place.workspaceId, {
      kind: "PinsChanged",
      channelId: place.channelId,
      isPublic: place.visibility === "public",
      pinnedCount,
    });
  });

/**
 * The Slack history copy wrote messages into a linked channel
 * (`slack/slackHistory.ts`): the channel's latest change is now `change`,
 * routed as an edit's notice is, with `copied` (apps holding a span the
 * copied messages fall in take them as late inserts) and `countsChanged`
 * with the lowest sequence written as `deletedSequence`, so only apps
 * whose read position is behind it ask for fresh counts. Never a mention:
 * a copied message counts as one for nobody. Always `ChannelsChanged`
 * for everyone in the channel too, whose list shows the copy's progress.
 * The copy tells at most once a minute while it runs, once when it is
 * done, and once when it stops (`saveSlackHistoryStep` in `@zeke/db`).
 */
export const tellHistoryCopied = (
  place: MessagePlace,
  copied: { readonly change: number | null; readonly lowestSequence: number | null },
) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    if (copied.change !== null) {
      yield* rooms.tell(place.workspaceId, {
        kind: "MessagesChanged",
        channelId: place.channelId,
        change: copied.change,
        isPublic: place.visibility === "public",
        mentioned: null,
        mentionsRemoved: false,
        countsChanged: copied.lowestSequence !== null,
        deletedSequence: copied.lowestSequence,
        copied: true,
        reacted: null,
      });
    }
    yield* rooms.tell(place.workspaceId, {
      kind: "ChannelsChanged",
      userIds: [],
      inChannel: place.channelId,
      isPublic: place.visibility === "public",
    });
  });

/**
 * The person moved their read position in a channel: their own other
 * computers hear it (`ChannelRead`), so the channel's unread mark clears
 * there too. Nobody else hears it.
 */
export const tellChannelRead = (access: ChannelAccess, lastReadSequence: number) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelRead",
      userId: access.userId,
      channelId: access.channelId,
      lastReadSequence,
    });
  });

/**
 * The person marked a channel unread: only their own connections hear it
 * (`ChannelUnread`), with the position stored and the counts from it, so
 * their other computers show it unread too, and the request's `markId`,
 * so the app that made the mark knows it as its own. Nobody else learns
 * anyone's read state, and no text goes.
 */
export const tellChannelUnread = (
  access: ChannelAccess,
  markId: string,
  position: ChannelUnreadPosition,
) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelUnread",
      userId: access.userId,
      channelId: access.channelId,
      markId,
      ...position,
    });
  });

/**
 * The person set their own notification setting for a channel: their own
 * other computers hear it (`ChannelNotifyChanged`). Nobody else hears it.
 */
export const tellChannelNotifyChanged = (access: ChannelAccess, setting: ChannelNotify) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelNotifyChanged",
      userId: access.userId,
      channelId: access.channelId,
      setting,
    });
  });

/**
 * The person saved their account's notification settings: the rooms of
 * all their workspaces tell their own connections to read them again
 * (`NotificationSettingsChanged`), so each of their computers hears it
 * through whichever workspace it is connected to. Their workspaces are
 * read from our rows, in the background, as for a sign-out; a failed read
 * is logged by the workspace query, and the other computers read the
 * settings again at their next live check.
 */
export const tellNotificationSettingsChanged = (user: SignedInUser) =>
  tellEveryRoomOf(user, { kind: "NotificationSettingsChanged", userId: user.id });

/**
 * Tells `command` to the room of every workspace of `user`, read from our
 * rows, in the background. A failed read is logged by the workspace query,
 * and nobody is told: each caller says what heals that.
 */
const tellEveryRoomOf = (user: SignedInUser, command: RoomCommand) =>
  inBackground(
    Effect.gen(function* () {
      const workspaces = yield* (yield* Workspaces).list(user).pipe(Effect.option);
      if (Option.isNone(workspaces)) {
        return;
      }
      const rooms = yield* Rooms;
      for (const workspace of workspaces.value) {
        yield* rooms.tell(workspace.id, command);
      }
    }),
  );

/**
 * Reads the notes of `userIds` now and tells the room in one command
 * (`NotesRefreshed`, see `roomProtocol.ts`). `onFailedRead` says what the
 * room hears when the read fails. Everyone of `userIds` is told their
 * channel list changed.
 */
const refreshNotes = (
  scope: WorkspaceMember | ChannelAccess,
  userIds: ReadonlyArray<string>,
  options: {
    readonly membersChanged: boolean;
    readonly inChannel: ChannelAccess | null;
    readonly onFailedRead: "reload" | "close";
  },
) =>
  Effect.gen(function* () {
    const read = (yield* RoutingNotes).forUsers(scope, userIds);
    yield* tellNotesRead(scope.workspaceId, read, userIds, options);
  });

/**
 * {@link refreshNotes} with the read already chosen: hands the room what
 * it read, or, when it failed, what `onFailedRead` says.
 */
const tellNotesRead = (
  workspaceId: string,
  notes: Effect.Effect<RoomNotesRead, WorkspacesUnavailable>,
  userIds: ReadonlyArray<string>,
  options: {
    readonly membersChanged: boolean;
    readonly inChannel: ChannelAccess | null;
    readonly onFailedRead: "reload" | "close";
    /**
     * More private channels whose people list changed: everyone in each
     * hears it, in one more `NotesRefreshed` each with the same read.
     */
    readonly alsoInPrivate?: ReadonlyArray<string>;
  },
) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    // A failed read is logged by the service.
    const read = yield* notes.pipe(Effect.option);
    if (Option.isNone(read) && options.onFailedRead === "close") {
      yield* rooms.tell(workspaceId, { kind: "AccessEnded", userIds });
      return;
    }
    // One `NotesRefreshed` per channel whose people changed, or one for none.
    const inChannels = [
      ...(options.inChannel === null
        ? []
        : [
            {
              channelId: options.inChannel.channelId,
              isPublic: options.inChannel.visibility === "public",
            },
          ]),
      ...(options.alsoInPrivate ?? []).map((channelId) => ({ channelId, isPublic: false })),
    ];
    const targets = inChannels.length === 0 ? [{ channelId: null, isPublic: false }] : inChannels;
    for (const target of targets) {
      yield* rooms.tell(workspaceId, {
        kind: "NotesRefreshed",
        read: Option.getOrNull(read),
        channelsChangedFor: userIds,
        inChannel: target.channelId,
        isPublic: target.isPublic,
        membersChanged: options.membersChanged,
        thenMessage: null,
      });
    }
  });

/**
 * The channels or the role of `userIds` changed in the workspace `scope`
 * belongs to: hand the room their notes, read after the write, and tell
 * them their channel list changed. With `inChannel`, everyone in that
 * channel hears it too (someone joined, left, was added or was removed, so
 * its people list changed), and, for a public channel, so do the
 * non-guests viewing it without having joined, whose app shows its people.
 * With `membersChanged`, tell everyone the members changed too.
 * Anyone of `userIds` the read finds with no note has their connections
 * closed.
 */
export const tellNotesChanged = (
  scope: WorkspaceMember | ChannelAccess,
  userIds: ReadonlyArray<string>,
  options: { readonly membersChanged: boolean; readonly inChannel?: ChannelAccess },
) =>
  inBackground(
    refreshNotes(scope, userIds, {
      membersChanged: options.membersChanged,
      inChannel: options.inChannel ?? null,
      // The room keeps the older notes until the next check.
      onFailedRead: "reload",
    }),
  );

/**
 * A channel was renamed: everyone in it, the person who renamed it, and,
 * for a public channel, the non-guests viewing it without having joined,
 * reload their channels.
 */
export const tellChannelRenamed = (access: ChannelAccess) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(access.workspaceId, {
      kind: "ChannelsChanged",
      userIds: [access.userId],
      inChannel: access.channelId,
      isPublic: access.visibility === "public",
    });
  });

/** Only `userId`'s channel list changed: their other apps reload it. */
const tellOwnListChanged = (scope: WorkspaceMember | ChannelAccess) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(scope.workspaceId, {
      kind: "ChannelsChanged",
      userIds: [scope.userId],
      inChannel: null,
      isPublic: false,
    });
  });

/**
 * Only `scope`'s person opened a conversation, new or not: it shows in
 * their list and enters their own routing note (they opened it), so the
 * room gets their note and their other apps reload their list. Nobody
 * else hears: the others' notes and lists change with its first entry
 * ({@link tellMessageSent}).
 */
export const tellConversationOpened = (scope: WorkspaceMember | ChannelAccess) =>
  inBackground(
    refreshNotes(scope, [scope.userId], {
      membersChanged: false,
      inChannel: null,
      onFailedRead: "reload",
    }),
  );

/**
 * People were added to the conversation `access` names. When that made a
 * new conversation, the room gets the notes of everyone in it, everyone in
 * it reloads their list (it starts with its history line), and both
 * conversations are told they advanced, by their history lines. When it
 * opened an existing one, only the person hears ({@link tellConversationOpened}).
 */
export const tellConversationPeopleAdded = (
  access: ChannelAccess,
  added: PeopleAddedToConversation,
) => {
  const { historyLines } = added;
  if (historyLines === null) {
    return tellConversationOpened(access);
  }
  return inBackground(
    Effect.gen(function* () {
      yield* refreshNotes(
        access,
        added.conversation.people.map((person) => person.userId),
        { membersChanged: false, inChannel: null, onFailedRead: "reload" },
      );
      const rooms = yield* Rooms;
      yield* rooms.tell(access.workspaceId, {
        kind: "ChannelMessage",
        channelId: access.channelId,
        sequence: historyLines.original,
        position: historyLines.originalPosition,
        isPublic: false,
        sent: null,
      });
      yield* rooms.tell(access.workspaceId, {
        kind: "ChannelMessage",
        channelId: added.conversation.id,
        sequence: historyLines.conversation,
        position: historyLines.conversationPosition,
        isPublic: false,
        sent: null,
      });
    }),
  );
};

/** The person starred or unstarred a channel: only their own apps reload their list. */
export const tellFavoriteChanged = (access: ChannelAccess) => tellOwnListChanged(access);

/** A conversation was hidden: only the person's own apps reload their list. */
export const tellConversationHidden = (access: ChannelAccess) => tellOwnListChanged(access);

/**
 * Someone left or was removed: everyone reloads the members, and their
 * note is read once more. The read finds none, and the room closes their
 * connections opened before it; or, when they were invited back before
 * the read ran, it finds their new note, and their connections stay. If
 * that read fails, the room closes their connections all the same.
 */
export const tellAccessEnded = (member: WorkspaceMember, userId: string) =>
  inBackground(
    refreshNotes(member, [userId], {
      membersChanged: true,
      inChannel: null,
      onFailedRead: "close",
    }),
  );

/**
 * The workspace was permanently deleted: close every connected member's
 * WebSocket so their apps immediately reload workspaces and purge the
 * deleted workspace from their local cache.
 */
export const tellWorkspaceDeleted = (workspaceId: string, userIds: ReadonlyArray<string>) =>
  userIds.length === 0
    ? Effect.void
    : inBackground(
        Effect.gen(function* () {
          yield* (yield* Rooms).tell(workspaceId, { kind: "AccessEnded", userIds });
        }),
      );

/**
 * Someone accepted an invite to the workspace `workspaceId` names, an id
 * the accept read from our rows: everyone reloads the members, and the new
 * member's note goes to the room. Their membership is read again first, as
 * every workspace call does, which also proves the id.
 */
export const tellInviteAccepted = (user: SignedInUser, workspaceId: string) =>
  inBackground(
    Effect.gen(function* () {
      const member = yield* (yield* Workspaces).memberOf(user, workspaceId).pipe(Effect.option);
      if (Option.isSome(member)) {
        yield* refreshNotes(member.value, [user.id], {
          membersChanged: true,
          inChannel: null,
          onFailedRead: "reload",
        });
      }
    }),
  );

/**
 * A session signed out: the rooms of the person's workspaces close the
 * connections opened with it. Their workspaces are read from our rows. If
 * that read fails, the signed-out session can no longer pass a check, so
 * the rooms close its connections at the check deadline
 * (`liveCheckDeadlineSeconds`).
 */
export const tellSessionEnded = (user: SignedInUser, sessionId: string) =>
  tellEveryRoomOf(user, { kind: "SessionEnded", sessionId });

/**
 * The workspace's Slack connection changed (connected, disconnected, a
 * token ended by Slack, a channel linked or read): every connection in the
 * workspace hears `SlackChanged` and reads it again; with `linksChanged`
 * (a link made or turned off, a linked channel renamed or given a new id)
 * the apps load their channels again too. `workspaceId` comes from our
 * rows (a `WorkspaceMember`, or the row a signed Slack event changed),
 * never from a request. In the background, like every telling.
 */
export const tellSlackChanged = (workspaceId: string, linksChanged: boolean) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    yield* rooms.inBackground(rooms.tell(workspaceId, { kind: "SlackChanged", linksChanged }));
  });

/**
 * {@link tellSlackChanged} for each workspace `work` answers, after it, in
 * the background: for a signed Slack event, whose write runs after the
 * answer to Slack. A failure of `work` is the service's to log; Slack's
 * later events, and the apps' next reload, heal what it missed.
 */
export const tellSlackChangedAfter = (work: Effect.Effect<ReadonlyArray<SlackChange>, unknown>) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    const routingNotes = yield* RoutingNotes;
    yield* rooms.inBackground(
      work.pipe(
        Effect.flatMap((changes) => Effect.forEach(changes, tellSlackChange, { discard: true })),
        Effect.provideService(Rooms, rooms),
        Effect.provideService(RoutingNotes, routingNotes),
        Effect.ignore,
      ),
    );
  });

/**
 * One {@link SlackChange}: `SlackChanged` to the workspace's room, and,
 * when it put people in channels or took them out (auto-sync), their notes
 * read again and handed to the room with a reload of their channel lists
 * (`refreshNotes`, as after any write that changes someone's channels),
 * everyone in a private channel whose people changed hearing it too, for
 * a workspace id read from our rows. Never fails. The hourly sweep's
 * changes go through it too.
 */
export const tellSlackChange = (change: SlackChange) =>
  Effect.gen(function* () {
    yield* (yield* Rooms).tell(change.workspaceId, {
      kind: "SlackChanged",
      linksChanged: change.linksChanged,
    });
    const userIds = change.notesFor ?? [];
    if (userIds.length > 0) {
      const read = (yield* RoutingNotes).forUsersInWorkspace(change.workspaceId, userIds);
      yield* tellNotesRead(change.workspaceId, read, userIds, {
        membersChanged: false,
        inChannel: null,
        onFailedRead: "reload",
        alsoInPrivate: change.peopleChangedIn ?? [],
      });
    }
  }).pipe(Effect.ignore);

/**
 * Runs `work` in the background and, when it answers `true`, refreshes
 * the room's notes with `membersChanged: true` so every app in the
 * workspace reloads its list (for example, after Slack's workspace
 * picture is imported).
 */
export const tellMembersChangedAfter = (member: WorkspaceMember, work: Effect.Effect<boolean>) =>
  inBackground(
    work.pipe(
      Effect.flatMap((changed) =>
        changed
          ? refreshNotes(member, [], {
              membersChanged: true,
              inChannel: null,
              onFailedRead: "reload",
            })
          : Effect.void,
      ),
    ),
  );

/**
 * The workspace's custom emoji changed (one added or removed): every
 * connection in the workspace hears `CustomEmojiChanged` and reads the
 * list again. It notifies nobody. `workspaceId` comes from our rows (a
 * `WorkspaceMember`). In the background, like every telling.
 */
export const tellCustomEmojiChanged = (workspaceId: string) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    yield* rooms.inBackground(rooms.tell(workspaceId, { kind: "CustomEmojiChanged" }));
  });

/**
 * Docs or doc folders of `userIds` changed: their connections hear
 * `DocsChanged` and read their docs again; nobody else's do. The caller
 * names exactly who had or has the doc, from our rows (for a folder or a
 * Private doc, its owner alone). No one named: nothing is told. In the
 * background, like every telling.
 */
export const tellDocsChanged = (workspaceId: string, userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return;
    }
    const rooms = yield* Rooms;
    yield* rooms.inBackground(rooms.tell(workspaceId, { kind: "DocsChanged", userIds }));
  });

/**
 * Spaces of `userIds` changed without changing who is in one (a Space
 * renamed, its folders, someone's own order of them): their connections hear `SpacesChanged` and read their Spaces
 * again; nobody else's do. The caller names only people who are or were in
 * the Space, from our rows, never a workspace owner or admin who is not.
 * No one named: nothing is told. In the background, like every telling.
 */
export const tellSpacesChanged = (workspaceId: string, userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return;
    }
    const rooms = yield* Rooms;
    yield* rooms.inBackground(
      rooms.tell(workspaceId, { kind: "SpacesChanged", userIds, read: null }),
    );
  });

/**
 * Docs, folders or Spaces were arranged, or a Space's folders changed: who
 * must read which list again, as the write answered it.
 */
export const tellArranged = (workspaceId: string, told: ArrangedFor) =>
  Effect.gen(function* () {
    yield* tellDocsChanged(workspaceId, told.docsChangedFor);
    yield* tellSpacesChanged(workspaceId, told.spacesChangedFor);
  });

/**
 * {@link tellSpacesChanged} after a write that changed who is in a Space
 * (one created or deleted, a member added, changed, removed or gone): the
 * notes of `userIds` are read again after the write and go with it, so the
 * room stops routing a Space's "here now" counts to someone taken out of
 * it at once. A failed read is logged and sends none: the room keeps the
 * older notes until the person's next check.
 */
export const tellSpaceMembershipChanged = (
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return;
    }
    const rooms = yield* Rooms;
    const notes = yield* RoutingNotes;
    yield* rooms.inBackground(
      Effect.gen(function* () {
        const read = yield* notes.forUsers(member, userIds).pipe(
          Effect.catchTag("WorkspacesUnavailable", () =>
            // A fixed sentence, never the cause: it could hold an id.
            Effect.logWarning("Reading notes after a Space change failed.").pipe(Effect.as(null)),
          ),
        );
        yield* rooms.tell(member.workspaceId, { kind: "SpacesChanged", userIds, read });
      }),
    );
  });

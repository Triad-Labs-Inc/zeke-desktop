import { type LiveChannelUnread, WorkspaceRole } from "@zeke/shared/Server";
import type { ChannelNotify } from "@zeke/shared/notifySettings";
import { Effect, Schema } from "effect";

/**
 * What the Worker and a room exchange, and what the room keeps on each
 * WebSocket and in its storage. What crosses a header or storage has a
 * Schema, and the types `roomRouting.ts` works with come from them; the
 * RPC arguments ({@link RoomCommand}, {@link RoomCheck}) are plain types,
 * since the runtime passes them as they are. Both sides are this one
 * Worker's bundle; the room is reachable only through the Worker, which
 * drops anything the client sent under {@link connectionHeader} before
 * forwarding.
 */

/**
 * The header on the upgrade request the Worker forwards to a room: the
 * JSON of a {@link RoomConnectRequest}. Its size grows with the person's
 * channels and conversations (about 40 bytes each): a thousand of them is
 * about 40 KB, below the Workers limit on a request's headers (128 KB).
 */
export const connectionHeader = "x-zeke-live-connection";

/**
 * What the room knows about one person: their routing note, as the Worker
 * read it from Postgres. Stored in the room under {@link memberKey}.
 */
export const RoomMember = Schema.Struct({
  userId: Schema.String,
  role: WorkspaceRole,
  /** A guest's end date in epoch milliseconds, or `null`. */
  accessEndsAt: Schema.NullOr(Schema.Finite),
  /** The channels (of the kind `channel`) they are in. */
  channelIds: Schema.Array(Schema.String),
  /**
   * The conversations they can reach and opened themselves, or that have
   * an entry (`isRoutedTo` in `@zeke/db`). Kept apart from `channelIds`: a
   * conversation routes its messages, typing and list changes like a
   * private channel, but never widens whose presence a guest hears (see
   * `roomRouting.ts`). A note stored before conversations existed has
   * none, and reads as an empty list.
   */
  conversationIds: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /**
   * The Spaces they are a member of: only they hear how many people have
   * one of its documents open. A note stored before Spaces had none, and
   * reads as an empty list until the next read of it.
   */
  spaceIds: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * When the read that made the note was taken, in epoch microseconds by
   * Postgres' clock: the room keeps the newer of two notes (see
   * `roomRouting.ts`). Only ever compared with another such read time.
   */
  readAtMicros: Schema.Int,
});

export type RoomMember = typeof RoomMember.Type;

/** Which client holds a live WebSocket: the desktop app or the phone. */
export const liveClientKinds = ["desktop", "mobile"] as const;
export type LiveClientKind = (typeof liveClientKinds)[number];

/** The client header the mobile app sends on WebSocket upgrades (`liveRoutes.ts` strips it). */
export const liveClientHeader = "x-zeke-client";

/**
 * One open WebSocket, kept as its attachment (`setAttachment`) so it
 * survives hibernation. Times are epoch milliseconds by the room's clock. Everything about the
 * connection but the person's channels, which can outgrow the attachment's
 * 2,048 bytes and are kept per person ({@link RoomMember}). A few hundred
 * bytes at most.
 */
export const RoomConnection = Schema.Struct({
  /** Made by the room when the connection opens. */
  connectionId: Schema.String,
  userId: Schema.String,
  /** The id of the session it was opened with: never the token. */
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  /** When the connection opened (room clock). */
  connectedAt: Schema.Finite,
  /** When the Worker last read this person's note for this session (room clock). */
  checkedAt: Schema.Finite,
  /** The channel the app says is on screen. */
  viewing: Schema.NullOr(Schema.String),
  presence: Schema.Literals(["online", "away"]),
  /**
   * Whether this connection is from the desktop app or a phone. Attachments
   * stored before this field existed decode as `"desktop"`.
   */
  client: Schema.Literals(liveClientKinds).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("desktop" as const)),
  ),
});

export type RoomConnection = typeof RoomConnection.Type;

/**
 * The newest read of someone's note the room has seen while it holds no
 * note for them, remembered for a while (see `roomRouting.ts`): the read
 * that found their access ended, a write's read of their note that came
 * when they had no connection, or the note of their last connection when
 * it closed. A note read at or before `readAtMicros` (Postgres' clock,
 * epoch microseconds) is stale. The room forgets it at `forgetAt` (the
 * room's clock, epoch milliseconds). Stored under {@link staleNotesKey}.
 */
export const RoomStaleNotes = Schema.Struct({
  userId: Schema.String,
  readAtMicros: Schema.Int,
  forgetAt: Schema.Finite,
});

export type RoomStaleNotes = typeof RoomStaleNotes.Type;

/**
 * A session that signed out, remembered for a while (see `roomRouting.ts`):
 * the Worker may have checked an upgrade or a check with it just before the
 * sign-out, and that call can reach the room after the sign-out did. The
 * room forgets it at `forgetAt` (the room's clock, epoch milliseconds).
 * Stored under {@link endedSessionKey}.
 */
export const RoomEndedSession = Schema.Struct({
  sessionId: Schema.String,
  forgetAt: Schema.Finite,
});

export type RoomEndedSession = typeof RoomEndedSession.Type;

/** Where a person's routing note is stored in the room. */
export const memberKey = (userId: string) => `member:${userId}`;
export const memberKeyPrefix = "member:";

/** Where the read time before which a person's notes are stale is stored in the room. */
export const staleNotesKey = (userId: string) => `stale-notes:${userId}`;
export const staleNotesKeyPrefix = "stale-notes:";

/** Where a session that signed out is stored in the room. */
export const endedSessionKey = (sessionId: string) => `session-ended:${sessionId}`;
export const endedSessionKeyPrefix = "session-ended:";

/** Who is connecting: their note, read from Postgres by the Worker, and their session. */
export const RoomConnectRequest = Schema.Struct({
  note: RoomMember,
  sessionId: Schema.String,
  sessionExpiresAt: Schema.Finite,
  client: Schema.Literals(liveClientKinds).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("desktop" as const)),
  ),
});

export type RoomConnectRequest = typeof RoomConnectRequest.Type;

export const decodeConnectRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(RoomConnectRequest),
);

export const encodeConnectRequest = Schema.encodeSync(Schema.fromJsonString(RoomConnectRequest));

export const decodeStoredMember = Schema.decodeUnknownOption(RoomMember);

export const decodeStoredStaleNotes = Schema.decodeUnknownOption(RoomStaleNotes);

export const decodeStoredEndedSession = Schema.decodeUnknownOption(RoomEndedSession);

/**
 * One read of routing notes the Worker made after a write: when it was
 * taken (epoch microseconds, Postgres' clock), the notes it found, and
 * which of the people it asked about had none, because their access had
 * ended by then.
 */
export interface RoomNotesRead {
  readonly readAtMicros: number;
  readonly notes: ReadonlyArray<RoomMember>;
  readonly withoutNote: ReadonlyArray<string>;
}

/**
 * Who wrote a message someone sent, and whether it shows in the main list
 * (not a plain reply): what the app needs to count it as unread without
 * asking for it. `null` for a history line, which never counts.
 */
export interface RoomSentMessage {
  readonly authorUserId: string | null;
  readonly inMainList: boolean;
  /** True for any thread reply, including one also sent to the channel. */
  readonly isReply?: boolean;
  /**
   * Who the message counts as a mention for (`message_mentions` rows):
   * the people mentioned by name who got one, and whether `<!channel>` or
   * `<!here>` gave anyone one. `null` when nobody got one.
   */
  readonly mentions: {
    readonly userIds: ReadonlyArray<string>;
    readonly channel: boolean;
    readonly here: boolean;
  } | null;
}

/**
 * A message a change newly made count as a mention for someone: which
 * message, its sequence, who wrote it and whether it shows in the main
 * list, and who got a new `message_mentions` row (never anyone who had
 * one before the change).
 */
export interface RoomChangedMention {
  readonly messageId: string;
  readonly sequence: number;
  readonly authorUserId: string | null;
  readonly inMainList: boolean;
  readonly mentions: {
    readonly userIds: ReadonlyArray<string>;
    readonly channel: boolean;
    readonly here: boolean;
  };
}

/**
 * A reaction someone added to a message someone else wrote, in a
 * `MessagesChanged`: the room tells the message's author alone
 * (`authorUserId`, read by the Worker from the row the reaction changed),
 * as a `MessageReacted` notice, if a `MessagesChanged` of the channel
 * reaches them. The rest is what that notice carries.
 */
export interface RoomReaction {
  readonly authorUserId: string;
  readonly reactorUserId: string;
  readonly messageId: string;
  readonly sequence: number;
  readonly emoji: string;
}

/**
 * What the Worker tells a room after a write. Plain values: they cross the
 * Worker's RPC call to the room as they are.
 *
 * - `ChannelMessage`: a message was saved; `sequence` is the channel's
 *   latest, `position` its largest position (missing from a Worker from
 *   before positions), `isPublic` from the
 *   sender's `ChannelAccess`, `sent` who wrote it (see {@link RoomSentMessage}).
 * - `MessagesChanged`: messages the channel had changed (an edit or a
 *   delete); `change` is the channel's latest change, `isPublic` from the
 *   writer's `ChannelAccess`, `mentioned` the message an edit newly made
 *   count as a mention for someone (see {@link RoomChangedMention}) or
 *   `null`, `mentionsRemoved` whether it took a mention away, and
 *   `countsChanged` whether unread or mention counts may have dropped (a
 *   delete), with `deletedSequence` the deleted message's sequence then
 *   (else `null`); `reactionOnly` for a reaction's change, which the
 *   notice repeats so apps may read it a moment later; `copied` for
 *   messages the Slack history copy wrote, which the notice repeats. Routed as a
 *   `ChannelMessage` is. With `reacted` (a reaction added to someone
 *   else's message, see {@link RoomReaction}), the message's author also
 *   hears `MessageReacted`, in the same command, so the two can never
 *   arrive at the room apart.
 * - `ChannelRead`: the person `userId` moved their read position in a
 *   channel: tell their own connections, and nobody else's.
 * - `ChannelUnread`: the person `userId` marked a channel unread, moving
 *   their read position back: tell their own connections, and nobody
 *   else's, with the counts from it.
 * - `ThreadRead`: the person `userId` moved their seen position in a
 *   thread: tell their own connections, and nobody else's.
 * - `ThreadFollow`: the person `userId` followed or unfollowed a thread:
 *   tell their own connections, and nobody else's.
 * - `ChannelNotifyChanged`: the person `userId` set their own notification
 *   setting for a channel: tell their own connections, and nobody else's.
 * - `NotificationSettingsChanged`: the person `userId` saved their
 *   account's notification settings: tell their own connections to read
 *   them again, and nobody else's.
 * - `InboxChanged`: the person `userId` marked Inbox items read, or a new
 *   doc comment or reply reached their Inbox: tell their own connections
 *   to read the Inbox again, and nobody else's. A room from before it
 *   ignores it; the apps read the Inbox again at their next load.
 * - `ChannelsChanged`: tell `userIds`, and everyone in `inChannel` (a
 *   renamed channel), that their channel list changed; when it is public,
 *   also the non-guests viewing it.
 * - `NotesRefreshed`: some people's channels, role or membership changed.
 *   `read` is the Worker's read of their notes after the write, or `null`
 *   when that read failed. The room keeps the newer notes, closes the
 *   connections of whoever `read` found with no note, and tells
 *   `channelsChangedFor`, and everyone in `inChannel` (someone joined or
 *   left it, or was added or removed; when it is public, also the
 *   non-guests viewing it), that their channel list changed, and everyone that the
 *   members changed when `membersChanged`. One command for all of it, so
 *   no order of arrival can mix up a person's note and their removal.
 *   With `thenMessage`, the room then routes that message as a
 *   `ChannelMessage`, by the notes it now holds.
 * - `AccessEnded`: these people left or were removed, and the Worker could
 *   not read their notes again to know when: close all their connections
 *   and tell everyone else the members changed.
 * - `SessionEnded`: this session signed out: close its connections, and
 *   refuse a connect or a check with it for a while.
 * - `SlackChanged`: the workspace's Slack connection changed: tell every
 *   connection to read it again. `linksChanged` says whether what the
 *   channel list says of a link changed too. Missing from an older Worker
 *   (one from before this field), it is not known, so the notice leaves it
 *   out and every app loads `GET channels` on every `SlackChanged` until
 *   the Worker is deployed: before this layer a `SlackChanged` never
 *   reloaded the channel list at all.
 * - `CustomEmojiChanged`: the workspace's custom emoji changed (added,
 *   removed, imported): tell every connection to read the list again. A
 *   room from before it ignores it (or, older still, takes it for a
 *   `SessionEnded` of no session); the apps' next check reloads.
 * - `DocsChanged`: the docs or doc folders of `userIds` changed: tell
 *   their connections, and nobody else's, to read their docs again. The
 *   Worker names exactly who had or has the doc (for a folder or a
 *   Private doc, its owner), so no one learns of a doc they cannot open.
 *   A room from before it ignores it.
 * - `SpacesChanged`: the Spaces of `userIds` changed (one created,
 *   renamed, deleted, or its members changed): tell their connections,
 *   and nobody else's, to read their Spaces again. The Worker names only
 *   people who are or were in the Space, never a workspace owner or admin
 *   who is not. A room from before it ignores it.
 *   With `read`, the room first applies it as `NotesRefreshed` does, so
 *   whose Spaces changed is routed by them at once, and someone just
 *   added to a Space hears the counts it already holds for it.
 * - `SpaceDocPresence`: a doc's room says how many people have the doc
 *   open, and which Space it is in. The room keeps it in memory only and
 *   tells the connections whose note lists that Space, and nobody else's;
 *   members of `previousSpaceId` (or of the Space the room held for the
 *   doc) hear `0` when the doc left it. The doc's room repeats a count
 *   that is not `0` now and then, so a room that woke without it learns it
 *   again, and one the doc's room stopped repeating is dropped
 *   (`roomSpacePresence.ts`).
 * - `DocCommentsChanged`: the comments of doc `docId` changed: tell the
 *   connections of `userIds`, and nobody else's. The Worker names only
 *   the people with `comment` or `edit` on the doc, never a viewer. A
 *   room from before it ignores it.
 * - `DocAgentRunsChanged`: an agent changed a Space's doc `docId`, or that
 *   was undone: tell the connections of `userIds`, and nobody else's. The
 *   Worker names the people who have the doc. A room from before it ignores
 *   it.
 * - `PinsChanged`: a message of the channel was pinned or unpinned, and
 *   it now shows `pinnedCount` pins: routed as a `MessagesChanged` of the
 *   channel is (`isPublic` from the actor's `ChannelAccess`). A room from
 *   before it ignores it; the stamped message still reaches every app.
 * - `SavedItemsChanged`: the person `userId`'s saved items changed, or
 *   one of their reminders fired (`remindedItemId`): tell their own
 *   connections, and nobody else's, with their due count. A room from
 *   before it ignores it.
 * - `MessageDraftChanged`: the person `userId`'s draft was saved, or sent
 *   or deleted (`updatedAt` is `null`): tell their own connections, and
 *   nobody else's. It never carries the draft's text or place. A room from
 *   before it ignores it.
 *
 * During a deploy an older Worker can call a newer room and the reverse,
 * so a field added to a command must read as "none" when missing (the
 * room reads it with `?? null` or as falsy), and a room ignores a kind it
 * does not know (`applyCommand`) and the fields it does not know.
 */
export type RoomCommand =
  | {
      readonly kind: "ChannelMessage";
      readonly channelId: string;
      readonly sequence: number;
      /** Missing from a Worker from before positions: read as none. */
      readonly position?: number | null;
      readonly isPublic: boolean;
      readonly sent: RoomSentMessage | null;
    }
  | {
      readonly kind: "MessagesChanged";
      readonly channelId: string;
      readonly change: number;
      readonly isPublic: boolean;
      readonly mentioned: RoomChangedMention | null;
      readonly mentionsRemoved: boolean;
      readonly countsChanged: boolean;
      readonly deletedSequence: number | null;
      /** A reaction's change, and nothing else: the notice says so (`reactionOnly`). */
      readonly reactionOnly?: boolean;
      /** Messages the Slack history copy wrote: the notice says so (`copied`). */
      readonly copied?: boolean;
      /** A reaction added to someone else's message; `null` for every other change. */
      readonly reacted: RoomReaction | null;
    }
  | {
      readonly kind: "ChannelRead";
      readonly userId: string;
      readonly channelId: string;
      readonly lastReadSequence: number;
    }
  | ({
      readonly kind: "ChannelUnread";
      readonly userId: string;
    } & Omit<LiveChannelUnread, "_tag">)
  | {
      readonly kind: "ThreadRead";
      readonly userId: string;
      readonly channelId: string;
      readonly parentMessageId: string;
      readonly lastSeenSequence: number;
    }
  | {
      readonly kind: "ThreadFollow";
      readonly userId: string;
      readonly channelId: string;
      readonly parentMessageId: string;
      readonly following: boolean;
      readonly lastSeenSequence: number;
    }
  | {
      readonly kind: "ChannelNotifyChanged";
      readonly userId: string;
      readonly channelId: string;
      readonly setting: ChannelNotify;
    }
  | { readonly kind: "NotificationSettingsChanged"; readonly userId: string }
  | { readonly kind: "InboxChanged"; readonly userId: string }
  | {
      readonly kind: "ChannelsChanged";
      readonly userIds: ReadonlyArray<string>;
      readonly inChannel: string | null;
      /**
       * Whether `inChannel` is public, from the actor's `ChannelAccess`:
       * then non-guests viewing it without having joined hear it too.
       */
      readonly isPublic: boolean;
    }
  | {
      readonly kind: "NotesRefreshed";
      readonly read: RoomNotesRead | null;
      readonly channelsChangedFor: ReadonlyArray<string>;
      readonly inChannel: string | null;
      /**
       * Whether `inChannel` is public, from the actor's `ChannelAccess`:
       * then non-guests viewing it without having joined hear it too,
       * since their app shows its people.
       */
      readonly isPublic: boolean;
      readonly membersChanged: boolean;
      /**
       * A message saved in a channel, to route once the notes are
       * applied, or `null`. A conversation's first entry is routed to its
       * other people only by the newer notes (see `tellRooms.ts`); in the
       * same command, the message can never arrive before them.
       */
      readonly thenMessage: {
        readonly channelId: string;
        readonly sequence: number;
        readonly position?: number | null;
        readonly isPublic: boolean;
        readonly sent: RoomSentMessage | null;
      } | null;
    }
  | { readonly kind: "AccessEnded"; readonly userIds: ReadonlyArray<string> }
  | { readonly kind: "SessionEnded"; readonly sessionId: string }
  | {
      readonly kind: "SlackChanged";
      /** Whether the channel list's links changed; missing from an older Worker. */
      readonly linksChanged?: boolean;
    }
  | { readonly kind: "CustomEmojiChanged" }
  | { readonly kind: "DocsChanged"; readonly userIds: ReadonlyArray<string> }
  | {
      readonly kind: "SpacesChanged";
      readonly userIds: ReadonlyArray<string>;
      /**
       * The notes of `userIds` read after a write that changed who is in
       * a Space, so the room routes "here now" counts by the new
       * membership at once; missing or `null` when there was no such
       * write or the read failed (the next check reads them again).
       */
      readonly read?: RoomNotesRead | null;
    }
  | {
      readonly kind: "SpaceDocPresence";
      readonly docId: string;
      /** The Space the doc is in now, or `null` when it is in none. */
      readonly spaceId: string | null;
      /** The Space the doc's room last told a count for, when it was another one. */
      readonly previousSpaceId: string | null;
      /** How many people have the doc open: one per person. */
      readonly count: number;
    }
  | {
      readonly kind: "DocCommentsChanged";
      readonly docId: string;
      readonly userIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "DocAgentRunsChanged";
      readonly docId: string;
      readonly userIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "PinsChanged";
      readonly channelId: string;
      readonly isPublic: boolean;
      readonly pinnedCount: number;
    }
  | {
      readonly kind: "SavedItemsChanged";
      readonly userId: string;
      readonly dueCount: number;
      readonly remindedItemId: string | null;
    }
  | {
      readonly kind: "MessageDraftChanged";
      readonly userId: string;
      readonly draftId: string;
      /** When it was saved, in ISO 8601. */
      readonly updatedAt: string | null;
    };

/** What the check route hands the room: the person's note, read again, and the session it checked. */
export interface RoomCheck {
  readonly note: RoomMember;
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
}

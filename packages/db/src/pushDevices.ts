import type { DocKind } from "@zeke/shared/docRules";
import {
  type NotificationMentions,
  type NotifyPlace,
  type NotifyRule,
  shouldNotifyForMessage,
  shouldNotifyForReaction,
  shouldNotifyForSavedReminder,
} from "@zeke/shared/notificationRules";
import {
  defaultNotificationSettings,
  isNotificationsPaused,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";
import type { PushEnvironment, PushPlatform } from "@zeke/shared/PushDevices";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { and, desc, eq, exists, gt, inArray, notInArray, sql } from "drizzle-orm";
import { Duration, Effect, Option } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import { listBadgeCounts } from "./badgeCounts.ts";
import { decodeMentionPeople, slackMentionPeopleOf } from "./messageRowParts.ts";
import {
  channelMembers,
  channels,
  messageMentions,
  messageReactions,
  messages,
  notificationSettings,
  pushDevices,
  savedItems,
  sessions,
  slackPeople,
  type StoredMentions,
  users,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { savedItemReach } from "./savedItems.ts";
import { activeMember, peopleKey, uuidShape } from "./workspaces.ts";

/**
 * The phones that get mobile pushes (`push_devices`), and who among them a
 * message or a reaction notifies.
 *
 * A device belongs to the signed-in account, never to a workspace:
 * registering and unregistering take the person's user id from the
 * session, as `notificationSettings.ts` does, so nobody else's id reaches
 * them. {@link deletePushDeviceByToken} and the two reads of recipients act
 * for nobody: the server's push consumer calls them with ids its own
 * routes put on its queue after a committed write, and they read every
 * membership, setting and device from our rows again, so someone removed
 * from the channel, a guest whose end date passed, or a message deleted
 * since gets no push. What decides is `@zeke/shared/notificationRules`,
 * the desktop app's own rule.
 */

/** The most devices one person keeps; registering past it prunes the ones seen least recently. */
export const maxPushDevicesPerUser = 20;

/** A device as the push consumer sends to it. The token is a secret of the phone: never log it. */
export interface PushDeviceTarget {
  readonly id: string;
  readonly platform: PushPlatform;
  readonly token: string;
  readonly environment: PushEnvironment;
  readonly bundleId: string;
  /** The app badge last sent to it (`recordSentBadges`), or `null` before any. */
  readonly sentBadge: number | null;
}

/**
 * Registers `token` for `userId`, in one transaction under the person's
 * `users` row lock, so two registrations of theirs at once never keep more
 * than {@link maxPushDevicesPerUser}: the upsert moves a token another
 * account held to this one (a phone signed into a new account), and marks
 * it seen now; then the person's devices past the newest
 * {@link maxPushDevicesPerUser} by `last_seen_at` go.
 */
export const registerPushDevice = (
  userId: string,
  input: {
    readonly sessionId: string;
    readonly platform: PushPlatform;
    readonly token: string;
    readonly environment: PushEnvironment;
    readonly bundleId: string;
    /** The document kinds its app can open: a push about a doc goes only to a device of its kind. */
    readonly docKinds: ReadonlyArray<DocKind>;
  },
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .for("no key update");
        const [liveSession] = yield* tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.id, input.sessionId),
              eq(sessions.userId, userId),
              gt(sessions.expiresAt, sql`now()`),
            ),
          )
          .for("key share");
        if (liveSession === undefined) {
          // The session signed out or expired meanwhile: never leave an orphaned device.
          return;
        }
        const docKinds = [...input.docKinds];
        yield* tx
          .insert(pushDevices)
          .values({ userId, ...input, docKinds })
          .onConflictDoUpdate({
            target: [pushDevices.platform, pushDevices.environment, pushDevices.token],
            set: {
              userId,
              sessionId: input.sessionId,
              bundleId: input.bundleId,
              docKinds,
              // Another account's badge says nothing of this one's.
              sentBadge: sql`case when ${pushDevices.userId} = ${userId}
                then ${pushDevices.sentBadge} end`,
              updatedAt: sql`now()`,
              lastSeenAt: sql`now()`,
            },
          });
        const kept = tx
          .select({ id: pushDevices.id })
          .from(pushDevices)
          .where(eq(pushDevices.userId, userId))
          .orderBy(desc(pushDevices.lastSeenAt), desc(pushDevices.id))
          .limit(maxPushDevicesPerUser);
        yield* tx
          .delete(pushDevices)
          .where(and(eq(pushDevices.userId, userId), notInArray(pushDevices.id, kept)));
      }).pipe(Effect.mapError(toDatabaseError)),
    );
  }).pipe(Effect.withSpan("registerPushDevice"));

/** Removes `userId`'s own device with `token`; whether there was one. Another person's stays. */
export const unregisterPushDevice = (
  userId: string,
  input: {
    readonly platform: PushPlatform;
    readonly token: string;
    readonly environment: PushEnvironment;
  },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const removed = yield* drizzle
      .delete(pushDevices)
      .where(
        and(
          eq(pushDevices.userId, userId),
          eq(pushDevices.platform, input.platform),
          eq(pushDevices.environment, input.environment),
          eq(pushDevices.token, input.token),
        ),
      )
      .returning({ id: pushDevices.id })
      .pipe(Effect.mapError(toDatabaseError));
    return removed.length > 0;
  }).pipe(Effect.withSpan("unregisterPushDevice"));

/**
 * Removes the device with `token`, whoever's it is: for the push consumer
 * alone, when the gateway answers that the token is dead. Whether there
 * was one.
 */
export const deletePushDeviceByToken = (input: {
  readonly platform: PushPlatform;
  readonly environment: PushEnvironment;
  readonly token: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const removed = yield* drizzle
      .delete(pushDevices)
      .where(
        and(
          eq(pushDevices.platform, input.platform),
          eq(pushDevices.environment, input.environment),
          eq(pushDevices.token, input.token),
        ),
      )
      .returning({ id: pushDevices.id })
      .pipe(Effect.mapError(toDatabaseError));
    return removed.length > 0;
  }).pipe(Effect.withSpan("deletePushDeviceByToken"));

/** What a push says of a message, and where its tap goes. Its text is never logged. */
export interface PushMessage {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly channelId: string;
  /** `null` for a conversation. */
  readonly channelName: string | null;
  readonly isConversation: boolean;
  readonly messageId: string;
  /** Its thread's parent for a reply, else `null`. */
  readonly parentMessageId: string | null;
  /** Whether it shows in the main list (not a plain reply). */
  readonly inMainList: boolean;
  /** `null` for an account deleted since, or a person only in Slack. */
  readonly authorUserId: string | null;
  /** The author's name now: their account's, or their Slack name; `null` when neither is known. */
  readonly authorName: string | null;
  /** The agent that sent it as its author; `null` for none. */
  readonly sentByAgent: string | null;
  readonly text: string;
  /** What it mentions, with the names now, as a page reads them; `null` with none. */
  readonly mentions: NotificationMentions | null;
}

/** One person a push goes to, with their own settings for its words and sound. */
export interface PushRecipient {
  readonly userId: string;
  readonly mentionsRecipient: boolean;
  readonly showMessage: boolean;
  readonly playSound: boolean;
  /**
   * Their app badge now (`listBadgeCounts`), this message counted: the
   * push's `aps.badge`. `null` when it could not be read: the push goes
   * without it, leaving the icon as it is.
   */
  readonly badgeCount: number | null;
  /** Their devices, seen most recently first. */
  readonly devices: ReadonlyArray<PushDeviceTarget>;
}

/** Where `message` was written as seen by `recipientUserId`, for the shared notification rules. */
const notifyPlaceOf = (
  message: Pick<PushMessage, "isConversation" | "channelName">,
  conversationPeopleKey: string | null,
  recipientUserId: string,
): NotifyPlace =>
  message.isConversation
    ? {
        kind: "conversation",
        isNotes:
          conversationPeopleKey !== null && conversationPeopleKey === peopleKey([recipientUserId]),
      }
    : { kind: "channel", name: message.channelName ?? "" };

/** The message `input` names, as a push reads it, with Postgres' clock; `undefined` when gone. */
const readPushMessage = (
  input: { readonly workspaceId: string; readonly channelId: string; readonly messageId: string },
  reaction?: { readonly reactorUserId: string; readonly emoji: string },
  /**
   * For a saved message's reminder, which the person asked for: a doc card
   * and a message copied from Slack's history push too.
   */
  forReminder = false,
) =>
  Effect.gen(function* () {
    if (![input.workspaceId, input.channelId, input.messageId].every((id) => uuidShape.test(id))) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        kind: messages.kind,
        deletedAt: messages.deletedAt,
        copiedFromSlack: messages.copiedFromSlack,
        authorUserId: messages.authorUserId,
        sentByAgent: messages.sentByAgent,
        text: messages.text,
        parentMessageId: messages.parentMessageId,
        alsoInChannel: messages.alsoInChannel,
        mentions: messages.mentions,
        channelKind: channels.kind,
        channelName: channels.name,
        peopleKey: channels.peopleKey,
        workspaceName: workspaces.name,
        authorName: users.name,
        slackAuthorName: slackPeople.name,
        slackAuthorKind: slackPeople.kind,
        mentionPeople: sql<unknown>`case when ${messages.mentions} is null then null else (
          select coalesce(
            json_agg(json_build_object('userId', mentioned.id, 'name', mentioned.name)
              order by named.position),
            '[]'::json)
          from jsonb_array_elements_text(${messages.mentions} -> 'userIds')
            with ordinality as named(user_id, position)
          join ${users} as mentioned on mentioned.id = named.user_id
        ) end`,
        slackMentionPeople: slackMentionPeopleOf(messages.mentions, input.workspaceId),
        nowMs: sql<number>`(extract(epoch from now()) * 1000)::float8`.mapWith(Number),
        reactorName:
          reaction === undefined
            ? sql<string | null>`null`
            : sql<
                string | null
              >`(select reactor.name from ${users} as reactor where reactor.id = ${reaction.reactorUserId})`,
        reacted:
          reaction === undefined
            ? sql<boolean>`false`
            : sql<boolean>`exists (
                select 1 from ${messageReactions} as reacted
                where reacted.message_id = ${messages.id}
                  and reacted.emoji = ${reaction.emoji}
                  and reacted.user_id = ${reaction.reactorUserId}
              )`,
      })
      .from(messages)
      .innerJoin(
        channels,
        and(eq(channels.id, messages.channelId), eq(channels.workspaceId, messages.workspaceId)),
      )
      .innerJoin(workspaces, eq(workspaces.id, messages.workspaceId))
      .leftJoin(users, eq(users.id, messages.authorUserId))
      .leftJoin(slackPeople, eq(slackPeople.id, messages.slackAuthorId))
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.channelId, input.channelId),
          eq(messages.workspaceId, input.workspaceId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    // A history line, a deleted message and Slack's copied history never push
    // of themselves; a reminder the person set may be of a card or a copy.
    if (
      row === undefined ||
      row.deletedAt !== null ||
      !(row.kind === "text" || (forReminder && row.kind === "doc-shared")) ||
      (row.copiedFromSlack && !forReminder)
    ) {
      return undefined;
    }
    const stored: StoredMentions | null = row.mentions;
    const slackNamed =
      row.slackMentionPeople === null ? [] : decodeMentionPeople(row.slackMentionPeople);
    const isConversation = row.channelKind === "conversation";
    const message: PushMessage = {
      workspaceId: input.workspaceId,
      workspaceName: row.workspaceName,
      channelId: input.channelId,
      channelName: row.channelName,
      isConversation,
      messageId: input.messageId,
      parentMessageId: row.parentMessageId,
      inMainList: row.parentMessageId === null || row.alsoInChannel,
      authorUserId: row.authorUserId,
      authorName: row.authorName ?? slackAuthorNameOf(row.slackAuthorName, row.slackAuthorKind),
      sentByAgent: row.sentByAgent,
      text: row.text,
      mentions:
        stored === null
          ? null
          : {
              people: [...decodeMentionPeople(row.mentionPeople ?? []), ...slackNamed],
              channel: stored.channel,
              here: stored.here,
            },
    };
    return {
      message,
      peopleKey: row.peopleKey,
      nowMs: row.nowMs,
      reactorName: row.reactorName,
      reacted: row.reacted,
    };
  });

/** A Slack author's name as the desktop app shows it (`slackAuthorNameOf` there). */
const slackAuthorNameOf = (name: string | null, kind: "person" | "app" | null) => {
  if (name === null || kind === null) {
    return null;
  }
  return name.trim() !== "" ? name : kind === "app" ? "Slack app" : "Slack user";
};

/**
 * The people of the channel who may hear of `messageId` on a phone, with
 * their settings and their mention row of it: an active member of the
 * workspace, in the channel, with at least one device. `onlyUserId` reads
 * one person alone.
 */
const readCandidates = (
  input: { readonly workspaceId: string; readonly channelId: string; readonly messageId: string },
  onlyUserId?: string,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const hasDevice = exists(
      drizzle
        .select({ id: pushDevices.id })
        .from(pushDevices)
        .innerJoin(
          sessions,
          and(
            eq(sessions.id, pushDevices.sessionId),
            eq(sessions.userId, pushDevices.userId),
            gt(sessions.expiresAt, sql`now()`),
          ),
        )
        .where(eq(pushDevices.userId, channelMembers.userId)),
    );
    return yield* drizzle
      .select({
        userId: channelMembers.userId,
        channelNotify: channelMembers.notify,
        notifyAbout: notificationSettings.notifyAbout,
        showMessage: notificationSettings.showMessage,
        playSound: notificationSettings.playSound,
        notifyReactions: notificationSettings.notifyReactions,
        pausedUntil: notificationSettings.pausedUntil,
        mentioned: sql<boolean>`${messageMentions.messageId} is not null`,
      })
      .from(channelMembers)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, channelMembers.workspaceId),
          eq(workspaceMembers.userId, channelMembers.userId),
          activeMember,
        ),
      )
      .leftJoin(notificationSettings, eq(notificationSettings.userId, channelMembers.userId))
      .leftJoin(
        messageMentions,
        and(
          eq(messageMentions.messageId, input.messageId),
          eq(messageMentions.userId, channelMembers.userId),
        ),
      )
      .where(
        and(
          eq(channelMembers.workspaceId, input.workspaceId),
          eq(channelMembers.channelId, input.channelId),
          onlyUserId === undefined ? undefined : eq(channelMembers.userId, onlyUserId),
          hasDevice,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

type Candidate = Effect.Success<ReturnType<typeof readCandidates>>[number];

/** A candidate's account settings: the defaults with no row. */
const settingsOf = (candidate: Candidate): NotificationSettingsValues =>
  candidate.notifyAbout === null
    ? defaultNotificationSettings
    : {
        notifyAbout: candidate.notifyAbout,
        showMessage: candidate.showMessage ?? defaultNotificationSettings.showMessage,
        playSound: candidate.playSound ?? defaultNotificationSettings.playSound,
        notifyReactions: candidate.notifyReactions ?? defaultNotificationSettings.notifyReactions,
        pausedUntil: candidate.pausedUntil === null ? null : candidate.pausedUntil.toISOString(),
      };

/** A candidate's {@link NotifyRule} at `nowMs`, Postgres' clock. */
const ruleOf = (candidate: Candidate, nowMs: number): NotifyRule => {
  const settings = settingsOf(candidate);
  return {
    notifyAbout: settings.notifyAbout,
    channel: candidate.channelNotify,
    reactions: settings.notifyReactions,
    paused: isNotificationsPaused(settings.pausedUntil, nowMs),
  };
};

/**
 * The devices of `userIds`, each person's seen most recently first; for a
 * push about a doc of `docKind`, only those whose app can open that kind
 * (`null` for a push about no doc).
 */
export const readDevices = (userIds: ReadonlyArray<string>, docKind: DocKind | null) =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return new Map<string, Array<PushDeviceTarget>>();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        id: pushDevices.id,
        userId: pushDevices.userId,
        platform: pushDevices.platform,
        token: pushDevices.token,
        environment: pushDevices.environment,
        bundleId: pushDevices.bundleId,
        sentBadge: pushDevices.sentBadge,
      })
      .from(pushDevices)
      .innerJoin(
        sessions,
        and(
          eq(sessions.id, pushDevices.sessionId),
          eq(sessions.userId, pushDevices.userId),
          gt(sessions.expiresAt, sql`now()`),
        ),
      )
      .where(
        and(
          inArray(pushDevices.userId, [...userIds]),
          docKind === null ? undefined : sql`${docKind} = any(${pushDevices.docKinds})`,
        ),
      )
      .orderBy(desc(pushDevices.lastSeenAt), desc(pushDevices.id))
      .pipe(Effect.mapError(toDatabaseError));
    const byUser = new Map<string, Array<PushDeviceTarget>>();
    for (const { userId, ...device } of rows) {
      const list = byUser.get(userId) ?? [];
      list.push(device);
      byUser.set(userId, list);
    }
    return byUser;
  });

/**
 * The longest the badges of a push may take: well inside the server's
 * timeout of the whole read, so a slow count drops the badge, never the push.
 */
const badgeReadTimeout = Duration.seconds(3);

/**
 * The app badges of `userIds` for their pushes (`listBadgeCounts`), or none
 * when they cannot be read within {@link badgeReadTimeout}: the badge is
 * extra, and never holds back a push.
 */
export const readBadgesIfQuick = (
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, number>, never, Database> =>
  listBadgeCounts(userIds).pipe(
    Effect.timeoutOption(badgeReadTimeout),
    Effect.map(Option.getOrElse((): ReadonlyMap<string, number> => new Map<string, number>())),
    Effect.catchTag("DatabaseError", () => Effect.succeed(new Map<string, number>())),
  );

/**
 * `candidates` as recipients with their devices and badges; one without a
 * device left now is left out, and is not counted. The badges are extra:
 * failing to read them never holds back the pushes.
 */
const withDevices = (candidates: ReadonlyArray<Candidate>) =>
  Effect.gen(function* () {
    const devices = yield* readDevices(
      candidates.map((candidate) => candidate.userId),
      null,
    );
    const withOwn = candidates.flatMap((candidate) => {
      const own = devices.get(candidate.userId) ?? [];
      return own.length === 0 ? [] : [{ candidate, own }];
    });
    const badges = yield* readBadgesIfQuick(withOwn.map(({ candidate }) => candidate.userId));
    return withOwn.map(({ candidate, own }): PushRecipient => {
      const settings = settingsOf(candidate);
      return {
        userId: candidate.userId,
        mentionsRecipient: candidate.mentioned,
        showMessage: settings.showMessage,
        playSound: settings.playSound,
        badgeCount: badges.get(candidate.userId) ?? null,
        devices: own,
      };
    });
  });

/**
 * Who a new message notifies on a phone, by `shouldNotifyForMessage` with
 * each person's settings read now: `undefined` for a message gone,
 * deleted, a history line or copied from Slack's history (a copy never
 * pushes), else the message and its recipients (maybe none).
 */
export const listPushRecipientsForMessage = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
}): Effect.Effect<
  { readonly message: PushMessage; readonly recipients: ReadonlyArray<PushRecipient> } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const read = yield* readPushMessage(input);
    if (read === undefined) {
      return undefined;
    }
    const { message } = read;
    const candidates = (yield* readCandidates(input)).filter((candidate) =>
      shouldNotifyForMessage({
        rule: ruleOf(candidate, read.nowMs),
        recipientUserId: candidate.userId,
        authorUserId: message.authorUserId,
        place: notifyPlaceOf(message, read.peopleKey, candidate.userId),
        inMainList: message.inMainList,
        isHistoryLine: false,
        mentionsRecipient: candidate.mentioned,
      }),
    );
    return { message, recipients: yield* withDevices(candidates) };
  }).pipe(Effect.withSpan("listPushRecipientsForMessage"));

/**
 * Who `reactorUserId`'s `emoji` on a message notifies on a phone: its
 * author alone, by `shouldNotifyForReaction` with their settings read
 * now, while the reaction is still there and they are still an active
 * member in the channel with a device. `undefined` when nobody is.
 */
export const listPushRecipientsForReaction = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly reactorUserId: string;
  readonly emoji: string;
}): Effect.Effect<
  | {
      readonly message: PushMessage;
      readonly reactorUserId: string;
      readonly reactorName: string | null;
      readonly emoji: string;
      readonly recipient: PushRecipient;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const read = yield* readPushMessage(input, {
      reactorUserId: input.reactorUserId,
      emoji: input.emoji,
    });
    if (read === undefined || !read.reacted) {
      return undefined;
    }
    const { message } = read;
    const authorUserId = message.authorUserId;
    if (authorUserId === null || authorUserId === input.reactorUserId) {
      return undefined;
    }
    const [author] = yield* readCandidates(input, authorUserId);
    if (
      author === undefined ||
      !shouldNotifyForReaction({
        rule: ruleOf(author, read.nowMs),
        recipientUserId: author.userId,
        authorUserId,
        reactorUserId: input.reactorUserId,
        place: notifyPlaceOf(message, read.peopleKey, author.userId),
        isHistoryLine: false,
      })
    ) {
      return undefined;
    }
    const [recipient] = yield* withDevices([author]);
    if (recipient === undefined) {
      return undefined;
    }
    return {
      message,
      reactorUserId: input.reactorUserId,
      reactorName: read.reactorName,
      emoji: input.emoji,
      recipient,
    };
  }).pipe(Effect.withSpan("listPushRecipientsForReaction"));

/**
 * Who saved item `savedItemId`'s reminder notifies on a phone: its owner
 * alone, while the item is still theirs, `in_progress`, of this message,
 * and within reach (`savedItemReach`: an active member who may read the
 * channel now, the message not deleted nor past what it keeps), unless
 * their notifications are paused (`shouldNotifyForSavedReminder`), with a
 * device. `undefined` when nobody is. Like the other reads here it acts
 * for nobody, on ids the reminder sweep queued, and reads everything again.
 */
export const readPushRecipientForSavedReminder = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly savedItemId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly remindedAt: string;
}): Effect.Effect<
  | {
      readonly message: PushMessage;
      readonly place: NotifyPlace;
      readonly recipient: PushRecipient;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (
      ![input.workspaceId, input.savedItemId, input.channelId, input.messageId].every((id) =>
        uuidShape.test(id),
      ) ||
      input.userId.includes("\u0000") ||
      !isUtcInstantText(input.remindedAt)
    ) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const reach = savedItemReach({
      item: "item",
      message: "message",
      place: "place",
      kept: "kept_by",
      own: "own",
      member: "owner_now",
    });
    const [row] = yield* drizzle
      .execute<{
        readonly people_key: string | null;
        readonly show_message: boolean | null;
        readonly play_sound: boolean | null;
        readonly paused_until: string | null;
        readonly now_ms: number | string;
      }>(
        sql`select place.people_key, settings.show_message, settings.play_sound,
            settings.paused_until::text as paused_until,
            (extract(epoch from now()) * 1000)::float8 as now_ms
          from ${savedItems} as item
          ${reach.joins}
          left join ${notificationSettings} as settings on settings.user_id = item.user_id
          where item.id = ${input.savedItemId}::uuid
            and item.workspace_id = ${input.workspaceId}::uuid
            and item.user_id = ${input.userId}
            and item.channel_id = ${input.channelId}::uuid
            and item.message_id = ${input.messageId}::uuid
            and item.status = 'in_progress'
            and item.remind_at is not null
            and item.remind_at <= now()
            and item.reminded_at = ${input.remindedAt}::timestamptz
            and ${reach.readable}`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    const pausedUntil = row.paused_until === null ? null : new Date(row.paused_until).toISOString();
    if (
      !shouldNotifyForSavedReminder({
        paused: isNotificationsPaused(pausedUntil, Number(row.now_ms)),
      })
    ) {
      return undefined;
    }
    const read = yield* readPushMessage(input, undefined, true);
    if (read === undefined) {
      return undefined;
    }
    const devices = (yield* readDevices([input.userId], null)).get(input.userId) ?? [];
    if (devices.length === 0) {
      return undefined;
    }
    const badges = yield* readBadgesIfQuick([input.userId]);
    return {
      message: read.message,
      place: notifyPlaceOf(read.message, row.people_key, input.userId),
      recipient: {
        userId: input.userId,
        mentionsRecipient: false,
        showMessage: row.show_message ?? defaultNotificationSettings.showMessage,
        playSound: row.play_sound ?? defaultNotificationSettings.playSound,
        badgeCount: badges.get(input.userId) ?? null,
        devices,
      },
    };
  }).pipe(Effect.withSpan("readPushRecipientForSavedReminder"));

/**
 * Whether `userId` has a device with a live session: a read with no phone
 * to tell queues no badge job. One probe of `push_devices_user_id_last_seen_at_idx`.
 */
export const hasPushDevice = (userId: string): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ id: pushDevices.id })
      .from(pushDevices)
      .innerJoin(
        sessions,
        and(
          eq(sessions.id, pushDevices.sessionId),
          eq(sessions.userId, pushDevices.userId),
          gt(sessions.expiresAt, sql`now()`),
        ),
      )
      .where(eq(pushDevices.userId, userId))
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return row !== undefined;
  }).pipe(Effect.withSpan("hasPushDevice"));

/**
 * What a badge-only push for `userId` reads after a read elsewhere: their
 * app badge now and their devices (each with the badge last sent to it),
 * or `undefined` with no device, which costs no count. Like the reads of
 * recipients it acts for nobody: the id is one the server's own routes
 * queued after the person's own read.
 */
export const readPushBadge = (
  userId: string,
): Effect.Effect<
  { readonly badgeCount: number; readonly devices: ReadonlyArray<PushDeviceTarget> } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const devices = (yield* readDevices([userId], null)).get(userId) ?? [];
    if (devices.length === 0) {
      return undefined;
    }
    const counts = yield* listBadgeCounts([userId]);
    return { badgeCount: counts.get(userId) ?? 0, devices };
  }).pipe(Effect.withSpan("readPushBadge"));

/**
 * The app badge of `userId` for the phone of their session `sessionId`,
 * which shows it while the app is open (`GET /api/push/badge`): noted as
 * that session's devices' sent badge too, so a later badge-only push is
 * compared with what the phone shows, never with an older push's count.
 */
export const readShownBadge = (input: {
  readonly userId: string;
  readonly sessionId: string;
}): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const badge = (yield* listBadgeCounts([input.userId])).get(input.userId) ?? 0;
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(pushDevices)
      .set({ sentBadge: badge })
      .where(and(eq(pushDevices.userId, input.userId), eq(pushDevices.sessionId, input.sessionId)))
      .pipe(Effect.mapError(toDatabaseError));
    return badge;
  }).pipe(Effect.withSpan("readShownBadge"));

/**
 * Notes the badge each device was just sent, in one statement, so a later
 * badge-only push to it is skipped while the count is the same. A device
 * deleted meanwhile is skipped.
 */
export const recordSentBadges = (
  sent: ReadonlyArray<{ readonly deviceId: string; readonly badge: number }>,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (sent.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    const ids = sql.join(
      sent.map(({ deviceId }) => sql`${deviceId}`),
      sql`, `,
    );
    const badges = sql.join(
      sent.map(({ badge }) => sql`${badge}`),
      sql`, `,
    );
    yield* drizzle
      .execute(
        sql`update ${pushDevices} set sent_badge = sent.badge
          from unnest(array[${ids}]::uuid[], array[${badges}]::int[]) as sent(id, badge)
          where ${pushDevices.id} = sent.id`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("recordSentBadges"));

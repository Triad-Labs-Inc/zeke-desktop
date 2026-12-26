import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, inTransaction } from "./Database.ts";
import {
  type ChannelAccess,
  ChannelArchived,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import {
  checkConversationPerson,
  type ConversationPersonGone,
  insertMessage,
  readMessage,
  type SentMessage,
} from "./messages.ts";
import { readLatestSequence } from "./messageRows.ts";
import type { DocSharedEvent } from "./schema.ts";
import { type NotAWorkspaceMember, splitPeopleKey, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Posts the card of a doc its author just shared, as a `doc-shared` entry
 * of the channel `access` names: the channel itself, or the one-to-one
 * with the person it was shared with. The server calls it after the share
 * committed, and only for a new entry, never for a changed role.
 *
 * It takes the channel's lock and next sequence as a send does
 * (`sendMessage`), with the same refusals: someone not in the channel, an
 * archived channel, a one-to-one whose other person left. Unlike a send
 * it writes no mention, file, link preview or Slack job: a card stays in
 * Zeke. Its `client_message_id` is one the server made, as a history
 * line's is.
 */
export const postDocCard = (
  access: ChannelAccess,
  event: DocSharedEvent,
): Effect.Effect<
  SentMessage,
  | NotAWorkspaceMember
  | NoChannelAccess
  | ChannelArchived
  | WorkspaceRoleNotAllowed
  | ConversationPersonGone
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (channel.isArchived) {
          return yield* new ChannelArchived();
        }
        if (!canPostInChannel({ isInChannel: actor.isInChannel, isArchived: channel.isArchived })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const conversationKey =
          channel.peopleKey === null ? null : splitPeopleKey(channel.peopleKey);
        if (conversationKey !== null) {
          yield* checkConversationPerson(tx, access, conversationKey);
        }
        const sequence = (yield* readLatestSequence(tx, access)) + 1;
        const inserted = yield* insertMessage(tx, access, {
          sequence,
          clientMessageId: crypto.randomUUID(),
          text: "",
          parentMessageId: null,
          alsoInChannel: false,
          mentions: null,
          fileCount: 0,
          authorUserId: actor.userId,
          slackAuthorId: null,
          onlineUserIds: [],
          linkPreviews: null,
          docShared: event,
        });
        const sent: SentMessage = {
          message: yield* readMessage(tx, access, inserted.messageId),
          inserted: true,
          latestSequence: sequence,
          latestPosition: inserted.position,
          conversationPeopleIds: conversationKey?.userIds ?? null,
          mentionRows: null,
          draftEnded: false,
        };
        return sent;
      }),
    );
  }).pipe(Effect.withSpan("postDocCard"));

import { writtenSlackNamesOf } from "@zeke/shared/mentionClaims";
import type { DocKind } from "@zeke/shared/docRules";
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { type DatabaseError, Database, drizzleOf, toDatabaseError } from "./Database.ts";
import { type ChannelAccess, findChannelAccesses } from "./channels.ts";
import { docKindCondition } from "./docReads.ts";
import { type DocAccess, findDocAccesses } from "./docs.ts";
import {
  type MessageAuthorDetails,
  type SlackAuthorDetails,
  slackMentionPeopleOf,
  slackNamesOfRow,
} from "./messageRowParts.ts";
import { channelCutoffOf } from "./messageRetention.ts";
import { liveKeptMessage } from "./pinRows.ts";
import { channels, docBlocks, docs, messages, workspaces } from "./schema.ts";
import {
  exactTime,
  messageAuthorColumns,
  messageAuthorJoin,
  messageAuthorOf,
  type MessageAuthorRow,
} from "./threadRowParts.ts";
import { type NotAWorkspaceMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * What a whiteboard's cards show. A board stores only which doc or message
 * a card points at, chosen by anyone who may edit the board, so every
 * target is checked here for the person who looks ({@link findDocAccesses},
 * {@link findChannelAccesses}), never for the one who placed it. A target
 * they may not see, one that is gone, a message past what its channel
 * keeps, and an id that never named anything all answer `null`, and
 * nothing tells those apart.
 */

/** Where a card points; ids as the request gave them. */
export type WhiteboardCardQuery =
  | { readonly kind: "doc" | "slides"; readonly docId: string }
  | {
      readonly kind: "sheets";
      readonly docId: string;
      /** The sheet to preview: the id of its block. */
      readonly sheetId?: string | undefined;
    }
  | { readonly kind: "message"; readonly channelId: string; readonly messageId: string };

export interface WhiteboardDocCardDetails {
  readonly kind: Exclude<DocKind, "whiteboard">;
  readonly docId: string;
  readonly title: string;
  readonly editedAt: Date;
  /** The start of its text, from its readable copy; empty with none, `null` for a deck. */
  readonly preview: string | null;
}

export interface WhiteboardMessageCardDetails {
  readonly kind: "message";
  readonly channelId: string;
  readonly channelKind: "channel" | "conversation";
  /** `null` for a conversation. */
  readonly channelName: string | null;
  readonly messageId: string;
  readonly parentMessageId: string | null;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly fileCount: number;
  readonly createdAt: Date;
  readonly editedAt: Date | null;
}

export type WhiteboardCardDetails = WhiteboardDocCardDetails | WhiteboardMessageCardDetails;

/** The most characters of a doc's text a card carries. */
export const whiteboardCardPreviewMaxLength = 800;

/** The most characters of a message's text a card carries. */
export const whiteboardCardExcerptMaxLength = 1_000;

/** A block id Postgres can be asked for; any other names no sheet, so the whole workbook is previewed. */
const blockIdShape = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The most blocks read for a preview: empty ones are skipped, and short ones are common. */
const previewMaxBlocks = 24;

const previewLength = sql.raw(String(whiteboardCardPreviewMaxLength));
const excerptLength = sql.raw(String(whiteboardCardExcerptMaxLength));

type Placed<A> = A & {
  /** Its place among the cards asked for. */
  readonly index: number;
};

const requestedRows = (rows: Array<SQL>) => sql.join(rows, sql`, `);

interface DocCardRow {
  readonly index: number;
  readonly title: string;
  readonly edited_at: string;
  readonly preview: string | null;
}

/**
 * Kinds whose text a card may show. Not a deck's: its readable copy ends
 * each slide with the speaker notes, which are not for whoever sees the
 * board.
 */
const previewedKinds: ReadonlyArray<DocKind> = ["doc", "sheets"];

/** The blocks a doc card shows of those `condition` keeps, for {@link docCardsStatement}. */
const shownBlocks = (condition: SQL) => sql`
      select left(${docBlocks.text}, ${previewLength}) as text, ${docBlocks.position} as position
      from ${docBlocks}
      where ${docKindCondition(previewedKinds)}
        and ${docBlocks.workspaceId} = requested.workspace_id
        and ${docBlocks.docId} = requested.doc_id
        and ${condition}
        and ${docBlocks.text} <> ''`;

/**
 * The docs' cards in one statement. Each doc's title and text come from its
 * own rows, by the ids in the access. The blocks of a whole doc and of one
 * sheet are read apart, since one condition for both (`block_id is null or
 * ...`) would read every block to find the sheet's. Exported for its plan
 * test only.
 */
export const docCardsStatement = (
  cards: ReadonlyArray<Placed<{ readonly access: DocAccess; readonly blockId: string | null }>>,
) => sql`
  select requested.index, ${docs.title} as title, ${exactTime(docs.editedAt)} as edited_at,
    left(preview.text, ${previewLength}) as preview
  from (values ${requestedRows(
    cards.map(
      ({ index, access, blockId }) =>
        sql`(${index}::int, ${access.workspaceId}::uuid, ${access.docId}::uuid, ${blockId}::text)`,
    ),
  )}) as requested(index, workspace_id, doc_id, block_id)
  join ${docs} on ${docs.id} = requested.doc_id and ${docs.workspaceId} = requested.workspace_id
  left join lateral (
    select string_agg(shown.text, E'\n' order by shown.position) as text
    from (
      (${shownBlocks(sql`requested.block_id is null`)}
        order by ${docBlocks.position}
        limit ${sql.raw(String(previewMaxBlocks))})
      union all
      ${shownBlocks(sql`${docBlocks.blockId} = requested.block_id`)}
    ) as shown
  ) as preview on true`;

interface MessageCardRow extends MessageAuthorRow {
  readonly index: number;
  readonly channel_name: string | null;
  readonly message_id: string;
  readonly parent_message_id: string | null;
  readonly excerpt: string;
  readonly excerpt_cut: boolean;
  readonly slack_mention_people: unknown;
  readonly file_count: number;
  readonly edited_at: string | null;
}

/**
 * The messages' cards in one statement: only a person's message (never a
 * history line, nor a doc card, which names a doc the reader may not have),
 * of the channel the access is for, not deleted, and kept by the channel's
 * "Keep messages" now. Exported for its plan test only.
 */
export const messageCardsStatement = (
  workspaceId: string,
  cards: ReadonlyArray<Placed<{ readonly access: ChannelAccess; readonly messageId: string }>>,
) => sql`
  select requested.index, place.name as channel_name,
    message.id as message_id, message.parent_message_id,
    ${messageAuthorColumns(sql`message`)},
    left(message.text, ${excerptLength}) as excerpt,
    char_length(message.text) > ${excerptLength} as excerpt_cut,
    ${slackMentionPeopleOf(sql`message.mentions`, workspaceId)} as slack_mention_people,
    message.file_count, ${exactTime(sql`message.edited_at`)} as edited_at
  from (values ${requestedRows(
    cards.map(
      ({ index, access, messageId }) =>
        sql`(${index}::int, ${access.channelId}::uuid, ${messageId}::uuid)`,
    ),
  )}) as requested(index, channel_id, message_id)
  join ${messages} as message
    on message.id = requested.message_id and message.channel_id = requested.channel_id
      and message.workspace_id = ${workspaceId}::uuid
  join ${channels} as place
    on place.id = message.channel_id and place.workspace_id = message.workspace_id
  join ${workspaces} as kept on kept.id = message.workspace_id
  ${messageAuthorJoin(sql`message`)}
  where message.kind = 'text'
    and ${liveKeptMessage(
      sql`message`,
      channelCutoffOf(sql`place.message_retention`, sql`kept.message_retention`),
    )}`;

/**
 * What each card of `cards` shows `member`, in their order; `null` for one
 * they may not see or that names nothing (see the top of this file). Four
 * queries at most, however many cards.
 */
export const readWhiteboardCards = (
  member: WorkspaceMember,
  cards: ReadonlyArray<WhiteboardCardQuery>,
): Effect.Effect<
  ReadonlyArray<WhiteboardCardDetails | null>,
  NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const docAccesses = yield* findDocAccesses(
      member,
      cards.flatMap((card) => (card.kind === "message" ? [] : [card.docId])),
    );
    const channelAccesses = yield* findChannelAccesses(
      member,
      cards.flatMap((card) => (card.kind === "message" ? [card.channelId] : [])),
    );
    const docCards: Array<
      Placed<{
        readonly kind: WhiteboardDocCardDetails["kind"];
        readonly access: DocAccess;
        readonly blockId: string | null;
      }>
    > = [];
    const messageCards: Array<
      Placed<{ readonly access: ChannelAccess; readonly messageId: string }>
    > = [];
    cards.forEach((card, index) => {
      if (card.kind === "message") {
        const access = channelAccesses.get(card.channelId.toLowerCase());
        if (access !== undefined && uuidShape.test(card.messageId)) {
          messageCards.push({ index, access, messageId: card.messageId });
        }
        return;
      }
      const access = docAccesses.get(card.docId.toLowerCase());
      // A card says which kind it shows: a doc of another is not what it points at.
      if (access !== undefined && access.docKind === card.kind) {
        docCards.push({
          index,
          kind: card.kind,
          access,
          blockId:
            card.kind === "sheets" && card.sheetId !== undefined && blockIdShape.test(card.sheetId)
              ? card.sheetId
              : null,
        });
      }
    });

    const drizzle = drizzleOf(yield* Database);
    const answers: Array<WhiteboardCardDetails | null> = cards.map(() => null);
    if (docCards.length > 0) {
      const asked = new Map(docCards.map((card) => [card.index, card]));
      const rows = yield* drizzle
        .execute<DocCardRow>(docCardsStatement(docCards), "objects")
        .pipe(Effect.mapError(toDatabaseError));
      for (const row of rows) {
        const card = asked.get(row.index);
        if (card === undefined) continue;
        answers[row.index] = {
          kind: card.kind,
          docId: card.access.docId,
          title: row.title,
          editedAt: new Date(row.edited_at),
          preview: previewedKinds.includes(card.kind) ? (row.preview ?? "") : null,
        };
      }
    }
    if (messageCards.length > 0) {
      const asked = new Map(messageCards.map((card) => [card.index, card]));
      const rows = yield* drizzle
        .execute<MessageCardRow>(messageCardsStatement(member.workspaceId, messageCards), "objects")
        .pipe(Effect.mapError(toDatabaseError));
      for (const row of rows) {
        const card = asked.get(row.index);
        if (card === undefined) continue;
        const { author, slackAuthor, createdAt } = messageAuthorOf(row);
        answers[row.index] = {
          kind: "message",
          channelId: card.access.channelId,
          channelKind: card.access.kind,
          channelName: row.channel_name,
          messageId: row.message_id,
          parentMessageId: row.parent_message_id,
          author,
          slackAuthor,
          excerpt: writtenSlackNamesOf(row.excerpt, slackNamesOfRow(row.slack_mention_people)),
          excerptCut: row.excerpt_cut,
          fileCount: row.file_count,
          createdAt,
          editedAt: row.edited_at === null ? null : new Date(row.edited_at),
        };
      }
    }
    return answers;
  }).pipe(Effect.withSpan("readWhiteboardCards"));

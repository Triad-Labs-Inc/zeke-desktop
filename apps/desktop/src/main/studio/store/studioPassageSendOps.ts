import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import { Schema } from "effect";
import type { DatabaseSync } from "node:sqlite";
import { decodeSafe } from "./studioRows.ts";

/** The passages of replies the person sent to a channel or direct message, once they arrived. */

const decodeRow = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    chat_id: Schema.String,
    source_message_id: Schema.String,
    place_kind: Schema.Literals(["channel", "dm"]),
    place_name: Schema.String,
    channel_id: Schema.String,
    message_id: Schema.String,
    sent_at: Schema.String,
  }),
);

export const makePassageSendOps = ({
  db,
  dbPath,
  runOp,
}: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  // A try that is made again after its answer was lost is the same message.
  const insertStmt = db.prepare(`
    INSERT INTO passage_sends
      (id, chat_id, source_message_id, place_kind, place_name, channel_id, message_id, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO NOTHING`);
  const listStmt = db.prepare(
    "SELECT * FROM passage_sends WHERE chat_id = ? ORDER BY sent_at ASC, rowid ASC",
  );

  return {
    recordPassageSend: (send: StudioPassageSend): void =>
      runOp("record_passage_send", () => {
        insertStmt.run(
          send.id,
          send.chatId,
          send.sourceMessageId,
          send.place.kind,
          send.place.name,
          send.place.channelId,
          send.messageId,
          send.sentAt,
        );
      }),

    /** All of a thread's, oldest first. */
    listPassageSends: (chatId: string): ReadonlyArray<StudioPassageSend> =>
      runOp("list_passage_sends", () =>
        listStmt.all(chatId).map((row) => {
          const columns = decodeSafe(dbPath, "corrupt_passage_send_row", decodeRow, row);
          return {
            id: columns.id,
            chatId: columns.chat_id,
            sourceMessageId: columns.source_message_id,
            place: {
              kind: columns.place_kind,
              name: columns.place_name,
              channelId: columns.channel_id,
            },
            messageId: columns.message_id,
            sentAt: columns.sent_at,
          };
        }),
      ),
  };
};

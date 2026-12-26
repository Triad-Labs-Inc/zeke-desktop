import { MessageFile } from "@zeke/shared";
import { Option, Schema } from "effect";
import type { Row } from "./cacheSql.ts";
import { unsentDraftsLayoutVersion } from "./cacheMigrations.ts";
import { type UnsentMessage, unsentProblems } from "./unsentMessages.ts";

const FilesColumn = Schema.fromJsonString(Schema.Array(MessageFile));
const decodeFiles = Schema.decodeUnknownOption(FilesColumn);
const encodeFiles = Schema.encodeSync(FilesColumn);

/**
 * The send queue's rows (`unsent_messages`) of a cache file, read from any
 * layout from 2 up: for `cacheDatabase.ts`, which reads the queue of the
 * account's open file, and of a file it only reads (`readCarriedFrom`), and
 * for `draftKeeper.ts`, which keeps the messages that file did not take.
 */

/** A queued message as its row, by column: what {@link toUnsentMessages} reads back. */
export const toUnsentRow = (message: UnsentMessage) => ({
  client_message_id: message.clientMessageId,
  workspace_id: message.workspaceId,
  channel_id: message.channelId,
  text: message.text,
  status: message.status,
  problem: message.problem,
  workspace_name: message.workspaceName,
  channel_name: message.channelName,
  parent_message_id: message.reply?.parentMessageId ?? null,
  parent_excerpt: message.reply?.parentExcerpt ?? "",
  parent_excerpt_cut: message.reply?.parentExcerptCut === true ? 1 : 0,
  also_in_channel: message.reply?.alsoInChannel === true ? 1 : 0,
  files:
    message.files === undefined || message.files.length === 0 ? null : encodeFiles(message.files),
  draft_id: message.draftId ?? null,
});

/**
 * The query that reads the queue of a file of layout `version` (2 or
 * more), in the order written. Layout 2 has no names; they read as empty.
 * Before layout 5 no message is a reply; before layout 12 none carries a
 * file; before layout {@link unsentDraftsLayoutVersion} none names a draft.
 */
export const unsentQueueQueryFor = (version: number) => {
  const names =
    version < 3 ? "'' AS workspace_name, '' AS channel_name" : "workspace_name, channel_name";
  const reply =
    version < 5
      ? "NULL AS parent_message_id, '' AS parent_excerpt, 0 AS parent_excerpt_cut, 0 AS also_in_channel"
      : "parent_message_id, parent_excerpt, parent_excerpt_cut, also_in_channel";
  const files = version < 12 ? "NULL AS files" : "files";
  const draft = version < unsentDraftsLayoutVersion ? "NULL AS draft_id" : "draft_id";
  return `SELECT client_message_id, workspace_id, channel_id, text, status, problem, ${names},
      ${reply}, ${files}, ${draft}
    FROM unsent_messages ORDER BY position`;
};

/**
 * A queued message's thread from its row: `null` for a message of the
 * channel, or for a row whose thread is not as this app writes it.
 */
const unsentReplyOf = (row: Row): UnsentMessage["reply"] => {
  const parentMessageId = row["parent_message_id"];
  const parentExcerpt = row["parent_excerpt"];
  const parentExcerptCut = row["parent_excerpt_cut"];
  const alsoInChannel = row["also_in_channel"];
  return typeof parentMessageId === "string" &&
    typeof parentExcerpt === "string" &&
    (parentExcerptCut === 0 || parentExcerptCut === 1) &&
    (alsoInChannel === 0 || alsoInChannel === 1)
    ? {
        parentMessageId,
        parentExcerpt,
        parentExcerptCut: parentExcerptCut === 1,
        alsoInChannel: alsoInChannel === 1,
      }
    : null;
};

/**
 * A queued message's files from its row: none for NULL, `undefined` for a
 * column that is not as this app writes it.
 */
const unsentFilesOf = (row: Row): ReadonlyArray<MessageFile> | undefined => {
  const column = row["files"];
  if (column === null || column === undefined) {
    return [];
  }
  return typeof column === "string" ? Option.getOrUndefined(decodeFiles(column)) : undefined;
};

/**
 * Rows of the queue as unsent messages of `accountId`. A row that is not
 * as this app writes it (changed by another hand) is left out rather than
 * making the whole file unusable: it could not be sent anyway, and every
 * other row is a message only this computer has. Names no value, so none
 * can reach a log.
 */
export const toUnsentMessages = (
  rows: ReadonlyArray<Row>,
  accountId: string,
): ReadonlyArray<UnsentMessage> =>
  rows.flatMap((row): ReadonlyArray<UnsentMessage> => {
    const clientMessageId = row["client_message_id"];
    const workspaceId = row["workspace_id"];
    const channelId = row["channel_id"];
    const text = row["text"];
    const status = row["status"];
    const problem = row["problem"];
    const workspaceName = row["workspace_name"];
    const channelName = row["channel_name"];
    const reply = unsentReplyOf(row);
    const files = unsentFilesOf(row);
    const draftId = row["draft_id"];
    if (
      typeof clientMessageId !== "string" ||
      typeof workspaceId !== "string" ||
      typeof channelId !== "string" ||
      typeof text !== "string" ||
      (status !== "waiting" && status !== "not-sent") ||
      // A reply whose thread does not read back could go out as a message of the channel.
      (row["parent_message_id"] !== null && reply === null) ||
      // Files that do not read back would send as a message without them.
      files === undefined
    ) {
      return [];
    }
    const knownProblem = unsentProblems.find((candidate) => candidate === problem) ?? null;
    return [
      {
        accountId,
        workspaceId,
        channelId,
        clientMessageId,
        text,
        status,
        // A refused message always says why; one whose reason is not
        // known reads as "not done".
        problem: status === "not-sent" ? (knownProblem ?? "not-done") : null,
        workspaceName: typeof workspaceName === "string" ? workspaceName : "",
        channelName: typeof channelName === "string" ? channelName : "",
        reply,
        ...(files.length === 0 ? {} : { files }),
        ...(typeof draftId === "string" ? { draftId } : {}),
      },
    ];
  });

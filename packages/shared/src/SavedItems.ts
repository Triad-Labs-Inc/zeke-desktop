import { DateTime, Schema } from "effect";
import { DocSharedCard, MessageAuthor, MessageId, messagePath, SlackAuthor } from "./Messages.ts";
import { savedItemsMaxLimit, savedItemStatuses } from "./savedItemRules.ts";
import { placeFields } from "./Threads.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * "Save for later" with optional reminders (`savedItemRules.ts` holds the
 * statuses, limits and reminder rules, without Effect).
 *
 * A saved item is one person's: one per message they saved, in a status
 * (`in_progress`, `archived`, `completed`), with an optional reminder. Only
 * they list it, count it, change it and hear of it (`SavedItemsChanged`, on
 * their own connections only). A message they can no longer read (they
 * left a private channel, it was deleted, or it is past what its channel
 * keeps) drops out of every list and count, and its reminder never fires.
 *
 * A reminder fires once, by Postgres' clock, while the item is
 * `in_progress`: the person's apps hear `SavedItemsChanged` with
 * `remindedItemId`, and their phones get a push unless their notifications
 * are paused. Setting a new reminder (or clearing it) lets it fire again.
 */

const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A saved item's status (`savedItemStatuses`). */
export const SavedItemStatus = Schema.Literals(savedItemStatuses);

export type SavedItemStatus = typeof SavedItemStatus.Type;

/** A saved item's id. */
export const SavedItemId = Schema.String.check(Schema.isUUID());

export type SavedItemId = typeof SavedItemId.Type;

/**
 * `GET` a page of the person's saved items ({@link SavedItemsList}):
 * `status` is `in_progress` by default; `remindersOnly=1` keeps only the
 * items with a reminder; `limit` is 1 to {@link savedItemsMaxLimit};
 * `cursor` the `nextCursor` of the page before. Anything else in the
 * query, or a name twice, is a 400.
 */
export const workspaceSavedItemsPath = (
  workspaceId: string,
  options: {
    readonly status?: SavedItemStatus;
    readonly remindersOnly?: boolean;
    readonly limit?: number;
    readonly cursor?: string;
  } = {},
) => {
  const query = new URLSearchParams();
  if (options.status !== undefined && options.status !== "in_progress") {
    query.set("status", options.status);
  }
  if (options.remindersOnly === true) {
    query.set("remindersOnly", "1");
  }
  if (options.limit !== undefined) {
    query.set("limit", String(options.limit));
  }
  if (options.cursor !== undefined) {
    query.set("cursor", options.cursor);
  }
  const text = query.toString();
  const path = `${workspacePath(workspaceId)}/saved`;
  return text === "" ? path : `${path}?${text}`;
};

/** `GET` how many of the person's saved items are due ({@link SavedItemsDueCount}). */
export const savedItemsDueCountPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/saved/due-count`;

/**
 * `PATCH` with {@link UpdateSavedItemRequest} changes one saved item and
 * answers it ({@link SavedItem}); `DELETE` removes it and answers
 * {@link SavedItemsDueCount}. An item that is not the person's, or whose
 * message they can no longer read, is the one 404 `SavedItemNotFound`.
 */
export const savedItemPath = (workspaceId: string, savedItemId: string) =>
  `${workspacePath(workspaceId)}/saved/${encodeURIComponent(savedItemId)}`;

/**
 * `PUT` with {@link SaveMessageRequest} saves the message for later (or
 * saves it again: back to `in_progress`, with the reminder sent) and
 * answers its {@link SavedItem}; `DELETE` unsaves it and answers
 * {@link SavedItemsDueCount}. Whoever can read the channel may, someone who
 * only views a public channel too. A message that is not a message of this
 * channel, deleted, or past what it keeps is the one 404 `MessageNotFound`.
 */
export const messageSavePath = (workspaceId: string, channelId: string, messageId: string) =>
  `${messagePath(workspaceId, channelId, messageId)}/save`;

/**
 * A saved message as the person's list shows it: the item (`status`, its
 * reminder `remindAt` and when it fired, `remindedAt`; `isDue` once
 * `remindAt` has passed by Postgres' clock, for an item `in_progress`), where
 * the message is (`placeFields`, as the Threads view has it), and the
 * message: its thread's parent for a reply, its text with each person only
 * in Slack it names written by name, its author as `Message` names one,
 * when it was written, its replies and files, and its doc card for a card
 * (`docShared`, else `null`).
 */
export const SavedItem = Schema.TaggedStruct("SavedItem", {
  id: SavedItemId,
  workspaceId: Schema.String,
  messageId: MessageId,
  status: SavedItemStatus,
  remindAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  remindedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  isDue: Schema.Boolean,
  savedAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  ...placeFields,
  parentMessageId: Schema.NullOr(MessageId),
  sequence: Sequence,
  text: Schema.String,
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  messageCreatedAt: Schema.DateTimeUtcFromString,
  replyCount: Count,
  fileCount: Count,
  docShared: Schema.NullOr(DocSharedCard),
});

export type SavedItem = typeof SavedItem.Type;

/**
 * How many of the person's saved items there are by status, and how many
 * `in_progress` ones are due, whatever the page or filter asked.
 */
export const SavedItemCounts = Schema.Struct({
  inProgress: Count,
  archived: Count,
  completed: Count,
  due: Count,
});

export type SavedItemCounts = typeof SavedItemCounts.Type;

/**
 * A page of the person's saved items of one status. `in_progress` is in
 * the order the list shows them: due reminders first (the oldest first),
 * then upcoming ones (the soonest first), then the rest, most recently
 * changed first; every other status most recently changed first.
 * `nextCursor` is where the next page starts, `null` on the last: hand it
 * back unchanged.
 */
export const SavedItemsList = Schema.TaggedStruct("SavedItemsList", {
  items: Schema.Array(SavedItem).check(Schema.isMaxLength(savedItemsMaxLimit)),
  counts: SavedItemCounts,
  nextCursor: Schema.NullOr(Schema.String),
});

export type SavedItemsList = typeof SavedItemsList.Type;

/** How many `in_progress` saved items are due, and how many there are, for a badge. */
export const SavedItemsDueCount = Schema.TaggedStruct("SavedItemsDueCount", {
  dueCount: Count,
  inProgressCount: Count,
});

export type SavedItemsDueCount = typeof SavedItemsDueCount.Type;

/**
 * Whether a date-time's year is 1 through 9999: the years Postgres can
 * store, and the ones an ISO 8601 string writes with four digits.
 */
const hasStorableYear = (dateTime: DateTime.Utc) => {
  const year = DateTime.getPartUtc(dateTime, "year");
  return year >= 1 && year <= 9999;
};

/**
 * A reminder instant in a request, as an ISO 8601 string. A year Postgres
 * cannot store ({@link hasStorableYear}) is refused here so the server
 * answers 400 rather than failing to cast it in Postgres.
 */
export const SavedReminderAt = Schema.DateTimeUtcFromString.check(
  Schema.makeFilter((dateTime: DateTime.Utc) =>
    hasStorableYear(dateTime) ? undefined : "The year must be 1 through 9999.",
  ),
);

/**
 * The JSON body of `PUT …/save`: the reminder (`savedReminderProblemOf`'s
 * rules, by the server's clock), or none. Other fields are ignored.
 */
export const SaveMessageRequest = Schema.Struct({
  remindAt: Schema.optionalKey(Schema.NullOr(SavedReminderAt)),
});

export type SaveMessageRequest = typeof SaveMessageRequest.Type;

/**
 * The JSON body of `PATCH …/saved/<id>`: a new status, a new reminder
 * (`null` clears it), or both; at least one. Other fields are ignored.
 */
export const UpdateSavedItemRequest = Schema.Struct({
  status: Schema.optionalKey(SavedItemStatus),
  remindAt: Schema.optionalKey(Schema.NullOr(SavedReminderAt)),
});

export type UpdateSavedItemRequest = typeof UpdateSavedItemRequest.Type;

/**
 * The saved item is not the person's, or its message is one they can no
 * longer read: one answer for every case. The server answers 404.
 */
export class SavedItemNotFound extends Schema.TaggedError<
  SavedItemNotFound,
  { readonly brand: unique symbol }
>()("SavedItemNotFound", { message: Schema.String }) {}

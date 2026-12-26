import { Schema } from "effect";
import { maxMentionedPeople } from "./mentionTokens.ts";
import { channelPath } from "./Channels.ts";
import { MessageCaption, MessageDraftId, MessageId } from "./Messages.ts";
import { messageTextProblem } from "./messageText.ts";
import { placeFields } from "./Threads.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * Drafts: what a person typed in a message box and has not sent, kept on
 * the server so it follows them between their devices. Only they ever read
 * one. There is one per person and box: a channel's or conversation's own,
 * or a thread's.
 *
 * A draft has an id, made by the device that typed its first characters
 * into an empty box. Every save names it, whichever device it comes from,
 * and so does the send ({@link SendMessageRequest}'s `draftId`). That id is
 * how a send stays final. The last save to arrive wins, but a sent or
 * deleted draft's id is over, in the transaction that sent or deleted it: a
 * save of it that arrives later, or even arrives first, keeps nothing, and
 * no clock is compared. The server remembers that for a month, and not past
 * the person leaving the workspace. An id belongs to the box it was begun in.
 *
 * Words typed into the emptied box are another draft with another id. The
 * server cannot tell that they came after: a late save of the draft before
 * would still take the box back from them, and its send then empty it. So
 * the order of one box is the app's to keep.
 *
 * An app must:
 *
 * - make a new id (a random uuid) when text first enters an empty box, and
 *   take over the server's id when it shows the server's draft in a box;
 * - send the requests of one box one at a time, in the order they were made,
 *   each once the one before is answered: saves, deletes and the message.
 *   Above all, a new draft is not saved before the send of the one before it
 *   is answered; until then it is kept on the device;
 * - never save again under an id it sent or deleted, or that the server
 *   answered {@link MessageDraftEnded} for: text put back into the box after
 *   a send that failed is a new draft;
 * - read the drafts ({@link workspaceDraftsPath}) before it saves any, each
 *   time it connects again. One the server had taken and no longer lists is
 *   gone here too, unless the person changed it on this device since: then
 *   it is saved, and the answer says whether it is over.
 *
 * A server from before drafts answers these routes with a 404 that has no
 * tag, and ignores a send's `draftId`.
 */

/** `GET` every draft the person can still send in the workspace ({@link MessageDraftsList}). */
export const workspaceDraftsPath = (workspaceId: string) => `${workspacePath(workspaceId)}/drafts`;

/**
 * `DELETE` a draft, answered with {@link MessageDraftEnded}, also when there
 * was none: the id is over either way. It needs no access to the draft's
 * channel, which the person may have left.
 */
export const workspaceDraftPath = (workspaceId: string, draftId: string) =>
  `${workspaceDraftsPath(workspaceId)}/${encodeURIComponent(draftId)}`;

/**
 * `PUT` with {@link SaveMessageDraftRequest} saves a draft of a box in the
 * channel, in place of whatever draft that box had, and answers
 * {@link SaveMessageDraftResult}.
 */
export const channelDraftPath = (workspaceId: string, channelId: string, draftId: string) =>
  `${channelPath(workspaceId, channelId)}/drafts/${encodeURIComponent(draftId)}`;

/** The most characters of a picked person's id or name. */
const pickedTextMaxLength = 500;

const PickedText = Schema.NonEmptyString.check(Schema.isMaxLength(pickedTextMaxLength)).check(
  Schema.makeFilter((text: string) =>
    messageTextProblem(text) === "not-storable" ? "This text cannot be stored." : undefined,
  ),
);

/**
 * Someone picked from the mention picker in a draft, so the name written in
 * its text becomes a mention when it is sent. `slack` marks someone only in
 * Slack. The server keeps these as given, for their author alone, and never
 * acts on them: a send resolves its own mentions.
 */
export const DraftPickedPerson = Schema.Struct({
  userId: PickedText,
  name: PickedText,
  slack: Schema.optionalKey(Schema.Literal(true)),
});

export type DraftPickedPerson = typeof DraftPickedPerson.Type;

const PickedPeople = Schema.Array(DraftPickedPerson).check(Schema.isMaxLength(maxMentionedPeople));

/**
 * The JSON body of `PUT …/drafts/<draftId>`: the draft's text, as long as a
 * message at most; the thread it replies in, for a thread's box; and the
 * people picked in it, at most as many as a message may mention. A text
 * with nothing but whitespace deletes the draft. Other fields are ignored.
 */
export const SaveMessageDraftRequest = Schema.Struct({
  text: MessageCaption,
  parentMessageId: Schema.optionalKey(MessageId),
  picked: Schema.optionalKey(PickedPeople),
});

export type SaveMessageDraftRequest = typeof SaveMessageDraftRequest.Type;

/** The draft is kept, as of `updatedAt` by the server's clock. */
export const MessageDraftSaved = Schema.TaggedStruct("MessageDraftSaved", {
  draftId: MessageDraftId,
  updatedAt: Schema.DateTimeUtcFromString,
});

export type MessageDraftSaved = typeof MessageDraftSaved.Type;

/** The draft was sent or deleted, now or before: forget it, and never save under this id again. */
export const MessageDraftEnded = Schema.TaggedStruct("MessageDraftEnded", {
  draftId: MessageDraftId,
});

export type MessageDraftEnded = typeof MessageDraftEnded.Type;

/** What a save answers. Both are a success: after either, there is nothing to send again. */
export const SaveMessageDraftResult = Schema.Union([MessageDraftSaved, MessageDraftEnded]);

export type SaveMessageDraftResult = typeof SaveMessageDraftResult.Type;

/** One of the person's drafts, with where it is (`placeFields`, as the Threads view has it). */
export const MessageDraft = Schema.TaggedStruct("MessageDraft", {
  id: MessageDraftId,
  ...placeFields,
  /** The thread it replies in, or `null` for the channel's own box. */
  parentMessageId: Schema.NullOr(MessageId),
  text: Schema.String,
  picked: Schema.Array(DraftPickedPerson),
  updatedAt: Schema.DateTimeUtcFromString,
});

export type MessageDraft = typeof MessageDraft.Type;

/**
 * Every draft the person can still send in the workspace, last saved first.
 * It is always whole, so a draft an app saved before and does not find here
 * is gone: sent, deleted or replaced elsewhere, or in a place the person may
 * not write now.
 */
export const MessageDraftsList = Schema.TaggedStruct("MessageDraftsList", {
  drafts: Schema.Array(MessageDraft),
});

export type MessageDraftsList = typeof MessageDraftsList.Type;

/** The person has as many drafts as Zeke keeps (`maxMessageDrafts`). The server answers 409. */
export class MessageDraftLimitReached extends Schema.TaggedError<
  MessageDraftLimitReached,
  { readonly brand: unique symbol }
>()("MessageDraftLimitReached", { message: Schema.String }) {}

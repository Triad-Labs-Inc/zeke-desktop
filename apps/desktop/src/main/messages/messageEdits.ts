import {
  SlackAccountNeeded,
  SlackTextTooLong,
  ChannelArchived,
  ChannelNotFound,
  ConversationPersonGone,
  InvalidWorkspaceRequest,
  type MessageEditProblem,
  type MessageEditView,
  MessageNotFound,
  NotSignedIn,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { type ChannelKey, channelKeyText, isSameChannel } from "../channelKey.ts";
import {
  archivedChannelRefusal,
  slackBotPostOffRefusal,
  slackModeratorDeleteRefusals,
  slackPostedAsYouRefusal,
} from "@zeke/shared/workspacePermissions";
import { refusalSentence, slackAccountSentence } from "../serverRefusals.ts";
import {
  type DeleteMessageFailure,
  type EditMessageFailure,
  ServerUnreachable,
} from "../ServerApi.ts";

/**
 * The rules of editing the person's saved messages, as pure functions over
 * {@link MessageEdits}. `Messages.ts` keeps them in its state, runs these,
 * and sends the requests they return.
 *
 * - Editing needs the server: an edit is never queued on this computer to
 *   go later, as a new message is. With no connection it fails at once
 *   (`offline`), and the window offers Try again and Cancel. Only a saved
 *   message is edited: one still being sent, or "Not sent", is a queued
 *   message the person can still delete and write again.
 * - From the save until the server's answer, the main process owns the
 *   new text ({@link MessageEdit}); the window shows it with the edit's
 *   status (`MessageEditView`), and once saved the edit leaves and the
 *   message shows the server's copy, in one change.
 * - One request is out per message at a time ({@link startEdit}). A newer
 *   text saved meanwhile replaces the one shown at once and waits behind
 *   the request out; it goes when that answers, whatever the answer
 *   ({@link finishEdit}): it is newer, so it supersedes a failure as much
 *   as a success. Only a message gone ends the edit, waiting text and all.
 *   Cancel ({@link cancelEdit}) drops a failed edit, or the newer text
 *   still waiting; a request out cannot be called back, and its answer
 *   still shows.
 * - Each request carries an id of its own (`editId`), made here by the
 *   caller and kept with the edit: Try again ({@link retryEdit}) sends the
 *   failed request again with its id, and a newer text goes with a new
 *   one. The server tells the other apps about a same text again only
 *   when it comes with the id of the edit that saved it: a request tried
 *   again after a lost answer, whose notice may have been lost too.
 * - A failure is classified in one place ({@link classifyEditFailure}).
 */

/** One message's edit not saved yet. */
export interface MessageEdit {
  readonly key: ChannelKey;
  readonly messageId: string;
  /** The newest text the person saved: what the message is to say. */
  readonly text: string;
  readonly status: "saving" | "failed";
  /** Why it was not saved; `null` while `saving`. */
  readonly problem: MessageEditProblem | null;
  /** The server's sentence for that refusal, when it sent one (`MessageEditView.refusal`). */
  readonly refusal?: string;
  /**
   * The text of the request out, if one is: when it differs from `text`,
   * `text` waits behind it.
   */
  readonly out: string | undefined;
  /**
   * The id of the request of the text last sent: the one out, or the one
   * that failed, which Try again sends again with it.
   */
  readonly editId: string;
}

/** The edits not saved yet, by {@link editKeyOf}. */
export type MessageEdits = ReadonlyMap<string, MessageEdit>;

export const noEdits: MessageEdits = new Map();

/** The key of one message's edit; ids hold no space. */
export const editKeyOf = (key: ChannelKey, messageId: string) =>
  `${channelKeyText(key)} ${messageId}`;

/** A request to send: save `text` as the text of `messageId` in `key`. */
export interface EditRequest {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly text: string;
  /** The request's id: the same only when the same request is tried again. */
  readonly editId: string;
}

/** The request {@link MessageEdit} `edit` sends now, its `out`, with its `editId`. */
const requestOf = (edit: MessageEdit): EditRequest => ({
  key: edit.key,
  messageId: edit.messageId,
  text: edit.text,
  editId: edit.editId,
});

const withEdit = (edits: MessageEdits, edit: MessageEdit): MessageEdits =>
  new Map(edits).set(editKeyOf(edit.key, edit.messageId), edit);

const withoutEdit = (edits: MessageEdits, key: string): MessageEdits => {
  const next = new Map(edits);
  next.delete(key);
  return next;
};

/**
 * The person saved `text` as the text of `messageId`: the request to send
 * now, if none is out for it, with the id `newEditId`, and the edits after.
 * With one out, `text` waits behind it (see the top of this file).
 */
export const startEdit = (
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
  text: string,
  newEditId: string,
): readonly [EditRequest | undefined, MessageEdits] => {
  const known = edits.get(editKeyOf(key, messageId));
  if (known?.out !== undefined) {
    return [
      undefined,
      withEdit(edits, { ...withoutRefusal(known), text, status: "saving", problem: null }),
    ];
  }
  const edit: MessageEdit = {
    key,
    messageId,
    text,
    status: "saving",
    problem: null,
    out: text,
    editId: newEditId,
  };
  return [requestOf(edit), withEdit(edits, edit)];
};

/** What the server answered an edit, as far as the edit's state cares. */
export type EditOutcome =
  | { readonly kind: "saved" }
  | { readonly kind: "gone" }
  | {
      readonly kind: "failed";
      readonly problem: MessageEditProblem;
      /** The server's sentence for the refusal, when it sent one. */
      readonly refusal?: string;
    };

/**
 * An edit or a delete without the server's sentence of an earlier failure
 * (`refusal`), the one way both drop it.
 */
export const withoutRefusal = <Change extends { readonly refusal?: string }>({
  refusal: _refusal,
  ...change
}: Change): Omit<Change, "refusal"> => change;

/**
 * The answer to the request `sent` came: the edit ends when it was saved
 * and nothing newer waits, or when the message is gone; it shows the
 * failure otherwise; and a newer text waiting goes now, whatever the
 * answer (the request returned), with the id `newEditId`. Nothing for an
 * edit that is not out with that text (cancelled since).
 */
export const finishEdit = (
  edits: MessageEdits,
  sent: EditRequest,
  outcome: EditOutcome,
  newEditId: string,
): readonly [EditRequest | undefined, MessageEdits] => {
  const editKey = editKeyOf(sent.key, sent.messageId);
  const known = edits.get(editKey);
  if (known === undefined || known.out !== sent.text) {
    return [undefined, edits];
  }
  if (outcome.kind === "gone") {
    return [undefined, withoutEdit(edits, editKey)];
  }
  if (known.text !== sent.text) {
    const newer: MessageEdit = {
      ...withoutRefusal(known),
      status: "saving",
      problem: null,
      out: known.text,
      editId: newEditId,
    };
    return [requestOf(newer), withEdit(edits, newer)];
  }
  if (outcome.kind === "saved") {
    return [undefined, withoutEdit(edits, editKey)];
  }
  return [
    undefined,
    withEdit(edits, {
      ...withoutRefusal(known),
      status: "failed",
      problem: outcome.problem,
      ...(outcome.refusal === undefined ? {} : { refusal: outcome.refusal }),
      out: undefined,
    }),
  ];
};

/**
 * Try again: sends a failed edit's request again, its text with its id.
 * Nothing for an edit that is not failed.
 */
export const retryEdit = (
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
): readonly [EditRequest | undefined, MessageEdits] => {
  const known = edits.get(editKeyOf(key, messageId));
  if (known === undefined || known.status !== "failed") {
    return [undefined, edits];
  }
  const again: MessageEdit = {
    ...withoutRefusal(known),
    status: "saving",
    problem: null,
    out: known.text,
  };
  return [requestOf(again), withEdit(edits, again)];
};

/**
 * Cancel: drops a failed edit; for one being saved, drops only the newer
 * text waiting behind the request out (see the top of this file).
 */
export const cancelEdit = (
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
): MessageEdits => {
  const editKey = editKeyOf(key, messageId);
  const known = edits.get(editKey);
  if (known === undefined) {
    return edits;
  }
  if (known.out === undefined) {
    return withoutEdit(edits, editKey);
  }
  return known.text === known.out ? edits : withEdit(edits, { ...known, text: known.out });
};

/** Whether an edit's request is out in channel `key`. */
export const hasEditOut = (edits: MessageEdits, key: ChannelKey) =>
  [...edits.values()].some((edit) => edit.out !== undefined && isSameChannel(edit.key, key));

/**
 * The edits of the accounts `accountIds` only: an account that signed out
 * or was removed keeps none. The very same edits when it drops none.
 */
export const keepEditsOf = (edits: MessageEdits, accountIds: ReadonlySet<string>) => {
  const kept = [...edits].filter(([, edit]) => accountIds.has(edit.key.accountId));
  return kept.length === edits.size ? edits : new Map(kept);
};

/** The edits of channel `key`, as the window gets them. */
export const editsForView = (
  edits: MessageEdits,
  key: ChannelKey,
): ReadonlyArray<MessageEditView> =>
  [...edits.values()]
    .filter((edit) => isSameChannel(edit.key, key))
    .map((edit) => ({
      messageId: edit.messageId,
      text: edit.text,
      status: edit.status,
      problem: edit.problem,
      ...(edit.refusal === undefined ? {} : { refusal: edit.refusal }),
    }));

/**
 * What a failed edit means:
 *
 * - `failed`: the edit shows the problem, with Try again;
 * - `sign-in`: likewise (`sign-in`), and the token goes to `Accounts`;
 * - `gone`: the message is not a message of this channel (any more): the
 *   edit ends, and the changes are caught up;
 * - `place-gone`: the channel or the workspace is gone for the person: it
 *   is taken away as for a load, and the edit ends.
 */
export type EditFailureOutcome =
  | { readonly kind: "failed"; readonly problem: MessageEditProblem; readonly refusal?: string }
  | { readonly kind: "sign-in" }
  | { readonly kind: "gone" }
  | { readonly kind: "place-gone" };

/**
 * What a failed edit or delete of a saved message means, the same for
 * both: the checks they share. A failure neither route answers in its own
 * way (`RequestNotEncoded`, a bug in the app, and what the route never
 * answers) is `not-done`.
 */
export const classifyMessageChangeFailure = (
  failure: EditMessageFailure | DeleteMessageFailure,
):
  | {
      readonly kind: "failed";
      readonly problem: "offline" | "not-allowed" | "slack-account" | "not-done";
      /** The server's sentence for the refusal, when it sent one, shown as it is. */
      readonly refusal?: string;
    }
  | { readonly kind: "sign-in" }
  | { readonly kind: "gone" }
  | { readonly kind: "place-gone" } => {
  if (failure instanceof ServerUnreachable) {
    // `unavailable` is a 502, 503, 504 or 429: come back later, as for no
    // connection. An answer the app did not expect is not that.
    return failure.reason === "unexpected-answer"
      ? { kind: "failed", problem: "not-done" }
      : { kind: "failed", problem: "offline" };
  }
  if (failure instanceof NotSignedIn) {
    return { kind: "sign-in" };
  }
  if (failure instanceof MessageNotFound) {
    return { kind: "gone" };
  }
  // Their own Slack account is not connected in a channel synced with
  // Slack: the window says so in the server's words. The two refusals of
  // a change in Slack that the window's own words would get wrong carry
  // their own sentence (`shownRefusal`).
  if (failure instanceof SlackAccountNeeded) {
    const refusal = shownRefusal(slackAccountSentence(failure));
    return {
      kind: "failed",
      problem: "slack-account",
      ...(refusal === undefined ? {} : { refusal }),
    };
  }
  if (failure instanceof ChannelArchived) {
    return {
      kind: "failed",
      problem: "not-allowed",
      refusal: archivedChannelRefusal,
    };
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    const refusal = shownRefusal(refusalSentence(failure));
    return {
      kind: "failed",
      problem: "not-allowed",
      ...(refusal === undefined ? {} : { refusal }),
    };
  }
  if (failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound) {
    return { kind: "place-gone" };
  }
  return { kind: "failed", problem: "not-done" };
};

/**
 * The server's sentence for a refused edit or delete, when it is one the
 * window shows as it is: a message posted through Zeke Sync while it is
 * off (`slackBotPostOffRefusal`), one posted to Slack as its author whose
 * account is gone (`slackPostedAsYouRefusal`), or a moderator's delete in
 * a channel synced with Slack that Slack or Zeke could not do
 * (`slackModeratorDeleteRefusals`). Any other keeps the window's own
 * words, as before.
 */
const shownRefusal = (sentence: string | undefined) =>
  sentence === slackBotPostOffRefusal ||
  sentence === slackPostedAsYouRefusal ||
  moderatorDeleteSentences.has(sentence ?? "")
    ? sentence
    : undefined;

const moderatorDeleteSentences: ReadonlySet<string> = new Set(
  Object.values(slackModeratorDeleteRefusals),
);

/** {@link classifyMessageChangeFailure}, with the refusals only an edit gets. */
export const classifyEditFailure = (failure: EditMessageFailure): EditFailureOutcome => {
  if (failure instanceof ConversationPersonGone) {
    return { kind: "failed", problem: "person-left" };
  }
  if (failure instanceof InvalidWorkspaceRequest || failure instanceof SlackTextTooLong) {
    return { kind: "failed", problem: "invalid" };
  }
  return classifyMessageChangeFailure(failure);
};

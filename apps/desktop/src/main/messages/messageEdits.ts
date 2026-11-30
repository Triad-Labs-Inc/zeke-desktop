import {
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
import { type EditMessageFailure, ServerUnreachable } from "../ServerApi.ts";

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
  /**
   * The text of the request out, if one is: when it differs from `text`,
   * `text` waits behind it.
   */
  readonly out: string | undefined;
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
}

/** The request {@link MessageEdit} `edit` sends now, its `out`. */
const requestOf = (edit: MessageEdit, text: string): EditRequest => ({
  key: edit.key,
  messageId: edit.messageId,
  text,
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
 * now, if none is out for it, and the edits after. With one out, `text`
 * waits behind it (see the top of this file).
 */
export const startEdit = (
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
  text: string,
): readonly [EditRequest | undefined, MessageEdits] => {
  const known = edits.get(editKeyOf(key, messageId));
  if (known?.out !== undefined) {
    return [undefined, withEdit(edits, { ...known, text, status: "saving", problem: null })];
  }
  const edit: MessageEdit = { key, messageId, text, status: "saving", problem: null, out: text };
  return [requestOf(edit, text), withEdit(edits, edit)];
};

/** What the server answered an edit, as far as the edit's state cares. */
export type EditOutcome =
  | { readonly kind: "saved" }
  | { readonly kind: "gone" }
  | { readonly kind: "failed"; readonly problem: MessageEditProblem };

/**
 * The answer to the request `sent` came: the edit ends when it was saved
 * and nothing newer waits, or when the message is gone; it shows the
 * failure otherwise; and a newer text waiting goes now, whatever the
 * answer (the request returned). Nothing for an edit that is not out
 * with that text (cancelled since).
 */
export const finishEdit = (
  edits: MessageEdits,
  sent: EditRequest,
  outcome: EditOutcome,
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
    return [
      requestOf(known, known.text),
      withEdit(edits, { ...known, status: "saving", problem: null, out: known.text }),
    ];
  }
  if (outcome.kind === "saved") {
    return [undefined, withoutEdit(edits, editKey)];
  }
  return [
    undefined,
    withEdit(edits, { ...known, status: "failed", problem: outcome.problem, out: undefined }),
  ];
};

/**
 * Try again: sends a failed edit's text again. Nothing for an edit that
 * is not failed.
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
  return [
    requestOf(known, known.text),
    withEdit(edits, { ...known, status: "saving", problem: null, out: known.text }),
  ];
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
  | { readonly kind: "failed"; readonly problem: MessageEditProblem }
  | { readonly kind: "sign-in" }
  | { readonly kind: "gone" }
  | { readonly kind: "place-gone" };

export const classifyEditFailure = (failure: EditMessageFailure): EditFailureOutcome => {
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
  if (failure instanceof WorkspaceActionNotAllowed) {
    return { kind: "failed", problem: "not-allowed" };
  }
  if (failure instanceof ConversationPersonGone) {
    return { kind: "failed", problem: "person-left" };
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return { kind: "failed", problem: "invalid" };
  }
  if (failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound) {
    return { kind: "place-gone" };
  }
  // `RequestNotEncoded` (a bug in the app), and what the route never answers.
  return { kind: "failed", problem: "not-done" };
};

import {
  ChannelNotFound,
  InvalidWorkspaceRequest,
  type MessageDeleteProblem,
  type MessageDeleteView,
  MessageNotFound,
  NotSignedIn,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { type DeleteMessageFailure, ServerUnreachable } from "../ServerApi.ts";
import { editKeyOf, type MessageEdits } from "./messageEdits.ts";

/**
 * The rules of deleting a saved message, as pure functions over
 * {@link MessageDeletes} and the edits beside them (`messageEdits.ts`).
 * `Messages.ts` keeps both in its state, runs these, and sends the
 * requests they return.
 *
 * - Deleting needs the server: a delete is never queued on this computer.
 *   With no connection it fails at once (`offline`), and the window offers
 *   Try again and Cancel. Only a saved message is deleted: an unsent one is
 *   the send queue's, deleted there (`deleteUnsent`).
 * - The message stays shown, marked `deleting`, until the answer: hiding
 *   it first would bring it back on a failure. The answer's rows then
 *   enter as any change does (`withChangedMessagesIn`), dropping the row
 *   or showing it as deleted, in the same step that ends the delete.
 * - One request is out per message, and none beside an edit's: a delete
 *   asked while an edit of the same message is out waits behind it
 *   (`deleting`, not `out`) and goes when the edit answers, whatever the
 *   answer ({@link startWaitingDelete}); a newer edit text waiting behind
 *   that edit is dropped, and so is an edit that failed: the delete
 *   supersedes them. Once a delete is asked, no edit of the message starts
 *   ({@link isDeleteAsked}).
 * - A message already gone (404 `MessageNotFound`: deleted elsewhere, or a
 *   retry after a lost answer) counts as deleted: the person's wish is
 *   done.
 * - Cancel ({@link cancelDelete}) drops a failed delete, or one still
 *   waiting behind an edit; a request out cannot be called back.
 * - A failure is classified in one place ({@link classifyDeleteFailure}).
 */

/** One message's delete not done yet. */
export interface MessageDelete {
  readonly key: ChannelKey;
  readonly messageId: string;
  readonly status: "deleting" | "failed";
  /** Why it was not done; `null` while `deleting`. */
  readonly problem: MessageDeleteProblem | null;
  /**
   * Whether its request is out. A `deleting` one that is not waits for an
   * edit of the same message still out.
   */
  readonly out: boolean;
}

/** The deletes not done yet, by `editKeyOf` (one key per message, as for edits). */
export type MessageDeletes = ReadonlyMap<string, MessageDelete>;

export const noDeletes: MessageDeletes = new Map();

/** A request to send: delete `messageId` in `key`. */
export interface DeleteRequest {
  readonly key: ChannelKey;
  readonly messageId: string;
}

/** What a step of the rules leaves: the request to send now, if any, and the state after. */
export type DeleteStep = readonly [
  DeleteRequest | undefined,
  { readonly deletes: MessageDeletes; readonly edits: MessageEdits },
];

const withDelete = (deletes: MessageDeletes, entry: MessageDelete): MessageDeletes =>
  new Map(deletes).set(editKeyOf(entry.key, entry.messageId), entry);

const without = <A>(map: ReadonlyMap<string, A>, key: string): ReadonlyMap<string, A> => {
  if (!map.has(key)) {
    return map;
  }
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** Whether a delete of `messageId` in `key` is asked and not done: no edit of it may start. */
export const isDeleteAsked = (deletes: MessageDeletes, key: ChannelKey, messageId: string) =>
  deletes.has(editKeyOf(key, messageId));

/** The delete's request goes now: the message's edit, if any (none out), is dropped. */
const goNow = (
  deletes: MessageDeletes,
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
): DeleteStep => [
  { key, messageId },
  {
    deletes: withDelete(deletes, { key, messageId, status: "deleting", problem: null, out: true }),
    edits: without(edits, editKeyOf(key, messageId)),
  },
];

/**
 * The person asked to delete `messageId`: the request to send now, unless
 * an edit of it is out (it then waits, and a newer text waiting behind
 * that edit is dropped). A failed delete asked again goes again; one
 * already on its way changes nothing.
 */
export const startDelete = (
  deletes: MessageDeletes,
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
): DeleteStep => {
  const deleteKey = editKeyOf(key, messageId);
  const known = deletes.get(deleteKey);
  if (known !== undefined && known.status === "deleting") {
    return [undefined, { deletes, edits }];
  }
  const edit = edits.get(deleteKey);
  if (edit?.out !== undefined) {
    return [
      undefined,
      {
        deletes: withDelete(deletes, {
          key,
          messageId,
          status: "deleting",
          problem: null,
          out: false,
        }),
        edits:
          edit.text === edit.out
            ? edits
            : new Map(edits).set(deleteKey, { ...edit, text: edit.out, status: "saving" }),
      },
    ];
  }
  return goNow(deletes, edits, key, messageId);
};

/**
 * An edit of `messageId` answered: a delete waiting behind it goes now,
 * unless another edit request of it is out (a newer text the edit sent
 * next), and the edit, whatever became of it, is dropped.
 */
export const startWaitingDelete = (
  deletes: MessageDeletes,
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
): DeleteStep => {
  const deleteKey = editKeyOf(key, messageId);
  const known = deletes.get(deleteKey);
  if (
    known === undefined ||
    known.status !== "deleting" ||
    known.out ||
    edits.get(deleteKey)?.out !== undefined
  ) {
    return [undefined, { deletes, edits }];
  }
  return goNow(deletes, edits, key, messageId);
};

/** What the server answered a delete, as far as the delete's state cares. */
export type DeleteOutcome =
  { readonly kind: "done" } | { readonly kind: "failed"; readonly problem: MessageDeleteProblem };

/**
 * The answer to the request `sent` came: the delete ends when done (or
 * the message is gone), and shows the failure otherwise. Nothing for a
 * delete that is not out.
 */
export const finishDelete = (
  deletes: MessageDeletes,
  sent: DeleteRequest,
  outcome: DeleteOutcome,
): MessageDeletes => {
  const deleteKey = editKeyOf(sent.key, sent.messageId);
  const known = deletes.get(deleteKey);
  if (known === undefined || !known.out) {
    return deletes;
  }
  if (outcome.kind === "done") {
    return without(deletes, deleteKey);
  }
  return withDelete(deletes, { ...known, status: "failed", problem: outcome.problem, out: false });
};

/** Try again: sends a failed delete again. Nothing for a delete that is not failed. */
export const retryDelete = (
  deletes: MessageDeletes,
  edits: MessageEdits,
  key: ChannelKey,
  messageId: string,
): DeleteStep =>
  deletes.get(editKeyOf(key, messageId))?.status === "failed"
    ? startDelete(deletes, edits, key, messageId)
    : [undefined, { deletes, edits }];

/** Cancel: drops a failed delete, or one still waiting behind an edit; never one out. */
export const cancelDelete = (
  deletes: MessageDeletes,
  key: ChannelKey,
  messageId: string,
): MessageDeletes => {
  const deleteKey = editKeyOf(key, messageId);
  return deletes.get(deleteKey)?.out === false ? without(deletes, deleteKey) : deletes;
};

/** Whether a delete's request is out in channel `key`. */
export const hasDeleteOut = (deletes: MessageDeletes, key: ChannelKey) =>
  [...deletes.values()].some((entry) => entry.out && isSameChannel(entry.key, key));

/**
 * The deletes and edits after the messages `messageIds` of `key` left the
 * views (deleted, maybe elsewhere): those with no request out end, since
 * there is nothing left to act on; one out ends with its answer. The very
 * same maps when that drops nothing.
 */
export const withoutMessagesGone = (
  current: { readonly deletes: MessageDeletes; readonly edits: MessageEdits },
  key: ChannelKey,
  messageIds: ReadonlySet<string>,
): { readonly deletes: MessageDeletes; readonly edits: MessageEdits } => {
  if (messageIds.size === 0) {
    return current;
  }
  const gone = (entry: { readonly key: ChannelKey; readonly messageId: string }) =>
    isSameChannel(entry.key, key) && messageIds.has(entry.messageId);
  const deletes = [...current.deletes].filter(([, entry]) => !(gone(entry) && !entry.out));
  const edits = [...current.edits].filter(([, edit]) => !(gone(edit) && edit.out === undefined));
  return {
    deletes: deletes.length === current.deletes.size ? current.deletes : new Map(deletes),
    edits: edits.length === current.edits.size ? current.edits : new Map(edits),
  };
};

/**
 * The deletes of the accounts `accountIds` only: an account that signed
 * out or was removed keeps none. The very same deletes when it drops none.
 */
export const keepDeletesOf = (deletes: MessageDeletes, accountIds: ReadonlySet<string>) => {
  const kept = [...deletes].filter(([, entry]) => accountIds.has(entry.key.accountId));
  return kept.length === deletes.size ? deletes : new Map(kept);
};

/** The deletes of channel `key`, as the window gets them. */
export const deletesForView = (
  deletes: MessageDeletes,
  key: ChannelKey,
): ReadonlyArray<MessageDeleteView> =>
  [...deletes.values()]
    .filter((entry) => isSameChannel(entry.key, key))
    .map((entry) => ({ messageId: entry.messageId, status: entry.status, problem: entry.problem }));

/**
 * What a failed delete means:
 *
 * - `failed`: the delete shows the problem, with Try again;
 * - `sign-in`: likewise (`sign-in`), and the token goes to `Accounts`;
 * - `gone`: the message is not a message of this channel any more
 *   (deleted already): the delete is done, and the changes are caught up
 *   so the row leaves;
 * - `place-gone`: the channel or the workspace is gone for the person: it
 *   is taken away as for a load, and the delete ends.
 */
export type DeleteFailureOutcome =
  | { readonly kind: "failed"; readonly problem: MessageDeleteProblem }
  | { readonly kind: "sign-in" }
  | { readonly kind: "gone" }
  | { readonly kind: "place-gone" };

export const classifyDeleteFailure = (failure: DeleteMessageFailure): DeleteFailureOutcome => {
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
  if (failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound) {
    return { kind: "place-gone" };
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return { kind: "failed", problem: "not-done" };
  }
  // `RequestNotEncoded` (a bug in the app), and what the route never answers.
  return { kind: "failed", problem: "not-done" };
};

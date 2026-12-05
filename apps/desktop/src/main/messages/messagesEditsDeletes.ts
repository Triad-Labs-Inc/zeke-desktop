import { deleteAsOf, type Message } from "@zeke/shared";
import { savesEmptyText } from "@zeke/shared/messageText";
import { Effect, Ref, Result, type Scope } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { EditMessageFailure, ServerApi } from "../ServerApi.ts";
import { withChangedMessagesIn, withMessageGone } from "./changeCatchUp.ts";
import type { makeLoadFailures } from "./loadFailures.ts";
import {
  cancelDelete,
  type DeleteOutcome,
  type DeleteRequest,
  type DeleteStep,
  finishDelete,
  isDeleteAsked,
  retryDelete,
  startDelete,
  startWaitingDelete,
} from "./messageDeletes.ts";
import {
  cancelEdit,
  classifyEditFailure,
  classifyMessageChangeFailure,
  editKeyOf,
  type EditOutcome,
  type EditRequest,
  finishEdit,
  retryEdit,
  startEdit,
} from "./messageEdits.ts";
import {
  heldMessage,
  isOnScreen,
  markOffline,
  type MessagesState,
  refuseToken,
} from "./messagesState.ts";

/**
 * The saved message `messageId` of the channel on screen the person may
 * edit, in the main list or the open thread; `undefined` otherwise.
 */
const editableOnScreen = (current: MessagesState, messageId: string) => {
  const found = heldMessage(current, messageId);
  return found?.canEdit === true ? found : undefined;
};

/**
 * The saved message `messageId` of the channel on screen the person may
 * delete, in the main list or the open thread, by the window's own rule
 * (`deleteAsOf`, with `moderates`: they may delete others' messages
 * there, and `slackModerated`: the channel is synced with Slack too);
 * `undefined` otherwise.
 */
const deletableOnScreen = (
  current: MessagesState,
  messageId: string,
  moderates: boolean,
  slackModerated: boolean,
) => {
  const found = heldMessage(current, messageId);
  return found !== undefined && deleteAsOf(found, moderates, slackModerated) !== null
    ? found
    : undefined;
};

/**
 * The changes the answer to a delete holds: from just before its first
 * row's change up to `change`, the channel's latest (one number for a
 * message, two for a reply and its parent).
 */
const deleteCovers = (messages: ReadonlyArray<Message>, change: number) => ({
  from: (messages[0]?.change ?? change) - 1,
  reached: change,
});

/**
 * The changes the answer to an edit holds: its own, `c`, alone, from `c - 1`
 * (`changesKnownAfterFeed`); none from a server from before edits.
 */
export const editCovers = (message: Message) =>
  message.change === undefined || message.change === null
    ? undefined
    : { from: message.change - 1, reached: message.change };

/** The state after a step of the delete rules, and the request it sends, if any. */
const applyDeleteStep = (current: MessagesState, step: DeleteStep) =>
  [step[0], { ...current, deletes: step[1].deletes, edits: step[1].edits }] as const;

/**
 * Shared runner for message change actions (edits, deletes, reactions, link
 * preview changes): how a failed change updates reachability/token state,
 * and sending queued per-message requests one at a time (`sendInTurn`).
 */
export const makeMessageChangeRunner = (deps: {
  readonly updateState: (update: (current: MessagesState) => MessagesState) => Effect.Effect<void>;
  readonly checkAccountsLater: Effect.Effect<void>;
  readonly sendingSession: (
    accountId: string,
    byPerson: boolean,
  ) => Effect.Effect<SignedInSession | undefined>;
  readonly noteSuccess: (accountId: string, token: string) => Effect.Effect<void>;
  readonly serverAnswered: (accountId: string) => Effect.Effect<void>;
}) => {
  const { updateState, checkAccountsLater, sendingSession, noteSuccess, serverAnswered } = deps;

  /**
   * What a failed edit or delete of `key` with `token` (`outcome`, as
   * `classifyMessageChangeFailure` reads it) does besides ending it: no
   * connection marks the account offline until something answers, as
   * after a send that got no answer; any other refusal is an answer; a 401
   * stops the token until `Accounts`, which decides what it means, checks
   * it again. A message or place gone is each caller's own.
   */
  const noteChangeFailure = (
    key: ChannelKey,
    token: string,
    outcome: { readonly kind: string; readonly problem?: string },
  ) =>
    Effect.gen(function* () {
      if (outcome.kind === "failed") {
        if (outcome.problem === "offline") {
          yield* updateState((current) => markOffline(current, key.accountId, true));
        } else {
          yield* serverAnswered(key.accountId);
        }
      } else if (outcome.kind === "sign-in") {
        yield* updateState((current) => refuseToken(current, token));
        yield* checkAccountsLater;
      }
    });

  /**
   * Sends `first`, then each request its answer hands on, one at a time:
   * the one rule of the edit's and the reaction's loop, where a newer text
   * or press waits behind the request out (`finishEdit`,
   * `finishReaction`). Each request goes with the account's sending
   * session; with none the server would take, it ends as with no
   * connection (`offline`). A success is noted for the token and the
   * account (`noteSuccess`, `serverAnswered`) after `saved` records it.
   * What each answer does is the caller's: each step returns the next
   * request, if any.
   */
  const sendInTurn = <Request extends { readonly key: ChannelKey }, Answer, Failure>(
    first: Request,
    steps: {
      readonly send: (token: string, sent: Request) => Effect.Effect<Answer, Failure>;
      readonly offline: (sent: Request) => Effect.Effect<Request | undefined>;
      readonly saved: (sent: Request, answer: Answer) => Effect.Effect<Request | undefined>;
      readonly failed: (
        sent: Request,
        token: string,
        failure: Failure,
      ) => Effect.Effect<Request | undefined>;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      let next: Request | undefined = first;
      while (next !== undefined) {
        const sent: Request = next;
        const session = yield* sendingSession(sent.key.accountId, true);
        if (session === undefined) {
          next = yield* steps.offline(sent);
          continue;
        }
        const answer = yield* steps.send(session.token, sent).pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          next = yield* steps.saved(sent, answer.success);
          yield* noteSuccess(sent.key.accountId, session.token);
          yield* serverAnswered(sent.key.accountId);
          continue;
        }
        next = yield* steps.failed(sent, session.token, answer.failure);
      }
    });

  return { noteChangeFailure, sendInTurn };
};

export type MessageChangeRunner = ReturnType<typeof makeMessageChangeRunner>;

/**
 * Editing and deleting saved messages (`messageEdits.ts`,
 * `messageDeletes.ts`). Built inside `Messages` over its state.
 */
export const makeMessagesEditsDeletes = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly modifyState: <A>(
    modify: (current: MessagesState) => readonly [A, MessagesState],
  ) => Effect.Effect<A>;
  readonly updateState: (update: (current: MessagesState) => MessagesState) => Effect.Effect<void>;
  readonly setNotice: (notice: string | null) => Effect.Effect<void>;
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly scope: Scope.Scope;
  readonly repairAfter: ReturnType<typeof makeLoadFailures>["repairAfter"];
  readonly onScreenOrLog: (key: ChannelKey, what: string) => Effect.Effect<boolean>;
  readonly moderatesIn: (key: ChannelKey) => boolean;
  readonly slackModeratedIn: (key: ChannelKey) => boolean;
  readonly sendingSession: (
    accountId: string,
    byPerson: boolean,
  ) => Effect.Effect<SignedInSession | undefined>;
  readonly noteSuccess: (accountId: string, token: string) => Effect.Effect<void>;
  readonly serverAnswered: (accountId: string) => Effect.Effect<void>;
  readonly catchUpChanges: Effect.Effect<void>;
  readonly checkForNewer: Effect.Effect<void>;
  readonly changeRunner: MessageChangeRunner;
  readonly editedMessageGoneNotice: string;
}) => {
  const {
    state,
    modifyState,
    updateState,
    setNotice,
    cache,
    server,
    scope,
    repairAfter,
    onScreenOrLog,
    moderatesIn,
    slackModeratedIn,
    sendingSession,
    noteSuccess,
    serverAnswered,
    catchUpChanges,
    checkForNewer,
    changeRunner,
    editedMessageGoneNotice,
  } = deps;
  const { noteChangeFailure, sendInTurn } = changeRunner;

  /** A new edit request's id (`editId`, see the top of `messageEdits.ts`). */
  const newEditId = Effect.sync(() => crypto.randomUUID());

  /**
   * Records the answer to the edit `sent` (`finishEdit`), with the message
   * as saved when there is one, and returns the newer text to send next,
   * with an id of its own.
   */
  const finish = (sent: EditRequest, outcome: EditOutcome, message?: Message) =>
    Effect.flatMap(newEditId, (editId) =>
      modifyState((current) => {
        const [again, edits] = finishEdit(current.edits, sent, outcome, editId);
        const shown =
          message === undefined
            ? current
            : withChangedMessagesIn(current, sent.key, [message], editCovers(message));
        return [again, { ...shown, edits }] as const;
      }),
    );

  /** Records the answer to the delete `sent` (`finishDelete`), and what else `then` does to the state. */
  const finishDeleting = (
    sent: DeleteRequest,
    outcome: DeleteOutcome,
    then: (current: MessagesState) => MessagesState = (current) => current,
  ) =>
    updateState((current) =>
      then({ ...current, deletes: finishDelete(current.deletes, sent, outcome) }),
    );

  /**
   * Sends the delete `request` and records the answer (`messageDeletes.ts`).
   * It runs apart from the window's call, which answers at once with the
   * delete `deleting`. Its answer applies wherever the window is meanwhile:
   * the cache takes the rows it changed, and so does the state while its
   * channel is on screen (`withChangedMessagesIn`), in the same change that
   * ends the delete, so the message leaves (or shows deleted) as the
   * delete leaves. What the channel knows of its changes moves with no
   * request when nothing else changed between. A message already gone
   * (404) counts as deleted: it leaves now if it would be dropped, and
   * the changes are caught up to learn the rest. A refusal that says a
   * channel or workspace is gone counts only while its token is still the
   * account's (`repairAfter`). Then the changes are caught up: none were
   * while the delete was out (`startChangeCatchUp`).
   */
  const runDelete = (request: DeleteRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { key } = request;
      const session = yield* sendingSession(key.accountId, true);
      if (session === undefined) {
        // No session the server would take: as with no connection.
        yield* finishDeleting(request, { kind: "failed", problem: "offline" });
        return;
      }
      const answer = yield* server
        .deleteMessage(session.token, key.workspaceId, key.channelId, request.messageId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const { messages: changed, change } = answer.success;
        const covered = deleteCovers(changed, change);
        yield* cache.saveChanges(key, changed, covered);
        yield* finishDeleting(request, { kind: "done" }, (current) =>
          withChangedMessagesIn(current, key, changed, covered),
        );
        yield* noteSuccess(key.accountId, session.token);
        yield* serverAnswered(key.accountId);
        yield* catchUpChanges;
        return;
      }
      const failure = answer.failure;
      yield* Effect.logWarning(`Deleting a message failed: ${describeFailure(failure)}`);
      const outcome = classifyMessageChangeFailure(failure);
      yield* noteChangeFailure(key, session.token, outcome);
      switch (outcome.kind) {
        case "failed":
          yield* finishDeleting(request, outcome);
          // A notice heard while the delete was out waited for it.
          yield* catchUpChanges;
          return;
        case "sign-in":
          yield* finishDeleting(request, { kind: "failed", problem: "sign-in" });
          return;
        case "gone":
          // Deleted already (elsewhere, or a retry after a lost answer):
          // what the person asked for is done.
          yield* finishDeleting(request, { kind: "done" }, (current) =>
            withMessageGone(current, key, request.messageId),
          );
          yield* serverAnswered(key.accountId);
          yield* catchUpChanges;
          return;
        case "place-gone":
          yield* finishDeleting(request, { kind: "done" });
          yield* repairAfter(key, session.token, failure);
          return;
      }
    });

  /** What a failed edit `sent`, made with `token`, does, and the newer text to send next. */
  const editFailed = (sent: EditRequest, token: string, failure: EditMessageFailure) =>
    Effect.gen(function* () {
      const { key } = sent;
      yield* Effect.logWarning(`Editing a message failed: ${describeFailure(failure)}`);
      const outcome = classifyEditFailure(failure);
      yield* noteChangeFailure(key, token, outcome);
      switch (outcome.kind) {
        case "failed":
          return yield* finish(sent, outcome);
        case "sign-in":
          return yield* finish(sent, { kind: "failed", problem: "sign-in" });
        case "gone": {
          // The message is no longer there (deleted meanwhile): the edit
          // ends, and the channel is read again, so what changed shows.
          const next = yield* finish(sent, { kind: "gone" });
          yield* setNotice(editedMessageGoneNotice);
          if (isOnScreen(yield* Ref.get(state), key)) {
            yield* Effect.forkIn(checkForNewer, scope);
          }
          return next;
        }
      }
      // `place-gone`: the channel or workspace is gone for the person.
      const next = yield* finish(sent, { kind: "gone" });
      yield* repairAfter(key, token, failure);
      return next;
    });

  /**
   * Sends the edit `request`, and each newer text that waited behind it,
   * one at a time (`finishEdit`), and records each answer. It runs apart
   * from the window's call, which answers at once with the edit `saving`.
   * Its answers apply wherever the window is meanwhile: the cache takes
   * the message as saved, and so does the state while its channel is on
   * screen (`withChangedMessagesIn`); what the edit's channel knows of its
   * changes moves with no request when nothing else changed between. A
   * refusal that says a channel or workspace is gone counts only while
   * its token is still the account's (`repairAfter`). Then the changes are
   * caught up: none were while the edit was out (`startChangeCatchUp`).
   */
  const runEdit = (request: EditRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* sendInTurn(request, {
        send: (token, sent) =>
          server.editMessage(
            token,
            sent.key.workspaceId,
            sent.key.channelId,
            sent.messageId,
            sent.text,
            sent.editId,
          ),
        // No session the server would take: as with no connection.
        offline: (sent) => finish(sent, { kind: "failed", problem: "offline" }),
        saved: (sent, { message }) =>
          Effect.andThen(
            cache.saveChanges(sent.key, [message], editCovers(message)),
            finish(sent, { kind: "saved" }, message),
          ),
        failed: editFailed,
      });
      // A delete of the message asked meanwhile waited for this edit: it
      // goes now (`startWaitingDelete`).
      const waiting = yield* modifyState((current) =>
        applyDeleteStep(
          current,
          startWaitingDelete(current.deletes, current.edits, request.key, request.messageId),
        ),
      );
      if (waiting !== undefined) {
        yield* runDelete(waiting);
        return;
      }
      yield* catchUpChanges;
    });

  const deleteMessage = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "delete a message"))) {
        return;
      }
      const request = yield* modifyState((current) =>
        deletableOnScreen(current, messageId, moderatesIn(key), slackModeratedIn(key)) === undefined
          ? ([undefined, current] as const)
          : applyDeleteStep(current, startDelete(current.deletes, current.edits, key, messageId)),
      );
      if (request !== undefined) {
        yield* Effect.forkIn(runDelete(request), scope);
      }
    });

  const retryMessageDelete = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "delete a message again"))) {
        return;
      }
      const request = yield* modifyState((current) =>
        applyDeleteStep(current, retryDelete(current.deletes, current.edits, key, messageId)),
      );
      if (request !== undefined) {
        yield* Effect.forkIn(runDelete(request), scope);
      }
    });

  const cancelMessageDelete = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "cancel a delete")) {
        yield* updateState((current) => ({
          ...current,
          deletes: cancelDelete(current.deletes, key, messageId),
        }));
      }
    });

  const editMessage = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    text: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "edit a message"))) {
        return;
      }
      const editId = yield* newEditId;
      const request = yield* modifyState((current) => {
        const message = editableOnScreen(current, messageId);
        const editing = current.edits.has(editKeyOf(key, messageId));
        if (
          message === undefined ||
          (!editing && message.text === text) ||
          // Empty only for a message that stays one without text (it has
          // files, or files not carried over): any other is deleted, never
          // edited to nothing.
          (text.trim().length === 0 && !savesEmptyText(message)) ||
          // Once a delete is asked, no edit of the message starts.
          isDeleteAsked(current.deletes, key, messageId)
        ) {
          return [undefined, current] as const;
        }
        const [started, edits] = startEdit(current.edits, key, messageId, text, editId);
        return [started, { ...current, edits }] as const;
      });
      if (request !== undefined) {
        yield* Effect.forkIn(runEdit(request), scope);
      }
    });

  const retryMessageEdit = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "save an edit again"))) {
        return;
      }
      const request = yield* modifyState((current) => {
        if (isDeleteAsked(current.deletes, key, messageId)) {
          return [undefined, current] as const;
        }
        const [started, edits] = retryEdit(current.edits, key, messageId);
        return [started, { ...current, edits }] as const;
      });
      if (request !== undefined) {
        yield* Effect.forkIn(runEdit(request), scope);
      }
    });

  const cancelMessageEdit = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "cancel an edit")) {
        yield* updateState((current) => ({
          ...current,
          edits: cancelEdit(current.edits, key, messageId),
        }));
      }
    });

  return {
    editMessage,
    retryMessageEdit,
    cancelMessageEdit,
    deleteMessage,
    retryMessageDelete,
    cancelMessageDelete,
  };
};

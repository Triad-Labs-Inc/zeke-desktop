import { ChannelNotFound, type MessageViewEncoded, WorkspaceNotFound } from "@zeke/shared";
import { mayChangeLinkPreviews } from "@zeke/shared/linkPreviewRules";
import { Deferred, Effect, type Scope } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { ServerApi, SetReactionFailure } from "../ServerApi.ts";
import { withChangedMessagesIn, withMessageGone } from "./changeCatchUp.ts";
import type { makeLoadFailures } from "./loadFailures.ts";
import {
  classifyLinkPreviewFailure,
  dismissLinkPreviewFailure as dismissPreviewFailure,
  finishLinkPreviewChange,
  type LinkPreviewChanges,
  type LinkPreviewOutcome,
  type LinkPreviewRequest,
  retryLinkPreviewChange as retryPreviewChange,
  startLinkPreviewChange,
} from "./messageLinkPreviews.ts";
import {
  classifyReactionFailure,
  dismissReactionFailure as dismissFailure,
  finishReaction,
  type ReactionOutcome,
  type ReactionRequest,
  type ReactionState,
  retryReaction as retryPress,
  startReaction,
} from "./messageReactions.ts";
import { editCovers, type MessageChangeRunner } from "./messagesEditsDeletes.ts";
import { heldMessage, type MessagesState } from "./messagesState.ts";

/**
 * The saved message `messageId` of the channel on screen that takes a
 * reaction, in the main list or the open thread: a written message, not
 * deleted; `undefined` otherwise. The server still decides.
 */
const reactableOnScreen = (current: MessagesState, messageId: string) => {
  const found = heldMessage(current, messageId);
  return found !== undefined && found.event === null && !found.deleted ? found : undefined;
};

/** Whether the server's copy of `message` says the person reacted with `emoji`. */
const reactedWith = (
  message: {
    readonly reactions: ReadonlyArray<{ readonly emoji: string; readonly reacted: boolean }>;
  },
  emoji: string,
) => message.reactions.some((reaction) => reaction.emoji === emoji && reaction.reacted);

/** The state after a step of the reaction rules, and the request it sends, if any. */
const applyReactionStep = (
  current: MessagesState,
  step: readonly [ReactionRequest | undefined, ReactionState],
) =>
  [
    step[0],
    { ...current, reactionWishes: step[1].wishes, reactionFailures: step[1].failures },
  ] as const;

/** The reaction rules' part of the state. */
export const reactionStateOf = (current: MessagesState): ReactionState => ({
  wishes: current.reactionWishes,
  failures: current.reactionFailures,
});

/**
 * Reactions and link preview changes (`messageReactions.ts`,
 * `messageLinkPreviews.ts`): optimistic per-press updates sent one at a
 * time via `MessageChangeRunner`. Built inside `Messages` over its state.
 */
export const makeMessagesReactionsAndPreviews = (deps: {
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
  readonly serverAnswered: (accountId: string) => Effect.Effect<void>;
  readonly catchUpChanges: Effect.Effect<void>;
  readonly changeRunner: MessageChangeRunner;
}) => {
  const {
    modifyState,
    updateState,
    setNotice,
    cache,
    server,
    scope,
    repairAfter,
    onScreenOrLog,
    serverAnswered,
    catchUpChanges,
    changeRunner,
  } = deps;
  const { noteChangeFailure, sendInTurn } = changeRunner;

  /**
   * Records the answer to the reaction `sent` (`finishReaction`), with the
   * message as the server answered it, if any, in the same change, and
   * returns the next request, if the person pressed again meanwhile.
   */
  const finishReacting = (
    sent: ReactionRequest,
    outcome: ReactionOutcome,
    then: (current: MessagesState) => MessagesState = (current) => current,
  ) =>
    modifyState((current) => {
      const next = then(current);
      return applyReactionStep(next, finishReaction(reactionStateOf(next), sent, outcome));
    });

  /**
   * What any failed change of a message that is a press (a reaction, a
   * link preview change) does, made with `token`, given its `outcome` and
   * its own `endPress` (`finishReacting`, `finishPreviewChange`), which
   * returns the next request: what any failed change does besides
   * (`noteChangeFailure`), then the press's own end. A refusal fails like
   * any other; a message gone (deleted meanwhile) leaves the views as a
   * delete makes it, and the changes are caught up to learn how; a
   * channel or workspace gone is taken away while the token is still the
   * account's (`repairAfter`).
   */
  const pressFailed = <
    Request extends { readonly key: ChannelKey; readonly messageId: string },
    Problem extends string,
  >(
    sent: Request,
    token: string,
    failure: object,
    outcome:
      | { readonly kind: "failed"; readonly problem: Problem }
      | { readonly kind: "sign-in" }
      | { readonly kind: "gone" }
      | { readonly kind: "place-gone" },
    endPress: (
      outcome:
        | { readonly kind: "failed"; readonly problem: Problem | "sign-in" }
        | { readonly kind: "gone" },
      then?: (current: MessagesState) => MessagesState,
    ) => Effect.Effect<Request | undefined>,
  ) =>
    Effect.gen(function* () {
      const { key } = sent;
      yield* noteChangeFailure(key, token, outcome);
      if (outcome.kind === "failed") {
        return yield* endPress(outcome);
      }
      if (outcome.kind === "sign-in") {
        return yield* endPress({ kind: "failed", problem: "sign-in" });
      }
      if (outcome.kind === "gone") {
        const next = yield* endPress({ kind: "gone" }, (current) =>
          withMessageGone(current, key, sent.messageId),
        );
        yield* serverAnswered(key.accountId);
        return next;
      }
      // `place-gone`: always one of these; the check narrows the type for `repairAfter`.
      const next = yield* endPress({ kind: "gone" });
      if (failure instanceof ChannelNotFound || failure instanceof WorkspaceNotFound) {
        yield* repairAfter(key, token, failure);
      }
      return next;
    });

  /** The failure of the reaction `sent` (`pressFailed`, `classifyReactionFailure`). */
  const reactionFailed = (sent: ReactionRequest, token: string, failure: SetReactionFailure) =>
    pressFailed(sent, token, failure, classifyReactionFailure(failure), (outcome, then) =>
      finishReacting(sent, outcome, then),
    );

  /**
   * Sends the reaction `request`, and each newer press that waited behind
   * it, one at a time (`sendInTurn`, `finishReaction`), and records each
   * answer. It runs apart from the window's call, which answers at once
   * with the press shown. Its answers apply wherever the window is
   * meanwhile: the cache takes the message as the server answered it, and
   * so does the state while its channel is on screen
   * (`withChangedMessagesIn`), in the same change that ends the wish, so
   * the pill never flickers; what the channel knows of its changes moves
   * with no request when nothing else changed between (`editCovers`: one
   * change). A message gone (404) ends the wish with no failure and is
   * caught up like a delete. A refusal that says a channel or workspace is
   * gone counts only while its token is still the account's
   * (`repairAfter`). Then the changes are caught up: none were while the
   * reaction was out (`startChangeCatchUp`).
   *
   * `requestTook`, when given, learns whether `request` itself (not a
   * newer press sent after it) was taken by the server: `true` once its
   * answer says so, `false` for anything else, the run ending included.
   */
  const runReaction = (
    request: ReactionRequest,
    requestTook?: Deferred.Deferred<boolean>,
  ): Effect.Effect<void> => {
    const answered = (sent: ReactionRequest, took: boolean) =>
      sent === request && requestTook !== undefined
        ? Effect.asVoid(Deferred.succeed(requestTook, took))
        : Effect.void;
    return sendInTurn(request, {
      send: (token, sent) =>
        server.setReaction(
          token,
          sent.key.workspaceId,
          sent.key.channelId,
          sent.messageId,
          sent.emoji,
          sent.on,
        ),
      // No session the server would take: as with no connection.
      offline: (sent) =>
        Effect.andThen(
          answered(sent, false),
          finishReacting(sent, { kind: "failed", problem: "offline" }),
        ),
      saved: (sent, { message }) =>
        Effect.gen(function* () {
          yield* cache.saveChanges(sent.key, [message], editCovers(message));
          const next = yield* finishReacting(sent, { kind: "done" }, (current) =>
            withChangedMessagesIn(current, sent.key, [message], editCovers(message)),
          );
          yield* answered(sent, true);
          return next;
        }),
      failed: (sent, token, failure) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(`A reaction failed: ${describeFailure(failure)}`);
          yield* answered(sent, false);
          return yield* reactionFailed(sent, token, failure);
        }),
    }).pipe(
      Effect.andThen(catchUpChanges),
      Effect.ensuring(
        requestTook === undefined ? Effect.void : Deferred.succeed(requestTook, false),
      ),
    );
  };

  /**
   * Applies a step of the reaction rules to the press of `emoji` on
   * `messageId`, a message of the channel on screen that takes reactions,
   * given whether the server's copy says the person reacted; the request
   * it sends, if any. Nothing for a message there that takes none.
   */
  const pressOnScreen = (
    messageId: string,
    emoji: string,
    step: (
      current: ReactionState,
      reacted: boolean,
    ) => readonly [ReactionRequest | undefined, ReactionState],
  ) =>
    modifyState((current) => {
      const message = reactableOnScreen(current, messageId);
      return message === undefined
        ? ([undefined, current] as const)
        : applyReactionStep(current, step(reactionStateOf(current), reactedWith(message, emoji)));
    });

  const setReaction = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    on: boolean,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "react to a message"))) {
        return Effect.succeed(false);
      }
      const request = yield* pressOnScreen(messageId, emoji, (current, reacted) =>
        startReaction(current, key, messageId, emoji, on, reacted),
      );
      if (request === undefined) {
        return Effect.succeed(false);
      }
      if (!request.on) {
        yield* Effect.forkIn(runReaction(request), scope);
        return Effect.succeed(false);
      }
      const took = yield* Deferred.make<boolean>();
      yield* Effect.forkIn(runReaction(request, took), scope);
      return Deferred.await(took);
    });

  const retryReaction = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "react to a message again"))) {
        return;
      }
      const request = yield* pressOnScreen(messageId, emoji, (current, reacted) =>
        retryPress(current, key, messageId, emoji, reacted),
      );
      if (request !== undefined) {
        yield* Effect.forkIn(runReaction(request), scope);
      }
    });

  const dismissReactionFailure = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ) =>
    Effect.gen(function* () {
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "dismiss a reaction's failure")) {
        yield* updateState((current) => ({
          ...current,
          reactionFailures: dismissFailure(current.reactionFailures, key, messageId, emoji),
        }));
      }
    });

  /**
   * Records the answer to the link preview change `sent`
   * (`finishLinkPreviewChange`), with the message as the server answered
   * it, if any, in the same change, and returns the next request, as
   * `finishReacting` does for a reaction.
   */
  const finishPreviewChange = (
    sent: LinkPreviewRequest,
    outcome: LinkPreviewOutcome,
    then: (current: MessagesState) => MessagesState = (current) => current,
  ) =>
    modifyState((current) => {
      const next = then(current);
      const [request, linkPreviewChanges] = finishLinkPreviewChange(
        next.linkPreviewChanges,
        sent,
        outcome,
      );
      return [request, { ...next, linkPreviewChanges }] as const;
    });

  /**
   * Sends the link preview change `request`, and each newer press that
   * waited behind it, one at a time (`sendInTurn`), as `runReaction` does:
   * its answers apply wherever the window is meanwhile (the cache, and the
   * state while its channel is on screen), the answer's message replacing
   * the one held in the same change that ends the request. Then the
   * changes are caught up: none were while it was out.
   */
  const runPreviewChange = (request: LinkPreviewRequest): Effect.Effect<void> =>
    sendInTurn(request, {
      send: (token, sent) =>
        server.changeLinkPreviews(
          token,
          sent.key.workspaceId,
          sent.key.channelId,
          sent.messageId,
          sent.action.kind === "remove" ? sent.action.url : null,
        ),
      // No session the server would take: as with no connection.
      offline: (sent) => finishPreviewChange(sent, { kind: "failed", problem: "offline" }),
      saved: (sent, { message }) =>
        Effect.gen(function* () {
          yield* cache.saveChanges(sent.key, [message], editCovers(message));
          return yield* finishPreviewChange(sent, { kind: "done" }, (current) =>
            withChangedMessagesIn(current, sent.key, [message], editCovers(message)),
          );
        }),
      failed: (sent, token, failure) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(
            `Changing a message's link previews failed: ${describeFailure(failure)}`,
          );
          return yield* pressFailed(
            sent,
            token,
            failure,
            classifyLinkPreviewFailure(failure),
            (outcome, then) => finishPreviewChange(sent, outcome, then),
          );
        }),
    }).pipe(Effect.andThen(catchUpChanges));

  /**
   * Applies a step of the link preview rules to message `messageId` of the
   * channel on screen, if the person may change its previews
   * (`mayChangeLinkPreviews`, the window's rule too) and `allowed` says
   * the step fits it; the request it sends, if any.
   */
  const previewStepOnScreen = (
    messageId: string,
    allowed: (message: MessageViewEncoded) => boolean,
    step: (
      changes: LinkPreviewChanges,
    ) => readonly [LinkPreviewRequest | undefined, LinkPreviewChanges],
  ) =>
    modifyState((current) => {
      const message = heldMessage(current, messageId);
      if (message === undefined || !mayChangeLinkPreviews(message) || !allowed(message)) {
        return [undefined, current] as const;
      }
      const [request, linkPreviewChanges] = step(current.linkPreviewChanges);
      return [request, { ...current, linkPreviewChanges }] as const;
    });

  /** Starts the request a step gave, if any, apart from the window's call. */
  const startPreviewChange = (request: LinkPreviewRequest | undefined) =>
    request === undefined
      ? Effect.void
      : Effect.asVoid(Effect.forkIn(runPreviewChange(request), scope));

  const removeLinkPreviews = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
    urls: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "remove link previews"))) {
        return;
      }
      // Each link the message has a card of, in order: the first goes, the
      // others wait behind it (`startLinkPreviewChange`).
      const request = yield* previewStepOnScreen(
        messageId,
        (message) =>
          urls.every((url) => message.linkPreviews?.some((preview) => preview.url === url)),
        (changes) =>
          urls.reduce<readonly [LinkPreviewRequest | undefined, LinkPreviewChanges]>(
            ([first, current], url) => {
              const [next, after] = startLinkPreviewChange(current, key, messageId, {
                kind: "remove",
                url,
              });
              return [first ?? next, after];
            },
            [undefined, changes],
          ),
      );
      yield* startPreviewChange(request);
    });

  const showLinkPreviews = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "show link previews again"))) {
        return;
      }
      const request = yield* previewStepOnScreen(
        messageId,
        (message) => message.linkPreviewsRemoved === true,
        (changes) => startLinkPreviewChange(changes, key, messageId, { kind: "show" }),
      );
      yield* startPreviewChange(request);
    });

  const retryLinkPreviewChange = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "change link previews again"))) {
        return;
      }
      const request = yield* previewStepOnScreen(
        messageId,
        () => true,
        (changes) => retryPreviewChange(changes, key, messageId),
      );
      yield* startPreviewChange(request);
    });

  const dismissLinkPreviewFailure = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    messageId: string,
  ) =>
    Effect.gen(function* () {
      const key = { accountId, workspaceId, channelId };
      if (yield* onScreenOrLog(key, "dismiss a link preview's failure")) {
        yield* updateState((current) => ({
          ...current,
          linkPreviewChanges: dismissPreviewFailure(current.linkPreviewChanges, key, messageId),
        }));
      }
    });

  return {
    setReaction,
    retryReaction,
    dismissReactionFailure,
    removeLinkPreviews,
    showLinkPreviews,
    retryLinkPreviewChange,
    dismissLinkPreviewFailure,
  };
};

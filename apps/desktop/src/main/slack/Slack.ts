import {
  type DesktopBuild,
  isSlackAuthorizeUrl,
  NotSignedIn,
  SlackAlreadyConnected,
  type SlackConnection,
  SlackConnectNotFound,
  SlackNotSetUp,
  SlackTeamTaken,
  SlackTooManyAttempts,
  type SlackView,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import {
  describeFailure,
  findSession,
  isUnconfirmed,
  sessionNotices,
} from "../accounts/accountSessions.ts";
import { refusalSentence } from "../serverRefusals.ts";
import { type SlackCallFailure, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { readPastedSlackCode, type SlackFinishCode } from "./slackCode.ts";
import {
  finishLoad,
  followSelection,
  type HeldCode,
  isOnScreen,
  type KnownAttempt,
  knownAttemptOf,
  noSlack,
  type SlackState,
  slackForView,
  type StartedSlackLoad,
  startLoad,
  withAttemptStarted,
  withConnection,
  withDisconnecting,
  withFinished,
  withFinishFailed,
} from "./slackLists.ts";

/**
 * The selected workspace's Slack connection (Settings › Slack), and
 * connecting and disconnecting it. It follows the selection
 * (`Workspaces.follow`) like `Members`, with its rules (`slackLists.ts`):
 * only a `signed-in` account's token, late answers dropped, a failed load
 * kept as `unreachable`, a 401 handed to `Accounts`, and actions that name
 * the workspace and do nothing once it is off screen.
 *
 * Connecting: the server answers Slack's address and the attempt's id; the
 * address opens in the system browser. Slack's page then opens the app
 * with a finish code and that id (`<scheme>://slack#code=…&attempt=…`,
 * `receiveCode`), or the person pastes the code (`pasteCode`). A code of
 * an attempt this run started is sent once, with the account that started
 * it, and affects only that attempt; a pasted code, or one of an attempt
 * this run does not know, is sent with the account of the connection
 * waiting here if there is one, else tried with each signed-in account in
 * turn (a code finishes only for its own person, so the others change
 * nothing), and the server's answer names the workspace it connected. A
 * code that arrives before the accounts are confirmed (a cold start from
 * the link, offline, a check after a 401) waits in memory and is sent once
 * they are (`Accounts.follow`). The code never reaches the window or a log
 * line.
 *
 * `Live` calls `refreshQuietly` on a `SlackChanged` notice, and after each
 * live open and passed check; the window asks again on focus while it
 * shows Settings › Slack.
 */

/** Hears about every change, to pass it on to the window. */
export class SlackListener extends Context.Service<
  SlackListener,
  { changed(view: SlackView): Effect.Effect<void> }
>()("@zeke/desktop/SlackListener") {}

export interface SlackSettings {
  /** Which app Slack's page opens at the end: this one. */
  readonly build: DesktopBuild;
}

/** What people read when something about Slack goes wrong. No ids, codes or jargon. */
export const slackNotices = {
  ...sessionNotices,
  notSetUp: "Slack is not set up on this server.",
  notAllowed: "Only owners and admins can connect or disconnect Slack.",
  codeNotValid: "This code does not work. Start connecting Slack again.",
  teamTaken: "That Slack workspace is connected to another Zeke workspace.",
  alreadyConnected: "This workspace is connected to another Slack workspace. Disconnect it first.",
  browserNotOpened: "Zeke could not open your browser. Try again.",
  notDone: "Zeke could not do that. Try again.",
  notACode: "That is not a code from Slack's page. Copy the whole code and paste it again.",
  tooManyAttempts:
    "Several Slack connections are waiting to finish. Finish one, or start again in ten minutes.",
} as const;

/** The notice for a failed Slack call. */
const noticeFor = (failure: SlackCallFailure) => {
  if (failure instanceof NotSignedIn) return slackNotices.signInAgain;
  if (failure instanceof SlackNotSetUp) return slackNotices.notSetUp;
  if (failure instanceof SlackConnectNotFound) return slackNotices.codeNotValid;
  if (failure instanceof SlackTeamTaken) return slackNotices.teamTaken;
  if (failure instanceof SlackAlreadyConnected) return slackNotices.alreadyConnected;
  if (failure instanceof SlackTooManyAttempts) return slackNotices.tooManyAttempts;
  if (failure instanceof WorkspaceActionNotAllowed) {
    return refusalSentence(failure) ?? slackNotices.notAllowed;
  }
  if (failure instanceof ServerUnreachable) return slackNotices.unreachable;
  return slackNotices.notDone;
};

/** Where `accountId` comes in `preferred`; after all of them when it is not there. */
const rankIn = (preferred: ReadonlyArray<string | undefined>, accountId: string) => {
  const index = preferred.indexOf(accountId);
  return index === -1 ? preferred.length : index;
};

/** The connection's fields, without the server's tag. */
const fieldsOf = ({ available, workspace, account }: SlackConnection) => ({
  available,
  workspace,
  account,
});

/**
 * Who a code is sent with: the one account its attempt was started by (or
 * that of the connection waiting here), or every signed-in account in turn.
 */
type Senders =
  | { readonly kind: "send"; readonly sessions: ReadonlyArray<SignedInSession> }
  | { readonly kind: "wait" }
  | { readonly kind: "refuse"; readonly notice: string };

const makeSlack = ({ build }: SlackSettings) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const server = yield* ServerApi;
    const browser = yield* SystemBrowser;
    const listener = yield* SlackListener;
    const scope = yield* Effect.scope;

    const state = yield* Ref.make<SlackState>(noSlack);
    const followLock = yield* Semaphore.make(1);
    // One finish at a time: a link and a paste of the same code race.
    const finishLock = yield* Semaphore.make(1);

    const view: Effect.Effect<SlackView> = Ref.get(state).pipe(
      Effect.map((current) => ({
        _tag: "SlackView" as const,
        workspace: slackForView(current),
        notice: current.notice,
      })),
    );

    const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

    const modifyState = <A>(modify: (current: SlackState) => readonly [A, SlackState]) =>
      Ref.modify(state, modify).pipe(Effect.tap(() => publish));
    const updateState = (update: (current: SlackState) => SlackState) =>
      modifyState((current) => [undefined, update(current)] as const);
    const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

    const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

    /** Repairs what a refusal says is out of date: a 401 or a workspace gone. */
    const afterRefusal = (
      session: SignedInSession,
      workspaceId: string | undefined,
      failure: SlackCallFailure,
    ) =>
      Effect.gen(function* () {
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        if (failure instanceof WorkspaceNotFound && workspaceId !== undefined) {
          yield* workspaces.workspaceGone(session, workspaceId);
        }
      });

    const runLoad = (load: StartedSlackLoad): Effect.Effect<void> =>
      Effect.gen(function* () {
        const answer = yield* server
          .getSlackConnection(load.token, load.workspaceId)
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* updateState((current) => finishLoad(current, load.load, fieldsOf(answer.success)));
          return;
        }
        yield* Effect.logWarning(
          `Loading the Slack connection failed: ${describeFailure(answer.failure)}`,
        );
        const latest = (yield* Ref.get(state)).load === load.load;
        yield* updateState((current) => finishLoad(current, load.load, undefined));
        if (latest) {
          yield* afterRefusal(
            { accountId: load.accountId, token: load.token },
            load.workspaceId,
            answer.failure,
          );
        }
      });

    const reload = Effect.gen(function* () {
      const started = yield* modifyState(startLoad);
      if (started !== undefined) {
        yield* runLoad(started);
      }
    });

    const selectionChanged = Effect.gen(function* () {
      const workspacesView = yield* workspaces.view;
      const sessions = yield* accounts.signedInSessions;
      const selected = workspacesView.selected;
      const started = yield* modifyState((current) =>
        followSelection(
          current,
          selected === null
            ? null
            : {
                accountId: selected.accountId,
                workspaceId: selected.workspaceId,
                token: sessions.find((session) => session.accountId === selected.accountId)?.token,
              },
        ),
      );
      if (started !== undefined) {
        yield* Effect.forkIn(runLoad(started), scope);
      }
    }).pipe(Semaphore.withPermit(followLock));

    /** The account's session for an action on the workspace on screen, or `undefined`. */
    const sessionFor = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
          yield* Effect.logWarning(
            "The window acted on a workspace that is not on screen; nothing was done.",
          );
          return undefined;
        }
        const lookup = yield* findSession(accounts, accountId);
        if (lookup.found) {
          return lookup.session;
        }
        yield* setNotice(lookup.notice);
        return undefined;
      });

    const connect = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        /** Whether the connection in progress is still this start's. */
        const isThisStart = (current: SlackState) =>
          current.started?.accountId === accountId &&
          current.started.workspaceId === workspaceId &&
          current.started.stage === "opening";
        /**
         * Ends this start's connection, and only it: a connection started
         * for another workspace meanwhile keeps going.
         */
        const endThisStart = (current: SlackState): SlackState =>
          isThisStart(current) ? { ...current, started: undefined } : current;
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        yield* updateState((current) => ({
          ...current,
          started: { accountId, workspaceId, attemptId: undefined, stage: "opening" },
          heldCode: undefined,
        }));
        const answer = yield* server
          .startSlackConnect(session.token, workspaceId, build)
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(
            `Starting a Slack connection failed: ${describeFailure(answer.failure)}`,
          );
          yield* updateState((current) => ({
            ...endThisStart(current),
            notice: noticeFor(answer.failure),
          }));
          yield* afterRefusal(session, workspaceId, answer.failure);
          return;
        }
        // A late answer, for a workspace no longer on screen, opens nothing.
        if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
          yield* updateState(endThisStart);
          return;
        }
        // The Schema already holds it to Slack's address; asked again here,
        // since this is the one place an address reaches the browser.
        if (!isSlackAuthorizeUrl(answer.success.authorizeUrl)) {
          yield* updateState((current) => ({
            ...endThisStart(current),
            notice: slackNotices.notDone,
          }));
          return;
        }
        const opened = yield* browser.open(answer.success.authorizeUrl).pipe(Effect.result);
        const attempt: KnownAttempt = {
          attemptId: answer.success.attemptId,
          accountId,
          workspaceId,
        };
        yield* updateState((current) => {
          if (!isThisStart(current)) {
            // Another connection started while the browser opened.
            return current;
          }
          return Result.isSuccess(opened)
            ? withAttemptStarted(current, attempt)
            : { ...current, started: undefined, notice: slackNotices.browserNotOpened };
        });
      });

    /**
     * Who to send `code` with now: the account of its attempt, or of the
     * connection waiting here, alone; else every signed-in account, the one
     * on screen first. `wait` while an account it needs is not confirmed
     * yet (none can send, or the one it needs is being checked).
     */
    const sendersFor = (attempt: KnownAttempt | undefined) =>
      Effect.gen(function* (): Effect.fn.Return<Senders> {
        const current = yield* Ref.get(state);
        const accountId = attempt?.accountId ?? current.started?.accountId;
        if (accountId !== undefined) {
          const lookup = yield* findSession(accounts, accountId);
          if (lookup.found) {
            return { kind: "send", sessions: [lookup.session] };
          }
          return lookup.notice === slackNotices.notReady
            ? { kind: "wait" }
            : { kind: "refuse", notice: lookup.notice };
        }
        const sessions = yield* accounts.signedInSessions;
        if (sessions.length > 0) {
          const preferred = [current.target?.accountId];
          return {
            kind: "send",
            sessions: [...sessions].toSorted(
              (left, right) =>
                rankIn(preferred, left.accountId) - rankIn(preferred, right.accountId),
            ),
          };
        }
        const someUnconfirmed = (yield* accounts.view).accounts.some((account) =>
          isUnconfirmed(account.status),
        );
        return someUnconfirmed
          ? { kind: "wait" }
          : { kind: "refuse", notice: slackNotices.signInAgain };
      });

    /** Sends `code` with each of `sessions` until one finishes it or refuses it for good. */
    const sendCode = (code: HeldCode, sessions: ReadonlyArray<SignedInSession>) =>
      Effect.gen(function* () {
        yield* updateState((current) => ({
          ...current,
          notice: null,
          heldCode: undefined,
          finishing: { attempt: code.attempt },
        }));
        let failure: SlackCallFailure | undefined;
        for (const session of sessions) {
          const answer = yield* server
            .finishSlackConnect(session.token, code.code)
            .pipe(Effect.result);
          if (Result.isSuccess(answer)) {
            const finished = answer.success;
            yield* updateState((current) =>
              withConnection(
                withFinished(current, code.code, session.accountId, finished.workspaceId),
                session.accountId,
                finished.workspaceId,
                fieldsOf(finished.connection),
              ),
            );
            // Finished through another account: the view on screen, which is
            // this account's, is read again.
            const { target } = yield* Ref.get(state);
            if (
              target?.workspaceId === finished.workspaceId &&
              target.accountId !== session.accountId
            ) {
              yield* reload;
            }
            return;
          }
          failure = answer.failure;
          yield* Effect.logWarning(
            `Finishing a Slack connection failed: ${describeFailure(failure)}`,
          );
          // Only a code another account started is worth trying again.
          if (!(failure instanceof SlackConnectNotFound)) {
            yield* afterRefusal(session, undefined, failure);
            break;
          }
        }
        const last = failure;
        if (last === undefined) {
          return;
        }
        const current = yield* Ref.get(state);
        // A code that does not work while the workspace on screen is
        // connected is most likely the one that connected it, arriving
        // twice: nothing to say.
        const quiet =
          last instanceof SlackConnectNotFound &&
          current.connection?.workspace?.status === "connected";
        yield* updateState((latest) =>
          withFinishFailed(
            latest,
            code,
            last instanceof ServerUnreachable,
            quiet ? null : noticeFor(last),
          ),
        );
      });

    /**
     * Finishes with `code`, unless it is the code that just finished. Held
     * while no account can send it yet; sent once one can.
     */
    const finishWith = (code: SlackFinishCode) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        if (code.code === current.lastFinishedCode) {
          return;
        }
        const attempt = knownAttemptOf(current, code.attemptId);
        const senders = yield* sendersFor(attempt);
        if (senders.kind === "wait") {
          yield* updateState((latest) => ({
            ...latest,
            pendingCode: code,
            notice: slackNotices.notReady,
          }));
          return;
        }
        yield* updateState((latest) => ({ ...latest, pendingCode: undefined }));
        if (senders.kind === "refuse") {
          yield* setNotice(senders.notice);
          return;
        }
        yield* sendCode({ ...code, attempt }, senders.sessions);
      }).pipe(Semaphore.withPermit(finishLock));

    /** Sends the code that waited for the accounts, once one can. */
    const finishPending = Effect.gen(function* () {
      const pending = (yield* Ref.get(state)).pendingCode;
      if (pending !== undefined) {
        yield* finishWith(pending);
      }
    });

    const pasteCode = (text: string) =>
      Effect.gen(function* () {
        const code = readPastedSlackCode(text);
        if (code === undefined) {
          yield* setNotice(slackNotices.notACode);
          return;
        }
        yield* finishWith(code);
      });

    const tryAgain = Effect.gen(function* () {
      const held = (yield* Ref.get(state)).heldCode;
      if (held !== undefined) {
        yield* finishWith(held);
      }
    });

    const cancelConnect = updateState((current) => ({
      ...current,
      started: undefined,
      heldCode: undefined,
      pendingCode: undefined,
      notice: null,
    }));

    const disconnect = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        yield* updateState((current) => withDisconnecting(current, accountId, workspaceId, true));
        const answer = yield* server
          .disconnectSlack(session.token, workspaceId)
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* updateState((current) =>
            withConnection(
              withDisconnecting(current, accountId, workspaceId, false),
              accountId,
              workspaceId,
              fieldsOf(answer.success),
            ),
          );
          return;
        }
        yield* Effect.logWarning(`Disconnecting Slack failed: ${describeFailure(answer.failure)}`);
        yield* updateState((current) => ({
          ...withDisconnecting(current, accountId, workspaceId, false),
          notice: isOnScreen(current, accountId, workspaceId)
            ? noticeFor(answer.failure)
            : current.notice,
        }));
        yield* afterRefusal(session, workspaceId, answer.failure);
      });

    const refresh = Effect.gen(function* () {
      yield* setNotice(null);
      const { target } = yield* Ref.get(state);
      if (target === undefined) {
        return;
      }
      const session = yield* sessionFor(target.accountId, target.workspaceId);
      if (session !== undefined) {
        yield* reload;
      }
    });

    const refreshQuietly = Effect.gen(function* () {
      const { target } = yield* Ref.get(state);
      if (target?.token !== undefined) {
        yield* reload;
      }
    });

    yield* workspaces.follow(selectionChanged);
    // A code that waited for the accounts goes once they change; forked,
    // since a follower must not wait for the server.
    yield* accounts.follow(Effect.forkIn(finishPending, scope).pipe(Effect.asVoid));
    yield* selectionChanged;

    return Slack.of({
      view,
      refresh,
      refreshQuietly,
      connect,
      receiveCode: finishWith,
      pasteCode,
      tryAgain,
      cancelConnect,
      disconnect,
    });
  });

export class Slack extends Context.Service<
  Slack,
  {
    readonly view: Effect.Effect<SlackView>;
    /** Loads the selected workspace's connection again. */
    readonly refresh: Effect.Effect<void>;
    /** The same without touching the notice: for `Live`. */
    readonly refreshQuietly: Effect.Effect<void>;
    /** Starts connecting the workspace on screen: opens Slack in the system browser. */
    connect(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** A finish code, with its attempt, from a `<scheme>://slack` link (`appLinks.ts`). */
    receiveCode(code: SlackFinishCode): Effect.Effect<void>;
    /** A finish code pasted in the window, read with `readPastedSlackCode`. */
    pasteCode(text: string): Effect.Effect<void>;
    /** Finishes again with the code a finish could not send. */
    readonly tryAgain: Effect.Effect<void>;
    /** Stops waiting for the browser. */
    readonly cancelConnect: Effect.Effect<void>;
    /** Disconnects the workspace on screen from Slack. */
    disconnect(accountId: string, workspaceId: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Slack") {
  static readonly layer = (settings: SlackSettings) => Layer.effect(Slack, makeSlack(settings));
}

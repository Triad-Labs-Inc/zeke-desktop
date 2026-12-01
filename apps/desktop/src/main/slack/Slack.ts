import {
  type DesktopBuild,
  isSlackAuthorizeUrl,
  NotSignedIn,
  SlackAlreadyConnected,
  type SlackConnection,
  SlackConnectNotFound,
  SlackNotSetUp,
  SlackTeamTaken,
  type SlackView,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import { describeFailure, findSession, sessionNotices } from "../accounts/accountSessions.ts";
import { refusalSentence } from "../serverRefusals.ts";
import { type SlackCallFailure, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { readPastedSlackCode } from "./slackCode.ts";
import {
  finishLoad,
  followSelection,
  isOnScreen,
  noSlack,
  type SlackState,
  slackForView,
  type StartedSlackLoad,
  startLoad,
  withConnection,
} from "./slackLists.ts";

/**
 * The selected workspace's Slack connection (Settings › Slack), and
 * connecting and disconnecting it. It follows the selection
 * (`Workspaces.follow`) like `Members`, with its rules (`slackLists.ts`):
 * only a `signed-in` account's token, late answers dropped, a failed load
 * kept as `unreachable`, a 401 handed to `Accounts`, and actions that name
 * the workspace and do nothing once it is off screen.
 *
 * Connecting: the server answers Slack's address, which opens in the
 * system browser; Slack's page then opens the app with a finish code
 * (`<scheme>://slack#code=…`, `receiveCode`), or the person pastes it
 * (`pasteCode`), and the app finishes with the token of the account that
 * started, so only that person's app can finish it. The code never
 * reaches the window or a log line.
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
} as const;

/** The notice for a failed Slack call. */
const noticeFor = (failure: SlackCallFailure) => {
  if (failure instanceof NotSignedIn) return slackNotices.signInAgain;
  if (failure instanceof SlackNotSetUp) return slackNotices.notSetUp;
  if (failure instanceof SlackConnectNotFound) return slackNotices.codeNotValid;
  if (failure instanceof SlackTeamTaken) return slackNotices.teamTaken;
  if (failure instanceof SlackAlreadyConnected) return slackNotices.alreadyConnected;
  if (failure instanceof WorkspaceActionNotAllowed) {
    return refusalSentence(failure) ?? slackNotices.notAllowed;
  }
  if (failure instanceof WorkspaceNotFound) return slackNotices.notDone;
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
          current.started?.accountId === accountId && current.started.workspaceId === workspaceId;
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
          started: { accountId, workspaceId, stage: "opening" },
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
        yield* updateState((current) => {
          if (!isThisStart(current)) {
            // Another connection started while the browser opened.
            return current;
          }
          return Result.isSuccess(opened)
            ? { ...current, started: { accountId, workspaceId, stage: "waiting" } }
            : { ...current, started: undefined, notice: slackNotices.browserNotOpened };
        });
      });

    /**
     * The sessions to finish a code with, in order: the account that
     * started here, then the account on screen, then every other signed-in
     * account (a code from another account's attempt is refused for the
     * rest, and changes nothing).
     */
    const finishSessions = Effect.gen(function* () {
      const current = yield* Ref.get(state);
      const sessions = yield* accounts.signedInSessions;
      const preferred = [current.started?.accountId, current.target?.accountId];
      return [...sessions].toSorted(
        (left, right) => rankIn(preferred, left.accountId) - rankIn(preferred, right.accountId),
      );
    });

    /** Finishes with `code`, trying each signed-in account as {@link finishSessions} orders them. */
    const finishWith = (code: string) =>
      Effect.gen(function* () {
        yield* updateState((current) => ({
          ...current,
          notice: null,
          heldCode: undefined,
          started:
            current.started === undefined
              ? current.target === undefined
                ? undefined
                : {
                    accountId: current.target.accountId,
                    workspaceId: current.target.workspaceId,
                    stage: "finishing",
                  }
              : { ...current.started, stage: "finishing" },
        }));
        const sessions = yield* finishSessions;
        if (sessions.length === 0) {
          yield* updateState((current) => ({
            ...current,
            started: undefined,
            notice: slackNotices.signInAgain,
          }));
          return;
        }
        let failure: SlackCallFailure | undefined;
        for (const session of sessions) {
          const answer = yield* server.finishSlackConnect(session.token, code).pipe(Effect.result);
          if (Result.isSuccess(answer)) {
            const finished = answer.success;
            yield* updateState((current) => ({
              ...withConnection(
                current,
                session.accountId,
                finished.workspaceId,
                fieldsOf(finished.connection),
              ),
              started: undefined,
              notice: null,
            }));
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
        const waitsForTryAgain = last instanceof ServerUnreachable;
        yield* updateState((current) => ({
          ...current,
          // A finish that did not reach the server keeps its code for Try
          // again; any other answer ends the attempt here.
          started:
            waitsForTryAgain && current.started !== undefined
              ? { ...current.started, stage: "waiting" }
              : undefined,
          heldCode: waitsForTryAgain ? code : undefined,
          notice: noticeFor(last),
        }));
      }).pipe(Semaphore.withPermit(finishLock));

    const pasteCode = (text: string) =>
      Effect.gen(function* () {
        const code = readPastedSlackCode(text)?.code;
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
      notice: null,
    }));

    const disconnect = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        yield* updateState((current) => ({ ...current, disconnecting: true }));
        const answer = yield* server
          .disconnectSlack(session.token, workspaceId)
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* updateState((current) => ({
            ...withConnection(current, accountId, workspaceId, fieldsOf(answer.success)),
            disconnecting: false,
          }));
          return;
        }
        yield* Effect.logWarning(`Disconnecting Slack failed: ${describeFailure(answer.failure)}`);
        yield* updateState((current) => ({
          ...current,
          disconnecting: false,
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
    /** A finish code from a `<scheme>://slack` link (`appLinks.ts`). */
    receiveCode(code: string): Effect.Effect<void>;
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

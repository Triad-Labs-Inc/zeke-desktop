import {
  type DesktopBuild,
  isSlackAuthorizeUrl,
  type MatchSlackPersonRequest,
  NotSignedIn,
  type SlackAutoSyncAction,
  type SlackConnection,
  SlackConnectNotFound,
  type SlackConnectPurpose,
  type SlackLinkChoicesView,
  type SlackLinkTarget,
  SlackNotConnected,
  SlackSharedChannelsScopesMissing,
  type SlackView,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Context, Effect, Layer, Ref, Result, Semaphore } from "effect";
import type { SlackDmLinkActionResult } from "../../ipc.ts";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import { describeFailure, findSession, isUnconfirmed } from "../accounts/accountSessions.ts";
import { type SlackCallFailure, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { readPastedSlackCode, type SlackFinishCode } from "./slackCode.ts";
import {
  botStateChanged,
  codeKeyOf,
  finishLoad,
  followSelection,
  type HeldCode,
  heldCodeOnScreen,
  isOnScreen,
  type KnownAttempt,
  isQuietNotFound,
  knownAttemptOf,
  noSlack,
  type ReceivedCode,
  type SlackState,
  slackForView,
  type StartedConnect,
  type StartedSlackLoad,
  startLoad,
  withActionFailed,
  withActionOut,
  withAttemptStarted,
  withConnection,
  withFinished,
  withFinishFailed,
  withoutActionFailure,
  withoutHeldCode,
  workspaceKey,
} from "./slackLists.ts";
import { makeAutoSyncActions } from "./slackAutoSyncActions.ts";
import { makeChannelsActions } from "./slackChannelsActions.ts";
import { makeSlackDmControl } from "./slackDmControl.ts";
import { noticeFor, sharedChannelsToggleNoticeFor, slackNotices } from "./slackNotices.ts";
import { makePeopleActions } from "./slackPeopleActions.ts";
import type { PeopleShow } from "./slackPeopleLists.ts";

export { slackNotices } from "./slackNotices.ts";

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
 * `receiveCode`), or the person pastes the code (`pasteCode`).
 *
 * Which accounts a code is sent with (`sendersFor`):
 *
 * - A link of an attempt this run started: only the account that started
 *   it, once.
 * - Any other code (pasted, or a link of an attempt this run does not
 *   know: started before a restart or on another computer): every
 *   signed-in account in turn, the account whose workspace is on screen
 *   first, then the account of the connection waiting here, then the
 *   others, stopping at the first answer that is not "not found". The
 *   server's answer names the workspace it connected.
 *
 * Sending a code with several accounts is safe. The server finishes an
 * attempt only for the person who started it, with that person's own
 * session (`POST /api/slack/connect/finish`); for anyone else the code is
 * "not found", exactly as an unknown code, and changes nothing. The code
 * tells another account nothing it did not have: the request carries only
 * the code, and the answer to another person is that one "not found". And
 * every account goes to one server: a run talks to the one server of
 * `serverAddress.ts`, and accounts are kept per server, so a code never
 * leaves the server whose page showed it.
 *
 * A code waits in memory (`pendingCode`) while an account it may need is
 * not confirmed: for an attempt this run started, its account; for any
 * other code, any stored account that is being checked or could not be
 * reached (`Accounts` checks an unreachable one again by itself), since
 * the code may be that account's and the others would answer "not found".
 * It is sent at the next accounts change that leaves none unconfirmed
 * (`Accounts.follow`): a cold start from the link, offline, a check after
 * a 401. It is read and cleared under the finish lock, so one code is sent
 * once however many changes arrive together. The code never reaches the
 * window or a log line.
 *
 * The person's own account connects the same way (`connect` with
 * `own`), and disconnects alone (`disconnectOwn`). The People tab
 * (`slackPeopleActions.ts`) is held only while the window shows it
 * (`setPeopleShown`), and an owner or admin matches a person by hand
 * (`matchPerson`) or reads the people from Slack again
 * (`refreshFromSlack`). The Channels tab (`slackChannelsActions.ts`) is
 * held the same way (`setChannelsShown`), and an owner or admin links a
 * Slack channel to a new or an existing Zeke channel (`linkChannel`) or
 * turns a link off (`unlinkChannel`), choosing among the channels the
 * server offers (`slackLinkChoices`); the row takes the server's answer
 * at once, and the tab and the connection load again after it.
 *
 * "Auto-sync new channels" (`slackAutoSyncActions.ts`): an owner or admin
 * turns it on or off (`setAutoSync`), and its list of held and
 * auto-synced channels is held only while the window shows Settings ›
 * Slack to someone who may change it (`setAutoSyncShown`), where they
 * link a held channel to the Zeke channel of its name, create it under
 * another name, dismiss it, or Undo an auto-synced one (`decideAutoSync`).
 *
 * `Live` calls `refreshQuietly` on a `SlackChanged` notice, and after each
 * live open and passed check, which loads the People and Channels tabs'
 * searches again too while the window shows them; the window asks again
 * on focus while it shows Settings › Slack.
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

/** Where `accountId` comes in `preferred`; after all of them when it is not there. */
const rankIn = (preferred: ReadonlyArray<string | undefined>, accountId: string) => {
  const index = preferred.indexOf(accountId);
  return index === -1 ? preferred.length : index;
};

/** `sessions` in the order of `preferred`, the others after them as they were. */
export const sessionsInOrder = (
  sessions: ReadonlyArray<SignedInSession>,
  preferred: ReadonlyArray<string | undefined>,
) =>
  [...sessions].toSorted(
    (left, right) => rankIn(preferred, left.accountId) - rankIn(preferred, right.accountId),
  );

/** The connection's fields, without the server's tag. */
const fieldsOf = ({ _tag: _ignored, ...fields }: SlackConnection) => fields;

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
    // One workspace-connection mutation at a time per account and workspace,
    // so overlapping actions (e.g. start then stop DM sync, or disconnect)
    // run in request order and a delayed earlier response cannot overwrite a
    // newer state.
    const actionLocks = new Map<string, Semaphore.Semaphore>();
    const actionLocksLock = yield* Semaphore.make(1);
    const withWorkspaceActionLock = <A, E>(
      accountId: string,
      workspaceId: string,
      effect: Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        const key = workspaceKey(accountId, workspaceId);
        const lock = yield* Semaphore.withPermit(actionLocksLock)(
          Effect.gen(function* () {
            const existing = actionLocks.get(key);
            if (existing !== undefined) {
              return existing;
            }
            const created = yield* Semaphore.make(1);
            actionLocks.set(key, created);
            return created;
          }),
        );
        return yield* Semaphore.withPermit(lock)(effect);
      });

    const view: Effect.Effect<SlackView> = Ref.get(state).pipe(
      Effect.map((current) => ({
        _tag: "SlackView" as const,
        workspace: slackForView(current),
        notice: current.notice,
      })),
    );

    const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

    /**
     * Those that follow the Zeke Sync bot (`followBot`): told when the
     * bot's state changes in the connection on screen, and after "Add
     * Zeke Sync" worked, since the channel list's `botPosts` follows it.
     */
    const botFollowers: Array<Effect.Effect<void>> = [];
    const tellBotFollowers = Effect.forEach(botFollowers, (follower) => follower, {
      discard: true,
    });

    const modifyState = <A>(modify: (current: SlackState) => readonly [A, SlackState]) =>
      Ref.modify(state, (current) => {
        const [answer, next] = modify(current);
        return [[answer, botStateChanged(current, next)] as const, next];
      }).pipe(
        Effect.tap(() => publish),
        Effect.tap(([, botChanged]) => (botChanged ? tellBotFollowers : Effect.void)),
        Effect.map(([answer]) => answer),
      );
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
      // The tabs' first pages, if the window asked while they could not start.
      yield* Effect.forkIn(people.loadWanted, scope);
      yield* Effect.forkIn(channels.loadWanted, scope);
      yield* Effect.forkIn(autoSync.loadWanted, scope);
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

    const connect = (
      accountId: string,
      workspaceId: string,
      purpose: SlackConnectPurpose = "workspace",
      emoji = false,
      dms = false,
      sharedChannels = false,
    ) =>
      Effect.gen(function* () {
        const askSharedChannels = purpose === "workspace" && sharedChannels;
        const openingStart: StartedConnect = {
          accountId,
          workspaceId,
          attemptId: undefined,
          stage: "opening",
          purpose,
          ...(askSharedChannels ? { sharedChannels: true } : {}),
        };
        /** Whether the connection in progress is still this start's exact instance. */
        const isThisStart = (current: SlackState) => current.started === openingStart;
        /**
         * Ends this start's connection, and only it: a connection started
         * for another workspace (or a newer start for the same one) keeps going.
         */
        const endThisStart = (current: SlackState): SlackState =>
          isThisStart(current) ? { ...current, started: undefined } : current;
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        yield* updateState((current) => {
          const cleared = askSharedChannels
            ? withoutActionFailure(current, "switchingSharedChannels", accountId, workspaceId)
            : current;
          return {
            ...withoutHeldCode(cleared, workspaceKey(accountId, workspaceId)),
            started: openingStart,
          };
        });
        const answer = yield* server
          .startSlackConnect(
            session.token,
            workspaceId,
            build,
            purpose,
            emoji,
            dms,
            askSharedChannels,
          )
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(
            `Starting a Slack connection failed: ${describeFailure(answer.failure)}`,
          );
          yield* updateState((current) => ({
            ...endThisStart(current),
            notice: noticeFor(
              answer.failure,
              purpose === "own" ? slackNotices.notAllowedOwn : slackNotices.notAllowed,
            ),
          }));
          yield* afterRefusal(session, workspaceId, answer.failure);
          return;
        }
        // A late answer, for a workspace no longer on screen or a superseded
        // start, opens nothing.
        const beforeOpen = yield* Ref.get(state);
        if (!isThisStart(beforeOpen) || !isOnScreen(beforeOpen, accountId, workspaceId)) {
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
          purpose,
          ...(askSharedChannels ? { sharedChannels: true } : {}),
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
     * Who to send a code with now (the header's rules): the account of its
     * attempt alone; else every signed-in account, the one on screen
     * first, then the waiting connection's. `wait` while an account it may
     * need is not confirmed yet.
     */
    const sendersFor = (attempt: KnownAttempt | undefined) =>
      Effect.gen(function* (): Effect.fn.Return<Senders> {
        if (attempt !== undefined) {
          const lookup = yield* findSession(accounts, attempt.accountId);
          if (lookup.found) {
            return { kind: "send", sessions: [lookup.session] };
          }
          return lookup.notice === slackNotices.notReady
            ? { kind: "wait" }
            : { kind: "refuse", notice: lookup.notice };
        }
        const someUnconfirmed = (yield* accounts.view).accounts.some((account) =>
          isUnconfirmed(account.status),
        );
        if (someUnconfirmed) {
          return { kind: "wait" };
        }
        const sessions = yield* accounts.signedInSessions;
        if (sessions.length === 0) {
          return { kind: "refuse", notice: slackNotices.signInAgain };
        }
        const current = yield* Ref.get(state);
        return {
          kind: "send",
          sessions: sessionsInOrder(sessions, [
            current.target?.accountId,
            current.started?.accountId,
          ]),
        };
      });

    /** Sends `code` with each of `sessions` until one finishes it or refuses it for good. */
    const sendCode = (code: HeldCode, sessions: ReadonlyArray<SignedInSession>) =>
      Effect.gen(function* () {
        yield* updateState((current) => ({
          ...withoutHeldCode(current, code.key),
          notice: null,
          finishing: { attempt: code.attempt, purpose: code.purpose },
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
                withFinished(current, code, session.accountId, finished.workspaceId),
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
        const quiet =
          last instanceof SlackConnectNotFound && isQuietNotFound(yield* Ref.get(state), code);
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
     * while an account it may need is not confirmed; sent once it is. Run
     * under the finish lock.
     */
    const finishLocked = (code: ReceivedCode) =>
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
        if (senders.kind === "refuse") {
          yield* setNotice(senders.notice);
          return;
        }
        yield* sendCode({ ...code, attempt, key: codeKeyOf(current, attempt) }, senders.sessions);
      });

    /**
     * Finishes with a code that just arrived. The same code waiting for the
     * accounts stops waiting, so it is not sent twice; another code waiting
     * keeps waiting (it may be another account's), unless this one waits
     * too and takes its place.
     */
    const finishWith = (code: ReceivedCode) =>
      updateState((current) =>
        current.pendingCode?.code === code.code ? { ...current, pendingCode: undefined } : current,
      ).pipe(Effect.andThen(finishLocked(code)), Semaphore.withPermit(finishLock));

    /**
     * Sends the code that waited for the accounts, once they allow it. Read
     * and cleared under the lock, so changes that arrive together send it
     * once: the first takes it, the others find none.
     */
    const finishPending = Effect.gen(function* () {
      const pending = yield* modifyState(
        (current) => [current.pendingCode, { ...current, pendingCode: undefined }] as const,
      );
      if (pending !== undefined) {
        yield* finishLocked(pending);
      }
    }).pipe(Semaphore.withPermit(finishLock));

    const pasteCode = (text: string, purpose?: SlackConnectPurpose) =>
      Effect.gen(function* () {
        const code = readPastedSlackCode(text);
        if (code === undefined) {
          yield* setNotice(slackNotices.notACode);
          return;
        }
        yield* finishWith({ ...code, via: "paste", ...(purpose === undefined ? {} : { purpose }) });
      });

    /** Sends again the code held for the workspace on screen. */
    const tryAgain = Effect.gen(function* () {
      const held = heldCodeOnScreen(yield* Ref.get(state));
      if (held !== undefined) {
        yield* finishWith({
          code: held.code,
          attemptId: held.attemptId,
          via: held.via,
          ...(held.purpose === undefined ? {} : { purpose: held.purpose }),
        });
      }
    });

    const cancelConnect = updateState((current) => ({
      ...withoutHeldCode(current, codeKeyOf(current, undefined)),
      started: undefined,
      pendingCode: undefined,
      notice: null,
    }));

    /**
     * Runs an action on the workspace on screen that answers its
     * connection (disconnecting the workspace, disconnecting the person's
     * own account, Refresh from Slack, turning "New Slack channels" or
     * workspace DM policy, or starting/stopping personal DM sync),
     * serialized per account and workspace and kept out for that workspace
     * meanwhile. If a connection reload started while the call was in
     * flight, the action triggers a fresh reload instead of installing a
     * potentially older snapshot. Workspace disconnect reports failure as
     * the page notice; other actions keep it on their row (`withActionFailed`).
     */
    const runWorkspaceAction = (
      action:
        | "disconnecting"
        | "disconnectingAccount"
        | "refreshing"
        | "switchingAutoSync"
        | "switchingDmPolicy"
        | "switchingDmSync"
        | "switchingSharedChannels",
      accountId: string,
      workspaceId: string,
      call: (token: string) => Effect.Effect<SlackConnection, SlackCallFailure>,
      failed: {
        readonly log: string;
        readonly notAllowed?: string;
        readonly on?: boolean;
        readonly removeCopies?: boolean;
      },
    ) =>
      withWorkspaceActionLock(
        accountId,
        workspaceId,
        Effect.gen(function* () {
          yield* setNotice(null);
          const session = yield* sessionFor(accountId, workspaceId);
          if (session === undefined) {
            return;
          }
          yield* updateState((current) =>
            withActionOut(current, action, accountId, workspaceId, true),
          );
          const loadBefore = (yield* Ref.get(state)).lastLoad;
          const answer = yield* call(session.token).pipe(Effect.result);
          if (Result.isSuccess(answer)) {
            const needsReload = yield* modifyState((current) => {
              const cleared = withActionOut(current, action, accountId, workspaceId, false);
              if (current.lastLoad !== loadBefore) {
                return [isOnScreen(current, accountId, workspaceId), cleared] as const;
              }
              return [
                false,
                withConnection(cleared, accountId, workspaceId, fieldsOf(answer.success)),
              ] as const;
            });
            if (needsReload) {
              yield* reload;
            }
            return;
          }
          yield* Effect.logWarning(`${failed.log}: ${describeFailure(answer.failure)}`);
          yield* updateState((current) => {
            const cleared = withActionOut(current, action, accountId, workspaceId, false);
            if (action === "disconnecting") {
              return {
                ...cleared,
                notice: isOnScreen(current, accountId, workspaceId)
                  ? noticeFor(answer.failure)
                  : current.notice,
              };
            }
            const sharedChannelsMissing =
              action === "switchingSharedChannels" &&
              answer.failure instanceof ServerUnreachable &&
              answer.failure.reason === "unexpected-answer";
            return withActionFailed(cleared, action, accountId, workspaceId, {
              notice:
                action === "switchingSharedChannels"
                  ? sharedChannelsToggleNoticeFor(answer.failure)
                  : noticeFor(answer.failure, failed.notAllowed),
              canRetry: answer.failure instanceof ServerUnreachable && !sharedChannelsMissing,
              ...(failed.on === undefined ? {} : { on: failed.on }),
              ...(failed.removeCopies === undefined ? {} : { removeCopies: failed.removeCopies }),
            });
          });
          if (
            action === "switchingSharedChannels" &&
            (answer.failure instanceof SlackSharedChannelsScopesMissing ||
              answer.failure instanceof SlackNotConnected ||
              answer.failure instanceof WorkspaceActionNotAllowed) &&
            isOnScreen(yield* Ref.get(state), accountId, workspaceId)
          ) {
            yield* reload;
          }
          yield* afterRefusal(session, workspaceId, answer.failure);
        }),
      );

    const disconnect = (accountId: string, workspaceId: string) =>
      runWorkspaceAction(
        "disconnecting",
        accountId,
        workspaceId,
        (token) => server.disconnectSlack(token, workspaceId),
        { log: "Disconnecting Slack failed" },
      );

    const disconnectOwn = (accountId: string, workspaceId: string, removeCopies = false) =>
      runWorkspaceAction(
        "disconnectingAccount",
        accountId,
        workspaceId,
        (token) => server.disconnectSlackAccount(token, workspaceId, removeCopies),
        { log: "Disconnecting a Slack account failed", removeCopies },
      );

    // The read goes on at the server; its `SlackChanged` loads the rest.
    const refreshFromSlack = (accountId: string, workspaceId: string) =>
      runWorkspaceAction(
        "refreshing",
        accountId,
        workspaceId,
        (token) => server.refreshSlackPeople(token, workspaceId),
        { log: "Refreshing Slack's people failed", notAllowed: slackNotices.notAllowedPeople },
      );

    const people = makePeopleActions({
      server,
      getState: Ref.get(state),
      modifyState,
      updateState,
      sessionFor,
      afterRefusal,
    });

    const channels = makeChannelsActions({
      server,
      getState: Ref.get(state),
      modifyState,
      updateState,
      sessionFor,
      afterRefusal,
      reloadConnection: reload,
      inBackground: (effect) => Effect.forkIn(effect, scope).pipe(Effect.asVoid),
      botAdded: tellBotFollowers,
    });

    const autoSync = makeAutoSyncActions({
      server,
      getState: Ref.get(state),
      modifyState,
      updateState,
      sessionFor,
      afterRefusal,
      reloadConnection: reload,
      reloadChannels: channels.reloadChannels,
      inBackground: (effect) => Effect.forkIn(effect, scope).pipe(Effect.asVoid),
    });

    // The list loads again after it: what auto-sync holds may follow the switch.
    const setAutoSync = (accountId: string, workspaceId: string, on: boolean) =>
      runWorkspaceAction(
        "switchingAutoSync",
        accountId,
        workspaceId,
        (token) => server.setSlackAutoSync(token, workspaceId, on),
        {
          log: "Turning Slack's auto-sync failed",
          notAllowed: slackNotices.notAllowedAutoSync,
          on,
        },
      ).pipe(Effect.andThen(Effect.forkIn(autoSync.reloadAutoSync, scope)), Effect.asVoid);

    const dmControl = makeSlackDmControl({ server, sessionFor });

    const setDmPolicy = (accountId: string, workspaceId: string, allowed: boolean) =>
      runWorkspaceAction(
        "switchingDmPolicy",
        accountId,
        workspaceId,
        (token) => server.setSlackDmPolicy(token, workspaceId, allowed),
        {
          log: "Changing Slack DM policy failed",
          notAllowed: slackNotices.notAllowedDmPolicy,
          on: allowed,
        },
      );

    const startDmSync = (accountId: string, workspaceId: string) =>
      runWorkspaceAction(
        "switchingDmSync",
        accountId,
        workspaceId,
        (token) => server.startSlackDmSync(token, workspaceId),
        { log: "Starting Slack DM sync failed", on: true },
      );

    const stopDmSync = (accountId: string, workspaceId: string, removeCopies: boolean) =>
      runWorkspaceAction(
        "switchingDmSync",
        accountId,
        workspaceId,
        (token) => server.stopSlackDmSync(token, workspaceId, removeCopies),
        { log: "Stopping Slack DM sync failed", on: false, removeCopies },
      );

    const setSharedChannels = (accountId: string, workspaceId: string, enabled: boolean) =>
      runWorkspaceAction(
        "switchingSharedChannels",
        accountId,
        workspaceId,
        (token) => server.setSlackSharedChannels(token, workspaceId, enabled),
        {
          log: "Changing Slack shared channels failed",
          notAllowed: slackNotices.notAllowedSharedChannels,
          on: enabled,
        },
      );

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
        // Only while the window shows each tab: hidden, none are held.
        yield* people.reloadPeople;
        yield* channels.reloadChannels;
        yield* autoSync.reloadAutoSync;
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
      receiveCode: (code) => finishWith({ ...code, via: "link" }),
      pasteCode,
      tryAgain,
      cancelConnect,
      disconnect,
      disconnectOwn,
      refreshFromSlack,
      searchPeople: people.searchPeople,
      morePeople: people.morePeople,
      setPeopleShown: people.setPeopleShown,
      matchPerson: people.matchPerson,
      searchChannels: channels.searchChannels,
      moreChannels: channels.moreChannels,
      setChannelsShown: channels.setChannelsShown,
      linkChannel: channels.linkChannel,
      slackLinkChoices: channels.linkChoices,
      unlinkChannel: channels.unlinkChannel,
      addBot: channels.addBot,
      loadAutoSync: autoSync.loadAutoSync,
      setAutoSyncShown: autoSync.setAutoSyncShown,
      setAutoSync,
      decideAutoSync: autoSync.decide,
      setDmPolicy,
      startDmSync,
      stopDmSync,
      stopChannelDmSync: dmControl.stopChannelDmSync,
      resumeChannelDmSync: dmControl.resumeChannelDmSync,
      setSharedChannels,
      followBot: (follower: Effect.Effect<void>) =>
        Effect.sync(() => {
          botFollowers.push(follower);
        }),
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
    /**
     * Starts connecting the workspace on screen, or the person's own
     * account there (`own`): opens Slack in the system browser. `emoji`
     * also asks Slack for leave to read the workspace's custom emoji (an
     * owner's or admin's own account, for Settings › Emoji's import).
     */
    connect(
      accountId: string,
      workspaceId: string,
      purpose?: SlackConnectPurpose,
      emoji?: boolean,
      dms?: boolean,
      sharedChannels?: boolean,
    ): Effect.Effect<void>;
    /** A finish code, with its attempt, from a `<scheme>://slack` link (`appLinks.ts`). */
    receiveCode(code: SlackFinishCode): Effect.Effect<void>;
    /**
     * A finish code pasted in the window, read with `readPastedSlackCode`;
     * `purpose`: what the row it was pasted in connects.
     */
    pasteCode(text: string, purpose?: SlackConnectPurpose): Effect.Effect<void>;
    /** Finishes again with the code a finish could not send. */
    readonly tryAgain: Effect.Effect<void>;
    /** Stops waiting for the browser. */
    readonly cancelConnect: Effect.Effect<void>;
    /** Disconnects the workspace on screen from Slack. */
    disconnect(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Disconnects the person's own Slack account in the workspace on screen. */
    disconnectOwn(
      accountId: string,
      workspaceId: string,
      removeCopies?: boolean,
    ): Effect.Effect<void>;
    /** Reads the people from Slack again (owners and admins). */
    refreshFromSlack(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * Loads the first page of the Members tab with a filter, or the Apps
     * tab (`show`), for `query` (empty for everyone).
     */
    searchPeople(
      accountId: string,
      workspaceId: string,
      query: string,
      show: PeopleShow,
    ): Effect.Effect<void>;
    /** Loads the People tab's next page. */
    morePeople(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** The window shows the People tab of the workspace on screen, or no longer does. */
    setPeopleShown(accountId: string, workspaceId: string, shown: boolean): Effect.Effect<void>;
    /** An owner's or admin's choice for a Slack person: a member, "Not in Zeke" or automatic. */
    matchPerson(
      accountId: string,
      workspaceId: string,
      personId: string,
      choice: MatchSlackPersonRequest,
    ): Effect.Effect<void>;
    /** Loads the Channels tab's first page for `query` (empty for everyone). */
    searchChannels(accountId: string, workspaceId: string, query: string): Effect.Effect<void>;
    /** Loads the Channels tab's next page. */
    moreChannels(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** The window shows the Channels tab of the workspace on screen, or no longer does. */
    setChannelsShown(accountId: string, workspaceId: string, shown: boolean): Effect.Effect<void>;
    /** Links a Slack channel (the tab's `id`) to a new or an existing channel (owners and admins). */
    linkChannel(
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
      target: SlackLinkTarget,
    ): Effect.Effect<void>;
    /** Turns the link `linkId` of Slack channel `slackChannelId` off (owners and admins). */
    unlinkChannel(
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
      linkId: string,
    ): Effect.Effect<void>;
    /**
     * "Add Zeke Sync" for the link `linkId` of Slack channel
     * `slackChannelId` (owners and admins, where the row offers it).
     */
    addBot(
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
      linkId: string,
    ): Effect.Effect<void>;
    /** Loads auto-sync's list of the workspace on screen (owners and admins). */
    loadAutoSync(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** The window shows auto-sync's list of the workspace on screen, or no longer does. */
    setAutoSyncShown(accountId: string, workspaceId: string, shown: boolean): Effect.Effect<void>;
    /** Turns "New Slack channels" on or off (owners and admins). */
    setAutoSync(accountId: string, workspaceId: string, on: boolean): Effect.Effect<void>;
    /** Turns workspace "Allow direct message sync" on or off (owners and admins). */
    setDmPolicy(accountId: string, workspaceId: string, allowed: boolean): Effect.Effect<void>;
    /** Starts personal Slack DM sync for the signed-in member. */
    startDmSync(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Stops personal Slack DM sync for the signed-in member, optionally removing copies. */
    stopDmSync(accountId: string, workspaceId: string, removeCopies: boolean): Effect.Effect<void>;
    /** Stops Slack sync for a single DM conversation (keeping its history in Zeke). */
    stopChannelDmSync(
      accountId: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<SlackDmLinkActionResult>;
    /** Resumes Slack sync for a single DM conversation previously stopped by this member. */
    resumeChannelDmSync(
      accountId: string,
      workspaceId: string,
      channelId: string,
    ): Effect.Effect<SlackDmLinkActionResult>;
    /** Turns workspace "Shared channels (Slack Connect)" on or off (owners and admins). */
    setSharedChannels(
      accountId: string,
      workspaceId: string,
      enabled: boolean,
    ): Effect.Effect<void>;
    /**
     * Decides for a held or auto-synced Slack channel (the tab's `id`):
     * link, create under a name, dismiss, or Undo (owners and admins).
     */
    decideAutoSync(
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
      action: SlackAutoSyncAction,
    ): Effect.Effect<void>;
    /**
     * Runs `follower` whenever the Zeke Sync bot's state changes in the
     * connection on screen, and after "Add Zeke Sync" worked: for `Live`,
     * which loads the channel list again (its `botPosts`), whatever a
     * notice said.
     */
    followBot(follower: Effect.Effect<void>): Effect.Effect<void>;
    /** The Zeke channels the link dialog offers for Slack channel `slackChannelId`, from the server. */
    slackLinkChoices(
      accountId: string,
      workspaceId: string,
      slackChannelId: string,
    ): Effect.Effect<SlackLinkChoicesView>;
  }
>()("@zeke/desktop/Slack") {
  static readonly layer = (settings: SlackSettings) => Layer.effect(Slack, makeSlack(settings));
}

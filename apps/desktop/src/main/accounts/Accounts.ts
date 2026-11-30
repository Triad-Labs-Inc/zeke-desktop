import {
  type AccountsView,
  type DesktopBuild,
  desktopBuildQueryParameter,
  desktopClientId,
  NotSignedIn,
  signInPagePath,
} from "@zeke/shared";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Random,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import {
  type AccountChecks,
  finishCheck,
  forget,
  isChecking,
  isConfirmed,
  isLatestCheck,
  isUnreachable,
  isWrongAccount,
  markSignedIn,
  markWrongAccount,
  noChecks,
  recheckPause,
  startChecks,
  statusOf,
} from "./accountChecks.ts";
import { Cache } from "../cache/Cache.ts";
import { AccountStore, type Persisted, type StoredAccount } from "./AccountStore.ts";
import { makeSignInSecrets, type SignInSecrets } from "./pkce.ts";
import { ServerApi, type ServerUnreachable, SignInCodeRejected } from "../ServerApi.ts";
import type { SignInCodeContents } from "./signInCode.ts";

/**
 * Sign-in and the accounts on this computer, as the window can ask for
 * them. Every action reports its problems in the view's `notice`, as a plain
 * sentence, because a sign-in can also finish from a link the operating
 * system delivers, where nobody waits for an answer.
 *
 * Sign-in through the browser:
 *
 * 1. `startSignIn` makes a PKCE verifier and a state, kept here only, and
 *    opens the server's sign-in page in the system browser with the
 *    challenge and the state in its address.
 * 2. After Google, the page sends the browser to
 *    `<scheme>://auth/callback#token=<code>`. The operating system hands
 *    the link to the app (`appLinks.ts`), or the person pastes the code
 *    the page shows. Both reach `completeSignIn`.
 * 3. `completeSignIn` checks the code belongs to the pending sign-in and
 *    exchanges it with the verifier for a session of the app's own.
 *
 * Only one sign-in waits at a time: starting another replaces it, and a
 * code for the replaced one is refused. A pending sign-in expires, so an
 * abandoned browser tab does not leave the app waiting forever.
 */

/**
 * Opens an address in the person's default browser (or mail app, for a
 * `mailto:` link in a message): the sign-in page, and links in messages.
 */
export class SystemBrowser extends Context.Service<
  SystemBrowser,
  { open(url: string): Effect.Effect<void, BrowserNotOpened> }
>()("@zeke/desktop/SystemBrowser") {}

export class BrowserNotOpened extends Schema.TaggedError<
  BrowserNotOpened,
  { readonly brand: unique symbol }
>()("BrowserNotOpened", {}) {}

/** Hears about every change, to pass it on to the window. */
export class AccountsListener extends Context.Service<
  AccountsListener,
  { changed(view: AccountsView): Effect.Effect<void> }
>()("@zeke/desktop/AccountsListener") {}

export interface AccountsSettings {
  readonly build: DesktopBuild;
  /** From `serverAddress.ts`; `undefined` when this run has no server. */
  readonly serverAddress: string | undefined;
  /**
   * From `serverAddress.ts`: why this run has no server, when the person
   * gave an address that is not valid. It is the first notice, and the one
   * a sign-in gets in place of `notices.noServer`.
   */
  readonly serverProblem?: string | undefined;
  /** How long a sign-in waits for its code. */
  readonly pendingSignInLifetime: Duration.Input;
}

/**
 * Ten minutes: time to choose a Google account, plus the five minutes the
 * server's code lives after Google returns.
 */
export const defaultPendingSignInLifetime = Duration.minutes(10);

/** What people read when something goes wrong. No token, code or detail. */
export const notices = {
  noServer: "This copy of Zeke has no server to sign in to.",
  browserNotOpened: "Zeke could not open your browser. Try again.",
  notWaiting: "Zeke was not waiting for a sign-in. Choose Sign in with Google to start again.",
  expired: "The sign-in took too long. Choose Sign in with Google to start again.",
  notACode: "That is not a Zeke sign-in code. Copy the code from your browser again.",
  otherAttempt:
    "That code is from an earlier sign-in. Use the code from the browser tab Zeke opened last.",
  spentCode:
    "That code has expired or was already used. Choose Sign in with Google to start again.",
  refusedCode: "The server did not accept that code. Choose Sign in with Google to start again.",
  unfinished: "The server did not finish the sign-in. Choose Sign in with Google to start again.",
  unreachable: "Zeke could not reach the server. Check your connection, then paste the code again.",
  notSaved: "Zeke could not save your accounts on this computer. They will last until you quit.",
} as const;

/** The sign-in page's address, with the values the Electron plugin reads. */
export const signInPageAddress = (
  serverAddress: string,
  build: DesktopBuild,
  secrets: SignInSecrets,
) => {
  const url = new URL(signInPagePath, serverAddress);
  url.searchParams.set("client_id", desktopClientId);
  url.searchParams.set("code_challenge", secrets.codeChallenge);
  url.searchParams.set("state", secrets.state);
  // Without it the page returns to the installed app's scheme.
  if (build === "development") {
    url.searchParams.set(desktopBuildQueryParameter, "development");
  }
  return url.toString();
};

interface PendingSignIn {
  readonly secrets: SignInSecrets;
  /** Epoch milliseconds, from the Effect clock. */
  readonly expiresAt: number;
}

/** Where the sign-in through the browser stands; the view shows the step. */
type SignIn =
  | { readonly step: "idle" }
  | { readonly step: "waiting"; readonly pending: PendingSignIn }
  | { readonly step: "finishing"; readonly pending: PendingSignIn };

const idle: SignIn = { step: "idle" };

const hasExpired = (pending: PendingSignIn) =>
  Clock.currentTimeMillis.pipe(Effect.map((now) => now >= pending.expiresAt));

interface SignInFlow {
  readonly signIn: SignIn;
  /**
   * The state of the sign-in that finished last, so the same code arriving
   * again is ignored.
   */
  readonly finishedState: string | undefined;
  readonly notice: string | null;
}

/**
 * What a failed code exchange leaves behind. The server's plugin spends a
 * code as soon as it reads it, so only a request that probably never got
 * there (no connection, no server, a 503 in front of it) can be retried
 * with the same code, and only while the sign-in has not expired.
 */
export const afterFailedExchange = (
  error: SignInCodeRejected | ServerUnreachable,
  expired: boolean,
): { readonly notice: string; readonly keepWaiting: boolean } => {
  if (error instanceof SignInCodeRejected && error.reason === "spent-or-expired") {
    return { notice: notices.spentCode, keepWaiting: false };
  }
  if (error instanceof SignInCodeRejected) {
    return { notice: notices.refusedCode, keepWaiting: false };
  }
  if (error.reason === "timeout" || error.reason === "unexpected-answer") {
    // The server may have read, and so spent, the code.
    return { notice: notices.unfinished, keepWaiting: false };
  }
  if (expired) {
    return { notice: notices.expired, keepWaiting: false };
  }
  return { notice: notices.unreachable, keepWaiting: true };
};

type AccountWithToken = StoredAccount & { readonly token: string };

/**
 * An account the server confirmed this run, with its token. Only for other
 * main-process services, such as the workspaces; it never reaches the
 * window.
 */
/** How long, in milliseconds, signing out waits for `beforeSignOut`'s hooks at most. */
export const signOutHooksLimit = 5_000;

export interface SignedInSession {
  readonly accountId: string;
  readonly token: string;
}

export class Accounts extends Context.Service<
  Accounts,
  {
    readonly view: Effect.Effect<AccountsView>;
    readonly startSignIn: Effect.Effect<void>;
    readonly cancelSignIn: Effect.Effect<void>;
    /** Finishes the pending sign-in with a code from a link or the window. */
    completeSignIn(code: SignInCodeContents): Effect.Effect<void>;
    /**
     * Asks the server about every account that has a token. The person
     * asked, so the pauses between checks of unreachable accounts start
     * again from the shortest.
     */
    readonly checkAccounts: Effect.Effect<void>;
    /**
     * Asks the server again, now, about the accounts it could not be
     * reached for, and starts the pauses again from the shortest; the
     * others are left alone. For the window's focus: the person is back.
     */
    readonly checkUnreachableAccounts: Effect.Effect<void>;
    /** Signs one account out on the server, if it can, and forgets it here. */
    signOut(accountId: string): Effect.Effect<void>;
    /** Shows a problem found outside this service, such as a bad paste. */
    showNotice(notice: string): Effect.Effect<void>;
    /**
     * Why this run talks to no server, as the sentence a sign-in shows;
     * `undefined` when it has one. For services that would otherwise
     * offer to try the server again.
     */
    readonly noServerNotice: string | undefined;
    /**
     * Every account whose status is `signed-in`, with its token, in the
     * accounts' order. A token that is still being checked, could not be
     * checked, or answered for someone else is left out.
     */
    readonly signedInSessions: Effect.Effect<ReadonlyArray<SignedInSession>>;
    /**
     * The sessions that may hold live connections: those of
     * `signedInSessions`, plus a token being checked again after the server
     * confirmed it this run (`isConfirmed`), so that checking every
     * account after one 401 does not close the others' connections and
     * blink them offline. Only for `Live`; every other call waits for
     * `signed-in`. A `SignedInSession` here is only an account and its
     * token: its status may be `checking`.
     */
    readonly liveSessions: Effect.Effect<ReadonlyArray<SignedInSession>>;
    /**
     * Whether `session`'s token is still the token its account holds, and
     * has not answered for someone else. Unlike `signedInSessions`, it
     * stays true while that token is being checked again or cannot be
     * reached, since the account still holds it. For answers to calls
     * sent with the token, which speak for the person only while it is.
     */
    holdsToken(session: SignedInSession): Effect.Effect<boolean>;
    /**
     * Runs `follower` after every change, right after the window is told.
     * For main-process services that follow the accounts, such as the
     * workspaces, which `Accounts` must not depend on. Changes can finish
     * in any order, so `follower` reads `view` and `signedInSessions`
     * itself. It runs inside the change, so it must not wait for the
     * server; it forks such work instead.
     */
    follow(follower: Effect.Effect<void>): Effect.Effect<void>;
    /**
     * Runs `hook` when the person signs out an account that is `signed-in`,
     * with its session, before the session ends on the server and before
     * anything of the account is forgotten here: for what must still be
     * asked of the server with the token (`Attachments` removes the uploads
     * no message will send). Sign-out waits for the hooks at most
     * `signOutHooksLimit`, then goes on; a token that answered for someone
     * else, or is not confirmed, runs none.
     */
    beforeSignOut(hook: (session: SignedInSession) => Effect.Effect<void>): Effect.Effect<void>;
  }
>()("@zeke/desktop/Accounts") {
  static readonly layer = (settings: AccountsSettings) =>
    Layer.effect(Accounts, makeAccounts(settings));
}

const makeAccounts = ({
  build,
  serverAddress,
  serverProblem,
  pendingSignInLifetime,
}: AccountsSettings) =>
  Effect.gen(function* () {
    const store = yield* AccountStore;
    const cache = yield* Cache;
    const server = yield* ServerApi;
    const browser = yield* SystemBrowser;
    const listener = yield* AccountsListener;
    // Expiry timers and the initial check run in the layer's scope.
    const scope = yield* Effect.scope;

    const flow = yield* Ref.make<SignInFlow>({
      signIn: idle,
      finishedState: undefined,
      notice: serverProblem ?? null,
    });
    const checks = yield* Ref.make<AccountChecks>(noChecks);
    const followers = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
    // Who runs before a signed-in account signs out, with its token (`beforeSignOut`).
    const signOutHooks = yield* Ref.make<
      ReadonlyArray<(session: SignedInSession) => Effect.Effect<void>>
    >([]);
    // Starting, cancelling, finishing and expiring a sign-in run one at a time.
    const signInLock = yield* Semaphore.make(1);
    // Checking unreachable accounts again by itself: how many pauses have
    // passed since an account was last confirmed or the person asked, and
    // the one timer waiting out the next pause, if any. Changed only under
    // `recheckLock`, so two changes cannot both start a timer.
    const rechecks = yield* Ref.make<{
      readonly attempt: number;
      readonly timer: Fiber.Fiber<void> | undefined;
    }>({ attempt: 0, timer: undefined });
    const recheckLock = yield* Semaphore.make(1);
    // The same sentence `startSignIn` shows.
    const noServerNotice =
      serverAddress === undefined ? (serverProblem ?? notices.noServer) : undefined;

    const view: Effect.Effect<AccountsView> = Effect.gen(function* () {
      const { signIn, notice } = yield* Ref.get(flow);
      const known = yield* Ref.get(checks);
      const accounts = yield* store.accounts;
      return {
        _tag: "AccountsView",
        server: serverAddress === undefined ? "none" : "configured",
        remembersAccounts: store.remembersAccounts,
        accounts: accounts.map((account) => ({
          id: account.id,
          name: account.name,
          email: account.email,
          status: statusOf(known, account.token, serverAddress !== undefined),
        })),
        signIn: signIn.step,
        notice,
      };
    });

    const publish = Effect.gen(function* () {
      const current = yield* view;
      yield* listener.changed(current);
      for (const follower of yield* Ref.get(followers)) {
        yield* follower;
      }
    });

    /** Every account whose token `include` picks, with it, in the accounts' order. */
    const sessionsWhere = (include: (known: AccountChecks, token: string) => boolean) =>
      Effect.gen(function* () {
        const known = yield* Ref.get(checks);
        const accounts = yield* store.accounts;
        return accounts.flatMap((account): ReadonlyArray<SignedInSession> =>
          account.token !== undefined && include(known, account.token)
            ? [{ accountId: account.id, token: account.token }]
            : [],
        );
      });

    const signedInSessions = sessionsWhere(
      (known, token) => statusOf(known, token, serverAddress !== undefined) === "signed-in",
    );

    // A run with no server has no entries, so nothing is confirmed.
    const liveSessions = sessionsWhere(isConfirmed);

    const holdsToken = (session: SignedInSession) =>
      Effect.gen(function* () {
        const known = yield* Ref.get(checks);
        const account = (yield* store.accounts).find(
          (candidate) => candidate.id === session.accountId,
        );
        return account?.token === session.token && !isWrongAccount(known, session.token);
      });

    // Every change to the sign-in or to the checks goes through these, which
    // tell the window. (`modify…` returns a value, `update…` does not.) A
    // store change is always followed by `reportPersisted`, which does too.
    const updateFlow = (update: (state: SignInFlow) => SignInFlow) =>
      Ref.update(flow, update).pipe(Effect.andThen(publish));
    const modifyChecks = <A>(modify: (state: AccountChecks) => readonly [A, AccountChecks]) =>
      Ref.modify(checks, modify).pipe(
        Effect.tap(() => publish),
        Effect.tap(() => planRechecks),
      );
    const updateChecks = (update: (state: AccountChecks) => AccountChecks) =>
      modifyChecks((state) => [undefined, update(state)] as const);

    const setNotice = (notice: string | null) => updateFlow((state) => ({ ...state, notice }));

    const clearPending = (notice: string | null) =>
      updateFlow((state) => ({ ...state, signIn: idle, notice }));

    /**
     * Tells the window about a store change. One that should have reached
     * the file and did not still holds for this run; the notice says so.
     */
    const reportPersisted = ({ persisted }: Persisted) =>
      updateFlow((state) =>
        persisted === "failed" ? { ...state, notice: notices.notSaved } : state,
      );

    /**
     * Decides now how to end a token's session on the server, and returns
     * that call (failures are logged) for the caller to run, at once or in
     * the background. A token that answered for someone else is never
     * sent: that would end the other person's session. Deciding before the
     * caller forgets the token is what keeps that rule.
     */
    const endSessionOnServer = (token: string) =>
      Ref.get(checks).pipe(
        Effect.map((known) =>
          isWrongAccount(known, token)
            ? Effect.void
            : server
                .signOut(token)
                .pipe(
                  Effect.catch((error) => Effect.logWarning(`Signing out failed: ${error.reason}`)),
                ),
        ),
      );

    /**
     * Deletes the account's local cache, unless the account still holds a
     * token, which only a newer sign-in can have given it meanwhile: the
     * same person, whose cache stays. It runs after the change that took
     * the token away has been told to the followers, so they no longer
     * save anything for the account.
     *
     * The unsent messages go with it when the person signed out or
     * removed the account (the window warned them). When the app dropped
     * the token by itself (a 401), nobody chose that: only the server
     * copies go, and the unsent messages stay on this computer
     * (`keepUnsent`), shown and sent again once the person signs in again
     * as the same account.
     */
    const forgetCacheUnlessSignedIn = (
      accountId: string,
      options: { readonly keepUnsent: boolean },
    ) =>
      Effect.gen(function* () {
        const account = (yield* store.accounts).find((stored) => stored.id === accountId);
        if (account?.token === undefined) {
          yield* cache.forgetAccount(accountId, options);
        }
      });

    /** Clears the pending sign-in `state` when its time is up. */
    const expire = (state: string) =>
      Effect.gen(function* () {
        const { signIn } = yield* Ref.get(flow);
        if (signIn.step === "waiting" && signIn.pending.secrets.state === state) {
          yield* clearPending(notices.expired);
        }
      }).pipe(Semaphore.withPermit(signInLock));

    const startSignIn = Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* setNotice(serverProblem ?? notices.noServer);
      }
      const secrets = yield* Effect.sync(makeSignInSecrets);
      const now = yield* Clock.currentTimeMillis;
      const pending = { secrets, expiresAt: now + Duration.toMillis(pendingSignInLifetime) };
      // Replaces any earlier pending sign-in: its code is refused from now on.
      yield* updateFlow((state) => ({
        ...state,
        signIn: { step: "waiting", pending },
        notice: null,
      }));
      yield* Effect.sleep(pendingSignInLifetime).pipe(
        Effect.andThen(expire(secrets.state)),
        Effect.forkIn(scope),
      );
      return yield* browser
        .open(signInPageAddress(serverAddress, build, secrets))
        .pipe(Effect.catch(() => clearPending(notices.browserNotOpened)));
    }).pipe(Semaphore.withPermit(signInLock));

    const cancelSignIn = clearPending(null).pipe(Semaphore.withPermit(signInLock));

    const completeSignIn = (code: SignInCodeContents) =>
      Effect.gen(function* () {
        const { signIn, finishedState } = yield* Ref.get(flow);
        // The same code can arrive twice, from the link and from a paste.
        if (code.state === finishedState) {
          return yield* Effect.void;
        }
        if (signIn.step !== "waiting") {
          return yield* setNotice(notices.notWaiting);
        }
        const { pending } = signIn;
        if (code.state !== pending.secrets.state) {
          // The right code may still come, so the sign-in keeps waiting.
          return yield* setNotice(notices.otherAttempt);
        }
        if (yield* hasExpired(pending)) {
          return yield* clearPending(notices.expired);
        }

        yield* updateFlow((state) => ({
          ...state,
          signIn: { step: "finishing", pending },
          notice: null,
        }));
        const exchanged = yield* server
          .exchangeCode(code, pending.secrets.codeVerifier)
          .pipe(Effect.result);

        if (Result.isFailure(exchanged)) {
          yield* Effect.logWarning(`Exchanging a sign-in code failed: ${exchanged.failure.reason}`);
          // The exchange can outlast the sign-in's lifetime, so the clock is
          // read again. (The expiry timer cannot clear the sign-in during
          // the exchange: it waits for this lock.)
          const { notice, keepWaiting } = afterFailedExchange(
            exchanged.failure,
            yield* hasExpired(pending),
          );
          return yield* keepWaiting
            ? updateFlow((state) => ({ ...state, signIn: { step: "waiting", pending }, notice }))
            : clearPending(notice);
        }

        const { token, user } = exchanged.success;
        const { replacedToken, persisted } = yield* store.save(user, token);
        // An account whose cache was deleted earlier this run may have one
        // again. After the save: a 401 or a sign-out that read the store
        // before it saw no token and may still delete the cache, which must
        // not then block the account for the run; one that reads it after
        // sees the new token and deletes nothing. Before anyone hears of the
        // sign-in (`markSignedIn` tells the followers), so their first loads
        // can save.
        yield* cache.allowAccount(user.id);
        // Signing in again as the same person replaced a token: end its
        // session in the background, and forget it.
        if (replacedToken !== undefined) {
          const endReplacedSession = yield* endSessionOnServer(replacedToken);
          yield* updateChecks((state) => forget(state, replacedToken));
          yield* Effect.forkIn(endReplacedSession, scope);
        }
        yield* updateChecks((state) => markSignedIn(state, token));
        yield* updateFlow((state) => ({
          ...state,
          signIn: idle,
          finishedState: pending.secrets.state,
          notice: null,
        }));
        return yield* reportPersisted({ persisted });
      }).pipe(Semaphore.withPermit(signInLock));

    /** Records a check's answer; returns whether it was still the latest. */
    const recordAnswer = (token: string, check: number, status: "signed-in" | "unreachable") =>
      modifyChecks((state) =>
        isLatestCheck(state, token, check)
          ? ([true, finishCheck(state, token, check, status)] as const)
          : ([false, state] as const),
      );

    const checkAccount = ({ account, check }: { account: AccountWithToken; check: number }) =>
      Effect.gen(function* () {
        // A check waits for a free slot. Meanwhile a newer check may have
        // started, or the token may have been forgotten or found to be
        // someone else's; then this one is not sent.
        if (!isLatestCheck(yield* Ref.get(checks), account.token, check)) {
          return;
        }
        const answer = yield* server.currentUser(account.token).pipe(Effect.result);
        if (Result.isSuccess(answer) && answer.success.id === account.id) {
          // Only the latest check's profile is kept, as with its status.
          if (yield* recordAnswer(account.token, check, "signed-in")) {
            yield* reportPersisted(yield* store.updateProfile(answer.success, account.token));
          }
          return;
        }
        if (Result.isSuccess(answer)) {
          // Never used again this run, whatever later checks say; kept in
          // the file, because only a 401 says a token is dead.
          yield* Effect.logWarning("A saved sign-in answered for another account.");
          const marked = yield* modifyChecks((state) => {
            const next = markWrongAccount(state, account.token);
            return [next !== state, next] as const;
          });
          // What it shows was saved for this account, but nothing it shows
          // may be trusted now: the followers took it off the screen when
          // the account turned signed out just above. Only if this token
          // was still the account's: a newer sign-in meanwhile (a token
          // forgotten here, or another token in the store) is the right
          // person, whose cache stays.
          const stored = (yield* store.accounts).find((candidate) => candidate.id === account.id);
          // The unsent messages were written on this computer for this
          // account, never by the other person: kept on this computer, as
          // for a 401, and sent only after a new sign-in proves the account.
          if (marked && stored?.token === account.token) {
            yield* cache.forgetAccount(account.id, { keepUnsent: true });
          }
          return;
        }
        if (answer.failure instanceof NotSignedIn) {
          // A dead session never comes back, so a 401 applies whatever other
          // checks answered since, as long as the account still holds this
          // token (the store checks that).
          yield* reportPersisted(yield* store.dropToken(account.id, account.token));
          yield* updateChecks((state) => forget(state, account.token));
          yield* forgetCacheUnlessSignedIn(account.id, { keepUnsent: true });
          return;
        }
        yield* Effect.logWarning(`Checking an account failed: ${answer.failure.reason}`);
        yield* recordAnswer(account.token, check, "unreachable");
      });

    /**
     * Checks the accounts whose token `include` picks, deciding inside the
     * same change that starts the checks, so it sees the latest answers.
     */
    const checkAccountsWhere = (include: (state: AccountChecks, token: string) => boolean) =>
      Effect.gen(function* () {
        if (serverAddress === undefined) {
          return;
        }
        const withTokens = (yield* store.accounts).filter(
          (account): account is AccountWithToken => account.token !== undefined,
        );
        const started = yield* modifyChecks((state) =>
          startChecks(
            state,
            withTokens.filter((account) => include(state, account.token)),
          ),
        );
        yield* Effect.forEach(started, checkAccount, { concurrency: 4, discard: true });
      });

    /** Stops the timer, if one waits, from outside it. Under `recheckLock`. */
    const stopRecheckTimer = Effect.gen(function* () {
      const { timer } = yield* Ref.get(rechecks);
      if (timer !== undefined) {
        yield* Fiber.interrupt(timer);
        yield* Ref.update(rechecks, (current) => ({ ...current, timer: undefined }));
      }
    });

    /**
     * Waits out the next pause, then checks the unreachable accounts again.
     * It leaves `rechecks` before it checks, so the change that records an
     * answer starts the next timer (`planRechecks`) and never stops this
     * one from inside it.
     */
    const recheckAfterPause = (pause: Duration.Duration) =>
      Effect.sleep(pause).pipe(
        Effect.andThen(
          Ref.update(rechecks, (current) => ({
            attempt: current.attempt + 1,
            timer: undefined,
          })).pipe(Semaphore.withPermit(recheckLock)),
        ),
        Effect.andThen(checkAccountsWhere(isUnreachable)),
      );

    /**
     * After every change to the checks: while an account is unreachable, a
     * timer checks it again; once none is, the timer stops, and once every
     * check has also answered, the pauses start again from the shortest.
     * A check still out is not unreachable yet: its answer is another
     * change, which starts the timer then, with the grown pause. Nothing
     * runs in a run with no server, whose accounts all read unreachable.
     */
    const planRechecks: Effect.Effect<void> = Effect.gen(function* () {
      if (serverAddress === undefined) {
        return;
      }
      const known = yield* Ref.get(checks);
      const tokens = (yield* store.accounts).flatMap((account) =>
        account.token === undefined ? [] : [account.token],
      );
      const { attempt, timer } = yield* Ref.get(rechecks);
      if (tokens.some((token) => isUnreachable(known, token))) {
        if (timer === undefined) {
          const pause = recheckPause(attempt, yield* Random.next);
          const started = yield* Effect.forkIn(recheckAfterPause(pause), scope);
          yield* Ref.update(rechecks, (current) => ({ ...current, timer: started }));
        }
        return;
      }
      yield* stopRecheckTimer;
      if (!tokens.some((token) => isChecking(known, token))) {
        yield* Ref.update(rechecks, (current) => ({ ...current, attempt: 0 }));
      }
    }).pipe(Semaphore.withPermit(recheckLock));

    /** The person asked: the next pause, if one is needed, is the shortest. */
    const resetRechecks = Effect.gen(function* () {
      yield* stopRecheckTimer;
      yield* Ref.update(rechecks, (current) => ({ ...current, attempt: 0 }));
    }).pipe(Semaphore.withPermit(recheckLock));

    const checkAccounts = resetRechecks.pipe(Effect.andThen(checkAccountsWhere(() => true)));

    const checkUnreachableAccounts = resetRechecks.pipe(
      Effect.andThen(checkAccountsWhere(isUnreachable)),
    );

    const signOut = (accountId: string) =>
      Effect.gen(function* () {
        const account = (yield* store.accounts).find((stored) => stored.id === accountId);
        if (account === undefined) {
          return;
        }
        const { token } = account;
        // What other services must ask the server before the session ends
        // goes first, while the token still works, and never for long.
        const session = (yield* signedInSessions).find(
          (candidate) => candidate.accountId === accountId && candidate.token === token,
        );
        if (session !== undefined) {
          yield* Effect.forEach(yield* Ref.get(signOutHooks), (hook) => hook(session), {
            concurrency: "unbounded",
            discard: true,
          }).pipe(Effect.timeoutOption(signOutHooksLimit), Effect.asVoid);
        }
        // The account is forgotten here even when the server cannot be
        // reached; its session then ends when it expires.
        if (token !== undefined) {
          yield* yield* endSessionOnServer(token);
        }
        // Kept only if a sign-in gave the account a different token meanwhile.
        yield* reportPersisted(yield* store.remove(accountId, token));
        yield* updateChecks((state) => forget(state, token));
        yield* forgetCacheUnlessSignedIn(accountId, { keepUnsent: false });
      });

    // A cache lives only as long as the saved sign-in it belongs to: an
    // account that is not saved with a token (signed out, or every account
    // on a computer that keeps sign-ins for one run only) has nobody to
    // show it to or to delete it later. Before any follower reads one. A
    // saved token that cannot be decrypted this run, or an accounts file
    // that cannot be read, counts as not saved, so its server copies go
    // too. Its unsent messages do not: nobody chose to lose them, so they
    // stay on this computer until that account signs in again (see
    // `Cache.keepOnlyAccounts`).
    const savedWithToken = (yield* store.accounts)
      .filter((account) => account.token !== undefined)
      .map((account) => account.id);
    yield* cache.keepOnlyAccounts(savedWithToken);
    yield* cache.startDeletingDropped(savedWithToken);

    // Check the saved accounts as soon as the app starts.
    yield* Effect.forkIn(checkAccounts, scope);

    return Accounts.of({
      view,
      startSignIn,
      cancelSignIn,
      completeSignIn,
      checkAccounts,
      checkUnreachableAccounts,
      signOut,
      showNotice: setNotice,
      noServerNotice,
      signedInSessions,
      liveSessions,
      holdsToken,
      follow: (follower) => Ref.update(followers, (current) => [...current, follower]),
      beforeSignOut: (hook) => Ref.update(signOutHooks, (current) => [...current, hook]),
    });
  });

import {
  type AccountStatus,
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
  Layer,
  Option,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { type AccountsNotSaved, AccountStore, type StoredAccount } from "./AccountStore.ts";
import { makeSignInSecrets, type SignInSecrets } from "./pkce.ts";
import { ServerApi, ServerUnreachable } from "./ServerApi.ts";
import { decodeSignInCode } from "./signInCode.ts";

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
 *    the link to the app (`signInLinks.ts`), or the person pastes the code
 *    the page shows. Both reach `completeSignIn`.
 * 3. `completeSignIn` checks the code belongs to the pending sign-in and
 *    exchanges it with the verifier for a session of the app's own.
 *
 * Only one sign-in waits at a time: starting another replaces it, and a
 * code for the replaced one is refused. A pending sign-in expires, so an
 * abandoned browser tab does not leave the app waiting forever.
 */

/** Opens an address in the person's default browser. */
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
  /** From `serverAddress.ts`; `undefined` when this build has no server. */
  readonly serverAddress: string | undefined;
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
  noServer: "This copy of Zeke has no server to sign in to yet.",
  browserNotOpened: "Zeke could not open your browser. Try again.",
  notWaiting: "Zeke was not waiting for a sign-in. Choose Sign in with Google to start again.",
  expired: "The sign-in took too long. Choose Sign in with Google to start again.",
  notACode: "That is not a Zeke sign-in code. Copy the code from your browser again.",
  otherAttempt:
    "That code is from an earlier sign-in. Use the code from the browser tab Zeke opened last.",
  spentCode:
    "That code has expired or was already used. Choose Sign in with Google to start again.",
  refusedCode: "The server did not accept that code. Choose Sign in with Google to start again.",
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

type CheckedStatus = Exclude<AccountStatus, "signed-out">;

interface SessionState {
  readonly pending: PendingSignIn | undefined;
  /** The code exchange is running. */
  readonly finishing: boolean;
  /** The state of the sign-in that finished last, to ignore its code twice. */
  readonly finishedState: string | undefined;
  readonly notice: string | null;
  /** What the server last said about each account that has a token. */
  readonly statuses: ReadonlyMap<string, CheckedStatus>;
}

/**
 * An account's status: signed out without a token; otherwise what the
 * server last said, or `checking` until it answers.
 */
const statusOf = (
  account: StoredAccount,
  statuses: ReadonlyMap<string, CheckedStatus>,
  serverAddress: string | undefined,
): AccountStatus => {
  if (account.token === undefined) {
    return "signed-out";
  }
  return statuses.get(account.id) ?? (serverAddress === undefined ? "unreachable" : "checking");
};

export class Accounts extends Context.Service<
  Accounts,
  {
    readonly view: Effect.Effect<AccountsView>;
    readonly startSignIn: Effect.Effect<void>;
    readonly cancelSignIn: Effect.Effect<void>;
    /** Finishes the pending sign-in with a code from a link or the window. */
    completeSignIn(code: string): Effect.Effect<void>;
    /** Asks the server about every account that has a token. */
    readonly checkAccounts: Effect.Effect<void>;
    /** Signs one account out on the server, if it can, and forgets it here. */
    signOut(accountId: string): Effect.Effect<void>;
    /** Shows a problem found outside this service, such as a bad paste. */
    showNotice(notice: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Accounts") {
  static readonly layer = (settings: AccountsSettings) =>
    Layer.effect(Accounts, makeAccounts(settings));
}

const makeAccounts = ({ build, serverAddress, pendingSignInLifetime }: AccountsSettings) =>
  Effect.gen(function* () {
    const store = yield* AccountStore;
    const server = yield* ServerApi;
    const browser = yield* SystemBrowser;
    const listener = yield* AccountsListener;
    // Expiry timers and the initial check run in the layer's scope.
    const scope = yield* Effect.scope;

    const session = yield* Ref.make<SessionState>({
      pending: undefined,
      finishing: false,
      finishedState: undefined,
      notice: null,
      statuses: new Map(),
    });
    // Starting, cancelling and finishing a sign-in run one at a time.
    const signInLock = yield* Semaphore.make(1);

    const view: Effect.Effect<AccountsView> = Effect.gen(function* () {
      const state = yield* Ref.get(session);
      const accounts = yield* store.accounts;
      return {
        _tag: "AccountsView",
        server: serverAddress === undefined ? "none" : "configured",
        remembersAccounts: store.remembersAccounts,
        accounts: accounts.map((account) => ({
          id: account.id,
          name: account.name,
          email: account.email,
          status: statusOf(account, state.statuses, serverAddress),
        })),
        signIn: state.finishing ? "finishing" : state.pending === undefined ? "idle" : "waiting",
        notice: state.notice,
      };
    });

    const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

    const update = (change: (state: SessionState) => SessionState) =>
      Ref.update(session, change).pipe(Effect.andThen(publish));

    const setNotice = (notice: string | null) => update((state) => ({ ...state, notice }));

    const setStatus = (id: string, status: CheckedStatus | undefined) =>
      Ref.update(session, (state) => {
        const statuses = new Map(state.statuses);
        if (status === undefined) {
          statuses.delete(id);
        } else {
          statuses.set(id, status);
        }
        return { ...state, statuses };
      });

    /** A change that could not be saved still holds for this run; say so. */
    const noticeIfNotSaved = <A>(effect: Effect.Effect<A, AccountsNotSaved>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchTag("AccountsNotSaved", () => setNotice(notices.notSaved)),
      );

    /** Ends a session on the server without waiting; failures are logged. */
    const signOutInBackground = (token: string) =>
      server.signOut(token).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`Ending a replaced session failed: ${error.reason}`),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );

    /** Clears the pending sign-in if it is still `state` and still waiting. */
    const expire = (state: string) =>
      Ref.get(session).pipe(
        Effect.flatMap((current) =>
          current.pending?.secrets.state === state && !current.finishing
            ? update((latest) => ({ ...latest, pending: undefined, notice: notices.expired }))
            : Effect.void,
        ),
      );

    const startSignIn = Effect.gen(function* () {
      if (serverAddress === undefined) {
        return yield* setNotice(notices.noServer);
      }
      const secrets = yield* Effect.sync(makeSignInSecrets);
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = now + Duration.toMillis(pendingSignInLifetime);
      // Replaces any earlier pending sign-in: its code is refused from now on.
      yield* update((state) => ({ ...state, pending: { secrets, expiresAt }, notice: null }));
      yield* Effect.sleep(pendingSignInLifetime).pipe(
        Effect.andThen(expire(secrets.state)),
        Effect.forkIn(scope),
      );
      return yield* browser
        .open(signInPageAddress(serverAddress, build, secrets))
        .pipe(
          Effect.catch(() =>
            update((state) => ({ ...state, pending: undefined, notice: notices.browserNotOpened })),
          ),
        );
    }).pipe(Semaphore.withPermit(signInLock));

    const cancelSignIn = update((state) => ({ ...state, pending: undefined, notice: null })).pipe(
      Semaphore.withPermit(signInLock),
    );

    const completeSignIn = (code: string) =>
      Effect.gen(function* () {
        const contents = decodeSignInCode(code);
        if (Option.isNone(contents)) {
          return yield* setNotice(notices.notACode);
        }
        const state = yield* Ref.get(session);
        // The same code can arrive twice, from the link and from a paste.
        if (contents.value.state === state.finishedState) {
          return yield* Effect.void;
        }
        const pending = state.pending;
        if (pending === undefined) {
          return yield* setNotice(notices.notWaiting);
        }
        if (contents.value.state !== pending.secrets.state) {
          // The right code may still come, so the sign-in keeps waiting.
          return yield* setNotice(notices.otherAttempt);
        }
        const now = yield* Clock.currentTimeMillis;
        if (now >= pending.expiresAt) {
          return yield* update((latest) => ({
            ...latest,
            pending: undefined,
            notice: notices.expired,
          }));
        }

        yield* update((latest) => ({ ...latest, finishing: true, notice: null }));
        const exchanged = yield* server
          .exchangeCode(contents.value, pending.secrets.codeVerifier)
          .pipe(Effect.result);

        if (Result.isFailure(exchanged)) {
          const error = exchanged.failure;
          yield* Effect.logWarning(`Exchanging a sign-in code failed: ${error.reason}`);
          // A server that could not be reached probably did not spend the
          // code, so the sign-in keeps waiting for a retry. Otherwise the
          // code is gone and the person starts again.
          const keepWaiting = error instanceof ServerUnreachable;
          const notice =
            error instanceof ServerUnreachable
              ? notices.unreachable
              : error.reason === "spent-or-expired"
                ? notices.spentCode
                : notices.refusedCode;
          return yield* update((latest) => ({
            ...latest,
            finishing: false,
            pending: keepWaiting ? latest.pending : undefined,
            notice,
          }));
        }

        const { token, user } = exchanged.success;
        const saved = yield* store.save(user, token).pipe(Effect.result);
        // Signing in again as the same person replaced a token; end the
        // session it belonged to.
        const replacedToken = Result.isSuccess(saved) ? saved.success.replacedToken : undefined;
        if (replacedToken !== undefined && replacedToken !== token) {
          yield* signOutInBackground(replacedToken);
        }
        yield* setStatus(user.id, "signed-in");
        return yield* update((latest) => ({
          ...latest,
          finishing: false,
          pending: undefined,
          finishedState: pending.secrets.state,
          notice: Result.isFailure(saved) ? notices.notSaved : null,
        }));
      }).pipe(Semaphore.withPermit(signInLock));

    const checkAccount = (account: StoredAccount & { readonly token: string }) =>
      server.currentUser(account.token).pipe(
        Effect.matchEffect({
          onSuccess: (user) =>
            user.id === account.id
              ? noticeIfNotSaved(store.updateProfile(user)).pipe(
                  Effect.andThen(setStatus(account.id, "signed-in")),
                )
              : // A token that answers for someone else is not this account's.
                noticeIfNotSaved(store.dropToken(account.id, account.token)).pipe(
                  Effect.andThen(setStatus(account.id, undefined)),
                ),
          onFailure: (error) =>
            error instanceof NotSignedIn
              ? // The only answer that says the token is dead.
                noticeIfNotSaved(store.dropToken(account.id, account.token)).pipe(
                  Effect.andThen(setStatus(account.id, undefined)),
                )
              : Effect.logWarning(`Checking an account failed: ${error.reason}`).pipe(
                  Effect.andThen(setStatus(account.id, "unreachable")),
                ),
        }),
      );

    const checkAccounts = Effect.gen(function* () {
      if (serverAddress === undefined) {
        return;
      }
      const withTokens = (yield* store.accounts).filter(
        (account): account is StoredAccount & { readonly token: string } =>
          account.token !== undefined,
      );
      for (const account of withTokens) {
        yield* setStatus(account.id, "checking");
      }
      yield* publish;
      yield* Effect.forEach(withTokens, checkAccount, { concurrency: 4, discard: true });
      yield* publish;
    });

    const signOut = (accountId: string) =>
      Effect.gen(function* () {
        const account = (yield* store.accounts).find((stored) => stored.id === accountId);
        if (account === undefined) {
          return;
        }
        if (account.token !== undefined) {
          // The account is forgotten here even when the server cannot be
          // reached; its session then ends when it expires.
          yield* server
            .signOut(account.token)
            .pipe(
              Effect.catch((error) => Effect.logWarning(`Signing out failed: ${error.reason}`)),
            );
        }
        yield* noticeIfNotSaved(store.remove(accountId));
        yield* setStatus(accountId, undefined);
        yield* publish;
      });

    // Check the saved accounts as soon as the app starts.
    yield* Effect.forkIn(checkAccounts, scope);

    return Accounts.of({
      view,
      startSignIn,
      cancelSignIn,
      completeSignIn,
      checkAccounts,
      signOut,
      showNotice: (notice) => setNotice(notice),
    });
  });

import {
  type AccountStatus,
  type GrantableRole,
  InviteNotFound,
  type InvitePreview,
  type JoinView,
  NotSignedIn,
  type PendingInviteView,
} from "@zeke/shared";
import { Context, Effect, Layer, Ref, Result } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * Joining a workspace with an invite. The code arrives from an app link
 * (`appLinks.ts`) or from text pasted into "Join with a code"
 * (`inviteCode.ts`). This service holds at most one pending invite, in
 * memory only: a newer invite replaces it, Dismiss forgets it, and quitting
 * the app loses it. It survives a sign-in, so a person who opened the link
 * before signing in can join right after, without the link again.
 *
 * 1. `receive` asks the server what the invite is for (no token needed).
 * 2. The window offers each `signed-in` account; `join` accepts with the
 *    chosen one's token, as any workspace call would.
 * 3. The workspace goes into that account's list and is selected
 *    (`Workspaces.joined`), so the rail shows it without a restart.
 *
 * Each invite gets a number, and an answer applies only while its invite is
 * still the pending one, so a late answer never brings back a dismissed or
 * replaced invite.
 */

/** Hears about every change, to pass it on to the window. */
export class JoinListener extends Context.Service<
  JoinListener,
  { changed(view: JoinView): Effect.Effect<void> }
>()("@zeke/desktop/JoinListener") {}

/** What people read when joining goes wrong. No codes or jargon. */
export const notices = {
  notACode: "That is not a Zeke invite link or code. Copy the whole link again.",
  unreachable: "Zeke could not reach the server. Check your connection, then try again.",
  signInAgain: "This account needs you to sign in again. Open Accounts to sign in.",
  notReady: "Zeke has not confirmed this account with the server yet. Try again in a moment.",
} as const;

/** An invite not used yet. Its code never leaves this file. */
interface OpenInvite {
  readonly number: number;
  readonly status: "checking" | "not-valid" | "unreachable" | "ready" | "joining";
  readonly code: string;
  readonly preview: InvitePreview | undefined;
}

/** The invite waiting to be used, or just used. */
type PendingInvite =
  | OpenInvite
  | {
      readonly number: number;
      readonly status: "joined";
      readonly workspaceName: string;
      readonly role: GrantableRole | null;
      readonly alreadyMember: boolean;
    };

interface JoinState {
  readonly pending: PendingInvite | undefined;
  /** The number of the last invite received, to number the next one. */
  readonly lastNumber: number;
  readonly notice: string | null;
}

/** After a join that failed but may work again, with this account or another. */
const backToReady = (invite: OpenInvite): OpenInvite => ({ ...invite, status: "ready" });

const isUnconfirmed = (status: AccountStatus | undefined) =>
  status === "checking" || status === "unreachable";

/** The pending invite as the window sees it: no code. */
const pendingForView = (
  pending: PendingInvite,
  sessions: ReadonlyArray<SignedInSession>,
): PendingInviteView => {
  if (pending.status === "joined") {
    return {
      status: "joined",
      workspaceName: pending.workspaceName,
      role: pending.role,
      alreadyMember: pending.alreadyMember,
    };
  }
  return {
    // A valid invite with nobody signed in waits for a sign-in.
    status: pending.status === "ready" && sessions.length === 0 ? "sign-in-first" : pending.status,
    workspaceName: pending.preview?.workspaceName ?? null,
    role: pending.preview?.role ?? null,
    alreadyMember: false,
  };
};

const makeJoin = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const server = yield* ServerApi;
  const listener = yield* JoinListener;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<JoinState>({
    pending: undefined,
    lastNumber: 0,
    notice: null,
  });

  const view: Effect.Effect<JoinView> = Effect.gen(function* () {
    const { pending, notice } = yield* Ref.get(state);
    return {
      _tag: "JoinView",
      invite:
        pending === undefined ? null : pendingForView(pending, yield* accounts.signedInSessions),
      notice,
    };
  });

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  const updateState = (update: (current: JoinState) => JoinState) =>
    Ref.update(state, update).pipe(Effect.andThen(publish));
  const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

  /**
   * Changes invite `number`, if it is still the pending one and still has
   * `status`, and sets the notice. Returns whether it did.
   */
  const updatePending = (
    number: number,
    status: OpenInvite["status"],
    update: (pending: OpenInvite) => PendingInvite,
    notice: string | null = null,
  ) =>
    Ref.modify(state, (current) => {
      const { pending } = current;
      if (pending === undefined || pending.number !== number || pending.status !== status) {
        return [false, current] as const;
      }
      return [true, { ...current, pending: update(pending), notice }] as const;
    }).pipe(Effect.tap((changed) => (changed ? publish : Effect.void)));

  /** Asks the server what invite `number` is for, and shows the answer. */
  const preview = (number: number, code: string) =>
    Effect.gen(function* () {
      const answer = yield* server.previewInvite(code).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* updatePending(number, "checking", (pending) => ({
          ...pending,
          status: "ready",
          preview: answer.success,
        }));
        return;
      }
      if (answer.failure instanceof ServerUnreachable) {
        yield* Effect.logWarning(`Reading an invite failed: ${answer.failure.reason}`);
      }
      const status = answer.failure instanceof InviteNotFound ? "not-valid" : "unreachable";
      yield* updatePending(number, "checking", (pending) => ({ ...pending, status }));
    });

  const receive = (code: string) =>
    Effect.gen(function* () {
      // A newer invite replaces the pending one.
      const number = yield* Ref.modify(state, (current) => {
        const next = current.lastNumber + 1;
        return [
          next,
          {
            pending: { number: next, status: "checking", code, preview: undefined },
            lastNumber: next,
            notice: null,
          },
        ] as const;
      });
      yield* publish;
      yield* preview(number, code);
    });

  const retry = Effect.gen(function* () {
    const { pending } = yield* Ref.get(state);
    if (pending === undefined || pending.status !== "unreachable") {
      return;
    }
    const { number, code } = pending;
    const checking = yield* updatePending(number, "unreachable", (current) => ({
      ...current,
      status: "checking",
    }));
    if (checking) {
      yield* preview(number, code);
    }
  });

  /** The account's session, or `undefined` after showing why there is none. */
  const sessionFor = (accountId: string) =>
    Effect.gen(function* () {
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session !== undefined) {
        return session;
      }
      const account = (yield* accounts.view).accounts.find(
        (candidate) => candidate.id === accountId,
      );
      yield* setNotice(isUnconfirmed(account?.status) ? notices.notReady : notices.signInAgain);
      return undefined;
    });

  const join = (accountId: string) =>
    Effect.gen(function* () {
      const { pending } = yield* Ref.get(state);
      if (pending === undefined || pending.status !== "ready") {
        return;
      }
      yield* setNotice(null);
      const session = yield* sessionFor(accountId);
      if (session === undefined) {
        return;
      }
      const { number, code, preview: invite } = pending;
      const startedJoining = yield* updatePending(number, "ready", (current) => ({
        ...current,
        status: "joining",
      }));
      if (!startedJoining) {
        return;
      }

      const answer = yield* server.acceptInvite(session.token, code).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const { workspace, alreadyMember } = answer.success;
        const stillPending = yield* updatePending(number, "joining", () => ({
          number,
          status: "joined",
          workspaceName: workspace.name,
          role: invite?.role ?? null,
          alreadyMember,
        }));
        // The person is in the workspace either way, so the rail shows it;
        // it is selected only if they still wait for this invite.
        yield* workspaces.joined(session, workspace, stillPending);
        return;
      }

      const failure = answer.failure;
      yield* Effect.logWarning(
        `Joining with an invite failed: ${failure instanceof ServerUnreachable ? failure.reason : failure.name}`,
      );
      if (failure instanceof InviteNotFound) {
        yield* updatePending(number, "joining", (current) => ({ ...current, status: "not-valid" }));
        return;
      }
      if (failure instanceof NotSignedIn) {
        yield* updatePending(number, "joining", backToReady, notices.signInAgain);
        yield* Effect.forkIn(accounts.checkAccounts, scope);
        return;
      }
      yield* updatePending(number, "joining", backToReady, notices.unreachable);
    });

  const dismiss = updateState((current) => ({ ...current, pending: undefined, notice: null }));

  // A sign-in or sign-out changes whether the pending invite can be used.
  yield* accounts.follow(publish);

  return Join.of({
    view,
    receive,
    retry,
    join,
    dismiss,
    showNotice: setNotice,
  });
});

export class Join extends Context.Service<
  Join,
  {
    readonly view: Effect.Effect<JoinView>;
    /** Makes `code` the pending invite, replacing any other, and asks the server about it. */
    receive(code: string): Effect.Effect<void>;
    /** Asks the server again about an invite it could not be asked about. */
    readonly retry: Effect.Effect<void>;
    /** Joins the pending invite's workspace with a signed-in account, and selects it. */
    join(accountId: string): Effect.Effect<void>;
    /** Forgets the pending invite. */
    readonly dismiss: Effect.Effect<void>;
    /** Shows a problem found outside this service, such as a paste with no code. */
    showNotice(notice: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Join") {
  static readonly layer = Layer.effect(Join, makeJoin);
}

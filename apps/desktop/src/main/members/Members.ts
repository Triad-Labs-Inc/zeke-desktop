import {
  type AccountStatus,
  type CalendarDate,
  canManageInvites,
  type DesktopBuild,
  type GrantableRole,
  InvalidWorkspaceRequest,
  type Invite,
  InviteNotFound,
  type Member,
  MemberNotFound,
  type MembersView,
  NotSignedIn,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Clock, Context, DateTime, Effect, Layer, Ref, Result, Schema, Semaphore } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { type MembersCallFailure, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  addCreatedInvite,
  endOfLocalDay,
  finishLoad,
  followSelection,
  isTarget,
  type MembersState,
  membersForView,
  noMembers,
  replaceMember,
  shareableInviteLink,
  type StartedMembersLoad,
  startLoad,
} from "./memberLists.ts";

/**
 * The people and invite links of the selected workspace, as the window may
 * know them. It follows the selection (`Workspaces.follow`; see
 * `memberLists.ts` for which token is used and which answers count), and
 * runs the actions the window offers on them. The window shows buttons by
 * `workspacePermissions.ts`, but the server decides: a refusal comes back
 * as a plain sentence in the view's `notice`, like `Workspaces`.
 *
 * When the server answers that the person is not in the workspace (they
 * were removed, or their guest access ended), the workspace leaves the
 * rail (`Workspaces.workspaceGone`) and the notice says so.
 */

/** Hears about every change, to pass it on to the window. */
export class MembersListener extends Context.Service<
  MembersListener,
  { changed(view: MembersView): Effect.Effect<void> }
>()("@zeke/desktop/MembersListener") {}

/** The system clipboard, for "Copy link". */
export class Clipboard extends Context.Service<
  Clipboard,
  { writeText(text: string): Effect.Effect<void, CopyFailed> }
>()("@zeke/desktop/Clipboard") {}

export class CopyFailed extends Schema.TaggedError<CopyFailed, { readonly brand: unique symbol }>()(
  "CopyFailed",
  {},
) {}

export interface MembersSettings {
  /** A development build shares invite links that open the development app. */
  readonly build: DesktopBuild;
}

/** What people read when a members action goes wrong. No ids, codes or jargon. */
export const notices = {
  unreachable: "Zeke could not reach the server. Check your connection, then try again.",
  notAllowed: "Your role in this workspace does not allow that.",
  memberGone: "That person is no longer in this workspace.",
  inviteGone: "That invite link is no longer valid.",
  dateHasPassed: "Pick an end date that has not passed yet.",
  notDone: "Zeke could not do that. Try again.",
  notCopied: "Zeke could not copy the link. Select it and copy it yourself.",
  signInAgain: "This account needs you to sign in again. Open Accounts to sign in.",
  notReady: "Zeke has not confirmed this account with the server yet. Try again in a moment.",
  noLongerIn: (workspaceName: string) => `You are no longer in ${workspaceName}.`,
} as const;

/**
 * The notice for a refused action. `badRequest` is the one for a 400, which
 * for an action with a date means the date has passed by the server's clock.
 */
const noticeFor = (failure: MembersCallFailure, badRequest: string) => {
  if (failure instanceof NotSignedIn) {
    return notices.signInAgain;
  }
  if (failure instanceof MemberNotFound) {
    return notices.memberGone;
  }
  if (failure instanceof InviteNotFound) {
    return notices.inviteGone;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return notices.notAllowed;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return badRequest;
  }
  return notices.unreachable;
};

/** Whether the workspace on screen is this one. */
const isOnScreen = (state: MembersState, accountId: string, workspaceId: string) =>
  state.target?.accountId === accountId && state.target.workspaceId === workspaceId;

/** A failure, for the log: its name or reason. Never a token or a body. */
const describeFailure = (failure: MembersCallFailure) =>
  failure instanceof ServerUnreachable ? failure.reason : failure.name;

const isUnconfirmed = (status: AccountStatus | undefined) =>
  status === "checking" || status === "unreachable";

/** The live links after a load; `null` when the person's role may not see them. */
type InvitesAnswer = ReadonlyArray<Invite> | null;

const makeMembers = ({ build }: MembersSettings) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const server = yield* ServerApi;
    const listener = yield* MembersListener;
    const clipboard = yield* Clipboard;
    // Loads started by a selection change run in the layer's scope.
    const scope = yield* Effect.scope;

    const state = yield* Ref.make<MembersState>(noMembers);
    // Selection changes run one at a time, so the last applies the newest
    // selection. Nothing that holds it calls another service's actions:
    // those tell their followers, which would wait for it.
    const followLock = yield* Semaphore.make(1);

    const view: Effect.Effect<MembersView> = Effect.gen(function* () {
      const current = yield* Ref.get(state);
      return {
        _tag: "MembersView",
        workspace: membersForView(current, build, yield* Clock.currentTimeMillis),
        notice: current.notice,
      };
    });

    const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

    // Every change goes through these, which tell the window.
    const modifyState = <A>(modify: (current: MembersState) => readonly [A, MembersState]) =>
      Ref.modify(state, modify).pipe(Effect.tap(() => publish));
    const updateState = (update: (current: MembersState) => MembersState) =>
      modifyState((current) => [undefined, update(current)] as const);
    const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

    /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
    const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

    /**
     * The workspace is gone for the person: it leaves the rail, the
     * selection moves on, and the notice says why.
     */
    const workspaceGone = (session: SignedInSession, workspaceId: string, workspaceName: string) =>
      Effect.gen(function* () {
        yield* workspaces.workspaceGone(session, workspaceId);
        yield* setNotice(notices.noLongerIn(workspaceName));
      });

    /** The live links, or `null` when the person's role may not see them. */
    const loadInvites = (load: StartedMembersLoad, members: ReadonlyArray<Member>) => {
      const you = members.find((member) => member.userId === load.accountId);
      if (you === undefined || !canManageInvites(you.role)) {
        return Effect.succeed<InvitesAnswer>(null);
      }
      return server.listInvites(load.token, load.workspaceId).pipe(
        Effect.map((answer): InvitesAnswer => answer.invites),
        // The role changed between the two answers.
        Effect.catchTag("WorkspaceActionNotAllowed", () => Effect.succeed(null)),
      );
    };

    const runLoad = (load: StartedMembersLoad): Effect.Effect<void> =>
      Effect.gen(function* () {
        const answer = yield* Effect.gen(function* () {
          const { members } = yield* server.listMembers(load.token, load.workspaceId);
          return { members, invites: yield* loadInvites(load, members) };
        }).pipe(Effect.result);

        if (Result.isSuccess(answer)) {
          yield* updateState((current) =>
            finishLoad(current, load.load, { kind: "loaded", ...answer.success }),
          );
          return;
        }
        const failure = answer.failure;
        yield* Effect.logWarning(`Loading members failed: ${describeFailure(failure)}`);
        const finished = yield* modifyState((current) => {
          const next = finishLoad(current, load.load, { kind: "failed" });
          return [next === current ? undefined : current.target, next] as const;
        });
        // An answer for a load that is no longer the latest changes nothing.
        if (finished === undefined) {
          return;
        }
        if (failure instanceof WorkspaceNotFound) {
          yield* workspaceGone(
            { accountId: load.accountId, token: load.token },
            load.workspaceId,
            finished.workspaceName,
          );
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
      });

    /** Loads the target's lists again, and waits for the answers. */
    const reload = Effect.gen(function* () {
      const started = yield* modifyState(startLoad);
      if (started !== undefined) {
        yield* runLoad(started);
      }
    });

    /**
     * Follows the selection. `Workspaces` runs it inside each of its
     * changes, so the load it starts runs in the background.
     */
    const selectionChanged = Effect.gen(function* () {
      const workspacesView = yield* workspaces.view;
      const sessions = yield* accounts.signedInSessions;
      const selected = workspacesView.selected;
      const started = yield* modifyState((current) => {
        if (selected === null) {
          return followSelection(current, null);
        }
        const workspace = workspacesView.accounts
          .find((list) => list.accountId === selected.accountId)
          ?.workspaces.find((candidate) => candidate.id === selected.workspaceId);
        return followSelection(current, {
          ...selected,
          workspaceName: workspace?.name ?? "",
          token: sessions.find((session) => session.accountId === selected.accountId)?.token,
        });
      });
      if (started !== undefined) {
        yield* Effect.forkIn(runLoad(started), scope);
      }
    }).pipe(Semaphore.withPermit(followLock));

    /**
     * The account's session for an action on the workspace on screen, or
     * `undefined` after logging or showing why there is none. The window
     * names the workspace, so a click that lands after the selection
     * changed does nothing to the newly selected one.
     */
    const sessionFor = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
          yield* Effect.logWarning(
            "The window acted on a workspace that is not on screen; nothing was done.",
          );
          return undefined;
        }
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

    /**
     * Shows a refused action, and repairs what the refusal says is out of
     * date. `badRequest` is the notice for a 400, which for these actions
     * means a date that has passed by the server's clock.
     */
    const actionFailed = (
      session: SignedInSession,
      workspaceId: string,
      failure: MembersCallFailure,
      badRequest: string,
    ) =>
      Effect.gen(function* () {
        yield* Effect.logWarning(`A members action failed: ${describeFailure(failure)}`);
        const current = yield* Ref.get(state);
        if (!isTarget(current, workspaceId, session.token)) {
          // Another workspace is on screen by now; its lists are not touched.
          return;
        }
        if (failure instanceof WorkspaceNotFound) {
          yield* workspaceGone(session, workspaceId, current.target?.workspaceName ?? "");
          return;
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        if (
          failure instanceof MemberNotFound ||
          failure instanceof InviteNotFound ||
          failure instanceof WorkspaceActionNotAllowed
        ) {
          // The lists, or the person's own role, were out of date.
          yield* reload;
        }
        yield* setNotice(noticeFor(failure, badRequest));
      });

    /**
     * Runs one action on the workspace on screen: `call` with the account's
     * token, then `apply` with the answer, if the lists are still that
     * workspace's, loaded with that token.
     */
    const act = <A>(
      accountId: string,
      workspaceId: string,
      call: (token: string) => Effect.Effect<A, MembersCallFailure>,
      apply: (current: MembersState, answer: A) => MembersState,
      badRequest: string = notices.notDone,
    ) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        const answer = yield* call(session.token).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* actionFailed(session, workspaceId, answer.failure, badRequest);
          return;
        }
        yield* updateState((current) =>
          isTarget(current, workspaceId, session.token) ? apply(current, answer.success) : current,
        );
      });

    /**
     * The end of the picked day, or `undefined` after saying it has passed.
     * The server checks again with its own clock.
     */
    const accessEnd = (day: CalendarDate | null) =>
      Effect.gen(function* () {
        if (day === null) {
          return null;
        }
        const endsAt = endOfLocalDay(day);
        if (DateTime.toEpochMillis(endsAt) <= (yield* Clock.currentTimeMillis)) {
          yield* setNotice(notices.dateHasPassed);
          return undefined;
        }
        return endsAt;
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

    const changeRole = (
      accountId: string,
      workspaceId: string,
      userId: string,
      role: GrantableRole,
    ) =>
      act(
        accountId,
        workspaceId,
        (token) => server.changeMemberRole(token, workspaceId, userId, role),
        replaceMember,
      );

    const setGuestAccessEnd = (
      accountId: string,
      workspaceId: string,
      userId: string,
      day: CalendarDate | null,
    ) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const endsAt = yield* accessEnd(day);
        if (endsAt === undefined) {
          return;
        }
        yield* act(
          accountId,
          workspaceId,
          (token) => server.setGuestAccessEnd(token, workspaceId, userId, endsAt),
          replaceMember,
          notices.dateHasPassed,
        );
      });

    const remove = (accountId: string, workspaceId: string, userId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.removeMember(token, workspaceId, userId),
        (current, answer) => ({ ...current, members: answer.members }),
      );

    const leave = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        const answer = yield* server.leaveWorkspace(session.token, workspaceId).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* actionFailed(session, workspaceId, answer.failure, notices.notDone);
          return;
        }
        // The rail drops it and the selection moves on; this service then
        // follows the new selection.
        yield* workspaces.workspaceGone(session, workspaceId);
      });

    const createInvite = (
      accountId: string,
      workspaceId: string,
      role: GrantableRole,
      guestAccessEndDay: CalendarDate | null,
    ) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const guestAccessEndsAt = yield* accessEnd(guestAccessEndDay);
        if (guestAccessEndsAt === undefined) {
          return;
        }
        yield* act(
          accountId,
          workspaceId,
          (token) => server.createInvite(token, workspaceId, { role, guestAccessEndsAt }),
          addCreatedInvite,
          notices.dateHasPassed,
        );
      });

    const revokeInvite = (accountId: string, workspaceId: string, inviteId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.revokeInvite(token, workspaceId, inviteId),
        (current, answer) => ({
          ...current,
          invites: answer.invites,
          createdInvite: current.createdInvite?.id === inviteId ? null : current.createdInvite,
        }),
      );

    const copyInviteLink = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        if (isOnScreen(current, accountId, workspaceId) && current.createdInvite !== null) {
          yield* setNotice(null);
          yield* clipboard
            .writeText(shareableInviteLink(current.createdInvite.link, build))
            .pipe(Effect.catch(() => setNotice(notices.notCopied)));
        }
      });

    const dismissInviteLink = (accountId: string, workspaceId: string) =>
      updateState((current) =>
        isOnScreen(current, accountId, workspaceId) ? { ...current, createdInvite: null } : current,
      );

    // Follow every selection change from now on, starting with the current one.
    yield* workspaces.follow(selectionChanged);
    yield* selectionChanged;

    return Members.of({
      view,
      refresh,
      changeRole,
      setGuestAccessEnd,
      remove,
      leave,
      createInvite,
      revokeInvite,
      copyInviteLink,
      dismissInviteLink,
    });
  });

export class Members extends Context.Service<
  Members,
  {
    readonly view: Effect.Effect<MembersView>;
    /** Loads the selected workspace's lists again. */
    readonly refresh: Effect.Effect<void>;
    changeRole(
      accountId: string,
      workspaceId: string,
      userId: string,
      role: GrantableRole,
    ): Effect.Effect<void>;
    /** Sets, or with `null` clears, the day a guest's access ends (see `CalendarDate`). */
    setGuestAccessEnd(
      accountId: string,
      workspaceId: string,
      userId: string,
      day: CalendarDate | null,
    ): Effect.Effect<void>;
    remove(accountId: string, workspaceId: string, userId: string): Effect.Effect<void>;
    /** The person leaves the workspace; it leaves the rail. */
    leave(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Creates an invite link and keeps it to show once. */
    createInvite(
      accountId: string,
      workspaceId: string,
      role: GrantableRole,
      guestAccessEndDay: CalendarDate | null,
    ): Effect.Effect<void>;
    revokeInvite(accountId: string, workspaceId: string, inviteId: string): Effect.Effect<void>;
    /** Copies the link just created to the clipboard. */
    copyInviteLink(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Forgets the link just created. */
    dismissInviteLink(accountId: string, workspaceId: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Members") {
  static readonly layer = (settings: MembersSettings) =>
    Layer.effect(Members, makeMembers(settings));
}

import {
  type CalendarDate,
  canManageInvites,
  type DesktopBuild,
  EmailInvitesDisabled,
  EmailInviteSendFailed,
  emailInviteTryLaterMessage,
  type GrantableRole,
  InvalidWorkspaceRequest,
  type Invite,
  InviteNotFound,
  type Member,
  MemberNotFound,
  type MembersView,
  NotSignedIn,
  SlackPersonNotFound,
  TooManyEmailInvites,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Clock, Context, DateTime, Effect, Layer, Ref, Result, Schema, Semaphore } from "effect";
import {
  inviteGoneNotice,
  resendCancelledSuffix,
  slackPersonGoneNotice,
} from "../../memberNotices.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession, sessionNotices } from "../accounts/accountSessions.ts";
import { type MembersCallFailure, RequestNotEncoded, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  addCreatedInvite,
  withoutInvite,
  clearEmailInviteOutcome,
  clearSlackInviteOutcome,
  endOfLocalDay,
  finishLoad,
  followSelection,
  isOnScreen,
  isPickableEndDay,
  isTarget,
  type MembersState,
  membersForView,
  noMembers,
  pickableEndYears,
  recordEmailInvitesSent,
  recordSlackInvitesSent,
  replaceInvites,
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

/** One Slack person to invite by email, decoded from IPC. */
export interface SlackInviteChoiceInput {
  readonly slackPersonId: string;
  readonly role: GrantableRole;
  readonly guestAccessEndDay: CalendarDate | null;
}

/** What people read when a members action goes wrong. No ids, codes or jargon. */
export const notices = {
  ...sessionNotices,
  notAllowed: "Your role in this workspace does not allow that.",
  memberGone: "That person is no longer in this workspace.",
  inviteGone: inviteGoneNotice,
  emailInvitesDisabled: "Email invites are not set up on this server.",
  emailInviteTryLater: emailInviteTryLaterMessage,
  slackPersonGone: slackPersonGoneNotice,
  dateHasPassed: "Pick an end date that has not passed yet.",
  dateOutOfRange: `Pick an end date between the years ${pickableEndYears.first} and ${pickableEndYears.last}.`,
  notDone: "Zeke could not do that. Try again.",
  notCopied: "Zeke could not copy the link. Select it and copy it yourself.",
  noLongerIn: (workspaceName: string) => `You are no longer in ${workspaceName}.`,
} as const;

/** The workspace's name for "You are no longer in …", when the rail had none. */
const unnamedWorkspace = "this workspace";

/**
 * The notice for a 400. The request was checked before it was sent, so
 * when it carried a date, the date has passed by the server's clock.
 */
const badRequestNotice = (sentADate: boolean) =>
  sentADate ? notices.dateHasPassed : notices.notDone;

/** Checks a picked guest end day without mutating state. */
const resolveAccessEnd = (day: CalendarDate | null) =>
  Effect.gen(function* () {
    if (day === null) {
      return { ok: true as const, value: null };
    }
    if (!isPickableEndDay(day)) {
      return { ok: false as const, notice: notices.dateOutOfRange };
    }
    const endsAt = endOfLocalDay(day);
    if (DateTime.toEpochMillis(endsAt) <= (yield* Clock.currentTimeMillis)) {
      return { ok: false as const, notice: notices.dateHasPassed };
    }
    return { ok: true as const, value: endsAt };
  });

/** The notice for a refused action; `badRequest` is the one for a 400. */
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
  if (failure instanceof EmailInvitesDisabled) {
    return notices.emailInvitesDisabled;
  }
  if (failure instanceof TooManyEmailInvites) {
    return notices.emailInviteTryLater;
  }
  if (failure instanceof EmailInviteSendFailed) {
    return `${failure.message}${resendCancelledSuffix}`;
  }
  if (failure instanceof SlackPersonNotFound) {
    return notices.slackPersonGone;
  }
  if (failure instanceof WorkspaceActionNotAllowed) {
    return notices.notAllowed;
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return badRequest;
  }
  if (failure instanceof RequestNotEncoded) {
    return notices.notDone;
  }
  return notices.unreachable;
};

/** The live invites and email capability after a load; `invites: null` when the role may not see them. */
interface InvitesAnswer {
  readonly invites: ReadonlyArray<Invite> | null;
  readonly emailEnabled: boolean;
}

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
    // Invite mutations run one at a time so an earlier response's invite list
    // can never overwrite a later mutation's live invites.
    const inviteWriteLock = yield* Semaphore.make(1);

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

    /** The live invites and whether email invites are enabled, or `invites: null` when disallowed. */
    const loadInvites = (load: StartedMembersLoad, members: ReadonlyArray<Member>) => {
      const you = members.find((member) => member.userId === load.accountId);
      if (you === undefined || !canManageInvites(you.role)) {
        return Effect.succeed<InvitesAnswer>({ invites: null, emailEnabled: false });
      }
      return server.listInvites(load.token, load.workspaceId).pipe(
        Effect.map((answer): InvitesAnswer => ({
          invites: answer.invites,
          emailEnabled: answer.emailEnabled ?? false,
        })),
        // The role changed between the two answers.
        Effect.catchTag("WorkspaceActionNotAllowed", () =>
          Effect.succeed<InvitesAnswer>({ invites: null, emailEnabled: false }),
        ),
      );
    };

    const runLoad = (load: StartedMembersLoad): Effect.Effect<void> =>
      Effect.gen(function* () {
        const answer = yield* Effect.gen(function* () {
          const { members } = yield* server.listMembers(load.token, load.workspaceId);
          const loadedInvites = yield* loadInvites(load, members);
          return {
            members,
            invites: loadedInvites.invites,
            emailEnabled: loadedInvites.emailEnabled,
          };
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
          workspaceName: workspace?.name ?? unnamedWorkspace,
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
        const lookup = yield* findSession(accounts, accountId);
        if (lookup.found) {
          return lookup.session;
        }
        yield* setNotice(lookup.notice);
        return undefined;
      });

    /** Shows a refused action, and repairs what the refusal says is out of date. */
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
          yield* workspaceGone(
            session,
            workspaceId,
            current.target?.workspaceName ?? unnamedWorkspace,
          );
          return;
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
        if (
          failure instanceof MemberNotFound ||
          failure instanceof InviteNotFound ||
          failure instanceof EmailInviteSendFailed ||
          failure instanceof EmailInvitesDisabled ||
          failure instanceof WorkspaceActionNotAllowed
        ) {
          // The lists, email setup, or the person's own role were out of date.
          yield* reload;
        }
        const notice = noticeFor(failure, badRequest);
        // Only show the notice if this workspace and session are still on screen:
        // `reload` may have found the workspace gone, or the person may have switched.
        yield* updateState((next) =>
          isTarget(next, workspaceId, session.token) ? { ...next, notice } : next,
        );
      });

    /**
     * Runs one action on the workspace on screen: clears the notice (and any
     * action-specific state via `prepare`), sends `call` with the account's
     * token, then runs `succeeded` with the answer, or shows the refusal.
     * `badRequest` is the notice for a 400.
     */
    const act = <A>(
      accountId: string,
      workspaceId: string,
      call: (token: string) => Effect.Effect<A, MembersCallFailure>,
      succeeded: (session: SignedInSession, answer: A) => Effect.Effect<void>,
      badRequest: string = notices.notDone,
      prepare: (current: MembersState) => MembersState = (current) => current,
    ) =>
      Effect.gen(function* () {
        yield* updateState((current) =>
          isOnScreen(current, accountId, workspaceId)
            ? { ...prepare(current), notice: null }
            : current,
        );
        const session = yield* sessionFor(accountId, workspaceId);
        if (session === undefined) {
          return;
        }
        const answer = yield* call(session.token).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* actionFailed(session, workspaceId, answer.failure, badRequest);
          return;
        }
        yield* succeeded(session, answer.success);
      });

    /**
     * An action's success step that puts the answer into the lists with
     * `apply`, if they are still `workspaceId`'s, loaded with the token the
     * action was sent with.
     */
    const applyAnswer =
      <A>(workspaceId: string, apply: (current: MembersState, answer: A) => MembersState) =>
      (session: SignedInSession, answer: A) =>
        updateState((current) =>
          isTarget(current, workspaceId, session.token) ? apply(current, answer) : current,
        );

    /**
     * The end of the picked day, or `undefined` after saying it is out of
     * range or has passed. The server checks again with its own clock.
     */
    const accessEnd = (day: CalendarDate | null) =>
      Effect.gen(function* () {
        const resolved = yield* resolveAccessEnd(day);
        if (!resolved.ok) {
          yield* setNotice(resolved.notice);
          return undefined;
        }
        return resolved.value;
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
      // Live updates show no notice and leave the one on screen alone.
      const { target } = yield* Ref.get(state);
      if (target?.token !== undefined) {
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
        applyAnswer(workspaceId, replaceMember),
      );

    const setGuestAccessEnd = (
      accountId: string,
      workspaceId: string,
      userId: string,
      day: CalendarDate | null,
    ) =>
      Effect.gen(function* () {
        const endsAt = yield* accessEnd(day);
        if (endsAt === undefined) {
          return;
        }
        yield* act(
          accountId,
          workspaceId,
          (token) => server.setGuestAccessEnd(token, workspaceId, userId, endsAt),
          applyAnswer(workspaceId, replaceMember),
          badRequestNotice(endsAt !== null),
        );
      });

    const remove = (accountId: string, workspaceId: string, userId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.removeMember(token, workspaceId, userId),
        applyAnswer(workspaceId, (current, answer) => ({ ...current, members: answer.members })),
      );

    const leave = (accountId: string, workspaceId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.leaveWorkspace(token, workspaceId),
        // The rail drops it and the selection moves on; this service then
        // follows the new selection. Its unsent messages go too.
        (session) => workspaces.left(session, workspaceId),
      );

    const createInvite = (
      accountId: string,
      workspaceId: string,
      role: GrantableRole,
      guestAccessEndDay: CalendarDate | null,
      slackPersonId: string | null = null,
    ) =>
      Effect.gen(function* () {
        const guestAccessEndsAt = yield* accessEnd(guestAccessEndDay);
        if (guestAccessEndsAt === undefined) {
          return;
        }
        yield* act(
          accountId,
          workspaceId,
          (token) =>
            server.createInvite(token, workspaceId, { role, guestAccessEndsAt, slackPersonId }),
          applyAnswer(workspaceId, addCreatedInvite),
          badRequestNotice(guestAccessEndsAt !== null),
        );
      }).pipe(Semaphore.withPermit(inviteWriteLock));

    const revokeInvite = (accountId: string, workspaceId: string, inviteId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.revokeInvite(token, workspaceId, inviteId),
        applyAnswer(workspaceId, (current, answer) =>
          replaceInvites(current, answer.invites, {
            ...(answer.emailEnabled === undefined ? {} : { emailEnabled: answer.emailEnabled }),
            clearCreatedId: inviteId,
          }),
        ),
      ).pipe(Semaphore.withPermit(inviteWriteLock));

    /**
     * Validates local guest end dates, clears any prior outcome, and sends a
     * batch of email or Slack invites, sharing refusal and off-screen handling.
     */
    const sendBatchInvites = <A>(input: {
      readonly accountId: string;
      readonly workspaceId: string;
      readonly endDays: ReadonlyArray<CalendarDate | null>;
      readonly clearOutcome: (current: MembersState) => MembersState;
      readonly recordOutcome: (current: MembersState, answer: A) => MembersState;
      readonly send: (
        token: string,
        resolvedEnds: ReadonlyArray<DateTime.Utc | null>,
      ) => Effect.Effect<A, MembersCallFailure>;
    }) =>
      Effect.gen(function* () {
        if (!isOnScreen(yield* Ref.get(state), input.accountId, input.workspaceId)) {
          return;
        }
        const resolvedEnds: Array<DateTime.Utc | null> = [];
        for (const day of input.endDays) {
          const resolved = yield* resolveAccessEnd(day);
          if (!resolved.ok) {
            yield* updateState((current) =>
              isOnScreen(current, input.accountId, input.workspaceId)
                ? { ...input.clearOutcome(current), notice: resolved.notice }
                : current,
            );
            return;
          }
          resolvedEnds.push(resolved.value);
        }
        const sentADate = resolvedEnds.some((endsAt) => endsAt !== null);
        yield* act(
          input.accountId,
          input.workspaceId,
          (token) => input.send(token, resolvedEnds),
          applyAnswer(input.workspaceId, input.recordOutcome),
          badRequestNotice(sentADate),
          input.clearOutcome,
        );
      }).pipe(Semaphore.withPermit(inviteWriteLock));

    const sendEmailInvites = (
      accountId: string,
      workspaceId: string,
      emails: ReadonlyArray<string>,
      role: GrantableRole,
      guestAccessEndDay: CalendarDate | null,
    ) =>
      sendBatchInvites({
        accountId,
        workspaceId,
        endDays: [guestAccessEndDay],
        clearOutcome: clearEmailInviteOutcome,
        recordOutcome: recordEmailInvitesSent,
        send: (token, [guestAccessEndsAt = null]) =>
          server.sendEmailInvites(token, workspaceId, { emails, role, guestAccessEndsAt }),
      });

    const sendSlackInvites = (
      accountId: string,
      workspaceId: string,
      people: ReadonlyArray<SlackInviteChoiceInput>,
    ) =>
      sendBatchInvites({
        accountId,
        workspaceId,
        endDays: people.map((person) => person.guestAccessEndDay),
        clearOutcome: clearSlackInviteOutcome,
        recordOutcome: recordSlackInvitesSent,
        send: (token, resolvedEnds) =>
          server.sendSlackInvites(
            token,
            workspaceId,
            people.map((person, index) => ({
              slackPersonId: person.slackPersonId,
              role: person.role,
              guestAccessEndsAt: resolvedEnds[index] ?? null,
            })),
          ),
      });

    const resendInvite = (accountId: string, workspaceId: string, inviteId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.resendInvite(token, workspaceId, inviteId),
        applyAnswer(workspaceId, (current, answer) => replaceInvites(current, answer.invites)),
      ).pipe(Semaphore.withPermit(inviteWriteLock));

    const regenerateInvite = (accountId: string, workspaceId: string, inviteId: string) =>
      act(
        accountId,
        workspaceId,
        (token) => server.regenerateInvite(token, workspaceId, inviteId),
        applyAnswer(workspaceId, (current, created) =>
          addCreatedInvite(withoutInvite(current, inviteId), created),
        ),
      ).pipe(Semaphore.withPermit(inviteWriteLock));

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
      refreshQuietly,
      changeRole,
      setGuestAccessEnd,
      remove,
      leave,
      createInvite,
      sendEmailInvites,
      sendSlackInvites,
      resendInvite,
      regenerateInvite,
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
    /**
     * Loads the selected workspace's lists again without touching the
     * notice, for `Live` when the room says the members changed.
     */
    readonly refreshQuietly: Effect.Effect<void>;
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
    /**
     * Creates an invite link and keeps it to show once; `slackPersonId`
     * names the Slack person of Settings › Slack › Members it is made for.
     */
    createInvite(
      accountId: string,
      workspaceId: string,
      role: GrantableRole,
      guestAccessEndDay: CalendarDate | null,
      slackPersonId?: string | null,
    ): Effect.Effect<void>;
    sendEmailInvites(
      accountId: string,
      workspaceId: string,
      emails: ReadonlyArray<string>,
      role: GrantableRole,
      guestAccessEndDay: CalendarDate | null,
    ): Effect.Effect<void>;
    sendSlackInvites(
      accountId: string,
      workspaceId: string,
      people: ReadonlyArray<SlackInviteChoiceInput>,
    ): Effect.Effect<void>;
    resendInvite(accountId: string, workspaceId: string, inviteId: string): Effect.Effect<void>;
    /**
     * Swaps a live copyable link for a fresh one with the same role and end
     * date in one write, and keeps the new one to show once.
     */
    regenerateInvite(accountId: string, workspaceId: string, inviteId: string): Effect.Effect<void>;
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

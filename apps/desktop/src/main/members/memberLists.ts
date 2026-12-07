import {
  type CalendarDate,
  type CreatedInvite,
  type CreatedInviteView,
  type DesktopBuild,
  desktopBuildQueryParameter,
  type EmailInvitesOutcomeView,
  type EmailInvitesSent,
  type Invite,
  type InviteView,
  type Member,
  type MembersStatus,
  type MemberView,
  type SlackInvitesOutcomeView,
  type SlackInvitesSent,
  type WorkspaceMembersView,
} from "@zeke/shared";
import { isPickableEndDay, pickableEndYears } from "@zeke/shared/desktopInvites";
import { DateTime } from "effect";

/**
 * What the app knows about the people and invite links of the selected
 * workspace. Plain values and pure functions; `Members` keeps them in one
 * `Ref` and tells the window after every change.
 *
 * Rules:
 *
 * - The lists follow the selection (`followSelection`). They are loaded
 *   with the selecting account's token, and only while that account is
 *   `signed-in`, as for the workspace lists.
 * - Only the latest load counts: an answer applies while `load` is still
 *   its number. Selecting another workspace, or the account moving to
 *   another token, starts a new load or none, so a late answer changes
 *   nothing. An action's answer applies only while the target is still the
 *   workspace and token it was sent with (`isTarget`).
 * - A failed load keeps the lists it had and only changes the status.
 * - The link just created exists only in the server's answer to the create,
 *   so it is kept here until it is dismissed or another workspace is
 *   selected, and never written anywhere.
 */

/**
 * The workspace the lists are for, and the token they are loaded with:
 * the selected workspace, as `Members` reads it from `Workspaces` and
 * `Accounts`.
 */
export interface MembersTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  /** Its name in the rail, for "You are no longer in …". */
  readonly workspaceName: string;
  /** The account's signed-in token; `undefined` while the account is not `signed-in`. */
  readonly token: string | undefined;
}

export interface MembersState {
  /** `undefined` when no workspace is selected. */
  readonly target: MembersTarget | undefined;
  readonly status: MembersStatus;
  readonly members: ReadonlyArray<Member>;
  /** `null` when the person's role may not see them, or they never loaded. */
  readonly invites: ReadonlyArray<Invite> | null;
  /** Whether this server is configured to send email invites. */
  readonly emailEnabled: boolean;
  readonly createdInvite: CreatedInvite | null;
  /** Invites created before the initial invite list loaded, so dismissing `createdInvite` never loses them. */
  readonly pendingCreatedInvites: ReadonlyArray<Invite>;
  /** Outcome of the last batch email invite send in this workspace, if any. */
  readonly emailInviteOutcome: EmailInvitesOutcomeView | null;
  /** Outcome of the last batch Slack invite send in this workspace, if any. */
  readonly slackInviteOutcome: SlackInvitesOutcomeView | null;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
  /** `invitesVersion` when the in-flight load started, so a stale load never clobbers a newer write. */
  readonly loadInvitesVersion: number;
  /** Monotonic counter bumped by every invite write in this workspace. */
  readonly invitesVersion: number;
  /** The number of the last load started, to number the next one. */
  readonly lastLoad: number;
  readonly notice: string | null;
}

export const noMembers: MembersState = {
  target: undefined,
  status: "loading",
  members: [],
  invites: null,
  emailEnabled: false,
  createdInvite: null,
  pendingCreatedInvites: [],
  emailInviteOutcome: null,
  slackInviteOutcome: null,
  load: undefined,
  loadInvitesVersion: 0,
  invitesVersion: 0,
  lastLoad: 0,
  notice: null,
};

/** A load to run: the lists of `workspaceId`, with `token`. */
export interface StartedMembersLoad {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly load: number;
}

/**
 * Whether the lists are for this account's workspace, whatever token they
 * are loaded with: the workspace on screen, which the window's actions name.
 */
export const isOnScreen = (state: MembersState, accountId: string, workspaceId: string) =>
  state.target !== undefined &&
  state.target.accountId === accountId &&
  state.target.workspaceId === workspaceId;

/**
 * Whether the lists are still those of `workspaceId`, loaded with `token`:
 * an action's answer applies only then. The token names the account.
 */
export const isTarget = (state: MembersState, workspaceId: string, token: string) =>
  state.target !== undefined &&
  state.target.workspaceId === workspaceId &&
  state.target.token === token;

/** Starts a new load of the target's lists, if it has a token. */
export const startLoad = (
  state: MembersState,
): readonly [StartedMembersLoad | undefined, MembersState] => {
  const { target } = state;
  if (target === undefined || target.token === undefined) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  return [
    { accountId: target.accountId, workspaceId: target.workspaceId, token: target.token, load },
    { ...state, load, loadInvitesVersion: state.invitesVersion, lastLoad: load },
  ];
};

/**
 * Brings the state in line with the selection. Another workspace starts
 * from empty lists and no notice; the same workspace with a new token is
 * loaded again and keeps its lists meanwhile. Returns the load to start,
 * if any.
 */
export const followSelection = (
  state: MembersState,
  selection: MembersTarget | null,
): readonly [StartedMembersLoad | undefined, MembersState] => {
  if (selection === null) {
    return [undefined, { ...noMembers, lastLoad: state.lastLoad }];
  }
  const target = selection;
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad({
      ...noMembers,
      target,
      status: selection.token === undefined ? "unreachable" : "loading",
      lastLoad: state.lastLoad,
    });
  }
  if (state.target?.token === selection.token) {
    // Only the name can have changed.
    return [undefined, { ...state, target }];
  }
  if (selection.token === undefined) {
    // The account is being checked again, or could not be: keep the lists,
    // send nothing, and forget any load still out.
    return [undefined, { ...state, target, status: "unreachable", load: undefined }];
  }
  return startLoad({ ...state, target });
};

/** What a load's answers were. */
export type MembersLoadOutcome =
  | {
      readonly kind: "loaded";
      readonly members: ReadonlyArray<Member>;
      readonly invites: ReadonlyArray<Invite> | null;
      readonly emailEnabled: boolean;
    }
  | { readonly kind: "failed" };

const inviteFromCreated = (created: CreatedInvite): Invite => {
  const { link: _link, ...fields } = created;
  return { ...fields, _tag: "Invite" };
};

/** Records the answer of load number `load`, if it is still the latest. */
export const finishLoad = (
  state: MembersState,
  load: number,
  outcome: MembersLoadOutcome,
): MembersState => {
  if (state.load !== load) {
    return state;
  }
  if (outcome.kind === "loaded") {
    const keepNewerInvites =
      outcome.invites !== null &&
      state.invites !== null &&
      state.invitesVersion !== state.loadInvitesVersion;
    const loadedInvites =
      outcome.invites !== null && state.invites === null && state.pendingCreatedInvites.length > 0
        ? [
            ...state.pendingCreatedInvites.filter(
              (pending) => !outcome.invites!.some((candidate) => candidate.id === pending.id),
            ),
            ...outcome.invites,
          ]
        : outcome.invites;
    return {
      ...state,
      status: "loaded",
      members: outcome.members,
      invites: keepNewerInvites ? state.invites : loadedInvites,
      emailEnabled: keepNewerInvites ? state.emailEnabled : outcome.emailEnabled,
      pendingCreatedInvites: [],
      load: undefined,
    };
  }
  return { ...state, status: "unreachable", load: undefined };
};

/** Puts a changed member in place of the one with their user id. */
export const replaceMember = (state: MembersState, member: Member): MembersState => ({
  ...state,
  members: state.members.map((candidate) =>
    candidate.userId === member.userId ? member : candidate,
  ),
});

/** Keeps the link just created, and lists it first among the live links. */
export const addCreatedInvite = (state: MembersState, created: CreatedInvite): MembersState => {
  const invite = inviteFromCreated(created);
  return {
    ...state,
    createdInvite: created,
    invitesVersion: state.invites === null ? state.invitesVersion : state.invitesVersion + 1,
    pendingCreatedInvites:
      state.invites === null
        ? [
            invite,
            ...state.pendingCreatedInvites.filter((candidate) => candidate.id !== created.id),
          ]
        : [],
    invites:
      state.invites === null
        ? null
        : [invite, ...state.invites.filter((candidate) => candidate.id !== created.id)],
  };
};

/** Drops one invite from the live links, as a regenerated link's old one is. */
export const withoutInvite = (state: MembersState, inviteId: string): MembersState => ({
  ...state,
  pendingCreatedInvites: state.pendingCreatedInvites.filter((invite) => invite.id !== inviteId),
  invites: state.invites === null ? null : state.invites.filter((invite) => invite.id !== inviteId),
});

/** Replaces the live invites list from an invite mutation (revoke or resend). */
export const replaceInvites = (
  state: MembersState,
  invites: ReadonlyArray<Invite>,
  options?: { readonly emailEnabled?: boolean; readonly clearCreatedId?: string },
): MembersState => ({
  ...state,
  invites,
  invitesVersion: state.invitesVersion + 1,
  pendingCreatedInvites: [],
  emailEnabled: options?.emailEnabled ?? state.emailEnabled,
  createdInvite:
    options?.clearCreatedId !== undefined && state.createdInvite?.id === options.clearCreatedId
      ? null
      : state.createdInvite,
});

/** Applies the server's answer to a batch of email invites. */
export const recordEmailInvitesSent = (
  state: MembersState,
  answer: EmailInvitesSent,
): MembersState => ({
  ...replaceInvites(state, answer.invites),
  emailInviteOutcome: {
    sentEmails: answer.sent.flatMap((invite) => (invite.email != null ? [invite.email] : [])),
    alreadyMembers: answer.alreadyMembers,
    failed: answer.failed,
  },
});

/** Clears the last email invite batch summary when a new send starts or fails locally. */
export const clearEmailInviteOutcome = (state: MembersState): MembersState =>
  state.emailInviteOutcome === null ? state : { ...state, emailInviteOutcome: null };

/** Applies the server's answer to a batch of Slack email invites. */
export const recordSlackInvitesSent = (
  state: MembersState,
  answer: SlackInvitesSent,
): MembersState => ({
  ...replaceInvites(state, answer.invites),
  slackInviteOutcome: {
    sentCount: answer.sent.length,
    alreadyMembers: answer.alreadyMembers,
    noEmail: answer.noEmail,
    duplicateEmail: answer.duplicateEmail,
    failed: answer.failed,
  },
});

/** Clears the last Slack invite batch summary when a new send starts or fails locally. */
export const clearSlackInviteOutcome = (state: MembersState): MembersState =>
  state.slackInviteOutcome === null ? state : { ...state, slackInviteOutcome: null };

/**
 * The link to share. A development build adds `?desktop_build=development`
 * to its address, before the fragment, so the invite page opens the
 * development app's scheme; an installed build shares it as the server
 * made it. A link that is not an address is shared unchanged.
 */
export const shareableInviteLink = (link: string, build: DesktopBuild) => {
  if (build === "installed") {
    return link;
  }
  const url = URL.parse(link);
  if (url === null) {
    return link;
  }
  url.searchParams.set(desktopBuildQueryParameter, "development");
  return url.toString();
};

export { isPickableEndDay, pickableEndYears };

/**
 * The instant a guest's access ends for a day the window picked: the end
 * of that day (23:59:59.999) in this computer's local time zone. See
 * `CalendarDate` in `@zeke/shared`. Only for a day {@link isPickableEndDay}
 * accepts.
 */
export const endOfLocalDay = (day: CalendarDate): DateTime.Utc => {
  const [year = 0, month = 0, date = 0] = day.split("-").map(Number);
  return DateTime.fromDateUnsafe(new Date(year, month - 1, date, 23, 59, 59, 999));
};

const toMemberView = ({ _tag, ...fields }: Member, accountId: string, now: number): MemberView => ({
  ...fields,
  accessEnded: fields.accessEndsAt !== null && DateTime.toEpochMillis(fields.accessEndsAt) <= now,
  isYou: fields.userId === accountId,
});

const toInviteView = ({ _tag, ...fields }: Invite): InviteView => fields;

const toCreatedInviteView = (
  { _tag, ...fields }: CreatedInvite,
  build: DesktopBuild,
): CreatedInviteView => ({ ...fields, link: shareableInviteLink(fields.link, build) });

/**
 * The lists as the window sees them, at `now` (epoch milliseconds): no
 * token, no load numbers. `null` when no workspace is selected.
 */
export const membersForView = (
  state: MembersState,
  build: DesktopBuild,
  now: number,
): WorkspaceMembersView | null => {
  const { target } = state;
  if (target === undefined) {
    return null;
  }
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    members: state.members.map((member) => toMemberView(member, target.accountId, now)),
    invites: state.invites === null ? null : state.invites.map(toInviteView),
    createdInvite:
      state.createdInvite === null ? null : toCreatedInviteView(state.createdInvite, build),
    emailEnabled: state.emailEnabled,
    ...(state.emailInviteOutcome === null ? {} : { emailInviteOutcome: state.emailInviteOutcome }),
    ...(state.slackInviteOutcome === null ? {} : { slackInviteOutcome: state.slackInviteOutcome }),
  };
};

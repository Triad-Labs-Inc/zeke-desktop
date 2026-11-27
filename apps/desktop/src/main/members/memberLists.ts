import {
  type CalendarDate,
  type CreatedInvite,
  type CreatedInviteView,
  type DesktopBuild,
  desktopBuildQueryParameter,
  type Invite,
  type InviteView,
  type Member,
  type MembersStatus,
  type MemberView,
  type WorkspaceMembersView,
} from "@zeke/shared";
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

/** The workspace the lists are for, and the token they are loaded with. */
export interface MembersTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  /** Its name in the rail, for "You are no longer in …". */
  readonly workspaceName: string;
  /** The account's token; `undefined` while the account is not `signed-in`. */
  readonly token: string | undefined;
}

export interface MembersState {
  /** `undefined` when no workspace is selected. */
  readonly target: MembersTarget | undefined;
  readonly status: MembersStatus;
  readonly members: ReadonlyArray<Member>;
  /** `null` when the person's role may not see them, or they never loaded. */
  readonly invites: ReadonlyArray<Invite> | null;
  readonly createdInvite: CreatedInvite | null;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
  /** The number of the last load started, to number the next one. */
  readonly lastLoad: number;
  readonly notice: string | null;
}

export const noMembers: MembersState = {
  target: undefined,
  status: "loading",
  members: [],
  invites: null,
  createdInvite: null,
  load: undefined,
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

/** The selected workspace, as `Members` reads it from `Workspaces` and `Accounts`. */
export interface FollowedSelection {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  /** The account's signed-in token, or `undefined` when it is not `signed-in`. */
  readonly token: string | undefined;
}

const isSameWorkspace = (target: MembersTarget | undefined, selection: FollowedSelection) =>
  target !== undefined &&
  target.accountId === selection.accountId &&
  target.workspaceId === selection.workspaceId;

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
    { ...state, load, lastLoad: load },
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
  selection: FollowedSelection | null,
): readonly [StartedMembersLoad | undefined, MembersState] => {
  if (selection === null) {
    return [undefined, { ...noMembers, lastLoad: state.lastLoad }];
  }
  const target: MembersTarget = selection;
  if (!isSameWorkspace(state.target, selection)) {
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
    }
  | { readonly kind: "failed" };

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
    return {
      ...state,
      status: "loaded",
      members: outcome.members,
      invites: outcome.invites,
      load: undefined,
    };
  }
  return { ...state, status: "unreachable", load: undefined };
};

/**
 * Whether the lists are still those of `workspaceId`, loaded with `token`:
 * an action's answer applies only then.
 */
export const isTarget = (state: MembersState, workspaceId: string, token: string) =>
  state.target !== undefined &&
  state.target.workspaceId === workspaceId &&
  state.target.token === token;

/** Puts a changed member in place of the one with their user id. */
export const replaceMember = (state: MembersState, member: Member): MembersState => ({
  ...state,
  members: state.members.map((candidate) =>
    candidate.userId === member.userId ? member : candidate,
  ),
});

/** Keeps the link just created, and lists it first among the live links. */
export const addCreatedInvite = (state: MembersState, created: CreatedInvite): MembersState => {
  const { link: _link, ...fields } = created;
  const invite: Invite = { ...fields, _tag: "Invite" };
  return {
    ...state,
    createdInvite: created,
    invites:
      state.invites === null
        ? null
        : [invite, ...state.invites.filter((candidate) => candidate.id !== created.id)],
  };
};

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

/**
 * The instant a guest's access ends for a day the window picked: the end
 * of that day (23:59:59.999) in this computer's local time zone. See
 * `CalendarDate` in `@zeke/shared`.
 */
export const endOfLocalDay = (day: CalendarDate): DateTime.Utc => {
  const [year = 0, month = 0, date = 0] = day.split("-").map(Number);
  return DateTime.fromDateUnsafe(new Date(year, month - 1, date, 23, 59, 59, 999));
};

const toMemberView = (member: Member, accountId: string, now: number): MemberView => ({
  userId: member.userId,
  name: member.name,
  email: member.email,
  image: member.image,
  role: member.role,
  accessEndsAt: member.accessEndsAt,
  accessEnded: member.accessEndsAt !== null && DateTime.toEpochMillis(member.accessEndsAt) <= now,
  isYou: member.userId === accountId,
});

const toInviteView = ({ _tag, ...fields }: Invite): InviteView => fields;

const toCreatedInviteView = (created: CreatedInvite, build: DesktopBuild): CreatedInviteView => ({
  id: created.id,
  role: created.role,
  link: shareableInviteLink(created.link, build),
  expiresAt: created.expiresAt,
  guestAccessEndsAt: created.guestAccessEndsAt,
});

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
  };
};

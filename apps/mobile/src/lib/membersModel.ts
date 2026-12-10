import {
  canChangeMemberRole,
  canManageMembers,
  canRemoveMember,
  canSetGuestAccessEnd,
  type PersonInWorkspace,
} from "@zeke/shared/workspacePermissions";
import { formatDay } from "./channelManagementModel.ts";
import { endOfDayIn, type GuestEndChoice } from "./invitesModel.ts";
import { roleLabel } from "./roleNames.ts";
import type { GrantableRole, Member, WorkspaceRole } from "./wire.ts";

/**
 * The Members screen as pure functions, in the desktop Members page's
 * words (`members.tsx`, `member-actions.tsx`). Who may change whom is
 * `@zeke/shared/workspacePermissions`; the server checks it again.
 */

export interface MemberSection {
  readonly key: WorkspaceRole;
  readonly title: string;
  readonly data: ReadonlyArray<Member>;
}

const sectionTitles: Readonly<Record<WorkspaceRole, string>> = {
  owner: "Owners",
  admin: "Admins",
  member: "Members",
  guest: "Guests",
};

const sectionOrder: ReadonlyArray<WorkspaceRole> = ["owner", "admin", "member", "guest"];

/** The search as compared: trimmed, ignoring case. */
export const memberNeedle = (query: string) => query.trim().toLowerCase();

const matches = (member: Member, needle: string) =>
  needle === "" ||
  member.name.toLowerCase().includes(needle) ||
  member.email.toLowerCase().includes(needle);

/**
 * The workspace's people matching `needle` by name or email, grouped by
 * role (owners, admins, members, guests), each group in the server's order
 * (by when they joined). Empty groups are left out.
 */
export const memberSectionsOf = (
  members: ReadonlyArray<Member>,
  needle: string,
): ReadonlyArray<MemberSection> => {
  const byRole = new Map<WorkspaceRole, Array<Member>>();
  for (const member of members) {
    if (!matches(member, needle)) {
      continue;
    }
    const group = byRole.get(member.role);
    if (group === undefined) {
      byRole.set(member.role, [member]);
    } else {
      group.push(member);
    }
  }
  return sectionOrder.flatMap((role) => {
    const data = byRole.get(role);
    return data === undefined ? [] : [{ key: role, title: sectionTitles[role], data }];
  });
};

/** Whether a guest's access has ended by `now`. */
export const hasAccessEnded = (member: Pick<Member, "accessEndsAt">, now: number) =>
  member.accessEndsAt !== null && Date.parse(member.accessEndsAt) <= now;

/** "Access ends 31 Jan 2027", "Access ended 1 Dec 2026", or `null` without an end date. */
export const accessEndLine = (member: Pick<Member, "accessEndsAt">, now: number) =>
  member.accessEndsAt === null
    ? null
    : `${hasAccessEnded(member, now) ? "Access ended" : "Access ends"} ${formatDay(member.accessEndsAt)}`;

/** A row's second line: the role, and a guest's end date. */
export const memberRowDetail = (member: Member, now: number) => {
  const end = accessEndLine(member, now);
  return end === null ? roleLabel(member.role) : `${roleLabel(member.role)} · ${end}`;
};

/** A row's name: "(you)" after the person's own. */
export const memberRowName = (member: Pick<Member, "name" | "userId">, viewerId: string) =>
  member.userId === viewerId ? `${member.name} (you)` : member.name;

/**
 * The others of the conversation a tap on `member` opens: none for the
 * person themselves, whose conversation with nobody else is their notes.
 */
export const conversationUserIdsOf = (member: Pick<Member, "userId">, viewerId: string) =>
  member.userId === viewerId ? [] : [member.userId];

/** The roles a role change lists, in the order the sheet shows them. */
const roleOrder: ReadonlyArray<GrantableRole> = ["admin", "member", "guest"];

/** What `viewer` may change about `target`: the roles they may give, the end date, removing them. */
export const manageAbilitiesOf = (viewer: PersonInWorkspace, target: Member) => {
  const person = { userId: target.userId, role: target.role };
  const roles = roleOrder.filter(
    (role) =>
      role !== target.role && canChangeMemberRole({ actor: viewer, target: person, newRole: role }),
  );
  return {
    roles,
    accessEnd: canSetGuestAccessEnd({ actor: viewer, target: person }),
    remove: canRemoveMember({ actor: viewer, target: person }),
  };
};

/** Whether `viewer` may change anything about `target`: the row's Manage button. */
export const canManage = (viewer: PersonInWorkspace, target: Member) => {
  if (!canManageMembers(viewer.role)) {
    return false;
  }
  const can = manageAbilitiesOf(viewer, target);
  return can.roles.length > 0 || can.accessEnd || can.remove;
};

/** What each role change says, as a button. */
export const roleChangeLabels: Readonly<Record<GrantableRole, string>> = {
  admin: "Make admin",
  member: "Make member",
  guest: "Make guest",
};

/** The end dates a guest's last day offers, as Invite people's choices. */
export const guestEndPresets: ReadonlyArray<Exclude<GuestEndChoice, "none">> = ["7", "30", "90"];

export const guestEndPresetLabels: Readonly<Record<Exclude<GuestEndChoice, "none">, string>> = {
  "7": "1 week",
  "30": "30 days",
  "90": "90 days",
};

/** The end of the guest's last day, `days` from `now` on the phone's calendar (as Invite people). */
export const accessEndsAtFor = (days: Exclude<GuestEndChoice, "none">, now: number): string =>
  endOfDayIn(Number(days), now);

/** The confirmation of removing someone. */
export const removeMemberConfirmation = (name: string, workspaceName: string) => ({
  title: `Remove ${name}?`,
  message: `They lose access to ${workspaceName} at once. They can come back only with a new invite.`,
  action: "Remove",
});

/** The confirmation of a role change that takes the person out of running the workspace or adds them. */
export const roleChangeConfirmation = (name: string, role: GrantableRole) => ({
  title: `${roleChangeLabels[role]}?`,
  message:
    role === "guest"
      ? `${name} will see only the channels they are added to.`
      : role === "admin"
        ? `${name} will be able to invite, remove and manage people.`
        : `${name} will take part as a full member.`,
  action: roleChangeLabels[role],
});

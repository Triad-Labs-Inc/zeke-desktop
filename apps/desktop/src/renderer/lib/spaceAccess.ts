import type { DocRole } from "@zeke/shared";
import { byNameThenId } from "@zeke/shared/docRules";
import type { DocDetailsEncoded, DocEncoded } from "../../docsIpc.ts";
import type { SpaceDetailsEncoded } from "../../spacesIpc.ts";
import { shareRoles } from "./docShare.ts";

/**
 * Who may do what to a Space and its documents, as the window shows it
 * (boards A5, A6a, A6b), plain and pure. The server decides each action;
 * these only choose what is offered and what a confirmation says:
 *
 * - Members (A5): everyone sees the list with each role explained in one
 *   line; only who can edit sees the add row and each other member's role
 *   menu. Nobody's own row has a menu: they leave from the footer. A Space
 *   always keeps one member who can edit (`packages/db/src/spaces.ts`), so
 *   its last editor cannot leave, be removed or be given a lower role.
 * - A document in a Space is deleted by its owner or the Space's creator
 *   while each is a member; when neither is, by anyone who can edit. Never
 *   by a workspace owner or admin for being one.
 * - Only a document's owner moves it into a Space where they can edit, or
 *   makes a Space document private again.
 */

type Member = SpaceDetailsEncoded["members"][number];

/** Each role, explained in one line (A5's role menu). */
export const roleLines: Readonly<Record<DocRole, string>> = {
  edit: "Change every document here and comment",
  comment: "Read and comment, no changes",
  view: "Read only, no comments",
};

/** The roles, highest first, as the Members menus list them. */
export const memberRoles = shareRoles;

export const lastEditorNotices = {
  /** Why Leave is disabled for the Space's only editor (A5: its tooltip). */
  leave: "You are the only member who can edit. Let someone else edit before you leave.",
  /** Why the last editor's row cannot be lowered or removed. */
  member: "The only member who can edit. A Space needs one.",
} as const;

/** Whether `userId` is the only member of the Space who can edit it. */
export const isLastEditor = (members: ReadonlyArray<Member>, userId: string) =>
  members.some((member) => member.userId === userId && member.role === "edit") &&
  members.filter((member) => member.role === "edit").length === 1;

/** The Space's members, the person first, then by name. */
export function membersInOrder(
  members: ReadonlyArray<Member>,
  viewerId: string,
): ReadonlyArray<Member> {
  const byName = (a: Member, b: Member) =>
    byNameThenId({ name: a.name, id: a.userId }, { name: b.name, id: b.userId });
  const you = members.filter((member) => member.userId === viewerId);
  return [...you, ...members.filter((member) => member.userId !== viewerId).toSorted(byName)];
}

/** What the Members dialog lets the person do with one other member's row. */
export interface MemberControls {
  /** The row has a role menu at all: the person can edit, and it is not their own row. */
  readonly menu: boolean;
  /** The roles that can be chosen: a lower role is not offered to the last editor. */
  readonly roles: ReadonlyArray<DocRole>;
  readonly canRemove: boolean;
  /** Why some choices are missing, or `null`. */
  readonly reason: string | null;
}

export function memberControlsOf(
  details: Pick<SpaceDetailsEncoded, "role" | "members">,
  member: Member,
  viewerId: string,
): MemberControls {
  if (details.role !== "edit" || member.userId === viewerId) {
    return { menu: false, roles: [], canRemove: false, reason: null };
  }
  const last = isLastEditor(details.members, member.userId);
  return {
    menu: true,
    roles: last ? ["edit"] : memberRoles,
    canRemove: !last,
    reason: last ? lastEditorNotices.member : null,
  };
}

/** Why the person may not leave the Space now, or `null` when they may. */
export const leaveBlockedReason = (members: ReadonlyArray<Member>, viewerId: string) =>
  isLastEditor(members, viewerId) ? lastEditorNotices.leave : null;

/** What the delete rule of a Space document needs to know of its Space. */
export interface SpaceOfDoc {
  readonly createdBy: string | null;
  readonly role: DocRole;
  /** Its members, once its home was read; `null` before. */
  readonly members: ReadonlyArray<{ readonly userId: string }> | null;
}

/**
 * Whether the person may delete a document in a Space: its owner, or the
 * Space's creator (each a member, as the person is); when neither is a
 * member any more, anyone who can edit. Unknown members offer nothing
 * beyond what the person's own place says.
 */
export function canDeleteSpaceDoc(doc: DocEncoded, space: SpaceOfDoc, viewerId: string): boolean {
  if (doc.isOwner || (space.createdBy !== null && space.createdBy === viewerId)) {
    return true;
  }
  if (space.members === null || space.role !== "edit") {
    return false;
  }
  const isIn = (userId: string | null) =>
    userId !== null && space.members?.some((member) => member.userId === userId) === true;
  return !isIn(doc.ownerId) && !isIn(space.createdBy);
}

/** A Space the person may move a document into: one where they can edit. */
export interface SpaceChoice {
  readonly id: string;
  readonly name: string;
  readonly role: DocRole;
  readonly memberCount: number;
}

const isMoveTarget = (space: SpaceChoice, doc: Pick<DocEncoded, "spaceId">) =>
  space.role === "edit" && space.id !== (doc.spaceId ?? null);

/** The Spaces a document can move to: where the person can edit, other than its own, by name. */
export const moveTargetsOf = (
  spaces: ReadonlyArray<SpaceChoice>,
  doc: Pick<DocEncoded, "spaceId">,
): ReadonlyArray<SpaceChoice> =>
  spaces.filter((space) => isMoveTarget(space, doc)).toSorted(byNameThenId);

/** What a document's owner may do with its place: move it to a Space, or out of one. */
export function docPlaceActionsOf(
  doc: DocEncoded,
  spaces: ReadonlyArray<SpaceChoice>,
): { readonly canMoveToSpace: boolean; readonly canMakePrivate: boolean } {
  const inSpace = (doc.spaceId ?? null) !== null;
  return {
    canMoveToSpace: doc.isOwner && spaces.some((space) => isMoveTarget(space, doc)),
    canMakePrivate: doc.isOwner && inSpace,
  };
}

/** One line of the move box: who or what loses access (A6a). */
export type MoveLoss =
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly name: string;
      /**
       * How many people are in the channel and how many of them are not in
       * the Space; `null` when the person may not see who is in it (the
       * server leaves its members out), so the row names the channel only.
       */
      readonly people: { readonly total: number; readonly outside: number } | null;
    }
  | { readonly kind: "person"; readonly userId: string; readonly name: string }
  | { readonly kind: "public-link" };

/**
 * Who loses access when a document outside a Space moves into `target`
 * (A6a, first state): every channel on its list, every person on it who is
 * not a member of the target, and its public link. The owner keeps it.
 * Asked only once the target's members are known: before, nobody can say
 * who keeps it.
 */
export function lossesIntoSpace(
  details: Pick<DocDetailsEncoded, "entries" | "hasPublicLink" | "ownerId">,
  targetMembers: ReadonlyArray<{ readonly userId: string }>,
): ReadonlyArray<MoveLoss> {
  const inTarget = new Set(targetMembers.map((member) => member.userId));
  const losses: Array<MoveLoss> = details.entries.flatMap((entry): ReadonlyArray<MoveLoss> => {
    if (entry.kind === "channel") {
      const memberIds = entry.memberIds;
      return [
        {
          kind: "channel",
          channelId: entry.channelId,
          name: entry.name,
          people:
            memberIds === undefined
              ? null
              : {
                  total: memberIds.length,
                  outside: memberIds.filter((userId) => !inTarget.has(userId)).length,
                },
        },
      ];
    }
    if (entry.userId === details.ownerId || inTarget.has(entry.userId)) {
      return [];
    }
    return [{ kind: "person", userId: entry.userId, name: entry.name }];
  });
  return details.hasPublicLink ? [...losses, { kind: "public-link" }] : losses;
}

/**
 * The members of `from` who are not in `to` (A6a, second state), by name,
 * other than the document's owner, who keeps it.
 */
export function lossesBetweenSpaces(
  from: ReadonlyArray<Member>,
  to: ReadonlyArray<{ readonly userId: string }>,
  ownerId: string,
): ReadonlyArray<Member> {
  const inTarget = new Set(to.map((member) => member.userId));
  return membersInOrder(
    from.filter((member) => member.userId !== ownerId && !inTarget.has(member.userId)),
    ownerId,
  );
}

/** The members who lose a document its owner makes private (A6b): everyone but the owner. */
export const lossesOfMakingPrivate = (members: ReadonlyArray<Member>, ownerId: string) =>
  membersInOrder(
    members.filter((member) => member.userId !== ownerId),
    ownerId,
  );

/**
 * What a channel's row adds after "#launch loses access" (A6a): "9 people,
 * 4 of them not in the Space", "9 people, all in the Space", "9 people,
 * none of them in the Space", "1 person, not in the Space", "nobody in it".
 */
export function channelPeopleNote(people: { readonly total: number; readonly outside: number }) {
  const { total, outside } = people;
  if (total === 0) {
    return "nobody in it";
  }
  if (total === 1) {
    return outside === 1 ? "1 person, not in the Space" : "1 person, in the Space";
  }
  if (outside === 0) {
    return `${total} people, all in the Space`;
  }
  if (outside === total) {
    return `${total} people, none of them in the Space`;
  }
  return `${total} people, ${outside} of them not in the Space`;
}

/** "5 people", "1 person". */
export const peopleCount = (count: number) => (count === 1 ? "1 person" : `${count} people`);

/** "5 people lose access", "1 person loses access". */
export const peopleLoseAccess = (count: number) =>
  `${peopleCount(count)} ${count === 1 ? "loses" : "lose"} access`;

/** "the 6 members", "the 1 member". */
export const membersCount = (count: number) =>
  count === 1 ? "the 1 member" : `the ${count} members`;

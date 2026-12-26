import type { DocAccessRole } from "./docRules.ts";
import type { WorkspaceRole } from "./Workspaces.ts";

/**
 * Where a doc is for the person looking, and what the apps say of it, free
 * of Effect so the desktop window and the phone share one rule:
 *
 * - Personal: the person's own docs outside any Space, shared one by one or
 *   not. It shows as the first Space but is not one on the server.
 * - A Space: the documents in it.
 * - Shared with me: other people's docs outside any Space, shared with the
 *   person or with a channel they are in.
 */

/** What these rules read of a doc; one listed before Spaces has no `spaceId`. */
export interface PlacedDoc {
  readonly isOwner: boolean;
  readonly ownerName: string;
  readonly spaceId?: string | null | undefined;
  readonly isShared: boolean;
  readonly hasPublicLink: boolean;
  readonly sharedPeople: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly sharedChannels: ReadonlyArray<{ readonly name: string }>;
}

/** "Grace" from "Grace Hopper": the first word of a name, or the name itself. */
export const firstNameOf = (name: string) => name.trim().split(/\s+/)[0] || name;

/** A doc in the person's Personal: their own, outside any Space, shared or not. */
export const isPersonalDoc = (doc: Pick<PlacedDoc, "isOwner" | "spaceId">) =>
  doc.isOwner && (doc.spaceId ?? null) === null;

/** A doc on the Shared with me page: someone else's, outside any Space. */
export const isSharedWithMe = (doc: Pick<PlacedDoc, "isOwner" | "spaceId">) =>
  !doc.isOwner && (doc.spaceId ?? null) === null;

/**
 * Whether others can open a Personal doc: it has an access list entry or a
 * public link (`isShared` alone says nothing of the link).
 */
export const isSharedByYou = (
  doc: Pick<PlacedDoc, "isOwner" | "spaceId" | "isShared" | "hasPublicLink">,
) => isPersonalDoc(doc) && (doc.isShared || doc.hasPublicLink);

/** Personal's access line: "Only you", or "Only you, except 2 docs you shared". */
export function personalAccessLine(personalDocs: ReadonlyArray<PlacedDoc>): string {
  const shared = personalDocs.filter(isSharedByYou).length;
  return shared === 0
    ? "Only you"
    : `Only you, except ${shared === 1 ? "1 doc" : `${shared} docs`} you shared`;
}

/** Someone or something a Personal doc is shared with. */
export type SharedWith =
  | { readonly kind: "person"; readonly userId: string; readonly name: string }
  | { readonly kind: "channel"; readonly name: string }
  | { readonly kind: "public-link" };

/** Whom a Personal doc is shared with, by itself: people, then channels, then its public link. */
export const sharedWithOf = (doc: PlacedDoc): ReadonlyArray<SharedWith> => [
  ...doc.sharedPeople.map(({ userId, name }) => ({ kind: "person" as const, userId, name })),
  ...doc.sharedChannels.map(({ name }) => ({ kind: "channel" as const, name })),
  ...(doc.hasPublicLink ? [{ kind: "public-link" as const }] : []),
];

export const sharedWithName = (target: SharedWith) =>
  target.kind === "person"
    ? target.name
    : target.kind === "channel"
      ? `#${target.name}`
      : "public link";

/**
 * Who the person's own doc is shared with, in the notes' Docs tab: "Jonah",
 * "Priya, #launch", "Priya, Jonah, #launch", "Priya, Jonah and 2 others",
 * then its public link: "Priya, public link", or "Public link" alone.
 */
export function notesAudience(doc: PlacedDoc): string {
  if (!doc.hasPublicLink) {
    return listAudience(doc);
  }
  return doc.isShared ? `${listAudience(doc)}, public link` : "Public link";
}

/** Who is on the doc's own list, as {@link notesAudience} names them. */
function listAudience(doc: PlacedDoc): string {
  const names = [
    ...doc.sharedPeople.map((person) => firstNameOf(person.name)),
    ...doc.sharedChannels.map((channel) => `#${channel.name}`),
  ];
  if (names.length === 0) {
    // Shared, but with nobody the list names (a channel since deleted).
    return "Shared";
  }
  if (names.length <= 3) {
    return names.join(", ");
  }
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;
}

/** Whether anyone but the owner can open a doc: its list, its Space or its public link. */
export const othersCanOpen = (doc: Pick<PlacedDoc, "isShared" | "hasPublicLink">) =>
  doc.isShared || doc.hasPublicLink;

/** How many of them a doc's row names before "+N". */
export const sharedWithNamed = 2;

/** How a doc on Shared with me reached the person; one can come both ways. */
export type SharedWithMeTab = "all" | "people" | "channels";

/** The docs a Shared with me tab lists, in the list's order. */
export function sharedWithMeOf<A extends PlacedDoc>(
  docs: ReadonlyArray<A>,
  tab: SharedWithMeTab,
): ReadonlyArray<A> {
  return docs.filter((doc) => {
    if (!isSharedWithMe(doc)) return false;
    const inChannel = doc.sharedChannels.length > 0;
    // The person's own entry, or nothing the list can name: still from its owner.
    const direct = doc.sharedPeople.length > 0 || !inChannel;
    return tab === "all" || (tab === "channels" ? inChannel : direct);
  });
}

/**
 * Who a doc on Shared with me came from: "Priya Raman" when shared with
 * the person, "Dev, in #launch" when only through channels, "Dev, in
 * #launch +1" for one more channel.
 */
export function sharedFromWords(doc: PlacedDoc): string {
  const [first, ...others] = doc.sharedChannels;
  if (first === undefined || doc.sharedPeople.length > 0) {
    return doc.ownerName;
  }
  const more = others.length === 0 ? "" : ` +${others.length}`;
  return `${firstNameOf(doc.ownerName)}, in #${first.name}${more}`;
}

/**
 * What adding the first other people to a Space that holds documents asks:
 * "Priya will be able to open all 12 things in Side project."
 * `documentCount` is `null` while nobody can say how many there are.
 */
export function firstPeopleQuestion(
  names: ReadonlyArray<string>,
  documentCount: number | null,
  spaceName: string,
): { readonly title: string; readonly description: string } {
  const [first = "", second] = names;
  const who =
    names.length === 1
      ? firstNameOf(first)
      : names.length === 2 && second !== undefined
        ? `${firstNameOf(first)} and ${firstNameOf(second)}`
        : `These ${names.length} people`;
  const what =
    documentCount === null
      ? "everything"
      : documentCount === 1
        ? "the 1 thing"
        : `all ${documentCount} things`;
  return {
    title: `Add ${names.length === 1 ? first : `${names.length} people`} to ${spaceName}?`,
    description: `${who} will be able to open ${what} in ${spaceName}. Until now it was only you.`,
  };
}

/** Someone a guest may message, as the server says it (`ConversationCandidate`). */
export interface MessageablePerson {
  readonly userId: string;
  readonly canShareWith?: boolean;
}

/**
 * The people a Space's pickers offer. For a guest only those they share a
 * channel with, as the server allows (`canShareDocWithPerson`): the people
 * they may message, less those only an old conversation reaches (an older
 * server doesn't say which), or nobody until those are known.
 */
export function peopleAddableToSpace<Person extends { readonly userId: string }>(
  people: ReadonlyArray<Person>,
  role: WorkspaceRole,
  messageable: ReadonlyArray<MessageablePerson> | undefined,
): ReadonlyArray<Person> {
  if (role !== "guest") {
    return people;
  }
  const reachable = new Set(
    messageable?.filter((person) => person.canShareWith !== false).map((person) => person.userId),
  );
  return people.filter((person) => reachable.has(person.userId));
}

/** What the delete rule of a Space document needs to know of its Space. */
export interface SpaceOfDoc {
  readonly createdBy: string | null;
  readonly role: DocAccessRole;
  /** Its members, once its home was read; `null` before. */
  readonly members: ReadonlyArray<{ readonly userId: string }> | null;
}

/**
 * Whether the person may delete a document in a Space: its owner, or the
 * Space's creator (each a member, as the person is); when neither is a
 * member any more, anyone who can edit. Unknown members offer nothing
 * beyond what the person's own place says.
 */
export function canDeleteSpaceDoc(
  doc: { readonly isOwner: boolean; readonly ownerId: string },
  space: SpaceOfDoc,
  viewerId: string,
): boolean {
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

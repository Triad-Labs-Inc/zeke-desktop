import type { DocSessionState } from "@zeke/doc-sync";
import { canHaveDocAccessList } from "@zeke/shared/docRules";
import { roleWords } from "./docsListModel.ts";
import { hasAccessEnded } from "./membersModel.ts";
import type {
  Channel,
  Doc,
  DocAccessEntry,
  DocDetails,
  DocRole,
  DocShareTarget,
  Member,
} from "./wire.ts";

/**
 * The Share sheet's rules and words (Paper M12, M13, M14), plain and pure
 * so Vitest checks them without React Native. They follow the desktop's
 * share menu (`doc-share-menu.tsx`, `docShare.ts`): whoever may edit the
 * doc may share it; its owner adds people and channels, each with a role,
 * and changes or removes them; every editor turns the public link on or
 * off and copies it. Someone only on Slack is shown, greyed, and never
 * picked: they cannot open a doc.
 */

/** The roles, highest first, as the menus list them. */
export const shareRoles: ReadonlyArray<DocRole> = ["edit", "comment", "view"];

/** A stable key for a target: the same for each the same person or channel. */
export const shareKeyOf = (target: DocShareTarget): string =>
  target.kind === "channel" ? `channel ${target.channelId}` : `user ${target.userId}`;

/** An entry's target, as the share calls take it. */
export const entryTarget = (entry: DocAccessEntry): DocShareTarget =>
  entry.kind === "channel"
    ? { kind: "channel", channelId: entry.channelId }
    : { kind: "user", userId: entry.userId };

/** An entry or a picker row as a menu names it: a channel with its `#`. */
export const entryName = (entry: Pick<DocAccessEntry | ShareCandidate, "kind" | "name">) =>
  entry.kind === "channel" ? `#${entry.name}` : entry.name;

/** "9 people", "1 person": a channel's quiet second line. */
export const peopleCount = (count: number) => (count === 1 ? "1 person" : `${count} people`);

/* ------------------------------------------------------------------ */
/* Who may share, and from where.                                      */
/* ------------------------------------------------------------------ */

/** Doc statuses with no Share: offline (Paper M20) or a doc that ended or closed. */
const noShareStatuses: ReadonlySet<DocSessionState["status"]> = new Set([
  "offline",
  "access-ended",
  "deleted",
  "closed",
]);

/**
 * The doc header's Share (Paper M2, M10, M11, M20), or `null` for none:
 * only for who may edit (the desktop's `canShare`), never while the doc is
 * offline or its access ended. `isOwner` says whether the sheet shows the
 * access list too, or only the public link.
 */
export const docShareEntryOf = (
  state: DocSessionState | null,
  doc: Pick<Doc, "role" | "isOwner" | "kind" | "spaceId"> | undefined,
): { readonly isOwner: boolean } | null => {
  if (doc === undefined || (state !== null && noShareStatuses.has(state.status))) {
    return null;
  }
  // A doc in a Space is shared by the Space, and has no access list or public link of its own.
  if (!canHaveDocAccessList(doc)) {
    return null;
  }
  const role = state?.role ?? doc.role;
  return role === "edit" ? { isOwner: doc.isOwner } : null;
};

/* ------------------------------------------------------------------ */
/* The picker (Paper M13).                                             */
/* ------------------------------------------------------------------ */

/** A person the picker can offer. */
export interface SharePerson {
  readonly userId: string;
  readonly name: string;
  readonly isYou: boolean;
  readonly accessEnded: boolean;
}

/** A channel the picker can offer, and the access list's channel rows describe. */
export interface ShareChannel {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly memberCount: number;
  readonly isInChannel: boolean;
}

/** Someone only on Slack, as the server's search found them. */
export interface ShareSlackPerson {
  readonly id: string;
  readonly name: string;
}

/** The workspace's people, with the viewer and guests whose access ended marked. */
export const sharePeopleOf = (
  members: ReadonlyArray<Pick<Member, "userId" | "name" | "accessEndsAt">>,
  viewerId: string | null,
  now: number,
): ReadonlyArray<SharePerson> =>
  members.map((member) => ({
    userId: member.userId,
    name: member.name,
    isYou: member.userId === viewerId,
    accessEnded: hasAccessEnded(member, now),
  }));

/** The workspace's channels the picker may offer: active ones, with whether the viewer is in each. */
export const shareChannelsOf = (channels: ReadonlyArray<Channel>): ReadonlyArray<ShareChannel> =>
  channels.flatMap((channel) =>
    channel.archivedAt !== undefined && channel.archivedAt !== null
      ? []
      : [
          {
            id: channel.id,
            name: channel.name,
            visibility: channel.visibility,
            memberCount: channel.memberCount,
            // A row cached before `isInChannel` was kept reads as in it.
            isInChannel: channel.isInChannel !== false,
          },
        ],
  );

/** A row of the picker. Someone only on Slack is shown but never picked. */
export type ShareCandidate =
  | { readonly kind: "user"; readonly userId: string; readonly name: string }
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly name: string;
      readonly visibility: "public" | "private";
      readonly memberCount: number;
    }
  | { readonly kind: "slack"; readonly id: string; readonly name: string };

/** A row that can be picked: a person or a channel of the workspace. */
export type PickableCandidate = Exclude<ShareCandidate, { readonly kind: "slack" }>;

export const candidateKey = (candidate: ShareCandidate): string =>
  candidate.kind === "slack" ? `slack ${candidate.id}` : shareKeyOf(candidateTarget(candidate));

/** A picked row's target, as the share call takes it. */
export const candidateTarget = (candidate: PickableCandidate): DocShareTarget =>
  candidate.kind === "user"
    ? { kind: "user", userId: candidate.userId }
    : { kind: "channel", channelId: candidate.channelId };

const isPickable = (candidate: ShareCandidate): candidate is PickableCandidate =>
  candidate.kind !== "slack";

/** How many rows each section shows at most: typing narrows the rest. */
const pickerRowsShown = 50;

/** The picker's two sections (Paper M13): People (then those only on Slack), and Channels. */
export interface PickerSections {
  readonly people: ReadonlyArray<ShareCandidate>;
  readonly channels: ReadonlyArray<ShareCandidate>;
}

const matches = (name: string, query: string) => name.toLowerCase().includes(query);

const byName = (first: { readonly name: string }, second: { readonly name: string }) =>
  first.name.localeCompare(second.name);

/**
 * The picker's rows for `query`: active people other than the viewer, then
 * people only on Slack (asked for only once something is typed), and the
 * channels the viewer is in, each matching the query and not on the doc's
 * access list already, by name.
 */
export function pickerSectionsOf(input: {
  readonly query: string;
  readonly people: ReadonlyArray<SharePerson>;
  readonly channels: ReadonlyArray<ShareChannel>;
  readonly slackPeople: ReadonlyArray<ShareSlackPerson>;
  readonly entries: ReadonlyArray<DocAccessEntry>;
}): PickerSections {
  const query = input.query.trim().toLowerCase();
  const taken = new Set(input.entries.map((entry) => shareKeyOf(entryTarget(entry))));
  const people = input.people
    .filter(
      (person) =>
        !person.isYou &&
        !person.accessEnded &&
        !taken.has(shareKeyOf({ kind: "user", userId: person.userId })) &&
        matches(person.name, query),
    )
    .sort(byName)
    .slice(0, pickerRowsShown)
    .map((person): ShareCandidate => ({ kind: "user", userId: person.userId, name: person.name }));
  const slack =
    query === ""
      ? []
      : input.slackPeople
          .filter((person) => matches(person.name, query))
          .slice(0, pickerRowsShown)
          .map((person): ShareCandidate => ({ kind: "slack", id: person.id, name: person.name }));
  const channels = input.channels
    .filter(
      (channel) =>
        channel.isInChannel &&
        !taken.has(shareKeyOf({ kind: "channel", channelId: channel.id })) &&
        matches(channel.name, query),
    )
    .sort(byName)
    .slice(0, pickerRowsShown)
    .map((channel): ShareCandidate => ({
      kind: "channel",
      channelId: channel.id,
      name: channel.name,
      visibility: channel.visibility,
      memberCount: channel.memberCount,
    }));
  return { people: [...people, ...slack], channels };
}

/** Whether the picker has nothing to show for what is typed. */
export const isEmptyPicker = (sections: PickerSections) =>
  sections.people.length === 0 && sections.channels.length === 0;

/**
 * The picked rows after a tap on `candidate`: added, or taken away when it
 * was picked. Someone only on Slack is never picked.
 */
export const togglePicked = (
  picked: ReadonlyArray<PickableCandidate>,
  candidate: ShareCandidate,
): ReadonlyArray<PickableCandidate> => {
  if (!isPickable(candidate)) {
    return picked;
  }
  const key = candidateKey(candidate);
  return picked.some((each) => candidateKey(each) === key)
    ? picked.filter((each) => candidateKey(each) !== key)
    : [...picked, candidate];
};

/* ------------------------------------------------------------------ */
/* The access list (Paper M12).                                        */
/* ------------------------------------------------------------------ */

/** The channel an access list entry names, for its "9 people", if the phone knows it. */
export const channelOfEntry = (
  entry: DocAccessEntry,
  channels: ReadonlyArray<ShareChannel>,
): ShareChannel | undefined =>
  entry.kind === "channel" ? channels.find((channel) => channel.id === entry.channelId) : undefined;

/** The words VoiceOver reads for an entry's role button: "Priya Raman, Can edit". */
export const entryRoleLabel = (entry: DocAccessEntry) =>
  `${entryName(entry)}, ${roleWords[entry.role]}`;

/* ------------------------------------------------------------------ */
/* The public link (Paper M12, M14).                                   */
/* ------------------------------------------------------------------ */

/**
 * The public link row: `on` with its address to copy; `off` with a switch
 * to turn it on (and, for an editor who is not the owner, that the owner
 * hears of it); `disabled` when the workspace allows no public links and
 * this doc has none, so there is no switch, only one line saying so.
 */
export type PublicLinkRow =
  | { readonly kind: "on"; readonly url: string; readonly shown: string }
  | { readonly kind: "off"; readonly note: string | null }
  | { readonly kind: "disabled"; readonly note: string };

const publicLinksOffNote = "Public links are turned off for this workspace.";
const ownerHearsNote = "Turning this on notifies the doc owner.";

/** The address as the sheet shows it: without its scheme. */
const shownPublicUrl = (url: string) => url.replace(/^https?:\/\//, "");

export const publicLinkRowOf = (input: {
  readonly details: Pick<DocDetails, "publicLink" | "isOwner"> | null;
  /** The workspace's `publicDocLinksEnabled`; missing (an older server) reads as allowed. */
  readonly workspaceAllows: boolean | undefined;
}): PublicLinkRow => {
  const link = input.details?.publicLink ?? null;
  if (link !== null) {
    return { kind: "on", url: link.url, shown: shownPublicUrl(link.url) };
  }
  if (input.workspaceAllows === false) {
    return { kind: "disabled", note: publicLinksOffNote };
  }
  return { kind: "off", note: input.details?.isOwner === false ? ownerHearsNote : null };
};

/* ------------------------------------------------------------------ */
/* "Share a doc" in a conversation's Docs tab (Paper M16).             */
/* ------------------------------------------------------------------ */

/** Where "Share a doc" shares to: a channel or a person (`DocsTabPlace`). */
export type ShareADocPlace =
  | { readonly kind: "channel"; readonly channelId: string; readonly name: string }
  | { readonly kind: "person"; readonly userId: string; readonly name: string };

export const shareADocTarget = (place: ShareADocPlace): DocShareTarget =>
  place.kind === "channel"
    ? { kind: "channel", channelId: place.channelId }
    : { kind: "user", userId: place.userId };

/** "Share with #launch", "Share with Priya Raman": the sheet's title. */
export const shareADocTitle = (place: ShareADocPlace) =>
  `Share with ${place.kind === "channel" ? `#${place.name}` : place.name}`;

/** The role "Share a doc" starts on: a channel reads, a person edits (as the desktop). */
export const shareADocDefaultRole = (place: ShareADocPlace): DocRole =>
  place.kind === "channel" ? "view" : "edit";

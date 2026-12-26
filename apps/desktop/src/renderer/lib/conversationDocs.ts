import type { ChannelsViewEncoded, DocRole } from "@zeke/shared";
import type { DocEncoded } from "../../docsIpc.ts";
import { isConversation, otherOfOneToOne } from "./conversations.ts";

/**
 * What a channel's, a one-to-one's or the notes' Docs tab lists (boards
 * A5, A6, A7), plain and pure, from the workspace's docs as the main
 * process keeps them:
 *
 * - A channel: the docs shared with it, each with the channel's own role,
 *   which may be lower than the person's (the same doc can be here to
 *   read and with them to edit).
 * - A one-to-one: the docs one of the two shared with the other directly.
 *   A doc both reach only through a channel is not here.
 * - The notes: every doc the person made, Private then Shared; never a
 *   doc shared with them.
 *
 * A group conversation has no tab: a doc is never shared with one. A
 * channel or one-to-one gets its tab once something is shared there; the
 * notes always have it.
 */

type ChannelEntry = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

/** Whose docs a tab lists. */
export type DocsTabPlace =
  | { readonly kind: "channel"; readonly channelId: string; readonly name: string }
  | { readonly kind: "person"; readonly userId: string; readonly name: string }
  | { readonly kind: "notes" };

/** One row of a tab: the doc, and the plain words in its right column. */
export interface ConversationDocRow {
  readonly doc: DocEncoded;
  readonly audience: string;
}

/** A tab's rows: one list, or the notes' two sections. */
export type ConversationDocs =
  | {
      readonly kind: "channel" | "person";
      readonly place: DocsTabPlace & { readonly kind: "channel" | "person" };
      readonly rows: ReadonlyArray<ConversationDocRow>;
      /** The person's own docs not yet shared here, for "Share a doc". */
      readonly shareable: ReadonlyArray<DocEncoded>;
      readonly count: number;
    }
  | {
      readonly kind: "notes";
      readonly privateRows: ReadonlyArray<ConversationDocRow>;
      readonly sharedRows: ReadonlyArray<ConversationDocRow>;
      readonly count: number;
    };

const roleWords: Readonly<Record<DocRole, string>> = {
  edit: "can edit",
  comment: "can comment",
  view: "can view",
};

/** Newest change first; the list's own order breaks ties. */
const byEdited = (docs: ReadonlyArray<DocEncoded>) =>
  docs.toSorted((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt));

/** Whose docs `channel`'s tab lists, or `null` for a place with no tab (a group, a Slack-only one-to-one). */
export function docsTabPlaceOf(channel: ChannelEntry, viewerId: string): DocsTabPlace | null {
  if (!isConversation(channel)) {
    return { kind: "channel", channelId: channel.id, name: channel.name };
  }
  if (channel.conversation.isNotes) {
    return { kind: "notes" };
  }
  const other = otherOfOneToOne(channel, viewerId);
  return other === undefined ? null : { kind: "person", userId: other.userId, name: other.name };
}

/** The docs shared with a channel, each with the channel's own role: "#launch can view". */
export function docsForChannel(
  docs: ReadonlyArray<DocEncoded>,
  channelId: string,
): ReadonlyArray<ConversationDocRow> {
  return byEdited(docs).flatMap((doc) => {
    const entry = doc.sharedChannels.find((each) => each.channelId === channelId);
    return entry === undefined
      ? []
      : [{ doc, audience: `#${entry.name} ${roleWords[entry.role]}` }];
  });
}

/**
 * The docs the person and `other` shared with each other directly: theirs
 * on the other's list ("Priya can edit"), and the other's on theirs ("You
 * can view").
 */
export function docsForDirectMessage(
  docs: ReadonlyArray<DocEncoded>,
  viewerId: string,
  other: { readonly userId: string; readonly name: string },
): ReadonlyArray<ConversationDocRow> {
  return byEdited(docs).flatMap((doc) => {
    if (doc.isOwner) {
      const entry = doc.sharedPeople.find((each) => each.userId === other.userId);
      return entry === undefined
        ? []
        : [{ doc, audience: `${other.name} ${roleWords[entry.role]}` }];
    }
    if (doc.ownerId === other.userId) {
      const entry = doc.sharedPeople.find((each) => each.userId === viewerId);
      return entry === undefined ? [] : [{ doc, audience: `You ${roleWords[entry.role]}` }];
    }
    return [];
  });
}

/** A first name, as the notes' audience line writes people: "Priya" for "Priya Raman". */
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/**
 * Who the person's own doc is shared with, in a few plain words: "Jonah",
 * "Priya, #launch", "Priya, Jonah, #launch", "Priya, Jonah and 2 others",
 * then its public link: "Priya, public link", or "Public link" alone.
 */
export function notesAudience(doc: DocEncoded): string {
  if (!doc.hasPublicLink) {
    return listAudience(doc);
  }
  return doc.isShared ? `${listAudience(doc)}, public link` : "Public link";
}

/** Who is on the doc's own list, as {@link notesAudience} names them. */
function listAudience(doc: DocEncoded): string {
  const names = [
    ...doc.sharedPeople.map((person) => firstName(person.name)),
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
const othersCanOpen = (doc: DocEncoded) => doc.isShared || doc.hasPublicLink;

/** The person's own docs: Private ones ("Only you"), then Shared ones with who has each. */
export function docsForNotesSpace(docs: ReadonlyArray<DocEncoded>) {
  const own = byEdited(docs).filter((doc) => doc.isOwner);
  return {
    privateRows: own
      .filter((doc) => !othersCanOpen(doc))
      .map((doc): ConversationDocRow => ({ doc, audience: "Only you" })),
    sharedRows: own
      .filter(othersCanOpen)
      .map((doc): ConversationDocRow => ({ doc, audience: notesAudience(doc) })),
  };
}

/** The person's own docs not yet shared with `place`, for its "Share a doc". */
function shareableTo(
  docs: ReadonlyArray<DocEncoded>,
  place: DocsTabPlace & { readonly kind: "channel" | "person" },
) {
  return docs.filter(
    (doc) =>
      doc.isOwner &&
      (place.kind === "channel"
        ? !doc.sharedChannelIds.includes(place.channelId)
        : !doc.sharedPeople.some((person) => person.userId === place.userId)),
  );
}

/**
 * What `place`'s Docs tab lists, or `null` when it has no tab: no place,
 * or a channel or one-to-one with nothing shared there yet.
 */
export function conversationDocsOf(
  place: DocsTabPlace | null,
  docs: ReadonlyArray<DocEncoded>,
  viewerId: string,
): ConversationDocs | null {
  if (place === null) {
    return null;
  }
  if (place.kind === "notes") {
    const { privateRows, sharedRows } = docsForNotesSpace(docs);
    return {
      kind: "notes",
      privateRows,
      sharedRows,
      count: privateRows.length + sharedRows.length,
    };
  }
  const rows =
    place.kind === "channel"
      ? docsForChannel(docs, place.channelId)
      : docsForDirectMessage(docs, viewerId, place);
  if (rows.length === 0) {
    return null;
  }
  return { kind: place.kind, place, rows, shareable: shareableTo(docs, place), count: rows.length };
}

/** The Docs tab's heading line: "1 doc shared with this channel", "2 docs shared with Priya Raman". */
export function docsTabHeading(docs: ConversationDocs): string {
  if (docs.kind === "notes") {
    return "Every doc you made, private and shared";
  }
  const count = docs.count === 1 ? "1 doc" : `${docs.count} docs`;
  return docs.place.kind === "channel"
    ? `${count} shared with this channel`
    : `${count} shared with ${docs.place.name}`;
}

import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { isArchivedChannel } from "./channelManagementModel.ts";
import {
  type AvatarPerson,
  channelRow,
  conversationRow,
  relativeTimeLabel,
  type RowKind,
  rowNameOf,
  type SidebarInput,
  type SidebarRow,
} from "./sidebarModel.ts";

/**
 * What the Drafts list and Home's Drafts button show: each draft where the
 * person can write now, by the place's own row in the workspace. One in a
 * channel they left, or an archived one, keeps its words out of sight.
 */

export interface ListedDraft {
  readonly id: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly updatedAt: number;
}

export interface DraftRowView {
  readonly kind: RowKind;
  readonly isPrivate: boolean;
  readonly avatarPeople: ReadonlyArray<AvatarPerson>;
  readonly groupMemberCount: number | undefined;
  /** Where it is, as Home names it. */
  readonly title: string;
  /** Beside the title, quietly: "You" for the person's own notes, and that it is a reply. */
  readonly note: string | null;
  readonly time: string;
  readonly words: string;
  /** "2 files attached", while the box holds them on this phone; else `null`. */
  readonly files: string | null;
  readonly accessibilityLabel: string;
}

const placeRowOf = (draft: ListedDraft, places: SidebarInput): SidebarRow | undefined => {
  const channel = places.channels.find(({ id }) => id === draft.channelId);
  if (channel !== undefined) {
    return canPostInChannel({
      isInChannel: channel.isInChannel !== false,
      isArchived: isArchivedChannel(channel),
    })
      ? channelRow(channel, places)
      : undefined;
  }
  const conversation = [...places.conversations, ...(places.hiddenConversations ?? [])].find(
    ({ id }) => id === draft.channelId,
  );
  return conversation === undefined ? undefined : conversationRow(conversation, places);
};

/** The drafts the person can still send, in the order given. */
export const sendableDrafts = <A extends ListedDraft>(
  drafts: ReadonlyArray<A>,
  places: SidebarInput,
): ReadonlyArray<A> => drafts.filter((draft) => placeRowOf(draft, places) !== undefined);

const filesNote = (count: number) =>
  count === 0 ? null : count === 1 ? "1 file attached" : `${count} files attached`;

/** One draft's row; `undefined` where the person cannot write now. */
export const draftRowOf = (
  draft: ListedDraft,
  places: SidebarInput,
  context: { readonly now: number; readonly fileCount: number },
): DraftRowView | undefined => {
  const row = placeRowOf(draft, places);
  if (row === undefined) {
    return undefined;
  }
  const { name, isYou } = rowNameOf(row);
  const isReply = draft.parentMessageId !== null;
  const notes = [isYou ? "You" : null, isReply ? "In a thread" : null].filter(
    (note): note is string => note !== null,
  );
  const words = draft.text.replace(/\s+/gu, " ").trim();
  const files = filesNote(context.fileCount);
  const time = relativeTimeLabel(draft.updatedAt, context.now);
  return {
    kind: row.kind,
    isPrivate: row.isPrivate,
    avatarPeople: row.avatarPeople,
    groupMemberCount: row.groupMemberCount,
    title: name,
    note: notes.length === 0 ? null : notes.join(" · "),
    time,
    words,
    files,
    accessibilityLabel: [
      `Draft in ${row.kind === "channel" ? `${row.title} channel` : row.title}`,
      isReply ? "in a thread" : null,
      words,
      files,
      time,
    ]
      .filter((part): part is string => part !== null)
      .join(", "),
  };
};

/** Home's button as a screen reader says it. */
export const draftsButtonLabel = (count: number) =>
  count === 1 ? "Drafts, 1 message not sent" : `Drafts, ${count} messages not sent`;

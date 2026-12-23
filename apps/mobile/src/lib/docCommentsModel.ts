import { docCommentBodyMaxLength, normalizeDocCommentBody } from "@zeke/shared/docRules";
import { relativeTimeLabel } from "./sidebarModel.ts";
import type { BoardCommentAnchor, DocComment, DocCommentAnchor } from "./wire.ts";

/**
 * A doc's comments on the phone, as pure functions, following the
 * desktop window's `lib/docComments.ts`: which comments a filter shows,
 * the `@` picker's query and rows, the text sent for a comment, and a
 * body cut into its mentions for drawing. Doc comments mention by name:
 * the text keeps `@Name` and the people picked go as `mentionedUserIds`.
 */

export type CommentFilter = "open" | "resolved";

export const isOpenComment = (comment: Pick<DocComment, "resolvedAt">) =>
  comment.resolvedAt === null;

const noIds: ReadonlySet<string> = new Set();

/** The ids of the open comments: the ones whose text the body marks. */
export const openCommentIdsOf = (comments: ReadonlyArray<DocComment>): ReadonlySet<string> => {
  const open = comments.filter(isOpenComment);
  return open.length === 0 ? noIds : new Set(open.map((comment) => comment.id));
};

/** Whether the comment stands on a whole image block rather than on text. */
export const isImageComment = (comment: Pick<DocComment, "targetBlockId">) =>
  comment.targetBlockId !== null;

const noBlocks: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

/**
 * The open comments that stand on whole blocks (images), by block id, in
 * the order they were made: what an image's count and ring show.
 */
export const openBlockCommentsOf = (
  comments: ReadonlyArray<DocComment>,
): ReadonlyMap<string, ReadonlyArray<string>> => {
  const byBlock = new Map<string, Array<string>>();
  for (const comment of comments) {
    const blockId = comment.targetBlockId;
    if (blockId === null || !isOpenComment(comment)) continue;
    const ids = byBlock.get(blockId);
    if (ids === undefined) byBlock.set(blockId, [comment.id]);
    else ids.push(comment.id);
  }
  return byBlock.size === 0 ? noBlocks : byBlock;
};

/**
 * A comment being written: on text (its `anchor`, `null` when the doc
 * could not map it), or on a whole image block (`targetBlockId`), never
 * both. `key` tells drafts apart, so each starts with an empty box.
 */
export interface CommentDraft {
  readonly key: string;
  readonly quote: string;
  readonly anchor: DocCommentAnchor | BoardCommentAnchor | null;
  readonly targetBlockId: string | null;
}

/** Those `filter` keeps: oldest first, or in the order of `places`' keys. */
export const commentsShown = (
  comments: ReadonlyArray<DocComment>,
  filter: CommentFilter,
  places?: ReadonlyMap<string, unknown>,
): ReadonlyArray<DocComment> => {
  const shown = comments.filter((comment) => isOpenComment(comment) === (filter === "open"));
  if (places === undefined) return shown;
  const order = new Map([...places.keys()].map((id, index) => [id, index]));
  const last = order.size;
  return shown.sort((a, b) => (order.get(a.id) ?? last) - (order.get(b.id) ?? last));
};

/** How many comments are open and resolved (Paper M6's "Open · 3", "Resolved · 4"). */
export const commentCounts = (comments: ReadonlyArray<DocComment>) => {
  const open = comments.filter(isOpenComment).length;
  return { open, resolved: comments.length - open };
};

/** Someone the comment box may mention: a member of the workspace. */
export interface CommentPerson {
  readonly userId: string;
  readonly name: string;
  /** The signed-in person: never offered. */
  readonly isYou: boolean;
  /** A guest whose access ended: never offered. */
  readonly accessEnded: boolean;
}

/** A person picked from the mention list, as the text names them. */
export interface MentionPick {
  readonly userId: string;
  readonly name: string;
}

/** What a comment or reply box holds: its text, and the people picked from `@`. */
export interface CommentText {
  readonly text: string;
  readonly picks: ReadonlyArray<MentionPick>;
}

export const emptyCommentText: CommentText = { text: "", picks: [] };

/** An `@` being typed: where it is, and what follows it up to the caret. */
interface MentionQuery {
  readonly start: number;
  readonly query: string;
}

const mentionQueryMaxLength = 40;

/**
 * The `@…` the caret is at the end of, or `null`: an `@` at the start or
 * after a space, then no space up to the caret (as the desktop).
 */
export const mentionQueryAt = (text: string, caret: number): MentionQuery | null => {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0 || caret - at - 1 > mentionQueryMaxLength) {
    return null;
  }
  const query = before.slice(at + 1);
  if (/\s/.test(query) || (at > 0 && !/\s/.test(before.charAt(at - 1)))) {
    return null;
  }
  return { start: at, query };
};

const mentionRowsShown = 6;

/** The people the picker offers for `query`: everyone active but the person, by name. */
export const mentionCandidates = (
  people: ReadonlyArray<CommentPerson>,
  query: string,
): ReadonlyArray<MentionPick> => {
  const wanted = query.toLowerCase();
  return people
    .filter(
      (person) =>
        !person.isYou && !person.accessEnded && person.name.toLowerCase().includes(wanted),
    )
    .sort((first, second) => first.name.localeCompare(second.name))
    .slice(0, mentionRowsShown)
    .map((person) => ({ userId: person.userId, name: person.name }));
};

/** `text` with the `@…` at `mention` replaced by `@Name `, and where the caret goes. */
export const insertMention = (
  text: string,
  mention: MentionQuery,
  caret: number,
  name: string,
): { readonly text: string; readonly caret: number } => {
  const inserted = `@${name} `;
  return {
    text: text.slice(0, mention.start) + inserted + text.slice(caret),
    caret: mention.start + inserted.length,
  };
};

/** `value` with `person` picked at `mention`: their name in the text, and them among the picks. */
export const pickMention = (
  value: CommentText,
  mention: MentionQuery,
  caret: number,
  person: MentionPick,
): { readonly value: CommentText; readonly caret: number } => {
  const next = insertMention(value.text, mention, caret, person.name);
  return {
    value: {
      text: next.text,
      picks: [...value.picks.filter((each) => each.userId !== person.userId), person],
    },
    caret: next.caret,
  };
};

/** The people picked whose `@Name` is still in `text`, each once. */
export const mentionedIdsIn = (text: string, picks: ReadonlyArray<MentionPick>) => [
  ...new Set(picks.filter((pick) => text.includes(`@${pick.name}`)).map((pick) => pick.userId)),
];

interface BodySegment {
  readonly text: string;
  readonly mention: boolean;
}

const escapeForPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `body` cut into plain text and the `@Name`s of `names`, longest name first. */
export const bodySegments = (
  body: string,
  names: ReadonlyArray<string>,
): ReadonlyArray<BodySegment> => {
  const wanted = [...new Set(names)]
    .filter((name) => name !== "")
    .sort((first, second) => second.length - first.length);
  if (wanted.length === 0) {
    return [{ text: body, mention: false }];
  }
  const mentions = new Set(wanted.map((name) => `@${name}`));
  const pattern = new RegExp(`(@(?:${wanted.map(escapeForPattern).join("|")}))`, "g");
  return body
    .split(pattern)
    .filter((part) => part !== "")
    .map((part) => ({ text: part, mention: mentions.has(part) }));
};

/** The names a comment or reply mentions, of the people the phone knows. */
export const mentionedNamesOf = (
  mentionedUserIds: ReadonlyArray<string>,
  people: ReadonlyArray<Pick<CommentPerson, "userId" | "name">>,
): ReadonlyArray<string> => {
  const namesById = new Map(people.map((person) => [person.userId, person.name]));
  return mentionedUserIds.flatMap((id) => {
    const name = namesById.get(id);
    return name === undefined ? [] : [name];
  });
};

/** `4000` as "4,000", without leaning on the engine's locale data. */
const withThousands = (count: number) => String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export const commentTooLongCopy = `Comments can be up to ${withThousands(docCommentBodyMaxLength)} characters.`;

/**
 * Whether `text` can be sent as a comment or reply: `empty` (nothing but
 * spaces, where Send stays off), `tooLong`, or `null` when it can.
 */
export const commentBodyProblem = (text: string): "empty" | "tooLong" | null => {
  if (text.trim() === "") return "empty";
  return normalizeDocCommentBody(text) === null ? "tooLong" : null;
};

/** "Just now", "5m ago", "Dec 3": when a comment or reply was written. */
export const commentTimeLabel = (createdAt: string, now: number): string => {
  const at = Date.parse(createdAt);
  if (Number.isNaN(at)) return "";
  const label = relativeTimeLabel(at, now);
  if (label === "now") return "Just now";
  return /^\d+[mhd]$/.test(label) ? `${label} ago` : label;
};

export const repliesLabel = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/** What the comments sheet's header button says to VoiceOver. */
export const commentsButtonLabel = (open: number) =>
  open === 0 ? "Comments" : open === 1 ? "Comments, 1 open" : `Comments, ${open} open`;

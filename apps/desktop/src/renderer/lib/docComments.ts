import type { DocCommentEncoded } from "../../docsIpc.ts";
import type { SharePerson } from "./docShare.ts";

/**
 * The comments sidebar's pure rules: which comments a filter shows, the
 * `@` mention picker's query and rows, and a body split into its
 * mentions for drawing.
 */

export type CommentFilter = "open" | "resolved";

export const isOpenComment = (comment: DocCommentEncoded) => comment.resolvedAt === null;

/** The ids of the open comments: the ones whose text the body marks. */
export const openCommentIdsOf = (comments: ReadonlyArray<DocCommentEncoded>): ReadonlySet<string> =>
  new Set(comments.filter(isOpenComment).map((comment) => comment.id));

/**
 * The open comments that stand on whole blocks (images), by block id, in
 * the order they were made: what an image's count and ring show.
 */
export const openBlockCommentsOf = (
  comments: ReadonlyArray<DocCommentEncoded>,
): ReadonlyMap<string, ReadonlyArray<string>> => {
  const byBlock = new Map<string, Array<string>>();
  for (const comment of comments) {
    const blockId = comment.targetBlockId ?? null;
    if (blockId === null || !isOpenComment(comment)) continue;
    const ids = byBlock.get(blockId);
    if (ids === undefined) byBlock.set(blockId, [comment.id]);
    else ids.push(comment.id);
  }
  return byBlock;
};

export const commentsShown = (
  comments: ReadonlyArray<DocCommentEncoded>,
  filter: CommentFilter,
): ReadonlyArray<DocCommentEncoded> =>
  comments.filter((comment) => isOpenComment(comment) === (filter === "open"));

/** A person picked from the mention list, as the text names them. */
export interface MentionPick {
  readonly userId: string;
  readonly name: string;
}

/** An `@` being typed: where it is, and what follows it up to the caret. */
export interface MentionQuery {
  readonly start: number;
  readonly query: string;
}

const mentionQueryMaxLength = 40;

/**
 * The `@…` the caret is at the end of, or `null`: an `@` at the start or
 * after a space, then no space up to the caret.
 */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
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
}

const mentionRowsShown = 6;

/** The people the picker offers for `query`: everyone active but the person, by name. */
export function mentionCandidates(
  people: ReadonlyArray<SharePerson>,
  query: string,
): ReadonlyArray<MentionPick> {
  const wanted = query.toLowerCase();
  return people
    .filter(
      (person) =>
        !person.isYou && !person.accessEnded && person.name.toLowerCase().includes(wanted),
    )
    .toSorted((first, second) => first.name.localeCompare(second.name))
    .slice(0, mentionRowsShown)
    .map((person) => ({ userId: person.userId, name: person.name }));
}

/** `text` with the `@…` at `mention` replaced by `@Name `, and where the caret goes. */
export function insertMention(
  text: string,
  mention: MentionQuery,
  caret: number,
  name: string,
): { readonly text: string; readonly caret: number } {
  const inserted = `@${name} `;
  return {
    text: text.slice(0, mention.start) + inserted + text.slice(caret),
    caret: mention.start + inserted.length,
  };
}

/** The people picked whose `@Name` is still in `text`, each once. */
export const mentionedIdsIn = (text: string, picks: ReadonlyArray<MentionPick>) => [
  ...new Set(picks.filter((pick) => text.includes(`@${pick.name}`)).map((pick) => pick.userId)),
];

export interface BodySegment {
  readonly text: string;
  readonly mention: boolean;
}

const escapeForPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `body` cut into plain text and the `@Name`s of `names`, longest name first. */
export function bodySegments(
  body: string,
  names: ReadonlyArray<string>,
): ReadonlyArray<BodySegment> {
  const wanted = [...new Set(names)]
    .filter((name) => name !== "")
    .toSorted((first, second) => second.length - first.length);
  if (wanted.length === 0) {
    return [{ text: body, mention: false }];
  }
  const mentions = new Set(wanted.map((name) => `@${name}`));
  const pattern = new RegExp(`(@(?:${wanted.map(escapeForPattern).join("|")}))`, "g");
  return body
    .split(pattern)
    .filter((part) => part !== "")
    .map((part) => ({ text: part, mention: mentions.has(part) }));
}

import { emptySearchQuery, formatSearchQuery } from "@zeke/shared/searchQuery";

/**
 * Find in the channel on screen (⌘F), as pure functions: which loaded
 * messages match, which one is stepped to, stepping between them, the
 * counter's words, and what "Search the workspace" hands to the search
 * results. Only what the list
 * has loaded is searched; the whole channel is the search results' job.
 */

/** What find reads of a loaded message. */
export interface FindableMessage {
  readonly id: string;
  /** Its text, mention tokens already turned into names. */
  readonly text: string;
  readonly deleted: boolean;
  /** Set for a history line ("Ada added Linus"), which is no one's writing. */
  readonly isHistoryLine: boolean;
}

/** The typed text as find compares it: trimmed, spaces as one, in any case. */
export const findNeedle = (query: string) =>
  query.trim().replaceAll(/\s+/gu, " ").toLocaleLowerCase();

/**
 * The ids of the messages whose text holds `query` (in any case, spaces
 * read as one), oldest first as the list draws them; deleted messages and
 * history lines never match. None for an empty query.
 */
export function findMatches(
  messages: ReadonlyArray<FindableMessage>,
  query: string,
): ReadonlyArray<string> {
  const needle = findNeedle(query);
  if (needle === "") {
    return [];
  }
  return messages
    .filter(
      (message) =>
        !message.deleted &&
        !message.isHistoryLine &&
        message.text.replaceAll(/\s+/gu, " ").toLocaleLowerCase().includes(needle),
    )
    .map((message) => message.id);
}

/**
 * Where the match stepped to is among `matchIds` (oldest first): the
 * message `activeId` while it still matches, else the newest, where the
 * person reads. An older page loading never moves it. `-1` with none.
 */
export function activeMatchIndex(matchIds: ReadonlyArray<string>, activeId: string | null): number {
  const anchored = activeId === null ? -1 : matchIds.indexOf(activeId);
  return anchored === -1 ? matchIds.length - 1 : anchored;
}

/** The match `step` (+1 newer, −1 older) from `index` among `count`, round at either end. */
export const stepMatch = (index: number, count: number, step: 1 | -1) =>
  count === 0 ? 0 : (((index + step) % count) + count) % count;

/** "2 of 5"; "0 of 0" for a query that matches nothing; nothing while the box is empty. */
export function matchCounter(query: string, index: number, count: number): string {
  if (findNeedle(query) === "") {
    return "";
  }
  return count === 0 ? "0 of 0" : `${Math.min(index, count - 1) + 1} of ${count}`;
}

/** Where find looks: a channel's name, or a conversation's title. */
export interface FindScope {
  readonly name: string;
  readonly isConversation: boolean;
}

/** The scope chip's words: `in:#design`, or `in:Grace Hopper` for a conversation. */
export const scopeLabel = (scope: FindScope) =>
  scope.isConversation ? `in:${scope.name}` : `in:#${scope.name}`;

/**
 * What "Search the workspace" hands to the search results: the query
 * typed here, in the channel or conversation on screen (`in:#design
 * deploy`), written as the search box writes it.
 */
export const workspaceSearchOf = (scope: FindScope, query: string) =>
  formatSearchQuery({ ...emptySearchQuery, inChannel: scope.name, text: query.trim() });

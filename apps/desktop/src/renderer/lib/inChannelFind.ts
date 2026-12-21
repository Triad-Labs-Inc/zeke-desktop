import { emptySearchQuery, formatSearchQuery } from "@zeke/shared/searchQuery";

/**
 * The scope of Search inside the channel on screen (⌘F, the Search
 * drawer): where it looks, as its chip writes it, and what "Search all
 * workspace" hands to the workspace's search results.
 */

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

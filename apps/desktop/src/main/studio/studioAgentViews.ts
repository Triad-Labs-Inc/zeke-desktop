import type { StudioScope } from "@zeke/shared";

/** Who reads and changes a document: all runs of one chat count as the same agent. */
export interface StudioDocumentAgent {
  readonly scope: StudioScope;
  readonly chatId?: string | null;
}

/**
 * How many chats' views are remembered, and of how many documents each. Counted
 * apart, so that one chat reading many never makes another read its own again.
 */
const maxChats = 64;
const maxDocumentsPerChat = 64;

const chatKeyOf = ({ scope, chatId }: StudioDocumentAgent) =>
  JSON.stringify([scope.accountId, scope.workspaceId, chatId ?? null]);

/** `map` with `value` as its newest entry, and without the oldest when it is over `max`. */
const withNewest = <Value>(
  map: ReadonlyMap<string, Value> | undefined,
  key: string,
  value: Value,
  max: number,
): ReadonlyMap<string, Value> => {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  const [oldest] = next.keys();
  if (next.size > max && oldest !== undefined) next.delete(oldest);
  return next;
};

/** What a chat last saw of a document, `undefined` for nothing. */
export type AgentViewOf<View> = (agent: StudioDocumentAgent, fileId: string) => View | undefined;

/**
 * What each chat last saw of each document, for as long as the app runs: what
 * tells an agent's change of something that is no longer as it read it.
 */
export const makeAgentViews = <View>() => {
  let chats: ReadonlyMap<string, ReadonlyMap<string, View>> = new Map();
  /** The views as they are now, whatever is remembered later. */
  const now = (): AgentViewOf<View> => {
    const then = chats;
    return (agent, fileId) => then.get(chatKeyOf(agent))?.get(fileId);
  };
  const get: AgentViewOf<View> = (agent, fileId) => now()(agent, fileId);
  return {
    now,
    get,
    remember: (agent: StudioDocumentAgent, fileId: string, view: View) => {
      const key = chatKeyOf(agent);
      const views = withNewest(chats.get(key), fileId, view, maxDocumentsPerChat);
      chats = withNewest(chats, key, views, maxChats);
    },
  };
};

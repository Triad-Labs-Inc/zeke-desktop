import type { StudioScope } from "@zeke/shared";

/** Who reads and changes a document: all runs of one chat count as the same agent. */
export interface StudioDocumentAgent {
  readonly scope: StudioScope;
  readonly chatId?: string | null;
}

/** How many documents' views are remembered: one for each chat and document it works on. */
const maxViews = 64;

const keyOf = ({ scope, chatId }: StudioDocumentAgent, fileId: string) =>
  JSON.stringify([scope.accountId, scope.workspaceId, chatId ?? null, fileId]);

/** What a chat last saw of a document, `undefined` for nothing. */
export type AgentViewOf<View> = (agent: StudioDocumentAgent, fileId: string) => View | undefined;

/**
 * What each chat last saw of each document, for as long as the app runs: what
 * tells an agent's change of something that is no longer as it read it.
 */
export const makeAgentViews = <View>() => {
  let views: ReadonlyMap<string, View> = new Map();
  /** The views as they are now, whatever is remembered later. */
  const now = (): AgentViewOf<View> => {
    const then = views;
    return (agent, fileId) => then.get(keyOf(agent, fileId));
  };
  const get: AgentViewOf<View> = (agent, fileId) => now()(agent, fileId);
  return {
    now,
    get,
    remember: (agent: StudioDocumentAgent, fileId: string, view: View) => {
      const key = keyOf(agent, fileId);
      const next = new Map(views);
      next.delete(key);
      next.set(key, view);
      const [oldest] = next.keys();
      if (next.size > maxViews && oldest !== undefined) next.delete(oldest);
      views = next;
    },
  };
};

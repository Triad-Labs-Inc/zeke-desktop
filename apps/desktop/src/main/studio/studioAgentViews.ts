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

/**
 * What each chat last saw of each document, for as long as the app runs: what
 * tells an agent's change of something that is no longer as it read it.
 */
export const makeAgentViews = <View>() => {
  const views = new Map<string, View>();
  return {
    get: (agent: StudioDocumentAgent, fileId: string) => views.get(keyOf(agent, fileId)),
    remember: (agent: StudioDocumentAgent, fileId: string, view: View) => {
      const key = keyOf(agent, fileId);
      views.delete(key);
      views.set(key, view);
      const [oldest] = views.keys();
      if (views.size > maxViews && oldest !== undefined) views.delete(oldest);
    },
  };
};

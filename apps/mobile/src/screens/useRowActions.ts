import { useRouter } from "expo-router";
import { useMemo, useState } from "react";
import type { ActionResult } from "../state/workspaceController.ts";
import { useWorkspaceActions } from "../state/AppSessionProvider.tsx";

/**
 * What a row in Home or DMs does: open its channel, star it, or hide it,
 * with the sentence of a refused star or hide for a banner. The actions stay
 * the same functions between renders: the memoized rows are given them.
 */
export const useRowActions = () => {
  const router = useRouter();
  const actions = useWorkspaceActions();
  const [problem, setProblem] = useState<string | null>(null);
  const rowActions = useMemo(() => {
    const report = (result: Promise<ActionResult>) => {
      void result.then((done) => {
        setProblem(done.ok ? null : done.problem);
      });
    };
    return {
      dismissProblem: () => setProblem(null),
      open: (channelId: string) => router.push(`/channel/${encodeURIComponent(channelId)}`),
      toggleFavorite: (channelId: string) => report(actions.toggleFavorite(channelId)),
      hide: (channelId: string) => report(actions.hideConversation(channelId)),
    };
  }, [router, actions]);
  return { problem, ...rowActions };
};

import { useRouter } from "expo-router";
import { useState } from "react";
import type { ActionResult } from "../state/workspaceController.ts";
import { useWorkspace } from "../state/AppSessionProvider.tsx";

/**
 * What a row in Home or DMs does: open its channel, star it, or hide it,
 * with the sentence of a refused star or hide for a banner.
 */
export const useRowActions = () => {
  const router = useRouter();
  const { actions } = useWorkspace();
  const [problem, setProblem] = useState<string | null>(null);
  const report = (result: Promise<ActionResult>) => {
    void result.then((done) => {
      setProblem(done.ok ? null : done.problem);
    });
  };
  return {
    problem,
    dismissProblem: () => setProblem(null),
    open: (channelId: string) => router.push(`/channel/${encodeURIComponent(channelId)}`),
    toggleFavorite: (channelId: string) => report(actions.toggleFavorite(channelId)),
    hide: (channelId: string) => report(actions.hideConversation(channelId)),
  };
};

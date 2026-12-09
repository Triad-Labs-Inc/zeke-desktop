import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { usePush, useWorkspace } from "../state/AppSessionProvider.tsx";

/**
 * While this screen is the one on top, a push about its very channel or
 * thread does not show as a banner: the person is reading it already.
 */
export const usePushFocus = (channelId: string, parentMessageId: string | null) => {
  const { actions } = usePush();
  const { workspace } = useWorkspace();
  const { workspaceId } = workspace;
  useFocusEffect(
    useCallback(
      () =>
        workspaceId === null
          ? undefined
          : actions.claimFocus({ workspaceId, channelId, parentMessageId }),
      [actions, workspaceId, channelId, parentMessageId],
    ),
  );
};

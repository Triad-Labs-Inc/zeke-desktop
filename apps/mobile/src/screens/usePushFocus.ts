import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { usePush } from "../state/AppSessionProvider.tsx";

/**
 * While this screen is the one in front, a push for its own channel (or,
 * with `parentMessageId`, its own thread) arrives without a banner: its
 * message is already in view. Any other push still shows.
 */
export const usePushFocus = (channelId: string, parentMessageId: string | null = null) => {
  const { actions } = usePush();
  useFocusEffect(
    useCallback(
      () => actions.claimFocus({ channelId, parentMessageId }),
      [actions, channelId, parentMessageId],
    ),
  );
};

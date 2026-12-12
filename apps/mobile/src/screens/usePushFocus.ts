import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { usePush } from "../state/AppSessionProvider.tsx";

/**
 * While this screen is the one in front, a push for its own channel (or,
 * with `parentMessageId`, its own thread) arrives without a banner: its
 * message is already in view. Any other push still shows. `active: false`
 * (its messages are hidden, say behind a Docs tab) lets the claim go.
 */
export const usePushFocus = (
  channelId: string,
  parentMessageId: string | null = null,
  active = true,
) => {
  const { actions } = usePush();
  useFocusEffect(
    useCallback(
      () =>
        active ? actions.claimFocus({ kind: "channel", channelId, parentMessageId }) : undefined,
      [actions, channelId, parentMessageId, active],
    ),
  );
};

/**
 * While this doc is the screen in front, a push of its own (a comment, a
 * reply, a mention or its public link) arrives without a banner: it shows
 * in the doc. A push of any other doc or channel still shows.
 */
export const useDocPushFocus = (docId: string) => {
  const { actions } = usePush();
  useFocusEffect(useCallback(() => actions.claimFocus({ kind: "doc", docId }), [actions, docId]));
};

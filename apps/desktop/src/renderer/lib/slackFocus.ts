import { type RefObject, useEffect } from "react";
import type { SlackWorkspace } from "./useSlack.ts";

/**
 * What Settings › Slack's rows share to take the focus once a connection
 * started here finishes (`slack-settings.tsx` says when).
 */

/** One workspace of one account, as one value to compare. */
export const keyOf = (view: SlackWorkspace) => `${view.accountId} ${view.workspaceId}`;

/** A connection of one workspace of one account, and what it is for. */
export const connectionKeyOf = (view: SlackWorkspace, purpose: "workspace" | "own") =>
  `${keyOf(view)} ${purpose}`;

/**
 * Moves the focus to `heading` and asks the page to say so (`onConnected`)
 * once a connection started here for this very row (`connectionKey`) has
 * just finished and `connectedNow` holds: the row is connected.
 */
export function useFocusWhenConnected({
  connectedNow,
  connectionKey,
  focusWhenConnectedRef,
  heading,
  onConnected,
}: {
  connectedNow: boolean;
  connectionKey: string;
  focusWhenConnectedRef: RefObject<string | null>;
  heading: RefObject<HTMLHeadingElement | null>;
  onConnected: () => void;
}) {
  useEffect(() => {
    if (!connectedNow || focusWhenConnectedRef.current !== connectionKey) {
      return;
    }
    focusWhenConnectedRef.current = null;
    heading.current?.focus();
    onConnected();
  }, [connectedNow, connectionKey, focusWhenConnectedRef, heading, onConnected]);
}

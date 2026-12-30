import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { OpenedPlace } from "../../openedPlace.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** How long a place waits for its workspace to be the one on screen: past it, the person went on. */
const placeWaitMillis = 10_000;

/**
 * Shows the place the main process asked for (`openedPlace.ts`), once its workspace, which main
 * selects first, is the one on screen.
 */
export function useOpenedPlace(
  entry: AccountWorkspace | undefined,
  show: (place: OpenedPlace["place"]) => void,
): void {
  const [asked, setAsked] = useState<{
    readonly opened: OpenedPlace;
    readonly at: number;
  } | null>(null);
  const shown = useRef<OpenedPlace | null>(null);
  useEffect(() => window.zeke.onPlaceOpened((opened) => setAsked({ opened, at: Date.now() })), []);
  const showIt = useEffectEvent(show);
  const isHere =
    asked !== null &&
    entry !== undefined &&
    entry.accountId === asked.opened.accountId &&
    entry.workspace.id === asked.opened.workspaceId;
  useEffect(() => {
    if (!isHere || asked === null || shown.current === asked.opened) return;
    shown.current = asked.opened;
    if (Date.now() - asked.at < placeWaitMillis) showIt(asked.opened.place);
  }, [isHere, asked]);
}

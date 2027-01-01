import type { ConnectionSummary } from "../../connectionsIpc.ts";
import { withHiddenShown } from "./shownText.ts";

/**
 * What a yes to Full access covering the apps means, for the question in a thread and the switch in
 * Settings › Connections alike: the person must agree to the same thing in both.
 */
export const fullAccessWords = {
  title: "Let Full access cover your apps too?",
  where:
    "Applies to every thread with Full access, also to what waits now. You can still make one app ask, in Connections.",
  yes: "Yes, go ahead without asking",
} as const;

export interface FullAccessReach {
  /** The apps in which something asks now that would not any more. */
  readonly names: ReadonlyArray<string>;
  readonly deletes: boolean;
}

/** `null` until all of it is read: the words would say less than what the person agrees to. */
export const fullAccessReachOf = (
  apps:
    | ReadonlyArray<{
        readonly name: string;
        readonly isOutsideWorkspace: boolean;
        readonly stillAsksInFullAccess: boolean;
        readonly access: ConnectionSummary["access"] | undefined;
      }>
    | undefined,
): FullAccessReach | null => {
  if (apps === undefined) return null;
  const names = new Set<string>();
  let deletes = false;
  for (const { name, isOutsideWorkspace, stillAsksInFullAccess, access } of apps) {
    if (isOutsideWorkspace || stillAsksInFullAccess) continue;
    if (access === undefined) return null;
    if (Object.values(access).some((each) => each === "ask" || each === "mixed")) {
      // An unlisted app's name is its server's own.
      names.add(withHiddenShown(name));
    }
    deletes ||= access.delete === "ask" || access.delete === "mixed";
  }
  return { names: Array.from(names), deletes };
};

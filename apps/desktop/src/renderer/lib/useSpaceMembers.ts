import { useEffect, useRef } from "react";
import type { SpaceDetailsEncoded } from "../../spacesIpc.ts";
import type { SpaceHomeEncoded, SpacesController } from "./useSpaces.ts";

export type SpaceMember = SpaceDetailsEncoded["members"][number];

/** Why a Space's members are not known, when its home failed or is gone. */
export const spaceMembersNotices = {
  gone: "You are not in this Space any more.",
  notLoaded: "Zeke could not load this Space's members.",
} as const;

export interface SpaceMembersRead {
  /** The Space's home as main holds it, once opened. */
  readonly home: SpaceHomeEncoded | undefined;
  /**
   * Its members once read (from the cache or the server; only the server
   * when `fresh` was asked), else `undefined`.
   */
  readonly members: ReadonlyArray<SpaceMember> | undefined;
  /** Why they cannot be shown: the Space is gone, or it could not be read. */
  readonly failure: string | null;
}

/**
 * A Space's members as its home holds them, opening the home when it is
 * not held yet (a document's menu or dialog can need them before the
 * Space's page was ever opened). `spaceId` `null` asks for nothing.
 * `fresh` waits for the server's list: a change that says who loses
 * access must not go ahead on members this computer cached earlier, nor
 * on members read earlier this run while a newer read is out or failed;
 * when the server could not be read, that is a failure.
 */
export function useSpaceMembers(
  spaces: SpacesController,
  spaceId: string | null,
  { fresh = false }: { readonly fresh?: boolean } = {},
): SpaceMembersRead {
  const home = spaceId === null ? undefined : spaces.homeOf(spaceId);
  const ready = spaceId !== null && spaces.workspace !== undefined;
  const unopened = ready && home === undefined;
  // When the Space is first asked for (a dialog opened again after going
  // offline), a fresh read that ended on the cache or an error is read
  // again, once: a home that fails later, or whose retry fails, is not.
  const retryable =
    ready &&
    fresh &&
    home !== undefined &&
    !home.gone &&
    (home.fromCache || home.status === "error" || home.error !== null) &&
    !home.reloading;
  const asked = useRef<string | null>(null);
  const { openHome } = spaces;
  useEffect(() => {
    if (spaceId === null) {
      asked.current = null;
      return;
    }
    if (!ready) return;
    if (unopened) {
      asked.current = spaceId;
      openHome(spaceId);
    } else if (asked.current !== spaceId) {
      asked.current = spaceId;
      if (retryable) openHome(spaceId);
    }
  }, [ready, unopened, retryable, spaceId, openHome]);
  if (home?.gone === true) {
    return { home, members: undefined, failure: home.error ?? spaceMembersNotices.gone };
  }
  const unsettled =
    fresh &&
    home !== undefined &&
    (home.fromCache || home.reloading || home.status !== "loaded" || home.error !== null);
  if (unsettled) {
    // While the server is read (again), an earlier error is no longer the answer.
    const reading = home.reloading || home.status === "loading" || home.status === "idle";
    return {
      home,
      members: undefined,
      failure: reading ? null : (home.error ?? spaceMembersNotices.notLoaded),
    };
  }
  const members = home?.details?.members;
  const failed = members === undefined && home?.status === "error";
  return {
    home,
    members,
    failure: failed ? (home?.error ?? spaceMembersNotices.notLoaded) : null,
  };
}

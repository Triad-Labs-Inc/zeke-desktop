import { useEffect } from "react";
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
  /** Its members once read (from the cache or the server), else `undefined`. */
  readonly members: ReadonlyArray<SpaceMember> | undefined;
  /** Why they cannot be shown: the Space is gone, or it could not be read. */
  readonly failure: string | null;
}

/**
 * A Space's members as its home holds them, opening the home when it is
 * not held yet (a document's menu or dialog can need them before the
 * Space's page was ever opened). `spaceId` `null` asks for nothing.
 */
export function useSpaceMembers(
  spaces: SpacesController,
  spaceId: string | null,
): SpaceMembersRead {
  const home = spaceId === null ? undefined : spaces.homeOf(spaceId);
  const unopened = spaceId !== null && spaces.workspace !== undefined && home === undefined;
  const { openHome } = spaces;
  useEffect(() => {
    if (unopened && spaceId !== null) openHome(spaceId);
  }, [unopened, spaceId, openHome]);
  if (home?.gone === true) {
    return { home, members: undefined, failure: home.error ?? spaceMembersNotices.gone };
  }
  const members = home?.details?.members;
  const failed = members === undefined && home?.status === "error";
  return {
    home,
    members,
    failure: failed ? (home?.error ?? spaceMembersNotices.notLoaded) : null,
  };
}

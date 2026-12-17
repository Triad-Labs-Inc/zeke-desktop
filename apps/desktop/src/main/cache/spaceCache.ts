import type { SpaceDetails } from "@zeke/shared";
import { Effect } from "effect";
import type { CacheDatabase } from "./cacheDatabase.ts";
import type { CachedSpaceList } from "./cacheSpaces.ts";
import type { DocCacheFiles } from "./docCache.ts";

/**
 * What `Cache` offers for Spaces, over the statements of `cacheSpaces.ts`,
 * like `docCache.ts` for docs: every call goes through `Cache.ts`'s own
 * `withFile` and `write`, so nothing fails (a call that cannot be done
 * answers its fallback), a forgotten account's file is never opened, and a
 * workspace whose removal is pending reads as nothing.
 */
export interface SpaceCacheMethods {
  /** The workspace's Spaces as last listed, or `undefined` when none were saved. */
  spaceList(accountId: string, workspaceId: string): Effect.Effect<CachedSpaceList | undefined>;
  /** Makes the workspace's Spaces the list the server just answered; homes of Spaces gone go too. */
  saveSpaceList(accountId: string, workspaceId: string, list: CachedSpaceList): Effect.Effect<void>;
  /** The Space's details as last read, or `undefined` when none were saved. */
  spaceHome(
    accountId: string,
    workspaceId: string,
    spaceId: string,
  ): Effect.Effect<SpaceDetails | undefined>;
  /** Makes the Space's home the details the server just answered. */
  saveSpaceHome(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    details: SpaceDetails,
  ): Effect.Effect<void>;
  /** Takes away the Space's home: the person is not in it any more. */
  forgetSpaceHome(accountId: string, workspaceId: string, spaceId: string): Effect.Effect<void>;
}

type SpaceCacheFiles = Pick<DocCacheFiles, "withFile" | "write" | "isHidden">;

export const makeSpaceCache = ({
  withFile,
  write,
  isHidden,
}: SpaceCacheFiles): SpaceCacheMethods => ({
  spaceList: (accountId, workspaceId) =>
    isHidden(accountId, workspaceId)
      ? Effect.undefined
      : withFile(accountId, { create: false, fallback: undefined }, (database: CacheDatabase) =>
          database.spaces.spaceList(workspaceId),
        ),
  saveSpaceList: (accountId, workspaceId, list) =>
    isHidden(accountId, workspaceId)
      ? Effect.void
      : write(accountId, false, (database) => database.spaces.saveSpaceList(workspaceId, list)),
  spaceHome: (accountId, workspaceId, spaceId) =>
    isHidden(accountId, workspaceId)
      ? Effect.undefined
      : withFile(accountId, { create: false, fallback: undefined }, (database: CacheDatabase) =>
          database.spaces.spaceHome(workspaceId, spaceId),
        ),
  saveSpaceHome: (accountId, workspaceId, spaceId, details) =>
    isHidden(accountId, workspaceId)
      ? Effect.void
      : write(accountId, false, (database) => {
          database.spaces.saveSpaceHome(workspaceId, spaceId, details);
          return false;
        }),
  forgetSpaceHome: (accountId, workspaceId, spaceId) =>
    isHidden(accountId, workspaceId)
      ? Effect.void
      : write(accountId, false, (database) =>
          database.spaces.forgetSpaceHome(workspaceId, spaceId),
        ),
});

/** For `Cache.disabled`: no file, so reads find nothing and writes do nothing. */
export const disabledSpaceCache: SpaceCacheMethods = {
  spaceList: () => Effect.undefined,
  saveSpaceList: () => Effect.void,
  spaceHome: () => Effect.undefined,
  saveSpaceHome: () => Effect.void,
  forgetSpaceHome: () => Effect.void,
};

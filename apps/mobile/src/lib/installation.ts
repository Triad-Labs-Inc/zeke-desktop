import { uuidPattern } from "@zeke/shared/uuids";
import { type CacheDb, deviceMetaKeys } from "./cacheDb.ts";

/**
 * This installation's id (`InstallationId` in `MessageFiles.ts`): a random
 * UUID made once and kept in the cache's `device_meta`, which belongs to
 * the phone and no account, so signing out keeps it. It carries nothing
 * about the person or the phone (never derived from hardware) and only
 * scopes the removal of unsent uploads to the ones this installation
 * started. Never logged.
 *
 * Without a cache, or with one that cannot keep it, the id lives for this
 * run only: the uploads it starts are left to the server's daily sweep.
 */
export const readOrMakeInstallationId = async (
  cache: CacheDb | null,
  newId: () => string,
): Promise<string> => {
  const kept = await cache?.getDeviceMeta(deviceMetaKeys.installationId).catch(() => undefined);
  if (kept !== undefined && uuidPattern.test(kept)) {
    return kept;
  }
  const installationId = newId();
  await cache?.setDeviceMeta(deviceMetaKeys.installationId, installationId).catch(() => undefined);
  return installationId;
};

import type { WorkspaceStorage } from "@zeke/shared";
import { formatStorageSize, storagePoolBytesPerMember } from "@zeke/shared/storagePool";

/**
 * The words of Settings › Messages' "Storage" row (`storage-settings.tsx`).
 * The numbers are the server's (`GET …/storage`), written in decimal units
 * as the server counts them (`formatStorageSize`).
 */

/** "38.2 GB" and "400 GB": what the files hold, and the pool. */
export const storageAmountsOf = (storage: WorkspaceStorage) => ({
  used: formatStorageSize(storage.usedBytes),
  limit: formatStorageSize(storage.limitBytes),
});

/** How full the pool is, 0 to 100, for the bar. */
export const storagePercentOf = (storage: WorkspaceStorage) =>
  storage.limitBytes <= 0
    ? 100
    : Math.min(100, Math.max(0, (storage.usedBytes / storage.limitBytes) * 100));

/**
 * The line under the bar: how the pool is made, and what counts.
 * "50 GB for each of the 8 members, shared by the workspace. Copies of
 * Slack files count. Deleting messages frees space." A workspace of one
 * member (or none) has the smallest pool: "50 GB for the workspace."
 */
export const storageLineOf = (storage: WorkspaceStorage) => {
  const how =
    storage.members <= 1
      ? `${formatStorageSize(storage.limitBytes)} for the workspace.`
      : `${formatStorageSize(storagePoolBytesPerMember)} for each of the ${storage.members} members, shared by the workspace.`;
  return `${how} Copies of Slack files count. Deleting messages frees space.`;
};

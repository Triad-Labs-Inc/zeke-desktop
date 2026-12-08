import type { WorkspaceStorage, WorkspaceStorageViewEncoded } from "@zeke/shared";
import { formatStorageSize, storagePoolBytesPerMember } from "@zeke/shared/storagePool";

/**
 * The words and view helpers of a workspace's file storage
 * (`storage-settings.tsx` and the message box's storage notice).
 * The numbers are the server's (`GET …/storage`), written in decimal units
 * as the server counts them (`formatStorageSize`).
 */

export const getWorkspaceStorage = () => window.zeke.getWorkspaceStorage();

export const onWorkspaceStorageChanged = (listener: (view: WorkspaceStorageViewEncoded) => void) =>
  window.zeke.onWorkspaceStorageChanged(listener);

/** The workspace's storage entry from `view` when it matches `accountId` and `workspaceId`. */
export const workspaceStorageOf = (
  view: WorkspaceStorageViewEncoded | undefined,
  accountId: string,
  workspaceId: string,
) => {
  const workspace = view?.workspace ?? null;
  return workspace !== null &&
    workspace.accountId === accountId &&
    workspace.workspaceId === workspaceId
    ? workspace
    : null;
};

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

const percentFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/**
 * How full the pool is, in words beside the bar: "9.6% used", "<1% used"
 * while files hold something but less than one percent, and ">99% used"
 * while some space remains above 99%, so a non-empty pool never reads as
 * empty and a non-full pool never reads as full.
 */
export const storageUsedWordsOf = (storage: WorkspaceStorage) => {
  const percent = storagePercentOf(storage);
  if (percent > 0 && percent < 1) {
    return "<1% used";
  }
  if (percent > 99 && percent < 100) {
    return ">99% used";
  }
  return `${percentFormat.format(percent)}% used`;
};

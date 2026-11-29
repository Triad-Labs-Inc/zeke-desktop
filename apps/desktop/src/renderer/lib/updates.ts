import type { UpdatesViewEncoded } from "@zeke/shared";

/**
 * Words about updating the app, for Settings › Updates, the account menu,
 * the rail and the Settings list. Plain functions of the updates view.
 */

const platformNames: Record<UpdatesViewEncoded["platform"], string | null> = {
  mac: "Mac",
  windows: "Windows",
  linux: "Linux",
  other: null,
};

/**
 * This copy of Zeke: "Zeke 0.1.2 for Mac (Apple silicon)", "(Intel)" for
 * an x64 Mac build, "Zeke 0.1.2 for Linux" elsewhere, or just "Zeke 0.1.2".
 */
export function buildNameOf(view: UpdatesViewEncoded) {
  const platform = platformNames[view.platform];
  if (platform === null) {
    return `Zeke ${view.runningVersion}`;
  }
  const chip =
    view.platform !== "mac" || view.chip === null
      ? ""
      : view.chip === "arm64"
        ? " (Apple silicon)"
        : " (Intel)";
  return `Zeke ${view.runningVersion} for ${platform}${chip}`;
}

/** Whole megabytes, as the download's progress says them: 61_700_000 is "62". */
export function megabytesOf(bytes: number) {
  return Math.round(bytes / 1_000_000);
}

/** "62 of 98 MB", for a download's progress. */
export function downloadedOf(received: number, total: number) {
  return `${megabytesOf(Math.min(received, total))} of ${megabytesOf(total)} MB`;
}

/**
 * What the clay dot beside the account menu and the Updates section says,
 * for screen readers; `null` when there is no dot: only while an update is
 * ready or (automatic downloads off) available.
 */
export function updateBadgeOf(view: UpdatesViewEncoded | undefined) {
  switch (view?.status) {
    case "ready":
      return "Update ready";
    case "available":
      return "Update available";
    default:
      return null;
  }
}

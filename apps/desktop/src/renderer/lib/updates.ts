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

/** "62 of 98 MB", for a download's progress; never more received than the size. */
export function downloadedOf(received: number, total: number) {
  return `${megabytesOf(Math.min(received, total))} of ${megabytesOf(total)} MB`;
}

/**
 * What the steel dot beside the account menu and the Updates section says,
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

/**
 * The title of an update the person can act on: "Zeke 0.1.3 is ready" or
 * "Zeke 0.1.3 is available"; `null` in any other state. The Updates card
 * and the account menu's row both say it.
 */
export function updateTitleOf(view: UpdatesViewEncoded | undefined) {
  switch (view?.status) {
    case "ready":
      return `Zeke ${view.newVersion ?? ""} is ready`;
    case "available":
      return `Zeke ${view.newVersion ?? ""} is available`;
    default:
      return null;
  }
}

/** The title of a problem: which step failed. */
export function problemTitleOf(problem: NonNullable<UpdatesViewEncoded["problem"]>) {
  return problem === "check"
    ? "Zeke could not check for updates"
    : "Zeke could not download the update";
}

/** What the person can do about a problem, whichever step failed. */
export const problemAdvice = "Check your connection and try again.";

/** The version downloaded and ready to install (or restarting into), or `null` for none. */
export function readyVersionOf(view: UpdatesViewEncoded | undefined) {
  return view?.status === "ready" || view?.status === "restarting" ? view.newVersion : null;
}

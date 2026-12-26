import { type DocPlace, sameHome } from "./arrangedPlaces.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** Whether anyone but the person can open a doc before or after a move, or why that cannot be said. */
export type AcrossAnswer =
  | { readonly kind: "only-you" }
  | { readonly kind: "others" }
  | { readonly kind: "failed"; readonly error: string };

export const notChecked = "Zeke could not check who can open this, so nothing moved. Try again.";

/**
 * Asks the server whether only the person can open the doc in `from` and
 * would in `to`: the doc's own sharing and place, and who is in each Space.
 * The lists on screen never decide this alone: they miss what a notice not
 * heard, or a load that failed or is out, would have said. Anything not
 * settled counts as others, so the move asks.
 */
export async function onlyYouAcross(
  { accountId, workspace }: AccountWorkspace,
  docId: string,
  from: DocPlace,
  to: DocPlace,
): Promise<AcrossAnswer> {
  const spaceIds = (sameHome(from, to) ? [from] : [from, to]).flatMap((place) =>
    place.kind === "space" ? [place.spaceId] : [],
  );
  try {
    const [details] = await Promise.all([
      window.zeke.getDocDetails(accountId, workspace.id, docId),
      // Settles once the server answered, which the view then holds.
      ...spaceIds.map((spaceId) => window.zeke.openSpaceHome(accountId, workspace.id, spaceId)),
    ]);
    if (details.status === "error") return { kind: "failed", error: details.message };
    const doc = details.value;
    const { workspace: held } = await window.zeke.spaces();
    if (held === null || held.accountId !== accountId || held.workspaceId !== workspace.id) {
      return { kind: "failed", error: notChecked };
    }
    const homes = spaceIds.map((spaceId) => held.homes.find((home) => home.spaceId === spaceId));
    const unread = homes.find(
      (home) => home === undefined || home.gone || home.status === "error" || home.error !== null,
    );
    if (homes.includes(undefined) || unread !== undefined) {
      return { kind: "failed", error: unread?.error ?? notChecked };
    }
    const spaceId = from.kind === "space" ? from.spaceId : null;
    const docAlone =
      (doc.spaceId ?? null) === spaceId &&
      (spaceId !== null || (doc.entries.length === 0 && !doc.isShared && !doc.hasPublicLink));
    const spacesAlone = homes.every(
      (home) =>
        home?.status === "loaded" &&
        !home.fromCache &&
        !home.reloading &&
        home.details?.members.length === 1,
    );
    return { kind: docAlone && spacesAlone ? "only-you" : "others" };
  } catch (cause) {
    console.error("Could not check who can open a doc", cause);
    return { kind: "failed", error: notChecked };
  }
}

import type { Location, Place } from "./navigationHistory.ts";

/**
 * What the main area shows: the selected channel's page (Home, and DMs
 * with a conversation picked), a quiet line in DMs until a conversation
 * is picked, the Members page, the Invite page, the Inbox, Docs (the open
 * doc, which `useDocs` keeps, not the history), Home's Threads view (the
 * followed threads beside a thread opened on its own), or Browse
 * channels, the workspace's channel directory. Which channel is selected
 * is the main process's (`ChannelsView`), since it is remembered across
 * restarts.
 */
export type WorkspacePage =
  | "channel"
  | "pick-conversation"
  | "members"
  | "invite"
  | "inbox"
  | "later"
  | "docs"
  | "studio"
  | "threads"
  | "search"
  | "browse-channels";

/** The places that are a page of their own. */
const pagePlaces: ReadonlySet<Place> = new Set<Place>([
  "members",
  "browse-channels",
  "inbox",
  "later",
  "docs",
  "studio",
]);

const isPagePlace = (place: Place): place is Place & WorkspacePage => pagePlaces.has(place);

/**
 * The page for a place: the search results over anything; Members in place
 * of Invite for someone who may not invite (demoted, then Back), the one
 * place that rule is applied; the Threads view in Home; a quiet line in DMs
 * until a conversation is picked; else the place's own page or its
 * channel's.
 */
export function pageFor(
  place: Place,
  location: Location,
  {
    searching,
    inThreads,
    canInvite,
  }: { readonly searching: boolean; readonly inThreads: boolean; readonly canInvite: boolean },
): WorkspacePage {
  if (searching) {
    return "search";
  }
  if (place === "invite") {
    return canInvite ? "invite" : "members";
  }
  if (isPagePlace(place)) {
    return place;
  }
  if (inThreads) {
    return "threads";
  }
  if (place === "dms" && location.channelId === null) {
    return "pick-conversation";
  }
  return "channel";
}

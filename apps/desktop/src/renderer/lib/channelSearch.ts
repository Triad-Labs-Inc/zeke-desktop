import type { SearchHitEncoded, SearchResultsEncoded } from "../../searchIpc.ts";

/**
 * Search inside one channel (the Search drawer), as plain values and pure
 * functions; `useChannelSearch` holds the state and asks the server.
 */

/** A message found in the channel, as the search answers it. */
export type ChannelSearchHit = Extract<SearchHitEncoded, { readonly _tag: "SearchMessageHit" }>;

/** Whether `hit` is a message (the channel's Search lists only messages). */
export const isMessageHit = (hit: SearchHitEncoded): hit is ChannelSearchHit =>
  hit["_tag"] === "SearchMessageHit";

/** Who the From filter keeps, by their id and name. */
export interface FromPerson {
  readonly userId: string;
  readonly name: string;
}

/** The filters of the channel's Search: From, Has file, Has link, Pinned. */
export interface ChannelSearchFilters {
  readonly from: FromPerson | null;
  readonly hasFile: boolean;
  readonly hasLink: boolean;
  readonly pinned: boolean;
}

export const noFilters: ChannelSearchFilters = {
  from: null,
  hasFile: false,
  hasLink: false,
  pinned: false,
};

/** Where the results stand. */
export type ChannelSearchResults =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "loaded";
      readonly hits: ReadonlyArray<ChannelSearchHit>;
      readonly more: boolean;
      readonly nextCursor: SearchResultsEncoded["nextCursor"];
      readonly loadingMore: boolean;
      readonly loadMoreError: string | null;
    }
  | { readonly status: "error"; readonly message: string };

/** How long typing waits before it searches, so each key does not ask the server. */
export const searchDelayMillis = 250;

/** Whether `text` and `filters` ask for anything: an empty box with no filter shows nothing. */
export const asksAnything = (text: string, filters: ChannelSearchFilters) =>
  text.trim() !== "" ||
  filters.from !== null ||
  filters.hasFile ||
  filters.hasLink ||
  filters.pinned;

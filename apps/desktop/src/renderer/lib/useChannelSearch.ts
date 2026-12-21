import { type SearchSort, searchMaxQueryLength, searchPageSize } from "@zeke/shared/searchQuery";
import { useEffect, useRef, useState } from "react";
import {
  asksAnything,
  type ChannelSearchFilters,
  type ChannelSearchResults,
  isMessageHit,
  noFilters,
  searchDelayMillis,
} from "./channelSearch.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * Search inside one channel's whole history (the Search drawer): the
 * words, the filters and the order, and the results the server answered,
 * read a moment after the last change (`searchDelayMillis`). Only the
 * answer to the latest ask is shown. `channelId` `null` (the drawer
 * closed) asks nothing.
 */
export function useChannelSearch(entry: AccountWorkspace, channelId: string | null) {
  const [text, setText] = useState("");
  const [filters, setFilters] = useState<ChannelSearchFilters>(noFilters);
  const [sort, setSort] = useState<SearchSort>("newest");
  // The latest answer, with the ask it answers (`askKey`).
  const [answered, setAnswered] = useState<{
    readonly key: string;
    readonly results: ChannelSearchResults;
  } | null>(null);
  const asked = useRef(0);
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const q = text.trim().slice(0, searchMaxQueryLength);
  const anything = channelId !== null && asksAnything(q, filters);
  const fromId = filters.from?.userId;
  const { hasFile, hasLink, pinned } = filters;
  const askKey = JSON.stringify([
    accountId,
    workspaceId,
    channelId,
    q,
    fromId ?? null,
    hasFile,
    hasLink,
    pinned,
    sort,
  ]);

  useEffect(() => {
    asked.current += 1;
    const ask = asked.current;
    const timer = setTimeout(() => {
      if (channelId === null || !anything) {
        return;
      }
      void window.zeke
        .searchWorkspace(accountId, workspaceId, {
          tab: "messages",
          channelId,
          sort,
          limit: searchPageSize,
          ...(q === "" ? {} : { q }),
          ...(fromId === undefined ? {} : { authorUserId: fromId }),
          ...(hasFile ? { hasFile: true } : {}),
          ...(hasLink ? { hasLink: true } : {}),
          ...(pinned ? { pinned: true } : {}),
        })
        .then(
          (answer): ChannelSearchResults =>
            answer.status === "loaded"
              ? {
                  status: "loaded",
                  hits: answer.results.hits.filter(isMessageHit),
                  more: answer.results.nextCursor !== null,
                }
              : { status: "error", message: answer.message },
          (): ChannelSearchResults => ({
            status: "error",
            message: "Zeke could not run that search. Try again in a moment.",
          }),
        )
        .then((results) => {
          if (asked.current === ask) {
            setAnswered({ key: askKey, results });
          }
        });
    }, searchDelayMillis);
    return () => clearTimeout(timer);
  }, [
    askKey,
    accountId,
    workspaceId,
    channelId,
    anything,
    q,
    fromId,
    hasFile,
    hasLink,
    pinned,
    sort,
  ]);

  // Nothing asked shows nothing; while a newer ask is out, the last results
  // stay (never emptied between keys), else "Searching…".
  const results: ChannelSearchResults = !anything
    ? { status: "idle" }
    : answered !== null && (answered.key === askKey || answered.results.status === "loaded")
      ? answered.results
      : { status: "loading" };

  return {
    text,
    setText,
    filters,
    setFilters,
    sort,
    setSort,
    results,
    /** The words to hand to the workspace's search, without the drawer's filters. */
    query: q,
  };
}
